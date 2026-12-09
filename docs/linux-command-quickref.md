# ① Linux 常用命令速查与文本三剑客

> **命令行功底决定排障速度。** 本文是 Linux 运维实战系列的第 ① 篇，整理自日常工作笔记，已用专业知识审视并修正错误，按"查找 → 检索 → 编辑 → 分析 → 监控"的场景重新组织，命令均可直接落地。
>
> 关联阅读：[② Shell 编程从入门到实战](/shell-programming)、[Linux 系统恢复](/linux-recovery)、[Docker 故障处理手册](/docker-troubleshooting)。

---

## 🎯 一、文件查找：find

### 1.1 语法与核心参数

```bash
find [路径...] [选项] [表达式]
```

| 参数 | 示例 | 说明 |
| :--- | :--- | :--- |
| `-name` | `find . -name "*.txt"` | 按名称查找（区分大小写） |
| `-iname` | `find . -iname "hello"` | 按名称查找（忽略大小写） |
| `-type` | `find . -type d` | 按类型过滤 |
| `-size` | `find . -size +1G` | 按大小过滤 |
| `-user` / `-group` | `find . -user <your-user>` | 按属主 / 属组过滤 |
| `-maxdepth` | `find . -maxdepth 1 -name "a.txt"` | 限制最大层级 |
| `-mindepth` | `find / -mindepth 3 -maxdepth 5` | 限制最小层级 |
| `-perm` | `find . -perm 0777` | 按权限位过滤 |
| `-empty` | `find . -type d -empty` | 空目录 / 空文件 |
| `-regex` | `find /var -regex '.*/tmp/.*[0-9]*.file'` | 按正则匹配完整路径 |

**文件类型速记**：

| 类型 | 含义 | 类型 | 含义 |
| :--- | :--- | :--- | :--- |
| `-type f` | 普通文件 | `-type d` | 目录 |
| `-type l` | 符号链接 | `-type b` | 块设备 |
| `-type c` | 字符设备 | `-type p` | 命名管道 |
| `-type s` | 套接字 | | |

**大小单位**：`c` 字节、`k` 千字节、`M` 兆、`G` 吉；`+` 表示大于、`-` 表示小于、无符号表示精确（会按块向上取整）。

```bash
find / -size +10M                    # 大于 10MB
find / -size +100M -size -1G         # 100MB ~ 1GB
find . -type f \( -name "*.sh" -o -name "*.txt" \)   # 多条件用 -o，括号需转义
find /opt /usr /var -name foo.scala -type f          # 多目录
```

> ⚠️ `find` 默认递归整棵目录树，生产环境从 `/` 开始扫描可能触发高 IO。建议限定路径或加 `-maxdepth`，并避开业务高峰。

### 1.2 按时间过滤

| 维度 | 含义 | 示例 | 说明 |
| :--- | :--- | :--- | :--- |
| `atime` | 访问时间 | `-atime -1` | 24 小时内被访问过 |
| `mtime` | 内容修改时间 | `-mtime +1` | 48 小时前修改过 |
| `ctime` | inode 变更时间 | `-ctime -6h30m` | 6.5 小时内属性变化 |
| `mmin` / `amin` / `cmin` | 分钟级 | `-mmin -60` | 最近 1 小时内修改 |

```bash
find / -mtime +50 -mtime -100        # 50~100 天前修改
find data/ -maxdepth 1 -mtime +1 -name 'relay-log*'   # 清理 1 天前的中转日志
```

### 1.3 查找后处理（-exec 与 xargs）

```bash
# 删除 / 权限修正（务必先用 -print 预览）
find . -type f -name "*.mp3" -exec rm -f {} \;
find . -type f -perm 0777 -print -exec chmod 644 {} \;
find . -type d -perm 777 -print -exec chmod 755 {} \;
# -exec + 批量传参，避免为每个文件起一个进程
find . -type f -name "*.log" -exec rm -f {} +

# 重命名 / 打包
find . -type f -name 'file*' -exec mv {} {}_bak \;
find . -type f -name "*.java" | xargs tar cvf myfile.tar

# 排除目录 + 按时间排序
find . -type f -name "*.js" -not -path "./node_modules/*"
find . -printf "%T+\t%p\n" | sort -r | head
```

