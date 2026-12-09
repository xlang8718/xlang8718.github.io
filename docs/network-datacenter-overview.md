# 数据中心 Overlay 总览：Spine-Leaf / VXLAN / BGP EVPN / 分布式网关

> 本文是「网络 → 数据中心 Overlay」方向的**专属总览页**，用一张分层图谱串起现代云数据中心网络的技术栈，并给出各技术专题的入口。
>
> 命令体系按华为 **CloudEngine CE12800 / CE6860（V600 / V800 版本族）**、边界 **NetEngine NE40E** 整理，参考华为官方《配置指南 - VXLAN》《配置指南 - IP 路由》核实；不同型号/版本命令字略有差异，以对应设备版本的官方手册为准。🏗️
>
> 配套阅读：[交换技术总览](/network-switching) · [路由技术总览](/network-routing) · [M-LAG 链路聚合](/M-LAG) · [Kubernetes ⑤ 网络架构](/k8s-troubleshooting)

## 🏗️ 一、为什么数据中心需要一套独立的技术体系 {#why-dc}

传统园区网「接入 → 汇聚 → 核心 + STP」的二层模型，在云数据中心会同时撞上四堵墙：

| 园区网假设 | 数据中心现实 | 后果 |
| :--- | :--- | :--- |
| 流量以南北向（进出机房）为主 | **东西向（服务器之间）占七成以上** | 汇聚/核心成瓶颈，STP 阻塞一半链路浪费带宽 |
| 终端位置基本固定 | 虚机 / 容器要**跨机柜、跨三层网络在线迁移** | 要求二层域能跨越 IP 网络，且 IP/MAC 保持不变 |
| 一个园区几十个网段 | 多租户、每租户多网段，VLAN 4094 不够 | 需要更大位宽的隔离标识 |
| 单租户、边界清晰 | 租户间 MAC/IP 可重叠、需任意点接入 | 需要控制平面同步主机位置而非靠泛洪学习 |

于是现代 DC 网络拆成四层来解：**Spine-Leaf 物理拓扑（无阻塞 ECMP）→ Underlay 三层路由（只负责 VTEP 可达）→ Overlay VXLAN（大二层数据面）→ BGP EVPN（控制面 + 分布式网关）**。这四层各自解决一个问题，也是本组技术点的组织主线。

## 🧭 二、数据中心网络分层图谱 {#layers}

| 层次 | 技术点 | 解决什么 | 关键组件 / 命令字 | 专题 |
| :--- | :--- | :--- | :--- | :--- |
| **物理拓扑** | Spine-Leaf（Clos） | 无阻塞、横向扩展、东西向最优路径 | Spine / Leaf、ECMP、40G/100G 上联 | 本页 |
| **Underlay** | OSPF / IS-IS | 让所有 VTEP 的 LoopBack 三层可达 | 32 位 LoopBack、`area 0`、`isis enable`、BFD | [OSPF](/network-ospf) · [IS-IS](/network-isis) |
| **Overlay 数据面** | VXLAN | MAC-in-UDP 跨三层构建大二层 | VTEP/NVE、VNI(24bit)、BD、VBDIF | [VXLAN](/network-vxlan) |
| **Overlay 控制面** | BGP EVPN | 自动发现 VTEP、同步 MAC/IP、抑制泛洪 | `l2vpn-family evpn`、RD/RT、Type2/3/5、RR | [BGP EVPN](/network-bgp-evpn) |
| **网关** | 分布式 VBDIF | 东西向流量在源 Leaf 本地三层转发 | 同网关 IP+MAC、ARP 抑制、对称 IRB | [VXLAN](/network-vxlan) |
| **接入高可靠** | M-LAG | 服务器双上联、双活网关、无环 | DFS Group、peer-link、Bypass VXLAN 隧道 | [M-LAG](/M-LAG) |
| **跨域互联** | DCI / EVPN 多站点 | 跨数据中心二层/三层延伸 | Type5、EVPN gateway、跨域 RR | [BGP](/network-bgp) · [BGP EVPN](/network-bgp-evpn) |
| **基础承载** | BGP / 路由策略 | AS 间、出口、Underlay 规模化 | AS_Path、RR、`route-policy` | [BGP](/network-bgp) |

> 💡 **一条主线**：Underlay 只管「VTEP 之间 IP 可达」，Overlay 才管「租户的二层域和主机位置」。把这两层混在一起排查，是 DC 网络最常见的排障误区。

