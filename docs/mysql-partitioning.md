# 专题：MySQL 分区表设计与运维实战

> **本文是「MySQL」技术栈的深化专题**，「MySQL ①~⑦」与 5 篇故障专项覆盖主从复制与运维生命周期，本篇聚焦 InnoDB **用户自定义分区（Partitioning）** 的选型、硬约束、分区裁剪与分区生命周期运维。依据 MySQL 8.4 Reference Manual *Chapter 26 Partitioning* 核实。
>
> 参考：[Chapter 26 Partitioning](https://dev.mysql.com/doc/refman/8.4/en/partitioning.html) · [Partitioning Types](https://dev.mysql.com/doc/refman/8.4/en/partitioning-types.html) · [Partition Management](https://dev.mysql.com/doc/refman/8.4/en/partitioning-management.html) · [Partition Maintenance](https://dev.mysql.com/doc/refman/8.4/en/partitioning-maintenance.html) · [Partition Pruning](https://dev.mysql.com/doc/refman/8.4/en/partitioning-pruning.html) · [Restrictions and Limitations](https://dev.mysql.com/doc/refman/8.4/en/partitioning-limitations.html)
>
> 相关阅读：[① 主从部署与高可用](/mysql-cluster) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection) · [专题：InnoDB Cluster 与 MySQL Router 高可用](/mysql-innodb-cluster)

---

## 1. 🧭 方案定位：分区解决什么、不解决什么

MySQL 分区是把**一张逻辑表**按规则拆成多个物理分区文件，SQL 层仍以单表访问，优化器可依据分区函数把查询裁剪到少数分区（partition pruning）。它和「分库分表」「冷热归档」不是同一层手段：

| 手段 | 数据归属 | 应用改造 | 典型目标 |
| :--- | :--- | :--- | :--- |
| 表分区 | 仍是同一张表、同一实例 | 基本无需改造 | 按时间批量删除/归档、裁剪扫描范围、分散单分区维护窗口 |
| 分库分表 | 拆到多实例/多表 | 需路由键与聚合改造 | 突破单机容量与写入吞吐上限 |
| 冷热归档 | 历史数据迁出在线库 | 需查询路由或历史入口 | 降低在线存储与备份成本 |

**适合分区**：流水/日志/订单明细等按时间持续追加、按时间窗口删除或按月归档、查询条件几乎总带分区键的大表。

**不适合分区**：

- 查询经常绕过分区键（如按无索引的业务单号查全表），分区只会把一次扫描变成多次文件打开；
- 表数据量很小（百万行以内），分区元数据与打开文件开销反而更高；
- 强依赖外键、全文检索或空间列的业务——分区表在 MySQL 8.4 中均不支持（见第 3 节）。

> ⚠️ 官方文档明确指出：分区数更多**不会自动带来更好结果**（"using more partitions does not automatically lead to better results"）。分区应按「可维护的时间粒度」设计，而不是按「越细越快」设计。

本文所有主机、账号、口令、库表名均为占位符或 RFC5737 文档保留地址；具体语法、参数名、默认值与版本边界一律标注「以随版本官方手册为准」。

---

## 2. 🧩 分区类型与选型

MySQL 8.4 支持 `RANGE`、`LIST`、`HASH`、`KEY`（及其 `COLUMNS` / `LINEAR` 变体）与子分区；分区支持由 `InnoDB` 与 `NDB` 引擎原生提供，其他引擎建分区表报 `ER_CHECK_NOT_IMPLEMENTED`。

| 类型 | 分区表达式 | 典型场景 | 关键特征 |
| :--- | :--- | :--- | :--- |
| `RANGE` | 整数列或返回整数的表达式，用 `VALUES LESS THAN (...)` | 按年份/数值区间 | 分区值必须严格递增；建议预留 `MAXVALUE` 兜底 |
| `RANGE COLUMNS` | 可直接用字符串、`DATE`、`DATETIME` 列（无需 `YEAR()`/`TO_DAYS()`） | **按日/按月归档首选** | 支持多列，查询条件可直接命中日期列而利于裁剪 |
| `LIST` / `LIST COLUMNS` | 离散值集合 `VALUES IN (...)` | 按地域、租户、状态分类 | 值集合不可重叠；删除分区后对应值无法再插入 |
| `HASH` / `LINEAR HASH` | 整数表达式 + `PARTITIONS n` | 写入均匀、无明显时间维度 | 分区数固定；扩容需 `REORGANIZE`/`ADD PARTITION` 重分布 |
| `KEY` / `LINEAR KEY` | 允许 `TEXT`/`BLOB` 之外的数据类型，可省略列（默认主键） | 字符串键均匀打散 | 子分区必须用 `HASH` 或 `KEY` |

