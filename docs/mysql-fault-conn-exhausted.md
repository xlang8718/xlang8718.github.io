# MySQL 故障专项：Too many connections 连 DBA 都登不进去

> **本文是「MySQL 典型故障专项」第 4 篇**，也是 [⑤ 故障处理手册](/mysql-troubleshooting) 的单场景深化。前三篇讲 MDL 锁、隐式转换、主从静默漂移；本文讲一类「实例还活着、但谁也连不上」的故障：**连接数打满**。
>
> 官方依据：dev.mysql.com《MySQL 8.0 Reference Manual》7.1.12 连接管理章节（*Connection Interfaces* / *Administrative Connection Management* / *Connection Volume Management*）、7.1.8 *Server System Variables*（`max_connections`、`admin_address`、`admin_port`、`create_admin_listener_thread`、`wait_timeout`）。事故形态取自公开技术复盘里反复出现的典型案例（应用发版覆盖连接池配置 → 大量 Sleep 连接 → `ERROR 1040` → 连运维都登不进去），**参数语义与权限要求一律以官方手册为准**。
>
> 相关阅读：[① 主从部署与高可用](/mysql-cluster) · [② 业务对接规范](/mysql-business) · [③ 日常操作速查](/mysql-daily-ops) · [④ 监控告警建设](/mysql-alerting) · [⑤ 故障处理手册](/mysql-troubleshooting) · [⑥ 性能调优指南](/mysql-tuning) · [⑦ 巡检工作清单](/mysql-inspection)

---

## 1. 🎬 故障现场：CPU 很低，业务全挂

```text
T+0     业务发版，某应用实例的连接池配置被覆盖为「每实例上限 200」
        18 个实例 × 200 = 3600，远超服务端 max_connections = 2000
T+3min  应用日志每秒数百条 ERROR 1040 (HY000): Too many connections
        监控：Threads_connected ≈ 2000，Threads_running 只有个位数
        CPU 20%、磁盘 IO 正常 —— 不是算力问题，是「连不上」
T+5min  DBA 用 mysql 客户端登录，同样报 1040；想 SET GLOBAL 都没会话可用
T+12min 只能停掉一台应用实例「腾」出连接，才登进去排查
T+40min 定位：82% 的连接处于 Sleep，最长空闲几百秒，连接池泄漏
```

最迷惑人的地方：**数据库进程健康、慢查询没有、锁等待没有，只是「门口挤满了人」**。很多人第一反应是 `SET GLOBAL max_connections = 5000`，这能临时通，但把内存账推到了下一次 OOM。

> ⚠️ **先留证再动手**：连接满时先抓 `SHOW GLOBAL STATUS` 的关键计数器、`SHOW FULL PROCESSLIST`（能连上的话）、应用侧连接池指标与 error log 片段。**不要第一时间重启实例**——重启清空现场，且如果配置文件里 `max_connections` 没改，起来后半小时原样再犯。

---

## 2. 🔬 机理：连接数上限与「一条保留的管理连接」

官方 *Connection Volume Management* 的核心事实：

- `max_connections` 是**全局动态变量**，默认 **151**，控制普通连接接口上允许的同时连接数。达到上限后，新的普通连接被拒绝并返回 `ERROR 1040`。
- 服务端**始终为拥有 `CONNECTION_ADMIN` 权限（或已弃用的 `SUPER`）的用户保留一条额外管理连接**，用于执行管理操作。注意是「一条」，且是权限门槛，不是任何账号都行。
- 自 **MySQL 8.0.14** 起，还可启用**独立的管理网络接口**：启动时设置 `admin_address` 才会启用；`admin_port` 默认 **33062**；该接口上的连接**不受 `max_connections` 限制**，但**只允许拥有 `SERVICE_CONNECTION_ADMIN` 权限的用户**连接。
- `create_admin_listener_thread` 默认 **OFF**（管理接口连接由主接口的 manager 线程一并处理）；设为 ON 才有独立监听线程。
- 管理接口有独立的 TLS 参数族（`admin_tls_xxx` / `admin_ssl_xxx`，8.0.21 起）；`admin_address` 只允许**单个地址**，不支持通配符。

### 为什么「连接池泄漏」才是根因

每个连接都要占用线程级 buffer（`sort_buffer_size`、`join_buffer_size`、`read_buffer_size` 等），**这些不是全局共享的**。所以：

```text
连接数暴涨 → 内存被线性吃掉 → 调大 max_connections 只是把上限推高
          → 全部活跃时 OOM 比 Too many connections 更难处理
```

