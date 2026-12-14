# OpenShift 故障专项：OVN-Kubernetes Geneve 大包不通（6081 端口被拦与 100 字节 MTU 开销）

> **本文是「OpenShift 典型故障专项」第 6 篇**，是 [⑤ 网络架构](/openshift-troubleshooting) 中 OVN-Kubernetes Overlay 部分的单场景深化。本文只讲一类最容易被误判为「应用 BUG」的故障：节点全部 Ready、OVN Pod 全部 Running，但**跨节点 Pod 之间大包不通、小包正常**——原因要么是节点间 UDP 6081 被防火墙/安全组拦掉，要么是 cluster MTU 没有为 Geneve 封装预留 100 字节，要么命中了特定版本的 Service + 大 UDP 报文缺陷。
>
> 官方依据：Red Hat《Changing the MTU for the cluster network》（OVN-Kubernetes 开销 100 字节、取集群最低节点硬件 MTU 再减开销）、《Networking requirements》（节点间放行 UDP 6081）、《Using the ovnkube-trace utility to trace OpenFlow》（`ovnkube-trace` 用法）、Red Hat KB 7129864（节点 Ready 但 6081 仍可能被拦）、以及公开缺陷 OCPBUGS-50512 / 50583 系列（经 Service IP 发大于 MTU 的 UDP 报文失败，改用 Pod IP）与 OCPBUGS-41124（仅 OVS offload 节点、大 UDP 接收失败，已 Won't Do）。
>
> 相关阅读：[⑤ 网络架构](/openshift-troubleshooting) · [⑦ 可观测性与告警](/openshift-inspection) · [专项：一条坏 Route 让整个集群入口 503](/openshift-fault-router-reload)

---

## 1. 🎬 故障现场：小包 ping 通，大包全丢

```text
T+0    业务反馈：跨节点调用偶发超时，日志里是「连接已建立但收不到响应」
T+5min 运维验证：Pod 之间 ping 小包 64 字节 → 通
        ping -s 2000 大包 → 100% 丢包；TCP 长连接正常，UDP 大数据报全丢
T+15min 查看节点：全部 Ready；openshift-ovn-kubernetes 命名空间 Pod 全 Running
        oc get co network → AVAILABLE=True，没有任何 DEGRADED
T+30min 有人重装-ovnkube Pod、重启节点 —— 症状依旧，因为问题不在 Pod 生命周期
```

最迷惑人的地方：**控制面看起来完全健康**。OVN-Kubernetes 的 Overlay 是数据面封装，控制面健康不代表封装报文能穿过底层网络。三条独立的故障线会呈现几乎相同的「大包不通」表象：

```text
线 A：节点间 UDP 6081 被拦（防火墙/安全组/ACL）
      → 跨节点 Pod 通信整体异常，封装报文有去无回
线 B：cluster MTU 未预留 100 字节开销
      → 封装后超过底层 MTU，被丢弃或需要分片；小包正常、大包丢
线 C：特定版本 Service + 大 UDP 缺陷（OCPBUGS-50512/50583 系列）
      → Pod 经自己的 Service IP 发大 UDP 失败，直连 Pod IP 正常
```

> ⚠️ **先留证再动手**：保存 `oc get network.config cluster`、`oc get network.operator cluster -o yaml`、源/目的节点的 `tcpdump -ni <underlay> udp port 6081` 抓包、ovnkube-trace 输出与对应版本 errata 号。**不要先重建 OVN Pod 或重启节点**，那不解决封装/防火墙/MTU 三类问题，反而丢现场。

---

## 2. 🔬 机理：Geneve 封装、100 字节开销与不可变的 6081 端口

### 2.1 三条故障线必须分开判定

| 判据 | 线 A：6081 被拦 | 线 B：MTU 开销不足 | 线 C：Service+大 UDP 缺陷 |
| :--- | :--- | :--- | :--- |
| 跨节点小包 | 不通或异常 | 通 | 通 |
| 跨节点大包 | 不通 | 不通 | 直连 Pod IP 时通 |
| 同节点 Pod | 正常 | 正常 | 正常 |
| tcpdump 抓 6081 | 有去无回 / 完全无 | 有去有回但报文 > 底层 MTU | 有报文 |
| 是否版本相关 | 否（迁移/网络变更后出现） | 否（配置问题） | 是（特定 4.x.z 之前） |
| 典型触发 | 从 SDN 迁移到 OVN、新增安全组 | 新增不同 MTU 节点、硬件 MTU 改小 | Pod 经 Service IP 发大 UDP |

### 2.2 为什么是 100 字节

