# ③ TongWeb 日常操作速查

> **本文是「中间件 / TongWeb」运维系列的第 ③ 篇**，聚焦集群搭好之后每天真正要做的操作：用 Commandstool 脚本化部署/启停应用、常规巡检、日志定位。目标是把「点点点」的控制台操作变成可复用、可审计的命令行。🛠️
>
> 相关阅读：[① 集群部署实战](/tongweb-cluster) · [TongLink/Q 业务对接](/tonglinkq-business) · [RocketMQ 日常操作](/rocketmq-daily-ops)

---

## 1. 🧰 先认识 Commandstool

Commandstool 是 TongWeb 自带的**命令行管理工具**（`${TongWeb_HOME}/bin/commandstool.sh`），能通过脚本完成控制台上的绝大多数操作：部署/启停应用、启停实例与集群、改密码、查状态。做自动化发布、批量运维、CI/CD 集成时它是首选。

> ⚠️ Commandstool 依赖一个「命令行用户」，与控制台管理员账号体系相互独立。首次使用通常需按官方手册用 `password.sh` 修改初始口令，且每次调用都要带 `--acceptAgreement=true` 表示已阅读许可协议。**本文所有账号口令均用占位符，真实值请向管理员获取或见官方安装手册。**

### 通用参数速记

| 参数 | 含义 | 示例值 |
| :--- | :--- | :--- |
| `--host` | 管理节点地址 | `192.168.10.10`（文档示例地址） |
| `--port` | 管理服务端口 | `9060` |
| `--model` | 操作模块 | `app` / `cluster` / `node` / `instance` / `domain` |
| `--action` | 操作动作 | `add` / `start` / `stop` / `delete` / `list` / `update` |
| `--username` | 命令行用户 | `<your-user>` |
| `--password` | 命令行口令 | `<your-password>` |
| `--acceptAgreement` | 接受许可协议 | `true` |
| `targetType` | 目标类型 | `cluster` / `node` / `instance` |
| `targetName` | 目标名称 | `cluster1` / `node10` / `server1` |
| `name` | 应用名 | `order-service` |

> 📌 `targetType` 与 `targetName` 必须成对、且与实际部署结构一致：**集群是 `cluster`、节点是 `node`、实例是 `instance`**。同名对象在不同层级都存在时，写错类型是最常见的「操作成功但没生效」原因。

---

## 2. ▶️ 启停操作

### 控制台脚本（本机）

```bash
cd "${TongWeb_HOME}/bin"

# 后台启动（生产常用：终端断开进程不停）
./startservernohup.sh

# 带状态检查的后台启动（推荐：输出启动日志与状态）
./startserver-nohup-with-check.sh

# 前台启动（调试用，终端关闭即停；可开远程调试端口）
./startserver.sh debug 8888

# 正常停止
./stopserver.sh

# 强制停止（仅在进程卡死时使用，可能导致事务中断）
./forcestopserver.sh
```

### Commandstool（远程/集群）

```bash
# 启动整个集群
./commandstool.sh --model=cluster --action=start \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  name=cluster1

# 停止整个集群
./commandstool.sh --model=cluster --action=stop \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  name=cluster1

# 启停单个实例
./commandstool.sh --model=instance --action=start \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  targetType=instance targetName=server1
```

> ⚠️ **滚动发布场景不要整集群 stop**。应按实例逐个「停止 → 部署 → 启动」，前面挂负载均衡健康探测，保证始终有实例在服务。见第 5 节脚本。

---

## 3. 📦 应用部署与管理

```bash
# 部署应用：从管理节点服务器本地的 war 包下发到目标节点
./commandstool.sh --host=<管理节点IP> --port=9060 --model=app --action=add \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  appFrom=fromServer \
  filename=/data/packages/order-service.war \
  targetType=node targetName=node10 name=order-service

# 启动应用
./commandstool.sh --model=app --action=start \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  targetType=instance targetName=server1 name=order-service

# 停止应用
./commandstool.sh --model=app --action=stop \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  targetType=instance targetName=server1 name=order-service

# 卸载应用（不可逆！先确认已备份 war 与配置）
./commandstool.sh --model=app --action=delete \
  --username=<your-user> --password=<your-password> --acceptAgreement=true \
  targetType=node targetName=node10 name=order-service

# 列出应用
./commandstool.sh --model=app --action=list \
  --username=<your-user> --password=<your-password> --acceptAgreement=true
```

### `appFrom` 取值说明

| 取值 | 含义 | 适用 |
| :--- | :--- | :--- |
| `fromServer` | 包已在管理节点服务器本地 | 发布机直连部署，最常用 |
| `fromClient` | 从执行脚本的客户端本地上传 | 本地临时发布 |

> ⚠️ `--port` 在不同版本里可能是 `9060`（管理）或 `9061`（应用管理），**以本环境实际端口为准**；端口错会报「连接拒绝」。卸载 `delete` 会真正删除应用目录，务必先备份。

---

## 4. 🔐 命令行用户与密码维护

```bash
cd "${TongWeb_HOME}/bin"

# 修改命令行用户口令（按提示输入原口令与新口令）
./password.sh

# 查看当前版本（升级/排障前先确认版本）
./version.sh
```

> ⚠️ 口令不要写死在脚本里应该用环境变量或密钥管理，避免明文入库。CI/CD 中用 secrets 注入，脚本里只引用变量名。

---

## 5. 🤖 脚本化批量部署（滚动发布示例）

下面是一套可直接改造的**滚动发布**模板：逐实例停止 → 部署 → 启动，每步带健康检查，任一失败即中止。

