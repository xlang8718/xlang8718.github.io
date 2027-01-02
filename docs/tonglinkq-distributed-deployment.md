# 专题：TongLink/Q Q-D / Q-CN 分布式版部署与高可用

> **本文是「中间件 / TongLink/Q」技术栈的深化专题**。[① 集群部署实战](/tonglinkq-cluster) 至 [⑦ 巡检工作清单](/tonglinkq-inspection) 覆盖标准版（节点 + QCU + 队列）的运维生命周期；本篇聚焦 **Q-D 与 Q-CN 两个分布式版本**的架构分岔、组件部署顺序、协议兼容与高可用设计，回答「手上项目该选哪个版本、部署时先起谁、扩容会不会触发数据大搬迁」。
>
> 相关阅读：[① 集群部署实战](/tonglinkq-cluster) · [② 业务对接规范](/tonglinkq-business) · [③ 日常操作速查](/tonglinkq-daily-ops) · [④ 监控告警建设](/tonglinkq-alerting) · [⑤ 故障处理手册](/tonglinkq-troubleshooting) · [⑥ 性能调优指南](/tonglinkq-tuning) · [⑦ 巡检工作清单](/tonglinkq-inspection)

---

## 1. 🧭 先分清三版：标准版、Q-D、Q-CN

TongLink/Q 同一品牌下有**三套架构完全不同的产品形态**，安装包、配置文件、运维命令与客户端协议均不通用。选型阶段搞错版本，后续几乎等于重做。

| 版本 | 架构形态 | 客户端 / 协议 | 核心优势 | 典型场景 |
| :--- | :--- | :--- | :--- | :--- |
| **TongLink/Q 标准版** | 运行节点 + QCU + 队列 + 监控管理中心 | C / C++ / C# / Java API、JMS 1.1、文件消息 | 点对点 / 路由 / 发布订阅、弱网可靠传输、金融清算级可控 | 跨系统可靠传输、文件传输、既有队列业务 |
| **TongLink/Q-D（TLQ-D）** | 存储层 + 计算层，Broker 多分区多副本 | **全面兼容 Apache Kafka 协议**，可平滑替换 Kafka | 高吞吐低延迟、亿级消息堆积、横向扩容、SASL_SSL + ACL | 从 Kafka 信创迁移、日志/流数据收集、ITSM 工单总线 |
| **TongLink/Q-CN（云原生版）** | 存算分离：客户端接入层 + 无状态 Broker + BookKeeper 存储 + ZooKeeper 元数据 | Pulsar / Kafka / AMQP 协议客户端；Java / C++ / Python / Go 原生 API | 消息队列与流数据双模、Quorum 强一致、跨地域同步、多租户与国密 | 云原生 / K8s 部署、双中心双活、金融核心交易与信创替代 |

> ⚠️ **选型铁律**：标准版按「队列 + 通道」建模，Q-D / Q-CN 按「Topic + 分区 + 副本 / 订阅」建模。老业务若依赖标准版的队列路由、文件消息与 QCU 隔离，**不要为了吞吐直接迁到 Q-D/Q-CN**，需先做消息模型改造。

**决策速查**：

- 只需要兼容现有 Kafka 客户端、替换开源 Kafka，且追求部署简单 → **Q-D**。
- 需要存算分离、多租户、四种订阅模式、跨地域复制、K8s 弹性伸缩与国密 → **Q-CN**。
- 需要强可靠的点对点队列传输、文件类型消息与既有 TongLink/Q 资产 → **标准版**。

本文涉及 Q-D / Q-CN 的安装包名、配置项名、命令字、端口与默认值**一律标注「以随版本官方手册为准」**，仅给出部署顺序与可落地的骨架；文中 `<zk-host>`、`<broker-host>`、`<bookie-host>`、`<license-server>` 与 `192.0.2.x`（RFC 5737 文档保留地址）均为占位示例。

---

## 2. 🏗 架构拆解：部署前必须记住的组件职责

