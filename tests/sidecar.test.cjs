const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');
const { EventEmitter, once } = require('node:events');
const { syncBuiltinESMExports } = require('node:module');
const { setImmediate: nextTurn, setTimeout: delay } = require('node:timers/promises');

function replaceBuiltin(t, mod, name, replacement) {
  const original = mod[name];
  mod[name] = replacement;
  syncBuiltinESMExports();
  t.after(() => { mod[name] = original; syncBuiltinESMExports(); });
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('direct runs inherit configured permissions and report the resolved gateway while pending', async (t) => {
  const { readPendingRun, startDirectRun } = await import('../sidecars/agy-hub/dist/actions.js');
  const dataDir = tempDir(t);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'read-only' }));
  writeFileSync(join(dataDir, 'gateways.json'), JSON.stringify({
    default_gateway_id: 'local',
    gateways: [{ id: 'local', base_url: 'http://localhost', protocol: 'anthropic-messages', default_model: 'local-model' }],
  }));
  const input = { cd: dataDir, prompt: 'Inspect the workspace' };
  const result = await startDirectRun(dataDir, dataDir, input, async (request) => {
    const pending = readPendingRun(dataDir, request.run_id);
    assert.equal(request.sandbox, '');
    assert.equal(pending.sandbox, 'read-only');
    assert.equal(pending.backend, 'dsh');
    assert.equal(pending.protocol, 'anthropic-messages');
    assert.equal(pending.gateway_id, 'local');
    assert.equal(pending.model, 'local-model');
  });
  assert.equal(result.started, true);
  await startDirectRun(dataDir, dataDir, { ...input, sandbox: 'workspace-write' }, async (request) => {
    assert.equal(readPendingRun(dataDir, request.run_id).sandbox, 'read-only');
  });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'workspace-write' }));
  await startDirectRun(dataDir, dataDir, { ...input, sandbox: 'read-only' }, async (request) => {
    assert.equal(readPendingRun(dataDir, request.run_id).sandbox, 'read-only');
  });
});

test('direct and followup workers use explicit browser and approval settings ahead of responsibility defaults', async t => {
  const { startDirectRun, followup, readPendingRun } = await import('../sidecars/agy-hub/dist/actions.js');
  const { waitForRun } = await import('../dist/core/runner.js');
  const dataDir = tempDir(t);
  const pluginRoot = join(__dirname, '..');
  const cd = join(dataDir, 'workspace');
  mkdirSync(cd);
  setEnv(t, { LOCAL_GATEWAY_KEY: 'fixture', AGY_HUB_DISABLE_AUTO_PULL: '1', AGY_HUB_DSH_BIN: '', DSH_BIN: '' });
  const pkg = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  writeFileSync(join(pkg, 'fake.cjs'), [
    "const yaml = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');",
    "const policy = process.argv[process.argv.indexOf('--approval-policy') + 1];",
    "console.log(JSON.stringify({ type: 'final', text: [yaml.includes('id: mcp-chrome'), policy].join(' ') }));",
  ].join('\n'));
  writeFileSync(join(dataDir, 'gateways.json'), JSON.stringify({ gateways: [{ id: 'local', protocol: 'openai-completions',
    base_url: 'http://localhost', auth_type: 'env', secret_ref: 'LOCAL_GATEWAY_KEY' }] }));
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify({ preset: 'custom', rules: [{ id: 'browse',
    name: 'Browse', match_description: 'browser tasks', backend: 'dsh', gateway_id: 'local', browser: true, approval_policy: 'ask' }] }));
  const body = { prompt: 'inspect', cd, responsibility_id: 'browse', session_id: 'existing' };
  const overrides = { browser: false, approval_policy: 'never' };
  let original;
  await startDirectRun(pluginRoot, dataDir, body, async req => {
    original = readPendingRun(dataDir, req.run_id);
    assert.deepEqual([req.browser, req.approval_policy], [undefined, undefined]);
  });
  await followup(pluginRoot, dataDir, original, { action: 'resume' }, async req => {
    assert.deepEqual([req.browser, req.approval_policy], [undefined, undefined]);
  });
  const inherited = await startDirectRun(pluginRoot, dataDir, body);
  const result = await waitForRun(inherited.run_id, 10, { dataDir, pluginRoot });
  assert.equal(result.agent_messages, 'true ask', result.error);
  for (const start of [
    () => startDirectRun(pluginRoot, dataDir, { ...body, ...overrides }),
    () => followup(pluginRoot, dataDir, original, { action: 'resume', ...overrides }),
  ]) {
    const result = await waitForRun((await start()).run_id, 10, { dataDir, pluginRoot });
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.agent_messages, 'false never');
  }
});

test('saving and deleting a panel default updates the gateway used by the worker', async (t) => {
  const dir = tempDir(t);
  setEnv(t, {
    AGY_HUB_NO_SERVER: '1', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
    AGY_HUB_PLUGIN_ROOT: dir, AGY_HUB_DATA_DIR: dir, DSH_HOME: join(dir, 'dsh'),
  });
  const { startSidecarApp } = await import('../sidecars/agy-hub/dist/main.js');
  const { loadRuntimeConfig } = await import('../dist/core/config.js');
  const { resolveRoute } = await import('../dist/core/gateways.js');
  const routes = new Map();
  let app;
  class SidecarApp {
    constructor() { app = this; }
    api(path, handler) { routes.set(path, handler); }
    page() {}
    async run() {}
    async close() {}
  }
  class Response {
    constructor(body, { status }) { this.body = JSON.parse(body); this.status = status; }
  }
  await startSidecarApp(undefined, { SidecarApp, Response });
  t.after(() => app.close());
  async function post(endpoint, body) {
    const response = await routes.get('/api/gateways/' + endpoint)({}, { body });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  }
  const effectiveId = () => resolveRoute({ dataDir: dir, config: loadRuntimeConfig({ dataDir: dir }) }).gateway.id;
  await post('default', { id: 'codex-native' });
  await post('save', { id: 'local', protocol: 'openai-completions', base_url: 'http://localhost', set_default: true });
  assert.equal(effectiveId(), 'local');
  await post('delete', { id: 'local' });
  assert.equal(loadRuntimeConfig({ dataDir: dir }).default_gateway_id, 'codex-native');
  assert.equal(effectiveId(), 'codex-native');
});

test('SDK-only conversations resolve nested ancestors and retain their root title offline', async (t) => {
  const { resolveAntigravityConversations } = await import('../sidecars/agy-hub/dist/antigravity.js');
  const options = { dataDir: tempDir(t), env: { AGY_HUB_ANTIGRAVITY_DIR: 'off' } };
  const metadata = {
    child: { title: 'Child', parentConversationId: 'middle' },
    middle: { title: 'Middle', parentConversationId: 'root' },
    root: { title: 'Original chat', projectName: 'Project' },
  };
  const online = await resolveAntigravityConversations(['child'], { ...options, getMetadata: (id) => metadata[id] });
  const offline = await resolveAntigravityConversations(['child'], options);
  for (const result of [online, offline]) {
    assert.equal(result.child.root_conversation_id, 'root');
    assert.equal(result.child.project_name, 'Project');
    assert.equal(result.root.title, 'Original chat');
  }
});

async function scopeSidecar(t, explicitHome = false, launcher, { browserController, readAccountQuota, server, conversationId, rootDir, dataDir } = {}) {
  const dir = dataDir ?? tempDir(t);
  setEnv(t, {
    AGY_HUB_NO_SERVER: '1', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1', AGY_HUB_NO_LIVE_QUOTA: '1',
    AGY_HUB_PLUGIN_ROOT: rootDir ?? dir, AGY_HUB_DATA_DIR: dir, CODEX_HOME: explicitHome ? join(dir, 'external') : '',
    AGY_HUB_CODEX_BIN: '', CODEX_BIN: '',
  });
  const { startSidecarApp } = await import('../sidecars/agy-hub/dist/main.js?fixture=' + encodeURIComponent(dir));
  const routes = new Map();
  class SidecarApp {
    config = { conversationId };
    api(path, handler, method) { routes.set(method + ' ' + path, handler); }
    page() {}
    async run() { t.after(() => this.close()); return server; }
    async close() {
      if (server?.listening) await new Promise(resolve => server.close(resolve));
    }
  }
  class Response {
    constructor(body, { status }) { this.body = JSON.parse(body); this.status = status; }
  }
  await startSidecarApp(launcher, { SidecarApp, Response }, { browserController, readAccountQuota });
  async function request(method, path, payload = {}) {
    const route = routes.get(method + ' /api/' + path);
    assert.ok(route, path);
    const response = await route(payload, { body: method === 'POST' ? payload : undefined });
    if (response instanceof Response) {
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return response.body;
    }
    return response;
  }
  const get = (path, query) => request('GET', path, query);
  const post = (path, body) => request('POST', path, body);
  return { dir, routes, get, post };
}

test('browser routes report unavailable without a controller', async t => {
  const { routes } = await scopeSidecar(t);
  for (const [method, path] of [
    ['GET', 'sessions'], ['GET', 'stream'], ['POST', 'input'], ['POST', 'navigate'],
    ['POST', 'takeover'], ['POST', 'screenshot'],
  ]) {
    const response = await routes.get(method + ' /api/browser/' + path)({});
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { ok: false, error: 'browser_unavailable' });
  }
});

test('bridge rejects oversized declared and chunked bodies before EOF or controller calls', async t => {
  const { IncomingMessage, ServerResponse } = require('node:http');
  const { PassThrough } = require('node:stream');
  const { handleBrowserRoute } = await import('../sidecars/agy-hub/dist/browser-routes.js');
  const controller = { getBrowserUrl: t.mock.fn(), ensureTab: t.mock.fn(), closeRunSessions: t.mock.fn() };
  for (const route of ['ensure', 'release']) {
    for (const declared of [true, false]) {
      const socket = new PassThrough();
      const wire = [];
      socket.on('data', bytes => wire.push(bytes));
      const req = new IncomingMessage(socket);
      req.method = 'POST';
      req.headers = { 'x-agy-bridge-token': 'token', ...(declared ? { 'content-length': '65537' } : { 'transfer-encoding': 'chunked' }) };
      const res = new ServerResponse(req);
      res.assignSocket(socket);
      let response;
      const handled = handleBrowserRoute(req, res, new URL('http://localhost/api/browser/' + route),
        { bridgeToken: 'token', controller }).then(result => { response = result; });
      if (!declared) {
        req.push(Buffer.alloc(64 * 1024, 32));
        await nextTurn();
        assert.equal(response, undefined);
        req.push(Buffer.from(' '));
      }
      await nextTurn();
      req.push(null);
      assert.equal(response?.status, 413, route + (declared ? ' Content-Length' : ' chunked'));
      assert.match(Buffer.concat(wire).toString(), /^HTTP\/1\.1 413 .*\r\n[\s\S]*"payload_too_large"/);
      await handled;
      assert.equal(JSON.parse(response.body).error, 'payload_too_large');
    }
  }
  for (const method of Object.values(controller)) assert.equal(method.mock.callCount(), 0);
});

test('bridge ensure transfers the requested session before opening a replacement', async t => {
  const { IncomingMessage } = require('node:http');
  const { PassThrough } = require('node:stream');
  const { handleBrowserRoute } = await import('../sidecars/agy-hub/dist/browser-routes.js');
  const browserUrl = 'http://127.0.0.1:9222';
  const existing = { session_id: 'tab', run_id: 'next' };
  const replacement = { session_id: 'new', run_id: 'next' };
  const calls = [];
  const controller = {
    async transferSessionOwnership(id, run) {
      calls.push([id, run]);
      if (id === 'tab') return existing;
      throw new Error('session closed');
    },
    async getBrowserUrl(run) { calls.push(run); return browserUrl; },
    ensureTab: t.mock.fn(async () => replacement),
  };
  for (const [id, expected] of [[' tab ', existing], ['gone', replacement]]) {
    const req = new IncomingMessage(new PassThrough());
    req.method = 'POST';
    req.headers = { 'x-agy-bridge-token': 'token' };
    req.push(JSON.stringify({ run_id: 'next', session_id: id }));
    req.push(null);
    const response = await handleBrowserRoute(req, null, new URL('http://localhost/api/browser/ensure'), { bridgeToken: 'token', controller });
    assert.deepEqual(JSON.parse(response.body), { ok: true, browser_url: browserUrl, session: expected });
  }
  assert.deepEqual(calls, [['tab', 'next'], 'next', ['gone', 'next'], 'next']);
  assert.equal(controller.ensureTab.mock.callCount(), 1);
});

async function connectLoopbackFixture(t, server) {
  const { once } = require('node:events');
  const { duplexPair } = require('node:stream');
  const net = require('node:net');
  const port = server.address().port;
  const probe = net.connect(port, '127.0.0.1');
  try { await once(probe, 'connect'); return; }
  catch (err) { if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err; }
  finally { probe.destroy(); }
  t.diagnostic('Loopback TCP denied. Exercising the HTTP server over an in-memory duplex pair.');
  const connect = net.connect;
  t.mock.method(net, 'connect', function(options, ...rest) {
    if (options.host !== '127.0.0.1' || Number(options.port) !== port) return connect.call(this, options, ...rest);
    const [client, peer] = duplexPair();
    for (const stream of [client, peer]) {
      for (const key of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref']) stream[key] = () => stream;
    }
    peer.once('finish', () => peer.destroy());
    peer.once('close', () => client.destroy());
    client.once('close', () => peer.destroy());
    process.nextTick(() => { server.emit('connection', peer); client.emit('connect'); });
    return client;
  });
}

test('the listening sidecar publishes an authenticated, run-scoped browser bridge', async t => {
  const browserUrl = 'http://127.0.0.1:9222';
  const session = { run_id: 'run-a', session_id: 'tab-a' };
  const browserController = { getBrowserUrl: async () => browserUrl, ensureTab: t.mock.fn(async () => session),
    closeRunSessions: t.mock.fn(async () => {}), closeAll: async () => {} };
  const bridgeController = {
    ...browserController,
    closeRunSessions(runId, ...options) {
      assert.deepEqual(options, [{ preserveHumanTakeover: true }]);
      return browserController.closeRunSessions(runId);
    },
  };
  const server = require('node:http').createServer((_, res) => { res.writeHead(403); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await connectLoopbackFixture(t, server);
  const { dir } = await scopeSidecar(t, false, undefined, { browserController: bridgeController, server });
  const file = join(dir, 'browser-bridge.json');
  const bridge = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(bridge.pid, process.pid);
  assert.equal(bridge.url, 'http://127.0.0.1:' + port);
  assert.match(bridge.token, /^[0-9a-f]{32}$/);
  assert.ok(Number.isFinite(Date.parse(bridge.updated_at)));
  if (process.platform !== 'win32') assert.equal(require('node:fs').statSync(file).mode & 0o777, 0o600);
  const post = (route, token, body = { run_id: session.run_id }) => fetch(bridge.url + '/api/browser/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close', ...(token && { 'x-agy-bridge-token': token }) },
    body: JSON.stringify(body),
  });
  for (const route of ['ensure', 'release']) {
    for (const token of [undefined, 'short', bridge.token.replace(/./, c => c === '0' ? '1' : '0')]) {
      assert.equal((await post(route, token)).status, 401);
    }
    assert.equal((await post(route, bridge.token, {})).status, 400);
  }
  assert.equal(browserController.ensureTab.mock.callCount(), 0);
  assert.equal(browserController.closeRunSessions.mock.callCount(), 0);
  assert.deepEqual(await (await post('ensure', bridge.token)).json(), { ok: true, browser_url: browserUrl, session });
  assert.deepEqual(await (await post('release', bridge.token)).json(), { ok: true });
  assert.deepEqual(browserController.ensureTab.mock.calls.map(c => c.arguments), [[{ runId: session.run_id }]]);
  assert.deepEqual(browserController.closeRunSessions.mock.calls.map(c => c.arguments), [[session.run_id]]);
  assert.equal((await post('takeover', bridge.token)).status, 403);
  await new Promise(resolve => server.close(resolve));
  assert.equal(existsSync(file), false);
});

test('runner binds browser events to its acquired session and releases even when preparation fails', async t => {
  const { executeRun, acquireSidecarBrowserBridge, releaseSidecarBrowserBridge } = await import('../dist/core/runner.js');
  const dataDir = tempDir(t);
  const pluginRoot = join(__dirname, '..');
  const cd = join(dataDir, 'workspace');
  mkdirSync(cd);
  const env = { ...process.env, CODEX_HOME: join(dataDir, 'home'), AGY_HUB_CODEX_BIN: '', CODEX_BIN: '',
    AGY_HUB_DISABLE_AUTO_PULL: '1', AGY_HUB_BROWSER_URL: '', AGY_HUB_BROWSER_SESSION_ID: '' };
  const pkg = join(dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: 'fixture.cjs' }));
  writeFileSync(join(pkg, 'fixture.cjs'), [
    "console.log(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'chrome',tool:'take_snapshot'}}));",
    "const text = JSON.stringify([process.env.AGY_HUB_BROWSER_URL, process.env.AGY_HUB_BROWSER_SESSION_ID, process.argv.slice(2)]);",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));",
  ].join('\n'));
  const file = join(dataDir, 'browser-bridge.json');
  const bridge = { pid: process.pid, url: 'http://127.0.0.1:8011', token: 'a'.repeat(32) };
  const browserUrl = 'http://127.0.0.1:9222';
  const calls = [];
  const bridgeFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'POST');
    assert.equal(new Headers(options.headers).get('x-agy-bridge-token'), bridge.token);
    assert.ok(options.signal instanceof AbortSignal);
    const { run_id } = JSON.parse(options.body);
    calls.push([String(url).slice(bridge.url.length), run_id]);
    return Response.json({ ok: true, browser_url: browserUrl, session: { run_id, session_id: 'tab' } });
  });
  assert.equal(await acquireSidecarBrowserBridge(dataDir, 'absent'), null);
  writeFileSync(file, JSON.stringify({ ...bridge, pid: 2147483647 }));
  assert.equal(await acquireSidecarBrowserBridge(dataDir, 'stale'), null);
  assert.deepEqual(calls, []);
  writeFileSync(file, JSON.stringify(bridge));
  const request = { run_id: 'live', prompt: 'inspect', cd, browser: true, backend: 'codex', response_mode: 'full' };
  const options = { dataDir, pluginRoot, env };
  const live = await executeRun(request, options);
  assert.equal(live.status, 'completed', live.error);
  const [url, id, args] = JSON.parse(live.agent_messages);
  assert.deepEqual([url, id], [browserUrl, 'tab']);
  assert.ok(args.some(arg => arg.startsWith('mcp_servers.chrome.args=') && arg.includes(JSON.stringify(browserUrl))));
  const events = readFileSync(live.events_path, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.find(e => e.tool === 'mcp__chrome__take_snapshot').browser_session_id, 'tab');
  assert.deepEqual([env.AGY_HUB_BROWSER_URL, env.AGY_HUB_BROWSER_SESSION_ID], ['', '']);
  writeFileSync(join(dataDir, 'bad-home'), 'file');
  const failed = await executeRun({ ...request, run_id: 'failed' }, { ...options, env: { ...env, CODEX_HOME: join(dataDir, 'bad-home') } });
  assert.equal(failed.status, 'error');
  assert.deepEqual(calls, ['live', 'failed'].flatMap(id => [['/api/browser/ensure', id], ['/api/browser/release', id]]));

  const { readRunEvents } = await import('../dist/core/history.js');
  require('node:child_process').execFileSync(process.execPath, [join(pluginRoot, 'dist', 'cli.mjs'), 'worker'], {
    env: { ...env, AGY_HUB_DATA_DIR: dataDir, AGY_HUB_PLUGIN_ROOT: pluginRoot,
      AGY_HUB_BROWSER_URL: browserUrl, AGY_HUB_BROWSER_SESSION_ID: 'inherited-id' },
    input: JSON.stringify({ ...request, run_id: 'worker', browser_session_id: 'requested-id' }), windowsHide: true,
  });
  assert.equal(readRunEvents(dataDir, 'worker').find(e => e.tool === 'mcp__chrome__take_snapshot').browser_session_id, 'requested-id');
  const timeout = t.mock.method(AbortSignal, 'timeout');
  bridgeFetch.mock.mockImplementation(async () => { throw new Error('unreachable'); });
  assert.equal(await acquireSidecarBrowserBridge(dataDir, 'offline'), null);
  assert.equal(await releaseSidecarBrowserBridge(dataDir, 'offline'), null);
  assert.deepEqual(timeout.mock.calls.map(c => c.arguments), [[15000], [3000]]);
});

