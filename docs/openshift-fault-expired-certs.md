# OpenShift 故障专项：假期停机回来，集群「证书过期」登录不上（控制面证书与 CSR 积压）

> **本文是「OpenShift 典型故障专项」第 2 篇**，是 [① 总体架构与部署](/openshift-cluster) 中身份与入口部分的单场景深化。本文只讲一类时间触发、误判率极高的故障：**集群优雅关机一段时间后再上电，`oc login` 报证书过期、节点 NotReady、控制台打不开，而真正的解法往往只是批准一批 CSR**。
>
> 官方依据：Red Hat OpenShift Container Platform 4.x《Backup and restore》之 *Recovering from expired control plane certificates* 与集群优雅关机/重启流程（4.4.8 起控制面证书可自动恢复，但**必须手动批准待处理的 node-bootstrapper CSR**；用户置备安装 UPI 还需批准 kubelet serving CSR）。事故形态取自 IBM Support 公开案例 *Unable to login to OpenShift after graceful shutdown*（假期停机后证书过期，重启后无法登录）与 Red Hat 客户门户关于停机重启后检查 CSR 的文档。
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [⑦ 可观测性与告警](/openshift-inspection) · [专项 1：etcd 仲裁丢失](/openshift-fault-etcd-quorum)

---

## 1. 🎬 故障现场：集群关机时是好的，开机就「不认识」了

```text
T-7d    节假日前按流程优雅关闭集群（graceful shutdown），所有节点断电/停机
T+0     假期结束按流程上电，control plane 主机依次启动
T+5min  浏览器访问控制台 → 证书告警 / x509: certificate has expired or is not yet valid
        oc login / oc get nodes → TLS 握手失败或报证书过期
T+10min 部分节点 NotReady，ClusterOperator 大面积 DEGRADED / PROGRESSING
        业务 Pod 未恢复，客户报障「集群挂了」
T+15min 有人提议「重装集群」「恢复 etcd 快照」—— 方向全错
```

最迷惑人的地方：**故障发生在「什么都没改」的开机之后**。很多人第一反应是 etcd 坏了、存储坏了、网络坏了，于是去查磁盘和网卡。真正的因果链是：

```text
集群在首次证书轮转窗口（安装后 24 小时内）之前被长时间关闭
        ↓
控制面 / kubelet 证书没有得到轮转，停机期间自然过期
        ↓
kubelet 重新向 API 发起 bootstrap，产生一批 Pending CSR
        ↓
CSR 未被批准 → kubelet 拿不到有效客户端证书 → 节点无法 Ready
        ↓
Operator 无法收敛 → 控制台 / CLI 不可用 → 看起来像「整个集群挂了」
```

> ⚠️ **先留证再动手**：保存 `oc get csr` 全量输出、浏览器证书错误截图、`oc get co` / `oc get nodes` 快照与停机时间线。**不要重装集群**，官方明确 4.4.8 起集群可自动恢复过期的控制面证书，重装只会把可恢复的证书问题变成真正的数据丢失。

---

## 2. 🔬 机理：自动恢复的是「控制面」，手动要做的是「kubelet CSR」

### 2.1 三条官方硬规则

1. **自 4.4.8 起，集群可以自动从过期的控制面证书中恢复**，不再需要旧版本那些手工轮换步骤。唯一的例外是：**必须手动批准待处理的 node-bootstrapper CSR，才能恢复 kubelet 证书**。
2. **用户置备安装（UPI）还多一类 CSR**：`SIGNERNAME` 为 `kubernetes.io/kubelet-serving` 的 kubelet serving CSR，同样需要逐条确认后批准。
3. 集群优雅关机/重启的官方文档里，验证步骤明确包含：**若 worker 节点未就绪，检查是否有待批准的 CSR**（`oc get csr` → `oc describe csr` → `oc adm certificate approve`），随后再确认所有 ClusterOperator 不处于 DEGRADED。

### 2.2 两类 CSR 别搞混