### 2.1 Q-CN 五层组件（存算分离）

依据东方通官方产品页，TongLINK/Q-CN 自上而下由以下部分构成：

| 层 | 组件 | 职责 | 扩缩容影响 |
| :--- | :--- | :--- | :--- |
| 客户端接入层 | Producer / Consumer | 使用 Pulsar / Kafka / AMQP 协议或原生 API 生产消费 | 无状态，随业务伸缩 |
| 计算层 | **Broker（无状态）** | 数据分发、负载均衡、作为存储层客户端读写；部分决定吞吐 | 节点对等，可快速横向扩缩，历史数据无需 rebalance |
| 存储层 | **BookKeeper（Bookie）** | 多副本分片存储、读写与 I/O 隔离、副本自动恢复；决定可靠性与堆积能力 | 按存储容量与副本数扩容，支持机架感知 |
| 元数据层 | **ZooKeeper（ZK）** | 保存集群全部元数据与协调信息 | 奇数节点（通常 3 或 5），是集群可用性关键点 |
| 监管控 | 控制台 + **Prometheus + Grafana** | 集群管理操作与指标采集、告警 | 可独立部署，生产建议与数据面隔离 |

**关键设计收益**：Broker 无状态意味着「加 Broker 只扩计算吞吐，不搬历史数据」；Bookie 分片存储意味着「加 Bookie 只扩存储与堆积容量」。这与标准版的队列数据跟随节点、Q-D 的分区副本跟随 Broker 有本质区别。

### 2.2 Q-D 架构（Broker 分区多副本）

- **存储层**：主题消息切分为多个分区，分散存储在多个 Broker；每个分区可配置多个副本，分布在不同 Broker，同步落盘 + 多副本冗余提供高可靠与故障容错。
- **计算层**：Producer / Consumer 完全解耦，生产者发送前分批与压缩，提高吞吐、降低延迟。
- **控制台**：集群仪表盘、节点/主题/消费者组概览、参数配置与查询统计、身份认证与授权（SASL_SSL / ACL）、多维度监控告警。
- **协议兼容**：全面兼容 Apache Kafka 协议，现有 Kafka 生态客户端通常无需改代码即可平滑迁移（协议细节与版本支持范围以随版本官方手册为准）。

---

## 3. 📋 部署前置：规划、许可与环境基线

### 3.1 节点角色规划示例（Q-CN 最小生产形态）

| 节点 | 角色 | 说明 |
| :--- | :--- | :--- |
| `<zk-1>` ~ `<zk-3>` | ZooKeeper（3 节点） | 元数据与协调；与 Bookie 混部时须错开监控端口 |
| `<bk-1>` ~ `<bk-3>` | BookKeeper（3 节点） | journal 与 ledger 目录建议分盘，提升写稳定性 |
| `<broker-1>` ~ `<broker-3>` | Broker（3 节点，无状态） | 对外提供 Pulsar / Kafka / AMQP 接入 |
| `<console-host>` | 管理控制台 + Prometheus/Grafana | 生产建议独立部署 |

> ⚠️ 以上为**架构示意**，最小节点数、副本数、Quorum 写读参数与是否允许混部，均以所采购版本的官方部署手册与License 授权约束为准。dev 环境可单机或三节点混部，prod 环境严禁所有元数据节点与存储节点同机。

### 3.2 检查清单

| 检查项 | 要求 | 验证方式 |
| :--- | :--- | :--- |
| 操作系统 / CPU | x86_64、aarch64 等国产化平台支持范围以随版本官方手册为准 | `uname -m`、发行版版本 |
| JDK | 版本要求随产品版本变化（部分 10.x 要求 JDK 17 及以上） | `java -version` |
| 时间同步 | 全节点 NTP/Chrony 同步，避免证书、元数据与日志时序错乱 | `chronyc tracking` |
| 主机名解析 | 全部节点双向解析，禁止依赖临时 IP 直连 | `getent hosts <zk-host>` |
| 端口放行 | ZK、Bookie、Broker 服务端口与控制台端口按官方端口表放行 | `ss -lntp`、防火墙策略 |
| 磁盘 | journal 与 ledger 分目录/分盘；预留清理与副本恢复空间 | `df -h`、`lsblk` |
| License | 授权文件 / License Server 与部署节点绑定信息提前确认 | 按厂商授权流程获取 |
| 部署用户 | 专用普通用户（如 `tlq` / `tlqcn`），禁止 root 直接运行 | `id <deploy-user>` |

