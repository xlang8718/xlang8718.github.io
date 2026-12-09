# ⑦ OpenShift 可观测性与告警架构

> **本文是「OpenShift 技术架构」系列的第 ⑦ 篇**：从 Red Hat 官方《Monitoring》《Logging》文档出发，讲清 Cluster Monitoring Operator 管理的 Prometheus / Thanos / Alertmanager 栈、用户工作负载监控（UWM）、日志栈与告警路由，而不是按“日/周/月巡检”清单罗列命令。
>
> 参考：[Monitoring](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/monitoring) · [Cluster Monitoring Operator](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.6/html-single/monitoring/index) · [Logging](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/logging) · [Support - must-gather](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/support)
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [③ 计算虚拟化](/openshift-daily-ops) · [④ 存储架构](/openshift-alerting) · [⑤ 网络架构](/openshift-troubleshooting) · [⑥ 编排与自动化](/openshift-tuning)

---

## 1. 🧭 平台自带监控栈

OpenShift 的监控栈由 Cluster Monitoring Operator（CMO）管理，不应另起一套独立 Prometheus 与平台栈并存。

```text
Cluster Monitoring Operator
   ├── Prometheus（平台指标）
   ├── Thanos Querier（跨集群/长期查询）
   ├── Thanos Ruler（规则评估）
   ├── Alertmanager（告警路由）
   ├── kube-state-metrics
   └── node_exporter
```

| 组件 | 作用 |
| :--- | :--- |
| Prometheus | 抓取与存储平台指标 |
| Thanos Querier | 统一查询入口 |
| Thanos Ruler | 规则与告警评估 |
| Alertmanager | 分组、抑制、静默、路由 |
| kube-state-metrics | Kubernetes 对象状态指标 |
| node_exporter | 主机级指标 |

```bash
# 监控组件视图
oc get pods -n openshift-monitoring
oc get cm cluster-monitoring-config -n openshift-monitoring -o yaml
oc get prometheusrule -A
```

---

## 2. 📊 指标分层

| 层次 | 指标示例 | 用途 |
| :--- | :--- | :--- |
| 控制面 | etcd 健康、API 延迟、ClusterOperator 状态 | 平台可用性 |
| 节点 | CPU/内存/磁盘/PID、kubelet 状态 | 容量与稳定性 |
| 网络 | OVN 组件、Geneve、Router reload | 入口与东西向连通 |
| 存储 | PVC 容量、CSI 调用、etcd 磁盘 | 持久化健康 |
| 工作负载 | Pod 状态、重启、探针、业务指标 | 应用健康 |
| 升级 | ClusterVersion、MCP、Operator 状态 | 变更风险 |

> ⚠️ 平台监控与应用监控边界要清楚：平台指标默认在 `openshift-monitoring`，业务指标通常需要启用 User Workload Monitoring。

---

## 3. 🧩 User Workload Monitoring（UWM）

```text
Application metrics endpoint
   ↓ ServiceMonitor / PodMonitor
prometheus-user-workload
   ↓
thanos-ruler-user-workload
   ↓
Alertmanager（用户工作负载实例）
```

```bash
# 启用 UWM（官方字段，具体以当前版本为准）
oc apply -f - <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata:
  name: cluster-monitoring-config
  namespace: openshift-monitoring
data:
  config.yaml: |
    enableUserWorkload: true
EOF

# 检查 UWM 组件
oc get pods -n openshift-user-workload-monitoring
```

> 📌 UWM 让开发团队在项目内定义 ServiceMonitor 与告警规则，但平台管理员仍负责资源上限与通知路由，避免每个项目自建 Prometheus 造成资源浪费。

---

## 4. 🚨 告警规则与路由

| 类别 | 示例规则 | 级别 |
| :--- | :--- | :--- |
| 控制面 | etcd quorum 不足、API 5xx 持续 | P1 |
| 节点 | NotReady、磁盘水位高、PID 耗尽 | P1/P2 |
| 升级 | ClusterOperator degraded、MCP 卡住 | P1 |
| 网络 | Router reload 失败、OVN 组件异常 | P2 |
| 存储 | PVC 使用率、CSI 失败率 | P2 |
| 业务 | 自定义 SLO 错误率/延迟 | P2/P3 |

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: app-alerts
  namespace: <project>
spec:
  groups:
    - name: app.rules
      rules:
        - alert: AppHighErrorRate
          expr: |
            sum(rate(http_requests_total{job="app",code=~"5.."}[5m]))
              / sum(rate(http_requests_total{job="app"}[5m])) > 0.05
          for: 10m
          labels:
            severity: warning
          annotations:
            summary: "Application 5xx rate is high"
```

> ⚠️ VitePress 基于 Vue，代码块外的裸双花括号会被模板解析；PromQL 表达式放在代码块内。

---

## 5. 📜 日志与追踪

| 类型 | 平台方案 | 关注点 |
| :--- | :--- | :--- |
| 应用日志 | 版本相关：EFK 或 LokiStack | 保留期、检索、多租户隔离 |
| 审计日志 | kube-apiserver audit | 合规留存与安全分析 |
| 事件 | `oc get events` | 短期排障，不等同日志 |
| 诊断数据 | `oc adm must-gather` | 支持工单与深度取证 |
| 追踪 | OpenTelemetry/Jaeger（可选） | 微服务链路分析 |

```bash
# 日志与诊断
oc logs <pod> -n <project>
oc adm must-gather --dest-dir <dir>
oc get events -A --sort-by=.lastTimestamp
```

> 📌 官方不同 OCP 版本的日志栈不同：较新版本强调 LokiStack，旧版本仍可能是 EFK。具体组件名与配置以对应版本《Logging》手册为准。

---

## 6. 🔔 通知、抑制与闭环

| 要素 | 建议 |
| :--- | :--- |
| 通知渠道 | 平台告警与业务告警分开路由 |
| 分组 | 同集群、同节点、同服务聚合 |
| 抑制 | 控制面故障时抑制下游应用告警 |
| 静默 | 变更窗口按对象静默，禁止全局静默 |
| 演练 | 定期触发 etcd、节点、Router 相关告警 |
| 复盘 | 告警必须有处置结论与规则调整记录 |

---

## 7. ⚠️ 常见坑

1. 在 OpenShift 上另建一套 Prometheus 与平台监控并存。
2. 未启用 UWM 却在业务 namespace 创建 ServiceMonitor。
3. 告警规则只写 `expr`，没有 `for`、labels 与 annotations。
4. 所有告警发同一个渠道，无抑制与分组。
5. 把 `oc get events` 当长期日志使用。
6. must-gather 未限定范围导致产物过大或泄露敏感信息。

---

## 8. 📚 官方依据

- [Monitoring](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/monitoring)
- [Cluster Monitoring Operator](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.6/html-single/monitoring/index)
- [Logging](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/logging)
- [Support - must-gather](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/support)

---

## 整理说明

本文由原“⑦ 巡检工作清单”重组为**可观测性与告警架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 CMO、Prometheus/Thanos/Alertmanager、UWM、日志栈与告警闭环展开。
