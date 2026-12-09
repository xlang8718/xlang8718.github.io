# ④ GaussDB 监控告警建设

> **本文是「GaussDB」运维系列的第 ④ 篇」。GaussDB 的监控要覆盖**集群组件、会话与等待、SQL 与执行计划、OS 与磁盘、备份与 WDR 基线**五层；官方 `gs_check` 已经给出一批可直接转成告警规则的检查项与阈值，比自己拍脑袋定阈值可靠得多。依据华为云 GaussDB 参考/工具文档与 openGauss 官方 `gs_check` 文档。
>
> 参考：[GaussDB / HCS gs_check 检查项](https://doc.hcs.huawei.com/en-us/rf-cent/gaussdb/gaussdb-38-0911.html) · [openGauss gs_check](https://docs.opengauss.org/zh/docs/7.0.0-RC3/tool_and_commandreference/gs_check.html) · [GaussDB 分布式 WDR](https://support.huaweicloud.com/intl/ar-mena/distributed-ref-v10-gaussdb/gaussdb-08-1719.html)
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [② 业务对接规范](/gaussdb-business) · [③ 日常操作速查](/gaussdb-daily-ops) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑥ 性能调优指南](/gaussdb-tuning) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🧭 五层监控模型

| 层 | 观测对象 | 关键指标 | 采集方式 |
| :--- | :--- | :--- | :--- |
| L1 主机/OS | 服务器资源 | CPU、内存、磁盘、网络丢包、端口 | 主机代理 / `gs_check` OS 项 |
| L2 集群组件 | CN / DN / GTM / CM | 实例状态、主备角色、切换事件 | `gs_om -t status` / 云监控 |
| L3 会话与等待 | 连接、锁、等待事件 | 活跃会话、等待事件、锁等待 | `PG_STAT_ACTIVITY` / `PG_THREAD_WAIT_STATUS` |
| L4 SQL/负载 | 慢 SQL、执行计划、WDR | 慢 SQL 数、Top SQL、Streaming 计划占比 | 慢 SQL 日志 / WDR |
| L5 运维保障 | 备份、磁盘、一致性 | 备份成功时间、目录使用率、节点 sha256 | `gs_check` / 备份系统 |

> 📌 官方 WDR 报告本身就是一份「时间段负载清单」：Database Stat、Load Profile、Instance Efficiency Percentages、Top 10 Events by Total Wait Time、Wait Classes、Host CPU、IO Profile、Memory Statistics、Time Model、SQL Statistics、Wait Events、Cache IO Stats、Utility status、Object stats、Configuration settings、SQL Detail。可以据此设计 L4 面板分区。

---

## 2. ✅ 直接用官方检查项做告警规则

| 官方检查项 | 官方判定要点 | 建议告警级别 |
| :--- | :--- | :--- |
| `CheckBPHitRatio` | 缓冲池命中率是否超过阈值（95%） | P2 |
| `CheckWorkloadTrx` | 事务回滚率过高（1%） | P2 |
| `CheckSlowQueryLog` | 按最新阈值（1000）检查慢 SQL 日志 | P2 |
| `CheckVacuumStatus` | 最近 30 分钟无 autovacuum 日志则不通过 | P2 |
| `CheckDataDiskUsage` | DN 数据目录使用率 < 90% 才通过 | **P1** |
| `CheckLogDiskUsage` | 日志目录使用率 < 90% 才通过 | **P1** |
| `CheckNetWorkDrop` | 1 分钟内各 IP 丢包率 ≤ 1% | **P1** |
| `CheckUsedPort` | 随机端口范围与占用比例 | P2 |
| `CheckIntegrity` | 各节点 GaussDB sha256 值一致才通过 | **P1** |
| `CheckDnWait` | 系统表中存在 wait 状态实例 | P2 |
| `CheckThreadPool` | 线程池使用率 | P2 |
| `CheckBiggestTable` / `CheckDBStat` / `CheckClusterStmt` / `CheckSQLTypeDist` | 采集类指标，用于趋势 | P3 |

