# OpenShift 故障专项：三台 master 被批量替换，etcd 仲裁丢失（集群离线与状态恢复）

> **本文是「OpenShift 典型故障专项」第 1 篇**，是 [① 总体架构与部署](/openshift-cluster) 中控制面高可靠部分的单场景深化。本文只讲一类最容易被自动化变更放大、且处置顺序完全不能错的故障：**control plane 节点被「先删后加」，etcd 成员数掉到法定人数以下，整个集群失去写入能力**。
>
> 官方依据：Red Hat OpenShift Container Platform 4.x《Backup and restore》之 *Disaster recovery* / *Restoring to a previous cluster state* / *Replacing an unhealthy etcd member* / *Recovering from expired control plane certificates*，以及《Machine configuration》中 MCO 的排空行为。事故形态取自 Red Hat Issue Tracker 公开缺陷 OCPBUGS-66081（合规控制器约 1 小时内删除三台 control plane 机器，旧节点先被排空删除、替换节点尚未加入 etcd，`etcdNoLeader` 与 `etcdInsufficientMembers` 告警）与公开的恢复演练文档。**命令、脚本名与文件名格式一律以官方手册为准**。
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🎬 故障现场：不是「etcd 挂了」，是「集群不能写了」

```text
T+0     合规/自动化控制器判定三台 master「机器过旧」，开始按策略轮换
T+0     master-0 被 drain 并删除，替换机器开始创建，但尚未加入 etcd 集群
T+15min master-1 同样被 drain 并删除 —— 此时健康 etcd 成员只剩 1 个
        etcdNoLeader / etcdInsufficientMembers 告警间歇触发
T+20min oc get nodes 变慢、超时或直接无响应；控制台 control plane 状态 unknown
        应用 Pod 可能仍在 Running，但扩容、发布、改配置、创建 Route 全部失败
T+30min master-2 也被删除 —— 集群彻底离线
```

最迷惑人的地方：**业务 Pod 还在跑，监控大盘却显示「集群不可用」**。于是有人去查应用、查 Router、查节点负载，方向全错。真正的因果链是：

```text
control plane 机器「先删后加」（旧成员先退出）
        ↓
etcd 成员数 < quorum（3 节点集群需要 2 个健康成员）
        ↓
Raft 无法提交任何写请求 → kube-apiserver 写入全部失败
        ↓
CVO / Operator / kubelet 全部停在 reconcile 之外
        ↓
集群看起来「还活着」，实际上已经失去控制面
```

> ⚠️ **先留证再动手**：仲裁丢失后 `oc` 命令多半已经不可用，取证窗口只在故障早期。先保存 `oc get co etcd`、`oc get etcd`、`oc get pods -n openshift-etcd`、`oc get mcp` 的输出与告警截图，再考虑 SSH 到 control plane 主机。**不要先重启三台 master**，重启不会变出第二个健康成员，反而会抹掉现场。

---

## 2. 🔬 机理：三条官方路径，选错就是二次事故

### 2.1 为什么 3 个成员掉到 1 个就「写不了」

3 成员 etcd 的法定人数为 2。成员被删除或失联后，只要健康成员少于 2，Raft 就无法提交日志，etcd 只能提供只读（甚至连读都可能因 leader 丢失而失败）。这不是磁盘、CPU 或网络带宽问题，加资源没有任何作用。

OCPBUGS-66081 的根因正是**替换顺序**：旧机器在新机器「已作为节点加入集群、并作为 etcd 成员加入」之前就被排空删除，短暂出现只有 1~2 个健康成员的窗口。该缺陷描述里给出的期望行为是：新机器先完全加入，理想情况下短暂出现 4 个 etcd 成员，任何时刻都不应少于 2 个健康成员。

### 2.2 官方把「etcd 出事」分成三条互斥路径

| 判据 | 官方路径 | 关键前提 |
| :--- | :--- | :--- |
| **大部分 control plane 主机仍可用，etcd 仍有仲裁** | 替换不健康的单个 etcd 成员 | 集群 API 可用；先做一次 etcd 备份 |
| **丢失大多数 control plane 主机 → 仲裁丢失、集群离线** | 恢复到以前的集群状态（灾难恢复） | **至少一台健康 control plane 主机** + 同 z-stream 的 etcd 备份 |
| **control plane 证书已失效**（如安装后 24 小时内关机导致未轮转） | 从过期的 control plane 证书恢复 | 见 [专项 2：证书过期与 CSR 积压](/openshift-fault-expired-certs) |

