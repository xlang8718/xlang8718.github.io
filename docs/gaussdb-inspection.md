# ⑦ GaussDB 巡检工作清单

> **本文是「GaussDB」运维系列的第 ⑦ 篇**。官方 `gs_check` 已经把巡检做成了**场景化工具**（`inspect` / `health` / `upgrade` / `binary_upgrade` / `install`），并给出一批带阈值的检查项；本文把它固化成日 / 周 / 月三级清单与闭环路径。依据华为云 GaussDB 参考/工具文档与 openGauss 官方 `gs_check` 文档。
>
> 参考：[openGauss gs_check](https://docs.opengauss.org/zh/docs/7.0.0-RC3/tool_and_commandreference/gs_check.html) · [GaussDB / HCS gs_check 检查项](https://doc.hcs.huawei.com/en-us/rf-cent/gaussdb/gaussdb-38-0911.html) · [GaussDB 分布式 WDR](https://support.huaweicloud.com/intl/ar-mena/distributed-ref-v10-gaussdb/gaussdb-08-1719.html)
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [② 业务对接规范](/gaussdb-business) · [③ 日常操作速查](/gaussdb-daily-ops) · [④ 监控告警建设](/gaussdb-alerting) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑥ 性能调优指南](/gaussdb-tuning)

---

## 1. 🗓️ 三级巡检总览

| 周期 | 目标 | 产出 |
| :--- | :--- | :--- |
| **日检** | 集群状态、容量、会话、备份、告警健康 | 值班记录，异常即开工单 |
| **周检** | `gs_check -e inspect` 全量、慢 SQL/WDR、配置一致性、备份有效性 | 周巡检报告 + 待办 |
| **月检** | 切换/恢复演练、性能基线、OS 参数、版本与合规 | 月报 + 变更计划 |

---

## 2. ☀️ 日检清单

| # | 检查项 | 方法 | 合格标准 | 不合格动作 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 集群状态 | `gs_om -t status` | CN / DN / GTM / CM 状态正常 | P1 工单（⑤） |
| 2 | 主备角色 | 状态详情 / CM 日志 | 无非计划切换 | P1 取证 |
| 3 | 数据目录使用率 | `CheckDataDiskUsage` / `df -h` | < 90% | P1 清理或扩容 |
| 4 | 日志目录使用率 | `CheckLogDiskUsage` | < 90% | P1 轮转归档 |
| 5 | 网络丢包 | `CheckNetWorkDrop` | 1 分钟内 ≤ 1% | P1 查网络与 MTU |
| 6 | 活跃会话 | `PG_STAT_ACTIVITY` / `dv_sessions` | 未逼近连接上限 | 定位泄漏应用 |
| 7 | 等待与锁 | `PG_THREAD_WAIT_STATUS` / `PG_LOCKS` | 无持续阻塞链 | 进入 ⑤ |
| 8 | autovacuum | `CheckVacuumStatus` | 最近 30 分钟有日志 | P2，排查长事务 |
| 9 | 缓冲池命中率 | `CheckBPHitRatio` | > 95% | P2，转 ⑥ |
| 10 | 事务回滚率 | `CheckWorkloadTrx` | ≤ 1% | P2，排查应用逻辑 |
| 11 | 备份任务 | 备份系统 | 最近一次成功且在保留窗口内 | P1 工单 |
| 12 | 节点文件一致性 | `CheckIntegrity` | 各节点 sha256 一致 | P1 取证 |
| 13 | 告警健康 | ④ 规则自检 | `gs_check ERROR` 也能告警 | 修采集防漏报 |
| 14 | 日志关键字 | 实例 / CN / DN / CM 日志 | 无 FATAL、无认证异常 | 立即取证 |

```bash
# 日检只读骨架（示意，参数以随版本官方文档为准）
gs_om -t status
gs_check -e health -l /var/log/gaussdb-inspect/health-$(date +%F).log
df -h <DATA_DIR> <LOG_DIR> <BACKUP_DIR>
```

> ⚠️ 官方 `gs_check` 结果有 **OK / NG / WARNING / ERROR** 四种：`ERROR` 表示检查项内部错误、**未完成检查**。日检不能只看 NG，`ERROR` 要单独告警（④），否则等于这项巡检根本没跑。

---

## 3. 🗓️ 周检清单

