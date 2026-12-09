# ⑤ OpenStack 编排与调度架构

> **本文是「OpenStack 技术架构」系列的第 ⑤ 篇**：把 Heat 模板编排、Nova Scheduler 的 Filter/Weigher、Placement 库存与 Cells 分片放在一张图里讲清——OpenStack 如何把“用户声明的资源”变成“具体 host/cell 上的实例与资源”。
>
> 参考：[Heat 文档](https://docs.openstack.org/heat/latest/) · [HOT Template Guide](https://docs.openstack.org/heat/latest/template_guide/hot_guide.html) · [Nova Scheduler 配置](https://docs.openstack.org/nova/latest/admin/configuration/schedulers.html) · [Placement API](https://docs.openstack.org/placement/latest/)
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [② 计算虚拟化](/openstack-business) · [③ 存储架构](/openstack-daily-ops) · [④ 网络架构](/openstack-alerting) · [⑥ 可观测性与告警](/openstack-tuning) · [⑦ 高可靠与故障域](/openstack-inspection)

---

## 1. 🧭 编排与调度不是一回事

| 层次 | 负责什么 | 核心组件 |
| :--- | :--- | :--- |
| 编排 | 把一组资源按依赖创建、更新、删除 | Heat engine、模板、stack |
| 调度 | 为新资源选择合适的位置 | Nova scheduler、Placement、filters/weighers |
| 配额 | 限制 project 可用资源 | Nova/Neutron/Cinder quota |
| 状态一致性 | 保存资源关系与分配记录 | SQL DB、Placement allocations |

一个典型 Heat 栈会同时调用 Nova、Neutron、Cinder、Glance，而 Nova 内部再完成 compute host 的选择。

```text
HOT 模板
   │
   ▼
heat-api → heat-engine
   │
   ├── Nova：server
   ├── Neutron：network / subnet / router / port
   ├── Cinder：volume
   └── Glance：image 引用
              │
              ▼
       nova-scheduler → Placement → host/cell
```

---

## 2. 🧩 Heat 的核心对象

| 对象 | 含义 |
| :--- | :--- |
| template | HOT 或 CFN 格式的资源声明 |
| stack | 模板的一次实例化，包含资源、参数、输出与状态 |
| resource | 具体云资源，如 `OS::Nova::Server` |
| parameter | 创建/更新时传入的值 |
| output | 栈创建完成后暴露的结果 |
| rollback | 创建/更新失败时的回滚策略 |

```yaml
heat_template_version: 2021-04-16
description: Minimal server example
parameters:
  image:
    type: string
  flavor:
    type: string
  network:
    type: string
resources:
  server:
    type: OS::Nova::Server
    properties:
      image: { get_param: image }
      flavor: { get_param: flavor }
      networks:
        - network: { get_param: network }
outputs:
  server_ip:
    value: { get_attr: [server, first_address] }
```

> ⚠️ VitePress 基于 Vue，代码块外的裸双花括号会被模板解析；本文所有模板表达式都放在代码块或行内代码中。

---

## 3. 🎯 Nova Scheduler：Filter 与 Weigher

官方把调度拆成两步：

1. **Filtering**：过滤掉不满足条件的 host。
2. **Weighing**：对剩余 host 打分，选最高分。

| 类别 | 典型依据 |
| :--- | :--- |
| Availability Zone / Aggregate | 业务分区、硬件特性、许可 |
| Resource filter | vCPU/RAM/Disk 与超配比例 |
| Placement filter | resource provider inventory 与 traits |
| Image properties | 镜像架构、CPU 特性 |
| Network agility | 网络节点可达性 |
| Affinity / Anti-affinity | 实例反亲和策略 |

```bash
# 查看调度相关服务与资源
openstack compute service list --service nova-scheduler
openstack resource provider list
openstack resource provider inventory list <provider_uuid>
openstack resource provider allocation list <provider_uuid>
```

> ⚠️ `NoValidHost` 表示所有候选 host 都被过滤掉。应从 scheduler 日志逐条确认拒绝原因，而不是只看 hypervisor 是否 up。

---

## 4. 🧭 Placement：库存、分配与 Trait

Placement 把计算节点的资源建模为 resource provider，并记录：

- **inventory**：总容量与保留容量。
- **allocation**：已分配给实例的资源。
- **trait**：节点能力标签，如 CPU 特性、设备类型。
- **aggregate/association**：与 aggregate 的关联关系。

```text
Compute node
  └── Resource provider
        ├── inventory: VCPU / MEMORY_MB / DISK_GB
        ├── allocations: instance A/B/C
        └── traits: HW_CPU_X86_VMX, CEPH ...
```

> 📌 Nova 官方规格说明：显式配置 allocation ratio 会覆盖 Placement 中的手工设置。做容量治理时，必须明确“以配置为准”还是“以 Placement 为准”。

---

## 5. 🔄 一次编排请求的完整链路

```text
用户提交 Heat 模板
  → heat-engine 解析依赖
  → Keystone 取 token / catalog
  → Neutron 创建 network/subnet/port
  → Glance 校验 image
  → Cinder 创建 volume（可选）
  → Nova API 创建 server
  → Placement 匹配 resource provider
  → Scheduler 过滤 + 打分
  → Conductor 编排到目标 cell
  → Compute 调用 libvirt 落地
  → Heat 等待资源 ACTIVE 并输出
```

| 失败位置 | 典型现象 | 取证重点 |
| :--- | :--- | :--- |
| 模板 | stack `CREATE_FAILED` | `stack show` 与 events |
| 身份 | 401/403 | endpoint、role、project |
| 配额 | quota exceeded | 对应服务 quota |
| 调度 | `NoValidHost` | Placement + scheduler 日志 |
| 网络 | port 创建失败 | Neutron 日志与 agent/OVN 状态 |
| 存储 | volume attaching 卡住 | Cinder backend 与连接路径 |
| 计算 | instance ERROR | nova-compute 与 libvirt 日志 |

```bash
# Heat 排障
openstack stack list
openstack stack show <stack>
openstack stack event list <stack>
openstack stack resource list <stack>
```

---

## 6. 📈 自动伸缩与告警联动

OpenStack 的自动伸缩通常涉及 Heat autoscaling、Ceilometer/Gnocchi 指标与 Aodh 告警。不同发行版对该能力的支持与默认启用情况不同，生产上应核对当前版本的 Heat/Aodh 文档。

| 组件 | 角色 |
| :--- | :--- |
| Heat | 定义 scaling group 与 policy |
| Ceilometer | 采集指标 |
| Gnocchi | 存储时序数据 |
| Aodh | 根据阈值触发告警 |
| Heat engine | 收到告警后扩缩容 |

> ⚠️ 自动伸缩不是“即可用”：指标粒度、告警粒度与归档策略必须匹配，否则会出现告警不触发或反复震荡。

---

## 7. ⚠️ 常见坑

1. 把 Heat 当作“批量脚本”，不做资源依赖与回滚设计。
2. 模板里硬编码镜像/网络 ID，环境迁移即失败。
3. 调度失败只查 compute，不查 Placement。
4. quota 与 capacity 混为一谈。
5. 自动伸缩阈值只看 CPU，不看队列/业务指标。
6. stack 删除后遗留 port、volume 等资源。

---

## 8. 📚 官方依据

- [Heat Documentation](https://docs.openstack.org/heat/latest/)
- [HOT Template Guide](https://docs.openstack.org/heat/latest/template_guide/hot_guide.html)
- [Nova Scheduler Configuration](https://docs.openstack.org/nova/latest/admin/configuration/schedulers.html)
- [Placement Documentation](https://docs.openstack.org/placement/latest/)
- [Aodh Telemetry Alarms](https://docs.openstack.org/aodh/latest/admin/telemetry-alarms.html)

---

## 整理说明

本文由原“⑤ 故障处理手册”重组为**编排与调度架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 Heat、Placement、Nova Scheduler 与资源交付链路展开。
