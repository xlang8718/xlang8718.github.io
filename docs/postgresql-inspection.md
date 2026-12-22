# ⑦ PostgreSQL 巡检工作清单

> **本文是「PostgreSQL」运维系列的第 ⑦ 篇**，把故障前置为预防：日/周/月三级清单 + 只读巡检脚本 + **备份可恢复性（PITR）演练** + 复制槽/WAL 堆积 + XID 回卷 + 配置漂移闭环。重点盯告警覆盖不到的慢变量：备份是否真能恢复、复制槽是否把 WAL 撑爆、事务 ID 是否逼近回卷、权限与参数是否悄悄漂移。配套 [④ 监控告警建设](/postgresql-alerting)、[⑤ 故障处理手册](/postgresql-troubleshooting)。
>
> 参考：[Monitoring Database Activity](https://www.postgresql.org/docs/current/monitoring.html) · [Routine Vacuuming](https://www.postgresql.org/docs/current/routine-vacuuming.html) · [Replication Slots](https://www.postgresql.org/docs/current/warm-standby.html#STREAMING-REPLICATION-SLOTS) · [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html) · [Continuous Archiving and Point-in-Time Recovery](https://www.postgresql.org/docs/current/continuous-archiving.html)
>
> 相关阅读：[① 集群部署与高可用选型](/postgresql-cluster) · [② 业务对接规范](/postgresql-business) · [③ 日常操作速查](/postgresql-daily-ops) · [④ 监控告警建设](/postgresql-alerting) · [⑤ 故障处理手册](/postgresql-troubleshooting) · [⑥ 性能调优指南](/postgresql-tuning)

---

## 1. 🗓️ 三级巡检设计

| 频次 | 目标 | 形式 | 耗时 |
| :--- | :--- | :--- | :--- |
| **日检** | 抓"今天可能出事"的信号 | 只读脚本 + 告警复核 | <10 min |
| **周检** | 抓趋势（容量、慢 SQL、膨胀、复制延迟、配置漂移） | 看板 + 人工判读 | 20~30 min |
| **月检** | 抓结构性风险（PITR 演练、切换演练、权限/版本） | 评审 + 演练 | 半天 |

> 📌 **巡检与告警的分工**：告警负责"实时打断"，巡检负责"慢变量与演练"。能做成告警的（连接打满、副本断开）交给 ④，巡检专注告警难以覆盖的**备份有效性、回卷余量、复制槽堆积、配置漂移**这类慢性风险。

---

## 2. ☀️ 日检清单

| # | 检查项 | 命令 / 指标 | 合格判据 |
| :--- | :--- | :--- | :--- |
| 1 | 实例存活 | `SELECT 1` / 端口探测 | 正常返回 |
| 2 | 连接水位 | `count(*) / max_connections` | < 80% |
| 3 | 空闲事务 | `pg_stat_activity` 中 `idle in transaction` | 无长时间停留 |
| 4 | 等待事件 | `pg_stat_activity.wait_event_type` | 无异常堆积 |
| 5 | 慢 SQL | `pg_stat_statements` 的 `mean_exec_time` 增量 | 不超基线 3 倍 |
| 6 | 锁等待 | `pg_locks` / `pg_stat_activity` 阻塞链 | 无长时间等待 |
| 7 | 复制状态 | `pg_stat_replication.state` | 流式且 `sync_state` 符合预期 |
| 8 | 复制延迟 | `write_lag` / `replay_lag` | 在 SLA 内 |
| 9 | 磁盘 | 数据盘 / WAL 盘 / 归档目录 | < 85%，预测 >7 天 |
| 10 | **备份** | 距上次成功全备时长 | 符合备份策略（如 <25h） |
| 11 | WAL/归档 | `pg_stat_archiver` 失败计数 | `last_failed_wal` 无推进 |
| 12 | 未处理告警 | 值班系统 | P1/P2 无遗留 |

### 可落地巡检脚本（只读）

```bash
#!/usr/bin/env bash
# pg_daily_check.sh —— 只读巡检，不执行任何写操作
# 凭据走 .pgpass（权限 600）或 PGPASSFILE 环境变量，口令不进脚本
set -euo pipefail
PGHOST="${PGHOST:-<pg-host>}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-<readonly-user>}"
PGDATABASE="${PGDATABASE:-postgres}"
OUT="/var/log/pg-inspection/daily-$(date +%F).log"
mkdir -p "$(dirname "$OUT")"
exec > >(tee -a "$OUT") 2>&1
PSQL=(psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -X -q -A -F '|')

echo "=== PostgreSQL 日检 $(date '+%F %T') ==="
echo "--- 1. 版本与连接水位 ---"
"${PSQL[@]}" -c "SELECT current_setting('server_version'); SELECT count(*) AS conn, current_setting('max_connections')::int AS max_conn FROM pg_stat_activity;"

echo "--- 2. 活跃/空闲事务 ---"
"${PSQL[@]}" -c "SELECT state, count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() GROUP BY state ORDER BY 2 DESC;"

echo "--- 3. 长事务（>10min）---"
"${PSQL[@]}" -c "SELECT pid, usename, state, now()-xact_start AS xact_age, left(query,60) FROM pg_stat_activity WHERE xact_start IS NOT NULL AND now()-xact_start > interval '10 minutes' ORDER BY xact_age DESC LIMIT 10;"

echo "--- 4. 复制状态与延迟 ---"
"${PSQL[@]}" -c "SELECT client_addr, state, sync_state, write_lag, replay_lag FROM pg_stat_replication;"

echo "--- 5. 复制槽 WAL 堆积 ---"
"${PSQL[@]}" -c "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained FROM pg_replication_slots ORDER BY restart_lsn;"

echo "--- 6. 归档状态 ---"
"${PSQL[@]}" -c "SELECT last_archived_wal, last_archived_time, failed_count, last_failed_wal FROM pg_stat_archiver;"

echo "--- 7. 磁盘（数据/WAL/归档）---"
df -h | grep -E '(pgdata|/var/lib/postgresql|/wal|/archive)' || true

echo "=== 日检结束，异常项请转 ⑤ 故障处置流程 ==="
```

> ⚠️ 脚本**只做只读检查**：不放 `VACUUM FULL`、`pg_terminate_backend`、`DROP REPLICATION SLOT`、任何 DDL/DML。巡检账号用**只读角色**（见 ②），输出归档便于趋势对比，脚本纳入 Git 管理。主机名、端口、用户名均为占位符。

---

## 3. 🌤️ 周检清单

| # | 检查项 | 命令 / 指标 | 关注点 |
| :--- | :--- | :--- | :--- |
| 1 | 表/索引膨胀 | `pg_stat_user_tables.n_dead_tup`、膨胀估算 | 高膨胀表安排维护窗口 |
| 2 | autovacuum 覆盖 | `last_autovacuum`、`n_dead_tup` | 死元组是否被及时清理 |
| 3 | **XID 回卷余量** | `age(datfrozenxid)`、`age(relfrozenxid)` | 距 `autovacuum_freeze_max_age` 的余量 |
| 4 | 慢 SQL 趋势 | `pg_stat_statements` TOP N | 是否出现新慢查询 |
| 5 | 命中率 | `pg_stat_database.blks_hit/blks_read` | 是否较基线下降 |
| 6 | 复制延迟趋势 | 一周 `replay_lag` 曲线 | 是否周期性抬高 |
| 7 | 配置漂移 | 关键参数与基线 diff | 非计划变更 |
| 8 | 角色权限 | `\du`、superuser 清单 | 新增/越权账号 |
| 9 | WAL 增长 | 每日 WAL 量趋势 | 是否异常放大 |

### XID 回卷余量检查（重点）

```sql
-- 库级：最老的未冻结事务年龄，接近 autovacuum_freeze_max_age（默认 2 亿）需警惕
SELECT datname, age(datfrozenxid) AS xid_age,
       current_setting('autovacuum_freeze_max_age')::bigint AS freeze_max
FROM pg_database
ORDER BY xid_age DESC;

-- 表级：找出最需要冻结的大表
SELECT relname, age(relfrozenxid) AS xid_age
FROM pg_stat_user_tables
ORDER BY xid_age DESC
LIMIT 10;
```

> ⚠️ 每表每约 20 亿事务必须 vacuum 一次，否则触发**拒绝写入**以防回卷。发现某库 `xid_age` 持续逼近阈值，先排查是否有长事务/`prepared transaction`/旧复制槽卡住 `xmin`，再在维护窗口执行普通 `VACUUM`（**不要**用 `VACUUM FULL`）。字段、默认值与告警阈值以随版本官方手册为准。

---

## 4. 🌙 月检清单

| # | 检查项 | 形式 | 合格判据 |
| :--- | :--- | :--- | :--- |
| 1 | **备份可恢复性（PITR）演练** | 恢复到临时实例至某时间点 | 成功恢复且数据一致 |
| 2 | 高可用切换演练 | 模拟主库故障切换 | RTO/RPO 达标、无脑裂 |
| 3 | 备份保留策略 | 检查归档与备份链 | 覆盖恢复窗口 |
| 4 | 账号与权限评审 | 清理离职/多余账号 | 无越权、无共享账号 |
| 5 | 版本与补丁 | 核对小版本 | 运行最新小版本 |
| 6 | 参数基线复核 | 与 ⑥ 调优基线对齐 | 变更均有记录 |
| 7 | 容量规划 | 磁盘/连接/增长趋势 | 未来 3 个月有余量 |

### PITR 演练（备份是否真能恢复，必须实测）

```bash
# 1) 取一份基础备份到临时目录（示例路径，按实际替换）
pg_basebackup -h <pg-host> -p 5432 -U <backup-user> \
  -D /tmp/pg-restore-test -R -X stream -P

# 2) 在临时实例上以恢复模式启动，配置 recovery_target_time 到已知时间点
#    restore_command 指向归档目录（示例路径）
#    recovery_target_action = 'promote'（细节以随版本官方手册为准）

# 3) 校验：连接临时实例，核对关键表行数与时间点一致性
psql -h <restore-host> -U <verify-user> -d <db> -c "SELECT count(*) FROM <key_table>;"
```

> 📌 **"有备份"不等于"能恢复"**。演练要覆盖：基础备份完整、WAL 归档链连续、`restore_command` 可用、恢复到目标时间点后数据一致。演练结果写入报告，失败即按 ⑤ 故障流程处理。所有路径、用户名、表名均为占位符。

---

## 5. 🧪 健康基线与阈值（示例，按业务调整）

| 指标 | 健康 | 关注 | 危险 |
| :--- | :--- | :--- | :--- |
| 连接水位 | < 60% | 60~80% | > 80% |
| 复制延迟 `replay_lag` | < 1s | 1~30s | > 30s |
| `age(datfrozenxid)` | < 1 亿 | 1~2 亿 | 逼近 2 亿 |
| 磁盘使用 | < 70% | 70~85% | > 85% |
| 缓存命中率 | > 99% | 95~99% | < 95% |
| 复制槽未回收 WAL | 很小 | 增长中 | 持续增大 |

> ⚠️ 上表为**通用起点**，不是官方硬指标；阈值须结合业务 SLA、数据量与 officially documented 默认值校准，并在 ④ 告警系统里落为规则。默认值与语义以随版本官方手册为准。

---

## 6. 🔁 异常闭环路径

```text
巡检发现异常
  → 记录到报告（指标值 + 时间点 + 上下文）
  → 判定：慢性风险(纳入周/月计划) / 需立即处置(转 ⑤ 故障手册)
  → 处置后复测确认
  → 若为反复出现：补一条告警(④) 或纳入调优(⑥)
  → 归档报告，作为下次基线
```

---

## 7. 🧭 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 巡检频次 | 日检可简化、周检按需 | 日检必做、月检演练强制 |
| 只读账号 | 可用较宽松账号 | 独立只读角色，最小权限 |
| 备份演练 | 可只在升级前做 | 定期 PITR 演练强制 |
| 阈值 | 放宽（数据量小） | 按 SLA 严格设定 |
| 脚本执行 | 可手工 | crontab 定时 + 日志归档 |

---

## 8. 📋 巡检报告模板（可复制）

```text
巡检日期：____   实例/集群：____   执行人：____
巡检范围：□ 日检 □ 周检 □ 月检

一、概览
 - 实例存活：□ 正常 □ 异常
 - 连接水位：____%    复制延迟：____    磁盘：____%

二、重点风险
 - XID 回卷余量：____（age(datfrozenxid)）
 - 复制槽 WAL 堆积：____
 - 距上次成功备份：____ 小时
 - 配置漂移项：____

三、异常清单
 | 项 | 指标值 | 判据 | 处置 |
 | __ | __ | __ | __ |

四、结论与行动项
 - 需立即处置：____（转 ⑤）
 - 纳入下次计划：____
 - 需补告警/调优：____（④/⑥）
```

---

## 9. 🧾 整理说明

- 本文命令、字段名、默认值与阈值均依据 postgresql.org 官方文档（Monitoring / Routine Vacuuming / Replication Slots / pg_dump / Continuous Archiving and PITR），**具体取值与版本边界以随版本官方手册为准**。
- 示例主机 `<pg-host>`、用户名 `<readonly-user>`、`<backup-user>`、路径与表名均为**占位符**，不含真实信息；IP 若出现均为 RFC5737/RFC1918 文档示例段。
- 巡检脚本严格只读，口令不落盘（`.pgpass` 权限 600 或环境变量注入）。
- 至此 PostgreSQL ①~⑦ 系列收官。`autovacuum_freeze_max_age`、复制槽保留 WAL 等语义在不同版本有差异，升级或大版本变更后须重新核对官方手册。

---

**相关阅读**：[⑤ 故障处理手册](/postgresql-troubleshooting) · [⑥ 性能调优指南](/postgresql-tuning)