> ⚠️ **删除类命令先预览再执行**：把 `-exec rm` 换成 `-print` 确认命中列表。更稳妥的做法是先加 `-ok`（逐个询问）。`-exec ... \;` 每个文件执行一次，`-exec ... +` 批量执行，后者效率更高。

---

## 🎯 二、文本搜索：grep 与正则

### 2.1 常用选项

| 选项 | 示例 | 说明 |
| :--- | :--- | :--- |
| `-i` | `grep -i ^DA demo.txt` | 忽略大小写 |
| `-w` | `grep -w "of" demo.txt` | 仅匹配完整单词 |
| `-A/-B/-C` | `grep -C 5 'Exception' error.log` | 显示匹配后 / 前 / 周围 N 行 |
| `-r` | `grep -r 'github.io' /var/log/nginx/` | 递归搜索 |
| `-v` | `grep -v 'warning' /var/log/syslog` | 反向匹配 |
| `-e` | `grep -e '^al' filename` | 指定模式（可多个） |
| `-E` | `grep -E 'ja(s\|cks)on' filename` | 扩展正则（启用了 `\|` 等元字符） |
| `-c` | `grep -c 'error' /var/log/syslog` | 统计匹配行数 |
| `-l` | `grep -l 'robot' /var/log/*` | 只列出匹配的文件名 |
| `-o` | `grep -o search_string filename` | 只输出匹配片段 |
| `-n` | `grep -n "go" demo.txt` | 显示行号 |
| `-q` | `grep -q 'foo' file` | 静默模式，常用于 `if` 判断退出码 |

### 2.2 正则速记

| 类别 | 元字符 | 含义 |
| :--- | :--- | :--- |
| 通配符 | `.` `?` `*` `+` | 任意字符 / 可选一次 / 任意次 / 至少一次 |
| 量词 | `{n}` `{n,}` `{n,m}` | 精确 n 次 / 至少 n 次 / n 到 m 次 |
| 位置 | `^` `$` `^$` | 行首 / 行尾 / 空行 |
| 字符组 | `[A-Za-z]` `[0-9]` `[^a-z]` | 范围 / 数字 / 取反 |
| POSIX 类 | `[:alpha:]` `[:digit:]` `[:space:]` | 字母 / 数字 / 空白 |
| 单词边界 | `\b`、GNU 的 `\<` `\>` | 单词边界 / 词首 / 词尾 |

> ⚠️ `\<` 和 `\>` 是 **GNU grep 扩展**，并非 POSIX 标准，在 macOS/BSD 上不可用。通用写法优先用 `-w` 或 `\b`（GNU 同样支持）。

```bash
# 过滤配置文件（去空行、去注释）
grep -Ev '^$|^\s*#' xx.conf
# 条件判断：静默匹配
echo "$line" | grep -qE '^(\s*#|$)' && echo "注释行"

# 递归搜索 + include / exclude
grep "main()" . -r --include="*.{php,html}" --exclude="README"

# 统计 / 提取 IP / 查历史
grep -c "text" file_name
grep -E "[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}" <file>
history | grep git
```

---

## 🎯 三、文本编辑：sed

### 3.1 选项与命令

```bash
sed [选项] '编辑命令' [输入文件]
```

| 选项 | 示例 | 说明 |
| :--- | :--- | :--- |
| `-i` | `sed -i 's/On/Off/' php.ini` | 原地修改（加后缀如 `-i.bak` 可备份） |
| `-E` | `sed -E 's/[0-9]+//g' file` | 扩展正则（部分老版本用 `-r`） |
| `-n` | `sed -n '3p' config.conf` | 取消默认输出，配合 `p` 只打印命中行 |
| `-f` | `sed -f script.sed config.conf` | 从脚本文件读取命令 |
| `-e` | `sed -e 'c1' -e 'c2' file` | 执行多条命令 |

