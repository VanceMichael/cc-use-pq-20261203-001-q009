
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Loan, Lot } from '../src/contracts/model.js';
import { availability, view } from '../src/depot/queries.js';
import { reconcile } from '../src/depot/reconcile.js';
import { exec, facility, hour, inspect, receive, session } from './setup.js';

function lot(store: ReturnType<typeof session>['store'], id: string): Lot {
  return store.read(book => book.lots.get(id)!);
}
function loan(store: ReturnType<typeof session>['store'], id: string): Loan {
  return store.read(book => book.loans.get(id)!);
}
function openLoan(store: ReturnType<typeof session>['store'], values: Record<string, unknown>, key: string) {
  return exec(store,'loan.open',{loan:'L1',source:'hub',destination:'annex',lot:'river',borrowedLot:'river-a1',
    quantity:6,returnDue:hour(12),consumable:true,...values},key);
}
function needAt(store: ReturnType<typeof session>['store'], demand: string, destination: string, due: string, quantity=10) {
  return exec(store,'demand.open',{demand,destination,due:hour(12),notes:'借拨后发运',
    lines:[{line:'water-line',article:'water',quantity}]},'open-'+demand);
}

test('借拨占用源仓可用实物，离仓与在途两边都不可分配，分次入仓保留原用途与原效期', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  let source=lot(store,'river');
  assert.deepEqual([source.available,source.loanReserved,source.loanTransit,source.loanedOut],[4,6,0,0]);
  // 离仓前目的仓没有任何该批实物
  assert.equal(store.read(b=>b.lots.has('river-a1')),false);
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  source=lot(store,'river');
  assert.deepEqual([source.available,source.loanReserved,source.loanTransit],[4,0,6]);
  // 第一次部分入仓：4 签收、1 拒收、1 短少
  const first=inspect<{borrowedLot:string|null;exceptions:string[]}>(
    exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:3,refused:1,missing:1,reason:'damaged'},
      'loan-receipt-1').acknowledgement.result);
  assert.equal(first.borrowedLot,'river-a1');
  assert.equal(first.exceptions.length,1);
  source=lot(store,'river');
  assert.deepEqual([source.loanTransit,source.loanedOut,source.held,source.lost],[1,3,1,1]);
  let child=lot(store,'river-a1');
  // 借入批号沿用原批号的捐赠用途限制、效期和捐赠人
  assert.deepEqual([child.allowed,child.expiresAt,child.donatedBy,child.depot],[['clinic','shelter'],hour(13),'社区','annex']);
  assert.deepEqual([child.total,child.available],[3,3]);
  // 第二次入仓补齐剩余 1 件在途
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-2',receiver:'annex',accepted:1,refused:0,missing:0},'loan-receipt-2');
  child=lot(store,'river-a1');
  source=lot(store,'river');
  assert.deepEqual([child.total,child.available],[4,4]);
  assert.deepEqual([source.loanTransit,source.loanedOut],[0,4]);
  assert.equal(store.inspectIntegrity().ok,true);
});

test('借入批号可按原用途向合规接收点发放，发运预留立即减少可归还量', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:6,refused:0,missing:0},'loan-receipt');
  needAt(store,'need-camp','camp',hour(12),6);
  const reserved=exec(store,'shipment.reserve',{shipment:'ship-camp',demand:'need-camp',depot:'annex',
    plannedArrival:hour(9),partial:false,selection:[{line:'water-line',quantity:4}]},'reserve-camp');
  assert.equal(reserved.duplicate,false);
  const child=lot(store,'river-a1');
  assert.deepEqual([child.available,child.reserved],[2,4]);
  // 对只允许 clinic 的需求，借入批号仍受原用途限制
  needAt(store,'need-shelter-point','clinic',hour(12),2);
  const offer=store.read(b=>availability(b,'annex','need-shelter-point',hour(9)));
  const row=offer.lines[0].sources.find((s:{id:string})=>s.id==='river-a1')!;
  assert.equal(row.reason,'eligible');
  const detail=inspect<{obligations:{outstanding:number;returnable:number}}>(
    store.read(b=>view(b,{kind:'loan',loan:'L1'})));
  assert.equal(detail.obligations.outstanding,6);
  assert.equal(detail.obligations.returnable,2);
});

