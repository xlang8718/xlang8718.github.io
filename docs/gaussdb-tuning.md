# ⑥ GaussDB 性能调优指南

> **本文是「GaussDB」运维系列的第 ⑥ 篇」。分布式版调优的第一杠杆是**消除不必要的数据 shuffle**：让 SQL 能下推、让 JOIN 本地执行。官方 `Streaming` 算子的三种形态就是诊断入口，WDR 报告则是时间段负载的证据来源。依据华为云 GaussDB 分布式开发者指南、参考手册（WDR）与工具指南。
>
> 参考：[GaussDB 分布式 Streaming 算子](https://support.huaweicloud.com/distributed-devg-v8-gaussdb/gaussdb-42-1616.html) · [GaussDB 分布式 WDR](https://support.huaweicloud.com/intl/ar-mena/distributed-ref-v10-gaussdb/gaussdb-08-1719.html) · [GaussDB 工具指南](https://support.huaweicloud.com/intl/en-us/tg-gaussdb-cent-v2/tg-gaussdb-cent-v2-pdf.pdf)
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [② 业务对接规范](/gaussdb-business) · [③ 日常操作速查](/gaussdb-daily-ops) · [④ 监控告警建设](/gaussdb-alerting) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🧭 调优优先级

```text
   第 1 层  分布键 / 复制表 / 数据倾斜治理      ← 收益最大，上线前定
   第 2 层  SQL 改写 / 索引 / 统计信息          ← 日常最常做
   第 3 层  执行计划下推 / WDR 等待事件分析
   第 4 层  CN 负载均衡 / 连接池 / 资源
   第 5 层  GUC 参数 / 硬件                    ← 最后动，一次只改一个
```

| 层 | 判断依据 |
| :--- | :--- |
| 1 | 执行计划里 `REDISTRIBUTE` / `BROADCAST` 出现频率、各 DN 行数差异 |
| 2 | 慢 SQL Top N（按总消耗排序）、`EXPLAIN` 估算 vs 实际行数 |
| 3 | WDR 的 Top 10 Events by Total Wait Time、Wait Classes、Time Model、SQL Statistics |
| 4 | 各 CN 连接数与 CPU 是否均衡 |
| 5 | 前四层已排除，且有明确瓶颈证据 |

---

## 2. 🌊 第一层：读懂并治理 Streaming

官方定义：

| Streaming 形态 | 官方说明 | 治理方向 |
| :--- | :--- | :--- |
| `GATHER` | CN 从 DN 收集数据 | 正常收尾算子，无需消除 |
| `REDISTRIBUTE` | DN 按选定列把数据重分布到所有 DN | 关联键与分布键不一致 → 统一分布键/字段类型 |
| `BROADCAST` | 当前 DN 的数据广播给其他所有 DN | 被广播表大 → 小维表改 `REPLICATION` 或改写 JOIN |

```sql
-- 官方示例：非分布键关联产生 BROADCAST
EXPLAIN SELECT * FROM t1, t2 WHERE t1.c2 = t2.c2;
-- Streaming (type: GATHER)
--   -> Hash Join
--        Hash Cond: (t1.c2 = t2.c2)
--        -> Streaming(type: BROADCAST)
--             -> Seq Scan on t1
--        -> Hash
--             -> Seq Scan on t2

-- 期望形态：两表用同构分布键，计划可下推到各 DN 本地执行
CREATE TABLE t_order  (...) DISTRIBUTE BY HASH(user_id);
CREATE TABLE t_detail (...) DISTRIBUTE BY HASH(user_id);
```

**分布键治理清单：**

| 准则 | 说明 |
| :--- | :--- |
| 高频点查/更新带分布键等值条件 | CN 可定位目标 DN |
| 高频 JOIN 两表分布键同构 | 字段类型、长度、字符集、Collation 严格一致，否则优化器仍可能判定分布不一致并重分布 |
| 小维表用 `DISTRIBUTE BY REPLICATION` | 消灭跨节点 BROADCAST（官方开发者指南与工程实践一致） |
| Hash 分布表主键/唯一索引必须包含分布键 | 官方硬性规则（①②） |
| 分布键离散度要高 | 避免少数 DN 成为热点 |
| 避免常量等值过滤列单独做分布键 | 剪枝后扫描集中到部分 DN |

**倾斜检测（示意，函数/视图名以随版本官方文档为准）：**

```sql
-- 按 DN 统计行数，观察最大/最小差异（结构示意）
SELECT <NODE_ID>, COUNT(*) AS ROW_CNT
  FROM <BIG_TABLE>
 GROUP BY <NODE_ID>
 ORDER BY ROW_CNT DESC;
```

> 📌 官方与开发者资料都提到可用 `table_skewness()` 一类函数查数据分布；不同版本函数名、参数与视图名有差异，**以实例所对应版本的官方文档核对**后再写进脚本。

---

## 3. ✍️ 第二层：SQL、索引与统计信息

```sql
-- 诊断计划（是否带 ANALYZE / BUFFERS 按版本与窗口评估）
EXPLAIN SELECT ... FROM <T> WHERE <DIST_KEY> = <VALUE>;
EXPLAIN (ANALYZE, BUFFERS) SELECT ... ;   -- 真实执行，注意生产窗口影响

-- 导入 / 大批量变更后重新收集统计信息（命令以随版本官方文档为准）
ANALYZE <SCHEMA>.<TABLE>;
```

| 问题 | 表现 | 优化 |
| :--- | :--- | :--- |
| SQL 不带分布键 | 全 DN 扫描 / GATHER 汇聚 | 补分布键条件 |
| 关联字段类型不同构 | 意外 `REDISTRIBUTE` | 统一字段定义 |
| 隐式类型转换 | 索引不可用 | 参数与列类型对齐 |
| 前导模糊匹配 | 索引失效 | 改写或全文检索方案 |
| 大分页 OFFSET | 越翻越慢 | 基于有序键的游标分页 |
| 高频小 SQL | 单次快但总量大 | 合并、缓存、减少往返 |
| 统计信息过期 | 估算行数与实际差距大 | `ANALYZE` |
| 跨 DN 大事务 | GTM 与锁开销放大 | 拆批、事务内尽量同分片 |

> ⚠️ **优先按总消耗排序**：WDR 的 SQL Statistics 按总时间、平均时间、CPU 时间、锁时间、执行次数、逻辑/物理读等维度统计。单次最慢的那条 SQL，往往不是压垮系统的那条。

---

## 4. 📊 第三层：WDR 驱动的时间段分析

官方 WDR 报告项目：

| 段落 | 调优用途 |
| :--- | :--- |
| Database Stat / Load Profile | 负载强度、事务与读写量趋势 |
| Instance Efficiency Percentages | 缓存命中率（对应 `CheckBPHitRatio` 95% 阈值） |
| Top 10 Events by Total Wait Time / Wait Classes | **定位瓶颈类别**（I/O / 锁 / 网络 / CPU） |
| Time Model | 数据库操作时间分布 |
| SQL Statistics / SQL Detail | Top SQL 与 SQL 文本、执行计划 |
| Wait Events / Cache IO Stats | 等待事件明细、用户表与索引 I/O |
| Host CPU / IO Profile / Memory Statistics | 主机资源 |
| Configuration settings | 参数基线（对比漂移） |
| Utility status / Object stats | 复制槽、checkpoint、对象维度统计 |

```text
WDR 使用注意（官方）
- 集群级报告只能在集群模式查看
- Load Profile、Top 10 Events、Wait Classes、Host CPU、IO Profile 等项目
  只能在「非数据库级」WDR 中查看
→ 采集任务要按需要的报告类型生成，否则拿不到对应段落
```

---

## 5. ⚖️ 第四层：CN 均衡、连接池与资源

| 手段 | 说明 |
| :--- | :--- |
| 多 CN + 负载均衡 | 官方资料明确点出「单 CN 打满、其余 CN 空闲」是常见问题 |
| 连接池预算 | 应用实例数 × 池上限 ≤ CN 能力；参考 `ROLCONNLIMIT` / `DATCONNLIMIT` |
| 会话治理 | `PG_STAT_ACTIVITY` 看活跃会话，`PG_THREAD_WAIT_STATUS` 看等待 |
| 读写分离 | 用备机资源分担只读，但写后读必须走主链路（②） |
| 资源隔离 | 分析类大查询与交易链路分开，避免挤占 |

```sql
-- 会话与等待（工具指南示例）
SELECT COUNT(*) FROM PG_STAT_ACTIVITY WHERE STATE <> 'idle';
SELECT COUNT(*) FROM dv_sessions;
SELECT * FROM PG_THREAD_WAIT_STATUS LIMIT 50;
```

---

## 6. ⚙️ 第五层：GUC 参数与变更纪律

```bash
# 改前记录原值，确认生效方式（示意）
gs_guc check -D <DATADIR> -c "<PARAM>"
# 改后复核
SHOW <PARAM>;
SELECT NAME, SETTING, CONTEXT FROM PG_SETTINGS WHERE NAME = '<PARAM>';
```

| 类别 | 代表参数（以随版本官方文档为准） | 原则 |
| :--- | :--- | :--- |
| 连接 | `max_connections` 等 | 与连接池预算联动 |
| 内存 | `shared_buffers` / `work_mem` 等 | 先保证 OS 余量，避免 swap |
| 分布式执行 | 下推 / Stream 相关 GUC | 优先改 SQL 与分布键 |
| 默认分布方式 | `default_distribution_mode` 一类 | 建表规范优先于改默认值 |
| 慢 SQL / 日志 | 慢 SQL 阈值、日志参数 | 诊断窗口调整，用完恢复 |

```text
变更纪律
1. 前四层已排除，有明确证据（WDR / EXPLAIN / 检查项）
2. 记录原值 → 一次只改一个 → 同口径压测对比 → 无效即回滚
3. 所有 CN / DN 一致变更，避免切换后行为不一致
4. 关联变更单，升级/导入窗口设告警静默（④）
```

> ⚠️ 部分版本/社区资料会提到「SQL Bypass / 快速下发」类会话参数用于高频点查直通 DN。这类能力**参数名、适用范围与开关方式随版本差异很大**，务必以实例所对应版本的华为云官方文档核对后再使用，本文不固化社区资料里的参数值。

---

## 7. 📊 压测与验证闭环

```text
1. 基线：WDR + 同口径压测，记录 QPS / P95 / P99 / CPU / I/O /
         Streaming 计划占比 / 慢 SQL 数 / 各 DN 行数分布
2. 一次只改一个变量
3. EXPLAIN 复核计划是否消除 REDISTRIBUTE / BROADCAST
4. WDR 前后对比，重点看 Top 10 Events 与 SQL Statistics
5. 无效或负收益立即回滚到记录的原值
6. 主备切换后再测一次新主，避免「只在原主快」
7. 结论写入 ⑦ 月度基线，并更新 ④ 告警阈值
```

---

## 8. ⚠️ 常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 一上来调 GUC | 先看 Streaming 计划与分布键 |
| 只看单次最慢 SQL | 按总消耗排序（WDR SQL Statistics） |
| 关联字段类型不同构 | 上线评审硬检查 |
| 小维表没用 `REPLICATION` | 持续 BROADCAST 打网络 |
| 扩容当万能药 | 先确认是否分布键倾斜 |
| 忽略 WDR 报告类型限制 | 集群级/非数据库级段落分开生成 |
| 只在原主压测 | 切换后复测新主 |
| 导入后不收集统计信息 | `ANALYZE` 后复核计划 |
| 照搬社区 Bypass 参数 | 以对应版本官方文档核对 |

---

## 9. 📚 官方依据与边界

- Streaming 三形态与官方 EXPLAIN 示例、分布与下推：华为云《GaussDB 分布式开发者指南》。
- WDR 报告项目清单、「集群级报告只能集群模式查看」「部分项目只在非数据库级 WDR 可见」：华为云《GaussDB 分布式参考手册》WDR 章节。
- `PG_STAT_ACTIVITY` / `dv_sessions` / `PG_THREAD_WAIT_STATUS` / `PG_ROLES` / `PG_DATABASE` 查询示例、`gs_guc` 与 GUC 生效方式：华为云《GaussDB 工具指南》。
- `CheckBPHitRatio`（95%）、`CheckWorkloadTrx`（1%）、`CheckSlowQueryLog`、`CheckVacuumStatus`（30 分钟）等：GaussDB / HCS `gs_check` 检查项文档。
- **分布 DDL 语法、倾斜检测函数签名、GUC 参数名、WDR 生成命令随版本演进**，以实例所对应版本的华为云官方文档为准；本文 SQL 均为结构示意，不固化社区资料中的参数取值。
