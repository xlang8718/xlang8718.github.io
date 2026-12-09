# ① OpenStack 总体架构与部署

> **本文是「OpenStack 技术架构」系列的第 ① 篇**：不再按运维生命周期展开，而是按照官方文档的组件划分，从控制面、数据面、底座依赖、节点角色和网络平面讲清 OpenStack 如何组织，并给出 Kolla-Ansible 多节点部署主线。
>
> 参考：[OpenStack 项目清单](https://docs.openstack.org/2025.2/projects.html) · [Kolla-Ansible 多节点部署](https://docs.openstack.org/kolla-ansible/2025.2/user/multinode.html) · [Nova 系统架构](https://docs.openstack.org/nova/latest/admin/architecture.html) · [Neutron 网络指南](https://docs.openstack.org/neutron/latest/admin/index.html) · [Cinder 块存储介绍](https://docs.openstack.org/cinder/latest/configuration/block-storage/block-storage-overview.html)
>
> 相关阅读：[② 计算虚拟化](/openstack-business) · [③ 存储架构](/openstack-daily-ops) · [④ 网络架构](/openstack-alerting) · [⑤ 编排与调度](/openstack-troubleshooting) · [⑥ 可观测性与告警](/openstack-tuning) · [⑦ 高可靠与故障域](/openstack-inspection)

---

## 1. 🧭 版本与依据边界

OpenStack 不是单个程序，而是由一组独立项目组成的 IaaS 云平台。官方按约 6 个月发布一个版本，命令、配置项、默认值和驱动支持都会随版本变化。本文以 2025.1 / 2025.2 官方主线为主，只固化跨版本稳定的架构与官方明确写出的流程。

> ⚠️ 具体取值以**当前集群所部署版本的官方手册**为准。厂商发行版（RHOSP、Canonical、Virtuozzo 等）可能改变默认后端、容器名、升级路径与网络驱动，不能直接把上游默认值套到生产环境。

---

## 2. 🧩 总体架构：控制面 + 数据面 + 可选服务

一次“创建云主机”的请求会穿过身份、计算、放置、镜像、网络、存储与底座依赖。理解这条链路，是后续模块化的前提。

```text
用户 / Horizon / CLI / SDK
        │
        ▼
   Keystone：认证、token、服务目录
        │
        ▼
   nova-api ──► nova-scheduler ──► Placement（资源库存与候选）
        │                              │
        │  Glance：镜像元数据           │  Neutron：port / 安全组 / DHCP
        │  Cinder：卷（可选）           │
        ▼                              ▼
   nova-conductor ──► nova-compute ──► libvirt/KVM
        ▲
        └── oslo.messaging(RabbitMQ) + SQL DB(MariaDB/Galera)
```

| 层次 | 核心组件 | 架构职责 |
| :--- | :--- | :--- |
| 身份与入口 | Keystone、Horizon、API 端点 | 认证、授权、服务发现、统一入口 |
| 控制面 | Nova API/scheduler/conductor、Neutron server、Placement、Glance API、Cinder API/scheduler | 接收请求、决策、编排、维护状态 |
| 数据面 | nova-compute、OVN/OVS、Cinder volume、Swift 存储进程 | 真正运行虚机、转发报文、落盘与复制 |
| 底座依赖 | RabbitMQ、MariaDB/Galera、Memcached、HAProxy/VIP | RPC、状态持久化、缓存、入口高可用 |
| 可选服务 | Heat、Aodh、Octavia、Ironic、Manila、Designate、Barbican | 编排、告警、负载均衡、裸金属、共享文件、DNS、密钥 |

> 📌 官方项目清单把 DevStack 归在贡献者工具，把 Kolla、OpenStack-Ansible 归在部署项目；生产部署通常选择 Kolla-Ansible、OpenStack-Ansible 或经过验证的厂商发行版。

---

## 3. 🖥️ 节点角色与网络平面

### 3.1 节点角色

| inventory 组 | 典型承载 | 架构含义 |
| :--- | :--- | :--- |
| `control` | Keystone、Glance API、Nova API、Neutron server、Placement、数据库、消息队列 | 控制面，通常 3 节点形成 HA |
| `network` | L3/DHCP/metadata agent 或 OVN 相关进程 | 南北向与租户网络的服务节点 |
| `compute` | nova-compute、L2 agent 或 OVN controller | 数据面主力，水平扩容重点 |
| `storage` | Cinder、Swift、Ceph 相关服务 | 持久化与对象存储 |
| `monitoring` | 遥测、日志与监控组件 | 可观测性平面 |

### 3.2 网络平面

| 平面 | 承载流量 | 设计要点 |
| :--- | :--- | :--- |
| 管理 / API | RPC、数据库、API、VIP | 主机名必须可解析；RabbitMQ 官方文档明确不建议依赖 IP |
| 租户 / Overlay | VXLAN/Geneve 封装后的东西向流量 | 关注 MTU、jumbo frame 与封装开销 |
| 外部 | Floating IP、南北向出公网 | 绑定独立物理网卡或明确标记的 provider 网络 |
| 存储 | Ceph / iSCSI / NFS / Swift 复制 | 与业务流量隔离，避免抖动传播 |

> ⚠️ 网络平面应在部署前定稿。API、存储、租户 Overlay 混跑虽然能“装起来”，但后期改网卡映射、MTU 和 VIP 的代价极高。

---

## 4. 📦 部署工具选型

| 工具 | 定位 | 适用 |
| :--- | :--- | :--- |
| Kolla-Ansible | 官方容器化部署项目 | 生产主流，本文示例 |
| OpenStack-Ansible | 官方 LXC/裸金属部署项目 | 生产可用 |
| DevStack | 贡献者一键开发环境 | 仅开发/测试，不上生产 |
| Charmed / Sunbeam / Kayobe | 发行版或场景化部署 | 按官方支持矩阵选择 |

---

## 5. 🚀 Kolla-Ansible 多节点部署主线

```bash
# 1) 准备配置与密码
sudo mkdir -p /etc/kolla
sudo cp -r /usr/share/kolla-ansible/etc_examples/kolla/* /etc/kolla/
sudo cp /usr/share/kolla-ansible/ansible/inventory/* .
kolla-genpwd

# 2) 编辑 globals.yml 与 multinode
#    关键键：openstack_release / network_interface / neutron_external_interface
#            api_interface / kolla_internal_vip_address / enable_haproxy
#            docker_registry / docker_registry_insecure

# 3) 引导目标主机（依赖、用户、Docker）
kolla-ansible -i ./multinode bootstrap-servers

# 4) 预检查 → 部署 → 校验
kolla-ansible -i ./multinode prechecks
kolla-ansible -i ./multinode deploy
kolla-ansible -i ./multinode validate-config

# 5) 生成管理员凭据
kolla-ansible -i ./multinode post-deploy
```

> ⚠️ `validate-config` 官方说明只能在**第一次部署之后**运行；`passwords.yml` 必须所有节点一致；RabbitMQ 集群节点必须能通过主机名互解析。

---

## 6. 🛡️ 高可用底座

| 组件 | 架构选择 | 关注点 |
| :--- | :--- | :--- |
| API 入口 | HAProxy + VIP | VIP 所在网卡、健康检查、证书 |
| 数据库 | MariaDB Galera | 仲裁、写性能、状态快照 |
| 消息 | RabbitMQ 镜像队列/ quorum queue（随版本） | 主机名解析、队列积压、磁盘告警 |
| 缓存 | Memcached | token 与缓存一致性 |
| 计算扩展 | Nova Cells v2 | cell0、数据库与消息队列隔离、主机发现 |
| 控制面服务 | 多实例无状态或主备 | API 可水平扩展，scheduler 多实例 |

---

## 7. 🧬 Cells v2 与首次纳管

```bash
# 全新安装的官方顺序（细节按当前版本 nova-manage 文档核对）
nova-manage cell_v2 list_cells
nova-manage cell_v2 create_cell --name <cell_name> --verbose
nova-manage cell_v2 discover_hosts --verbose

# 计算节点注册后确认
openstack compute service list --service nova-compute
openstack hypervisor list
```

> 📌 未启用自动发现时，每批新增计算节点都要重新执行 `discover_hosts`；也可在所有 scheduler 主机配置 `discover_hosts_in_cells_interval`，取值按版本与现场压测确定。

---

## 8. ✅ 架构验收清单

| 域 | 检查项 | 通过标准 |
| :--- | :--- | :--- |
| 身份 | `openstack token issue`、服务目录 | 能拿 token，endpoint 完整 |
| 控制面 | `openstack compute service list` 等 | State enabled / Status up |
| 放置 | resource provider 列表 | 计算节点已上报库存 |
| 网络 | agent / OVN 状态、DHCP、MTU | 与规划一致 |
| 存储 | Cinder backend、Glance 后端 | 后端可见、可创建卷/上传镜像 |
| 端到端 | 小规格实例 + 最小网络 + 密钥对 | 能创建、能登录、能删除 |

---

## 9. ⚠️ 常见坑

1. 把 DevStack 当生产部署工具。
2. RabbitMQ 节点只配 IP、不做主机名解析。
3. 忽略 Provider 网络与租户 Overlay 的 MTU 差异。
4. 多节点 `globals.yml` 或 `passwords.yml` 不一致。
5. 新增计算节点后忘记 `discover_hosts`，调度器看不到新容量。
6. 把厂商发行版默认值当成上游默认值。

---

## 10. 📚 官方依据

- [OpenStack 项目清单](https://docs.openstack.org/2025.2/projects.html)
- [Kolla-Ansible 多节点部署](https://docs.openstack.org/kolla-ansible/2025.2/user/multinode.html)
- [Nova System Architecture](https://docs.openstack.org/nova/latest/admin/architecture.html)
- [Nova Cells v2](https://docs.openstack.org/nova/latest/admin/cells.html)
- [Neutron Networking Guide](https://docs.openstack.org/neutron/latest/admin/index.html)
- [Cinder Block Storage Overview](https://docs.openstack.org/cinder/latest/configuration/block-storage/block-storage-overview.html)

---

## 整理说明

本文由原“① 集群部署与架构”按用户要求重组为**总体架构与部署**专题；原有七阶段编号仅作为系列顺序保留，内容不再按“业务对接/日常操作/故障处理”等运维步骤组织。后续专题分别深入计算虚拟化、存储、网络、编排、可观测性与高可靠。
