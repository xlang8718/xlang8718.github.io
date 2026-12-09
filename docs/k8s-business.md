# ③ 工作负载与调度架构

> **本文是「Kubernetes 技术架构」系列的第 ③ 篇**：按官方文档的「工作负载（Workloads）」与「调度（Scheduling）」划分，讲清 Pod、各类控制器、标签选择器、资源声明与调度器如何协同，把「应用声明」变成「节点上的容器」。
>
> 参考：[工作负载](https://kubernetes.io/zh-cn/docs/concepts/workloads/) · [Pod](https://kubernetes.io/zh-cn/docs/concepts/workloads/pods/) · [调度](https://kubernetes.io/zh-cn/docs/concepts/scheduling-eviction/) · [kube-scheduler](https://kubernetes.io/zh-cn/docs/concepts/scheduling-eviction/kube-scheduler/)
>
> 相关阅读：[① 总体架构与集群部署](/kubectl-command) · [② 节点与容器运行时](/k8s-inspection) · [④ 存储架构](/k8s-storage) · [⑤ 网络架构](/k8s-troubleshooting) · [⑥ 编排与自动化](/k8s-tuning) · [⑦ 可观测性与告警](/k8s-alerting)

---

## 1. 🧭 版本与依据边界

工作负载 API 与调度插件随版本演进（如调度框架稳定、Job 语法调整）。本文以官方 v1.33 / v1.34 主线为准，只固化跨版本稳定的对象语义与调度机制。

> ⚠️ `apiVersion`、字段默认值与 beta/GA 状态以**当前集群版本的官方 API 参考**为准；生产避免使用已弃用 API 字段。

---

## 2. 🧩 工作负载架构总览

Kubernetes 不直接运行容器，而是运行 **Pod**；控制器负责维持 Pod 的期望状态。理解「Pod → 控制器 → 调度器」三层关系，是工作负载架构的主线。

```text
用户声明（Deployment/StatefulSet/Job YAML）
        │
        ▼
控制器（controller-manager）── 调谐 ──► ReplicaSet ──► Pod 模板
        │
        ▼
调度器（kube-scheduler）── 选节点 ──► Pod.spec.nodeName
        │
        ▼
节点 kubelet ──► CRI ──► 容器运行
```

| 工作负载 | 用途 | 典型场景 |
| :--- | :--- | :--- |
| **Deployment** | 无状态应用，管理 ReplicaSet | Web API、微服务 |
| **StatefulSet** | 有状态应用，稳定网络标识与存储 | 数据库、中间件 |
| **DaemonSet** | 每节点一个 Pod | 日志采集、节点监控、CNI |
| **Job / CronJob** | 一次性 / 定时任务 | 批处理、备份 |
| **ReplicaSet** | 保证副本数（多由 Deployment 管理） | 一般不直接使用 |

---

## 3. 📦 Pod：最小调度单元

Pod 是一组共享网络与存储命名空间、以及运行规范的容器集合。

| 机制 | 作用 | 注意 |
| :--- | :--- | :--- |
| **标签（Labels）** | 标识 Pod 的键值元数据 | Service / Deployment 靠 selector 关联 |
| **注解（Annotations）** | 存放非标识性元数据 | 工具与控制器读取，不用于选择 |
| **命名空间（Namespace）** | 资源隔离与配额边界 | 名字与 label 需规划统一 |
| **静态 Pod** |  kubelet 直接管理，不经 apiserver | 常用于控制面组件 |

> 📌 官方推荐应用标签 `app.kubernetes.io/name`、`instance`、`version`、`component`、`part-of`、`managed-by`。**`spec.selector` 在 Deployment 创建后不可变**，改名等于重建工作负载。

---

## 4. ⚖️ 资源声明与 QoS

### 4.1 requests 与 limits 的架构语义

- **requests**：调度依据。scheduler 用它选择节点，kubelet 用它预留资源。
- **limits**：运行时上限，由 cgroup 强制执行。CPU limit 通过 CFS 节流（硬限制），memory limit 由 OOM 被动触发。

### 4.2 QoS 分级与驱逐顺序

| QoS 等级 | 条件 | 驱逐优先级 |
| :--- | :--- | :--- |
| **Guaranteed** | 所有容器 CPU/内存均设 requests=limits | 最后被驱逐 |
| **Burstable** | 至少设 requests，但 requests≠limits | 居中 |
| **BestEffort** | 未设 requests/limits | 最先被驱逐 |

> 💡 QoS 只是驱逐顺序的一个维度，节点压力时还会结合「实际用量相对 requests 的超出比例」排序，详见 [② 节点与容器运行时](/k8s-inspection)。

---

## 5. 🎯 调度架构

### 5.1 kube-scheduler 工作流

kube-scheduler 监视未指定节点的 Pod，通过两阶段选定节点：

1. **过滤（Filter）**：排除不满足约束的节点；
2. **打分（Score）**：对候选节点排序，选最高分。

官方通过**调度框架（Scheduling Framework）** 把这些阶段做成可插拔插件，支持自定义调度器。

### 5.2 调度约束要素

| 约束 | 机制 | 作用 |
| :--- | :--- | :--- |
| 资源 | requests | 节点须有足够可分配资源 |
| 节点选择 | `nodeSelector`、节点亲和性 | 把 Pod 引向特定节点集合 |
| 排斥 | 污点与容忍（taint / toleration） | 避免 Pod 落到专用节点 |
| 分布 | 拓扑分布约束、Pod 间亲和/反亲和 | 跨可用区打散或就近部署 |
| 优先级 | PriorityClass、抢占 | 高优 Pod 可驱逐低优 Pod |
| 数据位置 | 卷拓扑、本地卷 | 让 Pod 靠近数据 |

### 5.3 最小调度模板

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  labels:
    app.kubernetes.io/name: order-api
spec:
  replicas: 3
  selector:
    matchLabels:
      app.kubernetes.io/name: order-api
  template:
    metadata:
      labels:
        app.kubernetes.io/name: order-api
    spec:
      containers:
        - name: api
          image: registry.example.com/order-api:v1.4.2   # 示例地址，禁止 latest
          resources:
            requests:
              cpu: "200m"
              memory: "256Mi"
            limits:
              cpu: "500m"
              memory: "512Mi"
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: order-api
```

> ⚠️ `image` 使用文档示例域名与占位版本号；生产镜像 Tag 用版本/提交号，禁止 `latest`，并确保 selector 与 Pod 模板标签一致。

---

## 6. 💚 健康检查与生命周期

| 探针 | 作用 | 失败后果 |
| :--- | :--- | :--- |
| **startupProbe** | 保护慢启动应用 | 成功前禁用 liveness/readiness |
| **readinessProbe** | 判断是否可接收流量 | 失败时从 Service 端点摘除 |
| **livenessProbe** | 判断是否存活 | 失败触发容器重启 |

Pod 阶段包括 Pending、Running、Succeeded、Failed、Unknown；容器状态含 Waiting、Running、Terminated，等待原因如 `CrashLoopBackOff`、`ImagePullBackOff` 是排障关键线索。

> 📌 发布模板与探针配置建议纳入 Git 管理，走 CI/CD，避免手工 `kubectl edit` 生产资源。

---

## 7. 🔍 工作负载与调度排障主线

1. **看事件**：`kubectl describe pod` 的 Events 段给出调度失败原因（`insufficient cpu`、污点未容忍、亲和不匹配、PVC 不存在）。
2. **看状态**：Pod 阶段与容器等待原因，配合 `kubectl logs --previous`。
3. **看资源**：对比 requests 与节点 Allocatable，`kubectl top` 看实际用量。
4. **看约束**：核对 nodeSelector、亲和/反亲和、污点容忍、拓扑分布。
5. **看控制器**：Deployment 的 ReplicaSet 与副本数、HPA 事件。
6. **看节点**：目标节点 Ready 状态，见 [② 节点与容器运行时](/k8s-inspection)。

---

## 🏭 8. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 工作负载 | Deployment 单副本 | 多副本 + PDB + 反亲和/拓扑分布 |
| 资源声明 | 可不设 | 必设 requests/limits，按基线配准 |
| 镜像 Tag | latest 可接受 | 版本/提交号，禁止 latest |
| 调度 | 默认调度器 | 必要时 PriorityClass + 自定义调度插件 |
| 发布 | 直接 apply | 滚动更新 + readiness + 金丝雀 |
| 变更 | 手工命令 | 清单入 Git，走 GitOps |

---

## 📚 参考来源

- Kubernetes 官方文档：[工作负载](https://kubernetes.io/zh-cn/docs/concepts/workloads/) · [Pod](https://kubernetes.io/zh-cn/docs/concepts/workloads/pods/)
- [调度](https://kubernetes.io/zh-cn/docs/concepts/scheduling-eviction/) · [kube-scheduler](https://kubernetes.io/zh-cn/docs/concepts/scheduling-eviction/kube-scheduler/)
- [资源管理与 QoS](https://kubernetes.io/zh-cn/docs/tasks/configure-pod-container/quality-service-pod/)

## 📝 整理说明

1. 按官方「工作负载 / 调度」划分重组：Pod → 控制器 → 资源声明 → 调度框架 → 健康检查，与同分类架构专题样式一致。
2. 沿用历史 URL `/k8s-business`，正文重写为架构专题第 ③ 篇；原业务对接规范中的命名/标签/清单模板精华已融入「调度模板」与「健康检查」章节。
3. 修正易错点：CPU limit 是 CFS 硬节流、memory limit 是 OOM 被动触发、selector 不可变、`latest` 禁用。
4. 隐私处理：镜像域名、Tag、应用名均为示例/占位符，不含真实环境信息。
