# ① Kafka KRaft 集群部署与容量规划

> **本文是「Kafka」运维系列的第 ① 篇**，讲集群形态选型、KRaft 部署落地与容量规划。Kafka 自 **4.0 起彻底移除 ZooKeeper**，默认且只能以 KRaft 模式运行；3.3~3.9 是 ZK/KRaft 并存的过渡期。很多网上教程里的 `--zookeeper` 命令在 4.x 已不存在，**先确认版本再照抄命令**。依据 Apache Kafka 官方 KRaft / Configuration / Upgrade 文档。
>
> 参考：[Kafka KRaft 官方文档](https://kafka.apache.org/documentation/#kraft) · [KIP-500 / KIP-604 移除 ZooKeeper 与 CLI 标志](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500) · [Kafka 4.0 发布公告](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement/)
>
> 相关阅读：[② 业务对接规范](/kafka-business) · [③ 日常操作速查](/kafka-daily-ops) · [④ 监控告警建设](/kafka-alerting) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑥ 性能调优指南](/kafka-tuning) · [⑦ 巡检工作清单](/kafka-inspection)

---

## 1. 🧭 版本与部署形态选型

| 版本线 | 元数据模式 | 运维结论 |
| :--- | :--- | :--- |
| ≤ 2.8 | 仅 ZooKeeper | 已 EOL，不建议新建 |
| 3.3 ~ 3.9 | KRaft 已可用于生产，ZK 仍可用 | 存量集群；新建优先 KRaft，规划迁移 |
| **4.0 及以上** | **仅 KRaft（ZooKeeper 已移除）** | 新建集群的标准形态；ZK 迁移须走 ZK→KRaft 升级路径 |
| 4.2 | KRaft + KIP-848 新消费组协议、share group（队列语义） | 关注新 CLI（`kafka-groups.sh`、`kafka-get-offsets.sh`） |

> ⚠️ **版本差异是本文第一坑**：Kafka 4.0 客户端要求 Java 11、Broker/Connect/Tools 要求 **Java 17**；4.0 同时移除了 `zookeeper.connect`、`inter.broker.protocol.version`、`broker.id` 等一批 ZK 时代配置，改用 `node.id`、`metadata.version`（`kafka-features.sh` 管理）。照 2.x 教程写配置会直接启动失败。

### 进程角色

KRaft 用 `process.roles` 定义节点角色：

| `process.roles` | 含义 | 适用 |
| :--- | :--- | :--- |
| `broker` | 只做数据节点 | 生产推荐（与 controller 分离） |
| `controller` | 只做元数据仲裁节点 | 生产推荐，通常 3 或 5 个 |
| `broker,controller` | 混合节点（combined） | **仅开发/测试**，官方明确不建议用于关键生产环境 |

> 📌 controller 需**多数派存活**：3 个可容忍 1 个故障，5 个可容忍 2 个。因此 controller 数量必须是奇数，且跨机架/可用区部署。

---

## 2. 🏗️ 目标拓扑（生产基线）

```text
┌────────────── Controller Quorum（3 节点，仅元数据）──────────────┐
│  ctrl-1:9093   ctrl-2:9093   ctrl-3:9093      (process.roles=controller) │
└──────────────────────┬───────────────────────────────────────────┘
                       │ KRaft Raft 协议 / 9093
┌──────────────────────┴───────────────────────────────────────────┐
│  Broker 数据平面（≥3 节点，process.roles=broker）                    │
│  broker-1:9092  broker-2:9092  broker-3:9092                        │
│  log.dirs=/data/kafka-logs  （独立数据盘，禁止 /tmp）                 │
└───────────────────────────────────────────────────────────────────┘
```

> 💡 小集群（≤6 broker）也可让 3 个节点同时承担 broker+controller 降低机器数，但要接受「controller 无法独立滚动/扩容」的代价。**核心交易链路建议分离**。

---

## 3. 📐 容量规划

### 3.1 四个维度的估算

| 维度 | 估算方法 | 经验基线 |
| :--- | :--- | :--- |
| **磁盘** | `日增量 × 副本数 × 保留天数 × (1 + 压缩/索引余量)` | 预留 **≥30%** 空闲，磁盘写满是灾难级故障（见 ⑤） |
| **分区数** | 按目标吞吐反推：`目标吞吐 ÷ 单分区吞吐` | 单分区写几 MB/s ~ 十几 MB/s，务必用自己的压测值 |
| **页缓存** | Kafka 读多依赖 OS page cache，不是 JVM heap | 内存优先给 OS，**JVM heap 通常 6~8 GB 即可**，过大反而挤占 page cache 且 GC 压力上升 |
| **网络** | `峰值写入 × 副本数 + 消费读出 + 副本同步` | 万兆网卡起步，跨机房同步要单独算带宽 |

