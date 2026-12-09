# VXLAN：跨越三层网络构建大二层 Overlay

> 本文是「网络 → 数据中心 Overlay」方向的单技术专题，聚焦 VXLAN 的封装原理、控制平面选择、典型设备配置骨架与生产注意事项。
>
> 配套阅读：[交换技术总览](/network-switching) · [BGP EVPN 控制平面](/network-bgp-evpn) · [VLAN 虚拟局域网](/network-vlan) · [路由技术总览](/network-routing)
>
> 命令基于华为 **CloudEngine CE12800 / CE6860**（DC 核心 / Leaf，V600 / V800 版本族），不同型号命令字略有差异，以对应设备版本《配置指南 - VXLAN》为准。

## 🌐 一、为什么需要 VXLAN

传统 VLAN + 二层网络在云数据中心遇到三个硬瓶颈：

- VLAN 只有 **4094** 个，多租户场景不够用；
- 二层网络无法跨三层做虚拟机迁移；
- STP 阻塞链路导致带宽浪费。

VXLAN（Virtual eXtensible LAN，RFC 7348）用 **MAC-in-UDP** 把原始二层帧封装进 UDP 报文，借现有三层 IP 网络（Underlay）传输，从而构建「大二层」Overlay。

## 🧩 二、核心概念

| 概念 | 全称 | 作用 |
| :--- | :--- | :--- |
| **VTEP / NVE** | VXLAN Tunnel End Point / Network Virtualization Edge | 封装/解封装的隧道端点，配置 `interface Nve` |
| **VNI** | VXLAN Network Identifier | 24 bit 段标识，约 1600 万，对应一个二层域 |
| **BD** | Bridge Domain | 本地二层广播域，与 VNI 一一绑定 |
| **VBDIF** | VBD Interface | BD 的三层网关接口（类似 VLANIF） |
| **VAP** | Virtual Access Point | 业务接入点，把 VLAN / 二层子接口映射进 BD |
| **BUM** | Broadcast / Unknown-unicast / Multicast | 需头端复制或组播发送的泛洪流量 |

- 封装开销约 50 字节（外层以太 + IP + UDP + VXLAN 头），**UDP 目的端口 4789**，因此 Underlay 需相应调整 MTU（建议 ≥ 1600 或开启巨帧）。
- VNI 24 bit 彻底解决 VLAN 数量瓶颈；不同租户的相同 MAC/IP 可凭 VNI 隔离。

## 🎛️ 三、两种控制平面

| 方式 | 隧道建立 | 优点 | 缺点 | 适用 |
| :--- | :--- | :--- | :--- | :--- |
| **静态 VXLAN** | 手工配置头端复制列表 | 简单、无协议依赖 | 扩容需逐台改配置 | 小规模 / PoC |
| **BGP EVPN VXLAN（主流）** | EVPN 路由自动发现 VTEP、同步 MAC/IP | 自动建隧道、支持 ARP 抑制、分布式网关 | 需部署 BGP / RR | 生产数据中心 |

> 🔗 BGP EVPN 作为控制平面的协议细节见 [BGP EVPN 专题](/network-bgp-evpn)，两者是同一套 Overlay 方案的数据面与控制面，建议对照阅读。

## ⚙️ 四、典型设备配置骨架（华为 CE12800 / CE6860，BGP EVPN 方式）

> 以 **CloudEngine CE12800**（Spine / 核心）与 **CE6860**（Leaf）为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

```bash
# 0) 全局使能 EVPN 作为 VXLAN 控制平面（CE 系列必须）
[HUAWEI] evpn-overlay enable

# 1) Underlay：Loopback 地址作为 VTEP 源，IGP（OSPF/IS-IS）保证三层可达
[HUAWEI] interface LoopBack 0
[HUAWEI-LoopBack0] ip address 10.0.0.1 32
[HUAWEI-LoopBack0] quit
[HUAWEI] ospf 1 router-id 10.0.0.1
[HUAWEI-ospf-1] area 0
[HUAWEI-ospf-1-area-0.0.0.0] network 10.0.0.1 0.0.0.0
[HUAWEI-ospf-1-area-0.0.0.0] quit

# 2) 业务接入点：BD 绑定 VNI，并配置 EVPN 实例的 RD/RT
[HUAWEI] bridge-domain 10
[HUAWEI-bd10] vxlan vni 5010
[HUAWEI-bd10] evpn
[HUAWEI-bd10-evpn] route-distinguisher 10:11
[HUAWEI-bd10-evpn] vpn-target 100:5010 both
[HUAWEI-bd10-evpn] quit
[HUAWEI-bd10] quit

# 3) BGP EVPN 对等体（可与 RR 建邻居，简化全互联）
[HUAWEI] bgp 65001
[HUAWEI-bgp] peer 10.0.0.2 as-number 65001
[HUAWEI-bgp] peer 10.0.0.2 connect-interface LoopBack0
[HUAWEI-bgp] l2vpn-family evpn
[HUAWEI-bgp-af-evpn] peer 10.0.0.2 enable
[HUAWEI-bgp-af-evpn] quit
[HUAWEI-bgp] quit

# 4) NVE 隧道：由 BGP 自动构建头端复制列表
[HUAWEI] interface Nve 1
[HUAWEI-Nve1] source 10.0.0.1
[HUAWEI-Nve1] vni 5010 head-end peer-list protocol bgp
[HUAWEI-Nve1] quit

# 5) 二层接入：把用户侧 VLAN 映射进 BD（视版本为二层子接口）
[HUAWEI] interface GE1/0/1.1 mode l2
[HUAWEI-GE1/0/1.1] encapsulation dot1q vid 10
[HUAWEI-GE1/0/1.1] bridge-domain 10
[HUAWEI-GE1/0/1.1] quit
```

