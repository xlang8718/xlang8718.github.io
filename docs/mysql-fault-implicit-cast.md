# MySQL 故障专项：隐式类型转换与字符集冲突引发的索引失效

> **本文是「MySQL 典型故障专项」第 2 篇**，也是 [⑤ 故障处理手册](/mysql-troubleshooting) 场景二「慢 SQL 突增」的根因深挖。这类故障的杀伤力在于**不报错、不中断、SQL 语法完全正确**：上线一个字段类型写错的参数，接口从 200ms 涨到 2 秒，CPU 打满，而 `EXPLAIN` 之外几乎看不到线索。
>
> 官方依据：dev.mysql.com《MySQL 8.0 Reference Manual》14.3 *Type Conversion in Expression Evaluation*、17.12 *InnoDB and Online DDL*、`EXPLAIN` / `SHOW WARNINGS` / `SHOW FULL COLUMNS` 说明、字符集与排序规则章节。文中事故形态取自公开技术复盘中反复出现的典型案例（VARCHAR 字段传数字、跨表 JOIN 字符集不一致），**转换规则原文以官方手册为准**。
>
> 相关阅读：[② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection) · 本系列 [第 1 篇：MDL 连锁阻塞](/mysql-fault-mdl-lock)

---

## 1. 🎬 故障现场：一条"没写错"的 SQL 拖垮 CPU

```text
T+0    新版本上线：按账号编号查用户信息的接口
T+5min 接口平均 RT 从 200ms 涨到 2000ms+，晚高峰引发连接池排队
       CPU 长期 80%~100%，但 QPS 没有明显上涨
T+10min 慢查询日志抓到同一条 SQL，单表约 85 万行
       EXPLAIN：type=ALL，key=NULL，possible_keys=idx_user_no
T+20min 定位：字段 user_no 是 VARCHAR(32)，而业务传入的是数字
       → 隐式类型转换 → 索引失效 → 全表扫描
T+30min 入参加引号（或改参数绑定类型）后，RT 回到毫秒级
```

表结构与原始写法（示例，字段与值均为泛化占位）：

```sql
CREATE TABLE `t_user` (
  `id`       bigint NOT NULL AUTO_INCREMENT,
  `user_no`  varchar(32) NOT NULL,
  `status`   tinyint NOT NULL DEFAULT '1',
  PRIMARY KEY (`id`),
  KEY `idx_user_no_status` (`user_no`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ❌ 业务侧把编号当数字传（Java 侧用 Long 绑定、或 SQL 拼接未加引号）
SELECT id, user_no, status FROM t_user WHERE user_no = 1001;

-- ✅ 字符串等值查询必须传字符串
SELECT id, user_no, status FROM t_user WHERE user_no = '1001';
```

```sql
EXPLAIN SELECT id, user_no, status FROM t_user WHERE user_no = 1001;
-- type: ALL   possible_keys: idx_user_no_status   key: NULL   rows: 852400
EXPLAIN SELECT id, user_no, status FROM t_user WHERE user_no = '1001';
-- type: ref   key: idx_user_no_status            rows: 1
```

> ⚠️ **先留证**：导出慢查询快照、`EXPLAIN FORMAT=JSON`、`SHOW WARNINGS`、`SHOW FULL COLUMNS` 与上线变更单。**不要一上来就加索引或调大 buffer pool**——索引本来就在，只是没被用上。

---

## 2. 🔬 机理：官方原文怎么说的

14.3 *Type Conversion in Expression Evaluation* 写得非常直白（以下为官方规则摘录与释义）：

| 官方规则 | 含义 |
| :--- | :--- |
| *"In all other cases, the arguments are compared as floating-point (double-precision) numbers."* | 字符串列与数字比较时，**两边都按 DOUBLE 浮点数比较** |
| *"For comparisons of a string column with a number, MySQL cannot use an index on the column to look up the value quickly."* | **官方明确：这种比较无法使用列上的索引** |
| *"there are many different strings that may convert to the value 1, such as '1', ' 1', or '1a'"* | 失效原因：多个不同字符串都可能转成同一个数值，B+ 树的有序性失去意义 |
| *"If one of the arguments is a TIMESTAMP or DATETIME column and the other argument is a constant, the constant is converted to a timestamp before the comparison"* | 时间类型与常量比较的例外规则（对 `IN()` 不适用） |

所以失效的**不是优化器"偷懒"，而是语义上无法用有序索引定位**。等价于在索引列上套了一层函数，B+ 树的有序结构不再可比。

### 三个比"变慢"更危险的副作用

