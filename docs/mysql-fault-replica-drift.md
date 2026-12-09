# MySQL 故障专项：延迟正常，数据却对不上（主从静默漂移）

> **本文是「MySQL 典型故障专项」第 3 篇**，也是 [⑤ 故障处理手册](/mysql-troubleshooting) 场景四「复制中断」的补集。⑤ 处理的是**复制链路断了**；本文处理的是更隐蔽的一种：**链路全绿、`Seconds_Behind_Source=0`、没有任何报错，但主从数据早已分叉**。
>
> 官方依据：dev.mysql.com《MySQL 8.0 Reference Manual》Replication / GTID / `SHOW REPLICA STATUS` / `binlog_format` / `super_read_only` / `sql_slave_skip_counter`（及其与 GTID 的冲突）章节。文中事故形态取自公开技术复盘里反复出现的典型案例（对账差一笔、延迟曲线却很平），**校验工具为第三方产品，已明确标注**。
>
> 相关阅读：[① 主从部署与高可用](/mysql-cluster) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection) · 本系列 [第 1 篇：MDL 连锁阻塞](/mysql-fault-mdl-lock) · [第 2 篇：隐式转换索引失效](/mysql-fault-implicit-cast)

---

## 1. 🎬 故障现场：所有指标都绿，对账差了一笔

```text
T+0    财务对账：从库报表总额与主库差一笔订单
T+5min DBA 查从库：SHOW REPLICA STATUS\G
       Replica_IO_Running: Yes   Replica_SQL_Running: Yes
       Seconds_Behind_Source: 0   Last_SQL_Error: （空）
       监控延迟曲线一直很平，没有任何告警
T+20min 按订单号比对：主库状态 = 已支付，从库状态 = 待支付
       复制在跑，但那一笔事务从未在从库生效
T+40min 追溯：一周前一次复制报错 1062，有人在从库执行过跳过动作
       跳过后复制"恢复正常"，丢掉的那条事务再也没人发现
```

**核心认知**：`SHOW REPLICA STATUS` 回答的是「**复制链路还活着吗**」，不回答「**数据一样吗**」。前者是可用性，后者是正确性。这两件事必须由不同的手段分别验证。

> ⚠️ **先保现场**：导出主、从两端 `SHOW REPLICA STATUS\G`、`SHOW GLOBAL VARIABLES LIKE 'gtid%'`、binlog 清单、疑似差异表的时间线。**不要为了"修好"而直接在从库改数据**，那会造成二次分叉。

---

## 2. 🧬 四类静默漂移的来源

| 类别 | 机理 | 隐蔽性 |
| :--- | :--- | :--- |
| **① 非确定性语句（STATEMENT 格式）** | binlog 存 SQL 原文，从库重放时 `UUID()`、`RAND()`、`SYSDATE()` 重新求值；`LIMIT` 不带 `ORDER BY` 取哪几行由引擎决定 | 两边"都成功执行"，结果不同 |
| **② GTID 空洞 / 跳过事务** | 复制报错后用 `sql_slave_skip_counter` 或注入空事务跳过，从库 `gtid_executed` 缺一条；复制继续跑，一切正常 | 最高：状态全绿 |
| **③ 并行回放冲突** | 多线程复制（`replica_parallel_workers>0`）下两笔事务交叉写同一行，回放顺序与主库不同，触发 `1062` / `1032` | 表现为偶发报错，易被"跳过"处理 |
| **④ 人工改从库** | 从库未开 `super_read_only`，有人直接修数据/补记录；复制不校验内容 | 完全无感 |

### 几个必须记牢的官方语义

- `NOW()` 会被 binlog 里的 `SET TIMESTAMP` 固定，重放一致；**`SYSDATE()` 不受该约束**，取从库真实时间——这是 `STATEMENT` 格式下最经典的差异源。
- 官方立场：**`binlog_format=ROW`** 记录行变更前后的镜像，能消除绝大多数非确定性差异；这是根治手段，不是优化项。
- GTID 模式下**不能用 `sql_slave_skip_counter` 跳过事务**（官方明确二者不兼容）；需要跳过时应按官方流程注入空事务，且必须记录变更单。
- `Seconds_Behind_Source` 只是时间戳差值，在断连、级联复制、大事务回放时会失真；精确延迟要靠心跳表或 GTID 集合差值（见 [④ 监控告警建设](/mysql-alerting)）。

---

## 3. 🔎 取证：三步确认「到底哪里不一致」

### 第 1 步：确认链路状态（排除显式中断）