- **NULL 语义**：整数分区表达式中 `NULL` 被视为小于任何非 `NULL` 值，通常落入最低的 `RANGE` 分区；`LIST` 分区需显式在值列表中写 `NULL` 才能容纳 `NULL`。`COLUMNS` 分区不支持在分区表达式中使用函数。
- **子分区**：仅 `RANGE` 与 `LIST` 可再子分区，子分区只能是 `HASH` 或 `KEY`；`SUBPARTITION BY KEY()` 必须显式指定列（与 `PARTITION BY KEY()` 不同，属已知限制 Bug #51470）。
- **表达式限制**：允许 `+ - *` 与 `DIV`，不允许 `/` 与位运算符 `| & ^ << >> ~`；不允许存储过程、存储函数、可加载函数、插件、声明变量或用户变量，分区键也不能是子查询。

---

## 3. ✅ 建表前必须核对的硬约束

以下为 MySQL 8.4 官方限制清单，任何一条不满足都会在 `CREATE TABLE` / `ALTER TABLE` 阶段失败或埋下运维隐患：

| 类别 | 限制 | 常见坑 |
| :--- | :--- | :--- |
| 存储引擎 | 8.4 仅 `InnoDB` 与 `NDB` 原生支持分区；`MyISAM` 等报 `ER_CHECK_NOT_IMPLEMENTED` | 遗留表引擎未统一为 InnoDB |
| 分区数上限 | 非 NDB 表最多 **8192** 个分区，**包含子分区**；NDB 上限取决于版本与数据节点数 | 按天建分区超过 20 年即触顶；分区过多还会触发 `open_files_limit` / "Out of resources when opening file" |
| 唯一键规则 | **表中每个唯一键（含主键）都必须包含分区表达式使用的全部列**，否则报 `ERROR 1503` / `1491` | 已有 `PRIMARY KEY(id)` 的表想按 `created_at` 分区，须先把 `created_at` 加入主键，或改按 `id` 分区 |
| 外键 | 分区 `InnoDB` 表不支持外键：既不能含外键引用，也不能被其他 `InnoDB` 表引用 | 业务表改造前需先评估外键解耦方案 |
| 索引类型 | 分区表不支持 `FULLTEXT` 索引与全文搜索；不能使用 `POINT`、`GEOMETRY` 等空间数据类型列 | 商品检索类大表不可直接分区 |
| 表类型 | 临时表、日志表不能分区 | 中间表脚本复用时报错 |
| SQL 模式 | 分区表**不保存创建时的 SQL 模式**；强烈建议建表后不要更改服务器 `sql_mode`，主从必须一致 | 源库与副本 `sql_mode` 不同会导致分区表达式求值不同、复制失败甚至分区分布不一致 |
| `LOAD DATA` | MySQL 8.4 中每分区占用 **130 KB** 导入缓冲内存 | 分区数量大时批量导入内存放大明显 |
| 表级目录选项 | 表级 `DATA DIRECTORY` / `INDEX DIRECTORY` 被忽略；可作用于 InnoDB 单个分区或子分区，且目录须为 InnoDB 已知目录 | 误以为写在表级能把不同分区放不同盘 |
| 在线加列 | 对分区表执行 `ALTER TABLE ... ADD COLUMN ... ALGORITHM=INSTANT` 后，**不能再与该表交换分区** | 先规划 `EXCHANGE PARTITION` 再决定是否用 INSTANT 加列 |
| `ORDER BY` | `ALTER TABLE ... ORDER BY` 只在**每个分区内部**排序，不保证跨分区全局有序 | 依赖物理顺序的查询失效 |

> ⚠️ 分区键本身必须是整数列或返回整数的表达式；两个例外是 `[LINEAR] KEY`（除 `TEXT`/`BLOB` 外的任意有效类型）与 `RANGE/LIST COLUMNS`（字符串、`DATE`、`DATETIME`）。`BLOB`/`TEXT` 永远不能作为分区键，`ENUM` 列表达式也不可用。

