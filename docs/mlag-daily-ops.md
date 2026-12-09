# M-LAG 日常操作速查

> **本文是「Network / M-LAG」运维系列的第 ③ 篇**，聚焦 M-LAG 跑起来之后每天真正要做的操作：状态查看、配对与心跳确认、配置一致性检查、变更与升级维护模式、配置备份。目标是把日常动作标准化、可审计。
>
> 相关阅读：[M-LAG 链路聚合技术](/M-LAG) · [④ 监控告警建设](/mlag-alerting) · [⑤ 故障处理手册](/mlag-troubleshooting) · [⑦ 巡检工作清单](/mlag-inspection)

---

## 1. 🧭 日常操作对象全景

M-LAG 的日常运维围绕四层对象展开，先记住对象再记命令：

| 层级 | 对象 | 日常动作 |
| :--- | :--- | :--- |
| 系统层 | DFS Group（配对关系）、主备角色 | 状态查看、心跳确认 |
| 链路层 | peer-link、DAD 双主检测链路、成员口 Eth-Trunk | 状态查看、误码检查 |
| 协议层 | V-STP / STP、LACP 系统 ID、MAC/ARP 表项同步 | 一致性检查 |
| 设备层 | 两台成员设备（DeviceA / DeviceB） | 版本、配置、日志、资源 |

> 📌 **命令依据**：本文 CLI 命令取自华为 CloudEngine / S 系列交换机《配置指南-可靠性》「检查配置结果」与「维护 M-LAG」章节（VRP V600R 系列）。**不同版本、不同厂商命令差异较大**（H3C 侧常见 `display link-aggregation verbose`、`display m-lag ...`），执行前务必对照本设备版本的官方配置指南，不要照抄。交换机 CLI 非 Shell 命令，本文统一用 `text` 代码块标注。

---

## 2. 📊 状态查看：一屏巡检命令集

以下为最常用的一组查看命令，两台 M-LAG 成员设备上**都要执行并对比**：

```text
# 1. M-LAG 总体信息（DFS Group 配对、主备、成员口概况）
display dfs-group 1 m-lag brief

# 2. 指定节点成员口详细信息（配对是否成功的核心判据，见第 3 章）
display dfs-group 1 node 1 m-lag

# 3. peer-link 配对链路信息
display dfs-group 1 peer-link

# 4. LACP 系统 ID 与优先级（跨设备聚合协商是否一致）
display dfs-group 1 lacp system-id m-lag 1

# 5. 双主检测（DAD）状态
display m-lag dual-active detection status

# 6. 心跳链路协商的 HB DFS 信息
display dfs-group 1 heartbeat

# 7. V-STP 状态（二层双归破环场景）
display stp v-stp

# 8. DFS 协议报文统计（长期为 0 或异常增长要警惕）
display dfs packet statistics
```

配套的通用设备状态命令（VRP 通用）：

```text
display interface brief                 # 端口 UP/DOWN 概览
display eth-trunk 101                   # 成员口 Eth-Trunk 状态与选中链路
display interface counters errors       # 错误包/丢包计数
display cpu-usage                       # CPU 利用率
display memory-usage                    # 内存利用率
display device                          # 单板/电源/风扇状态
display alarm active                    # 当前活动告警
display logbuffer | include M-LAG       # 日志缓冲中 M-LAG 相关记录
```

> ⚠️ 交换机 CLI 的 `| include` 过滤语法与 Linux `grep` 不同，且不同版本支持度不同；若不支持，直接 `display logbuffer` 后人工检索。

---

## 3. ✅ 关键状态怎么判读

### 3.1 成员口配对（最重要的一条）

官方故障处理文档给出的判据是 `display dfs-group 1 node 1 m-lag`，典型输出字段含义：

