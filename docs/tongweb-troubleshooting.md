# ⑤ TongWeb 故障处理手册

> **本文是「中间件 / TongWeb」运维系列的第 ⑤ 篇**，聚焦生产环境高频故障的"快速定位 + 标准处置"：启动失败、控制台不可达、应用 404/500、OOM、线程池打满、集群节点失联等。目标是用一套固定的排障路径把平均恢复时间（MTTR）压下来。
>
> 相关阅读：[③ 日常操作速查](/tongweb-daily-ops) · [④ 监控告警建设](/tongweb-alerting) · [⑥ 性能调优指南](/tongweb-tuning)

---

## 1. 🧭 排障总路径：先现象、再分层、后深挖

TongWeb 一个故障往往表现为多层叠加：负载均衡 → 实例进程 → JVM → 应用。推荐按固定四步走，避免上来就乱改配置：

1. **定现象**：谁报错？全部用户还是个别？控制台坏还是应用坏？是突然坏还是发布后坏？
2. **看进程与端口**：实例进程活着吗？9060 / 8080（按实际端口）在监听吗？
3. **看日志定层**：`server.log` / `access.log` / GC 日志，判断是 JVM 层、容器层还是应用层。
4. **深挖证据**：线程 dump、堆 dump、网络连通性，再做处置。

> ⚠️ 处置顺序原则：**先保业务**（切流、重启实例），再保现场（dump 后再动配置）。重启前务必先抓 `jstack` / `jmap`，否则现场全丢。

## 2. 📋 高频故障速查表

| 现象 | 高概率原因 | 首查动作 |
| :--- | :--- | :--- |
| 实例启动失败 | 端口被占、JDK 版本不符、License 过期、内存参数超物理上限 | `ss -lntp` 看端口 + `server.log` 启动段 |
| 控制台 9060 打不开 | heimdall 未启动 / Agent 未启动 / 防火墙 | `ss -lntp \| grep 9060`、`curl` 本机自测 |
| 应用 404 | 未部署成功、上下文路径不对、虚拟主机不匹配 | 控制台看应用状态 + `server.log` 部署段 |
| 应用 500 / 频繁报错 | 应用异常、JDBC 连接池耗尽、依赖服务不通 | `server.log` 按 Exception 关键字检索 |
| 访问卡死、响应极慢 | 线程池打满、慢 SQL、Full GC 频繁 | `jstack` 看线程状态 + GC 日志 |
| 内存持续上涨后崩溃 | 堆泄漏 / 元空间泄漏 / 大对象 | `jmap -histo` 对比 + 堆 dump 分析 |
| 集群节点失联 | Agent(7070) 未启动、节点防火墙、主机资源耗尽 | 管理节点 ping/端口探测 + 目标机 Agent 日志 |
| Session 频繁丢失 | 会话复制未配、负载策略为轮询无粘滞 | 检查 TDG / 会话复制配置与 LB 策略 |
| 上传大文件失败 | POST 大小限制、连接器超时 | 检查连接器 `max-post-size` 类参数 |

## 3. 🔌 第一层：进程与端口级故障

### 3.1 实例启动失败

```bash
# 1. 看端口是否被占用（最常见：上次进程没死干净，残留监听）
ss -lntp | grep -E '8080|9060'

# 2. 有残留进程先确认再清理（勿用 kill -9 直接怼，先抓证据）
ps -ef | grep -i tongweb | grep -v grep

# 3. 确认 JDK：TongWeb 7 一般要求 JDK 1.8，版本不符会在启动日志里直接报错
java -version

# 4. 看启动日志的最关键报错段
tail -n 100 ${TongWeb_HOME}/logs/server.log
```

高频根因与处置：

| 根因 | 日志特征 | 处置 |
| :--- | :--- | :--- |
| 端口占用 | `Address already in use` | 找到占用进程处理；实例侧改端口或等待旧进程退出 |
| JDK 不符 | `Unsupported major.minor version` / `UnsupportedClassVersionError` | 换配置的 JDK（`bin/setenv.sh` 指定 `JAVA_HOME`） |
| License 问题 | `license expired` / `license invalid` | 更新 License 文件后重启；到期前纳入巡检 |
| 内存超限 | `Cannot allocate memory` / 启动即 OOM-Killed | 核对 `-Xmx` 与物理内存；容器环境核对 cgroup 限额 |

