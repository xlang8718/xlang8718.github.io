# ⑤ IBM MQ 9.3 故障排查手册

> **本文是「IBM MQ 9.3」运维系列的第 ⑤ 篇**，讲返回码速查、通道不通、队列堆积、2035 权限故障、HA 切换、磁盘/日志满与集群故障的定位思路与处置 SOP。IBM MQ 排障讲究「先看返回码、再分层取证、后按 SOP 处置」，本文以 IBM 9.3 官方文档与常见返回码为依据，**具体错误码含义与处置以随版本官方手册为准**。
>
> 参考：[Messages（AMQ/返回码）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=messages-index) · [Troubleshooting IBM MQ](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=troubleshooting-index) · [DISPLAY CHSTATUS](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-chstatus-display-channel-status)
>
> 相关阅读：[① 理论概念与核心架构](/ibmmq-concepts) · [② 安装部署](/ibmmq-deployment) · [③ 业务对接](/ibmmq-business) · [④ 运维操作](/ibmmq-operations) · [⑥ 巡检清单](/ibmmq-inspection)

---

## 1. 🧭 排障方法论

四步法，避免乱猜：

```text
① 看返回码/错误码  →  ② 分层取证（QMGR→监听器→通道→队列→权限→磁盘）
    →  ③ 对照 SOP 处置  →  ④ 验证恢复 + 记录根因
```

**日志位置（取证第一现场）：**

| 端 | 路径 |
| :--- | :--- |
| 服务端 QMGR | `/var/mqm/qmgrs/<QMGR>/errors/AMQERR01.LOG` |
| 客户端 | `/var/mqm/errors/AMQERR01.LOG`（MQ_DATA_PATH/errors） |
| 内部异常 FDC | `/var/mqm/errors/*.FDC` |

> 💡 90% 的连接问题，答案都写在 `AMQERR01.LOG` 里（AMQ9xxx / AMQ7xxx 消息号）。排障第一步永远是看它，而不是先重启。

---

## 2. 🔢 返回码速查表

应用调用 MQI 时通过 `reason` 返回码，客户端常见：

| 返回码 | 名称 | 典型含义 | 首要排查 |
| :--- | :--- | :--- | :--- |
| **2538** | `MQRC_HOST_NOT_AVAILABLE` | 主机/端口不可达 | 监听器未起、端口错、防火墙、DNS |
| **2059** | `MQRC_Q_MGR_NOT_AVAILABLE` | 连到端口但 QMGR 未运行 | `dspmq`、AMQERR01.LOG |
| **2540** | `MQRC_UNKNOWN_CHANNEL_NAME` | SVRCONN 未定义或名错 | `DISPLAY CHANNEL(*) CHLTYPE(SVRCONN)` |
| **2537** | `MQRC_CHANNEL_NOT_AVAILABLE` | 通道被 STOP/STOPPED | `DISPLAY CHSTATUS(*)`、`START CHANNEL` |
| **2035** | `MQRC_NOT_AUTHORIZED` | 权限不足（CHLAUTH/CONNAUTH/OAM） | 见第 5 节三道关 |
| **2058** | `MQRC_Q_MGR_NAME_ERROR` | 连错 QMGR / 绑定模式连远端 | 用 `amqsputc` 并核对 QM 名 |
| **2053** | `MQRC_Q_FULL` | 队列满或磁盘满 | `DISPLAY QSTATUS` CURDEPTH/MAXDEPTH、`df -h` |
| **2085** | `MQRC_UNKNOWN_OBJECT_NAME` | 队列名不存在/拼错 | `DISPLAY QLOCAL(...)` |

对应客户端日志消息：AMQ9202（主机不可达）、AMQ9524（QMGR 不可用）、AMQ9520/9519（通道名未知）、AMQ4036 / AMQ9776/9777（权限）。

---

## 3. 🔌 通道不通

通道分两类：**消息通道**（QMGR 之间）和 **SVRCONN**（客户端接入）。排查路径通用。

### 3.1 分层排查路径

