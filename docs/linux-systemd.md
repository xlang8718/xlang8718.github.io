# Linux systemd 深入：服务管理与启动排障

> **本文是「Linux 深化专题」的第 1 篇**，把 systemd 从「会敲 `systemctl restart`」推进到「能写对 unit、能看懂依赖关系、能定位启动慢和服务起不来」。命令与字段语义以 freedesktop.org 的 systemd 官方手册（`systemd.unit(5)`、`systemd.service(5)`、`systemd.timer(5)`、`journalctl(1)`、`systemd-analyze(1)`）为准。
>
> 相关阅读：[⑥ 服务部署与运维工具](/linux-service-deploy) · [⑧ 系统启动、内核与故障恢复](/linux-boot-kernel) · [⑨ 性能调优、压测与巡检](/linux-tuning-monitor) · [cgroup v2 深入](/linux-cgroup-v2) · [eBPF 可观测性诊断](/linux-ebpf)

---

## 1. 🧭 先建立整体认知

systemd 是 PID 1，不只是「服务启动器」，它同时管理**单元（unit）**、**挂载点**、**设备**、**定时器**、**切片（资源控制）**和**日志**。

| 单元类型 | 后缀 | 作用 |
| :--- | :--- | :--- |
| Service | `.service` | 一个进程/一组进程，日常最常用 |
| Target | `.target` | 一组单元的同步点，替代传统运行级别 |
| Timer | `.timer` | 定时触发，可替代 cron |
| Mount / Automount | `.mount` / `.automount` | 文件系统挂载 |
| Socket | `.socket` | 套接字激活 |
| Slice | `.slice` | cgroup 层级，用于资源归类（见 [cgroup v2 深入](/linux-cgroup-v2)） |
| Path | `.path` | 文件变化触发 |

**unit 文件搜索路径（优先级从高到低）**，改配置前先确认改的是哪一份：

```text
/etc/systemd/system/         # 管理员自定义、enable 生成的软链接，优先级最高
/run/systemd/system/         # 运行时生成，重启即失
/usr/lib/systemd/system/     # 发行版/软件包自带，升级会被覆盖
```

```bash
# 查看 systemd 实际加载的完整内容（含 drop-in 覆盖），排障第一步
systemctl cat nginx.service

# 只看生效的最终属性值，比 cat 更适合自动化比对
systemctl show nginx.service -p ExecStart -p Restart -p Type
```

> ⚠️ **不要直接编辑 `/usr/lib/systemd/system/` 下的厂商 unit**。正确做法是用 `systemctl edit <unit>` 生成 drop-in 片段（落在 `/etc/systemd/system/<unit>.d/*.conf`），软件包升级时不会丢失。

---

## 2. 📄 unit 文件的三段结构与易错字段

```ini
[Unit]
Description=Order API Service
Documentation=https://example.com/docs/order-api
After=network-online.service
Wants=network-online.service
# Requires= 是强依赖：被依赖单元停止时本单元也停止；Wants= 只是尽量一起拉起

[Service]
Type=simple
User=appuser
Group=appuser
WorkingDirectory=/opt/order-api
Environment=APP_ENV=prod
EnvironmentFile=/etc/order-api/env
ExecStart=/opt/order-api/bin/order-api --config /etc/order-api/app.yaml
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=5s
TimeoutStartSec=60s

[Install]
WantedBy=multi-user.target
```

### `Type=` 选错是最常见的坑

| Type | 语义 | 适用场景 |
| :--- | :--- | :--- |
| `simple`（默认） | fork 后 systemd 立即认为启动成功 | 进程在前台常驻，现代应用首选 |
| `exec` | 类似 simple，但等 `execve` 成功后才算启动完成 | 比 simple 更严格，适合想精确判定时 |
| `forking` | 主进程 fork 后退出，systemd 需靠 PIDFile 识别 | 传统 daemon 自后台化的老程序 |
| `oneshot` | 执行完就退出，可配合 `RemainAfterExit=yes` | 初始化脚本、一次性清理任务 |
| `notify` | 进程通过 sd_notify 主动上报 READY=1 | 需要精确就绪判定的服务 |
| `dbus` | 拿到 D-Bus 名称才算就绪 | D-Bus 服务 |

> 📌 官方手册明确指出：`Type=simple` 的服务 systemd 认为「立刻启动完成」，所以 **`systemd-analyze blame` 不会显示这类服务的耗时**（没有可测量的 activating 阶段）。想优化启动时间，看 `critical-chain` 而不是只盯 `blame`。

### ExecStart 不是 Shell

```text
# ❌ 错误：管道、重定向、分号、& 都不会被 Shell 解释，会被当成普通参数
ExecStart=/bin/echo hello > /tmp/a.log

# ✅ 正确：显式调用 Shell
ExecStart=/bin/sh -c '/opt/order-api/bin/dump > /var/log/order-api/dump.log 2>&1'
```

三条官方约束，写 unit 时务必记住：

