# ① MySQL 8.0 主从部署与高可用选型

> **本文是「MySQL」运维系列的第 ① 篇**，讲版本线、实例初始化、主从复制与高可用形态选型。**MySQL 8.0 把复制相关术语与命令全部改名**，照 5.7 教程写脚本会踩一堆弃用警告甚至报错。依据 dev.mysql.com 官方 Reference Manual（Replication / InnoDB / Upgrade）。
>
> 参考：[MySQL 8.0 复制语句](https://dev.mysql.com/doc/refman/8.0/en/replication-statements.html) · [InnoDB Redo Log](https://dev.mysql.com/doc/refman/8.0/en/innodb-redo-log.html) · [CHANGE REPLICATION SOURCE TO](https://dev.mysql.com/doc/refman/8.0/en/change-replication-source-to.html)
>
> 相关阅读：[② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🧭 版本线与术语改名（先看这一节）

| 版本 | 状态提示 |
| :--- | :--- |
| 5.6 / 5.7 | 已 EOL，仅存量；`innodb_lock_waits` 等旧表与本文不同 |
| 8.0.x | 广泛存量；**注意官方生命周期，新建前按当前支持策略核对** |
| **8.4 LTS** | 长期支持版本线，新建集群优先评估 |

### 8.0 复制术语对照（写脚本前必查）

| 旧写法（≤8.0.21 / 弃用） | 新写法 | 生效版本 |
| :--- | :--- | :--- |
| `START SLAVE` / `STOP SLAVE` | `START REPLICA` / `STOP REPLICA` | 8.0.22 起弃用旧称 |
| `SHOW SLAVE STATUS` | `SHOW REPLICA STATUS` | 8.0.22 |
| `SHOW SLAVE HOSTS` | `SHOW REPLICAS` | 8.0.22 |
| `RESET SLAVE` | `RESET REPLICA` | 8.0.22 |
| `Seconds_Behind_Master` | `Seconds_Behind_Source` | 8.0.22 |
| `CHANGE MASTER TO` | `CHANGE REPLICATION SOURCE TO` | **8.0.23** |
| `MASTER_HOST` / `MASTER_PORT` | `SOURCE_HOST` / `SOURCE_PORT` | 8.0.23 |
| `MASTER_LOG_FILE` / `MASTER_LOG_POS` | `SOURCE_LOG_FILE` / `SOURCE_LOG_POS` | 8.0.23 |
| `mysqldump --master-data` | `mysqldump --source-data` | **8.0.26**（旧参数打印弃用警告） |
| `expire_logs_days` | `binlog_expire_logs_seconds` | 8.0 |
| `innodb_log_file_size` / `innodb_log_files_in_group` | `innodb_redo_log_capacity` | **8.0.30**（旧参数弃用） |

> ⚠️ 官方还会把旧语句**重写**成新语句写入查询日志，所以你在日志里看到 `CHANGE REPLICATION SOURCE TO` 不代表脚本用的是新写法。权限也从 `SUPER` 收敛为 **`REPLICATION_SLAVE_ADMIN`**（③）。

---

## 2. ⚖️ 高可用形态选型

| 形态 | 解决什么 | 不解决什么 | 适用 |
| :--- | :--- | :--- | :--- |
| 单实例 | 简单 | 任何高可用 | ❌ 仅 dev |
| **主从复制（异步/半同步）** | 读写分离、数据副本、灾备基础 | 自动故障转移、零丢失 | ✅ 通用生产基线 |
| **MGR / InnoDB Cluster** | 组内自动选主、冲突检测、多主写可选 | 运维复杂度、网络要求高 | 要求自动切换的核心库 |
| 中间件/代理层（ProxySQL 等） | 读写分离、故障路由 | 数据一致性本身 | 配合上述形态 |

> 📌 **异步复制不承诺零丢失**：主库已提交但尚未传到副本的事务，在主库宕机切换后会丢。要求更高时评估**半同步复制**（`rpl_semi_sync_*` 插件）或 MGR，并按官方版本文档核对参数名。

---

## 3. ⚙️ 实例初始化配置基线

```ini
[mysqld]
# —— 身份与路径 ——
server_id = 101                 # 主从必须唯一
datadir = /var/lib/mysql
socket = /var/run/mysqld/mysqld.sock
log_error = /var/log/mysql/error.log
port = 3306
bind_address = 10.0.0.11         # 示例地址，按实际替换

# —— 字符集（8.0 默认 utf8mb4 / utf8mb4_0900_ai_ci）——
character_set_server = utf8mb4
collation_server = utf8mb4_0900_ai_ci

# —— 二进制日志与 GTID（主从必备）——
log_bin = /var/lib/mysql/mysql-bin
binlog_format = ROW
binlog_expire_logs_seconds = 604800
gtid_mode = ON
enforce_gtid_consistency = ON
log_replica_updates = ON          # 8.0.26 起取代 log_slave_updates
relay_log_recovery = ON

# —— InnoDB ——
default_storage_engine = InnoDB
innodb_buffer_pool_size = 8G      # 专用机可按内存 50~75% 评估
innodb_redo_log_capacity = 2G     # 8.0.30+；动态参数
innodb_flush_log_at_trx_commit = 1
sync_binlog = 1                  # 与上者合称"双一"，最安全
innodb_flush_method = O_DIRECT
innodb_file_per_table = ON

# —— 连接与超时 ——
max_connections = 1000
wait_timeout = 600
interactive_timeout = 600
max_connect_errors = 1000

# —— 慢查询（④⑥要用）——
slow_query_log = ON
long_query_time = 1
log_queries_not_using_indexes = OFF
```

| 配置 | 说明与坑 |
| :--- | :--- |
| `server_id` | 复制拓扑内**必须唯一**，重复会导致 IO 线程反复断开 |
| `binlog_format=ROW` | 8.0 默认；STATEMENT 模式在主从上有不确定性函数风险 |
| `gtid_mode=ON` | 强烈建议开启，故障切换与位点比对都靠它（③⑤） |
| `innodb_redo_log_capacity` | **8.0.30 起**取代 `innodb_log_file_size`，默认 100MB，可 `SET GLOBAL` 动态调整，文件在 `#innodb_redo` 目录（约 32 个 `#ib_redoN`） |
| `双一` | `innodb_flush_log_at_trx_commit=1` + `sync_binlog=1` 最安全但每次提交刷盘；放宽前必须书面评估 RPO（⑥） |
| `innodb_buffer_pool_size` | 官方 `--innodb-dedicated-server` 在内存 >4GB 时按 0.75 自动计算；共享机器不要开该选项 |

> ⚠️ **8.0.30 版本差异**：`innodb_log_file_size` / `innodb_log_files_in_group` 已弃用并由 `innodb_redo_log_capacity` 取代，未来版本会移除。改 redo 容量用 `SET GLOBAL innodb_redo_log_capacity = ...`，不要再去改两个旧参数并重启。

---

## 4. 🔗 主从搭建（GTID + 新语法）

```bash
# 主库：创建最小权限复制账号（口令用占位符，实际由密钥系统注入）
mysql -h 10.0.0.11 -u admin -p <<'SQL'
CREATE USER 'repl'@'192.0.2.%' IDENTIFIED BY '<password>';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'192.0.2.%';
FLUSH PRIVILEGES;
SQL

# 用 mysqldump 做一份带位点的一致性快照（8.0.26+ 用 --source-data）
mysqldump -h 10.0.0.11 -u admin -p \
  --single-transaction --source-data=2 --routines --triggers --events \
  --set-gtid-purged=ON --all-databases > /backup/init-$(date +%F).sql
```

```sql
-- 副本：导入快照后配置复制（8.0.23+ 新语法）
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST = '10.0.0.11',
  SOURCE_PORT = 3306,
  SOURCE_USER = 'repl',
  SOURCE_PASSWORD = '<password>',
  SOURCE_AUTO_POSITION = 1;      -- GTID 自动定位，不用手填 binlog 文件与位置
START REPLICA;
SHOW REPLICA STATUS\G
```

| 检查字段（`SHOW REPLICA STATUS`） | 健康判据 |
| :--- | :--- |
| `Replica_IO_Running` / `Replica_SQL_Running` | 均 `Yes` |
| `Seconds_Behind_Source` | 接近 0（⚠️ 不是精确延迟，见④） |
| `Last_IO_Error` / `Last_SQL_Error` | 空 |
| `Retrieved_Gtid_Set` / `Executed_Gtid_Set` | 持续推进且与主库收敛 |
| `Auto_Position` | `1`（GTID 模式） |

> 📌 `--single-transaction` 依靠 `REPEATABLE READ` + `START TRANSACTION WITH CONSISTENT SNAPSHOT` 拿到一致性视图，**不阻塞 InnoDB 读写**；但它只对事务型表有效，库里若还有 MyISAM 表则不能保证一致性。

### 更快的替代：Clone Plugin（8.0.17+）

```sql
INSTALL PLUGIN clone SONAME 'mysql_clone.so';
CLONE INSTANCE FROM 'repl'@'10.0.0.11':3306
  IDENTIFIED BY '<password>' DATA DIRECTORY = '/var/lib/mysql-clone';
```

> ⚠️ Clone 会**覆盖本地数据目录**，仅在初始化/重建副本时使用，且需核对版本兼容性与磁盘空间；不要在有业务数据的实例上执行。

---

## 5. 🧩 MGR / InnoDB Cluster 要点

```ini
# 每个成员（示意，实际按官方文档完整配置）
server_id = 101
gtid_mode = ON
enforce_gtid_consistency = ON
binlog_format = ROW
log_replica_updates = ON
plugin_load_add = 'group_replication.so'
group_replication_group_name = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
group_replication_local_address = '10.0.0.11:33061'
group_replication_group_seeds = '10.0.0.11:33061,10.0.0.12:33061,10.0.0.13:33061'
group_replication_single_primary_mode = ON
```

```sql
-- 引导第一个成员（只能做一次）
SET GLOBAL group_replication_bootstrap_group = ON;
START GROUP_REPLICATION;
SET GLOBAL group_replication_bootstrap_group = OFF;
-- 其余成员直接 START GROUP_REPLICATION
SELECT MEMBER_HOST, MEMBER_ROLE, MEMBER_STATE
  FROM performance_schema.replication_group_members;
```

| 约束 | 说明 |
| :--- | :--- |
| 表必须有主键 | MGR 冲突检测依赖主键，无主键表写入会被拒 |
| 成员数 | 奇数（通常 3），需多数派存活 |
| 网络 | 组通信端口（如 33061）须互通，延迟与丢包直接影响稳定性 |
| 多主模式 | 冲突检测会更严格，跨节点同行更新会回滚，一般建议单主 |

> ⚠️ MGR 不是"主从复制加个自动切换"那么简单：DDL、大事务、无主键表、网络分区都会触发成员被逐出。**上线前必须做完整的故障演练**（⑦）。

---

## 6. 🔐 认证与账号（8.0 重要变化）

| 项 | 8.0 默认 | 坑 |
| :--- | :--- | :--- |
| 认证插件 | **`caching_sha2_password`**（8.0.4+） | 老 JDBC/驱动不支持会报认证失败；要么升级驱动，要么为兼容账号显式用 `mysql_native_password`（8.4 起该插件进一步收紧，按版本核对） |
| 默认字符集 | `utf8mb4` + `utf8mb4_0900_ai_ci` | 从 5.7 迁移时排序规则变化可能影响索引与比较结果 |
| 角色 | 支持 `CREATE ROLE` / `GRANT role` | 建议用角色收敛权限，避免到处直接授权 |

---

## 7. ✅ 上线验证与 dev / prod 差异

```bash
mysql -h 10.0.0.12 -u admin -p -e "SHOW REPLICA STATUS\G" | grep -E 'Running|Behind|Error|Gtid'
# 主库写入一条测试数据，副本确认可见
mysql -h 10.0.0.11 -u admin -p -e "CREATE DATABASE IF NOT EXISTS smoke_test"
mysql -h 10.0.0.12 -u admin -p -e "SHOW DATABASES LIKE 'smoke_test'"
```

| 项 | dev | prod |
| :--- | :--- | :--- |
| 拓扑 | 单实例 | 一主多从 / MGR，跨故障域 |
| 双一 | 可放宽 | `=1` + `sync_binlog=1` |
| 账号 | 可简化 | 最小权限 + 独立复制账号 + TLS |
| 备份 | 可选 | 全量 + binlog + 定期恢复演练（⑦） |
| 版本 | 任意 | LTS 版本线，8.0 参数用新语法 |

---

## 8. 🕳️ 常见坑速查

1. **复制脚本用 `CHANGE MASTER TO` / `SHOW SLAVE STATUS`**：8.0.22~8.0.23 起弃用，新环境直接用新语法。
2. **`mysqldump --master-data`**：8.0.26 起弃用，改用 `--source-data=2`。
3. **改 redo 还在调 `innodb_log_file_size`**：8.0.30+ 用 `innodb_redo_log_capacity`（动态）。
4. **`server_id` 重复**：IO 线程反复断开，日志里报冲突。
5. **未开 GTID**：切换时手工对 binlog 文件 + position，极易对错位点。
6. **老驱动连 8.0 报认证失败**：`caching_sha2_password` 兼容性问题（②）。
7. **MGR 表无主键**：写入被拒，且大事务容易触发成员被逐出。
8. **命令行明文口令**：用 `mysql_config_editor` 的 `--login-path` 或受控配置文件，口令不进 history 与文档。
