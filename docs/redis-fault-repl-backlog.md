# Redis 故障专项：主从反复全量同步（两个缓冲区被混为一谈）

> **本文是「Redis 典型故障专项」第 4 篇**，也是 [⑤ 故障处理手册](/redis-troubleshooting) 的单场景深化。前三篇讲 fork/COW、大 Key 阻塞、Sentinel 脑裂；本文讲一类「从库永远同步不完、主库周期性抖动」的故障：**复制积压缓冲区 + 副本输出缓冲区双杀**。
>
> 官方依据：redis.io《Replication》《redis.conf》与 `PSYNC replicationid offset` 命令文档（`repl-backlog-size` 默认 1mb、`repl-backlog-ttl` 3600、`client-output-buffer-limit replica 256mb 64mb 60`、`repl-diskless-sync` / `repl-diskless-sync-delay` 默认 5 秒、`replica-ignore-maxmemory` 默认 yes、Redis 4.0 起故障转移后的 secondary replication ID）。事故形态取自公开复盘里「反复 full resync」的典型案例，**参数默认值与语义以官方配置文件原文为准**。
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🎬 故障现场：从库一直「在同步」，主库一直抖

```text
T+0     网络例行切换，主从链路闪断约 90 秒
T+90s   从库重连，主库日志出现
        "Partial resynchronization request ... accepted" 消失，
        变成 "Full resync requested by replica" / "Unable to partial resync ... lack of backlog"
T+3min  主库 fork + 传 RDB，带宽被打满，业务 P99 延迟出现毛刺
T+8min  主库日志："Client ... scheduled to be closed ASAP for overcoming of output buffer limits"
        从库被主库主动断开 → 重连 → 又全量 → 又被断开，进入死循环
T+30min 从库始终没追上，读写分离读流量不敢切回；监控 sync_full 持续上涨
```

最迷惑人的地方：**运维第一反应是「`repl-backlog-size` 太小了」，调大之后确实好了几天，然后又在一次更长的抖动里复发**。因为真正把从库踢掉的是**另一个**缓冲区。

> ⚠️ **先留证再动手**：导出主从两端 `INFO replication`、主库日志中 `full resync` / `output buffer limits` 关键字、`CONFIG GET` 的输出与网络监控。不要急着 `CONFIG SET`，先把两类缓冲区分清。

---

## 2. 🔬 机理：两个缓冲区，两个完全不同的失败点

官方复制机制：从库用 `PSYNC replicationid offset` 请求续传；主库在**复制 ID 相同**且**请求的 offset 仍保留在 backlog 中**时，只补发缺失部分（partial resynchronization）；否则退回全量重同步（full resynchronization，传整个 RDB）。

| 缓冲区 | 位置 | 作用 | 满了/超了会怎样 |
| :--- | :--- | :--- | :--- |
| **repl_backlog_buffer** | 主库**全局一份**，环形 | 保存断连期间的命令历史，供 PSYNC 续传 | 未读部分被新写入覆盖 → 该从库只能全量 |
| **replication buffer**（副本输出缓冲） | 主库**每个从库一份** | 全量同步期间暂存「RDB 传输过程中新写入」的命令 | 超 `client-output-buffer-limit replica` 硬限制 → **主库主动断开该从库** |

### 官方默认值与判据

```text
repl-backlog-size            1mb        # 全局环形 backlog 大小
repl-backlog-ttl             3600       # 所有从库断开后 backlog 保留秒数
client-output-buffer-limit replica 256mb 64mb 60
    # 硬限制 256mb 立即断开；或持续 60 秒超过 64mb 软限制也断开
repl-diskless-sync-delay     5          # 等待更多从库一起传，别改成 0
replica-ignore-maxmemory     yes        # 从库默认忽略 maxmemory，由主库驱动淘汰
```

- `repl-backlog-size` 要覆盖的是「**断线时长 × 主库写入速率**」，不是「一秒的写入量」。写入 3MB/s、最长断连 90 秒时，1MB backlog 只能覆盖约 0.3 秒 —— 每次闪断都必然全量。
- 全量同步时主库要把整个 RDB 推给从库；**RDB 体积超过副本输出缓冲硬限制**，从库就会被反复踢掉，表现为「永远同步不完」。
- Redis 4.0 起，故障转移后被提升的从库仍能用**旧的 replication ID** 为原主库的副本提供部分同步；但**新 replication ID 必然不同**，因为「一个 ID + offset 只标识一个数据集」。
- 优雅 `SHUTDOWN`（带保存）会把 replication ID 与 offset 写进 RDB，重启后可 PSYNC；**通过 AOF 重启的副本无法进行部分同步**。

