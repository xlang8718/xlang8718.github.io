# ① TongWeb 集群部署实战

> **本文是「中间件 / TongWeb」运维系列的第 ① 篇**，聚焦把集群搭起来并跑通第一个应用。后续的「业务对接 → 日常操作 → 监控告警 → 故障处理 → 性能调优 → 巡检预防」阶段将按运维生命周期逐步补齐。
>
> 相关阅读：[RocketMQ运维总览](/rocketmq-overview) · [TongLink/Q 集群部署实战](/tonglinkq-cluster)

## 🎯 一、先搞清楚 TongWeb 的部署模型

TongWeb 是东方通的 Java EE 应用服务器（对标 WebLogic / WebSphere / Tomcat 企业版）。企业版集群由三类角色组成，部署前必须分清：

| 角色 | 进程 / 目录 | 作用 | 是否必须 |
| :--- | :--- | :--- | :--- |
| **管理节点（Master）** | `heimdall`（9060 端口） | 集中控制台：创建主机、建集群、部署应用、监控 | 必须，1 个 |
| **服务节点（Server）** | TongWeb 实例（应用端口） | 真正跑 Java 应用的容器实例 | 必须，≥1 个 |
| **代理节点（Agent）** | `Agent/bin`（7070 / 19090） | 管理节点下发指令到远程主机的通道 | 远程节点必须 |
| **负载均衡（THS）** | THS（可选） | 流量分发、会话保持、健康检查 | 生产建议 |
| **会话缓存（TDG）** | TongDataGrid（可选） | 分布式 Session 复制，避免会话粘滞 | 有状态应用建议 |

> ⚠️ 单机也能跑 TongWeb，但"集群"的价值在于**管理节点统一管控 + 多实例负载 + 会话共享**。本文按「1 管理节点 + 2 服务节点」的最小生产集群来讲。

### 集群拓扑

```
              ┌──────────────────────────┐
              │   负载均衡 THS / Nginx    │  ← 流量入口（VIP）
              └────────────┬─────────────┘
                           │
         ┌─────────────────┼─────────────────┐
         ▼                 ▼                 ▼
   ┌───────────┐     ┌───────────┐     ┌───────────┐
   │ node01    │     │ node02    │     │ node03    │
   │ Master    │     │ Server    │     │ Server    │
   │ + Agent   │     │ + Agent   │     │ + Agent   │
   │ + Server  │     │           │     │           │
   └─────┬─────┘     └─────┬─────┘     └─────┬─────┘
         └──────── TDG 会话共享（可选） ───────┘
```

## 📋 二、环境规划

### 节点规划（最小集群）

| IP | 节点名 | 角色 | 关键端口 |
| :--- | :--- | :--- | :--- |
| 192.168.0.208 | node01 | 管理节点 + 服务节点 + 代理节点 | 9060 / 7070 / 19090 / 8080 |
| 192.168.0.209 | node02 | 服务节点 + 代理节点 | 7070 / 19090 / 8080 |

> ⚠️ **生产环境所有节点必须跨物理机 / 可用区部署**，避免单机故障导致整个集群不可用。管理节点建议单独部署，不与业务实例混部。

### 前置检查（所有节点）

```bash
# 1. JDK（TongWeb 7 需 JDK 1.8）
java -version

# 2. 磁盘（安装包 + 日志 + 应用，建议 ≥ 20G）
df -h /data

# 3. 防火墙放开端口（生产按实际网段收敛）
firewall-cmd --zone=public --add-port=9060/tcp --permanent   # 控制台
firewall-cmd --zone=public --add-port=7070/tcp --permanent   # 代理
firewall-cmd --zone=public --add-port=19090/tcp --permanent  # 文件接收
firewall-cmd --zone=public --add-port=8080/tcp --permanent   # 应用
firewall-cmd --reload

# 4. 关闭 SELinux（或配置放行，按等保要求取舍）
setenforce 0
```

