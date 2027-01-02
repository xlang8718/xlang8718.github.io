# 专项：Kafka ISR 收缩与磁盘写满连锁故障

> **本文是「中间件 / Kafka」的典型故障专项**。[① KRaft 集群部署](/kafka-cluster) 至 [⑦ 巡检工作清单](/kafka-inspection) 覆盖集群与运维生命周期，本篇聚焦「磁盘写满 → 日志目录 offline → ISR 收缩 → `UnderMinIsrPartitionCount` 非 0 → 生产报 `NotEnoughReplicas`」这条最容易演变成数据丢失的连锁路径，给出定位顺序、止损 SOP 与防线设计。
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [③ 日常操作速查](/kafka-daily-ops) · [④ 监控告警建设](/kafka-alerting) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑥ 性能调优指南](/kafka-tuning) · [⑦ 巡检工作清单](/kafka-inspection) · [专题：Kafka Streams 与 exactly-once 语义](/kafka-streams-exactly-once)

---

## 1. 🚨 故障现场：一条典型的连锁反应

典型报警顺序往往不是「磁盘满了」，而是业务先报「发不进去消息」：

```text
业务侧：org.apache.kafka.common.errors.NotEnoughReplicasException
    或 NotEnoughReplicasAfterAppendException
监控侧：IsrShrinksPerSec 持续 > 0，UnderReplicatedPartitions > 0
    随后 UnderMinIsrPartitionCount > 0，AtMinIsrPartitionCount 上升
Broker 侧：OfflineLogDirectoryCount > 0，日志出现 No space left on device
最终态：部分分区无 Leader（OfflinePartitionsCount > 0），消费停滞
```

**速查表（现象 → 优先怀疑 → 第一动作）**：

| 现象 | 优先怀疑 | 第一动作 |
| :--- | :--- | :--- |
| `UnderReplicatedPartitions > 0` | 某 Broker 掉线 / follower 落后 / 单盘 offline | 查 broker 在线数与 `kafka-log-dirs.sh --describe` |
| `UnderMinIsrPartitionCount > 0` 且业务报 `NotEnoughReplicas` | ISR 已低于 `min.insync.replicas`，`acks=all` 写入被拒 | 先确认副本为何掉队，**不要先调低 min.insync.replicas** |
| `OfflineLogDirectoryCount > 0` | 磁盘写满或 I/O 故障使日志目录离线 | `df -h` 确认水位，按 SOP 扩容或安全释放空间 |
| `UncleanLeaderElectionsPerSec > 0` | 曾发生非 ISR 副本选主，**可能已丢已确认消息** | 立即冻结变更，核对数据一致性并复盘 |
| 仅某几个 Topic 写慢、磁盘并未满 | 分区集中在少数 Broker、热点分区或磁盘 I/O 瓶颈 | 查分区分布与 `RemoteTimeMs`、`RequestQueueSize` |

本文所有参数名、默认值、错误码与版本边界均标注「以实际使用的 Kafka 版本官方手册为准」；文中 `<broker-host>`、`<log-dir>`、`<topic>`、`<bootstrap>` 均为占位符，`192.0.2.x` 为 RFC 5737 文档保留地址。

---

## 2. 🧩 机理：为什么磁盘写满会变成「写不进去」甚至「丢数据」

### 2.1 ISR、高水位与 `acks=all` 的绑定关系

- **ISR（In-Sync Replicas）**：与 Leader 保持同步的副本集合。官方配置说明指出：若 follower 至少在 `replica.lag.time.max.ms`（默认 **30000 ms / 30 秒**，以随版本官方手册为准）内未发送 fetch 请求或未追上 Leader 日志末端，Leader 会将其移出 ISR。
- **`acks=all`（等价 `acks=-1`）**：Leader 需等待**当前 ISR 全部副本**确认才返回成功；只要有至少一个 ISR 副本存活，已提交消息就不会丢。
- **`min.insync.replicas`**（默认 **1**，以随版本官方手册为准）：`acks=all` 时允许成功写入所需的**最小 ISR 数量（含 Leader）**。若 ISR 少于该值，生产者抛 `NotEnoughReplicas` 或 `NotEnoughReplicasAfterAppend`。
- **高水位（High Watermark）**：官方 ELR 文档明确「严格 min ISR」规则——当 ISR 小于 `min.insync.replicas` 时，高水位不能推进；无论 `acks` 如何设置，消息在复制到全部 ISR 且满足 `min.insync.replicas` 之前对消费者不可见。
- **典型安全组合**：副本数 3 + `min.insync.replicas=2` + 生产者 `acks=all`，可容忍 1 个副本失效且不丢已确认消息；但**容忍不了 2 个副本同时失效**。