| 子命令 | 示例 | 说明 |
| :--- | :--- | :--- |
| `p` | `sed -n '1,4p' input.txt` | 打印指定行 |
| `d` | `sed '/pattern/d' input.txt` | 删除匹配行 |
| `s` | `sed 's/old/new/g' file` | 替换，`g` 全局、数字表示第 N 次 |
| `a` | `sed '2a new-line' file` | 在指定行后追加 |
| `i` | `sed '5i line five' file` | 在指定行前插入 |
| `w` | `sed -n '1,4w out.txt' file` | 写入文件 |

### 3.2 高频替换示例

```bash
# 范围 / 条件替换
sed 's/old/new/2' file.txt                       # 每行第 2 次出现
sed '5 s/old/new/' file.txt                      # 仅第 5 行
sed '/hello/s/world/universe/' file.txt           # 仅以 hello 开头的行
sed '0,/old/s//new/' file.txt                     # 从开头到首次匹配，只替换一次
sed -i '/^PASS_MAX_DAYS.*/ s/.*/PASS_MAX_DAYS   90/' /etc/login.defs

# 清理处理
sed 's/^\s*//' file.txt                           # 删除行首空白
sed '/^$/d' file.txt                              # 删除空行
sed '/^#/d' file.txt                              # 删除注释行
sed '$a THE END!' file.txt                        # 末尾追加
sed '/指定内容/a 要添加的内容' file               # 匹配行后追加
sed '/^$/{n;/^$/d}' a.txt                         # 多命令：删连续空行
```

> ⚠️ `sed -i` 直接改文件**不可撤销**：上线前先用不带 `-i` 的命令预览输出。对关键配置优先用 `-i.bak` 留备份。笔记中 `sed -i '/^PASS_WARN_AGE.*/ s\PASS\PASS...'` 用反斜杠作分隔符且 pattern 不匹配，属于笔误，已改为规范的 `s/.*/.../` 形式。

---

## 🎯 四、结构化处理：awk

### 4.1 程序结构与内置变量

```bash
awk [选项] 'BEGIN{初始化} /pattern/{逐行动作} END{收尾}' 文件
```

| 变量 | 含义 | 变量 | 含义 |
| :--- | :--- | :--- | :--- |
| `$0` | 当前整行 | `$1..$NF` | 第 1 到最后一个字段 |
| `NR` | 当前记录号（跨文件累加） | `FNR` | 当前文件内的记录号 |
| `NF` | 当前行字段数 | `FILENAME` | 当前文件名 |
| `FS` | 输入字段分隔符（等同 `-F`） | `OFS` | 输出字段分隔符 |
| `RS` / `ORS` | 输入 / 输出记录分隔符 | `ENVIRON` | 环境变量数组（GNU） |

```bash
awk -F: '{print $1, $NF}' /etc/passwd             # 首字段 + 末字段
awk -F: '{print NR, $0}' /etc/passwd              # 带行号
awk -F: 'BEGIN{FS=":";OFS=","}{print $1,$3}' /etc/passwd   # 改输出分隔符
awk -F: '$3>30 {print $1}' /etc/passwd            # 条件过滤
```

### 4.2 统计、格式化与数组

```bash
# 求和与平均值
awk -F: '{sum += $3} END{print sum, sum/NR}' /etc/passwd

# 统计 UID<=500 与 >500 的用户数
awk -F: 'BEGIN{i=0;j=0}{if($3<=500){i++}else{j++}}END{print i,j}' /etc/passwd

# 数组去重统计：每个 IP 出现次数
awk '{count[$1]++} END{for(ip in count) print ip, count[ip]}' access.log
```

| 函数 | 说明 | 函数 | 说明 |
| :--- | :--- | :--- | :--- |
| `length(s)` | 字符串长度 | `substr(s,i,len)` | 从位置 i 取子串 |
| `index(s,t)` | 子串位置（无则 0） | `split(s,a,fs)` | 按分隔符拆分到数组 |
| `sub(r,t,s)` | 替换首次匹配 | `gsub(r,t,s)` | 替换全部匹配 |
| `match(s,r)` | 正则匹配位置 | `toupper/tolower(s)` | 大小写转换 |

> 💡 `print` 用逗号连接字段时以 `OFS`（默认空格）分隔；想无分隔拼接就不要逗号，如 `print $1 "=" $6`。

---

## 🎯 五、find / xargs 联动与必备小命令

### 5.1 xargs 正确用法

