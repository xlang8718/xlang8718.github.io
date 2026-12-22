# 选题进度记录

> 本文件供「每日更新2篇技术文章」自动化任务避重使用。每次选题前先读取，写完后追加。
> 放在 `.vitepress/` 目录下，不会被 VitePress 生成为公开文章。

## 生命周期阶段

① 集群部署 → ② 业务对接 → ③ 日常操作 → ④ 监控告警 → ⑤ 故障处理 → ⑥ 性能调优 → ⑦ 巡检预防

## ⚠️ 同分类样式一致规则（2026-12-07 固化，选题/写作必须遵守）

**同一顶层分类下的多个技术栈，目录样式与文章命名格式必须保持一致**：

1. **同分类技术栈采用同一种组织方式**：要么都按运维生命周期 ①~⑦ 展开，要么都按技术架构专题展开，不得混用。
   - 云计算分类：`Kubernetes`、`OpenStack`、`OpenShift` **统一按技术架构专题**组织（① 总体架构与部署 → ② 节点/计算 → ③ 存储 → ④ 网络 → ⑤⑥ 编排/调度 → ⑦ 可观测性/告警），不再使用「日常操作 / 业务对接 / 故障处理 / 性能调优 / 巡检」旧阶段标题。
   - 中间件分类：RocketMQ / TongWeb / TongLink/Q / Kafka / **Elasticsearch** 统一按 ①~⑦ 生命周期（Elasticsearch 为 2026-12-07 用户指定的新增栈，已纳入每日任务，按序逐步生成 ①~⑦）。
   - **IBM MQ 9.3（2026-12-18 用户指定新栈，例外 6 篇结构）**：用户先指定「理论概念 / 安装部署 / 业务对接 / 运维操作 / 故障排查」5 个方面，后又追加「巡检」，**现按 ①~⑥ 六篇组织**（前缀 `ibmmq-*.md`，标题沿用中间件 ①~⑥ 编号样式）：① 理论概念 / ② 安装部署 / ③ 业务对接 / ④ 运维操作 / ⑤ 故障排查 / ⑥ 巡检清单。**不套 ①~⑦ 生命周期、勿按 ⑦ 性能调优去补齐**（性能调优不在用户指定范围）。这是用户直接指定的篇章结构，与其余中间件栈的 ①~⑦ 不同，属既定例外；写作前查证 IBM MQ 9.3 官方文档，具体参数/命令/版本边界标注「以随版本官方手册为准」。
   - 数据库分类：MySQL / Redis / 达梦 / GoldenDB / GaussDB 统一按 ①~⑦ 生命周期 + 故障专项。
   - 网络分类：技术点以独立专题形式组织，不套 ①~⑦；三个分组各有**专属总览页**（交换 / 路由 / 数据中心 Overlay，内容互不重复），配置章节统一用「典型设备配置（华为 <型号>）」命名，不使用 VRP 泛称。
2. **同分类侧边栏标题格式一致**：带编号的用统一「① xxx 架构/指南」样式，专题类用统一「技术名 + 专题」样式。
3. **同分类文件命名格式一致**：同一技术栈的文件统一前缀（如 `k8s-*.md`、`openstack-*.md`），历史遗留文件（如 `kubectl-command.md`）保留 URL，仅在正文与标题上对齐新样式。
4. 新增或调整文章前，先读取 `config.mts` 中同分类其他技术栈的分组与命名，照其样式执行；不符合规则者不得发布。

## 已覆盖清单

| 技术栈 | 阶段 | 文件 | 更新方式 |
| :--- | :--- | :--- | :--- |
| Network | ① 集群部署 | M-LAG.md | 手动 |
| Docker | ① 部署配置 | docker-mirror.md | 手动 |
| Docker | ③ 日常操作 | docker-ops.md | 手动 |
| Docker | ⑤ 故障处理 | docker-troubleshooting.md | 自动 2026-12-02 |
| Linux | ⑤ 故障处理 | linux-recovery.md | 手动 |
| Linux | ③ 日常操作/命令 | linux-command-quickref.md | 手动 2026-12-02 |
| Linux | ③ 日常操作/Shell | shell-programming.md | 手动 2026-12-02 |
| Linux | ① 环境初始化 | linux-init-setup.md | 手动 2026-12-02 |
| Linux | ①/⑤ 存储与修复 | linux-storage-fs.md | 手动 2026-12-02 |
| Linux | ④ 网络/防火墙 | linux-network-firewall.md | 手动 2026-12-02 |
| Linux | ① 服务部署 | linux-service-deploy.md | 手动 2026-12-02 |
| Linux | ③ 包管理/RPM | linux-package-rpm.md | 手动 2026-12-02 |
| Linux | ①/⑤ 启动/内核/恢复 | linux-boot-kernel.md | 手动 2026-12-02 |
| Linux | ⑥ 调优/⑨ 巡检 | linux-tuning-monitor.md | 手动 2026-12-02 |
| Linux | ① openEuler/硬件 | linux-openeuler-hardware.md | 手动 2026-12-02 |
| 云计算/Kubernetes | ① 总体架构与集群部署 | kubectl-command.md | 架构化 2026-12-07 |
| 云计算/Kubernetes | ④ 存储架构 | k8s-storage.md | 架构化 2026-12-07 |
| 云计算/Kubernetes | ⑦ 可观测性与告警架构 | k8s-alerting.md | 架构化 2026-12-07 |
| 云计算/Kubernetes | ⑤ 网络架构 | k8s-troubleshooting.md | 架构化 2026-12-07 |
| 中间件/RocketMQ | ① 集群部署 | rocketmq-cluster.md | 手动 |
| 中间件/RocketMQ | ② 业务对接 | rocketmq-business.md | 手动 |
| 中间件/RocketMQ | ③ 日常操作 | rocketmq-daily-ops.md | 手动 |
| 中间件/RocketMQ | ④ 监控告警 | rocketmq-alerting.md | 手动 |
| 中间件/RocketMQ | ⑤ 故障处理 | rocketmq-troubleshooting.md | 手动 |
| 中间件/RocketMQ | ⑥ 性能调优 | rocketmq-tuning.md | 手动 |
| 中间件/RocketMQ | ⑦ 巡检预防 | rocketmq-inspection.md | 手动 |
| 中间件/TongWeb | ① 集群部署 | tongweb-cluster.md | 手动 2026-12-02 |
| 中间件/TongWeb | ② 业务对接 | tongweb-business.md | 补遗 2026-12-07 |
| 中间件/TongWeb | ③ 日常操作 | tongweb-daily-ops.md | 自动 2026-12-02 |
| 中间件/TongWeb | ④ 监控告警 | tongweb-alerting.md | 自动 2026-12-03 |
| 中间件/TongWeb | ⑥ 性能调优 | tongweb-tuning.md | 自动 2026-12-04 |
| 中间件/TongWeb | ⑤ 故障处理 | tongweb-troubleshooting.md | 自动 2026-12-05 |
| 中间件/TongLink/Q | ① 集群部署 | tonglinkq-cluster.md | 手动 2026-12-02 |
| 中间件/TongLink/Q | ② 业务对接 | tonglinkq-business.md | 自动 2026-12-02 |
| 中间件/TongLink/Q | ④ 监控告警 | tonglinkq-alerting.md | 自动 2026-12-04 |
| 中间件/TongLink/Q | ③ 日常操作 | tonglinkq-daily-ops.md | 自动 2026-12-05 |
| 中间件/TongWeb | ⑦ 巡检预防 | tongweb-inspection.md | 自动 2026-12-06 |
| 中间件/TongLink/Q | ⑤ 故障处理 | tonglinkq-troubleshooting.md | 自动 2026-12-06 |
| 网络/交换技术 | 专题：VLAN | network-vlan.md | 拆分 2026-12-07 |
| 网络/交换技术 | 专题：Trunk 与 Hybrid | network-trunk-hybrid.md | 拆分 2026-12-07 |
| 网络/交换技术 | 专题：QinQ | network-qinq.md | 拆分 2026-12-07 |
| 网络/路由技术 | 专题：RIP | network-rip.md | 拆分 2026-12-07 |
| 网络/路由技术 | 专题：IS-IS | network-isis.md | 拆分 2026-12-07 |
| 网络/路由技术 | 专题：OSPF | network-ospf.md | 拆分 2026-12-07 |
| 网络/路由技术 | 专题：BGP | network-bgp.md | 拆分 2026-12-07 |
| 网络/数据中心 Overlay | 专题：VXLAN | network-vxlan.md | 拆分 2026-12-07 |
| 网络/数据中心 Overlay | 专题：BGP EVPN | network-bgp-evpn.md | 拆分 2026-12-07 |
| Network | ③ 日常操作 | mlag-daily-ops.md | 全量 2026-12-07 |
| Network | ④ 监控告警 | mlag-alerting.md | 全量 2026-12-07 |
| Network | ⑤ 故障处理 | mlag-troubleshooting.md | 全量 2026-12-07 |
| Network | ⑥ 性能调优 | mlag-tuning.md | 全量 2026-12-07 |
| Network | ⑦ 巡检预防 | mlag-inspection.md | 全量 2026-12-07 |
| 云计算/Kubernetes | ③ 工作负载与调度架构 | k8s-business.md | 架构化 2026-12-07 |
| 云计算/Kubernetes | ⑥ 编排与自动化架构 | k8s-tuning.md | 架构化 2026-12-07 |
| 云计算/Kubernetes | ② 节点与容器运行时架构 | k8s-inspection.md | 架构化 2026-12-07 |
| Docker | ④ 监控告警 | docker-alerting.md | 全量 2026-12-07 |
| Docker | ⑥ 性能调优 | docker-tuning.md | 全量 2026-12-07 |
| Docker | ⑦ 巡检预防 | docker-inspection.md | 全量 2026-12-07 |
| Docker/Compose | 专题：基础入门与核心概念 | docker-compose-basics.md | 专题 2026-12-15 |
| Docker/Compose | 专题：compose.yaml 语法与指令参考 | docker-compose-syntax.md | 专题 2026-12-15 |
| Docker/Compose | 专题：多服务编排实战（Web+DB+缓存+依赖顺序） | docker-compose-multi-service.md | 专题 2026-12-16 |
| Docker/Compose | 专题：环境变量、.env 与多文件覆盖、profiles | docker-compose-env-overrides.md | 专题 2026-12-16 |
| Docker/Compose | 专题：生产部署、systemd 托管与资源治理 | docker-compose-production.md | 专题 2026-12-17 |
| Docker/Compose | 专题：常见故障排查 | docker-compose-troubleshooting.md | 专题 2026-12-17 |
| Docker/Compose | 专题：性能与资源调优 | docker-compose-tuning.md | 专题 2026-12-18 |
| Docker/Compose | 专题：巡检工作清单 | docker-compose-inspection.md | 专题 2026-12-18 |
| 中间件/TongLink/Q | ⑥ 性能调优 | tonglinkq-tuning.md | 全量 2026-12-07 |
| 中间件/TongLink/Q | ⑦ 巡检预防 | tonglinkq-inspection.md | 全量 2026-12-07 |
| Linux | 专题：systemd 深入与启动排障 | linux-systemd.md | 扩展 2026-12-07 |
| Linux | 专题：cgroup v2 统一层级与资源控制 | linux-cgroup-v2.md | 扩展 2026-12-07 |
| Linux | 专题：eBPF 可观测性诊断 | linux-ebpf.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ① 集群部署与架构 | openshift-cluster.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ② 业务对接规范 | openshift-business.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ③ 日常操作速查 | openshift-daily-ops.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ④ 监控告警建设 | openshift-alerting.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ⑤ 故障处理手册 | openshift-troubleshooting.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ⑥ 性能调优指南 | openshift-tuning.md | 扩展 2026-12-07 |
| 云计算/OpenShift | ⑦ 巡检工作清单 | openshift-inspection.md | 扩展 2026-12-07 |
| 中间件/Kafka | ① 集群部署 | kafka-cluster.md | 新栈 2026-12-07 |
| 中间件/Kafka | ② 业务对接 | kafka-business.md | 新栈 2026-12-07 |
| 中间件/Kafka | ③ 日常操作 | kafka-daily-ops.md | 新栈 2026-12-07 |
| 中间件/Kafka | ④ 监控告警 | kafka-alerting.md | 新栈 2026-12-07 |
| 中间件/Kafka | ⑤ 故障处理 | kafka-troubleshooting.md | 新栈 2026-12-07 |
| 中间件/Kafka | ⑥ 性能调优 | kafka-tuning.md | 新栈 2026-12-07 |
| 中间件/Kafka | ⑦ 巡检预防 | kafka-inspection.md | 新栈 2026-12-07 |
| 中间件/Elasticsearch | ① 集群部署 | elasticsearch-cluster.md | 新栈 2026-12-09 |
| 中间件/Elasticsearch | ② 业务对接 | elasticsearch-business.md | 新栈 2026-12-09 |
| 中间件/Elasticsearch | ③ 日常操作 | elasticsearch-daily-ops.md | 自动 2026-12-11 |
| 中间件/Elasticsearch | ④ 监控告警 | elasticsearch-alerting.md | 自动 2026-12-11 |
| 中间件/Elasticsearch | ⑤ 故障处理 | elasticsearch-troubleshooting.md | 自动 2026-12-11 |
| 中间件/Elasticsearch | ⑥ 性能调优 | elasticsearch-tuning.md | 自动 2026-12-11 |
| 中间件/Elasticsearch | ⑦ 巡检预防 | elasticsearch-inspection.md | 自动 2026-12-12 |
| 中间件/IBM MQ 9.3 | ① 理论概念与核心架构 | ibmmq-concepts.md | 新栈 2026-12-18 |
| 中间件/IBM MQ 9.3 | ② 安装部署实战 | ibmmq-deployment.md | 新栈 2026-12-18 |
| 中间件/IBM MQ 9.3 | ③ 业务对接规范 | ibmmq-business.md | 新栈 2026-12-18 |
| 中间件/IBM MQ 9.3 | ④ 运维操作速查 | ibmmq-operations.md | 新栈 2026-12-18 |
| 中间件/IBM MQ 9.3 | ⑤ 故障排查手册 | ibmmq-troubleshooting.md | 新栈 2026-12-18 |
| 中间件/IBM MQ 9.3 | ⑥ 巡检工作清单 | ibmmq-inspection.md | 追加 2026-12-18 |
| 云计算/OpenStack | 故障专项：NoValidHost 与 Placement 库存不一致 | openstack-fault-novalidhost.md | 专项 2026-12-12 |
| 云计算/OpenStack | 故障专项：Overlay MTU 黑洞（大包不通） | openstack-fault-mtu-blackhole.md | 专项 2026-12-14 |
| 云计算/OpenStack | 故障专项：RabbitMQ 分区与 Galera 仲裁丢失 | openstack-fault-rabbitmq-galera.md | 专项 2026-12-14 |
| 云计算/OpenShift | 故障专项：OVN-Kubernetes Geneve 大包不通（6081 被拦 / 100 字节 MTU 开销） | openshift-fault-ovn-geneve-mtu.md | 专项 2026-12-14 |
| 云计算/OpenShift | 故障专项：默认 Ingress 证书过期与 Route 分片域失配 | openshift-fault-ingress-cert-sharding.md | 专项 2026-12-14 |
| 数据库/Redis | ① 集群部署 | redis-cluster.md | 新栈 2026-12-07 |
| 数据库/Redis | ② 业务对接 | redis-business.md | 新栈 2026-12-07 |
| 数据库/Redis | ③ 日常操作 | redis-daily-ops.md | 新栈 2026-12-07 |
| 数据库/Redis | ④ 监控告警 | redis-alerting.md | 新栈 2026-12-07 |
| 数据库/Redis | ⑤ 故障处理 | redis-troubleshooting.md | 新栈 2026-12-07 |
| 数据库/Redis | ⑥ 性能调优 | redis-tuning.md | 新栈 2026-12-07 |
| 数据库/Redis | ⑦ 巡检预防 | redis-inspection.md | 新栈 2026-12-07 |
| 数据库/MySQL | ① 集群部署 | mysql-cluster.md | 新栈 2026-12-07 |
| 数据库/MySQL | ② 业务对接 | mysql-business.md | 新栈 2026-12-07 |
| 数据库/MySQL | ③ 日常操作 | mysql-daily-ops.md | 新栈 2026-12-07 |
| 数据库/MySQL | ④ 监控告警 | mysql-alerting.md | 新栈 2026-12-07 |
| 数据库/MySQL | ⑤ 故障处理 | mysql-troubleshooting.md | 新栈 2026-12-07 |
| 数据库/MySQL | ⑥ 性能调优 | mysql-tuning.md | 新栈 2026-12-07 |
| 数据库/MySQL | ⑦ 巡检预防 | mysql-inspection.md | 新栈 2026-12-07 |
| 数据库/MySQL | 故障专项：MDL 元数据锁连锁阻塞 | mysql-fault-mdl-lock.md | 专项 2026-12-07 |
| 数据库/MySQL | 故障专项：隐式转换/字符集冲突致索引失效 | mysql-fault-implicit-cast.md | 专项 2026-12-07 |
| 数据库/MySQL | 故障专项：主从静默漂移 | mysql-fault-replica-drift.md | 专项 2026-12-07 |
| 数据库/Redis | 故障专项：fork/COW 与 THP/OOM | redis-fault-fork-cow.md | 专项 2026-12-07 |
| 数据库/Redis | 故障专项：大 Key 与 O(N) 命令阻塞 | redis-fault-bigkey-block.md | 专项 2026-12-07 |
| 数据库/Redis | 故障专项：Sentinel 脑裂与切换丢数据 | redis-fault-splitbrain.md | 专项 2026-12-07 |
| 数据库/达梦 DM8 | ① 集群部署与高可用架构 | dameng-cluster.md | 新栈 2026-12-07 |
| 数据库/达梦 DM8 | ② 业务对接规范 | dameng-business.md | 新栈 2026-12-07 |
| 数据库/达梦 DM8 | ③ 日常操作速查 | dameng-daily-ops.md | 新栈 2026-12-07 |
| 数据库/达梦 DM8 | ④ 监控告警建设 | dameng-alerting.md | 新栈 2026-12-07 |
| 数据库/达梦 DM8 | ⑤ 故障处理手册 | dameng-troubleshooting.md | 新栈 2026-12-07 |
| 数据库/达梦 DM8 | ⑥ 性能调优指南 | dameng-tuning.md | 新栈 2026-12-07 |
| 数据库/达梦 DM8 | ⑦ 巡检工作清单 | dameng-inspection.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ① 集群部署与架构 | goldendb-cluster.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ② 业务对接规范 | goldendb-business.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ③ 日常操作速查 | goldendb-daily-ops.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ④ 监控告警建设 | goldendb-alerting.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ⑤ 故障处理手册 | goldendb-troubleshooting.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ⑥ 性能调优指南 | goldendb-tuning.md | 新栈 2026-12-07 |
| 数据库/GoldenDB | ⑦ 巡检工作清单 | goldendb-inspection.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ① 集群部署与架构 | gaussdb-cluster.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ② 业务对接规范 | gaussdb-business.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ③ 日常操作速查 | gaussdb-daily-ops.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ④ 监控告警建设 | gaussdb-alerting.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ⑤ 故障处理手册 | gaussdb-troubleshooting.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ⑥ 性能调优指南 | gaussdb-tuning.md | 新栈 2026-12-07 |
| 数据库/GaussDB | ⑦ 巡检工作清单 | gaussdb-inspection.md | 新栈 2026-12-07 |
| 云计算/OpenShift | 故障专项：etcd 仲裁丢失与集群状态恢复 | openshift-fault-etcd-quorum.md | 专项 2026-12-07 |
| 云计算/OpenShift | 故障专项：控制面证书过期与 CSR 积压 | openshift-fault-expired-certs.md | 专项 2026-12-07 |
| 云计算/OpenShift | 故障专项：MCP 卡 UPDATING 与 drain 阻塞 | openshift-fault-mcp-drain.md | 专项 2026-12-07 |
| 云计算/OpenShift | 故障专项：SCC 拒绝任意 UID 致 Pod 无法创建 | openshift-fault-scc-uid.md | 专项 2026-12-07 |
| 云计算/OpenShift | 故障专项：坏 Route 拖垮整个 Router（503） | openshift-fault-router-reload.md | 专项 2026-12-07 |
| 云计算/OpenStack | ① 集群部署与架构 | openstack-cluster.md | 新栈 2026-12-07 |
| 云计算/OpenStack | ② 业务对接规范 | openstack-business.md | 新栈 2026-12-07 |
| 云计算/OpenStack | ③ 日常操作速查 | openstack-daily-ops.md | 新栈 2026-12-07 |
| 云计算/OpenStack | ④ 监控告警建设 | openstack-alerting.md | 新栈 2026-12-07 |
| 云计算/OpenStack | ⑤ 故障处理手册 | openstack-troubleshooting.md | 新栈 2026-12-07 |
| 云计算/OpenStack | ⑥ 性能调优指南 | openstack-tuning.md | 新栈 2026-12-07 |
| 云计算/OpenStack | ⑦ 巡检工作清单 | openstack-inspection.md | 新栈 2026-12-07 |
| 数据库/MySQL | 故障专项：连接数打满与 admin 管理端口 | mysql-fault-conn-exhausted.md | 专项 2026-12-07 |
| 数据库/MySQL | 故障专项：RR 间隙锁与单条更新死锁 | mysql-fault-gap-lock-deadlock.md | 专项 2026-12-07 |
| 数据库/PostgreSQL | ① 集群部署与高可用选型 | postgresql-cluster.md | 新栈 2026-12-19 |
| 数据库/PostgreSQL | ② 业务对接规范 | postgresql-business.md | 新栈 2026-12-19 |
| 数据库/PostgreSQL | ③ 日常操作速查 | postgresql-daily-ops.md | 自动 2026-12-20 |
| 数据库/PostgreSQL | ④ 监控告警建设 | postgresql-alerting.md | 自动 2026-12-20 |
| 数据库/PostgreSQL | ⑤ 故障处理手册 | postgresql-troubleshooting.md | 自动 2026-12-21 |
| 数据库/PostgreSQL | ⑥ 性能调优指南 | postgresql-tuning.md | 自动 2026-12-21 |
| 数据库/PostgreSQL | ⑦ 巡检工作清单 | postgresql-inspection.md | 自动 2026-12-22 |
| 数据库/MongoDB | ① 集群部署与高可用选型 | mongodb-cluster.md | 新栈 2026-12-22 |
| 数据库/Redis | 故障专项：复制积压与全量同步风暴 | redis-fault-repl-backlog.md | 专项 2026-12-07 |
| 数据库/Redis | 故障专项：热 Key 打爆单分片与 LFU 前提 | redis-fault-hotkey-lfu.md | 专项 2026-12-07 |
| 数据库/达梦 DM8 | 故障专项：实时归档 INVALID 与备库恢复 | dameng-fault-archive-invalid.md | 专项 2026-12-07 |
| 数据库/达梦 DM8 | 故障专项：Takeover Force 与组分裂 | dameng-fault-takeover-force.md | 专项 2026-12-07 |
| 数据库/达梦 DM8 | 故障专项：DMDSC 共享存储抖动 | dameng-fault-dmdsc-storage.md | 专项 2026-12-07 |
| 数据库/GoldenDB | 故障专项：低水位与分片只读 | goldendb-fault-low-watermark.md | 专项 2026-12-07 |
| 数据库/GoldenDB | 故障专项：GTM 夯住与悬挂事务 | goldendb-fault-gtm.md | 专项 2026-12-07 |
| 数据库/GoldenDB | 故障专项：分片键倾斜与跨分片 JOIN | goldendb-fault-shard-skew.md | 专项 2026-12-07 |
| 数据库/GaussDB | 故障专项：分布键倾斜与 Streaming | gaussdb-fault-data-skew.md | 专项 2026-12-07 |
| 数据库/GaussDB | 故障专项：2PC 残留事务持表锁 | gaussdb-fault-2pc-residual.md | 专项 2026-12-07 |
| 数据库/GaussDB | 故障专项：CN 连接风暴与 gsql 报错 | gaussdb-fault-cn-connection.md | 专项 2026-12-07 |

