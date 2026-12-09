# ② GaussDB 业务对接规范

> **本文是「GaussDB」运维系列的第 ② 篇」。数据库栈的 ② 完全适用：应用经 CN 接入，连接层与 SQL 写法直接决定分布式执行计划。GaussDB 对接的第一原则是**高频 SQL 带上分布键**，否则官网示例里的 `Streaming(type: BROADCAST)` 与 `REDISTRIBUTE` 会变成生产常态。依据华为云 GaussDB 分布式开发者/工具指南与 openGauss 官方文档。
>
> 参考：[GaussDB 分布式 Streaming 算子](https://support.huaweicloud.com/distributed-devg-v8-gaussdb/gaussdb-42-1616.html) · [GaussDB 工具指南（gsql 连接与会话）](https://support.huaweicloud.com/intl/en-us/tg-gaussdb-cent-v2/tg-gaussdb-cent-v2-pdf.pdf) · [openGauss 工具文档](https://docs.opengauss.org/zh/docs/7.0.0-RC3/tool_and_commandreference/gs_check.html)
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [③ 日常操作速查](/gaussdb-daily-ops) · [④ 监控告警建设](/gaussdb-alerting) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑥ 性能调优指南](/gaussdb-tuning) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🧭 对接前六项确认

| 项 | 必须确认 | 影响 |
| :--- | :--- | :--- |
| 形态与版本 | 分布式 / 集中式、实例版本号 | 文档分册、命令与参数差异 |
| 兼容模式 | 对应版本的 SQL 兼容特性 | 数据类型、函数、分页语法 |
| 分布键 | 每张高频表的 `DISTRIBUTE BY` 与复制表清单 | 能否单 DN 执行、能否本地 JOIN |
| 接入方式 | gsql / JDBC / ODBC / 负载均衡 VIP | 高可用能力与连接预算 |
| 认证方式 | `pg_hba.conf` 认证方法、口令策略 | 连不上时的首要排查点 |
| 字符集与排序规则 | 建库时确定 | JOIN 字段类型同构、索引比较 |

---

## 2. 🔌 接入层：连 CN，别连 DN

```text
应用
  │  JDBC / ODBC / gsql
  ▼
负载均衡 VIP ──► CN1  CN2  CN3 ...（多 CN 对等）
                     │  生成分布式执行计划
                     ▼
                   DN 分片（本地执行 / Streaming shuffle）
```

| 规则 | 说明 |
| :--- | :--- |
| 应用只连 CN | CN 对外提供接入；绕过 CN 会丢失分布式事务与结果汇总能力 |
| 多 CN + 负载均衡 | 避免「单 CN 打满、其余 CN 空闲」（官方资料明确点出这一常见现象） |
| 连接池预算 | 应用实例数 × 池上限 ≤ CN 连接能力余量；切换后重新核算 |
| 口令不入库 | 配置中心/密钥管理注入，禁止明文进 Git 与日志 |
| 认证方式核对 | 连不上时先看目标 DN 的认证配置，不要直接改数据库主机配置 |

```text
# 连接串结构示意（占位符，具体驱动/URL 格式以随版本官方文档为准）
jdbc:<VENDOR>://<VIP>:<PORT>/<DATABASE>
user=<APP_USER>
password=<PASSWORD_FROM_SECRET_MANAGER>
```

**gsql 连接常见官方故障提示（工具指南原文要点）：**

| 现象 | 官方解释 |
| :--- | :--- |
| `gsql: wait xxx.xxx.xxx.xxx:xxxx timeout expired` | 客户端连接有 **5 分钟**超时；一般由 `-h` / `-p` 指定的主机与端口不正确导致，偶发为网络故障 |
| `gsql: could not receive data from server: Connection reset by peer.` | 常由数据目录或密钥文件权限被篡改引起（如 `server.key.cipher` 有 group/world 权限），需对照正常实例修正权限 |
| `gsql: FATAL: GSS authentication method is not allowed ...` | 目标 DN 的认证方式设为 `gss`，但该算法无法认证客户端；改 `sha256` 后重试 |

> ⚠️ 官方工具指南明确提示：**不要修改 `pg_hba.conf` 里数据库主机的配置**，否则可能导致数据库故障；同时**建议把业务应用部署在数据库之外**，而不是部署在数据库主机内。这两条要写进对接规范。

---

## 3. 🗝️ 分布键：SQL 写法的地基

```sql
-- 官方示例：关联键不是分布键 → 需要 BROADCAST 广播
EXPLAIN SELECT * FROM t1, t2 WHERE t1.c2 = t2.c2;
-- Streaming (type: GATHER)
--   -> Hash Join
--        -> Streaming(type: BROADCAST) → Seq Scan on t1
--        -> Hash → Seq Scan on t2

-- 期望：关联键即分布键，计划可下推到各 DN 本地执行
CREATE TABLE t_order  (...) DISTRIBUTE BY HASH(user_id);
CREATE TABLE t_detail (...) DISTRIBUTE BY HASH(user_id);   -- 同构分布键
```

| 规范 | 原因 |
| :--- | :--- |
| 高频点查 / 更新带分布键等值条件 | CN 可定位目标 DN，避免全 DN 扫描 |
| 高频 JOIN 两表分布键**同构**（类型、长度、字符集、Collation 一致） | 本地 Join 成立，消除 `REDISTRIBUTE` |
| 小维表用 `DISTRIBUTE BY REPLICATION` | 消灭 `BROADCAST` 全量复制 |
| Hash 分布表的主键/唯一索引**必须包含分布键** | 官方硬性规则，否则 DDL 失败 |
| 跨 DN 唯一性需求 | 评估全局唯一约束的实现与代价，不默认全表加 |
| 避免大事务跨多 DN | 减少分布式事务与锁开销 |

