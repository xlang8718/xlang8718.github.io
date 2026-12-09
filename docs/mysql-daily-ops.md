# ③ MySQL 日常操作速查

> **本文是「MySQL」运维系列的第 ③ 篇**，把高频运维动作收敛成可复制命令速查。**本文统一使用 MySQL 8.0 新术语**（`SHOW REPLICA STATUS`、`CHANGE REPLICATION SOURCE TO`、`--source-data`），旧写法见 [① 版本对照表](/mysql-cluster)。所有口令用占位符，地址用文档示例地址。依据 dev.mysql.com 官方 Reference Manual。
>
> 参考：[MySQL 8.0 SQL 语句参考](https://dev.mysql.com/doc/refman/8.0/en/sql-statements.html) · [mysqldump](https://dev.mysql.com/doc/refman/8.0/en/mysqldump.html) · [mysqlbinlog](https://dev.mysql.com/doc/refman/8.0/en/mysqlbinlog.html)
>
> 相关阅读：[① 主从部署与高可用选型](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🔌 连接与凭据（先解决明文口令）

```bash
# 用 --login-path 保存凭据（权限 600，不进命令行/历史）
mysql_config_editor set --login-path=prod-main \
  --host=db-primary.example.com --port=3306 --user=admin --password
mysql --login-path=prod-main -e "SELECT VERSION()"

# 只读快速检查
mysql --login-path=prod-main -e "SHOW GLOBAL STATUS LIKE 'Threads_connected'"
```

> ⚠️ 避免 `mysql -u admin -p<口令>`：口令会出现在 `ps` 与 shell 历史。备份脚本同理，用 `--login-path` 或权限受控的 `my.cnf`（②①）。

---

## 2. 🗂️ 库 / 表 / 元数据查询

```sql
SHOW DATABASES;
SHOW TABLES FROM order_db;
SHOW CREATE TABLE order_db.t_order\G
SHOW TABLE STATUS FROM order_db\G

-- 表大小 TOP10（含数据与索引，单位 MB）
SELECT table_schema, table_name,
       ROUND((data_length + index_length)/1024/1024, 2) AS size_mb,
       table_rows
  FROM information_schema.tables
 WHERE table_schema NOT IN ('mysql','information_schema','performance_schema','sys')
 ORDER BY (data_length + index_length) DESC LIMIT 10;

-- 索引与冗余检查
SHOW INDEX FROM order_db.t_order;
SELECT * FROM sys.schema_redundant_indexes WHERE table_schema='order_db';

-- 未使用索引（需 performance_schema 开启且运行一段时间）
SELECT * FROM sys.schema_unused_indexes WHERE object_schema='order_db';
```

> 📌 `table_rows` 是 InnoDB 的**估算值**，不要拿它做精确对账；精确行数用 `COUNT(*)`（大表需分批）或业务侧计数。

---

## 3. 👤 账号与权限

```sql
CREATE USER 'order_app'@'192.0.2.%' IDENTIFIED BY '<password>';
GRANT SELECT, INSERT, UPDATE, DELETE ON order_db.* TO 'order_app'@'192.0.2.%';
SHOW GRANTS FOR 'order_app'@'192.0.2.%';

-- 改口令 / 锁定 / 解锁（8.0）
ALTER USER 'order_app'@'192.0.2.%' IDENTIFIED BY '<new-password>';
ALTER USER 'order_app'@'192.0.2.%' ACCOUNT LOCK;
ALTER USER 'order_app'@'192.0.2.%' ACCOUNT UNLOCK;

-- 角色批量授权
GRANT 'migration_role' TO 'dba_ops'@'192.0.2.%';
SET DEFAULT ROLE ALL TO 'dba_ops'@'192.0.2.%';
FLUSH PRIVILEGES;
```

> ⚠️ 8.0 中 `GRANT` **不再隐式创建用户**（5.7 的行为），必须先 `CREATE USER`。另外 `PASSWORD()` 函数已移除，改口令用 `ALTER USER`。

---

## 4. 🔁 复制运维（8.0 新语法）

```sql
SHOW REPLICA STATUS\G
START REPLICA;
STOP REPLICA;
-- 只停某个线程
STOP REPLICA IO_THREAD;
STOP REPLICA SQL_THREAD;

-- 修改复制源（8.0.23+；GTID 模式用 SOURCE_AUTO_POSITION=1）
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='10.0.0.12', SOURCE_USER='repl',
  SOURCE_PASSWORD='<password>', SOURCE_AUTO_POSITION=1;

-- 查看当前 binlog 与位点（主库）
SHOW BINARY LOGS;
SHOW BINLOG EVENTS IN 'mysql-bin.000042' FROM 4 LIMIT 10;
SHOW MASTER STATUS;   -- 注意：该语句在 8.4 有对应新写法，按版本核对
```

```bash
# 解析 binlog（ROW 格式需 --base64-output=DECODE-ROWS -v 才能看到内容）
mysqlbinlog --read-from-remote-server --host=db-primary.example.com \
  --user=admin --password mysql-bin.000042 \
  --base64-output=DECODE-ROWS -v | less

# 按时间点做增量恢复（恢复到误操作前一刻，见⑤）
mysqlbinlog --stop-datetime="2026-12-07 09:59:59" mysql-bin.000042 \
  | mysql --login-path=prod-main
```

| 高危命令 | 风险 |
| :--- | :--- |
| `RESET REPLICA` | 清除复制元数据与中继日志，**会丢失复制位点**；仅在重建副本时用 |
| `RESET MASTER` / `RESET BINARY LOGS AND GTIDS` | 清空 binlog 与 GTID 状态，破坏所有副本与增量恢复能力 |
| `PURGE BINARY LOGS` | 删除 binlog；需先确认所有副本已消费、备份已覆盖 |
| `CHANGE REPLICATION SOURCE TO ... SOURCE_LOG_FILE/POS` | 手填位点极易对错，GTID 模式用 `SOURCE_AUTO_POSITION=1` |

> ⚠️ 执行 `PURGE BINARY LOGS` 前用 `SHOW REPLICA STATUS` 逐个确认副本的 `Relay_Source_Log_File` / `Exec_Source_Log_Pos`，宁可多留几天 binlog，也不要删掉还能用于恢复的日志。

---

## 5. 💾 备份与恢复（日常最该练的动作）

```bash
# 全量一致性备份（8.0.26+ 用 --source-data；口令走 --login-path）
mysqldump --login-path=prod-main \
  --single-transaction --source-data=2 \
  --routines --triggers --events --set-gtid-purged=ON \
  --all-databases > /backup/full-$(date +%F).sql

# 单库单表恢复演练（隔离环境！）
mysql --login-path=restore-test order_db < /backup/order_db-2026-12-07.sql
```

| 方式 | 适用 | 注意 |
| :--- | :--- | :--- |
| `mysqldump --single-transaction` | 中小库逻辑备份 | 只对事务表一致；大库很慢 |
| `mysqlpump` | 并行逻辑备份 | 8.0 提供，版本可用性按文档核对 |
| **Percona XtraBackup**（非官方） | 大库物理热备 | 需与 MySQL 版本严格匹配，8.0 对应 8.0 版本线 |
| **Clone Plugin**（8.0.17+） | 快速重建副本 | 覆盖本地数据目录，仅初始化用（①） |
| binlog + 全量 | 时间点恢复（PITR） | 必须保留完整 binlog 链并演练过 |

> ⚠️ **备份不等于能恢复**：必须定期在隔离环境完整恢复 + 抽样校验（⑦）。`--source-data=2` 会把位点以注释形式写入备份，用于搭建副本；旧参数 `--master-data` 在 8.0.26 起打印弃用警告。

---

## 6. 🔧 表变更与维护

```sql
-- Online DDL：显式指定算法与锁级别
ALTER TABLE t_order ADD COLUMN remark VARCHAR(255) NOT NULL DEFAULT '',
  ALGORITHM=INSTANT, LOCK=NONE;

-- 更新统计信息（执行计划异常时）
ANALYZE TABLE t_order;

-- 查看当前运行参数（8.0）
SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
SHOW GLOBAL STATUS LIKE 'Threads_connected';

-- 动态修改 + 持久化（8.0 SET PERSIST，重启后仍生效）
SET GLOBAL max_connections = 1200;
SET PERSIST innodb_redo_log_capacity = 4294967296;
SELECT * FROM performance_schema.persisted_variables;
```

> 📌 `SET GLOBAL` **重启后失效**；8.0 用 `SET PERSIST` 写入 `mysqld-auto.cnf`，或同步改配置文件并纳入配置管理。`OPTIMIZE TABLE` 会重建表并长时间占用资源，生产慎用，优先评估是否真的需要。

---

## 7. 🔍 会话、锁与进程（排障入口）

```sql
SHOW FULL PROCESSLIST;
-- 长事务（8.0：innodb_trx + data_lock_waits + sys 视图）
SELECT trx_id, trx_mysql_thread_id, trx_started, trx_query
  FROM information_schema.innodb_trx
 ORDER BY trx_started LIMIT 10;

SELECT waiting_pid, waiting_query, blocking_pid, blocking_query
  FROM sys.innodb_lock_waits;

-- 终止会话（先确认来源与影响）
KILL 12345;
```

> 📌 **8.0 锁表迁移**：5.7 的 `information_schema.innodb_lock_waits` 已由 `performance_schema.data_lock_waits` / `data_locks` + `sys.innodb_lock_waits` 取代（⑤）。照 5.7 教程查锁会报表不存在。

---

## 8. ⏱️ 一页速查表

| 我想… | 命令要点 |
| :--- | :--- |
| 看表大小 | `information_schema.tables` 按 `data_length+index_length` 排序 |
| 看执行计划 | `EXPLAIN FORMAT=JSON ...` / `EXPLAIN ANALYZE`（只读语句） |
| 看谁在锁谁 | `sys.innodb_lock_waits` |
| 看长事务 | `information_schema.innodb_trx` 按 `trx_started` |
| 看复制状态 | `SHOW REPLICA STATUS\G` |
| 看当前 binlog | `SHOW BINARY LOGS` + `SHOW BINLOG EVENTS` |
| 一致性备份 | `mysqldump --single-transaction --source-data=2` |
| 时间点恢复 | `mysqlbinlog --stop-datetime=...` + 全量备份 |
| 动态改参数 | `SET GLOBAL` / `SET PERSIST` |
| 查慢 SQL | `slow_query_log` + `sys.x$statement_analysis`（④⑥） |

---

## 9. 📋 变更单模板（可填写）

```text
变更编号：CHG-________  执行/复核：________ / ________
实例/版本：____________  库表：____________  窗口：____-__-__ __:__~__:__
类型：□DDL □账号授权 □复制调整 □参数 □备份恢复 □数据订正
高危动作：□RESET REPLICA □RESET MASTER □PURGE BINARY LOGS □KILL □DROP □TRUNCATE
前置：□全量备份已完成(时间____) □副本延迟<__s □binlog 保留____天 □业务已告知
SQL/命令（含回滚脚本）：________________________________
预估锁表时长：____ s（已指定 ALGORITHM/LOCK：□是）
后置验证：□SHOW REPLICA STATUS □慢查询无新增 □业务确认 □回滚脚本可用
```

---

## 10. 🕳️ 常见坑速查

1. **`RESET REPLICA` 当"重启复制"**：它清除位点与中继日志，正确动作是 `STOP/START REPLICA`。
2. **`PURGE BINARY LOGS` 没确认副本消费**：副本断链且无法增量恢复，只能重做。
3. **手填 `SOURCE_LOG_FILE/POS`**：GTID 模式应 `SOURCE_AUTO_POSITION=1`。
4. **用 `--master-data`**：8.0.26 起弃用，改 `--source-data=2`。
5. **`OPTIMIZE TABLE` 当日常维护**：重建表 + 长时间占用资源，大表生产慎用。
6. **`SET GLOBAL` 后不固化**：重启回退，下次又"莫名变慢"。
7. **8.0 还查 `information_schema.innodb_lock_waits`**：表已不存在，用 `sys.innodb_lock_waits`。
8. **`GRANT` 隐式建用户**：8.0 已不允许，必须先 `CREATE USER`。
9. **恢复只在生产库上试**：演练必须在隔离环境，且要抽样校验数据（⑦）。
