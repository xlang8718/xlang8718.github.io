# OpenStack 故障专项：RabbitMQ 分区与 Galera 仲裁丢失引发的控制面雪崩

> **本文是「OpenStack 典型故障专项」第 3 篇**，是 [① 总体架构与部署](/openstack-cluster) 与 [⑥ 可观测性与告警](/openstack-tuning) 中「控制面高可用」部分的单场景深化。本文只讲一类**多个不相关服务同时异常、但每个服务日志都看不出根因**的故障：实例卡在 BUILD、卷挂不上、agent 时 up 时 down、API 超时——根因往往不在这些服务本身，而在它们共享的两块控制面基石：**RabbitMQ 消息队列（oslo.messaging RPC 总线）** 与 **Galera 数据库集群（仲裁/主组件）**。
>
> 官方依据：OpenStack Operations Guide《RabbitMQ troubleshooting》、Galera Cluster《Galera status variables》、RabbitMQ《Partitions / Network partition handling》与 oslo.messaging 配置项说明。**命令、配置参数名、默认值与阈一律以当前集群版本与随版本官方手册为准**。
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [⑦ 高可靠与故障域设计](/openstack-inspection) · [专项·Overlay MTU 黑洞](/openstack-fault-mtu-blackhole)

---

## 1. 🎬 故障现场：整个控制面「同时生病」

```text
T+0   监控：nova / cinder / neutron 多个服务同时告警，但没有单点故障迹象
T+0   业务：新建实例卡在 BUILD，volume attach 挂起，网络 agent 频繁 up/down 抖动
T+2   运维逐服务排查：每个服务日志都是 "connection closed" / "MessagingTimeout"
T+3   看 CPU/内存：控制节点资源充裕，服务进程都在，看起来「都活着」
T+5   重启了几个异常服务，短暂恢复后又迅速劣化 —— 方向开始跑偏
T+10  偶然查 rabbitmqctl cluster_status：发现 partitions 非空 / 某节点掉出集群
```

最迷惑人的地方：**故障表现在 N 个上层服务，根因却在它们共享的底层总线上**。因果链是：

```text
OpenStack 服务之间不直接调用，全部经 oslo.messaging 走 RabbitMQ（RPC 总线）
        ↓
控制节点网络抖动 / 内存磁盘告警 / 分区 → RabbitMQ 阻塞发布者或分裂为多个分区
        ↓
消息发不出去 / 发出去没人消费 / 回复队列不可达 → RPC 超时（MessagingTimeout）
        ↓
上层服务表现为：BUILD 卡住、attach 挂起、agent 心跳丢失被标记 down
        ↓
若同时数据库 Galera 失去仲裁（NON_PRIMARY）→ 写操作被拒 → 雪崩放大
        ↓
运维只看上层服务日志、逐个重启 → 治标不治本，反复复发的「灵异故障」
```

> ⚠️ **先留证再动手**：RabbitMQ 的 `cluster_status` / `list_queues` / `list_alarms` 与 Galera 的 `SHOW STATUS LIKE 'wsrep%'` 输出，在重启服务或重置分区后会变化，取证窗口一旦被「重启大法」抹掉就无法复盘。分区恢复涉及选择权威分区、丢弃另一分区数据，**属于可能丢数据的决策，必须留存现场并取得业务授权**。

---

## 2. 🔬 机理：两条共享基石如何拖垮整个控制面

### 2.1 RabbitMQ：所有服务的 RPC 总线

OpenStack 内部服务通过 oslo.messaging 经 RabbitMQ（AMQP 0-9-1）通信，创建一台实例的调用链大致是：

```text
客户端 → nova-api → RabbitMQ（/nova 队列）→ nova-conductor
       → RabbitMQ → nova-scheduler / Placement → nova-compute（真正 build）
```

任一环到 RabbitMQ 的连接断了，操作就卡住。Oslo.messaging 的 RabbitMQ 驱动（底层 kombu）会在日志里留下 `Connection ... failed`、`Channel closed by server`、`MessagingTimeout` 等信号。

官方 Operations Guide 明确几类典型诱因：

