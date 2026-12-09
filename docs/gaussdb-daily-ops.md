# ③ GaussDB 日常操作速查

> **本文是「GaussDB」运维系列的第 ③ 篇**，面向值班：查状态、启停、连库、看会话与锁、改参数、备份恢复、日志收集、巡检。工具链以 `gsql` / `gs_om` / `gs_check` / `gs_guc` / `gs_dump` 为主。依据华为云 GaussDB 工具指南与 openGauss 官方工具/命令参考文档（内核同源，商用实例以对应版本华为云文档为准）。
>
> 参考：[openGauss gs_check](https://docs.opengauss.org/zh/docs/7.0.0-RC3/tool_and_commandreference/gs_check.html) · [GaussDB 工具指南（gsql / 会话视图）](https://support.huaweicloud.com/intl/en-us/tg-gaussdb-cent-v2/tg-gaussdb-cent-v2-pdf.pdf) · [GaussDB 分布式 WDR](https://support.huaweicloud.com/intl/ar-mena/distributed-ref-v10-gaussdb/gaussdb-08-1719.html)
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [② 业务对接规范](/gaussdb-business) · [④ 监控告警建设](/gaussdb-alerting) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑥ 性能调优指南](/gaussdb-tuning) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🚦 集群状态与启停

```bash
# 集群状态查询（示意，输出格式以随版本官方文档为准）
gs_om -t status
gs_om -t status --detail

# 集群启停（生产走变更窗口，参数以随版本官方文档核对）
gs_om -t start
gs_om -t stop

# 单实例层工具（示意）
gs_ctl query
cm_ctl query
```

| 动作 | 注意 |
| :--- | :--- |
| 查状态 | 关注 CN / DN / GTM / CM 各实例状态是否一致，是否有主备异常 |
| 停集群 | 先确认无业务长事务与进行中的备份；变更后逐项复核 |
| 起集群 | 起完立即跑一次 `gs_check -e inspect` 类场景确认环境健康 |
| 单节点操作 | 滚动执行，一次一个节点，观察主备同步恢复后再继续 |

---

## 2. 🔌 连接与基础查询

```bash
# gsql 连接（口令由环境/密钥注入，禁止写进命令行历史）
gsql -h <CN_VIP> -p <PORT> -d <DATABASE> -U <APP_USER> -W '<PASSWORD_FROM_ENV>'
```

```sql
-- 会话与连接（工具指南给出的官方示例）
SELECT COUNT(*) FROM dv_sessions;
SELECT COUNT(*) FROM PG_STAT_ACTIVITY WHERE DATNAME = '<DATABASE>';
SELECT DATNAME, DATCONNLIMIT FROM PG_DATABASE WHERE DATNAME = '<DATABASE>';
SELECT ROLNAME, ROLCONNLIMIT FROM PG_ROLES WHERE ROLNAME = '<APP_USER>';

-- 活跃会话与等待（排障第一现场）
SELECT * FROM PG_STAT_ACTIVITY WHERE STATE <> 'idle';
SELECT * FROM PG_THREAD_WAIT_STATUS LIMIT 50;
```

| 视图 | 用途 |
| :--- | :--- |
| `PG_STAT_ACTIVITY` | 会话状态、当前 SQL、等待事件 |
| `PG_THREAD_WAIT_STATUS` | 线程等待状态（WDR 等待事件清单引用该视图） |
| `dv_sessions` | 会话数统计（工具指南示例） |
| `PG_LOCKS` | 锁信息 |
| `pg_stat_database` | 库级统计 |

> 📌 官方工具指南提示：gsql 建链有 **5 分钟超时**，`-h` / `-p` 写错会表现为「wait ... timeout expired」。值班遇到连接超时先核对主机端口，别急着重启集群。

---

## 3. ⚙️ 参数查看与修改（gs_guc）

```bash
# 查看/设置 GUC 参数（示意，参数名与取值以随版本官方文档为准）
gs_guc check -D <DATADIR> -c "<PARAM>"
gs_guc set   -D <DATADIR> -c "<PARAM>=<VALUE>"
gs_guc reload -D <DATADIR> -c "<PARAM>=<VALUE>"
```

```sql
-- 会话级确认当前值
SHOW <PARAM>;
SELECT NAME, SETTING, CONTEXT FROM PG_SETTINGS WHERE NAME LIKE '%<KEY>%';
```

