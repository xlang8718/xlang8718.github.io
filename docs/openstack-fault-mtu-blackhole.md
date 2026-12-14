# OpenStack 故障专项：Overlay 网络 MTU 黑洞（小包通、大包不通）

> **本文是「OpenStack 典型故障专项」第 2 篇**，是 [④ 网络架构](/openstack-alerting) 中 Overlay 网络与 MTU 部分的单场景深化。本文只讲一类极容易被误判为「网络时通时断」的故障：** ping 小包正常、SSH 能连上但登录后卡顿、HTTPS 大响应挂死、数据库大查询超时**——根因几乎都在 **Overlay 封装开销 + 底层物理 MTU + PMTUD 被阻断** 三者的错位上。
>
> 官方依据：Neutron《MTU considerations》《IPv6 configuration guide》《net-mtu-writable API extension》与 `neutron.conf` / `ml2_conf.ini` 配置项说明。**配置参数名、默认值与封装开销取值一律以当前集群版本官方手册为准**；文中出现的字节数以官方文档示例为参照，不作为所有版本的硬性定值。
>
> 相关阅读：[④ 网络架构](/openstack-alerting) · [⑦ 高可靠与故障域设计](/openstack-inspection) · [专项·NoValidHost 与 Placement 库存不一致](/openstack-fault-novalidhost)

---

## 1. 🎬 故障现场：网络「通」，但大包过不去

```text
T+0   业务反馈：云主机能 ping 通网关，SSH 也能连上，但登录后一执行 ls 大目录就卡住
T+0   运维 ping 10 个包全通，丢包率 0，判定「网络正常」，方向开始跑偏
T+1   HTTPS 下载大文件进度到几 KB 后停住；数据库连接池在大结果集查询时超时
T+2   把 ping 包加大到接近 1500 字节：ping -s 1472 目的地址 → 全部超时
T+3   抓包发现对端从未回 ICMP，也没回分片；小包一切正常
T+5   检查交换机：underlay 物理口 MTU 仍是 1500，而租户网跑的是 VXLAN Overlay
```

最迷惑人的地方：**ICMP 小包通、链路层 UP、安全组也放行，看起来「网络没问题」**。因果链是：

```text
租户网络 MTU 由 underlay 物理 MTU 减去 Overlay 封装开销得出
        ↓
若 underlay 只有 1500，VXLAN 再吃掉约 50 字节 → 租户可用 MTU ≈ 1450
        ↓
实例若仍按 1500 发包（DHCP 未下发正确 MTU / 静态配置覆盖）
        ↓
大包置 DF 位发出 → 中间设备需回 ICMP Fragmentation Needed 让端侧降 MSS
        ↓
ICMP Type 3 Code 4 被防火墙/安全策略丢弃 → 发送端永远等不到「请分片」
        ↓
TCP 大包反复重传不通 → PMTUD 黑洞（小包正常、大包全挂）
```

> ⚠️ **先留证再动手**：先记录 failing 实例的租户网络 UUID、`openstack network show <net>` 的 `mtu`、实例内 `ip addr` 的 MTU、underlay 物理口 MTU，以及 `ping -M do -s` 的分界点。重启网络 agent 或改 MTU 前不留基线，后面无法判断改动是否真的生效。

---

## 2. 🔬 机理：MTU 是谁算出来的，开销花在哪

### 2.1 Neutron 的 MTU 计算链路

官方文档明确：Networking 服务**只引用**底层物理网络的 MTU 来计算虚拟网络组件（含实例虚拟网卡）的 MTU，**默认假定底层物理网络为 1500 字节**。改变底层物理设备的 MTU 需要另外配置交换机与路由器，Neutron 不会替你做这件事。

三个关键配置项（**取值与默认值以当前版本手册为准**）：

