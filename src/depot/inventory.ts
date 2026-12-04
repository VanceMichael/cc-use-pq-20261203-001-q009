
import type { Command } from '../contracts/commands.js';
import type { Article, Book, Context, Destination, Exception, Lot, Site } from '../contracts/model.js';
import { check, upperSeconds } from '../shared.js';

export function lookup<T>(registry: Map<string,T>, key: string, type: string): T {
  const item=registry.get(key);
  check(item!==undefined,'NOT_FOUND',type+' '+key+' 未登记',404);
  return item;
}

export function warehouse(book: Book, key: string, requireEnabled=true): Site {
  const site=lookup(book.sites,key,'仓库');
  check(site.kind==='depot','NOT_A_DEPOT','该地点不是仓库');
  check(!requireEnabled || site.enabled,'SITE_DISABLED','仓库暂停受理');
  return site;
}

export function outlet(book: Book, key: string, requireEnabled=true): Site {
  const site=lookup(book.sites,key,'接收点');
  check(site.kind==='distribution','NOT_A_DISTRIBUTION_SITE','该地点不是接收点');
  check(!requireEnabled || site.enabled,'SITE_DISABLED','接收点暂停受理');
  return site;
}

type SiteCommand=Extract<Command,{type:'site.register'|'site.toggle'|'article.register'}>;

export function directory(context: Context, command: SiteCommand) {
  const {book}=context;
  switch(command.type) {
    case 'site.register': {
      const site=command.site;
      check(!book.sites.has(site.id),'ALREADY_EXISTS','地点编号已使用');
      book.sites.set(site.id,site);
      context.emit(command.type,site.id,[],site);
      return site;
    }
    case 'site.toggle': {
      const site=lookup(book.sites,command.site,'地点');
      check(site.enabled!==command.enabled,'NO_CHANGE','地点状态已经一致');
      site.enabled=command.enabled;
      context.emit(command.type,site.id,[],{enabled:site.enabled});
      return site;
    }
    case 'article.register': {
      const article=command.article;
      check(!book.articles.has(article.id),'ALREADY_EXISTS','物资编号已使用');
      book.articles.set(article.id,article);
      context.emit(command.type,article.id,[],article);
      return article;
    }
  }
}

export function freshAt(lot: Lot, article: Article, at: string): boolean {
  return lot.expiresAt>at && lot.expiresAt>=upperSeconds(at,article.minimumSecondsAtDelivery);
}

export function stockReason(lot: Lot, article: Article, group: Destination, arrival: string) {
  if (lot.consumable===false) {
    return 'loan-return-only' as const;
  }
  if (!lot.allowed.includes(group)) {
    return 'donor-restriction' as const;
  }
  if (!freshAt(lot,article,arrival)) {
    return 'shelf-life' as const;
  }
  if (lot.available===0) {
    return 'unavailable' as const;
  }
  return 'eligible' as const;
}

export function admissibleLots(book: Book, depot: string, article: Article, group: Destination, arrival: string): Lot[] {
  return [...book.lots.values()].filter(lot => lot.depot===depot && lot.article===article.id
    && lot.consumable!==false
    && stockReason(lot,article,group,arrival)==='eligible')
    .sort((a,b)=>a.expiresAt.localeCompare(b.expiresAt) || a.arrivedAt.localeCompare(b.arrivedAt)
      || a.id.localeCompare(b.id,'en'));
}

type NewException=Pick<Exception,'lot'|'shipment'|'line'|'origin'|'reason'|'total'> & { loan?: string | null };

export function quarantine(context: Context, source: NewException): Exception {
  const key='case-'+(context.book.events+1);
  const item: Exception={
    ...source,
    loan:source.loan??null,
    id:key,
    openedAt:context.at,
    remaining:source.total,
    released:0,
    disposed:0,
    closedAt:null,
  };
  context.book.exceptions.set(key,item);
  context.emit('exception.open',key,[source.lot,...(source.shipment?[source.shipment]:[]),
    ...(source.loan?[source.loan]:[])],{
    origin:source.origin,reason:source.reason,quantity:source.total,line:source.line,loan:item.loan,
  });
  return item;
}

type LotReceive=Extract<Command,{type:'lot.receive'}>;
type LotHold=Extract<Command,{type:'lot.hold'}>;
type Decision=Extract<Command,{type:'exception.decide'}>;

export function receive(context: Context, command: LotReceive) {
  const {book,at}=context;
  check(!book.lots.has(command.lot),'ALREADY_EXISTS','该批号已存在');
  const place=warehouse(book,command.depot);
  const article=lookup(book.articles,command.article,'物资');
  check(command.condition==='held' || command.expiresAt>at,
    'LOT_EXPIRED','过期物资只能登记为隔离');
  const held=command.condition==='held' ? command.quantity : 0;
  const lot: Lot={
    id:command.lot,
    article:article.id,
    depot:place.id,
    donatedBy:command.donatedBy,
    allowed:[...command.allowed],
    expiresAt:command.expiresAt,
    arrivedAt:at,
    total:command.quantity,
    available:command.quantity-held,
    held,
    reserved:0,transit:0,delivered:0,disposed:0,lost:0,
    loanReserved:0,loanTransit:0,loanedOut:0,returnTransit:0,returned:0,
    originLot:null,loanId:null,consumable:true,
  };
  book.lots.set(lot.id,lot);
  context.emit('lot.receive',lot.id,[lot.depot,lot.article],{quantity:lot.total,held,expiresAt:lot.expiresAt,allowed:lot.allowed});
  const item=held ? quarantine(context,{
    lot:lot.id,shipment:null,line:null,origin:'depot-intake',reason:command.reason!,total:held,
  }) : null;
  return {lot,exception:item?.id??null};
}

export function hold(context: Context, command: LotHold) {
  const lot=lookup(context.book.lots,command.lot,'批号');
  check(lot.available>=command.quantity,'STOCK_UNAVAILABLE','只能隔离当前在库且尚未承诺的实物');
  lot.available-=command.quantity;
  lot.held+=command.quantity;
  return quarantine(context,{lot:lot.id,shipment:null,line:null,origin:'depot-inspection',
    reason:command.reason,total:command.quantity});
}

export function decide(context: Context, command: Decision) {
  const item=lookup(context.book.exceptions,command.exception,'隔离记录');
  const lot=lookup(context.book.lots,item.lot,'批号');
  check(item.remaining>=command.quantity,'ALREADY_DISPOSED','数量超出尚待处置的物资');
  if (command.decision==='release') {
    check(item.shipment===null && item.loan===null,'AT_DESTINATION','异地拒收或找回物资只能就地处置');
    check(lot.expiresAt>context.at,'LOT_EXPIRED','已过期物资不能恢复供应');
    warehouse(context.book,lot.depot);
    lot.available+=command.quantity;
    item.released+=command.quantity;
  } else {
    lot.disposed+=command.quantity;
    item.disposed+=command.quantity;
  }
  lot.held-=command.quantity;
  item.remaining-=command.quantity;
  if (item.remaining===0) {
    item.closedAt=context.at;
  }
  context.emit('exception.decide',item.id,[lot.id,...(item.shipment?[item.shipment]:[])],{
    decision:command.decision,quantity:command.quantity,note:command.note,remaining:item.remaining,
  });
  return {exception:item,lot};
}
