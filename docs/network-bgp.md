# BGP：路径矢量协议与 AS 间互联实战

> 本文是「网络 → 路由技术」方向的单技术专题，聚焦 BGP 的路径属性、IBGP 水平分割、路由反射器与典型设备配置。
>
> 配套阅读：[路由技术总览](/network-routing) · [BGP EVPN](/network-bgp-evpn) · [OSPF](/network-ospf) · [IS-IS](/network-isis)
>
> 命令基于华为 **NE40E / NE5000E / CE12800**（边界 / 骨干路由与 DC 核心，V800 版本族），以对应设备版本《配置指南 - IP 路由》为准。

## 🌐 一、BGP 的定位

BGP（Border Gateway Protocol，RFC 4271 / BGP4）是互联网的核心 EGP，路径矢量协议，基于 **TCP 179** 建立对等体，靠丰富的**路径属性**与策略而非单纯度量来选路。

| 属性类别 | 代表属性 | 作用 |
| :--- | :--- | :--- |
| 公认必遵 | Origin、AS_Path、Next_Hop | 防环（AS_Path 拒绝含本 AS 的路由）、定下一跳 |
| 公认任意 | Local_Preference | AS 内出站选路，越大越优 |
| 可选传递 | Community、Aggregator | 路由标记与策略编排 |
| 可选非传递 | MED | 影响邻居 AS 入站选路，越小越优 |

IBGP 水平分割：从 IBGP 学到的路由不再转给其他 IBGP 对等体，因此需**全互联**或部署**路由反射器 RR**（Spine 常作 RR，Leaf 作客户端）。

## ⚙️ 二、典型设备配置（华为 NE40E / NE5000E）

> 以 **NE40E / NE5000E**（边界与骨干路由器）为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

```bash
[HUAWEI] bgp 65001
[HUAWEI-bgp] router-id 10.0.0.1
# EBGP 对等体（不同 AS）
[HUAWEI-bgp] peer 10.1.1.2 as-number 65002
# IBGP 对等体（相同 AS，建议用 LoopBack 建邻居）
[HUAWEI-bgp] peer 10.0.0.2 as-number 65001
[HUAWEI-bgp] peer 10.0.0.2 connect-interface LoopBack 0
[HUAWEI-bgp] ipv4-family unicast
[HUAWEI-bgp-af-ipv4] peer 10.1.1.2 enable
# Network 方式：精确宣告一条前缀（必须已在 IP 路由表中存在）
[HUAWEI-bgp-af-ipv4] network 10.10.1.0 255.255.255.0
# Import 方式：按协议批量引入
[HUAWEI-bgp-af-ipv4] import-route ospf 1
[HUAWEI-bgp-af-ipv4] import-route direct
# （可选）允许引入缺省路由：需与 import-route 同时配置
[HUAWEI-bgp-af-ipv4] default-route imported
[HUAWEI-bgp-af-ipv4] quit
[HUAWEI-bgp] quit
```

RR（路由反射器）配置：

```bash
[RR] bgp 65001
[RR-bgp] ipv4-family unicast
[RR-bgp-af-ipv4] peer 10.0.0.3 reflect-client
[RR-bgp-af-ipv4] quit
[RR-bgp] quit
```

> 📌 **华为官方对两种引入方式的说明**：BGP 本身不发现路由，`import-route` 支持 direct / isis / ospf / rip / static 等协议，按类型批量引入（引入动态协议路由需指定进程号，可挂 `route-policy` 过滤、设 `med`）；`network` 把指定前缀+掩码的一条路由精确引入，比 import 更可控。生产推荐 **network + 路由策略**，避免误引入。

## ✅ 三、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display bgp peer` | 对等体状态（应为 **Established**） |
| `display bgp routing-table` | BGP 路由表及选路标记（`*>` 为最优） |
| `display bgp routing-table peer X advertised-routes` | 查看向某对等体发布的路由 |
| `display bgp routing-table peer X received-routes` | 查看从某对等体收到的路由（需开启） |
| `display ip routing-table protocol bgp` | 下发的 BGP 路由 |

## ⚠️ 四、常见坑

- **IBGP 用物理口建邻居**：链路抖动即断 BGP，应统一用 LoopBack + IGP 保证可达。
- **Next_Hop 不可达**：EBGP 路由传给 IBGP 时下一跳不变，需 `peer X next-hop-local`，否则路由不可用时仍显示存在但不生效。
- **network 前缀不在路由表**：BGP 只宣告 IP 路由表中**精确存在**的前缀，缺失则宣告不生效。
- **忘记 `peer enable`**：华为在 `ipv4-family unicast` 下需对 peer 显式 enable（部分版本缺省行为不同）。
- **路由策略未生效**：涉及 VPN-Target 扩展团体属性时，华为 CE 需 `bgp route-policy-effective apply extcommunity rt` 才会生效。
- **路由震荡**：海量路由 + 频繁 flap 会冲击 CPU，配合 dampening 与聚合。

## 🏭 五、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 邻居建立 | 直连 EBGP 验证 | LoopBack 建邻居 + IGP 可达 + RR |
| 路由引入 | `import-route` 快速验证 | `network` + `route-policy` 精确宣告 |
| 策略 | 无策略 | Local_Pref / MED / Community 分级编排，变更前模拟 |
| 高可靠 | 单对等体 | BFD for BGP + GR/NSR + 多 RR |
| 变更 | 直接改 | 路由策略先在 RR 上灰度，观察路由表收敛后再放量 |

## 📚 参考来源

- 华为技术支持《配置指南 - IP 路由》（BGP / 路由策略章节）：[NE5000E V800R025C10](https://support.huawei.com/enterprise/zh/doc/EDOC1100562998/e833e062)
- RFC 4271：Border Gateway Protocol 4

## 📝 整理说明

1. 核对 BGP `import-route` 与 `network` 的官方语义，明确 `default-route imported` 必须与 `import-route` 同时配置。
2. 强调 IBGP 水平分割、LoopBack 建邻居、`next-hop-local` 等生产高频坑。
3. 补充 VPN-Target 扩展团体属性需 `bgp route-policy-effective apply extcommunity rt` 的版本差异。
4. 隐私处理：AS 号、Router ID、IP 均为示意值，不含真实环境信息。
