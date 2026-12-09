# ⑤ 网络架构

> **本文是「Kubernetes 技术架构」系列的第 ⑤ 篇**：按官方文档的「Service、负载均衡与网络」划分，讲清 Pod 网络模型、CNI、Service 与 kube-proxy、DNS、Ingress/Gateway 与网络策略如何构成集群网络，并给出网络层排障主线。
>
> 参考：[网络](https://kubernetes.io/zh-cn/docs/concepts/services-networking/) · [Service](https://kubernetes.io/zh-cn/docs/concepts/services-networking/service/) · [Ingress](https://kubernetes.io/zh-cn/docs/concepts/services-networking/ingress/) · [网络插件](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/)
>
> 相关阅读：[① 总体架构与集群部署](/kubectl-command) · [② 节点与容器运行时](/k8s-inspection) · [③ 工作负载与调度](/k8s-business) · [④ 存储架构](/k8s-storage) · [⑥ 编排与自动化](/k8s-tuning) · [⑦ 可观测性与告警](/k8s-alerting)

---

## 1. 🧭 版本与依据边界

Kubernetes 本身不实现具体网络转发，而是定义模型与接口（CNI、Service、Ingress），由插件与云厂商落地。本文以官方 v1.33 / v1.34 主线为准，只固化跨版本稳定的模型与机制。

> ⚠️ 具体 CNI 插件行为、Ingress Controller 与 Gateway API 实现因厂商而异，配置参数以**对应插件/控制器官方文档**为准。

---

## 2. 🕸️ Kubernetes 网络模型

官方文档规定 Kubernetes 网络须满足三条基本要求：

1. **Pod 之间可直接通信，无需 NAT**；
2. **节点与 Pod 可直接通信，无需 NAT**；
3. **Pod 看到的自身 IP 与外部看到的一致，无需 NAT**。

这个模型把复杂性交给 CNI 插件实现，换来「IP 语义简单、服务发现统一」的收益。

| 通信类型 | 路径 | 负责组件 |
| :--- | :--- | :--- |
| 容器间（同 Pod） | localhost | 共享网络命名空间 |
| Pod → Pod | Overlay / Underlay 路由 | CNI 插件 |
| Pod → Service | ClusterIP + 转发规则 | kube-proxy / CNI |
| 外部 → Service | NodePort / LoadBalancer / Ingress | 云 LB + Ingress Controller |
| Pod → 外部 | SNAT（出口网关 / 节点） | CNI / 防火墙 |

---

## 3. 🔌 CNI 插件架构

CNI（Container Network Interface）是 kubelet 调用网络插件的标准接口。插件负责为 Pod 创建网络命名空间、分配 IP、设置路由。

| 类型 | 代表 | 特点 |
| :--- | :--- | :--- |
| Overlay | Calico（VXLAN/IPIP）、Flannel VXLAN | 封装报文，对 Underlay 要求低 |
| 路由型 | Calico BGP、Cilium | 直接路由/eBPF，性能好，需网络配合 |
| 云厂商 | AWS VPC CNI、Azure CNI、ACK Terway | Pod IP 直接来自 VPC，与云网络打通 |

> 💡 Cilium 等基于 eBPF 的插件可替代 kube-proxy 实现 Service 转发（kube-proxy replacement），此时节点无需运行 kube-proxy，见 [② 节点与容器运行时](/k8s-inspection)。

---

## 4. 🚪 Service 架构

Service 为一组 Pod 提供稳定的虚拟 IP 与 DNS 名称，屏蔽 Pod 重建带来的 IP 变化。

### 4.1 Service 类型

| 类型 | 暴露范围 | 说明 |
| :--- | :--- | :--- |
| **ClusterIP** | 集群内部 | 默认，仅集群内可访问 |
| **NodePort** | 节点端口 | 每节点开一个静态端口 |
| **LoadBalancer** | 外部 | 调用云厂商 LB |
| **ExternalName** | 外部 DNS | 映射到外部 DNS 名称 |
| **Headless** | 无 ClusterIP | 直接返回 Pod IP，用于有状态服务 |

### 4.2 端点发现：Endpoints 与 EndpointSlice

Service 通过 selector 匹配 Pod，并将匹配结果写入 EndpointSlice 对象（较新的可扩展端点 API）。 kube-proxy 或 CNI 依据 EndpointSlice 生成转发规则。

### 4.3 kube-proxy 转发模式

| 模式 | 实现 | 适用 |
| :--- | :--- | :--- |
| iptables | netfilter 规则，随机/会话保持 | 默认、通用 |
| IPVS | 内核 L4 LB，多种调度算法 | 大规模 Service 场景 |
| nftables / eBPF | 新内核路径 | 视插件支持 |

```yaml
apiVersion: v1
kind: Service
metadata:
  name: order-api
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: order-api
  ports:
    - name: http
      port: 80
      targetPort: 8080
      protocol: TCP
```

> ⚠️ Service 的 selector 与 Pod 标签必须一致；无 Endpoints 的 Service 是最常见的「Service 通但后端不通」根因。

---

## 5. 🔎 DNS 与服务发现

集群 DNS（通常为 CoreDNS）为 Service 与 Pod 提供 DNS 记录。 kubelet 自动把 DNS 服务器加入容器 DNS 搜索列表。

- Service DNS 格式：`<service>.<namespace>.svc.cluster.local`；
- Headless Service 直接解析到 Pod IP；
- Pod 可设 `dnsPolicy` / `dnsConfig` 自定义解析。

```bash
# 集群内验证解析
kubectl run -it --rm dns-test --image=<busybox-image> -- nslookup <service>
# 查看 CoreDNS 配置
kubectl get cm coredns -n kube-system -o yaml
```

> 📌 `<busybox-image>` 与 `<service>` 为占位符，生产镜像来自内部仓库。

---

## 6. 🚦 Ingress 与 Gateway API

| 方案 | 层级 | 说明 |
| :--- | :--- | :--- |
| **Ingress** | L7（HTTP/HTTPS） | 通过 Ingress Controller 实现，规则集中在 Ingress 对象 |
| **Gateway API** | L4/L7 | 官方新一代 API，角色分离（Gateway/HTTPRoute 等），表达力更强 |

> ⚠️ Ingress 资源本身不会生效，集群必须部署 Ingress Controller；不同 Controller（NGINX、Traefik、云厂商）对注解的支持差异很大，以对应文档为准。

---

## 7. 🛡️ 网络策略（NetworkPolicy）

NetworkPolicy 是命名空间级的 Pod 防火墙，控制 Pod 的进出流量，默认「未选中则放行」。

| 要素 | 说明 |
| :--- | :--- |
| `podSelector` | 策略作用的 Pod |
| `policyTypes` | Ingress / Egress |
| `ingress` / `egress` | 允许来源/目标（Pod、命名空间、IP 段、端口） |

> ⚠️ NetworkPolicy 必须由支持策略的 CNI 插件执行；使用不支持策略的插件时，NetworkPolicy 不会生效，形成安全假象。

---

## 8. 🔍 网络层排障主线

1. **看 Service**：`kubectl get svc,endpoints` —— 有无后端端点。
2. **看 selector**：Pod 标签与 Service/Deployment selector 是否一致。
3. **看 DNS**：集群内 `nslookup` 验证解析。
4. **看转发规则**：kube-proxy 模式、iptables/IPVS 规则、CNI 状态。
5. **看策略**：NetworkPolicy 是否误拦截；CNI 是否支持策略。
6. **看 ingress**：Ingress Controller 是否部署、证书与规则是否正确。
7. **看插件**：CNI Pod 是否健康、日志有无错误。

> 💡 「Service 有 ClusterIP 但访问不通」，先查 Endpoints 是否为空，再查 Pod 标签与 selector，最后查网络策略与 kube-proxy。

---

## 🏭 9. dev / prod 建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| CNI | 简单 Overlay 插件 | 按规模选 BGP/eBPF/云 CNI，评估性能与策略支持 |
| Service | ClusterIP / NodePort | LoadBalancer + Ingress/Gateway，配合 TLS |
|  kube-proxy | 默认 iptables | 大规模用 IPVS 或 eBPF 替代 |
| 网络策略 | 可不开 | 命名空间默认拒绝 + 白名单放行 |
| 多可用区 | 单区域 | 拓扑感知路由，避免跨区流量 |
| 可观测 | curl/wget 验证 | 网络指标 + 丢包/延迟监控 |

---

## 📚 参考来源

- Kubernetes 官方文档：[网络](https://kubernetes.io/zh-cn/docs/concepts/services-networking/) · [Service](https://kubernetes.io/zh-cn/docs/concepts/services-networking/service/)
- [Ingress](https://kubernetes.io/zh-cn/docs/concepts/services-networking/ingress/) · [Gateway API](https://gateway-api.sigs.k8s.io/)
- [网络插件](https://kubernetes.io/zh-cn/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/) · [NetworkPolicy](https://kubernetes.io/zh-cn/docs/concepts/services-networking/network-policies/)

## 📝 整理说明

1. 按官方「Service、负载均衡与网络」划分重组：网络模型 → CNI → Service → DNS → Ingress/Gateway → NetworkPolicy → 排障，与同分类架构专题样式一致。
2. 沿用历史 URL `/k8s-troubleshooting`，正文重写为架构专题第 ⑤ 篇；原故障处理手册中的网络故障内容已融入「网络层排障主线」。
3. 修正易错点：Service selector 与 Pod 标签必须一致、Ingress 需 Controller、NetworkPolicy 需 CNI 支持、RWO 与网络无关。
4. 隐私处理：镜像、Service 名、DNS 域名均为示例/占位符，不含真实环境信息。
