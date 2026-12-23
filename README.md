# openviking-ldap

**让研发人员用 AD 域账号登录 OpenViking Studio，自己领取个人 API Key，供 ov、Codex 和 Claude Code 使用。** 首次登录自动创建普通用户，再次登录取回原来的 Key。管理员无需逐个开户、复制密钥或代用户配置客户端。

适合已经部署 OpenViking、希望保留 API Key 认证的团队。若只需用 LDAP 用户名和密码访问服务，可直接使用[官方 LDAP 模式](https://github.com/volcengine/OpenViking/blob/v0.5.10/docs/zh/guides/04-authentication.md)。

```mermaid
flowchart LR
  A[浏览器] -->|HTTPS| N[Nginx]
  N -->|登录| P[openviking-ldap]
  P -->|StartTLS 验证身份| D[Active Directory]
  P -->|开户和核对身份| O[OpenViking]
  P -->|保存绑定与加密密钥| S[(SQLite)]
  C[Studio 或 ov] -->|个人 Key| N
  N -->|API 请求| O
```

## 部署前准备

以下命令适用于 **Ubuntu 24.04，Bash，root，首次安装**。Nginx、登录服务与 OpenViking 在同一台主机，单实例绑定一个租户。下文域名和目录对象均为虚构示例。

| 准备项 | 要求 |
| --- | --- |
| OpenViking | v0.5.10，`auth_mode=api_key`，本机 `127.0.0.1:1933` 可访问。先[创建租户和租户管理员](https://github.com/volcengine/OpenViking/blob/v0.5.10/docs/zh/api/08-admin.md)，准备该租户的 Admin Key |
| Nginx | 已有独立 HTTPS 站点，工作进程组为 `www-data`。同一域名的 `/studio/`、`/health`、`/api/v1/` 已代理到 OpenViking，保留 X-API-Key |
| Active Directory | 支持 StartTLS，准备颁发 AD 证书的 CA 文件、只读查询账号完整 DN 和密码、允许登录的搜索范围。使用 AD 特有的 sAMAccountName、objectGUID 和 userAccountControl |

## 1. 安装登录服务

```bash
apt-get update
apt-get install -y git curl python3-venv python3-dev build-essential libldap2-dev libsasl2-dev libssl-dev
useradd --system --no-create-home --shell /usr/sbin/nologin ovportal
git clone https://github.com/Dapeng960208/openviking-ldap.git /opt/openviking-ldap
cd /opt/openviking-ldap
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -B test_portal.py
```

末行出现 `PASS` 表示模拟测试通过。后续命令均在这个目录执行。代码和虚拟环境由 root 持有，Nginx 需要能读取 login 目录。

## 2. 配置站点、租户和 AD

先修改下面五项，再一起执行。站点只填主机名和可选端口，不带协议、路径或末尾斜杠。租户 ID 必须与 Admin Key 所属租户一致。搜索范围包含子 OU，建议先用测试 OU。

```bash
SITE='viking.example.org'
ACCOUNT='demo'
LDAP_URI='ldap://ad.example.org'
BIND_DN='CN=lookup,OU=Services,DC=example,DC=org'
BASE_DN='OU=People,DC=example,DC=org'

install -d -m 0755 /etc/openviking-ldap
install -d -m 0700 /etc/openviking-ldap/credentials
# 把源文件名换成实际的 PEM 格式 CA 证书
install -m 0644 ./ad-ca.pem /etc/openviking-ldap/ca.pem

sed -i "s/viking.example.org/$SITE/g; s/demo/$ACCOUNT/g" login/index.html login/app.js
sed "s/viking.example.org/$SITE/g" login.nginx.conf > /etc/nginx/snippets/openviking-ldap.conf
install -m 0644 openviking-ldap.service /etc/systemd/system/
mkdir -p /etc/systemd/system/openviking-ldap.service.d
cat > /etc/systemd/system/openviking-ldap.service.d/site.conf <<EOF
[Service]
Environment="OV_ACCOUNT=$ACCOUNT"
Environment="LDAP_URI=$LDAP_URI"
Environment="LDAP_BIND_DN=$BIND_DN"
Environment="LDAP_BASE_DN=$BASE_DN"
EOF
```

使用 AD 证书覆盖的主机名。服务先连接 `ldap://`，再执行 StartTLS。若 DN 含双引号、百分号或反斜杠，请按 systemd 的转义规则手动检查 site.conf。站点或租户变更时需同步修改前端与代理配置，不要跨租户复用数据库。

## 3. 写入凭据并启动

在交互式终端执行，按提示输入查询密码和租户 Admin Key。服务通过 systemd 的 LoadCredential 读取它们。第三个文件用于加密个人 Key，**已有数据库时切勿重新生成加密密钥**。

```bash
(
  set -eu
  umask 077
  dir=/etc/openviking-ldap/credentials
  for name in bind manager; do
    read -r -s -p "输入 $name（bind 为 AD 查询密码，manager 为租户 Admin Key）: " value
    echo
    test -n "$value"
    printf '%s' "$value" > "$dir/$name"
    unset value
  done
  if [ ! -e "$dir/encryption" ]; then
    test ! -e /var/lib/openviking-ldap/users.db
    .venv/bin/python -c 'from cryptography.fernet import Fernet; import sys; open(sys.argv[1], "xb").write(Fernet.generate_key())' "$dir/encryption"
  fi
)
```

确认上一步没有报错后启动服务。

```bash
systemctl daemon-reload
systemctl enable --now openviking-ldap
systemctl is-active openviking-ldap
curl --unix-socket /run/openviking-ldap/auth.sock -s -o /dev/null -w '%{http_code}\n' http://localhost/check
```

应分别看到 `active` 和 `401`。探测请求未携带凭据，401 表示服务已响应。若刚启动时套接字尚未就绪，稍后重试。

## 4. 接入已有 Nginx 站点

在 `nginx.conf` 的 **http 块**中加一次限流区定义。

```nginx
limit_req_zone $binary_remote_addr zone=ovlogin:10m rate=6r/m;
```

在已有 HTTPS 站点的 **server 块**内加入下面这一行，保留原有 Studio 和 API 代理。不要把 snippets 文件直接放入 http 层自动加载的目录。

```nginx
include /etc/nginx/snippets/openviking-ldap.conf;
```

```bash
nginx -t && systemctl reload nginx
curl -fsS -o /dev/null -w '%{http_code}\n' "https://$SITE/login/"
```

预期为 `200`。请勿记录 Authorization、请求体和密钥响应。多人共用出口时，按实际登录量调整按 IP 限流的阈值。

## 5. 用普通账号验收

1. 浏览器打开 `https://viking.example.org/login/`，换成自己的站点。选择「域账号登录」，输入短用户名和密码，点击「查看个人 API Key」。
2. 在 Studio 管理端确认目标租户只新增一个小写同名的 `user`。关闭弹窗后重新登录，选择「登录并进入 Studio」，核对工作台身份。
3. 在个人终端运行 `ov config`，选择 Custom，填写 HTTPS 站点根地址和刚领取的个人 Key。运行 `ov health` 和 `ov ls viking://resources`，核对身份及可见资料。详见[官方 CLI 入门](https://github.com/volcengine/OpenViking/blob/v0.5.10/docs/zh/getting-started/05-cli-setup.md)。

## 常见问题

| 现象 | 先查什么 |
| --- | --- |
| 登录页 403 或 404 | Nginx 能否读取静态文件，访问地址是否以 `/login/` 结尾，站点域名和端口是否与登录配置一致 |
| 登录返回 401 | 使用短用户名，确认密码、账号启用状态和 AD 搜索范围 |
| 409 | 同名用户已存在、GUID 改变或角色不一致。核实原账号归属，禁止直接接管 |
| 429 | 触发 Nginx 限流，稍后重试 |
| 502 | 检查服务、套接字及 Nginx 工作进程组的访问权限 |
| 503 | 查看 `journalctl -u openviking-ldap -n 50 --no-pager`，检查 CA、查询凭据、租户 Admin Key 和后端连通性 |
| 能取 Key，Studio 未跳转 | 自动连接依赖 v0.5.10 页面结构。使用右上角「手动连接」核对服务地址和身份 |

**运维边界**　分开备份 SQLite 数据库与 encryption 文件。远端开户成功、本地保存失败时需人工处理同名冲突。停用 AD 只会阻止后续目录登录，离职时还应在 OpenViking 侧撤销或轮换旧 Key 并复核资源授权。当前服务不自动同步离职状态或轮换后的密钥。
