# ④ IBM MQ 9.3 运维操作速查

> **本文是「IBM MQ 9.3」运维系列的第 ④ 篇**，讲队列管理器生命周期、`runmqsc` 与 MQSC 命令速查、对象管理、日常巡检、CHLAUTH/CONNAUTH 安全运维、备份恢复与日志管理。命令以 IBM 9.3 官方文档为依据，**具体参数名与默认值以随版本官方手册为准**。
>
> 参考：[dspmq](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers) · [runmqsc](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-runmqsc-run-mq-commands) · [DISPLAY QSTATUS](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-qstatus-display-queue-status)
>
> 相关阅读：[① 理论概念与核心架构](/ibmmq-concepts) · [② 安装部署](/ibmmq-deployment) · [③ 业务对接](/ibmmq-business) · [⑤ 故障排查](/ibmmq-troubleshooting) · [⑥ 巡检清单](/ibmmq-inspection)

---

## 1. 🔄 队列管理器生命周期

### 1.1 控制命令速查

| 命令 | 作用 | 常用参数 |
| :--- | :--- | :--- |
| `crtmqm` | 创建 QMGR | `-q` 默认、`-p` 监听器、`-u` DLQ、`-d` 默认 XMITQ、`-ld/-md` 日志/数据目录 |
| `strmqm` | 启动 | `-x` 多实例、`-ns` 不启通道启动器/命令服务器/监听器且忽略 CONNAUTH |
| `dspmq` | 查看状态 | `-m`、`-o all/standby/ha/dr/nativeha`、`-x`、`-c`（连接进程） |
| `endmqm` | 停止 | `-w` 等待、`-i` 立即、`-p` 抢占、`-s/-si` 多实例切换 |
| `dltmqm` | 删除 | 须先停止 |

```bash
dspmq                          # 所有 QMGR 状态
dspmq -m QM1 -o all            # 含安装信息
dspmq -x                       # 多实例角色 Active/Standby
dspmq -o ha                    # 是否 HA RDQM
dspmq -o dr                    # DRROLE(Primary/Secondary)
dspmq -o nativeha              # Native HA 的 ROLE/INSTANCE/INSYNC/QUORUM
dspmq -c -m QM1                # 当前连接到 QMGR 的进程
```

> ⚠️ `endmqm` 的四种停止方式影响数据与应用：`-w` 等待应用断开后停；`-i` 立即断开（应用可能报错）；`-p` 抢占（最后手段）；生产受控停机用默认或 `-w`，不要随手 `-i/-p`。`strmqm -ns` 会跳过 CONNAUTH，可用于**紧急绕过认证**做管理，但用完要恢复。

---

## 2. 🛠️ runmqsc 与 MQSC 命令

### 2.1 runmqsc 用法

```bash
runmqsc QM1                       # 交互模式
runmqsc QM1 < /opt/mqm/cfg/qm1.mqsc   # 脚本批量执行
runmqsc -n                        # 操作 CCDT（不连 QMGR，须单独使用）
runmqsc -u appuser QM1            # 指定用户（会提示口令）
```

> ⚠️ `runmqsc -w` 让输出转后台不可见，`-e` 抑制回显。日常排查别加 `-w`，否则看不到 DISPLAY 结果。

### 2.2 MQSC 命令速查

**定义类（DEFINE）：**

```text
DEFINE QLOCAL(Q1) MAXDEPTH(50000) DEFPSIST(YES) REPLACE
DEFINE QALIAS(A1) TARGQ(Q1) REPLACE
DEFINE QREMOTE(R1) RNAME(Q1) RQMNAME(QM2) XMITQ(QM2.XMITQ) REPLACE
DEFINE QLOCAL(QM2.XMITQ) USAGE(XMITQ) REPLACE
DEFINE CHANNEL(TO.QM2) CHLTYPE(SDR) CONNAME('host2(1414)') XMITQ(QM2.XMITQ) REPLACE
DEFINE CHANNEL(APP.SVRCONN) CHLTYPE(SVRCONN) MCAUSER('appuser') REPLACE
DEFINE LISTENER(LSNR) TRPTYPE(TCP) PORT(1414) CONTROL(QMGR) REPLACE
```

