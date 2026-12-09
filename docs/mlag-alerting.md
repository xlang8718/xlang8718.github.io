# M-LAG 监控告警建设

> **本文是「Network / M-LAG」运维系列的第 ④ 篇**，解决一个很实际的问题：M-LAG 故障往往先表现为"业务偶发丢包"而不是设备宕机，靠人看设备根本发现不了。本文给出采集通道、指标清单、分级告警规则与噪声治理，把隐患变成告警。
>
> 相关阅读：[M-LAG 链路聚合技术](/M-LAG) · [③ 日常操作速查](/mlag-daily-ops) · [⑤ 故障处理手册](/mlag-troubleshooting) · [⑦ 巡检工作清单](/mlag-inspection)

---

## 1. 🧭 监控对象分层

M-LAG 的监控不能只盯"设备活着没"，要覆盖四个层次：

| 层次 | 监控对象 | 典型异常 |
| :--- | :--- | :--- |
| 设备层 | CPU、内存、单板/电源/风扇、温度 | 设备过载、硬件告警 |
| 链路层 | 成员口 Eth-Trunk、peer-link、上行口、DAD 链路 | 端口 Down、成员链路退出、误码 |
| 协议层 | DFS Group 状态、配对状态、心跳、V-STP | 配对失败、心跳中断、双主 |
| 转发层 | MAC/ARP 表项同步、错误包、丢包、peer-link 带宽 | MAC 漂移、环路、单向不通 |

> 📌 **核心思路**：链路层与协议层的状态变化（ flap / 配对失效 / 双主检测触发）才是 M-LAG 特有且最该告警的信号；CPU/内存/端口这类通用指标由设备监控体系统一覆盖，本文不重复建设。

---

## 2. 📡 四条采集通道怎么选

| 通道 | 适合采集 | 优点 | 局限 |
| :--- | :--- | :--- | :--- |
| SNMP Trap | 状态突变（端口 Down、协议状态变化、双主检测触发） | 实时、设备主动上报 | 依赖 Trap 开关与 MIB 定义，报文可能丢失 |
| Syslog | 详细事件与排障上下文 | 信息最全、便于追溯 | 文本非结构化、量大 |
| Telemetry（gNMI/NETCONF 等） | 高频指标（计数器、带宽、表项） | 精度高、适合趋势 | 需要设备与平台都支持 |
| 命令行巡检 | 一致性检查、状态快照 | 无需额外组件、可审计 | 有轮询间隔，不能替代实时告警 |

推荐组合：**Trap 管实时告警 + Syslog 管追溯 + 命令行巡检管一致性基线 + Telemetry（有条件时）管趋势**。

> ⚠️ **不要编造 OID**：Trap 名称、OID、MIB 节点各厂商/各版本不同，必须以设备配套 MIB 文件和官方配置指南为准。本文只给规则框架，具体 OID 请从设备 MIB 中查证后再配置。

---

## 3. 📊 关键指标清单

| 指标 | 来源 | 健康判据 | 采集建议 |
| :--- | :--- | :--- | :--- |
| DFS Group 状态 | 命令行 / Trap | 配对正常、主备角色稳定 | 30~60s |
| M-LAG 成员口状态 | `display dfs-group 1 node 1 m-lag` | `active-active`、`Port State Up` | 60s |
| peer-link 状态 | `display dfs-group 1 peer-link` | UP、无 Error-down 端口 | 60s |
| DAD 双主检测状态 | `display m-lag dual-active detection status` | 正常、心跳可达 | 60s |
| 心跳报文计数 | `display dfs packet statistics` | 持续增长、无异常停滞 | 5min |
| 端口错误包/丢包 | `display interface counters errors` | CRC/丢包计数不增长 | 1~5min |
| peer-link 带宽利用率 | Telemetry / SNMP | 常态 < 50%，短时峰值可控 | 1min |
| CPU / 内存 | SNMP / 网管 | CPU < 70%、内存 < 70% | 1min |
| 配置一致性 | `display dfs-group consistency-check global` | 无未白名单化的差异 | 每日 |
| MAC/ARP 表项同步 | 命令行对比两端 | 关键表项一致 | 每日 |

> ⚠️ **peer-link 带宽要单独盯**：按 M-LAG 转发机制，上行链路故障或单归场景时，本该走本设备上行的流量会绕行 peer-link。peer-link 带宽不足会在"看起来一切正常"的情况下悄悄成为瓶颈，这是最容易被漏掉的容量告警。

---

## 4. 🚨 分级告警规则

| 级别 | 触发条件（举例） | 响应要求 |
| :--- | :--- | :--- |
| **P1 紧急** | 双主检测触发 / 双主冲突；peer-link Down 且 DAD 不可达；两台设备同时失联；M-LAG 配对整体失效 | 立即响应，电话通知，按 [⑤ 篇](/mlag-troubleshooting) 处置 |
| **P2 重要** | 单个成员口 Down / `inactive`；DAD 心跳中断；peer-link 单链路退出聚合；一致性检查出现 Type 1 差异；peer-link 带宽 > 80% 持续 5 分钟 | 15 分钟内认领，当天闭环 |
| **P3 提示** | 端口错误包增长；CPU/内存超阈值；配置一致性 Type 2 差异；单台设备重启后未恢复双活 | 工作日内排查，纳入巡检项 |

