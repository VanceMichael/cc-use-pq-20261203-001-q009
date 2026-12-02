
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

同一批号可拆给多个需求，预留按可满足用途及送达时效的批号尽早到期排序。待出库发运可以整笔取消。已出库只有最终说明各行实物去向才可关闭。确认的短少找回后进入接收点隔离，需求只有实际签收后才扣减未收货量。停用接收点不能接新单，但已经发出的货依然可以据实登记。仓内隔离只在尚未过期且仓库可受理时可以放行。接收点隔离品只办理就地处置。

## 查询

- GET /api/directory 读取地点和物资配置。
- GET /api/inventory 可按 depot、article 筛选，GET /api/ledger 核对各类存量及差额。
- GET /api/lots/{id}、/api/demands/{id}、/api/shipments/{id}、/api/exceptions/{id} 查看跟踪详情，GET /api/shipments/{id}/manifest 查看装车单。
- GET /api/boards/{site}?through=... 看接收点当班货物，GET /api/depot-board?depot=...&until=... 看仓内和装车状态，两者可给 at。视图按当前台账解释观察时刻，不提供历史状态。
- GET /api/forecast?depots=...&horizon=... 可给 at 和 leadSeconds，按期限试算余量，逗号分隔仓库编号。试算没有预留效力。GET /api/availability?depot=...&demand=...&arrival=... 查看单仓可用性。
- GET /api/stock-flow?lot=...&from=...&until=... 读指定时段（含起点、不含终点）的库存流水和期初期末，支持 after、limit。每个事件的多个去向会一起返回。
- GET /api/timeline 可按 subject 查业务记账，after 是上页返回的游标，limit 控制每页条数。GET /api/integrity 核对当前业务快照和流水的完整性。
