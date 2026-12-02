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
| Kubernetes | ① 集群部署 | k8s-storage.md | 手动 |
| Kubernetes | ③ 日常操作 | kubectl-command.md | 手动 |
| Kubernetes | ④ 监控告警 | k8s-alerting.md | 自动 2026-12-02 |
| 中间件/RocketMQ | ① 集群部署 | rocketmq-cluster.md | 手动 |
| 中间件/RocketMQ | ② 业务对接 | rocketmq-business.md | 手动 |
| 中间件/RocketMQ | ③ 日常操作 | rocketmq-daily-ops.md | 手动 |
| 中间件/RocketMQ | ④ 监控告警 | rocketmq-alerting.md | 手动 |
| 中间件/RocketMQ | ⑤ 故障处理 | rocketmq-troubleshooting.md | 手动 |
| 中间件/RocketMQ | ⑥ 性能调优 | rocketmq-tuning.md | 手动 |
| 中间件/RocketMQ | ⑦ 巡检预防 | rocketmq-inspection.md | 手动 |
| 中间件/TongWeb | ① 集群部署 | tongweb-cluster.md | 手动 2026-12-02 |
| 中间件/TongLink/Q | ① 集群部署 | tonglinkq-cluster.md | 手动 2026-12-02 |

## 待覆盖（优先级从高到低）

优先补齐各技术栈缺失的生命周期阶段：

- **Network**：③ 日常操作、④ 监控告警、⑤ 故障处理、⑥ 性能调优、⑦ 巡检预防（② 业务对接对网络不适用，可跳过）
- **Linux**：① 集群部署（环境初始化）、② 业务对接（可跳过）、③ 日常操作、④ 监控告警、⑥ 性能调优、⑦ 巡检预防
- **Kubernetes**：② 业务对接、⑤ 故障处理、⑥ 性能调优、⑦ 巡检预防
- **Docker**：② 业务对接（可跳过）、④ 监控告警、⑥ 性能调优、⑦ 巡检预防
- **中间件/TongWeb**：② 业务对接、③ 日常操作、④ 监控告警、⑤ 故障处理、⑥ 性能调优、⑦ 巡检预防（① 已完成；Commandstool 脚本化部署、JMX/REST/SNMP 监控、线程池调优是重点）
- **中间件/TongLink/Q**：② 业务对接（JMS 接入、QCU 命名）、③ 日常操作、④ 监控告警、⑤ 故障处理、⑥ 性能调优、⑦ 巡检预防（① 标准版已完成；Q-D / Q-CN 分布式版部署可另开专题）
- **中间件**：可引入 Kafka / Redis / MySQL 等新技术栈，按 7 阶段展开

## 更新日志

| 日期 | 文章 | 备注 |
| :--- | :--- | :--- |
| 2026-12-02 | k8s-alerting.md、docker-troubleshooting.md | 首次自动执行手动模拟 |
| 2026-12-02 | tongweb-cluster.md、tonglinkq-cluster.md | 手动新增两个国产中间件产品的部署实战，其余生命周期阶段交由每日自动化补齐 |
