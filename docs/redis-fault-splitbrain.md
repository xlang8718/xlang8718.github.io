# Redis 故障专项：Sentinel 脑裂与主从切换数据丢失

> **本文是「Redis 典型故障专项」第 3 篇**，也是 [⑤ 故障处理手册](/redis-troubleshooting) 场景五「复制中断 / 切换数据丢失」的高可用层深挖。⑤ 讲「怎么确认复制链路」，本文讲一类更难堪的故障：**高可用组件本身工作正常，却在切换过程中把业务写入弄丢了**，以及为什么「一小时切 4 次」比「不切换」伤害更大。
>
> 官方依据：Redis 官方 `redis.conf`（7.2 分支）`REPLICATION` 段 `min-replicas-to-write` / `min-replicas-max-lag` 原文与默认值，redis.io *Redis Sentinel* / *Replication* / `WAIT` 命令文档。文中事故形态取自公开技术复盘中反复出现的典型案例（网络抖动导致频繁漂移、分区期间双主写入回归后被清空），**参数语义以官方手册为准**。
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection) · 本系列 [第 1 篇：fork/COW 与 OOM](/redis-fault-fork-cow) · [第 2 篇：大 Key 阻塞](/redis-fault-bigkey-block)

---

## 1. 🎬 两个真实感很强的现场

### 现场 A：网络抖动，主库一小时漂移 4 次

```text
架构：1 主 3 从 + 3 Sentinel，日常 QPS 约 50 万
配置：sentinel down-after-milliseconds mymaster 5000   # 5 秒无响应判下线
事件：机房网络抖动 5~10 秒、丢包 30%，恰好超过 5 秒阈值
      → Sentinel 判主库下线 → 故障转移 → 抖动恢复后又切回来
      → 1 小时内 4 次切换，每次业务报错率冲到 5%
      → 日志里全是 READONLY You can't write against a read only replica
        （客户端还连着已被降级为从库的旧主，写入被拒）
止血：down-after-milliseconds 调回默认 30000、放大 failover-timeout
根治：Sentinel 跨机房部署 + 客户端订阅 +switch-master + 写请求指数退避重试
```

### 现场 B：分区 60 秒，12 万条写入凭空蒸发

```text
T+0     网络分区：旧主 M 与客户端在 A 区；从库 + 多数 Sentinel 在 B 区
T+30s   B 区 Sentinel 判定 M 客观下线，提升 S1 为新主，B 区业务正常写入
T+0~60s A 区客户端不知拓扑已变，继续向旧主 M 写入成功（QPS 2000 → 约 12 万条）
        → 系统存在两个"主"，数据分叉（脑裂）
T+60s   分区恢复，Sentinel 把旧主 M 降级为从库并指向新主
        → M 执行全量同步，分区期间收到的 12 万条写入被全部覆盖、蒸发
```

> ⚠️ **先停写入保现场**：一旦怀疑切换导致数据丢失，先停止向旧主写入、导出主/从 `INFO replication`、`SENTINEL MASTER`、客户端拓扑缓存与切换时间线，并**备份当前 RDB/AOF 目录**。不要一边重启一边覆盖现场（[⑤ 场景五](/redis-troubleshooting)）。

---

## 2. 🔬 机理：异步复制的丢失窗口与脑裂五阶段

### 2.1 官方语义：Redis 不承诺「已确认写入零丢失」

主从复制分两步：主节点执行命令并回复客户端，**随后**才把命令异步传播给从节点。任何一次「主故障 → 从提升」，提升上来的从节点只拥有它已收到的数据。这不是实现缺陷，是协议取舍——引入同步复制会摧毁 Redis 的性能优势。

丢失窗口可以量化：

```text
丢失量 ≈ 峰值写入速率 × 传播延迟
offset 差值 = 尚未传播的数据量（字节）
```

```bash
# 主从各执行一次，对比偏移（示例地址为 RFC5737 / 私有文档地址）
redis-cli -h 192.0.2.11 -p 6379 INFO replication | grep -E 'role|master_repl_offset|slave0'
redis-cli -h 192.0.2.12 -p 6379 INFO replication | grep -E 'role|master_repl_offset|master_link_status'
```

