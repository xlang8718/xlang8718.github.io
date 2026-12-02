# ⑥ RocketMQ 性能调优指南

> **调优的目标不是"参数最大化"，而是在可靠性、吞吐、延迟之间找到业务需要的平衡点。** 本文提供参数配置基线、压测方法、调优案例库与容量规划思路。⚡
>
> 系列总览：[RocketMQ 运维体系](/rocketmq-overview)

---

## 1. ⚙️ 参数配置基线

### 关键 Broker 参数

| 参数 | 说明 | dev 建议 | prod 建议 |
| :--- | :--- | :--- | :--- |
| `brokerRole` | 角色 | ASYNC_MASTER | 按可靠性要求，金融级 SYNC_MASTER |
| `flushDiskType` | 刷盘方式 | ASYNC_FLUSH | 高可靠用 SYNC_FLUSH |
| `sendMessageThreadPoolNums` | 发送消息线程数 | 默认 | 按 CPU 核数调整，通常 16~32 |
| `pullMessageThreadPoolNums` | 拉取消息线程数 | 默认 | 按消费并发调整 |
| `defaultTopicQueueNums` | 默认队列数 | 4 | 8~16，按 TPS 规划 |
| `fileReservedTime` | 消息保留时长 | 24h | 48~72h，按业务与磁盘 |
| `deleteWhen` | 清理时间 | 04 | 04（低峰期） |
| `maxMessageSize` | 最大消息体 | 默认 4MB | 按需调大，但不建议过大 |

### JVM 参数基线

```bash
# 生产环境示例（8G 堆，G1 GC）
JAVA_OPT="${JAVA_OPT} -server -Xms8g -Xmx8g"
JAVA_OPT="${JAVA_OPT} -XX:+UseG1GC"
JAVA_OPT="${JAVA_OPT} -XX:G1HeapRegionSize=16m"
JAVA_OPT="${JAVA_OPT} -XX:MaxGCPauseMillis=100"
JAVA_OPT="${JAVA_OPT} -XX:+HeapDumpOnOutOfMemoryError"
```

> ⚠️ `-Xms` 与 `-Xmx` 设为相同值，避免堆动态伸缩带来的性能抖动；务必开启 OOM 时的 heap dump 便于排查。

### OS 内核参数

```bash
# 文件句柄数
ulimit -n 655350
# 关闭 swap（避免 GC 时内存换出导致 RT 飙升）
sysctl -w vm.swappiness=0
# 脏页回写策略
sysctl -w vm.dirty_ratio=10
sysctl -w vm.dirty_background_ratio=5
```

---

## 2. 🧪 压测方法

调优必须基于数据，先压测找到瓶颈：

### 压测步骤

1. **明确目标**：目标 TPS、RT 上限、消息大小
2. **准备环境**：独立于生产的压测集群，配置与生产一致
3. **打基准**：用官方 benchmark 或自研工具打基线
4. **单变量调整**：每次只改一个参数，观察效果
5. **记录结论**：填入压测报告模板

### 压测工具

```bash
# 官方压测脚本（在发行包 bin/ 目录）
sh bin/benchmarkProducer.sh    # 生产压测
sh bin/benchmarkConsumer.sh    # 消费压测
```

### 压测报告模板

```markdown
## 压测报告
- 环境配置：Broker 规格 / 磁盘类型 / JVM 参数
- 测试场景：消息大小 / 队列数 / 并发数
- 基准结果：TPS / 平均RT / P99 RT / 错误率
- 调优变量：改了什么参数
- 调优结果：TPS提升 __% / RT下降 __%
- 瓶颈分析：
- 结论与建议：
```

---

## 3. 📈 常见调优场景

### 3.1 发送 RT 高

- 检查刷盘方式：同步刷盘 RT 高，异步刷盘快
- 检查磁盘 IO：机械盘换 SSD，效果显著
- 检查线程池：发送线程不足会排队

### 3.2 消费堆积

- 增加 Topic 队列数（注意：会破坏顺序性）
- 增加消费者实例数（不超过队列数）
- 批量消费提升吞吐
- 优化消费逻辑（避免同步调用慢下游）

### 3.3 Full GC 频繁

- 增大堆内存或调整 G1 参数
- 检查是否有大对象、内存泄漏（分析 heap dump）
- 调整 `MaxDirectMemorySize`

---

## 4. 📚 调优案例库模板

```markdown
| 编号 | 问题 | 调优措施 | 效果 | 副作用 |
| :--- | :--- | :--- | :--- | :--- |
| TUNE-001 | 发送RT 50ms | 异步刷盘+SSD | RT降到5ms | 宕机可能丢少量消息 |
| TUNE-002 | 消费堆积 | 队列数8→16 | 堆积消除 | 顺序性无法保证 |
```

> 💡 每条案例都要记录**副作用**——调优本质是权衡，没有"免费的午餐"。

---

## 5. 🗂️ 容量规划

| 维度 | 规划要点 |
| :--- | :--- |
| 磁盘 | 按消息量 × 大小 × 副本 × 保留天数估算，预留 30% 余量 |
| 队列数 | 按峰值 TPS 与消费并发规划，一次到位避免频繁调整 |
| 内存 | Broker 堆内存按消息缓存与并发配置 |
| 扩容水位 | 磁盘>70% 或 TPS 持续接近瓶颈时触发扩容 |

> ⚠️ 扩容队列数会影响消息顺序，规划时一次性留足，避免后期被动调整。
