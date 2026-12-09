# OpenShift 故障专项：改一行内核参数，worker 池卡在 UPDATING 一整夜（MCO drain 与 PDB 死锁）

> **本文是「OpenShift 典型故障专项」第 3 篇**，是 [② 节点与容器运行时](/openshift-business) 中 MCO 更新链的单场景深化。本文只讲一类 OpenShift 特有、且最容易被当成「升级慢」而白白等一夜的故障：**MachineConfig 一落地，MCO 要 cordon / drain / reboot 每个节点，而一个 `ALLOWED DISRUPTIONS: 0` 的 PDB 把整个池钉死在 `UPDATING=True`**。
>
> 官方依据：Red Hat OpenShift Container Platform 4.x《Machine configuration》与《Updating clusters》中 MCO 的节点排空行为、`maxUnavailable` 语义、配置漂移与 degraded 判定，以及 MCCDrainError runbook 入口。事故形态取自公开排障资料中反复出现的案例（单副本 + `minAvailable` 等于副本数导致 drain 永久阻塞）、IBM Event Streams 升级受阻公开文档（Kafka 反亲和 + PDB 阻塞 node drain）、IBM Fusion HCI 节点高密度导致 `MachineConfigDaemonFailed`、以及 Red Hat Issue Tracker OCPBUGS-49818（变更后 MCP 长期 `UPDATING=True`）。
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [⑥ 编排与自动化](/openshift-tuning) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🎬 故障现场：变更很小，池子却再也不动了

```text
T+0    低峰窗口：提交一个 MachineConfig（改内核参数 / chrony / kubelet maxPods）
        或执行集群升级，MCO 生成新的 rendered-worker-<hash>
T+2min oc get mcp worker：UPDATED=False  UPDATING=True  DEGRADED=False
        第一台 worker 被 cordon，状态 Ready,SchedulingDisabled
T+10min MCD 日志反复出现 drain 失败：Cannot evict pod ... violates PodDisruptionBudget
        UPDATEDMACHINECOUNT 一直不增加
T+1h   升级流程报 "One or more machine config pool is degraded / is not ready"
        其他 Operator 开始连带 DEGRADED
T+9h   值守人员以为「升级就是慢」，等了一整夜，池子仍停在 UPDATING=True
```

最迷惑人的地方：**`DEGRADED=False`**。很多人一看没有 degraded 就判定「在正常滚动」，实际上 MCO 只是卡在第一个节点的 drain 上，后面的节点一个都不会开始。因果链是：

```text
新 rendered MachineConfig 生成
        ↓
MCO 按 maxUnavailable 选节点 → Cordon → Drain
        ↓
某个 Pod 的 PDB 允许中断数 = 0（minAvailable 恰好等于当前副本数）
        ↓
drain 被拒绝 → MCO 无法 Reboot → 该节点配置永远不会应用
        ↓
UPDATEDMACHINECOUNT 不增 → MCP 长期 UPDATING=True → 升级/证书轮转被阻塞
```

> ⚠️ **先留证再动手**：保存 `oc get mcp`、`oc describe mcp worker`、`oc get pdb -A`、`oc get nodes`、MCD 日志与 `oc get events -A`。此时**不要手工改节点上的文件、不要删除 MCD Pod**，RHCOS 是不可变系统，手工改动会被 MCD 判为配置漂移，把「可恢复的卡住」升级成 `DEGRADED=True`。

---

## 2. 🔬 机理：MCO 的五步与三个容易踩空的语义

### 2.1 官方定义的节点更新顺序

```text
Cordon  →  Drain  →  Apply（写入新配置）  →  Reboot  →  Uncordon
```

官方文档要点：

| 语义 | 官方说明 |
| :--- | :--- |
| `spec.maxUnavailable` | 池中同时不可用的节点数，**默认 1**；把它设成 0 不会停止更新（会被还原为 1），要停更新必须用 `spec.paused` |
| Drain 与 PDB | **Drain 会尊重 PodDisruptionBudget**（包括 etcd quorum guard），即使 `maxUnavailable > 1` 也一样 |
| 排空失败 | 有专门入口 `MCCDrainError` runbook；MCO 无法排空就无法重启节点，任何 MachineConfig 变更都推进不了 |
| 配置漂移 | 由 MCO 管理的文件在 MCO 之外被改动时，MCD 把节点标记为 **degraded 且不覆盖该文件**，节点仍在线但不能更新 |
| 不排空的例外 | 单节点 OpenShift（SNO）跳过 drain；**静态 Pod 不会被排空**（避免干扰 etcd 等服务） |
| 节点中断策略 | 可用 node disruption policy 让部分变更不触发 drain / reboot，减少中断 |

