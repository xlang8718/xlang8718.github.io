# OpenShift 故障专项：PVC 挂载失败、Pending 与 RWO 卷 Multi-Attach 死锁

> **本文是「OpenShift 典型故障专项」第 9 篇**，是 [④ 存储架构](/openshift-alerting) 中持久卷绑定与挂载链路的单场景深化。本文只讲一类高频且容易被误操作的故障：**Pod 卡在 `Pending` 或 `ContainerCreating`，PVC 停在 `Pending`/`Terminating`，事件里出现 `WaitForFirstConsumer`、`FailedAttachVolume`、`Multi-Attach error` 或 `FailedMount`**——多数情况不是「存储坏了」，而是绑定链路、调度约束或节点崩溃后的卷回收卡住。
>
> 官方依据：Kubernetes《Persistent Volumes》（静态/动态供给、一对一 ClaimRef 绑定、Storage Object in Use Protection、Retain/Delete/Recycle）、《Storage Classes》（`volumeBindingMode` 的 `Immediate` 与 `WaitForFirstConsumer`、`nodeName` 禁忌、默认类、`allowedTopologies`）、《VolumeAttachment》（`storage.k8s.io/v1` 的 `spec.attacher`/`nodeName`/`source.persistentVolumeName` 与 `status.attached`/`attachError`/`detachError`），Red Hat《Troubleshooting storage issues》（RWO Multi-Attach 恢复与强制删除 Pod）、《Configuring local storage with the hostpath provisioner》（`WaitForFirstConsumer` 与 StorageClass 参数不可改）。
>
> 相关阅读：[④ 存储架构](/openshift-alerting) · [⑤ 网络架构](/openshift-troubleshooting) · [专项：EgressIP 网关故障转移失败](/openshift-fault-egressip-gateway-ha)

---

## 1. 🎬 故障现场：Pod 卡住，事件里四种说法

```text
T+0    业务发布：StatefulSet 扩容或新 Pod 调度，Pod 长时间 Pending / ContainerCreating
T+2min oc describe pod 显示：
       pod has unbound immediate PersistentVolumeClaims
       Unable to attach or mount volumes: unmounted volumes=[data], ... timed out waiting for the condition
T+5min oc describe pvc 显示：
       Waiting for first consumer to be created before binding
       或 no persistent volumes available for this claim and no storage class is set
T+10min 节点此前发生过掉电/强制关机，另一事件出现：
       Multi-Attach error for volume "pvc-..." Volume is already used by pod(s) ...
T+20min 有人直接 oc delete pvc 试图重建 → 若回收策略为 Delete，后端卷被一并删除
```

先分清四个层次，**不同层次的处理动作完全不同**：

| 层次 | 典型事件关键字 | 卡在哪 | 是否一定是故障 |
| :--- | :--- | :--- | :--- |
| ① 绑定/供给 | `WaitForFirstConsumer` / `no storage class` / `failed to provision` | PVC → PV | 否：`WaitForFirstConsumer` 下无 Pod 引用时 Pending 属正常 |
| ② 调度 | `pod has unbound immediate PersistentVolumeClaims` / `node affinity conflict` | Pod → Node | Pod 调度不出去会连带 PVC 不绑定 |
| ③ 挂载/ attach | `FailedAttachVolume` / `Multi-Attach error` / `FailedMount` | VolumeAttachment / kubelet | 是：卷 attach、detach 或 mount 失败 |
| ④ 删除保护 | `Status: Terminating` + `kubernetes.io/pvc-protection` | PVC 删除 | 否：Pod 仍在使用时被保护，属正常机制 |

> ⚠️ **第一红线：删 PVC 之前必须看 `reclaimPolicy` 与是否有 Pod 正在使用**。动态置备的 PV 默认继承 StorageClass 的 `reclaimPolicy: Delete`，删除 PVC 会连带删除外部存储资产；StatefulSet 生成的 PVC 删除后可能重新创建出空卷。先取证，再决定修 StorageClass、修 CSI、修调度，还是最后才重建 PVC。

---

## 2. 🔬 机理：从 PVC 到容器内可写的完整链路

### 2.1 绑定阶段：PVC 与 PV 是一对一独占映射