| 配置项 | 所在文件 / 段 | 作用 |
| :--- | :--- | :--- |
| `global_physnet_mtu` | `neutron.conf` `[DEFAULT]` | 底层物理网络的全局 MTU 基准，默认按 1500 处理 |
| `path_mtu` | `ml2_conf.ini` `[ml2]` | ML2 的 path MTU；Overlay 场景应与承载 Overlay 的物理网络 MTU 对齐 |
| `physical_network_mtus` | `ml2_conf.ini` `[ml2]` | 为不同 flat/VLAN provider 网络分别指定 MTU（如 `provider2:4000,provider3:1500`） |

> 📌 官方给出 jumbo frame 示例：底层物理网 9000 字节时，使用 **IPv4 endpoint 的 VXLAN** 租户网得到 **8950 字节**（封装开销 50 字节）；若 Overlay 使用 **IPv6 endpoint**，任何协议都再增加 **20 字节**开销。**这些字节数是官方示例值，具体版本请以随版本手册为准**。

### 2.2 封装开销都吃掉哪些字节

```text
VXLAN（IPv4 外层）：外层 Ethernet + IPv4 + UDP + VXLAN 头 → 官方示例约 50 字节开销
VXLAN（IPv6 外层）：在上面基础上再 +20 字节（IPv6 头比 IPv4 头大）
GRE / Geneve / IPIP：开销各不相同，勿照搬 VXLAN 的 50 字节
VLAN transparency（租户网内再打一层 VLAN tag）：实例侧再减 4 字节
```

官方对 VLAN 透传的说明很直白：若网络 MTU 设为 `1500` 且客户机内又配了额外 VLAN 标签，则客户机接口应手工设为 **`1496` 或更小**。

### 2.3 MTU 如何下发到实例

- **IPv4**：由 DHCP agent 通过 DHCP 选项下发合适 MTU；
- **IPv6**：由 L3 agent 通过 RA（路由通告）下发（DHCP agent 只支持 IPv4）；
- 官方强调：IPv4 与 IPv6 实例**应拿到相同的 MTU 值**，与获取方式无关。
- ⚠️ 若网络 MTU 低于 **1280**，创建子网前必须先看官方《IPv6 configuration guide》的项目网络警告——IPv6 对最小 MTU 有硬要求。

### 2.4 为什么「小包通、大包挂」

```text
TCP 建连协商 MSS = 本端 MTU - IP/TCP 头开销（IPv4 通常各 20 字节）
   ↓
两端 MTU 不一致或中间 Overlay 开销未计入 → 实际可承载的 payload 更小
   ↓
DF（Don't Fragment）位被置位的包超过路径最小 MTU 时
   ↓
正常路径：中间设备回 ICMP Type 3 Code 4（Fragmentation Needed，含下一跳 MTU）
   ↓
发送端据此降低 MSS → PMTUD 收敛，大包开始通
   ↓
黑洞路径：该 ICMP 被防火墙/安全组丢弃 → 发送端收不到信号 → 反复重传 → 卡死
```

| 现象 | 最可能根因 | 定位入口 |
| :--- | :--- | :--- |
| 小包 ping 通、大包 ping 不通 | 租户 MTU 大于路径实际可承载值 | 实例内 `ping -M do -s` 找分界点 |
| SSH 登录成功但首屏命令卡住 | 服务端大包回不来 | 双向分别测大包、查 ICMP 是否被拦 |
| HTTPS 下载卡在几 KB | TLS 大记录过不了，PMTUD 未收敛 | 抓包看是否有 ICMP frag needed |
| 只在某些租户网/某些可用区出现 | 这些网络 MTU 属性未随配置更新 | `openstack network show <net> -c mtu` |
| 改成 jumbo 后反而更糟 | underlay 没端到端打通 jumbo | 逐跳核对交换机/物理网卡/OVS MTU |

---

## 3. 🔎 取证：按三层逐段定位 MTU 分界点

### 3.1 实例内找最大不分片包

