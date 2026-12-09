# ① 达梦 DM8 集群部署与高可用架构

> **本文是「达梦 DM8」运维系列的第 ① 篇**，讲版本形态选型、数据守护（Data Watch）原理、配置文件族与搭建流程。达梦的高可用不是「主从复制」一套概念，而是**主库 / 备库 / 守护进程 / 监视器**四角色加 **MAL 通信链路**的组合，照 MySQL 或 Oracle 的经验套命令会踩坑。依据达梦在线服务平台《数据守护集群》《DM8 数据共享集群》官方手册。
>
> 参考：[达梦数据守护集群](https://eco.dameng.com/document/dm/zh-cn/start/dm-cluster.html) · [DM8 配置文件说明](https://eco.dameng.com/document/dm/zh-cn/pm/configuration-description.html) · [DM8 性能诊断](https://eco.dameng.com/document/dm/zh-cn/ops/performance-diagnosis.html)
>
> 相关阅读：[② 业务对接规范](/dameng-business) · [③ 日常操作速查](/dameng-daily-ops) · [④ 监控告警建设](/dameng-alerting) · [⑤ 故障处理手册](/dameng-troubleshooting) · [⑥ 性能调优指南](/dameng-tuning) · [⑦ 巡检工作清单](/dameng-inspection)

---

## 1. 🧭 先分清「库」与「实例」

官方手册明确：数据守护文档里不再严格区分数据库和数据库实例，但排障时二者必须分清。

| 概念 | 是什么 | 运维含义 |
| :--- | :--- | :--- |
| 数据库 Database | 数据文件、临时文件、重做日志文件、控制文件的集合，落在磁盘/文件系统 | 备份、还原、存储扩容的对象 |
| 数据库实例 Instance | 一组操作系统进程/线程 + 内存 | 启停、连接、参数生效的对象 |
| 主库 Primary | 提供完整数据库服务的实例 | 生产库，承担读写 |
| 备库 Standby | **提供只读服务**的实例 | 容灾、备份、只读查询；支持临时表 DML |

> 📌 备库「只读」有一个官方明确但容易被忽略的例外：**备库支持临时表的 Insert/Delete/Update**。原因是临时表修改不产生 REDO 日志，主库本来也无法同步这部分数据。做只读业务分流时不要把它当成完全无写入能力的节点。

---

## 2. ⚖️ 高可用形态选型

| 形态 | 官方定位 | 解决什么 | 不解决什么 |
| :--- | :--- | :--- | :--- |
| 单实例 | 基础部署 | 功能可用性 | 任何高可用，❌ 仅 dev/测试 |
| **实时主备** | 一主 + 1~N 个实时归档备库 | 可用性、数据安全性、秒级切换 | 共享存储故障、异地容灾之外的计算扩展 |
| **读写分离集群** | 主库 + 多个即时/实时备库 | 只读负载分摊 | 备库查询实时性要求高的场景 |
| **DMDSC 数据共享集群** | 多实例同时访问共享存储 | 更高可用性与事务吞吐 | **共享存储本身是单点**，存储失效服务中断 |
| **DMDSC + 数据守护** | DSC 集群与单节点互为主备 | 兼顾共享集群性能与异地容灾 | 部署与运维复杂度最高 |
| DMMPP | 大规模并行处理 | 分析型海量数据 | OLTP 高可用 |

> ⚠️ 官方对 DMDSC 的风险提示非常直白：「由于数据是保存在共享存储上，当出现存储失效等故障时，数据库服务将会中断」。因此**核心系统不要用 DMDSC 单独承载容灾**，官方给出的组合是 DMDSC 集群数据守护 —— 主库备库各自有独立存储，靠 Redo 日志同步。

---

## 3. 🔩 数据守护的六个核心角色

```
应用
 │  读写（主库）/ 只读（备库）
 ├────────────── 主库 Primary ──────────────
 │                  │ 产生 RLOG_PKG（REDO 日志包）
 │                  │ 经 MAL 系统发送
 │                  ▼
 │              备库 Standby ── REDO 重演服务（严格按日志先后顺序）
 │
 ├── dmwatcher  守护进程：与数据库实例同机部署，监控实例状态与主备同步
 │              是消息中转站，接收实例/其他守护进程/监视器的消息
 └── dmmonitor  监视器：一般部署在实例与守护进程之外的第三台机器
                执行用户命令、监控故障、实现自动切换（确认监视器）
```

| 角色/机制 | 官方定义要点 |
| :--- | :--- |
| REDO 日志 | 记录**物理数据页**内容变动；DML 与 DDL 最终都体现为数据页修改 |
| RLOG_PKG | 主备之间 REDO 日志传输的单位，以日志包为单位发送 |
| MAL 系统 | 主库通过 MAL 系统把 RLOG_PKG 发往备库；配置文件 `dmmal.ini` |
| REDO 重演 | 备库由专门的重演服务解析日志、修改物理数据页，**重演过程中备库会生成自身 REDO** |
| 守护进程 dmwatcher | 数据守护系统核心工具，故障时启动各种处理预案；**必须和被守护实例同机** |
| 监视器 dmmonitor | 监控守护系统、执行命令、自动切换；确认监视器可无人值守自动接管 |
| OGUID | 数据守护唯一标识码，**同一守护进程组内所有库、守护进程、监视器必须一致** |

> 📌 实时归档的官方语义要记牢：主库**先把 RLOG_PKG 发到备库，再写入本地联机 REDO 日志文件**；但「备库确认收到」**不等于「备库已完成重演」**，主备之间仍存在时间差。这正是「切换前必须确认归档 Valid」的原因。

---

## 4. 📁 配置文件族（写脚本前先背这张表）

| 文件 | 作用 | 关键项（示例值一律以随版本官方手册为准） |
| :--- | :--- | :--- |
| `dm.ini` | 实例主配置 | `INSTANCE_NAME`、`PORT_NUM`、`MAL_INI=1`、`ARCH_INI=1`、`ALTER_MODE_STATUS=0`、`ENABLE_OFFLINE_TS=2`、`DW_PORT` |
| `dmmal.ini` | MAL 通信链路 | `MAL_INST_NAME`、`MAL_HOST`、`MAL_PORT`、`MAL_INST_HOST`、`MAL_INST_PORT`、`MAL_DW_PORT` |
| `dmarch.ini` | 归档配置 | `ARCH_TYPE`（REALTIME / TIMELY / ASYNC 等）、`ARCH_DEST`；**组内互配** |
| `dmwatcher.ini` | 守护进程 | `INST_OGUID`、`INST_INI`、`INST_AUTO_RESTART`、`INST_STARTUP_CMD`、`INST_ERROR_TIME`、`INST_RECOVER_TIME` |
| `dmmonitor.ini` | 监视器 | `MON_DW_CONFIRM`（是否确认监视器）、`MON_LOG_PATH`、`INST_OGUID` |
| `dm_svc.conf` | 客户端服务名 | 服务名映射、读写分离属性；见 ② 业务对接 |

DMDSC 场景还要额外增加一组：

| 文件 | 作用 |
| :--- | :--- |
| `dmdcr_cfg.ini` | DCR 磁盘配置，格式化 DCR 磁盘用 |
| `dmdcr.ini` | `DMDCR_PATH`、`DMDCR_MAL_PATH`、`DMDCR_SEQNO`（**各节点必须不同**） |
| `dmasvrmal.ini` | DMASM 的 MAL 配置 |
| `dminit.ini` | `dminit control=` 批量创建 DSC 实例 |

> ⚠️ 官方文档给出的 `dmwatcher.ini` 关键默认值：`INST_AUTO_RESTART` 缺省 **0**（不自动重启实例），`INST_ERROR_TIME` 缺省 **15 秒**（收不到守护进程消息即认定故障），`INST_RECOVER_TIME` 缺省 **60 秒**；且数据守护启动完成、Switchover / Takeover / 强制 Open 之后，主库守护进程会把 `INST_RECOVER_TIME` 内存值**强制设为 3**，以便尽快启动历史数据同步。巡检脚本别把这些内存值与配置文件静态值混为一谈。

---

## 5. 🚀 实时主备搭建流程（官方标准路径）

```text
1. 规划
   主库 / 备库 / 监视器三机；每组分配 实例端口、MAL_PORT、MAL_INST_DW_PORT、MAL_DW_PORT
   组内统一 OGUID；确认各机时间同步、防火墙放通 MAL 链路

2. 初始化实例
   主备机分别执行 dminit（PATH / INSTANCE_NAME / PORT_NUM 等按规划）

3. 备份还原
   主库做脱机备份（dmrman 或控制台），把备份集传到备机还原
   —— 数据守护要求备库以主库的备份为基础，不能各自独立初始化

4. 配置四个文件
   dm.ini / dmmal.ini / dmarch.ini / dmwatcher.ini
   组内 MAL 信息一致；归档目标按「任一备库都可能成为主库」互配

5. 以 Mount 方式启动主备库，设置 OGUID 与模式
   disql 中执行 SP_SET_OGUID、ALTER DATABASE PRIMARY / STANDBY

6. 配置并启动 dmmonitor.ini（确认监视器单独一台机器）

7. 启动各机 dmwatcher，最后启动监视器
   观察守护系统与主备状态均为 OPEN、归档状态 Valid
```

```sql
-- 以 Mount 方式设置 OGUID 与主备模式（示意，参数值按现场规划）
SP_SET_OGUID(453331);
ALTER DATABASE PRIMARY;
-- 备库侧对应执行
SP_SET_OGUID(453331);
ALTER DATABASE STANDBY;
```

> ⚠️ 第 5 步必须 **Mount 状态**下设置，`ALTER_MODE_STATUS` 在生产集群通常置 0（不允许直接改模式），改模式前先按官方手册核对当前值，否则会报模式不允许修改。

---

## 6. 🔁 切换 / 接管命令的边界（最容易出事故的一节）

| 命令 | 发起方 | 场景 | 官方风险提示 |
| :--- | :--- | :--- | :--- |
| `Switchover` | 监视器 | 计划内主备角色互换（升级、维护） | 一键完成角色转换，保持服务不中断 |
| `Takeover` | 监视器 / 确认监视器自动 | 主库故障，备库接管 | 自动切换模式下无需人工干预 |
| `Takeover Force` | 监视器 | Takeover 不成功且主库短期无法恢复 | **必须由用户确认主库故障前归档为 Valid，否则会引发守护进程组分裂** |
| 强制 `Open` 主库 | 监视器 | 特殊场景 | 官方明确其后主库守护进程会强制加快历史数据同步 |

其他自动化行为（官方文档「实时主备」章节）：

- **备库故障**：不影响主库；守护进程自动把该实时归档置为 **Invalid**，失效备库。
- **备库恢复**：守护进程通知主库发送归档 REDO 重新同步，历史数据同步完成后把归档状态改回 **Valid**。
- **原主库恢复**：备库接管后，原主库会被自动改为 **Standby** 重新加入主备系统。
- **备库接管后数据一致性**：以「备库已重演完所有 REDO」为前提，这是秒级切换能成立的根据。

---

## 7. 🧱 DMDSC 部署要点

```bash
# DSC 启动顺序（示意，路径与设备名按现场规划）
# 1) 各节点启动集群同步服务
dmcss dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
# 2) 各节点启动 DMASM 服务
dmasmsvr dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
# 3) 用 dmasmtool 创建 ASM 磁盘组
dmasmtool dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
# 4) dminit control= 创建实例
dminit control=/home/dmdba/dmdsc/dminit.ini
# 5) 各节点启动实例
dmserver /home/dmdba/dmdsc/DSC0/dm.ini dcr_ini=/home/dmdba/dmdsc/dmdcr.ini
```

DMDSC 关键组件：

| 组件 | 职责 |
| :--- | :--- |
| DMCSS | 集群同步服务，控制节点选举、状态检测、故障处理、节点重加入 |
| DMCSSM | 集群监视器，提供集群命令与状态查看 |
| DMASM | 自动存储管理，含 DMASMCMD / DMASMSVR / DMASMAPI / DMASMTOOL |
| DCR 磁盘 | 存放集群配置信息，`dmdcr.ini` 指向；**所有节点的 `DMDCR_SEQNO` 必须不同** |
| 控制守护进程 | DSC 作数据守护时，只有控制节点的守护进程发起 OPEN / 故障处理 / 恢复命令 |

> 📌 DSC 主库同步 Redo 到备库时，由**控制节点收集所有节点的 Redo 日志**发送，备库侧由重演节点重演；DSC 作为备库时，主库日志发到 DSC 控制节点重演，普通节点不接收日志。排障时先确认「谁是控制节点」。

---

## 8. ✅ 部署验收速查表

| 检查项 | 期望 | 命令/位置 |
| :--- | :--- | :--- |
| 实例版本一致 | 主备同版本 | `SELECT * FROM V$VERSION;` |
| OGUID 一致 | 组内全部相同 | 各 `dmwatcher.ini` / `dmmonitor.ini` |
| MAL 链路通 | 无防火墙拦截 | 检查 `dmmal.ini` 端口连通性 |
| 归档状态 | `Valid` | 监视器 / 动态视图 |
| 守护进程状态 | OPEN | `dmmonitor` 交互命令 |
| DSC 实例可见 | 全部节点可见 | `SELECT * FROM SYS.GV$INSTANCE;` |
| 切换演练 | Switchover 往返成功 | 维护窗口内执行并回切 |

---

## 9. 📚 官方依据与边界

- 本文的组件定义、切换命令语义、DMDSC 风险提示均来自达梦在线服务平台《数据守护集群》《DM8 Data Shared Cluster》手册。
- 配置文件参数名、`ARCH_TYPE` 取值、`dminit` / `dmasmtool` 的具体参数**随版本演进**，部署前必须以**随版本交付的官方手册**核对，本文不固化未经官方确认的取值。
- 端口、OGUID、实例名、路径均为示例，现场按规划替换；生产操作前在维护窗口演练 Switchover 与回切。
