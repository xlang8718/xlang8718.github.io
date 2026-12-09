# OpenShift 故障专项：镜像在 K8s 跑得好好的，迁到 OpenShift 连 Pod 都创建不出来（SCC 与任意 UID）

> **本文是「OpenShift 典型故障专项」第 4 篇**，是 [② 节点与容器运行时](/openshift-business) 中 SCC 准入层的单场景深化。本文只讲一类 OpenShift 独有、迁移上云时命中率极高的故障：**镜像里硬编码了 `USER 1001` / `runAsUser: 1000`，OpenShift 的 SCC 准入直接拒绝创建 Pod，连 `CrashLoopBackOff` 都看不到**。
>
> 官方依据：Red Hat OpenShift Container Platform 4.x《Authentication and authorization》之 *Managing security context constraints*（SCC 预分配值、`openshift.io/sa.scc.uid-range` 注解、`restricted-v2` 默认授予所有认证用户、SCC 优先级、`who-can` / `auth can-i` 与 `describe scc` 的能力边界）。事故形态取自公开案例：IBM AIOps Cassandra 容器 UID/GID 1001 与命名空间范围冲突、Red Hat 客户门户关于 Service Mesh v3 自定义 UID 范围与 sidecar initContainer 冲突的记录、KCS 7058224（升级后 SCC 变化导致应用无法启动）、以及 Red Hat 官方博客关于 Jupyter 镜像因分配 UID 而写目录被拒的分析。
>
> 相关阅读：[② 节点与容器运行时](/openshift-business) · [⑦ 可观测性与告警](/openshift-inspection) · [K8s ⑤ 网络架构](/k8s-troubleshooting)

---

## 1. 🎬 故障现场：Pod 根本不存在，日志里什么都没有

```text
T+0    把一套在原生 K8s 上运行良好的有状态应用迁到 OpenShift
        镜像 Dockerfile 里写了 USER 1001，StatefulSet 里还带 fsGroup: 1001
T+1min oc get pods → 空；StatefulSet 显示 0/1，READY 一直不涨
T+2min oc get events → ReplicaSet/StatefulSet 控制器反复报 FailedCreate：
        pods "xxx-0" is forbidden: unable to validate against any security context constraint
        provider restricted-v2: .containers[0].runAsUser: Invalid value: 1001:
          must be in the ranges: [1000870000, 1000879999]
T+10min 有人去查镜像日志、查探针、查 PVC —— 全都没有意义，Pod 从未被创建
T+30min 有人执行 oc adm policy add-scc-to-user privileged -z default
        问题「解决了」，但把一个最小权限问题变成了集群级安全风险
```

最迷惑人的地方：**`oc get pods` 里没有这个 Pod**，`oc logs` 自然也没有。这不是启动失败，而是**准入阶段被拒**。因果链是：

```text
工作负载显式声明 runAsUser / fsGroup = 1001
        ↓
OpenShift SCC 准入插件（裸 K8s 没有这一层）逐一尝试可用 SCC
        ↓
默认 ServiceAccount 只能用 restricted-v2（MustRunAsRange）
        ↓
命名空间 openshift.io/sa.scc.uid-range 分配的段是 [1000870000, 1000879999]
        ↓
1001 不在范围内 → 所有 SCC 都拒绝 → Pod 对象不会生成 → FailedCreate 事件
```

> ⚠️ **先留证再动手**：保存 `oc get events`、`oc describe rs/statefulset`、`oc get scc`、命名空间注解与工作负载 YAML。此时**不要给 `default` ServiceAccount 直接授予 `privileged`**，也不要手工改内置 SCC 对象——这两种做法都能让 Pod 起来，但会把问题从「配置不合规」变成「权限失控」。

---

## 2. 🔬 机理：SCC 是 OpenShift 特有的准入层

### 2.1 官方的四条硬规则

1. **`restricted-v2` 默认授予所有认证用户**，因此在没有显式绑定时，Pod 通常由它来校验；它使用 `MustRunAsRange` 策略约束并默认 `runAsUser`。
2. **预分配值来自命名空间注解**：`MustRunAsRange` 且未设 min/max 时，准入插件查找 `openshift.io/sa.scc.uid-range` 注解填充范围；SELinux 用 `openshift.io/sa.scc.mcs`；FSGroup / SupplementalGroups 用 `openshift.io/sa.scc.supplemental-groups`，**该注解不存在时回退到 uid-range 注解**。
3. **显式声明 UID 的 Pod，只有在 ServiceAccount / 用户被授予「允许该 UID」的 SCC 时才会被接受**。所以「不写 runAsUser」的镜像能跑（由 admission 注入范围内 UID），硬编码 1001 的镜像反而跑不起来。
4. **SCC 优先级**：按 priority 降序 → 同等优先级下按「最严格优先」→ 再按名称排序。集群管理员默认拿到 `anyuid`，这就是同一个 YAML 用管理员账号能创建、用普通 SA 不行的原因。