```sql
-- 8.0 术语（8.0.22 起 SLAVE→REPLICA 改名；低版本对应 SHOW SLAVE STATUS）
SHOW REPLICA STATUS\G
-- 重点：Replica_IO_Running / Replica_SQL_Running / Last_IO_Error / Last_SQL_Error
--       Retrieved_Gtid_Set / Executed_Gtid_Set / Auto_Position / Seconds_Behind_Source
```

如果这里已经有报错，回到 [⑤ 场景四](/mysql-troubleshooting)；本文处理的是**这里全绿但仍怀疑数据不一致**。

### 第 2 步：比对 GTID 集合，找「多出来 / 少掉」的事务

```sql
-- 主库、从库各执行一次
SELECT @@GLOBAL.gtid_executed AS executed, @@GLOBAL.gtid_purged AS purged;
SHOW GLOBAL VARIABLES LIKE 'binlog_format';
SHOW GLOBAL VARIABLES LIKE 'super_read_only';

-- 从库上确认是否存在「游离事务」（errant transaction）：
-- 从库 gtid_executed 中有、主库没有的 GTID，通常就是人工写入或跳过事务留下的痕迹
```

判读：

| 现象 | 含义 | 处置方向 |
| :--- | :--- | :--- |
| 从库 `Executed_Gtid_Set` 少于主库 | 有事务未回放（或延迟） | 结合心跳表确认是延迟还是丢失 |
| 从库多出主库没有的 GTID | **errant transaction**，多来自人工写入/误提升 | 通常需重做副本，不能继续同步 |
| `Auto_Position=0` | 仍在用文件位点定位 | 迁移到 `SOURCE_AUTO_POSITION=1`（按版本核对） |
| `binlog_format=STATEMENT` | 非确定性风险敞口 | 排窗口改为 `ROW` |
| `super_read_only=OFF` | 从库可被写入 | 立即开启（见第 5 节） |

### 第 3 步：内容级校验（唯一能证明「数据一样」的手段）

```bash
# ⚠️ pt-table-checksum / pt-table-sync 是 Percona Toolkit 的第三方工具，非 Oracle 官方组件
#    参数以所用版本文档为准；低峰执行，务必带限流参数
pt-table-checksum \
  --replicate=percona.checksums \
  --databases=app_order \
  --chunk-size=1000 \
  --sleep=0.1 \
  --max-load Threads_running=25 \
  h=192.0.2.11,u=checksum_user,p='<password>'
```

原理（便于判断结果可信度）：工具在主库把表按主键切成 chunk，逐块算 CRC32 写入 `percona.checksums`；这张表通过 binlog 复制到从库，从库回放同样的计算，再逐 chunk 比对校验和。差异 chunk 就是数据不一致的位置。

> ⚠️ **两个必须盯住的参数**：`--chunk-size` 太大拖垮主库；`--max-load`（默认盯 `Threads_running`，超过阈值自动暂停）最容易被漏掉。**不要在业务高峰跑全库校验**。示例地址 `192.0.2.11` 为 RFC5737 文档保留地址，口令为占位符。

自建轻量替代（小表/抽样，不依赖第三方工具）：

```sql
-- 主从各执行，比对行数与聚合值（只能发现明显差异，不能替代逐行校验）
SELECT COUNT(*) AS cnt, SUM(amount) AS total, MAX(updated_at) AS last_mod
  FROM t_order WHERE created_at >= '2026-12-01';
```

---

## 4. 🧭 决策树：跳过、修补，还是重做

```text
发现不一致
   │
   ├─ 差异范围小、仅少数行、且明确知道是哪条事务被跳过
   │      → 走变更单，用 pt-table-sync 在「主库」侧生成修复 SQL 并复核后执行
   │        ⚠️ 严禁直接在从库手工 UPDATE/DELETE（造成二次分叉 + 产生 errant GTID）
   │
   ├─ 存在 errant GTID / GTID 空洞 / 差异表多 / 根因不明
   │      → 【推荐】重做副本：全备 + GTID auto position 重建
   │        这是最干净、可验证的做法，别在旧副本上反复打补丁
   │
   └─ 从库曾被误提升为主库并接过写入
          → 一律重做，并把主库数据校验纳入切换流程
```

> ⚠️ **`pt-table-sync` 的边界**：它生成的是 DML，必须先在预发演练、人工复核 SQL、确认 `--execute` 的影响范围；生产环境**不要直接 `--execute`**。差异大或根因不清时，重做副本比"修几行"更安全。

### 重做副本（GTID 模式，示意）

