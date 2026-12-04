
# 救援物资调度与签收台

适用于有多个本地仓库和接收点的物资调度。服务将预留、车辆交接、实际签收和差异处理登记为不同状态，支持按批号追查去向。

## 启动和检查

使用 Node.js 22.13 或更新版本。TypeScript 编译器版本在锁文件中固定。

    npm ci
    npm run build
    npm start

服务默认监听 127.0.0.1:3100，环境变量 PORT、HOST 和 RELIEF_DATABASE 可指定监听方式和 SQLite 路径。默认数据库位于 data/relief.sqlite。服务用于受控本机或内网环境，假设访问者是有权操作的值班人员。独立演示使用临时数据库。

    npm test
    npm run acceptance

验收会通过 HTTP 完成一笔真实的入库、预留、出库与签收。最后将拒收部分和后来找回的短少留在隔离状态，再重开台账核对。

## 登记和写入

POST /api/commands 接受 JSON 对象。外层 key 是全服务唯一的请求编号，command 包含业务操作及参数，ifRevision 可要求从指定台账版本办理。成功新建返回 201，完全相同的请求重试返回原回执和 200，复用编号改内容或过时版本返回 409。响应 ETag 提供台账版本，时间使用精确到秒的 UTC。

| 操作 | 主要字段 |
| --- | --- |
| site.register | site、label、kind（depot 或 distribution）、destination（general、shelter 或 clinic） |
| site.toggle | site、enabled |
| article.register | article、label、kind（food、drinking-water 或 shelter-supply）、unit、minimumSecondsAtDelivery |
| lot.receive | lot、depot、article、donatedBy、expiresAt、allowed（接收类别数组）、quantity、condition（available 或 held），隔离需有 reason |
| lot.hold | lot、quantity、reason |
| exception.decide | exception、quantity、decision（release 或 dispose）、note |
| demand.open | demand、destination、due、notes、lines（每行的 line、article、quantity） |
| demand.cancel | demand、reason |
| shipment.reserve | shipment、demand、depot、plannedArrival、selection（每行的 line、quantity）、partial |
| shipment.depart | shipment、carrier、loadLabel |
| shipment.cancel | shipment、reason |
| shipment.receipt | shipment、receipt、receiver、lines（每行的 line、accepted、refused、missing），拒收需给 reason（damaged、expired 或 wrong-label） |
| shipment.close | shipment |
| shipment.recover | shipment、line、quantity、note |
| loan.open | loan、source、destination、lot、borrowedLot、quantity、returnDue（可空）、consumable（true 可发放抵责或归还，false 只能实物归还） |
| loan.depart | loan、carrier、loadLabel |
| loan.cancel | loan、reason（仅未离仓可撤销） |
| loan.receipt | loan、receipt、receiver、accepted、refused、missing，拒收需给 reason，可分次入仓 |
| loan.recover | loan、quantity、note（借拨短少找回） |
| loan.close | loan |
| loan.return | ret、loan、quantity、carrier、loadLabel |
| loan.return-receipt | ret、receiver、accepted、refused、missing，拒收需给 reason |
| loan.return-close | ret |

同一批号可拆给多个需求，预留按可满足用途及送达时效的批号尽早到期排序。待出库发运可以整笔取消。已出库只有最终说明各行实物去向才可关闭。确认的短少找回后进入接收点隔离，需求只有实际签收后才扣减未收货量。停用接收点不能接新单，但已经发出的货依然可以据实登记。仓内隔离只在尚未过期且仓库可受理时可以放行。接收点隔离品只办理就地处置。

## 仓库之间借拨

备用仓缺货时向主仓借同批物资，全程在同一台账内办理，不再手工另登一份来件，原批号的用途限制和效期随借拨一并保留。

- `loan.open` 只从源仓**当前可用实物**占用（计入 `loanReserved`），离仓前两边都不能分配这部分量；`loan.depart` 后转为源仓在途 `loanTransit`，到仓前目的仓账面仍无该货。
- 目的仓 `loan.receipt` 支持**分次入仓**。每次签收建立或累加一张**借入批号**（`borrowedLot`），其捐赠方、`allowed` 用途与 `expiresAt` 效期完全沿用源批号，因此不会被误判成新增捐赠，也不会丢失原限制。
- 拒收进入目的仓、以源批号登记的异地隔离，只能就地处置（不可退回源仓再放行）；短少计入源批号 `lost`，`loan.recover` 找回后同样进入目的仓隔离。两类差异各有经办责任，且都不增加可入库量。
- 借入批号签收后可按**原用途、原效期**用于本仓发运。`consumable=true` 时，向合规接收点的实际签收发放会等量抵减归还责任；`consumable=false` 时该批只能原样归还，不进入发运候选（可用性查询标记为 `loan-return-only`）。
- `returnDue` 给出归还时点；超过该时点仍有欠还时借拨视图标记 `overdue`。`consumable=true` 的借拨允许以确知的合规发放抵掉相同数量的归还责任，也允许实物归还。
- 归还（`loan.return`）只能以借入批号中**尚未对发运或其他归还许诺**的合规实物为依据：已在装车清单（预留或在途）上的量不能同时许诺退回，已按约发放的同批货不会被要求再还一次。在途归还计入借入批号 `returnTransit`，源仓在实际签收前不会把它当成已入仓。
- 同一源批号的多次借拨各建独立借入批号，发放与归还按借拨单分别累计，办理顺序不会互相覆盖归属。
- 源仓停用后未结借拨依然保留，在途归还仍可据实签收，已在途的处置途径不被切断；只是不能再从停用仓新办借拨。

## 查询

- GET /api/directory 读取地点和物资配置。
- GET /api/inventory 可按 depot、article 筛选，GET /api/ledger 核对各类存量及差额。
- GET /api/lots/{id}、/api/demands/{id}、/api/shipments/{id}、/api/exceptions/{id}、/api/loans/{id} 查看跟踪详情，GET /api/shipments/{id}/manifest 查看装车单。借拨详情给出欠还量、在途归还、可归还量、是否逾期及责任解除条件。
- GET /api/boards/{site}?through=... 看接收点当班货物，GET /api/depot-board?depot=...&until=... 看仓内和装车状态，两者可给 at。仓板另列外借（loansOut）、借入（loansIn）和在途归还（returning）。视图按当前台账解释观察时刻，不提供历史状态。
- GET /api/forecast?depots=...&horizon=... 可给 at 和 leadSeconds，按期限试算余量，逗号分隔仓库编号。试算没有预留效力。GET /api/availability?depot=...&demand=...&arrival=... 查看单仓可用性。
- GET /api/stock-flow?lot=...&from=...&until=... 读指定时段（含起点、不含终点）的库存流水和期初期末，支持 after、limit。每个事件的多个去向会一起返回。
- GET /api/timeline 可按 subject 查业务记账，after 是上页返回的游标，limit 控制每页条数。GET /api/integrity 核对当前业务快照和流水的完整性。