```yaml
# 告警规则结构示意（表达式按监控平台语法改写，阈值按基线调整）
- name: gaussdb_data_disk_high
  expr: gaussdb_data_disk_usage > 0.90
  severity: P1
  for: 1m
- name: gaussdb_bp_hit_ratio_low
  expr: gaussdb_bp_hit_ratio < 0.95
  severity: P2
  for: 10m
- name: gaussdb_network_drop
  expr: gaussdb_packet_loss_rate > 0.01
  severity: P1
  for: 2m
- name: gaussdb_node_integrity_mismatch
  expr: gaussdb_sha256_consistent == 0
  severity: P1
  for: 0m
- name: gaussdb_vacuum_stalled
  expr: time_since_last_autovacuum_log > 1800
  severity: P2
  for: 0m
```

> ⚠️ `gs_check` 的结果有四种状态：**OK / NG（完成但不通过）/ WARNING / ERROR（检查项内部错误，未完成）**。接入告警时不要把 `ERROR` 当作「通过」——它表示这次检查根本没跑完，属于采集故障，需要单独告警。

---

## 3. 📊 L2/L3 指标清单

```sql
-- 活跃会话与等待（示意，字段名以随版本官方文档核对）
SELECT COUNT(*) FROM PG_STAT_ACTIVITY WHERE STATE <> 'idle';
SELECT COUNT(*) FROM dv_sessions;
SELECT * FROM PG_THREAD_WAIT_STATUS LIMIT 50;

-- 连接上限核对
SELECT DATNAME, DATCONNLIMIT FROM PG_DATABASE WHERE DATNAME = '<DATABASE>';
SELECT ROLNAME, ROLCONNLIMIT FROM PG_ROLES WHERE ROLNAME = '<APP_USER>';
```

| 分类 | 指标 | 关注点 |
| :--- | :--- | :--- |
| 组件 | CN / DN / GTM / CM 状态 | 主备异常、非计划切换 |
| CN 负载 | 各 CN 连接数、CPU | 「单 CN 打满、其余空闲」 |
| 会话 | 活跃会话数 / 上限 | 接近上限即连接耗尽前兆 |
| 等待 | `PG_THREAD_WAIT_STATUS` Top 等待事件 | 锁、I/O、网络 |
| 锁 | `PG_LOCKS` 阻塞链 | 长事务阻塞 |
| SQL | 慢 SQL 数量、Top SQL 总耗时 | 执行计划漂移 |
| 分布式 | 出现 `REDISTRIBUTE` / `BROADCAST` 的高频 SQL 数 | 分布键退化的早期信号 |
| 备份 | 最近成功时间、介质可用性 | 备份成功 ≠ 可恢复 |
| 一致性 | 各节点 sha256 | 版本/文件漂移 |

---

## 4. 🚨 分级与通知

| 级别 | 定义 | 示例 | 通知 |
| :--- | :--- | :--- | :--- |
| P0 | 数据风险 / 整体不可用 | 多节点不可用、节点文件一致性破坏、双主 | 电话 + 值班群，立即 |
| P1 | 写入能力或高可用受损 | 数据/日志目录 ≥ 90%、丢包 > 1%、sha256 不一致、非计划切换 | 电话 + 工单，5 分钟 |
| P2 | 性能与容量退化 | 缓冲命中率 < 95%、回滚率 > 1%、慢 SQL 突增、vacuum 停滞 | 群消息 + 工单 |
| P3 | 趋势 | 最大表增长、SQL 类型分布变化 | 日报 |

**告警上下文必须包含：**

```text
实例 / 集群名与版本
组件与节点（CN / DN / GTM / CM）
库名、schema、应用账号（不含口令）
gs_check 检查项名与 OK/NG/WARNING/ERROR 状态
数据目录与日志目录使用率
最近一次备份成功时间、最近 WDR 快照
关联变更单号（区分计划内切换/升级）
```

---

## 5. 🖥️ 面板布局建议

