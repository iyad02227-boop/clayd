import {
  createApiKey,
  json,
  readJson,
  verifyApiKey,
  corsHeaders,
  guardCheck,
  guardFail,
  guardSuccess,
  blockedResponse
} from '../../lib/auth.js';

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    json(res, 405, { ok: false, error: 'Use POST.' });
    return;
  }

  const guard = guardCheck(req, 'auth-login', { max: 5, windowMs: 60_000, blockMs: 60_000 });
  if (!guard.allowed) {
    blockedResponse(res, guard);
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
  const password = String(body.password || '').slice(0, 128);
  if (!email || !password) {
    json(res, 400, { ok: false, error: 'Email and password are required.' });
    return;
  }
  // A login only re-derives a key that was previously issued. No account is created here.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const missed = guardFail(req, 'auth-login');
    json(res, 401, {
      ok: false, error: 'Invalid credentials.', attempts: missed.fails,
      remainingAttempts: missed.remaining || 0, locked: Boolean(missed.locked), retryAfter: missed.retryAfter || 0
    });
    return;
  }

  try {
    // The key is derived from the credentials, so no plaintext password is stored.
    const ttlDays = Math.min(365, Math.max(1, Number(body.ttlDays) || 30));
    const key = createApiKey({ name: email.split('@')[0], email, password, ttlDays });
    const verified = verifyApiKey(key);
    guardSuccess(req, 'auth-login');
    json(res, 200, {
      ok: true,
      success: true,
      message: 'Key issued successfully.',
      key,
      account: verified.account,
      expires: verified.account.expires,
      remaining: verified.account.remaining
    });
  } catch {
    json(res, 500, { ok: false, error: 'Server is missing AUTH_TOKEN.' });
  }
}
