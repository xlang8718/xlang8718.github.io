# ② OpenShift 节点与容器运行时架构

> **本文是「OpenShift 技术架构」系列的第 ② 篇**：从 RHCOS 不可变节点、MachineConfigOperator、kubelet、CRI-O、Pod 与 SCC 讲起，再说明工作负载 API、镜像与构建链路为何与裸 Kubernetes 不同。
>
> 参考：[Architecture — Nodes](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/architecture) · [Machine configuration](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/machine_configuration) · [Authentication and authorization](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/authentication_and_authorization) · [OpenShift Virtualization security](https://docs.redhat.com/en/documentation/openshift_dedicated/4/pdf/virtualization/openshift_dedicated-4-virtualization-en-us.pdf)
>
> 相关阅读：[① 总体架构与部署](/openshift-cluster) · [③ 计算虚拟化](/openshift-daily-ops) · [④ 存储架构](/openshift-alerting) · [⑤ 网络架构](/openshift-troubleshooting) · [⑥ 编排与自动化](/openshift-tuning) · [⑦ 可观测性与告警](/openshift-inspection)

---

## 1. 🧭 RHCOS：不可变基础设施

Red Hat Enterprise Linux CoreOS（RHCOS）是 OpenShift 4 的默认节点操作系统，具有：

- 只读根文件系统与不可变组件。
- 通过 `rpm-ostree` 原子升级。
- 节点配置由 MachineConfig 声明，而不是手工修改。
- kubelet、CRI-O 等作为 systemd 服务运行。

```text
MachineConfig / MachineConfigPool
        │
        ▼
MachineConfig Operator
        │ Cordon → Drain → Apply → Reboot → Uncordon
        ▼
RHCOS 节点（新 ostree 部署）
```

> ⚠️ 在 RHCOS 上手工改 `/etc` 或装包，下一次 MachineConfig 协调或节点升级会被覆盖。所有节点级配置必须进入声明式 MachineConfig。

---

## 2. 🧩 MCO 更新链

| 步骤 | 含义 |
| :--- | :--- |
| Cordon | 阻止新 Pod 调度到节点 |
| Drain | 按 PDB 驱逐工作负载 |
| Apply | 写入新的机器配置 |
| Reboot | 切换到新 ostree 部署 |
| Uncordon | 恢复调度 |

```bash
# 查看池与节点更新状态
oc get mcp
oc describe mcp worker
oc get nodes
```

> ⚠️ `maxUnavailable` 默认通常为 1 且不能设为 0；PDB `ALLOWED DISRUPTIONS=0` 会阻塞 drain。相关案例见专项：[MCP 卡 UPDATING](/openshift-fault-mcp-drain)。

---

## 3. 📦 CRI-O 与 Pod

```text
kubelet
   │ CRI
   ▼
CRI-O
   ├── 拉取镜像（内部 registry）
   ├── 创建 OCI runtime sandbox
   ├── conmon 监控容器进程
   └── cgroups / namespaces / SELinux
        │
        ▼
Pod（一个或多个容器）
```

| 对象 | 作用 |
| :--- | :--- |
| Pod | 最小调度单元，共享网络与卷 |
| init container | 在主容器前完成初始化 |
| sidecar | 与主容器协作的辅助容器 |
| image | 分层只读文件系统 |
| emptyDir | Pod 生命周期内的临时目录 |

```bash
# 运行时与镜像视角
oc get pods -A
oc describe pod <pod>
oc exec -it <pod> -- sh
oc logs <pod>
```

---

## 4. 🔐 SCC：OpenShift 特有的准入层

SCC（Security Context Constraints）在 Pod 创建时做准入检查，控制：

- 是否允许 privileged 容器。
- 运行 UID / GID 范围。
- supplemental groups。
- capabilities、seccomp、SELinux 策略。
- 卷类型与 host namespace 使用。

```bash
# 查看 SCC 与工作负载可用 SCC
oc get scc
oc describe scc restricted-v2
oc get pod <pod> -o jsonpath='{.metadata.annotations.openshift\.io/scc}'
oc adm policy who-can use scc <scc>
```

> ⚠️ `oc auth can-i` 只评估 RBAC，`oc describe scc` 只显示对象内直接配置；两者都不能单独回答“这个 SA 到底能不能用这个 SCC”。迁移任意 UID 镜像时参见专项：[SCC 拒绝任意 UID](/openshift-fault-scc-uid)。

---

## 5. 🚀 工作负载 API

| API | 定位 |
| :--- | :--- |
| Deployment | 推荐的无状态工作负载控制器 |
| ReplicaSet | 维持副本数 |
| StatefulSet | 有状态应用，稳定网络标识与存储 |
| DaemonSet | 每节点一个 Pod |
| Job / CronJob | 批任务 |
| HPA | 水平自动扩缩容 |
| DeploymentConfig | 旧版 OpenShift 控制器，4.14 起弃用 |

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      serviceAccountName: web
      containers:
        - name: web
          image: image-registry.openshift-image-registry.svc:5000/<project>/<image>:<tag>
          ports:
            - containerPort: 8080
```

---

## 6. 🖼️ 镜像、ImageStream 与构建

| 对象 | 作用 |
| :--- | :--- |
| internal registry | 集群内镜像仓库 |
| ImageStream | 镜像标签抽象，便于触发器与版本切换 |
| BuildConfig / S2I | 从源码构建镜像 |
| Pipeline / Tekton | CI/CD 流水线 |

```bash
# 镜像流与构建视图
oc get is
oc get bc
oc get builds
oc describe is <name>
```

> ⚠️ 生产环境应明确镜像来源、签名/扫描策略与不可变 tag；不要把构建产物直接推到公共仓库。

---

## 7. 🔎 节点调试边界

```bash
# 节点调试：RHCOS 是不可变系统
oc debug node/<node>
# 进入调试 shell 后：
chroot /host
```

> ⚠️ `chroot /host` 后修改的是真实主机文件系统。仅限于排障和临时取证，任何持久变更都应转成 MachineConfig。

---

## 8. ⚠️ 常见坑

1. 在 RHCOS 上手工改配置，升级后被覆盖。
2. 用 `cluster-admin` 跑普通业务。
3. 照搬裸 K8s 的 privileged 清单，被 SCC 拒绝。
4. 继续使用 DeploymentConfig 作为新项目主控制器。
5. 把 ImageStream tag 当成不可变版本。
6. PDB 配置过严导致 MCO drain 卡住。

---

## 9. 📚 官方依据

- [Architecture](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/architecture)
- [Machine configuration](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/machine_configuration)
- [Authentication and authorization](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/authentication_and_authorization)
- [Building applications](https://docs.redhat.com/en/documentation/openshift_container_platform/4.20/html/building_applications)

---

## 整理说明

本文由原“② 业务对接规范”重组为**节点与容器运行时架构**专题；保留 URL 以避免站内链接失效，内容改为围绕 RHCOS、MCO、CRI-O、SCC 与工作负载 API 展开。