```bash
# Linux：置 DF 位，从大到小试，找到刚好能通的最大 payload
# 1500 MTU 时 IPv4 ICMP payload 理论最大 1472（1500 - 20 IP - 8 ICMP）
ping -M do -s 1472 <dst-ip>
ping -M do -s 1450 <dst-ip>
ping -M do -s 1400 <dst-ip>

# 查看实例网卡 MTU（是否与 DHCP 下发一致）
ip addr show dev eth0
ip link show dev eth0
```

判读：若 `-s 1472` 超时而 `-s 1400` 通，说明路径 MTU 落在两者之间，差值通常就是 Overlay 封装开销。

### 3.2 查 OpenStack 侧 MTU 属性与网络类型

```bash
# 租户网络的 MTU 属性（注意 mtu 字段）
openstack network show <net-name-or-uuid> -c name -c mtu -c provider:network_type

# 子网 DHCP 是否启用（IPv4 MTU 经 DHCP 下发）
openstack subnet show <subnet-name-or-uuid> -c name -c enable_dhcp -c cidr

# 网络是否开启 VLAN 透传（开了则实例侧再减 4 字节）
openstack network show <net-name-or-uuid> -c name -c vlan_transparent
```

> 📌 官方 Note：调整 `neutron.conf` / `ml2_conf.ini` 的 MTU 配置后，还需要**更新所有需要新 MTU 的已有网络的 `mtu` 属性**（支持 `net-mtu-writable` API 扩展的 core plugin 才能写）。只改配置不改网络属性，存量网络不会自动生效——这是最常见的一类「改了没用」。

### 3.3 查 underlay 与 Overlay 接口 MTU

```bash
# 计算/网络节点：物理承载口 MTU（需与交换机侧一致）
ip link show <phys-iface>

# VXLAN 隧道口 MTU（用 -d 看封装细节）
ip -d link show <vxlan-iface>

# OVS 环境：查 patch/tunnel 口与网桥
ovs-vsctl show
ovs-ofctl dump-ports <bridge-name>

# 抓包确认对端是否回了 ICMP Fragmentation Needed（Type 3 Code 4）
tcpdump -ni <iface> 'icmp and icmp[icmptype] = icmp-dest-unreachable' -vv
```

判读要点：

- 若 `openstack network show` 的 `mtu` 已是 1450，但实例内 `ip addr` 仍显示 1500 → **DHCP RA 未下发或被静态配置覆盖**，查实例内 DHCP 客户端与 cloud-init 网络配置。
- 若 underlay 物理口是 1500，租户网是 VXLAN → MTU 黑洞几乎是必然，只是看 ICMP 是否被放行决定是否暴露。
- 若抓包能看到 ICMP frag needed 但大包仍不通 → 问题在端侧没有正确降 MSS，而非 MTU 配置本身。

---

## 4. 🚑 处置 SOP（顺序错误会制造二次事故）

```text
1. 定分界：实例内 ping -M do -s 找出最大不分片 payload，算出实际路径 MTU
2. 对齐三层：租户网 mtu 属性 ≈ underlay MTU - 封装开销（VXLAN IPv4 示例减 50）
3. 改配置（按部署形态，取值以随版本手册为准）：
   a. neutron.conf [DEFAULT] global_physnet_mtu = <underlay-mtu>
   b. ml2_conf.ini [ml2] path_mtu = <overlay-underlay-mtu>   # Overlay 场景
   c. 多种物理网 MTU：ml2_conf.ini [ml2] physical_network_mtus = ...
4. 更新存量网络属性：openstack network set --mtu <new-mtu> <net>   # 需 net-mtu-writable
5. 让实例重新获取 MTU：重启实例或释放/续租 DHCP，确认 ip addr 显示新值
6. 放通 PMTUD：安全组/防火墙放行 ICMP Type 3 Code 4（否则 MTU 再对也会偶发黑洞）
7. 需要 jumbo 时：端到端打通——交换机、物理网卡、OVS、Neutron 配置四处一起改
8. 验证：大包 ping 通、SSH 大目录不卡、HTTPS 大文件下载完成、大查询不超时
```

### ⚠️ 不要做的事

