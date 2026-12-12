# ② Elasticsearch 业务对接规范

> **本文是「Elasticsearch」运维系列的第 ② 篇**，面向「业务系统要接 Elasticsearch」：把索引命名、Mapping 与分片、别名与 rollover、写入可靠性、查询分页与超时、权限隔离、变更与回滚一次约定清楚。**绝大多数线上搜索事故不是集群挂了，而是接入时把索引当数据库表用**。依据 Elastic 官方 Index / Create / Bulk / Search / ILM / Security 文档，**具体参数与默认值以随版本官方手册为准**。
>
> 参考：[Elasticsearch API 文档](https://www.elastic.co/docs/api/doc/elasticsearch/group/endpoint-index) · [Bulk API](https://www.elastic.co/guide/en/elasticsearch/reference/current/docs-bulk.html) · [Index lifecycle management](https://www.elastic.co/docs/manage-data/lifecycle/index-lifecycle-management) · [General index settings](https://www.elastic.co/guide/en/elasticsearch/reference/master/index-modules.html)
>
> 相关阅读：[① 集群部署与容量规划](/elasticsearch-cluster) · [③ 日常操作](/elasticsearch-daily-ops) · [④ 监控告警](/elasticsearch-alerting) · [⑤ 故障处理](/elasticsearch-troubleshooting) · [⑥ 性能调优](/elasticsearch-tuning) · [⑦ 巡检预防](/elasticsearch-inspection)

---

## 1. 🧭 接入流程与责任分工

```text
业务提需求 → 数据模型评审 → 索引/模板与分片评审 → 建模板与别名 → 分配最小权限账号
   → 写入压测（看 reject 与延时） → 查询压测（看 P99） → 灰度上线 → 监控与容量复核
```

| 阶段 | 负责人 | 交付物 |
| :--- | :--- | :--- |
| 数据模型 | 业务 + 平台 | 字段清单、分词器、是否需要聚合/排序、保留期 |
| 索引设计 | 平台 | index template、ILM 策略、别名与命名规范 |
| 权限 | 平台 + 安全 | 角色（仅 read 或仅 write）、API Key 轮换方案 |
| 压测 | 业务 | 峰值 EPS、P99 查询延迟、拒绝率、磁盘增长曲线 |
| 上线 | 双方 | 灰度开关、回滚方案（别名切回旧索引） |

> ⚠️ **不要在生产用 `elastic` 超级用户跑业务**。它是引导与应急账号，应存放在密钥管理系统中；业务一律使用只具备目标索引权限的账号或 API Key。

---

## 2. 🏷️ 索引命名、模板与分片

### 2.1 命名规范

| 项 | 规范 | 示例 |
| :--- | :--- | :--- |
| 实体索引 | `<业务域>-<用途>-<六位序号>`，全小写 | `logs-order-000001` |
| 写入别名 | `...-write`，只指向当前 write index | `logs-order-write` |
| 查询别名 | `...-read`，覆盖历史 + 当前索引 | `logs-order-read` |
| 环境隔离 | 独立集群优先；否则用环境前缀，禁止 prod/dev 混写 | `prod-logs-order-000001` |
| ILM 策略 | 业务域 + 保留期语义，不用 `test` 之类含糊名 | `logs-order-30d` |

> 📌 索引命名大小写规则各版本有差异，**一律使用全小写**，不要拼接时间戳到索引名上做「每日索引」；rollover 会负责递增序号。

### 2.2 索引模板（先模板，后写入）

```json
PUT /_index_template/logs-order-template
{
  "index_patterns": ["logs-order-*"],
  "priority": 200,
  "template": {
    "settings": {
      "index.number_of_shards": 3,
      "index.number_of_replicas": 1,
      "index.refresh_interval": "30s",
      "index.lifecycle.name": "logs-order-30d",
      "index.lifecycle.rollover_alias": "logs-order-write"
    },
    "mappings": {
      "dynamic": "strict",
      "properties": {
        "@timestamp": { "type": "date" },
        "service": { "type": "keyword" },
        "level": { "type": "keyword" },
        "message": { "type": "text", "analyzer": "standard" },
        "trace_id": { "type": "keyword", "ignore_above": 256 },
        "duration_ms": { "type": "long" }
      }
    }
  }
}
```

> 🚨 **`index.number_of_shards` 只能在索引创建时确定，closed index 也不能改**；默认值为 1，安全上限为 1024（可由节点系统属性调整）。主分片数拍错只能 reindex 到新索引再用别名切换，所以必须**先压测、后建索引**。
>
> ⚠️ `index.number_of_replicas` 默认 1，是动态设置。官方明确警告设为 0 会带来可用性/数据风险；单节点开发集群可临时设 0，生产不要照抄。
>
> ⚠️ `dynamic: strict` 是本文推荐的**生产基线**（遇到未知字段直接拒绝写入，避免 mapping 爆炸），但要求业务字段变更走评审。日志探索期可先放宽，稳定后再收紧；不要在生产长期放任默认 dynamic。

### 2.3 首个索引与别名初始化

```bash
ELASTIC_URL='https://192.168.10.11:9200'

# 创建首索引并指定 write index 别名；API Key 从密钥管理系统读入环境变量，不落命令行历史
curl -sS -X PUT "$ELASTIC_URL/logs-order-000001" \
  -H "Authorization: ApiKey $ELASTIC_API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "aliases": {
      "logs-order-write": { "is_write_index": true },
      "logs-order-read": {}
    }
  }'

# 查询时统一走 read 别名
curl -sS "$ELASTIC_URL/logs-order-read/_count" \
  -H "Authorization: ApiKey $ELASTIC_API_KEY"
```

> 📌 rollover 的前提是 `...-write` 别名上**有且只有一个** `is_write_index: true` 的索引；业务侧只认别名，不认具体索引名。

---

## 3. 📤 写入：单条、_create 与 bulk

| API | 语义 | 适用 |
| :--- | :--- | :--- |
| `POST /<idx>/_doc` | 有 ID 则覆盖并递增版本 | 状态类数据、幂等覆盖写 |
| `PUT /<idx>/_create/<id>` | **存在即 409**，保证只创建一次 | 订单流水、防重复入库 |
| `_bulk` | NDJSON 批量 index/create/update/delete | 日志、指标、批量导入 |

```bash
# bulk 请求体必须是 NDJSON：每行一个完整 JSON 对象，最后一行也要换行
cat > /tmp/bulk-body.ndjson <<'EOF'
{"index":{"_index":"logs-order-write","_id":"10001"}}
{"@timestamp":"2026-12-09T10:00:00Z","service":"order","level":"INFO","message":"created","trace_id":"abc-001","duration_ms":12}
{"create":{"_index":"logs-order-write","_id":"10002"}}
{"@timestamp":"2026-12-09T10:00:01Z","service":"order","level":"WARN","message":"slow","trace_id":"abc-002","duration_ms":830}
EOF

curl -sS -X POST "$ELASTIC_URL/_bulk?refresh=wait_for" \
  -H "Authorization: ApiKey $ELASTIC_API_KEY" \
  -H 'Content-Type: application/x-ndjson' \
  --data-binary @/tmp/bulk-body.ndjson
```

> 🚨 **`bulk` 返回 HTTP 200 不代表每条都成功**：必须逐条检查 `items[].status` 与 `error`，把失败项重试或投递死信队列。
>
> ⚠️ `refresh` 参数默认 `false`，可选 `true` / `wait_for`。官方明确：`wait_for` 只等待**本次请求涉及的分片**刷新，其他分片不参与；不要把它理解成「全索引立即可查」。高频写入场景应依赖 `index.refresh_interval`，不应每条请求都强制 refresh。
>
> ⚠️ `action.auto_create_index` 默认允许自动建索引；生产建议关闭或限定白名单，否则拼错索引名会悄悄多出一个索引、动态 mapping 也跟着乱长。
>
> ⚠️ 默认 `wait_for_active_shards` 为 1（只等主分片），可在索引上或请求级提高；它能降低「副本未就绪就写入」的概率，但**不消除**写入过程中复制失败的可能，响应里的 `_shards.failed` 才是最终依据。

---

## 4. 🔍 查询：filter、分页与超时

```json
GET /logs-order-read/_search
{
  "size": 20,
  "query": {
    "bool": {
      "filter": [
        { "term": { "service": "order" } },
        { "range": { "@timestamp": { "gte": "now-15m", "lt": "now" } } }
      ],
      "must": [
        { "match": { "message": "timeout" } }
      ]
    }
  },
  "sort": [
    { "@timestamp": "desc" },
    { "_id": "asc" }
  ],
  "track_total_hits": false
}
```

| 规则 | 说明 |
| :--- | :--- |
| 确定性条件放 `filter` | 不参与评分且可缓存，比全放 `must` 更快 |
| 深分页用 `search_after` + PIT | 避免 `from/size` 深翻页开销；业务需明确快照一致性语义 |
| 精确总数才开启 `track_total_hits` | 只取前 N 条的大数据集查询可关闭以省开销 |
| `_cat` API 只给人看 | 官方明确不供应用程序消费；程序应使用对应的 cluster health / nodes API |
| 检查 `timed_out` 与 `_shards` | 部分结果不能当成完整结果展示 |

```bash
# 请求级超时；响应里的 timed_out / _shards 必须检查
curl -sS "$ELASTIC_URL/logs-order-read/_search?timeout=10s" \
  -H "Authorization: ApiKey $ELASTIC_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"size":0,"query":{"match_all":{}}}'
```

> ⚠️ `timeout` 不是硬熔断：部分分片可能已返回结果，业务必须检查 `timed_out` 与 `_shards.failed`，不能静默把部分结果当全量。

---

## 5. 🔐 权限、密钥与多租户

```json
POST /_security/role/logs-order-writer
{
  "cluster": ["monitor"],
  "indices": [
    {
      "names": ["logs-order-*"],
      "privileges": ["create_doc", "write"]
    }
  ]
}
```

| 场景 | 推荐做法 | 禁止做法 |
| :--- | :--- | :--- |
| 业务写入 | 专用角色 + write/create_doc 权限 + API Key | 共用 `elastic` 超级用户 |
| 业务查询 | 只读角色，限定到 `...-read` 别名 | 直接给集群级 `all` |
| 多租户 | 角色 + 字段/文档级安全，或索引隔离 | 一个索引裸奔靠应用过滤 |
| 凭据轮换 | API Key 定期轮换、按应用单独签发 | 口令写进源码仓库或 CI 日志 |
| 审计 | 开启安全审计并记录认证失败 | 出事后再翻应用日志 |

> ⚠️ Bulk API 使用 `refresh` 让写入对搜索可见，官方要求具备 `maintenance` 或 `manage` 索引权限。给业务账号授 `maintenance` 前先评估是否真有必要；多数场景应由后台任务统一处理 refresh 策略。

---

## 6. ♻️ ILM 与保留期：业务侧必须知道的行为

| 阶段 | 动作 | 业务影响 |
| :--- | :--- | :--- |
| `hot` | rollover（达到大小/文档数/时间条件后切新索引） | 写入别名自动指向新索引；业务不能写死索引名 |
| `warm` | 设为只读、shrink、迁移节点 | 历史索引不可写；查询仍可用 |
| `cold` / `frozen` | 迁移到低成本层 | 查询延迟上升；需评估 SLA |
| `delete` | 删除索引 | 数据不可恢复，依赖快照兜底 |

```json
PUT /_ilm/policy/logs-order-30d
{
  "policy": {
    "phases": {
      "hot": {
        "actions": {
          "rollover": { "max_primary_shard_size": "50gb", "max_age": "7d" }
        }
      },
      "delete": {
        "min_age": "30d",
        "actions": { "delete": {} }
      }
    }
  }
}
```

> ⚠️ ILM 要求**集群所有节点版本一致**，混版本集群不保证策略按预期工作；rollover 条件键（如 `max_primary_shard_size` 与旧版 `max_size` 的差异）与动作名**以随版本官方手册为准**。
>
> 📌 对已有索引批量套用策略时，策略里**不要带 rollover**——官方指出这些存量索引不会被新策略的 rollover 动作接管，容易卡在阶段里。
>
> ⚠️ ILM 在 Serverless 环境不可用（那里使用 data stream lifecycle）；版本/部署形态差异以随版本官方手册为准。

---

## 7. 🧪 dev / prod 差异与上线闸门

| 项 | dev | prod |
| :--- | :--- | :--- |
| 索引 | 单索引、1 主分片、0 副本 | 模板 + 别名 + ILM，分片经压测确定 |
| Mapping | 可 dynamic | `dynamic: strict` 或显式字段清单 + 评审 |
| 写入 | 单条 curl 调试 | bulk + 客户端重试 + 失败落死信 |
| 权限 | 本机账号 | 按应用签发最小权限 API Key |
| 保留期 | 不配 ILM | 必须配 ILM + SLM 快照 |
| 回滚 | 删索引重建 | **别名切回旧索引**，禁止直接删生产索引 |

**上线前闸门（全部通过才准放量）**

1. 索引模板与 ILM 策略已创建，`...-write` 有且只有一个 `is_write_index: true`。
2. 用预发数据跑过峰值 EPS 压测，线程池无持续 reject，`bulk` 失败项可重试。
3. 查询 P99 满足业务 SLA，`_shards.failed` 为 0，`timed_out` 为 false。
4. 业务账号权限最小化，凭据来源为密钥管理系统，代码仓库无明文口令。
5. 回滚演练完成：别名切回旧索引后查询正常、新写入暂停可恢复。

---

## 8. 📚 整理说明

- 本文示例 IP 为 RFC 1918 私有地址，API Key、口令均为占位符；任何真实凭据都不得写入文章、脚本或版本库。
- 命令示例以 Elastic 9.x 官方文档为主；7.x / 8.x / Serverless 的差异（ILM 可用性、Security 默认开关、参数名）**以随版本官方手册为准**。
- 写作前查证：Elastic 官方《Create a new document in the index》《Bulk index or delete documents》《Index lifecycle management》《General index settings》《Get a compact cluster health summary》与角色权限文档。
- 涉敏规则：不含真实公网 IP、真实主机名、明文口令、个人邮箱与手机号；代码块语言标记仅使用 VitePress 支持的高亮器。

> ➡️ 索引建好之后，日常怎么查状态、改设置、做快照？见 [③ 日常操作](/elasticsearch-daily-ops)。
