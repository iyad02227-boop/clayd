import { json, verifyApiKey, keyFromRequest, corsHeaders } from '../../lib/auth.js';

export default function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  const result = verifyApiKey(keyFromRequest(req));
  if (!result.ok) {
    json(res, 401, { ok: false, error: 'Missing or invalid API key.' });
    return;
  }
  json(res, 200, { ok: true, account: result.account });
}
