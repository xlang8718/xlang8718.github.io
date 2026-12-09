# ② Kafka 业务对接规范

> **本文是「Kafka」运维系列的第 ② 篇**，面向"业务应用要接 Kafka"：把 Topic 规划、生产/消费可靠性语义、顺序性、重试与死信、变更窗口一次约定清楚。**绝大多数线上消息事故不是 Broker 挂了，而是接入时参数选错**。依据 Apache Kafka 官方 Producer/Consumer Configs、Topic-Level Configs 与 KIP 文档。
>
> 参考：[Kafka 官方文档 - 配置](https://kafka.apache.org/documentation/#configuration) · [Producer Configs](https://kafka.apache.org/documentation/#producerconfigs) · [Consumer Configs](https://kafka.apache.org/documentation/#consumerconfigs)
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [③ 日常操作速查](/kafka-daily-ops) · [④ 监控告警建设](/kafka-alerting) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑥ 性能调优指南](/kafka-tuning)

---

## 1. 🧭 接入流程与责任分工

```text
业务提需求 → 可靠性等级评审 → Topic 规划审批 → 建 Topic/授权 → 客户端参数评审
    → 联调与压测 → 接入 Lag 告警（见④）→ 灰度上线 → 验收与回滚预案
```

| 环节 | 负责人 | 产出物 |
| :--- | :--- | :--- |
| 可靠性等级评审 | 业务 + 架构 | 能否容忍丢失/重复/乱序，明确 SLA |
| Topic 规划 | 运维 + 业务 | 分区数、RF、保留时长、清理策略、压缩 |
| 建 Topic / ACL | 运维 | 声明式清单、最小权限账号 |
| 客户端参数 | 业务方 | 生产者/消费者配置清单（本文模板） |
| 监控告警 | 运维 | Lag、错误率、ISR 告警规则 |
| 验收 | 双方 | 故障演练报告、回滚预案 |

> ⚠️ 生产环境**关闭 `auto.create.topics.enable`**（见①），topic 必须由运维按审批创建。客户端拼错名字静默创建出 RF=1 的 topic 是经典事故。

---

## 2. 🏷️ Topic 命名与规划

| 项 | 规范 | 示例 |
| :--- | :--- | :--- |
| 命名 | `{业务域}.{实体}.{事件}`，全小写，点/连字符分隔 | `order.payment.succeeded` |
| 环境隔离 | 用前缀或独立集群，禁止 prod/dev 共用同名 | `prod.order.*` / `dev.order.*` |
| 分区数 | 由目标吞吐与并发度反推（见①），**只能增不可减** | `6` |
| 副本 | RF=3，`min.insync.replicas=2` | — |
| 保留 | 按"消费者最长可容忍停机时间"设定，不是越大越好 | `168h` |
| 清理策略 | 事件流 `delete`；状态快照/维表 `compact` | `cleanup.policy=compact` |

```bash
# 创建（运维执行）
bin/kafka-topics.sh --bootstrap-server broker-1.example.com:9092 \
  --create --topic order.payment.succeeded \
  --partitions 6 --replication-factor 3 --if-not-exists \
  --config min.insync.replicas=2 \
  --config retention.ms=604800000 \
  --config compression.type=producer
```

> 📌 `compression.type=producer` 表示**保留生产者端选用的压缩算法**，Broker 不重复解压/压缩，是吞吐最优解（详见⑥）。`cleanup.policy=compact` 的 topic 不能当作事件流顺序消费，它只保证每个 key 的最新值。

---

## 3. 📤 生产者：可靠性语义是第一决策

### 3.1 三档 `acks` 的真实含义

| `acks` | 等待范围 | 宕机后果 | 适用 |
| :--- | :--- | :--- | :--- |
| `0` | 不等任何确认 | 发出即可能丢，`retries` 基本无效 | 允许大量丢失的埋点 |
| `1` | 只等 Leader 写本地日志 | Leader 在副本跟上前宕机 → 丢消息 | 日志类，非关键 |
| **`all`（`-1`）** | 等**当前 ISR 全部**确认 | 只要还有一个当时 ISR 副本存活就不丢 | ✅ 订单/支付/交易 |