---

## 4. 🛠️ 建表示例与分区裁剪验证

### 4.1 按月 RANGE COLUMNS 分区（推荐骨架）

```sql
-- 示例库表与账号均为占位符；主键必须包含分区列 created_at
CREATE TABLE biz.order_log (
    id          BIGINT NOT NULL,
    tenant_id   BIGINT NOT NULL,
    created_at  DATE   NOT NULL,
    amount      DECIMAL(18, 2) NOT NULL,
    PRIMARY KEY (id, created_at),
    KEY idx_tenant_time (tenant_id, created_at)
) ENGINE=InnoDB
PARTITION BY RANGE COLUMNS(created_at) (
    PARTITION p202701 VALUES LESS THAN ('2027-02-01'),
    PARTITION p202702 VALUES LESS THAN ('2027-03-01'),
    PARTITION p202703 VALUES LESS THAN ('2027-04-01'),
    PARTITION pmax    VALUES LESS THAN (MAXVALUE)
);
```

要点：

- `p202701` 覆盖 `created_at < '2027-02-01'`，`pmax` 兜底，避免超出分区上界时插入报「Table has no partition for value」；
- 主键改为 `(id, created_at)` 满足「每个唯一键包含全部分区列」，业务侧需重新评估按 `id` 单列查询的唯一性保证与二级索引代价；
- 按月/按日粒度取决于单分区目标行数与归档周期，**没有通用固定阈值**，以压测与随版本手册为准。

### 4.2 用 EXPLAIN 验证分区裁剪

`EXPLAIN SELECT` 输出的 `partitions` 列列出查询将扫描的分区（非分区表该列为 `NULL`）：

```sql
EXPLAIN SELECT * FROM biz.order_log
WHERE created_at >= '2027-02-01' AND created_at < '2027-03-01';
-- 期望：partitions = p202702

EXPLAIN SELECT * FROM biz.order_log
WHERE id = 42;
-- 期望：partitions = p202701,p202702,p202703,pmax（未裁剪，需评估索引代价）
```

**裁剪失效的典型原因**：

- 查询条件不含分区列，或分区列被函数包裹（如 `WHERE MONTH(created_at)=2` 无法直接对齐 `RANGE COLUMNS(created_at)`）；
- 分区表达式使用了查询条件中未出现的列；
- 分区列与条件列存在隐式类型转换（参见[专项：隐式转换致索引失效](/mysql-fault-implicit-cast)）；
- 对分区列做 `OR` 混合条件导致优化器无法收敛分区集合。

---

## 5. 🔧 分区生命周期运维

### 5.1 RANGE / LIST 分区的增删改

```sql
-- 仅能追加到 RANGE 高端（不能插到已有分区之前）
ALTER TABLE biz.order_log
    ADD PARTITION (PARTITION p202704 VALUES LESS THAN ('2027-05-01'));

-- 拆分已有分区：不丢数据，新旧覆盖范围须一致，RANGE 只可重组相邻分区
ALTER TABLE biz.order_log
    REORGANIZE PARTITION pmax INTO (
        PARTITION p202704 VALUES LESS THAN ('2027-05-01'),
        PARTITION pmax    VALUES LESS THAN (MAXVALUE)
    );

-- ⚠️ 高危：DROP PARTITION 会连同分区内全部数据一起删除，且不报告删除行数
-- 执行前必须先备份并确认归档完成；需表的 DROP 权限
ALTER TABLE biz.order_log DROP PARTITION p202701;

-- 仅清空分区数据、保留分区定义
ALTER TABLE biz.order_log TRUNCATE PARTITION p202702;
```

