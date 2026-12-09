# ⑦ 可观测性与告警架构

> **本文是「Kubernetes 技术架构」系列的第 ⑦ 篇（收官篇）**：按官方文档「容器资源监控」与「集群层面日志」的划分，讲清指标、日志、追踪三大信号在 Kubernetes 中的采集体系与告警链路，并给出控制面健康判据与巡检基线。
>
> 参考：[资源监控](https://kubernetes.io/zh-cn/docs/tasks/debug/debug-cluster/resource-usage-monitoring/) · [集群日志](https://kubernetes.io/zh-cn/docs/concepts/cluster-administration/logging/) · [Pod 健康检查](https://kubernetes.io/zh-cn/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/) · [健康端点](https://kubernetes.io/zh-cn/docs/reference/using-api/health-checks/)
>
> 相关阅读：[① 总体架构与集群部署](/kubectl-command) · [② 节点与容器运行时](/k8s-inspection) · [③ 工作负载与调度](/k8s-business) · [④ 存储架构](/k8s-storage) · [⑤ 网络架构](/k8s-troubleshooting) · [⑥ 编排与自动化](/k8s-tuning)

---

## 1. 🧭 版本与依据边界

可观测性栈多由生态组件（Prometheus、Thanos、Loki、OpenTelemetry）构成，官方只定义指标来源与健康端点。本文以官方 v1.33 / v1.34 主线为准，具体组件参数以各自文档为准。

> ⚠️ 指标名称会随版本变化（如 cAdvisor 指标改名），告警规则上线前须在目标集群验证指标存在。

---

## 2. 🏗️ 可观测性架构总览

Kubernetes 可观测性围绕「指标 / 日志 / 追踪」三大信号，官方在架构文档中把「容器资源监控」「集群层面日志」列为关键插件。

```text
指标源 ──► Prometheus / Thanos ──► Grafana（展示）
   │              │
   │              └──► Alertmanager ──► 通知渠道
   │
   ├── metrics-server（HPA / kubectl top）
   ├── cAdvisor（容器资源）
   ├── kube-state-metrics（对象状态）
   └── node-exporter（节点资源）

日志 ──► 节点级采集（DaemonSet）──► Loki / Elasticsearch
追踪 ──► OpenTelemetry ──► Jaeger / Tempo
```

| 信号 | 采集组件 | 存储/展示 | 典型用途 |
| :--- | :--- | :--- | :--- |
| 指标 | metrics-server、cAdvisor、kube-state-metrics、node-exporter | Prometheus + Grafana | 容量、性能、告警 |
| 日志 | 节点级日志代理（DaemonSet） | Loki / ELK | 排障、审计 |
| 追踪 | OpenTelemetry SDK / Collector | Jaeger / Tempo | 分布式链路 |

> 📌 Kubernetes 自身不提供日志持久化：官方「集群层面日志」架构要求把容器日志集中采集到独立存储，否则节点故障后日志丢失。

---

## 3. 📊 指标采集体系

### 3.1 metrics-server

提供核心资源指标（CPU/内存），是 `kubectl top` 与 HPA 的数据来源；它只提供**短期**指标，不做长期存储。

```bash
kubectl top nodes
kubectl top pods -A --containers
```

### 3.2 cAdvisor

内置于 kubelet，采集容器的 CPU、内存、文件系统与网络使用，是容器级指标的原始来源。

### 3.3 kube-state-metrics

把 Kubernetes 对象状态（Deployment 副本、Pod 阶段、PVC 状态等）暴露为指标，补齐「对象状态」维度。

### 3.4 node-exporter

采集节点级指标（CPU、内存、磁盘、网络、负载）。

| 层次 | 关键指标 | 关注点 |
| :--- | :--- | :--- |
| 节点 | `node_cpu_seconds_total`、`node_filesystem_avail_bytes`、`node_load5` | CPU/磁盘/负载水位 |
| 容器 | `container_cpu_usage_seconds_total`、`container_memory_working_set_bytes` | 是否接近 limit 被节流/OOM |
| Pod | `kube_pod_container_status_restarts_total`、`kube_pod_status_phase` | 重启、异常阶段 |
| 控制面 | apiserver 延迟、etcd db 大小、Watch 数量 | 规模瓶颈 |

> ⚠️ `container_memory_working_set_bytes` 接近 limit 会触发 OOMKilled；CPU 被 limit 限制用 `container_cpu_cfs_throttled_seconds_total` 判断，而不是看使用率高。

---

## 4. 🔔 告警架构

| 组件 | 职责 |
| :--- | :--- |
| Prometheus Rules | 按 PromQL 周期计算告警条件 |
| Alertmanager | 告警去重、分组、抑制、路由到通知渠道 |
| Grafana | 大盘可视化与部分告警 |

告警分层建议：

| 层级 | 典型告警 | 级别 |
| :--- | :--- | :--- |
| 节点 | NotReady、DiskPressure、CPU/内存持续高 | P1/P2 |
| 工作负载 | Pod 频繁重启、CrashLoopBackOff、副本不足 | P1/P2 |
| 控制面 | apiserver 不可用、etcd 无 leader、db 过大 | P1 |
| 存储 | PVC Pending、卷挂载失败 | P2 |
| 网络 | Service 无端点、Ingress 证书即将过期 | P2/P3 |

> 💡 告警要「可执行」：每条告警附带影响面、定位入口与处置 SOP；无处置动作的告警应降级或删除，避免告警疲劳。

---

## 5. 🩺 健康判据与探针

### 5.1 应用健康：三类探针

| 探针 | 作用 | 失败后果 |
| :--- | :--- | :--- |
| startupProbe | 保护慢启动 | 成功前禁用 liveness/readiness |
| readinessProbe | 是否可接流量 | 从 Service 端点摘除 |
| livenessProbe | 是否存活 | 重启容器 |

### 5.2 控制面健康：/readyz

```bash
kubectl get --raw /readyz?verbose
```

> ⚠️ **`kubectl get componentstatuses`（`get cs`）自 v1.19 起已废弃**，其结果不再可靠；控制面健康必须用 `/readyz?verbose` 系列端点。这是巡检与告警脚本中最常见的过时口径。

---

## 6. 📋 巡检基线（日 / 周 / 月）

| 频次 | 重点 | 检查项 |
| :--- | :--- | :--- |
| 每日 | 活着没、错多不多 | 节点 Conditions、异常 Pod、组件 `/readyz`、资源水位、事件 |
| 每周 | 变没变、够不够 | 配额、镜像与拉取凭据、证书有效期、etcd 快照、配置漂移 |
| 每月 | 顶不顶得住 | 容量评估、版本补丁、故障演练、告警有效性回顾 |

主线口诀：**节点 Ready → 无异常 Pod → 组件健康 → 资源有余量 → 备份可恢复**。任一环断了转对应架构专题排障。

> ⚠️ 巡检发现的问题必须闭环：当场修、进变更单或登记遗留项；巡检报告只写「正常」等于没巡检。

---

## 7. 🔍 可观测性排障主线

1. **看 top**：`kubectl top` 无数据时先查 metrics-server 是否健康。
2. **看指标**：确认指标名在目标版本存在，避免规则引用已改名指标。
3. **看日志链路**：节点级采集 DaemonSet 是否覆盖全部节点。
4. **看告警**：Alertmanager 路由、抑制规则是否误屏蔽。
5. **看健康端点**：控制面用 `/readyz?verbose`，不用 `get cs`。
6. **看基线**：巡检问题是否闭环、etcd 快照是否可恢复。

---

## 🏭 8. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 指标 | metrics-server 即可 | Prometheus + Thanos 长期存储 |
| 日志 | 容器日志本地查看 | 节点级采集 + 集中存储 + 保留策略 |
| 告警 | 少量关键告警 | 分级告警 + 抑制 + 处置 SOP |
| 探针 | 可简化 | 三类探针齐备，按应用启动特性配置 |
| 巡检 | 按需 | 日/周/月清单 + 脚本 + 闭环记录 |
| 备份 | 可不做 | etcd 定期快照 + 恢复演练 |

---

## 📚 参考来源

- Kubernetes 官方文档：[资源监控](https://kubernetes.io/zh-cn/docs/tasks/debug/debug-cluster/resource-usage-monitoring/) · [集群日志](https://kubernetes.io/zh-cn/docs/concepts/cluster-administration/logging/)
- [健康检查端点](https://kubernetes.io/zh-cn/docs/reference/using-api/health-checks/) · [探针配置](https://kubernetes.io/zh-cn/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [调试 Pod](https://kubernetes.io/zh-cn/docs/tasks/debug/debug-application/debug-pods/)

## 📝 整理说明

1. 按官方「容器资源监控 / 集群层面日志」划分重组：信号总览 → 指标采集 → 告警 → 健康判据 → 巡检基线，与同分类架构专题样式一致，作为 Kubernetes 架构系列收官篇。
2. 沿用历史 URL `/k8s-alerting`，正文重写为架构专题第 ⑦ 篇；原监控告警与巡检清单的精华已融入「告警架构」与「巡检基线」。
3. 修正易错点：`get cs` 已废弃改用 `/readyz`、内存看 working set、CPU 看 CFS 节流指标、指标名随版本变化需验证。
4. 隐私处理：命名空间、指标表达式、通知渠道均为通用示例，不含真实环境信息。
