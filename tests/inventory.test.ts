
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Exception, Shipment } from '../src/contracts/model.js';
import { depotBoard } from '../src/dispatch/priority-board.js';
import { forecast } from '../src/dispatch/forecast.js';
import { availability } from '../src/depot/queries.js';
import { manifest } from '../src/dispatch/manifest.js';
import { exec, facility, hour, inspect, need, receive, reserve, session } from './setup.js';

test('reservation skips incompatible stock and applies expiry, receipt and ID ties',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'for-clinic',{allowed:['clinic'],expiresAt:hour(10),quantity:20});
  receive(store,'expires-early',{expiresAt:'2026-12-03T09:59:59Z',quantity:20});
  receive(store,'recent',{expiresAt:hour(12),quantity:3});
  receive(store,'at-boundary',{expiresAt:hour(10),quantity:3});
  receive(store,'alpha',{expiresAt:hour(12),quantity:5});
  need(store);
  const out=inspect<{shipment:Shipment;shortfalls:unknown[]}>(reserve(store).acknowledgement.result);
  assert.deepEqual(out.shipment.lines.map(row=>[row.lot,row.quantity]),[['at-boundary',3],['alpha',5],['recent',2]]);
  assert.equal(out.shortfalls.length,0);
  assert.equal(store.read(book=>book.lots.get('for-clinic')!.reserved),0);
  assert.equal(store.read(book=>book.lots.get('expires-early')!.available),20);
  assert.equal(store.read(book=>book.demands.get('need')!.lines[0].committed),10);
});

test('partial allocation reports both kinds of unmet requests and preserves exact stock',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'water-batch',{quantity:8});
  need(store,'need',{lines:[
    {line:'a',article:'water',quantity:5},{line:'b',article:'water',quantity:5},
  ]});
  const selection=[{line:'a',quantity:7},{line:'b',quantity:5}];
  const before=store.inspectIntegrity();
  assert.throws(()=>reserve(store,'partial',{selection}),/整单预留失败/);
  assert.deepEqual(store.inspectIntegrity(),before);
  assert.equal(store.read(book=>book.lots.get('water-batch')!.available),8);
  const out=inspect<{shipment:Shipment;shortfalls:{line:string;reserved:number;reason:string}[]}>(
    reserve(store,'partial',{selection,partial:true}).acknowledgement.result);
  assert.deepEqual(out.shortfalls.map(x=>[x.line,x.reserved,x.reason]),[
    ['a',5,'already-covered'],['b',3,'stock'],
  ]);
  assert.equal(out.shipment.lines.length,2);
  assert.equal(store.read(book=>book.lots.get('water-batch')!.available),0);
  assert.equal(store.read(book=>book.lots.get('water-batch')!.reserved),8);
});

test('releasing an unshipped allocation frees stock and unmet demand once',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'original');
  need(store);
  reserve(store);
  assert.throws(()=>exec(store,'demand.cancel',{demand:'need',reason:'迁出'},'cancel-need'),/还有已预留/);
  assert.throws(()=>reserve(store,'second'),/整单预留失败/);
  const canceled=exec(store,'shipment.cancel',{shipment:'ship',reason:'取消用车'},'cancel-ship');
  assert.equal(canceled.duplicate,false);
  assert.equal(exec(store,'shipment.cancel',{reason:'取消用车',shipment:'ship'},'cancel-ship').duplicate,true);
  assert.equal(store.read(book=>book.lots.get('original')!.available),10);
  assert.equal(store.read(book=>book.demands.get('need')!.lines[0].committed),0);
  exec(store,'demand.cancel',{demand:'need',reason:'迁出'},'cancel-need');
  assert.throws(()=>reserve(store,'later'),/只可为办理中/);
});

test('warehouse inspected holds can be released and partially destroyed',t=>{
  const {store,setClock}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'cartons',{expiresAt:hour(8)});
  const hold=inspect<Exception>(exec(store,'lot.hold',{lot:'cartons',quantity:7,reason:'外箱受潮'},'hold').acknowledgement.result);
  assert.equal(hold.remaining,7);
  exec(store,'exception.decide',{exception:hold.id,quantity:2,decision:'release',note:'内箱干燥'},'release');
  assert.equal(store.read(book=>book.lots.get('cartons')!.available),5);
  exec(store,'exception.decide',{exception:hold.id,quantity:2,decision:'dispose',note:'破损'},'dispose-first');
  assert.throws(()=>exec(store,'exception.decide',{exception:hold.id,quantity:4,decision:'dispose',note:'复核'},'too-many'),/尚待处置/);
  setClock(hour(8));
  assert.throws(()=>exec(store,'exception.decide',{exception:hold.id,quantity:3,decision:'release',note:'放行'},'too-late'),/已过期/);
  exec(store,'exception.decide',{exception:hold.id,quantity:3,decision:'dispose',note:'过期报废'},'dispose-last');
  const item=store.read(book=>book.exceptions.get(hold.id)!);
  assert.deepEqual([item.released,item.disposed,item.remaining,item.closedAt],[2,5,0,hour(8)]);
  assert.equal(store.read(book=>book.lots.get('cartons')!.disposed),5);
});

test('already expired intake requires an inspection case and remains physically accounted',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  assert.throws(()=>receive(store,'expired',{expiresAt:hour(5)}),/只能登记为隔离/);
  const record=inspect<{lot:{held:number;available:number};exception:string}>(
    receive(store,'expired',{expiresAt:hour(5),condition:'held',reason:'已过期'}).acknowledgement.result);
  assert.deepEqual([record.lot.held,record.lot.available],[10,0]);
  const item=store.read(book=>book.exceptions.get(record.exception)!);
  assert.equal(item.origin,'depot-intake');
  assert.equal(item.reason,'已过期');
  assert.equal(item.remaining,10);
});