## 🔗 三、一次跨 Leaf 单播是怎么走通的 {#packet-walk}

理解分层最好的办法，是跟着一个报文走一遍（同 VNI、不同 Leaf 下的两台虚机通信）：

1. **接入**：源虚机发原始以太帧，Leaf 的二层子接口按 VLAN 映射进 `bridge-domain`，BD 绑定 VNI（例如 5010）。
2. **查表**：Leaf 查 EVPN 学到的 **Type2 MAC/IP 路由**，命中对端 VTEP；若未命中，才按 **Type3 头端复制列表** 泛洪 BUM。
3. **封装**：NVE 接口用本地 LoopBack 作源、对端 LoopBack 作目的，做 MAC-in-UDP 封装（UDP 4789，外层约 50 字节开销）。
4. **Underlay 转发**：报文在 Spine-Leaf 间按 IGP 等价多路径（ECMP）转发，**Spine 不感知 VNI**，只按外层 IP 转发。
5. **解封装**：目的 VTEP 剥掉外层头，按 VNI 找到 BD，从对应 VAP 送出原始帧。
6. **三层转发（跨网段）**：若目的 IP 在其他网段，源 Leaf 的 **分布式 VBDIF** 直接本地路由，再封装进 VXLAN 送对端 —— 流量不绕行集中网关。

这条链上任何一层断了，表现都像「虚机不通」：Underlay 不通 → 隧道 Down；EVPN 邻居没起 → 学不到 MAC；MTU 不足 → 小包通大包不通；RD/RT 不匹配 → 路由被丢弃。**按顺序逐层收敛，比一上来抓包高效得多。**

## ⚖️ 四、关键选型速查 {#selection}

| 决策点 | 选项 A | 选项 B | 生产建议 |
| :--- | :--- | :--- | :--- |
| 控制平面 | 静态 VXLAN（手工头端复制列表） | **BGP EVPN** | 生产必选 B；A 仅用于 PoC / 极小规模 |
| 网关位置 | 集中式网关（Spine 上 VBDIF） | **分布式网关（每 Leaf 一个 VBDIF）** | B 为现代 DC 主流，东西向无绕行 |
| Underlay IGP | OSPF 多区域 | IS-IS（wide、L2） | 超大规模 DC 偏 IS-IS；园区/中小型偏 OSPF |
| BUM 复制 | 组播 Underlay | 头端复制（EVPN Type3） | 头端复制更常见，免去 Underlay 组播依赖 |
| 服务器多归属 | 堆叠 / IRF 类 | **M-LAG / EVPN ESI 多活** | M-LAG 接入 + Bypass VXLAN 隧道（华为官方要求） |
| 跨 DC | 二层裸纤拉伸 | **EVPN Type5 / DCI 网关** | 故障域隔离优先，避免大二层跨域扩散 |
| 路由反射 | Leaf 全互联 IBGP | **Spine 作 RR** | RR 简化全互联，Leaf 只连 RR |

## 🔬 五、核心术语速查 {#glossary}

| 术语 | 全称 / 含义 | 一句话定位 |
| :--- | :--- | :--- |
| **VTEP / NVE** | VXLAN Tunnel End Point / Network Virtualization Edge | 封装解封装的隧道端点，配置在 `interface Nve` |
| **VNI** | VXLAN Network Identifier | 24 bit 二层域标识（约 1600 万），**不等于 12 bit VLAN ID** |
| **BD** | Bridge Domain | 本地二层广播域，与 VNI 一一绑定 |
| **VBDIF** | VBD Interface | BD 的三层网关接口，类比 VLANIF |
| **VAP** | Virtual Access Point | 把 VLAN / 二层子接口映射进 BD 的接入点 |
| **BUM** | Broadcast / Unknown-unicast / Multicast | 需头端复制或组播承载的泛洪流量 |
| **RD / RT** | Route Distinguisher / VPN Target | RD 区分重叠路由，RT 控制路由导入导出 |
| **Type2 / 3 / 5** | MAC-IP / Inclusive Multicast / IP Prefix | 同步主机位置 / 建头端复制列表 / 通告网段 |
| **RR** | Route Reflector | 解决 IBGP 全互联，Spine 常担此角色 |
| **IRB** | Integrated Routing and Bridging | 对称 IRB 支撑分布式网关三层转发 |
| **ARP 抑制** | EVPN Type2 代答 ARP | 减少 BUM 泛洪，依赖控制平面已有 MAC/IP |
| **ECMP** | Equal-Cost Multi-Path | Spine-Leaf 无阻塞转发的基础 |

