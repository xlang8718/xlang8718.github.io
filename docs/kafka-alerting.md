# ④ Kafka 监控告警建设

> **本文是「Kafka」运维系列的第 ④ 篇**，把"该看什么指标、怎么采、阈值怎么定"落到可执行的采集配置与告警规则。Kafka 的指标以 **JMX MBean** 形式暴露，需通过 JMX Exporter 转成 Prometheus 指标；**Consumer Lag 不在 Broker 的标准 JMX 指标里**，必须单独采集。依据 Apache Kafka 官方 Monitoring 文档与 MBean 命名。
>
> 参考：[Kafka 官方 Monitoring](https://kafka.apache.org/documentation/#monitoring) · [Kafka Broker Configs / JMX](https://kafka.apache.org/documentation/#configuration)
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [② 业务对接规范](/kafka-business) · [③ 日常操作速查](/kafka-daily-ops) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑥ 性能调优指南](/kafka-tuning) · [⑦ 巡检工作清单](/kafka-inspection)

---

## 1. 🧭 四层指标体系

| 层 | 关注点 | 典型指标 |
| :--- | :--- | :--- |
| **L1 主机 / JVM** | 磁盘、CPU、网络、GC、FD | 磁盘使用率、iowait、page cache、GC pause、打开 fd 数 |
| **L2 Broker / 集群** | 副本健康、请求处理、控制器 | `UnderReplicatedPartitions`、`ActiveControllerCount`、`IsrShrinksPerSec`、`RequestHandlerAvgIdlePercent` |
| **L3 Topic / 分区** | 流量、分区均衡、Leader 分布 | `MessagesInPerSec`、`BytesInPerSec`、`BytesOutPerSec`、`PartitionCount`、`LeaderCount` |
| **L4 客户端 / 消费** | Lag、发送失败、重平衡 | Consumer Lag、生产错误率、rebalance 次数、`record-error-rate` |

> ⚠️ 只盯 QPS 和磁盘是最常见的监控缺口：**`UnderReplicatedPartitions > 0` 与 Consumer Lag 持续增长才是真正会先于业务投诉发出信号的两项**。

---

## 2. 📡 采集方案

```yaml
# docker-compose 片段 / JVM 启动参数示意（示例配置，按版本调整）
# KAFKA_OPTS 中挂载 JMX Exporter javaagent
services:
  broker:
    environment:
      KAFKA_OPTS: >-
        -javaagent:/opt/jmx_prometheus_javaagent.jar=9404:/etc/kafka/jmx-exporter.yml
      KAFKA_JMX_PORT: 9404
    ports:
      - "9404:9404"
```

```yaml
# jmx-exporter.yml（最小化白名单示例，实际按所用 Exporter 版本核对）
lowercaseOutputName: true
rules:
  - pattern: "kafka.server<type=ReplicaManager, name=(UnderReplicatedPartitions|UnderMinIsrPartitionCount|PartitionCount|LeaderCount|IsrShrinksPerSec|IsrExpandsPerSec)><>Value"
    name: "kafka_server_replicamanager_$1"
  - pattern: "kafka.controller<type=KafkaController, name=(ActiveControllerCount|OfflinePartitionsCount)><>Value"
    name: "kafka_controller_$1"
  - pattern: "kafka.server<type=BrokerTopicMetrics, name=(MessagesInPerSec|BytesInPerSec|BytesOutPerSec)><>(Count|OneMinuteRate)"
    name: "kafka_server_brokertopicmetrics_$1_$2"
  - pattern: "kafka.server<type=KafkaRequestHandlerPool, name=RequestHandlerAvgIdlePercent><>OneMinuteRate"
    name: "kafka_server_requesthandler_avg_idle_percent"
```

> 📌 JMX Exporter 的 `rules` 语法随版本变化，MBean 名称大小写也随 Kafka 版本微调（如 `IsrShrinksPerSec` 早期写作 `ISRShrinksPerSec`）。**上线前用 `curl localhost:9404/metrics | grep ...` 逐项确认指标真的暴露出来了**，不要只改配置不看输出。

### Consumer Lag 单独采集（三种方案对比）

| 方案 | 原理 | 优点 | 缺点 |
| :--- | :--- | :--- | :--- |
| `kafka-consumer-groups.sh --describe` 定时导出 | 调 Admin API 读 committed offset 与 log-end-offset | 零额外组件，官方命令 | 组多时调用开销大，需自己做增量采集 |
| **Kafka Lag Exporter / Burrow**（社区组件） | 常驻进程持续计算并暴露 Prometheus 指标 | 指标化、支持多集群、可算延迟 | 额外运维组件，非 Apache 官方 |
| 云厂商 / Confluent 指标 | 托管侧直接提供 `consumer-lag-offsets` | 省事 | 依赖平台，语义（offset 差值，非时间延迟）需核对 |