---

## 3. 🧭 三条日志，三种根因

| 日志关键字 | 指向 |
| :--- | :--- |
| `Unable to partial resync with replica for lack of backlog` | backlog 被覆盖 → 调 `repl-backlog-size` / 缩短断连时长 |
| `Partial resynchronization not possible (no cached master)` | 从库丢了缓存的 master 信息（重启/切换/改指向） |
| `scheduled to be closed ASAP for overcoming of output buffer limits` | **副本输出缓冲超限被主库踢掉** → 调 `replica` 类限制 / 先解决同步慢 |

> 只看第一条就调 backlog 是公开复盘里点名的高频误判：**第 2、3 条长得不一样，方向也不同**。

---

## 4. 🔎 四步取证

```bash
# ① 主库：backlog 与同步计数
redis-cli -h <HOST> -p <PORT> INFO replication | grep -E \
  'role|master_replid|master_repl_offset|repl_backlog|sync_full|sync_partial_ok|sync_partial_err|slave[0-9]'

# ② 从库：落后多少、链路是否 up
redis-cli -h <HOST> -p <PORT> INFO replication | grep -E \
  'role|master_link_status|master_repl_offset|slave_repl_offset|master_replid'

# ③ 配置核对（含输出缓冲与 diskless）
redis-cli -h <HOST> -p <PORT> CONFIG GET 'repl-backlog*'
redis-cli -h <HOST> -p <PORT> CONFIG GET 'client-output-buffer-limit'
redis-cli -h <HOST> -p <PORT> CONFIG GET 'repl-diskless*'

# ④ 谁在膨胀：按 omem 找副本连接
redis-cli -h <HOST> -p <PORT> CLIENT LIST | awk '{print $2, $6, $10}' | sort -k3 -nr | head
redis-cli -h <HOST> -p <PORT> INFO stats | grep -E 'instantaneous_input_kbps|total_net_input_bytes'
```

`sync_full` 只增不减、`sync_partial_err` 持续上涨，就是「反复全量」的量化证据。

---

## 5. 🛠️ 处置 SOP

| 步骤 | 动作 | 风险 |
| :--- | :--- | :--- |
| ① 留证 | 导出两端 `INFO replication`、日志关键字、`CONFIG GET`、网络拓扑 | 无 |
| ② 判型 | 按第 3 节三条日志判断是 backlog 覆盖还是输出缓冲超限 | 判错则越调越糟 |
| ③ 止血 A（超限型） | 临时放大 `client-output-buffer-limit replica <hard> <soft> <secs>` | **只是把问题推后**，必须配合 ④ |
| ④ 治本 A | 先解决「同步慢」：网络带宽、从库磁盘、`repl-diskless-sync yes`、`repl-diskless-load` | 单纯放大限制会掩盖根因 |
| ⑤ 止血 B（backlog 型） | 按公式放大 backlog：`断线秒数 × 写入速率 × 1.5`，`CONFIG SET` + `CONFIG REWRITE` | 按实例内存留余量 |
| ⑥ 治本 B | 查清断连原因（网络抖动 / `repl-timeout` 过小 / 从库重启方式），用 `SHUTDOWN` 优雅停机保留 replid | — |
| ⑦ 架构 | 多从库同时全量会形成复制风暴 → 改「主-从-从」级联复制 | 级联层数增加读延迟 |
| ⑧ 验证 | 观察 `sync_partial_ok` 上升、`sync_full` 停止增长、`master_link_status:up`、offset 差收敛 | — |

```text
backlog 估算（工程口径，非官方硬指标）：
  repl-backlog-size >= 最长预期断连(s) × 主库写入速率(B/s) × 1.5
```

### 不要做的事

- 不要只调 `repl-backlog-size` 就宣布修复——输出缓冲超限型会照样复发。
- 不要把 `repl-diskless-sync-delay` 改成 0：官方默认 5 秒是为了**聚合多个从库共用一次 RDB 传输**。
- 不要在有读流量时使用 `repl-diskless-load on-empty-db`：它会在加载 RDB 前清空从库数据，这几秒读请求会打到空库。
- 不要让从库 `maxmemory` 小于主库 `used_memory` 的合理余量：加载 RDB 时可能直接 OOM。

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| backlog | 可保持 1mb 主动复现 PSYNC 失败 | 按写入速率与最长断连评估，写入密集主库常需显著放大 |
| 全量同步 | 可随意 `DEBUG` 触发练手 | 避开业务高峰；大实例优先 diskless，先评估带宽 |
| 从库重启 | 怎么方便怎么来 | 用 `SHUTDOWN` 保留 replid/offset；避免 AOF 重启导致无法部分同步 |
| 级联复制 | 不必 | 从库数多时必做，否则一次抖动引发多从库同时全量 |

