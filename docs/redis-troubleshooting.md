# ⑤ Redis 故障处理手册

> **本文是「Redis」运维系列的第 ⑤ 篇**，按「分层定位 → 高频场景 → 处置模板」组织。Redis 是**单线程命令执行**模型，一处阻塞会放大成全实例超时；加上主从默认异步复制，很多"数据丢了"其实是切换语义而非 Bug。依据 Redis 官方 Administration / Replication / Persistence / Latency 文档。
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🧭 分层排障路径

```text
① 还活着吗？ PING / 端口 / 进程 / 主机内存与 swap
② 内存层：used_memory、maxmemory、evicted_keys、mem_fragmentation_ratio
③ 延迟层：--latency-history、SLOWLOG GET、LATENCY DOCTOR、latest_fork_usec
④ 业务层：命中率、回源量、穿透/击穿/雪崩特征（对应②的三大问题）
⑤ 复制层：INFO replication、master_link_status、偏移差、全量同步次数
⑥ 持久化层：rdb_last_bgsave_status、aof_last_write_status、磁盘与权限
⑦ 集群层：CLUSTER INFO / NODES、槽覆盖、MOVED/ASK 与客户端拓扑
```

> ⚠️ **先止血还是先留证**：涉及疑似数据丢失（切换、误删、FLUSH）时，先停写入、导出 `INFO` 与 `SLOWLOG` 快照、备份当前 RDB/AOF 目录，再动手恢复；不要一边重启一边覆盖现场。

---

## 2. ⚡ 高频故障速查表

| 现象 | 首查命令 | 常见根因 |
| :--- | :--- | :--- |
| 写入报 `OOM command not allowed` | `INFO memory` / `CONFIG GET maxmemory-policy` | `noeviction` + 内存打满 |
| 缓存"莫名变少" | `INFO stats` 的 `evicted_keys` | 驱逐策略与实例用途不匹配（②） |
| 全实例 RT 尖刺 | `SLOWLOG GET` / `LATENCY DOCTOR` / `latest_fork_usec` | 大 key、O(N) 命令、BGSAVE fork、THP、swap |
| 客户端超时但慢日志干净 | `--latency` / 网络 / 连接池队列 | 网络 RTT、连接池耗尽、重试风暴 |
| 连接被拒 | `INFO clients` / `CONFIG GET maxclients` | 连接泄漏、`maxclients` 或文件句柄不足 |
| 从库数据落后/断连 | 主、从各 `INFO replication` | 网络抖动、`repl-backlog-size` 太小触发全量同步 |
| 主从切换后"少了一批数据" | 切换时间线 + 复制偏移 | **异步复制的正常代价**，见场景五 |
| BGSAVE 失败 | `INFO persistence` / 日志 | `overcommit_memory=0`、磁盘满、目录权限 |
| Cluster 部分写入报 MOVED/CLUSTERDOWN | `CLUSTER INFO` / `--cluster check` | 槽未全覆盖、节点 FAIL、客户端不支持重定向 |

---

## 3. 🐢 场景一：延迟尖刺（最高频）

```bash
redis-cli SLOWLOG GET 20
redis-cli LATENCY DOCTOR
redis-cli --latency-history -i 60
redis-cli INFO persistence | grep -E 'latest_fork_usec|aof_rewrite|rdb_bgsave'
redis-cli INFO commandstats | grep -E 'cmdstat_(keys|hgetall|smembers|lrange|del|sort)'
```

| 根因 | 判据 | 处置 |
| :--- | :--- | :--- |
| **O(N) 命令 / 大 key** | 慢日志出现 `KEYS`、`HGETALL`、`SMEMBERS`、`DEL` 大 key | 改 `SCAN` 族、`UNLINK`、拆分大 key（②⑥） |
| **fork（BGSAVE / AOF 重写）** | `latest_fork_usec` 与尖刺时间对齐 | 关闭 THP、`overcommit_memory=1`、错峰重写；必要时用副本做持久化 |
| **swap** | 主机 swap 使用 >0、iowait 高 | 降低 swappiness、保证内存充足，swap 对 Redis 是灾难 |
| **AOF `appendfsync always`** | 每次写都 fsync | 改 `everysec`（①⑥），`always` 只用于极特殊场景 |
| **CPU 饱和** | `used_cpu_sys` 高、QPS 远超基线 | 检查是否重试风暴、批量命令、Lua 长脚本 |
| **网络 / 连接池** | 服务端慢日志干净但客户端 RT 高 | 查 TCP 重传、连接池排队、客户端超时设置（②） |

> 📌 **慢日志只算命令执行时间，不含网络 I/O**（③）。客户端 RT 高但慢日志干净时，不要继续在 Redis 里找，去看网络和连接池。