| # | 检查项 | 方法 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | **例行巡检场景** | `gs_check -e inspect` | 逐项 OK/NG/WARNING/ERROR，逐条建工单 |
| 2 | 慢 SQL 趋势 | `CheckSlowQueryLog` / 慢 SQL 分析 | 新增 Top SQL、总消耗变化 |
| 3 | WDR 周对比 | 生成 WDR 报告 | Load Profile / Time Model / Top 10 等待事件 |
| 4 | 执行计划抽查 | `EXPLAIN` 高频 SQL | 是否出现意外 `REDISTRIBUTE` / `BROADCAST` |
| 5 | 数据倾斜 | 按 DN 统计行数（⑥） | 各 DN 行数差异趋势 |
| 6 | 统计信息新鲜度 | 核对大表收集时间 | 导入/大批量变更后是否 `ANALYZE` |
| 7 | **备份有效性** | 隔离环境抽样**还原演练** | 可恢复、可读、可查；备份任务成功不算 |
| 8 | 配置一致性 | `CheckIntegrity` / `PG_SETTINGS` | 各节点参数漂移、文件 sha256 |
| 9 | 最大表与对象统计 | `CheckBiggestTable` / `Object stats` | 容量增长趋势 |
| 10 | 线程池与 DN 等待 | `CheckThreadPool` / `CheckDnWait` | 资源与 wait 状态实例 |
| 11 | 容量趋势 | 数据/日志目录周增长率 | 预测剩余天数 |
| 12 | 告警质量复盘 | ④ 规则 | 误报/漏报、静默是否有变更单 |
| 13 | 变更核对 | 变更单 vs 实际参数/对象 | 未登记变更（配置漂移） |
| 14 | 账号与权限 | `PG_ROLES` / 权限核对 | 最小权限、长期未用账号 |

```sql
-- 周检：会话与等待基线（示意）
SELECT COUNT(*) FROM PG_STAT_ACTIVITY;
SELECT COUNT(*) FROM dv_sessions;
SELECT * FROM PG_THREAD_WAIT_STATUS LIMIT 50;
SELECT DATNAME, DATCONNLIMIT FROM PG_DATABASE WHERE DATNAME = '<DATABASE>';
```

---

## 4. 🌙 月检清单

| # | 检查项 | 方法 | 产出 |
| :--- | :--- | :--- | :--- |
| 1 | **主备切换演练** | 维护窗口内计划切换 + 回切 | 应用重连、状态恢复、无数据差异 |
| 2 | 备份灾难恢复演练 | 隔离环境全链路恢复 | RTO / RPO 实测报告 |
| 3 | 性能基线对比 | 同口径压测 + WDR 月报 | 容量与性能趋势预测 |
| 4 | 升级前检查演练 | `gs_check -e upgrade` / `-e binary_upgrade` | 升级可行性评估 |
| 5 | 安装/环境基线复核 | `gs_check -e install` | OS 参数与网络基线 |
| 6 | 版本与补丁 | 对齐厂商支持策略 | 升级/续期计划 |
| 7 | 认证与密钥权限 | 核对 `server.key.cipher` 一类文件权限 | 无 group/world 可读（②⑤） |
| 8 | 安全审计 | 审计日志完整性、口令轮换 | 合规报告 |
| 9 | 文档与拓扑 | ①~⑦ 文档、分布键表、端口表 | 与现场一致性校准 |
| 10 | 巡检脚本自查 | 只读性、脱敏、产物留存 | 脚本红线复核 |

**OS 参数基线（官方 `gs_check` 检查项文档列出的推荐值，示例）：**

| 参数 | 官方推荐值 |
| :--- | :--- |
| `net.ipv4.tcp_max_tw_buckets` | 10000 |
| `net.ipv4.tcp_tw_reuse` | 1 |
| `net.ipv4.tcp_keepalive_time` | 30 |
| `net.ipv4.tcp_keepalive_probes` | 9 |
| `net.ipv4.tcp_keepalive_intvl` | 30 |
| `net.ipv4.tcp_retries1` | 5 |
| `net.ipv4.tcp_syn_retries` | 5 |
| `net.ipv4.tcp_synack_retries` | 5 |

> ⚠️ 官方检查项文档也列出了 `net.ipv4.tcp_tw_recycle`，但**该参数在较新 Linux 内核中已被移除**。月检核对 OS 参数时必须结合**实际内核版本**与实例对应版本的官方文档，不能照抄旧表；同理，把 openGauss 社区版参数原样套到商用 GaussDB 也不可取（①）。

---

## 5. 🧾 巡检脚本骨架（只读 + 脱敏）