test('待装车预留占用借入批时同时尝试归还：两仓只显示真实可用量，欠还量与解除条件可追清', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:6,refused:0,missing:0},'loan-receipt');
  // 接收点一笔待装车（loading，未离仓）预留占用 4
  needAt(store,'need-camp','camp',hour(12),6);
  exec(store,'shipment.reserve',{shipment:'ship-camp',demand:'need-camp',depot:'annex',plannedArrival:hour(9),
    partial:false,selection:[{line:'water-line',quantity:4}]},'reserve-camp');
  // 同一时刻尝试归还 3：只有 2 尚未许诺，必须拒绝
  assert.throws(()=>exec(store,'loan.return',{ret:'ret-1',loan:'L1',quantity:3,carrier:'回程车',loadLabel:'van-2'},
    'return-too-much'),/不能超过欠还量|尚未许诺/);
  // 只能对未许诺的 2 发起归还
  exec(store,'loan.return',{ret:'ret-1',loan:'L1',quantity:2,carrier:'回程车',loadLabel:'van-2'},'return-ok');
  const child=lot(store,'river-a1');
  const source=lot(store,'river');
  // 备用仓：4 已预留发运、2 在途归还，可用为 0
  assert.deepEqual([child.available,child.reserved,child.returnTransit],[0,4,2]);
  // 主仓：在途归还不能当成已入仓，可用仍是借出后的 4
  assert.deepEqual([source.available,source.loanedOut],[4,6]);
  let detail=inspect<{obligations:Record<string,unknown>}>(
    store.read(b=>view(b,{kind:'loan',loan:'L1'})));
  assert.equal(detail.obligations.outstanding,6);
  assert.equal(detail.obligations.returning,2);
  assert.equal(detail.obligations.returnable,0);
  assert.equal(detail.obligations.overdue,false);
  assert.equal((detail.obligations.releaseConditions as string[]).length,2);
  // 装车清单上的 4 离仓后仍不能再许诺退回（此时已没有未许诺实物）
  exec(store,'shipment.depart',{shipment:'ship-camp',carrier:'发运司机',loadLabel:'truck-9'},'depart-camp');
  assert.throws(()=>exec(store,'loan.return',{ret:'ret-x',loan:'L1',quantity:1,carrier:'回程车',loadLabel:'van-3'},
    'return-none'),/尚未许诺/);
  // 接收点签收 4：按约发放抵掉等量归还责任
  exec(store,'shipment.receipt',{shipment:'ship-camp',receipt:'r-1',receiver:'camp',
    lines:[{line:'line-1',accepted:4,refused:0,missing:0}]},'receipt-camp');
  // 在途 2 回到主仓并签收
  exec(store,'loan.return-receipt',{ret:'ret-1',receiver:'hub',accepted:2,refused:0,missing:0},'return-receipt');
  exec(store,'loan.return-close',{ret:'ret-1'},'return-close');
  detail=inspect<{obligations:Record<string,unknown>}>(
    store.read(b=>view(b,{kind:'loan',loan:'L1'})));
  assert.deepEqual([detail.obligations.delivered,detail.obligations.returned,detail.obligations.outstanding],[4,2,0]);
  // 主仓拿回 2 件可用实物，且不能要求已按约发放的 4 件再还一次
  assert.equal(lot(store,'river').available,6);
  assert.throws(()=>exec(store,'loan.return',{ret:'ret-2',loan:'L1',quantity:1,carrier:'回程车',loadLabel:'van-4'},
    'double-return'),/没有欠还/);
  exec(store,'loan.close',{loan:'L1'},'loan-close');
  assert.equal(loan(store,'L1').status,'closed');
  assert.equal(store.inspectIntegrity().ok,true);
});