> ⚠️ **`acks=all` 不等于绝对不丢**：它等的是「当前 ISR」，不是「全部副本」。若 Follower 已被移出 ISR、ISR 只剩 Leader，`acks=all` 就退化成 `acks=1`。必须配合 **`min.insync.replicas=2`**（RF=3）与 **`unclean.leader.election.enable=false`** 才构成完整保证。达不到下限生产者会收到 `NotEnoughReplicas` / `NotEnoughReplicasAfterAppend` —— 这是**主动拒绝写入**，属于预期行为，业务必须捕获而非忽略。

### 3.2 生产推荐配置

```ini
# producer.properties（Kafka 3.x/4.x 客户端）
bootstrap.servers=broker-1.example.com:9092,broker-2.example.com:9092,broker-3.example.com:9092
acks=all
enable.idempotence=true
retries=2147483647
max.in.flight.requests.per.connection=5
delivery.timeout.ms=120000
request.timeout.ms=30000
compression.type=lz4
linger.ms=5
batch.size=65536
key.serializer=org.apache.kafka.common.serialization.StringSerializer
value.serializer=org.apache.kafka.common.serialization.StringSerializer
```

| 参数 | 说明与坑 |
| :--- | :--- |
| `enable.idempotence` | **Kafka 3.0 起默认为 `true`**（KIP-679），开启后自动要求 `acks=all`、`retries` 极大、`max.in.flight` ≤5；2.x 需显式开启。幂等只在**单会话内**生效，进程重启后不保证 |
| `max.in.flight.requests.per.connection` | 幂等开启时 ≤5 才能保序；设大于 5 且未开幂等，重试会导致**分区内乱序** |
| `delivery.timeout.ms` | 一条消息从发送到成功/放弃的总上限，必须 ≥ `request.timeout.ms + linger.ms` |
| `compression.type` | `lz4` / `zstd` 吞吐与压缩比均衡；`gzip` CPU 开销高 |
| `linger.ms` / `batch.size` | 微量等待换批量，是吞吐调优主旋钮（见⑥） |

> 📌 **事务与 Exactly-Once**：跨分区/跨 topic 的原子写需要 `transactional.id` + `enable.idempotence=true` + `isolation.level=read_committed`（消费端）。事务会显著增加延迟，只有在"读-处理-写"流式链路（如 Kafka Streams exactly_once_v2）里才值得启用；普通请求-响应业务用「幂等生产 + 消费端幂等去重」更划算。

---

## 4. 📥 消费者：位点提交决定重复量

### 4.1 推荐配置

```ini
# consumer.properties
bootstrap.servers=broker-1.example.com:9092,broker-2.example.com:9092,broker-3.example.com:9092
group.id=order-payment-consumer
auto.offset.reset=earliest
enable.auto.commit=false
max.poll.records=200
max.poll.interval.ms=300000
session.timeout.ms=45000
heartbeat.interval.ms=15000
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
isolation.level=read_committed
```

| 参数 | 关键语义 |
| :--- | :--- |
| `auto.offset.reset` | 仅当**无有效位点**时生效（`earliest` / `latest` / `none`）。⚠️ 位点因过期被删后会重新触发，可能重放大量历史数据 |
| `enable.auto.commit=false` | 生产必须关闭，改为**处理成功后手动 `commitSync`/异步提交**，否则会丢消息 |
| `max.poll.interval.ms` | 两次 `poll()` 的最大间隔；处理逻辑超时会被踢出组触发重平衡（⑤的高频故障源） |
| `session.timeout.ms` | 心跳超时判死；`heartbeat.interval.ms` 建议 ≤ 其 1/3 |
| `CooperativeStickyAssignor` | 协作式粘性分配，避免 eager 协议"全组停世界"重平衡 |
| `isolation.level` | 上游用了事务时设 `read_committed`，否则会读到未提交/已中止消息 |

### 4.2 位点提交的三种语义

```text
① 先提交后处理  → 提交成功、处理失败 ⇒ 丢消息（禁止）
② 先处理后提交  → 处理成功、提交失败 ⇒ 重复消费（推荐，业务侧幂等兜底）
③ 事务内一并提交 → 需要外部存储支持，成本最高
```

> ⚠️ Kafka 提供的是 **at-least-once**（配合幂等生产可做到端到端 effectively-once）。**业务侧必须实现幂等**：以业务主键/消息 key 做唯一约束或去重表，不要指望中间件替你保证"只处理一次"。

### 4.3 新重平衡协议（4.x）

