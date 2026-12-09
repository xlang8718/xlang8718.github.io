# Linux cgroup v2 深入：统一层级与资源控制

> **本文是「Linux 深化专题」的第 2 篇**。cgroup v2 是容器资源隔离的地基——Docker 的 `--memory` / `--cpus`、K8s 的 `requests` / `limits`、systemd 的 `MemoryMax=` 最终都落到它的接口文件上。本文的接口语义以 kernel.org 的权威文档 `Documentation/admin-guide/cgroup-v2.rst` 为准。
>
> 相关阅读：[systemd 深入](/linux-systemd) · [eBPF 可观测性诊断](/linux-ebpf) · [⑨ 性能调优、压测与巡检](/linux-tuning-monitor) · [Docker 性能调优指南](/docker-tuning) · [⑥ K8s 编排与自动化（容量调优）](/k8s-tuning)

---

## 1. 🧭 v1 → v2：变了什么

| 维度 | cgroup v1 | cgroup v2 |
| :--- | :--- | :--- |
| 层级 | 每个控制器一套独立层级，可任意多个 | **单一统一层级**（single hierarchy） |
| 进程归属 | 一个进程可同时属于多套层级 | 每个进程只属于一个 cgroup |
| 线程 | 允许线程分散到不同 cgroup | 默认同一进程所有线程同组（threaded 子树例外） |
| 接口 | 命名混乱（`memory.limit_in_bytes`、`cpu.cfs_quota_us`） | 统一约定：`*.min` / `*.low` / `*.high` / `*.max` / `*.weight` |
| 内存+IO | Buffered Write 脏页刷盘无法归属，限速易失效 | 统一追踪，隔离更准 |
| 设备控制 | `devices` 控制器 + 白名单文件 | 基于 **cgroup BPF**（见 [eBPF 篇](/linux-ebpf)） |
| 空组通知 | `notify_on_release` + 用户态 helper | `cgroup.events` 的 `populated` 字段 |

```bash
# 判断本机是不是 v2（输出 cgroup2fs 即是）
stat -fc %T /sys/fs/cgroup

# 根组可用的控制器
cat /sys/fs/cgroup/cgroup.controllers

# 查看某进程所属 cgroup（v2 条目固定为 0:: 开头）
cat /proc/self/cgroup
```

> ⚠️ 现代发行版（RHEL 8+/9、openEuler、Ubuntu 22.04+ 等）默认已是 v2。**不要在生产上动态把控制器在 v1/v2 层级之间来回迁移**，kernel.org 明确「strongly discouraged for production use」。若确实需要强制 v2，可用内核参数 `cgroup_no_v1=`，但要在部署前就定好，别事后改。

---

## 2. 🌳 核心接口文件

```text
/sys/fs/cgroup/
├── cgroup.controllers        # 只读：本组「可以」向子组启用哪些控制器
├── cgroup.subtree_control    # 读写：本组实际向「直接子组」启用了哪些控制器
├── cgroup.procs              # 读写：属于本组的进程 PID（写 PID 可迁移进程）
├── cgroup.threads            # 读写：线程 TID（threaded 子树用）
├── cgroup.events             # 只读：populated=0/1
├── cgroup.type               # domain / domain threaded / threaded / domain invalid
├── cgroup.stat               # nr_descendants / nr_dying_descendants
└── <子组>/                   # mkdir 即创建子 cgroup，rmdir 即删除（须为空）
```

```bash
# 在根组启用 cpu / memory 控制器给子组（内核文档两种写法都支持）
# 写法一：带 + 前缀（更直观）
echo '+cpu +memory +pids' > /sys/fs/cgroup/cgroup.subtree_control
# 写法二：无前缀 / - 前缀（官方文档示例：echo "cpu memory -io"）
cat /sys/fs/cgroup/cgroup.subtree_control
```

> 📌 **关键认知**：`cgroup.subtree_control` 写在**父组**里，控制的是**子组**能否拿到控制器接口文件。子组里出现的 `cpu.max`、`memory.max` 等文件，是父组启用控制器后才生成的。这也是「为什么我 mkdir 了子目录却看不到 memory.max」的答案。

---

## 3. ⚖️ 两条必须遵守的硬约束

