# ② TongWeb 业务对接规范

> **本文是「中间件 / TongWeb」运维系列的第 ② 篇**，聚焦集群搭好之后最容易被低估的一步：把业务应用「正确接进来」。从规范代际、部署描述符、JNDI 数据源、JMS 外部资源、HTTPS 通道，到会话、验收清单与高频故障，给出可落地的对接契约与排错路径。🧩
>
> 相关阅读：[① 集群部署实战](/tongweb-cluster) · [③ 日常操作速查](/tongweb-daily-ops) · [⑤ 故障处理手册](/tongweb-troubleshooting) · [⑥ 性能调优指南](/tongweb-tuning) · [TongLink/Q ② 业务对接规范](/tonglinkq-business)

> 📌 本文所有 IP 均为文档示例地址（192.168.x），账号口令一律用占位符，主机名用 `node01` 等示例名。TongWeb 不同版本的配置项名称、端口与命令动作可能不同，**一律以随版本官方手册为准**；社区文章仅作线索，不作为配置依据。

---

## 1. 🎯 先定契约：规范代际决定一切

东方通官方产品页明确：TongWeb 是「全面符合 Java EE、Jakarta EE 最新标准规范」的应用服务器，是国内**完整符合并通过 Java EE 5/6/7/8、Jakarta EE 9.1 技术标准认证**的产品；采用微内核架构（JMX、类加载、配置、生命周期服务），在其上构建 Web 容器与 EJB 容器，并提供 session 高可用、集群集中管理、命令行工具与管理控制台，支持 Spring、Hibernate、SpringBoot 等主流框架以及应用移植工具。

对接前要回答的第一个问题不是「war 怎么传」，而是：**应用是按哪一代规范编译的，容器又是哪一代？**

| 维度 | Java EE 8 及以前 | Jakarta EE 9 / 9.1 及以后 |
| :--- | :--- | :--- |
| 包名前缀 | `javax.servlet.*`、`javax.persistence.*` | `jakarta.servlet.*`、`jakarta.persistence.*` |
| 典型容器代际 | TongWeb 7.x 等（以随版本手册核对） | TongWeb 8.x 等（以随版本手册核对） |
| 典型框架 | Spring Boot 2.x / Spring 5.x | Spring Boot 3.x / Spring 6.x |
| 典型 JDK | JDK 8（7.x 常见要求） | JDK 11 / 17 等 LTS（核对官方兼容列表） |
| 描述符 | `WEB-INF/web.xml` + 厂商描述符 | 同左，但 schema 与命名空间随规范变化 |

> ⚠️ **Jakarta EE 9 起 `javax.*` → `jakarta.*` 是规范层面的破坏性变更，不是改个 import 就完事**。应用源码、依赖树（Servlet / JPA / Bean Validation / 第三方库）、容器三者必须同一代际；只改源码 import 而依赖里仍带 `javax.*`，会出现「编译通过、部署即 `ClassNotFoundException` / `NoClassDefFoundError`」。这是国产化迁移最高频的对接故障。

**决策动作**：让应用方提供「规范代际 + 框架大版本 + JDK 版本」三项，与运维确认的「TongWeb 版本 + 已认证规范级别 + 支持 JDK 列表」对照，两边落在同一行才允许进入部署。跨代际应用需先做迁移（官方提供应用移植方法说明与工具），不要在容器侧用兼容开关硬扛。

> 📌 **dev / prod 差异**：dev 允许单机单实例快速验证；prod 必须确认应用已在目标代际的同等版本上跑过全量回归，且 JDK 小版本、字符集、时区与生产一致。

---

## 2. 📦 应用包与部署描述符：把「访问路径」写进契约

### 2.1 交付物约定

