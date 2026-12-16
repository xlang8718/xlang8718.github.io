# Docker Compose 环境变量、.env 与多文件覆盖
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 4 篇，承接[语法篇](/docker-compose-syntax)与[多服务编排实战](/docker-compose-multi-service)，专门讲清「同一份编排如何适配开发/测试/生产」「变量从哪里来、谁覆盖谁」「如何用 profiles 按需启停服务」。后续篇目：生产部署与托管、故障排查、性能调优、巡检清单（尚未生成，以纯文本引用）。

一份 Compose 文件要跑在多个环境，靠的不是复制多份 YAML，而是**变量插值 + 覆盖文件 + profiles**三件套。它们各自解决不同问题，但优先级规则容易混淆——这正是本文要理清的重点。

---

## 🎯 一、三件套各管什么

| 机制 | 解决的问题 | 典型手段 |
| :--- | :--- | :--- |
| 变量插值 | 同一个值随环境变化（镜像 tag、端口、口令） | `${VAR}`、`.env`、`--env-file` |
| 多文件覆盖 | 不同环境有结构差异（调试端口、挂载源码） | `compose.override.yaml`、`-f compose.prod.yaml` |
| profiles | 同一文件里按场景启停部分服务 | `profiles: [debug]` + `--profile debug` |

三者可以叠加使用，优先级从「变量来源」到「文件合并」再到「服务筛选」依次作用。

---

## 🔤 二、变量插值语法速查

插值作用在**未加引号或双引号**的值上，支持花括号 `${VAR}` 与裸写 `$VAR`。花括号内支持四种形式：

| 写法 | 含义 | 未设置时 |
| :--- | :--- | :--- |
| `${VAR}` | 直接替换为 VAR 的值 | 替换为空字符串 |
| `${VAR:-default}` | VAR 非空则用其值 | 用 `default` |
| `${VAR-default}` | VAR 已设置则用其值 | 用 `default` |
| `${VAR:?error}` | VAR 必须非空 | 报错退出，提示 `error` |
| `${VAR?error}` | VAR 必须已设置 | 报错退出 |
| `${VAR:+replacement}` | VAR 非空则替换为 `replacement` | 空 |
| `$$` | 转义为字面量 `$` | — |

> ⚠️ `:-` 与 `-` 的差别在于「空字符串算不算」：`VAR=""` 时，`${VAR:-default}` 取 default，而 `${VAR-default}` 取空串。关键配置（口令、库名）建议用 `:?` 强制校验，避免空值静默通过。

```yaml
services:
  web:
    image: "webapp:${TAG:-latest}"        # 未设置 TAG 用 latest
    environment:
      DB_PASSWORD: "${DB_PASSWORD:?请在 .env 或环境中设置 DB_PASSWORD}"
```

**插值只作用于值（value）**，不会替换 key；也不会作用于单引号包裹的 `.env` 值。

---

## 📥 三、变量从哪里来（插值来源优先级）

当同一个变量在多个来源出现，Compose 按以下顺序取值（高 → 低）：

1. **Shell 环境变量**（执行 `docker compose` 的终端里 export 的值）
2. **`--env-file` 指定的文件**（可多次指定，后面的覆盖前面的）
3. **未指定 `--env-file` 时，项目目录下的 `.env` 文件**

可用 `docker compose config --environment` 查看 Compose 实际用于插值的变量与取值。

### 1. 默认 `.env`

放在项目根目录（与 compose.yaml 同级），无需任何参数自动加载：

```ini
# .env —— 示例值，凭据请用占位符
TAG=1.4.0
DB_USER=appuser
DB_PASSWORD=<your-password>
```

### 2. 指定 `--env-file`

适合一个项目多套变量文件（`.env.dev` / `.env.prod`）：

```bash
# 用指定文件插值（覆盖默认 .env）
docker compose --env-file ./config/.env.prod config

# 多个文件，后者覆盖前者
docker compose --env-file .env --env-file .env.override up -d

# 启动时临时覆盖某个变量
docker compose --env-file .env.prod up -d -e DB_PASSWORD=<runtime-secret>
```

