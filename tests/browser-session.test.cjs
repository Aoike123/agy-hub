const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const dns = require('node:dns').promises;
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
  const manager = new BrowserSessionManager({
    dataDir: root,
    cdpEndpoint: 'ws://' + host + '/devtools/browser/mock',
    ...(options.lookup ? { lookup: options.lookup } : {}),
    ...(options.requestApproval ? { requestApproval: options.requestApproval } : {}),
  });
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

test('screencast throttles frames and subresources re-check DNS rebinding', async t => {
  const f = await fixture(t);
  const tab = await f.manager.ensureTab({ runId: 'browser-perf' });
  const cast = await f.waitCommand('Page.startScreencast', c => c.sessionId === f.targets.get(tab.target_id));
  assert.deepEqual(cast.params, { format: 'jpeg', quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 2 });

  const { evaluateBrowserNavigationWithDns } = await import('../dist/core/browser-guardrails.js');
  let address = '93.184.216.34';
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address, family: 4 }]);
  const check = resourceType => evaluateBrowserNavigationWithDns('https://assets.example.test/', { resourceType });

  assert.equal((await check('Script')).action, 'allow');
  address = '192.168.1.3';
  assert.equal((await check('Image')).action, 'blocked_ssrf');
  assert.equal((await check('Script')).action, 'blocked_ssrf');
  assert.equal((await check('Document')).action, 'blocked_ssrf');
  assert.equal(lookup.mock.callCount(), 4);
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
  const a = await m.ensureTab({ url: 'https://example.org', sandbox: 'danger-full-access' });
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
  const localBack = await m.navigate(id, { action: 'back' });
  assert.equal(localBack.ok, true);
  assert.equal(localBack.decision.action, 'allow');
});

test('danger-full-access allows file://, data:, loopback and external URLs without Fetch interception', async t => {
  const approvals = [];
  const f = await fixture(t, { requestApproval: async req => { approvals.push(req); return 'rejected'; } });
  const m = f.manager;
  const fileTab = await m.ensureTab({ url: 'file:///D:/project/index.html', sandbox: 'danger-full-access' });
  assert.equal(fileTab.url, 'file:///D:/project/index.html');
  assert.equal(fileTab.mode, 'agent');
  assert.equal(fileTab.sandbox, 'danger-full-access');

  const external = await m.ensureTab({ url: 'https://example.org/', sandbox: 'danger-full-access' });
  const id = external.session_id;
  const session = f.targets.get(external.target_id);
  for (const url of [
    'file:///D:/project/cosmos.html',
    'http://127.0.0.1:8123/app',
    'http://localhost:9000/other',
    'data:text/html;charset=utf-8,<h1>ok</h1>',
    'https://accounts.google.com/',
    'https://checkout.stripe.com/',
  ]) {
    const result = await m.navigate(id, { action: 'goto', url });
    assert.equal(result.ok, true, url);
    assert.equal(result.decision.action, 'allow', url);
    assert.equal(result.session.mode, 'agent', url);
    assert.equal(result.session.url, url, url);
  }

  f.publish('Fetch.requestPaused', { requestId: 'pass', frameId: external.target_id, resourceType: 'Document',
    request: { url: 'http://192.168.0.1/' } }, session);
  await f.waitCommand('Fetch.continueRequest', c => c.params.requestId === 'pass');

  const navCount = f.commands.filter(c => c.method === 'Page.navigate').length;
  assert.equal((await m.navigate(id, { action: 'goto', url: '   ' })).ok, false);
  assert.equal(f.commands.filter(c => c.method === 'Page.navigate').length, navCount);

  f.publish('Page.frameStartedLoading', { frameId: external.target_id }, session);
  await f.publishFrame(session);
  assert.equal(m.getSession(id).loading, true);
  f.publish('Page.frameNavigated', { frame: { id: external.target_id, url: 'about:blank' } }, session);
  await f.publishFrame(session);
  assert.equal(m.getSession(id).loading, false);

  assert.equal(approvals.length, 0);
  for (const forbidden of ['Fetch.enable', 'Target.setAutoAttach', 'Browser.setDownloadBehavior']) {
    assert.equal(f.commands.some(c => c.method === forbidden), false, forbidden);
  }
});

