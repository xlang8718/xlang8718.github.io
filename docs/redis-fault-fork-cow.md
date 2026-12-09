# Redis 故障专项：BGSAVE fork 引发 COW 内存翻倍、THP 毛刺与 OOM 死亡螺旋

> **本文是「Redis 典型故障专项」第 1 篇**，也是 [⑤ 故障处理手册](/redis-troubleshooting) 场景一「延迟尖刺」与场景六「持久化失败」的底层深挖。这类事故最反直觉的地方是：**Redis 自己 `INFO memory` 几乎看不出异常，动手的却是 Linux 内核的 OOM killer**。
>
> 官方依据：Redis 官方 `redis.conf`（7.2 分支）`KERNEL transparent hugepage CONTROL` / `SNAPSHOTTING` / `LAZY FREEING` / `REPLICATION` 段原文，redis.io *Administration*、*Persistence*、*Latency* 文档，以及 Linux 内核 `vm.overcommit_memory` / THP 语义。文中事故形态取自公开技术复盘中反复出现的典型案例（定时 BGSAVE 期间实例被 OOM 杀掉、磁盘满导致「能查不能下单」），**参数默认值一律以官方 `redis.conf` 为准**。
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🎬 故障现场：内存"够用"，进程却被杀

```text
实例：32GB 商品缓存，容器 memory limit 32GB，maxmemory 28GB
配置：save 900 1（每晚低峰触发 BGSAVE）

T+0     BGSAVE 开始。latest_fork_usec = 210000（210ms），主线程 p99 从 1.2ms 跳到 260ms
T+0~80s 子进程遍历内存写 RDB；业务持续写入，父进程不断触发 COW 页复制
        INFO memory：used_memory 28GB → 31GB（看起来还好）
        容器 RSS：一路涨到 33GB，超过 limit
T+80s   OOM killer 杀掉 Redis 进程 → 缓存全空 → 8 万 QPS 原样压到数据库
T+...   运维判断「内存泄漏」，扩容到 48GB，一周后同一时间照样被打死
```

另一个方向的事故：

```text
磁盘写满 → BGSAVE 连续失败 → stop-writes-on-bgsave-error yes 生效
→ 所有写命令返回 MISCONF Redis is configured to save RDB snapshots...
→ 读完全正常，业务表现为「能查不能下单」，两小时后才有人看 rdb_last_bgsave_status
```

两个事故的共同点：**把 RDB 当成"后台任务"**，而它实际是一次进程分裂 + 一段持续几十秒的页复制。

> ⚠️ **先留证再动手**：导出 `INFO persistence`、`INFO stats`、`INFO memory`、`SLOWLOG GET`、`LATENCY DOCTOR`、`dmesg` 与容器事件。**不要在未确认原因时反复重启**——重启清空缓存会放大回源压力，也丢掉 `latest_fork_usec` 等现场。

---

## 2. 🔬 机理：fork 复制的是页表，不是数据

### 2.1 五条触发路径，只有一条不阻塞主线程

| 触发方式 | 执行者 | 主线程被占用的部分 | 量级 |
| :--- | :--- | :--- | :--- |
| `SAVE` | 主线程 | 全流程：遍历、序列化、写盘、fsync | GB 级几十秒，**生产禁用** |
| `BGSAVE` | fork 出的子进程 | 仅 `fork()` 复制页表与 VMA | 10GB 约 20~40ms，越大越久 |
| `save <seconds> <changes>` | 子进程 | 同 BGSAVE | 同 BGSAVE |
| 主从全量同步 | 子进程 | 同 BGSAVE + 出口带宽 | 同 BGSAVE |
| `SHUTDOWN`（有 save 点） | 主线程 | 退出前先做一次 `SAVE` | 与数据量成正比 |

`fork()` 走写时复制：父子进程在 fork 完成瞬间共享全部物理页，内核只需**复制页表、复制 VMA、把双方页标记为只读**。64 位系统一个页表项 8 字节、4KB 一页：

```text
32GB 实例 = 8388608 页 × 8B ≈ 64MB 页表
```

复制这 64MB 页表就是主线程停顿的时间，**与页数（实例大小）近似线性，与 key 数量关系不大**。这个值就是 `INFO stats` 里的 `latest_fork_usec`，也是 RDB 唯一直接加到命令延迟上的部分。

