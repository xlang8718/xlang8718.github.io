# ① TongLink/Q 集群部署实战

> **本文是「中间件 / TongLink/Q」运维系列的第 ① 篇**，聚焦把消息中间件集群搭起来并收发第一条消息。后续的「业务对接 → 日常操作 → 监控告警 → 故障处理 → 性能调优 → 巡检预防」阶段将按运维生命周期逐步补齐。
>
> 相关阅读：[RocketMQ运维总览](/rocketmq-overview) · [TongWeb 集群部署实战](/tongweb-cluster)

## 🎯 一、先搞清楚 TongLink/Q 是什么

TongLINK/Q（东方通消息中间件，下文统一写 TongLink/Q）是国产可靠消息传输产品，对标 IBM MQ / RocketMQ。它解决的不是简单"发消息"，而是**多方系统之间在弱网、宕机、异构环境下的可靠数据通信**。

### 产品架构（三大部分）

| 组成 | 说明 |
| :--- | :--- |
| **运行节点（Server Node）** | 一台物理机上的一套运行环境，由配置文件 + 核心进程 + 队列 + 代理进程组成，提供基于队列的消息传输 |
| **队列控制单元（QCU）** | 运行节点内的逻辑单元，负责一组队列的管理与监控（发送、接收、通道维护）。一个节点可建多个 QCU，实现**业务间资源隔离** |
| **监控管理中心** | B/S 架构的 Web 控制台，集中配置与监控全网节点 |
| **开发接口** | C / C++ / C# / Java API，全面支持 **JMS 1.1** 标准，并封装了文件类型 JMS 消息 |

### 版本选型（重要）

| 版本 | 定位 | 架构 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **TongLink/Q 标准版** | 传统队列消息中间件 | 节点 + QCU + 队列，点对点 / 路由 / 发布订阅 | 跨系统可靠传输、文件传输、金融清算（如 CIPS） |
| **TongLink/Q-D** | 分布式消息中间件 | 存储层 + 计算层，Broker 多分区多副本（类 Kafka/Pulsar） | 高吞吐、水平扩展、流处理 |
| **TongLink/Q-CN 集群** | 分布式集群版 | ZooKeeper + BookKeeper + Broker | 大规模分布式部署 |

> ⚠️ **本文以最通用的"标准版"为主**，讲单机安装 + 队列级集群；Q-D / CN 版部署差异较大（依赖 ZK、Broker、管理控制台），文末给出指引。**采购部署前务必确认手上是哪个版本**，配置文件完全不同。

## 🔌 二、端口规划（先放行防火墙）

标准版默认端口如下，安装前必须在防火墙放行：

| 端口 | 用途 | 备注 |
| :--- | :--- | :--- |
| **10024** | JMS 接口默认侦听 | 应用通过 JMS 连接此端口 |
| **10261** | 客户端端口 | 默认关闭；在 `tlq_qcu名.conf` 中设 `CliBrokerStatus = 1` 开启 |
| **10003** | Server-Server 通信 | 节点间传输使用 |
| **10252** | 监控端口 | 默认不启动；在 `tlsys.conf` 配置，用 `tlqremote` 启动 |

```bash
# CentOS / RHEL
firewall-cmd --zone=public --add-port=10024/tcp --permanent
firewall-cmd --zone=public --add-port=10261/tcp --permanent
firewall-cmd --zone=public --add-port=10003/tcp --permanent
firewall-cmd --zone=public --add-port=10252/tcp --permanent
firewall-cmd --reload
```

## 📋 三、环境规划

| 项目 | 要求 |
| :--- | :--- |
| CPU 平台 | x86_64（兆芯/海光/Intel/AMD）、aarch64（鲲鹏/飞腾）、mips64el（龙芯） |
| 操作系统 | 麒麟、统信 UOS、CentOS 等国产/主流 Linux |
| JDK | 1.5 及以上（生产建议 JDK 8） |
| 磁盘 | 安装目录 ≥ 500M；日志/收发文件/队列数据建议 ≥ 10G，队列多则增加 |
| 用户 | 专用 `tlq` 用户（不要用 root 直接跑） |
| 授权 | `license.dat` 授权文件 |

安装包命名规则（按平台选）：

```
Install_TLQ_Standard_Linux2.6.32_x86_64_8.1.16.0.tar.gz   # x86
Install_TLQ_Standard_Linux4.14.0_aarch64_8.1.x.x.tar.gz     # ARM
Install_TLQ_Standard_Linux4.19.90_mips64el_8.1.15.x.x.tar.gz # 龙芯
```

## 📦 四、安装步骤

### 1. 创建用户与解压

```bash
# 创建专用用户组与用户
groupadd tlq
useradd -m -g tlq tlq
passwd tlq

# 切换到安装目录并解压
cd /home/tlq
tar -xzvf Install_TLQ_Standard_Linux2.6.32_x86_64_8.1.16.0.tar.gz

# 放置授权文件
cp license.dat /home/tlq/TLQ8/
chown -R tlq:tlq /home/tlq/TLQ8
```

### 2. 配置环境变量（tlq 用户下执行）

```bash
su - tlq
cd /home/tlq/TLQ8/

# 把 setp 中设置追加到用户环境变量
cat ./setp >> ~/.bash_profile
vi ~/.bash_profile
# 确认 TLQHOMEDIR 指向服务端主目录
TLQHOMEDIR=/home/tlq/TLQ8
export TLQHOMEDIR

source ~/.bash_profile

# 验证环境变量
env | grep TLQ
```

目录结构速览：

```
/home/tlq/TLQ8/
├── bin/          # 可执行命令（tlq、tlqremote 等）
├── etc/          # 配置文件（tlsys.conf、tlq_qcu*.conf）
├── lib/          # 动态库
├── logs/         # 日志
├── samples/      # 示例（Java/C 收发消息 Demo）
└── license.dat
```

