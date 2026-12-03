# ④ TongWeb 监控告警建设

> **本文是「中间件 / TongWeb」运维系列的第 ④ 篇**，聚焦集群和业务跑起来之后"如何看得见、报得准"。给出一套可落地的指标清单、JMX / 命令行 / 日志采集方式、分级告警规则与 Grafana 大盘思路。🔔
>
> 相关阅读：[① 集群部署实战](/tongweb-cluster) · [③ 日常操作速查](/tongweb-daily-ops) · [RocketMQ 监控告警](/rocketmq-alerting)

---

## 1. 🧭 先建立四层监控视角

TongWeb 是 Java EE 应用服务器，一个请求要穿过"主机 → JVM → 容器 → 应用"四层。排障时只有逐层看，才能把现象（如"接口变慢"）定位到根因（如"JDBC 连接池耗尽"）。

| 层级 | 监控对象 | 典型手段 |
| :--- | :--- | :--- |
| 基础设施层 | CPU、内存、磁盘、网络、文件句柄 | node_exporter / 系统命令 |
| JVM 层 | 堆内存、GC、线程、类加载 | JMX / jstat |
| 容器层 | Web 容器线程池、连接器、JDBC 连接池 | 控制台 / JMX |
| 应用层 | 应用日志、访问日志、慢请求、业务指标 | 日志采集 / 埋点 |

> 📌 本文所有 IP 均为文档示例地址（192.168.x），账号口令均为占位符。不同 TongWeb 版本的指标路径与 MBean 名称可能有差异，**以随版本官方手册为准**。

---

## 2. 📊 关键指标清单

### 容器层（TongWeb 特有，最核心）

| 指标 | 含义 | 关注点 |
| :--- | :--- | :--- |
| Web 容器活动线程数 | 当前处理请求的线程 | 持续接近最大值 → 请求排队 |
| 线程池排队任务数 | 等待线程的任务 | 非 0 且增长是拥塞信号 |
| JDBC 连接池活跃连接数 | 正在使用的数据库连接 | 接近最大值 → 连接泄漏风险 |
| JDBC 连接池等待数 | 等待获取连接的线程 | 长时间非 0 通常是泄漏 |
| HTTP 连接器当前连接数 | 活跃 Socket 连接 | 突增可能是攻击或流量洪峰 |
| 请求数与平均响应时间 | 吞吐量与 RT | RT 升高先查线程池和 GC |

### JVM 层

| 指标 | 含义 | 关注点 |
| :--- | :--- | :--- |
| 堆内存使用率 | Heap 占用 | 持续高位且 Full GC 后不降 → 泄漏 |
| Young / Full GC 次数与耗时 | GC 压力 | Full GC 频繁导致 RT 抖动 |
| 线程数 | JVM 总线程 | 异常增长排查线程泄漏 |
| 类加载数 | 已加载 class 数 | 持续上涨警惕动态代理滥用 |

### 系统层

| 指标 | 含义 | 关注点 |
| :--- | :--- | :--- |
| CPU 使用率 | 用户态 / 内核态 / iowait | iowait 高查磁盘与日志同步写 |
| 磁盘使用率 | 日志与临时目录所在盘 | >70% 预警，>85% 告警 |
| 文件句柄 open files | 已打开 fd | 接近 `ulimit -n` 会报 Too many open files |

---

## 3. 🔌 JMX 采集接入

JMX 是采集 JVM 与容器指标的标准通道。生产推荐用 **JMX Exporter + Prometheus** 的方式，把指标拉取到监控平台，而不是临时连 jconsole。

### 3.1 开启 JMX 远程（实例 JVM 参数）

在实例的 JVM 启动参数中加入（示例端口 9010，按实际规划调整）：

```text
-Dcom.sun.management.jmxremote
-Dcom.sun.management.jmxremote.port=9010
-Dcom.sun.management.jmxremote.rmi.port=9010
-Dcom.sun.management.jmxremote.authenticate=true
-Dcom.sun.management.jmxremote.ssl=false
-Djava.rmi.server.hostname=192.168.10.11
-Dcom.sun.management.jmxremote.password.file=/opt/tongweb/conf/jmx.password
-Dcom.sun.management.jmxremote.access.file=/opt/tongweb/conf/jmx.access
```