**查询类（DISPLAY）：**

```text
DISPLAY QMGR ALL                       # 队列管理器全部属性
DISPLAY QLOCAL(*) CURDEPTH MAXDEPTH    # 本地队列深度
DISPLAY QSTATUS(Q1) ALL                # 队列运行状态（CURDEPTH/IPPROCS/OPPROCS/UNCOM/MSGAGE）
DISPLAY QSTATUS(Q1) TYPE(HANDLE)       # 谁打开着队列
DISPLAY CHANNEL(*) ALL                 # 通道定义
DISPLAY CHSTATUS(*) ALL                # 通道运行状态（RUNNING/RETRY/STOPPED）
DISPLAY LISTENER(*) / DISPLAY LSSTATUS(*)  # 监听器定义/状态
DISPLAY CONN(*) WHERE(APPLTAG EQ xxx) UOWSTDA  # 长时间未提交的工作单元
```

**操作与维护类：**

```text
START LISTENER(LSNR) / STOP LISTENER(LSNR)
START CHANNEL(TO.QM2) / STOP CHANNEL(TO.QM2) MODE(QUIESCE)
PING CHANNEL(TO.QM2)          # 通道连通性测试
RESET CHANNEL(TO.QM2)         # 通道序列号重置（对端序列不符时）
RESOLVE CHANNEL(TO.QM2) ACTION(COMMIT)
CLEAR QLOCAL(Q1)              # 清空队列（谨慎，先确认消息可丢弃）
ALTER QLOCAL(Q1) INHIBPUT(NO) # 解除禁入
```

> 💡 所有 `DEFINE` 建议带 `REPLACE`，重复执行幂等；但生产改对象前先用 `DISPLAY` 看当前值，避免覆盖他人改动。

---

## 3. 📊 日常巡检项

### 3.1 巡检清单（日/周/月）

| 频率 | 检查项 | 命令/方法 | 关注阈值 |
| :--- | :--- | :--- | :--- |
| 日 | QMGR 状态 | `dspmq` | Running |
| 日 | 队列深度 | `DISPLAY QSTATUS(*) ALL` | CURDEPTH 接近 MAXDEPTH 需关注 |
| 日 | 通道状态 | `DISPLAY CHSTATUS(*) ALL` | 非 RUNNING/INACTIVE 需排查 |
| 日 | 监听器状态 | `DISPLAY LSSTATUS(*)` | RUNNING |
| 日 | 死信队列 | `DISPLAY QSTATUS(SYSTEM.DEAD.LETTER.QUEUE)` | CURDEPTH>0 表示有投递失败 |
| 日 | 磁盘空间 | `df -h /var/mqm` | 日志/数据分区余量 |
| 日 | 错误日志 | 检查 `AMQERR01.LOG` 新增 ERROR | 有 ERROR 需定位 |
| 周 | FDC 转储 | 查看 `/var/mqm/errors` 下 `*.FDC` | 有 FDC 需分析 |
| 周 | 通道重试/不一致 | `DISPLAY CHSTATUS` 的 RETRY | 长期 RETRY 需处理 |
| 月 | 备份有效性 | 验证备份可恢复 | 见第 5 节 |
| 月 | 证书有效期 | 检查 TLS 证书到期时间 | 临近到期提前更换 |
| 月 | 授权漂移 | `dmpmqaut` 对比基线 | 非预期变更需追溯 |

### 3.2 队列深度关键字段

`DISPLAY QSTATUS(Q1) ALL` 中：

| 字段 | 含义 |
| :--- | :--- |
| `CURDEPTH` | 当前深度（含未落实消息，结合 `UNCOM` 判断） |
| `IPPROCS` | 打开用于 GET 的应用数（0 = 没消费者） |
| `OPPROCS` | 打开用于 PUT 的应用数 |
| `UNCOM` | 未提交消息数 |
| `LGETDATE/LGETTIME` | 最后 GET 时间（需 `MONQ(HIGH)`，默认不采集） |
| `MSGAGE` | 最老消息存活时长 |

