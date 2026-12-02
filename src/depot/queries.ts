
import type { Book, Demand, Lot, Shipment } from '../contracts/model.js';
import { lookup, outlet, stockReason } from './inventory.js';
import { outstanding } from '../dispatch/allocation.js';
import { processed } from '../dispatch/custody.js';
import { check, sum } from '../shared.js';

type Totals=Pick<Lot,'total'|'available'|'held'|'reserved'|'transit'|'delivered'|'disposed'|'lost'>;

export type View=
  | { kind:'directory' }
  | { kind:'inventory'; depot:string|null; article:string|null }
  | { kind:'lot'; lot:string }
  | { kind:'demand'; demand:string }
  | { kind:'shipment'; shipment:string }
  | { kind:'exception'; exception:string }
  | { kind:'board'; site:string; at:string; through:string }
  | { kind:'ledger'; depot:string|null };

function baseTotals(): Totals {
  return {total:0,available:0,held:0,reserved:0,transit:0,delivered:0,disposed:0,lost:0};
}

function addStock(into:Totals, lot:Lot): void {
  into.total+=lot.total;
  into.available+=lot.available;
  into.held+=lot.held;
  into.reserved+=lot.reserved;
  into.transit+=lot.transit;
  into.delivered+=lot.delivered;
  into.disposed+=lot.disposed;
  into.lost+=lot.lost;
}

function written<T extends {id:string}>(entries:Map<string,T>): T[] {
  return [...entries.values()].sort((a,b)=>a.id.localeCompare(b.id,'en'));
}

function inventory(book:Book,depot:string|null,article:string|null) {
  if (depot) {
    check(lookup(book.sites,depot,'仓库').kind==='depot','NOT_A_DEPOT','该地点不是仓库');
  }
  if (article) {
    lookup(book.articles,article,'物资');
  }
  const balances=new Map<string,{depot:string;article:string;counts:Totals}>();
  const lots=written(book.lots).filter(lot=>(!depot || lot.depot===depot) && (!article || lot.article===article));
  for (const lot of lots) {
    const key=lot.depot+'/'+lot.article;
    const group=balances.get(key)??{depot:lot.depot,article:lot.article,counts:baseTotals()};
    addStock(group.counts,lot);
    balances.set(key,group);
  }
  return {lots,balances:[...balances.values()].sort((a,b)=>
    a.depot.localeCompare(b.depot,'en') || a.article.localeCompare(b.article,'en'))};
}

function information(book:Book,lotId:string) {
  const lot=lookup(book.lots,lotId,'批号');
  const article=lookup(book.articles,lot.article,'物资');
  return {
    lot,
    article:article.label,
    unit:article.unit,
    cases:written(book.exceptions).filter(item=>item.lot===lotId),
    transfers:written(book.shipments).flatMap(shipment=>shipment.lines.filter(line=>line.lot===lotId)
      .map(line=>({
        shipment:shipment.id,demand:shipment.demand,destination:shipment.destination,
        status:shipment.status,plannedArrival:shipment.plannedArrival,line,
      }))),
  };
}

function demandProgress(demand:Demand) {
  return {
    ...demand,
    lines:demand.lines.map(line=>({
      ...line,
      open:outstanding(line),
      needIncludingPromised:line.requested-line.delivered,
    })),
  };
}

function shipmentProgress(shipment:Shipment) {
  return {
    ...shipment,
    lines:shipment.lines.map(line=>({
      ...line,
      awaitingReceipt:shipment.status==='transit'?line.quantity-processed(line):0,
      stillMissing:line.missing-line.recovered,
    })),
  };
}

function demandView(book:Book,code:string) {
  const demand=lookup(book.demands,code,'需求');
  return {
    demand:demandProgress(demand),
    shipments:written(book.shipments).filter(item=>item.demand===code).map(shipmentProgress),
  };
}

function shipmentView(book:Book,code:string) {
  const shipment=lookup(book.shipments,code,'发运');
  return {
    shipment:shipmentProgress(shipment),
    receipts:written(book.receipts).filter(receipt=>receipt.shipment===code)
      .sort((a,b)=>a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id,'en')),
    exceptions:written(book.exceptions).filter(item=>item.shipment===code),
  };
}

