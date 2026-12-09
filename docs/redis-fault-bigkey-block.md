# Redis 故障专项：大 Key 与 O(N) 命令卡死单线程实例

> **本文是「Redis 典型故障专项」第 2 篇**，也是 [⑤ 故障处理手册](/redis-troubleshooting) 场景四「大 key / 热 key」的执行层深挖。⑤ 给的是治理方向，本文回答一个更具体的问题：**线上已经有一个几百 MB 的 key，怎么在不弄挂实例的前提下把它清掉，以及为什么「删」这个动作本身会拖垮全实例**。
>
> 官方依据：Redis 官方 `redis.conf`（7.2 分支）`LAZY FREEING` 段原文与默认值，`UNLINK` / `DEL` / `SCAN` / `HSCAN` / `MEMORY USAGE` / `OBJECT ENCODING` / `FLUSHALL` 命令文档，redis.io *Latency* / *Administration*。文中案例形态取自公开技术复盘中反复出现的典型现象（6MB 秒杀 hash 打满单分片、`DEL` 大 key 阻塞数秒、批量 `UNLINK` 反触发 OOM），**配置默认值以官方 `redis.conf` 为准**。
>
> 相关阅读：[② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection) · 本系列 [第 1 篇：fork/COW 与 OOM](/redis-fault-fork-cow)

---

## 1. 🎬 故障现场：一条命令，全实例超时

```text
实例：单分片 Redis，商品详情缓存
T+0    运营在大促前把 4000 个秒杀 SKU 全量塞进一个 hash key（约 6MB）
T+1min 商品详情页 P99 从 45ms 飙到 1.8s，单分片 CPU 打满
       慢日志里全是 GET product:flashsale:items，单次 300ms+
T+3min 运维决定「把那个大 key 删掉」，执行 DEL
       → 同步释放 6MB 对象（含内部所有元素）期间，整个实例不处理任何其他命令
       → 所有客户端一起超时、重试，连接池排队，故障放大
T+...  改用 UNLINK 后主线程瞬时返回，但一次性批量删几百个 key，
       后台线程来不及回收，内存持续上涨，反而逼近 OOM
```

大 key 的"三宗罪"（公开复盘里高度一致）：

| 罪状 | 机理 | 表现 |
| :--- | :--- | :--- |
| **读写放大** | 6MB value 每次 `GET` 全量序列化 + 网络传输 + 客户端反序列化 | 服务端/客户端内存峰值双翻倍，网卡被打满，正常 key 排队 |
| **主线程阻塞** | Redis 单线程执行命令，`HGETALL` / `LRANGE 0 -1` / `DEL` 大 key 会占住线程 | QPS 再高也白搭，所有请求一起等 |
| **删除/过期集中** | `DEL` 同步释放对象内存；大量 key 同一时刻过期触发集中删除 | 周期性尖刺，与整点定时任务重合 |

> ⚠️ **先留证再动手**：导出 `SLOWLOG GET`、`LATENCY DOCTOR`、`INFO commandstats`、`INFO memory` 与大 key 清单。**不要一上来就 `DEL` 或 `FLUSHALL`**——这两步正是本故障的放大器。

---

## 2. 🔬 机理：单线程 + 同步释放 = 全实例停摆

### 2.1 DEL 是同步的，UNLINK 是异步的

Redis 删除 key 时要把对象内部所有元素逐个释放内存，这个过程在**主线程同步执行**。一个 500 万元素的 Hash，`DEL` 可能阻塞数秒。

官方 `redis.conf`（7.2）`LAZY FREEING` 段把这个机制写得很清楚：

```ini
# redis.conf 7.2 LAZY FREEING 段：官方注释说明「默认阻塞删除（等同 DEL），
# 可逐项改为非阻塞释放（等同 UNLINK）」。以下均为官方默认值：
lazyfree-lazy-eviction no
lazyfree-lazy-expire no
lazyfree-lazy-server-del no
replica-lazy-flush no
lazyfree-lazy-user-del no       # 让 DEL 表现得像 UNLINK
lazyfree-lazy-user-flush no     # FLUSHDB/FLUSHALL 等未传 SYNC|ASYNC 时的默认行为
```

