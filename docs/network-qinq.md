# QinQ 双层标签：突破 4094 个 VLAN 的限制

> 本文是「网络 → 交换技术」方向的单技术专题，聚焦 802.1Q-in-802.1Q（VLAN Stacking）的原理、基本/灵活 QinQ 配置与华为官方注意事项。
>
> 配套阅读：[交换技术总览](/network-switching) · [VLAN 虚拟局域网](/network-vlan) · [Trunk 与 Hybrid 链路](/network-trunk-hybrid) · [VXLAN 数据中心 Overlay](/network-vxlan)
>
> 命令基于华为 **CloudEngine S5731 / S6730 / CE6860**（园区 / 数据中心交换机，V600 版本族），不同型号命令字差异较大，务必以对应设备版本《配置指南 - 以太网交换》为准。

## 🏷️ 一、QinQ 解决什么问题

QinQ（802.1Q-in-802.1Q，也称 VLAN Stacking）在用户私网 C-VLAN Tag 之外再叠加一层运营商 S-VLAN Tag，设备**只按外层 Tag 转发并学习 MAC**。由此：

- VLAN 空间从 4094 扩展到理论 **4094 × 4094**；
- 不同私网用户可使用重叠的 C-VLAN 而互不干扰；
- 私网 VLAN 透明穿越公网，节省运营商 VLAN 资源。

| 模式 | 依据 | 华为关键命令 | 场景 |
| :--- | :--- | :--- | :--- |
| **基本 QinQ** | 基于端口，进端口统一加固定外层 Tag | `port link-type dot1q-tunnel` + `port default vlan` | 简单透传、每端口一用户 |
| **灵活 QinQ** | 基于 C-VLAN / 流分类，按内层 VLAN 叠加不同外层 Tag | `qinq vlan-translation enable` + `port vlan-stacking` | 多业务区分、精细化运营 |

## ⚙️ 二、基本 QinQ 配置

```bash
[HUAWEI] vlan 100
[HUAWEI-vlan100] quit
[HUAWEI] interface GigabitEthernet 0/0/1
# 用户侧接口设为 dot1q-tunnel
[HUAWEI-GigabitEthernet0/0/1] port link-type dot1q-tunnel
# 该端口进来的帧统一打外层 VLAN 100
[HUAWEI-GigabitEthernet0/0/1] port default vlan 100
[HUAWEI-GigabitEthernet0/0/1] quit
```

## ⚙️ 三、灵活 QinQ 配置

```bash
[HUAWEI] interface GigabitEthernet 0/0/2
[HUAWEI-GigabitEthernet0/0/2] port link-type hybrid
# 先使能 VLAN 转换功能（华为 S 系列要求）
[HUAWEI-GigabitEthernet0/0/2] qinq vlan-translation enable
# C-VLAN 10~20 的帧叠加外层 S-VLAN 100
[HUAWEI-GigabitEthernet0/0/2] port vlan-stacking vlan 10 to 20 stack-vlan 100
[HUAWEI-GigabitEthernet0/0/2] quit
```

> ⚠️ 命令字随版本变化：部分 V600 / CloudEngine 版本使用 `port vlan-stacking vlan X stack-vlan Y` 或 `qinq stacking` 体系，请以**对应设备版本的《配置指南 - 以太网交换》**为准，勿跨版本照抄。

## 📋 四、华为官方配置注意事项（精选）

依据华为《QinQ 配置注意事项》，以下限制极易踩坑：

1. 设备**只根据外层 Tag 转发**并据此学习 MAC，内层 Tag 对转发不可见。
2. 配置灵活 QinQ 的接口建议为 **Hybrid**，且必须先 `qinq vlan-translation enable`；该功能**仅在接口入方向生效**。
3. 接口配置 VLAN Stacking 后，若要剥掉外层 Tag，该接口须以 **Untagged** 方式加入叠加后的 stack-vlan；不剥则以 Tagged 方式加入。
4. 一个内层 VLAN 在一个接口上**只能叠加一个外层 VLAN**，且叠加后的外层 VLAN 必须已存在，否则业务不通。
5. 需要单层透传的 VLAN 不要指定为灵活 QinQ 的内层 VLAN。
6. `stack-vlan` **不要配置成 VLANIF 接口**；已与 BD（广播域）绑定的 VLAN 不能作为 stack-vlan。
7. 基于 VLAN 的流镜像只能识别 **外层** Tag；配置 VLAN Stacking 的接口不能再使能 Voice VLAN。
8. 全局入方向 `traffic-limit` 对 QinQ 报文不生效。

## ✅ 五、验证命令

| 命令 | 用途 |
| :--- | :--- |
| `display current-configuration interface GE0/0/1` | 核对 QinQ 接口配置 |
| `display vlan 100` | 确认外层 S-VLAN 存在 |
| `display mac-address` | 查看基于外层 Tag 的 MAC 学习 |
| `display qinq vlan-translation` | 查看灵活 QinQ 转换表（视版本） |

## ⚠️ 六、常见坑

- **外层 VLAN 未创建**：`stack-vlan` 必须已存在，否则堆叠后业务不通。
- **把内层 VLAN 当转发依据**：设备只看外层 Tag，内层 VLAN 规划不影响公网转发路径。
- **忘记 `qinq vlan-translation enable`**：灵活 QinQ 的 Hybrid 接口上该功能是前置条件，且只在入方向生效。
- **同一内层 VLAN 叠多个外层**：单接口不允许，需拆接口或用流分类方案。
- **TPID 不一致**：不同厂商外层 TPID 可能不同（如 `0x88a8`），对接前确认对端期望值。

## 🏭 七、dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 模式选择 | 基本 QinQ 快速验证 | 按业务区分用灵活 QinQ，逐条核对官方注意事项 |
| 外层 VLAN | 固定一个测试 S-VLAN | 统一规划外层 TPID 与 S-VLAN 分段，纳入台账 |
| 对接 | 同厂商设备 | 跨厂商先确认 TPID、标签堆叠/剥离方向，抓包验证 |
| 变更 | 直接改 | 变更前 `display current-configuration` 备份，窗口操作 |

## 📚 参考来源

- 华为技术支持 · S 系列 / CloudEngine《配置指南 - 以太网交换》：[QinQ 配置](https://support.huawei.com/enterprise/zh/doc/EDOC1100278276)
- 华为《QinQ 配置注意事项》（设备对应版本手册）
- IEEE 802.1ad（QinQ / VLAN Stacking 标准）

## 📝 整理说明

1. 区分基本 QinQ（端口级固定外层 Tag）与灵活 QinQ（按 C-VLAN / 流分类），两者的配置入口与适用场景不同。
2. 标注命令字版本差异：`port vlan-stacking` / `qinq stacking` 在不同型号 / V600 版本存在差异，以设备手册为准。
3. 纳入华为官方 8 条配置注意事项，重点强调「只看外层 Tag 转发」「仅入方向生效」「stack-vlan 必须已存在且非 VLANIF / BD」。
4. 隐私处理：VLAN ID、设备名为示意值，不含真实环境信息。
