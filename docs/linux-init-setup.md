# ③ 系统初始化与基础配置

> **新机器交付后的第一件事，就是把"裸系统"变成"能安全使用的系统"。** 本文整理自日常 CentOS 运维笔记，覆盖用户权限、SSH 加固、时钟同步、开发环境与桌面美化等基础配置，每一节都附可直接落地的命令。🔧
>
> 本文是 Linux 运维实战系列的第 ③ 篇，整理自日常工作笔记，已用专业知识审视并修正错误。配套阅读：[④ 磁盘管理与文件系统修复](/linux-storage-fs)、[恢复误删除的 /usr 目录](/linux-recovery)

---

## 🎯 一、账号与权限：sudo / su 免密

### 1.1 sudo 免密（推荐方式）

用 `visudo` 编辑（自带语法检查，直接 `vi /etc/sudoers` 改错会导致 sudo 全面失效）：

```bash
visudo
```

```text
## Allow root to run any commands anywhere
root    ALL=(ALL)       ALL
ops     ALL=(ALL)       NOPASSWD: ALL
```

| 写法 | 效果 |
| :--- | :--- |
| `ops ALL=(ALL) ALL` | 每次 sudo 需要输入自己的密码 |
| `ops ALL=(ALL) NOPASSWD: ALL` | sudo 免密 |
| `%admin ALL=(ALL) NOPASSWD: ALL` | 按**用户组**授权（前面加 `%`） |

> ⚠️ **免密不生效的常见原因**：sudoers 是**从上到下、后匹配覆盖先匹配**。如果用户同时命中了后面组（group）的普通规则，NOPASSWD 会被覆盖，需要把组规则也改成 `NOPASSWD: ALL`。

### 1.2 su 免密切换（PAM 方式）

需求：`user1` 免密执行 `su - user2`。编辑 `/etc/pam.d/su`，在 `pam_rootok.so` 之后添加两行：

```text
auth [success=ignore default=1] pam_succeed_if.so user = user2
auth sufficient pam_succeed_if.so use_uid user = user1
```

含义：目标账号为 `user2` 时，如果发起 su 的用户是 `user1`，直接放行；同理把 `user = user2` 换成 `uid >= 1005` 即可按 UID 范围放行。

> 💡 `use_uid` 表示用**发起 su 的那个用户的身份**做条件判断，而不是被切换的目标用户。反过来"多个账号免密切到同一个账号"也可以用同样的思路配置。

---

## 🎯 二、SSH 服务加固与客户端配置

### 2.1 修改端口 + 禁止 root 直登

改端口（示例改为 50788）前，**必须先确认三件事**，否则改完直接把自己锁在门外：

| 步骤 | 命令 | 说明 |
| :--- | :--- | :--- |
| ① 防火墙放行 | `firewall-cmd --permanent --add-port=50788/tcp && firewall-cmd --reload` | 先放行再改端口 |
| ② SELinux | `semanage port -a -t ssh_port_t -p tcp 50788` | 需 `policycoreutils-python` 包，不改这步 sshd 会起不来 |
| ③ 云安全组 | 控制台放行 50788/TCP | 云主机别忘了这一层 |

```bash
# 1. 防火墙放行新端口
firewall-cmd --permanent --zone=public --add-port=50788/tcp
firewall-cmd --reload

# 2. SELinux 允许 sshd 监听新端口
yum install -y policycoreutils-python
semanage port -a -t ssh_port_t -p tcp 50788

# 3. 修改 sshd_config（保留 Port 22，新增一行，验证通过后再删掉 22）
echo "Port 50788" >> /etc/ssh/sshd_config
systemctl restart sshd

# 4. 新开一个终端用新端口测试成功后，再关闭 22 端口
```

> ⚠️ **务必保留双端口验证**：先同时监听 22 和 50788，用新端口登录成功后再移除 22，避免改错无法回连。另外生产环境建议先保留 `PermitRootLogin no` 之前能用的跳板路径。

服务端常用加固项（`/etc/ssh/sshd_config`）：

```text
Port 50788
PermitRootLogin no
AllowUsers deploy@192.168.1.* deploy@10.0.0.5
PasswordAuthentication no
```

> 💡 `AllowUsers user1@*` 表示允许该用户从任意地址登录，`user2@192.168.1.1` 则限定来源 IP；可写多行、每行多个条目，是**并集**关系。另有黑名单 `DenyUsers testuser`。