test('shutting down the sidecar preserves a bridge descriptor published by another process', async t => {
  const server = require('node:http').createServer((_, res) => res.end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { dir } = await scopeSidecar(t, false, undefined, { browserController: { closeAll: async () => {} }, server });
  const file = join(dir, 'browser-bridge.json');
  const replacement = { ...JSON.parse(readFileSync(file, 'utf8')), pid: process.pid + 1 };
  writeFileSync(file, JSON.stringify(replacement));
  await new Promise(resolve => server.close(resolve));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), replacement);
});

test('browser routes delegate controls and cancel the session owner only on successful stop', async t => {
  const session = { session_id: 'tab-1', run_id: 'run-1', mode: 'agent' };
  const other = { session_id: 'tab-2', run_id: 'run-2', mode: 'agent' };
  const screenshot = { ok: true, path: 'shot.png', name: 'shot.png', mime: 'image/png', bytes: 91 };
  const blocked = { ok: false, decision: { allowed: false, action: 'payment_blocked' }, error: 'blocked' };
  const browserController = {
    listSessions: t.mock.fn(() => [session, other]),
    getSession: id => [session, other].find(s => s.session_id === id),
    dispatchInput: t.mock.fn(async () => ({ ok: true })),
    navigate: t.mock.fn(async (_, payload) => payload.action === 'goto' ? blocked : { ok: true, session }),
    captureScreenshot: t.mock.fn(async () => screenshot),
    takeOver: t.mock.fn(async id => id === other.session_id ? { ok: false, error: 'busy' } : { ok: true, session }),
    resumeAgent: t.mock.fn(async () => ({ ok: true, session })),
    closeAll: async () => {},
  };
  const { dir, get, post, routes } = await scopeSidecar(t, false, undefined, { browserController });
  const tab = { session_id: 'tab-1' };
  assert.deepEqual((await get('browser/sessions')).sessions, [session, other]);
  assert.deepEqual((await get('browser/sessions', { run_id: 'run-2' })).sessions, [other]);
  assert.deepEqual(browserController.listSessions.mock.calls.map(c => c.arguments), [[undefined], ['run-2']]);
  const input = { type: 'mouseDown', x: 12, y: 34, button: 'left' };
  assert.deepEqual(await post('browser/input', { ...tab, ...input }), { ok: true });
  assert.deepEqual(browserController.dispatchInput.mock.calls[0].arguments, [tab.session_id, input, 'human']);
  assert.deepEqual(await post('browser/navigate', { ...tab, action: 'reload' }), { ok: true, session });
  assert.deepEqual(browserController.navigate.mock.calls[0].arguments, [tab.session_id, { action: 'reload' }, 'human']);
  const navigation = await routes.get('POST /api/browser/navigate')({ ...tab, action: 'goto', url: 'https://example.test' });
  assert.equal(navigation.status, 400);
  assert.deepEqual(navigation.body, blocked);
  assert.deepEqual(await post('browser/screenshot', tab), screenshot);
  assert.deepEqual(browserController.captureScreenshot.mock.calls[0].arguments, [tab.session_id]);

  mkdirSync(join(dir, 'pending'), { recursive: true });
  for (const { run_id } of [session, other]) {
    writeFileSync(join(dir, 'pending', run_id + '.json'), JSON.stringify({ status: 'running' }));
  }
  const cancelled = runId => existsSync(join(dir, 'active', runId + '.cancel'));
  await post('browser/takeover', { ...tab, action: 'resume' });
  assert.deepEqual(browserController.resumeAgent.mock.calls[0].arguments, [tab.session_id]);
  assert.equal(cancelled(session.run_id), false);
  const takeover = routes.get('POST /api/browser/takeover');
  assert.equal((await takeover({ session_id: other.session_id, action: 'stop' })).status, 400);
  assert.equal((await takeover({ ...tab, action: 'invalid' })).status, 400);
  await post('browser/takeover', { ...tab, run_id: other.run_id, action: 'stop' });
  assert.deepEqual(browserController.takeOver.mock.calls.map(c => c.arguments), [[other.session_id], [tab.session_id]]);
  assert.equal(cancelled(session.run_id), true);
  assert.equal(cancelled(other.run_id), false);
  assert.equal((await routes.get('POST /api/browser/input')({ ...tab, type: 'bad' })).status, 400);
  assert.equal((await routes.get('POST /api/browser/screenshot')({})).status, 400);
  assert.equal((await routes.get('POST /api/browser/screenshot')({ session_id: 'absent' })).status, 404);
});

test('browser SSE sends the snapshot and live events, then unsubscribes on disconnect', async t => {
  const { createServer, IncomingMessage, ServerResponse } = require('node:http');
  const { EventEmitter, once } = require('node:events');
  const { PassThrough } = require('node:stream');
  const { setImmediate } = require('node:timers/promises');
  const events = new EventEmitter();
  const state = { session_id: 'tab', mode: 'agent' };
  const frame = { data_base64: 'YWJj', mime: 'image/jpeg', width: 4, height: 2, ts: 'now' };
  const browserController = {
    getSession: id => id === 'tab' ? { ...state, latest_frame: frame } : undefined,
    subscribe(id, listener) {
      events.on(id, listener);
      return () => { events.off(id, listener); events.emit('unsubscribed'); };
    },
    closeAll: t.mock.fn(async () => {}),
  };
  const server = createServer((_, res) => { res.writeHead(401); res.end(); });
  await scopeSidecar(t, false, undefined, { browserController, server });
  function request(method, path) {
    const socket = new PassThrough();
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = '/api/browser/' + path;
    // HTTP/1.0 lets us inspect the SSE bytes without HTTP chunk framing.
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 0;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    server.emit('request', req, res);
    return res;
  }
  assert.equal(request('POST', 'takeover').statusCode, 401);
  assert.equal(request('GET', 'stream').statusCode, 400);
  assert.equal(request('GET', 'stream?session_id=missing').statusCode, 404);
  const stream = request('GET', 'stream?session_id=tab');
  await setImmediate();
  const [headers, snapshot] = stream.socket.read(stream.socket.readableLength).toString().split('\r\n\r\n');
  assert.equal(stream.statusCode, 200);
  assert.match(headers, /content-type: text\/event-stream/i);
  const event = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
  assert.equal(snapshot, event('state', state) + event('frame', frame));
  const cursor = { x: 3, y: 2, label: 'A\nB' };
  events.emit('tab', { type: 'cursor', data: cursor });
  await setImmediate();
  assert.equal(stream.socket.read().toString(), event('cursor', cursor));
  const unsubscribed = once(events, 'unsubscribed', { signal: AbortSignal.timeout(5000) });
  stream.socket.destroy();
  await unsubscribed;
  assert.equal(events.listenerCount('tab'), 0);
  server.emit('close');
  assert.equal(browserController.closeAll.mock.callCount(), 1);
});

test('browser SSE flushes only the last pending frame on drain without another event', async () => {
  const { EventEmitter } = require('node:events');
  const { handleBrowserRoute } = await import('../sidecars/agy-hub/dist/browser-routes.js');
  const res = new EventEmitter();
  const writes = [];
  let writable = true;
  res.writeHead = () => {};
  res.write = chunk => { writes.push(chunk); return writable; };
  let publish;
  const controller = {
    getSession: () => ({ session_id: 'tab' }),
    subscribe: (_, listener) => { publish = listener; return () => {}; },
  };
  await handleBrowserRoute({ method: 'GET' }, res, new URL('http://localhost/api/browser/stream?session_id=tab'), { controller });
  const frame = n => publish({ type: 'frame', data: { data_base64: n } });
  res.writableNeedDrain = true;
  frame('first');
  frame('last');
  assert.equal(writes.length, 1); // Only the initial state has been written.
  assert.equal(res.listenerCount('drain'), 1);
  res.writableNeedDrain = false;
  res.emit('drain');
  assert.deepEqual(writes.slice(1), ['event: frame\ndata: {"data_base64":"last"}\n\n']);
  assert.equal(res.listenerCount('drain'), 0);

  writable = false;
  frame('accepted');
  frame('superseded');
  frame('newest');
  assert.equal(res.listenerCount('drain'), 1);
  writable = true;
  res.emit('drain');
  assert.deepEqual(writes.slice(2), ['event: frame\ndata: {"data_base64":"accepted"}\n\n',
    'event: frame\ndata: {"data_base64":"newest"}\n\n']);
  res.writableNeedDrain = true;
  frame('old-page');
  publish({ type: 'state', data: { target_id: 'page', latest_frame: undefined } });
  res.writableNeedDrain = false;
  res.emit('drain');
  assert.deepEqual(writes.slice(4), ['event: state\ndata: {"target_id":"page"}\n\n']);

  res.writableNeedDrain = true;
  frame('discarded');
  res.emit('close');
  assert.equal(res.listenerCount('drain'), 0);
  res.emit('drain');
  assert.equal(writes.length, 5);
});

test('slow browser SSE coalesces state, cursor and frame and unsubscribes at the buffer cap', async t => {
  const { EventEmitter } = require('node:events');
  const { handleBrowserRoute } = await import('../sidecars/agy-hub/dist/browser-routes.js');
  const res = new EventEmitter();
  const writes = [];
  const events = new EventEmitter();
  res.writeHead = () => {};
  res.write = chunk => { writes.push(chunk); return true; };
  res.end = res.destroy = t.mock.fn();
  await handleBrowserRoute({ method: 'GET' }, res, new URL('http://localhost/api/browser/stream?session_id=tab'), {
    controller: {
      getSession: () => ({ session_id: 'tab' }),
      subscribe: (_, listener) => { events.on('update', listener); return () => events.off('update', listener); },
    },
  });
  const publish = (type, data) => events.emit('update', { type, data });
  res.writableNeedDrain = true;
  for (let seq = 1; seq <= 10; seq++) {
    publish('state', { seq, latest_frame: { data_base64: 'frame bytes' } });
    publish('cursor', { seq });
    publish('frame', { seq });
  }
  assert.equal(writes.length, 1);
  assert.equal(res.listenerCount('drain'), 1);
  res.writableNeedDrain = false;
  res.emit('drain');
  assert.deepEqual(writes.slice(1).sort(), ['cursor', 'frame', 'state'].map(type => 'event: ' + type + '\ndata: {"seq":10}\n\n'));
  res.writableNeedDrain = true;
  publish('cursor', {});
  res.writableLength = 4 * 1024 * 1024 + 1;
  publish('frame', {});
  assert.ok(res.end.mock.callCount() > 0);
  assert.equal(events.listenerCount('update'), 0);
  assert.equal(res.listenerCount('drain'), 0);
});

test('media upload, scoped reads and image-only direct, followup and retry requests', async t => {
  const { pathToFileURL } = require('node:url');
  const launched = [];
  const { dir, routes, get, post } = await scopeSidecar(t, false, async req => { launched.push(req); });
  const cd = join(dir, 'work');
  mkdirSync(cd);
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const data_url = 'data:image/png;base64,' + png.toString('base64');
  const saved = await post('media/upload', { data_url, name: '../my image.png' });
  assert.equal(saved.name, 'my image.png');
  assert.equal(saved.mime, 'image/png');
  assert.equal(saved.bytes, png.length);
  const attachmentsRoot = join(realpathSync(dir), 'attachments');
  assert.ok(saved.path.startsWith(attachmentsRoot));
  assert.match(saved.path.slice(attachmentsRoot.length), /^[/\\]\d{8}[/\\][\da-f-]+\.png$/i);
  assert.deepEqual(readFileSync(saved.path), png);
  assert.equal((await get('media/image', { path: saved.path })).data_url, data_url);
  const upload = routes.get('POST /api/media/upload');
  assert.equal((await upload({ base64: 'invalid@base64' })).status, 400);
  assert.equal((await upload({ base64: Buffer.from('<svg/>').toString('base64'), mime: 'image/png' })).status, 415);
  assert.equal((await upload({ base64: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') })).status, 413);

  const { run_id } = await post('action/direct', { cd, images: [saved.path], session_id: 'session', browser: true, approval_policy: 'ask' });
  assert.deepEqual([launched[0].browser, launched[0].approval_policy], [true, 'ask']);
  assert.ok(launched[0].prompt.trim());
  assert.deepEqual(launched[0].image, [saved.path]);
  const ref = { path: saved.path, source: 'prompt' };
  const cited = join(dir, 'cited image.png');
  const outside = join(dir, 'outside.png');
  for (const file of [outside, cited, join(cd, 'local.png')]) writeFileSync(file, png);
  mkdirSync(join(dir, 'runs'), { recursive: true });
  writeFileSync(join(dir, 'runs', run_id + '.jsonl'), [
    { kind: 'prompt', text: 'Inspect', images: [ref] },
    { kind: 'message', text: '![preview](' + pathToFileURL(cited).href + ')' },
    { kind: 'command_output', text: '![](' + pathToFileURL(outside).href + ')' },
  ].map(JSON.stringify).join('\n') + '\n');
  for (const file of ['local.png', cited]) assert.equal((await get('media/image', { path: file, runId: run_id })).data_url, data_url);
  const image = routes.get('GET /api/media/image');
  assert.equal((await image({ path: '../outside.png', runId: run_id })).status, 403);
  assert.equal((await image({ path: cited })).status, 403);
  assert.equal((await image({ path: 'missing.png', runId: run_id })).status, 404);
  writeFileSync(join(cd, 'fake.png'), 'plain text');
  assert.equal((await image({ path: 'fake.png', runId: run_id })).status, 415);
  const direct = routes.get('POST /api/action/direct');
  for (const images of [outside, [outside], ['fake.png'], Array(9).fill(saved.path)]) {
    assert.equal((await direct({ cd, prompt: 'Inspect', images })).status, 400);
  }
  for (const invalid of [{ browser: 'false' }, { approval_policy: 'always' }]) {
    assert.equal((await direct({ cd, prompt: 'Inspect', ...invalid })).status, 400);
  }
  await post('action/followup', { run_id, action: 'resume', images: ['local.png'], browser: false, approval_policy: 'never' });
  assert.deepEqual([launched[1].browser, launched[1].approval_policy], [false, 'never']);
  await post('action/followup', { run_id, action: 'retry' });
  await post('action/followup', { run_id, action: 'retry', images: ['local.png'] });
  const realLocal = realpathSync(join(cd, 'local.png'));
  assert.deepEqual(launched.slice(1).map(req => req.image), [[realLocal], [saved.path], [realLocal]]);
  assert.equal(launched[2].prompt, 'Inspect');
});

test('sidecar describes configured DSH tools and persists gateway, rule and doctor settings', async t => {
  const { get, post } = await scopeSidecar(t);
  const gateway = { id: 'vision', protocol: 'openai-completions', base_url: 'https://api.deepseek.com', default_model: 'camera' };
  assert.equal((await post('gateways/save', { ...gateway, deepseek_official: true, api_key: 'test-search-key' })).saved.deepseek_official, true);
  await post('gateways/save', gateway);
  assert.equal((await get('gateways')).gateways.find(g => g.id === 'vision').deepseek_official, true);
  const probe = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, gateway.base_url + '/v1/models');
    assert.equal(init.headers.Authorization, 'Bearer test-search-key');
    return Response.json({ data: [{ id: 'camera', input_modalities: ['text', 'image'] }] });
  });
  assert.equal((await post('gateways/probe', gateway)).ok, true);
  probe.mock.restore();
  const overview = await get('engines/overview');
  assert.equal(overview.gateways.find(g => g.id === 'vision').deepseek_official, true);
  for (const id of ['minimax-m4', 'camera']) assert.ok(overview.dsh_image_models.vision.includes(id));
  const browserRows = async () => (await get('tool-surface', { backend: 'dsh' })).tools.filter(t => t.category === 'browser');
  const defaultDoc = await get('doctor');
  assert.equal(defaultDoc.defaults.browser_policy, 'on_demand');
  assert.equal(defaultDoc.defaults.subagent_policy, 'auto');
  assert.equal(defaultDoc.defaults.verification_policy, 'minimal');
  assert.equal(defaultDoc.defaults.max_nesting_depth, 1);
  assert.equal(defaultDoc.defaults.sandbox_network_access, true);
  assert.ok((await browserRows()).every(row => row.status === 'disabled_by_policy'));
  const config = { browser_policy: 'always', subagent_policy: 'off', verification_policy: 'risk_tested', max_nesting_depth: 2, dsh_approval_policy: 'ask', browser_path: 'test/chrome', sandbox_network_access: false };
  await post('config', config);
  const doctor = await get('doctor');
  for (const [key, value] of Object.entries(config)) assert.equal(doctor.defaults[key], value);
  assert.equal((await get('engines/overview')).sandbox_network_access, false);
  assert.ok((await browserRows()).some(row => row.status === 'available'));
  assert.ok((await get('tool-surface')).ok);
  const tools = (await get('tool-surface', { backend: 'dsh', gateway_id: 'vision', model: 'camera',
    session_mode: 'compact', sandbox: 'read-only', browser: 'true', approval_policy: 'ask' })).tools;
  const row = name => tools.find(t => t.tool === name);
  assert.equal(row('read_image').status, 'available');
  assert.equal(row('edit').status, 'blocked_by_sandbox');
  assert.equal(row('subagent').status, 'disabled_by_mode');
  assert.equal(row('web_search').status, 'available');
  assert.equal(row('mcp__chrome__navigate_page').status, 'blocked_by_sandbox');
  assert.match(row('pwsh').reason, /per-command approval/);
  const rule = { id: 'browse', name: 'Browser', match_description: 'browser tasks', backend: 'dsh', browser: false, subagent: false, approval_policy: 'never' };
  const mainRule = { id: 'main', owner: 'host', name: 'Main', match_description: 'main tasks' };
  const saved = await post('responsibilities/save', { preset: 'custom', rules: [rule, mainRule] });
  const templates = await post('responsibilities/templates/save', { custom_templates: [{ id: 'custom-1', name: 'Test', rules: [rule] }] });
  for (const result of [saved.config.rules[0], templates.config.custom_templates[0].rules[0]]) {
    assert.deepEqual([result.browser, result.subagent, result.approval_policy], [false, false, 'never']);
  }

  // /api/context-budget returns 3-engine measurements and obeys sandbox parameter
  const budgetWrite = await get('context-budget', { sandbox: 'workspace-write' });
  assert.equal(budgetWrite.ok, true);
  assert.equal(budgetWrite.budget.browser_policy, 'always');
  assert.equal(budgetWrite.budget.subagent_policy, 'off');
  assert.equal(budgetWrite.budget.antigravity.stdin_injected_tokens, 0);
  assert.equal(budgetWrite.budget.codex.stdin_injected_tokens, 0);
  assert.equal(budgetWrite.budget.dsh.stdin_injected_tokens, 0);
  assert.equal(budgetWrite.budget.codex.browser_enabled, true);
  assert.equal(budgetWrite.budget.dsh.subagent_enabled, false);
  const budgetRo = await get('context-budget', { sandbox: 'read-only' });
  assert.equal(budgetRo.budget.codex.browser_enabled, false);
  assert.equal(budgetRo.budget.dsh.browser_enabled, false);
});

test('/api/runs since stays unchanged across a 15-second boundary for a live run', async t => {
  const { dir, get } = await scopeSidecar(t);
  let now = Date.UTC(2026, 0, 1) + 14_999;
  t.mock.method(Date, 'now', () => now);
  const runId = 'working';
  const timestamp = new Date(now - 60_000).toISOString();
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify({
    event: 'run.started', run_id: runId, timestamp, started_at: timestamp, status: 'running',
  }) + '\n');
  mkdirSync(join(dir, 'active'));
  writeFileSync(join(dir, 'active', runId + '.json'), JSON.stringify({ owner_pid: process.pid }));

  const first = await get('runs');
  assert.equal(first.active_count, 1);
  now += 1;
  const unchanged = await get('runs', { since: first.version });
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.version, first.version);

  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== process.pid || signal !== 0) return kill(pid, signal);
    throw Object.assign(new Error('Exited worker fixture'), { code: 'ESRCH' });
  });
  const exited = await get('runs', { since: first.version });
  assert.equal(exited.active_count, 0);
  assert.notEqual(exited.version, first.version);
});