| 输出字段 | 含义 | 健康值 |
| :--- | :--- | :--- |
| `Local node` | 标识本地节点（`*`） | 与执行设备一致 |
| `M-Lag ID` | 绑定的 M-LAG ID | 与设计一致 |
| `Interface` | 对应的用户侧 Eth-Trunk | 与设计一致 |
| `Port State` | 端口状态 | `Up` |
| `Status` | 流量可达性与配对状态 | `active(*)-active` |
| `Member Port Role` | 成员接口主备 | `Master(*)-Backup`（两端互补） |

**口诀：`active-active` 且 `Port State Up` 才算配对成功**；出现 `inactive`、`Invalid`、单端 `Up` 另一端 `Down`，转 [⑤ 故障处理手册](/mlag-troubleshooting) 第 4 章。

### 3.2 peer-link 与双主检测

- `display dfs-group 1 peer-link`：peer-link 必须 UP，且两端看到的链路信息一致。
- `display m-lag dual-active detection status`：DAD 心跳必须正常。DAD 链路建议走**独立管理口**（官方资料中明确提到用管理口作为双主检测链路），避免上行链路故障同时打断业务与心跳。
- `display dfs-group 1 heartbeat`：确认 HB DFS 协商信息存在；长期无心跳记录要查 DAD 链路。

> ⚠️ **peer-link 故障是 M-LAG 最危险的状态之一**：按 M-LAG 机制，备设备会把除 peer-link 口、堆叠口和管理网口之外的物理口 Error-down，只留主设备转发；恢复后成员口需约 2 分钟才恢复 UP。日常看到 `Error-down` 端口先查 peer-link，不要盲目手工 `undo shutdown`。

---

## 4. 🔍 配置一致性检查（变更前必做、变更后必查）

两台 M-LAG 设备配置不一致是最隐蔽的故障源。官方提供专门的一致性检查命令族：

```text
# 全局 / 接口 / 静态 ARP / 静态 MAC 四类一致性核对
display dfs-group consistency-check global
display dfs-group consistency-check interface m-lag 1
display dfs-group consistency-check interface peer-link 1
display dfs-group consistency-check static-arp
display dfs-group consistency-check static-mac

# 一致性检查功能本身是否在运行
display dfs-group consistency-check status

# 一致性检查报文收发开关
display dfs-group consistency-check packet configuration

# 白名单（确实允许差异的配置项）
display m-lag consistency-check whitelist status

# STP 配置两端是否一致
display dfs-group 1 m-lag check stp
```

判读与处置：

| 结果 | 含义 | 处置 |
| :--- | :--- | :--- |
| 两端 Type 1/Type 2 关键配置一致 | 正常 | 记录归档 |
| 出现差异项 | 配置漂移 | 按设计补齐缺失侧配置，再复查 |
| 差异确属预期（如管理 IP） | 合理差异 | 加入白名单并留说明，不要一刀切 |

> 📌 **Type 1 与 Type 2 差异的影响面不同**（Type 1 关键配置不一致可能导致 member 口 Error-down 或转发异常），具体分类以本版本官方配置指南为准。

---

## 5. 🔁 配置变更标准流程

M-LAG 变更必须**两端对称、单台串行**，禁止两台同时改：

```text
# 0. 变更前备份（两台都做）
display current-configuration > 配置文件（导出到 SFTP/网管，勿仅存设备 flash）
display dfs-group consistency-check global

# 1. 先改 DeviceA（备设备优先，便于观察），逐项核对
system-view
# ... 具体配置按变更单执行 ...
commit                                  # 支持两阶段提交的版本用 commit 生效

# 2. 检查 DeviceA 状态与配对
display dfs-group 1 m-lag brief
display dfs-group 1 node 1 m-lag

# 3. 确认业务无损后，再改 DeviceB，重复 1~2

# 4. 变更后一致性复查
display dfs-group consistency-check global
display dfs-group consistency-check interface m-lag 1

# 5. 保存配置（两台）
save
```

变更纪律：

