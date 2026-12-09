# ② MySQL 业务对接规范

> **本文是「MySQL」运维系列的第 ② 篇**，面向"业务应用要接 MySQL"：账号权限、认证插件、字符集、事务与 SQL 规范、连接池、读写分离一致性一次约定清楚。**多数线上数据库事故源于接入规范缺失：一个全权限账号、一条无索引 UPDATE、一个忘了提交的长事务**。依据 dev.mysql.com 官方 Reference Manual（Account Management / Charset / InnoDB Locking and Transaction Model / Optimizer）。
>
> 参考：[MySQL 8.0 账号管理](https://dev.mysql.com/doc/refman/8.0/en/account-management-statements.html) · [InnoDB 事务模型](https://dev.mysql.com/doc/refman/8.0/en/innodb-transaction-model.html) · [Online DDL](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl.html)
>
> 相关阅读：[① 主从部署与高可用选型](/mysql-cluster) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning)

---

## 1. 🧭 接入流程与责任分工

```text
业务提需求 → 库表设计评审（主键/索引/字符集/数据量）
  → 账号与授权 → 连接池/SQL 规范评审 → 压测与慢查询复核
  → 接入监控告警（见④）→ 灰度上线 → 验收与回滚预案
```

| 环节 | 负责人 | 产出 |
| :--- | :--- | :--- |
| 表结构设计 | 业务 + DBA | DDL 清单、索引设计、容量预估 |
| 账号/授权 | 运维 | 最小权限账号、网络白名单 |
| SQL 与事务 | 业务 | 慢 SQL 清单、事务边界、幂等方案 |
| 连接池 | 业务 | 池大小、超时、探活配置 |
| 变更 | 双方 | Online DDL 或变更窗口、回滚脚本 |

---

## 2. 🔐 账号与权限最小化

```sql
-- 应用账号：只授权目标库的 DML，不给 DDL、不给跨库权限
CREATE USER 'order_app'@'192.0.2.%' IDENTIFIED BY '<password>';
GRANT SELECT, INSERT, UPDATE, DELETE ON order_db.* TO 'order_app'@'192.0.2.%';

-- 只读账号（报表 / 数据抽取）
CREATE USER 'order_ro'@'192.0.2.%' IDENTIFIED BY '<password>';
GRANT SELECT ON order_db.* TO 'order_ro'@'192.0.2.%';

-- 迁移账号（仅变更窗口临时授予，用完回收）
CREATE ROLE IF NOT EXISTS 'migration_role';
GRANT ALTER, CREATE, DROP, INDEX ON order_db.* TO 'migration_role';
GRANT 'migration_role' TO 'dba_ops'@'192.0.2.%';
```

| 规则 | 说明 |
| :--- | :--- |
| 主机白名单 | 用具体网段，**禁止 `'user'@'%'`**；示例地址为 RFC5737 保留段，实际替换 |
| 权限分离 | 应用 / 只读 / 迁移 / 复制 各自独立账号 |
| 禁止授予 | `SUPER`、`FILE`、`SHUTDOWN`、`PROCESS`（除非运维需要）、`ALL PRIVILEGES` |
| 口令 | 由密钥系统注入，占位符 `<password>`；不进代码仓库、文档、命令行历史 |
| 定期复核 | 离职账号、临时授权、长期未使用账号（⑦月检） |

> ⚠️ **认证插件兼容坑**：MySQL **8.0.4 起默认 `caching_sha2_password`**。老版本 Connector/J、客户端库不支持会报 `Authentication plugin 'caching_sha2_password' cannot be loaded`。正解是**升级驱动**（Connector/J 8.0.x+），而不是全局退回旧插件。若必须临时兼容，可为单个账号显式指定 `mysql_native_password` 并记录风险（8.4 起该插件进一步收紧，按版本核对）。

### 连接串要点（示意）

```text
jdbc:mysql://db-primary.example.com:3306/order_db?useSSL=true&serverTimezone=Asia/Shanghai&characterEncoding=utf8mb4&connectTimeout=3000&socketTimeout=10000
```

> ⚠️ `allowPublicKeyRetrieval=true` 在不可信网络上会放大风险，仅在明确启用 TLS 且理解含义时使用；生产优先配置信任的 CA 证书。

---

## 3. 🔤 字符集与排序规则

