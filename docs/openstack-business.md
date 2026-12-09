# ② OpenStack 计算虚拟化架构

> **本文是「OpenStack 技术架构」系列的第 ② 篇**：从 Nova 系统架构出发，讲清 API、Scheduler、Conductor、Compute、Placement、Cells 与底层 KVM/libvirt 的关系，以及镜像、规格、实例生命周期和调度决策如何串成一条链。
>
> 参考：[Nova System Architecture](https://docs.openstack.org/nova/latest/admin/architecture.html) · [Nova Cells v2](https://docs.openstack.org/nova/latest/admin/cells.html) · [Nova Hypervisors](https://docs.openstack.org/nova/latest/admin/configuration/hypervisors.html) · [Placement API](https://docs.openstack.org/placement/latest/)
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [③ 存储架构](/openstack-daily-ops) · [④ 网络架构](/openstack-alerting) · [⑤ 编排与调度](/openstack-troubleshooting) · [⑥ 可观测性与告警](/openstack-tuning) · [⑦ 高可靠与故障域](/openstack-inspection)

---

## 1. 🧭 Nova 的核心设计

官方把 Nova 描述为一组通过 REST API 与 RPC 消息协作的服务：

- **API**：接收 HTTP 请求，读写数据库，必要时向其他服务发 RPC。
- **Scheduler**：决定实例落到哪个 host/cell。
- **Conductor**：协调 build/resize 等复杂流程，作为计算节点访问数据库的代理。
- **Compute**：运行在 hypervisor 所在主机，调用 libvirt 管理虚拟机。
- **Placement**：跟踪 resource provider 的 inventory 与 allocation。
- **DB / MQ**：SQL 数据库保存状态，oslo.messaging 承载 RPC。

```text
nova-api
   │ REST
   ├── nova-scheduler ──► Placement（库存与候选）
   ├── nova-conductor ──► DB / RPC 协调
   └── nova-compute ──► libvirt ──► KVM/QEMU ──► 实例
                         ▲
                         └── Neutron port / Cinder volume / Glance image
```

> 📌 官方明确：计算服务是主要例外——每个 hypervisor 上只运行一个对应进程；其他 Nova 组件通常可以多实例水平扩展。

---

## 2. 🧩 Cells v2：计算面分片

Cells v2 不是“多套 OpenStack”，而是把计算节点、数据库和消息队列按 cell 分片，以支撑大规模部署。

| 对象 | 作用 |
| :--- | :--- |
| cell0 | 调度失败或未落到具体 cell 的实例记录归属 |
| cell database | 每个 cell 自己的计算节点与实例数据库 |
| cell message queue | 每个 cell 自己的 RPC 通道 |
| top-level cell | API、scheduler、placement 等全局服务所在层 |
| host mapping | host 与 cell 的映射关系 |

```bash
# 查看 cell 与映射
nova-manage cell_v2 list_cells
nova-manage cell_v2 list_hosts

# 新节点纳管后执行发现
nova-manage cell_v2 discover_hosts --verbose
```

> ⚠️ 官方要求每批新增计算节点后都要重新发现；启用自动发现时，要在所有 scheduler 主机上配置 `discover_hosts_in_cells_interval`。

---

## 3. 🖥️ Hypervisor 与实例形态

Nova 通过 hypervisor 驱动管理虚拟机。官方开发主要围绕 KVM，生产常见组合是 **KVM + libvirt + QEMU**。

| 概念 | 架构含义 |
| :--- | :--- |
| image | Glance 中的模板镜像，通常是 qcow2/raw |
| flavor | vCPU、内存、根盘、临时盘等虚拟硬件模板 |
| root disk | 随实例生命周期存在；实例化到计算节点本地或 Ceph |
| ephemeral disk | flavor 定义的额外临时块设备，实例删除后消失 |
| boot from volume | 根盘放在 Cinder 卷上，实例删除后卷可保留 |
| snapshot | 实例镜像快照，通常落到 Glance |

```bash
# 查看规格、镜像与 hypervisor
openstack flavor list
openstack image list
openstack hypervisor list
openstack hypervisor show <hypervisor_id>
```

> 📌 官方明确：cloud-init 对临时盘的格式化与挂载是 guest 内行为，不是 OpenStack 机制；OpenStack 只提供 raw 块设备。

---

## 4. 🎯 调度链路：从请求到落点

```text
创建实例请求
  → Keystone 鉴权
  → nova-api 校验参数
  → Placement 提供 resource provider 库存
  → Scheduler 过滤（Filter）与打分（Weigher）
  → 选中 host / cell
  → Conductor 编排
  → Compute 调用 libvirt 创建域
  → Neutron 建 port，Cinder 挂卷，Glance 取镜像
```

| 阶段 | 关键对象 | 常见失败原因 |
| :--- | :--- | :--- |
| 鉴权 | project / user / role / catalog | endpoint 错误、token 失效 |
| 库存 | resource provider inventory | 上报缺失、分配比例不一致 |
| 过滤 | host aggregates、AZ、filters | 节点 disabled、网络 agent 不 alive |
| 打分 | weighers | 权重策略与预期不符 |
| 落地 | libvirt / 镜像 / 网络 / 卷 | 磁盘空间、镜像格式、port 创建失败 |

> ⚠️ `NoValidHost` 不是“没有机器”，而是**经过过滤后没有候选**。要从 scheduler 日志逐条看哪个 filter 拒绝了哪个节点，不能只看 hypervisor 列表。

---

## 5. ⚖️ 超配与资源分配

Nova 的 CPU/RAM/disk allocation ratio 决定调度时如何计算可用容量。官方从 Stein 起把 `cpu_allocation_ratio`、`ram_allocation_ratio`、`disk_allocation_ratio` 的默认值改为 `None`，以便由 Placement 记录的值为准。

| 资源 | 关注点 | 建议 |
| :--- | :--- | :--- |
| vCPU | 超卖比与业务 CPU 密集度相关 | 通用云主机可适度超配，数据库/低时延业务保守 |
| RAM | 超卖会触发宿主机 swap/OOM | 生产建议保留安全水位 |
| Disk | 根盘与临时盘是否薄置备 | 与 Ceph/LVM 后端能力联动 |
| NUMA / hugepage | 高性能场景 | 通过 flavor extra specs 与 host aggregate 配套 |

```bash
# 从 Placement 视角核对库存与分配（具体字段随版本）
openstack resource provider list
openstack resource provider inventory list <provider_uuid>
openstack resource provider allocation list <provider_uuid>
```

> ⚠️ 显式在配置里设置 `*_allocation_ratio` 会覆盖 Placement 中手工设置的值。不要“两边都调”，否则会出现可调度容量与预期不一致。

---

## 6. 🔄 实例生命周期

| 动作 | 架构路径 | 前提 |
| :--- | :--- | :--- |
| build | API → scheduler → conductor → compute | 镜像/规格/网络/库存 |
| resize | conductor 协调源与目标主机 | 目标主机有容量，镜像兼容 |
| cold migrate | 停机迁移 | 共享存储或可迁移根盘 |
| live migrate | 不停机迁移 | 共享存储、CPU 兼容、网络可达 |
| evacuate | 故障节点重建实例 | 共享文件系统是官方前提 |
| snapshot | 实例状态导出到 Glance | 实例状态与镜像后端兼容 |

```bash
# 常见操作入口
openstack server create --flavor <flavor> --image <image> --network <net> <name>
openstack server show <server>
openstack server migrate <server> --live <target_host>
openstack server evacuate <server>
openstack server image create --name <image_name> <server>
```

> ⚠️ 官方故障计算节点恢复文档强调：手工改库恢复附带有数据丢失与顺序风险，必须完整阅读并原样执行，不能增删步骤。

---

## 7. ⚠️ 常见坑

1. 把 flavor 当性能承诺，忽略宿主机实际争抢。
2. 调度失败只查 hypervisor，不查 Placement 与 scheduler 日志。
3. 新增节点后未做 host discovery。
4. 在大版本升级后直接沿用旧 allocation ratio 默认值。
5. 把 boot from volume 与普通临时根盘的删除语义混为一谈。
6. 跨 CPU 代际做热迁移而未核对 CPU 兼容能力。

---

## 8. 📚 官方依据

- [Nova System Architecture](https://docs.openstack.org/nova/latest/admin/architecture.html)
- [Nova Cells v2](https://docs.openstack.org/nova/latest/admin/cells.html)
- [Nova Hypervisor Configuration](https://docs.openstack.org/nova/latest/admin/configuration/hypervisors.html)
- [Nova Support Matrix](https://docs.openstack.org/nova/latest/user/support-matrix.html)
- [Placement Documentation](https://docs.openstack.org/placement/latest/)

---

## 整理说明

本文由原“② 业务对接规范”重组为**计算虚拟化架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 Nova、Placement、Cells、KVM/libvirt 与实例生命周期展开。
