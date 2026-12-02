import crypto from 'node:crypto';
import {
  createApiKey,
  verifyApiKey,
  json,
  readJson,
  corsHeaders,
  guardCheck,
  guardFail,
  guardSuccess,
  blockedResponse
} from '../../lib/auth.js';
import {
  validateName,
  validatePassword,
  accountEmail,
  storageEnabled,
  getAccount,
  verifyPassword
} from '../../lib/accounts.js';

function clampTtlDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) return 30;
  return Math.min(365, Math.max(1, Math.round(days)));
}

function reject(res, missed) {
  json(res, 401, {
    ok: false,
    error: 'Wrong name or password.',
    attempts: missed.fails,
    remainingAttempts: missed.remaining || 0,
    locked: Boolean(missed.locked),
    retryAfter: missed.retryAfter || 0
  });
}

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

  const guard = guardCheck(req, 'auth-login');
  if (!guard.allowed) {
    blockedResponse(res, guard);
    return;
  }

  let body;
  try {
    body = await readJson(req, 4096);
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  if (!storageEnabled()) {
    json(res, 409, {
      ok: false,
      code: 'local-only',
      error: 'This relay has no account database. Sign in with the account saved in this browser, or activate an API key.'
    });
    return;
  }

  const nameCheck = validateName(body.name);
  const passwordCheck = validatePassword(body.password);
  if (nameCheck.error || passwordCheck.error) {
    reject(res, guardFail(req, 'auth-login'));
    return;
  }

  const name = nameCheck.name;
  let record;
  try {
    record = await getAccount(name);
  } catch {
    json(res, 503, { ok: false, error: 'Account storage is unavailable. Try again in a moment.' });
    return;
  }

  if (!record || !verifyPassword(passwordCheck.password, record)) {
    reject(res, guardFail(req, 'auth-login'));
    return;
  }

  let key;
  try {
    key = createApiKey({
      name,
      email: record.email || accountEmail(name),
      password: passwordCheck.password,
      label: 'Web login',
      id: crypto.randomUUID(),
      ttlDays: clampTtlDays(body.ttlDays)
    });
  } catch {
    json(res, 500, { ok: false, error: 'The relay is missing its signing secret (AUTH_TOKEN).' });
    return;
  }

  const verified = verifyApiKey(key);
  guardSuccess(req, 'auth-login');
  json(res, 200, {
    ok: true,
    success: true,
    message: 'Signed in. A fresh API key was issued.',
    key,
    storage: true,
    mode: 'server',
    account: verified.account,
    expires: verified.account.expires,
    remaining: verified.account.remaining,
    fingerprint: verified.account.fingerprint
  });
}
