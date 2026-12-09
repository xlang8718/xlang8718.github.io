# ④ Redis 监控告警建设

> **本文是「Redis」运维系列的第 ④ 篇**，把 `INFO`、慢日志、延迟框架与 redis_exporter 串成可落地的指标体系。Redis 的致命故障往往不是"挂了"，而是**内存悄悄逼近上限、命中率缓慢下滑、延迟偶发尖刺**。依据 Redis 官方 INFO / SLOWLOG / LATENCY / Key eviction 文档。
>
> 参考：[Redis INFO 命令](https://redis.io/docs/latest/commands/info/) · [Key eviction](https://redis.io/docs/latest/develop/reference/eviction/) · [Redis 可观测性数据点](https://redis.io/learn/operate/redis-at-scale/observability/data-points-in-redis/)
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection)

---

## 1. 🧭 指标分层

| 层 | 关注点 | 核心字段（`INFO` 段） |
| :--- | :--- | :--- |
| **内存** | 水位、碎片、驱逐 | `used_memory`、`used_memory_rss`、`mem_fragmentation_ratio`、`maxmemory`、`mem_not_counted_for_evict`（`memory`） |
| **命中/吞吐** | 缓存是否还有效 | `keyspace_hits`、`keyspace_misses`、`evicted_keys`、`expired_keys`、`instantaneous_ops_per_sec`（`stats`） |
| **连接** | 泄漏与拒绝 | `connected_clients`、`blocked_clients`、`rejected_connections`（`clients`/`stats`） |
| **延迟** | 尖刺与慢命令 | `SLOWLOG`、`LATENCY DOCTOR`、`--latency-history`、`latest_fork_usec` |
| **复制** | 副本存活与偏移差 | `role`、`connected_slaves`、`master_link_down_since`、`master_last_io_seconds_ago`、`master_repl_offset`（`replication`） |
| **持久化** | 备份是否真的成功 | `rdb_last_save_time`、`rdb_last_bgsave_status`、`aof_last_write_status`、`aof_rewrite_in_progress`（`persistence`） |
| **Cluster** | 槽覆盖与状态 | `cluster_state`、`cluster_slots_ok`、`cluster_slots_fail`、`cluster_slots_pfail` |
| **主机** | fork/swap/THP | iowait、内存、swap 使用、`used_cpu_sys` |

---

## 2. 📡 采集方案

```yaml
# Prometheus 抓取 redis_exporter（社区组件，非 Redis 官方产品）
scrape_configs:
  - job_name: redis
    static_configs:
      - targets: ['redis-exporter.example.com:9121']
    relabel_configs:
      - source_labels: [__address__]
        target_label: instance
```

```bash
# 无 Exporter 时的轻量补充：定时采集 INFO 关键段并落盘（只读）
redis-cli INFO stats  > /var/log/redis-metrics/stats-$(date +%s).txt
redis-cli INFO memory >> /var/log/redis-metrics/stats-$(date +%s).txt
redis-cli SLOWLOG GET 20
```

> 📌 `redis_exporter` 是社区项目，指标名随版本变化；上线后 `curl <exporter>/metrics | grep redis_` 逐项核对。**慢日志与延迟事件不在标准 INFO 指标里**，需单独采集 `SLOWLOG GET`（用条目 ID 做增量，避免重复告警）或 `LATENCY HISTOGRAM`。

---

## 3. 🎯 核心指标与判据