Kafka 4.0 起 **KIP-848 新一代消费组协议 GA**，服务端默认启用，客户端需显式 `group.protocol=consumer` 才使用新协议。它把分配逻辑移到服务端，大幅降低大规模组的重平衡停顿，同时新增 `kafka-groups.sh` 管理命令。

> 📌 新协议下**静态成员 `group.instance.id` 语义不同**（不再用 `session.timeout.ms` 等待静态成员回归），滚动升级前须按所用版本的官方升级说明核对，不要混用新旧协议组成员。

---

## 5. 🔀 顺序性与分区键

| 需求 | 做法 |
| :--- | :--- |
| 同一业务实体有序 | 用**实体 ID 作 key**，同 key 必落同一分区，分区内天然有序 |
| 全局有序 | 单分区 topic（牺牲并行度，基本不推荐） |
| 扩容保序 | ⚠️ **增加分区会改变 key→partition 映射**，有状态聚合/顺序敏感业务必须双写迁移 |

```java
// 按订单号分区，保证同一订单的事件顺序
ProducerRecord<String, String> record =
    new ProducerRecord<>("order.payment.succeeded", orderId, payload);
producer.send(record, (metadata, ex) -> {
    if (ex != null) {
        // 必须记录并告警：acks=all + minISR 不足会走到这里
        log.error("send failed, topic={}, key={}", metadata != null ? metadata.topic() : "-", orderId, ex);
    }
});
```

> ⚠️ 生产端**务必注册回调**。`send()` 异步返回 Future，不检查回调/`get()` 的话，`NotEnoughReplicas`、序列化失败、超时全部被静默吞掉。

---

## 6. 🔁 重试、退避与死信

```text
业务消费 → 失败 → 本地重试（指数退避，限次数）
              ├─ 可恢复（网络/限流）→ 重新入队
              └─ 不可恢复（格式/业务校验）→ 死信 Topic + 告警 + 人工处置
```

| 项 | 约定 |
| :--- | :--- |
| 重试 Topic | `{原topic}.retry.{层级}`，避免阻塞主分区 |
| 死信 Topic | `{原topic}.dlt`，保留期显著拉长，带原始 header/异常栈 |
| 重试上限 | 明确次数与总时长，防止毒丸消息无限循环 |
| 可观测 | 死信条数必须进告警（见④），不许"写了没人看" |

> 📌 Schema Registry / Avro 是 **Confluent 生态组件**，不是 Apache Kafka 自带能力；若自建 schema 治理，需在接入规范里明确兼容性策略（BACKWARD / FULL）与破坏性变更的审批流程。

---

## 7. 📋 业务接入申请表（可填写模板）

```text
业务系统：____________   负责人：________   可靠性等级：□可丢 □至少一次 □事务
Topic 名：____________   分区数：____  RF：3  min.insync.replicas：2
峰值写入：____ 条/s  单条大小：____ KB  保留时长：____ h
消息 key：________（顺序性依据）    value 格式：□JSON □Avro □其他____
acks：all   enable.idempotence：true   compression.type：____
消费组：____________   预计实例数：____   单条处理耗时 P99：____ ms
位点提交：□手动（默认）□自动     幂等方案：________________
重试/DLT：□需要 □不需要         Lag 告警阈值：____（见④）
联系人/工单：____________       评审结论：□通过 □驳回
```

---

## 8. 🕳️ 常见坑速查

1. **`acks=all` 但 `min.insync.replicas=1`**：ISR 收缩时退化成 `acks=1`，仍会丢。
2. **只看 `send()` 不看回调**：所有发送失败被吞，事故发现靠业务投诉。
3. **`enable.auto.commit=true`**：位点先于业务处理提交，崩溃即丢消息。
4. **处理耗时 > `max.poll.interval.ms`**：反复被踢出组、持续重平衡，表现为"Lag 一直涨但消费者在跑"。
5. **以为 Kafka 保证 exactly-once**：不写业务幂等，重复消费直接造成重复扣款/重复单。
6. **上线后随手加分区**：key 映射变化，顺序敏感链路瞬间乱序。
7. **混用 2.x 教程参数**：3.0+ 幂等默认开启、4.0 无 `--zookeeper`、4.x 新重平衡协议，参数行为随版本变化。
8. **`auto.offset.reset=latest` 且不监控 Lag**：新组上线直接跳过存量消息，业务以为"没数据"。