```text
① 本地 QMGR 运行？        dspmq                        → 非 Running 先启动
② 监听器在监听？           DISPLAY LSSTATUS(*) / netstat → 未起则 START LISTENER
③ 通道状态？               DISPLAY CHSTATUS(*) ALL       → STOPPED 则 START
④ 传输队列堆积？           DISPLAY QSTATUS(XMITQ) CURDEPTH → 堆积看对端
⑤ 对端监听器/通道配对？     SDR↔RCVR、CLUSSDR↔CLUSRCVR    → 核对类型与 CONNAME
⑥ 认证？                   CHLAUTH/CONNAUTH/OAM          → 见第 5 节
```

### 3.2 关键命令

```text
DISPLAY LSSTATUS(*)                 # 监听器状态
DISPLAY CHSTATUS(*) ALL             # 通道状态：RUNNING/RETRYING/STOPPED/INACTIVE
DISPLAY QSTATUS(QM2.XMITQ) CURDEPTH # 传输队列深度
PING CHANNEL(TO.QM2)                # 连通性测试
RESET CHANNEL(TO.QM2)               # 通道序列号重置（序列不符时）
START CHANNEL(TO.QM2)               # 启动通道
```

```bash
netstat -an | grep 1414             # 端口监听
telnet mq-host-02 1414              # 网络可达性（或 nc -vz）
tail -100 /var/mqm/qmgrs/QM1/errors/AMQERR01.LOG
```

### 3.3 常见根因对照

| 现象 | 返回码/状态 | 根因 | 处置 |
| :--- | :--- | :--- | :--- |
| 客户端连不上 | 2538 / AMQ9202 | 监听器未起/端口错/防火墙 | 启监听器、核对 CONNAME、放行端口 |
| 连上端口报错 | 2059 / AMQ9524 | QMGR 未运行 | 启动 QMGR，查停止原因 |
| 通道名报错 | 2540 | SVRCONN 未定义 | 定义通道，核对名称大小写 |
| 通道 STOPPED | 2537 | 被手工停或异常 | `START CHANNEL` |
| 通道 RETRYING + XMITQ 堆积 | — | 对端 RCVR 未起/网络/QMGR 名不符 | 修对端、核 CONNAME 与配对 |
| 序列号不符 | AMQ7017/通道停 | 对端通道 RESET 过 | `RESET CHANNEL` 后重启 |

> ⚠️ 通道状态 `INACTIVE` 通常是**正常的空闲**（无消息时通道会进入非活动），不要误当故障去重启。真正的异常是 `RETRYING` 长期持续或 `STOPPED`。
>
> ⚠️ `RESET CHANNEL` 会重置通道序列号，需在两端协调，随意 reset 可能造成消息重复。先查清序列不符的根因再操作。

---

## 4. 📚 队列堆积

### 4.1 先分清两类堆积

| 类型 | 根因 | 处理方向 |
| :--- | :--- | :--- |
| **应用队列**堆积 | 消费者停了/处理慢/毒消息 | 恢复或扩容消费者、处理毒消息 |
| **传输队列（XMITQ）**堆积 | 下游通道未运行/对端 QMGR 宕 | 先修通通道，不要直接清队列 |

### 4.2 取证命令

```text
DISPLAY QSTATUS(Q1) ALL
DISPLAY QUEUE(Q1) CURDEPTH MAXDEPTH
DISPLAY QSTATUS(Q1) TYPE(HANDLE)
DISPLAY CONN(*) WHERE(APPLTAG EQ xxx) UOWSTDA
DISPLAY QSTATUS(SYSTEM.DEAD.LETTER.QUEUE)
```

判断逻辑：

- `IPPROCS=0` → 没有消费者打开队列，先查应用是否存活。
- `CURDEPTH = MAXDEPTH` → 后续 PUT 报 2053。
- `UNCOM` 高 / `UOWSTDA` 久 → 有长时间未提交事务，检查应用同步点逻辑。
- DLQ 有消息 → 有消息无法投递（队列名错、超长等）。

### 4.3 毒消息处理

毒消息（poison message）指应用反复取到又回滚、导致无限重放的消息。为队列配置退避队列：

```text
ALTER QLOCAL(Q1) BOQNAME(BACKOUT.Q) BOTHRESH(3) REPLACE
DEFINE QLOCAL(BACKOUT.Q) REPLACE
```

超过阈值后消息进入退避队列，避免阻塞正常消息。之后单独分析处理 BACKOUT.Q 里的消息。

