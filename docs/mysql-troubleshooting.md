# ⑤ MySQL 故障处理手册

> **本文是「MySQL」运维系列的第 ⑤ 篇**，按「分层定位 → 高频场景 → 处置模板」组织。**MySQL 故障多数有明确可查的现场**：`SHOW REPLICA STATUS`、`information_schema.innodb_trx`、`performance_schema.data_lock_waits`、慢查询与 error log。依据 dev.mysql.com 官方 Reference Manual（InnoDB / Replication / Performance Schema / Point-in-Time Recovery）。
>
> 参考：[InnoDB INFORMATION_SCHEMA 事务与锁表示例](https://dev.mysql.com/doc/refman/8.0/en/innodb-information-schema-examples.html) · [SHOW REPLICA STATUS](https://dev.mysql.com/doc/refman/8.0/en/show-replica-status.html) · [时间点恢复](https://dev.mysql.com/doc/refman/8.0/en/point-in-time-recovery.html)
>
> 相关阅读：[① 主从部署与高可用选型](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🧭 分层排障路径

```text
① 连得上吗？ 连接数 / 网络 / 账号 / 磁盘 / error log
② 慢在哪？    slow_query_log、sys.x$statement_analysis、Threads_running
③ 锁住了吗？  innodb_trx、data_lock_waits、sys.innodb_lock_waits
④ 复制好了吗？SHOW REPLICA STATUS、GTID 差、心跳延迟
⑤ 空间够吗？  数据盘、binlog 盘、tmpdir、undo
⑥ 数据对吗？  全备 + binlog PITR、误删/误更新范围核对
```

> ⚠️ **先留证再动手**：`SHOW FULL PROCESSLIST`、`SHOW REPLICA STATUS\G`、`innodb_trx`、error log 片段先导出。涉及误删数据时**立即停写入并保留全量 binlog**，不要先重启或 `FLUSH LOGS`（会切断线索）。

---

## 2. ⚡ 高频故障速查表

| 现象 | 首查 | 常见根因 |
| :--- | :--- | :--- |
| `ERROR 1040 Too many connections` | `Threads_connected` / `SHOW FULL PROCESSLIST` | 连接池过大、长事务占连接、突发流量 |
| 接口整体变慢 | `slow_query_log` / `Threads_running` / iowait | 新上线 SQL 无索引、统计信息过期、锁等待 |
| 部分写入卡住不返回 | `sys.innodb_lock_waits` / `innodb_trx` | 行锁等待、长事务未提交、死锁重试风暴 |
| 从库数据不更新 | `SHOW REPLICA STATUS\G` | IO/SQL 线程停止、位点冲突、GTID 空洞 |
| 从库延迟持续增大 | `Seconds_Behind_Source` + 心跳表 | 大事务单线程回放、从库负载高、DDL |
| 写入报"磁盘满" | `df -h` 数据盘 / binlog 盘 / tmpdir | binlog 堆积、临时表、大事务 undo |
| 实例启动失败 | error log | 目录权限、参数错、redo 目录异常、磁盘只读 |
| 误删/误更新数据 | 备份 + binlog 时间线 | 无闪回能力，只能 PITR（场景七） |

---

## 3. 🔌 场景一：连接打满

```sql
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW GLOBAL VARIABLES LIKE 'max_connections';
SHOW FULL PROCESSLIST;
-- 按账号/来源看连接分布
SELECT user, host, COUNT(*) FROM information_schema.processlist GROUP BY user, host ORDER BY 3 DESC;
```

**处置顺序**：

1. 用**预留管理连接**登录（8.0 为 `SUPER`/`CONNECTION_ADMIN` 权限账号预留一个额外连接），先别急着调大 `max_connections`。
2. 看是「连接数真的暴涨」还是「连接被长事务占住不释放」；后者要处理根因（场景三）。
3. 临时止血：`KILL` 明确无用的睡眠/异常会话（先确认来源与影响），或对特定账号限制。
4. 长期：核算 `实例数 × 连接池上限 < max_connections` 并留运维余量（②⑥）。

> ⚠️ **别一上来就 `SET GLOBAL max_connections=5000`**：每个连接都消耗内存与线程资源，可能把实例推向 OOM。而且此时往往连不上，改参数也来不及。

---

## 4. 🐢 场景二：慢 SQL 突增

```sql
-- 语句级汇总（需 performance_schema 开启）
SELECT digest_text, count_star,
       ROUND(avg_timer_wait/1000000000000,3) AS avg_ms,
       sum_rows_examined, sum_rows_sent
  FROM performance_schema.events_statements_summary_by_digest
 ORDER BY sum_timer_wait DESC LIMIT 10;

-- 看执行计划
EXPLAIN FORMAT=JSON SELECT ... ;
-- 8.0.18+ 会真实执行，只读语句在副本/低峰使用
EXPLAIN ANALYZE SELECT ... ;
```

| 根因 | 判据 | 处置 |
| :--- | :--- | :--- |
| 缺索引 / 索引失效 | `type=ALL`、隐式类型转换、函数包裹列 | 补复合索引、改写 SQL（②⑥） |
| 统计信息过期 | 执行计划突变、行数估算偏差大 | `ANALYZE TABLE`（③） |
| 深分页 | `LIMIT 1000000,20` | 改游标分页 |
| 返回行数暴涨 | `sum_rows_examined` 远大于 `sum_rows_sent` | 加过滤条件、覆盖索引 |
| 锁等待伪装成慢 SQL | 慢但执行计划正常 | 转场景三 |
| 缓冲池命中率下滑 | ④ 指标 | 先查全表扫描，不要直接加大 buffer pool |

> 📌 `EXPLAIN ANALYZE`（8.0.18+）**会真实执行语句**并输出实际耗时，含写操作的语句不要在生产直接跑；用 `EXPLAIN FORMAT=JSON` 或在只读副本上验证。

---

## 5. 🔒 场景三：锁等待 / 死锁 / 长事务

```sql
-- 官方推荐：谁在等、谁在阻塞（8.0）
SELECT r.trx_id AS waiting_trx_id, r.trx_mysql_thread_id AS waiting_thread, r.trx_query AS waiting_query,
       b.trx_id AS blocking_trx_id, b.trx_mysql_thread_id AS blocking_thread, b.trx_query AS blocking_query
  FROM performance_schema.data_lock_waits w
  INNER JOIN information_schema.innodb_trx b
          ON b.trx_id = w.blocking_engine_transaction_id
  INNER JOIN information_schema.innodb_trx r
          ON r.trx_id = w.requesting_engine_transaction_id;

-- 更简单的 sys 视图
SELECT waiting_pid, waiting_query, blocking_pid, blocking_query, wait_age_secs
  FROM sys.innodb_lock_waits;

-- 长事务 / 死锁最近一次信息
SELECT trx_id, trx_mysql_thread_id, trx_started, trx_state, trx_query
  FROM information_schema.innodb_trx ORDER BY trx_started LIMIT 10;
SHOW ENGINE INNODB STATUS\G
```

| 情况 | 处置 |
| :--- | :--- |
| 长事务未提交 | 定位来源（业务/定时任务/人工会话），推动提交或 `KILL`（先留证） |
| 死锁（错误 1213） | InnoDB 已自动回滚较小事务；**业务必须捕获并重试**（②） |
| `SELECT ... FOR UPDATE` 不走索引 | 会锁大范围甚至全表，改写为走索引的查询 |
| 大批量 DML | 分批提交，避免单事务锁住几十万行 |

> ⚠️ **8.0 锁表迁移**：5.7 的 `information_schema.innodb_lock_waits` 已不存在，改用 `performance_schema.data_locks` / `data_lock_waits` + `sys.innodb_lock_waits`。照老教程查会报表不存在。
>
> 📌 若 `blocking_query` 为 `NULL`，说明阻塞事务的会话已空闲（事务未提交但当前无语句），此时要看 `trx_started` 与 `trx_mysql_thread_id` 反查来源。

---

## 6. 🔁 场景四：复制中断

```sql
SHOW REPLICA STATUS\G
-- 重点：Replica_IO_Running / Replica_SQL_Running / Last_IO_Error / Last_SQL_Error
--       Retrieved_Gtid_Set / Executed_Gtid_Set / Auto_Position
```

| 错误码 / 现象 | 常见原因 | 处置原则 |
| :--- | :--- | :--- |
| `1236` 请求位点不存在 | 主库 binlog 被 `PURGE`、位点对错 | 用 GTID `SOURCE_AUTO_POSITION=1` 重配；必要时重做副本（③①） |
| `1062` 主键冲突 | 从库被误写入、双写 | **不要直接跳过**：先比对数据，确认差异来源 |
| `1032` 找不到行 | 从库数据与主库不一致 | 同上，查是否为误操作/回放丢失 |
| IO 线程 `Connecting` | 网络、账号口令、server_id 冲突 | 查网络与 `SOURCE_USER` 权限（①） |
| GTID 空洞 | 手工跳过过事务 | 需重建副本或用官方流程补齐，不要继续跳过 |

> ⚠️ **`sql_slave_skip_counter` / 跳过 GTID 是高危动作**：它让副本"假装执行成功"，主从数据从此分叉。生产必须双人复核、记录变更单，事后用数据校验工具（`pt-table-checksum` 等 **Percona 非官方工具**）确认一致性，或直接重做副本。

---

## 7. ⏱️ 场景五：复制延迟

```sql
SHOW REPLICA STATUS\G
SHOW GLOBAL VARIABLES LIKE 'replica_parallel_workers';
-- 8.0 复制相关的 performance_schema 表
SELECT * FROM performance_schema.replication_applier_status_by_worker\G
```

| 根因 | 处置 |
| :--- | :--- |
| 主库**大事务**单线程回放 | 拆分为小批次提交（②）；启用并行复制 `replica_parallel_workers` + `LOGICAL_CLOCK`（⑥） |
| 从库负载高（报表查询） | 隔离读流量、加从库、限制大查询 |
| 大表 DDL | 低峰执行 + Online DDL（②） |
| 从库硬件弱于主库 | 补齐 I/O 与 CPU 资源 |
| `Seconds_Behind_Source` 显示异常 | 用**心跳表**或 GTID 集合差值复核真实延迟（④） |

> 📌 8.0.27 起 `CHANGE REPLICATION SOURCE TO ... GTID_ONLY=1` 可让副本不再持久化文件位点、只靠 GTID 定位，简化复制元数据（按版本核对）。

---

## 8. 💽 场景六：磁盘写满

```bash
df -h                           # 数据盘 / binlog 盘 / tmpdir
du -sh /var/lib/mysql/*
mysql --login-path=prod-main -e "SHOW BINARY LOGS"
```

| 占用源 | 处置 |
| :--- | :--- |
| binlog 堆积 | 确认**所有副本已消费 + 备份已覆盖**后再 `PURGE BINARY LOGS`（③） |
| 临时表 / 排序 | 查 `Created_tmp_disk_tables`，优化 SQL；临时扩 tmpdir |
| 大事务 undo | 找长事务提交/回滚（场景三） |
| 表数据正常增长 | 扩容、归档冷数据、分区表 |

> ⚠️ **不要 `rm` 掉 binlog 文件或 `ibdata`/`ib_logfile`**：会让实例无法启动或复制彻底损坏。清理 binlog 只能走 `PURGE BINARY LOGS` / `binlog_expire_logs_seconds`（③）。

---

## 9. 🕰️ 场景七：误删 / 误更新（PITR）

```text
前提：有可用的全量备份 + 从备份时间点之后的完整 binlog 链（⑦必须演练过）
步骤：
  1. 立即停业务写入、保护现场（导出 binlog、error log、操作时间线）
  2. 在隔离环境恢复全量备份
  3. 用 mysqlbinlog 重放到误操作前一刻
  4. 校验数据，把修复后的表/库导回生产（走变更单）
```

```bash
mysqlbinlog --stop-datetime="2026-12-07 09:59:59" \
  mysql-bin.000041 mysql-bin.000042 \
  | mysql --login-path=restore-test
```

> ⚠️ **没有备份 + 完整 binlog 就没有 PITR**。ROW 格式 binlog 用 `--base64-output=DECODE-ROWS -v` 才能看清内容（③）。另外**不要在现场实例上直接"反向 UPDATE"**：容易二次误操作且无法验证。

---

## 10. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________  发现时间：____-__-__ __:__  方式：□告警 □业务报障
现象与影响范围：________________________________________
现场留证：□SHOW FULL PROCESSLIST □SHOW REPLICA STATUS □innodb_trx □data_lock_waits
          □error log 片段 □慢查询快照 □binlog 清单（已保全 □是）
分层结论：①连接__ ②慢SQL__ ③锁__ ④复制__ ⑤空间__ ⑥数据__
根因：________________________________________________
处置动作（按时间序）：1.____ 2.____ 3.____
高危动作：□KILL □跳过事务 □PURGE BINARY LOGS □PITR 恢复  批准人：______
数据一致性验证：□行数/校验和比对 □业务抽樣确认 □副本追平
复盘改进项 / 负责人 / 截止：________________________
```

---

## 11. 🕳️ 常见坑速查

1. **连接打满只调大 `max_connections`**：掩盖连接池泄漏，可能把实例推向 OOM。
2. **生产直接 `EXPLAIN ANALYZE` 写语句**：会真实执行，改用 `EXPLAIN FORMAT=JSON`。
3. **8.0 还查 `information_schema.innodb_lock_waits`**：表已移除，用 `sys.innodb_lock_waits`。
4. **复制报错就跳过事务**：主从数据从此分叉，且没人做一致性校验。
5. **只看 `Seconds_Behind_Source`**：大事务/级联/断连时失真（④）。
6. **手工 `rm` binlog / ibdata 文件**：实例起不来或复制彻底损坏。
7. **误删后先重启 / `FLUSH LOGS`**：切断恢复线索，正确动作是停写入 + 保全 binlog。
8. **处置完不做数据校验**：以为 `SQL_Running=Yes` 就代表数据一致。
