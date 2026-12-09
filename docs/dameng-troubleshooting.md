# ⑤ 达梦 DM8 故障处理手册

> **本文是「达梦 DM8」运维系列的第 ⑤ 篇**，按「定界 → 取证 → 处置 → 验证」给排障路径。达梦是**主备 + 守护 + 监视器**的多角色系统，很多「数据库连不上」其实不是实例故障，而是归档失效、守护进程误判或强制接管引发的组分裂。依据达梦在线服务平台《数据守护集群》《性能诊断》《配置文件说明》官方手册。
>
> 参考：[数据守护集群](https://eco.dameng.com/document/dm/zh-cn/start/dm-cluster.html) · [DM8 性能诊断](https://eco.dameng.com/document/dm/zh-cn/ops/performance-diagnosis.html) · [DM8 配置文件说明](https://eco.dameng.com/document/dm/zh-cn/pm/configuration-description.html)
>
> 相关阅读：[① 集群部署与高可用架构](/dameng-cluster) · [② 业务对接规范](/dameng-business) · [③ 日常操作速查](/dameng-daily-ops) · [④ 监控告警建设](/dameng-alerting) · [⑥ 性能调优指南](/dameng-tuning) · [⑦ 巡检工作清单](/dameng-inspection)

---

## 1. 🧭 四步排障路径

```text
第 1 步 定界：是「连接问题」「实例问题」「集群问题」还是「SQL 问题」？
第 2 步 取证：先保存现场（视图输出、日志、守护状态），不要先重启
第 3 步 处置：按最小影响面操作，优先恢复服务，保留回滚路径
第 4 步 验证：应用连通性 + 主备归档 Valid + 数据一致性 + 复盘归档
```

> ⚠️ **第一条纪律：不要一上来就重启。** 重启会抹掉 `V$TRXWAIT`、`V$SESSIONS`、守护进程状态等第一现场，很多根因（长事务、锁链、归档失效）重启后变成「偶发」，无法归因。

---

## 2. 🔍 症状速查表

| 症状 | 优先怀疑 | 首个取证动作 |
| :--- | :--- | :--- |
| 应用连不上 | 端口/监听、连接数满、主备已切换、服务名配置 | `V$INSTANCE`、端口连通性、`dm_svc.conf` |
| 主库突然只读/挂起 | 归档目录满、磁盘满、日志无法切换 | `df -h`、`dmarch.ini` 目标状态 |
| 备库数据不更新 | 归档置 Invalid、MAL 链路断、重演线程异常 | 监视器 `show`、守护进程日志 |
| 业务大面积变慢 | 锁等待链、慢 SQL、统计信息过期、缓冲命中率下降 | `V$TRXWAIT`、`V$LONG_EXEC_SQLS` |
| 实例起不来 | 配置文件错误、控制文件/数据文件损坏、端口占用 | 前台 `dmserver` 输出、实例日志 |
| 出现两个主库 | **守护进程组分裂**（多为 Takeover Force 误用） | 监视器状态、各库 `MODE$` |
| 切换后应用仍报旧主 | 应用直连 IP 未走服务名 | 应用连接串、`dm_svc.conf` |

---

## 3. 🩺 场景一：连接失败

```bash
# 1) 网络与端口（示例地址，按现场替换）
ping -c 3 <DB_HOST>
ss -lntp | grep <PORT>

# 2) 前台启动看真实报错（不要直接 systemctl restart）
dmserver /dmdata/DAMENG/dm.ini
```

```sql
-- 3) 会话是否已打满
SELECT COUNT(*) FROM V$SESSIONS;
SELECT CLNT_IP, CLNT_VER, COUNT(*) FROM V$SESSIONS GROUP BY CLNT_IP, CLNT_VER;
SELECT NAME, VALUE FROM SYS.V$PARAMETER WHERE NAME LIKE 'MAX_SESSIONS%';
```

| 根因 | 处置 |
| :--- | :--- |
| 端口/防火墙 | 放通实例端口与 MAL 端口（两者都要） |
| 连接数满 | 先定位泄漏的 `CLNT_IP`，临时限制该应用连接池，评估调 `MAX_SESSIONS` |
| 主备已切换 | 应用若走 `dm_svc.conf` 服务名会自动重连；直连 IP 的必须改配置 |
| 驱动版本不匹配 | 按随版本官方驱动清单升级 JDBC/ODBC |
| 口令轮换未同步 | 配置中心下发，禁止把新口令贴进聊天工具 |

---

## 4. 🩺 场景二：主备同步异常（最高频也最危险）

官方明确的自动行为，排障时要能读懂：

```text
备库故障  → 守护进程自动把该实时归档置 Invalid，主库继续服务
备库恢复  → 守护进程通知主库发归档 REDO 做历史数据同步
同步完成  → 归档状态改回 Valid
原主恢复  → 若备库已接管，原主库被自动改为 Standby 重新加入
```

**取证清单：**

```text
1. 监视器 show / tip：实例角色、守护状态、归档状态、OGUID
2. 各机 dmwatcher 日志：故障认定时间点、INST_ERROR_TIME(默认 15s) 是否触发
3. dmmal.ini 端口连通性：MAL_HOST / MAL_PORT / MAL_DW_PORT
4. dmarch.ini：ARCH_DEST 是否互配、ARCH_TYPE 是否正确
5. 备库重演进度：是否存在持续扩大的差距
6. 磁盘：归档目录与数据目录使用率
```

| 现象 | 根因 | 处置 |
| :--- | :--- | :--- |
| 归档长期 Invalid | 备库进程/主机未恢复、MAL 不通 | 先修链路与实例，等自动历史同步完成，勿手工改状态 |
| 归档目录满 | 备份策略失效或突发大事务 | 按策略先备份归档再清理，**禁止 rm 正在使用的归档** |
| 主备角色频繁抖动 | 网络丢包、监视器与守护进程心跳不稳 | 查网络与 `INST_ERROR_TIME`，避免过短的故障认定时限 |
| 重演差距扩大 | 备库 CPU/IO 不足或大事务风暴 | 保障备库资源，必要时评估读写分离流量摘除 |

> 📌 官方提醒：实时归档只保证「备库收到 RLOG_PKG」，**不保证已重演完成**。所以「归档 Valid」与「数据完全一致」不是同义语，切换决策要结合重演进度。

---

## 5. 🩺 场景三：守护进程组分裂（P0）

**典型成因**：`Takeover Force` 在主备数据不一致（归档非 Valid）时执行。

| 阶段 | 动作 |
| :--- | :--- |
| 立即 | 冻结所有写入类变更，禁止两个主库同时接收业务写入 |
| 取证 | 保存各库 `MODE$`、归档状态、切换前后监视器日志、备份时间戳 |
| 定级 | 按数据风险走 P0 流程，通知业务与数据管理方 |
| 处置 | **由 DBA 依据官方手册与厂商支持确定合并/重建方案**，不要凭博客自行强开 |
| 验证 | 数据一致性比对 + 归档 Valid + 应用回归 |
| 复盘 | 把「Force 必须双人复核归档 Valid」写入变更规范（见 ③） |

> ⚠️ 这是本系列**唯一建议直接联系厂商支持**的场景：涉及双主写入后的数据合并，任何自创操作都可能扩大损失。

---

## 6. 🩺 场景四：性能突降与锁阻塞

```sql
-- 阻塞链
SELECT * FROM V$TRXWAIT;
SELECT COUNT(*) FROM V$TRX;
SELECT COUNT(*) FROM V$SESSIONS;

-- 慢 SQL（前提 ENABLE_MONITOR=1）
SELECT SQL_ID, SQL_TEXT, EXEC_TIME/1000 AS EXEC_SEC, FINISH_TIME, N_RUNS
  FROM V$LONG_EXEC_SQLS ORDER BY EXEC_TIME DESC;

-- 现场基线（官方性能诊断标准收集项）
SELECT * FROM V$VERSION;
SELECT * FROM V$MEM_POOL;
```

| 根因 | 证据 | 处置 |
| :--- | :--- | :--- |
| 长事务锁链 | `V$TRXWAIT` 有行、事务数持续不降 | 定位源头会话，评估结束事务（谨慎 `KILL`），应用侧修事务边界 |
| 统计信息过期 | 导入数据后执行计划突变 | `DBMS_STATS` 重新收集（见 ⑥） |
| 索引失效/隐式转换 | 计划出现全表扫描 | 改 SQL / 建合适索引，别先调参数 |
| 归档/磁盘满 | `df -h` 接近 100% | 备份清理归档，扩容数据目录 |
| 备库被读流量打满 | 读写分离权重过高 | 临时把只读流量切回主库 |

> 📌 处置顺序：**先 SQL / 锁 / 事务，最后才是参数**。官方性能诊断也是「系统资源 → 动态视图 → 跟踪日志 → AWR」的递进路径，一上来调 `dm.ini` 往往掩盖真实根因。

---

## 7. 🩺 场景五：实例启动失败

```bash
# 前台启动，直接读报错
dmserver /dmdata/DAMENG/dm.ini
# 检查配置与端口占用
ss -lntp | grep <PORT>
# 检查空间与权限
df -h /dmdata /dmarch
ls -l /dmdata/DAMENG
```

| 报错方向 | 排查点 |
| :--- | :--- |
| 配置文件解析失败 | `dm.ini` / `dmmal.ini` / `dmarch.ini` 语法、路径、编码 |
| 控制文件/数据文件异常 | 最近一次备份、是否有未完成还原、是否需要介质恢复 |
| 端口被占 | 是否有残留 `dmserver` 进程，勿直接 kill -9 |
| 权限/属主 | 安装用户（如 dmdba）对数据目录的读写权限 |
| DSC 特有 | DCR 磁盘、`DMDCR_SEQNO` 重复、DMCSS/DMASM 未先启动 |

---

## 8. 📋 故障处置模板（可直接填）

```text
【故障编号】INC-<ID>
【发现时间 / 来源】监控告警 / 业务报障
【影响范围】实例名 / 角色 / 业务系统 / 读写是否受影响
【第 1 步 定界】连接 / 实例 / 集群 / SQL  —— 判断依据：
【第 2 步 取证】
  - V$INSTANCE / V$SESSIONS / V$TRX / V$TRXWAIT / V$LONG_EXEC_SQLS 输出：
  - 监视器 show / tip 输出（角色、归档状态、OGUID）：
  - 实例日志 / dmwatcher 日志 / dmmonitor 日志关键片段：
  - OS：df -h / iostat / 内存 / 网络丢包：
【第 3 步 处置】执行命令与时间线（逐条记录，含回滚方案）：
【第 4 步 验证】
  - 应用连通性：
  - 主备角色与归档 Valid：
  - 数据一致性比对结果：
  - 最近一次备份时间与可用性：
【根因 / 改进项】
【是否涉及 Takeover Force / 组分裂】是 / 否（是则必须 P0 复盘）
```

---

## 9. ⚠️ 常见坑

| 坑 | 正确做法 |
| :--- | :--- |
| 先重启再查原因 | 先保存视图与日志现场 |
| 把归档 Valid 当作数据完全一致 | 结合 Redo 重演进度判断 |
| Takeover Force 当通用切换命令 | 仅 Takeover 失败 + 归档 Valid + 双人复核时使用 |
| 备库维护不设告警静默 | 静默需变更单 + 自动到期 |
| 直接删归档目录文件 | 先备份，按策略清理，避开正在使用的归档 |
| 读写分离下做「写后读」 | 强制走主库（见 ②） |
| 忽略 MAL 端口 | 实例端口与 MAL 端口都要放通 |

---

## 10. 📚 官方依据与边界

- 归档 Valid/Invalid 自动转换、备库接管与强制接管风险、DMDSC 控制节点、组分裂提示：达梦在线服务平台《数据守护集群》。
- 现场收集项、动态视图、慢 SQL 与 AWR/SQL 日志：《DM8 性能诊断》。
- `INST_ERROR_TIME`（默认 15 秒）、`INST_RECOVER_TIME`（默认 60 秒）、`INST_AUTO_RESTART`（默认 0）：《DM8 配置文件说明》。
- 视图字段、系统过程签名、日志文件名格式随版本演进，以随版本交付的官方手册为准；本文地址与账号均为占位符。