```sql
-- ① 结果集错误：官方示例里 VARCHAR 列与整数 0 比较会返回全部行
SELECT * FROM t1 WHERE c3 = 0;      -- 5 rows, 5 warnings（'grape'、'apple' 都转成 0）
SELECT * FROM t1 WHERE c3 = '0';    -- Empty set

-- ② 精度陷阱：长数字串转 DOUBLE 后精度丢失，唯一索引也可能"匹配"到多行
--    官方说明：整数转 DOUBLE 无法精确表示所有 64 位整数
--    因此长编号务必用字符串比较，不要依赖隐式转换

-- ③ 严格模式下行为不一致：SELECT 不报错，CREATE TABLE ... SELECT 会报错
--    ERROR 1292 (22007): Truncated incorrect DOUBLE value: '<非数字字符串>'
```

> 📌 **严格模式不是护身符**：官方明确 *"This is a known issue, which is due to the fact that strict mode is not applied when processing SELECT"*。普通查询会静默返回错误结果 + warnings，DDL 里的 `CREATE TABLE ... SELECT` 才报错。把它当"数据查询正常"是重大误判。

---

## 3. 🧩 四类高频触发源（不止 VARCHAR 传数字）

| 触发源 | 错误写法 | 判据 | 根治 |
| :--- | :--- | :--- | :--- |
| **字符串列传数字** | `WHERE varchar_col = 1001` | `EXPLAIN` type=ALL；`SHOW WARNINGS` 出现转换提示 | 入参加引号 / 绑定正确的 `String` 类型 |
| **JOIN 两侧类型不一致** | `o.user_no`(VARCHAR) = `u.id`(BIGINT) | 被驱动表 `type=ALL` | 统一字段类型；或把 CAST 放在**非索引侧** |
| **JOIN 两侧字符集/排序规则不一致** | 表 A `utf8mb4`、表 B `utf8`（或 collation 不同） | 两边都有索引却全表扫 | 统一 `utf8mb4` + 同一 collation |
| **索引列上做运算/函数** | `WHERE age + 1 = 18`、`WHERE DATE(create_time) = ...` | `key=NULL` | 把运算移到常量侧、改写为范围条件 |

字符集冲突尤其隐蔽：**SQL 语法完全正确、字段都有索引、`EXPLAIN` 也不会提示"字符集转换"**，只是慢几十倍。公开复盘里一个 `utf8mb4` 与 `utf8` 表 JOIN 的案例，统一字符集后查询从 3 秒降到 0.05 秒。

```sql
-- 定位字符集与排序规则（不要只看表级 DEFAULT CHARSET，要看列级）
SHOW FULL COLUMNS FROM t_order;
SHOW FULL COLUMNS FROM t_user;
SELECT TABLE_NAME, COLUMN_NAME, CHARACTER_SET_NAME, COLLATION_NAME, COLUMN_TYPE
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'app_order'
   AND COLUMN_NAME IN ('user_no', 'order_no');
```

---

## 4. 🔎 取证与定位六步

```sql
-- ① 语句级汇总，找出「扫描行数远大于返回行数」的嫌疑 SQL
SELECT DIGEST_TEXT, COUNT_STAR,
       ROUND(AVG_TIMER_WAIT/1000000000000, 3) AS avg_ms,
       SUM_ROWS_EXAMINED, SUM_ROWS_SENT
  FROM performance_schema.events_statements_summary_by_digest
 ORDER BY SUM_TIMER_WAIT DESC LIMIT 10;

-- ② 看执行计划（JSON 更详细）
EXPLAIN FORMAT=JSON SELECT ... ;

-- ③ 看优化器改写后的语句与警告（关键：隐式转换常在这里露马脚）
EXPLAIN SELECT ... ;
SHOW WARNINGS;

-- ④ 核对字段类型 / 字符集
SHOW FULL COLUMNS FROM t_user;

-- ⑤ 复现对比（只读语句，在副本或低峰执行）
EXPLAIN SELECT id FROM t_user WHERE user_no = 1001;
EXPLAIN SELECT id FROM t_user WHERE user_no = '1001';

-- ⑥ 确认修复后的执行计划与 RT
```

> ⚠️ **`EXPLAIN ANALYZE`（8.0.18+）会真实执行语句**，含写操作或在生产高峰不要用；用 `EXPLAIN FORMAT=JSON` 或在只读副本验证（见 [⑥ 性能调优指南](/mysql-tuning)）。

### 判读表

