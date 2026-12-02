# ② Shell 编程从入门到实战

> **Shell 脚本的难点不在语法，而在健壮性。** 本文是 Linux 运维实战系列的第 ② 篇，整理自日常工作笔记，已用专业知识审视并修正错误，从变量、流程控制讲到严格模式、脚本模板与生产实践，所有示例均可用于真实运维场景。
>
> 关联阅读：[① Linux 常用命令速查与文本三剑客](/linux-command-quickref)、[Linux 系统恢复](/linux-recovery)、[Docker 故障处理手册](/docker-troubleshooting)。

---

## 🎯 一、变量与引用基础

### 1.1 变量定义与特殊符号

```bash
var1=CentOS
echo $var1              # CentOS
echo ${var1}6.5         # 用 {} 界定变量名边界，输出 CentOS6.5
unset var1              # 取消变量
export v1=1             # 导出为环境变量（子进程可见）
export -n v1            # 取消导出属性（笔记中 exprot 为拼写错误）
echo $?                 # 上一条命令的退出状态码：0 成功，非 0 失败
```

| 符号 | 含义 | 示例 |
| :--- | :--- | :--- |
| `$()` | 命令替换（推荐） | `$(id -u)` 等同 `` `id -u` `` |
| `$(( ))` | 整数算术运算 | `$((10**3))` = 1000 |
| `${var}` | 变量引用 / 边界界定 | `${name}6.5` |
| `[]` | `test` 的文件/字符串/整数测试 | `[ -f file ]` |
| `[[ ]]` | 关键字，支持正则与 `&&`/`\|\|` | `[[ $a =~ ^[0-9]+$ ]]` |
| `IFS` | 内部字段分隔符 | `IFS=$'\n'` 按行分隔 |

```bash
echo $((10**3))          # 1000；注意 $[] 是废弃语法，改用 $(( ))
let x++                  # 自增
seq -w -s' ' 10          # 等宽输出 01 02 ... 10
expr substr "$var1" 1 3  # 从位置 1 截取 3 字符
echo "$str" | cut -c1-5  # 按字符位置截取；cut -d' ' -f2 按空格取第 2 字段
```

> ⚠️ `$?` 是**上一条命令的退出状态码**（0 表示成功），不是"命令结果"或输出内容。笔记中"返回上个命令的结果"表述不准确，已修正。

### 1.2 引号与转义

```bash
NAME="John"
echo "$NAME"      # 变量解析，输出 John
echo '$NAME'      # 单引号原样输出 $NAME
echo "${NAME}!"   # 拼接固定后缀
NAME = "John"     # 错误：等号两侧不能有空格
```

> 💡 变量传给命令时始终用双引号保护（值可能含空格）：`mv -f -- "$from" "$to"`。`--` 用于终止选项解析，防止以 `-` 开头的文件名被当成参数。

## 🎯 二、参数传递与默认值

### 2.1 位置参数

| 变量 | 说明 | 变量 | 说明 |
| :--- | :--- | :--- | :--- |
| `$0` | 脚本名 | `$1..$9` | 第 1~9 个参数 |
| `${10}` | 第 10 个参数（需花括号） | `$#` | 参数个数 |
| `$*` | 所有参数（合并为字符串） | `$@` | 所有参数（各自独立） |
| `$$` | 当前 shell PID | `$!` | 最后一个后台进程 PID |
| `$-` | 当前 shell 选项 | `$_` | 上一条命令最后一个参数 |

```bash
# $* 与 $@ 区别只在双引号中体现："$*" => "1 2 3" 一个参数；"$@" => "1" "2" "3" 三个参数
for i in "$@"; do echo "$i"; done
```

### 2.2 默认值四剑客