> 💡 `MONQ` 默认为 `LOW` 或 `OFF`，`LGETTIME`/`MSGAGE` 可能为空。需要按「消息滞留时间」告警时，先把队列 `MONQ` 调高（如 `ALTER QLOCAL(Q1) MONQ(HIGH)`），否则监控拿不到数据。

---

## 4. 🔐 安全运维

### 4.1 CHLAUTH 运维

```text
DISPLAY QMGR CHLAUTH CONNAUTH        # 全局开关
DISPLAY CHLAUTH(*)                    # 所有规则
DISPLAY CHLAUTH(APP.SVRCONN) MATCH(RUNCHECK) CLNTUSER('appuser') ADDRESS('10.0.0.5')
SET CHLAUTH(APP.SVRCONN) TYPE(USERMAP) CLNTUSER('appuser') MCAUSER('order_app') ACTION(REPLACE)
```

- `MATCH(RUNCHECK)` 用于**验证某客户端会以哪个 MCAUSER 运行**，是排查 2035 的利器。返回 AMQ9783 表示映射结果。
- 规则类型：`BLOCKUSER`、`BLOCKADDR`、`ADDRESSMAP`、`USERMAP`（仅 SVRCONN）、`SSLPEERMAP`、`QMGRMAP`。
- `USRC` 取值：`MAP`（映射 MCAUSER）、`CHANNEL`（保留客户端断言用户，配合 CONNAUTH）、`NOACCESS`。
- ⚠️ 规则修改只在通道**下次启动**生效：`STOP CHANNEL(name)` → `START CHANNEL(name)`。

### 4.2 CONNAUTH 运维

```text
DISPLAY AUTHINFO(SYSTEM.DEFAULT.AUTHINFO.IDPWOS)
ALTER AUTHINFO(SYSTEM.DEFAULT.AUTHINFO.IDPWOS) AUTHTYPE(IDPWOS) CHCKCLNT(REQUIRED)
REFRESH SECURITY TYPE(CONNAUTH)       # 修改后必须执行
```

| 属性 | 含义 | 常见值 |
| :--- | :--- | :--- |
| `AUTHTYPE` | 认证类型 | `IDPWOS`（本地 OS）/ `IDPWLDAP` / `NONE` |
| `CHCKCLNT` | 客户端口令校验 | `NONE` / `OPTIONAL` / `REQDADM`（默认）/ `REQUIRED` |
| `CHCKLOCL` | 本地绑定校验 | `OPTIONAL`（默认）/ `REQUIRED` / `REQDADM` |
| `ADOPTCTX` | 是否采用客户端断言用户授权 | `YES` / `NO` |

> ⚠️ 若 `CHCKLOCL(REQUIRED/REQDADM)`，本地 `runmqsc` 可能报 AMQ8135 Not authorized。此时用 `runmqsc -u userid` 输入口令，或 `strmqm -ns` 进入无认证模式做紧急管理（用完恢复）。

### 4.3 OAM 授权运维

```text
SET AUTHREC PROFILE('ORDER.PAY.Q') OBJTYPE(QUEUE) PRINCIPAL('order_app') AUTHADD(PUT,GET,INQ)
dmpmqaut -m QM1 -t queue -n ORDER.PAY.Q        # 导出对象授权
dmpmqaut -m QM1 -p order_app                    # 导出某用户授权
```

- OAM 授权**即时生效**，无需重启。
- 排查 2035 的关键是确认**最终生效的用户**：`DISPLAY CHSTATUS(*) MCAUSER` 或 `DISPLAY QSTATUS(...) TYPE(HANDLE)` 看实际用户，再核对它是否有对应权限。

---

## 5. 💾 备份与恢复

### 5.1 备份范围

| 对象 | 位置 | 说明 |
| :--- | :--- | :--- |
| 队列管理器数据 | `/var/mqm/qmgrs/<QMGR>/` | 队列定义、消息数据 |
| 日志 | `/var/mqm/log/<QMGR>/` | 恢复与事务的关键，必须与数据同备份点 |
| 配置脚本 | 自定义目录 | `runmqsc` 导出脚本、CCDT、证书、mqclient.ini |
| 权限定义 | `dmpmqaut` 导出 | OAM/CHLAUTH 配置 |

