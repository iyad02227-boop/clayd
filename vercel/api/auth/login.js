import { createApiKey, json, readJson, verifyApiKey, corsHeaders } from '../../lib/auth.js';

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

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    json(res, error.status || 400, { ok: false, error: error.message });
    return;
  }

  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || !password) {
    json(res, 400, { ok: false, error: 'Email and password are required.' });
    return;
  }

  try {
    // The key is derived from the credentials, so no plaintext password is stored.
    const key = createApiKey({ name: email.split('@')[0], email, password });
    const verified = verifyApiKey(key);
    json(res, 200, { ok: true, key, account: verified.account });
  } catch {
    json(res, 500, { ok: false, error: 'Server is missing AUTH_TOKEN.' });
  }
}
