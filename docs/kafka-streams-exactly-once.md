# 专题：Kafka Streams 与 exactly-once 语义

> **本文是「Kafka」技术栈的深化专题**，「Kafka ①~⑦」覆盖集群与运维生命周期，本篇聚焦应用侧流处理库 Kafka Streams 的**处理语义与状态管理**，回答「什么场景下 exactly-once 真的成立、什么场景下不成立」。依据 Apache Kafka 官方 *Core Concepts: Processing Guarantees*、*Configuring a Streams Application* 与 *Kafka Streams Configs* 核实。
>
> 参考：[Kafka Streams 核心概念](https://kafka.apache.org/documentation/streams/core-concepts) · [配置 Streams 应用](https://kafka.apache.org/documentation/streams/developer-guide/config-streams) · [Kafka Streams Configs](https://kafka.apache.org/documentation/#streamsconfigs)
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [② 业务对接规范](/kafka-business) · [④ 监控告警建设](/kafka-alerting) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑥ 性能调优指南](/kafka-tuning) · [⑦ 巡检工作清单](/kafka-inspection)

---

## 1. 🧭 先看边界：EOS 到底保证什么

很多团队把「Kafka 开启 exactly-once」理解成「整条业务链路绝不重复」，这是最常见误判。Kafka Streams 的 exactly-once 语义（EOS，Exactly-Once Semantics）边界非常明确：

| 范围 | EOS 是否覆盖 | 说明 |
| :--- | :--- | :--- |
| 从源 Topic 读 → 本地状态存储更新 → 写回输出 Topic | ✅ 覆盖 | 输入 offset、changelog 状态、输出消息在同一个事务内原子提交 |
| 源 Topic 与输出 Topic 均在 Kafka 内 | ✅ 覆盖 | 需 `read_committed` 消费者才看不到未提交/已中止的事务消息 |
| 写入外部 MySQL / Redis / HTTP 接口 / 文件 | ❌ 不覆盖 | 外部系统不参与 Kafka 事务，必须自行做幂等键或事务外盒（Outbox） |
| 从外部系统读数据后由 Streams 处理 | ❌ 不覆盖 | 外部读取快照与 Kafka offset 无法原子绑定 |

> ⚠️ **一句话结论**：EOS 保证的是「Kafka 内部处理结果的原子可见性」，**不是**跨系统的分布式事务。下游写库若不做幂等，重放一次照样产生重复业务记录。

本文所有参数名、默认值与版本边界均标注「以实际使用的 Kafka 版本官方手册为准」；文中端点 `<broker-host>:9092`、路径 `<state-dir>`、应用名 `<app-id>` 均为占位符。

---

## 2. 🧩 应用模型：先把四个概念分清

Kafka Streams 是嵌在 Java/Scala 应用里的客户端库，不单独部署集群。理解 EOS 前先明确四个对象：

| 概念 | 作用 | 关键配置 |
| :--- | :--- | :--- |
| `application.id` | 应用的全局唯一标识；同一应用所有实例必须用**相同值** | 用作 `group.id`、内部 Topic 前缀、状态目录子目录名、默认 `client.id` 前缀 |
| Stream Task | 并行与状态的最小单位，由输入分区分配决定；一个 task 持有若干 state store | `num.stream.threads` 决定单实例线程数 |
| Changelog / Repartition Topic | 有状态算子（聚合、Join、去重）的持久化与重平衡依据由 Streams 自动创建 | `replication.factor`、`topicPrefix(...)` 相关配置 |
| Standby / Warmup Replica | 本地状态的影子副本，降低故障转移时的恢复耗时 | `num.standby.replicas`、`acceptable.recovery.lag`、`probing.rebalance.interval.ms` |

一个 Streams 应用实例可同时运行多个 stream thread，每个 thread 可承载多个 active task；扩容实例时 task 在实例间重新分配，本地 RocksDB 状态从 changelog topic 恢复。

> ⚠️ `application.id` 是「同一逻辑应用」的身份证。**升级若改变了拓扑语义又沿用旧 `application.id`**，Streams 会尝试复用旧内部 topic 与状态存储；官方建议升级时更新 `application.id`（如带版本号），除非明确需要复用存量状态。

---

