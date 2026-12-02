# ④ 磁盘管理与文件系统修复

> **磁盘操作的黄金法则：动分区之前先备份，动手之前先确认设备名。** 本文整理扩容、挂载、swap、修复与容量排查的完整实战流程，覆盖 LVM / 非 LVM / GPT 大盘 / 云硬盘等场景。💾
>
> 本文是 Linux 运维实战系列的第 ④ 篇，整理自日常工作笔记，已用专业知识审视并修正错误。配套阅读：[③ 系统初始化与基础配置](/linux-init-setup)、[恢复误删除的 /usr 目录](/linux-recovery)

---

## 🎯 一、容量排查三板斧：lsblk / df / du

```bash
lsblk          # 块设备拓扑：盘 → 分区 → 挂载点，一眼看清
df -h          # 文件系统维度的已用/可用容量
df -i          # inode 使用率（海量小文件会"有空间但写不进"）
du -sh /path   # 目录实际占用大小
```

### 1.1 查找大文件与大目录

```bash
# 找出超过 800M 的文件并按大小排序
find . -type f -size +800M -print0 | xargs -0 du -h | sort -nr

# 找出最大的目录（只看两层，取 Top 12）
du -hm --max-depth=2 | sort -nr | head -12
```

| 命令 | 适用场景 |
| :--- | :--- |
| `find -size +800M` | 精确定位单个大文件（日志、dump、镜像） |
| `du --max-depth=1/2` | 逐层定位膨胀的目录 |
| `du -hm | sort -nr | head` | 从根开始全局 Top 排行 |
| `df -i` | 小文件风暴导致 inode 耗尽 |

> 💡 `-print0 | xargs -0` 组合可以正确处理带空格的文件名，比直接管道给 `ls` 更稳。

### 1.2 df 与 du 结果不一致的经典原因

`df` 看文件系统，`du` 看目录树。不一致最常见的两个原因：

| 原因 | 现象 | 处理 |
| :--- | :--- | :--- |
| **已删除但句柄未释放** | df 显示占用高，du 找不到对应文件 | `lsof -n | grep deleted`，重启对应进程释放句柄 |
| **挂载点覆盖** | 旧数据被新挂载的盘"盖住" | 挂载前先确认挂载目录为空 |

```bash
# 找出占用空间但已删除的文件及其进程
lsof -n | grep deleted | sort -k7 -nr | head

# 释放方式：优雅重启对应服务（首选）
systemctl restart <服务名>
```

> ⚠️ 笔记原文直接 `kill -9 XXX` 任意进程，**不可取**：应先通过 `lsof` 输出的第二列（PID）和命令名确认是哪个服务，优先 systemctl 优雅重启；日志类服务（如 Java 应用）重启后句柄即释放。

预防方案：大日志用 `truncate`/`cp /dev/null` 清空代替 `rm`（写进程持有句柄时 rm 不释放空间），或规范接入 logrotate：

```bash
truncate -s 0 /data/app/logs/app.log    # 在线清空，立即释放空间
```

---

## 🎯 二、新盘上线：分区 → 格式化 → 挂载

> ⚠️ **数据无价，先备份！** 多盘环境下务必用 `lsblk` + `ls -l /dev/disk/by-id/` 双重确认目标盘，格式化不可逆。

### 2.1 标准流程

```bash
# 1. 确认新盘（示例：500G 的 /dev/vdc，无分区无挂载点）
lsblk
NAME   MAJ:MIN RM  SIZE RO TYPE MOUNTPOINT
vda    253:0    0   20G  0 disk
└─vda1 253:1    0   20G  0 part /
vdb    253:16   0   64M  1 disk
vdc    253:32   0  500G  0 disk

# 2. 分区（fdisk 交互：p 查看 → n 新建 → 一路回车 → w 保存）
fdisk /dev/vdc

# 3. 格式化为 xfs
mkfs.xfs /dev/vdc1

# 4. 取 UUID
blkid /dev/vdc1

# 5. 挂载并写入 fstab
mkdir -p /storage/disk1
mount /dev/vdc1 /storage/disk1
```

### 2.2 fstab 开机自动挂载

```text
# /etc/fstab 格式：<设备>  <挂载点>  <文件系统>  <选项>  <dump>  <fsck顺序>
UUID=0da6218e-28b1-4076-8a84-89578146e39b  /storage/disk1  xfs  defaults  0 2
```

