# OpenStack 故障专项：NoValidHost 与 Placement 库存不一致（虚拟机创建失败）

> **本文是「OpenStack 典型故障专项」第 1 篇**，是 [① 总体架构与部署](/openstack-cluster) 中调度与 Placement 部分的单场景深化。本文只讲一类高频又极难一眼定位的故障：**用户创建虚拟机报 `NoValidHost`，scheduler 日志写着「没有合适的主机」，但看计算节点 CPU/内存明明有大量空闲**。根因往往不在「资源不够」，而在 **Placement 的资源提供者（resource provider）库存 / 分配（allocation）与真实状态不一致**。
>
> 官方依据：OpenStack Nova《Scheduling》《Rebuild placement DB》《Orphaned resource allocations》《Placement API》与 `nova.conf` 配置项说明。根因形态取自官方文档与公开缺陷 bug 1817833（同名不同 UUID 的 resource provider 触发 409）。**命令、`--os-placement-api-version` 取值与配置项默认值一律以当前集群版本官方手册为准**。
>
> 相关阅读：[① 总体架构与部署](/openstack-cluster) · [⑤ 编排与调度架构](/openstack-troubleshooting) · [⑥ 可观测性与告警](/openstack-tuning)

---

## 1. 🎬 故障现场：资源明明够，为什么「无可用主机」

```text
T+0   用户通过控制台/API 创建 flavor 为 2C4G 的云主机，立即失败
T+0   前端错误：NoValidHost was found. There are not enough hosts available.
T+1   运维登录计算节点：free -h / top 显示内存空闲、CPU 空闲，磁盘充足
T+2   openstack compute service list 显示 nova-compute 全部 up / enabled
T+5   nova-scheduler 日志：Filter 全部通过，但 "no hosts found" 或 claim 失败
T+10  重启 scheduler / compute 无效，问题依旧 —— 方向开始跑偏
```

最迷惑人的地方：**从「操作系统视角」看资源充裕，从「Placement 视角」看资源已被占满或不存在**。因果链是：

```text
 nova-scheduler 不直接信任计算节点的 free 值
        ↓
 它向 Placement 查询「哪些 resource provider 能满足 flavor 资源」
        ↓
 Placement 的 inventory（库存） - allocations（已分配）= 可用量
        ↓
 若库存上报缺失 / allocations 残留孤儿 / RP 与 compute_nodes 不同步
        ↓
 可用量算出来不足 → 没有候选主机 → claim 失败 → NoValidHost
```

> ⚠️ **先留证再动手**：先保存 failing 实例的 UUID、flavor、可用区、`nova scheduler` 相关日志片段、`openstack resource provider list/show --allocations` 输出，再决定是否改 Placement 数据。Placement 的写操作（删 allocation / heal / 重建库）都可能在多 cell、嵌套资源场景下引发二次问题，**取证窗口一旦被"重启大法"抹掉就很难复盘**。

---

## 2. 🔬 机理：从 flavor 到 NoValidHost 的四道关口

### 2.1 调度链路（Pike 之后）

```text
super conductor 构造 request spec（含 flavor 资源需求）
  → scheduler 把资源需求交给 Placement 查询
  → Placement 返回满足条件的 resource provider 列表 + 每个 RP 的 AllocationRequest
  → scheduler 用 HostState 跑 filter / weigher 排序
  → 对选中主机向 Placement claim（提交 allocation）
      claim 失败（被别的进程抢先占用）→ 换下一个候选主机
      claim 全部失败 / 无候选 → NoValidHost
  → cell conductor 在目标主机 build 实例
```

关键结论：**NoValidHost 可能发生在两处**——① Placement 根本没返回任何候选 RP（库存/traits/聚合不匹配）；② 有候选但 claim 全部失败（并发抢占或 allocation 脏数据）。两处排查方向完全不同。

### 2.2 库存从哪里来

