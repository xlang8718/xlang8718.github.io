# OpenShift 故障专项：虚拟化实时迁移失败与 virt-launcher 启动卡住

> **本文是「OpenShift 典型故障专项」第 11 篇**，是 [③ 计算虚拟化架构](/openshift-daily-ops) 与 [④ 存储架构](/openshift-alerting) 在 OpenShift Virtualization（KubeVirt）场景下的单场景深化。本文只讲一类运维高频故障：**执行 `virtctl migrate` 或节点维护/集群升级时，VMI 卡在 `Migrating`、`VirtualMachineInstanceMigration`（VMIM）长期不完成、目标 `virt-launcher` Pod 停在 `Pending`，或 DataVolume 导入未完成导致 VM 无法开机**——多数情况不是虚拟机镜像坏了，而是实时迁移前置条件、调度约束、迁移收敛或 CDI 导入链路其中一环不满足。
>
> 官方依据：Red Hat OpenShift Virtualization《Live migration》《Configuring live migration》《Run and eviction strategies》《Node maintenance》《Troubleshooting data volume imports》《Diagnosing data volumes using events and conditions》《Troubleshooting / Support》、Red Hat 解决方案 7144611（硬节点亲和致实时迁移失败）与历史 BZ#1760028（CPU 型号差异）、BZ#1859235（旧模板 `terminationGracePeriodSeconds: 0`）。
>
> 相关阅读：[③ 计算虚拟化架构](/openshift-daily-ops) · [专项：PVC 挂载失败与 RWO Multi-Attach](/openshift-fault-pvc-mount) · [专项：MCP 卡 UPDATING 与 drain 阻塞](/openshift-fault-mcp-drain)

---

## 1. 🎬 故障现场：一条迁移命令，三种卡法

```text
T+0    节点维护或升级窗口，执行 virtctl migrate <vm-name> 或 oc adm drain <node>
T+1min oc get vmim 显示 Pending / Migrating；VMI 状态长时间不切换目标节点
T+5min 目标 virt-launcher-<vm>-<hash> 停在 Pending，事件：
       0/N nodes are available: ... didn't match Pod's node affinity/selector
T+15min 另一种现场：VMI 的 LiveMigratable 条件为 False，控制台「Migrate」不可用
T+30min 第三种现场：新建 VM 一直不启动，oc describe dv 显示 ImportScheduled / Failed，
        没有可用的 importer Pod 或 importer Pod 反复重启
T+45min 有人直接强制删除 virt-launcher Pod 或反复重建 VM，导致 guest 非正常断电与磁盘风险
```

先按对象分工定位，四个对象对应四个不同环节：

| 对象 | 职责 | 卡住时的第一现场 |
| :--- | :--- | :--- |
| `VirtualMachine`（VM） | 声明期望的运行状态（`spec.running` 或 `spec.runStrategy`） | `runStrategy` / `evictionStrategy` / 模板亲和性 |
| `VirtualMachineInstance`（VMI） | 一次实际运行的虚拟机实例，对应一个 `virt-launcher` Pod | `LiveMigratable` 条件、`MigrationState` |
| `VirtualMachineInstanceMigration`（VMIM） | 一次迁移意图，引用 `spec.vmiName` | `Status.Phase`、`Failed` 原因、最近五个尝试对象 |
| `DataVolume`（DV，CDI） | 编排镜像导入/克隆/上传到 PVC，就绪前阻止 VM 启动 | `Bound` / `Running` / `Ready` 三条件与 Events |

> ⚠️ **第一红线：排障期间不要直接删除运行中的 `virt-launcher` Pod 或强删 VMIM 来「重试」**。VMIM 删除是官方取消迁移的动作，但强删运行中的 launcher 等于硬关 guest；对数据库类负载应先确认业务 quiesce 与数据一致性，且先看清 `liveMigrationConfig` 与调度失败原因。

---

## 2. 🔬 机理：实时迁移成立的四个前提

### 2.1 前置条件清单

Red Hat《Live migration》明确列出实时迁移的必要条件（具体取值与特性开关以随版本官方手册为准）：