### 2.2 COW 增量在 `used_memory` 之外

fork 后子进程只读遍历内存写 RDB；真正的复制发生在**父进程侧**：每条写命令修改共享页时，内核先复制该页给父进程。

```text
COW 增量 ≈ 被修改过的页数 × 4KB
上界 ≈ min(总内存, BGSAVE 持续期间写命令数 × 每次触达页数)
```

两个放大器：**大 key 的整体重写/删除**会扫过大量页；**dict 扩容与渐进式 rehash** 会一次搬动大量桶、把分散的页一次性踩脏。

致命点：**这部分内存在 `used_memory` 之外**。`INFO memory` 看不到 COW 复制出来的页，`maxmemory` 也不会因此触发淘汰。所以 COW 打爆内存时 Redis 自己一无所知，最后动手的是内核 OOM killer。这就是「`used_memory` 只涨 3GB、RSS 涨 5GB、进程被杀」的完整链路。

### 2.3 THP 把 4KB 变成 2MB（写放大 512 倍）

开启透明大页时，内核可能把 2MB 对齐内存合并成大页，COW 粒度随之从 4KB 变成 2MB：改 1 个字节也要复制 2MB。后果主要是**延迟尖刺**与内存快速攀升，高写入速率下 p99 直接起飞。

Redis 官方 `redis.conf`（7.2）对此有明确注释和默认配置：

```ini
# Usually the kernel Transparent Huge Pages control is set to "madvise" or
# "never" by default ... in which case this config has no effect. On systems
# in which it is set to "always", redis will attempt to disable it specifically
# for the redis process in order to avoid latency problems specifically with
# fork(2) and CoW.
disable-thp yes
```

> ⚠️ **两个常见误读**：① `disable-thp yes` 是**官方默认值**，但它只在内核 THP 为 `always` 时尝试为 Redis 进程禁用；内核为 `madvise`/`never` 时该配置无效果。② **不能只靠这一个配置项**：系统层仍应把 `/sys/kernel/mm/transparent_hugepage/enabled` 设为 `never`，两处都要做。

### 2.4 overcommit 决定 fork 能不能成功

`fork()` 需要内核承诺一块与父进程虚拟地址空间等大的内存。启发式 overcommit（默认 0）在内存紧张时会拒绝，Redis 侧表现为 `Can't fork: Cannot allocate memory`，随后 `stop-writes-on-bgsave-error yes` 把写入全部拒掉。

```ini
# redis.conf 官方默认值
stop-writes-on-bgsave-error yes
```

> 📌 `vm.overcommit_memory=1` 是运行 Redis 的**前置条件，不是优化项**。它允许内核超额承诺、保证 fork 成功；代价是「承诺了但不保证给」，OOM 风险被推迟到真正写内存时——而这正是 COW 场景本来就要面对的，所以必须配合内存水位余量（第 5 节）。

---

## 3. 🔎 取证：把「内核层」的证据补齐

```bash
# ① fork 停顿与 COW 量（注意 latest_fork_usec 在 stats 段，不在 persistence 段）
redis-cli INFO stats     | grep -E 'latest_fork_usec|total_forks'
redis-cli INFO persistence | grep -E 'rdb_last_cow_size|rdb_last_bgsave_status|rdb_changes_since_last_save|rdb_last_save_time|rdb_bgsave_in_progress|aof_last_cow_size'

# ② 内存：Redis 视角 vs 进程/容器视角（差距就是页表、COW、碎片、输出缓冲）
redis-cli INFO memory | grep -E 'used_memory:|used_memory_rss:|mem_fragmentation_ratio|maxmemory:'
ps -o pid,rss,vsz,cmd -p "$(pidof redis-server)"
cat /sys/fs/cgroup/memory.current 2>/dev/null || cat /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null

# ③ 延迟证据
redis-cli SLOWLOG GET 20
redis-cli LATENCY DOCTOR
redis-cli --latency-history -i 60

# ④ 内核层：THP、overcommit、OOM 记录
cat /sys/kernel/mm/transparent_hugepage/enabled
cat /proc/sys/vm/overcommit_memory
dmesg -T | grep -iE 'oom|killed process' | tail -20

# ⑤ 复制侧是否形成「全量同步 → 再 fork → 再 OOM」的循环
redis-cli INFO replication | grep -E 'role|master_repl_offset|slave0|sync_full|master_link_status'
redis-cli CONFIG GET repl-backlog-size
redis-cli CONFIG GET client-output-buffer-limit
```