test('workspace-write stops and asks for file://, loopback, private IP, payment, and dangerous downloads without silent blocks', async t => {
  const seen = [];
  const nextOutcome = new Map();
  let holdLoopback;
  const f = await fixture(t, {
    lookup: async host => [{ address: host === 'internal.test' ? '192.168.1.3' : '93.184.216.34', family: 4 }],
    requestApproval: async req => {
      seen.push(req);
      if (req.target.includes('8123') && holdLoopback) return await holdLoopback;
      return nextOutcome.get(req.target) ?? 'rejected';
    },
  });
  const m = f.manager;
  const tab = await m.ensureTab({ runId: 'ws-run', url: 'https://example.org/', sandbox: 'workspace-write' });
  const id = tab.session_id;
  const session = f.targets.get(tab.target_id);
  assert.ok(f.commands.some(c => c.method === 'Fetch.enable' && c.sessionId === session));

  async function pauseReq(requestId, url, expectedAction, extra = {}) {
    f.publish('Fetch.requestPaused', { requestId, frameId: tab.target_id, resourceType: 'Document',
      request: { url }, ...extra }, session);
    await f.waitCommand('Fetch.' + expectedAction, c => c.sessionId === session && c.params.requestId === requestId);
  }

  // Public HTTPS and non-document data:/blob: subresources pass without approval.
  await pauseReq('pub', 'https://example.org/docs', 'continueRequest');
  await pauseReq('img-data', 'data:image/png;base64,AA==', 'continueRequest', { resourceType: 'Image' });
  await pauseReq('blob-sub', 'blob:https://example.org/asset', 'continueRequest', { resourceType: 'Script' });
  assert.equal(seen.length, 0);

  // Visiting https://example.org/ does NOT lock out subsequent localhost/file://; instead it stops and asks.
  let resolveLoopback;
  holdLoopback = new Promise(r => { resolveLoopback = r; });
  f.publish('Fetch.requestPaused', { requestId: 'lb-1', frameId: tab.target_id, resourceType: 'Document',
    request: { url: 'http://127.0.0.1:8123/index.html' } }, session);
  f.publish('Fetch.requestPaused', { requestId: 'lb-2', frameId: tab.target_id, resourceType: 'Script',
    request: { url: 'http://localhost:8123/main.js' } }, session);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolName, 'browser_navigation');
  assert.equal(seen[0].reasonCode, 'loopback');
  assert.equal(f.commands.some(c => c.method.startsWith('Fetch.') && (c.params?.requestId === 'lb-1' || c.params?.requestId === 'lb-2')), false);
  resolveLoopback('allowed-once');
  holdLoopback = undefined;
  await f.waitCommand('Fetch.continueRequest', c => c.params.requestId === 'lb-1');
  await f.waitCommand('Fetch.continueRequest', c => c.params.requestId === 'lb-2');
  // Sibling path on granted loopback port passes without re-asking.
  await pauseReq('lb-3', 'http://localhost:8123/style.css', 'continueRequest', { resourceType: 'Stylesheet' });
  assert.equal(seen.length, 1);

  // file:// asks, and approving grants sibling files in the same directory.
  nextOutcome.set('file:///D:/project/cosmos.html', 'allowed-once');
  const fileNav = await m.navigate(id, { action: 'goto', url: 'file:///D:/project/cosmos.html' });
  assert.equal(fileNav.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].reasonCode, 'file');
  await pauseReq('file-sibling', 'file:///D:/project/app.js', 'continueRequest', { resourceType: 'Script' });
  assert.equal(seen.length, 2);

  // Rejected private IP / internal DNS / payment / dangerous download fail ONLY after user rejection.
  await pauseReq('priv-ip', 'http://192.168.0.1/', 'failRequest');
  // Subsequent request to already-rejected scope fails immediately without prompting again.
  await pauseReq('priv-ip-repeat', 'http://192.168.0.1/again', 'failRequest');
  await pauseReq('priv-dns', 'https://internal.test/', 'failRequest');
  await pauseReq('pay', 'https://checkout.stripe.com/', 'failRequest');
  await pauseReq('dl-reject', 'https://example.org/export', 'failRequest', {
    responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename=run.exe' }],
  });
  assert.equal(seen.length, 6);
  assert.equal(seen.at(-1).toolName, 'browser_download');
  assert.equal(seen.at(-1).reasonCode, 'download');

  // Approving dangerous download continues the response.
  nextOutcome.set('tool.exe', 'allowed-once');
  await pauseReq('dl-allow', 'https://example.org/export', 'continueRequest', {
    responseHeaders: [{ name: 'Content-Disposition', value: 'attachment; filename=tool.exe' }],
  });
  assert.equal(seen.length, 7);

  // Sign-in host still triggers explicit paused_handoff banner (never silent).
  const sso = await m.navigate(id, { action: 'goto', url: 'https://accounts.google.com/' });
  assert.equal(sso.ok, false);
  assert.equal(sso.decision.action, 'sign_in_handoff');
  assert.equal(m.getSession(id).mode, 'paused_handoff');
});

