# OpenShift 故障专项：一条坏 Route 让整个集群入口 503（HAProxy reload 失败连坐）

> **本文是「OpenShift 典型故障专项」第 5 篇**，是 [⑤ 网络架构](/openshift-troubleshooting) 中 Route/Ingress 部分的单场景深化。本文只讲一类**局部配置错误引发全局入口故障**、且最容易被误判为「业务 Pod 挂了」的故障：某个 Route 的证书与私钥不匹配，导致 Router 生成 `haproxy.config` 时 fatal error，**整个 Router 上所有 Route 的新建与变更全部停止生效**。
>
> 官方依据：Red Hat OpenShift Container Platform 4.x《Scalability and performance》之 *Configuring the HAProxy reload interval*（默认最小重载间隔 5 秒、最大 120 秒、`spec.tuningOptions.reloadInterval`），以及 Red Hat 客户门户关于 router reload 失败、无效 Route、默认 Ingress 证书轮换的公开记录。事故形态取自 Red Hat Issue Tracker OCPBUGS-49769（4.14，一条证书/私钥不一致的 Route 导致 `crt-list` 校验失败、整个 Router reload 失败）、KCS 2800221（invalid route 拖垮 Router，其他 Route 一并 503）、KCS 5501091（重复 targetPort 导致 HAProxy server 重名 fatal）、KCS 5460731（`HAProxyReloadFail` 告警，Router 不再响应 Route 变更）。
>
> 相关阅读：[⑤ 网络架构](/openshift-troubleshooting) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🎬 故障现场：新业务 503，老业务「看起来还正常」

```text
T+0    某团队上线新 Route，顺手更新了自签证书（证书与私钥不匹配 / PEM 顺序写反）
T+1min Router Pod 日志：
        error reloading router: exit status 1
        [ALERT] : 'crt-list' : inconsistencies between private key and certificate loaded
        [ALERT] : Fatal errors found in configuration.
T+2min 新 Route 访问 → 灰色 "Application is not available" 页面，HTTP 503
        同时：其他团队刚改的 Route、刚扩容的后端，也都不生效
T+10min HAProxyReloadFail 告警触发；业务侧报「大面积入口不可用」
        但 Pod 全 Running、Service 有 endpoints，运维去查应用日志一无所获
T+30min 有人重启 Router Pod —— 重启后重新加载同一份坏配置，fatal 依旧
```

最迷惑人的地方：**存量连接还能被旧 HAProxy 进程继续服务**（官方：reload 会起新进程处理新连接，旧进程继续处理已有连接直到关闭），所以监控上「老业务好像还行」，只有新连接、新建/变更的 Route 全挂。因果链是：

```text
一条 Route 的证书/私钥不匹配（或 Service 重复 targetPort）
        ↓
Router 重新生成 haproxy.config → HAProxy 校验为 fatal，整份配置被拒绝
        ↓
reload 失败 → 旧进程继续跑旧配置，新 Route / 新 endpoint 一律不生效
        ↓
新域名、新后端、扩容出来的 Pod 全部 503
        ↓
影响面 = 整个 Router（同一 shard 上的所有 Route），不是「那一条 Route」
```

> ⚠️ **先留证再动手**：保存 Router Pod 日志、`oc get route -A`、`oc get co ingress`、`oc describe route`、IngressController 配置与 `HAProxyReloadFail` 告警截图。**不要先重启 Router Pod**，它会重新加载同一份坏配置，fatal 不会消失，还会丢失日志上下文。

---

## 2. 🔬 机理：reload 是「全量配置解析」，不是增量打补丁

### 2.1 官方给出的 reload 语义

《Scalability and performance》明确：当 Route 或与 Route 关联的 endpoint 更新时，Router 会更新 HAProxy 配置并 reload；reload 会**生成一个使用新配置处理新连接的新进程**，旧进程继续处理已有连接直到关闭。默认最小 reload 间隔为 **5 秒**，可通过 `spec.tuningOptions.reloadInterval` 调大，**最大 120 秒**；官方警告：设置过大将导致「观察 Route 与 endpoint 更新」产生延迟。

