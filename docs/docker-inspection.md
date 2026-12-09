# Docker 巡检工作清单

> **本文是「Docker」运维系列的第 ⑦ 篇（收官篇）**，把 [③~⑥ 篇](/docker-ops) 分散的检查项收敛成**日 / 周 / 月三级巡检清单**，配套巡检脚本、健康基线与报告模板。特别把两个"改了配置却没生效"的高频坑做成必查项。
>
> 相关阅读：[Docker 运维命令](/docker-ops) · [④ 监控告警建设](/docker-alerting) · [⑤ 故障处理手册](/docker-troubleshooting) · [⑥ 性能调优指南](/docker-tuning)

---

## 1. 🧭 巡检总览

| 频次 | 重点 | 覆盖内容 |
| :--- | :--- | :--- |
| 每日（10 分钟） | 活着没、错没多 | 容器状态与重启、资源水位、磁盘/日志增长、事件、dockerd 健康 |
| 每周（30 分钟） | 变没变、合规吗 | 资源限制生效、日志轮转生效、镜像与卷、daemon.json 合规、安全项 |
| 每月（半天） | 顶不顶得住 | 容量评估、版本补丁、清理与恢复演练、基线回顾 |

主线口诀：**容器都在跑 → 限制真的生效 → 磁盘不涨爆 → 配置合规 → 备份可恢复**。任何一条断了，转 [⑤ 故障处理手册](/docker-troubleshooting)。

> ⚠️ 巡检发现的问题必须闭环：当场修 / 进变更单 / 登记遗留项。只写"正常"等于没巡检。

---

## 2. 📅 每日巡检清单

```bash
# 1. 容器状态（含已停止的）
docker ps -a --format "table {{.Names}}\t{{.Status}}\t{{.Image}}"

# 2. 异常退出的容器
docker ps -a --filter "status=exited" --filter "status=dead"

# 3. 重启次数异常（RestartCount 持续增长要查）
docker ps -a --format "table {{.Names}}\t{{.Status}}\t{{.RestartCount}}"

# 4. 资源瞬时快照
docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}"

# 5. 磁盘与空间构成
docker system df
df -h /var/lib/docker

# 6. 最近事件（die / oom / health_status）
docker events --since '24h' --filter 'event=die' --filter 'event=oom'

# 7. 守护进程
systemctl is-active docker
journalctl -u docker --since '24h' | grep -iE 'error|oom|fail' | tail -20
```

### 每日记录表

| 检查项 | 判定标准 | 结果 | 异常处置 |
| :--- | :--- | :--- | :--- |
| 运行中容器数 | 与预期清单一致 | ☐ 正常 ☐ 异常 | `docker ps -a` + `docker logs` |
| 异常退出容器 | 0 个（或有登记原因） | ☐ 正常 ☐ 异常 | ⑤ 篇第 3 章 |
| 重启次数 | 不增长 | ☐ 正常 ☐ 异常 | 查 CrashLoop / OOMKilled |
| CPU / 内存 | 常态 < 70% | ☐ 正常 ☐ 异常 | ⑥ 篇资源限制 |
| `/var/lib/docker` 使用率 | < 75% | ☐ 正常 ☐ 异常 | 日志/镜像清理 |
| 日志日增量 | 在预期范围 | ☐ 正常 ☐ 异常 | ⑥ 篇日志轮转 |
| 24h `die`/`oom` 事件 | 无非预期事件 | ☐ 正常 ☐ 异常 | ⑤ 篇 |
| dockerd | active、日志无报错 | ☐ 正常 ☐ 异常 | `journalctl -u docker` |
| 告警 | 无未处理 P1/P2 | ☐ 正常 ☐ 异常 | ④ 篇分级响应 |

---

## 3. 📆 每周巡检清单（两个"改了没生效"必查）

### 3.1 ⭐ 坑一：日志轮转只对新建容器生效

`daemon.json` 的 `log-opts` 只在**创建容器时**写入 `HostConfig`，存量容器不会自动生效。每周必须抽查：

```bash
# 逐个检查容器的 LogConfig：map[] 为空表示没有 max-size（不合格）
docker ps -q | while read c; do
  echo -n "$(docker inspect -f '{{.Name}}' $c) "
  docker inspect -f '{{.HostConfig.LogConfig}}' $c
done

# 单个容器日志路径与实际文件大小
docker inspect -f '{{.LogPath}}' <容器名>
du -sh /var/lib/docker/containers/*/*-json.log | sort -h | tail -10
```

不合格处理：登记清单 → 排期重建容器（`docker compose up -d --force-recreate` 或按原参数 `docker run`）→ 重建后复查 `LogConfig` 含 `max-size`。