test('/api/runs limits metadata to returned sessions and shares one SDK deadline', async t => {
  const childProcess = require('node:child_process');
  const original = childProcess.execFile;
  const lookedUp = [];
  setEnv(t, { ANTIGRAVITY_AGENTAPI_EXE: 'metadata-fixture' });
  replaceBuiltin(t, childProcess, 'execFile', function(exe, args, options, callback) {
    if (exe !== 'metadata-fixture') return original.apply(this, arguments);
    const id = args.at(-1);
    lookedUp.push(id);
    const timer = setTimeout(() => callback(null, { stdout: JSON.stringify({ title: id }) }),
      id === 'visible' ? 1000 : id === 'query' ? 4000 : 0);
    t.after(() => clearTimeout(timer));
  });
  const { dir, get } = await scopeSidecar(t, false, undefined, { conversationId: 'configured' });
  const history = ['hidden', 'visible'].map((cid, i) => ({
    event: 'run.finished', run_id: cid, session_id: cid, conversation_id: cid, status: 'completed',
    timestamp: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }));
  writeFileSync(join(dir, 'history.jsonl'), history.map(JSON.stringify).join('\n') + '\n');
  const start = performance.now();
  const result = await get('runs', { limit: 1, conversationId: 'query' });
  const elapsed = performance.now() - start;
  assert.deepEqual(result.sessions.map(s => s.session_id), ['visible']);
  assert.deepEqual(Object.keys(result.conversations).sort(), ['configured', 'query', 'visible']);
  assert.deepEqual(lookedUp, ['visible', 'query']);
  assert.equal(result.conversations.visible.title, 'visible');
  assert.equal(result.conversations.query.title, '');
  assert.ok(elapsed < 3200, 'shared 2500 ms budget took ' + elapsed + ' ms');

  const { resolveAntigravityConversations } = await import('../sidecars/agy-hub/dist/antigravity.js');
  const retried = [];
  const options = { dataDir: dir, getMetadata: id => { retried.push(id); return { title: id }; } };
  const cached = await resolveAntigravityConversations(['query', 'visible'], { ...options, budgetMs: 0 });
  assert.equal(cached.visible.title, 'visible');
  assert.deepEqual(retried, []);
  assert.equal((await resolveAntigravityConversations(['query'], options)).query.title, 'query');
  assert.deepEqual(retried, ['query']);
});

test('approval decisions update runs polling immediately and only live requests can be decided', async t => {
  const { dir, routes, get, post } = await scopeSidecar(t);
  const now = new Date().toISOString();
  const history = ['working', 'finished'].map((run_id, i) => ({
    run_id, timestamp: now, started_at: now, status: i ? 'completed' : 'running', event: i ? 'run.finished' : 'run.started',
  }));
  writeFileSync(join(dir, 'history.jsonl'), history.map(JSON.stringify).join('\n') + '\n');
  const first = await get('runs');
  const id = 'approve-build';
  function createRequest(run_id) {
    const req = { id, run_id, tool_name: 'pwsh', session_id: 'root', created_at: now, expires_at: new Date(Date.now() + 60000).toISOString() };
    const folder = join(dir, 'approvals', run_id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, id + '.request.json'), JSON.stringify(req));
    return req;
  }
  const request = createRequest('working');
  createRequest('finished');
  const pending = await get('runs', { since: first.version });
  assert.deepEqual(pending.pending_approvals, [request]);
  assert.notEqual(pending.version, first.version);
  assert.deepEqual((await get('approvals')).approvals, [request]);
  for (const [runId, expected] of [['working', [request]], ['finished', []]]) {
    assert.deepEqual((await get('approvals', { runId })).approvals, expected);
    assert.deepEqual((await get('runs/detail', { id: runId })).pending_approvals, expected);
  }
  const body = { run_id: 'working', approval_id: id, decision: 'allowed-once' };
  const decide = routes.get('POST /api/approvals/decide');
  for (const [fields, status] of [[{ approval_id: '../bad' }, 400], [{ run_id: '../bad' }, 400], [{ decision: 'always' }, 400],
    [{ run_id: 'unknown' }, 404], [{ run_id: 'finished' }, 409]]) {
    assert.equal((await decide({}, { body: { ...body, ...fields } })).status, status);
  }
  assert.deepEqual(await post('approvals/decide', body), { ok: true });
  assert.equal(JSON.parse(readFileSync(join(dir, 'approvals', 'working', id + '.decision.json'))).outcome, 'allowed-once');
  assert.equal((await decide({}, { body })).status, 409);
  assert.deepEqual((await get('runs', { since: pending.version })).pending_approvals, []);
  assert.deepEqual((await get('approvals')).approvals, []);
});

test('pool quota serves a cold snapshot, shares live refreshes and retains cached quota on failure', async t => {
  const pending = Promise.withResolvers();
  const readAccountQuota = t.mock.fn(async (_dir, _id, options) => {
    if (options.skipLive) return { plan_type: 'local', live_synced: false };
    return pending.promise;
  });
  const { get, post } = await scopeSidecar(t, false, undefined, { readAccountQuota });
  setEnv(t, { AGY_HUB_NO_AUTO_WAKE: '1' });
  await post('codex/accounts/import-json', { auth_json: { tokens: { account_id: 'first', access_token: 'fixture' } } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal((await get('quota')).plan_type, 'local');
  assert.equal((await get('quota')).plan_type, 'local');
  const refresh = get('quota', { refresh: '1' });
  assert.equal(readAccountQuota.mock.callCount(), 2);
  assert.equal(readAccountQuota.mock.calls[1].arguments[2].forceRefresh, false);
  pending.resolve({ plan_type: 'live', live_synced: true });
  assert.equal((await refresh).plan_type, 'live');
  readAccountQuota.mock.mockImplementation(async () => { throw new Error('quota unavailable'); });
  now += 59_999;
  assert.equal((await get('quota')).live_synced, true);
  now++;
  const stale = await get('quota');
  assert.equal(stale.plan_type, 'live');
  assert.equal(stale.live_synced, false);
  assert.equal(readAccountQuota.mock.callCount(), 3);
  assert.deepEqual(await get('quota', { refresh: '1' }), stale);
  assert.equal(readAccountQuota.mock.callCount(), 4);
});

test('sidecar manages scope bindings, account imports, pool settings and per-account quota', async t => {
  const { routes, get, post } = await scopeSidecar(t);
  const scope = { scope_type: 'workspace', key: '/mnt/D/Project' };
  assert.deepEqual((await get('scopes')).templates.map(t => t.id), ['flagship', 'balanced', 'budget']);
  const bound = await post('scopes/bind', { ...scope, template_id: 'budget' });
  assert.equal(bound.scopes.workspaces['d:/project'].template_id, 'budget');
  assert.deepEqual((await get('scopes')).scopes, bound.scopes);
  assert.deepEqual((await post('scopes/clear', scope)).scopes.workspaces, {});
  const invalid = await routes.get('POST /api/scopes/bind')({ scope_type: 'unknown', key: 'x' });
  assert.equal(invalid.status, 400);

  assert.deepEqual((await get('codex/accounts')).accounts, []);
  for (const id of ['first', 'second']) {
    const auth_json = JSON.stringify({ tokens: { account_id: id, access_token: 'fixture-only-token' } });
    const imported = await post('codex/accounts/import-json', { auth_json, label: 'Account ' + id });
    assert.equal(imported.account.id, id);
    assert.doesNotMatch(JSON.stringify(imported), /fixture-only-token/);
  }
  assert.equal((await get('codex/accounts', { refresh: '1' })).accounts.length, 2);
  assert.equal((await post('codex/accounts/update', { strategy: 'most_remaining' })).strategy, 'most_remaining');
  assert.equal((await post('codex/accounts/update', { strategy: 'expiring_soon' })).strategy, 'expiring_soon');
  assert.deepEqual((await post('codex/accounts/update', { reorder: ['second', 'first'] })).accounts.map(a => a.id), ['second', 'first']);
  const updated = await post('codex/accounts/update', { id: 'second', label: 'Active', set_active: true, clear_cooldown: true });
  assert.equal(updated.active_account_id, 'second');
  const overview = await get('engines/overview');
  assert.equal(overview.codex_active_account_id, 'second');
  assert.equal(overview.codex_accounts_strategy, 'expiring_soon');
  assert.deepEqual(overview.codex_accounts, updated.accounts);
  assert.equal((await get('quota')).account_id, 'second');
  assert.equal((await get('quota', { accountId: 'first' })).account_id, 'first');
  assert.deepEqual((await post('codex/accounts/delete', { id: 'second' })).accounts.map(a => a.id), ['first']);
});

test('sidecar manages DSH model pools and publishes their snapshot in the engines overview', async t => {
  const { dir, get, post, routes } = await scopeSidecar(t);
  const poolsApi = await import('../dist/core/dsh-pools.js');

  const empty = await get('dsh/pools');
  assert.deepEqual(empty.pools, []);
  assert.deepEqual(empty.occupancy, {});
  assert.equal(typeof empty.is_peak_2x, 'boolean');

  const invalid = await routes.get('POST /api/dsh/pools/save')({}, { body: { id: '../bad' } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.ok, false);

  for (const gateway of [
    { id: 'pool-a', protocol: 'openai-completions', base_url: 'https://pool-a.example/v1', default_model: 'model-a' },
    { id: 'pool-b', protocol: 'openai-completions', base_url: 'https://pool-b.example/v1', default_model: 'model-b' },
  ]) {
    assert.equal((await post('gateways/save', gateway)).ok, true);
  }

  for (const body of [
    { id: 'main', enabled: 'true" onclick="alert(1)' },
    {
      id: 'main',
      members: [{
        id: 'member-a', gateway_id: 'pool-a', model: 'model-a',
        enabled: 'true" onclick="alert(1)',
      }],
    },
  ]) {
    const rejected = await routes.get('POST /api/dsh/pools/save')({}, { body });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.ok, false);
  }
  assert.deepEqual((await get('dsh/pools')).pools, []);

  const created = await post('dsh/pools/save', {
    id: 'main',
    name: 'Main pool',
    model_alias: 'shared-model',
    strategy: 'sequential',
    members: [
      { id: 'member-a', gateway_id: 'pool-a', model: 'model-a', label: 'A', max_concurrency: 1 },
      { gateway_id: 'pool-b', model: 'model-b', label: 'B' },
    ],
  });
  assert.equal(created.ok, true);
  assert.equal(created.saved.id, 'main');
  assert.equal(created.saved.model_alias, 'shared-model');
  assert.deepEqual(created.saved.members.map(member => member.id), ['member-a', 'member-2']);
  const [memberA, memberB] = created.saved.members;
  assert.deepEqual(
    [memberA.enabled, memberA.order, memberA.max_concurrency, memberA.cooldown_until, memberA.cooldown_reason],
    [true, 0, 1, null, ''],
  );
  assert.deepEqual(
    [memberB.enabled, memberB.order, memberB.max_concurrency, memberB.cooldown_until, memberB.cooldown_reason],
    [true, 1, 0, null, ''],
  );
  assert.deepEqual(created.occupancy, { main: {} });
  assert.equal(typeof created.is_peak_2x, 'boolean');
  assert.deepEqual((await get('dsh/pools')).pools, created.pools);

  const updated = await post('dsh/pools/save', { id: 'main', name: 'Renamed pool', enabled: true });
  assert.equal(updated.saved.name, 'Renamed pool');
  assert.deepEqual(updated.saved.members, created.saved.members);

  const strategy = await post('dsh/pools/strategy', { id: 'main', strategy: 'least_busy' });
  assert.equal(strategy.pool.strategy, 'least_busy');
  assert.equal(strategy.pools[0].strategy, 'least_busy');
  assert.equal((await routes.get('POST /api/dsh/pools/strategy')({}, { body: { id: 'main', strategy: 'bogus' } })).status, 400);

  const reordered = await post('dsh/pools/reorder', { id: 'main', member_ids: [memberB.id] });
  assert.deepEqual(reordered.pool.members.map(member => member.id), [memberB.id, memberA.id]);
  assert.deepEqual(reordered.pool.members.map(member => member.order), [0, 1]);

  poolsApi.markDshPoolMemberCooldown(dir, 'main', memberB.id, Date.now() + 60_000, 'rate limited');
  poolsApi.markDshPoolMemberAuthInvalid(dir, 'main', memberB.id, 'unauthorized');
  const seeded = poolsApi.loadDshPoolsStore(dir).pools[0].members.find(member => member.id === memberB.id);
  assert.ok(seeded.cooldown_until > Date.now());
  assert.equal(seeded.cooldown_reason, 'rate limited');
  assert.ok(seeded.auth_invalid_at);
  assert.equal(seeded.auth_invalid_reason, 'unauthorized');

  const patched = await post('dsh/pools/member', {
    pool_id: 'main',
    member_id: memberB.id,
    enabled: false,
    max_concurrency: 3,
    clear_cooldown: true,
    clear_auth_invalid: true,
  });
  assert.equal(patched.ok, true);
  assert.equal(patched.member.enabled, false);
  assert.equal(patched.member.max_concurrency, 3);
  assert.equal(patched.member.cooldown_until, null);
  assert.equal(patched.member.cooldown_reason, '');
  assert.equal(patched.member.auth_invalid_at, undefined);
  assert.equal(patched.member.auth_invalid_reason, undefined);
  const stored = poolsApi.loadDshPoolsStore(dir).pools[0].members.find(member => member.id === memberB.id);
  assert.equal(Object.hasOwn(stored, 'auth_invalid_at'), false);
  assert.equal(Object.hasOwn(stored, 'auth_invalid_reason'), false);
  assert.deepEqual(
    [stored.enabled, stored.max_concurrency, stored.cooldown_until, stored.cooldown_reason],
    [false, 3, null, ''],
  );

  const refreshedAll = await post('dsh/pools/quota/refresh', {});
  assert.equal(refreshedAll.ok, true);
  for (const pool of refreshedAll.pools) {
    for (const member of pool.members) {
      assert.equal(member.last_quota.provider_kind, 'generic');
      assert.ok(Number.isFinite(Date.parse(member.last_quota.fetched_at)));
    }
  }
  assert.equal((await post('dsh/pools/quota/refresh', { pool_id: 'main' })).ok, true);
  assert.equal((await routes.get('POST /api/dsh/pools/quota/refresh')({}, { body: { pool_id: 'missing' } })).status, 400);

  const listed = await get('dsh/pools');
  const overview = await get('engines/overview');
  assert.deepEqual(overview.dsh_pools, listed.pools);
  assert.deepEqual(overview.dsh_pool_occupancy, { main: {} });
  assert.equal(typeof overview.dsh_pool_is_peak_2x, 'boolean');

  const deleted = await post('dsh/pools/delete', { id: 'main' });
  assert.equal(deleted.ok, true);
  assert.deepEqual(deleted.pools, []);
  assert.deepEqual(deleted.occupancy, {});
  assert.equal((await routes.get('POST /api/dsh/pools/delete')({}, { body: { id: 'main' } })).status, 400);
});

test('direct and followup actions accept virtual pool gateway IDs', async t => {
  const launched = [];
  const { dir, post } = await scopeSidecar(t, false, async request => { launched.push(request); });
  const cd = join(dir, 'workspace');
  mkdirSync(cd);
  await post('gateways/save', {
    id: 'pool-gateway', protocol: 'openai-completions',
    base_url: 'https://pool-gateway.example/v1', default_model: 'pool-model',
  });
  await post('dsh/pools/save', {
    id: 'main', model_alias: 'pool-alias',
    members: [{ id: 'member-a', gateway_id: 'pool-gateway', model: 'pool-model' }],
  });

  const direct = await post('action/direct', {
    cd, prompt: 'Inspect the workspace', gateway_id: 'pool:main', session_id: 'pool-session',
  });
  assert.equal(launched.length, 1);
  assert.equal(launched[0].gateway_id, 'pool:main');
  const pending = JSON.parse(readFileSync(join(dir, 'pending', direct.run_id + '.json'), 'utf8'));
  assert.deepEqual([pending.gateway_id, pending.backend, pending.model], ['pool:main', 'dsh', 'pool-alias']);
  assert.equal(pending.session_id, 'pool-session');

  const resumed = await post('action/followup', {
    run_id: direct.run_id, action: 'resume', gateway_id: 'pool:main', prompt: 'Continue',
  });
  assert.equal(launched.length, 2);
  assert.equal(launched[1].gateway_id, 'pool:main');
  const resumedPending = JSON.parse(readFileSync(join(dir, 'pending', resumed.run_id + '.json'), 'utf8'));
  assert.deepEqual([resumedPending.gateway_id, resumedPending.backend, resumedPending.model], ['pool:main', 'dsh', 'pool-alias']);

  const completedRun = {
    schema_version: 2,
    event: 'run.finished',
    run_id: 'completed-pool-run',
    timestamp: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    status: 'completed',
    source: 'direct',
    backend: 'dsh',
    gateway_id: 'g1',
    protocol: 'openai-completions',
    dsh_pool_id: 'main',
    dsh_pool_member_id: 'member-a',
    model: 'concrete-model',
    reasoning_effort: '',
    sandbox: 'workspace-write',
    cd,
    session_id: 'pool-session',
    prompt_preview: 'Completed pool run',
    events_file: 'runs/completed-pool-run.jsonl',
  };
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify(completedRun) + '\n');
  const completedFollowup = await post('action/followup', {
    run_id: completedRun.run_id, action: 'resume', prompt: 'Continue pooled',
  });
  assert.equal(launched.length, 3);
  assert.deepEqual(
    [launched[2].gateway_id, launched[2].backend, launched[2].model],
    ['pool:main', 'dsh', 'pool-alias'],
  );
  const completedPending = JSON.parse(readFileSync(join(dir, 'pending', completedFollowup.run_id + '.json'), 'utf8'));
  assert.deepEqual(
    [completedPending.gateway_id, completedPending.backend, completedPending.model],
    ['pool:main', 'dsh', 'pool-alias'],
  );
});

test('sidecar gateway v2 APIs manage ordering, health, custom quota URLs and global pool strategy', async t => {
  const { dir, get, post, routes } = await scopeSidecar(t);
  setEnv(t, { AGY_POOL_KEY: 'fixture-key' });
  const poolsApi = await import('../dist/core/dsh-pools.js');
  const gatewaysApi = await import('../dist/core/gateways.js');
  const quotaUrl = 'https://quota.example/usage';
  const gatewayOne = {
    id: 'g1', name: 'Provider 1', protocol: 'openai-completions',
    base_url: 'https://g1.example/v1', default_model: 'shared-auto', models: ['shared-auto'],
    auth_type: 'env', secret_ref: 'AGY_POOL_KEY',
    max_concurrency: 3, quota_url: quotaUrl, order: 5, enabled: true,
  };
  const gatewayTwo = {
    id: 'g2', name: 'Provider 2', protocol: 'openai-completions',
    base_url: 'https://g2.example/v1', default_model: 'shared-auto', models: ['shared-auto'],
    auth_type: 'env', secret_ref: 'AGY_POOL_KEY',
    max_concurrency: 2, order: 6, enabled: true,
  };
  const savedOne = await post('gateways/save', gatewayOne);
  assert.equal(savedOne.saved.max_concurrency, 3);
  assert.equal(savedOne.saved.quota_url, quotaUrl);
  assert.equal(savedOne.saved.order, 5);
  assert.equal(savedOne.saved.enabled, true);
  for (const key of ['dsh_unified_models', 'dsh_gateway_occupancy', 'dsh_pool_strategy', 'is_peak_2x']) {
    assert.ok(Object.hasOwn(savedOne, key), key);
  }
  await post('gateways/save', gatewayTwo);

  const disabledProvider = await post('gateways/save', { id: 'g1', enabled: false });
  assert.equal(disabledProvider.saved.enabled, false);
  assert.equal(disabledProvider.saved.max_concurrency, 3);
  assert.equal(disabledProvider.saved.quota_url, quotaUrl);
  assert.equal((await post('gateways/save', { id: 'g1', enabled: true })).saved.enabled, true);
  const disabledNative = await post('gateways/save', { id: 'codex-native', enabled: false });
  assert.equal(disabledNative.saved.enabled, false);
  assert.equal(disabledNative.saved.protocol, 'native-oauth');
  assert.equal((await post('gateways/save', { id: 'codex-native', enabled: true })).saved.enabled, true);

  const pool = await post('dsh/pools/save', {
    id: 'main', name: 'Main', model_alias: 'pool-alias', strategy: 'inherit',
    members: [{ id: 'member-g1', gateway_id: 'g1', model: 'shared-auto' }],
  });
  assert.equal(pool.saved.strategy, 'inherit');
  assert.equal(pool.pool_strategy, 'least_busy');
  assert.ok(Array.isArray(pool.unified_models));
  assert.equal(typeof pool.gateway_occupancy, 'object');
  assert.equal(typeof pool.is_peak_2x, 'boolean');
  assert.equal((await post('dsh/pools/strategy', { id: 'main', strategy: 'inherit' })).pool.strategy, 'inherit');

  const globalStrategy = await post('dsh/pool-strategy', { strategy: 'least_busy' });
  assert.equal(globalStrategy.strategy, 'least_busy');
  assert.equal(globalStrategy.dsh_pool_strategy, 'least_busy');
  assert.equal(globalStrategy.dsh_unified_models.find(model => model.id === 'main').effective_strategy, 'least_busy');
  assert.deepEqual(globalStrategy.dsh_pool_occupancy, { main: {} });
  assert.equal((await routes.get('POST /api/dsh/pool-strategy')({}, { body: { strategy: 'inherit' } })).status, 400);

  for (const body of [
    { ...gatewayOne, id: 'bad-max', max_concurrency: -1 },
    { ...gatewayOne, id: 'bad-order', order: 1.5 },
    { ...gatewayOne, id: 'bad-enabled', enabled: 'true' },
    { ...gatewayOne, id: 'bad-quota', quota_url: 42 },
  ]) {
    assert.equal((await routes.get('POST /api/gateways/save')({}, { body })).status, 400);
  }

  const reordered = await post('gateways/reorder', { ids: ['g2', 'g1'] });
  assert.deepEqual(reordered.gateways.map(gateway => gateway.id), ['g2', 'g1', 'codex-native']);
  assert.deepEqual(reordered.gateways.map(gateway => gateway.order), [0, 1, 2]);
  for (const key of ['dsh_unified_models', 'dsh_gateway_occupancy', 'dsh_pool_strategy', 'is_peak_2x']) {
    assert.ok(Object.hasOwn(reordered, key), key);
  }

  const healthAt = Date.now();
  gatewaysApi.updateGatewayRuntimeHealth(dir, 'g1', {
    cooldown_until: healthAt + 60_000,
    cooldown_reason: 'rate limited',
    auth_invalid_at: new Date(healthAt).toISOString(),
    auth_invalid_reason: 'unauthorized',
  });
  poolsApi.markDshPoolMemberCooldown(dir, 'main', 'member-g1', healthAt + 60_000, 'rate limited');
  poolsApi.markDshPoolMemberAuthInvalid(dir, 'main', 'member-g1', 'unauthorized');
  const cleared = await post('gateways/health/clear', {
    gateway_id: 'g1', clear_cooldown: true, clear_auth_invalid: true,
  });
  const clearedGateway = cleared.gateways.find(gateway => gateway.id === 'g1');
  assert.equal(clearedGateway.cooldown_until, null);
  assert.equal(clearedGateway.cooldown_reason, '');
  assert.equal(clearedGateway.auth_invalid_at, undefined);
  assert.equal(clearedGateway.auth_invalid_reason, undefined);
  const clearedMember = cleared.dsh_pools[0].members.find(member => member.id === 'member-g1');
  assert.equal(clearedMember.cooldown_until, null);
  assert.equal(clearedMember.cooldown_reason, '');
  assert.equal(clearedMember.auth_invalid_at, undefined);
  const storedMember = poolsApi.loadDshPoolsStore(dir).pools[0].members.find(member => member.id === 'member-g1');
  assert.equal(Object.hasOwn(storedMember, 'auth_invalid_at'), false);
  assert.equal(Object.hasOwn(storedMember, 'auth_invalid_reason'), false);
  assert.ok(Array.isArray(cleared.dsh_pools));
  assert.ok(Array.isArray(cleared.dsh_unified_models));
  assert.equal(typeof cleared.dsh_gateway_occupancy, 'object');

  const quotaCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    quotaCalls.push([String(url), init?.headers?.Authorization]);
    return Response.json({
      windows: [{ label: 'Monthly', used_percent: 25, remaining_percent: 75, resets_at: Date.now() + 3600_000 }],
    });
  });
  const refreshed = await post('gateways/quota/refresh', { gateway_id: 'g1' });
  assert.deepEqual(quotaCalls, [[quotaUrl, 'Bearer fixture-key']]);
  const refreshedGateway = refreshed.gateways.find(gateway => gateway.id === 'g1');
  assert.equal(refreshedGateway.last_quota.provider_kind, 'custom');
  assert.equal(refreshedGateway.last_quota.windows[0].remaining_percent, 75);
  const refreshedMember = refreshed.dsh_pools[0].members.find(member => member.id === 'member-g1');
  assert.equal(refreshedMember.last_quota.provider_kind, 'custom');
  for (const key of [
    'dsh_pools', 'dsh_unified_models', 'dsh_gateway_occupancy', 'dsh_pool_occupancy',
    'dsh_pool_strategy', 'is_peak_2x',
  ]) {
    assert.ok(Object.hasOwn(refreshed, key), key);
  }

  const overview = await get('engines/overview');
  assert.deepEqual(overview.gateways.map(gateway => gateway.id), ['g2', 'g1', 'codex-native']);
  assert.equal(overview.dsh_pool_strategy, 'least_busy');
  assert.equal(typeof overview.dsh_pool_is_peak_2x, 'boolean');
  assert.equal(typeof overview.dsh_gateway_occupancy, 'object');
  assert.equal(typeof overview.dsh_pool_occupancy, 'object');
  assert.ok(Array.isArray(overview.dsh_unified_models));
  const implicit = overview.dsh_unified_models.find(model => (
    model.is_pool && !model.is_explicit && model.model_alias === 'shared-auto'
  ));
  assert.ok(implicit);
  assert.equal(implicit.gateway_id, 'pool:shared-auto');
  assert.equal(implicit.effective_strategy, 'least_busy');

  const pools = await get('dsh/pools');
  for (const key of ['pools', 'occupancy', 'unified_models', 'gateway_occupancy', 'pool_strategy', 'is_peak_2x']) {
    assert.ok(Object.hasOwn(pools, key), key);
  }
  assert.equal(pools.pool_strategy, 'least_busy');
  assert.deepEqual(pools.unified_models, overview.dsh_unified_models);
});

