# Docker Compose 生产部署、systemd 托管与资源治理
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 5 篇，承接[基础入门与核心概念](/docker-compose-basics)、[compose.yaml 语法与指令参考](/docker-compose-syntax)、[多服务编排实战](/docker-compose-multi-service)与[环境变量、.env 与多文件覆盖](/docker-compose-env-overrides)，聚焦单机生产落地：生产化改造、systemd 托管、资源限制与镜像治理。后续见[常见故障排查](/docker-compose-troubleshooting)、[性能与资源调优](/docker-compose-tuning)与[巡检工作清单](/docker-compose-inspection)。

Compose 在开发环境「能用」与在生产环境「稳、可控、可回滚」是两回事。生产化的核心不是多写几个字段，而是把**不可控因素收敛**：代码不挂在宿主机、配置与镜像分离、资源有边界、开机能自启、升级可回滚、日志有上限。本文以 v2（`docker compose` 插件，v1 已退役）为主，给出单机生产部署的完整骨架。

---

## 🎯 一、生产与开发的差异（先做减法）

官方《Use Compose in production》给出的生产化方向，落到动作上就是下面这张对照表：

| 关注点 | 开发环境常见做法 | 生产环境应改为 |
| :--- | :--- | :--- |
| 应用代码 | 绑定挂载 `./src:/app` 便于热改 | **去掉代码卷绑定**，代码随镜像构建进容器，外部不可改 |
| 端口 | 直接把 DB / 缓存端口映射到宿主机 | 只暴露必要的入口端口，内部服务用 `expose` |
| 环境变量 | `.env` 里放明文口令 | 凭据脱离仓库，由运维注入 / secrets 管理（占位符化） |
| 日志级别 | DEBUG、详细输出 | 调低详细度，配置日志轮转与聚合 |
| 重启 | 不设或 `no` | `restart: unless-stopped`，避免意外停机 |
| 附加服务 | 无 | 增加日志聚合、指标采集等辅助服务 |
| 镜像 tag | `latest`、随手构建 | 固定语义版本或摘要，可追溯、可回滚 |

> ⚠️ 单机 Compose 适合中小规模单机部署；需要跨节点调度、滚动更新与服务发现时，应评估 Swarm / Kubernetes，而不是把 `deploy` 字段硬塞进单机 `up` 期待它生效。

---

## 🧩 二、生产化 compose 文件改造

沿用第 ④ 篇的多文件覆盖思路：**基础文件描述通用结构，生产文件只写差异**。

```bash
# 目录结构（示例）
/opt/webstack/
├── compose.yaml            # 基础：services/networks/volumes 骨架
├── compose.prod.yaml        # 生产覆盖：去代码卷、加限制、加重启策略、调日志
├── .env                     # 仅放非敏感插值；机密走外部注入
├── compose.yaml.prod.env    # 生产环境变量基线（如需）
```

开发环境 `compose.yaml` 里的代码卷绑定，在生产覆盖文件里清空：

```yaml
# compose.prod.yaml（仅写与基础文件的差异）
services:
  api:
    image: "<repo>/<app>:1.4.2"       # 固定版本，不用 latest
    volumes:                          # 覆盖为空，去掉源码绑定挂载
      - app-data:/var/lib/app
    ports: []                         # 生产不由 api 直接对外
    environment:
      APP_ENV: prod
      LOG_LEVEL: warn
    restart: unless-stopped
    stop_grace_period: 30s
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "5"
    depends_on:
      db:
        condition: service_healthy
```

部署时用两个 `-f`**（顺序重要，后者覆盖前者）**：

```bash
docker compose -f compose.yaml -f compose.prod.yaml config      # 先渲染核对，不启动
docker compose -f compose.yaml -f compose.prod.yaml up -d --remove-orphans
```

要点与坑：

- `config` 只做渲染校验，不连接守护进程、不启动容器，是上线前第一道检查。
- `logging.options.max-size/max-file` 控制 json-file 轮转；⚠️ 轮转参数**只对新建容器生效**，改完需重建容器。
- 生产文件不写明文口令，用 `${VAR:?...}` 强制外部注入或通过 secrets 挂载；占位符示例见第 ④ 篇。
- 注意 `container_name` 会锁死为单实例，生产需要扩缩容时不要写死。

