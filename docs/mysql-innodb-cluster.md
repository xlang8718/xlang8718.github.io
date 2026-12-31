# 专题：InnoDB Cluster 与 MySQL Router 高可用

> **本文是「MySQL」技术栈的深化专题**，「MySQL ①~⑦」与 5 篇故障专项覆盖主从复制与运维生命周期，本篇聚焦官方集成高可用方案 **MySQL InnoDB Cluster**（Group Replication + MySQL Router + MySQL Shell AdminAPI）的架构、部署边界与故障切换一致性。依据 MySQL 8.4 Reference Manual *Chapter 20 Group Replication*、*Chapter 23 InnoDB Cluster* 与 MySQL Shell *AdminAPI* 文档核实。
>
> 参考：[MySQL 8.4 InnoDB Cluster 简介](https://dev.mysql.com/doc/refman/8.4/en/mysql-innodb-cluster-introduction.html) · [Group Replication 要求](https://dev.mysql.com/doc/refman/8.4/en/group-replication-requirements.html) · [Group Replication 限制](https://dev.mysql.com/doc/refman/8.4/en/group-replication-limitations.html) · [MySQL Shell AdminAPI](https://dev.mysql.com/doc/mysql-shell/26.10/en/create-cluster.html)
>
> 相关阅读：[① 主从部署与高可用](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection) · [专项：MDL 元数据锁连锁阻塞](/mysql-fault-mdl-lock)

---

## 1. 🧭 方案定位：和传统主从有什么不同

InnoDB Cluster 不是「另一种复制」，而是官方把三件产品组合成一个可统一管理的整体：

| 组件 | 职责 | 关键特征 |
| :--- | :--- | :--- |
| MySQL Server + **Group Replication** | 成员管理、事务认证、自动故障转移 | 基于 GTID 与 Paxos 变体（XCom），写事务需组内多数认证通过 |
| **MySQL Shell AdminAPI** | 集群的创建、加入、切换、状态检查 | 提供 `dba` 与 `cluster` 对象，支持 JS/Python 脚本化 |
| **MySQL Router** | 应用与集群间的透明路由与负载均衡 | 通过 `--bootstrap` 读取集群元数据自动生成配置，不手工指向具体实例 |

与异步/半同步主从的核心差异：

| 维度 | 传统主从（见 ①） | InnoDB Cluster |
| :--- | :--- | :--- |
| 写入一致性 | 主库本地提交后异步/半同步传给从库 | 事务提交前经组内认证，冲突事务回滚 |
| 故障切换 | 需外部 HA 工具或人工 promote | 组内自动选主，Router 自动重路由 |
| 应用连接 | 需感知主库地址或走 VIP | 连 Router 发布端口，不感知拓扑变化 |
| 成员规模 | 从库可较多 | 单组**最多 9 个成员**，官方常见 3 / 5 节点 |

> ⚠️ InnoDB Cluster **不支持 MySQL NDB Cluster**；集群实例加入后，应只通过 MySQL Shell / AdminAPI 管理，不支持手工修改 Group Replication 关键配置或 `server_uuid` 等变量。

本文所有主机名、账号、口令、网段均为占位符或 RFC5737 文档保留地址；具体命令、选项名、默认值与版本边界一律标注「以随版本官方手册为准」。

---

## 2. 🧩 架构与部署形态

### 2.1 单主模式（推荐）与多主模式

- **单主模式（single-primary）**：仅一个 primary 接受读写，其余 secondary 只读。官方推荐形态，能容纳最多一个节点故障的标准配置为 **3 个实例**（5 个实例可容忍 2 个故障）。
- **多主模式（multi-primary）**：所有成员均可写，但受限于 certified 冲突检测与一众限制（见第 7 节），仅适合写冲突可控的特定业务；可通过 `Cluster.switchToMultiPrimaryMode()` / `switchToSinglePrimaryMode()` 在线切换。

### 2.2 典型三节点拓扑

```text
                      应用（不感知拓扑）
                             │
                    ┌────────┴────────┐
                    │  MySQL Router   │  ← --bootstrap 读取元数据
                    │  RW 端口 / RO 端口│
                    └────────┬────────┘
                             │
       ┌─────────────────────┼─────────────────────┐
       │                     │                     │
  ┌────┴────┐           ┌────┴────┐           ┌────┴────┐
  │ ic-1    │◀─────────▶│ ic-2    │◀─────────▶│ ic-3    │
  │ PRIMARY │  GR/XCom  │SECONDARY│  GR/XCom  │SECONDARY│
  └─────────┘           └─────────┘           └─────────┘
       成员间要求双向网络连通、低延迟；MySQL 8.0.27+ 默认 MYSQL 通信栈
```

- MySQL Router 通过 `--bootstrap` 从集群元数据生成 `mysqlrouter.conf`，按端口区分读写与只读连接；官方文档示例里经典 MySQL 协议读写默认端口为 `6646`（实际端口与路径以随版本官方手册为准）。
- 拓扑变化（实例故障、主库切换）由 Router 检测元数据后自动调整路由，应用无需自行处理 failover。
- **禁止手工配置 MySQL Router 指向具体 server 实例**，始终走 `--bootstrap`。

---

## 3. ✅ 前置要求与硬约束

Group Replication 对实例配置有强制要求，AdminAPI 会在 `dba.configureInstance()` / `dba.createCluster()` 阶段检查并（按选项）协助改写；以下为 MySQL 8.4 官方要求，具体取值与默认以随版本手册为准：

| 类别 | 要求 | 常见坑 |
| :--- | :--- | :--- |
| 存储引擎 | 业务表必须为 **InnoDB**；可用 `disabled_storage_engines` 禁用其他引擎 | 遗留 MyISAM / MEMORY 表会引发复制错误 |
| 主键 | 每张被复制的表必须有主键或非空唯一键等价物 | 无主键表导致冲突检测无法定位行 |
| 复制格式 | `binlog_format=ROW`；`log_replica_updates=ON`；开启 binlog | 8.4 中部分已默认开启，老版本需显式配置 |
| GTID | `gtid_mode=ON`、`enforce_gtid_consistency=ON` | 非默认，必须显式设置；`gtid_purged` 只能在 GR 未运行时修改 |
| 标识 | 各实例 `server_id` 唯一（1 ~ 2^32−1） | 与已有复制拓扑冲突 |
| 一致性参数 | `default_table_encryption`、`lower_case_table_names` 在所有成员一致 | 运行中不可改 `default_table_encryption` |
| 并行回放 | `replica_parallel_workers` 非 0 时需 `replica_preserve_commit_order=ON` | 8.4 默认 4 个并行线程；关闭并行时二者被忽略 |
| 网络 | 所有成员之间双向连通，低延迟、足带宽；关闭回环接口配置 | 回环接口会导致元数据不可达；跨机房高延迟易触发驱逐 |

> ⚠️ **组大小上限 9 个成员**（官方明确）；超过 9 个成员请求会被拒绝。生产建议奇数个成员（3 或 5），并使成员尽量靠近同一局域网。

---

## 4. 🛠️ 部署步骤（三节点示例）

> 以下命令中的 `icadmin` 为示例管理员账号占位符，实际口令请从环境变量或密钥管理系统注入，**严禁把明文口令写进脚本、配置或文档**。主机名 `ic-1` / `ic-2` / `ic-3` 与网段 `192.0.2.0/24` 为文档示例。

### 4.1 安装与实例准备

在每台机器安装 MySQL Server、MySQL Shell、MySQL Router（版本兼容矩阵以随版本官方手册为准），并准备基础配置：

```ini
[mysqld]
server_id=1                          # 每节点唯一，ic-2 用 2，ic-3 用 3
gtid_mode=ON
enforce_gtid_consistency=ON
binlog_format=ROW
log_bin=mysql-bin
log_replica_updates=ON
disabled_storage_engines="MyISAM,BLACKHOLE,FEDERATED,ARCHIVE,MEMORY"
default_table_encryption=OFF         # 所有成员保持一致
lower_case_table_names=0             # 所有成员保持一致
```

然后在每个实例上用 MySQL Shell 做实例配置（以根账号或具备相应权限的账号连接）：

```text
mysql-js> dba.configureInstance('icadmin@ic-1:3306', {clusterAdmin: 'icadmin'})
mysql-js> dba.configureInstance('icadmin@ic-2:3306', {clusterAdmin: 'icadmin'})
mysql-js> dba.configureInstance('icadmin@ic-3:3306', {clusterAdmin: 'icadmin'})
```

### 4.2 创建集群并加入成员

```text
mysql-js> \connect icadmin@ic-1:3306
mysql-js> var cluster = dba.createCluster('prodCluster', {
                         replicationAllowedHost: '192.0.2.0/24',
                         communicationStack: 'MYSQL'
                       })
mysql-js> cluster.addInstance('icadmin@ic-2:3306', {recoveryMethod: 'auto'})
mysql-js> cluster.addInstance('icadmin@ic-3:3306', {recoveryMethod: 'auto'})
mysql-js> cluster.status()
```

要点：

- `createCluster` 以当前连接的实例作为 seed，其他实例成为其副本；集群名非空且 ≤ 63 字符，仅允许字母数字、`_`、`-`、`.`。
- `recoveryMethod` 可选 `auto`（默认）、`clone`、`incremental`：当捐赠者缺少所需 binlog 或 GTID 集不兼容时，MySQL Clone 可简化新实例置备；选择策略以随版本官方手册为准。
- `replicationAllowedHost` 收紧 AdminAPI 自动创建内部账号的允许来源网段（示例 `192.0.2.0/24` 为 RFC5737 保留地址）。
- `communicationStack: XCOM|MYSQL`：MySQL 8.0.27+ 新建集群默认 `MYSQL`；已有 GR 组可用 `adoptFromGR: true` 接管。
- 创建/加入期间错误日志可能出现 `[MY-011685] The group name option is mandatory`、`[MY-011660] Unable to start Group Replication on boot`——这是 AdminAPI 启动 GR 过程中的无害信息，以随版本手册说明为准。

### 4.3 引导 MySQL Router 并托管

```bash
mysqlrouter --bootstrap icadmin@ic-1:3306 \
  --directory /opt/mysqlrouter/prod \
  --user mysqlrouter \
  --conf-base-port 6446 \
  --name prod_router
```

随后用 systemd 托管 Router（unit 模板按发行版与随版本官方手册调整），应用连接 Router 发布的读写与只读端口；集群Router 账号可通过 `cluster.setupRouterAccount('<router-user>')` 管理。

---

## 5. 🔒 一致性、选主与故障切换

### 5.1 故障切换一致性

主库故障后，新主库可能仍有旧主库未应用的积压事务；若立即放行读写，应用可能读到「时间倒流」的旧值。Group Replication 通过 `group_replication_consistency` 控制新主行为：

| 取值 | 语义 | 取舍 |
| :--- | :--- | :--- |
| `EVENTUAL` | 新主不等待积压应用完即对外服务（旧版本默认） | 可用性优先，可能短暂读到旧值 |
| `BEFORE_ON_PRIMARY_FAILOVER` | 新主在应用完积压前阻塞传入事务（**MySQL 8.4 起默认**） | 一致性优先，切换期间短暂阻塞 |
| `BEFORE` / `AFTER` / `BEFORE_AND_AFTER` | 事务读写前后提供更强的顺序保证 | 延迟与吞吐成本更高，按业务评估 |

AdminAPI 可在 `dba.createCluster()` 时通过 `consistency` 选项统一设置，并要求 MySQL 8.0.14+；新加入实例会自动同步该设置。为确保任意成员升主后行为一致，所有成员应保存相同的一致性级别（如 `SET PERSIST group_replication_consistency='BEFORE_ON_PRIMARY_FAILOVER'`）。完整取值与语义以随版本官方手册为准。

### 5.2 常用运维操作

```text
mysql-js> cluster.status()                              # 查看成员角色与集群状态
mysql-js> cluster.setPrimaryInstance('icadmin@ic-2:3306')  # 计划内主库切换
mysql-js> cluster.rejoinInstance('icadmin@ic-3:3306')   # 将被驱逐实例重新加入
mysql-js> cluster.listRouters()                         # 查看已引导的 Router
mysql-js> cluster.setupAdminAccount('icadmin2')         # 创建/升级管理账号
```

### 5.4 灾难恢复场景（**破坏性操作，须先评估与备份**）

- `Cluster.forceQuorumUsingPartitionOf(instance)`：仲裁丢失时，以指定实例所在分区强制恢复法定人数；**其余分区成员的数据一致性需人工核对**。
- `Cluster.rebootClusterFromCompleteOutage()`：整组停机后重启集群，按官方流程选定种子并重建视图；操作前务必确认各成员 GTID 与数据状态，避免把落后节点当种子。

> ⚠️ 上述恢复命令只在确认「哪一片分区数据最新」之后执行；盲目强制仲裁可能把旧数据重新提升为 primary。相关细节以随版本官方手册的操作前提为准。

### 5.3 驱逐与事务大小

- 单条事务消息若过大，5 秒网络复制窗口内无法在成员间完成拷贝，可能造成成员被误判故障并驱逐；`group_replication_member_expel_timeout` 可延长 suspicion 到驱逐的等待时间（AdminAPI `expelTimeout` 选项，范围 `0~3600` 秒，默认额外 5 秒）。
- 官方默认单事务上限 `group_replication_transaction_size_limit=150000000` 字节（约 143 MB），超限时事务回滚且不发送给 GCS；`group_replication_compression_threshold` 默认 `1000000` 字节（1 MB）触发压缩，`group_replication_communication_max_message_size` 默认 `10485760` 字节（10 MiB）触发分片。**大批量导入应拆小事务**（如切分 `LOAD DATA`），不要靠关闭保护参数硬扛。

---

## 6. 📊 日常观测与切换演练

| 观测对象 | 关注点 | 来源 |
| :--- | :--- | :--- |
| 集群整体 | 成员角色、在线状态、Router 注册情况 | `cluster.status()`、`cluster.listRouters()` |
| 成员状态 | `ONLINE` / `RECOVERING` / `OFFLINE` / `ERROR` | `performance_schema.replication_group_members` |
| 认证与流控 | 冲突计数、队列积压、flow control 是否触发 | `performance_schema.replication_group_member_stats`（字段名以随版本手册为准） |
| Router | 连接数、后端切换日志、读写端口健康 | Router 日志与状态文件 |
| 主机资源 | 网络延迟与丢包、磁盘、InnoDB 缓冲池命中 | 主机监控与 [④ 监控告警建设](/mysql-alerting) |

**切换演练建议（低峰期执行）**：

1. 记录当前 primary、各成员 `@@gtid_executed` 与业务写入 QPS 基线；
2. 执行 `cluster.setPrimaryInstance()` 做计划内切换，记录应用报错数与恢复耗时；
3. 再模拟 primary 宕机（停实例或断网），验证 `BEFORE_ON_PRIMARY_FAILOVER` 下应用是否仅短暂阻塞而非读到旧值；
4. 恢复故障节点，观察 `RECOVERING → ONLINE` 与 Router 路由回切；
5. 形成演练记录并回填巡检基线（见 [⑦ 巡检工作清单](/mysql-inspection)）。

---

## 7. ⚠️ 常见坑

1. **跨机房三节点部署**：GR 要求成员间持续双向低延迟通信；广域高延迟会拖慢认证、触发流控甚至误驱逐，不宜把三节点分散到高延迟地域。
2. **表没有主键**：冲突认证无法精确定位行，部署前应先整改表结构。
3. **加入集群后手工改 GR 参数**：官方明确不支持通过手工修改配置绕过 AdminAPI，会造成元数据与实际状态漂移。
4. **回环接口未处理**：官方文档提示元数据不可达可能与回环网络接口配置有关，需按版本手册检查。
5. **多主模式下的限制**：默认不支持 `SERIALIZABLE`、不支持多层级联外键、不支持跨节点并发 DDL 与同对象 DML、认证不感知 gap lock / 表锁 / 命名锁、`SELECT ... FOR UPDATE` 可能死锁；多主建议 `READ COMMITTED` 并开启 `group_replication_enforce_update_everywhere_checks=ON`。
6. **全局复制过滤器**：GR 成员不允许使用全局复制过滤器；非 GR 通道可按规则使用通道级过滤器，但不得用于 `group_replication_applier` / `group_replication_recovery`。
7. **大事务与 `LOAD DATA`**：默认约 143 MB 上限会直接回滚，先拆批再导入。
8. **升级用了 `--upgrade=MINIMAL`**：系统表未升级会导致 Group Replication 无法启动。
9. **把 Router 当连接池手工改配置**：应始终 `--bootstrap`，拓扑变更由元数据驱动。
10. **一致性级别各成员不一致**：某台落后节点升主即出现旧读；要全组统一设置。

---

## 8. ✅ dev / prod 差异与上线清单

| 项 | dev / 测试 | prod 生产 |
| :--- | :--- | :--- |
| 节点数 | 3 节点（同机容器亦可，注意端口与数据目录隔离） | 3 或 5 节点，跨机架/可用区但低延迟互通 |
| `replicationAllowedHost` | 可用示例网段或按环境放宽 | 严格限定集群与 Router 来源网段 |
| 一致性级别 | 可先验证 `BEFORE_ON_PRIMARY_FAILOVER` 行为 | 全组统一，权衡切换阻塞与旧读风险 |
| 口令与账号 | 占位符 + 本地密钥文件 | 密钥管理系统注入，最小权限，定期轮换 |
| 备份与演练 | 验证 Clone 与恢复链路 | 定期备份 + 计划内/故障切换演练留档 |

**上线前检查**
- [ ] 所有表 InnoDB 且有主键/非空唯一键，无全局复制过滤器
- [ ] `gtid_mode`、`binlog_format`、`log_replica_updates` 等前置项全组一致
- [ ] 组大小 ≤ 9，成员网络双向连通且延迟满足业务写入要求
- [ ] 管理员、Router 账号权限最小化，口令不落盘明文
- [ ] MySQL Router 已 `--bootstrap`，应用仅连 Router 端口
- [ ] 已做一次主库切换与节点重加入演练，并记录恢复耗时

---

## 9. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| InnoDB Cluster = MySQL Shell + Group Replication + MySQL Router，至少 3 实例 | MySQL 8.4 Reference Manual *Chapter 23* | 不支持 NDB Cluster |
| `dba.createCluster` / `addInstance` / `expelTimeout` / `replicationAllowedHost` / `communicationStack` | MySQL Shell *AdminAPI* 文档 | 选项可用性随 Shell 与 Server 版本变化 |
| `mysqlrouter --bootstrap` 自动生成路由配置，禁止手工指向实例 | MySQL Shell *Bootstrapping MySQL Router* | 端口与路径以随版本手册为准 |
| InnoDB、主键、GTID、ROW、唯一 `server_id`、一致性参数一致等要求 | MySQL 8.4 *Group Replication Requirements* | 部分项在 8.4 已默认开启 |
| 单组最多 9 成员；`group_replication_transaction_size_limit` 默认 150000000 字节 | MySQL 8.4 *Group Replication Limitations* | 压缩/分片阈值与上限以随版本手册为准 |
| `group_replication_consistency` 默认 `BEFORE_ON_PRIMARY_FAILOVER`（8.4.0+），旧版 `EVENTUAL` | MySQL Shell *Configuring Failover Consistency* / Group Replication 一致性文档 | `consistency` 选项需 MySQL 8.0.14+，多主模式无效 |

> 整理说明：本文命令中的主机、账号、口令、网段均为占位符或 RFC5737 文档保留地址，不含真实公网 IP、内网域名、明文凭据或真实主机名。InnoDB Cluster、Group Replication 与 MySQL Shell 的具体参数名、默认值、选项与版本支持矩阵**以实际部署版本官方手册为准**；生产切换与仲裁恢复操作请先在同版本测试环境演练并保留备份。