1. **共享存储**：VM 的磁盘 PVC 需为共享 `ReadWriteMany`（RWX）访问模式；RWO 本地盘无法满足跨节点同时访问，因此 `LiveMigratable` 为 `False`。
2. **资源与网络**：源/目标节点具备足够内存与网络带宽；迁移流量默认使用 TLS 加密；生产建议配置独立 Multus 迁移网络（`HyperConverged` 的 `spec.liveMigrationConfig.network`）。
3. **CPU 兼容**：若 VM 使用 host-model CPU，所有目标节点必须支持该 CPU 模型；历史上微码更新引入的差异也曾触发 host-passthrough 语义与实时迁移不兼容（BZ#1760028），需在支持实时迁移的 VM 启动前统一集群默认 CPU 模型（以当前版本 HyperConverged/配置方式为准）。
4. **设备约束**：挂接整块 SR-IOV / HostDevice 等不可迁移设备时通常不能实时迁移；`LiveMigratable=False` 时 `.status.conditions[].reason` 会给出诸如 `HostDeviceNotLiveMigratable` 的原因。部分旧版本提供 `spec.featureGates.sriovLiveMigration`（启用后 `virt-launcher` 带 `SYS_RESOURCE` 能力、降低安全性），是否可用需按版本手册核对。

### 2.2 驱除策略与运行策略：节点维护时到底会发生什么

- **`spec.template.spec.evictionStrategy`**：默认 `LiveMigrate`（合规模板通常已配置，自定义 VM 需显式补上）；另有 `LiveMigrateIfPossible` 等取值。节点进入维护或 drain 时，仅当 VMI 的 `LiveMigratable=True` **且**驱除策略为 `LiveMigrate` 才迁移；否则按运行策略被关闭/重建。
- **`spec.runStrategy` 与 `spec.running` 互斥**，同时写属无效配置。OpenShift Virtualization 常见四种取值（以随版本手册为准）：

| 取值 | 行为 |
| :--- | :--- |
| `Always` | VM 创建后始终存在 VMI；任何原因停止都会在另一节点重建（因此在 guest 内 `shutdown` 会立刻又开机） |
| `RerunOnFailure` | 仅前一次实例**异常失败**时在健康节点重建；正常关机不重建 |
| `Manual` | 完全由 `virtctl start/stop/restart` 手动控制，不自动重启 |
| `Halted` | 创建 VM 时不产生 VMI（未配置 runStrategy 时的默认） |

- **节点维护方式**：`NodeMaintenance` CR 或 `oc adm cordon` + `oc adm drain <node> --delete-emptydir-data --ignore-daemonsets=true --force`。旧版本官方已知问题曾指出 `oc adm drain` 不能可靠识别 OpenShift Virtualization 节点排空（需改用 NodeMaintenance 或特定流程），**以当前版本《Node maintenance》为准**。

### 2.3 实时迁移限额、超时与收敛

在 `openshift-cnv` 命名空间的 `HyperConverged` CR（`kubevirt-hyperconverged`）中，`spec.liveMigrationConfig` 常见字段与官方默认值（4.13~4.16 口径，新版本可能迁移到 `spec.virtualization.liveMigrationConfig`，以随版本 CRD 为准）：

| 字段 | 含义 | 官方默认值（参考） |
| :--- | :--- | :--- |
| `parallelMigrationsPerCluster` | 集群并行迁移数 | `5` |
| `parallelOutboundMigrationsPerNode` | 单节点最大出站迁移数 | `2` |
| `bandwidthPerMigration` | 单次迁移带宽上限（字节/秒，如 `64Mi`；`0` 不限） | 早期文档 `64Mi`，4.13+ 多为 `0`（不限） |
| `completionTimeoutPerGiB` | 每 GiB 内存允许的最大完成时间（秒）；`BlockMigration` 时磁盘大小计入 | `800` |
| `progressTimeout` | 内存复制无进展多久后取消（秒） | `150` |
| `allowPostCopy` | post-copy 模式开关，用于高脏页率难收敛场景 | `false`（4.16 起明确列出） |
| `network` | 专用迁移网络的 Multus `NetworkAttachmentDefinition` 名 | 未设置（走默认 Pod 网络） |

> 📌 **删除某个键/值对并按官方说明保存，可恢复该字段默认值**。高负载 VM（如数据库）迁移时，官方建议降低并行度（如每节点 1 个出站迁移）、增大 `progressTimeout`、按需启用 `allowPostCopy: true`，并评估 post-copy 在源节点故障时的风险。

### 2.4 自动工作负载更新：升级为什么会「强制 Evict」

`HyperConverged` 的 `spec.workloadUpdateStrategy` 决定 OpenShift Virtualization 自身升级时如何处理已有 VMI：

