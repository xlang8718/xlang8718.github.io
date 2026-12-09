# Docker 性能调优指南

> **本文是「Docker」运维系列的第 ⑥ 篇**，聚焦容器运行的资源、存储、日志与镜像效率。Docker 调优的收益主要来自**把资源限制配准、把日志轮转配上、把存储驱动选对**，且几乎每一处都有官方文档明确的"反直觉语义"——照经验配很容易踩坑。
>
> 相关阅读：[Docker 运维命令](/docker-ops) · [Docker 镜像加速](/docker-mirror) · [④ 监控告警建设](/docker-alerting) · [⑤ 故障处理手册](/docker-troubleshooting) · [⑦ 巡检工作清单](/docker-inspection)

---

## 1. 🧭 调优前先立基线

| 基线项 | 采集方式 |
| :--- | :--- |
| 容器 CPU / 内存实际用量 | cAdvisor / `docker stats --no-stream` |
| CPU 节流 | `container_cpu_cfs_throttled_*` 指标 |
| 磁盘与日志增长 | `docker system df`、`du -sh /var/lib/docker/containers/*/*-json.log` |
| 镜像构建与拉取耗时 | CI 记录、`docker history` |
| 启动时间与 OOMKilled | `docker inspect .State` / 事件 |

> ⚠️ 官方说明：默认情况下容器**没有资源限制**，可以使用宿主机内核调度器允许的任意资源。这既是灵活也是风险——生产必须显式设限。一次只改一个变量，改完对比基线。

---

## 2. 🧠 第一优先级：内存限制（官方语义最容易搞错）

### 2.1 OOM 机制

