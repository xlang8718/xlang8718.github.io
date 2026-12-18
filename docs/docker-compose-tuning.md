# Docker Compose 性能与资源调优
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 7 篇，承接[生产部署、systemd 托管与资源治理](/docker-compose-production)与[常见故障排查](/docker-compose-troubleshooting)，把「资源限制」进一步推进到「调优」：如何设定 CPU / 内存 / I/O 的具体取值、如何用数据找到瓶颈、如何按负载类型校准参数。下一篇见[巡检工作清单](/docker-compose-inspection)。

Compose 的调优不是「把限制调到最大」，而是**先测出应用真实需求，再给出可验证的边界**——限制过小会 OOMKilled / CFS 节流，过大则一台宿主机上的容器互相挤压。本文以 v2（`docker compose` 插件，v1 已退役）为主，所有字段名、单位、默认值与可用性**以随版本官方手册为准**。

---

## 🎯 一、调优方法论：先测量，再设限

调优应遵循一条闭环，避免凭感觉改参数：

```text
建立基线 → 施加负载 → 观察指标 → 定位瓶颈 → 调整一个变量 → 复测对比 → 固化到 compose 文件
```

三条原则：

1. **一次只改一个变量**：同时改 CPU、内存、副本数，无法归因哪个生效。
2. **有界压测**：在隔离环境逐步加压到性能拐点，记录「刚好满足 SLA」的资源值，生产再留 20%~30% 余量。
3. **区分两类目标**：
   - **上限（limit）**：防止单容器吃满宿主机，是稳定性的护栏。
   - **预留（reservation）**：给调度/编排参考的软保证，单机 `up` 下更多是语义提示。

> ⚠️ 单机 Compose 没有调度器，`deploy.resources` 里面向 Swarm 的调度语义在单机 `up` 下不会真正生效；服务级原生字段（`cpus` / `mem_limit` 等）才是单机调优的落点，二者取值需保持一致（官方规范明确要求）。

---

## 📊 二、我是怎么看指标的（观测入口）

调参前先有数据。Compose 自带的多数命令是「看状态」，量化指标要配合 cgroup 与系统工具。

```bash
docker compose stats --no-stream                # 一次性抓取 CPU%/内存/网络/块 I/O
docker compose stats --format json --no-stream  # JSON 输出，便于采集
docker compose stats -a                         # 含已停止容器
docker stats --no-stream <container>            # 单容器细看（Compose 命令的底层入口）
top -H -p <pid>                                 # 容器内线程视角（进入容器或查宿主 PID）

# cgroup v2 视角（路径随版本/运行时不同，以随版本官方手册为准）
docker compose exec <service> cat /sys/fs/cgroup/cpu.stat
docker compose exec <service> cat /sys/fs/cgroup/memory.current
docker compose exec <service> cat /sys/fs/cgroup/memory.events
```

关键指标与判读：

| 指标 | 来源 | 说明瓶颈 |
| :--- | :--- | :--- |
| `CPU %` 长期接近上限 | `compose stats` | CPU 配额偏小或应用计算密集 |
| `cpu.stat` 的 `nr_throttled` 持续增长 | cgroup v2 | CFS 节流，配额不足 |
| `MEM USAGE` 逼近 `mem_limit` | `compose stats` | 内存不足 / 存在泄漏 |
| `memory.events` 的 `oom_kill` 增加 | cgroup v2 | 已发生 OOM 杀死 |
| `Block I/O` 高、延迟大 | `compose stats` / `iostat` | 磁盘成为瓶颈 |
| 连接数 / 队列堆积 | 应用自身指标 | 并发或线程池配置问题 |

> ⚠️ `docker compose stats` 显示的内存通常**不含**页面缓存的全部口径差异，判断 OOM 请以 `inspect` 的 `OOMKilled` 与 cgroup `memory.events` 为准。

---

## 🧠 三、CPU 调优

### 3.1 字段速查

