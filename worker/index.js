import { DurableObject } from 'cloudflare:workers';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set(['_tunnel', '_health', '_admin']);
const DROP = new Set([
  'host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding',
  'upgrade', 'content-length', 'te', 'trailer', 'x-tunnel-path'
]);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function fromBase64(base64) {
  const binary = atob(base64 || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function headersToObject(headers, extra = {}) {
  const out = {};
  for (const [key, value] of headers) {
    const lower = key.toLowerCase();
    if (!DROP.has(lower)) out[lower] = value;
  }
  return { ...out, ...extra };
}

function headersFromObject(object) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(object || {})) {
    const lower = key.toLowerCase();
    if (DROP.has(lower) || value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(lower, String(item));
    } else {
      headers.set(lower, String(value));
    }
  }
  return headers;
}

function publicUrl(host, subdomain, baseDomain, protocol) {
  const scheme = protocol === 'wss:' || protocol === 'https:' ? 'https' : 'http';
  const base = String(baseDomain || '').toLowerCase();
  if (base && host.toLowerCase().endsWith(`.${base}`)) return `${scheme}://${host}/`;
  return `${scheme}://${host}/${subdomain}/`;
}

function resolveRoute(url, env) {
  const host = url.hostname.toLowerCase();
  const base = String(env.BASE_DOMAIN || '').toLowerCase();

  if (base) {
    if (!host.endsWith(`.${base}`)) return null;
    const subdomain = host.slice(0, -(base.length + 1));
    if (!SUBDOMAIN_RE.test(subdomain)) return null;
    return { subdomain, path: url.pathname + url.search };
  }

  {
    const pathname = url.pathname;
    const nextSlash = pathname.indexOf('/', 1);
    const raw = nextSlash === -1 ? pathname.slice(1) : pathname.slice(1, nextSlash);
    let subdomain;
    try {
      subdomain = decodeURIComponent(raw).toLowerCase();
    } catch {
      return null;
    }
    if (!SUBDOMAIN_RE.test(subdomain) || RESERVED.has(subdomain)) return null;
    const rest = nextSlash === -1 ? '/' : pathname.slice(nextSlash);
    return { subdomain, path: rest + url.search };
  }

  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/_health') {
      return json({ ok: true, service: 'cloud-tunnel', mode: env.BASE_DOMAIN ? 'custom-domain' : 'workers-dev' });
    }

    if (url.pathname === '/_tunnel/control') {
      if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const token = url.searchParams.get('token') || '';
      if (!env.AUTH_TOKEN || token !== env.AUTH_TOKEN) return json({ error: 'unauthorized' }, 401);

      const subdomain = (url.searchParams.get('subdomain') || '').toLowerCase();
      if (!SUBDOMAIN_RE.test(subdomain) || RESERVED.has(subdomain)) {
        return json({ error: 'invalid-subdomain' }, 400);
      }

      return env.TUNNELS.getByName(subdomain).fetch(request);
    }

    const route = resolveRoute(url, env);
    if (!route) return json({ error: 'unknown-host-or-path' }, 404);

    const headers = headersToObject(request.headers, {
      'x-tunnel-path': route.path,
      'x-forwarded-proto': 'https',
      'x-forwarded-host': url.host,
      'x-forwarded-for': request.headers.get('cf-connecting-ip') || ''
    });
    const forwarded = new Request(request, { headers });
    return env.TUNNELS.getByName(route.subdomain).fetch(forwarded);
  }
};

export class TunnelRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.pending = new Map();
    this.client = this.ctx.getWebSockets('client')[0] || null;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      for (const old of this.ctx.getWebSockets('client')) {
        try { old.close(1000, 'replaced'); } catch { /* ignore */ }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['client']);

      const subdomain = (url.searchParams.get('subdomain') || '').toLowerCase();
      server.serializeAttachment({ subdomain, host: url.host });
      this.client = server;

      server.send(JSON.stringify({
        type: 'registered',
        subdomain,
        url: publicUrl(url.host, subdomain, this.env.BASE_DOMAIN, url.protocol)
      }));

      return new Response(null, { status: 101, webSocket: client });
    }

    return this.handlePublicRequest(request);
  }

  async handlePublicRequest(request) {
    const ws = this.client || this.ctx.getWebSockets('client')[0];
    if (!ws) return json({ error: 'tunnel-offline' }, 502);

    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > MAX_BODY_BYTES) return json({ error: 'body-too-large' }, 413);

    const id = crypto.randomUUID();
    const path = request.headers.get('x-tunnel-path') || new URL(request.url).pathname + new URL(request.url).search;
    const message = {
      type: 'request',
      id,
      method: request.method,
      url: path,
      headers: headersToObject(request.headers, {
        'x-forwarded-proto': request.headers.get('x-forwarded-proto') || 'https'
      }),
      body: toBase64(body)
    };

    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, REQUEST_TIMEOUT_MS);

      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });

      try {
        ws.send(JSON.stringify(message));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(null);
      }
    });

    if (!result) return json({ error: 'tunnel-timeout-or-disconnected' }, 504);
    if (result.statusCode === 502 && result.body) {
      // Client-side errors are already JSON; keep them intact.
    }

    return new Response(fromBase64(result.body), {
      status: Number(result.statusCode) || 502,
      headers: headersFromObject(result.headers)
    });
  }

  async webSocketMessage(ws, message) {
    let payload;
    try {
      const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
      payload = JSON.parse(text);
    } catch {
      return;
    }
    if (payload.type === 'response') {
      const resolve = this.pending.get(payload.id);
      if (resolve) {
        this.pending.delete(payload.id);
        resolve(payload);
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
    if (this.client === ws) this.client = null;
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
      else ws.close();
    } catch { /* ignore */ }
  }

  async webSocketError(ws) {
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
    if (this.client === ws) this.client = null;
  }
}
