# ⑧ 系统启动、内核与故障恢复

> **本文是 Linux 运维实战系列的第 ⑧ 篇，整理自日常工作笔记，已用专业知识审视并修正错误。** 内容覆盖启动流程、单用户模式与密码重置、内核编译与模块管理、Core Dump 捕获、SELinux 排障，以及误删 `/usr` 的恢复入口，按"启动 → 内核 → 故障恢复"的顺序重新组织。🚀
>
> 配套阅读：[⑦ 软件包管理与 RPM 制作](/linux-package-rpm) · [恢复误删除的 /usr 目录](/linux-recovery) · [Docker 故障处理手册](/docker-troubleshooting)

---

## 🎯 一、Linux 启动流程全景

### 1.1 传统 SysV 启动十步

笔记中的启动过程描述的是 **SysV init** 时代（CentOS 6 及更早）的经典流程，仍是理解启动链路的基础：

| 步骤 | 阶段 | 关键动作 |
| :--- | :--- | :--- |
| 1 | 加电自检 | BIOS/UEFI 初始化硬件 |
| 2 | 读取 MBR | 按 BIOS 指定读取引导扇区到内存 `0x7c00` |
| 3 | GRUB 引导 | 第一个计算机软件程序，读取配置、选择内核 |
| 4 | 加载 kernel | 解压内核到内存，`start_kernel()` 启动初始化 |
| 5 | 运行级别 | 读取 `/etc/inittab` 确定 runlevel |
| 6 | 系统初始化 | `/etc/rc.d/rc.sysinit` 设定 PATH、网络、swap、`/proc`、SELinux |
| 7 | 加载内核模块 | 读取 `/etc/modules.conf`、`/etc/modules.d/` |
| 8 | 运行级别服务 | `/etc/rc{0..6}.d` 中的 `S`（启动）/`K`（停止）脚本 |
| 9 | 本地启动脚本 | 执行 `/etc/rc.d/rc.local`（可放自定义启动程序） |
| 10 | 登录 | 执行 `/bin/login` 进入系统 |

> ⚠️ **版本差异**：CentOS/RHEL 7 起改用 **systemd**，`/etc/inittab`、`rc.sysinit`、`rc{0..6}.d` 已被 `target` + unit 取代；`/etc/rc.local` 仍兼容但需 `chmod +x` 并启用 `rc-local.service`。排查现代系统启动问题请用 `systemd-analyze`、`systemctl list-units --failed`。

### 1.2 systemd 时代的对应关系

| SysV 概念 | systemd 对应 | 常用命令 |
| :--- | :--- | :--- |
| runlevel 3 | `multi-user.target` | `systemctl set-default multi-user.target` |
| runlevel 5 | `graphical.target` | `systemctl isolate graphical.target` |
| 单用户模式 | `rescue.target` / `emergency.target` | `systemctl rescue` |
| `rc.local` | `rc-local.service` | `systemctl status rc-local` |
| 服务启动脚本 | unit 文件 | `systemctl enable --now <服务>` |

### 1.3 用 /etc/profile.d 添加全局环境变量

`/etc/profile` 在 login 时执行，并遍历 `/etc/profile.d/*.sh`（及应用 `sh.local`）：

```bash
for i in /etc/profile.d/*.sh /etc/profile.d/sh.local; do
    [ -r "$i" ] || continue
    if [ "${-#*i}" != "$-" ]; then . "$i"; else . "$i" >/dev/null; fi
done
unset i
```

> 💡 自定义全局环境变量推荐新建 `/etc/profile.d/<名称>.sh`，不要直接改 `/etc/profile`，便于升级与回滚。

---

## 🎯 二、单用户模式与 root 密码重置

单用户（维护）模式用于文件系统修复、挂载点修复、忘记 root 密码后重置。系统挂载本地文件系统但不启用网络，仅启动最少服务。

### 2.1 三种方法对比

| 方法 | 内核参数 | 进入方式 | 适用场景 |
| :--- | :--- | :--- | :--- |
| 1 `rd.break` | 在 `linux16`/`linux` 行尾加 `rd.break` | 中断在 initramfs，根目录挂 `/sysroot` 且为只读 | 最通用，官方推荐 |
| 2 `init=/bin/bash` | 把 `rhgb quiet` 换成 `init=/bin/bash` | 直接拿到 shell，`/` 为只读 | 快速改密码 |
| 3 `rw init=/sysroot/bin/sh` | 把 `ro` 换成 `rw init=/sysroot/bin/sh` | 直接以读写挂载进入 | 一步到位，但绕过部分初始化 |

### 2.2 方法 1：rd.break（推荐）

