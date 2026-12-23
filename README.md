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

## 部署方式 · EL8 / EL9

OpenViking v0.5.10 容器、Nginx 和登录服务位于同一台主机。**Podman 运行 OpenViking，systemd 单独运行 Python 登录服务**。Nginx 直接提供登录页，把登录请求交给 Waitress 的 Unix 套接字，Studio 和 API 继续走现有代理。无需修改 OpenViking 镜像。

以下为单租户首次安装，使用 root 和 Bash。示例域名、目录对象、租户和文件路径均为通用示例。已有实例升级前先备份数据库、配套加密密钥、配置和页面，不要重做初始化。

| 需要准备 | 如何确认 |
| --- | --- |
| OpenViking | 容器已运行，端口映射为 `127.0.0.1:1933:1933`，启用 `api_key`。准备[目标租户的 Admin Key](https://github.com/volcengine/OpenViking/blob/v0.5.10/docs/zh/api/08-admin.md) |
| Nginx | 已有 HTTPS 站点，worker 使用 nginx 组。同源代理 `/studio/`、`/health` 和 `/api/v1/`，保留 X-API-Key |
| Active Directory | 支持 StartTLS，准备 CA 证书、只读查询账号 DN 和密码、允许登录的搜索基准 DN。使用 sAMAccountName、objectGUID 和 userAccountControl |

```bash
cat /etc/redhat-release
systemctl --version | head -1
podman ps --format '{{.Names}} {{.Ports}}'
curl -fsS http://127.0.0.1:1933/health
```

原部署使用 Podman Quadlet 和 systemd 的 LoadCredential。EL8 兼容步骤假定已有可用的 OpenViking 后端，不要求旧版 Podman 支持 Quadlet。

## 1. 准备 Python 3.9 和离线依赖

在同一版本、同一架构的联网 EL 准备机执行。目标机需要相应系统包，可使用内部 RPM 源。不要替换系统默认 Python。

```bash
dnf install -y git gcc openldap-devel cyrus-sasl-devel openssl-devel
case "$(rpm -E '%{rhel}')" in
  8) dnf install -y python39 python39-devel python39-pip ;;
  9) dnf install -y python3 python3-devel python3-pip ;;
esac
git clone https://github.com/Dapeng960208/openviking-ldap.git
cd openviking-ldap
python3.9 -m pip wheel --wheel-dir wheels --only-binary=cryptography \
    'python-ldap==3.4.7' cryptography 'waitress==3.0.2'
echo 'c56d67fd6e87c2ee598b76abdd4e96cfad1f24cacdea5078d382b1f9d7b5ed2e  wheels/waitress-3.0.2-py3-none-any.whl' | sha256sum -c -
sha256sum wheels/*.whl > wheels.sha256
```

EL8 需要提供 Python 3.9 的 AppStream。若旧 pip 不能识别新 wheel，在准备机的 Python 3.9 临时虚拟环境更新 pip 后再打包。将源码、wheels 和校验清单一起传到目标机，以下命令均在目标机源码目录执行。联网部署可以在同一台机器完成。

## 2. 安装服务文件

```bash
dnf install -y nginx openldap cyrus-sasl-lib
case "$(rpm -E '%{rhel}')" in
  8) dnf install -y python39 python39-pip ;;
  9) dnf install -y python3 python3-pip ;;
esac
(
  set -eu
  sha256sum -c wheels.sha256
  id ovportal >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /sbin/nologin ovportal
  app=/opt/openviking-ldap
  install -d -m 0755 "$app" /var/www/openviking-ldap /etc/openviking-ldap /etc/nginx/snippets
  install -m 0644 portal.py test_portal.py "$app/"
  install -m 0644 wheels/waitress-3.0.2-py3-none-any.whl "$app/waitress.whl"
  python3.9 -m pip install --no-index --find-links=wheels --target "$app/vendor" python-ldap cryptography
  cd "$app"
  export PYTHONPATH="$app/waitress.whl:$app/vendor"
  python3.9 -Bs -c 'import ldap, cryptography, waitress; print(ldap.__version__, cryptography.__version__)'
  python3.9 -Bs test_portal.py
)
```

应看到依赖版本和 `PASS`。测试使用模拟目录和 API。与原部署一致，Waitress 直接从 wheel 加载。其他依赖装到应用自己的 vendor 目录，避免覆盖系统包。服务用 `ovportal:nginx` 运行，systemd 管理数据库目录和套接字目录。

## 3. 配置站点和 AD

在同一个 Bash 会话修改并执行下面的配置。SITE 只填域名和可选端口，ACCOUNT 使用已有租户 ID。先用测试 OU 验证，搜索范围包含子 OU。将 AD 的 PEM 格式 CA 证书放到当前目录，命名为 ad-ca.pem。

```bash
SITE='viking.example.org'
ACCOUNT='demo'
LDAP_URI='ldap://ad.example.org'
BIND_DN='CN=lookup,OU=Services,DC=example,DC=org'
BASE_DN='OU=People,DC=example,DC=org'

install -m 0644 ad-ca.pem /etc/openviking-ldap/ca.pem
cat > /etc/openviking-ldap/site.env <<EOF
OV_ACCOUNT=$ACCOUNT
LDAP_URI=$LDAP_URI
LDAP_CA=/etc/openviking-ldap/ca.pem
LDAP_BIND_DN="$BIND_DN"
LDAP_BASE_DN="$BASE_DN"
EOF
for file in index.html app.js; do
  sed "s/viking[.]example[.]org/$SITE/g; s/demo/$ACCOUNT/g" "login/$file" > "/var/www/openviking-ldap/$file"
done
chmod 0644 /var/www/openviking-ldap/{index.html,app.js}
sed "s/viking[.]example[.]org/$SITE/g" login.nginx.conf > /etc/nginx/snippets/openviking-ldap.conf
restorecon -RF /var/www/openviking-ldap /etc/nginx/snippets
```

使用证书覆盖的 AD 主机名。服务连接 `ldap://` 后主动执行 StartTLS。DN 含特殊转义字符时检查 site.env。更换域名需同步重新生成页面和 Nginx 片段，不要跨租户复用数据库。

## 4. 创建凭据并安装 systemd 单元

在交互式终端逐项输入，密码和 Key 不写入命令行。以下步骤只用于首次安装，已有凭据目录或数据库时停止。恢复数据必须同时恢复原 encryption 文件。

```bash
(
  set -eu
  umask 077
  dir=/etc/openviking-ldap/credentials
  test ! -e /var/lib/openviking-ldap/users.db
  mkdir -m 0700 "$dir"
  for name in bind manager; do
    read -r -s -p "输入 $name（bind 为 AD 查询密码，manager 为租户 Admin Key）: " value
    echo
    test -n "$value"
    printf '%s' "$value" > "$dir/$name"
    unset value
  done
  PYTHONPATH=/opt/openviking-ldap/vendor python3.9 -Bs -c 'from cryptography.fernet import Fernet; import sys; open(sys.argv[1], "xb").write(Fernet.generate_key())' "$dir/encryption"
)
```

确认三份文件已创建，再安装单元。EL9 通常支持 [LoadCredential](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredential=)，由 systemd 在运行时提供凭据。EL8 常见的 systemd 239 采用兼容配置，仅向专用 ovportal 组开放读取权限，不能把 nginx 用户加入这个组。

```bash
(
  set -eu
  unit=/etc/systemd/system/openviking-ldap.service
  dir=/etc/openviking-ldap/credentials
  for name in bind manager encryption; do test -s "$dir/$name"; done
  if [ "$(systemctl --version | awk 'NR==1 {print $2}')" -ge 247 ]; then
    install -m 0644 openviking-ldap.service "$unit"
  else
    chgrp ovportal "$dir" "$dir"/{bind,manager,encryption}
    chmod 0750 "$dir"
    chmod 0640 "$dir"/{bind,manager,encryption}
    sed -e '/^LoadCredential=/d' \
        -e '/^Group=nginx/a SupplementaryGroups=ovportal' \
        -e '/^Group=nginx/a Environment=CREDENTIALS_DIRECTORY=/etc/openviking-ldap/credentials' \
        -e '/^Group=nginx/a Environment=STATE_DIRECTORY=/var/lib/openviking-ldap' \
        openviking-ldap.service > "$unit"
    chmod 0644 "$unit"
  fi
  systemd-analyze verify "$unit"
  systemctl daemon-reload
  systemctl enable --now openviking-ldap
)
systemctl is-active openviking-ldap
curl --unix-socket /run/openviking-ldap/auth.sock -sS -o /dev/null -w '%{http_code}\n' http://localhost/check
```

预期为 `active` 和 `401`。探测没有发送凭据，401 表示服务已响应。若使用独立数据盘，将挂载点设置在 `/var/lib/openviking-ldap`，先挂载再初始化，并在单元的 [Unit] 段加入 `RequiresMountsFor=/var/lib/openviking-ldap` 和 `ConditionPathIsMountPoint=/var/lib/openviking-ldap`，避免挂载失败时创建空库。

## 5. 接入已有 Nginx HTTPS 站点

在 `http` 块内定义一次限流区。EL 默认配置可将以下一行放入 `/etc/nginx/conf.d/ov-login-zone.conf`。

```nginx
limit_req_zone $binary_remote_addr zone=ov_login:1m rate=10r/m;
```

在现有的 HTTPS `server` 块内引入登录入口，保留原有 Studio 和 API 路由。如果根路径已被占用，省略重定向那一行。

```nginx
include /etc/nginx/snippets/openviking-ldap.conf;
location = / { return 302 /login/; }
```

```bash
nginx -t && systemctl reload nginx
curl -fsS -o /dev/null -w '%{http_code}\n' "https://$SITE/login/"
```

预期为 `200`。不记录 Authorization、请求体和密钥响应。SELinux Enforcing 下若出现 403 或 502，检查 `ausearch -m AVC -ts recent`、静态文件标签和套接字访问策略，按实际拒绝项处理，保持 SELinux 开启。

## 6. 用普通账号验收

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

## 许可证

本项目采用 [MIT License](LICENSE)。OpenViking 和其他第三方依赖各自遵循其上游许可证。