术语细节见 [VXLAN](/network-vxlan) 与 [BGP EVPN](/network-bgp-evpn) 两篇专题。

## ⚙️ 六、最小可用配置骨架（CE6860 / CE12800） {#config-skeleton}

下面是把四层串起来的**骨架**，用于建立整体印象；完整逐条解释与验证见 [VXLAN 专题](/network-vxlan)。设备型号以 CE6860 / CE12800（V600 / V800 版本族）为例，命令字请以随版本官方手册为准。

```bash
# 1) 全局使能 EVPN 作为 VXLAN 控制平面（CE 系列必须）
[HUAWEI] evpn-overlay enable

# 2) Underlay：LoopBack 作 VTEP 源，IGP 保证三层可达
[HUAWEI] interface LoopBack 0
[HUAWEI-LoopBack0] ip address 10.0.0.1 32
[HUAWEI-LoopBack0] quit
[HUAWEI] ospf 1 router-id 10.0.0.1
[HUAWEI-ospf-1] area 0
[HUAWEI-ospf-1-area-0.0.0.0] network 10.0.0.1 0.0.0.0
[HUAWEI-ospf-1-area-0.0.0.0] quit

# 3) 业务接入：BD 绑定 VNI，EVPN 实例配 RD/RT
[HUAWEI] bridge-domain 10
[HUAWEI-bd10] vxlan vni 5010
[HUAWEI-bd10] evpn
[HUAWEI-bd10-evpn] route-distinguisher 10:11
[HUAWEI-bd10-evpn] vpn-target 100:5010 both
[HUAWEI-bd10-evpn] quit
[HUAWEI-bd10] quit

# 4) BGP EVPN 对等体（Leaf 只与 Spine/RR 建邻居）
[HUAWEI] bgp 65001
[HUAWEI-bgp] peer 10.0.0.2 as-number 65001
[HUAWEI-bgp] peer 10.0.0.2 connect-interface LoopBack0
[HUAWEI-bgp] l2vpn-family evpn
[HUAWEI-bgp-af-evpn] peer 10.0.0.2 enable
[HUAWEI-bgp-af-evpn] quit
[HUAWEI-bgp] quit

# 5) NVE 隧道：由 BGP 自动构建头端复制列表
[HUAWEI] interface Nve 1
[HUAWEI-Nve1] source 10.0.0.1
[HUAWEI-Nve1] vni 5010 head-end peer-list protocol bgp
[HUAWEI-Nve1] quit

# 6) 分布式网关：每台 Leaf 配同 IP + 同 MAC 的 VBDIF
[HUAWEI] interface Vbdif 10
[HUAWEI-Vbdif10] ip address 192.168.10.1 255.255.255.0
[HUAWEI-Vbdif10] mac-address 0000-5e00-0101
[HUAWEI-Vbdif10] arp distribute-gateway enable
[HUAWEI-Vbdif10] quit
```

> ⚠️ **MTU 是隐形前置条件**：VXLAN 约 50 字节封装开销，Underlay 沿途建议统一放大到 ≥ 1600 或开启巨帧，否则表现为「小包通、大包不通」。

## 🔬 七、验证命令速查 {#verify}

| 排查目标 | 命令 |
| :--- | :--- |
| Underlay 可达性 | `ping -a 10.0.0.1 10.0.0.2` |
| IGP 邻居 | `display ospf peer brief` / `display isis peer` |
| BGP EVPN 对等体 | `display bgp evpn peer`（应为 Established） |
| EVPN 路由 | `display bgp evpn all routing-table` |
| EVPN 实例 RD/RT | `display evpn vpn-instance` |
| VNI / BD 绑定 | `display vxlan vni` / `display bridge-domain binding-info` |
| 隧道状态 | `display vxlan tunnel` / `display interface Nve 1` |
| 分布式网关 | `display arp` / `display vxlan peer-list` |
| 路由表 | `display ip routing-table protocol ospf` |

## ⚠️ 八、通用排障顺序 {#troubleshoot}

按「物理 → Underlay → 控制面 → Overlay → 网关」逐层收敛：