```bash
# 压测拿到自己环境的单分区基准，不要照搬别人的数字
bin/kafka-producer-perf-test.sh \
  --topic perf-test --num-records 10000000 --record-size 1024 \
  --throughput -1 --producer-props \
  bootstrap.servers=broker-1.example.com:9092 \
  acks=all compression.type=lz4
```

### 3.2 分区数不能拍脑袋

- 分区数是**并行度上限**：一个分区同一时刻只能被组内一个消费者消费。
- 分区**只能增加、不能减少**；增加分区会改变 `key → partition` 映射，破坏有状态处理的顺序假设。
- 分区过多会增加 controller 元数据量、选举耗时、打开文件数与端到端延迟；4.x 支持更多分区，但依然要控制单 broker 分区规模。

> ⚠️ 常见误判：「先设 200 个分区以后再说」。分区膨胀后只能新建 topic + 双写迁移，代价远高于上线前压测。

---

## 4. ⚙️ 关键配置清单

### 4.1 controller 节点 `controller.properties`（静态 quorum 写法）

```ini
process.roles=controller
node.id=1
listeners=CONTROLLER://ctrl-1.example.com:9093
controller.listener.names=CONTROLLER
listener.security.protocol.map=CONTROLLER:SSL,PLAINTEXT:PLAINTEXT
# 3 个 controller 必须完整枚举，且所有节点保持一致
controller.quorum.voters=1@ctrl-1.example.com:9093,2@ctrl-2.example.com:9093,3@ctrl-3.example.com:9093
metadata.log.dir=/data/kraft-metadata
```

> 📌 4.x 引入 KIP-853 **动态 quorum**：改用 `controller.quorum.bootstrap.servers`（不必枚举全部 voter），并用 `kafka-storage.sh format --standalone` / `--initial-controllers` 引导。静态 `controller.quorum.voters` 在 4.x 仍兼容但已非推荐写法，**以所用版本的官方 KRaft 文档为准**。

### 4.2 broker 节点 `server.properties`

```ini
process.roles=broker
node.id=101
listeners=PLAINTEXT://:9092
advertised.listeners=PLAINTEXT://broker-1.example.com:9092
listener.security.protocol.map=PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT
controller.listener.names=CONTROLLER
controller.quorum.voters=1@ctrl-1.example.com:9093,2@ctrl-2.example.com:9093,3@ctrl-3.example.com:9093
log.dirs=/data/kafka-logs

# —— 生产必改（官方默认值偏保守）——
default.replication.factor=3
min.insync.replicas=2
unclean.leader.election.enable=false
auto.create.topics.enable=false
num.partitions=6
log.retention.hours=168
log.segment.bytes=1073741824
offsets.topic.replication.factor=3
transaction.state.log.replication.factor=3
transaction.state.log.min.isr=2
```

| 配置 | 官方默认 | 生产建议 | 原因 |
| :--- | :--- | :--- | :--- |
| `min.insync.replicas` | `1` | `2`（配 RF=3 + `acks=all`） | 默认为 1 时 ISR 只剩 Leader，`acks=all` 退化为 `acks=1` |
| `unclean.leader.election.enable` | `false`（Apache 官方） | 保持 `false` | 允许非 ISR 副本选主会丢已确认消息；⚠️ 部分云厂商默认值不同，须核对 |
| `auto.create.topics.enable` | `true` | `false` | 拼错 topic 名会静默创建，污染元数据 |
| `log.dirs` | `/tmp/kafka-logs` | 独立持久盘 | `/tmp` 被清理即数据全丢 |
| `offsets.topic.replication.factor` | `3` | `3` | 单副本时 broker 故障会导致消费位点不可用 |

> 💡 `min.insync.replicas` 只在 `acks=all`（或 `-1`）时生效；达不到下限生产者抛 `NotEnoughReplicas` / `NotEnoughReplicasAfterAppend`。这是"可用性换持久性"的显式取舍，业务接入时必须告知（见 ②）。

---

## 5. 🚀 部署步骤（KRaft 静态 quorum 示例）

```bash
# 1) 生成集群 ID —— 全集群只能用同一个
CLUSTER_ID="$(bin/kafka-storage.sh random-uuid)"
echo "$CLUSTER_ID"      # 保存到配置管理平台，后续扩容要用

# 2) 每个节点（controller 与 broker 都要）用同一 CLUSTER_ID 格式化存储目录
bin/kafka-storage.sh format -t "$CLUSTER_ID" -c config/controller.properties
bin/kafka-storage.sh format -t "$CLUSTER_ID" -c config/server.properties
# 4.x 动态 quorum 引导写法：
# bin/kafka-storage.sh format --cluster-id "$CLUSTER_ID" --standalone -c config/controller.properties

# 3) 先启动 3 个 controller，再启动 broker
bin/kafka-server-start.sh -daemon config/controller.properties
bin/kafka-server-start.sh -daemon config/server.properties
```