| 项 | 约定 | 说明 |
| :--- | :--- | :--- |
| 包格式 | `*.war`（Web 应用）/ `*.ear`（含 EJB 的企业应用） | 控制台与 Commandstool 均支持，见 ③ 篇 |
| 应用名 | 小写连字符，如 `order-service` | 与监控项、日志目录、发布单保持一致 |
| 上下文根（context-root） | 显式指定，不依赖 war 文件名 | 靠文件名推导，在换包名/灰度时极易漂移 |
| 描述符 | `WEB-INF/web.xml` + 厂商描述符 | 厂商描述符用于绑定 context-root / 虚拟主机 |
| 依赖库 | 应用自带 `WEB-INF/lib`；容器级共享库单独登记 | 见 3.3 驱动冲突 |

### 2.2 厂商描述符示例

TongWeb 通过自带的部署描述符承载容器特有配置（作用类似 WebLogic 的 `weblogic.xml`、JBoss 的 `jboss-web.xml`）。社区实践中常见 `tongweb-web.xml` 用于指定上下文根与虚拟主机，**具体元素名与 schema 以随版本官方手册为准**：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!-- 示意结构：元素名须按随版本官方手册核对，不可直接照抄 -->
<tongweb-web-app>
  <context-root>/order</context-root>
  <virtual-host>order-vhost</virtual-host>
  <session-config>
    <session-timeout>30</session-timeout>
  </session-config>
</tongweb-web-app>
```

### 2.3 虚拟主机 / HTTP 通道

一个 TongWeb 实例可有多个 HTTP 通道与虚拟主机，对接时要明确「应用绑哪个虚拟主机、监听哪个端口、走哪个域名」：

```text
控制台路径（示意）：WEB 容器配置 → HTTP 通道管理 → 新增通道（端口/协议）
                    → 虚拟主机管理 → 新建虚拟主机并绑定通道
                    → 应用部署 → 选择该虚拟主机、填写上下文根

示例（均为文档示例地址与示例域名）：
  应用端口   8080（HTTP）/ 8443（HTTPS，按实际规划）
  管理端口   9060（控制台，仅运维网段可达）
  访问域名   order.example.com → THS / Nginx → 实例 8080
```

> ⚠️ **常见坑**：① 上下文根冲突——两个应用绑同一虚拟主机的同一路径，后者部署失败或覆盖；② 前后端分离项目把静态资源与接口塞进同一端口不同路径，却没配重定向/健康检查，导致探活误判；③ 控制台 9060 直接暴露公网。管理端口必须收敛到运维网段，见 ⑤ 篇。

---

## 3. 🔌 数据源对接：JNDI 是标准，别把口令写进 war

Java EE / Jakarta EE 的标准做法是：**容器创建物理连接池与 JDBC 资源 → 应用用逻辑名通过 JNDI 引用**。Oracle Java EE 官方教程与 WebLogic 官方文档给出的约定一致：

- 资源 JNDI 名位于组件环境上下文 `java:comp/env/` 下，JDBC 资源按约定以 `jdbc/` 开头，如 `java:comp/env/jdbc/orderdb`；
- 控制台配置 JDBC 资源时通常只填 `jdbc/orderdb`（省略 `java:comp/env` 前缀，由容器负责映射）；
- 应用在 `web.xml` 用 `<resource-ref>` 声明「我需要什么」，或用 `@Resource` 注入；物理资源与逻辑引用的映射由容器 / 厂商描述符完成；
- Java EE 7 合规运行时预置 `java:comp/DefaultDataSource`，可用 `@Resource(lookup=...)` 或 `<lookup-name>` 绑定。

### 3.1 对接四步

```text
① 安装驱动：把 JDBC 驱动 jar 放到 TongWeb 容器级 lib 目录（按随版本手册）
② 建连接池：控制台/命令行创建 JDBC 连接池（URL、驱动类、账号、口令、池大小、校验）
③ 建 JDBC 资源：绑定一个 JNDI 名，如 jdbc/orderdb，指向上一步的连接池
④ 应用引用：web.xml 的 resource-ref 或 @Resource，按 java:comp/env/jdbc/orderdb 查找
```

命令行动作名各版本不同（社区资料出现过 `create-jdbc-connection-pool` 之类的写法），**动作名与参数以随版本《用户手册》/ Commandstool 帮助为准**；本文不固化具体参数，避免抄错版本。可先用 `./commandstool.sh --help` 或控制台界面核对动作名，再写进发布脚本。

### 3.2 应用侧三种写法

```xml
<!-- WEB-INF/web.xml：声明逻辑资源引用（名称须与容器侧映射一致） -->
<resource-ref>
  <description>Order DB</description>
  <res-ref-name>jdbc/orderdb</res-ref-name>
  <res-type>javax.sql.DataSource</res-type>
  <res-auth>Container</res-auth>
