# ⑤ OpenShift 网络架构

> **本文是「OpenShift 技术架构」系列的第 ⑤ 篇**：从 Red Hat 官方《Networking》目录出发，讲清 OVN-Kubernetes、Pod/Service/Route 三层抽象、Ingress Router、DNS、NetworkPolicy、多网络与 SR-IOV 的架构位置，并给出典型报文路径与排障顺序。
>
> 参考：[Networking](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/networking) · [Understanding networking](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.12/html-single/networking/index) · [OVN-Kubernetes](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/networking) · [Configuring ingress cluster traffic](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/networking)
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [② 节点与容器运行时](/openshift-business) · [③ 计算虚拟化](/openshift-daily-ops) · [④ 存储架构](/openshift-alerting) · [⑥ 编排与自动化](/openshift-tuning) · [⑦ 可观测性与告警](/openshift-inspection) · [专项：坏 Route 拖垮 Router](/openshift-fault-router-reload)

---

## 1. 🧭 四层网络抽象

| 层次 | 对象 | 作用 |
| :--- | :--- | :--- |
| 节点网络 | machine network | 节点、API、Ingress VIP 所在网络 |
| Pod 网络 | cluster network | Pod IP，跨节点互通 |
| Service 网络 | service network | 稳定的虚拟 IP 与负载均衡 |
| 外部暴露 | Route / Ingress / LoadBalancer | 集群外访问入口 |

```bash
# 网络配置视图
oc get network.config/cluster -o yaml
oc get svc -A
oc get route -A
oc get ingresscontroller -n openshift-ingress-operator
```

---

## 2. 🧩 OVN-Kubernetes 组件

```text
Cluster Network Operator
        │
        ▼
OVN-Kubernetes
   ├── ovnkube-master / cluster manager
   ├── OVN Northbound DB（逻辑意图）
   ├── OVN Southbound DB（逻辑流）
   ├── ovnkube-node（节点本地控制器）
   └── OVS（数据面转发）
        │
        ▼
Geneve overlay / 物理 underlay
```

| 组件 | 作用 |
| :--- | :--- |
| Cluster Network Operator | 部署与管理网络组件 |
| OVN NB DB | 逻辑网络意图 |
| OVN SB DB | 下发后的逻辑流与 chassis 信息 |
| ovnkube-node | 节点上配置 OVS、路由、iptables/IPVS |
| OVS | 实际数据面转发 |

> ⚠️ 官方常见故障中，Geneve UDP 端口被拦、cluster MTU 与封装开销不匹配会导致“大包不通”。应核对 `oc get network.config` 与实际 path MTU，而不是只看 Pod 状态。

---

## 3. 📦 Service：稳定访问层

| Service 类型 | 暴露范围 |
| :--- | :--- |
| ClusterIP | 集群内部虚拟 IP |
| NodePort | 每节点端口 |
| LoadBalancer | 云/外部负载均衡器 |
| ExternalName | DNS 别名 |

```text
Client → Service ClusterIP
           → Endpoints / EndpointSlices
              → Pod IP:port
```

```bash
oc get svc -n <project>
oc describe svc <svc> -n <project>
oc get endpoints -n <project>
oc get endpointslices -n <project>
```

> 📌 Service 不是代理进程；OpenShift 网络插件把 Service IP 转成 OVS 流表或 iptables/IPVS 规则。

---

## 4. 🌐 Route 与 Ingress

Route 是 OpenShift 特有的对象，把 Service 通过 HAProxy Router 暴露到集群外。

```text
外部客户端
   → 通配 DNS（*.apps.<cluster>)
      → Ingress VIP / 负载均衡
         → Router Pod（HAProxy）
            → Service → Pod
```

| 模式 | 说明 |
| :--- | :--- |
| edge | TLS 在 Router 终止 |
| passthrough | TLS 直通后端 |
| re-encrypt | Router 终止后再加密到后端 |
| wildcard | 使用通配证书 |
| sharding | 按 namespace/标签切分 Router 实例 |

```bash
oc get route -A
oc describe route <route> -n <project>
oc get pods -n openshift-ingress
oc logs -n openshift-ingress <router_pod>
```

> ⚠️ 一条坏的 Route（证书与私钥不匹配、配置解析失败）可能导致 HAProxy reload 失败，影响整个 Router 实例。参见专项：[坏 Route 拖垮 Router](/openshift-fault-router-reload)。

---

## 5. 🔒 NetworkPolicy 与多网络

| 能力 | 作用 |
| :--- | :--- |
| NetworkPolicy | 命名空间级 Pod  ingress/egress 隔离 |
| Multus | 为 Pod 附加多个网络接口 |
| NetworkAttachmentDefinition | 定义额外网络 |
| SR-IOV | VF 直通，高性能低延迟 |
| Egress IP / Egress Firewall | 控制出向源 IP 与访问范围 |

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: deny-all
spec:
  podSelector: {}
  policyTypes:
    - Ingress
    - Egress
```

> ⚠️ NetworkPolicy 依赖网络插件实现。启用默认 deny-all 前，必须先放通 DNS、API、监控采集等必要流量，否则会出现“应用都在跑但全部不可用”。

---

## 6. 🔎 报文路径与排障顺序

```text
Pod eth0
  → veth
  → OVS br-int
  → Geneve 封装（跨节点）
  → underlay 物理网络
  → 对端节点 OVS 解封装
  → 目标 Pod eth0

外部访问：
客户端 → DNS → Ingress VIP → Router → Service → Pod
```

排障顺序：

1. Pod 是否 Running、IP 是否分配。
2. Service 的 selector 是否匹配 Pod label。
3. Endpoints/EndpointSlices 是否有后端。
4. Route host、TLS 与 Router 日志是否正常。
5. OVN DB / ovnkube-node / OVS 流表是否一致。
6. 节点防火墙、安全组、Geneve 端口与 MTU 是否放行。

---

## 7. ⚠️ 常见坑

1. 把 Service 当代理服务排查，忽略 endpoints。
2. 只看 Route 对象存在，不看 Router reload 日志。
3. 修改 cluster network CIDR 后试图“原地生效”。
4. NetworkPolicy 未放通 DNS 导致全集群解析失败。
5. Geneve 封装开销导致大包不通。
6. SR-IOV 与常规 Pod 网络混用时缺少 NAD 设计。

---

## 8. 📚 官方依据

- [Networking](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/networking)
- [Understanding networking](https://docs.redhat.com/zh-cn/documentation/openshift_container_platform/4.12/html-single/networking/index)
- [Configuring ingress cluster traffic](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/networking)
- [OpenShift Virtualization networking](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/virtualization)

---

## 整理说明

本文由原“⑤ 故障处理手册”重组为**网络架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 OVN-Kubernetes、Service、Route、NetworkPolicy、多网络与数据路径展开。