| 字段 | 语义 | 要点 |
| :--- | :--- | :--- |
| `cpus` | 容器可用的 CPU 核数，可为小数 | `"1.5"` 即 1.5 核；`0` 表示不限；需与 `deploy.cpus` 一致 |
| `cpu_shares` | 相对权重（软限制） | 仅在其他容器争抢 CPU 时起作用；默认权重以随版本官方手册为准 |
| `cpu_period` / `cpu_quota` | CFS 调度周期 / 配额（微秒） | `--cpus` 本质是二者的便捷封装；多数场景用 `cpus` 即可 |
| `cpuset` | 绑定指定 CPU 核 | 如 `0-3`、`0,1`；NUMA / 低延迟场景才用 |
| `cpu_rt_runtime` / `cpu_rt_period` | 实时调度器参数 | 仅支持实时调度的平台可用；误用有饿死系统进程风险 |
| `cpu_count` / `cpu_percent` | 可用 CPU 数 / 百分比 | 平台相关，部分运行时才支持 |

### 3.2 一份可校准的 CPU 骨架

```yaml
services:
  api:
    image: "<repo>/<app>:1.4.2"
    cpus: "2.0"          # 先按压测结果给，上限留余量
    cpu_shares: 512      # 同宿主机多服务时的相对权重（软）
    # 低延迟专用：绑定核，谨慎使用
    # cpuset: "0-1"
    # 实时调度仅在明确需求且平台支持时启用
    # cpu_rt_runtime: "400ms"
    # cpu_rt_period: "1400us"
```

要点与坑：

- **`cpu_shares` 是权重不是配额**：CPU 空闲时容器可用满核；只有争抢时才按比例分配，别当硬上限用。
- **`cpus` 会导致 CFS 节流**：突发流量下 `cpu.stat` 的 throttled 增长属正常，但若常态节流说明配额偏小。
- **`cpuset` 是双刃剑**：绑核能减少上下文切换与 NUMA 跨节点访问，但绑定过少会在突发时无核可用；容器不应绑满宿主机所有核。
- **别把 `deploy.replicas` 当单机副本**：扩副本用 `scale` / `--scale`，编排字段在单机 `up` 下不生效（见第 ⑤ 篇）。

---

## 💾 四、内存调优

### 4.1 `memswap_limit` 语义（最容易设错）

官方定义：`memswap_limit` 表示**内存 + swap 的总量**，`memory` 才是非 swap 部分。设错会导致「以为限制了 512m，实际可用 1g」。

| 配置 | 容器可用总量 |
| :--- | :--- |
| `memory=300m`，`memswap_limit=1g` | 300m 内存 + 700m swap |
| `memory=300m`，`memswap_limit=0` | 视为未设置（按未设置规则走） |
| `memory=300m`，`memswap_limit=300m` | 300m 内存 + **禁用 swap** |
| `memory=300m`，未设 `memswap_limit` | 若宿主有 swap，最多再用 300m（共 600m） |
| `memswap_limit=-1` | 不限 swap，上限为宿主可用量 |

### 4.2 一份内存骨架（以 Java 服务为例）

```yaml
services:
  api:
    image: "<repo>/<app>:1.4.2"
    mem_limit: 1g                 # 硬上限：需覆盖堆+元空间+直接内存+线程栈+开销
    mem_reservation: 768m         # 软预留
    mem_swappiness: 0             # 0=关闭匿名页交换；默认继承宿主，以随版本官方手册为准
    oom_kill_disable: false       # 一般保持 false，让 OOM 有确定性行为
    oom_score_adj: -100           # 关键服务降低被宿主 OOM 选中的概率（-1000~1000）
    pids_limit: 300               # 防 fork 炸弹；-1 为不限
    shm_size: 128m                # /dev/shm，数据库/浏览器/共享内存应用常需调大
    ulimits:
      nofile:
        soft: 4096                # 高并发连接的常见瓶颈点
        hard: 8192
      nproc: 65535
```

要点与坑：

- **留余量**：JVM 容器里 `-Xmx` 只是堆，元空间 / 直接内存 / 线程栈都在 `mem_limit` 之内；设 `mem_limit=-Xmx` 必然 OOMKilled。
- **`mem_limit` 与 `deploy.limits.memory` 需一致**：官方规范要求两处对应，否则渲染/行为可能不一致。
- **`oom_kill_disable: true` 谨慎**：内存耗尽时容器会挂住而非被杀，可能拖垮整机的内存回收，通常只在特殊批处理场景使用。
- **`pids_limit` 防连锁**：设太小会让多线程应用启动失败；按「线程数峰值 × 余量」估算。
- **`shm_size` 默认偏小**：PostgreSQL / Chrome / 使用 POSIX 共享内存的应用，默认 `/dev/shm` 往往不够（见第 ⑥ 篇故障篇）。

