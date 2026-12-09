# ⑥ OpenStack 可观测性与告警架构

> **本文是「OpenStack 技术架构」系列的第 ⑥ 篇**：从官方文档的遥测栈（Ceilometer → Gnocchi → Aodh）与 Prometheus exporter 两条路径出发，讲清 OpenStack 的指标、告警、日志与服务健康信号该如何分层建设。
>
> 参考：[Aodh Telemetry Alarms](https://docs.openstack.org/aodh/2025.2/admin/telemetry-alarms.html) · [Ceilometer 文档](https://docs.openstack.org/ceilometer/latest/) · [Gnocchi 文档](https://docs.openstack.org/gnocchi/latest/) · [openstack-exporter](https://github.com/openstack-exporter/openstack-exporter)
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [② 计算虚拟化](/openstack-business) · [③ 存储架构](/openstack-daily-ops) · [④ 网络架构](/openstack-alerting) · [⑤ 编排与调度](/openstack-troubleshooting) · [⑦ 高可靠与故障域](/openstack-inspection)

---

## 1. 🧭 四层可观测性模型

| 层次 | 关注对象 | 典型信号 |
| :--- | :--- | :--- |
| 基础设施层 | 主机、网卡、磁盘、MQ、DB | CPU、内存、磁盘、延迟、队列、连接数 |
| 服务组件层 | Nova/Neutron/Cinder/Keystone | API 可用性、错误率、agent alive、RPC 积压 |
| 资源供给层 | Placement、Cells、quota | inventory、allocation、NoValidHost、容量水位 |
| 业务层 | project、实例、卷、FIP | 实例状态、卷状态、网络连通、租户配额 |

> ⚠️ 监控 OpenStack 不能只看“服务进程活着”。`nova-compute` up 但 Placement 库存为 0、Neutron agent alive 但 DHCP 不工作，都是常见的“假健康”。

---

## 2. 📡 官方遥测栈

OpenStack 官方遥测链路通常由三部分组成：

```text
Ceilometer（采集）
   ├── 通知型：监听各服务 notification
   └── 轮询型：定期拉取指标
        │
        ▼
   Gnocchi（时序存储与归档策略）
        │
        ▼
   Aodh（告警评估与通知）
```

| 组件 | 职责 | 关键边界 |
| :--- | :--- | :--- |
| Ceilometer | 采集与发布 sample/event | 轮询粒度影响开销 |
| Gnocchi | 归档策略、聚合与查询 | alarm 的 granularity 必须匹配归档策略 |
| Aodh | 评估告警规则，触发通知 | 官方状态：ok / alarm / insufficient data |

```bash
# Gnocchi 归档策略与 Aodh 告警
openstack archive policy list
openstack alarm list
openstack alarm show <alarm_id>
```

> 📌 Aodh 官方说明：告警默认每分钟评估一次；告警粒度若与 Gnocchi 归档策略不匹配，会出现 `insufficient data`，而不是“没有异常”。

---

## 3. 📊 Prometheus 路径

很多生产环境会把 OpenStack API 健康、资源状态与底座指标统一接入 Prometheus：

| 数据源 | 关注点 |
| :--- | :--- |
| openstack-exporter | API 可用性与资源状态 |
| node_exporter | 主机资源 |
| RabbitMQ exporter | 队列、消息速率、连接 |
| mysqld_exporter | Galera 状态与复制延迟 |
| 自定义脚本 | 业务侧拨测、端到端建机 |

```text
Prometheus
   ├── openstack-exporter → Keystone/Nova/Neutron/Cinder API
   ├── node_exporter → 主机
   ├── rabbitmq_exporter → MQ
   ├── mysqld_exporter → DB
   └── blackbox_exporter → 外部 API/浏览器入口
        │
        ▼
   Alertmanager → 通知渠道
```

> ⚠️ exporter 只暴露它拿到的状态，不能替代对数据库、MQ、Placement 与底层存储的直接监控。

---

## 4. 🚨 告警规则清单

| 层级 | 规则 | 级别 |
| :--- | :--- | :--- |
| 入口 | API 5xx 持续、认证失败率突增 | P1 |
| 控制面 | compute/neutron/cinder service down | P1 |
| MQ | 队列积压、消费者为 0、节点离线 | P1 |
| DB | Galera 节点数不足、写延迟高 | P1 |
| 计算 | hypervisor down、实例 ERROR 增多 | P2 |
| 网络 | agent down、DHCP 失败、MTU 不一致 | P2 |
| 存储 | Cinder backend down、卷卡 creating/attaching | P2 |
| 容量 | Placement inventory 水位低、配额接近上限 | P3 |
| 遥测 | Gnocchi/Aodh 自身不可用 | P3 |

```bash
# 服务健康入口
openstack compute service list
openstack network agent list
openstack volume service list
openstack hypervisor stats show
```

---

## 5. 🧾 日志与链路取证

| 组件 | 关注日志 |
| :--- | :--- |
| Nova | `nova-api.log`、`nova-scheduler.log`、`nova-conductor.log`、`nova-compute.log` |
| Neutron | `neutron-server.log`、agent/OVN 日志 |
| Cinder | `cinder-api.log`、`cinder-scheduler.log`、`cinder-volume.log` |
| Keystone | `keystone.log` |
| 底座 | RabbitMQ、MariaDB/Galera、HAProxy |
| 容器化部署 | 同名容器日志 + Kolla 日志文件路径 |

> 📌 容器化部署时，日志位置与容器名随发行版和版本变化；先用日志索引服务或 `docker logs <container>` 定位，不要硬编码路径。

---

## 6. 🔔 通知、抑制与闭环

| 要素 | 建议 |
| :--- | :--- |
| 通知分级 | P1 电话/IM，P2 IM，P3 工单/日报 |
| 抑制 | 同一控制面故障 suppresses 下游大量实例告警 |
| 静默 | 变更窗口内只静默明确对象，禁止全局静默 |
| 闭环 | 告警 → 取证 → 处置 → 恢复验证 → 规则复盘 |
| 演练 | 定期模拟 MQ/DB/计算节点故障验证告警可达 |

---

## 7. ⚠️ 常见坑

1. 只监控“进程存活”，不监控服务能力。
2. Aodh 告警粒度与 Gnocchi 归档策略不匹配。
3. 把指标采集粒度调得过小，压垮控制面。
4. 所有告警发同一个群，缺少抑制与分级。
5. 忽略日志时间戳与时区，导致链路对不上。
6. 容器化环境硬编码日志文件路径。

---

## 8. 📚 官方依据

- [Aodh Telemetry Alarms](https://docs.openstack.org/aodh/2025.2/admin/telemetry-alarms.html)
- [Ceilometer Documentation](https://docs.openstack.org/ceilometer/latest/)
- [Gnocchi Documentation](https://docs.openstack.org/gnocchi/latest/)
- [Neutron MTU Considerations](https://docs.openstack.org/neutron/latest/admin/config-mtu.html)
- [openstack-exporter](https://github.com/openstack-exporter/openstack-exporter)

---

## 整理说明

本文由原“⑥ 性能调优指南”重组为**可观测性与告警架构**专题；保留 URL 以避免站内链接失效，内容改为围绕四层监控模型、官方遥测栈、Prometheus 路径与告警闭环展开。