| 写法 | 未设置(unset) | 已设置但为空 | 说明 |
| :--- | :--- | :--- | :--- |
| `${var:-val}` | 用 val | 用 val | 取默认值，不改变量 |
| `${var-val}` | 用 val | 保持空 | 仅未设置时取默认值 |
| `${var:=val}` | 设变量为 val | 设变量为 val | 取默认值并赋值 |
| `${var=val}` | 设变量为 val | 保持空 | 仅未设置时赋值 |
| `${var:+val}` | 空 | 用 val | 变量非空时取 val |
| `${var:?msg}` | 报错退出 | 报错退出 | 未设置或空则报错 |

```bash
server_name=${1:-"192.168.1.10"}   # 参数 1 为空则用默认 IP
: ${CHANNEL:?"CHANNEL 不能为空"}    # 常用参数校验；VERSION="${2#v}" 去掉前缀 v
```

### 2.3 解析命令行选项

```bash
while [ $# -gt 0 ]; do
    case "$1" in
        --channel)  CHANNEL="$2"; shift ;;
        --dry-run)  DRY_RUN=1 ;;
        --version)  VERSION="${2#v}"; shift ;;
        --*)        echo "Illegal option $1"; exit 1 ;;
    esac
    shift $(( $# > 0 ? 1 : 0 ))
done
```

## 🎯 三、条件测试

### 3.1 test 与括号

```bash
[ ! 条件 ]              # 取反
command1 && command2     # 前者成功才执行后者
command1 || command2     # 前者失败才执行后者
test 条件1 -a 条件2      # 老式：-a 与、-o 或
[[ 条件1 && 条件2 ]]     # 推荐：双括号直接用 && ||

# 文件测试（成对记）：-e 存在 -d 目录 -f 普通文件 -s 非空
# -r 可读 -w 可写 -x 可执行 -L 符号链接
# 整数：-eq -ne -gt -ge -lt -le（等于/不等/大于/大于等于/小于/小于等于）
# 字符串：= 等于 != 不等 -z 空 -n 非空
```

> ⚠️ 笔记中 `test -r 可写` / `test -w 可读` 注释**颠倒**，正确为 `-r` 可读、`-w` 可写。这是极易记混的点。

### 3.2 括号用法速查

| 括号 | 场景 | 关键点 |
| :--- | :--- | :--- |
| `(cmd1; cmd2)` | 子 shell | 开子 shell，变量不影响父 shell |
| `((exp))` | 算术 | 支持 C 规则；结果为 0 时退出码为 1 |
| `[ -f file ]` | test | `[` 与 `]` 两侧需空格；仅字符串/整数比较 |
| `[[ ]]` | 增强 test | 不做分词与文件名扩展，支持 `=~` |
| `{ cmd1; cmd2; }` | 代码块 | 当前 shell 执行；`{` 后需空格、末尾需分号 |

```bash
if [[ $a != 1 && $a != 2 ]]; then ...; fi
if [[ '1. abc' =~ ([a-z]+) ]]; then echo ${BASH_REMATCH[1]}; fi
if (( a < 5 )); then ...; fi        # 纯数值比较，变量可省略 $
```

## 🎯 四、流程控制与函数

### 4.1 分支与循环

```bash
# if 分支
if 条件测试; then 命令序列1
elif 条件测试2; then 命令序列2
else 命令序列3
fi
# for 循环
for i in {1..5}; do echo "Welcome $i"; done
for i in {5..50..5}; do echo $i; done          # 步长 5
for ((i=0; i<5; i++)); do echo $i; done        # C 风格
for i in $(seq 1 10); do echo $i; done
# while / until / 死循环
while [[ $i -lt 4 ]]; do echo $i; ((i++)); done
until [ $count -gt 10 ]; do ((count++)); done   # 条件为假时执行
while true; do ...; done                         # 也可 while :
# case 分支
case "$1" in
    start|up) echo "starting" ;;
    stop)     echo "stopping" ;;
    *)        echo "Usage: $0 {start|stop}" ;;
esac
```