## 3. 🔒 三种处理语义与 EOS v2 机制

### 3.1 语义对照

| `processing.guarantee` | 含义 | 版本与要求 |
| :--- | :--- | :--- |
| `at_least_once`（默认） | 消息可能重复处理，offset 显式提交，不丢数据 | 全版本可用 |
| `exactly_once_v2` | 输入 offset + 状态变更 + 输出写入原子提交 | 需 broker ≥ 2.5；EOS v2（KIP-447） |
| `exactly_once` / `exactly_once_beta`（已废弃） | EOS v1 / EOS v2 的旧别名 | 3.0 起废弃，不应在新项目使用 |

启用 EOS 时 Kafka Streams 会自动固定以下客户端行为，**不允许用户覆盖**：

- 消费者 `isolation.level=read_committed`：只读已提交事务消息，避免读到被中止事务的脏数据。
- 生产者 `enable.idempotence=true`：同生产者同分区消息带序列号去重。
- 消费者 `enable.auto.commit=false`：Streams 始终显式提交，保证至少一次基础语义。

### 3.2 EOS v2 如何原子提交

```text
poll 输入记录
  → 处理并更新本地 state store（同时写 changelog topic）
  → 输出记录写入输出 topic（事务生产者）
  → 在同一个 Kafka 事务中提交：输入 offset + changelog + 输出消息
  → 事务提交后，read_committed 消费者才能看到输出
```

若中途崩溃：事务未提交则被 broker 中止，输出对 `read_committed` 消费者不可见，输入 offset 不推进，重启后重新处理；新生产者实例通过事务 ID  fencing 掉僵尸生产者（zombie fencing），防止旧实例「复活」后写入重复结果。

> ⚠️ **副本因子是 EOS 的隐含前提**：官方明确要求 EOS 默认至少 3 个 broker，且建议所有相关 topic（`__transaction_state`、`__consumer_offsets`、内部 topic、业务 topic）副本因子为 3、`min.insync.replicas=2`。副本因子低于 3 时 EOS 实际可用性收益大幅削弱；开发环境可调整 broker 的 `transaction.state.log.replication.factor` 与 `transaction.state.log.min.isr` 适配单 broker，但不要把该做法带进生产。

---

## 4. 🛠️ 配置模板：dev 与 prod 分开

### 4.1 核心参数速查

| 参数 | 默认值 | 作用与建议 |
| :--- | :--- | :--- |
| `application.id` | 无（必填） | 集群内唯一；同应用所有实例一致 |
| `bootstrap.servers` | 无（必填） | 初始连接地址，生产至少列多个 broker |
| `state.dir` | `${java.io.tmpdir}/kafka-streams` | 本地状态目录；**同一机器跑同应用多实例时必须各自唯一** |
| `num.stream.threads` | `1` | 单实例处理线程数，通常不超过本机 CPU 核数 |
| `processing.guarantee` | `at_least_once` | 生产需 EOS 时设 `exactly_once_v2` |
| `commit.interval.ms` | `30000`（ALO）/ `100`（EOS） | 提交频率；EOS 下提交的是事务 |
| `transaction.timeout.ms` | EOS 下 `10000` | 事务最长开启时间；须 `>= commit.interval.ms` 且 `<= broker transaction.max.timeout.ms` |
| `replication.factor` | `-1`（用 broker 默认，需 broker ≥ 2.4） | changelog/repartition 副本因子，建议 `3` |
| `num.standby.replicas` | `0` | 建议 `1`；启用 n 个 standby 需 n+1 个应用实例 |
| `acceptable.recovery.lag` | `10000` | 判定实例「已追平」可接 active task 的 offsets 滞后上限 |
| `probing.rebalance.interval.ms` | `600000`（10 分钟） | 探测 warmup replica 追平情况的再均衡间隔，最小 1 分钟 |
| `group.protocol` | `classic` | `streams` 为新 Streams 组协议，需 broker 端启用；静态成员关系另有版本要求 |

### 4.2 dev 环境（单 broker 验证逻辑）

