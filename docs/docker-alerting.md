# Docker 监控告警建设

> **本文是「Docker」运维系列的第 ④ 篇**，解决"容器还活着但业务已经不对了"的发现问题。Docker 的监控要分三层建设，且有一个官方明确的能力边界：Docker 守护进程自带的 Prometheus 指标**只监控 Docker 本身，不监控你的应用**。搞错这条，监控体系会缺一大块。
>
> 相关阅读：[Docker 运维命令](/docker-ops) · [Docker 镜像加速](/docker-mirror) · [⑤ 故障处理手册](/docker-troubleshooting) · [⑥ 性能调优指南](/docker-tuning) · [⑦ 巡检工作清单](/docker-inspection)

---

## 1. 🧭 三层监控对象

| 层 | 监控什么 | 采集来源 |
| :--- | :--- | :--- |
| 容器层 | CPU/内存/网络/块 I/O、重启次数、OOMKilled、健康状态 | `docker stats`、cAdvisor、容器运行时指标 |
| 守护进程层 | dockerd 健康、容器/镜像数量、引擎事件、构建与网络动作 | Docker daemon metrics（`metrics-addr`）、`docker events` |
| 宿主机层 | 主机 CPU/内存/磁盘（尤其 `/var/lib/docker`）、inode、负载 | node_exporter / 主机监控 |

> 📌 **官方能力边界**（docs.docker.com「Collect Docker metrics with Prometheus」原文警告）：Docker 目前只能把 **Docker 守护进程自身**作为 Prometheus 目标，**不能通过该目标监控应用**；且指标名称仍在演进、可能变动。因此应用指标必须由应用自身暴露（或 cAdvisor / sidecar 采集），不能指望 daemon metrics。

---

## 2. 📡 采集方案对比

| 方案 | 覆盖 | 优点 | 局限 |
| :--- | :--- | :--- | :--- |
| `docker stats` | 容器实时资源 | 零配置、CLI 即用 | 瞬时值、无历史、不适合做告警数据源 |
| cAdvisor | 所有容器 CPU/内存/网络/磁盘 | 容器级历史指标、生态成熟 | 需单独部署，注意版本与运行时兼容性 |
| Docker daemon metrics | dockerd 自身 + 引擎事件 | 官方支持、Prometheus 原生格式 | **不含应用指标**，指标名可能变 |
| `docker events` | 容器生命周期事件（die/oom/health_status 等） | 适合做事件型告警 | 事件流需常驻订阅，重启期间会丢 |
| node_exporter | 宿主机资源与磁盘 | 主机层兜底 | 不区分是哪个容器占用 |

推荐组合：**cAdvisor（容器层）+ daemon metrics（引擎层）+ node_exporter（主机层）+ 日志告警 + `docker events` 事件订阅**，历史指标统一进 Prometheus。

---

## 3. ⚙️ 启用 Docker daemon metrics（官方配置）

```json
{
  "metrics-addr": "127.0.0.1:9323",
  "experimental": true
}
```

```bash
# 配置文件位置（Linux）：/etc/docker/daemon.json
# 修改后重启守护进程
sudo systemctl restart docker

# 验证端点
curl -s http://127.0.0.1:9323/metrics | head -20
```

官方要点与坑：

| 项 | 说明 |
| :--- | :--- |
| 端口 | 示例 9323，可改；官方示例即 `127.0.0.1:9323` |
| 绑定地址 | 官方明确：**绑定 `0.0.0.0` 会把 Prometheus 端口暴露给更广的网络，需按威胁模型评估**。优先只绑回环地址，由本机 exporter 或网抓取 |
| `experimental` | 早期版本需要 `experimental: true`；新版本请以官方文档为准，配置前确认 |
| 指标稳定性 | 官方警告指标集与名称**可能随时变动**，告警规则不要过度依赖冷门指标 |
| 覆盖范围 | 只有 Docker 自身，**没有应用指标** |

> ⚠️ 重启 dockerd 默认会停止容器，生产必须配合 `live-restore`（见 [⑥ 篇](/docker-tuning)），或在维护窗口执行。

---

## 4. 📊 关键指标清单

| 指标 | 来源 | 健康判据 | 采集周期 |
| :--- | :--- | :--- | :--- |
| 容器 CPU 使用率 | cAdvisor | 常态 < 70%，无持续打满 | 15~30s |
| 容器内存使用率 | cAdvisor / `docker stats` | < limit 的 80% | 15~30s |
| CPU 节流 | cAdvisor `container_cpu_cfs_throttled_*` | 不持续增长 | 30s |
| 容器重启次数 | `docker inspect` / 事件 | 不增长 | 事件驱动 |
| OOMKilled | `docker inspect .State.OOMKilled` / `die` 事件 | 0 | 事件驱动 |
| 健康状态 | `health_status` 事件 / HEALTHCHECK | healthy | 事件驱动 |
| 磁盘占用 | `docker system df` / node_exporter | `/var/lib/docker` 使用率 < 75% | 1min |
| 容器/镜像数量 | daemon metrics | 无异常暴涨 | 1min |
| dockerd 可用性 | `docker info` / systemctl | active | 30s |
| 日志文件大小 | `du` 巡检 | 单容器日志有上限 | 5min |

> 📌 `docker stats` 输出的是**瞬时/短窗口采样**，官方 CLI 有 `--no-stream` 只取一次的用法；做趋势与告警请统一用 Prometheus 系列数据，不要用定时 `docker stats` 脚本硬凑。