| 字段 | 说明 | 建议 |
| :--- | :--- | :--- |
| 设备 | 推荐用 **UUID**（`/dev/vdc1` 在云盘扩容/迁移后可能变名） | `blkid` 查询 |
| 挂载点 | 必须是已存在的目录，swap 写 `swap` | — |
| 文件系统 | 与格式化类型一致 | `xfs` / `ext4` / `swap` |
| 选项 | `defaults` 满足大多数场景 | 特殊需求：`noatime`、`ro`、`noauto` |
| dump | 1 = 允许 dump 备份 | 一般 0 |
| fsck 顺序 | 根分区必须为 1，其他从 2 起，0 = 不检查 | xfs 无需 fsck，可 0 |

```bash
# 写完 fstab 务必先验证再重启（语法错误会导致开机进紧急模式）
mount -a
df -h
```

> ⚠️ fstab 写错的后果是**系统无法开机**。养成习惯：改完立即 `mount -a` 验证；高危环境可加 `nofail` 选项避免外置盘缺失时阻塞启动。

---

## 🎯 三、根分区扩容

### 3.1 LVM 方式（推荐，在线无损）

思路：新增分区 → 做成 PV → 加入 VG → 扩展 LV → 刷新文件系统。

```bash
# 1. 确认当前状态（磁盘已从 20G 扩到 30G，分区未跟上）
df -TH && lsblk

# 2. fdisk 把剩余空间建成新分区 /dev/sda3（类型默认即可）
fdisk /dev/sda

# 3. 刷新分区表，创建 PV
partprobe /dev/sda
pvcreate /dev/sda3

# 4. 查看卷组并扩入（示例 VG 名为 centos）
vgdisplay                # 看 VG Name 和 Free PE
vgextend centos /dev/sda3

# 5. 把卷组全部空闲扩给根逻辑卷
lvextend -l +100%FREE /dev/centos/root

# 6. 刷新文件系统（按类型二选一）
xfs_growfs /                         # xfs：参数是挂载点
resize2fs /dev/centos/root           # ext4

# 7. 验证
df -TH
```

> 💡 **xfs_growfs 的参数是挂载点（如 `/`），不是设备名**；`resize2fs` 的参数才是设备。这是最容易混淆的两个命令。
>
> 💡 `pvdisplay` / `vgdisplay` / `lvdisplay` 三条命令无输出即说明未使用 LVM 管理。

### 3.2 非 LVM 方式（fdisk 删除重建，高危）

> ⚠️ **风险最高的一节，数据无价先备份快照！** 原理是"删除根分区记录 → 从同一**起始扇区**重建更大分区"，任何起始扇区偏差都会导致数据全毁。操作前务必记录 `fdisk -l` 中根分区的 **Start 扇区号**。

```bash
# 1. 虚机/云盘扩容到 30G 后确认 lsblk 已见新容量
lsblk && df -TH

# 2. fdisk /dev/sda：
#    p  记录根分区起始扇区
#    d  删除根分区（不落盘，此时数据还安全）
#    n  新建分区，起始扇区必须与记录值完全一致，结束默认最大
#    提示移除 xfs 签名时选 N（保留数据！）
#    w  保存

# 3. 刷新分区表
partprobe /dev/sda

# 4. 在线扩容文件系统
xfs_growfs /            # xfs
resize2fs /dev/sda3     # ext4
```

| 文件系统 | 在线扩容命令 | 参数对象 |
| :--- | :--- | :--- |
| xfs（CentOS 7 默认） | `xfs_growfs <挂载点>` | 挂载点 |
| ext2/3/4 | `resize2fs <设备>` | 设备名 |

---

## 🎯 四、parted 处理 2TB 以上大盘

MBR（fdisk）最大只支持 2TB 分区和 4 个主分区；超过 2TB 必须用 GPT + parted。

### 4.1 新盘建 GPT 分区

```bash
parted /dev/sdb
(parted) print                      # 查看
(parted) mklabel gpt                # 转换为 GPT（⚠️ 会清空分区表，仅用于新盘！）
(parted) mkpart primary 0% 100%     # 单分区占满
# 或对半分两个：
(parted) mkpart primary 0% 50%
(parted) mkpart primary 51% 100%
(parted) quit
mkfs.xfs /dev/sdb1
```

