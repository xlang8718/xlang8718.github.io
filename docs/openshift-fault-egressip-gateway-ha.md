# OpenShift 故障专项：EgressIP 网关故障转移失败与出口流量中断

> **本文是「OpenShift 典型故障专项」第 8 篇**，是 [⑤ 网络架构](/openshift-troubleshooting) 中 OVN-Kubernetes 出口网关与 EgressIP 部分的单场景深化。本文只讲一类极易被误判为「外部防火墙改了」或「业务侧域名解析异常」的故障：**出口网关节点重启/宕机后，EgressIP 已漂移到备用节点，状态也显示已分配，但 Pod 访问外部系统的源 IP 不对、连接超时或 SNAT 不生效**。
>
> 官方依据：Red Hat《Configuring gateway mode》（`routingViaHost` 的 Shared / Local 语义、`ipForwarding`）、《Assigning an egress IP address to a namespace》（`k8s.ovn.org/egress-assignable` 标签、分配前置条件）、《Understanding EgressIP failover control》与《EgressIP failover settings》（`reachabilityTotalTimeoutSeconds` 取值表与默认 1 秒）、以及公开缺陷 OCPBUGS-63459（双栈故障切换时 IPv6 DAD 误禁用出口地址，4.18.z 修复）。
>
> 相关阅读：[⑤ 网络架构](/openshift-troubleshooting) · [专项：Geneve 大包不通（6081/MTU）](/openshift-fault-ovn-geneve-mtu) · [专项：默认 Ingress 证书过期与分片失配](/openshift-fault-ingress-cert-sharding)

---

## 1. 🎬 故障现场：IP 漂过去了，流量却断了

```text
T+0    业务告警：外部合作方白名单校验失败，业务 Pod 访问外部接口 100% 超时
T+3min 查看 EgressIP：status.items[].node 已从 <egress-node-a> 变为 <egress-node-b>
       oc get co network → AVAILABLE=True，OpenShift-ovn-kubernetes Pod 全 Running
T+8min 运维排查外部防火墙：白名单里两个出口 IP 都在，规则未动
T+15min 在备用节点抓包：看不到来自业务 Pod 的 SNAT 报文，或源 IP 不是 EgressIP
T+30min 手工把 EgressIP 删掉重建 → 恢复；但根因未定位，下次节点重启必然复现
```

迷惑点在于：**EgressIP 对象「看起来」切换成功了**。实际上从「判定原节点不可达」→「把 EgressIP 分配到新节点」→「新节点落地 SNAT/IP 规则与 OVN 逻辑路由策略」→「外部网络按新源 IP 放行」是一条完整链路，任一环断裂都会表现为「出口不通」。更常见的是三条相互独立的故障线：

```text
线 A：前置条件不齐 / 分配分散不均
      → 节点未打 egress-assignable 标签、标签节点数 < EgressIP 数、host-cidrs 注解缺失
      → EgressIP 一直 Unassigned 或全挤在同一个节点上，单点无高可用
线 B：可达性检测与故障转移参数不当
      → reachabilityTotalTimeoutSeconds=0 关闭了检查（无自动故障转移）
      → 或值过大，切换窗口长得超出业务超时；切换后外部白名单/ARP 表未收敛
线 C：出口路径与双栈/版本缺陷
      → 网关模式（routingViaHost）与主机路由/二级网卡 IP 转发不匹配
      → 或命中 OCPBUGS-63459 一类双栈故障切换时 IPv6 DAD 误禁用的缺陷
```

> ⚠️ **先留证再动手**：保存 `oc get egressip.k8s.ovn.org -A -o yaml`、`oc get network.operator cluster -o yaml`、`oc get nodes --show-labels`、新旧出口节点的 `ip addr` / `ip rule` / `iptables-save`（含 `ip6tables-save`）以及 `tcpdump` 抓包。**不要第一反应就删除重建 EgressIP 对象**，那会抹掉分配历史与事件，也让下一次故障无法复现定位。

---

## 2. 🔬 机理：EgressIP 分配、可达性检测与网关模式

### 2.1 EgressIP 生效的四项前置条件

按 Red Hat 官方要求，命名空间/Pod 的出口流量要获得稳定源 IP，必须同时满足：