```text
┌ 集群拓扑：CN / DN / GTM / CM 状态与主备角色 ┐
├ 容量区：数据目录 / 日志目录使用率（90% 线）┤
├ 会话区：活跃会话、等待事件 Top、锁等待 ┤
├ SQL 区：慢 SQL Top N、Streaming 计划占比 ┤
├ WDR 区：Load Profile / Time Model / Top 10 等待事件 ┤
├ 主机区：CPU / 内存 / I/O / 丢包 ┤
└ 运维区：gs_check 结果、备份成功时间、未闭环告警 ┘
```

> 📌 把「Streaming 计划占比」放进 SQL 区是分布式版特有的：它能在业务感知变慢之前，提前暴露分布键设计退化（见 ⑥）。

---

## 6. 🧯 误报与漏报治理

| 问题 | 原因 | 对策 |
| :--- | :--- | :--- |
| 计划切换被报故障 | 告警无变更单上下文 | 变更窗口静默 + 变更单关联，自动到期 |
| `gs_check ERROR` 被忽略 | 只判断 NG | 把 ERROR 单独设为采集故障告警 |
| 升级/导入期间慢 SQL 刷屏 | 阈值固定 | 关联变更单；升级前后用 WDR 对比而非实时告警 |
| 只看 `PG_STAT_ACTIVITY` 漏等待 | 未采 `PG_THREAD_WAIT_STATUS` | 等待事件单独成面板 |
| 单 CN 打满没被发现 | 只看集群总 QPS | 必须按 CN 维度出指标 |
| 「组件全绿」但业务变慢 | 缺 L4 分布式计划指标 | 增加 Streaming 计划占比 |
| 备份任务成功即放心 | 未做还原演练 | ⑦ 的月度演练结果接入看板 |

---

## 7. 📉 WDR 的告警化边界

```text
实时告警：目录 90%、丢包 1%、会话上限、慢 SQL 突增、非计划切换、sha256 不一致
日/周报表：WDR 的 Load Profile / Time Model / Top 10 Events / SQL Statistics
触发调优：WDR 显示某等待事件或 Top SQL 突增 → 转 ⑥ 调优流程
不进实时告警：Configuration settings、Object stats 等基线类项目
```

> 📌 WDR 官方说明里有两类报告：**集群级报告只能在集群模式查看**，部分项目（Load Profile、Top 10 Events 等）**只能在非数据库级 WDR 中查看**。设计采集任务时要按需要的报告类型生成对应 WDR，否则拿不到想要的段落。

---

## 8. ✅ 上线验收表

| 检查项 | 期望 |
| :--- | :--- |
| 五层指标齐全 | L1~L5 均有面板 |
| 官方检查项接入 | 磁盘 90% / 丢包 1% / 命中率 95% / sha256 等已配置 |
| `gs_check ERROR` 告警 | 单独覆盖，不误判为通过 |
| 非计划切换告警 | 演练后触发 P1，计划切换不误报 |
| 按 CN 维度 | 能发现单 CN 打满 |
| 等待事件面板 | `PG_THREAD_WAIT_STATUS` 已采集 |
| 告警上下文 | 含组件、检查项状态、目录使用率、备份时间、变更单 |
| 静默治理 | 有变更单 + 自动到期 |

---

## 9. 📚 官方依据与边界

- 检查项名称与官方判定阈值（95% / 1% / 30 分钟 / 90% / 1% / sha256 一致性等）：华为云 GaussDB / HCS `gs_check` 检查项文档。
- `gs_check` 语法、场景与 OK/NG/WARNING/ERROR 状态：docs.opengauss.org 工具与命令参考。
- `PG_STAT_ACTIVITY` / `PG_THREAD_WAIT_STATUS` / `dv_sessions` / `PG_ROLES` / `PG_DATABASE` 查询示例：华为云《GaussDB 工具指南》。
- WDR 报告项目清单与「集群级报告只能集群模式查看 / 部分项目只在非数据库级 WDR 可见」：华为云《GaussDB 分布式参考手册》WDR 章节。
- **指标名、视图字段、检查项名称与阈值随版本演进**，以实例所对应版本的华为云官方文档为准；本文 YAML 为规则结构示意。