- `workloadUpdateMethods: [LiveMigrate]`（最低破坏）：仅可迁移 VMI 迁移；不可迁移的 VMI **不中断也不更新**。若 VMI 设了 `evictionStrategy: LiveMigrate` 却不可迁移，它会停在旧组件上。
- `workloadUpdateMethods: [LiveMigrate, Evict]`：可迁移者走 LiveMigrate，不可迁移者走 `Evict`（会关闭 VMI Pod；配合 `runStrategy: Always` 会在新组件 Pod 中重建）。
- `batchEvictionSize`（参考默认 `10`）与 `batchEvictionInterval`（参考默认 `1m0s`）仅作用于 `Evict`，不适用于 `LiveMigrate`。
- 历史版本文档中给出过 Pending 超时判据：`Unschedulable` 持续 5 分钟、其他原因 Pending 持续 15 分钟则实时迁移失败；`virt-controller` 会重试，最近五个迁移尝试对象保留用于排障。**该超时与保留数量随版本变化，以随版本手册为准**。

---

## 3. 🔎 六步取证：从 VMI 条件到 CDI 导入 Pod

### 第 1 步：先看 VM / VMI / VMIM 三件套

```bash
oc get vm <vm-name> -n <namespace> -o wide
oc get vmi <vm-name> -n <namespace> -o wide
oc get vmim -n <namespace> | tail -n 10
oc describe vmi <vm-name> -n <namespace> | grep -iE 'LiveMigratable|Migration Method|Migration State|Conditions' -A 8
oc get vmi <vm-name> -n <namespace> \
  -o jsonpath='LiveMigratable={.status.conditions[?(@.type=="LiveMigratable")].status} reason={.status.conditions[?(@.type=="LiveMigratable")].reason}{"\n"}'
```

判读：`LiveMigratable=False` → 转第 2 步查存储/设备/CPU；`True` 但 VMIM 不完成 → 转第 3、4 步查目标 Pod 调度与收敛。

### 第 2 步：核对磁盘访问模式、CPU 与设备约束

```bash
oc get vm <vm-name> -n <namespace> \
  -o jsonpath='{.spec.runStrategy}{" / "}{.spec.running}{" / "}{.spec.template.spec.evictionStrategy}{"\n"}'
oc get dv -n <namespace>
oc get pvc -n <namespace> -l vm.kubevirt.io/name=<vm-name>
oc get pvc <pvc-name> -n <namespace> -o jsonpath='{.spec.accessModes}{"  "}{.spec.storageClassName}{"  "}{.status.phase}{"\n"}'
oc describe node <target-node> | grep -iE 'cpu-model|hugepages|Allocated resources' -A 6
```

重点：`ReadWriteOnce` 的磁盘是实时迁移最常见的 `LiveMigratable=False` 根因；`runStrategy` 与 `running` 同时存在、硬节点亲和、巨页/独占 CPU 资源不足都会导致目标 launcher 无法调度。

### 第 3 步：看目标 `virt-launcher` 事件

```bash
oc get pods -n <namespace> -l vm.kubevirt.io/name=<vm-name> -o wide
POD=$(oc get pods -n <namespace> -l vm.kubevirt.io/name=<vm-name> \
  -o jsonpath='{.items[0].metadata.name}')
oc describe pod "$POD" -n <namespace> | tail -n 40
oc logs "$POD" -n <namespace> -c compute --tail=80
```

事件关键字：`didn't match Pod's node affinity/selector` → 亲和性/节点选择器钉死；`Insufficient memory/hugepages` → 资源不足；`Unschedulable` → 污点与 toleration。

### 第 4 步：看迁移状态与全局限额

```bash
oc describe vmim <vmim-name> -n <namespace> | tail -n 30
oc get hyperconverged kubevirt-hyperconverged -n openshift-cnv \
  -o jsonpath='{.spec.liveMigrationConfig}{"\n"}{.spec.workloadUpdateStrategy}{"\n"}'
oc get pods -n openshift-cnv | grep -E 'virt-controller|virt-handler|cdi-'
```

### 第 5 步：若是 VM 不启动，查 DataVolume 三条件

```bash
oc describe dv <datavolume-name> -n <namespace>
oc get events -n <namespace> --field-selector involvedObject.name=<datavolume-name>
oc get pods -n <namespace> -l cdi.kubevirt.io/storage.import.importPvcName=<dv-name>
oc logs <importer-pod> -n <namespace> --tail=100
```

DataVolume 官方三条件：

| 条件 | `Status=True` 含义 |
| :--- | :--- |
| `Bound` | PVC 已创建并绑定到 PV |
| `Running` | 导入/克隆/上传正在执行 |
| `Ready` | 数据传输完成，可供 VM 使用 |

