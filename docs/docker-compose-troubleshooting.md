# Docker Compose 常见故障排查
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 6 篇，承接[多服务编排实战](/docker-compose-multi-service)、[环境变量与多文件覆盖](/docker-compose-env-overrides)与[生产部署、systemd 托管与资源治理](/docker-compose-production)，按「先定位范围 → 再看渲染配置 → 然后看容器状态 → 最后看日志与网络」的顺序，把 Compose 高频故障收敛成可复用的处置路径。后续见[性能与资源调优](/docker-compose-tuning)与[巡检工作清单](/docker-compose-inspection)。

Compose 的报错大多不是「Compose 本身坏了」，而是配置渲染、镜像、容器、网络、存储五层中的某一层与预期不符。排障的关键是先确定**问题在哪一层**，避免一上来就 `down -v` 重来——那往往会把证据和数据一起清掉。

---

## 🎯 一、排障总原则与四步法

```text
第 1 步 定位范围：是配置问题、镜像问题，还是容器运行时问题？
第 2 步 看渲染结果：docker compose config（合并 + 插值后的真实配置）
第 3 步 看容器状态：docker compose ps / inspect（为什么没起来、退出码）
第 4 步 看日志与网络：logs / exec / port（起来之后为什么不通）
```

三条铁律：

1. **先看 `config`，再改文件**。你以为生效的配置和被 Compose 渲染出来的配置常常不是一回事（多文件覆盖、插值、路径解析都会改变结果）。
2. **先取证，再处置**。保留 `ps`、`logs`、`inspect` 输出；`down -v`、`--force-recreate`、`prune` 都是破坏性动作。
3. **一次只改一个变量**。改完重新渲染 + 复测，避免多点同时变更导致无法归因。

> ⚠️ 所有域名、仓库名、容器名、路径均为示例占位符；生产环境不要直接照抄删除类命令。

---

## 🧰 二、命令速查表

| 目的 | 命令 | 说明 |
| :--- | :--- | :--- |
| 校验并渲染配置 | `docker compose config` | 合并 `-f` 文件、插值、短语法展开为规范格式 |
| 只校验不输出 | `docker compose config -q` | CI 里做配置门禁 |
| 看当前生效的环境变量 | `docker compose config --environment` | 排查插值来源（shell / `--env-file` / 项目 `.env`） |
| 看服务 / 网络 / 卷名 | `docker compose config --services` / `--networks` / `--volumes` | 确认项目名前缀与资源名 |
| 容器状态 | `docker compose ps -a` | 含已退出容器，看 State / Ports |
| 容器详情 | `docker compose inspect <服务名>` 或 `docker inspect <容器>` | 退出码、OOMKilled、挂载、网络 |
| 日志 | `docker compose logs -f --tail=200 <服务名>` | 按服务过滤，避免全量刷屏 |
| 进程 | `docker compose top <服务名>` | 容器内进程是否卡死 |
| 资源 | `docker compose stats` | 实时 CPU / 内存 / 网络 I/O |
| 端口映射 | `docker compose port <服务名> <容器端口>` | 查宿主机实际映射端口 |
| 容器内心跳 | `docker compose exec <服务名> sh` | 进容器查 DNS / 连通性 / 文件 |
| 项目列表 | `docker compose ls` | 列出所有运行中的 Compose 项目及配置文件路径 |

---

## 🔥 三、高频故障一：启动失败 / 配置校验错误

**现象**：`docker compose up` 直接报错退出，没有容器被创建。

**常见原因与处置**：

```bash
# 1) 配置语法 / 插值错误：让 Compose 自己说出问题
docker compose -f compose.yaml config        # 打印渲染结果，定位报错行
docker compose -f compose.yaml config -q     # 只校验，CI 门禁用
```

- `services.x must be a mapping`、`invalid type`：YAML 缩进或列表/映射写错（常见于 `environment` 写成了字符串）。
- `${VAR:?...}` 报「required variable is not set」：变量确实没提供。查来源优先级：

```bash
docker compose config --environment        # 打印用于插值的环境
docker compose --env-file .env.prod config # 显式指定 env 文件后再看
```

