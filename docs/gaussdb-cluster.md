# ① GaussDB 分布式集群部署与架构

> **本文是「GaussDB」运维系列的第 ① 篇**，讲分布式形态的组件构成（CN / DN / GTM / CM / OM）、数据分布与 Streaming 算子、以及部署规划要点。依据华为云帮助中心 GaussDB 分布式版参考/开发者指南与 openGauss 官方工具文档（内核同源，工具链可互参，但**商用 GaussDB 以华为云对应版本文档为准**）。
>
> 参考：[GaussDB 分布式 Streaming 算子](https://support.huaweicloud.com/distributed-devg-v8-gaussdb/gaussdb-42-1616.html) · [GaussDB 分布式 WDR](https://support.huaweicloud.com/intl/ar-mena/distributed-ref-v10-gaussdb/gaussdb-08-1719.html) · [openGauss gs_check](https://docs.opengauss.org/zh/docs/7.0.0-RC3/tool_and_commandreference/gs_check.html)
>
> 相关阅读：[② 业务对接规范](/gaussdb-business) · [③ 日常操作速查](/gaussdb-daily-ops) · [④ 监控告警建设](/gaussdb-alerting) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑥ 性能调优指南](/gaussdb-tuning) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🧭 版本线与依据边界

| 形态 | 说明 | 文档来源 |
| :--- | :--- | :--- |
| **GaussDB 分布式** | 华为云商用分布式数据库，含 CN/DN/GTM/CM/OM | 华为云帮助中心「GaussDB / Reference (Distributed)」「Developer Guide (Distributed)」 |
| **GaussDB 集中式** | 华为云集中式形态 | 独立文档线，命令与分布式有差异 |
| **openGauss** | 开源内核，工具链 `gs_om` / `gs_check` / `gsql` 同源 | docs.opengauss.org |

> ⚠️ 华为云帮助中心按版本分册（如 `distributed-devg-v8`、`distributed-ref-v10`），**命令与参数随版本演进**。本文写的是跨版本稳定的结构与官方术语；具体取值一律以**当前实例对应版本的官方文档**核对。别把 openGauss 社区版参数原样套到商用 GaussDB 上。

---

## 2. 🧩 分布式组件构成

```text
应用
 │  gsql / JDBC / ODBC
 ▼
协调节点 CN（Coordinator Node）  ← 对外提供接入，解析 SQL、生成分布式计划、汇总结果
 │                │
 │   Streaming 算子：GATHER / REDISTRIBUTE / BROADCAST
 ▼                ▼
数据节点 DN（Data Node）      全局事务管理器 GTM
 本地存储与执行              全局事务与快照一致性
 ▲                ▲
 └──── 集群管理 CM ────┘   （Cluster Manager：主备、故障检测与切换）
 └──── 运维管理 OM ────┘   （Operation Manager：安装、启停、巡检、升级）
```

| 组件 | 职责 | 运维关注 |
| :--- | :--- | :--- |
| CN | 接收应用连接、SQL 解析与优化、生成分布式执行计划、下发 DN、结果汇总 | 多 CN 负载均衡；避免单 CN 打满 |
| DN | 数据最终存储与本地执行 | 分片数据分布、主备副本、数据倾斜 |
| GTM | 全局事务管理，保证分布式事务一致性 | 高可用与全局事务状态 |
| CM | 集群管理，负责状态检测与故障切换 | 主备角色、切换事件 |
| OM | 运维管理，提供 `gs_om` / `gs_check` 等工具入口 | 安装、启停、巡检、升级 |

---

## 3. 🗝️ 数据分布：分布键是第一设计决策

官方开发者指南说明：当 SQL 不能下推时，会优先生成**分布式执行计划**；`Streaming` 算子有三种形态，对应不同的数据 shuffle：

| Streaming 形态 | 官方说明 |
| :--- | :--- |
| `Streaming (type: GATHER)` | 协调节点从 DN 收集数据 |
| `Streaming (type: REDISTRIBUTE)` | DN 根据选定的列把数据重分布到所有 DN |
| `Streaming (type: BROADCAST)` | 把当前 DN 的数据广播给其他所有 DN |

```sql
-- 官方示例：非分布键关联会生成 BROADCAST + GATHER 计划
EXPLAIN SELECT * FROM t1, t2 WHERE t1.c2 = t2.c2;
-- QUERY PLAN
-- Streaming (type: GATHER)
--   -> Hash Join
--        Hash Cond: (t1.c2 = t2.c2)
--        -> Streaming(type: BROADCAST)
--             -> Seq Scan on t1
--        -> Hash
--             -> Seq Scan on t2
```

**分布方式（以随版本官方文档为准）：**

| 方式 | 适合 |
| :--- | :--- |
| `DISTRIBUTE BY HASH(col)` | 大表按高离散度列分布， Join 键与分布键一致时可本地执行 |
| `DISTRIBUTE BY REPLICATION` | 小维表复制到各 DN，消除跨节点广播 |
| `ROUNDROBIN` | 无合适分布列时的轮询分布 |

```sql
-- 建表示意（语法以随版本官方文档为准）
CREATE TABLE t_order (
  order_id BIGINT,
  user_id  BIGINT,
  amount   NUMERIC(18,2),
  PRIMARY KEY (user_id, order_id)
) DISTRIBUTE BY HASH(user_id);

-- 主键/唯一约束必须包含分布键（官方规则）
```

