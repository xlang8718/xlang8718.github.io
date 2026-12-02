# ⑨ 性能调优、压测与巡检

> **压测前先定目标、压测中盯紧指标、压测后留好基线。** 本文是 Linux 运维实战系列的第 ⑨ 篇，整理自日常工作笔记，已用专业知识审视并修正错误，涵盖 CPU / 内存 / 磁盘 / 网络四大维度的压测方法、内核网络参数调优（含对旧笔记中过时参数的修正）、sar 监控与内存 ECC 故障注入，最后给出一套可直接落地的巡检清单。🚀
>
> 配套阅读：[openEuler 与硬件管理](/linux-openeuler-hardware)、[Linux 系统恢复](/linux-recovery)、[Docker 故障处理手册](/docker-troubleshooting)

---

## 🎯 一、压测工具全景

> ⚠️ **压测只允许在测试/压测环境进行**。压测目标要明确：是测极限性能（选 Fio / iperf3），还是测系统在重压下的稳定性（选 stress / stress-ng）。bogo ops 等输出只适合做横向对比，不能直接等同于业务性能。

### 1.1 CPU 压测

```bash
# stress：创建 8 个进程，模拟用户态 CPU 打满 600 秒
stress --cpu 8 --timeout 600
# 创建 100 个 io 进程，模拟内核态（sy）打满
stress --io 100 --timeout 600
# 用户态 + 内核态同时打满
stress -c 8 -i 100 --verbose --timeout 600

# 无 stress 时可用 dd 兜底：每个核一个 dd 进程写 /dev/null
i=$(grep -c processor /proc/cpuinfo) && \
  seq $i | xargs -P $i -I {} bash -c 'echo "CPU {} running" && dd if=/dev/zero of=/dev/null'
killall dd    # 测完结束所有 dd
```

### 1.2 内存压测

```bash
# 5 个进程各 malloc 1G，持有 100 秒后释放
stress --vm 5 --vm-bytes 1G --vm-hang 100 --timeout 100s

# 也可用 ramfs 吃内存：写多少占多少，umount 即释放
mkdir /tmp/mem && mount -t ramfs ramfs /tmp/mem/
dd if=/dev/zero of=/tmp/mem/file bs=1024k count=2048
umount /tmp/mem/ && rmdir /tmp/mem/
```

> ⚠️ `--vm-bytes` 总分配量**不要超过系统内存的 80%**，否则触发 OOM Killer 可能杀掉关键进程。

### 1.3 磁盘 IO 压测

**dd 快速测试**（注意区分 DirectIO 与 BufferIO）：

| 目标 | 命令 | 说明 |
| :--- | :--- | :--- |
| IOPS 写 | `dd if=/dev/zero of=./a.dat bs=8k count=1M oflag=direct` | 绕过缓存 |
| IOPS 读 | `dd if=./a.dat of=/dev/null bs=8k count=1M iflag=direct` | 绕过缓存 |
| 带宽写 | `dd if=/dev/zero of=./a.dat bs=1M count=8k oflag=direct` | 绕过缓存 |
| 带宽写(缓存) | `dd if=/dev/zero of=./a.dat bs=1M count=8k conv=fdatasync` | 结束后强制刷盘，更贴近真实大文件写入 |

**Fio 专业测试**（测磁盘极限 IOPS / 带宽首选）：

```bash
fio -filename=test_file -direct=1 -iodepth 1 -thread -rw=<模式> \
    -ioengine=libaio -bs=<块大小> -size=1G -numjobs=10 -runtime=60 \
    -group_reporting -name=mytest
```

| `-rw=` 模式 | `-bs=` 建议 | 场景 |
| :--- | :--- | :--- |
| `write` / `read` | 64k | 顺序写 / 读 |
| `randwrite` / `randread` | 4k | 随机写 / 读 |
| `randrw`（加 `-rwmixread=70`） | 4k | 混合随机读写，70% 读 |

> 💡 `-direct=1` 绕过 page cache 测纯磁盘；随机场景用 4k 看 IOPS，顺序场景用大块看带宽。BufferIO 读测试因走 page cache，测的是内存而非磁盘。

### 1.4 网络压测（iperf / iperf3）

