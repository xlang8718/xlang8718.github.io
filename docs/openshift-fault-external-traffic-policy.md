# OpenShift 故障专项：外部流量策略（ETP）错配、源 IP 丢失与健康检查黑洞

> **本文是「OpenShift 典型故障专项」第 10 篇**，是 [⑤ 网络架构](/openshift-troubleshooting) 中「外部流量如何进入集群」的单场景深化。本文只讲一类高频且容易被误改的故障：**`LoadBalancer` / `NodePort` Service 开启 `externalTrafficPolicy: Local` 后部分节点连接被丢弃、外部负载均衡器健康检查全红、应用日志看不到真实客户端 IP、`X-Forwarded-For` 链被重复追加或被覆盖**——多数情况不是网络不通，而是「四层源 IP 保留」与「七层转发头」两套机制被混淆，或平台/负载均衡器侧缺少配套健康检查。
>
> 官方依据：Kubernetes《Create an External Load Balancer》（`externalTrafficPolicy` 的 `Cluster`/`Local` 语义、`healthCheckNodePort`、负载均衡权重与源 IP 保留的局限）、Red Hat OpenShift《Service [v1]》API 参考（ETP 与 `internalTrafficPolicy`、`healthCheckNodePort` 设置后不可更新）、Red Hat KB 7028639《Understanding OpenShift `externalTrafficPolicy: local` and Source IP Preservation》、Red Hat《Using X-Forwarded headers》《为 Ingress Controller 配置 PROXY 协议》《IngressController [operator.openshift.io/v1]》API、Red Hat《RHOSP 负载均衡》（Octavia Amphora/OVN 差异与 `create-monitor`）。
>
> 相关阅读：[⑤ 网络架构](/openshift-troubleshooting) · [专项：默认 Ingress 证书过期与分片失配](/openshift-fault-ingress-cert-sharding) · [专项：EgressIP 网关故障转移失败](/openshift-fault-egressip-gateway-ha)

---

## 1. 🎬 故障现场：改了一行 ETP，一半请求开始超时

```text
T+0    安全合规要求「应用日志必须记录真实客户端 IP」，运维把某 LoadBalancer Service
       从 externalTrafficPolicy: Cluster 改为 Local
T+1min 外部负载均衡器后端节点健康检查陆续失败，部分节点被摘除
T+3min 业务侧出现间歇性连接超时 / 503，仅落在「没有该服务 Pod 的节点」上
T+10min 排查发现：Service 只有 2 个副本，却分布在 2 / 6 个工作节点上
T+20min 另一条 Route 通道的应用日志里 X-Forwarded-For 出现多个重复地址，
        与四层源 IP 叠加后审计系统把「节点 IP」当成客户端
T+40min 有人把 IngressController 的 PROXY 协议改成 PROXY，但外部 LB 并不发送 PROXY 头，
        四层连接全部失败
```

先分清**三条层次完全不同的链路**，不要把四层 ETP 与七层请求头混为一谈：

| 层次 | 对象 | 解决什么问题 | 典型配置 |
| :--- | :--- | :--- | :--- |
| ① 四层 Service | `LoadBalancer` / `NodePort` Service | 节点转发时是否对客户端源 IP 做 SNAT、是否二跳 | `spec.externalTrafficPolicy: Cluster\|Local`、`spec.healthCheckNodePort` |
| ② Ingress 入口 | `IngressController`（HAProxy） | 外部 LB 的地址如何传给 HAProxy，以及 HAProxy 如何注入转发头 | `endpointPublishingStrategy.*.protocol: PROXY\|TCP`、`spec.httpHeaders.forwardedHeaderPolicy` |
| ③ 单条 Route | `Route` 对象 | 覆盖单个应用的 `Forwarded` / `X-Forwarded-*` 行为 | `haproxy.router.openshift.io/set-forwarded-headers` 注解 |

