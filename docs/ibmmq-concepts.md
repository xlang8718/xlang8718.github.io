# ① IBM MQ 9.3 理论概念与核心架构

> **本文是「IBM MQ 9.3」运维系列的第 ① 篇**，讲产品定位、版本节奏、核心对象模型、消息与通信模型、分布式队列与集群、高可用方案与安全模型。IBM MQ 是 IBM 的商业级消息中间件，以「队列管理器 + 队列 + 通道」为核心，强调**消息的可靠投递与事务一致性**。本文概念与默认值以 IBM MQ 9.3 官方文档为依据，**具体参数名、默认值、版本边界以随版本官方手册为准**。
>
> 参考：[IBM MQ 9.3 文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x) · [Distributed queuing components](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=clusters-distributed-queuing-components) · [Cluster repository](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=components-cluster-repository) · [dspmq](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers)
>
> 相关阅读：[② 安装部署](/ibmmq-deployment) · [③ 业务对接](/ibmmq-business) · [④ 运维操作](/ibmmq-operations) · [⑤ 故障排查](/ibmmq-troubleshooting) · [⑥ 巡检清单](/ibmmq-inspection)

---

## 1. 🧭 产品定位与版本节奏

### 1.1 IBM MQ 是什么

IBM MQ 是一个**消息中间件（Message Oriented Middleware）**，在应用之间以「消息」为载体做异步解耦。它把「发送」和「接收」在时间、空间上解耦：发送方把消息放进队列即可返回，接收方按自己的节奏取走，双方不必同时在线、不必知道对方地址。

与 RocketMQ / Kafka 等分布式消息系统相比，IBM MQ 的设计重心不同：

| 维度 | IBM MQ | RocketMQ / Kafka |
| :--- | :--- | :--- |
| 核心抽象 | 队列管理器 + 队列 + 通道 | Topic + 分区 + 消费组 |
| 强项 | 事务一致性、可靠投递、跨异构系统、金融级稳态 | 高吞吐、水平扩展、大数据管道 |
| 典型场景 | 金融交易、企业系统集成（ESB）、跨主机可靠传输 | 异步解耦、日志采集、流处理 |
| 分发模式 | 点对点队列为主，发布订阅为辅 | 发布订阅为主 |
| 运维形态 | 单机/多实例队列管理器 + 集群 | 分布式集群，节点对等 |

> 💡 一句话理解：RocketMQ/Kafka 擅长「把海量消息分发给很多消费者」，IBM MQ 擅长「保证这条消息不丢、不重、按顺序、事务性地送到对端」。这也是它在银行、保险核心系统长期占据主场的原因。

### 1.2 LTS 与 CD 两条发布线

IBM MQ 有两条发布流，选型时务必分清：

| 发布流 | 含义 | 适用 |
| :--- | :--- | :--- |
| **LTS（Long Term Support）** | 长期支持版本，如 9.3 LTS，按 Fix Pack / 维护级别持续修复 | **生产环境首选**，稳定、补丁周期长 |
| **CD（Continuous Delivery）** | 持续交付版本，如 9.3.x CD，快速引入新特性 | 需要新功能的 PoC / 测试环境 |

- 9.3 LTS 是本文主线。LTS 版本通过 **Fix Pack（如 9.3.0.0 → 9.3.0.x）** 累积修复，具体最新维护级别以 IBM 官方 Fix Pack 清单为准。
- 功能在不同流之间并非完全对齐：例如 JSON 格式 CCDT 自 9.1.2 CD / 9.2 LTS 起可用，9.3 LTS 支持；token 认证要求 9.3.4 CD。凡遇新特性，先确认所在流与最低版本。
- 授权（Entitlement）通过 `setmqinst -l` 设置，如 `hareplica`、`advanced`、`nonprod`，由 ILMT 自动采集用于合规计量（9.3.0 起 IBM i 也支持这些标签）。

> ⚠️ **版本第一坑**：升级集群成员时，**先升级完整存储库（Full Repository），再升级部分存储库**。旧版本的仓库队列无法存储新版本引入的属性（能容忍但不保存），顺序颠倒会导致集群信息丢失。

---

## 2. 🏗️ 核心对象模型

IBM MQ 的一切都围绕**队列管理器（Queue Manager, QMGR）**展开。它是消息的「容器与路由器」，管理队列、通道、监听器等所有对象。

### 2.1 对象层级

