const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { before, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

let steer, installStreamTap, dshAdapter;
before(async () => {
  // Test the checkout directly on Node with TS support. Older Node uses the normal build.
  const useSource = registerHooks && process.features.typescript;
  const hooks = useSource && registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && specifier.endsWith('.js')) {
        return next(specifier.slice(0, -3) + '.ts', context);
      }
      return next(specifier, context);
    },
  });
  const base = useSource ? '../src' : '../dist';
  const ext = useSource ? 'ts' : 'js';
  try {
    steer = await import(`${base}/core/steer.${ext}`);
    ({ installStreamTap } = await import(`${base}/backends/dsh-stream-tap.${ext}`));
    ({ dshAdapter } = await import(`${base}/backends/dsh.${ext}`));
  } finally {
    if (hooks) hooks.deregister();
  }
});

function dataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-steer-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function openTap(t, dir, agents) {
  const bus = new EventEmitter();
  const events = [];
  const stop = installStreamTap({
    on(name, handler) {
      bus.on(name, handler);
      return () => bus.off(name, handler);
    },
    get: name => name === 'agents' ? agents : undefined,
  }, line => events.push(JSON.parse(line)), { AGY_HUB_STEER_DIR: dir });
  t.after(stop);
  return { bus, events, stop };
}

test('enqueue and acknowledge a steer message, including an ack published before waiting', async t => {
  const data = dataDir(t);
  for (const early of [false, true]) {
    const { id, dir, filePath } = steer.enqueueSteerMessage(data, 'run-1', { text: 'hello' });
    assert.equal(dir, join(data, 'steer', 'run-1'));
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), { id, text: 'hello' });
    const ack = { ok: true, injected_at: new Date().toISOString() };
    const ackPath = join(dir, id + '.ack.json');
    if (early) writeFileSync(ackPath, JSON.stringify(ack));
    const waiting = steer.waitForSteerAck(dir, id);
    if (!early) writeFileSync(ackPath, JSON.stringify(ack));
    assert.deepEqual(await waiting, ack);
    assert.equal(existsSync(ackPath), false);
  }
  steer.cleanupRunSteerDir(data, 'run-1');
  assert.equal(existsSync(join(data, 'steer', 'run-1')), false);
});

test('timeout removes only the unconsumed request', async t => {
  const data = dataDir(t);
  const request = steer.enqueueSteerMessage(data, 'run', { text: 'first' });
  const other = steer.enqueueSteerMessage(data, 'run', { text: 'second' });
  assert.deepEqual(await steer.waitForSteerAck(request.dir, request.id, 30), { ok: false, error: 'steer_timeout' });
  assert.equal(existsSync(request.filePath), false);
  assert.equal(existsSync(other.filePath), true);
});

test('run and message IDs cannot traverse out of their directory', t => {
  const data = dataDir(t);
  for (const id of ['', '.', '..', '../outside', '..\\outside', '/absolute']) {
    assert.throws(() => steer.steerDirForRun(data, id));
    assert.throws(() => steer.enqueueSteerMessage(data, 'run', { id, text: 'hello' }));
    assert.throws(() => steer.waitForSteerAck(data, id));
  }
});