- `Additional properties are not allowed`：字段拼写错误或用到了当前版本不支持的字段，核对 Compose 规范版本。
- `version is obsolete` 之类告警：v2 已不需要 `version:` 顶层字段，删除即可（告警非致命，但应清理）。
- 多文件覆盖后「我写的配置不见了」：`-f` 顺序决定优先级，**后面的文件覆盖前面的**；用 `config` 看最终结果，并检查相对路径是相对第一个（base）文件解析的。

> ⚠️ 代码块外不要写裸的双花括号模板表达式；VitePress 基于 Vue，会把这类表达式当作模板插值解析。插值语法一律写在代码块内。

---

## 🔥 四、高频故障二：容器反复重启（Restarting / Exited）

**现象**：`docker compose ps` 显示 `Restarting (1)` 或频繁 `Exited (137)`。

**处置路径**：

```bash
docker compose ps -a
docker compose logs --tail=200 <服务名>          # 先看应用日志
docker inspect <容器名> --format '{{.State.ExitCode}} {{.State.OOMKilled}}'
docker compose events                             # 实时看 create/start/die/health_status
```

按退出码与征兆分类：

| 征兆 | 高概率原因 | 处置 |
| :--- | :--- | :--- |
| ExitCode 137 + OOMKilled=true | 内存超 `mem_limit` / 宿主 OOM | 调大限制或降低运行时堆，见第 ⑤ 篇 |
| ExitCode 1 + 应用日志报错 | 启动命令 / 配置 / 依赖未就绪 | 修应用配置或补 `depends_on` 健康条件 |
| ExitCode 125 | `docker run` 参数本身错误（entrypoint / 挂载不存在） | 核对 `command` / `entrypoint` / 卷路径 |
| ExitCode 127 | 容器内找不到命令 | 镜像里没装该命令，或 PATH / 换行符问题 |
| 起几秒就重启、无日志 | healthcheck 判失败 + `restart` 策略叠加 | 检查 healthcheck 命令与 `start_period` |

关键辨析：

- `restart: always`/`unless-stopped` 只负责「退出后拉起」，**不修复根因**；反复重启时先看日志再决定是否临时关掉重启策略取证。
- `depends_on` 默认只保证「容器已启动」，不等于「服务可用」。DB 类要配 healthcheck，并用 `condition: service_healthy` 等待（详见第 ③ 篇）。
- `docker compose up` 检测配置或镜像变化会自动重建容器；只重建单个服务用 `up -d --no-deps --force-recreate <服务名>`，避免连坐依赖。

---

## 🔥 五、高频故障三：端口映射与「访问不通」

**现象**：容器 `Up` 但宿主机 `curl` 不通，或被占端口导致启动失败。

```bash
docker compose port <服务名> 80                  # 宿主机实际映射端口
docker compose ps                                 # Ports 列：0.0.0.0:8080->80/tcp 等
ss -lntp | grep ':8080'                           # 宿主端口占用
curl -v http://127.0.0.1:8080/                    # 回环自测
```

排查要点：

1. **`ports` 与 `expose` 分工**：只有 `ports` 才发布到宿主机；`expose` 仅对同网络容器可见。用 `expose` 却从宿主机访问，必然不通。
2. **绑定地址**：`"127.0.0.1:8080:80"` 只监听回环，外部机器连不上；`"8080:80"` 默认监听所有地址，生产要配合防火墙。
3. **端口冲突**：`Bind for 0.0.0.0:8080 failed: port is already allocated`——换宿主端口或停掉占用进程；不要盲目 `docker system prune`。
4. **改端口不生效**：配置变化后 Compose 应重建容器；用 `docker compose up -d --force-recreate <服务名>` 强制重建，并确认没有旧容器残留（检查 `--remove-orphans`）。
5. **容器内能连、宿主机不能连**：多为主机防火墙 / 安全组 / 反代配置问题，而非 Compose 问题。

> ⚠️ 示例端口 8080/80 为教学值；生产端口与监听地址按实际安全策略设置。

---

## 🔥 六、高频故障四：服务间 DNS 与网络不通

**现象**：容器里 `curl http://db:5432` 报 `could not resolve host` 或 connection refused。

