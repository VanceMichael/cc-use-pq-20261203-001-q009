
import type { Book, Event, Lot } from '../contracts/model.js';
import { lookup } from './inventory.js';
import { check, sum } from '../shared.js';

const accounts=['available','held','reserved','transit','delivered','disposed','lost',
  'loanReserved','loanTransit','loanedOut','returnTransit','returned'] as const;
export type Account=typeof accounts[number];
type Balances=Record<Account,number>;

interface Movement {
  seq:number;
  revision:number;
  at:string;
  operation:string;
  subject:string;
  from:Account|null;
  to:Account;
  count:number;
}

function emptyBalances():Balances {
  return {available:0,held:0,reserved:0,transit:0,delivered:0,disposed:0,lost:0,
    loanReserved:0,loanTransit:0,loanedOut:0,returnTransit:0,returned:0};
}

function currentLot(book:Book,id:string):Lot {
  return lookup(book.lots,id,'批号');
}

function ofLot(book:Book, shipmentId:string, code:string) {
  return book.shipments.get(shipmentId)?.lines.find(line=>line.id===code);
}

function requiredQuantity(entry:unknown):number {
  if (typeof entry!=='number' || !Number.isSafeInteger(entry) || entry<0) {
    throw new Error('库存流水缺少可核对的数量');
  }
  return entry;
}

type Emit=(from:Account|null,to:Account,n:number)=>void;

function shipmentMove(book:Book, lot:Lot, e:Event, from:Account, to:Account, emit:Emit) {
  const shipment=book.shipments.get(e.subject);
  // Timeline link tokens are shared by business namespaces. The source
  // shipment record is the authority for which lines belong to this lot.
  if (!shipment) {
    throw new Error('库存流水引用未登记的发运');
  }
  for (const line of shipment.lines) {
    if (line.lot===lot.id) {
      emit(from,to,line.quantity);
    }
  }
}

interface ReceiptMovement {
  lines:{line:string;accepted:number;refused:number;missing:number}[];
}

