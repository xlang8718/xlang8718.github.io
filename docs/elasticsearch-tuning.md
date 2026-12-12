# ⑥ Elasticsearch 性能调优指南

> **本文是「Elasticsearch」运维系列的第 ⑥ 篇**，讲吞吐、延迟与资源之间的取舍。**Elasticsearch 的性能主要来自「少而大的分片 + 文件系统缓存 + 批量顺序写 + 段合并」，绝大多数"调优"其实是别把默认值用错、别让查询失控**。所有调整都遵循「先压测拿基线 → 单变量改动 → 复测对比 → 固化到配置管理」闭环。依据 Elastic 官方《Tune for indexing speed》《Tune for search speed》《Size your shards》与《High JVM memory pressure》文档，具体参数名、默认值与指标**以随版本官方手册为准**。
>
> 参考：[Tune for indexing speed](https://www.elastic.co/guide/en/elasticsearch/reference/current/tune-for-indexing-speed.html) · [Tune for search speed](https://www.elastic.co/guide/en/elasticsearch/reference/current/tune-for-search-speed.html) · [Size your shards](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/size-shards) · [Tune for disk usage](https://www.elastic.co/guide/en/elasticsearch/reference/current/tune-for-disk-usage.html)
>
> 相关阅读：[① 集群部署](/elasticsearch-cluster) · [② 业务对接](/elasticsearch-business) · [③ 日常操作](/elasticsearch-daily-ops) · [④ 监控告警](/elasticsearch-alerting) · [⑤ 故障处理](/elasticsearch-troubleshooting) · [⑦ 巡检预防](/elasticsearch-inspection)

---

## 1. 🧭 调优方法论与优先级

```text
建立基线（真实流量回放 + 压测，记录吞吐/P99/CPU/IO/heap）
  → 定位瓶颈层（分片设计 / JVM / 磁盘IO / 查询形态 / 客户端批量）
  → 单变量调整 → 复测 → 对比（吞吐↑? P99↓? 资源是否换得值）
  → 固化到声明式配置 → 纳入巡检基线（⑦）与告警阈值（④）
```

| 目标 | 优先调什么 | 不该先动什么 |
| :--- | :--- | :--- |
| 提写入吞吐 | bulk 批量大小与并发、`refresh_interval`、初始加载时关副本 | JVM 堆、强制刷盘 |
| 降查询延迟 | 分片大小与数量、缓存、查询改写、filesystem cache | 盲目加副本 |
| 降 JVM 压力 | 减分片/段、抑制昂贵聚合、减 fielddata | 一味调大堆 |
| 降磁盘占用 | 压缩、ILM 分层、source 控制、`_forcemerge` | 降低副本换空间（牺牲高可用） |

> ⚠️ **不要一次改三个参数**。Elasticsearch 各层强耦合（批量 ↑ → 内存压力 ↑ → 熔断器风险 ↑；堆 ↑ → 压缩指针失效 → GC 更久），多变量一起改无法归因，回滚也不知道退哪一个。

---

## 2. 🧱 第一优先级：分片与容量设计（决定上限）

分片是 Elasticsearch 分布与并行的基本单元，**分片设计一旦定型（主分片数创建后不可改），后期很难补救**——这是收益最大、也最容易被忽视的调优。

```bash
# 看每个索引的分片数、大小、文档数，识别"过多小分片"或"超大分片"
curl -sS 'http://<es-host>:9200/_cat/indices?v=true&s=store.size:desc&h=health,status,index,pri,rep,docs.count,store.size'
curl -sS 'http://<es-host>:9200/_cat/shards?v=true&s=store:desc&h=index,shard,prirep,docs,store,node'
```

**官方分片设计原则**（具体目标值与上限以随版本官方手册为准）：

| 原则 | 说明 | 反面案例 |
| :--- | :--- | :--- |
| 少而大优于多而小 | 每个分片都占堆内存、文件句柄与集群状态；少量大分片资源更省 | 一天一个索引、每索引 30 个主分片，半年后分片数爆炸 |
| 主分片数创建时固定 | `index.number_of_shards` 是静态设置，只能建索引时定或走 `_shrink` / reindex | 数据量翻倍想临时加主分片，只能重建索引 |
| 副本数可动态调 | `index.number_of_replicas` 可动态改，用于读写分离与高可用 | 单节点设 1 副本导致一直 yellow |
| 分片大小有甜区 | 官方建议按搜索/日志场景给出目标区间并做基准测试 | 片面追求"每分片 20GB"套用到所有场景 |

```bash
# 写入前预留合理分片；副本数可动态调
curl -sS -X PUT 'http://<es-host>:9200/my-index-000001' \
  -H 'Content-Type: application/json' \
  -d '{ "settings": { "number_of_shards": 1, "number_of_replicas": 1 } }'

# 只读索引用 _shrink 减少主分片（目标分片数须为原来的因子）
curl -sS -X POST 'http://<es-host>:9200/my-index-000001/_shrink/my-index-shrunken' \
  -H 'Content-Type: application/json' \
  -d '{ "settings": { "index.number_of_replicas": 1 } }'
```

> ⚠️ 集群分片总数有硬上限（由节点堆内存决定），达到上限后**新索引无法创建**、ILM rollover 失败。分片预算应纳入容量规划，而非等告警再清理。

---

## 3. 📤 写入侧：吞吐主旋钮

```ini
# 索引级动态设置示例（通过 _settings API 下发，值以压测确定）
index.refresh_interval: 30s      # 大批量导入时可临时设 -1，完成后恢复
index.number_of_replicas: 0      # 仅初始全量导入时临时设 0，完成后恢复
```

**官方写入优化清单**：

| 手段 | 作用 | 关键限制 / 坑 |
| :--- | :--- | :--- |
| **用 bulk 而非单条写** | 批量远快于逐条 | 批量大小靠基准测试找拐点：单节点单分片从 100 条翻倍试，增速趋平即最优；**过大请求并发时会压出内存压力**，官方建议控制在数十 MB 量级 |
| **多 worker 并发发送** | 打满集群资源、摊薄 fsync 成本 | 并发过高会压垮集群；盯 `TOO_MANY_REQUESTS (429)`，出现就退避（见 ⑤） |
| **调大/关闭 refresh** | refresh 是把变更变为可搜索的昂贵操作 | 默认约每 1 秒刷新（且仅对近期有搜索的索引）；`refresh_interval=-1` 期间新数据**不可搜索**，导入完必须恢复 |
| **初始加载关副本** | 免去重放副本的写入放大 | 关副本期间**丢节点即丢数据**，须确保数据源可重放；完成后恢复 |
| **自增 `_id`** | 跳过"同分片是否已有该 id"的检查 | 显式 id 会因查重随索引增大而变慢；业务需要幂等时用业务 id，接受代价 |
| **给文件系统缓存留内存** | 缓冲 I/O，提升段合并与搜索 | 堆外至少留一半物理内存给 OS 缓存，别把堆设太大 |
| **调优 indexing buffer** | 活跃分片共享的写入缓冲 | `indices.memory.index_buffer_size` 默认约 10%，单分片超过约 512MB 后收益不再提升 |
| **更快的存储** | SSD 优于机械盘，本地盘优于多数远程盘 | RAID0 提升性能但任一盘损坏即丢索引，须配合副本与快照 |

```bash
# 大批量导入的标准三段式：关刷新/副本 → 导入 → 恢复 + forcemerge
curl -sS -X PUT 'http://<es-host>:9200/my-index-000001/_settings' \
  -H 'Content-Type: application/json' \
  -d '{ "index": { "refresh_interval": "-1", "number_of_replicas": 0 } }'

# ... 执行 bulk 导入 ...

curl -sS -X PUT 'http://<es-host>:9200/my-index-000001/_settings' \
  -H 'Content-Type: application/json' \
  -d '{ "index": { "refresh_interval": "5s", "number_of_replicas": 1 } }'

curl -sS -X POST 'http://<es-host>:9200/my-index-000001/_forcemerge?max_num_segments=5'
```

> ⚠️ `_forcemerge` 昂贵且需要额外临时磁盘空间，**只对不再写入的索引执行**；Serverless 部署不支持。Serverless 下 `refresh_interval` 只能为 `-1` 或 ≥ 5s（以随版本官方手册为准）。

---

## 4. 🔍 搜索侧：延迟主旋钮

| 优化点 | 做法 | 常见坑 |
| :--- | :--- | :--- |
| **只取需要的字段** | 用 `_source` filtering 减少传输与反序列化 | `SELECT *` 式全字段返回浪费带宽 |
| **用 filter 上下文** | 不打分、可缓存，优于 must | 把过滤条件写成 must 白算评分 |
| **控制分页深度** | 大数据量用 `search_after` / PIT | `from+size` 深分页随深度线性变慢 |
| **合理聚合** | 高基数用 `composite` 分批，`search.max_buckets` 设上限 | 单条 `terms` 聚合要返回几十万桶，直接撑爆内存 |
| **改写昂贵查询** | 避免通配前缀、脚本排序、深嵌套 | `search.allow_expensive_queries` 可禁用危险查询 |
| **预热全局序数** | 高基数字段 `eager_global_ordinals` | 写入频繁时反复重建反而更贵 |
| **读多写少加副本** | 增加副本分摊查询 | 副本不提升单条查询速度，只提升并发能力 |

```bash
# 抑制昂贵查询的集群设置（示例值，按业务与版本核实）
curl -sS -X PUT 'http://<es-host>:9200/_cluster/settings' \
  -H 'Content-Type: application/json' \
  -d '{ "persistent": {
    "search.max_buckets": 20000,
    "search.allow_expensive_queries": false,
    "search.default_search_timeout": "1m"
  } }'

# 限制单索引最大结果窗口，抑制深分页
curl -sS -X PUT 'http://<es-host>:9200/my-index-000001/_settings' \
  -H 'Content-Type: application/json' \
  -d '{ "index.max_result_window": 5000 }'
```

---

## 5. 🧠 JVM 与缓存：守住内存这条线

官方口径：节点 JVM 内存压力**持续超过 85%** 就应主动降载，而不是等熔断器跳闸。

```bash
# 观测 JVM 压力（old 区 used/max）与 fielddata 占用
curl -sS 'http://<es-host>:9200/_nodes/stats?filter_path=nodes.*.name,nodes.*.jvm.mem.pools.old'
curl -sS 'http://<es-host>:9200/_cat/nodes?v=true&h=name,heap.*,fielddata.*'
```

| 设置 | 作用 | 建议 / 边界 |
| :--- | :--- | :--- |
| 堆大小 `Xms = Xmx` | 避免运行期扩缩堆抖动 | ≤ 物理内存一半，剩余给文件系统缓存；过大导致压缩指针失效（阈值约 30GB，以版本/系统为准） |
| `indices.fielddata.cache.size` | fielddata 缓存上限 | 设太低会频繁驱逐（thrashing），配合熔断器；优先减少 fielddata 使用 |
| `indices.queries.cache.size` | 节点查询缓存 | 只缓存 filter 位图，需查询形态配合 |
| `search.max_buckets` | 聚合桶数上限 | 防单条查询打爆堆 |
| 禁用 swap | 避免堆被换出导致 GC 灾难 | 必须 OS 层关闭，ES 层只是 best effort |

> ⚠️ **堆不是越大越好**：堆过大 → 压缩普通对象指针（compressed OOPs）失效 → 同样数据占更多内存、GC 时间变长；同时挤占文件系统缓存，搜索反而变慢。

---

## 6. 💽 磁盘与段：容量与读性能

| 手段 | 收益 | 注意 |
| :--- | :--- | :--- |
| 较大 bulk + 较少段 | 减少段数量，提升读性能 | 由 refresh 频率与合并策略共同决定 |
| ILM 冷热分层 | 热节点 SSD、冷/冻结节点廉价盘 | ilm 各 action 要求索引 green（见 ⑤） |
| `_forcemerge`（只读索引） | 段数降到目标值，省内存提读速 | 昂贵、需临时空间、仅只读索引 |
| `_shrink` | 减少只读索引主分片数 | 目标分片数须为原值的因子 |
| source 控制 / 字段裁剪 | 减少存储与传输 | 关闭 `_source` 会影响 reindex / update，谨慎 |
| 压缩 | 降低磁盘占用 | 以 CPU 换空间，按场景选编解码器 |

---

## 7. 🧪 压测与验证闭环

```bash
# 1）用官方/社区基准工具回放真实数据（示例命令，参数按工具版本核对）
#    观察写入吞吐、P99 延迟、CPU、iowait、heap、rejected
# 2）每次只改一个变量，固定其他条件复测，记录前后对比
# 3）确认无 429、无 circuit_breaking_exception、heap 压力未恶化
curl -sS 'http://<es-host>:9200/_nodes/stats?filter_path=nodes.*.thread_pool.write.rejected,nodes.*.breakers'
```

**验证清单**：

- 吞吐是否提升、P99 是否下降，收益是否值得资源成本？
- 是否引入新的拒绝、熔断器、GC 长停顿？（回归看 ④ 的告警面板）
- 分片数、堆占用、磁盘水位是否仍在安全区？
- 参数是否固化到配置管理（索引模板 / `elasticsearch.yml` / ILM），而非临时手工改？

---

## 8. ⚠️ 常见坑速记

1. **先调 JVM 再调设计**：分片设计与查询形态决定上限，堆参数只是兜底。
2. **bulk 越大越好**：过大请求并发会压出内存压力，官方建议控制在数十 MB 量级。
3. **refresh=-1 后忘了恢复**：数据一直不可搜索，业务以为写入丢失。
4. **关副本做初始加载后忘恢复**：单点故障即丢数据。
5. **堆超过内存一半 / 超过压缩指针阈值**：GC 更久、搜索更慢，与"加内存提性能"直觉相反。
6. **对活跃索引 forcemerge**：持续产生新段，白耗 IO 与临时空间。
7. **靠调大 `max_result_window` 解决深分页**：应改 `search_after` / PIT。
8. **副本当加速单查询**：副本提升的是并发与可用，不是单条查询速度。

---

## 9. 🧪 dev / prod 调优差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 参数验证 | 可随意改堆、关副本、极端 bulk 试边界 | 所有变更先在预发压测验证，灰度滚动生效 |
| 分片设计 | 小数据量可先简单配 | 按 2~3 年数据增长预估，创建前定好主分片数 |
| 副本与快照 | 0 副本可接受 | 副本≥1 跨节点，SLM 快照定期验证（见 ③/④） |
| 昂贵查询 | 可放开限制调试 | `search.max_buckets` / 超时 / 禁用昂贵查询要设硬闸 |
| 变更方式 | 手工 `_settings` | 固化到索引模板 / 配置管理 / ILM，禁止临时手改漂移 |

---

## 10. 📚 整理说明

- 本文示例 `http://<es-host>:9200` 为占位地址，参数值均为**示例起点**而非通用最优解；所有**参数名、默认值、目标分片大小区间、线程池语义、Serverless 限制**均以随版本官方手册为准，落地前须对照所部署版本核实并压测验证。
- 调优方法论参考 Elastic 官方《Tune for indexing speed》《Tune for search speed》《Size your shards》《High JVM memory pressure》整理，结合运维实践补充闭环与避坑。
- 系列上一篇：[⑤ 故障处理](/elasticsearch-troubleshooting)；系列下一篇：[⑦ 巡检预防](/elasticsearch-inspection)（本篇的基线与阈值已固化进巡检清单）。

> 本文由栈师依据 Elastic 官方文档与运维实践整理，示例地址均为占位符，未包含任何真实主机、账号或凭据。