```bash
docker compose exec <服务名> sh
# 容器内：
getent hosts db        # 服务名能否解析
ping -c 2 db           # 网络可达性（镜像无 ping 时用 nc -vz db 5432）
wget -qO- http://api:3000/health
```

排查要点：

1. **必须在同一网络**：两个服务要同时接入至少一个共同 network；否则 DNS 里没有对方名字。
2. **用服务名，不用容器名或 IP**：Compose 默认网络按服务名提供 DNS；容器重建后 IP 会变，写死 IP 是常见坑。
3. **`container_name` 的副作用**：显式指定 `container_name` 后服务无法 `scale`，多副本场景应去掉它，用服务名 + 项目名隔离。
4. **DNS 缓存 / 网络未重建**：改了 networks 后需要重建容器；`docker compose down` 会删除默认网络，`up` 时重建。
5. **`network_mode: host` 或 `service:xxx`**：这类模式会共享网络命名空间，服务名 DNS 与端口语义随之改变，排查时要先确认当前网络模式。

---

## 🔥 七、高频故障五：数据卷与权限问题

**现象**：数据库启动报权限拒绝、重启后数据丢失、配置文件改了不生效。

```bash
docker compose config --volumes            # 确认命名卷
docker inspect <容器> --format '{{json .Mounts}}'   # 实际挂载来源与模式
docker compose exec <服务名> id            # 容器内运行用户 UID/GID
```

排查要点：

1. **命名卷 vs 绑定挂载 vs 匿名卷**：
   - 命名卷（`db-data:/var/lib/db`）由 Compose 管理，容器重建后数据保留。
   - 绑定挂载（`./conf:/etc/app:ro`）直接映射宿主路径，注意宿主机文件权限与 `:ro`。
   - 匿名卷在 `down` 后不会自动复用，需持久化的数据务必用命名卷或显式绑定路径。
2. **`down -v` 删除命名卷**：官方文档明确 `-v/--volumes` 会删除 Compose 文件中声明的命名卷和容器上的匿名卷，**这是最常见的数据事故**。生产处置应先用 `stop` / `up --force-recreate`，确认备份后再决定是否 `down -v`。
3. **权限拒绝**：容器内进程 UID 对挂载目录无写权限。核对 `user:` 指令、宿主目录属主与模式；rootless / SELinux 环境还需核对额外标签（以随版本官方手册为准）。
4. **挂载覆盖了镜像内目录**：把空配置目录挂到 `/etc/app` 会遮掉镜像内的默认配置，导致「配置丢失」假象。先复制默认配置到宿主再挂载。
5. **数据库类应用的 `/dev/shm`**：默认 64MB 偏小可能导致启动/性能异常，用 `shm_size` 调整（见第 ⑤ 篇）。

---

## 🔥 八、高频故障六：镜像拉取与构建失败

**现象**：`pull access denied`、`manifest unknown`、`no space left on device`。

```bash
docker compose pull                          # 单独拉取，暴露具体镜像错误
docker compose config --images               # 列出最终要用的镜像名
docker compose build <服务名>                # 单独构建，看构建日志
docker system df                             # 镜像/构建缓存占盘
```

排查要点：

1. **镜像名 / tag 拼错**：`config --images` 看最终镜像名；私有仓库名、命名空间拼写错误会报 pull denied。
2. **登录态**：私有仓库需先 `docker login`；CI 里用 secrets 注入凭据，不要写进 compose 文件。
3. **架构不匹配**：在 arm 宿主拉取仅 amd64 的镜像会报 manifest 不匹配，确认多架构支持。
4. **磁盘满**：`docker system df` 定位是镜像还是构建缓存；清理是破坏性操作，生产先在变更窗口执行并确认可重建。
5. **`--pull` 策略**：`up --pull always|missing|never`；离线环境用 `never` 避免误拉失败，内网按需配镜像加速（见《Docker 镜像加速》）。

---

## 🔥 九、处置 SOP 与回滚

**推荐顺序**（先取证、后变更、再验证）：

