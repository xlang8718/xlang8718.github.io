# M-LAG 故障处理手册

> **本文是「Network / M-LAG」运维系列的第 ⑤ 篇**，聚焦 M-LAG 高频故障的"快速定位 + 标准处置"：配对失败、配置不一致、peer-link 故障与双主、成员口/上行/设备故障、环路与 MAC 漂移。目标是按固定路径把 MTTR 压下来，避免"看着两台设备都活着，业务却在丢包"。
>
> 相关阅读：[M-LAG 链路聚合技术](/M-LAG) · [③ 日常操作速查](/mlag-daily-ops) · [④ 监控告警建设](/mlag-alerting) · [⑦ 巡检工作清单](/mlag-inspection)

---

## 1. 🧭 排障总路径：先现象、再分层、后证据

M-LAG 的故障常常是"叠加态"：链路抖动 → 协议重新协商 → 转发路径变化 → 业务丢包。按四步走，不要上来就改配置：

1. **定现象**：全部业务还是个别？持续还是间歇？是否刚做过变更/升级/链路割接？
2. **切责任面**：服务器侧 bond/LACP → 接入 M-LAG → 上行/Spine → 三层网关。
3. **分层检查**：设备层 → peer-link/DAD → 配对与成员口 → 一致性 → 转发表项。
4. **留证据**：两端 `display` 输出、日志、Trap、告警时间线，再动手处置。

> ⚠️ **处置顺序原则**：先保业务（把流量收敛到健康的一台 / 回退变更），再保现场。**不要在没抓两端状态快照前重启设备或反复 shutdown/undo shutdown**，M-LAG 重新协商期间的状态很难事后复现。

> 📌 命令依据：华为 CloudEngine / S 系列《配置指南-可靠性》与《M-LAG 常见故障处理方法》。VRP CLI 命令随版本差异较大，执行前对照本设备版本官方手册；本文代码块统一用 `text` 标注。

---

## 2. 📋 高频故障速查表

| 现象 | 高概率原因 | 首查动作 |
| :--- | :--- | :--- |
| M-LAG 配对不成功 | 两端配置不一致、DFS Group 参数不匹配、peer-link 不通 | `display dfs-group 1 node 1 m-lag` |
| 成员口 `inactive` / `Invalid` | 配置不一致、Eth-Trunk 成员链路未 UP、LACP 系统 ID 不匹配 | 一致性检查 + `display eth-trunk` |
| 业务偶发丢包、时通时断 | 单成员口故障、链路 flap、MAC 漂移、单向隔离失效 | 两端端口计数 + MAC 表对比 |
| peer-link Down 后业务全断 | 备设备端口 Error-down 且主设备也有问题 / DAD 同时失效 | `display m-lag dual-active detection status` |
| 双主冲突（两台都认为自己主） | peer-link 断 + DAD 链路不可达 | 心跳与 DAD 链路、日志时间线 |
| 升级/重启后流量不恢复 | 维护模式未退出、成员口未恢复 UP（约 2 分钟延迟） | `display dfs-group 1 m-lag brief` |
| 配置一致性检查报差异 | 变更只做了一台、VLAN/STP 参数不对称 | `display dfs-group consistency-check global` |
| peer-link 带宽打满 | 上行链路故障导致流量绕行 peer-link | 端口带宽/利用率 + 上行口状态 |
| 服务器双归 bond 只有一条链路通 | 服务器侧 LACP 配置、M-LAG 系统 ID、成员口配置 | 两端 Eth-Trunk + 服务器 bond 状态 |

---

## 3. 🔌 第一层：配对失败（官方判据）

官方《M-LAG 常见故障处理方法》给出的第一步就是"检查 M-LAG 口配对是否成功"：

```text
# 在两端分别执行，看本端与对端成员口状态
display dfs-group 1 node 1 m-lag
display dfs-group 1 node 2 m-lag

# 总体信息对照
display dfs-group 1 m-lag brief

# 配对链路与 LACP 协商信息
display dfs-group 1 peer-link
display dfs-group 1 lacp system-id m-lag 1

# 协议报文与心跳
display dfs packet statistics
display dfs-group 1 heartbeat
```

判读要点（见 [③ 篇](/mlag-daily-ops) 3.1 的字段表）：

- `Status` 为 `active(*)-active` 且 `Port State Up` → 配对成功。
- 出现 `inactive` / `Invalid` / 单端 `Down` → **先看详细的 M-LAG 口配对信息，确认是不是配置不一致导致的**（官方处置思路）。