> 📌 **硬性规则**：指定 `DISTRIBUTE BY HASH` 时，**创建主键和唯一索引必须包含分布键**。评审阶段就要把这条写进建表规范，否则 DDL 直接失败。数据倾斜检测可用官方提供的 `table_skewness()` 一类函数，具体函数名与签名以对应版本文档核对（见 ⑥）。

---

## 4. 🏗️ 部署规划要点

```text
1. 定形态：分布式 / 集中式（本文以分布式为主干）
2. 定节点：
   - CN 数量与前置负载均衡（避免单 CN 打满）
   - DN 分片数与副本数、主备分离跨 AZ 部署
   - GTM / CM 的高可用部署
3. 定分布：每张业务表的分布键、复制表清单、数据倾斜基线
4. 定网络：CN↔DN 低时延链路、跨 AZ 复制带宽、MTU 一致性
5. 定 OS 基线：官方 gs_check 巡检项里列出的内核参数（见 ⑦）
6. 定备份：gs_dump / 物理备份 / 云上备份策略与异地留存
7. 定监控：云监控服务 + 慢 SQL + WDR 快照（见 ④）
8. 部署后：gs_om 查状态、gs_check 做安装/健康检查、验收切换演练
```

**官方 gs_check 场景（openGauss 文档，`-e` 参数）：**

| 场景 | 用途 |
| :--- | :--- |
| `inspect` | 例行巡检 |
| `upgrade` | 升级前检查 |
| `binary_upgrade` | 本地升级前检查 |
| `health` | 健康检查 |
| `install` | 安装相关检查 |

---

## 5. ✅ 部署验收速查

| 检查项 | 期望 | 手段 |
| :--- | :--- | :--- |
| 集群状态 | 全部 Normal / 可用 | `gs_om -t status`（示意，按版本文档核对） |
| 组件齐全 | CN / DN / GTM / CM / OM 均在线 | 集群状态输出 |
| 分布键合规 | 所有 Hash 分布表的主键/唯一约束含分布键 | DDL 复核 |
| 数据倾斜 | 各 DN 行数差异在可接受范围 | 倾斜检测函数（见 ⑥） |
| Streaming 计划 | 高频 SQL 无意外 REDISTRIBUTE/BROADCAST | `EXPLAIN` 抽审 |
| OS 参数 | 符合官方推荐值 | `gs_check -e install` / `gs_check -e inspect` |
| 备份可用 | 备份成功且已还原演练 | 见 ⑦ |
| 切换演练 | 主备切换 + 应用重连成功 | 见 ⑤⑦ |

---

## 6. 🔧 工具链（后续六篇会反复用到）

| 工具 | 用途 | 依据 |
| :--- | :--- | :--- |
| `gsql` | 官方命令行客户端 | GaussDB / openGauss 工具指南 |
| `gs_om` | 集群启停、状态查询 | 工具指南 |
| `gs_check` | 单项 `-i` / 场景 `-e` 巡检 | openGauss 工具文档 |
| `gs_guc` | GUC 参数设置与核对 | 工具指南 |
| `gs_ctl` / `cm_ctl` | 实例 / 集群管理 | 工具指南 |
| `gs_dump` / `gs_restore` | 逻辑备份恢复 | 工具指南 |
| `gs_loader` | 数据导入（把控制文件语法转为 COPY） | GaussDB 工具指南 |
| `gs_collector` | 日志与诊断信息收集 | 工具指南 |
| **WDR** | Workload Diagnosis Report，时间段负载诊断 | GaussDB 分布式参考手册 |

> 📌 WDR 报告内容（官方列表）：Database Stat、Load Profile、Instance Efficiency Percentages、Top 10 Events by Total Wait Time、Wait Classes by Total Wait Time、Host CPU、IO Profile、Memory Statistics、Time Model、SQL Statistics、Wait Events、Cache IO Stats、Utility status、Object stats、Configuration settings、SQL Detail。它是 ⑥ 调优与 ⑦ 月检的主要证据来源。

---

## 7. ⚠️ 部署阶段常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 照抄 openGauss 参数到商用 GaussDB | 以实例对应版本的华为云文档为准 |
| 主键不含分布键 | DDL 阶段就按官方规则校验 |
| 小维表没用复制表 | 高频 JOIN 会持续产生 BROADCAST |
| 只连单个 CN | 前置负载均衡 + 多 CN 接入（见 ②） |
| 不做安装前检查 | 先跑 `gs_check -e install` 类场景 |
| 忽略跨 AZ 带宽 | 复制链路会成为切换与同步瓶颈 |

---

## 8. 📚 官方依据与边界

- Streaming 三形态与官方 EXPLAIN 示例：华为云帮助中心《GaussDB 分布式开发者指南》Streaming 章节。
- WDR 报告项目清单：华为云帮助中心《GaussDB 分布式参考手册》WDR 章节。
- `gs_check` 场景（`inspect` / `upgrade` / `binary_upgrade` / `health` / `install`）与工具链：docs.opengauss.org 工具与命令参考。
- **组件名缩写、GUC 参数、分布 DDL 语法、gs_om 输出格式随版本演进**，以实例所对应版本的华为云官方文档为准；本文 SQL 为结构示意，不含真实主机与账号信息。