test('gateway quota token save, sparse toggle, clear and strict validation', async t => {
  const { get, post, routes } = await scopeSidecar(t);
  const quotaToken = 'quota-token-secret-1234';
  const masked = 'quot****1234';
  const gateway = {
    id: 'quota-gw', protocol: 'openai-completions',
    base_url: 'https://quota-gw.example/v1',
    default_model: 'quota-model', models: ['quota-model'],
    quota_url: 'https://quota.example/usage',
  };

  const saved = await post('gateways/save', { ...gateway, quota_token: quotaToken });
  assert.equal(saved.saved.has_quota_token, true);
  assert.equal(saved.saved.quota_token_masked, masked);
  assert.equal(JSON.stringify(saved).includes(quotaToken), false);
  assert.equal(saved.gateways.find(item => item.id === gateway.id).has_quota_token, true);

  for (const [body, label] of [
    [{ ...gateway, id: 'bad-quota-token', quota_token: 42 }, 'quota token'],
    [{ id: gateway.id, clear_quota_token: 'true' }, 'clear flag'],
  ]) {
    const rejected = await routes.get('POST /api/gateways/save')({}, { body });
    assert.equal(rejected.status, 400, label);
  }
  assert.equal((await get('gateways')).gateways.some(item => item.id === 'bad-quota-token'), false);
  assert.equal((await get('gateways')).gateways.find(item => item.id === gateway.id).has_quota_token, true);

  const toggled = await post('gateways/save', { id: gateway.id, enabled: false });
  assert.equal(toggled.saved.enabled, false);
  assert.equal(toggled.saved.has_quota_token, true);
  assert.equal(toggled.saved.quota_token_masked, masked);
  const listed = await get('gateways');
  assert.equal(listed.gateways.find(item => item.id === gateway.id).has_quota_token, true);
  assert.equal(listed.gateways.find(item => item.id === gateway.id).quota_token_masked, masked);

  const cleared = await post('gateways/save', { id: gateway.id, clear_quota_token: true });
  assert.equal(cleared.saved.has_quota_token, false);
  assert.equal(cleared.saved.quota_token_masked, '');
  assert.equal((await get('gateways')).gateways.find(item => item.id === gateway.id).has_quota_token, false);
});

test('read-only DSH steering waits for the first active turn while writable runs steer immediately', async t => {
  const { dir, routes } = await scopeSidecar(t);
  const now = new Date().toISOString();
  const steer = routes.get('POST /api/runs/steer');

  const writePendingRun = (runId, sandbox) => {
    mkdirSync(join(dir, 'pending'), { recursive: true });
    writeFileSync(join(dir, 'pending', runId + '.json'), JSON.stringify({
      schema_version: 2, event: 'pending', run_id: runId, status: 'running', timestamp: now,
      finished_at: '', duration_ms: 0, backend: 'dsh', gateway_id: 'local', protocol: 'openai-completions',
      sandbox, cd: dir, session_id: 'sid-' + runId, prompt_preview: 'steer ' + runId,
      events_file: 'runs/' + runId + '.jsonl', summary: '', error: '',
      changed_files_count: 0, changed_files: [],
    }));
  };
  const writeEvents = (runId, events) => {
    mkdirSync(join(dir, 'runs'), { recursive: true });
    writeFileSync(join(dir, 'runs', runId + '.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n');
  };
  const ackNextSteer = async (runId) => {
    const steerDir = join(dir, 'steer', runId);
    for (let attempt = 0; attempt < 400; attempt++) {
      let names = [];
      try { names = readdirSync(steerDir); } catch { /* not created yet */ }
      const steerFile = names.find((name) => name.endsWith('.steer.json'));
      if (steerFile) {
        const payload = JSON.parse(readFileSync(join(steerDir, steerFile), 'utf8'));
        const ackPath = join(steerDir, steerFile.replace(/\.steer\.json$/, '.ack.json'));
        const tempAck = ackPath + '.tmp';
        writeFileSync(tempAck, JSON.stringify({ ok: true, injected_at: new Date().toISOString() }));
        renameSync(tempAck, ackPath);
        return payload;
      }
      await delay(10);
    }
    throw new Error('Steer request never reached the run: ' + runId);
  };

  const promptEvent = { seq: 1, ts: now, kind: 'prompt', text: 'Inspect the workspace' };
  const initEvent = { seq: 2, ts: now, kind: 'status', raw_type: 'init', phase_id: 'phase-init' };
  const staleTurnEvent = { seq: 3, ts: now, kind: 'status', raw_type: 'turn.started', phase_id: 'phase-stale' };
  const reconnectEvent = { seq: 4, ts: now, kind: 'reconnect', text: 'Retrying after permission setup' };
  writePendingRun('ro-init', 'read-only');
  writeEvents('ro-init', [promptEvent, initEvent]);
  const initializing = await steer({ run_id: 'ro-init', note: 'early steer' }, { body: { run_id: 'ro-init', note: 'early steer' } });
  assert.equal(initializing.status, 409);
  assert.deepEqual(
    [initializing.body.ok, initializing.body.error],
    [false, 'steer_initializing'],
  );
  assert.match(initializing.body.message, /read-only permissions/);
  assert.equal(existsSync(join(dir, 'steer', 'ro-init')), false, 'rejected steer must not write .steer.json');

  // A turn.started emitted before the retry reconnect belongs to the previous
  // attempt and must not unlock steering for the current attempt.
  writeEvents('ro-init', [promptEvent, initEvent, staleTurnEvent, reconnectEvent]);
  const staleAttempt = await steer(
    { run_id: 'ro-init', note: 'stale attempt steer' },
    { body: { run_id: 'ro-init', note: 'stale attempt steer' } }
  );
  assert.equal(staleAttempt.status, 409);
  assert.equal(staleAttempt.body.error, 'steer_initializing');
  assert.equal(existsSync(join(dir, 'steer', 'ro-init')), false);

  writeEvents('ro-init', [
    promptEvent, initEvent, staleTurnEvent, reconnectEvent,
    { seq: 5, ts: now, kind: 'message', text: 'Current attempt is live' },
  ]);
  const activeAck = ackNextSteer('ro-init');
  const active = await steer({ run_id: 'ro-init', note: 'now steer' }, { body: { run_id: 'ro-init', note: 'now steer' } });
  const delivered = await activeAck;
  assert.equal(active.status, 200, JSON.stringify(active.body));
  assert.equal(active.body.ok, true);
  assert.equal(delivered.text, 'now steer');

  writePendingRun('ww-init', 'workspace-write');
  const writableAck = ackNextSteer('ww-init');
  const writable = await steer(
    { run_id: 'ww-init', note: 'workspace write steer' },
    { body: { run_id: 'ww-init', note: 'workspace write steer' } }
  );
  await writableAck;
  assert.equal(writable.status, 200, JSON.stringify(writable.body));
  assert.equal(writable.body.ok, true);
});

test('sparse gateway saves patch under the gateways lock and keep concurrent endpoint/secret updates', async t => {
  const fs = require('node:fs');
  const { dir, routes } = await scopeSidecar(t);
  const gatewayPath = join(dir, 'gateways.json');
  const lockDir = gatewayPath + '.lock.d';
  const seed = {
    schema_version: 1,
    default_gateway_id: 'sparse-gw',
    gateways: [{
      id: 'sparse-gw', name: 'Sparse Gateway', protocol: 'openai-completions',
      base_url: 'https://before.example/v1', auth_type: 'secret', secret_ref: 'gw:sparse-gw',
      default_model: 'sparse-model', models: ['sparse-model'], extra_headers: {},
      preferred_backend: 'auto', enabled: true, order: 3, max_concurrency: 2,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    }],
    updated_at: '2026-01-01T00:00:00.000Z',
  };
  writeFileSync(gatewayPath, JSON.stringify(seed));

  // Simulate another writer committing a new endpoint/secret after the route
  // has read the pre-lock snapshot but before it acquires the gateways lock.
  const originalReadFileSync = fs.readFileSync;
  let injected = false;
  replaceBuiltin(t, fs, 'readFileSync', function (path, ...args) {
    const result = originalReadFileSync.call(this, path, ...args);
    if (!injected && String(path).endsWith('gateways.json')) {
      let locked = false;
      try { locked = readdirSync(lockDir).length > 0; } catch { /* no lock yet */ }
      if (!locked) {
        injected = true;
        const store = JSON.parse(result.toString('utf8'));
        const gateway = store.gateways.find((item) => item.id === 'sparse-gw');
        gateway.base_url = 'https://concurrent.example/v2';
        gateway.secret_ref = 'gw:concurrent';
        writeFileSync(gatewayPath, JSON.stringify(store));
      }
    }
    return result;
  });

  const response = await routes.get('POST /api/gateways/save')({}, { body: { id: 'sparse-gw', enabled: false } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(injected, true, 'the test should interleave the concurrent write before the lock is taken');
  assert.equal(response.body.saved.enabled, false);
  assert.equal(response.body.saved.base_url, 'https://concurrent.example/v2');
  assert.equal(response.body.saved.secret_ref, 'gw:concurrent');
  assert.equal(response.body.saved.default_model, 'sparse-model');
  assert.equal(response.body.saved.max_concurrency, 2);
  assert.equal(response.body.saved.order, 3);
  const stored = JSON.parse(readFileSync(gatewayPath, 'utf8')).gateways.find((item) => item.id === 'sparse-gw');
  assert.deepEqual(
    [stored.enabled, stored.base_url, stored.secret_ref],
    [false, 'https://concurrent.example/v2', 'gw:concurrent'],
  );
});

test('full-profile saves of an existing gateway still patch and keep omitted hidden fields', async t => {
  const { post } = await scopeSidecar(t);
  await post('gateways/save', {
    id: 'patch-full', name: 'Patch Full', protocol: 'openai-completions',
    base_url: 'https://patch-full.example/v1', auth_type: 'env', secret_ref: 'PATCH_FULL_KEY',
    default_model: 'model-a', models: ['model-a', 'model-b'],
    extra_headers: { 'X-Patch-Test': 'preserved' }, preferred_backend: 'dsh', enabled: false,
  });

  const updated = await post('gateways/save', {
    id: 'patch-full', name: 'Patch Full Renamed', protocol: 'openai-completions',
    base_url: 'https://patch-full.example/v2', auth_type: 'env',
  });
  assert.equal(updated.saved.name, 'Patch Full Renamed');
  assert.equal(updated.saved.base_url, 'https://patch-full.example/v2');
  assert.equal(updated.saved.enabled, false, 'patch must preserve the omitted enabled flag');
  assert.deepEqual(updated.saved.models, ['model-a', 'model-b'], 'patch must preserve omitted models');
  assert.deepEqual(updated.saved.extra_headers, { 'X-Patch-Test': 'preserved' }, 'patch must preserve omitted headers');
  assert.equal(updated.saved.default_model, 'model-a');
  assert.equal(updated.saved.preferred_backend, 'dsh');
});

test('followup keeps pool routing and falls back to an enabled member model when one provider remains', async t => {
  const launched = [];
  const { dir, post } = await scopeSidecar(t, false, async (request) => { launched.push(request); });
  const cd = join(dir, 'fallback-pool-workspace');
  mkdirSync(cd);
  setEnv(t, { AGY_POOL_KEY: 'fixture-key' });
  for (const [id, model] of [['pool-a', 'model-a'], ['pool-b', 'model-b']]) {
    await post('gateways/save', {
      id, name: id, protocol: 'openai-completions', base_url: `https://${id}.example/v1`,
      default_model: model, models: [model], auth_type: 'env', secret_ref: 'AGY_POOL_KEY', enabled: true,
    });
  }
  await post('dsh/pools/save', {
    id: 'fallback-pool', name: 'Fallback', model_alias: 'pool-alias', strategy: 'inherit',
    members: [
      { id: 'member-a', gateway_id: 'pool-a', model: 'model-a', enabled: false },
      { id: 'member-b', gateway_id: 'pool-b', model: 'model-b', enabled: true },
    ],
  });
  // Empty the alias so the follow-up must resolve the enabled member model.
  const poolsPath = join(dir, 'dsh-pools.json');
  const poolStore = JSON.parse(readFileSync(poolsPath, 'utf8'));
  delete poolStore.pools.find((pool) => pool.id === 'fallback-pool').model_alias;
  writeFileSync(poolsPath, JSON.stringify(poolStore));
  await post('gateways/save', { id: 'pool-a', enabled: false });

  const completedRun = {
    schema_version: 2,
    event: 'run.finished',
    run_id: 'completed-fallback-pool',
    timestamp: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    status: 'completed',
    source: 'direct',
    backend: 'dsh',
    gateway_id: 'pool-a',
    protocol: 'openai-completions',
    dsh_pool_id: 'fallback-pool',
    dsh_pool_member_id: 'member-a',
    model: 'stale-member-model',
    reasoning_effort: '',
    sandbox: 'workspace-write',
    cd,
    session_id: 'fallback-session',
    prompt_preview: 'Completed fallback pool run',
    events_file: 'runs/completed-fallback-pool.jsonl',
  };
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify(completedRun) + '\n');
  const resumed = await post('action/followup', {
    run_id: completedRun.run_id, action: 'resume', prompt: 'Continue fallback pool',
  });
  assert.equal(launched.length, 1);
  assert.deepEqual(
    [launched[0].gateway_id, launched[0].backend, launched[0].model],
    ['pool:fallback-pool', 'dsh', 'model-b'],
  );
  const pending = JSON.parse(readFileSync(join(dir, 'pending', resumed.run_id + '.json'), 'utf8'));
  assert.deepEqual(
    [pending.gateway_id, pending.backend, pending.model],
    ['pool:fallback-pool', 'dsh', 'model-b'],
  );
});

test('direct and followup actions route implicit auto-merged pool IDs', async t => {
  const launched = [];
  const { dir, post } = await scopeSidecar(t, false, async request => { launched.push(request); });
  const cd = join(dir, 'implicit-workspace');
  mkdirSync(cd);
  setEnv(t, { AGY_AUTO_KEY: 'fixture-key' });
  for (const id of ['auto-a', 'auto-b']) {
    await post('gateways/save', {
      id, protocol: 'openai-completions', base_url: `https://${id}.example/v1`,
      default_model: 'auto-shared', models: ['auto-shared'],
      auth_type: 'env', secret_ref: 'AGY_AUTO_KEY',
    });
  }
  const { listUnifiedDshModels } = await import('../dist/core/dsh-pools.js');
  const implicit = listUnifiedDshModels(dir).find(model => (
    model.is_pool && !model.is_explicit && model.model_alias === 'auto-shared'
  ));
  assert.ok(implicit);
  assert.equal(implicit.gateway_id, 'pool:auto-shared');

  const direct = await post('action/direct', {
    cd, prompt: 'Inspect the implicit pool', gateway_id: implicit.gateway_id, session_id: 'implicit-session',
  });
  assert.equal(launched.length, 1);
  assert.equal(launched[0].gateway_id, implicit.gateway_id);
  const pending = JSON.parse(readFileSync(join(dir, 'pending', direct.run_id + '.json'), 'utf8'));
  assert.deepEqual(
    [pending.gateway_id, pending.backend, pending.model],
    [implicit.gateway_id, 'dsh', 'auto-shared'],
  );

  const completedRun = {
    schema_version: 2,
    event: 'run.finished',
    run_id: 'completed-implicit-pool',
    timestamp: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    status: 'completed',
    source: 'direct',
    backend: 'dsh',
    gateway_id: 'missing-gateway',
    protocol: 'openai-completions',
    dsh_pool_id: implicit.id,
    dsh_pool_member_id: implicit.members[0].id,
    model: 'concrete-model',
    reasoning_effort: '',
    sandbox: 'workspace-write',
    cd,
    session_id: 'implicit-session',
    prompt_preview: 'Completed implicit pool run',
    events_file: 'runs/completed-implicit-pool.jsonl',
  };
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify(completedRun) + '\n');
  const resumed = await post('action/followup', {
    run_id: completedRun.run_id, action: 'resume', prompt: 'Continue implicit',
  });
  assert.equal(launched.length, 2);
  assert.deepEqual(
    [launched[1].gateway_id, launched[1].backend, launched[1].model],
    [implicit.gateway_id, 'dsh', 'auto-shared'],
  );
  const resumedPending = JSON.parse(readFileSync(join(dir, 'pending', resumed.run_id + '.json'), 'utf8'));
  assert.deepEqual(
    [resumedPending.gateway_id, resumedPending.backend, resumedPending.model],
    [implicit.gateway_id, 'dsh', 'auto-shared'],
  );
});

test('engine toggles sync the managed matrix and both responsibility previews reflect availability', async t => {
  const { dir, get, post } = await scopeSidecar(t);
  const { KNOWN_DSH_MODEL_EFFORTS } = await import('../dist/core/model-efforts.js');
  const agents = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(dirname(agents), { recursive: true });
  writeFileSync(agents, '<!-- agy-hub:responsibilities:start -->\n\n<!-- agy-hub:responsibilities:end -->');
  for (const [codex, dsh, reason] of [[false, true, 'disabled'], [true, false, ''], [true, true, 'quota']]) {
    if (reason === 'quota') writeFileSync(join(dir, 'quota-guard.json'), JSON.stringify({ paused: true, resets_at: Date.now() + 60_000 }));
    await post('engines/model-params', { engine_enabled: { codex, dsh } });
    for (const path of ['responsibilities', 'responsibilities/preview']) {
      const result = await get(path);
      assert.deepEqual(result.dsh_model_efforts, KNOWN_DSH_MODEL_EFFORTS);
      assert.equal(result.codex_available, reason === '');
      assert.equal(result.dsh_available, dsh);
      assert.equal(result.codex_unavailable_reason, reason);
      assert.ok(readFileSync(agents, 'utf8').includes(result.compiled_preview));
      assert.match(result.compiled_preview, dsh ? /Codex 暂不可用/ : /DSH 暂不可用/);
    }
  }
});

test('auto-substitute endpoint updates only the flag and requires a boolean', async t => {
  const { get, post, routes } = await scopeSidecar(t);
  const snapshot = (await get('responsibilities')).config;
  const latest = (await post('responsibilities/preset', { preset: 'balanced' })).config;
  const path = 'responsibilities/auto-substitute';
  const saved = await post(path, { ...snapshot, auto_substitute: false });
  assert.equal(saved.config.auto_substitute, false);
  assert.deepEqual(saved.config.rules, latest.rules);
  const invalid = await routes.get('POST /api/' + path)({}, { body: { auto_substitute: 'true' } });
  assert.equal(invalid.status, 400);
  assert.deepEqual((await get('responsibilities')).config, saved.config);
});

test('responsibility API exposes preset rules and saves templates independently of global routing', async t => {
  const { dir, get, post, routes } = await scopeSidecar(t);
  const initial = await get('responsibilities');
  assert.deepEqual(Object.keys(initial.builtin_presets), ['flagship', 'balanced', 'budget']);
  const applied = await post('responsibilities/preset', { preset: 'balanced' });
  assert.deepEqual(applied.builtin_presets.balanced, applied.config.rules);
  const saved = await post('responsibilities/save', { config: { ...applied.config, usage_priority: 'dsh' } });
  assert.deepEqual(saved.builtin_presets, applied.builtin_presets);
  const agents = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(dirname(agents), { recursive: true });
  const policy = '<!-- agy-hub:responsibilities:start -->\nretain routing policy\n<!-- agy-hub:responsibilities:end -->';
  writeFileSync(agents, policy);
  const rules = initial.builtin_presets.flagship.map(r => ({ ...r, enabled: r.owner === 'host' }));
  const template = { id: 'team', name: 'Team', rules };
  for (const body of [{ custom_templates: [template] }, [{ ...template, name: 'Renamed' }]]) {
    const result = await post('responsibilities/templates/save', body);
    assert.deepEqual(result.config.custom_templates[0].rules, rules);
    assert.equal(result.config.custom_templates[0].name, (body.custom_templates ?? body)[0].name);
    assert.deepEqual(result.config, { ...saved.config, custom_templates: result.config.custom_templates, updated_at: result.config.updated_at });
    assert.deepEqual(result.builtin_presets, saved.builtin_presets);
    assert.equal(result.compiled_preview, saved.compiled_preview);
    assert.deepEqual((await get('responsibilities')).config, result.config);
    assert.equal(readFileSync(agents, 'utf8'), policy);
  }
  const { templates } = await get('scopes');
  assert.deepEqual(templates.find(t => t.id === 'flagship').supported_priorities, ['matrix', 'host', 'codex', 'dsh']);
  assert.deepEqual(templates.find(t => t.id === 'team').supported_priorities, ['matrix', 'host', 'codex', 'dsh']);
  const workspace = { scope_type: 'workspace', key: '/project', template_id: 'team' };
  const bound = await post('scopes/bind', { ...workspace, usage_priority: 'host' });
  assert.deepEqual(bound.templates, templates);
  assert.equal(bound.scopes.workspaces['/project'].usage_priority, 'host');
  const bind = routes.get('POST /api/scopes/bind');
  const scoped = await bind({ scope_type: 'session', key: 'chat', usage_priority: 'codex', workspace_key: '/project/src' });
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.scopes.sessions.chat.usage_priority, 'codex');
  for (const fields of [{ usage_priority: 0 }, { workspace_key: null }, { usage_priority: 'antigravity' }, { usage_priority: 'unknown' }]) {
    assert.equal((await bind({ scope_type: 'session', key: 'chat', ...fields })).status, 400);
  }
  await post('config', { engine_enabled: { codex: false } });
  const dshWhenCodexOff = readFileSync(agents, 'utf8');
  assert.match(dshWhenCodexOff, /\| `hard-fix-dsh` /);
  assert.doesNotMatch(dshWhenCodexOff, /\| `hard-fix-dsh` .* ↪ 替补 \|/);
  await post('config', { engine_enabled: { codex: true } });
  assert.ok(readFileSync(agents, 'utf8').includes(saved.compiled_preview));
  await post('responsibilities/save', { config: { ...saved.config, usage_priority: 'matrix' } });
  const agyPreview = await post('responsibilities/preview', { usage_priority: 'host' });
  assert.equal(agyPreview.ok, true);
  assert.doesNotMatch(agyPreview.compiled_preview, /\| ID \|/);
  assert.equal((await get('responsibilities')).config.usage_priority, 'matrix');
  await post('config', { engine_enabled: { codex: false } });
  assert.match(readFileSync(agents, 'utf8'), /\| `hard-fix-dsh` .* ↪ 替补 \|/);
});