### 判读表

| 现象 | 结论 |
| :--- | :--- |
| `latest_fork_usec` 与 p99 尖刺时间对齐 | fork 停顿实锤 |
| `rdb_last_cow_size` 接近实例内存的 20% 以上 | COW 压力过大，快照策略需调整 |
| `rdb_last_bgsave_status:err` 且写报 `MISCONF` | `stop-writes-on-bgsave-error` 生效，先查磁盘/权限 |
| `used_memory_rss` 远高于 `used_memory` 且容器 RSS 逼近 limit | COW / 页表 / 碎片在吃内存 |
| `dmesg` 出现 `Killed process ... (redis-server)` | OOM killer 实锤，不是 Redis 主动退出 |
| THP `enabled` 输出含 `[always]` | 写放大风险敞口 |
| `sync_full` 持续增长 + backlog 很小 | 全量同步循环，会反复触发 fork |

> ⚠️ **慢日志不一定能抓到 fork**：`SLOWLOG` 只记录命令执行时间，不含 fork 停顿与内核调度延迟。要结合 `LATENCY DOCTOR` 与 `latest_fork_usec` 一起看（见 [⑤ 场景一](/redis-troubleshooting)）。

---

## 4. 🚑 处置顺序

```text
1. 止血优先：若已发生 OOM 且缓存被清空 → 先给数据库限流/降级，防止回源压垮下游
2. 保现场（第 3 节全量快照），确认是「fork 停顿」还是「COW 撑爆内存」还是「磁盘满」
3. 分支处置：
   ├─ 磁盘满 / 权限 → 清盘、修权限，确认 rdb_last_bgsave_status 恢复 ok，写入自动放行
   ├─ fork 失败 → 检查 vm.overcommit_memory，改为 1（需评估主机整体内存水位）
   └─ COW / OOM → 降低写压力、错峰快照、关闭 THP、留内存余量（第 5 节）
4. 打破「选主 → 全量同步 → fork → OOM → 再选主」死亡螺旋：
   暂停自动故障转移（变更单批准）后，先扩容/降写压力，再恢复复制
5. 验证：latest_fork_usec 回落、RSS 回落、rdb_last_bgsave_status=ok、复制追平、p99 恢复
6. 复盘：为什么扩容没解决？（根因是内核层 COW，不是 Redis 数据集大小）
```

```bash
# 系统层两件事（需重启或按运维规范生效，先在预发验证）
# ① 关闭 THP
echo never > /sys/kernel/mm/transparent_hugepage/enabled
echo never > /sys/kernel/mm/transparent_hugepage/defrag
# ② 允许 overcommit
sysctl -w vm.overcommit_memory=1
# 持久化到 /etc/sysctl.conf 与 rc.local / systemd unit，避免重启失效
```

```bash
# 临时降低快照压力（按 RPO 评估，不要直接 save "" 一关了之）
redis-cli CONFIG GET save
redis-cli CONFIG SET save "3600 1 300 100"     # 放宽频率，示例值需按业务 RPO 定
# 或把持久化移到副本：主库关闭自动 RDB，由专用副本做快照（①⑥）
```

> ⚠️ **不要做的事**：
> - **不要只扩容容器 limit 就宣布修复**：COW 增量与写入速率、BGSAVE 持续时长正相关，下次高峰照样被打死（公开复盘里的典型二次事故）。
> - **不要在写高峰触发手工 `BGSAVE` / 全量同步**：等于主动制造 COW 峰值。
> - **不要把 `stop-writes-on-bgsave-error` 直接改成 `no` 来"恢复写入"**：它是在提醒数据没有落盘，关掉只会把故障藏起来（官方注释明确该默认值的用意）。
> - **不要直接 `cp` 正在写入的 `temp-<pid>.rdb`**：会得到半截文件；应等 `LASTSAVE` 变化后再拷贝。

---

## 5. 🛡️ 预防：容量、配置、监控三件套

