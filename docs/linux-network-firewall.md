# ⑤ 网络管理与防火墙配置

> **网络问题的排查核心是"先通不通、再抓包看、最后查防火墙"。** 本文整理自日常工作笔记，涵盖 firewalld / iptables 防火墙管理、tcpdump 抓包、端口耗尽与特权端口、IPv6 / Wi-Fi 配置以及服务器硬件信息查询，已用专业知识审视并修正原文错误。🧭
>
> 配套阅读：[⑥ 服务部署与运维工具](/linux-service-deploy)、[恢复误删除的 /usr 目录指南](/linux-recovery)、[Docker 故障处理手册](/docker-troubleshooting)

---

## 🎯 一、firewalld：动态防火墙管理工具

firewalld 是 iptables/nftables 的上层管理工具，采用 zone（区域）模型，规则调整是动态的，**不会中断现有连接**。

### 1.1 命令前缀速记

| 前缀 | 作用 |
| :--- | :--- |
| `--get-*` | 获取单个信息 |
| `--list-*` | 列出一类信息 |
| `--add-*` | 添加规则 |
| `--remove-*` | 移除规则 |
| `--permanent` | 写入永久配置（需 `--reload` 才生效） |

> ⚠️ 不加 `--permanent` 的规则只对运行时生效，重启后丢失；加了 `--permanent` 必须执行 `firewall-cmd --reload` 才能生效。

### 1.2 区域（zone）管理

区域代表不同的信任级别，默认拒绝所有流量。

```bash
# 查看当前默认区域与活跃区域
firewall-cmd --get-default-zone
firewall-cmd --get-active-zones

# 查看网卡所属区域，并将网卡换区域
firewall-cmd --get-zone-of-interface=eth0
firewall-cmd --zone=public --remove-interface=eth0
firewall-cmd --zone=trusted --add-interface=eth0

# 修改默认区域并重载
firewall-cmd --set-default-zone=public
firewall-cmd --reload
```

### 1.3 常用规则

```bash
# 服务方式放行（服务定义见 --get-services）
firewall-cmd --get-services
firewall-cmd --permanent --zone=public --add-service=http
firewall-cmd --permanent --zone=public --remove-service=http

# 端口与来源网段放行
firewall-cmd --permanent --zone=public --add-port=443/tcp
firewall-cmd --permanent --zone=public --add-port=443/udp
firewall-cmd --permanent --zone=public --add-source=10.10.10.0/24

firewall-cmd --reload
firewall-cmd --list-all --zone=public   # 验证结果
```

### 1.4 富规则（rich rule）

适合表达"某个来源 + 某个端口 + 指定动作"的细粒度规则：

```bash
# 仅允许指定 IP 段访问 80 端口
firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=192.168.1.0/24 port port=80 protocol=tcp accept'

# 非 192.168.1.0/24 来源的 ICMP 全部丢弃
firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source NOT address=192.168.1.0/24 protocol value=icmp drop'

# VRRP（Keepalived 场景）
firewall-cmd --permanent --add-rich-rule='rule protocol value="vrrp" accept'

firewall-cmd --reload
```

富规则语法骨架：

| 组件 | 写法示例 |
| :--- | :--- |
| source | `source [not] address="addr[/mask]" \| mac="..." \| ipset="..."` |
| destination | `destination [not] address="addr[/mask]"` |
| port | `port port="80" protocol="tcp"` |
| protocol | `protocol value="vrrp"` |
| forward-port | `forward-port port="80" protocol="tcp" to-port="8080" to-addr="addr"` |
| log | `log [prefix="text"] [level="info"] [limit value="1/m"]` |
| action | `accept \| reject \| drop \| mark` |

### 1.5 NAT 与端口转发

```bash
# 开启 NAT（masquerade）：局域网机器把网关指向本机即可上网
firewall-cmd --permanent --zone=public --add-masquerade
firewall-cmd --query-masquerade

# 端口转发：80 → 本机 8080
firewall-cmd --add-forward-port=port=80:proto=tcp:toport=8080

# 端口转发：80 → 192.168.0.10 的 8080
firewall-cmd --add-forward-port=port=80:proto=tcp:toaddr=192.168.0.10:toport=8080

firewall-cmd --reload
```

> ⚠️ 转发目的不指定 IP 时默认为本机；跨地址转发要求目标地址可达，且配合 masquerade 使用可避免回程路由问题。

---

## 🎯 二、iptables：经典防火墙规则

### 2.1 firewalld 与 iptables 的关系

- firewalld 底层仍调用内核 netfilter（新系统走 nftables），二者是**同一能力的不同管理入口**。
- ⚠️ **firewalld 与 iptables 服务不可同时启用**，互相覆盖规则会导致规则"凭空消失"。两者切换必须先彻底关闭另一个：

