#!/usr/bin/env python3
"""Small demo website for testing the clayd tunnel.

Run:  python test.py
Then: clayd -i localhost:8080 -o -n clayd

GET /      -> page with a button
GET /press -> prints "press ..." in the console and returns the response time
"""

import argparse
import json
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PAGE = """<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>clayd test</title>
  <style>
    body { font-family: system-ui, sans-serif; background:#0b1020; color:#e8eefc;
           display:grid; place-items:center; min-height:100vh; margin:0; }
    .card { background:#141c35; padding:32px; border-radius:18px; text-align:center;
            box-shadow:0 20px 60px #0008; width:min(420px, 90vw); }
    h1 { margin:0 0 8px; font-size:22px; }
    p { color:#9fb0d9; margin:0 0 24px; font-size:14px; }
    button { background:#5b8cff; color:white; border:0; padding:14px 28px;
             border-radius:10px; font-size:16px; cursor:pointer; }
    button:hover { background:#4a79e6; }
    #result { margin-top:20px; font-size:18px; min-height:28px; color:#6ee7a8; }
    .time { font-variant-numeric:tabular-nums; font-weight:bold; }
  </style>
</head>
<body>
  <div class="card">
    <h1>clayd tunnel test</h1>
    <p>اضغط الزر، وستظهر كلمة <code>press ...</code> في لوغ السيرفر مع مدة الاستجابة.</p>
    <button onclick="press()">اضغط هنا</button>
    <div id="result"></div>
  </div>
  <script>
    async function press() {
      const el = document.getElementById('result');
      el.textContent = 'جاري الطلب...';
      const t0 = performance.now();
      try {
        const res = await fetch('press?t=' + Date.now());
        const data = await res.json();
        const ms = Math.round(performance.now() - t0);
        el.innerHTML = '✅ ' + data.message + ' — الاستجابة: <span class="time">' + ms + ' ms</span>';
      } catch (e) {
        el.textContent = '❌ ' + e;
      }
    }
  </script>
</body>
</html>""".encode("utf-8")


class Handler(BaseHTTPRequestHandler):
    server_version = "clayd-test/1.0"

    def log_message(self, fmt, *args):
        print("[test.py] " + (fmt % args), flush=True)

    def _send(self, status, body, content_type="application/json; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/":
            self._send(200, PAGE, "text/html; charset=utf-8")
            return
        if path == "/press":
            started = time.perf_counter()
            stamp = datetime.now().strftime("%H:%M:%S")
            print(f"press ..... [{stamp}] from {self.client_address[0]}", flush=True)
            server_ms = round((time.perf_counter() - started) * 1000, 2)
            payload = json.dumps({
                "ok": True,
                "message": "press ..... ok-200",
                "server_ms": server_ms,
                "time": stamp
            }).encode("utf-8")
            self._send(200, payload)
            return
        self._send(404, b'{"ok":false,"error":"not found"}')


def main():
    ap = argparse.ArgumentParser(description="Demo website for clayd")
    ap.add_argument("-p", "--port", type=int, default=8080, help="port (default 8080)")
    ap.add_argument("--host", default="127.0.0.1", help="bind host")
    args = ap.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"[test.py] ready -> http://{args.host}:{args.port}  (GET /press -> press .....)",
          flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[test.py] stopped", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