1. `ExecStart=` 的**第一个参数（可执行程序）不能是变量**，必须是字面路径；建议一律写绝对路径。
2. 命令行**不支持 Shell 语法**；环境变量替换支持 `${FOO}`（整体一个参数）和 `$FOO`（按空白切分），字面 `$` 要写成 `$$`。
3. 默认没有 `ExecStop=` 时，systemd 发 `SIGTERM`，超时再发 `SIGKILL`；程序需要优雅退出就要自己处理 TERM。

---

## 3. 🎯 依赖关系：`After` 不等于「依赖」

```text
After=network-online.service     # 只保证顺序，不会把对方拉起来
Wants=network-online.service     # 尽量一起启动，对方失败不影响本单元
Requires=postgresql.service      # 强依赖，对方失败/停止会牵连本单元
BindsTo=postgresql.service       # 更强，对方消失本单元立即停止
```

> ⚠️ 高频事故：只写了 `After=network.target` 就以为「网络一定就绪」，服务启动时仍然连不上依赖。`network.target` 只表示网络栈被拉起，**不代表地址配置完成、路由可达**。需要「网络真正可用」应使用 `network-online.service` + `Wants=network-online.service`，并在应用侧加重试逻辑（这才是根本）。

---

## 4. 🔧 systemctl 操作速查

| 动作 | 命令 | 说明 |
| :--- | :--- | :--- |
| 重载配置 | `systemctl daemon-reload` | 改完 unit 文件**必须**执行，否则不改生效 |
| 启用并立即启动 | `systemctl enable --now order-api.service` | 装完服务一步到位 |
| 看状态 | `systemctl status order-api.service -l` | `-l` 不截断长行，附带最近日志 |
| 看是否开机自启 | `systemctl is-enabled order-api.service` | 返回 `enabled`/`disabled`/`static` |
| 列出运行中单元 | `systemctl list-units --type=service --state=running` | |
| 列出失败单元 | `systemctl list-units --failed` | 巡检必查 |
| 屏蔽（比 disable 更狠） | `systemctl mask <unit>` | 建软链接到 `/dev/null`，手工也起不来 |
| 临时改资源属性 | `systemctl set-property order-api.service MemoryMax=2G` | 立即生效并持久化到 drop-in |
| 校验 unit 语法 | `systemd-analyze verify /etc/systemd/system/order-api.service` | 上线前跑一遍 |
| 检查安全加固评分 | `systemd-analyze security order-api.service` | 给出暴露面清单与评分 |

---

## 5. ⏰ 用 timer 替代零散 crontab

```ini
# /etc/systemd/system/log-cleanup.timer
[Unit]
Description=Daily log cleanup

[Timer]
OnCalendar=*-*-* 03:20:00
Persistent=true          # 关机错过执行时间，开机后补跑一次
AccuracySec=1min         # 允许合并触发窗口，降低唤醒开销
Unit=log-cleanup.service

[Install]
WantedBy=timers.target
```

```bash
# 校验时间表达式（官方提供的 calendar 解析器），别靠猜
systemd-analyze calendar 'Mon *-*-* 02:00:00'
systemd-analyze calendar '*-*-* 03:20:00'

systemctl daemon-reload
systemctl enable --now log-cleanup.timer
systemctl list-timers --all          # 看下次/上次触发时间
journalctl -u log-cleanup.service --since 'today'
```

相比 cron 的收益：统一的 journal 日志、可声明依赖、支持 `Persistent`、可用 `RandomizedDelaySec` 打散大批任务，避免整点惊群。

---

## 6. 📜 journald：日志查得快，也要管得住

```bash
# 按单元 + 本次启动 + 时间段 + 级别组合查询
journalctl -u order-api.service -b -p warning --since '2026-12-07 09:00' --until '2026-12-07 10:00'

# 实时跟踪（等价于 tail -f）
journalctl -u order-api.service -f -o short-precise

# 按内容正则过滤（全小写模式默认忽略大小写）
journalctl -u order-api.service -g 'timeout|refused'

# 内核环缓冲
journalctl -k -b

# 查看磁盘占用与清理
journalctl --disk-usage
journalctl --vacuum-size=2G
journalctl --vacuum-time=14d
```

> ⚠️ **默认 journal 可能是易失的**。若 `/var/log/journal` 目录不存在，日志只存内存，重启即丢，事后无法追查故障。生产环境应创建该目录（并 `systemd-tmpfiles --create --prefix /var/log/journal`）或在 `/etc/systemd/journald.conf` 中设置 `Storage=persistent`、`SystemMaxUse=`、`RuntimeMaxUse=`，把日志盘容量纳入监控。

---

## 7. 🐢 启动耗时与「服务起不来」四步定位

```bash
# 启动总耗时拆解（kernel / initrd / userspace）
systemd-analyze time

# 各单元耗时排序（注意：不显示 Type=simple）
systemd-analyze blame

# 关键链路，看谁真正卡在关键路径上
systemd-analyze critical-chain multi-user.target
systemd-analyze critical-chain order-api.service

# 导出可视化（离线分析用）
systemd-analyze plot > /tmp/boot.svg
```