1. 集群中至少有一个节点带 `k8s.ovn.org/egress-assignable: ""` 标签，允许承载 EgressIP。
2. 存在 `EgressIP` 对象（`k8s.ovn.org/v1`），通过 `namespaceSelector` / `podSelector` 选中目标命名空间或 Pod，并声明一个或多个 `egressIPs`。
3. 承载节点上确实存在该 EgressIP 所属网段与接口，节点具备 `k8s.ovn.org/host-cidrs` 注解（社区文档给出的校验字段）。
4. 若 EgressIP 挂在辅助网卡（二级 NIC）上，须在该网卡启用 IP 转发（官方要求用 Node Tuning Operator 或 `gatewayConfig.ipForwarding` 相关配置处理，具体以随版本官方手册为准）。

> 📌 **官方强提醒**：**先给节点打标签，再创建 EgressIP 对象**。若先建对象，平台可能把所有 EgressIP 都分配到第一个带标签的节点，导致「名义上多个出口 IP、实际上单点承载」。同时，`egress-assignable` 节点数应 **≥** EgressIP 对象中声明的 IP 数，否则多出的 IP 会保持未分配。一个 Pod 同时匹配多个 EgressIP 对象时，官方**不保证**使用其中哪一个地址。

```bash
# 查看哪些节点允许承载 EgressIP
oc get nodes -l k8s.ovn.org/egress-assignable

# 查看 EgressIP 分配结果（status.items[].node 是当前承载节点）
oc get egressip.k8s.ovn.org -A -o yaml

# 检查承载节点的 host-cidrs 注解是否缺失
oc get node <egress-node> -o jsonpath='{.metadata.annotations.k8s\.ovn\.org/host-cidrs}{"\n"}'
```

### 2.2 `reachabilityTotalTimeoutSeconds`：决定「多久才切」

EgressIP 的可达性检查由 Cluster Network Operator 的 `Network` 自定义资源控制，路径为 `spec.defaultNetwork.ovnKubernetesConfig.egressIPConfig.reachabilityTotalTimeoutSeconds`：

| 参数值（秒） | 可访问性检查 | 故障转移影响 |
| :--- | :--- | :--- |
| `0` | **禁用**可达性检查 | **无自动故障转移**；仅适用于由外部系统自行做节点健康监控与切换的场景 |
| `1 ~ 60` | 设置可达性探测的总超时 | 直接决定检测时间，是完整故障切换时间的**下限**；值越小切换越快但探测流量越多 |

官方明确：**默认值为 `1` 秒**，可取最大整数为 `60`。官方同时强调，配置多个出口节点时，新节点恢复的完整切换时间应为「几秒或更长」——因为新的 IP 分配只能在超时窗口届满且无需成功检查之后才开始。因此把该值设为 `0`、或误以为「节点 Ready 就会秒切」，是两类最常见的认知偏差。

```bash
# 备份现有网络配置（变更前必做）
oc get network.operator cluster -o yaml > network-config-backup.yaml

# 查看当前 egressIPConfig
oc get network.operator cluster -o yaml | grep -A 6 'egressIPConfig'

# 调整故障转移超时（示例值 5 秒，需按业务容忍窗口确定）
oc edit network.operator cluster
```

```yaml
# 片段：spec.defaultNetwork.ovnKubernetesConfig
defaultNetwork:
  ovnKubernetesConfig:
    egressIPConfig:
      reachabilityTotalTimeoutSeconds: 5
    gatewayConfig:
      routingViaHost: false
```

### 2.3 网关模式 Shared / Local 决定「流量从哪条路出去」

`gatewayConfig.routingViaHost` 控制 Pod 出口流量如何离开集群（具体字段与默认值以随版本官方手册为准）：

- `false`（Shared，默认）：Pod 出口不经过主机网络堆栈，由 OVS 直接输出到节点 IP 接口；**主机内核路由表中的特殊路由不生效**。
- `true`（Local）：Pod 出口经托管 Pod 的节点主机网络堆栈，适用主机路由表；若还需要让主机为与 OVN-Kubernetes 无关的流量做路由，需配合 `gatewayConfig.ipForwarding: Global`。注意该模式会失去 OVS 硬件卸载的性能收益，且切换网关模式期间工作负载与服务流量会受影响，直到 CNO 推送完成。

