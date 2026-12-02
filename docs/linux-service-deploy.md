# ⑥ 服务部署与运维工具

> **自建服务的核心三件事：装得干净、备份可恢复、日志不爆盘。** 本文整理自日常工作笔记，涵盖 GitLab 安装与备份迁移、Samba 共享、rsync/rsync+inotify 备份同步、anylink VPN 部署、systemd 与 init.d 启动脚本、logrotate 日志轮转，已用专业知识审视并修正原文错误。🧰
>
> 配套阅读：[⑤ 网络管理与防火墙配置](/linux-network-firewall)、[恢复误删除的 /usr 目录指南](/linux-recovery)、[Docker 故障处理手册](/docker-troubleshooting)

---

## 🎯 一、GitLab 安装与端口配置

### 1.1 安装（CentOS 7）

```bash
# 添加清华镜像源
cat > /etc/yum.repos.d/gitlab-ce.repo <<'EOF'
[gitlab-ce]
name=gitlab-ce
baseurl=https://mirrors.tuna.tsinghua.edu.cn/gitlab-ce/yum/el7
gpgcheck=0
enabled=1
gpgkey=https://packages.gitlab.com/gpg.key
EOF

# 安装依赖
yum install -y curl policycoreutils-python openssh-server openssh-clients postfix
systemctl enable --now sshd postfix

# 安装最新版或指定版本（迁移恢复场景必须对准版本）
yum install -y gitlab-ce
# 或：curl -LJO <镜像地址>/gitlab-ce-<version>.el7.x86_64.rpm && rpm -i gitlab-ce-<version>.el7.x86_64.rpm

gitlab-ctl reconfigure && gitlab-ctl restart
```

> 💡 postfix 启不起来时可改 `/etc/postfix/main.cf`：`inet_protocols = ipv4`、`inet_interfaces = all`。

### 1.2 修改访问端口

```text
# /etc/gitlab/gitlab.rb
external_url 'http://gitlab.example.com:8091'
nginx['listen_port'] = 8091
nginx['listen_https'] = false
```

```bash
gitlab-ctl reconfigure && firewall-cmd --permanent --add-port=8091/tcp && firewall-cmd --reload
```

> ⚠️ 直接改 `/var/opt/gitlab/nginx/conf/gitlab-http.conf` 会被 reconfigure 覆盖，统一在 `gitlab.rb` 中配置。

---

## 🎯 二、GitLab 备份、恢复与迁移

### 2.1 备份

```bash
# 完整备份（含仓库、数据库、附件），在 GitLab 正常运行时执行
gitlab-rake gitlab:backup:create   # 输出至 /var/opt/gitlab/backups/<timestamp>_<date>_<version>_gitlab_backup.tar

# 自动备份：crontab -e，每天凌晨 2 点
0 2 * * * /opt/gitlab/bin/gitlab-rake gitlab:backup:create
```

备份路径与保留期（`/etc/gitlab/gitlab.rb`）：`gitlab_rails['backup_path']`、`gitlab_rails['backup_keep_time'] = 604800`（秒）。

> ⚠️ **备份 tar 包不含以下文件，需单独备份**：`/etc/gitlab/gitlab.rb`、**`/etc/gitlab/gitlab-secrets.json`**、自定义 nginx 配置。丢了 secrets，恢复后 CI 变量、双因素认证、令牌全部失效。

### 2.2 迁移与恢复

**前提**：新旧服务器 **GitLab 版本必须一致**（恢复脚本按版本校验），不一致需先按官方升级路径逐版本升上去。

```bash
# 1. 老服务器：传输备份与 /etc/gitlab 配置
scp /var/opt/gitlab/backups/*_gitlab_backup.tar root@<new-server>:/var/opt/gitlab/backups/
scp /etc/gitlab/gitlab-secrets.json root@<new-server>:/etc/gitlab/

# 2. 新服务器：修正备份属主（勿用 777）
chown git:git /var/opt/gitlab/backups/*_gitlab_backup.tar

# 3. 停止写入类服务并恢复（12.x+ 为 puma，旧版为 unicorn）
gitlab-ctl stop puma && gitlab-ctl stop sidekiq
gitlab-rake gitlab:backup:restore BACKUP=<timestamp>_<date>_<version>   # 按提示确认两次
gitlab-ctl reconfigure && gitlab-ctl restart   # 启动并检查
```


### 2.3 升级

