# ③ IBM MQ 9.3 业务对接规范

> **本文是「IBM MQ 9.3」运维系列的第 ③ 篇**，讲业务接入流程、对象命名规范、MQI（C）与 JMS/Jakarta 两种主流接入方式、CCDT 接入、消息可靠性约定、权限最小化配置与接入检查单。接入前把规范、模型、可靠性约定清楚，能避免后期大量返工与故障。🤝
>
> 参考：[IBM MQ 9.3 文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x) · [IBM MQ classes for JMS](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=jms-index) · [Client Channel Definition Table](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=clients-client-channel-definition-table)
>
> 相关阅读：[① 理论概念与核心架构](/ibmmq-concepts) · [② 安装部署](/ibmmq-deployment) · [④ 运维操作](/ibmmq-operations) · [⑤ 故障排查](/ibmmq-troubleshooting) · [⑥ 巡检清单](/ibmmq-inspection)

---

## 1. 📥 接入流程

业务接入 IBM MQ 应走标准流程，避免随意创建队列/通道造成资源失控：

```text
业务提需求 → 填写接入申请表 → 架构评审 → 队列/通道规划
    → 运维创建对象并授权 → 配置监控告警 → 灰度上线 → 正式接入
```

| 环节 | 负责人 | 产出物 |
| :--- | :--- | :--- |
| 需求提出 | 业务方 | 接入申请表（用途、吞吐、可靠性、对端） |
| 方案评审 | 架构 + 运维 | 对象规划（队列/通道/权限） |
| 资源开通 | 运维 | 队列、通道、MCAUSER、OAM 授权 |
| 监控接入 | 运维 | 队列深度、通道状态告警 |
| 上线验收 | 业务 + 运维 | 收发测试 + 接入检查单 |

---

## 2. 🏷️ 命名规范

IBM MQ 对象名**区分大小写**、最长 48 字符、QMGR 内唯一。统一命名便于检索、授权与故障定位：

| 对象 | 规范 | 示例 |
| :--- | :--- | :--- |
| 队列管理器 | `<业务域>_QM_<序号>` 或 `<域>QM<NN>` | `PAY_QM_01` |
| 本地应用队列 | `<业务域>.<用途>.Q` | `ORDER.PAY.Q` |
| 传输队列 | `<对端QMGR>.XMITQ` | `PAY_QM_02.XMITQ` |
| 远程队列 | `TO.<对端QMGR>.<队列>` | `TO.PAY_QM_02.ORDER.PAY.Q` |
| 发送通道 | `TO.<对端QMGR>` | `TO.PAY_QM_02` |
| 接收通道 | `<本端QMGR>.RCVR` | `PAY_QM_01.RCVR` |
| SVRCONN 通道 | `<业务域>.APP.SVRCONN` | `ORDER.APP.SVRCONN` |
| MCAUSER | `<业务域>_APP` 专用账号 | `order_app` |

> ⚠️ **禁止中文、空格、特殊字符**；`SYSTEM.*` 是保留前缀，业务对象不要占用。环境用后缀区分（prod/test/dev）或分 QMGR 隔离，避免生产测试混用。
>
> 💡 通道名在两端通常一致（如 `TO.PAY_QM_02`），便于对账；接收通道名要对端 SDR 的 `CONNAME`/定义匹配，规划表要双方共同确认。

---

## 3. 🧩 消息模型选型

IBM MQ 以**点对点队列**为主，也支持发布订阅。按业务诉求选择：

| 模型 | 适用场景 | 关键注意点 |
| :--- | :--- | :--- |
| 点对点队列 | 任务分发、系统间可靠传输 | 一条消息通常被一个消费者取走 |
| 请求-应答 | 同步 RPC 风格 | 用 MQMD 的 ReplyToQ/ReplyToQMgr + CorrelId 关联 |
| 发布订阅 | 一对多通知 | 用主题（Topic）+ 订阅，注意主题字符串规划 |
| 集群队列 | 就近发送、集中消费 | 集群内任意成员 PUT，仅宿主 GET |
| 消息选择 | 按字段/属性筛选 | `MQGET` 带 MsgSelect，注意性能 |

### 3.1 持久性约定

| 持久性 | 语义 | 适用 |
| :--- | :--- | :--- |
| 持久（Persistent） | 写日志，QMGR 重启后可恢复 | **交易、账务、不可丢数据** |
| 非持久（Non-persistent） | 重启后可能丢失，吞吐更高 | 可容忍丢失的通知、缓存刷新 |

> ⚠️ 可靠性要求高的业务**必须显式设持久**，不要依赖队列默认值。队列 `DEFPSIST` 默认值、应用代码 MQMD.Persistence、以及 JMS 的 `deliveryMode` 都可能影响最终持久性——三处要对齐并在接入文档中写死。

---

## 4. 🔌 接入方式一：MQI（C 语言）

MQI（Message Queue Interface）是 IBM MQ 的原生 API，C/COBOL 等语言直接调用。核心调用流程：