> 📌 **关键边界**：EgressIP 流量**始终通过分配了该 EgressIP 的网络接口出口**；东西向流量（含 `Pod → Node IP`）不包含在 EgressIP 作用范围内（ovn-kubernetes.io 文档）。因此「在主机主路由表加了一条静态路由，EgressIP 却没走」并非 BUG，而是 Shared 模式的设计限制。

---

## 3. 🔎 六步取证：把 A/B/C 三条线一次分开

### 第 1 步：确认 CNI 类型与 EgressIP 分配状态

```bash
oc get network.config cluster -o jsonpath='{.status.networkType}{"\n"}'
# 非 OVNKubernetes 则本文不适用
oc get egressip.k8s.ovn.org -A -o yaml
# 关注 spec.egressIPs、namespaceSelector/podSelector、status.items[].node、status.items[].egressIP
```

判据：`status.items[].node` 为空 → 分配未完成（转线 A）；已变为备用节点但仍不通 → 转线 B/C。

### 第 2 步：核对标签、注解与 IP 数量关系

```bash
oc get nodes -l k8s.ovn.org/egress-assignable -o custom-columns=NAME:.metadata.name,CIDRS:.metadata.annotations.k8s\.ovn\.org/host-cidrs
# 标签节点数必须 >= EgressIP 对象中的 IP 数；host-cidrs 注解缺失会破坏冲突保护/分配判断
```

### 第 3 步：确认故障转移检测是否被关闭

```bash
oc get network.operator cluster -o jsonpath='{.spec.defaultNetwork.ovnKubernetesConfig.egressIPConfig.reachabilityTotalTimeoutSeconds}{"\n"}'
# 输出 0 → 已达「禁用自动故障转移」状态；输出空 → 走平台默认值（以随版本官方手册为准）
```

### 第 4 步：在承载节点核对地址、策略路由与 SNAT 规则

```bash
# 在 status.items[].node 指向的当前承载节点上执行
oc debug node/<egress-node> -- chroot /host bash -c '
  ip addr show <egress-interface>
  ip rule show
  iptables-save | grep -i OVN-KUBE-EGRESS-IP
  ip6tables-save | grep -i OVN-KUBE-EGRESS-IP
'
```

判据：地址不在指定接口上、SNAT 规则缺失或仍指向旧节点 → 切换未完成 / 二级网卡配置不全；规则存在但报文不出接口 → 查 IP 转发与底层路由。

### 第 5 步：从业务 Pod 生成可复现的出口探测

```bash
# 观察外部看到的源 IP 是否为期望的 EgressIP，并验证连通性
oc exec -n <app-namespace> <app-pod> -- curl -sS -4 --max-time 5 <external-probe-url>
oc exec -n <app-namespace> <app-pod> -- curl -sS -6 --max-time 5 <external-probe-url>
# 在出口节点底层接口抓包，确认 SNAT 后的源地址
oc debug node/<egress-node> -- chroot /host tcpdump -ni <egress-interface> host <egress-ip> -c 100
```

### 第 6 步：核对版本与已知缺陷

对照集群 `clusterversion` 与 z-stream release notes，检查是否命中已知故障切换缺陷。例如 **OCPBUGS-63459**：在双栈、专用网关节点场景下，EgressIP 从故障节点移走后，IPv6 的重复地址检测（DAD）可能误将新节点上的 Egress IPv6 地址禁用，导致切换后 IPv4/IPv6 外部通信失败；官方在 4.18.z 修复中让故障切换期间 Egress IPv6 跳过 DAD 检查。**具体修复版本与 errata 号以对应 z-stream 官方文档为准**，不要凭记忆固化。

```bash
oc get clusterversion
oc get network.operator cluster -o jsonpath='{.status.conditions[*].type}{"\n"}'
```

---

## 4. 🛠️ 处置 SOP：按线选路，禁止盲删重建

### 线 A：分配前置条件不全