| 控制符 | 作用 |
| :--- | :--- |
| `break` / `continue` | 跳出循环 / 跳过本次 |
| `exit` | 退出脚本，`exit 10` 返回码设为 10 |
| `return` | 函数返回，`return 1` 表示失败 |

### 4.2 函数

```bash
myfunc() { echo "hello $1"; }          # 定义方式一
function myfunc() { echo "hello $1"; } # 定义方式二
# 返回值通过 echo 输出，用命令替换接收
myfunc() { local result='some value'; echo "$result"; }
result="$(myfunc)"
# 用 return 表示成功/失败
myfunc() { return 1; }
if myfunc; then echo success; else echo failure; fi
# 求两数和（$[] 已废弃，改用 $(( ))）
adder() { echo $(($1 + $2)); }
adder 10 20    # 30
```

> 💡 函数内变量建议用 `local` 声明避免污染全局。命名规则：作用域小用短名（如 `id`），作用域大用长名（如 `application_identifier`）。

## 🎯 五、参数扩展进阶

### 5.1 字符串处理

```bash
STR="/path/to/foo.cpp"; name="John"
echo ${STR%.cpp}       # /path/to/foo 去后缀；${STR%/*} 去末段 /path/to
echo ${STR##*.}        # cpp 取扩展名（最长匹配）；${STR##*/} 取文件名 foo.cpp
echo ${STR/foo/bar}    # 替换首个；${STR//foo/bar} 全部替换
echo ${#name}          # 4 字符串长度
echo ${name:0:2}       # Jo 子串（位置:长度）；${name:(-2)} 从右数 hn
echo ${STR,}           # 首字母小写；${STR^^} 全部大写
```

> 💡 记忆口诀：`#` 去掉左边、`%` 去掉右边；单个符号最短匹配，双符号（`##`/`%%`）最长匹配。

### 5.2 数组与字典

```bash
Fruits=('Apple' 'Banana' 'Orange')   # 索引数组
echo ${Fruits[0]}       # Apple；${Fruits[-1]} 最后一个 Orange
echo "${Fruits[@]}"     # 全部元素；${#Fruits[@]} 元素个数
Fruits+=('Watermelon')  # 追加
for i in "${!Fruits[@]}"; do printf "%s\t%s\n" "$i" "${Fruits[$i]}"; done  # 带索引遍历
declare -A sounds                      # 关联数组（字典）
sounds[dog]="bark"; sounds[cow]="moo"
echo ${sounds[dog]}     # bark；${!sounds[@]} 所有 key
```

## 🎯 六、set 选项与严格模式

### 6.1 常用选项

| 选项 | 全称 | 作用 |
| :--- | :--- | :--- |
| `set -u` | `nounset` | 引用未定义变量时报错退出 |
| `set -e` | `errexit` | 任一命令失败立即退出脚本 |
| `set -o pipefail` | - | 管道中任一命令失败则整条管道失败 |
| `set -x` | `xtrace` | 打印每条执行的命令（调试用） |
| `set -n` | `noexec` | 只检查语法不执行 |
| `set +<opt>` | - | 关闭对应选项 |

```bash
set -euo pipefail       # 生产脚本推荐严格模式
IFS=$'\n\t'
bash -n script-name.sh  # 上线前必做：语法检查
find . -name '*.sh' -exec bash -n {} \;
```

> ⚠️ **`set -e` 需谨慎**：`grep` 返回 1 表示"匹配成功但无结果"，并非错误。若脚本依赖 `$?` 区分 0/1/大于1，`set -e` 会导致逻辑失效。更稳妥的是显式判断 `if cmd; then ... else ... fi`。笔记的 `shell-代码风格` 建议慎用 `set -e`，而模板中保留了 `set -o errexit`，实践时按场景取舍。

### 6.2 错误处理