```bash
# 官方示例：把默认 IngressController 的最小 reload 间隔改为 15 秒
oc -n openshift-ingress-operator patch ingresscontrollers/default --type=merge \
  --patch='{"spec":{"tuningOptions":{"reloadInterval":"15s"}}}'
```

> ⚠️ 调大 `reloadInterval` **不能修复** fatal reload，只会让「合法变更生效」更慢，掩盖问题。它属于性能调优参数（见 [⑤ 网络架构](/openshift-troubleshooting)），不是故障处置手段。

### 2.2 三类「一条 Route 拖垮整个 Router」的公开形态

| 触发物 | HAProxy 报错关键点 | 公开记录 |
| :--- | :--- | :--- |
| Route 证书与私钥不匹配 / PEM 顺序错误 | `inconsistencies between private key and certificate`、`unable to load SSL private key from PEM file` | OCPBUGS-49769、KCS 7128730、KCS 5340831 |
| Service 两个前端指向同一个 targetPort | `another server named ... was already defined` | KCS 5501091 |
| 路由/端点变更过于频繁、进程堆积 | `HAProxyReloadFail`、`wait: no child processes` | KCS 5460731 |

共同点：**`Fatal errors found in configuration`**。HAProxy 不接受「跳过坏的那一条」，整份配置作废，Router 保持旧配置。

### 2.3 与「普通 503」划清边界（排障第一分叉）

业务看到 503 时，先分清是「这一条 Route 自己配错」还是「整个 Router 不再 reload」：

| 判据 | 单条 Route 配错 | Router reload fatal（本文） |
| :--- | :--- | :--- |
| 影响面 | 只有那一条 Route | 同一 Router 上**所有新建/变更**的 Route |
| Router 日志 | 无 fatal | `error reloading router: exit status 1` + `Fatal errors` |
| `HAProxyReloadFail` 告警 | 通常无 | 有 |
| 存量业务 | 正常 | 旧连接正常，新连接/新配置不生效 |
| 修复后是否需要触发 reload | 改对即可 | 需确认 reload 成功并全部 Route 生效 |

单条 Route 自己配错的三个高频原因（社区排障总结，命令可用官方 `oc` 核对）：host 不匹配 / Route 在别的项目、Service selector 选不中或 readiness 未通过导致 endpoints 为空、`spec.port.targetPort` 与 Service 端口对不上。

---

## 3. 🔎 六步取证：定位「最近改了哪条 Route」

### 第 1 步：确认 Ingress Operator 与 Router 状态

```bash
oc get co ingress
oc get pods -n openshift-ingress -o wide
oc -n openshift-ingress-operator get ingresscontrollers/default -o yaml
```

### 第 2 步：读 Router 日志（决定性证据）

```bash
oc logs -n openshift-ingress <router-pod> --tail=200
# 关注：error reloading router / ALERT / Fatal errors found in configuration / crt-list
```

### 第 3 步：列出最近变更的 Route

```bash
oc get route -A --sort-by=.metadata.creationTimestamp
oc describe route <可疑 Route 名> -n <命名空间>      # 看 status.ingress[].conditions 是否 admitted
oc get route <Route 名> -n <命名空间> -o yaml
```

### 第 4 步：核对后端 endpoint 与端口

```bash
oc get endpoints <Service 名> -n <命名空间>
oc get svc <Service 名> -n <命名空间> -o jsonpath='{.spec.ports}{"\n"}'
oc get pods -n <命名空间> -o wide
```

### 第 5 步：校验 Route 上的证书与私钥是否成对

```bash
# 在受控目录里对导出的 PEM 做本地校验（不要在 Router Pod 内改文件）
openssl x509 -noout -subject -dates -in <证书文件>
openssl pkey -in <私钥文件> -noout -text | head -5
# 证书与私钥的模数/公钥必须一致；具体校验命令以所用 OpenSSL 版本为准
```

> 📌 证书与私钥「不匹配」是公开案例中最高频的 fatal 来源；还包括 PEM 内证书/私钥顺序不对、链路不完整。生产校验证书请在受控环境做，不要把私钥贴进工单或日志。

### 第 6 步：留全局证据

