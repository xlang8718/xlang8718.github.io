# GaussDB 故障专项：单 CN 打满、gsql 连不上的三类官方报错

> **本文是「GaussDB 典型故障专项」第 3 篇**，也是 [③ 日常操作速查](/gaussdb-daily-ops) 与 [⑤ 故障处理手册](/gaussdb-troubleshooting) 的单场景深化。它把「连不上库」这件事拆成三层：**连接数/负载均衡**、**gsql 认证类报错**、**连接性能类假死**——三者表象相似，根因与处置完全不同。
>
> 依据：华为云 GaussDB 分布式《工具参考》（gsql 连接故障、连接性能问题、`log_hostname` 与 DNS、初始化语句慢、CN 数据盘满导致假死）、openGauss 官方文档《常见问题处理》（**5 分钟连接超时机制**、`server.key.cipher` 权限、GSS 认证需改 sha256、不要修改 `pg_hba.conf` 中主机相关设置）、公开社区《GaussDB 连接数打满但负载不高》的参数与连接池排查思路（标注为**经验值，非官方硬指标**）。**参数名、视图名与 gs_guc 用法一律以随版本官方手册为准**。
>
> 相关阅读：[① 集群部署与架构](/gaussdb-cluster) · [② 业务对接规范](/gaussdb-business) · [③ 日常操作速查](/gaussdb-daily-ops) · [④ 监控告警建设](/gaussdb-alerting) · [⑤ 故障处理手册](/gaussdb-troubleshooting) · [⑥ 性能调优指南](/gaussdb-tuning) · [⑦ 巡检工作清单](/gaussdb-inspection)

---

## 1. 🎬 故障现场：其余 CN 闲着，一个 CN 满了

```text
T+0     业务发版，连接池配置把流量固定打到某一个 CN（负载均衡未生效）
T+5min  该 CN 连接数逼近上限，新连接被拒；其余 CN 连接数很低
        应用报「连接超时 / FATAL: sorry, too many clients already」
T+8min  DBA 用 gsql 排查，卡了 5 分钟后报
        "gsql: wait <host>:<port> timeout expired"
T+10min 换一台客户端重试，又遇到
        "FATAL: GSS authentication method is not allowed because ... user password is not disabled"
T+15min 有人怀疑是密码错了，开始重置口令 —— 方向完全跑偏
```

最迷惑人的地方：**同一个「连不上」，背后叠了三个独立问题**：连接数倾斜（架构）、5 分钟超时（`-h`/`-p` 或认证未完成）、GSS 认证方式不匹配（配置），还有一个被忽略的 CN 磁盘满假死。按「密码错误」处理会白折腾很久。

> ⚠️ **先留证再动手**：记录 gsql **完整报错文本**、各 CN 的连接数与资源、`gs_om -t status`、`log_hostname` 状态、CN 数据盘使用率、DNS 配置与最近一次 `pg_hba.conf` 变更。**不要急着重置口令或大范围改 `pg_hba.conf`**。

---

## 2. 🔬 机理：三层问题，三张表

### 2.1 第一层：多 CN 的连接数与负载均衡

GaussDB 分布式包含多个 CN，业务连接若未均匀分发，会出现**「单 CN 打满、其余 CN 空闲」**（公开调优/运维资料点名的高频问题）。

公开社区排查资料给出的要点（**经验口径，非官方硬指标**）：

- `max_connections` 是 **POSTMASTER 级参数**：用 `gs_guc reload` 不生效，需要 `gs_guc set` 并重启实例。
- 开启线程池后「连接」与 worker 线程解耦，但**会话上下文、排序缓冲、临时内存仍占资源**；连接数不是越大越好，需按机器内存算账。
- 建议口径：`max_connections` ≥ 所有应用连接池上限之和 + 约 20 个运维预留，且不超过内存可支撑量；冲突时**优先砍连接池**。
- 让僵尸会话自动下线：`session_timeout`（整体空闲上限）、`idle_in_transaction_session_timeout`（事务中空闲超时回滚并断开）。

> 上述「每连接 2~5MB」「4C8G 建议 300~500」等是社区经验值，**本文不作为官方指标固化**；实际请按版本手册与厂商建议核算。

### 2.2 第二层：官方列出的三类连接报错

openGauss《常见问题处理》/ GaussDB 工具文档明确：

| 报错 | 官方解释 | 正确动作 |
| :--- | :--- | :--- |
| `gsql: wait <host>:<port> timeout expired` | gsql 发起连接有 **5 分钟超时机制**；超时内数据库未能完成校验与身份认证则退出。一般是 `-h` / `-p` 指定的主机或端口有误导致通信故障，极少数是网络故障 | 先核对 `-h` / `-p`，再查网络，不要当成「数据库慢」 |
| `could not receive data from server: Connection reset by peer` + 日志 `FATAL: cipher file "/.../server.key.cipher" has group or world access` | 数据目录或关键文件**权限被误改** | 参照正常实例的权限改回，**不要 chmod 放开** |
| `FATAL: GSS authentication method is not allowed because XXXX user password is not disabled` | `pg_hba.conf` 里给该客户端 IP 配了 `gss` 认证，而该算法**不支持用作客户端身份认证** | 改到 `sha256`；**不要修改 `pg_hba.conf` 中数据库主机的相关设置**，否则可能导致数据库功能故障 |

