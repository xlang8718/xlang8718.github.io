# ⑤ Kafka 故障处理手册

> **本文是「Kafka」运维系列的第 ⑤ 篇**，按「分层定位 → 高频场景 → 处置模板」组织。Kafka 故障有个特点：**Broker 侧的异常几乎都会先反映在 ISR / Controller / Lag 三个信号上**，所以排障不要从日志瞎翻，先看这三个。依据 Apache Kafka 官方 Monitoring / KRaft / Configs 文档。
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [② 业务对接规范](/kafka-business) · [③ 日常操作速查](/kafka-daily-ops) · [④ 监控告警建设](/kafka-alerting) · [⑥ 性能调优指南](/kafka-tuning) · [⑦ 巡检工作清单](/kafka-inspection)

---

## 1. 🧭 分层排障路径

```text
① 集群是否可用？
   ├─ controller quorum 是否多数派 → kafka-metadata-quorum.sh describe --status
   └─ 是否恰好 1 个 ActiveController → ④ 的 ActiveControllerCount 全集群求和
② Broker 是否健康？
   ├─ 进程/端口/磁盘/GC → 主机层 + JMX
   └─ 是否有欠副本、无主分区 → kafka-topics.sh --describe --under-replicated-partitions
③ Topic/分区是否健康？
   ├─ Isr 是否等于 Replicas，Leader 是否分布均匀
   └─ 保留期/配额/权限配置是否被改过
④ 客户端是否健康？
   ├─ 生产：错误率、NotEnoughReplicas、request-latency
   └─ 消费：Lag、组成员数、重平衡次数、处理耗时
⑤ 数据面对账：发出了？落盘了？消费到了？
```

> ⚠️ **先止血还是先查因**：涉及数据丢失风险（Unclean 选举、磁盘写满、误删 topic）时，先保护现场（停写入、留日志与 `describe` 输出快照），再动手恢复；不要一边重启一边覆盖证据。

---

## 2. ⚡ 高频故障速查表

| 现象 | 首查命令 | 常见根因 |
| :--- | :--- | :--- |
| 生产报 `NotEnoughReplicas` | `kafka-topics.sh --describe --topic <t>` | ISR < `min.insync.replicas`；broker 宕机或副本掉队 |
| 大量 `UnderReplicatedPartitions` | `--describe --under-replicated-partitions` | broker 下线、磁盘慢、网络分区、副本同步线程饱和 |
| 消费全面阻塞 | `--describe --unavailable-partitions` | 无 Leader 分区；controller quorum 失去多数派 |
| Lag 持续上涨 | `kafka-consumer-groups.sh --describe --group <g>` | 消费变慢、实例数不足、频繁重平衡、下游阻塞 |
| 消费者反复被踢出组 | 组内成员数 + `max.poll.interval.ms` | 单条处理超时、GC 停顿、同步调用下游 RT 飙升 |
| 写入延迟陡增 | `RequestHandlerAvgIdlePercent` + 磁盘 iowait | 磁盘瓶颈、压缩/批量参数回退、page cache 被挤占 |
| Broker 起不来 | `server.log` + `meta.properties` | `CLUSTER_ID` 不一致、未 `format`、`node.id` 冲突 |
| 客户端连上就超时 | `--describe` + `advertised.listeners` | 广播地址不可达、DNS/防火墙、监听器协议映射错 |

---

## 3. 🔻 场景一：ISR 收缩 / 欠副本分区

```bash
# 定位受影响分区
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --under-replicated-partitions

# 看掉队 broker 是否在线、磁盘与网络
bin/kafka-metadata-quorum.sh --bootstrap-server "$BOOTSTRAP" describe --status
bin/kafka-broker-api-versions.sh --bootstrap-server "$BOOTSTRAP" | head -20

# 追副本同步线程与请求耗时（JMX 或 Exporter 指标，见④）
# 关注 IsrShrinksPerSec、RequestHandlerAvgIdlePercent、ReplicaFetcherManager MaxLag
```

| 根因 | 判据 | 处置 |
| :--- | :--- | :--- |
| Broker 进程挂了 | 端口不通、日志有 OOM/关机 | 拉起；确认 `log.dirs` 完好，等 ISR 自动追平 |
| 磁盘慢/满 | iowait 高、磁盘 >85% | 缩保留期或扩容（见场景六），**不要先调 `replica.lag.time.max.ms` 掩盖** |
| 网络分区 | 单 broker 间歇不可达 | 修网络；抖动期间避免触发 unclean 选举 |
| 同步线程饱和 | `RequestHandlerAvgIdlePercent` 长期 <0.2 | 调 `num.replica.fetchers` / `num.io.threads`（见⑥）并核实资源 |

