# Kubernetes 故障处理手册

> **本文是「Kubernetes」运维系列的故障处理篇**，按"现象 → 定位 → 修复"组织，覆盖 Pod、调度、网络、存储、节点、控制面六大类高频故障。目标是把 `kubectl describe` 的输出读懂，把排障变成可复用的套路。🩺
>
> 相关阅读：[Kubectl 日常命令](/kubectl-command) · [K8s 存储 (PV/PVC/SC)](/k8s-storage) · [K8s 监控告警建设](/k8s-alerting)

---

## 1. 🧭 排障总流程

遇到"服务不可用 / 报错 / 变慢"，按自下而上顺序逐层排除，避免乱猜：

```text
① 看现象  → kubectl get pods 状态、事件
② 看细节  → kubectl describe 找 Events / Message
③ 看日志  → kubectl logs（含 --previous）
④ 看资源  → kubectl top 看 CPU/内存
⑤ 看网络  → Service / Endpoints / DNS / 网络策略
⑥ 看存储  → PVC / PV 绑定状态
⑦ 看节点  → 节点 Ready / kubelet / 运行时
⑧ 看控制面 → kube-apiserver / scheduler / controller-manager
```

> 📌 90% 的 Pod 问题，靠 `kubectl describe` 的 Events 段和 `kubectl logs --previous` 就能定位。先做这两步，再深入。

---

## 2. 🚦 Pod 状态速查表

| 状态 | 典型含义 | 首要排查点 |
| :--- | :--- | :--- |
| `Pending` | 未被调度或调度失败 | 资源、污点/容忍、节点选择器、PVC |
| `ImagePullBackOff` / `ErrImagePull` | 镜像拉取失败 | 镜像名/tag、imagePullSecrets、仓库连通 |
| `CrashLoopBackOff` | 容器反复启动又退出 | 应用日志、启动命令、探针、配置 |
| `OOMKilled` | 内存超限被杀 | limits 设置、内存泄漏 |
| `Running` 但不服务 | 应用未就绪 | readiness 探针、端口、应用日志 |
| `Terminating` 卡住 | 删除被阻塞 | finalizers、优雅退出、存储卸载 |
| `Evicted` | 节点资源压力被驱逐 | 节点内存/磁盘压力 |
| `Init:Error` / `Init:CrashLoopBackOff` | 初始化容器失败 | init 容器日志、依赖服务 |

---

## 3. 🩺 高频故障场景

### 3.1 Pod 一直 Pending（调度失败）

```bash
# 看事件里的调度失败原因
kubectl describe pod <pod> -n <namespace>

# 常见事件：
# "0/N nodes are available: insufficient cpu"       → 资源不足
# "node(s) had untolerated taint"                   → 污点未容忍
# "node(s) didn't match Pod's node affinity"        → 节点亲和/选择器不匹配
# "persistentvolumeclaim not found"                 → PVC 不存在或未绑定

# 对比需求与节点可分配资源
kubectl describe node <node> | grep -A5 'Allocated resources'
kubectl get nodes -o wide
```

处理：扩容节点 / 调整 requests / 补 toleration / 修正 nodeSelector / 修好 PVC。

### 3.2 镜像拉取失败

```bash
kubectl describe pod <pod> -n <namespace> | grep -A5 -i 'events'
kubectl get pod <pod> -n <namespace> -o jsonpath='{.spec.imagePullSecrets}'
```

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| ` Unauthorized` | 私有仓库凭证缺失/过期 | 建 imagePullSecret 并在 Pod 引用 |
| `not found` | 镜像名/tag 拼错或不存在 | 核对镜像全名与 tag |
| `dial tcp ... connection refused` | 仓库地址不可达 | 查网络/代理/DNS |
| `x509: certificate` | 自签证书未信任 | 配置 CA 或改用可信证书 |

```bash
# 创建私有仓库拉取凭证（占位符，真实值向管理员获取）
kubectl create secret docker-registry <secret-name> \
  --docker-server=<registry-address> \
  --docker-username=<your-user> \
  --docker-password=<your-password> \
  --docker-email=<your-email> -n <namespace>
```

### 3.3 CrashLoopBackOff

```bash
# 关键：看上一次退出的日志
kubectl logs <pod> -n <namespace> --previous

# 看退出码与状态
kubectl get pod <pod> -n <namespace> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}'
kubectl get pod <pod> -n <namespace> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}'
```

| 退出码 | 含义 | 方向 |
| :--- | :--- | :--- |
| 1 | 应用启动异常 | 看应用日志、配置文件、依赖 |
| 137 | SIGKILL（常为 OOM） | 查 limits 与内存 |
| 143 | SIGTERM（被正常终止） | 查 liveness 探针是否误杀 |
| 127 | 命令不存在 | 查 entrypoint / command 拼写 |

> ⚠️ CrashLoopBackOff 最常见坑：**把 liveness 探针配成了依赖外部服务的接口**。外部依赖抖动 → 探针失败 → 容器被反复重启。应让 liveness 只检查自身存活，依赖检查交给 readiness。

### 3.4 OOMKilled（内存超限）

```bash
kubectl describe pod <pod> -n <namespace> | grep -i -A3 'Last State'
kubectl get pod <pod> -n <namespace> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}'

# 看历史内存曲线（需装 metrics-server）
kubectl top pod <pod> -n <namespace>
```

处理：调高 `resources.limits.memory`、修复内存泄漏、JVM 容器场景注意 `-XX:MaxRAMPercentage`（不要写死 Xmx 超过 limits）。

### 3.5 Service 访问不通

