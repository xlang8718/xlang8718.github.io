# OpenShift 故障专项：默认 Ingress 证书过期与 Route 分片失配（入口 TLS 全面告警）

> **本文是「OpenShift 典型故障专项」第 7 篇**，是 [⑤ 网络架构](/openshift-troubleshooting) 中 Ingress/TLS 部分的单场景深化。本文只讲一类「时间触发 + 配置叠加」的入口故障：默认 Ingress 通配符证书悄悄到期，控制台与 `oc login` 开始报 `x509: certificate has expired`；或者新建了分片 Router 后，证书只挂在默认控制器上，**分片域的 Route 全部握手失败**——两者都表现为「应用 Pod 好好的，HTTPS 入口却全挂」。
>
> 官方依据：Red Hat《Replacing the default ingress certificate》（自定义证书前置条件、`proxy/cluster` 受信 CA、`defaultCertificate` 指向 Secret、同名 Secret 内容更新即热加载不触发滚动）、《Ingress certificate rotation》（Operator 生成的默认证书与 CA 有效期均为 2 年且不自动轮转）、《Ingress Controller sharding》（`namespaceSelector` / `routeSelector` / `nodePlacement` / `domain` 三种分片方式与 DNS 要求）、Red Hat KB 6973791 / 6632521（`NET::ERR_CERT_DATE_INVALID`、`RouterCertsDegraded`、过期后按序重建 `router-ca` 与 `router-certs-default`）。
>
> 相关阅读：[专项：控制面证书过期与 CSR 积压](/openshift-fault-expired-certs) · [专项：一条坏 Route 让整个集群入口 503](/openshift-fault-router-reload) · [⑤ 网络架构](/openshift-troubleshooting)

---

## 1. 🎬 故障现场：某天早上控制台突然「证书无效」

```text
场景 A（证书过期，时间触发）
T+0    集群运行接近 2 年，某天早上：
       浏览器打开控制台 → NET::ERR_CERT_DATE_INVALID
       oc login → error: x509: certificate has expired or is not yet valid
       oc get co authentication → DEGRADED=True
       oc get co ingress → DEGRADED=True（RouterCertsDegraded）
T+30min 应用 Pod 全 Running，Service endpoints 正常，但所有 .apps 域名的 HTTPS 都报证书错误
T+2h   有人重启 Router、重建 ingress Operator Pod —— 无效，证书本身已经过期

场景 B（分片失配，配置触发）
T+0    为隔离大客户流量，新建分片 IngressController（域名 *.apps-sharded.example.com）
T+10min 分片域的 Route 全部 TLS 握手失败：服务端返回的是默认控制器的通配符证书
        证书 CN/SAN 只覆盖 *.apps.example.com，不覆盖 *.apps-sharded.example.com
T+20min 浏览器报 NET::ERR_CERT_COMMON_NAME_INVALID；curl -k 能通但证书不匹配
```

最迷惑人的地方：**入口问题是「证书层」的，不是「路由层」或「Pod 层」的**。证书过期与分片域证书缺失，都发生在 TLS 握手阶段，排查方向若跑偏到应用日志或 Pod 状态就南辕北辙。两种场景的区分：

```text
场景 A：所有 .apps 域名（含控制台/oauth）都报日期无效 → 默认证书过期
场景 B：只有新分片域报名称不匹配，默认域正常           → 分片证书未覆盖新域
```

> ⚠️ **先留证再动手**：保存 `oc get co authentication ingress`、`oc describe ingresscontroller/default -n openshift-ingress-operator`、`oc get secret -n openshift-ingress`、各 IngressController 的 `spec.defaultCertificate.name`，以及从客户端实测的证书链 `openssl s_client ... -showcerts`。**不要一上来就 `oc delete pod --all` 或删 Secret**，错误顺序会扩大故障面（见第 4 节）。

---

## 2. 🔬 机理：默认证书的两条生命周期与分片域的证书边界

### 2.1 默认证书是谁签的、谁负责轮转

| 证书 | 签发者 | 有效期 | 是否自动轮转 |
| :--- | :--- | :--- | :--- |
| `router-ca`（`openshift-ingress-operator`） | Ingress Operator 内部 CA | 2 年 | **否** |
| `router-certs-default`（`openshift-ingress`） | 由 `router-ca` 签发的默认通配符证书 | 2 年 | **否** |
| service-ca 签发的 metrics 证书 | service-ca 控制器 | 2 年 | 是 |

