# Kubernetes 监控告警建设

> **Kubernetes 的监控告警是集群稳定运行的"仪表盘与报警器"。** 本文从指标体系、采集方案、告警规则到大盘与响应流程，给出一套可落地的 K8s 监控告警建设方案。🔔
>
> 配套阅读：[K8s 存储详解](/k8s-storage)、[Kubectl 日常命令](/kubectl-command)

---

## 1. 🏗️ 监控体系架构

一个完整的 K8s 监控体系通常分四层：

| 层级 | 组件 | 作用 |
| :--- | :--- | :--- |
| 采集层 | Metrics Server、cAdvisor、node-exporter、kube-state-metrics | 采集资源指标与对象状态 |
| 存储层 | Prometheus / Thanos / VictoriaMetrics | 时序数据存储与查询 |
| 展示层 | Grafana | 可视化大盘 |
| 告警层 | Alertmanager + Prometheus Rules | 告警计算、分组、路由、通知 |

```
   指标源 ──▶ Prometheus ──▶ Grafana（展示）
     │            │
     │            └──▶ Alertmanager ──▶ 钉钉/企业微信/邮件/电话
     │
  node-exporter / cAdvisor / kube-state-metrics / 组件自身 metrics
```

---

## 2. 📊 核心指标清单

### 2.1 节点层（node-exporter）

| 指标 | 含义 | 关注点 |
| :--- | :--- | :--- |
| `node_cpu_seconds_usage` | CPU 使用率 | 持续 >80% 预警 |
| `node_memory_MemAvailable_bytes` | 可用内存 | 内存耗尽触发 OOM |
| `node_filesystem_avail_bytes` | 磁盘可用空间 | >80% 预警，>90% 告警 |
| `node_network_receive_errs_total` | 网卡错误包 | 非 0 需排查 |
| `node_load5` | 5 分钟负载 | 超过 CPU 核数 2 倍预警 |

### 2.2 Pod / 容器层（cAdvisor + kube-state-metrics）

| 指标 | 含义 | 关注点 |
| :--- | :--- | :--- |
| `container_cpu_usage_seconds_total` | 容器 CPU 使用 | 是否超过 limit 被限流 |
| `container_memory_working_set_bytes` | 容器工作集内存 | 接近 limit 会 OOMKilled |
| `kube_pod_container_status_restarts_total` | 容器重启次数 | 持续增长说明崩溃循环 |
| `kube_pod_status_phase` | Pod 阶段 | Pending / Failed / Unknown 异常 |
| `kube_pod_container_status_waiting_reason` | 等待原因 | CrashLoopBackOff、ImagePullBackOff |

### 2.3 控制面与调度层

| 指标 | 含义 | 关注点 |
| :--- | :--- | :--- |
| `kube_apiserver_request_duration_seconds` | API Server 响应耗时 | 升高说明控制面压力 |
| `etcd_object_counts` | etcd 对象数量 | 过多影响性能 |
| `etcd_disk_wal_fsync_duration_seconds` | etcd fsync 耗时 | >100ms 告警 |
| `kube_scheduler_pending_pods` | 待调度 Pod 数 | 持续增长说明调度异常 |
| `kube_node_status_condition` | 节点 Ready 状态 | NotReady 节点需处理 |

---

## 3. 🚨 告警规则与阈值表

按严重程度分三级：

| 级别 | 场景 | 阈值示例 | 通知方式 | 响应时效 |
| :--- | :--- | :--- | :--- | :--- |
| **P0 严重** | 节点 NotReady、控制面不可用、etcd 异常 | Node Ready=0 持续 5min / API 不可用 | 电话 + 群 | 15 分钟内 |
| **P1 重要** | Pod 崩溃循环、磁盘将满、CPU 持续过高 | 重启>5次/15min / 磁盘>85% | 群 + 短信 | 30 分钟内 |
| **P2 提醒** | 资源接近水位、Pending Pod、网络抖动 | 内存>80% / Pending>10min | 群消息 | 2 小时内 |

### 常用 PromQL 示例