### 2.2 错误信息的三种常见形态

| 报错片段 | 含义 |
| :--- | :--- |
| `unable to validate against any security context constraint` | 所有可用 SCC 都拒绝了请求（总报错） |
| `must be in the ranges: [...]` | `runAsUser` / `fsGroup` 落在命名空间分配段之外 |
| `hostPath volumes are not allowed to be used` | 卷类型不在 `volumes` 允许列表 |
| `not usable by user or serviceaccount` | 该 SCC 存在，但请求者没被授予 |
| `inconsistencies`/`hostUsers: must be set to false` | 新版 SCC（如 `restricted-v3`）对字段有额外要求（见公开 Service Mesh v3 案例） |

### 2.3 两个「命令边界」坑（官方明确写出）

```bash
# 只评估 RBAC（RoleBinding / ClusterRoleBinding），看不到 SCC 对象里直接配置的 users/groups
oc adm policy who-can use scc/anyuid
oc auth can-i use scc/anyuid

# 只显示 SCC 对象内部直接写的 users/groups，看不到 RBAC 授予的权限
oc describe scc anyuid
```

> 📌 官方明确：这两类命令的输出**都不完整**。判断「谁能用哪个 SCC」要把两者结合，或用 `oc adm policy scc-subject-review`（Red Hat KCS 7058224 给出的做法）来检查某个工作负载「想用哪个 SCC」。

### 2.4 与相邻故障划清边界

| 现象 | 根因 | 处置 |
| :--- | :--- | :--- |
| `FailedCreate` + `unable to validate against any SCC` | SCC 拒绝 UID / 卷类型 | 本文 |
| Pod 已创建但 `CrashLoopBackOff`，日志 `Permission denied` 写目录 | **UID 被注入了，但镜像内目录属主是硬编码用户** | 改镜像目录权限（group 0 / `chmod g=u`）或 initContainer 处理，见第 4 节 |
| Pod `Pending` 且无事件 | 资源/配额/PVC/污点 | [⑥ 编排与自动化](/openshift-tuning) |
| `CreateContainerError` | 运行时/SCC 组合问题 | [② 节点与容器运行时](/openshift-business) |

---

## 3. 🔎 五步取证：定位「哪个 SA、哪个范围、哪个字段」

### 第 1 步：确认是准入拒绝

```bash
oc get events -n <命名空间> --sort-by=.lastTimestamp | tail -40
oc describe statefulset/<名称> -n <命名空间>     # 或 oc describe rs/<名称>
oc get pods -n <命名空间>                       # 预期：目标 Pod 不存在
```

### 第 2 步：查工作负载用的 ServiceAccount 与声明

```bash
oc -n <命名空间> get statefulset/<名称> -o jsonpath='{.spec.template.spec.serviceAccountName}{"\n"}'
oc -n <命名空间> get statefulset/<名称> -o yaml | grep -nE 'runAsUser|fsGroup|hostUsers|serviceAccount|securityContext'
```

### 第 3 步：查命名空间分配的 UID 段

```bash
oc get ns <命名空间> -o jsonpath='{.metadata.annotations.openshift\.io/sa\.scc\.uid-range}{"\n"}{.metadata.annotations.openshift\.io/sa\.scc\.supplemental-groups}{"\n"}'
oc get scc
```

### 第 4 步：让官方命令告诉你「它想用哪个 SCC」

```bash
oc -n <命名空间> get statefulset/<名称> -o yaml | oc adm policy scc-subject-review --filename -
```

### 第 5 步：Pod 起来后确认实际生效的 SCC 与 UID

```bash
oc -n <命名空间> get pod <Pod 名> -o jsonpath='{.metadata.annotations.openshift\.io/scc}{"\n"}{.spec.securityContext}{"\n"}'
```

> 📌 事件里出现 `.initContainers[0].runAsUser` 也要一起看：公开 Service Mesh v3 案例就是 sidecar 注入的 initContainer UID 落在自定义范围之外，主容器改对了也没用。

