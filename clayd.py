#!/usr/bin/env python3
"""clayd - expose a local website on a public HTTPS URL.

English CLI. There is no registration: an existing HMAC-signed API key is
verified by the relay and stored locally. Every tunnel requires a valid key.

Examples:
  python clayd.py activate
  python clayd.py setup
  python clayd.py status
  python clayd.py -i localhost:8080 -o -n myapp
  python clayd.py dashboard
  python clayd.py whoami
"""

from __future__ import annotations

import argparse
import getpass
import hashlib
import html
import json
import os
import queue
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG_DIR = Path.home() / ".clayd"
CONFIG_FILE = CONFIG_DIR / "config.json"
DB_FILE = CONFIG_DIR / "clayd.db"
STATE_FILE = CONFIG_DIR / "tunnels.json"
CLIENT_JS = ROOT / "client" / "index.js"
DEFAULT_SERVER = "https://clayd-rust.vercel.app"
NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
RESERVED = {"control", "health", "admin", "api", "app", "signup", "login", "download", "list", "stop"}
DASH_CTX: dict = {}


# ---------------------------------------------------------------- helpers
def ensure_dir():
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def save_json(path: Path, data):
    ensure_dir()
    try:
        path.chmod(0o600)
    except OSError:
        pass
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass


def load_config() -> dict:
    return load_json(CONFIG_FILE, {})


def save_config(cfg: dict):
    save_json(CONFIG_FILE, cfg)


def load_state() -> dict:
    return load_json(STATE_FILE, {})


def save_state(state: dict):
    save_json(STATE_FILE, state)


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def ok(msg):
    print("[+] " + msg, flush=True)


def info(msg):
    print("[*] " + msg, flush=True)


def fail(msg):
    print("[-] " + msg, flush=True)


# ---------------------------------------------------------------- sqlite
def db() -> sqlite3.Connection:
    ensure_dir()
    conn = sqlite3.connect(DB_FILE)
    conn.row_factory = sqlite3.Row
    try:
        os.chmod(DB_FILE, 0o600)
    except OSError:
        pass
    conn.execute("""
        CREATE TABLE IF NOT EXISTS accounts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            key TEXT NOT NULL,
            created TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 0
        )
    """)
    return conn


def save_account(name: str, email: str, key: str) -> int:
    with db() as conn:
        conn.execute("UPDATE accounts SET active = 0")
        conn.execute(
            "INSERT OR REPLACE INTO accounts (name, email, key, created, active) VALUES (?,?,?,?,1)",
            (name, email, key, now()),
        )
        row = conn.execute("SELECT id FROM accounts WHERE email = ?", (email,)).fetchone()
        return int(row["id"])


def list_accounts() -> list[dict]:
    with db() as conn:
        return [dict(r) for r in conn.execute(
            "SELECT id, name, email, key, created, active FROM accounts ORDER BY id")]


def active_account() -> dict | None:
    for row in list_accounts():
        if row["active"]:
            return row
    return None


def use_account(index: int) -> bool:
    rows = list_accounts()
    if not 0 <= index < len(rows):
        return False
    with db() as conn:
        conn.execute("UPDATE accounts SET active = 0")
        conn.execute("UPDATE accounts SET active = 1 WHERE id = ?", (rows[index]["id"],))
    return True


def delete_account(index: int) -> bool:
    rows = list_accounts()
    if not 0 <= index < len(rows):
        return False
    removed = rows[index]
    with db() as conn:
        conn.execute("DELETE FROM accounts WHERE id = ?", (removed["id"],))
        if removed["active"]:
            remaining = conn.execute("SELECT id FROM accounts ORDER BY id DESC LIMIT 1").fetchone()
            if remaining:
                conn.execute("UPDATE accounts SET active = 1 WHERE id = ?", (remaining["id"],))
    return True


# ---------------------------------------------------------------- network
class ApiError(RuntimeError):
    """HTTP failure carrying the relay's JSON message (reason, cooldown, etc.)."""

    def __init__(self, status: int, data: dict):
        self.status = status
        self.data = data if isinstance(data, dict) else {}
        super().__init__(self.data.get("error") or f"HTTP {status}")

    @property
    def retry_after(self) -> int:
        return int(self.data.get("retryAfter") or 0)