```java
import java.util.Properties;
import org.apache.kafka.streams.StreamsConfig;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.common.serialization.Serdes;

Properties props = new Properties();
props.put(StreamsConfig.APPLICATION_ID_CONFIG, "orders-agg-dev-v1");
props.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG, "127.0.0.1:9092");
props.put(StreamsConfig.DEFAULT_KEY_SERDE_CLASS_CONFIG, Serdes.String().getClass());
props.put(StreamsConfig.DEFAULT_VALUE_SERDE_CLASS_CONFIG, Serdes.String().getClass());
props.put(StreamsConfig.STATE_DIR_CONFIG, "<state-dir>/orders-agg-dev");
// 开发单 broker 时可放宽事务 topic 副本要求，仅用于本地验证
props.put(StreamsConfig.PROCESSING_GUARANTEE_CONFIG, StreamsConfig.EXACTLY_ONCE_V2);
```

### 4.3 prod 环境（EOS v2 + 韧性配置）

```java
Properties props = new Properties();
props.put(StreamsConfig.APPLICATION_ID_CONFIG, "orders-agg-prod-v1");
props.put(StreamsConfig.BOOTSTRAP_SERVERS_CONFIG,
          "<broker-1>:9092,<broker-2>:9092,<broker-3>:9092");
props.put(StreamsConfig.DEFAULT_KEY_SERDE_CLASS_CONFIG, Serdes.String().getClass());
props.put(StreamsConfig.DEFAULT_VALUE_SERDE_CLASS_CONFIG, Serdes.String().getClass());
props.put(StreamsConfig.STATE_DIR_CONFIG, "<state-dir>/orders-agg-prod");
props.put(StreamsConfig.NUM_STREAM_THREADS_CONFIG, 2);
props.put(StreamsConfig.PROCESSING_GUARANTEE_CONFIG, StreamsConfig.EXACTLY_ONCE_V2);
props.put(StreamsConfig.NUM_STANDBY_REPLICAS_CONFIG, 1);
props.put(StreamsConfig.topicPrefix("min.insync.replicas"), 2);
// 内部 changelog / repartition topic 副本因子；broker 2.4+ 可用 -1 继承 broker 默认
props.put(StreamsConfig.REPLICATION_FACTOR_CONFIG, 3);
// 单批 poll→处理→提交耗时确实可能超过 10s 时才调大，且不超 broker 上限
// props.put(StreamsConfig.producerPrefix(ProducerConfig.TRANSACTION_TIMEOUT_CONFIG), 30000);
```

> ⚠️ `transaction.timeout.ms` 调大虽能减少长事务被中止，但会**延迟僵尸生产者的 fencing**，并让 `read_committed` 消费者更久地阻塞在未提交数据上；只在压测证明确有长周期处理时调整，同时复核 broker 的 `transaction.max.timeout.ms`。

---

## 5. 📊 如何验证「确实没有重复」

EOS 不是配置项写完就生效，建议按可复现实验验收：

| 步骤 | 动作 | 判据 |
| :--- | :--- | :--- |
| 1 | 用带唯一业务键的源数据跑固定批次，记录输出 Topic 消息总数与业务键去重数 | 两者相等（基线无重复） |
| 2 | 在处理过程中 `kill -9` 一个应用实例（模拟崩溃） | 应用重启后从 changelog 恢复，不手工重置 offset |
| 3 | 统计输出 Topic 中 `read_committed` 可见消息与业务键去重数 | 崩溃前后无重复键、无丢键 |
| 4 | 人为让下游消费端用 `read_uncommitted` 读取同一输出 Topic | 可观察到事务中止产生的不可见消息，验证隔离级别差异 |
| 5 | 扩缩应用实例触发 task 重分配 | 状态恢复完成前不出现错算/重复计数 |

日常观测重点：

- Streams 内部 consumer 的 `records-lag-max` 与 `commit-latency-avg`；
- 生产者 `transaction-abort-rate` / `transaction-commit-rate`（指标名以随版本官方手册为准）；
- 本地 `state.dir` 磁盘使用率与 changelog topic 的保留策略（Streams 内部 topic 不应被外部清理策略误删）；
- `num.standby.replicas=1` 时客户端存储约翻倍，需同步规划磁盘。

---

## 6. ⚠️ 常见坑