```bash
# ① 主库全备（8.0.26+ 用 --source-data，旧版本为 --master-data）
mysqldump --single-transaction --source-data=2 \
  --set-gtid-purged=ON --databases app_order \
  -h 192.0.2.11 -u backup_user -p'<password>' > /backup/app_order_full.sql
```

```sql
-- ② 新副本导入后，用 GTID 自动定位（不再依赖文件位点）
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='192.0.2.11',
  SOURCE_USER='repl_user',
  SOURCE_PASSWORD='<password>',
  SOURCE_AUTO_POSITION=1;
START REPLICA;
SHOW REPLICA STATUS\G
```

> ⚠️ `--set-gtid-purged` 与 `SOURCE_AUTO_POSITION` 的组合需按备份工具版本与实例 GTID 状态确认，别照抄；`SOURCE_HOST` 示例为 RFC5737 保留地址，口令为占位符。**重做副本期间该副本不可承接读流量**，需先从负载均衡摘除。

---

## 5. 🚑 处置与止血顺序

```text
1. 留证 + 摘除可疑副本的读流量（避免业务继续读到旧值）
2. 判断：链路是否真的中断？差异是延迟还是丢失？（第 3 节三步）
3. 立即封堵继续漂移的口子：
     - 从库开启 super_read_only=ON（8.0；低版本 read_only，注意 SUPER 权限账号可绕过 read_only）
     - 暂停一切「跳过事务」的应急习惯，纳入变更单
4. 按第 4 节决策树选择：有限修补 / 重做副本
5. 修复后做一致性验证：行数、校验和、业务抽样、GTID 集合收敛、副本追平
6. 复盘：为什么一周都没发现？→ 补上定期校验与告警
```

```sql
-- 从库：开启只读（8.0 推荐 super_read_only，连具 SUPER/CONNECTION_ADMIN 的账号也写不进）
SET GLOBAL super_read_only = ON;
SET GLOBAL read_only = ON;
SHOW GLOBAL VARIABLES LIKE '%read_only';
```

```sql
-- 主库：确认 binlog 格式（根治非确定性差异，需排窗口）
SHOW GLOBAL VARIABLES LIKE 'binlog_format';
-- 目标：ROW；变更需评估对 binlog 体积与复制带宽的影响（[⑥ 性能调优指南](/mysql-tuning)）
```

---

## 6. 🛡️ 预防：把「一致性」做成可验证的例行项

| 手段 | 频率 | 说明 |
| :--- | :--- | :--- |
| `pt-table-checksum` 全库/核心表校验 | 每周 / 每次切换前后 | 唯一能证明数据一致的内容级校验，低峰 + 限流 |
| GTID 集合比对（`gtid_executed` / errant 检测） | 每日巡检 | 发现「多出来的事务」 |
| 心跳表测真实延迟 | 持续 | 替代失真的 `Seconds_Behind_Source` |
| `super_read_only=ON`（所有从库） | 部署时固化 | 封堵人工写入 |
| `binlog_format=ROW` | 部署时固化 | 消除非确定性重放 |
| 切换前 GTID 校验 + 切换后全量校验 | 每次切换 | 防止误提升、漏事务 |
| 禁止 `sql_slave_skip_counter` 作为常规应急 | 制度 | 跳一次 = 永久分叉 |

巡检 SQL（可加入 [⑦ 巡检工作清单](/mysql-inspection)）：

```sql
-- 从库只读状态与复制健康
SHOW GLOBAL VARIABLES LIKE 'super_read_only';
SHOW GLOBAL VARIABLES LIKE 'binlog_format';
SHOW REPLICA STATUS\G
-- 检查是否存在 PENDING/异常 worker（8.0 并行复制）
SELECT * FROM performance_schema.replication_applier_status_by_worker\G
```

> 📌 **告警补强**：[④ 监控告警建设](/mysql-alerting) 应增加两条「复制健康 ≠ 数据一致」的告警：① 定期校验任务失败/未执行；② `gtid_executed` 集合出现主库不存在的区间。只看 `SQL_Running=Yes` 是最常见的监控盲区。

---

## 7. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 目的 | **主动制造漂移并演练恢复**，验证备份与重做流程 | 只做防御与例行校验 |
| 演练脚本 | 在从库手工写一行 → 观察 `SHOW REPLICA STATUS` 依然全绿 → 用校验工具抓出来 → 重做副本 | 禁止人为制造不一致 |
| 校验工具 | 可全库、高频跑 `pt-table-checksum` | 低峰 + `--max-load` 限流 + 变更单 |
| 修复 | 可随意重做副本 | 需摘流量、双人复核、保留原副本快照以便回滚 |
| 权限 | 账号权限可放宽 | `repl_user` 最小权限；校验账号只读 |

