# clayd relay on Vercel

Public HTTPS relay + site pages. Root Directory must be `vercel`.

## Routes

| Route | Description |
| --- | --- |
| `/`, `/login`, `/download`, `/app` | static premium UI (inline CSS, no external requests) |
| `/signup` | 302 redirect to `/login` — registration is closed |
| `/api/auth/signup` | tombstone: 410, no account creation |
| `/api/auth/login` | re-issues a key from email + password with optional `ttlDays` |
| `/api/auth/key` | signs an extra key after password verification |
| `/api/auth/me` | verifies a Bearer key; returns account, expiry, remaining time and fingerprint |
| `/api/tunnel/health` | health + active tunnel count |
| `/api/tunnel/control` | WebSocket control channel (auth on first frame) |
| `/api/tunnel/:name/...` | public request forwarding |

## Environment

`AUTH_TOKEN` (Production secret) is the HMAC signing key. It is no longer sent by clients over the wire.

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
- Passwords are converted to a `scrypt` verifier and are not stored.
- Keys carry `iat`/`exp` (30 days by default, up to 365); expired keys are rejected.
- Sliding-window guard: 5 failed auth attempts cause a 60-second cooldown (also enforced in the browser).
- Security headers: CSP, `nosniff`, `no-referrer`, frame denial, HSTS.