1. 先打标签再建对象：`oc label node <egress-node-a> k8s.ovn.org/egress-assignable=""`，对 `<egress-node-b>` 同样操作；**至少两个在不同故障域的节点**。
2. 确认 `egress-assignable` 节点数 ≥ EgressIP 数；若 EgressIP 全挤在一台节点，检查是否曾「先建对象后打标签」，必要时在变更窗口内按官方流程重新分配。
3. 核对 `k8s.ovn.org/host-cidrs` 注解；节点注解缺失时按官方要求恢复，或清理陈旧节点对象后再依赖冲突检测。
4. 若 EgressIP 位于辅助网卡，通过 Node Tuning Operator 配置二级网卡 IP 转发，并确认该网卡承载目标网段与网关。

### 线 B：检测超时或外部收敛问题

1. `reachabilityTotalTimeoutSeconds=0` 时，按业务容忍窗口设为 `1~60` 的合理值（如 `5`），并通过 `oc get network.operator cluster -o yaml` 验证嵌套缩进正确。
2. 切换完成后，验证外部防火墙/上游路由器/合作方白名单已对新承载节点与源 IP 放行；EgressIP 切换不改变「外部需要同时放行两个出口地址」的要求。
3. 排查 ARP/ND、上游 MAC 表与云环境安全组是否仍绑定旧节点；RHOSP 环境下 neutron 保留端口在故障转移时会被删除重建，其浮动 IP 关联会丢失，需要管理员手工重新分配（官方明确说明）。

### 线 C：网关模式与版本缺陷

1. 核对 `spec.defaultNetwork.ovnKubernetesConfig.gatewayConfig.routingViaHost` 是否符合当前主机路由设计；需要主机内核路由表时再评估切 Local 模式，并**在变更窗口执行**（官方明确切换期间会影响工作负载与服务流量）。
2. 双栈环境切换后 IPv6 不通、IPv4 正常且命中 OCPBUGS-63459 特征时，按对应 z-stream errata 升级，不通过手工删 IPv6 地址绕过。
3. 若已完成全部校验仍不通，收集 `oc adm must-gather` 与出口节点 `ovnkube-node` 日志，附 EgressIP YAML 与抓包结果提交支持单。

### 恢复验证清单

- [ ] `oc get egressip.k8s.ovn.org -A` 中每条 IP 的 `status.items[].node` 指向健康承载节点
- [ ] 承载节点上存在该地址、SNAT 规则与正确策略路由
- [ ] 业务 Pod 访问 `<external-probe-url>` 的 IPv4/IPv6 均通，外部看到的源 IP 为期望值
- [ ] 模拟一次承载节点重启，验证在 `reachabilityTotalTimeoutSeconds` + 收敛时间内自动恢复
- [ ] 外部白名单、上游路由/ARP 与监控告警基线已同步更新

---

## 5. 🛡️ 预防、告警与 dev/prod 差异

| 维度 | dev / 测试环境 | prod 生产环境 |
| :--- | :--- | :--- |
| 承载节点 | 2 个普通节点即可验证切换流程 | 至少 2 个跨故障域（不同机柜/可用区）的专用网关节点，标签先于 EgressIP 创建 |
| 超时设置 | 可用默认 1 秒快速反馈 | 按业务连接超时与探测流量权衡 `1~60`，并在变更窗口演练 |
| 地址规划 | 接口网段与 EgressIP 同段即可 | 与外部白名单一一登记；双栈需分别验证 IPv4/IPv6 |
| 变更管控 | 可直接 `oc edit network.operator cluster` | 先备份 `network-config-backup.yaml`，再变更 `gatewayConfig` / `egressIPConfig`，并评估流量影响 |
| 告警建议 | 记录状态即可 | 监控 `status` 未分配、承载节点 NotReady、切换耗时超阈值、外部探测失败 |

**推荐告警项**（阈值以业务基线为准）：

1. 任意 `EgressIP` 的 `status.items` 为空或数量少于 `spec.egressIPs`。
2. 所有 EgressIP 集中在同一节点（实际失去高可用）。
3. `egress-assignable` 节点数 < EgressIP 数。
4. `reachabilityTotalTimeoutSeconds` 被设为 `0` 而外部系统并未接管故障转移。
5. 从业务 Pod到 `<external-probe-url>` 的出口探测连续失败，或外部观测到的源 IP 偏离登记值。

---

