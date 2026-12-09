# OSPF：企业园区与数据中心 Underlay 的主流 IGP

> 本文是「网络 → 路由技术」方向的单技术专题，聚焦 OSPF 的区域设计、典型设备两种使能与邻居故障排查。
>
> 配套阅读：[路由技术总览](/network-routing) · [IS-IS](/network-isis) · [BGP](/network-bgp) · [VXLAN](/network-vxlan)
>
> 命令基于华为 **CloudEngine S6730 / CE6860**（园区汇聚 / DC Leaf，V600 版本族），以对应设备版本《配置指南 - IP 路由》为准。

## 🕸️ 一、OSPF 的定位

OSPF（Open Shortest Path First，RFC 2328 / OSPFv2）是企业园区最主流的链路状态 IGP，基于 Dijkstra SPF 算法，以**带宽反比的 Cost** 为度量（`Cost = 参考带宽 / 接口带宽`）。

| 概念 | 说明 |
| :--- | :--- |
| **Router ID** | 32 位唯一标识，建议用 LoopBack 地址并手工指定 |
| **区域** | 骨干区域 Area 0 必存在，非骨干区域须与 Area 0 相连；末节区域 Stub/NSSA 减少 LSA |
| **DR / BDR** | 广播/NBMA 网选举，减少邻接数量；P2P 链路无 DR |
| **LSA / LSDB** | 1~5 类 LSA 描述拓扑与外部路由，区域内 LSDB 一致 |
| **邻居状态机** | Down → Init → 2-Way → ExStart → Exchange → Loading → **Full** |

## ⚙️ 二、典型设备配置（华为 S6730 / CE6860）

> 以 **CloudEngine S6730**（园区汇聚）与 **CE6860**（DC Leaf）为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

方式一：进程下 `network` 宣告（传统写法）

```bash
[HUAWEI] ospf 1 router-id 10.0.0.1
[HUAWEI-ospf-1] area 0
[HUAWEI-ospf-1-area-0.0.0.0] network 10.1.1.0 0.0.0.255
[HUAWEI-ospf-1-area-0.0.0.0] network 10.0.0.1 0.0.0.0
[HUAWEI-ospf-1-area-0.0.0.0] quit
[HUAWEI-ospf-1] quit
```

方式二：接口下 `ospf enable`（华为推荐，宣告更精确）

```bash
[HUAWEI] ospf 1 router-id 10.0.0.1
[HUAWEI-ospf-1] area 0
[HUAWEI-ospf-1-area-0.0.0.0] quit
[HUAWEI-ospf-1] quit
[HUAWEI] interface Vlanif 10
[HUAWEI-Vlanif10] ospf enable 1 area 0.0.0.0
[HUAWEI-Vlanif10] ospf cost 10
[HUAWEI-Vlanif10] ospf network-type p2p
[HUAWEI-Vlanif10] quit
```

> 💡 `network 10.1.1.0 0.0.0.255` 中的 `0.0.0.255` 是**反掩码**（wildcard），不是子网掩码。写成 `255.255.255.0` 会匹配到完全错误的接口范围。

## ✅ 三、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display ospf peer brief` | 邻居状态（应为 **Full**） |
| `display ospf routing` | OSPF 路由表 |
| `display ospf interface` | 接口 Cost / 网络类型 / DR |
| `display ospf lsdb` | 链路状态数据库 |
| `display ip routing-table protocol ospf` | 下发的 OSPF 路由 |

## ⚠️ 四、常见坑

- **邻居卡在 ExStart/Exchange**：多为两端 **MTU 不一致**，检查接口 MTU 或配 `ospf mtu-enable` 一致性。
- **Router ID 冲突**：全网必须唯一，修改后需 `reset ospf process` 才生效（会短暂断邻居，生产需窗口）。
- **区域设计错误**：非骨干区域未连 Area 0 导致学不到区域间路由，需虚连接 vlink（不推荐长期依赖）或重规划。
- **参考带宽过小**：默认参考带宽 100 Mbps，千兆/万兆链路 Cost 都算成 1，选路失真；建议全网统一 `bandwidth-reference 100000`。
- **network 反掩码写错**：见上文说明。
- **DR/BDR 争抢**：广播网上如果所有接口优先级相同，会按 Router ID 选举，规划时应显式设置 `ospf dr-priority`。

## 🏭 五、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 区域 | 单区域 Area 0 | 多区域分层，非骨干区域必须连 Area 0 |
| Router ID | 可自动选举 | 手工指定 LoopBack，全网唯一并纳入台账 |
| 宣告方式 | 进程 `network` 即可 | 接口 `ospf enable` 更精确，减少误宣告 |
| 参考带宽 | 默认即可 | 全网统一 `bandwidth-reference 100000`，避免 Cost 失真 |
| 高可靠 | 单链路 | BFD for OSPF + GR/NSR + ECMP |
| 变更 | `reset ospf process` 无所谓 | 重启进程会断邻居，需变更窗口 |

## 📚 参考来源

- 华为技术支持《配置指南 - IP 路由》（OSPF / OSPFv3 章节）：[CloudEngine S5700/S6700 V600R022C00](https://support.huawei.cn/enterprise/zh/doc/EDOC1100278276/5f37d774)
- RFC 2328：OSPF Version 2

## 📝 整理说明

1. 给出进程 `network` 与接口 `ospf enable` 两种华为写法，并说明后者宣告更精确。
2. 明确反掩码与子网掩码的区别，纠正常见笔误。
3. 补充邻居状态机、MTU 一致性、参考带宽、DR/BDR 等工程化排查点。
4. 隐私处理：Router ID、网络号均为 RFC 1918 示例地址，不含真实环境信息。