```bash
oc get events -A --sort-by=.lastTimestamp | tail -60
oc adm must-gather --dest-dir=./mg-ingress-<日期> -- oc adm inspect clusteroperator/ingress
```

---

## 4. 🚑 处置 SOP（先修配置，再验证 reload 生效）

```text
1. 留证（第 3 节六步），通报业务侧：入口新增/变更暂时冻结
2. 定位「最近变更且与 fatal 报错对应」的那条 Route（证书 / targetPort / 重复 server 名）
3. 修复或回滚该 Route：
      - 证书问题：换上匹配的证书+私钥+完整链，或先改回 passthrough/默认证书
      - 重复 targetPort：让 Service 的两个前端使用不同 targetPort 或不同命名端口
4. 触发一次合法的 reload（修好后 Router 会自动重试；必要时按官方流程处理）
5. 验证 reload 成功：日志无 fatal、HAProxyReloadFail 告警恢复
6. 全量验证：逐个抽查关键 Route 返回 200、新增测试 Route 能被加载、endpoints 生效
7. 复盘：为什么坏证书能通过变更门禁，为什么没有 HAProxyReloadFail 告警
```

### ⚠️ 不要做的事

- **不要先重启 Router Pod**：同一份坏配置会再次 fatal，且丢失现场日志。
- **不要调大 `reloadInterval` 来「让它别报错」**：官方明确只是降低 reload 频率，会延迟合法变更生效。
- **不要用 3.x 时代的 `oc delete all -l router` + `oc adm router` 重建**：4.x 的 Router 由 Ingress Operator 管理，应修改 IngressController / Route 对象，手工删除可能被 reconcile 或造成更大中断。
- **不要只查一个业务的 Pod 日志**：503 灰页来自 Router，不是应用。
- **不要忽略 `oc describe route` 的 admitted 状态**：host 被其他 Route 占用时，Route 根本没被接纳。
- **不要在生产 Router Pod 里手工改 `/var/lib/haproxy/conf/haproxy.config`**：容器重建即丢失，且不受支持。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| Router 日志 | 无 `error reloading router` / `Fatal errors` |
| `HAProxyReloadFail` 告警 | 已恢复 |
| `oc get co ingress` | `AVAILABLE=True / PROGRESSING=False / DEGRADED=False` |
| `oc describe route` | 目标 Route `admitted=true`，host 无冲突 |
| `oc get endpoints` | 后端 endpoint 非空且与预期副本数一致 |
| 新建一条测试 Route | 能生效（证明 reload 通道恢复） |
| 关键业务域名 | 逐个返回 200 |

---

## 5. 🛡️ 预防：把「证书配对校验」做成 Route 变更门禁

```text
变更前（强制）
□ 证书 + 私钥 + 链本地校验通过（模数一致、PEM 顺序、有效期）
□ 确认 Route 的 host 未被其他 Route 占用；确认 targetPort 与 Service 命名/端口一致
□ 确认 Service selector 能选中 Pod，且 readiness 会通过（endpoints 非空）
□ 一次只变更一条 Route，变更后立即看一次 Router 日志

变更中
□ 观察 reload 日志与 HAProxyReloadFail 告警，异常立即回滚该 Route
□ 不要批量导入大量 Route（reload 风暴会放大任何一条坏配置的影响）

变更后
□ 抽查同一 Router 上其他业务的 Route 仍正常
□ 巡检证书有效期（默认 Ingress 证书轮换按官方流程执行）
```

### 建议补进 [⑦ 可观测性与告警](/openshift-inspection) 的规则