## 📦 三、安装 TongWeb（两个节点都执行）

### 1. 安装 JDK

```bash
tar xf jdk-8u381-linux-aarch64.tar.gz -C /usr/local/

# 配置环境变量
cat > /etc/profile.d/jdk.sh << 'EOF'
export JAVA_HOME=/usr/local/jdk1.8.0_381
export PATH=$PATH:$JAVA_HOME/bin
EOF
source /etc/profile.d/jdk.sh
```

> 注：包名中的 `aarch64` 对应 ARM 平台（鲲鹏 / 飞腾）；x86 平台选 `x86_64` 版本，龙芯选 `mips64el`。**JDK 位数和平台必须与 TongWeb 安装包一致**。

### 2. 解压安装包与授权

```bash
tar zxvf TongWeb7.0.4.9_Enterprise_Linux.tar.gz -C /data/

# 把 license.dat 放到解压根目录（两个节点都要放）
cp license.dat /data/TongWeb7.0.4.9_Enterprise_Linux/
```

目录结构速览：

```
/data/TongWeb7.0.4.9_Enterprise_Linux/
├── bin/            # 启动/停止脚本
├── Agent/          # 代理节点（config/agent.xml）
├── conf/           # 服务器配置
├── license.dat     # 授权文件
└── logs/           # 运行日志
```

## ⚙️ 四、配置代理节点（关键步骤）

代理节点是管理节点远程管控的通道。修改 `Agent/config/agent.xml`，**每个节点的 agentIp 填自己的 IP，masterIp 都指向管理节点**。

**node01（管理节点自身）：**

```xml
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<configFile>
    <agentIp>192.168.0.208</agentIp>       <!-- 本机代理 IP -->
    <agentPort>7070</agentPort>
    <fileReceiverPort>19090</fileReceiverPort>
    <masterIp>192.168.0.208</masterIp>     <!-- 管理节点 IP -->
    <masterPort>9060</masterPort>
    <masterContextRoot>/heimdall</masterContextRoot>
</configFile>
```

**node02（远程服务节点）：**

```xml
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<configFile>
    <agentIp>192.168.0.209</agentIp>       <!-- 本机代理 IP -->
    <agentPort>7070</agentPort>
    <fileReceiverPort>19090</fileReceiverPort>
    <masterIp>192.168.0.208</masterIp>     <!-- 管理节点 IP，不变 -->
    <masterPort>9060</masterPort>
    <masterContextRoot>/heimdall</masterContextRoot>
</configFile>
```

> ⚠️ 常见坑：`masterIp` 写错成节点自身 IP，会导致远程节点无法在控制台注册。**记住：所有节点的 masterIp 都指向同一台管理节点**。

## 🚀 五、启动服务

```bash
# 1. 启动 TongWeb 服务（两节点都执行）
cd /data/TongWeb7.0.4.9_Enterprise_Linux/bin
./startserver.sh        # 前台启动，调试用
./startservernohup.sh   # 后台启动，生产用

# 2. 启动代理节点（两节点都执行）
cd /data/TongWeb7.0.4.9_Enterprise_Linux/Agent/bin
./start.sh              # 前台
./startbg.sh            # 后台

# 3. 验证端口监听
netstat -tunlp | grep -E '9060|7070|19090|8080'
```

## 🖥️ 六、控制台初始化

浏览器访问：`http://192.168.0.208:9060/heimdall`

| 项目 | 说明 |
| :--- | :--- |
| 用户名 | 产品默认管理员账号（具体名称见官方安装手册） |
| 密码 | 初始密码随安装介质/授权提供，请向供应商或管理员获取 |

> ⚠️ **首次登录必须修改初始密码**，且新密码不能与初始密码一致。这是等保合规的硬性要求，生产环境务必开启双因子/三权分立（见「等级保护指南」）。本文不列出任何产品默认口令，请以官方交付材料为准。

## 🔗 七、控制台创建集群（图文步骤文字化）

