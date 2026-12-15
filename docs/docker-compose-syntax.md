# Docker Compose compose.yaml 语法与指令参考
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 2 篇，承接[基础入门与核心概念](/docker-compose-basics)，系统梳理 `compose.yaml` 的顶层结构、常用指令、变量插值与多文件覆盖规则。后续篇目：多服务编排实战、环境变量与多文件覆盖、生产部署与托管、故障排查、性能调优、巡检清单（尚未生成的篇目以纯文本引用）。

Compose 文件遵循 **Compose Specification**（Docker Compose 实现为 v2 / 1.27.0+）。旧版 2.x / 3.x 格式已合并进该规范，顶层 `version:` 字段**已废弃**，写不写都不影响解析。

---

## 🗂️ 一、顶层结构一览

一个 Compose 文件的骨架由若干顶层元素构成：

```yaml
name: myproject          # 项目名（可选，见基础篇）
services:                # 必需：服务定义
  web: { }
networks:                # 网络声明
  front-tier: {}
volumes:                 # 命名卷声明
  db-data: {}
configs:                 # 通用配置文件
  app-config:
    file: ./app.conf
secrets:                 # 敏感配置
  db-password:
    file: ./secrets/db_password.txt
include:                 # 引入其他 Compose 文件（模块化）
  - ./common.yaml
```

| 顶层元素 | 作用 | 是否必需 |
| :--- | :--- | :--- |
| `services` | 定义应用各服务 | ✅ 必需 |
| `networks` | 声明服务互通的网络 | 否（有默认网络） |
| `volumes` | 声明命名卷 | 否 |
| `configs` | 注入通用配置文件 | 否 |
| `secrets` | 注入敏感配置 | 否 |
| `name` | 指定项目名 | 否 |
| `include` | 复用/模块化其他文件 | 否 |

> ⚠️ 字段的**可用范围与默认值随 Compose 版本演进**，本文列出的形态为通用写法，具体以随版本官方手册（`docs.docker.com/reference/compose-file/`）为准。

---

## 🧩 二、services 常用指令

服务定义是文件主体，按用途可分为「镜像/构建」「网络」「存储」「运行环境」「依赖与健康」「资源与重启」几类：

| 指令 | 作用 | 典型写法 |
| :--- | :--- | :--- |
| `image` | 指定镜像 | `image: nginx:alpine` |
| `build` | 从 Dockerfile 构建 | `build: { context: ., target: builder }` |
| `container_name` | 自定义容器名（不支持扩缩容） | `container_name: my-web` |
| `ports` | 端口映射 | `ports: ["8080:80"]` |
| `expose` | 仅对同网络服务暴露端口 | `expose: ["3000"]` |
| `environment` | 设置环境变量 | `environment: [ "APP_ENV=prod" ]` |
| `env_file` | 从文件读取环境变量 | `env_file: ./.env` |
| `volumes` | 挂载卷/绑定目录 | `volumes: ["db-data:/data"]` |
| `networks` | 接入网络 | `networks: [front-tier]` |
| `depends_on` | 启动依赖与条件 | 见第五节 |
| `healthcheck` | 健康检查 | 见第五节 |
| `restart` | 重启策略 | `restart: unless-stopped` |
| `deploy` | 部署与资源约束 | 见第六节 |
| `command` | 覆盖容器启动命令 | `command: ["nginx", "-g", "daemon off;"]` |
| `entrypoint` | 覆盖入口点 | `entrypoint: /entry.sh` |
| `user` | 运行用户 | `user: "1000:1000"` |
| `labels` | 容器标签 | `labels: [ "owner=devops" ]` |
| `profiles` | 服务所属 profile | `profiles: [debug]` |

> ⚠️ `container_name` 一旦指定，该服务**无法扩缩容**（Compose 报错），生产环境应谨慎使用，让 Compose 自动生成名字更稳妥。

---

## 🔌 三、ports 与 volumes：长语法与短语法

### 1. 端口映射

短语法 `"宿主:容器"` 最常用；需要指定协议或仅绑定回环地址时用长语法：

```yaml
services:
  web:
    ports:
      - "8080:80"                       # 短语法：宿主 8080 → 容器 80
      - "127.0.0.1:9000:9000"           # 仅绑定本机回环，外部不可达（更安全）
      - target: 53                      # 长语法
        published: "53"
        protocol: udp
        mode: host                       # host 模式（Swarm 场景）
```

> ⚠️ YAML 里 `8080:80` 若不加引号，可能被解析为「分秒」数值（如 8 分 80 秒）导致意外结果，因此**端口映射务必加引号**。