> 📌 平时的 offset 差值很小，**不代表 RPO 小**：故障时刻若恰好在一次批量写入后立刻宕机，这部分数据会整体丢失。估算 RPO 要看「峰值写入速率 × 传播延迟」，不是采样瞬间的差值。

### 2.2 脑裂五阶段（知道在哪下刀）

```text
① 分区形成：旧主与从库断连，但旧主与部分客户端连接完好
② 判定下线：B 区多数 Sentinel 在 down-after 后判 SDOWN→ODOWN
③ 新主诞生：B 区提升一个从库，开始接收 B 区写入
④ 双写并行：A 区客户端仍连旧主并写入成功 → 数据分叉【唯一可介入的窗口】
⑤ 回归清空：分区恢复，旧主被降级做全量同步，第 ④ 阶段写入被覆盖
```

要在第 ④ 阶段之前介入，唯一可行的手段是**让旧主自己停止写入**——它无法知道 B 区已选出新主，只能通过「有没有健康从库」这个侧面信号判断自己是否还在正常复制链上。这就是写保护参数的切入点。

### 2.3 Sentinel 判定链（避免把"敏感"当"高可用"）

| 概念 | 含义 | 3 个 Sentinel 时的值 |
| :--- | :--- | :--- |
| SDOWN | 单个 Sentinel 连续 `down-after-milliseconds` 收不到心跳，主观下线 | 默认 30000ms |
| ODOWN | 达到 `quorum` 个 Sentinel 同意，客观下线 | quorum 一般设 2 |
| majority | Raft 选 leader 的阈值 `floor(N/2)+1` | 2 |
| `failover-timeout` | 两次切换之间的最小间隔，防反复漂移 | 默认 180000ms |

> ⚠️ **quorum 与 majority 不是一回事**：quorum 是 ODOWN 阈值，majority 是选 leader 阈值。`quorum=1` 太敏感（单个 Sentinel 误判就切）；`quorum > majority` 则永远无法 ODOWN。正确做法是 `quorum = majority = floor(N/2)+1`。Sentinel 数量必须为奇数（3/5/7）且与 Redis 分离、跨机房部署。

新主选举按四轮筛选：过滤不健康从库 → `replica-priority`（旧名 `slave-priority`，默认 100，越小越优先，0 永不晋升）→ `master_repl_offset` 最大者 → runid 字典序最小。**若数据最全的从库恰好 SDOWN，哨兵会选数据较少的从库**——旧主上多出的那部分数据就丢了，这是异步复制的固有限制。

### 2.4 写保护的真实能力边界（官方原文）

Redis 官方 `redis.conf`（7.2）`REPLICATION` 段：

```ini
# It is possible for a master to stop accepting writes if there are less than
# N replicas connected, having a lag less or equal than M seconds.
# ... This option does not GUARANTEE that N replicas will accept the write, but
# will limit the window of exposure for lost writes ...
# Setting one or the other to 0 disables the feature.
# By default min-replicas-to-write is set to 0 (feature disabled) and
# min-replicas-max-lag is set to 10.

min-replicas-to-write 0
min-replicas-max-lag 10
```

三个必须讲清的点（常被博客写错）：

1. **默认 `min-replicas-to-write 0`，功能禁用**；`min-replicas-max-lag` 默认 10，但任一为 0 即整体禁用。
2. **官方明确 "does not GUARANTEE"**：它只**缩小丢失暴露窗口**，不是强一致方案。
3. **代价是可用性**：分区时少数派主库拒绝写入，客户端收到 `NOREPLICAS Not enough good replicas to write`；反过来，若唯一从库延迟超阈值，主库也会全员拒写——「数据没丢，业务却全停」。这是 **AP 系统的取舍**，要强一致请用 CP 系统（etcd / ZooKeeper），不是 Redis。

