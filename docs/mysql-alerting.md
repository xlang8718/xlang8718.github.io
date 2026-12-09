# ④ MySQL 监控告警建设

> **本文是「MySQL」运维系列的第 ④ 篇**，把 `SHOW GLOBAL STATUS`、`performance_schema`、`sys` schema、慢查询日志与复制状态串成可行动的指标体系。**MySQL 最危险的信号往往不是"CPU 高"，而是连接逼近上限、慢查询突增、复制延迟悄悄扩大、binlog 磁盘将满**。依据 dev.mysql.com 官方 Reference Manual（Server Status Variables / Performance Schema / sys Schema / Replication）。
>
> 参考：[MySQL 8.0 Server Status Variables](https://dev.mysql.com/doc/refman/8.0/en/server-status-variables.html) · [Performance Schema](https://dev.mysql.com/doc/refman/8.0/en/performance-schema.html) · [sys Schema](https://dev.mysql.com/doc/refman/8.0/en/sys-schema.html)
>
> 相关阅读：[① 主从部署与高可用选型](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🧭 指标分层

| 层 | 关注点 | 主要来源 |
| :--- | :--- | :--- |
| **连接/会话** | 打满、拒绝、活跃/睡眠连接 | `SHOW GLOBAL STATUS`：`Threads_connected`、`Threads_running`、`Max_used_connections`、`Aborted_connects`、`Connection_errors_max_connections` |
| **吞吐/QPS** | 流量与读写比例 | `Queries`、`Com_select`、`Com_insert`、`Com_update`、`Com_delete`、`Questions` |
| **慢查询** | 单条 SQL 劣化 | `Slow_queries`、`slow_query_log`、`sys.x$statement_analysis` |
| **InnoDB** | 缓冲池命中、锁、redo、脏页 | `Innodb_buffer_pool_reads/read_requests`、`Innodb_row_lock_waits/time`、`Innodb_os_log_written`、`Innodb_buffer_pool_pages_dirty` |
| **临时表/排序** | 隐式临时表与全表扫描 | `Created_tmp_disk_tables`、`Sort_merge_passes`、`Handler_read_rnd_next` |
| **复制** | 延迟、线程状态、GTID 收敛 | `SHOW REPLICA STATUS`、`performance_schema.replication_*` 表 |
| **主机/磁盘** | 数据盘、binlog 盘、iowait | 主机监控 + `df` |
| **备份** | 最近一次成功全备的时间 | 备份系统（非 MySQL 内置） |

---

## 2. 📡 采集方案

```yaml
# Prometheus 抓取 mysqld_exporter（Prometheus 社区组件，非 MySQL 官方）
scrape_configs:
  - job_name: mysql
    static_configs:
      - targets: ['mysql-exporter.example.com:9104']
```

```sql
-- 无 Exporter 时的关键快照（只读）
SHOW GLOBAL STATUS WHERE Variable_name IN
  ('Threads_connected','Threads_running','Max_used_connections',
   'Slow_queries','Queries','Aborted_connects','Connection_errors_max_connections',
   'Innodb_buffer_pool_reads','Innodb_buffer_pool_read_requests','Innodb_row_lock_waits');

-- 语句级统计（performance_schema 需开启对应 instruments/consumers）
SELECT digest_text, count_star,
       ROUND(avg_timer_wait/1000000000000, 3) AS avg_ms,
       ROUND(max_timer_wait/1000000000000, 3) AS max_ms,
       sum_rows_examined
  FROM performance_schema.events_statements_summary_by_digest
 ORDER BY sum_timer_wait DESC LIMIT 10;
```

> 📌 `mysqld_exporter` 指标名、需授权的账号权限随版本变化；上线后 `curl <exporter>/metrics | grep mysql_` 逐项核对。`performance_schema` 的 statement digest 汇总**默认可能未开启全部 consumer**，按官方文档开启并评估开销。

---

## 3. 🎯 核心指标与判据

| 指标 | 计算 / 判据 | 级别 |
| :--- | :--- | :--- |
| **连接使用率** | `Threads_connected / max_connections` > 0.8 持续 | P1 |
| **连接被拒** | `Connection_errors_max_connections` 增长 > 0 | P1 |
| **活跃线程堆积** | `Threads_running` 持续 > CPU 核数 × 2~4 | P1 |
| **慢查询速率** | `rate(Slow_queries[5m])` 超基线 3 倍 | P2 |
| **缓冲池命中率** | `1 - Innodb_buffer_pool_reads / Innodb_buffer_pool_read_requests` < 0.99（暖机后） | P2 |
| **锁等待** | `Innodb_row_lock_waits` 速率或 `Innodb_row_lock_time_avg` 突增 | P1/P2 |
| **临时表落盘** | `Created_tmp_disk_tables / Created_tmp_tables` 比例高 | P3 |
| **复制线程** | `Replica_IO_Running` / `Replica_SQL_Running` ≠ Yes | P1 |
| **复制延迟** | `Seconds_Behind_Source` 超阈值持续 | P1/P2 |
| **磁盘** | 数据盘/binlog 盘 > 85%，或按增长率 <7 天写满 | P1 |
| **备份** | 距上次成功全备 > 25h（按备份策略） | P1 |
| **MGR** | `replication_group_members` 中 `MEMBER_STATE != ONLINE` | P1 |

> ⚠️ **`Seconds_Behind_Source` 不是精确延迟**：它基于中继日志事件的时间戳差，在大事务回放、级联复制、主库时钟异常或 IO 线程断连时可能显示 0 或严重失真。**重要集群建议用心跳表（定期写时间戳）或 GTID 集合差值来测真实延迟**，不要只盯这一个字段。

### 缓冲池命中率的正确读法

```text
命中率 = 1 - Innodb_buffer_pool_reads / Innodb_buffer_pool_read_requests
  ⚠️ 用「速率之差」而非累计值：累计值会被长期历史稀释
  ⚠️ 刚重启的冷缓存命中率低是正常的，需暖机后再判断
  ⚠️ 命中率低 → 先查慢 SQL/全表扫描，不要立刻加大 buffer pool（⑥）
```

---

## 4. 🚨 告警规则

```yaml
# PrometheusRule 骨架（示例；annotations 用纯文本占位，避免模板语法）
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: mysql-alerts
spec:
  groups:
    - name: mysql.rules
      rules:
        - alert: MySQLConnectionsHigh
          expr: mysql_global_status_threads_connected / mysql_global_variables_max_connections > 0.8
          for: 5m
          labels: { severity: P1 }
          annotations:
            summary: "MySQL 连接使用率超过 80%，检查连接池与长事务"
        - alert: MySQLConnectionsRejected
          expr: increase(mysql_global_status_connection_errors_max_connections[5m]) > 0
          for: 1m
          labels: { severity: P1 }
          annotations:
            summary: "出现连接被拒，立即排查连接打满"
        - alert: MySQLReplicationStopped
          expr: mysql_slave_status_slave_io_running == 0 or mysql_slave_status_slave_sql_running == 0
          for: 2m
          labels: { severity: P1 }
          annotations:
            summary: "复制线程停止，检查 SHOW REPLICA STATUS"
        - alert: MySQLReplicationLag
          expr: mysql_slave_status_seconds_behind_master > 30
          for: 5m
          labels: { severity: P2 }
          annotations:
            summary: "复制延迟超阈值，结合心跳表复核真实延迟"
        - alert: MySQLSlowQueriesSurge
          expr: rate(mysql_global_status_slow_queries[5m]) > 3 * avg_over_time(rate(mysql_global_status_slow_queries[5m])[1d:5m])
          for: 10m
          labels: { severity: P2 }
          annotations:
            summary: "慢查询速率显著高于昨日基线"
```

```text
# 常用 PromQL（表达式本身）
# 近 5 分钟 QPS
rate(mysql_global_status_queries[5m])

# 缓冲池读命中率（用速率）
1 - rate(mysql_global_status_innodb_buffer_pool_reads[5m])
      / clamp_min(rate(mysql_global_status_innodb_buffer_pool_read_requests[5m]), 1)

# 磁盘预测：按 1h 增长速率推算剩余天数
# (剩余空间) / (rate(磁盘已用[1h]) * 24)
```

> ⚠️ 本文 PromQL 用 `text` 代码块展示（**PromQL 不是 VitePress 支持的高亮语言**）。PrometheusRule 的 annotations 常用 Go 模板变量（双花括号包裹），在 Markdown 正文里会被 VitePress 当作 Vue 插值解析导致构建失败，本文统一用纯文本占位符规避。另外 **mysqld_exporter 的复制指标仍沿用 `slave_*` 命名**（`mysql_slave_status_seconds_behind_master`），与 MySQL 8.0 SQL 层的 `Seconds_Behind_Source` 改名不同——两个名字指同一件事，不要因为 SQL 改名就把 Exporter 指标名也"改"掉。

### 分级与响应

| 级别 | 触发 | 通知 | 响应 |
| :--- | :--- | :--- | :--- |
| **P1** | 连接打满/被拒、复制中断、磁盘将满、备份失败、MGR 成员离线 | 电话 + 群 | 15 min |
| **P2** | 复制延迟、慢查询突增、锁等待、命中率下滑 | 群 + 工单 | 1 h |
| **P3** | 临时表落盘比例高、QPS 偏离基线 | 日报 | 当日 |

---

## 5. 📊 Grafana 面板建议

| 面板 | 内容 |
| :--- | :--- |
| 连接 | connected / running / max / 拒绝数、按账号来源 TOP |
| 吞吐 | QPS、读写比例、Com_* 分解 |
| 慢查询 | 速率、TOP SQL（`events_statements_summary_by_digest`）、`long_query_time` 分布 |
| InnoDB | 缓冲池命中率、脏页、redo 写入速率、行锁等待 |
| 复制 | IO/SQL 线程状态、`Seconds_Behind_Source` + **心跳延迟双线对照**、GTID 差 |
| 磁盘 | 数据盘 / binlog 盘使用率与增长趋势 |
| 备份 | 距上次成功全备时长（必须单独一块，最常被漏） |

> 📌 **复制面板务必同时画"心跳表延迟"**：当 `Seconds_Behind_Source` 显示 0 但备库明显落后时，心跳曲线会立刻暴露问题。

---

## 6. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 采集频率 | 60s | 10~15s；慢查询单独分析 |
| Exporter 账号 | 可放宽 | 专用最小权限账号，仅监控网段可达 |
| `long_query_time` | 1s | 按业务基线（常见 0.2~1s），并开 `log_queries_not_using_indexes` 需评估量 |
| 告警通道 | 群 | 电话 + 值班 + 升级策略 |
| 规则管理 | 手工 | 声明式 + GitOps + 季度演练 |

---

## 7. 🕳️ 常见坑速查

1. **只监控 CPU/内存**：连接打满、复制停了、binlog 盘满全都看不见。
2. **把 `Seconds_Behind_Source` 当精确延迟**：大事务/级联/断连场景会失真，需心跳或 GTID 复核。
3. **用累计值算命中率/慢查询率**：被历史稀释，近期劣化不触发。
4. **冷启动就报命中率低**：缓存未暖机属正常，加暖机容忍或延迟评估。
5. **Exporter 指标名按 SQL 新术语"顺手改"**：Exporter 仍是 `slave_*`，改了规则永远不触发。
6. **不监控备份**：`rdb_last_save_time` 式的教训在 MySQL 同样适用——必须看"距上次成功全备时长"。
7. **`log_queries_not_using_indexes=ON` 直接开在生产**：小表全表扫描会淹没慢日志，先评估量。
8. **告警无 `for` 持续时间**：备份/`ANALYZE` 引起的瞬时抖动电话轰炸。

---

## 8. ✅ 监控上线检查单（可填写模板）

```text
实例：____________  版本：____  形态：□主从 □MGR  Exporter 版本：____
指标核对：curl /metrics | grep mysql_ □已逐项确认
P1 规则：□连接 □连接拒绝 □复制线程 □磁盘预测 □备份超时 □MGR 成员
P2 规则：□复制延迟(含心跳双线) □慢查询速率 □锁等待 □命中率
慢查询：long_query_time=____ s  statement digest consumer □已开启
面板：□连接 □吞吐 □慢SQL □InnoDB □复制 □磁盘 □备份
演练：□压满连接验证 P1 □停复制验证告警
验收人：______  日期：______
```
