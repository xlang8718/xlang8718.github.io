# Docker Compose 巡检工作清单
---

> 📌 **系列说明**：本文是「Docker Compose 专题系列」第 8 篇（收官篇），承接[生产部署、systemd 托管与资源治理](/docker-compose-production)、[常见故障排查](/docker-compose-troubleshooting)与[性能与资源调优](/docker-compose-tuning)，把前面的部署、排障、调参沉淀为**可重复执行的日常巡检动作**。目标是「在故障发生前发现偏离基线」。

Compose 巡检的核心不是「跑一遍命令」，而是**项目维度**的盘点：配置是否漂移、容器是否健康、资源是否有边界、数据是否可恢复、日志是否可控。单机 Compose 没有编排平台的自愈与调度，巡检更要兜住「改了没生效」「重启后没起来」「悄悄吃满磁盘」这类隐形问题。本文以 v2（`docker compose` 插件，v1 已退役）为主，所有字段、命令、阈值**以随版本官方手册为准**，阈值按业务基线调整。

---

## 🧭 一、巡检总览

| 维度 | 关注点 | 主要命令 |
| :--- | :--- | :--- |
| 项目 | 哪些 Compose 项目在跑、配置路径是否漂移 | `docker compose ls` |
| 配置 | 渲染结果是否与预期一致、有无漂移 | `docker compose config` |
| 容器 | 状态、退出码、重启次数、健康检查 | `ps -a` / `inspect` |
| 资源 | CPU / 内存 / PIDs 是否在界内 | `stats` / cgroup |
| 网络 | 端口映射、服务名 DNS、外部连通 | `port` / `exec` |
| 存储 | 命名卷、挂载、磁盘占用、备份 | `config --volumes` / `system df` |
| 日志 | 轮转是否生效、有无异常刷屏 | `logs` / `LogConfig` |
| 生命周期 | systemd 自启、开机恢复、回滚路径 | `systemctl status` |

三条巡检铁律：

1. **只读优先**：巡检命令不应改变系统状态；`down -v`、`prune`、`--force-recreate` 属于变更，不进巡检脚本。
2. **先固定范围**：用 `-f` 显式指定与生产一致的 compose 文件，避免在不同目录执行导致项目名/相对路径漂移。
3. **留痕对比**：每次归档结果，与基线比「偏离」而非只看「绝对值」。

> ⚠️ 本文所有项目名、路径、服务名、端口、仓库名均为示例占位符；阈值是教学基线，需按实际容量与 SLA 校准。

---

## 📅 二、每日巡检清单（分钟级，看异常）

```bash
# 1) 项目清单：确认在跑的项目与配置文件路径
docker compose ls

# 2) 容器状态：含已停止，一眼看异常退出/重启
docker compose -f /opt/webstack/compose.yaml -f /opt/webstack/compose.prod.yaml ps -a

# 2b) 若用 systemd 托管，先确认 unit 状态（oneshot 的 active(exited) 属正常）
systemctl status webstack.service --no-pager

# 3) 异常退出 / 重启次数异常（RestartCount 持续增长要查）
docker compose ps --format 'json' | grep -iE 'exited|restarting' || echo "no abnormal container"

# 4) 资源瞬时快照（一次性，不阻塞）
docker compose stats --no-stream

# 5) 健康检查状态（配置了 healthcheck 的服务）
docker inspect --format '{{.Name}} {{.State.Health.Status}}' <container>

# 6) 最近事件：die / oom / health_status 是重点
docker compose events --since 24h --until 0s 2>/dev/null | grep -iE 'die|oom|health_status' || echo "no critical events"

# 7. 磁盘与空间构成
docker system df
```

每日记录表（可填写）：

| 检查项 | 期望 | 实测 | 结果 |
| :--- | :--- | :--- | :--- |
| 项目状态 | 全部 Up / healthy | ____ | ☐ |
| 无异常退出 / 反复重启 | RestartCount 稳定 | ____ | ☐ |
| 资源Usage 在界内 | CPU/内存未持续顶格 | ____ | ☐ |
| 无 OOM / die 事件 | 事件列表为空 | ____ | ☐ |
| 磁盘余量 | 低于基线阈值 | ____ | ☐ |
| 日志无异常刷屏 | 无大量 ERROR/堆叠 | ____ | ☐ |

---

## 📆 三、每周巡检清单（两个「改了没生效」必查）

### 3.1 ⭐ 坑一：日志轮转是否真的写进容器

`logging.options.max-size/max-file` **只对新建容器生效**（见第 ⑤ 篇）。改了配置却没重建容器，是「配了等于没配」的高频坑。

```bash
# 逐个检查容器 LogConfig：map[] 为空表示没有轮转配置（不合格）
docker inspect --format '{{.Name}} => {{json .HostConfig.LogConfig.Config}}' $(docker compose ps -q)

# 直接看单个容器日志实际占用
docker inspect --format '{{.LogPath}}' <container>
du -h <上一步输出的日志文件>
```