```bash
some command
if [[ $? -eq 0 ]]; then echo "ok"; fi   # 方式一：立即判断
some command
ret=$?                                   # 方式二：保存退出码（推荐）
if [[ $ret -ne 0 ]]; then echo "失败，退出码 $ret"; exit $ret; fi
trap 'echo "Error at line $LINENO"' ERR  # 陷阱：出错打印行号
```

> 💡 `set -o pipefail` 解决的问题：默认管道返回值只取最后一个命令。`cat /etc/passwd | wc -l` 即使 `cat` 失败、`wc` 成功仍返回 0，会漏检错误。

## 🎯 七、正则与文本三剑客

### 7.1 正则元字符

| 类别 | 元字符 | 含义 |
| :--- | :--- | :--- |
| 位置 | `^` `$` `^$` | 行首 / 行尾 / 空行 |
| 单字符 | `.` | 任意单字符（换行除外） |
| 量词 | `*` `+` `?` `{n}` `{n,m}` `{n,}` | 任意次 / 至少一次 / 至多一次 / 次数范围 |
| 字符组 | `[a-z]` `[^A-Z]` | 范围 / 取反 |
| 分组 | `()` `\|` | 整体 / 或 |
| 边界 | `\b` `\<` `\>` | 单词边界 / GNU 词首 / GNU 词尾 |

```bash
egrep -i 'pattern' file        # egrep 等同 grep -E
grep -c 'error' log            # 统计匹配行数
grep -q 'foo' file && echo yes # 静默判断
grep -v 'warning' log          # 取反
```

> ⚠️ `\<` `\>` 是 **GNU grep 扩展**的词首/词尾锚点，非 POSIX 标准，BSD/macOS 不可用；通用写法用 `\b` 或 `grep -w`。笔记中未标注此限制，已补充。

### 7.2 sed / awk 实战

```bash
sed -n '3p' config.conf                      # 打印第 3 行
sed -i '/字符串/d' file                        # 删除匹配行
sed -i 's/旧/新/g' file                        # 全局替换
sed '/^$/{n;/^$/d}' a.txt                     # 多命令：删连续空行
awk -F: '{print $1,$2}' /etc/passwd
awk -F: 'BEGIN{i=0;j=0}{if($3<=500)i++;else j++}END{print i,j}' /etc/passwd
echo "$srv" | awk '{split($1,arr,"/"); print arr[2]}'   # split 拆分
echo "$srv" | awk -F'/' '{print $(NF-1)}'               # 倒数第 2 列
```

## 🎯 八、高频实战技巧

### 8.1 for 循环读取整行与 IFS

```bash
# 问题：for 默认以空格、tab、换行分词，读整行会被拆散
while IFS= read -r line; do echo "$line"; done < temp.list       # 方式一：while read（推荐）
IFS_old=$IFS; IFS=$'\n'    # 方式二：临时改 IFS；只有 $'...' 才是真换行符
for i in $(cat temp.list); do echo "$i"; done
IFS=$IFS_old              # 用完务必恢复
while IFS= read -r line; do echo "$line" | cut -f2 -d $'\t'; done < temp.list  # 每行第 2 列
```

> ⚠️ 笔记中 `IFS="\n"` 与 `IFS=$'\n'` 等价的说法是**错误**的：双引号中 `\n` 是字面两字符。另外 `echo $i` 不加引号会把 tab 折叠为空格，导致 `cut -d$'\t'` 失效，应写 `echo "$i"`。

### 8.2 here-doc 写入文件

```bash
cat > file << EOF          # 变量会被展开
export PATH=$PATH:/opt/bin
EOF
cat > file << 'EOF'        # 加引号：变量不展开，原样写入
export PATH=$PATH:/opt/bin
EOF
cat >> file << EOF         # >> 追加；cat <<-EOF 忽略行首 TAB（EOF 紧贴 <<）
追加内容
EOF
```

> ⚠️ 笔记中 `cat << -EOF` 写法有误（`<<` 与 `-EOF` 之间的空格会导致解析异常），正确写法是 `cat <<-EOF`。