> ⚠️ **禁止用"放宽 `min.insync.replicas` 到 1"来救写入**，除非有书面审批与限时恢复：这会让 `acks=all` 退化为 `acks=1`，此时若再发生 unclean 选举就是真实数据丢失。这是"可用性换持久性"的显式取舍。

---

## 4. ✋ 场景二：`NotEnoughReplicas` 写入被拒

```text
现象：生产者回调抛 NotEnoughReplicas / NotEnoughReplicasAfterAppend
含义：acks=all 时当前 ISR 数量 < min.insync.replicas（官方定义，见②）
```

**处置顺序**：

1. 确认是「哪个 topic 的哪些分区」缺副本，而非全局故障。
2. 恢复掉队 broker（优先），等待 ISR 自动回补（`IsrExpandsPerSec` 应出现）。
3. 若 broker 短期无法恢复且业务必须写入：**由业务与架构共同批准**后临时下调 `min.insync.replicas`，记录变更单与恢复时限。
4. 恢复后立即改回，并对期间写入的数据做**对账复核**（场景七）。

> 📌 常见于 3 副本集群挂了 2 台、或新 topic 忘了配 `min.insync.replicas=2` 却用了默认 1 之外的组合。生产端必须注册 `send()` 回调捕获该异常（②），否则只会看到"消息莫名变少"。

---

## 5. 🧠 场景三：Controller / 无主分区（KRaft）

```bash
bin/kafka-metadata-quorum.sh --bootstrap-server "$BOOTSTRAP" describe --status
bin/kafka-features.sh --bootstrap-server "$BOOTSTRAP" describe
bin/kafka-topics.sh --bootstrap-server "$BOOTSTRAP" --describe --unavailable-partitions
```

| 现象 | 判据 | 处置 |
| :--- | :--- | :--- |
| 集群无法创建 topic、元数据变更失败 | quorum 无 Leader / 在线 voter < 多数派 | 恢复 controller 节点；3 节点必须至少 2 在线 |
| `ActiveControllerCount` 全集群 ≠ 1 | ④ 的 JMX 指标求和 | =0 检查 quorum；>1 检查是否有孤立节点/网络分区 |
| broker 元数据长期滞后 | `last-applied-record-lag-ms` 持续增长 | 检查 broker 与 controller 间网络、磁盘与 GC |

> ⚠️ KRaft 与 ZK 时代完全不同：**没有 ZooKeeper 可以绕过去直改元数据**。controller quorum 失去多数派时，正确动作是恢复节点，而不是找"直接写 ZK 的应急脚本"（这类脚本在 4.x 已不存在）。

---

## 6. 📈 场景四：Consumer Lag 持续上涨

```bash
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" --describe --group <组名>
bin/kafka-consumer-groups.sh --bootstrap-server "$BOOTSTRAP" --describe --group <组名> --members --verbose
```

**四问定位法**：

| 问题 | 判据 | 处置 |
| :--- | :--- | :--- |
| ① 生产端突然放量？ | `MessagesInPerSec` 突增 | 下游扩容或限流，确认是活动还是异常刷量 |
| ② 消费实例少了？ | `--members` 数量 vs 分区数 | 补齐实例；实例数 > 分区数的部分空闲无效 |
| ③ 单条处理变慢？ | 下游 RT / GC / 慢 SQL | 优化下游，或调 `max.poll.records` 降低单批压力 |
| ④ 一直在重平衡？ | 组成员频繁变化、Lag 呈"涨-停-涨" | 见场景五 |

> 📌 扩容前先算：**组内有效并行度 ≤ 分区数**。分区只有 6 个，起 20 个消费者不会更快。短期可临时增加分区，但会改变 key 映射（②③），顺序敏感业务禁止这样做。

---

## 7. 🔄 场景五：频繁重平衡（Rebalance 风暴）

| 触发条件 | 官方机制 |
| :--- | :--- |
| 两次 `poll()` 间隔超过 `max.poll.interval.ms` | 消费者被踢出组，触发重平衡 |
| `session.timeout.ms` 内无心跳 | 被判死；心跳间隔建议 ≤ 其 1/3 |
| 组成员数变化（发布/扩缩容/崩溃） | eager 协议下全组"停世界"重分配 |
| 订阅 topic 的分区数变化 | 加分区也会触发 |

**处置**：