Kubernetes 官方定义：PVC 是存储申请，PV 是集群中的存储资源；控制面控制循环寻找匹配的 PV 并通过双向 `ClaimRef` 绑定，**绑定是独占的一对一映射**。没有匹配卷时，PVC 会无限期保持未绑定，直到出现满足条件的卷。

- **静态供给**：管理员预先创建 PV，PVC 与 PV 须在容量、访问模式、卷模式、StorageClass、标签选择器与 PV 状态上全部匹配。PV 处于 `Released` 时不会自动回到 `Available`，需按 `Retain` 策略手工回收。
- **动态供给**：PVC 请求存在的 StorageClass，由 `provisioner` 调后端创建卷。**`storageClassName: ""` 表示关闭该 PVC 的动态供给**，只尝试绑定无类 PV；字段未设置才可能走默认 StorageClass。
- **默认类**：`storageclass.kubernetes.io/is-default-class` 标记默认类，官方建议集群只保留一个默认类；存在多个时新建的无类 PVC 会使用最近创建的默认类。
- **删除保护**：被 Pod 使用的 PVC 与已绑定 PVC 的 PV 受 `kubernetes.io/pvc-protection` / `kubernetes.io/pv-protection` finalizer 保护，删除会被推迟到不再被使用。

### 2.2 `volumeBindingMode`：Pending 最常见的「假故障」

| 模式 | 绑定/置备时机 | 适用场景 | 常见误判 |
| :--- | :--- | :--- | :--- |
| `Immediate`（未设置时的默认） | PVC 一经创建即绑定/置备 | 全局可访问的存储 | 拓扑受限后端可能把卷建在 A 区，Pod 却调度到 B 区，导致 Pod 不可调度 |
| `WaitForFirstConsumer` | 延迟到有 Pod 使用该 PVC 后，按 Pod 调度约束选择/创建卷 | 本地盘、可用区盘、HPP 本地存储 | 单独创建 PVC 时 Pending 属正常；Pod 也起不来时要查**调度**而非存储 |

> 📌 **官方禁忌**：使用 `WaitForFirstConsumer` 时，**不要在 Pod spec 中使用 `nodeName` 指定节点亲和性**——这会绕过调度器，PVC 会一直停在 `Pending`。应改用 `nodeSelector: kubernetes.io/hostname`。此外 `StorageClass` 创建后其 `parameters` 不可原地更新，改绑定模式通常要新建类并迁移 PVC。

### 2.3 Attach / Mount 阶段：VolumeAttachment 与 CSI 调用链

`VolumeAttachment`（`storage.k8s.io/v1`，**集群级对象、无命名空间**）记录「把指定卷挂接到指定节点」的意图：

- `spec.attacher`（CSI 驱动名）、`spec.nodeName`、`spec.source.persistentVolumeName`
- `status.attached`、`status.attachError`、`status.detachError`（由外部 attacher 写入）

调用链分工：

```text
external-provisioner → CreateVolume / DeleteVolume（置备）
external-attacher    → 监听 VolumeAttachment → ControllerPublishVolume / ControllerUnpublishVolume
kubelet              → NodeStageVolume / NodePublishVolume（节点侧格式化与挂载）
```

因此 `FailedAttachVolume` 与 `FailedMount` 指向不同环节：前者看 `VolumeAttachment` 与 CSI controller Pod、存储后端；后者看 kubelet、节点侧 CSI Node Pod、文件系统与网络连通性（如 NFS `mount.nfs: Connection timed out` 对应后端网络/存储可达性）。

### 2.4 RWO Multi-Attach 死锁：为什么会卡住

当节点崩溃或突然关机时，挂在该节点上的 `ReadWriteOnce`（RWO）卷预期应被卸载，以便新节点上的 Pod 挂载。但故障节点无法主动完成卸载，于是出现：

```text
Unable to attach or mount volumes: unmounted volumes=[<pvc-name>],
unattached volumes=[<pvc-name> ...]: timed out waiting for the condition
Multi-Attach error for volume "pvc-..." Volume is already used by pod(s) <old-pod>
```