### 2.2 为什么一个 PDB 能锁死整个池

`maxUnavailable` 默认 1，意味着 MCO **一次只处理一台节点**。第一台节点的 drain 被 PDB 拒绝后，这台节点既没完成更新也没被 uncordon，MCO 不会再挑第二台，于是整个池停摆。

```text
oc get pdb -A
NAMESPACE   NAME          MIN AVAILABLE   ALLOWED DISRUPTIONS
my-app      my-app-pdb   2              0      ← 副本数恰好 2，一个都不许动
```

常见的三种「ALLOWED DISRUPTIONS = 0」成因：

1. **单副本 Deployment 配了任意 PDB**：`minAvailable: 1` 且只有 1 个副本。
2. **有状态服务 `minAvailable` 等于当前副本数**（IBM Event Streams 案例：worker 少于 3 台时 Kafka Pod 因反亲和集中在同一节点，终止它们会违反 PDB，升级被阻塞）。
3. **自定义 Ingress Router 使用 hostNetwork**：替代 Pod 因端口占用无法调度，PDB 不允许再减少一个端点。

### 2.3 另一类同症状根因：节点自身起不来

同样的 `UPDATING=True`，也可能是节点自身问题而非 PDB：

| 现象 | 更可能的根因 |
| :--- | :--- |
| `ALLOWED DISRUPTIONS: 0`、`MCD` 日志明确报 drain 失败 | PDB 阻塞（本文主线） |
| `MachineConfigDaemonFailed`、节点间歇 NotReady | Pod 密度过高（kubelet 默认 `maxPods=250`）、资源耗尽（IBM Fusion HCI 案例） |
| `RequiredPoolsFailed`、control plane 池卡住 | 机器替换/机型变更导致成员状态不一致（OCPBUGS-49818） |
| `DEGRADED=True` 且 MCD 报文件被外部改动 | 配置漂移（手工改了 RHCOS 上的托管文件） |

---

## 3. 🔎 五步取证：先定位「哪台节点、哪个 Pod、哪个 PDB」

### 第 1 步：看池子状态与条件

```bash
oc get mcp
oc describe mcp worker          # 看 Conditions 的 Type/Status/Reason/Message
oc get nodes
```

### 第 2 步：找出被 cordon 的节点与阻塞 Pod

```bash
# dry-run 不真正驱逐，直接列出谁挡住了 drain（官方排障常用手法）
oc adm drain <节点名> --ignore-daemonsets --delete-emptydir-data --dry-run=client

oc get pdb -A                  # 重点看 ALLOWED DISRUPTIONS = 0 的行
oc get pods -A -o wide | grep <节点名>
```

### 第 3 步：读 MCD 日志

```bash
oc get pods -n openshift-machine-config-operator -o wide
oc logs <machine-config-daemon-pod> -c machine-config-daemon -n openshift-machine-config-operator
oc get co machine-config
```

### 第 4 步：排除配置漂移与节点容量

```bash
oc get node <节点名> -o jsonpath='{.metadata.annotations.machineconfiguration\.openshift\.io/state}{"\n"}{.metadata.annotations.machineconfiguration\.openshift\.io/reason}{"\n"}'
oc get pods -A --field-selector spec.nodeName=<节点名> --no-headers | wc -l
oc describe node <节点名> | grep -A6 Conditions
```

### 第 5 步：留全局证据

```bash
oc get events -A --sort-by=.lastTimestamp | tail -60
oc adm must-gather --dest-dir=./mg-mcp-<日期> -- oc adm inspect clusteroperator/machine-config
```

> 📌 `machineconfiguration.openshift.io/state` 常见值为 `Working` / `Done` / `Degraded`；长时间停在 `Working` 且 reason 指向 drain，与第 2 步的 dry-run 结果互相印证。

---

## 4. 🚑 处置 SOP（先解除阻塞，再让 MCO 自己收敛）

```text
1. 留证（第 3 节五步）→ 通报业务侧：本次机器配置更新/升级暂停推进
2. 定位阻塞 Pod 与其 PDB，判断业务是否允许临时减少副本
3. 按业务评估结果择一处置：
   a) 优先：临时扩容阻塞工作负载 / 调整 PDB 的 minAvailable（按变更单执行）
   b) 次选：按官方 MCCDrainError runbook 指引处理
   c) 应急：临时把阻塞 Deployment 缩到 0 → 等 drain 与 reboot 完成 → 立刻恢复副本数
4. 观察节点走完 SchedulingDisabled → NotReady → Ready，state 变为 Done
5. 检查是否还有第二个阻塞 Pod（dry-run 复查），逐个处理，MCO 会自动推进下一台
6. 确认池子：UPDATED=True / UPDATING=False / DEGRADED=False
7. 若此前暂停过池子，务必 unpause（见下方警告）
8. 复盘：为什么 PDB 与副本数设计会让 ALLOWED DISRUPTIONS 归零
```

