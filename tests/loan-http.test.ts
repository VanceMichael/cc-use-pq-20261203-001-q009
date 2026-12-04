
import assert from 'node:assert/strict';
import test from 'node:test';
import { application } from '../src/http.js';
import { listen, shutdown } from './client.js';
import { exec, facility, hour, receive, session } from './setup.js';

test('借拨命令走 HTTP 幂等通道，借拨详情端点返回责任与两仓真实存量', async t=>{
  const {store}=session();
  const server=application(store,{clock:()=>new Date(hour(6))});
  const url=await listen(server);
  t.after(async()=>{await shutdown(server);store.close()});
  facility(store);
  receive(store,'river',{quantity:10});
  const revision=store.inspectIntegrity().revision;
  const command={type:'loan.open',loan:'L1',source:'hub',destination:'annex',lot:'river',
    borrowedLot:'river-a1',quantity:6,returnDue:hour(12),consumable:true};
  const first=await fetch(url+'/api/commands',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({key:'loan-key',ifRevision:revision,command})});
  assert.equal(first.status,201);
  assert.equal(first.headers.get('etag'),'"book-'+(revision+1)+'"');
  const proof=await first.json();
  assert.equal(proof.duplicate,false);
  // 相同请求编号重试返回原回执
  const retry=await fetch(url+'/api/commands',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({key:'loan-key',ifRevision:revision,command})});
  assert.equal(retry.status,200);
  const retried=await retry.json();
  assert.equal(retried.duplicate,true);
  assert.deepEqual(retried.acknowledgement,proof.acknowledgement);
  // 复用编号改内容
  const changed=await fetch(url+'/api/commands',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({key:'loan-key',ifRevision:revision,command:{...command,quantity:5}})});
  assert.equal(changed.status,409);
  assert.equal((await changed.json()).error,'IDEMPOTENCY_CONFLICT');
  // 继续走完离仓与入仓，详情端点可见
  exec(store,'loan.depart',{loan:'L1',carrier:'内运',loadLabel:'van-1'},'depart');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr1',receiver:'annex',accepted:6,refused:0,missing:0},'receipt');
  const detail=await (await fetch(url+'/api/loans/L1')).json();
  assert.equal(detail.value.loan.borrowedLot,'river-a1');
  assert.equal(detail.value.obligations.outstanding,6);
  assert.equal(detail.value.borrowedLot.allowed.join(','),'clinic,shelter');
  assert.equal(detail.value.borrowedLot.expiresAt,hour(13));
  // 未知编号返回 404
  const missing=await fetch(url+'/api/loans/nope');
  assert.equal(missing.status,404);
});