```bash
# GRUB2 界面按 e，在 linux16（CentOS7）或 linux（CentOS8）行尾添加 rd.break，Ctrl+x 启动
mount | grep root          # 确认此时 /sysroot 是 ro 只读
mount -o remount,rw /sysroot
chroot /sysroot
passwd root                # 重置密码
touch /.autorelabel        # ⚠️ 关键：SELinux 重新标记（见 2.5）
exit                       # 退出 chroot
exit                       # 或 reboot -f 重启
```

### 2.3 方法 2：init=/bin/bash

```bash
# GRUB2 界面按 e，把 rhgb quiet 替换为 init=/bin/bash（或 init=/bin/sh），Ctrl+x 启动
mount -o remount,rw /
passwd root
touch /.autorelabel        # ⚠️ 不要漏
exec /sbin/init 6          # 重启（等价于 reboot）
```

### 2.4 方法 3：rw init=/sysroot/bin/sh

```bash
# GRUB2 界面按 e，把 linux/linux16 行中的 ro 替换为 rw init=/sysroot/bin/sh，Ctrl+x 启动
chroot /sysroot
passwd root
touch /.autorelabel        # ⚠️ 不要漏
reboot -f
```

### 2.5 ⚠️ SELinux 重标记：修改密码后必做

> **这是原文遗漏的关键步骤**：CentOS/RHEL 7/8 默认启用 SELinux，在单用户模式下用 `passwd` 修改 `/etc/shadow` 会破坏文件的安全上下文。若不在重启前创建 `/.autorelabel`，系统可能因上下文错误导致登录异常或服务起不来。

```bash
# chroot 内执行，实际创建的是 /sysroot/.autorelabel
touch /.autorelabel

# 原理：下次启动时 SELinux 自动遍历并重新标记所有文件，首次启动会较慢
# 如果系统原本是 disabled，则不必执行
```

| 场景 | 是否需要 `touch /.autorelabel` |
| :--- | :--- |
| SELinux = enforcing/permissive，改了密码或系统文件 | **必须** |
| SELinux = disabled | 不需要 |
| 仅做只读检查、未改任何文件 | 不需要 |
| 从救援模式重装 RPM 包 | 建议执行 |

### 2.6 dev / prod 建议

| 项目 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 单用户操作 | 可直接在控制台操作 | 需双人复核 + 带外管理（IPMI/iDRAC） |
| GRUB 保护 | 无密码 | 设置 GRUB 密码，防止任意改内核参数 |
| 操作留痕 | 无所谓 | 录屏/工单记录，事后审计 |
| 密码重置 | 直接改 | 优先走账号系统/密钥，重置后强制轮换 |
| 回退方案 | 重装了事 | 操作前确认有可用旧内核与快照 |

---

## 🎯 三、内核编译与安装

### 3.1 源码获取与依赖

```bash
# 常见内核源
# https://www.kernel.org/
# https://elrepo.org
# https://mirrors.tuna.tsinghua.edu.cn/kernel/

yum -y install gcc gcc-c++ bc make cmake elfutils-libelf-devel \
               openssl-devel ncurses ncurses-devel bison flex
```

### 3.2 生成配置文件 `.config`

```bash
tar -xvf linux-4.19.254.tar.xz
cd linux-4.19.254

# 方式一：交互式配置
make menuconfig

# 方式二（推荐）：复用当前系统配置并补全新增选项
cp /boot/config-$(uname -r) .config
sh -c 'yes "" | make oldconfig'   # 新选项按默认回答
# 或：make olddefconfig           # 自动接受新选项默认值，无交互
```

| 命令 | 行为 | 适用 |
| :--- | :--- | :--- |
| `make menuconfig` | 全交互式菜单 | 需要精细裁剪 |
| `make defconfig` | 生成默认配置 | 全新内核、无历史配置 |
| `make oldconfig` | 基于旧 `.config`，新选项逐个询问 | 有旧配置且想确认 |
| `make olddefconfig` | 基于旧 `.config`，新选项直接用默认 | 批量/无人值守 |

### 3.3 编译与安装

> ⚠️ **原文关键错误**：笔记把 `make mrproper && make clean` 写在"编译"章节、紧跟在 `make -j $(nproc)` 之后。**`make mrproper` 会删除包括 `.config` 在内的几乎所有生成文件**，放在这里等于把刚配好的配置清掉。正确顺序是"先清理 → 再配置 → 再编译"，且**编译完成后不要再执行 mrproper**。