nova-compute 通过 resource tracker 定期把 `compute_nodes` 表的 `hypervisor_hostname` 与 UUID 上报为 Placement 的 `resource_providers`，并同步 VCPU / MEMORY_MB / DISK_GB 库存。`update_resources_interval` 是上报周期（**默认值以当前版本手册为准；较新版本默认 0 表示按内部节奏**）。上报中断、UUID 漂移、数据库被手工改动，都会让 Placement 视图失真。

### 2.3 超分配比例的影响

`cpu_allocation_ratio` / `ram_allocation_ratio` / `disk_allocation_ratio` 决定 Placement 库存的可用量放大倍数。这些配置项较新版本默认多为 `<None>`（表示沿用 Placement 已有值），一旦被显式设为非默认值就会**覆盖** Placement 中的比例。

| 现象 | 可能根因 | 定位入口 |
| :--- | :--- | :--- |
| 空闲很多却无候选主机 | 库存上报缺失 / 比例被调到极小 / traits 或聚合不匹配 | `_cat` 无关；看 `openstack resource provider list` 与 inventory |
| 候选主机存在但 claim 失败 | 并发抢占、allocation 脏数据、generation 冲突 | scheduler claim 日志、`resource provider show --allocations` |
| 某台主机永远不被选中 | 该 RP 上残留孤儿 allocation，「看起来」已用满 | `openstack resource provider allocation show <consumer>` |
| 迁移后源主机无法删除 | 实例在源/目的两台 RP 上都有 allocation | `openstack resource provider show --allocations`，HTTP 409 |
| 大范围突然全体失败 | RP 与 compute_nodes 不同步（UUID 漂移 / 库恢复） | 409 日志、bug 1817833、重建 placement DB |

> ⚠️ 「把 `*_allocation_ratio` 调到 9999 就能调度」是**掩盖问题**而非解决：对于确实无库存上报的主机无效，且会把超卖推到极端。仅在明确知道要"忽略某类资源维度"时按官方说明调整，并同步容量监控。

---

## 3. 🔎 取证：按四道关口逐层定位

### 3.1 确认失败发生在哪一层

```bash
# ① 失败实例与 flavor
openstack server show <instance-uuid> -f value -c status -c OS-EXT-SRV-ATTR:host
openstack flavor show <flavor-name>    # 关注 vcpus / ram / disk / extra_specs

# ② 计算服务是否真的 up
openstack compute service list --service nova-compute

# ③ scheduler 日志关键字（按部署的日志路径/日志服务调整）
#    关注 "NoValidHost"、filter 结果、"claim"、"unable to claim"
```

判读要点：

| 日志信号 | 含义 | 下一步 |
| :--- | :--- | :--- |
| 所有 filter 都通过但仍 `no hosts found` | Placement 未返回候选 RP | 转 3.2 查库存 / traits / 聚合 |
| 有候选但 `claim` 失败 / generation 冲突 | allocation 脏数据或并发抢占 | 转 3.3 查 allocations |
| 伴随 `409` / RP 同名不同 UUID | RP 与 compute_nodes 不同步 | 转第 4 节高危路径 |

### 3.2 查 Placement 库存与资源提供者

```bash
# 列出 resource provider（--name 可按计算主机名精确查）
openstack resource provider list
openstack resource provider list --name <compute-host>

# 查单个 RP 的库存与已分配（重点关注 generation / allocations）
RP=$(openstack resource provider list --name <compute-host> -f value -c uuid)
openstack resource provider show "$RP"
openstack resource provider show --allocations "$RP"

# 查某资源类（VCPU/MEMORY_MB/DISK_GB）在各 RP 上的用量
openstack --os-placement-api-version 1.12 resource provider allocation show <consumer-uuid>
```

判读要点：

- 若目标主机**根本不在** `resource provider list` 中 → nova-compute 未成功上报（查服务状态、`[placement]` 凭据、`[placement_database]` 连接、`update_resources_interval`）。
- 若在列表中但**库存很小或没有对应资源类** → 上报不完整或被比例覆盖（核对 `*_allocation_ratio`）。
- 若 `allocations` 里挂着**已删除/已迁移实例**的 consumer → 孤儿 allocation，把主机「看起来」占满（转 3.3）。
- `generation` 是乐观锁版本号；并发 claim 失败常伴随 generation 变化，属正常竞争，重试即可；持续失败才是脏数据。

