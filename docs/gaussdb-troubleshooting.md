# ⑤ GaussDB 故障处理手册

> **本文是「GaussDB」运维系列的第 ⑤ 篇」，按「接入层 → CN → DN/GTM/CM → SQL → 主机/存储」逐层定界。官方工具指南已经点名了几类高频连接故障（5 分钟超时、`Connection reset by peer`、GSS 认证），照着排查比盲目重启有效得多。依据华为云 GaussDB 工具指南、`gs_check` 检查项文档与 openGauss 工具文档。
>
> 参考：[GaussDB 工具指南（gsql 故障提示）](https://support.huaweicloud.com/intl/en-us/tg-gaussdb-cent-v2/tg-gaussdb-cent-v2-pdf.pdf) · [GaussDB / HCS gs_check 检查项](https://doc.hcs.huawei.com/en-us/rf-cent/gaussdb/gaussdb-38-0911.html) · [GaussDB 分布式 Streaming 算子](https://support.huaweicloud.com/distributed-devg-v8-gaussdb/gaussdb-42-1616.html)
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [② 业务对接规范](/gaussdb-business) · [③ 日常操作速查](/gaussdb-daily-ops) · [④ 监控告警建设](/gaussdb-alerting) · [⑥ 性能调优指南](/gaussdb-tuning) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🧭 逐层定界路径

```text
应用报障
 ├─ 接入层：VIP/端口/连接池/驱动版本/认证方式
 ├─ CN 层：所有 CN 在线？是否单 CN 打满？是否计划内切换？
 ├─ 集群层：gs_om 状态、DN 主备、GTM、CM、非计划切换事件
 ├─ SQL 层：慢 SQL、锁等待、是否出现意外 Streaming 计划
 ├─ 主机/存储层：数据目录/日志目录使用率、丢包、I/O、端口
 └─ 运维保障：备份是否可用、gs_check 是否有 NG/WARNING/ERROR
```

> ⚠️ **第一条纪律：先取证再重启**。重启会抹掉 `PG_STAT_ACTIVITY`、`PG_THREAD_WAIT_STATUS`、锁链等第一现场。

---

## 2. 🔍 症状速查表

| 症状 | 优先怀疑 | 首个取证动作 |
| :--- | :--- | :--- |
| `gsql: wait ... timeout expired` | `-h` / `-p` 主机端口写错或网络故障 | 核对 CN VIP 与端口、连通性 |
| `Connection reset by peer` | 数据目录 / `server.key.cipher` 权限被篡改 | 对照正常实例核对文件权限 |
| `GSS authentication method is not allowed` | 认证方式设为 `gss` 但无法认证客户端 | 按官方指引改 `sha256` 重试 |
| 连接被拒 / 连接池耗尽 | 活跃会话达到上限 | `PG_STAT_ACTIVITY` / `ROLCONNLIMIT` / `DATCONNLIMIT` |
| 业务整体变慢 | 慢 SQL、锁等待、Streaming 计划退化 | `PG_THREAD_WAIT_STATUS` + `EXPLAIN` |
| 写入失败 / 实例异常 | 数据或日志目录 ≥ 90% | `df -h` + `CheckDataDiskUsage` / `CheckLogDiskUsage` |
| 集群状态不一致 | 主备切换、节点文件漂移 | `gs_om -t status` + `CheckIntegrity` |
| 网络抖动 / 切换失败 | 丢包率 > 1% | `CheckNetWorkDrop` |
| 表膨胀 / 清理不动 | 长事务阻塞 autovacuum | `CheckVacuumStatus` + 长事务会话 |

---

## 3. 🩺 场景一：连接失败（官方点名的三类）

| 官方提示 | 官方解释 | 处置 |
| :--- | :--- | :--- |
| `gsql: wait xxx.xxx.xxx.xxx:xxxx timeout expired` | gsql 发起连接时有 **5 分钟**超时；一般由 `-h` / `-p` 指定的主机与端口不正确导致，偶发为网络故障 | 核对 CN VIP、端口、路由与防火墙；不要先重启集群 |
| `gsql: could not receive data from server: Connection reset by peer.` | 检查 DN 日志是否出现 `FATAL: cipher file ".../server.key.cipher" has group or world access`；常由数据目录或密钥文件权限被篡改引起 | 对照正常实例修正目录/密钥文件权限，勿直接改认证配置 |
| `gsql: FATAL: GSS authentication method is not allowed ...` | 目标 DN 的认证方式设为 `gss`，但该算法无法认证客户端 | 按官方指引改为 `sha256` 后重试 |

```bash
# 接入层取证（示意，口令由环境注入）
gsql -h <CN_VIP> -p <PORT> -d <DATABASE> -U <APP_USER> -W '<PASSWORD_FROM_ENV>'
ss -lntp | grep <PORT>
ping -c 3 <CN_VIP>

# 集群状态
gs_om -t status
```

```sql
-- 会话上限核对（工具指南示例）
SELECT ROLNAME, ROLCONNLIMIT FROM PG_ROLES WHERE ROLNAME = '<APP_USER>';
SELECT DATNAME, DATCONNLIMIT FROM PG_DATABASE WHERE DATNAME = '<DATABASE>';
SELECT COUNT(*) FROM PG_STAT_ACTIVITY;
SELECT COUNT(*) FROM dv_sessions;
```

> ⚠️ 官方工具指南明确：**不要修改 `pg_hba.conf` 里数据库主机的配置**，否则可能导致数据库故障。认证问题按官方指引处理，不要顺手改一堆主机条目。另：官方建议业务应用**部署在数据库之外**，升级等运维操作期间也应避免在数据库内运行业务程序（避免 .so/二进制替换触发 core dump）。

---

## 4. 🩺 场景二：集群状态异常

```bash
gs_om -t status --detail
gs_check -e health
gs_check -e inspect
```

| 现象 | 排查点 |
| :--- | :--- |
| 某 CN 状态异常 | 先由负载均衡摘除该 CN，确认其余 CN 承载正常 |
| DN 主备异常 / wait 状态 | `CheckDnWait`、CM 日志、主备同步 |
| 节点文件不一致 | `CheckIntegrity`（各节点 sha256 值一致才通过） |
| 非计划切换 | 关联变更单；无变更单即 P1，保留切换日志与 WDR |
| 丢包 > 1% | `CheckNetWorkDrop`；MTU 不一致也会让 `gs_check` 变慢甚至无响应 |

> 📌 openGauss 官方 `gs_check` 文档有一条容易被忽略的提示：**各节点 MTU 值不一致时，检查可能很慢或失败无响应**；即使 MTU 相同，交换机不支持该 MTU 也会引发通信问题。网络类故障先查 MTU。

---

## 5. 🩺 场景三：空间与清理类故障

| 检查项 | 官方判定 | 处置 |
| :--- | :--- | :--- |
| `CheckDataDiskUsage` | DN 数据目录 < 90% 才通过 | 备份后清理/扩容，禁止直接删数据文件 |
| `CheckLogDiskUsage` | 日志目录 < 90% 才通过 | 日志轮转归档后清理，保留审计要求天数 |
| `CheckVacuumStatus` | 最近 30 分钟无 autovacuum 日志则不通过 | 定位阻塞的长事务会话，评估结束后复核 |
| `CheckBPHitRatio` | 缓冲池命中率 > 95% | 结合 WDR 与 SQL 调优（⑥），不是先加内存 |
| `CheckWorkloadTrx` | 事务回滚率 1% | 排查应用事务逻辑与冲突 |

```sql
-- 长事务 / 阻塞会话取证（示意，字段以随版本官方文档核对）
SELECT * FROM PG_STAT_ACTIVITY WHERE STATE <> 'idle' ORDER BY XACT_START NULLS LAST;
SELECT * FROM PG_THREAD_WAIT_STATUS LIMIT 50;
SELECT * FROM PG_LOCKS WHERE GRANTED = FALSE;
```

---

## 6. 🩺 场景四：性能突降与分布式计划退化

```sql
-- 官方示例：关联键不是分布键时的计划
EXPLAIN SELECT * FROM t1, t2 WHERE t1.c2 = t2.c2;
-- Streaming (type: GATHER)
--   -> Hash Join
--        -> Streaming(type: BROADCAST) → Seq Scan on t1
--        -> Hash → Seq Scan on t2
```

```text
排查顺序
1. 慢 SQL 分析 / WDR：新增 Top SQL、等待事件、Time Model
2. 是否出现意外 Streaming(type: REDISTRIBUTE / BROADCAST)
3. 关联字段类型/长度/字符集/Collation 是否同构（阻碍本地 Join）
4. 是否处于升级、导入、数据重分布窗口
5. 统计信息是否过期（导入/大批量变更后必收集，见 ⑥）
6. 单 CN 是否打满、其余 CN 空闲
7. 主机层：CPU / I/O / 丢包
```

| 根因 | 处置 |
| :--- | :--- |
| 分布键退化 | 改 SQL 带分布键；小维表改 `REPLICATION`；必要时调整分布键（⑥） |
| 关联字段类型不同构 | 统一字段定义，使本地 Join 成立 |
| 统计信息过期 | 重新收集统计信息 |
| 单 CN 打满 | 检查负载均衡策略，扩 CN |
| 长事务锁链 | 定位源头会话，修复应用事务边界 |
| 升级/导入抖动 | 关联变更单，设合理静默，用 WDR 前后对比 |

---

## 7. 🩺 场景五：备份恢复与数据风险（P0）

| 阶段 | 动作 |
| :--- | :--- |
| 立即 | 冻结可疑写入变更，保留现场 |
| 取证 | 备份时间点、`gs_dump` 日志、`gs_check` 结果、CM 切换日志、WDR |
| 定级 | 涉及数据一致性风险按 P0，通知业务与数据管理方 |
| 处置 | **按随版本官方备份恢复方案与厂商支持流程执行**，不凭社区资料自行改数据目录或强制拉起 |
| 验证 | 全量数据核对 + 应用回归 + `gs_om` 状态 + `CheckIntegrity` |
| 复盘 | 检查是否还原演练缺失、备份介质是否可靠 |

> ⚠️ 官方工具指南还提到一类特殊故障：运维（升级等）期间若在数据库内运行业务程序，可能因动态库/二进制文件被替换触发 **bus error → core dump**。运维窗口内严格禁止在数据库主机跑业务程序。

---

## 8. 📋 故障处置模板

```text
【故障编号】INC-<ID>
【发现时间 / 来源】告警 / 业务报障
【影响范围】集群 / 库 / CN / DN / 业务系统 / 读写影响面
【逐层定界】接入层 → CN → 集群 → SQL → 主机存储 → 运维保障，结论：
【关键取证】
  - gsql 报错原文（-h / -p / 认证方式已核对）：
  - gs_om -t status 输出：
  - PG_STAT_ACTIVITY / PG_THREAD_WAIT_STATUS / PG_LOCKS 关键片段：
  - gs_check 结果（检查项名 + OK/NG/WARNING/ERROR）：
  - 数据目录 / 日志目录使用率、丢包率：
  - 最近备份成功时间、最近 WDR 快照、关联变更单：
【处置时间线】逐条记录命令与回滚方案
【验证】应用连通性 / 集群状态 / CheckIntegrity / 业务回归
【根因与改进项】
【是否涉及认证配置或数据目录改动】是 / 否（是则必须 P0 复盘）
```

---

## 9. ⚠️ 常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 连接超时先重启集群 | 先核对 `-h` / `-p` 与 5 分钟超时语义 |
| 顺手改 `pg_hba.conf` 主机配置 | 官方明确禁止 |
| 忽略密钥文件权限 | `server.key.cipher` group/world 可读会导致连接重置 |
| 只判断 `gs_check NG` | `ERROR` 是检查未完成，要单独告警（④） |
| 网络抖动忽略 MTU | MTU 不一致会让检查变慢或无响应 |
| 性能下降先调参数 | 先看 Streaming 计划与统计信息（⑥） |
| 备份任务成功即当可恢复 | 定期还原演练（⑦） |
| 升级窗口内在数据库主机跑业务程序 | 严格禁止，避免 core dump |

---

## 10. 📚 官方依据与边界

- gsql 5 分钟连接超时、`Connection reset by peer` 与 `server.key.cipher` 权限、GSS/sha256 认证提示、`pg_hba.conf` 禁令、应用部署位置与运维期间 core dump 提示：华为云《GaussDB 工具指南》。
- 检查项判定（磁盘 90%、丢包 1%、缓冲命中 95%、回滚率 1%、autovacuum 30 分钟、`CheckDnWait`、`CheckIntegrity` sha256）：华为云 GaussDB / HCS `gs_check` 检查项文档。
- MTU 一致性与 OK/NG/WARNING/ERROR 状态：docs.opengauss.org `gs_check` 工具文档。
- Streaming 三形态与官方 EXPLAIN 示例：华为云《GaussDB 分布式开发者指南》。
- **视图字段、检查项名称、认证配置路径、日志路径随版本演进**，以实例所对应版本的华为云官方文档与厂商支持流程为准；本文地址、账号、口令均为占位符。