### 第 6 步：组件日志与 support 数据

```bash
oc logs -n openshift-cnv deploy/virt-controller --tail=100
oc logs -n openshift-cnv daemonset/virt-handler --tail=100
# 收集诊断数据时按当前版本 must-gather 参数执行，NS / VM 等环境变量见官方《Support》
oc adm must-gather --image=<cnv-must-gather-image>
```

---

## 4. 🛠️ 六类典型场景与处置 SOP

### 场景 A：`LiveMigratable=False`（RWX 存储 / 设备 / CPU）

1. 从 VMI 条件读取 `reason`，逐项对照 2.1：RWX 存储、host-model CPU 一致、无不可迁移 HostDevice。
2. 若磁盘为 RWO：评估改用支持 RWX 的共享存储类，或接受**冷迁移**（停机后在目标节点重建，业务需窗口）；不要强行对 RWO 发起实时迁移。
3. 若使用主机设备直通：改为可迁移的虚拟设备或在维护窗口停机迁移。
4. 若 CPU 模型不一致：统一节点 CPU 模型/微码并按官方要求配置集群默认 CPU 模型后，重启受影响 VM 使其生效。

### 场景 B：目标 `virt-launcher` 因硬节点亲和调度失败

Red Hat 解决方案 7144611 记录的真实形态：VM 的 `spec.template.spec.affinity.nodeAffinity` 用 `requiredDuringSchedulingIgnoredDuringExecution` 把 VM 钉死在单个 `kubernetes.io/hostname`，源节点已是唯一匹配节点，目标 launcher 无节点可去，迁移与实时存储迁移均失败。

1. 核对 `oc get vm <vm-name> -n <namespace> -o yaml | yq '.spec.template.spec.affinity'`。
2. 把硬亲和改为按一组工作节点标签（如 `workload: <group>`）的 `nodeAffinity`，或改用 `preferredDuringSchedulingIgnoredDuringExecution` 软亲和。
3. 重启 VM 使模板变更生效，观察目标 `virt-launcher` 进入 Running 后迁移恢复。
4. ⚠️ 修改前确认该 VM 对 CPU 型号、NUMA、本地盘或许可绑定是否真有单节点硬约束，避免「为迁移而迁移」破坏业务前提。

### 场景 C：内存脏页率高，预拷贝不收敛 / 超时取消

1. 核对 VMIM 失败原因与 `progressTimeout` / `completionTimeoutPerGiB`；若业务写入导致脏页增长快于复制速度，预拷贝无法收敛。
2. 降低 `parallelMigrationsPerCluster` 与 `parallelOutboundMigrationsPerNode`（重负载建议每节点 1 个出站迁移），为迁移配置独立 Multus 网络或提高 `bandwidthPerMigration` 上限。
3. 评估启用 `allowPostCopy: true`（4.16+ 明确支持）：post-copy 允许在高脏页率下完成收敛，但**源节点在 post-copy 阶段故障会造成 VM 无法恢复**，须先评估业务可容忍度并在 dev 演练。
4. 必要时选择业务低峰窗口或改为受控停机迁移。

### 场景 D：DataVolume 卡住导致 VM 无法开机

按官方《Troubleshoot data volume imports》的故障矩阵逐项处置：

| 现象 | 可能原因 | 处置方向 |
| :--- | :--- | :--- |
| importer Pod `ErrImagePull` / `ImagePullBackOff` | registry URL 错误或凭据缺失 | 核对 `secretRef` 指向同命名空间的有效 Secret |
| importer Pod `CrashLoopBackOff` | 镜像格式无效或文件损坏 | 确认受支持格式（QCOW2 / raw / ISO / archive）与完整性 |
| DV 停在 `ImportScheduled` | 无匹配 PVC / StorageClass 不可用 | 检查 PVC `Bound`、StorageClass、容量与 `WaitForFirstConsumer`；WFFC 场景可按官方注解 `cdi.kubevirt.io/storage.bind.immediate.requested: "true"` 或 `virtctl image-upload --force-bind` 强制立即绑定 |
| `Scratch space required` | 格式转换需要临时空间但未配置 | 在 CDI 对象配置 scratch 空间 StorageClass，或保证可用容量 |
| TLS 证书错误 | 自定义 CA 未配置 | 在同命名空间创建含 CA 的 ConfigMap 并由 `certConfigMap` 引用 |
| HTTP 401 / 403 | 认证凭据缺失或失效 | 更新 `secretRef` 对应的 Secret |