---

## 4. 💥 场景二：内存打满 / OOM

```bash
redis-cli INFO memory
redis-cli CONFIG GET maxmemory
redis-cli CONFIG GET maxmemory-policy
redis-cli --bigkeys
redis-cli INFO stats | grep -E 'evicted_keys|expired_keys'
```

| 策略 | 打满后的表现 |
| :--- | :--- |
| `noeviction`（社区版默认） | **所有写入报错**，读仍正常；业务表现为"接口突然全失败" |
| `allkeys-lru` / `allkeys-lfu` | 静默驱逐，缓存命中率下滑、回源量暴涨 |
| `volatile-*` | 无带 TTL 的 key 可淘汰时，行为退化为 `noeviction` |

**处置顺序**：

1. 先判**实例用途**：纯缓存 → 允许驱逐但需扩容；持久化数据（队列/锁/去重）→ 驱逐即数据丢失，立即停写入并保护现场。
2. 用 `--bigkeys` 找大 key，业务侧按②的规范拆分；`UNLINK` 异步清理确认无用的 key。
3. 临时扩容或调大 `maxmemory` 只是**买时间**，必须同步定位增长源（新业务、key 无 TTL、泄漏）。
4. 检查 `mem_fragmentation_ratio`；高碎片可评估重启/内存整理（需哨兵或 Cluster 保障可用性，⑥）。

> ⚠️ **不要直接 `FLUSHALL` 救急**：这是不可逆数据清空。也不要只把 `maxmemory-policy` 改成 `allkeys-lru` 而不评估——持久化实例会因此"合法地"丢数据。

---

## 5. 🌊 场景三：穿透 / 击穿 / 雪崩（业务侧表现）

| 特征 | 判据 | 处置 |
| :--- | :--- | :--- |
| **穿透** | 命中率骤降 + DB QPS 暴增 + 大量不存在的 key | 空值缓存（短 TTL）、布隆过滤器、参数校验 |
| **击穿** | 单个热点 key 失效瞬间 DB 被打 | 互斥锁重建、逻辑过期 + 后台刷新、热点 key 不设过期 |
| **雪崩** | 大量 key 同时到期或实例整体不可用 | **TTL 随机化**、多级缓存、限流降级、高可用切换验证 |

> 📌 这三项的**根因在业务侧**（②），运维能提供的是证据：命中率曲线、`keyspace_misses` 速率、`INFO commandstats` 的 key 分布、DB 回源量。只重启 Redis 解决不了，反而会清空缓存放大雪崩。

---

## 6. 🔥 场景四：大 key / 热 key

```bash
redis-cli --bigkeys                       # 各类型最大 key
redis-cli MEMORY USAGE <key>              # 单 key 精确字节
redis-cli OBJECT ENCODING <key>
# 热 key 需先把 maxmemory-policy 切到 LFU 策略，再执行
redis-cli --hotkeys
redis-cli --memkeys
```

| 问题 | 影响 | 治理 |
| :--- | :--- | :--- |
| 大 String/Hash/Set | `GET`/`HGETALL`/`DEL` 长时间占住单线程 | 拆分成多个 key、按字段分片、用 `SSCAN`/`HSCAN`、`UNLINK` |
| 热 key | 单节点 CPU/网卡被打满（Cluster 下表现为单分片倾斜） | 本地缓存、多副本读、拆 key 加随机后缀；⚠️ hash tag 不能拆大 key |

> ⚠️ `--hotkeys` 依赖 **LFU 计数**，策略为 `allkeys-lru`/`noeviction` 时结果无效；切换策略前评估对业务的影响（⑥）。`MONITOR` 虽能看实时命令，但**会显著影响延迟**，只允许在低峰、开发实例、极短时间使用。

---

## 7. 🔁 场景五：复制中断 / 切换数据丢失

```bash
# 主、副本各执行一次，对比偏移
redis-cli -h 10.0.0.11 INFO replication
redis-cli -h 10.0.0.12 INFO replication
redis-cli -p 26379 SENTINEL MASTER mymaster
```

| 现象 | 根因与处置 |
| :--- | :--- |
| `master_link_status:down` | 网络/认证/主节点重启；修链路，观察是否触发全量同步 |
| 反复全量同步 | `repl-backlog-size` 太小或网络持续抖动 → 放大积压缓冲区（①⑥） |
| 切换后"少了一批写入" | **异步复制的固有代价**：旧主已确认但未复制的写入在旧主降级做全量同步时被丢弃。`WAIT` 只保证到达、不保证执行，不是强一致方案 |
| 脑裂（双主） | 分区期间两主都写，恢复后一侧数据被清空；缓解靠 `min-replicas-to-write` / `min-replicas-max-lag`（①），但以牺牲可用性为代价 |