> ⚠️ **License 到期是国产中间件最常见的"集体瘫痪"原因**：所有实例同一天起不来，先查 License 再怀疑别的。把 License 有效期放进 ⑦ 巡检清单。

### 3.2 管理控制台（9060）不可达

```bash
# 1. 管理进程 heimdall 是否存活
ps -ef | grep -i heimdall | grep -v grep

# 2. 端口监听
ss -lntp | grep 9060

# 3. 本机自测，排除网络/防火墙问题
curl -I http://127.0.0.1:9060/console

# 4. 远程不通则查防火墙（管理节点上执行）
firewall-cmd --list-ports
```

- **heimdall 进程消失**：看管理节点自身日志找退出原因，多为内存不足被 OOM Killer 杀掉（`dmesg | grep -i kill` 验证）。
- **本机通、远程不通**：防火墙或安全组未放行 9060，放行后复查。
- **控制台能开但登录失败**：确认管理口令（占位，见官方安装手册）未变更；连续失败锁定可等待解锁或重启 heimdall。

## 4. 📝 第二层：日志定位法

TongWeb 的日志集中在 `${TongWeb_HOME}/logs/` 下，排障三件套：

| 日志 | 用途 | 查法 |
| :--- | :--- | :--- |
| `server.log` | 实例启动/部署/运行错误的主日志 | 按 `ERROR`、`Exception`、`OutOfMemory` 过滤 |
| `access.log` | 请求级访问记录（状态码、耗时） | 统计 5xx 占比、找出慢请求 |
| GC 日志 | JVM 回收行为，判断是否 Full GC 频繁 | 结合 `-Xlog:gc*`（JDK8 用 `-XX:+PrintGCDetails`）输出 |

```bash
# 最近的 ERROR 及上下文（-A3 看堆栈开头）
grep -n -A 3 "ERROR" ${TongWeb_HOME}/logs/server.log | tail -50

# 统计 access.log 中 5xx 比例（示例格式，按实际日志格式调整列号）
awk '{print $9}' ${TongWeb_HOME}/logs/access.log | grep -c "^5"

# 找最耗时的请求（示例：按耗时列排序取 Top10）
awk '{print $NF, $7}' ${TongWeb_HOME}/logs/access.log | sort -rn | head -10
```

> 📌 不同版本的日志文件名与格式有差异，以本环境实际文件为准；接入了 ④ 篇的监控采集后，日志关键字告警能把"人翻日志"变成"告警找人"。

## 5. 🧵 第三层：JVM 级故障（卡死、OOM、Full GC）

### 5.1 应用卡死：先抓线程 dump 再判断

```bash
# 找到实例进程号
ps -ef | grep -i tongweb | grep -v grep

# 连续抓 3 次 jstack（间隔 5s），对比线程状态是否不变
jstack <pid> > /tmp/stack_$(date +%s).txt
sleep 5 && jstack <pid> > /tmp/stack_2.txt

# 快速统计线程状态分布
grep "java.lang.Thread.State" /tmp/stack_*.txt | sort | uniq -c
```

判读要点：

- **大量 `BLOCKED` 且争抢同一把锁** → 线上锁竞争，找 synchronized/锁对象，业务侧评估锁粒度。
- **大量 `WAITING` 在连接池获取上**（如 `await` 在 DataSource）→ JDBC 连接池耗尽，见 5.3。
- **线程数逼近上限**（默认几百）→ 线程池打满，看 `server.log` 是否有 `thread pool exhausted` 类记录，调优见 ⑥ 篇 Little's Law 计算。

### 5.2 内存故障：OOM 与泄漏

```bash
# 堆概览（堆使用/上限，快速判断是否真到顶）
jstat -gcutil <pid> 1000 5

# Top 对象直方图（先轻量后重量）
jmap -histo <pid> | head -20

# 需要深挖时才导堆转储（会暂停进程数秒，业务低峰执行）
jmap -dump:format=b,file=/tmp/tw_heap_$(date +%m%d).hprof <pid>
```

处置路径：

| 现象 | 判断 | 处置 |
| :--- | :--- | :--- |
| OOM: Java heap space | 堆不够或泄漏 | 先查 dump 里最大对象；无泄漏则调大 `-Xmx`（`bin/setenv.sh`） |
| OOM: Metaspace | 动态类生成过多（热部署、脚本引擎） | 调大 `-XX:MaxMetaspaceSize`，减少频繁 redeploy |
| OOM: unable to create native thread | 线程数超系统/进程限制 | 降线程池上限；`ulimit -u` 与容器进程数限额核对 |
| OOM 后进程被系统杀 | 容器/cgroup 内存不足 | 堆上限留出元空间与线程栈余量，≤ 容器限额的 75% |

