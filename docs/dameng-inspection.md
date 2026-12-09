# ⑦ 达梦 DM8 巡检工作清单

> **本文是「达梦 DM8」运维系列的第 ⑦ 篇**，把前面六篇的判断标准固化为**日 / 周 / 月三级巡检**与闭环路径。巡检的目的不是「填表」，而是在故障发生前发现：归档失效、备份不可用、配置漂移、License 到期、容量水位、统计信息过期。依据达梦在线服务平台《性能诊断》《配置文件说明》《数据守护集群》官方手册。
>
> 参考：[DM8 性能诊断](https://eco.dameng.com/document/dm/zh-cn/ops/performance-diagnosis.html) · [DM8 配置文件说明](https://eco.dameng.com/document/dm/zh-cn/pm/configuration-description.html) · [数据守护集群](https://eco.dameng.com/document/dm/zh-cn/start/dm-cluster.html)
>
> 相关阅读：[① 集群部署与高可用架构](/dameng-cluster) · [② 业务对接规范](/dameng-business) · [③ 日常操作速查](/dameng-daily-ops) · [④ 监控告警建设](/dameng-alerting) · [⑤ 故障处理手册](/dameng-troubleshooting) · [⑥ 性能调优指南](/dameng-tuning)

---

## 1. 🗓️ 三级巡检总览

| 周期 | 目标 | 产出 |
| :--- | :--- | :--- |
| **日检** | 服务可用、高可用能力有效、容量安全 | 值班巡检记录（异常即开工单） |
| **周检** | 趋势、慢 SQL、备份有效性、配置一致性 | 周巡检报告 + 待办清单 |
| **月检** | 演练、基线对比、容量规划、合规 | 月报 + 变更/优化计划 |

> 📌 巡检发现的问题必须**闭环**：发现 → 定级 → 责任人 → 处理 → 复核 → 归档。只记录不闭环，等于把风险留到下一次故障里。

---

## 2. ☀️ 日检清单

| # | 检查项 | 方法 | 合格标准 | 不合格动作 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 实例状态 | `SELECT STATUS$, MODE$ FROM V$INSTANCE;` | OPEN，角色与拓扑一致 | P1 工单，进入 ⑤ |
| 2 | 主备归档状态 | 监视器 `show` / `tip` | 所有实时/即时归档 **Valid** | P1 工单，查 MAL 与备库 |
| 3 | 守护进程 | 监视器状态 / 进程检查 | 全部在线 | P1 工单 |
| 4 | 确认监视器 | 连通性与日志 | 可达，自动切换能力有效 | P1 工单 |
| 5 | 会话数 | `SELECT COUNT(*) FROM V$SESSIONS;` | < `MAX_SESSIONS` 的 80% | 定位泄漏来源 |
| 6 | 锁等待 | `SELECT * FROM V$TRXWAIT;` | 无持续阻塞链 | 进入 ⑤ 锁链处置 |
| 7 | 磁盘水位 | `df -h /dmdata /dmarch /dmbak` | 各目录 < 85% | 备份清理归档或扩容 |
| 8 | 备份任务 | 备份日志/介质 | 最近一次成功且在保留窗口内 | P1 工单，**未验证还原的备份不算备份** |
| 9 | 告警健康 | ④ 的告警规则自检 | `ENABLE_MONITOR` 开启、采集正常 | 修采集，防漏报 |
| 10 | 日志异常关键字 | 实例 / dmwatcher / dmmonitor 日志 | 无 FATAL / 组分裂 / 非计划切换 | 立即取证 |

```bash
# 日检只读片段（不修改任何对象）
df -h /dmdata /dmarch /dmbak
du -sh /dmarch 2>/dev/null
ps -ef | grep -E 'dmserver|dmwatcher|dmmonitor' | grep -v grep
```

```sql
-- 日检 SQL 片段
SELECT * FROM V$VERSION;
SELECT COUNT(*) FROM V$SESSIONS;
SELECT COUNT(*) FROM V$TRX;
SELECT * FROM V$TRXWAIT;
SELECT NAME, VALUE FROM SYS.V$PARAMETER WHERE NAME IN ('ENABLE_MONITOR','SVR_LOG');
```

---

## 3. 🗓️ 周检清单

| # | 检查项 | 方法 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | 慢 SQL 趋势 | `V$LONG_EXEC_SQLS` 按 `N_RUNS × EXEC_TIME` 排序 | 新增 Top SQL、执行计划漂移 |
| 2 | AWR 对比 | 生成周 AWR，与上周同口径比 | 负载、等待事件、Top SQL 变化 |
| 3 | 统计信息新鲜度 | 核对大表/分区表的收集时间 | 大批量导入后必须重收（见 ⑥） |
| 4 | 备份有效性 | **抽样做一次还原演练**到隔离环境 | 还原后对象数、数据量、可查询结果 |
| 5 | 主备配置一致性 | 比对主备 `dm.ini` / `dmmal.ini` / `dmarch.ini` / `dmwatcher.ini` | 参数漂移、OGUID 是否一致 |
| 6 | 归档与日志留存 | 归档目录、日志轮转 | 满足审计天数且无磁盘风险 |
| 7 | 连接来源分布 | `SELECT CLNT_IP, COUNT(*) FROM V$SESSIONS GROUP BY CLNT_IP;` | 是否有新应用未报备接入 |
| 8 | 容量趋势 | 数据/归档/备份目录周增长率 | 预测剩余天数 |
| 9 | 告警质量 | 误报/漏报复盘 | 静默是否有变更单、是否自动到期 |
| 10 | 变更核对 | 本周变更单 vs 参数/对象实际状态 | 未登记变更（配置漂移） |

```sql
-- 周检：慢 SQL 总消耗 Top N（需 ENABLE_MONITOR=1）
SELECT SQL_ID, N_RUNS, EXEC_TIME/1000 AS LAST_EXEC_SEC, FINISH_TIME, SQL_TEXT
  FROM V$LONG_EXEC_SQLS
 ORDER BY N_RUNS * EXEC_TIME DESC
 FETCH FIRST 20 ROWS ONLY;

-- 周检：连接来源
SELECT CLNT_IP, CLNT_VER, COUNT(*) AS CNT
  FROM V$SESSIONS GROUP BY CLNT_IP, CLNT_VER ORDER BY CNT DESC;
```

---

## 4. 🌙 月检清单

| # | 检查项 | 方法 | 产出 |
| :--- | :--- | :--- | :--- |
| 1 | **Switchover 演练** | 维护窗口内计划切换 + 回切 | 应用自动重连、归档回 Valid、原主库降为 Standby |
| 2 | 备份灾难恢复演练 | 异地/隔离环境全链路恢复 | RTO / RPO 实测值 |
| 3 | 性能基线对比 | 同口径压测 / AWR 月报 | 容量与性能趋势预测 |
| 4 | License / 证书有效期 | 官方工具或控制台查询 | 到期前 30 天发起续期 |
| 5 | 版本与补丁 | `V$VERSION` 对齐厂商支持策略 | 升级评估与窗口计划 |
| 6 | 账号与权限复核 | 应用账号权限、长期未用账号 | 最小权限整改清单 |
| 7 | 审计与合规 | 审计日志完整性、口令轮换记录 | 合规报告 |
| 8 | 文档与拓扑 | ①~⑦ 文档、端口表、OGUID 表 | 与现场一致性校准 |
| 9 | 巡检脚本自查 | 脚本只读性、脱敏、日志留存 | 禁止脚本内含口令 |

> ⚠️ **Switchover 演练是月检的核心项**。只在纸面上写「主备正常」，不等于切换真的能成功；演练必须包含应用连接串走 `dm_svc.conf` 服务名的验证（见 ②）。

---

## 5. 🧾 巡检脚本骨架（只读 + 脱敏）

```bash
#!/bin/bash
# 达梦 DM8 只读巡检骨架 —— 口令由环境/密钥管理注入，禁止写入脚本
set -euo pipefail
OUT="/var/log/dm-inspect/$(date +%F)"
mkdir -p "$OUT"

# 1) 主机层
df -h /dmdata /dmarch /dmbak          > "$OUT/disk.txt"
vmstat 1 3                            > "$OUT/vmstat.txt"
iostat -x 1 3                        > "$OUT/iostat.txt" 2>/dev/null || true
ps -ef | grep -E 'dmserver|dmwatcher|dmmonitor' | grep -v grep > "$OUT/proc.txt"

# 2) 数据库层：用 disql 执行只读 SQL 片段，输出到文件
#    disql <USER>/<PASSWORD_FROM_ENV>@<HOST>:<PORT> \`<SQL_FILE>\` 形式以随版本手册核对
#    此处仅示意，不在脚本中硬编码口令

# 3) 守护层：通过监视器接口导出 show / tip 结果
#    具体命令与输出路径以随版本官方手册为准

# 4) 结果归档与差异比对（与上一日基线比）
echo "巡检产物：$OUT"
```

**脚本编写红线：**

| 红线 | 说明 |
| :--- | :--- |
| 只读 | 巡检脚本禁止 `ALTER` / `DROP` / `UPDATE` / 清理类命令 |
| 无口令 | 口令走环境变量/密钥管理，脚本与产物中都不出现 |
| 脱敏 | 输出文件不含真实主机名、内网域名、真实公网 IP、账号口令 |
| 可回溯 | 产物按日期留存，保留期满足审计要求 |
| 幂等 | 重复执行不产生副作用，不重复创建临时对象 |

---

## 6. 🔁 闭环路径

```text
发现异常
  → 定级（P0 数据风险 / P1 高可用受损 / P2 退化 / P3 趋势）
  → 建工单：现象、证据路径、影响范围、建议动作
  → 责任人 + 处理时限
  → 处理（走变更单；涉及 ⑤ 的按四步排障路径）
  → 复核：同一检查项复测通过
  → 归档：证据、处理过程、根因、改进项
  → 反哺：把新发现的检查项补进日/周/月清单，把阈值补进 ④ 告警规则
```

---

## 7. 📊 巡检健康度看板建议

| 指标 | 目标 |
| :--- | :--- |
| 日检完成率 | 100% |
| P1 项闭环时长 | 按 SLA |
| 备份还原演练成功率 | 100%（每次都要还原，不只看备份任务成功） |
| 归档 Valid 时长占比 | 趋近 100% |
| 静默告警占比 | 有变更单且自动到期，长期静默为 0 |
| 配置漂移项数 | 逐月下降 |
| 未登记变更数 | 0 |

---

## 8. ⚠️ 常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 只看「备份任务成功」 | 必须做还原演练，验证可读可查 |
| 只巡检主库 | 备库、守护进程、监视器、归档目录同等重要 |
| 把归档 Valid 当完全一致 | 结合 Redo 重演进度（见 ① / ⑤） |
| 巡检脚本带明文口令 | 密钥注入 + 产物脱敏 |
| 静默告警不设到期 | 变更单 + 自动到期 + 周检复核 |
| 演练不做回切 | Switchover 后必须回切并确认原主库重新加入 |
| 发现项不闭环 | 每条异常都要有工单与复核记录 |

---

## 9. 📚 官方依据与边界

- 现场基线收集项、动态视图、AWR / SQL 日志：达梦在线服务平台《DM8 性能诊断》。
- `INST_ERROR_TIME`（默认 15 秒）、`INST_AUTO_RESTART`（默认 0）、`INST_RECOVER_TIME`（默认 60 秒）等配置语义：《DM8 配置文件说明》。
- 归档 Valid/Invalid、Switchover 与自动历史数据同步、原主库自动降为 Standby：官方《数据守护集群》。
- 目录阈值、留存天数、演练频率均为**示例基线**，须按业务 SLA 与合规要求调整；命令参数、License 查询方式随版本演进，以随版本交付的官方手册为准。