官方明确写着：如果还能通过 Kubernetes API server 取到数据，说明 etcd 可用，**不应该用 etcd 备份去恢复**。而「恢复到以前的集群状态」是破坏性、不稳定的操作，只应作为**最后手段**。

### 2.3 为什么「恢复快照」这么危险

官方 4.x 灾难恢复文档列出的风险，比大多数人想象得严重：

```text
恢复 = 把集群「整体拉回」到备份那一刻的并行历史
        ↓
kubelet / controller-manager / scheduler / Operator 的本地状态与 etcd 内容冲突
        ↓
Operator churn（反复 reconcile、卡住）
        ↓
极端情况下：丢失 PV 跟踪、删除已不存在的关键工作负载、重新镜像机器、
            重写带有过期证书的 CA 捆绑包
```

另外两条硬约束：

1. **同 z-stream**：例如 4.19.2 的集群必须使用 4.19.2 上做的备份，跨 z-stream 不能用。升级前后都要备份，就是这个原因。
2. **至少一台健康 control plane 主机**：恢复操作从这台「恢复主机」发起，之后逐个删除并重建其余 control plane 机器。

---

## 3. 🔎 取证：在 API 还活着时把状态抓全

```bash
# ① etcd Operator 健康与成员可用数（官方给出的入口）
oc get co etcd
oc get etcd -o jsonpath='{range .items[0].status.conditions[?(@.type=="EtcdMembersAvailable")]}{.message}{"\n"}{end}'

# ② etcd 静态 Pod 与节点
oc get pods -n openshift-etcd -o wide
oc get nodes

# ③ 是否伴随 MCP 卡住（control plane 变更常同时触发）
oc get mcp
oc get events -A --sort-by=.lastTimestamp | tail -60

# ④ 定点抓取诊断数据（缩小范围，避免大集群 must-gather 超限）
oc adm must-gather --dest-dir=./mg-etcd-<日期> -- oc adm inspect clusteroperator/etcd
```

判读要点：

| 信号 | 含义 |
| :--- | :--- |
| `EtcdMembersAvailable` 报 `2 of 3 members are available` | 只剩 2 个，仲裁**尚在**，走「替换不健康成员」 |
| `etcdNoLeader` / `etcdInsufficientMembers` 告警 | 已无 leader 或成员不足，写入失败 |
| `oc get nodes` 超时、`oc get co` 大面积 unknown | 控制面已不可用，取证窗口基本关闭 |
| `DEGRADED=True` 的 `etcd` / `kube-apiserver` | 看 `oc describe co <name>` 的 Conditions |

> 📌 仲裁彻底丢失后，`oc` 依赖的 kube-apiserver 本身不可用，上面多数命令会失败。此时只能从 control plane 主机侧检查 etcd 成员列表与健康状态；`etcdctl` 的证书路径、`ETCDCTL_API` 与 endpoint 因版本而异，**以对应版本官方手册为准**，本文不固化未核实的路径。

---

## 4. 🚑 处置 SOP（顺序错了会越救越乱）

```text
1. 判定路径：仲裁还在？证书是否失效？（第 2.2 节三选一）
2. 若仲裁仍在 → 先做一次 etcd 备份，再按官方流程「替换不健康的单个 etcd 成员」
                  严禁执行集群状态恢复
3. 若仲裁已丢失 → 先确认三件事：
     ① 至少一台健康 control plane 主机
     ② 同一 z-stream 的备份，且两个文件齐全
     ③ 对所有 control plane 主机有 SSH 访问
4. 在「恢复主机」上按官方灾难恢复流程执行恢复（恢复启动后 API 会不可访问）
5. 逐个删除并重建其余非恢复 control plane 机器，让 etcd Operator 重新扩成员
6. 批准待处理的证书签名请求（见专项 2）
7. 验证：所有 ClusterOperator AVAILABLE=True / PROGRESSING=False / DEGRADED=False
        所有 MCP UPDATED=True、节点 Ready、etcd 成员数恢复
8. 复盘：为什么允许「先删后加」，为什么没有近期可用的备份
```

### 备份产物长什么样（官方 4.x）

```bash
# 只在一台运行 etcd 的 control plane 主机上做一次，不要每台各备份一份
oc debug node/<master-0>
chroot /host
/usr/local/bin/cluster-backup.sh /home/core/assets/backup
```