def http_request(url: str, token: str | None = None, method: str = "GET",
                 payload: dict | None = None, timeout: int = 12, parse: bool = True):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json", "User-Agent": "clayd-cli/2.0"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if data:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            body = res.read().decode("utf-8", "replace")
            if not body:
                return res.status, {}
            return res.status, json.loads(body) if parse else body
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
        try:
            details = json.loads(raw) if raw else {}
        except ValueError:
            details = {}
        raise ApiError(error.code, details) from None


def server_base(cfg: dict, override: str | None = None) -> str:
    return (override or cfg.get("server") or DEFAULT_SERVER).rstrip("/")


def api_url(cfg: dict, path: str, override: str | None = None) -> str:
    return server_base(cfg, override) + path


def check_relay(server: str):
    try:
        status, data = http_request(server.rstrip("/") + "/api/tunnel/health", timeout=8)
        if status == 200 and data.get("ok"):
            return data
    except Exception:
        pass
    return None


def check_tunnel(url: str):
    started = time.perf_counter()
    try:
        status, _ = http_request(url, timeout=8, parse=False)
        return status, round((time.perf_counter() - started) * 1000)
    except urllib.error.HTTPError as e:
        return e.code, round((time.perf_counter() - started) * 1000)
    except Exception:
        return None, round((time.perf_counter() - started) * 1000)


def normalize_target(raw: str) -> str:
    raw = raw.strip()
    if "://" in raw:
        return raw.rstrip("/")
    match = re.match(r"^([a-zA-Z][\w.-]*)(\d{2,5})$", raw)
    if match:
        return f"http://{match.group(1)}:{match.group(2)}"
    if re.match(r"^[^:/]+:\d+(/.*)?$", raw):
        return "http://" + raw.rstrip("/")
    return "http://" + raw.rstrip("/") + ":8080"


def control_url(server: str) -> str:
    base = server.rstrip("/")
    if base.startswith("https://"):
        return "wss://" + base[len("https://"):] + "/api/tunnel/control"
    if base.startswith("http://"):
        return "ws://" + base[len("http://"):] + "/api/tunnel/control"
    return "wss://" + base + "/api/tunnel/control"


def public_base(server: str, name: str) -> str:
    return server.rstrip("/") + "/api/tunnel/" + name + "/"