> ⚠️ `-Djava.rmi.server.hostname` 必须是监控端能连通的实例地址，写 `127.0.0.1` 会导致远程连不上。JMX 端口不要直接对公网开放，用防火墙限制来源。

密码与权限文件（**口令用占位符，真实值请向管理员获取**）：

```text
# jmx.access
monitorUser readonly
adminUser readwrite

# jmx.password
monitorUser <your-jmx-password>
adminUser <your-jmx-password>
```

> ⚠️ `jmx.password` 文件权限必须是 `600` 且属主为运行 TongWeb 的用户，否则 JVM 启动会报 "password file permissions are too open"。

### 3.2 JMX Exporter 暴露 Prometheus 指标

用 Java Agent 方式，在实例启动参数加一行：

```text
-javaagent:/opt/exporter/jmx_prometheus_javaagent.jar=9100:/opt/exporter/tongweb.yml
```

`tongweb.yml` 采集规则示例（按实际 MBean 调整）：

```yaml
lowercaseOutputName: true
rules:
  - pattern: 'java.lang<type=Memory><HeapMemoryUsage>used'
    name: tongweb_jvm_heap_used_bytes
  - pattern: 'java.lang<type=Threading><>ThreadCount'
    name: tongweb_jvm_threads
  - pattern: 'java.lang<type=GarbageCollector, name=(.*)><>CollectionCount'
    name: tongweb_jvm_gc_count
    labels:
      gc: "$1"
```

Prometheus 抓取配置：

```yaml
scrape_configs:
  - job_name: 'tongweb'
    static_configs:
      - targets: ['192.168.10.11:9100', '192.168.10.12:9100']
```

### 3.3 常用 PromQL（用 text 记录，避免高亮器告警）

```text
# 堆内存使用率（示例）
tongweb_jvm_heap_used_bytes / tongweb_jvm_heap_max_bytes

# Full GC 速率（5 分钟）
rate(tongweb_jvm_gc_count{gc=~".*Old.*|.*Full.*"}[5m])

# JVM 线程数
tongweb_jvm_threads
```

---

## 4. 🛠️ 控制台与命令行监控

不是所有环境都允许接 JMX Exporter，先掌握 TongWeb 自带的观测手段。

### 4.1 控制台监控（最直观）

管理节点控制台 → 监控项，可查看：节点/实例状态、JVM 内存与线程、Web 容器线程池、JDBC 连接池、应用会话数。适合日常巡检与临时排障。

### 4.2 命令行诊断脚本

```bash
cd "${TongWeb_HOME}/bin"

# 运行时状态诊断（采集线程、连接、资源快照）
./dft.sh

# 线程快照：排查卡顿、死锁、线程堆积
./thread-profiler.sh

# 版本确认（升级/对账前先确认）
./version.sh

# 进程与端口
ps -ef | grep -i tongweb | grep -v grep
ss -lntp | grep -E '9060|8080'
```

### 4.3 JVM 原生工具

```bash
# 查看 GC 概况（每秒一次，共 5 次）
jstat -gcutil <pid> 1000 5

# 导出线程栈（排查死锁/卡顿）
jstack -l <pid> > /tmp/tongweb-threads.txt

# 导出堆转储（排查内存泄漏，注意会 STW）
jmap -dump:format=b,file=/tmp/tongweb-heap.hprof <pid>
```

> ⚠️ `jmap -dump` 会触发 Full GC 且暂停服务，生产只在低峰或已从节点摘流后执行。

---

## 5. 📝 日志监控

| 日志文件 | 用途 | 关注关键字 |
| :--- | :--- | :--- |
| `logs/server.log` | 运行主日志 | `ERROR` / `Exception` / `OutOfMemory` |
| `logs/access.log` | 访问日志 | 5xx 状态码、慢请求 |
| `logs/` 下 GC 日志 | GC 明细 | `Full GC` 频率与耗时 |