---

## 4. 🚑 处置 SOP：按「最小放通」顺序三选一

```text
1. 留证（第 3 节五步）→ 确认 FailedCreate 来自 SCC 而非调度/存储
2. 首选：改造镜像 / 工作负载，让它不硬编码 UID
      - 去掉 runAsUser / fsGroup，让 admission 注入命名空间范围内的 UID
      - 镜像内需要写的目录改为 root group 可写（group 0，chmod g=u）或用 initContainer 修属主
      - 具体做法以官方镜像创建指南为准，不要照抄第三方 Dockerfile
3. 次选：建一个「只放通所需 UID 段」的自定义 SCC，并只绑定给该工作负载专用 SA
4. 末选：临时把 anyuid 授予专用 ServiceAccount（Red Hat / IBM 公开案例的做法）
      oc adm policy add-scc-to-user anyuid -z <专用SA> -n <命名空间>
      ⚠️ anyuid 仍受 SELinux MCS 标签约束，但不限制 UID；且 Operator reconcile 可能覆盖绑定
5. 触发重建：oc rollout restart statefulset/<名称> -n <命名空间>
6. 验证：Pod Running、openshift.io/scc 注解符合预期、应用可写目录、业务 200
7. 复盘：把 UID 兼容性纳入镜像准入与迁移清单
```

### 为什么「不写 UID」通常才是最优解

```text
不显式声明 runAsUser
        ↓
restricted-v2 的 MustRunAsRange + 命名空间注解自动注入段内 UID
        ↓
每个项目 UID 段不同（官方：难以预测），但一定合法
        ↓
配合 group 0 可写目录 → 镜像无需知道具体 UID 也能写文件
```

> ⚠️ **不要做的事**：
> - **不要给命名空间里 `default` SA 直接绑 `anyuid` / `privileged`**：影响面会扩散到该命名空间所有未指定 SA 的工作负载。
> - **不要手工修改内置 SCC 对象**（`restricted-v2`、`anyuid` 等）：CVO/Operator 升级时可能被覆盖，且是集群级变更。
> - **不要只看主容器**：sidecar / initContainer 的 `runAsUser` 同样是校验对象。
> - **不要只靠 `oc auth can-i` 下结论**：官方明确它只评估 RBAC。
> - **不要忽略 Operator 托管的工作负载**：IBM 案例明确提示，Operator reconcile 可能重新覆盖 SA 绑定，升级后需复查。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `oc get pods` | 目标 Pod 已创建且 `Running` |
| `oc get events` | 无新增 `FailedCreate` / SCC 拒绝事件 |
| `openshift.io/scc` 注解 | 与预期一致（首选仍为 `restricted-v2`） |
| 应用日志 | 无 `Permission denied`、可正常写数据目录 |
| sidecar / initContainer | 全部就绪 |
| 权限范围 | 绑定只落在专用 SA，未扩散到 `default` / `privileged` |

---

## 5. 🛡️ 预防：把 SCC 兼容性做成迁移门禁

```text
镜像准入清单
□ 不硬编码 USER 数字 UID；需要写文件时按 group 0 可写设计
□ 不显式写 runAsUser / fsGroup；如必须写，确认落在目标命名空间段内
□ 检查 initContainer / sidecar 是否注入了固定 UID
□ 在 OpenShift 测试命名空间用「普通 SA」试部署，而不是用 cluster-admin

项目交付清单
□ 记录每个命名空间的 openshift.io/sa.scc.uid-range 与 supplemental-groups
□ 工作负载使用专用 ServiceAccount，最小权限绑定自定义 SCC
□ 若使用第三方 Operator，确认 reconcile 不会覆盖 SCC 绑定
□ 升级前后各跑一次 FailedCreate 事件巡检（SCC 默认值可能随版本变化）
```

### 建议补进 [⑦ 可观测性与告警](/openshift-inspection) 的规则

