
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { application } from '../src/http.js';
import { listen, shutdown } from './client.js';
import { Store } from '../src/store.js';
import { exec, facility, hour, need, receive, running, session } from './setup.js';

function disk(t:TestContext) {
  const directory=mkdtempSync(join(tmpdir(),'relief-test-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return join(directory,'depot.sqlite');
}
async function api(t:TestContext) {
  const {store}=session();
  const messages:unknown[]=[];
  const server=application(store,{clock:()=>new Date(hour(6)),log:error=>messages.push(error)});
  const url=await listen(server);
  t.after(async()=>{await shutdown(server);store.close()});
  return {
    store,
    url,
    messages,
    send:(data:unknown)=>fetch(url+'/api/commands',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}),
  };
}

test('HTTP retries return the original response and its ETag after unrelated writes',async t=>{
  const {url,send}=await api(t);
  const first={key:'first',ifRevision:0,command:{type:'site.register',site:'one',label:'地点甲',kind:'depot',destination:'general'}};
  const initial=await send(first);
  assert.equal(initial.status,201);
  assert.equal(initial.headers.get('etag'),'"book-1"');
  const proof=(await initial.json()).acknowledgement;
  const second=await send({key:'second',ifRevision:1,command:{...first.command,site:'two'}});
  assert.equal(second.status,201);
  const retry=await send({command:{...first.command},ifRevision:0,key:'first'});
  assert.equal(retry.status,200);
  assert.deepEqual(await retry.json(),{duplicate:true,acknowledgement:proof});
  assert.equal(retry.headers.get('etag'),'"book-1"');
  const changed=await send({...first,command:{...first.command,label:'地点乙'}});
  assert.equal(changed.status,409);
  assert.equal((await changed.json()).error,'IDEMPOTENCY_CONFLICT');
  const current=await fetch(url+'/api/directory');
  assert.equal(current.headers.get('etag'),'"book-2"');
  assert.equal((await current.json()).value.sites.length,2);
});

test('simultaneous writers with the same expected revision cannot reserve the same stock',async t=>{
  const {store,send}=await api(t);
  facility(store);
  receive(store,'one-batch');
  need(store,'need-one');
  need(store,'need-two');
  const revision=store.inspectIntegrity().revision;
  const scenario=(demand:string)=>({key:'hold-'+demand,ifRevision:revision,command:{
    type:'shipment.reserve',shipment:'ship-'+demand,demand,depot:'hub',plannedArrival:hour(9),
    partial:false,selection:[{line:'water-line',quantity:10}],
  }});
  const responses=await Promise.all([send(scenario('need-one')),send(scenario('need-two'))]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[201,409]);
  const no=responses.find(r=>r.status===409)!;
  assert.equal((await no.json()).error,'REVISION_CONFLICT');
  assert.equal(store.read(b=>b.shipments.size),1);
  assert.equal(store.read(b=>b.lots.get('one-batch')!.reserved),10);
  assert.equal(store.inspectIntegrity().revision,revision+1);
});

test('bad JSON, invalid dates, repeated query values and unsupported methods are readable client errors',async t=>{
  const {url,send,messages,store}=await api(t);
  const badJson=await fetch(url+'/api/commands',{method:'POST',headers:{'Content-Type':'application/json'},body:'['});
  assert.equal(badJson.status,400);
  assert.equal((await badJson.json()).error,'INVALID_JSON');
  const badTime=await send({key:'invalid',command:{type:'lot.receive',lot:'lot',depot:'hub',article:'water',donatedBy:'部门',
    expiresAt:'2026-02-30T00:00:00Z',allowed:['shelter'],quantity:1,condition:'available'}});
  assert.equal(badTime.status,400);
  assert.equal((await badTime.json()).error,'INVALID_TIME');
  const repeated=await fetch(url+'/api/inventory?depot=hub&depot=annex');
  assert.equal(repeated.status,400);
  assert.equal((await repeated.json()).error,'INVALID_QUERY');
  const wrongMethod=await fetch(url+'/api/commands');
  assert.equal(wrongMethod.status,405);
  assert.equal(wrongMethod.headers.get('allow'),'POST');
  assert.equal(store.inspectIntegrity().revision,0);
  assert.deepEqual(messages,[]);
});

test('large HTTP bodies are rejected with and without predeclared length',async t=>{
  const {url,store}=await api(t);
  const fixed=await fetch(url+'/api/commands',{method:'POST',headers:{'Content-Type':'application/json'},body:' '.repeat(130*1024)});
  assert.equal(fixed.status,413);
  assert.equal((await fixed.json()).error,'PAYLOAD_TOO_LARGE');
  const stream=Readable.toWeb(Readable.from([Buffer.alloc(65*1024,32),Buffer.alloc(65*1024,32)]));
  const streamed=await fetch(url+'/api/commands',{method:'POST',headers:{'Content-Type':'application/json'},
    body:stream as unknown as ReadableStream,duplex:'half'} as RequestInit);
  assert.equal(streamed.status,413);
  assert.equal((await streamed.json()).error,'PAYLOAD_TOO_LARGE');
  assert.equal(store.inspectIntegrity().revision,0);
});

test('stock timeline provides monotonically advancing partial pages and filters related events',async t=>{
  const {url,store}=await api(t);
  running(store);
  const first=await fetch(url+'/api/timeline?subject=river&limit=2').then(r=>r.json());
  assert.equal(first.more,true);
  assert.deepEqual(first.events.map((e:{kind:string})=>e.kind),['lot.receive','shipment.reserve']);
  assert.equal(first.after,first.events[1].seq);
  const tail=await fetch(url+'/api/timeline?subject=river&after='+first.after+'&limit=2').then(r=>r.json());
  assert.equal(tail.more,false);
  assert.equal(tail.events.length,1);
  assert.equal(tail.events[0].kind,'shipment.depart');
  assert.ok(tail.after>first.after);
  const none=await fetch(url+'/api/timeline?subject=river&after='+tail.after).then(r=>r.json());
  assert.equal(none.after,tail.after);
  assert.equal(none.events.length,0);
});

test('database reopens without losing accepted request identity and rejects backwards time',t=>{
  const path=disk(t);
  const first=new Store(path,()=>new Date(hour(7)));
  facility(first);
  const out=receive(first,'one-batch');
  const frozen=first.inspectIntegrity();
  first.close();
  const second=new Store(path,()=>new Date(hour(6)));
  t.after(()=>second.close());
  const repeat=receive(second,'one-batch');
  assert.equal(repeat.duplicate,true);
  assert.deepEqual(repeat.acknowledgement,out.acknowledgement);
  assert.throws(()=>receive(second,'late-clock'),/服务时间回到/);
  assert.deepEqual(second.inspectIntegrity(),frozen);
  assert.equal(second.read(book=>book.lots.has('late-clock')),false);
});

test('audit detects journal link tampering while retaining the invalid row intact', t=>{
  const path=disk(t);
  const store=new Store(path,()=>new Date(hour(6)));
  t.after(()=>store.close());
  running(store);
  const before=store.inspectIntegrity();
  const other=new DatabaseSync(path);
  t.after(()=>other.close());
  const changed=other.prepare("DELETE FROM journal_links WHERE token='river' AND seq=?").run(before.events);
  assert.equal(changed.changes,1);
  assert.throws(()=>store.inspectIntegrity(),/业务流水校验失败/);
  assert.equal(other.prepare('SELECT COUNT(*) AS n FROM journal').get()!.n,before.events);
  assert.equal(store.read(book=>book.lots.get('river')!.transit),10);
});

test('submitting strict contract input refuses duplicate receipt rows and unknown envelope fields',t=>{
  const {store}=session();
  t.after(()=>store.close());
  running(store);
  const before=store.inspectIntegrity();
  const line={line:'line-1',accepted:1,refused:0,missing:0};
  assert.throws(()=>exec(store,'shipment.receipt',{shipment:'ship',receipt:'invalid',receiver:'camp',lines:[line,line]},'duplicate'),
    /出现重复编号/);
  assert.throws(()=>store.submit({key:'extra',irrelevant:'extra field',command:{type:'shipment.close',shipment:'ship'}}),
    /无法识别的字段/);
  assert.deepEqual(store.inspectIntegrity(),before);
  assert.equal(store.read(book=>book.receipts.size),0);
});
