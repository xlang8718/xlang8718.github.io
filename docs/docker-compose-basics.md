# Docker Compose 基础入门与核心概念
---

> 📌 **系列说明**：本文是 Docker 分类下「Docker Compose 专题系列」的第 1 篇。本系列沿用 Docker 现有扁平专题式组织（与 [Docker 运维命令](/docker-ops)、[Docker 故障处理手册](/docker-troubleshooting) 一致），按专题逐篇展开、不套 ①~⑦ 生命周期。后续篇目：compose.yaml 语法与指令参考、多服务编排实战、环境变量与多文件覆盖、生产部署与托管、故障排查、性能调优、巡检清单。

Docker Compose 是用一个 YAML 文件定义并运行**多容器应用**的工具。它把「一个应用由哪些服务组成、各自用什么镜像、如何联网、如何挂载数据」集中声明，再用一条命令完成创建与启动，是单机编排与本地开发环境的事实标准。

---

## 🧭 一、Compose 解决什么问题

一个典型 Web 应用往往不止一个容器：Web 前端、API、数据库、缓存、消息队列。手工用 `docker run` 逐个启动，会遇到几个痛点：

| 痛点 | 手工 `docker run` | Compose 做法 |
| :--- | :--- | :--- |
| 启动步骤多 | 每条命令敲参数，顺序靠人记 | 一个文件声明，`docker compose up` 一条命令 |
| 网络互通 | 需手工建网、加网、记容器名 | 同一 project 默认同一网络，服务名即主机名 |
| 环境不一致 | 开发/测试/生产各敲一套 | 一份基础配置 + 环境变量/覆盖文件区分环境 |
| 难以复用 | 命令散落在文档/脚本 | YAML 可入库、可评审、可版本化 |

官方归纳的四大收益：**简化控制**（单文件管理多容器）、**高效协作**（YAML 可共享）、**快速迭代**（配置未变时复用已有容器）、**跨环境可移植**（用变量适配不同环境与用户）。

---

## 🧱 二、核心概念（应用模型）

理解这四个概念，就理解了 Compose 的大部分设计：

- **服务（service）**：应用的一个计算组件，由同一镜像与同一组配置创建的一个或多个容器。它是抽象定义，不是单个容器。
- **网络（network）**：服务之间的 IP 路由抽象。同一 project 的服务默认接入同一个 `default` 网络，可用**服务名**互相解析。
- **卷（volume）**：持久化数据的高层文件系统挂载。容器重建后数据不丢。
- **项目（project）**：一份 Compose 应用的一次具体部署。项目名用于给资源加前缀并打上 `com.docker.compose.project` 标签，实现多套应用/多套实例隔离。

此外还有两个「配置类」概念，初学可先了解：

- **configs**：运行时注入的通用配置文件，容器内表现为挂载的文件。
- **secrets**：敏感配置（证书、口令），以文件形式挂载，平台层有专门的保密处理。

> ⚠️ **易混点**： Compose 文件里顶层写 `volumes:`/`networks:` 是**声明**（可只写 `{}` 表示采用默认），服务里再引用；名称会被自动加上 `<项目名>_` 前缀。别把它和 `docker run -v` 的临时绑定混为一谈。

---

## 🅰️ v1 与 v2：先分清再动手

| 项目 | v1（已退役） | v2（当前主线，本文采用） |
| :--- | :--- | :--- |
| 命令 | `docker-compose`（连字符） | `docker compose`（空格） |
| 实现 | Python 编写、独立工具 | Go 编写、作为 Docker CLI 插件 |
| 状态 | 不再维护，官方列入 retired 清单 | 随 Docker Desktop / Compose 插件分发 |
| Compose Spec | 部分支持 | 1.27.0+ 实现完整 Compose Specification |

> ⚠️ 网上大量旧教程仍用 `docker-compose`。**新项目一律用 `docker compose`**；`version:` 顶层字段在 Compose Specification 中已废弃，写不写都不影响（详见[语法篇](/docker-compose-syntax)）。本文所有命令均为 v2 写法。

---

## 🚀 三、快速上手：三分钟跑通第一个应用

### 1. 安装与验证

Docker Desktop 默认自带 Compose 插件；Linux 上若只有 Engine，安装 Compose 插件后验证：

```bash
# 查看 Compose 版本（v2 插件）
docker compose version

# 老写法（v1，若仍存在）用于对比，不推荐新用
docker-compose version
```

### 2. 写一个最小 compose.yaml

以下示例用 Web + Redis 两个服务，Redis 数据用命名卷持久化：

```yaml
name: webdemo

services:
  web:
    image: nginx:alpine
    ports:
      - "8080:80"
    depends_on:
      - cache

  cache:
    image: redis:alpine
    volumes:
      - redis-data:/data

volumes:
  redis-data: {}
```

关键点：

- `name:` 指定项目名，资源统一加 `webdemo_` 前缀；
- `ports` 把容器 80 映射到宿主 8080（宿主端口在前）；
- `depends_on` 只保证**启动顺序**，不等待「就绪」（详见语法篇 healthcheck 条件）；
- `redis-data` 是命名卷，声明在顶层、挂载在 `cache` 服务。

### 3. 生命周期命令

```bash
# 前台启动（日志直接输出到终端，Ctrl+C 停止）
docker compose up

# 后台启动（生产/日常最常用的方式）
docker compose up -d

# 只启动/重建指定服务
docker compose up -d web

# 查看服务与容器状态
docker compose ps

# 查看聚合日志（-f 跟随，--tail 限定行数）
docker compose logs -f --tail 100

# 进入运行中的服务容器
docker compose exec cache sh

# 停止并移除容器、默认网络（不删命名卷）
docker compose down

# 停止并连命名卷一起删除（危险，数据不可恢复）
docker compose down -v
```