for (const event of ['agent/status', 'agent/assistant-stream']) {
  test(`tap holds a request until a root agent is captured from ${event}`, async t => {
    const data = dataDir(t);
    const dir = steer.steerDirForRun(data, 'run');
    const { bus, events } = openTap(t, dir);
    const request = steer.enqueueSteerMessage(data, 'run', { text: 'Please check again' });
    const childMessages = [];
    const child = { session: { header: { origin: 'subagent' } }, steer: msg => childMessages.push(msg) };
    bus.emit('agent/status', { agent: child });
    bus.emit('agent/assistant-stream', { agent: child, frame: { type: 'start' } });
    await delay(250);
    assert.equal(existsSync(request.filePath), true);
    assert.deepEqual(childMessages, []);
    assert.deepEqual(events, []);

    const messages = [];
    const root = { session: { id: 'root' }, steer: msg => messages.push(msg) };
    bus.emit(event, { agent: root });
    const ack = await steer.waitForSteerAck(dir, request.id);
    assert.equal(ack.ok, true);
    assert.ok(Number.isFinite(Date.parse(ack.injected_at)));
    assert.equal(existsSync(request.filePath), false);
    assert.equal(existsSync(join(dir, request.id + '.ack.json')), false);
    // Replay the same ID through both the watcher and the poll.
    steer.enqueueSteerMessage(data, 'run', { id: request.id, text: 'duplicate' });
    await delay(250);
    assert.equal(messages.length, 1);
    const [msg] = messages;
    assert.match(msg.id, /^[0-9a-f-]{36}$/i);
    assert.notEqual(msg.id, request.id);
    assert.equal(msg.role, 'user');
    assert.deepEqual(msg.source, { kind: 'user' });
    assert.deepEqual(msg.content, [{ type: 'text', text: 'Please check again' }]);
    for (const part of [msg, msg.source, msg.content, msg.content[0]]) assert.ok(Object.isFrozen(part));
    assert.deepEqual(events, [{ type: 'steer_injected', id: request.id, text: 'Please check again' }]);
  });
}

test('tap discovers a registry root, reports injection errors, and stops on disposal', async t => {
  const data = dataDir(t);
  const dir = steer.steerDirForRun(data, 'run');
  const agents = [];
  const { events, stop } = openTap(t, dir, { list: () => agents });
  const request = steer.enqueueSteerMessage(data, 'run', { text: '', images: ['/tmp/photo.png'] });
  const messages = [];
  agents.push({ session: { header: { origin: 'subagent' } }, steer() { throw Error('unexpected child'); } }, {
    steer(msg) {
      if (msg.content[0].text === 'fail') throw Error('inbox closed');
      messages.push(msg);
    },
  });
  assert.equal((await steer.waitForSteerAck(dir, request.id)).ok, true);
  assert.equal(messages[0].content[0].text, 'Attached images:\n/tmp/photo.png');
  assert.equal(events[0].text, messages[0].content[0].text);
  const failed = steer.enqueueSteerMessage(data, 'run', { text: 'fail' });
  assert.deepEqual(await steer.waitForSteerAck(dir, failed.id), { ok: false, error: 'inbox closed' });
  assert.equal(existsSync(failed.filePath), false);
  assert.equal(events.length, 1);
  stop();
  const late = steer.enqueueSteerMessage(data, 'run', { text: 'late' });
  assert.deepEqual(await steer.waitForSteerAck(dir, late.id, 250), { ok: false, error: 'steer_timeout' });
  assert.equal(messages.length, 1);
});

test('DSH configures a per-run steer inbox independently of approval policy', t => {
  const data = dataDir(t);
  const options = {
    dataDir: data, gateway: { id: 'test', protocol: 'openai-completions', base_url: 'http://localhost' },
    sandbox: 'read-only', baseEnv: { AGY_HUB_STEER_DIR: 'inherited', AGY_HUB_RUN_ID: 'inherited' },
  };
  for (const approvalPolicy of ['ask', 'never']) {
    const { env } = dshAdapter.prepareIsolation({ ...options, runId: 'run-1', approvalPolicy });
    assert.equal(env.AGY_HUB_STEER_DIR, steer.steerDirForRun(data, 'run-1'));
    assert.equal(env.AGY_HUB_RUN_ID, 'run-1');
    assert.equal(Boolean(env.AGY_HUB_APPROVAL_DIR), approvalPolicy === 'ask');
  }
  const { env } = dshAdapter.prepareIsolation(options);
  assert.equal(env.AGY_HUB_STEER_DIR, undefined);
  assert.equal(env.AGY_HUB_RUN_ID, undefined);
});

test('DSH normalizes steer_injected as a status event', () => {
  const line = JSON.stringify({ type: 'steer_injected', id: 'note-1', text: 'Change direction' });
  const parsed = dshAdapter.parseStreamLine(line, {});
  assert.deepEqual(parsed.events, [{
    kind: 'status', title: 'User message injected', text: 'Change direction', raw_type: 'steer_injected',
  }]);
  assert.deepEqual(parsed.finalMessages, []);
  assert.deepEqual(parsed.errors, []);
});
