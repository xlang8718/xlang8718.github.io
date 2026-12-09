# ⑩ openEuler 与硬件管理

> **国产化环境两件套：桌面与远程访问、服务器带外管理。** 本文是 Linux 运维实战系列的第 ⑩ 篇，整理自日常工作笔记，已用专业知识审视并修正错误，涵盖 openEuler 安装 DDE 桌面、xrdp / VNC 远程桌面、网络配置，以及 ipmitool 带外管理的全套常用命令。🖥️
>
> 配套阅读：[性能调优、压测与巡检](/linux-tuning-monitor)、[Linux 系统恢复](/linux-recovery)

---

## 🖥️ 一、openEuler 安装 DDE 桌面

DDE（Deepin Desktop Environment）是 openEuler 官方软件源中提供的桌面环境，安装后即可用图形界面管理服务器。

```bash
# 更新软件源
sudo dnf update

# 安装 DDE 桌面（包较大，耐心等待）
sudo dnf install dde

# 设置默认启动目标为图形界面
sudo systemctl set-default graphical.target

# 重启生效
sudo reboot
```

| 常用 target | 说明 |
| :--- | :--- |
| `graphical.target` | 图形界面（等同旧版 runlevel 5） |
| `multi-user.target` | 多用户文本模式（runlevel 3），服务器推荐 |

> 💡 服务器平时建议保持 `multi-user.target`，需要临时进图形界面时用 `systemctl isolate graphical.target`，减少资源占用与攻击面。

---

## 🪟 二、xrdp 远程桌面（Windows mstsc 直连）

xrdp 让你直接用 Windows 自带的"远程桌面连接"（mstsc）登录 Linux 图形界面，无需额外装客户端。

```bash
# 1. 安装 EPEL 源获取 xrdp（openEuler 22.03 基于 EL8）
wget https://mirrors.aliyun.com/epel/epel-release-latest-8.noarch.rpm
rpm -ivh epel-release-latest-8.noarch.rpm --nodeps

# 2. 安装 xrdp
yum -y install xrdp

# 3. 限制颜色深度，提升兼容性（部分客户端 32bpp 会花屏）
sed -i 's/max_bpp=32/max_bpp=24/g' /etc/xrdp/xrdp.ini

# 4. 配置登录会话启动的桌面
echo "dde-session" > /root/.xsession    # DDE 环境；XFCE 环境写 xfce4-session
chmod +x /root/.xsession

# 5. 启动并设置开机自启
systemctl restart xrdp && systemctl enable xrdp

# 6. （可选）清理 EPEL 源，避免与官方源冲突
rm -rf /etc/yum.repos.d/epel*
```

连接方式：mstsc 输入 `192.0.2.10:3389`（服务器 IP + xrdp 端口）。

| 端口 | 用途 |
| :--- | :--- |
| 3389 | xrdp 默认端口 |
| 自定义（如 3390） | 多实例或安全考虑时改 `port=` 后重启 xrdp |

> ⚠️ root 直接登录远程桌面有安全风险，生产环境建议创建普通用户登录后 sudo 提权；同时在防火墙/安全组中仅对管理网段放行 3389。

---

## 📺 三、TigerVNC 远程桌面（备选方案）

VNC 与 xrdp 二选一即可；VNC 的优势是会话独立于登录过程，断开后可重连回原会话。

```bash
# 安装
sudo yum install -y "tigervnc-*"
```

创建 `~/.vnc/xstartup`（目录不存在则先创建）：

```bash
#!/bin/bash
unset SESSION_MANAGER
unset DBUS_SESSION_BUS_ADDRESS

# 输入法环境
export GTK_IM_MODULE="fcitx"
export QT_IM_MODULE="fcitx"
export XMODIFIERS="@im=fcitx"
fcitx-autostart &

# 启动桌面会话（UKUI 示例；DDE 环境可换 startdde）
lightdm &
ukui-session &
```

```bash
chmod +x ~/.vnc/xstartup

# 启动 :3 号桌面，分辨率 1280x720
vncserver -geometry 1280x720 -depth 32 :3

# 关闭 :3 号桌面
vncserver -kill :3

# 重置访问密码（首次启动会要求设置控制密码）
vncpasswd
```