> ⚠️ `--env-file` 路径相对于**当前工作目录**；而 compose 文件里的相对路径（build context、volumes）相对于 **base compose 文件目录**。两者基准不同，路径写错是高频坑。

### 3. `.env` 文件语法要点

| 规则 | 示例 | 结果 |
| :--- | :--- | :--- |
| `#` 开头为注释，空行忽略 | `# comment` | 忽略 |
| 键值分隔符 `=` 或 `:` | `TAG: 1.4` → `1.4` | 均可 |
| 未引号/双引号值会插值 | `DEBUG=${DEV_MODE:-false}` | 支持嵌套 |
| 单引号值按字面量 | `VAR='$OTHER'` → `$OTHER` | 不插值 |
| 未引号值行内注释需空格分隔 | `VAR=VAL # note` → `VAL` | `VAL#note` 不是注释 |
| 双引号支持转义 | `VAR="line\nnext"` | 换行生效 |

---

## 🥇 四、容器环境变量优先级（与上节不同！）

上节讲的是「插值变量从哪来」，本节讲「容器内最终环境变量谁说了算」。这是两套不同的优先级，务必分清。

官方文档给出的顺序（高 → 低）：

1. `docker compose run -e KEY=VALUE`（CLI 显式设置）
2. `environment` 或 `env_file` 中**从 shell / .env 插值而来**的值
3. Compose 文件里的 `environment` 属性
4. Compose 文件里的 `env_file` 属性
5. 镜像 `Dockerfile` 的 `ENV` 指令

举例：同一变量 `.env` 写 `NODE_ENV=test`，`environment` 写 `NODE_ENV=production`，最终容器内是 `production`——**`environment` 高于 `.env` 插值**。

```yaml
services:
  webapp:
    image: webapp
    env_file:
      - ./webapp.env        # 内含 NODE_ENV=test
    environment:
      - NODE_ENV=production # 最终生效：production
```

> ⚠️ 记忆口诀：「CLI > environment > env_file > 镜像 ENV」；而 `.env` / shell 只是给这两者的值**提供插值来源**，本身不会凭空进入容器。

---

## 📁 五、env_file 的进阶用法

```yaml
services:
  app:
    env_file:
      - path: ./.env.common
        required: true      # 默认 true，文件缺失会报错
      - path: ./.env.local
        required: false     # 可选文件，缺失不报错（适合本地覆盖）
    environment:
      APP_ENV: prod
```

- 多个 `env_file` 按顺序加载，后出现覆盖先出现。
- `required: false` 让文件可选，适合「团队共享基础配置 + 个人本地覆盖」。
- 列表中的相对路径同样相对 **base compose 文件**解析。

> ⚠️ 不要把口令明文写进 `env_file` 后提交仓库。生产用 secrets 或平台注入；至少确保文件在 `.gitignore` 且权限最小化。

---

## 🧬 六、多文件覆盖与合并规则

### 1. 默认行为

不带 `-f` 时，Compose 自动读取 `compose.yaml` + 可选的 `compose.override.yaml` 并合并：

```bash
docker compose up -d      # 自动合并 compose.yaml 与 compose.override.yaml
```

### 2. `-f` 的顺序规则

```bash
docker compose -f compose.yaml -f compose.prod.yaml up -d
```

- 文件按命令行顺序合并，**后者覆盖/扩展前者**。
- 一旦显式用了 `-f`，默认文件不再自动加入，需全部显式列出。
- `COMPOSE_FILE` 环境变量可代替 `-f`（多文件用平台对应分隔符）。

### 3. 合并规则详解（核心）