常见根因与处置：

| 根因 | 特征 | 处置 |
| :--- | :--- | :--- |
| 两端配置不一致 | 一致性检查报差异 | 按设计补齐缺失侧，见第 4 章 |
| DFS Group / peer-link 参数不匹配 | 配对信息缺失或角色异常 | 两端核对 DFS Group ID、peer-link 绑定、源 IP 等设计值 |
| peer-link 链路 Down | `display dfs-group 1 peer-link` 异常 | 先修链路（光模块/线缆/端口），见第 5 章 |
| LACP 系统 ID / 优先级不一致 | `display dfs-group 1 lacp system-id` 两端不同 | 统一 M-LAG 系统 ID，服务器侧 bond 才能正常跨设备聚合 |
| Eth-Trunk 成员链路未全 UP | `display eth-trunk` 显示 Selected 数不足 | 查物理链路与光模块，恢复成员链路 |

---

## 4. 🧩 第二层：配置不一致

M-LAG 两台设备的配置必须对称。用官方一致性检查命令族定位：

```text
display dfs-group consistency-check global
display dfs-group consistency-check interface m-lag 1
display dfs-group consistency-check interface peer-link 1
display dfs-group consistency-check static-arp
display dfs-group consistency-check static-mac
display dfs-group consistency-check status
display dfs-group 1 m-lag check stp
display m-lag consistency-check whitelist status
```

处置路径：

1. 找出差异项，判断是否属于**预期差异**（如管理 IP、设备名）——预期差异加入白名单并留说明。
2. 非预期差异 → 对照变更单/设计基线，在缺失的一侧补齐配置。
3. 补齐后**再查一次一致性**，并复查成员口配对状态。
4. 若差异涉及 STP/V-STP，用 `display stp v-stp` 确认两端 STP 状态同步。

> ⚠️ 官方资料按影响面把一致性检查结果分类（关键配置不一致可能导致成员口 Error-down 或转发异常）。**具体分类定义与处置以本版本官方配置指南为准**，不要按经验拍脑袋放行。

---

## 5. ⚡ 第三层：peer-link 故障与双主（最危险）

### 5.1 机制回顾（来自 [M-LAG 原理](/M-LAG)）

- 双归设备感知 peer-link Down 后，立即通过 **DAD 链路发起双主检测**。
- 若收到对端 DAD 报文 → 判定为 peer-link 故障；**备设备将除 peer-link 口、堆叠口和管理网口之外的所有物理口 Error-down**，只留主设备转发，避免广播风暴与 MAC 漂移。
- peer-link 恢复后重新协商，除成员口外的端口先恢复 UP，**M-LAG 成员口约 2 分钟后才恢复 UP**。

### 5.2 排查命令

```text
display dfs-group 1 peer-link
display m-lag dual-active detection status
display dfs-group 1 heartbeat
display interface brief | include Error-down
display interface brief
display logbuffer | include M-LAG
display alarm active
```

### 5.3 故障矩阵

| 场景 | 判据 | 处置 |
| :--- | :--- | :--- |
| peer-link 断、DAD 正常 | 备设备端口 Error-down，主设备正常转发 | 业务通常可用（单归）；**优先修 peer-link**，恢复后等成员口自动 UP，不要手工强制拉起 |
| peer-link 断、DAD 也断 | 双主检测无法进行，存在双主冲突风险 | **P1**：立即按预案处置，优先恢复 DAD 心跳（管理口），再修 peer-link；期间严密观察 MAC 漂移与广播风暴 |
| 上行链路故障且恰好是 DAD 链路 | 对 M-LAG 本身无影响；一旦 peer-link 再断则流量可能被丢弃 | 官方建议：DAD 走管理口，或用 **Monitor Link** 关联上行口与成员口，上行故障联动成员口 Down |
| 误判 Error-down | 看到端口被 Error-down 但 peer-link 正常 | 查是否有配置不一致 / 手工残留，恢复根因后由协议恢复，避免手工 `undo shutdown` 造成双主转发 |

> ⚠️ **不要手工把 Error-down 的端口一个个拉起来**。这是协议为防止双主转发刻意做的保护，强行恢复可能造成广播风暴与 MAC 漂移，把"单归可用"变成"全网瘫痪"。

---

## 6. 🖥️ 第四层：成员口 / 上行 / 设备故障