> ⚠️ **第一红线：`externalTrafficPolicy: Local` 不是「让 LB 只发到有 Pod 的节点」的魔法开关**。它的含义是「收到流量的节点只交给本节点端点，没有本地端点就丢弃」。因此**必须**由外部负载均衡器按 `healthCheckNodePort` 对节点做健康检查；检查没配好，改 ETP 就等于主动制造黑洞。

---

## 2. 🔬 机理：Cluster 与 Local 的真实差异

### 2.1 `externalTrafficPolicy` 两种语义

Kubernetes 官方定义（Red Hat《Service [v1]》API 同义）：

| 取值 | 路由行为 | 客户端源 IP | 负载分布 | 额外一跳 |
| :--- | :--- | :--- | :--- | :--- |
| `Cluster`（默认） | 任意节点收到外部流量后，可转发到集群内任意端点 | 节点 IP 可能被 SNAT 掩盖（非原始客户端 IP） | 跨节点均匀分发 | 可能二跳 |
| `Local` | 仅转发到**接收流量节点上的本地端点**；无本地端点则丢弃 | 保留原始客户端源 IP | 取决于外部 LB 能否按端点分布加权 | 无二跳 |

官方同时明确两点边界：

- **从集群内部访问 Service 的外部 IP 或 LoadBalancer IP，始终使用 `Cluster` 语义**；从集群内访问 NodePort 时，客户端自行选择目标节点也会影响实际路径。
- **`internalTrafficPolicy` 管的是 ClusterIP 的内部流量**（`Cluster` / `Local` / `PreferClose` 等，具体取值以随版本 API 为准），与 ETP 是两个字段，改错字段会出现「外部改不动、内部被丢包」的怪现象。

### 2.2 `healthCheckNodePort` 是 Local 模式的配套件

- 仅当 `type: LoadBalancer` **且** `externalTrafficPolicy: Local` 时适用；不指定则由服务控制器从 `--service-node-port-range` 自动分配。
- 外部系统（负载均衡器）探测该端口，判断「该节点是否有本服务的本地端点」；有端点才继续把外部流量发给它。
- **字段一旦设置便不可更新**；若把 Service 改成不再需要该字段的类型（如改回 `Cluster` 或改类型），更新时会被擦除。
- 在通用的 Kubernetes 云端集成里，控制器会按 ETP 自动配置外部 LB 的健康检查；但在裸金属、自建 LB、RHOSP Octavia 等场景，往往需要管理员显式打开监控器选项（见 2.4）。

### 2.3 源 IP 保留的固有代价：负载不均

Kubernetes 官方文档指出：部分云负载均衡器**不能为每个目标节点设置不同权重**，而 External LB 也**不知道每个节点上到底有几个 Pod 端点**。于是当 `NumServicePods << NumNodes` 或 `NumServicePods >> NumNodes` 时，节点级均分与实际 Pod 级负载会明显偏离；只有 Pod 数远大于或远小于节点数时才接近均衡。

> 📌 因此 ETP `Local` 的典型配合动作是：**用 `topologySpreadConstraints` / 反亲和性让每个可接收外部流量的节点都有端点**，或在 LB 侧按端点数加权；否则宁可保留 `Cluster`，改在七层用转发头获取客户端 IP。

### 2.4 平台差异：RHOSP Octavia 与健康监控器

Red Hat《RHOSP 负载均衡》明确给出两个容易踩的坑：

- 设置 ETP `Local` **需要为负载均衡器创建运行状况监控器**，否则流量可能被路由到无功能端点的节点而被丢弃。要强制 Cloud Provider OpenStack 创建监控器，需把云供应商配置中的 `create-monitor` 设为 `true`。
- **Amphora 供应商会把源 IP 替换为 Amphora 虚拟机 IP**，即使 ETP 设为 `Local` 也拿不到原始客户端 IP；**OVN 供应商不会发生这种替换**。
- RHOSP 16.2 的 OVN Octavia 供应商不支持健康监控器，因此**不支持 ETP 设为 Local**；同版本中 Amphora 对 UDP 池不支持 HTTP 监视器，会改用 `UDP-CONNECT` 监视器，且该实现仅与 OVN-Kubernetes CNI 正常工作。

