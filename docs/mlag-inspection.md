# M-LAG 巡检工作清单

> **本文是「Network / M-LAG」运维系列的第 ⑦ 篇（收官篇）**，把 [③~⑥ 篇](/mlag-daily-ops) 里分散的检查项收敛成**日 / 周 / 月三级巡检清单**，配套可落地的巡检脚本与健康基线，目标是"异常在变成故障之前被发现"。
>
> 相关阅读：[M-LAG 链路聚合技术](/M-LAG) · [③ 日常操作速查](/mlag-daily-ops) · [④ 监控告警建设](/mlag-alerting) · [⑤ 故障处理手册](/mlag-troubleshooting) · [⑥ 性能调优指南](/mlag-tuning)

---

## 1. 🧭 巡检总览：三级频次 + 一条主线

| 频次 | 重点 | 覆盖内容 |
| :--- | :--- | :--- |
| 每日（10 分钟） | 活着没、错没多 | 配对状态、peer-link/DAD、端口与错误包、告警、日志 |
| 每周（30 分钟） | 变没变、对不对 | 配置一致性、两端配置对称、备份有效性、容量趋势 |
| 每月（半天） | 顶不顶得住 | 容量评估、版本补丁、故障演练、基线回顾 |

主线口诀：**配对成功 → peer-link 与心跳正常 → 两端配置一致 → 容量有余量 → 备份可恢复**。任何一条断了，转 [⑤ 故障处理手册](/mlag-troubleshooting) 处置。

> ⚠️ 巡检发现的问题要**闭环**：当场修 / 进变更单 / 登记遗留项。只写"正常"两个字的巡检等于没巡检。

---

## 2. 📅 每日巡检清单

### 2.1 一屏状态命令（两端各执行一遍并对比）

```text
display dfs-group 1 m-lag brief                  # 总体配对与主备
display dfs-group 1 node 1 m-lag                # 成员口配对判据
display dfs-group 1 peer-link                   # peer-link
display m-lag dual-active detection status      # 双主检测
display dfs-group 1 heartbeat                  # 心跳
display interface brief                        # 端口 UP/DOWN、Error-down
display interface counters errors              # 错误包/丢包
display alarm active                           # 活动告警
display cpu-usage
display memory-usage
```

### 2.2 每日记录表

| 检查项 | 判定标准 | 结果 | 异常处置 |
| :--- | :--- | :--- | :--- |
| 两端 `Status` | 均为 `active(*)-active` | ☐ 正常 ☐ 异常 | ⑤ 篇第 3 章配对失败 |
| 成员口 `Port State` | 全部 Up | ☐ 正常 ☐ 异常 | ⑤ 篇第 6 章 |
| peer-link | UP、无异常 | ☐ 正常 ☐ 异常 | ⑤ 篇第 5 章 |
| DAD 双主检测 | 正常、心跳可达 | ☐ 正常 ☐ 异常 | ⑤ 篇第 5 章（P1） |
| Error-down 端口 | 0 个（预期外） | ☐ 正常 ☐ 异常 | 先查 peer-link，勿手工拉起 |
| 错误包/CRC 计数 | 较昨日不增长 | ☐ 正常 ☐ 异常 | 查光模块/线缆 |
| CPU / 内存 | 均 < 70% | ☐ 正常 ☐ 异常 | 容量评估 |
| 活动告警 | 无未处理 P1/P2 | ☐ 正常 ☐ 异常 | 按 ④ 篇分级响应 |
| 日志中 M-LAG 事件 | 无 flap / 双主 / 重新协商异常 | ☐ 正常 ☐ 异常 | `display logbuffer` 定位 |

> 📌 交换机命令的过滤语法（`| include` 等）随版本不同；若不支持，导出全量日志后离线检索。巡检输出建议直接归档为当日快照文件，便于日后对比。

---

## 3. 📆 每周巡检清单

