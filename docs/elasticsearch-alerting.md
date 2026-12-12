# ④ Elasticsearch 监控告警建设

> **本文是「Elasticsearch」运维系列的第 ④ 篇**，把「该看什么指标、怎么采、阈值怎么定」落到可执行的采集配置与告警规则。Elasticsearch 的原生监控数据来自 `_cluster/health`、`_nodes/stats` 等内部 API：官方路线是 **Stack Monitoring（Metricbeat / Elastic Agent）**，Prometheus 生态则用 **elasticsearch_exporter** 转成时序指标。**线程池拒绝（rejected）、JVM 堆压力、未分配分片、磁盘水位** 是四组最该先于业务投诉报警的信号。依据 Elastic 官方 Monitoring / Node stats / 线程池与慢日志文档，**具体指标名、参数与默认值以随版本官方手册为准**。
>
> 参考：[Monitoring Elasticsearch](https://www.elastic.co/docs/deploy-manage/monitor/monitoring-elasticsearch) · [Nodes stats API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-nodes-stats) · [Thread pool settings](https://www.elastic.co/guide/en/elasticsearch/reference/current/modules-threadpool.html) · [Slow log settings](https://www.elastic.co/guide/en/elasticsearch/reference/current/index-modules-slowlog.html)
>
> 相关阅读：[① 集群部署与容量规划](/elasticsearch-cluster) · [② 业务对接规范](/elasticsearch-business) · [③ 日常操作速查](/elasticsearch-daily-ops) · [⑤ 故障处理](/elasticsearch-troubleshooting) · [⑥ 性能调优](/elasticsearch-tuning) · [⑦ 巡检预防](/elasticsearch-inspection)

---

## 1. 🧭 四层指标体系

| 层 | 关注点 | 典型指标 |
| :--- | :--- | :--- |
| **L1 主机 / OS** | 磁盘、CPU、网络、FD、时钟 | 磁盘使用率、iowait、CPU、打开文件数、NTP 偏移 |
| **L2 JVM / 节点** | 堆、GC、线程池、索引/查询延迟 | heap 使用率、GC 次数与耗时、`rejected`、query/index latency |
| **L3 集群 / 分片** | 健康状态、节点数、分片分配 | cluster status、未分配分片、节点在线数、relocating 数 |
| **L4 业务 / 索引** | 写入速率、查询 QPS、拒绝率、慢查询 | indexing rate、search rate、bulk reject、slowlog 命中 |

> ⚠️ 只盯「集群是不是 green」和磁盘是最大的监控缺口：**green 只代表全部分片已分配，不代表线程池没在丢请求、GC 没在 STW**。真正先于业务投诉报警的是 `rejected` 持续增长、`heap` 长期高位、未分配分片与磁盘逼近 flood 水位。

---

## 2. 📡 采集方案（两条路线对比）

| 方案 | 原理 | 优点 | 缺点 |
| :--- | :--- | :--- | :--- |
| **Elastic Stack Monitoring**（官方） | Metricbeat / Elastic Agent 定时拉 `_nodes/stats`、`_cluster/health` 等，写入监控集群 | 官方维护、指标语义与版本同步、开箱面板 | 需维护一套监控集群 / Metricbeat；指标名非 Prometheus 风格 |
| **elasticsearch_exporter + Prometheus**（社区） | exporter 调内部 API 转成 Prometheus 指标 | 融入现有 Prometheus/Grafana 体系 | 社区组件，指标名/标签需按版本核对，升级要回归验证 |

### 2.1 Metricbeat 采集骨架（官方路线）

```yaml
# metricbeat.yml 片段（示例，按所用版本核对；8.x 起 Stack Monitoring 可用内置采集）
metricbeat.modules:
  - module: elasticsearch
    metricsets:
      - node
      - node_stats
    period: 10s
    hosts: ["https://192.168.10.11:9200"]
    username: "<监控专用账号>"
    password: "<从密钥管理系统获取>"
    ssl.verification_mode: certificate
    ssl.certificate_authorities: ["/etc/elasticsearch/certs/http_ca.crt"]

# 或用专用监控用户 + API Key，凭据不落明文配置文件（示例占位）
```

### 2.2 Prometheus exporter 核验命令

```bash
# 部署后逐项确认指标真的暴露出来，不要只改配置不看输出
curl -sS 'http://<exporter-host>:9114/metrics' \
  | grep -E 'elasticsearch_cluster_health_status|elasticsearch_thread_pool_rejected_count|elasticsearch_jvm_mem_heap_used_percent'
```

> 📌 exporter 的指标名与标签在不同实现/版本间差异较大（如堆占用有 `elasticsearch_jvm_memory_used_bytes` 与 `...heap_used_percent` 两种表达）。**上线后用 `curl /metrics | grep` 逐项确认，再写告警规则**，否则规则永远不触发还没人发现。

---

## 3. 🎯 核心指标与告警判据

| 指标（Prometheus 风格示例名） | 官方来源 / 含义 | 健康判据 | 级别 |
| :--- | :--- | :--- | :--- |
| `elasticsearch_cluster_health_status{color="red"}` | `_cluster/health`：有主分片未分配 | 恒为 0；=1 即部分数据不可用 | P1 |
| `elasticsearch_cluster_health_unassigned_shards` | 未分配分片数 | 0；持续 >0 需查 `allocation/explain` | P1/P2 |
| `elasticsearch_cluster_health_number_of_nodes` | 在线节点数 | 与期望节点数一致；少节点可能为掉线 | P1 |
| `elasticsearch_jvm_mem_heap_used_percent` | JVM 堆占用率 | 官方建议长期 < 75%；逼近上限 GC 压力骤增 | P2 |
| `elasticsearch_jvm_gc_collection_seconds_count/rate` | GC 次数与耗时 | 老年代 GC 频率/耗时突增 → 堆不足或泄漏 | P2 |
| `elasticsearch_thread_pool_rejected_count{name="write|search"}` | 线程池任务被拒绝累计 | 平滑为 0；**持续增长即写入/查询被丢** | P1/P2 |
| `elasticsearch_thread_pool_queue_count{name="write|search"}` | 线程池排队长度 | 队列逼近队列容量是 reject 前兆 | P2 |
| `elasticsearch_filesystem_data_available_bytes` / `disk.percent` | 磁盘可用空间 / 使用率 | 越过 `high`/`flood_stage` 水位线会停止分配甚至只读 | P1 |
| `elasticsearch_indices_indexing_index_time_seconds` | 索引写入耗时累计（求 rate 得延迟趋势） | 与基线对比突增 → 磁盘/段合并/GC 问题 | P3 |
| `elasticsearch_indices_search_query_time_seconds` | 查询耗时累计 | 求 rate 得查询速率；P99 延迟单独看慢日志 | P3 |
| `elasticsearch_process_cpu_percent` | 进程 CPU | 持续高位配合 reject 判断容量瓶颈 | P3 |

> 📌 **磁盘三段水位（官方设置，默认值以随版本手册为准）**：`cluster.routing.allocation.disk.watermark.low`（低水位，停止向该节点分配新分片，默认约 85%）、`high`（高水位，尝试迁移分片离开，默认约 90%）、`flood_stage`（洪水水位，强制只读阻断写入，默认约 95%）。**告警应在 low 之前就介入**，别等到 flood 把业务写阻塞。

```bash
# 用 _cat 快速核对磁盘水位（人读）；程序消费用 _nodes/stats/fs
escurl "$ES_URL/_cat/allocation?v&h=node,disk.percent,disk.avail,disk.total,shards&s=disk.percent:desc"
# 核对当前水位设置
escurl "$ES_URL/_cluster/settings?include_defaults=true&flat_settings&filter_path=**disk.watermark*"
```

---

## 4. 🚨 告警规则（PrometheusRule 骨架）

```yaml
# 示例骨架；annotations 用纯文本占位，避免 Go 模板双花括号触发 VitePress 插值
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: elasticsearch-alerts
spec:
  groups:
    - name: elasticsearch.rules
      rules:
        - alert: EsClusterRed
          expr: elasticsearch_cluster_health_status{color="red"} == 1
          for: 2m
          labels: { severity: P1 }
          annotations:
            summary: "集群 red：存在未分配主分片，部分数据不可用"
        - alert: EsWriteRejected
          expr: rate(elasticsearch_thread_pool_rejected_count{name="write"}[5m]) > 0
          for: 5m
          labels: { severity: P1 }
          annotations:
            summary: "write 线程池持续拒绝任务，写入正在被丢弃"
        - alert: EsHeapPressure
          expr: elasticsearch_jvm_mem_heap_used_percent > 85
          for: 15m
          labels: { severity: P2 }
          annotations:
            summary: "JVM 堆长期高位，GC 压力与 OOM 风险上升"
        - alert: EsUnassignedShards
          expr: elasticsearch_cluster_health_unassigned_shards > 0
          for: 10m
          labels: { severity: P2 }
          annotations:
            summary: "存在未分配分片，请用 _cluster/allocation/explain 排查"
        - alert: EsDiskHigh
          expr: elasticsearch_filesystem_data_available_bytes / elasticsearch_filesystem_data_capacity_bytes < 0.15
          for: 10m
          labels: { severity: P1 }
          annotations:
            summary: "磁盘可用空间低于 15%，逼近高水位/洪水水位"
```

```text
# 常用 PromQL（text 代码块；PromQL 不是 VitePress 支持的高亮语言）
# 写入线程池拒绝速率（按节点）
sum by (node) (rate(elasticsearch_thread_pool_rejected_count{name="write"}[5m]))

# 查询线程池排队长度（reject 前兆）
elasticsearch_thread_pool_queue_count{name="search"}

# 磁盘使用率趋势预测：按 6h 增长率推算多久写满（小时）
(elasticsearch_filesystem_data_capacity_bytes - elasticsearch_filesystem_data_available_bytes)
  / clamp_min(deriv(elasticsearch_filesystem_data_available_bytes[6h]) * -1, 1)
/ 3600

# 老年代 GC 耗时占比突增
rate(elasticsearch_jvm_gc_collection_seconds_sum{name=~"old|OldGen|G1OldGeneration"}[5m])
```

> ⚠️ 告警必须带 `for` 持续时间：滚动重启、段合并会让 reject/未分配分片瞬间抖动，没有 `for` 会电话轰炸，告警疲劳后真故障被忽略。PromQL 表达式本身写进 YAML 规则时仍是**字符串**；告警 annotations 里的 Go 模板变量（双花括号包裹）在 Markdown 正文会被 VitePress 当 Vue 插值解析导致构建失败，本文统一用纯文本占位规避。

### 分级与响应

| 级别 | 触发条件 | 通知 | 响应时限 |
| :--- | :--- | :--- | :--- |
| **P1** | 集群 red / write 线程池持续拒绝 / 磁盘逼近 flood / 节点大量掉线 | 电话 + 群 | 15 分钟 |
| **P2** | 堆长期高位、GC 突增、未分配分片、线程池排队增长 | 群 + 工单 | 1 小时 |
| **P3** | 写入/查询速率偏离基线、CPU 高位、慢查询增多 | 日报 / 看板 | 当日 |

---

## 5. 🔍 慢日志与热点诊断（告警触发后的取证）

```json
// 索引级慢日志阈值（动态设置；示例值以随版本官方手册为准）
PUT /logs-order-000001/_settings
{
  "index.search.slowlog.threshold.query.warn": "10s",
  "index.search.slowlog.threshold.query.info": "5s",
  "index.search.slowlog.threshold.fetch.warn": "1s",
  "index.indexing.slowlog.threshold.index.warn": "10s"
}
```

```bash
# CPU 热点线程（type=cpu 默认；另有 wait/block/mem，取值以版本为准）
escurl "$ES_URL/_nodes/hot_threads?type=cpu&threads=3"
# 正在运行的长任务
escurl "$ES_URL/_tasks?detailed=true&s=*running*&pretty"
```

| 告警 | 第一时间取证命令 | 常见根因 |
| :--- | :--- | :--- |
| write 拒绝 | `_cat/thread_pool?v&h=node.name,write.queue,write.rejected` + `_nodes/hot_threads` | 写入超容量、段合并、磁盘慢、堆压力 |
| 堆高位 / GC | `_nodes/stats/jvm,process` + `_cat/nodes?h=heap.percent,cpu` | 聚合/排序吃堆、fielddata、分片过多 |
| 未分配分片 | `_cluster/allocation/explain` + `_cat/allocation` | 磁盘水位、节点掉线、分配规则冲突 |
| 查询慢 | 慢日志 + `_tasks` + `profile API` | 查询未走 filter、深分页、数据倾斜 |

> ⚠️ 慢日志阈值设在**索引级**，需按业务分别设置；开启后日志量可能很大，生产要控制级别与保留期。log4j2 中的 appender 配置以随版本官方手册为准。

---

## 6. 📊 Grafana 面板建议

| 面板 | 内容 |
| :--- | :--- |
| 集群总览 | cluster status、在线节点数、未分配分片、relocating 数 |
| JVM / GC | 堆使用率、GC 次数与耗时（年轻代/老年代）、STW 时长 |
| 线程池 | write/search 的 queue 与 rejected 速率（reject 曲线必须单独放大） |
| 存储 | 各节点磁盘使用率 + **基于增长率的写满预测**、段数量 |
| 索引 / 查询 | indexing rate、search rate、慢查询计数、P99 延迟 |
| 业务 | 按索引下钻写入/查询流量，识别热点索引与倾斜 |

> ⚠️ 磁盘同样要配**预测型告警**（按 24h 增长率推算剩余天数），不要只设 `>85%`。Elasticsearch 越过 flood 水位会变只读，业务写入直接失败，恢复需要先腾空间再解除只读（见 [③ 日常操作速查](/elasticsearch-daily-ops)）。

---

## 7. 🔀 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 采集频率 | 30~60s | 10~15s，线程池/堆建议 10s |
| 监控端点 | 可直连 9200 | 仅监控网段可达，禁用匿名，专用最小权限账号 |
| 告警通道 | 群消息 | 电话 + 值班 + 升级策略 |
| 慢日志 | 可全开调试 | 按索引设阈值、控制日志量与保留期 |
| 规则管理 | 手工 | PrometheusRule 声明式 + GitOps + 定期演练 |

---

## 8. 🕳️ 常见坑速查

1. **只看 green 不看线程池**：`rejected` 持续 >0 时请求已在丢，健康状态却仍是 green。
2. **`ActiveShards` 当可用性**：分片全分配不代表查询不超时，延迟与慢查询要单独看。
3. **集群状态只看单节点颜色**：`_cluster/health` 取的是最差分片的状态，应按颜色标签聚合告警。
4. **指标名硬编码不看 exporter 输出**：社区 exporter 指标名/标签随版本变，规则不触发还没人发现。
5. **磁盘只设静态阈值**：不做增长预测，等到 flood 只读才处理，业务已受影响。
6. **告警没有 `for`**：滚动重启瞬间抖动就电话轰炸，最终告警疲劳、真故障被忽略。
7. **慢日志阈值设成全局**：应设在索引级并按业务区分；全开会把磁盘写满。
8. **凭据写进 metricbeat.yml 明文**：监控账号也用最小权限 + 密钥管理，不落到版本库。

---

## 9. ✅ 监控上线检查单（可填写模板）

```text
集群：____________   采集方案：□Stack Monitoring □elasticsearch_exporter
核验方式：curl <metrics端点>/metrics | grep ____  □ 已逐项确认指标暴露
P1 规则：□cluster red □write 拒绝 □磁盘预测 □节点掉线
P2 规则：□堆高位 □GC 突增 □未分配分片 □线程池排队
慢日志：□按索引设阈值 □日志量可控 □保留期已配置
通知通道：P1____  P2____  P3____   告警 for 时长：P1__m / P2__m
演练：□停 1 个数据节点验证 P1 触发并恢复  □人为制造写入拒绝验证取证链路
验收人：______   日期：______
```

---

## 10. 📚 整理说明

- 本文示例 IP 为 RFC 1918 私有地址，监控账号口令 / API Key 均为占位符；实际凭据从密钥管理系统读取，不写入配置、脚本与版本库。
- 命令与指标以 Elastic 8.x / 9.x 官方文档为主；社区 exporter 的指标名、标签、堆/GC 指标表达、磁盘水位默认值、慢日志参数**以随版本官方手册为准**。
- 写作前查证：Elastic 官方《Monitoring Elasticsearch》《Nodes stats API》《Cluster health API》《Thread pool settings》《Slow log settings》文档。
- 涉敏规则：不含真实公网 IP、真实主机名、明文口令、个人邮箱与手机号；PromQL 用 `text` 代码块，annotations 用纯文本占位，代码块语言标记仅使用 VitePress 支持的高亮器。

> ➡️ 采集与告警就绪后，故障发生时如何按 SOP 定位与恢复？见 [⑤ 故障处理](/elasticsearch-troubleshooting)。