```bash
#!/bin/bash
# GaussDB 只读巡检骨架 —— 具体参数/输出路径以随版本官方文档为准
set -euo pipefail
OUT="/var/log/gaussdb-inspect/$(date +%F)"
mkdir -p "$OUT"

# 1) 集群状态（只读）
gs_om -t status                          > "$OUT/gs_om-status.txt"

# 2) 场景化巡检，日志与结果目录留档
gs_check -e inspect -l "$OUT/gs_check.log" -o "$OUT/gs_check-out" 2>&1 \
  | tee "$OUT/gs_check-console.txt"

# 3) 主机层只读采集
df -h <DATA_DIR> <LOG_DIR> <BACKUP_DIR> > "$OUT/disk.txt"
vmstat 1 3                               > "$OUT/vmstat.txt"
iostat -x 1 3                           > "$OUT/iostat.txt" 2>/dev/null || true

# 4) 差异比对：与上一日基线比对，输出差异项 → 工单闭环
# 5) 脱敏：产物不得含口令、真实主机名、真实公网 IP
echo "巡检产物：$OUT"
```

| 红线 | 说明 |
| :--- | :--- |
| 只读 | 巡检不执行切换、不调 GUC、不清理数据 |
| 无口令 | 密钥/环境注入，脚本与产物都不出现 |
| 脱敏 | 不含真实主机名、内网域名、真实公网 IP、账号口令 |
| 幂等 | 重复执行无副作用 |
| 状态完整 | 结果必须保留 OK/NG/WARNING/ERROR 四种状态 |
| 可回溯 | 按日留存，满足审计天数 |

---

## 6. 🔁 闭环路径

```text
发现异常（含 NG / WARNING / ERROR）
  → 定级（P0 数据风险 / P1 容量或高可用受损 / P2 退化 / P3 趋势）
  → 建工单：检查项名、状态、节点、库、证据路径、影响面
  → 责任人 + 处理时限 + 回滚方案
  → 处理（⑤ 逐层定界；③ 标准动作；⑥ 调优流程）
  → 复核：同一检查项复测为 OK + 业务回归
  → 归档：证据、时间线、根因、改进项
  → 反哺：补进日/周/月清单、补进 ④ 告警规则、更新 WDR 基线
```

---

## 7. 📊 巡检健康度看板

| 指标 | 目标 |
| :--- | :--- |
| 日检完成率 | 100% |
| `gs_check -e inspect` NG/WARNING/ERROR 项 | 逐周下降至 0 |
| 数据/日志目录使用率 | 长期 < 90% |
| 缓冲池命中率 | > 95% |
| 网络丢包率 | ≤ 1% |
| 备份还原演练成功率 | 100% |
| 节点 sha256 一致性 | 100% |
| 未登记变更数 | 0 |
| 静默告警 | 有变更单且自动到期 |

---

## 8. ⚠️ 常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 只看 NG，忽略 ERROR | ERROR 是检查未完成，单独告警 |
| 备份任务成功即算可用 | 定期还原演练 |
| 照抄旧 OS 参数表 | 结合内核版本核对（如 `tcp_tw_recycle` 已移除） |
| 忽略 MTU 一致性 | MTU 不一致会让 `gs_check` 变慢/无响应 |
| 只看集群总 QPS | 按 CN 维度看是否单 CN 打满 |
| 切换演练不回切 | 计划切换必须包含回切与一致性核验 |
| 巡检脚本带明文口令 | 密钥注入 + 产物脱敏 |
| 发现项不闭环 | 每条异常都有工单与复测记录 |

---

## 9. 📚 官方依据与边界

- `gs_check` 的 `-i` / `-e` 语法、`inspect` / `upgrade` / `binary_upgrade` / `health` / `install` 场景、OK/NG/WARNING/ERROR 状态、MTU 一致性提示、`-l` / `-o` / `--skip-root-items` / `--set` / `--time-out` / `--disk-threshold` 参数：docs.opengauss.org 工具与命令参考。
- 检查项名称与阈值（缓冲命中 95%、回滚率 1%、autovacuum 30 分钟、磁盘 90%、丢包 1%、sha256 一致性、`CheckDnWait`、`CheckThreadPool`、`CheckBiggestTable` 等）与 OS 参数推荐值：华为云 GaussDB / HCS `gs_check` 检查项文档。
- WDR 报告项目清单与报告类型限制：华为云《GaussDB 分布式参考手册》WDR 章节。
- **检查项名称、阈值、GUC/OS 参数、`gs_om` 输出格式随版本演进**，以实例所对应版本的华为云官方文档为准；阈值、留存天数、演练频率均为示例基线，须按业务 SLA 与合规要求调整。