1. **一次只改一个对象**（一个成员口 / 一条 VLAN / 一项 STP 参数），改完即验证。
2. 变更窗口避开业务高峰，并提前确认服务器侧 bond/LACP 状态。
3. 保留回滚配置：变更前导出的 `current-configuration` 就是回滚基线。
4. 涉及 STP/V-STP、peer-link、DAD 的变更，变更后再做一次业务双向 ping 与流量验证。

> ⚠️ **不要只改一台就下班**。M-LAG 两台配置不对称在当下可能不报错，但会在下一次链路抖动或重启时暴露成流量黑洞——这是最常见的运维坑。

---

## 6. ⬆️ 升级与维护模式

官方配置指南提供「维护模式下升级」能力，用于单独升级一台 M-LAG 设备而不断业务（M-LAG 相对堆叠的核心优势）：

- **原理**：将要升级的设备置入 M-LAG 维护模式，使其成员口不参与转发，流量全部由另一台承担；升级重启完成后退出维护模式，重新协商恢复双活。
- **操作要点**：
  1. 升级前记录 `display dfs-group 1 m-lag brief` 与两端版本。
  2. 确认**另一台设备**的容量足以承载全部业务流量（含上行带宽、表项容量）。
  3. 进入维护模式 → 观察业务与告警 → 执行升级/重启 → 确认版本与状态 → 退出维护模式 → 复查 `active-active`。
  4. 两台依次进行，第一台稳定后再动第二台。

> ⚠️ 具体维护模式命令（如 `m-lag maintenance` 类配置）随版本差异较大，**必须查本设备版本官方配置指南，不要凭记忆敲**。升级属于高危变更，prod 环境需变更单 + 回滚预案 + 业务侧确认。

---

## 7. 💾 配置备份与回滚

| 对象 | 内容 | 频率 |
| :--- | :--- | :--- |
| 运行配置 | `display current-configuration` 导出 | 每次变更后立即、每周定期 |
| 一致性基线 | `consistency-check` 输出快照 | 每次变更后 |
| 版本与补丁 | `display version`、补丁文件 | 每次升级后 |
| 状态快照 | `display dfs-group 1 m-lag brief` 等 | 变更前 / 变更后 |

```text
display version
display current-configuration
```

> ⚠️ 备份文件存到网管/SFTP 服务器，不要只留在设备 flash；设备硬件故障时本地备份一起丢。备份文件包含网络配置，按敏感配置管理，不要外发。

---

## 8. 📋 日常操作速查表（一页纸）

| 目的 | 命令（VRP 示例，按版本核对） |
| :--- | :--- |
| M-LAG 总体状态 | `display dfs-group 1 m-lag brief` |
| 成员口配对判据 | `display dfs-group 1 node 1 m-lag` |
| peer-link 状态 | `display dfs-group 1 peer-link` |
| 双主检测状态 | `display m-lag dual-active detection status` |
| 心跳信息 | `display dfs-group 1 heartbeat` |
| 配置一致性 | `display dfs-group consistency-check global` |
| STP 一致性 | `display dfs-group 1 m-lag check stp` |
| 活动告警 | `display alarm active` |
| 错误包计数 | `display interface counters errors` |
| 配置保存 | `save` |

---

## 9. ⚙️ dev / prod 差异与闭环

| 维度 | dev / 实验室 | prod 生产 |
| :--- | :--- | :--- |
| 变更 | 可直接改、反复验证 | 变更单 + 窗口 + 回滚预案 + 双人复核 |
| 一致性检查 | 可选 | 变更后必做并归档 |
| 升级 | 可整机直启 | 维护模式 + 单台串行 + 业务确认 |
| 备份 | 本地留存即可 | 异地归档、定期恢复演练 |
| 账号权限 | 可共用 | 只读账号巡检、操作账号审计、认证走 AAA |

> ✅ **闭环标准**：任何人按本文可完成同样的查看与变更；每次变更有前后状态快照；配对、peer-link、DAD、一致性四类检查已接入 [④ 监控告警](/mlag-alerting) 与 [⑦ 巡检](/mlag-inspection)，人工巡检只做兜底。