```bash
# 服务端（UDP 模式；不加 -u 默认 TCP）
iperf -u -s

# 客户端：UDP 100Mbps 打 60 秒，每 2 秒输出一次
iperf -u -c 192.0.2.10 -b 100M -t 60 -i 2

# 双向测试：1000Mbps 上下行，60 秒（iperf2 的 -d 参数）
iperf -u -c 192.0.2.10 -b 1000M -d -t 60 -i 1
```

| 结果字段 | 含义 |
| :--- | :--- |
| `Bandwidth` | 实测带宽 |
| `Jitter` | 延迟抖动 |
| `Lost/Total` | 丢包数 / 总包数（丢包率） |

### 1.5 网络故障模拟（tc netem）

```bash
tc qdisc show dev eth0                    # 查看当前规则
tc qdisc add dev eth0 root netem loss 1%  # 模拟 1% 丢包
tc qdisc add dev eth0 root tbf rate 1mbit burst 10kb latency 50ms  # 限速 1Mbps
tc qdisc del dev eth0 root                # 移除规则（测完务必清理！）
```

> 💡 tbf 限速参数：`rate` 带宽上限、`burst` 最大突发、`latency` 最大延迟。

---

## 🚀 二、stress-ng：更强的压测工具

stress-ng 是 stress 的现代化继任者，支持数百种压力器（stressor），适合做稳定性与混沌测试。

### 2.1 常用 I/O 压力器

| 压力器 | 行为 | 适用场景 |
| :--- | :--- | :--- |
| `--hdd N` | 创建/写入/读取/删除临时文件，产生真实磁盘读写 | 常规文件读写压力 |
| `--io N` | 频繁调用 `sync()` 强制刷盘 | 模拟大量 fsync/sync 的元数据写入 |
| `--aio N` | 走 Linux AIO 接口异步读写 | 数据库类异步 I/O 场景 |
| `--iomix N` | 混合读、写、sync、fdatasync | 最接近真实业务的混合负载 |

### 2.2 实战场景

```bash
# 场景一：混合负载稳定性测试（CPU + 内存 + 磁盘 + 网络，持续 30 分钟）
stress-ng --cpu 4 --vm 2 --vm-bytes 80% --hdd 2 --net 1 --timeout 30m --metrics-brief

# 场景二：真实混合 I/O（数据库/文件服务器负载）
stress-ng --iomix 4 --iomix-bytes 80% --timeout 10m

# 场景三：高并发 I/O（sync 调用 + 文件读写叠加）
stress-ng --io 4 --hdd 4 --hdd-bytes 1G --timeout 10m

# Docker 方式运行（免安装，指定临时文件目录）
docker run --rm -v /test:/test ghcr.io/colinianking/stress-ng \
  --hdd 4 --hdd-bytes 1G --timeout 60s --temp-path /test/
```

### 2.3 关键参数

| 参数 | 说明 |
| :--- | :--- |
| `--hdd-bytes` / `--iomix-bytes` | 各压力器写入的总数据量 |
| `--hdd-ops` / `--io-ops` / `--aio-ops` | 各压力器执行的操作次数 |
| `--timeout` | 持续时间，支持 `s` / `m` / `h` 单位 |
| `--metrics-brief` | 结束时输出 bogo ops 等简要指标 |

### 2.4 压测期间的监控组合

```bash
mpstat -P ALL 5        # 各核 CPU（重点看 %sys、%iowait）
iostat -x 1            # 磁盘：重点看 await（IO 响应时间）和 %util（设备繁忙度）
free -h                # 内存
sensors                # 温度：长时间满载可能过热降频，影响结果准确性
```

> ⚠️ 压测结束后用 `pkill stress-ng` 确认无残留进程；`--hdd-bytes` 必须远小于磁盘剩余空间，防止写满磁盘；`--vm-bytes` 不超过内存 80%，避免触发 OOM Killer。

### 2.5 交叉编译（ARM / 鲲鹏设备）

```bash
# 1. 确认目标端字节序：grep -i endian /proc/cpuinfo（01=小端，11=大端需 be 编译器）
export PATH=/opt/gcc-linaro-7.5.0-x86_64_aarch64-linux-gnu/bin:$PATH  # 2. Linaro/鲲鹏 GCC
# 3. 编译静态二进制（依赖见官方 README：libaio-devel、libbsd-devel、xxhash-devel 等）
make clean && STATIC=1 CC=aarch64-linux-gnu-gcc CXX=aarch64-linux-gnu-g++ make -j $(nproc)
file stress-ng    # 确认架构
# Fio 同理：./configure --cc=aarch64-linux-gnu-gcc --build-static && make -j $(nproc)
```

