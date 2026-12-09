# ③ Kafka 日常操作速查

> **本文是「Kafka」运维系列的第 ③ 篇**，把高频运维动作收敛成一份可复制的命令速查：**所有 4.x 命令一律用 `--bootstrap-server`，不存在 `--zookeeper`**（Kafka 3.0 移除该标志，4.0 移除 ZooKeeper，KIP-604 / KIP-500）。文中地址均为文档示例地址。依据 Apache Kafka 官方 CLI 工具与运维文档。
>
> 参考：[Kafka 官方运维文档](https://kafka.apache.org/documentation/#operations) · [KIP-604：移除管理工具的 ZooKeeper 标志](https://cwiki.apache.org/confluence/display/KAFKA/KIP-604)
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [② 业务对接规范](/kafka-business) · [④ 监控告警建设](/kafka-alerting) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑥ 性能调优指南](/kafka-tuning) · [⑦ 巡检工作清单](/kafka-inspection)

---

## 1. 🧰 CLI 全景（先确认版本）

```bash
export BOOTSTRAP="broker-1.example.com:9092,broker-2.example.com:9092,broker-3.example.com:9092"
export KAFKA_HOME=/opt/kafka
# 带认证时统一用 --command-config，不要在命令行明文写口令
# --command-config /etc/kafka/client.properties
bin/kafka-topics.sh --version
```

| 目的 | 4.x 工具 | 备注 |
| :--- | :--- | :--- |
| Topic 增删改查 | `kafka-topics.sh` | `--bootstrap-server`，支持 `--if-exists` / `--if-not-exists` |
| 动态配置 | `kafka-configs.sh` | `--alter --add-config` / `--delete-config` |
| 消费组与 Lag | `kafka-consumer-groups.sh` | 4.x 另有 `kafka-groups.sh` 管理新型组 |
| 消费组位点 | `kafka-consumer-groups.sh --reset-offsets` | 高危，见第 4 节 |
| 按时间查位点 | `kafka-get-offsets.sh` | 4.x 引入，取代 `ResetOffset` 的部分手工活 |
| 优先副本选举 | `kafka-leader-election.sh` | `--election-type preferred` |
| 分区重分配 | `kafka-reassign-partitions.sh` | KRaft 下参数随版本变化，先 `--help` |
| KRaft 仲裁健康 | `kafka-metadata-quorum.sh` | `describe --status` |
| 元数据版本 | `kafka-features.sh` | 升级前后核对 `metadata.version` |
| 手工生产/消费 | `kafka-console-producer.sh` / `kafka-console-consumer.sh` | 4.2 起部分选项改名，见第 6 节 |
| 段文件内容 | `kafka-dump-log.sh` | 排查"消息到底落没落盘" |

> ⚠️ **执行前先 `--help`**：Kafka 4.2 对控制台工具选项做了整理，`--producer.config` / `--consumer.config` / `--property` 已打印弃用警告，替换为 `--command-config` / `--reader-property` / `--formatter-property`。不同小版本参数不完全一致，别背命令。

---

## 2. 📦 Topic 操作

```bash
# 列出 / 查看
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --list
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --topic order.payment.succeeded

# 只列出异常分区（日常巡检最有用的两个过滤器）
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --under-replicated-partitions
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --unavailable-partitions

# 创建（RF=3，显式关闭自动建 topic 的环境必须走审批）
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" \
  --create --topic order.refund.created --partitions 6 --replication-factor 3 \
  --if-not-exists --config min.insync.replicas=2 --config retention.ms=604800000

# 增加分区（只能增、不能减；会改变 key→partition 映射，须业务确认）
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" \
  --alter --topic order.refund.created --partitions 12

# 删除（不可逆，生产必须双人复核 + 先停生产者/消费者）
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --delete --topic order.refund.created
```

### describe 输出怎么读

```text
Topic: order.payment.succeeded  Partition: 0
  Leader: 101  Replicas: 101,102,103  Isr: 101,102,103  Elr:  LastKnownElr:
```

