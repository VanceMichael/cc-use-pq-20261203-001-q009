
import type { Command } from '../contracts/commands.js';
import type { Context, Loan, LoanReceipt, LoanReturn, Lot } from '../contracts/model.js';
import { check, sum } from '../shared.js';
import { freshAt, lookup, quarantine, warehouse } from '../depot/inventory.js';

type LoanOpen=Extract<Command,{type:'loan.open'}>;
type LoanDepart=Extract<Command,{type:'loan.depart'}>;
type LoanCancel=Extract<Command,{type:'loan.cancel'}>;
type LoanReceiptCmd=Extract<Command,{type:'loan.receipt'}>;
type LoanRecover=Extract<Command,{type:'loan.recover'}>;
type LoanClose=Extract<Command,{type:'loan.close'}>;
type LoanReturnCmd=Extract<Command,{type:'loan.return'}>;
type LoanReturnReceiptCmd=Extract<Command,{type:'loan.return-receipt'}>;
type LoanReturnClose=Extract<Command,{type:'loan.return-close'}>;

export function loanOf(book: Context['book'], key: string): Loan {
  return lookup(book.loans,key,'借拨单');
}

export function loanReturnOf(book: Context['book'], key: string): LoanReturn {
  return lookup(book.loanReturns,key,'归还单');
}

/** 借拨当前仍未解除的归还责任：已借入量减去已归还、已按约发放的部分。 */
export function loanOutstanding(loan: Loan, borrowed: Lot): number {
  return loan.accepted - loan.returned - borrowed.delivered;
}

/** 借入批号中尚未对发运或归还做出承诺、仍可用于归还的合规实物。 */
export function returnableAvailable(book: Context['book'], borrowed: Lot): number {
  if (borrowed.loanId===null) {
    return 0;
  }
  const promised=sum(book.loanReturns.values(), item => item.loan===borrowed.loanId && !item.closed ? item.quantity : 0);
  return Math.max(0,borrowed.available-promised);
}

export function activeLoadLabels(book: Context['book'], except: string | null): Set<string> {
  const labels=new Set<string>();
  for (const shipment of book.shipments.values()) {
    if (shipment.id!==except && shipment.status==='transit' && shipment.loadLabel!==null) {
      labels.add(shipment.loadLabel);
    }
  }
  for (const loan of book.loans.values()) {
    if (loan.id!==except && loan.status==='transit' && loan.loadLabel!==null) {
      labels.add(loan.loadLabel);
    }
  }
  for (const item of book.loanReturns.values()) {
    if (item.id!==except && !item.closed && item.receivedAt===null) {
      labels.add(item.loadLabel);
    }
  }
  return labels;
}

export function openLoan(context: Context, command: LoanOpen): Loan {
  const {book,at}=context;
  check(!book.loans.has(command.loan),'ALREADY_EXISTS','借拨单编号已使用');
  check(!book.lots.has(command.borrowedLot),'ALREADY_EXISTS','借入批号编号已存在');
  const source=warehouse(book,command.source);
  const destination=warehouse(book,command.destination);
  check(source.id!==destination.id,'INVALID_INPUT','借拨源仓与目的仓不能相同',400);
  const lot=lookup(book.lots,command.lot,'批号');
  check(lot.depot===source.id,'WRONG_DEPOT','源批号不在源仓');
  check(lot.originLot===null,'LOAN_CHAIN_LIMIT','不能对借入批号再次办理借拨');
  check(lot.available>=command.quantity,'STOCK_UNAVAILABLE','借拨只能占用源仓可用实物');
  if (command.returnDue!==null) {
    check(command.returnDue>at,'INVALID_TIME','归还时点必须晚于当前时间',400);
  }
  lot.available-=command.quantity;
  lot.loanReserved+=command.quantity;
  const loan: Loan={
    id:command.loan,
    source:source.id,
    destination:destination.id,
    lot:lot.id,
    borrowedLot:command.borrowedLot,
    quantity:command.quantity,
    status:'loading',
    createdAt:at,
    departedAt:null,
    closedAt:null,
    loadLabel:null,
    carrier:null,
    returnDue:command.returnDue,
    consumable:command.consumable,
    accepted:0,refused:0,missing:0,recovered:0,returned:0,returnRefused:0,returnMissing:0,
  };
  book.loans.set(loan.id,loan);
  context.emit('loan.open',loan.id,[source.id,destination.id,lot.id,command.borrowedLot],{
    lot:lot.id,borrowedLot:command.borrowedLot,quantity:command.quantity,
    returnDue:loan.returnDue,consumable:loan.consumable,
  });
  return loan;
}

