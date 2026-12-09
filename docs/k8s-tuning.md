# ⑥ 编排与自动化架构

> **本文是「Kubernetes 技术架构」系列的第 ⑥ 篇**：按官方文档的「控制器（Controllers）」与「扩展 Kubernetes」划分，讲清控制器调谐循环、内置控制器、Operator/CRD、API 扩展与 GitOps 自动化如何构成 Kubernetes 的「自动化大脑」，并把容量与弹性调优纳入同一框架。
>
> 参考：[控制器](https://kubernetes.io/zh-cn/docs/concepts/architecture/controller/) · [自定义资源](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/custom-resources/) · [Operator 模式](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/operator/) · [扩展 Kubernetes](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/)
>
> 相关阅读：[① 总体架构与集群部署](/kubectl-command) · [② 节点与容器运行时](/k8s-inspection) · [③ 工作负载与调度](/k8s-business) · [④ 存储架构](/k8s-storage) · [⑤ 网络架构](/k8s-troubleshooting) · [⑦ 可观测性与告警](/k8s-alerting)

---

## 1. 🧭 版本与依据边界

控制器与 CRD 是 Kubernetes 稳定能力，但 Operator SDK、CRD 版本（v1）与 API 聚合机制随生态演进。本文以官方 v1.33 / v1.34 主线为准，只固化跨版本稳定的架构思想。

> ⚠️ 具体 Operator 的 CRD 字段与调谐逻辑以其自身文档为准；生产使用第三方 Operator 前应核对维护状态与兼容性。

---

## 2. 🔄 控制器模式：调谐循环

Kubernetes 的核心不是「命令式执行」，而是「声明式期望 + 持续调谐」。每个控制器都是一个控制回路。

```text
观察（Watch/List 实际状态）
        │
        ▼
比较（实际状态 vs 期望状态，来自 spec）
        │
        ▼
调谐（Reconcile：创建/更新/删除资源，把实际推向期望）
        │
        └──► 回到观察（事件驱动 + 周期性重入队）
```

| 要素 | 作用 |
| :--- | :--- |
| Informer / Watch | 监听资源变化，本地缓存 + 事件通知 |
| Work Queue | 事件入队、去重、失败重试 |
| Reconcile 函数 | 幂等的调谐逻辑，可安全重复执行 |
| Status 子资源 | 控制器回写observed状态，与 spec 分离 |

> 💡 **幂等性是控制器设计的第一原则**：Reconcile 可能被调用多次，逻辑必须「重复执行结果一致」。这也是声明式 API 可靠性的根因。

---

## 3. 🧩 内置控制器架构

kube-controller-manager 把多个逻辑上独立的控制器编译进同一进程：

| 控制器 | 职责 |
| :--- | :--- |
| Node 控制器 | 节点故障时通知与响应、节点生命周期 |
| Job 控制器 | 监视 Job 对象，创建 Pod 直至完成 |
| EndpointSlice 控制器 | 填充 EndpointSlice，连接 Service 与 Pod |
| ServiceAccount 控制器 | 为新命名空间创建默认 ServiceAccount |
| Deployment/ReplicaSet 控制器 | 维护副本数、滚动更新 |
| DaemonSet 控制器 | 每节点维持一个 Pod |

> 📌 cloud-controller-manager 只包含云相关的控制器（Node、Route、Service），本地/裸金属环境不部署，见 [① 总体架构](/kubectl-command)。

---

## 4. 🧬 扩展架构：CRD、Operator 与 API 扩展

### 4.1 自定义资源（CRD）

CRD（CustomResourceDefinition）让用户定义新的 API 对象，把领域知识以原生资源方式管理。

| 组件 | 作用 |
| :--- | :--- |
| CRD | 定义新资源的 schema（结构化、版本化） |
| Custom Resource | 按 CRD 创建的对象实例 |
| Controller | 监听 CR 并调谐，使实际状态符合期望 |

### 4.2 Operator 模式

Operator = CRD + 控制器，把运维某个应用的知识（部署、升级、备份、故障恢复）编码成软件。

```text
用户创建 CR（如 EtcdCluster 的三个成员）
        │
        ▼
Operator Reconcile：
  创建 StatefulSet + Service + PDB + 备份任务
        │
        ▼
持续调谐：成员故障自动重建、版本升级按序滚动
```

> ⚠️ Operator 的成熟度差异极大：生产选用前核对社区活跃度、版本兼容、RBAC 权限范围与升级路径，避免引入新的单点故障。

### 4.3 API 扩展方式

| 方式 | 说明 |
| :--- | :--- |
| CRD | 最常见，无需改 apiserver |
| API 聚合层 | 把自定义 API 服务器聚合到主 API |
| 自定义调度器 | 见 [③ 工作负载与调度](/k8s-business) |
| Admission Webhook | 创建/更新时校验或变更对象 |

---

## 5. ⚙️ 自动化与弹性编排

### 5.1 声明式交付与 GitOps

- 清单入 Git，作为唯一事实来源；
- CI/CD 或 GitOps Operator（如 Argo CD、Flux）持续比对 Git 与集群状态并调谐；
- 禁止生产手工 `kubectl edit`，保证可追溯与可回滚。

### 5.2 弹性伸缩架构

| 机制 | 层级 | 依据 | 说明 |
| :--- | :--- | :--- | :--- |
| **HPA** | Pod | CPU/内存/自定义指标 | 调整 Deployment 副本数 |
| **VPA** | Pod | 历史用量 | 调整 requests/limits，部分模式需重建 Pod |
| **Cluster Autoscaler** | 节点 | Pending Pod / 节点利用率 | 增减节点 |
| **KEDA** | Pod | 事件源（队列长度等） | 事件驱动伸缩 |

> ⚠️ HPA 与 VPA 不宜在同一维度同时调整 CPU；HPA v2 的 `behavior` 可配置扩缩容稳定窗口与速率，避免抖动。默认缩容稳定窗口 300 秒，扩容默认无稳定窗口。

### 5.3 批处理编排

Job 负责一次性任务，CronJob 按 Cron 表达式周期调度；可配合 `ttlSecondsAfterFinished` 清理历史对象、`backoffLimit` 控制重试。

---

## 6. 🧭 容量与性能调优主线

调优本质是「把声明配准、把分布配匀、把扩缩配稳」，与控制器架构一脉相承：

1. **配准 requests/limits**：依据 `kubectl top` 与 CFS 节流指标（`container_cpu_cfs_throttled_*`），过高浪费、过低挨饿。
2. **配匀调度分布**：拓扑分布约束 + 反亲和，避免热点节点（见 [③ 工作负载与调度](/k8s-business)）。
3. **配稳弹性**：HPA behavior + PDB，避免抖动与自伤式扩容。
4. **控控制面**：apiserver/etcd 延迟、大量 Watch 与事件风暴是规模瓶颈；避免频繁全量 List。
5. **一次一变量**：改完对比基线，全部变更走 GitOps。

> 📌 `kubectl get cs` 自 v1.19 起废弃，控制面健康用 `/readyz?verbose`，见 [⑦ 可观测性与告警](/k8s-alerting)。

---

## 7. 🔍 编排层排障主线

1. **看控制器日志**：controller-manager / Operator 日志中的 Reconcile 错误。
2. **看事件**：`kubectl get events` 与对象 Events 段的调谐失败原因。
3. **看 CR Status**：自定义资源的 `status.conditions` 反映调谐进度。
4. **看 RBAC**：Operator ServiceAccount 权限不足是高频失败原因。
5. **看 Webhook**：Admission Webhook 不可用会阻塞对象创建。
6. **看 HPA**：`kubectl describe hpa` 的指标获取与扩缩事件。

---

## 🏭 8. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 交付方式 | 直接 apply | GitOps，清单入 Git + 灰度 |
| Operator | 可尝鲜 | 核对成熟度、权限与升级路径 |
| 弹性 | 固定副本 | HPA + PDB + VPA 离线推荐 |
| 调优 | 凭感觉改 | 先测量，一次一变量，对比基线 |
| 变更 | 即时生效 | 先 `--dry-run=server` 预检，再灰度 |
| 治理 | 无 | Admission 策略 + 审计 + 配额 |

---

## 📚 参考来源

- Kubernetes 官方文档：[控制器](https://kubernetes.io/zh-cn/docs/concepts/architecture/controller/) · [Operator 模式](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/operator/)
- [自定义资源](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/custom-resources/) · [扩展 Kubernetes](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/)
- [HPA](https://kubernetes.io/zh-cn/docs/tasks/run-application/horizontal-pod-autoscale/) · [PDB](https://kubernetes.io/zh-cn/docs/tasks/run-application/configure-pdb/)

## 📝 整理说明

1. 按官方「控制器 / 扩展 Kubernetes」划分重组：调谐循环 → 内置控制器 → CRD/Operator → 自动化弹性 → 调优，与同分类架构专题样式一致。
2. 沿用历史 URL `/k8s-tuning`，正文重写为架构专题第 ⑥ 篇；原调优指南的 requests/limits、HPA、控制面要点已融入「容量与性能调优主线」。
3. 修正易错点：HPA 与 VPA 不宜同维度同时调 CPU、HPA v2 稳定窗口默认 300 秒、Reconcile 必须幂等、`get cs` 已废弃。
4. 隐私处理：CR 名、命名空间、镜像域名均为示例/占位符，不含真实环境信息。