### 3.3 查孤儿 allocation 与迁移残留

```bash
# 迁移清单：确认实例是否从源主机 evacuate / resize 到目的主机
nova migration-list --source-compute <source-host> --migration-type evacuation

# 例：实例 vm1 已从 node-A 迁到 node-B，却在两台 RP 上都留有 allocation
openstack --os-placement-api-version 1.12 resource provider allocation show <vm1-uuid>

# 列出与任何现存 instance / migration UUID 都无关的孤儿 allocation（只读）
nova-manage placement audit --verbose
```

> 📌 官方定义的典型场景：计算主机故障后被 force-down 并 `evacuate`，实例在**宕掉的源节点**和**当前目的节点**两台 RP 上同时留有 allocation。源节点的可用量被虚假占用，新的调度请求可能因此 NoValidHost；同时该源节点因 `Resource provider has allocations (HTTP 409)` 无法删除。

---

## 4. 🚑 处置 SOP（顺序错误会制造二次事故）

```text
1. 判定层级：无候选 RP（库存层）？还是 claim 失败（allocation 层）？
2. 库存层：
   a. 目标 RP 缺失 → 修 nova-compute 上报（服务状态 / placement 凭据 / 数据库连通）
   b. 库存被比例覆盖 → 核对 *_allocation_ratio，按官方说明恢复
   c. 用到 traits/聚合/多 cell → 核对 extra_specs、aggregate、可用区与 RP 的关联
3. allocation 层（优先"精准清除"，不要整机地毯式删）：
   a. 先记录待清理 consumer 的 allocation 原文（备份现场）
   b. osc-placement ≥1.8：仅从指定 RP 摘除
        openstack --os-placement-api-version 1.12 resource provider allocation unset \
          --provider <rp-uuid> <consumer-uuid>
   c. osc-placement ≤1.7：用 allocation set 覆盖，只保留正确 RP 的分配
   d. 确认无嵌套资源依赖（QoS 最小带宽 / vGPU / Cyborg）后再考虑删除 + heal
4. 已删除实例的孤儿 allocation：
        nova-manage placement audit --verbose            # 先列
        nova-manage placement audit --verbose --delete   # 再删（或 --resource_provider <uuid> 限定）
5. 验证：重建一台同 flavor 实例成功；源 RP 可正常删除；审计输出清空
6. 复盘：为什么 force-down / evacuate 后没清理 allocation，为什么监控没发现
```

### ⚠️ 不要做的事

- **不要 `openstack resource provider allocation delete <vm>` 期望只清一台主机**：官方明确该命令会删除该 consumer 在**所有** RP 上的 allocation，包括实例正在运行的正确目的节点——会造成运行中实例失去资源声明。
- **不要对有嵌套资源的实例盲目 `allocation delete` 再 `heal_allocations`**：官方说明 heal 对迁移中的 allocation、vGPU / Cyborg 嵌套分配支持不完整，可能丢失或漏补。
- **不要在未备份的情况下删 allocation**：先 `allocation show` 记录原文，便于需要时手工还原。
- **不要把 RP 不同步当成普通 NoValidHost 反复重启**：同名不同 UUID 的 RP 会持续 409，重启 compute/scheduler 不会凭空对齐。

### 高危路径：重建 Placement 数据库（最后手段）

仅当**所有** compute 与 RP 都不同步、逐台修复成本更高时才考虑，且官方明示为 last resort（对最小带宽 QoS、加速器等高级特性可能失效）。高层步骤（**具体命令与迁移步骤以当前版本官方手册为准**）：

```text
1. 备份现有 placement 数据库（失败可回退）
2. 重建 placement 库并执行 schema 迁移
3. 重启或等待 nova-compute 的 update_resources_interval 重新上报 RP 与库存
4. nova-manage placement heal_allocations        # 为存量实例重建 allocation
5. nova-manage placement sync_aggregates         # 同步 host aggregate 到 RP
6. 全面回归：创建 / 迁移 / 删除实例，跑 Tempest 或 Rally 验证
```

