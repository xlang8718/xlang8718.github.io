# ① Redis 高可用部署选型与集群搭建

> **本文是「Redis」运维系列的第 ① 篇**，讲三种形态（主从 / Sentinel / Cluster）的**选型判据**与落地配置。选错形态后期返工代价极高：只要自动故障转移就别上 Cluster，需要分片才上 Cluster。依据 Redis 官方文档 Replication / Sentinel / Cluster / Persistence。
>
> 参考：[Redis Sentinel 官方文档](https://redis.io/docs/latest/operate/oss_and_stack/management/sentinel/) · [Redis Cluster 教程](https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/) · [Redis Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
>
> 相关阅读：[② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. ⚖️ 三种形态怎么选

| 形态 | 解决什么 | 不解决什么 | 适用 |
| :--- | :--- | :--- | :--- |
| **主从复制** | 数据副本、读写分离 | 自动故障转移、容量分片 | 开发/测试、可人工切换的小系统 |
| **主从 + Sentinel** | 自动故障转移、服务发现 | 容量分片（仍是单主写） | ✅ **绝大多数生产场景首选** |
| **Redis Cluster** | 分片扩容、多主写、自动故障转移 | 跨槽多键原子性、强一致 | 数据集/写吞吐确实超出单主能力 |

> ⚠️ **最常见的过度设计**：数据量只有几 GB、QPS 也不高，却直接上 Cluster，换来 MOVED/ASK 重定向、hash tag 约束、只支持 db0、备份要逐分片做等一堆复杂度。**先用监控和压测确认瓶颈再决定分片**（⑥⑦）。

### 一个必须接受的事实

Redis 主从复制**默认是异步**的：主节点已确认的写入，若尚未复制到副本就发生切换，会丢失。Cluster 同样如此。

- `WAIT <numreplicas> <timeout>` 可等待副本确认复制偏移，但**只保证命令到达、不保证已执行**，也不是强一致方案。
- 任何形态都**不能替代独立备份**：误删除会立即复制到所有副本。

---

## 2. 🔗 主从复制（基础）

```ini
# redis.conf —— 副本节点（主节点不需要特殊配置）
bind 0.0.0.0
port 6379
replicaof 10.0.0.11 6379          # 或用 REPLICAOF 命令动态指定；SLAVEOF 为旧称
replica-read-only yes
requirepass <password>             # 占位符：实际口令由密钥管理系统注入
masterauth <password>              # 副本连主用的口令，勿写入文档/脚本
repl-backlog-size 64mb             # 复制积压缓冲区，决定短时断连能否增量同步
appendonly yes
appendfsync everysec
dir /var/lib/redis
```

```bash
# 查看复制状态（主/副本各看一次）
redis-cli -h 10.0.0.11 -p 6379 INFO replication
# 关注：role、connected_slaves、master_repl_offset、slave0:...offset/lag
```

> 📌 `repl-backlog-size` 太小会在短暂网络抖动后触发**全量同步（BGSAVE + 传输 RDB）**，主节点 fork 与带宽压力陡增。按「断连最长秒数 × 写入速率」估算并留余量。

---

## 3. 🛡️ 主从 + Sentinel（生产首选）

### 拓扑

```text
        ┌──────────┐
        │  Master  │  10.0.0.11:6379
        └────┬─────┘
      ┌──────┴──────┐
 ┌────▼────┐   ┌────▼────┐
 │ Replica │   │ Replica │  10.0.0.12 / 10.0.0.13:6379
 └─────────┘   └─────────┘
 每台机器上各跑 1 个 Sentinel（共 3 个，端口 26379，奇数、跨故障域）
```

### sentinel.conf

```ini
port 26379
sentinel monitor mymaster 10.0.0.11 6379 2
sentinel down-after-milliseconds mymaster 30000
sentinel failover-timeout mymaster 180000
sentinel parallel-syncs mymaster 1
sentinel auth-pass mymaster <password>     # 占位符；生产由配置注入
# 不要手工写死副本地址：Sentinel 通过主节点的 INFO 自动发现副本
# 不要手工列出其他 Sentinel：通过 __sentinel__:hello Pub/Sub 自动发现
```

| 参数 | 官方语义 | 取值要点 |
| :--- | :--- | :--- |
| `quorum`（monitor 末位数字） | 判定**客观下线 ODOWN** 所需同意的 Sentinel 数 | 3 节点设 2；须为多数，不能只设 1 |
| `down-after-milliseconds` | 无响应多久判**主观下线 SDOWN** | 太短易误判；30s 是常见起点，按网络实测 |
| `parallel-syncs` | 故障转移后同时向新主做全量同步的副本数 | 设 1，避免新主被并发 RDB 同步压垮 |
| `failover-timeout` | 故障转移各阶段超时 | 影响重试与旧主恢复后的角色 |

```bash
# 启动 Sentinel（本质是特殊模式的 redis-server）
redis-server /etc/redis/sentinel.conf --sentinel

# 运行期调整（Redis 6.2+ 还支持 SENTINEL CONFIG GET/SET 全局参数）
redis-cli -p 26379 SENTINEL SET mymaster down-after-milliseconds 10000
redis-cli -p 26379 SENTINEL MASTER mymaster
redis-cli -p 26379 SENTINEL REPLICAS mymaster
```

### 选主规则（故障转移时依次比较）

1. 过滤掉已下线、断线过久的副本；
2. `replica-priority` 越小越优先，`0` 表示永不选为主；
3. 优先级相同则**复制偏移量越大**（数据越新）越优先；
4. 仍相同则比较 runid 字典序。

### 脑裂与数据丢失的缓解

```ini
# 主节点侧：副本不足或延迟过大时拒绝写入
min-replicas-to-write 1
min-replicas-max-lag 10
```

> ⚠️ 网络分区时旧主仍可能接受写入，分区恢复后旧主降级为副本并**清空自身数据做全量同步**，分区期间的写入全部丢失。上面两个参数能缩小损失窗口，但**以牺牲可用性为代价**（两个副本都挂时整个实例不可写），且无法完全避免。

---

## 4. 🧩 Redis Cluster（确实需要分片时）

### 核心机制

| 概念 | 官方定义 |
| :--- | :--- |
| 哈希槽 | **16384** 个槽，`slot = CRC16(key) mod 16384` |
| 槽归属 | 每个主节点负责一部分槽；迁移后槽可不连续 |
| 集群总线 | 节点间通信端口通常为**客户端端口 + 10000**（6379 → 16379），须双向放通且**不对外网开放** |
| 客户端路由 | `MOVED`（槽已归属别处，更新拓扑缓存）/ `ASK`（迁移中临时重定向，需先 `ASKING`） |
| 数据库 | **只支持 db 0**，不能用 `SELECT` 做逻辑隔离 |
| 一致性 | 默认异步复制，非强一致 |

```ini
# 每个节点独立配置（独立数据目录、独立 nodes.conf）
port 6379
cluster-enabled yes
cluster-config-file nodes-6379.conf    # Redis 自动维护，禁止当静态配置覆盖
cluster-node-timeout 15000
cluster-require-full-coverage yes
appendonly yes
appendfsync everysec
dir /var/lib/redis/6379
```

> 📌 `cluster-require-full-coverage yes` 时，任何槽未覆盖集群就停止服务（倾向快速暴露完整性问题）；设 `no` 则健康槽继续工作，但应用必须能处理部分数据不可用。**没有适合所有业务的固定值**，取决于数据完整性要求。

### 创建 3 主 3 从

```bash
redis-cli --cluster create \
  192.0.2.11:6379 192.0.2.12:6379 192.0.2.13:6379 \
  192.0.2.14:6379 192.0.2.15:6379 192.0.2.16:6379 \
  --cluster-replicas 1

# 工具会打印槽分配计划，确认后输入 yes
# 出现 [OK] All 16384 slots covered 才算建完
redis-cli -h 192.0.2.11 -c CLUSTER INFO
redis-cli -h 192.0.2.11 -c CLUSTER NODES
redis-cli --cluster check 192.0.2.11:6379
```

> ⚠️ 上述地址是 **RFC5737 文档保留地址**，实际部署逐节点替换。启用认证时用受控方式传入，**不要把真实口令写进文档、公开脚本或 shell history**。

### Hash Tag 与同槽约束

```text
user:{1001}:profile   ┐
user:{1001}:orders    ┘ 都按 "1001" 计算槽，位于同一槽
```

- 多键命令、事务、Lua 脚本要求**所有 key 在同一槽**；跨槽需应用层协调。
- 规则取键中**第一对有效的非空花括号**，不是任意位置都生效。
- ⚠️ 把过多热点键绑同一 tag 会造成**槽倾斜**；hash tag 也不会把一个大 key 拆到多节点。

---

## 5. 💾 持久化（部署时必须定）

| 机制 | 配置 | 语义 |
| :--- | :--- | :--- |
| RDB | `save 900 1` / `save 300 10` / `save 60 10000` | 时点快照，恢复快，但两次快照间的数据会丢 |
| AOF | `appendonly yes` + `appendfsync everysec` | 记录写命令，最多丢约 1 秒；`always` 最稳但最慢 |
| 混合 | `aof-use-rdb-preamble yes` | AOF 重写时以 RDB 前缀 + 增量 AOF，兼顾恢复速度与完整性 |

```ini
appendonly yes
appendfsync everysec
aof-use-rdb-preamble yes
# Redis 7+ 多部分 AOF：文件位于 appenddirname 指定的目录
appenddirname "appendonlydir"
save 900 1
dbfilename dump.rdb
```

> ⚠️ **Redis 7 的 MP-AOF 坑**：AOF 不再是单个 `appendonly.aof`，而是 `appendonlydir/` 下的 base + incr + manifest 多文件。**备份必须覆盖整个目录**，只拷一个文件恢复会失败。另外 Redis 7 生成的 RDB 版本不能被旧版本直接读取，回滚/降级前要保留兼容备份。可用 `redis-check-rdb` / `redis-check-aof` 校验，但修复工具可能丢弃损坏部分，须先留原文件副本。

---

## 6. 🖥️ 主机层前置检查（生产必做）

```bash
# 内核参数（示例，变更前按实际环境核对）
cat /proc/sys/vm/overcommit_memory       # 建议 1，避免 BGSAVE fork 失败
cat /sys/kernel/mm/transparent_hugepage/enabled   # 建议 never
cat /proc/sys/vm/swappiness             # 建议低值，避免 swap 造成延迟阶跃
cat /proc/sys/net/core/somaxconn        # 与 redis.conf 的 tcp-backlog 匹配
ulimit -n                              # ≥ maxclients + 预留
```

> ⚠️ **THP（透明大页）与 fork 是经典组合坑**：开启 THP 会让 BGSAVE/AOF 重写的 fork 延迟与内存开销显著上升，官方建议关闭。`overcommit_memory=0` 时大内存实例 fork 可能直接报 `Background save failed`，见⑤。

---

## 7. ✅ 上线验证与 dev / prod 差异

| 检查 | 期望 |
| :--- | :--- |
| `INFO replication` | 主：role=master、connected_slaves 符合预期；副本：master_link_status=up |
| Sentinel | `SENTINEL MASTER` 显示正确主地址，3 个 Sentinel 互相可见 |
| Cluster | `CLUSTER INFO` 的 `cluster_state:ok`，16384 槽全覆盖，拓扑从多个节点看一致 |
| 故障演练 | 停主节点后自动切换，**用应用实际恢复时间验收**，不只是看角色变化 |
| 备份恢复 | 在隔离环境完整恢复一次（含 MP-AOF 目录）并抽样校验 |

| 项 | dev | prod |
| :--- | :--- | :--- |
| 形态 | 单实例 | 主从 + 3 Sentinel（或 Cluster） |
| 持久化 | 可关 | AOF everysec + RDB + 异地备份 |
| 认证 | 可简化 | `requirepass` + ACL 最小权限 + 网络隔离 |
| 部署 | 同机多实例 | 主从/Sentinel **跨主机跨故障域** |

---

## 8. 🕳️ 常见坑速查

1. **不需要分片却上 Cluster**：换来 hash tag、MOVED/ASK、db0 限制与逐分片备份。
2. **Sentinel 只部署 1~2 个 / 全在同一台机器**：单点或误判，自动切换形同虚设。
3. **`quorum` 设成 1**：网络抖动即误判 ODOWN，触发不必要切换。
4. **在 sentinel.conf 里手写副本/其他 Sentinel 地址**：官方靠 INFO 与 Pub/Sub 自动发现，手写反而易漂移。
5. **集群总线端口没放通**：节点间无法交换 PFAIL/FAIL，`cluster_state` 永不 ok。
6. **`cluster-config-file` 被配置管理工具覆盖**：节点重启后拓扑丢失。
7. **Redis 7 只备份单个 AOF 文件**：MP-AOF 目录不完整，恢复失败。
8. **以为主从复制等于备份**：误删会秒同步到所有副本，必须有独立备份（⑦）。