```bash
gitlab-ctl stop && gitlab-rake gitlab:backup:create     # 升级前必备份
# 安装新版 rpm；报 repositories 目录权限错时：chmod 2770 /var/opt/gitlab/git-data/repositories
gitlab-ctl reconfigure && gitlab-ctl restart
```
> ⚠️ GitLab **不能跨大版本直升**，需按官方推荐路径逐级升级（如 12.0 → 12.10 → 13.0 …），否则数据库迁移会失败。域名迁移只需恢复后改 DNS 解析，仓库 remote 地址不变。

---

## 🎯 三、Git 使用：代理加速

GitHub 访问慢时可用加速镜像前缀克隆：`git clone https://<gh-proxy>/https://github.com/<user>/<repo>.git`（镜像站可能失效，需自行替换可用站点）。

---

## 🎯 四、Samba 文件共享

### 4.1 安装与初始化（CentOS）

```bash
yum -y install samba samba-common samba-client
# 防火墙放行（端口：TCP 445/139、UDP 137/138）
firewall-cmd --permanent --add-service=samba && firewall-cmd --reload

# 创建系统用户（不可登录）与 samba 用户
groupadd share && useradd -s /sbin/nologin -M -g share user01
pdbedit -a -u user01            # 设置 samba 密码（用户须先是系统用户）

# 共享目录（setgid 保证组内协作）
mkdir -p /home/share/public && chgrp share /home/share/public && chmod 2775 /home/share/public

systemctl enable --now smb nmb
testparm                        # 校验 smb.conf 语法
```

账号管理：`pdbedit -a -u user` / `smbpasswd -a user` 添加；`smbpasswd user` 改密码；`smbpasswd -d/-e user` 禁用/启用；`smbpasswd -x user` 删除；`pdbedit -L -v` 查看列表。

### 4.2 配置模板（/etc/samba/smb.conf）

```ini
[global]
    workgroup = WORKGROUP
    security = user
    passdb backend = tdbsam
    log file = /var/log/samba/log.%m
    max log size = 50

[DevGroup]
    comment = 开发组目录
    path = /home/share/dev
    browseable = yes
    writable = yes
    admin users = admin
    valid users = admin,@dev        # @dev 表示用户组，多组逗号分隔
    write list = admin,@dev
    public = no
    guest ok = no
    create mask = 2775
    directory mask = 2775
```

关键参数：`valid users` 控制可访问（用户/组），`write list` 控制可写，`admin users` 拥有完全控制权，`create mask`/`directory mask` 控制新建文件/目录权限；公共目录再加 `public = yes`、`guest ok = yes` 即可。

### 4.3 Windows 端常见问题

同一台 Windows 换账号连同一服务器会报"不允许一个用户使用一个以上用户名"，清掉旧连接即可：`net use * /del /y`。

---

## 🎯 五、rsync 备份服务器（rsyncd）

### 5.1 服务端配置

```bash
yum -y install rsync && useradd -s /sbin/nologin -M rsync    # 包名是 rsync，无 rsyncd 包
firewall-cmd --permanent --zone=public --add-port=873/tcp && firewall-cmd --reload

mkdir -p /data/backup/{erp,ftp} && chown -R rsync.rsync /data/backup/

# 服务端密码文件（格式 用户:密码，必须 600 权限）
echo "erp:<password>" > /etc/rsyncd.secrets && chmod 600 /etc/rsyncd.secrets
systemctl enable --now rsyncd
```

`/etc/rsyncd.conf` 模板：

```ini
# 全局参数
uid = rsync
gid = rsync
port = 873
address = 0.0.0.0
use chroot = no
fake super = yes            # 非 root 运行也能保留文件完整属性
max connections = 200
timeout = 900
read only = false
list = false
dont compress = *.gz *.tgz *.zip *.rpm *.deb *.bz2
secrets file = /etc/rsyncd.secrets
log file = /var/log/rsync.log

# 模块参数（每个模块对应一个客户端的备份区）
[erp]
    comment = erp backup
    path = /data/backup/erp
    hosts allow = 10.0.0.11 10.0.0.12
    auth users = erp
```

### 5.2 客户端推拉数据