| 现象 | 结论 |
| :--- | :--- |
| `possible_keys` 有值但 `key=NULL`、`type=ALL` | 索引不可用 → 优先查隐式转换/函数/字符集 |
| `SHOW WARNINGS` 出现 `Truncated incorrect DOUBLE value` / 类型转换提示 | 隐式转换实锤 |
| 两列 `COLUMN_TYPE` 不同 / `COLLATION_NAME` 不同 | JOIN 转换实锤 |
| `rows` 估算与实际返回行数差几个数量级 | 结合 `ANALYZE TABLE` 排除统计信息过期（[③](/mysql-daily-ops)） |
| 执行计划正常但依然慢 | 转查锁等待（[⑤ 场景三](/mysql-troubleshooting)）或 MDL（[专项 1](/mysql-fault-mdl-lock)） |

---

## 5. 🚑 处置顺序

```text
1. 留证 + 通报业务，必要时限流，防止连接池被打满
2. 临时止血：把入参改为字符串（加引号 / 修正 JDBC/ORM 参数类型），先恢复 RT
3. 定位同类 SQL：按 digest 与代码搜索，确认是否有一批字段都传错类型
4. 根治：统一字段类型与字符集、修正应用侧类型绑定、补必要的复合索引
5. 验证：EXPLAIN 走索引、RT 回落、CPU 回落、结果集正确性抽样
6. 复盘：把「类型/字符集一致性」加入建表规范与 Code Review 检查项
```

### 关键写法：CAST 要放在非索引侧

```sql
-- ❌ 转换落在索引列上，索引照样用不了
SELECT * FROM t_order o JOIN t_user u ON CAST(o.user_no AS UNSIGNED) = u.id;

-- ✅ 应急：转换放在非索引侧 / 常量侧
SELECT * FROM t_order o JOIN t_user u ON o.user_no = CAST(u.id AS CHAR);

-- ✅ 根治：统一字段类型（大表走在线变更，注意 MDL 与 COPY 算法风险）
--    参考 [② 业务对接规范](/mysql-business) 与 [专项 1](/mysql-fault-mdl-lock)
ALTER TABLE t_order MODIFY COLUMN user_no BIGINT UNSIGNED NOT NULL,
  ALGORITHM=INPLACE, LOCK=NONE;   -- 若不支持会立即报错，不会默默降级
```

> ⚠️ **改字段类型是高危变更**：`CHANGE`/`MODIFY` 改列类型官方标注**只支持 `ALGORITHM=COPY`**（17.12.1），大表会全程阻塞写入并需要额外磁盘空间。生产必须走低峰窗口 + 在线改表工具（`gh-ost` / `pt-osc`，**第三方非 Oracle 官方产品**），并按 [专项 1](/mysql-fault-mdl-lock) 先做长事务体检、设置会话级 `lock_wait_timeout`。

### 统一字符集（同样是大表 DDL）

```sql
-- 只改列字符集，仍属 DDL，需评估 COPY/INPLACE 与 MDL 影响
ALTER TABLE t_user MODIFY COLUMN user_no varchar(32)
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci,
  ALGORITHM=INPLACE, LOCK=NONE;
```

---

## 6. 🛡️ 预防：把类型一致性写进规范

| 层面 | 措施 |
| :--- | :--- |
| **建表** | 全库统一 `utf8mb4` + 同一 collation；纯数字编号若不做数值运算，用 `VARCHAR` 并全程按字符串比较 |
| **应用** | ORM/JDBC 绑定类型与列类型一致；禁止 SQL 字符串拼接；MyBatis 等注意 `#{}` 与 `${}` 的区别 |
| **Code Review** | 检查 WHERE / JOIN / IN 两侧的字段类型与字符集；检查索引列上是否出现函数或运算 |
| **测试** | 用真实量级数据跑 `EXPLAIN`，压测数据量不能远小于生产（小表优化器会选全表扫，掩盖问题） |
| **监控** | 慢查询 TOP SQL 的 `rows_examined / rows_sent` 比值突增告警；`Threads_running` 与 CPU 同涨时优先查执行计划 |
| **巡检** | 定期扫描 `information_schema.COLUMNS`，找出跨表同名但类型/字符集不一致的字段（[⑦ 巡检工作清单](/mysql-inspection)） |

```sql
-- 巡检：同一业务字段在不同表里类型/字符集是否漂移
SELECT COLUMN_NAME,
       GROUP_CONCAT(DISTINCT COLUMN_TYPE) AS types,
       GROUP_CONCAT(DISTINCT CONCAT(CHARACTER_SET_NAME, '/', COLLATION_NAME)) AS charsets,
       COUNT(*) AS table_cnt
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = 'app_order'
   AND COLUMN_NAME IN ('user_no', 'order_no', 'mobile')
 GROUP BY COLUMN_NAME;
```

---