> ⚠️ **最高频的错误认知**：官方 `redis.conf` 里 **`lazyfree-lazy-*` 系列默认全部是 `no`**（即默认仍是阻塞删除）。部分云托管 Redis 会把它们默认设为 `yes`，**自建版与托管版务必分别用 `CONFIG GET` 核对**，不要照抄博客里的"默认开启"。

| 命令 / 配置 | 行为 | 适用 |
| :--- | :--- | :--- |
| `DEL key` | 同步释放，大 key 会阻塞 | 小 key |
| `UNLINK key` | 从 keyspace 摘除后立即返回，内存交给后台线程释放 | **大 key 首选** |
| `FLUSHALL ASYNC` / `FLUSHDB ASYNC` | 显式异步清空 | 明确要清空且已批准 |
| `lazyfree-lazy-user-del yes` | 让 `DEL` 表现得像 `UNLINK` | 无法改造业务代码时的兜底 |
| `lazyfree-lazy-expire yes` | 过期删除异步化 | 大量 key 集中过期的实例 |
| `lazyfree-lazy-server-del yes` | `RENAME` 等隐式删除异步化 | 覆盖隐式删除路径 |
| `lazyfree-lazy-user-flush yes` | `FLUSHALL` 等默认异步 | 需评估，避免误判内存未释放 |

### 2.2 异步释放的代价（必须一起说清）

- **`used_memory` 不会立即下降**：内存由后台线程慢慢回收，监控上会看到「删了但内存没掉」，这是正常的，别误判成内存泄漏。
- **后台线程处理不过来会反噬**：一次性 `UNLINK` 几百个大 key，回收队列积压，RSS 持续上涨，反而可能触发 OOM（公开复盘里的典型二次事故）。**要限流分批删**。
- **从库也要执行同样的删除**：主库删完以为没事，从库同步删除同样会阻塞其读请求、拉大复制延迟。

### 2.3 O(N) 命令清单（生产禁用/限用）

```text
高危（全量遍历，禁止在线上跑）：KEYS *、SMEMBERS 大集合、HGETALL 大 hash、
                              LRANGE 0 -1 大 list、SORT 大集合、DEL 大 key
替代：SCAN / HSCAN / SSCAN / ZSCAN（游标分批）、UNLINK、MEMORY USAGE 抽样、
      --bigkeys / --memkeys（离线或低峰）、RDB 离线分析
```

> 📌 `--hotkeys` 依赖 **LFU 计数**，策略为 `allkeys-lru`/`noeviction` 时结果无效；`MONITOR` 会显著影响延迟，只允许低峰、开发实例、极短时间使用（见 [⑤ 场景四](/redis-troubleshooting)）。

---

## 3. 🔎 取证：先量化，再动手

```bash
# ① 慢日志与延迟事件（注意慢日志只算命令执行时间，不含网络 I/O）
redis-cli SLOWLOG GET 20
redis-cli LATENCY DOCTOR
redis-cli --latency-history -i 60

# ② 哪些命令在变多、变慢
redis-cli INFO commandstats | grep -E 'cmdstat_(get|hgetall|smembers|lrange|del|unlink|keys|sort|scan)'

# ③ 找大 key（低峰执行；大实例建议用 RDB 离线分析，避免 --bigkeys 遍历）
redis-cli --bigkeys
redis-cli --memkeys
redis-cli MEMORY USAGE product:flashsale:items
redis-cli OBJECT ENCODING product:flashsale:items

# ④ 内存与碎片
redis-cli INFO memory | grep -E 'used_memory:|used_memory_rss:|mem_fragmentation_ratio|maxmemory:'
redis-cli CONFIG GET maxmemory-policy

# ⑤ 过期风暴线索
redis-cli INFO stats | grep -E 'expired_keys|evicted_keys'
```

### 判读表