### 2.2 客户端 ~/.ssh/config（多主机免配置登录）

```text
# 单台主机
Host 192.0.2.20
  HostName 192.0.2.20
  User root
  ForwardAgent yes
  PreferredAuthentications publickey
  IdentityFile ~/.ssh/id_ed25519

# 一段配置匹配多台主机（配置叠加，从上往下匹配）
Host 192.168.1.11 192.168.1.12 192.168.1.13
  User root
  ForwardAgent yes
  PreferredAuthentications publickey
  IdentityFile ~/.ssh/id_ed25519
```

### 2.3 免密登录三步走

```bash
# 1. 生成密钥对（推荐 ed25519，兼容场景可用 rsa）
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N ""

# 2. 把公钥推送到目标机（-p 指定对方 ssh 端口）
ssh-copy-id -i ~/.ssh/id_ed25519.pub -p 50788 deploy@192.168.1.20

# 3. 手工方式等价操作（无 ssh-copy-id 时）
cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys
chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys
```
---

## 🎯 三、SSH 端口转发：让私网机器被公网访问

经典场景：B 是内网机器（无公网 IP），A 有公网 IP。让 A 通过本地端口访问 B 的 SSH。

```bash
# 在 B 上执行（输入 A 的密码），把 B 的 22 端口"反向映射"到 A 的 6121 端口
ssh -R 6121:127.0.0.1:22 <A的公网IP> -Nf

# 在 A 上验证，连本地 6121 即等于连 B 的 22
ssh localhost -p 6121
```

| 参数 | 含义 | 参数 | 含义 |
| :--- | :--- | :--- | :--- |
| `-R 6121:127.0.0.1:22` | 在远端（A）监听 6121，转发到 B 本机的 22 | `-N` | 不执行远程命令，只做转发 |
| `-L lp:r:rp` | 正向转发：本地端口 lp → 经 sshserver 访问 r:rp | `-f` | 后台运行 |

跳板机场景（客户端 `~/.ssh/config` 一行搞定）：

```text
Host mysftpserver
        HostName sftpserver.example.com
        HostKeyAlias sftpserver.example.com
        ProxyCommand ssh jumphost.example.com -W %h:%p
```

服务端需要允许转发（`/etc/ssh/sshd_config`）：`AllowAgentForwarding yes`、`AllowTcpForwarding yes`。

> 💡 若连接时报 `Permission denied (publickey,...)`，检查服务端是否允许密码登录：`PasswordAuthentication yes`。生产环境建议改用密钥而非放开密码。

---

## 🎯 四、时钟同步：chrony

时钟不同步会导致证书校验失败、日志时间错乱、分布式集群脑裂等问题。CentOS 7 起默认推荐 chrony。

### 4.1 公网 NTP（标准配置）

```bash
timedatectl set-timezone Asia/Shanghai
yum install -y chrony

# 配置内网/公网 NTP 服务器
cat > /etc/chrony.conf <<EOF
driftfile /var/lib/chrony/drift
makestep 1.0 3
rtcsync
logdir /var/log/chrony
server ntp.aliyun.com iburst
server ntp1.aliyun.com iburst
EOF

systemctl enable --now chronyd
```

### 4.2 内网 NTP（无外网环境）

```bash
# 删除默认 server，追加内网时钟源
sed -i '/^server/d' /etc/chrony.conf
echo "server 192.0.2.10 iburst" >> /etc/chrony.conf
echo "server 192.0.2.11 iburst" >> /etc/chrony.conf
systemctl restart chronyd && systemctl enable chronyd
```

### 4.3 作为内网时钟服务端

```text
# /etc/chrony.conf
local stratum 10                 # 上游全部失联时，自己作为兜底时钟源
allow 192.168.0.0/16             # 允许本网段客户端同步
```

### 4.4 常用验证命令

```bash
timedatectl status        # 查看时区与 NTP 同步状态
timedatectl set-ntp true  # 开启网络时间同步
chronyc sources -v        # 查看同步源及状态（^* 表示当前选中的源）
chronyc sourcestats -v    # 查看各源的稳定性统计
chronyc -a makestep       # 手工立即同步（大偏差时步进校准）
```

