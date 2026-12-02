
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Demand, Exception, Shipment } from '../src/contracts/model.js';
import { reconcile } from '../src/depot/reconcile.js';
import { view } from '../src/depot/queries.js';
import { depart, exec, facility, hour, inspect, need, receipt, receive, reserve, running, session } from './setup.js';

test('a partial receipt accepts some, isolates damage, and leaves an unprocessed tail in transit', t=>{
  const {store}=session();
  t.after(()=>store.close());
  running(store);
  const result=inspect<{shipment:Shipment;demand:Demand;exceptions:string[]}>(
    receipt(store,'partial',[{line:'line-1',accepted:3,refused:2,missing:1,reason:'damaged'}]).acknowledgement.result);
  assert.equal(result.shipment.status,'transit');
  assert.deepEqual(result.shipment.lines.map(l=>[l.accepted,l.refused,l.missing]),[[3,2,1]]);
  assert.deepEqual(result.demand.lines.map(l=>[l.delivered,l.committed]),[[3,4]]);
  assert.equal(result.exceptions.length,1);
  const lot=store.read(book=>book.lots.get('river')!);
  assert.deepEqual([lot.available,lot.held,lot.transit,lot.delivered,lot.lost],[0,2,4,3,1]);
  assert.throws(()=>exec(store,'shipment.close',{shipment:'ship'},'close'),/未说明去向/);
  receipt(store,'last',[{line:'line-1',accepted:4,refused:0,missing:0}]);
  exec(store,'shipment.close',{shipment:'ship'},'close');
  const demand=store.read(book=>book.demands.get('need')!);
  assert.equal(demand.status,'open');
  assert.deepEqual(demand.lines.map(l=>[l.delivered,l.committed]),[[7,0]]);
  assert.equal(store.read(book=>book.shipments.get('ship')!.status),'closed');
});

test('a bad second receipt row rolls back the valid first row and its quarantine event', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'first',{quantity:5});
  receive(store,'second',{quantity:5});
  need(store);
  reserve(store);
  depart(store);
  const before=store.inspectIntegrity();
  const lines=[{line:'line-1',accepted:0,refused:1,missing:0,reason:'wrong-label'},
    {line:'line-2',accepted:6,refused:0,missing:0}];
  assert.throws(()=>receipt(store,'rejected',lines),/超过发运量/);
  assert.deepEqual(store.inspectIntegrity(),before);
  assert.equal(store.read(book=>book.lots.get('first')!.transit),5);
  assert.equal(store.read(book=>book.exceptions.size),0);
  assert.equal(store.read(book=>book.receipts.size),0);
  const fixed=receipt(store,'rejected',[lines[0],{...lines[1],accepted:5}]);
  assert.equal(fixed.acknowledgement.revision,before.revision+1);
  assert.equal(store.read(book=>book.exceptions.size),1);
});

test('destination suspension blocks new allocations but preserves ability to account for already shipped stock',t=>{
  const {store}=session();
  t.after(()=>store.close());
  running(store);
  exec(store,'site.toggle',{site:'camp',enabled:false},'camp-paused');
  assert.throws(()=>reserve(store,'new'),/接收点暂停受理/);
  assert.throws(()=>receipt(store,'other',[{line:'line-1',accepted:10,refused:0,missing:0}],{receiver:'clinic'}),
    /与原发运接收点不同/);
  const signed=inspect<{demand:Demand}>(receipt(store,'right',[{line:'line-1',accepted:10,refused:0,missing:0}]).acknowledgement.result);
  assert.equal(signed.demand.status,'fulfilled');
  assert.equal(signed.demand.lines[0].committed,0);
  assert.equal(signed.demand.lines[0].delivered,10);
  const board=store.read(book=>view(book,{kind:'board',site:'camp',at:hour(9),through:hour(12)}));
  const data=inspect<{site:{enabled:boolean};needs:unknown[]}>(board);
  assert.equal(data.site.enabled,false);
  assert.deepEqual(data.needs,[]);
});

test('a late shipment cannot claim items below their shelf-life buffer and can record the real refusal', t=>{
  const {store,setClock}=session();
  t.after(()=>store.close());
  running(store);
  setClock('2026-12-03T12:00:01Z');
  assert.throws(()=>receipt(store,'try',[{line:'line-1',accepted:10,refused:0,missing:0}]),/最短可使用时长/);
  assert.equal(store.read(book=>book.lots.get('river')!.transit),10);
  const decision=inspect<{exceptions:string[]}>(receipt(store,'try',[
    {line:'line-1',accepted:0,refused:10,missing:0,reason:'expired'},
  ]).acknowledgement.result);
  exec(store,'shipment.close',{shipment:'ship'},'close');
  assert.throws(()=>exec(store,'exception.decide',{exception:decision.exceptions[0],quantity:10,decision:'release',note:'重新派送'},'release'),
    /只能就地处置/);
  exec(store,'exception.decide',{exception:decision.exceptions[0],quantity:10,decision:'dispose',note:'销毁'},'disposal');
  assert.deepEqual(store.read(book=>{
    const result=book.lots.get('river')!;
    return [result.available,result.transit,result.delivered,result.held,result.disposed,result.lost];
  }),[0,0,0,0,10,0]);
});

