# ③ PostgreSQL 日常操作速查

> **本文是「PostgreSQL」运维系列的第 ③ 篇**，把高频运维动作收敛成可复制的命令速查：连接与凭据、psql 元命令、库表元数据、角色权限、备份恢复、VACUUM/ANALYZE 维护、复制日常检查。命令统一基于当前主流大版本，参数与默认值**以随版本官方手册为准**。所有口令用占位符，地址用文档示例地址。依据 postgresql.org 官方文档（psql / pg_dump / pg_restore / Routine Vacuuming / Monitoring）。
>
> 参考：[psql](https://www.postgresql.org/docs/current/app-psql.html) · [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html) · [pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html) · [Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html) · [Cumulative Statistics](https://www.postgresql.org/docs/current/monitoring-stats.html)
>
> 相关阅读：[① 集群部署与高可用选型](/postgresql-cluster) · [② 业务对接规范](/postgresql-business) · [④ 监控告警建设](/postgresql-alerting) · [⑤ 故障处理手册](/postgresql-troubleshooting) · [⑥ 性能调优指南](/postgresql-tuning) · [⑦ 巡检工作清单](/postgresql-inspection)

---

## 1. 🔌 连接与凭据（先解决明文口令）

```bash
# 标准连接：host / port / user / dbname
psql -h 192.0.2.10 -p 5432 -U app_admin -d orderdb

# 连接串形式（可含 sslmode）
psql "host=192.0.2.10 port=5432 dbname=orderdb user=app_admin sslmode=verify-full"

# 执行单条命令后退出（脚本友好）
psql -h 192.0.2.10 -U app_admin -d orderdb -c 'SELECT version();'

# 执行脚本文件（错误信息带行号，优于重定向 <）
psql -h 192.0.2.10 -U app_admin -d orderdb -f /path/to/script.sql

# 一个命令里混用元命令与 SQL：多个 -c，各自独立
psql -c '\x' -c 'SELECT * FROM public.orders LIMIT 5;' orderdb app_admin
```

口令优先放进 `~/.pgpass`（权限必须 600），避免出现在命令行与 shell 历史（`ps` 可见）。

```text
# ~/.pgpass 格式：host:port:database:username:password
192.0.2.10:5432:orderdb:app_admin:<app_password>
*:5432:*:repluser:<repl_password>
```

也可用环境变量 `PGHOST` / `PGPORT` / `PGUSER` / `PGDATABASE` / `PGPASSWORD` 注入；生产更推荐密钥管理系统或连接服务文件（`~/.pg_service.conf`），口令统一占位、不入库、不写版本库。

> ⚠️ 不要用 `psql ... -W<口令>` 或把口令拼在 URI 里执行——会留在进程列表与历史。`-W` 只表示「强制提示输入」，本身不接口令值。

---

## 2. 🧭 psql 元命令速查

进入 psql 后，`\` 开头的是元命令（客户端行为），不是 SQL。

| 元命令 | 作用 |
| :--- | :--- |
| `\?` | 列出所有元命令帮助 |
| `\h SELECT` | 查看某 SQL 命令语法（`\h *` 全部） |
| `\l` / `\l+` | 列出数据库（`+` 显示大小、表空间、描述） |
| `\c dbname [user] [host] [port]` | 切换连接；`\c` 无参数用原参数重连 |
| `\conninfo` | 显示当前连接信息（含 SSL） |
| `\dt` / `\dt+` | 列出当前 schema 的表 |
| `\d 表名` / `\d+ 表名` | 描述表结构、索引、约束、触发器 |
| `\di` / `\dv` / `\ds` / `\df` | 列索引 / 视图 / 序列 / 函数 |
| `\du` / `\du+` | 列出角色（`\du` 等价于 `\dg`） |
| `\x` | 切换扩展显示（宽行竖向展示，`\gx` 单条查询强制扩展） |
| `\timing` | 切换每条 SQL 的耗时显示 |
| `\i 脚本.sql` / `\ir 脚本.sql` | 执行脚本；`\ir` 相对脚本所在目录解析 |
| `\o 文件` / `\o \|命令` | 把后续查询输出写入文件或管道；`\o` 恢复屏幕 |
| `\set 名 值` / `\set` | 设置 / 查看 psql 变量 |
| `\watch 2` | 每隔 2 秒重复执行上一条查询（需 `PSQL_WATCH_PAGER`） |
| `\q` | 退出（脚本中只终止当前脚本） |

```text
-- 典型连贯操作：看库 → 连库 → 看表 → 看结构 → 计时查一条
\l+
\c orderdb
\dt public.*
\d+ public.orders
\timing
SELECT count(*) FROM public.orders;
```

> 📌 `\d` 不带参数等价于 `\dtvmsE`，列出可见的表、视图、物化视图、序列与外部表。`+` 修饰符会读取对象大小与描述，大库上略慢。

---

## 3. 🗂️ 库 / 表 / 元数据查询

```sql
-- 当前库与连接数
SELECT current_database(), current_user, version();

-- 各库大小（需要阅读统计权限）
SELECT datname,
       pg_size_pretty(pg_database_size(oid)) AS size
FROM pg_database
ORDER BY pg_database_size(oid) DESC;

-- 表大小 TOP10（含索引与 TOAST）
SELECT relname,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size,
       pg_size_pretty(pg_relation_size(c.oid)) AS heap_size
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
ORDER BY pg_total_relation_size(c.oid) DESC
LIMIT 10;

-- 单表行数（估算，来自统计信息；精确值用 count(*)）
SELECT reltuples::bigint AS estimated_rows FROM pg_class WHERE oid = 'public.orders'::regclass;

-- 索引清单与使用统计（需 pg_stat_all_indexes）
SELECT indexrelname, idx_scan, idx_tup_read, idx_tup_fetch
FROM pg_stat_user_indexes
WHERE relname = 'orders'
ORDER BY idx_scan;

-- 死元组 / 最近 autovacuum（膨胀排查常用）
SELECT relname, n_live_tup, n_dead_tup, last_autovacuum, last_autoanalyze
FROM pg_stat_user_tables
WHERE relname = 'orders';
```

> ⚠️ `reltuples` 是规划器用的**估算值**，只在 ANALYZE 后更新，不能做精确对账。`idx_scan=0` 的索引未必该删——可能刚建、或是唯一约束/低峰期未用，删除前先跨一个完整业务周期观察。

---

## 4. 👤 角色与权限日常维护

```sql
-- 查看角色与属性
\du+
SELECT rolname, rolsuper, rolcanlogin, rolreplication, rolconnlimit
FROM pg_roles ORDER BY rolname;

-- 建角色 / 改口令（口令一律占位，由密钥管理注入）
CREATE ROLE app_admin WITH LOGIN PASSWORD '<app_password>';
ALTER ROLE app_admin WITH PASSWORD '<new_password>';

-- 锁定 / 解锁登录
ALTER ROLE app_admin WITH NOLOGIN;
ALTER ROLE app_admin WITH LOGIN;

-- 授权与回收（遵循最小权限，见 ②）
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA orders TO app_admin;
REVOKE DELETE ON ALL TABLES IN SCHEMA orders FROM app_admin;

-- 查看某角色的表级权限
SELECT table_schema, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE grantee = 'app_admin';
```

> ⚠️ 改口令若用 `md5` 而服务端 `password_encryption=scram-sha-256`，旧哈希不会自动升级——需用户**重设一次口令**才存为 SCRAM 哈希（见 ②）。批量授权/回收建议写进受版本控制的迁移脚本，避免手工遗漏。

---

## 5. 💾 备份与恢复

`pg_dump` 只备份单库；角色、表空间等**全局对象**用 `pg_dumpall`。四种格式：`-Fp` 纯 SQL（默认）、`-Fc` custom、`-Fd` directory、`-Ft` tar。

```bash
# 单库 → 纯 SQL 脚本（默认，恢复用 psql）
pg_dump -h 192.0.2.10 -U app_admin -d orderdb -f /backup/orderdb.sql

# 单库 → custom 归档（默认压缩，恢复可用 pg_restore 选择性还原）
pg_dump -h 192.0.2.10 -U app_admin -d orderdb -Fc -f /backup/orderdb.dump

# directory 归档 + 并行导出（-j 仅 directory 支持，会开 jobs+1 个连接）
pg_dump -h 192.0.2.10 -U app_admin -d orderdb -Fd -j 4 -f /backup/orderdb_dir

# 仅结构 / 仅数据 / 指定表 / 排除表
pg_dump -s orderdb -f schema.sql
pg_dump -a orderdb -f data.sql
pg_dump -t 'orders.*' orderdb -f orders.sql
pg_dump -T 'orders.tmp_*' orderdb -f no_tmp.sql

# 全集群全局对象（角色、表空间）——不含各库数据，需配合 pg_dump
pg_dumpall -h 192.0.2.10 -U app_admin -f /backup/globals.sql
```

```bash
# 纯 SQL 恢复：用 -X 跳过用户 psqlrc 干扰
psql -X -d orderdb_new -f /backup/orderdb.sql

# custom/directory 归档恢复到新库
pg_restore -d orderdb_new /backup/orderdb.dump

# 覆盖原库：先列目录 → 清理后恢复 → 按需并行
pg_restore -l /backup/orderdb.dump > /backup/toc.list
pg_restore --clean --if-exists -d orderdb /backup/orderdb.dump
pg_restore -j 4 --clean --if-exists -d orderdb /backup/orderdb_dir
```

> ⚠️ 关键细节：`--clean` / `--create` / `--no-owner` 对归档格式在 `pg_dump` 阶段会被忽略，须在 `pg_restore` 阶段指定。`-j` 只支持 directory 归档，且会打开 `jobs+1` 个连接，注意 `max_connections`。恢复会让目标库执行源库超级用户选择的任意代码——**不可信来源的 dump 必须先检查**。备份要定期做恢复演练，没验证过的备份等于没有。

---

## 6. 🧹 日常维护：VACUUM 与 ANALYZE

MVCC 下 UPDATE/DELETE 不会立即删除旧行版本，需 VACUUM 回收空间以防表无限膨胀与事务 ID 回卷。

```sql
-- 标准 VACUUM：回收空间供复用，可与读写并发（日常首选）
VACUUM orders;

-- VACUUM 同时更新统计信息
VACUUM (ANALYZE) orders;

-- 仅更新规划器统计
ANALYZE orders;

-- 查看后台 autovacuum 是否已处理
SELECT relname, n_dead_tup, last_autovacuum, last_autoanalyze
FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 10;
```

| 命令 | 空间归还 OS | 锁 | 并发 | 日常建议 |
| :--- | :--- | :--- | :--- | :--- |
| `VACUUM` | 通常不（仅表尾空页例外） | 不阻塞读写 | ✅ 可并发 | ✅ 常规维护首选 |
| `VACUUM FULL` | ✅ 收缩并归还 | `ACCESS EXCLUSIVE` | ❌ 独占 | ⚠️ 仅紧急情况，需约等于表大小的额外磁盘 |
| `ANALYZE` | — | `SHARE UPDATE EXCLUSIVE` | ✅ | 统计失效时执行 |

> ⚠️ `VACUUM` 不能在显式事务块中执行；`VACUUM FULL` 会锁死整张表且需要额外磁盘空间，官方建议**尽量用标准 VACUUM、避免 VACUUM FULL**。autovacuum 默认开启且高度推荐（依赖 `track_counts=on`），它**永不执行 VACUUM FULL**。频繁执行与 `SHARE UPDATE EXCLUSIVE` 冲突的命令（如手工 ANALYZE）反而会阻塞 autovacuum。分区父表、临时表、foreign table 不会被 autovacuum 处理，需按需手工 ANALYZE。

---

## 7. 🔁 复制日常检查

```sql
-- 主库：查看流复制状态（state=streaming 为正常）
SELECT client_addr, application_name, state,
       sent_lsn, write_lsn, flush_lsn, replay_lsn
FROM pg_stat_replication;

-- 备库：确认处于恢复模式与回放延迟
SELECT pg_is_in_recovery();
SELECT pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();

-- 复制槽：active 为 t 才在工作；WAL 堆积重点看
SELECT slot_name, slot_type, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;

-- 归档器状态（归档失败会导致 WAL 堆积）
SELECT archived_count, last_archived_wal, last_archived_time, failed_count
FROM pg_stat_archiver;
```

> ⚠️ 复制槽是双刃剑：备库永久下线后务必在主库 `SELECT pg_drop_replication_slot('standby1');`，否则 WAL 无限堆积撑爆磁盘。备库延迟要看 `replay_lsn` 与主库 `sent_lsn` 的差距，并结合备库负载判断，别只看 `state=streaming`。

---

## 8. 🧰 dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 连接凭据 | 可用简化口令 | `.pgpass`(600) / 密钥管理 / 服务文件，口令占位 |
| psql 使用 | 随意交互式 | 脚本用 `-X -v ON_ERROR_STOP=1`，避免隐患 |
| 备份 | 可偶尔手动 dump | 定时自动 + 异地 + **定期恢复演练** |
| 备份格式 | plain 即可 | custom/directory（可选择性恢复、并行） |
| VACUUM | 依赖 autovacuum | 依赖 autovacuum + 死元组/膨胀告警 |
| VACUUM FULL | 可随意试验 | 严禁高峰期，需变更窗口与额外磁盘评估 |
| 复制检查 | 看状态即可 | 复制槽 + WAL 堆积 + 归档失败均需告警（见 ④） |

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| `ps` 里看到明文口令 | 口令写在命令行/URI | 改用 `.pgpass`(600) / 服务文件 / 环境变量 |
| `\c` 切库后变量丢失 | 元命令与 SQL 混在同一 `-c` | 拆成多个 `-c`，或用 stdin/heredoc |
| 备份脚本 `-j` 报错 | `-j` 仅 directory 格式支持 | 改 `-Fd`，并确认 `max_connections` 足够 |
| 恢复后对象属主错乱 | 未处理 owner/权限 | 归档格式在 `pg_restore` 阶段处理 `--no-owner`/ACL |
| `pg_restore --clean` 未生效 | 归档格式下 `pg_dump --clean` 被忽略 | 在 `pg_restore` 阶段指定 `--clean --if-exists` |
| 表持续膨胀、VACUUM 追不上 | 长事务阻止回收 / autovacuum 被锁阻塞 | 排查长事务（见 ④），减少冲突锁，勿盲目 VACUUM FULL |
| 备库下线后主库磁盘暴涨 | 复制槽未删，WAL 无法回收 | `pg_drop_replication_slot()` 删除废弃槽 |
| `reltuples` 对不上账 | 估算值、ANALYZE 后才更新 | 精确行数用 `count(*)`（大表分批） |

---

## 10. 📋 日常操作清单

**每日**

- [ ] 连接与复制状态：`pg_stat_replication` 各备库 streaming、延迟在阈值内
- [ ] 复制槽 `active` 与 WAL 保留量正常，归档 `failed_count` 未增长
- [ ] 备份任务成功，产物大小与昨日相比无异常骤降
- [ ] 死元组 TOP 表无异常膨胀，长事务已关注

**每周**

- [ ] 做一次备份恢复演练（恢复到临时库并校验行数/关键表）
- [ ] 核对角色权限无越权（尤其新增/离职账号）
- [ ] 检查 `pg_stat_user_indexes` 低使用索引与新增慢查询
- [ ] 确认 autovacuum 正常触发（`last_autovacuum` 在更新）

---

## 📚 参考来源与整理说明

- 官方文档：postgresql.org 的 *psql / pg_dump / pg_restore / Routine Vacuuming / Cumulative Statistics System*（访问日期：2026-12-20）。
- 所有命令拼写、参数名、默认值、格式语义与字段名**以随版本官方手册为准**；旧版本差异（如 `total_time`→`total_exec_time`、`wal_keep_segments`→`wal_keep_size`）请对照对应版本文档。
- 文中 IP 均为 RFC5737 文档示例地址（192.0.2.x），主机名为占位符，口令统一用 `<...>` 占位，不含任何真实环境信息。
- 本系列 ⑦ 尚在整理，相关条目先以纯文本列出，待对应文章生成后再补为站内链接。
