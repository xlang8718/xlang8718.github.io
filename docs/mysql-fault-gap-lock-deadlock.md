# MySQL 故障专项：明明只更新一行，却在 RR 下死锁

> **本文是「MySQL 典型故障专项」第 5 篇**，也是 [⑤ 故障处理手册](/mysql-troubleshooting) 的单场景深化。与第 1 篇的 **MDL 元数据锁**不同，本文讲的是 **InnoDB 行锁 / 间隙锁 / next-key lock** 造成的死锁与诡异插入阻塞。
>
> 官方依据：dev.mysql.com《MySQL 8.0 Reference Manual》17.7.1 *InnoDB Locking*（Record / Gap / Next-Key / Insert Intention Locks）、17.7.4 *Phantom Rows*、17.7.5 *Deadlocks in InnoDB*、`performance_schema.data_locks` / `data_lock_waits`、`innodb_lock_wait_timeout` 与 `innodb_rollback_on_timeout` 系统变量。事故形态取自公开复盘中反复出现的库存扣减案例，**锁类型定义与隔离级别行为一律以官方手册为准**。
>
> 相关阅读：[① 主从部署与高可用](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🎬 故障现场：单条 SQL 也会「Deadlock found」

```text
T+0     大促压测，库存扣减接口偶发
        ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction
T+5min  重试任务后一切正常，被当成「偶发抖动」放过
T+1h    同类报错再次出现，同时「新增 SKU 入库」接口出现大量锁等待超时
        监控：CPU 不高、行锁等待数飙升、innodb_lock_wait_timeout = 50s 频繁触发
T+2h    排查发现两个接口对同一批 sku 的加锁顺序相反，
        且状态字段没有索引，FOR UPDATE 把锁范围放大到间隙
```

最迷惑人的地方：**业务代码里「只对单条记录做 `SELECT ... FOR UPDATE`」，看起来绝不会互相阻塞**。真实因果链是：

```text
过滤条件没走索引 / 走的是非唯一索引
        ↓
RR 下加的是 next-key lock（记录锁 + 间隙锁），不是单行记录锁
        ↓
两个事务各自锁住一段区间，又想往对方区间插入 → 循环等待
        ↓
InnoDB 选代价小的事务回滚，应用收到 1213
```

> ⚠️ **先留证再动手**：死锁现场只保留**最近一次**。`SHOW ENGINE INNODB STATUS\G` 的 `LATEST DETECTED DEADLOCK` 段会被下一次死锁覆盖，必须立刻导出并落盘；频繁发生时开启 `innodb_print_all_deadlocks` 把每次死锁写入 error log。

---

## 2. 🔬 机理：官方 17.7.1 里的五条硬规则

### 2.1 三种锁的关系

| 锁 | 官方定义 | 典型日志字样 |
| :--- | :--- | :--- |
| Record lock | 锁在**索引记录**上；表无索引时用隐藏聚簇索引 | `locks rec but not gap` |
| Gap lock | 锁在索引记录**之间的间隙**（或首记录之前 / 末记录之后） | `locks gap before rec` |
| Next-key lock | **记录锁 + 该记录之前的间隙锁** | `lock_mode X` |
| Insert intention lock | `INSERT` 前设置的一种 gap lock，声明插入意图 | `insert intention waiting` |

官方原文：*「A next-key lock is a combination of a record lock on the index record and a gap lock on the gap before the index record.」* InnoDB 默认在 **REPEATABLE READ** 下对搜索与索引扫描使用 next-key lock 以防止幻读。

### 2.2 唯一索引等值查询是个例外

官方明确：*「Gap locking is not needed for statements that lock rows using a unique index to search for a unique row.」* 但有两个必须记住的补充：

- 若查询条件**只包含多列唯一索引的部分列**，仍会发生 gap locking。
- 若 `id` 没有索引或只是**非唯一索引**，语句仍会锁住前面的间隙。

所以「`WHERE sku_id = 1001 FOR UPDATE` 只锁一行」只在 `sku_id` 有唯一索引且命中等值查询时成立；**查不到记录时反而退化成间隙锁**，这正是「先查再插」场景并发插入被阻塞的根因。

### 2.3 间隙锁「纯抑制」，且互相不冲突

官方：*「Gap locks in InnoDB are 'purely inhibitive'... Conflicting gap locks can be held on a gap by different transactions... There is no difference between shared and exclusive gap locks.」*

这句话解释了最反直觉的现象：**两个事务可以同时持有同一间隙的 X 型 gap lock 而不冲突**，它们只阻止别人往这个间隙 `INSERT`。于是「A 锁了 (1,5]、B 也锁了 (1,5]，随后 A 想插 3、B 想插 4」就形成互相等待的环。

### 2.4 切到 READ COMMITTED 会关掉间隙锁

官方：*「Gap locking can be disabled explicitly. This occurs if you change the transaction isolation level to READ COMMITTED. In this case, gap locking is disabled for searches and index scans and is used only for foreign-key constraint checking and duplicate-key checking.」* 此外 RC 下**不匹配 WHERE 的行其记录锁会提前释放**，`UPDATE` 还会走 semi-consistent read。

> 但改隔离级别是全局/会话级语义变更：依赖 RR 一致性读（同一事务内多次读结果一致）的逻辑必须重新评估，**不要把它当成默认修复手段**。

### 2.5 死锁日志只留最近一次

`SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK` 段包含两个事务各自执行的 SQL、已持有与正在等待的锁、以及被回滚的一方（通常是代价较小的事务）。**该段只保留最后一次**；`innodb_print_all_deadlocks` 可让每次死锁都写进 error log。

---

## 3. 🧭 分清三个超时与两个参数

| 名称 | 默认值 | 作用 |
| :--- | :--- | :--- |
| `innodb_lock_wait_timeout` | **50 秒** | 行锁等待超时，超时**只回滚最后一条语句** |
| `innodb_rollback_on_timeout` | **OFF** | 设为 ON 才回滚整个事务（需重启） |
| `lock_wait_timeout` | **31536000 秒（一年）** | MDL 元数据锁等待，见第 1 篇 |

> 常见误判：把 1213 死锁当成「锁等待超时」。**死锁由 InnoDB 主动检测并立即回滚**，不走 `innodb_lock_wait_timeout`；只有 `Lock wait timeout exceeded` 才是超时。两者处置路径不同。

---

## 4. 🔎 四步取证：还原加锁顺序

```sql
-- ① 取死锁现场（立刻导出，勿等）
SHOW ENGINE INNODB STATUS\G

-- ② 当前仍卡住的锁等待链（8.0）
SELECT
  r.TRX_ID AS waiting_trx, r.TRX_QUERY AS waiting_sql,
  b.TRX_ID AS blocking_trx, b.TRX_QUERY AS blocking_sql,
  b.TRX_STARTED, TIMESTAMPDIFF(SECOND, b.TRX_STARTED, NOW()) AS blocking_secs
FROM information_schema.INNODB_TRX r
JOIN performance_schema.data_lock_waits w
  ON w.REQUESTING_ENGINE_TRANSACTION_ID = r.TRX_ID
JOIN information_schema.INNODB_TRX b
  ON b.TRX_ID = w.BLOCKING_ENGINE_TRANSACTION_ID;

-- ③ 看具体锁对象与间隙范围
SELECT ENGINE_TRANSACTION_ID, OBJECT_SCHEMA, OBJECT_NAME,
       INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA
FROM performance_schema.data_locks
ORDER BY ENGINE_TRANSACTION_ID, INDEX_NAME;

-- ④ 确认执行计划：过滤条件到底走没走索引
EXPLAIN SELECT * FROM stock WHERE sku_id = 1001 FOR UPDATE;
```

取证要点：把 `LOCK_MODE` 里的 `GAP` / `X` / `supremum` 与 `EXPLAIN` 的 `type`、`key`、`rows` 对上。**锁的问题多数是索引设计问题，不是隔离级别选错了**。

---

## 5. 🛠️ 处置 SOP

| 步骤 | 动作 | 说明 |
| :--- | :--- | :--- |
| ① 留证 | 导出死锁段、`data_lock_waits`、执行计划、应用侧 SQL 模板 | 现场会被覆盖 |
| ② 止血 | 应用侧对 1213 做**有限次数重试**（带退避），不要无限重试放大冲突 | InnoDB 已回滚一方 |
| ③ 定位 | 按 `LOCK_DATA` + `EXPLAIN` 找到「没走索引 / 非唯一索引 / 范围扫描」的语句 | 多数根因在此 |
| ④ 收敛锁范围 | 给过滤条件补合适的索引（如联合索引），让 `type` 变为 `ref`/`range`，避免 `supremum` 全域锁 | 优先方案 |
| ⑤ 统一加锁顺序 | 所有事务按同一顺序（如按主键排序后）批量更新，消除环 | 官方推荐思路 |
| ⑥ 评估 RC | 若业务可接受，仅对**该会话/该业务**切 RC；同时复核依赖 RR 快照读的逻辑 | 需评审，非默认 |
| ⑦ 长事务治理 | 缩短事务、避免事务内远程调用与人工交互 | 减少锁持有时间 |
| ⑧ 验证 | 压测并发扣减与插入，确认 1213 归零、`data_lock_waits` 无堆积 | — |

### 不要做的事

- 不要一上来就 `SET GLOBAL innodb_lock_wait_timeout = 5`：只会让报错来得更快，死锁环还在。
- 不要靠 `KILL` 阻塞事务「解决」问题：应用重试会立刻重建同样的加锁顺序。
- 不要全局切 RC 后不回归：官方明确 RC 还有「非匹配行提前释放记录锁」「semi-consistent read」等附加行为变化。
- 不要在死锁段已被覆盖后才去查：那样只能看到「最近一次」，与本次事故无关。

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 复现 | 用小 `max_connections` 与并发脚本**主动制造**交叉加锁 | 只靠日志与 `data_locks` 回放，禁止在线上压测制造死锁 |
| `innodb_print_all_deadlocks` | 常开，便于完整收集 | 建议常开但评估 error log 量；至少事故期开启 |
| 重试策略 | 可关闭重试，让 1213 直接暴露 | 必须有限次 + 指数退避，避免重试风暴 |
| 隔离级别变更 | 可随意试 | 需变更评审 + 全量回归，且优先改 SQL/索引 |

---

## 7. 📋 可填处置模板

```text
【事件】ERROR 1213 Deadlock found / 插入长时间锁等待
时间：<YYYY-MM-DD HH:MM>  影响：<接口 / 报错量 / 持续>
证据：
  LATEST DETECTED DEADLOCK 导出文件 = <路径>
  事务 A：SQL = <>  已持锁 = <>  等待锁 = <>
  事务 B：SQL = <>  已持锁 = <>  等待锁 = <>
  EXPLAIN type = <> / key = <> / rows = <>
  LOCK_MODE 含 GAP / supremum：<是/否>
根因：
  [ ] 过滤条件无索引 / 非唯一索引
  [ ] 批量更新加锁顺序不一致
  [ ] 先查不存在再插入（等值未命中退化间隙锁）
  [ ] 长事务持有锁时间过长
处置：
  [ ] 应用有限重试（次数 <>，退避 <> ms）
  [ ] 补索引 <>；改写 SQL <>
  [ ] 统一加锁顺序；事务内远程调用下线
  [ ] 会话级 RC 评估结论：<通过/不通过>
验证：
  [ ] 并发压测 <> TPS 无 1213
  [ ] data_lock_waits 无持续堆积
  [ ] innodb_print_all_deadlocks 开启并归档
```

---

## 8. ⚠️ 常见坑

1. **把 MDL 与行锁混为一谈**——`Waiting for table metadata lock` 走 `lock_wait_timeout`（默认一年），本文的锁等待走 `innodb_lock_wait_timeout`（默认 50 秒）。
2. **以为「等值查询只锁一行」**——只有唯一索引命中等值才成立；非唯一索引、部分列、未命中都会产生间隙锁。
3. **以为 gap X 锁与 gap X 锁冲突**——官方明确 gap lock 纯抑制、可共存，冲突发生在 insert intention 与 gap lock 之间。
4. **只看报错不看 `EXPLAIN`**——锁范围由执行计划决定，索引缺失才是高频根因。
5. **死锁日志只看最后一次**——频繁死锁必须开 `innodb_print_all_deadlocks`，否则现场早被覆盖。
6. **以为超时会回滚整个事务**——默认 `innodb_rollback_on_timeout=OFF`，只回滚最后一条语句，业务若不处理会留下半截事务。
7. **全局切 RC 当银弹**——会改变一致性读语义，且外键/唯一性检查仍会用 gap lock。
8. **忽略 `INSERT ... ON DUPLICATE KEY UPDATE` 与 `REPLACE`**——它们同样会在唯一键冲突路径上产生复杂加锁，需单独压测。

---

## 9. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| Record / Gap / Next-Key / Insert Intention 四类锁定义 | 17.7.1 *InnoDB Locking* | 8.0 手册；5.7 锁诊断表名不同 |
| 唯一索引等值时无需 gap lock，部分列仍会 | 17.7.1 *Gap Locks* | 「search for a unique row」为前提 |
| gap lock 纯抑制、可共存、S/X 无差别 | 17.7.1 *Gap Locks* | 仅适用于 gap lock，不含记录锁 |
| RC 禁用搜索/扫描的 gap locking | 17.7.1 *Gap Locks* | 外键与重复键检查仍使用 |
| 默认 RR + next-key lock 防幻读 | 17.7.1 / 17.7.4 | 与 `innodb_locks_unsafe_for_binlog` 等旧参数无关（8.0 已移除） |
| 8.0 用 `performance_schema.data_locks` / `data_lock_waits` | 29.12.13 相关章节 | 5.7 用 `information_schema.INNODB_LOCKS` / `INNODB_LOCK_WAITS` |

> 文中库存扣减、状态字段无索引等为公开复盘里的典型形态，用于还原加锁顺序，不代表固定结论。所有 SQL 中的库名、表名、账号均为示意；具体锁诊断视图名、参数默认值请以实际 MySQL 版本官方手册核对。
