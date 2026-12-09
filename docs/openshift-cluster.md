# ① OpenShift 总体架构与集群部署

> **本文是「OpenShift 技术架构」系列的第 ① 篇**：不再按运维生命周期展开，而是以 Red Hat 官方《Architecture》《Installing》文档的目录为参考，先讲清控制面、数据面、Operator 与不可变节点，再给出 IPI/UPI 部署主线与验收标准。
>
> 参考：[OpenShift Container Platform Architecture](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/architecture) · [Installing](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/installing) · [OpenShift Virtualization Architecture](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.17/html/virtualization/virt-architecture)
>
> 相关阅读：[② 节点与容器运行时](/openshift-business) · [③ 计算虚拟化](/openshift-daily-ops) · [④ 存储架构](/openshift-alerting) · [⑤ 网络架构](/openshift-troubleshooting) · [⑥ 编排与自动化](/openshift-tuning) · [⑦ 可观测性与告警](/openshift-inspection) · [专项：etcd 仲裁丢失](/openshift-fault-etcd-quorum)

---

## 1. 🧭 OpenShift 与上游 Kubernetes 的架构差异

OpenShift Container Platform 是红帽的企业级 Kubernetes 平台。官方《Architecture》把平台拆成控制面与数据面，并在 Kubernetes 之上叠加了以下能力：

| 层次 | 上游 Kubernetes | OpenShift 增强 |
| :--- | :--- | :--- |
| 节点 OS | 任意兼容 Linux | RHCOS 不可变操作系统 |
| 容器运行时 | containerd/CRI-O 等 | CRI-O 为默认运行时 |
| 安装 | kubeadm 等 | `openshift-install`、IPI/UPI |
| 平台升级 | 组件分散 | CVO + ClusterOperator 统一编排 |
| 节点配置 | 手工/配置管理 | MachineConfigPool + MCO |
| 安全 | RBAC/PSA | SCC 作为准入层 |
| 服务暴露 | Service/Ingress | Route + 内置 HAProxy Router |
| 镜像 | 外部 registry | 内置 registry + ImageStream/BuildConfig |
| Operator | OLM 可选 | OLM 内置，OLM v1 随版本演进 |
| 监控 | 自建 Prometheus | Cluster Monitoring Operator 内置 |

> 📌 版本边界：不同 OCP 4.x 小版本的 Operator、API 与默认组件会有变化；本文只写稳定架构，具体字段与命令以对应版本官方手册为准。

---

## 2. 🏗️ 控制面与数据面

```text
Control plane（通常 3 节点）
  ├── kube-apiserver
  ├── etcd
  ├── kube-scheduler
  ├── kube-controller-manager
  ├── Cluster Version Operator / ClusterOperators
  └── Machine API / MachineConfig Operator

Data plane（worker 节点）
  ├── kubelet
  ├── CRI-O
  ├── OVN-Kubernetes / OVS
  └── Pod / VirtualMachine workload
```

| 对象 | 作用 |
| :--- | :--- |
| etcd | 集群状态存储，仲裁丢失即写不可用 |
| kube-apiserver | 所有 API 入口 |
| ClusterOperator | 一个平台能力的生命周期状态 |
| CVO | 根据 ClusterVersion 协调各组件版本 |
| Machine API | 节点生命周期与弹性伸缩 |
| MachineConfigPool | 节点配置分组，驱动滚动更新 |

> ⚠️ 官方标准架构中控制面至少 3 节点以保证 etcd 仲裁。Hosted control planes 属于另一种解耦架构，本文不混用其命令与假设。

---

## 3. 📋 部署方式对比

| 方式 | 基础设施由谁创建 | 适用 |
| :--- | :--- | :--- |
| IPI（Installer-Provisioned Infrastructure） | 安装程序 | 云/虚拟化平台，自动化程度高 |
| UPI（User-Provisioned Infrastructure） | 用户先准备 | 裸金属、复杂网络、合规环境 |
| Assisted Installer | 辅助安装服务 | 边缘/小规模/简化流程 |
| Hosted control plane | 管理集群托管控制面 | 多集群与解耦场景，版本支持需核对 |