> ⚠️ **KRaft 与 ZK 时代最大的操作差异**：KRaft 不会自动格式化空目录、也不会自动生成 cluster ID。忘记 `format` 或各节点 `CLUSTER_ID` 不一致，节点会拒绝加入 quorum 并在日志里报 `Inconsistent cluster id`。

### 用 systemd 托管（生产）

```ini
[Unit]
Description=Apache Kafka Broker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=kafka
Group=kafka
Environment="KAFKA_HEAP_OPTS=-Xmx6G -Xms6G"
Environment="LOG_DIR=/var/log/kafka"
ExecStart=/opt/kafka/bin/kafka-server-start.sh /opt/kafka/config/server.properties
ExecStop=/opt/kafka/bin/kafka-server-stop.sh
Restart=on-failure
RestartSec=10
LimitNOFILE=100000

[Install]
WantedBy=multi-user.target
```

> 📌 优雅停机很重要：KRaft 下 controller 会主导 leader 迁移，比 ZK 时代的 `controlled.shutdown.*` 更可靠；但**仍应先 `kafka-server-stop.sh` 再停机器**，避免触发不必要的 leader 切换。

---

## 6. ✅ 上线验证

```bash
# controller quorum 健康（4.x）
bin/kafka-metadata-quorum.sh --bootstrap-server broker-1.example.com:9092 describe --status

# 集群元数据版本（升级/降级时核对）
bin/kafka-features.sh --bootstrap-server broker-1.example.com:9092 describe

# broker 是否都注册、API 版本是否一致
bin/kafka-broker-api-versions.sh --bootstrap-server broker-1.example.com:9092

# 建一个 RF=3 的测试 topic，确认副本分布与 ISR 完整
bin/kafka-topics.sh --bootstrap-server broker-1.example.com:9092 \
  --create --topic smoke-test --partitions 3 --replication-factor 3 --if-not-exists
bin/kafka-topics.sh --bootstrap-server broker-1.example.com:9092 \
  --describe --topic smoke-test
```

| 检查项 | 期望 |
| :--- | :--- |
| `describe --status` | Leader 存在、`CurrentVoters` 为 3、无掉队 observer |
| topic describe | 每个分区 `Replicas` 与 `Isr` 完全一致、Leader 分布均匀 |
| 写入测试 | `acks=all` 生产 + 消费均能读到，杀掉 1 个 broker 后仍可读写 |
| 故障演练 | 停 1 个 controller 后 quorum 仍可用；停 2 个则按预期不可写 |

---

## 7. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 角色 | `broker,controller` 混合单节点 | broker / controller 分离，≥3 节点 |
| 副本 | RF=1 | RF=3，`min.insync.replicas=2` |
| 监听 | `PLAINTEXT` | `SASL_SSL` / mTLS + ACL 授权 |
| 自动建 topic | 可开 | 必须关闭，走审批流程 |
| 存储 | 本地目录 | 独立数据盘 + 磁盘水位告警 + 定期容量复核 |
| JVM | 默认 | 固定 `-Xmx/-Xms`，GC 日志与 JMX 开启（见 ④） |

---

## 8. 🕳️ 常见坑速查

1. **照抄 `--zookeeper` 命令**：Kafka 3.0 起管理工具移除该参数（KIP-604），4.0 起 ZooKeeper 本身被删除，一律用 `--bootstrap-server`。
2. **`advertised.listeners` 写成 `0.0.0.0` 或漏配**：客户端拿到不可达地址，表现为"能连上但一直超时"。它必须是客户端真实可解析的主机名/IP。
3. **`log.dirs` 落在系统盘或 `/tmp`**：日志清理或磁盘打满直接丢数据。
4. **所有节点 `node.id` 相同 / `CLUSTER_ID` 不一致**：节点互相排斥，集群起不来。
5. **生产用 combined 模式**：controller 无法独立滚动升级，一次 broker 变更就影响元数据仲裁。
6. **JVM heap 给到 32G**：page cache 被挤占，读写延迟反而升高；Kafka 的缓存主要靠 OS。
7. **云产品默认值不等于 Apache 默认值**：托管 Kafka 常把 `unclean.leader.election.enable` 设为 `true`、RF 默认 2，上线前逐项核对。

---

## 9. 📋 上线检查单（可填写模板）

```text
集群名称：____________   版本：____________   模式：KRaft / ZK(仅存量)
controller 节点：____ 个（奇数，跨故障域：□是 □否）
broker 节点：____ 个    数据盘容量：____ TB   预估日增：____ GB
RF=__  min.insync.replicas=__  acks=__   保留时长：____ h
JVM heap：____ G   JMX 端口：____   监控接入：□ 已完成（见④）
备份/恢复演练：□ 已做   扩缩容预案：□ 已评审
验证人：______   日期：______
```

> ⚠️ 部署完成不等于可用：**必须用真实生产/消费链路 + 单节点故障演练验收**，只跑 `kafka-topics.sh --list` 说明不了任何可靠性问题。