test('只许归还的借拨不能发放，只能以实物归还解除责任', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{consumable:false,returnDue:null},'loan-open');
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:6,refused:0,missing:0},'loan-receipt');
  needAt(store,'need-camp','camp',hour(12),6);
  // 整单预留失败：借入批号对发运不可见
  assert.throws(()=>exec(store,'shipment.reserve',{shipment:'ship-camp',demand:'need-camp',depot:'annex',
    plannedArrival:hour(9),partial:false,selection:[{line:'water-line',quantity:1}]},'reserve-camp'),/整单预留失败/);
  assert.equal(lot(store,'river-a1').available,6);
  // 实物归还正常
  exec(store,'loan.return',{ret:'ret-1',loan:'L1',quantity:6,carrier:'回程车',loadLabel:'van-2'},'return');
  assert.throws(()=>exec(store,'loan.return',{ret:'ret-2',loan:'L1',quantity:1,carrier:'回程车',loadLabel:'van-3'},
    'over'),/不能超过欠还量|尚未许诺/);
  exec(store,'loan.return-receipt',{ret:'ret-1',receiver:'hub',accepted:6,refused:0,missing:0},'return-receipt');
  exec(store,'loan.return-close',{ret:'ret-1'},'return-close');
  exec(store,'loan.close',{loan:'L1'},'loan-close');
  assert.equal(lot(store,'river').available,10);
});

test('拒收与短少各有经办责任：异地隔离只能就地处置，短少可找回', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  const out=inspect<{exceptions:string[]}>(
    exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:4,refused:1,missing:1,reason:'wrong-label'},
      'loan-receipt').acknowledgement.result);
  const caseId=out.exceptions[0];
  const item=store.read(b=>b.exceptions.get(caseId)!);
  assert.equal(item.origin,'loan-receipt');
  assert.equal(item.lot,'river');
  assert.equal(item.loan,'L1');
  // 隔离挂在源批号名下、位于目的仓，不能恢复为源仓可用量
  assert.throws(()=>exec(store,'exception.decide',{exception:caseId,quantity:1,decision:'release',note:'退回'},
    'release'),/只能就地处置/);
  exec(store,'exception.decide',{exception:caseId,quantity:1,decision:'dispose',note:'就地销毁'},'dispose');
  assert.equal(lot(store,'river').disposed,1);
  // 短少找回进入目的仓隔离（仍记源批号），同样只能处置
  const recovered=inspect<{exception:{id:string}}>(
    exec(store,'loan.recover',{loan:'L1',quantity:1,note:'车厢角落找到'},'recover').acknowledgement.result);
  assert.equal(store.read(b=>b.exceptions.get(recovered.exception.id)!.origin),'loan-recovered');
  exec(store,'exception.decide',{exception:recovered.exception.id,quantity:1,decision:'dispose',note:'破损报废'},
    'dispose-recovered');
});

test('源仓停用后保留未结借拨，在途归还不算入仓，新办被拦截但处置途径仍在', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:6,refused:0,missing:0},'loan-receipt');
  exec(store,'site.toggle',{site:'hub',enabled:false},'disable-hub');
  // 停止新办：不能再从停用源仓借出
  assert.throws(()=>openLoan(store,{loan:'L2',borrowedLot:'river-a2',quantity:1,returnDue:null},'loan-open-2'),
    /仓库暂停受理/);
  // 未结借拨保留，归还仍可发起；在途期间主仓可用量不变
  exec(store,'loan.return',{ret:'ret-1',loan:'L1',quantity:3,carrier:'回程车',loadLabel:'van-2'},'return');
  assert.equal(lot(store,'river').available,4);
  // 停用仓仍可据实签收归还
  exec(store,'loan.return-receipt',{ret:'ret-1',receiver:'hub',accepted:3,refused:0,missing:0},'return-receipt');
  assert.equal(lot(store,'river').available,7);
  exec(store,'loan.return-close',{ret:'ret-1'},'return-close');
});

