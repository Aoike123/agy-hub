import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SIDECAR_ROOT = resolve(HERE, '..', '..');
export const REPO_ROOT = resolve(SIDECAR_ROOT, '..', '..');
const MOCK_SDK_LOADER_URL = pathToFileURL(join(HERE, 'mock-sdk-loader.mjs')).href;

export function makeChildEnv(overrides = {}, { stripAntigravity = true } = {}) {
  const env = { ...process.env };
  if (stripAntigravity) {
    for (const key of Object.keys(env)) {
      if (key.startsWith('ANTIGRAVITY_') || key === 'AGY_CODEX_NO_SERVER') {
        delete env[key];
      }
    }
  }
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v === undefined || v === null) {
      delete env[k];
    } else {
      env[k] = String(v);
    }
  }
  if (process.versions.electron || process.env.ELECTRON_RUN_AS_NODE === '1') {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

let loopbackPromise = null;
export function canLoopback() {
  if (!loopbackPromise) {
    loopbackPromise = (async () => {
      let srv = null;
      try {
        srv = http.createServer((_req, res) => {
          res.writeHead(200);
          res.end('ok');
        });
        await new Promise((resolveListen, rejectListen) => {
          srv.once('error', rejectListen);
          srv.listen(0, '127.0.0.1', resolveListen);
        });
        const port = srv.address().port;
        const resp = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) });
        await resp.text();
        return resp.ok;
      } catch {
        return false;
      } finally {
        if (srv) await new Promise((r) => srv.close(() => r()));
      }
    })();
  }
  return loopbackPromise;
}

export function createSandbox(prefix = 'agy-hub-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin_data', 'agy-hub');
  const runsDir = join(dataDir, 'runs');
  const pluginRoot = join(root, 'plugin');
  const codexHome = join(root, 'codex_home');

  mkdirSync(runsDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  const repoHooks = join(REPO_ROOT, 'hooks.json');
  const repoMcp = join(REPO_ROOT, 'mcp_config.json');
  const repoManifest = join(REPO_ROOT, 'backends.manifest.json');
  if (existsSync(repoHooks)) {
    copyFileSync(repoHooks, join(pluginRoot, 'hooks.json'));
  } else {
    writeFileSync(
      join(pluginRoot, 'hooks.json'),
      JSON.stringify({ 'agy-hub-path-guard': { enabled: false, PreToolUse: [] } }, null, 2),
      'utf8'
    );
  }
  if (existsSync(repoMcp)) {
    copyFileSync(repoMcp, join(pluginRoot, 'mcp_config.json'));
  }
  if (existsSync(repoManifest)) {
    copyFileSync(repoManifest, join(pluginRoot, 'backends.manifest.json'));
  }

  const cleanups = [];
  return {
    root,
    dataDir,
    runsDir,
    pluginRoot,
    codexHome,
    track(fn) {
      cleanups.push(fn);
      return fn;
    },
    async cleanup() {
      while (cleanups.length) {
        const fn = cleanups.pop();
        try {
          await fn();
        } catch {
          // ignore cleanup failure
        }
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore cleanup failure
      }
    },
  };
}

// Leave the run pending until the test publishes recorder events. This makes the
// startup window and incremental polling observable without timing a fake CLI.
export async function captureDirectLaunch(request, pluginRoot, dataDir) {
  appendFileSync(join(dataDir, 'launches.jsonl'), JSON.stringify({ request, pluginRoot }) + '\n');
}

