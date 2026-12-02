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
  signupMode,
  inviteMatches,
  validateName,
  validatePassword,
  accountEmail,
  storageEnabled,
  createAccount
} from '../../lib/accounts.js';

function clampTtlDays(value) {
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0) return 30;
  return Math.min(365, Math.max(1, Math.round(days)));
}

function reply(res, payload) {
  json(res, 200, {
    ok: true,
    success: true,
    message: payload.storage
      ? 'Account created. Your API key is ready.'
      : 'Account created on this browser. Your API key is sealed with your password.',
    key: payload.key,
    storage: payload.storage,
    mode: payload.storage ? 'server' : 'local',
    account: payload.verified.account,
    expires: payload.verified.account.expires,
    remaining: payload.verified.account.remaining,
    fingerprint: payload.verified.account.fingerprint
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

  const guard = guardCheck(req, 'auth-signup');
  if (!guard.allowed) {
    blockedResponse(res, guard);
    return;
  }

  const mode = signupMode();
  if (mode === 'closed') {
    json(res, 503, {
      ok: false,
      code: 'signup-closed',
      error: 'Registration is closed. The relay owner must set SIGNUP_CODE to open invite-only sign-up.'
    });
    return;
  }

  let body;
  try {
    body = await readJson(req, 4096);
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  if (!inviteMatches(body.invite)) {
    const missed = guardFail(req, 'auth-signup');
    json(res, 403, {
      ok: false,
      error: 'Invalid invite code.',
      attempts: missed.fails,
      remainingAttempts: missed.remaining || 0,
      locked: Boolean(missed.locked),
      retryAfter: missed.retryAfter || 0
    });
    return;
  }

  const nameCheck = validateName(body.name);
  if (nameCheck.error) {
    json(res, 400, { ok: false, error: nameCheck.error });
    return;
  }
  const passwordCheck = validatePassword(body.password);
  if (passwordCheck.error) {
    json(res, 400, { ok: false, error: passwordCheck.error });
    return;
  }

  const name = nameCheck.name;
  const email = accountEmail(name);
  const storage = storageEnabled();

  let key;
  try {
    key = createApiKey({
      name,
      email,
      password: passwordCheck.password,
      label: 'Web account',
      id: crypto.randomUUID(),
      ttlDays: clampTtlDays(body.ttlDays)
    });
  } catch {
    json(res, 500, { ok: false, error: 'The relay is missing its signing secret (AUTH_TOKEN).' });
    return;
  }

  if (storage) {
    try {
      const created = await createAccount(name, email, passwordCheck.password);
      if (!created) {
        json(res, 409, { ok: false, error: 'That name is already registered. Choose another one.' });
        return;
      }
    } catch {
      json(res, 503, {
        ok: false,
        error: 'Account storage is unavailable. Try again in a moment.'
      });
      return;
    }
  }

  const verified = verifyApiKey(key);
  guardSuccess(req, 'auth-signup');
  reply(res, { key, storage, verified });
}
