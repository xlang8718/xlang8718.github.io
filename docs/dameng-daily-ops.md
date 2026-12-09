# ③ 达梦 DM8 日常操作速查

> **本文是「达梦 DM8」运维系列的第 ③ 篇**，面向值班同学：启停、连库、看状态、改参数、备份还原、导入导出、主备切换、日志维护。命令以达梦在线服务平台《DM8 运维》《性能诊断》《配置文件说明》官方手册为骨架，具体参数值一律以随版本手册核对。
>
> 参考：[DM8 配置文件说明](https://eco.dameng.com/document/dm/zh-cn/pm/configuration-description.html) · [DM8 性能诊断](https://eco.dameng.com/document/dm/zh-cn/ops/performance-diagnosis.html) · [数据守护集群](https://eco.dameng.com/document/dm/zh-cn/start/dm-cluster.html)
>
> 相关阅读：[① 集群部署与高可用架构](/dameng-cluster) · [② 业务对接规范](/dameng-business) · [④ 监控告警建设](/dameng-alerting) · [⑤ 故障处理手册](/dameng-troubleshooting) · [⑥ 性能调优指南](/dameng-tuning) · [⑦ 巡检工作清单](/dameng-inspection)

---

## 1. 🚦 启停实例

```bash
# 命令行前台启动（排障时常用，便于直接看输出）
dmserver /dmdata/DAMENG/dm.ini

# 后台/服务方式（生产推荐，纳入 systemd 或达梦服务脚本）
# 具体服务名与注册方式以随版本官方手册为准
systemctl start <DMSERVICE>
systemctl status <DMSERVICE>
systemctl stop <DMSERVICE>
```

```bash
# DSC 场景必须按序启动（示意）
dmcss     dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
dmasmsvr  dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
dmserver  /home/dmdba/dmdsc/DSC0/dm.ini dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
```

| 动作 | 注意 |
| :--- | :--- |
| 停库 | 先确认无业务长事务；主备集群**先停守护进程再停实例**，避免守护进程误判故障触发自动接管 |
| 起库 | 主备集群按「实例 → 守护进程 → 监视器」顺序；Mount 状态下改模式是部署期的动作 |
| 前台启动 | 只用 `dmserver` 拉起时不会自动拉起守护进程，切换能力处于缺失状态，值班务必确认 |

---

## 2. 🔌 连接与基础查询（disql）

```bash
disql <USER>/<PASSWORD>@<HOST>:<PORT>
```

```sql
-- 版本与实例身份
SELECT * FROM V$VERSION;
SELECT INSTANCE_NAME, STATUS$, MODE$ FROM V$INSTANCE;

-- 会话、事务、锁等待、内存池（官方性能诊断现场收集项）
SELECT COUNT(*) FROM V$SESSIONS;
SELECT COUNT(*) FROM V$TRX;
SELECT * FROM V$TRXWAIT;
SELECT * FROM V$MEM_POOL;

-- 当前会话数按客户端 IP 聚合（排查连接泄漏）
SELECT CLNT_IP, CLNT_VER, COUNT(*) FROM V$SESSIONS GROUP BY CLNT_IP, CLNT_VER;

-- 参数查询
SELECT NAME, VALUE FROM SYS.V$PARAMETER WHERE NAME LIKE 'ENABLE_MONITOR%';
SELECT * FROM SYS.V$PARAMETER WHERE NAME LIKE 'SVR_LOG%';
```

> 📌 官方《性能诊断》把 `V$VERSION`、`V$SESSIONS`、`V$TRX`、`V$TRXWAIT`、`V$MEM_POOL` 列为「现场信息收集」的标准项，值班交接班直接跑这一组即可建立基线。

---

## 3. ⚙️ 参数查看与修改

达梦参数分**静态 / 动态**，`SP_SET_PARA_VALUE` 的作用域参数决定是改内存、改配置文件还是两者都改；具体取值含义以随版本官方手册为准。

```sql
-- 查看参数类型与当前值
SELECT NAME, TYPE, VALUE, SYS_VALUE, FILE_VALUE FROM SYS.V$PARAMETER WHERE NAME = 'SVR_LOG';

-- 动态修改（作用域以随版本手册核对：1=内存+文件 / 2=仅文件 等）
CALL SP_SET_PARA_VALUE(1, 'SVR_LOG', 1);

-- 刷新 SQL 日志配置，使 sqllog.ini 的改动生效
CALL SP_REFRESH_SVR_LOG_CONFIG();

-- 慢 SQL 阈值（单位毫秒）
SELECT SF_GET_LONG_TIME();
CALL SP_SET_LONG_TIME(2000);
```

| 参数 | 用途 | 常见误区 |
| :--- | :--- | :--- |
| `ENABLE_MONITOR` | 打开监控，`V$LONG_EXEC_SQLS` 等视图才有数据 | 关着就查不到慢 SQL，容易误判「没有慢 SQL」 |
| `LONG_EXEC_SQLS_CNT` | 保留慢 SQL 条数，默认 1000 | 高峰期可能被刷掉，需按业务调整 |
| `SVR_LOG` | 启用 SQL 跟踪日志（`sqllog.ini`） | 全量开有性能与磁盘开销，按窗口开、用完关 |
| `ALTER_MODE_STATUS` | 是否允许直接改主备模式 | 生产集群通常置 0，改模式前先核对 |

---

## 4. 💾 备份与还原

```bash
# 脱机备份（dmrman，示意；路径与参数以随版本官方手册为准）
dmrman CTLSTMT="BACKUP DATABASE '/dmdata/DAMENG/dm.ini' FULL TO BK_FULL_01 BACKUPSET '/dmbak/BK_FULL_01'"

# 库级还原 + 恢复（目标库必须停）
dmrman CTLSTMT="RESTORE DATABASE '/dmdata/DAMENG/dm.ini' FROM BACKUPSET '/dmbak/BK_FULL_01'"
dmrman CTLSTMT="RECOVER DATABASE '/dmdata/DAMENG/dm.ini' FROM BACKUPSET '/dmbak/BK_FULL_01'"
```

```bash
# 逻辑导入导出（dexp / dimp，按 schema / 表粒度）
dexp <USER>/<PASSWORD>@<HOST>:<PORT> FILE=app_schema.dmp SCHEMAS=<APP_SCHEMA> LOG=dexp_app.log
dimp <USER>/<PASSWORD>@<HOST>:<PORT> FILE=app_schema.dmp SCHEMAS=<APP_SCHEMA> LOG=dimp_app.log
```

| 场景 | 选型 | 要点 |
| :--- | :--- | :--- |
| 全库灾备 | 物理备份（dmrman / 控制台） | 定期做**还原演练**，没还原过的备份不算备份 |
| 单表/单 schema 迁移 | `dexp` / `dimp` | 注意字符集、序列起点、依赖对象顺序 |
| 主备搭建 | 主库脱机备份 → 备机还原 | 数据守护要求备库基于主库备份，见 ① |
| 归档日志 | 归档备份与清理 | 归档目录满会导致主库挂起，纳入 ④ 告警 |

---

## 5. 🔁 主备集群日常动作

```text
# 监视器交互命令（示意，命令名以随版本官方手册为准）
show                查看守护系统状态
tip                 查看系统当前状态概览
switchover          计划内主备切换
takeover            备库接管（主库故障）
takeover force      强制接管（必须先确认归档 Valid）
open force          特殊场景强制 Open
list                列出可切换实例
```

| 动作 | 前置检查 | 后置检查 |
| :--- | :--- | :--- |
| Switchover | 主备归档 Valid、无长事务、应用可重连 | 角色互换、应用连接恢复、原主库重演追平 |
| Takeover | 主库确已故障、备库已重演完所有 REDO | 确认新主库 OPEN、原主库恢复后自动降为 Standby |
| Takeover Force | **归档 Valid 且用户确认数据一致** | 排查是否出现守护进程组分裂（见 ⑤） |
| 备库临时下线维护 | 守护进程自动置归档 Invalid | 恢复后确认自动历史数据同步完成、归档回 Valid |

> ⚠️ 官方明确：Takeover Force 若在主备数据不一致时执行，会引发**守护进程组分裂**。这是数据风险最高的日常命令，必须双人复核。

---

## 6. 🧹 日志与空间维护

| 对象 | 位置/名称 | 维护动作 |
| :--- | :--- | :--- |
| 实例运行日志 | `dm_实例名_YYYYMM.log` 类 | 按大小/日期轮转归档，保留满足审计要求的最少天数 |
| SQL 跟踪日志 | `dmsql_实例名_日期_时间.log` | 仅诊断窗口开启；用完关闭 `SVR_LOG` 并清理 |
| 守护进程日志 | `dmwatcher` 日志目录 | 主备状态异常时第一现场 |
| 监视器日志 | `dmmonitor` 日志目录 | 切换/接管审计凭据 |
| 归档日志 | `dmarch.ini` 目标目录 | 监控使用率，备份后按策略清理，**禁止直接 rm 正在使用的归档** |
| 备份集 | 备份目录 / 介质 | 校验完整性、定期异地拷贝 |

```bash
# 只读检查空间与日志增长（值班巡检片段）
df -h /dmdata /dmbak /dmarch
du -sh /dmdata/log /dmbak 2>/dev/null
find /dmdata/log -type f -mtime +30 -name '*.log' -print
```

---

## 7. 👤 常用对象操作

```sql
-- 建表空间 / 用户（示意，参数按现场规划）
CREATE TABLESPACE TS_APP DATAFILE 'TS_APP01.DBF' SIZE 1024;
CREATE USER APP_USER IDENTIFIED BY "<PASSWORD>" DEFAULT TABLESPACE TS_APP;
GRANT RESOURCE, PUBLIC TO APP_USER;

-- 收集统计信息（导入数据 / 大批量变更后必做，见 ⑥）
CALL DBMS_STATS.GATHER_SCHEMA_STATS('<APP_SCHEMA>', 100, TRUE, 'FOR ALL COLUMNS SIZE AUTO');

-- 慢 SQL 快查（需 ENABLE_MONITOR=1）
SELECT SQL_ID, SQL_TEXT, EXEC_TIME/1000 AS EXEC_SEC, FINISH_TIME, N_RUNS
  FROM V$LONG_EXEC_SQLS ORDER BY EXEC_TIME DESC;
```

---

## 8. 📟 值班速查表

| 我要… | 动作 |
| :--- | :--- |
| 看库是否活着 | `SELECT STATUS$, MODE$ FROM V$INSTANCE;` |
| 看谁占着连接 | `SELECT CLNT_IP, COUNT(*) FROM V$SESSIONS GROUP BY CLNT_IP;` |
| 看有没有锁等待 | `SELECT * FROM V$TRXWAIT;` |
| 看慢 SQL | `V$LONG_EXEC_SQLS`（先确认 `ENABLE_MONITOR`） |
| 改参数 | `SP_SET_PARA_VALUE`，先查 `V$PARAMETER` 的 TYPE |
| 开 SQL 日志 | `SVR_LOG=1` + `SP_REFRESH_SVR_LOG_CONFIG()`，用完关 |
| 做全库备份 | `dmrman BACKUP DATABASE ... FULL` |
| 计划切换 | 监视器 `switchover`，前后校验角色与应用连接 |
| 主库挂了 | 先确认归档 Valid，再 `takeover`；**不要直接 force** |

---

## 9. 📚 官方依据与边界

- 动态视图、`SP_SET_PARA_VALUE` / `SP_REFRESH_SVR_LOG_CONFIG` / `SP_SET_LONG_TIME` / `SF_GET_LONG_TIME`、AWR 与 SQL 日志：`eco.dameng.com`《DM8 性能诊断》《配置文件说明》。
- 主备切换命令、归档 Valid/Invalid、自动历史数据同步：官方《数据守护集群》。
- `dmrman` / `dexp` / `dimp` / `dminit` 的完整参数、`dm_svc.conf` 参数、服务单元名**随版本演进**，以随版本交付的官方手册为准；本文命令均为结构示意，口令与主机名用占位符。
