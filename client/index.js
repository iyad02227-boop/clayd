import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';
import {
  CONTROL_PATH,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_BODY_BYTES,
  encodeBody,
  decodeBody,
  safeHeaders
} from '../shared/protocol.js';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (key === 'insecure' || key === 'insecure-server' || key === 'allow-insecure-server') out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const SERVER = args.server || process.env.TUNNEL_SERVER || `ws://127.0.0.1:8080${CONTROL_PATH}`;
const API_KEY = args['api-key'] || args.token || process.env.CLAYD_API_KEY || process.env.AUTH_TOKEN || '';
const SUBDOMAIN = String(args.subdomain || process.env.SUBDOMAIN || '').toLowerCase();
const TARGET = args.target || process.env.TARGET || 'http://127.0.0.1:3000';

if (!API_KEY || !SUBDOMAIN) {
  console.error(`Usage:
  node client/index.js --server wss://relay.example.com/api/tunnel/control \\
    --api-key <CLAYD_API_KEY> --subdomain myapp --target http://127.0.0.1:3000

Options:
  --server              WebSocket control URL of the relay
  --api-key             signed API key from /signup (required)
  --token               legacy shared secret (self-hosted relays only)
  --subdomain           public name to claim
  --target              local URL to expose
  --insecure            ignore TLS errors of the local target
  --insecure-server     allow ws:// for a non-local relay
  --allow-insecure-server  alias of --insecure-server
Environment equivalents: TUNNEL_SERVER, CLAYD_API_KEY, SUBDOMAIN, TARGET`);
  process.exit(1);
}

const serverUrl = new URL(SERVER);
const isLocalServer = ['localhost', '127.0.0.1', '::1'].includes(serverUrl.hostname);
if (serverUrl.protocol === 'ws:' && !isLocalServer &&
    !(args['insecure-server'] || args['allow-insecure-server'])) {
  console.error('Refusing an unencrypted ws:// relay. Use wss:// or --allow-insecure-server.');
  process.exit(1);
}

let target;
try {
  target = new URL(TARGET);
} catch {
  console.error(`Invalid --target URL: ${TARGET}`);
  process.exit(1);
}

function controlUrl(server, subdomain) {
  const url = new URL(server);
  url.searchParams.set('subdomain', subdomain);
  // Self-hosted relays still read the shared secret from the upgrade URL.
  // The public Vercel relay ignores this and authenticates the first frame.
  if (isLocalServer) url.searchParams.set('token', API_KEY);
  return url.toString();
}

let ws = null;
let retryDelay = 1000;
let stop = false;
let publicUrl = '';
let requests = 0;
const startedAt = Date.now();

function log(message) {
  console.log(`[tunnel] ${message}`);
}

function send(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function sendError(id, statusCode, message) {
  const body = JSON.stringify({ error: message });
  send({
    type: 'response',
    id,
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: encodeBody(Buffer.from(body))
  });
}

function sendJson(id, statusCode, body) {
  send({
    type: 'response',
    id,
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: encodeBody(Buffer.from(JSON.stringify(body)))
  });
}

function handleControlRequest(message, pathname) {
  if (pathname === '/__clayd/ping' || pathname === '/__clayd/info') {
    sendJson(message.id, 200, {
      ok: true,
      name: SUBDOMAIN,
      target: TARGET,
      publicUrl,
      requests,
      started: new Date(startedAt).toISOString()
    });
    return;
  }
  if (pathname === '/__clayd/stop') {
    sendJson(message.id, 200, { ok: true, stopped: SUBDOMAIN });
    setTimeout(() => {
      log('stopped by dashboard');
      stop = true;
      ws.close();
    }, 50);
    return;
  }
  sendError(message.id, 404, 'unknown clayd control path');
}

function forwardRequest(message) {
  requests += 1;
  const body = decodeBody(message.body);
  const transport = target.protocol === 'https:' ? https : http;
  const options = {
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: message.method,
    path: message.url,
    headers: { ...safeHeaders(message.headers), host: target.host }
  };

  if (body.length) options.headers['content-length'] = String(body.length);
  if (args.insecure && target.protocol === 'https:') options.rejectUnauthorized = false;

  const upstream = transport.request(options, (upstreamRes) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    upstreamRes.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    upstreamRes.on('end', () => {
      if (tooLarge) {
        sendError(message.id, 502, 'upstream response too large');
        return;
      }
      send({
        type: 'response',
        id: message.id,
        statusCode: upstreamRes.statusCode || 502,
        headers: safeHeaders(upstreamRes.headers),
        body: encodeBody(Buffer.concat(chunks))
      });
    });
  });

  upstream.setTimeout(DEFAULT_REQUEST_TIMEOUT_MS, () => {
    upstream.destroy(new Error('upstream timeout'));
  });
  upstream.on('error', (err) => {
    sendError(message.id, 502, `upstream error: ${err.message}`);
  });

  if (body.length) upstream.write(body);
  upstream.end();
}

function handleMessage(message) {
  switch (message.type) {
    case 'registered':
      publicUrl = message.url;
      log(`ready -> ${publicUrl}`);
      log(`forwarding to ${TARGET}`);
      break;
    case 'error':
      log(`server error: ${message.message}`);
      if (['subdomain-taken', 'unauthorized', 'invalid-subdomain', 'invalid-json'].includes(message.message)) {
        stop = true;
        ws.close();
      }
      break;
    case 'ping':
      send({ type: 'pong' });
      break;
    case 'stop':
      log('stopped by dashboard');
      stop = true;
      ws.close();
      break;
    case 'request':
      try {
        const pathname = String(message.url || '').split('?')[0];
        if (pathname.startsWith('/__clayd/')) handleControlRequest(message, pathname);
        else forwardRequest(message);
      } catch (err) {
        sendError(message.id, 500, `client error: ${err.message}`);
      }
      break;
    default:
      break;
  }
}

function connect() {
  if (stop) return;

  const options = {};
  if (args['insecure-server']) options.rejectUnauthorized = false;

  const endpoint = controlUrl(SERVER, SUBDOMAIN);
  ws = new WebSocket(endpoint, options);

  ws.on('open', () => {
    log(`connected to ${new URL(SERVER).origin}`);
    // Public relay: signed api_key in the first frame (never in the URL).
    // Self-hosted relay: legacy token field still works.
    send({ type: 'register', api_key: API_KEY, token: API_KEY, subdomain: SUBDOMAIN });
  });

  ws.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      log('received invalid JSON from server');
      return;
    }
    handleMessage(message);
  });

  ws.on('error', (err) => {
    log(`connection error: ${err.message}`);
  });

  ws.on('close', (code, reason) => {
    if (publicUrl) log(`${publicUrl} is offline`);
    publicUrl = '';
    if (stop) return;
    log(`disconnected (${code} ${reason || ''}) - retrying in ${retryDelay / 1000}s`);
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30_000);
  });
}

connect();