```bash
# 免密：客户端密码文件只写密码本身
echo "<password>" > /etc/rsyncd.password && chmod 600 /etc/rsyncd.password
# 推送（::模块 写法走 873 守护进程）
rsync -avz /data/to_backup/ erp@<rsync-server>::erp --password-file=/etc/rsyncd.password
# 拉取
rsync -avz erp@<rsync-server>::erp/erp /tmp/ --password-file=/etc/rsyncd.password
# 或环境变量免密（注意会留在 shell 历史）：export RSYNC_PASSWORD=<password>
```

常用参数：`-a` 归档（保留权限/属主/时间戳），`-v` 详细，`-z` 压缩，`--delete` 删除目标端多余文件（⚠️ 危险，务必先 dry-run），`-P` 显示进度+断点续传。

**Windows 客户端（cwRsync）**：盘符用 `/cygdrive/<盘符>` 表示，如 `.\bin\rsync.exe -avzP --password-file=./pwd.txt /cygdrive/c/backup erp@<rsync-server>::erp`。

### 5.3 常见故障

| 现象 | 原因与处理 |
| :--- | :--- |
| `protocol version mismatch - is your shell clean` | 远端 `.bashrc` 里有 echo 输出污染了协议流，把输出移到 `.bash_profile` |
| 文件属主/组变成 rsync | 服务端没有对应用户，属主回退到运行用户；Windows 备份可用模块内 `incoming chmod` 固定权限 |
| `failed to create pid file ... File exists` | 残留 pid 文件，确认进程不在后删除再启动 |

---

## 🎯 六、rsync + inotify 实时同步

rsync 定时同步有延迟且全量扫描开销大；inotify（内核 ≥2.6.13）监听文件系统事件，一有变化立即触发 rsync，实现秒级同步。**架构**：源服务器部署 rsync + inotify-tools（监听并发起推送），备份服务器只跑 rsyncd（见上节）。

```bash
ls /proc/sys/fs/inotify    # 有 max_queued_events/max_user_instances/max_user_watches 即支持
yum -y install inotify-tools rsync
```

同步脚本（源服务器，`/opt/scripts/inotify_rsync.sh`）：

```bash
#!/bin/bash
HOST=<rsync-server>
SRC=/data/www/
MODULE=backup
USER=backup
PASSWORD_FILE=/etc/rsyncd.password

inotifywait -mrq --timefmt '%d/%m/%y %H:%M' --format '%T %w%f%e' \
    -e close_write,delete,create,attrib --excludei '\.swp$|\.tmp$' "$SRC" \
| while read line
do
    rsync -az --delete --password-file=$PASSWORD_FILE "$SRC" ${USER}@${HOST}::${MODULE} >/dev/null 2>&1
    echo "$(date '+%F %T') ${line}" >> /var/log/inotify_rsync.log
done
```

```bash
chmod 755 /opt/scripts/inotify_rsync.sh
nohup /opt/scripts/inotify_rsync.sh >/dev/null 2>&1 &   # 生产建议用 systemd 常驻托管
```
> ⚠️ 脚本对每次事件做一次全量 rsync，变更频繁时压力较大，可在 `while` 内做去抖合并事件或改用 sersync 优化；`--delete` 要确认源目录无误后再启用。常见报错 `@ERROR: chroot failed` 一般是模块 `path` 目录不存在或无权限。

---

## 🎯 七、anylink VPN 部署