官方口径：`Cluster network MTU = 硬件 MTU − 100`（OVN-Kubernetes；旧的 OpenShift SDN 为 50）。若集群节点硬件 MTU 不一致，须取**集群中最低节点 MTU 再减 100**。例如部分节点 9001、部分 1500，则 cluster MTU 必须设为 1400。安装时 CNO 会自动探测主接口 MTU，但混合 MTU 环境、后加节点、底层改成 jumbo frame 都可能让探测值与实际情况脱节。

```bash
# 查看当前 cluster network MTU 与网络类型
oc describe network.config cluster
# 期望 Status 段：Network Type: OVNKubernetes，Cluster Network MTU: 1400
oc get network.config cluster -o jsonpath='{.status.clusterNetworkMTU}{"\n"}{.status.networkType}{"\n"}'
```

> 📌 曾有人按 Geneve 报头逐项累加算出理论开销约 58 字节（IPv6 端点再加 20），并提了 `OCPBUGS-14938` 请求重估，但该单以 Won't Do 关闭；**官方文档与 CNO 至今仍按 100 字节执行，排障以 100 为准**。

### 2.3 UDP 6081：安装后不可更改

OVN-Kubernetes 的封装端口默认是 UDP `6081`（Geneve），**集群安装后不可更改**。安装与云环境迁移的端口表都要求「所有节点到所有节点」放行 6081（与 VXLAN 4789、10256、NodePort 30000–32767 并列）。Red Hat KB 7129864 明确指出：即使所有节点 Ready、OVN Pod 全部 Running，6081 仍可能被防火墙/安全组阻断，**尤其在从 OpenShift SDN 迁移到 OVN-Kubernetes 之后**——旧的放行清单里没有 6081。

---

## 3. 🔎 六步取证：把 A/B/C 三条线一次分开

### 第 1 步：确认 CNI 类型与端口策略

```bash
oc get network.config cluster -o jsonpath='{.status.networkType}{"\n"}'
# OVNKubernetes → 用 Geneve/6081；OpenShiftSDN → 用 VXLAN/4789，本文不适用
```

### 第 2 步：在源、目的节点同时抓 6081 封装报文

```bash
# 在底层物理接口（underlay）上抓，不是在 ovn-k8s-mp0 上抓
oc debug node/<源节点> -- chroot /host tcpdump -ni <主接口> udp port 6081 -c 200
oc debug node/<目的节点> -- chroot /host tcpdump -ni <主接口> udp port 6081 -c 200
```

- **有去无回** → 线 A：中间防火墙 / 云安全组 / 主机 iptables 单边拦截。
- **有去有回但应用收不到** → 转线 B（MTU）与数据面丢包。

### 第 3 步：核对节点硬件 MTU 与 cluster MTU 的关系

```bash
oc debug node/<节点> -- chroot /host ip -d link show <主接口>   # 看 mtu 与 maxmtu
# 校验：clusterNetworkMTU == min(各节点硬件 MTU) - 100
oc get network.operator.openshift.io cluster -o yaml | grep -A4 ovnKubernetesConfig
```

### 第 4 步：从 Pod 内用 ICMP 实测无碎片上限

```bash
oc rsh -n <命名空间> <源Pod> -- sh -c 'ping -M do -s 1372 <目的Pod IP> -c 3'
# cluster MTU 1400 时，ICMP 无碎片负载上限约 1400-20(ICMP)-20(IP)=1360；
# UDP 负载阈值经验公式：cluster MTU - 100(OVNK) - 20(IP)
# 逐步增大 -s，找到第一个丢包点，验证是否与 MTU 配置吻合
```

### 第 5 步：用 ovnkube-trace 看逻辑路径（区分控制面与数据面）

```bash
# 4.14+：二进制在 ovnkube-control-plane Pod 的 ovnkube-cluster-manager 容器
POD=$(oc get pods -n openshift-ovn-kubernetes -l app=ovnkube-control-plane \
  -o name | head -1 | awk -F '/' '{print $NF}')
oc cp -n openshift-ovn-kubernetes "$POD":/usr/bin/ovnkube-trace \
  -c ovnkube-cluster-manager ovnkube-trace
chmod +x ovnkube-trace && ./ovnkube-trace -help
# 4.12 及更早用 -l app=ovnkube-master，且无 -c 容器参数

./ovnkube-trace -src-namespace=<命名空间> -src=<源Pod> \
  -dst-namespace=<命名空间> -dst=<目的Pod> \
  -udp -dst-port=19765 -loglevel=2
```