> ⚠️ 原笔记中 `minpoll 0 maxpoll 0` 的写法过于激进（0 表示 1 秒轮询一次，对上游压力大且无必要），保持默认（minpoll 6 / maxpoll 10）或用 `iburst` 即可。
>
> ⚠️ 笔记里"同步时钟前先 `systemctl disable NetworkManager`"是当年特定环境的 workaround，**并非必需**，桌面/网络管理依赖 NM 的机器不要照做。

---

## 🎯 五、DNS 与 YUM 源初始化

```bash
# 配置内部 DNS（示例内网 DNS）
echo "nameserver 192.0.2.10" > /etc/resolv.conf

# 备份官方源，替换为内网源
mkdir /etc/yum.repos.d/bak
mv /etc/yum.repos.d/*.repo /etc/yum.repos.d/bak/
curl -ko /etc/yum.repos.d/CentOS7-Base.repo http://mirrors.example.com/.help/CentOS7-Base.repo
yum clean all && yum makecache
```

> ⚠️ **`chattr +i /etc/resolv.conf` 要谨慎**：原笔记在写入 DNS 后加了 `chattr +i` 锁死文件，防止被改写。副作用是 DNS/NetworkManager/cloud-init 等一切自动更新 DNS 的机制全部失效——换网段、换 VPC 后解析异常且很难排查。确要锁定时，解锁命令为 `chattr -i /etc/resolv.conf`；更好的做法是用 NetworkManager 的 `dns=none` 或 DHCP 固定 DNS。

> 💡 关闭 IPv6（确有需要时）：`cat >> /etc/sysctl.conf` 追加 `net.ipv6.conf.all.disable_ipv6 = 1` 与 `net.ipv6.conf.default.disable_ipv6 = 1` 两行，再 `sysctl -p` 生效。

---

## 🎯 六、密码生成与 root 密码初始化

### 6.1 pwgen：批量生成合规密码

```bash
yum install -y pwgen
pwgen -N1 -cny -s 12    # 生成 1 个 12 位强密码
```

| 参数 | 含义 |
| :--- | :--- |
| `-N <n>` | 生成 n 个密码 |
| `-c` | 至少包含一个大写字母 |
| `-n` | 至少包含一个数字 |
| `-y` | 至少包含一个特殊字符 |
| `-s` | 完全随机模式（安全模式） |
| `-B` | 排除易混淆字符（`0O1lI` 等，适合人工抄录场景） |

> 💡 `pwgen -N1 -cny -s 8` 中最后的 `8` 是**密码长度**位置参数（笔记原文默认长度偏短，生产建议 ≥ 12 位）。

### 6.2 root 密码脚本（修正版）

原笔记的脚本用了**中文引号“”**包裹 `echo -e` 的参数，导致 `\033` 不被展开、颜色码原样输出，还把 `read` 读入的密码立刻覆盖成了随机值。修正如下：

```bash
#!/bin/bash
conf_root_password() {
    echo -e "\033[32m 配置root密码 \033[0m"
    # openssl 生成随机密码（也可换 pwgen）
    password=$(openssl rand -base64 12)
    echo "$password" | passwd --stdin root
    echo -e "\033[31m 新的root密码：$password \033[0m"
}
```

> ⚠️ `passwd --stdin` 是 CentOS/RHEL 特有选项，Debian/Ubuntu 需改用 `chpasswd`：
> `echo "root:${password}" | chpasswd`

---

## 🎯 七、开发环境：JDK / Maven / GCC

### 7.1 JDK 8 安装与环境变量

```bash
mkdir -p /usr/local/jdk/
tar -zxvf jdk-8u331-linux-x64.tar.gz -C /usr/local/jdk/
cat >> /etc/profile <<'EOF'    # 系统级写 /etc/profile，用户级写 ~/.bashrc
export JAVA_HOME=/usr/local/jdk/jdk1.8.0_331
export JRE_HOME=${JAVA_HOME}/jre
export CLASSPATH=.:${JAVA_HOME}/lib:${JRE_HOME}/lib
export PATH=${JAVA_HOME}/bin:$PATH
EOF
source /etc/profile && java -version
```

### 7.2 Maven 安装与阿里云镜像