| 检查项 | 命令 / 方法 | 判定标准 |
| :--- | :--- | :--- |
| 配置一致性 | `display dfs-group consistency-check global` | 无未白名单化的差异 |
| 接口一致性 | `display dfs-group consistency-check interface m-lag 1` | 两端对称 |
| STP 一致性 | `display dfs-group 1 m-lag check stp` | 两端一致 |
| V-STP 状态 | `display stp v-stp` | 状态正常、无异常震荡 |
| 一致性功能状态 | `display dfs-group consistency-check status` | 功能处于运行 |
| 白名单审计 | `display m-lag consistency-check whitelist status` | 每项差异均有说明 |
| 配置备份 | 导出 `display current-configuration` | 本周存在、异地归档、可比对 |
| 容量趋势 | 成员口/上行/peer-link 利用率周视图 | peer-link 常态 < 50% |
| 变更核对 | 本周变更单 vs 两端配置 | 完全对称、无临时改动遗留 |

```text
display version                                 # 版本与补丁
display device                                  # 单板/电源/风扇
display dfs packet statistics                   # 协议报文统计
```

> ⚠️ **每周必查"配置漂移"**：M-LAG 两台设备只改一台，当下往往不报错，但会在下一次链路抖动或重启时变成流量黑洞（见 [③ 篇](/mlag-daily-ops) 第 5 章）。一致性检查是唯一低成本的发现手段。

---

## 4. 🗓️ 每月巡检清单

| 项目 | 内容 | 产出 |
| :--- | :--- | :--- |
| 容量评估 | 按 [⑥ 篇](/mlag-tuning) 模型复核：单台能否承载全部业务、peer-link 能否承载最坏绕行流量 | 扩容/调整建议 |
| 故障演练 | 在 dev 或维护窗口演练至少 1 个场景（成员口 / 上行 / 单台设备） | 收敛时间记录 |
| 版本与补丁 | 对照厂商安全通告评估补丁/版本 | 升级变更单 |
| 备份恢复演练 | 用备份配置在实验室重建，验证可用 | 演练记录 |
| 告警规则回顾 | [④ 篇](/mlag-alerting) 规则的漏报/误报、静默规则审计 | 规则调整清单 |
| 巡检回顾 | 本月异常项是否全部闭环 | 遗留项清单 |

> ⚠️ prod 故障演练必须走变更单、低峰执行、业务方确认；**双主检测、peer-link Down 类 P1 告警在演练期间也不得静默**。

---

## 5. 🤖 巡检脚本化（只读账号 + 密钥认证）

把每日命令固化成脚本，通过 SSH 批量采集两端输出并归档。以下为**示意模板**，设备登录方式、命令回显分页（`screen-length 0` 类设置）与提示符按实际环境调整：

```bash
#!/bin/bash
# mlag_daily_check.sh —— 采集两台 M-LAG 设备巡检输出（只读账号）
# 认证：SSH 密钥（禁止在脚本中写明文口令），设备地址用文档示例地址
DEVICES=(192.168.0.201 192.168.0.202)
OUTDIR=/var/log/mlag_check/$(date +%F)
mkdir -p "$OUTDIR"

CMDS=(
  "display dfs-group 1 m-lag brief"
  "display dfs-group 1 node 1 m-lag"
  "display dfs-group 1 peer-link"
  "display m-lag dual-active detection status"
  "display interface brief"
  "display interface counters errors"
  "display alarm active"
)

for dev in "${DEVICES[@]}"; do
  out="$OUTDIR/$dev.txt"
  echo "===== $(date '+%F %T') $dev =====" > "$out"
  for c in "${CMDS[@]}"; do
    echo "----- $c -----" >> "$out"
    ssh -o BatchMode=yes -o ConnectTimeout=5 <只读账号>@"$dev" "$c" >> "$out" 2>&1
  done
done

# 简单异常筛查：出现 Down / inactive / Error-down / 双主关键字即提示人工复核
grep -iE "inactive|Error-down|dual-active|down" "$OUTDIR"/*.txt \
  && echo "!! 发现疑似异常，请人工复核" || echo "巡检采集完成"
```

```bash
# crontab 示例：每天 08:30 采集（生产环境仍以 ④ 篇告警为主，脚本巡检做兜底）
30 8 * * * /opt/scripts/mlag_daily_check.sh
```

