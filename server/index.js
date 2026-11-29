import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import {
  CONTROL_PATH,
  PING_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_IN_FLIGHT,
  SUBDOMAIN_RE,
  encodeBody,
  decodeBody,
  safeHeaders
} from '../shared/protocol.js';

const PORT = Number(process.env.PORT || 8080);
const DOMAIN = String(process.env.DOMAIN || '').toLowerCase().replace(/:\d+$/, '');
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const PUBLIC_SCHEME = process.env.PUBLIC_SCHEME || 'https';
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `${PUBLIC_SCHEME}://${DOMAIN}`;
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || DEFAULT_REQUEST_TIMEOUT_MS);
const REGISTER_TIMEOUT_MS = 10_000;
const RESERVED = new Set(['www', 'api', 'admin', 'dashboard', 'console']);

if (!DOMAIN || !AUTH_TOKEN) {
  console.error('DOMAIN and AUTH_TOKEN are required. See .env.example');
  process.exit(1);
}

/** subdomain -> WebSocket client */
const tunnels = new Map();

function publicUrl(subdomain) {
  const url = new URL(PUBLIC_BASE_URL);
  url.hostname = `${subdomain}.${url.hostname}`;
  url.pathname = '';
  return url.toString().replace(/\/$/, '');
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

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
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
        const err = new Error('body too large');
        err.status = 413;
        reject(err);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

function writeUpstreamResponse(res, message) {
  const status = Number(message.statusCode) || 502;
  const headers = safeHeaders(message.headers);
  const body = decodeBody(message.body);
  try {
    res.writeHead(status, headers);
  } catch {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  }
  res.end(body);
}

function dashboard(res) {
  const rows = [...tunnels.entries()].map(([sub, ws]) => {
    const url = publicUrl(sub);
    return `<li><a href="${url}">${url}</a> <small>connected ${new Date(ws.connectedAt).toLocaleString()}</small></li>`;
  }).join('') || '<li>No active tunnels</li>';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Tunnels</title>
  <style>body{font-family:system-ui;max-width:720px;margin:3rem auto;padding:0 1rem}a{color:#2563eb}li{margin:.4rem 0}small{color:#666}</style>
  </head><body><h1>Active tunnels</h1><ul>${rows}</ul><p>Control endpoint: <code>/_tunnel/control</code></p></body></html>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function handleHttp(req, res) {
  const hostHeader = req.headers.host || '';
  const host = hostHeader.split(':')[0].toLowerCase();

  if (host === DOMAIN) {
    dashboard(res);
    return;
  }
  if (!host.endsWith(`.${DOMAIN}`)) {
    json(res, 404, { error: 'unknown-host', hint: `Use <subdomain>.${DOMAIN}` });
    return;
  }

  const subdomain = host.slice(0, -(DOMAIN.length + 1));
  if (!SUBDOMAIN_RE.test(subdomain)) {
    json(res, 400, { error: 'invalid-subdomain' });
    return;
  }

  const ws = tunnels.get(subdomain);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    json(res, 502, { error: 'tunnel-offline', subdomain });
    return;
  }
  if (ws.pending.size >= MAX_IN_FLIGHT) {
    json(res, 503, { error: 'too-many-requests', subdomain });
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    json(res, err.status || 400, { error: err.status === 413 ? 'body-too-large' : 'bad-request' });
    return;
  }

  const id = crypto.randomUUID();
  const requestMessage = {
    type: 'request',
    id,
    method: req.method,
    url: req.url,
    headers: {
      ...safeHeaders(req.headers),
      'x-forwarded-for': req.socket.remoteAddress || '',
      'x-forwarded-proto': String(req.headers['x-forwarded-proto'] || PUBLIC_SCHEME).split(',')[0].trim(),
      'x-forwarded-host': hostHeader
    },
    body: encodeBody(body)
  };

  let result;
  try {
    result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.pending.delete(id);
        reject(new Error('timeout'));
      }, REQUEST_TIMEOUT_MS);

      ws.pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });

      if (!send(ws, requestMessage)) {
        ws.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('tunnel-disconnected'));
      }
    });
  } catch (err) {
    const status = err.message === 'timeout' ? 504 : 502;
    json(res, status, { error: err.message, subdomain });
    return;
  }

  writeUpstreamResponse(res, result);
}

const server = http.createServer(handleHttp);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: Math.ceil(MAX_BODY_BYTES * 4 / 3) + 65536
});

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname !== CONTROL_PATH) {
    socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

function handleRegister(ws, message, registerTimer) {
  if (ws.registered) {
    send(ws, { type: 'error', message: 'already-registered' });
    return;
  }
  if (message.token !== AUTH_TOKEN) {
    ws.close(1008, 'unauthorized');
    return;
  }

  const subdomain = String(message.subdomain || '').toLowerCase();
  if (!SUBDOMAIN_RE.test(subdomain) || RESERVED.has(subdomain)) {
    send(ws, { type: 'error', message: 'invalid-subdomain' });
    return;
  }
  if (tunnels.has(subdomain)) {
    send(ws, { type: 'error', message: 'subdomain-taken' });
    return;
  }

  clearTimeout(registerTimer);
  tunnels.set(subdomain, ws);
  ws.subdomain = subdomain;
  ws.registered = true;
  ws.connectedAt = Date.now();

  const url = publicUrl(subdomain);
  send(ws, { type: 'registered', subdomain, url });
  console.log(`[+] ${subdomain} -> ${url}`);
}

wss.on('connection', (ws) => {
  ws.registered = false;
  ws.subdomain = null;
  ws.pending = new Map();
  ws.alive = true;

  const registerTimer = setTimeout(() => {
    if (!ws.registered) ws.close(1008, 'registration-timeout');
  }, REGISTER_TIMEOUT_MS);

  ws.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      send(ws, { type: 'error', message: 'invalid-json' });
      return;
    }

    switch (message.type) {
      case 'register':
        handleRegister(ws, message, registerTimer);
        break;
      case 'response': {
        const pending = ws.pending.get(message.id);
        if (pending) {
          ws.pending.delete(message.id);
          pending.resolve(message);
        }
        break;
      }
      case 'pong':
        ws.alive = true;
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(registerTimer);
    if (ws.subdomain && tunnels.get(ws.subdomain) === ws) {
      tunnels.delete(ws.subdomain);
      console.log(`[-] ${ws.subdomain} disconnected`);
    }
    for (const pending of ws.pending.values()) pending.reject(new Error('tunnel-disconnected'));
    ws.pending.clear();
  });

  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (!ws.alive) {
      ws.terminate();
      continue;
    }
    ws.alive = false;
    send(ws, { type: 'ping' });
  }
}, PING_INTERVAL_MS);
heartbeat.unref();

server.listen(PORT, () => {
  console.log(`Tunnel edge listening on :${PORT}`);
  console.log(`Base domain: ${DOMAIN}`);
  console.log(`Public URL sample: ${publicUrl('myapp')}`);
});