```text
/home/core/assets/backup/
├── snapshot_<日期>.db                 # etcd 快照
└── static_kuberesources_<日期>.tar.gz # 静态 Pod 资源；启用 etcd 加密时还含加密密钥
```

官方注意事项：

- `cluster-backup.sh` 是 `etcdctl snapshot save` 的包装脚本，由 etcd Cluster Operator 维护。
- 备份目录里的两个文件名必须保持 `snapshot_<日期>.db` 与 `static_kuberesources_<日期>.tar.gz` 格式，且**来自同一次备份**。
- 启用 etcd 加密时，官方建议把含密钥的静态资源包与快照**分开存放**，但恢复时两者缺一不可。
- 集群配置了全局代理时，需先导出 `NO_PROXY` / `HTTP_PROXY` / `HTTPS_PROXY`（可用 `oc get proxy cluster -o yaml` 确认）。
- 备份要**复制到集群之外的安全位置**，只留在 master 本地等于没有备份。

### ⚠️ 不要做的事

- **不要在运行中、API 可用的集群上「顺手」恢复快照**：官方定性为破坏性操作，会制造并行历史与 Operator churn。
- **不要用不同 z-stream 的备份恢复**：这是官方明文禁止的前提错误。
- **不要先删光旧 control plane 再加新的**：本案例根因；替换必须验证新成员已 `started` 后再动下一台。
- **不要只保存 `snapshot_*.db`**：加密集群少了静态资源包里的密钥，快照不可恢复。
- **不要把 etcd 备份当成「日常回滚手段」**：它恢复的是整个集群状态，不是某个误删的 Namespace。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `oc get co` | 无 `DEGRADED=True`，无长期 `PROGRESSING=True` |
| `oc get etcd` 的 `EtcdMembersAvailable` | `3 of 3 members are available`（或与设计成员数一致） |
| `oc get pods -n openshift-etcd` | 全部 Running，成员数与设计一致 |
| `oc get mcp` | `UPDATED=True / UPDATING=False / DEGRADED=False` |
| `oc get nodes` | 所有 control plane / worker 为 `Ready` |
| `oc get csr` | 无异常 Pending（见专项 2） |
| 业务侧 | 发布、扩容、创建 Route 恢复；关键 Route 返回 200 |

---

## 5. 🛡️ 预防：把「先加后删」和「备份有效性」写进变更单

### control plane 机器替换（强制）

```text
□ 替换前：确认 etcd 成员全部健康、已做一次同 z-stream 备份
□ 一次只处理一台：新机器完全就绪 → 验证已作为节点加入 → 验证已作为 etcd 成员 started
□ 验证成员数：新成员加入后应有 4 个，随后旧成员退出回到 3 个
□ 全程监控 etcdNoLeader / etcdInsufficientMembers，任何告警立即停止后续删除
□ 禁止合规/自动化控制器对 control plane 机器做批量到期删除（或为其加保护窗口）
```

### 备份 SOP

```text
□ 升级前、升级后各做一次（升级后备份才与新 z-stream 匹配）
□ 只在一台 master 上执行一次 cluster-backup.sh
□ 两个文件齐全 + 记录集群版本 z-stream + 异地存储 + 定期做恢复演练
□ 巡检项：备份时间、备份版本、可恢复性验证结果
```

### 建议补进 [⑦ 可观测性与告警](/openshift-inspection) 的规则

| 告警 / 指标 | 建议 | 说明 |
| :--- | :--- | :--- |
| `etcdNoLeader` | 立即告警（P1） | 已无 leader，写入即将/已经失败 |
| `etcdInsufficientMembers` | 立即告警（P1） | 成员数不足，仲裁临界 |
| `etcdMembersDown` / `EtcdMembersAvailable` 非满员 | 立即告警 | 比仲裁丢失更早的窗口 |
| `oc get co etcd` 的 `DEGRADED=True` | 关联告警 | Operator 已判定异常 |
| control plane 机器删除事件 | 变更审计告警 | 防止批量「先删后加」 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 演练 | **主动做恢复演练**：在隔离集群模拟丢 2 台 master、验证备份可恢复与耗时 | 只做防御；恢复演练在预发或专用 DR 环境进行 |
| 备份 | 可每次变更后备份 | 固定周期 + 升级前后 + 异地多份，定期验证可恢复性 |
| 机器替换 | 可试 4 成员窗口的完整流程 | 一次一台，变更单 + 双人复核 + 回滚预案 |
| 恢复快照 | 可完整走一遍官方流程并计时 | 视为最后手段，需 Red Hat 支持工单与审批留痕 |
| 告警 | 可放宽阈值避免噪音 | `etcdNoLeader` / `etcdInsufficientMembers` 一律 P1 |