```bash
# ① 首次编译前清理（清掉残留配置，必须在拷贝 .config 之前）
make mrproper
make clean

# ② 准备配置
cp /boot/config-$(uname -r) .config
make olddefconfig

# ③ 编译（-j 用全部 CPU）
make -j $(nproc)

# ④ 安装模块与内核（原文遗漏，缺这两步新内核无法启动）
make modules_install
make install
```

> 💡 `make install` 会自动把 `vmlinuz`、`initramfs`、`System.map` 安装到 `/boot` 并生成 GRUB 菜单项。自定义路径或发行版差异请参考内核 Makefile。

### 3.4 设置默认启动内核

> ⚠️ **原文高风险写法**：`grub2-set-default 0` 依赖菜单顺序，一旦新增/删除内核，序号就会漂移，可能误指向旧内核甚至救援模式。**推荐按内核标题设置**。

```bash
# 查看 GRUB 菜单中的内核标题
awk -F\' '$1=="menuentry " {print i++ " : " $2}' /etc/grub2.cfg
# 示例输出：
# 0 : CentOS Linux (4.19.254) 7 (Core)
# 1 : CentOS Linux (3.10.0-1160.el7.x86_64) 7 (Core)

# ✅ 推荐：按标题设置（不受菜单顺序影响）
grub2-set-default 'CentOS Linux (4.19.254) 7 (Core)'

# ❌ 不推荐：按序号，菜单变化后会失效
# grub2-set-default 0

# 验证当前默认项
grub2-editenv list
```

| 启动方式 | 重新生成 GRUB 配置命令 |
| :--- | :--- |
| 传统 BIOS | `grub2-mkconfig -o /boot/grub2/grub.cfg` |
| UEFI（CentOS） | `grub2-mkconfig -o /boot/efi/EFI/centos/grub.cfg` |
| UEFI（RHEL） | `grub2-mkconfig -o /boot/efi/EFI/redhat/grub.cfg` |

> 💡 `/etc/grub2.cfg` 通常是 `/boot/grub2/grub.cfg` 的软链接；UEFI 系统对应 `/etc/grub2-efi.cfg`。改完默认项用 `grub2-editenv list` 确认，重启后 `uname -r` 验证。

### 3.5 卸载自定义内核

> ⚠️ **原文版本号不一致**：编译章节用的是 `linux-4.19.254`，卸载示例却写 `4.19.12`。本文统一为 **4.19.254**；实际操作时以 `uname -r` 和 `/lib/modules/` 下的真实目录为准。

```bash
# 先确认当前运行内核，切勿删除正在使用的内核
uname -r
ls /lib/modules/

# 方式一：rpm/yum 安装的内核
yum remove -y kernel-4.19.254

# 方式二：手工编译安装的内核（无 rpm 记录）
rm -rf /lib/modules/4.19.254
rm -f /boot/initramfs-4.19.254.img
rm -f /boot/vmlinuz-4.19.254
rm -f /boot/System.map-4.19.254
grub2-mkconfig -o /boot/grub2/grub.cfg
```

> ⚠️ **务必保留至少 1~2 个可回退内核**。删光内核后一旦新内核启动失败，只能进救援模式重装。

### 3.6 把内核编译成 RPM 包

```bash
yum -y install rpm-build rpmdevtools
rpmdev-setuptree

cd linux-4.19.254
make mrproper && make clean      # 编译前清理
cp /boot/config-$(uname -r) .config
make olddefconfig
make -j $(nproc) rpm-pkg         # 生成 kernel / kernel-headers / kernel-devel 三个 rpm

ls ~/rpmbuild/RPMS/x86_64/
```

### 3.7 用 ELRepo 安装长期支持内核

不想自己编译时，用 ELRepo 的 `kernel-lt`（LTS）最省事：

```bash
rpm --import https://www.elrepo.org/RPM-GPG-KEY-elrepo.org
yum install -y https://www.elrepo.org/elrepo-release-7.el7.elrepo.noarch.rpm

yum --enablerepo=elrepo-kernel list kernel
yum --enablerepo=elrepo-kernel install -y kernel-lt

# 按标题设为默认（标题以实际 grub 菜单为准）
awk -F\' '$1=="menuentry " {print i++ " : " $2}' /etc/grub2.cfg
grub2-set-default 'CentOS Linux (5.4.278-1.el7.elrepo.x86_64) 7 (Core)'
grub2-mkconfig -o /boot/grub2/grub.cfg
reboot
```

---

## 🎯 四、内核模块管理

> 原笔记此节仅有一张 Linux 性能工具图谱，没有可落地的命令。以下按专业实践补充内核模块的常用操作。

### 4.1 常用命令速查

