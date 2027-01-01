# 专题：Redis Stack 演进与 Redis 8 内置模块实战

> **本文是「Redis」技术栈的深化专题**，「Redis ①~⑦」与 5 篇故障专项覆盖原生数据结构、Sentinel/Cluster 与典型故障，本篇聚焦 **Redis Stack 的演进终点与 Redis 8 内置扩展能力**：查询引擎、JSON、时间序列与概率数据结构的使用边界、命令骨架与升级注意事项。依据 redis.io 官方文档与 Redis 8.0 发行说明核实。
>
> 参考：[Redis 8 新特性](https://redis.io/docs/latest/develop/whats-new/8-0) · [Redis 配置](https://redis.io/docs/latest/operate/oss_and_stack/management/config/) · [Module lifecycle](https://docs.redis.com/modules/modules-lifecycle) · [Redis Search 索引](https://redis.io/docs/latest/develop/ai/search-and-query/indexing/) · [JSON](https://redis.io/docs/latest/develop/data-types/json/) · [Time Series](https://redis.io/docs/latest/develop/data-types/timeseries/) · [Probabilistic](https://redis.io/docs/latest/develop/data-types/probabilistic/)
>
> 相关阅读：[① 高可用部署选型](/redis-cluster) · [② 业务对接规范](/redis-business) · [③ 日常操作速查](/redis-daily-ops) · [④ 监控告警建设](/redis-alerting) · [⑤ 故障处理手册](/redis-troubleshooting) · [⑥ 性能调优指南](/redis-tuning) · [⑦ 巡检工作清单](/redis-inspection) · [专题：Redis Stack 与 Redis 8 内置模块实战（本文）]

---

## 1. 🧭 版本分水岭：Redis Stack 已被 Redis 8 收编

过去要在 Redis 上做 JSON 文档、全文检索或时序写入，需要额外安装 Redis Stack（或逐个加载 RediSearch / RedisJSON / RedisTimeSeries / RedisBloom 模块），并自行匹配「Redis 版本 × 模块版本」。**Redis 8.0 起这一模式发生根本变化**：

| 维度 | Redis 8.0 之前（Redis Stack 时代） | Redis 8.0 及以后（Redis Open Source） |
| :--- | :--- | :--- |
| 分发形态 | 社区版 + 独立模块 / Redis Stack 发行包 | 所有能力内置于 Redis Open Source 二进制分发 |
| 版本号 | 模块独立三号版本（如 2.x），存在单独 EOL 表 | 模块与 Redis **版本锁步**：Redis X.Y 对应 X.Y 模块，不再单独安装 |
| 生命周期 | 各模块按 Major 版本单独 EOL（旧版本多为发布后 18 个月或下一 Major 后 12 个月，取较晚者） | 随 Redis 生命周期整体演进，不再有独立模块 EOL 日程 |
| 产品名称 | Redis Community Edition（7.4~7.8） | Redis Open Source（8.0 起） |
| 许可 | 7.2 及更早 BSD-3-Clause；7.4~7.8 RSALv2 / SSPLv1 | RSALv2 / SSPLv1 / **AGPLv3** 三选一（含内置模块） |

Redis 8.0 官方发行说明明确：**Redis 8 在 Redis Open Source 中取代 Redis Stack**，独立的 RediSearch、RedisJSON、RedisTimeSeries、RedisBloom 不再需要；升级路径支持从「带或不带模块的 Redis 7.x」以及「Redis Stack 7.2 / 7.4」迁移，可通过复制或持久化方式升级。

> ⚠️ **配置文件的关键版本边界**：Redis 8.0~8.8.x 提供 `redis.conf`（仅核心服务）与 `redis-full.conf`（`include redis.conf` + 四个 `loadmodule` 指令加载各组件，JSON 无配置参数但一并加载）；**Redis 8.10 及以后仅保留单一 `redis.conf`**，能力默认内置。因此「要不要加 `loadmodule`」不能跨版本照抄，**以实际部署版本随附的配置模板与官方手册为准**。

本文所有主机、端口、账号、口令、键名均为占位符或 RFC5737 / 回环文档地址；具体配置项、命令字段、默认值与版本边界一律标注「以随版本官方手册为准」。

---

## 2. 🧩 内置能力矩阵与 ACL 分类

| 能力组件 | 对应命令族 | 解决的问题 | 8.0 新增 ACL 分类 |
| :--- | :--- | :--- | :--- |
| Redis Query Engine（原 RediSearch） | `FT.CREATE` / `FT.SEARCH` / `FT.AGGREGATE` / `FT.INFO` / `FT.DROPINDEX` | 全文检索、二级索引、聚合、向量检索 | `@search` |
| JSON（原 RedisJSON） | `JSON.SET` / `JSON.GET` / `JSON.NUMINCRBY` / `JSON.ARRAPPEND` 等 | JSON 文档按 JSONPath 原子读写 | `@json` |
| Time Series（原 RedisTimeSeries） | `TS.CREATE` / `TS.ADD` / `TS.MADD` / `TS.RANGE` 等 | 毫秒时间戳样本、保留期与标签聚合 | `@timeseries` |
| 概率数据结构（原 RedisBloom） | `BF.*` / `CF.*` / `CMS.*` / `TOPK.*` / `TDIGEST.*` | 成员检测、频次估计、Top-K、分位数估计 | `@bloom` / `@cuckoo` / `@cms` / `@topk` / `@tdigest` |
| Vector Set（8.0 预览版） | `VSET.*` 向量集命令组 | 向量相似性检索 | 见随版本手册 |

此外 Redis 8.0 还引入带过期时间的哈希字段命令（`HGETDEL` / `HGETEX` / `HSETEX`，配合 7.4+ 的 `HEXPIRE` / `HTTL` 等）、`XREAD +`、`HSCAN NOVALUES` 与 I/O 线程重构等核心能力。各命令同时仍归属 `@read` / `@write` 等既有 ACL 分类，做最小权限授权时应按命令实际类别核对。

> ⚠️ 概率数据结构中的 **HyperLogLog（`PFADD` / `PFCOUNT`）是 Redis 核心数据类型**，早于 Redis Stack 就存在，不属于 8.0 新收编的模块组件；选型时注意不要混淆。

---

## 3. 🛠️ 启用、验证与部署骨架

### 3.1 容器快速验证（dev）

```bash
# 使用官方 redis 镜像；具体标签与默认加载组件以随版本镜像说明为准
docker run -d --name redis-lab \
  -p 6379:6379 \
  -v /srv/redis-lab-data:/data \
  redis:<version>

docker exec -it redis-lab redis-cli
```

### 3.2 组件可用性自检

```text
# 查看已加载模块及版本（Redis Open Source 4.0.0 起可用，@admin @slow @dangerous）
MODULE LIST

# 查看命令是否可用及权限分类
COMMAND INFO JSON.SET
COMMAND INFO FT.SEARCH
COMMAND INFO TS.ADD
COMMAND INFO BF.EXISTS

# 逐类冒烟测试
JSON.SET demo:1 $ '{"name":"sample","score":10}'
FT.CREATE demoIdx ON JSON PREFIX 1 demo: SCHEMA $.name AS name TEXT $.score AS score NUMERIC
TS.ADD demo:ts 1 10.8
BF.RESERVE demo:bf 0.001 1000000
```

- 生产环境必须使用配置文件而非「无配置裸启动」；Redis 官方文档明确无配置启动仅推荐测试与开发。
- `CONFIG SET` 运行时修改不落盘，需同步修改配置文件或用 `CONFIG REWRITE`，否则重启回退。
- 认证与网络隔离沿用 Redis 基线：口令由环境变量/密钥管理系统注入、禁用危险命令、仅内网监听；参见[② 业务对接规范](/redis-business)与[⑦ 巡检工作清单](/redis-inspection)。

---

## 4. 💠 JSON 与查询引擎实战

### 4.1 JSON 文档原子操作

```text
JSON.SET order:1 $ '{"no":"SO-0001","status":"paid","items":[{"sku":"A1","qty":2}]}'
JSON.GET order:1 $
JSON.SET order:1 $.status '"shipped"'
JSON.NUMINCRBY order:1 $.version 1
```

- 路径 `$` 表示 JSON 文档根，支持 JSONPath 选择与更新；JSON 文档以二进制树结构存储，支持对数值/字符串/数组的类型化原子操作。
- 查询 JSON 时，不传路径返回整个文档；传 `$` 返回数组形式的结果（如 `"[\"Hyperion\"]"`）。

### 4.2 为 JSON 建索引并用属性名查询

```text
FT.CREATE orderIdx ON JSON PREFIX 1 order: \
  SCHEMA $.no AS no TAG \
         $.status AS status TAG \
         $.amount AS amount NUMERIC

FT.SEARCH orderIdx '@status:{paid} @amount:[100 +inf]'
FT.INFO orderIdx
```

关键语义（官方索引页明确）：

- `FT.CREATE {index_name} ON JSON SCHEMA {json_path} AS {attribute} {type}`；**查询时用 `attribute`（逻辑属性名），不要在查询里写 JSONPath**，查询解析器不完全支持 JSONPath。
- JSON 的 `TAG` 字段**默认不分隔**：整个字符串被当作一个 tag；HASH 的 `TAG` 默认以逗号分隔。要拆分字符串需显式 `SEPARATOR ","`，更推荐把多值存成数组并用 `$.category[*] AS category TAG`。
- **JSON 对象不能直接作为索引字段**（`FT.CREATE` 会报错），必须把对象内部元素拆成独立属性；`null` 值会被忽略；字符串数组可作为 `TAG` / `TEXT`，数字数组可作为 `NUMERIC` / `VECTOR`。
- 索引创建后，**已有文档为后台异步索引**（需等待完成），**新增与修改文档为同步索引**（命令返回时即可查到）。
- `INDEXMISSING` / `INDEXEMPTY` 需 `DIALECT 2`；查询缺失属性用 `ismissing(@field)`。

### 4.3 向量检索骨架

```text
FT.CREATE itemIdx ON JSON PREFIX 1 item: \
  SCHEMA $.name AS name TEXT \
         $.price AS price NUMERIC \
         $.embedding AS embedding VECTOR FLAT 6 DIM 4 DISTANCE_METRIC L2 TYPE FLOAT32
```

向量维度、算法（如 `FLAT` / `HNSW` 等）与必填参数**以随版本官方手册为准**；生产环境应先小样本压测索引构建内存与查询延迟。

---

## 5. 📈 时间序列与概率结构实战

### 5.1 Time Series：带保留期与标签的样本写入

```text
TS.CREATE metric:cpu:1 RETENTION 604800000 LABELS host host-a region zone-a
TS.ADD metric:cpu:1 1767225600000 42.5
TS.MADD metric:cpu:1 1767225601000 43.0 metric:cpu:1 1767225602000 44.2
TS.RANGE metric:cpu:1 - + COUNT 100 AGGREGATION avg 60000
```

- 时间戳为 64 位整数，单位**毫秒**（Unix epoch）；`-` / `+` 表示最小/最大时间戳。
- `RETENTION` 单位毫秒，且是**相对于最后报告的时间戳**计算，防止序列无限增长；`0` 表示数据不过期。
- `DUPLICATE_POLICY` 在 `TS.INFO` 中默认显示 `block`；写入重复时间戳可按 `ON_DUPLICATE` 指定策略，具体枚举值以随版本手册为准。
- `LABELS` 标签键值对用于筛选与跨序列聚合；从 Redis 8.6 起时序支持 `NaN` 值表示缺失/无效采样。

### 5.2 概率数据结构：用极小内存换近似答案

```text
# Bloom：成员检测，1=可能存在，0=一定不存在
BF.RESERVE user:seen 0.001 1000000
BF.ADD user:seen "user-0001"
BF.EXISTS user:seen "user-0001"

# 典型组合：Top-K 热点、CMS 频次、t-digest 分位数
TOPK.RESERVE hot:sku 10 100 0.002
CMS.INITBYDIM freq:sku 2000 5
TDIGEST.CREATE latency:digest
```

| 结构 | 回答的问题 | 是否会误判 | 典型用途 |
| :--- | :--- | :--- | :--- |
| Bloom / Cuckoo | 元素「是否可能出现过」 | 可能假阳性，**不会假阴性** | 缓存穿透前置过滤、去重粗筛 |
| Count-min sketch | 元素「大约出现几次」 | 高估，不低估 | 流频次统计 |
| Top-K | 哪些元素「最频繁」 | 近似排名 | 热 Key / 热门商品识别 |
| t-digest | 数据流「分位数大约是多少」 | 近似分位数 | P95 / P99 延迟估计 |

`BF.RESERVE key error_rate capacity [EXPANSION expansion] [NONSCALING]`：`NONSCALING` 禁止自动扩容，超设计容量后误判率上升；`BF.EXISTS` 返回 `0` 是「一定不存在」的强保证，返回 `1` 只是「可能存在」。

---

## 6. 🚨 高频坑与边界

| 现象/误区 | 真实边界 | 处置建议 |
| :--- | :--- | :--- |
| 「Redis Stack 停用 = Redis 不能做搜索/JSON」 | 恰好相反：8.0 起这些能力**内置于 Redis Open Source**，无需单独装模块 | 按版本核对默认加载方式（8.0~8.8 `redis-full.conf`；8.10+ 单 `redis.conf`） |
| 把老 Stack 模块 `.so` 直接挂到 Redis 8 | 8.x 模块与 Redis 版本锁步，混装易加载失败或行为不一致 | 按官方升级路径从 Redis Stack 7.2/7.4 通过复制或持久化升级，勿混装旧模块 |
| 用 `BF.EXISTS` 做精确去重或权限判定 | 存在假阳性，可能把不存在的元素判为存在 | 允许漏判/需精确结论时回源权威存储二次确认 |
| 用 `FT.SEARCH` 里写 `$.field` 查 JSON | 查询解析器不完全支持 JSONPath，应用 `AS` 定义的 attribute | 索引时统一 `JSONPath AS attribute`，查询只用 attribute |
| JSON 的逗号分隔 TAG 不生效 | JSON `TAG` 默认无分隔符，与 HASH 不同 | 显式 `SEPARATOR ","` 或把多值存为数组并用 `[*]` |
| `FT.CREATE` 后立刻查不到历史文档 | 已有文档后台异步索引 | 监控 `FT.INFO` 索引进度，避免刚建索引即判定数据丢失 |
| 忽视查询引擎内存占用 | 索引与文档同时占内存，可能触发 `maxmemory` 驱逐 | 用 `PREFIX` 限定索引范围、精简 SCHEMA 字段，压测索引内存与驱逐率 |
| 无配置裸启生产实例 | 官方仅推荐 dev 使用内置默认配置 | 使用版本对应的配置文件，开启持久化、认证与监控 |

> ⚠️ **许可合规**：Redis 8.0+（含内置查询/JSON/时序/概率能力）采用 RSALv2 / SSPLv1 / AGPLv3 三许可，与 Redis 7.2 及更早的 BSD-3-Clause 不同。企业引入前须由法务/采购按实际分发与SaaS使用场景确认所选许可，不要沿用旧版「BSD 开源」结论。

---

## 7. ✅ dev / prod 差异与上线清单

| 项 | dev / 测试 | prod 生产 |
| :--- | :--- | :--- |
| 部署 | 容器单实例快速验证命令语义与索引行为 | 按[① 高可用部署选型](/redis-cluster)选择 Sentinel/Cluster 并配置持久化与监控 |
| 配置 | 默认配置 + 最小参数 | 版本对应配置文件（如 8.0~8.8 的 `redis-full.conf` 或 8.10+ 的 `redis.conf`），参数显式化 |
| 索引范围 | 全量前缀便于调试 | `PREFIX` 严格限定、SCHEMA 精简，评估内存与索引构建耗时 |
| 概率结构 | 小容量验证误判率 | 按预期元素量与可容忍误判率 `BF.RESERVE`，明确是否 `NONSCALING` |
| 认证 | 本地回环、占位口令 | ACL 按 `@search` / `@json` / `@timeseries` / `@bloom` 等最小化授权，口令走密钥管理 |
| 升级 | 先在同版本测试环境演练 Stack 7.x → 8.x 升级 | 通过复制或持久化路径升级，备份 AOF/RDB 并验证回滚方案 |

**上线前检查**
- [ ] 已确认 Redis 版本与配置文件形态（`redis-full.conf` vs 单 `redis.conf`）匹配
- [ ] `MODULE LIST` / `COMMAND INFO` 已验证所需命令可用
- [ ] 许可合规已确认，未在 8.x 上混装旧版独立模块
- [ ] 索引 `PREFIX` 与 `SCHEMA` 已限定，内存预留与驱逐策略已评估
- [ ] 概率结构的误判语义已与业务确认，关键判定有权威回源兜底
- [ ] ACL 权限、认证、持久化与监控告警已按生产基线配置

---

## 8. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| Redis 8.0 将所有前述模块内置于 Redis Open Source，取代 Redis Stack | Redis 8.0 Release Notes / *What's new in Redis 8.0* | 支持从无模块/带模块 Redis 7.x 与 Redis Stack 7.2/7.4 升级 |
| 8.0 起模块与 Redis 版本锁步、共享生命周期，旧版模块按独立 EOL 表 | *Module lifecycle* | 8.0 之前模块为三号独立版本 |
| 8.0~8.8.x 有 `redis.conf` 与 `redis-full.conf`（4 个 `loadmodule`）；8.10+ 仅 `redis.conf` | *Redis configuration* | 具体配置模板与加载方式以随版本手册为准 |
| `FT.CREATE ON JSON SCHEMA json_path AS attribute type`、JSON TAG 无默认分隔符、对象不可索引、null 忽略、已有文档异步索引 | *Redis Search: Indexing* | `INDEXMISSING` / `INDEXEMPTY` 需 `DIALECT 2` |
| `JSON.SET` / `JSON.GET` / `JSON.NUMINCRBY` 与 JSONPath 原子操作 | *Redis JSON* | JSONPath 支持范围以随版本手册为准 |
| `TS.CREATE` / `TS.ADD` / `TS.MADD` / `TS.RANGE`，`RETENTION` 相对最后时间戳、0 不过期、默认 `block` | *Redis Time Series* | 8.6+ 支持 NaN；重复策略枚举以随版本手册为准 |
| `BF.RESERVE` / `BF.ADD` / `BF.EXISTS` 语义（假阳性、无假阴性）、五种概率结构 | *Probabilistic data structures* | 参数与配置参数以随版本手册为准 |
| 三许可 RSALv2 / SSPLv1 / AGPLv3（8.0+）与旧版 BSD-3-Clause（≤7.2） | *Redis licenses* | 商业使用须按实际场景做合规确认 |

> 整理说明：本文主机、端口、账号、口令、键名与指标值均为占位符或 RFC5737 / 回环文档地址，不含真实公网 IP、内网域名、明文凭据或真实主机名。Redis 8 各内置组件的命令语法、默认值、配置加载方式与版本边界**以实际部署版本官方手册为准**；生产升级与索引变更请先在同版本测试环境演练并保留备份。
