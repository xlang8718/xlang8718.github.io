# Redis 故障专项：一个热 Key 把单分片 CPU 打到 100%

> **本文是「Redis 典型故障专项」第 5 篇**，也是 [⑥ 性能调优指南](/redis-tuning) 的单场景深化。第 2 篇讲的是「**大 Key**（体积大）导致单次命令阻塞」，本文讲的是「**热 Key**（访问量集中）导致单分片过载」——两者表现相似，但排查工具与治理路径完全不同。
>
> 官方依据：redis.io《redis-cli --hotkeys》《OBJECT FREQ》《CLUSTER KEYSLOT》《CLIENT TRACKING》与 `redis.conf` 的 LFU 相关参数（`maxmemory-policy` 的 `allkeys-lfu` / `volatile-lfu`、`lfu-log-factor`、`lfu-decay-time`）、`SLOWLOG` / `MEMORY USAGE` / `UNLINK` 命令文档。事故形态取自公开复盘的爆款商品详情页案例与 Redis 官方支持文档《Hot Key Imbalance Overloading a Shard》，**`--hotkeys` 的 LFU 前提与计数语义以官方为准**。
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🎬 故障现场：六个分片，只有一个在燃烧

```text
T+0     运营把一款爆款商品放到首页第一屏
T+2min  监控：Redis Cluster 六个分片中，分片 3 的 CPU 持续 100%，
        其余五个分片 CPU 20% 左右；出网带宽接近网卡上限
T+5min  业务 P99 从 2ms 涨到 800ms，但 SLOWLOG 里全在 1ms 以内
        —— 没有 KEYS、没有 HGETALL 大对象、没有 Lua 长脚本
T+8min  INFO clients 的 connected_clients 稳定，连接池没有打满
T+10min 定位：item:detail:<商品ID> 这一个 hash 被每秒数万次读取，
        value 接近 300KB，代码用 HGETALL 拉全量 → 热 Key + 大 Key 叠加
```

最迷惑人的地方：**慢查询、连接数、大命令三个常见嫌疑全被排除，CPU 却是满的**。因为瓶颈不在「单条命令慢」，而在「同一个 key 的 QPS 压在同一个槽/同一个分片上」。

```text
Cluster 中一个 key → CRC16 → 固定一个 slot → 固定一个分片
        ↓
该 key 的 QPS 是其他 key 的百倍 → 该分片 CPU/网卡先到顶
        ↓
其他分片空闲，扩容整体分片数也未必解决（key 仍落在同一槽）
```

> ⚠️ **先排除再定位**：先确认不是慢查询（`SLOWLOG GET`）、不是连接数（`INFO clients`）、不是单条 O(N) 命令；剩下的高概率就是访问倾斜。

---

## 2. 🔬 机理：`--hotkeys` 有一个硬前提

### 2.1 LFU 计数是 `--hotkeys` 的数据来源

`redis-cli --hotkeys` 依赖 **LFU（Least Frequently Used）淘汰策略的访问频率计数器**，因此：

```bash
# 只有这两种策略下 --hotkeys 才可用
CONFIG GET maxmemory-policy
# 应为 allkeys-lfu 或 volatile-lfu

# 单 key 的频率计数
OBJECT FREQ <key>
```

官方语义要点：

- LFU 计数是**对数型**且会随时间**衰减**（`lfu-log-factor` 默认 10、`lfu-decay-time` 默认 1，单位分钟级），**不是绝对访问次数**。
- 改 `maxmemory-policy` 会改变**淘汰行为**：若原策略是 `volatile-*` 或 `noeviction`，临时切成 `allkeys-lfu` 可能淘汰**没有 TTL 的 key**——这是生产上真实的次生事故。
- 切换策略后需要一段时间流量才能让 LFU 计数有意义；分析完应**还原原策略**。
- `--hotkeys` 是对整个 keyspace 采样，数据量大时很慢，且是「历史累计」视角，**未必等于当前热点**。

### 2.2 生产上更可靠的实时手段