### 2.2 磁盘写满的两条恶化路径

```text
路径 A（单盘/单 Broker 写满）
  磁盘 100% → 写 IOException → 该 log.dirs 目录被标记为 offline
  → OfflineLogDirectoryCount > 0 → 该目录上的副本不可读写
  → 分区 ISR 收缩 → 若 ISR < min.insync.replicas，生产者写入失败

路径 B（全局保留策略失效）
  写入速率 > 清理速率 / retention 设置过大 / 消费停滞导致堆积
  → 所有 Broker 磁盘同时逼近 100% → 多分区同时脱离 ISR
  → 触发 Leader 重新选举；若此时 unclean.leader.election.enable=true
  → 非 ISR 副本被选为 Leader，已确认消息可能丢失
```

> ⚠️ **`unclean.leader.election.enable` 自 Kafka 0.11.0.0 起默认 `false`**（以随版本官方手册为准），优先保证一致性而不是可用性。生产环境**绝不要为了「让分区恢复可写」临时把它改成 `true`**：一旦选出落后的 Leader，已确认数据会被截断，损失不可逆。

### 2.3 版本边界：ELR（KIP-966 Part 1）改变了什么

Apache Kafka 官方《Eligible Leader Replicas》文档说明：

- **4.0 起提供 ELR（Eligible Leader Replicas）能力，4.0 默认未启用**；需设置 `eligible.leader.replicas.version=1` 开启，**4.1 起新集群默认启用**（以随版本官方手册为准）。
- KRaft Controller 在 `PartitionRecord` 中记录「不在 ISR 但数据至少到高水位、可安全选主」的副本；选主顺序为：**ISR 非空→选 ISR；否则 ELR 非空→选未 fenced 的 ELR；再否则选最后已知且未 fenced 的 Leader**。
- 开启 ELR 后的运维红线：`min.insync.replicas` 变为集群级配置，不允许在 broker 级修改；**更新集群级 `min.insync.replicas`（即使值不变）或更新某 Topic 的 `min.insync.replicas` 都会清空 ELR 状态**。因此故障处置中「随手改一下 min.insync.replicas」在 ELR 环境下副作用更大。

---

## 3. 🔍 四步法取证：先定范围，再定根因

### 第一步：确认磁盘与日志目录状态

```bash
# 在所有 Broker 依次执行，找出写满或 I/O 异常的盘
df -h
df -i
iostat -xz 1 3

# 查看各 log.dirs 是否 offline 与分区分布（选项名以随版本官方手册为准）
bin/kafka-log-dirs.sh --bootstrap-server "$BOOTSTRAP" --describe
```

### 第二步：确认欠副本与不可用分区

```bash
# KRaft 模式统一用 --bootstrap-server；4.x 已移除 --zookeeper
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --under-replicated-partitions
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --unavailable-partitions

# 聚焦单个 Topic 查看每个分区的 Leader / ISR / Replicas
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --topic <topic>
```

输出解读要点：

- `ISR` 为空 → 分区失去 Leader，生产消费均中断。
- `ISR` 数量小于 `Replicas` 但不少于 `min.insync.replicas` → 仍可写，但冗余下降，须尽快恢复。
- `ISR` 数量小于 `min.insync.replicas` → `acks=all` 写入被拒，业务报错。

### 第三步：核对 JMX 关键指标（正常值以 Kafka 官方 Monitoring 页为准）