---

## 🌐 三、网络内核参数优化（含过时参数修正）

这是笔记中**错误最集中的部分**：原笔记参考的是多年前 Varnish / SunOne 时代的推荐配置，其中多个参数在 modern 内核上已被移除或会**明显降低性能**。逐项修正如下。

### 3.1 必须修正的参数

| 参数 | 原笔记值 | 建议值 | 理由 |
| :--- | :--- | :--- | :--- |
| `net.ipv4.tcp_tw_recycle` | `1` | **删除** | Linux 4.12 起已**从内核中移除**，新内核上设置直接报错；旧内核上开启会按时间戳丢弃来自不同 NAT 客户端的连接，导致公网/NAT 用户随机连不上 |
| `net.ipv4.tcp_timestamps` | `0` | `1` | 关闭时间戳会失去精确 RTT 测量与 PAWS 防回绕保护，且是开启 tcp_tw_recycle 的前提；现代内核应保持默认开启 |
| `net.ipv4.tcp_window_scaling` | `0` | `1` | 关闭后 TCP 窗口上限 64KB，**高带宽长延迟链路吞吐会断崖式下降**，必须开启 |
| `net.ipv4.tcp_sack` | `0` | `1` | 关闭 SACK 后丢包时只能退回 Go-Back-N 重传整个窗口，广域网/弱网性能显著变差 |
| `net.ipv4.tcp_syncookies` | `0` | `1` | 关闭即**放弃 SYN Flood 防护**，半连接队列打满后新连接直接被拒绝；除非明确知道后果，必须开启 |

> ⚠️ 旧笔记中"TIME_WAIT 快速回收靠 tcp_tw_recycle"的思路已过时。现代内核的正确做法是：保持 `tcp_timestamps=1`，靠 `tcp_fin_timeout`、四元组端口复用（`tcp_tw_reuse=1` 仅客户端方向有效）以及足够的本地端口范围来缓解 TIME_WAIT 堆积。

### 3.2 修正后的推荐配置（示例基线）

```bash
# /etc/sysctl.d/99-network-tuning.conf
# 本地端口范围（TIME_WAIT 多的服务可扩到全范围）
net.ipv4.ip_local_port_range = 1024 65535
# socket 收发缓冲上限（高带宽长肥管道场景可调大）
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_rmem = 4096 87380 16777216
net.ipv4.tcp_wmem = 4096 65536 16777216
# 连接建立与关闭（tw_reuse 仅对主动发起方即客户端角色有效）
net.ipv4.tcp_fin_timeout = 10
net.ipv4.tcp_tw_reuse = 1
net.ipv4.tcp_max_tw_buckets = 262144
# 保持开启的现代基础特性（RFC 1323 / SACK / SYN Flood 防护）
net.ipv4.tcp_timestamps = 1
net.ipv4.tcp_window_scaling = 1
net.ipv4.tcp_sack = 1
net.ipv4.tcp_syncookies = 1
# 队列与积压
net.core.netdev_max_backlog = 30000
net.core.somaxconn = 262144
net.ipv4.tcp_max_syn_backlog = 262144
net.ipv4.tcp_max_orphans = 262144
# 重试次数（加快失败连接释放）
net.ipv4.tcp_synack_retries = 2
net.ipv4.tcp_syn_retries = 2
```

```bash
sysctl -p /etc/sysctl.d/99-network-tuning.conf   # 立即生效
sysctl -a | grep ip_local_port_range             # 验证
```

> ⚠️ **参数没有万能值**：上表只是经过修正的安全基线。缓冲区大小、backlog 深度等必须结合实际业务用 iperf3 / 压测工具验证后再定，**不可盲目套用网上的"高性能配置"**。另外应用侧的 `somaxconn` 要生效，服务程序自身的 listen backlog 也要相应调大。

### 3.3 文件数与线程数上限

```bash
ulimit -n    # 当前最大打开文件数
ulimit -u    # 当前最大进程/线程数
```