> ⚠️ **ovnkube-trace 的边界**：它模拟的是 OVN 逻辑流与 OVS 流表（软件路径），**不验证**物理网络是否放行 6081，**也不考虑 MTU 分片**。全部 `indicates success` 而实际不通，恰恰说明要转向 6081 放行与 MTU 两个方向，而不是继续查 ACL。

### 第 6 步：对照版本缺陷

```bash
oc get clusterversion version -o jsonpath='{.status.desired.version}{"\n"}'
# 若「Pod 经自己的 Service IP 发大 UDP 失败、直连 Pod IP 正常」→ 查 50512/50583 系列 errata
# 若「仅开启 OVS hardware offload 的 worker 大包丢」→ 参考 OCPBUGS-41124（已 Won't Do）
```

---

## 4. 🚑 处置 SOP（按故障线分别对号入座）

```text
1. 留证（第 3 节六步），通报业务：跨节点大包业务暂时降级
2. 判定故障线：
     线 A（6081 被拦）→ 找网络/安全团队放行所有节点间 UDP 6081；
                        迁移自 SDN 时重点复查旧放行清单是否遗漏 6081
     线 B（MTU 不足）→ 按官方流程重算并迁移 cluster MTU：
                        cluster MTU = 最低硬件 MTU - 100
                        （迁移是破坏性的，至少两次滚动重启，见官方 Changing the MTU）
     线 C（版本缺陷）→ 升级到已修复的 4.x.z errata；临时规避用 Pod IP 直连验证
3. 逐条验证：小包→大包→Service→业务端口，每一步抓包确认
4. 恢复后保留抓包与 trace 输出归档，写复盘
```

> ⚠️ **cluster MTU 迁移是破坏性操作**：官方明确至少需要两次滚动重启，部分节点在重启期间不可用；短超时应用会在迁移中中断。**必须在变更窗口执行，迁移过程中不能回滚 MTU 值**（完成后才可回退），务必先在测试集群演练。

### ⚠️ 不要做的事

- **不要重建 OVN Pod / 重启节点来「修复」**：三条线都不是 Pod 生命周期问题。
- **不要试图改 `genevePort`**：官方明确安装后不可更改。
- **不要只在 ovn-k8s-mp0 上抓包**：封装发生在 underlay，要在物理接口抓 6081。
- **不要把 ovnkube-trace 全 success 当成网络正常**：它不校验物理放行与 MTU。
- **不要直接照理论 58 字节算出新 MTU**：CNO 与官方文档按 100 字节执行。
- **不要在生产直接 `ping -M do` 打满 MTU 边界**：先用测试 Pod，避免影响业务带宽。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `oc get co network` | `AVAILABLE=True / DEGRADED=False` |
| 节点间 `tcpdump udp port 6081` | 双向都有封装报文 |
| `clusterNetworkMTU` | 等于最低硬件 MTU − 100 |
| Pod 小包 `ping` | 跨节点通 |
| Pod 大包（边界内） | 跨节点通，无碎片丢弃 |
| ovnkube-trace（udp） | 双向 `indicates success` |
| 业务 Service/UDP | 大包经 Service 可达（版本缺陷已修复或规避） |

---

## 5. 🛡️ 预防：把 MTU 与 6081 纳入变更门禁

```text
安装/迁移前（强制）
□ 网络团队确认所有节点间放行 UDP 6081（及 IPsec 时的 500/4500）
□ 从 SDN 迁移到 OVN-Kubernetes 时，重新核对防火墙放行清单
□ 记录集群硬件 MTU 基线；cluster MTU = 最低硬件 MTU - 100

变更中
□ 新增节点前确认其硬件 MTU 不低于集群基线；混合 MTU 需按最低值重算
□ 底层网络改 jumbo frame 时，同步规划 cluster MTU 迁移（两次滚动重启）

变更后
□ 部署一个跨节点大包探测（Pod 间定时 UDP/ICMTU 探测）并接入告警
□ 跟进集群 z-stream errata，核对网络相关缺陷是否已修复
```

### 建议补进 [⑦ 可观测性与告警](/openshift-inspection) 的规则