### 2. 卷挂载

```yaml
services:
  db:
    volumes:
      - db-data:/var/lib/mysql          # 短语法：命名卷
      - ./conf/my.cnf:/etc/my.cnf:ro    # 绑定宿主机文件，ro 只读
      - type: bind                       # 长语法
        source: ./data
        target: /data
        read_only: true
volumes:
  db-data: {}
```

- 命名卷（`db-data`）由 Docker 管理，适合数据库数据；
- 绑定挂载（`./xxx`）直接映射宿主机路径，适合配置文件与源码；
- 生产环境容器内的敏感文件建议加 `:ro`，降低误写风险。

---

## 🔗 四、环境变量与 env_file

```yaml
services:
  app:
    environment:
      APP_ENV: prod                      # 映射写法
      - TZ=Asia/Shanghai                 # 列表写法
      - EMPTY_VAR                        # 取宿主机同名变量值
    env_file:
      - ./common.env
      - path: ./secrets.env
        required: false                  # 文件不存在时不报错
```

优先级要点（详细规则见「环境变量与多文件覆盖」篇）：

- 同一变量在 `environment` 中显式定义 > `env_file` 提供的值；
- 多个 `env_file` 同时存在时，**后面的文件覆盖前面的同名变量**；
- 敏感值（口令/Token）不要写进 YAML，应通过变量注入或 secrets 提供。

---

## ⏳ 五、depends_on 与 healthcheck

### 1. 依赖条件

`depends_on` **默认只控制启动顺序**，不等待服务「就绪」。要等待就绪，必须用长语法的 `condition`：

```yaml
services:
  web:
    depends_on:
      db:
        condition: service_healthy        # 等 db 健康检查通过
      cache:
        condition: service_started        # 只等容器启动（默认行为）
      migrate:
        condition: service_completed_successfully  # 等一次性任务成功退出
```

| condition 取值 | 含义 |
| :--- | :--- |
| `service_started` | 容器已启动（默认，不等于就绪） |
| `service_healthy` | 依赖服务的 healthcheck 通过 |
| `service_completed_successfully` | 依赖服务运行完成且退出码为 0 |

> ⚠️ 这是最常见的心理陷阱：`depends_on` + 短语法并不能保证数据库「可连接」。应用启动时报 `connection refused`，多因只写了顺序而未写健康检查条件。

### 2. healthcheck 指令

```yaml
services:
  db:
    image: postgres:16
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U <db-user> -d <db-name>"]
      interval: 10s                      # 检查间隔
      timeout: 5s                        # 单次超时
      retries: 5                         # 连续失败次数判定为 unhealthy
      start_period: 30s                  # 启动宽限期，期间失败不计入重试
```

| 字段 | 作用 |
| :--- | :--- |
| `test` | 检查命令，`CMD`（exec 数组）或 `CMD-SHELL`（走 shell），`NONE` 禁用 |
| `interval` | 两次检查间隔 |
| `timeout` | 单次检查超时 |
| `retries` | 连续失败达到该次数判为 unhealthy |
| `start_period` | 初始化宽限期，期间失败不累积 |
| `disable` | 关闭健康检查 |

> 各字段**默认值与单位格式以随版本官方手册为准**；示例地址 `<db-user>` / `<db-name>` 为占位符，请注入真实值且勿写入仓库。

---

## 📦 六、deploy 与资源约束

`deploy` 提供部署与资源相关配置。注意：部分字段由 orchestrator（如 Swarm）解释，纯 `docker compose up` 场景下**并非全部生效**，需区分对待：

```yaml
services:
  app:
    image: example/app:1.0
    deploy:
      replicas: 2
      resources:
        limits:                          # 硬上限
          cpus: "1.0"
          memory: 512M
        reservations:                    # 保留量
          cpus: "0.25"
          memory: 128M
      restart_policy:
        condition: on-failure
        max_attempts: 3
```

> ⚠️ Compose 在非 Swarm 模式下对 `deploy.replicas` 的支持有限，扩缩容优先用 `docker compose up --scale`（或 `--replicas`）。资源限制是否生效，请以 `docker inspect` 看到的 HostConfig 为准，不要仅凭配置文本判断。

---

## 🔀 七、变量插值语法

Compose 支持类 Bash 的 `${VARIABLE}` 插值，也支持 `$VARIABLE`：

```yaml
services:
  web:
    image: "example/web:${TAG:-latest}"   # 未设置或为空 → latest
    environment:
      - BASE_URL=${BASE_URL:?必须设置 BASE_URL}   # 未设置或为空 → 报错退出
```

