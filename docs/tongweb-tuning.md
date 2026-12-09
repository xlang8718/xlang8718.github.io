# ⑥ TongWeb 性能调优指南

> **本文是「中间件 / TongWeb」运维系列的第 ⑥ 篇**，聚焦集群与业务跑稳之后"如何调得快、调得稳"。按「先测量、后调优、再验证」的闭环，分层给出 JVM、Web 容器线程池、HTTP 连接器、JDBC 连接池的调优参数、计算思路与常见坑。⚙️
>
> 相关阅读：[③ 日常操作速查](/tongweb-daily-ops) · [④ 监控告警建设](/tongweb-alerting) · [RocketMQ 性能调优](/rocketmq-tuning)

---

## 1. 🧭 调优总览：四层模型与三条铁律

TongWeb 是 Java EE 应用服务器，一次请求要穿过"OS → JVM → Web 容器 → 数据源/后端"。调优就是逐层消除瓶颈，而不是凭感觉改参数。

| 层级 | 调优对象 | 核心手段 | 典型瓶颈信号 |
| :--- | :--- | :--- | :--- |
| OS 层 | CPU / 内存 / 磁盘 / 网络 / 文件句柄 | 内核参数、`ulimit`、swap | iowait 高、上下文切换高 |
| JVM 层 | 堆、GC、元空间、直接内存 | `-Xms/-Xmx`、GC 策略 | Full GC 频繁、STW 长 |
| 容器层 | Web 线程池、连接器、会话 | 线程数、连接数、队列 | 线程排队、连接耗尽 |
| 数据层 | JDBC 连接池、慢 SQL | 连接数、超时、SQL 索引 | 连接等待、RT 高 |

> **三条铁律**：① 没有基线不调优——先用 ④ 监控篇建立指标基线；② 一次只改一个变量——否则无法归因；③ 改完必压测验证——用数据证明变好，而不是"感觉快了"。

> 📌 本文所有 IP 均为文档示例地址（192.168.x），账号口令均为占位符。TongWeb 不同版本的配置项名称与路径可能有差异，**以随版本官方手册为准**。

---

## 2. 📊 调优前：先定位瓶颈在哪一层

调之前先用监控数据回答"慢在哪"。下表把现象映射到根因层：

| 现象 | 先看的指标 | 指向层 | 典型根因 |
| :--- | :--- | :--- | :--- |
| 整体 RT 高但 CPU 不高 | 线程池排队、JDBC 等待数 | 容器 / 数据层 | 线程或连接不够、下游慢 |
| CPU 持续 90%+ | GC 耗时、线程栈 | JVM / 代码 | GC 抖动、死循环、算法 |
| 周期性卡顿 | Full GC 频率与耗时 | JVM | 堆过小、内存泄漏 |
| 并发上不去 | 活动线程数、最大连接数 | 容器层 | 线程/连接数触顶 |
| 偶发超时 | iowait、慢 SQL、磁盘 | OS / 数据层 | 磁盘慢、SQL 无索引 |

```bash
# 定位三板斧：CPU、GC、线程（PID 用实际 TongWeb 进程号）
top -H -p <pid>                       # 看哪个线程吃 CPU
jstat -gcutil <pid> 1000 10           # 看 GC 频率与耗时
jstack -l <pid> > /tmp/tw-threads.txt # 看线程在等什么
```

> ⚠️ 把线程 ID 从 `top` 的十进制转成十六进制（`printf '%x\n' <tid>`），再在 `jstack` 结果里搜索 `nid=0x...`，就能定位吃 CPU 的具体线程栈。

---

## 3. ☕ JVM 调优（收益最大、风险也最高）

### 3.1 堆内存：Xms 与 Xmx 设为相等

生产建议把 `-Xms` 与 `-Xmx` 设为**相同值**，避免堆动态扩容带来的 GC 抖动。经验：堆 = 单次请求平均内存 × 峰值并发 × 安全系数（1.5~2），再结合物理内存（一般不超过 70%）。

```text
# 示例：8C16G 机器，堆 8G（约物理内存一半），写入 JVM 启动参数
-Xms8g -Xmx8g
```

### 3.2 GC 策略：JDK 8 推荐 G1

TongWeb 7 通常配 JDK 8，大堆（>4G）推荐 **G1**，用"目标停顿时间"代替"年轻代大小"来调：

```text
-XX:+UseG1GC
-XX:MaxGCPauseMillis=200          # 目标最大停顿，G1 会自适应
-XX:InitiatingHeapOccupancyPercent=45   # 触发并发标记的堆占用阈值
```

> ⚠️ `-XX:MaxGCPauseMillis` 是"目标"不是"保证"，设得过小（如 20ms）会让 G1 频繁回收、反而降低吞吐。优先 100~300ms 区间压测取优。

### 3.3 元空间、直接内存与必要开关