Red Hat《Troubleshooting storage issues》给出两条官方路径：**改用 RWX 卷**（若后端支持）或**恢复/删除故障节点**；对不支持 RWX 的 RWO 存储，可按官方命令强制删除关机/崩溃节点上的旧 Pod：

```bash
oc delete pod <old_pod> --force=true --grace-period=0
```

官方说明该命令会在约六分钟后清掉卡在关机/崩溃节点上的卷占用；但**强制删除对有状态关键负载存在数据风险**，生产环境应优先恢复原节点或经存储管理员确认卷在后端已安全 detach 后再执行。

---

## 3. 🔎 六步取证：从事件到后端逐层缩小

### 第 1 步：同时看 Pod 与 PVC 事件（避免只看一半）

```bash
oc describe pod <pod-name> -n <namespace>
oc describe pvc <pvc-name> -n <namespace>
oc get events -n <namespace> --sort-by=.lastTimestamp | tail -n 60
```

判读：`WaitForFirstConsumer` → 转第 2 步查调度；`no storage class` / `failed to provision` → 转第 3 步；`FailedAttachVolume` / `Multi-Attach` → 转第 4 步；`FailedMount` → 转第 5 步。

### 第 2 步：核对 StorageClass 与 Pod 调度约束

```bash
oc get storageclass
oc get pvc <pvc-name> -n <namespace> -o jsonpath='{.spec.storageClassName}{"\n"}{.status.phase}{"\n"}'
oc get pod <pod-name> -n <namespace> -o wide
oc describe pod <pod-name> -n <namespace> | grep -iE 'nodeName|nodeSelector|Events|unbound|affinity|taint'
```

重点检查：类名是否拼错、是否误写 `storageClassName: ""`、默认类是否存在、`volumeBindingMode` 是否为 `WaitForFirstConsumer`、Pod 是否用了 `nodeName`（WFFC 禁忌）、节点资源/污点/亲和性是否让 Pod 无法调度。

### 第 3 步：静态 PV 匹配条件逐项对齐

```bash
oc get pv
oc describe pv <pv-name>
```

核对容量、accessModes、volumeMode、StorageClass、selector、状态（`Available` 而非 `Released`/`Failed`）。PV 处于 `Released` 时不要为了「让 PVC 绑上」直接抹 `claimRef`，先确认后端数据归属与回收策略。

### 第 4 步：查 VolumeAttachment 与 CSI 控制器

```bash
# VolumeAttachment 无命名空间，按 PV 名定位
oc get volumeattachments | grep <pv-name>
oc describe volumeattachment <attachment-name>
# 关注 status.attached、attachError、detachError、spec.nodeName

# 查看 CSI 控制器 Pod（按实际驱动命名空间与名称替换）
oc get pods -n <csi-namespace> | grep -iE 'controller|provisioner|attacher'
oc logs -n <csi-namespace> <csi-controller-pod> -c <csi-provisioner-container> --tail=200
oc logs -n <csi-namespace> <csi-controller-pod> -c <csi-attacher-container> --tail=200
```

日志出现 `quota exceeded` / `permission denied` / `invalid parameter` / `timeout`，说明已到后端容量、权限或网络层，继续改 PVC 无意义。

### 第 5 步：查节点侧 kubelet 与 CSI Node Pod

```bash
oc get pods -n <csi-namespace> -o wide | grep -i node
oc logs -n <csi-namespace> <csi-node-pod> -c <csi-driver-container> --tail=200
oc adm node-logs <node-name> --path=kubelet.log | tail -n 100
# 节点侧挂载点核对（在目标节点执行）
oc debug node/<node-name> -- chroot /host bash -c 'mount | grep <pvc-name>; ls -ld /var/lib/kubelet/pods/<pod-uid>/volumes'
```

`FailedMount` + `rpc error: code = DeadlineExceeded` / `mount.nfs: Connection timed out` 一类，重点查存储后端服务、存储网络与挂载选项（注意 `mountOptions` 不被校验，非法选项会导致 PV 挂载失败）。

### 第 6 步：确认是否为 Multi-Attach 与旧节点残留

```bash
oc get pods -o wide -A | grep <old-pod-name>
oc get nodes -o wide
oc describe volumeattachment <attachment-name> | grep -iE 'nodeName|attached|detachError'
```