| 类别 | 代表参数（以随版本官方文档为准） | 原则 |
| :--- | :--- | :--- |
| 连接 | `max_connections` 等 | 与连接池预算联动核算 |
| 内存 | `shared_buffers` / `work_mem` 等 | 先保证 OS 余量，避免 swap |
| 分布式执行 | 下推 / Stream 相关 GUC | 优先改 SQL 与分布键（见 ⑥） |
| 默认分布方式 | `default_distribution_mode` 一类参数 | 建表规范优先于改默认值 |
| 慢 SQL / 日志 | 慢 SQL 阈值、日志相关参数 | 诊断窗口开，用完恢复 |

> ⚠️ **改参数前记录原值**（`gs_guc check` 输出 + `PG_SETTINGS` 快照），确认是 `reload` 生效还是需要重启，并在主备/所有 CN/DN 上一致变更。只改一个节点会导致切换后行为不一致。

---

## 4. 💾 备份与恢复

```bash
# 逻辑备份恢复（示意，参数以随版本官方工具指南为准）
gs_dump -h <CN_VIP> -p <PORT> -U <USER> -f /dmp/app_schema.dmp -n <SCHEMA> <DATABASE>
gs_restore -h <CN_VIP> -p <PORT> -U <USER> -d <DATABASE> /dmp/app_schema.dmp

# 数据导入：gs_loader 把控制文件语法转换成 COPY 语义导入（官方工具指南）
# 使用前须确保 gs_loader 版本与 gsql、数据库版本一致
gs_loader control=<CTL_FILE> -h <CN_VIP> -p <PORT> -d <DATABASE> -U <USER>
```

| 场景 | 选型 | 要点 |
| :--- | :--- | :--- |
| 全库灾备 | 物理备份 / 云上备份 | 定期做还原演练（⑦） |
| 单 schema / 单表 | `gs_dump` / `gs_restore` | 注意分布键定义、依赖对象顺序、序列起点 |
| 批量数据导入 | `gs_loader`（转 COPY） | 版本一致性；大批量后收集统计信息 |
| 增量 / 时间点恢复 | 按随版本官方备份方案 | 与 WDR 快照、日志留存配合 |

> ⚠️ **`gs_loader` 版本必须与 gsql 与数据库版本一致**（官方工具指南明确）。版本不匹配是导入失败的常见原因。

---

## 5. 🔍 巡检与诊断（gs_check / WDR / 日志）

```bash
# 单项检查与场景检查（openGauss 官方语法，商用 GaussDB 以对应版本文档核对）
gs_check -i CheckXXX -L                 # 本地执行单项
gs_check -i CheckXXX                    # 非本地执行单项
gs_check -e inspect                     # 例行巡检场景
gs_check -e health                      # 健康检查场景
gs_check -e upgrade                    # 升级前检查
gs_check -e install                     # 安装相关检查

# 常用可选参数
#   -U <USER>  -l <LOGFILE>  -o <OUTPUTDIR>  --skip-root-items
#   --skip-items  --set  --time-out=SECS  --disk-threshold=PERCENT  --routing
```

**官方检查项示例（来自 GaussDB / openGauss 巡检文档）：**

| 检查项 | 官方判定要点 |
| :--- | :--- |
| `CheckBPHitRatio` | 缓冲池命中率是否超过阈值（95%） |
| `CheckWorkloadTrx` | 事务回滚率是否过高（1%） |
| `CheckSlowQueryLog` | 按最新阈值（1000）检查慢 SQL 日志 |
| `CheckVacuumStatus` | 最近 30 分钟无 autovacuum 日志则检查不通过 |
| `CheckDataDiskUsage` / `CheckLogDiskUsage` | DN 数据目录 / 日志目录使用率低于 90% 才通过 |
| `CheckNetWorkDrop` | 1 分钟内各 IP 丢包率不超过 1% |
| `CheckUsedPort` | 随机端口范围与占用比例检查 |
| `CheckIntegrity` | 各节点 GaussDB 的 sha256 值一致才通过 |
| `CheckDnWait` | 系统表中存在 wait 状态实例则记录 |
| `CheckThreadPool` / `CheckBiggestTable` | 线程池使用率 / 最大表采集 |
| `CheckDBStat` / `CheckClusterStmt` / `CheckSQLTypeDist` | 数据库统计 / 归一化 SQL / SQL 类型分布采集 |

