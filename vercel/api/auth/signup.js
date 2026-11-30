import { json, corsHeaders } from '../../lib/auth.js';

// Registration is closed. Clayd has no accounts to create: the only way in is
// an already issued, signed API key. This endpoint is kept as a clear tombstone.
export default function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  json(res, 410, {
    ok: false,
    error: 'Registration is closed. Enter an existing API key at /login.',
    redirect: '/login'
  });
}
