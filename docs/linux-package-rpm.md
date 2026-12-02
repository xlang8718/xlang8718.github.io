# ⑦ 软件包管理与 RPM 制作

> **本文是 Linux 运维实战系列的第 ⑦ 篇，整理自日常工作笔记，已用专业知识审视并修正错误。** 内容覆盖 yum 仓库搭建、离线依赖搬运、yum/python 依赖修复，以及用 rpmbuild 把源码制作成 RPM 包的完整链路，按"先会用、再会搭、最后会造"的顺序重新组织。📦
>
> 配套阅读：[⑧ 系统启动、内核与故障恢复](/linux-boot-kernel) · [恢复误删除的 /usr 目录](/linux-recovery) · [Docker 故障处理手册](/docker-troubleshooting)

---

## 🎯 一、包管理体系与基础命令

### 1.1 rpm 与 yum 的分工

| 工具 | 定位 | 依赖处理 | 典型场景 |
| :--- | :--- | :--- | :--- |
| `rpm` | 底层包管理器 | **不自动解决依赖** | 离线重装、校验文件归属、救援模式修复 |
| `yum` | 基于 rpm 的前端 | 自动解决 | 日常安装、升级、批量部署 |
| `dnf` | yum 的下一代（RHEL8+） | 自动解决 | 新发行版默认 |
| `createrepo` | 为一批 rpm 生成 `repodata/` | — | 自建内网仓库 |
| `reposync` | 把远端仓库同步到本地 | — | 搭建内网镜像站 |

> 💡 **yum 能装 rpm，rpm 不认识 yum 仓库**。救援模式下没有 yum 时用 `rpm -ivh` 手工重装。

### 1.2 repo 配置核心参数

`/etc/yum.repos.d/*.repo` 中每个仓库由 `[repo_id]` 段落构成：

| 参数 | 含义 | 常用值与注意 |
| :--- | :--- | :--- |
| `[repo_id]` | 仓库唯一标识 | 方括号内，不含空格 |
| `name` | 仓库描述 | 支持 `$releasever`、`$basearch` 变量 |
| `baseurl` | 仓库地址 | 支持 `http(s)://`、`ftp://`、`file://`；**`file://` 后是三个斜杠** |
| `enabled` | 是否启用 | `1`/`0`；拼写是 `enabled`，不是 `enable` |
| `gpgcheck` | 是否校验签名 | `1` 需配 `gpgkey`；自建仓库常用 `0` |
| `gpgkey` | 签名公钥 | 建议与 `baseurl` 同源，避免跨网依赖 |
| `exclude` | 排除指定包 | 如 `exclude=kernel*` 防止误升级内核 |
| `priority` | 仓库优先级 | 需 `yum-plugin-priorities`，数字越小越高 |

> ⚠️ **易错点**：`baseurl=file:////tmp/local-yum`（四个斜杠）会被解析成"主机名为空"，报 `Cannot retrieve repository metadata`。正确写法是 `file:///tmp/local-yum`。

### 1.3 rpm 命令速查

```bash
# 安装 / 升级 / 卸载
rpm -ivh pkg.rpm          # 安装（-v 详细 -h 进度条）
rpm -Uvh pkg.rpm          # 升级（不存在则安装）
rpm -ev <包名>            # 卸载

# 查询：已安装包不加 -p，未安装的 rpm 文件加 -p
rpm -qa                   # 列出所有已安装包
rpm -qi <包名>            # 详情；-ql 文件 -qc 配置 -qd 文档
rpm -qf /path/to/file     # 查文件属于哪个包
rpm -qpi pkg.rpm          # 未安装包信息；-qpl 文件列表 -qpR 依赖

# 依赖与校验
rpm -qR <包名>                 # 已安装包的依赖
rpm -q --whatprovides <能力>   # 谁提供该能力
rpm -V <包名>                  # 校验单包；rpm -qaV 校验所有包
```

| 场景 | 命令 | 说明 |
| :--- | :--- | :--- |
| 查命令属于哪个包 | `rpm -qf $(which iostat)` | 输出如 `sysstat-10.1.5-19.el7.x86_64` |
| 查包依赖 | `rpm -qpR vsftpd.rpm` | 列出 `libc.so.6`、`config(...)` 等 |
| 查文件丢失 | `rpm -V <包名>` | `missing` 表示文件被删，`5` 表示 MD5 变化 |
| 忽略依赖强装 | `rpm -ivh --nodeps --force pkg.rpm` | ⚠️ 仅救援场景使用 |

---

## 🎯 二、搭建本地 yum 源