```bash
# 结果状态（官方 gs_check 说明）
# OK / NG（检查项完成但结果不通过） / WARNING / ERROR（检查项内部错误，未完成）
```

**WDR 报告（时间段负载诊断）：**

```text
WDR 报告包含：Database Stat、Load Profile、Instance Efficiency Percentages、
Top 10 Events by Total Wait Time、Wait Classes by Total Wait Time、Host CPU、
IO Profile、Memory Statistics、Time Model、SQL Statistics、Wait Events、
Cache IO Stats、Utility status、Object stats、Configuration settings、SQL Detail
→ 用于 ⑥ 调优与 ⑦ 月度基线对比
```

```bash
# 日志与诊断信息收集（示意）
gs_collector --begin <TIME> --end <TIME> -o <OUTPUTDIR>
```

---

## 6. 🧹 日志与空间维护

| 对象 | 维护动作 |
| :--- | :--- |
| 实例日志 | 按大小/日期轮转，保留满足审计要求的最少天数 |
| 慢 SQL 日志 | 诊断窗口提高采样，用完恢复阈值 |
| CN / DN / CM 日志 | 主备异常、切换事件第一现场 |
| 数据目录 / 日志目录 | 官方阈值 90%（`CheckDataDiskUsage` / `CheckLogDiskUsage`），超线即处理 |
| 备份集 | 校验完整性、异地留存、定期还原演练 |
| WDR 快照 | 定期生成并归档，作为性能基线 |

```bash
# 只读空间检查
df -h <DATA_DIR> <LOG_DIR> <BACKUP_DIR>
du -sh <LOG_DIR> 2>/dev/null
```

---

## 7. 📟 值班速查表

| 我要… | 动作 |
| :--- | :--- |
| 看集群状态 | `gs_om -t status` |
| 看会话数 | `SELECT COUNT(*) FROM PG_STAT_ACTIVITY;` |
| 看等待事件 | `PG_THREAD_WAIT_STATUS` / 活跃会话 |
| 看锁 | `PG_LOCKS` |
| 查参数 | `SHOW <PARAM>;` / `PG_SETTINGS` / `gs_guc check` |
| 改参数 | `gs_guc set/reload`，先记录原值 |
| 做巡检 | `gs_check -e inspect`，逐项看 OK/NG/WARNING/ERROR |
| 做时间段诊断 | 生成 WDR 报告 |
| 收日志 | `gs_collector` |
| 做逻辑备份 | `gs_dump` / `gs_restore` |
| 批量导入 | `gs_loader`（先核对版本一致） |
| 统计信息 | 导入/大批量变更后重新收集（见 ⑥） |

---

## 8. ⚠️ 日常操作常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 只改一个节点的参数 | 所有 CN/DN 一致变更，记录原值 |
| `gs_loader` 版本 mismatch | 与 gsql、数据库版本对齐 |
| 备份任务成功就当可恢复 | 定期还原演练（⑦） |
| 忽略 `CheckVacuumStatus` | 长事务阻塞 vacuum 会拖垮后续清理 |
| 数据/日志目录逼近 90% | 按官方阈值提前扩容或清理 |
| 把 gs_check 的 WARNING 当通过 | 逐项确认，NG/WARNING 都要建工单 |
| 改 `pg_hba.conf` 里数据库主机配置 | 官方明确禁止（见 ②⑤） |

---

## 9. 📚 官方依据与边界

- `gs_check` 的 `-i` / `-e` 语法、`inspect` / `upgrade` / `binary_upgrade` / `health` / `install` 场景、`--skip-root-items` / `--set` / `--time-out` / `--disk-threshold` 等参数、OK/NG/WARNING/ERROR 状态：docs.opengauss.org 工具与命令参考。
- 检查项判定阈值（缓冲命中 95%、回滚率 1%、autovacuum 30 分钟、磁盘 90%、丢包 1%、sha256 一致性等）：华为云 GaussDB / HCS `gs_check` 检查项文档。
- `gsql` 连接超时、`dv_sessions` / `PG_STAT_ACTIVITY` / `PG_ROLES` / `PG_DATABASE` 查询示例、`gs_loader` 版本要求、`pg_hba.conf` 提示：华为云《GaussDB 工具指南》。
- **命令参数、GUC 参数名、检查项名称与阈值随版本演进**，以实例所对应版本的华为云官方文档为准；本文命令均为结构示意，路径、账号、口令用占位符。
