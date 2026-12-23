import base64, json, logging, os, re, sqlite3, uuid
from pathlib import Path
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from urllib.error import HTTPError
from cryptography.fernet import Fernet
import ldap, ldap.filter
from contextlib import closing

ROOT = Path(os.environ["STATE_DIRECTORY"])
C = Path(os.environ["CREDENTIALS_DIRECTORY"])
ACCOUNT = os.environ["OV_ACCOUNT"]
if not re.fullmatch("[a-zA-Z0-9_-]+", ACCOUNT):
    raise ValueError("OV_ACCOUNT")
USERS = f"/api/v1/admin/accounts/{ACCOUNT}/users"


class Reject(Exception):
    pass


class Conflict(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def ov(path, key, data=None):
    req = Request(
        "http://127.0.0.1:1933" + path,
        None if data is None else json.dumps(data).encode(),
        {"X-API-Key": key, "Content-Type": "application/json"},
    )
    with build_opener(ProxyHandler({}), NoRedirect()).open(req, timeout=10) as r:
        doc = json.load(r)
    if doc.get("status") != "ok":
        raise Conflict()
    return doc if path == "/health" else doc["result"]


def valid(key, uid, role="user"):
    h = ov("/health", key)
    if (h.get("role"), h.get("account_id"), h.get("user_id")) != (role, ACCOUNT, uid):
        raise Conflict()


def directory(name, password):
    if not password or "\x00" in password:
        raise Reject()
    if not re.fullmatch("[a-z0-9._-]{1,64}", name):
        raise Reject()
    conn = ldap.initialize(os.environ["LDAP_URI"])
    try:
        conn.set_option(ldap.OPT_NETWORK_TIMEOUT, 5)
        conn.set_option(ldap.OPT_TIMEOUT, 6)
        conn.set_option(ldap.OPT_REFERRALS, 0)
        conn.set_option(ldap.OPT_X_TLS_CACERTFILE, os.environ["LDAP_CA"])
        conn.set_option(ldap.OPT_X_TLS_REQUIRE_CERT, ldap.OPT_X_TLS_DEMAND)
        conn.set_option(ldap.OPT_X_TLS_NEWCTX, 0)
        conn.start_tls_s()
        conn.simple_bind_s(
            os.environ["LDAP_BIND_DN"], (C / "bind").read_text().rstrip("\r\n")
        )
        filt = (
            "(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2))(sAMAccountName="
            + ldap.filter.escape_filter_chars(name)
            + "))"
        )
        rows = conn.search_ext_s(
            os.environ["LDAP_BASE_DN"],
            ldap.SCOPE_SUBTREE,
            filt,
            ["objectGUID", "sAMAccountName", "userAccountControl"],
            timeout=6,
            sizelimit=2,
        )
        attrs = [(dn, a) for dn, a in rows if dn]
        if len(attrs) != 1:
            raise Reject()
        dn, a = attrs[0]
        if (
            a["sAMAccountName"][0].decode().lower() != name
            or int(a["userAccountControl"][0]) & 2
        ):
            raise Reject()
        try:
            conn.simple_bind_s(dn, password)
        except ldap.INVALID_CREDENTIALS:
            raise Reject() from None
        return str(uuid.UUID(bytes_le=a["objectGUID"][0]))
    finally:
        conn.unbind_s()


def db():
    con = sqlite3.connect(ROOT / "users.db", timeout=15)
    con.execute("""CREATE TABLE IF NOT EXISTS identity(
      guid TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,uid TEXT NOT NULL UNIQUE,
      token BLOB NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP,disabled INTEGER DEFAULT 0)""")
    return con


def manager():
    return (C / "manager").read_text().strip()


def cipher():
    return Fernet((C / "encryption").read_bytes())


def decrypt(row):
    guid, name, uid, token = row[:4]
    rec = json.loads(cipher().decrypt(token))
    if rec[:3] != [guid, name, uid]:
        raise Conflict()
    return rec[3]


def provision(name, password):
    guid = directory(name, password)
    if name in (".", ".."):
        raise Reject()
    uid = name
    with closing(db()) as con, con:
        con.execute("BEGIN IMMEDIATE")
        rows = con.execute(
            "SELECT * FROM identity WHERE guid=? OR name=? OR uid=?", (guid, name, uid)
        ).fetchall()
        if rows:
            if len(rows) != 1 or rows[0][:3] != (guid, name, uid) or rows[0][-1]:
                raise Conflict()
            key = decrypt(rows[0])
            action = "reuse"
        else:
            try:
                ov(USERS + "/" + uid, manager())
            except HTTPError as e:
                if e.code != 404:
                    raise
            else:
                raise Conflict()
            result = ov(USERS, manager(), {"user_id": uid, "role": "user"})
            key = result["user_key"]
            action = "created"
            valid(key, uid)
            token = cipher().encrypt(json.dumps([guid, name, uid, key]).encode())
            con.execute(
                "INSERT INTO identity(guid,name,uid,token) VALUES(?,?,?,?)",
                (guid, name, uid, token),
            )
    valid(key, uid)
    logging.info("%s %s", action, uid)
    return uid, key


def application(env, start):
    headers = [
        ("Content-Type", "application/json"),
        ("Cache-Control", "private, no-store"),
    ]
    result = []
    try:
        if (
            env["REQUEST_METHOD"] != "GET"
            or env["PATH_INFO"] != "/check"
            or env.get("QUERY_STRING")
        ):
            raise Reject()
        scheme, _, payload = env.get("HTTP_AUTHORIZATION", "").partition(" ")
        if scheme.lower() != "basic" or not payload or len(payload) > 8192:
            raise Reject()
        try:
            name, password = (
                base64.b64decode(payload, validate=True).decode("utf-8").split(":", 1)
            )
        except ValueError:
            raise Reject() from None
        name = name.lower()
        uid, key = provision(name, password)
        result = [dict(user_id=uid, role="user", api_key=key)]
        status = "200 OK"
    except Reject:
        status = "401 Unauthorized"
        headers.append(
            ("WWW-Authenticate", 'Basic realm="OpenViking AD", charset="UTF-8"')
        )
        logging.warning("directory access denied")
    except Conflict:
        logging.warning("mapping or role conflict")
        status = "409 Conflict"
    except Exception as exc:
        logging.error(
            "provisioning failed %s %s", type(exc).__name__, getattr(exc, "code", "")
        )
        status = "503 Service Unavailable"
    start(status, headers)
    return [json.dumps(dict(result=result)).encode()]


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    from waitress import serve

    serve(
        application,
        unix_socket="/run/openviking-ldap/auth.sock",
        unix_socket_perms="660",
        threads=4,
        max_request_body_size=1024,
        expose_tracebacks=False,
    )