```text
-XX:MetaspaceSize=512m
-XX:MaxMetaspaceSize=1024m         # 防止类加载泄漏耗尽本机内存
-XX:MaxDirectMemorySize=2g         # NIO/native 直接内存上限
-XX:+HeapDumpOnOutOfMemoryError    # OOM 时自动转储，便于事后分析
-XX:HeapDumpPath=/data/tw-dump
-Dfile.encoding=UTF-8              # 统一编码，避免中文乱码
```

> ⚠️ JDK 7 用 `-XX:PermSize` / `-XX:MaxPermSize`，JDK 8 起改为 Metaspace，**参数写错会直接启动失败**。先 `java -version` 确认版本。

### 3.4 参数落位

在 TongWeb 实例的 JVM 参数配置文件（如 `bin/setenv.sh` 或控制台「JVM 参数」项）中加入上述参数，重启实例生效。

```bash
# 验证参数是否生效
jinfo -flags <pid> | grep -E 'Xms|Xmx|UseG1GC|MaxGCPauseMillis'
```

---

## 4. 🧵 Web 容器线程池调优（TongWeb 特有、最核心）

线程池决定"同时能处理多少请求"。线程太少→请求排队；太多→上下文切换、内存暴涨。

### 4.1 关键参数

| 参数 | 含义 | 调优思路 |
| :--- | :--- | :--- |
| `maxThreads` | 最大工作线程数 | 上限，压测找拐点；IO 密集型可高，CPU 密集型≈核数×1~2 |
| `minSpareThreads` | 最小空闲线程 | 保持一批热线程，应对突发流量，一般 50~100 |
| `maxQueueSize` / `acceptCount` | 排队队列长度 | 不宜过大，排队过长等于变相超时；配合快速失败 |
| `maxIdleTime` | 空闲线程回收时间 | 毫秒，避免长期占用资源 |

### 4.2 计算思路

别拍脑袋设 500。用 **Little's Law** 估算：并发线程数 ≈ 峰值 QPS × 平均响应时间（秒）。例如峰值 800 QPS、RT 0.2s，则需 ≈160 线程，再留 30% 余量取 200~220。最终以压测拐点为准。

### 4.3 配置示例

在控制台「Web 容器配置 → 线程池」修改，或对应 `conf/server.xml` 的节点（不同版本节点名略有差异）：

```xml
<Executor name="twThreadPool"
          namePrefix="TW-exec-"
          maxThreads="220"
          minSpareThreads="60"
          maxIdleTime="60000"
          maxQueueSize="200" />
```

```xml
<!-- HTTP 连接器引用线程池 -->
<Connector port="8080"
           protocol="HTTP/1.1"
           executor="twThreadPool"
           connectionTimeout="20000" />
```

> ⚠️ 若连接器同时配置 `maxThreads` 与 `executor`，以 `executor` 为准，`maxThreads` 被忽略——这是最常见的"改了不生效"原因。

### 4.4 判断是否到位

```bash
# 用 ④ 篇的 JMX/控制台观察：活动线程数长期贴近 maxThreads 且队列>0 → 需加线程
# 加线程后 CPU 飙升、吞吐不增 → 线程过多或下游成为瓶颈，应回退
```

---

## 5. 🔌 HTTP 连接器调优

| 参数 | 含义 | 建议 |
| :--- | :--- | :--- |
| `maxConnections` | 最大连接数 | > maxThreads，一般设数千到上万 |
| `acceptCount` | accept 队列 | 与线程池队列协调，避免过大 |
| `connectionTimeout` | 连接超时（ms） | 20s 左右，过长易耗尽连接 |
| `compression` | 响应压缩 | 开启，`compressionMinSize=2048` |
| `keepAliveTimeout` | 长连接保持 | 配合前置 LB 的超时设置 |

```xml
<Connector port="8080"
           protocol="HTTP/1.1"
           executor="twThreadPool"
           maxConnections="10000"
           acceptCount="200"
           connectionTimeout="20000"
           compression="on"
           compressionMinSize="2048"
           redirectPort="8443" />
```

> ⚠️ 前置有 Nginx / THS 时，`connectionTimeout`、`keepAliveTimeout` 要与前置保持一致，否则前置长连接命中了已断开的后端，出现 502/504。

---

## 6. 🗄️ JDBC 连接池调优（最容易被忽视的瓶颈）

应用慢，十有八九卡在数据库。连接池太小→线程等连接；太大→拖垮数据库。

### 6.1 关键参数（控制台「数据源」配置）

| 参数 | 含义 | 调优思路 |
| :--- | :--- | :--- |
| 初始连接数 | 启动时建立 | 设为日常稳态用量，减少冷启动抖动 |
| 最大连接数 | 连接上限 | ≈ (CPU核数×2)+有效磁盘数；受数据库最大连接数约束 |
| 最小空闲连接 | 保底连接 | 避免频繁创建销毁 |
| 最大等待时间 | 获取连接超时（ms） | 10s 左右，超时快速失败便于定位 |
| 连接校验 | 借出/归还校验 | 开启 `testOnBorrow` + `validationQuery` |

