# Docker 故障处理手册

> **容器故障处理的核心是"先看状态、再看日志、后看资源"。** 本文按现象索引组织排查思路，配套常用命令、应急预案与复盘模板，出事时按图索骥快速定位。🚑
>
> 配套阅读：[Docker 运维命令](/docker-ops)、[Docker 镜像加速](/docker-mirror)

---

## 1. 🧭 排障三步法

```
一看状态：docker ps / docker inspect —— 容器在不在、什么状态
二看日志：docker logs —— 应用报什么错
三看资源：CPU / 内存 / 磁盘 / 网络 —— 是不是资源瓶颈
```

> ⚠️ 先确认是否是**代码/配置变更**引起，回滚往往比排查更快恢复业务。

---

## 2. 🔍 按现象索引排查

### 2.1 容器起不来（Exited / Created）

```bash
# 查看所有容器（含已退出）
docker ps -a

# 查看退出码和状态
docker inspect <容器> --format '{{.State.Status}} {{.State.ExitCode}}'

# 查看日志（即使已退出也能看）
docker logs <容器>
```

| 退出码 | 常见原因 |
| :--- | :--- |
| 0 | 应用正常退出（前台进程结束，如 CMD 用了后台命令） |
| 1 | 应用启动报错（看日志） |
| 125 | Docker daemon 执行错误（命令/参数问题） |
| 126 | 命令无执行权限 |
| 127 | 命令不存在 |
| 137 | 被 SIGKILL（通常是 OOM 或手动 kill） |

> 💡 **退出码 137 且日志无错误** → 大概率是内存超限被 OOM Kill，检查 `-m` 限制。

### 2.2 容器反复重启（Restarting / CrashLoopBackOff）

```bash
# 观察重启次数和最近状态
docker inspect <容器> --format '{{.RestartCount}} {{.State.Status}}'

# 查看重启策略
docker inspect <容器> --format '{{.HostConfig.RestartPolicy.Name}}'

# 持续跟踪日志
docker logs -f <容器>
```

**排查方向**：
1. 应用启动即崩溃（配置错误、依赖缺失）
2. 健康检查失败触发重启
3. 端口被占用
4. 启动命令前台进程退出

### 2.3 容器网络不通

```bash
# 查看容器网络配置
docker inspect <容器> --format '{{json .NetworkSettings.Networks}}'

# 进入容器测试连通性
docker exec -it <容器> sh
  # 容器内：ping / curl / nslookup

# 查看端口映射
docker port <容器>

# 查看 iptables 规则（端口映射异常时）
iptables -t nat -L -n | grep <端口>
```

**常见原因**：
- 端口映射写错（-p 主机端口:容器端口 顺序颠倒）
- 防火墙/安全组未放行
- 容器内网 DNS 配置错误
- 自定义网络未互通

### 2.4 磁盘写满（no space left on device）

```bash
# 查看磁盘使用
df -h

# 查看 Docker 占用详情
docker system df

# 清理无用资源（谨慎）
docker system prune          # 清理悬空镜像、停止的容器、无用网络
docker image prune -a        # 清理所有未被使用的镜像
docker volume prune          # 清理无用数据卷
```

> ⚠️ `prune` 会删除资源，生产环境执行前务必确认没有需要保留的镜像/卷/容器。日志爆满也是常见原因，检查 `/var/lib/docker/containers/*/*.log`。

### 2.5 镜像拉取失败

```bash
# 手动测试拉取
docker pull <镜像>

# 查看 daemon 配置的镜像加速
cat /etc/docker/daemon.json
```

**常见原因**：网络受限、仓库地址错误、认证失败（需 `docker login`）、镜像标签不存在。参考[镜像加速](/docker-mirror)配置。

### 2.6 容器性能差（CPU/内存高）

```bash
# 实时资源监控
docker stats

# 查看单容器资源限制
docker inspect <容器> --format 'CPU={{.HostConfig.NanoCpu}} Mem={{.HostConfig.Memory}}'

# 查看进程
docker top <容器>
```

**排查方向**：应用本身瓶颈、资源 limit 过低、日志同步阻塞、存储 IO 慢。

---

## 3. 🚨 常用应急命令速查

```bash
# 查看 daemon 日志（容器创建/启动失败的根因常在这里）
journalctl -u docker -f          # systemd 系统
# 或
cat /var/log/docker.log

# 强制删除容器
docker rm -f <容器>

# 临时进入运行中的容器排障
docker exec -it <容器> /bin/sh

# 复制文件出来分析
docker cp <容器>:/path/to/file ./localfile

# 导出容器文件系统排查
docker export <容器> > container.tar

# 重启 daemon（最后手段，会影响所有容器）
systemctl restart docker
```

---

## 4. 📝 故障应急预案

### 4.1 容器服务整体不可用

1. 检查 daemon 状态：`systemctl status docker`
2. 查看 daemon 日志定位根因
3. 检查磁盘、存储驱动、网络
4. 必要时重启 daemon（提前通知业务）
5. 验证容器自动恢复（依赖 restart 策略）

### 4.2 应用容器崩溃且无法快速修复

1. 先回滚到上一个稳定镜像版本
2. 若无法回滚，临时扩容其他可用实例承接流量
3. 保留现场：`docker logs`、`docker inspect`、核心转储文件导出
4. 恢复业务后再从容排查

> ⚠️ **第一目标是恢复业务**，保留现场即可，不必在故障时深挖根因。

---

## 5. 📄 RCA 复盘模板

```markdown
## 故障复盘：[故障标题]
- 发生时间 / 恢复时间：
- 影响范围：哪些服务/持续多久
- 故障现象：
- 时间线：
  - HH:MM 发生了什么
- 根本原因：
- 为什么没提前发现（监控/告警缺口）：
- 改进措施：
  - [ ] 短期：___（负责人 / 截止）
  - [ ] 长期：___（负责人 / 截止）
- 经验教训：
```

---

## 6. ⚠️ 常见坑

1. **前台进程问题**：容器 CMD 用后台命令（如 `nginx &`）会导致主进程退出、容器停止，应以前台方式运行。
2. **日志不轮转**：容器日志默认无限制增长，撑爆磁盘。配置 `logrotate` 或 daemon 日志上限。
3. **OOM 误判**：exit 137 不一定是手动 kill，先看内存限制与 cgroup 事件。
4. **数据卷误删**：`docker system prune` 会删无用卷，生产环境数据卷要命名并单独保护。
5. **权限问题**：容器内进程以 root 运行有安全风险，但权限过低又可能导致挂载目录不可写。
6. **时间不同步**：容器与宿主机时区/时间不一致导致日志时间错乱，挂载 `/etc/localtime`。

---

## 7. 🛠️ dev / prod 建议

| 配置项 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 重启策略 | `no` 或 `on-failure` | `always` / `unless-stopped` |
| 日志 | 默认 driver，随意查看 | json-file 限大小 + 集中日志采集 |
| 资源限制 | 可不设 | 必须设 CPU/内存 limit，防互相影响 |
| 镜像标签 | latest 方便 | 固定版本标签，禁止 latest |
| 健康检查 | 可省略 | 必须配置 HEALTHCHECK |
| 数据持久化 | 本地目录 | 命名卷 / 外部存储 + 定期备份 |

---

## 📚 参考资料

- [Docker 官方文档 - 故障排查](https://docs.docker.com/engine/troubleshooting/)
- [Docker 运维命令](/docker-ops)