- **不要只改交换机 underlay MTU 就以为完事**：Neutron 只「引用」该值，`global_physnet_mtu` / `path_mtu` 不改，租户网 MTU 不会变。
- **不要只改配置文件不更新网络 `mtu` 属性**：存量网络不会自动生效，这是「改了没用」的头号原因。
- **不要靠「允许所有 ICMP」长期掩盖**：应精确放行 PMTUD 所需的 ICMP Type 3 Code 4，并修正 MTU；全放行会扩大攻击面。
- **不要在所有场景都照搬 VXLAN 的 50 字节开销**：GRE / Geneve / IPv6 外层开销不同，照搬会算错。
- **不要单边开 jumbo frame**：交换机、物理网卡、OVS、Neutron 任一环没打通， jumbo 反而制造更多黑洞。
- **不要把 MSS clamping 当唯一解**：在自身 MTU 配置错误时强行 clamp MSS 只是绕过，不修根因。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `openstack network show <net> -c mtu` | 等于 underlay MTU 减封装开销 |
| 实例内 `ip addr show dev eth0` | 与网络 MTU 属性一致 |
| `ping -M do -s <mtu-28>` | 可通（IPv4 ICMP 边界） |
| SSH 执行大目录 `ls` / `du` | 不卡顿 |
| HTTPS 大文件下载 | 完整完成，不停在几 KB |
| 数据库大结果集查询 | 不超时 |
| ICMP Type 3 Code 4 | 安全组/防火墙已放行 |

---

## 5. 🛡️ 预防：把 MTU 一致性纳入网络基线

```text
□ 建网时记录：underlay MTU / Overlay 类型 / 封装开销 / 租户网 MTU 四项对照表
□ 网络类型或 underlay 变更时：同步核对 global_physnet_mtu / path_mtu / 网络 mtu 属性
□ 统一用 DHCP/RA 下发 MTU，禁止实例内 cloud-init 静态覆盖
□ 安全组与网络 ACL 基线放行 ICMP Type 3 Code 4（PMTUD 必需）
□ 开 jumbo frame：交换机/物理网卡/OVS/Neutron 一次性对齐并写入变更单
□ IPv6 子网 MTU 不低于 1280；低于阈值前先读官方 IPv6 配置警告
□ 巡检项：定期从实例内跑大包探测并归档结果
```

### 建议补进 [⑥ 可观测性与告警](/openstack-tuning) 的规则

| 信号 | 建议 | 说明 |
| :--- | :--- | :--- |
| 实例内大包探测失败率 | 巡检 + 告警 | 直接反映 PMTUD 黑洞 |
| 租户网 `mtu` 与 underlay 计算值不符 | 配置漂移告警 | 慢变量，改配置后未更新网络属性会命中 |
| 出口方向 ICMP unreachable 被丢弃计数 | 观测项 | 定位 PMTUD 是否被拦 |
| TCP 重传率突增且集中在大包流量 | 告警 | MTU 黑洞的典型伴随信号 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| MTU 基线 | 可用默认 1500 + VXLAN 练手，故意制造黑洞验证定位流程 | 上 jumbo 前先算清开销并逐跳核对，变更走审批 |
| 改 MTU | 可直接 `network set --mtu` 并重启实例验证 | 需变更窗口；存量实例需评估 DHCP 重新获取 MTU 的业务影响 |
| ICMP 策略 | 可全放行便于排障 | 精确放行 PMTUD 所需类型，最小权限 |
| MSS clamping | 可临时验证效果 | 只作为过渡，根因仍要回到 MTU 配置 |
| 验证 | 单机大包 ping 即可 | 跨可用区、跨网络类型、IPv4/IPv6 双栈都要回归 |

> 📌 MTU 变更对**存量长连接**（数据库、对象存储大文件）影响最大，生产变更窗口内要 watching 业务侧错误率，不能只看 ping。

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
OpenStack 版本：____________   网络类型：□VXLAN □GRE □Geneve □VLAN □FLAT
涉及租户网络 UUID：____________   实例：____________   Overlay 外层：□IPv4 □IPv6