test('workspace-write file-based approval integrates with listPendingApprovals and writeApprovalDecision', async t => {
  const f = await fixture(t);
  const { listPendingApprovals, readApprovalOutcome, writeApprovalDecision } = await import('../dist/core/approvals.js');
  const tab = await f.manager.ensureTab({ runId: 'live-approval', url: 'https://example.org/', sandbox: 'workspace-write' });
  const session = f.targets.get(tab.target_id);

  f.publish('Fetch.requestPaused', { requestId: 'file-req', frameId: tab.target_id, resourceType: 'Document',
    request: { url: 'file:///D:/cosmos/index.html' } }, session);

  let pending = [];
  for (let i = 0; i < 40; i++) {
    pending = listPendingApprovals(f.root, 'live-approval');
    if (pending.length) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(pending.length, 1);
  assert.equal(pending[0].tool_name, 'browser_navigation');
  assert.equal(pending[0].reason_code, 'file');
  assert.equal(pending[0].expires_at, undefined);
  assert.equal(pending[0].command, 'file:///D:/cosmos/index.html');

  writeApprovalDecision(f.root, 'live-approval', pending[0].id, 'allowed-once');
  await f.waitCommand('Fetch.continueRequest', c => c.sessionId === session && c.params.requestId === 'file-req');
  assert.deepEqual(listPendingApprovals(f.root, 'live-approval'), []);
  const outcome = readApprovalOutcome(f.root, 'live-approval', pending[0].id);
  assert.equal(outcome?.outcome, 'allowed-once');
  assert.equal(outcome?.command, 'file:///D:/cosmos/index.html');
});

test('closing a tab aborts pending browser approvals and switching sandbox toggles Fetch interception', async t => {
  let aborted = false;
  let startedResolve;
  const started = new Promise(r => { startedResolve = r; });
  const f = await fixture(t, {
    requestApproval: req => new Promise(resolve => {
      startedResolve();
      req.signal.addEventListener('abort', () => { aborted = true; resolve('cancelled'); }, { once: true });
    }),
  });
  const tab = await f.manager.ensureTab({ runId: 'abort-run', url: 'https://example.org/', sandbox: 'workspace-write' });
  const session = f.targets.get(tab.target_id);
  const navPromise = f.manager.navigate(tab.session_id, { action: 'goto', url: 'file:///D:/blocked.html' });
  await started;
  await f.manager.closeRunSessions('abort-run');
  const navResult = await navPromise;
  assert.equal(navResult.ok, false);
  assert.equal(aborted, true);

  const tab2 = await f.manager.ensureTab({ runId: 'switch-1', url: 'https://example.org/', sandbox: 'workspace-write' });
  const cdp2 = f.targets.get(tab2.target_id);
  const beforeDisable = f.commands.filter(c => c.method === 'Fetch.disable' && c.sessionId === cdp2).length;
  const movedFull = await f.manager.transferSessionOwnership(tab2.session_id, 'switch-2', 'switch-1', 'danger-full-access');
  assert.equal(movedFull.sandbox, 'danger-full-access');
  assert.equal(f.commands.filter(c => c.method === 'Fetch.disable' && c.sessionId === cdp2).length, beforeDisable + 1);

  const beforeReEnable = f.commands.filter(c => c.method === 'Fetch.enable' && c.sessionId === cdp2).length;
  const movedWrite = await f.manager.transferSessionOwnership(tab2.session_id, 'switch-3', 'switch-2', 'workspace-write');
  assert.equal(movedWrite.sandbox, 'workspace-write');
  assert.equal(f.commands.filter(c => c.method === 'Fetch.enable' && c.sessionId === cdp2).length, beforeReEnable + 1);
});

test('browser-routes forwards sandbox on /api/browser/ensure and rejects invalid sandbox with 400', async () => {
  const { handleBrowserRoute } = await importSidecar('browser-routes');
  const calls = [];
  const controller = {
    async getBrowserUrl(runId, sandbox) { calls.push(['getBrowserUrl', runId, sandbox]); return 'http://127.0.0.1:9222'; },
    async ensureTab(opts) { calls.push(['ensureTab', opts]); return { session_id: 's1', run_id: opts.runId, sandbox: opts.sandbox }; },
    async transferSessionOwnership(id, runId, expected, sandbox) {
      calls.push(['transfer', id, runId, expected, sandbox]);
      return { session_id: id, run_id: runId, sandbox };
    },
  };
  const makeReq = body => {
    const req = new http.IncomingMessage(new PassThrough());
    req.method = 'POST';
    req.headers['x-agy-bridge-token'] = 'tok';
    req.push(JSON.stringify(body));
    req.push(null);
    return req;
  };
  const bad = await handleBrowserRoute(makeReq({ run_id: 'r1', sandbox: 'bad-mode' }), null,
    new URL('http://localhost/api/browser/ensure'), { controller, bridgeToken: 'tok' });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).error, 'invalid_sandbox');

  const ok = await handleBrowserRoute(makeReq({ run_id: 'r1', sandbox: 'danger-full-access' }), null,
    new URL('http://localhost/api/browser/ensure'), { controller, bridgeToken: 'tok' });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls, [
    ['getBrowserUrl', 'r1', 'danger-full-access'],
    ['ensureTab', { runId: 'r1', sandbox: 'danger-full-access' }],
  ]);

  const tx = await handleBrowserRoute(makeReq({ run_id: 'r2', session_id: 's1', expected_run_id: 'r1', sandbox: 'workspace-write' }), null,
    new URL('http://localhost/api/browser/ensure'), { controller, bridgeToken: 'tok' });
  assert.equal(tx.status, 200);
  assert.deepEqual(calls.slice(2), [
    ['transfer', 's1', 'r2', 'r1', 'workspace-write'],
    ['getBrowserUrl', 'r2', 'workspace-write'],
  ]);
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
  try { await f.waitCommand('Page.enable', c => c.sessionId === cdp); }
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
  f.overrides.set('Page.startScreencast', ({ sessionId }, reply, fail) => {
    if (sessionId === 'cdp-failed') return fail({ code: -32000, message: 'Screencast unavailable' });
    reply({});
  });
  let attach;
  f.overrides.set('Target.attachToTarget', (_, reply) => { attach = reply; });
  const failed = openPage(f, 'failed', 'https://example.org/failed');
  await f.waitCommand('Target.attachToTarget', c => c.params.targetId === 'failed');
  f.publish('Target.detachedFromTarget', { sessionId: f.targets.get(target_id) });
  f.targets.delete(target_id);
  attach({ sessionId: failed });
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

test('a paused handoff permits human control including local URLs and resumes the agent', async t => {
  const f = await fixture(t);
  const { session_id: id, target_id } = await f.manager.ensureTab({ url: 'https://example.org' });
  const go = (url, actor) => f.manager.navigate(id, { action: 'goto', url }, actor);
  assert.equal((await f.manager.pauseForHandoff(id, 'Sign in')).session.mode, 'paused_handoff');
  const input = { type: 'keyDown', key: 'Tab' };
  assert.equal((await f.manager.dispatchInput(id, input, 'agent')).ok, false);
  assert.equal((await go('https://example.org/blocked', 'agent')).ok, false);
  assert.ok((await f.manager.dispatchInput(id, input, 'human')).ok);
  for (const url of ['https://accounts.google.com/', 'http://localhost:9000', 'file:///D:/project/index.html']) {
    assert.ok((await go(url, 'human')).ok, url);
  }
  const url = 'https://example.org/done';
  const cdp = f.targets.get(target_id);
  f.overrides.set('Page.navigate', (_, reply) => reply({ frameId: target_id }));
  assert.ok((await go(url, 'human')).ok);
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