> ⚠️ `docker compose down -v` 会删除项目关联的命名卷，数据库数据随之清空。执行前务必确认已备份，生产环境应把它列入高危操作清单。

---

## 📂 四、Compose 文件放在哪里

Compose 默认在项目目录及父目录向上查找，文件名优先级如下：

| 优先级 | 文件名 | 说明 |
| :--- | :--- | :--- |
| 1 | `compose.yaml` | 官方推荐（canonical） |
| 2 | `compose.yml` | 推荐写法的等价扩展名 |
| 3 | `docker-compose.yaml` | 向后兼容旧版 |
| 4 | `docker-compose.yml` | 向后兼容旧版 |

同时存在时优先取 `compose.yaml`。可用 `-f` 显式指定，或用 `COMPOSE_FILE` 环境变量；多文件合并规则见[语法篇](/docker-compose-syntax)。

---

## 🏷️ 五、项目名与资源隔离

项目名决定资源前缀与标签，多套实例共存时尤其重要。Compose 按以下**优先级**确定项目名（高到低）：

1. `-p` / `--project-name` 命令行参数；
2. `COMPOSE_PROJECT_NAME` 环境变量；
3. 配置文件顶层 `name:`（多个 `-f` 时取最后一个）；
4. 配置文件所在目录名（多文件时取第一个文件所在目录）；
5. 未指定文件时取当前目录名。

项目名只允许**小写字母、数字、连字符、下划线**，且以小写字母或数字开头；目录名不符合时须用前述方式显式指定。用不同项目名即可让同一份 compose.yaml 在同机部署多套互不干扰的实例。

```bash
# 同一份文件、不同项目名 → 两套隔离的资源
docker compose -p webdemo_dev up -d
docker compose -p webdemo_test up -d
docker compose -p webdemo_dev ps
```

---

## 🧪 六、dev 与 prod 的使用差异

| 维度 | dev（开发/本地） | prod（生产单机） |
| :--- | :--- | :--- |
| 启动方式 | 前台 `up`，看日志改代码 | 后台 `up -d` + systemd 托管（见生产篇） |
| 镜像 | `build: .` 本地构建、挂载源码 | 固定版本镜像，禁用 `latest` |
| 端口 | 映射宿主端口方便调试 | 仅暴露必要端口，前置反向代理 |
| 数据 | 可随时 `down -v` 重置 | 命名卷 + 备份，严禁随意删卷 |
| 变量 | `.env` 明文占位即可 | 密钥注入，凭据不入库（见环境变量篇） |

> ⚠️ Compose 定位是**单机编排**。跨主机、滚动升级、自愈调度请选 Kubernetes / OpenShift（见「云计算」分类）；不要用 Compose 硬撑多机生产集群。

---

## 🪤 七、常见坑速查

1. **以为 depends_on 等于「就绪等待」**：它只控制启动/停止顺序，服务「起来了」不代表「能服务」。需要等待就绪请用 healthcheck + 条件（语法篇详解）。
2. **`docker compose down` 后数据没了**：默认不删命名卷；若数据丢失，检查是否用了 `down -v` 或把数据写在容器可写层。
3. **改了 compose.yaml 但不生效**：Compose 会缓存配置，配置未变时复用旧容器。需要重建用 `up -d --force-recreate` 或 `--build`。
4. **凭据写进 YAML 提交到仓库**：口令、Token 一律走变量注入与 secrets，不落明文（涉敏红线）。
5. **服务名解析失败**：跨服务访问用**服务名**而非容器名/IP；确认服务在同一自定义网络。

---

## 🧰 八、可填写模板（复制即用）

```yaml
# compose.yaml —— <项目名> 基础骨架
name: <project-name>            # 如 webdemo，仅小写字母/数字/连字符/下划线

services:
  <service-name>:               # 如 web
    image: <image>:<tag>        # 生产禁止 latest，固定版本
    ports:
      - "<host-port>:<container-port>"
    environment:
      - APP_ENV=<dev|prod>      # 敏感值用变量注入，勿写明文
    volumes:
      - <volume-name>:/data
    restart: unless-stopped

volumes:
  <volume-name>: {}
```

---

## 📚 参考来源

- Docker Docs — Why use Compose?（key benefits / use cases）：`https://docs.docker.com/compose/intro/features-uses/`
- Docker Docs — How Compose works（应用模型 / 项目名 / 文件查找顺序）：`https://docs.docker.com/compose/intro/compose-application-model/`
- Docker Docs — docker compose CLI（子命令与全局选项）：`https://docs.docker.com/reference/cli/docker/compose/`
- Docker Docs — Deprecated and retired products（Compose v1 退役说明）：`https://docs.docker.com/retired/`

> 具体字段名、默认值与命令参数以**随版本官方手册为准**（`docs.docker.com` Compose 章节与 `docker compose --help`），本文不固化未经核实的取值。

---

## 📝 整理说明

- 本文面向 DevOps 知识库，聚焦 Compose 的**是什么 / 为什么 / 怎么起步**，为后续语法与实战篇打基础。
- 所有示例地址与端口均为文档示例值；账号、口令、Token 一律占位符，未写入任何真实公网 IP、真实主机名或个人凭据。
- 系列后续篇在生成前，其交叉引用一律写为纯文本，避免构建期 dead link；生成后再恢复为可点击链接。