## 待覆盖（优先级从高到低）

> ✅ **2026-12-07 全量运行完成：进度文件中列出的待覆盖缺口已全部清零。** 所有技术栈按「技术栈 × 生命周期阶段」矩阵完成覆盖（② 业务对接对 Network / Linux / Docker 不适用，按既定规则跳过）。
>
> ✅ **2026-12-07 二次扩展完成**：新增 OpenShift 技术栈（①~⑦ 七阶段全展开）与 Linux 深化专题 3 篇（systemd / cgroup v2 / eBPF），共 +10 篇。
>
> ✅ **2026-12-07 三次扩展完成**：新增 Kafka / Redis / MySQL 三个技术栈，各按 7 阶段完整展开（共 +21 篇，② 业务对接对三者均适用）。以下状态表已同步，当前**无待覆盖缺口**。
>
> ✅ **2026-12-07 补遗（用户指正）**：TongWeb 缺 ② 业务对接。此前把它与 Network / Linux / Docker 一并归为「② 不适用可跳过」是误判——**应用服务器是业务应用直接对接的容器，② 完全适用**。已新增 `tongweb-business.md`，至此 TongWeb ①~⑦ 真正齐全。后续选题勿再把 TongWeb / TongLink/Q / OpenShift / Kafka / Redis / MySQL 的 ② 判为不适用。
>
> ✅ **2026-12-07 四次扩展**：Redis 由「中间件」移入独立顶层「数据库」分类（与 MySQL 并列）；MySQL、Redis 各增补 **3 篇典型故障专项处理文章**（共 +6 篇），先检索网上有特点的真实故障案例、再以 dev.mysql.com / redis.io 官方手册与 `redis.conf` 原文核实参数后写作。**专项选题已完成，勿重复选题**。
>
> ✅ **2026-12-07 五次扩展（国产数据库三栈）**：新增 **达梦 DM8 / GoldenDB / GaussDB** 三个技术栈，各按 ①~⑦ 七阶段完整展开（共 +21 篇），一律归入顶层「数据库」分类（现 5 个嵌套分组：MySQL / Redis / 达梦 DM8 / GoldenDB / GaussDB）。写作前查证官方文档：达梦在线服务平台《数据守护集群》《性能诊断》《配置文件说明》、中兴通讯（金篆信科）《GoldenDB V6 / V7 技术白皮书》与《金融应用指南》、华为云 GaussDB 分布式开发者/参考手册（Streaming、WDR）与 openGauss `gs_check` 工具文档。国产数据库的具体命令、参数名、驱动类名、DDL 语法一律标注「以随版本官方手册为准」，未固化未经官方确认的取值。**三栈七阶段已完成，勿重复选题**。
>
> ✅ **2026-12-07 六次扩展（OpenShift 故障专项 5 篇）**：用户指令「openshift，同样检索网上材料，更新专项文章 5 篇」，参照 MySQL / Redis 专项范式，先检索网上有特点的真实故障案例、再以 Red Hat 官方文档核实机理与命令后写作。五篇：etcd 仲裁丢失（OCPBUGS-66081 合规控制器批量删 master / 同 z-stream 备份 / 恢复破坏性）、控制面证书过期与 CSR 积压（IBM 优雅关机案例 / 4.4.8 起自动恢复但需手工批准 node-bootstrapper CSR / UPI 还要 kubelet-serving）、MCP 卡 UPDATING（PDB `ALLOWED DISRUPTIONS=0` / MCO 五步 / `maxUnavailable` 默认 1 / 配置漂移 / paused 忘恢复）、SCC 拒绝任意 UID（IBM AIOps / Service Mesh v3 / `restricted-v2` + `openshift.io/sa.scc.uid-range` / `scc-subject-review`）、坏 Route 拖垮 Router（OCPBUGS-49769 / HAProxy reload fatal 连坐 / `HAProxyReloadFail` / `reloadInterval` 默认 5s 最大 120s）。config.mts 在 OpenShift 分组追加 5 个「专项」条目。**OpenShift 五篇专项已完成，勿重复选题**。
>
> ✅ **2026-12-07 七次扩展（云计算主分类 + OpenStack）**：用户指令「新增云计算主分类，并把 k8s 归入，移除原来的 k8s 主分类；增加 openstack 技术和相关文章」。**结构**：新建顶层「云计算」分类（沿用「数据库」「中间件」的嵌套分组形式），把原顶层 `Kubernetes` 分类整体移入作为首个嵌套分组并**删除原 Kubernetes 顶层分类**（7 个条目的文本与链接一字未改）；新增 `OpenStack` 嵌套分组，按 ①~⑦ 七阶段完整展开共 +7 篇。顶层分类数当时为 7（Network / Docker / Linux / 云计算 / OpenShift / 中间件 / 数据库）。**OpenShift 当时未移动，仍为独立顶层分类**（用户未要求），已于 2026-12-07 八次扩展整体移入「云计算」（见下）。**内容**：写作前查证 docs.openstack.org 2025.1 / 2025.2 官方文档、Kolla-Ansible《多节点部署》、Nova《Cells (v2)》《nova-manage》《从故障计算节点恢复》、Aodh《Telemetry Alarms》、Neutron《MTU 考虑事项》、Keystone《Application Credentials》、Nova 规格《Initial allocation ratios》与 releases.openstack.org 版本节奏；国产/商业发行版差异、具体默认值与容器名一律标注「以当前集群版本官方手册为准」。**OpenStack 七阶段已完成，勿重复选题**。
>
> ✅ **2026-12-07 八次扩展（OpenShift 归入云计算 + 数据库专项补齐 + 首页调整）**：用户指令「OpenShift 也归到云计算，另外数据库每个都增加 2-3 个专项，首页内容同样进行相关调整」。**分类**：把原独立顶层 `OpenShift` 分类（①~⑦ + 5 篇故障专项共 12 个条目，文本与链接一字未改）**整体移入「云计算」作为第三个嵌套分组**，与 Kubernetes / OpenStack 并列，删除原 OpenShift 顶层分类。注意：本轮同时检测到工作树中另有并行会话新增的顶层「DevOps 自动化」分类（`ansible-ops.md`），已保留未动；故顶层分类为 **7 个**（Network / Docker / Linux / DevOps 自动化 / 云计算 / 中间件 / 数据库）。**专项**：数据库 5 个分组全部补齐——MySQL 由 3 篇增至 **5 篇**（+连接数打满与 admin 管理端口 / RR 间隙锁与死锁）、Redis 由 3 篇增至 **5 篇**（+复制积压与全量同步风暴 / 热 Key 打爆单分片与 LFU 前提）、达梦 DM8 / GoldenDB / GaussDB 各新增 **3 篇**（共 +13 篇，全部检索网上真实故障案例 + 官方手册核实）。**首页**：`docs/index.md` 的 hero tagline、actions（新增「典型故障专项」入口）、features 与「站点结构」正文全部重写以反映 7 大主分类、云计算 3 分组、数据库 5 栈七阶段+专项、DevOps 自动化分类。**数据库五个栈的专项均已完成，勿重复选题**；OpenShift 归入云计算已完成，勿再作为独立顶层分类选题。

