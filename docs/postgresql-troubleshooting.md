# ⑤ PostgreSQL 故障处理手册

> **本文是「PostgreSQL」运维系列的第 ⑤ 篇**，按「分层定位 → 高频场景 → 处置模板」组织。**PostgreSQL 故障多数有明确可查的现场**：`pg_stat_activity`、`pg_locks`、`pg_stat_replication`、`pg_replication_slots`、`pg_stat_archiver` 与服务器日志。依据 postgresql.org 官方文档（High Availability / Warm Standby / Replication Slots / Routine Vacuuming / WAL Configuration / Continuous Archiving and PITR）。
>
> 参考：[High Availability](https://www.postgresql.org/docs/current/high-availability.html) · [Log-Shipping Standby Servers](https://www.postgresql.org/docs/current/warm-standby.html) · [Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html) · [Write Ahead Log 配置](https://www.postgresql.org/docs/current/runtime-config-wal.html)
>
> 相关阅读：[① 集群部署与高可用选型](/postgresql-cluster) · [② 业务对接规范](/postgresql-business) · [③ 日常操作速查](/postgresql-daily-ops) · [④ 监控告警建设](/postgresql-alerting) · [⑥ 性能调优指南](/postgresql-tuning) · [⑦ 巡检工作清单](/postgresql-inspection)

---

## 1. 🧭 分层排障路径

```text
① 连得上吗？  网络 / 端口 / pg_hba.conf / 账号 / max_connections / 日志
② 卡在哪？    pg_stat_activity.wait_event、pg_locks、长事务
③ 慢在哪？    pg_stat_statements、EXPLAIN、命中率、iowait（见 ④⑥）
④ 复制好了吗？pg_stat_replication、pg_wal_lsn_diff、复制槽、归档
⑤ 空间够吗？  pg_wal 目录、数据盘、归档目录、临时文件
⑥ 能写吗？    XID 回卷（age(datfrozenxid)）、只读模式判定
⑦ 数据对吗？  全备 + WAL 归档做 PITR，先隔离现场再动手
```

> ⚠️ **先留证再动手**：把 `pg_stat_activity`、`pg_stat_replication`、`pg_replication_slots` 快照、`pg_stat_archiver` 与 `log_directory` 下相关日志片段先导出归档。涉及误删/误更新时**立即停写并保留当前 WAL 与归档**，不要先重启（重启会推进检查点、覆盖现场线索）。

---

## 2. ⚡ 高频故障速查表

| 现象 | 首查 | 常见根因 |
| :--- | :--- | :--- |
| `FATAL: sorry, too many clients already` | `pg_stat_activity` 计数、`max_connections` | 连接池过大、长事务占位、突发流量 |
| 接口整体变慢 | `pg_stat_statements`、iowait、命中率 | 新 SQL 缺索引、统计过期、锁等待伪装成慢 SQL |
| 部分写入卡住不返回 | `pg_stat_activity`、`pg_locks` | 行锁等待、长事务未提交、死锁 |
| 备库不更新 / 延迟增大 | `pg_stat_replication`、`pg_stat_wal_receiver` | 网络中断、复制槽 WAL 堆积、备库负载高 |
| 磁盘写满 | `pg_wal` 目录、归档目录、`df -h` | 复制槽停滞后 WAL 不回收、归档命令失败 |
| 数据库只读 / 拒写 | `age(datfrozenxid)`、日志 | 事务 ID 回卷临界 |
| 实例启动失败 | 服务器日志、`pg_ctl status` | 参数错误、目录权限、端口占用、磁盘只读 |
| 误删/误更新数据 | 备份 + WAL 归档时间线 | 只能 PITR（场景八） |

---

## 3. 🔌 场景一：连接打满（too many clients already）

```sql
-- 用预留管理连接登录（superuser_reserved_connections，默认值以官方手册为准）
SELECT count(*) AS used, current_setting('max_connections')::int AS max_conn
FROM pg_stat_activity;

-- 按状态与来源分组，定位是"真暴涨"还是"被长事务占住"
SELECT state, usename, application_name, count(*)
FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY count(*) DESC;

-- 长空闲事务：BEGIN 后忘提交，连接不释放
SELECT pid, usename, state, now() - state_change AS idle_duration, left(query, 80)
FROM pg_stat_activity
WHERE state IN ('idle in transaction', 'idle in transaction (aborted)')
ORDER BY state_change;
```

**处置顺序**：

1. 用超级用户**预留连接**登录（普通账号此时可能连不上）。
2. 判断是「连接数真暴涨」还是「连接被长事务占住」；后者转场景三处理根因。
3. 临时止血：`pg_terminate_backend(pid)` 终止明确异常的会话（先看清它在做什么，别误杀正在提交的业务事务）。
4. 长期：核算 `实例数 × 连接池上限 + 运维余量 < max_connections`，把连接收敛到 PgBouncer 等连接池（见 ②⑥）。

> ⚠️ **不要一上来就 `SET max_connections = 5000`**：每个连接都消耗内存与后端进程，可能把实例推向 OOM，且此时往往已经连不上。

---

## 4. 🐢 场景二：慢 SQL 突增

```sql
-- 需已启用 pg_stat_statements（见 ④），按总耗时找整体最耗能语句
SELECT queryid, left(query, 80) AS query, calls,
       round(total_exec_time::numeric, 1) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms, rows
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;

-- 验证执行计划：只读建议在低峰执行
EXPLAIN (ANALYZE, BUFFERS) SELECT ... ;
```

| 根因 | 判据 | 处置 |
| :--- | :--- | :--- |
| 缺索引 / 索引失效 | `Seq Scan` 大表、隐式转换、函数包裹列 | 补复合索引、改写 SQL（②⑥） |
| 统计信息过期 | 行数估算与实际差一个数量级 | `ANALYZE <table>`（③） |
| 排序/哈希溢出 | `EXPLAIN` 出现 `external merge Disk` | 优化 SQL 或调整 `work_mem`（⑥） |
| 缓存命中率下滑 | 命中率 < 基线 | 先查全表扫描，不要直接加大 `shared_buffers`（⑥） |
| 锁等待伪装成慢 SQL | 语句计划正常但耗时高 | 转场景三 |

> 📌 `EXPLAIN ANALYZE` **会真实执行语句**：含 `INSERT/UPDATE/DELETE` 的语句不要在生产直接跑，可改用 `EXPLAIN (ANALYZE, BUFFERS)` 包在事务里 `ROLLBACK`，或放到只读副本验证。字段 `total_exec_time` 为 PG13+ 名称，旧版为 `total_time`，以随版本官方手册为准。

---

## 5. 🔒 场景三：锁等待 / 长事务 / 死锁

```sql
-- 谁在等、谁在阻塞（PG 官方 pg_locks 关联写法）
SELECT waiting.pid       AS waiting_pid,
       waiting.query     AS waiting_query,
       blocking.pid      AS blocking_pid,
       blocking.query    AS blocking_query,
       now() - waiting.query_start AS wait_duration
FROM pg_stat_activity waiting
JOIN pg_locks wl ON wl.pid = waiting.pid AND NOT wl.granted
JOIN pg_locks bl ON bl.granted
  AND bl.locktype = wl.locktype
  AND bl.database IS NOT DISTINCT FROM wl.database
  AND bl.relation IS NOT DISTINCT FROM wl.relation
  AND bl.pid IS DISTINCT FROM wl.pid
JOIN pg_stat_activity blocking ON blocking.pid = bl.pid;

-- 最近一次死锁详情（需 log_lock_waits / deadlock_timeout 配合日志）
SELECT pid, state, now() - xact_start AS xact_duration, left(query, 80)
FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start;
```

**处置顺序**：先确认阻塞链顶端（blocking_pid）在做什么——若是 `idle in transaction`，优先联系应用方提交/回滚；确认无业务影响后再 `pg_terminate_backend(blocking_pid)`。死锁由 PostgreSQL 自动检测并回滚其中一方，应用需实现 40001 类可重试处理（见 ②）。

> ⚠️ **长事务是"万恶之源"**：它持有旧 XID / snapshot，阻止 vacuum 回收死元组与冻结（阻止原因见场景六）。autovacuum 持 `SHARE UPDATE EXCLUSIVE` 锁，频繁执行与之冲突的命令（如手工 `ANALYZE`）可能让 autovacuum 永远无法完成——这是官方明确提示的坑。

---

## 6. 🔁 场景四：复制中断与延迟

```sql
-- 主库：每路备库状态与延迟（函数名全小写 pg_wal_lsn_diff）
SELECT application_name, client_addr, state, sync_state,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, replay_lsn)) AS replay_lag,
       pg_size_pretty(pg_wal_lsn_diff(sent_lsn, write_lsn))  AS write_lag
FROM pg_stat_replication;

-- 备库：receiver 状态与回放位点
SELECT status, sender_host, receive_start_lsn, last_msg_send_time
FROM pg_stat_wal_receiver;
SELECT pg_is_in_recovery(), pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();
```

`pg_stat_replication.state` 常见值：`startup`（启动握手）、`catchup`（追赶中，备库首次追平前）、`streaming`（实时流复制）、`backup`（基准备份中）、`stopped`。**备库只有进入 `streaming` 才能成为同步备库**；刚建好或长时间停机后处于 `catchup` 属正常，需观察是否持续收敛。

| 判据 | 含义 | 处置 |
| :--- | :--- | :--- |
| `state != streaming` 持续 | 复制中断或长期追不上 | 查 `pg_hba.conf`、`listen_addresses`、网络、`max_wal_senders` |
| `write_lag` 大而 `replay_lag` 也大 | 网络慢或备库负载高 | 查网络、备库 CPU/IO |
| 仅 `replay_lag` 大 | 接收快、回放慢（`flushed_lsn` 与 `pg_last_wal_replay_lsn` 差大） | 查回放冲突、hot standby 查询冲突（见 ①） |
| 备库请求 WAL 段已被回收 | 需要重新做基础备份 | 配置复制槽或调大 `wal_keep_size`（见 ①） |

> ⚠️ **主备切换必须先隔离旧主库**（断网/停机），确认旧主不再写入后再 `pg_ctl promote` 或 `pg_promote()` 提升备库，防止双主脑裂。旧主 rejoin 前通常用 `pg_rewind` 对齐时间线，命令与前提以随版本官方手册为准。

---

## 7. 💾 场景五：复制槽 / WAL 堆积撑爆磁盘

```sql
-- 复制槽：非活动槽的 WAL 保留量（备库离线时暴涨）
SELECT slot_name, slot_type, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots ORDER BY restart_lsn;

-- 归档：failed_count 增长 = WAL 无法归档
SELECT archived_count, last_archived_wal, last_archived_time,
       failed_count, last_failed_time
FROM pg_stat_archiver;
```

**机理**：复制槽会保证 WAL 在被所有备库接收前不被移除；备库长期离线时，槽会无限保留 WAL，直到填满 `pg_wal` 分区导致**全库停写**。这是官方明确警告的高危场景。

**处置顺序**：

1. 确认是「槽保留」还是「归档失败」：前者看 `pg_replication_slots.retained_wal`，后者看 `pg_stat_archiver.failed_count`。
2. 备库还能恢复：尽快恢复备库让其消费 WAL；检查磁盘/网络。
3. 备库已永久下线：`SELECT pg_drop_replication_slot('<slot-name>');` 删除废弃槽。
4. 归档失败：检查 `archive_command` 的路径权限、目标目录空间与命令退出码。
5. 预防：设置 `max_slot_wal_keep_size` 限制槽保留的 WAL 上限（超过后槽失效，需重建备库），权衡"防磁盘爆"与"备库可恢复性"，默认值与语义以随版本官方手册为准。

> ⚠️ **删槽前务必确认该槽确实不再被任何备库使用**：删除仍被在用的槽会使该备库因缺少 WAL 而需要重建。同样，`wal_keep_size` 是"按量保留"的兜底手段，与复制槽机制不同，二者不要混为一谈。

---

## 8. 🌀 场景六：事务 ID 回卷（数据库拒写）

**机理**：PostgreSQL 的 MVCC 依赖 32 位事务 ID（XID）比较，约 40 亿事务后回卷。官方要求**每张表至少每 20 亿事务 vacuum 一次**；否则旧行会"看起来像未来数据"而不可见，最终数据库拒写自保。

**告警信号**（服务器日志）：

```text
WARNING:  database "..." must be vacuumed within N transactions
HINT:  To avoid transaction ID assignment failures, execute a database-wide VACUUM ...
ERROR:  database is not accepting commands that assign new transaction IDs ...
```

```sql
-- 取证：库级与表级 freeze 年龄（age 逼近告警线即危险）
SELECT datname, age(datfrozenxid) AS xid_age FROM pg_database ORDER BY xid_age DESC;

-- 阻碍冻结的三类对象：旧 prepared 事务、长事务、旧复制槽
SELECT gid, age(transactionid) AS xid_age FROM pg_prepared_xacts ORDER BY xid_age DESC;
SELECT pid, age(backend_xid) AS xid_age, age(backend_xmin) AS xmin_age, state, left(query, 60)
FROM pg_stat_activity WHERE backend_xid IS NOT NULL OR backend_xmin IS NOT NULL
ORDER BY xmin_age DESC;
SELECT slot_name, active, age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_xmin_age
FROM pg_replication_slots ORDER BY catalog_xmin_age DESC;
```

**恢复步骤**（官方顺序，需超级用户执行 database-wide `VACUUM`）：

1. 处理 `pg_prepared_xacts` 中 `age(transactionid)` 很大的 prepared 事务：commit 或 rollback。
2. 结束 `pg_stat_activity` 中 `age(backend_xid/backend_xmin)` 很大的长事务：提交、回滚或 `pg_terminate_backend`。
3. 删除 `pg_replication_slots` 中 `age(xmin/catalog_xmin)` 很大的陈旧槽（若仍被在用，该副本可能需重建）。
4. 在目标库执行普通 `VACUUM`（`VACUUM (VERBOSE) <table>` 逐表或整库）；不要带 FULL。
5. 恢复后修正 autovacuum 配置，避免复发。

> ⚠️ **不要用 `VACUUM FULL` 或 `VACUUM FREEZE` 来救急**：`VACUUM FULL` 需要 XID，在拒写状态下会失败（超级用户下虽可执行但会消耗一个 XID、加剧风险）；`VACUUM FREEZE` 会做远超恢复所需的工作。当前版本通常也不再需要停机进单用户模式，具体阈值（警告约 1 亿、拒写约 300 万事务）与参数默认值以随版本官方手册为准。

---

## 9. 🚀 场景七：实例启动失败

```bash
# 先定位日志目录（通常在数据目录 log/ 下，路径以配置为准）
pg_ctl -D /var/lib/pgsql/data status
tail -n 200 /var/lib/pgsql/data/log/postgresql-*.log

# 前台启动可把错误直接打到控制台（临时诊断）
pg_ctl -D /var/lib/pgsql/data -l /tmp/pg-start.log start
```

| 日志典型报错 | 常见根因 | 处置 |
| :--- | :--- | :--- |
| `could not bind socket / port in use` | 端口被占用、`listen_addresses` 冲突 | 查端口占用、改端口 |
| `could not create lock file ... Permission denied` | 数据目录属主/权限错误 | 修正属主为运行用户、权限 700 |
| `数据目录 ... is not empty` / `initdb` 冲突 | 重复初始化 | 确认数据目录，勿盲目 initdb |
| `invalid value for parameter` | `postgresql.conf` 参数拼写/取值错误 | 按随版本官方手册核对参数名与取值 |
| `could not write to file ... No space left` | 磁盘只读或写满 | 扩容 / 修文件系统 |
| `FATAL: database files are incompatible` | 大版本不匹配 | 用对应大版本的二进制或 `pg_upgrade` |

> ⚠️ **修改 `postgresql.conf` 前先备份，逐项改、逐项验证**；`shared_preload_libraries` 填错库名会直接导致启动失败。生产变更前确认有可回滚的配置与有效备份。

---

## 10. 🕒 场景八：误删数据的 PITR 恢复

**前提**：有基础备份（`pg_basebackup`）+ 连续 WAL 归档，且归档覆盖了误操作时间点。缺一不可——这也是 ③ 反复强调备份与归档演练的原因。

```bash
# 1) 停库、隔离现场（不要删除原数据目录，改名保留）
pg_ctl -D /var/lib/pgsql/data stop
mv /var/lib/pgsql/data /var/lib/pgsql/data.bak

# 2) 恢复基础备份到空目录
pg_basebackup -h 192.0.2.10 -p 5432 -U <backup-user> -D /var/lib/pgsql/data -R -X stream

# 3) 配置恢复目标（postgresql.conf / postgresql.auto.conf，参数名以随版本官方手册为准）
# restore_command = 'cp /archive/%f %p'
# recovery_target_time = '2026-12-21 10:29:00+08'
# recovery_target_action = 'promote'

# 4) 放置恢复信号文件并启动
touch /var/lib/pgsql/data/recovery.signal
pg_ctl -D /var/lib/pgsql/data start
```

**关键点**：先恢复到**临时实例/另一端口**校验行数与关键表，确认无误后再切换业务；恢复目标时间建议取误操作前一点（如 10:29 而非 10:30）并留出秒级余量。恢复完成后立即做一次全量备份作为新基线。

> ⚠️ 没有可用备份/归档时，**无法**"找回"被 DROP/TRUNCATE 的数据——不要相信所谓"直接从数据文件抢救"的偏方。PITR 流程与参数（`recovery_target_*`、`recovery.signal`、`restore_command`）以随版本官方手册为准。

---

## 11. 🧰 dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 处置方式 | 可直接重启、重建 | 先留证、按 SOP、变更审批 |
| 复制槽 | 可随意删槽 | 删槽前确认备库状态，评估是否需重建 |
| XID 回卷 | 左日志即可 | 严重级告警，drill 演练恢复流程 |
| 连接打满 | 调大参数试验 | 收敛连接池，保留管理连接 |
| PITR | 常做演练 | 定期恢复演练并留存校验报告 |
| 操作留痕 | 可选 | 每次处置归档日志与快照，复盘 |

---

## 12. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 管理连接也连不上 | 未预留 `superuser_reserved_connections` | 事前配置预留连接 |
| `pg_wal_lsn_diff` 报函数不存在 | 老版本函数名/参数差异 | 按随版本官方手册核对（`pg_wal_lsn_diff`） |
| 删槽后备库彻底起不来 | 槽仍被在用，WAL 被清 | 删前确认 `active` 与备库状态 |
| `VACUUM` 一直不推进 | 长事务/prepared 事务/旧槽卡住 xmin | 按场景六解除阻塞源 |
| 误以为只是"慢" | 锁等待伪装成慢 SQL | 先查 `pg_stat_activity`/`pg_locks` |
| 主备切换后双写 | 未隔离旧主库 | 先停旧主再 promote |
| 恢复后数据仍不对 | 恢复目标时间取晚/归档缺口 | 取误操作前时间点并校验归档连续性 |

---

## 13. 📋 处置记录模板

```text
故障时间：____  发现人：____  影响范围：____
现象/告警：____
现场快照：pg_stat_activity / pg_stat_replication / pg_replication_slots 已归档（路径：____）
首查结论：____
根因：____
处置步骤（含时间线）：____
是否变更配置/删槽/终止会话：____（审批人：____）
恢复验证：连接数 / 复制状态 / 读写 / 数据核对 结果：____
遗留风险与改进项：____
```

---

## 📚 参考来源与整理说明

- 官方文档：postgresql.org 的 *High Availability / Log-Shipping Standby Servers / Replication Slots / Routine Vacuuming / Write Ahead Log Configuration / Continuous Archiving and PITR / Server Setup and Operation*（访问日期：2026-12-21）。
- 所有视图名、字段名、函数名、参数名、默认值、状态值与阈值**以随版本官方手册为准**；不同大版本差异（如 `total_time`→`total_exec_time`、`wal_keep_segments`→`wal_keep_size`）请对照对应版本文档。
- 文中 IP 为 RFC5737 文档示例地址（192.0.2.x），主机、账号、槽名均用占位符，口令统一用 `<...>` 占位，不含任何真实环境信息。
- 告警阈值与超时值为建议起点，需结合现场基线调整；本系列 ⑦ 尚在整理，相关条目先以纯文本列出，待对应文章生成后再补为站内链接。
