# 选题进度记录

> 本文件供「每日更新2篇运维生命周期文章」自动化任务避重使用。每次选题前先读取，写完后追加。
> 放在 `.vitepress/` 目录下，不会被 VitePress 生成为公开文章。

## 生命周期阶段

① 集群部署 → ② 业务对接 → ③ 日常操作 → ④ 监控告警 → ⑤ 故障处理 → ⑥ 性能调优 → ⑦ 巡检预防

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
| Kubernetes | ① 集群部署 | k8s-storage.md | 手动 |
| Kubernetes | ③ 日常操作 | kubectl-command.md | 手动 |
| Kubernetes | ④ 监控告警 | k8s-alerting.md | 自动 2026-12-02 |
| Kubernetes | ⑤ 故障处理 | k8s-troubleshooting.md | 自动 2026-12-03 |
| 中间件/RocketMQ | ① 集群部署 | rocketmq-cluster.md | 手动 |
| 中间件/RocketMQ | ② 业务对接 | rocketmq-business.md | 手动 |
| 中间件/RocketMQ | ③ 日常操作 | rocketmq-daily-ops.md | 手动 |
| 中间件/RocketMQ | ④ 监控告警 | rocketmq-alerting.md | 手动 |
| 中间件/RocketMQ | ⑤ 故障处理 | rocketmq-troubleshooting.md | 手动 |
| 中间件/RocketMQ | ⑥ 性能调优 | rocketmq-tuning.md | 手动 |
| 中间件/RocketMQ | ⑦ 巡检预防 | rocketmq-inspection.md | 手动 |
| 中间件/TongWeb | ① 集群部署 | tongweb-cluster.md | 手动 2026-12-02 |
| 中间件/TongWeb | ③ 日常操作 | tongweb-daily-ops.md | 自动 2026-12-02 |
| 中间件/TongWeb | ④ 监控告警 | tongweb-alerting.md | 自动 2026-12-03 |
| 中间件/TongWeb | ⑥ 性能调优 | tongweb-tuning.md | 自动 2026-12-04 |
| 中间件/TongWeb | ⑤ 故障处理 | tongweb-troubleshooting.md | 自动 2026-12-05 |
| 中间件/TongLink/Q | ① 集群部署 | tonglinkq-cluster.md | 手动 2026-12-02 |
| 中间件/TongLink/Q | ② 业务对接 | tonglinkq-business.md | 自动 2026-12-02 |
| 中间件/TongLink/Q | ④ 监控告警 | tonglinkq-alerting.md | 自动 2026-12-04 |
| 中间件/TongLink/Q | ③ 日常操作 | tonglinkq-daily-ops.md | 自动 2026-12-05 |

## 待覆盖（优先级从高到低）

优先补齐各技术栈缺失的生命周期阶段：

- **Network**：③ 日常操作、④ 监控告警、⑤ 故障处理、⑥ 性能调优、⑦ 巡检预防（② 业务对接对网络不适用，可跳过）
- **Linux**：✅ 已充分覆盖（10 篇运维实战笔记整理 + 系统恢复），② 业务对接对操作系统不适用可跳过。自动化暂不为 Linux 新增重复主题，如要深化可聚焦特定版本（如 systemd 深入、cgroup/v2、eBPF 诊断）
- **Kubernetes**：② 业务对接、⑥ 性能调优、⑦ 巡检预防（①③④⑤ 已完成）
- **Docker**：② 业务对接（可跳过）、④ 监控告警、⑥ 性能调优、⑦ 巡检预防
- **中间件/TongWeb**：② 业务对接、⑦ 巡检预防（①③④⑤⑥ 已完成；⑦ 巡检为主要缺口）
- **中间件/TongLink/Q**：⑤ 故障处理、⑥ 性能调优、⑦ 巡检预防（①②③④已完成；Q-D / Q-CN 分布式版部署可另开专题）
- **中间件**：可引入 Kafka / Redis / MySQL 等新技术栈，按 7 阶段展开

## 更新日志

| 日期 | 文章 | 备注 |
| :--- | :--- | :--- |
| 2026-12-02 | k8s-alerting.md、docker-troubleshooting.md | 首次自动执行手动模拟 |
| 2026-12-02 | tongweb-cluster.md、tonglinkq-cluster.md | 手动新增两个国产中间件产品的部署实战，其余生命周期阶段交由每日自动化补齐 |
| 2026-12-02 | Linux 运维实战系列 10 篇 | 整理用户 101 篇工作笔记按主题合并，专业审视并修正大量技术错误（tcp_tw_recycle 过时参数、Shell 语法错误、GitLab 备份要点等），Linux 分类改为嵌套分组 |
| 2026-12-02 | tongweb-daily-ops.md、tonglinkq-business.md | 自动化选题：TongWeb ③ 日常操作（Commandstool 脚本化部署/启停/滚动发布/巡检），TongLink/Q ② 业务对接（JMS 接入/命名规范/消息模型/可靠性）。补全国产中间件缺失阶段 |
| 2026-12-03 | tongweb-alerting.md、k8s-troubleshooting.md | 自动化选题：TongWeb ④ 监控告警（四层指标/JMX Exporter+Prometheus/命令行诊断/日志/分级告警/Grafana），K8s ⑤ 故障处理（状态速查表+Pod/调度/网络/存储/节点/控制面高频故障+排障命令表）。涉敏审核通过 |
| 2026-12-04 | tongweb-tuning.md、tonglinkq-alerting.md | 自动化选题：TongWeb ⑥ 性能调优（四层模型/JVM+GC/线程池 Little's Law/连接器/JDBC 连接池/压测闭环），TongLink/Q ④ 监控告警（队列深度头号告警/tlqstat+监控中心+JMX Exporter/分级规则/Grafana）。补齐国产中间件缺失阶段 |
| 2026-12-05 | tongweb-troubleshooting.md、tonglinkq-daily-ops.md | 自动化选题：TongWeb ⑤ 故障处理（四步排障路径/启动失败/控制台不可达/日志定位/JVM 线程与 OOM/连接池耗尽/集群失联/处置模板），TongLink/Q ③ 日常操作（启停与 systemd 托管/tlqstat+tlqremote 状态查看/队列与消息管理/日志维护/备份变更/速查表）。涉敏审核通过 |
