---
# https://vitepress.dev/reference/default-theme-home-page
layout: home

hero:
  name: "DevOps 知识库"
  text: "运维技术栈 · 体系化"
  tagline: "按生命周期或技术架构组织：网络 / Linux / DevOps 自动化 / 云计算 / 中间件 / 数据库，附典型故障专项"
  actions:
    - theme: brand
      text: 开始学习
      link: /M-LAG
    - theme: alt
      text: 典型故障专项
      link: /mysql-fault-mdl-lock
    - theme: alt
      text: 云极致官网
      link: https://www.yunmax.cn/

features:
  - icon: 🐧
    title: 网络 & Linux
    details: 「网络」按交换 / 路由 / 数据中心 Overlay / M-LAG 四组组织，前三组各有专属总览：VLAN·Trunk·QinQ 与 RIP·IS-IS·OSPF·BGP 各成独立专题，VXLAN 与 BGP EVPN 归入 Overlay，配置按华为典型设备型号整理；Linux 运维实战、systemd、cgroup v2、eBPF 专题。
  - icon: 🛠️
    title: DevOps 自动化
    details: Ansible 无代理架构、Playbook 与幂等性、配置优先级、Vault 与 Roles，附上线前 --check 灰度与 dev/prod 基线。
  - icon: 🐳
    title: 容器 & 云计算
    details: Docker 镜像与日常运维；「云计算」含 Kubernetes、OpenStack、OpenShift 三个技术栈，均按技术架构展开：总体架构、节点/计算、存储、网络、编排与可观测性。
  - icon: 🐬
    title: 数据库
    details: MySQL、Redis、达梦 DM8、GoldenDB、GaussDB 五个技术栈，各含 ①~⑦ 七阶段与典型故障专项。
  - icon: 📊
    title: 中间件 & 生命周期
    details: RocketMQ / TongWeb / TongLink/Q / Kafka 按 ① 部署 → ② 对接 → ③ 操作 → ④ 告警 → ⑤ 故障 → ⑥ 调优 → ⑦ 巡检 展开；Elasticsearch 已纳入每日更新任务，按同分类样式逐步生成 ①~⑦。
  - icon: 🛡️
    title: 故障专项 & 稳定性
    details: 检索真实故障案例并以官方手册核实机理，沉淀 MySQL / Redis / OpenShift 与国产数据库的典型故障处置 SOP。
---

## 站点结构

全站按「运维生命周期 ①~⑦」或「技术架构专题」组织，当前 **7 个主分类**：

- **网络**：`交换技术`（VLAN / Trunk / QinQ）· `路由技术`（RIP / IS-IS / OSPF / BGP）· `数据中心 Overlay`（VXLAN / BGP EVPN）· `M-LAG 与高可靠`；前三组各有**专属总览页**（交换 / 路由 / 数据中心 Overlay 技术图谱，互不重复），配置按华为典型设备型号（S5731 / S6730 / CE6860 / CE12800 / NE40E 等）整理，技术点参考华为官方配置指南。
- **Docker / Linux**：容器运维、Linux 运维实战与操作系统内核专题（systemd / cgroup v2 / eBPF）。
- **DevOps 自动化**：Ansible 运维速查与 Playbook 实战（工具方法类，不走 ①~⑦ 矩阵）。
- **云计算**：`Kubernetes` · `OpenStack` · `OpenShift` 三个技术栈**统一按技术架构专题组织**（① 总体架构与部署 → ② 节点/计算 → ③ 存储 → ④ 网络 → ⑤⑥ 编排/调度 → ⑦ 可观测性/告警），同分类内目录样式与文章命名格式保持一致；OpenShift 另含 5 篇典型故障专项。
- **中间件**：`RocketMQ` · `TongWeb` · `TongLink/Q` · `Kafka` · `Elasticsearch`（新增栈，已纳入每日 23:00 更新任务，按同分类 ①~⑦ 生命周期逐步生成，生成时同步补充导航）。
- **数据库**：`MySQL` · `Redis` · `达梦 DM8` · `GoldenDB` · `GaussDB` 五个嵌套分组，每组均为 ①~⑦ 七阶段 + 2~5 篇典型故障专项。

每篇「典型故障专项」都包含故障现场还原、官方机理、分步取证、处置 SOP、dev/prod 差异、可填模板、常见坑与官方依据边界；命令与参数以对应版本的官方文档为准。