| 告警 / 指标 | 建议 | 说明 |
| :--- | :--- | :--- |
| `HAProxyReloadFail` | 立即告警（P1） | 官方/公开 KCS 明确对应的告警名 |
| Router 日志 `Fatal errors found in configuration` | 日志告警 | 比业务报障更早 |
| 5xx 比例（按 Route / shard） | 突增告警 | 区分单条 Route 与整 Router |
| 后端 `up` 状态 / endpoint 数突降 | 关联告警 | 与 reload fatal 区分 |
| Ingress Controller `DEGRADED=True` | 立即告警 | Ingress Operator 视角 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 演练 | **主动复现**：造一条证书/私钥不匹配的 Route，观察 fatal 与「其他 Route 也不生效」 | 只做防御，不做实验 |
| 证书 | 可用自签证书随意试 | 走证书管理流程，轮换按官方 Ingress 证书文档 |
| `reloadInterval` | 可试 5s / 15s / 更大值观察生效延迟 | 保持默认或经容量评估，禁止用来掩盖 fatal |
| Router 操作 | 可重建 Pod 观察行为 | 禁止手工改 haproxy.config；改 Route / IngressController 对象 |
| 变更批量 | 可批量导入 | 一次一条 + 即时日志复核 |

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
影响面：□单条 Route □同一 Router 上多条/全部 Route   涉及项目：________________
现象：□503 灰页 □新建 Route 不生效 □Route 变更不生效 □存量连接正常
取证：□co ingress □router pods □router 日志 □route -A □describe route □endpoints
      □svc ports □IngressController 配置 □HAProxyReloadFail 告警 □must-gather
fatal 报错关键行：______________________________________________________
最近变更的 Route：________________   变更时间：____-__-__ __:__
根因分类：□证书/私钥不匹配 □PEM 顺序 □证书过期 □重复 targetPort
          □host 被占用 / 未 admitted □endpoints 空 □targetPort 不匹配 □reload 风暴
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否重启过 Router Pod：□否 □是（说明：______）   是否调过 reloadInterval：□否 □是（______）
恢复验证：□日志无 fatal □告警恢复 □co ingress 健康 □Route admitted=true
          □endpoints 非空 □新建测试 Route 生效 □关键域名 200
根因改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **把整 Router 的 503 当成某一个业务的 Pod 问题**：灰页来自 HAProxy，不是应用。
2. **先重启 Router Pod**：坏配置还在，fatal 原样复现，还丢了日志。
3. **调大 `reloadInterval` 当作修复**：官方明确它只控制最小重载间隔，且会延迟合法变更。
4. **照抄 3.x 的 `oc adm router` 重建做法**：4.x 由 Ingress Operator 管理。
5. **手工改容器内 haproxy.config**：不受支持，容器重建即丢。
6. **忽略 `oc describe route` 的 admitted 状态**：host 冲突时 Route 根本没被接纳。
7. **只改证书不校验私钥配对**：PEM 不匹配正是 OCPBUGS-49769 / KCS 5340831 的成因。
8. **忘记新建测试 Route 验证**：reload 通道是否恢复，靠「老业务还通」判断不出来。
9. **把 503 一律归因 selector**：还要排除 endpoints 为空、targetPort 写错 Service 端口。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| Route / endpoint 更新触发 HAProxy 配置更新与 reload；新进程处理新连接，旧进程处理存量连接 | 4.x《Scalability and performance》*HAProxy reload interval* |
| 默认最小 reload 间隔 5 秒，`spec.tuningOptions.reloadInterval` 可调，最大 120 秒；过大会延迟 Route/endpoint 更新生效 | 同上 |
| 无效证书 Route 可导致 `crt-list` 校验失败、reload fatal，影响整个 Router 上的其他 Route | OCPBUGS-49769 / Red Hat KCS 7128730（4.14） |
| `error reloading router: exit status 1` + `Fatal errors found in configuration` 是 reload 失败的典型日志形态 | Red Hat KCS 2800221 / 5340831 / 5501091 |
| `HAProxyReloadFail` 告警对应「Router 不再响应新建或修改的 Route」 | Red Hat KCS 5460731 |
| 4.x 默认 Ingress 证书轮换 / 替换有专门流程 | Red Hat 客户门户「Replacing the default ingress certificate」相关记录 |

> 📌 **版本差异**：OCPBUGS-49769 记录的影响版本与修复目标（4.14 → 4.21）说明这类行为随 z-stream 修复而变化；KCS 中 3.x 的 `oc adm router` 命令不适用于 4.x；`reloadInterval`、Router 日志字段名也可能随版本调整。本文只固化官方反复出现的机理与判据，**具体修复版本、命令与参数请按自己集群的 z-stream release notes 与 Red Hat 支持结论核对**。社区博客对「503 三类成因」的总结用于辅助排障思路，不作为官方依据。
