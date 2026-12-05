const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const { syncBuiltinESMExports } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { duplexPair, PassThrough } = require('node:stream');
const test = require('node:test');

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
const png = Buffer.from('89504e470d0a1a0a', 'hex');

function importSidecar(name) {
  // Native type stripping lets these tests run against the source after a core-only build.
  return process.features.typescript
    ? import(`../sidecars/agy-hub/src/${name}.ts`)
    : import(`../sidecars/agy-hub/dist/${name}.js`);
}

// Encode server frames here so both WebSocket clients exercise the wire protocol.
function wireFrame(opcode, payload, final = true) {
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length <= 0xffff ? 4 : 10);
  header[0] = (final ? 0x80 : 0) | opcode;
  header[1] = header.length === 2 ? payload.length : header.length === 4 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(payload.length, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function readClientFrames(socket, receive, { ignoreClose, onPong }) {
  let pending = Buffer.alloc(0);
  socket.on('data', chunk => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      const opcode = pending[0] & 15;
      assert.ok(pending[1] & 128);
      let size = pending[1] & 127;
      let offset = 2;
      if (size === 126) {
        if (pending.length < 4) return;
        size = pending.readUInt16BE(2);
        offset = 4;
      }
      assert.ok(offset !== 2 || size !== 127, 'fixture expects small CDP commands');
      if (pending.length < offset + 4 + size) return;
      const mask = pending.subarray(offset, offset + 4);
      const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + size));
      for (let i = 0; i < size; ++i) payload[i] ^= mask[i % 4];
      pending = pending.subarray(offset + 4 + size);
      if (opcode === 8) {
        if (!ignoreClose && !socket.writableEnded) socket.end(wireFrame(8, payload));
        return;
      }
      if (opcode === 10) { onPong?.(payload); continue; }
      assert.equal(opcode, 1);
      receive(JSON.parse(payload.toString()));
    }
  });
}

