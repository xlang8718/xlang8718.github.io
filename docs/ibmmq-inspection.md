# ⑥ IBM MQ 9.3 巡检工作清单

> **本文是「IBM MQ 9.3」运维系列的第 ⑥ 篇**，讲分级巡检清单、健康基线、自动化巡检脚本、巡检报告模板与 HA 环境专项巡检。巡检的目的是「在业务发现之前发现问题」——队列深度是否异常、通道是否重试、死信队列是否有消息、日志是否报错，都靠日常巡检提前捕获。🔍
>
> 参考：[DISPLAY QSTATUS](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-qstatus-display-queue-status) · [DISPLAY CHSTATUS](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-chstatus-display-channel-status) · [dspmq](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers) · [IBM MQ 9.3 文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x)
>
> 相关阅读：[① 理论概念与核心架构](/ibmmq-concepts) · [② 安装部署](/ibmmq-deployment) · [③ 业务对接](/ibmmq-business) · [④ 运维操作](/ibmmq-operations) · [⑤ 故障排查](/ibmmq-troubleshooting)

---

## 1. ✅ 分级巡检清单

### 1.1 每日巡检（值班必做）

- [ ] 队列管理器状态：所有 QMGR 为 Running（`dspmq`）
- [ ] 监听器状态：`DISPLAY LSSTATUS(*)` 均为 RUNNING，端口正常监听
- [ ] 通道状态：`DISPLAY CHSTATUS(*) ALL` 无长期 RETRYING / STOPPED
- [ ] 队列深度：应用队列、传输队列 `CURDEPTH` 未逼近 `MAXDEPTH`
- [ ] 死信队列：`SYSTEM.DEAD.LETTER.QUEUE` 深度为 0（有消息即投递失败）
- [ ] 磁盘空间：`/var/mqm` 数据、日志分区使用率正常
- [ ] 错误日志：`AMQERR01.LOG` 无新增 ERROR；FDC 无新增
- [ ] 告警状态：监控平台无未处理告警

### 1.2 每周巡检

- [ ] 通道重试统计：是否有通道反复 RETRY，定位网络或对端问题
- [ ] 消息滞留：关键队列 `MSGAGE` / `LGETTIME` 是否有异常增长（需 `MONQ(HIGH)`）
- [ ] 未提交事务：`DISPLAY CONN(*) UOWSTDA` 是否有长时间未提交工作单元
- [ ] 消费者数量：`IPPROCS` 是否与基线一致，有无消费者掉线
- [ ] DLQ 与集群命令队列：`SYSTEM.CLUSTER.COMMAND.QUEUE` 有无堆积
- [ ] 变更核对：本周对象变更是否与台账一致，有无临时改动遗留
- [ ] 授权快照：`dmpmqaut` 导出对比基线，发现权限漂移

### 1.3 每月巡检

- [ ] 容量趋势：队列深度峰值、消息量、日志量增长趋势，预测扩容时点
- [ ] 账号权限：清理废弃账号，核对最小权限，MCAUSER 是否都在用
- [ ] 证书有效期：TLS 证书剩余有效期，临近到期提前更换
- [ ] 备份有效性：验证备份可恢复（不只是备份文件存在）
- [ ] HA 演练：多实例/RDQM 主备切换或 quorum 检查（窗口期执行）
- [ ] 版本与补丁：维护级别是否符合基线，是否有待应用 Fix Pack
- [ ] 文档回填：巡检与故障发现的问题回填到运维/排障文档

---

## 2. 📊 健康基线与告警阈值

把「健康」量化，巡检才有明确判据（阈值按业务基线调整）：