### 2.1 用 ISO 镜像做本地源（最快路径）

适合单机离线安装依赖，ISO 挂载后 `repodata/` 就在挂载点根目录。

```bash
mount /dev/cdrom /media
# 或：mount -o loop /path/to/CentOS-7-x86_64-DVD.iso /media

# 新建本地 repo（不要覆盖系统自带的 CentOS-Base.repo）
cat > /etc/yum.repos.d/CentOS-Media.repo <<'EOF'
[c7-media]
name=CentOS-$releasever - Media
baseurl=file:///media
gpgcheck=1
enabled=1
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-CentOS-7
EOF

yum clean all && yum repolist

# 仅本次操作临时启用该源
yum --disablerepo='*' --enablerepo=c7-media install <软件包>
```

> ⚠️ 原笔记把 ISO 挂到 `/media`，却把 `baseurl` 写成 `file:///media/CentOS/`、`file:///media/cdrom/`，三行路径与实际挂载点都对不上。已统一为 `file:///media`；同时把临时启用语法 `--disablerepo=\*` 规范为 `--disablerepo='*'`。

### 2.2 内网镜像站（httpd + reposync + createrepo）

适合多台机器共享仓库。先在能联网的测试机同步，再用 Web 服务发布。

```bash
# 1) 安装工具并建目录
yum install -y httpd yum-utils createrepo
systemctl enable --now httpd
mkdir -p /data/website/centos/7/{base7,updates7,extras7} /data/website/epel

# 2) 配置上游源（/etc/yum.repos.d/CentOS-Base.repo）
# baseurl 指向可达的上游镜像，示例用占位域名：
# [base7]
# name=CentOS-7 - Base
# baseurl=https://<上游镜像>/centos/7/os/x86_64/
# gpgcheck=1
# gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-CentOS-7
yum repolist

# 3) 同步到本地（--n 只取最新包）
reposync -n --repoid=base7 --repoid=updates7 --repoid=extras7 -p /data/website/centos/7
reposync -n --repoid=epel7 -p /data/website/epel

# 4) 生成索引元数据
for r in base7 updates7 extras7; do
    createrepo -po /data/website/centos/7/$r /data/website/centos/7/$r
done
createrepo -po /data/website/epel/epel7 /data/website/epel/epel7
```

发布目录给 httpd（`/etc/httpd/conf.d/mirror.conf`）：

```text
Alias /centos /data/website/centos
Alias /epel   /data/website/epel
<Directory /data/website>
    Options Indexes FollowSymLinks
    AllowOverride None
    Require all granted
    IndexOptions Charset=UTF-8
</Directory>
```

```bash
mv /etc/httpd/conf.d/welcome.conf /etc/httpd/conf.d/welcome.conf.bak 2>/dev/null || true
systemctl restart httpd

# 客户端 repo 示例（IP 已脱敏）
cat > /etc/yum.repos.d/internal.repo <<'EOF'
[base]
name=Internal CentOS-$releasever - Base
baseurl=http://<镜像服务器IP>/centos/$releasever/base7
gpgcheck=1
gpgkey=http://<镜像服务器IP>/centos/RPM-GPG-KEY-CentOS-7

[epel]
name=Internal EPEL
baseurl=http://<镜像服务器IP>/epel/epel7
gpgcheck=0
enabled=1
EOF
```

### 2.3 createrepo 参数速查

| 参数 | 含义 |
| :--- | :--- |
| `-u, --baseurl <url>` | 指定写入元数据的 Base URL |
| `-o, --outputdir <dir>` | 指定元数据输出目录 |
| `-x, --excludes <pkgs>` | 生成元数据时排除指定包 |
| `-i, --pkglist <file>` | 只把清单文件中的包纳入元数据 |
| `-n, --includepkg` | 命令行直接指定纳入的包（URL 或本地路径） |
| `-q, --quiet` / `-v, --verbose` | 静默 / 详细模式 |
| `-g, --groupfile <file>` | 指定 `comps.xml`，`yum groupinstall` 依赖它 |
| `-c, --cachedir <path>` | 校验和缓存目录，重复执行时显著提速 |
| `--update` | 增量更新已有元数据，比全量重建快得多 |
| `-p, --pretty` / `-d, --database` | 格式化 XML / 用 SQLite 存元数据（默认） |

> 💡 首次用 `createrepo -po`，后续只增不减时用 `createrepo --update`，避免每次全量扫描。

### 2.4 定时同步脚本