```ini
# 常见生产写法（需按副本数与业务容忍度评估）
min-replicas-to-write 1
min-replicas-max-lag 10
```

> ⚠️ `WAIT` 常被误当成强一致方案。官方语义是**等待 N 个副本确认收到（到达）**，不保证副本已执行、也不保证故障转移后数据仍在；`WAIT` 超时只返回实际确认数，业务需自行判断如何补偿。

---

## 3. 🔎 取证：把切换时间线拼出来

```bash
# ① 当前拓扑与角色
redis-cli -h 192.0.2.11 -p 6379 INFO replication
redis-cli -h 192.0.2.12 -p 6379 INFO replication
redis-cli -p 26379 SENTINEL MASTER mymaster
redis-cli -p 26379 SENTINEL get-master-addr-by-name mymaster
redis-cli -p 26379 SENTINEL SLAVES mymaster

# ② 配置核对（默认值别靠记忆）
redis-cli CONFIG GET min-replicas-to-write
redis-cli CONFIG GET min-replicas-max-lag
redis-cli CONFIG GET replica-priority
redis-cli -p 26379 SENTINEL master mymaster | grep -E 'down-after|failover-timeout|quorum|num-slaves'

# ③ 切换痕迹：日志与客户端报错
#    grep 关键字：+switch-master、+sdown、+odown、+failover-end、READONLY、NOREPLICAS
# ④ 时间线对齐：网络告警、客户端拓扑刷新、业务报错起止时间
# ⑤ 数据面：备份 RDB/AOF 目录后，比对分区前后 key 数量与关键业务计数
```

### 判读表

| 现象 | 结论 |
| :--- | :--- |
| `READONLY You can't write against a read only replica` | 客户端仍连旧主（已被降级），拓扑未刷新 |
| `NOREPLICAS Not enough good replicas to write` | 写保护生效，少数派或健康从库不足 |
| `master_link_status:down` / `sync_full` 增长 | 复制断连 → 全量同步，注意 [第 1 篇](/redis-fault-fork-cow) 的 fork 风险 |
| 旧主 `role:slave` 且 `master_repl_offset` 回退 | 已降级并做过全量同步，分区写入大概率已被覆盖 |
| 多次 `+switch-master` 且间隔接近 `down-after` | 阈值过短导致反复漂移（现场 A） |
| 新主 `gtid`/offset 小于旧主故障前 | 异步复制丢失窗口实锤 |

---

## 4. 🚑 处置顺序

```text
1. 停写入 / 摘除旧主的客户端流量，防止继续往「将被清空的节点」写
2. 保现场：INFO replication、SENTINEL 状态、日志、客户端拓扑缓存、RDB/AOF 备份
3. 确认唯一新主（以 Sentinel 与多数派为准，不要凭客户端缓存判断）
4. 量化丢失范围：分区时长 × 写入速率、关键业务计数比对、订单/状态类数据对账
5. 业务补偿：能重放的重放（幂等），不能重放的走业务对账/人工修复流程，并告知业务方
6. 旧主回归：确认它已作为从库正常追平，不要手动抢主、不要再次触发无谓切换
7. 修配置：down-after / failover-timeout / quorum / 跨机房部署 / 客户端订阅 +switch-master
8. 验证：单一主、复制追平、无 READONLY/NOREPLICAS 报错、业务恢复、数据对账通过
9. 复盘：把「切换 ≠ 零丢失」写进业务侧的存储选型约定
```

```bash
# 修配置示例（示意，需变更单；Sentinel 配置改的是 sentinel.conf）
# sentinel.conf
#   sentinel down-after-milliseconds mymaster 30000     # 回到默认 30s，生产建议 5~10s 需评估
#   sentinel failover-timeout mymaster 180000
#   sentinel monitor mymaster 192.0.2.11 6379 2         # quorum=2（3 个 Sentinel 时 = majority）

# redis.conf（主从两侧）
#   min-replicas-to-write 1
#   min-replicas-max-lag 10
```

