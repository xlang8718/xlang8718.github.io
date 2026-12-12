# ⑦ Elasticsearch 巡检工作清单

> **本文是「Elasticsearch」运维系列的第 ⑦ 篇（收官篇）**，把「故障处理」前置为「巡检预防」：日/周/月三级清单 + 可落地只读巡检脚本 + 异常闭环路径。目标不是产出一份没人看的报表，而是**让未分配分片、磁盘水位、JVM 压力、ILM/SLM 卡住、备份失效在变成事故前被拦下**。配套 [④ 监控告警](/elasticsearch-alerting)、[⑤ 故障处理](/elasticsearch-troubleshooting)。
>
> 官方依据：Elastic 官方《Cluster health API》《Cat allocation API》《Nodes stats API》《ILM explain lifecycle》《Snapshot lifecycle management (SLM) API》《Cluster allocation explain API》。所有**参数名、默认值、指标名与阈值**均**以随版本官方手册为准**，本文给出的是巡检框架与示例起点，不是通用硬指标。
>
> 相关阅读：[① 集群部署](/elasticsearch-cluster) · [② 业务对接](/elasticsearch-business) · [③ 日常操作](/elasticsearch-daily-ops) · [④ 监控告警](/elasticsearch-alerting) · [⑤ 故障处理](/elasticsearch-troubleshooting) · [⑥ 性能调优](/elasticsearch-tuning)

---

## 1. 🗓️ 三级巡检设计

| 频次 | 目标 | 形式 | 耗时 |
| :--- | :--- | :--- | :--- |
| **日检** | 抓「今天可能出事」的信号 | 只读脚本 + 告警复核 | <10 min |
| **周检** | 抓趋势（分片、容量、ILM/SLM、均衡） | 看板 + 人工判读 | 20~30 min |
| **月检** | 抓结构性风险（版本、备份有效性、权限、演练） | 评审会 + 恢复演练 | 半天 |

> ⚠️ 巡检项必须与 [④ 监控告警](/elasticsearch-alerting) 的规则**互补而非重复**：告警管「实时触发」，巡检管「告警没覆盖的慢变量」——ILM/SLM 悄悄卡住、快照其实不可恢复、配置漂移、证书临期、版本 EOL。
>
> 📌 全部巡检命令走只读 `GET` / `_cat` / `explain` 接口；**巡检脚本里禁止出现 `_delete`、`_close`、`_reroute`、`_settings`、`_forcemerge` 等写操作**（处置动作走 ⑤）。

---

## 2. ☀️ 日检清单

| # | 检查项 | 命令 / 指标 | 合格判据 |
| :--- | :--- | :--- | :--- |
| 1 | 集群健康 | `GET /_cluster/health` | `status=green`；yellow/red 须有已知原因与工单 |
| 2 | 节点数 | `number_of_nodes` / `number_of_data_nodes` | 与规划一致，无意外掉节点 |
| 3 | 未分配分片 | `unassigned_shards` / `unassigned_primary_shards` | **=0**（primary 未分配即 red） |
| 4 | 初始化/迁移中 | `initializing_shards` / `relocating_shards` | 短时波动正常，长期不为 0 要查 |
| 5 | 活跃分片比例 | `active_shards_percent_as_number` | 100（或接近，且有恢复趋势） |
| 6 | 磁盘水位 | `_cat/allocation` 的 `disk.used_percent` | 低于 flood_stage，预测剩余 >7 天 |
| 7 | JVM 堆压力 | `_nodes/stats` old 区 used/max | 常态 <85%（见 ⑥） |
| 8 | 线程池拒绝 | `_nodes/stats` thread_pool `write`/`search` rejected | 无持续增长 |
| 9 | 熔断器 | `_nodes/stats` breakers | 无 `circuit_breaking_exception` |
| 10 | 未处理告警 | 值班系统 | P1/P2 无遗留 |

### 可落地日检脚本（只读）

```bash
#!/usr/bin/env bash
# es_daily_check.sh —— 只读巡检，不修改任何集群状态
# 用法：ES_URL / ES_AUTH 由环境注入，口令不落盘、不写进脚本
set -euo pipefail
ES_URL="${ES_URL:?请设置 ES_URL，如 https://<es-host>:9200}"
AUTH=()
[ -n "${ES_AUTH:-}" ] && AUTH=(-H "Authorization: ApiKey ${ES_AUTH}")
OUT="/var/log/es-inspection/daily-$(date +%F).log"
mkdir -p "$(dirname "$OUT")"
exec > >(tee -a "$OUT") 2>&1

q() { curl -sS "${AUTH[@]}" "$ES_URL$1"; }

echo "=== ES 日检 $(date '+%F %T')  endpoint=${ES_URL} ==="

echo "--- 1. 集群健康 ---"
q '/_cluster/health?pretty'

echo "--- 2. 节点与磁盘 ---"
q '/_cat/nodes?v&h=name,heap.percent,cpu,load_1m,disk.used_percent'
q '/_cat/allocation?v&h=shards,disk.used,disk.avail,disk.total,disk.percent,node'

echo "--- 3. 未分配/迁移中分片（重点看 primary）---"
q '/_cat/shards?v&h=index,shard,prirep,state,unassigned.reason&s=state:desc'

echo "--- 4. JVM / 线程池拒绝 / 熔断器 ---"
q '/_nodes/stats?filter_path=nodes.*.name,nodes.*.jvm.mem.pools.old,nodes.*.thread_pool.write.rejected,nodes.*.thread_pool.search.rejected,nodes.*.breakers'

echo "--- 5. ILM 错误索引（应为空）---"
q '/*/_ilm/explain?only_errors=true&filter_path=indices.*.index,indices.*.policy,indices.*.failed_step'

echo "=== 日检结束，异常项转 ⑤ 故障处理流程 ==="
```