```bash
wget https://dlcdn.apache.org/maven/maven-3/3.8.8/binaries/apache-maven-3.8.8-bin.tar.gz
tar -zxvf apache-maven-3.8.8-bin.tar.gz -C /usr/local
cat >> /etc/profile <<'EOF'
export MAVEN_HOME=/usr/local/apache-maven-3.8.8
export PATH=${PATH}:${MAVEN_HOME}/bin
EOF
source /etc/profile && mvn -v
```

`~/.m2/settings.xml` 配置阿里云镜像加速：

```xml
<mirror>
    <id>aliyunmaven</id>
    <mirrorOf>*</mirrorOf>
    <name>阿里云公共仓库</name>
    <url>https://maven.aliyun.com/repository/public</url>
</mirror>
```

### 7.3 多版本 JDK 管理：update-alternatives

```bash
# 注册候选（数字越大优先级越高）；javaws 等其他命令同理
update-alternatives --install "/usr/bin/java"  "java"  "/usr/local/jdk/jdk1.8.0_331/bin/java"  300
update-alternatives --install "/usr/bin/javac" "javac" "/usr/local/jdk/jdk1.8.0_331/bin/javac" 300

update-alternatives --display java   # 查看已注册候选
update-alternatives --config java    # 交互式选择数字切换版本
update-alternatives --list           # 列出所有管理的命令组
```

### 7.4 CentOS 7 升级 GCC（devtoolset）

```bash
yum install -y centos-release-scl
yum install -y devtoolset-7-gcc*

scl enable devtoolset-7 bash   # 当前 shell 生效
gcc --version

# 长期生效
echo "source /opt/rh/devtoolset-7/enable" >> /etc/profile
```

> 💡 devtoolset 是多版本共存方案，不覆盖系统自带 gcc；需要更高版本可换 `devtoolset-9` / `devtoolset-11`（CentOS 7 的 SCL 源已 EOL，内网可自建镜像源）。

---

## 🎯 八、字体安装（含 WPS 缺字体场景）

```bash
# 1. 把字体文件复制到系统字体目录（注意 cp 的两个参数之间要有空格）
mkdir -p /usr/share/fonts/custom
cp your-fonts/*.ttf /usr/share/fonts/custom/

# 2. 生成字体索引信息
cd /usr/share/fonts/custom
mkfontscale
mkfontdir

# 3. 更新字体缓存
fc-cache -fv

# 4. 验证
fc-list | grep -i <字体名>
```

> ⚠️ 原笔记 `sudo cp */usr/share/fonts` 少了空格，会被当成一个叫 `*/usr/share/fonts` 的参数而报错——正确写法是 `cp <字体文件> /usr/share/fonts/`。安装后重启 WPS/办公软件，缺字体提示即消失。

---

## 🎯 九、GNOME 桌面：root 登录、语言与美化

### 9.1 GDM root 自动登录

`/etc/gdm/custom.conf` 的 `[daemon]` 段写入 `AutomaticLoginEnable=True` 与 `AutomaticLogin=root` 即可实现。

> ⚠️ root 图形界面自动登录**仅限实验室/测试机**，生产环境严禁：任何人重启即可直接获得 root 桌面会话。

### 9.2 系统语言切换

```bash
locale -a                               # 查看已安装语言包
localectl set-locale LANG=zh_CN.UTF-8   # 设置中文（重新登录生效）
```

> ⚠️ 原笔记的 `locale set-locale LANG=zh_CN.utf8` 是错误命令，CentOS 7 的正确工具是 **`localectl`**。

### 9.3 桌面主题美化流程

```bash
yum install -y epel-release liberation-mono-fonts gnome-menus gnome-tweak-tool gnome-shell wget
tar -Jxf theme-name.tar.xz && cp -r theme-name /usr/share/themes/

# dash-to-dock 插件：版本必须与 gnome-shell --version 对应，解压到用户扩展目录
unzip dash-to-dock@micxgx.gmail.com.zip \
  -d ~/.local/share/gnome-shell/extensions/dash-to-dock@micxgx.gmail.com/
```

| 主题类型 | 安装目录 | 说明 |
| :--- | :--- | :--- |
| GTK / Application Themes | `/usr/share/themes/` | 窗口、按钮、控件样式（如 Mac 风格） |
| Icons / Cursor Themes | `/usr/share/icons/` | 图标与光标 |
| Shell Themes | 随 GTK 主题提供 | 需在 Tweaks 的 Extensions 中开启 UserThemes |

