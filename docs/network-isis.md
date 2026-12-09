# IS-IS：运营商骨干与数据中心 Underlay 的链路状态 IGP

> 本文是「网络 → 路由技术」方向的单技术专题，聚焦 IS-IS 的层次化设计、典型设备接口级使能与路由引入防环。
>
> 配套阅读：[路由技术总览](/network-routing) · [OSPF](/network-ospf) · [BGP](/network-bgp) · [BGP EVPN](/network-bgp-evpn)
>
> 命令基于华为 **NE40E / CE12800 / S6730**（边界路由 / DC 核心 / 园区汇聚，V600 / V800 版本族），以对应设备版本《配置指南 - IP 路由》为准。

## 🧮 一、IS-IS 的定位

IS-IS（Intermediate System to Intermediate System）是 ISO CLNS 体系下的链路状态协议，后扩展为支持 IP（Integrated IS-IS）。它**直接运行在数据链路层**（不发 IP 包），因此抗 IP 层攻击、扩展性强，是运营商骨干与大型数据中心 Underlay 的首选。

| 概念 | 说明 |
| :--- | :--- |
| **NET / NSAP** | 网络实体名，如 `49.0001.0000.0000.0001.00`（区域 ID + System ID + SEL） |
| **Level-1 / Level-2** | L1 区域内路由，L2 区域间骨干；L1/2 路由器相当于 OSPF ABR |
| **DIS** | 指定中间系统，广播网选举，类似 OSPF DR（但可抢占） |
| **LSP / LSDB** | 链路状态报文与数据库，SPF 计算最短路 |
| **cost-style** | `narrow`（窄，默认 6 bit）/ `wide`（宽，支持大 metric 与 TE），现代网络必配 wide |

## ⚙️ 二、典型设备配置（华为 NE40E / CE12800）

> 以 **NE40E**（运营商边界）与 **CloudEngine CE12800**（DC 核心）为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

```bash
[HUAWEI] isis 1
[HUAWEI-isis-1] network-entity 49.0001.0000.0000.0001.00
[HUAWEI-isis-1] is-level level-2           # 骨干层用 L2；接入可用 level-1
[HUAWEI-isis-1] cost-style wide            # 强烈建议，避免大 metric 被截断
[HUAWEI-isis-1] quit

# 接口下使能（华为 IS-IS 必须在接口视图 enable）
[HUAWEI] interface Vlanif 10
[HUAWEI-Vlanif10] isis enable 1
[HUAWEI-Vlanif10] isis circuit-type p2p   # 点对点链路避免 DIS 选举，加快收敛
[HUAWEI-Vlanif10] isis cost 10
[HUAWEI-Vlanif10] quit

[HUAWEI] interface LoopBack 0
[HUAWEI-LoopBack0] ip address 10.0.0.1 32
[HUAWEI-LoopBack0] isis enable 1
[HUAWEI-LoopBack0] quit
```

路由引入（华为官方示例）：

```bash
[HUAWEI] ospf 1 router-id 10.0.0.1
[HUAWEI-ospf-1] import-route isis 1 cost 100 type 2
[HUAWEI-ospf-1] quit
[HUAWEI] isis 2
[HUAWEI-isis-2] import-route ospf 1
[HUAWEI-isis-2] quit
```

> ⚠️ **双向引入易成环**：OSPF ↔ IS-IS 互引时，华为官方专门提供「引入路由环路检测」能力（`import-route` 环路检测 / 路由策略打 tag）。生产必须配合 `route-policy` 用 **tag 防环**，并在边界明确主备，否则一条路由被来回重分发会形成环路。

## ✅ 三、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display isis peer` | 邻居状态（应为 Up） |
| `display isis route` | IS-IS 路由表（含 L1/L2 标记） |
| `display isis interface verbose` | 接口发送的 IS-IS 报文信息 |
| `display isis lsdb` | 链路状态数据库 |
| `display ip routing-table protocol isis` | 下发的 IS-IS 路由 |

## ⚠️ 四、常见坑

- **NET 配置错误**：System ID 长度固定 6 字节、SEL 固定 `00`，全区唯一；写错邻居起不来。
- **忘记接口 `isis enable`**：与 OSPF 的 `network` 不同，IS-IS 不像 OSPF 那样在进程下宣告网段，必须逐接口使能。
- **cost-style 不一致**：邻居两端 narrow/wide 不一致会导致路由计算异常，全网统一 wide。
- **L1/L2 层次规划混乱**：所有设备默认 L1/2，大规模网络应显式规划，避免 LSDB 冗余。
- **广播网未优化 DIS**：广播网段若不改 `circuit-type p2p`，会选举 DIS 并产生额外 LSP 泛洪。

## 🏭 五、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 层次 | 单 L2 域快速验证 | 大规模网络显式规划 L1/L2 边界，控制 LSDB 规模 |
| cost-style | 默认即可验证 | 全网统一 `wide`，避免大 metric 截断 |
| 接口类型 | 默认广播 | 点对点链路配 `isis circuit-type p2p` 加快收敛 |
| 路由引入 | 可直引 | 必挂 `route-policy` + tag 防环，明确主备边界 |
| 高可靠 | 单链路 | BFD for IS-IS + GR/NSR + ECMP |
| 变更 | 直接改 | 修改 NET 会重建邻居，需窗口操作 |

## 📚 参考来源

- 华为技术支持《配置指南 - IP 路由》（IS-IS 章节）：[NE5000E V800R025C10](https://support.huawei.com/enterprise/zh/doc/EDOC1100562998/e833e062)
- 华为官方配置举例：[OSPF ↔ IS-IS 路由引入与环路检测](https://support.huawei.com/enterprise/en/doc/EDOC1100459015/)
- ISO/IEC 10589（IS-IS 基础标准）、RFC 1195（Integrated IS-IS）

## 📝 整理说明

1. 明确华为 IS-IS 与 OSPF 的关键差异：IS-IS 必须**接口下 `isis enable`**，进程下没有 `network` 网段宣告。
2. 说明 NET 的 System ID 固定 6 字节、SEL 固定 `00`，以及 `cost-style wide` 为现代网络必配项。
3. 补充官方双向引入环路检测能力与 tag 防环实践，避免来回重分发成环。
4. 隐私处理：NET、IP、Cost 值均为示意值，不含真实环境信息。