> 📌 `ES_AUTH` 建议用最小权限的只读 API Key（`monitor` 级），通过环境变量或密钥管理注入；**不要写死口令、不要把带凭据的 URL 贴进日志**。输出归档到独立目录便于做趋势对比，脚本本身纳入 Git 版本管理。

---

## 3. 📅 周检清单

| # | 检查项 | 方法 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | 分片容量趋势 | `_cat/indices` 按 `store.size` 排序 + 7 日增长率 | 推算写满时间，提前发起扩容 |
| 2 | 分片数/大小复核 | `_cat/shards` 统计每索引主分片数与大小 | 过多小分片 / 超大分片（见 ⑥） |
| 3 | 分片均衡 | 各数据节点分片数与磁盘占用差异 | 明显倾斜 → 查分配策略与水位 |
| 4 | ILM 阶段流转 | `GET /*/_ilm/explain` 看 `phase`/`action`/`step` | 索引是否卡在 rollover / delete |
| 5 | ILM 失败索引 | `only_errors=true` | `failed_step` / `failed_step_retry_count` 是否增长 |
| 6 | SLM 策略执行 | `GET /_slm/policy` 看 `last_success`/`last_failure` | 是否有策略从未成功或连续失败 |
| 7 | SLM 运行状态 | `GET /_slm/status` | `operation_mode=running` |
| 8 | 快照清单 | `GET /_cat/snapshots/<repo>` | 最近的快照是否存在、是否 `SUCCESS` |
| 9 | 未分配原因 | `_cluster/allocation/explain`（针对具体分片） | 逐 decider 看 `decide` 结论（见 ⑤） |
| 10 | 配置漂移 | 对比 `elasticsearch.yml` / 索引模板与基线 | 故障期临时改动是否遗留 |

```bash
# 周检：ILM 卡住与 SLM 执行状态（只读）
curl -sS "$ES_URL/*/_ilm/explain?filter_path=indices.*.index,indices.*.policy,indices.*.phase,indices.*.action,indices.*.step,indices.*.failed_step"
curl -sS "$ES_URL/_slm/policy?pretty"
curl -sS "$ES_URL/_slm/status?pretty"
curl -sS "$ES_URL/_cat/snapshots/<repo-name>?v&s=start_epoch:desc"
```

> ⚠️ **ILM 与 SLM 是周检最有价值的两项**：它们「悄悄失败」时不会立刻影响读写，直到需要回滚或磁盘写满才暴露。`_ilm/explain` 返回的 `failed_step`、`is_auto_retryable_error`、`failed_step_retry_count` 是判断是否需要人工介入的关键字段（字段名以随版本手册为准）。
>
> 📌 SLM 快照「有过快照」不等于「可恢复」：可执行一次 `GET /_slm/status` 确认服务在运行，再用 `POST /_slm/policy/<policy>/_execute` 主动触发一次并按 ③ 的恢复前置条件验证（此为**写操作**，仅在变更窗口由值班人执行，不进只读巡检脚本）。

---

## 4. 🗓️ 月检清单

| # | 检查项 | 判据 |
| :--- | :--- | :--- |
| 1 | 版本与 EOL | 所用版本仍在支持期；升级路径与弃用项已排期 |
| 2 | 配置与模板备份 | `elasticsearch.yml`、索引模板、ILM/SLM 策略纳入 GitOps，可重建 |
| 3 | 恢复演练 | 至少完成一次「从快照恢复到隔离索引/集群」并验证数据完整 |
| 4 | 凭据与证书轮换 | API Key / TLS 证书剩余有效期 >30 天；无共享账号、无硬编码口令 |
| 5 | 快照异地副本 | 快照仓库不在集群节点本机；异地副本可用 |
| 6 | 容量与分片预算 | 分片总数在堆内存决定的上限内（见 ⑥），增长趋势可预测 |
| 7 | 文档与预案 | ①~⑦ 系列链接、变更单模板、回滚预案与实际配置一致 |

> 📌 快照仓库**必须放在集群之外**（对象存储 / 独立 NFS 等），且仓库注册信息、仓库里的快照都要纳入恢复演练。节点本机路径的仓库在节点整体丢失时等于没有备份。
>
> ⚠️ **分片数是结构性债务**：日检只看健康颜色，月检要看分片总数趋势。分片一旦创建（主分片数静态）就只能靠 `_shrink` / reindex 补救，越晚发现代价越大。