| 指标 | 计算 / 判据 | 告警级别 |
| :--- | :--- | :--- |
| **内存使用率** | `used_memory / maxmemory` > 0.8 持续 10min | P1 |
| **驱逐** | `rate(evicted_keys[5m]) > 0` 且业务非纯缓存 | P1 |
| **写入报错（OOM）** | `noeviction` 策略下 `used_memory ≥ maxmemory` | P1 |
| **碎片率** | `mem_fragmentation_ratio` > 1.5 持续（且 `used_memory` 不小） | P2 |
| **命中率** | `hits / (hits + misses)` < 业务基线（如 0.9）持续 15min | P2 |
| **连接** | `connected_clients / maxclients` > 0.8；`rejected_connections` 增长 | P1 |
| **阻塞** | `blocked_clients` 持续 > 0（非 BLPOP 类业务） | P2 |
| **复制中断** | `master_link_down_since` > 0 / `master_link_status:down`（副本） | P1 |
| **复制偏移差** | `master_repl_offset - slave_offset` 持续增大 | P2 |
| **RDB/AOF 失败** | `rdb_last_bgsave_status != ok` / `aof_last_write_status != ok` | P1 |
| **fork 耗时** | `latest_fork_usec` 突增（> 数百毫秒） | P2 |
| **Cluster** | `cluster_state != ok` / `cluster_slots_fail > 0` | P1 |
| **慢命令** | `SLOWLOG` 新增条目耗时 > 阈值（如 10ms） | P2 |

> ⚠️ **碎片率判读要小心**：`used_memory` 很小（如几十 MB）时，`used_memory_rss / used_memory` 天然偏大，此时 >1.5 是正常现象。只有**数据集足够大且 RSS 明显高于 used_memory** 才说明碎片/分配器问题（⑥）。

### 命中率与延迟的正确算法

```text
命中率 = keyspace_hits / (keyspace_hits + keyspace_misses)
  ⚠️ 用「速率之差」而非累计值：累计值会被长期历史稀释，看不出近期劣化
  ⚠️ 命中率低不一定 = Redis 故障：可能是业务上线新接口、缓存键变更、空值穿透

延迟 = 用 redis-cli --latency-history 或 LATENCY HISTOGRAM 看 P99
  ⚠️ SLOWLOG 只统计「命令执行时间」，不含网络 RTT 与排队
     客户端 RT 高但慢日志干净 → 查网络、连接池排队、TCP 重传
```

---

## 4. 🚨 告警规则

```yaml
# PrometheusRule 骨架（示例；annotations 用纯文本占位，避免模板语法）
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: redis-alerts
spec:
  groups:
    - name: redis.rules
      rules:
        - alert: RedisMemoryHigh
          expr: redis_memory_used_bytes / redis_memory_max_bytes > 0.8
          for: 10m
          labels: { severity: P1 }
          annotations:
            summary: "Redis 内存使用率超过 80%，检查驱逐策略与大 key"
        - alert: RedisEvictions
          expr: increase(redis_evicted_keys_total[5m]) > 0
          for: 5m
          labels: { severity: P1 }
          annotations:
            summary: "发生键驱逐，确认是否为纯缓存实例"
        - alert: RedisReplicationDown
          expr: redis_master_link_up == 0
          for: 1m
          labels: { severity: P1 }
          annotations:
            summary: "主从复制链路中断，检查网络与副本状态"
        - alert: RedisBackupFailed
          expr: redis_rdb_last_bgsave_status != 1
          for: 2m
          labels: { severity: P1 }
          annotations:
            summary: "RDB 快照失败，检查磁盘、权限与 overcommit 设置"
        - alert: RedisClusterNotOk
          expr: redis_cluster_state != 1
          for: 2m
          labels: { severity: P1 }
          annotations:
            summary: "Cluster 状态异常，检查槽覆盖与节点"
```

```text
# 常用 PromQL（表达式本身）
# 近 5 分钟命中率
sum(rate(redis_keyspace_hits_total[5m]))
  / clamp_min(sum(rate(redis_keyspace_hits_total[5m])
                + rate(redis_keyspace_misses_total[5m])), 1)

# 内存增长趋势（按 1h 增长率推算逼近 maxmemory 的时间）
rate(redis_memory_used_bytes[1h])
# 与 (redis_memory_max_bytes - redis_memory_used_bytes) 相除得到剩余小时数

# 命令耗时异常（commandstats 采集后）
topk(5, rate(redis_commands_duration_seconds_total[5m])
      / rate(redis_commands_processed_total[5m]))
```