> ⚠️ **务必向业务说清语义**：Redis 主从/Sentinel/Cluster **都不提供"已确认写入零丢失"**。把队列、去重状态放在这里，就要接受这个前提，或改用真正支持持久确认的存储（②）。

### 全量同步循环排查

```text
副本断连 → 重连请求增量 → 偏移已不在 backlog → 触发全量同步(BGSAVE+RDB传输)
   → 主节点 fork + 带宽压力 → 副本再次超时 → 又一轮全量同步（恶性循环）
```

处置：放大 `repl-backlog-size`、错峰、必要时启用 `repl-diskless-sync`（版本支持需核对），并核查 `client-output-buffer-limit replica` 是否过小导致副本被主动断开。

---

## 8. 💾 场景六：持久化 / 备份失败

```bash
redis-cli INFO persistence
# 关注 rdb_last_bgsave_status、aof_last_write_status、aof_last_bgrewrite_status
redis-check-rdb /var/lib/redis/dump.rdb
redis-check-aof /var/lib/redis/appendonlydir
df -h /var/lib/redis
cat /proc/sys/vm/overcommit_memory
```

| 报错 / 状态 | 根因 | 处置 |
| :--- | :--- | :--- |
| `Background save failed` / fork 失败 | `vm.overcommit_memory=0` 且内存较大 | 设为 1（①⑥），并保证可用内存 |
| `aof_last_write_status != ok` | 磁盘满、目录权限、只读挂载 | 清磁盘/修权限，确认后重写 AOF |
| RDB 文件损坏 | 宕机时写入不完整 | 从备份恢复；`redis-check-rdb` 可能丢弃损坏部分，**先留原文件副本** |
| Redis 7 恢复失败 | 只备份了单个 AOF 文件 | MP-AOF 需**整个 `appendonlydir` 目录**（①③） |

---

## 9. 🧩 场景七：Cluster 异常

```bash
redis-cli -c -h 192.0.2.11 CLUSTER INFO
redis-cli -c -h 192.0.2.11 CLUSTER NODES
redis-cli --cluster check 192.0.2.11:6379
```

| 现象 | 处置 |
| :--- | :--- |
| `cluster_state:fail` + 槽未覆盖 | 恢复下线主节点；若配置了 `cluster-require-full-coverage no`，健康槽可继续服务但业务需容忍部分不可用（①） |
| 客户端大量 `MOVED` | 客户端不是 cluster-aware、拓扑缓存陈旧（②） |
| 迁移期间 `ASK` | 正常现象，客户端需先发 `ASKING` 且不永久改写槽缓存 |
| 单分片倾斜 | 热 key/大 key（场景四），迁槽不一定能解决 |

> ⚠️ 节点间**集群总线端口（客户端端口 + 10000）**没放通时，节点无法传播 PFAIL/FAIL，`cluster_state` 会持续异常——这是部署期最常见遗漏（①）。

---

## 10. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________  发现时间：____-__-__ __:__  方式：□告警 □业务报障
现象与影响范围：________________________________________
现场留证：□INFO 全量 □SLOWLOG □LATENCY DOCTOR □CLUSTER INFO □RDB/AOF 副本
分层结论：①存活__ ②内存__ ③延迟__ ④业务__ ⑤复制__ ⑥持久化__ ⑦集群__
根因：________________________________________________
处置动作（按时间序）：1.____ 2.____ 3.____
是否涉及数据丢失：□否 □是（范围：______________，已告知业务：□是）
验证：□PING □内存回落 □命中率恢复 □复制偏移追平 □Cluster ok □业务确认
复盘改进项 / 负责人 / 截止：________________________
```

---

## 11. 🕳️ 常见坑速查

1. **延迟高就重启 Redis**：清空缓存放大雪崩，且丢掉慢日志现场。
2. **OOM 直接 `FLUSHALL`**：不可逆清空，纯缓存也不该由运维单方面决定。
3. **只看服务端慢日志**：客户端 RT 高但慢日志干净时，根因在网络/连接池。
4. **把异步复制的切换丢数据当 Bug**：应先与业务明确语义，再谈方案。
5. **反复全量同步只调超时**：真正要放大 `repl-backlog-size` 并修网络。
6. **`MONITOR` 在生产长时间开着**：本身就会拖慢实例。
7. **Redis 7 只备份单个 AOF 文件**：MP-AOF 目录不完整导致恢复失败。
8. **处置后不复盘 `maxmemory-policy`**：把持久化实例改成 `allkeys-lru` 后长期悬挂，是隐蔽的数据丢失风险。