```bash
# 从 firewalld 切换到 iptables-services
systemctl stop firewalld && systemctl disable firewalld
yum install iptables-services -y
systemctl enable --now iptables

# 保存与恢复规则
iptables-save > /etc/sysconfig/iptables
iptables-restore < /etc/sysconfig/iptables
service iptables save    # CentOS 6 / iptables-services 提供
```

### 2.2 日常操作

```bash
# 查看规则（带行号，便于删除）
iptables -L -n --line-number
iptables -t nat -L -n

# 删除 INPUT 链第 3 条规则
iptables -D INPUT 3

# 开放 8000 端口
iptables -I INPUT -p tcp --dport 8000 -j ACCEPT

# 测试端口监听与连通性
netstat -tunp | grep 22
lsof -i
telnet <ip> <port>
```

常用动作与匹配速查：

| 写法 | 含义 |
| :--- | :--- |
| `-I INPUT` | 插入到链首（优先匹配） |
| `-A INPUT` | 追加到链尾 |
| `-p tcp --dport 8080` | 目标端口 8080 的 TCP |
| `-m state --state NEW,ESTABLISHED` | 连接状态匹配（新内核可用 `-m conntrack`） |
| `-j ACCEPT / DROP / REJECT` | 放行 / 静默丢弃 / 显式拒绝 |

> ⚠️ 直接编辑 `/etc/sysconfig/iptables` 后需重启 iptables 服务才生效；该文件格式是 CentOS 5/6 时代的 `RH-Firewall-1-INPUT` 自定义链写法，CentOS 7+ 建议用命令行方式管理。

---

## 🎯 三、tcpdump：抓包定位网络问题

### 3.1 过滤器三类语法

tcpdump 的过滤器由三部分组成，理解结构后可以自由组合：

| 类型 | 关键词 | 示例 |
| :--- | :--- | :--- |
| direction（方向） | `src`、`dst` | `src host 192.168.10.100` |
| type（对象） | `host`、`net`、`port`、`portrange` | `net 192.168.10.0/24`、`portrange 8000-8080` |
| proto（协议） | `tcp`、`udp`、`icmp`、`ip`、`ip6`、`arp` 等 | `tcp port 80` |

逻辑组合：`and/&&`、`or/||`、`not/!`；**含括号的表达式必须用引号包裹**（括号是 shell 特殊字符）。

```bash
tcpdump 'src 10.0.2.4 and (dst port 3389 or dst port 22)'
```

### 3.2 常用参数

| 参数 | 作用 |
| :--- | :--- |
| `-i any` / `-i eth0` | 指定网卡（`-i any` 抓所有网卡） |
| `-nn` | 不解析域名和端口名，速度快且输出干净 |
| `-A` | 以 ASCII 显示包内容（配合 grep 提取 HTTP 头） |
| `-s0` | 抓取完整报文（默认只截取前 262144 字节，早期版本默认 96） |
| `-w file.pcap` | 写入文件，可导给 Wireshark 分析 |
| `-r file.pcap` | 从文件读取，仍可用过滤器 |
| `-c 100` | 抓够 100 个包自动退出 |
| `-X` / `-XX` | 十六进制 + ASCII 显示（XX 含链路层头） |
| `-v` / `-vv` / `-vvv` | 详细程度递增 |
| `-l` | 行缓冲输出，便于管道给其他工具 |
| `-C 200 -G 3600` | 按大小 200MB / 每 3600 秒切割文件 |
| `-Q in` / `-Q out` | 只抓入方向 / 出方向包 |

### 3.3 实战命令速查表

```bash
# 指定源、目标与端口
tcpdump -i eth0 src 192.168.1.1 and dst 192.168.1.2 and dst port 80

# 抓 80 端口含数据的 HTTP 包（排除 SYN/FIN/ACK 控制包）
tcpdump 'tcp port 80 and (((ip[2:2] - ((ip[0]&0xf)<<2)) - ((tcp[12]&0xf0)>>2)) != 0)'

# 抓每个 TCP 会话的 SYN 和 FIN
tcpdump 'tcp[tcpflags] & (tcp-syn|tcp-fin) != 0'

# 提取 HTTP 请求头
tcpdump -nn -A -s1500 -l | grep -i 'User-Agent:'
tcpdump -vvAls0 | grep 'GET'

# 抓 DNS 流量
tcpdump -i any -s0 port 53

# 抓一段时间内发包最多的 IP Top20
tcpdump -nn -t -c 200 | cut -f 1,2,3,4 -d '.' | sort | uniq -c | sort -nr | head -n 20

# 抓包写入按小时切割的文件
tcpdump -w /tmp/capture-%H.pcap -G 3600 -C 200

# 远程抓包实时丢给本地 Wireshark 分析
ssh root@<remote> 'tcpdump -s0 -c 1000 -nn -w - not port 22' | wireshark -k -i -
```