### 4.2 已有 GPT 分区的扩容

> ⚠️ **数据无价，先备份！** 原笔记用 `rm 1` 删除分区再 `mkpart` 重建，本质与 3.2 节相同——**新分区起始位置必须与原分区完全一致**，否则文件系统元数据错位、数据全毁。更安全的做法是用 `resizepart` 就地调整，不删除分区：

```bash
parted /dev/sdb
(parted) print
(parted) resizepart 1 100%    # 就地把 1 号分区扩到盘尾（起始不动）
(parted) quit
partprobe /dev/sdb

# 在线扩容文件系统（xfs 参数是挂载点！）
xfs_growfs /data              # ✅ 正确
```

> ⚠️ 笔记原文 `xfs_growfs /dev/sdb1` 用了设备名，虽然部分版本能"碰巧"工作，但标准用法是传**挂载点**；传设备名在挂载点不同的场景下会扩错目标。另外原注释"新盘格式化 mkfs.xfs /dev/sdb1"放在扩容流程里容易误执行——新盘才需要格式化，**扩容绝对不能 mkfs**，否则数据清零。

---

## 🎯 五、热扫描：不重启识别新盘/扩容盘

云主机/虚机挂新盘或扩容后系统未识别时，无需重启：

```bash
# 1. 扫描所有 SCSI host，识别新挂的盘
for host in $(ls /sys/class/scsi_host/); do
    echo "- - -" > /sys/class/scsi_host/${host}/scan
done

# 2. 已有盘扩容后容量未更新，单独重扫该盘（sdb 为例）
echo 1 > /sys/block/sdb/device/rescan

# 3. 验证
lsblk
ls -l /dev/disk/by-id/
```

| 方式 | 命令 | 适用 |
| :--- | :--- | :--- |
| 全总线扫描 | `echo "- - -" > /sys/class/scsi_host/hostN/scan` | 新插入的盘 |
| 单盘重扫 | `echo 1 > /sys/block/<盘>/device/rescan` | 已有盘在线扩容 |
| 多路径环境 | `multipath -ll` | 确认路径与容量 |

> 💡 virtio/云盘通常挂载即识别，此技巧主要针对 SCSI/SAS 直通、iSCSI 等场景。若仍不识别再考虑重启。

---

## 🎯 六、swap 新增与调整

内存不足又不想动分区时，用 **swap 文件**最简单（推荐）；专用 swap 分区适合装机规划期。

### 6.1 方法一：swap 文件（推荐）

```bash
# 1. 创建 2G swap 文件
dd if=/dev/zero of=/swapfile bs=1M count=2048

# 2. 权限收紧（先于 mkswap，避免短暂窗口可读）
chmod 600 /swapfile

# 3. 格式化为 swap
mkswap /swapfile

# 4. 启用
swapon /swapfile
free -h

# 5. 开机自动启用
echo '/swapfile swap swap defaults 0 0' >> /etc/fstab
mount -a    # 验证 fstab 无误
```

> ⚠️ 笔记原文把 `chmod 600` 放在 `mkswap` **之后**，存在权限窗口，已调整顺序。xfs/ext4 上都推荐用 `dd` 而非 `fallocate`（部分文件系统上 fallocate 生成的文件 mkswap 会报警告）。

### 6.2 方法二：专用 swap 分区

```bash
swapoff -a                     # 停用现有 swap（谨慎，内存紧张时先评估）
fdisk /dev/sdb                 # n 新建分区 → t 改类型为 82 (Linux swap) → w
mkswap /dev/sdb2
swapon /dev/sdb2
echo '/dev/sdb2 swap swap defaults 0 0' >> /etc/fstab
```

```bash
# 验证与调整优先级
swapon --show
sysctl vm.swappiness=10        # 值越低越倾向用物理内存，数据库机建议 1~10
```

---

## 🎯 七、XFS 文件系统修复

CentOS 7+ 默认文件系统为 XFS：单文件上限 500TB、分区上限 1024TB，远超 ext4（16TB）。工具包为 `xfsprogs`（`yum install -y xfsprogs`）。

### 7.1 修复流程（从安全到激进）

> ⚠️ **数据无价，先备份！** 修复前若还能挂载，先 `xfsdump` 或直接拷贝关键数据。修复必须先 **umount**。