官方明确：**Operator 生成的默认证书只是占位符，不要在生产使用**，且 Ingress Operator **不会自动轮转**它签发的 `router-ca` 与默认证书。所以「集群跑了快两年」是这类故障的定时炸弹；官方目前**没有**「默认证书即将过期」的告警（已提 RFE-4269）。

### 2.2 自定义证书的热加载机制（正确轮转姿势）

替换成自定义证书后，轮转变得很轻：IngressController 的 `spec.defaultCertificate.name` 指向一个 Secret（含 `tls.crt`/`tls.key`）。**续期时只更新同名 Secret 的内容，Secret 名称不变**——kubelet 检测到 Secret 内容变化后更新挂载卷，Router Pod 感知文件变化后**热加载新证书，不触发滚动更新**。cert-manager Operator（1.13.0+，OCP 4.13+）也是靠这个机制自动轮转。

```bash
# 确认默认控制器引用的证书 Secret
oc get ingresscontroller/default -n openshift-ingress-operator \
  -o jsonpath='{.spec.defaultCertificate.name}{"\n"}'
# 从客户端实测当前真正生效的证书与有效期（以 route 主机做 SNI）
echo | openssl s_client -connect <router-host>:443 -servername <apps-wildcard-host> 2>/dev/null \
  | openssl x509 -noout -subject -issuer -enddate -ext subjectAltName
```

> 📌 替换自定义证书的官方前置条件：通配符证书须含 `subjectAltName: *.apps.<base>`；私钥必须**未加密**；证书链顺序为「通配符证书 → 中间证书 → 根 CA」且每个 `-----END CERTIFICATE-----` 后以回车结束；根 CA 单独存一份 PEM，用于放进 `openshift-config` 的 ConfigMap 并写入 `proxy/cluster` 的 `trustedCA`。

### 2.3 分片域为什么必须单独配证书

Router **不会把未知路由转发给其他 Router**，每个分片是一个独立的 IngressController，有自己的 `domain`。当 Route 的 `host` 落在分片域（`*.apps-sharded.<base>`）下，为其提供服务的分片控制器需要一张覆盖该域的证书——要么是分片自己的 `spec.defaultCertificate`，要么是 Route 上单独指定的证书。若只给默认控制器配了覆盖 `*.apps.<base>` 的证书，分片域就会因 SAN 不匹配而握手失败。

```yaml
# 官方分片示例：按 namespaceSelector 分片，domain 必须与默认控制器不同
apiVersion: operator.openshift.io/v1
kind: IngressController
metadata:
  name: sharded
  namespace: openshift-ingress-operator
spec:
  domain: apps-sharded.example.com        # 占位示例域，必须与默认域不同
  nodePlacement:
    nodeSelector:
      matchLabels:
        node-role.kubernetes.io/worker: ""
  namespaceSelector:
    matchLabels:
      type: sharded
status: {}
```

---

## 3. 🔎 六步取证：先定「过期」还是「分片失配」

### 第 1 步：看 ClusterOperator 状态

```bash
oc get co authentication ingress
oc describe co ingress | grep -i -A3 'RouterCertsDegraded'
# 关注 RouterCertsDegraded / OAuthServerRouteEndpointAccessibleControllerDegraded
```

### 第 2 步：核对默认证书有效期与签发者

```bash
oc get secret -n openshift-ingress
oc get secret router-certs-default -n openshift-ingress \
  -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -dates -issuer -subject
oc get secret router-ca -n openshift-ingress-operator \
  -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -dates -subject
```

### 第 3 步：列出所有 IngressController 及其证书引用域

```bash
oc get ingresscontroller -n openshift-ingress-operator
oc get ingresscontroller -n openshift-ingress-operator -o yaml | grep -E 'name:|domain:|defaultCertificate:|namespaceSelector:|routeSelector:'
```

### 第 4 步：从客户端实测每个域真正返回的证书

```bash
# 默认域与分片域分别测，比对 SAN 是否覆盖所访问的 host
echo | openssl s_client -connect <router-host>:443 -servername <默认域host> 2>/dev/null \
  | openssl x509 -noout -subject -enddate -ext subjectAltName
echo | openssl s_client -connect <sharded-router-host>:443 -servername <分片域host> 2>/dev/null \
  | openssl x509 -noout -subject -enddate -ext subjectAltName
```