> ⚠️ **生产务必预配 `-XX:+HeapDumpOnOutOfMemoryError -XX:HeapDumpPath=...`**，OOM 是瞬时现场，事后无法重现；参数修改都落在 `bin/setenv.sh` 统一管理，不要散落在启动脚本里。

### 5.3 JDBC 连接池耗尽

特征：应用日志大量 `wait timeout` / `connection is not available` 类报错，jstack 里线程都在等池子。

```bash
# 数据库侧确认连接数是否触顶（以 MySQL 为例）
# mysql -h192.168.0.210 -u<监控账号> -p -e "show processlist" | wc -l
```

处置：确认是否有慢 SQL 占住连接不还 → 应用侧修复归还逻辑；确属容量不足则调大连接池上限（配合数据库 `max_connections` 预算，详见 ⑥ 篇连接池参数表）。

## 6. 🖥️ 第四层：集群与网络级故障

### 6.1 集群节点失联

```bash
# 管理节点上先探测目标节点的 Agent 端口
curl -sk --connect-timeout 3 https://192.168.0.209:7070/ -o /dev/null -w '%{http_code}\n'

# 目标节点上看 Agent 进程与日志
ps -ef | grep -i agent | grep -v grep
tail -n 100 <Agent 目录>/logs/*.log
```

| 根因 | 特征 | 处置 |
| :--- | :--- | :--- |
| Agent 未启动 | 7070 不监听 | 节点机重启 Agent 后在控制台重新纳管 |
| 防火墙/安全组 | 本机通、跨机不通 | 放行 7070/19090（文件接收端口同样要走） |
| 主机资源耗尽 | 节点 CPU/磁盘/fd 打满 | 先处理资源，再看 Agent 日志的退出原因 |
| 主机名/IP 变更 | 纳管主机一直超时 | 核对控制台主机记录与实际网络标识，必要时删除重建纳管 |

### 6.2 负载均衡侧的"集体 502"

若前端是 THS/Nginx：先确认是**单实例坏**还是**全部坏**——单实例坏则下线该节点保持业务，全部坏则大概率是应用/JVM/数据库公共依赖故障，回到 5 章排查。排障时用 curl 绕过 LB 直打各实例，快速切分责任面：

```bash
for ip in 192.168.0.208 192.168.0.209; do
  echo "== $ip =="; curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' \
    --connect-timeout 3 http://$ip:8080/<应用上下文>/health
done
```

## 7. 🧰 标准处置模板（值班直接抄）

### 故障处置记录模板

```text
【时间】开始 / 恢复时间（精确到分钟）
【现象】监控告警内容 + 用户反馈（影响面：全部/部分）
【定位】现象 → 分层检查结论（进程/端口/日志/JVM/网络 哪一层）
【证据】关键日志片段、jstack/jmap 文件路径、命令输出
【处置】临时动作（重启/切流/回滚）+ 根治动作（配置/代码变更单号）
【遗留】未闭环事项与责任人、复盘结论（是否需要更新本手册）
```

### 回滚与恢复清单

```bash
# 1. 应用回滚：控制台对应用执行停止 → 卸载旧版本 → 部署上一版本包
./commandstool.sh --host=<管理节点IP> --port=9060 --model=app \
  --action=deploy --appname=<应用名> --path=<上一版本包路径>

# 2. 实例恢复：确认无残留进程后前台启动观察（生产稳定后再转后台托管）
./startserver.sh

# 3. 配置类变更必须先备份再改
cp bin/setenv.sh bin/setenv.sh.bak.$(date +%m%d)
```

> ⚠️ **dev 与 prod 差异**：dev 可以前台启动、随意改参数快速验证；prod 必须 systemd/守护方式托管、参数变更走变更单、重启窗口避开业务高峰、动配置前先备份并留回滚记录。

## 8. ✅ 故障闭环检查

- [ ] 现象、根因、处置三要素齐全，记录按第 7 章模板归档
- [ ] 同类故障是否有监控指标/告警规则（没有则补到 ④ 篇的告警清单）
- [ ] 是否需要更新本文速查表（新故障类型补充一行）
- [ ] 根治动作是否进了变更/发版流程，临时手段（重启/切流）不能替代根治