### 容量水位（最关键）

| 项 | 建议 | 说明 |
| :--- | :--- | :--- |
| `maxmemory` | 物理内存 / 容器 limit 的 **60%~65%** | 给 COW 页、页表、碎片、客户端输出缓冲留余量 |
| 容器 memory limit | 至少 `maxmemory` 的 **1.4~1.5 倍** | 否则 OOM killer 会在 `maxmemory` 生效前先动手 |
| 单实例数据集 | 建议控制在 **50GB 以内** | fork 停顿与页数线性相关，参数消不掉 |
| RDB 盘吞吐 | 保证「文件大小 ÷ 可接受窗口」 | 盘慢 → BGSAVE 时间长 → COW 累积更多（正反馈） |

> 📌 **容器场景特别注意**：`maxmemory` 是 Redis 自己算的数据量，**不含** COW 复制页、页表、复制输出缓冲、客户端缓冲。容器 limit 贴着 `maxmemory` 设置，等于把 OOM 风险写进配置。

### 配置基线

```ini
# redis.conf（官方 7.2 默认值核对后按需调整）
disable-thp yes                    # 默认 yes；仅内核 THP=always 时生效
stop-writes-on-bgsave-error yes    # 默认 yes，不要随手关
save 3600 1 300 100               # 示例：按 RPO 与磁盘能力定，别照抄默认值
#  replication 侧避免全量同步循环（默认值核对）
#  repl-backlog-size 1mb            # 官方默认 1mb，偏小，生产按断连容忍窗口放大
#  client-output-buffer-limit replica 256mb 64mb 60   # 官方默认，别设低于 backlog
```

```ini
# /etc/sysctl.conf
vm.overcommit_memory = 1
# 低 swappiness，避免 Redis 内存被换出（swap 对 Redis 是灾难）
vm.swappiness = 1
```

> ⚠️ **`repl-backlog-size` 官方默认仅 `1mb`**，且**只有至少一个 replica 连接时才分配**（官方 `redis.conf` 注释）。生产应结合「允许断连时长 × 写入速率」放大；同时注意官方提醒：`client-output-buffer-limit replica` 不要设得比 backlog 还小，否则增量同步刚成功副本就被断开，反而触发新一轮全量同步与 fork。

### 监控告警（补进 [④ 监控告警建设](/redis-alerting)）

| 指标 | 建议阈值 | 含义 |
| :--- | :--- | :--- |
| `latest_fork_usec` | > 200ms 关注、> 500ms 告警 | fork 阻塞主线程时长 |
| `rdb_last_cow_size / used_memory` | > 20% 调整快照策略 | COW 压力 |
| `rdb_last_bgsave_status` | `err` 立即告警 | 同时意味着写可能已被拒 |
| `used_memory_rss / used_memory` | 持续 > 1.5 | 碎片 / COW / 页表开销 |
| 容器 `memory.usage / limit` | > 80% | OOM 前兆 |
| `sync_full` 增量 | 突增 | 全量同步循环 = 反复 fork |

### 备份有效性演练（[⑦ 巡检工作清单](/redis-inspection)）

定时 `BGSAVE` → 等 `LASTSAVE` 变化（rename 完成）后再拷贝，保留多份并用 `redis-check-rdb` 校验完整性；预发起空实例加载备份 RDB，记录「启动 → 可服务」耗时并核对 `DBSIZE`。⚠️ 直接 `cp` 正在写入的临时文件会得到半截数据；**没演练过的备份，只能算「有文件」**。

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 目的 | **主动复现 fork 停顿与 COW 增长**，验证容量模型与告警 | 只做防御与演练 |
| 复现方法 | 灌入 GB 级数据 → 开 THP=always → 持续写入 → 触发 BGSAVE，观察 `latest_fork_usec` 与 RSS | 禁止 |
| 配置变更 | 可随意试 `save`、THP、overcommit | 走变更单，先在预发验证，避免重启丢缓存 |
| 演练工具 | 可用 `DEBUG RELOAD` 强制从 RDB 重建 | 仅在隔离/预发实例执行 |
| 故障转移 | 可暂停自动切换做死亡螺旋演练 | 暂停自动故障转移须变更单 + 双人复核 |

