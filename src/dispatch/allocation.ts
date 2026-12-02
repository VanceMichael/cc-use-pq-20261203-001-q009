
import type { Command } from '../contracts/commands.js';
import type { Book, Context, Demand, DemandLine, Shipment, ShipmentLine } from '../contracts/model.js';
import { admissibleLots, lookup, outlet, warehouse } from '../depot/inventory.js';
import { check, sum } from '../shared.js';

type DemandOpen=Extract<Command,{type:'demand.open'}>;
type DemandCancel=Extract<Command,{type:'demand.cancel'}>;
type Reserve=Extract<Command,{type:'shipment.reserve'}>;
type CancelShipment=Extract<Command,{type:'shipment.cancel'}>;

export function demandLine(demand: Demand, key: string): DemandLine {
  const line=demand.lines.find(item=>item.id===key);
  check(line,'NOT_FOUND','需求行 '+key+' 不存在',404);
  return line;
}

export function updateDemand(demand: Demand): void {
  if (demand.status==='open' && demand.lines.every(line=>line.delivered===line.requested)) {
    demand.status='fulfilled';
  }
}

export function outstanding(line: DemandLine): number {
  return line.requested-line.delivered-line.committed;
}

export function openDemand(context: Context, command: DemandOpen) {
  const {book,at}=context;
  check(!book.demands.has(command.demand),'ALREADY_EXISTS','需求编号已存在');
  const site=outlet(book,command.destination);
  check(command.due>at,'LATE_DEMAND','需求截止必须晚于提出时间');
  for (const item of command.lines) {
    lookup(book.articles,item.article,'物资');
  }
  const demand: Demand={
    id:command.demand,
    destination:site.id,
    due:command.due,
    raisedAt:at,
    notes:command.notes,
    lines:command.lines.map(source=>({...source})),
    status:'open',
  };
  book.demands.set(demand.id,demand);
  context.emit('demand.open',demand.id,[site.id,...demand.lines.map(line=>line.article)],{
    due:demand.due,lines:demand.lines.map(line=>({id:line.id,article:line.article,quantity:line.requested})),
  });
  return demand;
}

export function cancelDemand(context: Context, command: DemandCancel) {
  const {book}=context;
  const demand=lookup(book.demands,command.demand,'需求');
  check(demand.status==='open','DEMAND_CLOSED','只有未结束的需求可撤销');
  check(demand.lines.every(line=>line.committed===0),'OPEN_COMMITMENT','需求还有已预留或在途的物资');
  check(![...book.shipments.values()].some(s=>s.demand===demand.id && s.status==='transit'),
    'OPEN_SHIPMENT','先结清在途交接再撤销需求');
  demand.status='cancelled';
  context.emit('demand.cancel',demand.id,[demand.destination],{
    reason:command.reason,delivered:sum(demand.lines,line=>line.delivered),
  });
  return demand;
}

interface Shortfall {
  line: string;
  requested: number;
  reserved: number;
  reason: 'stock' | 'already-covered';
}

function makeLine(id: string, demandLine: string, lot: string, quantity: number): ShipmentLine {
  return {id,demandLine,lot,quantity,accepted:0,refused:0,missing:0,recovered:0};
}

function placement(book: Book, demand: Demand, command: Reserve, group: Parameters<typeof admissibleLots>[3]) {
  const result: ShipmentLine[]=[];
  const shortfalls: Shortfall[]=[];
  const allocated=new Map<string,number>();
  for (const selected of command.selection) {
    const line=demandLine(demand,selected.line);
    const availableDemand=outstanding(line);
    const article=lookup(book.articles,line.article,'物资');
    let remaining=Math.min(selected.quantity,availableDemand);
    for (const lot of admissibleLots(book,command.depot,article,group,command.plannedArrival)) {
      const amount=Math.min(remaining,lot.available-(allocated.get(lot.id)??0));
      if (amount===0) {
        continue;
      }
      check(result.length<120,'TRUCK_LINES_LIMIT','一次出库最多使用 120 条批号分配行');
      result.push(makeLine('line-'+(result.length+1),line.id,lot.id,amount));
      allocated.set(lot.id,(allocated.get(lot.id)??0)+amount);
      remaining-=amount;
      if (!remaining) {
        break;
      }
    }
    const reserved=Math.min(selected.quantity,availableDemand)-remaining;
    if (reserved!==selected.quantity) {
      shortfalls.push({line:line.id,requested:selected.quantity,reserved,
        reason:remaining>0?'stock':'already-covered'});
    }
  }
  return {lines:result,shortfalls};
}

export function reserve(context: Context, command: Reserve) {
  const {book,at}=context;
  check(!book.shipments.has(command.shipment),'ALREADY_EXISTS','发运编号已使用');
  const demand=lookup(book.demands,command.demand,'需求');
  const site=outlet(book,demand.destination);
  warehouse(book,command.depot);
  check(demand.status==='open','DEMAND_CLOSED','只可为办理中的需求预留');
  check(command.plannedArrival>at && command.plannedArrival<=demand.due,
    'ARRIVAL_OUTSIDE_DEMAND','预计到达时间须在当前时间和需求截止之间');
  const outcome=placement(book,demand,command,site.destination);
  check(command.partial || outcome.shortfalls.length===0,'SHORTFALL',
    '整单预留失败，缺口行 '+outcome.shortfalls.map(item=>item.line).join('、'));
  check(outcome.lines.length>0,'NO_ALLOCATION','没有找到可用且仍有未满足需求的物资');
  for (const line of outcome.lines) {
    const lot=lookup(book.lots,line.lot,'批号');
    lot.available-=line.quantity;
    lot.reserved+=line.quantity;
    demandLine(demand,line.demandLine).committed+=line.quantity;
  }
  const shipment: Shipment={
    id:command.shipment,
    demand:demand.id,
    depot:command.depot,
    destination:demand.destination,
    plannedArrival:command.plannedArrival,
    createdAt:at,
    departedAt:null,
    closedAt:null,
    loadLabel:null,
    carrier:null,
    status:'loading',
    lines:outcome.lines,
  };
  book.shipments.set(shipment.id,shipment);
  context.emit('shipment.reserve',shipment.id,[demand.id,shipment.depot,...shipment.lines.map(line=>line.lot)],{
    destination:shipment.destination,plannedArrival:shipment.plannedArrival,
    portions:shipment.lines.map(line=>({line:line.id,demandLine:line.demandLine,lot:line.lot,quantity:line.quantity})),
    shortfalls:outcome.shortfalls,
  });
  return {shipment,shortfalls:outcome.shortfalls};
}

export function cancelShipment(context: Context, command: CancelShipment) {
  const {book,at}=context;
  const shipment=lookup(book.shipments,command.shipment,'发运');
  check(shipment.status==='loading','ALREADY_DEPARTED','只能取消尚未出库的发运');
  const demand=lookup(book.demands,shipment.demand,'需求');
  for (const line of shipment.lines) {
    const lot=lookup(book.lots,line.lot,'批号');
    lot.reserved-=line.quantity;
    lot.available+=line.quantity;
    demandLine(demand,line.demandLine).committed-=line.quantity;
  }
  shipment.status='cancelled';
  shipment.closedAt=at;
  context.emit('shipment.cancel',shipment.id,[shipment.demand,...shipment.lines.map(line=>line.lot)],{
    reason:command.reason,returned:sum(shipment.lines,line=>line.quantity),
  });
  return shipment;
}