| 指标 MBean 简名 | 官方正常值 | 本次故障中的含义 |
| :--- | :--- | :--- |
| `UnderReplicatedPartitions` | `0` | 有副本不在 ISR |
| `UnderMinIsrPartitionCount` | `0` | ISR 已低于 `min.insync.replicas`，`acks=all` 写入受阻 |
| `AtMinIsrPartitionCount` | `0`（稳态） | 已贴着最小 ISR 运行，再掉一个副本即拒写 |
| `OfflineLogDirectoryCount` | `0` | 至少有一个日志目录离线（常见因磁盘写满） |
| `FailedIsrUpdatesPerSec` | `0` | Controller 拒绝 ISR 更新，元数据链路异常 |
| `IsrShrinksPerSec` / `IsrExpandsPerSec` | 稳态应为 `0` | 持续收缩说明副本反复掉队 |
| `MaxLag`（ReplicaFetcherManager） | 与单次 produce 最大 batch 成比例 | follower 复制滞后过大 |
| `UncleanLeaderElectionsPerSec` | `0` | 非 0 表示可能已发生数据丢失 |
| `OfflinePartitionsCount`（KRaft Controller） | `0` | 无 Leader 分区数 |

> ⚠️ Kafka 默认禁用远程 JMX，且 JMX 认证默认不开启；生产启用远程 JMX 必须配置 `KAFKA_JMX_OPTS` 安全参数（以随版本官方手册为准），否则监控端口本身会成为风险面。

### 第四步：查日志确认直接错误

```bash
# 定位 IOException / No space left on device / KafkaStorageException / NotEnoughReplicas
grep -Ei "No space left|KafkaStorageException|offline log dir|NotEnoughReplicas|shrinking ISR" \
  <log-dir>/server.log | tail -n 100
```

`KafkaStorageException` 官方定义为「处理请求时发生的磁盘相关 IOException」，客户端收到后应刷新元数据并重试；服务端则会把对应日志目录加入 offline 列表。因此**看到该异常先修磁盘，不要只重启 Broker 了事**。

---

## 4. 🧨 六类高频诱因与对应处置

| 诱因 | 判据 | 处置方向 |
| :--- | :--- | :--- |
| 单盘写满 | 仅一块盘 100%，`OfflineLogDirectoryCount > 0` | 扩容或安全释放该盘空间 → 确认目录重新在线 → 等待 ISR 自动扩展 |
| 多盘同时逼近上限 | 全部 Broker `df` 均 > 85%，写入速率持续高于清理速率 | 先限流/暂停非核心生产，再按保留策略清理或扩容，禁止只重启 |
| 清理线程失效 | `log.cleanup.policy` / `retention.ms` / `retention.bytes` 配置不符预期 | 用 `kafka-configs.sh --describe` 核对 Topic 级覆盖，修正后观察段文件删除 |
| follower 长期落后 | `MaxLag` 持续增长、`IsrShrinksPerSec` 伴生网络/磁盘告警 | 排查 follower 磁盘 I/O、网络带宽与 `replica.fetch.wait.max.ms`（默认 500 ms，须小于 `replica.lag.time.max.ms`） |
| 分区/热点倾斜 | 少数 Broker `PartitionCount`、`LeaderCount` 明显偏高 | 重新分配分区并重平衡 Leader，配合限流避免迁移风暴 |
| 误改危险参数 | `unclean.leader.election.enable=true` 或 `min.insync.replicas` 被调低 | 立即回滚配置并核对是否有非干净选主记录与数据差异 |

---

## 5. 🛠 止损 SOP：先恢复磁盘，再恢复 ISR

> **红线（任何一步都不要做）**：① 不要 `rm -rf` 删除 `log.dirs` 下的分区目录；② 不要为了让分区恢复可写而把 `unclean.leader.election.enable` 设为 `true`；③ 不要在磁盘仍写满时反复重启 Broker。

### 5.1 应急止血（10 分钟内）

