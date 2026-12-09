# ③ OpenStack 存储架构

> **本文是「OpenStack 技术架构」系列的第 ③ 篇**：从官方文档的存储分类出发，讲清临时盘、Glance 镜像、Cinder 块存储、Swift 对象存储与可选共享存储的边界，以及 Cinder 的 API / Scheduler / Volume / Backup 组件、后端驱动和数据路径。
>
> 参考：[Introduction to the Block Storage service](https://docs.openstack.org/cinder/latest/configuration/block-storage/block-storage-overview.html) · [Glance 文档](https://docs.openstack.org/glance/latest/) · [Swift 文档](https://docs.openstack.org/swift/latest/) · [Nova System Architecture — Block storage](https://docs.openstack.org/nova/latest/admin/architecture.html#block-storage)
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [② 计算虚拟化](/openstack-business) · [④ 网络架构](/openstack-alerting) · [⑤ 编排与调度](/openstack-troubleshooting) · [⑥ 可观测性与告警](/openstack-tuning) · [⑦ 高可靠与故障域](/openstack-inspection)

---

## 1. 🧭 OpenStack 的存储分类

OpenStack 中“磁盘”不是一个概念，而是几类生命周期完全不同的资源：

| 类型 | 服务对象 | 生命周期 | 典型后端 |
| :--- | :--- | :--- | :--- |
| root disk | 实例根盘 | 随实例创建/删除 | 本地文件、Ceph RBD |
| ephemeral disk | 临时数据盘 | 随实例创建/删除 | 本地文件、Ceph RBD |
| Glance image | 镜像模板 | 独立管理 | file、Ceph、Swift |
| Cinder volume | 持久化块设备 | 独立于实例 | LVM、Ceph RBD、iSCSI、FC、NVMe-oF |
| Cinder backup | 卷备份 | 独立归档 | Ceph、NFS、S3、Swift |
| Swift object | 对象存储 | 独立管理 | 普通硬盘/SSD 集群 |
| Manila share | 共享文件（可选） | 独立管理 | NFS、CIFS 等 |

> ⚠️ Nova 官方区分“Nova 自管块存储”和“Cinder 托管块存储”。只有 Cinder 提供跨实例生命周期的持久卷；多挂载还需要底层 NFS/CIFS/集群文件系统支持，OpenStack 本身不提供这些文件系统能力。

---

## 2. 🧩 Cinder 组件架构

```text
用户 / Nova / Horizon
        │
        ▼
   cinder-api ──► cinder-scheduler ──► cinder-volume ──► 后端存储设备
        │                                  │
        └──────────────► DB / MQ ◄──────────┘
                              ▲
                         cinder-backup ──► 对象/文件备份后端
```

| 组件 | 官方职责 |
| :--- | :--- |
| `cinder-api` | WSGI 入口，认证并路由请求 |
| `cinder-scheduler` | 过滤与权重选择后端；默认 Filter Scheduler |
| `cinder-volume` | 管理具体后端设备，创建/删除/挂载卷 |
| `cinder-backup` | 把卷备份到 Ceph、NFS、S3、Swift 等 |

> 📌 官方说明：筛选默认考虑 Availability Zone、Capacity、Capabilities，随后按 Capacity 等权重选择最佳后端。生产上应通过 **volume type + extra specs** 把业务引到正确后端，而不是靠运气。

---

## 3. 💽 后端与卷类型

| 后端形态 | 优点 | 关注点 |
| :--- | :--- | :--- |
| LVM（默认） | 简单，适合 PoC | 本地盘故障域，容量与快照能力有限 |
| Ceph RBD | 薄置备、快照、克隆、多挂载基础 | 集群健康、pool 配额、RBD cache |
| iSCSI / FC / NVMe-oF | 对接传统阵列 | 多路径、transport、阵列驱动兼容性 |
| NFS / 文件型驱动 | 部署简单 | 锁、权限与性能特征 |
| 厂商驱动 | 对接专有能力 | 驱动版本与 OpenStack 版本匹配 |

```bash
# 查看后端与卷类型
openstack volume service list
openstack volume type list
openstack volume type show <volume_type>

# 创建卷与快照
openstack volume create --size <size> --type <type> <name>
openstack volume snapshot create --volume <volume> <snapshot_name>
openstack volume backup create --name <backup_name> <volume>
```

---

## 4. 🔄 数据路径：镜像、根盘与卷

### 4.1 镜像启动

```text
Glance image metadata
   → nova-compute 下载/缓存镜像
   → 创建 root disk（本地或 Ceph）
   → libvirt 启动实例
```

### 4.2 Boot from Volume

```text
Cinder volume（bootable）
   → nova-compute 通过 iSCSI/FC/RBD/NVMe-oF 连接
   → libvirt 以卷为根盘启动
   → 实例删除后卷仍可保留
```

### 4.3 数据卷挂载

```text
cinder-api → scheduler → volume 后端创建卷
   → Nova/Cinder 建立连接
   → hypervisor 映射为块设备
   → guest 内分区/格式化/挂载
```

> ⚠️ 快照是某一时刻的只读副本；备份是归档到对象/文件存储的副本。两者不能互相替代，也不能替代异地容灾。

---

## 5. 🖼️ Glance 与 Swift 的边界

| 服务 | 存的是什么 | 访问方式 | 设计关注 |
| :--- | :--- | :--- | :--- |
| Glance | 虚拟机镜像与元数据 | 镜像 API | 后端、格式转换、缓存一致性 |
| Swift | 对象（容器、对象、元数据） | 对象 API | ring、副本、一致性、容量 |
| Cinder | 块设备 | 块存储 API | 后端、卷状态、多附件、快照/备份 |

```bash
# 镜像生命周期
openstack image create --file <image_file> --disk-format qcow2 --container-format bare <name>
openstack image list
openstack image show <image>
openstack image delete <image>
```

> 📌 镜像格式、容器格式与后端能力必须匹配。常见错误是把 qcow2 与 raw 混用、在不支持快照的后端上做快照，或把 Glance 当通用对象存储使用。

---

## 6. 🧭 容量与故障域设计

| 维度 | 建议 |
| :--- | :--- |
| 控制面 | API/scheduler 多实例；数据库与 MQ 独立高可用 |
| 存储后端 | 至少区分 performance / capacity 两类 volume type |
| 故障域 | Cinder backend 与 Ceph pool 不要跨站点强耦合 |
| 配额 | 按 project 限制卷数量、快照数量与总容量 |
| 备份 | 定期验证可恢复性，而非只看任务成功 |
| 删除语义 | 区分卷删除、快照删除、备份删除与实例删除 |

---

## 7. ⚠️ 常见坑

1. 把临时盘当持久盘，实例重建后数据丢失。
2. Cinder 卷状态卡在 `creating`/`attaching` 时直接改数据库。
3. 未配置多路径就使用 FC/iSCSI 后端。
4. 快照与备份混为一谈。
5. Glance 后端与计算节点镜像缓存不一致。
6. 把所有业务都指向同一个 volume type，无法做容量隔离。

---

## 8. 📚 官方依据

- [Cinder Block Storage Overview](https://docs.openstack.org/cinder/latest/configuration/block-storage/block-storage-overview.html)
- [Nova System Architecture — Block storage](https://docs.openstack.org/nova/latest/admin/architecture.html#block-storage)
- [Glance Documentation](https://docs.openstack.org/glance/latest/)
- [Swift Documentation](https://docs.openstack.org/swift/latest/)

---

## 整理说明

本文由原“③ 日常操作速查”重组为**存储架构**专题；保留 URL 以避免站内链接失效，内容改为围绕存储分类、Cinder 组件、后端驱动、数据路径和故障域展开。
