# Docker Compose 多服务编排实战（Web + DB + 缓存 + 依赖顺序）
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 3 篇，承接[基础入门与核心概念](/docker-compose-basics)与[compose.yaml 语法与指令参考](/docker-compose-syntax)，用一个「Web + API + 数据库 + 缓存」的完整例子讲清多服务编排的落地细节：服务名互联、网络分层、数据持久化、依赖顺序与就绪等待。后续篇目：环境变量与多文件覆盖、生产部署与托管、故障排查、性能调优、巡检清单（尚未生成的篇目以纯文本引用）。

单个容器好办，真实应用几乎都是「一组协同的容器」。Compose 的价值在多服务场景才真正体现出来：一条命令拉起全栈，服务之间用名字互相找到，数据落盘不丢，并且按依赖顺序就绪。本文用一个可运行的最小生产级骨架把这些串起来。

---

## 🎯 一、场景与目标

假设要编排一个典型三层应用：

| 角色 | 服务名 | 镜像（示例） | 是否对外 |
| :--- | :--- | :--- | :--- |
| 反向代理 / 前端 | `web` | `nginx:alpine` | 是（宿主机 80/8080） |
| 应用 API | `api` | 自建镜像 `<repo>/<app>:<tag>` | 否（仅容器内 expose） |
| 关系数据库 | `db` | `postgres:16`（版本以实需为准） | 否 |
| 缓存 | `cache` | `redis:7-alpine`（版本以实需为准） | 否 |

目标有四条：

1. **一条命令起全栈**：`docker compose up -d --build`。
2. **服务名即主机名**：API 用 `db`、`cache` 直接连接，不写 IP。
3. **数据可持久**：数据库与缓存数据放命名卷，`down` 不丢数据。
4. **按依赖就绪**：API 等数据库真正「健康」后再启动，而不是「进程起来」就冲。

> ⚠️ 镜像 tag 用固定版本，别在生产用 `latest`；示例中的仓库名、库名、账号均为占位符，替换为自有值。

---

## 🗺️ 二、整体编排设计

分层网络是第一个设计决策：把「对外」与「对内」隔开，数据库和缓存不直接暴露到宿主机。

```text
                    ┌─────────────── front-tier（对外）───────────────┐
   宿主机 :8080 ───► │  web (nginx)                                    │
                    └──────────────────┬──────────────────────────────┘
                                       │ 反代到 api:3000
                    ┌──────────────────▼── back-tier（仅内部）────────┐
                    │  api ──► db:5432      api ──► cache:6379         │
                    │  (依赖 db 健康)       (依赖 cache 已启动)         │
                    └──────────────────────────────────────────────────┘
                              │                     │
                        db-data 卷            cache-data 卷
```

要点：

- `web` 同时接入 `front-tier`（对外）；`api`、`db`、`cache` 只接 `back-tier`。
- 端口映射只给 `web` 配 `ports`；内部服务用 `expose` 声明端口供同网服务访问。
- 数据一律走**命名卷**，不用容器可写层。

---

## 🧩 三、完整 compose.yaml 示例

下面是一份可直接改造的骨架（v2 语法，无 `version:` 字段）：

```yaml
name: webstack

services:
  web:
    image: nginx:alpine
    ports:
      - "8080:80"
    volumes:
      - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
    depends_on:
      - api
    networks:
      - front-tier
      - back-tier
    restart: unless-stopped

  api:
    build:
      context: ./app
      target: runtime
    image: "<repo>/<app>:<tag>"
    expose:
      - "3000"
    environment:
      APP_ENV: prod
      DATABASE_URL: "${DATABASE_URL:?请在 .env 或环境中提供 DATABASE_URL}"
      REDIS_URL: "${REDIS_URL:-redis://cache:6379/0}"
    depends_on:
      db:
        condition: service_healthy
      cache:
        condition: service_started
    networks:
      - back-tier
    restart: unless-stopped

  db:
    image: postgres:16
    environment:
      POSTGRES_USER: "${DB_USER:?缺少 DB_USER}"
      POSTGRES_PASSWORD: "${DB_PASSWORD:?缺少 DB_PASSWORD}"
      POSTGRES_DB: "${DB_NAME:-appdb}"
    volumes:
      - db-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 30s
    networks:
      - back-tier
    restart: unless-stopped

  cache:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - cache-data:/data
    networks:
      - back-tier
    restart: unless-stopped

networks:
  front-tier: {}
  back-tier: {}

volumes:
  db-data: {}
  cache-data: {}
```

> ⚠️ `$${POSTGRES_USER}` 中的双 `$$` 是转义，表示把字面量 `${POSTGRES_USER}` 交给容器内 shell 解释（而非被 Compose 在宿主机插值）。单 `$$` 写错会导致容器内取不到变量，健康检查永远失败。

---

## 🔗 四、服务名互联与网络隔离

### 1. 服务名即 DNS

同一自定义网络内，Compose 用**服务名**（以及容器名、网络别名）作为可解析主机名。因此：

- API 连库写 `db:5432`，连缓存写 `cache:6379`。
- 不要写容器 IP——重建后 IP 会变；也不要写 `localhost`——那是容器自己。