---

## 5. 🔁 异常闭环路径

```text
巡检发现异常
  → 判定级别（P1 立即 / P2 当班 / P3 计划）
  → 现场留证（_cat 输出、_cluster/health JSON、日志片段、时间点）
  → 转 ⑤ 故障处理手册定位根因（未分配分片用 allocation/explain 逐 decider）
  → 处置 + 验证（分片归位、水位回落、ILM/SLM 恢复、业务确认）
  → 回写：巡检基线 / 告警阈值(④) / 配置管理平台 / 复盘改进项
  → 下周期复核改进项是否真正落地
```

| 异常 | 闭环判据 |
| :--- | :--- |
| red / 主分片未分配 | 所有 primary 分配完成，`status=green` 或 yellow 有明确原因 |
| yellow / 副本未分配 | 副本恢复，节点数与设计一致且稳定 30 分钟以上 |
| 磁盘逼近水位 | 扩容 / 清理 / ILM 删除后低于 high 且预测剩余 >30 天 |
| JVM 压力高 | 降载或调设计后 old 区常态 <85%，无熔断器触发 |
| ILM 卡住 | `failed_step` 清空、阶段继续流转，或有正式变更单说明 |
| SLM 失败 | 连续成功执行，且快照通过恢复验证 |

---

## 6. 📊 巡检报告模板（可填写）

```text
巡检周期：□日 □周 □月   日期：____-__-__   集群：____________
执行/复核：________ / ________   版本：____________

【日检】status=______   节点 ____/____   未分配分片 ____（主 ____）
        活跃分片比例 ____%   最高磁盘水位 ____%   JVM old 最高 ____%
        write/search rejected ____   告警遗留 ____ 条

【周检】ILM 失败索引 ____ 个（failed_step：____________）
        SLM 策略成功 ____ / 失败 ____   最新快照：□SUCCESS □其他
        分片数趋势 □平稳 □增长（说明：__________）   配置漂移项：__________

【月检】版本支持期 □在期内   配置/模板/策略已入 GitOps □是
        恢复演练 □已完成 □未做   凭据/证书剩余 ____ 天   快照异地副本 □有
        演练结论：□通过 □需整改

异常与处置：____________________________________________
改进项 / 负责人 / 截止：________________________________
结论：□巡检通过 □带风险运行（说明：____________）
```

---

## 7. 🕳️ 常见坑速查

1. **巡检脚本带写操作**：一次误执行 `_delete`、`_reroute` 比不巡检更危险；只读脚本只放 GET / `_cat` / `explain`。
2. **只看颜色不看未分配原因**：red 一定查 `_cluster/allocation/explain`，yellow 看是不是副本数 > 节点数。
3. **把告警当巡检**：告警覆盖实时指标，但 ILM/SLM 卡住、备份不可恢复、证书临期、EOL 没人管。
4. **认为「有快照」等于「能恢复」**：不做恢复演练的快照只是占空间的文件。
5. **临时配置不留痕**：故障期放宽的 `number_of_replicas`、关掉的 SLM 策略事后忘记恢复（⑤）。
6. **分片总数不设预算**：主分片静态，等分片爆炸再治理只能 reindex（⑥）。
7. **巡检结论没有复核人**：一人自查自签，慢变量长期挂账。
8. **带凭据的 URL 贴进日志/工单**：API Key 只走环境变量注入，日志只记端点不记凭据。

---

## 8. 🧪 dev / prod 巡检差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 频次 | 日检可按需，周/月检简化 | 日检自动化 + 周/月检固定评审 |
| 阈值 | 可放宽避免噪音 | 磁盘水位、JVM、拒绝数按 SLA 设硬闸 |
| 恢复演练 | 可随时重建集群练手 | 在隔离/预发环境演练，禁止直接对生产 `_restore` |
| 凭据 | 可用简单 token | 最小权限只读 Key + 定期轮换 + 密钥管理注入 |
| 变更留痕 | 手工可接受 | 全部固化到 GitOps，巡检核对漂移 |

---

## 9. 📚 整理说明

- 本文示例 `http(s)://<es-host>:9200` 与 `<repo-name>` 均为占位符，凭据一律通过环境变量注入；**所有参数名、默认值、字段与阈值以随版本官方手册为准**，落地前须对照所部署版本核实。
- 巡检框架与命令参考 Elastic 官方《Cluster health API》《Cat allocation / nodes / indices API》《Nodes stats API》《ILM explain lifecycle》《Snapshot lifecycle management API》《Cluster allocation explain API》整理，结合运维实践补充三级清单、闭环与避坑。
- 系列收官：上一篇 [⑥ 性能调优](/elasticsearch-tuning)；至此 Elasticsearch ①~⑦ 全部完成，⑥ 的基线与阈值已固化进本文的巡检清单。

> 本文由栈师依据 Elastic 官方文档与运维实践整理，示例地址均为占位符，未包含任何真实主机、账号或凭据。