async function connectFixture(t, server) {
  const port = server.address().port;
  const probe = net.connect(port, '127.0.0.1');
  try {
    await once(probe, 'connect');
  } catch (error) {
    if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    t.diagnostic('Loopback TCP denied. Testing the HTTP upgrade and WebSocket frames over an in-memory duplex pair.');
    const connect = net.connect;
    function connectPair(options, ...rest) {
      if (options.host !== '127.0.0.1' || Number(options.port) !== port) return connect.call(this, options, ...rest);
      const [client, peer] = duplexPair();
      peer.once('finish', () => peer.destroy());
      client.once('close', () => peer.destroy());
      peer.once('close', () => client.destroy());
      for (const stream of [client, peer]) {
        for (const method of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref']) stream[method] = () => stream;
      }
      process.nextTick(() => { server.emit('connection', peer); client.emit('connect'); });
      return client;
    }
    t.mock.method(net, 'connect', connectPair);
    t.mock.method(http.Agent.prototype, 'createConnection', connectPair);
  } finally { probe.destroy(); }
}

async function fixture(t, options = {}) {
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-browser-test-'));
  const server = http.createServer();
  const events = new EventEmitter();
  const commands = [];
  const targets = new Map();
  const overrides = new Map();
  let socket;
  let connections = 0;
  let nextTarget = 0;
  function send(packet) {
    socket.write(wireFrame(1, Buffer.from(JSON.stringify(packet))));
  }
  function publish(method, params, sessionId) { send({ method, params, sessionId }); }
  server.on('upgrade', (request, peer) => {
    ++connections;
    socket = peer;
    const accept = createHash('sha1').update(request.headers['sec-websocket-key']
      + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    peer.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Accept: ' + accept, '', ''].join('\r\n'));
    readClientFrames(peer, command => {
      const { id, method, params, sessionId } = command;
      commands.push(command);
      events.emit('command', command);
      function reply(result) { send({ id, sessionId, result }); }
      if (overrides.has(method)) {
        overrides.get(method)(command, reply, error => send({ id, sessionId, error }));
        return;
      }
      switch (method) {
        case 'Target.createTarget': {
          assert.equal(params.url, 'about:blank');
          assert.equal(params.background, false);
          assert.equal(params.newWindow, true);
          assert.equal(params.width, 1280);
          assert.equal(params.height, 800);
          const targetId = 'target-' + (++nextTarget);
          targets.set(targetId, 'cdp-' + targetId);
          publish('Target.targetCreated', { targetInfo: { targetId, type: 'page', url: 'about:blank', title: '' } });
          reply({ targetId });
          break;
        }
        case 'Target.attachToTarget':
          assert.equal(params.flatten, true);
          reply({ sessionId: targets.get(params.targetId) });
          break;
        case 'Target.closeTarget':
          assert.ok(targets.delete(params.targetId));
          reply({ success: true });
          break;
        case 'Page.captureScreenshot':
          assert.equal(params.format, 'png');
          reply({ data: png.toString('base64') });
          break;
        case 'Page.navigate':
          publish('Page.frameNavigated', { frame: { id: sessionId.slice(4), url: params.url } }, sessionId);
          reply({ frameId: sessionId.slice(4) });
          break;
        default: reply({});
      }
    }, options);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await connectFixture(t, server);
  const host = '127.0.0.1:' + server.address().port;
  const manager = new BrowserSessionManager({ dataDir: root, cdpEndpoint: 'ws://' + host + '/devtools/browser/mock',
    lookup: async name => [{ address: name === 'localhost' ? '127.0.0.1' : '203.0.113.1', family: 4 }] });
  t.after(async () => {
    try { await manager.closeAll(); } finally {
      socket?.destroy();
      await new Promise(resolve => server.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  async function waitCommand(method, match = () => true) {
    const matches = cmd => cmd.method === method && match(cmd);
    const signal = AbortSignal.timeout(3000);
    while (true) {
      const seen = commands.find(matches);
      if (seen) return seen;
      await once(events, 'command', { signal }).catch(error => {
        throw new Error('Waiting for ' + method + ', received ' + commands.slice(-12).map(c => c.method).join(', '), { cause: error });
      });
    }
  }
  let nextFrame = 0;
  async function publishFrame(sessionId, width = 800, height = 600) {
    const frame = ++nextFrame;
    publish('Page.screencastFrame', { sessionId: frame, data: jpeg, metadata: { deviceWidth: width, deviceHeight: height } }, sessionId);
    // The ACK also confirms that the manager handled all preceding events on this socket.
    await waitCommand('Page.screencastFrameAck', cmd => cmd.sessionId === sessionId && cmd.params.sessionId === frame);
  }
  return { manager, root, host, targets, commands, overrides, publish, publishFrame, waitCommand,
    connections: () => connections, peer: () => socket };
}

test('guardrails distinguish origins, provider hostnames, private addresses and download filenames', async () => {
  const { evaluateBrowserNavigation: check, isSameLoopbackPort: same, isBlockedBrowserDownload: blocked } =
    await import('../dist/core/browser-guardrails.js');
  const local = 'http://localhost:8111';
  for (const alias of ['127.0.0.1', 'localhost', '[::1]']) {
    const url = 'http://' + alias + ':8111/page';
    assert.ok(same(local, url));
    assert.equal(check(url, { allowedOrigin: local }).allowed, true);
    for (const origin of [undefined, 'http://localhost:8112', 'https://example.org', 'https://localhost:8111']) {
      assert.equal(check(url, { allowedOrigin: origin }).action, 'blocked_ssrf');
    }
  }
  assert.equal(same('bad url', local), false);
  assert.ok(same('http://localhost', 'http://127.0.0.1:80/path'));
  for (const host of ['accounts.google.com', 'myaccount.google.com', 'login.microsoftonline.com', 'appleid.apple.com',
    'enterprise.okta.com', 'team.auth0.com']) {
    assert.equal(check('https://' + host + '/').action, 'sign_in_handoff');
  }
  for (const host of ['checkout.stripe.com', 'paypal.com', 'auth.paypal.com.', 'adyen.com', 'braintreepayments.com', 'pay.google.com']) {
    assert.equal(check('https://' + host).action, 'payment_blocked');
  }
  for (const url of ['file:///etc/hosts', 'invalid', 'http://metadata.google.internal.', 'http://169.254.169.254/',
    'http://10.1.1.1', 'http://192.168.0.9', 'http://172.16.0.1', 'http://172.31.255.255', 'http://[::ffff:192.168.0.1]']) {
    assert.equal(check(url, { allowedOrigin: url }).action, 'blocked_ssrf', url);
  }
  for (const host of ['172.32.0.1', '172.15.0.1', 'accounts.google.com.example.org', 'notpaypal.com', 'notokta.com']) {
    assert.deepEqual(check('https://' + host), { allowed: true, action: 'allow' });
  }
  for (const ext of 'exe msi dmg pkg bat cmd ps1 sh dll so dylib html htm svg xml wasm'.split(' ')) {
    assert.ok(blocked('https://example.org/file%2E' + ext.toUpperCase() + '?v=1#hash'));
  }
  assert.equal(blocked('archive.pdf'), false);
  assert.equal(blocked('report #1.exe'), true);
  assert.equal(blocked('https://example.org/report.csv?src=file.exe'), false);
});

test('credentials are stripped from headers and diagnostic messages', async () => {
  const { sanitizeBrowserHeaders, sanitizeBrowserLogText } = await import('../dist/core/browser-guardrails.js');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig-_';
  assert.deepEqual(sanitizeBrowserHeaders({ cookie: 'a=b', 'SET-COOKIE': ['s=id'], Authorization: 'Basic secret',
    Empty: undefined, Trace: ['keep', 'Bearer opaque+012/='], Token: jwt }), { Trace: 'keep, [REDACTED]', Token: '[REDACTED]' });
  const text = sanitizeBrowserLogText('GET /page\nCookie: a=secret; b=secret\r\nSet-Cookie: secret\nAuthorization: Basic secret\n'
    + 'trace Bearer abc+123= and ' + jwt + '\nresponse 200');
  assert.doesNotMatch(text, /secret|abc\+123|eyJ|Bearer|Cookie|Authorization/i);
  assert.match(text, /response 200/);
});

test('guardrails work without URL.parse and check every DNS address before allowing navigation', async t => {
  const { evaluateBrowserNavigation: check, evaluateBrowserNavigationWithDns: resolveUrl,
    isPrivateIpAddress, isBlockedBrowserDownload } = await import('../dist/core/browser-guardrails.js');
  const parse = Object.getOwnPropertyDescriptor(URL, 'parse');
  delete URL.parse;
  t.after(() => { if (parse) Object.defineProperty(URL, 'parse', parse); });
  assert.equal(check('invalid').action, 'blocked_ssrf');
  assert.ok(isBlockedBrowserDownload('https://example.test/file.exe'));
  const url = 'http://public.example.test:8123/app';
  for (const address of ['10.1.2.3', '169.254.1.2', '127.0.0.2', '::1', 'fe80::1', 'fd00::1', '::ffff:192.168.1.2']) {
    assert.ok(isPrivateIpAddress(address), address);
    const lookup = async (host, options) => {
      assert.equal(host, 'public.example.test');
      assert.equal(options.all, true);
      return [{ address: '93.184.216.34', family: 4 }, { address, family: net.isIP(address) }];
    };
    assert.equal((await resolveUrl(url, { allowedOrigin: 'http://localhost:8123', lookup })).action, 'blocked_ssrf');
  }
  for (const code of ['ENOTFOUND', 'EAI_AGAIN']) {
    const lookup = async () => { throw Object.assign(new Error(code), { code }); };
    assert.equal((await resolveUrl(url, { lookup })).allowed, true);
  }
  const local = 'http://localhost:8123';
  assert.equal((await resolveUrl(local, { allowedOrigin: local,
    lookup: async () => [{ address: '::1', family: 6 }] })).allowed, true);
});

test('Node 20 WebSocket fallback exchanges fragmented CDP text, large frames, ping and close', async t => {
  const native = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  delete globalThis.WebSocket;
  t.after(() => { if (native) Object.defineProperty(globalThis, 'WebSocket', native); });
  const pongs = new EventEmitter();
  const f = await fixture(t, { onPong: data => pongs.emit('pong', data.toString()) });
  const tab = await f.manager.ensureTab({ runId: 'node20' });
  const sessionId = f.targets.get(tab.target_id);
  const data = 'A'.repeat(100_000);
  const packet = Buffer.from(JSON.stringify({ method: 'Page.screencastFrame', sessionId,
    params: { sessionId: 42, data, metadata: { deviceWidth: 800, deviceHeight: 600 } } }));
  const pong = once(pongs, 'pong', { signal: AbortSignal.timeout(3000) });
  const first = wireFrame(1, packet.subarray(0, 70_000), false);
  f.peer().write(first.subarray(0, 5));
  f.peer().write(Buffer.concat([first.subarray(5), wireFrame(9, Buffer.from('alive')), wireFrame(0, packet.subarray(70_000))]));
  assert.deepEqual(await pong, ['alive']);
  await f.waitCommand('Page.screencastFrameAck', c => c.params.sessionId === 42);
  assert.equal(f.manager.getSession(tab.session_id).latest_frame.data_base64, data);
  const closed = once(f.peer(), 'close', { signal: AbortSignal.timeout(3000) });
  await f.manager.closeAll();
  await closed;
});

test('paused handoff requires human interaction before an intercepted sign-in request can continue', async t => {
  const f = await fixture(t);
  const tab = await f.manager.ensureTab({ url: 'https://example.org/' });
  const session = f.targets.get(tab.target_id);
  async function request(id, action) {
    f.publish('Fetch.requestPaused', { requestId: id, frameId: tab.target_id, resourceType: 'Document',
      request: { url: 'https://accounts.google.com/' } }, session);
    await f.waitCommand('Fetch.' + action, c => c.params.requestId === id);
  }
  await request('handoff', 'failRequest');
  assert.equal(f.manager.getSession(tab.session_id).mode, 'paused_handoff');
  await request('agent-retry', 'failRequest');
  await f.manager.dispatchInput(tab.session_id, { type: 'keyDown', key: 'Tab' }, 'human');
  await request('human', 'continueRequest');
  assert.ok((await f.manager.resumeAgent(tab.session_id)).ok);
  await request('new-handoff', 'failRequest');
  await request('second-agent-retry', 'failRequest');
  f.publish('Page.frameStartedLoading', { frameId: tab.target_id }, session);
  f.publish('Page.frameNavigated', { frame: { id: tab.target_id, url: 'about:blank' } }, session);
  await f.publishFrame(session);
  assert.equal(f.manager.getSession(tab.session_id).loading, false);
});

test('concurrent runs isolate frames, cursor and input, and only explicit capture writes an image', async t => {
  const f = await fixture(t);
  const m = f.manager;
  assert.equal(f.connections(), 0);
  const [a, b, again, url] = await Promise.all([m.ensureTab({ runId: 'a' }), m.ensureTab({ runId: 'b' }),
    m.ensureTab({ runId: 'a' }), m.getBrowserUrl()]);
  assert.equal(url, 'http://' + f.host);
  assert.equal(f.connections(), 1);
  assert.equal(a.session_id, again.session_id);
  assert.notEqual(a.target_id, b.target_id);
  assert.equal(m.listSessions().length, 2);
  const events = [];
  const other = [];
  const unsubscribe = m.subscribe(a.session_id, event => events.push(event));
  m.subscribe(b.session_id, event => other.push(event));
  const session = f.targets.get(a.target_id);
  assert.equal((await f.waitCommand('Page.startScreencast', c => c.sessionId === session)).params.format, 'jpeg');
  for (const frame of [1, 2]) {
    f.publish('Page.screencastFrame', { sessionId: frame, data: frame === 2 ? jpeg : 'first',
      metadata: { deviceWidth: 800, deviceHeight: 600 } }, session);
    await f.waitCommand('Page.screencastFrameAck', c => c.sessionId === session && c.params.sessionId === frame);
  }
  const latest = m.getSession(a.session_id).latest_frame;
  assert.deepEqual(latest, { mime: 'image/jpeg', data_base64: jpeg, width: 800, height: 600, ts: latest.ts });
  assert.equal(events.filter(e => e.type === 'frame').length, 2);
  assert.deepEqual(events.at(-1).data, latest);
  assert.equal(m.getSession(b.session_id).latest_frame, undefined);
  const cursor = { x: 10, y: 21, label: 'Click', action: 'click' };
  assert.ok(m.updateCursor(a.session_id, cursor).ok);
  assert.equal(events.at(-1).type, 'cursor');
  assert.deepEqual(events.at(-1).data, m.getSession(a.session_id).cursor);
  assert.equal(m.getSession(b.session_id).cursor, undefined);
  assert.deepEqual(other, []);
  for (const [type, cdpType] of Object.entries({ mouseMove: 'mouseMoved', mouseDown: 'mousePressed',
    mouseUp: 'mouseReleased', mouseWheel: 'mouseWheel' })) {
    assert.ok((await m.dispatchInput(a.session_id, { type, x: 7, y: 11, deltaY: 4 })).ok);
    const cmd = await f.waitCommand('Input.dispatchMouseEvent', c => c.params.type === cdpType);
    assert.equal(cmd.sessionId, session);
    assert.deepEqual([cmd.params.x, cmd.params.y, cmd.params.deltaY], [7, 11, 4]);
  }
  for (const type of ['keyDown', 'char', 'keyUp']) {
    assert.ok((await m.dispatchInput(a.session_id, { type, key: 'a', code: 'KeyA' })).ok);
    const cmd = await f.waitCommand('Input.dispatchKeyEvent', c => c.params.type === type);
    assert.equal(cmd.sessionId, session);
    assert.equal(cmd.params.code, 'KeyA');
  }
  assert.deepEqual(await fs.readdir(f.root), []);
  const shot = await m.captureScreenshot(a.session_id);
  assert.ok(shot.ok);
  assert.equal(shot.mime, 'image/png');
  assert.equal(shot.bytes, png.length);
  assert.deepEqual(await fs.readFile(shot.path), png);
  assert.equal((await fs.readdir(path.dirname(shot.path))).length, 1);
  assert.equal(f.commands.filter(c => c.method === 'Page.captureScreenshot').length, 1);
  unsubscribe();
  const count = events.length;
  const socketClosed = once(f.peer(), 'close');
  await Promise.all([m.closeAll(), m.closeAll(), socketClosed]);
  assert.equal(events.length, count);
  assert.equal(other.at(-1).type, 'closed');
  assert.equal(f.targets.size, 0);
  assert.deepEqual(m.listSessions(), []);
  assert.equal(f.commands.some(c => c.method === 'Browser.close'), false);
});

test('CDP cursor binding scales clicks, protects them from moves and releases timers on takeover and close', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({});
  const session = f.targets.get(target_id);
  const setup = method => f.commands.find(cmd => cmd.sessionId === session && cmd.method === method)?.params;
  assert.deepEqual(setup('Runtime.addBinding'), { name: '__agyHubCursor' });
  assert.ok(setup('Runtime.enable'));
  const source = setup('Page.addScriptToEvaluateOnNewDocument').source;
  assert.match(source, /__agyHubCursor/);
  assert.equal(setup('Runtime.evaluate').expression, source);

  const cursors = [];
  f.manager.subscribe(id, event => { if (event.type === 'cursor') cursors.push(event.data); });
  const binding = (payload, name = '__agyHubCursor') => f.publish('Runtime.bindingCalled', { name, payload }, session);
  const click = JSON.stringify({ action: 'click', x: 75, y: 25, vw: 300, vh: 100, label: '  Save  Bearer abc123  ' });
  const move = JSON.stringify({ action: 'move', x: 18, y: 30, vw: 300, vh: 100, label: '' });
  f.publish('Page.frameStoppedLoading', { frameId: target_id }, session);
  binding('{');
  binding('null');
  binding(click, 'otherBinding');
  await f.publishFrame(session);
  assert.equal(f.manager.getSession(id).cursor, undefined);

  const scheduled = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  const idleTimer = () => scheduled.mock.calls.findLast(call => call.arguments[1] === 2200).result;
  const wasCleared = timer => cleared.mock.calls.some(call => call.arguments[0] === timer);
  binding(click);
  binding(move);
  await f.publishFrame(session);
  assert.equal(cursors.length, 1);
  const [cursor] = cursors;
  assert.deepEqual([cursor.action, cursor.x, cursor.y, cursor.label], ['click', 200, 150, 'Save [REDACTED]']);
  assert.deepEqual(f.manager.getSession(id).cursor, cursor);

  const beforeTakeover = idleTimer();
  assert.equal(beforeTakeover.hasRef(), false);
  assert.equal(wasCleared(beforeTakeover), false);
  const commandCount = f.commands.length;
  await f.manager.takeOver(id);
  assert.ok(wasCleared(beforeTakeover));
  binding(click);
  await f.publishFrame(session);
  assert.deepEqual(f.commands.slice(commandCount).map(cmd => cmd.method), ['Page.screencastFrameAck']);
  await f.manager.pauseForHandoff(id, 'Sign in');
  binding(click);
  await f.publishFrame(session);
  assert.deepEqual(cursors, [cursor]);
  assert.deepEqual(f.manager.getSession(id).cursor, cursor);

  await f.manager.resumeAgent(id);
  binding(JSON.stringify({ action: 'scroll', x: 900, y: 700 }));
  await f.publishFrame(session);
  assert.equal(cursors.length, 2);
  assert.deepEqual([cursors[1].action, cursors[1].x, cursors[1].y], ['scroll', 799, 599]);
  const beforeClose = idleTimer();
  assert.equal(wasCleared(beforeClose), false);
  await f.manager.closeAll();
  assert.ok(wasCleared(beforeClose));
});

test('an agent cursor starts thinking on main-frame load and returns to its last position after idle', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({ url: 'https://example.org' });
  const session = f.targets.get(target_id);
  const cursors = [];
  f.manager.subscribe(id, event => { if (event.type === 'cursor') cursors.push(event.data); });
  f.publish('Page.frameStoppedLoading', { frameId: 'child' }, session);
  await f.publishFrame(session, 0, 0);
  assert.equal(cursors.length, 0);
  f.publish('Page.frameStoppedLoading', { frameId: target_id }, session);
  await f.publishFrame(session);
  assert.equal(cursors.length, 1);
  assert.deepEqual(cursors[0], { action: 'thinking', x: 640, y: 288, label: '', thinking: true, ts: cursors[0].ts });

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const binding = (action, x, y) => f.publish('Runtime.bindingCalled', { name: '__agyHubCursor',
    payload: JSON.stringify({ action, x, y, vw: 0, vh: 0, label: '' }) }, session);
  binding('type', 10, 20);
  await f.publishFrame(session);
  t.mock.timers.tick(599);
  binding('move', 15, 30);
  await f.publishFrame(session);
  assert.equal(cursors.at(-1).action, 'type');
  t.mock.timers.tick(1);
  binding('move', -10, 35);
  await f.publishFrame(session);
  const move = cursors.at(-1);
  assert.deepEqual([move.action, move.x, move.y], ['move', 0, 35]);
  t.mock.timers.tick(2199);
  assert.deepEqual(f.manager.getSession(id).cursor, move);
  t.mock.timers.tick(1);
  assert.deepEqual(cursors.at(-1), { action: 'thinking', x: 0, y: 35, label: '', thinking: true, ts: cursors.at(-1).ts });
});

test('Stop locks agent mutations including pending history lookup, human input and resume are tab-local', async t => {
  const f = await fixture(t);
  const m = f.manager;
  const a = await m.ensureTab({ url: 'https://example.org' });
  const b = await m.ensureTab({});
  const id = a.session_id;
  let finishHistory;
  f.overrides.set('Page.getNavigationHistory', (_cmd, reply) => { finishHistory = reply; });
  const back = m.navigate(id, { action: 'back' });
  await f.waitCommand('Page.getNavigationHistory');
  assert.equal((await m.takeOver(id)).session.mode, 'human_takeover');
  const history = { currentIndex: 1, entries: [{ id: 1, url: 'https://example.org/previous' },
    { id: 2, url: a.url }, { id: 3, url: 'https://example.org/next' }] };
  finishHistory(history);
  assert.equal((await back).ok, false);
  const before = f.commands.length;
  const paused = { ok: false, error: 'Agent control is paused: human_takeover' };
  for (const actor of [undefined, 'agent']) {
    assert.deepEqual(await m.dispatchInput(id, { type: 'keyDown' }, actor), paused);
    assert.deepEqual(await m.navigate(id, { action: 'reload' }, actor), paused);
  }
  assert.equal(m.updateCursor(id, { x: 0, y: 0, label: 'pause', action: 'thinking' }).ok, false);
  assert.equal(f.commands.length, before);
  assert.ok((await m.dispatchInput(id, { type: 'keyDown', key: 'Tab' }, 'human')).ok);
  assert.ok((await m.navigate(id, { action: 'reload' }, 'human')).ok);
  assert.ok((await m.dispatchInput(b.session_id, { type: 'mouseMove' })).ok);
  assert.equal((await m.resumeAgent(id)).session.mode, 'agent');
  assert.ok((await m.dispatchInput(id, { type: 'keyUp', key: 'a' })).ok);
  f.overrides.set('Page.getNavigationHistory', (_cmd, reply) => reply(history));
  for (const [action, entryId] of [['back', 1], ['forward', 3]]) {
    assert.ok((await m.navigate(id, { action })).ok);
    await f.waitCommand('Page.navigateToHistoryEntry', cmd => cmd.params.entryId === entryId);
  }
  assert.ok((await m.navigate(id, { action: 'reload' })).ok);
  await f.waitCommand('Page.reload');
  history.entries[0].url = 'http://127.0.0.1:8888';
  assert.equal((await m.navigate(id, { action: 'back' })).decision.action, 'blocked_ssrf');
});

test('direct navigations, intercepted redirects and attachment responses pass through guardrails', async t => {
  const f = await fixture(t);
  const m = f.manager;
  const a = await m.ensureTab({ url: 'http://localhost:8000/' });
  const session = f.targets.get(a.target_id);
  const id = a.session_id;
  const events = [];
  m.subscribe(id, event => events.push(event));
  const go = url => m.navigate(id, { action: 'goto', url });
  assert.ok((await go('http://127.0.0.1:8000/test')).ok);
  assert.equal((await go('http://localhost:9000')).decision.action, 'blocked_ssrf');
  assert.equal((await go('https://checkout.stripe.com')).decision.action, 'payment_blocked');
  assert.equal((await go('https://accounts.google.com')).decision.action, 'sign_in_handoff');
  assert.equal(m.getSession(id).mode, 'paused_handoff');
  assert.equal(events.at(-1).type, 'handoff');
  assert.equal(f.commands.filter(c => c.method === 'Page.navigate').length, 2);
  await m.resumeAgent(id);

  async function request(requestId, url, allowed, responseHeaders, headers) {
    f.publish('Fetch.requestPaused', { requestId, frameId: a.target_id, resourceType: 'Document',
      request: { url, headers }, responseHeaders }, session);
    await f.waitCommand(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', cmd =>
      cmd.params.requestId === requestId && cmd.sessionId === session);
  }
  await request('external-referrer', 'http://127.0.0.1:8000/page', false, undefined, { Referer: 'https://example.org' });
  await request('external', 'https://example.org/', true);
  await request('redirect', 'http://localhost:8000/private', false);
  await request('payment', 'https://www.paypal.com/', false);
  await request('metadata', 'http://169.254.169.254/', false);
  await request('download', 'https://example.org/export', false, [
    { name: 'Content-Disposition', value: "attachment; filename*=UTF-8''run%2Ecmd" },
  ]);
  await request('html-page', 'https://example.org/page.html', true, [{ name: 'Content-Type', value: 'text/html' }]);
  await request('binary', 'https://example.org/file.exe', false, [{ name: 'Content-Type', value: 'application/octet-stream' }]);
  f.publish('Browser.downloadWillBegin', { frameId: a.target_id, guid: 'dl', suggestedFilename: 'active.svg',
    url: 'blob:https://example.org/id' });
  await f.waitCommand('Browser.cancelDownload', cmd => cmd.params.guid === 'dl');
  await request('sso', 'https://company.okta.com/', false);
  assert.equal(m.getSession(id).mode, 'paused_handoff');
  assert.equal((await m.dispatchInput(id, { type: 'char', text: 'x' })).ok, false);
  assert.equal((await m.ensureTab({ url: 'https://appleid.apple.com/' })).mode, 'paused_handoff');
  await assert.rejects(m.ensureTab({ url: 'file:///private.txt' }), /HTTP/);
  assert.equal(f.targets.size, 2);
});

test('the first direct CDP document can grant one loopback port on a blank managed tab', async t => {
  const f = await fixture(t);
  const tab = await f.manager.ensureTab({ runId: 'local' });
  const session = f.targets.get(tab.target_id);
  const local = 'http://127.0.0.1:8123';
  async function check(id, expected, url = local, fields = {}) {
    f.publish('Fetch.requestPaused', { requestId: id, frameId: tab.target_id, resourceType: 'Document',
      request: { url }, ...fields }, session);
    await f.waitCommand('Fetch.' + expected, c => c.sessionId === session && c.params.requestId === id);
  }
  await check('subframe', 'failRequest', local, { frameId: 'iframe' });
  await check('resource', 'failRequest', local, { resourceType: 'Script' });
  await check('response', 'failRequest', local, { responseHeaders: [] });
  await check('redirect-chain', 'failRequest', local, { redirectedRequestId: 'previous' });
  await check('external-origin', 'failRequest', local, { request: { url: local, headers: { Origin: 'https://example.org' } } });
  await check('private', 'failRequest', 'http://192.168.0.1');
  await check('direct', 'continueRequest');
  await check('same-port', 'continueRequest', 'http://localhost:8123/resource', { resourceType: 'Script' });
  await check('cross-port', 'failRequest', 'http://localhost:8124');
  await check('external', 'continueRequest', 'https://example.org');
  await check('redirect-back', 'failRequest');
});

test('MCP-created pages follow the blank managed session and release closes only its run', async t => {
  const f = await fixture(t);
  f.overrides.set('Target.setDiscoverTargets', (_cmd, reply) => {
    f.targets.set('startup', 'cdp-startup');
    f.publish('Target.targetCreated', { targetInfo: { targetId: 'startup', type: 'page', url: 'about:blank', title: '' } });
    reply({});
  });
  const session = await f.manager.ensureTab({ runId: 'active' });
  let finishNavigation;
  f.overrides.set('Page.navigate', ({ params, sessionId }, reply) => {
    const frameId = sessionId.slice(4);
    finishNavigation = () => {
      f.publish('Page.frameNavigated', { frame: { id: frameId, url: params.url } }, sessionId);
      reply({ frameId });
    };
  });
  const otherTab = f.manager.ensureTab({ runId: 'other', url: 'https://example.org' });
  await f.waitCommand('Page.navigate');
  const observed = [];
  f.manager.subscribe(session.session_id, event => observed.push(event));
  const targetId = 'mcp-page';
  const cdp = 'cdp-' + targetId;
  f.targets.set(targetId, cdp);
  const targetInfo = { targetId, type: 'page', url: 'about:blank', title: '' };
  f.publish('Target.targetCreated', { targetInfo });
  f.publish('Target.targetCreated', { targetInfo });
  try { await f.waitCommand('Fetch.enable', c => c.sessionId === cdp); }
  finally { finishNavigation(); }
  const other = await otherTab;
  await f.waitCommand('Page.startScreencast', c => c.sessionId === cdp);
  f.publish('Page.frameNavigated', { frame: { id: targetId, url: 'https://example.org/managed' } }, cdp);
  f.publish('Page.screencastFrame', { sessionId: 8, data: jpeg, metadata: { deviceWidth: 8, deviceHeight: 6 } }, cdp);
  await f.waitCommand('Page.screencastFrameAck', c => c.sessionId === cdp);
  const current = f.manager.getSession(session.session_id);
  assert.deepEqual([current.target_id, current.run_id, current.url], [targetId, 'active', 'https://example.org/managed']);
  assert.equal(observed.at(-1).data.data_base64, jpeg);
  assert.equal(f.commands.filter(c => c.method === 'Target.attachToTarget' && c.params.targetId === targetId).length, 1);
  assert.equal(f.commands.some(c => c.method === 'Target.attachToTarget' && c.params.targetId === 'startup'), false);
  await f.manager.closeRunSessions('active');
  assert.deepEqual([...f.targets.keys()], ['startup', other.target_id]);
  assert.deepEqual(f.manager.listSessions().map(t => t.session_id), [other.session_id]);
  assert.equal(observed.at(-1).type, 'closed');
  await f.manager.closeRunSessions('active');
});

function mockChrome(t, endpointForLaunch) {
  const spawn = t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = new EventEmitter();
    const host = endpointForLaunch(command, args, options, child);
    child.stderr = new PassThrough();
    child.exitCode = child.signalCode = null;
    child.kill = () => {
      child.signalCode = 'SIGTERM';
      setImmediate(() => { child.stderr.end(); child.emit('close'); });
      return true;
    };
    setImmediate(() => {
      child.stderr.write('Starting Chrome\nDevTools liste');
      child.stderr.write('ning on ws://' + host + '/devtools/browser/owned\r\n');
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return spawn;
}

for (const stalled of ['inherited stderr', 'missing child close', 'unfinished WebSocket handshake']) {
  test('shutdown has a deadline for ' + stalled, async t => {
    const f = await fixture(t, { ignoreClose: true });
    const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
    let child;
    const signals = [];
    const external = stalled === 'unfinished WebSocket handshake';
    if (!external) mockChrome(t, (_cmd, _args, _opts, launched) => { child = launched; return f.host; });
    const manager = external ? f.manager : new BrowserSessionManager({ dataDir: f.root });
    await manager.ensureTab({ runId: 'shutdown' });
    if (child) {
      child.kill = (signal = 'SIGTERM') => {
        signals.push(signal);
        if (stalled === 'inherited stderr' && !child.signalCode) {
          child.signalCode = signal;
          child.stderr.once('close', () => child.emit('close'));
          child.emit('exit', null, signal);
        }
        return true;
      };
    }
    let deadline;
    try {
      await Promise.race([manager.closeAll(), new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Browser shutdown did not finish')), 4000);
      })]);
      if (child) assert.equal(child.stderr.destroyed, true);
      if (stalled === 'missing child close') assert.ok(signals.includes('SIGKILL'));
    } finally {
      clearTimeout(deadline);
      f.peer()?.destroy();
      child?.stderr.destroy();
      child?.emit('close');
      await manager.closeAll();
    }
  });
}

test('concurrent followups allow only the first to claim the preserved tab, profile and subscribers', async t => {
  const f = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  const { followup } = await importSidecar('actions');
  const { handleBrowserRoute } = await importSidecar('browser-routes');
  const spawn = mockChrome(t, () => f.host);
  f.overrides.set('Target.setAutoAttach', (_cmd, _reply, fail) => fail({ code: -32601, message: 'Method unavailable' }));
  const manager = new BrowserSessionManager({ dataDir: f.root });
  try {
    const tab = await manager.ensureTab({ runId: 'old', url: 'https://example.org/app' });
    await manager.takeOver(tab.session_id);
    await manager.closeRunSessions('old', { preserveHumanTakeover: true });
    const events = [];
    manager.subscribe(tab.session_id, ev => events.push(ev));
    const run = { run_id: 'old', cd: f.root, session_id: 'thread', backend: 'codex' };
    const claims = new Map();
    const claim = () => followup(f.root, f.root, run, { action: 'resume', browser: true, browser_session_id: tab.session_id },
      async request => {
        assert.equal(request.browser_session_id, tab.session_id);
        const req = new http.IncomingMessage(new PassThrough());
        req.method = 'POST';
        req.headers['x-agy-bridge-token'] = 'worker';
        req.push(JSON.stringify({ run_id: request.run_id, session_id: request.browser_session_id,
          expected_run_id: request.browser_source_run_id }));
        req.push(null);
        const response = await handleBrowserRoute(req, null, new URL('http://localhost/api/browser/ensure'),
          { controller: manager, bridgeToken: 'worker' });
        claims.set(request.run_id, response.status);
      });
    const [next, competing] = await Promise.all([claim(), claim()]);
    assert.equal(claims.get(next.run_id), 200);
    assert.equal(claims.get(competing.run_id), 409);
    assert.equal(manager.getSession(tab.session_id).run_id, next.run_id);
    await manager.closeRunSessions('old');
    const resumed = await manager.ensureTab({ runId: next.run_id });
    assert.deepEqual([resumed.session_id, resumed.target_id, resumed.url], [tab.session_id, tab.target_id, tab.url]);
    assert.equal(await manager.getBrowserUrl(next.run_id), 'http://' + f.host);
    assert.equal(spawn.mock.callCount(), 1);
    await f.publishFrame(f.targets.get(tab.target_id));
    assert.equal(events.at(-1).type, 'frame');
    await manager.closeRunSessions(next.run_id);
    assert.equal(events.at(-1).type, 'closed');
    assert.equal(f.targets.size, 0);
  } finally { await manager.closeAll(); }
});

test('isolated browser guards an auto-attached page without an opener before resuming it', async t => {
  const f = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  mockChrome(t, () => f.host);
  const lookup = async host => [{ address: host === 'internal.test' ? '192.168.1.3' : '93.184.216.34', family: 4 }];
  const manager = new BrowserSessionManager({ dataDir: f.root, lookup });
  try {
    const tab = await manager.ensureTab({ runId: 'only', url: 'https://example.org/first' });
    assert.deepEqual(f.commands.find(c => c.method === 'Target.setAutoAttach')?.params,
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const targetInfo = { targetId: 'new', type: 'page', url: 'about:blank' };
    const session = 'auto-new';
    f.targets.set(targetInfo.targetId, session);
    let enable;
    f.overrides.set('Fetch.enable', (_cmd, reply) => { enable = reply; });
    f.publish('Target.attachedToTarget', { targetInfo, sessionId: session, waitingForDebugger: true });
    f.publish('Target.targetCreated', { targetInfo });
    await f.waitCommand('Fetch.enable', c => c.sessionId === session);
    assert.ok(!f.commands.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === session));
    enable({});
    await f.waitCommand('Runtime.runIfWaitingForDebugger', c => c.sessionId === session);
    for (const [id, url, action, redirect] of [
      ['first', 'https://internal.test', 'failRequest'], ['public', 'https://public.test', 'continueRequest'],
      ['redirect', 'https://internal.test', 'failRequest', 'public'],
    ]) {
      f.publish('Fetch.requestPaused', { requestId: id, frameId: 'new', resourceType: 'Document',
        request: { url }, redirectedRequestId: redirect }, session);
      await f.waitCommand('Fetch.' + action, c => c.sessionId === session && c.params.requestId === id);
    }
    await f.waitCommand('Page.startScreencast', c => c.sessionId === session);
    await f.publishFrame(session);
    assert.equal(manager.getSession(tab.session_id).target_id, 'new');
    assert.equal(f.commands.filter(c => c.method === 'Fetch.enable' && c.sessionId === session).length, 1);
    f.overrides.set('Fetch.enable', (_cmd, _reply, fail) => fail({ code: -32000, message: 'Interception unavailable' }));
    f.targets.set('failed', 'auto-failed');
    f.publish('Target.attachedToTarget', { targetInfo: { ...targetInfo, targetId: 'failed' },
      sessionId: 'auto-failed', waitingForDebugger: true });
    await f.waitCommand('Target.closeTarget', c => c.params.targetId === 'failed');
    assert.ok(!f.commands.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 'auto-failed'));
  } finally { await manager.closeAll(); }
});

test('racing explicit and automatic CDP attachments leave one guarded session on the page', async t => {
  const f = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  mockChrome(t, () => f.host);
  const manager = new BrowserSessionManager({ dataDir: f.root });
  try {
    const tab = await manager.ensureTab({ runId: 'owned', url: 'https://example.org' });
    const info = { targetId: 'racing', url: 'about:blank', type: 'page' };
    f.targets.set(info.targetId, 'automatic');
    let explicitReply;
    f.overrides.set('Target.attachToTarget', (_cmd, reply) => { explicitReply = reply; });
    const detached = new Set();
    f.overrides.set('Target.detachFromTarget', ({ params }, reply, fail) => {
      if (detached.has(params.sessionId)) return fail({ code: -32001, message: 'Session already detached' });
      detached.add(params.sessionId);
      f.publish('Target.detachedFromTarget', { sessionId: params.sessionId });
      reply({});
    });
    f.publish('Target.targetCreated', { targetInfo: info });
    await f.waitCommand('Target.attachToTarget', c => c.params.targetId === info.targetId);
    for (const [sessionId, waitingForDebugger] of [['automatic', true], ['explicit', false]]) {
      f.publish('Target.attachedToTarget', { targetInfo: info, sessionId, waitingForDebugger });
    }
    explicitReply({ sessionId: 'explicit' });
    await f.waitCommand('Page.startScreencast', c => c.sessionId === 'automatic');
    await f.publishFrame('automatic');
    assert.equal(manager.getSession(tab.session_id).target_id, info.targetId);
    assert.deepEqual([...detached], ['explicit']);
    assert.equal(f.commands.filter(c => c.method === 'Fetch.enable' && c.sessionId === 'explicit').length, 0);
  } finally { await manager.closeAll(); }
});

test('owned Chrome launches once, reads its debug endpoint from stderr and exits on shutdown', async t => {
  const f = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  const env = { ...process.env, CHROME_PATH: 'fixture-chrome' };
  let exited = false;
  const spawn = mockChrome(t, (command, args, options, child) => {
    assert.equal(command, env.CHROME_PATH);
    assert.equal(options.env, env);
    assert.equal(options.windowsHide, true);
    for (const flag of ['--headless=new', '--window-size=1280,800', '--remote-debugging-port=0', '--user-data-dir=' + path.join(f.root, 'browser-profile'),
      '--no-first-run', '--no-default-browser-check']) assert.ok(args.includes(flag), flag);
    child.once('close', () => { exited = true; });
    return f.host;
  });
  const manager = new BrowserSessionManager({ dataDir: f.root, env });
  try {
    assert.equal(spawn.mock.callCount(), 0);
    const [url, tab] = await Promise.all([manager.getBrowserUrl(), manager.ensureTab({})]);
    assert.equal(url, 'http://' + f.host);
    assert.equal(spawn.mock.callCount(), 1);
    assert.ok(f.targets.has(tab.target_id));
    await manager.closeAll();
    assert.equal(f.targets.size, 0);
    assert.equal(exited, true);
    assert.equal(f.commands.filter(c => c.method === 'Browser.close').length, 1);
  } finally {
    await manager.closeAll();
  }
});

test('concurrent owned runs isolate Chrome endpoints and release their processes and profiles independently', async t => {
  const a = await fixture(t);
  const b = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  const persistent = path.join(a.root, 'browser-profile');
  const profiles = [];
  const exited = [];
  const spawn = mockChrome(t, (_command, args, _options, child) => {
    const profile = args.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
    profiles.push(profile);
    child.once('close', () => exited.push(profile));
    return profile === persistent ? a.host : b.host;
  });
  const manager = new BrowserSessionManager({ dataDir: a.root });
  const runB = 'feature/second:run';
  try {
    const [urlA, urlB, tabA, tabB] = await Promise.all([
      manager.getBrowserUrl('first'), manager.getBrowserUrl(runB),
      manager.ensureTab({ runId: 'first' }), manager.ensureTab({ runId: runB }),
    ]);
    assert.deepEqual([urlA, urlB], ['http://' + a.host, 'http://' + b.host]);
    assert.equal(spawn.mock.callCount(), 2);
    assert.deepEqual([...a.targets.keys()], [tabA.target_id]);
    assert.deepEqual([...b.targets.keys()], [tabB.target_id]);
    const temp = profiles.find(profile => profile !== persistent);
    assert.equal(path.dirname(temp), path.join(a.root, 'browser-profiles'));
    assert.match(path.basename(temp), /^feature[\w.-]*-[\da-f-]{36}$/i);
    for (const profile of profiles) {
      await fs.writeFile(path.join(profile, 'Preferences'), 'saved');
    }
    await manager.closeRunSessions('first');
    assert.deepEqual(exited, [persistent]);
    assert.equal(a.targets.size, 0);
    assert.equal(a.commands.filter(c => c.method === 'Browser.close').length, 1);
    assert.equal(b.commands.some(c => c.method === 'Browser.close'), false);
    assert.deepEqual(manager.listSessions().map(tab => tab.session_id), [tabB.session_id]);
    const cdp = b.targets.get(tabB.target_id);
    b.publish('Page.screencastFrame', { sessionId: 1, data: jpeg, metadata: { deviceWidth: 8, deviceHeight: 6 } }, cdp);
    await b.waitCommand('Page.screencastFrameAck', c => c.sessionId === cdp);
    assert.equal(manager.getSession(tabB.session_id).latest_frame.data_base64, jpeg);
    assert.equal(await fs.readFile(path.join(temp, 'Preferences'), 'utf8'), 'saved');

    await Promise.all([manager.ensureTab({ runId: 'next' }), manager.closeRunSessions('next')]);
    assert.equal(profiles[2], persistent);
    await manager.closeRunSessions(runB);
    assert.deepEqual(exited, [persistent, persistent, temp]);
    assert.equal(b.commands.filter(c => c.method === 'Browser.close').length, 1);
    assert.equal(b.targets.size, 0);
    assert.deepEqual(manager.listSessions(), []);
    await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(persistent, 'Preferences'), 'utf8'), 'saved');
  } finally { await manager.closeAll(); }
});

test('owned Chrome removes startup blank pages and follows a navigated target on the published session', async t => {
  const f = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  mockChrome(t, () => f.host);
  f.overrides.set('Target.setDiscoverTargets', (_cmd, reply) => {
    for (const targetId of ['startup-1', 'startup-2']) {
      f.targets.set(targetId, 'cdp-' + targetId);
      f.publish('Target.targetCreated', { targetInfo: { targetId, type: 'page', url: 'about:blank' } });
    }
    reply({});
  });
  const manager = new BrowserSessionManager({ dataDir: f.root });
  try {
    const session = await manager.ensureTab({ runId: 'owned' });
    assert.deepEqual([...f.targets.keys()], [session.target_id]);
    const cast = await f.waitCommand('Page.startScreencast', c => c.sessionId === f.targets.get(session.target_id));
    assert.ok(f.commands.findIndex(c => c.method === 'Target.closeTarget') > f.commands.indexOf(cast));
    const observed = [];
    manager.subscribe(session.session_id, event => observed.push(event));
    const targetId = 'mcp-page';
    const cdp = 'cdp-' + targetId;
    f.targets.set(targetId, cdp);
    const targetInfo = { targetId, type: 'page', url: 'https://example.org/managed', title: 'Managed' };
    await manager.takeOver(session.session_id);
    f.publish('Target.targetCreated', { targetInfo: { ...targetInfo, url: 'about:blank' } });
    await manager.dispatchInput(session.session_id, { type: 'mouseMove' }, 'human');
    await manager.resumeAgent(session.session_id);
    assert.equal(f.commands.some(c => c.method === 'Target.attachToTarget' && c.params.targetId === targetId), false);
    f.publish('Target.targetInfoChanged', { targetInfo });
    f.publish('Target.targetInfoChanged', { targetInfo });
    await f.waitCommand('Page.startScreencast', c => c.sessionId === cdp);
    f.publish('Page.screencastFrame', { sessionId: 1, data: jpeg, metadata: { deviceWidth: 8, deviceHeight: 6 } }, cdp);
    await f.waitCommand('Page.screencastFrameAck', c => c.sessionId === cdp);
    const current = manager.getSession(session.session_id);
    assert.deepEqual([current.target_id, current.url, current.run_id], [targetId, targetInfo.url, 'owned']);
    assert.ok(observed.some(e => e.type === 'state' && e.data.target_id === targetId));
    assert.equal(observed.at(-1).data.data_base64, jpeg);
    assert.equal(f.commands.filter(c => c.method === 'Target.attachToTarget' && c.params.targetId === targetId).length, 1);
  } finally { await manager.closeAll(); }
});

test('navigating off about:blank clears any stale blank screencast frame until the real page renders', async t => {
  const f = await fixture(t);
  try {
    const tab = await f.manager.ensureTab({ runId: 'nav-clear' });
    const cdp = f.targets.get(tab.target_id);
    await f.publishFrame(cdp, 1280, 800);
    assert.ok(f.manager.getSession(tab.session_id).latest_frame);
    const navigated = new Promise(resolve => {
      const off = f.manager.subscribe(tab.session_id, ev => {
        if (ev.type === 'state' && ev.data.url === 'https://example.org/app') {
          off();
          resolve(ev.data);
        }
      });
    });
    f.publish('Page.frameNavigated', { frame: { id: tab.target_id, url: 'https://example.org/app' } }, cdp);
    const navState = await navigated;
    assert.equal(navState.latest_frame, undefined);
    assert.equal(f.manager.getSession(tab.session_id).latest_frame, undefined);
    await f.publishFrame(cdp, 1280, 800);
    assert.equal(f.manager.getSession(tab.session_id).latest_frame.data_base64, jpeg);
  } finally { await f.manager.closeAll(); }
});

test('frame and cursor timestamps advance independently on a frozen clock', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({});
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const offset of [0, 1]) {
    await f.publishFrame(f.targets.get(target_id));
    assert.ok(f.manager.updateCursor(id, { action: 'scroll', x: 1, y: 2, label: '' }).ok);
    const { latest_frame, cursor } = f.manager.getSession(id);
    const expected = new Date(now + offset).toISOString();
    assert.equal(latest_frame.ts, expected);
    assert.equal(cursor.ts, expected);
  }
});

test('main-frame commit clears the previous page after navigate already replied', async t => {
  const f = await fixture(t);
  const m = f.manager;
  const { session_id: id, target_id } = await m.ensureTab({ url: 'https://example.org/first' });
  const cdp = f.targets.get(target_id);
  await f.publishFrame(cdp);
  assert.ok(m.updateCursor(id, { action: 'click', x: 2, y: 3, label: 'First page' }).ok);
  await m.takeOver(id);
  f.overrides.set('Page.navigate', (_, reply) => reply({ frameId: target_id }));
  const url = 'https://example.org/second';
  assert.equal((await m.navigate(id, { action: 'goto', url }, 'human')).session.url, url);

  const states = [];
  m.subscribe(id, event => { if (event.type === 'state') states.push(event.data); });
  f.publish('Page.frameNavigated', { frame: { id: target_id, url } }, cdp);
  await m.dispatchInput(id, { type: 'mouseMove' }, 'human');
  assert.equal(states.at(-1).url, url);
  assert.equal(states.at(-1).latest_frame, undefined);
  assert.equal(Object.hasOwn(states.at(-1), 'cursor'), false);
  assert.equal((await m.resumeAgent(id)).session.cursor, undefined);
});

function openPage(f, targetId, url, openerId) {
  const cdp = 'cdp-' + targetId;
  f.targets.set(targetId, cdp);
  f.publish('Target.targetCreated', { targetInfo: { targetId, type: 'page', url, openerId } });
  return cdp;
}

test('detaching the blank owner during screencast setup preserves its published stream', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({ runId: 'worker' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  await f.publishFrame(f.targets.get(target_id));
  const previousTs = f.manager.getSession(id).latest_frame.ts;
  const events = [];
  let swapped;
  const swappedPromise = new Promise(resolve => { swapped = resolve; });
  f.manager.subscribe(id, event => {
    events.push(event);
    if (event.type === 'state' && event.data.target_id === 'replacement') swapped();
  });
  let start;
  f.overrides.set('Page.startScreencast', (_, reply) => { start = reply; });
  const replacement = openPage(f, 'replacement', 'https://example.org');
  await f.waitCommand('Page.startScreencast', c => c.sessionId === replacement);
  try {
    f.publish('Target.detachedFromTarget', { sessionId: f.targets.get(target_id) });
    f.targets.delete(target_id);
    await f.publishFrame(replacement, 640, 480);
    assert.deepEqual(events, []);
    assert.equal(f.manager.getSession(id).target_id, target_id);
    assert.deepEqual(f.manager.listSessions().map(s => s.target_id), [target_id]);
  } finally { start({}); }
  await swappedPromise;
  await f.publishFrame(replacement, 800, 600);
  assert.deepEqual(f.manager.listSessions().map(s => [s.session_id, s.target_id]), [[id, 'replacement']]);
  assert.equal(events[0].type, 'state');
  assert.equal(events[0].data.target_id, 'replacement');
  assert.ok(events[0].data.latest_frame.ts > previousTs);
  assert.deepEqual(events.filter(e => e.type === 'frame').map(e => e.data.width), [640, 800]);
  assert.equal(events.some(e => e.type === 'closed'), false);
});

test('a detached owner closes its published stream once its replacement fails', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({ runId: 'worker' });
  const events = new EventEmitter();
  f.manager.subscribe(id, event => events.emit(event.type));
  const closed = once(events, 'closed', { signal: AbortSignal.timeout(3000) });
  let attach;
  f.overrides.set('Target.attachToTarget', (_, reply) => { attach = reply; });
  const blocked = openPage(f, 'blocked', 'https://checkout.stripe.com');
  await f.waitCommand('Target.attachToTarget', c => c.params.targetId === 'blocked');
  f.publish('Target.detachedFromTarget', { sessionId: f.targets.get(target_id) });
  f.targets.delete(target_id);
  attach({ sessionId: blocked });
  await closed;
  assert.deepEqual(f.manager.listSessions(), []);
  assert.equal(f.targets.size, 0);
});

test('a popup inherits its non-blank opener stream even with a blank tab in another run', async t => {
  const f = await fixture(t);
  const opener = await f.manager.ensureTab({ runId: 'opener', url: 'https://example.org' });
  const other = await f.manager.ensureTab({ runId: 'other' });
  const events = [];
  f.manager.subscribe(opener.session_id, event => events.push(event));
  const popup = openPage(f, 'popup', 'https://example.org/popup', opener.target_id);
  await f.waitCommand('Page.startScreencast', c => c.sessionId === popup);
  await f.publishFrame(popup);
  const current = f.manager.getSession(opener.session_id);
  assert.deepEqual([current.target_id, current.run_id], ['popup', 'opener']);
  assert.equal(events[0].data.target_id, 'popup');
  assert.equal(events.at(-1).data.data_base64, jpeg);
  assert.deepEqual(f.manager.getSession(other.session_id), other);
});

test('a paused handoff permits human sign-in and resumes the agent after leaving sign-in', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({ url: 'https://example.org' });
  const signIn = 'https://accounts.google.com/';
  const go = (url, actor) => f.manager.navigate(id, { action: 'goto', url }, actor);
  assert.equal((await go(signIn, 'agent')).session.mode, 'paused_handoff');
  const input = { type: 'keyDown', key: 'Tab' };
  assert.equal((await f.manager.dispatchInput(id, input, 'agent')).ok, false);
  assert.equal((await go(signIn, 'agent')).ok, false);
  assert.ok((await f.manager.dispatchInput(id, input, 'human')).ok);
  assert.ok((await go(signIn, 'human')).ok);
  assert.equal((await f.manager.resumeAgent(id)).ok, false);
  assert.equal((await go('https://checkout.stripe.com', 'human')).decision.action, 'payment_blocked');
  assert.equal((await go('http://localhost:9000', 'human')).decision.action, 'blocked_ssrf');
  const cdp = f.targets.get(target_id);
  f.publish('Fetch.requestPaused', { requestId: 'download', frameId: target_id, resourceType: 'Document',
    request: { url: signIn }, responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename=run.exe' }] }, cdp);
  await f.waitCommand('Fetch.failRequest', c => c.params.requestId === 'download');
  const url = 'https://example.org/done';
  f.overrides.set('Page.navigate', (_, reply) => reply({ frameId: target_id }));
  assert.ok((await go(url, 'human')).ok);
  assert.equal((await f.manager.resumeAgent(id)).ok, false);
  f.publish('Page.frameNavigated', { frame: { id: target_id, url } }, cdp);
  await f.publishFrame(cdp);
  assert.equal((await f.manager.resumeAgent(id)).session.mode, 'agent');
  assert.ok((await f.manager.dispatchInput(id, input, 'agent')).ok);
});

test('human input and navigation during paused handoff wait for the owning run to stop', async t => {
  const f = await fixture(t);
  const { handleBrowserRoute } = await importSidecar('browser-routes');
  const { session_id: id } = await f.manager.ensureTab({ runId: 'worker' });
  for (const [route, action, payload] of [
    ['input', 'dispatchInput', { input: { type: 'keyDown', key: 'Tab' } }],
    ['navigate', 'navigate', { action: 'reload' }],
  ]) {
    await f.manager.pauseForHandoff(id, 'Sign in');
    const dispatch = t.mock.method(f.manager, action);
    let finishStop;
    const stopping = new Promise(resolve => { finishStop = resolve; });
    const stops = [];
    const context = {
      controller: f.manager, bridgeToken: 'worker',
      async onTakeoverStop(runId) {
        stops.push([runId, f.manager.getSession(id).mode]);
        await stopping;
      },
    };
    const interact = () => handleBrowserRoute({ method: 'POST', body: { session_id: id, ...payload } }, null,
      new URL('http://localhost/api/browser/' + route), { ...context });
    const requests = [interact(), interact()];
    await new Promise(resolve => setImmediate(resolve));
    const dispatchedWhileStopping = dispatch.mock.callCount();
    finishStop();
    const responses = await Promise.all(requests);
    assert.deepEqual(stops, [['worker', 'human_takeover']], route);
    assert.equal(dispatchedWhileStopping, 0, route);
    assert.deepEqual(responses.map(response => response.status), [200, 200]);
    assert.equal(dispatch.mock.callCount(), 2);
  }
});

test('worker release closes agent tabs while the owned human tab keeps streaming and accepting input', async t => {
  const f = await fixture(t);
  const { BrowserSessionManager } = await import('../dist/core/browser-session.js');
  const { handleBrowserRoute } = await importSidecar('browser-routes');
  mockChrome(t, () => f.host);
  const manager = new BrowserSessionManager({ dataDir: f.root });
  try {
    const { session_id: id, target_id, run_id } = await manager.ensureTab({ runId: 'worker' });
    const cdp = openPage(f, 'visible', 'https://example.org', target_id);
    await f.waitCommand('Page.startScreencast', c => c.sessionId === cdp);
    await f.publishFrame(cdp);
    const events = [];
    manager.subscribe(id, event => events.push(event));
    for (const mode of ['human_takeover', 'paused_handoff']) {
      if (mode === 'human_takeover') await manager.takeOver(id);
      else await manager.pauseForHandoff(id, 'Sign in');
      const req = new http.IncomingMessage(new PassThrough());
      req.method = 'POST';
      req.headers['x-agy-bridge-token'] = 'worker';
      req.push(JSON.stringify({ run_id }));
      req.push(null);
      const response = await handleBrowserRoute(req, null, new URL('http://localhost/api/browser/release'),
        { controller: manager, bridgeToken: 'worker' });
      assert.equal(response.status, 200);
      assert.deepEqual([...f.targets.keys()], ['visible']);
      assert.equal(manager.getSession(id).mode, mode);
      await f.publishFrame(cdp);
      assert.equal(events.at(-1).type, 'frame');
      assert.ok((await manager.dispatchInput(id, { type: 'keyDown', key: 'Tab' }, 'human')).ok);
    }
    assert.equal(events.some(e => e.type === 'closed'), false);
  } finally { await manager.closeAll(); }
  assert.equal(f.targets.size, 0);
});