> ⚠️ 数据与日志必须**同一时间点的备份**，分开备份会导致恢复后事务不一致。在线备份用 `runmqsc` 的方式或官方备份工具，具体命令以随版本官方手册为准；停止 QMGR 后做冷备份最简单可靠，但有停机窗口。

### 5.2 恢复要点

- 恢复到同版本/兼容维护级别的环境；先恢复数据，再恢复日志与配置。
- 验证：`strmqm` 能正常启动、队列深度符合预期、通道能连、消息可收发。
- 定期做**恢复演练**，备份「存在」不等于「可恢复」。

---

## 6. 📄 日志管理

| 日志 | 位置 | 用途 |
| :--- | :--- | :--- |
| 错误日志 | `/var/mqm/qmgrs/<QMGR>/errors/AMQERR01.LOG` | QMGR 级错误（客户端侧在 `MQ_DATA_PATH/errors`） |
| FDC 转储 | `/var/mqm/errors/*.FDC` | 内部异常详情，排障关键证据 |
| 队列管理器日志 | `/var/mqm/log/<QMGR>/` | 事务恢复日志，**不可手工删除** |
| 通道日志 | 同上错误日志 | 通道启停、重连记录 |

```bash
# 查看最近的 QMGR 错误
tail -100 /var/mqm/qmgrs/QM1/errors/AMQERR01.LOG

# 查看 FDC 摘要
ls -lt /var/mqm/errors/*.FDC | head
```

> ⚠️ **绝对不要手工删除 `/var/mqm/log` 下的日志子目录**，那是队列管理器的事务日志，删除会破坏可恢复性。日志清理由 QMGR 按 `LOGMGR` 配置自动循环管理；磁盘告警要先查是不是日志目录异常膨胀，再按官方流程处理。

---

## 7. ✅ 运维速查表

| 场景 | 命令 |
| :--- | :--- |
| 看所有 QMGR | `dspmq` |
| 看队列深度 | `DISPLAY QSTATUS(Q1) ALL` |
| 看通道状态 | `DISPLAY CHSTATUS(*) ALL` |
| 看谁占用队列 | `DISPLAY QSTATUS(Q1) TYPE(HANDLE)` |
| 测通道连通 | `PING CHANNEL(TO.QM2)` |
| 验证权限映射 | `DISPLAY CHLAUTH(chl) MATCH(RUNCHECK) CLNTUSER(u) ADDRESS(ip)` |
| 刷新认证 | `REFRESH SECURITY TYPE(CONNAUTH)` |
| 看当前连接进程 | `dspmq -c -m QM1` |
| 看错误日志 | `tail -100 .../AMQERR01.LOG` |

### dev / prod 差异建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 停机方式 | 可直接 `endmqm -i` | 受控 `endmqm`/`-w`，变更前公告 |
| MONQ | 默认即可 | 关键队列 `MONQ(HIGH)` 支撑告警 |
| 日志监控 | 人工偶尔看 | AMQERR01/FDC 采集到日志平台+告警 |
| 备份 | 可选 | 定期冷备 + 恢复演练，数据/日志同一备份点 |
| 安全变更 | 可 DISABLED 调试 | 全程 ENABLED，改规则走 RUNCHECK 验证 |

---

## 8. 📚 参考来源与整理说明

**官方参考：**

- [dspmq（状态查看）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers)
- [runmqsc（运行 MQSC 命令）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-runmqsc-run-mq-commands)
- [DISPLAY QSTATUS（队列状态）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-qstatus-display-queue-status)
- [IBM MQ 9.3 官方文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x)

**整理说明：**

- 主机名、队列名、通道名、账号、IP 均为文档示例或占位符（`10.0.0.5` 为 RFC1918 私有地址示例），不含真实环境信息。
- 命令参数、字段、默认值、日志路径以 IBM MQ 9.3 官方文档为准；不同安装路径/版本可能略有差异，标注「以随版本官方手册为准」。
- 具体故障的根因分析与处置 SOP 见 ⑤ 故障排查。

> 下一步：[⑤ 故障排查](/ibmmq-troubleshooting) —— 返回码速查、通道不通、队列堆积、2035 权限、HA 切换与集群故障的定位与处置。
