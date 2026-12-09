# ⑦ MySQL 巡检工作清单

> **本文是「MySQL」运维系列的第 ⑦ 篇**，把故障前置为预防：日/周/月三级清单 + 只读巡检脚本 + **备份有效性（PITR）演练** + 异常闭环。重点盯告警覆盖不到的慢变量：备份是否真能恢复、配置漂移、账号权限、binlog 保留链、慢查询趋势。配套 [④ 监控告警建设](/mysql-alerting)、[⑤ 故障处理手册](/mysql-troubleshooting)。
>
> 相关阅读：[① 主从部署与高可用选型](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [⑥ 性能调优指南](/mysql-tuning)

---

## 1. 🗓️ 三级巡检设计

| 频次 | 目标 | 形式 | 耗时 |
| :--- | :--- | :--- | :--- |
| **日检** | 抓"今天可能出事"的信号 | 只读脚本 + 告警复核 | <10 min |
| **周检** | 抓趋势（容量、慢 SQL、锁、账号、配置漂移） | 看板 + 人工判读 | 20~30 min |
| **月检** | 抓结构性风险（PITR 演练、切换演练、版本/权限） | 评审 + 演练 | 半天 |

---

## 2. ☀️ 日检清单

| # | 检查项 | 命令 / 指标 | 合格判据 |
| :--- | :--- | :--- | :--- |
| 1 | 实例存活 | `SELECT 1` / 端口 | 正常返回 |
| 2 | 连接水位 | `Threads_connected / max_connections` | < 80% |
| 3 | 拒绝连接 | `Connection_errors_max_connections` 增量 | 0 |
| 4 | 活跃线程 | `Threads_running` | 无持续堆积 |
| 5 | 慢查询 | `Slow_queries` 速率 | 不超基线 3 倍 |
| 6 | 锁等待 | `sys.innodb_lock_waits` | 无长时间等待 |
| 7 | 长事务 | `information_schema.innodb_trx` | 无超过阈值的未提交事务 |
| 8 | 复制 | `SHOW REPLICA STATUS\G` | IO/SQL 均 Yes、延迟在 SLA 内 |
| 9 | 磁盘 | 数据盘 / binlog 盘 / tmpdir | < 85%，预测 >7 天 |
| 10 | **备份** | 距上次成功全备时长 | 符合备份策略（如 <25h） |
| 11 | binlog 链 | `SHOW BINARY LOGS` | 完整、覆盖副本与 PITR 所需窗口 |
| 12 | 未处理告警 | 值班系统 | P1/P2 无遗留 |

### 可落地巡检脚本（只读）

```bash
#!/usr/bin/env bash
# mysql_daily_check.sh —— 只读巡检，不执行任何写操作
# 凭据走 mysql_config_editor 的 --login-path，口令不进脚本
set -euo pipefail
LP="${LOGIN_PATH:-prod-main}"
OUT="/var/log/mysql-inspection/daily-$(date +%F).log"
mkdir -p "$(dirname "$OUT")"
exec > >(tee -a "$OUT") 2>&1
MYSQL=(mysql --login-path="$LP" -N -B -e)

echo "=== MySQL 日检 $(date '+%F %T') ==="
echo "--- 1. 版本与连接 ---"
"${MYSQL[@]}" "SELECT VERSION(); SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Max_used_connections','Connection_errors_max_connections','Slow_queries'); SHOW GLOBAL VARIABLES LIKE 'max_connections';"

echo "--- 2. 长事务 ---"
"${MYSQL[@]}" "SELECT trx_id, trx_mysql_thread_id, trx_started, trx_state FROM information_schema.innodb_trx ORDER BY trx_started LIMIT 10;"

echo "--- 3. 锁等待 ---"
"${MYSQL[@]}" "SELECT waiting_pid, blocking_pid, wait_age_secs FROM sys.innodb_lock_waits LIMIT 10;"

echo "--- 4. 复制状态 ---"
mysql --login-path="$LP" -e "SHOW REPLICA STATUS\G" | grep -E 'Running|Seconds_Behind|Last_.*Error|Auto_Position' || echo "（非副本或 MGR 形态，按拓扑核对）"

echo "--- 5. binlog 与磁盘 ---"
"${MYSQL[@]}" "SHOW BINARY LOGS;" | tail -3
df -h | grep -E '(mysql|/data|/var/lib)' || true

echo "=== 日检结束，异常项请转 ⑤ 故障处置流程 ==="
```

> 📌 脚本**只做只读检查**：不放 `KILL`、`PURGE BINARY LOGS`、`RESET REPLICA`、任何 DDL/DML。巡检账号用**只读权限**（③②）。输出归档便于趋势对比，脚本纳入 Git 管理。

---

## 3. 📅 周检清单

| # | 检查项 | 方法 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | 容量趋势 | 数据文件 7 日增长率、binlog 日增量 | 推算写满天数，提前扩容/归档 |
| 2 | 慢 SQL TOP | `events_statements_summary_by_digest` / `sys.x$statement_analysis` | 新增慢 SQL、总耗时大头、执行计划突变 |
| 3 | 索引健康 | `sys.schema_redundant_indexes` / `schema_unused_indexes` | 冗余索引、可 `INVISIBLE` 观察的候选（⑥） |
| 4 | **配置漂移** | `SHOW VARIABLES` + `performance_schema.persisted_variables` 比对基线 | 故障期临时改的双一、`long_query_time`、`max_connections` 是否回写（⑤⑥） |
| 5 | 账号与权限 | `mysql.user` / `SHOW GRANTS` | `'%'` 主机、全权限账号、离职账号、临时授权（②） |
| 6 | 复制一致性 | GTID 集合差、心跳延迟、必要时数据校验 | 心跳延迟与 `Seconds_Behind_Source` 双线对照（④） |
| 7 | binlog 保留链 | 最早 binlog 时间、备份时间点 | 是否覆盖 PITR 窗口与所有副本（③⑤） |
| 8 | 表结构异常 | 无主键表、字符集非 utf8mb4、超大表 | MGR 兼容性、迁移风险（①②） |
| 9 | 告警有效性 | 近 7 天 P1/P2 触发与响应 | 误报规则、未响应告警 |

> ⚠️ **配置漂移是周检最有价值的一项**：`SET GLOBAL` 改了但没 `SET PERSIST`、或持久化了却没进配置管理平台，重启后回退；反之，故障期临时放宽的双一参数若忘了恢复，会长期处于"可丢数据"状态。

---

## 4. 🗓️ 月检清单

| # | 检查项 | 判据 |
| :--- | :--- | :--- |
| 1 | **备份恢复演练（PITR）** | 隔离环境恢复全备 + `mysqlbinlog` 重放到指定时间点，抽样校验行数与业务样本（⑤） |
| 2 | **故障切换演练** | 主从切换 / MGR 成员离线，测**应用实际恢复时间**并验证读写正常 |
| 3 | 连接打满演练 | 测试实例逼近 `max_connections`，验证 P1 告警与管理连接可用 |
| 4 | 版本与生命周期 | 所用版本仍在官方支持期；8.0 脚本全部用新术语（①） |
| 5 | 配置与拓扑备份 | `my.cnf`、持久化变量、账号/角色、复制拓扑、GTID 状态纳入 GitOps |
| 6 | 证书与凭据 | TLS 证书剩余有效期 >30 天；口令无硬编码、无共享账号（②） |
| 7 | 主机内核复核 | 文件系统 xfs/noatime、swappiness、THP、I/O await（⑥） |
| 8 | 容量与成本 | 冷数据归档、binlog 保留期、冗余索引清理 |
| 9 | 文档与预案 | ①~⑦ 链接、变更单模板、回滚预案与实际配置一致 |

> 📌 **备份不等于能恢复**。PITR 依赖「全备 + 完整 binlog 链」两件东西，且 ROW 格式解析、时间点选择、导回流程都要真实走一遍（③⑤）。只做全备不演练，等于没有灾备方案。

---

## 5. 🔁 异常闭环路径

```text
巡检发现异常
  → 定级（P1 立即 / P2 当班 / P3 计划）
  → 现场留证（PROCESSLIST、REPLICA STATUS、innodb_trx、error log、binlog 清单）
  → 转 ⑤ 故障处理手册定位根因
  → 处置 + 验证（连接回落、慢 SQL 消失、复制追平、磁盘回落、数据校验通过）
  → 回写：巡检基线 / 告警阈值(④) / 配置管理平台 / 复盘改进项
  → 下周期复核改进项是否真正落地
```

| 异常 | 闭环判据 |
| :--- | :--- |
| 慢 SQL 突增 | 执行计划恢复、慢查询速率回到基线并稳定 1 天 |
| 复制延迟 | 心跳延迟与 GTID 集合均收敛，副本追平 |
| 备份异常 | 重新成功执行一次全备 + 完成隔离恢复演练 |
| 配置漂移 | 已恢复基线或有正式变更单留档 |
| 磁盘水位 | 扩容/归档后预测剩余 >30 天 |
| 证书临期 | 轮换完成并验证客户端连通 |

---

## 6. 📊 巡检报告模板（可填写）

```text
巡检周期：□日 □周 □月   日期：____-__-__   实例：____________
形态：□主从 □MGR   版本：________   执行/复核：________ / ________

【日检】SELECT 1 □  连接 ____/____  拒绝 ____  Threads_running ____
        慢查询 ____/min  锁等待 ____ 条  长事务最长 ____ s
        复制 IO/SQL □Yes/□Yes  延迟 ____ s  数据盘 ____%  binlog 盘 ____%
        距上次成功全备 ____ h   binlog 链 □完整   未处理告警 ____ 条

【周检】7 日数据增长 ____%  TOP 慢 SQL：________  冗余索引 ____ 个
        配置漂移项：________________  全权限/'%' 账号 ____ 个  证书剩余 ____ 天

【月检】PITR 演练 □通过 □需整改   切换演练 □通过（应用恢复 ____ s）
        版本支持期 □在期内   配置入 GitOps □是   THP/swappiness □符合基线

异常与处置：____________________________________________
改进项 / 负责人 / 截止：________________________________
结论：□巡检通过 □带风险运行（说明：____________）
```

---

## 7. 🕳️ 常见坑速查

1. **巡检脚本里放写操作/高危命令**：一次误 `PURGE BINARY LOGS` 就可能切断 PITR 链。
2. **只查"备份任务成功"不演练恢复**：binlog 链断、ROW 解析、导回流程全在演练时才暴露。
3. **把告警当巡检**：配置漂移、账号权限、证书、版本生命周期没人管。
4. **只盯 `Seconds_Behind_Source`**：需心跳延迟与 GTID 集合差双线复核（④）。
5. **临时参数不留痕**：放宽的双一或 `max_connections` 长期悬挂（⑤⑥）。
6. **MGR 只巡检单节点成员状态**：要看全组 `MEMBER_STATE` 与多数派（①④）。
7. **`schema_unused_indexes` 一显示未用就删索引**：统计窗口不足会误删，先用 `INVISIBLE` 观察（⑥）。
8. **巡检结论无复核人**：一人自查自签，风险长期挂账。