test('同一源批号的多次借拨各自建借入批号，发放与归还归属不会被办理顺序覆盖', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  // 第一次借拨 4
  openLoan(store,{loan:'L1',borrowedLot:'river-a1',quantity:4},'loan-open-1');
  exec(store,'loan.depart',{loan:'L1',carrier:'司机甲',loadLabel:'van-1'},'depart-1');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:4,refused:0,missing:0},'receipt-1');
  // 第二次借拨 3（同一源批号）
  openLoan(store,{loan:'L2',borrowedLot:'river-a2',quantity:3},'loan-open-2');
  exec(store,'loan.depart',{loan:'L2',carrier:'司机乙',loadLabel:'van-2'},'depart-2');
  exec(store,'loan.receipt',{loan:'L2',receipt:'lr-2',receiver:'annex',accepted:3,refused:0,missing:0},'receipt-2');
  const source=lot(store,'river');
  assert.deepEqual([source.available,source.loanedOut],[3,7]);
  // 先办理第二笔的归还，再办理第一笔的发放，归属必须各自独立
  exec(store,'loan.return',{ret:'ret-2',loan:'L2',quantity:3,carrier:'回程乙',loadLabel:'van-3'},'return-2');
  exec(store,'loan.return-receipt',{ret:'ret-2',receiver:'hub',accepted:3,refused:0,missing:0},'rr-2');
  exec(store,'loan.return-close',{ret:'ret-2'},'rc-2');
  needAt(store,'need-camp','camp',hour(12),4);
  exec(store,'shipment.reserve',{shipment:'ship-1',demand:'need-camp',depot:'annex',plannedArrival:hour(9),
    partial:false,selection:[{line:'water-line',quantity:4}]},'reserve-1');
  exec(store,'shipment.depart',{shipment:'ship-1',carrier:'发运司机',loadLabel:'truck-1'},'depart-ship');
  exec(store,'shipment.receipt',{shipment:'ship-1',receipt:'r-1',receiver:'camp',
    lines:[{line:'line-1',accepted:4,refused:0,missing:0}]},'receipt-ship');
  const d1=inspect<{obligations:Record<string,unknown>}>(
    store.read(b=>view(b,{kind:'loan',loan:'L1'})));
  const d2=inspect<{obligations:Record<string,unknown>}>(
    store.read(b=>view(b,{kind:'loan',loan:'L2'})));
  assert.deepEqual([d1.obligations.delivered,d1.obligations.returned,d1.obligations.outstanding],[4,0,0]);
  assert.deepEqual([d2.obligations.delivered,d2.obligations.returned,d2.obligations.outstanding],[0,3,0]);
  // 两个借入批号去向互不串账
  assert.deepEqual([lot(store,'river-a1').delivered,lot(store,'river-a2').returned],[4,3]);
  assert.equal(lot(store,'river').available,6);
  exec(store,'loan.close',{loan:'L2'},'close-2');
  exec(store,'loan.close',{loan:'L1'},'close-1');
  assert.equal(store.inspectIntegrity().ok,true);
});

