
import type { Book } from '../contracts/model.js';
import { lookup, freshAt } from '../depot/inventory.js';
import { check, sum, upperSeconds } from '../shared.js';
import { demandLine } from './allocation.js';

export function manifest(book:Book, shipmentId:string) {
  const shipment=lookup(book.shipments,shipmentId,'发运');
  check(shipment.status!=='cancelled','SHIPMENT_CANCELLED','预留已释放，不能生成装车单');
  const depot=lookup(book.sites,shipment.depot,'仓库');
  const destination=lookup(book.sites,shipment.destination,'接收点');
  const demand=lookup(book.demands,shipment.demand,'需求');
  const lines=shipment.lines.map(row=>{
    const lot=lookup(book.lots,row.lot,'批号');
    const article=lookup(book.articles,lot.article,'物资');
    const requested=demandLine(demand,row.demandLine);
    return {
      allocation:row.id,
      demandLine:requested.id,
      lot:lot.id,
      article:article.id,
      description:article.label,
      label:article.unit,
      amount:row.quantity,
      expiresAt:lot.expiresAt,
      distributionGroup:destination.destination,
      donor:lot.donatedBy,
      unloaded:row.accepted+row.refused,
      declaredMissing:row.missing-row.recovered,
      recovered:row.recovered,
      minimumLifetimeSeconds:article.minimumSecondsAtDelivery,
      freshnessAtPlannedArrival:freshAt(lot,article,shipment.plannedArrival),
      lastArrivalWithBuffer:upperSeconds(lot.expiresAt,-article.minimumSecondsAtDelivery),
    };
  });
  const articles=new Map<string,typeof lines>();
  for (const line of lines) {
    const group=articles.get(line.article)??[];
    group.push(line);
    articles.set(line.article,group);
  }
  const packing=[...articles].sort(([a],[b])=>a.localeCompare(b,'en')).map(([article,rows])=>({
    article,
    label:rows[0].label,
    pieces:sum(rows,line=>line.amount),
    lotCount:new Set(rows.map(line=>line.lot)).size,
    earliestExpiry:rows.map(line=>line.expiresAt).sort()[0],
  }));
  return {
    shipment:shipmentId,
    status:shipment.status,
    demand:demand.id,
    deadline:demand.due,
    depot:{id:depot.id,label:depot.label},
    destination:{id:destination.id,label:destination.label},
    carrier:shipment.carrier,
    loadLabel:shipment.loadLabel,
    plannedArrival:shipment.plannedArrival,
    canBeLoaded:shipment.status==='loading' && depot.enabled && destination.enabled,
    packing,
    lines,
  };
}