```text
队列管理器 QMGR
├── 队列 Queue
│   ├── 本地队列 QLOCAL（真正存消息）
│   │   └── 传输队列 XMITQ（USAGE(XMITQ)，发往远程的中转）
│   ├── 远程队列 QREMOTE（指向远端 QMGR 上的队列）
│   ├── 别名队列 QALIAS（指向本 QMGR 的另一个队列）
│   └── 模型队列 QMODEL（动态队列模板）
├── 通道 Channel
│   ├── 消息通道 SDR / RCVR / SVR / RQSTR / CLUSSDR / CLUSRCVR
│   └── MQI 通道 SVRCONN / CLNTCONN
├── 监听器 Listener（TCP 端口，接收连接）
├── 认证信息 AUTHINFO（CONNAUTH）
└── 系统对象 SYSTEM.*（死信队列、集群仓库队列等）
```

> 📌 对象名**区分大小写**，最长 48 个字符，在同一队列管理器内必须唯一。这是硬性要求，命名规范要提前定好（见 ③ 业务对接）。

### 2.2 队列类型速查

| 类型 | MQSC 关键字 | 作用 | 能否 GET |
| :--- | :--- | :--- | :--- |
| 本地队列 | `QLOCAL` | 实际存储消息 | ✅ |
| 传输队列 | `QLOCAL` + `USAGE(XMITQ)` | 暂存发往远程的消息，由 SDR 通道取走 | 通道取，应用不直接 GET |
| 远程队列 | `QREMOTE` | 本地的「指针」，含 RNAME/RQMNAME/XMITQ | ❌ 只能 PUT |
| 别名队列 | `QALIAS` | 用 TARGQ 指向另一队列，做逻辑解耦 | 取决于目标 |
| 模型队列 | `QMODEL` | 程序请求时动态创建临时队列 | 动态队列可 |
| 集群队列 | 本地队列 + 集群属性 | 集群内任意成员可 PUT，仅宿主可 GET | 仅宿主 |

**死信队列（Dead Letter Queue）** 是一个特殊本地队列，默认名 `SYSTEM.DEAD.LETTER.QUEUE`。注意：创建 QMGR 时它虽被自动创建，但**必须显式指定**（`crtmqm -u <name>` 或 `ALTER QMGR DEADQ(...)`）才会被真正启用。无法投递的消息（如队列名写错）带 `MQDLH` 头进入 DLQ；未配置 DLQ 时，错误可能导致通道关闭、消息滞留在传输队列。DLQ 的 `MAXMSGL` 必须能容纳最大消息加上 MQDLH 头长度。

### 2.3 通道类型与配对规则

通道（Channel）是队列管理器之间、或客户端与队列管理器之间的**单向/双向通信链路**。分三大类：

| 类别 | 类型 | 说明 |
| :--- | :--- | :--- |
| 消息通道 | `SDR` 发送 / `RCVR` 接收 | 单向，双向通信需两个方向各一条 |
| 消息通道 | `SVR` 服务器 / `RQSTR` 请求 | 配合回调场景 |
| 集群通道 | `CLUSSDR` / `CLUSRCVR` | 集群内传输消息与仓库信息 |
| MQI 通道 | `SVRCONN` / `CLNTCONN` | 连接客户端应用与 QMGR，双向 |

**合法配对组合（两端必须兼容）：**

| 本端 | 对端 |
| :--- | :--- |
| SDR | RCVR |
| RQSTR | SVR |
| RQSTR | SDR（回调） |
| SVR（完全限定，含 CONNAME） | RCVR |
| CLUSSDR | CLUSRCVR |

> ⚠️ `CLUSSDR` 只能指向**完整存储库**，不能指向部分存储库或非集群成员，否则会触发 AMQ9427 / AMQ9428。定义错配的通道应尽快删除。

---

## 3. 📨 消息模型与通信模式

### 3.1 消息描述符 MQMD

每条消息都带一个 **MQMD（Message Descriptor）**，描述它的身份与投递语义。关键字段：

| 字段 | 含义 | 运维关注点 |
| :--- | :--- | :--- |
| `Persistence` | 持久 / 非持久 | 持久消息写日志，可恢复；非持久重启后可能丢 |
| `Priority` | 0~9 优先级 | 影响队列内取消息顺序 |
| `MsgId` / `CorrelId` | 消息 ID / 关联 ID | 请求-应答关联、轨迹查询 |
| `ReplyToQ` / `ReplyToQMgr` | 应答队列与队列管理器 | 实现请求-应答模式 |
| `Expiry` | 消息有效期（1/10 秒） | 超时未取自动丢弃 |
| `Format` | 消息体格式 | 决定如何解析负载 |

### 3.2 两种连接模式

| 模式 | 机制 | 特点 |
| :--- | :--- | :--- |
| **绑定模式（bindings）** | 应用与 QMGR 同机，共享内存 IPC | 不经网络，延迟低；应用必须在 QMGR 所在服务器 |
| **客户端模式（client）** | 经 SVRCONN + 监听器走网络 | 应用可独立部署，需装 MQ Client，配置 host/port/channel |

