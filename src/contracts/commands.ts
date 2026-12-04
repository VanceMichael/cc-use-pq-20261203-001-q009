
import { check, count, id, indexOfUnique, instant, keys, label, list, object, pick } from '../shared.js';
import { destinations, type Article, type DemandLine, type HeldState, type ReceiptLine, type Refusal, type Resolution, type Site } from './model.js';

export type Command =
  | { type: 'site.register'; site: Site }
  | { type: 'site.toggle'; site: string; enabled: boolean }
  | { type: 'article.register'; article: Article }
  | { type: 'lot.receive'; lot: string; depot: string; article: string; donatedBy: string;
      expiresAt: string; allowed: Site['destination'][]; quantity: number; condition: HeldState; reason: string | null }
  | { type: 'lot.hold'; lot: string; quantity: number; reason: string }
  | { type: 'exception.decide'; exception: string; quantity: number; decision: Resolution; note: string }
  | { type: 'demand.open'; demand: string; destination: string; due: string; notes: string; lines: DemandLine[] }
  | { type: 'demand.cancel'; demand: string; reason: string }
  | { type: 'shipment.reserve'; shipment: string; demand: string; depot: string; plannedArrival: string;
      selection: { line: string; quantity: number }[]; partial: boolean }
  | { type: 'shipment.depart'; shipment: string; carrier: string; loadLabel: string }
  | { type: 'shipment.cancel'; shipment: string; reason: string }
  | { type: 'shipment.receipt'; shipment: string; receipt: string; receiver: string; lines: ReceiptLine[] }
  | { type: 'shipment.close'; shipment: string }
  | { type: 'shipment.recover'; shipment: string; line: string; quantity: number; note: string }
  | { type: 'loan.open'; loan: string; source: string; destination: string; lot: string; borrowedLot: string;
      quantity: number; returnDue: string | null; consumable: boolean }
  | { type: 'loan.depart'; loan: string; carrier: string; loadLabel: string }
  | { type: 'loan.cancel'; loan: string; reason: string }
  | { type: 'loan.receipt'; loan: string; receipt: string; receiver: string; accepted: number;
      refused: number; missing: number; reason: Refusal | null }
  | { type: 'loan.recover'; loan: string; quantity: number; note: string }
  | { type: 'loan.close'; loan: string }
  | { type: 'loan.return'; ret: string; loan: string; quantity: number; carrier: string; loadLabel: string }
  | { type: 'loan.return-receipt'; ret: string; receiver: string; accepted: number;
      refused: number; missing: number; reason: Refusal | null }
  | { type: 'loan.return-close'; ret: string };

export interface Envelope {
  key: string;
  ifRevision: number | null;
  command: Command;
}

function flag(value: unknown, name: string): boolean {
  check(typeof value === 'boolean', 'INVALID_INPUT', name + ' 需要 true 或 false', 400);
  return value;
}

function uniqueArray<T>(value: unknown, name: string, maximum: number, parse: (value: unknown) => T,
                         getKey: (entry: T) => string): T[] {
  const entries = list(value, name, maximum).map(parse);
  indexOfUnique(entries, getKey, name);
  return entries;
}

function siteCommand(raw: Record<string, unknown>): Command {
  keys(raw, ['type','site','label','kind','destination']);
  return {
    type:'site.register',
    site:{
      id:id(raw.site,'site'),
      label:label(raw.label,'label'),
      kind:pick(raw.kind,['depot','distribution'],'kind'),
      destination:pick(raw.destination,destinations,'destination'),
      enabled:true,
    },
  };
}

function articleCommand(raw: Record<string, unknown>): Command {
  keys(raw,['type','article','label','kind','unit','minimumSecondsAtDelivery']);
  return {
    type:'article.register',
    article:{
      id:id(raw.article,'article'),
      label:label(raw.label,'label'),
      kind:pick(raw.kind,['food','drinking-water','shelter-supply'],'kind'),
      unit:label(raw.unit,'unit',24),
      minimumSecondsAtDelivery:count(raw.minimumSecondsAtDelivery,'minimumSecondsAtDelivery',0,31_536_000),
    },
  };
}

function lotCommand(raw: Record<string, unknown>): Command {
  keys(raw,['type','lot','depot','article','donatedBy','expiresAt','allowed','quantity','condition','reason']);
  const condition=pick(raw.condition,['available','held'],'condition');
  check(condition==='held' || raw.reason===undefined, 'INVALID_INPUT','可入库物资无需冻结说明',400);
  return {
    type:'lot.receive',
    lot:id(raw.lot,'lot'),
    depot:id(raw.depot,'depot'),
    article:id(raw.article,'article'),
    donatedBy:label(raw.donatedBy,'donatedBy'),
    expiresAt:instant(raw.expiresAt,'expiresAt'),
    allowed:uniqueArray(raw.allowed,'allowed',destinations.length,v=>pick(v,destinations,'allowed'),v=>v).sort(),
    quantity:count(raw.quantity,'quantity'),
    condition,
    reason:condition==='held'?label(raw.reason,'reason'):null,
  };
}

function demandCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','demand','destination','due','notes','lines']);
  return {
    type:'demand.open',
    demand:id(raw.demand,'demand'),
    destination:id(raw.destination,'destination'),
    due:instant(raw.due,'due'),
    notes:label(raw.notes,'notes',320),
    lines:uniqueArray(raw.lines,'lines',24,entry=>{
      const line=object(entry,'line');
      keys(line,['line','article','quantity']);
      return { id:id(line.line,'line'),article:id(line.article,'article'),requested:count(line.quantity,'quantity'),
        committed:0,delivered:0 };
    },line=>line.id).sort((a,b)=>a.id.localeCompare(b.id,'en')),
  };
}

function reserveCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','shipment','demand','depot','plannedArrival','selection','partial']);
  return {
    type:'shipment.reserve',
    shipment:id(raw.shipment,'shipment'),
    demand:id(raw.demand,'demand'),
    depot:id(raw.depot,'depot'),
    plannedArrival:instant(raw.plannedArrival,'plannedArrival'),
    selection:uniqueArray(raw.selection,'selection',24,entry=>{
      const row=object(entry,'selection');
      keys(row,['line','quantity']);
      return {line:id(row.line,'line'),quantity:count(row.quantity,'quantity')};
    },row=>row.line).sort((a,b)=>a.line.localeCompare(b.line,'en')),
    partial:flag(raw.partial,'partial'),
  };
}

function receiptCommand(raw:Record<string,unknown>):Command {
  keys(raw,['type','shipment','receipt','receiver','lines']);
  return {
    type:'shipment.receipt',
    shipment:id(raw.shipment,'shipment'),
    receipt:id(raw.receipt,'receipt'),
    receiver:id(raw.receiver,'receiver'),
    lines:uniqueArray(raw.lines,'lines',120,entry=>{
      const row=object(entry,'receipt line');
      keys(row,['line','accepted','refused','missing','reason']);
      const accepted=count(row.accepted,'accepted',0);
      const refused=count(row.refused,'refused',0);
      const missing=count(row.missing,'missing',0);
      check(accepted+refused+missing>0 && accepted+refused+missing<=1_000_000,
        'INVALID_INPUT','签收行处理数量不在范围内',400);
      check(refused>0 || row.reason===undefined,'INVALID_INPUT','没有拒收数量时不能填写拒收原因',400);
      return {
        line:id(row.line,'line'),
        accepted,refused,missing,
        reason:refused>0?pick(row.reason,['damaged','expired','wrong-label'],'reason'):null,
      };
    },row=>row.line).sort((a,b)=>a.line.localeCompare(b.line,'en')),
  };
}

function refusalReason(value: unknown, present: number): Refusal | null {
  check(present>0 || value===undefined,'INVALID_INPUT','没有拒收数量时不能填写拒收原因',400);
  if (present===0) {
    return null;
  }
  return pick<Refusal>(value,['damaged','expired','wrong-label'],'reason');
}

function loanOpenCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','loan','source','destination','lot','borrowedLot','quantity','returnDue','consumable']);
  return {
    type:'loan.open',
    loan:id(raw.loan,'loan'),
    source:id(raw.source,'source'),
    destination:id(raw.destination,'destination'),
    lot:id(raw.lot,'lot'),
    borrowedLot:id(raw.borrowedLot,'borrowedLot'),
    quantity:count(raw.quantity,'quantity'),
    returnDue:raw.returnDue===undefined || raw.returnDue===null ? null : instant(raw.returnDue,'returnDue'),
    consumable:flag(raw.consumable,'consumable'),
  };
}

function loanReceiptCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','loan','receipt','receiver','accepted','refused','missing','reason']);
  const accepted=count(raw.accepted,'accepted',0);
  const refused=count(raw.refused,'refused',0);
  const missing=count(raw.missing,'missing',0);
  check(accepted+refused+missing>0 && accepted+refused+missing<=1_000_000,
    'INVALID_INPUT','借拨签收数量不在范围内',400);
  return {
    type:'loan.receipt',
    loan:id(raw.loan,'loan'),
    receipt:id(raw.receipt,'receipt'),
    receiver:id(raw.receiver,'receiver'),
    accepted,refused,missing,
    reason:refusalReason(raw.reason,refused),
  };
}

function loanReturnReceiptCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','ret','receiver','accepted','refused','missing','reason']);
  const accepted=count(raw.accepted,'accepted',0);
  const refused=count(raw.refused,'refused',0);
  const missing=count(raw.missing,'missing',0);
  check(accepted+refused+missing>0 && accepted+refused+missing<=1_000_000,
    'INVALID_INPUT','归还签收数量不在范围内',400);
  return {
    type:'loan.return-receipt',
    ret:id(raw.ret,'ret'),
    receiver:id(raw.receiver,'receiver'),
    accepted,refused,missing,
    reason:refusalReason(raw.reason,refused),
  };
}

export function parseCommand(input: unknown): Command {
  const raw=object(input,'command');
  switch(raw.type) {    case 'site.register':
      return siteCommand(raw);
    case 'site.toggle':
      keys(raw,['type','site','enabled']);
      return {type:raw.type,site:id(raw.site,'site'),enabled:flag(raw.enabled,'enabled')};
    case 'article.register':
      return articleCommand(raw);
    case 'lot.receive':
      return lotCommand(raw);
    case 'lot.hold':
      keys(raw,['type','lot','quantity','reason']);
      return {type:raw.type,lot:id(raw.lot,'lot'),quantity:count(raw.quantity,'quantity'),reason:label(raw.reason,'reason')};
    case 'exception.decide':
      keys(raw,['type','exception','quantity','decision','note']);
      return {type:raw.type,exception:id(raw.exception,'exception'),quantity:count(raw.quantity,'quantity'),
        decision:pick(raw.decision,['release','dispose'],'decision'),note:label(raw.note,'note')};
    case 'demand.open':
      return demandCommand(raw);
    case 'demand.cancel':
      keys(raw,['type','demand','reason']);
      return {type:raw.type,demand:id(raw.demand,'demand'),reason:label(raw.reason,'reason')};
    case 'shipment.reserve':
      return reserveCommand(raw);
    case 'shipment.depart':
      keys(raw,['type','shipment','carrier','loadLabel']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment'),carrier:label(raw.carrier,'carrier'),
        loadLabel:id(raw.loadLabel,'loadLabel')};
    case 'shipment.cancel':
      keys(raw,['type','shipment','reason']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment'),reason:label(raw.reason,'reason')};
    case 'shipment.receipt':
      return receiptCommand(raw);
    case 'shipment.close':
      keys(raw,['type','shipment']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment')};
    case 'shipment.recover':
      keys(raw,['type','shipment','line','quantity','note']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment'),line:id(raw.line,'line'),
        quantity:count(raw.quantity,'quantity'),note:label(raw.note,'note')};
    case 'loan.open':
      return loanOpenCommand(raw);
    case 'loan.depart':
      keys(raw,['type','loan','carrier','loadLabel']);
      return {type:raw.type,loan:id(raw.loan,'loan'),carrier:label(raw.carrier,'carrier'),
        loadLabel:id(raw.loadLabel,'loadLabel')};
    case 'loan.cancel':
      keys(raw,['type','loan','reason']);
      return {type:raw.type,loan:id(raw.loan,'loan'),reason:label(raw.reason,'reason')};
    case 'loan.receipt':
      return loanReceiptCommand(raw);
    case 'loan.recover':
      keys(raw,['type','loan','quantity','note']);
      return {type:raw.type,loan:id(raw.loan,'loan'),quantity:count(raw.quantity,'quantity'),
        note:label(raw.note,'note')};
    case 'loan.close':
      keys(raw,['type','loan']);
      return {type:raw.type,loan:id(raw.loan,'loan')};
    case 'loan.return':
      keys(raw,['type','ret','loan','quantity','carrier','loadLabel']);
      return {type:raw.type,ret:id(raw.ret,'ret'),loan:id(raw.loan,'loan'),
        quantity:count(raw.quantity,'quantity'),carrier:label(raw.carrier,'carrier'),
        loadLabel:id(raw.loadLabel,'loadLabel')};
    case 'loan.return-receipt':
      return loanReturnReceiptCommand(raw);
    case 'loan.return-close':
      keys(raw,['type','ret']);
      return {type:raw.type,ret:id(raw.ret,'ret')};
    default:
      check(false,'UNKNOWN_COMMAND','无法识别的业务操作',400);
  }
}

export function parseEnvelope(input: unknown): Envelope {
  const raw=object(input,'request');
  keys(raw,['key','ifRevision','command']);
  return {
    key:id(raw.key,'key'),
    ifRevision:raw.ifRevision===undefined || raw.ifRevision===null ? null : count(raw.ifRevision,'ifRevision',0,Number.MAX_SAFE_INTEGER),
    command:parseCommand(raw.command),
  };
}
