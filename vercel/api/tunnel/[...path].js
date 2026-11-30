import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  verifyApiKey, isMasterToken, keyFromRequest,
  guardCheck, guardFail, guardSuccess
} from '../../lib/auth.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(['control', 'health', 'admin', 'list', 'stop']);
const DROP = new Set([
  'host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding',
  'upgrade', 'content-length', 'te', 'trailer'
]);

/** name -> { ws, account, requests, started } */
const tunnels = new Map();
/** request id -> { resolve, reject, timer, ws } */
const pending = new Map();

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

function toBase64(buffer) {
  return buffer.toString('base64');
}

function fromBase64(value) {
  return Buffer.from(value || '', 'base64');
}

function headersToObject(headers, extra = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const lower = key.toLowerCase();
    if (DROP.has(lower) || value === undefined || value === null) continue;
    out[lower] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return { ...out, ...extra };
}

function writeHeaders(res, status, headers) {
  const clean = headersToObject(headers);
  try {
    res.writeHead(status, clean);
  } catch {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('body too large');
        error.status = 413;
        reject(error);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

function rejectPendingFor(ws, reason) {
  for (const [id, entry] of pending) {
    if (entry.ws !== ws) continue;
    clearTimeout(entry.timer);
    pending.delete(id);
    entry.reject(new Error(reason));
  }
}

function send(ws, payload) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: Math.ceil(MAX_BODY_BYTES * 4 / 3) + 65536
});

wss.on('connection', (ws, request, info) => {
  const { name, host, scheme } = info;
  let authorized = false;
  const authTimer = setTimeout(() => {
    if (!authorized) ws.close(1008, 'unauthorized');
  }, 10_000);

  function authorize(account) {
    if (authorized) return;
    authorized = true;
    clearTimeout(authTimer);
    const existing = tunnels.get(name);
    if (existing && existing.ws.readyState === WebSocket.OPEN && existing.ws !== ws) {
      existing.ws.close(1000, 'replaced');
    }
    tunnels.set(name, {
      ws,
      account: { name: account.name || 'clayd-user', email: account.email || '' },
      requests: 0,
      started: Date.now()
    });
    send(ws, {
      type: 'registered',
      subdomain: name,
      url: `${scheme}://${host}/api/tunnel/${name}/`,
      account: account.name || 'clayd-user'
    });
  }

  ws.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (!authorized) {
      if (message.type !== 'register') return;
      const guard = guardCheck(request, 'tunnel-register', { max: 5, windowMs: 60_000, blockMs: 60_000 });
      if (!guard.allowed) {
        clearTimeout(authTimer);
        send(ws, { type: 'error', message: `cooldown:${guard.retryAfter}` });
        setTimeout(() => ws.close(1008, 'cooldown'), 25);
        return;
      }
      const result = verifyApiKey(message.api_key);
      if (result.ok) {
        guardSuccess(request, 'tunnel-register');
        authorize(result.account);
        return;
      }
      // Legacy master secret is accepted only for local/self-hosted relays.
      if (isMasterToken(message.token)) {
        guardSuccess(request, 'tunnel-register');
        authorize({ name: 'legacy-master', email: '' });
        return;
      }
      const missed = guardFail(request, 'tunnel-register');
      clearTimeout(authTimer);
      send(ws, {
        type: 'error',
        message: missed.locked ? `cooldown:${missed.retryAfter}` : 'unauthorized'
      });
      setTimeout(() => ws.close(1008, missed.locked ? 'cooldown' : 'unauthorized'), 25);
      return;
    }

    if (message.type === 'response') {
      const entry = pending.get(message.id);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(message.id);
        entry.resolve(message);
      }
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    const entry = tunnels.get(name);
    if (entry && entry.ws === ws) tunnels.delete(name);
    rejectPendingFor(ws, 'tunnel-disconnected');
  });

  ws.on('error', () => {});
});

