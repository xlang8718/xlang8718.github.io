# ⑥ PostgreSQL 性能调优指南

> **本文是「PostgreSQL」运维系列的第 ⑥ 篇**，讲内存、WAL/检查点、规划器成本、autovacuum 与 SQL 之间的取舍。**PostgreSQL 调优的第一收益永远来自 SQL 与索引，其次是正确的内存与检查点配置，而不是盲目把某个参数调大**。所有调整遵循「基线 → 单变量 → 复测 → 固化」闭环。依据 postgresql.org 官方文档（Resource Consumption / Write Ahead Log / Query Planning / Routine Vacuuming）。
>
> 参考：[Resource Consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html) · [Write Ahead Log](https://www.postgresql.org/docs/current/runtime-config-wal.html) · [Query Planning](https://www.postgresql.org/docs/current/runtime-config-query.html) · [Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html)
>
> 相关阅读：[① 集群部署与高可用选型](/postgresql-cluster) · [② 业务对接规范](/postgresql-business) · [③ 日常操作速查](/postgresql-daily-ops) · [④ 监控告警建设](/postgresql-alerting) · [⑤ 故障处理手册](/postgresql-troubleshooting) · [⑦ 巡检工作清单](/postgresql-inspection)

---

## 1. 🧭 调优优先级与闭环

```text
① SQL 与索引（pg_stat_statements TOP / EXPLAIN / 缺索引）      ← 收益最大
② 连接治理（连接池，避免连接数 × work_mem 撑爆内存）
③ 内存与检查点（shared_buffers / work_mem / WAL / checkpoint）
④ 规划器成本与统计（effective_cache_size / random_page_cost / ANALYZE）
⑤ autovacuum 与膨胀治理（防回卷、防表膨胀）
⑥ 存储与 OS（SSD、XFS、noatime、THP、CPU）
```

**闭环**：记录基线指标（TPS、P95 延迟、命中率、iowait）→ 一次只改一个变量 → 用相同负载压测复测 → 确认收益后写入配置并留档 → 无收益则回滚。

> ⚠️ 不要同时改多个参数。PostgreSQL 各层耦合明显（`shared_buffers` ↑ → 需 `max_wal_size` ↑ → 崩溃恢复时间 ↑；`work_mem` ↑ × 并发连接 → 内存可能翻倍），多变量一起改后无法归因，也难以回滚。

---

## 2. 🧠 内存参数

```ini
# postgresql.conf —— 示例值仅为起点，务必结合物理内存与负载压测
shared_buffers = 8GB            # 专用机建议物理内存的 25% 左右，通常不超过 40%；需重启
work_mem = 16MB                 # 单个排序/哈希操作上限，会话级、可并发多次使用
maintenance_work_mem = 512MB    # VACUUM / CREATE INDEX / 恢复转储用
autovacuum_work_mem = -1        # -1 表示沿用 maintenance_work_mem
effective_cache_size = 24GB     # 仅规划器估算用，不分配内存、不预留缓存
temp_buffers = 8MB              # 会话级临时表缓冲，默认 8MB
```

| 参数 | 官方默认 | 要点 |
| :--- | :--- | :--- |
| `shared_buffers` | 128MB | 专用机 ≥1GB 内存时官方建议从内存的 **25%** 起步；因还依赖 OS 缓存，超过 40% RAM 通常收益不增；调大往往需同步调大 `max_wal_size`；**仅启动时可设** |
| `work_mem` | 4MB | 是**每个操作**的上限而非每会话：复杂查询可并行多个排序/哈希，多个会话又并发，总内存可能是其数倍；哈希操作上限 = `work_mem × hash_mem_multiplier`（默认 2.0） |
| `maintenance_work_mem` | 64MB | 维护操作同一会话一次只做一个，可显著大于 `work_mem`；注意 `autovacuum_max_workers × 该值` 是可能的总占用 |
| `autovacuum_work_mem` | -1 | 默认 -1 表示用 `maintenance_work_mem`；仅配置文件/命令行可设 |
| `effective_cache_size` | 4GB | **纯估算参数**：影响索引/顺序扫描的倾向，不分配共享内存、不预留内核缓存；应考虑 shared_buffers + OS 页缓存中用于数据文件的部分 |
| `huge_pages` | — | 大页可减少 TLB 开销；官方提示 Linux 透明大页（THP）在部分版本反致性能下降，通常不鼓励依赖 THP |

> 📌 **命中率低先查全表扫描与缺索引，不要直接加大 `shared_buffers`**；把内存给满导致 swap，性能会断崖式下降。默认值与取值范围以随版本官方手册为准。

---

## 3. 📝 WAL 与检查点

```ini
# 写密集 OLTP 常见调整起点（值以压测为准）
max_wal_size = 4GB                  # 默认 1GB，软限制；两次自动 checkpoint 间允许 WAL 增长上限
min_wal_size = 512MB                # 默认 80MB，checkpoint 时回收保留的 WAL 下限
wal_buffers = -1                    # 默认 -1 = shared_buffers 的 1/32（约 3%），需重启
checkpoint_timeout = 15min          # 默认 5min，有效范围 30s~1day
checkpoint_completion_target = 0.9  # 默认 0.9，把 checkpoint 摊到间隔的 90% 时间
wal_compression = on                # 默认 off，压缩 full page images，省 WAL 但增 CPU
```

| 参数 | 官方默认 | 是否重启 | 取舍 |
| :--- | :--- | :--- | :--- |
| `max_wal_size` | 1GB | 否（配置文件/命令行） | 调大 → checkpoint 更稀疏、写抖动减少，但崩溃恢复时间变长；软限制，归档失败/大 `wal_keep_size` 时会突破 |
| `min_wal_size` | 80MB | 否 | 预留 WAL 应对批量峰值，避免频繁创建/删除段文件 |
| `wal_buffers` | -1 | **是** | 自动值通常合理；繁忙实例可设到几 MB，但因每次提交都会刷出，过大收益有限 |
| `checkpoint_timeout` | 5min | 否 | 调大 + 调大 `max_wal_size` 配合，减少 checkpoint 频率 |
| `checkpoint_completion_target` | 0.9 | 否 | 官方不推荐降低（会让 checkpoint 更集中、I/O 速率更高） |
| `wal_compression` | off | 否（超级用户可改） | 省 WAL/IO，增 CPU；需编译支持 zstd/lz4 时可选对应算法 |

> ⚠️ **放宽持久化需书面评估 RPO**：`synchronous_commit=off` 可提升吞吐，最近"已提交"事务可能在崩溃后丢失（但数据库状态等同于干净中止，不会不一致）；`fsync=off` 则完全不同——可能破坏数据库一致性，生产严禁。各值语义（`remote_apply`/`on`/`remote_write`/`local`/`off`）以随版本官方手册为准。

---

## 4. 🔍 SQL 与索引（第一收益）

```sql
-- 找整体最耗能语句（需 pg_stat_statements，见 ④）
SELECT queryid, left(query, 80) AS query, calls,
       round(total_exec_time::numeric, 1) AS total_ms,
       round(mean_exec_time::numeric, 2) AS mean_ms, rows
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;

-- 验证执行计划（只读建议在低峰执行）
EXPLAIN (ANALYZE, BUFFERS) SELECT ... ;

-- 统计信息：低使用索引、可能缺失的索引
SELECT relname, idx_scan FROM pg_stat_user_indexes ORDER BY idx_scan LIMIT 20;
```

| 手段 | 说明 |
| :--- | :--- |
| 复合索引 | 按查询条件与顺序设计，注意最左前缀与范围条件后的列 |
| 覆盖索引 / INCLUDE | 让索引-only scan 避免回表 |
| 部分索引 | 只索引高频子集（如 `WHERE status = 'active'`），减小体积 |
| 表达式索引 | 针对函数/表达式条件，避免对列包裹函数导致失效 |
| `ANALYZE` | 统计过期会让计划劣化；大批量导入后手动 `ANALYZE` |
| `default_statistics_target` | 默认 100，增大提升估算质量但延长 `ANALYZE`；可对特定列 `ALTER TABLE ... SET STATISTICS` |

> 📌 **索引不是越多越好**：每个索引都增加写放大与磁盘占用、拖慢 vacuum。删除前先观察一个完整业务周期（⑦周检复核），确认无性能回退再删。

---

## 5. 🎯 规划器成本常量

```ini
# 成本常量是相对值，只有相对大小有意义；改前先想清楚存储特性
seq_page_cost = 1.0         # 默认 1.0，顺序读页成本基准
random_page_cost = 4.0      # 默认 4.0，随机读页成本
effective_cache_size = 24GB # 缓存假设，越高越倾向索引扫描
cpu_tuple_cost = 0.01       # 默认 0.01，处理每行成本
```

| 场景 | 调整方向 | 理由 |
| :--- | :--- | :--- |
| SSD / 数据全在内存 | 适度降低 `random_page_cost`（可接近 `seq_page_cost`） | 随机读不再比顺序读贵很多 |
| 机械盘 / 随机读昂贵 | 调高 `random_page_cost` | 让索引扫描"显得更贵"，避免误选 |
| 数据库远小于内存 | 可令 `random_page_cost = seq_page_cost` | 全缓存时乱序访问无额外代价 |
| 高网络延迟存储 | 谨慎降低 | 官方提示网络附加存储延迟会降低随机的相对开销 |

> ⚠️ 官方明确：**没有确定成本常量理想值的方法**，仅基于少量实验调整非常危险。`enable_seqscan` / `enable_indexscan` 等开关是"粗略且临时"的手段——**无法彻底禁用顺序扫描**，生产不要长期关闭，应优先改成本常量、跑 `ANALYZE`、提高 `default_statistics_target`、或对特定列收集更多统计。

---

## 6. 🧹 autovacuum 与膨胀治理

```ini
autovacuum = on                        # 默认 on，且强烈建议开启
autovacuum_max_workers = 3             # 默认 3，并发 worker 数
autovacuum_naptime = 1min              # 默认 1min，launcher 启动 worker 的间隔
autovacuum_vacuum_scale_factor = 0.1   # 超大表可下调，让 vacuum 更早触发
autovacuum_analyze_scale_factor = 0.05
autovacuum_freeze_max_age = 200000000  # 默认 2 亿事务，防 XID 回卷强制 vacuum
log_autovacuum_min_duration = 0        # 记录 autovacuum 日志便于诊断
```

| 目标 | 手段 | 注意 |
| :--- | :--- | :--- |
| 大表死元组积压 | 下调该表的 `autovacuum_vacuum_scale_factor`（表级存储参数） | 全局改影响所有表，优先按表设置 |
| 只插表提前冻结 | 下调 `autovacuum_freeze_min_age` | 便于后续 aggressive vacuum 跳过页 |
| autovacuum 追不上 | 增 `autovacuum_max_workers` / 调 `autovacuum_work_mem` | 注意内存与 I/O 叠加 |
| 长事务卡住回收 | 查 `idle in transaction` 并终止（见 ⑤） | 根因不除，调参无效 |
| 分区父表统计 | 首次灌数及数据分布大变后手动 `ANALYZE` 父表 | autovacuum 不处理分区父表/外部表/临时表 |

> ⚠️ autovacuum 持 `SHARE UPDATE EXCLUSIVE` 锁；频繁执行与之冲突的命令（如手工 `ANALYZE`）可能让 autovacuum 永远无法完成。回卷防护触发的 vacuum 不会被中断（查询名以 `(to prevent wraparound)` 结尾），这类更不能人为干扰。参数默认值与 PG19 的评分机制以随版本官方手册为准。

---

## 7. 🔗 连接治理（PgBouncer）

```ini
# 应用 → PgBouncer → PostgreSQL：把大量短连接收敛为少量持久后端连接
[databases]
orderdb = host=192.0.2.10 port=5432 dbname=orderdb

[pgbouncer]
pool_mode = transaction     # session / transaction / statement 三模式
max_client_conn = 5000
default_pool_size = 50
```

| 模式 | 粒度和复用 | 适用 |
| :--- | :--- | :--- |
| `session` | 连接级复用，兼容最好 | 依赖会话状态（临时表、SET、预处理语句）的应用 |
| `transaction` | 事务级复用，复用率高 | 多数 Web 应用，需避免会话级状态 |
| `statement` | 语句级复用，最高复用 | 每条语句独立事务，兼容性要求最严 |

> ⚠️ 池化后 `pg_stat_activity` 看到的是 PgBouncer 的后端连接数，不是应用真实连接数；排查连接打满要看两端。会话级状态（如 `SET search_path`、临时表、advisory lock）在 `transaction` 模式下可能失效，接入前按 ② 逐项验证。

---

## 8. 🖥️ dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 参数来源 | 可用默认或宽松值试验 | 全部参数有基线记录与变更审批 |
| `shared_buffers` | 小内存起步即可 | 压测确定，留 OS 缓存与连接内存余量 |
| 持久化 | 可放宽 `synchronous_commit` 提速 | 默认 `on`，放宽需书面 RPO 评估 |
| `wal_compression` | 可关 | 写密集且 WAL 成为瓶颈时开 |
| autovacuum | 默认即可 | 必开、`log_autovacuum_min_duration=0`、按表调参 |
| 连接池 | 可选 | 必配，控制连接数 × work_mem 上限 |
| 变更方式 | 直接改配置重启 | 灰度/低峰，先备份配置，可回滚 |

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 调大 `shared_buffers` 后反而变慢 | 内存给满、OS 缓存不足、swap | 留足 OS 缓存，监控 swap |
| `work_mem` 调大后 OOM | 按"每操作数 × 并发"估算不足 | 按峰值并发反推上限，配合连接池 |
| 命中率低就加 buffer | 真实原因是全表扫描/缺索引 | 先查慢 SQL 与执行计划（④ + 第 4 节） |
| 成本常量改了没变化 | 只改一个、未 ANALYZE、统计过期 | 单变量 + 重新 ANALYZE + 复测 |
| 关闭 `enable_seqscan` 想强制索引 | 官方说明无法彻底禁用，且是临时手段 | 改成本常量/统计，勿长期关 |
| 检查点 I/O 抖动 | `max_wal_size` 太小、checkpoint 太频繁 | 调大 WAL 上限与超时，配合 completion_target |
| 开启 THP 后性能下降 | 透明大页在部分版本有副作用 | 评估关闭 THP，用显式 huge_pages |
| autovacuum 永不完成 | 频繁手工 `ANALYZE` 抢锁 | 降低冲突操作频率（见 ⑤） |

---

## 10. 📋 调优记录模板

```text
基线指标：TPS ____ / P95 延迟 ____ / 命中率 ____ / iowait ____ / WAL 产生量 ____
目标：____
本次变量：参数名 ____   旧值 ____   新值 ____   是否需重启 ____
生效方式：SELECT pg_reload_conf(); / 重启
复测结果：TPS ____ / P95 ____ / 命中率 ____ / iowait ____
结论：保留 / 回滚（原因 ____）
配置备份路径：____   审批人：____   时间：____
```

---

## 📚 参考来源与整理说明

- 官方文档：postgresql.org 的 *Resource Consumption / Write Ahead Log Configuration / Query Planning / Routine Vacuuming / pg_stat_statements*（访问日期：2026-12-21）。
- 所有参数名、默认值、单位、取值范围与语义**以随版本官方手册为准**；不同大版本差异（如 PG19 的 autovacuum 评分机制、成本常量默认值变化）请对照对应版本文档。
- 文中 IP 为 RFC5737 文档示例地址（192.0.2.x），主机、账号、库名均用占位符，口令统一用 `<...>` 占位，不含任何真实环境信息。
- 所有示例值均为**建议起点**，非普适最优值，必须结合现场负载压测确定；本系列 ⑦ 尚在整理，相关条目先以纯文本列出，待对应文章生成后再补为站内链接。
