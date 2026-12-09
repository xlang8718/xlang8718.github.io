# 交换技术总览：VLAN / Trunk / QinQ / VXLAN

> 本文是「网络 → 交换技术」方向的**总览页**，用一张图谱串起 VLAN / Trunk / QinQ / VXLAN 二层隔离技术的递进关系，并给出各技术专题的入口。
>
> 命令体系按华为 **CloudEngine S5731 / S6730**（园区交换，V600 版本族）整理，参考 [华为官方配置指南](https://support.huawei.com/enterprise/zh/index.html) 核实。🔀
>
> 配套阅读：[路由技术总览](/network-routing) · [数据中心 Overlay 总览](/network-datacenter-overview) · [M-LAG 链路聚合](/M-LAG) · [M-LAG 故障处理手册](/mlag-troubleshooting)

## 🧭 一、二层交换技术图谱

四种技术解决的是不同层次的「隔离与扩展」问题，理解它们的递进关系，比孤立记命令更重要：

| 技术 | 解决什么问题 | 所在层次 | 标识位宽 | 规模上限 | 典型场景 | 专题 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **VLAN** | 一个物理网络切分多个广播域 | 二层本地 | 12 bit VLAN ID | 4094 个 | 园区/办公网部门隔离 | [专题](/network-vlan) |
| **Trunk / Hybrid** | 一条链路承载多个 VLAN | 二层链路 | 802.1Q Tag | — | 交换机互联、跨设备透传 | [专题](/network-trunk-hybrid) |
| **QinQ** | 在 VLAN 外再叠一层标签，扩展 VLAN 空间 | 二层运营商边界 | 内 + 外双层 Tag | 4094 × 4094 | 运营商城域网、多租户透传 | [专题](/network-qinq) |
| **VXLAN** | MAC-in-UDP 隧道，跨越三层网络构建大二层 | Overlay | 24 bit VNI | 约 1600 万 | 数据中心、云、虚机迁移 | [专题](/network-vxlan) |

> 💡 **一条主线**：VLAN 做「本地隔离」→ Trunk 让隔离「跨链路延续」→ QinQ 让隔离「跨运营商网络延续」→ VXLAN 让二层「跨越三层 IP 网络延续」。规模、距离、隔离维度层层放大。

## 🎯 二、技术点速览

### VLAN {#vlan}

802.1Q 在源 MAC 与以太网类型字段间插入 4 字节 Tag，其中 12 bit VID 划分广播域。华为端口分 Access / Trunk / Hybrid / dot1q-tunnel 四类，PVID 决定无标签帧的归属。配置用 `vlan batch`、`port link-type access`、`interface Vlanif`。详见 [VLAN 虚拟局域网](/network-vlan)。

### Trunk / Hybrid {#trunk}

Trunk 用 `port trunk allow-pass vlan` 控制放行列表，两端 PVID 必须一致。Hybrid 是华为特有模式，可逐 VLAN 决定出方向是否带标签，是 IP 电话 + PC、灵活 QinQ 的基础。详见 [Trunk 与 Hybrid 链路](/network-trunk-hybrid)。

### QinQ {#qinq}

在 C-VLAN 外再叠一层 S-VLAN，设备只按外层 Tag 转发。基本 QinQ 基于端口（`dot1q-tunnel`），灵活 QinQ 基于 C-VLAN / 流分类（需先 `qinq vlan-translation enable`）。详见 [QinQ 双层标签](/network-qinq)。

### VXLAN {#vxlan}

MAC-in-UDP（UDP 4789）+ 24 bit VNI，用 Underlay 三层网络承载大二层 Overlay。生产主流为 BGP EVPN 控制平面 + 分布式网关；注意 50 字节封装开销与 MTU。详见 [VXLAN 数据中心 Overlay](/network-vxlan)。

## ⚖️ 三、选型速查

| 场景 | 推荐技术 | 理由 |
| :--- | :--- | :--- |
| 园区部门隔离 | VLAN + Trunk + VLANIF | 简单、厂商通用、故障域清晰 |
| 运营商多租户透传 | QinQ（或灵活 QinQ） | VLAN ID 可重叠，节省公网 VLAN 资源 |
| 数据中心多租户 / 虚机迁移 | VXLAN + BGP EVPN | VNI 约 1600 万，控制平面自动建隧道 |
| 数据中心网关高可靠 | 分布式 VBDIF + M-LAG | 东西向流量本地转发，避免网关瓶颈 |

## 🔬 四、display 验证速查表

| 排查目标 | 命令 |
| :--- | :--- |
| VLAN 与端口归属 | `display vlan` / `display port vlan` |
| Trunk 放行列表 | `display port vlan` / `display current-configuration interface` |
| QinQ 配置 | `display current-configuration interface` / `display vlan <svlan>` |
| MAC 学习 | `display mac-address` |
| VLANIF 网关 | `display ip interface brief` |
| VXLAN 隧道 / VNI | `display vxlan tunnel` / `display vxlan vni` |
| EVPN 实例 / 对等体 | `display evpn vpn-instance` / `display bgp evpn peer` |

## ⚠️ 五、通用排障顺序

按「物理链路 → VLAN → 端口模式 → 放行列表 → 网关 → 隧道」逐层收敛，避免盲目抓包：

1. **物理层**：`display interface brief` 确认端口 UP；光模块/线缆/收发光功率。
2. **VLAN 层**：`display vlan` 确认 VLAN 已创建且 ID 正确。
3. **端口层**：Access 是否 `port default vlan`；Trunk 两端是否都配、`allow-pass` 是否包含目标 VLAN。
4. **网关层**：`display ip interface brief` 看 VLANIF/VBDIF 是否 UP、IP 网段是否匹配。
5. **Overlay 层**：VTEP Loopback 是否 IGP 可达、`display vxlan tunnel` 是否 Up、MTU 是否足够。
6. **逐级 ping**：本机 → 网关 → 对端网关 → 对端主机，定位中断点。

## 📚 参考来源

- 华为技术支持 · S 系列 / CloudEngine《配置指南 - 以太网交换》：[VLAN 配置](https://support.huawei.com/enterprise/zh/doc/EDOC1100278276)
- 华为技术支持 · CloudEngine《配置指南 - VXLAN》：[配置 VXLAN 隧道](https://support.huawei.cn/enterprise/zh/doc/EDOC1100458692/33eb84b7)
- 华为信息百科：[M-LAG](https://info.support.huawei.com/info-finder/encyclopedia/zh/M-LAG.html)、[VLAN](https://info.support.huawei.com/info-finder/encyclopedia/zh/VLAN.html)

## 📝 整理说明

1. 原综述已按技术点拆分为 4 篇独立专题（VLAN / Trunk-Hybrid / QinQ / VXLAN），本页保留为分组总览。
2. 原锚点 `#vlan` / `#trunk` / `#qinq` / `#vxlan` 均保留，兼容既有外链。
3. 修正常见 Cisco 语法误套：`interface range` 应为华为 `port-group group-member`；华为三层交换机无 `ip routing` 命令。
4. 明确 VNI（24 bit）与 VLAN ID（12 bit）不可混称。
5. 隐私处理：文中 IP 均为 RFC 1918 / 文档示例地址，设备名、RD/RT、AS 号均为示意值。
