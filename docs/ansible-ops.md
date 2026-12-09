# Ansible 运维速查与 Playbook 实战

> **本文是「DevOps 自动化」分类的首篇**,把 Ansible 从「会敲 `ansible all -m ping`」推进到「能写对 Playbook、能管住配置优先级、能安全地上线变更」。内容框架参考 [Ansible 备忘清单](https://note.maoo.me/docs/ansible),但**命令、参数语义与优先级一律以 [Ansible 官方文档](https://docs.ansible.com/) 核实为准**,并对原清单中的拼写错误、过时参数与不准确描述做了修正(见文末「整理说明」)。
>
> 相关阅读:[① Linux 常用命令速查](/linux-command-quickref) · [② Shell 编程从入门到实战](/shell-programming) · [⑥ 服务部署与运维工具](/linux-service-deploy) · [专题:systemd 深入](/linux-systemd)

---

## 1. 🧭 先建立整体认知

Ansible 是**无代理(agentless)**的配置管理与自动化工具:只需在**控制节点(Control node)**安装,通过 SSH(或 WinRM、local 等连接插件)把模块代码推送到**被管节点(Managed node)**执行,被管节点通常不需要安装任何客户端。这也是它比 Puppet/Chef 轻量、上线快的根本原因。

| 概念 | 说明 |
| :--- | :--- |
| Control node | 运行 `ansible` / `ansible-playbook` 的机器;可有多个,但 Ansible 自身不负责跨控制节点协调 |
| Managed node | 被管主机 / 网络设备;**一般不装 Ansible**(仅 `ansible-pull` 拉模式例外) |
| Inventory | 主机清单,定义主机、分组、以及主机/组变量 |
| Playbook | YAML 编排文件,由若干 **Play** 组成 |
| Play | 把「一组主机」映射到「一组有序 Task」的执行单元 |
| Task | 一次模块调用(一个动作);ad-hoc 命令本质是一个虚拟 Play |
| Module | 真正干活的代码单元,推送到被管节点执行;按 **Collection** 组织 |
| Handler | 特殊 Task,仅在被 `notify` 且前序任务为 `changed` 时触发(常用于重启服务) |
| Role | 可复用的内容分发单元(tasks / handlers / vars / templates / files 的标准目录) |
| **Idempotency(幂等)** | **核心设计目标**:同一 Playbook 重复执行,已达标的状态不再变更。二次运行应几乎全为 `ok`、`changed=0` |

> ⚠️ **幂等是 Ansible 与「批量 SSH 脚本」的分水岭**。`command` / `shell` / `script` 模块默认**无法判断状态**,每次都报 `changed`,会破坏幂等性。能用专用模块就别用裸命令(详见第 6 节)。

### 1.1 版本与发行包:别装错

自 2.10 起 Ansible 拆成两个发布物,这是旧教程最大的坑:

| 包 | 内容 | 版本线 | 适用 |
| :--- | :--- | :--- | :--- |
| `ansible`(社区包) | `ansible-core` + 85+ 精选 Collections、数千模块 | 语义化版本(如 12.x / 13.x),**同时只维护一个主版本** | 大多数用户,`pip install ansible` |
| `ansible-core` | 仅语言/运行时 + `ansible.builtin` 内置插件 | 经典版本(2.16 / 2.17 / 2.18...),维护最新 + 两个旧版 | 开发者、AAP/执行环境(EE)、只装所需集合的场景 |

> 📌 采用 `ansible-core` 时,第三方模块需通过 `requirements.yml` + `ansible-galaxy collection install` 单独安装,否则 `community.general.*` 会报「couldn't resolve module」。
>
> ⚠️ 社区包旧主版本一旦 EOL 将不再收到安全修复,**生产环境务必锁定版本并跟进升级**(见 [官方版本维护表](https://docs.ansible.com/ansible/latest/reference_appendices/release_and_maintenance.html))。

---

## 2. 📦 安装与验证

```bash
# pip(跨平台,推荐;建议在 venv 中安装,避免污染系统 Python)
python3 -m venv ~/ansible-venv && source ~/ansible-venv/bin/activate
pip install 'ansible==12.*'          # 生产锁定主版本;测试可用 pip install ansible

# RHEL / CentOS / Rocky(需 EPEL)
yum install -y epel-release && yum install -y ansible

# macOS
brew install ansible

# 验证:版本 + 实际生效的配置文件 + 模块搜索路径
ansible --version
# ansible [core 2.18.x]
#   config file = /etc/ansible/ansible.cfg      ← 关键:确认当前到底在读哪份配置
#   configured module search path = ...
#   ansible python module location = ...
#   ansible collection location = ...
#   executable location = /usr/bin/ansible
```

> 💡 被管节点要求:Linux 一般需 **Python 2.7 或 3.x**(具体下限随 `ansible-core` 版本而变,以官方 support matrix 为准)。纯网络设备可用 `ansible_network_os` + `network_cli` 连接,不依赖目标 Python。

---

## 3. ⚙️ 配置文件与优先级(最容易踩坑)

Ansible 配置有四个来源,**从低到高**为:

```
Configuration settings(ansible.cfg / 环境变量)
        < Command-line options(命令行选项)
        < Playbook keywords(play / block / task 关键字)
        < Variables(变量)
        < Direct Assignment(模块直接赋值)
```

而 `ansible.cfg` 文件本身的查找顺序(**找到第一个就用,后面全部忽略**):

| 优先级 | 位置 | 说明 |
| :--- | :--- | :--- |
| 1(最高) | `ANSIBLE_CONFIG` 环境变量指定的路径 | 显式覆盖,CI/多项目场景常用 |
| 2 | `./ansible.cfg`(当前工作目录) | 项目级配置,随项目走 |
| 3 | `~/.ansible.cfg`(家目录,**注意有点号前缀**) | 用户级配置 |
| 4(最低) | `/etc/ansible/ansible.cfg` | 系统级默认 |

```bash
# 查看当前生效的是哪份配置
ansible --version | grep "config file"

# 查看某项配置的最终值与来源
ansible-config dump --only-changed
ansible-config view                  # 打印生效的完整配置

# 临时指定配置(优先级最高)
export ANSIBLE_CONFIG=/srv/ops/ansible.cfg
```

> ⚠️ **三个高频坑**:
> 1. 原清单把家目录配置写成 `~/ansible.cfg`,**正确是 `~/.ansible.cfg`**(隐藏文件,带点)。
> 2. 原清单写 `exoport ANSIBLE_CONFIG=...` 是拼写错误,应为 `export`;且 `ANSIBLE_CONFIG` 是**最高**优先级,不是最后才生效。
> 3. **环境变量 > 配置文件内的同名项**;而命令行 `-u`/`-i` 等选项只覆盖配置,**不覆盖 Playbook 关键字与变量**。想强制覆盖一切,用 `-e 'var=value'`(extra vars 优先级最高)。

### 一份可用的最小 `ansible.cfg`

```ini
[defaults]
inventory          = ./inventory/hosts
remote_user        = ops
host_key_checking  = False          ; 仅测试环境;生产见下方说明
forks              = 20
retry_files_enabled = False
stdout_callback    = yaml            ; 输出更易读,需 ansible-core 内置 callback
interpreter_python = auto_silent

[privilege_escalation]
become             = True
become_method      = sudo
become_user        = root
become_ask_pass    = False

[ssh_connection]
ssh_args = -o ControlMaster=auto -o ControlPersist=60s
pipelining = True                    ; 减少 SSH 往返,显著提速(需目标 sudo 免 requiretty)
```

> ⚠️ `host_key_checking = False` 会关闭 SSH 主机密钥校验,**仅可用于受控测试环境**;生产应预置 `known_hosts` 或用 `ansible -k` + 堡垒机签发密钥。`pipelining = True` 与 `requiretty` 冲突,若 sudo 报「sorry, you must have a tty」,需调整 `/etc/sudoers`。

---

## 4. 📇 Inventory 主机清单

### 4.1 静态 INI 格式

```ini
# inventory/hosts —— 主机名与 IP 均使用文档示例地址
mail.example.com                       # 未分组主机

[web]
web[01:20].example.com                 # 范围简写:web01..web20
192.0.2.5[1:4]                         # 范围简写:192.0.2.51..54

[db]
db-primary.example.com
db-replica.example.com

# 子组(children):把多个组合并成一个父组
[dc-east:children]
web
db

# 组变量(vars):对该组所有主机生效
[dc-east:vars]
ansible_user=ops
ansible_ssh_private_key_file=~/.ssh/ops_ed25519
ntp_server=192.0.2.123
```

### 4.2 更推荐的 YAML + 目录结构

生产建议用 `host_vars/` / `group_vars/` 拆分变量,并让 Inventory **只管拓扑**:

```yaml
# inventory/hosts.yml
all:
  children:
    web:
      hosts:
        web01.example.com:
        web02.example.com:
    db:
      hosts:
        db01.example.com:
```

```text
project/
├── ansible.cfg
├── inventory/
│   ├── hosts.yml
│   ├── group_vars/
│   │   ├── all.yml            # 全局变量
│   │   ├── all/vault.yml      # 加密的敏感变量(ansible-vault)
│   │   └── web.yml
│   └── host_vars/
│       └── db01.example.com.yml
├── roles/
├── site.yml
└── requirements.yml
```

```bash
ansible-inventory -i inventory/hosts.yml --list        # 查看解析后的完整清单(含变量)
ansible-inventory -i inventory/hosts.yml --graph       # 树状看分组
ansible all --list-hosts                              # 只列匹配的主机,不执行任何操作
ansible 'web:!db' --list-hosts                        # 主机模式:在 web 但不在 db
ansible 'web:&dc-east' --list-hosts                   # 交集
```

> 💡 **主机模式(host pattern)** 常用写法:`all` / `*`、`group1:group2`(并集)、`group1:&group2`(交集)、`group1:!group2`(排除)、`~regex`(正则)。含特殊字符时**务必加引号**,否则被 Shell 解释。

---

## 5. ⚡ ad-hoc 临时命令

适合一次性核查与小改动;复杂逻辑一律写 Playbook。

```bash
# 连通性与 facts
ansible all -m ping
ansible all -m setup -a 'filter=ansible_default_ipv4'
ansible all -i localhost, -c local -m ping             # 本机、不走 SSH(注意 localhost 后的逗号)

# 执行命令(默认模块是 command)
ansible web -a 'hostname'
ansible web -m shell -a 'df -h | grep /data'           # 需管道/重定向才用 shell

# 文件分发与回取
ansible web -m copy -a 'src=./nginx.conf dest=/etc/nginx/nginx.conf backup=yes mode=0644'
ansible db  -m fetch -a 'src=/var/log/mysql/error.log dest=./logs/ flat=yes'

# 服务与用户
ansible web -m ansible.builtin.systemd -a 'name=nginx state=restarted enabled=yes' -b
ansible all -m user -a 'name=deploy state=present groups=wheel' -b
```

### 5.1 高频参数速查

| 参数 | 作用 |
| :--- | :--- |
| `-i <INVENTORY>` | 指定清单文件或逗号分隔的主机列表(可多次 `-i` 叠加) |
| `-m <MODULE>` | 模块名,默认 `command` |
| `-a <ARGS>` | 模块参数 |
| `-l <SUBSET>` / `--limit` | **进一步限定主机**,灰度发布利器 |
| `-f <FORKS>` | 并发数,默认 5;生产可调 20~50 |
| `-u <USER>` | 连接用户 |
| `-b` / `--become` | 提权;`--become-method=sudo`、`--become-user=root`、`-K` 询问提权密码 |
| `-k` | 询问 SSH 密码 |
| `-e` / `--extra-vars` | 附加变量,**优先级最高** |
| `-C` / `--check` | 试运行(不真正变更) |
| `-D` / `--diff` | 显示文件/模板差异,常与 `-C` 联用 |
| `-o` | 单行压缩输出 |
| `-v` ~ `-vvvv` | 详细度,`-vvvv` 打开连接调试 |

> ⚠️ **原清单里这一批参数已弃用,不要再抄**:`-s/--sudo`、`-U/--sudo-user`、`-S/--su`、`-R/--su-user`、`--ask-sudo-pass`、`--ask-su-pass`。统一改用 `-b` / `--become-method` / `--become-user` / `-K`。
>
> ⚠️ `become` 解决的是「**连上之后**以谁执行」,与 `ansible_user`(「**用谁连**」)是两个维度,排障时先分清。

---

## 6. 📜 Playbook:从能跑到写对

```yaml
# site.yml —— 一个覆盖核心要素的最小可用示例
- name: 部署并配置 Nginx
  hosts: web
  become: true
  gather_facts: true
  vars:
    nginx_port: 8080
    packages:
      - nginx
      - curl

  tasks:
    - name: 安装软件包(用循环,而非写两遍)
      ansible.builtin.package:
        name: "{{ item }}"
        state: present
      loop: "{{ packages }}"

    - name: 下发模板配置
      ansible.builtin.template:
        src: nginx.conf.j2
        dest: /etc/nginx/nginx.conf
        owner: root
        group: root
        mode: '0644'
        validate: 'nginx -t -c %s'
      notify: reload nginx                 # 仅当本任务 changed 时才触发 handler

    - name: 仅在 RHEL 系执行
      ansible.builtin.debug:
        msg: "当前为 {{ ansible_distribution }}"
      when: ansible_os_family == "RedHat"

    - name: 确保服务已启动并开机自启
      ansible.builtin.service:
        name: nginx
        state: started
        enabled: true

  handlers:
    - name: reload nginx
      ansible.builtin.service:
        name: nginx
        state: reloaded
```

配套模板(Jinja2):

```text
# templates/nginx.conf.j2
worker_processes {{ ansible_processor_vcpus | default(1) }};
listen {{ nginx_port }};
```

### 6.1 上线前的标准动作(必做)

```bash
ansible-playbook -i inventory/hosts.yml site.yml --syntax-check   # 1. 语法
ansible-playbook site.yml --list-hosts                            # 2. 确认影响范围
ansible-playbook site.yml --list-tasks                            # 3. 确认任务清单
ansible-playbook site.yml -C -D --limit web01.example.com         # 4. 单机试运行 + 看 diff
ansible-playbook site.yml --limit web01.example.com               # 5. 灰度单机实跑
ansible-playbook site.yml                                         # 6. 全量
```

> 💡 其它实用开关:`-t <TAG>` / `--skip-tags`(按标签裁剪)、`--start-at-task="任务名"`(断点续跑)、`--step`(逐任务确认)、`--force-handlers`(失败也跑 handler)。
>
> ⚠️ **`--check` 不等于零风险**:依赖 `command`/`shell` 的任务在 check 模式下会被跳过,且部分模块不支持 check;涉及「注册变量 → 条件判断」的链路可能在试运行中表现不同。真正的安全网是 `--limit` 灰度 + 可回滚的配置备份。

### 6.2 保住幂等性的写法

```yaml
# ❌ 每次都 changed,且每次都真的执行一遍
- name: 初始化目录
  ansible.builtin.command: mkdir -p /data/app

# ✅ 用专用模块,天然幂等
- name: 初始化目录
  ansible.builtin.file:
    path: /data/app
    state: directory
    mode: '0755'

# ✅ 不得不用 command 时,显式给出「已达标」判定
- name: 生成初始化标记
  ansible.builtin.command: /opt/app/init.sh
  args:
    creates: /opt/app/.initialized      # 该文件存在则跳过

# ✅ 纯查询类命令不应产生 changed
- name: 读取当前版本
  ansible.builtin.command: /opt/app/current-version
  register: app_ver
  changed_when: false
```

---

## 7. 🧩 常用模块速查(按官方 FQCN)

> 📌 现代 Ansible(2.10+ / Collections)推荐 **FQCN 全限定名** `ansible.builtin.copy` 而非短名 `copy`,可避免同名集合冲突、也让静态检查工具(ansible-lint)可解析。下表 FQCN 前缀统一省略,实际书写请补全。

| 模块 | 用途 | 典型用法 |
| :--- | :--- | :--- |
| `ping` | 连通性 + Python 可用性检查 | `-m ping` |
| `setup` | 采集 facts | `-a 'filter=ansible_default_ipv4'` |
| `command` | 执行命令(**不支持**管道/重定向/变量展开) | `-a 'hostname'` |
| `shell` | 经 shell 执行,支持 `\|`、`&&`、重定向 | `-a 'df -h \| grep /data'` |
| `script` | 把控制端脚本传到目标执行 | `-a '/opt/ops/check.sh'` |
| `copy` | 下发文件;关键参数 `backup=yes` | `src=... dest=... mode=0644` |
| `fetch` | 从目标回取文件(**不支持目录**) | `src=... dest=... flat=yes` |
| `template` | Jinja2 模板下发 | `src=x.j2 dest=... validate=...` |
| `file` | 文件/目录/软链属性 | `path=... state=directory mode=0755` |
| `lineinfile` | 保证某一行存在/替换 | `regexp='^SELINUX=' line='SELINUX=enforcing'` |
| `replace` | 正则批量替换 | `regexp='...' replace='...'` |
| `package` | **跨发行版**通用包管理(优先) | `name=nginx state=present` |
| `dnf` / `yum` / `apt` | 发行版专用包管理 | `name=... state=present` |
| `service` / `systemd` | 服务管理 | `name=nginx state=started enabled=true` |
| `systemd_service` | `systemd` 的现代名(含 `daemon_reload`) | `state=restarted daemon_reload=true` |
| `user` / `group` | 账号与用户组 | `name=deploy state=present` |
| `cron` | 计划任务 | `name="backup" minute="0" hour="2" job="..."` |
| `authorized_key` | 下发 SSH 公钥 | `user=ops key=<公钥内容>`(公钥可用 `lookup` 插件从文件读取) |
| `get_url` | 下载文件(带校验和) | `url=... dest=... checksum=sha256:...` |
| `unarchive` | 解压(可远端直取) | `src=... dest=... remote_src=yes` |
| `debug` / `assert` | 输出变量 / 断言 | `var=result` / `that: ...` |
| `wait_for` | 等端口/文件就绪 | `port=8080 timeout=60` |

> ⚠️ **对原清单的三点修正**:
> 1. `state=installed` / `state=removed` 虽是历史别名,但**规范写法是 `present` / `absent`**;混用会让代码评审与 lint 报错。
> 2. 原清单 `cron` 示例把 `minute=*` 不加引号裸写在 `-a` 里,`*` 会被 **Shell 通配符展开**成当前目录文件名,必须写成 `minute="*"` 或整体加引号。
> 3. 原清单 `lineinfile` 示例把 `SELINUX=disabled` 当作改配置的示范——**生产不建议直接关 SELinux**,应改为 `enforcing`/`permissive` 或用 `selinux` 模块做布尔值/端口标签的精细管理(参见 [⑧ 系统启动、内核与故障恢复](/linux-boot-kernel))。

---

## 8. 🧱 工程化:Roles / Galaxy / Vault / Pull

```bash
# Roles:用标准目录组织可复用内容
ansible-galaxy init roles/nginx
ansible-galaxy collection install -r requirements.yml   # 安装第三方集合(现代写法)
ansible-galaxy role install geerlingguy.nginx -p roles/

# Vault:加密敏感变量(密码、密钥、token)
ansible-vault create group_vars/all/vault.yml
ansible-vault encrypt_string '<your-secret>' --name 'db_password'   # 生成可内联的加密串
ansible-vault edit group_vars/all/vault.yml
ansible-playbook site.yml --ask-vault-pass
ansible-playbook site.yml --vault-password-file ~/.vault_pass  # CI 场景(注意文件权限 600)

# 本地查文档,比搜网页快
ansible-doc -l | grep -i systemd
ansible-doc ansible.builtin.copy
ansible-doc -s ansible.builtin.template
```

```yaml
# site.yml 中引用 Role,并打标签便于裁剪
- name: 基线配置
  hosts: all
  roles:
    - role: nginx
      tags: [web, nginx]
    - role: common
      tags: [baseline]
```

`ansible-pull` 是**拉模式**:被管节点主动从 Git 拉取 Playbook 并执行,适合节点数量巨大、或无法从中心侧主动 SSH 的场景(如云上自动扩缩容):

```bash
ansible-pull -U https://git.example.com/ops/ansible.git \
  -C main -i localhost, -d /opt/ansible-local site.yml
```

> ⚠️ Vault 只能保护**静态文件**,`ansible-playbook -vvv` 仍可能在输出里打印解密后的变量。生产应设 `no_log: true` 于涉及密钥的 task,并管控 CI 日志留存。

---

## 9. ✅ dev / prod 差异与上线基线

| 维度 | 开发 / 测试(dev) | 生产(prod) |
| :--- | :--- | :--- |
| 安装 | 系统 pip / brew,便于快速试 | venv 或执行环境(EE),**锁定 `ansible` 主版本** |
| 配置 | 项目内 `ansible.cfg`,可 `host_key_checking=False` | 配置纳入 Git 评审;预置 `known_hosts`;禁用不安全默认值 |
| 凭据 | `-k` 交互密码可临时用 | SSH 密钥 + 堡垒机;**Vault 托管**,禁明文入库 |
| 执行 | 直接 `ansible-playbook` | `--syntax-check` → `-C -D` → `--limit` 灰度 → 全量 |
| 并发 | 默认 `forks=5` | 按控制节点资源调 20~50,并开 `pipelining` |
| 幂等 | 允许 `shell` 快速验证 | **强制校验二次运行 `changed=0`**,否则视为缺陷 |
| 审计 | 本地执行 | 所有变更走 CI + `ansible-lint` + 代码评审 + 执行日志归档 |
| 回滚 | 重跑修正版 | 配置备份 + `backup=yes` + Role/Playbook 版本化,可快速回退 |

### 变更前三问( Checklist )

- [ ] `ansible --version | grep "config file"` 确认读的是**预期的**那份配置?
- [ ] `--list-hosts` 输出的主机集合,是否与预期一致(没有误伤无关分组)?
- [ ] `-C -D` 试运行的 diff 是否只包含预期变更?
- [ ] 涉及密钥的 task 是否加了 `no_log: true`?
- [ ] 是否有可回滚的备份 / 上一个可用版本的 Role?

---

## 10. 🕳️ 常见坑速查

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| `couldn't resolve module/action 'community.general.xxx'` | 装了 `ansible-core` 但没装对应 Collection | `ansible-galaxy collection install -r requirements.yml` |
| 明明改了 `~/.ansible.cfg` 却不生效 | 当前目录有 `ansible.cfg`,或设了 `ANSIBLE_CONFIG` | `ansible --version` 查实际生效文件;**只用找到的第一份** |
| 首次连接卡在 `Are you sure you want to continue connecting` | host key 校验 | 预置 `known_hosts`;测试环境才临时关校验 |
| `sudo: sorry, you must have a tty to run sudo` | `pipelining` 与 `requiretty` 冲突 | 调整 sudoers 或关 `pipelining` |
| `Missing sudo password` | 提权需密码但未提供 | `-K`,或配置免密 sudo;别用已弃用的 `--ask-sudo-pass` |
| 任务每次都 `changed` | 用了 `command`/`shell`/`script` | 换专用模块,或加 `creates` / `changed_when: false` |
| handler 没执行 | 触发任务未 `changed`,或任务失败中断 | 检查 `--force-handlers`;确认 notify 名称完全一致 |
| `*` 被展开成文件名 | `cron`/模块参数未加引号 | `-a "name=... minute='*' ..."`,整体引号包裹 |
| Jinja2 变量被 YAML 当成字典解析 | 模板变量未加引号 | 以 `{` 开头的值必须整值加引号(如 `msg: "<模板变量>"`) |
| 中文/特殊字符乱码 | 目标 locale 或文件编码 | 统一 UTF-8,模板显式声明 |

---

## 11. 📝 整理说明(对参考资料的修正与补充)

1. **拼写错误**:原清单 `exoport ANSIBLE_CONFIG` → `export ANSIBLE_CONFIG`。
2. **配置文件名**:`~/ansible.cfg` → `~/.ansible.cfg`(家目录是隐藏文件,带点前缀)。
3. **配置优先级重写**:原清单描述混乱,按官方文档明确为 `ANSIBLE_CONFIG` > `./ansible.cfg` > `~/.ansible.cfg` > `/etc/ansible/ansible.cfg`,且**只加载找到的第一份**;另补充「配置 < 命令行选项 < Playbook 关键字 < 变量 < 直接赋值」以及 `-e` 优先级最高。
4. **弃用参数清理**:`-s/--sudo`、`-U/--sudo-user`、`-S/--su`、`-R/--su-user`、`--ask-sudo-pass`、`--ask-su-pass` 全部替换为 `-b` / `--become-method` / `--become-user` / `-K`。
5. **模块名现代化**:改用 FQCN(`ansible.builtin.*`),补充 collections / `ansible-core` 与社区包差异、`ansible-galaxy collection install` 现代写法。
6. **纠正危险示例**:`state=installed/removed` → `present/absent`;`cron` 的 `minute=*` 加引号避免 Shell 展开;`SELINUX=disabled` 改为不建议直接关闭 SELinux。
7. **补齐原清单缺失内容**:无代理架构与幂等性、Playbook 完整语法(vars / loop / when / template / handler)、上线前 `--syntax-check` + `-C -D` + `--limit` 灰度流程、Vault 与 `no_log`、Roles/`ansible-pull`、dev/prod 基线与常见坑表。
8. **隐私脱敏**:主机名、IP 一律使用 `example.com` 与 RFC 5737 文档示例地址(`192.0.2.x`),私钥路径与凭据均为占位示例。

---

## 12. 🔗 参考来源

- [Ansible 备忘清单(原参考)](https://note.maoo.me/docs/ansible)
- [Ansible Community Documentation](https://docs.ansible.com/) · [配置优先级 Precedence rules](https://docs.ansible.com/ansible/latest/reference_appendices/general_precedence.html) · [基本概念](https://docs.ansible.com/ansible/latest/getting_started/basic_concepts.html) · [版本与维护](https://docs.ansible.com/ansible/latest/reference_appendices/release_and_maintenance.html)
- [Working with Inventory](https://docs.ansible.com/ansible/latest/inventory_guide/intro_inventory.html) · [Introduction to ad-hoc commands](https://docs.ansible.com/ansible/latest/command_guide/intro_adhoc.html) · [Playbooks 入门](https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_intro.html)
