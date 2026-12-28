# ⑥ MongoDB 性能调优指南

> **本文是「MongoDB」运维系列的第 ⑥ 篇**，讲如何把慢查询定位、索引设计、WiredTiger 内存、连接并发与存储 OS 串成一条可复现的调优闭环。**MongoDB 调优的第一收益永远来自查询形状与索引（ESR），其次是内存与连接治理，而不是盲目调大 `cacheSizeGB`**。所有调整遵循「基线 → 单变量 → 复测 → 固化」闭环。依据 mongodb.com 官方文档（Explain Results / Indexing Strategies / ESR / Index Builds / Database Profiler / WiredTiger / Production Notes）。
>
> 参考：[Explain Results](https://www.mongodb.com/docs/manual/reference/explain-results/) · [Indexing Strategies](https://www.mongodb.com/docs/manual/applications/indexes/) · [The ESR Guideline](https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/) · [Index Builds on Populated Collections](https://www.mongodb.com/docs/manual/core/index-creation/) · [Database Profiler](https://www.mongodb.com/docs/manual/tutorial/manage-the-database-profiler/) · [WiredTiger Storage Engine](https://www.mongodb.com/docs/manual/core/wiredtiger/) · [Production Notes](https://www.mongodb.com/docs/manual/administration/production-notes/)
>
> 相关阅读：[① 集群部署与高可用选型](/mongodb-cluster) · [② 业务对接规范](/mongodb-business) · [③ 日常操作速查](/mongodb-daily-ops) · [④ 监控告警建设](/mongodb-alerting) · [⑤ 故障处理手册](/mongodb-troubleshooting) · [⑦ 巡检工作清单](/mongodb-inspection)

---

## 1. 🧭 调优优先级与闭环

```text
① 慢查询定位（profiler / 慢日志 / explain）              ← 先看证据，不猜参数
② 查询形状与索引（ESR / 覆盖查询 / 投影与分页）          ← 收益最大
③ 连接与并发治理（连接池 110%~115% / ulimit / keepalive）
④ WiredTiger 缓存与 OS 内存（默认通常最优，容器须显式设置）
⑤ 存储与内核（XFS / SSD RAID-10 / 调度器 / readahead）
⑥ 复制与分片（写关注、流控、oplog 窗口、分片键与均衡）
```

**闭环**：记录基线（吞吐、P95 延迟、`totalDocsExamined`、`wiredTiger.cache` 驱逐率、CPU、iowait）→ **一次只改一个变量** → 用同等负载复测 → 有收益则写入配置并留档 → 无收益则回滚。

> ⚠️ 不要同时改多个参数。MongoDB 各层耦合明显（索引增多 → 写放大与内存上升；缓存调大 → OS 文件系统缓存减少；连接池调大 → 并发争用与内存占用上升），多变量一起改后无法归因，也难以回滚。

---

## 2. 🔍 慢查询定位：从日志到 explain

### 2.1 分析器与慢日志（先拿证据）

```js
// 查看当前分析器状态（slowms 默认 100 ms，sampleRate 默认 1.0）
db.getProfilingStatus()

// 仅对慢操作开启 level 1，阈值与采样率按业务基线调整
db.setProfilingLevel( 1, { slowms: 50, sampleRate: 1.0 } )

// 查询 system.profile（capped collection，默认 1 MB）
db.system.profile.find( { millis: { $gt: 50 } }, { user: 0 } )
  .sort( { millis: -1 } ).limit( 20 ).pretty()
```

| 项目 | 官方要点 | 说明 |
| :--- | :--- | :--- |
| `level 0` | 关闭，默认 | 仅诊断日志仍按 `slowms` 记录慢操作 |
| `level 1` | 记录超 `slowms` 或匹配 `filter` 的操作 | 设了 `filter` 后 `slowms` 与 `sampleRate` 不再作用于分析器与日志 |
| `level 2` | 记录**所有**操作 | 忽略 `slowms` 与 `filter`，生产严禁长期开启 |
| `workingMillis` | 慢操作判定依据 | 是 MongoDB 实际工作耗时，**不含等锁与流控等待时间** |
| `slowms` / `sampleRate` | 实例级全局设置 | 同时影响 profiler 与诊断日志；应在「仍有用」的范围内取较高值 |
| `planCacheShapeHash` | MongoDB 8.0 起新增 | 与 `queryHash` 复制，用于按查询形状聚合；后续将移除 `queryHash` |
| `mongos` | 不支持 profiling | 分片集群须在各 `mongod` 上分别启用；`mongos` 仅可设 `slowms` 影响其日志 |

> ⚠️ 慢日志**不等于**全部延迟来源：等锁、流控（`flowControl`）、复制滞后与网络排队不会体现在 `workingMillis` 上，需结合 [④ 监控告警建设](/mongodb-alerting) 与 [⑤ 故障处理手册](/mongodb-troubleshooting) 的 `$currentOp` / `serverStatus` 一起看。Secondary 的慢 oplog 应用日志记录在 `REPL` 组件中，profiler 不捕获。

### 2.2 explain 三模式与核心判据

```js
// 只针对一条真实慢查询，按查询形状复现（在 Primary 或可读 Secondary 执行）
const plan = db.orders.find(
  { tenant_id: "<tenant-id>", status: "PAID" },
  { _id: 1, order_no: 1, created_at: 1 }
).sort( { created_at: -1 } ).limit( 50 )
 .explain( "executionStats" )

printjson( plan.queryPlanner.winningPlan )
printjson( plan.executionStats )
```

| 模式 | 作用 | 是否执行胜出计划 |
| :--- | :--- | :--- |
| `queryPlanner` | 只看优化器选了哪个计划与索引 | 否 |
| `executionStats` | 看胜出计划实际扫描量、耗时与阶段树 | 是 |
| `allPlansExecution` | 额外包含候选计划的部分执行数据 | 是 |

| 指标 / 阶段 | 理想情况 | 风险信号与处理 |
| :--- | :--- | :--- |
| `nReturned` | 与业务预期结果数一致 | 远小于 `totalDocsExamined` 说明过滤效率低 |
| `totalKeysExamined` | 接近 `nReturned` | 远大于 `nReturned` 说明索引边界宽、选择性差 |
| `totalDocsExamined` | 接近 `nReturned`，覆盖查询时更低 | 远大于 `nReturned` 表示回表读取大量无关文档 |
| `COLLSCAN` | 小集合或全量查询可接受 | 大集合高频查询出现，通常缺合适索引 |
| `IXSCAN` → `FETCH` | 需要返回完整文档时正常 | 若返回字段很少，可考虑覆盖索引消除 `FETCH` |
| `SORT` | 不出现（由索引满足排序） | 出现内存排序，检查 `usedDisk` / `spills` / `spilledBytes` |
| `executionTimeMillis` | 与稳态 RT 同量级 | explain 不含计划缓存与网络传输，**耗时不一定代表稳态真实耗时** |

> 📌 **explain 会忽略并阻止缓存查询计划**：它重新生成候选计划并选出胜出者且不写入计划缓存，所以 explain 下的耗时常与生产稳态不同。判断索引是否生效要看 `stage`、`totalKeysExamined`、`totalDocsExamined` 与 `SORT`，而不是只看 `executionTimeMillis`。聚合 explain 输出顶层 `stages` 数组，首项通常是 `$cursor`，且部分管道阶段（如 `$match`、`$sort`、`$limit`）会被下推到查询计划中。

---

## 3. 🧱 索引设计与 ESR

### 3.1 ESR 规则：等值 → 排序 → 范围

复合索引键顺序遵循官方 **ESR（Equality, Sort, Range）** 准则：

```js
// 查询：等值 tenant_id + 范围 amount + 按 created_at 排序
db.orders.find(
  { tenant_id: "<tenant-id>", amount: { $gte: 100 } }
).sort( { created_at: -1 } )

// 避免内存排序优先用 ESR：等值 → 排序 → 范围
db.orders.createIndex( { tenant_id: 1, created_at: -1, amount: 1 } )

// 若范围条件选择性极强，可用 ERS（等值 → 范围 → 排序），
// 用少量内存排序换取更少扫描文档
db.orders.createIndex( { tenant_id: 1, amount: 1, created_at: -1 } )
```

| 规则 | 要点 |
| :--- | :--- |
| **E（Equality）** | 等值字段必须排在最前，多个等值字段之间顺序相对自由；`$eq`、普通等值匹配属此类 |
| **S（Sort）** | 若要避免内存排序，把排序字段放在范围字段之前；索引排序方向须与查询 `sort()` 兼容 |
| **R（Range）** | `$gte`/`$lt`/`$ne`/`$nin`/`$regex` 都是范围操作符；`$in` 单独使用近似等值，与 `.sort()` 同用时元素 < 201 近似等值、≥ 201 近似范围（该阈值不保证跨版本不变） |
| **覆盖查询** | 查询条件与返回字段全部在索引中时，`IXSCAN` 不是 `FETCH` 的子节点，`totalDocsExamined` 显著降低 |
| **数量取舍** | 每个索引都会增加插入/更新/删除的维护成本；高频写集合要定期审查并删除长期未用索引 |

> ⚠️ 多数查询 MongoDB 只使用**一个**索引（`$or` 各分支可各用一个），所以「给每个条件字段各建单字段索引」通常不如一个按 ESR 设计的复合索引；建索引前先用接近生产分布的数据压测多种候选配置。

### 3.2 大集合在线建索引：避开锁与提交坑

```js
// 查看正在进行的索引构建（msg 含阶段与完成百分比）
db.currentOp( { "msg": /Index Build/ } )

// 指定提交法定人数需按版本核实；默认 votingMembers 要求所有数据承载投票成员完成
// db.collection.createIndex( { tenant_id: 1, created_at: -1 }, { commitQuorum: "majority" } )
```

| 项目 | 官方要点 |
| :--- | :--- |
| 锁行为 | 优化构建流程仅在**开始与结束**短暂持有集合排他锁，中间阶段让位于读写；`background` 选项已被忽略 |
| 提交法定人数 | 默认 `commitQuorum = "votingMembers"`；有数据承载投票成员不可达时，构建可能挂起直至其恢复，调整需评估风险 |
| 内存与并发 | 自托管 `maxIndexBuildMemoryUsageMegabytes` 默认每命令 200 MB，由同命令内索引均分；`maxNumActiveUserIndexBuilds` 默认 3，达到上限后阻塞新构建；超出内存用 `_tmp` 临时文件 |
| 唯一约束 | 构建结束时才检查冲突，期间可能写入重复值；创建前先查重并停写或控制写入 |
| 终止方式 | 使用 `dropIndexes` / `dropIndex()`；**不要在副本集或分片集群中用 `killOp` 终止在建索引** |
| 分片一致性 | 分片集合在每个含 chunk 的 shard 上必须有一致索引（含选项）；可在 config server primary 上通过 `serverStatus.shardedIndexConsistency` 检查 |
| 版本边界 | 7.1 起非重复键错误更快返回、支持 `indexBuildMinAvailableDiskSpaceMB`；8.0 起 `commitQuorum` 语义变更 |

> ⚠️ 不要同时执行 rolling index build 与 replicated index build（官方明确警告可能导致构建损坏与 crash loop），rolling 构建至少触发一次选举并降低集群韧性。高写入负载下的建索引应安排维护窗口，具体参数名与默认值**以随版本官方手册为准**。

---

## 4. 📄 文档模型与查询写法

```js
// 1) 只取必要字段（投影），减少 FETCH 与网络传输
db.orders.find( { tenant_id: "<tenant-id>" }, { order_no: 1, amount: 1, _id: 0 } )

// 2) 大偏移分页改用范围条件 + 索引（keyset 思路），避免大 skip 扫过并丢弃文档
db.orders.find( { tenant_id: "<tenant-id>", created_at: { $lt: "<last-seen-ts>" } } )
  .sort( { created_at: -1 } ).limit( 50 )

// 3) 聚合管道把 $match / $sort 尽量前置，让查询层用索引
db.orders.aggregate( [
  { $match: { tenant_id: "<tenant-id>", status: "PAID" } },
  { $sort: { created_at: -1 } },
  { $limit: 50 },
  { $project: { order_no: 1, amount: 1, _id: 0 } }
] )
```

| 反模式 | 代价 | 替代做法 |
| :--- | :--- | :--- |
| 大集合 `skip(N)` 深分页 | 先扫描再丢弃前 N 条，越深越慢 | 用上次结果的时间戳或 `_id` 做范围条件 + 索引 |
| `find()` 不带投影 | 回表读取完整大文档并传输 | 显式投影，配合覆盖索引 |
| 对索引字段做 `$where` / 函数变换 | 索引失效 | 预计算规范化字段并建立索引 |
| 前导通配符 `$regex: /abc/` | 无法使用普通 B-tree 索引边界 | 前缀匹配 `/^abc/`；全文检索用文本索引或搜索引擎 |
| 单条文档接近 16 MiB BSON 上限 | 写入失败、缓存与网络抖动 | 拆分文档或改用 GridFS / 外部对象存储（上限**以随版本官方手册为准**） |
| 字段类型混用（字符串与日期/数字混存） | 比较语义与索引选择性异常 | 写入时统一类型，规范 schema 校验 |

> 📌 大批量写入可用 `ordered: false` 提升吞吐并容忍单条重复键错误，但错误处理与幂等补偿必须由应用承担；批量大小与写入关注（`w: majority` 会增加确认等待）需结合业务 RPO 一起压测。

---

## 5. 🧠 WiredTiger 缓存与 OS 内存

```yaml
# mongod.conf —— 仅示例，容器与多实例环境必须显式设置缓存上限
storage:
  wiredTiger:
    engineConfig:
      # cacheSizeGB / cacheSizePct 二选一，取值以随版本官方手册为准
      cacheSizeGB: 8
```

| 项目 | 官方要点 | 调优建议 |
| :--- | :--- | :--- |
| 默认内部缓存 | `max(50% × (RAM − 1GB), 0.256GB)`，范围 0.256~10000 GB | **官方明确建议不要高于默认值**：剩余内存交给 OS 文件系统缓存（磁盘格式含压缩收益） |
| `cacheSizePct` | 可用作垂直扩容时的百分比配置，最高 80% 可用内存 | 与 `cacheSizeGB` 互斥；计算值仍须落在允许区间 |
| 容器 / 多实例 | 默认按「单机单实例」假设计算 | 必须按容器内存限制设置 `cacheSizeGB` 或 `cacheSizePct`，可用 `hostInfo.system.memLimitMB` 查看 WiredTiger 认定的上限 |
| 内部缓存内容 | 集合数据在内部缓存中**未压缩**；索引使用不同的内部表示并支持前缀压缩 | 内存紧张时优先审视文档体积、索引数量与工作集大小，而非一味加内存 |
| 观测入口 | `serverStatus.wiredTiger.cache` 中的当前占用、脏页与淘汰（eviction）统计 | 持续高淘汰、脏页逼近上限时先查工作集与写入模式，再考虑扩容或降载 |
| Swap | 尽量避免 swap；但无 swap 时内存耗尽可能触发 OOM Killer | 专用机可设 `vm.swappiness=0` 或 `1`；与其他软件同机建议 `1`，RHEL cgroup v2 还需核对 `vm.force_cgroup_v2_swappiness` |
| THP | 8.0 及以后官方建议**开启** THP；7.0 及以前建议**关闭** THP | 版本分界线必须核对，切勿把旧版经验照搬到 8.0+ |
| NUMA | BIOS 禁用或内存交错；Linux 禁用 zone reclaim 并用 `numactl --interleave=all` 启动 | 避免周期性性能下降与系统态 CPU 飙高 |

> ⚠️ `cacheSizeGB` 调大并不会让 MongoDB 独占全部内存，OS 需要文件系统缓存承载压缩后的数据文件；把缓存设到接近物理内存反而会挤掉文件系统缓存并诱发 swap。

---

## 6. 🔌 连接、并发与网络治理

```bash
# Linux 侧核对关键内核与资源参数（示例命令，取值以随版本官方手册为准）
ulimit -n                              # 低于 64000 会触发 MongoDB 启动警告
sysctl net.ipv4.tcp_keepalive_time     # 建议 120；需重启 mongod/mongos 生效
sysctl net.ipv4.tcp_retries2           # 长停顿后出现 socket 超时可考虑 5 或更低
```

```js
// mongosh 侧查看连接水位与活跃操作数
db.serverStatus().connections
// db.serverStatus().wiredTiger.concurrentTransactions
```

| 层面 | 官方建议 / 要点 |
| :--- | :--- |
| 驱动连接池 | 起点取「典型当前数据库请求数的 **110%~115%**」，再按压测微调；过大只会放大争用 |
| 服务端上限 | `net.maxIncomingConnections` 限制 `mongod` / `mongos` 接受的最大并发连接，需留足运维与监控通道 |
| 并发与 CPU | WiredTiger 为多线程，并发活跃操作数增至 CPU 核数附近吞吐通常上升，超过某阈值后可能下降；用 `mongostat` 的 `ar\|aw` 列观察并实测拐点 |
| 文件句柄 | 打开数低于 `64000` 会产生启动警告；同一用户运行多实例时按实例数倍增；`ulimit` 过低会导致连接失败 |
| TCP keepalive | 大于云负载均衡器 TCP idle timeout 时连接会被静默丢弃；建议 `tcp_keepalive_time = 120`，MongoDB 会把大于 300 秒的值覆盖为 300 秒 |
| 负载均衡 | 如需 L4 负载，启用会话保持/客户端亲和；**不要**把负载均衡放在副本集成员或分片组件之间 |

---

## 7. 💾 存储与压缩

| 项目 | 官方建议 | 理由 |
| :--- | :--- | :--- |
| 文件系统 | 优先 **XFS**（WiredTiger 强烈推荐），其次 EXT4 | 避免 EXT4 与 WiredTiger 组合的性能问题；须支持目录 `fsync()` |
| 磁盘与 RAID | SSD + **RAID-10**，避免 RAID-5 / RAID-6 | 随机 I/O 与重建窗口；提升 I/O 时 SSD 或加内存通常比更贵机械盘有效 |
| 调度器 | NVMe/SSD 与云盘/虚拟机用 `none`；同 VM 多负载可用 `kyber`（内核 ≥ 4.12）；物理机械盘用 `mq-deadline` | 减少不必要的 I/O 排队 |
| `readahead` | WiredTiger 建议 **8~32**（除非压测证明更高值稳定可复现地更优） | 过大预读浪费 I/O |
| `noatime` | 数据卷挂载启用 `noatime` | 减少元数据写 |
| 压缩 | 集合默认 Snappy 块压缩（时间序列集合默认 zstd），索引默认前缀压缩；可选 zlib / zstd | 压缩省磁盘与文件系统缓存空间，代价是额外 CPU；按业务 CPU/IO 瓶颈取舍 |
| Journal | 所有实例启用 journaling；写密集可将 journal 放低延迟独立盘 | 若使用快照式备份，journal 须与数据文件同卷以保证一致性 |
| 杀毒 / EDR | 排除 `dbPath` 与日志路径 | 避免无收益的 I/O 开销与误隔离导致数据损坏 |

> ⚠️ 把 journal、索引、数据拆到不同卷可改善特定负载，但会破坏「单卷一致性快照」的前提，必须与备份方案联动设计（见 ⑦）。

---

## 8. 🧩 复制与分片层面的调优

| 场景 | 关注点 | 建议 |
| :--- | :--- | :--- |
| 写关注 | `w: majority` 带来持久化与故障切换安全，但增加确认等待 | 与 RPO 绑定评估；核心业务生产建议 `w: majority`，不要为降延迟盲目退到 `w: 1` |
| 复制延迟与流控 | 从节点落后触发流控会拖慢 Primary 写入 | 保证成员硬件对等、oplog 窗口充足、网络双向畅通，详见 ⑤ |
| oplog 窗口 | 官方建议覆盖常规维护/停机窗口与从备份恢复成员所需时间 | 用 `rs.printReplicationInfo()` 观察窗口，必要时 `replSetResizeOplog` 逐节点调整 |
| 读扩展 | 读偏好可分流只读流量到 Secondary | 读事务必须走 primary；不保证读到刚写入的最新值，也不替代因果一致会话 |
| 分片键 | 决定数据分布与查询目标性 | 优先高基数、写入分散、能覆盖常用查询条件；避免单调键造成热点，选型前用真实分布压测 |
| 均衡器 | 7.0 起 balancer 与 AutoMerger 联动 | 备份期间须确保 balancer 不活跃；不存在 `sh.setBalancerWindow` 命令，配置**以随版本官方手册为准** |

---

## 9. 🧪 dev / prod 差异建议

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 分析器 | 可临时 `level 1` + 较低 `slowms` 抓取全量慢语句 | 仅 `level 1` + 合理 `slowms` 与采样，严禁 `level 2` 长开 |
| 索引 | 按真实查询形状预演与压测 | 维护窗口内建索引，先查重、核对 `commitQuorum` 与磁盘余量 |
| 缓存 | 单机可沿用默认公式 | 容器/多实例必须显式 `cacheSizeGB` 或 `cacheSizePct` |
| 写关注 | `w: 1` 可接受 | 核心数据 `w: majority`，并监控 oplog 窗口与流控 |
| 变更流程 | 直接改配置验证 | 一次只改一个变量，灰度 + 复测 + 回滚预案 + 留档 |

---

## 10. 🧾 调优记录模板与常见坑

```text
调优单号：<...>   集群/实例：<...>   日期：<YYYY-MM-DD>
目标症状：<P95 延迟 / 吞吐 / 缓存淘汰 / 磁盘 IO>
基线快照：<slowms 命中 Top3 / explain 的 nReturned·totalKeysExamined·totalDocsExamined / cache 指标>
单一变量：<只改哪一项，改前值 → 改后值>
复测条件：<数据量、并发、读写比、窗口时长>
复测结果：<指标前后对比，是否达目标>
结论与动作：[ ] 固化到配置与代码  [ ] 回滚  [ ] 继续观察
风险与回滚步骤：<...>
```

| 常见坑 | 说明 |
| :--- | :--- |
| 只看 `executionTimeMillis` | explain 不计计划缓存与网络传输，耗时不代表稳态；看扫描量与 stage 更可靠 |
| 把 `slowms` 当全部延迟 | `workingMillis` 不含等锁、流控等待；需配合 `$currentOp` 与 `serverStatus` |
| 单字段索引堆砌 | 多数查询只用一个索引，按 ESR 建复合索引通常收益更大 |
| 盲目加大 WiredTiger 缓存 | 官方建议不高于默认；挤掉文件系统缓存反而变差 |
| 复制集里用 `killOp` 停建索引 | 官方明确禁止，应使用 `dropIndexes` |
| 照搬旧版 THP / 索引参数 | 8.0 起 THP 建议开启；`background` 选项已忽略；各参数默认值以随版本官方手册为准 |

---

## 📚 参考来源与整理说明

- 官方文档：mongodb.com 的 *Explain Results / Indexes / Indexing Strategies / The ESR (Equality, Sort, Range) Guideline / Index Builds on Populated Collections / Database Profiler / WiredTiger Storage Engine / Production Notes / Operations Checklist for Self-Managed Deployments*（访问日期：2026-12-28）。
- 所有字段名、默认值、阈值、版本边界（如 `planCacheShapeHash` 8.0、`commitQuorum` 8.0 语义、`slowinprogms` 8.3、7.1 索引构建改进、8.0 起 THP 建议、5.0 起 AVX 与微架构要求）**以随版本官方手册为准**；社区经验值仅作压测起点，不作硬指标。
- 文中主机、域名、租户、账号、路径均为**占位符或文档示例**（`example.com`），不含真实公网 IP、邮箱、手机号、主机名或明文口令。
- 本系列 ①~⑦ 已全部收官，相关条目均为站内链接。
