#!/usr/bin/env python3
"""clayd - expose a local website on a public https URL via a Vercel relay.

Examples:
  python clayd.py setup
  python clayd.py -i localhost:8080 -o -n clayd
  python clayd.py dashboard
  python clayd.py status
  python clayd.py keys create mykey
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
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG_DIR = Path.home() / ".clayd"
CONFIG_FILE = CONFIG_DIR / "config.json"
STATE_FILE = CONFIG_DIR / "tunnels.json"
CLIENT_JS = ROOT / "client" / "index.js"
DEFAULT_SERVER = "https://clayd-rust.vercel.app"
DEFAULT_PROJECT = "clayd"
NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
RESERVED = {"control", "health", "admin", "api", "dashboard", "login"}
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
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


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


def control_url(server: str) -> str:
    base = server.rstrip("/")
    if base.startswith("https://"):
        return "wss://" + base[len("https://"):] + "/api/tunnel/control"
    if base.startswith("http://"):
        return "ws://" + base[len("http://"):] + "/api/tunnel/control"
    return "wss://" + base + "/api/tunnel/control"


def public_base(server: str, name: str) -> str:
    return server.rstrip("/") + "/api/tunnel/" + name + "/"


def normalize_target(raw: str) -> str:
    raw = raw.strip()
    if "://" in raw:
        return raw.rstrip("/")
    if re.match(r"^[^:/]+:\d+", raw):
        return "http://" + raw.rstrip("/")
    if re.match(r"^[^:/]+:\d+/", raw):
        return "http://" + raw.rstrip("/")
    # "localhost8080" / "localhost" -> assume the demo port 8080
    return "http://" + raw.rstrip("/") + ":8080"


def http_request(url: str, token: str | None = None, method: str = "GET",
                 payload: dict | None = None, timeout: int = 10, parse: bool = True):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if data:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        body = res.read().decode("utf-8", "replace")
        if not body:
            return res.status, {}
        return res.status, json.loads(body) if parse else body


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
        status, _ = http_request(url, timeout=6, parse=False)
        return status, round((time.perf_counter() - started) * 1000)
    except urllib.error.HTTPError as e:
        return e.code, round((time.perf_counter() - started) * 1000)
    except Exception:
        return None, round((time.perf_counter() - started) * 1000)


# ---------------------------------------------------------------- setup
def vercel_identity(token: str):
    try:
        _, data = http_request("https://api.vercel.com/v2/user", token, timeout=10)
        return data.get("username") or data.get("name") or data.get("email") or "unknown"
    except Exception:
        return None


def set_vercel_env(token: str, project: str, key: str, value: str):
    url = "https://api.vercel.com/v9/projects/" + urllib.parse.quote(project) + "/env"
    payload = {"key": key, "value": value, "target": ["production"], "type": "secret"}
    try:
        http_request(url, token, "POST", payload, 15)
        return True, "تمت الإضافة"
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        if e.code == 409:
            return False, "موجود مسبقاً (لا حاجة لتغييره)"
        return False, f"فشل ({e.code}): {body[:180]}"
    except Exception as e:
        return False, f"فشل: {e}"


def cmd_setup():
    print("\n  clayd setup — اربط أداتك بمشروع Vercel\n" + "  " + "-" * 46)
    cfg = load_config()
    info("خيارات الدخول إلى Vercel:")
    print("   1) الدخول عبر المتصفح (Google / حساب Vercel) ثم نسخ التوكن  [الموصى به]")
    print("   2) إدخال التوكن يدوياً")
    choice = input("   اختر 1 أو 2 [1]: ").strip() or "1"

    if choice == "1":
        info("سأفتح صفحة دخول Vercel — سجّل الدخول بـ Google أو أنشئ حساباً،")
        info("ثم افتح https://vercel.com/account/tokens وانسخ توكناً جديداً.")
        try:
            webbrowser.open("https://vercel.com/account/tokens")
        except Exception:
            pass
        input("   بعد نسخ التوكن، اضغط Enter للمتابعة...")
    token = getpass("   الصق Vercel API token: ").strip()
    if not token:
        fail("التوكن فارغ — تم الإلغاء.")
        return 1

    account = vercel_identity(token)
    if account:
        ok(f"التوكن صالح — الحساب: {account}")
    else:
        fail("لم أتحقق من التوكن عبر API؛ سأكمل بأي حال. تأكد من صلاحيته.")

    server = input(f"   رابط مشروع Vercel [{cfg.get('server', DEFAULT_SERVER)}]: ").strip() \
        or cfg.get("server", DEFAULT_SERVER)
    project = input(f"   اسم مشروع Vercel [{cfg.get('project', DEFAULT_PROJECT)}]: ").strip() \
        or cfg.get("project", DEFAULT_PROJECT)

    tunnel_token = cfg.get("tunnel_token") or secrets.token_hex(24)
    custom = input("   كلمة سر النفق (AUTH_TOKEN) — اتركها فارغة لتوليد واحدة قوية: ").strip()
    if custom:
        tunnel_token = custom

    password = cfg.get("dashboard_password") or secrets.token_hex(8)
    cfg.update({
        "vercel_token": token,
        "account": account or cfg.get("account"),
        "project": project,
        "server": server,
        "tunnel_token": tunnel_token,
        "dashboard_password": password,
        "api_keys": cfg.get("api_keys", []),
        "setup_at": now(),
    })
    save_config(cfg)
    ok(f"تم الحفظ في {CONFIG_FILE}")
    print(f"   كلمة سر لوحة التحكم: {password}")
    print(f"   كلمة سر النفق:       {tunnel_token}")

    if input("   هل تريد تحديث AUTH_TOKEN على Vercel عبر API؟ [y/N]: ").strip().lower() in ("y", "yes"):
        good, msg = set_vercel_env(token, project, "AUTH_TOKEN", tunnel_token)
        print(("   [+] " if good else "   [*] ") + msg)
        info("إن غيّرت القيمة، أعد النشر من لوحة Vercel أو بـ git push.")

    ok("جاهز! جرّب: clayd -i localhost:8080 -o -n clayd")
    return 0


# ---------------------------------------------------------------- expose
def cmd_expose(args):
    cfg = load_config()
    if not cfg:
        fail("لا يوجد إعداد. شغّل: clayd setup")
        if input("   أأشغّل الإعداد الآن؟ [Y/n]: ").strip().lower() not in ("n", "no"):
            cmd_setup()
            cfg = load_config()
        if not cfg:
            return 1

    server = args.server or cfg.get("server", DEFAULT_SERVER)
    health = check_relay(server)
    if not health:
        fail(f"الخادم لا يستجيب: {server}")
        fail("تأكد أن مشروع Vercel منشور وأن الرابط صحيح (clayd setup).")
        return 1
    ok(f"Vercel يعمل — الأنفاق المتصلة حالياً: {health.get('tunnels', '?')}")

    target = normalize_target(args.input)
    name = (args.name or "").strip().lower()
    if not name:
        name = input("   اختر اسم النطاق/النفق (مثال clayd): ").strip().lower()
    if not NAME_RE.match(name) or name in RESERVED:
        fail(f"الاسم غير صالح: {name!r} (استخدم أرقاماً/حروفاً صغيرة وشرطات، بدون {sorted(RESERVED)})")
        return 1

    token = args.token or cfg.get("tunnel_token") or ""
    if not token:
        fail("لا توجد كلمة سر نفق — شغّل clayd setup")
        return 1

    if not CLIENT_JS.exists():
        fail(f"لم أجد محرك العميل: {CLIENT_JS}")
        return 1

    ws = control_url(server)
    cmd = ["node", str(CLIENT_JS), "--server", ws, "--token", token,
           "--subdomain", name, "--target", target]
    info("تشغيل العميل: " + " ".join(cmd[:2]) + " ...")

    proc = subprocess.Popen(cmd, cwd=str(ROOT), stdout=subprocess.PIPE,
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
        fail("لم يتصل العميل خلال 25 ثانية — راجع التوكن/الرابط أعلاه.")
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
        "started": now(),
    }
    save_state(state)
    ok(f"الرابط العام: {url}")
    info("لإيقاف النفق: اضغط Ctrl+C أو استخدم clayd dashboard")

    try:
        while True:
            try:
                line = lines.get(timeout=0.5)
            except queue.Empty:
                if proc.poll() is not None:
                    fail("انقطع اتصال العميل — أعد المحاولة.")
                    break
                continue
            if line is None:
                break
            print(line, flush=True)
    except KeyboardInterrupt:
        print("\n[*] إيقاف..." , flush=True)
    finally:
        if proc.poll() is None:
            proc.terminate()
        state = load_state()
        state.pop(name, None)
        save_state(state)
    return 0


# ---------------------------------------------------------------- dashboard
LOGIN_PAGE = """<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>clayd —login</title><style>
body{font-family:system-ui,sans-serif;background:#0b1020;color:#eaf0ff;display:grid;
place-items:center;min-height:100vh;margin}.box{background:#141c35;padding:36px;border-radius:20px;
width:min(400px,90vw);box-shadow:0 24px 70px #0009}h1{margin:0 0 6px;font-size:24px}
p{color:#9fb0d9;font-size:14px;margin:0 0 22px}input,button{width:100%;box-sizing:border-box;
padding:13px;border-radius:10px;border:1px solid #2b3a63;background:#0e1730;color:white;font-size:15px}
button{background:#5b8cff;border:0;cursor:pointer;margin-top:12px;font-weight:bold}
button:hover{background:#4a79e6}a{color:#8fb4ff;text-decoration:none}
.err{color:#ff8b8b;margin-top:12px;font-size:14px}
</style></head><body><div class="box"><h1>clayd</h1>
<p>لوحة التحكم — سجّل الدخول بكلمة سر الإعداد</p>
<form method="post" action="/login"><input type="password" name="password"
placeholder="كلمة سر لوحة التحكم" autofocus required><button type="submit">دخول</button></form>
<p style="margin-top:20px">أو <a href="https://vercel.com/login" target="_blank">سجّل الدخول إلى Vercel</a>
(Google / حساب جديد)</p>{error}</div></body></html>"""


def dashboard_html(cfg: dict, state: dict) -> str:
    rows = []
    for name, item in sorted(state.items()):
        status, ms = check_tunnel(item.get("url", ""))
        if status is None:
            badge, color = "غير متصل", "#ff8b8b"
        elif status in (502, 504):
            badge, color = "النفق مغلق", "#ffc46b"
        else:
            badge, color = f"يعمل ({status})", "#6ee7a8"
        rows.append(
            "<tr><td><b>" + html.escape(name) + "</b><br><small>" + html.escape(item.get("started", "")) + "</small></td>"
            "<td><code>" + html.escape(item.get("target", "")) + "</code></td>"
            "<td><a href='" + html.escape(item.get("url", "")) + "' target='_blank'>" +
            html.escape(item.get("url", "")) + "</a></td>"
            "<td style='color:" + color + "'>" + badge + " · " + str(ms) + " ms</td>"
            "<td><form method='post' action='/stop'><input type='hidden' name='name' value='" +
            html.escape(name) + "'><button class='danger' type='submit'>إيقاف</button></form></td></tr>"
        )
    if not rows:
        rows.append("<tr><td colspan='5' class='empty'>لا توجد أنفاق شغّالة الآن — شغّل: clayd -i localhost:8080 -o -n clayd</td></tr>")

    keys = cfg.get("api_keys", [])
    key_rows = []
    for i, k in enumerate(keys):
        key_rows.append(
            "<tr><td>" + html.escape(str(k.get("name", ""))) + "</td>"
            "<td><code>" + html.escape(str(k.get("key", ""))) + "</code></td>"
            "<td>" + html.escape(str(k.get("created", ""))) + "</td>"
            "<td><form method='post' action='/keys/delete'><input type='hidden' name='index' value='" +
            str(i) + "'><button class='danger' type='submit'>حذف</button></form></td></tr>"
        )
    if not key_rows:
        key_rows.append("<tr><td colspan='4' class='empty'>لا توجد مفاتيح API بعد.</td></tr>")

    return """<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>clayd — dashboard</title>
<style>body{font-family:system-ui,sans-serif;background:#0b1020;color:#eaf0ff;margin:0;padding:32px}
h1{font-size:26px;margin:0 0 4px}.sub{color:#9fb0d9;margin:0 0 26px}
.card{background:#141c35;border-radius:18px;padding:24px;margin-bottom:24px;box-shadow:0 16px 50px #0007}
h2{font-size:18px;margin:0 0 16px}table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:right;padding:12px 10px;border-bottom:1px solid #26345a;vertical-align:top}
th{color:#9fb0d9;font-weight:600}a{color:#8fb4ff;word-break:break-all}code{color:#c8d6ff}
button{background:#5b8cff;color:white;border:0;padding:9px 16px;border-radius:8px;cursor:pointer}
button.danger{background:#633a4a}button:hover{filter:brightness(1.15)}
input{padding:10px;border-radius:8px;border:1px solid #2b3a63;background:#0e1730;color:white}
.empty{color:#9fb0d9;text-align:center;padding:20px}.logout{float:left;color:#9fb0d9}
small{color:#7f90b8}</style></head><body>
<h1>clayd dashboard</h1><p class="sub">حساب: __ACCOUNT__ · خادم: __SERVER__ · __TIME__</p>
<a class="logout" href="/logout">خروج</a>
<div class="card"><h2>النطاقات التي تعمل الآن</h2><table>
<tr><th>الاسم</th><th>الهدف المحلي</th><th>الرابط العام</th><th>الحالة</th><th></th></tr>
__ROWS__</table></div>
<div class="card"><h2>مفاتيح API</h2><table>
<tr><th>الاسم</th><th>المفتاح</th><th>تاريخ الإنشاء</th><th></th></tr>
__KEYS__</table>
<form method="post" action="/keys/create" style="margin-top:16px;display:flex;gap:10px">
<input name="name" placeholder="اسم المفتاح (مثلاً myapp)" required>
<button type="submit">إنشاء مفتاح</button></form></div>
</body></html>""".replace("__ACCOUNT__", html.escape(str(cfg.get("account") or "-"))) \
            .replace("__SERVER__", html.escape(str(cfg.get("server") or "-"))) \
            .replace("__TIME__", now()) \
            .replace("__ROWS__", "".join(rows)) \
            .replace("__KEYS__", "".join(key_rows))


class DashboardHandler(BaseHTTPRequestHandler):
    server_version = "clayd-dashboard/1.0"

    def log_message(self, fmt, *args):
        pass

    def _send(self, status, body: str, content_type="text/html; charset=utf-8", cookie=None):
        raw = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(raw)

    def _redirect(self, path="/"):
        self._send(302, "", "text/plain", cookie=None)
        # send_response already wrote 302; add Location properly below is not possible,
        # so use a small HTML redirect instead for broad compatibility.
        self.wfile.write(("<meta http-equiv='refresh' content='0;url=" + path + "'>").encode())

    def _authed(self):
        raw = self.headers.get("Cookie", "")
        try:
            c = SimpleCookie()
            c.load(raw)
            value = c.get("clayd_session")
            expected = hashlib.sha256((DASH_CTX["cfg"].get("dashboard_password") or "").encode()).hexdigest()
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
            self._send(200, "", cookie="clayd_session=; Max-Age=0; Path=/")
            self.wfile.write(b"<meta http-equiv='refresh' content='0;url=/login'>")
            return
        if not self._authed():
            self._send(302, "", "text/plain", cookie=None)
            self.wfile.write(b"<meta http-equiv='refresh' content='0;url=/login'>")
            return
        self._send(200, dashboard_html(DASH_CTX["cfg"], load_state()))

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        form = self._form()
        cfg = load_config()

        if path == "/login":
            password = form.get("password", [""])[0]
            expected = cfg.get("dashboard_password") or ""
            if password != expected:
                self._send(200, LOGIN_PAGE.replace(
                    "{error}", "<div class='err'>كلمة سر غير صحيحة</div>"))
                return
            cookie = ("clayd_session=" +
                      hashlib.sha256(expected.encode()).hexdigest() + "; Path=/; SameSite=Lax")
            self._send(200, "", cookie=cookie)
            self.wfile.write(b"<meta http-equiv='refresh' content='0;url=/'>")
            return

        if not self._authed():
            self._send(403, "forbidden", "text/plain")
            return

        if path == "/stop":
            name = form.get("name", [""])[0]
            state = load_state()
            item = state.pop(name, None)
            if item:
                pid = str(item.get("pid", ""))
                if pid and pid.isdigit():
                    try:
                        subprocess.run(["taskkill", "/PID", pid, "/F"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    except Exception:
                        try:
                            os.kill(int(pid), 15)
                        except Exception:
                            pass
                save_state(state)
                ok(f"تم إيقاف النفق: {name}")
        elif path == "/keys/create":
            name = form.get("name", [""])[0].strip() or "key-" + secrets.token_hex(2)
            cfg.setdefault("api_keys", []).append({
                "name": name,
                "key": "clayd_" + secrets.token_urlsafe(24),
                "created": now(),
            })
            save_config(cfg)
        elif path == "/keys/delete":
            try:
                idx = int(form.get("index", ["-1"])[0])
                keys = cfg.get("api_keys", [])
                if 0 <= idx < len(keys):
                    keys.pop(idx)
                    save_config(cfg)
            except ValueError:
                pass

        self._send(200, "")
        self.wfile.write(b"<meta http-equiv='refresh' content='0;url=/'>")


def cmd_dashboard(args):
    cfg = load_config()
    if not cfg:
        fail("شغّل clayd setup أولاً")
        return 1
    DASH_CTX["cfg"] = cfg
    port = args.port
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), DashboardHandler)
    except OSError as e:
        fail(f"لا يمكن فتح المنفذ {port}: {e}")
        return 1
    url = f"http://127.0.0.1:{port}/login"
    ok(f"لوحة التحكم: {url}")
    info(f"كلمة سر الدخول: {cfg.get('dashboard_password')}")
    try:
        webbrowser.open(url)
    except Exception:
        pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[*] إغلاق لوحة التحكم", flush=True)
    finally:
        server.server_close()
    return 0


# ---------------------------------------------------------------- status / keys
def cmd_status(args):
    cfg = load_config()
    server = args.server or cfg.get("server", DEFAULT_SERVER)
    health = check_relay(server)
    if health:
        ok(f"Vercel relay يعمل — متصل الآن: {health.get('tunnels', '?')}")
    else:
        fail(f"Vercel relay لا يستجيب: {server}")
    state = load_state()
    for name, item in state.items():
        status, ms = check_tunnel(item.get("url", ""))
        print(f"   {name}: {status or 'offline'} · {ms} ms · {item.get('url')}")
    return 0 if health else 1


def cmd_keys(args):
    cfg = load_config()
    keys = cfg.setdefault("api_keys", [])
    if args.key_action == "list" or not args.key_action:
        if not keys:
            info("لا توجد مفاتيح.")
        for i, k in enumerate(keys):
            print(f"   [{i}] {k.get('name')} — {k.get('key')} — {k.get('created')}")
    elif args.key_action == "create":
        name = args.key_name or "key-" + secrets.token_hex(2)
        key = "clayd_" + secrets.token_urlsafe(24)
        keys.append({"name": name, "key": key, "created": now()})
        save_config(cfg)
        ok(f"{name}: {key}")
    elif args.key_action == "delete":
        try:
            idx = int(args.key_name)
            removed = keys.pop(idx)
            save_config(cfg)
            ok(f"تم حذف: {removed.get('name')}")
        except (ValueError, IndexError):
            fail("فهرس غير صالح — استخدم clayd keys list")
    return 0


# ---------------------------------------------------------------- main
def build_parser():
    p = argparse.ArgumentParser(prog="clayd", description="clayd — public https tunnel for your local site")
    p.add_argument("-i", "--input", help="target local address, e.g. localhost:8080")
    p.add_argument("-o", "--output", action="store_true", help="expose it publicly")
    p.add_argument("-n", "--name", help="tunnel/domain name, e.g. clayd")
    p.add_argument("--server", help="relay base URL")
    p.add_argument("--token", help="tunnel secret (AUTH_TOKEN)")
    sub = p.add_subparsers(dest="command")

    sub.add_parser("setup", help="connect your Vercel account (API token)")
    dash = sub.add_parser("dashboard", help="open local dashboard")
    dash.add_argument("--port", type=int, default=7777)
    sub.add_parser("status", help="check relay + tunnels")
    keys = sub.add_parser("keys", help="manage API keys")
    keys.add_argument("key_action", nargs="?", choices=["list", "create", "delete"])
    keys.add_argument("key_name", nargs="?")
    return p


def main():
    args = build_parser().parse_args()
    if args.command == "setup":
        return cmd_setup()
    if args.command == "dashboard":
        return cmd_dashboard(args)
    if args.command == "status":
        return cmd_status(args)
    if args.command == "keys":
        return cmd_keys(args)
    if args.input or args.output:
        if not args.input:
            fail("استخدم -i لتحديد العنوان المحلي، مثال: clayd -i localhost:8080 -o")
            return 1
        return cmd_expose(args)
    build_parser().print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