### 2.5 七层：Ingress 的转发头与 PROXY 协议

OpenShift 的 `IngressController` 是 HAProxy，**它与应用之间的「客户端 IP」传递有两条独立路径**：

1. **HTTP 头路径**：`spec.httpHeaders.forwardedHeaderPolicy` 决定何时设置/追加 `Forwarded`、`X-Forwarded-For`、`X-Forwarded-Host`、`X-Forwarded-Port`、`X-Forwarded-Proto`、`X-Forwarded-Proto-Version`，Ingress Operator 据此配置 `ROUTER_SET_FORWARDED_HEADERS`。官方 API 给出的策略：

| 策略 | 行为 | 适用场景 |
| :--- | :--- | :--- |
| `Append`（默认） | 追加标头并保留已有值 | 无外部代理，或希望保留链 |
| `Replace` | 设置标头并**替换**已有 `Forwarded` / `X-Forwarded-*` | 上游不可信，防止伪造 IP |
| `IfNone` | 仅当请求尚未携带时设置 | 前面已有可信外部代理注入 |
| `Never` | 从不设置，保留已有值 | 完全由外部代理注入 |

  单条 Route 还可用注解 `haproxy.router.openshift.io/set-forwarded-headers: if-none|never` 覆盖全局策略；注意 `spec.httpHeaders.actions` **只能设置或删除，不能追加**，`X-Forwarded-For` 这类需要追加的字段必须用 `forwardedHeaderPolicy`。请求头冲突时 **Route 优先于 IngressController**，响应头则相反。

2. **PROXY 协议路径（四层传递源地址）**：对 `HostNetwork` / `NodePortService` / `Private` 端点发布策略，可分别在 `spec.endpointPublishingStrategy.hostNetwork.protocol`、`.nodePort.protocol`、`.private.protocol` 设为 `PROXY`（默认空字符串/`TCP`）。官方限制非常严格：
   - **外部 LB 必须同步使用 PROXY 协议转发**，否则在 IngressController 侧启用 `PROXY` 会直接导致连接失败；
   - 非云平台安装程序置备集群的默认 Ingress Controller 使用 Keepalived VIP 时**不支持 PROXY 协议**；
   - `LoadBalancerService` 发布策略下不支持手工配置 PROXY 协议——云平台由 Ingress Operator 按保留源地址的平台要求自动处理；
   - **passthrough 路由下集群内服务器看不到原始客户端源 IP**，需要查看 Ingress 访问日志；仅 re-encrypt 与 edge 路由由路由器设置 `Forwarded` / `X-Forwarded-For` 供应用读取。

---

## 3. 🔎 六步取证：先分清四层还是七层

### 第 1 步：确认 Service 的 ETP、健康检查端口与端点分布

```bash
oc get svc <service-name> -n <namespace> -o wide
oc get svc <service-name> -n <namespace> \
  -o jsonpath='{.spec.type}{"  ETP="}{.spec.externalTrafficPolicy}{"  HCNP="}{.spec.healthCheckNodePort}{"\n"}'
oc get endpoints <service-name> -n <namespace> -o wide
oc get endpointslices -n <namespace> -l kubernetes.io/service-name=<service-name> -o wide
oc get pods -n <namespace> -l <app-label> -o wide
```

判读：若 ETP=`Local` 但 `endpoints` 只落在少数节点，而外部 LB 把流量发往全部节点，则无端点节点必然丢包；若 `HCNP` 为空或外部 LB 未配置对应健康检查，即为黑洞根因。

### 第 2 步：核对外部负载均衡器的后端与健康检查目标

```text
检查清单（以所用 LB 官方手册为准）：
1. 后端池是否包含全部接收外部流量的工作节点？
2. 健康检查端口是否指向 healthCheckNodePort（或 LB 集成自动生成的监控器）？
3. 检查路径/协议是否与 ETP=Local 的期望一致；LB 是否把「无本地端点」的节点摘除？
4. RHOSP Octavia：provider 是 Amphora 还是 OVN？create-monitor 是否为 true？
```

