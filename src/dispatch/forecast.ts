
import type { Book, Demand, DemandLine, Lot, Site } from '../contracts/model.js';
import { admissibleLots, lookup, outlet, warehouse } from '../depot/inventory.js';
import { outstanding } from './allocation.js';
import { check, upperSeconds } from '../shared.js';

export interface ForecastInput {
  depots: string[];
  at: string;
  horizon: string;
  leadSeconds: number;
}

interface Portion {
  lot:string;
  depot:string;
  quantity:number;
}

interface ForecastLine {
  demand:string;
  destination:string;
  line:string;
  article:string;
  open:number;
  covered:number;
  short:number;
  portions:Portion[];
  reason:'covered'|'stock'|'destination-disabled'|'deadline';
}

interface ForecastLot {
  lot:string;
  depot:string;
  article:string;
  available:number;
  tentativelyAssigned:number;
  unassigned:number;
}

interface Totals {
  article:string;
  unit:string;
  open:number;
  covered:number;
  short:number;
}

class WorkingSupply {
  private readonly taken=new Map<string,number>();

  constructor(private readonly book:Book, private readonly depots: Site[]) {}

  matching(line:DemandLine, site:Site, arrival:string):Lot[] {
    const article=lookup(this.book.articles,line.article,'物资');
    return this.depots.filter(depot=>depot.enabled)
      .flatMap(depot=>admissibleLots(this.book,depot.id,article,site.destination,arrival))
      .sort((a,b)=>a.expiresAt.localeCompare(b.expiresAt) || a.arrivedAt.localeCompare(b.arrivedAt)
        || a.depot.localeCompare(b.depot,'en') || a.id.localeCompare(b.id,'en'));
  }

  take(lot:Lot, remaining:number):Portion|null {
    const alreadyTaken=this.taken.get(lot.id)??0;
    const quantity=Math.min(remaining,lot.available-alreadyTaken);
    if (!quantity) {
      return null;
    }
    this.taken.set(lot.id,alreadyTaken+quantity);
    return {lot:lot.id,depot:lot.depot,quantity};
  }

  balance():ForecastLot[] {
    const depots=new Set(this.depots.map(depot=>depot.id));
    const lots:ForecastLot[]=[];
    for (const lot of this.book.lots.values()) {
      if (depots.has(lot.depot) && lot.available) {
        const assigned=this.taken.get(lot.id)??0;
        lots.push({lot:lot.id,depot:lot.depot,article:lot.article,available:lot.available,
          tentativelyAssigned:assigned,unassigned:lot.available-assigned});
      }
    }
    return lots.sort((a,b)=>a.depot.localeCompare(b.depot,'en') || a.lot.localeCompare(b.lot,'en'));
  }
}

function forecastLine(supply:WorkingSupply, demand:Demand, line:DemandLine, site:Site,
                      arrival:string):ForecastLine {
  const open=outstanding(line);
  const info={demand:demand.id,destination:site.id,line:line.id,article:line.article,open};
  if (!site.enabled) {
    return {...info,covered:0,short:open,portions:[],reason:'destination-disabled'};
  }
  if (demand.due<arrival) {
    return {...info,covered:0,short:open,portions:[],reason:'deadline'};
  }
  let short=open;
  const portions:Portion[]=[];
  for (const lot of supply.matching(line,site,arrival)) {
    const taken=supply.take(lot,short);
    if (!taken) {
      continue;
    }
    short-=taken.quantity;
    portions.push(taken);
    if (short===0) {
      break;
    }
  }
  return {...info,covered:open-short,short,portions,reason:short?'stock':'covered'};
}

function groups(book:Book, rows:ForecastLine[]) {
  const totals=new Map<string,Totals>();
  const stops=new Map<string,{site:string;fullyCovered:number;shortLines:number;unreachable:number}>();
  for (const item of rows) {
    const group=totals.get(item.article)??{
      article:item.article,unit:lookup(book.articles,item.article,'物资').unit,open:0,covered:0,short:0,
    };
    group.open+=item.open;
    group.covered+=item.covered;
    group.short+=item.short;
    totals.set(item.article,group);

    const stop=stops.get(item.destination)??{site:item.destination,fullyCovered:0,shortLines:0,unreachable:0};
    if (item.reason==='covered') {
      stop.fullyCovered++;
    } else if (item.reason==='stock') {
      stop.shortLines++;
    } else {
      stop.unreachable++;
    }
    stops.set(item.destination,stop);
  }
  return {
    articles:[...totals.values()].sort((a,b)=>a.article.localeCompare(b.article,'en')),
    destinations:[...stops.values()].sort((a,b)=>a.site.localeCompare(b.site,'en')),
  };
}

export function forecast(book:Book,input:ForecastInput) {
  const {depots,at,leadSeconds,horizon}=input;
  check(horizon>=at,'INVALID_TIME','预测窗口结束早于准备时间',400);
  check(book.lastTime===null || at>=book.lastTime,'INVALID_TIME','计划只能根据当前台账预测未来',400);
  check(new Set(depots).size===depots.length,'DUPLICATE_ENTRY','仓库重复',400);
  const places=depots.map(key=>warehouse(book,key,false));
  const supply=new WorkingSupply(book,places);
  const arrival=upperSeconds(at,leadSeconds);
  const demands=[...book.demands.values()].filter(item=>item.status==='open' && item.due<=horizon)
    .sort((a,b)=>a.due.localeCompare(b.due) || a.raisedAt.localeCompare(b.raisedAt) || a.id.localeCompare(b.id,'en'));
  const lines:ForecastLine[]=[];
  let entirelyPromised=0;
  for (const demand of demands) {
    const site=outlet(book,demand.destination,false);
    const open=demand.lines.filter(line=>outstanding(line)>0);
    entirelyPromised+=Number(!open.length);
    for (const line of open) {
      lines.push(forecastLine(supply,demand,line,site,arrival));
    }
  }
  return {
    asOf:book.lastTime,
    at,
    horizon,
    arrival,
    lines,
    summary:groups(book,lines),
    lots:supply.balance(),
    unavailableDepots:places.filter(site=>!site.enabled).map(site=>site.id).sort(),
    entirelyPromised,
  };
}