| 现象 | 结论 |
| :--- | :--- |
| 慢日志出现 `HGETALL`/`SMEMBERS`/`DEL`/`KEYS` 且耗时长 | O(N) 命令实锤 |
| `LATENCY DOCTOR` 提示 command 事件与慢日志时间对齐 | 主线程阻塞实锤 |
| 客户端 RT 高但慢日志干净 | 根因不在 Redis，去查网络/连接池（[⑤ 场景一](/redis-troubleshooting)） |
| `mem_fragmentation_ratio` 偏高（jemalloc 碎片） | 频繁更新/删除大 key 后 RSS 远高于数据量 |
| `expired_keys` 呈整点尖峰 | TTL 集中设置 → 过期删除阻塞 |
| 集群单节点 `used_memory` 明显高于其他节点 | 大 key 只能落在一个 slot/节点，倾斜实锤 |

> ⚠️ **`--bigkeys` 在从库跑也会阻塞读请求**（它遍历整个 keyspace）。生产建议低峰执行，或用备份 RDB 做离线分析，彻底不影响线上。

---

## 4. 🚑 安全清理 SOP（本文核心）

```text
1. 留证 + 评估：这个 key 还有没有业务在读？删除是否影响正在进行的活动？
2. 先限流/降级：清理期间降低写入与读压力，避免阻塞被放大
3. 选择清理方式（按对象类型）：
   ├─ 整个 key 可丢弃        → UNLINK（分批、限流，不要一次几百个）
   ├─ 只需删容器里部分元素   → HSCAN/SSCAN/ZSCAN 分批 + HDEL/SREM/ZREM
   └─ 必须保留但太大         → 拆分成多个子 key（读写侧同步改造）
4. 打开 lazyfree 四件套（先评估版本与影响，见第 5 节）
5. 打散 TTL，避免整点过期风暴
6. 验证：p99 回落、used_memory 逐步回落、从库延迟追平、无新增慢日志
7. 复盘：把大 key 纳入发布前检查与例行扫描
```

### 4.1 单个大 key：UNLINK 而非 DEL

```bash
redis-cli UNLINK product:flashsale:items   # ✅ 主线程瞬时返回，后台线程释放内存
# redis-cli DEL product:flashsale:items    # ❌ 同步释放，百万元素级阻塞数秒
redis-cli INFO memory | grep -E 'used_memory:|used_memory_rss:'   # 内存不会立刻回落，属正常
```

### 4.2 容器型大 key：渐进式分批删

```bash
# 示意：HSCAN 取小批 field → HDEL → 批间 sleep（生产先在预发验证 COUNT 与节奏）
KEY="product:flashsale:items"; CURSOR=0
while :; do
  OUT=$(redis-cli --raw HSCAN "$KEY" "$CURSOR" COUNT 100)
  CURSOR=$(printf '%s\n' "$OUT" | head -n1)
  FIELDS=$(printf '%s\n' "$OUT" | tail -n +2)
  [ -n "$FIELDS" ] && printf '%s\n' $FIELDS | xargs -r -n 50 redis-cli HDEL "$KEY"
  [ "$CURSOR" = "0" ] && break
  sleep 0.2
done
redis-cli UNLINK "$KEY"
```

> ⚠️ 这只是**运维侧的应急清理**，不是根治。业务侧必须改造：拆 key、分页读、压缩 value。脚本里 `COUNT` 只是建议值，实际返回数量不保证；**分批之间必须留间隔**，否则和一次性全量删没区别。

### 4.3 批量删除：限流是硬要求

```bash
# 正确示范：SCAN 游标遍历 → 每批最多 20 个 key → 批间 sleep → 观察 RSS 再继续
CURSOR=0
while :; do
  OUT=$(redis-cli --raw SCAN "$CURSOR" MATCH 'tmp:*' COUNT 100)
  CURSOR=$(printf '%s\n' "$OUT" | head -n1)
  KEYS=$(printf '%s\n' "$OUT" | tail -n +2)
  [ -n "$KEYS" ] && printf '%s\n' $KEYS | head -n 20 | xargs -r redis-cli UNLINK
  [ "$CURSOR" = "0" ] && break
  sleep 0.5
done
```

