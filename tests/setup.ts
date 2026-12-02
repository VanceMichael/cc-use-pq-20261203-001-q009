
import { Store } from '../src/store.js';

export const hour=(h:number)=>'2026-12-03T'+String(h).padStart(2,'0')+':00:00Z';
export const exec=(store:Store,type:string,values:Record<string,unknown>,key:string,ifRevision?:number)=>
  store.submit({key,ifRevision,command:{type,...values}});
export const inspect=<T>(value:unknown):T=>value as T;

export function facility(store:Store) {
  exec(store,'site.register',{site:'hub',label:'物资仓',kind:'depot',destination:'general'},'establish-hub');
  exec(store,'site.register',{site:'annex',label:'备用仓',kind:'depot',destination:'general'},'establish-annex');
  exec(store,'site.register',{site:'camp',label:'安置点',kind:'distribution',destination:'shelter'},'establish-camp');
  exec(store,'site.register',{site:'clinic',label:'供给点',kind:'distribution',destination:'clinic'},'establish-clinic');
  exec(store,'article.register',{article:'water',label:'饮用水',kind:'drinking-water',unit:'箱',minimumSecondsAtDelivery:3600},'water');
  exec(store,'article.register',{article:'tent',label:'帐篷',kind:'shelter-supply',unit:'顶',minimumSecondsAtDelivery:0},'tent');
}
export function receive(store:Store,lot:string,overrides:Record<string,unknown>={}) {
  return exec(store,'lot.receive',{lot,depot:'hub',article:'water',donatedBy:'社区',expiresAt:hour(13),
    allowed:['shelter','clinic'],quantity:10,condition:'available',...overrides},'receive-'+lot);
}
export function need(store:Store,demand='need',overrides:Record<string,unknown>={}) {
  return exec(store,'demand.open',{demand,destination:'camp',due:hour(11),notes:'当班补充',
    lines:[{line:'water-line',article:'water',quantity:10}],...overrides},'open-'+demand);
}
export function reserve(store:Store,shipment='ship',overrides:Record<string,unknown>={}) {
  return exec(store,'shipment.reserve',{shipment,demand:'need',depot:'hub',plannedArrival:hour(9),partial:false,
    selection:[{line:'water-line',quantity:10}],...overrides},'reserve-'+shipment);
}
export function depart(store:Store,shipment='ship',loadLabel='truck') {
  return exec(store,'shipment.depart',{shipment,carrier:'当班司机',loadLabel},'depart-'+shipment);
}
export function receipt(store:Store,id:string,lines:Record<string,unknown>[],overrides:Record<string,unknown>={}) {
  return exec(store,'shipment.receipt',{shipment:'ship',receipt:id,receiver:'camp',lines,...overrides},'receipt-'+id);
}
export function running(store:Store) {
  facility(store);
  receive(store,'river');
  need(store);
  reserve(store);
  depart(store);
}
export function session() {
  let now=hour(6);
  const store=new Store(':memory:',()=>new Date(now));
  function setClock(value:string) {
    now=value;
  }
  return {store,setClock};
}