| 项 | 8.0 默认 | 规范 |
| :--- | :--- | :--- |
| 字符集 | `utf8mb4` | 库/表/连接**显式声明**，不要依赖默认值 |
| 排序规则 | `utf8mb4_0900_ai_ci` | 大小写不敏感；需要区分大小写时显式选 `_as_cs` / `_bin` |
| `utf8` | 实为 `utf8mb3` 别名 | ❌ 禁止使用，无法存 emoji 与部分生僻字 |

```sql
CREATE DATABASE order_db
  DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;

CREATE TABLE t_order (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_no VARCHAR(64) NOT NULL,
  amount DECIMAL(18,2) NOT NULL,
  status TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_order_no (order_no),
  KEY idx_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
```

> 📌 从 5.7 迁移时排序规则从 `utf8mb4_general_ci` 变为 `utf8mb4_0900_ai_ci`，**唯一索引的比较语义可能变化**（如大小写、重音），迁移前需评估并做数据校验。

---

## 4. ⚛️ 事务与隔离级别

| 项 | 官方默认 / 建议 |
| :--- | :--- |
| 存储引擎 | **InnoDB**（支持事务、行锁、MVCC）；禁止 MyISAM |
| 隔离级别 | 默认 `REPEATABLE READ`；切换到 `READ COMMITTED` 会改变间隙锁行为，须评审 |
| `autocommit` | 默认 1；显式 `BEGIN ... COMMIT` 控制边界 |
| 长事务 | ❌ 禁止：撑大 undo、阻塞 purge、锁长期不释放（⑤⑥） |

```sql
-- 事务边界要短：不要在事务里做 RPC、文件 I/O、大批量循环
START TRANSACTION;
UPDATE t_order SET status = 2 WHERE order_no = 'ORD-10086';
INSERT INTO t_order_log (order_no, action) VALUES ('ORD-10086', 'PAID');
COMMIT;

-- 幂等写入：用唯一索引 + ON DUPLICATE KEY UPDATE，而不是"先查再插"
INSERT INTO t_order (order_no, amount) VALUES ('ORD-10086', 100.00)
  ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP(3);
```

| 锁相关参数 | 说明 |
| :--- | :--- |
| `innodb_lock_wait_timeout` | 行锁等待超时（默认 50s）；业务应设置合理超时并捕获死锁/超时异常重试 |
| `innodb_deadlock_detect` | 默认开启；高并发热点更新可评估关闭，但需配套短超时 |
| 死锁 | InnoDB 会自动回滚代价较小的事务；**业务必须捕获 1213 并重试** |

> ⚠️ "先 `SELECT` 判断不存在再 `INSERT`" 在并发下有竞态，必须用**唯一索引 + 幂等写法**。另外 `SELECT ... FOR UPDATE` 必须走索引，否则会锁住大范围甚至全表（⑤）。

---

## 5. 📐 SQL 与索引规范

| 规则 | 原因 |
| :--- | :--- |
| 每表必须有**显式主键**（建议自增 BIGINT 或有序业务键） | InnoDB 聚簇索引、MGR 冲突检测、复制效率都依赖它（①） |
| 禁止 `SELECT *` | 覆盖索引失效、网络与回表开销、表结构变更易出错 |
| `WHERE`/`ORDER BY`/`GROUP BY` 必须有可用索引 | 遵循**最左前缀**，用 `EXPLAIN` / `EXPLAIN ANALYZE` 验证（⑥） |
| 大批量 DML 分批 | 单事务更新几十万行会造成长事务、锁等待、主从延迟 |
| 分页避免深偏移 | `LIMIT 1000000,20` 改为基于游标/上次最大 id 的条件分页 |
| 禁止隐式类型转换 | `WHERE varchar_col = 123` 会导致索引失效 |
| 索引不是越多越好 | 每个索引都增加写成本与空间，按查询模式设计 |

```sql
-- 上线前必做：看真实执行计划（8.0.18+ 支持 EXPLAIN ANALYZE，会真实执行）
EXPLAIN ANALYZE
SELECT id, order_no, status FROM t_order
 WHERE status = 2 AND created_at >= '2026-12-01'
 ORDER BY created_at DESC LIMIT 20;
```

> ⚠️ `EXPLAIN ANALYZE` **会实际执行语句并输出真实耗时**，含写操作的语句不要在生产直接跑；用 `EXPLAIN FORMAT=JSON` 或只读副本做验证（⑥）。

