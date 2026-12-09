# ⑦ OpenStack 高可靠与故障域设计

> **本文是「OpenStack 技术架构」系列的第 ⑦ 篇**：不再按“日/周/月巡检”组织，而是从架构视角讲清控制面高可用、消息与数据库底座、Cells 故障域、网络多活与存储故障域，并给出故障场景矩阵与恢复边界。
>
> 参考：[Nova Cells v2](https://docs.openstack.org/nova/latest/admin/cells.html) · [Nova 从故障计算节点恢复](https://docs.openstack.org/nova/latest/admin/node-down.html) · [Kolla-Ansible 多节点部署](https://docs.openstack.org/kolla-ansible/2025.2/user/multinode.html) · [Neutron OVN Reference Architecture](https://docs.openstack.org/neutron/latest/admin/ovn/refarch/refarch.html)
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [② 计算虚拟化](/openstack-business) · [③ 存储架构](/openstack-daily-ops) · [④ 网络架构](/openstack-alerting) · [⑤ 编排与调度](/openstack-troubleshooting) · [⑥ 可观测性与告警](/openstack-tuning)

---

## 1. 🧭 高可靠不是“所有组件都做主备”

OpenStack 的高可靠设计要按组件语义分层：

| 组件类型 | 典型策略 | 说明 |
| :--- | :--- | :--- |
| 无状态 API | 多实例 + VIP/HAProxy | Keystone、Nova API、Neutron server、Glance API |
| 有状态控制数据 | 集群 quorum | MariaDB/Galera、RabbitMQ、etcd（若启用） |
| 调度器 | 多实例 | 同时工作，靠 DB/MQ 协调 |
| 计算节点 | 故障域分片 | Cells/AZ/aggregate，配合 evacuate |
| 网络节点 | HA 网关/DVR/OVN chassis | 网关与 DHCP 高可用 |
| 存储后端 | 后端自身 HA | Ceph、阵列多控、Swift 副本 |

> ⚠️ API 前面加 VIP 不等于数据库和消息队列高可用。控制面最常见的雪崩路径是 DB/MQ 故障 → API 超时 → 重试风暴 → 更大范围不可用。

---

## 2. 🗄️ 数据库与消息队列底座

| 底座 | 架构关注 | 失效表现 |
| :--- | :--- | :--- |
| MariaDB/Galera | 写吞吐、仲裁、节点同步 | API 写入失败、服务状态不一致 |
| RabbitMQ | 主机名解析、镜像/quorum queue、磁盘水位 | RPC 超时、任务卡住 |
| Memcached | token/缓存 | 认证变慢或失败 |
| HAProxy/VIP | 健康检查、连接数 | 入口整体不可用 |

```bash
# 底座健康入口（按当前版本与部署方式调整）
openstack compute service list
openstack network agent list
openstack volume service list

# 容器化部署常见底座容器视图
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E 'mariadb|rabbitmq|haproxy|memcached'
```

---

## 3. 🧬 Cells 与可用区

| 概念 | 作用 | 建议 |
| :--- | :--- | :--- |
| Cell | 计算节点数据库与 MQ 分片 | 大集群按 cell 隔离爆炸半径 |
| Availability Zone | 用户对故障域的显式选择 | 跨机房/供电域划分 AZ |
| Host aggregate | 调度元数据分组 | 按硬件能力、license、性能档分组 |
| Anti-affinity policy | 实例分散 | 业务集群跨 host 分布 |

```bash
# 故障域视图
openstack availability zone list
openstack aggregate list
openstack hypervisor list
nova-manage cell_v2 list_cells
```

> 📌 官方 Cells v2 文档强调每个部署至少一个 cell，且新增计算节点需要主机发现。Cells 不是备份机制，而是容量与故障域隔离机制。

---

## 4. 🌐 网络高可用

| 层次 | 架构选择 |
| :--- | :--- |
| L2 | ML2/OVN 多节点、OVS 高可用 |
| L3 | DVR 或 L3 HA，避免单网关 |
| DHCP | 多 DHCP agent 或 OVN 原生 DHCP |
| 外部网络 | Provider 网络多上联、物理网关冗余 |
| 元数据 | 元数据服务或 config drive 冗余 |

> ⚠️ OVN 环境中，Neutron API 正常不代表 OVN SB DB 与 ovn-controller 正常。网关 chassis、 logical flow 与物理路由都要核对。

---

## 5. 💽 存储故障域

| 存储层 | 故障域设计 |
| :--- | :--- |
| Glance | 镜像后端多副本；计算节点缓存可重建 |
| Cinder | volume type 映射不同后端；快照与备份分层 |
| Boot from volume | 根盘独立于实例生命周期 |
| Swift | ring 副本与区域分布 |
| Ceph | pool、CRUSH map、副本/纠删码策略 |

```bash
# 架构视图
openstack volume service list
openstack volume type list
openstack backup list
openstack image list --status active
```

> ⚠️ Cinder 卷“挂不上”可能是后端不可达，也可能是 hypervisor 到存储的多路径/协议问题。不要绕过 API 直接改数据库状态。

---

## 6. 🧯 故障场景矩阵

| 场景 | 影响面 | 架构处置 |
| :--- | :--- | :--- |
| 单 API 节点宕机 | 无或轻微 | VIP 摘除，其他 API 继续服务 |
| Galera 节点不足 | 写入不可用 | 恢复 quorum，禁止盲目强推 |
| RabbitMQ 单节点故障 | RPC 延迟/超时 | 恢复镜像/quorum 队列，清理积压 |
| 计算节点宕机 | 其上实例不可用 | 共享存储前提下 evacuate |
| 网络节点宕机 | 南北向网关/DHCP | L3 HA/DVR/多 DHCP 接管 |
| Cinder 后端故障 | 新卷与挂载失败 | 故障转移后端，恢复后再对账 |
| 控制面整体不可用 | 全平台写操作停止 | 按官方恢复流程，先在备份版本内恢复 |

> ⚠️ 官方故障计算节点恢复文档说明：手工改库恢复存在数据丢失风险，必须完整阅读、原样执行，且需要共享文件系统作为 evacuate 前提。

---

## 7. 🔁 备份与恢复边界

| 对象 | 备份重点 | 恢复验证 |
| :--- | :--- | :--- |
| 各服务数据库 | 定期全备 + binlog/增量 | 恢复到隔离环境并校验一致性 |
| Keystone Fernet key | 多节点同步与安全保管 | token 可验证 |
| Cinder 卷 | 快照 + 备份到独立后端 | 实际挂载并校验数据 |
| Glance 镜像 | 后端多副本 | 可下载、格式正确 |
| 配置 | `globals.yml`、inventory、policy、配置模板 | 可重建同版本环境 |
| 证书 | 内部/公开证书链 | 过期时间与服务信任 |

---

## 8. ✅ 架构级检查清单

- [ ] API、数据库、MQ、缓存、VIP 均有冗余。
- [ ] 计算节点按 cell/AZ/aggregate 划分故障域。
- [ ] 网络网关与 DHCP 不做单点。
- [ ] volume type 与后端故障域一一对应。
- [ ] 实例反亲和策略用于关键业务。
- [ ] 备份可恢复，而非仅“任务成功”。
- [ ] 告警能覆盖底座、控制面、资源面与容量面。
- [ ] 恢复手册明确版本边界与破坏性步骤。

---

## 9. ⚠️ 常见坑

1. 只做 API 负载均衡，不做 DB/MQ 高可用。
2. 跨机房拉伸二层网络导致故障域扩大。
3. 所有卷使用同一个 Cinder backend。
4. 把 cell 当备份，把快照当容灾。
5. 未验证备份可恢复性。
6. 恢复时跨版本混用配置与数据库结构。

---

## 10. 📚 官方依据

- [Nova Cells v2](https://docs.openstack.org/nova/latest/admin/cells.html)
- [Nova 从故障计算节点恢复](https://docs.openstack.org/nova/latest/admin/node-down.html)
- [Kolla-Ansible 多节点部署](https://docs.openstack.org/kolla-ansible/2025.2/user/multinode.html)
- [OVN Reference Architecture](https://docs.openstack.org/neutron/latest/admin/ovn/refarch/refarch.html)
- [Cinder Block Storage Overview](https://docs.openstack.org/cinder/latest/configuration/block-storage/block-storage-overview.html)

---

## 整理说明

本文由原“⑦ 巡检工作清单”重组为**高可靠与故障域设计**专题；保留 URL 以避免站内链接失效，内容改为围绕控制面 HA、底座、Cells/AZ、网络与存储故障域展开。