---

## 5. 🚨 分级告警规则

| 级别 | 触发条件（示例） | 响应 |
| :--- | :--- | :--- |
| P1 | dockerd 不可用；宿主机 `/var/lib/docker` 磁盘 ≥ 95%；关键容器持续 OOMKilled / 反复重启 | 立即响应 |
| P2 | 容器内存持续 > limit 的 90%；CPU 节流率突增；容器健康检查 unhealthy 持续 5min；磁盘 ≥ 85% | 15 分钟认领 |
| P3 | 停止容器堆积、虚悬镜像/未使用卷增长、单容器日志无上限、镜像数量异常增长 | 工作日内处理 |

Prometheus 抓取与规则模板（指标名按实际 cAdvisor / exporter 版本核对）：

```yaml
# prometheus.yml 片段
scrape_configs:
  - job_name: docker-daemon
    static_configs:
      - targets: ["127.0.0.1:9323"]
  - job_name: cadvisor
    static_configs:
      - targets: ["127.0.0.1:8080"]
```

```yaml
# docker_alerts.yml —— 示意模板，指标名/标签按实际采集配置调整
groups:
  - name: docker
    rules:
      - alert: DockerDaemonDown
        expr: up{job="docker-daemon"} == 0
        for: 1m
        labels: { severity: critical }
        annotations:
          summary: "Docker 守护进程不可达"
          description: "检查 systemctl status docker 与 journalctl -u docker"
      - alert: ContainerMemoryHigh
        expr: container_memory_working_set_bytes / container_spec_memory_limit_bytes > 0.9
        for: 5m
        labels: { severity: warning }
        annotations:
          summary: "容器内存接近 limit"
          description: "确认是否有泄漏或 limit 过小，见性能调优指南"
      - alert: ContainerOOMKilled
        expr: increase(container_oom_events_total[10m]) > 0
        for: 0m
        labels: { severity: critical }
        annotations:
          summary: "容器发生 OOMKilled"
          description: "docker inspect 确认 .State.OOMKilled，检查 --memory 设置"
```

> ⚠️ 容器重启/重建后 `container_oom_events_total` 等按容器标签聚合的序列会断流，规则里要按**服务名/应用标签**聚合而不是容器 ID；`for` 用 0m 的事件型告警要做去重，避免刷屏。

---

## 6. 🔔 事件驱动告警（补齐指标看不到的东西）

```bash
# 订阅最近 5 分钟事件，观察 die / oom / health_status 等
docker events --since '5m' --filter 'event=die' --filter 'event=oom' \
  --filter 'event=health_status'

# 查看容器退出原因与 OOM 标记
docker inspect -f '{{.State.Status}} OOMKilled={{.State.OOMKilled}} ExitCode={{.State.ExitCode}}' <容器名>
docker ps -a --filter "status=exited"
```

建议把 `die`（非 0 退出）、`oom`、`health_status: unhealthy` 三类事件接入告警平台，它们是"指标还没来得及反应"时最快的信号。

> ⚠️ `docker events` 是**流式订阅**，进程重启期间的事件会丢失。生产用常驻采集器 + 持久化，或由容器运行时的日志/审计补齐，不要依赖人工 `docker events` 窗口。

---

## 7. 🔕 噪声治理

1. **按服务聚合**：容器重建产生新 ID，告警按 `service`/`compose_service` 标签聚合，避免每个容器一条。
2. **重启窗口静默**：发版期间对目标服务静默重启类告警，但 OOMKilled 与磁盘 P1 不静默。
3. **抑制连锁**：宿主机宕机时，抑制其上所有容器告警，只保留根因。
4. **指标名变更防护**：官方明确 daemon metrics 名称可能变动，升级 Docker 后要回归验证告警规则。
5. **告警带处置入口**：annotations 写清命令与对应手册链接。

---

## 8. ⚙️ dev / prod 差异

| 维度 | dev | prod |
| :--- | :--- | :--- |
| 采集 | `docker stats` + 日志即可 | cAdvisor + daemon metrics + node_exporter + 事件订阅 |
| metrics 绑定 | 本机回环 | 回环 + 网络访问控制，禁止无防护绑 `0.0.0.0` |
| 告警 | 可只做 P1 | P1/P2/P3 分级 + 值班表 + 升级路径 |
| 日志 | 本地查看 | 统一日志平台 + 关键字告警 |
| 验证 | 可随意停容器触发 | 用测试容器/模拟指标验证，禁止动生产容器 |

> ✅ **验证清单**：停掉一个测试容器确认 `die` 事件告警；用测试负载触发内存阈值；模拟 dockerd 不可达确认 P1；恢复后确认告警自动消除。全部在 dev 先跑通再上 prod。

---

## 9. ✅ 闭环检查

- [ ] 容器层 / 引擎层 / 宿主机层三层都有采集来源
- [ ] **没有误把 daemon metrics 当成应用指标**（应用指标由应用自身或 cAdvisor 提供）
- [ ] P1/P2/P3 分级与响应时限写入值班手册
- [ ] 事件型告警（die / oom / health_status）已接入
- [ ] 告警按服务聚合、维护窗口静默、连锁抑制已配置
- [ ] 每条规则验证过触发与恢复，且 Docker 升级后有回归机制
- [ ] 新发现的故障类型回填 [⑤ 故障处理手册](/docker-troubleshooting)、巡检项回填 [⑦ 篇](/docker-inspection)