---

## 🛢️ 五、磁盘 I/O 调优

`blkio_config` 控制块设备 I/O 权重与速率（取值与设备路径随内核 / 存储驱动 / 版本不同，**以随版本官方手册为准**）：

```yaml
services:
  db:
    image: "<repo>/<db>:1.0"
    blkio_config:
      weight: 300                 # 相对带宽权重，10~1000，默认 500
      weight_device:
        - path: /dev/sdb
          weight: 400
      device_read_bps:
        - path: /dev/sdb
          rate: "12mb"            # 每秒读字节数
      device_write_bps:
        - path: /dev/sdb
          rate: "1024k"           # 每秒写字节数
      device_read_iops:
        - path: /dev/sdb
          rate: 120               # 每秒读操作数
      device_write_iops:
        - path: /dev/sdb
          rate: 30                # 每秒写操作数
    storage_opt:
      size: "20G"                 # 依赖具体 storage driver
```

要点与坑：

- `path` 必须是设备的**符号路径**，写错设备等于没限制；容器化环境设备名可能变化，慎用固定 `/dev/sdX`。
- 速率限制对数据库往往**弊大于利**：先用 `iostat` / `compose stats` 确认 IOPS 是瓶颈再设，盲目限速会把延迟放大。
- 命名卷 vs 绑定挂载的性能差异主要在宿主文件系统与驱动，调优前先确认卷类型（见第 ③ 篇）。

---

## 🌐 六、网络与内核参数调优

```yaml
services:
  api:
    image: "<repo>/<app>:1.4.2"
    sysctls:
      net.core.somaxconn: 1024      # 仅可用内核 namespaced 的 sysctl
      net.ipv4.tcp_syncookies: 0
```

- **`sysctls` 只能用 namespaced 参数**：影响宿主机的内核参数 Docker 不允许在容器内改。
- **服务名 DNS 优于写死 IP**：容器重建 IP 会变，调优网络时也不要在配置里固化容器地址。
- **端口绑定地址影响性能路径**：`127.0.0.1:8080:80` 只走回环；对外发布要配合防火墙/安全组（见第 ④⑥ 篇）。
- **`network_mode: host`** 能减少一层 NAT 开销，但牺牲隔离与端口独立性，只在延迟敏感且安全可控时评估。

---

## 🏗️ 七、镜像与构建调优

运行期调优之外，构建期优化能同时改善启动速度与镜像体积：

```yaml
services:
  api:
    build:
      context: .
      dockerfile: Dockerfile.prod
      target: prod                # 多阶段构建的最终阶段
      args:
        GIT_COMMIT: "<commit-sha>"
      cache_from:                 # 复用远程/本地缓存来源
        - "<repo>/<app>:cache"
      cache_to:                   # 导出缓存供后续构建共享
        - "<repo>/<app>:cache"
      additional_contexts:
        assets: ./assets          # 命名上下文，缩小 context 体积
      network: host               # 构建期网络模式：default/none/host
      ssh:                        # 构建期拉取私有仓库用，凭据不落镜像层
        - default
```

要点与坑：

- **`cache_from` / `cache_to` 遇到不支持的缓存类型会被忽略**，不会让构建失败——CI 里要确认缓存确实命中，别以为配了就生效。
- **`no_cache: true` 只针对 Dockerfile 声明的层**，基础镜像仍可取自本地；排障时临时用，别常开。
- **`ssh` / BuildKit secret 挂载**用于构建期私密数据，避免把凭据写进镜像层；具体挂载语法以随版本官方手册为准。
- **缩小构建上下文**：用 `.dockerignore` 排除 `.git`、日志、依赖缓存，能显著减少构建传输量。

---

## 🧭 八、dev / prod 调优差异

| 维度 | dev（开发/测试） | prod（生产） |
| :--- | :--- | :--- |
| 限制 | 可不设限便于调试 | 显式 `cpus` / `mem_limit` / `pids_limit` 并经压测校准 |
| swap | 不关心 | 明确 `memswap_limit` 语义，数据库类通常禁 swap |
| 权重 | 不设 | 多服务共宿主机时设 `cpu_shares` / `blkio_config.weight` |
| 内核参数 | 默认即可 | 按连接数/队列调 `sysctls` / `ulimits.nofile` |
| 构建 | 本地构建、可用 `latest` | 固定 tag + `cache_to` 共享缓存 + 扫描 |
| 变更方式 | 随手 `up --build` | 一次改一个变量，`--no-deps` 定点更新后复测 |