| 诱因 | 表现 | 官方处置入口 |
| :--- | :--- | :--- |
| RabbitMQ 服务 hang（重启/停止时常见） | 连接失败、队列无消费者 | 逐节点手工 stop/start，`cluster_status` 查分区 |
| 集群分区（partition） | 节点对队列状态认知不一致，RPC 行为随机 | `rabbitmqctl cluster_status` 看 partitions 段 |
| 内存/磁盘告警 | 达到阈值后**停止所有 exchange/queue 处理**，直到告警恢复 | `rabbitmqctl status` 看 alarms，`collect_statistics_interval` |
| 文件描述符耗尽 | 云规模扩大后连接数超过限制 | `rabbitmqctl status` 看 file_descriptors，`limits.conf` |
| 管理库内存膨胀（特定 3.4.x / 3.6.x） | 单节点达内存阈值 → 全局处理暂停 | `collect_statistics_interval` 调到 30000~60000ms 或关统计 |

> 📌 官方明确：**自 Liberty 版本起，OpenStack 服务会从 RabbitMQ 中断中自动恢复**；只有在确认心跳功能已启用、且服务确实没有从队列取消息时，才应考虑重启 OpenStack 服务。这条是避免「盲目批量重启」的关键依据。

### 2.2 Galera：控制面的数据库 quorum

OpenStack 控制面数据库常用 MariaDB Galera 多主集群。它的健康完全取决于 **quorum（多数派）** 与 **主组件（Primary Component）**：

```text
SHOW STATUS LIKE 'wsrep%';   -- 官方查看 Galera 状态的入口
```

| 状态变量 | 官方含义 | 健康值 |
| :--- | :--- | :--- |
| `wsrep_ready` | wsrep provider 是否就绪（ON/OFF） | `ON`；OFF 则节点无法正常处理查询 |
| `wsrep_connected` | MariaDB 是否连接到 wsrep provider（ON/OFF） | `ON` |
| `wsrep_local_state_comment` | 节点内部 Galera 状态机的人类可读解释 | `Synced`（Joined/Donor-Desynced/Initialized 为非完全同步） |
| `wsrep_cluster_size` | 当前集群节点数 | 等于期望在线节点数（如 3 节点集群应为 3） |
| `wsrep_cluster_status` | 组件状态 | `PRIMARY`（有 quorum）；`NON_PRIMARY` = 失去 quorum；`DISCONNECTED` = 正在重试连接 |
| `wsrep_local_recv_queue` | 等待 apply 的 write set 数 | 接近 0 且不持续增长；持续堆积说明节点过载 |
| `wsrep_flow_control_paused` | 因流控暂停复制的时间比例 | 接近 0；明显 >0 说明有慢节点拖住全局 |
| `wsrep_local_cert_failures` | 认证测试失败并回滚的本地事务累计数 | 0 或稳定不增长；持续增长说明写冲突频繁 |

官方定义要点：

- **`wsrep_cluster_status = NON_PRIMARY` 就是「失去 quorum」**——此时组件不是主组件，写操作会被拒绝。
- 被 EVS 驱逐的节点**必须重启 `mysqld` 进程**才能重新加入（`wsrep_evs_evict_list` 列出被驱逐 UUID）。
- `wsrep_local_recv_queue` 明显大于 0 且 `flow_control_paused` 升高，表示节点 apply 跟不上，复制被限速。

> ⚠️ 三节点是 Galera 的最小可用 quorum 配置（可容忍 1 节点故障）。**偶数节点或节点跨故障域部署不当，会同时掉多数派导致 NON_PRIMARY**。节点数、仲裁规则与具体引导命令一律以随版本官方手册为准。

### 2.3 雪崩是如何被放大的

```text
RabbitMQ 分区/告警 → RPC 超时 → 上层服务连接 churn（反复重连）
  → 更多连接打到数据库 → Galera 写压力上升 / 触发流控
  → 节点负载升高 → 心跳超时 → RabbitMQ 认为对端失联 → 分区加剧
  → 若此时 Galera 再丢 quorum（NON_PRIMARY）→ 写全拒 → 完全雪崩
```

这是一条正反馈环：**单看每个环节都「有道理」，合起来就是全控制面瘫痪**。所以定位必须同时看消息总线和数据库两侧。

---

## 3. 🔎 取证：先判总线，再判数据库

### 3.1 RabbitMQ 侧