### 第 5 步：确认 Route 被哪个控制器接纳、落在哪个域

```bash
oc get route <Route 名> -n <命名空间> -o jsonpath='{.status.ingress[*].routerName}{"\n"}{.status.ingress[*].host}{"\n"}'
oc get route <Route 名> -n <命名空间> -o yaml | grep -E 'host:|labels:|type:'
```

### 第 6 步：留全局证据

```bash
oc get events -n openshift-ingress --sort-by=.lastTimestamp | tail -50
oc adm must-gather --dest-dir=./mg-ingress-cert-<日期> -- oc adm inspect clusteroperator/ingress
```

---

## 4. 🚑 处置 SOP（分场景，顺序不可错）

### 场景 A：默认证书（Operator 生成）已过期

```text
1. 留证并备份：router-ca 与 router-certs-default 两个 Secret 先导出 YAML
2. 关键顺序：CA 与默认证书有效期都是 2 年，证书过期时 CA 通常也已过期
   → 必须先续 ingress CA，再用新 CA 重建通配符证书，否则 CA 不匹配
3. 续期 CA：删除 openshift-ingress-operator 中的 router-ca，触发 Pod 重建
4. 重建通配符证书：删除 openshift-ingress 中的 router-certs-default，触发 Pod 重建
5. 把新 router-ca 的 tls.crt 分发到堡垒机信任库（否则 oc login 仍报 unknown authority）
6. 验证：控制台可访问、oc login 成功、co authentication/ingress 恢复
```

```bash
# 官方 KB 工作流（顺序执行；证书尚未过期时为避免中断应改用滚动重启而非 delete pod --all）
oc project openshift-ingress-operator
oc get secret router-ca -o yaml > router-ca.yaml.bak
oc delete secret router-ca && oc delete pod --all
oc get secret router-ca        # 确认新 CA 生成

oc project openshift-ingress
oc get secret router-certs-default -o yaml > router-certs-default.yaml.bak
oc delete secret router-certs-default && oc delete pod --all
oc get secret router-certs-default
```

> ⚠️ **`oc delete pod --all` 会造成入口短暂中断**，仅适用于证书已过期、服务已不可用的恢复场景。若证书尚未过期、只是预防性续期，请改用滚动重启。`router-ca` 与证书还被 `openshift-authentication` 等命名空间引用，续期会一并更新这些引用。

### 场景 B：分片域证书失配

```text
1. 确认分片域 host 是否落在分片控制器的证书 SAN 覆盖范围内
2. 二选一修复：
   a) 给分片 IngressController 指定覆盖分片域的 spec.defaultCertificate（推荐，与默认控制器同范式）
   b) 为具体 Route 单独指定证书（tls.certificate / tls.key），适用于少数特殊域名
3. 若分片用了自定义证书且证书链不依赖 router-ca，无需续 router-ca
4. 校验：分片域返回证书 SAN 覆盖 *.apps-sharded.<base>
```

> ⚠️ **判断「是否需要续 router-ca」的正确做法**：当默认控制器已用自定义证书时，`router-certs-default` 不存在是正常的，不必重建；若所有控制器都用有效自定义证书且证书链不依赖 `router-ca`，也**不需要**续 `router-ca`。决策前先确认每个控制器的 `spec.defaultCertificate.name`，并用 `openssl s_client`（带 SNI）取回实际证书，与 Secret 中证书的 **SHA-256 指纹**比对，确认真正生效的是哪张证书。

### ⚠️ 不要做的事

- **不要在证书已过期时只重启 Router Pod**：重启不会让过期证书变有效。
- **不要先删 `router-certs-default` 再删 `router-ca`**：顺序颠倒会导致新证书仍由旧 CA 签发，CA 不匹配。
- **不要在生产用 Operator 生成的默认证书**：官方明确它是占位符、不自动轮转。
- **不要给分片控制器复用只覆盖 `*.apps.<base>` 的默认证书**：分片域需要自己的 SAN 覆盖。
- **不要只配分片而不配分片域 DNS**：Router 不转发未知路由，DNS 不指向分片节点则流量永远到不了。
- **不要把自定义证书私钥加密后导入**：官方要求私钥未加密，加密会导致 RouterCertsDegraded。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| `oc get co authentication ingress` | `AVAILABLE=True / DEGRADED=False` |
| 控制台 / `oc login` | 可访问、可登录，无 x509 报错 |
| 默认域证书 `enddate` | 在有效期内，SAN 覆盖 `*.apps.<base>` |
| 分片域证书 `enddate` | 在有效期内，SAN 覆盖分片域 |
| 各 IngressController `spec.defaultCertificate.name` | 指向预期 Secret |
| 堡垒机信任库 | 已含新 `router-ca`（若使用 Operator 生成证书） |
| `RouterCertsDegraded` | 无该降级或已恢复 |

