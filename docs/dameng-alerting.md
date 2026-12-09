# ④ 达梦 DM8 监控告警建设

> **本文是「达梦 DM8」运维系列的第 ④ 篇**，讲监控分层、动态视图指标、告警分级与规则。达梦官方《性能诊断》把诊断拆成**系统资源 / 动态视图 / 跟踪日志 / AWR 日志 / 相关接口**五类，这套分类可以直接映射成监控体系，比只盯 CPU 内存有效得多。
>
> 参考：[DM8 性能诊断](https://eco.dameng.com/document/dm/zh-cn/ops/performance-diagnosis.html) · [DM8 配置文件说明](https://eco.dameng.com/document/dm/zh-cn/pm/configuration-description.html) · [数据守护集群](https://eco.dameng.com/document/dm/zh-cn/start/dm-cluster.html)
>
> 相关阅读：[① 集群部署与高可用架构](/dameng-cluster) · [② 业务对接规范](/dameng-business) · [③ 日常操作速查](/dameng-daily-ops) · [⑤ 故障处理手册](/dameng-troubleshooting) · [⑥ 性能调优指南](/dameng-tuning) · [⑦ 巡检工作清单](/dameng-inspection)

---

## 1. 🧭 四层监控模型

| 层 | 观测对象 | 典型指标 | 采集方式 |
| :--- | :--- | :--- | :--- |
| L1 主机/OS | CPU、内存、磁盘、网络 | 使用率、iostat await、丢包 | node_exporter / 主机代理 |
| L2 实例 | 会话、事务、锁、内存池、缓冲池 | `V$SESSIONS` / `V$TRX` / `V$TRXWAIT` / `V$MEM_POOL` | 定时 SQL 采集 |
| L3 数据守护 | 主备角色、归档状态、守护进程、监视器 | 归档 Valid/Invalid、OPEN 状态、重演差距 | 监视器接口 + SQL |
| L4 SQL/业务 | 慢 SQL、执行计划漂移、AWR 负载 | `V$LONG_EXEC_SQLS`、AWR 快照 | SQL 日志 + AWR |

> 📌 **L3 是达梦最容易漏建的一层**。只监控「实例还活着」不够：主库活着但实时归档已置 Invalid，等于高可用已经失效，此时故障切换会丢数据。

---

## 2. 📊 L2 实例指标（官方动态视图）

| 指标 | 采集语句（示意） | 含义 |
| :--- | :--- | :--- |
| 会话数 | `SELECT COUNT(*) FROM V$SESSIONS;` | 接近 `MAX_SESSIONS` 即连接耗尽前兆 |
| 事务数 | `SELECT COUNT(*) FROM V$TRX;` | 突增可能意味着长事务堆积 |
| 锁等待 | `SELECT * FROM V$TRXWAIT;` | 有行即存在阻塞链 |
| 内存池 | `SELECT * FROM V$MEM_POOL;` | 监控内存池增长与碎片 |
| 缓冲池命中 | 官方动态视图对应项 | 命中率骤降通常伴随物理读飙升 |
| 慢 SQL | `SELECT SQL_ID, EXEC_TIME/1000 AS S, N_RUNS FROM V$LONG_EXEC_SQLS ORDER BY EXEC_TIME DESC;` | 需 `ENABLE_MONITOR=1` |

```sql
-- 一段可直接给采集器用的合并查询（示意，字段名以随版本官方手册核对）
SELECT
  (SELECT COUNT(*) FROM V$SESSIONS)                  AS sessions,
  (SELECT COUNT(*) FROM V$TRX)                       AS trx,
  (SELECT COUNT(*) FROM V$TRXWAIT)                   AS trx_wait,
  (SELECT COUNT(*) FROM V$LONG_EXEC_SQLS
    WHERE EXEC_TIME > 3000)                           AS slow_sql_gt_3s;
```

**采集注意事项：**

- `V$LONG_EXEC_SQLS` 的前提是 `ENABLE_MONITOR=1`，且慢 SQL 阈值由 `SP_SET_LONG_TIME` 决定（默认 1000 毫秒），阈值改了告警线要同步改。
- 该视图只保留 `LONG_EXEC_SQLS_CNT` 条（默认 1000），且**过长 SQL 文本会被截断、不显示绑定变量**；要做完整 SQL 归因必须配合 SQL 日志（见下）。
- 采集频率建议 15~30 秒，高频 `SELECT *` 大视图本身也会成为负载。

---

## 3. 🔗 L3 数据守护告警（最高优先级）

| 告警项 | 判定 | 级别 |
| :--- | :--- | :--- |
| 实时归档状态变为 Invalid | 守护进程自动把失效备库归档置 Invalid | **P1** |
| 主库/备库实例非 OPEN | 实例状态异常 | **P1** |
| 守护进程 dmwatcher 不可用 | 官方 `INST_ERROR_TIME` 缺省 15 秒未收到消息即认定故障 | **P1** |
| 确认监视器不可用 | 自动切换能力丧失 | **P1** |
| 主备 Redo 重演差距持续扩大 | 备库重演跟不上 | **P2** |
| 意外发生 Takeover / Takeover Force | 非计划切换 | **P1**（不论成功与否） |
| 组内 OGUID 不一致 | 配置漂移 | **P1** |
| 出现守护进程组分裂迹象 | 强制接管后双主 | **P0** |

```text
# 守护状态采集的伪流程（具体命令以随版本官方手册/监视器接口为准）
1. 连监视器执行 tip / show，解析实例角色与守护状态
2. 解析归档状态字段：任一 REALTIME 归档非 Valid → 触发 P1
3. 记录主备角色快照，与上一周期比对：角色变化且无变更单 → 触发「非计划切换」
4. 记录监视器连通性：连续 N 个周期不可达 → 触发 P1
```

> ⚠️ 官方明确：备库确认收到 REDO 日志**不保证已完成重演**。因此「主备延迟」不能只看「日志有没有发过去」，要结合重演进度与归档状态一起判断。告警文案里不要写「主备零延迟」。

---

## 4. 📜 L4 SQL 与 AWR

```sql
-- 开启 AWR（官方接口，参数以随版本手册核对）
CALL SP_INIT_AWR_SYS(1);
SELECT SF_CHECK_AWR_SYS;
SELECT * FROM SYS.WRM$_SNAPSHOT;

-- 设置快照间隔 30 分钟
CALL DBMS_WORKLOAD_REPOSITORY.AWR_SET_INTERVAL(30);

-- 生成 HTML 报告（快照 ID 与路径按现场替换）
CALL SYS.AWR_REPORT_HTML(<SNAP_BEGIN>, <SNAP_END>, '/home/dmdba/awr', 'awr_report.html');
```

```sql
-- 开启 SQL 跟踪日志（诊断窗口，用完关闭）
CALL SP_SET_PARA_VALUE(1, 'SVR_LOG', 1);
CALL SP_REFRESH_SVR_LOG_CONFIG();
-- 关闭
CALL SP_SET_PARA_VALUE(1, 'SVR_LOG', 0);
```

| 手段 | 适合 | 不适合 |
| :--- | :--- | :--- |
| `V$LONG_EXEC_SQLS` | 快速找慢 SQL | 完整 SQL 文本、绑定变量 |
| SQL 日志 `SVR_LOG` + `sqllog.ini` | 完整语句、参数、执行时间、错误 | 长期全量开启（磁盘与性能开销） |
| AWR 快照 | 时间段负载对比、Top SQL、等待事件 | 秒级实时告警 |
| `EXPLAIN` / `ET` / autotrace | 单条 SQL 归因（见 ⑥） | 全库持续监控 |

---

## 5. 🚨 告警分级与规则表

| 级别 | 定义 | 示例 | 通知 |
| :--- | :--- | :--- | :--- |
| P0 | 数据风险 / 服务整体不可用 | 守护进程组分裂、双主、共享存储失效（DSC） | 电话 + 值班群，立即 |
| P1 | 高可用能力受损 / 主库异常 | 归档 Invalid、主库非 OPEN、非计划切换、监视器失联 | 电话 + 工单，5 分钟 |
| P2 | 性能与容量退化 | 慢 SQL 数突增、锁等待持续、缓冲命中率下降、磁盘使用率 > 80% | 群消息 + 工单 |
| P3 | 需跟踪的趋势 | 备份时长变长、会话数缓慢增长 | 日报 |

**通用规则模板（示例阈值需按基线调整）：**

```yaml
# 告警规则结构示意，具体表达式按监控平台语法改写
- name: dm_instance_down
  expr: dm_instance_open == 0
  severity: P1
  for: 1m
- name: dm_arch_invalid
  expr: dm_arch_valid == 0
  severity: P1
  for: 1m
- name: dm_sessions_high
  expr: dm_sessions / dm_max_sessions > 0.80
  severity: P2
  for: 5m
- name: dm_data_disk_high
  expr: dm_data_disk_usage > 0.85
  severity: P2
  for: 5m
- name: dm_unplanned_switchover
  expr: changes(dm_primary_role[5m]) > 0
  severity: P1
  for: 0m
```

> 📌 告警要带**可执行的上下文**：实例名、角色、归档状态、最近一次切换时间、备份时间。只发「数据库告警」四个字，值班同学仍然要重新登录查一遍。

---

## 6. 🖥️ 可视化与工具

| 工具 | 定位 |
| :--- | :--- |
| DEM（达梦企业管理器） | 官方图形化监控与运维平台，适合集中纳管多实例 |
| 监视器 / 守护进程日志 | 主备集群状态与切换审计的第一现场 |
| Prometheus + Grafana | 用自定义 exporter 采集动态视图，统一到现有监控栈 |
| 第三方告警平台 | 官方提供完善监控接口，可对接企业告警中心 |

**Grafana 面板建议分区：**

1. 集群拓扑与角色（主/备/监视器）
2. 归档状态与重演差距
3. 会话 / 事务 / 锁等待趋势
4. 慢 SQL Top N 与执行时间分布
5. 主机资源与数据/归档/备份目录使用率
6. 备份任务与最近成功时间

---

## 7. 🧯 告警误报与漏报治理

| 问题 | 原因 | 对策 |
| :--- | :--- | :--- |
| 「没有慢 SQL」 | `ENABLE_MONITOR=0` 或阈值被改大 | 把参数本身纳入监控，采集前自检 |
| 切换告警漏报 | 只盯实例存活性 | 增加角色变化检测 + 监视器日志关键字 |
| 归档告警刷屏 | 计划内备库维护触发 Invalid | 维护窗口设静默，但**静默必须有变更单与结束时间** |
| 主备延迟误判 | 把「发送完成」当「同步完成」 | 同时采集归档状态与重演进度 |
| 采集把库打慢 | 高频全表扫大视图 | 降频、精简字段、用只读账号 |

---

## 8. ✅ 上线验收表

| 检查项 | 期望 |
| :--- | :--- |
| 四层指标齐全 | L1~L4 均有面板 |
| 归档 Invalid 能告警 | 演练停备库后 1 分钟内触发 P1 |
| 非计划切换能告警 | 演练 Takeover 后触发 P1 |
| `ENABLE_MONITOR` 状态可见 | 参数被关时能告警 |
| 慢 SQL 阈值与告警线一致 | 改 `SP_SET_LONG_TIME` 后同步更新规则 |
| 告警含上下文 | 实例名、角色、归档状态、最近切换/备份时间 |
| 静默有审批 | 变更单 + 自动到期 |

---

## 9. 📚 官方依据与边界

- 五类诊断方向、`V$SESSIONS` / `V$TRX` / `V$TRXWAIT` / `V$MEM_POOL` / `V$LONG_EXEC_SQLS`、AWR 与 SQL 日志接口：达梦在线服务平台《DM8 性能诊断》。
- `INST_ERROR_TIME` 缺省 15 秒、`INST_RECOVER_TIME` 缺省 60 秒：官方《配置文件说明》。
- 归档 Valid/Invalid、确认监视器自动接管、备库重演时间差：官方《数据守护集群》。
- 动态视图字段、AWR 系统包过程签名、监控接口协议**随版本演进**，以随版本交付的官方手册为准；阈值均为示例基线，须按现场压测结果调整。