export function departLoan(context: Context, command: LoanDepart): Loan {
  const {book,at}=context;
  const loan=loanOf(book,command.loan);
  check(loan.status==='loading','STATE_NOT_LOADING','借拨单不在待离仓状态');
  warehouse(book,loan.source);
  warehouse(book,loan.destination);
  check(!activeLoadLabels(book,loan.id).has(command.loadLabel),
    'LOAD_ALREADY_IN_TRANSIT','该装车编号仍在运输中');
  const lot=lookup(book.lots,loan.lot,'批号');
  lot.loanReserved-=loan.quantity;
  lot.loanTransit+=loan.quantity;
  loan.status='transit';
  loan.departedAt=at;
  loan.carrier=command.carrier;
  loan.loadLabel=command.loadLabel;
  context.emit('loan.depart',loan.id,[loan.source,loan.destination,lot.id,loan.borrowedLot],{
    carrier:loan.carrier,loadLabel:loan.loadLabel,quantity:loan.quantity,
  });
  return loan;
}

export function cancelLoan(context: Context, command: LoanCancel): Loan {
  const {book,at}=context;
  const loan=loanOf(book,command.loan);
  check(loan.status==='loading','ALREADY_DEPARTED','只能撤销尚未离仓的借拨');
  const lot=lookup(book.lots,loan.lot,'批号');
  lot.loanReserved-=loan.quantity;
  lot.available+=loan.quantity;
  loan.status='cancelled';
  loan.closedAt=at;
  context.emit('loan.cancel',loan.id,[loan.source,lot.id],{reason:command.reason,returned:loan.quantity});
  return loan;
}

function ensureBorrowedLot(context: Context, loan: Loan): Lot {
  const existing=context.book.lots.get(loan.borrowedLot);
  if (existing) {
    return existing;
  }
  const source=lookup(context.book.lots,loan.lot,'批号');
  const article=lookup(context.book.articles,source.article,'物资');
  const borrowed: Lot={
    id:loan.borrowedLot,
    article:article.id,
    depot:loan.destination,
    donatedBy:source.donatedBy,
    allowed:[...source.allowed],
    expiresAt:source.expiresAt,
    arrivedAt:context.at,
    total:0,available:0,held:0,reserved:0,transit:0,delivered:0,disposed:0,lost:0,
    loanReserved:0,loanTransit:0,loanedOut:0,returnTransit:0,returned:0,
    originLot:source.id,loanId:loan.id,consumable:loan.consumable,
  };
  context.book.lots.set(borrowed.id,borrowed);
  return borrowed;
}

