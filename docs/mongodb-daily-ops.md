# ③ MongoDB 日常操作速查

> **本文是「MongoDB」运维系列的第 ③ 篇**，把高频运维动作收敛成可复制的命令速查：连接与凭据、`mongosh` 元命令、CRUD、索引与集合管理、慢查询与会话诊断、备份恢复、副本集日常检查、日/周清单。命令以 `mongosh` 与 MongoDB Database Tools 为准，参数与默认值**以随版本官方手册为准**。主机名、账号与口令一律占位符。依据 mongodb.com 官方文档（mongosh / CRUD / Indexes / `$currentOp` / mongostat / Backup and Restore with MongoDB Tools）。
>
> 参考：[MongoDB Shell](https://www.mongodb.com/docs/mongodb-shell/) · [CRUD Operations](https://www.mongodb.com/docs/manual/crud/) · [Indexes](https://www.mongodb.com/docs/manual/indexes/) · [db.currentOp / $currentOp](https://www.mongodb.com/docs/manual/reference/method/db.currentOp/) · [Back Up and Restore with MongoDB Tools](https://www.mongodb.com/docs/manual/tutorial/backup-and-restore-tools/)
>
> 相关阅读：[① 集群部署与高可用选型](/mongodb-cluster) · [② 业务对接规范](/mongodb-business) · [④ 监控告警建设](/mongodb-alerting) · [⑤ 故障处理手册](/mongodb-troubleshooting) · [⑥ 性能调优指南](/mongodb-tuning) · [⑦ 巡检工作清单](/mongodb-inspection)

---

## 1. 🔌 连接与凭据（先解决明文口令）

```bash
# 连接副本集（含认证库、副本集名、TLS；不把口令写在命令行）
mongosh "mongodb://<mongo1-host>:27017,<mongo2-host>:27017,<mongo3-host>:27017/?replicaSet=rs0&authSource=admin&tls=true" -u <ops-user>

# 分片集群：统一连 mongos，绝不直连 shard 做管理/DDL
mongosh "mongodb://<mongos1-host>:27017/orderdb?authSource=admin&tls=true" -u <ops-user>

# 执行单条命令后退出（脚本友好；口令省略则交互提示）
mongosh "mongodb://<mongo1-host>:27017/admin?tls=true" -u <ops-user> --eval 'db.version()'

# 执行脚本文件
mongosh "mongodb://<mongo1-host>:27017/admin?tls=true" -u <ops-user> --file /path/to/check.js
```

> ⚠️ **不要在命令行用 `--password <明文>` 或把口令拼进 URI**：会留在 shell 历史与 `ps` 进程列表。优先交互式提示输入，或使用受权限保护的工具配置文件（如 Database Tools 的 `--config`，官方明确推荐用于保存敏感值）与密钥管理系统注入。
>
> 📌 `mongosh` 是基于 JavaScript / Node.js 的 REPL，取代旧版 `mongo` shell；自 MongoDB 5.0 起，`db.currentOp()` 在 `mongosh` 中经由 `$currentOp` 聚合阶段实现，不再受旧 shell 的 16 MB 返回文档上限约束。

---

## 2. 🧭 mongosh 常用命令速查

进入 `mongosh` 后，既有数据库命令也有 shell helper，注意区分：

| 命令 | 作用 |
| :--- | :--- |
| `show dbs` / `db` / `use orderdb` | 列出数据库 / 当前库 / 切换库 |
| `show collections` / `show users` / `show roles` | 列出集合 / 用户 / 角色 |
| `db.help()` / `db.collection.help()` | 查看当前对象可用方法 |
| `db.version()` / `db.serverStatus().host` | 版本 / 实例主机标识 |
| `db.hello()` | 节点角色与拓扑信息（替代已废弃的 `isMaster`） |
| `db.stats()` / `db.getSiblingDB("orderdb").stats()` | 当前/指定库统计（不切换会话库） |
| `db.orders.stats()` | 集合统计（文档数、大小、索引大小） |
| `db.getCollection("order-items")` | 访问含特殊字符的集合名 |
| `rs.status()` / `rs.conf()` | 副本集运行状态 / 配置 |
| `db.getReplicationInfo()` | oplog 时间窗与大小信息 |
| `sh.status()` | 分片集群分片、chunk 与 balancer 概览 |
| `.pretty()` | 格式化上一条输出（如 `db.orders.findOne().pretty()`） |

```js
// 典型连贯巡检：库 → 集合 → 文档量 → 副本集角色
show dbs
use orderdb
show collections
db.orders.countDocuments({})
db.hello().isWritablePrimary
rs.status().members.map(m => ({ name: m.name, stateStr: m.stateStr, health: m.health }))
```

---

## 3. 📄 CRUD 操作速查

MongoDB 所有写操作在**单文档级别原子**；集合不存在时 `insert` 会自动创建。

```js
use orderdb

// 增：单条 / 批量（ordered 默认 true，遇错即停；设 false 可继续其余文档）
db.orders.insertOne({ _id: "ORD-0001", tenantId: "<tenant>", status: "OPEN", amount: 100, createdAt: new Date() })
db.orders.insertMany([{ _id: "ORD-0002", status: "OPEN", amount: 200 }, { _id: "ORD-0003", status: "PAID", amount: 300 }], { ordered: false, writeConcern: { w: "majority" } })

// 查：过滤 + 投影 + 排序 + 分页（深分页优先用范围条件而非大 skip）
db.orders.find(
  { status: "OPEN", amount: { $gte: 100 } },
  { _id: 1, status: 1, amount: 1, createdAt: 1 }
).sort({ createdAt: -1 }).limit(50)

// 改：$set / $inc / $unset；upsert 会在无匹配时插入
db.orders.updateOne({ _id: "ORD-0001" }, { $set: { status: "PAID" }, $inc: { version: 1 } })
db.orders.updateMany({ status: "OPEN", createdAt: { $lt: new Date("2026-01-01") } }, { $set: { status: "EXPIRED" } })
db.orders.replaceOne({ _id: "ORD-0001" }, { _id: "ORD-0001", status: "PAID", amount: 100 })

// 删：务必先带过滤条件 find 复核，再 delete
db.orders.deleteOne({ _id: "ORD-0003" })
db.orders.deleteMany({ status: "EXPIRED" })

// 混合批量写：最多 100000 writes/批（官方上限，超限由驱动自动拆批）
db.orders.bulkWrite([
  { insertOne: { document: { _id: "ORD-0004", status: "OPEN" } } },
  { updateOne: { filter: { _id: "ORD-0001" }, update: { $set: { status: "DONE" } } } }
], { ordered: false })
```

> ⚠️ `updateMany` / `deleteMany` 不带过滤条件会命中全集合；生产执行前先用相同条件 `find().countDocuments()` 核对影响范围，必要时在变更窗口分批执行。`replaceOne` 会**整体替换文档**（保留 `_id`），不是局部更新。

---

## 4. 🧱 索引与集合管理

```js
use orderdb

// 查看索引与集合状态
db.orders.getIndexes()
db.orders.stats().nindexes

// 创建与删除索引（复合索引按 ESR：等值 → 排序 → 范围）
db.orders.createIndex({ tenantId: 1, status: 1, createdAt: -1 }, { name: "idx_tenant_status_time" })
db.orders.dropIndex("idx_tenant_status_time")

// 隐藏索引观察影响（不删除，确认无查询依赖后再 drop；_id 索引不可隐藏）
db.orders.hideIndex("idx_tenant_status_time")
db.orders.unhideIndex("idx_tenant_status_time")

// 检查集合文档是否有重复字段名（6.1+ validate full）
db.orders.validate({ full: true })

// 显式创建固定大小集合（capped，不可写入多文档事务）
db.createCollection("oplog_archive", { capped: true, size: 104857600, max: 10000 })
```

> ⚠️ 索引名创建后不可重命名，只能删除重建；大集合建索引会在复制环境影响读写并占用构建内存（自托管默认单次 `createIndexes` 内存上限 200 MB，超出写临时文件），须在变更窗口执行。单集合最多 64 个索引、复合索引最多 32 个字段（以随版本官方手册为准）。

---

## 5. 🔍 慢查询与会话诊断

```js
// 查看执行计划：确认是否命中索引、扫描文档数与耗时
db.orders.find({ tenantId: "<tenant>", status: "OPEN" }).sort({ createdAt: -1 }).limit(50).explain("executionStats")

// 推荐用 $currentOp 聚合阶段替代已废弃的 currentOp 命令（6.2 起废弃）
db.getSiblingDB("admin").aggregate([
  { $currentOp: { allUsers: true, idleConnections: false } },
  { $match: { active: true, secs_running: { $gt: 5 } } },
  { $project: { opid: 1, op: 1, ns: 1, secs_running: 1, planSummary: 1, waitingForLock: 1 } }
])

// 终止指定操作（先核对 opid 与命令，再执行；需相应权限）
db.getSiblingDB("admin").killOp(12345)

// 数据库分析器（仅短时按需开启，level 1 记录超过 slowms 的操作）
db.setProfilingLevel(1, { slowms: 100 })
db.system.profile.find().sort({ ts: -1 }).limit(10).pretty()
db.setProfilingLevel(0)
```

```bash
# 命令行实时观测（类似 vmstat，默认 1 秒一刷；敏感值放 --config 文件）
mongostat --uri="mongodb://<mongo1-host>:27017/?replicaSet=rs0" --config /etc/mongodb/tools.conf 2

# 按集合查看读写耗时
mongotop --uri="mongodb://<mongo1-host>:27017/?replicaSet=rs0" --config /etc/mongodb/tools.conf 2
```

| `mongostat` 字段 | 含义 |
| :--- | :--- |
| `inserts` / `query` / `update` / `delete` | 每秒操作数（带 `*` 表示为复制写入） |
| `dirty` / `used` | WiredTiger 缓存脏页比例 / 缓存使用率 |
| `qr` / `qw` | 等待读 / 写的客户端队列长度 |
| `conn` / `repl` | 当前连接数 / 成员复制角色（`PRI`/`SEC`/`REC`/`ARB`） |

> ⚠️ `db.setProfilingLevel` 会增加写入与 `system.profile` 容量开销，生产只短时开启并及时关闭；聚合阶段超过 100 MB 内存时受 `allowDiskUseByDefault`（6.0 起）与 `allowDiskUse` 控制。**不要盲目 `killOp`**：先确认操作来源、耗时与是否属于索引构建或批量迁移。

---

## 6. 💾 备份与恢复

```bash
# 副本集一致性逻辑备份：--oplog 收集备份期间写入，--archive 单文件、--gzip 压缩
mongodump --uri="mongodb://<mongo1-host>:27017/?replicaSet=rs0" \
  --username=<backup-user> --authenticationDatabase=admin \
  --oplog --archive=/backup/mongo-20261223.archive --gzip

# 仅备份指定库/集合
mongodump --uri="mongodb://<mongo1-host>:27017/orderdb" --collection=orders --out=/backup/orders

# 恢复到目标实例：--oplogReplay 回放备份期 oplog，--drop 先删同名集合
mongorestore --uri="mongodb://<restore-host>:27017/?replicaSet=rs1" \
  --username=<restore-user> --authenticationDatabase=admin \
  --oplogReplay --drop --archive=/backup/mongo-20261223.archive --gzip
```

| 要点 | 说明 |
| :--- | :--- |
| 一致性 | 副本集用 `mongodump --oplog` 捕获备份期间写入，配合 `mongorestore --oplogReplay` 还原到备份完成时刻；否则需停写 |
| 权限 | 备份需 `backup` 角色（含 `find`）；恢复通常需 `restore` 角色，但 `--oplogReplay` 需自定义 `anyAction` on `anyResource` 角色，**仅授予必要用户** |
| 性能 | `mongodump` 会把数据经内存读出，可能驱逐热点数据、影响线上负载；大数据量优先文件系统/块级快照或托管备份 |
| 分片集群 | `mongodump --oplog` 面向副本集；分片集群需专门的协调备份流程（停 balancer、写操作与 schema 变更），或采用 Atlas / Cloud Manager / Ops Manager |
| 有效性 | **「有备份 ≠ 能恢复」**：定期在测试环境实际恢复并校验文档数、索引与业务抽样 |

> ⚠️ `mongodump` 默认输出目录 `dump/` 且会覆盖同名文件；`--oplogReplay` **不支持恢复到任意时间点**（PITR 需基于 oplog 的专门方案）。备份文件含全量业务数据，须加密存储并控制访问权限。

---

## 7. 🔄 副本集日常检查

```js
// 成员状态速览：确认 1 个 PRIMARY、其余 SECONDARY，health 均为 1
const st = rs.status()
const primaryOptime = st.members.find(m => m.stateStr === "PRIMARY")?.optimeDate
st.members.map(m => ({
  name: m.name, stateStr: m.stateStr, health: m.health,
  optimeDate: m.optimeDate,
  lagSec: primaryOptime && m.optimeDate ? (primaryOptime - m.optimeDate) / 1000 : null
}))

// 写关注多数数与投票成员数（核对 PSA 风险）
rs.status().writeMajorityCount
rs.status().votingMembersCount
rs.status().writableVotingMembersCount

// oplog 时间窗：观察 earliest/latest 间隔，评估备份与从节点可追平窗口
db.getReplicationInfo()

// 配置核对：成员优先级、hidden、delayed、投票权
rs.conf().members.map(m => ({ host: m.host, priority: m.priority, hidden: m.hidden, votes: m.votes, delaySeconds: m.delaySeconds }))
```

| `stateStr` | 含义 | 关注点 |
| :--- | :--- | :--- |
| `PRIMARY` | 主节点，唯一接收写 | 是否发生非预期切换 |
| `SECONDARY` | 从节点，异步应用 oplog | 复制延迟与 `optimeDate` 落后量 |
| `STARTUP2` | 初次同步中 | 不参与 write majority，大库同步耗时较长 |
| `RECOVERING` | 恢复中 | 不可读，检查磁盘/网络/oplog 窗口 |
| `ARBITER` | 仲裁节点，只投票不存数据 | PSA 架构下 Secondary 故障会丢 majority 写可用性 |

> 📌 每日只需确认「成员数、角色、health、复制延迟、oplog 窗口」五项；`rs.status()` 返回的 `writeMajorityCount` 是核对写关注能否达成的直接依据（见 ①）。

---

## 8. 🧾 日 / 周操作清单

| 周期 | 检查项 | 判据 |
| :--- | :--- | :--- |
| 日 | `rs.status()` 成员角色与健康 | 1 PRIMARY、其余正常 SECONDARY、health=1 |
| 日 | 复制延迟与 oplog 时间窗 | 延迟在业务基线内，oplog 窗口覆盖备份与维护窗口 |
| 日 | `mongostat` 连接数、队列、缓存使用率 | `qr`/`qw` 无持续积压，`dirty`/`used` 平稳 |
| 日 | 慢查询与 `$currentOp` | 无持续数秒以上的异常操作 |
| 日 | 磁盘空间与备份任务结果 | 空间充足、当日备份成功且校验通过 |
| 周 | 备份恢复演练（抽样至测试环境） | 能完整恢复，文档数与索引一致 |
| 周 | 索引清单与命中情况复核 | 无长期未用/重复索引，关键查询走索引 |
| 周 | 用户与角色复核、证书有效期 | 无多余高权限用户，证书未临近到期 |
| 周 | 版本与日志错误巡检 | 无反复出现的认证/网络/存储告警 |

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| `mongosh` 连上却报认证失败 | `authSource` 填错、口令特殊字符未转义 | 核对用户定义库，改用交互输入或 `--config` |
| 主从切换后写入报错 | 连接串只含单节点或 `directConnection=true` | 按 ② 规范列全成员并带 `replicaSet` |
| `mongodump` 后恢复数据不一致 | 未加 `--oplog` 且备份期间有写入 | 用 `--oplog` + `--oplogReplay`，或停写备份 |
| 恢复报权限不足 | `--oplogReplay` 需比 `restore` 更高权限 | 按官方要求授予专用自定义角色 |
| `mongostat` 报敏感信息泄露风险 | 命令行直接带 `--uri`/`--password`，`ps` 可见 | 使用 `--config` 文件或交互提示 |
| 删除大量文档后磁盘不降 | WiredTiger 空间复用机制 | 观察空间复用，必要时在维护窗口做紧凑/重建评估 |
| `killOp` 后操作仍在跑 | 操作已结束或需等待yield点 | 先核对 `opid` 与 `killPending`，勿盲目重复杀 |

---

## 📚 参考来源与整理说明

- 官方文档：mongodb.com 的 *MongoDB Shell (mongosh) / CRUD Operations / Indexes / db.currentOp 与 $currentOp / mongostat / Back Up and Restore with MongoDB Tools / MongoDB Limits and Thresholds*（访问日期：2026-12-23）。
- 所有命令、参数、角色名、上限值与版本边界**以随版本官方手册为准**；`currentOp` 命令自 6.2 起废弃、推荐 `$currentOp` 聚合阶段，具体以对应版本文档核对。
- 示例主机名、库名、集合名、账号与路径均为**占位符**；敏感值建议使用受权限保护的配置文件或交互输入，不含真实公网 IP、邮箱、手机号、主机名或明文口令。
- 本系列 ①~⑦ 已全部收官，相关条目均为站内链接。