| 类型 | 字段 | 合并方式 |
| :--- | :--- | :--- |
| 单值 | `image`、`command`、`mem_limit` | 后者**替换**前者 |
| 多值拼接 | `ports`、`expose`、`external_links`、`dns`、`dns_search`、`tmpfs` | 两者**拼接** |
| 按键合并 | `environment`、`labels` | 同 key 后者胜，不同 key 保留 |
| 按挂载点合并 | `volumes`、`devices` | 以容器内挂载路径为键，后者胜 |

示例：基础文件 + 生产覆盖

```yaml
# compose.yaml —— 基础（所有环境通用）
services:
  web:
    image: webapp:${TAG:-latest}
    depends_on: [db, cache]
  db:
    image: postgres:16
  cache:
    image: redis:7-alpine
```

```yaml
# compose.prod.yaml —— 生产覆盖
services:
  web:
    image: registry.example.com/team/webapp:${TAG:?生产必须指定 TAG}
    ports:
      - "80:80"
    environment:
      APP_ENV: prod
```

```bash
docker compose -f compose.yaml -f compose.prod.yaml config   # 先看合并结果
docker compose -f compose.yaml -f compose.prod.yaml up -d
```

### 4. 路径解析的唯一基准

⚠️ **所有相对路径都相对 base 文件**（第一个 `-f` 的文件，或当前目录的 `compose.yaml`），不是相对覆盖文件自身。这是 monorepo 场景最常见的错误来源。

- 自查：`docker compose config` 打印合并后的绝对路径。
- 若希望各文件相对自身解析，用顶层 `include` 而非 `-f` 合并（每个被包含文件有自己的 project directory）。

---

## 🎛️ 七、profiles 按需启停

profiles 让你把「调试工具、开发工具」放进同一个 compose.yaml，但默认不启动。

### 1. 定义与默认行为

```yaml
services:
  frontend:
    image: frontend
    profiles: [frontend]
  phpmyadmin:
    image: phpmyadmin
    depends_on: [db]
    profiles: [debug]
  backend:
    image: backend          # 无 profiles，始终启动
  db:
    image: mysql            # 无 profiles，始终启动
```

`docker compose up` 只启动 `backend` 和 `db`；带 profile 的服务默认跳过。

> ⚠️ 核心服务**不要**加 profiles，否则默认起不来。profile 名遵循 `[a-zA-Z0-9][a-zA-Z0-9_.-]+`。

### 2. 激活

```bash
docker compose --profile debug up -d          # 单个
docker compose --profile frontend --profile debug up -d   # 多个
COMPOSE_PROFILES=frontend,debug docker compose up -d      # 环境变量方式
docker compose --profile "*" up -d            # 全部 profile
```

### 3. 显式目标自动激活

命令行直接点名某个带 profile 的服务时，无需手动启用该 profile；Compose 会启动它及其 `depends_on` 依赖，但**不会**启动共享同一 profile 的其他服务：

```bash
docker compose run --rm db-migrations    # 一次性迁移任务，免去手工启用 tools profile
```

> 💡 纯一次性任务更适合用 Compose 的 **jobs**（实验特性，保留退出码记录），但字段名与成熟度以随版本官方手册为准。

### 4. 停止

```bash
docker compose --profile debug down    # 停 debug profile 服务 + 无 profile 服务
docker compose down phpmyadmin         # 只停单个服务
```

注意：不带 `--profile` 的 `down` 不会停带 profile 的服务——关闭时要带上当初激活的 profile，或用点名方式。

---

## 🧪 八、组合实战：一套文件跑三个环境

| 环境 | 命令 | 生效内容 |
| :--- | :--- | :--- |
| 开发 | `docker compose up -d` | 基础 + 自动 `compose.override.yaml`（挂源码、调试端口） |
| 测试 | `docker compose --env-file .env.test -f compose.yaml -f compose.test.yaml up -d` | 测试变量 + 测试覆盖 |
| 生产 | `docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml --profile "*" up -d` | 生产变量 + 生产覆盖 + 全部 profile |

上线前固定动作：

