# ⑦ MongoDB 巡检工作清单

> **本文是「MongoDB」运维系列的第 ⑦ 篇**，把故障前置为预防：日/周/月三级清单 + 只读巡检脚本 + **备份可恢复性演练** + oplog 窗口与流控 + 索引与配置漂移 + 健康基线与报告模板。重点盯告警覆盖不到的慢变量：备份是否真能恢复、oplog 窗口是否还够一次重同步、索引是否悄悄漂移、系统参数是否随版本过时。配套 [④ 监控告警建设](/mongodb-alerting)、[⑤ 故障处理手册](/mongodb-troubleshooting)、[⑥ 性能调优指南](/mongodb-tuning)。
>
> 参考：[Operations Checklist for Self-Managed Deployments](https://www.mongodb.com/docs/manual/administration/production-checklist-operations/) · [Backup Methods for a Self-Managed Deployment](https://www.mongodb.com/docs/manual/core/backups/) · [Back Up and Restore with MongoDB Tools](https://www.mongodb.com/docs/manual/tutorial/backup-and-restore-tools/) · [Replica Set Oplog](https://www.mongodb.com/docs/manual/core/replica-set-oplog/) · [Manage Sharded Cluster Balancer](https://www.mongodb.com/docs/manual/tutorial/manage-sharded-cluster-balancer/) · [Production Notes](https://www.mongodb.com/docs/manual/administration/production-notes/)
>
> 相关阅读：[① 集群部署与高可用选型](/mongodb-cluster) · [② 业务对接规范](/mongodb-business) · [③ 日常操作速查](/mongodb-daily-ops) · [④ 监控告警建设](/mongodb-alerting) · [⑤ 故障处理手册](/mongodb-troubleshooting) · [⑥ 性能调优指南](/mongodb-tuning)

---

## 1. 🗓️ 三级巡检设计

| 频次 | 目标 | 形式 | 耗时 |
| :--- | :--- | :--- | :--- |
| **日检** | 抓「今天可能出事」的信号 | 只读脚本 + 告警复核 | < 10 min |
| **周检** | 抓趋势（容量、慢查询 Top、索引、oplog 窗口、配置漂移） | 看板 + 人工判读 | 20~30 min |
| **月检** | 抓结构性风险（恢复演练、切换演练、权限/版本审计、OS 基线） | 评审 + 演练 | 半天 |

> 📌 **巡检与告警的分工**：告警负责「实时打断」，巡检负责「慢变量与演练」。能做成告警的（无 Primary、成员失联、复制滞后、连接打满）交给 ④，巡检专注告警难以覆盖的**备份有效性、oplog 窗口余量、索引与配置漂移、内核参数与版本基线**。

---

## 2. ☀️ 日检清单

| # | 检查项 | 命令 / 指标 | 合格判据（起点，按基线调整） |
| :--- | :--- | :--- | :--- |
| 1 | 实例存活 | `db.adminCommand({ ping: 1 })` | 全部节点正常返回 |
| 2 | 副本集角色 | `rs.status()` / `db.hello()` | 有且仅有一个 `PRIMARY`，成员数符合预期 |
| 3 | 复制延迟 | `rs.printSecondaryReplicationInfo()` | 在业务 SLA 内，无持续扩大 |
| 4 | 流控状态 | `serverStatus.flowControl.isLagged` | 无长期 `true` |
| 5 | oplog 窗口 | `rs.printReplicationInfo()` | 覆盖维护窗口与备份恢复时长（官方建议至少 24h 起点） |
| 6 | 连接水位 | `serverStatus.connections.current / available` | 低于上限 80%，无持续 `connections.rejected` 增长 |
| 7 | 缓存与淘汰 | `serverStatus.wiredTiger.cache` | 无持续高淘汰、无 swap |
| 8 | 磁盘与 journal | `df -h <dbPath>` / `iostat -xmt 1` | 数据盘 < 85%，无持续 100% `%util` |
| 9 | 慢操作 | `system.profile` / 诊断日志 | 无新出现的 `COLLSCAN` 或 `SORT` 落盘 |
| 10 | **备份** | 距上次成功备份时长、备份任务退出码 | 符合备份策略（如 < 25h） |
| 11 | 分片状态（如有） | `sh.status()` / `sh.isBalancerRunning()` | 无孤儿 chunk 告警、无异常迁移失败 |
| 12 | 未处理告警 | 值班系统 | P1/P2 无遗留 |

### 可落地巡检脚本（只读）

```bash
#!/usr/bin/env bash
# mongo_daily_check.sh —— 只读巡检，不执行任何写操作
# 凭据走受权限保护的 --config 或环境变量注入，口令不进脚本
set -euo pipefail
MONGO_URI="${MONGO_URI:-mongodb://<ops-user>:<password>@<mongo-host>:27017/admin?replicaSet=<rs-name>}"
OUT="/var/log/mongo-inspection/daily-$(date +%F).log"
mkdir -p "$(dirname "$OUT")"
exec > >(tee -a "$OUT") 2>&1

echo "=== MongoDB 日检 $(date '+%F %T') ==="
echo "--- 1. 版本与节点角色 ---"
mongosh "$MONGO_URI" --quiet --eval '
  printjson(db.adminCommand({ buildInfo: 1 }).version);
  printjson(db.hello().isWritablePrimary);
  printjson(db.adminCommand({ replSetGetStatus: 1 }).members.map(
    m => ({ name: m.name, stateStr: m.stateStr, health: m.health, optimeDate: m.optimeDate })
  ));
'

echo "--- 2. 复制滞后与 oplog 窗口 ---"
mongosh "$MONGO_URI" --quiet --eval '
  rs.printSecondaryReplicationInfo();
  rs.printReplicationInfo();
'

echo "--- 3. 连接、缓存、流控与锁 ---"
mongosh "$MONGO_URI" --quiet --eval '
  const s = db.serverStatus();
  printjson({
    connections: s.connections,
    flowControl: s.flowControl,
    asserts: s.asserts,
    cache: s.wiredTiger.cache
  });
'

echo "--- 4. 磁盘与 I/O ---"
df -h <dbPath>
iostat -xmt 1 2
```

> ⚠️ 脚本仅做只读采集；**严禁**在巡检脚本中放入 `rs.reconfig`、`rs.stepDown`、`replSetResizeOplog`、`db.setProfilingLevel` 或任何 `drop*` / `remove` 变更命令。 mongosh 连接串中的 `<password>` 为占位符，生产应通过受权限保护的配置文件或密钥注入，且配置文件权限设为 `600`。

---

## 3. 📅 周检清单

| # | 检查项 | 方法 | 判据 / 动作 |
| :--- | :--- | :--- | :--- |
| 1 | 慢查询 Top N | 按 `planCacheShapeHash` 聚合 `system.profile` 或诊断日志 | 对照上周新增慢形状，逐一 `explain("executionStats")` |
| 2 | 索引有效性 | `db.<coll>.getIndexes()` 与 `explain` 对照 | 清理长期未用索引，消除新出现的 `COLLSCAN` / `SORT` 落盘 |
| 3 | 容量趋势 | 数据目录、日志、`diagnostic.data` 周增长 | 预测 > 30 天余量；提前扩容 |
| 4 | oplog 窗口趋势 | 每周记录 `rs.printReplicationInfo()` 窗口小时数 | 窗口缩短到低于备份恢复时长时评估 `replSetResizeOplog`（逐节点执行） |
| 5 | 备份完整性与时效 | 备份文件大小、校验和、保留份数、异地副本 | 无失败、无过期、异地可读 |
| 6 | 配置漂移 | 对比 `mongod.conf` 与基线版本 | `net.bindIp`、`security.authorization`、`storage.wiredTiger.engineConfig.cacheSize*`、`operationProfiling` 无未审批改动 |
| 7 | 连接/内存趋势 | 监控看板 P95 连接数、常驻内存、swap | 无持续爬升；连接池按 ⑥ 校准 |
| 8 | 分片均衡（如有） | `sh.status()`、`sh.isBalancerRunning()`、chunk 分布 | 无长期不均衡、无反复失败的迁移 |

```js
// 周检：按查询形状聚合慢操作（在开启 level 1 的库上执行）
db.system.profile.aggregate( [
  { $match: { millis: { $gte: 50 } } },
  { $group: {
      _id: { ns: "$ns", shape: "$planCacheShapeHash", op: "$op" },
      avgMillis: { $avg: "$millis" },
      maxMillis: { $max: "$millis" },
      count: { $sum: 1 }
  } },
  { $sort: { maxMillis: -1 } },
  { $limit: 20 }
] )
```

---

## 4. 🗓️ 月检清单

| # | 检查项 | 方法 | 判据 |
| :--- | :--- | :--- | :--- |
| 1 | **备份恢复演练** | 在隔离环境用最近备份做完整恢复并抽样校验 | 记录恢复耗时与数据一致性（见第 5 节） |
| 2 | 主备切换演练 | 维护窗口内按 ⑤ 的 SOP 执行 `rs.stepDown()` | 应用重连成功、无写入丢失、选举与追平正常 |
| 3 | 权限与账号审计 | `db.getUsers()`、`db.getRoles()`、证书有效期 | 无共享账号、无过期证书、最小权限保持 |
| 4 | 版本与补丁 | 核对当前版本、官方支持状态与已知公告 | 在支持期内，升级有回滚方案 |
| 5 | OS 内核基线 | `sysctl`、`ulimit -n`、调度器、readahead、THP、NUMA | 与官方 Operations Checklist 一致（注意 8.0+ 与 7.0− 的 THP 建议相反） |
| 6 | 时间同步 | `chronyc tracking` / `timedatectl` | 所有成员时钟同步，无显著漂移 |
| 7 | 杀毒 / EDR 排除 | 核对扫描排除列表 | `dbPath` 与日志路径已排除 |
| 8 | 归档与清理 | 日志轮询、`diagnostic.data` 归档、`system.profile` 容量 | 无撑爆磁盘，故障取证数据可回溯 |

---

## 5. 🧪 备份可恢复性演练

> ⚠️ **「有备份」不等于「能恢复」**：官方 Operations Checklist 明确要求定期测试备份与恢复流程，掌握恢复时间估计并验证其可用性。分片集群的快照一致性尤其需要额外步骤，演练必须覆盖真实拓扑。

### 5.1 备份方法选型对照（自管理部署）

| 方法 | RPO / RTO | 时间点恢复 | 分片集群一致性 | 适用 |
| :--- | :--- | :--- | :--- | :--- |
| Cloud Manager / Ops Manager | 低 / 低 | 支持（持续 oplog + 快照） | 保证 | 企业版、大规模生产，需 Enterprise 授权 |
| 文件系统快照（LVM / EBS 等） | 高 / 低 | 不支持 | 需停 balancer 并近似同时对各 shard 与 config server 快照 | 大容量卷、可接受较高 RPO |
| `mongodump` / `mongorestore` | 高 / 高 | 配合 `--oplog` + `--oplogReplay` 做有限时间点恢复 | 需额外协调，不保证天然一致 | 小部署或单库逻辑备份 |
| `cp` / `rsync` 底层文件 | 高 / 高 | 不支持 | 需先停所有写入 | 仅停写维护窗口，非在线备份 |

### 5.2 恢复演练要点

```bash
# 逻辑备份示例（副本集单节点；分片集群须按官方专门流程协调）
mongodump --uri="<mongo-uri>" --oplog --out=/backup/<cluster-name>/<date>

# 隔离环境恢复示例（--oplogReplay 需相应权限；目标实例为空且配置匹配）
mongorestore --uri="<restore-uri>" --oplogReplay /backup/<cluster-name>/<date>
```

| 检查项 | 要点 |
| :--- | :--- |
| 快照前置条件 | 必须启用 journaling 且 journal 与数据文件在**同一逻辑卷**；运行中快照才可能一致 |
| 分片快照 | 须**停止 balancer**，并近似同时捕获每个 shard 与 config server 的快照 |
| `mongodump` 定位 | 官方推荐用于**小规模**部署；大数据量恢复 RTO 高，应结合快照或 Ops Manager |
| 加密存储引擎 | 使用 `AES256-GCM` 的冷备快照恢复需 `--eseDatabaseKeyRollover` 避免 IV 复用，详见官方备份文档 |
| 演练验收 | 记录备份耗时、恢复耗时、业务抽样校验结果、差异清单，形成签字报告 |

> ⚠️ 每次演练都在**隔离环境**进行，绝不直接对生产库执行 `mongorestore`；演练账号使用只读备份角色或受控恢复角色，凭据不落脚本明文。

---

## 6. 🧯 健康基线与红线表

| 指标 | 观察基线（起点） | 红线 / 升级动作 |
| :--- | :--- | :--- |
| 副本集 PRIMARY | 恒为 1 | 0 或 2+ → 按 ⑤「无 Primary / 脑裂」立即处置 |
| 复制滞后 | 业务 SLA 内 | 持续扩大或触发 `flowControl.isLagged=true` → 查磁盘/网络/长操作 |
| oplog 窗口 | 覆盖维护与备份恢复时长（≥ 24h 起点） | 窗口 < 恢复耗时 → 窗口内逐节点 `replSetResizeOplog` |
| 连接水位 | < 80% `net.maxIncomingConnections` | 出现 `connections.rejected` 增长 → 查连接池与慢查询堆积 |
| 磁盘占用 | < 85% | ≥ 90% 或写失败 → 扩容/清理，禁止手工删 `dbPath` 内文件 |
| swap | 0 | 持续 swap → 核对 `cacheSizeGB`/`cacheSizePct` 与 OS 内存 |
| 慢操作 | 无新增 `COLLSCAN` / `SORT` 落盘 | 新慢形状 P95 超基线 3 倍 → 按 ⑥ 做 `explain` 与索引评审 |
| 备份 | 按策略成功、最近演练通过 | 超过策略间隔或演练失败 → 升级 P1 并暂停非必要变更 |

---

## 7. 📝 巡检报告模板与 dev / prod 差异

```text
巡检周期：<YYYY-MM-DD ~ YYYY-MM-DD>   集群/环境：<...>   执行人：<...>
一、总体结论：[ ] 健康  [ ] 有风险  [ ] 需立即处置
二、日检：<PRIMARY 状态 / 复制滞后 / oplog 窗口 / 连接 / 缓存 / 磁盘 / 备份时效>
三、周检：<慢查询 Top3 / 索引变更 / 容量预测 / 配置漂移项>
四、月检：<恢复演练结果 / 切换演练 / 权限与证书 / OS 基线 / 时间同步>
五、风险与整改：<问题> → <影响> → <负责人> → <截止日期> → <工单号>
六、附件：<巡检日志路径 / 看板截图 / 演练报告>
```

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 巡检频率 | 日检按需、周检可简化 | 日检必做、周/月检留痕归档 |
| 脚本权限 | 可复用管理账号 | 独立只读诊断角色，凭据注入、不落明文 |
| 演练 | 可直接在测试环境恢复验证 | 仅在隔离环境演练，禁止对生产执行恢复与 `rs.reconfig` |
| 阈值 | 可放宽以观察趋势 | 结合业务 SLA 设定红线并接入 ④ 告警 |

### 常见坑

| 坑 | 说明 |
| :--- | :--- |
| 把备份任务成功当备份可用 | 必须定期做恢复演练，并验证内容而非只看退出码 |
| 忽略 oplog 窗口与备份恢复时长的关系 | 窗口不足以覆盖从备份恢复的时间会导致成员 STALE，需要全量重同步（见 ⑤） |
| 快照前忘停 balancer | 分片集群快照可能不一致，官方要求停 balancer 并各 shard 近似同时快照 |
| 巡检脚本夹带变更命令 | 只读脚本中禁放 `rs.reconfig` / `stepDown` / `drop*` / `resizeOplog` |
| 照搬旧版 THP / 缓存建议 | 8.0+ 与 7.0− 的 THP 建议相反；缓存默认通常最优、容器须显式设置，详见 ⑥ |
| `diagnostic.data` 丢失 | FTDC 达上限后会覆盖旧数据，故障发生时应第一时间归档 |

---

## 📚 参考来源与整理说明

- 官方文档：mongodb.com 的 *Operations Checklist for Self-Managed Deployments / Backup Methods for a Self-Managed Deployment / Back Up and Restore with MongoDB Tools / Replica Set Oplog / replSetResizeOplog / Manage Sharded Cluster Balancer / Production Notes / Rotate Log Files / Full Time Diagnostic Data Capture*（访问日期：2026-12-28）。
- 所有字段名、默认值、内置角色、限制与版本边界（如 WiredTiger 默认 oplog 5% 可用磁盘、990 MB~50 GB 范围、8.0+ 与 7.0− THP 建议差异、7.0 balancer 与 AutoMerger、FTDC 上限变更、`connections.rejected` 6.3、`slowinprogms` 8.3）**以随版本官方手册为准**；表中巡检阈值为建议起点，需结合现场基线与业务 SLA 调整。
- 文中主机、域名、账号、路径、备份名均为**占位符或文档示例**（`example.com`），不含真实公网 IP、邮箱、手机号、主机名或明文口令。
- 至此 MongoDB ①~⑦ 生命周期系列全部收官；后续深化方向以 `topic-progress.md` 为准。