</resource-ref>
```

```java
// ① 显式 JNDI 查找（标准写法，前缀不能省）
Context ctx = new InitialContext();
DataSource ds = (DataSource) ctx.lookup("java:comp/env/jdbc/orderdb");
try (Connection conn = ds.getConnection()) {
    // 业务逻辑；务必 close，把连接归还连接池
}
```

```java
// ② 注解注入（Java EE 5+ / Servlet 2.5+，推荐，省去显式 lookup）
@Resource(name = "jdbc/orderdb")
private DataSource dataSource;
```

```ini
# ③ Spring Boot：只引用容器数据源，不在应用里再建一套连接池
# 注意：Spring Boot 2.x 用 javax.*，3.x 用 jakarta.*，与容器代际必须一致
spring.datasource.jndi-name=java:comp/env/jdbc/orderdb
```

> ⚠️ 若应用原本是 Spring Boot 可执行 jar（内嵌容器），迁移到 TongWeb 时通常要改回 `war` 打包并让 `SpringBootServletInitializer` 生效；否则 JNDI 数据源、容器事务、session 高可用全都用不上。这一步属于「对接契约」，需在交付单里写明。

### 3.3 常见坑

| 现象 | 根因 | 处置 |
| :--- | :--- | :--- |
| `NameNotFoundException: jdbc/orderdb` | 漏了 `java:comp/env` 前缀，或容器侧未做逻辑名→物理资源映射 | 用完整前缀 + 核对 `<res-ref-name>` 与厂商描述符映射 |
| `ClassNotFoundException` 驱动类 | 驱动 jar 放在 `WEB-INF/lib` 或版本与 JDK 不匹配 | 驱动放容器级 lib 目录，核对驱动大版本与 JDK |
| 启动时连接池校验失败 | URL / 端口 / 账号错、库未授权、防火墙 | 先用同网段客户端直连验证，再看 `server.log` 部署段 |
| 运行一段时间后连接耗尽 | 连接未 close、池太小、慢 SQL 占住连接 | 代码侧 try-with-resources；池大小与超时见 ⑥ 篇 |
| 分布式事务不生效 | 使用了非 XA 数据源 | 跨库事务改用 `XADataSource` 与 JTA，见官方手册 |

> 🔐 **口令处理**：数据库账号口令只在容器侧通过控制台 / 密钥管理注入，**绝不写进 war、`web.xml`、发布脚本或 Git**。本文统一用 `<db-user>` / `<db-password>` 占位。prod 建议按库按应用最小权限授权，并开启连接校验（轻量探活语句，具体属性以驱动与手册为准）。

---

## 4. 📨 JMS 与外部资源对接（以 TongLink/Q 为例）

官网说明 TongWeb 具备 EJB 容器与消息相关能力，与同厂 TongLink/Q 的对接属于典型的「应用 → JMS → 消息中间件」链路。公开资料里存在两条路径，且**不同版本文档交错**，必须按实际版本核对：

| 路径 | 做法 | 适用与风险 |
| :--- | :--- | :--- |
| JCA 资源适配器 | 部署消息中间件提供的资源适配器（社区资料中常见 `TongJMS_ra.rar`，路径随版本变化）→ 创建连接工厂 → 绑定 JNDI → MDB / 应用引用 | 与容器集成度高，但强依赖版本配套手册 |
| Spring JMS 直连 | 应用自带 JMS 客户端依赖，直接连消息中间件节点，不依赖容器资源适配器 | 版本耦合低、排障简单；社区实践常推荐用于跨版本组合 |

对接清单：连接工厂 JNDI 名、队列 / 主题物理名与 JNDI 名、持久化 / 事务 / 确认模式、失败重试与死信策略、客户端 jar 与容器 lib 是否冲突。命名规范、消息模型与可靠性语义见 [TongLink/Q ② 业务对接规范](/tonglinkq-business)。

> ⚠️ **常见坑**：把不同版本《JMS 编程参考》与《用户手册》的 MDB 配置混抄（社区已有明确踩坑记录）；把 JMS 客户端 jar 同时放进 `WEB-INF/lib` 和容器 lib，造成类加载冲突；连接工厂 JNDI 名与队列 JNDI 名写反。跨版本组合优先选 Spring JMS 直连，并在预发环境先跑通收发与异常重连。

---

## 5. 🔐 HTTPS 通道与安全对接

官网产品页明确 TongWeb 支持国密算法（SM2 / SM3 / SM4）、国密 SSL、禁用不安全 HTTP 方法、防网页嵌套等安全设置，并满足等保 2.0 相关合规要求。对接层面运维需要落地的：

```text
① 证书与私钥：由证书管理流程签发，私钥文件不入库、不进 war、不写进文档
② HTTP 通道：新增/编辑 HTTPS 通道，绑定证书与监听端口（如 8443）
③ 虚拟主机：把应用绑到该通道对应的虚拟主机，配置域名
④ 重定向：需要全站 HTTPS 时配置 HTTP → HTTPS 重定向端口
⑤ 加固：禁用不安全 HTTP 方法、设置安全响应头（以官方手册支持项为准）
```

> ⚠️ 私钥、证书口令一律用占位符与密钥管理注入；本文不展示任何真实证书内容。prod 还需确认证书链完整、SNI / 域名匹配、证书有效期纳入 ⑦ 巡检（剩 30 天触发续期）；dev 可用自签证书，但不得带入生产。

---

## 6. 🧩 会话与集群对接：有状态应用先过这一关

官网明确 TongWeb 提供 **session 高可用**与集群集中管理能力；① 篇拓扑里也给出 TDG（TongDataGrid）会话共享与 THS 负载均衡两个可选组件。对接时按顺序确认：

1. **优先无状态化**：把会话外置到 Redis / 数据库或改成 Token，容器只做无状态转发，横向扩容最省心；
2. **必须保留会话**：启用 session 复制 / 共享组件，或负载均衡开启会话粘滞（sticky）。粘滞只是兜底，实例宕机仍会丢会话；
3. **序列化约束**：放入 `HttpSession` 的对象必须可序列化，且各实例应用版本一致，否则复制后反序列化失败；
4. **超时与注销**：`session-timeout`、单点登出、Cookie 域与 `Secure` / `HttpOnly` 属性纳入交付单；
5. **验证**：停掉一个实例，确认已登录用户不掉线、不丢业务数据（或按业务可接受范围记录）。

> ⚠️ 常见坑：只开了粘滞没开复制，滚动发布时用户被踢；应用里放了不可序列化对象；多实例系统时间不同步导致会话 / 票据校验失败（NTP 见 ⑦ 巡检）。

---

## 7. 🧪 对接验收清单（可填模板）

```text
应用名：______________          版本：______________
规范代际：□ Java EE 8(javax.*)  □ Jakarta EE 9+(jakarta.*)
框架/版本：______________       JDK：______________
TongWeb 版本 / 已认证规范：______________
包格式：□ war  □ ear           上下文根：/______________
虚拟主机 / HTTP 通道 / 端口：______________
数据源 JNDI：java:comp/env/jdbc/______________
连接池：池大小 __ / 校验 __ / 超时 __（见 ⑥ 篇）
JMS：□ 无  □ JCA 资源适配器  □ Spring JMS 直连   连接工厂 JNDI：______
HTTPS：证书有效期 ______       重定向：□ 是 □ 否
会话：□ 无状态  □ 复制/共享  □ 粘滞兜底          超时 __ 分钟
健康检查 URL：/______________  期望：200
灰度与回滚方案：______________
```

| 检查项 | dev | prod |
| :--- | :--- | :--- |
| 规范代际与容器版本核对 | 单人自检 | 应用方 + 运维双签，留存兼容矩阵 |
| 部署方式 | 控制台手动即可 | 纳入 Commandstool 滚动发布脚本（见 ③ 篇） |
| 数据源口令 | 占位符 / 本地环境变量 | 密钥管理注入，禁止落盘与入库 |
| 健康检查与探活 | 本地 curl | 接入负载均衡 / 监控，纳入 ④ 告警 |
| 灰度与回滚 | 可跳过 | 必须，且发布前备份上一版 war 与配置 |
| 日志与字符集 | 控制台输出 | UTF-8 统一、日志归集、时区与 NTP 校验 |

---

## 8. 🚨 高频对接故障速查

| 现象 | 高概率根因 | 首查动作 |
| :--- | :--- | :--- |
| 部署即 `ClassNotFoundException` / `NoClassDefFoundError` | `javax.*` ↔ `jakarta.*` 代际不一致、依赖树混用 | 核对应用规范代际与 TongWeb 已认证规范；查 `server.log` 首个异常栈 |
| 应用 404 | 上下文根 / 虚拟主机不匹配、未部署到目标实例 | 控制台看应用状态与目标实例，对照厂商描述符 |
| `NameNotFoundException` | JNDI 前缀缺失或逻辑名未映射 | 用 `java:comp/env/jdbc/xxx` 全名，核对 `resource-ref` |
| 启动报连接池 / 驱动错 | 驱动位置、版本、URL、账号权限 | 容器级 lib 目录 + 同网段直连验证 |
| 中文乱码 | 容器 / 应用 / 数据库字符集不一致 | 统一 UTF-8，检查连接器 URI 编码配置 |
| 登录后频繁掉线 | 会话未复制、实例版本不一致、时间不同步 | 检查 session 方案、NTP、滚动发布流程 |
| 发布后偶发 500 | 新旧版本共存期间会话 / 缓存结构不兼容 | 灰度分批、会话兼容设计、快速回滚 |

完整排障路径（四步法、日志定位、线程 / OOM、处置模板）见 [⑤ 故障处理手册](/tongweb-troubleshooting)；性能与连接池参数见 [⑥ 性能调优指南](/tongweb-tuning)；日 / 周 / 月巡检与证书有效期见 [⑦ 巡检工作清单](/tongweb-inspection)。

---

## 9. 📚 官方依据与版本声明

- **东方通官网《应用服务器 TongWeb》产品页**：Java EE 5/6/7/8 与 Jakarta EE 9.1 认证、微内核与 Web / EJB 容器、session 高可用、国密与等保加固、命令行工具与控制台、应用移植工具。
- **Oracle / Java EE 官方文档**：`java:comp/env/` 组件环境命名上下文、`jdbc/` 资源约定、`<resource-ref>` 与 `@Resource`、`java:comp/DefaultDataSource`（Java EE 7 合规运行时）。
- **Jakarta EE 9 规范变更**：`javax.*` → `jakarta.*` 命名空间迁移。
- **版本差异提示**：TongWeb 7.x / 8.x 的具体规范级别、JDK 兼容列表、Commandstool 动作名、厂商描述符元素名、资源适配器包名，**一律以随版本《用户手册》《JMS 编程参考》为准**；本文对社区资料只作线索提示，未固化任何未经官方确认的参数值。

---

> 相关阅读：[① 集群部署实战](/tongweb-cluster) · [③ 日常操作速查](/tongweb-daily-ops) · [④ 监控告警建设](/tongweb-alerting) · [⑤ 故障处理手册](/tongweb-troubleshooting) · [⑥ 性能调优指南](/tongweb-tuning) · [⑦ 巡检工作清单](/tongweb-inspection)