function exceptionView(book:Book,code:string) {
  const item=lookup(book.exceptions,code,'隔离记录');
  const lot=lookup(book.lots,item.lot,'批号');
  const shipment=item.shipment?lookup(book.shipments,item.shipment,'发运'):null;
  return {
    case:item,
    depot:lot.depot,
    currentSite:shipment?.destination??lot.depot,
    eligibleDisposition:item.remaining===0?[]:shipment===null?['release','dispose']:['dispose'],
  };
}

function receptionBoard(book:Book,code:string,at:string,through:string) {
  const site=outlet(book,code,false);
  check(through>=at,'INVALID_TIME','窗口结束不能早于观察时间',400);
  const needs=written(book.demands).filter(demand=>demand.destination===code &&
    demand.status==='open' && demand.due<=through).sort((a,b)=>a.due.localeCompare(b.due) || a.id.localeCompare(b.id,'en'))
    .map(demand=>({
      demand:demand.id,due:demand.due,overdue:demand.due<at,
      outstanding:sum(demand.lines,outstanding),inCommitment:sum(demand.lines,line=>line.committed),
    }));
  const expected=written(book.shipments).filter(shipment=>shipment.destination===code &&
    shipment.status==='transit' && shipment.plannedArrival<=through)
    .sort((a,b)=>a.plannedArrival.localeCompare(b.plannedArrival) || a.id.localeCompare(b.id,'en'))
    .map(shipment=>({
      shipment:shipment.id,loadLabel:shipment.loadLabel,plannedArrival:shipment.plannedArrival,
      carrier:shipment.carrier,late:shipment.plannedArrival<at,
      unaccounted:sum(shipment.lines,line=>line.quantity-processed(line)),
    }));
  const held=written(book.exceptions).filter(item=>item.remaining>0 && item.shipment
    && book.shipments.get(item.shipment)?.destination===code);
  return {site,at,through,needs,expected,held};
}

function conservation(book:Book,depot:string|null) {
  const {balances,lots}=inventory(book,depot,null);
  const totalsByArticle=new Map<string,Totals>();
  for (const lot of lots) {
    const totals=totalsByArticle.get(lot.article)??baseTotals();
    addStock(totals,lot);
    totalsByArticle.set(lot.article,totals);
  }
  const totals=[...totalsByArticle].sort(([a],[b])=>a.localeCompare(b,'en')).map(([article,totals])=>({
    article,units:lookup(book.articles,article,'物资').unit,...totals,
    difference:totals.total-totals.available-totals.reserved-totals.transit-totals.delivered-totals.held-totals.lost-totals.disposed,
  }));
  return {balances,totals};
}

export function view(book:Book,input:View): unknown {
  switch(input.kind) {
    case 'directory':
      return {sites:written(book.sites),articles:written(book.articles)};
    case 'inventory':
      return inventory(book,input.depot,input.article);
    case 'lot':
      return information(book,input.lot);
    case 'demand':
      return demandView(book,input.demand);
    case 'shipment':
      return shipmentView(book,input.shipment);
    case 'exception':
      return exceptionView(book,input.exception);
    case 'board':
      return receptionBoard(book,input.site,input.at,input.through);
    case 'ledger':
      return conservation(book,input.depot);
  }
}

export function availability(book: Book, depot: string, demandId: string, arrival: string) {
  const {lots}=inventory(book,depot,null);
  const warehouse=lookup(book.sites,depot,'仓库');
  const demand=lookup(book.demands,demandId,'需求');
  const site=outlet(book,demand.destination,false);
  const blocking = !warehouse.enabled ? 'depot-disabled'
    : !site.enabled ? 'destination-disabled'
      : demand.status!=='open' ? 'demand-closed'
        : arrival>demand.due || (book.lastTime!==null && arrival<=book.lastTime) ? 'outside-window' : null;
  const lines=demand.lines.map(line=>{
    const article=lookup(book.articles,line.article,'物资');
    const source=lots.filter(lot=>lot.article===line.article).map(lot=>({
      id:lot.id,available:lot.available,expiresAt:lot.expiresAt,reason:stockReason(lot,article,site.destination,arrival),
    }));
    const offer=sum(source.filter(lot=>lot.reason==='eligible'),lot=>lot.available);
    return {
      line:line.id,article:line.article,outstanding:outstanding(line),supply:offer,
      sources:source,
    };
  });
  return {
    depot,demand:demandId,arrival,unitSupplyMayBeShared:true,blocking,lines,
  };
}