## 6. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □节点重启触发
现象：□EgressIP 未分配 □切换后源 IP 不对 □仅 IPv6 不通 □外部白名单失败 □全部出口超时
集群版本：____________   网络类型：□OVNKubernetes □OpenShiftSDN
EgressIP 对象：____________   spec.egressIPs：____________   status.items[].node：____________
标签节点：____________   host-cidrs 注解：□齐全 □缺失
reachabilityTotalTimeoutSeconds：______（0=禁用自动切换）   gatewayConfig.routingViaHost：______
取证：□egressip YAML □network.operator □ip addr/ip rule □iptables/ip6tables □tcpdump □clusterversion
故障线判定：□A 前置条件/分配 □B 检测超时/外部收敛 □C 网关模式/版本缺陷
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
恢复验证：□分配正常 □SNAT 正常 □IPv4 通 □IPv6 通 □外部源 IP 符合登记 □重启演练通过
根因改进项 / 负责人 / 截止：________________________
```

---

## 7. 🕳️ 常见坑速查

1. **先建 EgressIP 后打标签**：所有 IP 可能挤到第一台带标签的节点，看似配置正确实则无高可用。
2. **把 `reachabilityTotalTimeoutSeconds: 0` 当成「更快切换」**：它恰恰是**关闭**可达性检查、禁用自动故障转移。
3. **只看节点 Ready 与 `co network` 健康**：EgressIP 切换是控制面决策 + 数据面 SNAT/路由落地，两者都要验。
4. **在 Shared 模式下依赖主机主路由表给出口指路**：Shared 模式 OVS 直接输出到节点 IP 接口，主机特殊路由不生效。
5. **二级网卡承载 EgressIP 却未启用 IP 转发**：官方要求通过 Node Tuning Operator 在二级 NIC 启用，否则切换后出口不通。
6. **只放行一个出口 IP 的外部白名单**：故障转移后源 IP 会变，外部须同时放行所有候选 EgressIP。
7. **双栈切换后只测 IPv4**：OCPBUGS-63459 一类缺陷表现为 IPv6 DAD 误禁用，须双栈分别探测。
8. **把 `Pod → Node IP` 当作 EgressIP 路径**：东西向流量不在 EgressIP 作用范围内。
9. **一出问题就删 EgressIP 重建**：丢失现场与分配历史；先取证再按线处置。
10. **RHOSP 环境忽略 neutron 保留端口浮动 IP**：故障转移会重建保留端口，浮动 IP 关联需手工恢复。

---

## 8. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| `routingViaHost` true=Local（经主机路由表）/ false=Shared（OVS 直出节点 IP 接口）；切换期间影响流量 | Red Hat《Configuring gateway mode》/《Configuring a gateway》 |
| `ipForwarding: Global` 与 Local 模式配合场景 | 同上 |
| `k8s.ovn.org/egress-assignable` 标签、先打标签再建对象、标签节点数 ≥ EgressIP 数 | Red Hat《Assigning an egress IP address》/ OVN-Kubernetes 文档 |
| `reachabilityTotalTimeoutSeconds` 0~60、默认 1 秒、0 禁用可达性检查、定义切换时间下限 | Red Hat《Understanding EgressIP failover control》/《EgressIP failover settings》/《egressIPConfig 对象》 |
| EgressIP 流量始终经分配地址的接口出口；东西向流量排除；二级 NIC 需 IP 转发；`host-cidrs` 注解 | OVN-Kubernetes 官方《EgressIP》 |
| 故障切换时 Egress IPv6 跳过 DAD 检查以修复切换后断连 | OCPBUGS-63459（4.18.z 修复） |
| RHOSP 保留端口故障转移时删除重建、浮动 IP 关联丢失 | Red Hat《Configuring egress IPs for OVN-Kubernetes》 |

> 📌 **版本差异**：OCPBUGS-63459 的修复 z-stream、errata 号，`gatewayConfig.ipForwarding` 新装与升级默认值的差异，以及 `reachabilityTotalTimeoutSeconds` 平台默认值的演进，均**以随集群版本官方手册与 release notes 为准**。本文所有地址均为 RFC 5737 / RFC 1918 文档示例地址或 `<...>` 占位符，节点名、接口名、外部探测地址与凭据均未固化真实值。