| 手段 | 代价 | 适用 |
| :--- | :--- | :--- |
| 客户端 SDK 固定窗口计数（如每 10 秒统计各 key 调用次数） | 几乎零成本 | **首选**，能画出「哪个 key、哪几个实例、涨了多少」 |
| `MONITOR` 短时采样 | **显著降低吞吐** | 仅短时、低峰、有明确止损时间 |
| `SLOWLOG GET` | 低 | 排除慢命令，不能直接定位热 Key |
| `CLIENT TRACKING` | 低 | 面向客户端缓存，用于治理而非定位 |

### 2.3 热 Key 与大 Key 叠加才致命

单个 300KB 的 value + 每秒两万次 `HGETALL` ≈ 出流量 6GB/s：网卡和 CPU 双双打满。**热 Key 单独出现或大 Key 单独出现都未必致命，凑在一起就是灾难**——这也是为什么第 2 篇（大 Key）与本文要分开看、又要一起排查。

---

## 3. 🧭 定位四步法

```bash
# ① 先排除三个常见误判
redis-cli -c SLOWLOG GET 100
redis-cli -c INFO clients | grep connected_clients
redis-cli -c INFO commandstats | grep -E 'cmdstat_(keys|hgetall|smembers|lrange)'

# ② 记录原策略后再临时切 LFU，采样热 Key
redis-cli -c CONFIG GET maxmemory-policy          # 记下原值
redis-cli -c CONFIG SET maxmemory-policy allkeys-lfu
redis-cli -c --hotkeys -i 0.01                    # -i 采样间隔，降低影响
redis-cli -c OBJECT FREQ <candidate_key>
redis-cli -c CONFIG SET maxmemory-policy <原策略>  # 必须还原

# ③ 确认它落在哪个槽 / 哪个分片
redis-cli -c CLUSTER KEYSLOT <key>
redis-cli -c CLUSTER COUNTKEYSINSLOT <slot>

# ④ 看清 value 体积（是否叠加了大 Key）
redis-cli -c MEMORY USAGE <key>
redis-cli -c --bigkeys -i 0.01
```

> ⚠️ 第 ② 步的 `CONFIG SET maxmemory-policy` 是**有副作用的生产操作**，必须先记录原值、评估 `maxmemory` 与无 TTL key 的风险，并在采样完成后立刻还原。

---

## 4. 🛠️ 处置 SOP：按投入产出排序

| 顺序 | 动作 | 说明 |
| :--- | :--- | :--- |
| ① 止血 | 热点接口**单机限流 + 兜底数据**（返回本地缓存/默认值） | 最快保护 Redis 与后端 |
| ② 止血 | 给热 Key 加**本地缓存**（进程内，短 TTL） | 短 TTL 避免多实例长时间不一致 |
| ③ 拆大 | 拆 value：只取需要的字段（`HMGET` 代替 `HGETALL`）、压缩、按字段分 key | 同时解掉大 Key 叠加 |
| ④ 拆热 | 加随机后缀把单 key 复制成 N 份，读随机选一份、写全部更新 | 读写一致性需补偿/对账 |
| ⑤ 分摊 | 读流量路由到多个从节点（读写分离） | 从库有复制延迟，**不适合强一致读** |
| ⑥ 长期 | 客户端缓存（`CLIENT TRACKING`）+ 客户端埋点常态化 | 从「救火」变「可观测」 |
| ⑦ 验证 | 分片 CPU/带宽是否均衡、`SLOWLOG` 无新增、业务 P99 回落 | — |

### 不要做的事

- **不要用 `KEYS *` 找热 Key**：全量遍历阻塞主线程，一律 `SCAN` / `--hotkeys` / `--bigkeys` 并加 `-i` 休眠。
- **不要长期开 `MONITOR`**：官方与社区都强调它会显著拖慢吞吐。
- **不要把 `{}` hash tag 当「打散负载」用**：hash tag 是强制多 key 落在**同一槽**，过度使用恰恰制造热分片。
- **不要把 `allkeys-lfu` 长期留着**：采样完还原策略，否则淘汰行为已经变了。
- **不要只做「槽迁移 / 加分片」**：热 Key 仍映射到同一个槽，迁移只是把热点挪到另一台机器。

---

