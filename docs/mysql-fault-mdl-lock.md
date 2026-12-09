# MySQL 故障专项：一条 ALTER 拖垮整库（MDL 元数据锁连锁阻塞）

> **本文是「MySQL 典型故障专项」第 1 篇**，也是 [⑤ 故障处理手册](/mysql-troubleshooting) 的单场景深化。⑤ 讲「怎么分层找」，本文只讲一类最容易误判、也最容易把整库拖垮的故障：**DDL 只是在排队，业务却先雪崩了**。
>
> 官方依据：dev.mysql.com《MySQL 8.0 Reference Manual》10.11.4 *Metadata Locking*、29.12.13.3 *The metadata_locks Table*、17.12 *InnoDB and Online DDL*、`lock_wait_timeout` 与 `innodb_lock_wait_timeout` 系统变量说明。文中事故形态取自公开技术复盘中反复出现的典型案例（凌晨加字段/加索引 → `Waiting for table metadata lock` → 连接池打满），**命令与参数语义一律以官方手册为准**。
>
> 相关阅读：[① 主从部署与高可用](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🎬 故障现场：DDL 没跑完，业务先崩了

```text
T+0    低峰变更：对千万级订单表执行 ALTER TABLE ... ADD COLUMN / ADD INDEX
       开发确认过「MySQL 8.0 支持 Online DDL，不锁表」
T+15s  应用大面积超时，连接池 200 个连接全部占满
       监控：Threads_running 冲到上限，CPU 只有 20%（等锁，不是算力问题）
T+30s  SHOW PROCESSLIST：DDL 那一行 State = Waiting for table metadata lock
       它后面排着几十条 SELECT / INSERT，全部同样状态
T+40min DDL 终于拿到锁跑完，服务逐步恢复
```

最迷惑人的地方：**DDL 一行数据都还没改，业务已经不可用了**。很多人第一反应是"表太大、DDL 太慢"，于是换算法、重试、加资源——方向全错。真正的因果链是：

```text
一个未提交的长事务（持有 MDL 读锁）
        ↓ 阻塞
DDL 申请 MDL 排他锁，进入等待队列（写锁优先）
        ↓ 连锁阻塞
排在它后面的所有新请求（含普通 SELECT）全部被拦住
        ↓ 放大
连接不释放 → 应用连接池耗尽 → 重试风暴 → 整库雪崩
```

> ⚠️ **先留证再动手**：导出 `SHOW FULL PROCESSLIST`、`metadata_locks`、`innodb_trx` 快照与 error log 片段。此时**不要重启实例**，重启会清空所有现场，也无法定位持锁会话。

---

## 2. 🔬 机理：DDL 三阶段与「INPLACE ≠ 不锁表」

官方 17.12 章明确，Online DDL 的执行分三个阶段：

| 阶段 | 动作 | 是否需要 MDL 排他锁 | `ALGORITHM`/`LOCK` 是否生效 |
| :--- | :--- | :--- | :--- |
| **prepare** | 检查表结构、版本，确认可用算法 | **需要（X 锁）** | ❌ 不受 `ALGORITHM`/`LOCK` 影响 |
| **ddl** | 真正干活（建索引、拷数据） | 不需要（短暂） | ✅ `LOCK=NONE` 在此阶段允许并发 DML |
| **commit** | 把新表定义写入数据字典 | **需要（X 锁）**，极短 | ❌ 同样不受影响 |

关键结论：**`ALGORITHM=INPLACE, LOCK=NONE` 只约束第 2 阶段**。第 1、3 阶段的 MDL X 锁与任何 MDL 读锁互斥，这是无法用算法绕过的。

而普通 `SELECT` 在事务里也会持有 `SHARED_READ` 类型的 MDL 锁，并且 **MDL 锁的生命周期跟随事务（`LOCK_DURATION=TRANSACTION`），不是跟随语句**。一条查询早就返回、连接处于 Sleep，只要事务没提交，锁就一直挂着。

### 官方文档里的两条硬规则

1. **写锁优先**：*「If there are multiple waiters for a lock, the highest-priority lock request is satisfied first... Write lock requests have higher priority than read lock requests.」*（10.11.4，例外是 `max_write_lock_count` 设得很小时）。这正是「DDL 排队 → 后续读请求被拦」的官方依据。
2. **显式指定算法会快速失败**：*「include `ALGORITHM=INSTANT` or `ALGORITHM=INPLACE`... If the specified algorithm cannot be used, the statement stops immediately.」*（17.12）。也就是说显式写算法，MySQL 不会悄悄降级成 `COPY` 全表拷。

---

## 3. 🧭 先分清三个「锁」与两个超时

排障里最高频的混淆：把 MDL、行锁、表锁当成一回事，把两个 timeout 调反。

| 名称 | 保护对象 | 典型等待状态 | 关联系统变量 | 8.0 默认值 |
| :--- | :--- | :--- | :--- | :--- |
| **MDL（元数据锁）** | 表结构/对象定义 | `Waiting for table metadata lock` | `lock_wait_timeout` | **31536000 秒（一年）** |
| **InnoDB 行锁** | 行记录 / 间隙 | `Updating`、`Sending data`（锁等待） | `innodb_lock_wait_timeout` | **50 秒** |
| 表锁（`LOCK TABLES`） | 整表 | `Waiting for table level lock` | 同上 | 50 秒 |

> ⚠️ **`lock_wait_timeout` 默认一年**，意味着一条排不上队的 DDL 会「温和地」挂住整张表直到天荒地老。这是本故障能拖 40 分钟的直接原因。两者都不等于 SQL 执行超时 `max_execution_time`（仅约束 SELECT）。

---

## 4. 🔎 四步取证：找到那个「没提交的事务」

### 第 1 步：确认等待状态

```sql
SHOW FULL PROCESSLIST;
-- 关注 State = 'Waiting for table metadata lock' 的行，以及它后面排队的会话
SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 120) AS info_head
  FROM information_schema.processlist
 WHERE STATE LIKE '%metadata lock%' OR STATE LIKE '%Waiting%'
 ORDER BY TIME DESC;
```

### 第 2 步：查 MDL 持有与等待链（官方推荐入口）

`performance_schema.metadata_locks` 由 `wait/lock/metadata/sql/mdl` 仪器提供，**8.0 默认启用**（很多老教程说必须手动开，先核实再改）：

```sql
SELECT NAME, ENABLED, TIMED
  FROM performance_schema.setup_instruments
 WHERE NAME = 'wait/lock/metadata/sql/mdl';

-- 若为 NO，才需要运行时启用（对多数仪器运行时生效；个别仪器需重启，以版本手册为准）
UPDATE performance_schema.setup_instruments
   SET ENABLED = 'YES', TIMED = 'YES'
 WHERE NAME = 'wait/lock/metadata/sql/mdl';
```

```sql
-- 联合 threads 反查「谁持锁、谁在等」，直接给出 PROCESSLIST_ID 便于 KILL
SELECT t.PROCESSLIST_ID, t.PROCESSLIST_USER, t.PROCESSLIST_HOST,
       t.PROCESSLIST_INFO,
       ml.LOCK_TYPE, ml.LOCK_DURATION, ml.LOCK_STATUS
  FROM performance_schema.metadata_locks ml
  JOIN performance_schema.threads t
    ON t.THREAD_ID = ml.OWNER_THREAD_ID
 WHERE ml.OBJECT_SCHEMA = 'app_order'
   AND ml.OBJECT_NAME   = 't_order'
 ORDER BY ml.LOCK_STATUS, ml.LOCK_TYPE;
```

判读要点（官方 29.12.13.3 的枚举值）：

| 列 | 关键值 | 含义 |
| :--- | :--- | :--- |
| `LOCK_STATUS` | `GRANTED` / `PENDING` / `VICTIM` / `TIMEOUT` / `KILLED` | 已持有 / 排队中 / 被死锁检测取消 / 超时 / 被杀 |
| `LOCK_TYPE` | `SHARED_READ`、`SHARED_WRITE`、`SHARED_UPGRADABLE`、`EXCLUSIVE` | 读、写、在线 DDL 升级中、排他 |
| `LOCK_DURATION` | `STATEMENT` / `TRANSACTION` / `EXPLICIT` | 语句级 / 事务级 / 显式释放 |

`PENDING` 的 `EXCLUSIVE` 就是那条 DDL；`GRANTED` 且 `LOCK_DURATION=TRANSACTION` 的会话，就是要找的持锁者。

### 第 3 步：找长事务（持锁者常常已无 SQL）

```sql
SELECT trx_id, trx_started, trx_mysql_thread_id,
       TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS age_sec,
       trx_state, LEFT(trx_query, 120) AS query_head
  FROM information_schema.innodb_trx
 WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 60
 ORDER BY trx_started;
```

> 📌 **`trx_query` 为 `NULL` 不代表没锁**：说明事务当前空闲（Sleep）但未提交。此时用 `trx_mysql_thread_id` 对照第 2 步的 `PROCESSLIST_ID`，反查应用来源（连接池、定时任务、人工会话）。这是本故障最常见的形态。

### 第 4 步：确认来源与影响面

```sql
-- 连接来源分布，判断是「某个应用实例」还是「全局」
SELECT USER, HOST, DB, COMMAND, COUNT(*)
  FROM information_schema.processlist
 GROUP BY USER, HOST, DB, COMMAND
 ORDER BY 5 DESC;
```

---

## 5. 🚑 处置顺序（顺序错了会越救越乱）

```text
1. 留证（第 4 节四步快照）→ 通报业务侧，先限流/降级，止住重试风暴
2. 处理「持锁者」：联系业务提交 / 回滚；确认无业务影响后 KILL <持锁会话>
3. 观察 MDL 队列是否消散：PENDING 是否变 GRANTED、Threads_running 是否回落
4. DDL 会话设置短超时后重试（或直接取消本次变更，改低峰窗口）
5. 验证：接口 RT 恢复、连接数回落、DDL 实际执行结果、主从延迟
6. 复盘：为什么会有长事务、为什么没在变更窗口前检查
```

### 三个关键动作的正确写法

```sql
-- ① 止血：KILL 持锁会话（不是 KILL QUERY！）
--    MDL 是事务级锁，KILL QUERY 只取消当前语句，事务不结束，锁不会释放
KILL 4217;

-- ② 给 DDL 会话加「保护性超时」，卡住就快速失败，不再把表挂进队列
--    注意是 SESSION 级，重连或重试都要重新 SET
SET SESSION lock_wait_timeout = 10;
ALTER TABLE t_order ADD INDEX idx_uid_status (user_id, status),
  ALGORITHM=INPLACE, LOCK=NONE;

-- ③ 显式指定算法，让不支持的操作立即报错，而不是默默降级成 COPY
--    例如改列类型只支持 COPY（官方 17.12.1），此时应改用在线变更工具或低峰窗口
ALTER TABLE t_order CHANGE COLUMN c1 c1 BIGINT, ALGORITHM=COPY;
```

> ⚠️ **不要做的事**：
> - **不要 `KILL QUERY`**：放不掉事务级 MDL，白白浪费一次处置机会。
> - **不要盲目 `KILL` DDL 后立刻重试**：新的 DDL 会重新排到队首，而持锁长事务还在，队列反而更长（公开复盘里的典型二次伤害）。
> - **不要先调大 `max_connections`**：连接数只是症状，且每个连接都耗内存，可能把实例推向 OOM（见 [⑤ 场景一](/mysql-troubleshooting)）。
> - **不要在未确认持锁者时重启实例**：现场丢失，且重启后长事务回滚，问题看似"好了"但根因未定位。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `SHOW FULL PROCESSLIST` | 无 `Waiting for table metadata lock` 残留 |
| `metadata_locks` | `PENDING` 行消失，`EXCLUSIVE` 已释放 |
| `Threads_connected` / `Threads_running` | 回落到基线 |
| 应用 RT / 错误率 | 恢复，且无重试风暴余波 |
| DDL 结果 | `SHOW CREATE TABLE` 确认结构；检查 `ALGORITHM` 是否如预期 |
| 主从 | 从库未因大表 DDL 产生明显延迟（[④](/mysql-alerting)） |

---

## 6. 🛡️ 预防：把 MDL 检查做成变更 SOP

### 变更前（强制）

```sql
-- 长事务体检：有超过 60 秒的事务，先找业务确认，再排 DDL 窗口
SELECT trx_mysql_thread_id,
       TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS age_sec
  FROM information_schema.innodb_trx
 WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 60;
```

```text
□ 已确认表行数与磁盘余量（COPY 算法需要额外空间）
□ 已显式写 ALGORITHM=INSTANT / INPLACE 与 LOCK=NONE，并预演过不支持时的报错
□ 已设置会话级 lock_wait_timeout（如 10 秒）
□ 已与业务确认低峰窗口、限流预案、可秒级执行的回滚脚本
□ 大表变更优先用 gh-ost / pt-online-schema-change 等在线改表工具
   ⚠️ 这些是 Percona / GitHub 的第三方工具，非 Oracle 官方产品，参数以各自版本文档为准
```

### 变更中

- 用**独立会话**执行 DDL，便于单独 `KILL` 且不影响其他操作。
- 观察 `metadata_locks` 的 `PENDING` 与 `Threads_running`，异常即中止。

### 监控告警（补进 [④ 监控告警建设](/mysql-alerting)）

| 指标 | 建议阈值 | 说明 |
| :--- | :--- | :--- |
| `innodb_trx` 中存在 > 60s 的事务 | 立即告警 | 长事务是 MDL 故障的土壤 |
| `metadata_locks` 中 `PENDING` 且 `EXCLUSIVE` > 5s | 立即告警 | 队列已形成，早 5 分钟处置 |
| `Threads_running` 突增且 CPU 不高 | 关联告警 | 典型的等锁特征，区别于算力瓶颈 |

---

## 7. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 目的 | **主动复现**这条链路，验证 SOP 与监控 | 只做防御，不做实验 |
| 复现脚本 | 会话 A `SET autocommit=0; SELECT ... FROM t_order;` 不提交；会话 B 执行 `ALTER TABLE ... ALGORITHM=INPLACE, LOCK=NONE`，观察排队 | 禁止 |
| 超时 | 可设 `lock_wait_timeout=5` 快速失败 | 设 10~30 秒，避免误伤长 DDL，需变更单批准 |
| 工具 | 可随意试 gh-ost / pt-osc | 第三方工具须先在预发演练并走变更评审 |
| 权限 | 账号权限可放宽 | DDL 账号最小权限，操作留审计 |

```sql
-- dev 最小复现（两个会话）
-- 会话 A
SET autocommit = 0;
SELECT COUNT(*) FROM t_order WHERE id = 1;   -- 查完不 COMMIT / ROLLBACK
-- 会话 B
SET SESSION lock_wait_timeout = 10;
ALTER TABLE t_order ADD INDEX idx_demo (user_id), ALGORITHM=INPLACE, LOCK=NONE;
-- 会话 C：观察
SELECT ID, TIME, STATE, LEFT(INFO,80) FROM information_schema.processlist;
```

---

## 8. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
现象与影响范围：__________________________________________
现场留证：□SHOW FULL PROCESSLIST □metadata_locks 快照 □innodb_trx □error log □监控截图
等待状态：State = __________________   排队会话数：______   Threads_running：______
持锁会话：PROCESSLIST_ID=______  来源账号/主机=______________  事务已持续 ______ 秒
          trx_query：□有 □NULL（空闲未提交）
MDL 判读：PENDING 锁类型 ______  GRANTED 锁类型 ______  LOCK_DURATION ______
处置动作（按时间序）：1.限流____ 2.联系业务提交/回滚____ 3.KILL <id>____ 4.DDL 重试/取消____
高危动作：□KILL 会话 □取消 DDL □调整 timeout   批准人：______
恢复验证：□PENDING 消失 □Threads_running 回落 □接口 RT 恢复 □DDL 结果核对 □主从延迟
根因分类：□长事务未提交 □连接池未提交 □定时任务 □人工会话 □DDL 窗口不当
复盘改进项 / 负责人 / 截止：________________________
```

---

## 9. 🕳️ 常见坑速查

1. **把 `ALGORITHM=INPLACE, LOCK=NONE` 当成"不锁表"**：它只管 ddl 阶段，prepare/commit 仍要 MDL X 锁。
2. **`KILL QUERY` 想放掉 MDL**：事务级锁不释放，必须结束事务或 `KILL` 连接。
3. **DDL 卡住就换算法重试**：持锁者没解决，队列只会更长。
4. **把 `lock_wait_timeout` 和 `innodb_lock_wait_timeout` 调反**：前者管 MDL（默认一年），后者管行锁（默认 50 秒）。
5. **以为长事务一定有正在跑的 SQL**：`trx_query` 为 `NULL` 的 Sleep 事务才是大头。
6. **不显式写 `ALGORITHM`**：让它默默降级到 `COPY`，大表全程阻塞写入。
7. **只看 `SHOW PROCESSLIST` 的 TIME**：MDL 队列是连锁的，要联合 `metadata_locks` 看谁持锁。
8. **重启"解决"问题**：现场全丢，根因（应用未提交事务）下次原样复发。

---

## 10. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 元数据锁适用于表、schema、存储程序、表空间、`GET_LOCK()` 等对象 | 10.11.4 *Metadata Locking* |
| 写锁请求优先级高于读锁（`max_write_lock_count` 例外） | 10.11.4 |
| `metadata_locks` 表、`LOCK_STATUS`/`LOCK_TYPE`/`LOCK_DURATION` 枚举、`wait/lock/metadata/sql/mdl` 仪器默认启用 | 29.12.13.3 |
| `ALGORITHM`/`LOCK` 子句；指定算法不可用则语句立即停止；改列类型仅支持 `COPY`；`VARCHAR` 跨 255/256 字节边界只能 `COPY` | 17.12 / 17.12.1 *InnoDB and Online DDL* |
| `lock_wait_timeout` 默认 31536000 秒、`innodb_lock_wait_timeout` 默认 50 秒 | 系统变量章节 |

> 📌 **版本差异**：`INSTANT` 加列自 8.0.12 起、删列自 8.0.29 起逐步支持；8.4 起 `INSTANT` 成为部分操作的默认算法，且有「行版本上限 64」（`ERROR 4080`）等约束。**具体支持矩阵务必按自己实例的 z 版本查对应手册**，本文不固化跨版本的算法清单。`gh-ost` / `pt-osc` / `pt-table-checksum` 均为第三方工具，非 Oracle 官方组件。