```text
# 节点 CPU 使用率（5 分钟）
100 - (avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100) > 80

# 节点磁盘使用率
(node_filesystem_size_bytes - node_filesystem_avail_bytes) / node_filesystem_size_bytes * 100 > 85

# Pod 频繁重启（15 分钟内重启超过 5 次）
increase(kube_pod_container_status_restarts_total[15m]) > 5

# 容器内存接近 limit
container_memory_working_set_bytes / container_spec_memory_limit_bytes * 100 > 90

# 节点 NotReady
kube_node_status_condition{condition="Ready",status="true"} == 0
```

> ⚠️ 阈值为初始值，需运行一段时间后按实际负载校准，避免告警风暴或漏报。

---

## 4. 🛠️ 采集方案部署要点

### 4.1 核心组件安装

```bash
# metrics-server（资源指标基础）
kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml

# 验证
kubectl top nodes
kubectl top pods -A
```

### 4.2 用 kube-prometheus-stack 一键部署

```bash
# 添加 Helm 仓库
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update

# 部署（含 Prometheus + Grafana + Alertmanager + 各类 exporter）
helm install monitoring prometheus-community/kube-prometheus-stack \
  -n monitoring --create-namespace

# 查看状态
kubectl get pods -n monitoring
```

> 💡 kube-prometheus-stack 内置了大量开箱即用的告警规则和大盘，是快速起步的推荐方案。

---

## 5. 📈 监控大盘设计

分三层组织 Grafana 大盘：

1. **集群总览**：节点数、Pod 数、集群整体 CPU/内存/网络、控制面健康
2. **节点视角**：单节点资源趋势、负载、磁盘、网络
3. **工作负载视角**：按 Namespace / Deployment 展示 Pod 状态、资源使用、重启次数

> 💡 大盘要"一屏看清全局，点进去能定位到具体 Pod"，避免堆砌无意义的图表。

---

## 6. 📞 告警响应流程

```
告警触发 → Alertmanager 分组/抑制 → 通知值班人 → 认领
    → 判断级别 → P0 立即拉群+电话 / P1P2 按 SOP 排查
    → 定位根因 → 恢复 → 验证 → 记录台账
```

**Alertmanager 关键能力**：
- **分组（group_by）**：同类告警合并，避免刷屏
- **抑制（inhibit）**：节点 NotReady 时抑制其上所有 Pod 告警
- **静默（silence）**：计划内维护窗口静默告警

---

## 7. ⚠️ 常见坑

1. **只装 Prometheus 没装 kube-state-metrics**：看不到 Pod/Deployment 等对象状态，告警残缺。
2. **告警阈值照搬默认值**：小规模集群误报不断，需按实际负载校准。
3. **没有做告警抑制**：一个节点故障触发上百条告警，值班人直接崩溃。
4. **监控自身无监控**：Prometheus 挂了没人知道，需部署 Watchdog 告警（always-firing 探针）。
5. **指标 cardinality 爆炸**：高基数标签（如 pod IP）导致 Prometheus 内存暴涨。
6. **忽略 etcd 监控**：etcd 是集群大脑，fsync 延迟和数据库大小必须盯紧。

---

## 8. 🛠️ dev / prod 建议

| 配置项 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 监控栈 | 单副本 Prometheus，本地存储 | HA / Thanos 长期存储，多副本 |
| 数据保留 | 7 天 | 30~90 天，冷数据归档 |
| 告警通知 | 仅群消息 | 分级通知 + 电话 + 值班轮换 |
| 采集频率 | 30s | 15s（关键指标） |
| 大盘权限 | 开放 | 按角色隔离，敏感指标脱敏 |
| Watchdog | 可省略 | 必须配置，监控监控本身 |

---

## 📚 参考资料

- [Prometheus 官方文档](https://prometheus.io/docs/introduction/overview/)
- [kube-prometheus-stack](https://github.com/prometheus-community/helm-charts/tree/main/charts/kube-prometheus-stack)
- [Kubernetes 监控最佳实践](https://kubernetes.io/docs/tasks/debug/debug-cluster/resource-metrics-pipeline/)