function allMovements(book:Book,lot:Lot,event:Event):Movement[] {
  const changes:Movement[]=[];
  const emit:Emit=(from,to,n)=>{
    if (n>0) {
      changes.push({seq:event.seq,revision:event.revision,at:event.at,operation:event.kind,
        subject:event.subject,from,to,count:n});
    }
  };
  switch(event.kind) {
    case 'lot.receive': {
      if (event.subject===lot.id) {
        const data=event.details as {held:number;quantity:number};
        const total=requiredQuantity(data.quantity);
        const held=requiredQuantity(data.held);
        emit(null,'available',total-held);
        emit(null,'held',held);
      }
      break;
    }
    case 'exception.open': {
      const item=book.exceptions.get(event.subject);
      if (item?.lot===lot.id && item.origin==='depot-inspection') {
        emit('available','held',item.total);
      }
      break;
    }
    case 'exception.decide': {
      const item=book.exceptions.get(event.subject);
      if (item?.lot===lot.id) {
        const data=event.details as {decision:'release'|'dispose';quantity:number};
        emit('held',data.decision==='release'?'available':'disposed',requiredQuantity(data.quantity));
      }
      break;
    }
    case 'shipment.reserve':
      shipmentMove(book,lot,event,'available','reserved',emit);
      break;
    case 'shipment.depart':
      shipmentMove(book,lot,event,'reserved','transit',emit);
      break;
    case 'shipment.cancel':
      shipmentMove(book,lot,event,'reserved','available',emit);
      break;
    case 'shipment.receipt': {
      const {lines}=event.details as ReceiptMovement;
      for (const row of lines) {
        if (ofLot(book,event.subject,row.line)?.lot===lot.id) {
          emit('transit','delivered',requiredQuantity(row.accepted));
          emit('transit','held',requiredQuantity(row.refused));
          emit('transit','lost',requiredQuantity(row.missing));
        }
      }
      break;
    }
    case 'shipment.recover': {
      const data=event.details as {portion:string;quantity:number};
      if (ofLot(book,event.subject,data.portion)?.lot===lot.id) {
        emit('lost','held',requiredQuantity(data.quantity));
      }
      break;
    }
    case 'loan.open': {
      const data=event.details as {lot:string;borrowedLot:string;quantity:number};
      if (data.lot===lot.id) {
        emit('available','loanReserved',requiredQuantity(data.quantity));
      }
      break;
    }
    case 'loan.depart': {
      const data=event.details as {quantity:number};
      const loan=book.loans.get(event.subject);
      if (loan?.lot===lot.id) {
        emit('loanReserved','loanTransit',requiredQuantity(data.quantity));
      }
      break;
    }
    case 'loan.cancel': {
      const data=event.details as {returned:number};
      const loan=book.loans.get(event.subject);
      if (loan?.lot===lot.id) {
        emit('loanReserved','available',requiredQuantity(data.returned));
      }
      break;
    }
    case 'loan.receipt': {
      const loan=book.loans.get(event.subject);
      const data=event.details as {accepted:number;refused:number;missing:number;receipt:string};
      if (loan?.lot===lot.id) {
        emit('loanTransit','loanedOut',requiredQuantity(data.accepted));
        emit('loanTransit','held',requiredQuantity(data.refused));
        emit('loanTransit','lost',requiredQuantity(data.missing));
      }
      if (loan && data.accepted>0 && loan.borrowedLot===lot.id) {
        emit(null,'available',requiredQuantity(data.accepted));
      }
      break;
    }
    case 'loan.recover': {
      const data=event.details as {quantity:number};
      const loan=book.loans.get(event.subject);
      if (loan?.lot===lot.id) {
        emit('lost','held',requiredQuantity(data.quantity));
      }
      break;
    }
    case 'loan.return': {
      const data=event.details as {lot:string;quantity:number};
      if (data.lot===lot.id) {
        emit('available','returnTransit',requiredQuantity(data.quantity));
      }
      break;
    }
    case 'loan.return-receipt': {
      const item=book.loanReturns.get(event.subject);
      const data=event.details as {accepted:number;refused:number;missing:number};
      if (item && item.lot===lot.id) {
        emit('returnTransit','returned',requiredQuantity(data.accepted));
        emit('returnTransit','held',requiredQuantity(data.refused));
        emit('returnTransit','lost',requiredQuantity(data.missing));
      }
      const loan=item?book.loans.get(item.loan):undefined;
      if (loan && loan.lot===lot.id) {
        // 只有实际签收入库的部分从外借量回到源仓可用量；拒收与短少不经过源批号外借桶。
        emit('loanedOut','available',requiredQuantity(data.accepted));
      }
      break;
    }
  }
  return changes;
}

function apply(book:Balances,step:Movement) {
  if (step.from!==null) {
    book[step.from]-=step.count;
    if (book[step.from]<0) {
      throw new Error('库存流水出现无法解释的负数，行 '+step.seq);
    }
  }
  book[step.to]+=step.count;
}

function withTotal(accounts:Balances) {
  return {...accounts,total:sum(Object.values(accounts),n=>n)};
}

export function stockFlow(book:Book, lotId:string, events:Iterable<Event>, options:{
  from:string; until:string; after:number; limit:number;
}) {
  const {from,until,after,limit}=options;
  const lot=currentLot(book,lotId);
  check(from<until,'INVALID_TIME','盘点结束须晚于盘点开始',400);
  const open=emptyBalances();
  const close=emptyBalances();
  const page:Movement[]=[];
  let more=false;
  let movementCount=0;
  let inbound=0;
  let lastPageSeq=after;
  for (const event of events) {
    if (event.at>=until) {
      break;
    }
    const changes=allMovements(book,lot,event);
    for (const step of changes) {
      apply(close,step);
      if (step.at<from) {
        apply(open,step);
      } else {
        movementCount++;
        inbound+=step.from===null?step.count:0;
      }
    }
    if (event.at>=from && event.seq>after && changes.length) {
      // A receipt can have multiple movements. Keep its entire group on one page.
      if (page.length>=limit) {
        more=true;
      } else {
        page.push(...changes);
        lastPageSeq=event.seq;
      }
    }
  }
  if (book.lastTime!==null && until>book.lastTime && accounts.some(key=>close[key]!==lot[key])) {
    throw new Error('库存流水与当前批号总额不符');
  }
  return {
    revision:book.revision,lot:lot.id,from,until,opening:withTotal(open),closing:withTotal(close),
    movementCount,firstReceived:inbound,movements:page,after:lastPageSeq,more,
  };
}