> ✅ **2026-12-07 九次调整（OpenStack / OpenShift 架构化）**：用户指令「云计算中的 openstack 和 openshift 不要按运维 7 步骤，主要按技术架构讲，参考官方文档目录，如部署、存储、网络、计算虚拟化、编排、告警监控」。已把两栈共 14 篇文章重组为**技术架构专题**，沿用原文件名与 URL，更新侧边栏、首页与专项文章交叉链接。**OpenStack** 映射：总体架构与部署 / 计算虚拟化 / 存储 / 网络 / 编排与调度 / 可观测性与告警 / 高可靠与故障域；**OpenShift** 映射：总体架构与部署 / 节点与容器运行时 / 计算虚拟化 / 存储 / 网络 / 编排与自动化 / 可观测性与告警。参考 docs.openstack.org（Nova / Cinder / Neutron / Heat / Aodh）与 Red Hat OCP Architecture / Installing / Storage / Networking / Virtualization / Monitoring 官方文档目录。**自动化勿再把 OpenStack / OpenShift 当作 ①~⑦ 生命周期栈，勿再生成“业务对接/日常操作/故障处理/性能调优/巡检”旧阶段文章**。

| 技术栈 | 状态 |
| :--- | :--- |
| **网络（原 Network）/ M-LAG** | ✅ 顶层分类由 `Network` 改名为「网络」，拆为 交换技术 / 路由技术 / 数据中心 Overlay / M-LAG 与高可靠 四个嵌套分组；M-LAG ①③④⑤⑥⑦ 全部完成（② 不适用）。2026-12-07 按用户指令把原两篇长篇综述**拆解为 9 个独立技术文件**：`network-vlan.md`、`network-trunk-hybrid.md`、`network-qinq.md`、`network-rip.md`、`network-isis.md`、`network-ospf.md`、`network-bgp.md`、`network-vxlan.md`、`network-bgp-evpn.md`；原 `network-switching.md` / `network-routing.md` 精简为**分组总览页**并保留 URL 与原锚点（防死链）。**9 个技术点均已单独成文，勿重复选题；网络专题不套 ①~⑦ 编号**。2026-12-07 补充：数据中心 Overlay 分组新增专属总览 `network-datacenter-overview.md`，不再重复引用交换/路由总览；全网络分类配置章节统一改用华为典型设备型号，不再用 VRP 泛称 |
| **Linux** | ✅ 10 篇运维实战 + 系统恢复 + 3 篇深化专题（systemd / cgroup v2 / eBPF） |
| **DevOps 自动化** | ✅ Ansible 运维速查与 Playbook 实战（单篇工具方法类，不走 ①~⑦ 矩阵；2026-12-07 并行会话新增，本轮保留未动） |
| **云计算/Kubernetes** | ✅ 已改为**技术架构专题**（2026-12-07 用户指令，与同分类 OpenStack / OpenShift 样式一致）：① 总体架构与集群部署 / ② 节点与容器运行时 / ③ 工作负载与调度 / ④ 存储 / ⑤ 网络 / ⑥ 编排与自动化 / ⑦ 可观测性与告警。沿用原文件名与 URL（kubectl-command / k8s-inspection / k8s-business / k8s-storage / k8s-troubleshooting / k8s-tuning / k8s-alerting），参考 kubernetes.io 官方 Concepts 架构目录。**不再按 ①~⑦ 运维生命周期扩展，勿再生成「Kubectl 日常命令/业务对接/故障处理/性能调优/巡检」旧阶段文章** |
| **云计算/OpenStack** | ✅ 已改为**技术架构专题**（2026-12-07 用户指令）：① 总体架构与部署 / ② 计算虚拟化 / ③ 存储 / ④ 网络 / ⑤ 编排与调度 / ⑥ 可观测性与告警 / ⑦ 高可靠与故障域。沿用原文件名避免死链，**不再按 ①~⑦ 运维生命周期扩展**，勿按旧七阶段选题 |
| **Docker** | ✅ ①③④⑤⑥⑦ 全部完成（② 不适用）。**Docker Compose 专题系列（2026-12-15 用户指令纳入后续队列）**：明确列出的 OpenStack / OpenShift 故障专项候选均已写完，2026-12-15 启动本系列，按 `docker-compose-*.md` 前缀逐篇生成 8 篇专题，沿用 Docker 分类扁平专题式、**不套 ①~⑦**。**进度：① 基础入门与核心概念、② compose.yaml 语法与指令参考（2026-12-15）、③ 多服务编排实战、④ 环境变量与多文件覆盖（2026-12-16）、⑤ 生产部署与 systemd 托管、⑥ 常见故障排查（2026-12-17）、⑦ 性能与资源调优、⑧ 巡检工作清单（2026-12-18）全部完成，8 篇专题系列收官**；后续回到「后续可选深化方向」候选，勿重复已写；勿预建空导航条目 |
| **云计算/OpenShift** | ✅ 已改为**技术架构专题**（2026-12-07 用户指令）：① 总体架构与部署 / ② 节点与容器运行时 / ③ 计算虚拟化 / ④ 存储 / ⑤ 网络 / ⑥ 编排与自动化 / ⑦ 可观测性与告警；另保留 **7 篇故障专项**（etcd 仲裁 / 证书过期 / MCP drain / SCC / Router reload / Geneve 大包不通 6081·MTU / 默认 Ingress 证书过期与分片失配，末两篇 2026-12-14）。沿用原文件名避免死链，**不再按 ①~⑦ 运维生命周期扩展**，勿按旧七阶段选题 |
| **中间件/RocketMQ** | ✅ ①~⑦ 全部完成 |
| **中间件/TongWeb** | ✅ ①~⑦ 全部完成（② 业务对接 2026-12-07 补遗，纠正旧「不适用可跳过」误判） |
| **中间件/TongLink/Q** | ✅ ①~⑦ 全部完成 |
| **中间件/Kafka** | ✅ ①~⑦ 全部完成（新栈 2026-12-07，KRaft 4.x 为主干） |
| **中间件/Elasticsearch** | ✅ 已纳入每日 23:00 更新任务（2026-12-07 用户指令）并**全栈收官**：作为中间件第 5 个技术栈，按同分类 ①~⑦ 生命周期从 ① 集群部署逐日生成；文件前缀 `elasticsearch-*.md`，config.mts 中间件分组沿用 ①~⑦ 标题样式。**进度：① 集群部署、② 业务对接（2026-12-09）、③ 日常操作、④ 监控告警（2026-12-11 早）、⑤ 故障处理、⑥ 性能调优（2026-12-11 晚）、⑦ 巡检预防（2026-12-12）全部完成**。后续每日任务回到「后续可选深化方向」候选（新建技术栈 / 各栈典型故障专项 / 版本跟进），不再重复 Elasticsearch ①~⑦ |
| **中间件/IBM MQ 9.3** | ✅ 新栈一次成文（2026-12-18 用户指令）：按用户明确的 5 个方面「理论概念 / 安装部署 / 业务对接 / 运维操作 / 故障排查」写成 `ibmmq-*.md` 5 篇，编号 ①~⑤；**2026-12-18 用户追加「巡检」成第 ⑥ 篇**（`ibmmq-inspection.md`），现为 ①~⑥ 六篇，**不套 ①~⑦ 生命周期**（既定例外，勿补性能调优）。config.mts 中间件分组「IBM MQ 9.3」嵌套分组 6 条。写作前查证 IBM MQ 9.3 官方文档（队列管理器/队列/通道/监听器/CCDT/集群仓库/MQI、RPM 安装与多实例 NFS v4、JMS/MQI 接入、CHLAUTH/CONNAUTH/OAM、返回码与通道/队列/2035/HA/集群排障、分级巡检与健康基线/自动化只读巡检脚本），参数/命令/版本边界标注「以随版本官方手册为准」。**6 篇已完成，勿重复选题** |
| **数据库/MySQL** | ✅ ①~⑦ + **5 篇故障专项**（MDL 连锁阻塞 / 隐式转换索引失效 / 主从静默漂移 / 连接数打满与 admin 管理端口 / RR 间隙锁与死锁）全部完成；由「中间件」拆出为独立顶层「数据库」分类 |
| **数据库/PostgreSQL** | ✅ 新栈（2026-12-19 用户「其他候选」队列选定，归入数据库分类按 ①~⑦ 生命周期展开）：config.mts 数据库分类「PostgreSQL」嵌套分组，进度 **① 集群部署与高可用选型、② 业务对接规范（2026-12-19）、③ 日常操作速查、④ 监控告警建设（2026-12-20）、⑤ 故障处理手册、⑥ 性能调优指南（2026-12-21）已完成**，文件前缀 `postgresql-*.md`，标题沿用数据库 ①~⑦ 样式。写作前查证 postgresql.org 官方（流复制/standby.signal/同步复制/逻辑复制/pg_basebackup/版本策略、Client Authentication/SCRAM/权限/事务隔离/连接池；psql/pg_dump/pg_restore/VACUUM；pg_stat_activity/pg_stat_statements/pg_stat_archiver；High Availability/Warm Standby/Replication Slots/Routine Vacuuming/WAL 配置；Resource Consumption/Query Planning 成本常量）。**⑦ 巡检工作清单（2026-12-22）已完成，①~⑦ 全栈收官**，请勿重复 ①~⑦；前序 6 篇指向 ⑦ 的纯文本已恢复为正常站内链接 |
| **数据库/MongoDB** | ✅ 新栈（2026-12-22 由「后续可选深化方向」的新数据库栈候选定，归入数据库分类按 ①~⑦ 展开）：config.mts 数据库分类新增「MongoDB」嵌套分组，进度 **① 集群部署与高可用选型（2026-12-22）已完成**，文件前缀 `mongodb-*.md`，标题沿用数据库 ①~⑦ 样式。写作前查证 mongodb.com 官方（Replication / Replica Set Members 最多 50 成员·7 投票·推荐 3 数据成员 / Sharding 三组件·shard 与 CSRS 必须副本集·WiredTiger / Write Concern w:1·majority·wtimeout·j 与 8.0 majority 语义变化 / mongod 配置 YAML·ASCII·replSetName·keyFile·5.0 起仅 IP 配置不启动）。**后续 ②~⑦ 待写**，请勿重复 ① |
| **数据库/Redis** | ✅ ①~⑦ + **5 篇故障专项**（fork+COW+THP / 大 Key 阻塞 / Sentinel 脑裂 / 复制积压与全量同步风暴 / 热 Key 打爆单分片）全部完成；由「中间件」归入「数据库」，与 MySQL 并列 |
| **数据库/达梦 DM8** | ✅ ①~⑦ + **3 篇故障专项**（归档 INVALID 与备库恢复 / Takeover Force 组分裂 / DMDSC 共享存储抖动）全部完成（2026-12-07 五次扩展新栈、八次扩展补专项）；依据达梦在线服务平台官方手册 |
| **数据库/GoldenDB** | ✅ ①~⑦ + **3 篇故障专项**（低水位分片只读 / GTM 夯住与悬挂事务 / 分片键倾斜与跨分片 JOIN）全部完成（五次扩展新栈、八次扩展补专项）；依据中兴 GoldenDB V6/V7 技术白皮书与金融应用指南 |
| **数据库/GaussDB** | ✅ ①~⑦ + **3 篇故障专项**（分布键倾斜与 Streaming / 2PC 残留事务持表锁 / 单 CN 连接打满与 gsql 报错）全部完成（五次扩展新栈、八次扩展补专项）；依据华为云 GaussDB 分布式文档与 openGauss/gs_clean 工具文档 |

### 新增分类：DevOps 自动化（2026-12-07）

