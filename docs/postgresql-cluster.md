# ① PostgreSQL 集群部署与高可用选型

> **本文是「PostgreSQL」运维系列的第 ① 篇**，讲版本线、实例初始化、物理流复制、同步复制与高可用形态选型。PostgreSQL 的大版本每年发布一次、每个大版本支持 5 年，部署前先按官方版本策略核对当前支持范围，避免踩到已 EOL 的版本。依据 postgresql.org 官方文档（High Availability / Continuous Archiving / Streaming Replication / pg_basebackup）。
>
> 参考：[High Availability, Load Balancing, and Replication](https://www.postgresql.org/docs/current/high-availability.html) · [Log-Shipping Standby Servers](https://www.postgresql.org/docs/current/warm-standby.html) · [pg_basebackup](https://www.postgresql.org/docs/current/app-pgbasebackup.html) · [Versioning Policy](https://www.postgresql.org/support/versioning/)
>
> 相关阅读：[② 业务对接规范](/postgresql-business) · [③ 日常操作速查](/postgresql-daily-ops) · [④ 监控告警建设](/postgresql-alerting) · [⑤ 故障处理手册](/postgresql-troubleshooting) · [⑥ 性能调优指南](/postgresql-tuning) · [⑦ 巡检工作清单](/postgresql-inspection)

---

## 1. 🧭 版本线与支持策略（先看这一节）

PostgreSQL 采用「每年一个大版本 + 每两个月左右一个小版本」的节奏，**每个大版本自首发起支持 5 年**。新建集群务必选仍在支持期内的版本，并始终运行该大版本的最新小版本。

| 大版本 | 首发 | 支持状态（以官网为准） | 建议 |
| :--- | :--- | :--- | :--- |
| 14 | 2021-09 | 已于 2026-11 停止支持 | ❌ 仅存量，尽快规划升级 |
| 15 | 2022-10 | 支持中 | ✅ 存量可用 |
| 16 | 2023-09 | 支持中 | ✅ 可用 |
| 17 | 2024-09 | 支持中 | ✅ 可用 |
| 18 | 2025-09 | 支持中 | ✅ 新建可评估 |
| 19 | 2026-11 | 支持中（最新） | ✅ 新建优先评估 |

> ⚠️ **具体版本号、首发/终止日期与最新小版本以 postgresql.org 官方 Versioning / Release 页面为准**，上表仅示意节奏，不要固化到脚本里。大版本升级需要 `pg_upgrade` 或 dump/reload（数据目录不向后兼容）；小版本升级只需替换二进制并重启，无需 dump。

**术语约定**：主库 = primary（可读写）；备库 = standby（只读，持续回放 WAL）；WAL = Write-Ahead Log（预写日志，复制与恢复的基石）。

---

## 2. ⚖️ 高可用形态选型

| 形态 | 解决什么 | 不解决什么 | 适用 |
| :--- | :--- | :--- | :--- |
| 单实例 | 简单、成本低 | 任何高可用、灾备 | ❌ 仅 dev / 测试 |
| **流复制 + 手动/脚本切换** | 数据副本、灾备、读写分离基础 | 自动故障转移、脑裂防护 | ✅ 中小生产基线 |
| **流复制 + Patroni/Repmgr + 仲裁** | 自动选主、脑裂防护、配置编排 | 跨地域强一致、分布式事务 | ✅ 核心生产推荐 |
| 逻辑复制 | 选择性复制、跨版本升级、双活写入（谨慎） | 全局一致、DDL 自动同步 | 数据分发/迁移场景 |
| 共享存储 / 分布式（Citus 等） | 水平扩展、大写入量 | 运维复杂度、成本 | 特定规模场景 |

> 📌 **物理流复制默认异步**：主库已提交但尚未传到备库的事务，在主库宕机切换后会丢。要求更低 RPO 时评估**同步复制**（见第 5 节），并配合仲裁组件防止脑裂。**不要只做「主备复制」就当成高可用**——自动选主、故障判定与脑裂防护是另一层能力。

---

## 3. ⚙️ 实例初始化与核心参数基线

### 3.1 初始化与启动

```bash
# 以专用系统用户初始化数据目录（版本/路径按实际替换）
su - postgres -c "initdb -D /var/lib/pgsql/data --locale=C.UTF-8 -E UTF8 --auth-local=peer --auth-host=scram-sha-256"

# 启动 / 停止 / 重载
su - postgres -c "pg_ctl -D /var/lib/pgsql/data -l /var/log/pgsql.log start"
su - postgres -c "pg_ctl -D /var/lib/pgsql/data reload"
```

### 3.2 主库 `postgresql.conf` 关键项

```ini
# —— 身份与监听 ——
listen_addresses = '10.0.0.11'        # 示例：RFC1918 私有地址，按实际替换
port = 5432
max_connections = 200                 # 结合连接池评估，勿盲目加大

# —— WAL 与复制（物理复制基础）——
wal_level = replica                   # replica 支持流复制；logical 才支持逻辑复制
max_wal_senders = 10                  # >= 备库数 + 备份连接
wal_keep_size = 1024MB                # 备库断连时保留的 WAL 下限
max_replication_slots = 10

# —— 归档（PITR / 断连兜底，生产强烈建议开启）——
archive_mode = on
archive_command = 'test ! -f /path/to/archive/%f && cp %p /path/to/archive/%f'

# —— 同步复制（可选，见第 5 节）——
# synchronous_standby_names = 'ANY 1 (pgstandby1, pgstandby2)'
```

> ⚠️ 参数名、默认值与取值范围随版本变化（如旧版 `wal_keep_segments` 已由 `wal_keep_size` 取代），**一律以随版本官方手册为准**。改完用 `pg_ctl reload` 或 `SELECT pg_reload_conf();` 使其生效，部分参数需重启。

### 3.3 `pg_hba.conf` 放通复制连接

```text
# TYPE  DATABASE        USER            ADDRESS         METHOD
local   all             all                             peer
host    all             all             127.0.0.1/32    scram-sha-256
# 复制用户走 replication 伪库；地址用 RFC5737 文档示例段
host    replication     repluser        192.0.2.0/24    scram-sha-256
```

---

## 4. 🔁 物理流复制部署步骤（生产基线）

### 4.1 主库创建复制角色

```sql
-- 复制用户只需 REPLICATION 权限，不给超级用户
CREATE ROLE repluser WITH REPLICATION LOGIN PASSWORD '<repl_password>';
```

### 4.2 从主库拉取基础备份（备库上执行）

```bash
# -R 自动写 standby.signal 与 primary_conninfo；-X stream 边备份边流式传 WAL
# --slot 使用复制槽，避免备库断连期间 WAL 被回收
pg_basebackup -h 10.0.0.11 -p 5432 -U repluser \
  -D /var/lib/pgsql/data \
  -X stream -R -P --slot=standby1 \
  --waldir=/var/lib/pgsql/pg_wal

# 若无 -R，需手工确保数据目录存在 standby.signal，并在 postgresql.auto.conf 配：
# primary_conninfo = 'host=10.0.0.11 port=5432 user=repluser password=<repl_password> application_name=pgstandby1'
```

> 📌 `-R`（`--write-recovery-conf`）会创建 `standby.signal` 并把连接串追加到 `postgresql.auto.conf`；**备库进入 standby 模式的标志是数据目录里存在 `standby.signal` 文件**（旧版 `recovery.conf` 已在 PG12 起取消）。连接串里的口令建议放进 `~/.pgpass` 或外部密钥管理，避免明文散落在配置文件。

### 4.3 启动备库并确认复制正常

```bash
su - postgres -c "pg_ctl -D /var/lib/pgsql/data start"
```

```sql
-- 主库查看流复制状态：state=streaming 且 sent/flush 位置接近即为正常
SELECT client_addr, application_name, state, sent_lsn, write_lsn, flush_lsn, replay_lsn
FROM pg_stat_replication;

-- 备库查看是否已处于恢复模式
SELECT pg_is_in_recovery();          -- 备库应为 t
```

### 4.4 复制槽的取舍

| 项 | 收益 | 风险 |
| :--- | :--- | :--- |
| 使用复制槽 | 备库断连期间 WAL 不被回收，恢复后能续传 | 备库长期离线会导致主库 WAL 无限堆积、磁盘打满 |
| 不使用复制槽 | 无堆积风险 | 断连过久 WAL 被回收，备库需重做基础备份 |

> ⚠️ 复制槽是「双刃剑」：必须为 `pg_replication_slots.active` 与 WAL 增长配置告警（见 ④）。备库确认永久下线时，**及时在主库 `SELECT pg_drop_replication_slot('standby1');`**，否则主库迟早被 WAL 撑爆。

---

## 5. 🧪 同步复制与一致性语义

流复制默认异步；开启同步复制后，事务提交要等待同步备库确认，RPO 趋近 0，但延迟取决于主备往返时延（RTT）。

```ini
# 主库：指定同步备库（application_name 与备库 primary_conninfo 中一致）
synchronous_standby_names = 'ANY 1 (pgstandby1, pgstandby2)'
synchronous_commit = on              # 默认
```

| `synchronous_commit` | 提交等待到什么程度 |  durability | 适用 |
| :--- | :--- | :--- | :--- |
| `on` | 主库 + 同步备库 WAL 刷盘 | 高（2-safe） | 金融/交易核心 |
| `remote_write` | 备库收到并写到 OS（未刷盘） | 中（group-1-safe） | 折中，降低延迟 |
| `remote_apply` | 备库已回放、查询可见 | 最高且读写分离可因果一致 | 强一致读场景 |
| `off` / `local` | 仅本地（不同步备库） | 低 | 非关键、追求吞吐 |

> ⚠️ `synchronous_commit` 可由单个事务/用户覆盖，应用可按事务重要性设置；`remote_apply` 虽然读一致性最好，但会显著增加提交延迟。同步备库全部不可用时，**主库的写事务会卡住等待**——务必配合「至少 1 个同步备库 + 多个候选」与超时/降级预案，别把可用性全押在一台备库上。

---

## 6. 🔀 逻辑复制（用途与边界）

物理复制是「整库块级」复制；逻辑复制按表、按发布/订阅复制 DML，适合选择性同步、跨大版本升级、双活数据分发。

```sql
-- 发布端（源库）
ALTER SYSTEM SET wal_level = logical;    -- 需重启
CREATE PUBLICATION pub_order FOR TABLE public.orders, public.order_items;

-- 订阅端（目标库）
CREATE SUBSCRIPTION sub_order
  CONNECTION 'host=203.0.113.10 port=5432 dbname=orderdb user=repluser password=<repl_password>'
  PUBLICATION pub_order;
```

> ⚠️ **逻辑复制不会自动同步 DDL、序列、大对象与权限**：新增表需 `ALTER PUBLICATION ... ADD TABLE` 并在订阅端 `ALTER SUBSCRIPTION ... REFRESH PUBLICATION`。冲突（如两端同时写同一行）需业务层规避。字段名/参数与限制随版本演进，一律以随版本官方手册为准。

---

## 7. 🚀 故障切换与回切

```bash
# 备库提升为新主库（确认旧主库已彻底宕机，避免脑裂）
su - postgres -c "pg_ctl -D /var/lib/pgsql/data promote"
# 或 SQL：SELECT pg_promote();
```

```bash
# 原主库修复后，作为新备库重新加入前用 pg_rewind 追平时间线
# （需开启 wal_log_hints 或初始化时启用 data checksums）
pg_rewind --target-pgdata=/var/lib/pgsql/data \
  --source-server='host=<new-primary-host> port=5432 user=repluser password=<repl_password>'
```

> ⚠️ **切换铁律**：先确认旧主库不会再接受写入（停机/隔离）再 promote，否则两个主库同时写 = 脑裂 + 数据分叉。`pg_rewind` 要求源库时间线分叉后仍在运行，且目标库干净关闭；不满足时只能用基础备份重建。手工切换风险高，生产建议用 Patroni/Repmgr 等工具编排并引入 etcd 等仲裁。

---

## 8. 🧰 dev / prod 建议

| 项 | dev / 测试 | prod |
| :--- | :--- | :--- |
| 实例数 | 单实例即可 | 至少 1 主 1 备 + 仲裁 |
| 复制方式 | 异步 | 按 RPO 选同步/异步，关键库用同步 |
| 归档 | 可关 | 必须开启，定期做恢复演练 |
| 口令 | 可简单 | 强口令 + `.pgpass`/密钥管理 + scram-sha-256 |
| 复制槽 | 可不用 | 用则配 WAL 堆积告警，下线即删槽 |
| 切换 | 手动 | 工具编排 + 演练 + 明确回切流程 |

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 备库起不来、日志找不到 `recovery.conf` | PG12+ 改用 `standby.signal` | 创建 `standby.signal`，连接串写入 `postgresql.auto.conf` |
| 备库一直 `streaming` 但延迟涨 | 备库性能不足 / 大事务 / 网络 | 查 `pg_stat_replication` 与系统负载，优化慢查询 |
| 主库 WAL 目录暴涨 | 复制槽未使用却长期离线，或槽未删 | 检查 `pg_replication_slots.active`，删掉废弃槽 |
| 同步复制下写事务卡住 | 同步备库全部不可用 | 增加候选备库、设置超时与降级预案 |
| `pg_basebackup` 报权限不足 | 用户无 REPLICATION 权限 / `pg_hba.conf` 未放通 | 授予 REPLICATION 并放通 `replication` 伪库 |
| promote 后双主写 | 旧主库未隔离 | 立即停旧主库，按第 7 节重建或 `pg_rewind` |

---

## 10. 📋 上线验收清单

- [ ] 版本在官方支持期内，已打最新小版本
- [ ] `wal_level` / `max_wal_senders` / `archive_mode` 配置正确并生效
- [ ] 备库 `pg_is_in_recovery()` 为 t，`pg_stat_replication` 状态 streaming
- [ ] 归档目录可写，已验证一次基础备份可恢复
- [ ] 同步复制（如启用）延迟与降级预案已验证
- [ ] 复制槽与 WAL 增长告警已配置（见 ④）
- [ ] 切换/回切流程已演练，明确「先隔离旧主库」
- [ ] 口令不落明文配置，`.pgpass` 权限 600

---

## 📚 参考来源与整理说明

- 官方文档：postgresql.org 的 *High Availability / Continuous Archiving and Point-in-Time Recovery / Log-Shipping and Streaming Replication / pg_basebackup / Versioning Policy*（访问日期：2026-12-19）。
- 所有版本号、参数名、默认值、命令选项、状态字段**以随版本官方手册为准**；本文命令示例基于当前主流大版本，旧版本存在差异时请对照对应版本文档。
- 文中 IP 均为 RFC5737（192.0.2.x / 203.0.113.x）与 RFC1918（10.x）文档示例地址，主机名为占位符，口令统一用 `<...>` 占位，不含任何真实环境信息。
- 本系列 ⑦ 尚在整理，相关条目先以纯文本列出，待对应文章生成后再补为站内链接。
