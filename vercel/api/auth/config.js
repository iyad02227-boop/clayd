import { json, corsHeaders } from '../../lib/auth.js';
import { signupMode, storageEnabled } from '../../lib/accounts.js';

export default function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: 'Use GET.' });
    return;
  }

  const mode = signupMode();
  json(res, 200, {
    ok: true,
    signup: mode,
    storage: storageEnabled(),
    inviteRequired: mode === 'invite',
    open: mode !== 'closed'
  });
}