## ⚙️ 五、核心配置

### 1. 开启客户端端口

编辑 `etc/tlq_qcu1.conf`（qcu1 为默认 QCU 名）：

```ini
# 客户端使用端口，默认关闭；设为 1 开启 10261
CliBrokerStatus = 1
```

### 2. 配置监控端口（可选）

编辑 `etc/tlsys.conf`，按需配置 10252 监控端口，然后用 `tlqremote` 启动监控进程。

### 3. 消息持久化

队列文件默认落在安装目录下，生产建议把队列/日志目录挂载到独立数据盘，并在配置中指定磁盘路径与容量上限，避免队列写满系统盘。

## 🚀 六、启动与停止

```bash
# 启动 TongLink/Q
tlq

# 查看进程与端口
ps -ef | grep tlq
netstat -tunlp | grep -E '10024|10261|10003|10252'

# 停止（正常）
tlq -cstop

# 强制停止（异常时使用）
tlq -cabort
```

> ⚠️ 生产环境**优先用 `tlq -cstop` 正常停止**，保证队列消息落盘、通道状态正常关闭；`-cabort` 只在进程卡死时使用，可能丢失未落盘消息。

## ✅ 七、收发第一条消息（验证必做）

安装包自带 Java Demo，路径 `samples/demo_java/base/`：

```bash
cd /home/tlq/TLQ8/samples/demo_java/base/

# 发送消息：java SendMsg <QCU名> <队列名> <类型> <是否持久化>
javac SendMsg.java
java SendMsg qcu1 lq B no

# 接收消息：java GetMsg <QCU名> <队列名> <超时毫秒>
javac GetMsg.java
java GetMsg qcu1 lq 1000
```

### JMS 接入示例（Spring Boot / Java）

应用和 TLQ 服务端不在同一台机器时，把 `127.0.0.1` 换成服务端实际 IP，端口用 JMS 接口的 `10024`：

```java
import com.tongtech.tmqi.QueueConnectionFactory;
import javax.jms.*;

QueueConnectionFactory factory = new QueueConnectionFactory();
// 设置服务端地址：tcp://<服务端IP>:10024
// 创建 QueueConnection -> QueueSession -> QueueSender/QueueReceiver
```

> 接入细节（含 Spring Boot 整合、JNDI、文件消息）将在 ② 业务对接篇展开。

## 🔗 八、队列级集群配置

TongLink/Q 支持**队列级集群**，通过集群提升处理能力，节点数可动态调整，支持两类方式：

| 方式 | 说明 |
| :--- | :--- |
| **线路备份** | 主线路故障自动切到备线路，保证传输不中断 |
| **负载均衡** | 多节点分担消息流量，支持动态/静态负载、基于内容的路由、客户端连接池集群 |

配置思路（标准版）：
1. 在多个节点分别安装 TongLink/Q，确保 `10003`（Server-Server）端口互通；
2. 在监控管理中心或配置文件中把节点加入同一集群，定义队列路由与备份线路；
3. 配置消息路由备份、故障节点智能切换策略；
4. 用管理控制台观察各节点的队列深度、通道状态，验证故障切换。

> 提示：不同版本的集群配置项名称差异较大，**以随版本的《集群管理指南》为准**；Q-D / CN 版请使用 `bin/tong-daemon start broker` + `bin/tong-admin brokers list <clusterName>` 等命令，并依赖 ZooKeeper 集群。

## ⚠️ 九、常见坑速查

| 现象 | 原因 | 处理 |
| :--- | :--- | :--- |
| 客户端连不上 | 10261 未开启或防火墙未放行 | `CliBrokerStatus = 1`，放行 10261 |
| JMS 连接失败 | 10024 未放行 / 地址写错 | 核对 JMS 端口与应用配置地址 |
| 节点间不通 | 10003 未放行 | 放行 Server-Server 端口 |
| 消息堆积不消费 | QCU 队列配置错误 / 应用未消费 | 检查 QCU 状态与消费端进程 |
| 授权失败 | license.dat 未放主目录 / 授权 IP 不符 | 放到 `TLQ8/`，核对授权信息 |
| 权限问题 | 用 root 解压后 tlq 用户无权限 | `chown -R tlq:tlq /home/tlq/TLQ8` |
| 停止后消息丢失 | 用了 `-cabort` 强制停止 | 改用 `-cstop` 正常停止 |

## 🏷️ 十、dev / prod 配置建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| 部署 | 单机 + 默认 QCU | 多节点队列集群 + 线路备份 |
| 客户端端口 | 默认关闭即可 | 按需开启 10261 并限制来源 IP |
| 磁盘 | 安装盘即可 | 队列/日志独立数据盘，监控水位线 |
| 安全 | 默认配置 | 节点认证、SSL/国密、传输加密、配置加密、审计日志 |
| 监控 | 命令行查看 | 启用 10252，接入 B/S 监控管理中心集中告警 |
| 启停 | `tlq` / `tlq -cstop` | 纳入 systemd 托管 + 标准变更 SOP |

## 🔜 下一步

- ② 业务对接规范：JMS 接入、队列/QCU 命名、消息模型选型、可靠性设计
- ③ 日常操作速查：命令行与控制台常用操作、变更台账
- ④ 监控告警建设：队列深度、通道状态、消息堆积指标
- ⑤ 故障处理手册：按现象索引排查
- ⑥ 性能调优指南：QCU 数量、队列参数、压缩与流量控制
- ⑦ 巡检工作清单：日/周/月检项

> 官方参考：东方通官网 TongLINK/Q 产品页与随版本《安装手册》《集群管理指南》。本文以标准版 8.1.x 为准，Q-D / CN 版请核对对应文档。