| 命令 | 作用 | 注意 |
| :--- | :--- | :--- |
| `lsmod` | 列出已加载模块 | 读 `/proc/modules` |
| `modinfo <模块>` | 查看模块信息（作者、参数、依赖） | 加载前排查必备 |
| `modprobe <模块>` | 加载模块 | **自动处理依赖**，推荐 |
| `modprobe -r <模块>` | 卸载模块 | 会一并卸载不再被依赖的模块 |
| `insmod /path/to/x.ko` | 加载指定 ko 文件 | **不处理依赖**，仅调试用 |
| `rmmod <模块>` | 卸载模块 | 被占用会失败 |
| `depmod -a` | 重建模块依赖关系 | 新增自定义模块后执行 |

### 4.2 加载持久化与黑名单

```bash
# 开机自动加载：新建 /etc/modules-load.d/myapp.conf，每行一个模块名
# nf_conntrack
# br_netfilter

# 设置模块参数 / 黑名单：/etc/modprobe.d/myapp.conf
# options nf_conntrack hashsize=131072
# blacklist nouveau        # 禁用冲突模块（如装 NVIDIA 驱动前）

# 改完重建依赖并验证
depmod -a
lsmod | grep -E 'nf_conntrack|br_netfilter'
```

### 4.3 模块相关故障排查

| 现象 | 排查命令 | 常见原因 |
| :--- | :--- | :--- |
| 模块加载失败 | `modinfo <模块>` + `dmesg \| tail` | 依赖缺失、版本与内核不匹配 |
| 模块被占用无法卸载 | `lsof \| grep <模块>` | 有进程在使用，或模块被其他模块依赖 |
| 开机模块未生效 | `journalctl -b \| grep <模块>` | 配置文件路径错误、未执行 `depmod` |

---

## 🎯 五、Core Dump 捕获与分析

### 5.1 触发条件

Linux 对 `SIGQUIT(3)`、`SIGABRT(6)`、`SIGFPE(8)`、`SIGSEGV(11)` 的默认处理会生成 core 文件；若程序自行捕获这些信号则不生成。

```bash
# 查看当前限制：0 表示关闭
ulimit -c

# 开启且不限制大小（原文 "ulimit - c" 中间有空格，是错误的）
ulimit -c unlimited

# 触发测试：让指定进程产生 core
kill -6 <pid>      # SIGABRT
```

### 5.2 配置 core 文件生成位置与命名

```bash
# 文件名带 PID，避免互相覆盖
echo 1 > /proc/sys/kernel/core_uses_pid     # 生成 core.<pid>

# 集中存放 + 自定义格式
mkdir -p /corefile
echo '/corefile/core-%e-%p-%t' > /proc/sys/kernel/core_pattern
```

| 占位符 | 含义 |
| :--- | :--- |
| `%e` | 可执行文件名 |
| `%p` | 进程 PID |
| `%t` | 时间戳（秒） |
| `%h` | 主机名 |
| `%u` | 真实 UID |

> ⚠️ `core_pattern` 若以 `|` 开头表示把 core 交给管道程序处理（如 `systemd-coredump`、`ABRT`），此时不会直接落盘。永久生效需写入 `/etc/sysctl.conf` 或 `/etc/sysctl.d/*.conf`，用户级限制写入 `/etc/security/limits.conf`。

### 5.3 分析 core 文件

```bash
# 用 gdb 打开「程序 + core」，进入后 bt full 看完整调用栈、info threads 看线程
gdb /path/to/binary /corefile/core-<name>-<pid>-<time>
```

> 💡 生产环境 core 文件可能包含内存中的敏感数据（密码、token），分析后及时清理或脱敏归档；同时用 `ulimit -c` 或 systemd 限制单文件大小，防止撑爆磁盘。

---

## 🎯 六、SELinux 常见问题

### 6.1 查看与开关

```bash
sestatus              # 完整状态
getenforce            # 当前模式：Enforcing / Permissive / Disabled

setenforce 0          # 临时降为 Permissive（只记录不拦截）
setenforce 1          # 临时切回 Enforcing

# 永久修改：/etc/selinux/config
# SELINUX=disabled    ⚠️ 注意是 disabled，原文写成 disable 是无效值
# 从 disabled 切到 enforcing 需重启，且建议先 permissive 观察日志
```

### 6.2 三种放行方式

| 方式 | 命令 | 适用 |
| :--- | :--- | :--- |
| 布尔值 | `setsebool -P httpd_can_network_connect 1` | 已有策略开关（如 nginx 反向代理） |
| 端口标签 | `semanage port -a -t http_port_t -p tcp 9980` | 非标准端口被拦截 |
| 重标记 | `touch /.autorelabel && reboot` | 文件上下文全面错乱（误删/恢复后） |

