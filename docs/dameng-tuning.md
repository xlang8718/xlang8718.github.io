# ⑥ 达梦 DM8 性能调优指南

> **本文是「达梦 DM8」运维系列的第 ⑥ 篇**，遵循官方《性能诊断》的方法论：**先建现场基线 → 系统资源 → 动态视图 → 跟踪日志 → AWR → 接口**，最后才动参数。官方明确「定位慢 SQL 是 SQL 优化第一步」，高频但单次不特别慢的 SQL，在高并发下往往比低频长 SQL 更该优先处理。
>
> 参考：[DM8 性能诊断](https://eco.dameng.com/document/dm/zh-cn/ops/performance-diagnosis.html) · [DM8 配置文件说明](https://eco.dameng.com/document/dm/zh-cn/pm/configuration-description.html) · [数据守护集群](https://eco.dameng.com/document/dm/zh-cn/start/dm-cluster.html)
>
> 相关阅读：[① 集群部署与高可用架构](/dameng-cluster) · [② 业务对接规范](/dameng-business) · [③ 日常操作速查](/dameng-daily-ops) · [④ 监控告警建设](/dameng-alerting) · [⑤ 故障处理手册](/dameng-troubleshooting) · [⑦ 巡检工作清单](/dameng-inspection)

---

## 1. 🧭 调优七步闭环

| 阶段 | 问题 | 核心证据 |
| :--- | :--- | :--- |
| 1 定义现象 | 慢在哪里、何时慢、影响范围 | 响应时间、QPS、会话数、业务峰值 |
| 2 看资源 | CPU / 内存 / I/O / 网络是否饱和 | `top` / `vmstat` / `sar` / `iostat` |
| 3 看数据库 | 会话、事务、锁、阻塞、慢 SQL | `V$SESSIONS` / `V$TRX` / `V$TRXWAIT` |
| 4 找 SQL | 谁最慢、谁最高频、计划哪里贵 | SQL 日志、`EXPLAIN` |
| 5 判断根因 | 索引、统计信息、连接方式、排序、临时表 | 执行计划 / `ET` / autotrace |
| 6 实施优化 | **一次只改一个变量**，保留回滚路径 | 参数 / SQL / 索引 / 架构 |
| 7 验证 | 同口径前后对比 | 压测 / 监控 / AWR |

> ⚠️ 第 6 步的「一次只改一个变量」是硬纪律。同时改 `dm.ini` 三个参数 + 加两个索引，即使变快了也说不清是哪个起作用，变慢了更没法回滚。

---

## 2. 📋 现场基线采集（官方标准项）

```bash
# 主机侧
cat /proc/cpuinfo
top
vmstat 1 5
iostat -x 1 5
sar -n DEV 1 5
free -m
df -h /dmdata /dmarch /dmbak
```

```sql
-- 数据库侧（官方《性能诊断》现场信息收集项）
SELECT * FROM V$VERSION;                 -- 版本
SELECT COUNT(*) FROM V$SESSIONS;           -- 会话数
SELECT COUNT(*) FROM V$TRX;                -- 事务数
SELECT * FROM V$TRXWAIT;                   -- 等待/阻塞
SELECT * FROM V$MEM_POOL;                  -- 内存池
SELECT NAME, VALUE FROM SYS.V$PARAMETER WHERE NAME IN ('ENABLE_MONITOR','SVR_LOG');
```

同步记录：架构（单机/主备/读写分离/DSC）、交易类型（OLTP/OLAP/混合）、库大小与大表/分区表、触发器/大字段/物化视图、热点表与热点 SQL、**近期业务与变更**。

---

## 3. 🔎 慢 SQL 定位三件套

```sql
-- ① 动态视图快查（需 ENABLE_MONITOR=1）
SELECT SQL_ID, SQL_TEXT, EXEC_TIME/1000 AS EXEC_SEC, FINISH_TIME, N_RUNS
  FROM V$LONG_EXEC_SQLS ORDER BY EXEC_TIME DESC;

-- 阈值与保留条数
SELECT SF_GET_LONG_TIME();                 -- 当前慢 SQL 阈值（毫秒）
CALL SP_SET_LONG_TIME(2000);              -- 调整为 2 秒
SELECT * FROM SYS.V$PARAMETER WHERE NAME LIKE 'LONG_EXEC_SQLS_CNT%';
```

```sql
-- ② SQL 跟踪日志（拿完整 SQL + 绑定变量 + 执行时间）
CALL SP_SET_PARA_VALUE(1, 'SVR_LOG', 1);
CALL SP_REFRESH_SVR_LOG_CONFIG();          -- 让 sqllog.ini 改动生效
-- 诊断窗口结束后关闭
CALL SP_SET_PARA_VALUE(1, 'SVR_LOG', 0);
```

```sql
-- ③ AWR 时间段负载报告
CALL SP_INIT_AWR_SYS(1);
SELECT SF_CHECK_AWR_SYS;
CALL DBMS_WORKLOAD_REPOSITORY.AWR_SET_INTERVAL(30);
SELECT SNAP_ID, END_INTERVAL_TIME FROM SYS.WRM$_SNAPSHOT;
CALL SYS.AWR_REPORT_HTML(<SNAP_BEGIN>, <SNAP_END>, '/home/dmdba/awr', 'awr_report.html');
```

| 手段 | 优势 | 限制 |
| :--- | :--- | :--- |
| `V$LONG_EXEC_SQLS` | 秒级快查 | 只留 1000 条、SQL 过长被截断、无绑定变量 |
| SQL 日志 `SVR_LOG` | 完整语句、参数、错误、耗时 | 全量开启有磁盘与性能开销，用完必须关 |
| AWR | 时间段负载、Top SQL、等待事件 | 需要先建快照，非实时 |

> 📌 **优先处理「总消耗」而非「单次最慢」**：`N_RUNS × 平均耗时` 最大的 SQL 往往才是压垮系统的那一个。AWR 的 SQL Statistics 正好按总时间/CPU/执行次数等维度排序。

---

## 4. 🧬 执行计划与真实计划

```sql
-- 预估计划（EXPLAIN 不真正执行 SQL，估算可能与真实有偏差）
EXPLAIN SELECT * FROM T_ORDER WHERE ORDER_ID = :id;

-- 真实执行计划（官方社区常用的 disql 手段，参数以随版本手册核对）
ALTER SESSION SET 'MONITOR_SQL_EXEC' = 1;
SET AUTOTRACE TRACE;

-- 从计划缓存找历史计划
SELECT CACHE_ITEM, SQLSTR FROM V$CACHEPLN WHERE UPPER(SQLSTR) LIKE '%T_ORDER%';

-- 执行计划算子对照
SELECT * FROM V$SQL_NODE_NAME;
```

**读计划的四个着眼点：**

| 着眼点 | 说明 |
| :--- | :--- |
| 估算行数 vs 实际行数 | 差距大通常意味着统计信息过期 |
| 全表扫描 | 是否缺索引、是否有隐式转换/函数包裹导致索引不可用 |
| 连接方式与顺序 | 大表驱动小表、Hash/Nested Loop 是否合适 |
| 排序/临时表/大字段 | 是否可改写 SQL 或调整排序相关资源 |

```sql
-- 统计信息收集（导入数据 / 大批量变更后必做）
CALL DBMS_STATS.GATHER_SCHEMA_STATS('<APP_SCHEMA>', 100, TRUE, 'FOR ALL COLUMNS SIZE AUTO');
CALL DBMS_STATS.GATHER_TABLE_STATS('<APP_SCHEMA>', '<BIG_TABLE>', NULL, 100, TRUE, 'FOR ALL COLUMNS SIZE AUTO');
```

---

## 5. 🗂️ SQL 与索引优化清单

| 问题 | 表现 | 优化方向 |
| :--- | :--- | :--- |
| 隐式类型转换 | 计划显示全表扫描 | 列与参数类型对齐（数字列别传字符串） |
| 列上套函数 | 索引不可用 | 改写为范围条件或函数索引（按版本评估） |
| 前导模糊匹配 | `%xxx` 无法走索引 | 改后缀匹配 / 全文检索方案 |
| 无选择性索引 | 优化器弃用 | 复合索引按选择性排序，删冗余索引 |
| 大分页 OFFSET | 越翻越慢 | 改为基于主键/有序键的游标分页 |
| 高频小 SQL | 单次快但总量巨大 | 合并/缓存/减少往返，优先于调参数 |
| 大事务 DML | 锁与 REDO 放大 | 分批提交，避开业务高峰 |

```sql
-- 复合索引示意（列顺序按选择性，示例表名占位）
CREATE INDEX IDX_ORDER_UID_CT ON T_ORDER(USER_ID, CREATE_TIME);
```

---

## 6. ⚙️ 参数与内存调优

| 类别 | 代表参数（以随版本官方手册为准） | 原则 |
| :--- | :--- | :--- |
| 内存池 / 缓冲 | 内存池、缓冲区类参数 | 先保证 OS 有足够余量，避免 swap |
| 排序 / 哈希 | 排序缓冲、哈希区类参数 | 只针对确认的排序/哈希瓶颈调整 |
| 并发 | 会话上限、工作线程类参数 | 与连接池上限联动核算 |
| 监控 | `ENABLE_MONITOR`、慢 SQL 阈值、保留条数 | 调优期间保持开启，结束后评估 |
| 归档 / REDO | 归档、日志文件大小与组数 | 太小导致频繁切换，太大拉长恢复时间 |
| 优化器 | 统计信息、计划缓存相关 | 优先收集统计信息，再考虑 Hint |

```sql
-- 改参数前先记录原值，确保可回滚
SELECT NAME, TYPE, VALUE, FILE_VALUE FROM SYS.V$PARAMETER WHERE NAME = '<PARAM>';
-- 静态参数需重启才生效，动态参数用 SP_SET_PARA_VALUE（作用域按手册核对）
CALL SP_SET_PARA_VALUE(1, '<PARAM>', <VALUE>);
```

> ⚠️ 参数调优的三条红线：① 不在未定位根因前调；② 不照搬「网上通用优化脚本」；③ 每次变更记录原值、生效范围（内存/文件/需重启）与回滚命令。主备环境还要确认备库同样调整，否则切换后性能突变。

---

## 7. 🏗️ 架构层优化

| 手段 | 适用 | 代价/风险 |
| :--- | :--- | :--- |
| 读写分离集群 | 只读查询占比高、实时性要求不高 | 备库重演存在时间差（官方明确），写后读必须走主库 |
| DMDSC | 需要更高可用与事务吞吐 | 共享存储是单点，需叠加数据守护做容灾（见 ①） |
| DMMPP | 分析型海量数据 | 与 OLTP 形态差异大，需单独设计 |
| 分区表 | 大表按时间/业务键管理 | 分区键与查询条件要匹配 |
| 缓存层 | 热点只读数据 | 引入一致性问题，需定义失效策略 |
| 连接池治理 | 连接数打满、短连接风暴 | 见 ② 业务对接 |

---

## 8. 📊 压测与验证

```text
1. 固定口径：同一数据集、同一并发、同一 SQL 集合、同一时长
2. 记录基线：QPS / P95 / P99 / CPU / IOPS / 会话数 / 慢 SQL 数 / AWR
3. 一次只改一个变量
4. 复测并与基线对比，保留 AWR 报告作为证据
5. 无效或负收益立即回滚到记录的原值
6. 主备环境：切换演练后再测一次新主库
```

---

## 9. ⚠️ 常见坑

| 坑 | 说明 |
| :--- | :--- |
| 只盯单次最慢 SQL | 高频中速 SQL 的总消耗往往更大 |
| `EXPLAIN` 当真实计划 | 它不执行 SQL，估算行数可能失真，用 autotrace / `ET` 复核 |
| 导入数据后不收集统计信息 | 优化器按旧分布生成计划 |
| 全量常开 `SVR_LOG` | 磁盘被日志打满，反而制造故障 |
| 同时改多个参数 | 无法归因、无法回滚 |
| 只调主库不调备库 | 切换后性能断崖 |
| 忽略 REDO/归档压力 | 大事务调优会让备库重演追不上 |

---

## 10. 📚 官方依据与边界

- 诊断五方向、现场基线收集项、`V$` 动态视图体系、慢 SQL / AWR / SQL 日志：达梦在线服务平台《DM8 性能诊断》。
- 参数类型与 `SP_SET_PARA_VALUE` 作用域、慢 SQL 阈值函数：《DM8 配置文件说明》、官方性能诊断资料。
- 备库重演时间差、DMDSC 共享存储单点：官方《数据守护集群》。
- `dm.ini` 具体参数名/默认值、AWR 系统包过程签名、`ET` 与 autotrace 细节**随版本演进**，以随版本交付的官方手册为准；本文不固化未经核对的取值。