> ⚠️ **不要做的事**：
> - **不要手动把旧主 `REPLICAOF NO ONE` 抢回来**：会制造第二个主，二次分叉。
> - **不要用 `SLAVEOF`/`REPLICAOF` 手工改拓扑绕过 Sentinel**：Sentinel 会再改回去，且期间可能产生双写。
> - **不要把 `down-after-milliseconds` 设到 1~3 秒**：偶发抖动就会触发切换，现场 A 就是这个坑；生产建议 5~10 秒并配合跨机房部署，别为了"快"牺牲稳定性。
> - **不要只对客户端重试，不限流**：切换窗口的写失败叠加重试风暴会放大故障。

---

## 5. 🛡️ 预防：把「切换语义」变成可验证的工程约定

| 层面 | 措施 |
| :--- | :--- |
| **部署** | Sentinel 奇数个（3/5/7）、与 Redis 分离、跨机房/跨可用区；避免单机房分区让 quorum 失效 |
| **阈值** | `down-after-milliseconds` 5~10 秒（默认 30 秒，需按网络质量评估）、`failover-timeout` 放大防反复漂移、`quorum = majority` |
| **写保护** | `min-replicas-to-write` + `min-replicas-max-lag`，**并明确它牺牲可用性**；纯缓存实例可不启，队列/去重/状态类数据必须评估 |
| **客户端** | Sentinel-aware 客户端订阅 `+switch-master` 更新拓扑，不写死主库 IP；写请求加指数退避重试与熔断 |
| **业务选型** | ⚠️ **把 Redis 当"允许少量丢失"的 AP 存储用**：队列、余额、去重状态要么接受丢失窗口，要么换真正支持持久确认的存储（[② 业务对接规范](/redis-business)） |
| **演练** | 定期在预发做分区/切换演练，实测 RPO 与业务报错率，不要等真故障才第一次验证 |
| **监控** | 切换次数、`+switch-master` 事件、`READONLY`/`NOREPLICAS` 报错率、offset 差值、`master_link_status`、Sentinel 数量与可达性 |

```text
Cluster 架构下机制相同：故障主节点的从节点经多数派投票晋升，
被隔离的旧主同样继续收写、同样在回归时被清空（cluster-node-timeout 对应超时）。
不要把「用了 Cluster」误当成「脑裂免疫」。
```

> 📌 与 [第 1 篇](/redis-fault-fork-cow) 的联动：切换后所有从库同时向新主发起全量同步 → 新主反复 `fork` + 出口带宽打满 → 可能引发 COW 内存暴涨与「选主 → 全量同步 → OOM → 再选主」死亡螺旋。配 `repl-backlog-size`、`client-output-buffer-limit replica` 与容量水位时要一起考虑。

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 目的 | **主动制造分区并实测 RPO**，验证客户端拓扑刷新与补偿流程 | 只做防御与例行演练 |
| 演练方法 | 用防火墙规则临时隔离旧主（示例地址段），观察双写 → 回归清空全过程 | 禁止在生产制造分区 |
| 阈值 | 可试 1~3 秒观察误切换，理解 SDOWN/ODOWN | 5~10 秒起步，变更单批准 |
| 写保护 | 可反复开关，观察 `NOREPLICAS` 与可用性损失 | 按数据分级决定，写入前与业务确认语义 |
| 数据 | 用可丢弃的测试数据 | 涉及真实数据必须走对账与补偿流程 |

```bash
# dev 演练骨架（隔离环境，示例命令，不要照搬到生产）
# ① 记录分区前计数
redis-cli -h 192.0.2.11 DBSIZE
# ② 用防火墙/网络命名空间隔离旧主（按环境自行实现），持续写入 60 秒
# ③ 观察 Sentinel 日志的 +sdown / +odown / +switch-master
# ④ 恢复网络，观察旧主 role 变为 slave、DBSIZE 与分区前对比
redis-cli -h 192.0.2.11 INFO replication
redis-cli -h 192.0.2.11 DBSIZE
```

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □切换演练
现象：□READONLY 报错 □NOREPLICAS 报错 □切换次数____次/小时 □疑似数据丢失 □复制断连
现场留证：□主/从 INFO replication □SENTINEL MASTER/SLAVES □Sentinel 日志(+switch-master)
          □客户端拓扑缓存 □网络告警时间线 □RDB/AOF 备份 □业务报错截图