test('late recovery updates custody without inflating completed delivery',t=>{
  const {store,setClock}=session();
  t.after(()=>store.close());
  running(store);
  setClock(hour(9));
  receipt(store,'signed',[{line:'line-1',accepted:6,refused:1,missing:3,reason:'damaged'}]);
  exec(store,'shipment.close',{shipment:'ship'},'close');
  setClock(hour(10));
  const recovered=inspect<{shipment:Shipment;exception:Exception}>(
    exec(store,'shipment.recover',{shipment:'ship',line:'line-1',quantity:2,note:'后仓发现'},'recover').acknowledgement.result);
  assert.equal(recovered.exception.origin,'recovered');
  assert.equal(recovered.shipment.status,'closed');
  assert.equal(recovered.shipment.lines[0].recovered,2);
  assert.throws(()=>exec(store,'shipment.recover',{shipment:'ship',line:'line-1',quantity:2,note:'又找到'},'another'),/超出仍未定位/);
  const lot=store.read(b=>b.lots.get('river')!);
  assert.deepEqual([lot.delivered,lot.disposed,lot.lost,lot.held],[6,0,1,3]);
  const demand=store.read(b=>b.demands.get('need')!);
  assert.deepEqual([demand.lines[0].delivered,demand.lines[0].committed,demand.status],[6,0,'open']);
  const handover=inspect<{shipments:({lines:{stillMissing:number}[]})[]}>(
    store.read(b=>view(b,{kind:'demand',demand:'need'})));
  assert.equal(handover.shipments[0].lines[0].stillMissing,1);
});

test('truck load labels cannot identify two active loads and become reusable after closure',t=>{
  const {store}=session();
  t.after(()=>store.close());
  running(store);
  receive(store,'other');
  need(store,'need-two');
  reserve(store,'second',{demand:'need-two'});
  assert.throws(()=>depart(store,'second','truck'),/装车编号仍在运输中/);
  assert.equal(store.read(b=>b.shipments.get('second')!.status),'loading');
  receipt(store,'signed',[{line:'line-1',accepted:0,refused:0,missing:10}]);
  assert.throws(()=>exec(store,'demand.cancel',{demand:'need',reason:'取消'},'cancel-need'),/先结清在途交接/);
  exec(store,'shipment.close',{shipment:'ship'},'close');
  depart(store,'second','truck');
  assert.equal(store.read(b=>b.shipments.get('second')!.status),'transit');
});

test('cross-check detects an inconsistent shipment aggregate and wrong linkage independently',t=>{
  const {store}=session();
  t.after(()=>store.close());
  running(store);
  receipt(store,'first',[{line:'line-1',accepted:5,refused:1,missing:0,reason:'damaged'}]);
  assert.throws(()=>store.read(book=>{
    book.shipments.get('ship')!.lines[0].accepted++;
    reconcile(book);
  }),/签收单累计值/);
  assert.throws(()=>store.read(book=>{
    book.exceptions.values().next().value!.remaining--;
    reconcile(book);
  }),/隔离数量未守恒/);
  assert.throws(()=>store.read(book=>{
    book.demands.get('need')!.lines[0].committed=0;
    reconcile(book);
  }),/需求累计与发运不一致/);
  assert.equal(store.inspectIntegrity().ok,true);
});

test('dated stock flow keeps one receipt intact and reconciles a later recovery to the current ledger', t=>{
  const {store,setClock}=session();
  t.after(()=>store.close());
  running(store);
  setClock(hour(8));
  receipt(store,'signed',[{line:'line-1',accepted:5,refused:2,missing:3,reason:'damaged'}]);
  exec(store,'shipment.close',{shipment:'ship'},'close');
  setClock(hour(9));
  exec(store,'shipment.recover',{shipment:'ship',line:'line-1',quantity:2,note:'现场找回'},'recover');
  const totals=store.stockFlow('river',{from:hour(8),until:hour(9),after:0,limit:1});
  assert.deepEqual([totals.opening.transit,totals.closing.transit,totals.closing.lost],[10,0,3]);
  assert.equal(totals.movements.length,3);
  assert.equal(totals.movements.every(row=>row.seq===totals.after),true);
  assert.equal(totals.more,false);
  assert.equal(totals.firstReceived,0);
  const later=store.stockFlow('river',{from:hour(9),until:hour(10),after:0,limit:2});
  assert.equal(later.opening.lost,3);
  assert.deepEqual(later.movements.map(row=>[row.from,row.to,row.count]),[['lost','held',2]]);
  assert.deepEqual([later.closing.lost,later.closing.held,later.closing.total],[1,4,10]);
});