官方文档（[Resource constraints](https://docs.docker.com/engine/containers/resource_constraints/)）要点：

- 主机内存不足时内核触发 OOME 并杀进程；Docker 会**调低 dockerd 自身的 OOM 优先级**，但**不调整容器的**，因此容器进程比 daemon 更容易被杀。
- 官方明确建议：**不要**通过极端 `--oom-score-adj` 或 `--oom-kill-disable` 绕过这层保护。

### 2.2 关键参数语义表

| 参数 | 官方语义 |
| :--- | :--- |
| `-m` / `--memory` | 容器可用内存硬上限，**最小 6m**（6MB） |
| `--memory-swap` | **内存 + swap 的总量**，只在同时设置 `--memory` 时有意义 |
| `--memory-swap` = `--memory` | **禁止容器使用 swap** |
| 未设 `--memory-swap` 但设了 `--memory` | 容器可用 swap 量等于 `--memory`（如 300m 内存 → 总共 600m） |
| `--memory-swap = -1` | 允许无限 swap（上限为主机可用量） |
| `--memory-reservation` | 软限制，主机内存争用时生效；**必须小于 `--memory`** 才起作用 |
| `--memory-swappiness` | 0~100，控制匿名页换出比例，默认继承主机 |
| `--oom-kill-disable` | 仅在**同时设置了 `-m`** 时才可用；官方不建议随意使用 |

```bash
# 推荐的生产写法：明确内存上限 + 禁用 swap（避免性能不可预测）
docker run -d --name app \
  --memory=1g --memory-swap=1g \
  --memory-reservation=768m \
  --cpus=2 --pids-limit=512 \
  registry.example.com/team/app:v1.4.2

# 验证生效
docker inspect -f 'Mem={{.HostConfig.Memory}} Swap={{.HostConfig.MemorySwap}} Cpus={{.HostConfig.NanoCpus}}' app
```

> ⚠️ **三个高频坑**：
> 1. 设了 `--memory=300m` 却没设 `--memory-swap`，容器实际可再用 300m swap，总 600m——"限制了但没完全限制"。
> 2. 容器内执行 `free` 看到的是**宿主机**的 swap，不是容器自己的，别用它判断是否禁用 swap（官方明确提示）。
> 3. Java/Go 应用未感知 cgroup 限制时按宿主机内存设堆，容易 OOM；容器化应用要按 `limits` 设置堆/缓存上限。

---

## 3. ⚡ 第二优先级：CPU 与进程数

| 参数 | 说明 |
| :--- | :--- |
| `--cpus` | 可用的 CPU 核数（如 `--cpus=1.5`），基于 CFS 配额 |
| `--cpuset-cpus` | 绑定到指定 CPU 核 |
| `--cpu-shares` | 相对权重（默认 1024），**只在 CPU 争用时生效**，不是硬上限 |
| `--pids-limit` | 限制容器内进程/线程数，防止 fork 炸弹拖垮宿主机 |

> ⚠️ CPU 限制由内核通过**节流（throttling）**执行：CPU limit 设得过小，即使宿主机 CPU 空闲，应用也会被限速，表现为尾延迟上升。判断依据是 `container_cpu_cfs_throttled_periods_total` 是否持续增长，而不是 CPU 利用率。这一点与 [⑥ K8s 编排与自动化（容量调优）](/k8s-tuning) 一致。

---

## 4. 💾 第三优先级：日志驱动与轮转（最容易爆磁盘）

### 4.1 官方/实践事实

Docker 默认使用 `json-file` 日志驱动，容器 stdout/stderr 追加写入 `/var/lib/docker/containers/<容器ID>/<容器ID>-json.log`，**默认没有大小限制**。一个陷入错误循环的应用能在一天内写出几十 GB。

### 4.2 全局默认配置

```json
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "100m",
    "max-file": "3"
  },
  "live-restore": true
}
```

```bash
sudo systemctl restart docker
```

> ⚠️ **最重要的坑（务必记住）**：`daemon.json` 里的日志配置只在**创建容器时**写入容器的 `HostConfig`，**已存在的容器不会自动生效**——重启 dockerd 或重启容器都不会改变。必须**重建容器**（`docker rm` 后按原参数重新 `docker run`，或 `docker compose up -d --force-recreate`）。

```bash
# 检查某容器是否真的生效（map[] 为空 = 没有 max-size）
docker inspect --format '{{.LogPath}} {{.HostConfig.LogConfig}}' <容器名>

# 单容器创建时指定
docker run -d --log-opt max-size=50m --log-opt max-file=3 registry.example.com/team/app:v1.4.2
```

### 4.3 磁盘已满时的救急

```bash
# 找出最大的日志文件
du -sh /var/lib/docker/containers/*/*-json.log | sort -h | tail

# 用 truncate 清空，不要 rm（容器仍持有句柄，rm 后空间不释放、df 与 du 对不上）
truncate -s 0 /var/lib/docker/containers/<容器ID>/<容器ID>-json.log
df -h /var/lib/docker
```

> ⚠️ 清空会丢失已有日志，操作前确认是否需要保留；这只是救急，治本仍是配轮转并重建存量容器。`live-restore: true` 可让 dockerd 重启时**不停止容器**，是生产改 daemon.json 的必备前置（见 [④ 篇](/docker-alerting) 第 3 章）。

---

## 5. 🗄️ 第四优先级：存储驱动与镜像效率

| 项 | 官方要点 |
| :--- | :--- |
| overlay2 | 官方推荐的默认存储驱动；`docker info` 可确认当前值 |
| `--storage-opt size=` | 限制容器文件系统大小，**仅对 btrfs / overlay2 / windowsfilter / zfs 有效**；且 overlay2 下**要求底层文件系统为 xfs 并以 pquota 挂载选项挂载** |
| 底层文件系统 | 官方明确 overlay2 的前置要求，切换前用 `docker info` 与 `xfs_info` 核对 |
| 镜像分层 | 减少层数、合并 RUN、把不变的依赖放前面，最大化构建缓存 |
| 多阶段构建 | 只把运行时产物复制进最终镜像，显著缩小体积、减少拉取时间 |

```bash
docker info | grep -A 3 "Storage Driver"
docker system df -v          # 查看镜像/容器/卷/构建缓存各占多少
docker history <镜像> --no-trunc
```

```bash
# 清理（谨慎，先看清楚再执行）
docker image prune           # 删虚悬镜像
docker container prune       # 删已停止容器
docker system df             # 清理前后对比
# docker system prune -a --volumes   # ⚠️ 会删所有未使用镜像与卷，生产禁用无确认执行
```

> ⚠️ **`docker system prune -a --volumes` 是高危命令**：会删除未被容器引用的镜像与数据卷，可能造成数据丢失。生产环境禁止在脚本里无条件执行，清理必须有清单与确认（见 [⑦ 巡检](/docker-inspection)）。

---

## 6. 🌐 第五优先级：网络与启动行为

| 项 | 建议 |
| :--- | :--- |
| 自定义 bridge 网络 | 容器间用容器名做 DNS 互访，避免用已废弃的 `--link` 与硬编码容器 IP |
| 端口映射 | 只暴露必要端口，绑定到指定主机地址而非全网卡 |
| 重启策略 | `--restart=unless-stopped` 或 `on-failure`，配合 `live-restore` 覆盖 dockerd 重启场景 |
| 健康检查 | `HEALTHCHECK` 或 compose `healthcheck`，让编排能感知"进程活着但服务不工作" |
| 卷 | 有状态数据用命名卷，避免写容器可写层（性能与可迁移性都更好） |

```yaml
services:
  app:
    image: registry.example.com/team/app:v1.4.2
    restart: unless-stopped
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
    deploy:
      resources:
        limits:
          cpus: "2.0"
          memory: 1G
    healthcheck:
      test: ["CMD", "curl", "-f", "http://127.0.0.1:8080/healthz"]
      interval: 30s
      timeout: 3s
      retries: 3
```

> 📌 Compose 的 `deploy.resources.limits` 在不同版本/模式下的生效范围有差异，用 `docker inspect` 复核 `HostConfig` 是否真的写入了限制，不要只看 YAML 写得对。

---

## 7. 🔁 调优闭环与模板

```text
1. 测基线：CPU/内存/节流、日志增长速率、镜像体积、启动耗时、磁盘占用
2. 找瓶颈：内存限制失准？CPU 节流？日志无轮转？镜像过大？存储驱动不合适？
3. 单点改：一次一个变量，记录变更单号与 docker inspect 前后快照
4. 双场景验证：常态 + 峰值/故障（重启 dockerd、容器 OOM、磁盘高水位）
5. 固化：写入运行规范、[⑦ 巡检](/docker-inspection) 基线、[④ 告警](/docker-alerting) 阈值
6. 回滚：不达标按原参数重建容器或还原 daemon.json
```

```text
【调优项】____（内存/CPU/日志轮转/存储/镜像分层）
【变更前】P95 内存 ____Mi  节流率 ____  日志日增 ____MB  镜像 ____MB  启动 ____s
【变更后】P95 内存 ____Mi  节流率 ____  日志日增 ____MB  镜像 ____MB  启动 ____s
【常态验证】通过 / 不通过
【峰值验证】通过 / 不通过
【结论】固化 / 回滚（变更单号 ____）
```

---

## 8. ⚠️ 常见坑清单

1. **以为 `--memory` 就封顶了** → 未设 `--memory-swap` 时还有等量 swap 可用。
2. **改完 daemon.json 以为存量容器也生效** → 只对新建容器生效，必须重建。
3. **磁盘满了直接 `rm` 日志文件** → 句柄未释放，空间不回来；应 `truncate -s 0`。
4. **不给容器设任何资源限制** → 单容器可吃满宿主机，触发整机 OOME。
5. **CPU limit 过小** → 低负载也节流，尾延迟升高。
6. **`--oom-kill-disable` 滥用** → 官方明确不建议，会把风险转嫁给宿主机。
7. **overlay2 上直接设 `--storage-opt size`** → 底层非 xfs+pquota 时不可用。
8. **无确认执行 `docker system prune -a --volumes`** → 数据卷被删。
9. **容器内 `free` 判断 swap** → 看到的是宿主机值，不可信。

---

## 9. ⚙️ dev / prod 差异

| 维度 | dev | prod |
| :--- | :--- | :--- |
| 资源限制 | 可省略 | 必设 `--memory`/`--memory-swap`/`--cpus`/`--pids-limit` |
| 日志 | 可临时 | 全局轮转 + 存量容器重建 + 统一日志采集 |
| daemon.json 变更 | 可直接重启 | `live-restore: true` + 维护窗口 + 回滚快照 |
| 清理 | 可 `system prune` | 白名单 + 确认 + 操作留痕 |
| 镜像 | 允许 latest | 固定 Tag、多阶段构建、可信仓库 |

> ✅ **调优完成标准**：所有生产容器都有资源限制且 `docker inspect` 可验证；日志轮转对存量容器也已生效；`/var/lib/docker` 增长可预测并有告警；镜像体积与启动时间纳入基线；所有参数固化进巡检清单与告警阈值，且可回滚。
