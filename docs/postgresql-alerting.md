# ④ PostgreSQL 监控告警建设

> **本文是「PostgreSQL」运维系列的第 ④ 篇**，把 `pg_stat_activity`、 cumulative statistics、`pg_stat_statements`、复制与归档状态串成可行动的指标体系。**PostgreSQL 最危险的信号往往不是「CPU 高」，而是连接逼近上限、长事务卡住 vacuum、复制延迟悄悄扩大、WAL/归档堆积撑爆磁盘**。依据 postgresql.org 官方文档（Monitoring Database Activity / Cumulative Statistics / pg_stat_statements / pg_stat_archiver）。
>
> 参考：[Monitoring Database Activity](https://www.postgresql.org/docs/current/monitoring.html) · [Cumulative Statistics](https://www.postgresql.org/docs/current/monitoring-stats.html) · [pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html) · [pg_stat_archiver](https://www.postgresql.org/docs/current/monitoring-stats.html#MONITORING-PG-STAT-ARCHIVER-VIEW)
>
> 相关阅读：[① 集群部署与高可用选型](/postgresql-cluster) · [② 业务对接规范](/postgresql-business) · [③ 日常操作速查](/postgresql-daily-ops) · [⑤ 故障处理手册](/postgresql-troubleshooting) · [⑥ 性能调优指南](/postgresql-tuning) · [⑦ 巡检工作清单](/postgresql-inspection)

---

## 1. 🧭 指标分层

| 层 | 关注点 | 主要来源 |
| :--- | :--- | :--- |
| **连接/会话** | 打满、活跃、空闲事务、等待事件 | `pg_stat_activity`、`max_connections` |
| **吞吐** | 事务提交/回滚、元组读写 | `pg_stat_database`：`xact_commit`/`xact_rollback`、`tup_*` |
| **语句级** | 慢 SQL、总耗时、调用次数 | `pg_stat_statements`（扩展） |
| **缓存命中** | 共享缓冲命中率 | `pg_stat_database`：`blks_hit`/`blks_read` |
| **膨胀/Vacuum** | 死元组、上次 vacuum、事务 ID 回卷 | `pg_stat_user_tables`、`pg_stat_progress_vacuum`、`datfrozenxid` |
| **锁/阻塞** | 锁等待、长事务、backend_xmin | `pg_stat_activity`、`pg_locks` |
| **复制/HA** | 复制状态、延迟、复制槽、WAL 堆积 | `pg_stat_replication`、`pg_replication_slots`、`pg_stat_wal_receiver` |
| **归档/备份** | 归档失败、最近成功备份时间 | `pg_stat_archiver`、备份系统（非 PG 内置） |
| **主机/磁盘** | 数据盘、WAL 盘、iowait、磁盘使用 | 主机监控 + `df` |

> 📌 统计视图多为**累计值**，告警要用「差分/速率」而非绝对值；`pg_stat_reset()` 或实例重启会清零，需识别 `stats_reset` 时间点避免误判。

---

## 2. 📡 采集方案

```yaml
# Prometheus 抓取 postgres_exporter（社区组件，非 PostgreSQL 官方）
# 监控账号用最小权限：仅 LOGIN + pg_monitor 角色，口令走密钥注入
scrape_configs:
  - job_name: postgresql
    static_configs:
      - targets: ['pg-exporter.example.com:9187']
```

```sql
-- 无 Exporter 时的关键快照（只读；用 pg_monitor 账号）
SELECT datname, numbackends, xact_commit, xact_rollback,
       blks_read, blks_hit, deadlocks, temp_bytes, stats_reset
FROM pg_stat_database WHERE datname = 'orderdb';
```

| 采集项 | 建议频率 | 说明 |
| :--- | :--- | :--- |
| `pg_stat_database` / `pg_stat_bgwriter` | 30~60s | 累计值，取速率 |
| `pg_stat_activity` 会话数/状态 | 15~30s | 瞬时值，取当前 |
| `pg_stat_replication` / 复制槽 | 15~30s | 主库采集 |
| `pg_stat_statements` | 5~15min | 语句统计，快照差分 |
| 主机磁盘 / iowait | 15~60s | 主机监控 |
| 备份最近成功时间 | 每次备份后 | 备份系统上报 |

> ⚠️ 监控账号不要给超级用户：创建 `LOGIN` 角色并授予 `pg_monitor` 预置角色即可读取大部分统计视图；`pg_stat_statements` 的 SQL 文本与 `queryid` 仅超级用户或 `pg_read_all_stats` 可见。采集账号口令走密钥管理，不落明文配置（见 ②）。

---

## 3. 🔌 连接与会话

```sql
-- 连接使用率（逼近上限是头号告警）
SELECT count(*) AS used, current_setting('max_connections')::int AS max_conn,
       round(100.0 * count(*) / current_setting('max_connections')::int, 1) AS pct
FROM pg_stat_activity;

-- 按状态分组（idle in transaction 长时间停留 = 危险信号）
SELECT state, count(*) FROM pg_stat_activity GROUP BY state ORDER BY count(*) DESC;

-- 空闲事务 TOP：BEGIN 后忘提交，会阻止 vacuum 回收
SELECT pid, usename, datname, state, now() - state_change AS idle_duration, query
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY state_change;

-- 等待事件分布（定位是 I/O / 锁 / LWLock 还是网络）
SELECT wait_event_type, wait_event, count(*)
FROM pg_stat_activity
WHERE wait_event_type IS NOT NULL
GROUP BY 1,2 ORDER BY 3 DESC;
```

`pg_stat_activity.state` 常见值：`active`（执行中）、`idle`（空闲）、`idle in transaction`（事务中空闲，⚠️）、`idle in transaction (aborted)`（事务已出错未回滚，⚠️）、`disabled`。

| 告警 | 条件建议 | 级别 |
| :--- | :--- | :--- |
| 连接数高 | 使用率 > 80% 持续 5min | 警告；> 90% 严重 |
| 长空闲事务 | `idle in transaction` > 5min | 警告；> 30min 严重 |
| 连接数打满 | 出现 `too many clients already` 日志 | 严重 |

> ⚠️ 连接打满时**保留一个 admin 保留连接**（`superuser_reserved_connections`，默认值以官方手册为准），否则 DBA 连不上去处置。终止会话用 `pg_terminate_backend(pid)`，终止前先看清它在做什么，别误杀正在提交的业务事务。

---

## 4. 🐢 慢 SQL 与 pg_stat_statements

### 4.1 启用（需重启）

```ini
# postgresql.conf（需 shared_preload_libraries，重启生效）
shared_preload_libraries = 'pg_stat_statements'
compute_query_id = on
pg_stat_statements.max = 10000
pg_stat_statements.track = all        # top / all / none
pg_stat_statements.track_utility = off
```

```sql
-- 在目标库启用扩展（视图非全局，需逐库 CREATE）
CREATE EXTENSION pg_stat_statements;
```

### 4.2 高频分析查询

```sql
-- 总耗时 TOP 10（找整体最耗能的语句）
SELECT queryid, left(query, 80) AS query, calls,
       round(total_exec_time::numeric, 1) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms, rows
FROM pg_stat_statements
ORDER BY total_exec_time DESC LIMIT 10;

-- 平均最慢 TOP 10（找单条劣化，过滤调用次数过少的）
SELECT queryid, left(query, 80) AS query, calls,
       round(mean_exec_time::numeric, 2) AS mean_ms
FROM pg_stat_statements
WHERE calls > 100
ORDER BY mean_exec_time DESC LIMIT 10;

-- 缓存命中率（低命中 = 工作集超共享缓冲或缺索引）
SELECT queryid, left(query, 80) AS query,
       round(100.0 * shared_blks_hit /
         nullif(shared_blks_hit + shared_blks_read, 0), 2) AS hit_pct,
       shared_blks_hit, shared_blks_read
FROM pg_stat_statements
WHERE shared_blks_hit + shared_blks_read > 1000
ORDER BY hit_pct ASC LIMIT 10;

-- 写临时文件 TOP（排序/hash 溢出，往往缺索引或 work_mem 偏小）
SELECT queryid, left(query, 80) AS query, temp_blks_written, calls
FROM pg_stat_statements ORDER BY temp_blks_written DESC LIMIT 10;
```

> ⚠️ 字段版本差异：PG13 起 `total_time` 更名为 `total_exec_time`、新增 `mean_exec_time`；I/O 时间字段（`shared_blk_read_time` 等）需 `track_io_timing=on` 才统计，否则为 0。重置用 `SELECT pg_stat_statements_reset();`（默认仅超级用户）；`pg_stat_statements_info.dealloc` 持续增长说明跟踪条目超过 `max`，需调大。`queryid` 不保证跨主版本稳定，别固化在长期报表里。

---

## 5. 🧹 膨胀、Vacuum 与事务 ID 回卷

```sql
-- 死元组积压 TOP（表膨胀信号）
SELECT relname, n_live_tup, n_dead_tup,
       round(100.0 * n_dead_tup / nullif(n_live_tup + n_dead_tup, 0), 2) AS dead_pct,
       last_autovacuum, last_autoanalyze
FROM pg_stat_user_tables
WHERE n_dead_tup > 1000
ORDER BY n_dead_tup DESC LIMIT 10;

-- 正在运行的 vacuum 进度
SELECT pid, relid::regclass AS table_name, phase,
       heap_blks_total, heap_blks_scanned, heap_blks_vacuumed
FROM pg_stat_progress_vacuum;

-- 事务 ID 回卷风险（危险信号：age 逼近 20 亿）
SELECT datname, age(datfrozenxid) AS xid_age FROM pg_database ORDER BY xid_age DESC;
SELECT c.oid::regclass AS table_name,
       greatest(age(c.relfrozenxid), age(t.relfrozenxid)) AS xid_age
FROM pg_class c LEFT JOIN pg_class t ON c.reltoastrelid = t.oid
WHERE c.relkind IN ('r','m') ORDER BY xid_age DESC LIMIT 10;
```

| 告警 | 条件建议 | 级别 |
| :--- | :--- | :--- |
| 死元组占比高 | 大表 `dead_pct` > 20% 持续 | 警告 |
| autovacuum 停滞 | 大表 `last_autovacuum` 超过 1 天 | 警告 |
| 长事务阻塞回收 | `idle in transaction` > 5min | 警告 |
| XID 回卷风险 | `datfrozenxid` age 逼近阈值告警线 | 严重 |

> ⚠️ 事务 ID 回卷是**会导致数据库拒写停服**的严重问题：`age(datfrozenxid)` 逼近上限时 PostgreSQL 会强制 vacuum、最终拒绝新事务。出现长事务/复制槽长期不推进 `xmin` 会阻止冻结，务必告警并尽快处置。阈值与保留位随版本不同，以随版本官方手册为准。

---

## 6. 🔁 复制、WAL 与归档

```sql
-- 主库：每路备库的复制状态与延迟字节（函数名为全小写 pg_wal_lsn_diff）
SELECT application_name, client_addr, state,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn)) AS replay_lag,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, write_lsn)) AS write_lag
FROM pg_stat_replication;

-- 复制槽：WAL 保留量（备库离线时暴涨）
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;

-- 归档状态：failed_count 增长 = WAL 无法归档、堆积风险
SELECT archived_count, last_archived_wal, last_archived_time, failed_count, last_failed_time
FROM pg_stat_archiver;

-- 备库：receiver 状态与最后回放
SELECT status, sender_host, receive_start_lsn, last_msg_send_time
FROM pg_stat_wal_receiver;
SELECT pg_is_in_recovery(), pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();
```

> ⚠️ 上面第一段仅为说明占位（正式使用请用下一段的 `pg_wal_lsn_diff` 版）；字段名大小写敏感，函数全小写 `pg_wal_lsn_diff`。**重点告警**：备库 `state != streaming`、`replay_lag` 持续增长、复制槽 `active=f` 且 `retained_wal` 增长、`pg_stat_archiver.failed_count` 增长。任一命中都要及时处置，否则主库 WAL 目录会撑爆磁盘导致全库不可用。

---

## 7. 🚨 告警规则清单（可填入告警平台）

| # | 告警项 | 表达式要点 | 级别 | 处置入口 |
| :-- | :--- | :--- | :--- | :--- |
| 1 | 实例不可达 | 抓取失败 / 连接超时连续 3 次 | 严重 | 见 ⑤ |
| 2 | 连接使用率 | `numbackends / max_connections` > 80% | 警告 | 第 3 节 + ② 连接池 |
| 3 | 长空闲事务 | `idle in transaction` 持续 > 5min | 警告 | 第 3 节，必要时 `pg_terminate_backend` |
| 4 | 死锁增长 | `pg_stat_database.deadlocks` 速率 > 0 持续 | 警告 | 见 ⑤ |
| 5 | 缓存命中率低 | `blks_hit/(blks_hit+blks_read)` < 95% | 警告 | 见 ⑥ |
| 6 | 慢查询突增 | `pg_stat_statements` 平均耗时环比翻倍 | 警告 | 第 4 节 + ② EXPLAIN |
| 7 | 复制中断 | `state != streaming` 或 receiver 断 | 严重 | 第 6 节 + ① |
| 8 | 复制延迟 | `replay_lag` > 阈值持续 5min | 警告 | 第 6 节 |
| 9 | WAL/复制槽堆积 | 非活动槽 `retained_wal` 持续增长 | 严重 | 删废弃槽（见 ③） |
| 10 | 归档失败 | `pg_stat_archiver.failed_count` 增长 | 严重 | 检查归档目录/命令权限 |
| 11 | 磁盘使用 | 数据/WAL 盘 > 80% | 警告；> 90% 严重 | 扩容/清理/归档 |
| 12 | XID 回卷风险 | `datfrozenxid` age 逼近告警线 | 严重 | 第 5 节，紧急 vacuum |
| 13 | 备份缺失 | 最近成功备份 > 24h | 严重 | 见 ③，立即补备 |
| 14 | 膨胀/回卷前置 | 大表死元组长期不回收 | 警告 | 第 5 节 |

> 📌 阈值均为**建议起点**，需按业务规模与基线调整；所有百分比/时间/字节阈值**以随版本官方手册与现场基线为准**，不要照搬。

---

## 8. 🧰 dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 监控账号 | 可用较宽权限 | `LOGIN` + `pg_monitor`，口令密钥注入 |
| pg_stat_statements | 可不开 | 必开，纳入慢 SQL 周报 |
| 告警通道 | 仅记录不打扰 | 分级推送 + 值班轮转 + 抑制/收敛 |
| 复制告警 | 可选 | 必配（中断/延迟/WAL 堆积/归档失败） |
| XID 回卷 | 不必 | 必配严重级告警 |
| 备份监控 | 可选 | 最近成功时间必须告警 |
| 阈值 | 宽松 | 按压测基线设定并定期复盘 |

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 命中率显示 0 或 NULL | 统计视图被 reset / 新实例无历史 | 看 `stats_reset`，用差分而非绝对值 |
| `pg_stat_statements` 全 0 | 未 `shared_preload_libraries` 或未重启 / 未 CREATE EXTENSION | 按 4.1 重启并建扩展 |
| SQL 文本/queryid 看不到 | 采集账号无 `pg_read_all_stats` | 授予预置角色（勿给超户） |
| I/O 时间字段恒为 0 | `track_io_timing=off` | 开启（注意轻微额外开销） |
| `pg_wal_lsn_diff` 报函数不存在 | 老版本参数/函数名差异 | 按随版本官方手册核对函数名与参数 |
| 磁盘告警但 WAL 目录正常 | 归档失败导致 WAL retained | 查 `pg_stat_archiver.failed_count` 与归档目录权限 |
| 告警风暴 | 阈值过敏感、无抑制 | 分级 + 持续时间 + 收敛去重 |

---

## 10. 📋 上线检查清单

- [ ] 监控账号最小权限（`pg_monitor`），口令密钥注入、不落明文
- [ ] `pg_stat_statements` 已启用并重启，目标库已 CREATE EXTENSION
- [ ] 连接、长事务、死锁、命中率、慢 SQL 告警已配置
- [ ] 复制中断/延迟、复制槽 WAL 堆积、归档失败告警已配置
- [ ] XID 回卷、磁盘、备份缺失严重级告警已配置
- [ ] 阈值按业务基线设定，告警通道分级并做收敛
- [ ] `stats_reset` / 实例重启场景已考虑，避免累计值误判

---

## 📚 参考来源与整理说明

- 官方文档：postgresql.org 的 *Monitoring Database Activity / Cumulative Statistics System / pg_stat_statements / pg_stat_archiver / pg_stat_replication / Routine Vacuuming*（访问日期：2026-12-20）。
- 所有视图名、字段名、函数名、默认值与状态语义**以随版本官方手册为准**；PG13 前后语句计时字段更名等差异请对照对应版本文档。
- 文中地址 `pg-exporter.example.com` 为文档示例域名，账号口令用 `<...>` 占位，不含任何真实主机名或凭据。
- 告警阈值为建议起点，需结合现场基线调整；本系列 ⑦ 尚在整理，相关条目先以纯文本列出，待对应文章生成后再补为站内链接。