按 `Alt+F2` 输入 `r` 回车重启 GNOME Shell（仅 X11 会话有效），再在 Tweaks 中启用主题与插件；主题资源站：[gnome-look.org](https://www.gnome-look.org/)。

### 9.4 应用菜单定制（.desktop 文件）

系统应用菜单项由 `/usr/share/applications/*.desktop` 提供，仿写一份（参考 VS Code 模板，含 `[Desktop Entry]` 的 Name/Exec/Icon/Categories 与 `[Desktop Action xxx]`）放入该目录即可。隐藏底部任务栏可将 `window-list@gnome-shell-extensions.gcampax.github.com` 扩展目录改名备份，需要时再改回。

---

## 🎯 十、终端友好提示符（PS1）

```bash
# 提示符中展示 用户@主机 + IP + 当前路径（多机运维防呆利器），写入 /etc/profile.d/ps1.sh 可全局生效
# awk 直接过滤 inet 并用 sed 去掉 CIDR 掩码，比原笔记的 grep + awk + gensub 组合更简洁
host_ip=$(ip addr show ens192 | awk '/inet /{print $2}' | sed 's|/.*$//')
export PS1='\e[1;37m[\e[m\e[1;32m\u\e[m@\e[1;35m\H\e[m \e[1;36m${host_ip}\e[m \e[4m`pwd`\e[m\e[1;37m]\e[m\n\$ '
```

---

## 🎯 十一、Web 管理工具：Cockpit

Cockpit 是红帽出品的轻量 Web 管理面板（系统资源、存储、网络、容器、日志），比宝塔更适合运维视角。

```bash
yum install -y cockpit cockpit-machines cockpit-storaged cockpit-packagekit
systemctl enable --now cockpit.socket

# 防火墙放行（个人环境可选）
firewall-cmd --permanent --zone=public --add-service=cockpit
firewall-cmd --reload
```

访问 `https://<主机IP>:9090`，用系统账号登录即可。

> ⚠️ 面板类工具**不要暴露公网**：9090 端口仅在内网/VPN 可达，或用 Nginx 加认证反代。

---

## 📝 整理说明

整理自 `CentOS - 系统初始化`、`Linux - ssh 配置`、`Linux - sudo su 免密`、`chrony - 时钟同步` 等十余篇笔记，修正的关键问题：

1. **`chattr +i /etc/resolv.conf` 高风险**：会永久锁死 DNS 配置文件，导致 NetworkManager/DHCP 无法更新解析，换网段后故障难排查。已加 ⚠️ 提示并给出解锁命令 `chattr -i`。
2. **中文引号导致转义失败**：原"修改 root 密码"脚本中 `echo -e “\033[32m...”` 使用了中文引号“”，`\033` 颜色码与变量不会被展开；已改回英文引号。
3. **read 后密码被覆盖的逻辑 bug**：原脚本先 `read -p` 读密码，下一行又无条件用 `openssl rand` 覆盖，`read` 完全无效；已改为纯随机生成方案。
4. **SSH 改端口缺 SELinux 步骤**：原笔记只改 `sshd_config` 端口并放行 firewalld，未执行 `semanage port -a -t ssh_port_t`，SELinux 开启时 sshd 会启动失败；且原文 `sed -i 's/Port 22/&\nPort 50788/'` 在默认配置（Port 22 被注释）时根本匹配不到。已改为双端口灰度切换流程。
5. **chrony 轮询间隔不合理**：原配置 `minpoll 0 maxpoll 0` 表示每秒轮询一次上游，压力大且无必要；已改为 `iburst` 默认间隔，并删除非必需的 `NetworkManager` 停用步骤。
6. **语言切换命令错误**：`locale set-locale` 不存在，正确命令是 `localectl set-locale LANG=zh_CN.UTF-8`。
7. **字体复制命令错误**：`sudo cp */usr/share/fonts` 缺空格会报错，已补全为正确用法并规范 `mkfontscale/mkfontdir/fc-cache` 步骤。
8. **美化流程修正**：原文 `yum -y gnome-shell` 缺 `install` 子命令；补齐软件包、修正主题安装目录表格，并标注 GNOME Shell 重启快捷键仅对 X11 会话有效。

隐私处理：内网 IP（10.x/172.16.x）、SSH 公钥、真实用户名与主机名均已替换为占位示例。