告警规则模板（以 Prometheus 生态为例，`expr` 为示意表达式，**上线前按实际指标名与 MIB 查证改写**）：

```yaml
# mlag_alerts.yml —— 示意模板，指标名/标签按实际采集配置调整
groups:
  - name: mlag
    rules:
      # P1：peer-link 不可用（示意：1 表示 DOWN）
      - alert: MLagPeerLinkDown
        expr: mlag_peer_link_state == 0
        for: 30s
        labels:
          severity: critical
        annotations:
          summary: "M-LAG peer-link 链路 Down"
          description: "检查 DAD 状态与备设备 Error-down 端口，见故障处理手册"
      # P2：成员口配对异常
      - alert: MLagMemberPortInactive
        expr: mlag_member_port_status != 1
        for: 1m
        labels:
          severity: warning
        annotations:
          summary: "M-LAG 成员口配对异常"
          description: "执行 display dfs-group 1 node 1 m-lag 确认 Status 是否 active-active"
      # P2：peer-link 带宽水位
      - alert: MLagPeerLinkBandwidthHigh
        expr: mlag_peer_link_bandwidth_utilization > 0.8
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "peer-link 带宽利用率超过 80%"
```

> 📌 `for` 的作用是抑制瞬时抖动；P1 类告警不要设太长（30s 已足够），P2/P3 可适当拉长到 1~5 分钟避免 flap 刷屏。

设备侧确认告警的常用命令（VRP CLI）：

```text
display alarm active                    # 当前活动告警
display alarm history                   # 历史告警
display trapbuffer                      # Trap 缓冲区（确认是否发出）
display logbuffer | include M-LAG       # 日志中的 M-LAG 事件
display dfs packet statistics           # DFS 心跳/协议报文计数
```

---

## 5. 🔕 噪声治理（否则告警会被关掉）

1. **两端去重**：M-LAG 两台设备会对同一事件各报一次。按「M-LAG 系统 ID + 事件类型 + 时间窗口」聚合，避免一条故障刷出两条工单。
2. ** flap 抑制**：端口频繁 Up/Down 时按 5 分钟窗口合并，只报"flap 次数超阈值"。
3. **维护窗口静默**：升级/变更期间按设备 + 对象静默，但**双主检测、peer-link Down 这类 P1 不静默**。
4. **依赖收敛**：设备整机失联时，抑制其上所有端口/协议子告警，只保留根因告警。
5. **告警必须带处置入口**：annotations 里写清"查哪条命令、看哪篇文章"，值班不猜。

> ⚠️ 静默规则本身要定期审计，防止"临时静默"变成永久静默，把真故障一起吞掉。

---

## 6. 🧪 验证告警真的有效

建完规则必须做验证，否则只是配置文件：

| 验证项 | 方法（dev 环境先做） |
| :--- | :--- |
| Trap 能发出 | 在实验室 shutdown 一个成员口，看 `display trapbuffer` 与网管是否收到 |
| 规则能触发 | 用测试指标或模拟输入触发 `MLagMemberPortInactive`，确认通知链路 |
| 分级正确 | 确认 P1 走电话、P3 不半夜叫人 |
| 恢复能闭环 | 端口恢复后告警自动消除，且有恢复通知 |
| 一致性检查接入 | 人为制造一处配置差异，确认次日巡检能发现 |

> ⚠️ **prod 禁止用"真断链路"来验证告警**。用 dev 环境或网管平台的模拟/重放功能验证；确需 prod 演练则走变更单、业务低峰并提前周知。

---

## 7. ⚙️ dev / prod 差异

| 维度 | dev | prod |
| :--- | :--- | :--- |
| 采集 | 命令行巡检 + Syslog 即可 | Trap + Syslog + 巡检 +（可选）Telemetry 多通道互备 |
| Trap 目标 | 单点测试网管 | 主备网管、接入统一告警平台 |
| 认证 | 测试团体字 | SNMPv3（认证+加密）、账号最小权限、审计留痕 |
| 阈值 | 宽松，便于触发验证 | 按历史基线校准，避免告警疲劳 |
| 值守 | 无需 | 值班表 + 升级路径 + 告警值班群 |

> 📌 管理网与业务网分离时，监控流量走独立管理口（也便于 DAD 走管理口，见 [③ 篇](/mlag-daily-ops) 3.2），避免业务网络故障把监控通道一起带走。

---

## 8. ✅ 告警闭环检查

- [ ] 设备层/链路层/协议层/转发层四类信号都有采集来源
- [ ] P1/P2/P3 分级与响应时限已写入值班手册
- [ ] 告警带处置入口（命令 + 文档链接）
- [ ] 两端去重、flap 抑制、维护窗口静默已配置并定期审计
- [ ] 每条告警规则都在 dev 验证过触发与恢复
- [ ] 未覆盖的故障类型回填 [⑤ 故障处理手册](/mlag-troubleshooting)，巡检项回填 [⑦ 篇](/mlag-inspection)
