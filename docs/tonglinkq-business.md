# ② TongLink/Q 业务对接规范

> **本文是「中间件 / TongLink/Q」运维系列的第 ② 篇**，聚焦集群搭好之后业务如何规范接入：JMS 连接、队列与 QCU 命名、消息模型选型、持久化与可靠性设计。目标是把接入约定在上线前就固化下来，避免后期返工与消息丢失。🤝
>
> 相关阅读：[① 集群部署实战](/tonglinkq-cluster) · [TongWeb 日常操作速查](/tongweb-daily-ops) · [RocketMQ 业务对接规范](/rocketmq-business)

---

## 1. 🧭 接入总览

TongLink/Q（TLQ）是国产消息中间件，全面支持 **JMS 1.1** 标准。业务对接的核心不是「能发消息」，而是把**连接、命名、可靠性、容量**四件事约定清楚。

```
业务提需求 → 填写接入申请表 → 选型评审（消息模型/可靠性）
    → 运维创建 QCU/队列 → 配置连接与权限 → 灰度验证 → 正式接入
```

| 环节 | 负责人 | 产出物 |
| :--- | :--- | :--- |
| 需求提出 | 业务方 | 接入申请表（吞吐量/可靠性/时延要求） |
| 方案评审 | 架构 + 运维 | 消息模型、持久化策略、QCU 归属 |
| 资源开通 | 运维 | QCU / 队列 / 连接账号 / 权限 |
| 可靠性设计 | 业务 + 运维 | 持久化、事务、幂等、补偿方案 |
| 上线验收 | 业务 + 运维 | 接入检查单 |

---

## 2. 🧩 核心概念对照

| 概念 | 说明 | 与 JMS 的对应 |
| :--- | :--- | :--- |
| **节点** | 一台运行 TLQ 服务的机器 | — |
| **QCU** | 队列控制单元，管理一组队列与通道，是资源隔离边界 | 类似「Broker 实例 / 虚拟分组」 |
| **本地队列 LQ** | 存储本节点待消费消息 | Queue |
| **远程队列 RQ** | 指向远端节点的队列，用于跨节点转发 | 分布式 Queue |
| **JMS 接口** | 应用接入端口（默认 `10024`） | ConnectionFactory |
| **客户端端口** | 默认关闭，按需开 `10261`（`CliBrokerStatus=1`） | 管理/监控连接 |
| **监控端口** | `10252`，接 B/S 监控管理中心 | — |

> ⚠️ 一个节点可建多个 QCU，实现**业务间资源隔离**。核心业务与日志类业务应分属不同 QCU，避免单队列堆积拖垮全部业务。QCU 数量受 License 授权限制。

---

## 3. 🏷️ 命名规范

统一命名便于检索、权限隔离和故障定位。生产环境建议采用「业务域.功能.子功能」的点分约定。

| 对象 | 规范 | 示例 |
| :--- | :--- | :--- |
| QCU | `qcu_{业务域}` | `qcu_order`、`qcu_pay` |
| 本地队列 | `{业务域}.{功能}.{方向}` | `order.pay.req`、`order.pay.resp` |
| 远程队列 | `{业务域}.{功能}.rq` | `order.pay.rq` |
| 连接工厂 JNDI | `jms/{业务域}CF` | `jms/orderCF` |
| 消费标识 | 业务 + 消费者 + 环境 | `order_payservice_prod` |

> ⚠️ **队列名不能以数字开头，不能包含特殊字符**；环境后缀统一（prod / test / dev），避免生产测试混用。不同版本对特殊字符限制略有差异，接入前用控制台校验命名是否合法。

---

## 4. 💾 消息模型选型

| 模型 | 适用场景 | TLQ 落点 |
| :--- | :--- | :--- |
| **点对点（P2P）** | 任务分发、订单处理，一条消息只被一个消费者消费 | 本地队列 LQ + QueueSender/QueueReceiver |
| **发布/订阅（Pub/Sub）** | 事件广播、配置下发，一条消息多个订阅者 | Topic + TopicPublisher/Subscriber |
| **文件传输** | 大文件可靠传输（TLQ 特色） | 文件类型 JMS 消息 |
| **跨节点路由** | 跨地域/跨系统传输 | 远程队列 RQ + 线路备份 |