> ⚠️ **不要用 `KEYS 'tmp:*' | xargs UNLINK` 做批量删除**：`KEYS` 本身全量遍历先阻塞一轮，再一次性投递几百个异步释放任务，后台线程积压、RSS 上涨甚至 OOM。用 `SCAN` 游标 + 批间限流；`MATCH` 只做模式过滤，不减少遍历量。另外 `FLUSHALL`/`FLUSHDB` 是**不可逆清空**，纯缓存也不该由运维单方面决定（[⑤ 场景二](/redis-troubleshooting)）。

---

## 5. 🛡️ 预防：从「能删」到「不该产生」

### 配置基线（先核对版本默认值）

```ini
# redis.conf：官方 7.2 默认为 no，按需显式开启
lazyfree-lazy-eviction yes
lazyfree-lazy-expire yes
lazyfree-lazy-server-del yes
lazyfree-lazy-user-del yes      # 让 DEL 表现得像 UNLINK（无法改造代码时的兜底）
lazyfree-lazy-user-flush yes    # 需评估：FLUSHALL 等默认异步
```

```bash
# 用 CONFIG GET 核对实际值，不要假设托管版与自建版一致
redis-cli CONFIG GET 'lazyfree-lazy-*'
# 若需临时开启（重启后失效，须同步写入配置文件）
redis-cli CONFIG SET lazyfree-lazy-expire yes
```

> ⚠️ **开启后必须同步调整监控口径**：`used_memory` 会延迟回落，`evicted_keys`/`expired_keys` 的统计节奏也变化；不要因为"内存没降"就误判为泄漏并重启实例。

### 规范与巡检

| 层面 | 措施 |
| :--- | :--- |
| **业务规范** | 单 value 建议 ≤ 10KB；大对象拆成多个子 key；容器类分页读（`HSCAN`/`ZRANGE` 带范围），禁止全量 `HGETALL` |
| **TTL** | 基础过期时间加随机偏移（如 `3600 + random(0,300)`），把过期打散到几分钟窗口 |
| **命令治理** | 生产 `rename-command` 禁用/改名 `KEYS`、`FLUSHALL`、`FLUSHDB`（按安全规范评估） |
| **散列陷阱** | ⚠️ **hash tag 不能用来拆大 key**：`{tag}` 强制多个 key 落在同一 slot，反而加剧倾斜 |
| **例行扫描** | 低峰 `--bigkeys` / RDB 离线分析，输出 Top N 并跟踪趋势（[⑦ 巡检工作清单](/redis-inspection)） |
| **告警** | 慢日志出现 O(N) 命令、`LATENCY DOCTOR` command 事件、`expired_keys` 整点尖峰、单节点内存倾斜 |

```text
集群模式补充：一个 key 只对应一个 slot（CRC16(key) mod 16384），
一个 slot 只在一个主节点上 —— 加节点无法分摊单个热 key/大 key 的压力。
治理方向是拆 key + 本地缓存 + 多副本读，不是扩容分片（[⑥ 性能调优指南](/redis-tuning)）。
```

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 目的 | **主动造大 key 复现阻塞**，验证清理脚本与 lazyfree 效果 | 只做防御与低峰应急 |
| 复现 | `DEBUG POPULATE` / 灌入百万元素 Hash → 对比 `DEL` 与 `UNLINK` 的 p99 | 禁止 |
| 清理脚本 | 可反复跑、调 `COUNT` 与 sleep 节奏 | 先在预发验证，执行时留证 + 双人复核 |
| 配置变更 | 可随意改 `lazyfree-lazy-*` | 走变更单，同步写入配置文件避免重启失效 |
| 危险命令 | 可试 `FLUSHALL ASYNC` | `FLUSHALL`/`FLUSHDB` 一律变更单 + 审批 |

```bash
# dev 对比实验（隔离环境）
redis-cli DEBUG POPULATE 500000 flashsale:demo
redis-cli SLOWLOG RESET
redis-cli DEL flashsale:demo          # 观察 p99 与慢日志
redis-cli DEBUG POPULATE 500000 flashsale:demo
redis-cli SLOWLOG RESET
redis-cli UNLINK flashsale:demo       # 对比阻塞时长
redis-cli SLOWLOG GET 5
```