export function receiveLoan(context: Context, command: LoanReceiptCmd) {
  const {book,at}=context;
  const loan=loanOf(book,command.loan);
  check(!book.loanReceipts.has(command.receipt),'ALREADY_EXISTS','借拨签收单编号已出现');
  check(loan.status==='transit','STATE_NOT_IN_TRANSIT','只能签收已离仓且未关闭的借拨');
  const receiver=warehouse(book,command.receiver,false);
  check(receiver.id===loan.destination,'WRONG_RECEIVER','签收仓与借拨目的仓不同');
  const total=command.accepted+command.refused+command.missing;
  const processed=loan.accepted+loan.refused+loan.missing;
  check(total<=loan.quantity-processed,'RECEIPT_OVERAGE','累计借拨签收和差异超过借拨量');
  const source=lookup(book.lots,loan.lot,'批号');
  const article=lookup(book.articles,source.article,'物资');
  check(command.accepted===0 || freshAt(source,article,at),'NOT_FRESH_AT_RECEIPT',
    '实到批号不满足最短可使用时长，须按差异处理');
  source.loanTransit-=total;
  source.loanedOut+=command.accepted;
  source.held+=command.refused;
  source.lost+=command.missing;
  let borrowed: Lot | null=null;
  if (command.accepted>0) {
    borrowed=ensureBorrowedLot(context,loan);
    borrowed.total+=command.accepted;
    borrowed.available+=command.accepted;
  }
  loan.accepted+=command.accepted;
  loan.refused+=command.refused;
  loan.missing+=command.missing;
  const exceptions: string[]=[];
  if (command.refused>0) {
    exceptions.push(quarantine(context,{
      lot:source.id,shipment:null,line:null,loan:loan.id,origin:'loan-receipt',
      reason:command.reason!,total:command.refused,
    }).id);
  }
  const evidence: LoanReceipt={
    id:command.receipt,loan:loan.id,receiver:receiver.id,recordedAt:at,
    accepted:command.accepted,refused:command.refused,missing:command.missing,reason:command.reason,
  };
  book.loanReceipts.set(evidence.id,evidence);
  context.emit('loan.receipt',loan.id,[receiver.id,source.id,evidence.id,...(borrowed?[borrowed.id]:[])],{
    receipt:evidence.id,accepted:command.accepted,refused:command.refused,missing:command.missing,
    reason:command.reason,exceptions,
  });
  return {loan,receipt:evidence,borrowedLot:borrowed?.id??null,exceptions};
}

export function recoverLoan(context: Context, command: LoanRecover) {
  const {book,at}=context;
  const loan=loanOf(book,command.loan);
  check(loan.status==='transit' || loan.status==='closed','STATE_NOT_IN_TRANSIT','尚未离仓的借拨不能找回短少');
  check(command.quantity<=loan.missing-loan.recovered,'RECOVERY_OVERAGE','找回量超出仍未定位的实物');
  const lot=lookup(book.lots,loan.lot,'批号');
  loan.recovered+=command.quantity;
  lot.lost-=command.quantity;
  lot.held+=command.quantity;
  const item=quarantine(context,{
    lot:lot.id,shipment:null,line:null,loan:loan.id,origin:'loan-recovered',
    reason:command.note,total:command.quantity,
  });
  context.emit('loan.recover',loan.id,[loan.destination,lot.id,item.id],{
    quantity:command.quantity,stillMissing:loan.missing-loan.recovered,
  });
  return {loan,exception:item};
}

export function closeLoan(context: Context, command: LoanClose): Loan {
  const {book,at}=context;
  const loan=loanOf(book,command.loan);
  check(loan.status==='transit','STATE_NOT_IN_TRANSIT','借拨不在运输或签收阶段');
  check(loan.accepted+loan.refused+loan.missing===loan.quantity,'UNRECONCILED_LOAD','还有未说明去向的借拨实物');
  const moving=sum(book.loanReturns.values(),item=>item.loan===loan.id && item.receivedAt===null ? item.quantity : 0);
  check(moving===0,'RETURN_IN_TRANSIT','还有在途归还，不能关闭借拨单');
  loan.status='closed';
  loan.closedAt=at;
  context.emit('loan.close',loan.id,[loan.source,loan.destination,loan.lot,loan.borrowedLot],{
    accepted:loan.accepted,refused:loan.refused,missing:loan.missing-loan.recovered,
  });
  return loan;
}