> ⚠️ 选型先问三件事：**这条消息能被几个消费者消费？允许丢吗？能接受多大时延？** 答不清就先上 P2P + 持久化，最稳妥。

---

## 5. 🔌 JMS 接入示例（Java）

应用与 TLQ 服务端不在同一台机器时，把地址换成服务端实际地址，端口用 JMS 接口的 `10024`。

### 5.1 原生 JMS 发送/接收

```java
import com.tongtech.tmqi.QueueConnectionFactory;
import javax.jms.*;

// 连接工厂：地址 tcp://<服务端地址>:10024
QueueConnectionFactory factory = new QueueConnectionFactory();
factory.setHostName("<TLQ服务端地址>");   // 文档示例：192.168.10.20
factory.setPort(10024);

QueueConnection connection = factory.createQueueConnection("<your-user>", "<your-password>");
connection.start();

// 事务=false，自动确认；持久化投递
QueueSession session = connection.createQueueSession(false, Session.AUTO_ACKNOWLEDGE);
Queue queue = session.createQueue("order.pay.req");

MessageProducer producer = session.createProducer(queue);
producer.setDeliveryMode(DeliveryMode.PERSISTENT);   // 关键：持久化

TextMessage msg = session.createTextMessage("{\"orderId\":\"10001\"}");
msg.setStringProperty("BizType", "pay");            // 业务属性，便于路由/过滤
producer.send(msg);

producer.close();
session.close();
connection.close();
```

接收端：

```java
QueueSession session = connection.createQueueSession(false, Session.AUTO_ACKNOWLEDGE);
Queue queue = session.createQueue("order.pay.req");
MessageConsumer consumer = session.createConsumer(queue);

Message msg = consumer.receive(5000);   // 阻塞 5 秒
if (msg instanceof TextMessage) {
    System.out.println(((TextMessage) msg).getText());
}
```

### 5.2 Spring Boot 整合（JmsTemplate）

```yaml
# application.yml —— 敏感值用环境变量占位
spring:
  jms:
    # 具体连接工厂类与属性名以随版本 JMS 客户端手册为准
    pub-sub-domain: false
app:
  tlq:
    host: ${TLQ_HOST:<TLQ服务端地址>}
    port: 10024
    user: ${TLQ_USER:<your-user>}
    password: ${TLQ_PASSWORD:<your-password>}
```

```java
@Configuration
public class TlqJmsConfig {
    @Bean
    public QueueConnectionFactory tlqConnectionFactory(
            @Value("${app.tlq.host}") String host,
            @Value("${app.tlq.port}") int port) {
        QueueConnectionFactory factory = new QueueConnectionFactory();
        factory.setHostName(host);
        factory.setPort(port);
        return factory;
    }

    @Bean
    public JmsTemplate jmsTemplate(QueueConnectionFactory factory) {
        JmsTemplate template = new JmsTemplate(factory);
        template.setDeliveryMode(DeliveryMode.PERSISTENT);
        return template;
    }
}
```

> ⚠️ **客户端依赖（jar）需按版本安装到本地/私服仓库**，坐标（如 `com.tongtech:tlq-client:<version>`）以随版本手册为准，不要照抄示例版本号。生产环境的账号口令通过环境变量/secrets 注入，禁止明文写进配置文件或入库。

---

## 6. 🛡️ 可靠性设计

| 关注点 | 做法 | 说明 |
| :--- | :--- | :--- |
| 持久化 | `DeliveryMode.PERSISTENT` + 队列 `DefPersistence=1` | 服务/系统重启后消息不丢 |
| 事务 | 关键场景用 `createQueueSession(true, ...)` + `commit/rollback` | 发送与业务库操作保持一致 |
| 确认模式 | 高可靠用 `CLIENT_ACKNOWLEDGE` 或事务，处理完再确认 | 避免消费到一半就确认导致丢失 |
| 幂等 | 消费者按业务唯一键去重 | 网络重试不可避免，幂等是底线 |
| 优先级 | TLQ 支持 0~9 级，9 为独占优先级 | 紧急消息优先，避免滥用 9 |
| 死信/补偿 | 超限重试转异常队列 + 告警 | 防止坏消息反复阻塞主队列 |

