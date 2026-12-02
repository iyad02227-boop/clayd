import { json, corsHeaders } from '../../lib/auth.js';

// No registration and no password login: a key can only be issued by an
// existing valid key (POST /api/auth/key). This endpoint is a tombstone so old
// clients get a clear answer instead of a freshly minted key.
export default function handler(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }
  json(res, 410, {
    ok: false,
    error: 'Registration and password login are closed. Activate an existing API key at /login.',
    redirect: '/login'
  });
}