```bash
# 取证（贴到工单）
docker compose -f compose.yaml -f compose.prod.yaml config > /tmp/rendered.yaml
docker compose -f compose.yaml -f compose.prod.yaml ps -a
docker compose -f compose.yaml -f compose.prod.yaml logs --since 30m <服务名>
docker inspect <容器> --format '{{json .State}}'

# 变更（只动目标服务，避免连坐）
docker compose -f compose.yaml -f compose.prod.yaml up -d --no-deps <服务名>

# 验证
docker compose -f compose.yaml -f compose.prod.yaml ps
docker compose -f compose.yaml -f compose.prod.yaml exec <服务名> <健康检查命令>

# 回滚：把镜像 tag / 配置恢复到上一版，再执行一次目标服务 up
```

**不要做的事**：

- 先 `down -v`、`system prune -a`「清干净再说」——证据与数据一起没了。
- 一次改多个配置后同时重启——无法归因。
- 把生产凭据 `echo` 到终端或写进工单——用占位符替代。

---

## 🧯 十、dev / prod 排查差异

| 维度 | dev | prod |
| :--- | :--- | :--- |
| 取证 | 可随意重建、清卷 | 先备份命名卷，保留日志/配置快照 |
| 端口 | 直接映射多端口便于调试 | 先查防火墙/安全组，再查 Compose |
| 重启策略 | 可临时关闭便于定位 | 谨慎关闭；先摘流量再操作 |
| 日志 | 详细输出 | 按服务+时间窗过滤，敏感信息脱敏后外发 |
| 变更 | `up --build` 随手重建 | `--no-deps` 定点更新 + 回滚预案 |

---

## 🧰 十一、常见坑速查

- **「Compose 没生效」**：多半是 `-f` 文件顺序或插值来源不对，先 `config` 看最终模型。
- **「网络不通先怪防火墙」**：先 `exec` 进容器用服务名测 DNS 与连通性，再查外围。
- **「删了重建就好了」**：能好往往说明是状态/缓存问题，要记录根因，否则会复发。
- **healthcheck 用 `curl` 但镜像没装**：timing out / unhealthy 假象；确认镜像里有该命令，或改用内置探测方式。
- **相对路径漂移**：多文件合并时相对路径相对 base 文件解析，换目录执行会挂错配置。
- **裸双花括号模板表达式**：写在代码块外会被 VitePress 当模板插值，构建报错；一律放进代码块。

---

## ✅ 十二、故障处置记录模板（可填写）

| 项目 | 内容 |
| :--- | :--- |
| 发生时间 / 影响范围 | ____ |
| 现象与报错原文（脱敏） | ____ |
| `config` 渲染差异 | ____ |
| `ps` / `inspect` 退出码与 OOMKilled | ____ |
| `logs` 关键行（脱敏） | ____ |
| 根因判定层级（配置/镜像/容器/网络/存储） | ____ |
| 处置动作与变更单号 | ____ |
| 验证结果 | ____ |
| 回滚路径与是否演练 | ____ |
| 预防措施 / 是否补监控告警 | ____ |

---

## 📚 参考来源与整理说明

- Docker 官方文档：`docker compose config`（合并 / 插值 / 规范化渲染、`-q`、`--environment`、`--services/--volumes/--networks`、`--no-interpolate`）、`docker compose up`（重建判定、`--force-recreate`、`--no-deps`、`--wait`、`--remove-orphans`）、`docker compose down`（默认仅删容器与网络、`-v` 删除命名卷与匿名卷、`--remove-orphans`、`--rmi`、`-t`）、`docker compose logs/ps/events/stats/port/exec/top` 命令参考。文档链接：https://docs.docker.com/reference/cli/docker/compose/config/ 、https://docs.docker.com/reference/cli/docker/compose/up/ 、https://docs.docker.com/reference/cli/docker/compose/down/ 。
- 退出码含义、字段默认值、命令选项可用性**以随版本官方手册为准**；本文未固化未经核实的取值；以 v2（`docker compose` 插件）为主。
- 文中服务名 `db`/`api`、路径 `/tmp/rendered.yaml`、端口 8080 等均为示例占位符，不含任何真实主机、账号、口令或公网地址；日志原文外发前必须脱敏。
- 整理说明：按「定位范围 → 渲染配置 → 容器状态 → 日志网络」四步法组织六类高频故障，与同系列保持统一专题样式，不套 ①~⑦ 生命周期编号。