判定：`LogConfig` 里应有 `max-size` / `max-file`；为空或与实际不符，说明改配置后没重建容器，需 `up -d --force-recreate <service>`（见第 ⑤ 篇）。

### 3.2 ⭐ 坑二：资源限制是否真的落到容器

配置写了 `mem_limit` / `cpus` / `pids_limit`，但要看是否真进了容器 HostConfig，以及是否被单机不生效的 `deploy` 字段替代。

```bash
# 逐个容器看 HostConfig 的资源字段（缺失即为未生效）
docker inspect <container> \
  --format 'mem={{.HostConfig.Memory}} cpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}}'

# 渲染后的最终配置（确认服务级字段存在，而非只写在 deploy 里）
docker compose -f compose.yaml -f compose.prod.yaml config --services
```

### 3.3 配置漂移检查

```bash
# 渲染结果与版本库基线对比（差异即漂移，需人工确认是否预期变更）
docker compose -f compose.yaml -f compose.prod.yaml config > /tmp/rendered.yaml
diff -u /opt/webstack/rendered.baseline.yaml /tmp/rendered.yaml || true

# 是否有游离/孤儿容器（改配置后遗留的旧容器）
docker compose ps --all
```

要点与坑：

- **相对路径相对 base 文件解析**：换目录执行会挂错配置（见第 ④ 篇），巡检要固定工作目录或用绝对路径 `-f`。
- **多文件覆盖顺序**：`-f` 后者覆盖前者，渲染结果以 `config` 为准，别凭记忆判断。
- **配置漂移**：有人手工 `docker run` 或改了文件没走发布流程，渲染结果与基线不一致要追变更单。

### 3.4 其他周检项

```bash
docker system df                          # 镜像/容器/构建缓存/卷 占盘构成
docker compose images                     # 各服务实际镜像与 tag
docker compose top                        # 容器内进程，识别异常常驻进程
docker compose config --services          # 服务清单是否齐全
```

---

## 🗓️ 四、每月巡检清单

| 检查项 | 命令 / 动作 | 期望 |
| :--- | :--- | :--- |
| 镜像版本 | `docker compose images` 核对 tag | 无 `latest`、与发布记录一致 |
| 镜像漏洞 | `docker scout cves <image>`（工具随版本核对） | 高危已处置或有豁免记录 |
| 备份有效性 | 对命名卷做一次备份+恢复演练 | 可恢复、有演练记录 |
| 日志留存 | 核对 `max-size/max-file` 与磁盘余量 | 轮转生效、无撑爆风险 |
| 证书/密钥有效期 | 检查挂载的证书/密钥到期时间 | 有续期计划 |
| systemd 自恢复 | 重启机器后 `ps` 验证服务自起 | 符合预期 |
| 回滚路径 | 核对上一版镜像 tag 是否可拉取 | 可回滚 |
| 基线复核 | 对比本月指标与基线表 | 偏离已解释 |

---

## 🤖 五、只读巡检脚本（输出归档，不改状态）

```bash
#!/usr/bin/env bash
# compose_daily_check.sh —— Compose 项目每日只读巡检
# 用法：在项目目录执行，或 COMPOSE_PROJECT_DIR 指定目录
set -u
DIR="${COMPOSE_PROJECT_DIR:-$(pwd)}"
OUT="/tmp/compose-check-$(date +%F).log"

{
  echo "===== 巡检时间: $(date '+%F %T') ====="
  echo "===== 工作目录: $DIR ====="
  cd "$DIR" || exit 1

  echo "--- 项目清单 ---"
  docker compose ls

  echo "--- 容器状态 ---"
  docker compose ps -a

  echo "--- 退出/重启异常 ---"
  docker inspect --format '{{.Name}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restart={{.RestartCount}}' \
    $(docker compose ps -q) 2>/dev/null

  echo "--- 资源快照 ---"
  docker compose stats --no-stream

  echo "--- 磁盘 ---"
  docker system df

  echo "--- 命名卷 ---"
  docker compose config --volumes

  echo "--- 渲染配置差异（人工比对基线）---"
  docker compose config --quiet && echo "config 渲染通过"
} > "$OUT" 2>&1

echo "巡检结果已写入 $OUT"
```

```bash
# crontab 示例：每天 08:30（告警仍以第 ④ 篇监控为主，脚本巡检做兜底）
# 30 8 * * * cd /opt/webstack && /usr/bin/bash /opt/webstack/compose_daily_check.sh
```

脚本设计要点：

- **纯只读**：只用 `ls` / `ps` / `stats` / `config` / `df` / `inspect`，**绝不放 `down` / `up` / `prune` / `rm` / `CLEAR` / `RESET` / `ALTER` 等变更命令**。
- **输出归档**：追加时间与目录到日志，便于追溯；脚本外发前对日志做脱敏。
- **容器名占位**：示例中的 `webstack` 为占位服务名，实际按项目替换。
- **路径占位**：`/opt/webstack`、`/tmp` 为示例路径，以实际环境为准。

---

## 📏 六、健康基线（示例表，按业务调整）

