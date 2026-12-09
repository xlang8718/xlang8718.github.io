# ⑦ Redis 巡检工作清单

> **本文是「Redis」运维系列的第 ⑦ 篇**，把故障前置为预防：日/周/月三级清单 + 只读巡检脚本 + 备份有效性验证 + 故障演练。重点盯**告警覆盖不到的慢变量**：内存增长趋势、碎片、备份是否真的成功、配置漂移、证书与版本。配套 [④ 监控告警建设](/redis-alerting)、[⑤ 故障处理手册](/redis-troubleshooting)。
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [⑥ 性能调优指南](/redis-tuning)

---

## 1. 🗓️ 三级巡检设计

| 频次 | 目标 | 形式 | 耗时 |
| :--- | :--- | :--- | :--- |
| **日检** | 抓"今天可能出事"的信号 | 只读脚本 + 告警复核 | <10 min |
| **周检** | 抓趋势（内存、命中率、大 key、配置漂移） | 看板 + 人工判读 | 20~30 min |
| **月检** | 抓结构性风险（备份恢复、切换演练、版本/权限） | 评审 + 演练 | 半天 |

---

## 2. ☀️ 日检清单

| # | 检查项 | 命令 / 指标 | 合格判据 |
| :--- | :--- | :--- | :--- |
| 1 | 存活 | `PING` | 返回 `PONG` |
| 2 | 内存水位 | `INFO memory`：`used_memory / maxmemory` | < 80% |
| 3 | 驱逐 | `INFO stats`：`evicted_keys` 增量 | 纯缓存可容忍；**持久化实例必须为 0** |
| 4 | 碎片率 | `mem_fragmentation_ratio` | 大内存实例 < 1.5（小数据集需放宽） |
| 5 | 命中率 | `keyspace_hits/misses` 速率 | 不低于业务基线 |
| 6 | 连接 | `connected_clients / maxclients`、`blocked_clients` | < 80%、无异常阻塞 |
| 7 | 慢命令 | `SLOWLOG GET 20`、新增条目 | 无超过阈值的 O(N) 命令 |
| 8 | 复制 | 主/副本 `INFO replication` | `master_link_status:up`、偏移差稳定 |
| 9 | 持久化 | `rdb_last_bgsave_status`、`aof_last_write_status` | 均 `ok`，上次快照距今天数合理 |
| 10 | 集群 | `cluster_state`（Cluster 形态） | `ok`、槽全覆盖 |
| 11 | 未处理告警 | 值班系统 | P1/P2 无遗留 |

### 可落地巡检脚本（只读）

```bash
#!/usr/bin/env bash
# redis_daily_check.sh —— 只读巡检，不做任何写操作
# 依赖：REDISCLI_AUTH 由密钥系统注入；HOST / PORT / MODE 按环境设置
set -euo pipefail
HOST="${REDIS_HOST:-10.0.0.11}"
PORT="${REDIS_PORT:-6379}"
MODE="${REDIS_MODE:-sentinel}"     # standalone | sentinel | cluster
CLI=(redis-cli -h "$HOST" -p "$PORT")
OUT="/var/log/redis-inspection/daily-$(date +%F).log"
mkdir -p "$(dirname "$OUT")"
exec > >(tee -a "$OUT") 2>&1

echo "=== Redis 日检 $(date '+%F %T') host=$HOST:$PORT mode=$MODE ==="
echo "--- 存活 ---";        "${CLI[@]}" PING
echo "--- 内存 ---";        "${CLI[@]}" INFO memory  | grep -E 'used_memory:|used_memory_rss:|maxmemory:|mem_fragmentation_ratio:'
echo "--- 命中/驱逐 ---";   "${CLI[@]}" INFO stats   | grep -E 'keyspace_hits:|keyspace_misses:|evicted_keys:|expired_keys:|rejected_connections:'
echo "--- 连接 ---";        "${CLI[@]}" INFO clients | grep -E 'connected_clients:|blocked_clients:'
echo "--- 复制 ---";        "${CLI[@]}" INFO replication | grep -E 'role:|connected_slaves:|master_link_status:|master_repl_offset:|master_link_down_since:'
echo "--- 持久化 ---";      "${CLI[@]}" INFO persistence | grep -E 'rdb_last_save_time:|rdb_last_bgsave_status:|aof_last_write_status:|aof_rewrite_in_progress:|latest_fork_usec:'
echo "--- 慢日志（最近 5 条）---"; "${CLI[@]}" SLOWLOG GET 5

if [ "$MODE" = "sentinel" ]; then
  echo "--- Sentinel ---"; redis-cli -h "$HOST" -p 26379 SENTINEL MASTER mymaster | head -20
fi
if [ "$MODE" = "cluster" ]; then
  echo "--- Cluster ---"; "${CLI[@]}" -c CLUSTER INFO | grep -E 'cluster_state|cluster_slots_ok|cluster_slots_fail'
  redis-cli --cluster check "$HOST:$PORT" | tail -5
fi

echo "=== 日检结束，异常项请转 ⑤ 故障处置流程 ==="
```

> 📌 脚本**只做只读检查**：不放 `FLUSH*`、`DEL`、`REPLICAOF`、`reshard`、`CONFIG SET`。输出归档便于趋势对比，脚本本身纳入 Git 管理。巡检账号用只读 ACL。

---

## 3. 📅 周检清单

