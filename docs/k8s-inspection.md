# ② 节点与容器运行时架构

> **本文是「Kubernetes 技术架构」系列的第 ② 篇**：按官方文档的「节点（Node）」与「容器运行时」划分，讲清节点对象、kubelet、CRI 运行时、kube-proxy 与节点级资源治理如何协同，并给出节点层排障主线。
>
> 参考：[节点](https://kubernetes.io/zh-cn/docs/concepts/architecture/nodes/) · [节点与控制面之间的通信](https://kubernetes.io/zh-cn/docs/concepts/architecture/control-plane-node-communication/) · [容器运行时](https://kubernetes.io/zh-cn/docs/setup/production-environment/container-runtimes/) · [管理节点资源的保留](https://kubernetes.io/zh-cn/docs/tasks/administer-cluster/reserve-compute-resources/)
>
> 相关阅读：[① 总体架构与集群部署](/kubectl-command) · [③ 工作负载与调度](/k8s-business) · [④ 存储架构](/k8s-storage) · [⑤ 网络架构](/k8s-troubleshooting) · [⑦ 可观测性与告警](/k8s-alerting)

---

## 1. 🧭 版本与依据边界

节点与运行时层横跨操作系统、CRI 与 kubelet，不同版本在 cgroup v1/v2、CRI 接口与驱逐默认值上差异明显。本文以官方 v1.33 / v1.34 主线为准，只固化跨版本稳定的架构与机制。

> ⚠️ 容器运行时的安装步骤、cgroup 驱动选择以**对应操作系统与 Kubernetes 版本的官方手册**为准；托管集群的节点运行时由云厂商托管，通常不可直接修改。

---

## 2. 🖥️ 节点（Node）对象架构

官方文档把节点定义为集群中的工作机器，可是一台物理机或虚拟机。节点由控制面管理，Pod 在其上运行。

| 节点状态字段 | 含义 | 关注点 |
| :--- | :--- | :--- |
| **Conditions** | Ready / MemoryPressure / DiskPressure / PIDPressure 等 | Ready=False 时节点不可调度新 Pod |
| **Addresses** | HostName、ExternalIP、InternalIP | 控制面依据 InternalIP 与节点通信 |
| **Capacity / Allocatable** | 节点总资源与可分配给 Pod 的资源 | Allocatable = Capacity − 系统预留 − 驱逐阈值 |
| **Info** | 内核版本、容器运行时版本、OS 镜像 | 核对运行时与 kubelet 版本兼容 |

```bash
kubectl describe node <node>            # 查看 Conditions、Allocatable、Events
kubectl get node <node> -o jsonpath='{.status.allocatable}'
kubectl top node <node>                 # 实时用量（需 metrics-server）
```

> 📌 节点状态由 kubelet 定期上报；控制面通过 Lease 对象判断节点心跳，`node-monitor-grace-period` 等参数决定 NotReady 判定时机。

---

## 3. ⚙️ kubelet 架构

kubelet 是节点上最核心的代理，接收一组 PodSpec，确保其中容器处于运行且健康状态；它**不管理非 Kubernetes 创建的容器**。

| 职责 | 机制 | 说明 |
| :--- | :--- | :--- |
| Pod 同步 | 通过 apiserver / 静态 Pod 目录获取 PodSpec | 静态 Pod 由 kubelet 直接管理，常用于控制面组件 |
| 容器生命周期 | 经 CRI 调用运行时创建/销毁容器 | 不 docker 直连，统一走 CRI |
| 探针执行 | liveness / readiness / startup 探针 | 失败触发重启或摘除端点 |
| 资源管理 | cgroup 限额、CPU/内存 QoS、设备插件 | 与 cgroup v2 层级强相关 |
| 状态上报 | 更新 Node/Pod Status、Lease、事件 | 是控制面感知节点的唯一通道 |

```bash
systemctl status kubelet                 # kubelet 服务状态
journalctl -u kubelet -f                 # 实时日志（节点上执行）
```

---

## 4. 📦 容器运行时与 CRI

Kubernetes 通过 **CRI（Container Runtime Interface）** 与运行时解耦，官方支持的典型实现包括 containerd、CRI-O 以及任何符合 CRI 的实现。

```text
kubelet ──CRI(gRPC)──► containerd / CRI-O ──► runc ──► 容器进程
                          │
                          └──► CNI（网络）/ CSI（存储）
```

| 组件 | 职责 | 生产要点 |
| :--- | :--- | :--- |
| **containerd / CRI-O** | 镜像拉取、容器生命周期、CRI 服务 | 版本须与 Kubernetes 兼容矩阵匹配 |
| **runc / OCI** | 按 OCI 规范创建容器进程 | 底层运行与 namespace/cgroup 隔离 |
| **CNI 插件** | 为 Pod 分配网络命名空间与 IP | 见 [⑤ 网络架构](/k8s-troubleshooting) |
| **CSI 驱动** | 挂载卷到 Pod | 见 [④ 存储架构](/k8s-storage) |

> ⚠️ **cgroup 驱动必须一致**：kubelet 与容器运行时的 cgroup 驱动（systemd / cgroupfs）不一致会导致节点 `MemoryPressure` 误报与资源统计错乱。这是节点层最高频的配置坑。

---

## 5. 🔌 kube-proxy 与节点网络

kube-proxy 在每个节点维护 Service 转发规则，实现 ClusterIP 的访问语义。它依赖系统包过滤层（iptables / IPVS / nftables）；如果 CNI 插件自带等效转发能力，节点可不部署 kube-proxy。

| 模式 | 实现 | 特点 |
| :--- | :--- | :--- |
| iptables | 内核 netfilter 规则 | 默认、通用；大规模下规则数量多 |
| IPVS | 内核 L4 负载均衡 | 大规模服务场景性能更优，需内核模块 |
| 用户空间（历史） | 进程代理 | 已不推荐 |

细节见 [⑤ 网络架构](/k8s-troubleshooting)。

---

## 6. 🧮 节点资源治理架构

### 6.1 资源预留

节点容量并非全部给 Pod，官方把资源分为：

| 分区 | 含义 |
| :--- | :--- |
| Capacity | 节点上报的总资源 |
| kube-reserved | 留给 Kubernetes 系统组件（kubelet、容器运行时等） |
| system-reserved | 留给 OS 系统进程（sshd、udev 等） |
| eviction-threshold | 驱逐阈值，压力时保护节点 |
| **Allocatable** | 可分配给 Pod 的资源 = Capacity − 预留 − 驱逐阈值 |

### 6.2 驱逐（Eviction）

节点在 MemoryPressure / DiskPressure / PIDPressure 下会驱逐 Pod，按 QoS 与用量排序。QoS 分级（Guaranteed / Burstable / BestEffort）决定驱逐优先级，详见 [③ 工作负载与调度](/k8s-business)。

### 6.3 节点运维操作

```bash
kubectl cordon <node>                          # 标记不可调度
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data  # 驱逐 Pod 做维护
kubectl uncordon <node>                        # 恢复调度
kubectl taint nodes <node> dedicated=gpu:NoSchedule             # 加污点
```

> ⚠️ `drain` 会驱逐节点上的 Pod，生产必须确认 PDB（PodDisruptionBudget）与工作负载副本充足，避免业务中断。

---

## 7. 🔍 节点层排障主线

1. **看状态**：`kubectl describe node` 查 Conditions、Events、Allocatable。
2. **看心跳**：节点 NotReady 时查 kubelet 服务与 Lease 是否更新。
3. **看日志**：节点上 `journalctl -u kubelet -f` 定位运行时/探针错误。
4. **看运行时**：`crictl ps` / `crictl images` 核对 CRI 层容器状态。
5. **看资源**：`kubectl top`、磁盘/内存/PID 压力，核对 cgroup 驱动一致性。
6. **看网络**：CNI 与 kube-proxy 是否正常，见 [⑤ 网络架构](/k8s-troubleshooting)。

> 💡 节点问题检测（Node Problem Detector）可把内核/系统异常以 Event/Condition 形式上报告警，适合大规模集群。

---

## 🏭 8. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 节点数量 | 单节点即可 | 至少 3 节点，跨可用区分布 |
| 控制面混部 | 允许 | 专用控制面节点 + 污点隔离 |
| 资源预留 | 默认即可 | 按节点规格显式设置 kube/system-reserved |
| cgroup 驱动 | 保持一致 | 全集群统一，纳入基线核对 |
| 节点维护 | 直接 drain | 结合 PDB、变更窗口、分批操作 |
| 可观测 | kubectl top | 节点 exporter + NPD + 告警 |

---

## 📚 参考来源

- Kubernetes 官方文档：[节点](https://kubernetes.io/zh-cn/docs/concepts/architecture/nodes/) · [节点与控制面通信](https://kubernetes.io/zh-cn/docs/concepts/architecture/control-plane-node-communication/)
- [容器运行时](https://kubernetes.io/zh-cn/docs/setup/production-environment/container-runtimes/) · [资源预留](https://kubernetes.io/zh-cn/docs/tasks/administer-cluster/reserve-compute-resources/)
- [节点问题检测](https://kubernetes.io/zh-cn/docs/tasks/debug/debug-cluster/monitor-node-health/)

## 📝 整理说明

1. 按官方「节点 / 容器运行时」架构划分重组：Node 对象 → kubelet → CRI → kube-proxy → 资源治理，与同分类架构专题样式一致。
2. 沿用历史 URL `/k8s-inspection`，正文重写为架构专题第 ② 篇；原巡检清单中的节点检查项已融入「节点层排障主线」。
3. 强调 cgroup 驱动一致性、资源预留公式、eviction 与 QoS 的关系等生产高频坑。
4. 隐私处理：命令中的节点名与污点键均为占位符，不含真实环境信息。