| 指标 | 健康基线 | 预警 | 说明 |
| :--- | :--- | :--- | :--- |
| 容器状态 | 全部 Up / healthy | 出现 Exited / Restarting | 结合 `inspect` 退出码 |
| RestartCount | 长期为 0 | 持续增长 | 反复重启必查根因 |
| OOMKilled | 0 | ≥1 | 内存上限不足或泄漏 |
| 内存使用率 | < 上限 70% | 持续 > 85% | 留突发余量 |
| CPU 使用率 | < 上限 70% | 持续接近 100% / 节流 | 查 `cpu.stat` |
| 根分区使用率 | < 70% | > 85% | 防撑爆 |
| 命名卷备份 | 最近一次成功 | 超期未备份 | 含恢复演练 |
| 日志占用 | 轮转生效 | 单文件触顶未轮转 | 改配置需重建容器 |
| 配置渲染 | 与基线一致 | 出现漂移 | 追变更单 |

> ⚠️ 阈值为通用教学示例，**不是官方硬指标**；生产按 SLA 与历史基线校准，并在第 ④ 篇配置对应告警。

---

## 🧯 七、dev / prod 巡检差异

| 维度 | dev | prod |
| :--- | :--- | :--- |
| 频率 | 出问题再查 | 日/周/月三级固定巡检 |
| 脚本 | 可随意重建验证 | 只读，输出归档，变更走审批 |
| 阈值 | 宽松 | 贴近 SLA，偏离即告警 |
| 日志外发 | 无要求 | 脱敏后再外发 |
| 备份 | 可不演练 | 定期恢复演练并留痕 |
| 变更 | 巡检中可直接修 | 巡检只记录，修复走变更单 |

---

## 🧰 八、常见坑速查

- **巡检命令改变了状态**：`events` 不设时间窗会挂住；误用 `down -v` 会删卷——巡检脚本必须只读。
- **只看 Up 不看 healthy**：容器 Up 但健康检查失败，服务实际不可用。
- **重启次数被忽略**：`RestartCount` 悄悄增长，是内存泄漏 / 依赖未就绪的信号。
- **日志撑爆磁盘**：`max-size/max-file` 配了没重建容器，等于没配（见第 ⑤⑥ 篇）。
- **配置漂移没发现**：有人手工改了容器或文件，巡检不比对 `config` 渲染就发现不了。
- **备份「有」不等于「能恢复」**：必须做恢复演练，尤其命名卷（见第 ⑥ 篇 `down -v` 事故）。
- **把示例阈值当官方标准**：基线要按业务实测，本文数值仅为起点。

---

## 📝 九、巡检报告模板（可填写）

```text
## Compose 巡检报告
日期：____    项目：____    执行人：____    工作目录：____

### 巡检结果
- 容器状态：____（Up/healthy 数量，异常数量）
- 资源使用：CPU ____ / 内存 ____ / 磁盘 ____
- 配置渲染：____（与基线一致 / 存在漂移）
- 备份状态：____（最近成功时间 / 是否演练）

### 发现问题与处置
| 问题 | 等级 | 证据（脱敏） | 处置单号 | 责任人 |
| :--- | :--- | :--- | :--- | :--- |
| ____ | ____ | ____ | ____ | ____ |

### 结论与跟进
- 总体结论：____（正常 / 有隐患 / 需立即处理）
- 跟进事项与截止日期：____

### 版本边界备注
- Compose 版本 / 运行时：____    阈值调整说明：____
```

---

## 📚 参考来源与整理说明

- Docker 官方文档：`docker compose ls`（项目清单）、`ps`（`-a` 含停止容器、`--format`）、`inspect`（`RestartCount` / `State.ExitCode` / `State.OOMKilled`）、`stats`（`--no-stream` / `--format` / `-a`）、`config`（`-q` / `--volumes` / `--services` 渲染校验）、`events`（`--since` / `--until` 时间窗）、`system df`（磁盘构成）、`top`（容器进程）。文档链接：https://docs.docker.com/reference/cli/docker/compose/ 、https://docs.docker.com/reference/cli/docker/compose/ps/ 、https://docs.docker.com/reference/cli/docker/compose/stats/ 、https://docs.docker.com/reference/cli/docker/compose/config/ 。
- 命令选项、字段名与阈值**以随版本官方手册为准**；阈值按业务基线调整，本文未固化未经核实的取值；v1（`docker-compose` 连字符，Python，已退役）不作为方案，统一以 v2（`docker compose` 插件）为主。
- 文中服务名 `webstack`、路径 `/opt/webstack` 与 `/tmp`、示例镜像与端口均为占位符，不含任何真实主机、账号、口令、邮箱、手机号或公网地址；巡检日志外发前必须脱敏。
- 整理说明：本文按「总览 → 日检 → 周检 → 月检 → 只读脚本 → 基线 → dev/prod → 坑 → 报告模板」组织，落点在「项目维度的可重复巡检」；与同系列保持统一专题式样式，不套 ①~⑦ 生命周期编号。至此 Docker Compose 专题系列 8 篇收官。