1. 用 `CooperativeStickyAssignor`（②）替代 eager 协议，减少全量重分配。
2. 4.x 可评估 **KIP-848 新协议**（客户端 `group.protocol=consumer`），由服务端驱动重平衡；滚动升级前核对版本兼容性。
3. 保证 `处理一批数据耗时 < max.poll.interval.ms`；耗时不可控时把处理丢到独立线程池并**暂停分区**（`pause()` / `resume()`）而非超时。
4. 使用静态成员 `group.instance.id` 减少滚动发布引发的抖动（⚠️ 4.x 新协议下语义有变，按版本核对）。

---

## 8. 💽 场景六：磁盘写满（四级处置）

```text
L0 预警：磁盘 >80% 或预测 <7 天写满 → 扩容 / 清理 → 无业务影响
L1 紧张：>90% → 临时下调 retention.ms（动态配置，分钟级生效）
L2 接近满：>95% → 停非核心 topic 写入 + 加速消费 + 扩盘
L3 已写满：broker 下线/只读 → 切勿盲目重启；先释放空间再逐台恢复
```

```bash
# 临时缩短保留期（变更单必填，事后恢复）
bin/kafka-configs.sh --bootstrap-server "$BOOTSTRAP" \
  --alter --entity-type topics --entity-name <topic> --add-config retention.ms=86400000

# 确认 LogStartOffset 推进、磁盘回落
bin/kafka-get-offsets.sh --bootstrap-server "$BOOTSTRAP" --topic <topic> --time -2
```

> ⚠️ **删段文件是禁区**：直接 `rm` 日志目录下的 `.log` / `.index` 会破坏副本一致性。只能通过 `retention.ms` / `retention.bytes` 或 `kafka-delete-records.sh` 走正规路径。另外缩保留期会**永久删除历史数据**，必须先确认下游不再需要。

---

## 9. 🔍 场景七：消息"丢失 / 重复"对账三问

```text
Q1 发出了吗？→ 生产端回调是否收到异常？是否存在 acks=all 但 minISR=1 的窗口？
Q2 落盘了吗？→ kafka-dump-log.sh --files <段文件> --print-data-log 查具体 offset
Q3 到对端吗？→ kafka-consumer-groups.sh --describe 看 COMMITTED-OFFSET 与 LOG-END-OFFSET
```

| 结论 | 常见真相 |
| :--- | :--- |
| 声称丢失，其实没发出 | `send()` 未检查回调 / `acks` 配置错误 |
| 声称丢失，其实被跳过 | `auto.offset.reset=latest` 的新组、位点被重置、保留期过短被清掉 |
| 声称重复，其实是 at-least-once | 重平衡或提交失败导致重放，业务未做幂等（②） |
| 真的丢了 | unclean 选举 + `min.insync.replicas=1` 的组合 |

> 📌 排查前先冻结变更、导出 `describe` 与 JMX 快照；**对账结论要落到"哪条 key、哪个 offset、哪个时间窗"**，不接受"好像少了一批"这种输入。

---

## 10. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   发现方式：□告警 □业务报障
现象（含影响范围）：____________________________________________
保护现场：□JMX 快照 □describe 输出 □server.log 片段 □controller 状态
分层定位结论：L1__ L2__ L3__ L4__ 对应证据：________________
根因：________________________________________________________
处置动作（按时间序）：1.____ 2.____ 3.____
临时放宽项（如有）：配置____ 原值____ 临时值____ 批准人____ 恢复时间____
验证：□UnderReplicated=0 □Lag 回落 □生产/消费对账通过 □业务确认
复盘：改进项____ 负责人____ 截止____ 
```

---

## 11. 🕳️ 常见坑速查

1. **一上来就调 `replica.lag.time.max.ms` / 放宽 `min.insync.replicas`**：掩盖副本掉队，把可用性问题换成数据丢失风险。
2. **磁盘满了先重启 broker**：重启会因空间不足再次失败，还可能触发更多 leader 迁移；先释放空间。
3. **手动删 `.log` 段文件**：破坏副本一致性，恢复代价远高于改保留策略。
4. **Lag 涨就无脑加消费者**：超过分区数后无效，且不解决下游慢。
5. **KRaft 故障还在找 ZK 应急脚本**：4.x 已无 ZooKeeper，正解是恢复 controller 多数派。
6. **处置不留 `describe` 快照**：ISR 恢复后无法复盘"当时到底哪个副本掉了"。
7. **临时配置改完忘了改回**：`min.insync.replicas=1` 长期悬挂是最隐蔽的可靠性债。