---

## 🛠️ 三、systemd 托管：把 Compose 当作系统服务

Compose 没有内置守护进程，单机生产最常见做法是用 systemd 托管 `docker compose up -d`。下面是一个**可改造的 unit 模板**（路径、服务名均为示例占位符）：

```ini
# /etc/systemd/system/webstack.service
[Unit]
Description=WebStack (Docker Compose)
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/opt/webstack
EnvironmentFile=/opt/webstack/.env.runtime
ExecStartPre=/usr/bin/docker compose -f /opt/webstack/compose.yaml -f /opt/webstack/compose.prod.yaml config --quiet
ExecStart=/usr/bin/docker compose -f /opt/webstack/compose.yaml -f /opt/webstack/compose.prod.yaml up -d --remove-orphans --wait --wait-timeout 120
ExecStop=/usr/bin/docker compose -f /opt/webstack/compose.yaml -f /opt/webstack/compose.prod.yaml down --remove-orphans --timeout 30
ExecReload=/usr/bin/docker compose -f /opt/webstack/compose.yaml -f /opt/webstack/compose.prod.yaml up -d --remove-orphans
TimeoutStartSec=0
TimeoutStopSec=180

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now webstack.service
systemctl status webstack.service              # Active: active (exited) 属正常（oneshot）
journalctl -u webstack.service -f              # 看 unit 级日志
docker compose -f /opt/webstack/compose.yaml ps  # 看容器级状态
```

关键设计说明：

1. **`-f` 一律写绝对路径**：systemd 的 `WorkingDirectory` 与 shell 登录目录不同，相对路径极易解析到错误位置；绝对路径也避免项目名随目录漂移。
2. **`Type=oneshot` + `RemainAfterExit=yes`**：`up -d` 会立即返回，不是常驻前台进程；oneshot 让 systemd 把它当作「一次性动作 + 成功状态」，`stop` 才有对象可执行。若改用前台 `docker compose up`（不加 `-d`）则应设为 `Type=simple`，但日志与信号处理更复杂，生产推荐 oneshot。
3. **`--wait` 配合 healthcheck**：`--wait` 让 `up` 等到服务 running 或 healthy 才返回（可用 `--wait-timeout` 设上限），比「命令返回即算启动成功」可靠得多；没配 healthcheck 的服务只能到 running。
4. **`ExecStartPre` 先 `config --quiet`**：配置或插值错误在拉容器前就暴露，避免半套环境起来。
5. **`Requires/After=docker.service`**：保证 Docker 先就绪；`network-online.target` 用于有外部拉取依赖的场景。
6. **`ExecStop` 用 `down` 而非 `down -v`**：`down` 默认保留命名卷；加 `-v` 会删除匿名卷与命名卷，是生产最常见的数据事故之一。需要彻底清理时必须人工显式执行并二次确认。

> ⚠️ 系统级 unit 的字段名、默认超时与 `docker compose` 选项在不同 systemd / Compose 版本间有差异，本文路径、服务名、超时值均为示例，**以随版本官方手册为准**。

---

## 🧱 四、资源限制：该用哪组字段

Compose 有两套资源字段，选错就等于没限制。先看清适用面：

| 字段组 | 代表字段 | 单机 `docker compose up` 行为 |
| :--- | :--- | :--- |
| 服务级原生字段 | `cpus` / `mem_limit` / `mem_reservation` / `pids_limit` / `shm_size` / `ulimits` | 直接作用于容器，单机首选 |
| `deploy.resources` | `limits.cpus` / `limits.memory` / `limits.pids`、`reservations.cpus/memory` | 较新 v2 会映射部分字段；版本差异大，以随版本官方手册为准 |
| 编排类字段 | `deploy.replicas` / `endpoint_mode` / `placement` / `update_config` | 主要面向 Swarm，单机 `up` 不会实现滚动更新/调度语义 |

一份单机可用的资源骨架：