> 📌 恢复演练的**耗时**必须实测：官方流程包含停止静态 Pod、恢复快照、重建其余 control plane 机器、等待 Operator 收敛，业务侧停机时长不能靠猜。

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
集群版本（含 z-stream）：________________   备份版本：________________（是否一致：□是 □否）
现象：□API 超时 □控制台 unknown □无法发布 □etcdNoLeader □etcdInsufficientMembers
健康 control plane 主机数：______   etcd 健康成员数：______   设计成员数：______
取证：□co etcd □etcd conditions □openshift-etcd pods □mcp □events □告警截图 □must-gather
路径判定：□仲裁仍在→替换不健康成员 □仲裁丢失→恢复集群状态 □证书失效→过期证书恢复
备份核查：snapshot_*.db □  static_kuberesources_*.tar.gz □  异地副本 □  同 z-stream □
恢复主机：________________   SSH 可达：□是 □否
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
高危动作批准人：______   是否联系 Red Hat 支持：□是，工单号 ______  □否
恢复验证：□co 全健康 □etcd 成员满员 □mcp 全更新 □节点 Ready □CSR 无异常 □业务可用
根因分类：□先删后加 □合规控制器批量删除 □备份缺失/版本不符 □硬件/网络故障 □其他
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **把「etcd 仲裁丢失」当「etcd 服务挂了」去重启**：重启变不出第二个成员。
2. **API 还能用就急着恢复快照**：官方明确此时应走「替换不健康成员」，恢复是破坏性的。
3. **用升级前的备份恢复升级后的集群**：跨 z-stream 不被支持。
4. **每台 master 各备份一份、混用文件**：官方要求只在一台主机执行一次，且两个文件必须来自同一次备份。
5. **只留 `snapshot_*.db`**：etcd 加密集群少了静态资源包里的密钥，恢复不了。
6. **备份留在 master 本地**：机器一起没了，备份等于不存在。
7. **机器替换「先删后加」**：正是 OCPBUGS-66081 的成因，必须新成员 `started` 后再动下一台。
8. **恢复完就宣布结束**：还要批准 CSR、等 Operator 收敛、验证 MCP 与业务写入。
9. **把证书过期误判为仲裁丢失而重装集群**：见 [专项 2](/openshift-fault-expired-certs)，证书失效有专门恢复路径。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 仲裁丢失时集群离线；恢复要求至少一个健康 control plane 主机；若 API 可取数据则不应恢复 | 4.x《Backup and restore》*Disaster recovery* |
| 恢复必须使用**同一 z-stream** 的 etcd 备份（如 4.19.2 只能用 4.19.2 的备份） | *Restoring to a previous cluster state* |
| 恢复的破坏性：并行历史、Operator churn、极端情况丢失 PV 跟踪 / 重写 CA bundle | 同上 |
| 备份脚本 `/usr/local/bin/cluster-backup.sh`，仅在一台 master 执行一次；产物 `snapshot_<日期>.db` 与 `static_kuberesources_<日期>.tar.gz` 必须来自同一次备份 | *Backing up etcd data* |
| 另有仲裁时的正确路径是「替换不健康 etcd 成员」，证书失效时另有专门恢复流程 | 4.x《Backup and restore》对应章节 |
| MCO 的 Cordon / Drain / Apply / Reboot / Uncordon 顺序，`maxUnavailable` 默认 1 | 《Machine configuration》《Updating clusters》 |

> 📌 **版本差异**：早期 4.3 使用 `etcd-snapshot-backup.sh`，4.4 起为 `cluster-backup.sh`；恢复脚本、etcd 证书路径、`etcdctl` 参数在不同 4.x / 5.x 版本会变化。**本文只固化官方反复出现的术语与判据，具体命令与路径务必按自己集群的 z-stream 查对应手册**。OCPBUGS-66081 是公开缺陷记录，用于说明事故形态，不代表所有版本都存在该行为；生产处置以 Red Hat 支持与对应版本官方文档为准。