```bash
#!/usr/bin/env bash
# tongweb_rollout.sh —— TongWeb 滚动发布模板
set -euo pipefail

TW_BIN="/opt/tongweb/bin"          # 按实际安装路径调整
HOST="<管理节点IP>"                 # 文档示例：192.168.10.10
PORT="9060"
USER="<your-user>"
PASS="${TW_CLI_PASSWORD:?请先通过环境变量注入口令}"  # 口令从环境变量读，不落盘
PKG="/data/packages/order-service.war"
APP="order-service"
# 依次发布的实例（滚动，保证至少一台在线）
INSTANCES=(server1 server2)

cd "${TW_BIN}"

deploy_one() {
  local inst="$1"
  echo "[$(date +%F' '%T)] 停止实例 ${inst}"
  ./commandstool.sh --host="${HOST}" --port="${PORT}" --model=app --action=stop \
    --username="${USER}" --password="${PASS}" --acceptAgreement=true \
    targetType=instance targetName="${inst}" name="${APP}"

  echo "[$(date +%F' '%T)] 部署应用 ${APP} 到 ${inst}"
  ./commandstool.sh --host="${HOST}" --port="${PORT}" --model=app --action=add \
    --username="${USER}" --password="${PASS}" --acceptAgreement=true \
    appFrom=fromServer filename="${PKG}" \
    targetType=instance targetName="${inst}" name="${APP}"

  echo "[$(date +%F' '%T)] 启动实例 ${inst} 上的 ${APP}"
  ./commandstool.sh --host="${HOST}" --port="${PORT}" --model=app --action=start \
    --username="${USER}" --password="${PASS}" --acceptAgreement=true \
    targetType=instance targetName="${inst}" name="${APP}"

  # 简易健康探测：按实际应用健康检查端点替换
  # curl -fsS "http://<实例地址>:<端口>/health" || { echo "健康检查失败"; return 1; }
  sleep 20
}

for inst in "${INSTANCES[@]}"; do
  deploy_one "${inst}"
done

echo "[$(date +%F' '%T)] 发布完成"
```

> ⚠️ 上线前务必在测试环境跑通脚本：确认 `targetName` 与实际实例名完全一致、`name` 与控制台显示的应用名一致（区分大小写）。生产建议加入「失败自动回滚到上一版本 war」分支。

---

## 6. 🔍 日常巡检命令速查

| 目的 | 命令 / 路径 |
| :--- | :--- |
| 版本确认 | `./version.sh` |
| 健康检查/诊断 | `./dft.sh`（采集运行时状态指标） |
| 线程快照 | `./thread-profiler.sh`（排查卡顿、死锁） |
| 进程存活 | `ps -ef \| grep -i tongweb \| grep -v grep` |
| 端口监听 | `ss -lntp \| grep -E '9060\|8080'` |
| 应用日志 | `tail -f ${TongWeb_HOME}/logs/server.log` |
| 访问日志 | `tail -f ${TongWeb_HOME}/logs/access.log` |

### 快速排障三步

```bash
# 1. 进程在不在
ps -ef | grep -i tongweb | grep -v grep

# 2. 端口通不通
ss -lntp | grep 9060

# 3. 日志最后 100 行（结合报错时间点）
tail -n 100 "${TongWeb_HOME}/logs/server.log"
```

---

## 7. ⚠️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| `Connection refused` | `--host/--port` 写错或服务未启动 | 核对管理端口、`ss -lntp` 确认监听 |
| 操作「成功」但应用没变 | `targetType/targetName` 与实际结构不符 | 用控制台确认集群/节点/实例真实名称 |
| 首次调用报协议/协议未接受 | 漏了 `--acceptAgreement=true` | 补上该参数 |
| 认证失败 | 命令行用户口令不对/未首次修改 | 用 `password.sh` 重置，核对用户体系 |
| 应用启动报端口占用 | 实例端口冲突 | 控制台「自定义端口」重新规划 |
| 卸载后应用消失 | `delete` 不可逆 | 先备份 war 与配置再操作 |
| 强制停止后事务异常 | 用了 `forcestopserver.sh` | 优先 `stopserver.sh`，仅在卡死时强停 |

---

## 8. 🏷️ dev / prod 建议

| 维度 | 开发 / 测试 | 生产 |
| :--- | :--- | :--- |
| 启停方式 | 前台 `startserver.sh` 便于看日志 | `startserver-nohup-with-check.sh` + systemd 托管 |
| 发布方式 | 控制台点点点 / 单条命令 | Commandstool 脚本化 + 滚动发布 + 健康检查 |
| 口令管理 | 脚本内占位符 | 环境变量 / secrets 注入，禁止明文入库 |
| 应用包 | 本地 war 直接部署 | 制品库统一版本，`appFrom=fromServer` 下发 |
| 变更审计 | 可省略 | 每次部署记录版本、时间、操作人、回滚点 |
| 强停 | 随意 | 仅在卡死时 `forcestopserver.sh`，事后做事务核对 |

---

## 🔜 下一步

- ④ 监控告警建设：JMX / REST / SNMP 指标接入
- ⑤ 故障处理手册：按现象索引排查
- ⑥ 性能调优指南：线程池、连接器、JVM
- ⑦ 巡检工作清单：日/周/月检项

> 官方手册参考：TongWeb《Commandstool 使用指南》《服务配置指南》。本文命令与参数以 TongWeb 7/8 常见版本为准，不同版本参数名可能差异，**以随版本手册为准**。文中 IP 均为文档示例地址，账号口令均为占位符。
