# ② PostgreSQL 业务对接规范

> **本文是「PostgreSQL」运维系列的第 ② 篇**，面向「业务应用要接 PostgreSQL」：账号与认证、schema 与权限、事务与隔离、连接池、SQL 规范、监控接入，一次约定清楚。**多数线上数据库事故源于接入规范缺失：一个超级用户账号、一个忘了提交的长事务、一个无连接池的突发连接风暴**。依据 postgresql.org 官方文档（Client Authentication / Roles and Privileges / Transaction Isolation / libpq / SCRAM）。
>
> 参考：[Client Authentication](https://www.postgresql.org/docs/current/client-authentication.html) · [Database Roles and Privileges](https://www.postgresql.org/docs/current/ddl-priv.html) · [Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html) · [libpq connection strings](https://www.postgresql.org/docs/current/libpq-connect.html)
>
> 相关阅读：[① 集群部署与高可用选型](/postgresql-cluster) · [③ 日常操作速查](/postgresql-daily-ops) · [④ 监控告警建设](/postgresql-alerting) · [⑤ 故障处理手册](/postgresql-troubleshooting) · [⑥ 性能调优指南](/postgresql-tuning) · [⑦ 巡检工作清单](/postgresql-inspection)

---

## 1. 🧭 接入流程与责任分工

```text
业务提需求 → 库表设计评审（主键/索引/类型/数据量）
  → 账号与授权（最小权限）→ 认证与网络白名单 → 连接池/SQL 规范评审
  → 压测与慢查询复核 → 接入监控告警（见④）→ 灰度上线 → 验收与回滚预案
```

| 环节 | 负责人 | 产出 |
| :--- | :--- | :--- |
| 表结构设计 | 业务 + DBA | DDL 清单、索引设计、容量预估 |
| 账号/授权 | 运维 | 最小权限角色、网络白名单 |
| 认证方式 | 运维 | `pg_hba.conf` 规则、口令托管方案 |
| 连接池 | 业务/平台 | 池大小、超时、探活配置 |
| SQL 与事务 | 业务 | 慢 SQL 清单、事务边界、幂等方案 |
| 变更 | 双方 | 变更窗口、DDL 评审、回滚脚本 |

---

## 2. 🔐 账号与最小权限

PostgreSQL 用「角色（ROLE）」统一管理用户与组，`LOGIN` 属性决定能否登录；权限按「数据库 / schema / 表」逐层授予，遵循最小权限。

```sql
-- 业务应用账号：只给目标 schema 的 DML，不给 DDL、不给超级用户
CREATE ROLE order_app WITH LOGIN PASSWORD '<app_password>';
GRANT CONNECT ON DATABASE orderdb TO order_app;
GRANT USAGE ON SCHEMA orders TO order_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA orders TO order_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA orders TO order_app;

-- 只读账号（报表 / 数据抽取）
CREATE ROLE order_ro WITH LOGIN PASSWORD '<ro_password>';
GRANT CONNECT ON DATABASE orderdb TO order_ro;
GRANT USAGE ON SCHEMA orders TO order_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA orders TO order_ro;

-- 未来新建表的默认权限（否则新表应用账号无权访问）
ALTER DEFAULT PRIVILEGES IN SCHEMA orders
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO order_app;
```

> ⚠️ **不要给应用账号 `SUPERUSER` 或 `CREATEDB`**。需要建表时由 DBA 用专用迁移账号在变更窗口执行，或经评审后授予受限的 schema 所有权。权限变更后用 `test -c` 类连接测试验证，别凭记忆判断。

### 2.1 默认 `public` schema 收紧（PG15+ 重要变化）

从 PostgreSQL 15 起，`public` schema 的默认 CREATE 权限收紧，新建对象默认只有 owner 可写；旧版本里任何用户都能在 `public` 建表。

```sql
-- 建议：应用只用专用 schema，回收 public 的 CREATE
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

> 📌 具体默认权限与变化点随版本不同，**以随版本官方手册为准**。跨版本迁移应用前务必核对 schema 权限差异，避免「本地能建表、生产报权限不足」。

---

## 3. 🔑 认证与网络安全

PostgreSQL 支持多种认证方法，生产推荐 **SCRAM-SHA-256**（口令加盐哈希，优于已不安全的 `md5` 与明文 `trust`/`password`）。

```text
# pg_hba.conf：TYPE DATABASE USER ADDRESS METHOD
host    orderdb   order_app   192.0.2.0/24    scram-sha-256
hostssl all       all         203.0.113.0/24  scram-sha-256
local   all       all                          peer
```

```ini
# postgresql.conf：口令加密方式
password_encryption = scram-sha-256
```

```bash
# 客户端用 .pgpass 免交互提供口令，权限必须 600
# 格式：host:port:database:username:password
192.0.2.10:5432:orderdb:order_app:<app_password>
```

> ⚠️ 改 `password_encryption` 后，**旧 md5 口令不会自动升级**——用户需重新设置一次口令才会存为 SCRAM 哈希。生产关闭非 SSL 的 `host` 访问，仅放通 `hostssl`；`.pgpass` 权限设为 600，口令用密钥管理/环境变量注入，不要写进应用代码或版本库。密码一律用占位符，真实凭据请向密钥管理系统获取。

---

## 4. 🧵 事务与隔离级别

PostgreSQL 默认隔离级别是 **READ COMMITTED**；支持四种标准隔离级别，另有「可重复读 / 可串行化」应对不同一致性需求。

| 隔离级别 | 脏读 | 不可重复读 | 幻读 | 串行化异常 | 适用 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| READ COMMITTED（默认） | 避免 | 可能 | 可能 | 可能 | 通用 OLTP |
| REPEATABLE READ | 避免 | 避免 | 避免* | 可能 | 需一致快照的报表 |
| SERIALIZABLE | 避免 | 避免 | 避免 | 避免（SSI） | 强一致的金融场景 |

> \* PostgreSQL 的 REPEATABLE READ 在快照下通常不出现幻读，但可能出现串行化失败；语义细节**以随版本官方手册为准**。SERIALIZABLE 采用 SSI，遇到冲突会抛 `40001` 串行化失败，应用必须能重试。

```sql
-- 在事务内设置隔离级别（必须在事务开始后、第一条查询前）
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ;
SELECT ...;
COMMIT;

-- 显式只读事务（报表/导出，防止误写）
BEGIN READ ONLY;
```

> ⚠️ **长事务是头号隐患**：长事务会阻止 autovacuum 回收垃圾元组，导致表膨胀与性能劣化。务必为事务设置超时，并在应用侧保证「拿到连接 → 短事务 → 及时提交/回滚」。

```sql
-- 会话级兜底：空闲事务超时（防止应用 BEGIN 后忘记 COMMIT）
ALTER ROLE order_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE order_app SET statement_timeout = '30s';
```

---

## 5. 🔌 连接池接入

PostgreSQL 每个连接对应一个后端进程，连接开销大，**生产必须通过连接池复用连接**，不要每次请求新建连接。

| 方案 | 位置 | 适用 | 注意 |
| :--- | :--- | :--- | :--- |
| 应用内连接池（HikariCP / SQLAlchemy pool 等） | 应用侧 | 通用 | 池大小按 CPU/IO 评估，勿过大 |
| PgBouncer | 独立代理 | 多应用/高连接数 | transaction 模式不支持会话级特性 |
| Pgpool-II | 独立代理 | 读写分离/故障转移 | 配置复杂，注意健康检查 |

```text
# PgBouncer [databases] 片段示意（占位符）
[orderdb]
host = <pg-primary-host>   port = 5432   dbname = orderdb
```

> ⚠️ PgBouncer 的 **session / transaction / statement** 三种池模式语义不同：`transaction` 模式下会话级 `SET`、临时表、游标、预编译语句等会话状态不可用（需 `SET` 在事务内或在服务端强制）。选用前按应用的会话依赖评估，参数名与默认值以随版本官方手册为准。

**连接串示例（libpq / JDBC）**：

```text
# libpq 关键字形式（口令走 .pgpass，不写进串里）
host=<pg-primary-host> port=5432 dbname=orderdb user=order_app sslmode=verify-full

# JDBC URL
jdbc:postgresql://<pg-primary-host>:5432/orderdb?sslmode=verify-full
```

---

## 6. 📝 SQL 与对象规范

| 规范 | 做法 | 反例 |
| :--- | :--- | :--- |
| 主键 | 每表有主键；大表用 `bigint` 生成 | 无主键、UUID v4 随机主键致索引离散 |
| 时间字段 | 用 `timestamptz` 存绝对时间 | 用 `timestamp` 无时区致歧义 |
| 金额 | 用 `numeric` 或最小货币单位整数 | 用 `float`/`double` 致精度丢失 |
| 分页 | 深分页用游标 / keyset | `OFFSET 100000` 越翻越慢 |
| DDL | 变更窗口执行、先评审、可回滚 | 业务高峰期加字段/改类型 |
| 大批量写 | 分批 + 事务控制 | 单事务百万行致 WAL 膨胀与长事务 |

```sql
-- keyset 分页示例（避免深 OFFSET）
SELECT id, created_at FROM orders
WHERE created_at < :last_seen AND status = :st
ORDER BY created_at DESC LIMIT 50;
```

> ⚠️ 应用侧的「无索引 UPDATE / DELETE」会升级为全表扫描并持锁，是线上锁等待与慢查询的主要来源。上线前用 `EXPLAIN (ANALYZE, BUFFERS)` 复核关键 SQL；不固化未核实的执行计划，以实际数据分布为准。

---

## 7. 🧰 dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 账号 | 可用较宽权限便于调试 | 严格最小权限 + 只读账号分离 |
| 认证 | trust/密码可简化 | scram-sha-256 + hostssl + `.pgpass`/密钥管理 |
| 连接池 | 应用内小池即可 | 独立连接池 + 超时/探活/限流 |
| 事务超时 | 可放宽 | `statement_timeout` / `idle_in_transaction_session_timeout` 必配 |
| SSL | 可关 | `sslmode=verify-full` 校验证书 |
| DDL 变更 | 随意 | 评审 + 变更窗口 + 回滚脚本 |

---

## 8. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 应用账号连不上新库/新表 | 未授 `CONNECT`/`USAGE`，或缺 `ALTER DEFAULT PRIVILEGES` | 按第 2 节补齐授权与默认权限 |
| 升级后应用无法在 public 建表 | PG15+ public schema 权限收紧 | 用专用 schema，评审后显式授权 |
| md5 改 scram 后认证失败 | 旧口令仍是 md5 哈希 | 让用户重设一次口令触发 SCRAM 升级 |
| 偶发「too many clients」 | 无连接池 / 池过大 | 引入连接池，按后端进程数评估池大小 |
| 表持续膨胀、vacuum 追不上 | 长事务阻止回收 | 设空闲事务超时，排查未提交事务 |
| SERIALIZABLE 下报 40001 | SSI 检测到串行化冲突 | 应用实现带退避的重试 |

---

## 9. 📋 接入验收清单

- [ ] 应用账号非超级用户，仅最小权限，含默认权限设置
- [ ] 认证用 scram-sha-256，生产仅放通 SSL，口令走密钥管理/`.pgpass`（600）
- [ ] 应用经连接池接入，池大小与超时经压测验证
- [ ] 关键 SQL 经 `EXPLAIN` 复核，无全表扫描隐患
- [ ] `statement_timeout` / `idle_in_transaction_session_timeout` 已配置
- [ ] 事务边界清晰，有提交/回滚保障与幂等设计
- [ ] 只读账号与读写账号分离
- [ ] 监控告警已接入（见 ④）

---

## 📚 参考来源与整理说明

- 官方文档：postgresql.org 的 *Client Authentication / Database Roles and Privileges / Transaction Isolation / libpq / SCRAM-SHA-256 / ALTER DEFAULT PRIVILEGES*（访问日期：2026-12-19）。
- 所有参数名、默认值、隔离级别语义、认证方法、连接串语法**以随版本官方手册为准**；PG15+ 权限模型变化以对应版本文档核对。
- 文中 IP 均为 RFC5737 文档示例地址（192.0.2.x / 203.0.113.x），主机名为占位符，账号口令统一用 `<...>` 占位，不含任何真实环境信息。
- 本系列 ⑦ 尚在整理，相关条目先以纯文本列出，待对应文章生成后再补为站内链接。