1. **把 EOS 当跨系统事务**：输出写 MySQL 未做唯一键/幂等，重放一次就多一笔账；EOS 只覆盖 Kafka 内部。
2. **下游消费者用 `read_uncommitted`**：会读到最终被中止的事务消息，看起来像「EOS 失效」。
3. **副本因子设为 1**：`__transaction_state` 或输出 Topic 只有单副本时，broker 故障即无法保证事务与 EOS 可用性。
4. **沿用已废弃的 `exactly_once` / `exactly_once_beta`**：新版本应使用 `exactly_once_v2`，旧值随版本演进可能被移除。
5. **`transaction.timeout.ms < commit.interval.ms`**：EOS 下应用会直接启动失败；两者与 broker `transaction.max.timeout.ms` 必须满足大小关系。
6. **同机多实例共用同一 `state.dir`**：官方明确要求共享文件系统时各实例路径唯一，否则本地状态互相覆盖。
7. **升级改了拓扑却不变 `application.id`**：旧内部 topic 与状态被复用，出现字段不兼容或错算；需要重建状态时先做充分评估与备份。
8. **只用 `num.standby.replicas=1` 却只部署 1 个实例**：官方要求 n 个 standby 需要 n+1 个实例，否则 standby 无法落位。
9. **忽略乱序数据**：EOS 解决的是重复与原子性，不解决事件时间乱序；窗口聚合与 Stream-Table Join 的乱序行为需结合 `max.task.idle.ms` 与窗口宽限按版本核对。
10. **手工改 Streams 内部 topic**：删除、改保留期或改分区数会破坏状态恢复，故障时应先定位根因而非手工清理。

---

## 7. ✅ 上线检查清单

**dev / 测试环境**
- [ ] 单 broker 下事务 topic 副本参数已按开发规模调整，且未带入生产配置
- [ ] 已用唯一业务键跑通「崩溃 → 重启 → 输出无重复」验证
- [ ] 状态目录放在独立路径，重启容器不会误清（避免默认 `${java.io.tmpdir}`）

**prod 生产环境**
- [ ] Broker ≥ 3，相关 topic 副本因子 3、`min.insync.replicas=2`
- [ ] 下游消费者为 `read_committed`；外部 sink 已实现幂等键或事务外盒
- [ ] `application.id` 带版本标识，变更拓扑有明确的迁移/重建预案
- [ ] `state.dir` 持久化盘容量按「主状态 + standby 副本 + 恢复缓冲」评估
- [ ] `transaction.timeout.ms`、`commit.interval.ms`、broker 上限三者关系已核对
- [ ] 监控与告警已覆盖 lag、事务中止率、状态恢复时长与磁盘水位（可关联 [④ 监控告警建设](/kafka-alerting)）

---

## 8. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| `processing.guarantee` 默认 `at_least_once`、`exactly_once_v2` 需 broker ≥ 2.5 | *Configuring a Streams Application* / *Kafka Streams Configs* | `exactly_once`、`exactly_once_beta` 自 3.0 起废弃 |
| EOS 下 `commit.interval.ms` 默认 100ms、`isolation.level=read_committed`、`enable.idempotence=true` | 同上 | 由 Streams 强制控制，用户不可覆盖 |
| EOS 默认 3 broker、`min.insync.replicas=2`、所有相关 topic 副本 3 | 同上 | 开发可调 `transaction.state.log.replication.factor` / `min.isr` |
| EOS 下 `transaction.timeout.ms` 默认 10000，须 `>= commit.interval.ms` 且不超 broker 上限 | *Configuring a Streams Application*（4.4 文档） | 调大延迟僵尸 fencing，按版本核对 |
| EOS 原子覆盖输入 offset、状态存储与输出 topic | *Core Concepts: Processing Guarantees*（KIP-129 / KIP-447） | 不包含外部系统副作用 |
| `group.protocol` 默认 `classic`、`streams` 需 broker 端启用 | *Configuring a Streams Application* | 静态成员关系在新协议下的版本要求以随版本手册为准 |

> 整理说明：本文仅使用 Kafka 官方文档核实的参数与语义，端点、路径、应用名均为占位符，不含真实主机、账号、口令或内网地址。Kafka 各版本参数默认值与废弃节奏可能存在差异，**所有配置项、默认值与版本边界请以实际部署版本官方手册为准**；上线前按本文第 5 节实验做一次故障注入验收。