> ⚠️ 重建 placement DB 会**重写全局资源账本**，务必先在预发验证，并对高级特性（端口最小带宽、vGPU/Cyborg 加速器）的影响做专项评估；执行窗口需业务停机授权与可回退备份。

### 恢复验证清单

| 检查项 | 期望 |
| :--- | :--- |
| 同 flavor 新建实例 | 成功进入 ACTIVE，落在预期主机 |
| `openstack resource provider show --allocations <rp>` | 无已删除/已迁走实例的残留 consumer |
| `nova-manage placement audit --verbose` | 输出为空（无孤儿 allocation） |
| 故障源主机删除 | 无 HTTP 409，可正常移除（如计划下线） |
| scheduler 日志 | 无持续 claim 失败 / NoValidHost |
| 业务侧 | 控制台与 API 创建成功率恢复 |

---

## 5. 🛡️ 预防：把 allocation 生命周期写进变更单

```text
□ force-down / evacuate / resize 后：核查源主机 allocation 是否残留（audit --verbose）
□ 下线计算节点前：先清 allocation，再删 RP，再删 compute service（顺序不能反）
□ 从备份恢复 nova cell DB 后：立即核对 compute_nodes UUID 与 RP 是否一致（防同名不同 UUID 的 409）
□ 调整 *_allocation_ratio：走变更单 + 容量监控，禁止临时拍脑袋调大
□ 用到 traits / 聚合 / 多 cell：flavor extra_specs 与 RP 关联纳入基线巡检
□ 定期执行 placement audit（只读）并归档输出，纳入月检
```

### 建议补进 [⑥ 可观测性与告警](/openstack-tuning) 的规则

| 信号 | 建议 | 说明 |
| :--- | :--- | :--- |
| 创建实例失败率（NoValidHost） | 立即告警（P1） | 直接阻断业务交付 |
| scheduler `claim` 持续失败 | 告警 | allocation 脏数据/并发抢占的早期信号 |
| RP 与 compute_nodes 数量/UUID 不一致 | 巡检 + 告警 | 上报中断或数据库漂移 |
| `placement audit` 发现孤儿 allocation | 巡检项 | 慢变量，日/周检捕获 |
| 删除 RP 返回 HTTP 409 | 变更审计告警 | allocation 未清理 |

---

## 6. 🧪 dev / prod 差异

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 演练 | 主动模拟 evacuate 残留、force-down 后清理、重建 placement DB 并计时 | 只在预发/DR 环境演练重建，生产以精准清理为主 |
| 清理动作 | 可 `allocation delete` + heal 全量试 | 优先 `allocation unset` / `set` 精准摘除，双人复核 |
| 比例调整 | 可放开验证调度行为 | 变更前评估超卖风险，配容量监控与回退值 |
| 高危操作 | 可完整走一遍重建流程 | 重建 placement DB 需审批 + 停机窗口 + 可回退备份 |
| 审计 | 手工随时跑 | `placement audit --verbose` 纳入周期巡检并归档 |

> 📌 恢复演练的**耗时**必须实测：重建 placement DB 包含建库、迁移、上报等待、heal_allocations、sync_aggregates 与全量回归，业务不可用时长不能靠猜。

---

## 7. 📋 故障处置记录模板（可填写）

