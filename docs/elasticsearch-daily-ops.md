# ③ Elasticsearch 日常操作速查

> **本文是「Elasticsearch」运维系列的第 ③ 篇**，把高频运维动作收敛成一份可复制的命令速查：看健康、查节点、管索引、调分片、做快照、滚动重启、管理长任务。所有 8.x / 9.x 请求默认走 **HTTPS + 认证**，凭据一律从环境变量或密钥管理系统读入、不落命令行历史。** `_cat` API 只供人用 curl / 控制台阅读，不要写进应用程序**——程序请改用对应的 `_cluster/health`、`_nodes/stats` 等结构化 API。本文依据 Elastic 官方 API 文档，**具体参数名、默认值与端点以随版本官方手册为准**。
>
> 参考：[Cluster health API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-cluster-health) · [Cat allocation API](https://www.elastic.co/guide/en/elasticsearch/reference/current/cat-allocation.html) · [Nodes hot threads API](https://www.elastic.co/guide/en/elasticsearch/reference/current/cluster-nodes-hot-threads.html) · [Snapshot and restore](https://www.elastic.co/guide/en/elasticsearch/reference/current/snapshot-restore.html)
>
> 相关阅读：[① 集群部署与容量规划](/elasticsearch-cluster) · [② 业务对接规范](/elasticsearch-business) · [④ 监控告警建设](/elasticsearch-alerting) · [⑤ 故障处理](/elasticsearch-troubleshooting) · [⑥ 性能调优](/elasticsearch-tuning) · [⑦ 巡检预防](/elasticsearch-inspection)

---

## 1. 🧰 访问方式全景（先定好会话变量）

```bash
# 8/9 默认 HTTPS + 认证；地址用示例私有地址，凭据从密钥管理系统读入环境变量
export ES_URL='https://192.168.10.11:9200'
export ES_CA='/etc/elasticsearch/certs/http_ca.crt'
export ES_API_KEY='<请从密钥管理系统获取>'   # 或 ES_PASSWORD，二选一，不写入脚本/历史

# 统一封装一个 curl 别名：带 CA、带认证；API Key 与 Basic 二选一
alias escurl="curl -sS --cacert $ES_CA -H \"Authorization: ApiKey $ES_API_KEY\""

# 验证连通
escurl "$ES_URL/"
```

| 目的 | 推荐端点 | 说明 |
| :--- | :--- | :--- |
| 人类快速查看 | `_cat/health`、`_cat/nodes`、`_cat/indices`、`_cat/allocation` | 仅控制台阅读，输出列可用 `?h=` 定制、`?s=` 排序、`?v` 显示表头 |
| 程序消费 / 告警 | `_cluster/health`、`_nodes/stats`、`_cluster/stats` | 结构化 JSON，字段稳定，供监控与自动化使用 |
| 诊断为什么分片没分配 | `_cluster/allocation/explain` | 官方排障第一命令，见第 4 节 |
| 线程 / CPU 热点 | `_nodes/hot_threads`、`_tasks` | 见第 6 节 |
| 变更与运维动作 | `_cluster/settings`、`_aliases`、`_snapshot`、`_reindex` | 高危操作统一走变更单（见第 7 节） |

> ⚠️ `_cat` 的输出格式可能随版本调整列顺序与列名，**自动化脚本不要解析 `_cat` 文本**；官方明确它「only intended for human consumption」。

---

## 2. 🩺 集群健康与节点状态（每天第一看）

```bash
# 一眼健康：status / active_shards_percent_as_number / unassigned_shards
escurl "$ES_URL/_cat/health?v"
escurl "$ES_URL/_cluster/health?pretty"

# 阻塞式等待：滚动操作后等集群回到 yellow 再继续（避免盲目 sleep）
escurl "$ES_URL/_cluster/health?wait_for_status=yellow&timeout=60s"

# 节点角色、堆占用、CPU、磁盘占用一屏看完
escurl "$ES_URL/_cat/nodes?v&h=name,node.role,master,heap.percent,cpu,disk.used_percent"
escurl "$ES_URL/_cat/allocation?v&h=shards,disk.used,disk.avail,disk.percent,node"
```

**健康状态怎么读**（官方定义，分片级 → 索引级 → 集群级取最差）：

| status | 含义 | 处置 |
| :--- | :--- | :--- |
| `green` | 所有主分片与副本都已分配 | 正常 |
| `yellow` | 主分片齐全，**有副本未分配** | 单节点集群常见；多节点集群需查副本为何落不下 |
| `red` | **有主分片未分配**，部分数据不可用 | 立即排查（后续 ⑤ 故障处理手册将展开） |

```text
关键字段（_cluster/health）：
  status                          green / yellow / red
  active_shards_percent_as_number 已分配分片百分比
  number_of_nodes / number_of_data_nodes  节点数 / 数据节点数
  unassigned_shards               未分配分片数
  relocating_shards / initializing_shards  迁移中 / 初始化中
  timed_out                       true 表示等待超时，不能当作已达目标状态
```

> 📌 等待类参数（`wait_for_status`、`wait_for_active_shards`、`wait_for_nodes`、`timeout`）是自动化脚本的「护栏」：把「睡固定秒数」改成「等条件成立或超时」，既能提速又不会在慢集群上误判。返回后**必须检查 `timed_out`**。

---

## 3. 🗂️ 索引日常操作

```bash
# 列出索引（只列健康常用的列）
escurl "$ES_URL/_cat/indices?v&h=health,status,index,docs.count,store.size,pri,rep"

# 查看单个索引设置与映射
escurl "$ES_URL/logs-order-000001/_settings?pretty"
escurl "$ES_URL/logs-order-000001/_mapping?pretty"

# 动态更新副本数与刷新间隔（二者均可在线改）
escurl -X PUT "$ES_URL/logs-order-000001/_settings" -H 'Content-Type: application/json' \
  -d '{"index.number_of_replicas": 1, "index.refresh_interval": "30s"}'

# 别名切换（原子操作；回滚同样用 _aliases 切回）
escurl -X POST "$ES_URL/_aliases" -H 'Content-Type: application/json' \
  -d '{"actions":[
        {"remove":{"index":"logs-order-000001","alias":"logs-order-read"}},
        {"add":{"index":"logs-order-000002","alias":"logs-order-read"}}
      ]}'

# 刷新 / 强制段合并（force_merge 会让索引暂时不可写，仅对只读历史索引用）
escurl -X POST "$ES_URL/logs-order-read/_refresh"
# escurl -X POST "$ES_URL/logs-order-000001/_forcemerge?max_num_segments=1"  # ⚠️ 见下方
```

| 设置项 | 是否动态 | 说明 |
| :--- | :--- | :--- |
| `index.number_of_replicas` | ✅ 动态 | 磁盘/节点变更时先调它；生产不要长期设为 0 |
| `index.refresh_interval` | ✅ 动态 | 提高写入吞吐可调大；`-1` 关闭刷新（谨慎） |
| `index.number_of_shards` | ❌ 静态 | 只能在创建时确定，closed index 也不能改 |
| `index.routing.allocation.require.*` | ✅ 动态 | 把索引限定到特定节点属性（分层/隔离） |

> 🚨 **`_forcemerge` 有三个坑**：① 它是资源密集操作，会占用 CPU/IO 并产生大量临时磁盘空间；② 合并期间索引可能不可写；③ **绝不要对仍在写入的索引或 data stream 的 write index 执行**。只对已 rollover 的只读历史索引在业务低峰做。参数与行为以随版本官方手册为准。

---

## 4. 🧩 分片与分配（分片没落下来先问 explain）

```bash
# 为什么有分片未分配？官方排障第一步
escurl -X GET "$ES_URL/_cluster/allocation/explain?pretty" -H 'Content-Type: application/json' \
  -d '{"index":"logs-order-000001","shard":0,"primary":true}'

# 查看未分配分片清单
escurl "$ES_URL/_cat/shards?v&h=index,shard,prirep,state,unassigned.reason&s=state"

# 临时把某节点排除出分配（下线/维护前把分片迁走）
escurl -X PUT "$ES_URL/_cluster/settings" -H 'Content-Type: application/json' \
  -d '{"transient":{"cluster.routing.allocation.exclude._name":"es-data-03"}}'

# 恢复分配（务必取消，否则节点回来后分片不会迁回）
escurl -X PUT "$ES_URL/_cluster/settings" -H 'Content-Type: application/json' \
  -d '{"transient":{"cluster.routing.allocation.exclude._name":""}}'

# 手工 reroute：仅在你明确知道后果时执行（高危）
# escurl -X POST "$ES_URL/_cluster/reroute?retry_failed=true"
```

| `unassigned.reason` 常见值 | 含义 | 处理方向 |
| :--- | :--- | :--- |
| `INDEX_CREATED` | 新建索引尚未分配 | 等片刻或看 explain |
| `NODE_LEFT` | 承载节点离开集群 | 检查节点为何掉线、磁盘水位 |
| `ALLOCATION_FAILED` | 分配尝试失败 | 看 explain 里的 failed allocation 原因 |
| `REPLICA_ADDED` | 新增副本无节点可放 | 加节点或调副本数 |

> ⚠️ 用 `exclude._name` 迁分片前，先确认**剩余节点的磁盘容量足够接住迁移过来的分片**，且集群不为 `red`。设置后应等待分片迁移完成（`_cat/health` 无 relocating）再停节点；`transient` 设置在**节点全量重启后会丢失**，需重新确认。

---

## 5. 💾 快照与恢复（备份的日常操作）

```bash
# 注册仓库（以共享文件系统仓库为例；路径须在所有节点可访问并列入 path.repo）
escurl -X PUT "$ES_URL/_snapshot/es_backup" -H 'Content-Type: application/json' \
  -d '{"type":"fs","settings":{"location":"/mnt/es-snapshots","compress":true}}'

# 手工打一次快照（wait_for_completion=true 会阻塞到完成）
escurl -X PUT "$ES_URL/_snapshot/es_backup/snap-000001?wait_for_completion=true" \
  -H 'Content-Type: application/json' -d '{"indices":"logs-order-*","include_global_state":false}'

# 查看快照
escurl "$ES_URL/_cat/snapshots/es_backup?v"
escurl "$ES_URL/_snapshot/es_backup/snap-000001?pretty"

# SLM 策略：每天 02:00 自动快照，保留 30 天（示例骨架）
escurl -X PUT "$ES_URL/_slm/policy/daily-snap" -H 'Content-Type: application/json' \
  -d '{
    "schedule":"0 0 2 * * ?",
    "name":"<daily-snap-{now/d}>",
    "repository":"es_backup",
    "config":{"indices":["logs-order-*"],"include_global_state":false},
    "retention":{"expire_after":"30d"}
  }'
escurl -X POST "$ES_URL/_slm/policy/daily-snap/_execute"     # 立即执行一次验证
escurl "$ES_URL/_slm/policy/daily-snap?pretty"              # 看上一次执行结果与失败原因
```

| 动作 | 命令要点 | 风险 |
| :--- | :--- | :--- |
| 恢复整个快照 | `POST _snapshot/<repo>/<snap>/_restore` | 同名索引存在时会失败，需先 close/delete |
| 恢复单个索引并改名 | `_restore` body 里 `rename_pattern` / `rename_replacement` | 别名与 ILM 需重建 |
| 删快照 | `DELETE _snapshot/<repo>/<snap>` | 不可逆；快照是增量，**删错会影响依赖它的后续快照** |

> 🚨 **快照三条铁律**：① 快照是**增量**的，不要随意删除中间快照；② 恢复前目标索引必须不存在或已 close，且**集群版本需兼容**（一般是目标版本 ≥ 快照版本）；③ **文件系统拷贝 `path.data` 不等于快照备份**，官方明确没有受支持的恢复路径。SLM 的 schedule 用 Quartz 语法，时区与各参数以随版本官方手册为准。

---

## 6. 🔄 滚动重启、节点下线与管理长任务

```bash
# 看长任务（reindex / forcemerge / snapshot 等异步任务）
escurl "$ES_URL/_tasks?detailed=true&actions=*reindex,*forcemerge&pretty"

# 取消任务（高危：取消 reindex 会留下半成品目标索引）
# escurl -X POST "$ES_URL/_tasks/<task_id>/_cancel"

# 当前是否禁用分片分配（滚动重启常见隐患）
escurl "$ES_URL/_cluster/settings?include_defaults=true&flat_settings&filter_path=transient.cluster.routing.allocation.enable"
```

**滚动重启安全顺序**（逐台，切勿同时停多台）：

1. 用 `exclude._name` 把目标节点的分片迁走，等 `_cat/health` 无 relocating、无 unassigned。
2. `systemctl stop elasticsearch` 优雅停机（**不要 `kill -9`**）。
3. 完成维护后启动，等节点重新加入、`_cat/nodes` 可见。
4. 取消 `exclude._name`，等分片均衡。
5. 重复下一台；全程观察 `status` 不为 `red`。

> ⚠️ `cluster.routing.allocation.enable=none` 只在**极短窗口**使用并务必恢复；忘记恢复会导致后续新索引分片一直 pending。相比全局禁用，优先用 `exclude._name` 精确控制单节点。

---

## 7. 📋 变更单模板（可填写）

```text
变更编号：CHG-________   执行人/复核人：________ / ________
集群/版本：____________   窗口：____-__-__ __:__ ~ __:__
变更类型：□改索引设置 □别名切换 □exclude 迁分片 □滚动重启 □快照/恢复 □reindex □取消任务
影响索引 / 节点：________________________________
操作前状态：status=____  unassigned=____  磁盘峰值=____%
命令（逐条）：____________________________________
回滚方案：□别名切回 □取消 exclude □恢复原 settings □用快照恢复
后置验证：□health 恢复 □无 unassigned □业务查询正常 □告警无新增
```

---

## 8. ⏱️ 一页速查表

| 我想… | 命令要点 |
| :--- | :--- |
| 看健康 | `_cat/health?v`、`_cluster/health` |
| 等集群恢复 | `_cluster/health?wait_for_status=yellow&timeout=60s`（查 `timed_out`） |
| 看节点资源 | `_cat/nodes?v&h=name,node.role,master,heap.percent,cpu,disk.used_percent` |
| 看磁盘分布 | `_cat/allocation?v&h=shards,disk.used,disk.avail,disk.percent,node` |
| 改副本数 | `PUT <idx>/_settings {"index.number_of_replicas":1}` |
| 切查询别名 | `POST _aliases`（remove + add 原子切换） |
| 查分片未分配原因 | `GET _cluster/allocation/explain` |
| 迁走某节点分片 | `PUT _cluster/settings {"transient":{...exclude._name:"<节点>"}}` |
| 手工快照 / 策略 | `PUT _snapshot/<repo>/<snap>`、`PUT _slm/policy/<name>` |
| 看/取消长任务 | `GET _tasks`、`POST _tasks/<id>/_cancel` |
| 看 CPU 热点 | `_nodes/hot_threads?type=cpu` |

---

## 9. 🕳️ 常见坑速查

1. **把 `_cat` 输出喂给脚本**：列会随版本变、仅供人读；程序用 `_cluster/health` / `_nodes/stats`。
2. **`wait_for` 返回就当成功**：不看 `timed_out`，超时后其实没等到目标状态。
3. **对 write index 做 `_forcemerge`**：写被阻塞、磁盘打满；只合并只读历史索引。
4. **`exclude._name` 设了不取消**：节点回来后分片不迁回，容量浪费；且 `transient` 全量重启后丢失。
5. **先 `kill -9` 再重启**：跳过优雅停机，增加分片恢复与 translog 回放成本。
6. **恢复快照不检查版本/同名索引**：直接失败，或覆盖预期之外的数据。
7. **删中间增量快照**：破坏快照链的依赖关系，后续快照可能无法恢复。
8. **用 `elastic` 超级用户跑日常脚本**：违反最小权限；日常运维用专用角色 + API Key（见 [② 业务对接规范](/elasticsearch-business)）。

---

## 10. 🔀 dev / prod 差异

| 项 | dev（本机 / 单节点） | prod（自建集群） |
| :--- | :--- | :--- |
| 认证 | 可用开发模式简化 | 全程 HTTPS + 最小权限 API Key，凭据入密钥管理系统 |
| 副本数 | 0（单节点） | ≥1，跨节点/机架 |
| 分片迁移 | 无需考虑 | 先 `exclude` + 确认容量，再停节点 |
| 快照 | 可不做 | SLM 定时快照 + **定期恢复演练** |
| force_merge | 随意 | 仅只读历史索引、低峰、变更前审批 |
| 变更 | 直接执行 | 变更单 + 复核 + 后置验证 |

---

## 11. 📚 整理说明

- 本文示例 IP 为 RFC 1918 私有地址，API Key / 口令均为占位符；实际凭据从密钥管理系统读取，不写入文章、脚本与 shell 历史。
- 命令以 Elastic 8.x / 9.x 官方文档为主；各小版本的端点、参数名、默认值（如 hot threads 的 `type` 取值 `mem`/`memory`、SLM 的 Quartz 语法、快照版本兼容矩阵）**以随版本官方手册为准**。
- 写作前查证：Elastic 官方《Cluster health API》《Cat allocation API》《Nodes hot threads API》《Snapshot and restore》《Index settings》文档。
- 涉敏规则：不含真实公网 IP、真实主机名、明文口令、个人邮箱与手机号；代码块语言标记仅使用 VitePress 支持的高亮器（bash / text / json / yaml）。

> ➡️ 日常操作之外，该采集哪些指标、怎么定阈值告警？见 [④ 监控告警建设](/elasticsearch-alerting)。
