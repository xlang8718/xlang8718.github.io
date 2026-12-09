# Linux eBPF 可观测性诊断实战

> **本文是「Linux 深化专题」的第 3 篇**。当 `top`、`iostat`、`tcpdump` 都只能告诉你「有问题」却说不清「是谁、哪一行代码、哪个调用」时，eBPF 能在不改应用、不重启服务的前提下，从内核里把答案捞出来。工具语义以 bpftrace 官方文档（bpftrace.org/docs）与 BCC 工具集为准。
>
> 相关阅读：[systemd 深入](/linux-systemd) · [cgroup v2 深入](/linux-cgroup-v2) · [⑨ 性能调优、压测与巡检](/linux-tuning-monitor) · [Linux 网络管理与防火墙](/linux-network-firewall)

---

## 1. 🧭 eBPF 能做什么、不能做什么

eBPF 是内核里的**沙箱虚拟机**：用户把一段受限的字节码挂到内核事件点上，内核 verifier 校验通过后 JIT 编译执行，结果通过 BPF map 回传用户态。

| 概念 | 说明 |
| :--- | :--- |
| BPF map | 内核态与用户态交换数据的键值存储，直方图/计数器都基于它 |
| BTF | BPF Type Format，内核类型元数据，是 CO-RE（一次编译到处运行）的基础 |
| verifier | 校验器：禁止无限循环、越界访问、调用任意内核函数，只能调白名单 helper |
| kprobe / kretprobe | 动态内核函数插桩，覆盖面广但**函数名不是稳定 API** |
| tracepoint | 内核预置静态插桩点，稳定、开销低，优先选它 |
| uprobe / USDT | 用户态函数 / 应用预定义探针 |
| XDP / TC | 网络数据面高速处理（丢包、限速、负载均衡） |
| cgroup BPF | 设备访问控制等，cgroup v2 的设备控制器即基于此（见 [cgroup v2 深入](/linux-cgroup-v2)） |

> ⚠️ **边界要清楚**：eBPF 不是万能探针。需要较新内核（CO-RE 依赖 BTF，建议 5.x+ 且开启 `CONFIG_DEBUG_INFO_BTF`）、需要特权（`CAP_BPF` / `CAP_SYS_ADMIN`，容器里常被 seccomp 挡住）、kprobe 依赖内核符号且随版本变化。**低内核版本或无 BTF 的环境，优先用 BCC 的动态编译方案或传统工具**。

---

## 2. 🧰 工具栈怎么选

| 工具 | 定位 | 适用 |
| :--- | :--- | :--- |
| **BCC**（`bpfcc-tools`） | Python/Lua 前端，运行时编译，内置大量现成工具 | 快速排障、老内核、生产临时诊断 |
| **bpftrace** | 类 AWK 的高级单行/脚本语言 | 一次性自定义探针、快速原型 |
| **libbpf + CO-RE / cilium-ebpf（Go）** | 预编译、可移植的正式程序 | 长期常驻的监控 Agent（生产推荐） |
| **bpftool** | 查看/管理已加载的程序与 map | 排查"探针到底挂没挂上" |

```bash
# 安装（以常见发行版为例，包名随版本略有差异）
# RHEL/openEuler 系：dnf install bcc-tools bpftrace kernel-devel
# Debian/Ubuntu 系：apt install bpfcc-tools bpftrace linux-headers-$(uname -r)

# 环境自检：列出可用探针，能列出来说明内核 tracing 可用
bpftrace -l | head -20
bpftrace -l 'tracepoint:syscalls:sys_enter_*' | head -10
bpftool prog list
cat /sys/kernel/btf/vmlinux > /dev/null && echo 'BTF available'

# BCC 内置工具清单
ls /usr/share/bcc/tools/
```

---

## 3. 🔍 bpftrace 语法速成

```text
probe[,probe...] /过滤条件/ { 动作; }
```

| 组成 | 示例 | 说明 |
| :--- | :--- | :--- |
| probe | `tracepoint:syscalls:sys_enter_execve` | 事件点 |
| predicate | `/comm == "nginx"/` | 只处理匹配的事件，尽量前置过滤降开销 |
| action | `@[comm] = count();` | `@` 开头是 map；`printf` 输出 |
| 内置变量 | `pid`、`tid`、`comm`、`nsecs`、`args->filename` | 上下文 |
| 函数 | `count()`、`sum()`、`hist()`、`printf()`、`str()`、`join()` | 聚合与格式化 |