1. **降写入**：对非核心 Topic 限流或暂停生产端，减缓磁盘恶化；保留错误信息与时间戳。
2. **查空间**：`df -h` 找出满盘，核对是否存在异常大文件、日志轮转失控（如系统日志占满数据盘）。
3. **安全腾空间（按优先级）**：
   - 云盘/存储在线扩容（风险最低，首选）；
   - 若确认旧数据可弃，按 **Topic 级 retention 缩短 + 观察清理线程**释放，而不是手工删 segment；
   - 多盘不均时，将可迁移分区重分配到同节点其他空闲盘（目录 offline 期间 `kafka-reassign-partitions.sh` 可能无法处理该目录上的副本，需结合扩容或按官方磁盘故障流程处理）。
4. **确认目录恢复在线**：`OfflineLogDirectoryCount` 回落至 `0`，`server.log` 不再报 `No space left on device`。

### 5.2 恢复与复核

```bash
# 1) 观察 ISR 是否自动扩展，MaxLag 是否收敛
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --under-replicated-partitions

# 2) 核对 UnderMinIsrPartitionCount / AtMinIsrPartitionCount / OfflinePartitionsCount 全部归零

# 3) 若因网络隔离导致 broker 被 fenced，待链路恢复后按官方流程重启该 broker 并等待追平
```

**恢复完成判据（四项全满足）**：

- [ ] `OfflineLogDirectoryCount = 0`、`UnderReplicatedPartitions = 0`、`UnderMinIsrPartitionCount = 0`、`OfflinePartitionsCount = 0`。
- [ ] `UncleanLeaderElectionsPerSec` 在故障窗口内始终为 `0`（非 0 须升级为数据一致性事件）。
- [ ] 生产者 `acks=all` 错误率归零，消费端无异常Offset 回退。
- [ ] 复核各 Broker 磁盘水位与分区分布，形成复盘记录。

> ⚠️ 若已发生非干净选主，或分区曾出现 `ISR` 为空且被迫选主，**不要宣称「零数据丢失」**；需按业务侧消息序列号或对账表核查缺口，并在复盘中如实记录。

---

## 6. 🛡 防线设计：把磁盘水位做成提前量

| 防线 | 建议做法 | 依据 / 边界 |
| :--- | :--- | :--- |
| 副本与写入语义 | 副本数 3、`min.insync.replicas=2`、生产者 `acks=all` | 官方典型组合；容忍 1 副本失效，容忍不了 2 副本同时失效 |
| 未-clean 选主 | 保持 `unclean.leader.election.enable=false` | 自 0.11.0.0 默认 false，以随版本官方手册为准 |
| 磁盘水位告警 | 分级预警（例如 70% 关注 / 80% 扩容 / 85%+ 紧急），阈值按业务基线与扩容时长定 | 非官方硬指标，需结合扩容 SLA 校准 |
| 核心指标告警 | `OfflineLogDirectoryCount>0`、`UnderMinIsrPartitionCount>0`、`IsrShrinksPerSec` 持续非 0、`UncleanLeaderElectionsPerSec>0` | 官方 Monitoring 页给出正常值 `0` |
| 保留策略 | 同时评估 `retention.ms`（默认约 7 天）与 `retention.bytes`（默认 -1 无大小上限） | 以随版本官方手册为准；只设时间不设大小时，突发流量仍可打满盘 |
| ELR 评估 | 4.x 集群评估开启 ELR 提升选主安全性；变更前核对 `min.insync.replicas` 配置层级 | 4.0 需 `eligible.leader.replicas.version=1`，4.1 起新集群默认启用，以随版本官方手册为准 |
| 容量演练 | 定期演练「单盘写满」「单 Broker 掉线」与扩容恢复 | 验证告警链路与 SOP 有效性 |

---

## 7. ⚠️ 常见坑与 dev / prod 差异