```bash
#!/bin/bash
# /data/update.sh —— 每天自动同步内网镜像站
set -u
sync_repo() {
    local repoid=$1 dest=$2
    echo "[$(date '+%F %T')] 开始同步 $repoid"
    if reposync -n --repoid="$repoid" -p "$dest"; then
        createrepo --update "$dest/$repoid"
        echo "[$(date '+%F %T')] $repoid 同步完成"
    else
        echo "[$(date '+%F %T')] $repoid 同步失败" >&2
    fi
}
sync_repo base7    /data/website/centos/7
sync_repo updates7 /data/website/centos/7
sync_repo extras7  /data/website/centos/7
sync_repo epel7    /data/website/epel
```

```bash
chmod +x /data/update.sh
crontab -e
# 每天 06:00 同步
0 6 * * * /data/update.sh >> /var/log/repo-sync.log 2>&1
```

> ⚠️ `reposync` 失败不要执行 `createrepo --update`，否则可能把不完整目录写进元数据；脚本里已用 `if` 判断返回值。

---

## 🎯 三、离线部署与依赖搬运

### 3.1 yumdownloader 批量下载依赖

目标机器不能联网时，在联网机把包和依赖一次性拉回来。
```bash
yum install -y yum-utils
mkdir -p /tmp/local-yum/Packages

# --resolve 自动下载全部依赖，--destdir 指定存放目录
yumdownloader --resolve --destdir /tmp/local-yum/Packages ansible
yumdownloader --resolve --destdir /tmp/local-yum/Packages createrepo
```

### 3.2 制作可离线安装的仓库

```bash
# 联网机：打包
cd /tmp/local-yum && tar -zcf ansible-offline.tar.gz Packages

# 离线机：解包 + 生成索引 + 配置 repo
mkdir -p /tmp/local-yum && cd /tmp/local-yum && tar -zxf ansible-offline.tar.gz
createrepo /tmp/local-yum

cat > /etc/yum.repos.d/ansible.repo <<'EOF'
[ansible]
name=Local Ansible Repository
baseurl=file:///tmp/local-yum
gpgcheck=0
enabled=1
EOF
yum clean all && yum repolist && yum install -y ansible
```

| 步骤 | 联网机 | 离线机 | 关键点 |
| :--- | :--- | :--- | :--- |
| 1 | `yumdownloader --resolve` | — | 依赖必须一起下载 |
| 2 | `tar` 打包 | `tar` 解包 | 保持 `Packages/` 结构 |
| 3 | — | `createrepo` | 生成 `repodata/` |
| 4 | — | 写 `.repo` | `file:///` 三个斜杠 |
| 5 | — | `yum clean all && yum repolist` | 验证仓库可见 |

### 3.3 dev / prod 建议

| 配置项 | 开发环境 (dev) | 生产环境 (prod) |
| :--- | :--- | :--- |
| 仓库来源 | 直接用公网源，图快 | 只用内网镜像站，禁止直连外网 |
| `gpgcheck` | 可设 `0` | 必须 `1`，并内部分发公钥 |
| 仓库优先级 | 默认即可 | 用 `priority` 固定，防止测试包串入生产 |
| 内核升级 | 随意尝鲜 | `exclude=kernel*` 锁定，升级走变更流程 |
| 离线介质 | 临时 `/tmp` | 校验 SHA256 后归档到受控目录 |
| 同步任务 | 手动触发 | 定时同步 + 失败告警 + 保留多份历史 |

---

## 🎯 四、yum 依赖故障修复

### 4.1 故障根因

CentOS/RHEL 7 的 `yum` 本质是 **Python 2 脚本**。一旦误装 Python 3 并把默认 `python` 指向 py3，或卸载/重装 python2，yum 立即报 `No module named yum`、`xxx not found`，进而牵连 `rpm`、`subscription-manager` 插件。

> ⚠️ **高风险操作**：以下是"系统已被搞坏"后的补救手段，会强制卸载 python/yum RPM 包。**操作前务必整盘备份或打快照**，不要在日常环境模仿。

### 4.2 修复流程

```bash
# 1) 卸载被破坏的 python / yum（--allmatches --nodeps 会忽略依赖）
rpm -qa | grep python | xargs rpm -ev --allmatches --nodeps
whereis python | xargs rm -frv
rpm -qa | grep yum | xargs rpm -ev --allmatches --nodeps
whereis yum | xargs rm -frv

# 2) 从与系统一致的上游源下载同版本 RPM（版本号为占位，须匹配系统小版本）
mkdir -p ~/yum-repair && cd ~/yum-repair
# 关键包：python-2.7.5-*、python-libs、python-iniparse、python-urlgrabber、
#         python-pycurl、rpm-python、yum-3.4.3-*、yum-metadata-parser、
#         yum-plugin-fastestmirror、subscription-manager、python-six

# 3) 一次性强制重装，验证 yum 恢复
rpm -ivh --force --nodeps ./*
yum clean all && yum repolist
```