```bash
# /etc/security/limits.conf
* soft nofile 204800
* hard nofile 204800
* soft nproc  204800
* hard nproc  204800
```

> 💡 systemd 服务不受 limits.conf 管控，需在 unit 文件中加 `LimitNOFILE=204800`；`/etc/security/limits.d/` 下的同名配置会覆盖 limits.conf。

---

## 📊 四、sar 性能监控与实时观测

sar 的核心优势是**历史回溯**：sysstat 默认每 10 分钟落盘一次，故障后可用 `sar -f` 复盘任意时间段，这是 vmstat / mpstat 等实时工具做不到的。

### 4.1 分维度速查

| 维度 | 命令 | 关键字段与判读 |
| :--- | :--- | :--- |
| CPU | `sar -u 1`、`sar -P ALL 1` | `%system` 内核态（中断开销）、`%user` 业务；`-P ALL` 观察中断是否集中在某核 |
| 负载 | `sar -q 1` | `runq-sz` 运行队列长度、`ldavg-1` 1 分钟负载 |
| 内存 | `sar -r 1` | `kbmemused` / `%memused` |
| Swap | `sar -S 1` | `kbswpin`/`kbswpout` 不为 0 说明内存紧张 |
| 磁盘 | `sar -d -p 1` | `await` > 20ms 需关注、`%util` 磁盘繁忙度 |
| 网卡 | `sar -n DEV 1` | `rxkB/s`、`rxpck/s` 流量；`rxdrop/s` 丢包（关键） |
| 网卡错误 | `sar -n EDEV 1` | `rxerr/s`、`txerr/s` 收发错误 |
| TCP | `sar -n TCP 1` | `retrans/s` 重传率，直接反映网络质量 |
| 上下文切换 | `sar -w 1` | `cswch/s` 飙升常见于中断风暴、频繁调度 |
| 中断总量 | `sar -I SUM 1` | 突然翻倍需查 `/proc/interrupts` 定位中断源 |

### 4.2 采集与回放

```bash
# 后台采集：CPU/内存/IO/负载/网络写入二进制文件
sar -u -r -b -w -n DEV -o /tmp/sar_data.bin 1 > /dev/null 2>&1 &
# 回放 / 指定时间段查看
sar -u -f /tmp/sar_data.bin
sar -s 10:00:00 -e 10:30:00 -f /tmp/sar_data.bin

# 混沌测试实时全景（一屏看 CPU/负载/上下文切换/中断 4 类指标）
sar -u -q -w -I SUM 1
```

> 💡 与 vmstat / mpstat 的分工：vmstat 快速全局快照适合应急，mpstat 精确定位单核 `%system` 尖刺，sar 负责历史复盘。**压测/注入测试全程建议后台挂一个 sar 采集。**

### 4.3 网络丢包专项（nstat）

```bash
# 持续观察 TCP 重传与缓冲区溢出
watch -d -n 1 'nstat -z | grep -E "TcpRetransSegs|TcpExtTCPLoss|TcpExtTCPFastRetrans|IpInDiscards|UdpRcvbufErrors"'
```

| 指标 | 含义 | 告警参考 |
| :--- | :--- | :--- |
| `TcpRetransSegs` | TCP 重传报文段总数（超时 + 快速重传） | 每秒持续 > 10 说明丢包严重 |
| `TcpExtTCPLoss` | 检测到丢包的事件次数 | > 0 即存在丢包 |
| `TcpExtTCPFastRetrans` | 快速重传段数 | 高速增长通常是乱序或轻微丢包 |
| `IpInDiscards` | IP 层入方向丢包（缓冲区满） | > 0 说明内核网络栈压力大 |
| `UdpRcvbufErrors` | UDP 接收缓冲区溢出丢包 | > 0 说明应用消费速度跟不上 |

### 4.4 常用资源排查命令

```bash
# 按 CPU / 内存排序看进程
ps aux --sort -%cpu | head
ps aux --sort -rss  | head
top -c -b -o +%MEM | head -n 20
# 磁盘 IO 详情（3 秒采样 5 次）
iostat -d -x -k 3 5
# 找大文件 / 大目录
find /home -type f -printf '%s %p\n' | sort -nr | head -10
du -hm /home --max-depth=3 | sort -nr | head -10
```

