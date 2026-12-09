# 路由技术总览：RIP / IS-IS / OSPF / BGP / BGP EVPN

> 本文是「网络 → 路由技术」方向的**总览页**，用一张图谱串起五个协议的生态位，并给出各技术专题的入口。
>
> 命令体系按华为 **S6730 / CE6860 / NE40E**（园区交换 / 数据中心 / 边界路由，V600 / V800 版本族）整理，参考 [华为官方《配置指南 - IP 路由》](https://support.huawei.com/enterprise/zh/doc/EDOC1100278276/5f37d774) 与《配置指南 - VXLAN》核实。🧭
>
> 配套阅读：[交换技术总览](/network-switching) · [数据中心 Overlay 总览](/network-datacenter-overview) · [K8s ⑤ 网络架构](/k8s-troubleshooting) · [M-LAG 链路聚合](/M-LAG)

## 🧭 一、路由协议图谱

五个协议并非平级竞争关系，而是分别占据「小型网络 → 运营商骨干 → 企业园区 → 自治系统互联 → 数据中心控制面」的不同生态位：

| 协议 | 类型 | IGP / EGP | 度量 | 收敛 | 规模 | 典型场景 | 专题 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **RIP** | 距离矢量 | IGP | 跳数（≤15） | 慢（30s 周期） | 小型 | 教学、遗留小型网络 | [专题](/network-rip) |
| **IS-IS** | 链路状态 | IGP | Cost（窄/宽） | 快 | 极大 | 运营商骨干、DC Underlay | [专题](/network-isis) |
| **OSPF** | 链路状态 | IGP | Cost（带宽反比） | 快 | 中大 | 企业园区、DC Underlay | [专题](/network-ospf) |
| **BGP** | 路径矢量 | EGP（也作 IBGP） | 路径属性 / 策略 | 慢（策略驱动） | 全球 | AS 互联、运营商、云 | [专题](/network-bgp) |
| **BGP EVPN** | MP-BGP 地址族 | Overlay 控制面 | RD/RT + 属性 | 快 | 极大 | VXLAN 控制平面、DCI、多租户 | [专题](/network-bgp-evpn) |

> 💡 **一条主线**：RIP 因跳数限制与慢收敛基本退出生产；IS-IS 与 OSPF 承担「域内可达」（Underlay）；BGP 承担「域间策略与海量路由」；BGP EVPN 则是 BGP 把能力延伸到二层/Overlay 的地址族，用于同步 MAC/IP 而非仅网段。

## 📶 二、技术点速览

### RIP {#rip}

距离矢量协议，UDP 520，跳数 ≤15，30 秒周期更新，靠水平分割/毒性逆转/触发更新/抑制计时器防环。生产环境不建议新建，新规划选 OSPF / IS-IS。详见 [RIP 专题](/network-rip)。

### IS-IS {#isis}

链路状态协议，直接运行在数据链路层，L1/L2 层次化，NET 标识全网唯一。华为必须在**接口下 `isis enable`**，现代网络统一 `cost-style wide`。详见 [IS-IS 专题](/network-isis)。

### OSPF {#ospf}

链路状态协议，Area 0 骨干 + 多区域，Cost = 参考带宽 / 接口带宽。华为支持进程 `network` 与接口 `ospf enable` 两种宣告方式；邻居卡 ExStart/Exchange 多为 MTU 不一致。详见 [OSPF 专题](/network-ospf)。

### BGP {#bgp}

路径矢量 EGP，TCP 179，靠 AS_Path / Local_Pref / MED / Community 选路。IBGP 需全互联或 RR；EBGP 路由传给 IBGP 要 `next-hop-local`。详见 [BGP 专题](/network-bgp)。

### BGP EVPN {#bgp-evpn}

MP-BGP 的 L2VPN 地址族（`l2vpn-family evpn`），是 VXLAN 的控制平面。Type2 同步 MAC/IP，Type3 建头端复制列表，Type5 支撑分布式网关。详见 [BGP EVPN 专题](/network-bgp-evpn)。

## ⚖️ 三、协议选型对比

| 维度 | RIP | IS-IS | OSPF | BGP | BGP EVPN |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 算法 | Bellman-Ford | SPF (Dijkstra) | SPF (Dijkstra) | 路径矢量 + 策略 | MP-BGP |
| 承载 | UDP 520 | 链路层直接封装 | IP 协议号 89 | TCP 179 | TCP 179 (AFI/SAFI) |
| 度量 | 跳数 | Cost (wide) | Cost | 路径属性 | RD/RT + 属性 |
| 收敛 | 慢 | 快 | 快 | 策略驱动 | 快 |
| 规模 | ≤15 跳 | 极大 | 中大（分区域） | 极大 | 极大 |
| 区域/层次 | 无 | L1/L2 | Area 0 + 多区域 | AS / RR / 联盟 | EVPN 实例 |
| 典型定位 | 遗留/教学 | 运营商 / DC Underlay | 企业园区 / DC Underlay | AS 间 / 云 | VXLAN 控制面 |
| 生产建议 | ❌ 不新建 | ✅ 大型 DC | ✅ 园区主流 | ✅ 必备 | ✅ Overlay 主流 |

**组合建议**：数据中心典型分层是 **Underlay（OSPF 或 IS-IS，负责 VTEP Loopback 可达）+ Overlay（BGP EVPN 负责 MAC/IP 同步）+ 网关（分布式 VBDIF）**；园区网用 OSPF 多区域；跨 AS / 出公网用 BGP。

## 🛠️ 四、通用排障顺序

1. **连通性**：`ping -a <源 LoopBack> <对端>` 确认三层可达（BGP/IS-IS 邻居的前提）。
2. **邻居状态**：OSPF `Full`、IS-IS `Up`、BGP/EVPN `Established`。
3. **参数一致性**：区域/Level、Router ID/NET 唯一、认证、MTU、cost-style、定时器、AS 号。
4. **路由存在**：`display ip routing-table protocol <协议>` 看是否生成并下发。
5. **策略层**：`route-policy` / `ip-prefix` / `vpn-target` 是否误过滤；引入是否成环（tag 防环）。
6. **Overlay**：Underlay IGP 是否发布 32 位 LoopBack；`display vxlan tunnel` 是否 Up。

## 🏭 五、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| IGP 选型 | 单区域 OSPF 快速验证 | 大型 DC 用 IS-IS（wide + L2）、园区用 OSPF 多区域 |
| Router ID / NET | 可自动 | 手工指定、全网唯一、纳入 CMDB 台账 |
| BGP | 直连 EBGP 验证 | LoopBack 建邻居 + RR，network + route-policy 精确宣告 |
| 引入路由 | 可直引 | 必挂路由策略 + tag 防环，控制 MED/Local_Pref |
| EVPN | 静态 VXLAN / 集中式网关 | BGP EVPN + RR + 分布式网关 + ARP 抑制 |
| 高可靠 | 单链路 | BFD for OSPF/IS-IS/BGP、GR/NSR、ECMP |

## 📚 参考来源

- 华为技术支持《配置指南 - IP 路由》：[CloudEngine S5700/S6700 V600R022C00](https://support.huawei.cn/enterprise/zh/doc/EDOC1100278276/5f37d774)、[NE5000E V800R025C10](https://support.huawei.com/enterprise/zh/doc/EDOC1100562998/e833e062)
- 华为技术支持《配置指南 - VXLAN》：[配置 BGP EVPN 方式建立的 VXLAN](https://info.support.huawei.com/enterprise/zh/doc/EDOC1100334241/b4590a84)
- 华为官方配置举例：[OSPF ↔ IS-IS 路由引入与环路检测](https://support.huawei.com/enterprise/en/doc/EDOC1100459015/)

## 📝 整理说明

1. 原综述已按协议拆分为 5 篇独立专题（RIP / IS-IS / OSPF / BGP / BGP EVPN），本页保留为分组总览。
2. 原锚点 `#rip` / `#isis` / `#ospf` / `#bgp` / `#bgp-evpn` 均保留，兼容既有外链。
3. 修正常见语法误用：RIP `network` 只跟主类网络号，不能套 OSPF 反掩码；华为 IS-IS 必须接口下 `isis enable`。
4. 核对 BGP `import-route` / `network` 官方语义与 `default-route imported` 使用前提；厘清 BGP EVPN 是控制面、VXLAN 是数据面。
5. 隐私处理：文中 IP 均为 RFC 1918 / 文档示例地址，AS 号、RD/RT、Router ID、NET 均为示意值。