> ⚠️ 原笔记环境是 **CentOS 7.9**，却用 `mount -o loop xx.iso /mnt/rhel6.8` 挂载 RHEL 6.8 镜像取包——跨大版本混用 RPM 会引发更严重的 ABI 冲突。修复必须用**同发行版、同小版本**的安装介质或源。

### 4.3 插件报错与签名问题

yum 能跑起来后，常见残留报错：

```text
Plugin "product-id" can't be imported
Plugin "search-disabled-repos" can't be imported
Plugin "subscription-manager" can't be imported
```

| 现象 | 根因 | 处理 |
| :--- | :--- | :--- |
| 插件无法导入 | `python-six` 版本不对，或第三方 `six.pyc` 抢先加载 | `yum update python-six`；用 `strace` 定位冲突文件 |
| 源签名校验失败 | 缺少 `pygpgme` 或公钥未导入 | `yum install pygpgme`；`rpm --import <公钥>` |
| 临时绕过（不推荐） | 签名失败又急需装包 | `yum --nogpgcheck install <包>`，**仅限临时** |

```bash
# 定位 yum 到底加载了哪个 six.py / six.pyc
strace -ttTvf -o /tmp/yum.strace -s 512 yum repolist
grep -i six /tmp/yum.strace
yum reinstall python-six subscription-manager
```

| 检查项 | 说明 |
| :--- | :--- |
| Python 版本 | `yum` 脚本头部是 `#!/usr/bin/python`，必须指向 py2 |
| `alternatives` | 不要 `ln -sf python3 /usr/bin/python`，会立刻弄坏 yum |
| 备份 | `rpm -qa > /tmp/rpm.bak` 留底便于回滚 |
| 验证顺序 | 先 `rpm -q python yum`，再 `yum repolist`，最后 `yum update` |
| 签名校验 | 修好后恢复 `gpgcheck=1`，不要长期关闭 |

---

## 🎯 五、用 rpmbuild 制作 RPM 包

### 5.1 环境与目录结构

```bash
yum install -y rpm-build rpmdevtools
rpmdev-setuptree    # 生成标准构建目录（普通用户下执行，不要用 root）

# rpmbuild/
# ├── BUILD/       # 解压和编译的工作区
# ├── BUILDROOT/   # 模拟安装根目录（%install 阶段）
# ├── RPMS/        # 生成的二进制 rpm
# ├── SOURCES/     # 源码 tar.gz、补丁
# ├── SPECS/       # spec 文件
# └── SRPMS/       # 生成的源码 rpm
```

> ⚠️ 以 root 构建会在 `%{buildroot}` 误装文件到真实系统。建议建普通构建用户：`useradd -s /sbin/nologin mockbuild`，配合 `mock` 在隔离环境构建。

### 5.2 spec 文件关键字段

```text
Name:           nginx
Version:        1.24.0
Release:        1%{?dist}
Summary:        High performance web server
License:        BSD-2-Clause
Source0:        nginx-%{version}.tar.gz
BuildRequires:  gcc, make, pcre-devel, zlib-devel, openssl-devel
Requires:       pcre, zlib, openssl

%description
A high-performance HTTP server and reverse proxy.

%prep
%setup -q

%build
./configure --prefix=/usr/local/nginx
make %{?_smp_mflags}

%install
make install DESTDIR=%{buildroot}

%files
/usr/local/nginx/

%changelog
* Mon Dec 02 2026 Maintainer <admin@example.com> - 1.24.0-1 - Initial build
```

| 阶段 | 宏/段落 | 作用 |
| :--- | :--- | :--- |
| 准备 | `%prep` + `%setup` | 解压 `Source0` 到 `BUILD/`，打补丁 |
| 编译 | `%build` | 执行 `configure`、`make` |
| 安装 | `%install` | 用 `DESTDIR=%{buildroot}` 装入模拟根 |
| 文件清单 | `%files` | 声明包内文件，漏写会导致文件未打包 |
| 脚本钩子 | `%pre`/`%post`/`%preun`/`%postun` | 安装前后执行，如创建用户、注册服务 |
| 依赖 | `BuildRequires`/`Requires` | 构建期/运行期依赖 |