> ⚠️ `DEBUG` 命令族属调试用途，**生产禁用**；部分发行版/云托管实例不开放。

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □发布后
现象：P99 ____→____  慢日志命令 ______  单节点 CPU ____%  □客户端超时重试
现场留证：□SLOWLOG □LATENCY DOCTOR □INFO commandstats/memory □--bigkeys 报告 □监控截图
大 key 清单：key______ 类型______ 元素数______ MEMORY USAGE______B 所在节点______
根因分类：□全量读(HGETALL/SMEMBERS) □同步 DEL □KEYS/全量遍历 □集中过期 □单分片倾斜
          □hash tag 误用 □后台线程回收积压
处置：1.限流/降级____ 2.留证____ 3.UNLINK 分批(每批____个/间隔____s)____ 4.lazyfree 配置____
      5.TTL 打散____ 6.业务侧拆分/分页改造____
高危动作：□FLUSHALL/FLUSHDB □CONFIG SET lazyfree-* □rename-command □批量删除   批准人：______
验证：□p99 回落 □used_memory 逐步回落 □从库延迟追平 □无新增 O(N) 慢日志 □单节点内存趋衡
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **用 `DEL` 删大 key**：同步释放阻塞主线程，是「删」这个动作本身引发故障。
2. **以为 `UNLINK` 就万事大吉**：批量无脑 `UNLINK` 会让后台线程积压、RSS 上涨甚至 OOM，必须限流分批。
3. **用 `KEYS` 生成待删列表**：全量遍历先阻塞一轮，等于雪上加霜，改用 `SCAN`。
4. **照抄博客说 lazyfree 默认开启**：官方 `redis.conf` 7.2 里六个 `lazyfree-lazy-*` 默认全是 `no`，云托管版可能不同，务必 `CONFIG GET` 核对。
5. **开 lazyfree 后看到内存没降就重启**：异步回收有延迟，重启反而清空缓存放大回源。
6. **在从库跑 `--bigkeys`**：遍历 keyspace 同样阻塞从库读请求、拉大复制延迟。
7. **用 hash tag 拆大 key**：强制同 slot，倾斜更严重。
8. **TTL 统一设 3600**：整点过期删除集中爆发，形成周期性尖刺，要加随机偏移。
9. **只看服务端慢日志**：客户端 RT 高但慢日志干净时，根因在网络/连接池，别在 Redis 里继续找。
10. **删完不查从库**：主库删完从库仍要执行同样的删除，读延迟可能被拖几分钟。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 默认阻塞删除；`lazyfree-lazy-eviction/expire/server-del/user-del/user-flush`、`replica-lazy-flush` 默认均为 `no` | `redis.conf` 7.2 `LAZY FREEING` 段 |
| `DEL` 可通过 `lazyfree-lazy-user-del yes` 表现得像 `UNLINK` | 同上 |
| `FLUSHDB`/`FLUSHALL`/`SCRIPT FLUSH`/`FUNCTION FLUSH` 支持 `[SYNC\|ASYNC]` 参数 | 同上 |
| `UNLINK` 异步释放、`SCAN` 族游标遍历、`MEMORY USAGE`、`OBJECT ENCODING` | 对应命令文档 |
| `--bigkeys` / `--memkeys` / `--hotkeys`（依赖 LFU） | `redis-cli` 文档 |
| 慢日志不含网络 I/O、`MONITOR` 影响延迟 | redis.io *Latency* / *Administration* |

> 📌 **版本差异**：`lazyfree` 自 Redis 4.0 引入，`FUNCTION FLUSH` / `lazyfree-lazy-user-flush` 等后续版本才出现；`ziplist`→`listpack` 参数自 Redis 7 改名。**配置项是否存在、默认值以实际部署版本的 `redis.conf` 为准**。本文涉及的 `gh-ost`/`pt-*` 等为 MySQL 侧第三方工具，与 Redis 无关；`redis-cli --bigkeys` / `redis-check-*` 为 Redis 官方随发行版提供的工具。