### 持久化配置核对

```bash
# 查看 QCU 配置文件中的默认持久化开关（路径按实际安装调整）
grep -n "DefPersistence" "${TLQ_HOME}/etc/tlqcu_qcu1.conf"

# 1=持久化，0=非持久化；本地/远程/发送队列均可设置
# 用 tlqstat 观察队列消息数，验证配置是否生效
tlqstat -qcu qcu1 -c
```

> ⚠️ 持久化会带来磁盘 IO 开销，**吞吐量与可靠性需要权衡**：核心交易类必开，日志/埋点类可评估非持久化。JMS 的 `DeliveryMode` 与队列的 `DefPersistence` 要一致，否则以更严格者为准，排查时两边都要看。

---

## 7. ✅ 接入检查单

上线前逐项确认：

- [ ] QCU / 队列命名符合规范，环境后缀正确
- [ ] 队列持久化策略与业务可靠性要求一致
- [ ] JMS 地址、端口（`10024`）连通，防火墙已放行
- [ ] 账号口令通过 secrets 注入，非明文
- [ ] 消费者已实现幂等，异常消息有补偿/死信通道
- [ ] 已接入监控（`10252`），队列深度告警已配置
- [ ] 灰度验证通过：发/收/重启服务后消息不丢
- [ ] 接入信息登记台账（QCU 归属、责任人、容量）

---

## 8. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| JMS 连接失败 | `10024` 未放行 / 地址写错 | 核对地址与端口，`telnet`/防火墙检查 |
| 连接认证失败 | 账号口令错误/权限不足 | 核对命令行用户，检查 QCU 授权 |
| 消息重启后丢失 | 用了 `NON_PERSISTENT` 或 `DefPersistence=0` | 改为持久化并核对两边配置 |
| 消息堆积不消费 | 消费端未启动 / 队列配置错 | `tlqstat -qcu qcu1 -c` 看队列数，查消费进程 |
| 队列名创建失败 | 以数字开头或含特殊字符 | 按命名规范重命名 |
| 客户端端口连不上 | `10261` 默认关闭 | 在 `tlq_qcu名.conf` 设 `CliBrokerStatus=1` |
| 消费重复 | 网络重试 + 无幂等 | 消费者按业务唯一键去重 |

---

## 9. 🏷️ dev / prod 建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| QCU | 单 QCU + 默认队列 | 按业务域分 QCU，核心业务独立隔离 |
| 持久化 | 可关闭提升速度 | 核心交易必开，日志类按 SLA 评估 |
| 账号口令 | 占位符/本地配置 | secrets 注入 + 三权分立 + 定期轮换 |
| 传输 | 明文直连 | SSL/国密、传输加密、配置加密 |
| 可靠性 | 简单收发验证 | 事务 + 幂等 + 死信补偿 + 定期演练 |
| 监控 | 命令行 `tlqstat` | 启用 `10252`，接 B/S 监控中心集中告警 |

---

## 🔜 下一步

- ③ 日常操作速查：命令行与控制台常用操作、变更台账
- ④ 监控告警建设：队列深度、通道状态、消息堆积指标
- ⑤ 故障处理手册：按现象索引排查
- ⑥ 性能调优指南：QCU 数量、队列参数、压缩与流量控制
- ⑦ 巡检工作清单：日/周/月检项

> 官方参考：东方通随版本《JMS 使用手册》《安装手册》《集群管理指南》。本文以 TongLINK/Q 标准版 8.1.x 常见配置为准，客户端 jar 坐标、配置项名称可能因版本不同，**以随版本手册为准**。文中 IP 均为文档示例地址，账号口令均为占位符。