### 5.3 从 src.rpm 重建现成包

适合给官方源码包改版本、打补丁后重编。
```bash
yum -y install gcc make expat-devel pam-devel systemd-devel
rpm -ivh polkit-0.112-26.el7_9.1.src.rpm   # 自动把 spec 放到 SPECS/、源码放到 SOURCES/
cd ~/rpmbuild

vi SPECS/polkit.spec        # 修改 Version / Release，如 Release: 27.el7
rpmbuild -ba SPECS/polkit.spec

ls RPMS/x86_64/             # 二进制 rpm
ls SRPMS/                   # 源码 rpm
```

### 5.4 从源码 tar.gz 制作

```bash
cp nginx-1.24.0.tar.gz ~/rpmbuild/SOURCES/
vi ~/rpmbuild/SPECS/nginx.spec       # 见 5.2 示例
rpmspec -P ~/rpmbuild/SPECS/nginx.spec > /dev/null   # 检查 spec 语法
cd ~/rpmbuild && rpmbuild -ba SPECS/nginx.spec
```

| 命令 | 产出 | 说明 |
| :--- | :--- | :--- |
| `rpmbuild -bp spec` | 仅解压打补丁 | 调试 `%prep` |
| `rpmbuild -bc spec` | 到编译结束 | 调试 `%build` |
| `rpmbuild -bi spec` | 到安装结束 | 调试 `%install` |
| `rpmbuild -bb spec` | 只生成二进制 rpm | 日常最常用 |
| `rpmbuild -bs spec` | 只生成源码 rpm | 交付源码 |
| `rpmbuild -ba spec` | 二进制 + 源码都生成 | 完整发布 |

> 💡 构建报 `error: Failed build dependencies` 时，按提示装 `BuildRequires`；装完再跑一次即可，不必从头清理。

---

## 🎯 六、常见坑与复盘

| 坑 | 后果 | 规避 |
| :--- | :--- | :--- |
| `file://` 写四个斜杠 | yum 找不到仓库 | 固定写 `file:///path` |
| `enable=1` 拼写错误 | 仓库不生效 | 用 `enabled=1` |
| 改默认 `python` 指向 py3 | yum 全面崩溃 | 保持 `/usr/bin/python` 为 py2 |
| 跨版本混用 RPM 修 yum | ABI 冲突、系统更坏 | 严格同发行版同小版本 |
| root 直接 rpmbuild | 污染真实系统目录 | 普通用户 + `mock` 隔离 |
| `%files` 漏写路径 | 文件没进包 | 用 `find %{buildroot}` 核对 |
| 签名校验长期关闭 | 供应链风险 | 修复后恢复 `gpgcheck=1` |

---

## 📝 整理说明

原文为日常随手笔记，存在路径、拼写与版本不一致问题，整理时逐条修正：

1. **修正 `file://` 路径**：离线仓库 `baseurl=file:////tmp/local-yum`（四个斜杠）改为 `file:///tmp/local-yum`（三个斜杠），否则 yum 无法解析本地路径。
2. **修正 `enable` 拼写**：笔记中 repo 段落写成 `enable=1`，yum 实际只识别 `enabled`，统一改为 `enabled=1`。
3. **修正 ISO 源路径错配**：原笔记挂载到 `/media` 却配置 `file:///media/CentOS/`、`file:///media/cdrom/`，统一为 `file:///media`；临时启用语法 `--disablerepo=\*` 规范为 `--disablerepo='*'`。
4. **修正修复 yum 时的版本混用**：原文以 CentOS 7.9 环境挂载 RHEL 6.8 镜像取包，已改为强调"必须同发行版、同小版本"，并删掉易误导的固定挂载点。
5. **修正 SELinux 配置拼写**：原文 `SELINUX=disable` 改为合法值 `SELINUX=disabled`（本篇仅提示，详见第 ⑧ 篇）。
6. **统一构建流程**：原笔记以 root 执行 `rpmbuild` 且目录层级混乱，改为 `rpmdev-setuptree` 标准目录 + 普通用户构建，并补充 `%install` 必须用 `DESTDIR=%{buildroot}`。
7. **脱敏处理**：内网镜像 IP、FTP 账号密码、联系邮箱等替换为 `<镜像服务器IP>`、`admin@example.com` 等占位示例。
8. **去重与结构重组**：合并三份 yum 源笔记中重复的 `reposync`/`createrepo`/`repolist` 内容，删除 `[TOC]`、外链截图与广告段落，按"基础 → 搭源 → 离线 → 修复 → 制包"重排。