工具文档还明确建议：**业务应用应部署在数据库之外，而非数据库内部**。

### 2.3 第三层：连接「慢/假死」的四个隐藏原因

GaussDB《工具参考》里列得很具体：

1. **`log_hostname` 开启 + DNS 配置错误**：内核会反查客户端主机名，DNS 不可达时建连过程变慢。用 `show log_hostname` 检查。
2. **初始化语句慢**：可用 `strace` 观察 gsql 连接过程；若长时间停在 `SELECT VERSION()` 一类初始化查询，用 `explain performance` 定位。
3. **CN 数据盘满或故障**：认证受影响、连接过程挂起，**表现为假死**，清理 CN 数据盘空间可解决。
4. **TCP 建连慢**：`connect` 长时间不返回，检查网络稳定性与吞吐量。

另有基础报错 `could not connect to server: No route to host`（`-h`/`-p` 不可达）与 `Invalid username/password, login denied`，属于第一层排查项。

---

## 3. 🧭 分诊表：看到报错先归层

| 现象 | 层级 | 第一动作 |
| :--- | :--- | :--- |
| 单 CN 连接数高、其他低 | 架构/容量 | 查负载均衡与连接池配置 |
| `too many clients` / 连接被拒 | 容量 | 汇总所有实例连接池上限 |
| 5 分钟后 `wait ... timeout expired` | 接入 | 核对 `-h`/`-p` 与网络 |
| `cipher file ... has group or world access` | 权限 | 恢复文件权限 |
| `GSS authentication method is not allowed` | 认证配置 | 客户端段改 `sha256` |
| 连接「卡住但不报错」 | 性能假死 | `log_hostname` / DNS / CN 磁盘 / strace |

---

## 4. 🔎 取证清单

```text
[ 连接分布 ]
  [ ] 各 CN 当前连接数、max_connections、session_timeout 配置
  [ ] 应用连接池上限 × 实例数；负载均衡策略与 VIP/LVS 分发是否均匀
[ 报错原文 ]
  [ ] gsql 完整报错文本（含 -h/-p 参数）、发生时点、客户端来源
  [ ] CN/DN 日志中同一时点的 FATAL / 认证片段
[ 配置 ]
  [ ] show log_hostname；DNS 服务器可达性
  [ ] pg_hba.conf 最近变更（只记录，不急于回改）
  [ ] server.key.cipher 等关键文件权限（与正常实例比对）
[ 资源 ]
  [ ] gs_om -t status；CN 数据盘使用率；网络丢包/吞吐
  [ ] gs_guc 参数变更记录（max_connections 是否 POSTMASTER 生效）
```

> 各 CN 连接数查询所用的系统视图/函数、gs_guc 子命令、gsql 端口默认值在不同版本差异较大，**以随版本官方手册为准**；本文不固化视图名与端口。

---

## 5. 🛠️ 处置 SOP

| 步骤 | 动作 | 风险 |
| :--- | :--- | :--- |
| ① 留证 | 导出第 4 节清单与完整报错 | 无 |
| ② 分层 | 用第 3 节把问题归到「容量 / 接入 / 认证 / 假死」 | 判错会重置口令等无用功 |
| ③ 容量止血 | 摘除错配应用实例、回收空闲会话；必要时评估 `session_timeout` | 先不要盲目调大 `max_connections` |
| ④ 容量治本 | 修连接池上限汇总、修负载均衡分发、给运维预留余量 | 需要应用与网络侧配合 |
| ⑤ 接入类 | 核对 `-h`/`-p`、网络可达性；5 分钟超时先查地址而非口令 | 低风险 |
| ⑥ 权限类 | 按正常实例权限恢复 `server.key.cipher` 等文件 | **禁止放开 group/world 权限** |
| ⑦ 认证类 | 仅把**客户端 IP 段**的 `gss` 改为 `sha256`；不动主机相关设置 | 改错段会导致功能故障 |
| ⑧ 假死类 | 检查 `log_hostname` + DNS、初始化语句、CN 数据盘空间、TCP 建连 | CN 盘满需先清理 |
| ⑨ 参数固化 | 若需调整 `max_connections`，按 POSTMASTER 级走 `gs_guc set` + 重启窗口 | 重启需变更审批 |
| ⑩ 验证 | 各 CN 连接数均衡、gsql 直连成功、业务错误率归零 | — |

### 不要做的事

