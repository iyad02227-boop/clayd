# clayd relay on Vercel

Public HTTPS relay + site pages. Root Directory must be `vercel`.

## Routes

| Route | Description |
| --- | --- |
| `/`, `/login`, `/signup`, `/download`, `/app` | static UI (inline CSS, no external requests) |
| `/signup` | create a named account (invite-only) |
| `/api/auth/config` | reports whether sign-up is open and whether account storage exists |
| `/api/auth/signup` | creates an account and returns a signed API key |
| `/api/auth/login` | verifies name + password and returns a fresh signed key |
| `/api/auth/key` | signs an extra key after password verification |
| `/api/auth/me` | verifies a Bearer key; returns account, expiry, remaining time and fingerprint |
| `/api/tunnel/health` | health + active tunnel count |
| `/api/tunnel/control` | WebSocket control channel (auth on first frame) |
| `/api/tunnel/:name/...` | public request forwarding |

## Accounts

Accounts are invite-only. Set `SIGNUP_CODE` in the Vercel project to open
`/signup`; without it both sign-up and the API stay closed. Account names and
passwords are entered on the page, and the relay returns a signed API key that
`clayd` can use.

Two storage modes are supported:

- **Server accounts** — add an Upstash Redis REST database (free tier):
  `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Only a salted
  `scrypt` hash is stored. Login works from any device and mints a fresh key.
- **Browser accounts** — no database configured. The relay still issues a
  signed key after a valid invite, and the page seals it in the browser with
  AES-GCM + PBKDF2. Name + password login then works only in that browser;
  other devices need the API key.

Passwords are never stored in plain text, and API keys are never stored on the
server.

## Environment

| Variable | Required | Purpose |
| --- | --- | --- |
| `AUTH_TOKEN` | yes | HMAC signing secret for API keys. Changing it invalidates every existing key. |
| `SIGNUP_CODE` | for sign-up | Invite code that unlocks `/signup`. |
| `UPSTASH_REDIS_REST_URL` | optional | Upstash REST endpoint for server-side accounts. |
| `UPSTASH_REDIS_REST_TOKEN` | optional | Upstash REST token. |

`AUTH_TOKEN` is never sent by clients over the wire.

## Deploy

```bash
cd cloud-tunnel/vercel
npm install
npx vercel --prod
```

Set Root Directory to `vercel` in the dashboard. Multi-segment paths are handled by the rewrites in `vercel.json`.

## Security

- Upgrade only validates the subdomain; the first `register` frame must contain a valid signed `api_key`.
- HMAC and master-token comparisons use `crypto.timingSafeEqual`.
- Keys are never written to URLs or logs.
- Passwords are stored as salted `scrypt` hashes; browser-only accounts are sealed with AES-GCM (PBKDF2-SHA256, 600k iterations).
- Keys carry `iat`/`exp` (30 days by default, up to 365); expired keys are rejected.
- Sliding-window guard: 5 failed auth attempts cause a 60-second cooldown (also enforced in the browser).
- Security headers: CSP, `nosniff`, `no-referrer`, frame denial, HSTS.