### 3.2 ⭐ 坑二：资源限制是否真的写进 HostConfig

```bash
# 检查所有容器是否都设了内存/CPU/pids 限制
docker ps -q | while read c; do
  docker inspect -f '{{.Name}} Mem={{.HostConfig.Memory}} NanoCpus={{.HostConfig.NanoCpus}} PidsLimit={{.HostConfig.PidsLimit}} Restart={{.HostConfig.RestartPolicy.Name}}' $c
done
```

`Mem=0` / `NanoCpus=0` 表示该容器**没有任何资源限制**（生产不合格）；`PidsLimit=0` 表示无进程数限制。

### 3.3 其他周检项

| 检查项 | 命令 / 方法 | 判定标准 |
| :--- | :--- | :--- |
| daemon.json 合规 | `cat /etc/docker/daemon.json` | 日志轮转、`live-restore`、存储驱动符合基线 |
| 镜像 Tag | `docker images`（可用 `--format` 自定义列，见 [③ 篇](/docker-ops)） | 生产无 `latest` |
| 虚悬镜像 / 已停容器 | `docker images -f dangling=true`、`docker ps -a -f status=exited` | 数量不持续增长 |
| 未使用卷 | `docker volume ls -f dangling=true` | 登记后按流程清理 |
| 特权与敏感挂载 | 见 3.4 | 无非白名单项 |
| 端口暴露 | `docker ps`（查看 PORTS 列） | 只暴露必要端口 |
| 配置备份 | daemon.json、compose 文件、卷清单 | 本周存在、异地归档 |
| 变更核对 | 本周容器/镜像变更 vs 变更单 | 无手工改动遗留 |

### 3.4 安全项（只读检查）

```bash
# 特权容器（生产应为 0，或有白名单说明）
docker ps -q | while read c; do
  docker inspect -f '{{.Name}} Privileged={{.HostConfig.Privileged}}' $c
done | grep 'Privileged=true'

# 挂载了 docker.sock 的容器（等价于宿主机 root 权限，必须白名单化）
docker ps -q | while read c; do
  docker inspect -f '{{.Name}} {{json .Mounts}}' $c
done | grep 'docker.sock'
```

> ⚠️ **挂载 `/var/run/docker.sock` 的容器可以完全控制宿主机 Docker**，等价于 root。生产必须白名单化并审计，不能只因为"监控要用"就放行。

---

## 4. 🗓️ 每月巡检清单

| 项目 | 内容 | 产出 |
| :--- | :--- | :--- |
| 容量评估 | `/var/lib/docker` 增长趋势、日志/镜像/卷占比，按 [⑥ 篇](/docker-tuning) 模型复核 | 扩容或清理计划 |
| 版本与补丁 | 对照 Docker 官方发布说明与安全通告 | 升级评估/变更单 |
| 清理演练 | 在确认清单下清理无用镜像/卷，验证无业务影响 | 清理记录 |
| 恢复验证 | 从 compose 文件 + 卷备份在隔离环境重建服务 | 演练记录 |
| 告警规则回顾 | [④ 篇](/docker-alerting) 漏报/误报、静默规则审计 | 规则调整清单 |
| 巡检回顾 | 本月异常项是否全部闭环 | 遗留项清单 |

> ⚠️ 月度清理必须**先列清单、逐项确认、再执行**，禁止 `docker system prune -a --volumes` 无确认执行（会删数据卷，见 [⑥ 篇](/docker-tuning) 第 5 章）。

---

## 5. 🤖 巡检脚本（只读，输出归档）

```bash
#!/bin/bash
# docker_daily_check.sh —— 每日只读巡检
OUT=/var/log/docker_check/docker_check_$(date +%F).log
mkdir -p /var/log/docker_check

{
echo "===== $(date '+%F %T') Docker 巡检 ====="
echo "--- 1. 容器清单 ---"
docker ps -a --format "table {{.Names}}\t{{.Status}}\t{{.RestartCount}}"
echo "--- 2. 异常容器 ---"
docker ps -a --filter "status=exited" --filter "status=dead" || true
echo "--- 3. 资源瞬时值 ---"
docker stats --no-stream --format "table {{.Name}}\t{{.CPUPerc}}\t{{.MemPerc}}"
echo "--- 4. 磁盘 ---"
docker system df
df -h /var/lib/docker
echo "--- 5. 日志轮转生效检查（⭐）---"
docker ps -q | while read c; do
  echo -n "$(docker inspect -f '{{.Name}}' $c) "
  docker inspect -f '{{.HostConfig.LogConfig}}' $c
done
echo "--- 6. 资源限制生效检查（⭐）---"
docker ps -q | while read c; do
  docker inspect -f '{{.Name}} Mem={{.HostConfig.Memory}} Pids={{.HostConfig.PidsLimit}}' $c
done
echo "--- 7. 守护进程 ---"
systemctl is-active docker
} >> "$OUT" 2>&1

grep -qE 'Mem=0|map\[\]|inactive' "$OUT" \
  && echo "!! 发现疑似不合规项，请人工复核 $OUT" || echo "巡检采集完成：$OUT"
```

