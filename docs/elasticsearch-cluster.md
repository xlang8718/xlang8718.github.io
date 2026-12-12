# ① Elasticsearch 集群部署与容量规划

> **本文是「Elasticsearch」运维系列的第 ① 篇**，讲版本与部署形态选型、节点角色规划、系统前置条件、集群引导与容量规划。Elasticsearch 从 8.x 起默认开启安全特性（首次启动自动生成 TLS 证书与 `elastic` 超级用户初始口令），9.x 沿用这一行为；7.x 及更早版本的「无认证裸集群」配置不能直接照搬到新版本。本文命令以 Elastic 官方安装 / 重要配置 / 节点角色文档为依据，**具体参数名、默认值与端口范围以随版本官方手册为准**。
>
> 参考：[Self-managed Elasticsearch installation](https://www.elastic.co/docs/deploy-manage/deploy/self-managed/installing-elasticsearch) · [Important Elasticsearch settings](https://www.elastic.co/docs/deploy-manage/deploy/self-managed/important-settings-configuration) · [Node settings](https://www.elastic.co/docs/reference/elasticsearch/configuration-reference/node-settings) · [Discovery and cluster formation settings](https://www.elastic.co/guide/en/elasticsearch/reference/master/modules-discovery-settings.html)
>
> 相关阅读：[② 业务对接规范](/elasticsearch-business) · [③ 日常操作](/elasticsearch-daily-ops) · [④ 监控告警](/elasticsearch-alerting) · [⑤ 故障处理](/elasticsearch-troubleshooting) · [⑥ 性能调优](/elasticsearch-tuning) · [⑦ 巡检预防](/elasticsearch-inspection)

---

## 1. 🧭 版本与部署形态选型

| 部署形态 | 适用 | 运维代价 |
| :--- | :--- | :--- |
| `.tar.gz` / `.zip` 归档包 | 需要自定义 JDK、目录布局或离线安装 | 系统参数、systemd、证书都要自己做 |
| `deb` / `rpm` 系统包 | **自建物理机 / 虚拟机的首选** | systemd 与目录布局官方已处理好 |
| Docker Compose | 开发测试、小规模 PoC | 生产需自行处理持久化、资源限制、滚动升级 |
| Elastic Cloud Hosted / ECK / ECE | 生产且希望托管化 | 减少自运维，但需评估合规与成本 |

> 💡 官方明确：生产环境建议给 Elasticsearch **独占主机或作为主机上的主服务**。自动 JVM 堆 sizing 等特性假定它是机器上唯一的高消耗应用；同机再跑一个重负载 Logstash 会互相干扰。

### 版本差异第一坑

| 事项 | 7.x 及更早 | 8.x / 9.x |
| :--- | :--- | :--- |
| 安全特性 | 默认关闭，需手工开启 xpack.security | **默认开启**，HTTP 层 TLS 自动配置 |
| 首次启动 | 直接 `curl localhost:9200` | 需在控制台保存 `elastic` 初始口令、用 enrollment token 加入节点 |
| 集群引导 | 生产模式同样要求显式 `cluster.initial_master_nodes` | 规则一致，但**引导完成后必须移除该配置** |
| 堆内存 | 常手工设 `Xms/Xmx` | 官方推荐**默认自动 sizing**，多数生产不需手工覆盖 |

> ⚠️ 不要在网上抄 `xpack.security.enabled: false` 的「快速启动」配置上生产；也不要把 7.x 的 `discovery.zen.*` 系列参数写进 8/9 的 `elasticsearch.yml`，它们早已被 `discovery.seed_hosts` 取代。

---

## 2. 🏗️ 节点角色与目标拓扑

### 2.1 角色速查

`node.roles` 一旦显式设置，节点**只承担列出的角色**。集群至少需要 `master` 角色，以及 `data`、`data_hot` 或 `data_content` 之一。

| 角色 | 职责 | 生产建议 |
| :--- | :--- | :--- |
| `master` | 集群元数据、索引创建/删除、节点 membership | 3 个专用主节点，跨机架/可用区 |
| `data` / `data_hot` / `data_warm` / `data_cold` / `data_frozen` | 存分片、执行数据读写；热温冷分层 | 数据节点与 master 分离 |
| `ingest` | ingest pipeline 预处理 | 有 pipeline / Fleet / Stack Monitoring 时必须保留 |
| `ml` | 异常检测等机器学习作业 | 大作业独立节点 |
| `transform` | transform 任务 | 使用 transforms 时必须保留 |
| `remote_cluster_client` | 跨集群搜索 / 跨集群复制 | CCS/CCR 场景需要 |
| `voting_only` | 只投票、不作为候选主节点 | 偶数容灾等特殊场景 |
| `[]` | 纯协调节点 | 高并发查询场景前置一层 |

> 📌 quorum 规则：master-eligible 节点必须**超过半数**才能选主。3 个可容忍 1 个故障，5 个可容忍 2 个；**不要用偶数个**，也不要把 3 个主节点全放同一机柜。

### 2.2 生产基线拓扑（示例地址）

```text
┌────────────── 专用 master 节点 ×3（仅 master 角色）──────────────┐
│ es-master-01.example.com:9300    es-master-02.example.com:9300    │
│ es-master-03.example.com:9300                                     │
└──────────────────────┬───────────────────────────────────────────┘
                       │ transport 9300（仅节点间）
┌──────────────────────┴────────────── 数据节点 ×3 ─────────────────┐
│ es-data-01/02/03.example.com  节点 HTTP 9200 面向客户端            │
│ data_hot; path.data 指向独立数据盘，禁止放在 $ES_HOME 下           │
└───────────────────────────────────────────────────────────────────┘
```

> 💡 小规模（≤6 节点）可以让 3 个节点同时承担 `master` + `data_hot` 降低成本，但要接受主节点与数据节点无法独立滚动的代价。本文示例采用**角色分离**的生产基线。

---

## 3. 🔧 系统前置条件（启动前必做）

| 项 | 要求 | 检查命令 |
| :--- | :--- | :--- |
| 文件系统 | `path.data` 使用本地盘，放在 `$ES_HOME` 之外 | `df -h /var/data/elasticsearch` |
| 内核参数 | `vm.max_map_count` 需满足官方 bootstrap check | `sysctl vm.max_map_count` |
| 文件描述符 | `nofile` 需满足官方 bootstrap check | `ulimit -n` |
| 线程数 | `nproc` 需满足官方 bootstrap check | `ulimit -u` |
| Swap | 生产建议禁用（避免 JVM 被换出） | `swapon --show` |
| 临时目录 | tar.gz 长跑时设 `ES_TMPDIR` 指向不被清理的私有目录 | `echo "$ES_TMPDIR"` |
| 时钟 | 各节点 NTP/chrony 同步，证书校验依赖时间正确 | `chronyc tracking` |
| 端口 | HTTP 9200 面向客户端；transport 9300 仅节点间互通 | `ss -lntp` |

```bash
# 以下为部署前检查骨架；具体阈值与设置方式以随版本官方手册为准
sudo sysctl -w vm.max_map_count=<按官方手册设置的值>
sudo sed -n 's/.*elasticsearch.*//p' /etc/security/limits.conf
ulimit -n
ulimit -u
sudo swapon --show
```

> ⚠️ **数据目录三条禁令**（官方原文）：不要手工修改 `path.data` 内容；**不要用文件系统拷贝代替快照备份**（没有受支持的恢复路径）；不要在 `path.data` 上跑病毒扫描。

### 开发模式 vs 生产模式

- `network.host` / `transport.host` 为回环地址 → **开发模式**，bootstrap check 失败只写日志警告。
- 绑定**非回环地址** → **生产模式**，bootstrap check 失败直接抛异常、节点无法启动。

> 📌 这个切换是很多「本机好好的、一上服务器就起不来」的根因：不是配置写错，是生产模式的检查真的拦住了你。

---

## 4. ⚙️ 关键配置清单

### 4.1 master-01 的 `elasticsearch.yml`（首次引导用）

```yaml
cluster.name: logging-prod
node.name: es-master-01
node.roles: [ master ]

network.host: 192.168.10.11
http.port: 9200
transport.port: 9300

path.data: /var/data/elasticsearch
path.logs: /var/log/elasticsearch

discovery.seed_hosts:
  - 192.168.10.11:9300
  - 192.168.10.12:9300
  - 192.168.10.13:9300

# 仅在全新集群的第一次引导时配置，且三台 master 的取值必须与各自 node.name 完全一致
cluster.initial_master_nodes:
  - es-master-01
  - es-master-02
  - es-master-03
```

### 4.2 master-02 / master-03

```yaml
cluster.name: logging-prod
node.name: es-master-02        # 第三台改为 es-master-03
node.roles: [ master ]
network.host: 192.168.10.12    # 第三台改为 192.168.10.13
path.data: /var/data/elasticsearch
path.logs: /var/log/elasticsearch
discovery.seed_hosts:
  - 192.168.10.11:9300
  - 192.168.10.12:9300
  - 192.168.10.13:9300
cluster.initial_master_nodes:
  - es-master-01
  - es-master-02
  - es-master-03
```

### 4.3 data 节点

```yaml
cluster.name: logging-prod
node.name: es-data-01          # 02 / 03 依次递增
node.roles: [ data_hot, data_content, ingest ]
network.host: 192.168.10.21
path.data: /var/data/elasticsearch
path.logs: /var/log/elasticsearch
discovery.seed_hosts:
  - 192.168.10.11:9300
  - 192.168.10.12:9300
  - 192.168.10.13:9300
# data 节点不是 master-eligible，绝不能配置 cluster.initial_master_nodes
```

> 🚨 **`cluster.initial_master_nodes` 的四条铁律**：只在全新集群首次引导时写；只在 master-eligible 节点上写；值必须与 `node.name` **逐字一致**（用 FQDN 就全用 FQDN）；**集群成形后立刻从所有节点配置中删除**，重启、扩容、全量重启时都不要再设。它和 `discovery.seed_hosts` 的区别：前者只在「第一次选主」时数票，后者是日常发现的种子地址列表。

---

## 5. 🚀 启动、加节点与验收

```bash
# 1) 以包安装为例（systemd）；以随版本官方手册为准
sudo systemctl daemon-reload
sudo systemctl enable --now elasticsearch
sudo journalctl -u elasticsearch -f --no-pager

# 2) 首节点启动后，在控制台/启动日志中获取 elastic 初始口令与 enrollment token
#    口令与 token 一律从密钥管理系统获取，不写入文章、脚本或聊天记录

# 3) 验证（8/9 默认 HTTPS + 基本认证，口令用环境变量传入，不落命令行历史）
export ELASTIC_PASSWORD='<请从密钥管理系统获取>'
curl --cacert /etc/elasticsearch/certs/http_ca.crt \
  -u "elastic:$ELASTIC_PASSWORD" https://192.168.10.11:9200

# 4) 集群健康与节点列表
curl --cacert /etc/elasticsearch/certs/http_ca.crt \
  -u "elastic:$ELASTIC_PASSWORD" \
  'https://192.168.10.11:9200/_cat/health?v'
curl --cacert /etc/elasticsearch/certs/http_ca.crt \
  -u "elastic:$ELASTIC_PASSWORD" \
  'https://192.168.10.11:9200/_cat/nodes?v&h=name,node.role,master,heap.percent,disk.used_percent'
```

**加入后续节点**：用首节点生成的 enrollment token 让新节点自动完成证书与安全配置；加入完成后，**回头修改所有节点（包括首节点）的 `discovery.seed_hosts`**，并移除 `cluster.initial_master_nodes`。首节点最初是按单节点引导的，往往没有 `seed_hosts`，这一步漏掉会造成重启后脑裂风险。

### 上线验收清单

| 检查项 | 通过标准 |
| :--- | :--- |
| `_cat/health` | `green`（或至少 primary 全分配、无 unassign.pri 的 yellow） |
| `_cat/nodes` | 节点数与角色符合设计，master 列只有一台带 `*` |
| `_cat/allocation` | 磁盘使用率均衡，无单节点超过水位线 |
| TLS / 认证 | 匿名访问 9200 被拒绝；客户端使用受信 CA 与最小权限账号 |
| 快照仓库 | 已注册并做过一次 restore 演练（见 ⑦） |
| 滚动重启 | 逐台重启后集群仍可用，无分片反复搬迁 |

---

## 6. 📐 容量规划：先算分片，再算磁盘

### 6.1 分片设计的四个维度

| 维度 | 估算方法 | 经验基线 |
| :--- | :--- | :--- |
| **主分片数** | 按单分片承载数据量与写入/查询并发反推 | 单个分片控制在合理体量，避免「一个索引几百个小分片」 |
| **磁盘** | `日增量 × 副本数 × 保留天数 × (1 + 段合并/索引余量)` | 长期保留 **30% 以上**空闲，避开 flood stage 水位线 |
| **堆内存** | 官方**默认自动 sizing** 基于角色与总内存 | 多数生产不手工覆盖；覆盖时按官方手册约束设置 Xms/Xmx 相等 |
| **文件描述符 / 线程** | 随分片数增长 | 按 bootstrap check 设置，别只改一半节点 |

> ⚠️ `index.number_of_shards` 默认是 **1**，且**只能在索引创建时确定，closed index 也不能改**。上线前拍错主分片数，后续只能 reindex 到新索引 + 别名切换，代价远高于事前压测。
>
> ⚠️ `index.number_of_replicas` 默认 **1**，是动态设置。官方明确警告：设为 0 可能在节点重启时短暂丢可用性、在数据损坏时永久丢数据。单节点开发集群可临时设 0，生产不要这么做。

### 6.2 索引命名与生命周期预留

```text
写入别名：  logs-app-<业务域>-write     → 指向当前 write index
查询别名：  logs-app-<业务域>-read      → 覆盖全部只读 + 当前索引
实体索引：  logs-app-<业务域>-000001    → 由 ILM rollover 递增
```

> 📌 业务侧只认别名，不认具体索引名——这是 rollover 与 ILM 能平滑工作的前提。别名与 ILM 策略的具体落地见 [② 业务对接规范](/elasticsearch-business)。

### 6.3 容量评审模板（可填写）

| 项目 | 填写 |
| :--- | :--- |
| 场景 / 业务域 | `<填写>` |
| 日增文档数与平均文档大小 | `<填写>` |
| 在线保留天数 / 冷数据保留天数 | `<填写>` |
| 峰值写入 EPS / 峰值查询 QPS | `<填写>` |
| 主分片数 × 副本数 | `<填写>`（创建后主分片不可改） |
| 单节点数据盘容量与 RAID 方案 | `<填写>` |
| master / data / ingest 节点数量 | `<填写>`（master 取奇数） |
| 快照仓库与 RPO/RTO | `<填写>` |

---

## 7. 🧱 dev / prod 差异与常见坑

| 项 | dev（本机 / 单节点） | prod（自建集群） |
| :--- | :--- | :--- |
| 安全 | 可用单节点开发模式 | TLS + 认证 + 最小权限账号，禁用匿名 |
| `discovery.type` | 可设 `single-node` 简化启动 | **不设**，用 seed_hosts + 显式引导 |
| 副本数 | `0`（单节点只能如此） | `≥1`，跨节点/机架分配 |
| bootstrap check | 失败仅告警 | 失败直接阻止启动 |
| 堆内存 | 默认即可 | 默认自动 sizing，必要时按手册覆盖 |
| 备份 | 可不做 | 必须配置 SLM 快照并定期演练恢复 |

**常见坑速查**

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 第二台节点一直加不进来 | 首节点没有 `discovery.seed_hosts`，或 9300 被防火墙拦 | 修正 seed 列表，放通 transport 端口 |
| 日志反复报 `master not discovered` | seed 地址写错、`node.name` 与引导名单不一致 | 逐字核对名称与地址 |
| 重启后 formation 相关警告/二次选主 | `cluster.initial_master_nodes` 没删 | 从所有节点移除后再滚动重启 |
| 索引 yellow 但读写入正常 | 副本数 > 可用数据节点数 | 加节点或按设计调整副本，不要盲目设 0 |
| 磁盘很快写满 | 分片数过多 + 段碎片 + 保留期过长 | 重新评估分片与 ILM 保留策略（见 ②、⑥） |
| `curl localhost:9200` 返回 401/SSL 错误 | 8/9 默认开启安全 | 用 `--cacert` + 用户名口令或 API Key |

---

## 8. 📚 整理说明

- 本文示例 IP 均为 RFC 1918 私有地址与 `example.com` 保留域名，账号口令一律为占位符；实际部署请从密钥管理系统读取凭据，不要写入配置仓库与聊天记录。
- 所有发行版差异（包管理器路径、systemd 单元名、证书目录、端口范围、bootstrap check 阈值、堆自动 sizing 的边界）**以随版本官方手册为准**；本文给的是部署框架与验收清单，不固化未经核实的取值。
- 写作前查证：Elastic 官方《Self-managed Elasticsearch installation》《Important Elasticsearch settings》《Node settings》《Discovery and cluster formation settings》《General index settings》与《Get a compact cluster health summary》文档。
- 涉敏规则：不写真实公网 IP、真实主机名、明文账号口令、个人邮箱/手机号；后续阶段文章沿用同一规则。

> ➡️ 集群起来之后，业务怎么建索引、怎么写数据、怎么保证写入可靠与可回滚？见 [② 业务对接规范](/elasticsearch-business)。