| 告警 / 指标 | 建议 | 说明 |
| :--- | :--- | :--- |
| 节点间 6081 封装报文突降为 0 | 立即告警 | 最直接捕获线 A |
| 跨节点 Pod 大包探测失败率 | 立即告警 | 捕获线 B/C，小包探测发现不了 |
| `ovn-kubernetes` Pod 重启 / OVS 断连 | 关联告警 | 与封装层故障交叉验证 |
| `network` ClusterOperator DEGRADED | 立即告警 | 控制面视角 |
| 集群版本落后于最新 z-stream | 定期提醒 | 线 C 的版本缺陷靠升级解决 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 6081 验证 | 可故意用防火墙拦 6081 复现「全节点 Ready 但跨节点不通」 | 只在变更窗口验证放行，禁止在线上做拦截实验 |
| MTU 迁移 | 随意改 cluster MTU 观察两次滚动重启 | 必须变更窗口 + 备份 + 业务超时评估 |
| 大包探测 | 自建测试 Pod 用 `ping -M do -s` 找边界 | 部署常驻探测并接告警 |
| 缺陷复现 | 可用低版本验证 OCPBUGS 场景 | 直接升级到修复版本，不在生产复现 |
| 抓包 | 可长时间抓包 | 抓取限定 `-c` 包数，避免磁盘打满 |

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
现象：□小包通大包不通 □跨节点全不通 □仅 Service 大 UDP 失败 □仅 offload 节点丢包
集群版本：____________   网络类型：□OVNKubernetes □OpenShiftSDN
取证：□network.config □network.operator □节点 ip -d link □6081 抓包
      □ping -M do □ovnkube-trace □clusterversion
clusterNetworkMTU：______   最低硬件 MTU：______   期望值（最低-100）：______
6081 抓包结果：□有去有回 □有去无回 □完全无
故障线判定：□A 6081 被拦 □B MTU 开销不足 □C 版本缺陷
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否做过 MTU 迁移：□否 □是（变更窗口：______，两次重启是否完成：□是 □否）
恢复验证：□co network 健康 □6081 双向 □小包通 □大包通 □Service 大 UDP 通
根因改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **只看节点 Ready 与 OVN Pod Running 就断定网络正常**：Overlay 是数据面，控制面不反映封装/防火墙问题。
2. **在 ovn-k8s-mp0 上抓 6081**：抓不到，要在物理 underlay 接口抓。
3. **拿 ovnkube-trace 全 success 当结论**：它不测物理放行与 MTU。
4. **按 58 字节理论值算 MTU**：官方按 100，照理论值配会继续丢包。
5. **混合 MTU 环境用最高值算**：必须取最低节点 MTU 再减 100。
6. **迁移 MTU 中途回滚**：官方禁止，且需两次滚动重启。
7. **迁移自 SDN 后忘放行 6081**：旧清单只有 4789，OVN 用 6081。
8. **把 Service+大 UDP 失败当成 MTU 配错**：先直连 Pod IP 验证，命中缺陷就查 errata 升级。
9. **忽略 OVS hardware offload**：OCPBUGS-41124 只在 offload 节点复现，且已 Won't Do。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| OVN-Kubernetes 封装开销 100 字节；cluster MTU = 最低硬件 MTU − 100 | Red Hat《Changing the MTU for the cluster network》 |
| cluster MTU 迁移破坏性、至少两次滚动重启、过程中不可回滚 | 同上 |
| 节点间须放行 UDP 6081（Geneve），且安装后 `genevePort` 不可改 | Red Hat《Networking requirements》/《Configuring OVN-Kubernetes》 |
| 节点 Ready、OVN Pod Running 时 6081 仍可能被拦（迁移自 SDN 尤甚） | Red Hat KB 7129864 |
| `ovnkube-trace` 用法与各 flag；4.14+ 二进制在 ovnkube-control-plane Pod | Red Hat《Using the ovnkube-trace utility to trace OpenFlow》 |
| 经 Service IP 发大于 MTU 的 UDP 失败、改用 Pod IP 修复 | OCPBUGS-50512 / 50583 系列（4.18.2 / 4.15.50 errata） |
| 仅 OVS offload 节点大 UDP 接收失败，已 Won't Do | OCPBUGS-41124 |
| OCPBUGS-14938 请求重估 100 字节开销，已 Won't Do，仍按 100 执行 | OCPBUGS-14938 |

> 📌 **版本差异**：OCPBUGS-50512/50583 系列有按 4.14/4.15/4.16/4.17/4.18 的多个 clone，各自修复 errata 不同（公开可见如 4.18.2 的 RHBA-2025:1904、4.15.50 的 RHSA-2025:4422）；OCPBUGS-41124 只影响启用 OVS hardware offload 的环境且已 Won't Do。本文只固化官方反复出现的机理与判据，**具体修复版本、命令与端口/开销数值请按自己集群的 z-stream release notes 与官方文档核对**。文中所有地址均为 RFC 5737 / RFC 1918 文档示例地址，端口与主机均为占位符。