> ⚠️ 脚本中的 `down` 关键字会命中正常输出里的字段名（误报），**筛查结果只作提示，不能自动判定故障**；判定仍依赖第 2.2 节的人工/网管确认。SSH 只读账号、密钥认证、操作审计三件事在 prod 一个都不能少。

---

## 6. 📏 健康基线

建立"什么算正常"的标准，巡检结果才有判断依据：

| 指标 | 健康范围 | 预警线 | 告警线 |
| :--- | :--- | :--- | :--- |
| M-LAG 配对状态 | 两端 `active-active` | — | 出现 `inactive`/`Invalid` |
| peer-link 状态 | UP | 单成员链路退出 | 整体 Down |
| DAD 心跳 | 正常可达 | 心跳抖动 | 不可达（P1） |
| peer-link 利用率 | < 50% | 70% | 80% 持续 5min |
| 成员口/上行利用率 | < 60% | 75% | 90% |
| CPU / 内存 | < 70% | 80% | 90% |
| 错误包/CRC 计数 | 不增长 | 缓慢增长 | 持续快速增长 |
| 配置一致性 | 无差异 | 出现 Type 2 差异 | 出现关键配置差异 |
| 故障收敛时间 | 达到设计基线 | 较基线劣化 20% | 明显劣化或业务中断 |

> ⚠️ 基线值须按本网络规模与设备规格校准，并随扩容演进更新；收敛时间基线必须通过实验室/维护窗口演练测得，不能拍脑袋填。

---

## 7. 📝 巡检报告模板

```text
## M-LAG 巡检报告
- 巡检日期 / 班次：
- 巡检人：
- M-LAG 系统 / 设备：DeviceA、DeviceB（示例）
- 巡检类型：每日 / 每周 / 每月

### 巡检结果
| 检查项 | 状态 | 说明 |
| :--- | :--- | :--- |
| 配对状态 | 正常/异常 | |
| peer-link / DAD | 正常/异常 | |
| 端口与错误包 | 正常/异常 | 最大错误包计数： |
| 配置一致性 | 正常/异常 | 差异项： |
| 容量与利用率 | 正常/异常 | peer-link 峰值：__% |
| 告警处理 | 正常/异常 | 未处理：__条 |

### 发现问题与处置
1. ...（当场修复 / 变更单号 / 遗留项与责任人、截止时间）

### 趋势与结论
与上周对比的变化点，是否需要更新基线、告警规则或故障处理手册
```

### 异常闭环路径

1. **判定影响面**：无影响（隐患）/ 有影响（故障）。
2. **隐患类**：登记 → 排期修复 → 复核关闭（如错误包缓慢增长、容量逼近预警线）。
3. **故障类**：转 [⑤ 篇](/mlag-troubleshooting) 分层排障，处置后回填巡检记录。
4. **复发类**：一月内出现 ≥ 2 次 → 升级专项（容量进 [⑥ 篇](/mlag-tuning)、告警补规则进 [④ 篇](/mlag-alerting)）。

---

## 8. ✅ 巡检速查表（一页纸）

| 频次 | 必查项 | 标准 |
| :--- | :--- | :--- |
| 每日 | 配对状态 | 两端 `active-active`、Port State Up |
| 每日 | peer-link / DAD | UP、心跳正常、无 Error-down |
| 每日 | 错误包 / CPU / 内存 | 不增长、< 70% |
| 每日 | 活动告警与日志 | 无未处理 P1/P2 |
| 每周 | 配置一致性 | 无未说明差异 |
| 每周 | 备份有效性 | 异地归档、可比对 |
| 每月 | 容量评估 | 单台可承载全部业务 |
| 每月 | 故障演练 | ≥ 1 个场景、收敛时间达标 |
| 每月 | 版本补丁 / 告警规则 | 评估完毕、静默规则已审计 |

> ✅ **系列收官标准**：M-LAG 七阶段落地后，该场景应达到——故障有手册（⑤）、异常有告警（④）、容量有模型（⑥）、健康有巡检（本篇）、操作有规范（③）。本文的清单结构可直接复用为其他网络设备（堆叠、VRRP、VXLAN）的巡检模板骨架。