三层网关两种部署方式：

| 方式 | 网关位置 | 配置 | 特点 |
| :--- | :--- | :--- | :--- |
| **集中式网关** | 单台/一组 Spine 上配 `interface Vbdif` | `[HUAWEI] interface Vbdif 10` + `ip address` | 简单，但跨子网流量绕行、网关成瓶颈 |
| **分布式网关（推荐）** | 每台 Leaf 配 Vbdif，同网关 IP + 同 MAC | Leaf 均配 Vbdif + `arp distribute-gateway enable` 类命令 | 东西向流量本地转发，最优路径 |

## ✅ 五、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display vxlan tunnel` | 查看 VXLAN 隧道是否 Up |
| `display vxlan vni` | 查看 VNI 状态 |
| `display bridge-domain [ binding-info ]` | 查看 BD 与 VNI 绑定 |
| `display interface Nve 1` | 查看 NVE 源地址与状态 |
| `display evpn vpn-instance` | 查看 EVPN 实例 RD/RT |
| `display bgp evpn peer` | 查看 EVPN 对等体状态（Established） |

## ⚠️ 六、常见坑

- **MTU 与 Underlay 是两大隐形坑**：VXLAN 封装后报文变大，Underlay 沿途若 MTU 不足会分片或丢弃，表现为「小包通、大包不通」；VTEP 源 Loopback 必须 IGP 可达，否则隧道永远 Down。
- **忘记 `evpn-overlay enable`**：CE 系列不使能全局开关，后续 EVPN 命令无法生效。
- **RD/RT 不匹配**：RT 决定路由能否被对端导入，`vpn-target` 收发方向（both/export/import）配错会导致 VNI 起不来或路由不互通。
- **静态与 BGP 头端复制混用**：同一 VNI 的头端复制列表不要既手工又 `protocol bgp`，二选一。
- **M-LAG 接入三层网关**：需配置 **Bypass VXLAN 隧道**并发布 ARP 路由（华为官方明确要求）。

## 🏭 七、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 控制平面 | 静态 VXLAN / 集中式网关快速验证 | **BGP EVPN + 分布式网关 + RR** |
| Underlay | 单区域 OSPF | OSPF / IS-IS，Loopback 32 位可达，MTU 统一放大 |
| 网关 | 集中式便于排障 | 分布式 VBDIF + ARP 抑制 |
| 高可靠 | 单链路 | M-LAG 接入 + Bypass VXLAN 隧道 |
| 变更 | 直接改 | 先验证 VTEP 可达性与 MTU，再分批上线 VNI |

## 📚 参考来源

- 华为技术支持 · CloudEngine S16700 / 16800《配置指南 - VXLAN》：[配置 VXLAN 隧道](https://support.huawei.cn/enterprise/zh/doc/EDOC1100458692/33eb84b7)、[配置 BGP EVPN 方式建立的 VXLAN（集中式网关）](https://info.support.huawei.com/enterprise/zh/doc/EDOC1100334241/b4590a84)
- 华为信息百科：[M-LAG](https://info.support.huawei.com/info-finder/encyclopedia/zh/M-LAG.html)
- RFC 7348：Virtual eXtensible Local Area Network (VXLAN)

## 📝 整理说明

1. 区分数据面（VXLAN 封装）与控制面（BGP EVPN），明确两者配套关系。
2. 明确 VNI 为 24 bit（约 1600 万），与 12 bit VLAN ID 不可混称。
3. 标注版本差异：`evpn-overlay enable` 为 CE 系列全局开关，`head-end peer-list protocol bgp` 依版本可能写作其他形式，以设备手册为准。
4. 补充工程化细节：50 字节封装开销与 MTU、VTEP Loopback IGP 可达、M-LAG 接入需 Bypass VXLAN 隧道。
5. 隐私处理：文中 IP、RD/RT、AS 号均为示意值，不含真实环境信息。