```text
事件编号：INC-________   发现时间：____-__-__ __:__   方式：□告警 □业务报障 □变更触发
OpenStack 版本：____________   部署形态：□单 cell □多 cell   涉及可用区：________
失败实例 UUID：____________   flavor：________（vCPU/RAM/Disk：____/____/____）
现象：□NoValidHost □claim 失败 □HTTP 409 □RP 缺失 □孤儿 allocation

层级判定：□无候选 RP（库存层） □claim 失败（allocation 层） □RP 不同步
取证：□server show □flavor show □compute service list □scheduler 日志
      □resource provider list/show --allocations □allocation show □placement audit □migration-list
RP 与 compute_nodes 是否一致：□是 □否（同名不同 UUID：□是 □否）
嵌套资源依赖：□无 □QoS 最小带宽 □vGPU □Cyborg □provider.yaml 子 RP

清理前 allocation 原文是否已记录：□是 □否
处置动作（按时间序）：1.____ 2.____ 3.____ 4.____
是否执行 heal_allocations：□是（--instance ____） □否   是否执行 placement audit --delete：□是 □否
是否重建 placement DB：□是（审批号 ____，窗口 ____~____） □否
高危动作批准人：______
恢复验证：□新建成功 □alloc 无残留 □audit 空 □源 RP 可删 □scheduler 无失败 □业务确认
根因分类：□evacuate 残留 □force-down 未清理 □UUID 漂移/库恢复 □比例覆盖 □traits/聚合不匹配 □并发抢占
复盘改进项 / 负责人 / 截止：________________________
```

---

## 8. 🕳️ 常见坑速查

1. **把 NoValidHost 当「资源真不够」去扩容**：先看 Placement 库存与 allocation，很多是账本脏了。
2. **用 `free -h` 判断可调度性**：scheduler 只信 Placement 的 inventory - allocations，不看 OS 层空闲。
3. **`allocation delete` 想只清一台**：官方明确它会删所有 RP 上的分配，可能让运行中实例失去资源声明。
4. **迁移/resize 后不清理源端 allocation**：源主机被虚假占满，且删除 RP 报 HTTP 409。
5. **盲目 `heal_allocations`**：对迁移中分配与 vGPU/Cyborg 嵌套分配支持不完整，可能漏补或丢失。
6. **把 `*_allocation_ratio` 调到 9999 当万能药**：对无库存上报的主机无效，且把超卖推到极端。
7. **重建 placement DB 当常规手段**：官方定性为最后手段，对最小带宽 QoS / 加速器可能失效。
8. **不备份就改 Placement**：删 allocation 前不记录原文，出问题时无法还原。
9. **重启 scheduler/compute 期待自愈**：UUID 漂移导致的 409 不会因重启消失。

---

## 9. 📚 官方依据与能力边界

| 结论 | 官方出处 |
| :--- | :--- |
| 调度流程：Placement 返回候选 RP 与 AllocationRequest；claim 失败换下一主机；全部失败报 NoValidHost | Nova《Scheduling》(Pike+) |
| 同名不同 UUID 的 RP 触发 409（bug 1817833）；重建 placement DB 为 last resort，步骤含 heal_allocations / sync_aggregates | Nova《Rebuild placement DB》 |
| 孤儿 allocation 使 RP「看起来」更满、阻止删除（HTTP 409）；`allocation unset`（osc-placement ≥1.8）/ `allocation set` 覆盖；`heal_allocations` 对迁移与嵌套分配支持不完整；`placement audit --verbose [--delete]` | Nova《Orphaned resource allocations》 |
| RP 通过 `hypervisor_hostname` + `compute_nodes.uuid` 上报；未上报 Placement 时 build 失败为 NoValidHost；Pike 起 FilterScheduler 不再回退不用 Placement | Nova《Placement API》 |
| `cpu_allocation_ratio` / `ram_allocation_ratio` / `disk_allocation_ratio` 较新版本默认 `<None>`，显式非默认值会覆盖 Placement 已有比例；`disk_allocation_ratio>1` 需跟踪剩余空间 | Nova 配置参考 `nova.conf` |

> 📌 **版本差异**：`*_allocation_ratio` 默认值、是否能「unset」回默认、`update_resources_interval` 默认值、osc-placement 的 `unset` 命令可用性、`--os-placement-api-version` 取值，在不同 Nova / OSC 版本差异较大。**本文只固化官方反复出现的术语、判据与高危边界，具体命令与默认值务必按当前集群版本查对应手册**；bug 1817833 用于说明事故形态，不代表所有版本都存在该行为，生产处置以厂商支持与对应版本官方文档为准。
