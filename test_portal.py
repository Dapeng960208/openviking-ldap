import os, tempfile, io, json, concurrent.futures, uuid
from pathlib import Path

with tempfile.TemporaryDirectory() as tmp:
    os.environ["CREDENTIALS_DIRECTORY"] = tmp
    os.environ.update(
        STATE_DIRECTORY=tmp,
        OV_ACCOUNT="demo",
        LDAP_URI="ldap://ad.example.org",
        LDAP_CA="ca.pem",
        LDAP_BIND_DN="CN=lookup,DC=example,DC=org",
        LDAP_BASE_DN="OU=People,DC=example,DC=org",
    )
    # The directory double only needs the python-ldap interface.
    import sys
    from unittest.mock import MagicMock

    ldap = MagicMock()
    ldap.INVALID_CREDENTIALS = type("InvalidCredentials", (Exception,), {})
    ldap.filter.escape_filter_chars = lambda name: name
    sys.modules.update({"ldap": ldap, "ldap.filter": ldap.filter})
    import portal as p

    p.ROOT = p.C
    (p.C / "manager").write_text("fake")
    (p.C / "encryption").write_bytes(p.Fernet.generate_key())
    (p.C / "bind").write_text("lookup")
    ids = {u: uuid.uuid4() for u in ("one", "two", "local", "disabled")}

    class Directory:
        def set_option(self, *args):
            pass

        def start_tls_s(self):
            self.tls = True

        def simple_bind_s(self, dn, password):
            assert self.tls
            if password == "lookup" and "CN=lookup" in dn:
                self.bound = True
            elif dn != self.dn or password != "p:测试":
                raise p.ldap.INVALID_CREDENTIALS()

        def search_ext_s(self, base, scope, f, *args, **kwargs):
            assert (
                self.bound
                and base == "OU=People,DC=example,DC=org"
                and scope == p.ldap.SCOPE_SUBTREE
            )
            name = f.split("sAMAccountName=")[1].split(")")[0]
            if name not in ids:
                return []
            self.dn = "CN=" + name + "," + base
            return [
                (
                    self.dn,
                    dict(
                        objectGUID=[ids[name].bytes_le],
                        sAMAccountName=[name.encode()],
                        userAccountControl=[b"514" if name == "disabled" else b"512"],
                    ),
                )
            ]

        def unbind_s(self):
            pass

    p.ldap.initialize = lambda uri: Directory()
    accounts = {"local": ("reserved", "admin")}
    creates = []

    def api(path, key, data=None):
        if path == "/health":
            for u, (k, r) in accounts.items():
                if k == key:
                    return dict(role=r, account_id="demo", user_id=u)
            raise p.Conflict()
        if path == p.USERS:
            assert key == "fake" and data["role"] == "user"
            u = data["user_id"]
            assert u not in accounts
            k = str(uuid.uuid4())
            accounts[u] = (k, "user")
            creates.append(u)
            return dict(user_key=k)
        if path.rsplit("/", 1)[1] in accounts:
            return {}
        raise p.HTTPError("", 404, "", {}, io.BytesIO())

    p.ov = api

    def call(name, password="p:测试"):
        auth = (
            "Basic " + p.base64.b64encode((name + ":" + password).encode()).decode()
            if name
            else ""
        )
        s = []
        r = p.application(
            dict(
                REQUEST_METHOD="GET",
                PATH_INFO="/check",
                HTTP_X_JIT_USER="one",
                HTTP_AUTHORIZATION=auth,
            ),
            lambda status, h: s.append(status),
        )
        return s[0], json.loads(r[0])["result"]

    for pair in [("", ""), ("one", ""), ("one", "wrong"), ("disabled", "p:测试")]:
        assert call(*pair) == ("401 Unauthorized", []) and not creates
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        a = list(pool.map(call, ["one"] * 6))
    assert a[0][0] == "200 OK" and all(r == a[0] for r in a) and creates == ["one"]
    b = call("two")
    assert b[1][0]["user_id"] == "two" and b[1][0]["api_key"] != a[0][1][0]["api_key"]
    assert call("local") == ("409 Conflict", []) and call("nope") == (
        "401 Unauthorized",
        [],
    )
    ids["one"] = uuid.uuid4()
    assert call("one") == ("409 Conflict", [])
    assert a[0][1][0]["api_key"].encode() not in (p.C / "users.db").read_bytes()
    accounts["two"] = (accounts["two"][0], "admin")
    assert call("two") == ("409 Conflict", [])
    print(
        "PASS concurrent creation, isolation, collision, encryption, GUID replacement, TLS bind and password rejection, role guard"
    )
