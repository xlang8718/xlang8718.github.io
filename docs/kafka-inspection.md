# ⑦ Kafka 巡检工作清单

> **本文是「Kafka」运维系列的第 ⑦ 篇**，把「故障处理」前置为「巡检预防」：日/周/月三级清单 + 可落地巡检脚本 + 异常闭环路径。目标不是产出一份没人看的报表，而是**让欠副本、Lag、磁盘、配置漂移在变成事故前被拦下**。配套 [④ 监控告警建设](/kafka-alerting)、[⑤ 故障处理手册](/kafka-troubleshooting)。
>
> 相关阅读：[① KRaft 集群部署](/kafka-cluster) · [② 业务对接规范](/kafka-business) · [③ 日常操作速查](/kafka-daily-ops) · [⑥ 性能调优指南](/kafka-tuning)

---

## 1. 🗓️ 三级巡检设计

| 频次 | 目标 | 形式 | 耗时 |
| :--- | :--- | :--- | :--- |
| **日检** | 抓"今天可能出事"的信号 | 自动化脚本 + 告警复核 | <10 min |
| **周检** | 抓趋势（容量、Lag、均衡） | 看板 + 人工判读 | 20~30 min |
| **月检** | 抓结构性风险（版本、权限、备份、演练） | 评审会 + 演练 | 半天 |

> ⚠️ 巡检项必须与④的告警规则**互补而非重复**：告警管"实时触发"，巡检管"告警没覆盖的慢变量"（配置漂移、证书有效期、备份有效性、版本 EOL）。

---

## 2. ☀️ 日检清单

| # | 检查项 | 命令 / 指标 | 合格判据 |
| :--- | :--- | :--- | :--- |
| 1 | controller quorum | `kafka-metadata-quorum.sh describe --status` | Leader 存在，voter 数量符合规划 |
| 2 | ActiveController | JMX 全集群求和（④） | **恰好 = 1** |
| 3 | 欠副本分区 | `--describe --under-replicated-partitions` | **输出为空** |
| 4 | 无主分区 | `--describe --unavailable-partitions` | **输出为空** |
| 5 | 关键组 Lag | `kafka-consumer-groups.sh --describe --group <g>` | 无持续增长，时间化延迟在 SLA 内 |
| 6 | 磁盘水位 | 各 broker 数据盘 | <80%，预测剩余 >7 天 |
| 7 | 请求线程 | `RequestHandlerAvgIdlePercent` | >0.3 |
| 8 | ISR 抖动 | `IsrShrinksPerSec` / `IsrExpandsPerSec` | 日常为 0，无反复收缩 |
| 9 | 未处理告警 | 值班系统 | P1/P2 无遗留 |

### 可落地巡检脚本（只读）

```bash
#!/usr/bin/env bash
# kafka_daily_check.sh —— 只读巡检，不修改任何配置
# 用法：BOOTSTRAP / KAFKA_HOME / GROUPS 按环境注入，口令走 --command-config
set -euo pipefail
BOOTSTRAP="${BOOTSTRAP:?请设置 BOOTSTRAP}"
KAFKA_HOME="${KAFKA_HOME:-/opt/kafka}"
GROUPS="${GROUPS:-}"
OUT="/var/log/kafka-inspection/daily-$(date +%F).log"
mkdir -p "$(dirname "$OUT")"
exec > >(tee -a "$OUT") 2>&1

echo "=== Kafka 日检 $(date '+%F %T')  bootstrap=$BOOTSTRAP ==="

echo "--- 1. KRaft controller quorum ---"
"$KAFKA_HOME/bin/kafka-metadata-quorum.sh" --bootstrap-server "$BOOTSTRAP" describe --status

echo "--- 2. 欠副本分区（应为空）---"
"$KAFKA_HOME/bin/kafka-topics.sh" --bootstrap-server "$BOOTSTRAP" \
  --describe --under-replicated-partitions

echo "--- 3. 无主分区（应为空）---"
"$KAFKA_HOME/bin/kafka-topics.sh" --bootstrap-server "$BOOTSTRAP" \
  --describe --unavailable-partitions

echo "--- 4. 关键消费组 Lag ---"
for g in $GROUPS; do
  echo "### group=$g"
  "$KAFKA_HOME/bin/kafka-consumer-groups.sh" --bootstrap-server "$BOOTSTRAP" \
    --describe --group "$g"
done

echo "--- 5. 磁盘水位 ---"
df -h | grep -E '(kafka|/data)' || true

echo "=== 日检结束，异常项请转 ⑤ 故障处置流程 ==="
```

> 📌 脚本只做只读检查，**不要在巡检脚本里放 `--reset-offsets`、`--delete`、`--alter`**（③）。输出归档到独立日志目录便于趋势对比，且脚本本身纳入 Git 版本管理。

---

## 3. 📅 周检清单

