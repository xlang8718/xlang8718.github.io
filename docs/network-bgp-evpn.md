# BGP EVPN：VXLAN 的 Overlay 控制平面

> 本文是「网络 → 数据中心 Overlay」方向的单技术专题，聚焦 BGP EVPN 的地址族定位、路由类型、典型设备配置与常见故障点。
>
> 配套阅读：[路由技术总览](/network-routing) · [BGP](/network-bgp) · [VXLAN 数据中心 Overlay](/network-vxlan) · [交换技术总览](/network-switching)
>
> 命令基于华为 **CloudEngine CE12800 / CE6860**（DC 核心 / Leaf，V600 / V800 版本族），以对应设备版本《配置指南 - VXLAN》为准。

## 🛰️ 一、BGP EVPN 的定位

BGP EVPN（Ethernet VPN，RFC 7432）是 **MP-BGP 新增的 L2VPN 地址族**（`l2vpn-family evpn`），把 BGP 的能力从「传 IPv4 网段」扩展到「传 MAC 地址、IP 主机路由、网段路由」。它是 [VXLAN](/network-vxlan) 的**控制平面**：VTEP 之间通过 EVPN 路由自动发现彼此、同步 MAC/IP、构建头端复制列表，取代手工静态配置与泛洪学习。

核心概念：

| 概念 | 说明 |
| :--- | :--- |
| **RD** (Route Distinguisher) | 区分不同 VRF/EVPN 实例中可能重叠的路由，如 `10:11` |
| **RT** (VPN Target) | 控制路由的导入/导出（vpn-target），决定哪些 VTEP 接收该路由 |
| **EVPN 实例** | 在 BD 下 `evpn` 视图配置 RD/RT，管理 EVPN 路由收发 |
| **路由类型** | Type2（MAC/IP 通告）、Type3（组播/头端复制）、Type5（IP 前缀路由）最常用 |

常见 EVPN 路由类型：

| 类型 | 名称 | 作用 |
| :--- | :--- | :--- |
| Type 1 | Ethernet A-D Route | 多归属、水平分割、快速收敛 |
| **Type 2** | MAC/IP Advertisement | 通告主机 MAC、MAC+IP，实现 ARP 抑制与主机路由 |
| **Type 3** | Inclusive Multicast | 建立 VTEP 头端复制列表，承载 BUM 流量 |
| Type 4 | Ethernet Segment | ES/DF 选举，多活场景 |
| **Type 5** | IP Prefix Route | 通告网段路由，支撑分布式网关三层转发与 DCI |

## ⚙️ 二、典型设备配置骨架（华为 CE12800 / CE6860）

> 以 **CloudEngine CE12800 / CE6860** 为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

```bash
# 0) 全局使能 EVPN 作为 VXLAN 控制平面
[HUAWEI] evpn-overlay enable

# 1) BGP EVPN 对等体（可与 RR 建邻居，Leaf 只连 RR）
[HUAWEI] bgp 65001
[HUAWEI-bgp] peer 10.0.0.2 as-number 65001
[HUAWEI-bgp] peer 10.0.0.2 connect-interface LoopBack 0
[HUAWEI-bgp] l2vpn-family evpn
[HUAWEI-bgp-af-evpn] peer 10.0.0.2 enable
[HUAWEI-bgp-af-evpn] quit
[HUAWEI-bgp] quit
# RR 上：peer 10.0.0.3 reflect-client（一般选 Spine 作 RR，Leaf 作客户端）

# 2) BD 下配置 EVPN 实例（RD/RT）
[HUAWEI] bridge-domain 10
[HUAWEI-bd10] vxlan vni 5010
[HUAWEI-bd10] evpn
[HUAWEI-bd10-evpn] route-distinguisher 10:11
[HUAWEI-bd10-evpn] vpn-target 100:5010 both
[HUAWEI-bd10-evpn] quit
[HUAWEI-bd10] quit

# 3) NVE 头端复制列表由 BGP EVPN 自动生成
[HUAWEI] interface Nve 1
[HUAWEI-Nve1] source 10.0.0.1
[HUAWEI-Nve1] vni 5010 head-end peer-list protocol bgp
[HUAWEI-Nve1] quit

# 4) 三层网关（集中式：仅网关设备配 VBDIF）
[HUAWEI] interface Vbdif 10
[HUAWEI-Vbdif10] ip address 192.168.10.1 24
[HUAWEI-Vbdif10] quit
```