```bash
# 近 5 分钟 ERROR 计数（示例）
grep -c "ERROR" "${TongWeb_HOME}/logs/server.log"

# 5xx 状态码统计
awk '{print $9}' "${TongWeb_HOME}/logs/access.log" | grep '^5' | sort | uniq -c

# 实时监控主日志
tail -f "${TongWeb_HOME}/logs/server.log"
```

访问日志字段位置因配置而异，`awk` 列号请按实际格式调整；更稳妥的做法是用 Filebeat / Fluent Bit 采集后结构化解析。

---

## 6. 🚨 告警规则与阈值表

按严重程度分三级，明确通知方式与响应时效：

| 级别 | 场景 | 阈值示例 | 通知方式 | 响应时效 |
| :--- | :--- | :--- | :--- | :--- |
| **P0 严重** | 实例全部宕机、OOM、磁盘写满、集群不可用 | 进程消失 / 磁盘>90% / OOM 日志 | 电话 + 短信 + 群 | 15 分钟内 |
| **P1 重要** | 线程池耗尽、连接池等待、5xx 飙高、Full GC 频繁 | 排队数>0 且持续 5min / 5xx>1% | 群 + 短信 | 30 分钟内 |
| **P2 提醒** | 磁盘接近阈值、RT 升高、线程数异常增长 | 磁盘>70% / RT 基线 +50% | 群消息 | 2 小时内 |

> ⚠️ 阈值是初始值，需根据业务实际流量运行一段时间后校准。GC、线程数建议用"持续 N 分钟"而非瞬时值，避免抖动误报。

告警抑制建议：实例宕机时会连带触发"线程池、连接数、RT"等一堆告警，应配置抑制规则，只报根因告警。

---

## 7. 📈 Grafana 大盘设计

建议一屏四类面板：

1. **健康总览**：实例存活数、集群状态、P0/P1 告警计数。
2. **JVM**：堆内存曲线、GC 次数与耗时、线程数。
3. **容器**：Web 线程池活跃/排队、JDBC 连接池活跃/等待、连接器连接数。
4. **业务**：QPS、平均 RT、5xx 比率、慢请求 Top。

面板按实例加 `instance` 标签下拉筛选，排障时可快速下钻到单实例。

---

## 8. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| jconsole 连不上 JMX | `rmi.server.hostname` 写错或防火墙拦截 | 填实例可达 IP，放通 9010 端口 |
| JMX 启动报权限过宽 | `jmx.password` 权限非 600 | `chmod 600` 并修正属主 |
| 指标全是 0 或缺失 | MBean 路径与模板不匹配 | 用 jconsole 核对真实 ObjectName 再改 yml |
| `jmap` 导致服务卡顿 | 堆转储触发 STW | 摘流后低峰执行，或改用 JFR |
| 告警刷屏 | 阈值未抑制、瞬时抖动 | 加"持续时长"条件与告警抑制 |
| 访问日志 awk 列错位 | 日志格式与假设不符 | 用日志采集工具结构化解析 |

---

## 9. 🏷️ dev / prod 建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| JMX | 可关闭认证、开放本地端口便于调试 | 开启认证 + SSL，防火墙限制来源 |
| 指标采集 | jconsole 临时看 | JMX Exporter + Prometheus 常驻 |
| 日志级别 | DEBUG 便于排查 | INFO，按需临时调 DEBUG 后恢复 |
| 堆转储 | 随时 dump | 摘流低峰执行，转储文件及时清理 |
| 告警通知 | 仅群消息 | 分级：P0 电话、P1 短信、P2 群 |
| 口令 | 占位符 | 密钥管理 / 环境变量注入，禁止明文入库 |

---

## 🔜 下一步

- ⑤ 故障处理手册：按现象索引排查
- ⑥ 性能调优指南：线程池、连接器、JVM
- ⑦ 巡检工作清单：日 / 周 / 月检项

> 官方手册参考：TongWeb《服务配置指南》《监控与诊断》。本文命令与参数以 TongWeb 7/8 常见版本为准，不同版本可能存在差异，**以随版本手册为准**。文中 IP 均为文档示例地址，账号口令均为占位符。
