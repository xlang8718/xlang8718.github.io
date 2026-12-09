# ⑥ OpenShift 编排与自动化架构

> **本文是「OpenShift 技术架构」系列的第 ⑥ 篇**：不再按“性能调优清单”组织，而是从平台编排视角讲清调度、资源治理、MachineSet/Autoscaler、Operator/OLM、GitOps 与升级编排各自负责什么、如何协同。
>
> 参考：[Scalability and performance](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/scalability_and_performance) · [Operators](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/operators) · [Extensions / OLM v1](https://docs.redhat.com/zh-cn/documentation/OpenShift_container_platform/4.20/html/extensions/extensions-overview) · [Updating clusters](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/updating_clusters)
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [③ 计算虚拟化](/openshift-daily-ops) · [④ 存储架构](/openshift-alerting) · [⑤ 网络架构](/openshift-troubleshooting) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🧭 编排层次

| 层次 | 关注对象 | 核心机制 |
| :--- | :--- | :--- |
| Pod 调度 | 哪个节点运行 Pod | kube-scheduler、requests/limits、affinity、taint |
| 副本编排 | 运行几个副本、如何滚动 | Deployment、StatefulSet、HPA |
| 节点编排 | 节点数量与类型 | MachineSet、MachineAutoscaler、ClusterAutoscaler |
| 平台扩展 | 平台能力如何安装/升级 | Operator、OLM/OLM v1 |
| 集群升级 | 版本如何推进 | CVO、ClusterOperator、MCP |
| 应用交付 | 应用如何持续部署 | BuildConfig、Tekton、GitOps |

---

## 2. 🎯 调度与资源治理

```text
Pod 声明
  → requests/limits
  → QoS class
  → scheduler filters/scoring
  → node selection
  → kubelet / CRI-O
```

| 机制 | 作用 |
| :--- | :--- |
| requests | 调度依据，影响容量分配 |
| limits | 运行时上限，防止单 Pod 吃满节点 |
| QoS | BestEffort / Burstable / Guaranteed |
| nodeSelector / affinity | 定向调度 |
| taint / toleration | 专用节点隔离 |
| topology spread | 跨节点/区域分散 |
| PDB | 维护时保留最小可用副本 |

```bash
oc get nodes
oc describe node <node>
oc get pod <pod> -o yaml | grep -A8 resources
oc get pdb -A
```

> ⚠️ `requests` 不等于真实占用，`limits` 也不等于性能承诺。关键业务应结合压测、反亲和与专用节点池设计。

---

## 3. 🧱 配额与 LimitRange

| 对象 | 作用范围 | 用途 |
| :--- | :--- | :--- |
| ResourceQuota | namespace | 限制 CPU/内存/PVC/Service 总量 |
| LimitRange | namespace | 设置单容器默认 requests/limits 与上下限 |
| ClusterResourceOverride | 集群/项目 | 按比例调整 requests/limits（版本相关） |

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: compute
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 40Gi
    limits.cpu: "40"
    limits.memory: 80Gi
```

---

## 4. 🖥️ MachineSet 与自动伸缩

```text
MachineSet（节点模板）
   → Machine
      → 云平台实例 / 裸机
         → Node 注册
            → ClusterAutoscaler 根据 Pending Pod 扩容/缩容
```

```bash
oc get machineset -n openshift-machine-api
oc get machine -n openshift-machine-api
oc get clusterautoscaler
oc get machineautoscaler -A
```

> ⚠️ 裸金属/UPI 环境不一定使用 Machine API 管理节点；自动扩缩容能力取决于平台和版本。不要在没有 MachineSet 的集群上套用云上流程。

---

## 5. 🧩 Operator 与 OLM 架构

官方 OLM 经典模型由 OLM Operator 与 Catalog Operator 组成：

| 对象 | 作用 |
| :--- | :--- |
| ClusterServiceVersion (CSV) | Operator 应用元数据与安装策略 |
| InstallPlan | 安装/升级需要创建资源的计算清单 |
| CatalogSource | Operator 目录源 |
| Subscription | 跟踪 package/channel 保持 CSV 最新 |
| OperatorGroup | 定义 Operator 管理的命名空间集合 |

```bash
oc get csv -A
oc get installplan -A
oc get catalogsource -A
oc get subscription -A
oc get operatorgroup -A
```

> 📌 OCP 4.20 文档把 OLM v1 作为正式发布能力，引入 `ClusterExtension` 等更面向 GitOps 的声明式 API；具体对象与命令以对应版本《Extensions》手册为准。

---

## 6. 🚀 CI/CD 与 GitOps

| 组件 | 角色 |
| :--- | :--- |
| BuildConfig / S2I | 从源码构建镜像 |
| ImageStream | 镜像标签与变更触发 |
| internal registry | 镜像存储 |
| Tekton / Pipeline | 云原生流水线 |
| Argo CD / Flux | GitOps 持续交付 |
| Template / Helm | 参数化应用清单 |

```text
Git 仓库（期望状态）
   → GitOps Controller
      → OpenShift API
         → Deployment / Service / Route / PVC
            → Pod 运行
```

> ⚠️ GitOps 的价值在于“声明状态 + 自动纠偏”，不是把 `oc apply` 放进脚本。镜像 tag、密钥与权限边界必须明确。

---

## 7. ⬆️ 升级编排

```text
ClusterVersion（目标版本）
   → CVO
      → 逐个 ClusterOperator 推进
         → MachineConfigPool 滚动更新节点
            → 各 Operator/组件达到新版本
```

```bash
oc get clusterversion
oc describe clusterversion
oc get co
oc get mcp
oc adm upgrade
```

> ⚠️ EUS 升级流程中官方可能暂停 worker MCP；升级后务必恢复。MCP 卡住常由 PDB、drain 阻塞、配置漂移或 paused 遗忘引起，参见专项：[MCP 卡 UPDATING](/openshift-fault-mcp-drain)。

---

## 8. ⚠️ 常见坑

1. 只调 limit 不设 request，调度仍然不准确。
2. 所有项目共享默认 ResourceQuota，缺少业务隔离。
3. 在没有 MachineSet 的环境套用云上自动伸缩方案。
4. Operator 手工改资源，被 OLM 重新协调。
5. GitOps 仓库中写入明文 Secret。
6. 升级时忽略 ClusterOperator 与 MCP 状态。

---

## 9. 📚 官方依据

- [Scalability and performance](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/scalability_and_performance)
- [Operators](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/operators)
- [Extensions / OLM v1](https://docs.redhat.com/zh-cn/documentation/OpenShift_container_platform/4.20/html/extensions/extensions-overview)
- [Updating clusters](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/updating_clusters)

---

## 整理说明

本文由原“⑥ 性能调优指南”重组为**编排与自动化架构**专题；保留 URL 以避免站内链接失效，内容改为围绕调度、资源治理、MachineSet、Operator/OLM、GitOps 与升级编排展开。