| CSR 类型 | `SIGNERNAME` | 典型 `REQUESTOR` | 是否必须批准 |
| :--- | :--- | :--- | :--- |
| **node-bootstrapper**（恢复 kubelet 客户端证书） | `kubernetes.io/kube-apiserver-client-kubelet` | `system:serviceaccount:openshift-machine-config-operator:node-bootstrapper` | ✅ 所有安装方式都需要 |
| **kubelet serving**（kubelet 服务端证书） | `kubernetes.io/kubelet-serving` | `system:node:<节点名>` | ✅ 用户置备安装（UPI）需要 |

```text
oc get csr 输出示例（官方 4.10 文档）
NAME        AGE    SIGNERNAME                                    REQUESTOR                          CONDITION
csr-2s94x   8m3s  kubernetes.io/kubelet-serving                 system:node:                        Pending
csr-4hl85   13m   kubernetes.io/kube-apiserver-client-kubelet   ...:node-bootstrapper              Pending
```

### 2.3 为什么「API 都连不上」还能 `oc get csr`

证书过期时，常规 kubeconfig 可能因客户端证书失效而不可用。IBM 公开案例给出的做法是：从 control plane 主机本机、使用主机上的**本地 kubeconfig** 连接集群，再执行批准动作：

```bash
# 以 root 登录一台 control plane 主机后（IBM 案例中的路径，随版本可能变化）
export KUBECONFIG=/etc/kubernetes/static-pod-resources/kube-apiserver-certs/secrets/node-kubeconfigs/lb-int.kubeconfig
oc get csr
```

> 📌 该路径是公开支持文档中的写法，**不同 4.x / 5.x 版本的本地 kubeconfig 路径可能不同**，以对应版本官方手册与实际主机文件为准。若本机 kubeconfig 也不可用，需按官方「从过期的控制面证书恢复」流程处理，不要自行猜测路径。

### 2.4 与另外两类故障划清边界

| 现象 | 更可能的根因 | 处置路径 |
| :--- | :--- | :--- |
| `oc` 报 x509 证书过期、浏览器证书告警、停机时间较长 | 证书过期 + CSR 积压 | 本文（批准 CSR） |
| `oc` 超时/无响应、`etcdNoLeader`、`etcdInsufficientMembers` | etcd 仲裁丢失 | [专项 1](/openshift-fault-etcd-quorum) |
| 单台节点 NotReady，其他节点与 CSR 均正常 | 节点自身问题（磁盘、kubelet、MCD 配置漂移） | [② 节点与容器运行时](/openshift-business) / [专项 3](/openshift-fault-mcp-drain) |

---

## 3. 🔎 四步取证：确认是「证书」而不是「集群坏了」

### 第 1 步：确认证书错误形态

```bash
# 常规登录失败时，记录完整报错（含 x509 / expired 关键字）与浏览器证书详情
oc login <API 地址>            # 记录报错，不要反复重试
oc get nodes                    # 若完全超时，转去排查 etcd/网络（专项 1）
```

### 第 2 步：列出所有 CSR 并按类型分组

```bash
oc get csr
oc get csr -o jsonpath='{range .items[?(@.status.conditions==null)]}{.metadata.name}{"\t"}{.spec.signerName}{"\t"}{.spec.requestor}{"\n"}{end}'
```

> 📌 `conditions` 为空即 `Pending`。逐条看 `SIGNERNAME` 与 `REQUESTOR`，不要只看数量。

### 第 3 步：逐条核验（关键，不能省）

```bash
oc describe csr <CSR 名称>
# 核对：signerName、requestor、请求所属节点、创建时间是否与本次上电吻合
```

### 第 4 步：记录集群状态基线

```bash
oc get co | grep -vE 'True\s+False\s+False'    # 非健康 Operator
oc get nodes
oc get mcp
oc get events -A --sort-by=.lastTimestamp | tail -40
```

---

## 4. 🚑 处置 SOP（顺序错了会引入安全风险）