| 操作 | SQL | 是否丢数据 | 关键限制 |
| :--- | :--- | :--- | :--- |
| 追加 | `ADD PARTITION (...)` | 否 | `RANGE` 只能高端追加；`LIST` 不能包含已有值，否则 `ERROR 1465`；低端拆分用 `REORGANIZE`（`ERROR 1463`） |
| 重组 | `REORGANIZE PARTITION ... INTO (...)` | 否 | 新旧覆盖整体范围/值集合一致；`RANGE` 只可重组**相邻**分区；**不能**改分区类型、表达式或分区列（需 `ALTER TABLE ... PARTITION BY`） |
| 删除 | `DROP PARTITION` | **是**（整分区） | 需 `DROP` 权限；`NDBCLUSTER` 不支持；`DROP` 的 `LIST` 分区值此后不可再插入 |
| 清空 | `TRUNCATE PARTITION` / `TRUNCATE PARTITION ALL` | **是**（分区数据） | 保留表定义与分区方案 |
| 去分区 | `ALTER TABLE ... REMOVE PARTITIONING` | 否（数据保留） | 重建表，需评估锁与磁盘空间 |

### 5.2 维护命令与 InnoDB 特例

```sql
ALTER TABLE biz.order_log REBUILD PARTITION p202702;
ALTER TABLE biz.order_log ANALYZE PARTITION p202702;
ALTER TABLE biz.order_log CHECK   PARTITION p202702;
ALTER TABLE biz.order_log REPAIR  PARTITION p202702;
-- 上述语句均支持以 ALL 代替分区名列表
```

> ⚠️ **`OPTIMIZE PARTITION` 的 InnoDB 陷阱**：官方明确说明，包括 InnoDB 在内的部分引擎不支持按分区优化，`ALTER TABLE ... OPTIMIZE PARTITION` 会分析并**重建整张表**并给出警告。对 InnoDB 分区表应使用 `REBUILD PARTITION` + `ANALYZE PARTITION` 替代，避免误把「单分区维护」变成「全表重建」。

### 5.3 分区元数据查询与归档交换

```sql
-- 查看分区名、表达式、行数近似值与数据长度
SELECT TABLE_SCHEMA, TABLE_NAME, PARTITION_NAME, PARTITION_EXPRESSION,
       TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH
FROM INFORMATION_SCHEMA.PARTITIONS
WHERE TABLE_SCHEMA = 'biz' AND TABLE_NAME = 'order_log'
ORDER BY PARTITION_ORDINAL_POSITION;

SHOW CREATE TABLE biz.order_log\G
SHOW TABLE STATUS LIKE 'order_log';
-- Create_options 包含 partitioned，Engine 为所有分区共用引擎
```

- 分区与表交换使用 `ALTER TABLE ... EXCHANGE PARTITION ... WITH TABLE ...`，适合同结构历史表快速归档/挂载；对分区表做过 `ALGORITHM=INSTANT` 加列后不可再交换（见第 3 节）。
- 当 `binlog_format=ROW` 时，分区信息会记录在二进制日志行事件中；跨分区修改同一事务会生成多个行事件，`mysqlbinlog -v` 可见分区信息，回放与审计时需留意。

---

## 6. 🚨 常见故障与坑

| 现象 | 根因 | 处置 |
| :--- | :--- | :--- |
| 插入报 `Table has no partition for value ...` | 无 `MAXVALUE` 兜底或新日期未提前加分区 | 临时添加覆盖分区；建立「提前 N 个周期自动预建分区」的周检机制 |
| `ERROR 1503` / `1491`：主键必须包含分区函数所有列 | 唯一键未覆盖分区列 | 调整主键为联合主键，或改分区键；**不要**直接删主键 |
| `ERROR 1463`：VALUES LESS THAN 必须严格递增 | 试图用 `ADD PARTITION` 在中间插入分区 | 改用 `REORGANIZE PARTITION` 拆分相邻分区 |
| `ERROR 1465`：LIST 常量重复定义 | 新分区值已被既有分区占用 | 用 `REORGANIZE PARTITION` 重组两个分区，重新划分各分区的值集合归属 |
| 删除历史分区后磁盘空间未回落 | `DROP PARTITION` 未执行或 InnoDB 表仍被长事务/复制持锁 | 确认分区已删除、检查长事务与 `innodb_file_per_table`，用 `INFORMATION_SCHEMA.PARTITIONS` 复核 |
| `OPTIMIZE PARTITION` 锁全表、耗时暴增 | InnoDB 不支持按分区优化，触发整表重建 | 改用 `REBUILD PARTITION` + `ANALYZE PARTITION` |
| 分区数过多导致打开表报 Out of resources | 超过 `open_files_limit` 或逼近 8192 上限 | 扩大分区粒度（日→月）、合并冷分区、按 OS 能力调整 `open_files_limit` |
| 主从复制在分区表上报错或数据分布不一致 | 主从 `sql_mode` 不同 | 统一主从 `sql_mode`，重建不一致的副本分区表 |
| 查询没有裁剪、全分区扫描 | 条件不含分区列或分区列被函数包裹 | 改写 SQL 使条件直接对齐分区列；必要时调整分区表达式 |

