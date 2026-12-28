# ⑤ MongoDB 故障处理手册

> **本文是「MongoDB」运维系列的第 ⑤ 篇**，按「根因定位 → 分步排查 → 修复方案 → 结果校验」四步法，覆盖连接失败、无 Primary、复制延迟与流控、STALE 成员重同步、磁盘与缓存压力、慢查询与连接打满、分片集群故障等高频场景。**先保数据、再恢复服务；任何删数据目录、强制重配、切换主节点的动作都要先留存现场与确认多数派**。依据 mongodb.com 官方文档（Troubleshoot Replica Sets / Resync a Member / Replica Set Oplog / Error Codes / serverStatus）。
>
> 参考：[Troubleshoot Replica Sets](https://www.mongodb.com/docs/manual/tutorial/troubleshoot-replica-sets/) · [Resync a Member of a Self-Managed Replica Set](https://www.mongodb.com/docs/manual/tutorial/resync-replica-set-member/) · [Replica Set Oplog](https://www.mongodb.com/docs/manual/core/replica-set-oplog/) · [serverStatus](https://www.mongodb.com/docs/manual/reference/command/serverStatus/) · [Error Codes](https://www.mongodb.com/docs/manual/reference/error-codes/)
>
> 相关阅读：[① 集群部署与高可用选型](/mongodb-cluster) · [② 业务对接规范](/mongodb-business) · [③ 日常操作速查](/mongodb-daily-ops) · [④ 监控告警建设](/mongodb-alerting) · [⑥ 性能调优指南](/mongodb-tuning) · [⑦ 巡检工作清单](/mongodb-inspection)

---

## 1. 🧭 排障分层路径与四步法

```text
① 先看影响面：哪些业务/节点受影响，是只读、写入失败还是整体不可达
② 再看拓扑：rs.status() / sh.status() 是否有 PRIMARY、成员是否健康
③ 再看资源：磁盘、内存、网络双向连通、连接数与队列
④ 最后看语句：慢日志、$currentOp、执行计划与错误码
```

| 症状 | 优先怀疑 | 首查命令 |
| :--- | :--- | :--- |
| 应用报连接被拒 / 超时 | 网络或防火墙、`bindIp`、连接数打满 | `ping` / `nc -vz <host> 27017` / `serverStatus.connections` |
| 报 `not primary` / 写入失败 | 选举中、无 Primary、直连从节点 | `db.hello()` / `rs.status()` |
| 报 `write concern` 超时 | 多数派不足、复制延迟、流控 | `rs.status()` / `rs.printSecondaryReplicationInfo()` |
| 从节点落后持续扩大 | 磁盘/网络慢、大批量未确认写、长操作 | `rs.printSecondaryReplicationInfo()` / `iostat` / `$currentOp` |
| 成员卡 `RECOVERING` / `STALE` | oplog 窗口不足、初始同步失败 | `rs.printReplicationInfo()` / `db.getReplicationInfo()` |
| 整体写入变慢、RT 抖动 | 缓存驱逐、锁争用、流控、慢查询 | `mongostat` / `flowControl.isLagged` / `system.profile` |
| 分片集群部分库不可写 | config server 异常、balancer/迁移冲突 | `sh.status()` / `sh.isBalancerRunning()` |

> ⚠️ **取证优先于修复**：重启或重同步前先保存 `rs.status()`、`rs.conf()`、`serverStatus`、最近诊断日志与 `diagnostic.data`（FTDC，见 ④）；FTDC 目录达到上限后会覆盖旧数据，故障时刻应第一时间归档。以下命令中的主机名、库名、账号一律占位符。

---

## 2. 🔌 连接失败与认证错误

### 2.1 分层连通性检查

```bash
# 1) 网络与端口（在应用侧与每个副本集成员上做「双向」测试）
ping -c 3 <member2-host>
nc -vz <member2-host> 27017

# 2) 逐成员直连验证（官方强调成员之间必须双向可达）
mongosh --host <member2-host> --port 27017 --tls -u <ops-user>
```

| 报错 | 常见根因 | 处理 |
| :--- | :--- | :--- |
| `HostUnreachable`（6）/ `HostNotFound`（7）/ `NetworkTimeout`（89）/ `SocketException`（9001） | 防火墙未放行、`net.bindIp` 只绑 localhost、安全组/NAT 变动、DNS 解析失败 | 核对 `net.bindIp` 与防火墙；成员间双向连通；核对 DNS 与 TLS 证书 SAN |
| 认证失败 | `authSource` 填错、口令特殊字符、用户被删或锁、TLS/X.509 配置不匹配 | 用交互输入或受权限保护的 `--config`；核对用户所在认证库与角色（见 ②） |
| `NotPrimaryNoSecondaryOk`（13435） | 在 Secondary 上直接读且未设置读偏好 | 应用走副本集连接串 + `readPreference`，或在 `mongosh` 会话用 `db.getMongo().setSecondaryOk()`（仅诊断） |

> ⚠️ **不要**把 `mongod` 直接绑到公网地址排查问题；先启用认证、TLS 与网络白名单（官方 Security Checklist）。自 5.0 起，仅配置 IP 的 split-horizon DNS 节点启动校验会报错，详见官方 `disableSplitHorizonIPCheck` 说明。错误码名称与编号**以随版本官方错误码表为准**。

---

## 3. 👑 无 Primary 与选举震荡

```js
// 在可连上的任一成员查看视图
rs.status()
({
  myState: rs.status().myState,
  term: rs.status().term,
  members: rs.status().members.map(m => ({
    name: m.name, stateStr: m.stateStr, health: m.health,
    votes: m.votes, optimeDate: m.optimeDate
  }))
})
rs.conf()
```

**判定路径**：

1. `myState` 中无 `PRIMARY` → 检查存活且可互相连通的**投票成员是否达到多数**（3 成员需 2 票）。
2. 多数派在线但仍无 Primary → 检查 `rs.conf()` 中是否有 `votes`/`priority` 配错、`nodeHealthStr` 提示、网络连接或磁盘/时钟异常，查日志 `REPL` 组件的选举原因。
3. 主节点频繁 stepDown（如 `PrimarySteppedDown` 189、`InterruptedDueToReplStateChange` 11602）→ 优先排查网络抖动、磁盘 I/O 卡顿与心跳超时，而非盲目调大超时参数。

| 场景 | 处理 |
| :--- | :--- |
| 同时重启两个 Secondary（3 成员） | 官方明确警示：主节点会降级且无 Primary；**一次只维护一个成员**，确保多数投票成员在线 |
| PSA 架构下 Secondary 故障 | `w: majority` 写不可用（仲裁节点不存数据）；尽快恢复数据承载 Secondary，长期方案改为 3 数据成员（见 ①） |
| 成员被误移除导致票数不足 | 按官方重建流程恢复成员；**不要**用单节点 `rs.reconfig()` 强行绕过多数派，极易造成数据分叉 |

> ⚠️ 主节点降级时**不会主动关闭已有客户端连接**，但客户端无法再写入；应用须按 ② 配置副本集连接串、重试与 `retryWrites`，而不是依赖固定主节点地址。

---

## 4. 🐢 复制延迟与流控

```js
// 官方排障首选：查看每个从节点的 syncedTo / replLag
rs.printSecondaryReplicationInfo()

// 主节点：确认流控是否介入（官方给出的二步法）
db.runCommand({ serverStatus: 1 }).flowControl.isLagged

// 定位长时间运行的操作与等待流控的操作
db.getSiblingDB("admin").aggregate([
  { $currentOp: { allUsers: true, idleConnections: false } },
  { $match: { active: true, $or: [ { secs_running: { $gt: 5 } }, { waitingForFlowControl: true } ] } },
  { $project: { opid: 1, op: 1, ns: 1, secs_running: 1, waitingForFlowControl: 1, flowControlStats: 1 } }
])
```

| 官方列出的延迟原因 | 取证与处置 |
| :--- | :--- |
| 网络延迟/丢包 | 成员间 `ping` / `traceroute`，核对路由与防火墙 |
| 从节点磁盘吞吐不足 | `iostat` / `vmstat` 检查磁盘与共享存储，隔离 noisy neighbor |
| 主节点长操作阻塞复制 | 结合慢日志与 `$currentOp` 定位长事务/大批量写 |
| 写关注过弱（如 unacknowledged） | 大批量导入时按固定间隔以 `majority` 确认一次，给从节点追平机会（见 ②） |
| 流控生效 | `flowControl.isLagged=true` 时按上述原因治理从节点，而非单纯关流控 |

> 📌 从节点应用 oplog 超慢阈值时，日志 `REPL` 组件会出现 `applied op: <oplog entry> took <num>ms`；该日志**不受 `logLevel` 与分析器级别影响**，仅受 `slowOpSampleRate` 影响，分析器不捕获慢 oplog 应用。复制滞后会抬高读取陈旧风险、降低故障切换资格，并可能触发 `ReadConcernMajorityNotAvailableYet`（134）与 `FailedToSatisfyReadPreference`（133）。

---

## 5. 🧊 STALE / RECOVERING 成员重新同步

当从节点落后超出 oplog 时间窗，无法仅靠复制追平时会变为 `STALE`，必须重新做初始同步（Initial Sync）。

```js
// 1) 查看 oplog 时间窗，确认是否覆盖维护窗口
rs.printReplicationInfo()
db.getReplicationInfo()
```

**官方「自动同步成员」流程**（以随版本官方手册为准，务必逐条核对）：

1. 连主节点执行 `rs.conf()`，**记录**待处理成员的 `host`、`priority`、`votes` 与自定义设置。
2. 执行 `rs.remove("<host>:<port>")`；若超时，须等新配置在多数投票成员上生效后再继续。
3. 干净停止该成员的 `mongod`（`db.shutdownServer()` 或 `mongod --shutdown`）。
4. （可选但建议）备份该成员 `dbPath`，至少保留 `diagnostic.data` 供事后分析。
5. 清空该成员 `dbPath` 下的数据与子目录（**官方明确警告：初始同步会删除 `dbPath` 内容**）。
6. 重启 `mongod`。
7. 连主节点以**无投票成员**身份加回，避免初始同步阻塞 `majority` 写：
   ```js
   rs.add( { host: "<host>:<port>", votes: 0, priority: 0 } )
   ```
8. 用 `rs.status()` 确认回到 `SECONDARY`，再用 `rs.printSecondaryReplicationInfo()` 确认滞后接近 0——**仅 `SECONDARY` 状态不保证已追平**。
9. `rs.conf()` 取当前配置，把 `votes` 与 `priority` 恢复为第 1 步记录值，用 `rs.reconfig()` 提交。

> ⚠️ **一次只重同步一个成员**，否则副本集会失去投票多数；多个从节点需要重建时，先处理最落后的那个（用 `rs.printSecondaryReplicationInfo()` 排序）。同步源必须是最新成员。WiredTiger 下**不可 `drop` `local.oplog.rs`**；自 5.0 起副本集禁止手工写 oplog。所有成员 oplog 大小应保持一致，`replSetResizeOplog` 逐节点执行且不复制（见 ④ 第 6 节）。

---

## 6. 💽 磁盘占满、缓存压力与 OOM

```bash
df -h /var/lib/mongodb /var/log/mongodb
iostat -xz 1 5
```

```js
const s = db.runCommand({ serverStatus: 1 })
({ mem: s.mem, wiredTigerCache: s.wiredTiger && s.wiredTiger.cache })
```

| 现象 | 常见原因 | 处置 |
| :--- | :--- | :--- |
| 写失败 / 节点退出，日志报磁盘空间不足（14031） | 数据盘、日志盘或 oplog 增长占满 | 先扩容或清理**非数据文件**（旧日志、归档），禁止手工删 WiredTiger 数据/日志文件 |
| 内存持续逼近 cgroup/物理上限、OOM Kill | WiredTiger 缓存配置过大、连接/聚合内存开销、系统无 swap 保障 | 复核 `storage.wiredTiger.engineConfig.cacheSizeGB`（**以随版本官方手册为准**）与容器内存限额，治理大聚合与连接数 |
| 缩小 oplog 后磁盘未回收 | `replSetResizeOplog` 仅截断条目，不立即归还空间 | 维护窗口内对 `local.oplog.rs` 执行 `compact`（会阻塞该数据库操作并阻止 oplog 同步，须在从节点逐个评估） |
| 删除大量文档后空间不降 | WiredTiger 空间复用机制 | 观察空间复用，必要时评估 `compact` 或重建，先做好备份 |

> ⚠️ 缩小 oplog 或缩短 `minRetentionHours` 会截断旧条目，可能导致正在同步的从节点 STALE、Change Stream 失效、`mongodump --oplog` 备份缺口；操作前必须确认没有落后成员。

---

## 7. 🐢 慢查询、锁等待与连接打满

```js
// 1) 找当前活跃与长耗时操作（5.0 起 mongosh 中通过 $currentOp 聚合阶段实现）
db.getSiblingDB("admin").aggregate([
  { $currentOp: { allUsers: true, idleConnections: false } },
  { $match: { active: true, secs_running: { $gt: 10 } } },
  { $sort: { secs_running: -1 } },
  { $project: { opid: 1, op: 1, ns: 1, secs_running: 1, planSummary: 1, waitingForLock: 1, waitingForFlowControl: 1 } }
])

// 2) 核对执行计划（观察 IXSCAN vs COLLSCAN、扫描文档数与耗时）
db.getSiblingDB("orderdb").orders.find({ tenantId: "<tenant>", status: "OPEN" })
  .sort({ createdAt: -1 }).limit(50).explain("executionStats")

// 3) 必要时终止指定操作（先核对 opid 与命令归属，需相应权限）
db.getSiblingDB("admin").killOp(12345)
```

```js
// 短时开启分析器定位慢查询，用完立即关闭（见 ④ 第 5 节）
db.setProfilingLevel(1, { slowms: 100, sampleRate: 1.0 })
db.setProfilingLevel(0)
```

| 场景 | 处置顺序 |
| :--- | :--- |
| 单个慢查询拖垮实例 | 定位 `$currentOp` → 评估 `killOp` → `explain()` 检查索引 → 用 `hideIndex()` 验证替代索引后再删除（见 ③） |
| 连接数逼近上限 | 核对应用连接池 `maxPoolSize` 与实例 `connections.current/available`；检查是否存在连接泄漏；**优先限流应用而非直接重启数据库** |
| 锁争用/排队 | 结合 `globalLock.currentQueue`、`locks.*.acquireWaitCount` 与 `$currentOp.waitingForLock`；多为慢写或 DDL 引起，先止住源头 |
| 写冲突（112 WriteConflict） | 多文档事务并发写同一文档或应用重试逻辑不足，按 ② 的事务重试规范处理 |

> ⚠️ **不要盲目 `killOp`**：先核对 `opid`、命令类型与来源，避免误杀索引构建、chunk 迁移或事务提交；`killOp` 后需再查 `killPending` 与操作是否真正结束。

---

## 8. 🧩 分片集群故障

```js
// 连任意 mongos
sh.status()
sh.getBalancerState()
sh.isBalancerRunning()
db.adminCommand({ connPoolStats: 1 })   // mongos 连接池与副本集监控概览
```

| 现象 | 根因与处置 |
| :--- | :--- |
| 新 `mongos` 启动失败、chunk 迁移停止 | config server 副本集不可达或无 Primary；优先恢复 CSRS 多数派（CSRS 必须是副本集且使用 WiredTiger，见 ①） |
| 客户端直连 shard 报 8.0+ 相关错误 | 8.0 起客户端直接连接分片成员执行读写会报错；统一改连 `mongos`（见 ①） |
| `jumbo` chunk 无法迁移 | 分片键/文档大小问题；按官方流程评估 `moveRange` / `moveChunk` 的 `forceJumbo`，但迁移期间集合写可能长时间阻塞，须变更窗口执行 |
| 备份期间数据不一致 | 官方明确「Never run a backup while the balancer is active」；备份前确认 `!sh.getBalancerState() && !sh.isBalancerRunning()`，或使用 Atlas / Cloud Manager / Ops Manager 协调备份 |
| 孤儿文档/迁移残留 | 使用官方 range deletion / 清理流程，勿手工删 `config` 库集合 |

---

## 9. 🧾 处置 SOP 与「不要做的事」

```text
1. 判定级别与影响面（只读/写入/全量），同步值班与业务方
2. 留存现场：rs.status / rs.conf / serverStatus / 日志 / FTDC diagnostic.data
3. 按第 1 节速查表定位层级，先做无损操作（查询、取证、限流）
4. 执行变更前确认多数派在线、备份可用，并记录操作人与时间点
5. 按对应章节执行恢复；涉及成员重建时一次只动一个成员
6. 恢复后按第 10 节逐项验证，观察至少一个业务周期再解除应急
```

**不要做的事**：

- ❌ 不对 `local.oplog.rs` 执行 `drop` 或手工写入；不手工删除 WiredTiger 数据/日志文件。
- ❌ 不在未确认多数派的情况下用单节点 `rs.reconfig()` 强行恢复 Primary。
- ❌ 不重启或重同步多个副本集成员；不在 balancer 活跃时做手工分片集群备份。
- ❌ 不把诊断用的 `--password`/URI 留在命令行与脚本明文里；不直接绑公网 IP 裸奔排障。
- ❌ 不在业务高峰执行 `compact`、`replSetResizeOplog` 缩容、`forceJumbo` 强制迁移。

---

## 10. 🧪 恢复验证清单

- [ ] `rs.status()`：存在唯一 `PRIMARY`，数据承载成员 `health=1`，角色符合设计
- [ ] `rs.printSecondaryReplicationInfo()`：滞后回到业务基线（接近 0）
- [ ] `rs.printReplicationInfo()`：oplog 时间窗覆盖维护与备份窗口
- [ ] `db.hello()` / 应用连接串：读写均恢复正常，无持续错误码
- [ ] `serverStatus`：连接数、锁队列、流控、磁盘空间平稳
- [ ] 日志：无持续新增认证失败、选举、`REPL` 慢 oplog 或存储错误
- [ ] 业务抽样：关键集合文档数与最近写入记录核对一致；备份任务与最近成功时间正常

---

## 11. 🧰 dev / prod 差异

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 排障方式 | 可直接在节点上长开分析器、重启重建 | 优先无损取证，变更前确认多数派与备份 |
| 成员维护 | 单实例亦可接受停机 | 严格滚动、一次一节点、保留投票多数 |
| 现场留存 | 按需 | `rs.status` / 日志 / FTDC `diagnostic.data` 必留并归档 |
| 恢复演练 | 可随时模拟 STALE / 无 Primary | 在准生产定期演练，记录 RTO/RPO 与处置 SOP |
| 凭据管理 | 可交互输入 | 统一 `--config` 受保护文件或密钥注入，禁命令行明文 |

---

## 12. 📄 故障处置记录模板

```text
故障编号：<...>  时间：<YYYY-MM-DD HH:MM:SS ~ HH:MM:SS>  级别：<P1/P2/P3>
现象与影响：<业务现象> / <受影响节点与读写方向>
错误信息：<错误码与原文摘要>
现场证据：<rs.status 摘要> / <复制滞后> / <日志关键行> / <FTDC 归档路径>
根因判定：<层级 + 具体原因 + 判断依据>
处置步骤：<按时间顺序，标注执行人与是否需回滚>
恢复验证：<第 10 节清单核对结果>
改进项：<告警/配置/架构/演练，责任人与截止日期>
```

---

## 13. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 重启后从节点一直 `RECOVERING` | oplog 已被覆盖、无法追平 | 按第 5 节官方流程重新初始同步 |
| 把 `SECONDARY` 当成已追平 | 状态变为 SECONDARY 不代表滞后为 0 | 必须用 `rs.printSecondaryReplicationInfo()` 复核 |
| 缩 oplog 后从节点反而 STALE | 截断旧条目致落后成员无法继续复制 | 先确认所有成员追平，再逐节点调整 |
| `killOp` 后操作仍在跑 | 操作已结束或等待 yield 点 | 核对 `killPending`，勿重复盲杀 |
| 分析器日志泄露敏感查询数据 | level 2 或低 `slowms` 全量记录 | 短时 + filter，生产评估日志脱敏（见 ④） |
| 升级后命令/错误码与旧资料不一致 | 版本语义变动（如 5.0 禁手工写 oplog、8.0 直连 shard 报错） | 以随版本官方手册与错误码表为准 |
| 主节点降级但应用连接仍在 | 官方说明 stepDown 不关闭客户端连接 | 应用按 ② 配置副本集连接、重试与读偏好 |

---

## 📚 参考来源与整理说明

- 官方文档：mongodb.com 的 *Troubleshoot Replica Sets / Resync a Member of a Self-Managed Replica Set / Replica Set Oplog / replSetResizeOplog / Monitoring a Self-Managed MongoDB Deployment / serverStatus / db.currentOp 与 $currentOp / Error Codes / Manage Sharded Cluster Balancer / Rotate Log Files*（访问日期：2026-12-28）。
- 所有命令、参数、错误码、状态名与版本边界（如 5.0 起禁止手工写 oplog、8.0 直连 shard 限制、错误码语义）**以随版本官方手册为准**；故障处置以官方路径为先，社区经验方案须评估风险后使用。
- 文中主机、域名、账号、集合名与路径均为**占位符或文档示例**（`example.com`），不含真实公网 IP、邮箱、手机号、主机名或明文口令。
- 本系列 ①~⑦ 已全部收官，相关条目均为站内链接。