export function returnLoan(context: Context, command: LoanReturnCmd): LoanReturn {
  const {book,at}=context;
  check(!book.loanReturns.has(command.ret),'ALREADY_EXISTS','归还单编号已使用');
  const loan=loanOf(book,command.loan);
  check(loan.status==='transit' || loan.status==='closed','LOAN_NOT_RECEIVED','借拨尚未形成可归还的入库量');
  const borrowed=lookup(book.lots,loan.borrowedLot,'借入批号');
  check(borrowed.loanId===loan.id && borrowed.originLot===loan.lot,'WRONG_LOT','归还批号与借拨单不一致');
  const outstanding=loanOutstanding(loan,borrowed);
  check(outstanding>0,'RETURN_NOT_OWED','该借拨已没有欠还数量');
  const available=returnableAvailable(book,borrowed);
  check(command.quantity<=available && command.quantity<=outstanding,
    'RETURN_OVER_COMMIT','归还只能使用尚未许诺的合规借入物资，且不能超过欠还量');
  check(borrowed.expiresAt>at,'LOT_EXPIRED','已过期物资不能作为归还离仓');
  check(!activeLoadLabels(book,command.ret).has(command.loadLabel),
    'LOAD_ALREADY_IN_TRANSIT','该装车编号仍在运输中');
  borrowed.available-=command.quantity;
  borrowed.returnTransit+=command.quantity;
  const item: LoanReturn={
    id:command.ret,loan:loan.id,lot:borrowed.id,quantity:command.quantity,
    accepted:0,refused:0,missing:0,departedAt:at,receivedAt:null,
    carrier:command.carrier,loadLabel:command.loadLabel,receiver:null,closed:false,
  };
  book.loanReturns.set(item.id,item);
  context.emit('loan.return',item.id,[loan.id,loan.source,loan.destination,borrowed.id],{
    loan:loan.id,lot:borrowed.id,quantity:command.quantity,
    carrier:command.carrier,loadLabel:command.loadLabel,
  });
  return item;
}

export function receiveLoanReturn(context: Context, command: LoanReturnReceiptCmd) {
  const {book,at}=context;
  const item=loanReturnOf(book,command.ret);
  check(!item.closed && item.receivedAt===null,'ALREADY_CLOSED','归还单已经签收');
  const loan=loanOf(book,item.loan);
  const receiver=warehouse(book,command.receiver,false);
  check(receiver.id===loan.source,'WRONG_RECEIVER','归还签收仓与源仓不同');
  const total=command.accepted+command.refused+command.missing;
  const done=item.accepted+item.refused+item.missing;
  check(total<=item.quantity-done,'RECEIPT_OVERAGE','累计归还签收和差异超过归还量');
  const borrowed=lookup(book.lots,item.lot,'借入批号');
  const source=lookup(book.lots,loan.lot,'批号');
  const article=lookup(book.articles,source.article,'物资');
  check(command.accepted===0 || freshAt(source,article,at),'NOT_FRESH_AT_RECEIPT',
    '归还批号不满足最短可使用时长，须按差异处理');
  borrowed.returnTransit-=total;
  source.loanedOut-=command.accepted;
  source.available+=command.accepted;
  borrowed.returned+=command.accepted;
  loan.returned+=command.accepted;
  borrowed.held+=command.refused;
  borrowed.lost+=command.missing;
  loan.returnRefused+=command.refused;
  loan.returnMissing+=command.missing;
  item.accepted+=command.accepted;
  item.refused+=command.refused;
  item.missing+=command.missing;
  item.receivedAt=at;
  item.receiver=receiver.id;
  const exceptions: string[]=[];
  if (command.refused>0) {
    exceptions.push(quarantine(context,{
      lot:borrowed.id,shipment:null,line:null,loan:loan.id,origin:'return-receipt',
      reason:command.reason!,total:command.refused,
    }).id);
  }
  context.emit('loan.return-receipt',item.id,[receiver.id,loan.id,borrowed.id,source.id,...exceptions],{
    accepted:command.accepted,refused:command.refused,missing:command.missing,
    reason:command.reason,exceptions,
  });
  return {ret:item,loan,exceptions};
}

export function closeLoanReturn(context: Context, command: LoanReturnClose): LoanReturn {
  const {book,at}=context;
  const item=loanReturnOf(book,command.ret);
  check(item.receivedAt!==null,'STATE_NOT_IN_TRANSIT','归还尚未签收，不能关闭');
  check(!item.closed,'ALREADY_CLOSED','归还单已经关闭');
  check(item.accepted+item.refused+item.missing===item.quantity,'UNRECONCILED_LOAD','还有未说明去向的归还实物');
  item.closed=true;
  context.emit('loan.return-close',item.id,[item.loan,item.lot],{at});
  return item;
}