> ⚠️ `CLEAR QLOCAL(Q1)` 会**永久删除队列所有消息**。仅在确认消息可丢弃（如测试数据）时执行；生产环境先备份/导出消息再操作。XMITQ 堆积绝不能一清了之——那是还没发出去的业务数据。

---

## 5. 🔐 权限故障（2035）

2035 是最常见也最容易误判的权限错。按三道关逐层排查（见 ① 概念篇第 6 节）：

```text
① CHLAUTH 放行了吗？映射到哪个 MCAUSER？
   DISPLAY QMGR CHLAUTH
   DISPLAY CHLAUTH(APP.SVRCONN) MATCH(RUNCHECK) CLNTUSER('appuser') ADDRESS('10.0.0.5')
   → AMQ9783 显示最终 MCAUSER

② CONNAUTH 口令校验通过了吗？
   DISPLAY AUTHINFO(SYSTEM.DEFAULT.AUTHINFO.IDPWOS)  # CHCKCLNT/CHCKLOCL
   → REQDADM 下特权用户必须给口令

③ OAM 授权够吗？
   dmpmqaut -m QM1 -p <MCAUSER>
   → 需 CONNECT(QMGR) + PUT/GET/INQ(QUEUE)
```

### 5.1 常见根因

| 根因 | 现象 | 处置 |
| :--- | :--- | :--- |
| MCAUSER 是本地不存在的用户 | CHLAUTH 映射后 2035 | 创建本地用户或 LDAP 用户，或改映射 |
| MCAUSER 无任何 OAM 权限 | 能连不能收发 | `SET AUTHREC` 授最小权限 |
| CHLAUTH 默认规则挡住 mqm 组 | mqm 用户走 SVRCONN 被拒 | 用专用业务账号，不碰默认规则 |
| CONNAUTH 口令错误 | AMQ4036/9776 | 核对口令，`CHCKCLNT(REQDADM)` 下特权用户必须提供 |
| 改了 CONNAUTH 没刷新 | 配置改了不生效 | `REFRESH SECURITY TYPE(CONNAUTH)` |
| CHLAUTH 规则改了通道没重启 | 规则不生效 | `STOP CHANNEL` → `START CHANNEL` |

### 5.2 定位技巧

```text
DISPLAY CHSTATUS(*) MCAUSER        # 看通道实际运行用户
DISPLAY QSTATUS(Q1) TYPE(HANDLE)   # 看谁打开队列、用户名
```

> ⚠️ 临时定位可用 `ALTER QMGR CHLAUTH(WARN)` 让规则只记录不阻断，观察日志确认命中哪条规则；生产**不要长期 DISABLED**，定位完恢复 ENABLED 并改为精确规则。`WARN` 本身也不是万能——它只影响 CHLAUTH，不解决 OAM 授权问题。

---

## 6. 🔁 HA 切换与脑裂

### 6.1 多实例切换

| 场景 | 表现 | 说明 |
| :--- | :--- | :--- |
| 优雅切换 | `endmqm -s` 后秒级切换 | 正常，RTO 短 |
| 故障转移 | 主机崩溃后数分钟才起 | **大头在 NFS 锁的 grace period/lease**，非 QMGR 控制范围 |
| 备用起不来 | Standby 一直不接管 | 检查 NFS v4、文件锁、共享目录权限、UID/GID 一致 |

```bash
dspmq -x          # Active/Standby
dspmq -o standby  # 是否允许备用
```

> ⚠️ 多实例**必须用 NFS v4**，NFS v3 不支持文件锁 lease，会导致切换异常。切换慢时先怀疑共享文件系统，而不是 QMGR 本身。

### 6.2 RDQM / Native HA

- RDQM 三节点 quorum 防脑裂；节点离线后要确认 quorum 是否仍成立， quorum 丢失不会自动选主。
- `dspmq -o ha` 看 `HA(Replicated)`；`dspmq -o nativeha` 看 `ROLE/INSTANCE/INSYNC/QUORUM`。
- 端口：DRBD 7000-7100、Pacemaker UDP 5404-5407、MQ 1414；防火墙缺失会导致复制/选举失败。

> ⚠️ 千万不要在 quorum 丢失时强行启动多个实例去「抢主」，这是脑裂和数据损坏的高危操作。按官方恢复流程处理。

---

## 7. 💽 磁盘与日志满