| # | 检查项 | 方法 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | 容量趋势 | 磁盘 7 日增长率、日增消息量 | 推算写满时间，提前发起扩容 |
| 2 | Leader / 分区均衡 | `--describe` 统计每 broker 的 Leader 数 | 倾斜 >1.5 倍 → 触发 preferred 选举（③） |
| 3 | Topic 配置漂移 | `kafka-configs.sh --describe` 逐项比对基线 | `min.insync.replicas` 是否被临时改成 1 后忘记恢复（⑤） |
| 4 | 消费组治理 | `--list` 全量组 | 无活跃成员的僵尸组、Lag 长期为 0 的空组 |
| 5 | 保留策略复核 | `retention.ms` / `retention.bytes` | 是否与业务 SLA 一致，是否被临时缩短 |
| 6 | 权限与账号 | ACL 清单、SASL 证书有效期 | 离职账号、过期证书、过宽授权 |
| 7 | 告警有效性 | 复核近 7 天 P1/P2 触发与响应 | 误报规则、未响应告警 |
| 8 | 客户端版本 | 业务上报 / 连接指纹 | 2.x 老客户端、新协议迁移进度 |

> ⚠️ **配置漂移是周检最有价值的一项**：故障期间临时放宽的 `min.insync.replicas`、缩短的 `retention.ms`、临时加的 ACL，往往在处置结束后被遗忘，成为长期可靠性债务。

---

## 4. 🗓️ 月检清单

| # | 检查项 | 判据 |
| :--- | :--- | :--- |
| 1 | 版本与 EOL | 所用 Kafka 版本仍在支持期；4.x 集群确认无 ZK 残留配置 |
| 2 | 元数据/配置备份 | `server.properties`、`controller.properties`、`CLUSTER_ID`、ACL、topic 清单均纳入 GitOps，可重建 |
| 3 | 恢复演练 | 至少完成一次：broker 宕机、controller 宕机、消费组位点恢复 |
| 4 | 证书与凭据轮换 | SASL/SSL 证书剩余有效期 >30 天；口令无硬编码、无共享账号 |
| 5 | 分区规模复核 | 单 broker 分区数、总分区数在规划上限内 |
| 6 | 容量与成本 | 冷 topic 保留期是否可缩短、压缩算法是否仍有收益 |
| 7 | 文档与预案 | ①~⑦ 系列链接、变更单模板、回滚预案与实际配置一致 |

> 📌 **Kafka 没有传统意义的"全量备份"**：消息数据靠多副本，元数据靠 KRaft quorum 自身。真正要备份的是**配置、ACL、topic 定义、集群 ID 与恢复流程**——这些丢了，即使数据还在也无法快速重建集群。

---

## 5. 🔁 异常闭环路径

```text
巡检发现异常
  → 判定级别（P1 立即 / P2 当班 / P3 计划）
  → 现场留证（describe 输出、JMX 快照、日志片段）
  → 转 ⑤ 故障处理手册定位根因
  → 处置 + 验证（UnderReplicated=0、Lag 回落、业务确认）
  → 回写：巡检基线 / 告警阈值(④) / 配置管理平台 / 复盘改进项
  → 下周期复核改进项是否真正落地
```

| 异常 | 闭环判据 |
| :--- | :--- |
| 欠副本 | ISR 恢复完整且稳定 30 分钟以上 |
| Lag 增长 | 时间化延迟回落到 SLA 内，且不再反弹 |
| 配置漂移 | 已恢复基线或有正式变更单留档 |
| 磁盘水位 | 扩容/清理后预测剩余 >30 天 |
| 证书临期 | 完成轮换并验证客户端连通 |

---

## 6. 📊 巡检报告模板（可填写）

```text
巡检周期：□日 □周 □月   日期：____-__-__   集群：____________
执行/复核：________ / ________   版本：____________

【日检】controller quorum □正常   ActiveController=1 □是
        欠副本分区 ____ 个   无主分区 ____ 个   最大 Lag ____
        磁盘最高水位 ____%   请求线程空闲比 ____

【周检】Leader 倾斜倍数 ____   配置漂移项：________________
        僵尸消费组 ____ 个   告警误报 ____ 条   证书剩余 ____ 天

【月检】版本支持期 □在期内   配置/ACL 已入 GitOps □是
        演练项目：____________   演练结论：□通过 □需整改

异常与处置：____________________________________________
改进项 / 负责人 / 截止：________________________________
结论：□巡检通过 □带风险运行（说明：____________）
```

---

## 7. 🕳️ 常见坑速查

1. **巡检脚本带写操作**：一次误执行 `--reset-offsets` 或 `--delete` 比不巡检更危险。
2. **只查"有没有输出"不归档**：无法做趋势对比，磁盘慢变量被漏掉。
3. **把告警当巡检**：告警覆盖了实时指标，但配置漂移、证书、EOL、演练没人管。
4. **临时配置不留痕**：故障处置的"临时放宽"变成永久默认值（⑤）。
5. **演练只演练"杀 broker"**：controller 多数派丢失、位点恢复、ACL 重建同样要练。
6. **只备份数据不备份配置**：KRaft 的 `CLUSTER_ID`、controller voter 列表、topic 定义丢了，恢复会极其被动。
7. **巡检结论没有复核人**：一人自查自签，慢变量长期挂账。