### Top-down Constraint（自顶向下）

非根组的 `cgroup.subtree_control` 只能包含**父组已启用**的控制器；父组启用了、子组不能再关掉（若还有孙组在用）。资源是从根往叶子逐级分配的。

### No Internal Process Constraint（无内部进程）

> 除根组外，**含有进程的非叶 cgroup 不能再启用 domain 控制器**；启用控制器后，进程只能待在叶子节点。

```bash
# 现场复现：组里已有进程，再开控制器会失败
mkdir -p /sys/fs/cgroup/demo
echo $$ > /sys/fs/cgroup/demo/cgroup.procs
echo '+io' > /sys/fs/cgroup/demo/cgroup.subtree_control
# bash: echo: write error: Device or resource busy (EBUSY)
```

正确顺序：**先创建子组 → 把进程全部迁到子组 → 再在父组启用控制器**。根组是唯一豁免者。

> ⚠️ 这条约束解释了 systemd 为什么把服务放在 `system.slice/<service>.service` 这样的叶子节点，也解释了为什么**不要绕过 systemd 手工改它管理的层级**（见第 9 节）。

---

## 4. 🎛️ 四种资源分配模型

| 模型 | 语义 | 典型接口 | 默认 |
| :--- | :--- | :--- | :--- |
| Weights（权重） | 按活跃子组权重比例分配，work-conserving | `cpu.weight`、`io.weight` | `100`，范围 `[1,10000]` |
| Limits（上限） | 最多用这么多，可超售 | `memory.max`、`io.max`、`pids.max` | `max`（不限） |
| Protections（保护） | 优先不回收，可超售 | `memory.low`（best-effort）、`memory.min`（硬保护） | `0` |
| Allocations（独占分配） | 不可超售，冲突会拒绝 | `cpu.rt.max`（实时） | `0` |

> 📌 命名约定来自官方规范：`min/max` 是绝对保证/限制、`low/high` 是尽力而为、特殊值 `max` 表示正无穷。这套命名是 v2 相对 v1 最大的可读性改进。

---

## 5. 💻 CPU 控制器

```bash
# cpu.max 格式： "MAX PERIOD"（单位：微秒）
# 默认 "max 100000"：每 100ms 周期内不限配额
# 限制为 2 个核：每 100ms 最多用 200ms CPU 时间
echo '200000 100000' > /sys/fs/cgroup/demo/cpu.max

# 相对权重（CPU 紧张时按比例分配，空闲时不受限）
echo '200' > /sys/fs/cgroup/demo/cpu.weight
# 也可用 nice 风格接口（范围 -20~19，粒度更粗）
cat /sys/fs/cgroup/demo/cpu.weight.nice

# 关键：看是否被限流（throttle）
cat /sys/fs/cgroup/demo/cpu.stat
```

`cpu.stat` 关键字段：

| 字段 | 含义 |
| :--- | :--- |
| `usage_usec` / `user_usec` / `system_usec` | 累计 CPU 时间 |
| `nr_periods` | 经历的调度周期数 |
| `nr_throttled` | 因配额耗尽被限流的周期数 |
| `throttled_usec` | 累计被限流时长 |

> ⚠️ **线上延迟毛刺的经典根因**：`cpu.max` 配额设得太小，应用在每个周期末尾被强制限流，表现为 P99 延迟周期性尖刺。排查时用 `cpu.stat` 的 `nr_throttled` 与 `throttled_usec` 判断，别只盯着 CPU 使用率不高就以为没问题。另外 v2 的 cpu 控制器**尚不支持实时进程**，启用前需确认所有 RT 进程都在根组。

---

## 6. 🧠 Memory 控制器

```bash
# 当前用量（含页缓存）
cat /sys/fs/cgroup/demo/memory.current

# 四级保护/限制
echo '256M' > /sys/fs/cgroup/demo/memory.low     # 软保护：回收时优先动别的组
echo '1G'   > /sys/fs/cgroup/demo/memory.high    # 节流线：超出后限速+强回收，不杀进程
echo '2G'   > /sys/fs/cgroup/demo/memory.max     # 硬上限：回收不动则组内 OOM

# swap 独立控制（v2 新增）
echo '1G' > /sys/fs/cgroup/demo/memory.swap.max

# 事件计数：判断是否长期贴着边界跑
cat /sys/fs/cgroup/demo/memory.events
```