## 7. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 数据规模 | **必须灌入接近生产量级的数据**，否则优化器直接选全表扫，复现不出来 | 真实分布，注意统计信息是否过期 |
| 验证动作 | 可自由跑 `EXPLAIN ANALYZE`、建/删索引、改类型 | 只读 `EXPLAIN FORMAT=JSON`；DDL 走变更单 |
| 参数 | 可试不同 `sql_mode`（含/不含 `STRICT_TRANS_TABLES`）观察 warnings 差异 | 保持既有 `sql_mode`，不临时改全局 |
| 修复 | 允许一次性重构表结构 | 先改应用入参止血，再排窗口做结构性修复 |

```sql
-- dev 最小复现（官方 14.3 示例思路，使用泛化数据）
CREATE TABLE t1 (c1 INT NOT NULL AUTO_INCREMENT, c3 VARCHAR(25), PRIMARY KEY(c1));
INSERT INTO t1 VALUES ROW(1,'alpha'), ROW(2,'beta'), ROW(3,'gamma');
SELECT * FROM t1 WHERE c3 = 0;        -- 多行 + warnings（隐式转换）
SELECT * FROM t1 WHERE c3 = '0';      -- 空集
SHOW WARNINGS;
```

---

## 8. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □版本上线
现象：接口 RT ____→____   CPU ____%   慢查询条数 ____   连接池排队 □是 □否
现场留证：□慢查询快照 □EXPLAIN FORMAT=JSON □SHOW WARNINGS □SHOW FULL COLUMNS □变更单
嫌疑 SQL digest：__________________________________________
判据：type=______ key=______ possible_keys=______ rows=______ rows_sent=______
根因分类：□字符串列传数字 □JOIN 类型不一致 □字符集/collation 不一致 □索引列函数/运算
          □统计信息过期 □优化器成本选择（非失效）
影响字段：表______ 列______ 定义______ 实际入参类型______
处置：1.限流____ 2.修正入参类型____ 3.同类 SQL 排查（共____处）____ 4.结构性修复____
高危动作：□在线改字段类型 □统一字符集 □补索引   批准人：______  窗口：______
验证：□EXPLAIN 走索引 □RT 回落 □CPU 回落 □结果集抽样比对 □无新增 warnings
复盘改进项 / 负责人 / 截止：________________________
```

---

## 9. 🕳️ 常见坑速查

1. **以为"建了索引就一定走"**：字符串列与数字比较，官方明确无法用索引。
2. **只看表级 `DEFAULT CHARSET`**：列级字符集/collation 被单独指定过，JOIN 照样转换。
3. **把 CAST 加在索引列上**：等于又套了一层函数，索引依旧失效。
4. **用 `STRICT_TRANS_TABLES` 当保险**：普通 SELECT 在严格模式下仍静默返回错误结果。
5. **小数据量压测**：表太小优化器主动选全表扫，掩盖线上才暴露的问题。
6. **发现慢就加索引 / 加大 buffer pool**：本例索引已存在，纯属浪费且延误止血。
7. **改列类型不评估算法**：官方标注仅支持 `COPY`，大表 DDL 会引发 [专项 1](/mysql-fault-mdl-lock) 的 MDL 连锁阻塞。
8. **忽略 `SHOW WARNINGS`**：它是发现隐式转换最便宜的证据，很多排障流程直接跳过。
9. **把"IS NULL / != 一定不走索引"当铁律**：实际取决于数据分布与回表成本，一切以 `EXPLAIN` 为准。

---

## 10. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 字符串与数字比较按 DOUBLE；字符串列与数字比较**无法使用索引**；`'1'`/`' 1'`/`'1a'` 示例 | 14.3 *Type Conversion in Expression Evaluation* |
| `c3 = 0` 返回全部行 + warnings；`CREATE TABLE ... SELECT` 严格模式报 `ERROR 1292`；严格模式不作用于 SELECT | 14.3 |
| TIMESTAMP/DATETIME 与常量比较的特例（对 `IN()` 不适用） | 14.3 |
| `ALGORITHM`/`LOCK` 子句、指定算法不可用立即停止、改列类型仅支持 `COPY` | 17.12 / 17.12.1 |
| `EXPLAIN` / `EXPLAIN ANALYZE`（8.0.18+ 会真实执行）/ `SHOW WARNINGS` | 对应 SQL 语句章节 |

> 📌 **版本差异**：`utf8mb4_0900_ai_ci` 为 8.0 默认排序规则，5.7 常用 `utf8mb4_general_ci`；迁移时 collation 不一致同样会触发隐式转换。`EXPLAIN ANALYZE` 自 8.0.18 引入。字符集/排序规则的具体支持矩阵请按实例版本查对应手册，**本文不固化跨版本的默认值**。
