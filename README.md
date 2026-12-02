# clayd

أداة تنفق عكسي مجانية: تعرض موقعك المحلي برابط `https` عام باسم تختاره. API key مطلوب لكل اتصال.

```
local site ← Node engine ← clayd CLI (Python + SQLite) ← Vercel relay ← public HTTPS URL
```

## Quickstart (English CLI)

```powershell
cd C:\Users\iyad0\Clayd\cloud-tunnel

python clayd.py setup          # configure relay + verify/import API key
python clayd.py activate       # or: verify a key directly (no registration)
python test.py                 # demo site on http://localhost:8080

python clayd.py -i localhost:8080 -o -n myapp
```

If you omit `-n`, clayd asks for the name in the terminal.

Public URL:

```
https://clayd-rust.vercel.app/api/tunnel/myapp/
https://clayd-rust.vercel.app/api/tunnel/myapp/press
```

The demo page prints `press .....` in the `test.py` console and shows the measured response time.

## Site pages

| URL | What it does |
| --- | --- |
| `https://clayd-rust.vercel.app/` | landing page + live relay status |
| `/login` | activate an existing key; shows account, expiry, fingerprint |
| `/signup` | redirects to `/login` (registration is closed) |
| `/download` | Linux x64 build (tar.gz + checksum); Windows beta coming soon |
| `/app` | hosted dashboard: tunnels refresh every second, key expiry and vault |

No Google OAuth, no Vercel token prompt, no browser popups. The clayd site itself signs keys with the relay secret; the CLI stores them in `C:\Users\iyad0\.clayd\clayd.db`.

## Commands

```powershell
python clayd.py status              # relay + key + tunnel health
python clayd.py whoami              # verify active key
python clayd.py keys list           # list local keys (* = active)
python clayd.py keys use 0          # select key by index
python clayd.py keys add <key>      # import a signed key through the site API
python clayd.py keys delete 0       # delete a local key
python clayd.py dashboard           # hosted web dashboard (opens /app)
python clayd.py dashboard --local   # legacy local dashboard at 127.0.0.1:7777
python clayd.py setup               # reconfigure relay/key
python clayd.py activate            # verify and save a key (no signup)
```

`clayd.bat` works too: `clayd -i localhost:8080 -o -n myapp`.

## Linux build

`build-linux.sh` produces a portable x64 bundle: a PyInstaller one-file `clayd`
binary (Python bundled), the Node engine, `node_modules/ws`, the demo site and
`install.sh`. Run it on Linux or WSL:

```bash
./build-linux.sh                  # writes dist/clayd-linux-x64-1.0.0.tar.gz
clayd -i localhost:8080 -o -n myapp
```

The script also copies the archive and its `.sha256` into `vercel/downloads/`
so `/download` serves the latest build after a deploy. Node.js 18+ is still
required at runtime. See `README-LINUX.md` for the end-user instructions.

## Security model

- Public relay uses **WSS/TLS only**. The Node engine refuses `ws://` for non-local hosts unless `--allow-insecure-server` is passed.
- API keys are `clayd_<payload>.<HMAC-SHA256>` and are sent in the **first WebSocket frame**, never in a URL or log.
- The relay verifies HMAC with `crypto.timingSafeEqual`; passwords are turned into a `scrypt` verifier, never stored in plain text.
- `--api-key` overrides the active local key. Without a valid key the relay closes the socket with `1008 unauthorized`.
- Keys carry `iat`/`exp`; `/api/auth/me` reports success, the account, remaining time and a SHA-256 fingerprint. Default lifetime is 30 days (max 365).
- Auth endpoints use a sliding-window guard: 5 failures trigger a 60-second cooldown, mirrored in the browser.
- Responses set CSP, `nosniff`, `no-referrer`, `DENY` framing and HSTS headers.
- A legacy master `AUTH_TOKEN` is accepted only for self-hosted relays (localhost), for backward compatibility.

## Deploy your own relay

1. Push this repo to GitHub.
2. In Vercel: Import, set **Root Directory = `vercel`**, Framework = Other, add `AUTH_TOKEN` as a Production secret.
3. Deploy. The site pages and `/api/auth/*` routes are included.
4. On your machine: `python clayd.py setup` → point it at your URL → paste a signed key.

## Free-tier notes

- Vercel free WebSocket connections close after ~300s; the Node engine reconnects automatically.
- Relay state is in memory; a different function instance may briefly return `502 tunnel-offline`.
- The account database is local SQLite on your machine; the site API is stateless and signs keys cryptographically. No paid database is required.
- Multi-segment paths work through rewrites in `vercel/vercel.json`.

## Alternative

`worker/index.js` + `wrangler.toml` is a Cloudflare Workers + Durable Objects relay with persistent state, tested locally, but requires a Cloudflare deploy.