```bash
# 1. 预览最终合并 + 插值结果
docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml config

# 2. 确认关键变量无空值
docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml config --environment

# 3. 试运行，不实际变更
docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml --dry-run up -d
```

---

## 🚀 九、dev / prod 差异建议

| 维度 | dev | prod |
| :--- | :--- | :--- |
| 变量文件 | `.env` 本地明文，可含开发占位值 | `.env.prod` 不入库，凭据由平台/密钥管理注入 |
| 必填校验 | 用 `:-` 给默认值 | 关键变量用 `:?` 强制，缺一即失败 |
| 覆盖文件 | `compose.override.yaml` 挂源码、开调试端口 | `-f compose.prod.yaml` 固定镜像、收紧端口 |
| profiles | 常开 `debug`（DB 管理界面等） | 默认不开，按需 `--profile` |
| 变更流程 | 直接 `up` | 先 `config` / `--dry-run` 预览，走审批 |

---

## 🪤 十、常见坑速查

1. **混淆两套优先级** → 插值是「变量来源」，容器环境变量是「environment > env_file > 镜像 ENV」，别搞反。
2. **认为 `.env` 会自动进容器** → 不会；须在 `environment`/`env_file` 中引用 `${VAR}`。
3. **`${VAR}` 拼出错镜像名 `image:`** → 未设置时变空串；用 `:-` 或 `:?`。
4. **覆盖文件路径写错** → 相对路径一律相对 base 文件；用 `config` 核对。
5. **显式 `-f` 后以为 override 仍在** → 不会自动合并，需全部列出。
6. **内部变量在 compose 里插值错** → 想在容器 shell 里展开的写 `$$VAR`，避免被 Compose 提前插值。
7. **`down` 没带 profile** → 带 profile 的服务没被停；带上 `--profile` 或点名。
8. **口令明文入库** → 用占位符 + 密钥管理；`.env*` 加进 `.gitignore`。

---

## 🧰 十一、可填写模板（复制即用）

```yaml
# compose.yaml —— 基础
name: <project-name>
services:
  <service>:
    image: "<repo>/<image>:${TAG:-<default-tag>}"
    environment:
      APP_ENV: "${APP_ENV:-dev}"
      SECRET_KEY: "${SECRET_KEY:?请在环境中提供 SECRET_KEY}"
    env_file:
      - path: ./.env.common
        required: false

# compose.prod.yaml —— 生产覆盖
services:
  <service>:
    image: "<repo>/<image>:${TAG:?生产必须指定 TAG}"
    ports:
      - "<prod-port>:<container-port>"
    environment:
      APP_ENV: prod
```

```bash
# 生产上线预览
docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml config
docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml up -d
```

---

## 📚 参考来源

- Docker Docs — Variable interpolation（插值语法与来源优先级）：`https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/`
- Docker Docs — Environment variables precedence（容器环境变量 5 级优先级）：`https://docs.docker.com/compose/how-tos/environment-variables/envvars-precedence/`
- Docker Docs — Merge Compose files（多文件合并规则与路径基准）：`https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/`
- Docker Docs — Using profiles with Compose（profiles 定义、激活与依赖解析）：`https://docs.docker.com/compose/how-tos/profiles/`
- Docker Docs — Compose file reference（interpolation / merge 规范）：`https://docs.docker.com/reference/compose-file/`

> 字段名、默认值、优先级与命令参数一律**以随版本官方手册为准**（`docs.docker.com` 与 `docker compose --help`），本文不固化未经核实的取值。

---

## 📝 整理说明

- 本文聚焦**配置分层**：与第 2 篇（语法）互补——语法篇讲「指令怎么写」，本篇讲「同一套指令如何随环境变化」。
- 示例中的仓库名、镜像 tag、域名、口令均为占位符或环境变量引用，未写入任何真实公网 IP、真实主机名、明文凭据或个人邮箱。
- 尚未生成的后续篇目以纯文本引用，避免构建期 dead link；生成后再恢复为可点击链接。