`memory.events` 字段含义：

| 字段 | 触发条件 |
| :--- | :--- |
| `low` | 用量低于 low 仍被回收，说明 low 超售了 |
| `high` | 触及 high 被节流、进入直接回收 |
| `max` | 逼近 max 边界 |
| `oom` | 分配即将失败、进入 OOM 状态 |
| `oom_kill` | 本组被 OOM killer 杀掉的进程数 |

```bash
# 内存构成拆解，定位「内存到底被谁吃了」
cat /sys/fs/cgroup/demo/memory.stat
# 关注：anon（匿名页）、file（页缓存）、slab、sock、shmem、pgfault / pgmajfault
```

> ⚠️ 三个高频误判：
> 1. **`memory.current` 含页缓存**，数字大不等于内存泄漏；看 `anon` 与 `pgmajfault` 更有意义。
> 2. **v2 的 OOM 是「组内 OOM」**，只杀该 cgroup 内的进程，不会像全局 OOM 那样波及整机；因此监控必须落到每个容器/服务组。
> 3. **`memory.high` 是官方推荐的主控手段**（`Usage Guidelines` 明确写 "the main mechanism to control memory usage"）：超限时先变慢而不是被杀，给监控和扩容留出窗口；`memory.max` 只作为最后安全网。
> 4. 希望整组一起退出（避免杀一半留下残缺状态）可设置 `memory.oom.group=1`；主动回收接口 `memory.reclaim` 需较新内核（5.14+），使用前核对内核版本。

---

## 7. 💽 IO 与 PIDs 控制器

```bash
# io.max：按设备主次号限制 BPS / IOPS（设备号用 lsblk 查）
echo '8:16 rbps=104857600 wbps=max riops=max wiops=120' > /sys/fs/cgroup/demo/io.max
echo '8:16 rbps=max' > /sys/fs/cgroup/demo/io.max    # 撤销单项限制

# io.weight：相对权重，可针对设备覆盖
echo 'default 100' > /sys/fs/cgroup/demo/io.weight
echo '8:16 200'    > /sys/fs/cgroup/demo/io.weight

# IO 统计（按设备聚合）
cat /sys/fs/cgroup/demo/io.stat
```

> ⚠️ 官方限制要记清：基于权重的 IO 分配依赖 I/O 调度器，**blk-mq 设备不支持权重方式**；`io.max` 上限方式可用。另外 cgroup writeback 需要底层文件系统显式支持（ext2/ext4/btrfs），其他文件系统的回写 IO 会全部记到根组，导致容器内 IO 限速"看起来不生效"。

```bash
# PIDs 控制器：防 fork 炸弹（PID 在内核里按 TID 计）
echo '512' > /sys/fs/cgroup/demo/pids.max
cat /sys/fs/cgroup/demo/pids.current
cat /sys/fs/cgroup/demo/pids.events     # max / pids.events.local
```

> 📌 `fork()`/`clone()` 超过 `pids.max` 会返回 `-EAGAIN`，但**组织性操作（写 cgroup.procs 迁移）不受此限制**，所以可能短时看到 `pids.current > pids.max`，属正常。

---

## 8. 🐳 与容器/K8s 的对应关系

| 上层声明 | 落地到 cgroup v2 | 说明 |
| :--- | :--- | :--- |
| `docker run --memory=2g` | `memory.max` | 硬上限，超出组内 OOM |
| `docker run --cpus=2` | `cpu.max`（`200000 100000`） | 带宽上限 |
| `docker run --cpu-shares` | `cpu.weight` | 相对权重 |
| `docker run --pids-limit` | `pids.max` | 进程数上限 |
| K8s `requests.cpu` | `cpu.weight`（按比例换算） | 影响 Guaranteed/Burstable QoS 判定 |
| K8s `limits.cpu` | `cpu.max` | 与 [⑥ K8s 编排与自动化（容量调优）](/k8s-tuning) 对照 |
| systemd `MemoryMax=2G` | `memory.max` | 见 [systemd 深入](/linux-systemd) |

