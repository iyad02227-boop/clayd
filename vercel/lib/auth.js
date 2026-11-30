import crypto from 'node:crypto';

const PREFIX = 'clayd_';

function secret() {
  return String(process.env.AUTH_TOKEN || '');
}

function safeEqualText(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'Content-Type,Authorization'
  };
}

export function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...corsHeaders()
  });
  res.end(text);
}

export function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        failed = true;
        const error = new Error('payload too large');
        error.status = 413;
        reject(error);
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (failed || !size) {
        if (!failed) resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const error = new Error('invalid json');
        error.status = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

export function passwordVerifier(email, password) {
  const material = `${String(email).trim().toLowerCase()}:${String(password)}`;
  return crypto.scryptSync(material, 'clayd-api-key-v1', 32).subarray(0, 16).toString('base64url');
}

export function createApiKey({ name, email, password, label, id }) {
  if (!secret()) throw new Error('AUTH_TOKEN is not configured');
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    u: String(name || 'clayd-user').slice(0, 64),
    e: String(email).trim().toLowerCase(),
    p: passwordVerifier(email, password),
    iat: Date.now(),
    ...(id ? { k: String(id).slice(0, 64) } : {}),
    ...(label ? { l: String(label).slice(0, 48) } : {})
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  return PREFIX + payload + '.' + sig;
}

export function verifyApiKey(key) {
  const value = String(key || '');
  if (!value.startsWith(PREFIX)) return { ok: false, reason: 'invalid-key' };
  const dot = value.indexOf('.', PREFIX.length);
  if (dot < 0) return { ok: false, reason: 'invalid-key' };
  const payload = value.slice(PREFIX.length, dot);
  const sig = value.slice(dot + 1);
  if (!secret()) return { ok: false, reason: 'server-misconfigured' };

  const expected = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  if (!safeEqualText(sig, expected)) return { ok: false, reason: 'unauthorized' };

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid-key' };
  }
  if (data.v !== 1 || typeof data.e !== 'string' || typeof data.u !== 'string') {
    return { ok: false, reason: 'invalid-key' };
  }
  return {
    ok: true,
    account: {
      name: data.u,
      email: data.e,
      created: data.iat,
      id: data.k || '',
      label: data.l || ''
    }
  };
}

export function verifyCredentials(key, email, password) {
  const result = verifyApiKey(key);
  if (!result.ok) return { ok: false, reason: result.reason };
  const dot = String(key).indexOf('.', PREFIX.length);
  const data = JSON.parse(Buffer.from(String(key).slice(PREFIX.length, dot), 'base64url').toString('utf8'));
  if (!safeEqualText(data.p, passwordVerifier(email, password))) {
    return { ok: false, reason: 'invalid-credentials' };
  }
  return result;
}

export function isMasterToken(token) {
  const expected = secret();
  return Boolean(expected) && safeEqualText(token, expected);
}

export function keyFromRequest(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const url = new URL(req.url || '/', 'http://localhost');
  return url.searchParams.get('key') || '';
}

export function validateSignup(body) {
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (name.length < 2 || name.length > 40) return { error: 'Name must be 2-40 characters.' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return { error: 'Enter a valid email address.' };
  if (password.length < 8 || password.length > 128) return { error: 'Password must be 8-128 characters.' };
  return { name, email, password };
}
