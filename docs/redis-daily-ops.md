# ③ Redis 日常操作速查

> **本文是「Redis」运维系列的第 ③ 篇**，把高频运维动作收敛成可复制的命令速查。**Redis 是单线程命令执行模型，一条 O(N) 命令就能让全实例卡顿**，因此本文所有键遍历都用 `SCAN` 而非 `KEYS`。文中地址均为文档示例地址，口令一律用占位符。依据 Redis 官方 Commands / Administration 文档。
>
> 参考：[Redis 命令参考](https://redis.io/docs/latest/commands/) · [Redis Administration](https://redis.io/docs/latest/operate/oss_and_stack/management/admin/)
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🔌 连接与认证

```bash
# 推荐：口令走环境变量或交互输入，避免进入 shell history / ps
export REDISCLI_AUTH='<password>'          # 占位符，实际由密钥系统注入
redis-cli -h 10.0.0.11 -p 6379 PING
# 或 redis-cli --askpass（交互式输入，不回显）

# 指定逻辑库与 TLS（按环境）
redis-cli -h 10.0.0.11 -p 6379 -n 0 INFO
redis-cli --tls --cacert /etc/redis/ca.crt -h redis.example.com PING
```

> ⚠️ **不要用 `redis-cli -a <口令>`**：口令会出现在进程列表与 shell 历史里。生产用 `REDISCLI_AUTH`、`--askpass` 或 `--user/--pass` 配合受控配置文件（见②）。

---

## 2. 📊 INFO 分段速查（排障第一入口）

```bash
redis-cli INFO                 # 全量
redis-cli INFO memory         # 内存与碎片
redis-cli INFO clients        # 连接
redis-cli INFO stats          # 命中/驱逐/ops
redis-cli INFO replication    # 主从角色与偏移
redis-cli INFO persistence    # RDB/AOF 状态
redis-cli INFO cpu
redis-cli INFO commandstats   # 各命令调用次数与耗时
redis-cli INFO cluster        # cluster_enabled
redis-cli INFO keyspace       # 各 db key 数与平均 TTL
```

| 段 | 关键字段 | 用途 |
| :--- | :--- | :--- |
| `memory` | `used_memory`、`used_memory_rss`、`mem_fragmentation_ratio`、`maxmemory` | 内存水位与碎片（④） |
| `stats` | `keyspace_hits`、`keyspace_misses`、`evicted_keys`、`expired_keys`、`instantaneous_ops_per_sec` | 命中率与驱逐 |
| `clients` | `connected_clients`、`blocked_clients`、`client_recent_max_input_buffer` | 连接与大输入缓冲 |
| `replication` | `role`、`connected_slaves`、`master_repl_offset`、`master_link_down_since`、`master_last_io_seconds_ago` | 复制健康 |
| `persistence` | `rdb_last_save_time`、`rdb_last_bgsave_status`、`aof_rewrite_in_progress`、`aof_last_bgrewrite_status`、`aof_last_write_status` | 备份有效性 |
| `commandstats` | `cmdstat_get`、`cmdstat_keys` … 的 `usec_per_call` | 找慢命令 |

---

## 3. ⚙️ CONFIG 与运行时参数

```bash
redis-cli CONFIG GET maxmemory
redis-cli CONFIG GET maxmemory-policy
redis-cli CONFIG GET slowlog-log-slower-than
redis-cli CONFIG GET appendonly

# 动态生效（重启会丢失，须 CONFIG REWRITE 或同步配置文件）
redis-cli CONFIG SET slowlog-log-slower-than 10000     # 单位微秒，10ms
redis-cli CONFIG SET maxmemory 8gb
redis-cli CONFIG REWRITE                             # 写回配置文件，谨慎
```

> ⚠️ `CONFIG REWRITE` 会**改写 redis.conf 原文**（含注释与排版可能被重整），且部分参数（如 `bind`、`port`、`cluster-enabled`）**不支持运行时修改**。参数变更应走配置管理平台 + 变更单，不要只在 CLI 里 `CONFIG SET` 了事。

---

## 4. 🔑 键管理（安全遍历）

```bash
# ✅ 游标遍历，不阻塞；生产禁用 KEYS *
redis-cli --scan --pattern 'order:detail:*' | head -20
redis-cli SCAN 0 MATCH 'order:*' COUNT 1000

# 键属性
redis-cli TYPE order:detail:10086
redis-cli TTL order:detail:10086
redis-cli MEMORY USAGE order:detail:10086
redis-cli OBJECT ENCODING order:detail:10086

# 过期与删除
redis-cli EXPIRE order:detail:10086 3600
redis-cli PERSIST order:detail:10086
redis-cli UNLINK big:key:10086        # ✅ 异步回收，4.0+；大 key 禁止 DEL
# redis-cli DEL big:key:10086         # ❌ 同步释放，可能阻塞数百毫秒~秒级
```

| 命令 | 复杂度 / 风险 | 建议 |
| :--- | :--- | :--- |
| `KEYS *` | O(N)，全实例阻塞 | ❌ 生产禁用，用 `SCAN` / `--scan` |
| `SMEMBERS` / `HGETALL` / `LRANGE 0 -1` | O(N) | 改用 `SSCAN` / `HSCAN` / 分段 `LRANGE` |
| `DEL` 大 key | 同步释放内存，阻塞 | 用 `UNLINK`；元素逐个删用 `SCAN` + 批量 |
| `FLUSHALL` / `FLUSHDB` | 清空数据 | ❌ 生产禁用，纳入 ACL 黑名单 |
| `RENAME` | 大 key 时隐含删除 | 谨慎，先确认目标不存在 |

```bash
# 键空间分析（官方 redis-cli 内置，均基于 SCAN，安全）
redis-cli --bigkeys                 # 各类型最大 key
redis-cli --memkeys                # 内存占用最大的 key（版本支持需核对）
redis-cli --keystats               # 按键大小/长度分布（新版）
# 热 key 需把 maxmemory-policy 设为 LFU 策略后才可用
redis-cli --hotkeys
```

> 📌 `--hotkeys` 依赖 **LFU 计数**，`maxmemory-policy` 为 `allkeys-lru`/`noeviction` 时得不到有效结果；切换策略前评估对业务的影响（⑥）。

---

## 5. 🐢 慢日志与延迟

```bash
redis-cli SLOWLOG GET 10           # 默认返回最近 10 条
redis-cli SLOWLOG LEN
redis-cli SLOWLOG RESET
redis-cli LATENCY DOCTOR           # 延迟事件诊断建议
redis-cli LATENCY HISTOGRAM <event>   # 7.0+ 延迟直方图
redis-cli --latency                # 持续采样
redis-cli --latency-history -i 60  # 每 60s 一组，看趋势
```

| 慢日志字段 | 含义 |
| :--- | :--- |
| 唯一 ID | 递增，仅重启才重置，可用于增量采集避免重复告警 |
| Unix 时间戳 | 命令被处理时刻 |
| **执行耗时（微秒）** | **只算命令执行，不含网络 I/O 与回复发送** |
| 命令参数数组 | 参数过多时会被截断 |
| 客户端 IP/端口/名称 | 4.0+ 提供；名称需 `CLIENT SETNAME` |

> ⚠️ 慢日志阈值单位是**微秒**（`slowlog-log-slower-than 10000` = 10ms），`-1` 禁用、`0` 记录所有命令。`slowlog-max-len` 默认 128，超过会丢弃旧条目——排障期间可临时调大。

---

## 6. 👥 客户端连接管理

```bash
redis-cli CLIENT LIST              # 每个连接的 addr、age、idle、cmd、qbuf 等
redis-cli CLIENT SETNAME order-api-1   # 建议业务设置，慢日志里可直接定位来源
redis-cli CLIENT KILL TYPE normal  # ⚠️ 高危：批量断开，先确认影响
redis-cli CONFIG GET maxclients
redis-cli CONFIG GET timeout
```

> 📌 `rejected_connections` 或 `connected_clients` 逼近 `maxclients` 时，先查是不是连接池泄漏或客户端重试风暴（⑤），**不要直接调大 `maxclients` 掩盖**；文件句柄 `ulimit -n` 也要同步核对。

---

## 7. 🔁 主从 / Sentinel / Cluster 操作

```bash
# 主从
redis-cli -h 10.0.0.12 REPLICAOF 10.0.0.11 6379   # 建立复制（会清空该节点数据）
redis-cli -h 10.0.0.12 REPLICAOF NO ONE            # 提升为主
redis-cli INFO replication

# Sentinel
redis-cli -p 26379 SENTINEL MASTER mymaster
redis-cli -p 26379 SENTINEL REPLICAS mymaster
redis-cli -p 26379 SENTINEL FAILOVER mymaster      # 手动触发切换（维护窗口用）
redis-cli -p 26379 SENTINEL SET mymaster quorum 2

# Cluster
redis-cli -c -h 192.0.2.11 CLUSTER INFO
redis-cli -c -h 192.0.2.11 CLUSTER NODES
redis-cli -c -h 192.0.2.11 CLUSTER KEYSLOT 'user:{1001}:profile'
redis-cli --cluster check 192.0.2.11:6379
redis-cli --cluster reshard 192.0.2.11:6379        # 交互式迁槽
redis-cli --cluster rebalance 192.0.2.11:6379 --cluster-simulate  # 先模拟
redis-cli -h 192.0.2.14 CLUSTER FAILOVER            # 在目标副本上执行
```

> ⚠️ **Cluster 缩容顺序**：先把待删主节点的槽全部 `reshard` 走 → 确认该节点无槽 → 再 `del-node`。直接停掉有槽主节点会造成数据不可用。`--cluster add-node` 加入的新主节点**不会自动分担数据**，必须迁槽。

---

## 8. 💾 持久化与备份操作

```bash
# 触发后台快照（生产用 BGSAVE，禁用阻塞式 SAVE）
redis-cli BGSAVE
redis-cli BGREWRITEAOF
redis-cli INFO persistence

# 备份文件校验
redis-check-rdb /var/lib/redis/dump.rdb
redis-check-aof /var/lib/redis/appendonlydir       # Redis 7 MP-AOF 传目录

# 备份打包（Redis 7+ 必须包含完整 MP-AOF 目录）
tar czf redis-backup-$(date +%F).tar.gz \
  /var/lib/redis/dump.rdb /var/lib/redis/appendonlydir
```

> ⚠️ 修复工具可能**丢弃损坏部分**，必须先保留原文件副本、理解影响后再执行。Redis 7 的 RDB 版本不能被旧版本直接读取，回滚/降级前要准备兼容备份（①）。备份文件须落到**独立故障域**并定期做隔离恢复演练（⑦）。

---

## 9. ⏱️ 一页速查表

| 我想… | 命令要点 |
| :--- | :--- |
| 看内存与碎片 | `INFO memory` |
| 看命中率与驱逐 | `INFO stats` |
| 找慢命令 | `SLOWLOG GET 20` + `INFO commandstats` |
| 找大 key | `redis-cli --bigkeys` |
| 找热 key | 设 LFU 策略后 `redis-cli --hotkeys` |
| 安全遍历 key | `--scan --pattern <pat>` / `SCAN` |
| 异步删大 key | `UNLINK` |
| 看复制偏移差 | 主/副本各 `INFO replication` |
| 看 Cluster 槽是否完整 | `--cluster check` + `CLUSTER INFO` |
| 手动切换 | Sentinel：`SENTINEL FAILOVER`；Cluster：副本上 `CLUSTER FAILOVER` |

---

## 10. 📋 变更单模板（可填写）

```text
变更编号：CHG-________  执行/复核：________ / ________
实例/形态：□主从 □Sentinel □Cluster   版本：________
变更类型：□参数 □键清理 □主从切换 □扩容/迁槽 □持久化 □ACL □备份恢复
高危动作勾选：□FLUSH □DEL □REPLICAOF □reshard □del-node □CLIENT KILL
前置检查：□INFO 正常 □复制无延迟 □备份已完成（时间____）□业务已告知
dry-run / 模拟结果：____________________________
回滚方案：____________________________________
后置验证：□PING □INFO replication/cluster □命中率 □延迟 □业务确认
```

---

## 11. 🕳️ 常见坑速查

1. **生产用 `KEYS *`**：O(N) 阻塞单线程，全实例超时。
2. **大 key 用 `DEL`**：同步释放内存造成明显卡顿，应用 `UNLINK`。
3. **`SAVE` 当备份**：同步阻塞，生产必须用 `BGSAVE`。
4. **`CONFIG SET` 后忘记固化**：重启回退，下次故障又"莫名变慢"。
5. **Redis 7 只备份单个 AOF 文件**：MP-AOF 目录不完整，恢复失败。
6. **Cluster 加节点后不迁槽**：以为扩容完成，实际流量没变化。
7. **直接停有槽主节点再 `del-node`**：数据不可用，甚至丢失。
8. **`-a` 明文口令**：泄露到进程列表与历史记录。
9. **无脑调大 `maxclients`**：掩盖连接泄漏，最终被文件句柄卡住。