```yaml
services:
  api:
    image: "<repo>/<app>:1.4.2"
    cpus: "1.5"                 # 可用 CPU 核数（字符串）
    mem_limit: 512m             # 内存硬上限
    mem_reservation: 256m       # 内存软预留
    pids_limit: 200             # 进程/线程数上限
    shm_size: 64m               # /dev/shm 大小，数据库/浏览器类常需调大
    ulimits:
      nofile:
        soft: 4096
        hard: 8192
    restart: unless-stopped
    stop_grace_period: 30s      # SIGTERM 到 SIGKILL 的宽限期
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "5"
```

```bash
docker compose ps                                # 状态
docker compose stats                             # 实时 CPU / 内存 / 网络
docker inspect --format '{{.State.OOMKilled}}' <container>   # 是否被 OOM 杀死
docker compose exec api cat /sys/fs/cgroup/memory.max        # cgroup v2 视角（按版本核对路径）
```

要点与坑：

- `mem_limit` 是硬上限：JVM、Node、Go 等运行时要按「堆 + 元空间 + 直接内存 + 开销」留余量，限制小于运行时默认堆会导致 OOMKilled。
- swap 语义随版本变化：`memswap_limit` 与 `mem_limit` 相等通常表示禁用 swap；未显式设置时默认行为各版本不同，需实测并**以随版本官方手册为准**。
- `json-file` 的 `max-size/max-file` 只对**新建容器**生效，改配置后需 `up -d --force-recreate` 才会应用。
- `cpus` 是「核数」而非百分比；配额型限制在突发负载下会受到 CFS 节流，压测时看 `cpu.stat` 的 throttled 计数。
- `restart: unless-stopped` 与 systemd 的 `Restart=` 不要双重叠加管控同一语义，避免停止/重启行为互相打架；Compose 场景以 `restart` 为主。

---

## 📦 五、镜像治理：可追溯、可回滚、可扫描

1. **固定版本，不用 `latest`**：生产镜像用语义版本标签（如 `1.4.2`）或内容摘要（`repo@sha256:<digest>`）。`latest` 让「同一份 compose 文件」在不同时间部署出不同版本，事故时无法复现。
2. **多阶段构建**：构建工具留在 builder 阶段，runtime 阶段只带运行所需文件，缩小体积与攻击面。

```dockerfile
# syntax=docker/dockerfile:1
FROM golang:1.22-alpine AS builder
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /out/app ./cmd/app

FROM gcr.io/distroless/static:nonroot
COPY --from=builder /out/app /app
USER nonroot:nonroot
EXPOSE 3000
ENTRYPOINT ["/app"]
```

3. **拉取策略显式化**：`docker compose pull` 先拉、`up --pull always` 兜底；离线或内网环境用 `--pull never` 避免误拉导致启动失败。私有仓库凭据走 `docker login` + 凭据助手，**不写进 compose.yaml**。
4. **漏洞扫描纳入发布前检查**：可用 `docker scout cves <image>`（官方工具，随版本核对命令）或团队既有扫描器；镜像仓库名、命名空间均为占位符。
5. **变更发布流程**（先渲染核对，再变更，可回滚）：

```bash
# 1) 渲染最终配置，人工核对插值与合并结果
docker compose -f compose.yaml -f compose.prod.yaml config > /tmp/rendered.yaml
# 2) 仅重建目标服务镜像
docker compose -f compose.yaml -f compose.prod.yaml build api
# 3) 只更新目标服务，不连带重建依赖
docker compose -f compose.yaml -f compose.prod.yaml up -d --no-deps --wait api
# 4) 验收
docker compose -f compose.yaml -f compose.prod.yaml ps
docker compose -f compose.yaml -f compose.prod.yaml logs --since 5m api
# 回滚：把镜像 tag 改回上一版本后重复第 3 步
```

---

## 🧭 六、dev / prod 差异建议

| 维度 | dev（开发/测试） | prod（生产） |
| :--- | :--- | :--- |
| 代码挂载 | 绑定挂载 `.:/app` + 热重载 | 删除代码卷绑定，代码固化进镜像 |
| 镜像标签 | `latest` 或本地构建可接受 | 固定版本 / digest，禁止 `latest` |
| 端口 | 直接映射宿主机多端口便于调试 | 仅暴露必要端口，内部用 `expose` |
| 环境变量 | `.env` 本地明文（不入版本库） | 注入运行时环境 / secrets，最小权限 |
| 日志 | 控制台详细输出 | 限制轮转大小并接入集中日志 |
| 重启 | 可不管或 `no` | `unless-stopped` + systemd 托管 |
| 资源 | 不设限便于调试 | 显式 cpus / 内存 / PIDs 限制并压测校准 |