### 8.3 加解密与进度条

```bash
echo "123456" | base64                        # 编码（不是加密）
echo "MTIzNDU2Cg==" | base64 -d               # 解码
for pw in {1..10}; do openssl rand -base64 14; done   # 随机强密码
# 简易进度条
b=''
for ((i=0; i<=20; i++)); do
    printf "[%-20s] %d%%\r" "$b" "$((i*5))"
    b+='#'; sleep 0.1
done
echo
```

> 💡 进度条常用在"危险操作"前的缓冲期，给用户留出按 Ctrl+C 终止的窗口，但它只是视觉提示，无安全意义。笔记中 `base64 -i` 非标准选项，已修正。

### 8.4 expect 免密 SSH（脱敏）

```bash
MASTER_IPS="192.168.1.10 192.168.1.11"; NODE_IPS="192.168.1.12"
no_password_login() {
    local tmp_ssh_passwd="$1"
    [[ -f /root/.ssh/id_rsa ]] || ssh-keygen -t rsa -P "" -f /root/.ssh/id_rsa -q
    command -v expect &>/dev/null || yum install -y expect &>/dev/null
    for ip in ${MASTER_IPS} ${NODE_IPS}; do
        ssh -o PasswordAuthentication=no -o StrictHostKeyChecking=no \
            <your-user>@$ip "exit" 2>/dev/null && continue   # 已免密则跳过
        expect -c "spawn ssh-copy-id -i /root/.ssh/id_rsa.pub <your-user>@$ip
        expect {
            \"*yes/no*\"   {send \"yes\r\"; exp_continue}
            \"*password*\" {send \"$tmp_ssh_passwd\r\"; exp_continue}
        }"
    done
}
# 调用时必须传参：no_password_login '<your-password>'
```

> ⚠️ 笔记中定义了 `no_password_login` 却在末尾无参调用，导致 `$1`（密码）为空，已补充传参说明。真实口令、IP 均脱敏为 `<your-password>` / `192.168.1.x`。

### 8.5 rm 误删文件恢复

| 方法 | 适用场景 | 核心操作 |
| :--- | :--- | :--- |
| `lsof` | 文件仍被进程占用 | `lsof \| grep deleted` → 从 `/proc/<PID>/fd/<FD>` 拷回 |
| `extundelete` | ext3/ext4 分区 | 卸载分区后 `extundelete /dev/sdb1 --restore-all` |
| 备份 | 有备份时 | 从备份恢复（最可靠） |

```bash
lsof | grep /var/log/messages        # 显示 (deleted)
cd /proc/1737/fd && cp 1 /var/log/messages   # 从文件描述符恢复
umount /media/data                   # 先卸载，防止二次写入
extundelete /dev/sdb1 --inode 2               # 扫描可恢复文件
extundelete /dev/sdb1 --restore-all           # 恢复全部到 ./RECOVERED_FILES
```

> ⚠️ **误删后第一要务是停止向该分区写入数据**。rm 只是释放 inode 指针，数据块仍在磁盘上，一旦被覆盖则无法恢复。生产环境应优先走备份恢复流程。

## 🎯 九、脚本模板与服务管理

### 9.1 通用脚本模板

```bash
#!/bin/bash
# shellcheck disable=SC2155
set -o nounset; set -o errexit; set -o pipefail
#set -o xtrace    # 排障时临时开启
# 获取当前目录（兼容直接执行与 source）
if [[ $0 != '-bash' ]]; then BASE_DIR=$(cd "$(dirname "$0")" && pwd)
else BASE_DIR=$(pwd); fi
# 日志函数
echo_log() {
    local level="$1"; shift
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [$level] $*" | tee -a "${BASE_DIR}/app.log"
}
usage() { echo "Usage: $(basename "$0") {start|stop|restart|status}"; exit 0; }
check_variable() {
    [[ -n "$CHANNEL" ]] || { echo_log ERROR "CHANNEL 不能为空"; exit 1; }
    [[ "$SET_QUOTA" =~ ^[0-9]+$ ]] || { echo_log ERROR "配额必须为正整数"; exit 1; }
}
main() {
    case "$1" in
        start)  echo_log INFO "starting" ;;
        stop)   echo_log INFO "stopping" ;;
        restart|status) echo_log INFO "$1" ;;
        *)      usage ;;
    esac
}
main "$@"
```

