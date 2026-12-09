# ⑥ MySQL 性能调优指南

> **本文是「MySQL」运维系列的第 ⑥ 篇**，讲缓冲池、redo、索引、慢查询与复制之间的取舍。**MySQL 调优的第一收益永远来自 SQL 与索引，而不是把某个 buffer 调大**。所有调整遵循「基线 → 单变量 → 复测 → 固化」闭环。依据 dev.mysql.com 官方 Reference Manual（InnoDB / Optimization / EXPLAIN / sys Schema）。
>
> 参考：[InnoDB Buffer Pool](https://dev.mysql.com/doc/refman/8.0/en/innodb-buffer-pool.html) · [Redo Log](https://dev.mysql.com/doc/refman/8.0/en/innodb-redo-log.html) · [EXPLAIN ANALYZE](https://dev.mysql.com/doc/refman/8.0/en/explain.html) · [Optimizing SQL Statements](https://dev.mysql.com/doc/refman/8.0/en/statement-optimization.html)
>
> 相关阅读：[① 主从部署与高可用选型](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🧭 调优优先级

```text
① SQL 与索引（EXPLAIN / EXPLAIN ANALYZE / 慢查询 TOP）  ← 收益最大
② 事务与锁（长事务、大批量 DML、热点更新）
③ InnoDB 内存与 redo（buffer pool / redo capacity）
④ 持久化策略（双一，按 RPO 取舍）
⑤ 并行复制（延迟问题）
⑥ 会话级 buffer / 连接 / OS（边际优化）
```

> ⚠️ 不要同时改多个参数。MySQL 各层耦合明显（buffer pool ↑ → 内存压力 ↑ → swap 风险 ↑），多变量一起改后无法归因。

---

## 2. 🧠 InnoDB 缓冲池

```sql
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read%';
-- 命中率 = 1 - reads/read_requests，用「速率」而非累计值（④）
```

| 项 | 建议 |
| :--- | :--- |
| `innodb_buffer_pool_size` | 专用机通常为物理内存 **50~75%**；官方 `--innodb-dedicated-server` 在内存 >4GB 时按 0.75 自动计算，但**仅适用于独占机器/容器** |
| `innodb_buffer_pool_instances` | 大 buffer pool（>1GB）可多实例降低互斥争用；8.0 已有默认自动策略，按版本核对 |
| 预热 | `innodb_buffer_pool_dump_at_shutdown` / `load_at_startup`，避免重启后冷缓存性能断崖 |
| 命中率 | 暖机后 < 99% 先查全表扫描与缺索引，**不要直接加大 buffer pool** |

> 📌 调大 buffer pool 前先确认：内存是否被 OS page cache、其他进程、连接线程占用。**把内存给满导致 swap，性能会断崖式下降**。

---

## 3. 📝 Redo Log（含 8.0.30 版本差异）

```sql
-- 8.0.30 起：单一容量参数，动态生效，无需重启
SET GLOBAL innodb_redo_log_capacity = 4294967296;   -- 4GB
SHOW STATUS LIKE 'Innodb_redo_log_capacity_resized';
SELECT FILE_NAME, START_LSN, END_LSN
  FROM performance_schema.innodb_redo_log_files LIMIT 5;
```

| 版本 | 参数 | 状态 |
| :--- | :--- | :--- |
| < 8.0.30 | `innodb_log_file_size` + `innodb_log_files_in_group` | 需重启；8.0.30 起**弃用**，未来移除 |
| **≥ 8.0.30** | **`innodb_redo_log_capacity`** | 默认 100MB，**动态**，文件位于 `#innodb_redo`（约 32 个 `#ib_redoN`，含 `_tmp` 备用文件） |

> ⚠️ **版本坑**：把 5.7/8.0.2x 的 `innodb_log_file_size=1G` 写进 8.0.30+ 配置会走兼容计算（`innodb_log_files_in_group * innodb_log_file_size`），但不是推荐写法。新集群统一用 `innodb_redo_log_capacity`。
>
> 📌 redo 太小 → 频繁 checkpoint、写抖动；太大 → 崩溃恢复时间变长。写密集 OLTP 常见做法是适当放大并观察 checkpoint 与 `Innodb_os_log_written`，用压测数据决定，不照搬数字。

---

## 4. 🔐 持久化策略：双一取舍

| 参数 | 值 | 语义 | 崩溃损失 |
| :--- | :--- | :--- | :--- |
| `innodb_flush_log_at_trx_commit` | `1` | 每次提交刷 redo | 0（最安全） |
| | `2` | 每秒刷，提交只写 OS 缓存 | 最多约 1 秒（**进程不宕、主机宕才丢**） |
| | `0` | 完全交给后台每秒刷 | 最多约 1 秒 |
| `sync_binlog` | `1` | 每次提交刷 binlog | 0（最安全） |
| | `N` / `0` | 每 N 次 / 交给 OS | 可能丢失已提交事务的 binlog，破坏主从一致 |

> ⚠️ **放宽"双一"必须书面评估 RPO 并同步主从**：`sync_binlog=0` 时主库已提交但 binlog 未落盘，主机宕机后主从数据不一致且无法通过 binlog 补回。金融/交易类默认保持 `=1`。

---

## 5. 🔍 索引与执行计划

```sql
-- 只读验证（8.0）
EXPLAIN FORMAT=JSON SELECT ... ;
-- 8.0.18+ 真实执行并给出实际耗时与行数；⚠️ 写语句不要在生产跑
EXPLAIN ANALYZE SELECT ... ;

-- 语句级汇总，找 TOP 耗时 SQL
SELECT digest_text, count_star,
       ROUND(avg_timer_wait/1000000000000,3) AS avg_ms,
       sum_rows_examined, sum_rows_sent
  FROM performance_schema.events_statements_summary_by_digest
 ORDER BY sum_timer_wait DESC LIMIT 10;

-- 冗余索引与未使用索引
SELECT * FROM sys.schema_redundant_indexes WHERE table_schema='order_db';
SELECT * FROM sys.schema_unused_indexes WHERE object_schema='order_db';
```

| 手段 | 说明 |
| :--- | :--- |
| 覆盖索引 | 索引包含全部所需列，避免回表 |
| 最左前缀 | 复合索引按左列顺序生效，注意范围条件后的列不再用于检索 |
| 索引下推 ICP | 8.0 默认开启，减少回表次数 |
| **不可见索引**（8.0） | `ALTER TABLE ... ALTER INDEX idx INVISIBLE`，先"软下线"观察再删，降低误删风险 |
| **直方图**（8.0） | `ANALYZE TABLE t UPDATE HISTOGRAM ON col`，帮助优化器估算非索引列的选择性 |
| 降序索引 / 函数索引（8.0） | 针对 `ORDER BY ... DESC` 与表达式条件，按版本核对支持范围 |

> 📌 **索引不是越多越好**：每个索引都增加写放大与磁盘占用。删索引前先用 `INVISIBLE` 观察一个完整业务周期（⑦周检复核），确认无性能回退再删。

### 隐式类型转换 / 函数包裹 = 索引失效

```sql
-- ❌ 索引失效
WHERE DATE(created_at) = '2026-12-07'
WHERE varchar_col = 123
-- ✅ 改写
WHERE created_at >= '2026-12-07' AND created_at < '2026-12-08'
WHERE varchar_col = '123'
```

---

## 6. 🐢 慢查询分析闭环

```ini
slow_query_log = ON
long_query_time = 0.5             # 按业务基线，别照抄
min_examined_row_limit = 1000     # 过滤小表全扫噪声
log_queries_not_using_indexes = OFF   # 生产开启前先评估日志量（④）
```

```bash
# 官方 sys 视图（快速看 TOP SQL）
mysql --login-path=prod-main -e \
  "SELECT query, exec_count, avg_latency, rows_examined_avg FROM sys.x\$statement_analysis ORDER BY avg_latency DESC LIMIT 10"

# pt-query-digest 是 Percona Toolkit 社区工具，非 MySQL 官方；用于慢日志聚合
pt-query-digest /var/log/mysql/slow.log > /tmp/slow-report.txt
```

> ⚠️ 慢日志里"平均耗时最高"的 SQL 未必是**总耗时最高**的：高频中等耗时的 SQL 常常才是最大头。按 `sum_timer_wait` / `exec_count × avg_latency` 排序（⑥④）。

---

## 7. 🔁 并行复制（延迟调优）

```sql
SHOW VARIABLES LIKE 'replica_parallel%';
SET GLOBAL replica_parallel_workers = 8;
-- replica_parallel_type = LOGICAL_CLOCK（按版本核对参数名与默认值）
```

| 场景 | 手段 |
| :--- | :--- |
| 主库大事务导致回放慢 | **优先拆分事务**（②⑤），并行复制对单事务无效 |
| 多库并发写入 | 并行 worker + `LOGICAL_CLOCK` 可显著提升回放并发 |
| 8.0.27+ | `GTID_ONLY=1` 让副本不持久化文件名/位点，简化复制元数据（①③） |

> ⚠️ 并行复制不是延迟万能药：单表热点更新、超大事务、从库硬件短板都不会因加 worker 而解决。

---

## 8. 🧵 会话级参数与连接

| 参数 | 坑 |
| :--- | :--- |
| `sort_buffer_size` / `join_buffer_size` | **会话级**，全局调大会让每个连接都占用，容易把内存吃光。只在特定会话按需 `SET SESSION` |
| `tmp_table_size` / `max_heap_table_size` | 两者取较小值决定内存临时表上限；先优化 SQL 减少临时表（④） |
| `max_connections` | 与连接池上限联动核算（②⑤），不是越大越好 |
| `thread_cache_size` | 缓解频繁短连接创建线程的开销；配合连接池 |
| `wait_timeout` / `maxLifetime` | 连接池 `maxLifetime` 应小于 `wait_timeout`（②） |

---

## 9. 🖥️ OS 与压测

```bash
# 主机层（示例，变更前按实际环境核对）
mount | grep mysql                # 建议 xfs + noatime，数据盘独立
cat /proc/sys/vm/swappiness       # 低值，避免 swap
cat /sys/kernel/mm/transparent_hugepage/enabled
iostat -x 1 5                    # 看 await / %util

# 官方自带轻量压测（勿对生产跑）
mysqlslap --concurrency=50 --iterations=5 --number-of-queries=5000 \
  --auto-generate-sql --auto-generate-sql-load-type=mixed
```

> 📌 `sysbench` 是社区压测工具（非官方）；结果只用于 A/B 对比，**不能当容量结论**。真实容量用业务流量回放，并观察慢查询、锁等待与复制延迟。

| 记录项 | 调优前 | 调优后 |
| :--- | :--- | :--- |
| QPS / TPS | | |
| P95 / P99 RT | | |
| 慢查询速率 | | |
| 缓冲池命中率 | | |
| CPU / iowait / 磁盘 | | |
| 复制延迟 | | |

---

## 10. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 双一 | 可放宽 | 保持 `=1`，放宽需书面 RPO 评估 |
| `long_query_time` | 1s | 0.2~1s 按基线 |
| `EXPLAIN ANALYZE` | 可用 | 只读语句、低峰、优先副本 |
| 索引变更 | 直接改 | `INVISIBLE` 观察 → 低峰 DDL → 回滚脚本（②） |
| 参数变更 | 直接改 | 单变量灰度 → 复测 → `SET PERSIST` 或配置管理平台固化 |

---

## 11. 🕳️ 常见坑速查

1. **先调 buffer 再看 SQL**：收益最大的索引问题被跳过。
2. **全局调大 `sort_buffer_size` 等会话参数**：每个连接都分配，内存被吃光。
3. **8.0.30+ 还在改 `innodb_log_file_size`**：应改用动态 `innodb_redo_log_capacity`。
4. **放宽 `sync_binlog=0` 不同步主从**：主机宕机后主从数据不一致且无法补回。
5. **只看平均耗时最慢的 SQL**：漏掉高频中等耗时的总耗时大头。
6. **直接删"看起来没用"的索引**：先用 `INVISIBLE` 观察完整周期。
7. **冷缓存就判定命中率低**：需暖机后再评估（④）。
8. **用 `sysbench` 数字当容量结论**：空数据压测不能外推生产。
9. **调完不固化**：重启回退，下次又"莫名变慢"（③⑦）。

---

## 12. 📋 调优记录模板（可填写）

```text
工单：PERF-________  实例/版本：____________  库表：________
基线：QPS____  P99____ ms  慢查询____/min  命中率____%  iowait____%  复制延迟____s
本轮唯一变量：参数/SQL________ 原值____ → 新值____
复测：QPS____  P99____ ms  慢查询____/min  命中率____%  iowait____%  复制延迟____s
结论：□采纳 □回滚 □需二轮   副作用（内存/恢复时长/一致性）：________
固化：□SET PERSIST □配置管理平台 □巡检基线(⑦) □告警阈值(④)  灰度范围：________
执行/复核：________ / ________   日期：______
```