若 `VolumeAttachment.spec.nodeName` 仍指向已宕机的旧节点、且旧 Pod 仍存在于该节点上，即命中 RWO 死锁路径。

---

## 4. 🛠️ 处置 SOP：按层选路，严禁跳过取证

### 场景 A：`WaitForFirstConsumer` 下的「假 Pending」

1. 确认该 PVC 引用的 Pod 是否已创建；没有 Pod 引用时 Pending 属预期，**不要删 PVC**。
2. 有 Pod 却仍 Pending 时，先修 Pod 调度：资源、节点选择器、污点容忍、亲和性、拓扑约束。
3. 若 Pod 用了 `nodeName`，改为 `nodeSelector: kubernetes.io/hostname`。
4. 监控告警需对「WFFC 且暂无消费者」的 PVC 排除，避免长期误报。

### 场景 B：StorageClass / 供给失败

1. 修正 PVC 的 `storageClassName` 拼写；已创建 PVC 的关键字段通常不可原地改，新建 PVC 并迁移引用更稳妥。
2. 确认默认 StorageClass 唯一；需要静态绑定无类 PV 时显式写 `storageClassName: ""`。
3. 恢复 CSI controller Pod，按第 4 步日志处理后端容量/权限/参数问题。
4. 访问模式按后端真实能力申请：块存储通常只支持 RWO/RWOP，不要向不支持 RWX 的后端申请 RWX。

### 场景 C：节点崩溃后的 RWO Multi-Attach

1. **优先恢复原节点**（能开机且存储已安全 detach 时），恢复后让 detach 流程自然完成。
2. 原节点不可恢复时，评估 RWX 替代方案；若后端不支持 RWX，按 Red Hat 官方流程在确认业务数据风险后强制删除旧 Pod：
   ```bash
   oc delete pod <old_pod> --force=true --grace-period=0
   ```
3. 等待 `VolumeAttachment` 的 `attached` 状态释放，再观察新 Pod 完成 Attach 与 Mount。
4. ⚠️ **不要手工编辑或删除 `VolumeAttachment` / 直接改 `claimRef` 绕过卸载**，这可能导致同一后端卷被双节点并发写入与数据损坏。

### 场景 D：PVC 卡在 `Terminating`

1. 查看 `oc describe pvc` 的 `Finalizers` 与 `Mounted By`；只要仍有 Pod 引用，`kubernetes.io/pvc-protection` 会阻止删除。
2. 确认业务已停止且 Pod 已正常终止后，保护 finalizer 会自动移除；**不要为加快删除手工摘除 finalizer**，除非已由存储管理员确认后端卷无残留占用且数据可弃。

### 恢复验证清单

- [ ] PVC `STATUS=Bound`，`VOLUME` 指向正确 PV，且 `CLAIM` 双向匹配
- [ ] Pod `Running`，`oc describe pod` 无 `FailedAttachVolume` / `FailedMount` 事件
- [ ] 应用写读验证通过（写入测试文件并跨 Pod 重挂确认持久化）
- [ ] `VolumeAttachment` 中无指向已下线节点的陈旧 `attached=true` 记录
- [ ] 若改过 StorageClass / 回收策略，已登记变更与数据备份位置

---

## 5. 🛡️ 预防、告警与 dev/prod 差异

| 维度 | dev / 测试环境 | prod 生产环境 |
| :--- | :--- | :--- |
| 绑定模式 | 默认即可 | 本地盘/可用区盘统一 `WaitForFirstConsumer`；网络盘按后端能力选 |
| 默认 StorageClass | 允许存在单一默认类 | 显式声明业务 StorageClass，避免误落到默认类；默认类只保留一个 |
| 访问模式 | 可试 RWX | 按后端能力逐类命名（通用块 / 高性能 SSD / 共享文件），不用一个默认类包打天下 |
| 回收策略 | `Delete` 便于清理 | 有状态关键数据用 `Retain`，删除 PVC 前须审批并确认备份 |
| 告警设计 | 长期 Pending 告警 | 区分「WFFC 无消费者」与「有 Pod 且 Pending > 阈值」；同时监控 `FailedAttachVolume` / `Multi-Attach` / `VolumeAttachment.detachError` |