```bash
# ① 集群状态：Running Nodes 与 partitions 段（首要命令）
rabbitmqctl cluster_status

# ② 队列：找 messages_ready 持续上涨、consumers=0 的队列（指向卡住的服务）
rabbitmqctl list_queues name messages messages_ready messages_unacknowledged consumers

# ③ 告警：内存/磁盘/文件描述符告警会让 broker 阻塞发布者
rabbitmqctl status | grep -iE 'alarm|memory|disk|file_descriptors'

# ④ 连接状态：blocked/blocking 表示触发背压
rabbitmqctl list_connections name peer_host state | grep -iE 'blocked|blocking'

# ⑤ 分区检查（部分版本/环境）
rabbitmqctl eval 'rabbit_node_monitor:partitions().'

# 容器化（Kolla）部署：进容器执行
docker exec -it rabbitmq rabbitmqctl cluster_status
```

判读要点：

- `partitions` 段非空 → 集群分裂，先按第 4 节处理 broker，**不要先动上层服务**。
- 某队列 `messages_ready` 持续涨、`consumers=0` → 对应服务消费者掉了；`consumers>0` 但仍涨 → 消费者连着却不处理（卡死）。
- 出现内存/磁盘告警 → broker 已阻塞发布者，上层看到的「连接失败」是**结果**不是原因。
- 官方提醒：`cluster_status` 报错或 Running Nodes 少于配置数、且有无法消除的活动分区时，走「清空 Mnesia 重启」路径（见第 4 节高危路径）。

### 3.2 Galera 侧

```sql
-- 在任一控制节点数据库执行，先看整体健康
SHOW STATUS LIKE 'wsrep%';
```

重点核对第 2.2 节表格：`wsrep_ready` / `wsrep_connected` 是否 `ON`、`wsrep_cluster_status` 是否 `PRIMARY`、`wsrep_cluster_size` 是否等于期望、`wsrep_local_state_comment` 是否 `Synced`、`wsrep_local_recv_queue` 与 `wsrep_flow_control_paused` 是否接近 0。

```bash
# 节点级：数据库进程与端口（MariaDB/galera 具体端口以随版本手册为准）
systemctl status mariadb
ss -lntp | grep -E 'mysql|galera|4567|4568|4444'
```

### 3.3 交叉判定表

| RabbitMQ | Galera | 判定 | 优先处置 |
| :--- | :--- | :--- | :--- |
| 分区非空 | 全 PRIMARY | 消息总线单点故障 | 修 broker 分区（第 4 节） |
| 健康 | NON_PRIMARY | 数据库 quorum 丢失 | 恢复主组件（第 4 节高危） |
| 有告警/背压 | 流控升高 | 资源型连锁劣化 | 先解除 broker 告警，再看数据库负载 |
| 分区 + NON_PRIMARY | — | 双基石同时故障，完全雪崩 | 严格按 SOP，先业务授权再动手 |

---

## 4. 🚑 处置 SOP（顺序错误会丢数据）

### 4.1 RabbitMQ 分区恢复（官方路径）

```text
1. 取证：保存 cluster_status / list_queues / list_alarms 输出
2. 判定权威分区：选择数据最完整、消费者最健康的分区为准（需业务确认）
3. 逐节点重启（官方 Operations Guide）：
   节点一：service rabbitmq-server stop ; service rabbitmq-server start
           若拒绝停止：pkill -KILL -u rabbitmq ; service rabbitmq-server start
           验证：ps -ef | grep rabbitmq；rabbitmqctl list_queues；cluster_status 无分区
   无错后再处理下一个控制节点（一次一台，不要同时重启全部）
4. 若仍报错：停服后清除 /var/lib/rabbitmq/mnesia/ 内容再启动（会丢该节点数据，需授权）
5. 上层服务：自 Liberty 起会自动恢复；仅在确认心跳启用且服务不取消息时才重启对应服务
6. 验证：实例能从 BUILD 进入 ACTIVE、队列 backlog 回落、agent 稳定 up
```

> ⚠️ **不要做的事**：
> - **不要一上来就重启所有 OpenStack 服务**：官方明确自 Liberty 起服务会自动恢复，盲目批量重启会抹掉队列现场、扩大连接 churn。
> - **不要同时重启所有 RabbitMQ 节点**：官方要求逐节点 stop/start，一次一台。
> - **不要不经授权清 mnesia**：清除目录会丢该节点数据，属高危操作。
> - **分区恢复前不判定权威分区**：随意选分区可能丢弃已提交消息。