| 故障 | 转发行为（原理） | 运维动作 |
| :--- | :--- | :--- |
| 成员口故障 | 双归变单归，端口隔离机制放开；网络侧流量经 peer-link 交给正常设备转发 | 查物理链路/光模块；恢复后成员口 UP 触发 MAC 表项同步，流量恢复负载分担 |
| 上行链路故障 | 流量经 peer-link 绕行（二层场景）；三层场景需三层逃生链路 | 修上行；检查 peer-link 带宽是否被绕行流量打满 |
| 主设备故障 | 备升主，备侧 Eth-Trunk 仍 UP，流量转发状态不变 | 修主设备；恢复后主设备仍为主，重新协商后恢复双活 |
| 备设备故障 | 主备角色不变，主侧继续转发 | 修备设备；恢复后仍为备 |
| 整机重启 / 升级 | 维护模式下流量由另一台承担 | 确认维护模式已退出、成员口恢复 UP（约 2 分钟）、复查 `active-active` |

```text
display interface brief
display eth-trunk 101
display interface counters errors
display cpu-usage
display memory-usage
display device
display version
```

> 📌 设备上电/重启后，M-LAG 恢复顺序是：**peer-link 先 UP → DFS 重新协商 → 成员口恢复 UP → 流量恢复负载分担**。业务验证要以"两端 `active-active` + 双向流量正常"为准，不要以"设备 ping 得通"为准。

---

## 7. 🔄 第五层：环路与 MAC 漂移

M-LAG 依靠**单向隔离机制**隔绝由 peer-link 发往成员口的组播/广播/未知单播流量，防止环路。出现以下现象要怀疑隔离机制或双主问题：

- 广播风暴、端口流量异常打满；
- MAC 地址在两台设备/端口间频繁漂移；
- 业务大面积丢包但端口全 UP。

排查：

```text
display mac-address flapping                 # MAC 漂移记录（命令名按版本核对）
display interface counters errors
display dfs-group 1 m-lag brief
display m-lag dual-active detection status
display stp v-stp
```

处置：先确认是否存在双主（第 5 章），再核对成员口与 peer-link 配置；必要时按预案将一台设备隔离出转发路径，收敛广播域，随后再修根因。

> ⚠️ 隔离设备是高危动作，会改变业务承载面，必须在变更单与业务确认下执行，且优先选择已有故障嫌疑的一台。

---

## 8. 🧰 标准处置模板（值班直接抄）

### 故障处置记录模板

```text
【时间】发现 / 响应 / 恢复时间（精确到分钟）
【现象】业务表现（全部/部分、持续/间歇）+ 告警内容
【范围】涉及设备、M-LAG ID、成员口、peer-link、上行链路
【时间线】变更/割接/升级/链路抖动 与故障时间点的对应关系
【定位】分层结论（设备/链路/协议/转发/配置一致性 哪一层）
【证据】两端 display 输出、日志片段、Trap、告警时间线
【处置】临时动作（收敛/隔离/回退）+ 根治动作（变更单号）
【遗留】未闭环事项、责任人、是否更新本手册/④篇告警规则
```

### 恢复验证清单

```text
# 1. 两端配对状态
display dfs-group 1 m-lag brief
display dfs-group 1 node 1 m-lag          # 期待 active(*)-active

# 2. peer-link / DAD / 心跳
display dfs-group 1 peer-link
display m-lag dual-active detection status
display dfs-group 1 heartbeat

# 3. 无 Error-down 端口、错误包不再增长
display interface brief
display interface counters errors

# 4. 配置一致性
display dfs-group consistency-check global

# 5. 业务侧：服务器 bond 两条链路均 Selected、双向流量验证通过
```

> ⚠️ **dev 与 prod 差异**：dev 可随意 shutdown/重启验证机制；prod 必须——先抓两端状态快照 → 动作走变更单 → 单台串行 → 避开业务高峰 → 恢复后按上面清单逐项验证 → 24 小时观察 [④ 篇](/mlag-alerting) 告警面板确认无复发。

---

## 9. ✅ 故障闭环检查

- [ ] 现象、根因、处置、验证四要素齐全，按第 8 章模板归档
- [ ] 同类故障是否已有告警覆盖（没有则补到 [④ 篇](/mlag-alerting) 规则清单）
- [ ] 是否需要在 [⑦ 巡检](/mlag-inspection) 增加检查项（尤其配置一致性与 DAD 心跳）
- [ ] 是否需要更新本文速查表（新故障类型补充一行）
- [ ] 临时手段（隔离/手工恢复）已替换为根治动作或已排期
- [ ] 业务方确认双向流量恢复正常（网络侧"端口全 UP"不等于业务正常）