---

## 7. 📋 可填处置模板

```text
【事件】从库反复 full resync / 主库周期性抖动
时间：<YYYY-MM-DD HH:MM>  影响：<读写分离是否可用 / 延迟毛刺>
证据：
  主库 sync_full = <> / sync_partial_ok = <> / sync_partial_err = <>
  从库 master_link_status = <> / offset 差 = <>
  日志关键字 = <lack of backlog / output buffer limits / no cached master>
  主库写入速率 = <> B/s；最长断连 = <> s；RDB 体积 = <>
判型：[ ] backlog 覆盖   [ ] 副本输出缓冲超限   [ ] 从库丢失 master 缓存
处置：
  [ ] repl-backlog-size = <>（公式：<> × <> × 1.5）
  [ ] client-output-buffer-limit replica = <> <> <>
  [ ] repl-diskless-sync = <>；repl-diskless-load = <>
  [ ] 断连根因：<网络 / repl-timeout / 重启方式 / 从库磁盘>
  [ ] 级联复制调整：<从库挂接关系>
验证：
  [ ] sync_partial_ok 上升、sync_full 停止增长
  [ ] master_link_status:up 且 offset 差收敛到 <>
  [ ] 主库 P99 无同步毛刺
```

---

## 8. ⚠️ 常见坑

1. **把两个缓冲区当成一个**——backlog 是全局环形历史，replication buffer 是每从库的输出队列。
2. **只看 `lack of backlog` 就调参**——输出缓冲超限的日志是 `overcoming of output buffer limits`，方向完全不同。
3. **调大输出缓冲「治本」**——官方与社区都指出这只是把断连推后，同步慢的根因还在。
4. **`repl-diskless-sync-delay=0`**——失去多从库聚合传输的机会，反而更容易并发 fork。
5. **`on-empty-db` 加载时仍接着读流量**——加载到空库，业务读到「数据全没了」。
6. **从库 `maxmemory` 配得比主库小**——加载 RDB 阶段 OOM，看到的现象还是「同步不完」。
7. **AOF 方式重启后期待 PSYNC**——官方明确通过 AOF 重启的副本无法部分同步。
8. **忽略 `replica-ignore-maxmemory` 默认 yes**——从库默认不自行淘汰，需监控其内存可能超过 `maxmemory`。
9. **多从库全挂在主库上**——一次网络抖动触发复制风暴，主库反复 fork、带宽被 RDB 占满。

---

## 9. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| `PSYNC replicationid offset`、部分重同步判据 | redis.io《Replication》/ `PSYNC` 命令文档 | 2.8 起支持部分重同步 |
| `repl-backlog-size` 默认 1mb、`repl-backlog-ttl` 3600 | `redis.conf` 原文 | 不同发行版/托管服务默认值不同（Redis Software 另有按分片比例的 backlog 策略） |
| `client-output-buffer-limit replica 256mb 64mb 60` | `redis.conf` 原文 | 硬/软限制语义以版本配置注释为准 |
| `repl-diskless-sync` / `repl-diskless-sync-delay 5` | `redis.conf` 原文 | 6.2+ 才有 `repl-diskless-load` 的 `swapdb` 等取值 |
| 4.0 起故障转移后可用旧 replication ID 部分同步；AOF 重启不行 | redis.io《Replication》 | 新主库的新 ID 必然不同 |
| `SHUTDOWN` 保存 replid/offset 到 RDB | redis.io《Replication》 | 未保存的强制重启不适用 |
| `replica-ignore-maxmemory` 默认 yes | redis.io《Replication》 | 可写副本场景需显式评估 |

> 文中「写入 3MB/s、断连 90 秒、RDB 2GB」等为公开复盘中的典型量级，用于说明估算方法，不代表固定阈值。所有主机、端口、口令均用占位符，口令从环境变量或密钥系统注入；具体参数默认值请以实际 Redis 版本的 `redis.conf` 与官方手册核对。
