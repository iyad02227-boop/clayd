# clayd relay on Vercel

Public HTTPS relay + site pages. Root Directory must be `vercel`.

## Routes

| Route | Description |
| --- | --- |
| `/`, `/signup`, `/login`, `/download` | static premium UI (inline CSS, no external requests) |
| `/api/auth/signup` | creates an HMAC-signed API key |
| `/api/auth/login` | re-derives the key from email + password |
| `/api/auth/me` | verifies a Bearer API key |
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
