# ⑤ Elasticsearch 故障处理手册

> **本文是「Elasticsearch」运维系列的第 ⑤ 篇**，按「分层定位 → 高频场景 → 处置模板 → 预防」组织。Elasticsearch 故障有个特点：**绝大多数异常都会先反映在「集群健康 / 未分配分片 / JVM 内存压力 / 线程池拒绝 / 磁盘水位」这五个信号上**，所以排障不要一上来翻日志，先看这五个信号再往下钻。依据 Elastic 官方《Red or yellow cluster health》《High JVM memory pressure》《Thread pool settings》等排障文档，具体命令、参数名、默认值与指标名**以随版本官方手册为准**。
>
> 参考：[Red or yellow cluster health](https://www.elastic.co/docs/troubleshoot/elasticsearch/red-yellow-cluster-status) · [High JVM memory pressure](https://www.elastic.co/docs/troubleshoot/elasticsearch/high-jvm-memory-pressure) · [Thread pool settings](https://www.elastic.co/guide/en/elasticsearch/reference/current/modules-threadpool.html) · [Cluster allocation explain API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-cluster-allocation-explain)
>
> 相关阅读：[① 集群部署](/elasticsearch-cluster) · [② 业务对接](/elasticsearch-business) · [③ 日常操作](/elasticsearch-daily-ops) · [④ 监控告警](/elasticsearch-alerting) · [⑥ 性能调优](/elasticsearch-tuning) · [⑦ 巡检预防](/elasticsearch-inspection)

---

## 1. 🧭 分层排障路径

```text
① 集群是否健康？
   ├─ _cluster/health：status / unassigned_shards
   └─ red=主分片缺失，yellow=仅副本缺失
② 分片为何未分配？
   ├─ _cat/shards 看 unassigned.reason
   └─ _cluster/allocation/explain 看 deciders 逐个否决原因
③ 节点资源是否健康？
   ├─ JVM 内存压力 / GC 日志 / 是否 swap
   ├─ 磁盘水位（low/high/flood_stage）
   └─ CPU / iowait / FD / 时钟同步
④ 请求是否被拒？
   ├─ _nodes/stats thread_pool.rejected 是否增长
   └─ 429 / EsRejectedExecutionException / 熔断器 circuit_breaking_exception
⑤ 数据面是否完整？
   └─ 写入成功数 vs 可搜索数 vs 快照可恢复性
```

> ⚠️ **先止血还是先查因**：涉及数据丢失风险（red 主分片缺失、磁盘 flood stage、误删索引）时，先**保护现场**——停止写入、留存 `_cat/shards` 与 `allocation/explain` 输出快照、备份当前配置，再动手恢复；不要一边重启一边覆盖证据，否则根因将永久丢失。

---

## 2. ⚡ 高频故障速查表

| 现象 | 首查命令 | 常见根因 |
| :--- | :--- | :--- |
| 集群变 red | `GET _cluster/health?filter_path=status,*_shards` | 主分片未分配；数据节点掉线 |
| 集群变 yellow | `GET _cat/shards?...&h=index,shard,prirep,state,node,unassigned.reason` | 副本未分配；单节点时副本无处可放 |
| 分片一直 UNASSIGNED | `GET _cluster/allocation/explain` | 磁盘水位、分配规则、分片数超过节点上限 |
| 写入报 429 / `rejected execution` | `_nodes/stats` 的 `thread_pool.write.rejected` | 线程池队列满、bulk 过大、并发worker过多 |
| 报 `cluster_block_exception` 只读 | `GET _cluster/settings` 看 `read_only_allow_delete` | 磁盘触及 flood_stage 水位 |
| 查询超时 / OOM | `_nodes/hot_threads` + 慢日志 | 昂贵聚合、深分页、fielddata 膨胀 |
| JVM 内存压力持续 >85% | `GET _nodes/stats?filter_path=**.jvm.mem.pools.old` | 堆不足、分片/段过多、fielddata 占用 |
| 节点反复离群 | `elasticsearch.log` 搜 `leaving`/`joining` | GC 长停顿、网络分区、时钟漂移 |

---

## 3. 🔻 场景一：集群变 red / yellow（未分配分片）

**现象**：`_cluster/health` 返回 red 或 yellow，写入或查询部分失败；Kibana 提示 `Kibana server is not ready yet`（其系统索引依赖需为 green）。

```bash
# 1）确认健康状态与未分配分片数（red=主分片，yellow=仅副本）
curl -sS 'http://<es-host>:9200/_cluster/health?filter_path=status,*_shards'

# 2）列出未分配分片及其原因（state=UNASSIGNED，prirep: p=主 r=副本）
curl -sS 'http://<es-host>:9200/_cat/shards?v=true&h=index,shard,prirep,state,node,unassigned.reason&s=state'

# 3）对某个具体分片看逐个 decider 的否决理由（最关键的一步）
curl -sS -X GET 'http://<es-host>:9200/_cluster/allocation/explain' \
  -H 'Content-Type: application/json' \
  -d '{ "index": "my-index-000001", "shard": 0, "primary": false }'
```

**按官方给出的四类常见原因逐项处置**：

| 原因 | 判定依据 | 处置 |
| :--- | :--- | :--- |
| **节点离线** | 日志有 `leaving`/`joining` 反复；节点数少于期望 | 恢复节点（排查 GC/OOM/网络），节点自动归队后分片自动分配；等待约 1 分钟的分配延迟，急用可 `POST _cluster/reroute` 立即触发 |
| **分配设置错误** | `allocation/explain` 提示 filtering/awareness 否决 | `GET _cluster/settings?flat_settings=true&include_defaults=true` 与 `GET <index>/_settings?flat_settings=true&include_defaults=true` 核对，用 update settings 改回 |
| **磁盘空间不足** | `_cat/allocation` 显示 `disk.used_percent` 逼近水位 | 扩容 / 删无用索引 / ILM 加 delete 阶段 / 对不再写入的索引 `_forcemerge`；见场景四 |
| **分片分配被关闭** | `cluster.routing.allocation.enable=none` | `PUT _cluster/settings` 把该持久设置重置为 `null` 恢复默认 `all` |

```bash
# 恢复因维护而关闭的分片分配（把 none 重置回默认 all）
curl -sS -X PUT 'http://<es-host>:9200/_cluster/settings' \
  -H 'Content-Type: application/json' \
  -d '{ "persistent": { "cluster.routing.allocation.enable": null } }'

# 节点已恢复但不想等默认 1 分钟分配延迟时，手动触发重路由（异步）
curl -sS -X POST 'http://<es-host>:9200/_cluster/reroute'
```

> ⚠️ `cluster.routing.allocation.enable=none` 只影响**之后的**新分配，不影响已存在的分片，也不会阻断当前写入；但它会导致**新索引（含 ILM rollover 产生的索引）无法创建**。维护窗口结束后务必恢复。

> ⚠️ 若主分片因节点永久丢失且无副本/无快照可恢复，**不要**用 `_allocate` 的 `accept_data_loss` 强行分配空的 primary——那等于主动丢弃该分片全部数据。正确路径是从快照恢复（见 ④ 的快照章节）并评估 RPO。

---

## 4. 🔻 场景二：JVM 内存压力高 / GC 长停顿

**现象**：节点响应变慢、查询超时、节点短暂离群；`_nodes/stats` 显示老年代占用高，日志出现 `JvmGcMonitorService` 的 overhead 告警。

```bash
# 1）按官方方法计算每个节点的 JVM 内存压力（old 区 used/max），持续 >85% 需处理
curl -sS 'http://<es-host>:9200/_nodes/stats?filter_path=nodes.*.name,nodes.*.jvm.mem.pools.old' \
  > nodes_stats.json
# 需安装 jq；这是即时值的滚动观测，避免只看锯齿状的瞬时 heap 百分比
cat nodes_stats.json | jq -rc '.nodes[]|.name as $n|.jvm.mem.pools.old|{name:$n, pressure:(100*.used_in_bytes/.max_in_bytes|round)}'

# 2）确认是否发生 swap（swap 一旦发生，性能断崖式下降）
curl -sS 'http://<es-host>:9200/_nodes/stats?filter_path=**.swap,nodes.*.name' \
  | jq -rc '.nodes[]|{name:.name, swap_used:.os.swap.used_in_bytes}'

# 3）检查 compressed OOPs 是否启用（堆超过约 30GB 阈值会关闭，指针变宽、内存效率下降）
curl -sS 'http://<es-host>:9200/_nodes?filter_path=nodes.*.name,nodes.*.jvm.using_compressed_ordinary_object_pointers'

# 4）查看 CPU 热点线程（GC 会体现在 OTHER_CPU 类目）
curl -sS 'http://<es-host>:9200/_nodes/hot_threads?type=cpu&threads=3'
```

**官方给出的健康 GC 参考**（用于判断是否异常，具体阈值以随版本官方手册为准）：

| GC 类型 | 完成耗时 | 频率 |
| :--- | :--- | :--- |
| Young GC | < 50ms | 约每 10 秒一次 |
| Old GC | < 1s | 不超过每 10 分钟一次 |

**降低内存压力的处理清单**：

1. **禁用 swap**：Elasticsearch 层面只是 best effort，必须从操作系统层面关闭；这是官方优先级最高的建议。
2. **堆大小**：手工设置时 `Xms` 与 `Xmx` 必须相等，且不超过物理内存的一半，剩余留给文件系统缓存（filesystem cache 对搜索性能至关重要）。
3. **控制分片与段数量**：每个分片/段都占内存；少量大分片优于大量小分片。对不再写入的索引做 `_forcemerge`，或用 ILM 的 forcemerge / shrink action。
4. **抑制昂贵查询**：限制 `index.max_result_window`、集群设置 `search.max_buckets`、`search.allow_expensive_queries`、`search.default_search_timeout`。
5. **减少 fielddata 占用**：见场景三；优先用 `keyword` 子字段做聚合/排序，而不是在 `text` 字段上开 `fielddata`。
6. **拆分 bulk 请求**：单次 bulk 太大、并发太多都会制造内存压力，降低单批大小并拉开间隔。

```bash
# 定位 fielddata 占用大户，并按需清理缓存（临时缓解，非根治）
curl -sS 'http://<es-host>:9200/_cat/nodes?v=true&h=name,heap.*,fielddata.*'
curl -sS 'http://<es-host>:9200/_cat/fielddata?v=true&s=size:desc'
curl -sS -X POST 'http://<es-host>:9200/my-index-000001/_cache/clear?fielddata=true'
```

> ⚠️ 抓 heap dump 可能包含敏感业务数据，外发前须脱敏并获得授权；与 Elastic 支持协作时通过其安全门户传输，并附同时间段的 GC 日志。

---

## 5. 🔻 场景三：写入被拒绝（429 / 线程池 / 熔断器）

**现象**：客户端收到 `429 Too Many Requests`、`EsRejectedExecutionException`，或 `circuit_breaking_exception`；`_nodes/stats` 中 `thread_pool.write.rejected` / `search.rejected` 持续增长。

```bash
# 1）按节点查看各线程池的队列与拒绝累计值（用 ④ 的监控视角持续观察增长速率）
curl -sS 'http://<es-host>:9200/_nodes/stats?filter_path=nodes.*.name,nodes.*.thread_pool' \
  | jq -rc '.nodes[]|.name as $n|.thread_pool|to_entries[]|select(.value.rejected>0)|{node:$n,pool:.key,rejected:.value.rejected,queue:.value.queue}'

# 2）确认线程池配置（static，需改 elastic.yml 并重启；9.x 起 search/write_coordination 语义有变化）
curl -sS 'http://<es-host>:9200/_nodes?filter_path=nodes.*.name,nodes.*.thread_pool'
```

**根因与对策**：

| 根因 | 识别信号 | 对策 |
| :--- | :--- | :--- |
| 单线程/少线程灌 bulk | 集群 CPU/IO 没满但队列涨 | 用多 worker 并发写入，逐步加压到 IO 或 CPU 接近饱和 |
| 单批 bulk 过大 | 大请求并发时堆飙升 | 按官方基准法翻倍测试找到拐点（见 ⑥），通常以数十 MB 为上限量级 |
| 目标分片过热 | 某节点队列独高 | 检查分片键分布、预热、热点（见 ⑥ 的热点章节） |
| fielddata / request 熔断器跳闸 | 日志 `circuit_breaking_exception` | 降低昂贵查询、减少 fielddata、避免超大聚合桶 |
| 磁盘只读块 | 429 伴随 `cluster_block_exception` | 见场景四 |

> ⚠️ **客户端必须做退避重试**：官方明确 429 是 Elasticsearch 在告知「跟不上当前写入速率」，应暂停并使用**带随机抖动的指数退避**重试，而不是无脑立即重发——否则重试风暴会把集群彻底压垮。

> ⚠️ **不要靠无限调大 `queue_size` 解决拒绝**：队列只是缓冲，堆内存有限，调大队列等于把 OOM 风险后移。先降单批大小与并发、再排查热点与慢 IO，最后才评估谨慎调整线程池（static，需重启，且随版本默认值不同，以随版本官方手册为准）。

---

## 6. 🔻 场景四：磁盘水位与只读块

**现象**：写入失败并提示 `cluster_block_exception [FORBIDDEN/12/index read-only / allow delete]`；`_cat/allocation` 显示节点磁盘逼近上限。

```bash
# 1）看各节点磁盘占用（disk.used/avail/percent 含义以随版本官方手册为准）
curl -sS 'http://<es-host>:9200/_cat/allocation?v=true&h=node,shards,disk.*'

# 2）查看磁盘水位设置（默认 low 85% / high 90% / flood_stage 95%，具体以随版本官方手册为准）
curl -sS 'http://<es-host>:9200/_cluster/settings?flat_settings=true&include_defaults=true&filter_path=**.watermark'
```

**官方处置顺序**：扩容/加节点 → 删除无用索引（ILM 加 delete 阶段、改用 searchable snapshot）→ 对不再写入的索引 `_forcemerge` 或 `_shrink` 减少占用 → 仅在确有把握时临时上调水位。

```bash
# 临时上调低/高水位（仅缓解，空间未释放会再次触发；属临时手段）
curl -sS -X PUT 'http://<es-host>:9200/_cluster/settings' \
  -H 'Content-Type: application/json' \
  -d '{ "persistent": { "cluster.routing.allocation.disk.watermark.low": "90%", "cluster.routing.allocation.disk.watermark.high": "95%" } }'

# 对不再写入的只读索引强制合并段（昂贵操作，业务低峰执行）
curl -sS -X POST 'http://<es-host>:9200/my-index-000001/_forcemerge?max_num_segments=1'
```

> ⚠️ 官方明确：上调水位**通常只是临时方案**，若磁盘空间未真正释放会导致集群不稳定。flood_stage 触发的只读块应在空间回落后由集群自动解除；不要手工长期关闭该保护，否则磁盘写满会引发更严重的数据损坏风险。

> ⚠️ `_forcemerge` 是昂贵操作且会产生大量临时磁盘空间，务必确认剩余空间足够、且**只对不再写入的索引执行**；对活跃索引执行会持续产生新段、事倍功半。

---

## 7. 🔻 场景五：查询慢 / 超时 / 深分页

**现象**：查询 P99 飙升、协调节点超时、大聚合把节点拖垮。

```bash
# 1）抓 CPU 热点线程（type 可换 wait/block/mem）
curl -sS 'http://<es-host>:9200/_nodes/hot_threads?type=cpu&threads=3&ignore_idle_threads=true'

# 2）查慢查询日志是否命中（慢日志为索引级设置，见 ③/④）
# 3）检查 pending 任务与长时间运行的查询
curl -sS 'http://<es-host>:9200/_cat/tasks?detailed=true&actions=*search*'
```

**处理要点**：

- **深分页**：`from + size` 受 `index.max_result_window` 限制，越 deep 越慢；大数据量导出改用 `search_after` 或 PIT（point in time），不要靠调大 `max_result_window` 硬扛。
- **昂贵聚合**：高基数 `terms` 聚合、嵌套聚合会撑爆内存；用 `search.max_buckets` 设上限，必要时用 `composite` 聚合分批。
- **fielddata / 全局序数**：对 `text` 字段聚合是典型误用，改用 `keyword` 子字段；高基数字段的 global ordinals 构建昂贵，可在写入后 eager 加载。
- **segment 过多**：频繁更新产生大量小段，读多写少场景在只读索引上 `_forcemerge`。
- **缓存**：合理利用 shard request cache 与 node query cache；filter 上下文可被缓存，避免把过滤条件写成高代价的 must 查询。

> ⚠️ 排障时先用 `_nodes/hot_threads` 与慢日志确认「慢在哪个节点、哪类查询」，再动手改参数；盲目加副本/加节点对单条昂贵查询无济于事。

---

## 8. 🧰 现场取证清单（处置前先留存）

```bash
# 统一把输出重定向到带时间戳的文件，便于回溯与复盘
curl -sS 'http://<es-host>:9200/_cluster/health?pretty'                       > evidence_health.json
curl -sS 'http://<es-host>:9200/_cat/shards?v=true&h=index,shard,prirep,state,node,unassigned.reason' > evidence_shards.txt
curl -sS 'http://<es-host>:9200/_cat/nodes?v=true&h=name,heap.*,cpu,load_1m' > evidence_nodes.txt
curl -sS 'http://<es-host>:9200/_cat/allocation?v=true'                       > evidence_allocation.txt
curl -sS 'http://<es-host>:9200/_cluster/settings?flat_settings=true&include_defaults=true' > evidence_settings.json
curl -sS 'http://<es-host>:9200/_nodes/hot_threads'                           > evidence_hotthreads.txt
# 日志：elasticsearch.log 中同时间窗口的 gc / circuit_breaking / leaving / joining 行
```

---

## 9. 📋 故障处置记录模板（可填写）

```text
故障时间：____ ~ ____        发现途径：监控告警 / 业务反馈 / 巡检
集群/版本：____              影响范围：索引 ____，写入/查询 ____
现象与错误码：____
首查信号：status=__  unassigned_shards=__  heap压力=__%  rejected=__/min  磁盘=__%
allocation/explain 关键 decider：____
根因归类：节点离线 / 分配设置 / 磁盘水位 / JVM / 线程池 / 查询 / 其他____
处置动作（逐步、含时间）：____
是否执行危险操作（accept_data_loss / 上调水位 / 清缓存）：是/否，理由：____
恢复验证：status=green、unassigned=0、写入成功率=__、查询 P99=__
RPO/RTO 评估与数据是否需从快照补回：____
遗留风险与预防项（回填 ⑦ 巡检项 / ④ 告警项）：____
```

---

## 10. ⚠️ 常见坑速记

1. **只看 green 就以为没事**：green 只代表分片已分配，不代表线程池没丢请求、GC 没停顿；`rejected` 与 JVM 压力才是先于投诉的信号。
2. **重启大法掩盖根因**：red/yellow 先看 `allocation/explain`，盲目重启会丢失现场，且可能因分配延迟让状态更久不恢复。
3. **接受数据丢失强行分配主分片**：`accept_data_loss` 是不可逆操作，应优先从快照恢复，除非已确认该分片数据可丢弃。
4. **无脑调大队列/堆**：队列大→内存压力更大，堆大→压缩指针失效且 GC 更久；先减负再调参。
5. **堆设置超过物理内存一半**：挤占文件系统缓存，搜索性能反而下降；且 `Xms` 必须等于 `Xmx`。
6. **对活跃索引做 forcemerge**：产生大量临时空间、持续有新段，收益极低；仅对只读索引执行。
7. **text 字段直接聚合/排序**：触发 fielddata 膨胀与熔断器；改用 `keyword` 子字段。
8. **429 立即重试无退避**：形成重试风暴，把「跟不上」变成「彻底不可用」。

---

## 11. 🧪 dev / prod 处置差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 处置节奏 | 可直接重启、改参数快速验证 | 先取证留痕、评估影响面，变更走窗口与回滚预案 |
| 危险操作 | `accept_data_loss`、清缓存可随意试 | 必须审批留档，优先快照恢复路径 |
| 堆与水位 | 可用小堆、放宽水位观察行为 | 严格 Xms=Xmx ≤ 内存一半，谨慎临时调水位 |
| 分片/副本 | 单节点 0 副本可接受 yellow | 副本数≥1 且跨节点/跨可用区，杜绝单点 |
| 数据保护 | 可不配快照 | 必须有定期 SLM 快照并验证可恢复（见 ③/④） |

---

## 12. 📚 整理说明

- 本文命令基于 Elasticsearch REST API，示例中 `http://<es-host>:9200` 为占位地址，请替换为实际访问端点；账号口令一律走环境变量或密钥管理系统，不落明文。
- 文中涉及的**参数名、默认值、指标名、线程池语义（9.x 起 `search` / `write_coordination` 有调整）、磁盘水位百分比**均标注「以随版本官方手册为准」，落地前请对照所部署版本的官方文档核实。
- 排障方法论参考 Elastic 官方排障文档体系，结合运维实践整理；`jq` 仅用于示例化处理输出，生产环境可用任意 JSON 工具替代。
- 系列下一篇：[⑥ 性能调优](/elasticsearch-tuning)（吞吐、延迟与资源的取舍）；系列收官篇：[⑦ 巡检预防](/elasticsearch-inspection)。

> 本文由栈师依据 Elastic 官方文档与运维实践整理，示例地址均为占位符，未包含任何真实主机、账号或凭据。