```c
#include <cmqc.h>

MQHCONN  hConn;
MQHOBJ   hObj;
MQMD     md   = {MQMD_DEFAULT};
MQOD     od   = {MQOD_DEFAULT};
MQOO     openOpts = MQOO_OUTPUT;
MQLONG   compCode, reason;

/* 1. 连接队列管理器 */
MQCONN("PAY_QM_01", &hConn, &compCode, &reason);

/* 2. 打开队列 */
strncpy(od.ObjectName, "ORDER.PAY.Q", MQ_Q_NAME_LENGTH);
MQOPEN(hConn, &od, openOpts, &hObj, &compCode, &reason);

/* 3. 放入消息（持久） */
md.Persistence = MQPER_PERSISTENT;
MQPUT(hConn, hObj, &md, NULL, strlen(msg), msg, &compCode, &reason);

/* 4. 提交（若在同步点下） */
MQCMIT(hConn, &compCode, &reason);

/* 5. 关闭与断开 */
MQCLOSE(hConn, &hObj, MQCO_NONE, &compCode, &reason);
MQDISC(&hConn, &compCode, &reason);
```

主要调用速查：

| 类别 | 调用 |
| :--- | :--- |
| 连接 | `MQCONN` / `MQCONNX` / `MQDISC` |
| 对象 | `MQOPEN` / `MQCLOSE` |
| 消息 | `MQPUT` / `MQPUT1` / `MQGET` |
| 查询设置 | `MQINQ` / `MQSET` |
| 事务 | `MQBEGIN` / `MQCMIT` / `MQBACK` |
| 发布订阅 | `MQSUB` / `MQSUBRQ` |
| 回调 | `MQCB` / `MQCTL` |

> 💡 绑定模式编译需链接 MQ 库（如 `-lmqm`），运行需加载 MQ 环境（`. /opt/mqm/bin/setmqenv -s`）；客户端模式用 `MQCONNX` 传 MQCNO/MQCD 指定通道。

---

## 5. ☕ 接入方式二：JMS / Jakarta Messaging

Java 生态通过 `com.ibm.mq.allclient.jar`（含 JMS、Java 类与 PCF 头）接入。IBM 是 JMS 提供者实现，同时支持传统 `javax.jms`（MQ classes for JMS）与新 `jakarta.jms`（classes for Jakarta Messaging）。

### 5.1 连接工厂方式（推荐）

```java
// 客户端模式（默认绑定模式必须显式改为客户端）
MQConnectionFactory factory = new MQConnectionFactory();
factory.setTransportType(WMQConstants.WMQ_CM_CLIENT);
factory.setQueueManager("PAY_QM_01");
factory.setHostName("mq-host-01.example.com");
factory.setPort(1414);
factory.setChannel("ORDER.APP.SVRCONN");

Connection conn = factory.createConnection("appuser", "<password>");
Session session = conn.createSession(false, Session.AUTO_ACKNOWLEDGE);
Destination dest = session.createQueue("queue://PAY_QM_01/ORDER.PAY.Q");
MessageProducer producer = session.createProducer(dest);
TextMessage msg = session.createTextMessage("hello mq");
producer.send(msg);
conn.close();
```

连接工厂类型：

| 工厂 | 用途 |
| :--- | :--- |
| `MQQueueConnectionFactory` | 点对点队列 |
| `MQTopicConnectionFactory` | 发布订阅主题 |
| `MQConnectionFactory` | 通用（JMS 2.0 / 统一域） |
| `XACF` / `XAQCF` / `XATCF` | XA 分布式事务版本 |

URI 形式：`queue://QMGR/QUEUE?persistence=2&priority=5`（`persistence=2` 为持久）。

### 5.2 JNDI 受管对象方式

企业环境常把连接工厂与目的地放到 JNDI，由 JMSAdmin / JMS30Admin 工具管理，应用只查名不写死地址。适合连接信息集中治理、切换 QMGR 不改应用代码。

> ⚠️ JMS 客户端默认可能是**绑定模式**。忘记 `setTransportType(WMQ_CM_CLIENT)` 又没装本地 QMGR 时，会报 2538/2059 类连接错。这是最常见的接入坑之一。

---

## 6. 🗺️ CCDT 接入（客户端故障转移）

CCDT 让客户端通过一份定义表连多个 QMGR，实现故障转移与负载均衡，是多实例/RDQM HA 闭环的关键。

### 6.1 服务端生成 CCDT

```text
DEFINE CHANNEL(ORDER.APP.CLNT) CHLTYPE(CLNTCONN) +
       CONNAME('mq-host-01(1414),mq-host-02(1414)') +
       QMNAME(PAY_QM_HA) TRPTYPE(TCP) REPLACE
```

`DEFINE/ALTER CHANNEL` 会自动更新 CCDT 文件（默认 `AMQCLCHL.TAB`）。

### 6.2 客户端使用