> 📌 导入完成后 DataVolume `Ready=True`、PVC 才可安全被 VM 使用；CDI 会在 PVC 就绪前阻止 VM 启动，**因此「VM 起不来」先查 DV 而不是反复重建 VM**。

### 场景 E：节点维护 / 升级时 VM 被关机而非迁移

1. 核对 VMI 的 `LiveMigratable` 与 `spec.template.spec.evictionStrategy`：未配置驱除策略的 VMI 在 drain 时会被关闭而非迁移。
2. 核对 `runStrategy`：`Always` / `RerunOnFailure` 会在其他节点重建；`Manual` 不会自动重启，维护前须显式规划。
3. 核对 `HyperConverged` 的 `workloadUpdateStrategy.workloadUpdateMethods`：若仅启用 `Evict`，升级会关闭 VMI；若仅启用 `LiveMigrate`，不可迁移 VMI 不会被自动更新。
4. 较老版本存在 `oc adm drain` 与 OpenShift Virtualization 识别不兼容的问题；按当前版本《Node maintenance》选择 `NodeMaintenance` CR 或官方推荐的 drain 流程。

### 场景 F：历史配置陷阱——`terminationGracePeriodSeconds: 0`

旧版公共模板曾默认 `spec.terminationGracePeriodSeconds: 0`，基于旧模板创建的 VM 强制终止时可能出现磁盘问题（BZ#1859235）。升级后应改用新版模板，并核对现有 VM：

```bash
oc get vm <vm-name> -n <namespace> -o yaml | grep terminationGracePeriodSeconds
```

按当前版本与业务 OS 要求设置合理的宽限期（该历史案例给出 Linux `180`、Windows `3600` 的参考值，**具体以随版本官方手册为准**），修改前先备份 VM 定义。

### 恢复验证清单

- [ ] `LiveMigratable=True`（若期望实时迁移），VMI `Phase=Running`
- [ ] VMIM 完成且 VMI 的 `MigrationState` 指向目标节点，源节点已无残留 launcher
- [ ] `virt-launcher` Pod `Running` 且 `compute` 容器无持续报错
- [ ] 相关 DataVolume `Bound=True`、`Ready=True`，PVC 已绑定且容量/访问模式符合预期
- [ ] guest 内业务进程与网络连通性验证通过（非仅看 Pod Running）
- [ ] `LiveMigratable` 为 False 的 VM 已登记例外与维护窗口策略

---

## 5. 🛡️ 预防、告警与 dev/prod 差异

| 维度 | dev / 测试环境 | prod 生产环境 |
| :--- | :--- | :--- |
| 磁盘 | RWO 本地盘即可 | 需实时迁移的 VM 统一 RWX 共享存储，并明确冷迁移例外清单 |
| 拓扑约束 | 可不设 | 避免把 VM 硬亲和钉死单节点；用工作节点组标签替代 hostname 硬匹配 |
| 运行/驱除策略 | 默认即可 | 明确 `runStrategy`（避免 `Always` 导致 guest 关机又自启）与 `evictionStrategy: LiveMigrate` |
| 迁移网络 | 默认 Pod 网络 | 配置独立 Multus 迁移网络；重负载调低并行度，审慎评估 `allowPostCopy` |
| 升级策略 | 可启用 `Evict` | 优先 `LiveMigrate`，对不可迁移 VM 单独排维护窗口并提前通知业务 |

**推荐告警项**（阈值以业务基线为准）：

1. 生产 VM 的 `LiveMigratable=False` 且 `evictionStrategy=LiveMigrate`（维护窗口前预检）。
2. VMIM 处于 `Pending` / `Migrating` 超过业务阈值，或进入 `Failed`。
3. `virt-launcher` 持续 `Pending` / `CrashLoopBackOff`，或目标节点 `Unschedulable`。
4. DataVolume 非 `Ready` 超过阈值，或 importer Pod 反复重启。
5. 节点维护期间 `Evict` 触发 VM 停机（应与变更单比对）。

---

## 6. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   触发：□手动迁移 □节点维护 □Operator 升级
命名空间 / VM：____________   VMI：____________   VMIM：____________
runStrategy：__________   evictionStrategy：__________   LiveMigratable：□True □False（reason：______）
磁盘访问模式：□RWX □RWO   StorageClass：________   DV 状态：Bound=___ Running=___ Ready=___
目标 virt-launcher：____________   Pending 原因：________________________________
liveMigrationConfig：parallelMigrationsPerCluster=___ parallelOutboundMigrationsPerNode=___
                     bandwidthPerMigration=___ completionTimeoutPerGiB=___ progressTimeout=___ allowPostCopy=___