```bash
# 通用前置检查（占位符按实际环境替换）
java -version
chronyc tracking
for h in <zk-1> <zk-2> <zk-3> <bk-1> <bk-2> <bk-3> <broker-1> <broker-2> <broker-3>; do
  getent hosts "$h" || echo "DNS 解析失败: $h"
done
df -h /data /data/journal /data/ledgers
```

---

## 4. ⚙️ Q-CN 部署顺序：ZK → 元数据 → BookKeeper → Broker → 监管控

**顺序不可颠倒**：ZK 未形成仲裁前初始化元数据会失败；Bookie 未注册前启动 Broker 会导致分区/分片写入失败。以下为部署骨架，具体脚本名、参数名与配置项以随版本官方手册为准。

### 4.1 部署并启动 ZooKeeper 集群

```ini
# conf/zookeeper.conf 骨架示意（键名与取值以随版本官方手册为准）
dataDir=/data/zk/data
dataLogDir=/data/zk/logs
clientPort=2181
server.1=<zk-1>:2888:3888;2181
server.2=<zk-2>:2888:3888;2181
server.3=<zk-3>:2888:3888;2181
```

```bash
# 各节点写入唯一 myid（示例：节点 1）
echo 1 > /data/zk/data/myid
# 启动脚本名以随版本官方手册为准，此处仅示意
bin/tong-daemon start zookeeper
# 检查仲裁：在任意 ZK 节点执行客户端检查
bin/tong zookeeper-shell ls /
```

> ⚠️ 若 ZK 与 Bookie 混部，监控 HTTP 端口需错开，避免端口冲突；启动初期个别节点因启动快慢报连接错误属常见现象，待仲裁形成后会自动重连，**不要反复清空 dataDir 重启**。

### 4.2 初始化集群元数据

```bash
# 仅在 ZK 集群就绪后执行一次；参数名与安全连接方式以随版本官方手册为准
bin/tong initialize-cluster-metadata \
  --cluster <cluster-name> \
  --metadata-store zk:<zk-1>:2181,<zk-2>:2181,<zk-3>:2181 \
  --configuration-metadata-store zk:<zk-1>:2181,<zk-2>:2181,<zk-3>:2181 \
  --web-service-url http://<broker-1>:8080,http://<broker-2>:8080,http://<broker-3>:8080 \
  --broker-service-url pulsar://<broker-1>:6650,pulsar://<broker-2>:6650,pulsar://<broker-3>:6650
```

> ⚠️ 元数据初始化是**一次性动作**，重复执行或改动 `--cluster` 名称可能导致集群元数据混乱；生产环境执行前须备份 ZK 数据并核对授权信息。

### 4.3 部署 BookKeeper 存储层

```ini
# conf/bookkeeper.conf 骨架示意（键名与取值以随版本官方手册为准）
advertisedAddress=<bk-1>
zkServers=<zk-1>:2181,<zk-2>:2181,<zk-3>:2181
journalDirectory=/data/bk/journal
ledgerDirectories=/data/bk/ledgers
httpServerEnabled=false
```

```bash
# 逐节点启动 Bookie 并做写入自检（命令以随版本官方手册为准）
bin/tong-daemon start bookie
bin/bookkeeper shell bookiesanity
```

**生产要点**：