| 告警 / 检查项 | 建议 | 说明 |
| :--- | :--- | :--- |
| `FailedCreate` + SCC 关键字 | 立即告警 | 准入拒绝，业务 Pod 为零 |
| 工作负载长期 `0/1` 且无 Pod | 关联告警 | 与调度 Pending 区分 |
| 新增 `add-scc-to-user anyuid` 审计事件 | 审计告警 | 防止权限扩散 |
| 命名空间 `default` SA 的 SCC 绑定变化 | 变更审计 | 最小权限守门 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 演练 | **主动复现**：部署一个带 `runAsUser: 1001` 的镜像，观察 FailedCreate 与修复效果 | 只做防御，不做实验 |
| SCC 绑定 | 可试自定义 SCC 与 anyuid 的差异 | 只用自定义 SCC 或镜像改造；anyuid 需审批与到期回收 |
| `default` SA | 可临时用于验证 | 严禁直接绑定宽松 SCC |
| 调试 | 可随意 `oc describe scc` / `scc-subject-review` | 变更留痕，绑定变更需双人复核 |
| 升级回归 | 可反复重建命名空间 | 升级前后各做一次 FailedCreate 巡检 |

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   场景：□迁移 □升级 □新部署
命名空间：________________   工作负载：________________   类型：□Deployment □StatefulSet □其他
现象：□oc get pods 为空 □FailedCreate □CrashLoop + Permission denied
报错全文（SCC 段）：______________________________________________________
声明字段：runAsUser=______  fsGroup=______  hostUsers=______  initContainer UID=______
命名空间 UID 段：________________    supplemental-groups：________________
使用的 ServiceAccount：________________   当前生效 SCC：________________
scc-subject-review 结果：________________________________________________
取证：□events □describe rs/sts □命名空间注解 □get scc □scc-subject-review □Pod 注解
处置路径：□改造镜像/工作负载 □自定义 SCC（名称 ______） □anyuid 临时绑定
绑定对象：专用 SA=________________   是否涉及 default SA：□否 □是（需复审）
是否触发重建：□oc rollout restart □其他 ______   批准人：______
恢复验证：□Pod Running □scc 注解正确 □可写目录 □sidecar 就绪 □业务 200 □绑定未扩散
根因分类：□镜像硬编码 UID □fsGroup 越界 □sidecar UID □升级后 SCC 默认值变化 □其他
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **去 `oc logs` 找原因**：Pod 从未创建，日志不存在；要看 `oc get events` 的 `FailedCreate`。
2. **把 `unable to validate against any SCC` 当成镜像问题**：其实是准入层的 UID / 卷类型不匹配。
3. **只改主容器 `runAsUser`**：Service Mesh 案例中 initContainer 的 UID 同样被拒。
4. **用 `oc auth can-i` 判断 SCC 可用性**：官方明确它只评估 RBAC，结论不完整。
5. **直接给 `default` SA 绑 `anyuid` / `privileged`**：权限扩散到整个命名空间。
6. **手工改内置 SCC**：集群级变更，升级可能被覆盖。
7. **忽略「Pod 起来了但写不了文件」**：那是 UID 被注入后目录属主不匹配，跟准入拒绝是两回事。
8. **Operator 托管应用升级后复发**：reconcile 可能覆盖 SA 绑定，需纳入升级回归清单。
9. **把 `fsGroup` 也忘了**：它同样受 supplemental-groups / uid-range 注解约束。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 所有认证用户默认被授予 `restricted-v2`；其 `MustRunAsRange` 通过 `openshift.io/sa.scc.uid-range` 注解预分配 UID 范围 | 4.x《Authentication and authorization》*Managing security context constraints* |
| FSGroup / SupplementalGroups 策略查找 `openshift.io/sa.scc.supplemental-groups`，缺失时回退 uid-range 注解 | 同上 *About pre-allocated SCC values* |
| 显式声明 UID 的 Pod 只有在请求者被授予允许该 UID 的 SCC 时才被接受 | 同上（显式 runAsUser 示例） |
| SCC 排序：priority 降序 → 最严格优先 → 名称 | 同上 *SCC prioritization* |
| `oc adm policy who-can use scc` / `oc auth can-i` 只评估 RBAC；`oc describe scc` 只显示 SCC 内 users/groups | 同上（命令行为说明） |
| `oc adm policy scc-subject-review` 可用于查看工作负载将被哪个 SCC 允许 | Red Hat KCS 7058224 |

> 📌 **版本差异**：`restricted` → `restricted-v2`、4.1x 起出现的 `hostUsers` 要求、`nonroot-v2` 等内置 SCC 随版本演进；IBM AIOps / Service Mesh 案例中的具体 UID 段与报错来自各自产品环境，仅用于说明机理。**具体注解值、SCC 名称与字段以自己集群版本的官方手册为准**；自定义 SCC 属高级操作，官方建议有疑问时联系 Red Hat 支持。