- MQ Client 是可独立安装的组件，装它**不需要**队列管理器。
- 客户端定位通道有三种方式：`MQSERVER` 环境变量（`SVRCONN/TCP/host(port)`）、CCDT、代码中的 MQCD/MQCNO。`MQSERVER` 优先级高于 CCDT。

### 3.3 CCDT（客户机通道定义表）

CCDT 是队列管理器生成的**二进制文件**（9.1.2 CD / 9.2 LTS 起也支持 JSON 格式），存放 `CLNTCONN` 定义，供客户端做多通道故障转移与负载均衡。

- 默认名 `AMQCLCHL.TAB`，默认位置 `/prefix/qmgrs/QMNAME/@ipcc`（UNIX/Linux）。
- 客户端通过 `MQCHLLIB`（目录）+ `MQCHLTAB`（文件名）或 `MQCCDTURL`（远程 URL）定位。
- `DEFINE/ALTER CHANNEL` 会自动更新 CCDT；批量删除 CLNTCONN 后可用 `rcrmqobj -m QM -t clchltab` 重建。

---

## 4. 🌐 分布式队列与集群

### 4.1 分布式排队组件

跨队列管理器传输消息需要：消息通道、消息通道代理（MCA）、传输队列、通道启动器/监听器、通道出口程序。SDR 通道从 XMITQ 取消息发给对端 RCVR，RCVR 把消息落到目标队列。

### 4.2 集群（Cluster）

集群把多个 QMGR 组成一个逻辑整体，简化互联：每个成员只需一条 `CLUSRCVR` 和一条指向完整存储库的 `CLUSSDR`，其余通道自动定义。

| 概念 | 说明 |
| :--- | :--- |
| 完整存储库 Full Repository | 保存集群全部对象信息，建议每集群 **2 个**，互为冗余 |
| 部分存储库 Partial Repository | 只保存本地及本成员用到的对象 |
| `SYSTEM.CLUSTER.REPOSITORY.QUEUE` | 仓库信息以消息形式存于此队列 |
| `SYSTEM.CLUSTER.COMMAND.QUEUE` | 成员请求与接收仓库更新的通道 |

```text
              ┌──────────── 完整存储库 FR1 ────────────┐
              │                  ↔ 互为冗余             │
              └──────────── 完整存储库 FR2 ────────────┘
                    ↑ CLUSSDR          ↑ CLUSSDR
        ┌───────────┴──────┬───────────┴───────────┐
   部分仓库 PR1        部分仓库 PR2             部分仓库 PR3
   （每个成员至少一条 CLUSRCVR，其余通道自动定义）
```

> 💡 集群队列可发布到集群，集群内任意成员都能 PUT，但**只有宿主成员能 GET**。这让「就近发送」成为可能，消费者集中在一处处理。

---

## 5. 🛡️ 高可用方案对比

IBM MQ 提供多种高可用形态，选型是架构设计的关键决策：

| 方案 | 机制 | 平台 | 优点 | 局限 |
| :--- | :--- | :--- | :--- | :--- |
| **多实例 QMGR** | 活动/备用 + 共享文件锁 | Linux/AIX 等 | 无需额外软件，切换秒级 | 依赖 NFS v4 共享存储；故障转移受文件系统 lease 影响，可能分钟级 |
| **RDQM** | DRBD 同步复制 + Pacemaker | 仅 RHEL x86-64 | 三节点 quorum 防脑裂，含 DR 方案 | 依赖内核模块与 `drbdpool` 卷组；ext4 不能动态扩容 |
| **Native HA** | 日志复制，三实例 quorum | 含容器环境 | 容器主推方案，数据同步 | 与 RDQM/多实例是不同方案，勿混用 |
| **集群** | 多 QMGR 分担 | 跨平台 | 扩展性好，无单点 | 解决的是可用性与扩展，不是队列级 HA |

### 5.1 多实例的关键约束

- 数据与日志放共享文件系统，用 `crtmqm -ld /MQHA/logs -md /MQHA/qmgrs QM1` 指定。
- **必须用 NFS v4**（POSIX 兼容、支持 lease 锁），**NFS v3 不支持**；非 Windows 平台禁用 SMB。
- 两机都执行 `strmqm -x QM1`，先拿到 `active` 文件锁的成为 Active，另一台为 Standby（不接受连接）。
- 客户端要配 `ConnectionNameList`（如 `CONNAME('host1(1414),host2(1414)')`）并开启自动重连，才算完整的 HA 闭环。

### 5.2 RDQM 的关键约束