TCP Flags 标识对照：

| 标识 | 含义 |
| :--- | :--- |
| `[S]` | SYN，开始连接 |
| `[P]` | PSH，推送数据 |
| `[F]` | FIN，结束连接 |
| `[R]` | RST，重置连接 |
| `[.]` | 无标志位（多为 ACK） |

> ⚠️ 抓 HTTP POST 报文内容时要记住：一个请求会被拆成多个 TCP 段，单包匹配无法保证抓全；生产环境抓包建议加 `-c` 限时限量，并尽快保存退出。

---

## 🎯 四、端口问题：耗尽与特权端口

### 4.1 Cannot assign requested address（端口耗尽）

报错本质：Linux 上每条连接占用一个"四元组"（源 IP + 源端口 + 目的 IP + 目的端口）。访问同一目的时只有**源端口**在变化，短连接过多导致大量端口停留在 TIME_WAIT，新连接无端口可分配。

```bash
# 查看当前可用端口范围
sysctl net.ipv4.ip_local_port_range

# 扩大可用端口范围（默认 32768-60999）
cat >> /etc/sysctl.conf <<EOF
net.ipv4.ip_local_port_range = 1024 65535
EOF
sysctl -p

# 观察各状态连接数，确认 TIME_WAIT 是否异常
ss -s
ss -ant state time-wait | wc -l
```

内核参数取舍：

| 参数 | 建议 | 说明 |
| :--- | :--- | :--- |
| `tcp_tw_reuse = 1` | ✅ 可用 | 仅对**客户端出方向**连接有效，需开启 `tcp_timestamps` |
| `tcp_fin_timeout = 30` | ✅ 可调 | 控制 FIN_WAIT_2 超时（默认 60s），对 TIME_WAIT 总量帮助有限 |
| `tcp_tw_recycle = 1` | ❌ 禁用 | 内核 4.12 已移除，且在 NAT 环境下会丢包 |

> 💡 **根治办法是减少短连接**：客户端改用连接池/长连接，比任何内核调参都有效。

### 4.2 非 root 进程绑定 <1024 特权端口

Linux 规定绑定 1024 以下端口需要 `CAP_NET_BIND_SERVICE` 能力，普通用户程序报 `Permission denied` 时按以下方案处理。

**方案一：setcap（推荐）**

```bash
# 给程序赋予绑定特权端口的能力
setcap cap_net_bind_service=+ep /path/to/application

# 清除能力
setcap -r /path/to/application
```

**方案二：systemd 服务授予能力**

```ini
# systemctl edit grafana-server.service
[Service]
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
AmbientCapabilities=CAP_NET_BIND_SERVICE
# 使用 PrivateUsers=true 时能力在用户命名空间内不生效，需关闭
PrivateUsers=false
```

**方案三：setuid（有安全风险，慎用）**

```bash
chown root /usr/local/nginx/sbin/nginx
chmod u+s /usr/local/nginx/sbin/nginx   # 运行时以文件属主（root）权限执行
```

> ⚠️ setuid 会让程序以 root 身份运行整个进程，攻击面大，优先用 setcap 或 systemd 授权；不建议给 `netstat` 等系统工具加 setuid。

---

## 🎯 五、IPv6 与 Wi-Fi 配置

### 5.1 curl 访问 IPv6 链路本地地址

链路本地地址（`fe80::/10`）必须带**作用域（zone id，即网卡名）**；在 URL 里 `%` 是转义字符，要写成 `%25`：

```bash
# URL 中 %br0 要写成 %25br0
curl -6 -I "http://[fe80::2e0:70ff:fe5c:196d%25br0]:17000/api/health"

# 程序配置文件中直接写 %br0，无需 URL 编码
servers = ["[fe80::2e0:70ff:fe5c:196d%br0]:20090"]
```

> ⚠️ `fe80::` 地址跨网卡不唯一，省略 zone id 会报 `Invalid argument` 或解析到错误网卡。

### 5.2 命令行连接 Wi-Fi（Debian 系）

先用 `ip addr` 或 `iw dev` 确认无线网卡名（如 `wlan0`），三种方式按系统环境选择：

| 方式 | 适用场景 | 连接命令 |
| :--- | :--- | :--- |
| `nmcli` | 装了 NetworkManager（最通用） | `nmcli device wifi connect "SSID" password "密码" ifname wlan0` |
| `iwctl` | 使用 iwd 的最小化系统 | `iwctl --passphrase="密码" station wlan0 connect "SSID"` |
| `wpa_supplicant` | 服务器版最小系统 | 见下方三步流程 |