| 字段 | 含义 | 健康判据 |
| :--- | :--- | :--- |
| `Leader` | 当前服务读写副本 | 应为具体 broker id；`-1` 即无主，写入阻塞 |
| `Replicas` | 全部副本（分配视图） | 与 `Isr` 完全一致 |
| `Isr` | 当前同步副本集 | `Isr` 缺副本 → 欠副本分区（见④告警） |
| `Elr` | 4.0 KIP-966 引入的合格 leader 副本（预览特性） | 版本相关，不必强求有值 |

---

## 3. ⚙️ 动态配置（无需重启）

```bash
# 查看 topic 级配置
bin/kafka-configs.sh --bootstrap-server "$BOOTSTRAP" \
  --describe --entity-type topics --entity-name order.payment.succeeded

# 修改（保留期 7 天 → 3 天）
bin/kafka-configs.sh --bootstrap-server "$BOOTSTRAP" \
  --alter --entity-type topics --entity-name order.payment.succeeded \
  --add-config retention.ms=259200000

# 删除动态配置，回落 broker 默认值
bin/kafka-configs.sh --bootstrap-server "$BOOTSTRAP" \
  --alter --entity-type topics --entity-name order.payment.succeeded \
  --delete-config retention.ms

# 查看 broker 级动态配置与客户端配额
bin/kafka-configs.sh --bootstrap-server "$BOOTSTRAP" --describe --entity-type brokers --entity-name 101
```

| 可动态调整的高频项 | 作用 |
| :--- | :--- |
| `retention.ms` / `retention.bytes` | 磁盘吃紧时临时缩短保留 |
| `min.insync.replicas` | 故障期间临时放宽（⚠️ 有丢数据风险，须审批，见⑤） |
| `cleanup.policy` | 事件流 ↔ 压缩切换（谨慎，会改写历史数据） |
| `max.message.bytes` | 允许大消息（须同步改生产者/消费者） |

> ⚠️ KRaft 下**部分 ZK 时代的动态配置不再支持在线修改**（如 `advertised.listeners` 需重启，见官方 KRaft vs ZK 差异清单）。改之前查官方文档，别假设"所有配置都能 `--alter`"。

---

## 4. 👥 消费组与位点（最高危操作区）

```bash
# 查看 Lag：CURRENT-OFFSET / LOG-END-OFFSET / LAG 三列是核心
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" \
  --describe --group order-payment-consumer

# 查看组成员与各自负责的分区
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" \
  --describe --group order-payment-consumer --members --verbose

# 列出所有组 / 查看组状态
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" --list
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" \
  --describe --group order-payment-consumer --state
```

### 位点重置 SOP（必须按顺序）

```bash
# ① 先停止该组所有消费者实例，否则重置会被拒绝或立即被覆盖
# ② 先 dry-run 看计划（默认只打印，不执行）
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" \
  --group order-payment-consumer --topic order.payment.succeeded \
  --reset-offsets --to-earliest --dry-run

# ③ 确认无误后再 --execute
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" \
  --group order-payment-consumer --topic order.payment.succeeded \
  --reset-offsets --to-earliest --execute

# 其他常用目标
#   --to-latest               跳到最新
#   --shift-by -1000          相对当前回退 1000 条
#   --to-datetime 2026-12-01T00:00:00.000  按时间戳
#   --to-offset 12345         指定绝对位点（需 --topic 精确限定分区）
#   --from-file offsets.csv    精确按分区指定（最安全）
```

> ⚠️ **三个铁律**：① 组内无活跃成员才可执行；② 先 `--dry-run` 再 `--execute`；③ `--to-earliest` 会**重放整个保留期的数据**，可能冲垮下游。重置前必须评估下游幂等与容量，并在变更单里写明影响范围。

---

## 5. 🔁 副本、Leader 与 KRaft 仲裁

```bash
# 触发优先副本选举，均衡 Leader 分布（滚动重启/扩容后常用）
bin/kafka-leader-election.sh --bootstrap-server "$BOOTSTRAP" \
  --election-type preferred --all-topic-partitions

# KRaft controller 仲裁状态（4.x）
bin/kafka-metadata-quorum.sh --bootstrap-server "$BOOTSTRAP" describe --status

# 元数据版本（升级窗口核对）
bin/kafka-features.sh --bootstrap-server "$BOOTSTRAP" describe

# 分区重分配：生成计划 → 人工审阅 → 执行 → 校验（先 --help 确认版本参数）
bin/kafka-reassign-partitions.sh --bootstrap-server "$BOOTSTRAP" \
  --topics-to-move-json-file topics.json --broker-list "101,102,103" --generate
```