---

## 5. 🛡️ 预防：把证书有效期纳入巡检与告警

```text
上线前（强制）
□ 生产集群替换为公共/企业 CA 签发的自定义默认证书，不依赖 Operator 占位证书
□ 证书含 *.apps SAN、私钥未加密、证书链顺序正确、根 CA 单独归档
□ 分片域单独签发证书或为分片控制器指定覆盖分片域的 defaultCertificate

日常巡检（纳入 ⑦ 巡检预防）
□ 每月检查 router-ca 与默认/自定义证书的剩余有效期与 SHA-256 指纹
□ 续期走「更新同名 Secret 内容」路径，验证 Router 热加载生效
□ 新增分片后核对：domain 唯一、分片域 DNS、分片证书 SAN、Route 落位

监控告警（官方无内置过期告警，需自建）
□ 证书剩余天数 < 阈值（如 60 天）告警（可用 RHACM Certificate Policy Controller）
□ RouterCertsDegraded / co authentication ingress DEGRADED 立即告警
```

### dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 默认证书 | 可用 Operator 生成证书练手 | 必须替换为自定义 CA 证书 |
| 过期演练 | 可故意制造过期证书演练恢复顺序 | 只做监控与提前续期，不制造过期 |
| 续期方式 | 更新 Secret / 删 Secret 均可 | 优先更新同名 Secret 内容（热加载、不中断） |
| 分片 | 单分片验证域与证书匹配 | 多分片 + DNS + 独立证书，纳入变更门禁 |
| 告警 | 可选 | 证书剩余天数 + RouterCertsDegraded 双告警必备 |

---

## 6. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □巡检
故障场景：□A 默认证书过期 □B 分片域证书失配 □两者叠加
现象：□NET::ERR_CERT_DATE_INVALID □x509 expired □CERT_COMMON_NAME_INVALID
      □oc login 失败 □co authentication/ingress DEGRADED
取证：□co 状态 □router-certs-default □router-ca □ingresscontroller 列表
      □openssl s_client（默认域/分片域） □route status.ingress □must-gather
默认证书：签发者________ 到期____-__-__ SAN________________ 指纹________
分片控制器：名称________ domain________ defaultCertificate________
根因分类：□默认证书过期 □CA 与证书双过期 □分片域未被证书 SAN 覆盖
          □分片 DNS 未配置 □私钥加密致 RouterCertsDegraded
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否备份 Secret：□否 □是（router-ca / router-certs-default）
恢复验证：□控制台可访问 □oc login 成功 □co 恢复 □默认域/分片域证书有效
          □堡垒机信任库更新 □RouterCertsDegraded 消除
根因改进项 / 负责人 / 截止：________________________________
```

---

## 7. 📚 参考来源与整理说明

- Red Hat OpenShift Container Platform 4.x 文档《Replacing the default ingress certificate》《Ingress certificate rotation》《Ingress Controller configuration parameters》《Configuring Ingress cluster traffic using an Ingress Controller》《Ingress Controller sharding》。
- Red Hat Customer Portal KB 6973791《How to redeploy/renew an expired default ingress certificate in RHOCP?》、KB 6632521《Recovering from expired openshift-ingress certificates in RHOCP 4》、KB《RouterCertsDegraded with x509 certificate signed by unknown authority》。
- 公开缺陷 / RFE：RFE-4269（默认证书过期无告警）；cert-manager Operator for Red Hat OpenShift 1.13.0+ 支持管理 Ingress Controller 证书。

> 📌 本文所有域名（`example.com`、`apps-sharded.example.com`）均为文档示例域，主机、端口与时间为占位符；证书字段、命令与参数名以**随集群版本官方手册为准**。生产操作前务必备份相关 Secret 与配置，并在变更窗口执行。
