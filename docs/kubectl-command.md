# ① Kubernetes 总体架构与集群部署

> **本文是「Kubernetes 技术架构」系列的第 ① 篇**：不再按运维生命周期展开，而是按照官方文档的组件划分，从控制面、节点、插件、架构变种讲清 Kubernetes 如何组织，并给出 kubeadm 高可用部署主线，末尾附 kubectl 常用命令速查。
>
> 参考：[Kubernetes 架构](https://kubernetes.io/zh-cn/docs/concepts/architecture/) · [概述](https://kubernetes.io/zh-cn/docs/concepts/overview/) · [kubeadm 高可用集群](https://kubernetes.io/zh-cn/docs/setup/production-environment/tools/kubeadm/high-availability/) · [容器运行时](https://kubernetes.io/zh-cn/docs/setup/production-environment/container-runtimes/)
>
> 相关阅读：[② 节点与容器运行时](/k8s-inspection) · [③ 工作负载与调度](/k8s-business) · [④ 存储架构](/k8s-storage) · [⑤ 网络架构](/k8s-troubleshooting) · [⑥ 编排与自动化](/k8s-tuning) · [⑦ 可观测性与告警](/k8s-alerting)

---

## 1. 🧭 版本与依据边界

Kubernetes 每个小版本都会调整默认值、API 成熟度与命令行参数。本文以官方 v1.33 / v1.34 主线为准，只固化跨版本稳定的架构划分与官方明确写出的流程。

> ⚠️ 具体取值以**当前集群所部署版本的官方文档**为准。托管发行版（EKS、ACK、TKE、OpenShift 等）可能替换控制面托管方式、CNI、默认 CSI 与升级路径，不能直接把上游默认套到生产环境。

---

## 2. 🧩 总体架构：控制面 + 节点 + 插件

一次「创建 Deployment」的请求会穿过 API 入口、持久化、调度、控制器与节点运行时。理解这条链路，是后续各架构专题的前提。

```text
kubectl / SDK / Dashboard
        │
        ▼
kube-apiserver ──► etcd（唯一持久化状态）
        │
        ├──► kube-scheduler ──► 绑定 Pod 到 Node
        │
        └──► kube-controller-manager ──► 调谐 Deployment/ReplicaSet/Endpoint...
                    │
                    ▼
        Node：kubelet ──► CRI（containerd / CRI-O）──► 容器
              kube-proxy ──► Service 转发规则
              CNI 插件 ──► Pod 网络
```

| 层次 | 核心组件 | 架构职责 |
| :--- | :--- | :--- |
| 控制面 | kube-apiserver、etcd、kube-scheduler、kube-controller-manager、cloud-controller-manager | 全局决策、状态持久化、事件响应 |
| 节点 | kubelet、kube-proxy（可选）、容器运行时 | 维护 Pod 运行、提供服务转发与网络 |
| 插件 | DNS、Dashboard、监控、日志、CNI | 提供集群级功能，多位于 kube-system |

> 📌 官方架构图明确：每个节点运行 kube-proxy 以确保 Service API 可用；若网络插件自带等效的数据包转发实现，则节点可不运行 kube-proxy。

---

## 3. 🎛️ 控制面组件

| 组件 | 职责 | 高可用要点 |
| :--- | :--- | :--- |
| **kube-apiserver** | Kubernetes API 前端，处理所有请求，设计上可水平扩展 | 多实例 + 负载均衡；唯一与 etcd 直接交互的组件 |
| **etcd** | 一致且高可用的键值存储，保存全部集群数据 | 必须制定备份计划；奇数成员、quorum 写入 |
| **kube-scheduler** | 监视未指定节点的 Pod，选择运行节点 | 考虑资源需求、软硬件约束、亲和/反亲和、数据位置、工作负载干扰与期限 |
| **kube-controller-manager** | 运行控制器进程（Node、Job、EndpointSlice、ServiceAccount 等） | 逻辑上独立、同进程运行；可水平扩容 |
| **cloud-controller-manager** | 嵌入云平台特定控制逻辑（Node/Route/Service 控制器） | 仅运行云相关控制器；本地/裸金属环境可不部署 |

> 💡 控制器遵循「观察 → 比较 → 调谐」的闭环：不断把实际状态推向声明的期望状态，这是整个编排体系的底座（见 [⑥ 编排与自动化](/k8s-tuning)）。

---

## 4. 🖥️ 节点组件

- **kubelet**：在每个节点运行，接收 PodSpec，确保其中容器运行且健康；不管理非 Kubernetes 创建的容器。
- **kube-proxy（可选）**：维护节点网络规则，实现 Service 访问；依赖系统包过滤层，否则仅做流量转发。
- **容器运行时**：负责容器执行与生命周期，支持 containerd、CRI-O 及任何符合 CRI 的实现。

节点组件细节见 [② 节点与容器运行时架构](/k8s-inspection)。

---

## 5. 🧩 插件（Addons）

| 插件 | 作用 | 是否必需 |
| :--- | :--- | :--- |
| 集群 DNS（CoreDNS） | 为 Service 提供 DNS 记录，容器自动加入 DNS 搜索列表 | 几乎所有集群都需要 |
| Dashboard | 基于 Web 的通用管理界面 | 可选 |
| 容器资源监控 | 集中保存容器时序指标并提供浏览 | 生产强烈建议 |
| 集群层面日志 | 集中保存与检索容器日志 | 生产强烈建议 |
| 网络插件（CNI） | 为 Pod 分配 IP、实现 Pod 互通 | 必需 |

---

## 6. 🔀 架构变种

官方「架构变种」章节指出，核心组件一致，但部署与管理方式不同：

| 维度 | 选项 | 适用 |
| :--- | :--- | :--- |
| 控制面部署 | 传统（systemd）、静态 Pod（kubeadm）、自托管（Pod 管理）、托管服务 | 生产多用静态 Pod 或托管 |
| 工作负载放置 | 小集群控制面与负载混部；大集群专用控制面节点 | 生产建议隔离 |
| 集群管理工具 | kubeadm、kops、Kubespray | 按环境与团队选型 |
| 定制扩展 | 自定义调度器、CRD、API 聚合、cloud-controller-manager | 平台化需求 |

> 📌 生产集群通常将控制面节点与工作负载隔离，并通过污点（taint）避免普通 Pod 落到控制面节点。

---

## 7. ⚙️ 集群部署主线（kubeadm 高可用）

```bash
# 1) 所有节点：安装容器运行时与 kubeadm/kubelet/kubectl（版本对齐）
# 2) 首个控制面节点初始化（apiserver 广告地址为高可用 VIP）
kubeadm init --control-plane-endpoint "<VIP>:6443" --upload-certs --pod-network-cidr=<CIDR>

# 3) 配置 kubectl 凭据
mkdir -p $HOME/.kube && cp /etc/kubernetes/admin.conf $HOME/.kube/config

# 4) 安装 CNI 插件（按所选插件官方文档）
kubectl apply -f <cni-manifest>

# 5) 加入其余控制面节点与工作节点（token 与证书指纹按实际生成值替换）
kubeadm join <VIP>:6443 --token <token> --discovery-token-ca-cert-hash <hash> --control-plane
kubeadm join <VIP>:6443 --token <token> --discovery-token-ca-cert-hash <hash>

# 6) 验证控制面与节点
kubectl get nodes -o wide
kubectl get pods -n kube-system
```

> ⚠️ `<CIDR>`、`<VIP>`、`<token>`、`<hash>` 均为占位符，以实际规划与 `kubeadm init/join` 输出为准；生产必须部署奇数个控制面节点与 etcd 成员，并在变更前完成 etcd 备份。

---

## 8. 📋 附录：kubectl 常用命令速查

### 8.1 节点与工作负载

```bash
kubectl get nodes -o wide                 # 节点与 IP、系统信息
kubectl describe node <node>              # 节点详情与 Events
kubectl top nodes                         # 节点资源使用（需 metrics-server）
kubectl get pods -A                       # 全部命名空间 Pod
kubectl describe pod <pod> -n <ns>        # Pod 详情、Events、Conditions
kubectl logs -f <pod> -n <ns>             # 跟踪日志
kubectl logs <pod> -c <container> --previous  # 上一容器实例日志
```

### 8.2 资源运维

```bash
kubectl apply -f <manifest.yaml>          # 声明式创建/更新
kubectl get deploy,svc -n <ns> -o wide    # 查看工作负载与服务
kubectl scale deploy <name> --replicas=3  # 扩缩容
kubectl rollout history deploy <name>     # 发布历史
kubectl rollout undo deploy <name>        # 回滚
kubectl cordon <node> / kubectl drain <node> --ignore-daemonsets  # 节点维护
kubectl taint nodes <node> key=value:NoSchedule  # 设置污点
```

### 8.3 集群信息

```bash
kubectl cluster-info                      # 集群地址
kubectl config get-contexts               # 查看上下文
kubectl get events -A --sort-by=.lastTimestamp  # 全局事件
kubectl get --raw /readyz?verbose         # 控制面健康（替代已废弃的 get cs）
```

> 📌 `kubectl get componentstatuses`（`get cs`）自 v1.19 起已废弃，其结果不再可靠；控制面健康请用 `/readyz?verbose`。

---

## 🏭 9. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 控制面 | 单节点 kubeadm 即可 | 奇数控制面节点 + VIP + etcd 备份 |
| 工作负载放置 | 控制面可调度 | 控制面加污点隔离，专用节点 |
| 组件扩展 | 默认即可 | apiserver/scheduler 按负载水平扩展 |
| 变更 | 直接 apply | 清单入 Git，走 GitOps，先灰度后全量 |
| 凭据 | kubeconfig 本地 | 最小权限 RBAC + 审计日志 |

---

## 📚 参考来源

- Kubernetes 官方文档：[集群架构](https://kubernetes.io/zh-cn/docs/concepts/architecture/) · [概述](https://kubernetes.io/zh-cn/docs/concepts/overview/)
- [使用 kubeadm 创建高可用集群](https://kubernetes.io/zh-cn/docs/setup/production-environment/tools/kubeadm/high-availability/)
- [容器运行时](https://kubernetes.io/zh-cn/docs/setup/production-environment/container-runtimes/) · [kubectl 命令参考](https://kubernetes.io/zh-cn/docs/reference/kubectl/)

## 📝 整理说明

1. 按官方「集群架构」文档的组件划分重组：控制面 → 节点 → 插件 → 架构变种，与同分类 OpenStack / OpenShift 的架构专题样式一致。
2. 沿用历史 URL `/kubectl-command`，正文重写为架构专题第 ① 篇，原命令速查内容压缩为附录保留，避免死链与信息丢失。
3. 明确 `get cs` 已废弃、改用 `/readyz?verbose`，纠正过时巡检/排障口径。
4. 隐私处理：VIP、CIDR、token、hash 均为占位符，不含任何真实环境信息。