workloadUpdateMethods：□LiveMigrate □Evict
现象：□迁移超时 □LiveMigratable=False □launcher Unschedulable □DV 卡导入 □升级被强制关机
是否取消迁移（oc delete vmim / virtctl migrate-cancel）：□否 □是（审批人：______）
是否停机冷迁移：□否 □是（窗口与业务确认：______）
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
恢复验证：□VMI Running □业务连通性通过 □DV Ready □源节点无残留 □变更已登记
根因改进项 / 负责人 / 截止：________________________
```

---

## 7. 🕳️ 常见坑速查

1. **没看 `LiveMigratable` 就反复执行 `virtctl migrate`**：RWX / 设备 / CPU 任一条件不满足时重试无意义。
2. **把 `spec.running` 与 `spec.runStrategy` 同时写进 VM**：官方明确互斥，配置无效。
3. **用 `runStrategy: Always` 执行 guest 内关机**：VMI 会立刻被重建，维护窗口无法真正停机。
4. **硬节点亲和钉死单节点**：目标 launcher 必然调度失败（Red Hat 7144611 典型形态）。
5. **把 DataVolume 卡住当 VM 故障**：CDI 在 PVC 就绪前阻止 VM 启动，应先查 DV 三条件与 importer Pod。
6. **不熟悉 WFFC 与 DV 导入的关系**：`WaitForFirstConsumer` StorageClass 下 PVC 可能停在 `WaitForFirstConsumer`，需按需使用官方注解或 `--force-bind`。
7. **盲目开启 `allowPostCopy`**：高脏页率虽可收敛，但 post-copy 阶段源节点故障会导致 VM 不可恢复。
8. **只看 Pod Running 不看 guest 业务**：迁移完成不等于应用正常，须做业务连通性验证。
9. **强删运行中的 `virt-launcher` 或反复重建 VM**：可能引发 guest 非正常断电与磁盘风险。
10. **沿用旧公共模板**：`terminationGracePeriodSeconds: 0` 的旧模板会在强制关停时带来磁盘隐患。

---

## 8. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 实时迁移 RWX / 资源带宽 / host-model CPU 前提、TLS 加密、SR-IOV 限制、VMIM 创建与取消 | Red Hat《Live migration》 |
| `parallelMigrationsPerCluster` 等 `HyperConverged.spec.liveMigrationConfig` 默认值、`allowPostCopy`、高负载迁移与专用网络 | Red Hat《Configuring live migration》《Configure live migration for heavy workloads》 |
| `runStrategy` 四种取值与互斥关系、`evictionStrategy` 默认值 `LiveMigrate` | Red Hat《Run and eviction strategies》《Nodes》 |
| `NodeMaintenance` CR 与 `oc adm drain` 流程、RWX 前提 | Red Hat《Node maintenance》 |
| `workloadUpdateStrategy` 的 `LiveMigrate`/`Evict`、`batchEvictionSize`/`batchEvictionInterval`、Pending 超时与保留最近五个 VMIM | Red Hat《Configuring workload update methods》、OpenShift Virtualization 文档 |
| `Bound`/`Running`/`Ready` 三条件、常见导入失败矩阵（`ErrImagePull`/`CrashLoopBackOff`/`ImportScheduled`/scratch space/TLS/401·403） | Red Hat《Troubleshoot data volume imports》《Data volume conditions and events》 |
| 硬 `nodeAffinity` 致迁移失败案例；CPU 微码差异与旧模板 `terminationGracePeriodSeconds: 0` | Red Hat Solutions 7144611、BZ#1760028、BZ#1859235 |

> 📌 **版本差异**：`liveMigrationConfig` 在较新版本中从 `HyperConverged.spec.liveMigrationConfig` 迁移至 `spec.virtualization.liveMigrationConfig`；`bandwidthPerMigration` 默认值、`sriovLiveMigration` 特性开关、`runStrategy`/`evictionStrategy` 枚举与 `oc adm drain` 兼容性均随版本变化，**以随集群版本与 OpenShift Virtualization 官方手册为准**。本文所有 VM、命名空间、存储类、镜像与 must-gather 镜像名均为 `<...>` 占位符，不含真实主机名、账号或凭据。