```bash
# dev 复现（隔离环境；DEBUG 命令族生产禁用，部分云托管实例不开放）
redis-cli DEBUG POPULATE 2000000 && redis-cli BGSAVE
redis-cli INFO stats | grep latest_fork_usec
redis-cli INFO persistence | grep rdb_last_cow_size
```

> ⚠️ 造数据量按内存规模控制；生产禁用 `DEBUG` 命令族。

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □容器重启
现象：□延迟尖刺 □写入报 MISCONF □实例被 OOM 杀死 □全量同步循环 □缓存清空回源
现场留证：□INFO stats/persistence/memory □SLOWLOG □LATENCY DOCTOR □dmesg □容器事件 □监控截图
内核判读：THP enabled=______  vm.overcommit_memory=______  dmesg OOM □有 □无
指标：latest_fork_usec=______us  rdb_last_cow_size=______  used_memory=______  RSS=______  容器limit=______
       rdb_last_bgsave_status=______  sync_full=______
根因分类：□COW 撑爆内存 □THP 写放大 □fork 停顿 □磁盘满/权限 □overcommit 拒绝 fork
          □全量同步死亡螺旋 □容量水位不足
处置动作（按时间序）：1.限流/降级____ 2.保现场____ 3.清盘/修配置____ 4.关THP/overcommit____ 5.调整快照____
高危动作：□暂停自动故障转移 □修改内核参数 □CONFIG SET save □重启实例   批准人：______
验证：□latest_fork_usec 回落 □RSS 回落 □rdb_last_bgsave_status=ok □复制追平 □p99 恢复 □备份演练通过
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **把 RDB 当"后台任务"**：它是一次进程分裂 + 持续几十秒的页复制。
2. **只看 `used_memory` 判断内存安全**：COW 页在它之外，`maxmemory` 管不到。
3. **容器 limit 贴着 `maxmemory`**：OOM killer 会比淘汰先动手。
4. **以为 `disable-thp yes` 万事大吉**：官方注释明确内核为 `madvise`/`never` 时该配置无效果，系统层也要设。
5. **`stop-writes-on-bgsave-error` 改成 `no` 恢复写入**：把"数据没落盘"的告警关掉，故障被隐藏。
6. **扩容当根治**：不解决 COW 与写入速率的关系，同一时间照样复发。
7. **`client-output-buffer-limit replica` 设得比 `repl-backlog-size` 还小**：增量同步刚成功副本就被断，触发新一轮全量同步（官方明确该配置会被忽略/不合理）。
8. **`cp` 正在写的临时 RDB 文件**：得到半截数据；等 `LASTSAVE` 变化后再拷。
9. **生产跑 `DEBUG` 命令族 / `MONITOR` 长时间开着**：本身就会显著影响延迟。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| `disable-thp yes` 默认（内核 THP=`always` 时为进程禁用，避免 `fork(2)`/CoW 延迟）；`stop-writes-on-bgsave-error yes` 默认 | `redis.conf` 7.2 `KERNEL transparent hugepage CONTROL` / `SNAPSHOTTING` |
| `repl-backlog-size 1mb` 默认且仅在有 replica 连接时分配；`client-output-buffer-limit replica 256mb 64mb 60` 默认且不建议低于 backlog | `redis.conf` `REPLICATION` / `CLIENTS` |
| `min-replicas-to-write 0` / `min-replicas-max-lag 10` 默认（写保护见[第 3 篇](/redis-fault-splitbrain)） | `redis.conf` `REPLICATION` |
| `vm.overcommit_memory=1`、关闭 THP 的建议；`rdb_last_cow_size` / `rdb_last_bgsave_status` / `latest_fork_usec` 等 INFO 字段 | redis.io *Administration* / *Persistence* |

> 📌 **版本差异**：`disable-thp` 与 `rdb-save-incremental-fsync` 等配置项在不同分支的默认值/存在性有差异，`save` 默认策略在写密集实例上意味着高频快照；**以实际部署版本的 `redis.conf` 与 `CONFIG GET` 结果为准**。Redis 7 的 MP-AOF 目录结构见 [③ 日常操作速查](/redis-daily-ops)。`gh-ost`/`pt-*` 类工具与本文无关，本文涉及的 `redis-check-rdb` 为 Redis 官方随发行版提供的工具。