### 4.2 Galera 仲裁丢失（高危，需业务授权）

```text
1. 取证：所有节点 SHOW STATUS LIKE 'wsrep%'；确认哪个组件是 PRIMARY / NON_PRIMARY
2. 判规：确认存活节点数是否构成多数派；核对节点是否跨故障域导致同时掉线
3. 恢复主组件（引导新 primary component 的命令与步骤以随版本官方手册为准）
   —— 该操作具破坏性，会重置其他节点的当前组件视图
4. 被驱逐节点：按官方说明需重启 mysqld 才能重新加入（wsrep_evs_evict_list）
5. 流控/积压：待 PRIMARY 恢复后观察 wsrep_local_recv_queue 是否回落、flow_control_paused 是否趋近 0
6. 验证：写操作成功、wsrep_cluster_size 恢复期望值、上层服务写请求不再报拒
```

> ⚠️ **引导新主组件是破坏性操作**：官方灾难恢复文档把它列为需谨慎评估的路径，涉及节点当前状态重置。务必在业务停机窗口 + 可回退备份下执行，并对照当前版本的 Galera / 发行版官方恢复手册，**本文不固化具体引导命令**。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `rabbitmqctl cluster_status` | partitions 段为空，全部配置节点 Running |
| `list_queues` 关键队列 | `messages_ready` 回落到 0，`consumers` 恢复 |
| `rabbitmqctl status` | 无 memory/disk/FD 告警 |
| `wsrep_cluster_status` | 全节点 `PRIMARY` |
| `wsrep_cluster_size` | 等于期望节点数 |
| `wsrep_local_state_comment` | `Synced` |
| 新建实例 / attach 卷 | 成功进入 ACTIVE / attached |
| agent 状态 | 稳定 up，不再抖动 |

---

## 5. 🛡️ 预防：把总线与数据库写进高可用基线

```text
□ RabbitMQ / Galera 节点数取奇数（典型 3 节点），跨故障域均匀部署
□ 配置 RabbitMQ 内存/磁盘水位告警，达到阈值前先扩容或清理
□ 调整文件描述符上限（limits.conf），按云规模预留连接数
□ 启用并核对 oslo.messaging 心跳，避免沉默连接堆积
□ Galera 纳入周期巡检：wsrep_* 九项指标 + 仲裁节点数
□ 分区/仲裁演练在预发做，生产只按审批后的 SOP 执行
□ 监控：RPC 超时率、队列 backlog、分区数、wsrep_cluster_status 五项设告警
```

### 建议补进 [⑥ 可观测性与告警](/openstack-tuning) 的规则

| 信号 | 建议 | 说明 |
| :--- | :--- | :--- |
| `rabbitmqctl cluster_status` 分区数 > 0 | 立即告警（P1） | 消息总线分裂，直接影响全控制面 |
| 关键队列 `messages_ready` 持续上涨 / `consumers=0` | 告警 | 上游服务消费者掉线或卡死 |
| RabbitMQ 内存/磁盘/FD 告警 | 告警 | 背压会导致全局处理暂停 |
| `wsrep_cluster_status = NON_PRIMARY` | 立即告警（P1） | 数据库失去 quorum，写被拒 |
| `wsrep_cluster_size` 小于期望值 | 告警 | 节点掉出集群 |
| RPC `MessagingTimeout` 速率 | 趋势告警 | 总线劣化的早期信号 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 分区演练 | 主动断链制造分区，练权威分区判定与重启顺序 | 只在预发/DR 演练，生产按审批 SOP |
| 节点规模 | 单节点 RabbitMQ + 单库即可跑通 | 奇数节点集群，跨故障域部署 |
| 仲裁 | 可不配 quorum 演练 | 必须有 quorum 与备份，禁止单点 |
| 清 mnesia / 引导主组件 | 可随意试，接受数据丢失 | 需业务授权 + 停机窗口 + 可回退备份 |
| 告警阈值 | 宽松，便于观察 | 收紧到能在雪崩前拦截 |