[anylink](https://gitee.com/bjdgyc/anylink) 是兼容 Cisco AnyConnect 协议的企业 VPN 服务端。

### 7.1 系统初始化

```bash
# 关闭 firewalld，改用 iptables（anylink 的 NAT 规则基于 iptables）
systemctl stop firewalld && systemctl disable firewalld
yum install -y iptables iptables-services iproute
systemctl enable --now iptables
```

内核参数（`/etc/sysctl.conf` 追加后 `sysctl -p`）：`net.ipv4.ip_forward = 1`、`net.ipv6.conf.all.forwarding = 1`、`net.ipv4.tcp_syncookies = 1`、`net.ipv4.conf.all.rp_filter = 1`、`net.ipv4.conf.all.accept_redirects = 0`、`net.ipv4.conf.all.send_redirects = 0`。

网络接入两种模式：

| 模式 | 做法 |
| :--- | :--- |
| NAT（简单） | `server.toml` 里 `iptables_nat = true`，anylink 自动加 MASQUERADE；手动等价命令：`iptables -t nat -A POSTROUTING -s 192.168.90.0/24 -o eth0 -j MASQUERADE` |
| 路由（生产推荐） | `iptables_nat = false`，在核心交换机/VPC 路由表添加静态路由：`目的 192.168.90.0/24 → 下一跳 <VPN服务器内网IP>` |

### 7.2 部署与关键配置

```bash
mv anylink-deploy /usr/local/anylink-deploy && chmod +x /usr/local/anylink-deploy/anylink
./anylink tool -p <后台密码>     # 生成后台密码哈希
./anylink tool -s                # 生成 jwt 密钥，写入 server.toml

cp anylink.service /usr/lib/systemd/system/
systemctl daemon-reload && systemctl enable --now anylink
```

`conf/server-sample.toml` 关键项（凭据已脱敏）：

```text
db_type = "sqlite3"
cert_file = "./conf/vpn_cert.pem"      # 与 nginx 同款证书即可
cert_key = "./conf/vpn_cert.key"
admin_user = "admin"
admin_pass = "<bcrypt 哈希，用 tool -p 生成>"
jwt_secret = "<tool -s 生成，务必更换>"
server_addr = ":443"
admin_addr = ":8800"                   # 后台地址，生产建议仅内网可达
ipv4_master = "eth0"                   # 根据实际网卡修改
ipv4_cidr = "192.168.90.0/24"
ipv4_start = "192.168.90.100"
ipv4_end = "192.168.90.200"
iptables_nat = true
# 其余：max_client = 200、mtu = 1460、display_error = false（生产不开详细报错）
```

> ⚠️ minica 自签证书仅适合内网测试，生产用正规 CA 证书；`jwt_secret`、后台密码绝不能沿用示例值。客户端使用 Cisco AnyConnect，profile 放置于 Windows `%ProgramData%\Cisco\...\Profile` 或 Linux `/opt/cisco/anyconnect/profile`。

---

## 🎯 八、服务管理：systemd 与 init.d

### 8.1 systemd unit 模板

```ini
# /etc/systemd/system/loki.service
[Unit]
Description=Loki log aggregation system
After=network-online.target remote-fs.target

[Service]
Type=simple
ExecStart=/usr/local/sbin/loki -config.file=/etc/loki/loki.yaml
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now loki
# 常用查看：systemctl list-units（运行中）/ list-unit-files（全部）/ edit <unit>（override）
```

### 8.2 init.d 脚本模板（SysV 兼容）

```bash
#!/bin/bash
# chkconfig: 2345 10 90        # 头注释是 chkconfig 注册的依据，不能省略
# description: kibana service
export KIBANA_HOME=/home/elk/kibana
PIDFILE=$KIBANA_HOME/pid

case "$1" in
    start)  su kibana -c "cd $KIBANA_HOME && ./bin/kibana -p pid &"; echo "kibana is started" ;;
    stop)   [ -f $PIDFILE ] && kill $(cat $PIDFILE)   # 先 SIGTERM 优雅退出，勿 kill -9
            echo "kibana is stopped" ;;
    restart) $0 stop; sleep 5; $0 start ;;
    *)      echo "Usage: $0 {start|stop|restart}" ;;
esac
exit 0
```

```bash
chkconfig --add kibana && chkconfig kibana on
```

> ⚠️ `kill -9` 会让服务没有机会落盘/清理；有条件优先写 systemd unit。

### 8.3 /etc/init.d/functions

CentOS 的 init.d 脚本常 `source /etc/init.d/functions` 复用基础函数：`daemon`/`killproc`（启停进程）、`status`（查状态）、`action "msg" cmd`（执行并按结果打印 `[ OK ]`/`[FAILED]`）、`checkpid`/`pidofproc`（找 PID）、`success`/`failure`/`warning`（状态输出）。

---

## 🎯 九、logrotate 日志轮转

### 9.1 配置结构

- `/etc/logrotate.conf`：全局配置。
- `/etc/logrotate.d/*.conf`：各应用配置，由 cron.daily/systemd timer 每日触发。

| 指令 | 说明 |
| :--- | :--- |
| `daily` / `weekly` / `monthly` | 轮转频率 |
| `rotate 7` | 保留份数 |
| `size 100M` / `minsize` | 按大小触发 |
| `compress` / `delaycompress` | gzip 压缩 / 下次轮转再压缩 |
| `missingok` / `notifempty` | 文件缺失不报错 / 空文件不轮转 |
| `create 640 nginx nginx` | 轮转后按指定权限新建日志文件 |
| `copytruncate` | 复制后清空原文件（不重启服务，⚠️ 有少量丢数据窗口） |
| `dateext` | 归档文件用日期后缀 |
| `postrotate ... endscript` / `sharedscripts` | 轮转后执行命令（如通知服务重开日志）/ 多个日志共享一次脚本 |
| `su user group` | 指定轮转执行身份 |

### 9.2 实例：Nginx 日志

```bash
cat > /etc/logrotate.d/nginx <<'EOF'
/var/log/nginx/*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    dateext
    create 640 nginx nginx
    sharedscripts
    postrotate
        [ -f /var/run/nginx.pid ] && kill -USR1 $(cat /var/run/nginx.pid)
    endscript
}
EOF
logrotate -d /etc/logrotate.d/nginx    # -d 模拟执行测试语法；-f 手动强制轮转一次验证
```

> 💡 应用支持重开日志信号（nginx 是 `USR1`）时优先用 `create` + 信号方案；不支持的应用才用 `copytruncate`。新版 rsyslog 支持 `HUP`，可不用 copytruncate。

### 9.3 日志没有轮转的排查

1. 确认 cron 生效（`cat /etc/cron.daily/logrotate` 或 `systemctl status logrotate.timer`）；检查状态文件 `/var/lib/logrotate/logrotate.status` 的上次执行时间。
2. 语法/权限问题：`logrotate -d` 逐条排查，`su` 指定的用户组要能读日志目录。
3. ⚠️ 不要把 cron 参数改成 `-f` 来"解决"——那会导致每天无条件强制轮转，正确做法是修好配置后手动 `logrotate -f` 补一次。

---

## 🛠️ dev / prod 建议

| 配置项 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| GitLab 备份 | 手动执行即可 | crontab 自动备份 + 异机保存 + 定期演练恢复 |
| rsync 密码 | 环境变量 | 600 权限密码文件，且与密码库同步管理 |
| Samba | guest 共享方便 | 按组隔离共享区，禁 guest，SMB2 以上协议 |
| VPN 凭据 | 示例值即可跑通 | 更换 jwt_secret/后台密码，后台端口限内网 |
| 日志轮转 | 默认配置 | 保留期明确 + 压缩 + 轮转结果监控告警 |
| 服务托管 | nohup 临时跑 | systemd 托管（自动重启 + 开机自启） |

---

## 📝 整理说明

整理时修正的关键错误：

1. **GitLab 恢复前提补全**：原笔记只提"安装相同版本"，补充了恢复脚本按版本强校验、必须恢复 `gitlab-secrets.json`（否则 CI 变量/2FA/令牌失效）、`chmod 777` 改为 `chown git:git`，恢复停止的服务由旧版 `unicorn` 更新为 12.x+ 的 `puma`。
2. **GitLab 升级路径**：原笔记直接装新版 rpm 升级，补充了 GitLab 不能跨大版本直升、需按官方路径逐级升级的约束。
3. **GitLab 端口修改**：原笔记让手改 `/var/opt/gitlab/nginx/conf/gitlab-http.conf`，该文件会被 `reconfigure` 覆盖，统一改为只改 `gitlab.rb`。
4. **rsync 包名**：`yum -y install rsyncd` 修正为 `rsync`（CentOS 官方仓库无 rsyncd 包）。
5. **Samba 配置笔误**：原文共享段名带中文冒号（如 `[Public]：`）会导致解析异常；`mkdir /home/smb_file//share` 双斜杠笔误；CentOS 7 起应使用 `systemctl enable --now smb nmb` 替代 `chkconfig/service`。
6. **inotify 脚本修正**：原文配置项 `ignore errrors` 拼写错误（应为 `ignore errors`），`hosts allow` 与 `hosts deny=*` 并存易造成排除混乱，示例中移除；补充脚本需常驻托管、`--delete` 需 dry-run 确认的风险提示。
7. **logrotate 排查纠偏**：原笔记建议把 cron 中参数改成 `-f` 强制轮转，会导致每天无条件轮转，改为按状态文件/权限/语法排查；`/usr/sbin/systemctl reload rsyslog` 路径错误修正为 `systemctl reload rsyslog`；Nginx 重载改用标准 `USR1` 信号写法。
8. **init.d 脚本优化**：`kill -9` 改为先 SIGTERM 优雅退出；示例凭据（redis 密码回显到命令行等风险）与 anylink 的 `jwt_secret`、后台密码、真实域名均已脱敏为占位示例。