| # | 检查项 | 方法 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | 内存增长趋势 | 7 日 `used_memory` 曲线 | 推算逼近 `maxmemory` 的天数，提前扩容或治理 |
| 2 | 大 key / 热 key | `redis-cli --bigkeys`、`--memkeys`、必要时切 LFU 后 `--hotkeys` | 新业务上线引入的大 key |
| 3 | 命中率趋势 | 按实例看板 | 缓慢下滑常是键变更或穿透（⑤） |
| 4 | **配置漂移** | `CONFIG GET maxmemory-policy / appendfsync / save` 比对基线 | 故障期临时改的驱逐策略是否忘了改回（⑤⑥） |
| 5 | key TTL 健康 | `--scan` 抽样统计无 TTL 的 key 比例 | 未设过期导致内存只增不减（②） |
| 6 | 复制偏移差 | 主从 `master_repl_offset` 对比 | 持续增大 → 全量同步风险 |
| 7 | 备份文件 | RDB/AOF 目录大小、时间戳、落盘到独立故障域 | Redis 7 需完整 `appendonlydir` |
| 8 | 告警有效性 | 复核近 7 天触发与响应 | 误报规则、未响应告警 |
| 9 | 证书与账号 | TLS 证书剩余有效期、ACL 清单 | 临期证书、离职账号、过宽授权 |

> ⚠️ **配置漂移是周检最有价值的一项**：处置 OOM 时临时把策略改成 `allkeys-lru`、把 `maxmemory` 调大，若不回写基线，持久化实例会长期处于"合法丢数据"状态。

---

## 4. 🗓️ 月检清单

| # | 检查项 | 判据 |
| :--- | :--- | :--- |
| 1 | **备份恢复演练** | 在隔离环境完整恢复 RDB + MP-AOF 目录，抽样校验 key 数量与业务样本 |
| 2 | **故障切换演练** | Sentinel 手动 `SENTINEL FAILOVER` / Cluster 副本 `CLUSTER FAILOVER`，验证**应用实际恢复时间** |
| 3 | 内存打满演练 | 测试实例逼近 `maxmemory`，验证 P1 告警与业务降级是否符合预期 |
| 4 | 版本与 EOL | 所用版本仍在支持期；6.x→7.x 核对 `ziplist` → `listpack` 参数改名（⑥） |
| 5 | 配置与拓扑备份 | `redis.conf`、`sentinel.conf`、ACL、Cluster 槽分配方案纳入 GitOps |
| 6 | 主机内核复核 | THP 关闭、`overcommit_memory=1`、swappiness、文件句柄（①⑥） |
| 7 | 容量与成本 | 冷数据治理、过期策略、实例是否可以合并/拆分 |
| 8 | 文档与预案 | ①~⑦ 链接、变更单模板、回滚预案与实际配置一致 |

> 📌 **备份不等于能恢复**。Redis 7 的 MP-AOF 是多文件目录，Cluster 是多分片且没有全局一致快照（①）——这两点必须在演练中真实走一遍，否则灾备方案只是纸面文档。

---

## 5. 🔁 异常闭环路径

```text
巡检发现异常
  → 定级（P1 立即 / P2 当班 / P3 计划）
  → 现场留证（INFO 全量、SLOWLOG、LATENCY、备份快照）
  → 转 ⑤ 故障处理手册定位根因
  → 处置 + 验证（内存回落、命中率恢复、复制追平、cluster ok、业务确认）
  → 回写：巡检基线 / 告警阈值(④) / 配置管理平台 / 复盘改进项
  → 下周期复核改进项是否真正落地
```

| 异常 | 闭环判据 |
| :--- | :--- |
| 内存水位高 | 回落到 70% 以下且 7 日趋势不再上扬 |
| 驱逐非预期 | 策略与实例用途重新对齐，配置已回写基线 |
| 复制偏移差 | 稳定收敛、无反复全量同步 |
| 备份失败 | 重新成功执行并完成一次隔离恢复 |
| 证书临期 | 轮换完成并验证客户端连通 |
| 大 key | 已拆分或下线，`--bigkeys` 复核通过 |

---

## 6. 📊 巡检报告模板（可填写）

```text
巡检周期：□日 □周 □月   日期：____-__-__   实例：____________
形态：□主从+Sentinel □Cluster   用途：□缓存 □持久化数据   版本：________
执行/复核：________ / ________

【日检】PING □  内存水位 ____%  碎片率 ____  命中率 ____%
        驱逐增量 ____  连接 ____/____  慢命令 ____ 条
        复制 □up □down 偏移差 ____  BGSAVE □ok  AOF □ok  cluster_state ____

【周检】7 日内存增长 ____%  大 key TOP：________  无 TTL key 占比 ____%
        配置漂移项：________________  告警误报 ____ 条  证书剩余 ____ 天

【月检】恢复演练 □通过 □需整改   切换演练 □通过（应用恢复 ____ s）
        THP/overcommit □符合基线   配置入 GitOps □是   版本支持期 □在期内

异常与处置：____________________________________________
改进项 / 负责人 / 截止：________________________________
结论：□巡检通过 □带风险运行（说明：____________）
```

---

## 7. 🕳️ 常见坑速查

1. **巡检脚本带写操作**：一次误 `FLUSHDB` 比不巡检危险得多。
2. **只看 `INFO memory` 不看趋势**：慢变量被漏掉，直到 OOM 才报警。
3. **把告警当巡检**：配置漂移、证书、备份有效性、演练没人管。
4. **只备份不演练**：Redis 7 MP-AOF 目录、Cluster 多分片恢复都会在这里翻车。
5. **临时配置不留痕**：`allkeys-lru` 长期挂在持久化实例上（⑤⑥）。
6. **Cluster 只巡检单节点**：必须核对 `cluster_state` 与 16384 槽全覆盖。
7. **巡检结论无复核人**：一人自查自签，风险长期挂账。