- journal 与 ledgers 使用不同物理盘，避免写放大与 I/O 互相拖累。
- Bookie 副本数、写 Quorum（Ensemble / Write Quorum / Ack Quorum）与机架感知策略，**以随版本官方手册与业务可靠性等级为准**；dev 可从最小副本起步，prod 须按容灾域规划。
- 副本自动恢复依赖 Bookie 在线数量与可用空间，扩容后需关注 Under-Replicated Ledger 收敛。

### 4.4 部署 Broker 计算层

```ini
# conf/broker.conf 骨架示意（键名与取值以随版本官方手册为准）
clusterName=<cluster-name>
metadataStoreUrl=zk:<zk-1>:2181,<zk-2>:2181,<zk-3>:2181
configurationMetadataStoreUrl=zk:<zk-1>:2181,<zk-2>:2181,<zk-3>:2181
advertisedAddress=<broker-1>
brokerServicePort=6650
webServicePort=8080
```

```bash
# 启动并列出 Broker（命令以随版本官方手册为准）
bin/tong-daemon start broker
bin/tong-admin brokers list <cluster-name>
```

Broker 无状态，可按吞吐线性增加；新增 Broker 后先确认注册成功与负载均衡生效，再放量新 Topic。接入层协议端口、TLS/国密配置与 SASL 认证方式以随版本官方手册为准。

### 4.5 监管控接入

- 控制台：按官方手册部署并绑定集群元数据地址，配置租户 / 命名空间 / 主题三级权限与审计日志。
- 指标：官方架构明确采用 **Prometheus + Grafana** 采集与告警；采集端点、指标名与告警规则以随版本官方手册为准。
- 建议至少覆盖：ZK 仲裁状态、Bookie 在线数与磁盘余量、Broker 在线数、Topic 消息堆积、订阅 backlog、生产/消费失败率。

---

## 5. 🔌 Q-D 部署要点：Kafka 协议平滑替换

Q-D 的部署重心不在多组件编排，而在**分区副本规划与安全/控制台接入**：

| 环节 | 关注点 |
| :--- | :--- |
| 节点与磁盘 | Broker 多节点部署，各节点独立数据盘；容量为「消息速率 × 保留时长 × 副本数 × 冗余系数」 |
| Topic 规划 | 分区数决定并发上限，副本数决定容错能力；分区与副本参数以随版本官方手册为准 |
| 协议兼容 | 兼容 Apache Kafka 协议，客户端 bootstrap 指向 Q-D Broker 地址即可迁移；SDK 版本兼容性须实测 |
| 安全 | 支持 SASL_SSL 身份认证、数据通道加密与 ACL 授权；生产必须启用 |
| 控制台 | 集群仪表盘、节点/主题/消费者组概览、参数配置、查询统计与多维度告警 |

**迁移三步法（dev → prod）**：

1. **dev 验证**：用现有 Kafka 客户端连 Q-D，覆盖生产、消费、事务/幂等（若使用）、消费组重平衡与消息格式。
2. **影子流量**：业务侧双写或以只读消费比对，验证顺序性、积压与延迟指标。
3. **prod 切换**：先切非核心 Topic，观察控制台健康状态与消息流入/流出，再按批次切换核心 Topic；保留回滚开关与旧集群只读窗口。

> ⚠️ 「兼容 Kafka 协议」不等于「所有 Kafka 特性零差异」。客户端 SDK 版本、协议特性、压缩算法与配置项支持范围**以随版本官方手册与实测结果为准**，禁止仅凭协议兼容声明直接全量切换核心交易链路。

---

## 6. 🛡 高可用与扩缩容设计

| 维度 | Q-D | Q-CN |
| :--- | :--- | :--- |
| 故障域 | 多 Broker + 分区多副本；Broker 故障时其他副本继续服务 | ZK 仲裁 + Bookie 多副本 Quorum + Broker 无状态快速容错 |
| 横向扩容 | 加 Broker 扩容量与吞吐，配合分区数调整提升并发 | 加 Broker 扩计算、加 Bookie 扩存储，历史数据无需 rebalance |
| 跨地域 | 按版本能力评估镜像/同步方案 | 官方支持主备、主主、汇聚、分发、多机房同步等组网 |
| 数据生命周期 | 按 Topic 保留策略与磁盘容量规划 | Retention / TTL / Backlog；历史冷数据可转移对象存储 |
| 租户隔离 | ACL 与控制台授权 | 多租户隔离、机架感知、按计算/存储资源分配的分级隔离 |