- 用户指令「参考 https://note.maoo.me/docs/ansible，更新一篇 ansible 的文章」，并确认**新建顶层「DevOps 自动化」分类**（放在 Linux 之后、云计算之前，保持「基础运维 → 自动化工具 → 云平台 → 应用栈」递进）。
- 新增 `ansible-ops.md`（单篇综合速查实战，非 ①~⑦ 系列框架）：以参考 cheatsheet 为主体，按 Ansible 官方文档核实并修正其拼写错误（`exoport`→`export`）、`~/.ansible.cfg` 漏点、配置优先级顺序、一批已弃用 `-s/--sudo` 参数、`state=installed/removed` 与 `cron minute=*` 未加引号、`SELINUX=disabled` 危险示例；补齐无代理架构、幂等性、ansible-core 与社区包差异、FQCN/Collections、Playbook 完整语法、上线前 `--check -D` + `--limit` 灰度、Vault/`no_log`、Roles/`ansible-pull`、dev/prod 基线。**该分类为工具方法类，不走「技术栈 × 七阶段」矩阵，自动化选题不要给 Ansible 套 ①~⑦ 编号。**
- config.mts 新增顶层分类「DevOps 自动化」（当时共 8 个顶层分类；2026-12-07 八次扩展把 OpenShift 并入「云计算」后为 **7 个**：Network / Docker / Linux / DevOps 自动化 / 云计算 / 中间件 / 数据库）。

### 后续可选深化方向（非待覆盖缺口，不计入自动化任务）

- **🆕 Docker Compose 专题系列（2026-12-15 用户指令：每日更新后期增加，排在当前故障专项之后）**：
  - **定位**：作为 Docker 分类下的**专题系列**纳入每日 23:00 更新队列。用户 2026-12-15 确认「多篇专题系列 + 排在当前 OpenStack/OpenShift 故障专项之后」——即先把「后续可选」里已列出的故障专项候选写完，再启动 Compose 系列；**2026-12-15 已确认故障专项候选全部写完，正式启动本系列**。
  - **组织方式**：沿用 Docker 分类现有**扁平专题式**（与 docker-ops / docker-mirror / docker-alerting 等一致），**不套 ①~⑦ 生命周期**；文件统一前缀 `docker-compose-*.md`，标题样式「Docker Compose + 主题」。
  - **建议篇目（8 篇，按序逐篇生成，每篇 150~300 行）**：~~① `docker-compose-basics.md` 基础入门与核心概念~~（2026-12-15 已完成）；~~② `docker-compose-syntax.md` compose.yaml 语法与指令参考~~（2026-12-15 已完成）；~~③ `docker-compose-multi-service.md` 多服务编排实战（Web+DB+缓存+依赖顺序）~~（2026-12-16 已完成）；~~④ `docker-compose-env-overrides.md` 环境变量、.env 与多文件覆盖、profiles~~（2026-12-16 已完成）；~~⑤ `docker-compose-production.md` 生产部署、systemd 托管、资源限制与镜像治理~~（2026-12-17 已完成）；~~⑥ `docker-compose-troubleshooting.md` 常见故障排查~~（2026-12-17 已完成）；~~⑦ `docker-compose-tuning.md` 性能与资源调优~~（2026-12-18 已完成）；~~⑧ `docker-compose-inspection.md` 巡检工作清单~~（2026-12-18 已完成）。**8 篇全部完成，系列收官**；后续每日任务回到本「后续可选深化方向」的其他候选（新栈 / 故障专项 / 版本跟进），勿重复 Compose 系列。
  - **写作前查证官方文档**：docs.docker.com Compose 章节（Compose file reference / `docker compose` CLI / 多文件合并规则 / env 插值优先级 / profiles / depends_on 条件 / healthcheck / deploy 与 resource limits）；Compose Spec 字段与默认值一律标注「以随版本官方手册为准」，不固化未核实取值。注意 v1（`docker-compose` 连字符）已 EOL，以 v2（`docker compose` 插件）为主并说明差异。
  - **导航**：每生成一篇，在 config.mts 的「Docker」分类 items 增量追加一条（不预建空条目造成死链）；同步本文件已覆盖清单、状态表、更新日志，并遵守涉敏审核与构建验证全流程。
- **新技术栈（需重新规划选题矩阵）**：~~PostgreSQL~~（**已于 2026-12-19 启动，①~⑦ 全部完成、2026-12-22 全栈收官**） / ~~MongoDB~~（**已于 2026-12-22 启动，① 集群部署与高可用选型已完成，后续 ②~⑦ 待写**） / MongoDB 等**数据库栈**按 7 阶段展开，归入独立顶层「数据库」分类（现有 MySQL、Redis、达梦 DM8、GoldenDB、GaussDB 五个嵌套分组，各含 ①~⑦ + 2~5 篇典型故障专项）；**IaaS / 云平台类技术栈（Kubernetes、OpenStack、OpenShift）一律归入顶层「云计算」分类**（现有 Kubernetes / OpenStack / OpenShift 三个嵌套分组，原 Kubernetes 与 OpenShift 顶层分类均已移除）；**Elasticsearch 已于 2026-12-07 由用户指定纳入「中间件」分类与每日更新任务（见状态表），不再只是候选**；Nginx / Prometheus 等按 7 阶段展开，归入合适的现有/新建分类；「DevOps 自动化」为工具方法类分类，不走 ①~⑦ 矩阵。**数据库栈一律归「数据库」，勿再加进「中间件」；云平台栈一律归「云计算」，勿再为 K8s / OpenShift 重建独立主分类**；**达梦 DM8 / GoldenDB / GaussDB / OpenStack 的 ①~⑦ 与数据库五栈专项均已完成，勿重复选题**。
- 现有栈深化：TongLink/Q 的 Q-D / Q-CN 分布式版部署专题；Kafka Streams / exactly-once 专题；Redis 模块（Redis Stack）专题；MySQL InnoDB Cluster / 分区表专题；**OpenStack 典型故障专项系列**（可参考 MySQL / Redis / OpenShift 十一篇的结构，候选：NoValidHost 与 Placement 库存不一致、overlay MTU 黑洞、RabbitMQ/Galera 引发的控制面雪崩）；其他栈的「典型故障专项」系列。**Kafka / Redis / MySQL / OpenStack 七阶段、Linux systemd/cgroup v2/eBPF 专题、MySQL / Redis 各 5 篇故障专项、OpenShift 5 篇故障专项、达梦 / GoldenDB / GaussDB 各 3 篇故障专项均已完成，勿重复选题**。
- **OpenShift 后续可选（非待覆盖缺口）**：~~OVN-Kubernetes 的 Geneve UDP 6081 端口被拦 / cluster MTU 与 100 字节封装开销导致的大 UDP 包不通~~（**已于 2026-12-14 写成 openshift-fault-ovn-geneve-mtu.md，勿重复**）；~~Ingress 证书轮换与 Route 分片专题~~（**已于 2026-12-14 写成 openshift-fault-ingress-cert-sharding.md，勿重复**）。OpenShift 剩余可选：其他网络/存储/虚拟化典型故障专项（如 OVN 网关 HA、外部流量策略、PVC 挂载失败等），需重新检索案例 + 官方核实。达梦 / GoldenDB / GaussDB 的故障专项系列已于 2026-12-07 八次扩展完成（各 3 篇），勿重复选题。上述候选项均需重新检索网上案例 + 官方文档核实后再写。
- 版本跟进：跟随官方文档演进修订过时命令（如已淘汰的 `kubectl get componentstatuses`、Docker daemon metrics 指标名变动）；**OpenShift 5 已发布，OCP 4.x 命令需随版本核对**；DeploymentConfig 自 4.14 弃用、OpenShift Logging 由 EFK 转向 LokiStack；Kafka 4.x 无 ZooKeeper / KIP-848 新重平衡协议；MySQL 8.0.30+ `innodb_redo_log_capacity`、8.0.23+ 复制术语改名；Redis 7 `ziplist`→`listpack` 参数改名与 MP-AOF。

## 更新日志