export async function startSidecar({
  sidecarDir = SIDECAR_ROOT,
  env = {},
  preloadConfig = {},
  stripAntigravity = true,
  captureLaunches = false,
  waitTimeoutMs = 10000,
} = {}) {
  const mainPath = join(sidecarDir, 'dist', 'main.mjs');
  assert.ok(existsSync(mainPath), `Sidecar entrypoint missing: ${mainPath}`);

  const loopbackOk = await canLoopback();
  const childEnv = makeChildEnv(
    {
      AGY_HUB_NO_UPDATE_CHECK: '1',
      AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
      E2E_SIDECAR_PRELOAD_JSON: JSON.stringify(preloadConfig || {}),
      ...env,
    },
    { stripAntigravity }
  );

  const entry = captureLaunches ? ['--input-type=module', '--eval', `
    process.env.AGY_HUB_NO_SERVER = '1';
    const { startSidecarApp } = await import(${JSON.stringify(pathToFileURL(mainPath).href)});
    const { captureDirectLaunch } = await import(${JSON.stringify(import.meta.url)});
    await startSidecarApp(captureDirectLaunch);
  `] : [mainPath];
  const child = spawn(process.execPath, ['--import', MOCK_SDK_LOADER_URL, ...entry], {
    cwd: sidecarDir,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let ipcSeq = 0;
  const pendingHttp = new Map();

  child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });

  const readyPort = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`Sidecar failed to become ready within ${waitTimeoutMs}ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, waitTimeoutMs);

    child.on('exit', (code, signal) => {
      for (const [, entry] of pendingHttp) {
        entry.reject(new Error(`Sidecar exited early (${code ?? signal})`));
      }
      pendingHttp.clear();
      clearTimeout(timer);
      rejectReady(new Error(`Sidecar exited before ready (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectReady(err);
    });

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'sidecar-ready') {
        clearTimeout(timer);
        resolveReady(msg.port);
        return;
      }
      if (msg.type === 'http-response') {
        const entry = pendingHttp.get(msg.id);
        if (!entry) return;
        pendingHttp.delete(msg.id);
        entry.resolve(msg);
      }
    });
  });

  async function request(path, { method = 'GET', body = null, headers = {} } = {}) {
    if (loopbackOk) {
      const fetchOpts = {
        method,
        headers: { ...headers },
        signal: AbortSignal.timeout(10000),
      };
      if (body !== null && body !== undefined) {
        fetchOpts.headers['Content-Type'] = 'application/json';
        fetchOpts.body = typeof body === 'string' ? body : JSON.stringify(body);
      }
      const resp = await fetch(`http://127.0.0.1:${readyPort}${path}`, fetchOpts);
      const buf = Buffer.from(await resp.arrayBuffer());
      const respHeaders = {};
      resp.headers.forEach((v, k) => { respHeaders[k.toLowerCase()] = v; });
      return {
        status: resp.status,
        headers: respHeaders,
        body: buf,
        text() { return buf.toString('utf8'); },
        json() { return JSON.parse(buf.toString('utf8')); },
      };
    }

    return new Promise((resolveReq, rejectReq) => {
      const id = ++ipcSeq;
      const timer = setTimeout(() => {
        pendingHttp.delete(id);
        rejectReq(new Error(`IPC HTTP timeout for ${method} ${path}`));
      }, 15000);
      pendingHttp.set(id, {
        resolve(msg) {
          clearTimeout(timer);
          const buf = msg.isBase64 ? Buffer.from(msg.body || '', 'base64') : Buffer.from(msg.body || '', 'utf8');
          const respHeaders = {};
          for (const [k, v] of Object.entries(msg.headers || {})) {
            respHeaders[k.toLowerCase()] = v;
          }
          resolveReq({
            status: msg.status || 200,
            headers: respHeaders,
            body: buf,
            text() { return buf.toString('utf8'); },
            json() { return JSON.parse(buf.toString('utf8')); },
          });
        },
        reject(err) {
          clearTimeout(timer);
          rejectReq(err);
        },
      });
      child.send({
        type: 'http-request',
        id,
        method,
        url: path,
        body: body ?? null,
        headers,
      });
    });
  }

  async function getJson(path, headers = {}) {
    const res = await request(path, { method: 'GET', headers });
    return { status: res.status, headers: res.headers, data: res.json() };
  }

  async function postJson(path, body, headers = {}) {
    const res = await request(path, { method: 'POST', body, headers });
    return { status: res.status, headers: respOrEmpty(res.headers), data: res.json() };
  }

  function respOrEmpty(h) {
    return h || {};
  }

  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((resolveStop) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolveStop();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolveStop();
      });
      try {
        if (child.connected) child.disconnect();
        else child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolveStop();
      }
    });
  }

  return {
    port: readyPort,
    child,
    request,
    getJson,
    postJson,
    stop,
  };
}

export async function runInMockBrowserVm(bundleCode, routes = {}) {
  const rootEl = {
    id: 'app',
    innerHTML: '',
    addEventListener(type, cb) {
      if (!listeners.has(`root:${type}`)) listeners.set(`root:${type}`, []);
      listeners.get(`root:${type}`).push(cb);
    },
  };
  const listeners = new Map();
  const fetchCalls = [];
  const lsMap = new Map();
  const timers = new Set();
  const intervals = new Set();

  const mockDocument = {
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    documentElement: {
      lang: 'en',
      setAttribute() {},
    },
    currentScript: { src: 'http://127.0.0.1/app.js?v=test' },
    getElementById(id) {
      return id === 'app' ? rootEl : null;
    },
    querySelector() {
      return null;
    },
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(cb);
    },
  };

  const mockFetch = async (url, init = {}) => {
    fetchCalls.push({ url, init });
    const pathname = String(url).split('?')[0];
    const payload = Object.prototype.hasOwnProperty.call(routes, pathname) ? routes[pathname] : {};
    return {
      ok: true,
      status: 200,
      async json() { return payload; },
    };
  };

  const sandbox = {
    console,
    URLSearchParams,
    Error,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Map,
    Set,
    Math,
    Date,
    RegExp,
    navigator: { language: 'en-US' },
    localStorage: {
      getItem(k) { return lsMap.has(k) ? lsMap.get(k) : null; },
      setItem(k, v) { lsMap.set(k, String(v)); },
      removeItem(k) { lsMap.delete(k); },
    },
    setTimeout(fn, ms) {
      const id = globalThis.setTimeout(fn, ms);
      timers.add(id);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
      globalThis.clearTimeout(id);
    },
    setInterval(fn, ms) {
      const id = globalThis.setInterval(fn, ms);
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
      globalThis.clearInterval(id);
    },
    requestAnimationFrame(cb) {
      const id = globalThis.setTimeout(() => cb(Date.now()), 0);
      timers.add(id);
      return id;
    },
    document: mockDocument,
    location: { href: 'http://127.0.0.1/' },
    fetch: mockFetch,
    addEventListener(type, cb) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(cb);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const beforeKeys = new Set(Object.keys(sandbox));
  try {
    vm.runInNewContext(bundleCode, sandbox, { filename: 'app.js' });
    await new Promise((r) => setTimeout(r, 30));

    const leakedGlobals = Object.keys(sandbox).filter((k) => !beforeKeys.has(k));
    return {
      rootHtml: rootEl.innerHTML,
      fetchCalls,
      leakedGlobals,
    };
  } finally {
    for (const id of timers) globalThis.clearTimeout(id);
    for (const id of intervals) globalThis.clearInterval(id);
  }
}
