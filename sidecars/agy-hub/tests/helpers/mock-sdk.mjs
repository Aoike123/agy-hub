// Lightweight HTTP + IPC SidecarApp & Response adapter matching real sidecar_sdk semantics.
import http from 'node:http';
import { appendFile } from 'node:fs/promises';

export class Response {
  constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {
    this.body = body ?? '';
    this.contentType = contentType;
    this.status = status;
    this.headers = headers ? { ...headers } : undefined;
  }
}

export class SidecarApp {
  constructor() {
    this._pages = new Map();
    this._apis = new Map();
    this._server = null;
    this._token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  }

  get config() {
    return {
      projectId: process.env.ANTIGRAVITY_PROJECT_ID,
      conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || JSON.parse(process.env.E2E_SIDECAR_PRELOAD_JSON || '{}').conversationId,
    };
  }

  page(path, handler) {
    this._pages.set(String(path), handler);
  }

  async sendMessage(conversationId, message, opts) {
    if (process.env.E2E_SENT_LOG) {
      await appendFile(process.env.E2E_SENT_LOG, JSON.stringify({ conversationId, message, opts, ts: new Date().toISOString() }) + '\n');
    }
    return { ok: true };
  }

  api(path, handler, method = 'POST') {
    const p = String(path);
    if (!this._apis.has(p)) {
      this._apis.set(p, new Map());
    }
    this._apis.get(p).set(String(method).toUpperCase(), handler);
  }

  _validateToken(headers, url) {
    if (url.pathname === '/preload.js') return true;
    if (!this._token) return true;
    const provided =
      (headers && (headers['x-sidecar-token'] || headers['X-Sidecar-Token']))
      || url.searchParams.get('token');
    return provided === this._token;
  }

  async dispatch(method, rawUrl, body = null, headers = {}) {
    const upperMethod = String(method || 'GET').toUpperCase();
    const u = new URL(rawUrl || '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    if (upperMethod !== 'GET' && !this._validateToken(headers, u)) {
      return {
        status: 401,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ error: 'unauthorized' }),
      };
    }

    if (pathname === '/preload.js') {
      let cfg = {};
      try {
        if (process.env.E2E_SIDECAR_PRELOAD_JSON) {
          cfg = JSON.parse(process.env.E2E_SIDECAR_PRELOAD_JSON);
        }
      } catch {
        cfg = {};
      }
      const tokenExpr = JSON.stringify(this._token || '');
      const js = `(function () {
  var cfg = ${JSON.stringify(cfg)};
  var token = ${tokenExpr};
  window.sidecar = {
    conversationId: cfg.conversationId || '',
    getWorkspaceUris: async function () { return Array.isArray(cfg.workspaceUris) ? cfg.workspaceUris : []; },
    onWorkspaceChange: function (cb) { window.__e2eWorkspaceCb = cb; },
    fetch: function (url, opts) {
      var nextOpts = Object.assign({}, opts || {});
      if (token) {
        nextOpts.headers = Object.assign({ 'X-Sidecar-Token': token }, nextOpts.headers || {});
      }
      return window.fetch(url, nextOpts);
    }
  };
})();\n`;
      return {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
        },
        body: js,
      };
    }

    if (upperMethod === 'GET' && this._pages.has(pathname)) {
      const res = await this._pages.get(pathname)();
      if (res instanceof Response || (res && typeof res === 'object' && res.contentType && res.body !== undefined)) {
        const respHeaders = { ...(res.headers || {}) };
        if (res.contentType && !Object.keys(respHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          respHeaders['Content-Type'] = res.contentType;
        }
        return {
          status: res.status || 200,
          headers: respHeaders,
          body: typeof res.body === 'string' || Buffer.isBuffer(res.body) ? res.body : String(res.body ?? ''),
        };
      }
      const isJS = pathname.endsWith('.js');
      return {
        status: 200,
        headers: { 'Content-Type': isJS ? 'application/javascript' : 'text/html' },
        body: String(res ?? ''),
      };
    }

    if (this._apis.has(pathname)) {
      const methodMap = this._apis.get(pathname);
      if (!methodMap.has(upperMethod)) {
        return {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ error: 'Method Not Allowed' }),
        };
      }
      const apiHandler = methodMap.get(upperMethod);
      const data = {};
      if (upperMethod === 'GET' || u.searchParams.size > 0) {
        for (const [key, value] of u.searchParams.entries()) {
          if (key.toLowerCase() !== 'token') {
            data[key] = value;
          }
        }
      }
      if (body && typeof body === 'object') {
        Object.assign(data, body);
      } else if (typeof body === 'string' && body.trim()) {
        Object.assign(data, JSON.parse(body));
      }

      const out = await apiHandler(data);
      if (out instanceof Response || (out && typeof out === 'object' && out.contentType && out.body !== undefined)) {
        const respHeaders = { ...(out.headers || {}) };
        if (out.contentType && !Object.keys(respHeaders).some((k) => k.toLowerCase() === 'content-type')) {
          respHeaders['Content-Type'] = out.contentType;
        }
        return {
          status: out.status || 200,
          headers: respHeaders,
          body: typeof out.body === 'string' || Buffer.isBuffer(out.body) ? out.body : String(out.body ?? ''),
        };
      }

      return {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
        },
        body: JSON.stringify(out),
      };
    }

    return {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
      },
      body: 'Not found',
    };
  }

  run() {
    if (typeof process.on === 'function') {
      process.on('message', async (msg) => {
        if (!msg || msg.type !== 'http-request') return;
        try {
          const resp = await this.dispatch(
            msg.method || 'GET',
            msg.url || '/',
            msg.body ?? null,
            msg.headers || {}
          );
          if (typeof process.send === 'function') {
            process.send({
              type: 'http-response',
              id: msg.id,
              status: resp.status,
              headers: resp.headers,
              body: Buffer.isBuffer(resp.body) ? resp.body.toString('base64') : String(resp.body),
              isBase64: Buffer.isBuffer(resp.body),
            });
          }
        } catch (err) {
          if (typeof process.send === 'function') {
            process.send({
              type: 'http-response',
              id: msg.id,
              status: 500,
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
              body: JSON.stringify({ error: 'failed', message: err.message }),
              isBase64: false,
            });
          }
        }
      });
    }

    this._server = http.createServer(async (req, res) => {
      try {
        let body = null;
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const raw = Buffer.concat(chunks).toString('utf8');
          if (raw.trim()) {
            body = JSON.parse(raw);
          }
        }
        const resp = await this.dispatch(req.method || 'GET', req.url || '/', body, req.headers || {});
        res.writeHead(resp.status, resp.headers);
        res.end(resp.body);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'failed', message: err.message }));
      }
    });

    return new Promise((resolve) => {
      this._server.listen(0, '127.0.0.1', () => {
        const addr = this._server.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        if (typeof process.send === 'function') {
          process.send({ type: 'sidecar-ready', port });
        } else {
          process.stdout.write(`E2E_SIDECAR_READY:${port}\n`);
        }
        resolve(this._server);
      });

      const shutdown = () => {
        try { this._server?.close(); } catch { /* ignore */ }
        process.exit(0);
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
      process.on('disconnect', shutdown);
    });
  }

  close() {
    return new Promise((resolve) => (this._server ? this._server.close(() => resolve()) : resolve()));
  }
}
