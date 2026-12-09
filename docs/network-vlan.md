# VLAN 虚拟局域网：从 802.1Q 标签到华为 S5731 / S6730 配置实战

> 本文是「网络 → 交换技术」方向的单技术专题，聚焦 VLAN 的隔离原理、端口类型与华为 S 系列交换机配置。
>
> 配套阅读：[交换技术总览](/network-switching) · [Trunk 与 Hybrid 链路](/network-trunk-hybrid) · [QinQ 双层标签](/network-qinq) · [VXLAN 数据中心 Overlay](/network-vxlan) · [路由技术总览](/network-routing)
>
> 命令基于华为 **CloudEngine S5731 / S6730**（园区接入交换机，V600 版本族）；不同型号 / 版本命令字略有差异，以对应设备版本的《配置指南 - 以太网交换》为准。

## 🎯 一、VLAN 解决什么问题

VLAN（Virtual Local Area Network）把一个物理 LAN 在逻辑上划分为多个广播域。广播、组播、未知单播帧只在同一 VLAN 内泛洪，从而：

- **抑制广播风暴**：故障域从整台交换机缩小到一个 VLAN；
- **提升安全性**：不同部门/业务默认二层不可互访，需经三层网关；
- **简化管理**：按业务而非物理位置组织用户，人员移动只需改端口 VLAN。

广播域隔离是二层的事情；不同 VLAN 之间要通信，必须走三层网关（见第五节）。

## 🧩 二、802.1Q 帧格式

VLAN 的识别依据是 **IEEE 802.1Q**：在源 MAC 与以太网类型字段之间插入 4 字节 Tag。

| 字段 | 长度 | 说明 |
| :--- | :--- | :--- |
| TPID | 2 B | 固定 `0x8100`，标识这是带 802.1Q 标签的帧 |
| PRI (802.1p) | 3 bit | 优先级 0~7，供 QoS 使用 |
| CFI / DEI | 1 bit | 规范格式指示，以太网通常为 0 |
| **VID** | **12 bit** | VLAN 编号，可用范围 **1~4094**（0 与 4095 保留） |

12 bit 的上限正是后来 QinQ（4094 × 4094）与 VXLAN（24 bit VNI，约 1600 万）要突破的瓶颈。

## 🔌 三、PVID 与四种端口类型

PVID（Port Default VLAN ID）决定**收到不带标签的帧**归入哪个 VLAN。华为端口有四类：

| 端口类型 | 连接对象 | 承载 VLAN 数 | 出方向是否带标签 | 备注 |
| :--- | :--- | :--- | :--- | :--- |
| Access | 终端（PC / 打印机 / 服务器） | 1 | 永远剥离标签 | 通用 |
| Trunk | 交换机 / 上联 | 多个 | PVID 对应 VLAN 不带，其余带 | 通用 |
| Hybrid | 灵活混合（IP 电话 + PC 等） | 多个 | **可逐 VLAN 控制**带/不带 | **华为特有** |
| dot1q-tunnel | QinQ 用户侧 | 多个 | 叠加外层 Tag | 见 [QinQ 专题](/network-qinq) |

## ⚙️ 四、典型设备配置实战（华为 S5731 / S6730）

> 以园区接入交换机 **CloudEngine S5731 / S6730**（V600 版本族）为例，命令提示符统一写作 `[HUAWEI]`；不同型号命令字以随版本官方手册为准。

### 4.1 创建 VLAN 与接入端口

```bash
<HUAWEI> system-view
[HUAWEI] sysname SW-Access-01

# 1) 批量创建 VLAN（华为用 vlan batch，不是逐个 vlan x）
[SW-Access-01] vlan batch 10 20 30
[SW-Access-01] vlan 10
[SW-Access-01-vlan10] description Office-Dept
[SW-Access-01-vlan10] quit

# 2) 终端接入端口（Access）
[SW-Access-01] interface GigabitEthernet 0/0/1
[SW-Access-01-GigabitEthernet0/0/1] port link-type access
[SW-Access-01-GigabitEthernet0/0/1] port default vlan 10
[SW-Access-01-GigabitEthernet0/0/1] quit

# 3) 三层网关（VLANIF，逻辑三层接口）
[SW-Access-01] interface Vlanif 10
[SW-Access-01-Vlanif10] ip address 192.168.10.1 24
[SW-Access-01-Vlanif10] quit

# 4) 验证通过后再保存
[SW-Access-01] quit
<SW-Access-01> save
```

> ⚠️ **批量配置端口请用 `port-group`，不是 `interface range`**：`interface range` 是 Cisco / 部分厂商语法，华为设备用端口组。网上大量「华为教程」照抄 Cisco 命令，直接粘贴会报错。
>
> ```bash
> [HUAWEI] port-group group-member GigabitEthernet 0/0/1 to GigabitEthernet 0/0/10
> [HUAWEI-port-group] port link-type access
> [HUAWEI-port-group] port default vlan 10
> ```