---

## 6. 🔧 DDL 与 Online 变更

```sql
-- 明确指定算法与锁级别，失败就报错而不是悄悄锁表
ALTER TABLE t_order
  ADD COLUMN remark VARCHAR(255) NOT NULL DEFAULT '',
  ALGORITHM=INSTANT, LOCK=NONE;
```

| `ALGORITHM` | 含义 |
| :--- | :--- |
| `INSTANT` | 只改元数据，秒级（⚠️ 支持的操作类型与版本相关） |
| `INPLACE` | 不重建整表但可能需重建数据，期间允许 DML |
| `COPY` | 建临时表 + 拷贝，**长时间锁表**，生产禁止 |

> 📌 `pt-online-schema-change`、`gh-ost` 是 **Percona / GitHub 开源工具，非 MySQL 官方产品**；用于超大表变更时需评估触发器/负载与版本兼容性。任何 DDL 都要有**回滚脚本**与变更窗口，并在低峰执行。

---

## 7. 🔌 连接池与读写分离

```ini
# 连接池基线（以具体框架为准，此处为语义示意）
maximumPoolSize=30        # 不是越大越好：总连接数 = 实例数 × 池大小，必须小于 max_connections
minimumIdle=5
connectionTimeout=3000
idleTimeout=600000
maxLifetime=1800000       # 略小于 MySQL wait_timeout，避免拿到被服务端断开的连接
connectionTestQuery=SELECT 1
```

| 项 | 规范 |
| :--- | :--- |
| 池大小 | 按 `峰值并发 × 单请求持有时长` 估算，**全实例汇总连接数 < `max_connections` 并留余量给运维** |
| 超时 | 连接/读超时显式设置，且小于上游超时，避免级联阻塞 |
| 长连接保活 | `maxLifetime` < `wait_timeout`（⑥） |
| 读写分离 | 写后读、**事务内读**必须走主库；副本有延迟（④） |
| 重试 | 有限次数 + 退避，且只对幂等操作重试 |

> ⚠️ 副本默认异步复制，"刚写完立刻去从库查"可能读不到。业务要么走主库，要么显式容忍延迟，不要靠 `SELECT SLEEP(1)` 之类的土办法。

---

## 8. 📋 业务接入申请表（可填写模板）

```text
业务系统：____________  负责人：________  预估数据量：____ GB / 年增 ____ GB
峰值 QPS：读____ 写____  最大单表行数：________  是否需要分区表：□否 □是
库/字符集：________ / utf8mb4 + ____________  主键方案：________
账号：________@________  权限：□SELECT/INSERT/UPDATE/DELETE □只读 □临时DDL
驱动/连接池：____________  驱动版本是否支持 caching_sha2_password：□是 □否
事务边界：最长事务 ____ s  锁等待超时：____ s  死锁重试：□已实现
幂等方案：□唯一索引 □去重表 □其他____  读写分离：□否 □是（写后读走主库 □是）
上线前：□EXPLAIN 已复核 □慢查询基线已取 □DDL 回滚脚本 □监控接入（④）
评审结论：□通过 □驳回   评审人：______  日期：______
```

---

## 9. 🕳️ 常见坑速查

1. **全权限账号 + `'%'` 主机**：一次误操作或泄露就是全库风险。
2. **老驱动连 8.0 报认证失败**：`caching_sha2_password` 兼容性，正解是升级驱动（②①）。
3. **用 `utf8` 而非 `utf8mb4`**：emoji/生僻字写入报错或截断。
4. **无主键表**：MGR 写入被拒、复制与回放效率差（①）。
5. **"先查再插"不做唯一索引**：并发重复数据。
6. **事务里夹 RPC / 大批量循环**：长事务撑大 undo、锁不释放、主从延迟飙升（⑤）。
7. **连接池开到几百、多实例叠加**：打满 `max_connections`，连运维都连不上（⑤）。
8. **生产直接 `EXPLAIN ANALYZE` 写语句**：会真实执行，改用 `EXPLAIN FORMAT=JSON`。
9. **DDL 不指定 `ALGORITHM/LOCK`**：可能悄悄走 `COPY` 长时间锁表。
10. **写后立刻读从库**：异步复制下读到旧值，业务误判"数据丢了"。