> ⚠️ **Lag 是 offset 差值，不是时间延迟**。1 万条 lag 在 1 万 TPS 的 topic 上只是 1 秒，在 1 TPS 的 topic 上是近 3 小时。告警阈值必须按 topic 的**消费速率**换算，或用 Burrow 这类能估算时间延迟的工具。

---

## 3. 🎯 核心 MBean 与告警判据

| MBean / 指标 | 官方含义 | 健康判据 | 告警级别 |
| :--- | :--- | :--- | :--- |
| `kafka.server:type=ReplicaManager,name=UnderReplicatedPartitions` | ISR 数 < 副本数的分区数 | **必须为 0**，>0 持续 5min 即告警 | P1 |
| `kafka.server:type=ReplicaManager,name=UnderMinIsrPartitionCount` | ISR < `min.insync.replicas` 的分区数 | 0；>0 时 `acks=all` 生产将被拒 | P1 |
| `kafka.controller:type=KafkaController,name=ActiveControllerCount` | 本节点是否为 active controller | **全集群求和恰好 = 1**；>1 脑裂、=0 无主 | P1 |
| `kafka.controller:type=KafkaController,name=OfflinePartitionsCount` | 无 Leader 的分区数 | 0；>0 直接阻塞读写 | P1 |
| `kafka.controller:type=ControllerStats,name=UncleanLeaderElectionsPerSec` | 非 ISR 选举次数 | **恒为 0**，>0 意味着可能已丢数据 | P1 |
| `kafka.server:type=ReplicaManager,name=IsrShrinksPerSec` | ISR 收缩速率 | 平时为 0；持续 >0 说明副本在掉队 | P2 |
| `kafka.server:type=KafkaRequestHandlerPool,name=RequestHandlerAvgIdlePercent` | 请求处理线程空闲比例（0~1） | 官方建议 > 0.3；持续 <0.2 说明处理线程饱和 | P2 |
| `kafka.network:type=SocketServer,name=NetworkProcessorAvgIdlePercent` | 网络线程空闲比例 | 同上 | P2 |
| `kafka.server:type=BrokerTopicMetrics,name=MessagesInPerSec` | 全 topic 写入速率 | 与基线对比，突降/突增都值得看 | P3 |
| `kafka.server:type=broker-metadata-metrics,name=last-applied-record-lag-ms` | KRaft broker 应用元数据记录滞后 | 接近 0；持续增大说明 broker 跟不上 controller | P2（仅 KRaft） |
| `kafka.log:type=LogFlushStats,name=LogFlushRateAndTimeMs` | 刷盘速率与耗时 | 耗时突增 → 磁盘问题先兆 | P3 |

> 📌 **4.x 新增关注点**：KRaft 专有指标 `last-applied-record-lag-ms`、`CurrentControllerId`（`kafka.server:type=MetadataLoader`）值得纳入；ZK 时代的 `kafka.controller:type=KafkaController,name=...` 部分指标在 KRaft 下语义或归属已变，按版本核对。

---

## 4. 🚨 告警规则

```yaml
# PrometheusRule 骨架（示例；annotations 用纯文本占位，避免模板语法）
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: kafka-broker-alerts
spec:
  groups:
    - name: kafka.rules
      rules:
        - alert: KafkaUnderReplicatedPartitions
          expr: kafka_server_replicamanager_UnderReplicatedPartitions > 0
          for: 5m
          labels: { severity: P1 }
          annotations:
            summary: "集群存在欠副本分区，请立即检查 broker 与 ISR"
        - alert: KafkaNoActiveController
          expr: sum(kafka_controller_ActiveControllerCount) != 1
          for: 2m
          labels: { severity: P1 }
          annotations:
            summary: "ActiveControllerCount 不等于 1，检查 controller quorum"
        - alert: KafkaUnderMinIsr
          expr: kafka_server_replicamanager_UnderMinIsrPartitionCount > 0
          for: 3m
          labels: { severity: P1 }
          annotations:
            summary: "存在 ISR 低于 min.insync.replicas 的分区，acks=all 写入将被拒"
        - alert: KafkaRequestHandlerBusy
          expr: kafka_server_requesthandler_avg_idle_percent < 0.2
          for: 10m
          labels: { severity: P2 }
          annotations:
            summary: "请求处理线程持续饱和，检查 CPU/磁盘/请求量"
```