| 指标 | 健康值 | 关注 / 告警阈值 | 检查命令 |
| :--- | :--- | :--- | :--- |
| QMGR 状态 | Running | 非 Running 立即处理 | `dspmq` |
| 监听器 | RUNNING | 非 RUNNING 告警 | `DISPLAY LSSTATUS(*)` |
| 通道状态 | RUNNING / INACTIVE | 长期 RETRYING / STOPPED 告警 | `DISPLAY CHSTATUS(*) ALL` |
| 队列深度 | CURDEPTH < 70% MAXDEPTH | ≥ 80% 关注，= MAXDEPTH 告警 | `DISPLAY QSTATUS(Q1) ALL` |
| 死信队列 | CURDEPTH = 0 | > 0 即需排查 | `DISPLAY QSTATUS(SYSTEM.DEAD.LETTER.QUEUE)` |
| 传输队列 | 深度平稳、无持续增长 | 持续增长告警 | `DISPLAY QSTATUS(XMITQ) CURDEPTH` |
| 磁盘使用率 | < 70% | ≥ 80% 关注，≥ 90% 告警 | `df -h /var/mqm` |
| 错误日志 | 无新增 ERROR | 出现 AMQERR ERROR 告警 | `tail AMQERR01.LOG` |
| FDC | 0 | 出现即分析 | `ls /var/mqm/errors/*.FDC` |
| 消费者数 | 与基线一致 | IPPROCS=0 且队列有消息告警 | `DISPLAY QSTATUS(Q1) ALL` |

> 💡 `MSGAGE` / `LGETTIME` 依赖队列 `MONQ` 采样，默认 `LOW`/`OFF` 时可能为空。需要用「消息滞留时长」做巡检的队列，先 `ALTER QLOCAL(Q1) MONQ(HIGH)`，否则基线里这两项永远是空值。

---

## 3. 🤖 自动化巡检脚本

把重复检查脚本化，降低人工遗漏。以下为示例框架，**队列名/QMGR 名按实际环境替换**：

```bash
#!/bin/bash
# ibmmq-health-check.sh — IBM MQ 一键巡检（示例）
QMGR="QM1"
QDATA="/var/mqm/qmgrs/$QMGR/errors/AMQERR01.LOG"

echo "=== 1. 队列管理器状态 ==="
dspmq -m "$QMGR"

echo "=== 2. 监听器状态 ==="
echo "DISPLAY LSSTATUS(*)" | runmqsc "$QMGR" | grep -E 'LSSTATUS|STATUS'

echo "=== 3. 通道状态（关注 RETRYING/STOPPED）==="
echo "DISPLAY CHSTATUS(*) ALL" | runmqsc "$QMGR" | grep -E 'CHSTATUS|STATUS|STOPPED|RETRYING|INACTIVE|RUNNING'

echo "=== 4. 队列深度 TOP ==="
echo "DISPLAY QSTATUS(*) ALL" | runmqsc "$QMGR" | grep -E 'QSTATUS|CURDEPTH|IPPROCS'

echo "=== 5. 死信队列 ==="
echo "DISPLAY QSTATUS(SYSTEM.DEAD.LETTER.QUEUE) CURDEPTH" | runmqsc "$QMGR"

echo "=== 6. 磁盘空间 ==="
df -h /var/mqm

echo "=== 7. 最近错误日志 ==="
tail -100 "$QDATA" | grep -iE 'amq[0-9]{4}|error'
```

加入 crontab 定时执行并把输出发到巡检群/日志平台：

```text
# 每天 08:30 执行巡检，输出追加到日志
30 8 * * * /opt/mqm/scripts/ibmmq-health-check.sh >> /var/log/ibmmq-inspect.log 2>&1
```

> ⚠️ 脚本只做「只读 DISPLAY」，不要在巡检脚本里放 `CLEAR QLOCAL`、`RESET CHANNEL`、`ALTER` 等变更命令。巡检与处置分离，避免自动化脚本误删消息。
>
> 💡 `runmqsc` 输出较啰嗦，生产可用 `runmqsc -e`（抑制回显）或把 DISPLAY 结果交给日志平台做结构化解析，配合阈值规则自动告警。

### 3.1 HA 环境巡检补充