---

## 4. 🧾 install-config.yaml 骨架

```yaml
apiVersion: v1
baseDomain: example.com
compute:
  - name: worker
    replicas: 3
controlPlane:
  name: master
  replicas: 3
metadata:
  name: cluster-name
networking:
  clusterNetwork:
    - cidr: 10.128.0.0/14
      hostPrefix: 23
  serviceNetwork:
    - 172.30.0.0/16
  networkType: OVNKubernetes
platform:
  none: {}
pullSecret: '<从官方渠道获取的 pull secret>'
sshKey: '<公钥内容>'
```

> ⚠️ 示例网段使用 RFC 5737 / RFC 1918 文档地址与私有地址占位；生产网段必须按现场规划。安装目录、pull secret 与 SSH 私钥属于敏感材料，不提交到代码仓库。

---

## 5. 🚀 安装流程

```bash
# 0) 获取与版本匹配的 openshift-install / oc / pull secret / RHCOS 介质
openshift-install version

# 1) 生成 install-config.yaml（IPI）
openshift-install create install-config --dir <install_dir>

# 2) 需要自定义 manifest 时（UPI/特殊网络）
openshift-install create manifests --dir <install_dir>

# 3) 创建集群
openshift-install create cluster --dir <install_dir> --log-level=info

# 4) UPI 场景可单独等待 bootstrap 完成
openshift-install wait-for bootstrap-complete --dir <install_dir>

# 5) 保存 kubeconfig 并验证
export KUBECONFIG=<install_dir>/auth/kubeconfig
oc get clusterversion
```

> ⚠️ 安装目录产物不可在不同集群间复用；bootstrap 完成后应移除 bootstrap 资源。

---

## 6. 🔐 身份与入口

| 组件 | 作用 |
| :--- | :--- |
| OAuth / IdP | 对接企业身份源 |
| kubeadmin | 初始管理员，生产应尽快交由 IdP 管理 |
| API VIP / Ingress VIP | 控制面与路由入口 |
| Router | Route 的 HAProxy 实现 |
| internal registry | 镜像推送与拉取 |

```bash
# 安装后的入口检查
oc whoami --show-server
oc get co
oc get nodes
oc get mcp
oc get route -A
```

---

## 7. ✅ 架构验收清单

| 域 | 检查项 | 通过标准 |
| :--- | :--- | :--- |
| 版本 | `oc get clusterversion` | AVAILABLE=True / PROGRESSING=False |
| Operator | `oc get co` | 全部 AVAILABLE=True / DEGRADED=False |
| 节点 | `oc get nodes` | 全部 Ready |
| MCP | `oc get mcp` | UPDATED=True / UPDATING=False |
| 网络 | `oc get network.config` | 与规划一致 |
| 存储 | `oc get storageclass` | 默认存储类存在且可用 |
| 入口 | API / console / Route | 可达且证书有效 |

---

## 8. ⚠️ 常见坑

1. 把 OpenShift 当“装了 Operator 的裸 K8s”，忽略 RHCOS 与 MCO。
2. 安装目录、pull secret 或 kubeconfig 提交到仓库。
3. 控制面节点少于 3 台却按生产 HA 验收。
4. DNS、负载均衡或 VIP 配置错误，bootstrap 阶段反复失败。
5. 安装后不做等版本恢复验证。
6. 在不同小版本间直接复用 manifest 与配置片段。

---

## 9. 📚 官方依据

- [OpenShift Container Platform Architecture](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/architecture)
- [Installing OpenShift Container Platform](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/installing)
- [OpenShift Virtualization Architecture](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.17/html/virtualization/virt-architecture)
- [Backup and restore](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/backup_and_restore)

---

## 整理说明

本文由原“集群部署与架构指南”重组为**总体架构与集群部署**专题；保留 URL 以避免站内链接失效，内容改为按官方架构文档的控制面/数据面视角组织。