```text
1. 留证：CSR 全量输出 + 证书错误截图 + co/nodes/mcp 快照 + 停机时间线
2. 确认是证书过期路径（第 2.4 节排除 etcd 仲裁丢失与单节点故障）
3. 若常规 kubeconfig 失效 → 从 control plane 主机本机用本地 kubeconfig 连接
4. 逐条 oc describe csr，核验 requestor 与节点归属
5. 批准所有核验通过的 node-bootstrapper CSR（UPI 再批准 kubelet serving CSR）
6. 等待并重复：证书轮转期间会陆续产生新的 Pending CSR，直到列表清空
7. 等 Operator 收敛：oc get co 无 DEGRADED、oc get nodes 全 Ready、mcp 全 UPDATED
8. 业务验证：控制台可登录、关键 Route 200、发布/扩容可用
9. 复盘：停机时长是否超出证书窗口、优雅关机/重启 SOP 是否执行到位
```

### 两个关键动作的正确写法

```bash
# ① 逐条批准（推荐：先 describe 核验，再批准指定 CSR）
oc describe csr <CSR 名称>
oc adm certificate approve <CSR 名称>

# ② UPI 环境：筛选 kubelet serving 类型的 Pending CSR 后逐条批准
oc get csr -o jsonpath='{range .items[?(@.status.conditions==null)]}{.metadata.name}{"\t"}{.spec.signerName}{"\n"}{end}' | grep kubelet-serving
oc adm certificate approve <kubelet-serving CSR 名称>
```

> ⚠️ **关于「一键全批」**：IBM 公开案例里用了 `oc get csr -o name | xargs oc adm certificate approve` 并提示需重复执行直到无 Pending。这是**应急提速写法，不是生产最佳实践**——它会把当时所有 Pending CSR（包括与本次故障无关、来源未核验的请求）一并批准。生产环境请按官方流程**逐条 `oc describe csr` 核验后再批准**，并把批准清单写入变更记录。

### ⚠️ 不要做的事

- **不要重装集群 / 不要恢复 etcd 快照**：这是证书问题，不是数据问题；恢复快照的破坏性远大于批准 CSR。
- **不要跳过 `oc describe csr` 直接全量批准**：批准的是身份凭据，必须确认 `REQUESTOR` 与节点来源。
- **不要在 etcd 未健康时反复重启节点**：先按 [专项 1](/openshift-fault-etcd-quorum) 排除仲裁丢失。
- **不要看到一批 CSR 批准完就收工**：轮转期间会持续产生新 Pending，需复查到列表清空。
- **不要 `oc adm certificate deny` 误拒正常 CSR**：拒绝后需要节点重新发起 bootstrap，拖长恢复时间。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `oc get csr` | 无异常 Pending（或仅剩可解释的新轮转请求） |
| `oc get nodes` | 全部 `Ready` |
| `oc get co` | 无 `DEGRADED=True`，`PROGRESSING` 回落 `False` |
| `oc get mcp` | `UPDATED=True / UPDATING=False / DEGRADED=False` |
| 控制台 / `oc login` | 无证书告警，可正常登录 |
| 业务侧 | 关键 Route 返回 200，发布与扩容恢复 |

---

## 5. 🛡️ 预防：把「停机时长」当成证书变量来管理

```text
□ 执行官方的集群优雅关机（graceful shutdown）与上电流程，不擅自跳过步骤
□ 停机窗口评估：若接近/超过证书轮转窗口，安排上电后专人检查 CSR
□ 集群上电 SOP 固定包含：oc get csr → describe → approve → 复查 → oc get co → oc get nodes
□ 升级前后各做一次 etcd 备份（证书恢复与 DR 流程常相邻）
□ 定期巡检证书有效期与 CSR 积压，不把「证书还有多久过期」当小事
```

### 建议补进 [⑦ 可观测性与告警](/openshift-inspection) 的规则