配置核对：down-after=____ failover-timeout=____ quorum=____ Sentinel 数=____
          min-replicas-to-write=____ min-replicas-max-lag=____ 客户端是否订阅 +switch-master □是 □否
时间线：分区起____ 止____ 切换完成____ 旧主回归____  分区时长____s  估算写入速率____/s
丢失范围：估算命令数____ 涉及业务对象____ 可重放 □是 □否  已告知业务 □是 □否
处置：1.停写入/摘流量____ 2.保现场____ 3.确认唯一新主____ 4.数据对账____ 5.业务补偿____
      6.修阈值/拓扑/客户端____ 7.旧主追平验证____
高危动作：□暂停自动故障转移 □手工改拓扑 □修改 Sentinel 配置 □业务补偿写回   批准人：______
验证：□单一主 □复制追平 □READONLY/NOREPLICAS 消失 □业务恢复 □数据对账通过
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **把异步复制的切换丢数据当 Bug**：这是协议语义，先与业务明确 RPO 再谈方案。
2. **`down-after-milliseconds` 设 1~3 秒**：网络抖动就误切换，现场 A 的「一小时 4 次」。
3. **quorum 与 majority 混为一谈**：`quorum=1` 太敏感、`quorum>majority` 永远切不了。
4. **以为 `min-replicas-to-write` 保证零丢失**：官方明确 "does not GUARANTEE"，只缩小窗口，且以可用性为代价。
5. **把 `WAIT` 当强一致**：只保证到达、不保证执行，也不保证切换后仍在。
6. **客户端写死主库 IP 不订阅 `+switch-master`**：切换后继续连旧主，满屏 `READONLY`。
7. **手动把旧主抢回主角色**：制造第二个主，二次分叉。
8. **Sentinel 与 Redis 同机/同机房部署**：单机房分区直接让高可用判定失效。
9. **只看 `master_link_status:up` 就宣布恢复**：还要确认单一主、offset 追平、数据对账通过。
10. **忽略切换后的全量同步风暴**：多个从库同时同步会触发反复 fork（[第 1 篇](/redis-fault-fork-cow)）。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| `min-replicas-to-write 0` / `min-replicas-max-lag 10` 默认；任一为 0 禁用；「does not GUARANTEE」，只限制丢失暴露窗口 | `redis.conf` 7.2 `REPLICATION` 段 |
| 异步复制语义、主从提升的数据丢失、全量同步时旧数据被覆盖 | redis.io *Replication* |
| Sentinel SDOWN/ODOWN/quorum/majority/Raft epoch/选主规则、`down-after-milliseconds`、`failover-timeout`、`+switch-master` 事件 | redis.io *Redis Sentinel* |
| `WAIT` 等待副本确认（到达），超时返回实际确认数 | `WAIT` 命令文档 |
| `replica-priority`（旧名 `slave-priority`，默认 100，0 永不晋升）、`REPLICAOF NO ONE`（旧名 `SLAVEOF`） | 配置与命令文档 |
| `repl-backlog-size 1mb` 默认、`client-output-buffer-limit replica 256mb 64mb 60` 默认 | `redis.conf`（详见[第 1 篇](/redis-fault-fork-cow)） |

> 📌 **版本差异**：Redis 5.0 起 `SLAVE`→`REPLICA` 术语改名（`SLAVEOF`→`REPLICAOF`、`slave-priority`→`replica-priority`），旧名称多仍作兼容别名；`down-after-milliseconds` 默认 30000、`failover-timeout` 默认 180000 以实际版本 `sentinel.conf` 为准。**切换相关命令与阈值务必按部署版本查对应手册**。示例 IP `192.0.2.11/12` 为 RFC5737 文档保留地址，不含任何真实主机信息。
