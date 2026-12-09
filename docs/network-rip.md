# RIP 路由协议：原理、华为 AR3260 / S5731 配置与现状

> 本文是「网络 → 路由技术」方向的单技术专题，聚焦 RIP 的距离矢量机理、典型设备配置与现网定位。
>
> 配套阅读：[路由技术总览](/network-routing) · [OSPF](/network-ospf) · [IS-IS](/network-isis) · [BGP](/network-bgp) · [交换技术总览](/network-switching)
>
> 命令基于华为 **AR3260 / CloudEngine S5731**（企业路由器 / 园区三层交换机，V600 / V800 版本族），以对应设备版本《配置指南 - IP 路由》为准。

## 📶 一、RIP 的定位

RIP（Routing Information Protocol）是最经典的距离矢量协议，以**跳数**为度量，封装在 UDP 520，每 30 秒周期性广播/组播整个路由表：

- **RIPv1**：有类，广播，不支持 VLSM / 认证；
- **RIPv2**：无类，组播 `224.0.0.9`，支持 VLSM、CIDR、明文/MD5 认证。

防环机制：最大跳数 15（16 为不可达）、水平分割、毒性逆转、触发更新、抑制计时器。

## 🧮 二、度量与防环

| 机制 | 作用 |
| :--- | :--- |
| 最大跳数 15 | 16 跳视为不可达，限制网络直径 |
| 水平分割 | 不从收到路由的接口再发回该路由 |
| 毒性逆转 | 把不可达路由以 16 跳发回源接口，显式告知 |
| 触发更新 | 拓扑变化立即发送，不等 30 秒定时器 |
| 抑制计时器 | 收到更差路由后一段时间内不接收替代路由 |

## ⚙️ 三、典型设备配置（华为 AR3260 / S5731）

> 以 **AR3260**（企业路由器）与 **CloudEngine S5731**（园区三层交换机）为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

```bash
[HUAWEI] rip 1
[HUAWEI-rip-1] version 2
[HUAWEI-rip-1] undo summary          # 关闭自动聚合，支持无类路由
# network 后跟主类网络号（不能带子网掩码）
[HUAWEI-rip-1] network 10.0.0.0
[HUAWEI-rip-1] network 192.168.1.0
[HUAWEI-rip-1] quit

# 接口级调优（可选）
[HUAWEI] interface GigabitEthernet 0/0/1
[HUAWEI-GigabitEthernet0/0/1] rip version 2 multicast
[HUAWEI-GigabitEthernet0/0/1] rip metricin 2
[HUAWEI-GigabitEthernet0/0/1] rip split-horizon
[HUAWEI-GigabitEthernet0/0/1] quit
```

> ⚠️ **RIP 的 `network` 只能跟主类网络号**：`network 10.0.0.0` 正确，`network 10.1.1.0 0.0.0.255` 是 OSPF 反掩码写法，在 RIP 下无效。这是网上教程最常见的混用错误。

## ✅ 四、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display rip 1` | 查看 RIP 进程状态、定时器、版本 |
| `display rip 1 route` | 查看 RIP 学到的路由 |
| `display rip 1 interface` | 查看使能 RIP 的接口 |
| `display ip routing-table protocol rip` | 查看下发到路由表的 RIP 路由 |

## ⚠️ 五、现状与建议

> ⚠️ **生产环境不建议新部署 RIP**：15 跳上限限制网络直径、30 秒周期更新收敛慢、逐条跳数度量无法反映带宽差异。华为官方文档仍保留 RIP/RIPng 章节，主要面向存量网络兼容与小型场景。新规划一律选 **OSPF / IS-IS**，与 RIP 互通时通过 `import-route rip 1` 引入并做好路由过滤与环路检测。

常见坑：

- `network` 后误加子网掩码（RIP 只认主类网络号）；
- 忘记 `undo summary` 导致不连续子网路由错误聚合；
- 两端版本不一致（v1/v2）导致不学习路由；
- 把跳数当带宽度量，万兆链路与百兆链路可能被判为等价。

## 🏭 六、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 协议选型 | 可用 RIP 验证距离矢量机理 | 不新建 RIP，选 OSPF / IS-IS |
| 存量网络 | 保持原配置 | 制定向 OSPF / IS-IS 迁移计划，边界双向引入加 tag 防环 |
| 版本 | v2 + `undo summary` | v2 + 认证 + 路由策略过滤 |
| 变更 | 直接改 | `display ip routing-table protocol rip` 前后对比，确认收敛 |

## 📚 参考来源

- 华为技术支持《配置指南 - IP 路由》（RIP / RIPng 章节）：[CloudEngine S5700/S6700 V600R022C00](https://support.huawei.cn/enterprise/zh/doc/EDOC1100278276/5f37d774)
- RFC 1058（RIPv1）、RFC 2453（RIPv2）

## 📝 整理说明

1. 明确 RIP 的 `network` 只接受主类网络号，纠正网上常见的 OSPF 反掩码误套。
2. 说明 15 跳上限、30 秒周期更新与跳数度量的固有局限，给出「新规划不部署 RIP」的明确建议。
3. 补充水平分割、毒性逆转、触发更新、抑制计时器四类防环机制。
4. 隐私处理：文中网络号为 RFC 1918 示例地址，不含真实环境信息。
