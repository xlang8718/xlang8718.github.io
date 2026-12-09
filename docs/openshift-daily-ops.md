# ③ OpenShift 计算虚拟化架构

> **本文是「OpenShift 技术架构」系列的第 ③ 篇**：基于 Red Hat 官方《OpenShift Virtualization Architecture》与存储/网络文档，讲清 HCO、KubeVirt、CDI、virt-controller、virt-handler、virt-launcher 的关系，以及 VM 如何以 Pod 形式运行、镜像如何进入 PVC、迁移为何受存储模式限制。
>
> 参考：[OpenShift Virtualization Architecture](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.17/html/virtualization/virt-architecture) · [OpenShift Virtualization Storage](https://docs.redhat.com/en/documentation/openshift_container_platform/4.14/html/virtualization/storage) · [Importing virtual machines](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.10/html/virtualization/importing-virtual-machines)
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [④ 存储架构](/openshift-alerting) · [⑤ 网络架构](/openshift-troubleshooting) · [⑥ 编排与自动化](/openshift-tuning) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🧭 OpenShift Virtualization 的定位

OpenShift Virtualization 基于 KubeVirt，把传统虚拟机作为 Kubernetes 工作负载来管理。它不是另起一套虚拟化平台，而是让 VM 与容器共享：

- API 与 RBAC。
- 调度器与命名空间。
- 网络与存储抽象。
- 监控、日志与 Operator 生命周期。

> ⚠️ 版本边界：不同 OCP / OpenShift Virtualization 版本的 CRD、Operator 名称与能力状态不同，生产以对应版本官方手册为准。

---

## 2. 🧩 组件架构

```text
HyperConverged CR（单一入口）
        │
        ▼
hco-operator
   ├── KubeVirt CR → virt-operator
   │                    ├── virt-api
   │                    ├── virt-controller
   │                    └── virt-handler
   ├── CDI CR → cdi-operator
   │              ├── cdi-apiserver
   │              ├── cdi-controller
   │              └── cdi-uploadproxy
   ├── SSP CR → 调度/扩展/性能配置
   ├── NetworkAddonsConfig → 网络插件
   └── Hostpath Provisioner（可选）
```

| 组件 | 官方职责 |
| :--- | :--- |
| HCO | 部署与管理虚拟化及其 helper operator 的单一入口 |
| KubeVirt / virt-operator | 管理 KubeVirt 控制面组件 |
| virt-api | VirtualMachine / VirtualMachineInstance API |
| virt-controller | 把 VM CR 转成 VMI 与 Pod |
| virt-handler | 节点本地代理，管理 VM 生命周期 |
| CDI | 镜像导入、上传、克隆到 PVC |
| SSP | 调度、扩展与性能相关配置 |
| HPP | 本地 hostpath 存储供给器 |

---

## 3. 🖥️ VM 如何以 Pod 运行

```text
VirtualMachine（持久对象）
   │
   ▼
VirtualMachineInstance（一次运行实例）
   │
   ▼
virt-launcher Pod
   ├── libvirt（session mode，非 root）
   ├── QEMU/KVM 进程
   └── VM 磁盘 PVC / 网络接口
```

| 对象 | 含义 |
| :--- | :--- |
| VirtualMachine | 声明式 VM 资源，可启停 |
| VirtualMachineInstance | 某次运行中的 VM 实例 |
| virt-launcher | 承载 libvirt/QEMU 的 Pod |
| DataVolume | CDI 提供的导入/上传/克隆对象 |
| PVC | VM 磁盘的实际存储声明 |

> 📌 官方文档明确：VM 工作负载运行在非特权 Pod 中；`virt-launcher` 以 session mode 运行 libvirt，只接受同 UID 客户端连接，符合最小权限原则。

---

## 4. 💽 磁盘导入与 DataVolume

```text
HTTP / Registry / Upload / Clone
        │
        ▼
DataVolume（CDI CR）
        │
        ├── 创建/绑定 PVC
        ├── 导入 RAW/QCOW2/ISO 等格式
        └── 导入完成后允许 VM 启动
```

| 数据源 | 说明 |
| :--- | :--- |
| HTTP/HTTPS | URL 拉取镜像 |
| container registry | 容器磁盘镜像 |
| upload | 本地上传 |
| clone | 从现有 PVC/DataVolume 克隆 |

```bash
# 常见视图
oc get hyperconverged -n openshift-cnv
oc get kubevirt -n openshift-cnv
oc get cdiconfig
oc get datavolume -A
oc get vm -A
oc get vmi -A
```

> ⚠️ Filesystem 模式的 PVC 需要为文件系统元数据预留空间；官方默认预留比例曾为 5.5%，具体以当前版本 HCO/CDI 文档为准。块模式通常比文件系统模式少一层开销。

---

## 5. 🌐 虚拟机网络

| 模式 | 适用场景 |
| :--- | :--- |
| masquerade | Pod 网络 NAT，适合默认连通 |
| bridge | VM 直接接入 Pod 网络二层域 |
| SR-IOV | 高性能直通 |
| Multus + NetworkAttachmentDefinition | 多网络接口 |
| Linux bridge / OVN 本地网桥 | 节点内/特定拓扑 |

```bash
# 网络视图
oc get net-attach-def -A
oc get vm <vm> -o yaml | grep -A5 interfaces
virtctl console <vm>
virtctl vnc <vm>
```

---

## 6. 🔄 实时迁移与驱避策略

| 条件 | 影响 |
| :--- | :--- |
| RWO 卷 | 官方通常不支持实时迁移 |
| GPU/PCI passthrough | 通常不支持实时迁移 |
| `evictionStrategy: LiveMigrate` | 节点维护时尝试迁移 |
| `evictionStrategy: None` | 节点重启时 VM 断电，适合不支持迁移的场景 |
| 目标节点容量/网络 | 迁移是否可完成 |

> ⚠️ 官方明确：使用 RWO 卷或直通设备时不能实时迁移，应将 `evictionStrategy` 设为 `None`，否则节点排空可能卡住。

---

## 7. ⚠️ 常见坑

1. 把 VM 当容器调度，忽略 PVC 与 DataVolume 状态。
2. 使用 RWO 卷却配置 LiveMigrate。
3. 忽略 CDI scratch space 与导入格式兼容性。
4. 多网络场景下未核对 Multus/NAD。
5. 在 OpenShift Virtualization 上套用纯 KubeVirt 的版本假设。
6. 把 `virtctl` 当作集群管理 CLI，替代 `oc`。

---

## 8. 📚 官方依据

- [OpenShift Virtualization Architecture](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.17/html/virtualization/virt-architecture)
- [OpenShift Virtualization Storage](https://docs.redhat.com/en/documentation/openshift_container_platform/4.14/html/virtualization/storage)
- [Importing virtual machines](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.10/html/virtualization/importing-virtual-machines)
- [OpenShift Dedicated Virtualization](https://docs.redhat.com/en/documentation/openshift_dedicated/4/pdf/virtualization/openshift_dedicated-4-virtualization-en-us.pdf)

---

## 整理说明

本文由原“③ 日常操作速查”重组为**计算虚拟化架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 HCO/KubeVirt/CDI、VM-as-Pod、DataVolume、网络与迁移约束展开。