> ⚠️ **不要以 `DROP PARTITION` 代替归档备份**：该语句不返回删除行数、执行后无法通过 `DELETE` 回滚，必须「先备份 → 校验备份可恢复 → 再删分区」，并在变更单中逐分区确认名称与范围。

---

## 7. ✅ dev / prod 差异与上线清单

| 项 | dev / 测试 | prod 生产 |
| :--- | :--- | :--- |
| 分区粒度 | 用少量分区验证裁剪与 `REORGANIZE` 行为 | 按归档周期与单分区容量确定，预留 `pmax` 兜底 |
| 分区预建 | 手工添加 | 定时任务提前预建未来 N 个周期分区并告警兜底分区行数 |
| DDL 窗口 | 可直接 `ALTER TABLE` | 先评估在线变更工具或择低峰；分区操作通常持写锁，需核对 Online DDL 支持范围 |
| 权限 | 开发账号可操作 | 应用账号**不得**授予 `DROP` 权限，防止误删分区；归档账号最小授权并双人复核 |
| 备份与演练 | 验证 `EXCHANGE PARTITION` 流程 | 定期备份 + 「备份恢复 → 删除分区」演练留档 |
| SQL 模式 | 与生产保持一致 | 全拓扑（主从、只读实例）统一，建表后禁止变更 |

**上线前检查**
- [ ] 引擎为 InnoDB，`innodb_file_per_table` 已开启，无外键、无 FULLTEXT/空间列依赖
- [ ] 每个唯一键（含主键）均包含分区表达式的全部列
- [ ] 分区数远低于 8192（含子分区），`open_files_limit` 满足并留有裕量
- [ ] `EXPLAIN` 已验证核心业务 SQL 的 `partitions` 裁剪效果
- [ ] 已建立预建分区、兜底分区监控与归档备份 SOP
- [ ] 主从 `sql_mode` 一致，应用账号无 `DROP` 权限

---

## 8. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| 8.4 仅 InnoDB / NDB 提供原生分区支持 | MySQL 8.4 Reference Manual *Chapter 26* | 其余引擎报 `ER_CHECK_NOT_IMPLEMENTED` |
| 分区类型、COLUMNS、子分区与 NULL 语义 | *26.2 Partitioning Types* | `SUBPARTITION BY KEY` 必须显式列；BLOB/TEXT 不可作分区键 |
| `ADD` / `DROP` / `REORGANIZE PARTITION` 语义与错误码 | *26.3.1 Management of RANGE and LIST Partitions* | `NDBCLUSTER` 不支持 `DROP PARTITION`；`DROP` 不报告删除行数 |
| `REBUILD` / `ANALYZE` / `CHECK` / `REPAIR` / `TRUNCATE PARTITION` | *26.3.4 Maintenance of Partitions* | InnoDB 的 `OPTIMIZE PARTITION` 会重建整表并告警 |
| `INFORMATION_SCHEMA.PARTITIONS`、`SHOW CREATE TABLE`、`EXPLAIN` 的 `partitions` 列 | *26.3.5 Obtaining Information About Partitions* | 行事件分区信息仅 `binlog_format=ROW` 时记录 |
| 8192 分区上限、唯一键包含分区列、外键/FULLTEXT/空间列/SQL 模式/130 KB 导入缓冲等 | *26.6 Restrictions and Limitations* | NDB 上限依版本与数据节点数而定；具体 Online DDL 行为以随版本手册为准 |

> 整理说明：本文库表名、账号与主机均为占位符或 RFC5737 文档保留地址，不含真实公网 IP、内网域名、明文凭据或真实主机名。MySQL 分区相关语法、选项、默认值、错误码与版本边界**以实际部署版本官方手册为准**；分区变更属高危 DDL，生产执行前须在同版本测试环境演练并做好备份。