> 📌 **滚动重启顺序**：先 controller（保持多数派），再 broker 逐台；每台确认 `Isr` 恢复完整、无 `UnderReplicatedPartitions` 后再动下一台。KRaft 下 controller 会主导 leader 迁移，务必用 `kafka-server-stop.sh` 优雅停机。

---

## 6. 🖥️ 手工生产 / 消费与内容排查

```bash
# 带 key 的控制台生产（4.2+ 选项名）
bin/kafka-console-producer.sh --bootstrap-server "$BOOTSTRAP" \
  --topic smoke-test --property parse.key=true --property key.separator=":"

# 从头消费，打印 key 与分区
bin/kafka-console-consumer.sh --bootstrap-server "$BOOTSTRAP" \
  --topic smoke-test --from-beginning \
  --property print.key=true --property print.partition=true

# 查位点（4.x）：-1 最新、-2 最早；也可传毫秒时间戳或 ISO 时间字符串（按版本支持核对）
bin/kafka-get-offsets.sh --bootstrap-server "$BOOTSTRAP" \
  --topic order.payment.succeeded --time -2

# 直接看段文件（确认消息是否真的落盘 / 排查"消费不到"）
bin/kafka-dump-log.sh --files /data/kafka-logs/order.payment.succeeded-0/00000000000000000000.log \
  --print-data-log | head -40
```

> ⚠️ 控制台消费者**默认会创建临时消费组**，在生产集群反复 `--from-beginning` 会额外占用资源；排查完记得清理，或显式 `--group` 并置于独立命名。

---

## 7. 📋 变更单模板（可填写）

```text
变更编号：CHG-________   执行人/复核人：________ / ________
集群/版本：____________   窗口：____-__-__ __:__ ~ __:__
变更类型：□建Topic □改分区 □改配置 □位点重置 □扩缩容 □滚动重启 □重分配
影响 Topic / 消费组：________________________________
命令（含 dry-run 结果）：___________________________
前置检查：□无 UnderReplicated  □Lag 正常  □下游已告知  □备份/回滚方案
回滚方案：________________________________________
后置验证：□describe 正常 □Lag 回落 □业务确认  □告警无新增
```

---

## 8. ⏱️ 一页速查表

| 我想… | 命令要点 |
| :--- | :--- |
| 看哪些分区欠副本 | `kafka-topics.sh --describe --under-replicated-partitions` |
| 看哪个组堆积 | `kafka-consumer-groups.sh --describe --group <组名>` |
| 看组里有哪些成员 | 同上加 `--members --verbose` |
| 均衡 Leader | `kafka-leader-election.sh --election-type preferred --all-topic-partitions` |
| 临时缩短保留期 | `kafka-configs.sh --alter --add-config retention.ms=...` |
| 查 KRaft 仲裁 | `kafka-metadata-quorum.sh describe --status` |
| 回退位点 | 停组 → `--reset-offsets --dry-run` → `--execute` |
| 确认消息落盘 | `kafka-dump-log.sh --files <段文件> --print-data-log` |

---

## 9. 🕳️ 常见坑速查

1. **照抄 `--zookeeper` / `--broker-list`**：4.x 全部失效，只认 `--bootstrap-server`。
2. **`--delete` 当"软删除"**：实际立即不可逆，且默认 `delete.topic.enable=true`。
3. **随手加分区**：key 映射变化，顺序敏感业务乱序。
4. **位点重置没停消费者**：执行失败，或重置后立刻被旧实例覆盖。
5. **`--reset-offsets` 直接 `--execute`**：跳过 dry-run，把 `--to-earliest` 打到全量 topic 上，下游被打爆。
6. **改 `min.insync.replicas` 救写入**：能恢复可用性，但此时 `acks=all` 已失去持久性保证，必须限时恢复并留审计记录。
7. **控制台工具参数跨版本不一致**：4.2 起选项改名，先 `--help`。
8. **命令行明文写口令**：用 `--command-config` 指向权限受控的配置文件（见②），口令不进 shell history、不进文档。