### 第 3 步：区分「四层丢包」与「七层头不对」

```bash
# 从集群外对 LB 地址与单节点 NodePort 分别测试连通性
curl -v --max-time 5 http://<lb-endpoint>:<service-port>/
curl -v --max-time 5 http://<node-ip>:<node-port>/
# 在应用容器内查看看到的对端与转发头（示例为 Python 回显服务）
oc exec -n <namespace> <pod-name> -- curl -s http://127.0.0.1:8080/echo
```

判读：

- **只有部分节点 IP 的 NodePort 超时**：ETP=`Local` + 该节点无本地端点，属策略语义，不是网络故障。
- **LB 全通但应用日志只有节点/LB IP**：四层被 SNAT（`Cluster`）或七层未正确注入转发头。
- **改 PROXY 后全部连接失败**：LB 未发送 PROXY 头，或发布策略不支持手工配置 PROXY。

### 第 4 步：核对 IngressController 的发布策略与转发头策略

```bash
oc get ingresscontroller -n openshift-ingress-operator
oc get ingresscontroller default -n openshift-ingress-operator \
  -o jsonpath='{.spec.endpointPublishingStrategy}{"\n"}{.spec.httpHeaders.forwardedHeaderPolicy}{"\n"}'
oc get route <route-name> -n <namespace> \
  -o jsonpath='{.metadata.annotations.haproxy\.router\.openshift\.io/set-forwarded-headers}{"\n"}'
oc -n openshift-ingress logs deploy/router-default --tail=100 | grep -iE 'forward|proxy'
```

### 第 5 步：核对应用是否信任并解析转发头

- 应用是否配置为读取 `X-Forwarded-For` 的第一个可信地址，而不是 `RemoteAddr`？
- 若前面还有公网 CDN/WAF/负载均衡器，应把 `forwardedHeaderPolicy` 设为 `IfNone` 或 `Never` 以避免重复追加；若请求头来自不可信来源，应设为 `Replace` 防止 IP 伪造。
- **不要在不可信公网上直接信任客户端自报的 `X-Forwarded-For`**；需结合可信代理链白名单。

### 第 6 步：留存取证快照

```bash
oc get svc,endpoints,endpointslices -n <namespace> -o yaml > etp-snapshot.yaml
oc get ingresscontroller -n openshift-ingress-operator -o yaml > ingress-snapshot.yaml
oc get events -n <namespace> --sort-by=.lastTimestamp | tail -n 50 > etp-events.txt
```

---

## 4. 🛠️ 四类高频场景与处置 SOP

### 场景 A：开启 `Local` 后间歇性超时（无健康监控器）

1. 确认 `healthCheckNodePort` 已由系统分配或按规范指定（**已设置的字段不可更新**，必要时新建 Service 迁移）。
2. 在外部 LB 上配置指向该端口的健康检查，或按平台要求打开监控器（RHOSP Octavia 需 `create-monitor: true`）。
3. 用 `topologySpreadConstraints` / 反亲和把端点铺到所有对外提供服务的节点；或改回 `Cluster` 并改在七层解决源 IP。
4. 验证：逐节点探测 NodePort，有端点节点返回正常，无端点节点被 LB 摘除而非被转发流量。

### 场景 B：ETP=`Local` 后源 IP 仍是 LB/节点地址

1. 核对 `spec.externalTrafficPolicy` 是否真的为 `Local`。
2. 若是 RHOSP **Amphora** provider：官方明确源 IP 会被替换为 Amphora VM IP，需改用 OVN provider 或在七层使用转发头。
3. 若流量实际是先经 IngressController 再到 Service：Ingress 层本身会终止并重新发起连接，Service 的 ETP 保留的是「Ingress 到 Service」这一段，客户端 IP 必须从 HTTP 转发头读取。
4. 判断应用是 HTTP 还是 TCP：HTTP/HTTPS 优先用 `forwardedHeaderPolicy`；非 HTTP 的 L4 才需要 ETP `Local` + 健康监控器。

