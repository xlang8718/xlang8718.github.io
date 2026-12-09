# ① RocketMQ 3主3从集群部署实战

> **3 主 3 从（3m3s）是 RocketMQ 生产环境最常用的高可用集群形态。** 每个 Master 配置一个 Slave，兼顾性能与数据安全。本文基于官方部署文档，用 Docker Compose 带你从零搭建一套可落地的 3 主 3 从集群。🚀
>
> 参考：[RocketMQ 官方部署文档](https://rocketmq.apache.org/zh/docs/deploymentOperations/01deploy)

---

## 🧭 一、架构总览

一个完整的 RocketMQ 集群由四类角色组成：

| 角色 | 作用 | 是否有状态 |
| :--- | :--- | :--- |
| **NameServer** | 轻量级的路由注册中心，保存 Topic、Broker 路由信息 | 无状态，节点间互不通信 |
| **Broker Master** | 负责消息的写入与读取，可读写 | 有状态，存消息 |
| **Broker Slave** | 从 Master 同步消息，提供读能力 | 有状态，存副本 |
| **Producer / Consumer** | 生产者与消费者，客户端 | — |

**3 主 3 从拓扑：**

```
                    ┌─────────────┐
                    │ NameServer  │  × 3（无状态，集群化）
                    │  9876       │
                    └──────┬──────┘
                           │ 注册 / 心跳
        ┌──────────────────┼──────────────────┐
        │                  │                  │
   ┌────▼────┐        ┌────▼────┐        ┌────▼────┐
   │Broker-a │        │Broker-b │        │Broker-c │   Master (brokerId=0)
   │  M      │        │  M      │        │  M      │
   └────┬────┘        └────┬────┘        └────┬────┘
        │ 同步复制           │                  │
   ┌────▼────┐        ┌────▼────┐        ┌────▼────┐
   │Broker-a │        │Broker-b │        │Broker-c │   Slave (brokerId=1)
   │  S      │        │  S      │        │  S      │
   └─────────┘        └─────────┘        └─────────┘
```

> 💡 **配对规则**：Master 与 Slave 通过**相同的 `brokerName`** 配对。Master 的 `brokerId = 0`，Slave 的 `brokerId > 0`。同一 Master 可挂载多个 Slave，用不同 brokerId 区分。

---

## ⚖️ 二、为什么选 3 主 3 从

RocketMQ 官方提供多种部署模式，对比如下：

| 模式 | 优点 | 缺点 | 适用 |
| :--- | :--- | :--- | :--- |
| 单 Master | 简单 | 宕机即全站不可用 | ❌ 仅本地测试 |
| 多 Master 无 Slave | 配置简单、性能最高 | 单机宕机期间消息不可订阅 | 对可靠性要求低 |
| **多 Master 多 Slave（异步复制）** | 性能与多 Master 几乎一致；Master 宕机消费者可从 Slave 消费，对应用透明 | 磁盘损坏时可能丢失少量消息 | ✅ **通用生产场景** |
| 多 Master 多 Slave（同步双写） | 数据与服务均无单点，消息零延迟 | 性能约低 10%，发送 RT 略高，备机不能自动切主 | 金融级强一致场景 |

本文采用**异步复制**（`ASYNC_MASTER`）方案，这是 3 主 3 从最常见的落地形态，在性能与可靠性之间取得平衡。

---

## 📋 三、集群规划

以 3 台机器为例（也可用 Docker 单机模拟，端口区分）。规划如下：

| 节点 | 角色 | brokerName | brokerId | brokerRole | 监听端口 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Node-A | Master | broker-a | 0 | ASYNC_MASTER | 10911 |
| Node-D | Slave | broker-a | 1 | SLAVE | 10921 |
| Node-B | Master | broker-b | 0 | ASYNC_MASTER | 10911 |
| Node-E | Slave | broker-b | 1 | SLAVE | 10921 |
| Node-C | Master | broker-c | 0 | ASYNC_MASTER | 10911 |
| Node-F | Slave | broker-c | 1 | SLAVE | 10921 |
| NameServer ×3 | 路由中心 | — | — | — | 9876 |

> ⚠️ **生产建议**：Master 与它的 Slave **务必部署在不同物理机 / 可用区**，否则宿主机宕机时主备同时失效，高可用形同虚设。

---

## 🐳 四、Docker Compose 部署（推荐）

### 4.1 准备目录结构

```bash
mkdir -p /opt/rocketmq/{conf,data,logs}
cd /opt/rocketmq
```

### 4.2 编写 Broker 配置文件

创建 6 个配置文件，放在 `conf/` 目录。先看 Master（以 broker-a 为例）：

```properties
# conf/broker-a.properties
# 所属集群名称，同名节点构成一个集群
brokerClusterName = RocketMQ-Cluster
# Broker 名称，主从配对的关键：主备必须相同
brokerName = broker-a
# 0 表示 Master，>0 表示 Slave
brokerId = 0
# NameServer 地址，多个用分号分隔
namesrvAddr = namesrv1:9876;namesrv2:9876;namesrv3:9876
# 自动创建 Topic（生产建议关闭，提前规划 Topic）
autoCreateTopicEnable = false
# Broker 对外服务 IP（容器部署时写宿主机 IP 或容器可解析地址）
brokerIP1 = 192.168.1.10
# 角色：ASYNC_MASTER / SYNC_MASTER / SLAVE
brokerRole = ASYNC_MASTER
# 刷盘方式：ASYNC_FLUSH（异步）/ SYNC_FLUSH（同步）
flushDiskType = ASYNC_FLUSH
# 监听端口
listenPort = 10911
# 过期文件删除时间（凌晨 4 点）
deleteWhen = 04
# 文件保留时长（小时）
fileReservedTime = 48
```

对应的 Slave 配置（broker-a-s），**只有 3 处不同**：

```properties
# conf/broker-a-s.properties
brokerClusterName = RocketMQ-Cluster
brokerName = broker-a          # 与 Master 相同 → 配对
brokerId = 1                   # >0 → Slave
namesrvAddr = namesrv1:9876;namesrv2:9876;namesrv3:9876
autoCreateTopicEnable = false
brokerIP1 = 192.168.1.40        # Slave 自身 IP
brokerRole = SLAVE              # 角色改为 SLAVE
flushDiskType = ASYNC_FLUSH
listenPort = 10921              # 与 Master 错开
deleteWhen = 04
fileReservedTime = 48
```

> 📝 broker-b / broker-c 依此类推：Master 的 `brokerName` 分别为 `broker-b`、`broker-c`，Slave 同名、brokerId=1。

### 4.3 编写 docker-compose.yml

```yaml
version: '3.8'

services:
  # ---------- NameServer 集群 ----------
  namesrv1:
    image: apache/rocketmq:5.3.0
    container_name: rmqnamesrv1
    ports: ["9876:9876"]
    command: sh mqnamesrv
    volumes:
      - ./logs/namesrv1:/home/rocketmq/logs
    networks: [rmq-net]

  namesrv2:
    image: apache/rocketmq:5.3.0
    container_name: rmqnamesrv2
    ports: ["9877:9876"]
    command: sh mqnamesrv
    volumes:
      - ./logs/namesrv2:/home/rocketmq/logs
    networks: [rmq-net]

  namesrv3:
    image: apache/rocketmq:5.3.0
    container_name: rmqnamesrv3
    ports: ["9878:9876"]
    command: sh mqnamesrv
    volumes:
      - ./logs/namesrv3:/home/rocketmq/logs
    networks: [rmq-net]

  # ---------- Broker-a 主从 ----------
  broker-a:
    image: apache/rocketmq:5.3.0
    container_name: rmqbroker-a
    ports: ["10911:10911", "10909:10909"]
    command: sh mqbroker -c /home/rocketmq/conf/broker-a.properties
    volumes:
      - ./conf:/home/rocketmq/conf
      - ./data/broker-a:/home/rocketmq/store
      - ./logs/broker-a:/home/rocketmq/logs
    depends_on: [namesrv1, namesrv2, namesrv3]
    networks: [rmq-net]

  broker-a-s:
    image: apache/rocketmq:5.3.0
    container_name: rmqbroker-a-s
    ports: ["10921:10921", "10919:10919"]
    command: sh mqbroker -c /home/rocketmq/conf/broker-a-s.properties
    volumes:
      - ./conf:/home/rocketmq/conf
      - ./data/broker-a-s:/home/rocketmq/store
      - ./logs/broker-a-s:/home/rocketmq/logs
    depends_on: [namesrv1, namesrv2, namesrv3]
    networks: [rmq-net]

  # ---------- Broker-b / Broker-c 配置同理，此处省略 ----------
  # broker-b、broker-b-s、broker-c、broker-c-s 参照上面编写

networks:
  rmq-net:
    driver: bridge
```

> 📌 为节省篇幅，broker-b、broker-c 两组配置与上例结构完全一致，只需替换 `brokerName` 与端口。实际落地时应把 6 个 Broker 服务全部写全。

### 4.4 启动集群

```bash
# 一键启动全部服务
docker compose up -d

# 查看运行状态
docker compose ps

# 观察 Broker 启动日志（出现 boot success 即成功）
docker logs -f rmqbroker-a | grep "boot success"
```

---

## 🔍 五、验证集群

### 5.1 命令行验证

进入任意 Broker 容器，用 `mqadmin` 查看集群列表：

```bash
docker exec -it rmqbroker-a sh
# 容器内执行
sh mqadmin clusterList -n namesrv1:9876
```

正常情况下会看到 3 组 brokerName，每组各有 1 个 Master（id=0）和 1 个 Slave（id=1）：

```
#Cluster Name     #Broker Name    #BID  #Addr              #Version
RocketMQ-Cluster  broker-a        0     192.168.1.10:10911  V5_3_0
RocketMQ-Cluster  broker-a        1     192.168.1.40:10921  V5_3_0
RocketMQ-Cluster  broker-b        0     ...                 V5_3_0
...
```

### 5.2 消息收发验证

```bash
# 发送消息（设置 NameServer 地址）
export NAMESRV_ADDR=namesrv1:9876;namesrv2:9876;namesrv3:9876
sh bin/tools.sh org.apache.rocketmq.example.quickstart.Producer

# 消费消息
sh bin/tools.sh org.apache.rocketmq.example.quickstart.Consumer
```

### 5.3 图形化验证

部署 [RocketMQ Dashboard](https://github.com/apache/rocketmq-dashboard) 后，在「集群」页面可直观看到 3 主 3 从的拓扑与状态。

---

## ⚠️ 六、常见坑与风险提示

1. **主备必须配置相同的 `brokerName`**：否则无法配对，集群里会出现 6 个孤立 Master。
2. **`brokerId` 不能冲突**：同一 brokerName 下，Master 为 0，Slave 为 >0 且互不相同。
3. **brokerIP1 要写对**：容器部署时若写成容器内网 IP，外部客户端可能连不上。生产环境应写宿主机 IP 或域名。
4. **主备跨机器部署**：同机主备在宕机时无意义，务必分散部署。
5. **异步复制会丢少量消息**：Master 磁盘损坏时存在丢消息风险，强一致场景改用 `SYNC_MASTER` + `SYNC_FLUSH`。
6. **旧版本备机不能自动切主**：主从模式下 Master 宕机后 Slave 只读，需人工介入。要自动故障转移请使用 RocketMQ 5.x 的 **DLedger / HA 新模式**（自动选主）。
7. **防火墙与端口**：确保 9876、10911、10909（VIP 通道）等端口放行，且 Java 客户端需开启 VIP 通道兼容或直接关闭。

---

## 🛠️ 七、dev / prod 环境建议

| 配置项 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 集群规模 | 单 Master 或 1 主 1 从即可 | 3 主 3 从起步，主备跨机 |
| `autoCreateTopicEnable` | `true`（方便测试） | `false`（提前规划 Topic） |
| `flushDiskType` | `ASYNC_FLUSH` | 按可靠性要求选，金融级用 `SYNC_FLUSH` |
| `brokerRole` | `ASYNC_MASTER` | 强一致场景用 `SYNC_MASTER` |
| 消息轨迹 | 可关闭 | 开启，便于排障 |
| JVM / 磁盘 | 默认配置 | 堆内存预分配、SSD、独立数据盘 |
| 监控告警 | 无 | Dashboard + 告警（堆积、宕机、磁盘） |

---

## 📚 参考资料

- [RocketMQ 官方部署文档](https://rocketmq.apache.org/zh/docs/deploymentOperations/01deploy)
- [RocketMQ 服务端配置参数](https://rocketmq.apache.org/zh/docs/4.x/parameterConfiguration/02server)
- [RocketMQ Dashboard](https://github.com/apache/rocketmq-dashboard)