```text
# 常用 PromQL（表达式本身，可粘贴到 Grafana / 告警规则）
# 消费 Lag 时间化估算：用 lag 除以该 topic 消费速率，得到"还要追多久（秒）"
sum by (group, topic) (kafka_consumergroup_lag)
  / clamp_min(sum by (group, topic) (rate(kafka_consumergroup_current_offset[5m])), 0.001)

# 写入流量同比突降（发现生产者全挂）
sum(rate(kafka_server_brokertopicmetrics_MessagesInPerSec_Count[5m]))
  / sum(rate(kafka_server_brokertopicmetrics_MessagesInPerSec_Count[5m] offset 1d)) < 0.3

# 分区 Leader 倾斜（单 broker Leader 数 / 平均值）
max(kafka_server_replicamanager_LeaderCount)
  / avg(kafka_server_replicamanager_LeaderCount) > 1.5
```

> ⚠️ 本文的 PromQL 用 `text` 代码块展示，**PromQL 不是 VitePress 支持的高亮语言**，写 YAML 规则时表达式仍是字符串。另外 PrometheusRule 的 annotations 常使用 Go 模板变量（双花括号包裹），该写法在 Markdown 正文里会被 VitePress 当作 Vue 插值解析导致构建失败，本文统一用纯文本占位符规避。

### 分级与响应

| 级别 | 触发条件 | 通知 | 响应时限 |
| :--- | :--- | :--- | :--- |
| **P1** | 欠副本 / 无主分区 / controller 异常 / Unclean 选举 / 磁盘将满 | 电话 + 群 | 15 分钟 |
| **P2** | ISR 频繁收缩、处理线程饱和、Lag 时间化超阈值、元数据滞后 | 群 + 工单 | 1 小时 |
| **P3** | 流量偏离基线、Leader 倾斜、刷盘耗时上升 | 日报/看板 | 当日 |

> 📌 **Lag 告警建议用双阈值**：`lag > 绝对值阈值` 且 `持续 N 分钟仍在增长`。只设绝对值会被低吞吐 topic 误报、被高吞吐 topic 漏报；只设增长趋势会在夜间批量任务时刷屏。

---

## 5. 📊 Grafana 面板建议

| 面板 | 内容 |
| :--- | :--- |
| 集群总览 | Broker 在线数、ActiveControllerCount、UnderReplicatedPartitions、OfflinePartitions |
| 流量 | MessagesIn/BytesIn/BytesOut 按 topic 下钻 |
| 副本健康 | IsrShrinks/Expands、Leader 分布热力图、重分配进度 |
| 消费 | 按 group 的 Lag 与**时间化估算延迟**（比原始 lag 更可行动） |
| 资源 | 磁盘使用率与增长趋势、iowait、JVM GC pause、FD 数 |

> ⚠️ 磁盘要配**预测型告警**（按 24h 增长率推算剩余天数），不要只设 `>85%`。Kafka 磁盘写满后 broker 会直接下线，恢复往往要缩保留期 + 删数据（见⑤）。

---

## 6. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 采集频率 | 30~60s | 15s，Lag 10~30s |
| JMX 端口 | 可直连 | 仅监控网段可达，禁止公网暴露 |
| 告警通道 | 群消息 | 电话 + 值班 + 升级策略 |
| 规则管理 | 手工 | PrometheusRule 声明式 + GitOps + 定期演练 |

---

## 7. 🕳️ 常见坑速查

1. **只监控 Broker 不监控 Consumer Lag**：业务已经堆积几小时，值班还在看"集群一切正常"。
2. **把 Lag 当时间**：不同吞吐的 topic 用同一个 1 万条阈值，误报漏报齐飞。
3. **`ActiveControllerCount` 只看单节点**：必须**全集群求和 = 1**，单节点 0 是正常的。
4. **MBean 名大小写写错**（`IsrShrinksPerSec` vs `ISRShrinksPerSec`）：规则永远不触发，且没人发现。上线后务必 `curl /metrics` 核对。
5. **沿用旧版消费者 JMX 指标**：`kafka.consumer:type=ConsumerFetcherManager,name=MaxLag` 属老客户端时代，现代客户端请用 Admin API / Lag Exporter。
6. **KRaft 集群仍按 ZK 指标告警**：`zookeeper.*` 已不存在，需换 `broker-metadata-metrics` 系列。
7. **告警没有 `for` 持续时间**：滚动重启瞬间欠副本就电话轰炸，告警疲劳后真故障被忽略。

---

## 8. ✅ 监控上线检查单（可填写模板）

```text
集群：____________   JMX 端口：____   Exporter 版本：____
核对方式：curl <监控端点>/metrics | grep ____  □ 已逐项确认指标暴露
P1 规则：□欠副本 □无主分区 □controller 异常 □Unclean 选举 □磁盘预测
Lag 采集方案：□脚本 □Lag Exporter □云平台   阈值策略：绝对值____ + 增长____min
通知通道：P1____  P2____  P3____
演练：□杀 1 个 broker 验证 P1 触发  □停消费者验证 Lag 告警
验收人：______   日期：______
```