test('both login routes isolate staging homes and clean up on success, error and cancellation', async t => {
  const { dir, get, post } = await scopeSidecar(t);
  const pkg = join(dir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: 'login.cjs' }));
  writeFileSync(join(pkg, 'login.cjs'), [
    "const fs = require('node:fs'), path = require('node:path');",
    "const home = process.env.CODEX_HOME;",
    "fs.writeFileSync(path.join(process.env.AGY_HUB_DATA_DIR, 'staging'), home);",
    "if (process.argv.includes('--device-auth')) setInterval(() => {}, 1000);",
    "else if (process.argv.includes('--with-api-key')) process.exitCode = 1;",
    "else fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { account_id: 'cli', access_token: 'fixture-token' } }));",
  ].join('\n'));
  async function waitFor(check) {
    const deadline = Date.now() + 5000;
    while (!(await check())) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the login fixture');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const status = async () => (await get('engines/codex/login/status')).login.status;
  const marker = join(dir, 'staging');
  for (const [path, payload, outcome] of [
    ['engines/codex/login', { label: 'legacy login' }, 'done'],
    ['codex/accounts/login', { label: 'pool login' }, 'done'],
    ['codex/accounts/login', { mode: 'api_key', api_key: 'fixture' }, 'error'],
    ['engines/codex/login', { mode: 'device' }, 'idle'],
  ]) {
    assert.equal((await post(path, payload)).login.status, 'pending');
    await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8'));
    const home = readFileSync(marker, 'utf8');
    assert.ok(home.startsWith(join(tmpdir(), 'agy-codex-login-')));
    if (outcome === 'idle') await post('engines/codex/login/cancel', {});
    await waitFor(async () => (await status()) === outcome);
    assert.equal(existsSync(home), false);
    if (outcome === 'done') assert.equal((await get('codex/accounts')).accounts[0].label, payload.label);
    rmSync(marker);
  }
  assert.equal((await get('codex/accounts')).accounts.length, 1);
});

test('login staging cleanup retries a locked directory after an asynchronous login error', async t => {
  const fs = require('node:fs');
  const { dir, get, post } = await scopeSidecar(t);
  const log = t.mock.method(console, 'error', () => {});
  const pkg = join(dir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: 'login.cjs' }));
  writeFileSync(join(pkg, 'login.cjs'), 'process.exitCode = 1;');
  let staging;
  let attempts = 0;
  replaceBuiltin(t, fs, 'rmSync', (path, options) => {
    if (String(path).startsWith(join(tmpdir(), 'agy-codex-login-'))) {
      staging = path;
      if (++attempts <= 3) throw Object.assign(new Error('staging directory busy'), { code: 'EPERM' });
    }
    return rmSync(path, options);
  });
  t.after(() => { if (staging) rmSync(staging, { recursive: true, force: true }); });
  await post('codex/accounts/login', {});
  const deadline = Date.now() + 5000;
  while ((!staging || existsSync(staging)) && Date.now() < deadline) await delay(20);
  assert.equal((await get('engines/codex/login/status')).login.status, 'error');
  assert.equal(attempts, 4);
  assert.equal(existsSync(staging), false);
  assert.equal(log.mock.calls.filter(call => call.arguments[1]?.code === 'EPERM').length, 3);
});

test('explicit CODEX_HOME owns sidecar login and quota with a configured pool', async t => {
  const { dir, get, post } = await scopeSidecar(t, true);
  const { importCodexAuthJson, loadCodexAccountsStore } = await import('../dist/core/codex-accounts.js');
  importCodexAuthJson(dir, JSON.stringify({ tokens: { account_id: 'pool', access_token: 'fixture-pool' } }));
  const pkg = join(dir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: 'login.cjs' }));
  writeFileSync(join(pkg, 'login.cjs'),
    "require('node:fs').writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-external' }));");
  await post('engines/codex/login', {});
  const deadline = Date.now() + 5000;
  while ((await get('engines/codex/login/status')).login.active) {
    assert.ok(Date.now() < deadline, 'login timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(existsSync(join(dir, 'external', 'auth.json')));
  assert.deepEqual(loadCodexAccountsStore(dir).accounts.map(a => a.id), ['pool']);
  const quota = await get('quota', { accountId: 'pool', refresh: '1' });
  assert.equal(quota.account_id, '');
  assert.equal(quota.logged_in, true);
  assert.equal(loadCodexAccountsStore(dir).accounts[0].last_quota, null);
});

function installedFixture(dir) {
  const rootDir = join(dir, 'plugin');
  mkdirSync(join(rootDir, 'sidecars', 'agy-hub', 'dist'), { recursive: true });
  writeFileSync(join(rootDir, 'plugin.json'), JSON.stringify({ name: 'agy-hub', version: '1.0.0' }));
  writeFileSync(join(rootDir, 'sidecars', 'agy-hub', 'dist', 'main.mjs'), '');
  return rootDir;
}

async function releaseFixture(targetVersion, extraFiles = []) {
  const { buildZipBuffer, RUNTIME_FILES } = await import('../scripts/dist/build-release.mjs');
  const archive = buildZipBuffer([
    ...RUNTIME_FILES, 'dist/mcp/server.mjs', 'dist/mcp/worker.mjs', 'dist/cli.mjs', 'dist/hooks/guard-paths.mjs',
    'sidecars/agy-hub/dist/main.mjs', 'sidecars/agy-hub/dist/web/app.js', ...extraFiles,
  ].map(rel => ({
    name: 'agy-hub/' + rel,
    data: rel === 'plugin.json' ? JSON.stringify({ name: 'agy-hub', version: targetVersion }) : '{}',
  })));
  const sums = Buffer.from(createHash('sha256').update(archive).digest('hex') + '  agy-hub-v' + targetVersion + '.zip');
  return { targetVersion, fetchBuffer: async url => url.endsWith('.zip') ? archive : sums };
}