```bash
# 多实例：确认 Active/Standby 角色
dspmq -x
dspmq -o standby

# RDQM：确认 HA 与 DR 角色
dspmq -o ha          # HA(Replicated)
dspmq -o dr          # DRROLE(Primary/Secondary)

# Native HA：确认 quorum 与同步状态
dspmq -o nativeha    # ROLE / INSTANCE / INSYNC / QUORUM
```

> ⚠️ HA 巡检重点看 **quorum 是否成立、INSYNC 是否齐全**。quorum 丢失时不会自动选主，不要为了「恢复」强行拉起多个实例，按官方流程处理（见 ⑤ 故障排查）。

---

## 4. 📋 巡检报告模板

每次巡检（尤其周/月巡检）按此模板留档，便于趋势对比与追溯：

```text
【巡检时间】YYYY-MM-DD HH:MM     【巡检人】<name>
【巡检范围】QMGR 列表 / 主机列表
【总体结论】健康 / 有隐患需跟进 / 有故障处理中

【关键指标】
- QMGR 状态：全部 Running / 异常：<...>
- 队列深度峰值：<队列名> CURDEPTH=<n>/MAXDEPTH=<n>
- 通道异常：<通道名> 状态 <STATUS>，已持续 <时长>
- 死信队列：CURDEPTH=<n>
- 磁盘使用率：<挂载点> <n>%
- 错误日志/FDC：新增 <n> 条

【发现问题】
1. <现象> → 影响 <范围> → 处理建议 <...>

【跟进事项】
- [ ] 事项1（责任人 / 截止时间）

【变更记录】本周与 MQ 相关的对象/配置变更：<...>
```

---

## 5. ✅ 巡检小结

| 频率 | 核心动作 | 目标 |
| :--- | :--- | :--- |
| 每日 | 看状态、看深度、看通道、看 DLQ、看日志 | 当天发现问题 |
| 每周 | 看趋势、看滞留、看授权、对变更 | 发现慢性隐患 |
| 每月 | 看容量、看证书、验备份、做演练 | 防患于未然，验证可恢复 |

> 💡 巡检的价值不在「填表」，而在「基线 + 趋势」：知道什么算正常，才能识别异常；留存趋势，才能预测扩容与故障。把巡检结果接入监控与日志平台，逐步从人工巡检转向自动告警。

### dev / prod 差异建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 巡检频率 | 工作日抽查即可 | 每日巡检 + 每周/月定检 |
| 自动化 | 可选 | 脚本定时 + 阈值告警 + 报告留档 |
| 阈值 | 宽松，容忍实验性堆积 | 按业务基线设定，逼近即告警 |
| HA 演练 | 可随时做 | 需变更窗口 + 审批 + 回滚预案 |
| 报告 | 简单记录 | 模板化留档，纳入审计 |

---

## 6. 📚 参考来源与整理说明

**官方参考：**

- [DISPLAY QSTATUS（队列状态）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-qstatus-display-queue-status)
- [DISPLAY CHSTATUS（通道状态）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-display-chstatus-display-channel-status)
- [dspmq（队列管理器状态）](https://www.ibm.com/docs/en/ibm-mq/9.3.x?topic=reference-dspmq-display-queue-managers)
- [IBM MQ 9.3 官方文档](https://www.ibm.com/docs/en/ibm-mq/9.3.x)

**整理说明：**

- 队列名、QMGR 名、主机、账号均为文档示例或占位符（`<name>` 为占位符），不含真实环境信息。
- 阈值、字段名、命令与路径以 IBM MQ 9.3 官方文档为准；不同版本/安装路径可能略有差异，标注「以随版本官方手册为准」。阈值需按各自业务基线调整，本文数值仅为通用参考。
- 自动化脚本为只读巡检框架，不含任何变更类命令；落地前请在测试环境验证输出格式与解析规则。

> 系列完结：[① 理论概念](/ibmmq-concepts) · [② 安装部署](/ibmmq-deployment) · [③ 业务对接](/ibmmq-business) · [④ 运维操作](/ibmmq-operations) · [⑤ 故障排查](/ibmmq-troubleshooting) · [⑥ 巡检清单](/ibmmq-inspection)