```bash
# 方式一：环境变量指向 CCDT 目录与文件
export MQCHLLIB=/opt/mqm/ccdt
export MQCHLTAB=AMQCLCHL.TAB

# 方式二：远程 URL
export MQCCDTURL=http://config.example.com/AMQCLCHL.TAB
```

| 定位方式 | 优先级/说明 |
| :--- | :--- |
| `MQSERVER` | **优先级高于 CCDT**，设了它 CCDT 不生效 |
| `MQCHLLIB` + `MQCHLTAB` | 本地目录 + 文件名 |
| `MQCCDTURL` | 远程 http/ftp URL |
| mqclient.ini 的 CHANNELS 段 | 配置文件方式 |
| 代码中的 MQCD | 编程指定 |

> ⚠️ `MQSERVER` 一旦设置会覆盖 CCDT。HA 场景要**确保没设 MQSERVER**，否则故障转移失效。

---

## 7. 🔐 权限最小化配置

业务接入必须遵循最小权限：专用 MCAUSER + 只授权所需对象，禁止用 mqm 组账号跑业务。

```text
* 定义 SVRCONN 通道，映射到专用业务账号
DEFINE CHANNEL(ORDER.APP.SVRCONN) CHLTYPE(SVRCONN) MCAUSER('order_app') REPLACE

* CHLAUTH：只允许特定客户端用户/地址段接入此通道
SET CHLAUTH(ORDER.APP.SVRCONN) TYPE(USERMAP) CLNTUSER('appuser') +
    MCAUSER('order_app') ACTION(REPLACE)

* OAM：授予 QMGR CONNECT 与队列 PUT/GET/INQ 权限
SET AUTHREC PROFILE('PAY_QM_01') OBJTYPE(QMGR) PRINCIPAL('order_app') AUTHADD(CONNECT)
SET AUTHREC PROFILE('ORDER.PAY.Q') OBJTYPE(QUEUE) PRINCIPAL('order_app') AUTHADD(PUT,GET,INQ)
```

> ⚠️ 业务账号必须是**操作系统中存在的用户**（本地或 LDAP），否则 CHLAUTH 映射后 OAM 检查会失败，报 2035。修改 CONNAUTH/AUTHINFO 后执行 `REFRESH SECURITY TYPE(CONNAUTH)`；CHLAUTH 规则在通道下次启动时生效（`STOP CHANNEL` → `START CHANNEL`）。

> ⚠️ 不要在接入时图省事执行 `ALTER QMGR CHLAUTH(DISABLED)` 上生产。临时定位可用 `WARN` 模式只记录不阻断，问题定位后恢复 `ENABLED` 并配置精确规则。

---

## 8. ✅ 接入检查单

| # | 检查项 | 标准 |
| :--- | :--- | :--- |
| 1 | 对象命名符合规范 | 队列/通道/QMGR 命名对齐第 2 节 |
| 2 | 连接模式正确 | JMS 显式客户端模式、绑定模式仅同机 |
| 3 | 持久性已显式设定 | 交易类 = 持久，三处（队列/代码/JMS）对齐 |
| 4 | 权限最小化 | 专用 MCAUSER，仅授所需对象权限 |
| 5 | 客户端连通 | `amqsputc`/`amqsgetc` 或应用 Demo 通过 |
| 6 | 故障转移（HA） | CCDT/连接名列表含多地址，未设 MQSERVER 覆盖 |
| 7 | 事务边界明确 | 同步点/CMIT 或 XA 场景已约定 |
| 8 | 监控告警接入 | 队列深度、通道状态、DLQ 有告警 |

### dev / prod 差异建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 账号 | 可用测试账号，权限稍宽 | 专用最小权限账号，禁用 mqm 跑业务 |
| CHLAUTH | 可临时 WARN/DISABLED | ENABLED + 精确 USERMAP/ADDRESSMAP |
| 持久性 | 可用非持久提速 | 交易类强制持久 |
| 连接 | 单地址 MQSERVER 即可 | CCDT/连接名列表 + 自动重连 |
| 灰度 | 直接连 | 先 test 队列验证，再切 prod |

---

## 9. 📚 参考来源与整理说明

**官方参考：**

- [IBM MQ 9.3 文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x)
- [IBM MQ classes for JMS](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=jms-index)
- [Client Channel Definition Table（CCDT）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=clients-client-channel-definition-table)

**整理说明：**

- 示例代码中的主机名、队列名、通道名、账号均为文档示例或占位符，`<password>` 为占位符，不含任何真实凭据或环境信息。
- 类名、方法名、URI 参数、环境变量名以 IBM MQ 9.3 官方 JMS/MQI 文档为准；具体版本差异（javax/jakarta、Java 版本要求）以随版本官方手册为准。
- CHLAUTH/CONNAUTH/OAM 的完整运维操作见 ④，权限类故障排查见 ⑤。

> 下一步：[④ 运维操作](/ibmmq-operations) —— 队列管理器生命周期、runmqsc 速查、日常巡检与安全运维。