### 一个「应急缩容」的完整写法（含恢复，缺一不可）

```bash
# 记录原副本数，避免恢复时忘记
ORIG=$(oc -n <命名空间> get deploy/<工作负载> -o jsonpath='{.spec.replicas}')
echo "$ORIG"

# 应急缩容（生产需变更单批准，社区排障资料中的 workaround）
oc -n <命名空间> scale deploy/<工作负载> --replicas=0

# 等 MCO 自动完成 drain / reboot；必要时人工触发一次 drain 并观察
oc adm drain <节点名> --ignore-daemonsets --delete-emptydir-data --timeout=30m

# 节点恢复后立即恢复副本数，并确认 Pod 重新分布
oc adm uncordon <节点名>
oc -n <命名空间> scale deploy/<工作负载> --replicas="$ORIG"
oc -n <命名空间> get pods -o wide
```

> ⚠️ **缩到 0 是「最后手段」，不是标准动作**：它会造成业务中断，且若节点由 Operator 托管，Operator 可能重新拉起副本。**生产优先通过扩容或调整 PDB 让 `ALLOWED DISRUPTIONS > 0`**，并在变更单里写清回滚方式。

### ⚠️ 不要做的事

- **不要手工修改 RHCOS 上的托管文件**：MCD 会判配置漂移，节点变 `Degraded`，且官方明确不覆盖被改动的文件。
- **不要删除/重启 MCD 或 Operator 的 Pod 来「重置」**：MCO 会重新 reconcile 到同一个阻塞点，白等一轮。
- **不要把 `maxUnavailable` 设成 0 想停更新**：官方明确 0 会被还原为 1，停更新要用 `spec.paused`。
- **不要 `paused=true` 之后忘记恢复**：官方明确未 unpause 的池会阻止集群升级到后续次版本并抑制证书轮转等维护任务；**master 池不允许暂停**。
- **不要无条件 `--force --delete-emptydir-data`**：会删除 emptyDir 数据，生产须先确认无状态数据依赖。
- **不要只看 `DEGRADED=False` 就判定正常**：`UPDATING=True` 长期不变本身就是故障信号。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `oc get mcp` | 所有池 `UPDATED=True / UPDATING=False / DEGRADED=False` |
| `oc get nodes` | 无残留 `SchedulingDisabled`，全部 `Ready` |
| 节点 `state` 注解 | `Done` |
| 工作负载副本 | 已恢复到记录的原值，Pod 分布合理 |
| `oc get co` | 无连带 `DEGRADED=True` 的 Operator |
| 升级流程 | `oc adm upgrade` 不再报 MCP degraded |

---

## 5. 🛡️ 预防：把 drain 影响评估写进 MachineConfig 变更单

```text
变更前（强制）
□ oc get pdb -A，列出所有 ALLOWED DISRUPTIONS = 0 的 PDB 及其工作负载
□ 确认工作负载副本数、反亲和规则、是否 hostNetwork / 端口占用
□ 确认所有池当前 UPDATED=True / UPDATING=False（无历史遗留卡住）
□ 评估 maxUnavailable 与业务容量；大池不要一味调大并发
□ 能用 node disruption policy 避免 drain/reboot 的变更，按官方指引配置
□ 准备回滚：MachineConfig 的回退方式、PDB/副本数恢复脚本

变更中
□ 一次只观察一台节点：cordon → drain → reboot → Ready → state=Done
□ 卡住超过预期时间立即按第 3 节定位，不靠「再等等」

变更后
□ 复查 oc get mcp / oc get co / 关键业务 Route
□ 确认没有池子遗留 paused=true
```

### 建议补进 [⑦ 可观测性与告警](/openshift-inspection) 的规则