客户端用 VNC Viewer 连接 `192.0.2.10:3`（即 5903 端口）。首次启动会要求设置完全控制密码和 View-Only 只读密码。

---

## 🌐 四、openEuler 网络配置

### 4.1 传统 network 方式（legacy）

```bash
# 安装传统网络管理脚本与 net-tools（ifconfig 等）
yum install -y network-scripts
yum install -y net-tools
```

安装后即可使用 `/etc/sysconfig/network-scripts/ifcfg-*` 配置文件 + `service network restart` 的传统方式管理网络。

### 4.2 推荐方式：NetworkManager（nmcli）

> ⚠️ `network-scripts` 在 RHEL 8 / openEuler 22.03 起已标记为**废弃（deprecated）**，新版本中将移除。新装机建议直接用 NetworkManager 的 `nmcli`，两者同时启用容易互相抢网卡导致网络异常。

```bash
nmcli device status                    # 查看网卡状态
nmcli connection show                  # 查看连接配置

# 配置静态 IP 示例
nmcli con mod eth0 ipv4.method manual \
  ipv4.addresses 192.0.2.10/24 \
  ipv4.gateway 192.0.2.254 \
  ipv4.dns "192.0.2.53"
nmcli con up eth0

# 验证（ifconfig 已被 ip 命令取代）
ip addr show
ip route show
```

| 方式 | 状态 | 适用场景 |
| :--- | :--- | :--- |
| network-scripts | 已废弃，仅维护 | 老脚本迁移、习惯 ifcfg 文件的存量环境 |
| NetworkManager (nmcli) | 官方推荐 | 新装机、日常运维 |
| ip 命令 | 运行时生效 | 临时调试（重启丢失，需配合持久化配置） |

---

## 🖧 五、ipmitool 带外管理

ipmitool 通过 BMC（基板管理控制器）实现**独立于操作系统**的服务器管理：系统宕机、甚至关机状态下仍能开关机、查传感器、看硬件日志，是运维排障的最后手段。

### 5.1 安装

```bash
# 多数发行版可直接用包管理器安装（优先推荐）
yum install -y ipmitool

# 加载 IPMI 内核驱动（带内管理必需）
modprobe ipmi_msghandler
modprobe ipmi_devintf
modprobe ipmi_si

# 验证：存在 ipmi0 设备即成功
ls /dev/ipmi0
ipmitool fru list
```

> 💡 源码编译方式：下载 ipmitool tarball 后 `./configure && make && make install`，同样需要加载上述三个驱动模块。ESXi 环境需先 `esxcli software acceptance set --level=CommunitySupported` 再 vib 安装，并建议建立软链接 `ln -s /opt/ipmitool/bin/ipmitool /bin/ipmitool`。

### 5.2 带外（远程）与带内（本地）命令格式

```bash
# 带外：通过 BMC 管理 IP 远程操作
ipmitool -H <BMC_IP> -I lanplus -U <BMC用户> -P <BMC密码> <子命令>

# 带内：登录到服务器本机直接执行（去掉 -H/-I/-U/-P 四个字段）
ipmitool <子命令>
```

以下示例均以带外格式展示，`<BMC_IP>`、`<BMC用户>`、`<BMC密码>` 请替换为实际值（本文以占位符示例）。

### 5.3 电源管理

```bash
ipmitool -H 192.0.2.100 -I lanplus -U admin -P ******** power status   # 查看开关机状态
ipmitool -H 192.0.2.100 -I lanplus -U admin -P ******** power on      # 开机
ipmitool -H 192.0.2.100 -I lanplus -U admin -P ******** power off     # 强制关机（相当于拔电）
ipmitool -H 192.0.2.100 -I lanplus -U admin -P ******** power reset   # 强制重启
ipmitool -H 192.0.2.100 -I lanplus -U admin -P ******** power soft    # 软关机（等同正常关机）
```

> ⚠️ `power off` / `power reset` 是硬切断，不通知操作系统，生产环境优先尝试 `power soft` 或系统内正常关机。

### 5.4 BMC 自身管理

```bash
# 重启 BMC（warm 热重启 / cold 冷重启；BMC 卡死、IPMI 无响应时使用）
ipmitool ... mc reset warm
ipmitool ... mc reset cold

# 查看 BMC 自身信息
ipmitool ... mc info
```