```bash
# -P 并行度、-I 占位符
find data/ -maxdepth 1 -mtime +1 -name 'relay-log*' | xargs rm -f
nproc | xargs -I{} -P{} bash -c 'echo CPU{} running; dd if=/dev/zero of=/dev/null'

# 查进程监听端口
ps -ef | grep sshd | grep -v grep | awk '{print $2}' | xargs -I{} netstat -tunpl | grep {}
```

> ⚠️ 文件名含空格时 `xargs` 会拆错。用 `find ... -print0 | xargs -0` 以 NUL 分隔。另：`xargs -i` 已被废弃，统一用 `-I {}`。

### 5.2 tee / cut / readlink / nohup / watch

```bash
echo "example" | tee path/to/file          # 输出到文件同时显示
echo "example" | tee -a path/to/file        # 追加
echo 3 | sudo tee /proc/sys/vm/drop_caches  # 提权写文件（重定向无 sudo 权限）
basename "$0" | cut -d. -f1                 # 取脚本名去掉扩展名
readlink -f gc.log                           # 解析文件绝对路径
nohup ping 192.168.1.10 >/dev/null 2>&1 &    # 后台常驻
watch -n 5 'command'                         # 每 5 秒执行一次
```

> ⚠️ 笔记中 `nohup XXXX 2>&1 > /dev/null &` 顺序错误：`2>&1` 在前会把 stderr 绑到**当前** stdout（屏幕），随后 `>/dev/null` 只重定向了 stdout，结果错误日志仍会刷屏。正确写法是 `>/dev/null 2>&1 &`（先重定向 stdout，再让 stderr 跟随）。

### 5.3 rpm / openssl / base64

```bash
rpm2cpio rpmfile.rpm | cpio -idmv            # 解包 rpm 提取文件
for pw in {1..10}; do openssl rand -base64 14; done    # 生成随机强密码
echo -n "string" | base64 | base64 -d         # 编码后可原样解码
```

> 💡 `base64` 是编码不是加密，payload 可还原，禁止用于口令存储。`base64 -i` 非标准选项，标准 Linux 用 `base64`（配合 `-d` 解码）。

---

## 🎯 六、系统与性能监控命令

| 工具 | 用途 | 常用命令 |
| :--- | :--- | :--- |
| `vmstat` | 进程/内存/IO/CPU 概览 | `vmstat 5 3`（每 5s，3 次） |
| `sar` | 历史/实时性能（sysstat） | `sar -u 1 3`、`sar -r 1 3`、`sar -n DEV 1 2` |
| `iostat` | 磁盘 IO | `iostat -d -x -k 1 10` |
| `ps` | 进程快照 | `ps -aux --sort=-%cpu \| head`、`ps -eLf` |
| `top` | 实时进程 | `top -d 5`、`-u <user>`、`-p <pid>` |
| `free` | 内存 | `free -h`、`free -hs3` |
| `netstat` / `ss` | 连接与端口 | `netstat -tunp`、`ss -ltp` |
| `iftop` | 带宽 | `iftop -n -N -i eth0` |
| `iotop` | 磁盘 IO 进程 | `iotop` |
| `journalctl` | systemd 日志 | `journalctl -u keepalived -f`、`-b -1`、`-k` |

```bash
# 按 CPU / 内存排序找热点进程
ps -aux --sort=-%cpu | head -10
# top 交互键：c 完整命令行、M 按内存、P 按 CPU、1 展开每核、k 杀进程、w 保存配置
# ss 过滤是 dport / sport，笔记中 dprot / sprot 为拼写错误
ss -o state established '( dport = :http or sport = :http )'
```

> ⚠️ `free -h` 中真正"可用内存"看 `available` 列，而非 `free`——后者未计入可回收的 buffer/cache。误判内存不足会导致错误扩容。

---

## 🎯 七、磁盘与文件处理

### 7.1 大文件定位与 LVM

