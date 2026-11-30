import crypto from 'node:crypto';

const PREFIX = 'clayd_';
export const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const LIMITS = new Map();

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

export function securityHeaders() {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'strict-transport-security': 'max-age=31536000; includeSubDomains'
  };
}

export function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store, max-age=0',
    ...securityHeaders(),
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

/* ------------------------------------------------------------------ guard
 * Per-instance sliding-window guard. Vercel serverless instances do not
 * share memory, so the browser keeps the same counter locally as well.
 */
function clientId(req) {
  const forwarded = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  return forwarded || String((req.headers && req.headers['x-real-ip']) || 'local');
}

function guardOpts(opts) {
  return {
    max: Number(opts.max) > 0 ? Number(opts.max) : 5,
    windowMs: Number(opts.windowMs) > 0 ? Number(opts.windowMs) : 60_000,
    blockMs: Number(opts.blockMs) > 0 ? Number(opts.blockMs) : 60_000
  };
}

function guardKey(req, scope) {
  return String(scope || 'auth') + ':' + clientId(req).slice(0, 120);
}

export function guardCheck(req, scope, opts = {}) {
  if (LIMITS.size > 1000) {
    const now = Date.now();
    for (const [id, item] of LIMITS) if (item.reset < now && item.blockedUntil < now) LIMITS.delete(id);
  }
  const settings = guardOpts(opts);
  const id = guardKey(req, scope);
  const now = Date.now();
  let item = LIMITS.get(id);
  if (!item || item.reset <= now) {
    item = { fails: 0, reset: now + settings.windowMs, blockedUntil: 0 };
    LIMITS.set(id, item);
  }
  if (item.blockedUntil > now) {
    return { allowed: false, blocked: true, retryAfter: Math.ceil((item.blockedUntil - now) / 1000), fails: item.fails };
  }
  if (item.fails >= settings.max) {
    item.blockedUntil = now + settings.blockMs;
    item.reset = item.blockedUntil + settings.windowMs;
    return { allowed: false, blocked: true, retryAfter: Math.ceil(settings.blockMs / 1000), fails: item.fails };
  }
  return { allowed: true, blocked: false, retryAfter: 0, fails: item.fails, remaining: settings.max - item.fails };
}

export function guardFail(req, scope, opts = {}) {
  const settings = guardOpts(opts);
  const id = guardKey(req, scope);
  const item = LIMITS.get(id) || { fails: 0, reset: Date.now() + settings.windowMs, blockedUntil: 0 };
  item.fails += 1;
  LIMITS.set(id, item);
  const missed = settings.max - item.fails;
  if (missed <= 0) {
    item.blockedUntil = Date.now() + settings.blockMs;
    item.reset = item.blockedUntil + settings.windowMs;
    return { locked: true, retryAfter: Math.ceil(settings.blockMs / 1000), fails: item.fails };
  }
  return { locked: false, retryAfter: 0, fails: item.fails, remaining: missed };
}

export function guardSuccess(req, scope) {
  LIMITS.delete(guardKey(req, scope));
}

export function guardForce(req, scope, seconds) {
  const id = guardKey(req, scope);
  const item = LIMITS.get(id) || { fails: 0, reset: Date.now() + 60_000, blockedUntil: 0 };
  item.blockedUntil = Date.now() + Math.max(1, Number(seconds) || 60) * 1000;
  LIMITS.set(id, item);
}

export function blockedResponse(res, guard) {
  json(res, 429, {
    ok: false,
    locked: true,
    retryAfter: guard.retryAfter,
    error: `Too many failed attempts. Try again in ${guard.retryAfter} seconds.`
  });
}

/* ------------------------------------------------------------------- keys */
export function passwordVerifier(email, password) {
  const material = `${String(email).trim().toLowerCase()}:${String(password)}`;
  return crypto.scryptSync(material, 'clayd-api-key-v1', 32).subarray(0, 16).toString('base64url');
}

export function ttlFrom(value) {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return DEFAULT_TTL_MS;
  return Math.min(Math.round(requested), MAX_TTL_MS);
}

export function createApiKey({ name, email, password, label, id, ttlMs, ttlDays }) {
  if (!secret()) throw new Error('AUTH_TOKEN is not configured');
  const issued = Date.now();
  const ttl = ttlMs !== undefined ? ttlFrom(ttlMs) : ttlFrom(Number(ttlDays) * 86_400_000);
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    alg: 'HS256',
    u: String(name || 'clayd-user').slice(0, 64),
    e: String(email).trim().toLowerCase(),
    p: passwordVerifier(email, password),
    iat: issued,
    exp: issued + ttl,
    ...(id ? { k: String(id).slice(0, 64) } : {}),
    ...(label ? { l: String(label).slice(0, 48) } : {})
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  return PREFIX + payload + '.' + sig;
}

export function keyFingerprint(key) {
  return crypto.createHash('sha256').update(String(key || '')).digest('hex').slice(0, 16).toUpperCase();
}

export function remainingText(ms) {
  const minutes = Math.max(0, Math.floor(Number(ms) / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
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
  const expires = Number(data.exp) || null;
  const remainingMs = expires ? Math.max(0, expires - Date.now()) : null;
  if (expires && remainingMs <= 0) return { ok: false, reason: 'expired', expires };

  return {
    ok: true,
    account: {
      name: data.u,
      email: data.e,
      created: data.iat,
      expires,
      remainingMs,
      remaining: remainingMs === null ? 'no expiry' : remainingText(remainingMs),
      fingerprint: keyFingerprint(value),
      algorithm: data.alg || 'HS256',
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
  const auth = String((req.headers && req.headers.authorization) || '');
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