> ⚠️ **官方配置前提**（华为《配置 VXLAN 隧道》）：配置 VXLAN 隧道前必须先完成 **IP 路由，使各节点三层互通**；使能 EVPN 作控制平面后才能进行后续 EVPN 配置；分布式网关推荐部署 **RR** 减少全互联对等体数量。M-LAG 方式接入三层网关时需配置 **Bypass VXLAN 隧道**并发布 ARP 路由。

## ✅ 三、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display bgp evpn peer` | EVPN 对等体状态（Established） |
| `display bgp evpn all routing-table` | 查看 EVPN 路由（Type2/3/5） |
| `display evpn vpn-instance` | EVPN 实例 RD/RT |
| `display vxlan tunnel` / `display vxlan vni` | 隧道与 VNI 是否 Up |
| `display bridge-domain binding-info` | BD 与 VNI 绑定 |
| `display interface Nve 1` | NVE 源地址状态 |

## ⚠️ 四、常见坑

- **忘记 `evpn-overlay enable`**：CE 系列不使能全局开关，后续 EVPN 命令无法生效/不存在。
- **RD/RT 不匹配**：RT 决定路由能否被对端导入，`vpn-target` 收发方向（both/export/import）配错会导致 VNI 起不来或路由不互通。
- **LoopBack 不可达**：RR/对等体用 LoopBack 建邻居，Underlay IGP 未发布 32 位地址则 EVPN 邻居起不来。
- **Type2/Type5 未生成**：分布式网关需发布主机路由/IRB 路由，检查是否使能 ARP 广播抑制、`arp distribute-gateway` 类配置。
- **与静态 VXLAN 混用**：同一 VNI 头端复制列表不要既手工又 `protocol bgp`，二选一。

## 🔍 五、排障顺序

1. **Underlay**：`ping -a <源 LoopBack> <对端>` 确认三层可达，IGP 已发布 32 位 Loopback。
2. **对等体**：`display bgp evpn peer` 应 Established；否则查 AS 号、connect-interface、TCP 179 可达性。
3. **实例与 RT**：`display evpn vpn-instance` 核对 RD/RT 与收发方向。
4. **路由**：`display bgp evpn all routing-table` 看 Type2/3/5 是否生成与接收。
5. **隧道**：`display vxlan tunnel` / `display vxlan vni` 确认 Up，MTU 是否足够。

## 🏭 六、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 控制平面 | 静态 VXLAN 验证数据面 | BGP EVPN + RR + 分布式网关 |
| 对等体 | Leaf 全互联 | Spine 作 RR，Leaf 只连 RR，减少全互联 |
| RT 规划 | 单一 both 即可 | 按租户/业务规划 export/import 策略，避免串租户 |
| 高可靠 | 单链路 | M-LAG 多归属（Type1/Type4）+ BFD + 快速收敛 |
| 变更 | 直接改 | 先核对 RT 与路由表，分批上线 VNI，观察 Type2/5 收敛 |

## 📚 参考来源

- 华为技术支持《配置指南 - VXLAN》：[配置 BGP EVPN 方式建立的 VXLAN（集中式网关）](https://info.support.huawei.com/enterprise/zh/doc/EDOC1100334241/b4590a84)、[CloudEngine S16700 VXLAN 指南](https://support.huawei.cn/enterprise/zh/doc/EDOC1100559420/b4590a84)
- RFC 7432：BGP MPLS-Based Ethernet VPN
- RFC 8365：A Network Virtualization Overlay Solution Using EVPN

## 📝 整理说明

1. 明确 BGP EVPN 是 MP-BGP 的 L2VPN 地址族（控制面），与 VXLAN（数据面）配套，不是独立的数据封装协议。
2. 依据华为官方 VXLAN 指南核对 `evpn-overlay enable`、`l2vpn-family evpn`、RD/RT、Type2/3/5 路由类型、RR 与 Bypass VXLAN 隧道等要点。
3. 补充 Type1/Type4 多归属场景与 RT 收发方向规划，避免多租户串路由。
4. 隐私处理：IP、RD/RT、AS 号均为示意值，不含真实环境信息。
