export const CONTROL_PATH = '/_tunnel/control';
export const PING_INTERVAL_MS = 25_000;
export const PONG_TIMEOUT_MS = 70_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_IN_FLIGHT = 64;
export const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const DROP_HEADERS = new Set([
  'connection',
  'proxy-connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'host',
  'te',
  'trailer'
]);

export function encodeBody(buffer) {
  return Buffer.from(buffer).toString('base64');
}

export function decodeBody(base64) {
  return Buffer.from(base64 || '', 'base64');
}

export function safeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (DROP_HEADERS.has(lower) || value === undefined || value === null) continue;
    out[lower] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return out;
}
