import { createApiKey, json, readJson, validateSignup, corsHeaders } from '../../lib/auth.js';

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

  const input = validateSignup(body);
  if (input.error) {
    json(res, 400, { ok: false, error: input.error });
    return;
  }

  try {
    const key = createApiKey(input);
    json(res, 200, {
      ok: true,
      key,
      account: { name: input.name, email: input.email },
      message: 'Account created. Save this API key — it is your credential.'
    });
  } catch {
    json(res, 500, { ok: false, error: 'Server is missing AUTH_TOKEN.' });
  }
}