| 常见坑 | 说明 |
| :--- | :--- |
| 把 `min.insync.replicas` 当成「允许写入的最小副本数」就调成 1 | 它只是下限；`acks=all` 时 **ISR 全部副本**都要确认，ISR=3 且 `min.insync.replicas=2` 仍要等 3 个 |
| 单副本 Topic 套 `acks=all` + `min.insync.replicas=2` | 永远无法满足，写入全部失败；`min.insync.replicas` 必须 ≤ 副本数 |
| 只盯磁盘使用率不看 `OfflineLogDirectoryCount` | 多盘场景下某块盘满即离线，整体使用率可能看起来不高 |
| `replica.fetch.wait.max.ms` ≥ `replica.lag.time.max.ms` | 官方明确前者应始终小于后者，否则低吞吐 Topic 会频繁收缩 ISR |
| 故障中随意修改 `min.insync.replicas` | 非 ELR 环境会削弱耐久保证；ELR 环境会清空 ELR 状态并只允许集群级修改 |
| 依赖 `--zookeeper` 老命令排障 | Kafka 4.x 已完全移除 ZooKeeper，须统一使用 `--bootstrap-server` |
| 磁盘清完之后立刻全量恢复生产 | ISR 尚未扩展、副本仍在追平，此时再故障极易击穿 min ISR |

- **dev 环境**：单/三 Broker，重点验证分区副本配置、`acks=all` 报错语义与 retention 生效；可以用人为限流复现 ISR 收缩，但不要练习危险参数。
- **prod 环境**：三副本 + `min.insync.replicas=2` + `acks=all`，磁盘分层告警，日志目录离线与 ISR 指标接入值班告警；扩容与分区重分配必须限流并避开业务高峰。

---

## 8. 📝 处置记录模板

```text
故障时间：____ ~ ____        影响 Topic / 分区：____
触发告警：□ OfflineLogDirectoryCount  □ UnderMinIsrPartitionCount  □ NotEnoughReplicas
直接根因：□ 单盘写满  □ 全局容量不足  □ retention 失效  □ follower 滞后  □ 网络隔离
关键取证：df -h / kafka-log-dirs.sh / kafka-topics.sh --describe / server.log 关键字
是否发生非干净选主：□ 否  □ 是（数据对账结论：____）
处置动作：限流____ → 扩容/释放____ → 等待 ISR 扩展____ → 复核____
恢复判据：四项指标归零时间 ____，生产者错误率归零时间 ____
改进项：□ 调整水位告警  □ 修正 retention  □ 分区重平衡  □ 扩容预案  □ 演练排期
```

---

## 9. 📚 参考来源与整理说明

- Apache Kafka 官方文档 *Monitoring*（4.0 / 3.6）：`UnderReplicatedPartitions`、`UnderMinIsrPartitionCount`、`AtMinIsrPartitionCount`、`OfflineLogDirectoryCount`、`FailedIsrUpdatesPerSec`、`IsrShrinksPerSec`、`MaxLag` 等指标定义与正常值；远程 JMX 安全说明。
- Apache Kafka 官方文档 *Configuration*（4.1）：`min.insync.replicas`（默认 1、cluster-wide、`acks=all` 语义、ELR 开启后语义变化）、`replica.lag.time.max.ms`（默认 30 秒）、`replica.fetch.wait.max.ms`（默认 500 ms 且应小于前者）、`unclean.leader.election.enable`（默认 false）、`retention.ms` / `retention.bytes` 等。
- Apache Kafka 官方文档 *Eligible Leader Replicas*（4.0 / 4.4，KIP-966 Part 1）：严格 min ISR 与高水位、选主顺序、4.0 需 `eligible.leader.replicas.version=1`、4.1 新集群默认启用、ELR 状态下 `min.insync.replicas` 变更约束。
- Apache Kafka Javadoc *KafkaStorageException*：磁盘 IOException 转换为 `KafkaStorageException` 与客户端刷新元数据重试语义。
- 阿里云 EMR《Kafka 磁盘写满运维 / 磁盘故障运维》：工程侧「扩容、节点内分区迁移、数据清理」三类恢复路径与 offline log dir 处理经验（社区云厂商实践，仅作操作思路参考）。

> **整理说明**：Kafka 不同大版本在 KRaft/ELR、配置默认值与脚本选项上存在差异，本文对参数名、默认值、版本边界均标注「以随版本官方手册为准」；文中主机、Topic、路径与引导地址均为占位符或 RFC 5737 文档保留地址，不含真实资产与凭据。
