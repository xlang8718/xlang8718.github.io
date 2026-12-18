# ② IBM MQ 9.3 安装部署实战

> **本文是「IBM MQ 9.3」运维系列的第 ② 篇**，讲版本与授权选型、Linux RPM 安装、多安装共存、创建与配置队列管理器、监听器与死信队列、多实例高可用部署、容器化部署，以及 Fix Pack 升级与部署检查清单。命令以 IBM 9.3 官方安装文档为依据，**具体参数名与默认值以随版本官方手册为准**。
>
> 参考：[Installing IBM MQ on Linux](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=linux-installing-mq) · [setmqinst](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-setmqinst-set-installation) · [Multi-Instance 教程（IBM Support）](https://www.ibm.com/support/pages/node/6985543)
>
> 相关阅读：[① 理论概念与核心架构](/ibmmq-concepts) · [③ 业务对接](/ibmmq-business) · [④ 运维操作](/ibmmq-operations) · [⑤ 故障排查](/ibmmq-troubleshooting) · [⑥ 巡检清单](/ibmmq-inspection)

---

## 1. 🧭 版本与安装形态选型

### 1.1 组件与授权

IBM MQ 按组件分发，安装时按角色选：

| 组件 | 包名关键字 | 适用 |
| :--- | :--- | :--- |
| Runtime | `MQSeriesRuntime` | 所有安装必需（9.3.0 起要求） |
| Server | `MQSeriesServer` | 队列管理器（需 Runtime + Server） |
| Client | `MQSeriesClient` | 仅客户端，不含队列管理器 |
| GSKit | `MQSeriesGSKit` | TLS 证书支持（9.3.0 起要求） |
| Java / JMS | `MQSeriesJava` / `MQSeriesJMS` | Java/JMS 应用 |
| SDK / Samples | `MQSeriesSDK` / `MQSeriesSamples` | 开发与示例程序 `amqsput` 等 |

> ⚠️ 9.3.0 起，**MQ Explorer 已从安装包移除**，图形化管理需另找渠道或用 MQ Console（Web）。别再照着老教程找 `MQSeriesExplorer`。

授权形态（Edition）决定可用特性：Standard / Advanced / Advanced for Developers 等，通过 `setmqinst -l` 设置 ILMT 标签（`advanced`、`nonprod`、`hareplica`）。HA Replica 授权有独立的许可约束，生产 HA 规划时要核对许可。

### 1.2 部署形态速查

| 形态 | 适用 | 运维代价 |
| :--- | :--- | :--- |
| RPM / DEB 系统包 | **自建物理机/虚拟机的首选** | systemd、目录布局官方已处理 |
| 归档安装（多安装共存） | 需要多版本并存、非默认路径 | 手工管理 `setmqinst`/`setmqenv` |
| 容器（IBM MQ Container） | 云原生、Native HA、快速交付 | 持久化、证书、HA 需自行设计 |

---

## 2. 🧰 安装前准备

### 2.1 系统与用户要求

- Linux x86-64，需 **root** 权限安装。
- 运行管理命令的用户须属于 `mqm` 组；业务应用账号也应加入相应组或单独授权（见 ③）。
- 关键目录：安装目录默认 `/opt/mqm`，数据目录 `/var/mqm`。**`/var/mqm` 要与日志分开规划空间**，日志写满会直接导致 PUT 失败（2053）。
- 多实例部署还需准备满足 NFS v4 要求的共享文件系统（见第 6 节）。

### 2.2 时区与时间同步

消息队列对时间敏感（消息 Expiry、时间戳、证书有效期）。部署前确保 NTP/Chrony 正常、`timedatectl` 时区一致。这不是 IBM MQ 的硬性安装步骤，但证书与日志排障时会救命。

---

## 3. ⚙️ RPM 安装标准流程（默认路径）

以下为 `/opt/mqm` 默认安装的通行步骤，**具体文件名与先后以随版本安装包说明为准**：

```bash
# 1. 解包官方介质（需 GNU tar）
tar -zxvf IBM_MQ_9.3.0.0_LINUX_X86-64.tar.gz -C /tmp/mq93

# 2. 接受许可（安装前或安装后均可；-text_only 纯文本模式）
cd /tmp/mq93/MQServer
./mqlicense.sh -accept

# 3. 安装（首次用 -ivh，升级用 -Uvh；9.3 至少需 Runtime + Server + GSKit）
rpm -ivh MQSeriesRuntime*.rpm \
         MQSeriesServer*.rpm \
         MQSeriesGSKit*.rpm \
         MQSeriesClient*.rpm \
         MQSeriesJava*.rpm \
         MQSeriesJMS*.rpm \
         MQSeriesSamples*.rpm

# 4. 设为主安装并加载环境
/opt/mqm/bin/setmqinst -i -p /opt/mqm          # 需 root；主安装只能有一个
. /opt/mqm/bin/setmqenv -s                     # 当前 shell 加载 MQ 环境

# 5. 验证
dspmqver                                        # 显示版本、组件、维护级别
rpm -qa | grep MQSeries
```

> 💡 如果系统里已有 `mq` 用户/组被占用，安装会给出冲突提示；企业环境通常统一规划 UID/GID，跨主机保持一致（多实例切换时数据文件属主要匹配）。

### 3.1 多安装共存（非默认路径）

需要在同一台机器并存多个版本（如 9.2 与 9.3 灰度验证）时：

```bash
# 生成带后缀的安装包（需 pax、rpmbuild）
cd /tmp/mq93/MQServer
./crtmqpkg 2                                   # 后缀 "2"
# 生成 rpm 于 /var/tmp/mq_rpms/2/x86_64/

# 安装到独立路径
rpm --prefix /opt/mqm93 -ivh /var/tmp/mq_rpms/2/x86_64/MQ*.rpm

# 查看所有安装 / 切换主安装
dspmqinst
/opt/mqm93/bin/setmqinst -i -p /opt/mqm93
```

> ⚠️ 主安装（Primary Installation）只能有一个。切换主安装前要先 `setmqinst -x` 取消当前主安装，否则报冲突；取消后默认 PATH 中的命令可能不可用，需用绝对路径或重新 `setmqenv`。

---

## 4. 🏗️ 创建与配置队列管理器

### 4.1 创建

```bash
# 创建队列管理器（-p 一并创建 TCP 监听器 SYSTEM.LISTENER.TCP.1）
crtmqm -p 1414 -u SYSTEM.DEAD.LETTER.QUEUE -d SYSTEM.DEAD.LETTER.QUEUE QM1

# 设为默认队列管理器（省略 -m 时的操作对象）
crtmqm -q QM1

# 启动 / 查看 / 停止
strmqm QM1
dspmq                       # 全部 QMGR 状态
dspmq -m QM1 -o all         # 含安装名、路径、版本
endmqm QM1                  # 受控停止
```

`crtmqm` 常用参数：

| 参数 | 作用 |
| :--- | :--- |
| `-q` | 设为默认队列管理器 |
| `-p <port>` | 创建托管 TCP 监听器（9.3 一起建 `SYSTEM.LISTENER.TCP.1`） |
| `-u <qname>` | 指定死信队列 |
| `-d <qname>` | 指定默认传输队列 |
| `-ld <path>` / `-md <path>` | 指定日志 / 数据目录（多实例必需） |
| `-c "描述"` | 队列管理器描述 |

### 4.2 配置监听器、通道与死信队列

用 `runmqsc` 进入 MQSC 交互，执行对象定义脚本：

```bash
runmqsc QM1
```

```text
DEFINE LISTENER(LSNR.TCP) TRPTYPE(TCP) PORT(1414) CONTROL(QMGR) REPLACE
DEFINE QLOCAL(APP.QL) MAXDEPTH(50000) DEFPSIST(YES) REPLACE
DEFINE QLOCAL(QM2.XMITQ) USAGE(XMITQ) REPLACE
DEFINE QREMOTE(TO.QM2.QL) RNAME(APP.QL) RQMNAME(QM2) XMITQ(QM2.XMITQ) REPLACE
DEFINE CHANNEL(TO.QM2) CHLTYPE(SDR) CONNAME('host2(1414)') XMITQ(QM2.XMITQ) TRPTYPE(TCP) REPLACE
DEFINE CHANNEL(TO.QM1) CHLTYPE(RCVR) TRPTYPE(TCP) REPLACE
DEFINE CHANNEL(APP.SVRCONN) CHLTYPE(SVRCONN) MCAUSER('appuser') REPLACE
ALTER QMGR DEADQ(SYSTEM.DEAD.LETTER.QUEUE) CHLAUTH(ENABLED)
START LISTENER(LSNR.TCP)
```

也可以写成脚本文件批量执行：`runmqsc QM1 < /opt/mqm/config/qm1.mqsc`。

> ⚠️ 监听器是接收方通道启动的前提。用 `CONTROL(QMGR)` 让它随队列管理器自动启停，避免重启后「QMGR 起来了但连不上」的经典坑。启动后用 `DISPLAY LSSTATUS(*)` 与 `netstat -an | grep 1414` 双重确认。

### 4.3 快速验证收发

```bash
# 本地绑定模式测试
printf "hello mq\n" | amqsput APP.QL QM1
amqsget APP.QL QM1

# 客户端模式测试（走 SVRCONN）
export MQSERVER='APP.SVRCONN/TCP/host1(1414)'
printf "hello client\n" | amqsputc APP.QL QM1
amqsgetc APP.QL QM1
```

---

## 5. 📦 应用 Fix Pack 与升级

```bash
# 用 crtmqfp 生成带维护级别后缀的 rpm
cd /tmp/fp930x
./crtmqfp 4                                # 生成 MQSeries*U9304*.rpm

# 升级安装（rpm -Uvh，保持 --prefix 与既有安装一致）
rpm -Uvh MQSeries*U9304*.rpm

# 验证维护级别
dspmqver                                   # 确认 Level 已更新
```

> ⚠️ **集群升级顺序**：先完整存储库、后部分存储库；升级窗口内保持版本混合可运行的时间尽量短。升级前务必备份 `/var/mqm`（见 ④ 运维操作）。对 LTS，跨大版本升级要查官方升级路径，不能跨级跳。

---

## 6. 🔁 多实例高可用部署（NFS v4）

多实例用一个队列管理器的两份进程（Active + Standby）配共享存储实现故障转移，是不引入额外软件的 HA 方案。

### 6.1 共享文件系统硬性要求

- **必须用 NFS v4**（POSIX 兼容、支持 lease 锁），**NFS v3 不支持**；非 Windows 平台禁用 SMB。
- 共享存储需满足三点：数据写入完整、保证独占锁、故障后能自动释放锁。
- 两节点对共享目录的 UID/GID 与权限要一致（`mqm` 用户）。

### 6.2 部署步骤

```bash
# 在共享存储上准备目录（NFS 挂载点 /MQHA）
mkdir -p /MQHA/logs /MQHA/qmgrs
chown -R mqm:mqm /MQHA

# 创建使用共享日志/数据的队列管理器（在节点1执行）
crtmqm -ld /MQHA/logs -md /MQHA/qmgrs -u SYSTEM.DEAD.LETTER.QUEUE QMHA

# 两节点都启动（-x 表示允许备用实例）
strmqm -x QMHA          # 节点1
strmqm -x QMHA          # 节点2

# 查看实例角色
dspmq -x                # 显示 Active / Standby
dspmq -o standby        # 是否允许启动备用实例
```

### 6.3 切换与重连

```bash
# 在 Active 节点优雅切换（不停止备用实例）
endmqm -s QMHA           # -si 还会要求客户端重连
```

客户端必须配置自动重连，HA 才闭环。三种常见方式：

| 方式 | 配置要点 |
| :--- | :--- |
| MQSERVER | `CONNAME('host1(1414),host2(1414)')` 逗号分隔连接名列表 |
| CCDT | CLNTCONN 定义多个 CONNAME，客户端用 `MQCHLLIB`/`MQCHLTAB` 指向 |
| JMS | 连接工厂 `connectionNameList` + `WMQ_CM_CLIENT` + 重连选项 |

> ⚠️ 故障转移耗时的**大头在文件系统**：主机崩溃后，NFS 要等锁的 grace period 与 lease 到期，可能耗时数分钟，这不在队列管理器控制范围内。优雅切换（`endmqm -s`）才是秒级。规划 RTO 时要区分这两种场景。
>
> ⚠️ 停止备用实例必须加 `-x`（`endmqm -x QMHA`）；不加 `-s` 的普通 `endmqm` 会同时结束活动与备用实例。

---

## 7. 🐳 容器化部署（简述）

IBM MQ Container 适合云原生与快速交付，高可用走 **Native HA**（基于日志复制的三实例 quorum）：

```bash
# 示例：单容器开发/测试（镜像名、环境变量以官方镜像文档为准）
docker run -d \
  -e LICENSE=accept \
  -e MQ_QMGR_NAME=QM1 \
  -p 1414:1414 -p 9443:9443 \
  ibmcom/mq:9.3
```

> 💡 生产容器化要点：持久化卷（数据/日志分离）、TLS 证书挂载、Native HA 三实例的 quorum 与反亲和调度、资源限制、健康检查。容器内的具体镜像标签、环境变量名、端口以 IBM MQ Container 官方镜像文档为准；Native HA 状态用 `dspmq -o nativeha` 查看（ROLE / INSTANCE / INSYNC / QUORUM）。

---

## 8. ✅ 部署检查清单

| # | 检查项 | 验证命令/方法 |
| :--- | :--- | :--- |
| 1 | 版本与维护级别符合基线 | `dspmqver` |
| 2 | 主安装与 PATH 正确 | `dspmqinst`、`. /opt/mqm/bin/setmqenv -s` |
| 3 | QMGR 状态 Running | `dspmq -m QM1` |
| 4 | 监听器在监听 1414 | `DISPLAY LSSTATUS(*)`、`netstat -an \| grep 1414` |
| 5 | 死信队列已启用 | `DISPLAY QMGR DEADQ` |
| 6 | 通道定义与对端配对 | `DISPLAY CHANNEL(*)`、`PING CHANNEL` |
| 7 | 本地收发测试通过 | `amqsput` / `amqsget` |
| 8 | 客户端模式测试通过 | `amqsputc` / `amqsgetc` |
| 9 | 日志目录空间充足 | `df -h /var/mqm` |
| 10 | （HA）实例角色正确 | `dspmq -x`、`dspmq -o ha` |

### dev / prod 差异建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 版本流 | 可用 CD 体验新特性 | 固定 LTS + 明确维护级别 |
| 认证 | 可临时 `CHLAUTH(DISABLED)` 简化 | 必须 CHLAUTH + CONNAUTH + OAM 全套 |
| HA | 单实例即可 | 多实例/RDQM/Native HA + 客户端重连 |
| 存储 | 单盘 | 数据/日志分离，容量监控+告警 |
| 升级 | 随意 | 先备份、先完整存储库、灰度窗口 |

---

## 9. 📚 参考来源与整理说明

**官方参考：**

- [Installing IBM MQ on Linux](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=linux-installing-mq)
- [setmqinst（主安装/授权标签）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-setmqinst-set-installation)
- [dspmq（状态查看）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers)
- [IBM Support：Configuring and using an IBM MQ 9.3 Multi-Instance in Linux](https://www.ibm.com/support/pages/node/6985543)

**整理说明：**

- 主机名、端口、队列名、通道名均为文档示例或占位符，不含真实环境信息；口令一律不写入正文。
- 安装包文件名、组件组合、维护级别后缀、镜像标签与环境变量名随版本演进，均标注「以随版本官方手册为准」，执行前核对目标介质说明。
- 本文聚焦单机与多实例部署；RDQM 的卷组/防火墙/SELinux 细节与 Native HA 的容器编排属于专项主题，落地前请查对应官方章节。

> 下一步：[③ 业务对接](/ibmmq-business) —— 队列与通道命名规范、MQI/JMS 接入、CCDT 与可靠投递。