> ⚠️ 本文用 `text` 代码块展示 PromQL（**PromQL 不是 VitePress 支持的高亮语言**）。PrometheusRule 的 annotations 常用 Go 模板变量（双花括号包裹），该写法在 Markdown 正文里会被 VitePress 当作 Vue 插值解析导致构建失败，本文统一用纯文本占位符规避。

### 分级与响应

| 级别 | 触发 | 通知 | 响应 |
| :--- | :--- | :--- | :--- |
| **P1** | 内存将满/OOM、驱逐非预期、复制中断、Cluster 非 ok、持久化失败 | 电话 + 群 | 15 min |
| **P2** | 命中率下滑、碎片率高、复制偏移差增大、fork 耗时、慢命令增多 | 群 + 工单 | 1 h |
| **P3** | 连接数缓慢上升、QPS 偏离基线 | 日报 | 当日 |

---

## 5. 📊 Grafana 面板建议

| 面板 | 内容 |
| :--- | :--- |
| 内存 | used/rss/max、碎片率、驱逐与过期速率、**剩余容量预测** |
| 命中率 | hits/misses 速率、命中率曲线（按实例与业务前缀下钻） |
| 延迟 | `--latency-history` P99、慢日志条目数、`latest_fork_usec` |
| 连接 | connected/blocked/rejected、CLIENT LIST 来源 TOP |
| 复制 | 角色、连接状态、偏移差、全量同步次数 |
| 持久化 | 上次 BGSAVE 距今时长、AOF 重写状态、AOF 文件大小趋势 |
| Cluster | cluster_state、槽覆盖、各分片内存/QPS/延迟是否倾斜 |

> 📌 **务必加"上次成功 BGSAVE 距今时长"面板**：`rdb_last_save_time` 是时间戳，很多团队只监控"有没有 RDB 文件"，结果备份其实几周没成功过（⑦要补恢复演练）。

---

## 6. 🔒 dev / prod 差异

| 项 | dev | prod |
| :--- | :--- | :--- |
| 采集频率 | 60s | 10~15s；慢日志单独采集 |
| Exporter 端口 | 可直连 | 仅监控网段，禁止公网 |
| 告警通道 | 群 | 电话 + 值班 + 升级策略 |
| 规则管理 | 手工 | 声明式 + GitOps + 季度演练 |

---

## 7. 🕳️ 常见坑速查

1. **只监控 `PING` 存活**：内存将满、命中率崩了、备份失败全都看不见。
2. **用累计值算命中率**：被历史数据稀释，近期劣化完全不触发。
3. **碎片率一超 1.5 就告警**：小数据集下是正常现象，必须结合 `used_memory` 判读。
4. **忽略 `rdb_last_save_time`**：备份悄然失败几周，直到真要恢复才发现。
5. **只看服务端慢日志**：客户端 RT 高但慢日志干净时，问题在网络/连接池排队。
6. **`evicted_keys > 0` 一律当故障**：纯缓存实例按设计就会驱逐，需按实例用途设不同规则（②）。
7. **告警无 `for` 持续时间**：BGSAVE 引起的瞬时 fork 尖刺也电话轰炸。
8. **Cluster 只看单个节点**：必须看 `cluster_state` 与全槽覆盖，单节点 ok 不代表集群可用。

---

## 8. ✅ 监控上线检查单（可填写模板）

```text
实例：____________  形态：□主从+Sentinel □Cluster  用途：□纯缓存 □持久化数据
Exporter 版本：____  抓取间隔：____ s   指标核对：curl /metrics | grep redis_ □已完成
P1 规则：□内存 □驱逐 □OOM □复制中断 □Cluster 状态 □备份失败 □连接拒绝
P2 规则：□命中率 □碎片率 □偏移差 □fork 耗时 □慢命令
慢日志采集：□已接入（用 ID 增量）  阈值：____ us
面板：□内存 □命中率 □延迟 □连接 □复制 □持久化 □Cluster
演练：□制造内存压力验证 P1 □停副本验证复制告警
验收人：______  日期：______
```
