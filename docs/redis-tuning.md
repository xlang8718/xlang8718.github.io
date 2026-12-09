# ⑥ Redis 性能调优指南

> **本文是「Redis」运维系列的第 ⑥ 篇**，讲内存、延迟、持久化与复制之间的取舍。**Redis 单线程模型下，调优的核心不是"榨干 CPU"，而是"别让任何一条命令、任何一次 fork 长时间占住主线程"**。所有调整遵循「基线 → 单变量 → 复测 → 固化」闭环。依据 Redis 官方 Configuration / Eviction / Persistence / Latency 文档。
>
> 参考：[Redis 配置参考](https://redis.io/docs/latest/operate/oss_and_stack/management/config/) · [Key eviction](https://redis.io/docs/latest/develop/reference/eviction/) · [Persistence](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🧭 调优方法论与优先级

```text
① 先确认瓶颈层：内存？延迟尖刺？网络？fork？复制？
② 单变量调整 → 用 redis-benchmark / 真实流量回放复测
③ 对比：P99 延迟、QPS、内存、CPU、fork 耗时、驱逐量
④ 固化到配置管理平台 + 更新巡检基线(⑦)与告警阈值(④)
```

| 优先级 | 动作 | 收益 |
| :--- | :--- | :--- |
| 1 | 消灭大 key / O(N) 命令 / `KEYS` | 最大，且零成本 |
| 2 | 关闭 THP、修 `overcommit_memory`、避免 swap | 消除 fork 与延迟尖刺 |
| 3 | 选对 `maxmemory` 与驱逐策略 | 避免 OOM 与误驱逐 |
| 4 | 调持久化（AOF 刷盘、重写阈值） | 平衡安全与 I/O |
| 5 | 调复制积压缓冲与客户端输出缓冲 | 避免全量同步循环 |
| 6 | 调编码阈值 / Pipeline / 连接池 | 边际优化 |

---

## 2. 🧠 内存：maxmemory 与驱逐策略

```ini
maxmemory 8gb
maxmemory-policy noeviction        # 默认值，见下表按用途选择
# 复制/持久化实例请留出缓冲区余量，不要设为物理内存的 100%
```

| 策略 | 行为 | 适用 |
| :--- | :--- | :--- |
| `noeviction` | 不驱逐，写入报错 | **持久化数据**（队列/锁/去重）；社区版默认 |
| `allkeys-lru` | 全体 key 中逐出最近最少使用 | ✅ 纯缓存通用首选（无明显热点分布时可参考官方经验法则） |
| `allkeys-lfu` | 全体 key 中逐出最不常用 | 有明显长期热点；`--hotkeys` 依赖 LFU |
| `allkeys-random` | 全体随机 | 各 key 访问概率相近 |
| `volatile-lru` / `volatile-lfu` / `volatile-random` | 只在**设了 TTL** 的 key 中驱逐 | 缓存与持久 key 混用（更推荐拆实例，②） |
| `volatile-ttl` | 优先驱逐剩余 TTL 最短的 | 业务能合理设置 TTL |
| `allkeys-lrm` / `volatile-lrm` | 新版提供的「最近最少修改」策略 | ⚠️ **较新版本才有**，按所用版本官方文档核对，勿照抄 |

> ⚠️ **两个必须区分的默认值**：**Redis 开源版默认 `maxmemory=0`（不限制）+ `maxmemory-policy=noeviction`**；**Redis Enterprise/Cloud 多数数据库默认 `volatile-lru`**。混用两套默认值是"以为会自动淘汰结果 OOM"的常见原因。
>
> 📌 官方明确：若使用复制或持久化，缓冲区内存（`INFO memory` 的 `mem_not_counted_for_evict`）**不计入**驱逐判定，因此 `maxmemory` 要留出少量空闲 RAM 给复制/AOF 缓冲，别贴着物理内存设。

---

## 3. 🧬 内存编码优化（含版本差异）

```ini
# Redis 7.x：ziplist 已被 listpack 取代，参数名随之变化
hash-max-listpack-entries 512
hash-max-listpack-value 64
zset-max-listpack-entries 128
zset-max-listpack-value 64
list-max-listpack-size -2
set-max-listpack-entries 512
set-max-listpack-value 64
```

> ⚠️ **重要版本差异**：Redis 6.x 及更早使用 `*-max-ziplist-*` 系列参数；**Redis 7 起改为 `*-max-listpack-*`**。把 6.x 的 `hash-max-ziplist-entries` 写进 7.x 配置会报"未知参数"或被忽略——这是升级时最容易踩的坑之一，务必按版本核对。
>
> 📌 调大这些阈值会让小 Hash/Set 保持紧凑编码、省内存，但元素增多后转换成本与单命令耗时会上升。**默认阈值通常是合理折中**，不要为了省几 MB 内存把阈值调到几千。

### 异步释放（lazy free）

```ini
lazyfree-lazy-eviction yes
lazyfree-lazy-expire yes
lazyfree-lazy-server-del yes
replica-lazy-flush yes
# 显式删除大 key 仍应使用 UNLINK，而不是 DEL（③⑤）
```

> 📌 这些参数让驱逐、过期、隐式删除走后台线程释放内存，避免主线程卡顿。**但 `DEL` 仍是同步的**——大 key 必须 `UNLINK`。

---

## 4. 🐢 延迟：OS 层是主战场

```bash
# 生产前置检查（示例，变更前按实际环境核对）
echo never > /sys/kernel/mm/transparent_hugepage/enabled     # 关闭 THP
sysctl -w vm.overcommit_memory=1                             # 避免 fork 失败
sysctl -w vm.swappiness=1                                    # 避免 swap
sysctl -w net.core.somaxconn=1024                            # 与 tcp-backlog 匹配
ulimit -n 65535                                              # ≥ maxclients + 预留
```

| 项 | 影响 |
| :--- | :--- |
| **THP 开启** | BGSAVE / AOF 重写 fork 延迟与内存开销显著上升，官方建议关闭 |
| `vm.overcommit_memory=0` | 大内存实例 `fork()` 失败，报 `Background save failed`（⑤） |
| **swap** | page 被换出，延迟阶跃式上升，Redis 应尽量避免 |
| `somaxconn` < `tcp-backlog` | 高并发下连接被拒 |

```ini
# redis.conf
tcp-backlog 1024
maxclients 10000
timeout 300                # 空闲连接回收，配合客户端连接池（②）
tcp-keepalive 300
slowlog-log-slower-than 10000    # 微秒，10ms
slowlog-max-len 256
```

> ⚠️ `timeout` 会**主动断开空闲连接**，客户端连接池必须能处理重连，否则会出现大量"连接已关闭"异常（②）。

---

## 5. 💾 持久化调优

```ini
appendonly yes
appendfsync everysec          # 生产通用：最多丢约 1 秒
aof-use-rdb-preamble yes      # 混合持久化，加快恢复
auto-aof-rewrite-percentage 100
auto-aof-rewrite-min-size 64mb
# RDB 快照策略按业务容忍度设，过多会频繁 fork
save 900 1
save 300 10
save 60 10000
```

| 参数 | 取舍 |
| :--- | :--- |
| `appendfsync always` | 最安全，但每次写 fsync，吞吐骤降；一般不用 |
| `appendfsync everysec` | ✅ 通用折中 |
| `appendfsync no` | 交给 OS 刷盘，宕机丢失窗口最大 |
| `auto-aof-rewrite-min-size` | 太小会频繁重写触发 fork，太大则 AOF 长期膨胀 |
| `save` 规则 | 高频快照 = 高频 fork；大内存实例建议**把持久化放到副本**，主节点减轻 fork 压力 |

> 📌 **Redis 7 MP-AOF**：重写产生 base + incr 多文件，`appenddirname` 指定目录。AOF 重写期间磁盘 I/O 与 fork 会叠加，建议错峰并监控 `latest_fork_usec`（④）。

---

## 6. 🔁 复制与网络调优

```ini
repl-backlog-size 64mb         # 按"最长断连秒数 × 写入速率"估算
repl-diskless-sync yes         # 版本支持需核对，适合高带宽低磁盘场景
client-output-buffer-limit replica 256mb 64mb 60
```

| 参数 | 作用 | 坑 |
| :--- | :--- | :--- |
| `repl-backlog-size` | 断连后能否增量同步 | 太小 → 反复全量同步的恶性循环（⑤） |
| `client-output-buffer-limit replica` | 副本输出缓冲上限 | 过小会把正在同步的副本主动断开，又触发全量同步 |
| `repl-diskless-sync` | 直接经网络传 RDB 给副本 | 需评估带宽与版本支持 |

### 客户端侧（往往收益更大）

| 手段 | 效果 |
| :--- | :--- |
| 连接池 | 消除握手开销与瞬时连接风暴（②） |
| Pipeline / MGET / MSET | 合并 RTT，降低网络往返 |
| 避免大批量单命令 | 一次 `MGET` 几千个 key 同样会阻塞主线程 |
| 读写分离 | 副本承接读；⚠️ 异步复制下副本可能读到旧值，业务要能接受 |

---

## 7. 🧪 压测与验证

```bash
# 基准测试（仅在独立/测试实例执行，勿对生产压）
redis-benchmark -h 10.0.0.11 -p 6379 -c 50 -n 100000 -t get,set -P 16 --csv
redis-benchmark -h 10.0.0.11 -p 6379 -c 50 -n 100000 -d 1024 -t set

# 实际延迟观测
redis-cli --latency-history -i 60
redis-cli INFO commandstats
```

| 记录项 | 调优前 | 调优后 |
| :--- | :--- | :--- |
| QPS（GET / SET） | | |
| P99 延迟（ms） | | |
| `used_memory` / 碎片率 | | |
| `latest_fork_usec` | | |
| CPU / iowait / 网络 | | |

> ⚠️ `redis-benchmark` 默认打的是空实例、单键值，**结果不等于生产表现**。它适合做参数 A/B 对比，不能当容量结论；真实容量请用业务流量回放并观察 `SLOWLOG` 与 `LATENCY`。

---

## 8. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| `maxmemory-policy` | 可简化 | 按实例用途明确，持久化实例禁 `allkeys-*` |
| 持久化 | 可关 | AOF everysec + RDB + 异地备份 |
| THP / overcommit | 可忽略 | **必须**关闭 THP、`overcommit_memory=1` |
| 慢日志阈值 | 可放宽 | 10ms 左右 + 定期采集 |
| 参数变更 | 直接改 | 单变量灰度 → 复测 → 配置管理平台固化 |

---

## 9. 🕳️ 常见坑速查

1. **把 6.x 的 `*-max-ziplist-*` 参数写进 7.x**：参数名已是 `*-max-listpack-*`（③⑥）。
2. **`maxmemory` 贴着物理内存设**：复制/AOF 缓冲区不计入驱逐判定，容易真 OOM。
3. **持久化实例用 `allkeys-lru`**：队列/锁/去重数据被"合法"驱逐（②⑤）。
4. **`appendfsync always` 当最佳实践**：吞吐暴跌，多数场景 `everysec` 足够。
5. **大 key 只开 lazyfree 不改用 `UNLINK`**：显式 `DEL` 仍同步阻塞。
6. **只调大 `maxclients`**：掩盖连接泄漏，最终被文件句柄卡住（③⑤）。
7. **调完不固化**：重启回退，下次又"莫名变慢"。
8. **拿 `redis-benchmark` 当容量结论**：空实例数据不能外推到生产。

---

## 10. 📋 调优记录模板（可填写）

```text
工单：PERF-________  实例/版本：____________  用途：□缓存 □持久化数据
基线：QPS____  P99____ ms  used_memory____  碎片率____  fork____ us
本轮唯一变量：参数________ 原值____ → 新值____
复测：QPS____  P99____ ms  used_memory____  碎片率____  fork____ us
结论：□采纳 □回滚 □需二轮   副作用（驱逐/恢复/复制）：________
固化：□配置管理平台 □巡检基线(⑦) □告警阈值(④)   灰度范围：________
执行/复核：________ / ________   日期：______
```