**推荐告警项**（阈值以业务基线为准）：

1. PVC 存在消费者且 `Pending` 超过阈值（排除 WFFC 无消费者）。
2. `VolumeAttachment` 出现 `attachError` 或 `detachError`。
3. Pod 事件出现 `Multi-Attach error` 或 `FailedMount` 连续重试。
4. 节点 `NotReady` 超过阈值且其上存在 RWO 卷的 `VolumeAttachment`。

---

## 6. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □发布失败 □节点宕机触发
现象：□PVC Pending □Pod ContainerCreating □FailedAttachVolume □Multi-Attach □FailedMount □Terminating
命名空间 / Pod：____________   PVC：____________   PV：____________   StorageClass：____________
volumeBindingMode：□Immediate □WaitForFirstConsumer   reclaimPolicy：□Delete □Retain
事件原文摘录：____________________________________________________
CSI 驱动 / 控制器日志结论：□后端容量 □权限 □参数 □网络超时 □控制器异常
VolumeAttachment：spec.nodeName=________   status.attached=______   attachError/detachError=______
是否强制删除旧 Pod：□否 □是（审批人：______；原节点状态：______）
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
恢复验证：□PVC Bound □Pod Running □读写验证通过 □无陈旧 Attachment □备份/变更已登记
根因改进项 / 负责人 / 截止：________________________
```

---

## 7. 🕳️ 常见坑速查

1. **把 `WaitForFirstConsumer` 的 Pending 当存储故障**：无 Pod 引用时属正常，delete 重建毫无意义。
2. **WFFC 模式下在 Pod 里写 `nodeName`**：绕过调度器，PVC 永远 Pending；应改用 `nodeSelector: kubernetes.io/hostname`。
3. **不区分 `storageClassName` 未设置与 `""`**：未设置可能使用默认类，`""` 明确关闭动态供给。
4. **直接删 PVC 试图「重置」**：`Delete` 回收策略会连后端资产一起删除，StatefulSet 可能重建空卷。
5. **只盯 Pod 事件不看 PVC 与 VolumeAttachment**：三者分处绑定、attach、mount 不同环节。
6. **对 RWO Multi-Attach 手工删 VolumeAttachment 或改 `claimRef`**：可能引发双节点并发写入与数据损坏。
7. **强制删除旧 Pod 当作常规操作**：仅适用于关机/崩溃节点，且需评估有状态负载数据风险。
8. **多处默认 StorageClass**：新建无类 PVC 会落到最近创建的默认类，容易产生「卷建错地方」。
9. **StorageClass `parameters` 想原地改**：创建后不可更新，需新建类并迁移。
10. **非法 `mountOptions` 未校验**：StorageClass/PV 创建时不报错，到挂载阶段才失败。

---

## 8. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| PV/PVC 一对一 ClaimRef 绑定、`storageClassName: ""` 关闭动态供给、finalizer 删除保护、Retain/Delete/Recycle | Kubernetes《Persistent Volumes》 |
| `volumeBindingMode` 默认 `Immediate`；`WaitForFirstConsumer` 语义与 `nodeName` 禁忌；默认类、参数不可变 | Kubernetes《Storage Classes》 |
| `VolumeAttachment` 字段与 `attachError`/`detachError` 由 external-attacher 写入 | Kubernetes《VolumeAttachment》API 参考 |
| RWO Multi-Attach 恢复：RWX 替代或恢复/删除故障节点；`oc delete pod <old_pod> --force=true --grace-period=0` | Red Hat《Troubleshooting storage issues》 |
| 本地存储 StorageClass 须用 `WaitForFirstConsumer`；StorageClass 参数创建后不可更新 | Red Hat《Using hostpath provisioner to configure local storage》 |

> 📌 **版本差异**：CSI sidecar 容器名、`VolumeAttachment.status.attachError.errorCode` 等 Beta 字段、各存储后端对 RWX/WFFC 的支持范围、以及强制删除 Pod 后卷释放的等待时间均随版本与驱动变化，**以随集群版本与 CSI 驱动官方手册为准**。本文所有 PVC/PV/节点/命名空间名均为 `<...>` 占位符，不含真实主机名、账号或凭据。
