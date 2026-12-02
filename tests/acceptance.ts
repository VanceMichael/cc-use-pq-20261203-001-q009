
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { application } from '../src/http.js';
import { listen, shutdown } from './client.js';
import { Store } from '../src/store.js';

const t=(hour:number)=>'2026-12-03T'+String(hour).padStart(2,'0')+':00:00Z';
const home=mkdtempSync(join(tmpdir(),'depot-demo-'));
const filename=join(home,'duty.sqlite');
const store=new Store(filename,()=>new Date(t(6)));
const server=application(store);
try {
  const url=await listen(server);
  let last=0;
  const act=async(command:Record<string,unknown>)=>{
    const response=await fetch(url+'/api/commands',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({key:'demo-'+last,ifRevision:last,command}),
    });
    const result=await response.json();
    assert.equal(response.status,201,JSON.stringify(result));
    last=result.acknowledgement.revision;
    return result.acknowledgement.result;
  };
  await act({type:'site.register',site:'depot-a',label:'北仓',kind:'depot',destination:'general'});
  await act({type:'site.register',site:'outlet-a',label:'临时安置点',kind:'distribution',destination:'shelter'});
  await act({type:'article.register',article:'water',label:'饮用水',kind:'drinking-water',unit:'箱',minimumSecondsAtDelivery:3600});
  await act({type:'lot.receive',lot:'water-01',depot:'depot-a',article:'water',donatedBy:'社区捐赠',
    expiresAt:t(12),allowed:['shelter'],quantity:20,condition:'available'});
  await act({type:'demand.open',demand:'need-a',destination:'outlet-a',due:t(11),notes:'当班饮用水补充',
    lines:[{line:'supply',article:'water',quantity:12}]});
  await act({type:'shipment.reserve',shipment:'truck-a',demand:'need-a',depot:'depot-a',plannedArrival:t(9),
    selection:[{line:'supply',quantity:12}],partial:false});
  await act({type:'shipment.depart',shipment:'truck-a',carrier:'模拟承运',loadLabel:'load-a'});
  const processed=await act({type:'shipment.receipt',shipment:'truck-a',receipt:'proof-a',receiver:'outlet-a',
    lines:[{line:'line-1',accepted:9,refused:2,missing:1,reason:'damaged'}]});
  assert.equal(processed.demand.lines[0].delivered,9);
  assert.equal(processed.demand.lines[0].committed,0);
  await act({type:'shipment.close',shipment:'truck-a'});
  await act({type:'shipment.recover',shipment:'truck-a',line:'line-1',quantity:1,note:'在车厢中找到，等待就地处理'});
  const state=await fetch(url+'/api/lots/water-01').then(r=>r.json());
  assert.equal(state.value.lot.held,3);
  assert.equal(state.value.lot.lost,0);
  assert.equal(state.value.lot.available,8);
  const journal=await fetch(url+'/api/stock-flow?'+new URLSearchParams({lot:'water-01',from:t(5),until:t(10)})).then(r=>r.json());
  assert.equal(journal.closing.delivered,9);
  assert.equal(journal.closing.held,3);
  assert.equal(journal.closing.total,20);
  const reopened=new Store(filename);
  try {
    assert.equal(reopened.inspectIntegrity().revision,last);
  } finally {
    reopened.close();
  }
  console.log(JSON.stringify({accepted:9,held:3,available:8,missingAfterRecovery:0,revision:last},null,2));
} finally {
  await shutdown(server);
  store.close();
  rmSync(home,{recursive:true,force:true});
}