```bash
# nmcli 扫描与查看状态
nmcli device wifi list
nmcli connection show --active

# wpa_supplicant 三步：写配置 → 起进程 → 要 IP
wpa_passphrase "SSID" "密码" | tee -a /etc/wpa_supplicant/wpa_supplicant.conf
wpa_supplicant -B -i wlan0 -c /etc/wpa_supplicant/wpa_supplicant.conf
dhclient wlan0
```

常见问题：

- 网卡不被识别 → 安装固件包（Intel 网卡：`apt install firmware-iwlwifi`）。
- `nmcli` 显示设备 `unmanaged` → `nmcli device set wlan0 managed yes`，并检查 `/etc/network/interfaces` 是否抢占了该网卡。
- 验证：`iwconfig` 确认已关联 AP，`ping -c4 8.8.8.8` 测连通性。

---

## 🎯 六、服务器信息与进程定位

### 6.1 查询服务器序列号与硬件信息

给机房/资产系统报修时最常用：

```bash
dmidecode -t 1                        # 整机信息（含序列号）
dmidecode -s system-serial-number     # 仅序列号
dmidecode | grep 'Product Name'       # 服务器型号
dmidecode | grep 'Serial Number'      # 各部件序列号
dmidecode -t memory                   # 内存信息
dmidecode -t 11                       # OEM 信息
```

输出示例（序列号已脱敏）：

```text
System Information
    Manufacturer: Cisco Systems Inc
    Product Name: UCSC-C240-M5SX
    Serial Number: <序列号占位>
```

### 6.2 通过端口反查进程路径

```bash
netstat -tunp | grep 80          # 由端口找到 PID
ls -l /proc/<pid>/exe            # exe 软链接指向的即程序绝对路径
```

`/proc/<pid>/` 下几个常用文件：

| 文件 | 内容 |
| :--- | :--- |
| `exe` | 软链接 → 可执行文件绝对路径 |
| `cwd` | 软链接 → 进程运行目录 |
| `cmdline` | 启动命令行 |
| `environ` | 进程环境变量 |
| `fd/` | 进程打开的文件描述符 |

---

## 🛠️ dev / prod 建议

| 配置项 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 防火墙 | 可临时关闭调试 | firewalld 最小化放行，禁止一关了之 |
| 规则变更 | 直接改 | 先 `--permanent` 落盘，变更记录留痕 |
| 抓包 | 随意 | 限时限量（`-c`/`timeout`），敏感数据抓包文件及时删除 |
| 特权端口 | setcap 即可 | setcap + 非 root 运行账号 + systemd 能力白名单 |
| 内核调参 | 默认值 | 逐项评估后固化到 `/etc/sysctl.conf`，禁用已废弃参数 |

---

## 📝 整理说明

整理时修正的关键错误：

1. **端口转发命令笔误**：原文 `--add-forward-port=proto=80:proto=tcp:...` 中 `proto=80` 应为 `port=80`，`proto` 只能取 `tcp/udp`，已改正。
2. **`tcp_tw_recycle` 已废弃**：原笔记推荐开启 `tcp_tw_recycle=1`，该参数在内核 4.12 中被移除，且在 NAT 环境下会导致连接丢包，已改为明确禁用；同时澄清 `tcp_fin_timeout` 控制的是 FIN_WAIT_2 而非 TIME_WAIT 时长。
3. **特权端口写法**：`setcap cap_net_bind_service=+eip` 修正为 `+ep`（`p` 是必需能力位，`e` 可选，`i` 无必要）；补充了 systemd 授权方案，并提示 setuid 方案的安全风险。
4. **firewalld 与 iptables 冲突**：原笔记在不同章节分别用 firewalld 和 iptables 而未说明冲突，补充了"二者不可同时启用，切换需先 stop/disable 再 enable"的操作步骤。
5. **tcpdump 语法修正**：`tcpdump <= 128` 不是合法过滤器语法（应为 `less 32` / `greater 64`），`proto` 过滤器合法值不含 `http`（应用层需靠端口或内容匹配过滤），均已修正；含括号表达式必须加引号的要求也已标注。
6. **端口耗尽参数**：`ip_local_port_range` 原文示例 `50000 65000` 仅是某环境取值，补充了内核默认值 32768-60999 及推荐范围，并补充 `ss -s` 观察手段。
7. **IPv6 链路本地地址**：明确了 URL 中 zone id 需写 `%25`（URL 编码）而程序配置中直接写 `%` 的区别，原文未解释容易误改错。
8. **脱敏处理**：真实序列号、公网 IP、内网拓扑及域名已替换为占位示例。