underlay 物理 MTU：________   封装开销：________   期望租户 MTU：________
openstack network show mtu：________   实例内 ip addr MTU：________
VLAN 透传：□是（实例侧再减 4） □否

最大不分片 payload 分界点：ping -M do -s ________ 通 / -s ________ 不通
ICMP Type 3 Code 4 是否放行：□是 □否   抓包是否见到 frag needed：□是 □否
根因分类：□underlay 未改 □配置未改 □网络 mtu 属性未更新 □DHCP/RA 未下发
          □静态覆盖 □ICMP 被拦 □jumbo 未端到端 □跨版本开销算错

处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否改 global_physnet_mtu / path_mtu：□是 □否   是否 network set --mtu：□是 □否
验证：□大包 ping 通 □SSH 不卡 □HTTPS 大文件完成 □大查询不超时 □业务确认
高危动作批准人：______
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **只 ping 小包就判定网络正常**：MTU 黑洞的特征就是小包通、大包挂，必须测大包。
2. **只改交换机 underlay MTU**：Neutron 只引用该值，`global_physnet_mtu` / `path_mtu` 不改等于没改。
3. **改配置不改网络 `mtu` 属性**：存量网络不会自动生效（需 `net-mtu-writable`）。
4. **照搬 VXLAN 50 字节开销到 GRE/Geneve/IPv6 外层**：算错 MTU，问题反复。
5. **忽略 VLAN 透传的额外 4 字节**：开了透传还按 1500 配实例，大包照样挂。
6. **防火墙丢 ICMP frag needed**：PMTUD 收敛不了，MTU 配得再对也偶发黑洞。
7. **实例内静态 MTU 覆盖 DHCP 下发**：网络侧 MTU 正确，实例仍按 1500 发包。
8. **单边开 jumbo frame**：端到端任一环没打通，反而制造更多黑洞。
9. **IPv6 子网 MTU 低于 1280**：触碰 IPv6 最小 MTU 硬约束， subnet 创建前就有官方警告。
10. **把 MSS clamping 当根治**：只是绕过，MTU 配置错仍会在其他路径上暴露。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| Neutron 仅引用底层物理网络 MTU 计算虚拟组件 MTU，默认假定 1500；改物理设备 MTU 需另配交换机/路由器 | Neutron《MTU considerations》 |
| `global_physnet_mtu`（neutron.conf）/ `path_mtu`、`physical_network_mtus`（ml2_conf.ini）的用途与三种物理网架构场景 | Neutron《MTU considerations》Case 1/2/3 |
| 9000 underlay + IPv4 VXLAN → 8950；IPv6 endpoint 再 +20 字节开销 | Neutron《MTU considerations》Jumbo frames |
| IPv4 MTU 由 DHCP agent 下发、IPv6 由 L3 agent 经 RA 下发，两者应一致；MTU<1280 需读 IPv6 警告 | Neutron《MTU considerations》VIFs 与 IPv6 configuration guide |
| VLAN 透传时客户机接口应减 4 字节（1500→1496） | Neutron《MTU considerations》vlan transparency |
| 调整 MTU 配置后需更新已有网络的 `mtu` 属性（支持 `net-mtu-writable` 扩展） | Neutron《MTU considerations》Note 与 API extension 说明 |

> 📌 **版本差异**：封装开销字节数、`global_physnet_mtu` / `path_mtu` 默认值、MTU 属性是否可写（`net-mtu-writable`）、RA/DHCP 下发行为在不同 Neutron 版本与不同 ML2 mechanism driver（OVS / Linuxbridge / OVN）之间差异较大。**本文只固化官方反复出现的机理、判据与高危边界，具体字节数、命令与默认值务必按当前集群版本查对应手册**；文中 50 字节开销来自官方示例，不代表所有版本/所有 Overlay 协议都适用，生产处置以厂商支持与对应版本官方文档为准。