### 场景 C：`X-Forwarded-For` 重复、被覆盖或被伪造

1. 按 2.5 表选择 `forwardedHeaderPolicy`：已有可信外部代理注入时用 `IfNone` / `Never`，需要强制覆盖时用 `Replace`。
2. 单应用差异用 Route 注解 `haproxy.router.openshift.io/set-forwarded-headers`，避免改全局影响其他路由。
3. ⚠️ **不要用 `spec.httpHeaders.actions` 追加 `X-Forwarded-For`**：官方说明该字段只能 set/delete，不能 append。

### 场景 D：启用 PROXY 协议后全部连接失败

1. 核对 `endpointPublishingStrategy.type`：`HostNetwork` / `NodePortService` / `Private` 可配置 `protocol: PROXY`；`LoadBalancerService` 不支持手工配置。
2. 确认外部 LB **已同时启用 PROXY 协议**；两端必须一致，否则 HAProxy 按普通 TCP 解析会拒绝连接。
3. 若使用安装程序置备的 Keepalived VIP 默认 Ingress Controller：官方不支持 PROXY 协议，不要强行开启。
4. 回退：`oc -n openshift-ingress-operator patch ingresscontroller/default --type=merge -p '{"spec":{"endpointPublishingStrategy":{"nodePort":{"protocol":"TCP"}}}}'`（按实际发布策略选择对应子字段，先在 dev 验证）。

### 恢复验证清单

- [ ] 从集群外连续访问 LB 入口，无间歇超时，错误率回到基线
- [ ] 各接收外部流量的节点健康检查结果与本地端点分布一致
- [ ] 应用日志中的客户端地址符合合规要求（L4 真实源 IP 或 L7 可信转发头）
- [ ] `X-Forwarded-For` 链无异常重复、无不可信伪造值
- [ ] PROXY 协议两端配置一致（如启用），passthrough 路由改用 Ingress 访问日志取证
- [ ] 变更前后 Service、IngressController、LB 配置已登记

---

## 5. 🛡️ 预防、告警与 dev/prod 差异

| 维度 | dev / 测试环境 | prod 生产环境 |
| :--- | :--- | :--- |
| ETP 默认 | `Cluster` 即可，便于排障 | 需要真实源 IP 时才用 `Local`，且必须有 LB 健康检查配套 |
| 端点分布 | 单节点也可 | 用拓扑分布约束保证对外节点均有本地端点，或 LB 按端点加权 |
| 七层源 IP | 默认 `Append` | 前置可信代理时设 `IfNone`/`Never`，不可信入口前设 `Replace` 防伪造 |
| PROXY 协议 | 不建议频繁切换 | 与 LB 侧先协商再双向同时启用；先灰度一个自定义 IngressController |
| 平台核查 | 记录 CNI/LB 类型 | RHOSP 区分 Amphora/OVN 与 `create-monitor`；云平台记录 LB 版本与自动监控能力 |

**推荐告警项**（阈值以业务基线为准）：

1. `LoadBalancer` Service 开启 ETP `Local` 但 LB 后端健康节点数为 0 或持续低于预期。
2. 外部入口 5xx / 连接超时率突增，且集中在无本地端点的节点。
3. ETP `Local` 服务的端点分布与对外节点数偏差过大。
4. `IngressController` 处于 `Degraded` / `Progressing` 异常，或 `ROUTER_SET_FORWARDED_HEADERS` 与预期策略不一致。

---