# ---------------------------------------------------------------- accounts
def format_remaining(ms) -> str:
    try:
        minutes = max(0, int(ms) // 60_000)
    except (TypeError, ValueError):
        return "no expiry"
    if minutes < 60:
        return f"{minutes} minute(s)"
    hours = minutes // 60
    if hours < 24:
        return f"{hours} hour(s)"
    return f"{hours // 24} day(s)"


def describe_error(error: Exception) -> str:
    if isinstance(error, ApiError):
        message = str(error)
        if error.retry_after:
            message += f" · cooldown {error.retry_after}s"
        return message
    return str(error)


def remote_activate(cfg: dict, key: str, server=None):
    """Verify a signed key. No account is created here."""
    status, data = http_request(api_url(cfg, "/api/auth/me", server), key, "GET")
    if status != 200 or not data.get("ok"):
        raise ApiError(status, data)
    data["key"] = key
    return data


def remote_login(cfg: dict, email: str, password: str, server=None, ttl_days: int = 30):
    status, data = http_request(api_url(cfg, "/api/auth/login", server), None, "POST",
                                {"email": email, "password": password, "ttlDays": ttl_days})
    if status != 200 or not data.get("ok"):
        raise ApiError(status, data)
    return data


def remote_verify(cfg: dict, key: str, server=None):
    status, data = http_request(api_url(cfg, "/api/auth/me", server), key, "GET")
    if status != 200 or not data.get("ok"):
        raise ApiError(status, data)
    return data


def show_verified(data: dict, key: str | None = None):
    account = data.get("account") or {}
    ok(f"Key accepted · success · {account.get('name', 'clayd-user')} <{account.get('email', '—')}>")
    expires = account.get("expires")
    if expires:
        try:
            stamp = datetime.fromtimestamp(int(expires) / 1000).strftime("%Y-%m-%d %H:%M")
        except (OSError, OverflowError, ValueError, TypeError):
            stamp = str(expires)
        print(f"   Expires: {stamp} · {format_remaining(account.get('remainingMs'))} left")
    else:
        print("   Expires: no expiry")
    if account.get("fingerprint"):
        print("   Fingerprint: " + str(account["fingerprint"]))
    if key:
        print("   API key: " + key)


def cmd_activate(args):
    cfg = load_config()
    key = (getattr(args, "api_key", None) or "").strip()
    if not key:
        key = getpass.getpass("   Paste API key: ").strip()
    if not key:
        fail("Empty key. There is no registration — an issued key is required.")
        return 1
    try:
        data = remote_activate(cfg, key, args.server)
    except Exception as e:
        fail(f"Key rejected: {describe_error(e)}")
        return 1
    account = data["account"]
    save_account(account.get("name") or "clayd-user", account.get("email") or "", key)
    ok("Key verified and saved in the local database.")
    show_verified(data, key)
    return 0


def cmd_login(args):
    cfg = load_config()
    email = args.email or input("   Email address: ").strip()
    password = args.password or getpass.getpass("   Password: ")
    try:
        data = remote_login(cfg, email, password, args.server, getattr(args, "ttl_days", 30))
    except Exception as e:
        fail(f"Key issue failed: {describe_error(e)}")
        return 1
    account = data.get("account") or {}
    save_account(account.get("name") or email.split("@")[0],
                 account.get("email") or email, data["key"])
    ok("Key saved in the local database.")
    show_verified(data, data["key"])
    return 0


def cmd_setup(args):
    cfg = load_config()
    print("\n  clayd setup — local configuration (no Vercel token needed)\n" + "  " + "-" * 55)
    server = args.server or input(
        f"   Relay URL [{cfg.get('server', DEFAULT_SERVER)}]: ").strip() or cfg.get("server", DEFAULT_SERVER)
    cfg["server"] = server
    cfg.setdefault("dashboard_password", secrets.token_hex(8))
    save_config(cfg)
    ok(f"Relay saved: {server}")

    health = check_relay(server)
    if health:
        ok(f"Relay online · authentication: {health.get('auth', 'api-key')}")
    else:
        fail("Relay is not responding. Check the URL and try again.")

    print("   Clayd has no registration. How do you want to get your key?")
    print("     1) Paste an existing signed key (recommended)")
    print("     2) Re-issue a key with email and password")
    choice = input("   Choose 1/2 [1]: ").strip() or "1"
    if choice == "2":
        return cmd_login(argparse.Namespace(email=None, password=None, server=server, ttl_days=30))
    return cmd_activate(argparse.Namespace(api_key=None, server=server))


def cmd_whoami(args):
    cfg = load_config()
    account = active_account()
    if not account:
        fail("No key found. Run: clayd activate")
        return 1
    try:
        data = remote_verify(cfg, account["key"], args.server)
    except Exception as e:
        fail(f"API key is not valid: {describe_error(e)}")
        return 1
    show_verified(data, account["key"])
    return 0


def cmd_logout(args):
    with db() as conn:
        conn.execute("UPDATE accounts SET active = 0")
    ok("Logged out. Run `clayd activate` to use a key again.")
    return 0


def cmd_keys(args):
    cfg = load_config()
    rows = list_accounts()
    action = args.key_action or "list"
    if action == "list":
        if not rows:
            info("No keys saved. Run: clayd activate")
            return 0
        for i, row in enumerate(rows):
            mark = "*" if row["active"] else " "
            print(f"   [{i}]{mark} {row['name']} <{row['email']}> · {row['created']}")
            print(f"       {row['key']}")
    elif action == "use":
        if use_account(int_or_none(args.key_name) or -1):
            ok(f"Active key changed to #{args.key_name}")
        else:
            fail("Invalid index. Run: clayd keys list")
    elif action == "delete":
        if delete_account(int_or_none(args.key_name) or -1):
            ok(f"Deleted key #{args.key_name}")
        else:
            fail("Invalid index. Run: clayd keys list")
    elif action in ("create", "add"):
        key = (args.key_name or "").strip()
        if not key:
            key = getpass.getpass("   Paste signed API key: ").strip()
        try:
            data = remote_activate(cfg, key, args.server)
            account = data["account"]
            save_account(account.get("name") or "clayd-user", account.get("email") or "", key)
            ok("Signed key imported.")
            show_verified(data, key)
        except Exception as e:
            fail(f"Key rejected: {describe_error(e)}")
            return 1
    return 0


def int_or_none(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------- expose
def cmd_expose(args):
    cfg = load_config()
    server = args.server or cfg.get("server", DEFAULT_SERVER)
    health = check_relay(server)
    if not health:
        fail(f"Relay is not responding: {server}")
        return 1
    ok(f"Relay online · auth={health.get('auth', 'api-key')} · active tunnels={health.get('tunnels', '?')}")

    target = normalize_target(args.input)
    name = (args.name or "").strip().lower()
    if not name:
        name = input("   Choose a tunnel name (e.g. myapp): ").strip().lower()
    if not NAME_RE.match(name) or name in RESERVED:
        fail(f"Invalid or reserved name: {name!r}")
        return 1

    account = active_account()
    api_key = args.api_key or (account or {}).get("key") or ""
    if not api_key:
        fail("No API key. Run: clayd activate  (a signed key is required to connect)")
        return 1
    try:
        data = remote_verify(cfg, api_key, server)
    except Exception as e:
        fail(f"API key rejected by the relay: {e}")
        return 1
    ok(f"Authenticated as {data['account']['name']}")

    if not CLIENT_JS.exists():
        fail(f"Node engine not found: {CLIENT_JS}")
        return 1

    ws = control_url(server)
    cmd = ["node", str(CLIENT_JS), "--server", ws,
           "--subdomain", name, "--target", target]
    env = os.environ.copy()
    env["CLAYD_API_KEY"] = api_key  # keep the secret out of the process command line
    info("Starting Node tunnel engine...")
    proc = subprocess.Popen(cmd, cwd=str(ROOT), env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, bufsize=1)
    lines: queue.Queue = queue.Queue()

    def reader():
        for line in proc.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    threading.Thread(target=reader, daemon=True).start()

    ready_url = None
    deadline = time.time() + 25
    while time.time() < deadline:
        try:
            line = lines.get(timeout=0.5)
        except queue.Empty:
            if proc.poll() is not None:
                break
            continue
        if line is None:
            break
        print(line, flush=True)
        if "[tunnel] ready ->" in line:
            ready_url = line.split("->", 1)[1].strip()
            break

    if not ready_url:
        fail("Tunnel did not connect in 25s. Check the key and relay logs above.")
        if proc.poll() is None:
            proc.terminate()
        return 1

    url = ready_url.rstrip("/") + "/"
    state = load_state()
    state[name] = {
        "name": name,
        "target": target,
        "url": url,
        "pid": proc.pid,
        "server": server,
        "account": data["account"]["name"],
        "started": now(),
    }
    save_state(state)
    ok(f"Public URL: {url}")
    dashboard_link = server_base(cfg) + "/app?add=" + urllib.parse.quote(name)
    info(f"Dashboard: {dashboard_link}")
    info("Press Ctrl+C to stop, or use `clayd dashboard`.")

    try:
        while True:
            try:
                line = lines.get(timeout=0.5)
            except queue.Empty:
                if proc.poll() is not None:
                    fail("Tunnel engine exited. Reconnect with clayd.")
                    break
                continue
            if line is None:
                break
            print(line, flush=True)
    except KeyboardInterrupt:
        print("\n[*] Stopping...", flush=True)
    finally:
        if proc.poll() is None:
            proc.terminate()
        state = load_state()
        state.pop(name, None)
        save_state(state)
    return 0


# ---------------------------------------------------------------- dashboard
LOGIN_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>clayd — dashboard login</title>
<style>:root{--bg:#080d1c;--line:#26345a;--text:#eef3ff;--muted:#9aa9cc;--blue:#6c9bff;--red:#ff7d88}
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:system-ui,sans-serif;background:radial-gradient(800px 500px at 15% 0,#1c2e63,transparent 62%),var(--bg);color:var(--text);display:grid;place-items:center;padding:24px}
.box{background:#111a30;border:1px solid var(--line);border-radius:20px;padding:36px;width:min(400px,92vw);box-shadow:0 24px 70px #0009}
h1{margin:0 0 6px;font-size:24px}p{color:var(--muted);font-size:14px;margin:0 0 22px;line-height:1.7}
input{width:100%;box-sizing:border-box;padding:13px;border-radius:10px;border:1px solid var(--line);background:#0a1226;color:white;font-size:15px}
button{width:100%;padding:13px;border:0;border-radius:10px;background:#5b8cff;color:white;font-weight:700;cursor:pointer;margin-top:12px}
a{color:#8fb4ff;text-decoration:none}.err{color:var(--red);margin-top:12px;font-size:13px}</style></head>
<body><div class="box"><h1>clayd</h1><p>Local dashboard — sign in with your setup password.</p>
<form method="post" action="/login"><input type="password" name="password" placeholder="Dashboard password" autofocus required>
<button type="submit">Sign in</button></form>{error}</div></body></html>"""


def dashboard_html(cfg: dict) -> str:
    state = load_state()
    rows = []
    for name, item in sorted(state.items()):
        status, ms = check_tunnel(item.get("url", ""))
        if status is None:
            badge, color = "offline", "#ff8b8b"
        elif status in (502, 504):
            badge, color = "tunnel closed", "#ffc46b"
        else:
            badge, color = f"online ({status})", "#6ee7a8"
        rows.append(
            "<tr><td><b>" + html.escape(name) + "</b><br><small>" + html.escape(item.get("started", "")) + "</small></td>"
            "<td><code>" + html.escape(item.get("target", "")) + "</code></td>"
            "<td><a href='" + html.escape(item.get("url", "")) + "' target='_blank'>" + html.escape(item.get("url", "")) + "</a></td>"
            "<td style='color:" + color + "'>" + badge + " · " + str(ms) + " ms</td>"
            "<td><form method='post' action='/stop'><input type='hidden' name='name' value='" + html.escape(name) +
            "'><button class='danger'>Stop</button></form></td></tr>"
        )
    if not rows:
        rows.append("<tr><td colspan='5' class='empty'>No active tunnels. Run: clayd -i localhost:8080 -o -n myapp</td></tr>")

    accounts = list_accounts()
    key_rows = []
    for i, row in enumerate(accounts):
        mark = " ★" if row["active"] else ""
        key_rows.append(
            "<tr><td>" + html.escape(row["name"]) + mark + "</td>"
            "<td>" + html.escape(row["email"]) + "</td>"
            "<td><code>" + html.escape(row["key"][:22]) + "…</code></td>"
            "<td>" + html.escape(row["created"]) + "</td><td>"
            "<form method='post' action='/keys/use'><input type='hidden' name='index' value='" + str(i) +
            "'><button>Use</button></form>"
            "<form method='post' action='/keys/delete'><input type='hidden' name='index' value='" + str(i) +
            "'><button class='danger'>Delete</button></form></td></tr>"
        )
    if not key_rows:
        key_rows.append("<tr><td colspan='5' class='empty'>No API keys yet. Run `clayd activate` or paste one below.</td></tr>")

    return """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>clayd — dashboard</title>
<style>body{font-family:system-ui,sans-serif;background:#080d1c;color:#eaf0ff;margin:0;padding:32px}
h1{font-size:26px;margin:0 0 4px}.sub{color:#9fb0d9;margin:0 0 26px;font-size:14px}
.card{background:#141c35;border-radius:18px;padding:24px;margin-bottom:24px;box-shadow:0 16px 50px #0007}
h2{font-size:18px;margin:0 0 16px}table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:left;padding:12px 10px;border-bottom:1px solid #26345a;vertical-align:top}
th{color:#9fb0d9;font-weight:600}a{color:#8fb4ff;word-break:break-all}code{color:#c8d6ff}
button{background:#5b8cff;color:white;border:0;padding:8px 14px;border-radius:8px;cursor:pointer;margin-right:6px}
button.danger{background:#633a4a}button:hover{filter:brightness(1.15)}
input{padding:10px;border-radius:8px;border:1px solid #2b3a63;background:#0e1730;color:white}
.empty{color:#9fb0d9;text-align:center;padding:20px}.logout{float:right;color:#9fb0d9}
small{color:#7f90b8}</style></head><body>
<h1>clayd dashboard</h1><p class="sub">Relay: __SERVER__ · __TIME__ · <a class="logout" href="/logout">Sign out</a></p>
<div class="card"><h2>Active domains</h2><table>
<tr><th>Name</th><th>Local target</th><th>Public URL</th><th>Status</th><th></th></tr>__ROWS__</table></div>
<div class="card"><h2>API keys</h2><table>
<tr><th>Name</th><th>Email</th><th>Key</th><th>Created</th><th></th></tr>__KEYS__</table>
<form method="post" action="/account/create" style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">
<input name="key" placeholder="clayd_… signed API key" required style="flex:1;min-width:260px">
<button type="submit">Activate key</button></form></div>
</body></html>""".replace("__SERVER__", html.escape(str(cfg.get("server") or "-"))) \
            .replace("__TIME__", now()) \
            .replace("__ROWS__", "".join(rows)) \
            .replace("__KEYS__", "".join(key_rows))


class DashboardHandler(BaseHTTPRequestHandler):
    server_version = "clayd-dashboard/2.0"

    def log_message(self, fmt, *args):
        pass

    def _send(self, status, body: str, content_type="text/html; charset=utf-8",
              cookie=None, location=None):
        raw = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        if location:
            self.send_header("Location", location)
        self.end_headers()
        self.wfile.write(raw)

    def _redirect(self, path="/", cookie=None):
        self._send(302, "", "text/plain", cookie=cookie, location=path)

    def _authed(self):
        try:
            cookie = SimpleCookie()
            cookie.load(self.headers.get("Cookie", ""))
            value = cookie.get("clayd_session")
            expected = hashlib.sha256(
                (DASH_CTX["cfg"].get("dashboard_password") or "").encode()).hexdigest()
            return bool(value and value.value == expected)
        except Exception:
            return False

    def _form(self):
        length = int(self.headers.get("Content-Length") or 0)
        return urllib.parse.parse_qs(self.rfile.read(length).decode("utf-8", "replace"))

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/login":
            self._send(200, LOGIN_PAGE.replace("{error}", ""))
            return
        if path == "/logout":
            self._redirect("/login", cookie="clayd_session=; Max-Age=0; Path=/")
            return
        if not self._authed():
            self._redirect("/login")
            return
        self._send(200, dashboard_html(DASH_CTX["cfg"]))

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        form = self._form()
        cfg = load_config()

        if path == "/login":
            expected = cfg.get("dashboard_password") or ""
            if form.get("password", [""])[0] != expected:
                self._send(200, LOGIN_PAGE.replace(
                    "{error}", "<div class='err'>Incorrect password.</div>"))
                return
            cookie = ("clayd_session=" +
                      hashlib.sha256(expected.encode()).hexdigest() + "; Path=/; SameSite=Lax")
            self._redirect("/", cookie=cookie)
            return
        if not self._authed():
            self._send(403, "Forbidden", "text/plain")
            return

        if path == "/stop":
            name = form.get("name", [""])[0]
            state = load_state()
            item = state.pop(name, None)
            if item:
                pid = str(item.get("pid", ""))
                if pid.isdigit():
                    try:
                        subprocess.run(["taskkill", "/PID", pid, "/F"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    except Exception:
                        try:
                            os.kill(int(pid), 15)
                        except Exception:
                            pass
                save_state(state)
                ok(f"Stopped tunnel: {name}")
        elif path == "/keys/use":
            use_account(int_or_none(form.get("index", ["-1"])[0]) or -1)
        elif path == "/keys/delete":
            delete_account(int_or_none(form.get("index", ["-1"])[0]) or -1)
        elif path == "/account/create":
            key = form.get("key", [""])[0].strip()
            try:
                data = remote_activate(cfg, key)
                account = data["account"]
                save_account(account.get("name") or "clayd-user", account.get("email") or "", key)
                ok("Dashboard key activated · " + str(account.get("remaining") or "no expiry"))
            except Exception as e:
                fail(f"Dashboard key rejected: {describe_error(e)}")
        self._redirect("/")


def cmd_dashboard(args):
    cfg = load_config()
    if not cfg:
        fail("Run `clayd setup` first.")
        return 1
    if not getattr(args, "local", False):
        url = server_base(cfg) + "/app"
        state = load_state()
        if state:
            latest = sorted(state.values(), key=lambda item: item.get("started", ""), reverse=True)[0]
            if latest.get("name"):
                url += "?add=" + urllib.parse.quote(latest["name"])
        ok(f"Web dashboard: {url}")
        info("Sign in on the site with your account to manage tunnels and API keys.")
        try:
            import webbrowser
            webbrowser.open(url)
        except Exception:
            pass
        return 0
    DASH_CTX["cfg"] = cfg
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), DashboardHandler)
    except OSError as e:
        fail(f"Cannot bind port {args.port}: {e}")
        return 1
    url = f"http://127.0.0.1:{args.port}/login"
    ok(f"Dashboard: {url}")
    info(f"Password: {cfg.get('dashboard_password')}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[*] Dashboard stopped", flush=True)
    finally:
        server.server_close()
    return 0


# ---------------------------------------------------------------- status
def cmd_status(args):
    cfg = load_config()
    server = server_base(cfg, args.server)
    health = check_relay(server)
    if health:
        ok(f"Relay online · auth={health.get('auth', 'api-key')} · tunnels={health.get('tunnels', '?')}")
    else:
        fail(f"Relay offline: {server}")
    account = active_account()
    if account:
        try:
            data = remote_verify(cfg, account["key"], server)
            show_verified(data)
        except Exception as e:
            fail(f"API key invalid: {describe_error(e)}")
    else:
        fail("No API key saved.")
    for name, item in load_state().items():
        status, ms = check_tunnel(item.get("url", ""))
        print(f"   {name}: {status or 'offline'} · {ms} ms · {item.get('url')}")
    return 0 if health else 1


# ---------------------------------------------------------------- parser
def build_parser():
    p = argparse.ArgumentParser(prog="clayd", description="clayd — public HTTPS tunnel for your local site")
    p.add_argument("-i", "--input", help="local target, e.g. localhost:8080")
    p.add_argument("-o", "--output", action="store_true", help="expose the target publicly")
    p.add_argument("-n", "--name", help="tunnel name, e.g. myapp")
    p.add_argument("--server", help="relay base URL")
    p.add_argument("--api-key", help="API key (otherwise the active local key is used)")
    sub = p.add_subparsers(dest="command")

    setup = sub.add_parser("setup", help="configure the relay and import an API key")
    setup.add_argument("--server")
    activate = sub.add_parser("activate", help="verify and save an existing API key (no registration)")
    activate.add_argument("--api-key")
    activate.add_argument("--server")
    login = sub.add_parser("login", help="re-issue a key with email and password")
    login.add_argument("--email")
    login.add_argument("--password")
    login.add_argument("--ttl-days", type=int, default=30, help="key lifetime in days (1-365)")
    login.add_argument("--server")
    sub.add_parser("whoami", help="verify the active API key")
    sub.add_parser("logout", help="deactivate the local API key")
    dash = sub.add_parser("dashboard", help="open the web dashboard")
    dash.add_argument("--port", type=int, default=7777)
    dash.add_argument("--local", action="store_true", help="run the legacy local dashboard")
    sub.add_parser("status", help="check relay, key and tunnels")
    keys = sub.add_parser("keys", help="manage local API keys")
    keys.add_argument("key_action", nargs="?", choices=["list", "add", "create", "use", "delete"])
    keys.add_argument("key_name", nargs="?")
    keys.add_argument("--server")
    return p


def main():
    args = build_parser().parse_args()
    if args.command == "setup":
        return cmd_setup(args)
    if args.command == "activate":
        return cmd_activate(args)
    if args.command == "login":
        return cmd_login(args)
    if args.command == "whoami":
        return cmd_whoami(args)
    if args.command == "logout":
        return cmd_logout(args)
    if args.command == "dashboard":
        return cmd_dashboard(args)
    if args.command == "status":
        return cmd_status(args)
    if args.command == "keys":
        return cmd_keys(args)
    if args.input or args.output:
        if not args.input:
            fail("Use -i for the local target, e.g. clayd -i localhost:8080 -o")
            return 1
        return cmd_expose(args)
    build_parser().print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
