# ④ 存储架构

> **本文是「Kubernetes 技术架构」系列的第 ④ 篇**：按官方文档的「存储（Storage）」划分，讲清 Volume、PV/PVC、StorageClass 与 CSI 驱动如何构成从「存储请求」到「容器挂载」的完整链路，并补充卷扩容、快照与 StatefulSet 存储要点。
>
> 参考：[存储](https://kubernetes.io/zh-cn/docs/concepts/storage/) · [持久卷](https://kubernetes.io/zh-cn/docs/concepts/storage/persistent-volumes/) · [存储类](https://kubernetes.io/zh-cn/docs/concepts/storage/storage-classes/) · [CSI 驱动](https://kubernetes.io/zh-cn/docs/concepts/storage/volumes/#csi)
>
> 相关阅读：[① 总体架构与集群部署](/kubectl-command) · [② 节点与容器运行时](/k8s-inspection) · [③ 工作负载与调度](/k8s-business) · [⑤ 网络架构](/k8s-troubleshooting) · [⑥ 编排与自动化](/k8s-tuning) · [⑦ 可观测性与告警](/k8s-alerting)

---

## 1. 🧭 版本与依据边界

存储层的核心对象（PV/PVC/SC）跨版本稳定，但 CSI 外部组件、卷插件参数与 `ReadWriteOncePod` 等访问模式随版本演进。本文以官方 v1.33 / v1.34 主线为准。

> ⚠️ 存储后端参数（provisioner 名称、参数键、拓扑键）以**对应 CSI 驱动与 Kubernetes 版本的官方文档**为准，禁止跨版本照抄。

---

## 2. 🧩 存储架构总览：三层抽象

Kubernetes 把「存储资源」抽象为三层，把「使用存储」与「提供存储」解耦：

```text
管理员：StorageClass（模板）+ CSI 驱动（后端）
                │ 动态制备
                ▼
           PersistentVolume（集群级资源）
                │ 绑定
                ▼
用户：   PersistentVolumeClaim（命名空间级请求）
                │ 挂载
                ▼
           Pod.spec.volumes ──► 容器内路径
```

| 对象 | 作用域 | 职责 | 类比 |
| :--- | :--- | :--- | :--- |
| **Volume** | Pod | 容器可访问的存储目录，生命周期与 Pod 相关 | 挂载点 |
| **PV** | 集群级 | 集群中的一块存储，独立于 Pod 生命周期 | 存储资源 |
| **PVC** | 命名空间级 | 用户对存储的请求，消耗 PV | 需求单 |
| **StorageClass** | 集群级 | 描述存储「类」，驱动动态制备 PV | PV 模板 |

---

## 3. 💾 PV 与 PVC 绑定机制

### 3.1 关键字段

| 对象 | 字段 | 说明 |
| :--- | :--- | :--- |
| PV | `capacity.storage` | 存储容量 |
| PV | `accessModes` | 访问模式（见下表） |
| PV | `persistentVolumeReclaimPolicy` | 回收策略：Retain / Delete / Recycle |
| PVC | `resources.requests.storage` | 请求的最小容量 |
| PVC | `storageClassName` | 指定绑定的 StorageClass |
| PVC | `volumeMode` | Filesystem（默认）或 Block |

### 3.2 访问模式

| 模式 | 缩写 | 含义 |
| :--- | :--- | :--- |
| ReadWriteOnce | RWO | 单节点可读写 |
| ReadOnlyMany | ROX | 多节点只读 |
| ReadWriteMany | RWX | 多节点读写 |
| ReadWriteOncePod | RWOP | 单 Pod 读写（较新版本支持） |

> ⚠️ **访问模式是「节点」维度而非「Pod」维度**（RWOP 除外）：RWO 允许同一节点上多个 Pod 挂载。多节点共享写需 RWX 后端（如 NFS、CephFS），并非所有 CSI 驱动都支持。

### 3.3 静态与动态制备

- **静态模式**：管理员预建 PV → 用户建 PVC → 控制面按容量/访问模式/SC 绑定。
- **动态模式**：PVC 指定 StorageClass → provisioner 自动创建 PV 并绑定。生产推荐动态制备。

---

## 4. 🏗️ StorageClass 与 CSI 架构

### 4.1 StorageClass 关键字段

| 字段 | 作用 |
| :--- | :--- |
| `provisioner` | 决定用哪个卷插件制备 PV（如 CSI 驱动名） |
| `parameters` | 传给后端存储的特定参数 |
| `reclaimPolicy` | 动态创建 PV 的回收策略（默认 Delete） |
| `allowVolumeExpansion` | 是否允许卷扩容 |
| `volumeBindingMode` | Immediate / WaitForFirstConsumer（拓扑感知） |
| `allowedTopologies` | 限制制备拓扑 |

> 📌 `volumeBindingMode: WaitForFirstConsumer` 会延迟到 Pod 调度后才制备卷，让存储落在与 Pod 同一拓扑域，是多可用区集群的关键设置。

### 4.2 CSI 驱动组件

```text
control-plane：
  external-provisioner ──► 创建/删除卷
  external-attacher    ──► ControllerPublish（挂载到节点）
  external-resizer     ──► 扩容
  external-snapshotter ──► 快照
        │ 调用 CSI 控制器服务
        ▼
  CSI Controller（StatefulSet/Deployment）

每节点：
  node-driver-registrar + CSI Node（DaemonSet）
        │ NodePublishVolume
        ▼
  卷挂载到 kubelet 管理的目录
```

| 组件 | 部署形态 | 职责 |
| :--- | :--- | :--- |
| CSI Controller | Deployment / StatefulSet | 卷的创建、删除、快照、扩容、attach |
| CSI Node | DaemonSet | 节点上格式化与挂载卷 |
| external-* sidecar | 与控制面组件同 Pod | 把 Kubernetes API 事件转成 CSI 调用 |

> ⚠️ 自 in-tree 存储插件迁移到 CSI 后，新存储能力优先在 CSI 驱动实现；in-tree 插件已进入弃用/移除通道，新集群不应依赖。

---

## 5. 🔄 卷生命周期与运维

### 5.1 挂载链路

一次 Pod 使用 PVC 的完整流程：**制备（Provision）→ 附着（Attach）→ 挂载（Mount）**，任一环节失败都会让 Pod 卡在 `ContainerCreating`。

### 5.2 扩容与快照

- **卷扩容**：SC 设 `allowVolumeExpansion: true` 后修改 PVC `resources.requests.storage`；文件系统扩容由 kubelet/CSI 完成。
- **卷快照**：通过 `VolumeSnapshot` / `VolumeSnapshotClass` / `VolumeSnapshotContent` 创建，需 CSI 驱动支持。

### 5.3 StatefulSet 存储

StatefulSet 通过 `volumeClaimTemplates` 为每个副本生成独立 PVC， Pod 重建后仍绑定原卷，适合数据库等有状态应用。

### 5.4 常用命令

```bash
kubectl get pv                              # 查看 PV 及绑定状态
kubectl get pvc -n <ns>                     # 查看 PVC（Bound / Pending）
kubectl describe pvc <pvc> -n <ns>          # 定位制备/绑定失败原因
kubectl get storageclass                    # 查看 StorageClass
kubectl patch pvc <pvc> -n <ns> -p '{"spec":{"resources":{"requests":{"storage":"20Gi"}}}}'  # 扩容示例
```

---

## 6. 🔍 存储排障主线

1. **看 PVC**：状态 `Pending` 时 `describe` 看 Events（无匹配 PV、SC 不存在、制备失败）。
2. **看 PV**：是否被其他 PVC 占用、回收策略、访问模式是否匹配。
3. **看 SC**：provisioner 是否存在、参数是否正确、`volumeBindingMode`。
4. **看 CSI 驱动**：controller / node Pod 是否健康，日志中的 CSI 错误。
5. **看节点**：卷是否成功 attach 到目标节点、挂载路径是否存在。
6. **看拓扑**：多可用区场景是否因拓扑约束导致制备到错误区域。

> 💡 PVC 长时间 Pending 的常见原因：没有默认 StorageClass、请求容量超过后端上限、访问模式后端不支持、拓扑约束无法满足。

---

## 🏭 7. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 制备方式 | 静态 PV / hostPath 快速验证 | 动态制备 + 可靠 CSI 驱动 |
| 回收策略 | Delete 即可 | 重要数据用 Retain，避免误删 |
| 绑定模式 | Immediate | WaitForFirstConsumer（多可用区） |
| 容量规划 | 按需 | 配额 + 容量监控 + 扩容预案 |
| 快照 | 可不配 | 定期快照 + 恢复演练 |
| 有状态 | 单副本 | StatefulSet + 独立 PVC + 反亲和 |

---

## 📚 参考来源

- Kubernetes 官方文档：[存储](https://kubernetes.io/zh-cn/docs/concepts/storage/) · [持久卷](https://kubernetes.io/zh-cn/docs/concepts/storage/persistent-volumes/)
- [存储类](https://kubernetes.io/zh-cn/docs/concepts/storage/storage-classes/) · [卷快照](https://kubernetes.io/zh-cn/docs/concepts/storage/volume-snapshots/)
- [CSI 驱动](https://kubernetes.io/zh-cn/docs/concepts/storage/volumes/#csi) · [动态卷制备](https://kubernetes.io/zh-cn/docs/concepts/storage/dynamic-provisioning/)

## 📝 整理说明

1. 按官方「存储」架构划分重组：Volume / PV / PVC / SC 三层抽象 → CSI 组件 → 生命周期 → 运维排障，与同分类架构专题样式一致。
2. 沿用历史 URL `/k8s-storage`，正文扩展为架构专题第 ④ 篇，保留原 PV/PVC/SC 核心概念并补充 CSI、扩容、快照、拓扑。
3. 修正易错点：RWO 是节点维度而非 Pod 维度、扩容需 `allowVolumeExpansion`、in-tree 插件已弃用、`WaitForFirstConsumer` 的拓扑意义。
4. 隐私处理：命名空间、PVC 名、容量与镜像域名均为示例/占位符，不含真实环境信息。