> ⚠️ `.env` 里放生产凭据属高风险做法：至少保证不入版本库、权限 600，生产优先用密钥管理/编排平台的 secret 机制；本文所有凭据、仓库名、路径均为占位符。

---

## 🧰 七、常见坑速查

- **改了 compose.yaml 但容器没变**：`up -d` 只在配置/镜像变化时重建；强制重建用 `--force-recreate`。
- **`down -v` 误删数据**：`down` 默认不删命名卷；任何带 `-v` 的命令都要当作破坏性操作。
- **systemd 里 `Active: active (exited)` 被误判为失败**：oneshot 服务的正常状态就是 exited，重点看容器 `ps` 与健康检查。
- **`--wait` 一直等不到 healthy**：没配 healthcheck 或 healthcheck 依赖外部服务未就绪；用 `--wait-timeout` 防止无限等待。
- **容器名冲突**：同一项目默认容器名带项目名前缀；多副本环境用项目名隔离，避免手写 `container_name` 锁死为单实例。
- **日志撑爆磁盘**：忘记 `max-size/max-file`，或改了配置没重建容器。
- **把 `deploy.replicas` 当单机副本数用**：单机应改用 `scale` 或 `--scale`，编排字段在单机 up 下不生效。

---

## ✅ 八、上线前检查清单（可填写模板）

| 检查项 | 期望 | 实测 | 结果 |
| :--- | :--- | :--- | :--- |
| `config` 渲染无告警、插值为预期值 | 通过 | ____ | ☐ |
| 生产文件已去掉代码卷绑定 | 是 | ____ | ☐ |
| 镜像固定版本/digest，无 `latest` | 是 | ____ | ☐ |
| healthcheck 覆盖关键服务，`--wait` 可就绪 | 通过 | ____ | ☐ |
| `cpus` / `mem_limit` / `pids_limit` 经压测校准 | 通过 | ____ | ☐ |
| 日志轮转已生效（新建容器验证） | 通过 | ____ | ☐ |
| systemd `enable --now` 且重启机器后自恢复 | 通过 | ____ | ☐ |
| `down` 不删卷、备份/恢复演练通过 | 通过 | ____ | ☐ |
| 回滚路径（上一版 tag）已验证 | 通过 | ____ | ☐ |

---

## 📚 参考来源与整理说明

- Docker 官方文档：Compose Deploy Specification（`deploy.resources.limits/reservations`、`cpus`、`memory`、`pids`、`restart_policy` 等字段与语义）、Define services in Docker Compose（`container_name`、`scale`、服务级字段）、`docker compose up`（`-d`、`--wait`、`--wait-timeout`、`--force-recreate`、`--no-deps`、`--pull`、`--remove-orphans`、`--scale`）、Using Compose in production（去掉代码绑定、端口/环境变量调整、`restart`、日志聚合、多文件覆盖与重新部署流程）。文档链接：https://docs.docker.com/reference/compose-file/deploy/ 、https://docs.docker.com/reference/compose-file/services/ 、https://docs.docker.com/reference/cli/docker/compose/up/ 、https://docs.docker.com/compose/production/ 。
- 字段默认值、单位、选项可用性与 systemd 指令语义**以随版本官方手册为准**；本文未固化未经核实的取值；v1（`docker-compose` 连字符，Python，已退役）不再作为生产方案，统一以 v2（`docker compose` 插件）为主。
- 文中路径 `/opt/webstack`、镜像仓库 `<repo>/<app>`、服务名 `webstack`、摘要 `<digest>`、环境变量文件 `.env.runtime` 均为占位示例，不含任何真实主机、账号、口令或公网地址。
- 整理说明：本文按「生产化改造 → systemd 托管 → 资源限制 → 镜像治理 → 上线检查」组织，便于按步落地与验收；与同系列其他篇目保持统一的专题式样式，不套 ①~⑦ 生命周期编号。