| 现象 | 返回码/日志 | 根因 | 处置 |
| :--- | :--- | :--- | :--- |
| PUT 失败 | 2053 / AMQ7014 | 队列满或磁盘满 | `df -h`、区分队列满 vs 磁盘满 |
| QMGR 异常停止 | FDC + 日志 | 日志目录写满 | 清理需按官方流程，**不可手工删日志** |
| 归档/备份失败 | — | 数据分区满 | 扩容或清理旧备份 |

```bash
df -h /var/mqm
du -sh /var/mqm/log/<QMGR> /var/mqm/qmgrs/<QMGR>
```

> ⚠️ **绝对不要手工删除 `/var/mqm/log` 下的日志子目录**。那是事务日志，删除会破坏可恢复性。日志膨胀先查原因（长事务、归档滞后），再按官方 `LOGMGR` 流程处理。

---

## 8. 🌐 集群故障

| 现象 | 排查命令 | 常见根因 |
| :--- | :--- | :--- |
| 集群队列不可见 | `DISPLAY QCLUSTER(*)`、`DISPLAY CLUSQMGR(*)` | 通道未定义/未启动、仓库未同步 |
| 仓库队列堆积 | `DISPLAY QSTATUS(SYSTEM.CLUSTER.REPOSITORY.QUEUE)` | 集群信息投递失败，可能转 DLQ |
| 消息发不到远端 | `DISPLAY CHSTATUS(TO.*)` | CLUSSDR 指向了部分仓库（应指完整仓库） |
| 升级后属性丢失 | — | 升级顺序错（先升了部分仓库） |

```text
DISPLAY QMGR REPOS                        # 是否完整仓库
DISPLAY CLUSQMGR(*) QMTYPE(REPOS)         # 完整仓库成员
REFRESH CLUSTER(*)                        # 重建集群信息（部分仓库用，大集群代价高）
```

> ⚠️ `REFRESH CLUSTER` 在部分仓库上相对安全，但在完整仓库或大集群上代价很高（大量消息交换），不要随手执行。CLUSSDR 必须指向完整仓库，指向部分仓库会报 AMQ9427/9428。

---

## 9. 🩹 处置 SOP 模板

每次故障按此模板记录，便于复盘：

```text
【故障现象】时间、影响范围、返回码/错误号
【影响评估】哪些业务、消息是否丢失、是否有堆积
【取证】dspmq / DISPLAY CHSTATUS / DISPLAY QSTATUS / AMQERR01.LOG / FDC 摘要
【根因】定位到的直接原因 + 根本原因
【处置】执行了哪些命令（逐步记录）
【验证】队列深度回落、通道 RUNNING、收发测试通过
【预防】监控/配置/流程改进项
```

### dev / prod 差异建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 通道 RESET | 可随意试 | 需两端协调，先取证再操作 |
| 清队列 | 可直接 CLEAR | 先备份/导出，确认消息可丢弃 |
| CHLAUTH | 可 DISABLED 快速定位 | WARN 临时观察，立即恢复 ENABLED |
| 重启 | 随手重启 | 受控操作，留日志证据，变更前记录状态 |
| 处置 | 就地试错 | 按 SOP，重大操作走变更审批 |

---

## 10. 📚 参考来源与整理说明

**官方参考：**

- [Messages（AMQ/返回码索引）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=messages-index)
- [Troubleshooting IBM MQ](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=troubleshooting-index)
- [DISPLAY CHSTATUS（通道状态）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-chstatus-display-channel-status)
- [IBM Support：Configuring and using an IBM MQ 9.3 Multi-Instance in Linux](https://www.ibm.com/support/pages/node/6985543)

**整理说明：**

- 主机、队列、通道、账号、IP 均为文档示例或占位符（`10.0.0.5` 为 RFC1918 私有地址示例），不含真实环境信息。
- 返回码、AMQ 消息号、字段名、命令以 IBM MQ 9.3 官方文档为准；不同维护级别的具体消息文本可能有差异，标注「以随版本官方手册为准」。
- `:---` 表格与代码块已按 VitePress 规范处理，无裸双花括号、无未转义管道符。

> 系列完结：[① 理论概念](/ibmmq-concepts) · [② 安装部署](/ibmmq-deployment) · [③ 业务对接](/ibmmq-business) · [④ 运维操作](/ibmmq-operations) · [⑤ 故障排查](/ibmmq-troubleshooting)