// Interrupt the normal atomic writer, or hold an async writer to exercise lock contention.
async function startManifestFixture(t, rootDir, dataDir, release, interruptAt) {
  const { spawn } = require('node:child_process');
  const { pathToFileURL } = require('node:url');
  const updaterUrl = pathToFileURL(require.resolve('../sidecars/agy-hub/dist/updater.js')).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { installReleaseUpdate } from ${JSON.stringify(updaterUrl)};
    import fs, { mkdirSync, writeFileSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    import { once } from 'node:events';
    const [rootDir, dataDir, targetVersion, zip, sums, interruptAt] = process.argv.slice(1);
    if (interruptAt) {
      const manifest = join(fs.realpathSync(rootDir), 'plugin.json');
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === manifest && interruptAt === 'before') process.exit(75);
        rename(from, to);
        if (to === manifest && interruptAt === 'after') process.exit(75);
      };
      syncBuiltinESMExports();
    }
    await installReleaseUpdate({ rootDir, dataDir, targetVersion,
      fetchBuffer: async url => url.endsWith('.zip') ? Buffer.from(zip, 'base64') : Buffer.from(sums),
      writeFile: interruptAt ? undefined : async (dest, bytes, seq, rel) => {
        if (rel === 'plugin.json') {
          const resume = once(process, 'message');
          process.send('before manifest');
          await resume;
        }
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes);
      },
    });
    process.disconnect();
  `, rootDir, dataDir, release.targetVersion, (await release.fetchBuffer('.zip')).toString('base64'),
  (await release.fetchBuffer('sums')).toString(), interruptAt ?? ''], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exited = once(child, 'exit');
  if (interruptAt) {
    assert.equal((await exited)[0], 75);
    return;
  }
  await Promise.race([once(child, 'message'), exited.then(([code]) => { throw new Error('installer exited early: ' + code); })]);
  return { child, exited };
}

test('self-update rejects an escaping junction before any plugin write or obsolete deletion', async t => {
  const { installReleaseUpdate } = await import('../sidecars/agy-hub/dist/updater.js');
  const dir = tempDir(t);
  setEnv(t, { AGY_HUB_NO_SELF_UPDATE: '0' });
  const rootDir = installedFixture(dir);
  const outside = join(dir, 'outside');
  const dataDir = join(dir, 'data');
  mkdirSync(outside);
  mkdirSync(join(rootDir, 'dist'));
  writeFileSync(join(rootDir, 'dist', 'obsolete'), 'old');
  writeFileSync(join(outside, 'keep'), 'untouched');
  const fs = require('node:fs');
  const links = ['dist/link', 'skills'].map(rel => join(rootDir, rel));
  try {
    for (const path of links) fs.symlinkSync(outside, path, 'junction');
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    t.diagnostic('Junction creation denied. Simulating lstat and realpath for the two directory entries.');
    for (const path of links) {
      if (!existsSync(path)) mkdirSync(path);
      writeFileSync(join(path, 'keep'), 'untouched');
    }
    const lstat = fs.lstatSync;
    replaceBuiltin(t, fs, 'lstatSync', (path, ...args) => {
      const stat = lstat(path, ...args);
      if (links.includes(path)) stat.isSymbolicLink = () => true;
      return stat;
    });
    replaceBuiltin(t, fs, 'realpathSync', (path, ...args) => realpathSync(links.includes(path) ? outside : path, ...args));
  }
  const writeFile = t.mock.fn(() => { throw new Error('unexpected write'); });
  await assert.rejects(installReleaseUpdate({ rootDir, dataDir, writeFile,
    ...await releaseFixture('1.1.0', ['dist/link/missing/file']),
  }), /outside|escapes|unsafe/i);
  assert.equal(writeFile.mock.callCount(), 0);
  assert.equal(readFileSync(join(rootDir, 'dist', 'obsolete'), 'utf8'), 'old');
  await installReleaseUpdate({ rootDir, dataDir, ...await releaseFixture('1.1.0') });
  assert.equal(readFileSync(join(outside, 'keep'), 'utf8'), 'untouched');
  for (const path of links) assert.equal(readFileSync(join(path, 'keep'), 'utf8'), 'untouched');
});

test('self-update recovers an interrupted install and retries transient rollback locks', async t => {
  const fs = require('node:fs');
  const { installReleaseUpdate, recoverPendingUpdate, readCurrentVersion } = await import('../sidecars/agy-hub/dist/updater.js');
  const dir = tempDir(t);
  setEnv(t, { AGY_HUB_NO_SELF_UPDATE: '0' });
  const rootDir = installedFixture(dir);
  const dataDir = join(dir, 'data');
  const previous = join(rootDir, 'mcp_config.json');
  const added = join(rootDir, 'hooks.json');
  const obsolete = join(rootDir, 'dist', 'old.js');
  mkdirSync(dirname(obsolete));
  writeFileSync(previous, 'previous settings');
  writeFileSync(obsolete, 'obsolete before update');
  const release = await releaseFixture('1.1.0');
  await startManifestFixture(t, rootDir, dataDir, release, 'before');
  const staging = readdirSync(rootDir).find(name => name.endsWith('.tmp'));
  assert.ok(staging);
  assert.equal(readCurrentVersion(rootDir), '1.0.0');
  assert.equal(readFileSync(previous, 'utf8'), '{}');
  assert.ok(existsSync(added));
  assert.equal(existsSync(obsolete), false);
  const realRoot = realpathSync(rootDir);
  const previousReal = join(realRoot, 'mcp_config.json');
  const addedReal = join(realRoot, 'hooks.json');
  let copies = 0, unlinks = 0;
  const copy = fs.copyFileSync, unlink = fs.unlinkSync;
  replaceBuiltin(t, fs, 'copyFileSync', (src, dest, ...rest) => {
    if ((dest === previous || dest === previousReal) && ++copies === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return copy(src, dest, ...rest);
  });
  replaceBuiltin(t, fs, 'unlinkSync', path => {
    if ((path === added || path === addedReal) && ++unlinks === 1) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return unlink(path);
  });
  await scopeSidecar(t, false, undefined, { rootDir, dataDir: join(dir, 'other-data') });
  assert.equal(readFileSync(previous, 'utf8'), 'previous settings');
  await recoverPendingUpdate(rootDir, dataDir);
  assert.deepEqual([copies, unlinks], [2, 2]);
  assert.equal(readCurrentVersion(rootDir), '1.0.0');
  assert.equal(readFileSync(previous, 'utf8'), 'previous settings');
  assert.equal(readFileSync(obsolete, 'utf8'), 'obsolete before update');
  assert.equal(existsSync(added), false);
  assert.equal(existsSync(join(rootDir, staging)), false);
  assert.equal(existsSync(join(rootDir, '.agy-hub-pending-update.json')), false);
  assert.equal(readdirSync(rootDir).some(name => name.startsWith('.update-backup-')), false);

  await startManifestFixture(t, rootDir, dataDir, release, 'after');
  const committed = await installReleaseUpdate({ rootDir, dataDir, targetVersion: '1.0.0' });
  assert.equal(committed.updated, false);
  assert.equal(committed.version, '1.1.0');
  assert.ok(existsSync(added));
  assert.equal(existsSync(obsolete), false);
  assert.equal(existsSync(join(rootDir, '.agy-hub-pending-update.json')), false);
  assert.equal(readdirSync(rootDir).some(name => name.startsWith('.update-backup-')), false);
});

test('sidecar bootstrap restores main.js before linking its broken static import', t => {
  const { spawnSync } = require('node:child_process');
  const rootDir = realpathSync(installedFixture(tempDir(t)));
  const main = 'sidecars/agy-hub/dist/main.js';
  const entry = join(rootDir, 'sidecars', 'agy-hub', 'dist', 'main.mjs');
  copyFileSync(require.resolve('../sidecars/agy-hub/dist/main.mjs'), entry);
  writeFileSync(join(rootDir, 'package.json'), JSON.stringify({ type: 'module', version: '1.1.0' }));
  writeFileSync(join(rootDir, main), "import './missing-during-update.js';\n");

  const previous = "export const startSidecarApp = () => 'restored';\nconsole.log(startSidecarApp());\n";
  const backupName = '.update-backup-bootstrap';
  const backupDir = join(rootDir, backupName);
  const savedMain = join(backupDir, 'files', main);
  mkdirSync(dirname(savedMain), { recursive: true });
  writeFileSync(savedMain, previous);
  writeFileSync(join(backupDir, 'pending-rollback.json'), JSON.stringify({
    realRoot: rootDir, targetVersion: '1.1.0', files: [{ rel: main, existed: true }],
  }));
  const pointer = join(rootDir, '.agy-hub-pending-update.json');
  writeFileSync(pointer, JSON.stringify(backupName));

  const child = spawnSync(process.execPath, [entry], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'restored');
  assert.equal(readFileSync(join(rootDir, main), 'utf8'), previous);
  assert.equal(existsSync(pointer), false);
  assert.equal(existsSync(backupDir), false);
});

test('concurrent self-updates with different data directories cannot downgrade at manifest commit', async t => {
  const { EventEmitter } = require('node:events');
  const { installReleaseUpdate, readCurrentVersion } = await import('../sidecars/agy-hub/dist/updater.js');
  const dir = tempDir(t);
  setEnv(t, { AGY_HUB_NO_SELF_UPDATE: '0' });
  const rootDir = installedFixture(dir);
  const release = await releaseFixture('1.1.0');
  const download = new EventEmitter();
  const started = once(download, 'started');
  const extracting = once(download, 'extracting');
  const older = installReleaseUpdate({
    rootDir, dataDir: join(dir, 'older-data'), ...release,
    onProgress({ stage }) { if (stage === 'extracting') download.emit('extracting'); },
    async fetchBuffer(url) {
      if (url.endsWith('.zip')) {
        const resume = once(download, 'resume');
        download.emit('started');
        await resume;
      }
      return release.fetchBuffer(url);
    },
  });
  await started;
  const { child, exited } = await startManifestFixture(t, rootDir, join(dir, 'newer-data'), await releaseFixture('1.2.0'))
    .finally(() => download.emit('resume'));
  await extracting;
  child.send('commit');
  const [result, [code]] = await Promise.all([older, exited]);
  assert.equal(code, 0);
  assert.equal(result.updated, false);
  assert.equal(result.version, '1.2.0');
  assert.equal(readCurrentVersion(rootDir), '1.2.0');
});

test('self-update checks write the cache to the requested data directory', async (t) => {
  const { installReleaseUpdate } = await import('../sidecars/agy-hub/dist/updater.js');
  const dir = tempDir(t);
  const dataDir = join(dir, 'selected');
  setEnv(t, { AGY_HUB_DATA_DIR: join(dir, 'default'), AGY_HUB_NO_UPDATE_CHECK: '0', AGY_HUB_NO_SELF_UPDATE: '0' });
  const result = await installReleaseUpdate({
    rootDir: installedFixture(dir), dataDir, fetchJson: async () => ({ tag_name: 'v1.0.0' }),
  });
  assert.equal(result.updated, false);
  assert.equal(existsSync(join(dataDir, 'update-cache.json')), true);
  assert.equal(existsSync(join(dir, 'default', 'update-cache.json')), false);
});

test('checkForUpdate force bypasses fresh 1h cache with no-cache headers and expires at UPDATE_TTL_MS', async (t) => {
  const { checkForUpdate, readUpdateMeta, UPDATE_TTL_MS } = await import('../sidecars/agy-hub/dist/updater.js');
  assert.equal(UPDATE_TTL_MS, 60 * 60 * 1000);
  const dir = tempDir(t);
  const updateCachePath = join(dir, 'update-cache.json');
  setEnv(t, { AGY_HUB_NO_UPDATE_CHECK: '0' });

  const t0 = Date.parse('2026-12-06T12:00:00Z');
  writeFileSync(updateCachePath, JSON.stringify({
    latest_version: '1.8.2',
    release_url: 'https://github.com/Aoike123/agy-hub/releases/tag/v1.8.2',
    checked_at: new Date(t0).toISOString(),
    source: 'github_release',
  }));

  const freshMeta = readUpdateMeta(updateCachePath, '1.8.2', t0 + 30 * 60 * 1000);
  assert.equal(freshMeta.stale, false);
  assert.equal(freshMeta.update_available, false);

  const expiredMeta = readUpdateMeta(updateCachePath, '1.8.2', t0 + UPDATE_TTL_MS + 1000);
  assert.equal(expiredMeta.stale, true);

  const seenHeaders = [];
  const forced = await checkForUpdate({
    updateCachePath,
    currentVersion: '1.8.2',
    force: true,
    now: t0 + 5000,
    fetchJson: async (_url, opts) => {
      seenHeaders.push(opts?.headers || {});
      return { tag_name: 'v1.8.3', html_url: 'https://github.com/Aoike123/agy-hub/releases/tag/v1.8.3' };
    },
  });
  assert.equal(forced.latest_version, '1.8.3');
  assert.equal(forced.update_available, true);
  assert.equal(forced.stale, false);
  assert.equal(seenHeaders[0]['Cache-Control'], 'no-cache');
  const persisted = JSON.parse(readFileSync(updateCachePath, 'utf8'));
  assert.equal(persisted.latest_version, '1.8.3');
});

test('self-update retains the backup when restoring a previous file fails', async (t) => {
  const { installReleaseUpdate } = await import('../sidecars/agy-hub/dist/updater.js');
  const dir = tempDir(t);
  setEnv(t, { AGY_HUB_NO_SELF_UPDATE: '0' });
  const rootDir = installedFixture(dir);
  const dataDir = join(dir, 'data');
  writeFileSync(join(rootDir, 'mcp_config.json'), 'original settings');
  await assert.rejects(installReleaseUpdate({
    rootDir, dataDir, ...await releaseFixture('1.1.0'),
    writeFile: (dest, data, seq, rel) => {
      if (rel === 'mcp_config.json') {
        rmSync(dest);
        mkdirSync(dest);
        throw new Error('install interrupted');
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    },
  }), /Backups retained/);
  const backup = JSON.parse(readFileSync(join(rootDir, '.agy-hub-pending-update.json'), 'utf8'));
  assert.equal(readFileSync(join(rootDir, backup, 'files', 'mcp_config.json'), 'utf8'), 'original settings');
});

test('sidecar API and Engines pane manage and render dsh_session_mode', async (t) => {
  const dir = tempDir(t);
  setEnv(t, {
    AGY_HUB_NO_SERVER: '1', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
    AGY_HUB_PLUGIN_ROOT: dir, AGY_HUB_DATA_DIR: dir, DSH_HOME: join(dir, 'dsh'),
  });
  const { startSidecarApp } = await import('../sidecars/agy-hub/dist/main.js');
  const { followup } = await import('../sidecars/agy-hub/dist/actions.js');
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const routes = new Map();
  let app;
  class SidecarApp {
    constructor() { app = this; }
    api(path, handler) { routes.set(path, handler); }
    page() {}
    async run() {}
    async close() {}
  }
  class Response {
    constructor(body, { status = 200 } = {}) { this.body = JSON.parse(body); this.status = status; }
  }
  await startSidecarApp(undefined, { SidecarApp, Response });
  t.after(() => app.close());

  const badResp = await routes.get('/api/engines/model-params')({}, { body: { dsh_session_mode: 'bogus' } });
  assert.equal(badResp.status, 400);

  const okResp = await routes.get('/api/engines/model-params')({}, { body: { dsh_session_mode: 'ptc' } });
  assert.equal(okResp.status, 200);
  assert.equal(okResp.body.config.dsh_session_mode, 'ptc');

  const cfgResp = await routes.get('/api/config')({}, { body: { dsh_session_mode: 'standard' } });
  assert.equal(cfgResp.status, 200);
  assert.equal(cfgResp.body.config.dsh_session_mode, 'standard');

  const okRespBack = await routes.get('/api/engines/model-params')({}, { body: { dsh_session_mode: 'ptc' } });
  assert.equal(okRespBack.status, 200);

  const overviewResp = await routes.get('/api/engines/overview')({}, {});
  assert.equal(overviewResp.status, 200);
  assert.equal(overviewResp.body.dsh_session_mode, 'ptc');

  // Verify concurrent runDoctor does not backfill stale dsh_session_mode into cache
  const { runDoctor, invalidateDoctorCache } = await import('../dist/core/doctor.js');
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  invalidateDoctorCache();
  updateRuntimeConfig({ dsh_session_mode: 'compact' }, { dataDir: dir, pluginRoot: dir });
  const inFlight = runDoctor({ dataDir: dir, pluginRoot: dir, skipAuthProbe: true });
  await routes.get('/api/config')({}, { body: { dsh_session_mode: 'ptc' } });
  const inFlightRes = await inFlight;
  assert.equal(inFlightRes.defaults.dsh_session_mode, 'ptc');
  const cachedRes = await runDoctor({ dataDir: dir, pluginRoot: dir, skipAuthProbe: true });
  assert.equal(cachedRes.defaults.dsh_session_mode, 'ptc');

  const html = renderEnginesPane({
    gateways: [],
    enginesOverview: {
      ok: true,
      checked_at: '',
      registry: '',
      backends: { codex: { id: 'codex', found: true, installed_version: '1.0.0' }, dsh: { id: 'dsh', found: true, installed_version: '0.2.2' } },
      gateways: [],
      engine_models: [],
      running_counts: { total: 0, by_engine: { codex: 0, dsh: 0 }, by_gateway: {}, by_model: {} },
      host_codex_login_available: false,
      auto_update_engines: true,
      engine_enabled: { codex: true, dsh: true },
      dsh_session_mode: 'ptc',
    },
  }, createTranslator('zh'));
  assert.match(html, /data-testid="dsh-mode-compact"[^>]*aria-selected="false"/);
  assert.match(html, /data-testid="dsh-mode-standard"[^>]*aria-selected="false"/);
  assert.match(html, /data-testid="dsh-mode-ptc"[^>]*aria-selected="true"/);

  const captured = [];
  const run = {
    run_id: 'r1', cd: dir, backend: 'dsh', gateway_id: 'ds', session_id: 'sess-1',
    dsh_session_mode: 'standard', model: 'deepseek-chat', reasoning_effort: '', sandbox: 'workspace-write',
  };
  await followup(dir, dir, run, { action: 'resume', note: 'next' }, async (req) => { captured.push(req); });
  await followup(dir, dir, run, { action: 'retry' }, async (req) => { captured.push(req); });
  assert.equal(captured[0].dsh_session_mode, 'standard');
  assert.equal(captured[1].dsh_session_mode, undefined);
});

test('sidecar /api/gateways/probe migrates legacy secret_ref and edit-save without api_key retains gw:id secret', async (t) => {
  const http = require('node:http');
  const dir = tempDir(t);
  setEnv(t, {
    AGY_HUB_NO_SERVER: '1', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1', AGY_HUB_NO_LIVE_QUOTA: '1',
    AGY_HUB_PLUGIN_ROOT: dir, AGY_HUB_DATA_DIR: dir, DSH_HOME: join(dir, 'dsh'),
  });
  let receivedAuth = '';
  const server = http.createServer((req, res) => {
    receivedAuth = String(req.headers.authorization || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await connectLoopbackFixture(t, server);
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  // Seed legacy unmigrated store (secret_ref === id) directly on disk
  writeFileSync(join(dir, 'gateways.json'), JSON.stringify({
    schema_version: 1,
    default_gateway_id: 'workbuddy-abcd',
    gateways: [
      {
        id: 'workbuddy-abcd',
        name: 'Workbuddy',
        protocol: 'openai-completions',
        base_url: baseUrl,
        auth_type: 'secret',
        secret_ref: 'workbuddy-abcd',
        default_model: 'deepseek-v4.1-flash',
        models: ['deepseek-v4.1-flash'],
        preferred_backend: 'dsh',
        enabled: true,
      },
    ],
  }, null, 2));
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({
    'workbuddy-abcd': 'wbk_testSecretPgxg',
  }, null, 2));

  const { startSidecarApp } = await import('../sidecars/agy-hub/dist/main.js');
  const routes = new Map();
  let app;
  class SidecarApp {
    constructor() { app = this; }
    api(path, handler) { routes.set(path, handler); }
    page() {}
    async run() {}
    async close() {}
  }
  class Response {
    constructor(body, { status }) { this.body = JSON.parse(body); this.status = status; }
  }
  await startSidecarApp(undefined, { SidecarApp, Response });
  t.after(() => app.close());

  async function post(endpoint, body) {
    const response = await routes.get('/api/gateways/' + endpoint)({}, { body });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  }

  const probed = await post('probe', {
    id: 'workbuddy-abcd',
    protocol: 'openai-completions',
    base_url: baseUrl,
  });
  assert.equal(probed.ok, true, probed.error);
  assert.deepEqual(probed.models, ['deepseek-v4.1-flash']);
  assert.equal(receivedAuth, 'Bearer wbk_testSecretPgxg');

  const migratedSecrets = JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8'));
  assert.equal(migratedSecrets['gw:workbuddy-abcd'], 'wbk_testSecretPgxg');
  assert.equal(Object.hasOwn(migratedSecrets, 'workbuddy-abcd'), false);

  const edited = await post('save', {
    id: 'workbuddy-abcd',
    name: 'Workbuddy Updated',
    protocol: 'openai-completions',
    base_url: baseUrl,
    models: ['deepseek-v4.1-flash'],
  });
  assert.equal(edited.saved.has_secret, true);
  assert.equal(edited.saved.secret_masked, 'wbk_****Pgxg');
  assert.equal(edited.saved.secret_ref, 'gw:workbuddy-abcd');
});

test('verification_policy, user_guidelines and prompt_lang endpoints update AGENTS.md and previews dynamically', async t => {
  const { dir, get, post, routes } = await scopeSidecar(t);
  const agents = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(dirname(agents), { recursive: true });
  writeFileSync(agents, '# Agy Hub\n\n<!-- agy-hub:responsibilities:start -->\n\n<!-- agy-hub:responsibilities:end -->\n');

  const initial = await get('responsibilities');
  assert.equal(initial.prompt_lang, 'zh');
  assert.deepEqual(initial.config.user_guidelines, { enabled: false, text: '' });
  assert.match(initial.compiled_preview, /验证纪律/);

  await post('config', { verification_policy: 'risk_tested' });
  const riskResp = await get('responsibilities');
  assert.match(riskResp.compiled_preview, /补 1 条最小行为用例/);
  assert.ok(readFileSync(agents, 'utf8').includes(riskResp.compiled_preview));

  const customGuidelines = await post('responsibilities/guidelines', {
    enabled: true,
    text: 'Custom rule: keep changes small.',
  });
  assert.deepEqual(customGuidelines.config.user_guidelines, {
    enabled: true,
    text: 'Custom rule: keep changes small.',
  });
  assert.match(customGuidelines.compiled_preview, /附加研发规范[\s\S]*Custom rule: keep changes small\./);
  assert.ok(readFileSync(agents, 'utf8').includes('Custom rule: keep changes small.'));

  const markerGuidelines = await routes.get('POST /api/responsibilities/guidelines')(
    {}, { body: { enabled: true, text: 'x <!-- agy-hub:responsibilities:start -->' } },
  );
  assert.equal(markerGuidelines.status, 400);

  // Stale panel save with preserve_templates: true must not clobber newer on-disk user_guidelines.
  const staleSave = await post('responsibilities/save', {
    preserve_templates: true,
    config: { ...initial.config, user_guidelines: { enabled: false, text: '' } },
  });
  assert.deepEqual(staleSave.config.user_guidelines, {
    enabled: true,
    text: 'Custom rule: keep changes small.',
  });

  await post('config', { verification_policy: 'off' });
  const offVerifyResp = await get('responsibilities');
  assert.doesNotMatch(offVerifyResp.compiled_preview, /验证纪律/);
  assert.match(offVerifyResp.compiled_preview, /Custom rule: keep changes small\./);

  await post('config', { verification_policy: 'minimal', prompt_lang: 'en' });
  const enResp = await get('responsibilities');
  assert.equal(enResp.prompt_lang, 'en');
  assert.match(enResp.compiled_preview, /Active mode: \*\*By Responsibility Matrix\*\*/);
  assert.equal(enResp.builtin_presets.flagship[0].name, 'Full-stack daily lead & live check');
  assert.equal(enResp.config.rules[0].name, 'Full-stack daily lead & live check');
  assert.ok(readFileSync(agents, 'utf8').includes(enResp.compiled_preview));
});

async function startStreamServer(t) {
  const http = require('node:http');
  const dir = tempDir(t);
  const { RunStreamRecorder } = await import('../dist/core/history.js');
  const { handleRunStreamRoute } = await import('../sidecars/agy-hub/dist/run-stream-routes.js');
  const { handleBrowserRoute } = await import('../sidecars/agy-hub/dist/browser-routes.js');

  const runId = '20261208T000001Z-sse00001';
  const recorder = new RunStreamRecorder({ dataDir: dir, runId });
  recorder.start({
    responseMode: 'summary',
    prompt: 'Stream test',
    images: [],
    cd: dir,
    source: 'delegate',
    backend: 'dsh',
    gatewayId: 'gw',
    protocol: 'openai-completions',
    mode: 'windows',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
    sandbox: 'read-only',
    parentSessionId: '',
    isContinuation: false,
  });
  const shutdown = new AbortController();
  const session = { session_id: 'tab', run_id: runId };
  const browserEvents = new EventEmitter();
  const controller = {
    getSession: id => id === session.session_id ? session : undefined,
    listSessions: () => [session],
    subscribe: (id, listener) => {
      browserEvents.on(id, listener);
      return () => browserEvents.off(id, listener);
    },
  };
  let latestStream;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const stop = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, stop.signal]);
    latestStream = { res, socket: req.socket, stop };
    if (url.pathname.startsWith('/api/browser/')) {
      void handleBrowserRoute(req, res, url, { controller, shutdown: signal });
    } else {
      void handleRunStreamRoute(req, res, url, { dataDir: dir, shutdown: signal });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  t.after(() => {
    shutdown.abort();
    agent.destroy();
    recorder.close();
    return new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const request = (path, signal) => new Promise((resolve, reject) => {
    http.get(baseUrl + path, { agent, signal }, resolve).on('error', reject);
  });
  const openStream = async (path, client) => {
    const response = await request(`${path}&client=${encodeURIComponent(client)}`);
    assert.equal(response.statusCode, 200);
    response.resume();
    assert.equal(latestStream.res.writableEnded, false);
    return { ...latestStream, response };
  };
  const open = client => openStream(`/api/runs/stream?id=${runId}`, client);
  const openBrowser = client => openStream('/api/browser/stream?session_id=tab', client);
  return { baseUrl, runId, recorder, open, openBrowser, request, agent, browserEvents };
}

test('replacing a live event log resets SSE and HTTP detail cursors on revision or sequence regression', async t => {
  const { appendFileSync, renameSync } = require('node:fs');
  const { createInterface } = require('node:readline');
  const { runId, recorder, request } = await startStreamServer(t);
  const { get } = await scopeSidecar(t, false, undefined, { dataDir: recorder.dataDir });
  recorder.close();
  const step = (seq, text, raw_type = 'item.updated') => ({ seq, kind: 'step', title: 'Reasoning', raw_type, text });
  function replaceLog(events) {
    const path = recorder.eventsPath + '.new';
    writeFileSync(path, events.map(event => JSON.stringify(event)).join('\n') + '\n');
    renameSync(path, recorder.eventsPath);
  }
  // Two out-of-order records give the old log revision 2 and a high-water sequence of 8.
  replaceLog([step(8, 'OLD BASE'), { seq: 2, kind: 'warning' }, { seq: 3, kind: 'warning' }]);
  const response = await request(`/api/runs/stream?id=${runId}`, AbortSignal.timeout(5000));
  const lines = createInterface({ input: response, crlfDelay: Infinity })[Symbol.asyncIterator]();
  async function nextDelta() {
    assert.equal((await lines.next()).value, 'event: delta');
    const { value } = await lines.next();
    assert.match(value, /^data: /);
    assert.equal((await lines.next()).value, '');
    return JSON.parse(value.slice(6));
  }
  const initial = await nextDelta();
  assert.equal(initial.events_rev, 2);
  assert.equal(initial.next_seq, 8);
  assert.equal(initial.events.at(-1).text, 'OLD BASE');

  async function checkReset(previous, expectedSeq, expectedText) {
    const streamed = await nextDelta();
    const polled = await get('runs/detail', { id: runId, after: String(previous.next_seq), rev: String(previous.events_rev), lite: 1 });
    for (const detail of [streamed, polled]) {
      assert.equal(detail.reset, true);
      assert.equal(detail.events_rev, 0);
      assert.equal(detail.next_seq, expectedSeq);
      assert.deepEqual(detail.events.map(event => [event.seq, event.text]), [[expectedSeq, expectedText]]);
    }
    return streamed;
  }
  // Only the revision regresses. Reading after 8 from the replacement would yield just TAIL.
  replaceLog([step(8, 'NEW'), step(9, ' TAIL', 'item.delta')]);
  const replay = await checkReset(initial, 9, 'NEW TAIL');
  // Only the sequence regresses. Reading after 9 would miss the first event entirely.
  replaceLog([step(1, 'NEW BASE')]);
  await checkReset(replay, 1, 'NEW BASE');
  appendFileSync(recorder.eventsPath, JSON.stringify(step(2, ' NEXT', 'item.delta')) + '\n');
  const resumed = await nextDelta();
  assert.ok(!resumed.reset);
  assert.equal(resumed.next_seq, 2);
  assert.deepEqual(resumed.events.map(event => [event.raw_type, event.text]), [['item.delta', ' NEXT']]);
});

test('reconnecting a run stream immediately releases the previous socket for the same client', async (t) => {
  const { open } = await startStreamServer(t);
  const other = await open('other');
  const first = await open('panel');
  const replacement = await open('panel');
  assert.equal(first.res.writableEnded, true);
  assert.equal(first.socket.destroyed, true);
  assert.equal(other.socket.destroyed, false);
  assert.equal(replacement.socket.destroyed, false);
});

test('exceeding the run stream limit immediately releases only the oldest socket', async (t) => {
  const { MAX_ACTIVE_RUN_STREAMS } = await import('../sidecars/agy-hub/dist/run-stream-routes.js');
  assert.equal(MAX_ACTIVE_RUN_STREAMS, 2);
  const { open } = await startStreamServer(t);
  const streams = [];
  for (let i = 0; i < MAX_ACTIVE_RUN_STREAMS; i++) streams.push(await open(`panel-${i}`));
  assert.ok(streams.every(({ socket }) => !socket.destroyed));
  streams.push(await open('extra'));
  assert.equal(streams[0].res.writableEnded, true);
  assert.equal(streams[0].socket.destroyed, true);
  assert.ok(streams.slice(1).every(({ res, socket }) => !res.writableEnded && !socket.destroyed));
});

test('two run streams and two browser streams leave two HTTP/1.1 connections available', async t => {
  const { MAX_ACTIVE_RUN_STREAMS } = await import('../sidecars/agy-hub/dist/run-stream-routes.js');
  const { MAX_ACTIVE_BROWSER_STREAMS } = await import('../sidecars/agy-hub/dist/browser-routes.js');
  assert.deepEqual([MAX_ACTIVE_RUN_STREAMS, MAX_ACTIVE_BROWSER_STREAMS], [2, 2]);
  const { open, openBrowser, request, agent, runId } = await startStreamServer(t);
  const runs = [await open('one'), await open('two')];
  const oldest = await openBrowser('one');
  const previous = await openBrowser('two');
  const replacement = await openBrowser('two');
  assert.equal(previous.socket.destroyed, true);
  assert.equal(oldest.socket.destroyed, false);
  const newest = await openBrowser('three');
  assert.equal(oldest.socket.destroyed, true);
  const active = [...runs, replacement, newest];
  assert.ok(active.every(({ socket }) => !socket.destroyed));

  const requests = [1, 2].map(() => request('/api/browser/sessions', AbortSignal.timeout(3000)));
  assert.equal(Object.values(agent.requests).flat().length, 0);
  for (const response of await Promise.all(requests)) {
    let body = '';
    for await (const chunk of response) body += chunk;
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(body).sessions[0].run_id, runId);
  }
  assert.ok(active.every(({ socket }) => !socket.destroyed));
});

test('five-minute expiry destroys both idle and backpressured SSE sockets synchronously', async t => {
  const { MAX_STREAM_DURATION_MS } = await import('../sidecars/agy-hub/dist/run-stream-routes.js');
  const { MAX_BROWSER_STREAM_DURATION_MS } = await import('../sidecars/agy-hub/dist/browser-routes.js');
  assert.deepEqual([MAX_STREAM_DURATION_MS, MAX_BROWSER_STREAM_DURATION_MS], [300_000, 300_000]);
  const { open, openBrowser } = await startStreamServer(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = [await open('idle'), await openBrowser('idle')];
  const slow = [await open('slow'), await openBrowser('slow')];
  for (const { res, socket } of slow) {
    socket.cork();
    assert.equal(res.write(Buffer.alloc(socket.writableHighWaterMark)), false);
    assert.equal(res.writableNeedDrain, true);
  }
  t.mock.timers.tick(299_999);
  const streams = [...idle, ...slow];
  assert.ok(streams.every(({ socket }) => !socket.destroyed));
  t.mock.timers.tick(1);
  assert.ok(streams.every(({ res, socket }) => res.writableEnded && socket.destroyed));
});

// Keep even the chunked terminator buffered when ServerResponse.end() tries to uncork.
function holdSocketWrites(t, socket) {
  socket.cork();
  const uncork = t.mock.method(socket, 'uncork', () => {});
  return () => {
    uncork.mock.restore();
    while (socket.writableCorked) socket.uncork();
  };
}

test('chunked run and browser streams flush their final frame and HTTP terminator on normal completion', async t => {
  const { text } = require('node:stream/consumers');
  const { open, openBrowser, recorder, runId, browserEvents } = await startStreamServer(t);
  const streams = [await open('panel'), await openBrowser('panel')];
  for (const { socket, res, response } of streams) {
    assert.equal(response.headers['transfer-encoding'], 'chunked');
    const release = holdSocketWrites(t, socket);
    const end = res.end;
    t.mock.method(res, 'end', function (...args) {
      const result = end.apply(this, args);
      setImmediate(release);
      return result;
    });
  }
  const bodies = Promise.all(streams.map(({ response }) => text(response)));
  recorder.finish({ status: 'completed', sessionId: 's1', changedFiles: [], summary: 'Done' });
  browserEvents.emit('tab', { type: 'closed', data: { session_id: 'tab' } });
  const [runBody, browserBody] = await bodies;
  const done = runBody.match(/event: done\ndata: ([^\n]+)\n\n$/);
  assert.ok(done, 'complete final done frame');
  const payload = JSON.parse(done[1]);
  assert.equal(payload.run_id, runId);
  assert.equal(payload.status, 'completed');
  assert.match(browserBody, /event: closed\ndata: \{"session_id":"tab"\}\n\n$/);
  assert.ok(streams.every(({ response, socket }) => response.complete && !socket.destroyed));
});

test('stalled SSE endings occupy their slots until eviction or the flush grace deadline', async t => {
  const { open, openBrowser } = await startStreamServer(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldest = [await open('oldest'), await openBrowser('oldest')];
  const next = [await open('next'), await openBrowser('next')];
  for (const { socket, res, stop } of [...oldest, ...next]) {
    holdSocketWrites(t, socket);
    assert.equal(res.writableLength, 0);
    stop.abort();
    assert.equal(res.writableEnded, true);
    assert.ok(res.writableLength > 0, 'HTTP terminator is still buffered');
    assert.equal(socket.destroyed, false);
  }
  const replacements = [await open('new'), await openBrowser('new')];
  assert.ok(oldest.every(({ socket }) => socket.destroyed), 'ending streams still count toward each cap');
  t.mock.timers.tick(499);
  assert.ok(next.every(({ socket }) => !socket.destroyed));
  t.mock.timers.tick(1);
  assert.ok(next.every(({ socket }) => socket.destroyed));
  assert.ok(replacements.every(({ socket }) => !socket.destroyed));
});

test('sidecar /api/config and /api/doctor roundtrip mcp_auto_approve and /api/runs/stream streams SSE deltas until done', async (t) => {
  const { get, post } = await scopeSidecar(t);

  const initialDoc = await get('doctor');
  assert.equal(initialDoc.defaults.mcp_auto_approve, 'safe');

  const updated = await post('config', { mcp_auto_approve: 'readonly' });
  assert.equal(updated.config.mcp_auto_approve, 'readonly');
  assert.equal((await get('doctor')).defaults.mcp_auto_approve, 'readonly');

  const { baseUrl, recorder, runId } = await startStreamServer(t);
  recorder.emitEvent({ kind: 'step', title: 'Reasoning', text: 'First', raw_type: 'item.updated' });

  const badRes = await fetch(`${baseUrl}/api/runs/stream?id=..%2Fbad`);
  assert.equal(badRes.status, 400);

  const sseRes = await fetch(`${baseUrl}/api/runs/stream?id=${encodeURIComponent(runId)}&after=0`);
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const frames = [];
  async function readUntil(predicate) {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE frame; got ${JSON.stringify(frames)}`);
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const lines = raw.split(/\r?\n/);
        const evLine = lines.find((l) => l.startsWith('event: '));
        const dataLine = lines.find((l) => l.startsWith('data: '));
        if (evLine && dataLine) {
          frames.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
        }
      }
    }
  }

  await readUntil(() => frames.length >= 1);
  assert.equal(frames[0].event, 'delta');
  assert.ok(frames[0].data.events.some((e) => e.text === 'First'));

  recorder.emitEvent({ kind: 'step', title: 'Reasoning', text: ' chunk', raw_type: 'item.delta' });
  await readUntil(() => frames.some((f, i) => i > 0 && f.event === 'delta' && f.data.events?.some((e) => e.text === ' chunk')));

  recorder.finish({ status: 'completed', sessionId: 's1', changedFiles: [], summary: 'Done' });
  recorder.close();
  await readUntil(() => frames.some((f) => f.event === 'done'));
  const doneFrame = frames.find((f) => f.event === 'done');
  assert.equal(doneFrame.data.status, 'completed');
});