```bash
# 方式一：分析 audit 日志生成自定义模块（最后手段，需人工审查）
ausearch -c 'nginx' --raw | audit2allow -M pl-nginx   # 审查 pl-nginx.te 后再 semodule -i pl-nginx.pp

# 方式二：端口管理（RHEL8 包名为 policycoreutils-python-utils）
yum install -y policycoreutils-python
semanage port -l | grep http
semanage port -a -t http_port_t -p tcp 9980    # 删除用 semanage port -d -t http_port_t -p tcp 9980

# 方式三：重新标记
touch /.autorelabel && shutdown -r now
```

> ⚠️ `audit2allow` 生成的策略**可能过度放行**，务必审查 `.te` 文件内容后再 `semodule -i`；生产环境优先用布尔值和端口标签这种最小权限方式。

---

## 🎯 七、误删 /usr 的恢复（简要）

误删 `/usr` 后，可利用 `/var/lib/rpm` 中保存的校验信息，在救援模式（Rescue Mode）下逐包比对、找回缺失文件。核心思路：

```bash
# 救援模式下
rpm -qaV --root /mnt/sysimage > /tmp/rpm_qaV.log
grep missing /tmp/rpm_qaV.log | awk '{print $NF}' > /tmp/missing_file
# 反查所属 RPM → 去重 → 从光盘/网络取回 → rpm --root /mnt/sysimage 强制重装
# 若开启 SELinux：touch /.autorelabel
```

> ⚠️ 完整步骤（含批量重装、联网下载、注意事项）已单独成文，见 **[恢复误删除的 /usr 目录](/linux-recovery)**，本篇不再重复。

---

## 🎯 八、dev / prod 建议

| 项目 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 默认内核 | 可用最新主线内核 | 固定 LTS 内核，保留旧内核回退 |
| 内核编译 | 本地直接编译调试 | 隔离环境构建 + 签名 + 测试后灰度上线 |
| SELinux | `permissive` 方便调试 | `enforcing`，用 audit 日志精细放行 |
| Core Dump | 开启，本地 gdb 分析 | 集中收集 + 限制大小 + 脱敏后分析 |
| GRUB 保护 | 无需密码 | 设置 GRUB 密码，防内核参数被篡改 |
| 内核参数变更 | 直接改 | 走变更单，先在备机验证 |
| 故障恢复 | 可随意重装 | 操作前快照 + 带外管理 + 双人复核 |

---

## 📝 整理说明

原文为日常随手笔记，存在步骤缺失、顺序错误与版本不一致，整理时逐条修正：

1. **修正 `make mrproper` 位置**：原文在"编译"章节把 `make mrproper && make clean` 写在 `make -j` 之后，而 `mrproper` 会删除 `.config`。已调整到"编译前清理"，并强调编译后不可再执行；同时补齐原文遗漏的 `make modules_install` 和 `make install`。
2. **修正 `grub2-set-default 0`**：按序号设置依赖菜单顺序，新增内核后会失效。改为用 `grub2-set-default '<内核标题>'`，并补充 BIOS/UEFI 下 `grub2-mkconfig` 的正确输出路径。
3. **统一内核版本号**：编译章节用 `4.19.254`，卸载示例却写 `4.19.12`。已统一为 4.19.254，并提示以 `uname -r` 与 `/lib/modules/` 实际目录为准。
4. **补充 SELinux 重标记**：单用户模式修改 root 密码后会破坏 `/etc/shadow` 的上下文，原文虽在步骤中出现 `touch /.autorelabel` 但未说明其必要性。已单列 2.5 节说明"改密码后必须执行"及例外场景。
5. **修正 core dump 命令**：原文 `ulimit - c`（中间有空格）为错误写法，改为 `ulimit -c unlimited`；补充 `core_pattern` 占位符表与以 `|` 开头的管道处理说明。
6. **修正 SELinux 配置值**：原文 `SELINUX=disable` 是无效值，正确为 `SELINUX=disabled`。
7. **补充说明 systemd 差异**：原笔记启动流程为 SysV 时代内容，已补充 systemd 对应关系与 `systemd-analyze` 等现代排障命令，避免照搬到 CentOS 7+ 产生误解。
8. **重组与去重**：内核模块一节原仅有性能工具图谱，已补充可落地的模块管理命令；`/usr` 恢复只保留思路并链接到已有专文；删除 `[TOC]`、外链图片与重复段落，按"启动 → 单用户 → 内核 → 模块 → Core Dump → SELinux → 恢复"重排。