> ⚠️ 调优值高度依赖业务负载与内核/运行时版本，本文所有数值（如 1g、512、0）均为教学示例，**以随版本官方手册为准并按实测调整**。

---

## 🧰 九、常见坑速查

- **「限制设了没生效」**：先 `docker compose config` 看渲染结果，确认改的是服务级字段而非单机不生效的 `deploy` 编排字段。
- **「加了内存限制反而频繁重启」**：`mem_limit` 小于运行时实际需求 → OOMKilled，用 `inspect` 的 `OOMKilled` 和 `memory.events` 确认。
- **「CPU 明明空闲但应用慢」**：查 `cpu.stat` 是否被 CFS 节流，或单线程应用撞到 `cpus` 的单核上限。
- **「swap 限制迷惑」**：`memswap_limit` 是内存+swap 总量，不是 swap 单独额度。
- **「nofile 不够报 too many open files」**：容器 `ulimits.nofile` 的 hard 上限受宿主限制，宿主也要同步调。
- **「blkio 限速后延迟暴涨」**：I/O 限速放大队列延迟，确认瓶颈后再设，且核对设备路径。
- **「sysctl 设置被拒」**：用了非 namespaced 参数，Docker 不允许在容器内改宿主机级内核参数。
- **「一次改一堆参数」**：无法归因，回滚也困难；坚持单变量 + 复测。

---

## ✅ 十、调优记录模板（可填写）

| 项目 | 内容 |
| :--- | :--- |
| 服务名 / 镜像 tag | ____ |
| 基线指标（CPU% / 内存 / IOPS / 延迟） | ____ |
| 瓶颈判定（CPU / 内存 / I/O / 网络 / 应用） | ____ |
| 调整的变量与原值 → 新值 | ____ |
| 复测指标与 SLA 对比 | ____ |
| 是否引入副作用（节流 / OOM / 延迟） | ____ |
| 最终固化到哪个 compose 文件 | ____ |
| 版本/运行时边界备注 | ____ |

---

## 📚 参考来源与整理说明

- Docker 官方文档：Compose Container specification（`cpus` / `cpu_shares` / `cpu_period` / `cpu_quota` / `cpuset` / `cpu_rt_runtime` / `cpu_rt_period`、`mem_limit` / `mem_reservation` / `memswap_limit` / `mem_swappiness` / `oom_score_adj` / `oom_kill_disable` / `pids_limit` / `shm_size` / `ulimits` / `sysctls` / `blkio_config` / `storage_opt` 的字段语义）、Engine《Resource constraints》（CFS 调度、`--cpus` 与 period/quota 等价、内存与 swap 换算）、Compose Build Specification（`cache_from` / `cache_to` / `no_cache` / `additional_contexts` / `ssh` / `network`）、`docker compose stats`（`--no-stream` / `--format` / `-a` / `--aggregate`）。文档链接：https://docs.docker.com/reference/compose-file/container-spec/ 、https://docs.docker.com/engine/containers/resource_constraints/ 、https://docs.docker.com/reference/compose-file/build/ 、https://docs.docker.com/reference/cli/docker/compose/stats/ 。
- 字段名、单位、默认值、cgroup v1/v2 差异与选项可用性**以随版本官方手册为准**；本文未固化未经核实的取值；v1（`docker-compose` 连字符，Python，已退役）不作为方案，统一以 v2（`docker compose` 插件）为主。
- 文中镜像仓库 `<repo>`、tag、设备路径 `/dev/sdb`、`<commit-sha>`、数值均为示例占位符，不含任何真实主机、账号、口令或公网地址。
- 整理说明：本文按「方法论 → 观测 → CPU → 内存 → I/O → 网络内核 → 构建 → dev/prod → 坑 → 模板」组织，聚焦「如何把限制变成可验证的调优」，与第 ⑤ 篇的资源限制骨架分工互补；与同系列保持统一专题式样式，不套 ①~⑦ 生命周期编号。