```bash
# 定位大文件 / 大目录
find /data -type f -printf '%s %p\n' | sort -nr | head -10
du -sh * | sort -rh | head -10

# 发现新磁盘（热扫描）
echo "- - -" > /sys/class/scsi_host/host0/scan
fdisk -l

# LVM 标准流程
pvcreate /dev/sdb /dev/sdc            # 创建物理卷
vgcreate vg01 /dev/sdb /dev/sdc       # 创建卷组
vgextend vg01 /dev/sdd                # 扩展卷组
lvcreate -n lv001 -L 10G vg01         # 创建 10G 逻辑卷
mkfs -t xfs /dev/vg01/lv001           # 创建文件系统
mount /dev/vg01/lv001 /lvmtest        # 挂载
blkid /dev/vg01/lv001                 # 查看 UUID 写入 /etc/fstab
```

> ⚠️ `/etc/fstab` 建议用 `UUID=` 而非设备名（`/dev/sdb` 在磁盘热插拔后可能漂移），避免开机挂载错位。

### 7.2 打包压缩与分包

```bash
tar -zcvf www.tar.gz ./html/                       # 压缩
tar -zxvf www.tar.gz -C /tmp/                      # 解压到指定目录
tar -ztvf www.tar.gz                               # 只看不解压
tar -zcvf www.tar.gz ./html/ --exclude=html/log    # 排除目录（相对路径要对应）
tar -czvf - file | openssl des3 -salt -k '<password>' -out file.tar.gz  # 加密压缩

# 大包分割与合并
tar -zcvf cm.tar.gz cm/ | split -b 4000M -d -a 1 - cm.tar.gz.
cat cm.tar.gz.* | tar -zxv                         # 边合边解

chattr +i /etc/fstab                               # 锁定文件不可改（解锁 chattr -i）
cp /etc/nginx/conf.d/default.conf{,.bak}           # 花括号展开快速备份
```

> ⚠️ `chattr +i` 会让文件连 root 都无法修改，解锁用 `chattr -i`。生产环境锁定关键文件前确认变更流程。

---

## 🎯 八、网络与远程批量操作

### 8.1 端口连通性测试

```bash
# curl 探测（-m 超时、-s 静默、-o 丢弃、 -I 只看头）
curl -m 10 -s -o /dev/null -w "%{http_code}\n" http://192.168.1.10:8080
for i in {8080..8090}; do
  curl -m 1 -s -o /dev/null http://192.168.1.10:$i && echo "$i open" || echo "$i closed"
done

# 纯 TCP 探测（/dev/tcp 是 bash 特性）/ traceroute TCP 模式
timeout 3 bash -c 'cat < /dev/null > /dev/tcp/192.168.1.10/22' 2>/dev/null && echo open
traceroute -T -p 443 192.168.1.10

# nc 监听 / httpie
nc -k -l 4321
http PUT pie.dev/put X-API-Token:123 name=John
```

> ⚠️ `ssh -p80 host` 或 `curl` 返回 `Connection refused` 说明端口未监听；返回超时多为防火墙拦截。`curl -I` 对非 HTTP 服务（如 2181/zookeeper）无意义，改用 `nc -vz` 或 `/dev/tcp`。笔记中存在对 2181 端口误用 `curl -I` 的情况（原始 IP 已脱敏），此处仅保留正确用法。

### 8.2 pssh 批量运维与下载

```bash
yum install -y epel-release && yum install -y pssh
# hosts 文件格式：<user>@192.168.1.10:22
pssh -i -h hosts hostname -i                       # 批量执行显示输出
pssh -i -h hosts -A -l <your-user> hostname        # 交互式输密码
pssh -i -h hosts -p 10 'cd /tmp && ./script.sh'    # 并发 10
pscp -h hosts /etc/hosts /tmp                      # 批量分发文件
pslurp -h hosts -L /tmp/remote /etc/hosts hosts    # 批量回收文件
# 断点续传（-C 续传、-L 跟随跳转、--retry 重试）
curl -k -C- -L -o out.tgz --retry 3 <download-url>
wget -c --no-check-certificate -O out.tgz <download-url>
```

> ⚠️ `-k` / `--no-check-certificate` 跳过证书校验，仅可在受控内网使用；公网下载务必校验证书或校验和。

### 8.3 流控模拟（tc）

```bash
tc qdisc add dev eth0 root netem delay 1000ms      # 加 1s 延迟
tc qdisc add dev eth0 root netem loss 10%          # 加 10% 丢包
tc qdisc show dev eth0                             # 查看策略
tc qdisc del dev eth0 root netem                   # 删除策略
```