test('availability separates physical stock, restricted stock, commitments and stale arrival', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'clinic-only',{allowed:['clinic'],quantity:100});
  receive(store,'future-days',{quantity:20});
  receive(store,'short-dated',{expiresAt:'2026-12-03T09:59:59Z',quantity:90});
  need(store);
  reserve(store,'ship');
  const result=store.read(book=>availability(book,'hub','need',hour(9)));
  assert.equal(result.lines[0].outstanding,0);
  assert.equal(result.lines[0].supply,10);
  assert.deepEqual(result.lines[0].sources.map(s=>s.reason),['donor-restriction','eligible','shelf-life']);
  assert.equal(store.read(book=>availability(book,'hub','need',hour(12))).blocking,'outside-window');
  exec(store,'site.toggle',{site:'hub',enabled:false},'close-hub');
  assert.equal(store.read(book=>availability(book,'hub','need',hour(9))).blocking,'depot-disabled');
});

test('forecast consumes shared supply only once in deadline order and remains read-only',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'shared',{quantity:5});
  receive(store,'annex-early',{depot:'annex',quantity:4,expiresAt:hour(8)});
  receive(store,'shelter-only',{allowed:['shelter'],quantity:3});
  need(store,'later',{destination:'clinic',due:hour(11)});
  need(store,'first',{due:hour(8),lines:[{line:'water-line',article:'water',quantity:9}]});
  const previous=store.inspectIntegrity();
  const actual=store.read(book=>forecast(book,{depots:['hub','annex'],at:hour(6),horizon:hour(12),leadSeconds:3600}));
  assert.deepEqual(actual.lines.map(line=>[line.demand,line.covered,line.short]),[['first',9,0],['later',0,10]]);
  assert.deepEqual(actual.lines[0].portions.map(row=>row.lot),['annex-early','shared']);
  assert.equal(actual.lots.find(item=>item.lot==='shelter-only')!.unassigned,3);
  assert.equal(actual.summary.articles[0].covered,9);
  assert.deepEqual(store.inspectIntegrity(),previous);
  assert.equal(store.read(book=>book.lots.get('shared')!.available),5);
});

test('forecast does not promise disabled endpoints or demands earlier than driving lead time',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'available');
  need(store,'behind',{due:hour(7)});
  need(store,'disabled',{destination:'clinic'});
  exec(store,'site.toggle',{site:'clinic',enabled:false},'close-clinic');
  exec(store,'site.toggle',{site:'annex',enabled:false},'close-annex');
  const model=store.read(book=>forecast(book,{depots:['hub','annex'],at:hour(6),horizon:hour(12),leadSeconds:7200}));
  assert.deepEqual(model.lines.map(row=>row.reason),['deadline','destination-disabled']);
  assert.deepEqual(model.unavailableDepots,['annex']);
  assert.equal(model.lots[0].tentativelyAssigned,0);
  assert.throws(()=>store.read(book=>forecast(book,{depots:['hub','hub'],at:hour(6),horizon:hour(12),leadSeconds:7200})),/仓库重复/);
});

test('dispatch sheet groups physical lot portions without aggregating across units',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:3,expiresAt:hour(11)});
  receive(store,'spring',{quantity:4});
  receive(store,'shelter',{article:'tent',quantity:1});
  need(store,'need',{lines:[{line:'water-line',article:'water',quantity:6},{line:'tent-line',article:'tent',quantity:1}]});
  reserve(store,'ship',{selection:[{line:'water-line',quantity:6},{line:'tent-line',quantity:1}]});
  const sheet=store.read(book=>manifest(book,'ship'));
  assert.equal(sheet.canBeLoaded,true);
  assert.deepEqual(sheet.packing.map(row=>[row.article,row.pieces,row.lotCount,row.label]),
    [['tent',1,1,'顶'],['water',6,2,'箱']]);
  assert.deepEqual(sheet.lines.map(row=>row.distributionGroup),['shelter','shelter','shelter']);
  assert.equal(sheet.lines.find(row=>row.lot==='river')!.lastArrivalWithBuffer,hour(10));
  exec(store,'shipment.cancel',{shipment:'ship',reason:'换班'},'cancel');
  assert.throws(()=>store.read(book=>manifest(book,'ship')),/不能生成装车单/);
});

test('warehouse board distinguishes expiry from stock below delivery buffer and orders loading risks',t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'short',{expiresAt:'2026-12-03T08:30:00Z'});
  receive(store,'for-load',{expiresAt:hour(11)});
  receive(store,'expired',{expiresAt:hour(7),condition:'held',reason:'待巡检'});
  need(store);
  reserve(store);
  const board=store.read(book=>depotBoard(book,'hub',hour(8),hour(10)));
  assert.deepEqual(board.lots.map(row=>[row.lot,row.status]),[['expired','expired'],['short','short-dated']]);
  assert.equal(board.warehouseHolds[0].eligibleToRelease,false);
  assert.equal(board.warehouseHolds[0].ageInMinutes,120);
  assert.equal(board.loads[0].lines[0].risk,'ready');
  const late=store.read(book=>depotBoard(book,'hub',hour(9),hour(10)));
  assert.equal(late.loads[0].lines[0].risk,'cannot-arrive');
});
