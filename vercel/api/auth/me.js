import {
  json,
  verifyApiKey,
  keyFromRequest,
  corsHeaders,
  guardCheck,
  guardFail,
  guardSuccess,
  blockedResponse
} from '../../lib/auth.js';

const ERRORS = {
  'invalid-key': 'This is not a valid Clayd API key.',
  'unauthorized': 'The key signature was rejected.',
  'server-misconfigured': 'The relay has no signing secret configured.',
  'expired': 'This API key has expired. Issue a new one from the dashboard or CLI.'
};

export default function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  const guard = guardCheck(req, 'auth-me');
  if (!guard.allowed) {
    blockedResponse(res, guard);
    return;
  }

  const key = keyFromRequest(req);
  const result = verifyApiKey(key);
  if (!result.ok) {
    const missed = guardFail(req, 'auth-me');
    json(res, result.reason === 'server-misconfigured' ? 500 : 401, {
      ok: false,
      success: false,
      reason: result.reason,
      error: ERRORS[result.reason] || 'The API key was rejected.',
      attempts: missed.fails,
      remainingAttempts: missed.remaining || 0,
      locked: Boolean(missed.locked),
      retryAfter: missed.retryAfter || 0
    });
    return;
  }

  guardSuccess(req, 'auth-me');
  json(res, 200, {
    ok: true,
    success: true,
    message: 'API key accepted.',
    account: result.account,
    expires: result.account.expires,
    remainingMs: result.account.remainingMs,
    remaining: result.account.remaining,
    fingerprint: result.account.fingerprint
  });
}