```bash
# 列出脚本会挂哪些探针（不真正执行）
bpftrace -l -e 'kprobe:do_sys_open { printf("hit\n"); }'

# 干跑：验证能否解析、加载、附加，不实际采集（上线前必做）
bpftrace --dry-run -e 'tracepoint:syscalls:sys_enter_openat { @[comm] = count(); }'

# 单行执行
bpftrace -e 'tracepoint:syscalls:sys_enter_execve { printf("%-16s %d\n", comm, pid); }'

# 输出 JSON 便于管道处理
bpftrace -f json -e 'tracepoint:syscalls:sys_enter_openat { @[comm] = count(); }'

# 查看内核/构建支持的特性
bpftrace --info
```

> 📌 程序退出时（Ctrl-C 或 `exit()`），所有已填充的 map 会自动打印，这是 bpftrace 最方便的交互方式。脚本可存为 `.bt` 文件，加 `#!/usr/bin/env bpftrace` 后直接执行。

---

## 4. 📈 六个生产场景（BCC 现成工具 + bpftrace 自定义）

### 场景一：短命进程不断冒出来（CPU 抖动、异常调用）

```bash
# execsnoop：追踪所有 execve，能抓到 crontab/脚本里瞬间执行完的进程
/usr/share/bcc/tools/execsnoop -t
```

```text
# 输出示意（示例数据）
TIME     PCOMM            PID    PPID   RET ARGS
09:12:03 sh               18422  18420    0 /bin/sh -c /opt/app/healthcheck.sh
09:12:03 curl             18423  18422    0 /usr/bin/curl -s http://192.0.2.10/health
```

> 用 `192.0.2.x`（RFC5737 文档保留地址）作为示例地址，实际环境请替换为自己的地址。

### 场景二：应用报「文件打不开」，但不知道是哪个路径

```bash
/usr/share/bcc/tools/opensnoop -p <目标PID>
/usr/share/bcc/tools/opensnoop -n nginx
```

```text
# 自定义：只看失败的文件打开，按进程+错误码聚合
bpftrace -e '
tracepoint:syscalls:sys_exit_openat
/args->ret < 0/
{
    @fail[comm, args->ret] = count();
}
'
```

> ⚠️ 注意 `args->ret` 是系统调用返回值，失败时为负的错误码；不同内核/架构下 tracepoint 字段名可能不同，用 `bpftrace -l -v` 查看具体参数再写。

### 场景三：磁盘「看起来不忙」，但应用超时

```bash
/usr/share/bcc/tools/biolatency -m 1 10     # 每 10 秒打印一次块 IO 延迟直方图（ms）
```

```text
# 自定义：按进程统计块 IO 请求延迟分布
bpftrace -e '
tracepoint:block:block_rq_issue { @start[args->dev, args->sector] = nsecs; }
tracepoint:block:block_rq_complete /@start[args->dev, args->sector]/
{
    @us[comm] = hist((nsecs - @start[args->dev, args->sector]) / 1000);
    delete(@start[args->dev, args->sector]);
}
'
```

### 场景四：意外外联 / 连接建立失败

```bash
/usr/share/bcc/tools/tcpconnect          # 主动 TCP 连接（含目标 IP/端口）
/usr/share/bcc/tools/tcplife             # 连接生命周期与流量
/usr/share/bcc/tools/tcpdrop             # 内核丢包位置
```

> 🔎 安全价值：`tcpconnect` 常用来发现配置错误的组件在偷偷连外部地址，或验证某服务是否真的连到了该连的对端。示例输出中的地址一律用文档保留段。

### 场景五：CPU 高但 `perf` 看不出用户态热点（off-CPU 问题）

```bash
/usr/share/bcc/tools/runqlat 1 5         # 调度队列等待延迟
/usr/share/bcc/tools/offcputime -p <PID> 5   # 线程被阻塞在何处（锁/IO/网络）
/usr/share/bcc/tools/profile -p <PID> 10    # 采样栈
```

> ⚠️ on-CPU 火焰图只能解释「在跑的时候忙什么」；锁竞争、IO 等待、睡眠这类 **off-CPU 时间**必须用 `offcputime` 之类工具，否则会得出「CPU 使用率不高所以没问题」的错误结论。

### 场景六：系统调用洪泛、内核态占比异常

```bash
/usr/share/bcc/tools/syscount -p <PID> 5
```

