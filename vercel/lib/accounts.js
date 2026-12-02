import crypto from 'node:crypto';

/**
 * Account records for the hosted sign-up flow.
 *
 * Two modes:
 *  - server: a free Upstash Redis REST database holds {salt, hash, created}.
 *    Nothing else is stored. Passwords are scrypt-hashed, never encrypted
 *    reversibly, and API keys are minted on demand instead of being stored.
 *  - local: no database is configured. The relay still issues a signed key at
 *    sign-up, but the browser keeps the only copy inside a password-sealed
 *    vault (see /clayd-vault.js). Logging in on another device then requires
 *    the key itself.
 */

const STORE_KEY = 'clayd:accounts';
const RESERVED_NAMES = new Set([
  'control', 'health', 'admin', 'api', 'app', 'signup', 'login',
  'download', 'list', 'stop', 'www', 'mail', 'root', 'support'
]);
const NAME_RE = /^[a-z0-9][a-z0-9_-]{2,31}$/;
const PASSWORD_MIN = 10;
const PASSWORD_MAX = 128;
const SCRYPT_KEYLEN = 32;

export function signupCode() {
  return String(process.env.SIGNUP_CODE || '');
}

/**
 * closed - no SIGNUP_CODE: the relay never mints accounts from the web.
 * invite - SIGNUP_CODE is set: registration needs the invite code.
 * Storage is reported separately; without it the browser keeps a sealed vault.
 */
export function signupMode() {
  return signupCode() ? 'invite' : 'closed';
}

export function inviteMatches(input) {
  const expected = signupCode();
  if (!expected) return false;
  const left = crypto.createHash('sha256').update(String(input || '')).digest();
  const right = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(left, right);
}

export function validateName(raw) {
  const name = String(raw || '').trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    return {
      error: 'Name must be 3-32 characters: lowercase letters, digits, "-" or "_", starting with a letter or digit.'
    };
  }
  if (RESERVED_NAMES.has(name)) return { error: 'That name is reserved. Choose another one.' };
  return { name };
}

export function validatePassword(raw) {
  const password = String(raw || '');
  if (password.length < PASSWORD_MIN) return { error: `Password must be at least ${PASSWORD_MIN} characters.` };
  if (password.length > PASSWORD_MAX) return { error: `Password must be at most ${PASSWORD_MAX} characters.` };
  return { password };
}

export function accountEmail(name) {
  return `${name}@clayd.local`;
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('base64url');
  return { salt, hash };
}

export function verifyPassword(password, record) {
  if (!record || typeof record.salt !== 'string' || typeof record.hash !== 'string') {
    // Burn the same work as a real check so a missing user is not obviously
    // faster than a wrong password.
    crypto.scryptSync(String(password || ''), 'clayd-missing-account', SCRYPT_KEYLEN);
    return false;
  }
  const expected = Buffer.from(record.hash, 'base64url');
  const actual = crypto.scryptSync(String(password || ''), record.salt, SCRYPT_KEYLEN);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function storeConfig() {
  const url = String(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '').replace(/\/+$/, '');
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '');
  return url && token ? { url, token } : null;
}

export function storageEnabled() {
  return Boolean(storeConfig());
}

async function command(args) {
  const cfg = storeConfig();
  if (!cfg) throw new Error('account storage is not configured');
  const response = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfg.token}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error(`account storage returned ${response.status}`);
  const data = await response.json();
  if (data && data.error) throw new Error(String(data.error));
  return data ? data.result : null;
}

export async function createAccount(name, email, password) {
  const { salt, hash } = hashPassword(password);
  const record = {
    v: 1,
    name,
    email,
    salt,
    hash,
    created: Date.now()
  };
  const added = await command(['HSETNX', STORE_KEY, name, JSON.stringify(record)]);
  return added === 1 || added === '1';
}

export async function getAccount(name) {
  const raw = await command(['HGET', STORE_KEY, name]);
  if (!raw) return null;
  try {
    const record = JSON.parse(raw);
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}