// --- Track B UI/UX fixes (engines / responsibilities / stats) ---

const TRACK_B_GATEWAYS = [
  {
    id: 'gw-go', name: 'OpenCode Go', protocol: 'openai-completions', base_url: 'https://go.example/v1',
    auth_type: 'bearer', secret_ref: '', default_model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash'],
    extra_headers: {}, preferred_backend: 'dsh', enabled: true, has_secret: true, secret_masked: 'sk-***', order: 0,
    last_quota: { provider_kind: 'custom', fetched_at: '2026-01-01T00:00:00Z', is_available: false },
  },
  {
    id: 'gw-wb', name: 'Workbuddy', protocol: 'openai-completions', base_url: 'https://wb.example/v1',
    auth_type: 'bearer', secret_ref: '', default_model: 'glm-5.3-flash', models: ['glm-5.3-flash', 'step-5'],
    extra_headers: {}, preferred_backend: 'dsh', enabled: true, has_secret: true, secret_masked: 'wb_***', order: 1,
    last_quota: {
      provider_kind: 'generic', fetched_at: '2026-01-01T00:00:00Z',
      rolling: { status: 'ok', used_percent: 9, remaining_percent: 91, resets_at: Date.now() + 3_600_000 },
    },
  },
];

const TRACK_B_UNIFIED = [
  {
    id: 'pool-explicit', name: 'Flash Pool', model_alias: 'shared-flash', strategy: 'sequential',
    effective_strategy: 'sequential', enabled: true, gateway_id: 'pool:pool-explicit', is_pool: true, is_explicit: true,
    rr_cursor: 0, created_at: '', updated_at: '',
    members: [
      { id: 'gw-go', gateway_id: 'gw-go', gateway_name: 'OpenCode Go', model: 'shared-flash', enabled: true, order: 0, max_concurrency: 0, cooldown_until: null, cooldown_reason: '' },
      { id: 'gw-wb', gateway_id: 'gw-wb', gateway_name: 'Workbuddy', model: 'shared-flash', enabled: true, order: 1, max_concurrency: 0, cooldown_until: null, cooldown_reason: '' },
    ],
  },
  {
    // Single-provider unified entry: must NOT land in dshPoolModels.
    id: 'model-solo', name: 'step-5', model_alias: 'step-5', strategy: 'inherit',
    effective_strategy: 'sequential', enabled: true, gateway_id: 'gw-wb', is_pool: false, is_explicit: false,
    rr_cursor: 0, created_at: '', updated_at: '',
    members: [
      { id: 'gw-wb', gateway_id: 'gw-wb', gateway_name: 'Workbuddy', model: 'step-5', enabled: true, order: 1, max_concurrency: 0, cooldown_until: null, cooldown_reason: '' },
    ],
  },
];

