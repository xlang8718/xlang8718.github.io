# ④ OpenStack 网络架构

> **本文是「OpenStack 技术架构」系列的第 ④ 篇**：从 Neutron 官方网络指南出发，讲清 network/subnet/port/router/security group/FIP 的对象模型，ML2/OVN、L2/L3、DVR、MTU、QoS、SR-IOV 的架构位置，以及一个报文如何穿过实例、OVS/OVN 与外部网络。
>
> 参考：[Neutron Networking Guide](https://docs.openstack.org/neutron/latest/admin/index.html) · [OVN Reference Architecture](https://docs.openstack.org/neutron/latest/admin/ovn/refarch/refarch.html) · [MTU Considerations](https://docs.openstack.org/neutron/latest/admin/config-mtu.html) · [Quality of Service](https://docs.openstack.org/neutron/latest/admin/config-qos.html)
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [② 计算虚拟化](/openstack-business) · [③ 存储架构](/openstack-daily-ops) · [⑤ 编排与调度](/openstack-troubleshooting) · [⑥ 可观测性与告警](/openstack-tuning) · [⑦ 高可靠与故障域](/openstack-inspection)

---

## 1. 🧭 Neutron 的对象模型

Neutron 把网络能力抽象成可 API 化的对象：

| 对象 | 含义 |
| :--- | :--- |
| network | 二层隔离域，可理解为虚拟交换机 |
| subnet | 三层 IP 地址段，绑定 DHCP、DNS、网关 |
| port | 虚拟网卡，连接实例与网络 |
| router | 跨子网路由与 SNAT/DNAT |
| security group | 实例端口级状态防火墙 |
| floating IP | 外部网络地址到实例固定地址的 DNAT/SNAT |
| QoS policy | 带宽/包速率策略 |
| trunk | 一个 port 承载多个 VLAN 子端口 |

```bash
# 基本对象视图
openstack network list
openstack subnet list
openstack port list
openstack router list
openstack security group list
openstack floating ip list
```

---

## 2. 🧩 L2 架构：ML2 与机制驱动

官方 Networking Guide 把基础网络、网络组件、Overlay 协议、namespace 与 NAT 分开讲。生产部署里最核心的是 **ML2 插件 + mechanism driver**：

| 机制 | 典型形态 | 架构位置 |
| :--- | :--- | :--- |
| ML2/OVS | OVS bridge + L2/L3 agent | 传统方案，agent 较多 |
| ML2/OVN | OVN NB/SB DB + ovn-controller | 官方主推的声明式网络栈 |
| SR-IOV | 直通 VF | 高性能，绕过虚拟交换 |
| macvtap | 直接桥接到物理接口 | 特定场景 |
| vendor driver | 厂商硬件/控制器 | 与硬件能力绑定 |

```text
Neutron server / ML2
        │
        ▼
  OVN Northbound DB
        │ ovn-northd
        ▼
  OVN Southbound DB
        │
        ▼
  ovn-controller（各计算/网络节点）
        │
        ▼
  OVS / Geneve / 物理网络
```

> 📌 OVN 官方参考架构把 NB DB（逻辑意图）、SB DB（下发后的逻辑流）与 ovn-controller（节点本地实现）分层。排障时要分清“Neutron API 对象是否正确”和“OVN/OVS 是否真的下发”。

---

## 3. 🌐 Provider 网络与 Tenant 网络

| 类型 | 谁创建 | 典型 VLAN/Overlay | 用途 |
| :--- | :--- | :--- | :--- |
| Provider network | 管理员 | VLAN / flat | 直接对接物理网络，常作外部网络 |
| Tenant/self-service network | 租户 | VXLAN / Geneve | 租户隔离的东西向网络 |
| Routed provider network | 管理员 | 三层可达 VLAN | 避免所有 provider 网络二层拉伸 |

```bash
# 创建租户网络与子网（示例参数按现场规划）
openstack network create <tenant_net>
openstack subnet create --network <tenant_net> --subnet-range <cidr> <subnet>
openstack router create <router>
openstack router add subnet <router> <subnet>
```

---

## 4. 🔁 L3、DVR 与 NAT

| 能力 | 架构含义 |
| :--- | :--- |
| SNAT | 租户私网访问外网，通常在 gateway 节点/分布式网关 |
| DNAT | Floating IP 到固定 IP 的映射 |
| DVR | 分布式虚拟路由，东西向与部分南北向流量就近转发 |
| L3 HA | 通过 VRRP 等机制保障网关高可用 |
| metadata service | 实例获取 cloud-init 元数据，DHCP 或 agent 路径随驱动而异 |

> ⚠️ `openstack network list` 里看到 router 不代表流量路径一定正确。要核对 network node / OVN gateway chassis、external network、物理上游路由与防火墙规则。

---

## 5. 📏 MTU：最隐蔽的网络问题

官方《MTU 考虑事项》把 MTU 分成多个层次：

| 层次 | 关注点 |
| :--- | :--- |
| 物理网络 path MTU | 底层交换机/路由器是否支持 jumbo frame |
| `global_physnet_mtu` | Neutron 对物理网络 MTU 的全局认知 |
| `path_mtu` / `physical_network_mtus` | ML2 的隧道与 provider 网络 MTU |
| guest MTU | DHCP IPv4 / RA IPv6 下发给实例 |

```bash
# 查看实例内 MTU 与路径 MTU（Linux guest 示例）
ip link show
ping -M do -s <payload_size> <destination>
```

> ⚠️ Overlay 封装会消耗报文头空间。物理网络 MTU 不足且 guest MTU 未相应降低时，会出现“小包通、大包不通、TCP 建连成功但传输卡住”的黑洞现象。

---

## 6. 🛡️ 安全组、QoS 与高性能网络

| 能力 | 架构位置 | 适用场景 |
| :--- | :--- | :--- |
| Security group | 端口级状态防火墙 | 东西向最小开放 |
| QoS bandwidth/pps | Neutron QoS policy + 后端驱动 | 限速与最低保障 |
| SR-IOV | PCI VF 直通 | 低延迟、高吞吐 |
| OVS hardware offload | OVS 流表卸载到网卡 | 高性能虚拟交换 |
| trunk port | 802.1Q 子端口 | 虚机内多 VLAN 场景 |

```bash
# QoS 与安全组视图
openstack network qos policy list
openstack security group rule list <sg>
openstack port show <port>
```

---

## 7. 🔎 报文路径速查

```text
实例 eth0
  → linuxbridge / OVS br-int
  → Geneve/VXLAN 封装（租户网络）
  → 物理 underlay 网络
  → 网络节点/OVN gateway 解封装
  → router/SNAT/DNAT
  → external network → 上游网络
```

排障顺序：

1. port 是否 ACTIVE、是否绑定正确 host。
2. 安全组是否放行业务流量与 ICMP。
3. DHCP/RA 下发的地址与 MTU 是否正确。
4. OVN logical flow / OVS flow 是否存在。
5. 物理网络 VLAN、trunk、MTU 是否一致。
6. Floating IP 的 DNAT/SNAT 是否落到正确网关。

---

## 8. ⚠️ 常见坑

1. 只用 `openstack network list` 判断网络健康。
2. 忽略 Overlay 封装造成 MTU 下降。
3. 安全组全开导致故障域扩大。
4. Provider 网络与租户网络混用同一物理网卡却未规划 VLAN。
5. SR-IOV 与热迁移、安全组能力混用而未核对驱动支持矩阵。
6. OVN NB/SB 状态不一致时，只重启 Neutron server。

---

## 9. 📚 官方依据

- [Neutron Networking Guide](https://docs.openstack.org/neutron/latest/admin/index.html)
- [OVN Reference Architecture](https://docs.openstack.org/neutron/latest/admin/ovn/refarch/refarch.html)
- [MTU Considerations](https://docs.openstack.org/neutron/latest/admin/config-mtu.html)
- [Quality of Service](https://docs.openstack.org/neutron/latest/admin/config-qos.html)
- [SR-IOV Configuration](https://docs.openstack.org/neutron/latest/admin/config-sriov.html)

---

## 整理说明

本文由原“④ 监控告警建设”重组为**网络架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 Neutron 对象模型、ML2/OVN、L2/L3、MTU、QoS 与数据路径展开。
