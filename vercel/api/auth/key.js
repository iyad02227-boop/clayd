import crypto from 'node:crypto';
import {
  createApiKey,
  json,
  readJson,
  corsHeaders,
  keyFromRequest,
  verifyApiKey,
  verifyCredentials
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

  const current = verifyApiKey(keyFromRequest(req));
  if (!current.ok) {
    json(res, 401, { ok: false, error: 'Missing or invalid API key.' });
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  const password = String(body.password || '');
  const label = String(body.label || '').trim().slice(0, 48) || `Key ${new Date().toISOString().slice(0, 10)}`;
  if (!password) {
    json(res, 400, { ok: false, error: 'Password is required to create a new key.' });
    return;
  }

  const credentials = verifyCredentials(keyFromRequest(req), current.account.email, password);
  if (!credentials.ok) {
    json(res, 403, { ok: false, error: 'Incorrect password.' });
    return;
  }

  try {
    const id = crypto.randomUUID();
    const key = createApiKey({
      name: current.account.name,
      email: current.account.email,
      password,
      label,
      id
    });
    json(res, 200, {
      ok: true,
      key,
      label,
      id,
      account: { name: current.account.name, email: current.account.email },
      message: 'New signed API key created.'
    });
  } catch {
    json(res, 500, { ok: false, error: 'Server is missing AUTH_TOKEN.' });
  }
}
