# openviking-ldap

给 OpenViking v0.5.10 的 API Key 模式增加独立的 Active Directory 登录入口。基于 AD 的 sAMAccountName、objectGUID 与 userAccountControl，适用于单个租户、单实例。保留 Studio 手动连接入口。此版本从开发记录整理，部署配置均为示例。

## 登录过程

1. 登录页通过 HTTPS 提交域账号。服务先建立校验证书的 StartTLS 连接，再用只读身份查找唯一的启用账号，最后用用户密码绑定。
2. 以小写用户名开户。首次登录前检查同名用户，已有本地用户或 GUID 冲突时拒绝接管。仅创建 user 角色。
3. 使用 SQLite 写事务串行检查映射，Fernet 加密保存个人 Key。返回前用 OpenViking 核对租户、用户和角色。浏览器可查看个人 Key 或连接同源 Studio。

## 接入清单

- Linux、支持 LoadCredential 的 systemd、Python 3.10+、OpenLDAP 开发库、Nginx。预先建立 OpenViking 租户，后端仅在本机 127.0.0.1:1933 提供服务。沿用现有 HTTPS 代理的 Studio、health 与 API 路由。
- 将代码放在示例 unit 的工作目录，在其中执行 `python3 -m venv .venv` 和 `.venv/bin/pip install -r requirements.txt`。创建无登录权限的 ovportal 用户，按实际代理组调整 Group。代码由管理员持有，代理只需要读取 login 静态资源和访问套接字。
- 替换 unit 的 LDAP 配置、CA 和租户。将 login/app.js、login/index.html 和 login.nginx.conf 中的示例站点及 demo 租户同步替换。一个实例绑定一个租户，切换租户使用独立状态目录。
- 在 unit 指定的凭据目录分别提供三个仅管理员可读的文件。bind 保存查询账号口令，manager 保存目标租户的管理员 Key，encryption 保存独立生成的 Fernet 密钥。可用 cryptography.fernet.Fernet.generate_key() 生成并直接写入受限文件。分开备份数据库和密钥。不要提交任何凭据或运行数据。
- 安装 unit 并执行 `systemctl daemon-reload`、`systemctl enable --now openviking-ldap`。按配置注释定义限流区，在专用 HTTPS 虚拟主机引入登录配置，检查 `nginx -t` 后重载。禁止记录授权头、请求体或响应内容。只在可信个人设备保存 Studio 连接。

## 验证和限制

执行 `python -B test_portal.py`（只需 cryptography）和 `node --check login/app.js`。测试模拟目录与 OpenViking，实际使用 SQLite 和 Fernet。联调时先用测试身份验证首次创建、再次登录、普通用户身份及拒绝同名冲突。自动连接依赖 v0.5.10 的 Studio 表单，升级前重新验证，必要时用手动连接。

401 检查目录身份和搜索范围，409 人工核对 GUID、角色和已有账号，503 检查依赖服务、凭据及数据库。远端开户和本地落库无法原子提交，部分失败后须人工核实，切勿自动接管同名用户。单实例事务会等待远端响应，不适合大规模并发开户。

停用 AD 不会主动撤销现有 Key。离职时另行处理 OpenViking 凭据、组权限和客户端连接。轮换 Key 后需由管理员核实并处理旧映射，服务不会自动恢复。