- **不要把 `GSS authentication method is not allowed` 当成密码错去重置口令**：官方解释是认证方式不匹配。
- **不要修改 `pg_hba.conf` 中数据库主机的相关设置**：官方明确可能导致数据库功能故障。
- **不要用 `chmod 777` 解决 `server.key.cipher` 权限报错**：报错是「group or world access」过宽，应参照正常实例收紧。
- **不要用 `gs_guc reload` 调 `max_connections` 后以为生效**：它是 POSTMASTER 级参数。
- **不要无限调大 `max_connections`**：会话内存会挤占查询资源，严重时 OOM 或实例启动失败。
- **不要忽略 CN 数据盘满**：它表现为「连接假死」，日志里未必有明确报错。
- **不要把业务应用部署在数据库主机内部**：官方明确不建议。

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 连接数 | 可主动打满单 CN 复现倾斜与报错 | 各 CN 连接数纳入监控，设置不均衡告警 |
| `-h`/`-p` 错误 | 可随意试，练 5 分钟超时机制 | 连接串集中管理，避免手敲 |
| `pg_hba.conf` | 可练习只改客户端段 | 变更需审批 + 备份 + 回滚，禁止动主机段 |
| `max_connections` | 可重启验证 POSTMASTER 生效 | 变更窗口 + 内存账 + 全量连接池汇总 |
| DNS / log_hostname | 可注入错误 DNS 复现建连慢 | `log_hostname` 与 DNS 纳入基线巡检 |
| 运维预留 | 不必 | 固定预留监控探针、备份、DBA 工具连接 |

---

## 7. 📋 可填处置模板

```text
【事件】gsql 连接异常 / 单 CN 连接数打满
时间：<YYYY-MM-DD HH:MM>  影响：<业务线 / 错误率>
证据：
  完整报错文本 = <>；gsql -h/-p = <>
  各 CN 连接数 = <> / max_connections = <>
  应用连接池上限 × 实例数 = <>；分发是否均匀 = <>
  show log_hostname = <>；DNS 可达 = <>；CN 数据盘使用率 = <>
  server.key.cipher 权限 = <>（与正常实例比对 = <>）
分层结论：[ ] 容量   [ ] 接入   [ ] 权限   [ ] 认证   [ ] 假死
处置：
  [ ] 摘除错配实例 <>；连接池上限改为 <>
  [ ] 核对 -h/-p；网络检查 <>
  [ ] 恢复文件权限 <>；pg_hba.conf 客户端段 gss -> sha256（审批 = <>）
  [ ] log_hostname = <>；DNS = <>；CN 盘清理 = <>
  [ ] max_connections 调整：<值>，gs_guc set + 重启窗口 <>
验证：
  [ ] 各 CN 连接数极差 = <>；gsql 直连成功
  [ ] 业务连接错误率归零；无 5 分钟超时
复盘：
  根因 = <>；告警缺口（单 CN 不均衡 / 磁盘 / 认证变更）= <>
```

---

## 8. ⚠️ 常见坑

1. **把 GSS 认证报错当密码错误**——重置口令无用，还引入变更风险。
2. **改 `pg_hba.conf` 时动了主机相关设置**——官方警告可能导致数据库功能故障。
3. **`server.key.cipher` 权限放宽**——报错原因正是 group/world 可读，应收紧。
4. **5 分钟超时先怀疑数据库慢**——官方说多数是 `-h`/`-p` 有误。
5. **`gs_guc reload` 调 POSTMASTER 参数**——不生效，必须 set + 重启。
6. **只看总连接数不看 CN 分布**——多 CN 架构下「总量不高但单 CN 已满」很常见。
7. **忽略 `log_hostname` + 错误 DNS**——建连变慢却找不到原因。
8. **忽略 CN 数据盘满导致的认证假死**——清理磁盘空间即可，不需要改认证配置。
9. **照抄社区的 `max_connections` 建议区间**——那是经验值，需按实际内存与版本核算。
10. **业务应用跑在数据库主机内部**——官方明确不建议。

---

## 9. 📚 依据与版本边界

| 结论 | 出处 | 边界 |
| :--- | :--- | :--- |
| gsql 5 分钟连接超时，多为 `-h`/`-p` 错误 | openGauss《常见问题处理》/ GaussDB 工具文档 | 机制描述，以随版本手册为准 |
| `server.key.cipher` group/world access 报错与权限恢复 | 同上 | 文件路径随部署形态不同 |
| GSS 不支持客户端身份认证，应改 sha256；勿改主机段 | 同上 | **官方明确禁令** |
| 不要修改 `pg_hba.conf` 中数据库主机相关设置 | 同上 | 同上 |
| 建议业务应用部署在数据库之外 | 同上 | 架构建议 |
| `log_hostname` + 错误 DNS、初始化语句慢、CN 盘满假死、TCP 建连慢 | GaussDB 分布式《工具参考》 | `strace` / `explain performance` 为排查手段 |
| `max_connections` POSTMASTER 级、`session_timeout`、连接池汇总口径 | 公开社区文章 | **经验值非官方硬指标**，需按手册核算 |
| `gs_clean_timeout` 等其他锁参数 | GaussDB《锁管理》 | 属第 2 篇内容，勿混淆 |

> GaussDB 分布式、GaussDB(DWS) 与 openGauss 在 gsql 默认端口、系统视图名、`gs_guc` 子命令、`pg_hba.conf` 路径上存在差异；本文**未固化任何未经官方确认的端口、视图名与参数值**，也未提供可直接复制的写操作命令。执行前请以当前集群版本官方手册与厂商支持意见为准。文中主机、端口、账号均为占位符，口令从密钥管理系统注入。