```bash
# 1. Service 是否有 Endpoints（selector 是否匹配到 Pod）
kubectl get endpoints <service> -n <namespace>
kubectl get svc <service> -n <namespace> -o yaml

# 2. Pod 标签与 Service selector 是否一致
kubectl get pods -n <namespace> --show-labels

# 3. 从集群内测试解析与连通
kubectl run -it --rm debug --image=busybox --restart=Never -- sh
# 容器内：nslookup <service> ; wget -qO- <service>:<port>
```

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| Endpoints 为空 | selector 不匹配 / Pod 未 Ready | 对齐标签，检查 readiness |
| 解析不到 | CoreDNS 异常 / svc 名写错 | 查 kube-system/coredns，核对 FQDN |
| 解析到但连不上 | 端口错 / targetPort 错 / NetworkPolicy | 核对 port/targetPort/容器端口 |
| 跨命名空间不通 | 用了短名 | 用 `<svc>.<ns>.svc.cluster.local` |

### 3.6 PVC 挂载失败

```bash
kubectl describe pvc <pvc> -n <namespace>
kubectl get pv,pvc -n <namespace>
```

| 事件 | 根因 | 处理 |
| :--- | :--- | :--- |
| `Pending` 一直等待 | 无可用 PV / SC 配置问题 | 检查 StorageClass provisioner 与 PV 容量 |
| `VolumeBindingFailed` | 拓扑/可用区不匹配 | 检查 PV nodeAffinity 与拓扑 |
| `MountVolume.SetUp failed` | 节点缺驱动/权限 | 检查 CSI 驱动、secret、挂载参数 |

### 3.7 节点 NotReady

```bash
kubectl get nodes -o wide
kubectl describe node <node>

# 常见 Condition：
# MemoryPressure / DiskPressure / PIDPressure → 资源压力
# Ready=False 且 kubelet 日志报错 → 运行时或 kubelet 异常

# 到故障节点上查 kubelet 日志
journalctl -u kubelet -n 200 --no-pager
systemctl status containerd   # 或 docker
```

处理：清理磁盘/释放资源、重启 kubelet、修复容器运行时、检查节点间网络。

### 3.8 控制面异常

```bash
# 控制面组件以 Pod 形式运行时（kubeadm 常见）
kubectl get pods -n kube-system

# 组件日志
kubectl logs -n kube-system <apiserver-pod>
kubectl logs -n kube-system <scheduler-pod>
kubectl logs -n kube-system <controller-manager-pod>

# apiserver 整体健康
kubectl get --raw=/healthz
```

> ⚠️ 控制面故障时 `kubectl` 可能整体不可用，此时需直接到控制节点查静态 Pod  manifest（`/etc/kubernetes/manifests/`）与组件日志，不能依赖 `kubectl logs`。

---

## 4. 🔧 排障命令速查表

| 目的 | 命令 |
| :--- | :--- |
| 看 Pod 状态与所在节点 | `kubectl get pods -o wide -n <ns>` |
| 看事件（按时间排序） | `kubectl get events -n <ns> --sort-by=.lastTimestamp` |
| 看细节与 Events | `kubectl describe pod <pod> -n <ns>` |
| 看当前日志 | `kubectl logs <pod> -n <ns>` |
| 看上次崩溃日志 | `kubectl logs <pod> -n <ns> --previous` |
| 进容器排查 | `kubectl exec -it <pod> -n <ns> -- sh` |
| 看资源占用 | `kubectl top pod -n <ns>` / `kubectl top node` |
| 看容器环境变量 | `kubectl exec <pod> -- env` |
| 看 Pod YAML 定义 | `kubectl get pod <pod> -o yaml -n <ns>` |
| 看节点资源分配 | `kubectl describe node <node>` |

---

## 5. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| `describe` 看不到 Events | 事件被清理或版本差异 | 用 `kubectl get events --sort-by` |
| `logs --previous` 为空 | 容器未重启过 / 多容器未指定 | 加 `-c <container>` 指定容器 |
| 探针误杀容器 | liveness 依赖外部服务 | liveness 只查自身，依赖交给 readiness |
| 改了 ConfigMap 不生效 | 挂载是异步更新且应用未重载 | 重启 Pod 或应用监听变更 |
| `kubectl get cs` 显示异常 | 该命令新版本已废弃 | 改用 `kubectl get nodes` 与 kube-system Pod 状态 |
| 删除 Pod 卡在 Terminating | finalizer 阻塞 / 存储卸载失败 | 检查 `metadata.finalizers`，排查存储 |
| 时间显示对不上 | 控制面与节点时钟不同步 | 部署 NTP/chrony 统一时钟 |

---

## 6. 🏷️ dev / prod 建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| 排障方式 | 直接 `kubectl exec` / 改镜像调试 | 优先日志与指标，exec 需审批留痕 |
| 探针 | 可宽松便于调试 | 严格区分 liveness/readiness/startup |
| 资源 limits | 可不设 | 必须设置 requests/limits，防雪崩 |
| 调试容器 | busybox 临时容器随便起 | 用临时容器 ephem containers，最小化权限 |
| 日志 | 控制台直连 | 集中采集 + 保留策略 + 脱敏 |
| 变更 | 直接改 | 走 GitOps / 变更窗口 + 回滚预案 |

---

## 🔜 下一步

- ⑥ 性能调优指南：调度、资源、网络、存储
- ⑦ 巡检工作清单：集群健康日 / 周 / 月检

> 本文命令基于 kubectl 1.20+ 常见用法，不同版本参数可能差异，**以随版本官方文档为准**。文中地址与凭证均为占位符，真实值请向管理员获取。