1. **添加远程主机**：「主机管理」→「创建主机」→ 填入 node02 的 IP / Agent 端口 7070 → 保存。
2. **确认注册**：在「已注册节点代理」列表中应看到 node01、node02 均在线。
3. **创建集群**：「集群」→「创建集群」→ 填写集群名（如 `prod-cluster`）。
   - 负载均衡设置：默认不开启（前置已有 THS/Nginx 时可跳过）
   - 静态服务器设置：默认不开启
   - **服务器设置**：选择节点 → 设置「增加份数」（该节点创建几个实例）→ 勾选「自定义端口」，逐实例填写服务器名称与应用端口（如 8080、8081）→ 勾选所有节点 → 完成
4. **启动实例**：「实例管理」→ 全选 →「启动」。
5. **核对实例**：「服务器管理」查看所有实例端口与运行状态。

> 提示：可以创建多个集群，把不同业务隔离到不同集群，便于分权管理和资源隔离。

## 📱 八、部署第一个应用

```
「应用管理」→「部署应用」→ 选择目标集群 → 下一步 → 预览配置 → 完成
→ 选中应用 →「启动」
```

验证：

```bash
# 通过负载均衡 VIP 访问（生产）
curl -I http://<VIP>/your-app

# 或直接访问某实例
curl -I http://192.168.0.208:8080/your-app

# 查看应用日志
tail -f /data/TongWeb7.0.4.9_Enterprise_Linux/logs/server.log
```

## ⚠️ 九、常见坑速查

| 现象 | 原因 | 处理 |
| :--- | :--- | :--- |
| 远程节点注册不上 | `agent.xml` 的 `masterIp` 写错 / Agent 未启动 | 核对 masterIp 指向管理节点，重启 Agent |
| 控制台打不开 | 9060 未放行 / heimdall 未启动 | 检查防火墙与 `startservernohup.sh` 日志 |
| License 无效 | `license.dat` 未放根目录或授权 IP 不匹配 | 放到解压根目录，核对授权 IP / 主机信息 |
| 应用启动报端口占用 | 实例端口冲突 | 控制台「自定义端口」重新规划 |
| Session 丢失 | 未配置会话共享、请求未粘滞 | 启用 THS 会话保持或 TDG 会话缓存 |
| 中文乱码 | JDK/容器编码不一致 | 统一 `-Dfile.encoding=UTF-8` 与 JDBC 连接串编码 |
| 部署后 404 | 应用未启动 / 上下文路径不对 | 确认应用状态为"已启动"，核对 context-root |

## 🏷️ 十、dev / prod 配置建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| 节点数 | 1 管理 + 1 服务 | 1 管理（独立）+ ≥2 服务，跨可用区 |
| 负载均衡 | 直连实例 | THS 主备 / Nginx + 健康检查 + 会话保持 |
| 会话 | 本地 Session | TDG 缓存或 Redis 外置 |
| 账号 | 使用安装介质提供的默认管理员账号，首次登录立即改密 | 三权分立 + 双因子 + 定期轮换 |
| 日志 | 控制台输出 | 文件日志 + 采集归档（见后续巡检篇） |
| JDK 参数 | 默认 | 按内存调优 Xms/Xmx、GC 策略（见后续调优篇） |

## 🔜 下一步

集群已搭起来，接下来按运维生命周期继续补齐：

- ② 业务对接规范：应用接入流程、命名规范、资源配额
- ③ 日常操作速查：Commandstool 脚本化部署、启停、应用管理
- ④ 监控告警建设：JMX / REST / SNMP 指标接入
- ⑤ 故障处理手册：按现象索引排查
- ⑥ 性能调优指南：线程池、连接器、JVM
- ⑦ 巡检工作清单：日/周/月检项

> 官方手册参考：TongWeb 7 企业版《集群管理指南》《服务配置指南》《Commandstool 使用指南》。本文命令与配置项以 TongWeb 7.0.4.x 为准，其他版本请核对对应手册。