> 📌 **写后读一致性**：分布式事务由 GTM 保证一致性，但业务若把读请求路由到延迟备机/只读实例，仍可能读到旧数据。强一致读走主链路，写后读不要依赖读写分离。

---

## 4. 🧬 SQL 兼容与对象迁移

| 迁移项 | 要点 |
| :--- | :--- |
| 分页 | 统一封装到数据访问层，避免各模块各写一套 |
| 序列 / 自增 | 核对分布式序列语义，别照搬单机自增假设 |
| 数据类型 | 关联字段的类型、长度、字符集、排序规则必须同构 |
| 存储过程 / 函数 | 逐对象编译验证，跨 DN 调用语义逐条测试 |
| 索引 | 名称、包含分布键、复合索引列顺序 |
| 视图 / 物化视图 | 依赖顺序与刷新策略 |
| 大对象 | 评估存储与备份开销 |

```sql
-- 导入后对象核对（示意，视图名以随版本官方文档核对）
SELECT COUNT(*) FROM PG_STAT_ACTIVITY WHERE DATNAME = '<DATABASE>';
SELECT DATNAME, DATCONNLIMIT FROM PG_DATABASE WHERE DATNAME = '<DATABASE>';
SELECT ROLNAME, ROLCONNLIMIT FROM PG_ROLES WHERE ROLNAME = '<APP_USER>';
```

> ⚠️ 迁移后必须**重新收集统计信息**（见 ⑥）。优化器按旧统计信息生成计划，是「迁移后数据库变慢」最常见的原因，而它常常被误判为数据库本身的性能问题。

---

## 5. 🧾 事务与会话

| 项 | 规范 |
| :--- | :--- |
| 事务边界 | 显式 `COMMIT` / `ROLLBACK`；禁止依赖连接关闭隐式提交 |
| 长事务 | 禁止事务内远程调用、文件 IO、人工等待；长事务阻塞 vacuum 与清理 |
| 会话连接上限 | 官方可用 `PG_ROLES.ROLCONNLIMIT` / `PG_DATABASE.DATCONNLIMIT` 查询（工具指南示例），应用侧按此设池上限 |
| 活跃会话 | `PG_STAT_ACTIVITY` / `dv_sessions` 用于排查连接泄漏（见 ③⑤） |
| 大事务 DML | 拆批提交，避免跨 DN 长事务放大 GTM 与锁开销 |

```java
// 事务边界示意（Java）
try (Connection conn = dataSource.getConnection()) {
    conn.setAutoCommit(false);
    // ... 业务 SQL，尽量带分布键 ...
    conn.commit();
} catch (SQLException e) {
    // 统一回滚并上报，禁止吞异常后复用连接
    throw e;
}
```

---

## 6. 🔐 安全与合规

| 项 | 做法 |
| :--- | :--- |
| 账号最小权限 | 应用账号只授所需 schema 权限，不给管理员角色 |
| 口令 | 密钥管理注入，定期轮换；日志中不得出现口令明文 |
| 认证配置 | 按官方工具指南核对认证方法；**不要改数据库主机的 `pg_hba.conf` 配置** |
| 密钥文件权限 | 关注 `server.key.cipher` 一类文件的权限，避免 group/world 可读（官方明确列为连接故障成因） |
| 审计 | 开启审计后评估性能与存储，审计表纳入巡检（⑦） |
| 应用部署位置 | 官方建议业务应用**部署在数据库之外** |

---

## 7. 🧪 上线前对接验收表

| 检查项 | 期望 | 不通过后果 |
| :--- | :--- | :--- |
| 多 CN + LB 接入 | 单 CN 故障自动切换 | 连接大量失败 |
| 高频 SQL 带分布键 | 计划无意外 Streaming shuffle | 延迟放大 |
| JOIN 字段同构 | 本地 Join 成立 | 隐式转换触发重分布 |
| 主键含分布键 | DDL 全部成功 | 建表失败 |
| 复制表覆盖小维表 | 消除 BROADCAST | 大表广播打满网络 |
| 写后读用例 | 走主链路 | 读到旧数据 |
| 连接池预算 | 全量并发 ≤ CN 余量 | 高峰连接拒绝 |
| 统计信息 | 导入后已重新收集 | 上线后慢 SQL |
| 口令与密钥 | 未出现在代码/日志/仓库 | 合规事故 |

---

## 8. 📚 官方依据与边界

- Streaming 三形态与 EXPLAIN 示例、分布键与下推：华为云帮助中心《GaussDB 分布式开发者指南》。
- gsql 5 分钟连接超时、`Connection reset by peer` 与密钥文件权限、GSS/sha256 认证提示、`pg_hba.conf` 与「应用部署在数据库之外」建议、`PG_ROLES` / `PG_DATABASE` / `PG_STAT_ACTIVITY` / `dv_sessions` 查询示例：华为云《GaussDB 工具指南》。
- **驱动类名、URL 格式、分布 DDL 语法、视图/系统函数签名随版本演进**，以实例所对应版本的华为云官方文档为准；本文 SQL 与连接串均为结构示意，主机、账号、口令全部占位。