| 表达式 | 含义 |
| :--- | :--- |
| `${VAR}` | 直接取 VAR 的值 |
| `${VAR:-default}` | VAR 未设置或为空 → 用 default |
| `${VAR-default}` | VAR 未设置 → 用 default（空值不触发） |
| `${VAR:?error}` | VAR 未设置或为空 → 报错并打印 error |
| `${VAR?error}` | VAR 未设置 → 报错（空值不触发） |
| `${VAR:+replacement}` | VAR 非空 → 用 replacement |
| `$$` | 转义为字面量 `$`，阻止 Compose 插值 |

要点：

- 插值作用于**值**，不作用于键；键名（如 `labels` 的键）需改用 `KEY=VALUE` 写法才会插值；
- 未解析且无默认值的变量会被替换为空串并给出警告；
- 不支持 `${VAR/foo/bar}` 等高级 shell 展开；
- 插值在**每个文件合并前**逐文件处理（见下节顺序）。

---

## 📚 八、多文件与覆盖规则

### 1. 默认覆盖文件

Compose 默认读取 `compose.yaml` 与可选的 `compose.override.yaml`，二者自动合并。基础文件放稳定配置，override 放本地/开发差异。

### 2. 显式多文件

```bash
docker compose -f compose.yaml -f compose.prod.yaml up -d
```

后指定的文件**覆盖/追加**到前面的文件：

| 配置类型 | 合并行为 |
| :--- | :--- |
| 单值（`image`/`command` 等） | 后面的值替换前面的 |
| 多值端口类（`ports`/`expose`/`dns` 等） | 两方**拼接** |
| `environment`/`labels` | 按键合并，同名以后者为准 |
| `volumes`/`devices` | 按容器内挂载路径合并，同路径以后者为准 |

> ⚠️ **路径基准**：所有相对路径都相对**第一个** Compose 文件（base file）解析，而非各自文件所在目录。跨目录 monorepo 若需各文件按自身目录解析，用 `include` 而非 `-f` 合并。可用 `docker compose config` 查看合并后的最终配置来排查路径问题。

> ⚠️ 执行顺序：变量插值**先于**合并，且逐文件独立进行——即每个文件先各自完成插值，再按 `-f` 顺序合并。

---

## 🧪 九、验证与调试命令

```bash
# 渲染合并后的最终配置（不启动容器），用于核对插值与合并结果
docker compose config

# 只检查语法是否正确
docker compose config --quiet

# 试运行，打印将要执行的操作但不改变状态
docker compose --dry-run up --build -d

# 查看某个服务的最终环境变量
docker compose config --environment
```

---

## 🪤 十、常见坑速查

1. **端口没加引号**致 YAML 解析异常 → 映射一律加引号。
2. **`container_name` 与扩缩容冲突** → 生产让 Compose 自动命名。
3. **`depends_on` 当就绪等待** → 加 healthcheck + `service_healthy` 条件。
4. **`deploy.resources` 配了却没生效** → 非 Swarm 场景用 `docker inspect` 核实，必要时改用顶层资源参数。
5. **相对路径在 override 文件里写错** → 记住全部相对 base file 解析，`config` 命令自查。
6. **`build` 与 `image` 同时写** → Compose 会以 `image` 命名构建产物，注意 tag 管理，避免误用 `latest`。
7. **变量插值落空** → 关键变量用 `:?` 强制校验，避免空值静默通过。

---

## 📚 参考来源

- Docker Docs — Compose file reference：`https://docs.docker.com/reference/compose-file/`
- Docker Docs — Services top-level element：`https://docs.docker.com/reference/compose-file/services/`
- Docker Docs — Interpolation（变量插值规则）：`https://docs.docker.com/reference/compose-file/interpolation/`
- Docker Docs — Merge Compose files（合并规则与覆盖文件）：`https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/`
- Docker Docs — Use multiple Compose files：`https://docs.docker.com/compose/how-tos/multiple-compose-files/`

> Compose Spec 字段名、默认值与命令参数一律**以随版本官方手册为准**，本文不固化未经核实的取值。

---

## 📝 整理说明

- 本文聚焦**语法参考**，与第 1 篇（概念）分工：概念篇讲「是什么」，本篇讲「怎么写」。
- 示例中的用户名、库名、镜像均为占位符或公共示例，未写入任何真实凭据、公网 IP、主机名或个人邮箱。
- 尚未生成的后续篇目以纯文本引用，避免构建期 dead link。