**四步排障法**：

```text
① 看状态：systemctl status <unit> -l          → 确认 active/failed、退出码、最近日志
② 看日志：journalctl -u <unit> -b -n 200      → 拿真实报错（权限/端口/配置/依赖）
③ 验语法：systemd-analyze verify <unit-file>  → 排除 unit 写错、drop-in 冲突
④ 手动跑：sudo -u <运行用户> <ExecStart 原样命令>  → 复现；能跑通说明是环境差异（Environment/PAM/cgroup/权限）
```

| 现象 | 常见根因 | 处理 |
| :--- | :--- | :--- |
| `status=203/EXEC` | 路径不存在、无执行权限、解释器缺失 | 用绝对路径、`chmod +x`、检查 shebang |
| `status=217/USER` | `User=` 指定的用户不存在 | 先建系统账号 |
| `status=1/FAILURE` 立即退出 | 前台进程被写成 daemon 化、配置错误 | 改 `Type=simple`、看应用日志 |
| `start request repeated too quickly` | `Restart=always` + 反复失败触发启动速率限制 | 先修根因，再调 `StartLimitIntervalSec`/`StartLimitBurst` |
| 改了 unit 不生效 | 忘了 `daemon-reload` 或改错了路径 | `systemctl cat` 确认实际加载内容 |
| 服务起得来但连不上网络 | 只写了 `After=network.target` | 换 `network-online.service` + 应用侧重试 |

---

## 8. 🧪 dev / prod 差异化建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| unit 管理 | 可直接改 `/etc/systemd/system/` 试验 | 用配置管理（Ansible 等）下发，`systemctl edit` 生成 drop-in |
| 日志 | 允许 `Storage=auto` | 必须持久化、设 `SystemMaxUse`、接入集中日志 |
| Restart 策略 | `on-failure` 便于暴露问题 | `on-failure` + 告警；避免 `always` 掩盖崩溃循环 |
| 权限 | 可放宽排障 | 最小权限：`User=` 专用账号、配合 `systemd-analyze security` 收敛 |
| 定时清理 | 随用随建 | timer + `Persistent=true` + 执行结果纳入巡检 |
| 变更前 | — | `systemd-analyze verify` + 变更单 + 回滚预案 |

> ⚠️ 生产变更三件套：`systemctl cat` 留证 → `systemd-analyze verify` 校验 → `daemon-reload` 后 `restart` 并 `journalctl -f` 观察。切勿在多个服务间批量 `restart` 而不确认依赖顺序。

---

## 9. 📌 可填写 unit 模板

```ini
[Unit]
Description=<服务描述>
Documentation=<内部文档地址>
After=network-online.service
Wants=network-online.service

[Service]
Type=simple
User=<运行账号>
Group=<运行组>
WorkingDirectory=<工作目录>
EnvironmentFile=-/etc/<应用>/env        # 前缀 - 表示文件缺失不报错
ExecStart=<可执行文件绝对路径> <参数>
ExecReload=/bin/kill -HUP $MAINPID
Restart=on-failure
RestartSec=5s
TimeoutStopSec=30s
# 资源限制（对应 cgroup v2，详见 cgroup v2 深入）
MemoryMax=2G
CPUQuota=200%

[Install]
WantedBy=multi-user.target
```

---

## 10. ⚠️ 常见坑汇总

1. **`ExecStart` 第一个参数用变量** —— 官方明确禁止，会直接报 203/EXEC。
2. **在 unit 里写管道/重定向** —— 不是 Shell，必须 `/bin/sh -c`。
3. **`After` 当成 `Requires`** —— 只保证顺序，不保证对方被拉起、更不保证「网络可用」。
4. **改完不 `daemon-reload`** —— 配置没重载，排查半天白费。
5. **直接改厂商 unit** —— 软件包升级覆盖，改动消失。
6. **只看 `blame` 判定启动慢** —— 对 `Type=simple` 服务无效，要结合 `critical-chain` 与应用自身日志。
7. **journal 非持久化** —— 重启后无日志可查，故障复盘断线。
8. **用 `Restart=always` 掩盖崩溃** —— 应配合告警与启动速率限制，避免无限重启风暴。

---

## 11. 一屏速查

```bash
systemctl cat <unit>                        # 看实际生效的 unit 内容
systemctl edit <unit>                       # 生成 drop-in 覆盖
systemctl daemon-reload                     # 重载配置
systemctl enable --now <unit>                # 启用并启动
systemctl status <unit> -l                  # 状态 + 最近日志
systemctl list-units --failed                # 所有失败单元
systemd-analyze verify <unit-file>           # 语法校验
systemd-analyze security <unit>              # 安全加固评分
systemd-analyze blame | head -20             # 启动耗时（simple 不显示）
systemd-analyze critical-chain               # 关键链路
journalctl -u <unit> -b -p warning -n 100    # 本次启动的告警日志
journalctl -u <unit> -f                      # 实时跟踪
systemctl list-timers --all                  # 定时器清单
```