### 4.2 跨交换机的 VLAN 透传

单台交换机划分 VLAN 后，若要让同一 VLAN 跨两台交换机互通，互联链路必须设为 Trunk：

```bash
[SW-Access-01] interface GigabitEthernet 0/0/24
[SW-Access-01-GigabitEthernet0/0/24] port link-type trunk
# 只放行业务需要的 VLAN，不要用 allow-pass vlan all
[SW-Access-01-GigabitEthernet0/0/24] port trunk allow-pass vlan 10 20 30
[SW-Access-01-GigabitEthernet0/0/24] port trunk pvid vlan 1
[SW-Access-01-GigabitEthernet0/0/24] quit
```

Trunk 的 PVID / Native VLAN、Hybrid 的逐 VLAN 标签控制，详见 [Trunk 与 Hybrid 链路](/network-trunk-hybrid)。

## 🔍 五、VLAN 间路由的三种方案

| 方案 | 做法 | 适用 |
| :--- | :--- | :--- |
| 三层交换机 VLANIF（推荐） | 每个 VLAN 建 `interface Vlanif x` 配网关 IP | 园区核心 / 汇聚 |
| 单臂路由 | 路由器子接口 `interface GE0/0/0.10` + `dot1q termination vid 10` | 小型网络 / 无三层交换机 |
| 三层路由口 | `undo portswitch` 把二层口变三层口配 IP | 交换机与路由器互联 |

> 💡 华为三层交换机**默认具备 IP 路由转发能力**，无需（也没有）Cisco 的 `ip routing` 命令。跨网段远程管理另配 `ip route-static 0.0.0.0 0 <网关>`。

## ✅ 六、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display vlan` | 查看所有 VLAN 及成员端口 |
| `display port vlan` | 查看端口的 VLAN 归属与标签行为 |
| `display vlan 10 verbose` | 查看指定 VLAN 详细状态 |
| `display interface brief` | 端口物理/协议 UP 状态 |
| `display ip interface brief` | VLANIF 三层接口 IP 状态 |
| `display current-configuration interface Vlanif 10` | 核对网关配置 |

## ⚠️ 七、常见坑

- **VLAN 未创建就分配给端口**：华为部分版本会自动创建，但显式 `vlan batch` 更可控，避免漏建。
- **VLANIF 起不来**：VLANIF 是逻辑接口，必须该 VLAN 下**至少有一个 UP 且已加入的物理/Trunk 端口**，否则 `display ip interface brief` 里协议为 down。
- **IP 地址冲突**：同网段内出现第二个相同网关 IP，会导致终端 ARP 指向错误设备，排查时先 `display arp`。
- **VLAN 1 滥用**：所有端口默认在 VLAN 1，生产环境建议业务 VLAN 与 VLAN 1 分离，管理 VLAN 独立规划。
- **混淆 802.1Q 标签与三层网关**：打标签不等于能跨网段通信，仍要 VLANIF / 单臂路由。

## 🏭 八、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| VLAN 规划 | 可用小 ID 快速验证 | 统一编号规范（按业务/区域/用途分段），管理 VLAN 独立 |
| 端口批量配置 | 单口手配即可 | 用 `port-group` 模板化，变更前备份配置 |
| VLAN 1 | 可接受 | 业务与管理 VLAN 均不使用 VLAN 1 |
| 防环 | 可关 STP 简化 | 必开 MSTP / ERPS 或 [M-LAG](/M-LAG) |
| 保存配置 | 随时 `save` | 验证后再 `save`，运行配置 ≠ 启动配置 |

## 📚 参考来源

- 华为技术支持 · S 系列 / CloudEngine《配置指南 - 以太网交换》：[VLAN 配置](https://support.huawei.com/enterprise/zh/doc/EDOC1100278276)
- 华为信息百科：[VLAN](https://info.support.huawei.com/info-finder/encyclopedia/zh/VLAN.html)
- IEEE 802.1Q 标准（Tag 字段定义）

## 📝 整理说明

1. 剔除 Cisco 语法：`interface range` 改为华为 `port-group group-member`；华为三层交换机无 `ip routing` 命令。
2. 明确华为命令字：`vlan batch` 批量创建、`port link-type access`、`port default vlan`、`interface Vlanif`。
3. 区分 VNI 与 VLAN ID：VNI 为 24 bit（约 1600 万），VLAN ID 为 12 bit（4094），不可混称。
4. 补充工程化细节：VLANIF UP 前提、Native VLAN 一致性、运行配置与启动配置分离（`save`）。
5. 隐私处理：文中 IP 均为 RFC 1918 示例地址，设备名为示意值，不含真实环境信息。
