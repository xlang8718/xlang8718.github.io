# ⑥ Kafka 性能调优指南

> **本文是「Kafka」运维系列的第 ⑥ 篇**，讲吞吐、延迟与资源之间的取舍。**Kafka 的性能主要来自顺序 I/O + OS page cache + 批量，绝大多数"调优"其实是别把默认值用错**。所有调整都遵循「先压测拿到基线 → 单变量改动 → 复测对比 → 固化到配置管理」闭环。依据 Apache Kafka 官方 Producer/Broker Configs 与运维文档。
>
> 参考：[Kafka 官方文档 - 配置](https://kafka.apache.org/documentation/#configuration) · [Kafka Monitoring](https://kafka.apache.org/documentation/#monitoring)
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [② 业务对接规范](/kafka-business) · [④ 监控告警建设](/kafka-alerting) · [⑤ 故障处理手册](/kafka-troubleshooting) · [⑦ 巡检工作清单](/kafka-inspection)

---

## 1. 🧭 调优方法论

```text
建立基线（perf-test + 真实流量回放）
  → 定位瓶颈层（网络 / CPU / 磁盘 / 线程 / 客户端批量）
  → 单变量调整 → 复测 → 对比（吞吐、P99 延迟、CPU、磁盘）
  → 固化到声明式配置 → 纳入巡检基线（⑦）与告警阈值（④）
```

| 目标 | 优先调什么 | 不该先动什么 |
| :--- | :--- | :--- |
| 提吞吐 | `linger.ms` / `batch.size` / 压缩 / 分区数 | JVM heap、强制刷盘 |
| 降延迟 | `linger.ms` 调小、`fetch.min.bytes`、副本同步 | 盲目加分区 |
| 降 CPU | 换 `lz4`/`zstd`、减少序列化开销 | 关压缩（网络会先爆） |
| 降磁盘 | 压缩、保留期、段大小、容量规划 | `log.flush.*` 强制刷盘 |

> ⚠️ **不要同时改三个参数**。Kafka 各层存在耦合（批量 ↑ → 延迟 ↑ → `delivery.timeout.ms` 需要同步复核），多变量一起改后无法归因。

---

## 2. 📤 生产者侧：吞吐主旋钮

```ini
# 高吞吐基线（低延迟场景把 linger.ms 调到 0~2）
linger.ms=5
batch.size=65536
buffer.memory=67108864
compression.type=lz4
acks=all
enable.idempotence=true
max.in.flight.requests.per.connection=5
delivery.timeout.ms=120000
```

| 参数 | 作用 | 调大影响 | 常见坑 |
| :--- | :--- | :--- | :--- |
| `linger.ms` | 批次凑满前的等待 | 吞吐 ↑、延迟 ↑ | 不是"越大越好"，超过 `request.timeout` 预算会超时 |
| `batch.size` | 单分区单批次字节上限 | 批量 ↑、内存 ↑ | 按**每分区**计，分区多时 `buffer.memory` 要同步放大 |
| `compression.type` | 批次压缩 | 网络/磁盘 ↓、CPU ↑ | `compression.type=producer` 让 Broker 不二次压缩 |
| `buffer.memory` | 生产者缓冲池 | 抗抖动 ↑ | 打满后 `send()` 阻塞，`bufferpool-wait-time` 指标可观测 |
| `max.in.flight...` | 未确认请求数 | 吞吐 ↑ | >5 且未开幂等会**乱序**；3.0+ 幂等默认开启 |

### 压缩算法选择

| 算法 | 压缩比 | CPU | 适用 |
| :--- | :--- | :--- | :--- |
| `none` | — | 最低 | 内网极高吞吐、CPU 已成瓶颈 |
| `lz4` | 中 | 低 | ✅ 通用首选 |
| `zstd` | 高 | 中 | 跨机房/存储成本敏感（版本支持需核对） |
| `gzip` | 高 | 高 | 一般不推荐用于在线链路 |
| `snappy` | 中 | 低 | 老版本兼容 |

> 📌 压缩发生在**生产者端按批次**进行，Broker 只做校验与存储（开启事务/格式转换时除外）。压缩收益取决于数据可压缩性，务必用自己的样本测，别照搬压缩比数字。

---

## 3. 📥 消费者侧

```ini
fetch.min.bytes=65536
fetch.max.wait.ms=500
max.poll.records=200
max.partition.fetch.bytes=1048576
partition.assignment.strategy=org.apache.kafka.clients.consumer.CooperativeStickyAssignor
```

| 参数 | 作用 | 调优方向 |
| :--- | :--- | :--- |
| `fetch.min.bytes` / `fetch.max.wait.ms` | 服务端凑够数据再返回 | 高吞吐调大；低延迟调小 |
| `max.poll.records` | 单次 poll 返回上限 | 必须保证 `单批处理耗时 < max.poll.interval.ms`（⑤） |
| `max.partition.fetch.bytes` | 每分区拉取上限 | 大消息场景需同步调 `max.message.bytes` |
| 消费者实例数 | 组内并行度 | **上限 = 分区数**，超出部分空转 |

---

## 4. ⚙️ Broker 侧：线程、段与缓存

```ini
# 线程与 I/O（按 CPU 核数调整，勿照抄）
num.network.threads=8
num.io.threads=16
num.replica.fetchers=4
log.segment.bytes=1073741824
log.retention.hours=168
# 保留 OS page cache：JVM heap 不要过大
# KAFKA_HEAP_OPTS="-Xmx6G -Xms6G"
```

| 项 | 说明 |
| :--- | :--- |
| `num.io.threads` | 处理磁盘读写；磁盘多、分区多时增加，观察 `RequestHandlerAvgIdlePercent`（④） |
| `num.network.threads` | 处理网络请求；高并发客户端时增加 |
| `num.replica.fetchers` | 副本同步线程；ISR 频繁收缩时可评估（先排除磁盘/网络问题，见⑤） |
| `log.segment.bytes` | 段越大、文件数越少、检索越慢；默认 1GB 通用 |
| **JVM heap** | **6~8 GB 通常足够**。Kafka 的数据缓存靠 OS page cache，heap 过大会挤占它并拉长 GC |

### 操作系统层（生产必查）

```bash
# 内核与文件系统（示例，变更前按实际环境核对）
cat /proc/sys/vm/swappiness          # 建议 1（避免 page cache 被换出）
cat /proc/sys/vm/dirty_ratio
mount | grep kafka                   # 数据盘建议 xfs，独立挂载，noatime
ulimit -n                            # 文件句柄，生产 ≥ 100000
```

> ⚠️ **swap 是 Kafka 的隐形杀手**：一旦 page cache 被换出，读写延迟会阶跃式上升。生产应关闭 swap 或把 `vm.swappiness` 设为 1，并保证内存留给 OS。

### 不要乱调 `log.flush.*`

| 误区 | 官方语义 |
| :--- | :--- |
| "设 `log.flush.interval.messages=1` 保证不丢数据" | ❌ 每次都刷盘会让吞吐暴跌；**Kafka 的持久性由副本复制（`acks=all` + ISR）保证，而非 fsync 频率** |
| "把 `log.flush.interval.ms` 调小更安全" | ❌ 同上，只增加磁盘压力。真正需要的是 RF=3 + `min.insync.replicas=2`（①②） |

---

## 5. 🔀 分区与并行度

```text
目标吞吐   ÷  实测单分区吞吐  =  最小分区数（向上取整，留 30% 余量）
消费者组内实例数  ≤  分区数
```

| 决策 | 建议 |
| :--- | :--- |
| 分区过少 | 吞吐卡住、加消费者无效 |
| 分区过多 | 元数据膨胀、选举变慢、打开文件数增加、端到端延迟上升 |
| 增加分区 | ⚠️ **不可减少**，且改变 `key → partition` 映射，顺序敏感业务必须双写迁移（②③） |

> 📌 新业务宁可上线前用 `kafka-producer-perf-test.sh` 测一遍单分区能力，也不要"先给 200 个分区"。

---

## 6. 🧪 压测闭环

```bash
# 生产者基线
bin/kafka-producer-perf-test.sh \
  --topic perf-test --num-records 5000000 --record-size 1024 \
  --throughput -1 \
  --producer-props bootstrap.servers=broker-1.example.com:9092 \
                   acks=all compression.type=lz4 linger.ms=5 batch.size=65536

# 消费者基线
bin/kafka-consumer-perf-test.sh \
  --bootstrap-server broker-1.example.com:9092 \
  --topic perf-test --messages 5000000 --threads 4
```

> 📌 Kafka 4.2 起 `kafka-producer-perf-test.sh` 的 `--max-partition-memory-bytes` 已弃用、改用 `--batch-size`；控制台工具选项也有调整（③）。压测脚本要跟版本走。

| 记录项 | 调优前 | 调优后 | 结论 |
| :--- | :--- | :--- | :--- |
| 吞吐（MB/s / records/s） | | | |
| 生产 P99 延迟（ms） | | | |
| 消费端到端延迟（ms） | | | |
| Broker CPU / iowait | | | |
| 磁盘写速率 / 网络 | | | |

> ⚠️ 压测会真实写数据到 topic，**必须在独立 topic 并在低峰期做**，压完按保留策略清理，别把 GB 级测试数据留在生产集群。

---

## 7. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 副本与持久性 | RF=1 | RF=3 + `min.insync.replicas=2` + `acks=all` |
| `linger.ms` | 0（低延迟便于调试） | 5~20（吞吐优先） |
| JVM | 默认 | 固定 `-Xmx/-Xms` + G1 + GC 日志 |
| 压缩 | 可关 | 必开（`lz4`/`zstd`） |
| 参数变更 | 直接改 | 单变量 → 灰度 broker → 复测 → 配置管理平台固化 |

---

## 8. 🕳️ 常见坑速查

1. **用 `log.flush.*` 追求"不丢数据"**：吞吐崩掉且没提升可靠性，持久性靠复制不靠 fsync。
2. **JVM heap 给满内存**：page cache 被挤占、GC 停顿，读写反而更慢。
3. **同时调 `linger.ms`/`batch.size`/分区数**：归因失败，甚至引入乱序与超时。
4. **`batch.size` 放大但 `buffer.memory` 没跟上**：`bufferpool-wait-time` 飙升，`send()` 阻塞。
5. **生产者开了压缩、Broker 又设 `compression.type=gzip`**：二次压缩浪费 CPU。
6. **忽略 swap / 文件句柄 / 文件系统**：调了一圈参数，瓶颈其实在 OS 层。
7. **调优结果不固化**：重启后回退，下次又"莫名其妙变慢"。所有结论写入⑦的巡检基线。

---

## 9. 📋 调优记录模板（可填写）

```text
工单：PERF-________  集群/版本：____________  压测 topic：________
基线：吞吐____ MB/s  P99____ ms  CPU____%  iowait____%  网络____ Mbps
本轮唯一变量：参数________ 原值____ → 新值____
复测：吞吐____ MB/s  P99____ ms  CPU____%  iowait____%  网络____ Mbps
结论：□采纳 □回滚 □需二轮   副作用评估（延迟/内存/顺序性）：________
固化：□配置管理平台 □巡检基线(⑦) □告警阈值(④)   灰度范围：________
执行/复核：________ / ________   日期：______
```