```bash
# 0. 卸载（修根分区则需进救援模式）
umount /data

# 1. 只读检查，列出将执行的修复动作（不改任何数据）
xfs_repair -n /dev/vdb1

# 2. 正式修复
xfs_repair /dev/vdb1

# 3. 修复后尝试挂载验证
mount /dev/vdb1 /data
```

典型修复输出：`Phase 1 - find and verify superblock ... Phase 7 - verify and correct link counts ... done`。

### 7.2 最后手段：清空日志

```bash
# ⚠️ ⚠️ 极端手段：清空日志会导致未落盘数据丢失，仅在常规修复失败后使用
xfs_repair -L /dev/vdb1
xfs_repair /dev/vdb1
```

> ⚠️ 笔记原文引用的 `xfs_check` 命令在新版 xfsprogs 中**已废弃移除**，统一用 `xfs_repair -n` 做只读检查。`-L` 清空日志意味着丢数据，生产环境是"宁可恢复备份也不要轻易 -L"。

### 7.3 修复前的元数据备份

```bash
# 导出元数据快照（只含元数据，体积小），修复失败可回溯
xfs_metadump /dev/vdb1 /root/vdb1.meta
```

### 7.4 xfs 备份与恢复：xfsdump / xfsrestore

```bash
# 备份（交互输入 session label 和 media label）
xfsdump -f /root/data.xfsdump /data

# 查看备份记录
xfsdump -I

# 恢复
xfsrestore -f /root/data.xfsdump /data
```

| 工具 | 作用 |
| :--- | :--- |
| `xfs_repair -n` | 只读检查（替代废弃的 xfs_check） |
| `xfs_repair` | 常规修复 |
| `xfs_repair -L` | 清日志强修（丢数据，最后手段） |
| `xfs_metadump` | 元数据快照，修复前留底 |
| `xfsdump` / `xfsrestore` | 文件级备份与恢复，仅支持 xfs |

> 💡 生产最佳实践：**系统盘与数据盘分离**——系统盘坏了直接重装，数据盘坏了走修复/备份恢复，互不牵连。

---

## 🎯 八、内存文件系统：tmpfs 与 ramfs

| 特性 | tmpfs | ramfs |
| :--- | :--- | :--- |
| 后端 | 虚拟内存（物理内存 + swap） | 纯物理内存（page cache） |
| 大小上限 | 严格受限，超限写入失败 | **上限可被突破，能吃光全部内存** |
| swap | 数据可换出到 swap | 不使用 swap |
| 默认大小 | 物理内存的一半 | 不固定 |
| 典型用途 | `/tmp`、临时缓存、压测 | initramfs、内核内部机制 |

```bash
# tmpfs：挂载 1G 内存盘（实际占用随数据量增长）
mkdir /tmp/memory
mount -t tmpfs -o size=1024M tmpfs /tmp/memory
df -h /tmp/memory

# 开机自动挂载
echo 'tmpfs /tmp/tbls tmpfs size=2g 0 0' >> /etc/fstab

# ramfs：⚠️ 写入超过物理内存的文件会瞬间卡死系统，慎用于实验
mount -t ramfs ramfs /mnt/ram
df -ah | grep ram    # ramfs 需 -a 才能看到
```

> ⚠️ ramfs 没有硬性大小限制，`dd` 一个比内存大的文件会直接耗尽内存导致系统卡死，**生产环境不要用 ramfs 存业务数据**，需要内存盘一律用 tmpfs。

### initramfs 一分钟理解

initramfs 就是基于 ramfs 的**临时根文件系统**，解决"挂载真正根文件系统需要驱动，而驱动又在根文件系统上"的鸡生蛋问题：

1. bootloader 将内核与 initramfs 载入内存；
2. 内核挂载 rootfs（本质是 ramfs），解压 initramfs 到其中；
3. 运行 initramfs 中的 init：探测硬件、加载磁盘/RAID/网络等驱动，挂载真正的根文件系统（`root=` 指定的设备）；
4. 切换根、释放 initramfs 占用的内存。

```bash
lsinitrd                                                  # 查看 initramfs 内容
/usr/lib/dracut/skipcpio /boot/initramfs-*.img | zcat | cpio -ivd   # 解压
dracut -f                                                 # 修改内核/驱动后重建
```