async function handlePublicRequest(req, res, url, parts) {
  const name = parts[2];
  if (!name || RESERVED.has(name) || !SUBDOMAIN_RE.test(name)) {
    json(res, 404, { error: 'invalid-tunnel-name' });
    return;
  }

  const entry = tunnels.get(name);
  const ws = entry && entry.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    json(res, 502, { error: 'tunnel-offline', name });
    return;
  }
  entry.requests += 1;
  if (pending.size >= 64) {
    json(res, 503, { error: 'too-many-requests' });
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    json(res, error.status || 400, { error: error.status === 413 ? 'body-too-large' : 'bad-request' });
    return;
  }

  // Vercel's non-Next.js file routing only handles one dynamic segment.
  // Multi-segment URLs are rewritten to /api/tunnel/<name>?__path=/<rest>/.
  const search = new URLSearchParams(url.search);
  // Vercel injects "...path" for the dynamic function route; never forward it.
  for (const key of [...search.keys()]) {
    if (key === '__path' || key.startsWith('...')) search.delete(key);
  }
  const internalPath = url.searchParams.get('__path');
  const pathname = internalPath !== null
    ? (internalPath.startsWith('/') ? internalPath : '/' + internalPath)
    : '/' + parts.slice(3).join('/');

  // Hosted dashboard control calls travel through the tunnel itself so they
  // reach the same relay instance that holds the WebSocket connection.
  if (pathname.startsWith('/__clayd/')) {
    const auth = verifyApiKey(keyFromRequest(req));
    if (!auth.ok) {
      json(res, 401, { ok: false, error: 'Missing or invalid API key.' });
      return;
    }
    if (entry.account.email && auth.account.email !== entry.account.email) {
      json(res, 403, { ok: false, error: 'This tunnel belongs to another account.' });
      return;
    }
  }

  const query = search.toString();
  const path = `${pathname}${query ? '?' + query : ''}`;
  const id = crypto.randomUUID();

  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve(null);
    }, REQUEST_TIMEOUT_MS);

    pending.set(id, { resolve, reject, timer, ws });

    const message = {
      type: 'request',
      id,
      method: req.method,
      url: path,
      headers: headersToObject(req.headers, {
        'x-forwarded-proto': String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim(),
        'x-forwarded-host': req.headers.host || '',
        'x-forwarded-for': req.headers['x-forwarded-for'] || ''
      }),
      body: toBase64(body)
    };

    if (!send(ws, message)) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error('tunnel-disconnected'));
    }
  }).catch(() => null);

  if (!result) {
    json(res, 504, { error: 'tunnel-timeout-or-disconnected', name });
    return;
  }

  res.statusCode = Number(result.statusCode) || 502;
  writeHeaders(res, res.statusCode, result.headers);
  res.end(fromBase64(result.body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  if (parts[0] === 'api' && parts[1] === 'tunnel' && parts[2] === 'health') {
    json(res, 200, {
      ok: true,
      service: 'clayd-vercel-relay',
      auth: 'api-key',
      tunnels: tunnels.size
    });
    return;
  }

  if (parts[0] === 'api' && parts[1] === 'tunnel' && parts[2] === 'list') {
    const auth = verifyApiKey(keyFromRequest(req));
    if (!auth.ok) {
      json(res, 401, { ok: false, error: 'Missing or invalid API key.' });
      return;
    }
    const email = auth.account.email;
    const list = [...tunnels.entries()]
      .filter(([, entry]) => entry.account.email === email)
      .map(([name, entry]) => ({
        name,
        account: entry.account.name,
        requests: entry.requests,
        started: new Date(entry.started).toISOString(),
        url: `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}/api/tunnel/${name}/`
      }));
    json(res, 200, { ok: true, tunnels: list });
    return;
  }

  if (parts[0] === 'api' && parts[1] === 'tunnel' && parts[2] === 'stop') {
    const auth = verifyApiKey(keyFromRequest(req));
    if (!auth.ok) {
      json(res, 401, { ok: false, error: 'Missing or invalid API key.' });
      return;
    }
    const name = String(new URL(req.url, 'http://localhost').searchParams.get('name') || '');
    const entry = tunnels.get(name);
    if (!entry || entry.account.email !== auth.account.email) {
      json(res, 404, { ok: false, error: 'Tunnel not found.' });
      return;
    }
    try {
      send(entry.ws, { type: 'stop' });
      entry.ws.close(1000, 'stopped-by-api');
    } catch {}
    tunnels.delete(name);
    json(res, 200, { ok: true, stopped: name });
    return;
  }

  if (parts[2] === 'control') {
    json(res, 426, { error: 'websocket-required' });
    return;
  }

  handlePublicRequest(req, res, url, parts).catch(() => {
    json(res, 500, { error: 'internal-error' });
  });
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }

  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'tunnel' || parts[2] !== 'control') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  // Authentication happens in the first WebSocket frame, so the API key
  // never appears in a URL, a proxy log or a browser history entry.
  const name = (url.searchParams.get('subdomain') || '').toLowerCase();
  if (!SUBDOMAIN_RE.test(name) || RESERVED.has(name)) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  const host = req.headers.host || url.host;
  const scheme = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, { name, host, scheme });
  });
});

export default server;
