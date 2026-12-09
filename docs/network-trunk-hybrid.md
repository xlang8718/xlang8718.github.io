# Trunk 与 Hybrid 链路：让 VLAN 跨设备延伸

> 本文是「网络 → 交换技术」方向的单技术专题，聚焦 802.1Q Trunk 与华为特有的 Hybrid 端口模式。
>
> 配套阅读：[交换技术总览](/network-switching) · [VLAN 虚拟局域网](/network-vlan) · [QinQ 双层标签](/network-qinq) · [M-LAG 链路聚合](/M-LAG)
>
> 命令基于华为 **CloudEngine S5731 / S6730**（园区接入交换机，V600 版本族），以对应设备版本《配置指南 - 以太网交换》为准。

## 🔗 一、为什么需要 Trunk

单交换机划分 VLAN 后，若要让「同一 VLAN 跨两台交换机」的终端互通，互联链路必须携带 802.1Q 标签来区分不同 VLAN 的帧——这就是 Trunk。接收端依据 Tag 中的 VID 决定帧属于哪个 VLAN。

两个关键概念：

- **allow-pass VLAN**：Trunk 只转发显式放行的 VLAN，默认通常仅放行 VLAN 1。
- **PVID / Native VLAN**：Trunk 收到无标签帧时打上 PVID；发送 PVID 对应 VLAN 的帧时剥离标签。两端 PVID 必须一致，否则会出现 VLAN 串扰。

## ⚙️ 二、Trunk 配置

```bash
[SW-Access-01] interface GigabitEthernet 0/0/24
[SW-Access-01-GigabitEthernet0/0/24] port link-type trunk
# 只放行业务需要的 VLAN，不要用 allow-pass vlan all
[SW-Access-01-GigabitEthernet0/0/24] port trunk allow-pass vlan 10 20 30
[SW-Access-01-GigabitEthernet0/0/24] port trunk pvid vlan 1
[SW-Access-01-GigabitEthernet0/0/24] quit
```

> ⚠️ **两端都要配、放行列表要对称**：只配一端 Trunk、或两端 `allow-pass` 列表不一致，是「跨交换机同 VLAN ping 不通」的头号原因。排查顺序：`display port vlan` → `display vlan` → 物理链路 → 逐级 ping。

## 🧬 三、Hybrid（华为特有） {#hybrid}

Hybrid 可以**对每个 VLAN 单独决定出方向带不带标签**，既接终端又上联，是 IP 电话 + PC 串接、灵活 QinQ 等场景的基础：

```bash
[HUAWEI] interface GigabitEthernet 0/0/5
[HUAWEI-GigabitEthernet0/0/5] port link-type hybrid
[HUAWEI-GigabitEthernet0/0/5] port hybrid pvid vlan 10
# VLAN 20/30 出端口带标签（对端是交换机/支持 Tag 的设备）
[HUAWEI-GigabitEthernet0/0/5] port hybrid tagged vlan 20 30
# VLAN 10/40 出端口剥标签（对端是终端）
[HUAWEI-GigabitEthernet0/0/5] port hybrid untagged vlan 10 40
[HUAWEI-GigabitEthernet0/0/5] quit
```

| 端口模式 | 出方向标签控制 | 典型场景 |
| :--- | :--- | :--- |
| Access | 固定剥离 | 终端接入 |
| Trunk | 除 PVID 外全部带标签 | 交换机互联 |
| Hybrid | 逐 VLAN 指定 tagged / untagged | IP 电话 + PC、灵活 QinQ |

## 🌉 四、VLAN 间路由

不同 VLAN 之间互通有三层方案：

| 方案 | 做法 | 适用 |
| :--- | :--- | :--- |
| 三层交换机 VLANIF（推荐） | 每个 VLAN 建 `interface Vlanif x` 配网关 IP | 园区核心 / 汇聚 |
| 单臂路由 | 路由器子接口 `interface GE0/0/0.10` + `dot1q termination vid 10` | 小型网络 / 无三层交换机 |
| 三层路由口 | `undo portswitch` 把二层口变三层口配 IP | 交换机与路由器互联 |

> 💡 华为三层交换机**默认即具备 IP 路由转发能力**，无需（也没有）Cisco 的 `ip routing` 命令。跨网段远程管理另配 `ip route-static 0.0.0.0 0 <网关>` 即可。

## ✅ 五、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display port vlan` | 查看端口模式、PVID 与 allow-pass / tagged / untagged 列表 |
| `display vlan` | 查看 VLAN 成员端口 |
| `display current-configuration interface GigabitEthernet 0/0/24` | 核对接口配置 |
| `display mac-address` | 查看 MAC 学习端口与 VLAN |
| `display interface brief` | 物理/协议 UP 状态 |

## ⚠️ 六、常见坑

- **`allow-pass vlan all` 图省事**：会把未知/无关 VLAN 广播扩散到整网，扩大广播域与故障域，生产环境严禁。
- **Native VLAN 两端不一致**：一端剥标签、一端按带标签处理，造成 VLAN 泄漏（VLAN Hopping 风险），建议显式固定 PVID 并禁止业务 VLAN 作为 Native VLAN。
- **中间设备不支持 802.1Q**：老交换机或某些透传设备会剥离/丢弃 Tag，表现为「时通时不通」，需抓包确认 Tag 是否完整。
- **环路**：Trunk 放行多 VLAN 时若存在二层环路会引发广播风暴，务必启用 STP/MSTP 或 [M-LAG](/M-LAG)。
- **Hybrid untagged 方向误配**：把本应带标签的 VLAN 配成 untagged，对端收到无标签帧会按 PVID 归入错误 VLAN。

## 🏭 七、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| Trunk 放行 | 可临时 `allow-pass vlan all` | **严格按业务放行**，禁用 all，固定 Native VLAN |
| PVID | 默认即可 | 显式指定，两端一致，禁用业务 VLAN 作为 Native |
| Hybrid | 用于验证标签控制 | IP 电话 + PC、灵活 QinQ 等场景才启用，逐 VLAN 核对 tagged/untagged |
| 防环 | 可关 STP | 必开 MSTP / ERPS 或 M-LAG |
| 变更 | 直接改 | 变更前备份配置，窗口操作，验证后再 `save` |

## 📚 参考来源

- 华为技术支持 · S 系列 / CloudEngine《配置指南 - 以太网交换》：[VLAN 配置](https://support.huawei.com/enterprise/zh/doc/EDOC1100278276)
- 华为信息百科：[VLAN](https://info.support.huawei.com/info-finder/encyclopedia/zh/VLAN.html)
- IEEE 802.1Q 标准（Trunk / Native VLAN 语义）

## 📝 整理说明

1. 剔除 Cisco 语法：`switchport mode trunk` 等未作为华为命令出现，统一用 `port link-type trunk` / `port trunk allow-pass vlan`。
2. 明确 Hybrid 为华为特有模式，逐 VLAN tagged / untagged 控制是它与 Trunk 的核心差异，也是灵活 QinQ 的基础。
3. 补充工程化风险：两端放行列表对称、Native VLAN 一致性、VLAN Hopping、环路与广播风暴。
4. 隐私处理：文中 IP 均为示意值，设备名为示意值，不含真实环境信息。