test('借拨撤销、装车编号冲突与库存流水都能核对', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  exec(store,'loan.cancel',{loan:'L1',reason:'用车取消'},'loan-cancel');
  assert.deepEqual([lot(store,'river').available,lot(store,'river').loanReserved],[10,0]);
  // 重新借拨并离仓（新借拨单编号与新借入批号）
  openLoan(store,{loan:'L3',borrowedLot:'river-a3'},'loan-open-again');
  exec(store,'loan.depart',{loan:'L3',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  // 同一装车编号不能同时用于发运和借拨
  needAt(store,'need-camp','camp',hour(12),2);
  receive(store,'spring',{quantity:5});
  exec(store,'shipment.reserve',{shipment:'ship-camp',demand:'need-camp',depot:'hub',plannedArrival:hour(9),
    partial:false,selection:[{line:'water-line',quantity:2}]},'reserve-camp');
  assert.throws(()=>exec(store,'shipment.depart',{shipment:'ship-camp',carrier:'司机',loadLabel:'van-1'},
    'depart-conflict'),/装车编号仍在运输中/);
  exec(store,'loan.receipt',{loan:'L3',receipt:'lr-1',receiver:'annex',accepted:6,refused:0,missing:0},'loan-receipt');
  exec(store,'loan.return',{ret:'ret-1',loan:'L3',quantity:2,carrier:'回程车',loadLabel:'van-2'},'return');
  exec(store,'loan.return-receipt',{ret:'ret-1',receiver:'hub',accepted:2,refused:0,missing:0},'return-receipt');
  const sourceFlow=store.stockFlow('river',{from:hour(5),until:hour(12),after:0,limit:50});
  const kinds=sourceFlow.movements.map(m=>[m.from,m.to,m.count]);
  assert.deepEqual(kinds,[
    [null,'available',10],
    ['available','loanReserved',6],
    ['loanReserved','available',6],
    ['available','loanReserved',6],
    ['loanReserved','loanTransit',6],
    ['available','reserved',2],
    ['loanTransit','loanedOut',6],
    ['loanedOut','available',2],
  ]);
  const childFlow=store.stockFlow('river-a3',{from:hour(5),until:hour(12),after:0,limit:50});
  assert.deepEqual(childFlow.movements.map(m=>[m.from,m.to,m.count]),[
    [null,'available',6],
    ['available','returnTransit',2],
    ['returnTransit','returned',2],
  ]);
  // 直接篡改账面会被对账抓到
  store.read(b=>{
    b.lots.get('river')!.loanedOut++;
    assert.throws(()=>reconcile(b),/不守恒|不等于下游累计值/);
  });
});

test('归还短少与拒收留在借入仓隔离，欠还责任不被自动免除', t=>{
  const {store}=session();
  t.after(()=>store.close());
  facility(store);
  receive(store,'river',{quantity:10});
  openLoan(store,{},'loan-open');
  exec(store,'loan.depart',{loan:'L1',carrier:'内部司机',loadLabel:'van-1'},'loan-depart');
  exec(store,'loan.receipt',{loan:'L1',receipt:'lr-1',receiver:'annex',accepted:6,refused:0,missing:0},'loan-receipt');
  exec(store,'loan.return',{ret:'ret-1',loan:'L1',quantity:3,carrier:'回程车',loadLabel:'van-2'},'return');
  const out=inspect<{exceptions:string[]}>(
    exec(store,'loan.return-receipt',{ret:'ret-1',receiver:'hub',accepted:1,refused:1,missing:1,reason:'damaged'},
      'return-receipt').acknowledgement.result);
  const caseId=out.exceptions[0];
  // 拒收隔离挂在借入批号、位于源仓，只能就地处置
  const item=store.read(b=>b.exceptions.get(caseId)!);
  assert.equal(item.origin,'return-receipt');
  assert.equal(item.lot,'river-a1');
  exec(store,'exception.decide',{exception:caseId,quantity:1,decision:'dispose',note:'源仓销毁'},'dispose');
  exec(store,'loan.return-close',{ret:'ret-1'},'return-close');
  const detail=inspect<{obligations:Record<string,unknown>}>(
    store.read(b=>view(b,{kind:'loan',loan:'L1'})));
  // 只解除了实际签收入库的 1 件责任，短少与拒收的 2 件仍欠
  assert.equal(detail.obligations.returned,1);
  assert.equal(detail.obligations.outstanding,5);
  assert.equal(store.inspectIntegrity().ok,true);
});