```text
# 自定义：按进程统计系统调用次数，定时打印并自动退出
bpftrace -e '
tracepoint:raw_syscalls:sys_enter { @[comm] = count(); }
interval:s:10 { print(@); clear(@); }
interval:s:30 { exit(); }
'
```

---

## 5. 🐛 标准化排障路径

```text
① 现象量化：明确是 P99 延迟、吞吐下降、错误率还是 CPU 毛刺，记录时间窗口
② 定层：先排除应用层 → 再看宿主机资源（top/iostat/ss）→ 仍无解再上 eBPF
③ 选探针：能用 tracepoint 不用 kprobe；能加 predicate 就不全量采集
④ 小步验证：--dry-run → 短窗口（10~30s）→ 确认输出符合预期
⑤ 归因：把 eBPF 结果与业务变更、内核日志、监控曲线对齐，避免单点误判
⑥ 固化：转成常驻采集（CO-RE 程序）或写入巡检清单，验证修复后曲线回落
```

> ⚠️ **不要在生产长期挂着高频 kprobe 全量采集**。事件率高时（如每次网络包都触发）开销会显著上升；用 `interval` 定时聚合、`--since` 限制日志量、或改用采样型工具。诊断结束记得 Ctrl-C 结束并 `bpftool prog list` 确认程序已卸载。

---

## 6. 🧪 dev / prod 差异化建议

| 维度 | dev / 测试 | prod / 生产 |
| :--- | :--- | :--- |
| 内核准备 | 尽量打开 BTF、装 `kernel-devel`/`linux-headers` | 提前确认内核版本与 BTF，避免现场编译失败 |
| 权限 | 可 root 直接跑 | 走受控的跳板/特权容器，操作留审计；优先预编译 CO-RE 程序 |
| 脚本 | 自由写 kprobe 试错 | 优先 tracepoint / BCC 成熟工具，上线前 `--dry-run` |
| 时长 | 可长跑观察 | 短窗口（≤30s）、限定 PID/comm，避开业务高峰 |
| 结果 | 本地看 | 输出结构化（`-f json`）留证，纳入故障复盘 |

**上线前自检**：内核支持 BTF？`bpftrace -l` 能列出目标探针？`--dry-run` 通过？probe 有 predicate？采集窗口可控？回滚就是「停掉脚本」——确认脚本退出后程序/ map 确实释放。

---

## 7. ⚠️ 常见坑汇总

1. **内核无 BTF / 缺头文件** → BCC 运行时编译失败；先 `cat /sys/kernel/btf/vmlinux`、装对应版本 headers。
2. **容器里跑不起来** → 缺 `CAP_BPF`/`CAP_SYS_ADMIN` 或 seccomp 限制；需要显式授权而非盲目 `--privileged`。
3. **kprobe 函数名随内核版本变化** → 脚本换台机器就报"probe not found"；优先 tracepoint，或用 `bpftrace -l` 现场确认。
4. **忽略 predicate 导致开销过高** → 全量事件在高吞吐机器上可能明显影响时延。
5. **tracepoint 参数名猜错** → `args->xxx` 报类型错误；用 `bpftrace -l -v 'tracepoint:...'` 查字段。
6. **只看 on-CPU 数据** → 漏掉锁/IO/网络等待，须补 `offcputime`。
7. **脚本退出后程序残留** → `bpftool prog list` 复核，异常时手工清理。
8. **把 eBPF 当常驻监控直接上生产** → 临时诊断用 BCC/bpftrace，长期常驻应做成 CO-RE 程序并做资源压测。

---

## 8. 一屏速查

```bash
bpftrace -l 'tracepoint:syscalls:*'                  # 列出可用探针
bpftrace --dry-run -e '<程序>'                       # 干跑校验
bpftrace -e '<程序>'                                 # 单行执行
bpftrace -f json -e '<程序>'                         # JSON 输出
bpftrace --info                                     # 内核/构建能力
bpftool prog list                                   # 已加载的 eBPF 程序
/usr/share/bcc/tools/execsnoop                       # 短命进程
/usr/share/bcc/tools/opensnoop -p <PID>              # 文件打开
/usr/share/bcc/tools/biolatency 1 10                 # 块 IO 延迟
/usr/share/bcc/tools/tcpconnect                      # 主动连接
/usr/share/bcc/tools/tcplife                         # 连接生命周期
/usr/share/bcc/tools/offcputime -p <PID> 5           # off-CPU 归因
/usr/share/bcc/tools/syscount -p <PID> 5             # 系统调用统计
```