### 5.5 网络配置

| 命令 | 说明 |
| :--- | :--- |
| `lan print [ChannelNo]` | 查看网络信息 |
| `lan set <ChannelNo> ipsrc static` | 切换静态 IP（**必须先设静态再改其他参数**） |
| `lan set <ChannelNo> ipsrc dhcp` | 切换 DHCP |
| `lan set <ChannelNo> ipaddr 192.0.2.100` | 设置 IP 地址 |
| `lan set <ChannelNo> netmask 255.255.255.0` | 设置子网掩码 |
| `lan set <ChannelNo> defgw ipaddr 192.0.2.254` | 设置默认网关 |

通道号（ChannelNo）因机型而异，务必先 `lan print` 确认：

| 机型 | 通道 8 | 通道 1 |
| :--- | :--- | :--- |
| 双路 M3 等 | 专用管理口 | 复用管理口 |
| 双路 M4 / M5 等 | 复用管理口 | 专用管理口 |

### 5.6 硬件信息与日志

```bash
ipmitool ... fru list       # FRU：序列号、厂商、主板/电源等资产信息
ipmitool ... sdr            # SDR：传感器概览
ipmitool ... sensor list    # 全部传感器详情（温度/电压/风扇转速）
ipmitool ... sel list       # SEL 硬件事件日志（掉电、ECC、过温记录）
ipmitool ... sel clear      # 清空 SEL（排障收尾时使用，先导出留档！）
ipmitool ... sel elist      # 带时间戳的事件列表
```

> 💡 硬件"亚健康"排查路径：`sel list` 看历史事件 → `sensor list` 看当前读数 → 结合 OS 侧 `ras-mc-ctl --summary`（见[第 ⑨ 篇](/linux-tuning-monitor)）交叉验证内存 ECC 等问题。

### 5.7 BMC 用户管理

| 命令 | 说明 |
| :--- | :--- |
| `user list [ChannelNo]` | 查看用户列表 |
| `user set name <uid> <username>` | 创建用户（指定 uid 与名字） |
| `user set password <uid> <password>` | 设置密码 |
| `user priv <uid> <priv> [ChannelNo]` | 设置权限 |
| `user enable / disable <uid>` | 启用 / 禁用用户 |

权限级别：`2` = User、`3` = Operator、`4` = Administrator。

> ⚠️ BMC 默认通常只有匿名用户（uid 1）和 ADMIN 用户（uid 2），**交付后第一件事就是改默认密码**，并按最小权限原则为日常巡检创建 Operator 级账号。

---

## 📝 整理说明

本文整理自 openEuler 桌面/网络配置笔记与 ipmitool 使用笔记，审视过程中修正与补充的关键点：

1. **补全 xrdp 会话配置**：原笔记写死 `xfce4-session`，但本文主线装的是 DDE 桌面，两者不匹配；已改为与所装桌面一致，并保留 XFCE 写法供参考。
2. **EPEL 源卫生**：原笔记装完 xrdp 后直接删除 EPEL 源，整理时明确其目的是避免第三方源与官方源冲突，作为可选步骤保留。
3. **network-scripts 标注为废弃方案**：原笔记未提示，实际在 RHEL 8 / openEuler 22.03 起已 deprecated，补充了 nmcli 推荐用法，并提示两套网络管理并存会抢网卡。
4. **`ifconfig` 补充 `ip` 命令**：net-tools 属于遗留工具，新环境日常排查统一用 `ip addr` / `ip route`。
5. **ipmitool 安装路径修正**：优先推荐 `yum install ipmitool`，源码编译仅作为离线场景备选；补充了带内/带内两种命令格式的统一说明，去掉原文中全角"–"连字符（实际执行会导致命令报错，应为半角 `-`）。
6. **电源命令补充 `power soft`** 并加风险提示：`power off`/`reset` 是硬切断，生产环境应先尝试软关机。
7. **SEL 清理加"先导出留档"约束**：`sel clear` 不可逆，硬件故障追溯依赖事件日志。
8. **隐私脱敏**：笔记中的真实 IP 统一替换为文档示例地址（192.0.2.x），BMC 地址与账号密码均改为占位符。