### 2. 端口：`ports` 与 `expose` 的分工

| 指令 | 作用范围 | 是否 mapped 到宿主机 | 适用场景 |
| :--- | :--- | :--- | :--- |
| `ports` | 宿主机 ↔ 容器 | 是 | 需要外部访问的入口（如 `web`） |
| `expose` | 仅同一 Compose 网络内 | 否 | 内部服务端口声明（如 `api`、`db`） |

数据库「不暴露到宿主机」是重要安全基线：去掉 `db` 的 `ports`，只在 `back-tier` 内可达，能显著缩小攻击面。

### 3. 健康检查判就绪

Compose 在「容器 running」时就认为它启动了，**不等于能服务**。`healthcheck` 提供真正的就绪信号：

| 字段 | 含义 | 示例 |
| :--- | :--- | :--- |
| `test` | 探测命令，`CMD` 或 `CMD-SHELL` | `["CMD-SHELL", "pg_isready ..."]` |
| `interval` | 两次探测间隔 | `10s` |
| `timeout` | 单次探测超时 | `5s` |
| `retries` | 连续失败几次判 unhealthy | `5` |
| `start_period` | 启动宽限期，期间失败不计入重试 | `30s` |

命令返回 0 为 healthy，非 0 为 unhealthy。字段名与默认值以随版本官方手册为准。

---

## ⏱️ 五、依赖顺序与就绪等待

这是多服务编排最容易翻车的一节。

### 1. `depends_on` 的三种条件

| 写法 | 等待目标 | 适用 |
| :--- | :--- | :--- |
| `depends_on: [db]`（即 `service_started`） | 容器已启动 | 对就绪无要求的快启动服务（如缓存） |
| `condition: service_healthy` | 依赖的 healthcheck 通过 | 数据库、消息中间件等有初始化过程的组件 |
| `condition: service_completed_successfully` | 依赖容器成功退出 | 一次性初始化 / 迁移任务 |

官方明确：**`depends_on` 只控制创建与销毁顺序，默认不等待「就绪」**。要让「起来」升级为「可用」，必须配合 `service_healthy`。

### 2. 推荐组合

- `db` 配 `healthcheck`；`api` 用 `condition: service_healthy` 等它。
- `cache` 启动极快，用 `service_started` 即可。
- 若希望依赖被显式重启时本服务跟着重启，可加 `restart: true`（在 `depends_on` 项内），避免重建连接后僵死。

### 3. 应用侧仍要重试

编排层的等待解决「首启顺序」，解决不了「运行中数据库短暂抖动」。应用连接数据库建议带**连接重试 + 退避**，不要假设上游永远在线。

```bash
# 观察健康状态：healthy / starting / unhealthy
docker compose ps

# 查看某容器健康检查详情（容器名格式：<项目名>-<服务名>-1）
docker inspect webstack-db-1 --format '{{json .State.Health}}'

# 或只看健康状态字符串
docker inspect -f '{{.State.Health.Status}}' webstack-db-1
```

> ⚠️ `docker inspect` 的 `--format` 用 Go 模板，命令里的双花括号属 shell 参数、写在代码块内不会被页面解析。容器名默认是 `<项目名>-<服务名>-序号`，可用 `docker compose ps` 查看确切名称。

### 4. 一次性初始化任务

 schema 迁移、数据种子适合用 `service_completed_successfully`：

```yaml
  migrate:
    image: "<repo>/<app>:<tag>"
    command: ["./manage.py", "migrate"]
    depends_on:
      db:
        condition: service_healthy
    networks: [back-tier]
    restart: "no"

  api:
    depends_on:
      migrate:
        condition: service_completed_successfully
```

这样 API 会等迁移成功退出后再启动。用 `docker compose run --rm migrate` 可单独手动跑。

---

## 💾 六、数据持久化

| 做法 | 是否推荐 | 说明 |
| :--- | :--- | :--- |
| 命名卷 `db-data:/var/lib/...` | ✅ 推荐 |生命周期独立于容器，`down` 默认保留 |
| 绑定挂载 `./data:/var/lib/...` | 视情况 |便于宿主机直接看文件，注意权限与 SELinux |
| 容器可写层 | ❌ |容器删除即丢数据，绝不能用于数据库 |

```bash
# down 默认不删命名卷；加 -v 才会删除卷（高风险）
docker compose down
docker compose down -v      # ⚠️ 会删除命名卷，数据不可恢复，先确认备份

# 卷清单与占用
docker compose ps --format table
docker volume ls --filter label=com.docker.compose.project=webstack
```

> ⚠️ `down -v` 是数据事故高发操作。生产环境建议把它写进变更审批清单，执行前先备份。

---

## 🚀 七、启动、验证与日常操作

```bash
# 1. 校验并预览最终配置（插值 + 合并后的结果）
docker compose config

# 2. 拉起（首次构建镜像加 --build）
docker compose up -d --build

# 3. 看状态与日志
docker compose ps
docker compose logs -f --tail=100 api

# 4. 进入容器排查
docker compose exec db psql -U "${DB_USER}" -d "${DB_NAME}"

# 5. 只重启单个服务
docker compose restart api

# 6. 变更 compose.yaml 后按新配置重建
docker compose up -d --force-recreate
```