> 💡 `# shellcheck disable=SC2155` 用于抑制"声明局部变量时命令替换"的告警。上线前用 `shellcheck` 静态检查，可提前发现大量隐患。

### 9.2 服务启动脚本（ctl 模式）

```bash
get_pid() { ps -ef | grep -v grep | grep "$BINARY_FULL_PATH" | head -1 | awk '{print $2}'; }
start_process() {
    local PID=$(get_pid)
    [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null && { echo "already running ($PID)"; exit 1; }
    nohup "$BINARY_FULL_PATH" >>"$LOG_FILE" 2>&1 &
    sleep 1; PID=$(get_pid)
    [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null && echo "start success ($PID)"
    echo "$PID" > "$PID_FILE"
}
```

> ⚠️ `kill -0 "$PID"` 中若 PID 为空会报"参数无效"。务必先判空（如上 `[[ -n "$PID" ]] &&`）。笔记模板未处理此边界，已补充。

## 🎯 十、dev / prod 建议

| 维度 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 严格模式 | 可用 `set -u` 辅助调试 | 保留 `nounset`/`pipefail`，`errexit` 按场景取舍 |
| 调试 | `set -x` 常开 | 排障时临时开，注意日志脱敏 |
| 语法检查 | `bash -n` 随手检查 | 上线前 `bash -n` + `shellcheck` 双重检查 |
| 日志 | 直接 echo | 统一日志函数 + `tee` 落盘 + 轮转 |
| 参数 | 硬编码即可 | 参数校验 + 默认值 + 白名单正则 |
| 并发/锁 | 可省略 | 用 lock 文件 + `kill -0` 防止重复运行 |
| 敏感信息 | 明文测试 | 口令/IP 不入脚本，用环境变量或密钥管理 |

## 📝 整理说明

在原笔记基础上，以 Shell 编程专业知识审视并修正了以下关键问题：

1. **`exprot -n` → `export -n`**：笔记 `shell-基础.md` 拼写错误，已改正为取消导出属性的正确命令。
2. **`test -r` / `test -w` 注释颠倒**：笔记写作"-r 可写 / -w 可读"，正确为 `-r` 可读、`-w` 可写。
3. **`$?` 语义**：纠正笔记"返回上个命令的结果"的说法，明确其为**退出状态码**（0 成功、非 0 失败）。
4. **`$[]` 废弃语法**：`echo $[10**3]`、`$[$1 + $2]` 改为推荐的 `$(( ))` 算术扩展。
5. **`\<` / `\>` 边界符**：标注其为 GNU grep 扩展而非 POSIX 标准，BSD/macOS 应用 `\b` 或 `-w`。
6. **`IFS="\n"` 的误解**：纠正其与 `IFS=$'\n'` 等价的错误说法，只有 `$'\n'` 才是真换行符；`echo $i` 需加引号避免 tab 折叠。
7. **`cat << -EOF` 写法**：修正为 `cat <<-EOF`（`<<` 与 `-EOF` 间不能有空格）。
8. **expect 脚本未传参**：原脚本末尾无参调用导致密码为空，补充 `no_password_login '<your-password>'` 传参说明；`base64 -i` 非标准选项一并修正。
9. **隐私脱敏**：免密 SSH 中的真实 IP（192.168.123.x）改为 `192.168.1.x`，用户名/密码改为 `<your-user>` / `<your-password>` 占位；`kill -0` 空 PID 边界一并加固。