| 日期 | 文章 | 备注 |
| :--- | :--- | :--- |
| 2026-12-22（23:00 自动任务） | postgresql-inspection.md（PostgreSQL ⑦巡检工作清单，全栈收官）、mongodb-cluster.md（MongoDB 新栈①集群部署与高可用选型） | 每日自动任务：进度文件显示 PostgreSQL ①~⑥ 已完成，按 ①~⑦ 续写第 ⑦ 篇收官；随后从「后续可选深化方向」的新数据库栈候选定 **MongoDB 新栈**，本次写首篇 ①。pull 已 up to date。PostgreSQL ⑦ 写作前查证 postgresql.org 官方：Monitoring Database Activity / Routine Vacuuming（每表每约 20 亿事务须 vacuum、XID 回卷、`age(datfrozenxid)` 逼近 `autovacuum_freeze_max_age` 默认 2 亿）、Replication Slots（复制槽保 WAL 致堆积、`pg_replication_slots.restart_lsn` 与 `pg_wal_lsn_diff`）、pg_dump / pg_basebackup 与 PITR（Continuous Archiving：基础备份+WAL 归档链连续+`restore_command`+`recovery_target_time`、"有备份≠能恢复"必须演练）、pg_stat_archiver。日/周/月三级清单 + 只读脚本（凭据走 .pgpass 600）+ XID 回卷余量 SQL + PITR 演练 + 健康基线 + 报告模板。MongoDB ① 写作前查证 mongodb.com 官方：Replication（副本集=一组维护相同数据集的 mongod、primary 唯一接收写、secondary 异步复制 oplog、arbiter 只投票不存数据）、Replica Set Members（最多 50 成员仅 7 投票、官方推荐 3 数据成员 P-S-S、priority 0/hidden/delayed 用途、PSA 架构致 shard 可用性丢失）、Sharding（shard/mongos/config server 三组件、shard 与 CSRS 必须副本集且 CSRS 必须 WiredTiger、分片键与 chunk/balancer、哈希vs范围分片、5.0 可 reshard、8.0 shardAndDistributeCollection、5.1 起 CWWC 必设、客户端只连 mongos 8.0 直连报错）、Write Concern（w:1/w:majority/w:n/j/wtimeout、majority 计算=min(投票成员多数,数据承载投票成员数)、8.0 majority 改为 durably 写 oplog 即确认不再等应用、5.0 STARTUP2 不参与 majority）、mongod 配置（YAML ASCII、`replication.replSetName`、`security.keyFile` 隐含 auth、6.1 起 journaling 开关移除、5.0 起仅 IP 配置不启动、端口 27017/27018/27019）。所有配置项/默认值/版本边界标注「以随版本官方手册为准」，主机/用户名/路径/副本集名全占位符，无真实公网 IP/邮箱/口令。config.mts 数据库分类 PostgreSQL 分组追加 ⑦、新增 MongoDB 分组 1 条、index.md 数据库 feature 增补 MongoDB；进度文件覆盖清单 +2、状态表 PostgreSQL 改全栈收官并新增 MongoDB 行、后续方向标注、更新日志 +1；6 篇前序 PostgreSQL 文章指向 ⑦ 的「整理中」纯文本恢复为正常站内链接。结构自查 PASS（fence 10/10、6/6 成对、语言仅 bash/sql/text/yaml、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-21（23:00 自动任务） | postgresql-troubleshooting.md（PostgreSQL ⑤故障处理手册）、postgresql-tuning.md（⑥性能调优指南） | 每日自动任务：进度文件显示 PostgreSQL ①~④ 已完成，按 ①~⑦ 生命周期续写第 ⑤⑥ 篇。pull 已 up to date。写作前查证 postgresql.org 官方：High Availability/Warm Standby（standby.signal、pg_ctl promote、streaming 状态 catchup→streaming、walreceiver/walsender、异步默认与同步 ANY 2 仲裁）、Replication Slots（槽保 WAL 机制、`max_slot_wal_keep_size` 上限、`wal_keep_size` 兜底、删槽致备库重建）、Routine Vacuuming（每表每 20 亿事务须 vacuum、XID 回卷警告约 1 亿/拒写约 300 万、恢复顺序 pg_prepared_xacts→长事务→旧槽→普通 VACUUM、禁 VACUUM FULL/FREEZE、长事务/prepared/旧槽卡 xmin、PG19 评分机制）、WAL 配置（max_wal_size 1GB/min_wal_size 80MB/wal_buffers -1 需重启/checkpoint_timeout 5min/checkpoint_completion_target 0.9/wal_compression off/synchronous_commit 五值）、Resource Consumption（shared_buffers 128MB 建议 25%RAM 不超 40%、work_mem 4MB × hash_mem_multiplier 2.0、maintenance_work_mem 64MB、autovacuum_work_mem -1、temp_buffers 8MB、effective_cache_size 4GB 仅估算不分配、THP 不鼓励）、Query Planning（seq_page_cost 1.0/random_page_cost 4.0/cpu_tuple_cost 0.01/default_statistics_target 100/enable_seqscan 无法彻底禁用/jit off/jit_above_cost 100000）。故障篇含八场景（连接打满/慢 SQL/锁等待/复制中断延迟/复制槽 WAL 堆积/ XID 回卷/启动失败/PITR）+分层路径+速查表+处置模板；调优篇含优先级闭环/内存/WAL检查点/SQL索引/成本常量/autovacuum/PgBouncer 三模式+dev-prod+记录模板。所有参数名/默认值/阈值标注「以随版本官方手册为准」，IP 用 RFC5737 192.0.2.x，主机/账号/槽名占位、口令 `<...>` 占位。config.mts PostgreSQL 分组增量追加 ⑤⑥ 两条；进度文件覆盖清单 +2、状态表改「①~⑥完成、仅⑦待写」、后续方向标注、更新日志 +1；并把 4 篇前序文章（cluster/business/alerting/daily-ops）指向 ⑤⑥ 的「整理中」纯文本恢复为正常站内链接、⑦ 仍纯文本避免 dead link。结构自查 PASS（fence 22/22、16/16 成对、语言仅 bash/sql/ini/text、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-20（23:00 自动任务） | postgresql-daily-ops.md（PostgreSQL ③日常操作速查）、postgresql-alerting.md（④监控告警建设） | 每日自动任务：进度文件显示 PostgreSQL ①② 已完成，按 ①~⑦ 生命周期续写第 ③④ 篇。写作前查证 postgresql.org 官方：psql（元命令 \l/\c/\dt/\d/\du/\x/\i/\o/\watch 与 -h/-p/-U/-d/-c/-f/-v/-P，.pgpass 600）、pg_dump/pg_restore（四种格式 plain/custom/directory/tar、-j 仅 directory 且 jobs+1 连接、--clean/--create/--no-owner 归档格式须在 restore 阶段指定、pg_dumpall 全局对象、跨版本 --quote-all-identifiers）、Routine Vacuuming（VACUUM vs VACUUM FULL 的 ACCESS EXCLUSIVE 锁与额外磁盘、ANALYZE、autovacuum 永不执行 FULL、分区/临时/foreign 表边界、XID 回卷）、Cumulative Statistics（pg_stat_activity state 值与 idle in transaction、pg_stat_database 累计值取差分、stats_reset）、pg_stat_statements（shared_preload_libraries+compute_query_id+CREATE EXTENSION、total_exec_time/mean_exec_time 字段、track_io_timing、reset、dealloc、queryid 跨版本不稳定）、pg_stat_archiver/pg_stat_replication/pg_replication_slots 监控。①② 两篇指向 ③④ 的「整理中」纯文本恢复为正常交叉链接；③④ 指向 ⑤~⑦ 仍用纯文本避免 dead link。config.mts PostgreSQL 分组增量追加 ③④ 两条；进度文件覆盖清单 +2、状态表改「①~④完成，待写⑤~⑦」、后续方向标注、更新日志 +1。结构自查 PASS（fence 18/16 成对、语言仅 bash/sql/text/ini/yaml、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-19（23:00 自动任务） | postgresql-cluster.md（PostgreSQL 新栈①集群部署与高可用选型）、postgresql-business.md（②业务对接规范） | 每日自动任务：Compose 8 篇系列、ES ①~⑦、IBM MQ ①~⑥、OpenStack/OpenShift 故障专项候选均已写完，按优先级③从「后续可选深化方向」选定 PostgreSQL 新栈，归入数据库分类按 ①~⑦ 展开，本次写首两篇。写作前查证 postgresql.org 官方：版本策略（每年大版本+5 年支持，14 已 EOL、15~19 支持中）、流复制（standby.signal/primary_conninfo/pg_basebackup -R -X stream --slot、pg_stat_replication）、同步复制（synchronous_standby_names、synchronous_commit on/remote_write/remote_apply/off 语义）、逻辑复制（PUBLICATION/SUBSCRIPTION 不自动同步 DDL）、故障切换（promote/pg_rewind/先隔离旧主库防脑裂）、Client Authentication（scram-sha-256、hostssl、.pgpass 600、PG15+ public schema 权限收紧）、事务隔离（READ COMMITTED 默认/SERIALIZABLE SSI 40001 重试）、连接池（PgBouncer session/transaction/statement 模式差异）、SQL 规范（timestamptz/numeric/keyset 分页）。所有版本号/参数名/默认值/语义标注「以随版本官方手册为准」，v1 历史项不涉及，端点/IP/账号口令全占位符（RFC5737/RFC1918）。config.mts 数据库分类新增 PostgreSQL 嵌套分组 2 条；进度文件覆盖清单 +2、状态表新增 PostgreSQL 行、后续方向标注①②完成、更新日志 +1；系列③~⑦未生成交叉链接写纯文本避免 dead link。结构自查 PASS（fence 22/22 成对、代码块外无裸双花括号、语言仅 bash/sql/ini/text）。涉敏审核与构建见当日工作日志 |
| 2026-12-18（23:00 自动任务） | docker-compose-tuning.md（Compose 专题⑦性能与资源调优）、docker-compose-inspection.md（Compose 专题⑧巡检工作清单，系列收官） | 每日自动任务：进度文件显示 Compose 队列①~⑥（12-15/16/17）已完成，本次按序续写末两篇⑦⑧，8 篇专题系列全部收官。沿用 Docker 扁平专题式、不套 ①~⑦。写作前查证 docs.docker.com 官方：Container specification（`cpus`/`cpu_shares`/`cpu_period`/`cpu_quota`/`cpuset`/`cpu_rt_runtime`/`cpu_rt_period`、`mem_limit`/`mem_reservation`/`memswap_limit` 内存+swap 总量规则/`mem_swappiness`/`oom_score_adj`/`oom_kill_disable`/`pids_limit`/`shm_size`/`ulimits`/`sysctls`/`blkio_config` weight 默认 500/`storage_opt`/`cgroup`/`cgroup_parent`）、Engine Resource constraints（CFS 调度、`--cpus` 等价 period/quota、`cpu_shares` 软限制、swap 换算表）、Build Specification（`cache_from`/`cache_to`/`no_cache`/`additional_contexts`/`ssh`/`network`/`target`）、`docker compose stats`（`--no-stream`/`--format json`/`-a`/`--aggregate`）。调优篇给出「基线→负载→观察→调一个变量→复测→固化」闭环与 CPU/内存/I/O/网络内核/构建五类参数，巡检篇给日/周/月三级清单+只读脚本+健康基线+报告模板。字段/单位/默认值/cgroup 差异标注「以随版本官方手册为准」，v2 为主、v1 退役，端点/镜像/设备/阈值全占位符。config.mts Docker 分组增量追加 2 条；进度文件覆盖清单 +2、状态表 Docker 行改为八篇全收官、后续方向篇目标注已完成、更新日志 +1；并把 6 篇前序 Compose 文章中指向 ⑦⑧ 的「尚在整理/尚未生成」纯文本恢复为正常交叉链接。结构自查 PASS（fence 成对、语言仅 bash/yaml/text、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-18（晚） | ibmmq-inspection.md（IBM MQ 9.3 第 ⑥ 篇：巡检工作清单） | 用户「在增加巡检」指令，为 IBM MQ 9.3 追加第 ⑥ 篇，系列由 ①~⑤ 扩为 ①~⑥。分级巡检清单（日/周/月）、健康基线与告警阈值表（队列深度<70%、DLQ=0、通道非 RETRYING、磁盘<70%、MONQ(HIGH) 才有 MSGAGE/LGETTIME）、只读自动化巡检脚本（runmqsc DISPLAY QSTATUS/CHSTATUS/LSSTATUS、dspmq、df、AMQERR01.LOG，明确禁止脚本内放 CLEAR/RESET/ALTER 变更命令）、crontab 定时、HA 专项巡检（dspmq -x/-o ha/-o dr/-o nativeha，quorum/INSYNC 重点）、巡检报告模板、dev/prod 差异。全部命令/字段/阈值标注「以随版本官方手册为准」、阈值按业务基线调整，主机/队列/QMGR/账号全占位符。同步：原 5 篇「相关阅读」均补 ⑥ 链接、config.mts IBM MQ 分组加第 6 条、进度文件规则/覆盖清单/状态表/更新日志同步（性能调优仍不在范围、勿补）。结构自查 PASS（fence 成对、语言仅 bash/text、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-18 | ibmmq-concepts.md / ibmmq-deployment.md / ibmmq-business.md / ibmmq-operations.md / ibmmq-troubleshooting.md（IBM MQ 9.3 新栈 ①~⑤：理论概念 / 安装部署 / 业务对接 / 运维操作 / 故障排查） | 用户指令「中间件增加 ibmmq 9.3 相关技术栈，从理论概念、安装部署、业务对接、运维操作、故障排查」，一次性写全 5 篇。按用户明确的 5 个方面组织，**不套 ①~⑦ 生命周期**（既定例外，勿补 ⑥⑦），前缀 `ibmmq-*.md`，标题沿用中间件 ①~⑤ 编号样式。写作前查证 IBM MQ 9.3 官方文档：核心概念（队列管理器/本地·远程·别名·模型·集群·传输队列/死信队列 SYSTEM.DEAD.LETTER.QUEUE 需显式指定/消息通道 SDR·RCVR·SVR·RQSTR·CLUSSDR·CLUSRCVR 配对/MQI 通道 SVRCONN·CLNTCONN/监听器 CONTROL(QMGR)/CCDT AMQCLCHL.TAB·JSON·MQCHLLIB·MQCHLTAB·MQCCDTURL·MQSERVER 优先/完整·部分仓库升级先完整/MQMD 字段）；安装（Runtime+Server+GSKit 9.3 必需、mqlicense.sh -accept、rpm -Uvh、crtmqpkg 多安装、setmqinst -i/-x、setmqenv、crtmqm -p/-u/-d/-ld/-md、runmqsc、amqsput/get、crtmqfp Fix Pack、MQ Explorer 9.3 移除）；多实例 HA（**必须 NFS v4**、strmqm -x、dspmq -x、endmqm -s/-si 与 -x 停备用、grace period 致故障转移分钟级）、RDQM（仅 RHEL、drbdpool、ext4 不可扩容、端口 7000-7100/5404-5407/1414）、Native HA；业务对接（命名规范、MQI C 调用 MQCONN/MQOPEN/MQPUT/MQCMIT、JMS WMQ_CM_CLIENT·allclient.jar·MQConnectionFactory·queue:// URI、CCDT 多地址、三处持久性对齐）；运维（dspmq -o all/standby/ha/dr/nativeha、runmqsc -n、DISPLAY QSTATUS/CHSTATUS、MONQ(HIGH)、CHLAUTH MATCH(RUNCHECK)、CONNAUTH REFRESH SECURITY、dmpmqaut、数据+日志同一备份点、AMQERR01.LOG/FDC、禁手工删日志）；故障（返回码 2538/2059/2540/2537/2035/2058/2053/2085、通道分层排查、XMITQ 与应用队列堆积区分、毒消息 BOQNAME/BOTHRESH、2035 三道关、HA 脑裂、集群 CLUSSDR 指向完整仓库/AMQ9427·9428）。所有命令/参数/默认值/版本边界标注「以随版本官方手册为准」，主机/队列/通道/账号/IP 全占位符（10.0.0.5 为 RFC1918 示例）。config.mts 中间件新增「IBM MQ 9.3」分组 5 条；进度文件规则/覆盖清单/状态表/更新日志同步。结构自查 PASS（fence 成对、语言仅 bash/c/text、代码块外无裸双花括号、管道符已转义）。涉敏审核与构建见当日工作日志 |
| 2026-12-17 | docker-compose-production.md（Compose 专题⑤生产部署、systemd 托管、资源治理）、docker-compose-troubleshooting.md（Compose 专题⑥常见故障排查） | 每日自动任务：按 Compose 队列续写第 ⑤⑥ 篇，沿用 Docker 扁平专题式、不套 ①~⑦。写作前查证 docs.docker.com 官方：Deploy Specification（deploy.resources.limits/reservations 的 cpus/memory/pids、restart_policy、update_config；编排类字段主要面向 Swarm，单机 up 不实现滚动更新/调度）、Define services（container_name 锁死单实例、scale 与 replicas 一致性）、`docker compose up`（-d/--wait/--wait-timeout/--force-recreate/--no-deps/--pull/--remove-orphans/--scale）、`docker compose down`（默认仅删容器与网络、`-v` 会删命名卷与匿名卷、--remove-orphans/--rmi/-t）、`docker compose config`（渲染合并与插值、-q/--environment/--services/--networks/--volumes）、Using Compose in production（去代码卷绑定、端口/环境变量调整、restart、日志聚合、多文件覆盖与定点重建）。systemd 托管采用通行 unit 模板（Type=oneshot+RemainAfterExit、绝对路径 -f、ExecStartPre config -q、--wait）并标注「以随版本官方手册为准」；v2 为主、v1 退役。全部字段/默认值/命令标注版本边界，镜像仓库、路径、端口、容器名均占位符。config.mts Docker 分组增量追加 2 条；进度文件覆盖清单 +2、状态表 Docker 行改为⑤⑥完成待写⑦⑧、后续方向篇目标注已完成、更新日志 +1。结构自查 PASS（fence 成对、代码块外无裸双花括号、语言仅 bash/yaml/ini/text）。涉敏审核与构建见当日工作日志 |
| 2026-12-16 | docker-compose-multi-service.md（Compose 专题③多服务编排实战 Web+DB+缓存+依赖顺序）、docker-compose-env-overrides.md（Compose 专题④环境变量、.env 与多文件覆盖、profiles） | 每日自动任务：按 Compose 队列续写第 ③④篇，沿用 Docker 扁平专题式、不套 ①~⑦。写作前查证 docs.docker.com 官方：Control startup order（depends_on 三条件 service_started/service_healthy/service_completed_successfully、restart:true、Compose 只等 running 不等 ready）、Services reference（healthcheck 字段 test/interval/timeout/retries/start_period、restart 四种策略、expose 与端口分工）、Merge Compose files（单值替换 / 多值拼接 ports·expose·dns / 按 key 合并 environment·labels / 按挂载点合并 volumes·devices / 相对路径一律相对 base 文件 / override 默认加载 / -f 顺序）、Environment variables precedence（容器环境变量 5 级：run -e > environment·env_file 插值 > environment > env_file > 镜像 ENV）、Variable interpolation（${VAR:-default}/:?/$$ 转义 / 插值来源 shell > --env-file > 项目 .env / 单引号字面量）、Using profiles（profiles 定义、--profile/COMPOSE_PROFILES 激活、显式目标自动激活、核心服务不加 profile）。所有字段名/默认值/命令标注「以随版本官方手册为准」，v2 为主，端点与凭据全占位符。config.mts Docker 分组增量追加 2 条；进度文件覆盖清单 +2、状态表 Docker 行改为③④完成、后续方向篇目标注已完成、更新日志 +1。结构自查 PASS（fence 成对、语言仅 bash/text/yaml/ini、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-15 | docker-compose-basics.md（Compose 专题①基础入门与核心概念）、docker-compose-syntax.md（Compose 专题②compose.yaml 语法与指令参考） | 每日自动任务：进度文件明确列出的 OpenStack（3 篇）/ OpenShift（明确 2 篇 + 后续可选 2 篇）故障专项候选已全部写完，依用户 2026-12-15 指令正式启动 Docker Compose 专题队列，按序生成第 ①②篇。沿用 Docker 扁平专题式、不套 ①~⑦，文件前缀 `docker-compose-*.md`，标题「Docker Compose + 主题」。写作前查证 docs.docker.com 官方：Why use Compose（四大收益/三类场景）、How Compose works（应用模型 services/networks/volumes/configs/secrets/jobs/project、文件优先级 compose.yaml>yml>docker-compose.*、项目名五级优先级）、CLI 子命令与全局选项（-f/-p/--profile/--project-directory/--dry-run）、retired（v1 docker-compose Python 已退役 vs v2 docker compose Go 插件）、Compose file reference（顶层元素、version 字段废弃）、services（container_name/restart/deploy/ports/env_file/scale）、Interpolation（${VAR:-default}/:?/$$ 转义/仅作用于值）、Merge（compose.override.yaml 默认加载、单值替换/多值拼接/env 按键合并/volumes 按挂载路径、相对 base file 解析、插值先于合并）。healthcheck 条件（service_healthy/service_completed_successfully）、depends_on 只控顺序、deploy.resources 非 Swarm 部分不生效。所有字段名/默认值/参数标注「以随版本官方手册为准」，v1/v2 差异明示。config.mts Docker 分组增量追加 2 条；进度文件覆盖清单 +2、状态表 Docker 行改为进度①②完成、后续方向篇目标注已完成、更新日志 +1。结构自查 PASS（fence 成对、语言仅 bash/yaml、代码块外无裸双花括号）。涉敏审核与构建见当日工作日志 |
| 2026-12-15（无新增文章） | 每日任务登记 Docker Compose 专题队列（规则变更） | 用户指令「每日更新后期增加 docker compose 相关知识点」，确认采用「多篇专题系列 + 排在当前 OpenStack/OpenShift 故障专项之后」。在 topic-progress.md 状态表 Docker 行与「后续可选深化方向」登记 6~8 篇 `docker-compose-*.md` 专题计划（扁平专题式、不套 ①~⑦、写作前查证 docs.docker.com），同步更新每日 23:00 自动任务 prompt。**本次不改 config.mts、不预建空导航、不生成文章**；待故障专项队列清空后由自动任务按序逐篇生成 |
| 2026-12-14（晚） | openshift-fault-ovn-geneve-mtu.md（OpenShift 专项第 6 篇：Geneve 大包不通 6081/MTU）、openshift-fault-ingress-cert-sharding.md（OpenShift 专项第 7 篇：默认 Ingress 证书过期与 Route 分片失配） | 每日自动任务：ES ①~⑦ 已收官、OpenStack 专项已写 3 篇，本次从「后续可选深化方向」的 OpenShift 后续可选清单取两篇（此前明确列出但未写）。写作前查证官方：Red Hat《Changing the MTU for the cluster network》（OVN-Kubernetes 开销 100 字节、cluster MTU=最低硬件 MTU−100、迁移两次滚动重启且不可中途回滚）、《Networking requirements》（节点间放行 UDP 6081、安装后 genevePort 不可改）、KB 7129864（节点 Ready/ovn Pod Running 时 6081 仍可能被拦、迁移自 SDN 尤甚）、《Using ovnkube-trace》（4.14+ 二进制在 ovnkube-control-plane 的 ovnkube-cluster-manager 容器、不校验物理放行与 MTU）、OCPBUGS-50512/50583 系列（经 Service IP 发大 UDP 失败改 Pod IP，4.18.2 RHBA-2025:1904 / 4.15.50 RHSA-2025:4422）、OCPBUGS-41124（仅 OVS offload、Won't Do）、OCPBUGS-14938（100 字节开销重估 Won't Do）；证书篇查证《Replacing the default ingress certificate》（SAN/未加密私钥/链序/proxy trustedCA/同名 Secret 内容更新热加载不滚动）、《Ingress certificate rotation》（Operator 默认证书与 CA 2 年且不自动轮转）、《IngressController sharding》（三种 selector / domain 唯一 / 单独 DNS / Router 不转发未知路由）、KB 6973791/6632521（NET::ERR_CERT_DATE_INVALID、RouterCertsDegraded、先续 router-ca 再重建 router-certs-default、堡垒机信任库）。所有字节数/端口/有效期/命令/errata 号均标注「以随版本官方手册为准」。config.mts OpenShift 分组增量追加 2 个专项条目；进度文件覆盖清单 +2、状态表 OpenShift 专项数改为 7、更新日志 +1。结构自查与涉敏审核见当日工作日志 |
| 2026-12-14 | openstack-fault-mtu-blackhole.md（OpenStack 专项：Overlay MTU 黑洞）、openstack-fault-rabbitmq-galera.md（OpenStack 专项：RabbitMQ 分区与 Galera 仲裁丢失） | 每日自动任务：Elasticsearch ①~⑦ 已全栈收官，回到「后续可选深化方向」续写 OpenStack 典型故障专项第 2、3 篇（与 OpenShift 5 篇、MySQL/Redis 专项同范式）。写作前查证官方：Neutron《MTU considerations》（只引用 underlay 物理 MTU 默认 1500、`global_physnet_mtu`/`path_mtu`/`physical_network_mtus`、9000→8950 VXLAN IPv4 endpoint 开销 50 字节、IPv6 endpoint 再 +20、DHCP agent 下发 IPv4 MTU / L3 agent 经 RA 下发 IPv6、MTU<1280 警告、VLAN 透传减 4 字节、改配置后须更新网络 `mtu` 属性需 `net-mtu-writable`）；OpenStack Operations Guide《RabbitMQ troubleshooting》（逐节点 stop/start、`cluster_status` 查分区、清 mnesia 最后手段、自 Liberty 服务自动恢复、内存/磁盘告警停处理、`collect_statistics_interval`、FD 上限）；Galera《Galera status variables》（wsrep_ready/connected=ON、local_state_comment=Synced、cluster_status=PRIMARY/NON_PRIMARY=失去 quorum、cluster_size、recv_queue、flow_control_paused、被驱逐节点须重启 mysqld）。所有开销字节数/命令/阈值/默认值均标注「以随版本官方手册为准」。config.mts OpenStack 分组增量追加 2 个专项条目；进度文件覆盖清单 +2、更新日志 +1。结构自查 PASS（fence 成对、语言仅 bash/text/sql、代码块外无裸双花括号）。涉敏审核通过（示例地址用 RFC5737/1918 与 `<xxx>` 占位符，凭据占位，无真实主机/账号/口令） |
| 2026-12-12 | elasticsearch-inspection.md（Elasticsearch ⑦ 巡检预防）、openstack-fault-novalidhost.md（OpenStack 典型故障专项首篇） | 每日自动任务：Elasticsearch ⑦ 收官 + 回到「后续可选深化方向」选 OpenStack 故障专项（与 OpenShift 5 篇专项样式一致）。Elasticsearch ⑦ 写作前查证 elastic.co 官方《Cluster health API》（green/yellow/red 分片级定义、`number_of_nodes`/`unassigned_shards`/`active_shards_percent_as_number`、`wait_for_status`/`wait_for_active_shards`/`timeout`）、《ILM explain lifecycle》（`phase`/`action`/`step`/`failed_step`/`failed_step_retry_count`/`is_auto_retryable_error`、`only_errors=true`）、《SLM API》（`/_slm/policy`、`/_slm/status`、`/_slm/_execute_retention`、`/_slm/policy/{id}/_execute`）、《Cat allocation/nodes API》《Nodes stats API》《Allocation explain API》，核实快照「有」≠「可恢复」、主分片静态与分片预算、磁盘三段水位。OpenStack 专项写作前查证 docs.openstack.org 官方《Scheduling》（Placement 返回候选 RP + AllocationRequest、claim 失败→NoValidHost）、《Rebuild placement DB》（`compute_nodes` 与 `resource_providers` 同名不同 UUID 触发 HTTP 409 / bug 1817833，重建为 last resort，`heal_allocations`+`sync_aggregates`）、《Orphaned resource allocations》（force-down+evacuate 双端残留、`allocation unset`(osc≥1.8)/`set` 覆盖、`heal_allocations` 对迁移/vGPU/Cyborg 嵌套支持不完整、`placement audit --verbose [--delete]`）、《Placement API》与 `nova.conf`（`cpu/ram/disk_allocation_ratio` 较新版本默认 `<None>` 且显式值覆盖 Placement、`disk>1` 需跟踪空间）。所有参数名/默认值/字段名/命令一律标注「以随版本官方手册为准」。config.mts 中间件 Elasticsearch 分组增量追加 ⑦、云计算 OpenStack 分组追加 1 个专项条目；进度文件覆盖清单/状态表同步（Elasticsearch 状态改为全栈收官）。结构自查 PASS（fence 成对、代码块外无裸双花括号、语言仅 bash/text）。涉敏审核通过（示例端点 `<es-host>`/`<compute-host>`/`<repo-name>` 均为占位符，凭据走环境变量注入，无真实主机/账号/口令） |
| 2026-12-11 | elasticsearch-troubleshooting.md、elasticsearch-tuning.md（Elasticsearch ⑤ 故障处理、⑥ 性能调优） | 每日自动任务：Elasticsearch 按中间件 ①~⑦ 生命周期续写。写作前查证 elastic.co 官方《Red or yellow cluster health》（red=主分片未分配/yellow=仅副本、`_cluster/allocation/explain` 逐 decider 诊断、`_cluster/reroute` 免等 1 分钟分配延迟、重启用 `cluster.routing.allocation.enable` 重置为 null）、《High JVM memory pressure》（old 区 used/max 算内存压力、持续 >85% 需降载、禁用 swap/压缩 OOPs/堆≤内存一半、fielddata 与昂贵查询治理）、《Thread pool settings》（`write`/`search` 队列与 rejected、429 与 `EsRejectedExecutionException`、9.x 线程池语义变化、队列非越大越好）、《Tune for indexing speed》（bulk 翻倍基准找拐点/多 worker/refresh=-1 与初始关副本/自增 `_id`/indexing buffer 512MB 上限/本地 SSD）、《Tune for search speed》《Size your shards》（少而大分片、主分片静态、只读 `_shrink`、深分页用 search_after/PIT、`search.max_buckets`/`allow_expensive_queries`）。所有参数名、默认值、指标名、线程池与 Serverless 限制均标注「以随版本官方手册为准」。config.mts 中间件 Elasticsearch 分组增量追加 ⑤⑥ 两条，进度文件覆盖清单与状态表同步（⑦ 未生成，相关链接写纯文本避免 dead link；下次从 ⑦ 巡检预防继续）。结构自查 PASS（fence 成对、代码块外无裸双花括号、语言仅 bash/text/ini）。涉敏审核通过（示例 IP 用占位端点、凭据均占位符、无真实主机名） |
| 2026-12-11 | elasticsearch-daily-ops.md、elasticsearch-alerting.md（Elasticsearch ③ 日常操作、④ 监控告警） | 每日自动任务：Elasticsearch 按中间件 ①~⑦ 生命周期续写。写作前查证 elastic.co 官方《Cluster health API》（green/yellow/red 分片级定义、`active_shards_percent_as_number`、`wait_for_status`/`wait_for_active_shards`/`timed_out`）、《Cat allocation API》（`disk.used/avail/percent`、`h`/`s` 参数、仅人读不可供应用消费）、《Nodes hot threads API》（`type=cpu/wait/block/mem`、`threads`/`ignore_idle_threads`）、《Nodes stats API》《Thread pool settings》《Slow log settings》《Snapshot and restore》文档，核实快照增量与版本兼容/恢复前置条件、SLM Quartz 语法、磁盘三段水位（low/high/flood_stage）、`exclude._name` 迁分片、副本数/refresh 动态而主分片数静态、`_forcemerge` 仅对只读索引、慢日志索引级设置。参数名、默认值、指标名与 exporter 标签均标注「以随版本官方手册为准」。config.mts 中间件 Elasticsearch 分组增量追加 ③④ 两条，进度文件覆盖清单与状态表同步（下次从 ⑤ 故障处理继续）。结构自查 PASS（fence 成对、代码块外无裸双花括号、语言仅 bash/text/json/yaml）。涉敏审核通过（示例 IP 为 RFC1918，凭据均占位符，无真实主机名） |
| 2026-12-09 | elasticsearch-cluster.md、elasticsearch-business.md（Elasticsearch 新栈 ① ②） | 每日自动任务：Elasticsearch 按中间件 ①~⑦ 生命周期从 ① 开始逐日生成。写作前查证 elastic.co 官方《Self-managed Elasticsearch installation》《Important Elasticsearch settings》《Node settings》《Discovery and cluster formation settings》《General index settings》《Bulk API》《Index lifecycle management》《Get a compact cluster health summary》文档，核实 node.roles 角色清单与必需角色、quorum 与奇数 master、bootstrap check 开发/生产模式差异、`discovery.seed_hosts` 与 `cluster.initial_master_nodes` 的引导后移除规则、堆默认自动 sizing、数据目录三条禁令、`index.number_of_shards` 创建时固定与 `number_of_replicas` 默认 1、bulk NDJSON 与 `refresh=wait_for` 只影响涉及分片、ILM 全集群同版本与存量索引不带 rollover、`_cat` 仅供人读。国产/商业参数均标注「以随版本官方手册为准」。config.mts 中间件分类新增 Elasticsearch 嵌套分组（2 条），进度文件覆盖清单、状态表同步。涉敏审核通过（示例 IP 为 RFC1918，凭据均占位符，无真实主机名） |
| 2026-12-07 | 新增 network-datacenter-overview.md（数据中心 Overlay 专属总览） | 用户指令「数据中心里面的总览应该跟数据中心相关的技术点有关，而不是现在的重复的总览」。config.mts「数据中心 Overlay」分组首条由重复的「交换/路由总览 → /network-switching」改为「数据中心 Overlay 总览 → /network-datacenter-overview」，新页围绕 Spine-Leaf / Underlay / VXLAN / BGP EVPN / 分布式网关 / M-LAG / DCI 组织；network-switching / network-routing 两篇总览去掉「数据中心 Overlay 方向」的重复自称，三者分工互不重叠。涉敏审核通过 |
| 2026-12-07 | 网络分类路由/交换/Overlay 共 9 篇文章配置章节改用典型设备型号 | 用户指令「路由技术里面『华为 VRP 配置』这里不要用 VRP，用典型设备型号」。路由 4 篇（RIP / IS-IS / OSPF / BGP）配置章节标题由「华为 VRP 配置」统一改为「典型设备配置（华为 AR3260 / S5731 / NE40E / NE5000E / CE12800 / S6730 / CE6860）」，并在小节开头标注型号与版本族；交换 3 篇与两个总览页的描述行、Overlay 2 篇的「华为 CloudEngine 配置骨架」同步细化为具体型号，全网络分类不再出现「VRP 配置」表述，符合「同分类样式一致」规则。命令字差异一律以随版本官方手册为准。涉敏审核通过 |
| 2026-12-07 | 每日更新任务增加 Elasticsearch 技术栈（无新增文章） | 用户指令「中间件后面每日更新任务里面增加 Elasticsearch」。把 Elasticsearch 作为中间件第 5 个技术栈纳入每日 23:00 自动化任务：按同分类 ①~⑦ 生命周期从 ① 集群部署逐日生成，文件前缀 `elasticsearch-*.md`，生成时同步在 config.mts 中间件分类下新增 Elasticsearch 分组并沿用 ①~⑦ 标题样式；同步更新 topic-progress.md 同分类规则 / 状态表 / 后续深化方向，以及 index.md 中间件说明。**当前尚无文章，本次未预建空导航分组以避免死链**，待每日任务生成首篇后自动补导航。涉敏审核通过 |
| 2026-12-07 | Kubernetes 共 7 篇架构化调整（无新增文件）：kubectl-command / k8s-inspection / k8s-business / k8s-storage / k8s-troubleshooting / k8s-tuning / k8s-alerting | 用户指令「云计算 Kubernetes 的结构跟其他保持一致，以后同分类里面目录样式、文章命名格式保持一致」。把 K8s 从生命周期命名（日常命令/存储/告警/故障/业务对接/调优/巡检）改为与同分类 OpenStack/OpenShift 一致的**技术架构专题**：① 总体架构与集群部署 / ② 节点与容器运行时 / ③ 工作负载与调度 / ④ 存储 / ⑤ 网络 / ⑥ 编排与自动化 / ⑦ 可观测性与告警。沿用原文件名与 URL 防死链，参考 kubernetes.io Concepts 架构/节点/工作负载/调度/存储/网络/控制器官方文档目录；原命令速查压缩为 ① 附录、原调优/巡检/故障精华融入对应架构篇。同步 config.mts、index.md、docker-tuning/linux-cgroup-v2/network-routing/openshift-fault-scc-uid 的旧标题交叉链接。**在进度文件顶部固化「同分类样式一致规则」**：同分类技术栈统一组织方式、统一侧边栏标题与文件命名格式。涉敏审核通过 |
| 2026-12-07 | 网络拆解 9 篇新文件 + 2 篇总览改写：network-vlan / network-trunk-hybrid / network-qinq / network-rip / network-isis / network-ospf / network-bgp / network-vxlan / network-bgp-evpn；network-switching / network-routing 改为总览 | 用户指令「网络这里 2 个长篇内容，分类单独拆解每个文件」。把原两篇综述中的 9 个技术点各自拆成独立文章，按交换技术（VLAN/Trunk-Hybrid/QinQ）/ 路由技术（RIP/IS-IS/OSPF/BGP）/ 数据中心 Overlay（VXLAN/BGP EVPN）归入三个分组。原两篇综述精简为分组总览页，保留原 URL 与 `#vlan/#trunk/#qinq/#vxlan/#rip/#isis/#ospf/#bgp/#bgp-evpn` 锚点兼容既有外链。config.mts 导航从锚点链接改为独立文件链接；index.md 站点结构同步。涉敏审核通过 |
| 2026-12-07 | OpenStack / OpenShift 共 14 篇架构化调整（无新增文件） | 用户指令「不要按运维 7 步骤，主要按技术架构，参考官方文档目录」。沿用原文件名与 URL，OpenStack 改为总体架构与部署 / 计算虚拟化 / 存储 / 网络 / 编排与调度 / 可观测性与告警 / 高可靠与故障域；OpenShift 改为总体架构与部署 / 节点与容器运行时 / 计算虚拟化 / 存储 / 网络 / 编排与自动化 / 可观测性与告警。同步 config.mts、index.md、5 篇 OpenShift 故障专项交叉链接与自动化避重规则。参考 docs.openstack.org Nova/Cinder/Neutron/Heat/Aodh 与 Red Hat OCP Architecture/Installing/Storage/Networking/Virtualization/Monitoring 官方目录。涉敏审核通过（示例地址使用 RFC 5737 / RFC 1918，凭据均为占位符） |
| 2026-12-07 | network-switching.md、network-routing.md（网络分类改名 + 两篇技术综述） | 用户指令「network 改成网络，区分交换和路由技术，添加 vlan/trunk/QinQ/rip/isis/ospf/bgp/vxlan/bgp evpn 等技术文章，参考华为官方」。确认方案：**2 篇综述**覆盖 9 个技术点（用户选「按方向合并为 2 篇」）、侧边栏分**交换/路由/Overlay 三组 + M-LAG 独立组**（用户选「交换/路由/Overlay 三组」）、工作区积压的 14 篇成果**一并审核发布**。config.mts 顶层 `Network` 改名为「网络」，原 M-LAG 6 篇归入「M-LAG 与高可靠」组，新增两个综述入口与 7 个技术点锚点（`#vlan/#trunk/#qinq/#vxlan/#rip/#isis/#ospf/#bgp/#bgp-evpn`）。两篇 386/419 行，写作前查证华为官方《配置指南-以太网交换》《配置指南-IP 路由》《配置指南-VXLAN》（S/CE/NE 系列 VRP），用专业知识修正网上常见的 Cisco 命令误套（`interface range`→`port-group`、`ip routing` 华为无此命令、RIP `network` 后不加反掩码）、明确 IS-IS 接口级 `isis enable` 与 NET 格式、BGP `import-route`/`network` 官方语义、EVPN 的 `l2vpn-family evpn` 与 RD/RT、VXLAN 的 `evpn-overlay enable`/`head-end peer-list protocol bgp`。结构自查 PASS（fence 偶数、代码块外无裸双花括号、语言仅 bash、显式锚点 10 个）。**同步更新了每日 23:00 自动化任务 prompt**：修正过时的「Network 只有①M-LAG」硬编码清单为「以进度文件为唯一依据」，并声明网络 9 技术点已覆盖勿重复。涉敏审核通过、无新增脱敏 |
| 2026-12-07 | ansible-ops.md（DevOps 自动化分类首篇） | 用户指令「参考 note.maoo.me/docs/ansible 更新一篇 ansible 文章」+ 确认新建顶层「DevOps 自动化」分类。单篇综合速查实战，官方文档核实并修正 cheatsheet 多处错误、补齐 Playbook/幂等/become/Vault/工程化内容。config.mts 新增第 8 个顶层分类。涉敏审核通过（示例口令改占位、IP 用 RFC5737 文档地址、代码块外无裸双花括号） |
| 2026-12-02 | k8s-alerting.md、docker-troubleshooting.md | 首次自动执行手动模拟 |
| 2026-12-02 | tongweb-cluster.md、tonglinkq-cluster.md | 手动新增两个国产中间件产品的部署实战，其余生命周期阶段交由每日自动化补齐 |
| 2026-12-02 | Linux 运维实战系列 10 篇 | 整理用户 101 篇工作笔记按主题合并，专业审视并修正大量技术错误（tcp_tw_recycle 过时参数、Shell 语法错误、GitLab 备份要点等），Linux 分类改为嵌套分组 |
| 2026-12-02 | tongweb-daily-ops.md、tonglinkq-business.md | 自动化选题：TongWeb ③ 日常操作（Commandstool 脚本化部署/启停/滚动发布/巡检），TongLink/Q ② 业务对接（JMS 接入/命名规范/消息模型/可靠性）。补全国产中间件缺失阶段 |
| 2026-12-03 | tongweb-alerting.md、k8s-troubleshooting.md | 自动化选题：TongWeb ④ 监控告警（四层指标/JMX Exporter+Prometheus/命令行诊断/日志/分级告警/Grafana），K8s ⑤ 故障处理（状态速查表+Pod/调度/网络/存储/节点/控制面高频故障+排障命令表）。涉敏审核通过 |
| 2026-12-04 | tongweb-tuning.md、tonglinkq-alerting.md | 自动化选题：TongWeb ⑥ 性能调优（四层模型/JVM+GC/线程池 Little's Law/连接器/JDBC 连接池/压测闭环），TongLink/Q ④ 监控告警（队列深度头号告警/tlqstat+监控中心+JMX Exporter/分级规则/Grafana）。补齐国产中间件缺失阶段 |
| 2026-12-05 | tongweb-troubleshooting.md、tonglinkq-daily-ops.md | 自动化选题：TongWeb ⑤ 故障处理（四步排障路径/启动失败/控制台不可达/日志定位/JVM 线程与 OOM/连接池耗尽/集群失联/处置模板），TongLink/Q ③ 日常操作（启停与 systemd 托管/tlqstat+tlqremote 状态查看/队列与消息管理/日志维护/备份变更/速查表）。涉敏审核通过 |
| 2026-12-06 | tongweb-inspection.md、tonglinkq-troubleshooting.md | 自动化选题：TongWeb ⑦ 巡检预防（日/周/月三级巡检/License 证书有效期/备份有效性/配置漂移/巡检脚本/闭环路径/速查表，TongWeb 七阶段收官），TongLink/Q ⑤ 故障处理（分层排障/速查表/节点与进程/通道故障/堆积与消息丢失对账三问/磁盘与存储/网络防火墙/处置模板）。涉敏审核通过 |
| 2026-12-07 | 全量 13 篇：mlag-daily-ops / mlag-alerting / mlag-troubleshooting / mlag-tuning / mlag-inspection、k8s-business / k8s-tuning / k8s-inspection、docker-alerting / docker-tuning / docker-inspection、tonglinkq-tuning / tonglinkq-inspection | 用户指令「全量运行把所有文章任务都生成完，内容真实严谨，参考官方文档为主」。清空所有待覆盖缺口，全部技术栈七阶段收官。写作前查证官方文档：华为 CloudEngine《配置指南-可靠性》/《M-LAG 常见故障处理方法》命令族（display dfs-group consistency-check 等）、kubernetes.io（QoS 三档 / 三种探针 / HPA v2 behavior / Node Allocatable / 节点 Conditions / ComponentStatus v1.19+ 废弃）、docs.docker.com（daemon metrics 仅监控 Docker 自身 / json-file 轮转只对新建容器生效 / --memory-swap 语义 / overlay2+xfs pquota）、《TongLINK/Q V8.1 配置参数说明手册》（MsgSize / QueSpaceSize / SendQDataBuff / DefPersistence / SendConcurrentNum 等真实参数与动态修改标记）。涉敏审核通过。注：② 业务对接对 Network/Linux/Docker 不适用，按既定规则跳过 |
| 2026-12-07 | 扩展 10 篇：linux-systemd / linux-cgroup-v2 / linux-ebpf、openshift-cluster / openshift-business / openshift-daily-ops / openshift-alerting / openshift-troubleshooting / openshift-tuning / openshift-inspection | 用户指令「Linux systemd/cgroup v2/eBPF 也一起展开，另外加入 OpenShift 技术」。写作前查证官方文档：freedesktop.org systemd 手册（ExecStart 不支持 Shell 语法/首个参数不能是变量/blame 不显示 Type=simple）、kernel.org cgroup-v2.rst（单一层级/top-down 与 no-internal-process 约束/cpu.max 与 cpu.stat/memory.low~max 与 memory.events/io.max 格式/pids.max）、bpftrace.org 官方语法与 BCC 工具集、Red Hat OCP 4.x 官方文档（install-config.yaml 与安装目录不可复用、CMO 与 enableUserWorkload、must-gather 与 30% 存储上限、cluster-backup.sh 与 24h 证书轮转/同 z-stream 恢复、oc get co/mcp/clusterversion 与升级通道、DeploymentConfig 自 4.14 弃用、OpenShift Logging 转向 LokiStack）、红帽官网 OpenShift 产品页（OpenShift 5 已发布，版本差异以对应文档核对）。config.mts 新增 OpenShift 顶层分类、Linux 分组追加 3 篇专题。涉敏审核通过 |
| 2026-12-07 | 三次扩展 21 篇：kafka-cluster / business / daily-ops / alerting / troubleshooting / tuning / inspection、redis-cluster / business / daily-ops / alerting / troubleshooting / tuning / inspection、mysql-cluster / business / daily-ops / alerting / troubleshooting / tuning / inspection | 用户指令「新技术栈 Kafka/Redis/MySQL 按 7 阶段展开编写」。三者 ② 业务对接均适用，故各 7 篇齐全。写作前查证官方文档：kafka.apache.org（4.0 首个完全移除 ZooKeeper 的版本、KIP-848 新消费组协议需 group.protocol=consumer、KIP-604 自 3.0 移除 CLI --zookeeper、process.roles/node.id/controller.quorum.voters、min.insync.replicas 与 acks=all 语义、UnderReplicatedPartitions/ActiveControllerCount/IsrShrinksPerSec/RequestHandlerAvgIdlePercent 等 MBean、KIP-966 ELR）、redis.io（Sentinel quorum/SDOWN-ODOWN/min-replicas-to-write、Cluster 16384 槽与 CRC16/hash tag/MOVED-ASK/总线端口+10000/只支持 db0、8 类 maxmemory-policy 及新版 LRM、Redis 7 MP-AOF appendonlydir 与 RDB 版本兼容、SLOWLOG/LATENCY/--bigkeys/--hotkeys 依赖 LFU、ziplist→listpack 参数改名）、dev.mysql.com（8.0.22 起 START/STOP/SHOW SLAVE→REPLICA 术语改名、8.0.23 CHANGE REPLICATION SOURCE TO、8.0.26 mysqldump --source-data、8.0.30 innodb_redo_log_capacity 取代两个弃用参数、8.0 EXPLAIN ANALYZE 与 data_lock_waits/sys.innodb_lock_waits 锁诊断、caching_sha2_password 默认认证、Seconds_Behind_Source 非精确延迟）。config.mts 中间件分类下新增 Kafka/Redis/MySQL 三个嵌套分组（各 7 篇，沿用 ①~⑦ 编号）。涉敏审核通过 |
| 2026-12-07 | tongweb-business.md（TongWeb ② 业务对接规范，补遗 1 篇） | 用户指正「TongWeb 还少个 2.业务对接」，纠正此前把应用服务器的 ② 误判为「不适用可跳过」。写作前查证东方通官网产品页（Java EE 5/6/7/8 + Jakarta EE 9.1 认证、微内核与 Web/EJB 容器、session 高可用、国密 SSL、命令行与控制台、应用移植工具）、Oracle / Java EE 官方 JNDI 约定（java:comp/env/jdbc/、resource-ref、@Resource、java:comp/DefaultDataSource）、Jakarta EE 9 的 javax→jakarta 命名空间破坏性变更。国产中间件的具体参数名、Commandstool 动作名、厂商描述符 schema 一律标注「以随版本官方手册为准」，未固化未经官方确认的值。config.mts 增量加入 ② 条目，进度文件同步更正状态表与选题规则。涉敏审核通过 |
| 2026-12-07 | 导航结构重组：MySQL 从「中间件」拆出，新建顶层「数据库」分类（无新增文章） | 用户指令「mysql，这里从中间件拿出来，单独开设一个『数据库』主分类」。config.mts 把 MySQL 嵌套分组整体移至新顶层分类「数据库」（置于中间件之后，保留嵌套分组形式便于后续接入 PostgreSQL / MongoDB 等栈），其余 6 个分类与所有条目文本/链接保持不变；topic-progress.md 覆盖清单 7 行「中间件/MySQL」改为「数据库/MySQL」、状态表同步、后续深化方向补充分类归类说明。涉敏审核通过（本次无新增文章，全站只读扫描结论与上一轮一致） |
| 2026-12-07 | 四次扩展 6 篇：mysql-fault-mdl-lock / mysql-fault-implicit-cast / mysql-fault-replica-drift、redis-fault-fork-cow / redis-fault-bigkey-block / redis-fault-splitbrain | 用户指令「redis 归到数据库，然后 mysql 和 redis 处理 7 个步骤，分别增补 3 个典型故障专项处理文章（可检索网上比较有特点的故障）」。**结构**：config.mts 把 Redis 嵌套分组整体从「中间件」移入「数据库」（与 MySQL 并列），两组各增量追加 3 个「专项」条目；topic-progress.md 覆盖清单 7 行「中间件/Redis」改为「数据库/Redis」、追加 6 行专项记录、状态表与后续方向同步。**写作前检索典型故障案例 + 官方查证**：腾讯云/墨天轮/华为云社区/TrueSight 的 MDL 连锁阻塞事故、隐式转换与 utf8mb4/utf8 JOIN 事故、延迟正常但主从静默漂移事故、Redis BGSAVE fork+COW+THP OOM 死亡螺旋、大 key/DEL 阻塞、Sentinel 一小时漂移 4 次与脑裂丢数据；dev.mysql.com 10.11.4（写锁优先）、29.12.13.3（metadata_locks / wait\/lock\/metadata\/sql\/mdl 默认启用）、14.3（字符串列与数字比较按 DOUBLE 且**官方明确无法使用索引**）、17.12（ALGORITHM\/LOCK、指定算法不可用立即停止、改列类型仅 COPY）、Replication\/GTID\/super_read_only；Redis 官方 redis.conf 7.2 原文核实 `disable-thp yes` 默认、`lazyfree-lazy-*` **默认全部 no**、`stop-writes-on-bgsave-error yes` 默认、`min-replicas-to-write 0`\/`min-replicas-max-lag 10` 默认且「does not GUARANTEE」、`repl-backlog-size 1mb`、`client-output-buffer-limit replica 256mb 64mb 60`。**纠正常见错误认知**：lock_wait_timeout 默认一年 vs innodb_lock_wait_timeout 50s；KILL QUERY 放不掉事务级 MDL；lazyfree 默认非开启；WAIT 非强一致。六篇均含故障现场还原、官方机理、取证命令、处置 SOP、dev/prod 差异、可填模板、常见坑与官方依据边界。涉敏审核通过 |
| 2026-12-07 | 五次扩展 21 篇：dameng-cluster / business / daily-ops / alerting / troubleshooting / tuning / inspection、goldendb-*（7 篇）、gaussdb-*（7 篇） | 用户指令「数据库技术新增：达梦、GoldenDB、GaussDB」。三个国产数据库技术栈各按 ①~⑦ 七阶段完整展开，全部归入顶层「数据库」分类（config.mts 新增 3 个嵌套分组，现 5 个分组 / 7 个顶层分类）。写作前查证官方文档：达梦在线服务平台《数据守护集群》（主库/备库/RLOG_PKG/MAL/dmwatcher/dmmonitor/OGUID、Switchover/Takeover/Takeover Force、归档 Valid-Invalid、DMDSC 共享存储单点）、《DM8 性能诊断》（V$SESSIONS/V$TRX/V$TRXWAIT/V$MEM_POOL/V$LONG_EXEC_SQLS、AWR 系统包、SVR_LOG 与 SP_REFRESH_SVR_LOG_CONFIG）、《配置文件说明》（INST_ERROR_TIME 15s / INST_AUTO_RESTART 0 / INST_RECOVER_TIME 60s）；中兴通讯（金篆信科）《GoldenDB V6/V7 技术白皮书》与《金融应用指南》（Manager/GTM/CN/DN 四类节点、Zookeeper Fast Paxos 选主、租户实例/分片/服务端口、集中式-分布式-混合三模式、gSync/分组 team/高低水位三态/gTank/DRSP、Insight 与 CACtool/Sloth/Replay/InsightTool/DBTOOL 工具集、MySQL 5.7-8.0 兼容与全局唯一索引）；华为云 GaussDB 分布式《开发者指南》Streaming 三形态（GATHER/REDISTRIBUTE/BROADCAST）、《参考手册》WDR 报告项目清单、工具指南（gsql 5 分钟连接超时 / server.key.cipher 权限 / GSS→sha256 / pg_hba.conf 禁令 / gs_loader 版本一致）、GaussDB-HCS 与 docs.opengauss.org 的 gs_check 检查项与阈值（缓冲命中 95%、回滚率 1%、autovacuum 30 分钟、磁盘 90%、丢包 1%、sha256 一致性、inspect/health/upgrade/install 场景、OK-NG-WARNING-ERROR 四态）。国产数据库的具体命令、参数名、驱动类名、DDL 语法一律标注「以随版本官方手册为准」，未固化未核实取值；对社区资料中的 Bypass 类参数、旧内核 tcp_tw_recycle 等明确标注版本差异。21 篇 156~228 行、结构自查 PASS（fence 偶数、代码块外无裸双花括号、语言仅 bash/ini/sql/text/yaml/java）。涉敏审核通过、无新增脱敏 |
| 2026-12-07 | 六次扩展 5 篇：openshift-fault-etcd-quorum / openshift-fault-expired-certs / openshift-fault-mcp-drain / openshift-fault-scc-uid / openshift-fault-router-reload | 用户指令「openshift，同样检索网上材料，更新专项文章 5 篇」，参照 MySQL / Redis 专项范式：先检索网上有特点的真实故障案例，再以 Red Hat 官方文档核实机理、命令与参数后写作。**检索案例**：Red Hat Issue Tracker OCPBUGS-66081（合规控制器约 1 小时内删除三台 control plane 机器，旧节点先删、新节点未加入 etcd，`etcdNoLeader`/`etcdInsufficientMembers`）、IBM Support《Unable to login to OpenShift after graceful shutdown》（假期停机后证书过期，需从本机 kubeconfig 批准 CSR）、kubernetes.recipes 与 IBM Event Streams 的 PDB 阻塞 drain（ALLOWED DISRUPTIONS=0）、IBM Fusion HCI 的 maxPods=250 与 MachineConfigDaemonFailed、OCPBUGS-49818（改 master instanceType 后 MCP 长期 UPDATING）、IBM AIOps Cassandra UID/GID 1001 越界、Red Hat Service Mesh v3 自定义 UID 与 sidecar initContainer 冲突、KCS 7058224（升级后 SCC 变化）、OCPBUGS-49769 / KCS 2800221 / 5501091 / 5460731（坏证书 Route 致 HAProxy reload fatal、503 连坐、HAProxyReloadFail）。**官方查证**：4.x《Backup and restore》灾难恢复三路径分叉（仲裁仍在→替换不健康 etcd 成员；仲裁丢失→恢复集群状态；证书失效→过期证书恢复）、同 z-stream 备份、恢复破坏性与 Operator churn、cluster-backup.sh 与 snapshot_/static_kuberesources_ 两文件、4.4.8 起自动恢复控制面证书但需手工批准 node-bootstrapper CSR 且 UPI 还要 kubelet-serving CSR；4.x《Machine configuration》MCO 五步 Cordon/Drain/Apply/Reboot/Uncordon、maxUnavailable 默认 1 且不能设 0、Drain 尊重 PDB、配置漂移标 degraded 不覆盖、MCCDrainError runbook、SNO 跳过 drain、静态 Pod 不排空、paused 忘 unpause 阻止升级；4.x《Authentication and authorization》SCC（restricted-v2 默认授予所有认证用户、MustRunAsRange 与 openshift.io/sa.scc.uid-range 注解、supplemental-groups 回退、SCC 优先级、who-can/auth can-i 只评估 RBAC 而 describe scc 只显示对象内 users/groups）；4.x《Scalability and performance》HAProxy reloadInterval 默认 5s 最大 120s 与 reload 新旧进程语义。五篇均含故障现场还原、官方机理、分步取证命令、处置 SOP 与「不要做的事」、恢复验证清单、变更前中后预防、告警建议、dev/prod 差异、可填处置模板、常见坑、官方依据与版本边界；对社区 workaround（scale 0、xargs 全批 CSR、批量 anyuid）均标注风险并优先给出官方路径。config.mts 在 OpenShift 分组增量追加 5 个「专项」条目；五篇 247~287 行、结构自查 PASS。涉敏审核通过、无新增脱敏 |
| 2026-12-07 | 七次扩展 7 篇：openstack-cluster / business / daily-ops / alerting / troubleshooting / tuning / inspection；导航重组：新建顶层「云计算」分类（原 Kubernetes 顶层分类整体移入为首个嵌套分组并删除原主分类） | 用户指令「新增云计算主分类，并把 k8s 归入，移除原来的 k8s 主分类；增加 openstack 技术和相关文章」。config.mts 把原扁平 `Kubernetes` 分类改造为「云计算」下的 Kubernetes 嵌套分组（7 个条目文本/链接一字未改），新增 OpenStack 嵌套分组（7 篇 ①~⑦）；顶层分类仍 7 个（Network / Docker / Linux / 云计算 / OpenShift / 中间件 / 数据库）；**OpenShift 本次未移动、仍为独立顶层分类**（用户未要求）。topic-progress.md 覆盖清单 7 行「Kubernetes」改为「云计算/Kubernetes」、追加 7 行 OpenStack、状态表与待覆盖说明/分类规则/后续方向同步。**写作前查证官方文档**：docs.openstack.org 2025.1/2025.2 项目清单（Keystone/Glance/Nova/Placement/Neutron/Cinder/Swift/Horizon 等）、Kolla-Ansible《多节点部署》（inventory control/network/compute/monitoring/storage 五组、prechecks→deploy→validate-config 顺序、RabbitMQ 不支持 IP 需主机名解析、glance file 后端单容器、keepalived_virtual_router_id 0~255、本地 registry 4000 端口）、Nova《Cells (v2)》（cell0 / create_cell / discover_hosts 每批节点需重跑 / `scheduler.discover_hosts_in_cells_interval`）、Nova《nova-manage》（archive_deleted_rows 的 --until-complete/--purge/--all-cells 与返回码、db purge、online_data_migrations）、Nova《从故障计算节点恢复》（共享文件系统是 evacuate 前提、手工改库恢复附「请勿增删步骤/改顺序」与「存在数据丢失可能」警告、UID/GID 一致性、灾后卷重挂）、Aodh《Telemetry Alarms》（ok/alarm/insufficient data 三态、默认每分钟评估、--granularity 必须与 Gnocchi 归档策略匹配、gnocchi_resources_threshold 官方示例）、Neutron《MTU 考虑事项》（global_physnet_mtu / path_mtu / physical_network_mtus、DHCP IPv4 与 RA IPv6 下发、`ovn_emit_need_to_frag` 自 2025.1 弃用）、Keystone《Application Credentials》（v3applicationcredential、--restricted 默认、secret 哈希且只显示一次、移除用户角色使凭证失效）、Nova 规格《Initial allocation ratios》（Stein 后三项 CONF 默认 None、initial_* 默认 16.0/1.5/1.0、CONF 显式值会覆盖 Placement 手工设置）、releases.openstack.org（YY.MM 命名 / 约 6 个月周期 / SLURP）。对社区资料中的默认参数、隧道端口、extra specs、旧 CLI 一律标注版本差异，未固化未核实取值。7 篇 184~285 行、结构自查 PASS（fence 偶数、代码块外无裸双花括号、语言仅 bash/text/yaml/ini）。涉敏审核通过、无新增脱敏 |
| 2026-12-07 | 八次扩展 13 篇数据库专项：mysql-fault-conn-exhausted / mysql-fault-gap-lock-deadlock、redis-fault-repl-backlog / redis-fault-hotkey-lfu、dameng-fault-archive-invalid / dameng-fault-takeover-force / dameng-fault-dmdsc-storage、goldendb-fault-low-watermark / goldendb-fault-gtm / goldendb-fault-shard-skew、gaussdb-fault-data-skew / gaussdb-fault-2pc-residual / gaussdb-fault-cn-connection；导航重组：OpenShift 顶层分类整体移入「云计算」并删除原分类；首页 index.md 重写 | 用户指令「OpenShift 也归到云计算，另外数据库每个都增加 2-3 个专项，首页内容同样进行相关调整」。**分类**：原独立顶层 `OpenShift`（①~⑦ + 5 篇专项共 12 条目，文本/链接未改）整体移入「云计算」成为第三个嵌套分组（Kubernetes / OpenStack / OpenShift），删除原顶层分类；同时保留并行会话新增的顶层「DevOps 自动化」分类与 `ansible-ops.md`，顶层分类最终 7 个。**专项 +13 篇**：MySQL 3→5（连接数打满与 admin_port 独立管理接口 / RR 间隙锁与死锁，官方 7.1.12.2 与 17.7.1）、Redis 3→5（repl-backlog 1mb 与 client-output-buffer-limit replica 双缓冲区分清 / --hotkeys 的 LFU 前提与热 Key 拆分）、达梦 3 篇（实时归档 INVALID 与备库恢复 / Takeover Force 组分裂六条件 / DMDSC 共享存储单点）、GoldenDB 3 篇（gSync 低水位只读 / GTM 与 GTID 悬挂事务 / 分片键倾斜与跨分片 JOIN）、GaussDB 3 篇（分布键与 Streaming 三形态 / gs_clean 清理 2PC 残留表锁 / 单 CN 连接打满与 gsql 三类官方报错）。写作前检索公开案例并核实 dev.mysql.com、redis.io / redis.conf、达梦在线服务平台《数据守护使用说明》《实例故障》、金篆《GoldenDB V6/V7 白皮书》《金融应用指南 07》、华为云 GaussDB《开发者指南》《锁管理》与 openGauss《常见问题处理》《gs_clean 工具文档》；国产库与商业库的参数名、命令、视图一律标注「以随版本官方手册为准」，未固化未核实取值，社区经验值明确标注非官方硬指标。13 篇 176~208 行、结构自查 PASS（fence 成对、代码块外无裸双花括号、语言仅 bash/text/sql/ini）。**首页**：index.md 的 hero tagline / actions（新增「典型故障专项」入口）/ 6 张 features / 「站点结构」正文全部重写，反映 7 大主分类、云计算 3 分组、数据库 5 栈七阶段+专项、DevOps 自动化分类。涉敏审核通过、无新增脱敏 |
