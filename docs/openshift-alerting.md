# ④ OpenShift 存储架构

> **本文是「OpenShift 技术架构」系列的第 ④ 篇**：以 Red Hat 官方《Storage》文档的目录为线索，讲清临时存储与持久存储、PV/PVC/StorageClass、CSI、动态置备、访问模式与卷模式，以及 OpenShift Virtualization 对 DataVolume/PVC 的特殊要求。
>
> 参考：[Storage Overview](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.7/html-single/storage/storage) · [Understanding persistent storage](https://docs.redhat.com/it/documentation/openshift_container_platform/4.2/pdf/storage/index) · [OpenShift Virtualization Storage](https://docs.redhat.com/en/documentation/openshift_container_platform/4.14/html/virtualization/storage)
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [③ 计算虚拟化](/openshift-daily-ops) · [⑤ 网络架构](/openshift-troubleshooting) · [⑥ 编排与自动化](/openshift-tuning) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🧭 两类存储：临时与持久

| 类型 | 生命周期 | 典型用途 | 风险 |
| :--- | :--- | :--- | :--- |
| 临时存储 | 不超过 Pod 生命周期 | 缓存、scratch、日志 | 节点磁盘被写满会触发驱除 |
| 持久存储 | 独立于 Pod | 数据库、消息队列、VM 磁盘 | 数据丢失或不可挂载 |

```text
Pod
 ├── emptyDir / 可写层 / 日志（临时）
 └── PVC → PV → CSI driver → 后端存储（持久）
```

> ⚠️ 官方明确：临时本地存储没有性能 SLA，节点被写满会导致 Pod 被驱除；持久存储的高可用由底层存储提供，OpenShift 不替后端做 HA。

---

## 2. 🧩 PV / PVC / StorageClass

| 对象 | 角色 |
| :--- | :--- |
| PV | 集群中的存储资源，静态或动态创建 |
| PVC | 用户对存储的声明，绑定到单个命名空间 |
| StorageClass | 描述存储类别与动态置备器 |
| CSI driver | 连接 Kubernetes 与后端存储 |
| provisioner | 按 PVC 创建 PV |

```text
PVC（namespace 内）
   → StorageClass
      → CSI provisioner
         → 后端创建卷
            → PV 对象
               → PVC/PV 绑定
                  → Pod 挂载
```

```bash
# 常用视图
oc get sc
oc get pv
oc get pvc -A
oc describe pvc <pvc> -n <project>
```

---

## 3. 📐 访问模式与卷模式

| 访问模式 | 含义 |
| :--- | :--- |
| RWO | 单节点读写 |
| ROX | 多节点只读 |
| RWX | 多节点读写，需后端支持 |

| 卷模式 | 含义 |
| :--- | :--- |
| Filesystem | 卷内是文件系统，Pod 看到挂载目录 |
| Block | 原始块设备，适合数据库/VM 磁盘 |

> ⚠️ RWX 不是所有 CSI 驱动都支持；RWO 卷通常限制实时迁移。OpenShift 官方文档明确：块模式比文件系统模式少一层文件系统与镜像文件开销，VM 磁盘性能更好。

---

## 4. ⚙️ 动态置备与 CSI

| 方式 | 说明 |
| :--- | :--- |
| 静态置备 | 管理员预先创建 PV，适合固定容量场景 |
| 动态置备 | PVC 通过 StorageClass 按需创建 PV |
| CSI | 标准插件接口，屏蔽后端差异 |
| 本地存储 | 低延迟但受节点故障影响，需 HPP/Local Storage Operator |

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data
spec:
  accessModes:
    - ReadWriteOnce
  volumeMode: Filesystem
  resources:
    requests:
      storage: 20Gi
  storageClassName: <storage_class_name>
```

> 📌 PV 与 PVC 的绑定是一对一；绑定后 PV 被限制在声明所在命名空间。存储对象使用中保护默认启用，可避免删除正在使用的 PVC/PV 导致数据丢失。

---

## 5. 🖥️ 虚拟化场景的存储

| 对象/参数 | 作用 |
| :--- | :--- |
| DataVolume | CDI 编排镜像导入/上传/克隆到 PVC |
| boot source | 系统定义的启动源或自定义数据源 |
| filesystemOverhead | HCO 为文件系统元数据预留空间 |
| HPP | 本地 hostpath 供给器，适合特定本地盘场景 |
| Containerized Data Importer | 导入 QCOW2/RAW/ISO 等格式 |

```bash
# 虚拟化存储视图
oc get hco kubevirt-hyperconverged -n openshift-cnv -o yaml
oc get cdiconfig -o yaml
oc get datavolume -A
oc get pvc -A | grep -i vm
```

> ⚠️ Filesystem 模式 PVC 必须为 VM 磁盘文件与元数据预留空间；具体预留比例与是否可覆盖以当前版本 HCO/CDI 手册为准。

---

## 6. 🧭 容量与故障域设计

| 维度 | 建议 |
| :--- | :--- |
| StorageClass | 区分 performance / standard / backup 类别 |
| 访问模式 | 按业务真实共享需求选择，不默认 RWX |
|  Topology | 与拓扑约束配合，避免跨区访问延迟 |
| 备份 | 卷快照与异地备份分开设计 |
| 回收策略 | 明确 `Delete` 与 `Retain` 的数据语义 |
| 加密 | 静态加密与密钥管理纳入设计 |
| 配额 | 用 ResourceQuota 限制项目 PVC 总量 |

---

## 7. ⚠️ 常见坑

1. PVC 一直 Pending 却只看 PVC，不看 StorageClass 与 provisioner 事件。
2. 把 RWO 当 RWX 用，导致多 Pod 无法同时挂载。
3. 在不支持快照的后端创建 VolumeSnapshot。
4. VM 使用 Filesystem 模式 PVC 却未考虑元数据开销。
5. 默认 StorageClass 指向本地盘，节点故障后无法迁移。
6. 删除 PVC 后误以为后端数据一定可恢复。

---

## 8. 📚 官方依据

- [Storage Overview](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.7/html-single/storage/storage)
- [Understanding persistent storage](https://docs.redhat.com/it/documentation/openshift_container_platform/4.2/pdf/storage/index)
- [OpenShift Virtualization Storage](https://docs.redhat.com/en/documentation/openshift_container_platform/4.14/html/virtualization/storage)
- [Configuring persistent storage](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/storage)

---

## 整理说明

本文由原“④ 监控告警建设”重组为**存储架构**专题；保留 URL 以避免站内链接失效，内容改为围绕临时/持久存储、PV/PVC/StorageClass、CSI、访问模式与 VM 存储展开。