- 只支持 RHEL 7.6+ / 8.2+ / 9 的 x86-64，依赖 DRBD/Pacemaker 内核模块。
- 每节点需名为 `drbdpool` 的 LVM 卷组（不能启用 cluster 标志），文件系统仅 ext4 且不能动态扩容。
- 端口：DRBD TCP 7000-7100、Pacemaker UDP 5404-5407、MQ TCP 1414；SELinux Enforcing 时需 `semanage permissive -a drbd_t`。
- 跨数据中心官方支持最高约 5 ms 延迟，复制链路默认不加密（可用 `-re` 启用 TLS）。

> ⚠️ 多实例与 RDQM 是**两条不同的技术路线**，不要在一个方案里混用概念。选型时先明确：有无共享存储（多实例）、是否纯 RHEL（RDQM）、是否容器化（Native HA）。

---

## 6. 🔐 安全模型三道关

客户端连接能否成功、能否收发消息，要连过三道关。理解这个模型，⑤ 故障排查里的 2035 才不会迷路：

| 关卡 | 组件 | 作用 |
| :--- | :--- | :--- |
| 第一关 | **CHLAUTH**（通道认证） | 基于客户端 IP / 用户 / 通道名映射或阻断，默认三条规则限制特权用户与 SYSTEM.* 通道 |
| 第二关 | **CONNAUTH**（连接认证） | 校验用户名口令（IDPWOS 本地 OS / IDPWLDAP）或证书，默认 `CHCKCLNT(REQDADM)` |
| 第三关 | **OAM**（权限管理） | 校验 CONNECT（QMGR）与 PUT/GET/INQ/BROWSE（队列）等对象权限 |

```text
客户端连接
   → CHLAUTH 决定是否放行、映射到哪个 MCAUSER
   → CONNAUTH 校验口令/证书
   → OAM 检查 MCAUSER 是否有 CONNECT / PUT / GET 权限
   → ✅ 收发消息
```

- **默认三条 CHLAUTH 规则**：① 所有 `*MQADMIN` 用户对任何通道 NO ACCESS；② 任何用户对 `SYSTEM.*` 通道 NO ACCESS；③ 允许非管理员使用 `SYSTEM.ADMIN.SVRCONN`。因此 mqm 组用户走 SVRCONN 默认被挡，业务要单独定义通道并映射专用 MCAUSER。
- 修改 `CONNAUTH` / `AUTHINFO` 后必须 `REFRESH SECURITY TYPE(CONNAUTH)` 才生效；CHLAUTH 规则修改在通道**下次启动**时生效（`STOP CHANNEL` → `START CHANNEL`）。
- OAM 授权即时生效，但要用 `DISPLAY CHSTATUS(*) MCAUSER` 确认最终生效的是哪个用户——2035 最常见的原因就是 MCAUSER 映射到了一个本地不存在或无任何权限的用户。

---

## 7. ✅ 关键知识点回顾

| 概念 | 一句话 |
| :--- | :--- |
| 队列管理器 | 消息中间件的基本管理单元，管理所有对象 |
| 本地队列 / 传输队列 | 真正存消息；XMITQ 是发往远程的中转站 |
| 远程队列 | 本地指针，只 PUT 不 GET，配 RNAME/RQMNAME/XMITQ |
| 通道配对 | SDR↔RCVR、RQSTR↔SVR、CLUSSDR↔CLUSRCVR |
| 绑定 vs 客户端 | 同机共享内存 vs 经 SVRCONN 走网络 |
| CCDT | 存放 CLNTCONN 的二进制表，做客户端故障转移 |
| 完整存储库 | 每集群 2 个，升级时先升它 |
| 安全三道关 | CHLAUTH → CONNAUTH → OAM，2035 逐关排查 |
| HA 三路线 | 多实例（NFS v4）/ RDQM（RHEL）/ Native HA（容器） |

---

## 8. 📚 参考来源与整理说明

**官方参考：**

- [IBM MQ 9.3 官方文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x)
- [Distributed queuing components（通道类型与配对）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=clusters-distributed-queuing-components)
- [Cluster repository（完整/部分存储库）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=components-cluster-repository)
- [dspmq（实例/HA/DR 状态）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers)
- [IBM Support：Configuring and using an IBM MQ 9.3 Multi-Instance in Linux（NFS v4）](https://www.ibm.com/support/pages/node/6985543)

**整理说明：**

- 本文为系列总纲，命令与参数的完整实操见后续 ②~⑤ 篇；概念描述力求与官方一致，凡未在官方页面逐字确认的细节均标注「以随版本官方手册为准」。
- 版本属性（如 JSON CCDT 起始版本、token 认证版本要求、ILMT 标签）随 CD/LTS 流演进，落地前请核对目标环境的具体维护级别。
- 本文所有主机、端口、队列名均为文档示例或占位符，不含任何真实环境信息。

> 下一步：[② 安装部署](/ibmmq-deployment) —— 从版本授权、RPM 安装到创建队列管理器与高可用部署。