## 6. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   触发：□合规审计 □发布 □LB 告警
命名空间 / Service：____________   Service type：□LoadBalancer □NodePort
externalTrafficPolicy：□Cluster □Local   healthCheckNodePort：________
端点分布节点数 / 对外服务节点数：______ / ______   CNI / LB 类型：____________
IngressController：________   发布策略：□LoadBalancerService □NodePortService □HostNetwork □Private
forwardedHeaderPolicy：□Append □Replace □IfNone □Never   PROXY 协议：□TCP □PROXY □未启用
Route 注解覆盖：____________   前置代理：□无 □CDN/WAF/LB（可信：□是 □否）
现象：□间歇超时 □健康检查全红 □源 IP 被掩盖 □XFF 重复/伪造 □启用 PROXY 后全断
取证文件：etp-snapshot.yaml / ingress-snapshot.yaml / etp-events.txt
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
恢复验证：□LB 全通 □健康检查匹配 □源 IP 合规 □XFF 链干净 □配置已登记
根因改进项 / 负责人 / 截止：________________________
```

---

## 7. 🕳️ 常见坑速查

1. **把 ETP `Local` 当「LB 自动只发给有 Pod 的节点」**：没有健康监控器时，无端点节点直接丢包。
2. **混淆 `externalTrafficPolicy` 与 `internalTrafficPolicy`**：前者管外部入口，后者管 ClusterIP 内部流量。
3. **以为 ETP `Local` 一定保留源 IP**：RHOSP Amphora provider 会替换为 Amphora VM IP；经 Ingress 入口时四层看到的也是 Ingress 地址。
4. **忘记 `healthCheckNodePort` 设置后不可更新**：改 ETP 前先规划，必要时新建 Service 迁移。
5. **用 `httpHeaders.actions` 追加 `X-Forwarded-For`**：官方只支持 set/delete，追加要用 `forwardedHeaderPolicy` 或 Route 注解。
6. **全局设 `Replace` 把前置可信代理的 XFF 抹掉**：有外部代理时应选 `IfNone` / `Never`。
7. **单边开启 PROXY 协议**：LB 不发 PROXY 头而 IngressController 设为 `PROXY`，连接会全部失败。
8. **在 `LoadBalancerService` 发布策略下手工配 PROXY**：官方不支持手工配置，由 Ingress Operator 处理。
9. **需在 passthrough 路由里靠 HTTP 头拿源 IP**：passthrough 下服务器看不到原始源 IP，应查 Ingress 访问日志。
10. **忽略负载不均**：Endpoint 数远少于节点数时 ETP `Local` 会造成热点，应做拓扑分布或 LB 加权。

---

## 8. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| `externalTrafficPolicy` `Cluster`/`Local` 语义、`healthCheckNodePort` 仅用于 LoadBalancer+Local、源 IP 保留的权重局限、LB finalizer | Kubernetes《Create an External Load Balancer》 |
| ETP 与 `internalTrafficPolicy` 字段定义、集群内访问外部 IP 保持 `Cluster` 语义、`healthCheckNodePort` 设置后不可更新 | Red Hat OpenShift《Service [v1]》API 参考 |
| `Local` 保留源 IP、`Cluster` 掩盖源 IP、两者的适用场景 | Red Hat KB 7028639 |
| `forwardedHeaderPolicy` 四策略、Route 注解、`actions` 不能追加、请求/响应头优先级 | Red Hat《Using X-Forwarded headers》《HTTP header configuration》《IngressController [operator.openshift.io/v1]》 |
| PROXY 协议适用发布策略、与 LB 双向一致要求、Keepalived VIP 与 passthrough 限制 | Red Hat《为 Ingress Controller 配置 PROXY 协议》 |
| Octavia Amphora 替换源 IP、OVN 不替换、`create-monitor: true`、RHOSP 16.2 OVN 不支持 ETP Local | Red Hat《RHOSP 负载均衡》 |

> 📌 **版本差异**：`internalTrafficPolicy` 的可用枚举（如 `PreferClose`）、各云平台 LoadBalancer 对 PROXY 协议与健康检查的自动化程度、`IngressController.endpointPublishingStrategy` 的可更新性、以及 RHOSP/Octavia 各版本的监控器支持范围均随版本变化，**以随集群版本与云平台官方手册为准**。本文所有节点、Service、路由、LB 地址均为 `<...>` 占位符，不含真实主机名、账号或凭据。