```bash
# crontab 示例：每天 08:30（生产仍以 ④ 篇告警为主，脚本巡检做兜底）
30 8 * * * /opt/scripts/docker_daily_check.sh
```

> ⚠️ 巡检脚本只用只读命令；**不要在巡检脚本里放 `prune`、`rm`、`restart` 等写操作**。异常筛查只作提示，实际处置走变更流程。

---

## 6. 📏 健康基线

| 指标 | 健康范围 | 预警线 | 告警线 |
| :--- | :--- | :--- | :--- |
| 容器 CPU / 内存 | < 70% | 80% | 90% 或 OOMKilled |
| `/var/lib/docker` 使用率 | < 70% | 75% | 85% |
| 单容器日志大小 | ≤ 配置上限 | 接近上限 | 无上限（无 max-size） |
| 异常退出容器 | 0 | 1~2（有原因） | 持续增长 |
| 容器重启次数/天 | 0 | 1~3 | ≥ 5 |
| 虚悬镜像 / 已停容器 | 不持续增长 | 周增 > 10 | 大量堆积 |
| 资源限制覆盖率 | 100% 生产容器 | < 100% | 关键服务无限制 |
| 日志轮转覆盖率 | 100% 生产容器 | < 100% | 关键服务无轮转 |
| 特权容器 / docker.sock 挂载 | 0（或白名单） | 未登记项 | 未授权项 |

> ⚠️ 基线按业务规模校准；**"覆盖率"类指标是本篇的重点**——配置写进 daemon.json 不等于覆盖到所有存量容器，必须逐个 `docker inspect` 验证。

---

## 7. 📝 巡检报告模板与闭环

```text
## Docker 巡检报告
- 日期 / 班次 / 巡检人：
- 主机 / Docker 版本 / 存储驱动：
- 巡检类型：每日 / 每周 / 每月

### 巡检结果
| 检查项 | 状态 | 说明 |
| :--- | :--- | :--- |
| 容器状态 / 重启 | 正常/异常 | 最多重启次数： |
| CPU / 内存 / 磁盘 | 正常/异常 | /var/lib/docker：__% |
| 日志轮转覆盖率 | 正常/异常 | 未生效容器数： |
| 资源限制覆盖率 | 正常/异常 | 无限制容器数： |
| 安全项（特权/sock） | 正常/异常 | 未登记项： |
| 告警处理 | 正常/异常 | 未处理：__条 |

### 发现问题与处置
1. ...（当场修复 / 变更单号 / 遗留项与责任人、截止时间）

### 趋势与结论
与上周对比的变化点，是否需更新基线、告警规则或调优参数
```

闭环路径：

1. **隐患类**（磁盘 78%、某容器无 max-size）→ 登记 → 排期重建 → 复核关闭。
2. **故障类** → 转 [⑤ 篇](/docker-troubleshooting) 处置，回填巡检记录。
3. **复发类**（一月内 ≥ 2 次）→ 升级专项：参数进 [⑥ 篇](/docker-tuning)、告警补规则进 [④ 篇](/docker-alerting)。

---

## 8. ✅ 巡检速查表（一页纸）

| 频次 | 必查项 | 标准 |
| :--- | :--- | :--- |
| 每日 | 容器状态 / 重启 / 事件 | 无异常退出、重启不增长 |
| 每日 | `docker system df` + `df -h` | /var/lib/docker < 75% |
| 每日 | `docker stats --no-stream` | CPU/内存 < 70% |
| 每日 | dockerd 与 journalctl | active、无 error |
| 每周 | **日志轮转生效**（逐个 LogConfig） | 100% 有 max-size |
| 每周 | **资源限制生效**（逐个 HostConfig） | 100% 有 Mem/CPU 限制 |
| 每周 | 镜像 Tag / 虚悬 / 卷 | 无 latest、无堆积 |
| 每周 | 特权容器与 docker.sock 挂载 | 0 或白名单 |
| 每月 | 容量 / 版本补丁 / 恢复演练 | 余量充足、演练达标 |

> ✅ **系列收官标准**：Docker 七阶段落地后应达到——故障有手册（⑤）、异常有告警（④）、参数有依据（⑥）、健康有巡检（本篇）。本篇两个 `⭐` 检查项（日志轮转、资源限制的**存量生效验证**）是最容易漏、也最值得坚持的巡检动作。