---

## 🧹 五、内存与缓存管理调优

### 5.1 关闭 / 限制 swap

```bash
# 临时关闭
swapoff -a
# 永久关闭：注释 /etc/fstab 中的 swap 行，并降低倾向值
echo 'vm.swappiness = 0' >> /etc/sysctl.conf
sysctl -p
```

> ⚠️ 数据库类应用建议 `swappiness=1` 而非 0（0 在部分内核上几乎完全禁止 swap，可能引发 OOM）；K8s 节点通常要求直接禁用 swap。

### 5.2 释放页缓存（drop_caches）

```bash
echo 1 > /proc/sys/vm/drop_caches   # 清 pagecache
echo 2 > /proc/sys/vm/drop_caches   # 回收 slab（dentry / inode 缓存）
echo 3 > /proc/sys/vm/drop_caches   # 两者都清
```

> ⚠️ **cached 是"该用的缓存"不是"该清的垃圾"**。`drop_caches` 会造成后续 IO 短暂变慢，生产环境不要例行化执行；通常仅用于压测前取得干净基线。

### 5.3 经典案例：maildrop 堆积小文件撑爆系统

cron 执行输出会以邮件发给任务所有者，若 postfix/sendmail 异常，小文件会无限堆积在 `/var/spool/postfix/maildrop`（文件名过长导致 `rm` 都删不动）：

```bash
# 用 rsync 空目录覆盖删除（rm 对海量长文件名无效）
mkdir /tmp/blankdir
rsync -av --delete /tmp/blankdir/ /var/spool/postfix/maildrop/
# ⚠️ 必须恢复权限，否则 sendmail 打不开目录会导致进程堆积、内存耗尽死机
chown -R postfix:postdrop /var/spool/postfix/maildrop
chmod -R 730 /var/spool/postfix/maildrop
```

根治：crontab 中将 `MAILTO="root"` 改为 `MAILTO=""`，或每条 cron 命令尾部加 `&> /dev/null`。

---

## 💉 六、内存 ECC 故障注入（RAS / EINJ）

适用于混沌工程：批量注入可纠正错误（CE）风暴，验证 OS / K8s 对内存亚健康状态的感知、自愈与隔离能力。

### 6.1 前置条件

| 条件 | 检查方式 |
| :--- | :--- |
| 硬件支持 ECC + ACPI EINJ，BIOS 开启 RAS / Error Injection | 查 BIOS 选项 |
| 内核启用 `CONFIG_ACPI_APEI_EINJ` | `ls /sys/firmware/acpi/tables/EINJ` |
| 加载 einj 模块 | `sudo modprobe einj` |

### 6.2 cmcistorm 注入 CE 风暴

```bash
git clone https://gitee.com/anolis/ras-tools.git && cd ras-tools
make && sudo make install

# 取一个合法物理地址（选 System RAM 区域起始地址）
cat /proc/iomem | grep -i "System RAM"

# 注入 CE 风暴（-p 物理地址必需；-c 注入次数；-d 注入间隔微秒）
sudo cmcistorm -p 0x1b5e20000
```

ras-tools 其他工具：`hornet`（进程注入 UE）、`einj_mem_uc`（精细 UE 注入）、`rep_ce_page`（反复 CE 直至内核下线该页）。

### 6.3 对指定进程内存注入 CE（以 MySQL 为例）

思路：**先定位虚拟地址 → 转物理地址 → EINJ 注入**。

```bash
# 1. 找进程与可写内存区域（rw-p，页对齐地址）
pgrep mysqld && cat /proc/<PID>/maps
# 2. 用 vtop（ras-tools 自带）把虚拟地址转成物理地址
sudo ./vtop 0x7f8a4c000000 12345
# 输出 vtop(7f8a4c000000,12345) = 1a3b4c000
# 3. EINJ 设置参数（0x8 = 内存可纠正错误 CE）
cd /sys/kernel/debug/apei/einj/
echo 0x8 | sudo tee error_type
echo 0x1a3b4c000 | sudo tee param1
echo 0xfffffffffffff000 | sudo tee param2
# 4. 两步注入：先注入不触发，再用 gdb 读该虚拟地址触发
echo 1 | sudo tee notrigger
echo 1 | sudo tee error_inject
sudo gdb -p <PID>
(gdb) x/1gx 0x7f8a4c000000   # 读取瞬间触发 CE
```