```sql
-- dev 演练：证明「链路全绿 ≠ 数据一致」
-- ① 从库临时关闭只读 → 写入一行 → 重新开启
SET GLOBAL super_read_only = OFF;
INSERT INTO t_order_demo(id, amount) VALUES (999999, 1);
SET GLOBAL super_read_only = ON;
-- ② 主库查不到这一行，从库查得到；但 SHOW REPLICA STATUS 依然 Yes / 0
-- ③ 用校验工具或聚合比对抓出差异，再演练重做副本
```

---

## 8. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□对账 □业务报障 □切换后校验 □例行巡检
现象：差异表______ 字段______ 主库值______ 从库值______  影响读流量 □是 □否
现场留证：□主/从 SHOW REPLICA STATUS □双方 gtid_executed □binlog 清单 □校验和报告 □变更单
链路判读：IO______ SQL______ Last_SQL_Error______ Seconds_Behind_Source______
GTID 判读：Auto_Position______ 从库是否多出主库没有的 GTID □是 □否  空洞区间______
根因分类：□跳过事务/GTID 空洞 □STATEMENT 非确定性 □并行回放冲突 □人工改从库 □误提升
          □从库曾写 □STATEMENT+SYSDATE() □延迟（非丢失）
处置决策：□有限修补(pt-table-sync) □重做副本  批准人：______
高危动作：□摘除读流量 □重做副本 □修改 binlog_format □SUPER 权限变更   时间窗：______
一致性验证：□行数比对 □校验和一致 □业务抽样确认 □GTID 集合收敛 □副本追平
复盘改进项 / 负责人 / 截止：________________________
```

---

## 9. 🕳️ 常见坑速查

1. **把 `SQL_Running=Yes` 当成数据一致**：这是本专项要纠正的头号误区。
2. **复制报错就 `sql_slave_skip_counter`**：GTID 模式下不兼容，且跳一次永久分叉。
3. **直接在从库手工改数据"修好"**：产生 errant GTID，制造二次不一致。
4. **只看 `Seconds_Behind_Source=0`**：断连/级联/大事务时失真，用心跳表或 GTID 差值。
5. **全库校验不带 `--max-load`**：校验本身把主库拖垮，变成新故障。
6. **`read_only=ON` 就以为安全**：具 `SUPER`/`CONNECTION_ADMIN` 的账号仍可写，8.0 要用 `super_read_only`。
7. **长期用 `STATEMENT` 格式**：`SYSDATE()`/`UUID()`/`LIMIT` 无 `ORDER BY` 都在埋雷。
8. **切换后不做全量校验**：误提升的旧主带来的分叉往往几周后对账才暴露。
9. **差异大还坚持"修几行"**：重做副本更干净、可验证，别在旧副本上层层打补丁。

---

## 10. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| `SHOW REPLICA STATUS` 各字段语义（8.0.22 起 `SLAVE`→`REPLICA` 术语改名） | *SHOW REPLICA STATUS Statement* |
| `SOURCE_AUTO_POSITION=1`、`CHANGE REPLICATION SOURCE TO`（8.0.23 起） | *CHANGE REPLICATION SOURCE TO Statement* |
| `sql_slave_skip_counter` 与 GTID 自动定位不兼容 | Replication / GTID 章节 |
| `super_read_only`（8.0）与 `read_only` 的权限差异 | *Server System Variables* |
| `binlog_format=ROW` 与基于语句的复制的非确定性风险 | *Replication Formats* |
| `mysqldump --source-data`（8.0.26 起，替代 `--master-data`） | *mysqldump* |
| `NOW()` 与 `SYSDATE()` 在复制中的差异 | *Date and Time Functions*（结合 14.3 类型转换章节） |

> 📌 **版本差异**：8.0.22 起复制术语由 `SLAVE/MASTER` 改为 `REPLICA/SOURCE`，8.0.23 起 `CHANGE REPLICATION SOURCE TO`，8.0.26 起 mysqldump 用 `--source-data`，8.0.27 起支持 `GTID_ONLY=1`。**复制命令务必按实例 z 版本查对应手册**，低版本照抄新语法会直接报错。`pt-table-checksum` / `pt-table-sync` 均为 Percona Toolkit 第三方工具，非 Oracle 官方组件，参数以各自版本文档为准。