```xml
<!-- 示例：数据源配置片段，属性名以随版本手册为准 -->
<Resource name="jdbc/orderDS"
          auth="Container"
          type="javax.sql.DataSource"
          initialSize="10"
          maxActive="80"
          minIdle="10"
          maxWait="10000"
          validationQuery="SELECT 1"
          testOnBorrow="true" />
```

> ⚠️ **连接池不是越大越好**。每个连接占数据库后端资源，几十个应用实例各设 200 连接，瞬间打爆数据库 `max_connections`。要按"实例数 × 单实例连接数 ≤ 数据库上限 × 安全系数(0.7)"反推。

### 6.2 连接泄漏排查

```bash
# 现象：活跃连接数只增不降，最终耗尽
# 1. 用 JMX/控制台看"活跃连接数"与"等待数"曲线
# 2. 打开泄漏回收与日志（参数名以版本为准）
#    removeAbandoned="true" removeAbandonedTimeout="60" logAbandoned="true"
# 3. 抓线程栈看哪些线程长期持有连接
jstack -l <pid> | grep -A 20 'getConnection'
```

---

## 7. 📝 其它可调项

| 项目 | 建议 | 说明 |
| :--- | :--- | :--- |
| Session 超时 | 按业务，默认 30min | 过长占用内存，有状态应用建议外置到 TDG/Redis |
| 日志级别 | 生产 INFO | DEBUG 会疯狂刷盘拖慢 IO；排障临时调后恢复 |
| 访问日志 | 按需开启 | 高频场景异步写或采样，避免同步磁盘瓶颈 |
| 静态资源 | 前置 Nginx/CDN | 别让 Java 容器处理图片/JS/CSS 静态文件 |

---

## 8. 🧪 压测验证闭环（调优的灵魂）

调优不是改完就结束，而是"**基线 → 改参数 → 压测 → 对比 → 固化**"的循环。

```bash
# wrk 压测示例（示例地址，压测前确认在测试环境）
wrk -t8 -c200 -d60s --latency http://192.168.10.30:8080/your-app/api

# 压测时同步采样：CPU、GC、线程、连接
jstat -gcutil <pid> 1000 60 > /tmp/gc-during-load.txt
```

| 对比维度 | 调优前（基线） | 调优后 | 是否达标 |
| :--- | :--- | :--- | :--- |
| 峰值 QPS | 填基线值 | 填实测值 | ☐ |
| 平均 / P99 RT | 填基线值 | 填实测值 | ☐ |
| Full GC 次数/分钟 | 填基线值 | 填实测值 | ☐ |
| CPU 峰值 | 填基线值 | 填实测值 | ☐ |

> ⚠️ 压测必须**单变量**：一次只改一类参数，否则无法判断是哪个参数起效。每次改动记录到变更台账，便于回滚。

---

## 9. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 改了 `maxThreads` 不生效 | 连接器用了 `executor`，`maxThreads` 被忽略 | 改 Executor 节点参数 |
| 启动报参数无法识别 | JDK 版本不符（PermSize/Metaspace） | `java -version` 对齐版本 |
| 堆越大越卡 | 堆过大导致 Full GC 时间过长 | 控制在物理内存 70% 内，优先 G1 |
| 并发一高就 502/504 | 前置 LB 与后端超时不一致 | 统一连接/长连接超时 |
| 连接池调大后更慢 | 打爆数据库最大连接数 | 按实例数反推连接上限 |
| 活动连接只增不降 | 连接泄漏 | 开泄漏回收 + 日志 + 线程栈定位 |
| RT 降了但 CPU 飙升 | 线程过多、上下文切换加剧 | 回退线程数，找拐点 |

---

## 10. 🏷️ dev / prod 建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| 堆大小 | 默认或小堆，便于快速启动 | Xms=Xmx，物理内存 50~70% |
| GC 策略 | 默认 | G1 + 目标停顿，压测校准 |
| 线程池 | 默认值即可 | 按 Little's Law + 压测拐点设定 |
| 连接池 | 少量连接 | 按数据库上限反推，开启校验与泄漏回收 |
| 日志 | DEBUG 便于排查 | INFO，临时调 DEBUG 后恢复 |
| 参数变更 | 随意试 | 单变量 + 变更台账 + 灰度 + 可回滚 |

---

## 🔜 下一步

- ⑤ 故障处理手册：按现象索引排查
- ⑦ 巡检工作清单：日 / 周 / 月检项
- 进阶：cgroup 资源限制下的容器调优、JIT 与内联优化

> 官方手册参考：TongWeb《服务配置指南》《性能调优指南》《监控与诊断》。本文参数以 TongWeb 7/8 常见版本（JDK 8）为准，不同版本可能存在差异，**以随版本手册为准**。文中 IP 均为文档示例地址，账号口令均为占位符。
