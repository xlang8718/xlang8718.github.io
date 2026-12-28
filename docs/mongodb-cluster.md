# ① MongoDB 集群部署与高可用选型

> **本文是「MongoDB」运维系列的第 ① 篇**，讲版本线、副本集（Replica Set）部署、分片集群（Sharded Cluster）架构、写关注与高可用选型。**MongoDB 的高可用基石是副本集——生产环境一律以副本集形态部署，即使只有单节点也用单成员副本集，以便将来无缝扩容**。依据 mongodb.com 官方文档（Replication / Replica Set Members / Sharding / Write Concern / mongod configuration）。
>
> 参考：[Replication and Replica Set Fundamentals](https://www.mongodb.com/docs/manual/replication/) · [Replica Set Members](https://www.mongodb.com/docs/manual/core/replica-set-members/) · [Sharding Introduction](https://www.mongodb.com/docs/manual/sharding/) · [Write Concern](https://www.mongodb.com/docs/manual/reference/write-concern/) · [mongod Configuration Options](https://www.mongodb.com/docs/manual/reference/configuration-options/)
>
> 相关阅读：[② 业务对接规范](/mongodb-business) · [③ 日常操作速查](/mongodb-daily-ops) · [④ 监控告警建设](/mongodb-alerting) · [⑤ 故障处理手册](/mongodb-troubleshooting) · ⑥ 性能调优指南 · ⑦ 巡检工作清单（⑥⑦ 尚在整理，先以纯文本列出）

---

## 1. 🧭 版本线与部署形态（先看这一节）

MongoDB 分社区版（Community）与企业版（Enterprise），并提供托管服务 Atlas。自管理部署按形态分三类：

| 形态 | 组成 | 适用 | 备注 |
| :--- | :--- | :--- | :--- |
| 单实例（standalone） | 单个 `mongod` | ❌ 仅 dev / 测试 | 无冗余、无故障转移，禁止用于生产 |
| **副本集（Replica Set）** | 一组维护相同数据集的 `mongod` | ✅ 生产基线 | 提供冗余与高可用，是所有生产部署的基础 |
| 分片集群（Sharded Cluster） | shard + `mongos` + config server | ✅ 大数据量/高吞吐 | 每个 shard 与 config server 都必须是副本集 |

> ⚠️ **具体版本号、支持周期与最新小版本以 mongodb.com 官方 Release Notes / Versioning 页面为准**。新建集群选仍在支持期内的稳定版本，并始终运行最新小版本。本文所有配置项名称与默认值均标注「以随版本官方手册为准」，不固化未经核实的取值。

**术语约定**：Primary = 主节点，接收所有写操作；Secondary = 从节点，异步复制 oplog 并应用；oplog = 操作日志（复制的基石）；Arbiter = 仲裁节点，只投票不存数据。

---

## 2. 🧩 副本集成员与选举

### 2.1 成员角色

| 角色 | 是否存数据 | 是否投票 | 能否成为 Primary | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| Primary | 是 | 是 | — | 唯一接收写操作的节点 |
| Secondary | 是 | 是（默认） | 是 | 数据冗余、可读、可参与选举 |
| Secondary（priority 0） | 是 | 是 | 否 | 异地冷备、专用报表节点 |
| Hidden | 是 | 是 | 否（priority 0） | 对应用不可见，专用备份/报表 |
| Delayed | 是 | 是 | 否 | 保留"历史快照"，误删恢复 |
| Arbiter | 否 | 是（1 票） | 否 | 仅投票、省钱凑多数 |

**官方硬约束**（以随版本官方手册为准）：

- 副本集**最多 50 个成员**，其中**最多 7 个投票成员**。
- 官方**推荐最小配置是 3 个数据承载成员**（1 Primary + 2 Secondary）。
- 每个节点只能属于**一个**副本集。
- 一个副本集**最多只有一个**能完成 `{ w: "majority" }` 写操作的 Primary；特定情况下可能短暂出现两个节点各自认为自己是 Primary，但只有一个能完成 majority 写。

> 📌 **为什么用奇数成员**：选举需要多数（majority）才能选出 Primary。3 成员多数为 2，可容忍 1 个节点故障；4 成员多数为 3，同样只容忍 1 个故障却多花一台机器，故奇数更经济。

### 2.2 关于 Arbiter 的警告

- 仲裁节点**不持有数据、不提供数据冗余**，只是凑投票数。
- **不要**把仲裁节点和 Primary/Secondary 部署在同一台机器上。
- 在分片集群中，shard 采用 **PSA（Primary-Secondary-Arbiter）** 架构时，若数据承载的 Secondary 不可用，`w: majority` 写将无法完成，导致**可用性丢失**——因多数确认所需的成员里包含不存数据的仲裁节点。核心生产环境优先用 3 个数据承载成员，而非 PSA。

---

## 3. ⚖️ 高可用形态选型

| 形态 | 解决什么 | 不解决什么 | 适用 |
| :--- | :--- | :--- | :--- |
| 单实例 | 简单、省成本 | 冗余、故障转移 | ❌ 仅 dev |
| **3 成员副本集（P-S-S）** | 冗余、自动故障转移、majority 耐久 | 水平扩展写能力、超大容量 | ✅ 中小生产基线 |
| 副本集 + 异地/隐藏/延迟成员 | 灾备、误删恢复、报表隔离 | 跨地域强一致 | ✅ 核心生产 |
| **分片集群** | 水平扩展读写与存储 | 单分片内的高可用（靠分片自身副本集） | ✅ 大数据量/高吞吐 |

> 📌 **分片不是高可用的替代品**：分片集群里每个 shard、config server 都必须自身是副本集。分片解决的是"容量与吞吐"，副本集解决的是"冗余与故障转移"，两者正交。

---

## 4. 🛠️ 三成员副本集部署实战

### 4.1 规划（示例，全部为占位符）

| 节点 | 角色 | 主机（示例） | 端口 |
| :--- | :--- | :--- | :--- |
| mongo1 | Primary（初始） | `<mongo1-host>` | 27017 |
| mongo2 | Secondary | `<mongo2-host>` | 27017 |
| mongo3 | Secondary | `<mongo3-host>` | 27017 |

> ⚠️ 官方从 MongoDB 5.0 起，**仅用 IP 地址配置的节点无法通过启动校验、不会启动**，建议使用 DNS 主机名。示例主机名均为占位符，不含真实内网域名。端口：`mongod` 默认 27017，shard 成员 27018，config server 成员 27019。

### 4.2 配置文件（YAML，ASCII 编码）

```yaml
# /etc/mongod.conf —— 三台节点配置相同，仅主机名/绑定地址按需调整
# 官方强调：配置文件必须使用 ASCII 编码，不支持 UTF-8
storage:
  dbPath: "/var/lib/mongodb"
  engine: "wiredTiger"

systemLog:
  path: "/var/log/mongodb/mongod.log"
  logAppend: true

processManagement:
  fork: true

net:
  bindIp: "localhost,<mongo1-host>"   # 用主机名；各节点改为自身主机名
  port: 27017

replication:
  replSetName: "rs0"                    # 副本集内所有节点必须同名

security:
  authorization: "enabled"
  keyFile: "/etc/mongodb/keyfile"       # 副本集成员内部认证；keyFile 隐含 --auth
```

> ⚠️ **生产必须启用认证**：`security.keyFile` 用于成员间内部认证，且**隐含启用 `--auth`**；启用后客户端需先认证。keyFile 权限须设为仅属主可读（如 `600`）。首次创建用户前，`localhost` 接口可在无用户时访问，创建第一个用户后立即受限。journaling 自 MongoDB 6.1 起始终启用，`storage.journal.enabled` 等相关开关已移除。以上选项名与默认值以随版本官方手册为准。

### 4.3 启动与初始化副本集

```bash
# 三台节点分别启动（示例命令，路径按实际替换）
mongod --config /etc/mongod.conf

# 在任一节点用 mongosh 连接并初始化副本集
mongosh "mongodb://<mongo1-host>:27017/?directConnection=true"

# 在 mongosh 内执行
rs.initiate({
  _id: "rs0",
  members: [
    { _id: 0, host: "<mongo1-host>:27017" },
    { _id: 1, host: "<mongo2-host>:27017" },
    { _id: 2, host: "<mongo3-host>:27017" }
  ]
})
```

```bash
# 查看副本集状态与选举结果
mongosh "mongodb://<mongo1-host>:27017" --eval 'rs.status().members.map(m => ({name: m.name, stateStr: m.stateStr, health: m.health}))'

# 查看计算出的 majority 数量
mongosh "mongodb://<mongo1-host>:27017" --eval 'rs.status().writeMajorityCount'
```

> 📌 `rs.status()` 的 `stateStr` 常见值：`PRIMARY` / `SECONDARY` / `ARBITER` / `STARTUP2`（同步中）/ `RECOVERING` / `DOWN`。`votingMembersCount` 与 `writableVotingMembersCount` 可用于核对投票成员。字段含义以随版本官方手册为准。

---

## 5. 🧱 分片集群架构（大数据量时再上）

### 5.1 三大组件

| 组件 | 作用 | 部署要求 |
| :--- | :--- | :--- |
| **shard** | 存一部分分片数据 | 每个 shard **必须是副本集** |
| **`mongos`** | 查询路由，客户端统一入口 | 可多个，无状态 |
| **config server** | 存集群元数据与配置 | **必须是副本集（CSRS）**，且必须运行 WiredTiger |

> ⚠️ **客户端只能连 `mongos`，绝不能直连某个 shard 做读写**。从 MongoDB 8.0 起，直连分片节点执行不支持的命令会报错；DDL 与 `applyOps` 等只能经 `mongos` 执行（自 8.3 起对所有分片集群如此）。版本边界以随版本官方手册为准。

### 5.2 分片键（Shard Key）是关键决策

- MongoDB 以**分片键**把集合文档分布到各 shard；分片键可是一个或多个字段。
- 分片集群按 **chunk**（基于分片键的区间）划分数据，后台 balancer 迁移 chunk 以均衡分布。
- 查询**包含分片键或其复合前缀**时，`mongos` 可定向到特定 shard；否则**广播到所有 shard**（scatter/gather），代价高。
- 分片策略：**哈希分片**（分布均匀，适合单调递增键，但范围查询多为广播）与**范围分片**（范围查询可定向，但依赖分片键选择，选差会导致分布不均）。
- 自 MongoDB 5.0 起可**重新分片**（改变分片键）；自 8.0 起推荐用 `sh.shardAndDistributeCollection()` 一步分片并重平衡（需满足资源要求）。
- 从 MongoDB 5.1 起，启动/重启/添加 shard 时必须设置**集群级写关注（CWWC）**，否则若分片默认写关注为 `{ w: 1 }` 会启动失败。

> 📌 **分片键选择原则**：高基数、分布均匀、查询常用、尽量不被更新（分片键值更新受约束，`_id` 作为分片键不可变）。分片键一旦选错，迁移与重分片成本高，务必在上线前充分评估。

---

## 6. ✍️ 写关注（Write Concern）与耐久性

写关注格式：`{ w: <value>, j: <boolean>, wtimeout: <number> }`（以随版本官方手册为准）。

| 写法 | 含义 | 风险 / 要点 |
| :--- | :--- | :--- |
| `w: 1` | 确认写已到 standalone 或副本集 Primary | Primary 在复制到 Secondary 前故障会**回滚** |
| `w: "majority"` | 确认多数数据承载投票成员已把变更写入本地 oplog | **大多数部署的默认写关注**，failover 后更不易丢数据 |
| `w: <number>` | 确认传播到指定数量节点 | `w>1` 需 Primary + 若干 Secondary；Secondary 不必是投票成员 |
| `j: true` | 要求 `w` 指定成员写入磁盘 journal | 单独使用**不能**替代 majority 防回滚 |
| `wtimeout` | 等待写关注达成的毫秒上限 | 超时返回错误但**不撤销**已成功的写；不设则无限阻塞 |

**majority 的计算**：取以下两者较小值——① 所有投票成员（含 arbiter）的多数；② 数据承载投票成员的数量。`rs.status().writeMajorityCount` 给出结果。

- 3 成员 P-S-S：多数 = min(2, 3) = 2，写需到 Primary + 1 个 Secondary。
- 3 成员 P-S-A：多数 = min(2, 2) = 2，但 arbiter 不存数据，写需到 Primary + Secondary；**Secondary 挂掉时 `w: majority` 会超时或永不确认**——这正是避免 PSA 的原因。

> ⚠️ **自 MongoDB 8.0 起**，`{ w: "majority" }` 在多数数据承载成员 durably 写入 oplog entry 后即确认，**不再等待成员应用该写操作**。因此从 Secondary 紧跟 majority 写确认读取，可能读到尚未应用该写的数据；若要求立即读到，官方建议在**因果一致会话**中运行。自 5.0 起，处于 `STARTUP2` 状态的成员不参与 write majority。具体语义以随版本官方手册为准。

---

## 7. 🚀 部署与上线检查清单

| 阶段 | 检查项 | 判据 |
| :--- | :--- | :--- |
| 部署前 | 版本/许可、主机名解析、时钟同步（NTP） | 版本在支持期、主机名可解析 |
| 部署前 | 数据盘独立、XFS、足够 IOPS | 满足 WiredTiger 要求 |
| 部署中 | 三节点 `replSetName` 一致、`keyFile` 一致且权限 600 | 成员可互相认证 |
| 部署中 | `rs.initiate` 后 1 Primary + 2 Secondary | `rs.status()` 状态正常 |
| 上线前 | 认证启用、绑定地址收敛、防火墙放行成员端口 | 无未授权访问面 |
| 上线前 | 应用使用 `{ w: "majority" }`、连接串含全部成员 | 故障转移可自动重连 |
| 上线前 | 备份与监控接入（见 ④⑦） | 备份任务、告警规则就位 |

> ⚠️ 连接串要包含**全部副本集成员**并使用 `replicaSet=rs0` 参数，驱动才能自动发现 Primary 并在选举后重连；不要只连单个节点。凭据与连接串中的主机均为占位符。

---

## 8. 🧭 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 形态 | 单成员副本集或 3 成员 | ≥3 数据承载成员副本集 |
| 认证 | 可关闭（隔离网络） | 必须启用 `authorization` + `keyFile` |
| 写关注 | 默认即可 | 关键写用 `{ w: "majority" }` |
| 分片 | 一般不需要 | 容量/吞吐瓶颈时评估，慎选分片键 |
| 备份/监控 | 按需 | 强制接入（见 ④⑦） |

---

## 9. 🧾 整理说明

- 本文命令、配置项、成员上限、端口、默认值与版本边界均依据 mongodb.com 官方文档（Replication / Replica Set Members / Sharding / Write Concern / mongod configuration），**具体取值以随版本官方手册为准**。
- 示例主机名 `<mongo1-host>` 等、用户名、路径、副本集名均为**占位符**，不含真实信息；无真实公网 IP、邮箱、口令或主机名。
- 社区版/企业版/Atlas 的功能差异、最新支持版本与弃用项（如 8.0 起 LDAP 弃用、6.1 起 journaling 开关移除）以随版本官方 Release Notes 为准。
- 本系列按 ①~⑦ 生命周期展开；② 业务对接规范、③ 日常操作速查、④ 监控告警建设、⑤ 故障处理手册已完成，⑥⑦ 尚在整理。

---