## 5. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 造热点 | 用压测脚本对单 key 打高 QPS，验证分片倾斜与限流 | 禁止在线上制造热点，只做只读观测 |
| 切 LFU 策略 | 可随意切换练手 | 需变更评审：记录原值、评估无 TTL key 淘汰风险、限时还原 |
| `MONITOR` | 可短时开 | 原则上不开，必须开则限定秒数与低峰 |
| 本地缓存 TTL | 可设长便于观察 | 短 TTL（秒级）+ 更新失效机制，防止长期不一致 |
| 拆分 key | 单实例即可验证 | 读写路径都要改，写多副本需失败补偿与对账 |

---

## 6. 📋 可填处置模板

```text
【事件】单分片 CPU 100% / 热 Key
时间：<YYYY-MM-DD HH:MM>  影响：<分片编号 / P99 / 出网带宽>
排除：
  [ ] SLOWLOG 无慢命令  [ ] connected_clients 稳定  [ ] 无 O(N) 大命令
定位：
  原 maxmemory-policy = <>；临时切换 = allkeys-lfu；还原时间 = <>
  --hotkeys Top1 = <>；OBJECT FREQ = <>
  CLUSTER KEYSLOT = <> / COUNTKEYSINSLOT = <>
  MEMORY USAGE = <>（是否叠加大 Key：<>）
处置：
  [ ] 单机限流阈值 <>；兜底数据 <>
  [ ] 本地缓存 TTL = <> s
  [ ] HGETALL -> HMGET，字段 = <>
  [ ] 随机后缀份数 N = <>；写补偿/对账方案 <>
  [ ] 读写分离读流量比例 <>
验证：
  [ ] 各分片 CPU 极差 < <>%
  [ ] 出网带宽回落 <>；P99 = <>
  [ ] maxmemory-policy 已还原为 <>
```

---

## 7. ⚠️ 常见坑

1. **`--hotkeys` 没切 LFU 策略就跑**——返回空或误导性结果，官方明确依赖 `*-lfu` 策略。
2. **把 LFU 计数当绝对 QPS**——它是对数计数且随时间衰减，只能排序不能当量。
3. **切 `allkeys-lfu` 不还原**——无 TTL 的 key 可能被淘汰，次生事故比热 Key 更严重。
4. **只看历史累计不看实时**——`--hotkeys` 是采样视角，突发热点要靠客户端埋点。
5. **用 hash tag 想「分散」**——实际是把更多 key 捆到同一槽，加剧倾斜。
6. **拆分后还想用 `{}` 做跨副本原子操作**——加了随机后缀就无法再用同一 tag，秒杀扣减类原子性要移到 Lua 或数据库层。
7. **写多副本不补偿**——读随机分片、写全部分片时任一分片失败都会造成数据偏差。
8. **只做从库读写分离**——有复制延迟，强一致读场景会读到旧值。
9. **忽略 `DEL` 大 Key**——治理大 Key 时应使用 `UNLINK` 异步释放，低版本用 `HSCAN` 分批删。

---

## 8. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| `--hotkeys` 基于 LFU 计数，需 `*-lfu` 策略 | redis.io redis-cli / `OBJECT FREQ` 文档 | 切换策略会改变淘汰行为 |
| LFU 计数对数型、可衰减（`lfu-log-factor` / `lfu-decay-time`） | `redis.conf` 注释与官方 LFU 说明 | 不是绝对访问次数 |
| Cluster 单 key 固定映射到单槽，`KEYSLOT` / `COUNTKEYSINSLOT` | redis.io《Redis Cluster Specification》/ 命令文档 | 槽重平衡不能解决单 key 热点 |
| hash tag 强制同槽 | 《Redis Cluster Specification》 | 用于 co-locate，不用于打散 |
| `MONITOR` 有显著吞吐开销 | 官方命令文档 | 生产仅短时采样 |
| `CLIENT TRACKING` 支持客户端缓存 | 官方命令文档 | Redis 6.0+ |
| `UNLINK` 异步删除、`MEMORY USAGE` | 官方命令文档 | 4.0+ / 4.0+ |

> 文中「300KB value、每秒两万次、出流量 6GB/s」为公开复盘中的典型量级，用于说明热 Key 与大 Key 的叠加效应，不代表固定阈值。所有 key 名、主机、端口均为占位示意；具体策略名、LFU 参数默认值请以实际 Redis 版本的 `redis.conf` 与官方手册核对。