> 💡 排查"开机找不到根盘 / 卡在 dracut shell"时，`lsinitrd` 检查是否缺存储驱动、`dracut -f` 重建是最常用组合。

---

## 🎯 九、动态库与头文件路径排查

编译报 `xxx library ... not found` 时，按下面两套机制排查。

### 9.1 动态链接库（运行期）

```bash
# ldconfig 扫描 /lib、/usr/lib 及 /etc/ld.so.conf 引用的目录，生成缓存 /etc/ld.so.cache
echo "/usr/local/libmaxminddb/lib" > /etc/ld.so.conf.d/local.conf
ldconfig                        # 重扫并更新缓存
ldconfig -p | grep maxminddb    # 验证已入缓存
```

```bash
# 临时方案：环境变量指定库路径（优先级高于 ld.so.cache）
export LD_LIBRARY_PATH=/usr/local/libmaxminddb/lib:$LD_LIBRARY_PATH
```

### 9.2 头文件（编译期）

| 引用写法 | 搜索顺序 |
| :--- | :--- |
| `#include "headfile.h"` | 当前目录 → `-I` 指定目录 → `CPLUS_INCLUDE_PATH`（C 为 `C_INCLUDE_PATH`）→ gcc 内定目录 |
| `#include <headfile.h>` | `-I` 指定目录 → 环境变量 → gcc 内定目录 |

gcc 内定目录：`/usr/include`、`/usr/local/include` 及 gcc 版本目录（`/usr/lib/gcc/x86_64-redhat-linux/<ver>/include`）。同名头文件先找到的生效，`./configure` 报缺库时优先检查 `-I`/`--with-xxx` 路径与 `LD_LIBRARY_PATH`。

> ⚠️ 注意区分：编译期缺的是**头文件**（devel 包，如 `libmaxminddb-devel`），运行期缺的是**动态库**（`libmaxminddb`）。装了库仍编译失败，九成是没装对应 devel 包。

---

## 📝 整理说明

整理自 `Linux - 硬盘扩容`、`Linux - parted 扩容2T盘`、`Linux - xfs文件修复`、`Linux - fstab 详解`、`initramfs详解` 等十余篇笔记，修正的关键问题：

1. **parted 扩容流程高危补强**：原笔记 `rm 1` 删分区后重建，未强调"起始扇区必须一致"且把 `mkfs.xfs` 注释混在扩容流程中——扩容误执行 mkfs 会清空全部数据；已改为更安全的 `resizepart` 方案并全程标注 ⚠️ 备份。
2. **`xfs_growfs` 参数错误**：原笔记对 `/dev/sdb1`、`/dev/centos/root` 等设备名调用 `xfs_growfs`，标准用法应传**挂载点**（`resize2fs` 才传设备），已逐处修正并加对照表。
3. **`xfs_check` 已废弃**：新版 xfsprogs 已移除该命令，统一改用 `xfs_repair -n` 只读检查；并对 `xfs_repair -L` 清日志丢数据补加强警告。
4. **非 LVM 根分区扩容缺关键步骤**：原笔记"删除根分区切记不要保存"表述混乱，且未提示记录起始扇区、未提示 fdisk 询问移除 xfs 签名时应选 N；已重写为完整步骤。
5. **swap 文件权限顺序错误**：原笔记 `chmod 600` 放在 `mkswap` 之后存在权限窗口；已调整顺序，并补充生产建议 `dd` 替代 `fallocate`、`swappiness` 调优。
6. **`kill -9` 处理 deleted 句柄不可取**：原笔记对 lsof 结果直接 kill -9 任意进程，已改为"确认进程 → systemctl 优雅重启"，并补充 `truncate` 在线清空日志的预防方案。
7. **chattr +i 锁 resolv.conf 的连带风险**：与第 ③ 篇同理，锁定 DNS 文件会阻断自动更新，已提示谨慎使用。
8. **笔误修正**：`dh -TH` → `df -TH`；ramfs 一节补充"写入超内存文件会卡死系统"的风险提示；initramfs 长文压缩为一分钟原理 + 实用命令（`lsinitrd` / `dracut -f`）。

隐私处理：主机名（xs-zhyl-*、blog 等）、真实 IP 与 UUID 均已替换为占位示例；外链图片与失效引用已移除。