> 📌 恢复演练的**耗时与数据影响**必须实测：分区恢复、mnesia 清理、Galera 引导主组件各有不同的数据一致性代价，生产不可用时长不能靠猜。

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
OpenStack 版本：____________   部署形态：□Kolla 容器 □包安装 □其他____
受影响服务：□nova □cinder □neutron □glance □其他____

RabbitMQ：cluster_status partitions：□空 □非空（分区节点：____）
          Running Nodes：____ / 期望____   告警：□内存 □磁盘 □FD □无
          积压队列：________（messages_ready=____, consumers=____）

Galera：wsrep_ready=____  wsrep_connected=____
        wsrep_cluster_status=□PRIMARY □NON_PRIMARY □DISCONNECTED
        wsrep_cluster_size=____/期望____  wsrep_local_state_comment=____
        wsrep_local_recv_queue=____  wsrep_flow_control_paused=____

判定：□总线单点 □数据库 quorum 丢失 □资源型连锁 □双基石同时故障
取证是否已留存（cluster_status / list_queues / wsrep%）：□是 □否
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否判定权威分区：□是（依据____） □否   业务授权人：______
是否清 mnesia：□是（授权号____） □否   是否引导 Galera 主组件：□是（授权号____） □否
验证：□分区清空 □backlog 回落 □告警解除 □wsrep 全 PRIMARY □实例/卷操作恢复 □业务确认
根因分类：□网络抖动分区 □资源告警背压 □FD 耗尽 □偶数节点/跨域掉多数派 □管理库膨胀
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **逐服务排障却不看 RabbitMQ**：多个不相关服务同时异常，根因通常在共享总线。
2. **盲目批量重启 OpenStack 服务**：自 Liberty 起服务会自动恢复，重启反而抹掉现场、扩大 churn。
3. **同时重启所有 RabbitMQ 节点**：官方要求逐节点、一次一台。
4. **看到连接失败就当网络问题**：内存/磁盘告警会让 broker 停止处理，表现为连接失败。
5. **不判权威分区就恢复**：随意选分区可能丢已提交消息。
6. **不经授权清 mnesia / 引导主组件**：破坏性操作，可能导致数据不一致。
7. **偶数节点或节点同域部署**：同时掉线即失去 quorum，Galera 变 NON_PRIMARY。
8. **忽略流控信号**：`wsrep_flow_control_paused` 升高说明有慢节点拖住全局，不处理会反复劣化。
9. **只看上层服务日志**：根因在总线与数据库两侧，必须交叉取证。
10. **把 MessagingTimeout 当 API 故障**：它是「回复没来」，不是「API 挂了」，顺着队列查消费者。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| RabbitMQ hang 时逐节点手工 stop/start；`cluster_status` 查分区；必要时清 mnesia；自 Liberty 起服务自动恢复，仅在确认心跳且服务不取消息时才重启 | OpenStack Operations Guide《RabbitMQ troubleshooting》 |
| 内存/磁盘达到阈值后停止所有 exchange/queue 处理直至告警恢复；`collect_statistics_interval` 30000~60000ms 或关统计；文件描述符上限用 `limits.conf` | OpenStack Operations Guide《RabbitMQ troubleshooting》 |
| `rabbitmqctl cluster_status` 的 partitions 段用于判分区；分区处理需选权威分区并重启少数派节点 | RabbitMQ《Partitions / Network partition handling》 |
| `SHOW STATUS LIKE 'wsrep%'`：wsrep_ready/connected=ON、local_state_comment=Synced、cluster_status=PRIMARY、cluster_size=期望值、recv_queue/flow_control_paused 接近 0 | Galera Cluster《Galera status variables》 |
| `NON_PRIMARY` = 失去 quorum；被 EVS 驱逐节点须重启 mysqld 才能重新加入（`wsrep_evs_evict_list`） | Galera Cluster《Galera status variables》 |

> 📌 **版本差异**：RabbitMQ 分区恢复命令、`oslo.messaging` 心跳与 `rpc_response_timeout` 默认值、Galera 引导主组件的破坏性步骤、三节点 quorum 规则在不同 RabbitMQ / MariaDB-Galera / OpenStack 发行版之间差异较大。**本文只固化官方反复出现的机理、状态变量判据与高危边界，具体命令、阈值与默认值务必按当前集群版本查对应手册**；生产处置以厂商支持与对应版本官方文档为准。
