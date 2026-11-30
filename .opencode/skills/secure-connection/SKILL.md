---
name: secure-connection
description: Harden a WebSocket tunnel with TLS enforcement, HMAC API keys and constant-time verification.
---

# Secure connection skill (local project copy)

Applied to the clayd relay + client.

## Rules
1. **TLS always** for public relays: client rejects `ws://` unless the host is loopback or `--allow-insecure-server` is set. Tokens never travel in URLs.
2. **API key auth**: keys are `clayd_<base64url payload>.<base64url HMAC-SHA256>`. Payload includes version, account, creation time and a password verifier. Server signs with `AUTH_TOKEN`.
3. **Constant-time compare**: use `crypto.timingSafeEqual` for HMAC and master-token checks. Never `===` on secrets.
4. **Auth on first frame**: upgrade only validates the subdomain; the first `register` message must contain a valid `api_key`. Unauthorized sockets are closed with code 1008.
5. **No secret logging**: never print keys in relay logs; print only key id / account name.
6. **Password handling**: derive a verifier with `scrypt`, never store plaintext passwords. The key itself is the bearer credential.
7. **Headers**: strip hop-by-hop headers before forwarding; keep `x-forwarded-*` for the local service.