test('engines pane aligns model tags and flags unavailable custom quota as exhausted', async () => {
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const html = renderEnginesPane({
    gateways: TRACK_B_GATEWAYS,
    dshUnifiedModels: TRACK_B_UNIFIED,
    enginesOverview: {
      ok: true, checked_at: '', registry: '', gateways: TRACK_B_GATEWAYS,
      engine_models: [{ key: 'codex:gpt-6.2', backend: 'codex', gateway_id: '', gateway_name: '', protocol: 'native-oauth', model: 'gpt-6.2', reasoning_effort: '', override_caller: false, enabled: true }],
      backends: { codex: { id: 'codex', found: true, installed_version: '1.0.0' }, dsh: { id: 'dsh', found: true, installed_version: '0.2.2' } },
      running_counts: { total: 0, by_engine: { codex: 0, dsh: 0 }, by_gateway: {}, by_model: {} },
      host_codex_login_available: false, auto_update_engines: true, engine_enabled: { codex: true, dsh: true },
    },
    codexAccounts: [{ id: 'acct-1', email: 'a@example.com', enabled: true, order: 0 }],
    lang: 'en',
  }, createTranslator('en'));

  // Problem #3: Codex bottom tags use the DSH-style indented strip.
  assert.match(html, /<div class="codex-model-strip is-indented">/);
  // Problem #3: a custom provider reporting is_available === false is exhausted.
  const gwGo = html.slice(html.indexOf('data-testid="dsh-provider-gw-go"'), html.indexOf('data-testid="dsh-provider-gw-wb"'));
  assert.match(gwGo, /codex-acct-status is-exhausted/);
  // A provider without a quota problem keeps no exhausted badge.
  const gwWb = html.slice(html.indexOf('data-testid="dsh-provider-gw-wb"'));
  assert.doesNotMatch(gwWb, /codex-acct-status is-exhausted/);

  // Auto-probed generic gateways with `windows` render bars, balance, and exhaustion.
  const genericGw = {
    ...TRACK_B_GATEWAYS[1], id: 'gw-generic-quota', name: 'Generic Quota',
    last_quota: { provider_kind: 'generic', fetched_at: '2026-01-01T00:00:00Z', is_available: false, windows: [{ label: 'Quota', used_percent: 100, remaining_percent: 0 }], balances: [{ currency: 'Credits', total_balance: '0', granted_balance: '', topped_up_balance: '' }] },
  };
  const genericHtml = renderEnginesPane({ gateways: [genericGw], lang: 'en' }, createTranslator('en'));
  assert.match(genericHtml, /codex-acct-bar-lbl">Quota</);
  assert.match(genericHtml, /codex-acct-bar-fill is-err" style="width:0%"/);
  assert.match(genericHtml, /Balance 0 Credits/);
  assert.match(genericHtml, /codex-acct-status is-exhausted/);
});

test('provider editor model search box is the bordered row, not the inner input', async () => {
  const { renderDshProviderDrilldown } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const html = renderDshProviderDrilldown({
    isNew: false, id: 'gw-go', template: 'custom', name: 'OpenCode Go', protocol: 'openai-completions',
    base_url: 'https://go.example/v1', api_key: '', discovered_models: ['deepseek-v4.1-flash', 'step-5'],
    selected_models: ['deepseek-v4.1-flash'], model_search: '', manual_model_input: '', max_concurrency: 0,
    enabled: true, quota_token: '', probe_busy: false, probe_ok: null, probe_latency_ms: null, probe_error: '',
  }, { gatewayNote: '' }, createTranslator('en'));

  // Problem #4: the input must not carry the bordered `ctrl-input` control class.
  assert.match(html, /<div class="model-search-row">/);
  assert.match(html, /class="model-search-input mono"/);
  assert.doesNotMatch(html, /class="ctrl-input mono model-search-input"/);
});

test('collectReadyModelSlots separates pools from per-provider models', async () => {
  const { collectReadyModelSlots } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const slots = collectReadyModelSlots({
    gateways: TRACK_B_GATEWAYS,
    dshUnifiedModels: TRACK_B_UNIFIED,
    dshPools: [],
    enginesOverview: null,
    doctor: null,
  });

  // Only real pools land in dshPoolModels; the single-provider unified entry does not.
  assert.deepEqual(slots.dshPoolModels.map((s) => s.model), ['shared-flash']);
  assert.ok(slots.dshPoolModels[0].target.startsWith('worker|dsh|pool:'));
  assert.equal(slots.dshPoolModels[0].poolMemberCount, 2);
  assert.deepEqual(slots.dshPoolModels[0].poolMembers, ['OpenCode Go', 'Workbuddy']);

  // Provider models are exposed per provider and never duplicate pool targets.
  const poolTargets = new Set(slots.dshPoolModels.map((s) => s.target));
  assert.ok(slots.dshModels.length > 0);
  assert.ok(slots.dshModels.every((s) => !s.isPool && !poolTargets.has(s.target)));
  assert.deepEqual(
    [...new Set(slots.dshModels.map((s) => s.gatewayName))],
    ['OpenCode Go', 'Workbuddy'],
  );
  assert.ok(slots.dshModels.some((s) => s.target === 'worker|dsh|gw-wb|step-5'));
});

test('model popover categorizes Codex, pools, each provider and generic routing', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const rule = {
    id: 'r1', name: 'Route me', enabled: true, priority: 1, match_description: '', path_globs: [],
    owner: 'worker', backend: 'dsh', gateway_id: '', model: '', sandbox: 'workspace-write',
    reasoning_effort: 'high', strict_guard: false, notes: '',
  };
  const html = renderRolesPane({
    responsibilities: {
      schema_version: 2, preset: 'flagship', rules: [rule],
      fallback_owner: 'host', updated_at: '',
      custom_templates: [],
    },
    gateways: TRACK_B_GATEWAYS,
    dshUnifiedModels: TRACK_B_UNIFIED,
    dshPools: [],
    enginesOverview: null,
    doctor: null,
    openHubMenu: 'edit-route',
    respEditingRule: rule,
    respIsNewRule: false,
    statsEngine: 'all', statsWindow: '7d', scopeFilter: 'all', lang: 'en',
  }, createTranslator('en'));

  // Problem #6: the menu carries the row-layout class and a pool row with a badge.
  assert.match(html, /class="hub-popover-menu is-model-menu"/);
  assert.match(html, /data-testid="dsh-pool-menu-group"/);
  assert.match(html, /class="hub-menu-item is-pool[^"]*"[^>]*data-testid="dsh-pool-menu-item-shared-flash"/);
  assert.match(html, /hub-menu-pool-badge num">×2</);
  // Every enabled DSH provider gets its own group header, even with one provider.
  assert.match(html, /data-testid="dsh-provider-menu-group-gw-go">OpenCode Go</);
  assert.match(html, /data-testid="dsh-provider-menu-group-gw-wb">Workbuddy</);
  // Pool and provider targets never duplicate each other.
  assert.doesNotMatch(html, /data-target="worker\|dsh\|pool:pool-explicit\|step-5"/);
});

test('roles pane exposes rename and delete for the selected custom scheme', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const tpl = { id: 'tpl-1', name: 'My scheme', rules: [] };
  const html = renderRolesPane({
    responsibilities: {
      schema_version: 2, preset: 'flagship', rules: [], active_template_id: 'tpl-1',
      custom_templates: [tpl],
      fallback_owner: 'host', updated_at: '',
    },
    respViewingKey: 'tpl:tpl-1',
    gateways: [], dshUnifiedModels: [], dshPools: [], enginesOverview: null, doctor: null,
    statsEngine: 'all', statsWindow: '7d', scopeFilter: 'all', lang: 'en',
  }, createTranslator('en'));

  // Problem #7: both actions are reachable from the description row.
  assert.match(html, /data-action="resp-rename-template"[^>]*data-testid="resp-rename-template-btn"/);
  assert.match(html, /data-action="resp-delete-template"[^>]*data-testid="resp-delete-template-btn"/);
  assert.match(html, /class="quiet-btn danger-text scheme-delete-btn"/);
  // The pill wrap is marked selected so its icons stay visible.
  assert.match(html, /class="scheme-pill-wrap is-selected"/);
  // Viewing the active global custom scheme hides the split save-scheme button.
  assert.doesNotMatch(html, /data-testid="resp-save-scheme-btn"/);
});

test('user guidelines box shows a live character counter', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { USER_GUIDELINES_MAX_CHARS } = await import('../sidecars/agy-hub/dist/web/views/guidelines-section.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  assert.equal(USER_GUIDELINES_MAX_CHARS, 4000);
  const html = renderRolesPane({
    responsibilities: {
      schema_version: 2, preset: 'flagship', rules: [],
      fallback_owner: 'host', updated_at: '',
      user_guidelines: { enabled: true, text: 'abcde' },
    },
    gateways: [], dshUnifiedModels: [], dshPools: [], enginesOverview: null, doctor: null,
    statsEngine: 'all', statsWindow: '7d', scopeFilter: 'all', lang: 'en',
  }, createTranslator('en'));

  // Styled textarea plus a counter on the left of the action row.
  assert.match(html, /id="resp-guidelines-textarea" class="lane-editor-textarea resp-baseline-textarea"/);
  assert.match(html, /id="resp-guidelines-count" class="resp-baseline-count num"[^>]*>5 \/ 4000</);
  assert.match(html, /maxlength="4000"/);
});

test('stats home drops engine internals and surfaces cross-engine overview', async () => {
  const { renderStatsPane } = await import('../sidecars/agy-hub/dist/web/views/stats.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const now = Date.now();
  const emptyOverview = {
    today: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_partial: false, total_tokens: 0, sessions: 0, calls: 0, spend_usd: null, weekly_percent: null },
    '7d': { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 0, cost_partial: false, total_tokens: 1200, sessions: 1, calls: 10, spend_usd: 1.5, weekly_percent: 12 },
    '30d': { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_partial: false, total_tokens: 0, sessions: 0, calls: 0, spend_usd: null, weekly_percent: null },
    all: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cost_partial: false, total_tokens: 0, sessions: 0, calls: 0, spend_usd: null, weekly_percent: null },
  };
  const limit = (remaining) => ({
    start_at: now - 3_600_000, resets_at: now + 3_600_000, ended_at: null, window_minutes: 300,
    used_percent: 100 - remaining, remaining_percent: remaining, reset_in_seconds: 3600,
    spend_usd: 1, capacity_usd: 10, cost_partial: false, previous_change_pct: null, peak_change_pct: null,
  });
  const stats = {
    total_calls: 10, by_source: { codex: 4, teamwork: 0, delegate: 6 }, by_backend: { codex: 4, dsh: 6 },
    by_gateway: { 'gw-go': 6 }, by_responsibility: { 'rule-1': 7 }, by_model: { 'step-5': 6 },
    success_count: 8, error_count: 2, cancelled_count: 0, avg_duration_ms: 12_000,
    usage_totals: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 200, reasoning_output_tokens: 0 },
    cache_hit_rate: 0.6, by_effort: {}, tokens_by_backend: { codex: 500, dsh: 700 },
    tokens_by_model: { 'step-5': 700, 'gpt-6.2': 500 }, daily_tokens: [], hourly_tokens_today: [],
    recent_runs: [],
  };
  const baseState = {
    stats, tabStats: stats, statsEngine: 'all', statsWindow: '7d', scopeFilter: 'all', lang: 'en',
    cycleRange: '1m',
    gateways: TRACK_B_GATEWAYS, dshUnifiedModels: [], dshPools: [],
    responsibilities: { schema_version: 1, preset: 'flagship', updated_at: '', default_delegation_model: 'auto', default_wait_mode: 'blocking', fallback_owner: 'antigravity', rules: [{ id: 'rule-1', name: 'Contract review', enabled: true, priority: 1, match_description: '', path_globs: [], owner: 'subagent', backend: 'dsh', gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: '', strict_guard: false, notes: '' }] },
    quota: {
      logged_in: true, observed_at: now, plan_type: 'prolite', account_id: 'acct-1',
      credits: { balance: null, unlimited: false, has_credits: false },
      five_hour: limit(80), weekly: limit(90), cycles: [],
      overview: emptyOverview, heatmap: { weeks: [], active_days: 0 }, models_catalog: [],
    },
    doctor: { backends: { codex: { found: true, authenticated: true } } },
    codexAccounts: [{ id: 'acct-1', account_id: 'acct-1', email: 'a@example.com', label: '', plan_type: 'prolite', enabled: true, order: 0, cooldown_until: null, cooldown_reason: '', last_quota: null, created_at: '', updated_at: '' }],
  };

  const home = renderStatsPane(baseState, createTranslator('en'));
  // Problem #8: general KPIs replace the removed Codex internals.
  assert.match(home, /data-testid="stats-calls"/);
  assert.match(home, /data-testid="stats-success-rate"/);
  assert.match(home, /data-testid="stats-avg-duration"/);
  assert.match(home, /data-testid="stats-cache-hit"/);
  assert.match(home, /Top Models/);
  assert.match(home, /Top Responsibilities/);
  assert.match(home, /Contract review/);
  // Cross-engine quota glance replaces the Codex quota/cycle sections.
  assert.match(home, /data-testid="stats-quota-glance"/);
  assert.match(home, /data-testid="quota-glance-codex"/);
  assert.match(home, /data-testid="quota-glance-gw-wb"/);
  assert.doesNotMatch(home, /Codex Account Limits/);
  assert.doesNotMatch(home, /Cycle History/);
  assert.doesNotMatch(home, /data-testid="stats-context-budget"/);
  assert.doesNotMatch(home, /data-testid="codex-wake-toggle"/);

  // Codex sub-tab keeps its full detail.
  const codexTab = renderStatsPane({ ...baseState, statsEngine: 'codex' }, createTranslator('en'));
  assert.match(codexTab, /data-testid="stats-context-budget"/);
  assert.match(codexTab, /data-testid="codex-wake-toggle"/);
  assert.match(codexTab, /Account Limits/);
  assert.match(codexTab, /Cycle History/);

  // DSH sub-tab keeps its own breakdown and DSH-only context budget.
  const dshTab = renderStatsPane({ ...baseState, statsEngine: 'dsh' }, createTranslator('en'));
  assert.match(dshTab, /data-testid="stats-context-budget"/);
  assert.match(dshTab, /By DSH Provider/);
  assert.match(dshTab, /OpenCode Go/);
  assert.doesNotMatch(dshTab, /data-testid="quota-glance-codex"/);
});

test('model popover omits retired models and deleted pools from other rules', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const rule = (overrides) => ({
    id: 'rule', name: 'Rule', enabled: true, priority: 1, match_description: '', path_globs: [],
    owner: 'worker', backend: 'dsh', gateway_id: '', model: '', sandbox: 'workspace-write',
    reasoning_effort: 'high', strict_guard: false, notes: '', ...overrides,
  });
  const editing = rule({ id: 'editing', priority: 1 });
  const retired = rule({ id: 'retired', priority: 2, backend: 'codex', model: 'retired-codex-model' });
  const deletedPool = rule({ id: 'deleted-pool', priority: 3, gateway_id: 'pool:deleted-pool', model: 'deleted-pool-alias' });

  const html = renderRolesPane({
    responsibilities: {
      schema_version: 2, preset: 'flagship', rules: [editing, retired, deletedPool],
      fallback_owner: 'host',
      updated_at: '', custom_templates: [],
    },
    gateways: TRACK_B_GATEWAYS,
    dshUnifiedModels: TRACK_B_UNIFIED,
    dshPools: [],
    enginesOverview: null,
    doctor: null,
    openHubMenu: 'edit-route',
    respEditingRule: editing,
    respIsNewRule: false,
    respViewingKey: 'preset:flagship',
    statsEngine: 'all', statsWindow: '7d', scopeFilter: 'all', lang: 'en',
  }, createTranslator('en'));

  assert.match(html, /data-testid="move-menu-editing"/);
  assert.match(html, /data-target="worker\|dsh\|gw-wb\|step-5"/);
  assert.doesNotMatch(html, /data-target="worker\|codex\|\|retired-codex-model"/);
  assert.doesNotMatch(html, /data-target="worker\|dsh\|pool:deleted-pool\|deleted-pool-alias"/);
});

test('stats quota glance surfaces custom windows, balances, unavailable and errored providers', async () => {
  const { renderStatsPane } = await import('../sidecars/agy-hub/dist/web/views/stats.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const gateway = (id, name, lastQuota) => ({
    id, name, enabled: true, protocol: 'openai-completions', last_quota: lastQuota,
  });
  const html = renderStatsPane({
    lang: 'en',
    statsEngine: 'all',
    statsWindow: '7d',
    scopeFilter: 'all',
    gateways: [
      gateway('gw-windows', 'Windowed', {
        provider_kind: 'custom', fetched_at: '', is_available: true,
        windows: [
          { label: 'Daily', used_percent: 25, remaining_percent: 75 },
          { label: 'Burst', used_percent: 100, remaining_percent: 0 },
        ],
      }),
      gateway('gw-mirrored', 'Mirrored', {
        provider_kind: 'custom', fetched_at: '', is_available: true,
        rolling: { status: 'ok', used_percent: 9, remaining_percent: 91, resets_at: 0 },
        windows: [{ label: 'Mirror', used_percent: 9, remaining_percent: 91 }],
      }),
      gateway('gw-healthy', 'Healthy', {
        provider_kind: 'custom', fetched_at: '', is_available: true,
        balances: [{ currency: 'USD', total_balance: '5', granted_balance: '5', topped_up_balance: '0' }],
      }),
      gateway('gw-zero', 'Zero Balance', {
        provider_kind: 'custom', fetched_at: '', is_available: true,
        balances: [{ currency: 'USD', total_balance: '0', granted_balance: '0', topped_up_balance: '0' }],
      }),
      gateway('gw-negative', 'Negative Balance', {
        provider_kind: 'custom', fetched_at: '', is_available: true,
        balances: [{ currency: 'USD', total_balance: '-4.5', granted_balance: '0', topped_up_balance: '-4.5' }],
      }),
      gateway('gw-unavailable', 'Unavailable', {
        provider_kind: 'custom', fetched_at: '', is_available: false,
        balances: [{ currency: 'USD', total_balance: '12', granted_balance: '12', topped_up_balance: '0' }],
      }),
      gateway('gw-error', 'Errored', {
        provider_kind: 'custom', fetched_at: '', error: 'quota timeout',
      }),
    ],
  }, createTranslator('en'));

  const row = (id) => {
    const start = html.indexOf(`data-testid="quota-glance-${id}"`);
    assert.ok(start >= 0, `quota glance row ${id} should render`);
    return html.slice(start, html.indexOf('</button>', start));
  };

  const windowsRow = row('gw-windows');
  assert.match(windowsRow, /Daily 75%/);
  assert.match(windowsRow, /class="quota-glance-cell num is-err">Burst 0%/);

  const mirroredRow = row('gw-mirrored');
  assert.match(mirroredRow, /91%/);
  assert.doesNotMatch(mirroredRow, /Mirror 91%/);

  const healthyRow = row('gw-healthy');
  assert.match(healthyRow, /class="quota-glance-cell num is-ok">USD 5</);

  const zeroRow = row('gw-zero');
  assert.match(zeroRow, /class="quota-glance-cell num is-err">USD 0</);
  assert.doesNotMatch(zeroRow, /is-ok/);

  const negativeRow = row('gw-negative');
  assert.match(negativeRow, /class="quota-glance-cell num is-err">USD -4\.5</);

  const unavailableRow = row('gw-unavailable');
  assert.match(unavailableRow, /class="quota-glance-cell num is-err">USD 12</);
  assert.match(unavailableRow, /class="quota-glance-cell is-err">Exhausted</);
  assert.doesNotMatch(unavailableRow, /is-ok/);

  const errorRow = row('gw-error');
  assert.match(errorRow, /class="quota-glance-cell is-err" title="quota timeout">Quota fetch failed</);
});

test('gateway test refreshes quota and publishes the pool snapshot while offline saves persist', async t => {
  const { post } = await scopeSidecar(t);
  setEnv(t, { AGY_HUB_TEST_GATEWAY_KEY: 'fixture-key' });
  const base = 'https://opencode.ai/inference/go/v1';
  const gateway = {
    id: 'quota-test', name: 'Quota test', protocol: 'openai-completions', base_url: base,
    default_model: 'kimi-k3.1-pro', models: ['kimi-k3.1-pro'],
    auth_type: 'env', secret_ref: 'AGY_HUB_TEST_GATEWAY_KEY', enabled: true,
  };
  const saved = await post('gateways/save', gateway);
  assert.equal(saved.saved.id, 'quota-test', JSON.stringify(saved));
  const calls = [];
  const originalFetch = globalThis.fetch;
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/v1/models')) return Response.json({ data: [{ id: 'kimi-k3.1-pro' }] });
    if (String(url).endsWith('/v1/usage')) {
      return Response.json({ rolling: { status: 'ok', percent: 15, resetsAt }, weekly: null, monthly: null });
    }
    return new Response('not found', { status: 404 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const tested = await post('gateways/test', { id: 'quota-test' });
  assert.equal(tested.ok, true, tested.error);
  assert.deepEqual(tested.models, ['kimi-k3.1-pro']);
  assert.ok(Array.isArray(tested.gateways));
  const refreshed = tested.gateways.find(g => g.id === 'quota-test');
  assert.equal(refreshed.last_quota.provider_kind, 'opencode-go');
  assert.equal(refreshed.last_quota.rolling.remaining_percent, 85);
  assert.equal(typeof tested.is_peak_2x, 'boolean');
  assert.equal(tested.dsh_pool_strategy, 'least_busy');
  assert.ok(calls.some(url => url.endsWith('/v1/usage')), 'the test endpoint must refresh gateway quotas');

  const offline = await post('gateways/save', {
    id: 'offline-test', name: 'Offline test', protocol: 'openai-completions',
    base_url: 'https://offline.invalid/v1', default_model: 'offline-model', models: ['offline-model'],
    auth_type: 'env', secret_ref: 'AGY_HUB_TEST_GATEWAY_KEY', enabled: true,
  });
  assert.equal(offline.ok, true);
  assert.equal(offline.saved.base_url, 'https://offline.invalid/v1');
  globalThis.fetch = async () => { throw new TypeError('fetch failed: offline'); };
  const failed = await post('gateways/test', { id: 'offline-test' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /offline|fetch failed/i);
  const patched = await post('gateways/save', { id: 'offline-test', enabled: false });
  assert.equal(patched.saved.enabled, false);
  assert.equal(patched.saved.base_url, 'https://offline.invalid/v1');
  assert.deepEqual(patched.saved.models, ['offline-model']);
});

test('Windows ACL repair API rejects empty, relative, missing and system paths with 400', async t => {
  const { routes, dir } = await scopeSidecar(t);
  const repair = routes.get('POST /api/windows-acl/repair');
  assert.ok(repair, 'windows ACL repair route is registered');
  const bodies = [
    {}, { path: '' }, { path: '   ' }, { path: 'relative/workspace' },
    { path: join(dir, 'missing-workspace') },
    ...(process.platform === 'win32'
      ? [{ path: 'C:\\' }, { path: 'C:\\Windows\\Temp' }, { path: '\\\\server\\share\\' }]
      : []),
  ];
  for (const body of bodies) {
    const response = await repair({}, { body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.ok, false, JSON.stringify(body));
    assert.equal(typeof response.body.error, 'string');
    assert.equal(response.body.error.length > 0, true);
  }
});