### 6.4 观测与统计

```bash
dmesg | tail -20                                        # 应出现 EDAC MC0: CE ... 日志
sudo ras-mc-ctl --summary                               # rasdaemon 汇总 CE 事件
cat /sys/devices/system/edac/mc/mc*/csrow*/ch*_ce_count # 直接读 EDAC 计数

# 配合 sar 观察 CE 风暴对系统的影响（中断 / 上下文切换 / %sys）
sar -u -q -w -I SUM 1
```

> ⚠️ **严禁在生产环境执行**：UE 注入极易导致宕机；高频 CE 注入若 BIOS 的 CE 阈值过低（如 1）会引发 SMI 风暴造成严重性能抖动，测试前应调高阈值。物理地址必须准确，否则可能直接打崩内核。

---

## 📋 七、巡检清单（日 / 周 / 月）

### 7.1 日常（可脚本化，异常才告警）

| 检查项 | 命令 | 关注点 |
| :--- | :--- | :--- |
| 磁盘空间 | `df -h` | 使用率 > 80% 告警 |
| inode | `df -i` | 海量小文件耗尽 inode |
| 内存 / Swap | `free -h`、`sar -S` | swap in/out 不为 0 |
| 负载 | `uptime`、`sar -q` | load > 核数 × 0.7 持续需关注 |
| 磁盘 IO | `iostat -x 1` | `await` > 20ms、`%util` > 90% |
| 网络丢包 | `sar -n EDEV 1`、nstat | `rxdrop/s`、重传率 |
| 关键进程 | `ps aux` / `systemctl status` | 存活与重启次数 |
| 系统日志 | `dmesg -T --level=err` | OOM、IO error、EDAC CE |

### 7.2 每周

- [ ] 历史趋势复盘：`sar -f` 回看一周 CPU / 内存 / 网络曲线，更新性能基线
- [ ] 大文件 / 大目录排查：`du`、日志轮转是否正常
- [ ] 补丁与安全更新检查（测试环境验证后灰度）
- [ ] 备份恢复演练：抽样恢复验证备份有效性

### 7.3 每月

- [ ] 压测一轮（stress-ng / fio / iperf3），与基线对比判断硬件衰减
- [ ] 硬件健康：`ras-mc-ctl --summary` 查 ECC 错误趋势、`sensors` 查温度
- [ ] 内核参数复核：`sysctl -a` 与基线 diff，防止被临时改动
- [ ] 巡检脚本输出归档，异常项闭环跟踪

---

## 📝 整理说明

本文整理自 Linux-压测、Linux-巡检、Linux-调优工具、网络内核参数优化、stress-ng、ras-tool 等笔记，审视过程中修正的关键错误：

1. **删除 `net.ipv4.tcp_tw_recycle = 1`**：该参数 Linux 4.12 起已从内核移除，且在 NAT 环境下会误杀连接，是旧配置中最危险的一条。
2. **`tcp_timestamps`、`tcp_window_scaling`、`tcp_sack` 由 0 改为 1**：原笔记关闭这三项会失去精确 RTT 测量、64KB 以上大窗口与选择性重传能力，严重降低网络性能。
3. **`tcp_syncookies` 由 0 改为 1**：原配置等于放弃 SYN Flood 防护，半连接被打满时服务直接不可用。
4. **TIME_WAIT 治理思路更新**：改为 `tcp_tw_reuse`（仅客户端方向）+ 扩大 `ip_local_port_range` + `tcp_max_tw_buckets` 的现代做法。
5. **`vm.swappiness=0` 风险提示**：部分内核上 0 意味着几乎禁止 swap，数据库场景建议 1，K8s 节点建议直接禁用 swap。
6. **补充 `drop_caches` 的适用边界**：缓存并非越清越好，例行清理反而拖慢 IO，仅用于压测取基线。
7. **maildrop 清理后必须恢复属主权限**：原文强调过此点但容易遗漏，整理时单列并加警示。
8. **网络 IP 已脱敏**：笔记中的真实 IP 统一替换为文档示例地址（192.0.2.x），`iperf -d` 双向测试在 iperf3 中语法不同，需要双向时建议各起一个反向流。