而大量 `Sleep` 连接的来源通常不是「并发真的高」，而是：应用连接池 `maximumPoolSize` 配置错误、`maxLifetime` 大于服务端 `wait_timeout`（默认 **28800 秒 / 8 小时**）、事务未提交后连接不归还、连接未正确 close。

---

## 3. 🧭 分清四个数字

| 指标 | 含义 | 怎么看 |
| :--- | :--- | :--- |
| `max_connections` | 普通接口上限（默认 151） | `SHOW VARIABLES LIKE 'max_connections'` |
| `Threads_connected` | 当前已建立连接数 | `SHOW GLOBAL STATUS LIKE 'Threads_connected'` |
| `Max_used_connections` | 启动以来峰值 | `SHOW GLOBAL STATUS LIKE 'Max_used_connections'` |
| `Connection_errors_max_connections` | 因打满被拒的累计次数 | `SHOW GLOBAL STATUS LIKE 'Connection_errors_max_connections'` |

> 第四个计数器是**最该做告警**的一个：它只增不减，能证明「确实发生过打满」，而不是靠应用日志猜。

---

## 4. 🔎 取证：连不进去时怎么拿现场

### 4.1 首选：管理端口（提前配置才有用）

```bash
# 检查是否已启用（该参数是静态的，必须写配置文件并重启才生效）
grep -E 'admin_address|admin_port|create_admin_listener_thread' /etc/my.cnf

# 应急登录：必须走 TCP，且账号要有 SERVICE_CONNECTION_ADMIN
mysql --protocol=TCP --host=127.0.0.1 --port=33062 -u <DBA_USER> -p
```

> ⚠️ 公开复盘里最常见的「配了 admin_port 却登不进去」原因有两个：一是用 `-S /path/mysql.sock -P 33062` 走 socket 连接，`-P` 被忽略；二是账号只有普通权限，没有 `SERVICE_CONNECTION_ADMIN`。

### 4.2 次选：保留的那一条管理连接

用有 `CONNECTION_ADMIN` 的账号直连主接口，抢那唯一一条保留连接。抢到后第一件事是**导出快照**，不要急着改参数：

```sql
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW GLOBAL STATUS LIKE 'Connection_errors_max_connections';
SELECT USER, SUBSTRING_INDEX(HOST, ':', 1) AS client_ip, COUNT(*) AS c
FROM information_schema.PROCESSLIST
GROUP BY USER, client_ip ORDER BY c DESC;
SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, LEFT(INFO, 120)
FROM information_schema.PROCESSLIST WHERE COMMAND = 'Sleep' ORDER BY TIME DESC LIMIT 30;
```

### 4.3 完全连不上时：从 OS 侧取证

```bash
ss -antp | grep ':3306' | awk '{print $1, $4, $5, $6}' | sort | uniq -c | sort -nr | head
# 配合应用侧发布记录、连接池指标、error log 时间戳做交叉验证
```

---

## 5. 🛠️ 处置 SOP：先止血，再治本

| 步骤 | 动作 | 风险 |
| :--- | :--- | :--- |
| ① 留证 | 导出状态计数器、按来源 IP 聚合的连接数、Sleep TopN、error log | 无 |
| ② 止血 A | 停掉/摘除**连接占用最多且刚发过版**的应用实例，腾出连接 | 需确认容量冗余 |
| ③ 止血 B | 临时 `SET GLOBAL max_connections = <合理值>`（动态生效，重启丢失） | 必须先算内存账 |
| ④ 止血 C | 临时 `SET GLOBAL wait_timeout = 60` 让空闲连接被主动踢掉 | 会踢掉长连接业务，需评估 |
| ⑤ 清理 | 对确认泄漏的 Sleep 连接执行 `KILL <ID>` | 治标，连接池会立刻再建 |
| ⑥ 治本 | 修连接池：`maximumPoolSize` 总和 + 运维预留 ≤ `max_connections`；`maxLifetime` < 服务端 `wait_timeout`；事务及时提交、连接归还 | 需应用发版 |
| ⑦ 固化 | 把合理的 `max_connections` 与 `wait_timeout` 写回配置文件，避免重启回退 | 静态参数部分需重启 |
| ⑧ 验证 | 观察 `Threads_connected` 回落、`Connection_errors_max_connections` 不再增长、业务错误率归零 | — |

### 内存账怎么算（不能省）

```text
可用内存 = 物理内存 - OS/其他进程 - shared_buffers 类全局内存
单连接成本 ≈ 线程级 buffer 之和 + 会话上下文（活跃大排序时更高）
max_connections ≤ 可用内存 / 单连接成本
```