1. **物理/端口**：`display interface brief` 确认上联 UP，光模块与收发光正常。
2. **Underlay**：`ping -a <本端 LoopBack> <对端 LoopBack>` 必须通；IGP 邻居 Full/Up。
3. **MTU**：`ping -s <大包> -a <LoopBack> <对端 LoopBack>` 验证巨帧路径，先排除「小包通大包不通」。
4. **控制面**：`display bgp evpn peer` 为 Established；Spine/RR 是否反射、Leaf 是否只连 RR。
5. **RD/RT**：`vpn-target` 收发方向（both/export/import）两端匹配，否则路由被丢弃；`display evpn vpn-instance` 核对。
6. **VNI / BD**：VNI 是否绑定正确 BD、二层子接口是否映射进 BD（`display bridge-domain binding-info`）。
7. **隧道**：`display vxlan tunnel` 是否 Up；静态与 `protocol bgp` 头端复制不可混用。
8. **网关**：分布式 VBDIF 是否各 Leaf 同 IP+同 MAC、ARP 抑制是否生效；跨网段重点看 Type5 路由。
9. **接入侧**：M-LAG 双活场景检查 **Bypass VXLAN 隧道** 与 peer-link 状态（华为官方明确要求）。

## 🏭 九、dev / prod 建议 {#dev-prod}

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 控制平面 | 静态 VXLAN / 集中式网关快速验证 | **BGP EVPN + RR + 分布式网关** |
| Underlay | 单区域 OSPF | OSPF / IS-IS，32 位 LoopBack 全网可达，MTU 统一放大 |
| 网关 | 集中式便于排障 | 分布式 VBDIF + ARP 抑制 + Type5 |
| 多归属 | 单上联 | M-LAG 双活 + Bypass VXLAN 隧道 |
| BUM | 允许泛洪 | 头端复制 + ARP 抑制，控制泛洪域 |
| 高可靠 | 单链路 / 单 RR | 双 Spine + 双 RR + BFD for IGP/BGP + ECMP |
| 变更 | 直接改 | 先验证 VTEP 可达与 MTU，再分批上线 VNI；变更前后对比 `display vxlan tunnel` |

## 📚 参考来源

- RFC 7348：Virtual eXtensible Local Area Network (VXLAN)
- RFC 7432：BGP MPLS-Based Ethernet VPN（EVPN 基础）
- RFC 8365：A Network Virtualization Overlay Solution Using EVPN
- 华为技术支持 · CloudEngine《配置指南 - VXLAN》：[配置 VXLAN 隧道](https://support.huawei.cn/enterprise/zh/doc/EDOC1100458692/33eb84b7)、[配置 BGP EVPN 方式建立的 VXLAN](https://info.support.huawei.com/enterprise/zh/doc/EDOC1100334241/b4590a84)
- 华为技术支持《配置指南 - IP 路由》：[OSPF / IS-IS / BGP 章节](https://support.huawei.com/enterprise/zh/doc/EDOC1100278276/5f37d774)
- 华为信息百科：[M-LAG](https://info.support.huawei.com/info-finder/encyclopedia/zh/M-LAG.html)、[VXLAN](https://info.support.huawei.com/info-finder/encyclopedia/zh/VXLAN.html)

## 📝 整理说明

1. 本页为「数据中心 Overlay」分组的**专属总览**，围绕 Spine-Leaf / Underlay / VXLAN / BGP EVPN / 分布式网关 / M-LAG / DCI 等数据中心相关技术点组织，不再重复引用交换或路由总览。
2. 交换技术总览（`/network-switching`）只讲 VLAN / Trunk / QinQ 的二层隔离递进；路由技术总览（`/network-routing`）只讲 RIP / IS-IS / OSPF / BGP / BGP EVPN 的协议生态位，三者分工互不重复。
3. 配置示例按华为典型设备型号（CE6860 / CE12800 / NE40E）标注，命令字差异一律以随版本官方手册为准；`evpn-overlay enable`、`head-end peer-list protocol bgp` 等依版本可能形式不同。
4. 明确 VNI（24 bit）与 VLAN ID（12 bit）不可混称，区分数据面（VXLAN）与控制面（BGP EVPN）。
5. 隐私处理：文中 IP、AS 号、RD/RT、VNI、MAC 均为 RFC 1918 / 文档示例值，不含真实环境信息。
