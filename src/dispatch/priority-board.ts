
import type { Book, Lot, Shipment } from '../contracts/model.js';
import { freshAt, warehouse } from '../depot/inventory.js';
import { sum, check, upperSeconds } from '../shared.js';

interface Risk {
  shipment:string;
  demand:string;
  destination:string;
  lot:string;
  line:string;
  quantity:number;
  risk:'cannot-arrive'|'ready';
}
interface FoodAge {
  lot:string;
  article:string;
  depot:string;
  nextCutoff:string;
  available:number;
  todayUsable:boolean;
  releasedNeeds:number;
  status:'expired'|'short-dated'|'check-soon'|'clear';
}

function minutes(at:string,seconds:number):number {
  return Math.floor((Date.parse(at)-seconds*1000)/60_000);
}

function cutoff(lot:Lot,minLife:number):string {
  return upperSeconds(lot.expiresAt,-minLife);
}

function shipmentRisk(book:Book,item:Shipment,at:string):Risk[] {
  const planned=item.plannedArrival>at?item.plannedArrival:at;
  const disabled=!book.sites.get(item.depot)!.enabled || !book.sites.get(item.destination)!.enabled;
  return item.lines.map(line=>{
    const lot=book.lots.get(line.lot)!;
    const article=book.articles.get(lot.article)!;
    return {
      shipment:item.id,
      demand:item.demand,
      destination:item.destination,
      lot:lot.id,
      line:line.id,
      quantity:line.quantity,
      risk:disabled || item.plannedArrival<=at || !freshAt(lot,article,planned)?'cannot-arrive':'ready',
    };
  });
}

function boardLine(book:Book,item:Lot,from:string,until:string):FoodAge {
  const article=book.articles.get(item.article)!;
  const nextCutoff=cutoff(item,article.minimumSecondsAtDelivery);
  const todayUsable=freshAt(item,article,from);
  const late=nextCutoff<until || item.expiresAt<=until;
  let status:FoodAge['status']='clear';
  if (item.expiresAt<=from) {
    status='expired';
  } else if (!todayUsable) {
    status='short-dated';
  } else if (late) {
    status='check-soon';
  }
  return {
    lot:item.id,
    article:item.article,
    depot:item.depot,
    nextCutoff,
    available:item.available,
    todayUsable,
    releasedNeeds:item.held,
    status,
  };
}

function expirySummary(book:Book,items:FoodAge[]) {
  const groups=new Map<string,FoodAge[]>();
  for (const item of items) {
    const list=groups.get(item.article)??[];
    list.push(item);
    groups.set(item.article,list);
  }
  return [...groups].map(([article,rows])=>({
    article,
    unit:book.articles.get(article)!.unit,
    expired:sum(rows.filter(row=>row.status==='expired'),row=>row.available),
    shortDated:sum(rows.filter(row=>row.status==='short-dated'),row=>row.available),
    checkSoon:sum(rows.filter(row=>row.status==='check-soon'),row=>row.available),
    held:sum(rows,row=>row.releasedNeeds),
  }));
}

export function depotBoard(book:Book,depot:string,at:string,until:string) {
  const site=warehouse(book,depot,false);
  check(until>=at,'INVALID_TIME','仓库观察区间时间顺序无效',400);
  const pending=[...book.shipments.values()].filter(shipment=>shipment.depot===site.id && shipment.status==='loading')
    .sort((a,b)=>a.plannedArrival.localeCompare(b.plannedArrival) || a.id.localeCompare(b.id,'en'));
  const byArrival=pending.filter(item=>item.plannedArrival<=until);
  const loads=byArrival.map(shipment=>({
    shipment:shipment.id,
    plannedArrival:shipment.plannedArrival,
    minutesUntilArrival:Math.floor((Date.parse(shipment.plannedArrival)-Date.parse(at))/60_000),
    lines:shipmentRisk(book,shipment,at),
  }));
  const loansOut=[...book.loans.values()].filter(loan=>loan.source===site.id
    && (loan.status==='loading' || loan.status==='transit'))
    .sort((a,b)=>a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id,'en'))
    .map(loan=>({
      loan:loan.id,destination:loan.destination,lot:loan.lot,borrowedLot:loan.borrowedLot,
      status:loan.status,quantity:loan.quantity,
      inTransit:loan.status==='transit'?loan.quantity-loan.accepted-loan.refused-loan.missing:0,
      accepted:loan.accepted,loadLabel:loan.loadLabel,returnDue:loan.returnDue,consumable:loan.consumable,
    }));
  const loansIn=[...book.loans.values()].filter(loan=>loan.destination===site.id
    && (loan.status==='loading' || loan.status==='transit'))
    .sort((a,b)=>a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id,'en'))
    .map(loan=>({
      loan:loan.id,source:loan.source,lot:loan.lot,borrowedLot:loan.borrowedLot,
      status:loan.status,quantity:loan.quantity,
      inTransit:loan.status==='transit'?loan.quantity-loan.accepted-loan.refused-loan.missing:0,
      accepted:loan.accepted,consumable:loan.consumable,
    }));
  const returning=[...book.loanReturns.values()].filter(item=>item.receivedAt===null
    && book.loans.get(item.loan)?.source===site.id)
    .map(item=>({ret:item.id,loan:item.loan,lot:item.lot,quantity:item.quantity,loadLabel:item.loadLabel}));
  const inventory=[...book.lots.values()].filter(item=>item.depot===depot && (item.available || item.held))
    .sort((a,b)=>a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id,'en'))
    .map(item=>boardLine(book,item,at,until));
  const cases=[...book.exceptions.values()].filter(item=>item.shipment===null && item.remaining>0
    && book.lots.get(item.lot)?.depot===depot).sort((a,b)=>a.openedAt.localeCompare(b.openedAt)
    || a.id.localeCompare(b.id,'en'));
  return {
    site,
    at,
    until,
    loads,
    laterLoads:pending.length-byArrival.length,
    loansOut,
    loansIn,
    returning,
    lots:inventory,
    summary:expirySummary(book,inventory),
    warehouseHolds:cases.map(item=>({
      id:item.id,
      lot:item.lot,
      remaining:item.remaining,
      openedAt:item.openedAt,
      ageInMinutes:Math.max(0,minutes(at,Math.floor(Date.parse(item.openedAt)/1000))),
      eligibleToRelease:item.loan===null && book.lots.get(item.lot)!.expiresAt>at && site.enabled,
    })),
  };
}