官方与社区都强调：**`max_connections` 不是越大越好**。8GB 机器设成 3000，等于给自己埋 OOM 的雷。

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod |
| :--- | :--- | :--- |
| `max_connections` | 可保持默认，便于**主动复现** 1040 | 按「连接池上限之和 + 约 20% 运维预留」设定，并留告警余量 |
| 管理接口 | 建议就启用 `admin_address=127.0.0.1`，练熟应急登录 | **必须提前启用**并限制在回环/运维网段，账号单独授权 `SERVICE_CONNECTION_ADMIN` |
| 调参方式 | 随便试 `SET GLOBAL`，重启即失效 | 动态止血 + 配置文件固化，变更走窗口 |
| 连接池 | 单实例即可暴露泄漏 | 多实例要**汇总**所有实例上限，别按单实例估 |

---

## 7. 📋 可填处置模板

```text
【事件】Too many connections / ERROR 1040
时间：<YYYY-MM-DD HH:MM>  影响：<业务线 / 错误率 / 持续时间>
证据：
  Threads_connected = <> / max_connections = <>
  Connection_errors_max_connections 增量 = <>
  按来源聚合 TopN：<IP 占位> -> <连接数>
  Sleep 最长空闲 = <> s；刚发版应用 = <>
止血：
  [ ] 摘除 <实例>（腾出 <> 连接）
  [ ] SET GLOBAL max_connections = <>（内存账：<可用内存>/<单连接成本>）
  [ ] SET GLOBAL wait_timeout = <>；KILL 泄漏连接 <> 条
治本：
  [ ] 连接池 maximumPoolSize = <>，实例数 = <>，合计 = <>
  [ ] maxLifetime = <> < wait_timeout = <>
  [ ] 配置文件固化 + 重启窗口 <YYYY-MM-DD HH:MM>
验证：
  [ ] Threads_connected 回落至 <>
  [ ] Connection_errors_max_connections 停止增长
  [ ] 业务 1040 归零、无 OOM 告警
```

---

## 8. ⚠️ 常见坑

1. **`-S socket -P 33062` 想连管理端口**——`-P` 对 socket 连接无效，必须 `--protocol=TCP`。
2. **用普通账号连管理端口**——官方明确只允许 `SERVICE_CONNECTION_ADMIN`，权限不足照样 1040。
3. **`admin_address` 配 `0.0.0.0`**——官方只允许单个地址且不支持通配符，暴露管理接口等于开后门。
4. **以为 `admin_port` 能 `SET GLOBAL` 开**——`admin_address` 是启动期静态参数，不重启不生效；事故当下再来配已经来不及。
5. **只调大 `max_connections` 不修连接池**——连接数会在几分钟内再次打满，且内存风险更高。
6. **`KILL` 当成修复**——连接池会立即补新连接，必须先改应用侧配置。
7. **重启前忘改配置文件**——`SET GLOBAL` 的动态值重启丢失，回到 151 或旧值。
8. **忽略云托管规格限制**——部分托管实例的连接上限随规格绑定，控制台不允许的部分调大也无效。

---

## 9. 📚 官方依据与版本边界

| 结论 | 官方出处 | 边界 |
| :--- | :--- | :--- |
| `max_connections` 默认 151、动态全局 | 7.1.8 *Server System Variables* | 发行版（Percona / MariaDB / GreatSQL）默认值可能不同 |
| 保留一条管理连接给 `CONNECTION_ADMIN` / `SUPER` | *Connection Volume Management* | `SUPER` 已弃用，8.0 起用动态权限 |
| 8.0.14 起 `admin_address` + `admin_port`（默认 33062） | 7.1.12.2 *Administrative Connection Management* | 5.7 无独立管理接口；8.0.21 起有独立 `admin_tls_xxx` 参数 |
| 管理接口连接数不受 `max_connections` 限制，但需 `SERVICE_CONNECTION_ADMIN` | 同上 | 是「不受限制」，不是「无权限校验」 |
| `create_admin_listener_thread` 默认 OFF | 同上 | 需启动期设置 |
| `wait_timeout` 默认 28800 秒 | 7.1.8 | `interactive_timeout` 对交互式会话另算 |

> 本文所有命令中的主机、账号、口令均用占位符表示；口令一律从环境变量或密钥管理系统注入，禁止写入配置文件与文章。文中「Sleep 占比 82%」「18 个实例」等为公开复盘中的典型形态描述，用于还原场景，不代表固定阈值；具体参数与默认值请以实际使用的 MySQL 版本官方手册核对。