| 告警 / 指标 | 建议阈值 | 说明 |
| :--- | :--- | :--- |
| MCP `UPDATING=True` 持续时长 | 超过窗口即告警 | 本文故障最早的可见信号 |
| `MCCDrainError` | 立即告警 | 官方 runbook 对应告警 |
| `MachineConfigPoolDegraded` / `DEGRADED=True` | 立即告警 | 含配置漂移 |
| `MachineConfigDaemonFailed` | 立即告警 | 节点侧 MCD 异常（含 Pod 密度过高） |
| `ALLOWED DISRUPTIONS = 0` 的 PDB | 变更前置巡检项 | 不是告警，是变更门禁 |
| 池 `paused=true` 超过 N 小时 | 提醒告警 | 防「忘记 unpause」 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 演练 | **主动复现**：造一个单副本 + `minAvailable: 1` 的 PDB，提交 MachineConfig 观察卡住与恢复 | 只做防御，不做实验 |
| 应急缩容 | 可直接 scale 0 验证 SOP | 需变更单、业务窗口、双人复核，优先扩容/调 PDB |
| `paused` | 可试暂停/恢复流程 | 严格登记，升级后必须核对所有池已恢复 |
| `maxUnavailable` | 可调大观察并发行为 | 保持默认 1，除非容量评估通过 |
| 节点调试 | 可 `oc debug node` + `chroot /host` 只读排障 | 需审批留痕，禁止改 RHCOS（[⑤](/openshift-troubleshooting)） |

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   触发：□MachineConfig □集群升级 □其他
变更内容 / rendered 配置名：__________________________________________
池状态：NAME=______  UPDATED=___  UPDATING=___  DEGRADED=___  UPDATEDMACHINECOUNT=___
被 cordon 节点：________________   已卡住时长：______ 分钟
取证：□oc get mcp □describe mcp □pdb -A □drain dry-run □MCD 日志 □co machine-config □events
阻塞 Pod：________________   PDB：________________   ALLOWED DISRUPTIONS：___
根因分类：□PDB 归零 □副本数=minAvailable □hostNetwork 端口 □Pod 密度过高 □配置漂移 □其他
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否使用应急缩容：□是（原副本数 ____，恢复时间 ____） □否
是否暂停过池子：□是（已 unpause：□是 □否） □否   批准人：______
恢复验证：□mcp 全更新 □节点全 Ready 且无 cordon □state=Done □副本数恢复 □co 全健康
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **只看 `DEGRADED=False` 就认为滚动正常**：`UPDATING=True` 长期不变才是本文主线。
2. **把 `maxUnavailable` 设 0 当作暂停**：官方明确会还原为 1，要用 `paused`。
3. **暂停池子后忘记 unpause**：阻止后续升级与证书轮转；master 池根本不允许暂停。
4. **单副本服务配 PDB**：`ALLOWED DISRUPTIONS` 永远 0，任何 MachineConfig 都推不动。
5. **手工改 RHCOS 托管文件**：配置漂移 → 节点 degraded 且不被覆盖。
6. **删 MCD Pod 想「重置」**：reconcile 回同一个阻塞点。
7. **处理完第一个阻塞 Pod 就收工**：常有多个阻塞源，必须 dry-run 复查。
8. **应急 scale 0 后忘记恢复副本**：故障从「升级卡住」变成「业务不可用」。
9. **把节点间歇 NotReady 一律当 PDB 问题**：可能是 `maxPods=250` 触发的 Pod 密度过高。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 节点更新五步：Cordon / Drain / Apply / Reboot / Uncordon；`maxUnavailable` 默认 1 | 4.x《Machine configuration》《Updating clusters》 |
| `maxUnavailable` 不能设 0 来停止更新（会还原为 1），应使用 `spec.paused` | MachineConfigPool API 说明 |
| Drain 会尊重 PodDisruptionBudget（含 etcd quorum guard） | MachineConfigPool API / 节点排空章节 |
| 排空失败导致无法重启与推进变更；见 `MCCDrainError` runbook | 4.x《Machine configuration》节点排空行为 |
| 由 MCO 管理的文件在外部被改动 → MCD 标记节点 degraded 且不覆盖文件 | 4.x《Machine configuration》配置漂移章节 |
| SNO 跳过 drain；静态 Pod 不被排空；可用 node disruption policy 减少重启 | 4.x《Machine configuration》节点排空行为 |
| 未 unpause 的池会阻止升级到后续次版本并抑制证书轮转 | 4.x《Updating clusters》（[⑤](/openshift-troubleshooting) 亦载） |

> 📌 **版本差异**：`maxPods` 默认值、节点中断策略的可用字段、`MCCDrainError` runbook 的具体检查项随 4.x / 5.x 版本演进；IBM Event Streams / Fusion HCI 文档描述的是各自产品场景，`oc scale --replicas=0` 属于公开排障 workaround 而非 Red Hat 官方标准处置。**生产请以对应 z-stream 官方手册与 Red Hat 支持工单为准**。