| 告警 / 检查项 | 建议阈值 | 说明 |
| :--- | :--- | :--- |
| 证书剩余有效期 | 低于阈值提前告警 | 官方提供证书过期相关告警，按版本启用 |
| `Pending` CSR 数量 | 非预期增长即告警 | 上电后应为短暂峰值，持续堆积说明批准流程卡住 |
| `oc get co` 中 `authentication` / `kube-apiserver` DEGRADED | 立即告警 | 证书链路异常常先体现于此 |
| 节点 `NotReady` 且伴 CSR Pending | 关联告警 | 与单节点硬件故障区分 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 演练 | 可在隔离集群模拟长时间停机后上电，完整走一遍 CSR 批准流程并计时 | 只做防御；演练在预发/DR 环境进行 |
| 批准方式 | 可用批量批准快速验证流程 | 逐条 `oc describe csr` 核验，批准清单留痕、双人复核 |
| 本地 kubeconfig | 可随意试路径 | SSH 到 control plane 主机需审批留痕，路径以版本手册为准 |
| 停机窗口 | 可放宽 | 必须评估证书窗口，上电安排值守 |
| 重装集群 | 成本低，但也应先排除证书路径 | 严禁作为首选；需 Red Hat 支持参与 |

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □上电后检查
停机开始：____-__-__ __:__   上电时间：____-__-__ __:__   停机总时长：______
集群版本：________________   安装方式：□IPI □UPI □其他
错误形态：□x509 expired □控制台证书告警 □oc 超时（→转专项 1） □节点 NotReady
常规 kubeconfig 是否可用：□是 □否（使用本地 kubeconfig：________________）
CSR 统计：Pending 总数 ______   node-bootstrapper ______   kubelet-serving ______
取证：□oc get csr 全量 □逐条 describe □co/nodes/mcp 快照 □证书错误截图 □events
批准动作（按时间序，逐条记录 CSR 名称）：1.____ 2.____ 3.____ 4.____
批准方式：□逐条核验（推荐） □批量批准（需说明原因与批准人：______）
复查轮次：第 __ 轮后 Pending 清空：□是 □否
恢复验证：□CSR 无异常 □节点全 Ready □co 全健康 □mcp 全更新 □控制台可登录 □业务 200
根因分类：□停机超证书窗口 □未执行优雅关机/重启 SOP □CSR 积压未巡检 □其他
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **把证书过期当「集群挂了」重装集群**：官方 4.4.8 起可自动恢复控制面证书，重装是最大的二次伤害。
2. **只批准一次就收工**：轮转期间会持续产生新 Pending CSR，必须复查到清空。
3. **UPI 环境漏掉 `kubernetes.io/kubelet-serving` CSR**：节点仍无法恢复。
4. **`xargs` 一把全批且不核验**：批准了来源不明的身份请求，审计上过不去。
5. **把 `oc` 超时直接当证书问题**：`oc` 完全超时更可能是 etcd 仲裁丢失（[专项 1](/openshift-fault-etcd-quorum)）。
6. **批准 CSR 后不验证 Operator 收敛**：节点 Ready 了但 `authentication` 仍 DEGRADED，业务照样不可用。
7. **忽略停机窗口**：每次长假前不评估，节后必然重演。
8. **本地 kubeconfig 路径照抄旧文档**：不同版本路径不同，以对应版本官方手册为准。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 自 OCP 4.4.8 起集群可自动从过期的控制面证书中恢复；**必须手动批准 pending node-bootstrapper CSR** 才能恢复 kubelet 证书 | 4.x《Backup and restore》*Recovering from expired control plane certificates* |
| UPI 安装还需批准 `kubernetes.io/kubelet-serving` 类型的 kubelet serving CSR | 同上（4.10 / OKD 对应章节） |
| 流程为 `oc get csr` → `oc describe csr` → `oc adm certificate approve`，并需复查直到无 Pending | 同上 |
| 集群优雅关机/重启后若 worker 未就绪，应检查并批准待处理 CSR，再确认无 DEGRADED Operator | 4.x《Backup and restore》集群关机与重启章节（中文版 PDF 亦载） |
| 证书失效时应走「从过期的控制面证书恢复」，而不是 etcd 灾难恢复或替换 etcd 成员 | 4.x《Backup and restore》灾难恢复路径分叉 |

> 📌 **版本差异**：4.4.8 之前的手工轮换步骤已不再适用；不同版本 CSR 的 `SIGNERNAME`、本地 kubeconfig 路径、证书告警名称会变化。IBM 支持文档中的 `lb-int.kubeconfig` 路径与批量批准写法属于**公开应急案例**，不是 Red Hat 官方推荐的通用做法；生产请以对应 z-stream 的官方手册与 Red Hat 支持工单为准。