**交付验收清单**：

- [ ] 元数据层（ZK）具备奇数节点与仲裁，单节点停机后集群仍可读写。
- [ ] 存储副本分布跨故障域，避免出现「同分区多副本同机/同机架」。
- [ ] 模拟停 1 台 Broker（Q-CN 再停 1 台 Bookie），消息生产消费不中断、无数据丢失。
- [ ] 控制台、Prometheus + Grafana 指标与告警可正常采集，授权与审计生效。
- [ ] 完成一次扩容演练与一次恢复演练，记录耗时与影响面。

---

## 7. ⚠️ 常见坑与 dev / prod 建议

| 常见坑 | 现象 | 规避 |
| :--- | :--- | :--- |
| 把标准版配置套到 Q-D/Q-CN | 启动报配置项不存在或节点无法组网 | 三版配置体系独立，安装前确认产品版本与安装包 |
| ZK 未就绪就初始化元数据 / 启 Broker | 初始化失败、Broker 反复注册失败 | 严格按 ZK → 元数据 → Bookie → Broker 顺序，每步验证 |
| 重复执行元数据初始化 | 集群元数据紊乱、旧数据不可见 | 初始化只做一次并留档；重建须走官方恢复流程 |
| Bookie journal 与 ledger 同盘 | 写延迟抖动、副本恢复拖慢整盘 | 分盘部署，预留副本恢复与清理空间 |
| 混部端口冲突 | 监控/服务端口占用导致组件起不来 | 统一端口规划表并提前 `ss -lntp` 核对 |
| License 绑定信息未对齐 | 服务启动后授权校验失败 | 部署前核对授权范围、节点标识与 License Server 连通性 |
| 误以为「Kafka 协议兼容 = 全特性一致」 | 客户端高级特性异常 | dev 用真实业务客户端逐项实测，差异以官方手册为准 |
| 生产关闭认证与审计 | 越权生产/消费，合规不通过 | SASL_SSL / ACL / 国密 / 审计按等保要求开启 |

**环境差异**：

- **dev**：单机或三节点混部即可，重点验证协议兼容、消息模型与订阅模式；允许使用较短保留时间与更小副本数。
- **prod**：元数据、存储、计算、监管控分层部署；开启认证授权、审计与国密（如合规要求）；建立容量水位线、跨地域同步与恢复演练制度；任何配置项取值须以随版本官方手册和压测结果共同确定。

---

## 8. 📚 参考来源与整理说明

- 东方通官网：《分布式消息中间件 TongLINK/Q-D》产品页（架构、分区副本、Kafka 协议兼容、SASL_SSL/ACL、控制台能力）。
- 东方通官网：《云原生消息中间件 TongLINK/Q-CN》产品页（存算分离五层架构、Quorum、四种订阅模式、多协议客户端、跨地域同步、Prometheus + Grafana 监管控）。
- 东方通网信：《东方通云原生消息中间件入选 2025 年信息技术应用创新典型解决方案》（物理机/虚拟机/Docker/K8s 部署形态、多租户与国密、双中心双活实践）。
- 社区公开部署指引（TLQ-CN 10.x 手工部署步骤）：仅用于梳理组件启动顺序与配置骨架，具体命令与参数**不作为权威取值**，生产须以随版本官方安装部署手册为准。

> **整理说明**：国产商业中间件的版本号、安装包名、配置项键名、脚本名、端口、副本/Quorum 取值与授权方式随版本差异较大，本文一律标注「以随版本官方手册为准」，不固化未核实取值；文中所有主机、集群名与授权服务地址均为占位符或 RFC 5737 文档保留地址，不含真实资产信息。