> ⚠️ `tc` 修改内核网络队列，测试完必须 `del` 清理，否则线上延迟会一直存在。

---

## 🎯 九、Shell 常用符号与括号辨析

| 符号 | 作用 | 说明 |
| :--- | :--- | :--- |
| `()` | 子 shell | 括号内变量不影响父 shell；也用于命令替换与数组初始化 |
| `(( ))` | 算术扩展 | 整数运算，符合 C 规则；结果为 0 时退出码为 1 |
| `[]` | test 等价命令 | 仅支持 `==`/`!=` 字符串比较，整数用 `-eq` 等 |
| `[[ ]]` | 关键字 | 不分词不做文件名扩展，支持 `&&`、`\|\|`、`=~` 正则 |
| `{}` | 花括号扩展 / 代码块 | `touch {a,b}.txt`；代码块在当前 shell 执行，末尾需分号 |
| `${var}` | 变量引用 | 界定变量名边界 |
| `$(cmd)` | 命令替换 | 等同反引号，推荐前者（可嵌套） |
| `$((exp))` | 算术计算 | 支持 C 运算规则 |

```bash
# 判断写法：老式用 -a，推荐双括号直接用 &&
if [ "$a" -ne 1 -a "$a" -ne 2 ]; then ...; fi
if [[ $a != 1 && $a != 2 ]]; then ...; fi
if (( a < 5 )); then ...; fi                 # 纯数值比较

# 重定向：( ) 开子 shell；{ } 在当前 shell，注意 { 后需空格
(cmd1; cmd2) > out
{ cmd1; cmd2; } > out
```

> 💡 关键字 `[[ ]]` 比 `[ ]` 更安全：变量含空格时不会因分词报错。数字比较优先 `(( ))`，字符串/文件判断优先 `[[ ]]`。

---

## 🎯 十、dev / prod 使用建议

| 维度 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| `find` 删除 | 可直接 `-exec rm` 快速清理 | 先 `-print` 预览，或改用 `-ok` 逐个确认 |
| `sed -i` | 直接改 | 用 `-i.bak` 留备份，变更纳入版本管理 |
| 从 `/` 全盘扫描 | 随意 | 限定路径 + `-maxdepth`，避开业务高峰 |
| 下载 `-k` 跳证书 | 内网自签可用 | 禁止，改校验 SHA256 |
| 防火墙 / tc 测试 | 随意模拟 | 变更窗口执行，准备回滚命令 |
| 批量 `pssh` | 少量节点 | 控制 `-p` 并发，先单节点试跑 |
| 权限 / `chattr +i` | 随意 | 纳入变更审批，记录解锁方式 |

---

## 📝 整理说明

在原笔记基础上，以 Linux 专业知识审视并修正了以下关键问题：

1. **`nohup` 重定向顺序**：`2>&1 > /dev/null` 顺序颠倒会让错误日志仍输出到屏幕，改为 `> /dev/null 2>&1 &`。
2. **`\<` / `\>` 边界符**：明确其是 GNU grep 扩展而非 POSIX 标准，BSD/macOS 不可用，建议用 `-w` 或 `\b`。
3. **`ss` 过滤字段拼写**：笔记 `dprot`/`sprot` 为笔误，正确为 `dport`/`sport`。
4. **`sed` 配置替换笔误**：`s\PASS\PASS_WARN_AGE...` 分隔符与模式均不规范，改为标准 `s/.*/PASS_MAX_DAYS   90/`。
5. **`xargs -i` 废弃**：改用 `-I {}`；补充 `-print0 | xargs -0` 应对空格文件名。
6. **`base64 -i`**：非标准选项，改为标准 `base64`/`base64 -d`；并强调 base64 是编码不是加密。
7. **`free` 内存误读**：指出应看 `available` 列而非 `free`，避免误判内存不足。
8. **隐私脱敏**：笔记中的真实内网/公网 IP 段已统一替换为文档示例地址 `192.168.1.10` / `192.0.2.x`；用户名、口令、SSH 信息改为 `<your-user>` / `<password>` 占位。