> ⚠️ 不要拿宿主机 `free -h` 判断容器内存压力，也不要用 v1 时代的路径（`/sys/fs/cgroup/memory/memory.limit_in_bytes`）去查 v2 主机，文件根本不存在。

---

## 9. 🔗 与 systemd 协同（生产推荐姿势）

在 systemd 管理的主机上，**让 systemd 当 cgroup 的所有者**，不要手工改它创建的层级：

```bash
# 一次性实验：用 scope 拉起带资源上限的 Shell，退出即释放
systemd-run --scope --unit=cgroup-lab -p MemoryMax=1G -p CPUQuota=200% -p TasksMax=256 bash
cat /proc/self/cgroup        # 观察实际落到的 cgroup 路径
exit

# 持久修改某个服务
systemctl set-property order-api.service MemoryMax=2G CPUQuota=200% TasksMax=512
systemctl show order-api.service -p MemoryMax -p CPUQuota -p TasksMax

# 看整棵资源树（含每个 slice 的用量）
systemd-cgtop
cat /sys/fs/cgroup/system.slice/order-api.service/memory.current
```

> ⚠️ **手工 `echo` 到 `/sys/fs/cgroup/system.slice/...` 会被 systemd 在下一次 reconcile 时覆盖**，且容易违反 no-internal-process 约束导致 EBUSY。生产上统一用 `systemctl set-property` 或 unit 文件里的资源字段。

---

## 10. 🧪 dev / prod 差异化建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 实验方式 | `systemd-run --scope` 临时验证，随建随删 | 变更走配置管理 + 变更单，禁止手工写 sysfs |
| 内存策略 | 只设 `memory.max` 快速试错 | `memory.high` 主控 + `memory.max` 兜底，监控 `memory.events` |
| CPU 策略 | `cpu.weight` 观察竞争 | 关键业务设 `cpu.max` 前先压测，监控 `nr_throttled` |
| IO 限速 | 可用 `io.max` 做混沌演练 | 先确认 blk-mq/文件系统支持，避免"配了不生效" |
| 巡检 | 人工 `cat` 几个文件 | 采集 `memory.events`/`cpu.stat`/`pids.events` 入监控，趋势告警 |

**上线前自检清单**：`stat -fc %T` 确认 v2 → `cgroup.controllers` 确认控制器可用 → 父组 `subtree_control` 已启用 → 子组接口文件存在 → 进程在叶子组 → 边界事件有监控 → 回滚方式明确。

---

## 11. ⚠️ 常见坑汇总

1. **在已有进程的组里启用控制器** → EBUSY，违反 no-internal-process。
2. **只启用父组、没建子组** → 子组里找不到 `memory.max` 等接口文件。
3. **把 `memory.current` 当内存泄漏指标** → 它含可回收页缓存。
4. **`cpu.max` 配额过小** → P99 周期性毛刺，看 `nr_throttled` 而非使用率。
5. **`io.weight` 在 blk-mq 上不生效** → 需改用 `io.max` 上限方式。
6. **绕过 systemd 直接写 sysfs** → 被覆盖、层级冲突。
7. **沿用 v1 文件名/路径** → v2 主机上全部失效。
8. **在生产动态迁移控制器** → 官方明确不推荐，应在系统启动前定好层级。

---

## 12. 一屏速查

```bash
stat -fc %T /sys/fs/cgroup                     # 判断是否 v2
cat /sys/fs/cgroup/cgroup.controllers           # 可用控制器
cat /sys/fs/cgroup/cgroup.subtree_control       # 已向子组启用的控制器
cat /proc/<PID>/cgroup                         # 进程归属（0::/path）
cat /sys/fs/cgroup/<组>/memory.current          # 当前内存
cat /sys/fs/cgroup/<组>/memory.events           # 边界事件计数
cat /sys/fs/cgroup/<组>/cpu.stat                # CPU 限流统计
cat /sys/fs/cgroup/<组>/io.stat                 # IO 统计
cat /sys/fs/cgroup/<组>/pids.current            # 进程数
systemd-cgtop                                  # 资源树实时视图
systemctl set-property <svc> MemoryMax=2G       # 生产推荐的修改方式
```
