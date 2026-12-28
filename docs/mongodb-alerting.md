# ④ MongoDB 监控告警建设

> **本文是「MongoDB」运维系列的第 ④ 篇**，把 `serverStatus`、`rs.status()`、数据库分析器、日志与 FTDC 串成可行动的指标体系。**MongoDB 最危险的信号往往不是「CPU 高」，而是无 Primary、复制延迟持续扩大、oplog 时间窗逼近耗尽、连接与队列积压、磁盘空间告急**。依据 mongodb.com 官方文档（Monitoring a Self-Managed MongoDB Deployment / serverStatus / Replica Set Oplog / db.setProfilingLevel / Full Time Diagnostic Data Capture）。
>
> 参考：[Monitoring a Self-Managed MongoDB Deployment](https://www.mongodb.com/docs/manual/administration/monitoring/) · [serverStatus](https://www.mongodb.com/docs/manual/reference/command/serverStatus/) · [Replica Set Oplog](https://www.mongodb.com/docs/manual/core/replica-set-oplog/) · [db.setProfilingLevel()](https://www.mongodb.com/docs/manual/reference/method/db.setProfilingLevel/) · [Full Time Diagnostic Data Capture](https://www.mongodb.com/docs/manual/administration/full-time-diagnostic-data-capture/)
>
> 相关阅读：[① 集群部署与高可用选型](/mongodb-cluster) · [② 业务对接规范](/mongodb-business) · [③ 日常操作速查](/mongodb-daily-ops) · [⑤ 故障处理手册](/mongodb-troubleshooting) · [⑥ 性能调优指南](/mongodb-tuning) · [⑦ 巡检工作清单](/mongodb-inspection)

---

## 1. 🧭 指标分层

| 层 | 关注点 | 主要来源 |
| :--- | :--- | :--- |
| **可用性** | 进程存活、端口可达、是否可写、角色变化 | `ping` / `db.hello()` / `rs.status()` |
| **连接/并发** | 当前连接、被拒连接、全局锁等待队列 | `serverStatus.connections`、`globalLock.currentQueue` |
| **吞吐** | 每秒增删改查、文档级读写计数 | `mongostat`、`serverStatus.metrics.document`、`opcounters`（版本相关） |
| **内存/缓存** | 常驻内存、WiredTiger 缓存使用与驱逐 | `serverStatus.mem`、`serverStatus.wiredTiger` |
| **慢查询/错误** | 慢操作、断言计数、错误日志关键字 | `db.setProfilingLevel()`、`serverStatus.asserts`、诊断日志 |
| **复制/oplog** | 成员状态、复制延迟、oplog 时间窗、流控 | `rs.status()`、`rs.printSecondaryReplicationInfo()`、`flowControl.isLagged` |
| **分片集群** | config server 可用性、balancer 状态、chunk 倾斜 | `sh.status()`、`sh.getBalancerState()`、`sh.isBalancerRunning()` |
| **容量/备份** | 磁盘空间、oplog 窗口、最近成功备份时间 | 主机监控、`df`、备份系统上报 |
| **诊断数据** | 故障前后秒级指标快照 | FTDC（`diagnostic.data` 目录） |

> 📌 `serverStatus` 中的多数计数器为**自进程启动以来的累计值**，重启即清零；告警务必用差分/速率而非绝对值，并对实例重启做识别。字段名与结构**随版本、存储引擎、节点类型（mongod / mongos）而变化，以随版本官方手册为准**。

---

## 2. 📡 采集方案

### 2.1 官方采集路径

| 方式 | 适用 | 说明 |
| :--- | :--- | :--- |
| `mongostat` / `mongotop` | 现场排障、临时观测 | 实时统计操作类型/集合级读写；凭据优先放受权限保护的 `--config` 文件 |
| `serverStatus` / `dbStats` / `collStats` | 自定义采集与告警 | 命令返回快，官方说明一般不影响性能；`serverStatus` 默认排除 `repl` 部分内容 |
| `replSetGetStatus`（`rs.status()`） | 副本集必采 | 成员角色、健康、选举与复制时间 |
| MongoDB Cloud Manager / Ops Manager | 生产集中监控与告警 | 官方托管 / 企业版自管方案，含备份与自动化 |
| 社区 Exporter + Prometheus | 自建统一监控 | 非 MongoDB 官方组件，指标名随 Exporter 版本变化 |

```yaml
# Prometheus 抓取社区 mongodb_exporter 示例（非官方组件）
# 监控账号建议授予 clusterMonitor 等只读角色，口令由密钥管理注入
scrape_configs:
  - job_name: mongodb
    static_configs:
      - targets: ['mongo-exporter.example.com:9216']
```

```bash
# 现场快速观测（敏感值放 --config，避免出现在 ps 与 shell 历史）
mongostat --uri="mongodb://<mongo1-host>:27017/?replicaSet=rs0" --config /etc/mongodb/tools.conf 2
mongotop --uri="mongodb://<mongo1-host>:27017/?replicaSet=rs0" --config /etc/mongodb/tools.conf 2
```

| 采集项 | 建议频率 | 说明 |
| :--- | :--- | :--- |
| 进程存活 / `db.hello()` | 10~30s | 失败连续 3 次再触发严重告警，避免抖动 |
| `serverStatus`（连接/缓存/队列） | 30~60s | 累计值取速率 |
| `rs.status()` / 复制延迟 / oplog 窗口 | 15~30s | 主库与从库均需采集 |
| `sh.status()` / balancer 状态 | 60~120s | 仅分片集群，连 `mongos` |
| 慢查询日志 / 错误日志关键字 | 近实时 | 日志采集或 `getLog` 辅助 |
| 主机磁盘 / I/O / 内存 | 15~60s | 主机监控，覆盖 `dbPath` 与日志盘 |
| 备份最近成功时间 | 每次备份后 | 由备份系统上报告警平台 |

> ⚠️ 监控账号坚持最小权限：只读诊断角色（如 `clusterMonitor`，具体内置角色与权限**以随版本官方手册为准**），禁止给 `root`；口令走密钥注入，不落明文配置或命令行。

---

## 3. 🔌 连接、锁与流控

```js
// 在 mongosh 中查看连接与全局锁队列
const s = db.runCommand({ serverStatus: 1 })
({
  current: s.connections.current,
  available: s.connections.available,
  active: s.connections.active,
  rejected: s.connections.rejected,          // 6.3 起提供
  currentQueue: s.globalLock.currentQueue,
  activeClients: s.globalLock.activeClients,
  asserts: s.asserts
})

// 副本集流控是否生效（在主节点执行；官方排障页给出）
db.runCommand({ serverStatus: 1 }).flowControl.isLagged
```

| 指标 | 含义 | 告警关注 |
| :--- | :--- | :--- |
| `connections.current` / `available` | 当前/可用连接数 | 逼近上限是连接风暴前兆 |
| `connections.rejected` | 被拒绝连接数（6.3 起） | 由 0 转增即刻关注 |
| `globalLock.currentQueue.total` | 等待全局锁的请求数 | 持续非零且增长 = 排队拥堵 |
| `locks.<type>.acquireWaitCount` / `timeAcquiringMicros` | 按锁类型/模式的等待次数与耗时 | 定位 `Global` / `Database` / `Collection` 等争用点 |
| `asserts.user` / `asserts.regular` / `asserts.msg` | 进程启动以来断言计数 | 突增说明应用或内部错误，须查日志；`asserts.warning` 恒为 0 |
| `flowControl.isLagged` | 流控是否触发 | `true` 表示主节点已因复制滞后限制写入速率 |

> 📌 流控默认 `enabled`，目标是让 `majority committed` 滞后接近 `flowControlTargetLagSeconds` 时通过发放 ticket 限流主节点写入；**流控未生效不代表复制正常**（如从节点无响应时同样会积压），需同时看复制延迟。字段 `locks.DDLDatabase` / `locks.DDLCollection` 自 7.1 起出现，版本差异以官方手册为准。

---

## 4. 🧠 内存、缓存与游标

```js
const s = db.runCommand({ serverStatus: 1 })
({
  mem: s.mem,                         // bits / resident / virtual / supported
  wiredTiger: s.wiredTiger,           // 字段随版本与存储引擎变化
  cursorOpen: s.metrics.cursor.open,
  cursorTimedOut: s.metrics.cursor.timedOut,
  ttl: s.metrics.ttl                  // TTL 后台删除统计
})
```

| 观察点 | 判读 | 处理方向 |
| :--- | :--- | :--- |
| `mem.resident` | 进程常驻内存 | 与物理内存、cgroup 限额对比，识别 OOM 风险 |
| WiredTiger cache `used` / `dirty` / 驱逐 | 缓存压力与脏页积压 | 结合 `mongostat` 的 `dirty`/`used` 与磁盘 I/O 判断；见 ⑥ |
| `metrics.cursor.open.total` / `timedOut` | 打开游标数与超时游标 | 超时增长提示应用未及时消费或 `batchSize`/`maxTimeMS` 不合理 |
| `metrics.queryExecutor.collectionScans` | 全集合扫描累计 | 取速率，突增提示索引缺失或统计信息过期 |
| `metrics.ttl.deletedDocuments` | TTL 清理量 | 结合磁盘空间与 TTL 索引设计复核 |

> ⚠️ `serverStatus` 输出字段因版本、操作系统、存储引擎、节点类型而异；`wiredTiger.cache` 内具体字段名与单位**以随版本官方手册为准**，不要硬编码未经核实的告警表达式。

---

## 5. 🐢 慢查询、日志与 FTDC

### 5.1 数据库分析器（短时按需）

```js
// 查看当前配置
db.getProfilingStatus()

// 临时开启 level 1：记录超过 slowms 的操作（slowms 默认 100 ms，sampleRate 默认 1.0）
db.setProfilingLevel(1, { slowms: 100, sampleRate: 1.0 })
db.getSiblingDB("admin").system.profile.find().sort({ ts: -1 }).limit(10)

// 用 filter 限定范围（设了 filter 后 slowms 与 sampleRate 不作用于分析与慢日志）
db.setProfilingLevel(1, { filter: { op: "query", millis: { $gt: 2000 } } })

// 用完务必关闭；重启后不持久化，回到 0 或 operationProfiling.mode 配置值
db.setProfilingLevel(0)
```

| level | 行为 |
| :--- | :--- |
| `0` | 关闭分析器（默认）；`slowms` / `sampleRate` 仅影响诊断日志 |
| `1` | 记录超过 `slowms` 或匹配 `filter` 的操作 |
| `2` | 记录**所有**操作，忽略用户提供的 `slowms` 与 `filter`，开销最大 |

> ⚠️ 官方明确警告：分析器会降低性能并可能在日志中暴露未加密的查询数据；生产只短时按需开启并设 `filter` / `sampleRate`，用完即关。`mongos` 无法启用分析器（level 必须为 0），只能配置诊断日志。慢操作按 `workingMillis` 判定，等待锁与流控的时间**不计入**慢阈值（8.0 起 `workingMillis` 可作为 filter 参数，8.3 新增 `slowinprogms` / `slowOpInProgressThresholdMs`，以随版本手册为准）。

### 5.2 日志、轮转与脱敏

```bash
# 方式一：逐实例调用 logRotate（不是复制命令，须在每个副本集成员上执行）
mongosh "mongodb://<mongo1-host>:27017/admin?tls=true" -u <ops-user> --eval 'db.adminCommand({ logRotate: "server" })'

# 方式二：Linux 发送 SIGUSR1（替换 <pid> 为实际进程号）
kill -SIGUSR1 <pid>
```

- 默认 `--logRotate rename` 会把当前日志按 UTC 时间戳改名并新建同名文件；配合 Linux `logrotate` 时需设置 `systemLog.logRotate: reopen` 且必须带 `--logappend`。
- 企业版 / Atlas 支持 `redactClientLogData` 对日志事件中的客户端数据进行脱敏，牺牲部分诊断细节换取隐私保护。
- 从节点应用 oplog 超过慢阈值的消息记录在 `REPL` 组件（`applied op: ... took <num>ms`），**不受 `logLevel` 与分析器级别影响**，仅受 `slowOpSampleRate` 影响；分析器不捕获慢 oplog 应用。

### 5.3 FTDC 诊断数据（故障取证）

```bash
# mongod：dbPath 下的 diagnostic.data；mongos：日志路径同级的 <name>.diagnostic.data
ls -lh /var/lib/mongodb/diagnostic.data
```

- FTDC 默认开启，约每 1 秒采集一次 `serverStatus`、`replSetGetStatus`、`local.oplog.rs` 的 `collStats`、`connPoolStats` 等，以及主机 CPU/内存/磁盘/网络性能统计。
- 目录上限默认 500 MB（8.3 起从 250 MB 提升；分片集群此前为 500 MB），接近上限时覆盖旧数据；**故障发生时第一时间归档 `diagnostic.data`**，覆盖后不可恢复。
- FTDC **不含**查询样本、查询条件/结果、用户集合或索引数据、凭据与证书；但包含主机名、操作系统与启动参数，外发前需按合规要求评估。FTDC 线程失败是致命错误，会终止父进程；生产**不要禁用**。

---

## 6. 🔄 副本集与 oplog 监控

```js
// 成员状态与健康（推荐连主节点）
const st = rs.status()
st.members.map(m => ({ name: m.name, stateStr: m.stateStr, health: m.health, optimeDate: m.optimeDate }))
({
  set: st.set,
  myState: st.myState,
  votingMembersCount: st.votingMembersCount,
  writeMajorityCount: st.writeMajorityCount,
  writableVotingMembersCount: st.writableVotingMembersCount
})

// 复制滞后（官方排障首选）
rs.printSecondaryReplicationInfo()

// oplog 容量与时间窗
rs.printReplicationInfo()
db.getReplicationInfo()
```

| 监控项 | 判据/含义 | 告警关注 |
| :--- | :--- | :--- |
| `myState` / 成员角色 | 1 PRIMARY、2 SECONDARY 为常态 | 无 PRIMARY、Primary 频繁切换 |
| `health` | 1 正常、0 不可达 | 任一成员为 0 |
| `optimeDate` 差值 | 从节点落后主节点的秒数 | 持续超过业务基线（如 > 30s） |
| `writeMajorityCount` vs `votingMembersCount` | 可完成 `{ w: "majority" }` 写所需的确认数 | PSA 架构下 Secondary 故障会丢写可用性（见 ①） |
| oplog 时间窗 | `rs.printReplicationInfo()` 中首尾事件时间差 | 必须覆盖最长维护/故障时长；官方建议至少 24h，常见 72h 或一周 |
| `flowControl.isLagged` | 是否因 majority 滞后触发流控 | `true` 且写入 RT 上升 |

> 📌 **oplog 关键事实**（以随版本官方手册为准）：WiredTiger 默认 oplog 大小为可用磁盘空间的 5%，默认最小 990 MB、最大 50 GB；`local.oplog.rs` 是有上限集合，但可**超过配置上限增长以避免删除 majority commit point**；可使用 `replSetResizeOplog` 动态调整大小与 `minRetentionHours`，但该命令**不复制到其他成员**，须逐节点执行；缩小 oplog 会截断旧条目，可能导致从节点 STALE、Change Stream 失效。

---

## 7. 🧩 分片集群监控

```js
// 连任意 mongos
sh.status()               // 关注 currently-enabled / currently-running
sh.getBalancerState()     // balancer 是否启用（不等于正在迁移）
sh.isBalancerRunning()    // balancer 当前是否正在迁移

// 备份前确认 balancer 完全不活跃
!sh.getBalancerState() && !sh.isBalancerRunning()
```

| 组件 | 关注点 | 说明 |
| :--- | :--- | :--- |
| config server（CSRS） | 成员健康与 Primary 可用 | 不可访问时无法迁移 chunk/启动新 `mongos`，已运行的 `mongos` 仍可服务；官方要求重点监控 |
| `mongos` | 进程存活、连接与路由错误 | 多实例冗余，避免单点 |
| shard | 每个 shard 的副本集状态 | 与第 6 节副本集监控一致 |
| balancer | `currently-enabled` / `currently-running` | `sh.getBalancerState()` 只表示允许运行；`sh.isBalancerRunning()` 才表示正在迁移；7.0 起启停 balancer 同步启停 `AutoMerger` |
| chunk / range | 分布倾斜、`jumbo` 标记、默认 range size 128 MB | 分片键设计问题优先从源头治理（见 ①②） |

> ⚠️ 手册中**没有 `sh.setBalancerWindow` 命令**；平衡窗口需更新 `config.settings` 的 `activeWindow` 或 `activeWindowDOW`（二者同时设置时仅 `activeWindowDOW` 生效；自管集群按 config server Primary 本地时区解释，Atlas 按 UTC）。切勿长时间禁用 balancer，否则分片失衡会拖垮性能。

---

## 8. 💾 容量与备份告警

| 项 | 建议起点 | 说明 |
| :--- | :--- | :--- |
| `dbPath` 所在磁盘使用率 | > 80% 警告、> 90% 严重 | 同时监控日志盘与 oplog 增长趋势 |
| oplog 时间窗 | < 24h 警告 | 低于最长维护窗口则从节点易 STALE，需 `replSetResizeOplog` 扩容 |
| 最近成功备份时间 | > 24h 严重 | 备份任务失败与「有备份≠能恢复」的恢复演练分开考核 |
| 备份运行时长 vs oplog 窗口 | 逼近时警告 | `mongodump --oplog` 依赖 oplog 覆盖备份期间写入（见 ③） |
| FTDC 目录 | 接近上限 | 故障期间及时归档，勿依赖事后补采 |

---

## 9. 🚨 告警规则清单（可填入告警平台）

| # | 告警项 | 表达式要点 | 级别 | 处置入口 |
| :-- | :--- | :--- | :--- | :--- |
| 1 | 实例不可达 | 探测失败连续 3 次 | 严重 | 见 ⑤ |
| 2 | 无 Primary | `rs.status()` 无 `PRIMARY` 持续 > 10s | 严重 | 见 ⑤ 第 3 节 |
| 3 | 成员不健康 | 任一 `health=0` / `stateStr` 异常 | 严重 | 见 ⑤ |
| 4 | 复制延迟 | 从节点落后 > 基线持续 5min | 警告 | 见 ⑤ 第 4 节 |
| 5 | 流控触发 | `flowControl.isLagged=true` 持续 | 警告 | 见 ⑤ 第 4 节 |
| 6 | oplog 时间窗不足 | 窗口 < 24h 或持续收窄 | 警告 | 第 6 节 + `replSetResizeOplog` |
| 7 | 连接逼近上限 | `connections.current / available` 达阈值 | 警告 | 第 3 节 + ② 连接池 |
| 8 | 连接被拒 | `connections.rejected` 由 0 转增 | 严重 | 第 3 节 + ⑤ |
| 9 | 全局锁队列积压 | `globalLock.currentQueue.total` 持续 > 0 | 警告 | 第 3 节 + ⑤ 第 7 节 |
| 10 | 断言突增 | `asserts.user` / `regular` / `msg` 差分 > 0 | 警告 | 查诊断日志 + 应用日志 |
| 11 | 慢查询突增 | 慢日志条数或平均耗时环比翻倍 | 警告 | 第 5 节 + ⑥ |
| 12 | 磁盘使用 | `dbPath` > 80%；> 90% | 警告 / 严重 | 第 8 节 + ⑤ 第 6 节 |
| 13 | 备份缺失 | 最近成功备份 > 24h | 严重 | 见 ③，立即补备并验证 |
| 14 | config server 不可达 | CSRS 成员异常或 Primary 缺失 | 严重 | 第 7 节 + ⑤ 第 8 节 |
| 15 | Primary 频繁切换 | 单位时间内 `myState` 变更超阈值 | 警告 | 查网络/选举日志，见 ⑤ 第 3 节 |

> 📌 阈值均为**建议起点**，需按业务规模、写入速率与压测基线调整；具体指标字段、单位与默认值**以随版本官方手册为准**。

---

## 10. 🧰 dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 监控账号 | 可略宽以便调试 | 只读诊断角色 + 密钥注入，禁超户 |
| 采集链路 | 单机临时 `mongostat` 即可 | 集中采集 + 分级告警 + 值班轮转 |
| 数据库分析器 | 可长开 level 1~2 分析慢 SQL | 仅短时按需、带 filter，用完即关 |
| 日志脱敏 | 可选 | 涉及敏感业务数据时评估 `redactClientLogData`（企业版/Atlas） |
| 复制/oplog 告警 | 可选 | 必配（无 Primary / 延迟 / oplog 窗口 / 流控） |
| 备份与磁盘告警 | 可选 | 必配严重级，含恢复演练结果 |
| FTDC | 保持默认 | 保持默认，故障时立即归档 `diagnostic.data` |

---

## 11. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| `serverStatus` 无 `repl` 详细字段 | 默认排除部分 `repl` 内容 | `db.runCommand({ serverStatus: 1, repl: 1 })` |
| 告警值重启后归零 | `serverStatus` 统计在 `mongod` 重启时重置 | 用差分并识别重启事件，避免误报/漏报 |
| `sh.getBalancerState()` 为 true 就以为在迁移 | 该命令只检查是否允许运行 | 用 `sh.isBalancerRunning()` 判断是否正在迁移 |
| 分析器一开性能骤降 | level 2 记录全部操作或 `system.profile` 写入开销 | 改用 level 1 + `filter` + `sampleRate`，短时开启后关闭 |
| 慢阈值「不准」 | 等待锁与流控不计入 `workingMillis`；高 `logLevel` 下日志量暴增 | 区分 `workingMillis` 与实际 RT，结合 `$currentOp` 综合判断 |
| `mongostat` 命令行泄露凭据 | URI/口令出现在 `ps` 与 history | 使用 `--config` 权限保护文件或交互提示 |
| 故障后 FTDC 数据为空 | 目录上限覆盖或临时盘重建丢失 | 故障时先归档 `diagnostic.data`，尽量使用持久盘存放 |
| 告警风暴 | 阈值敏感、无持续时间与收敛 | 分级 + 持续时间 + 同实例去重收敛 |

---

## 12. 📋 上线检查清单与告警模板

- [ ] 监控账号为只读诊断角色，口令密钥注入、不落明文
- [ ] 实例存活、无 Primary、成员健康、复制延迟、oplog 窗口告警已配置
- [ ] 连接/拒绝连接、锁队列、断言、磁盘与备份缺失告警已配置
- [ ] 分片集群补充 config server 与 balancer 状态告警
- [ ] 阈值按业务基线设定并做分级/抑制/收敛
- [ ] 日志轮询与归档路径确认，`diagnostic.data` 纳入故障取证流程

```text
告警名称：<集群名>/<角色>/<告警项>
发生时间：<YYYY-MM-DD HH:MM:SS>  级别：<P1/P2/P3>
指标快照：<指标名>=<值>（基线 <值>），持续时间 <N> 分钟
影响范围：<业务系统> / <读写方向> / <受影响节点>
首查命令：rs.status() / rs.printSecondaryReplicationInfo() / serverStatus
处置记录：见 ⑤ 故障处理手册对应场景 + <工单号>
恢复验证：角色/延迟/日志/业务抽样均正常，时间 <...>
```

---

## 📚 参考来源与整理说明

- 官方文档：mongodb.com 的 *Monitoring a Self-Managed MongoDB Deployment / serverStatus / db.setProfilingLevel() / Rotate Log Files / Replica Set Oplog / replSetResizeOplog / Troubleshoot Replica Sets / Manage Sharded Cluster Balancer / Full Time Diagnostic Data Capture*（访问日期：2026-12-28）。
- 所有字段名、默认值、内置角色、版本边界（如 `connections.rejected` 6.3、`locks.DDL*` 7.1、`slowinprogms` 8.3、FTDC 上限 8.3 变更、7.0 balancer 与 AutoMerger）**以随版本官方手册为准**；社区 Exporter 指标名以对应 Exporter 版本文档为准。
- 文中主机、域名、账号、路径均为**占位符或文档示例**（`example.com`），不含真实公网 IP、邮箱、手机号、主机名或明文口令。
- 告警阈值为建议起点，需结合现场基线调整；本系列 ①~⑦ 已全部收官，相关条目均为站内链接。
