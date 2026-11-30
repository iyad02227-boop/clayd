import crypto from 'node:crypto';
import {
  createApiKey,
  json,
  readJson,
  corsHeaders,
  keyFromRequest,
  verifyApiKey,
  verifyCredentials,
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

  const guard = guardCheck(req, 'auth-key');
  if (!guard.allowed) {
    blockedResponse(res, guard);
    return;
  }

  const presented = keyFromRequest(req);
  const current = verifyApiKey(presented);
  if (!current.ok) {
    guardFail(req, 'auth-key');
    json(res, 401, {
      ok: false,
      error: current.reason === 'expired' ? 'This API key has expired.' : 'Missing or invalid API key.',
      reason: current.reason
    });
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  const password = String(body.password || '').slice(0, 128);
  const label = String(body.label || '').trim().slice(0, 48) || `Key ${new Date().toISOString().slice(0, 10)}`;
  if (!password) {
    json(res, 400, { ok: false, error: 'Password is required to create a new key.' });
    return;
  }

  const credentials = verifyCredentials(presented, current.account.email, password);
  if (!credentials.ok) {
    const missed = guardFail(req, 'auth-key');
    json(res, 403, {
      ok: false,
      error: 'Incorrect password.',
      attempts: missed.fails,
      remainingAttempts: missed.remaining || 0,
      locked: Boolean(missed.locked),
      retryAfter: missed.retryAfter || 0
    });
    return;
  }

  try {
    const id = crypto.randomUUID();
    const ttlDays = Math.min(365, Math.max(1, Number(body.ttlDays) || 30));
    const key = createApiKey({
      name: current.account.name,
      email: current.account.email,
      password,
      label,
      id,
      ttlDays
    });
    const check = verifyApiKey(key);
    guardSuccess(req, 'auth-key');
    json(res, 200, {
      ok: true,
      success: true,
      message: 'New signed API key created.',
      key,
      label,
      id,
      account: check.account,
      expires: check.account.expires,
      remaining: check.account.remaining
    });
  } catch {
    json(res, 500, { ok: false, error: 'Server is missing AUTH_TOKEN.' });
  }
}