启动后的验收清单：

- [ ] `docker compose ps` 中 `db` 为 `healthy`，`web/api/cache` 为 `running`。
- [ ] 宿主机 `curl http://127.0.0.1:8080/` 返回预期页面。
- [ ] API 日志无连接数据库/缓存失败。
- [ ] 停掉 `db` 再起，数据仍在，API 能重连（重试生效）。

---

## 🛠️ 八、dev / prod 差异建议

| 维度 | dev（开发） | prod（生产） |
| :--- | :--- | :--- |
| 镜像 | `build:` 挂载源码、热更新 | 固定 tag 的构建产物，尽量不用 `latest` |
| 端口 | 数据库/缓存可临时映射到本机调试 | 仅入口服务 `ports`，内部用 `expose` |
| 环境 | 明文开发值可用 `.env` | 口令走 env/secrets，文件不入库、权限最小化 |
| 重启 | `restart: "no"` 便于看崩溃现场 | `unless-stopped` + 健康检查 + 日志轮转 |
| 资源 | 通常不限 | 加 `mem_limit`/`cpus` 或用平台层配额（以版本手册为准） |
| 变更 | 频繁 `up --build` | 版本化 compose 文件 + 灰度 + 备份后再变更 |

dev 可用 `compose.override.yaml` 放开调试端口、挂载源码；prod 用独立的 `-f compose.prod.yaml` 覆盖（详见后续「环境变量与多文件覆盖」篇）。

---

## 🪤 九、常见坑速查

1. **把 `depends_on` 当就绪等待** → 数据库必须 `condition: service_healthy` + `healthcheck`。
2. **健康检查里漏写 `$$` 转义** → 容器内拿不到变量，永远 unhealthy。
3. **内部服务也配了 `ports`** → 数据库直接暴露到宿主机，安全风险；内部改用 `expose`。
4. **用容器 IP 互联** → 重建即变；一律用服务名。
5. **数据写在可写层** → `down` 或重建后丢数据；改用命名卷。
6. **误执行 `down -v`** → 命名卷被删且不可恢复；执行前备份、走审批。
7. **`up` 后配置没生效** → Compose 复用未变更容器；用 `up -d --force-recreate` 或 `--build`。
8. **迁移任务随 API 每次启动** → 一次性任务单独成服务，用 `service_completed_successfully`。

---

## 🧰 十、可填写模板（复制即用）

```yaml
name: <project-name>

services:
  <web-service>:
    image: <repo>/<web-image>:<tag>
    ports:
      - "<host-port>:<container-port>"
    depends_on:
      - <api-service>
    networks: [<front-network>, <back-network>]
    restart: unless-stopped

  <api-service>:
    image: <repo>/<app-image>:<tag>
    expose: ["<app-port>"]
    environment:
      DATABASE_URL: "${DATABASE_URL:?必填}"
    depends_on:
      <db-service>:
        condition: service_healthy
      <cache-service>:
        condition: service_started
    networks: [<back-network>]
    restart: unless-stopped

  <db-service>:
    image: <db-image>:<tag>
    environment:
      POSTGRES_PASSWORD: "${DB_PASSWORD:?必填}"
    volumes:
      - <db-volume>:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "<官方就绪探测命令>"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 30s
    networks: [<back-network>]
    restart: unless-stopped

  <cache-service>:
    image: <cache-image>:<tag>
    networks: [<back-network>]
    restart: unless-stopped

networks:
  <front-network>: {}
  <back-network>: {}

volumes:
  <db-volume>: {}
```

---

## 📚 参考来源

- Docker Docs — Control startup and shutdown order in Compose（depends_on 三种 condition / restart:true）：`https://docs.docker.com/compose/how-tos/startup-order/`
- Docker Docs — Compose file reference / Services（`depends_on`、`healthcheck`、`restart`、`expose`、`profiles`）：`https://docs.docker.com/reference/compose-file/services/`
- Docker Docs — Workload specification（`depends_on` 条件与健康检查语义）：`https://docs.docker.com/reference/compose-file/workload-spec/`
- Docker Docs — Variable interpolation（`$$` 转义与插值来源）：`https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/`

> 字段名、默认值、就绪探测命令与版本行为一律**以随版本官方手册为准**（`docs.docker.com` 与 `docker compose --help`），本文不固化未经核实的取值。

---

## 📝 整理说明

- 本文聚焦**多服务编排实战**，与第 1 篇（概念）、第 2 篇（语法）分工：概念讲「是什么」、语法讲「怎么写」、本篇讲「怎么组合成一个能跑的系统」。
- 示例中的仓库名、镜像 tag、库名、口令均为占位符或环境变量引用，未写入任何真实公网 IP、真实主机名、明文凭据或个人邮箱。
- 尚未生成的后续篇目以纯文本引用，避免构建期 dead link；生成后再恢复为可点击链接。
