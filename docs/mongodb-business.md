# ② MongoDB 业务对接规范

> **本文是「MongoDB」运维系列的第 ② 篇**，面向「业务应用要接 MongoDB」：账号与角色、认证与 TLS、连接串与驱动、写关注 / 读关注 / 读偏好、文档模型与索引、事务边界，一次约定清楚。**多数线上文档数据库事故源于接入规范缺失：一个高权限账号、一个连错单节点的连接串、一个没建索引的查询**。依据 mongodb.com 官方文档（Authentication / Authorization / Connection Strings / CRUD / Read Preference / Write Concern / Transactions / Indexes / Documents）。
>
> 参考：[Authentication](https://www.mongodb.com/docs/manual/core/authentication/) · [Role-Based Access Control](https://www.mongodb.com/docs/manual/core/authorization/) · [Connection Strings](https://www.mongodb.com/docs/manual/reference/connection-string/) · [Read Preference](https://www.mongodb.com/docs/manual/core/read-preference/) · [Transactions](https://www.mongodb.com/docs/manual/core/transactions/)
>
> 相关阅读：[① 集群部署与高可用选型](/mongodb-cluster) · [③ 日常操作速查](/mongodb-daily-ops) · [④ 监控告警建设](/mongodb-alerting) · [⑤ 故障处理手册](/mongodb-troubleshooting) · [⑥ 性能调优指南](/mongodb-tuning) · [⑦ 巡检工作清单](/mongodb-inspection)

---

## 1. 🧭 接入流程与责任分工

```text
业务需求 → 文档模型评审（嵌入 vs 引用 / 16 MiB 文档上限 / 分片键）
  → 账号与角色（最小权限）→ 认证与 TLS / 网络白名单 → 连接串与读写关注约定
  → 索引与慢查询复核 → 接入监控告警 → 灰度上线 → 验收与回滚预案
```

| 环节 | 负责人 | 产出 |
| :--- | :--- | :--- |
| 文档模型与集合设计 | 业务 + DBA | 集合清单、嵌入/引用决策、容量预估 |
| 账号与角色 | 运维 | 最小权限用户、`authSource`、来源 IP 限制 |
| 认证与传输 | 运维 | SCRAM / X.509、TLS 证书、网络白名单 |
| 连接串与池化 | 业务/平台 | 完整成员种子列表、池大小与超时 |
| 读写关注与读偏好 | 双方 | 关键写 `w: majority`、读偏好与一致性级别 |
| 索引与事务 | 业务 | 索引 DDL、事务边界与重试策略 |
| 变更 | 双方 | 变更窗口、索引创建方案、回滚脚本 |

---

## 2. 🔐 账号与角色（最小权限）

MongoDB 默认**不启用访问控制**；`security.authorization: enabled`（或 `--auth`）启用后，用户必须先认证；启用成员内部认证（如 `keyFile` 或 X.509）也会同时启用客户端授权。**首个创建的用户必须是具备管理其他用户权限的用户管理员**（localhost 例外下创建）。

```js
// 在 admin 库创建用户管理员（首个用户）
use admin
db.createUser({
  user: "<user-admin>",
  pwd: "<user-admin-password>",   // 口令由密钥管理系统注入，不写版本库
  roles: [{ role: "userAdminAnyDatabase", db: "admin" }]
})

// 业务读写账号：只给目标库 readWrite，不给任何 AnyDatabase / root
use orderdb
db.createUser({
  user: "<order-app>",
  pwd: "<app-password>",
  roles: [{ role: "readWrite", db: "orderdb" }]
})

// 报表只读账号
db.createUser({
  user: "<order-ro>",
  pwd: "<ro-password>",
  roles: [{ role: "read", db: "orderdb" }]
})

// 备份专用账号：见 ③ 备份章节
use admin
db.createUser({
  user: "<backup-user>",
  pwd: "<backup-password>",
  roles: [{ role: "backup", db: "admin" }]
})
```

**内置角色对照（简述，权限全集以随版本官方手册为准）**：

| 角色 | 适用范围 | 说明 |
| :--- | :--- | :--- |
| `read` / `readWrite` | 指定库 | 业务读写与只读账号的基础角色 |
| `dbAdmin` / `userAdmin` | 指定库 | 管理与用户授权，勿授予应用 |
| `backup` / `restore` | `admin` | 备份/恢复工具所需权限 |
| `clusterMonitor` | `admin` | 监控采集只读权限 |
| `readAnyDatabase` / `readWriteAnyDatabase` | 集群 | 跨库权限，仅平台运维按需使用 |
| `root` | 集群 | 超级权限，**严禁**给应用账号 |

> ⚠️ **角色只叠加、不削减**：官方明确「角色从不限缩权限」，一个用户同时拥有 `readWriteAnyDatabase` 与某库的 `read`，仍保有写权限；要收回须显式 `revokeRolesFromUser`。可用 `db.getUser("<user>")` 与 `rolesInfo` 的 `showPrivileges: true` 复核实际权限。
>
> 📌 用户**定义在哪一个库，就在哪个库认证**（`authenticationDatabase`），但可通过在其他库授予角色获得跨库权限。角色还可配置 `authenticationRestrictions` 限制来源/目标 IP 段，生产可作为白名单补充；具体字段以随版本官方手册为准。

---

## 3. 🔑 认证、TLS 与网络边界

| 机制 | 版本/发行版 | 适用 |
| :--- | :--- | :--- |
| **SCRAM**（SCRAM-SHA-256 / SCRAM-SHA-1） | 社区版与企业版默认 | 自管理生产首选用户名口令认证 |
| **X.509** | 社区版与企业版 | 客户端证书与副本集/分片集群内部成员认证，要求 TLS |
| Kerberos / OIDC / LDAP / AWS-IAM | 企业版为主 | 企业统一身份认证 |

> ⚠️ **LDAP 已弃用**：自 MongoDB 8.0（并延续至 9.0），数据库用户的 LDAP 认证与授权已弃用，未来版本将移除；新系统勿把 LDAP 作为长期依赖，需规划 SCRAM 或 X.509 / OIDC 替代，具体以随版本官方 Release Notes 为准。
>
> - 副本集/分片集群内部认证常用 `security.keyFile`（**隐含启用 `--auth`**），文件权限设为仅属主可读（如 `600`）；更高安全要求可选 X.509 成员证书。
> - 生产启用 TLS，客户端连接串带 `tls=true`，校验证书链与主机名；**避免使用 `--sslAllowInvalidCertificates` 跳过校验**。
> - `net.bindIp` 收敛到内网地址，防火墙仅放通应用网段、监控网段与副本集成员互访端口（默认 `mongod` 27017 / shard 27018 / config server 27019）。
> - 口令、keyFile 与证书私钥统一走密钥管理系统/文件权限管控，不写入代码、镜像或版本库；本文凭据一律 `<...>` 占位。

---

## 4. 🔗 连接串与驱动接入

| 形式 | 说明 |
| :--- | :--- |
| `mongodb://host1:27017,host2:27017,host3:27017/?replicaSet=rs0` | 标准连接串：**必须列出全部副本集成员**，驱动自动发现 Primary 并在选举后重连 |
| `mongodb+srv://<cluster-example>.mongodb.net/` | SRV 连接串：自动包含全部种子主机，服务器轮换无需改客户端配置（需 DNS SRV/TXT） |

```text
# 副本集标准连接串模板（主机名、库名、账号口令均为占位符）
mongodb://<mongo1-host>:27017,<mongo2-host>:27017,<mongo3-host>:27017/orderdb?replicaSet=rs0&authSource=admin&readPreference=primary&w=majority&retryWrites=true&tls=true

# 分片集群：客户端只连 mongos，绝不直连某个 shard
mongodb://<mongos1-host>:27017,<mongos2-host>:27017/orderdb?authSource=admin&w=majority&tls=true
```

| 参数 | 作用与约定 |
| :--- | :--- |
| `replicaSet` | 指定副本集名，启用拓扑发现与自动故障转移 |
| `authSource` | 认证数据库（用户定义在哪个库就填哪个库，常见 `admin`） |
| `w` / `readConcern` / `readPreference` | 客户端默认写关注、读关注与读偏好 |
| `retryWrites` / `retryReads` | 驱动层可重试写/读，配合副本集选举降低偶发失败 |
| `tls` / `tlsCAFile` | 启用 TLS 并校验证书 |
| `directConnection` | 强制直连单节点，**仅用于诊断或单成员副本集**；生产连接串勿设 `true`，否则失去自动故障转移 |

> ⚠️ **不要只把单个节点写进连接串**：主节点切换后应用会持续连到 Secondary 导致写失败。分片集群自 MongoDB 8.0 起直连 shard 执行不支持的命令会报错，DDL 与 `applyOps` 等只能经 `mongos`（自 8.3 起对所有分片集群如此）。
>
> **连接池**：驱动内置连接池，应按应用实例数与服务器连接上限估算「实例数 × 单实例池大小」，避免突发连接风暴；超时、最大等待时间与心跳间隔以所用驱动官方手册为准。

---

## 5. ⚖️ 写关注、读关注与读偏好

### 5.1 写关注（Write Concern）

`{ w: <value>, j: <boolean>, wtimeout: <number> }`（以随版本官方手册为准）：

| 写法 | 含义 | 风险 / 要点 |
| :--- | :--- | :--- |
| `w: 1` | 确认写已到 Primary | Primary 复制到 Secondary 前故障会**回滚** |
| `w: "majority"` | 确认多数数据承载投票成员已把变更写入本地 oplog | 多数部署的默认写关注，failover 后更不易丢数据 |
| `w: <number>` | 确认传播到指定数量节点 | Secondary 不必是投票成员 |
| `j: true` | 要求 `w` 指定成员写入磁盘 journal | 单独使用**不能**替代 majority 防回滚 |
| `wtimeout` | 等待达成的毫秒上限 | 超时返回错误但**不撤销**已成功的写；不设则无限阻塞 |

- **majority 计算**：`min(全部投票成员多数, 数据承载投票成员数)`，可用 `rs.status().writeMajorityCount` 核对。
- 自 MongoDB 5.0 起客户端默认写关注为 `w: "majority"`；自 **8.0** 起 `{ w: "majority" }` 在多数数据承载成员 **durably 写入 oplog entry 后即确认**，不再等待成员应用该写。若要求紧接着读到自己的写，使用**因果一致会话**（causally consistent session）或 `{ w: "majority" }` 配合相应读关注。版本语义以随版本官方手册为准。

### 5.2 读偏好（Read Preference）

| 模式 | 路由 | 适用 |
| :--- | :--- | :--- |
| `primary`（默认） | 仅 Primary | 强一致读写、事务 |
| `primaryPreferred` | 优先 Primary，不可用转 Secondary | 读多写少、允许短暂陈旧 |
| `secondary` | 仅 Secondary | 报表/分析，须容忍延迟 |
| `secondaryPreferred` | 优先 Secondary，无合格节点转 Primary | 尽量卸载主节点读压力 |
| `nearest` | 延迟窗口内任意成员 | 异地多活、就近读取 |

> ⚠️ 除 `primary` 外，读偏好**都可能返回陈旧数据**；可用 `maxStalenessSeconds` 与标签集（tag set）过滤过旧节点，但读偏好**不影响因果一致性，也不决定数据可见性**。**含读操作的事务必须使用 `primary`**，且事务内所有操作路由到同一成员。
>
> 📌 `readConcern` 的 `local` / `majority` / `snapshot` / `linearizable` 决定是否读取不会被回滚的数据与快照语义，与 `readPreference` 是两个正交维度；具体组合与限制以随版本官方手册为准。

---

## 6. 🧱 文档模型与索引规范

### 6.1 文档与命名硬约束（官方限制，以随版本官方手册为准）

| 项 | 限制 / 约定 |
| :--- | :--- |
| 单个 BSON 文档 | 最大 **16 MiB**，超出用 GridFS |
| BSON 嵌套深度 | 最多 **100 层**（每个 object/array 计一层） |
| `_id` | 集合内唯一、不可变、自动建唯一索引；不可用数组/正则作为值 |
| 字段名 | 不能有 `null` 字符；同一文档字段名不可重复；5.0 起放宽 `$` 与 `.`，但含 `$`/`.` 的字段会影响 `mongoimport`/`mongoexport` 等工具，业务命名应避开 |
| 命名空间长度 | 未分片集合/视图 255 字节，分片集合 235 字节 |
| 集合/数据库大小 | 无固定硬上限，取决于宿主文件系统；容量增长靠分片扩展 |

> 📌 **嵌入优先于引用**：高频一起读取、有界增长的数据放入同一文档（单次读写天然原子）；无界增长列表（如订单流水、操作日志）拆子集合引用，避免文档逼近 16 MiB 与数组无限膨胀。分片集群若不用 `_id` 做分片键，应用必须自行保证 `_id` 唯一（推荐驱动生成的 ObjectId）。

### 6.2 索引规范

```js
use orderdb
// 复合索引：遵循 ESR（等值 → 排序 → 范围）字段顺序
db.orders.createIndex({ tenantId: 1, status: 1, createdAt: -1 }, { name: "idx_tenant_status_time" })

// 唯一索引（注意幂等与空值语义）
db.users.createIndex({ email: 1 }, { name: "uk_email", unique: true })

// 部分索引：只为在途订单建索引，减少体积与写开销
db.orders.createIndex({ createdAt: -1 }, { name: "idx_open_orders", partialFilterExpression: { status: "OPEN" } })

// TTL 索引：用于会话/临时数据自动过期（仅支持 Date 类型字段）
db.sessions.createIndex({ expireAt: 1 }, { name: "idx_expireAt", expireAfterSeconds: 0 })
```

| 规范 | 做法 | 反例 |
| :--- | :--- | :--- |
| 索引与写放大 | 每个索引都会被每次写更新，按查询收益评估 | 给所有字段各建单字段索引 |
| 复合索引顺序 | 等值字段在前，排序字段居中，范围字段最后（ESR） | 把范围条件放最前导致后续字段无法用于排序/筛选 |
| 索引数量 | 单集合最多 64 个、复合索引最多 32 字段 | 索引堆到上限后写入劣化 |
| 大集合建索引 | 变更窗口执行，关注复制环境构建影响与内存限制 | 业务高峰对热集合直接 `createIndex` |
| 查询验证 | 用 `explain("executionStats")` 核对是否命中索引与扫描量 | 仅凭直觉判断「应该会走索引」 |

> ⚠️ 默认 `_id` 唯一索引不可删除；对已有大集合建索引会影响读写性能并占用构建内存（自托管默认 `maxIndexBuildMemoryUsageMegabytes` 为 200 MB / `createIndexes`，超出会写临时文件），具体参数与滚动/复制环境构建行为以随版本官方手册为准。

---

## 7. 🧵 事务与并发控制

- **单文档操作天然原子**；官方强调「分布式事务的可用性不应替代有效的文档模型设计」，多数场景应优先通过合理嵌入把原子性约束收敛在单文档内。
- 多文档 ACID 事务要求：副本集 `featureCompatibilityVersion` 至少 `4.0`、分片集群至少 `4.2`；Primary 使用 WiredTiger；分片集群中不得存在 `writeConcernMajorityJournalDefault: false` 的分片；含仲裁节点的副本集有额外限制（如含仲裁器的分片不参与多分片事务）。
- **事务内规则**：含读操作的事务必须使用 `primary` 读偏好；事务内**不得对单条写显式设置写关注**，写关注在提交时按事务级设置（MongoDB 5.0+ 客户端默认 `w: "majority"`）；一个会话同一时间最多一个打开的事务。
- **受限操作**：不得写 capped collection、不得读写 `config`/`admin`/`local` 与 `system.*`、不得使用 `listCollections`/`listIndexes`/`explain` 等；分片集合的 `distinct` 与 `count` 应改用聚合。
- **运行边界**：多文档事务默认生命周期由 `transactionLifetimeLimitSeconds` 控制（官方限制页给出默认 60 秒），具体时长与 oplog 限制以随版本官方手册为准；应用需对 `TransientTransactionError` / `UnknownTransactionCommitResult` 做带退避的重试，并避免在事务内执行慢操作或外部网络调用。

```js
// 驱动侧事务骨架（示意，实际 API 以所用语言驱动官方手册为准）
const session = client.startSession()
try {
  await session.withTransaction(async () => {
    await orders.insertOne(doc, { session })
    await inventory.updateOne(filter, { $inc: { stock: -1 } }, { session })
  }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" })
} finally {
  await session.endSession()
}
```

---

## 8. 🧰 dev / prod 建议

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 形态 | 单成员副本集或 3 成员 | ≥3 数据承载成员副本集；分片集群按容量评估 |
| 账号 | 可用较宽权限便于调试 | 库级最小权限 + 只读/备份账号分离，禁 `root` |
| 认证 | 隔离网络可简化 | SCRAM-SHA-256 或 X.509 + TLS + 网络白名单 |
| 连接串 | 可连单机 | 列全副本集成员 / 连 `mongos`，禁 `directConnection=true` |
| 写关注 | 默认即可 | 关键写 `w: majority` + 合理 `wtimeout` |
| 索引/DDL | 随意 | 评审 + 变更窗口 + explain 复核 |
| 事务 | 可随意试验 | 建模优先、事务短小、做好瞬时错误重试 |

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 认证成功但读写报权限不足 | `authSource` 填错，或用户定义库与角色库混淆 | 核对 `db.getUser()` 与 `authenticationDatabase` |
| 主节点切换后写全失败 | 连接串只写了单个节点 / 设了 `directConnection=true` | 列全成员并带 `replicaSet`，去掉直连参数 |
| 报表读到「刚写入」的数据却丢失 | 用 `secondary` 读偏好且写用 `w: 1` | 关键链路用 `w: majority` + 因果一致会话 |
| 开启认证后应用全部连不上 | 只开了 `authorization` 未配内部认证，或首个用户非管理员 | 按官方流程创建用户管理员并配置 `keyFile`/X.509 |
| 集合写入越来越慢 | 索引过多、文档逼近 16 MiB、无界数组膨胀 | 清理冗余索引，按嵌入/引用重构文档模型 |
| 事务频繁中止 | 事务过长、跨分片遇 critical section、未做瞬时错误重试 | 缩短事务、补重试退避、优化模型避免分布式事务 |
| 升级后 LDAP 登录不可用 | 8.0 起数据库用户 LDAP 弃用 | 规划 SCRAM / X.509 / OIDC 迁移 |

---

## 10. 📋 接入验收清单

- [ ] 应用账号为库级最小权限，读写/只读/备份账号分离，无 `root` 与 `AnyDatabase`
- [ ] 启用 `security.authorization` 与成员内部认证，生产启用 TLS 并校验证书
- [ ] 连接串包含全部副本集成员与 `replicaSet`，或统一连 `mongos`，无 `directConnection=true`
- [ ] 关键写使用 `w: majority` 并设 `wtimeout`，客户端启用可重试写
- [ ] 读偏好与读关注按业务一致性要求约定，事务使用 `primary`
- [ ] 集合文档远小于 16 MiB，索引经 `explain("executionStats")` 复核
- [ ] 事务有超时控制与瞬时错误重试策略
- [ ] 监控告警已接入（见 ④）

---

## 📚 参考来源与整理说明

- 官方文档：mongodb.com 的 *Authentication / Role-Based Access Control / Built-In Roles / Connection Strings / Write Concern / Read Preference / Read Concern / CRUD / Documents / Indexes / Transactions / MongoDB Limits and Thresholds*（访问日期：2026-12-23）。
- 所有角色名、参数名、默认值、版本边界、限制值与语义**以随版本官方手册为准**；社区版/企业版/Atlas 差异以对应版本官方 Release Notes 核对。
- 示例主机名 `<mongo1-host>`、库名、用户名、路径与口令均为**占位符**，不含真实公网 IP、邮箱、手机号、主机名或明文凭据。
- 本系列 ①~⑦ 已全部收官，相关条目均为站内链接。
