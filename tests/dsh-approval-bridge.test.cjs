const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

async function fixture(t, timeout = 3000) {
  const store = await import('../dist/core/approvals.js');
  const { installApprovalBridge } = await import('../dist/backends/dsh-approval-bridge.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-approval-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const runId = 'test-run';
  const dir = store.approvalDirForRun(dataDir, runId);
  const env = { AGY_HUB_APPROVAL_DIR: dir, AGY_HUB_DATA_DIR: dataDir, AGY_HUB_RUN_ID: runId, AGY_HUB_APPROVAL_TIMEOUT_MS: String(timeout) };
  const listeners = new Map();
  const events = [];
  function install(overrides = {}, sandboxPolicy) {
    installApprovalBridge({ sandboxPolicy, on: (name, fn) => listeners.set(name, fn) }, { ...env, ...overrides }, line => {
      assert.equal(line.trim().split('\n').length, 1);
      events.push(JSON.parse(line));
    });
  }
  install();
  const req = { agent: { session: { id: 'session' } }, toolName: 'pwsh', callId: 'call', reason: 'execute', displayReason: 'Run the build' };
  function record(session, callId, command) {
    listeners.get('session/event')({ id: session }, { type: 'tool/call', data: { callId, arguments: JSON.stringify({ command }) } });
  }
  function decide(overrides = {}, next = () => assert.fail('Unexpected fallback')) {
    return listeners.get('approval/request')({ ...req, ...overrides }, next);
  }
  const emit = (id, type, data) => listeners.get('session/event')({ id }, { type, data });
  return { store, dataDir, runId, dir, install, events, record, decide, emit };
}

test('PTC approvals resolve session-scoped subcalls until dispatch end or tool result', async t => {
  const f = await fixture(t);
  for (const [end, data] of [['tool/ptc-dispatch-end', { subCallId: 'sub' }],
    ['tool/result', { message: { toolCallId: 'sub' } }]]) {
    const start = (session, command) => f.emit(session, 'tool/ptc-dispatch-start',
      { callId: 'parent', subCallId: 'sub', args: { command } });
    start('session', 'npm run build');
    start('other-session', 'npm run test');
    const pending = f.decide({ callId: 'sub', arguments: {} });
    const [req] = f.store.listPendingApprovals(f.dataDir);
    assert.equal(req?.command, 'npm run build');
    f.store.writeApprovalDecision(f.dataDir, f.runId, req.id, 'allowed-once');
    assert.equal(await pending, 'allowed-once');
    f.emit('session', end, data);
    assert.equal(await f.decide({ callId: 'sub' }), 'unavailable');
  }
});

test('shell approvals without a command are unavailable before publishing', async t => {
  const f = await fixture(t, 50);
  for (const toolName of ['pwsh', 'powershell', 'bash', 'sh', 'cmd', 'exec', 'run_command', 'shell']) {
    for (const args of [undefined, {}, '{"cwd":"."}', { command: '  ' }]) {
      assert.equal(await f.decide({ toolName, arguments: args }), 'unavailable', toolName);
    }
  }
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.store.listPendingApprovals(f.dataDir), []);
});

for (const outcome of ['allowed-once', 'rejected']) {
  test('host decision ' + outcome + ' is consumed once and the files are cleaned up', async t => {
    const f = await fixture(t);
    f.record('session', 'call', 'npm run build');
    f.record('other-session', 'call', 'other command');
    const decision = f.decide();
    const [req] = f.store.listPendingApprovals(f.dataDir);
    assert.equal(req.command, 'npm run build');
    assert.equal(req.reason, 'Run the build');
    assert.equal(req.tool_name, 'pwsh');
    assert.equal(req.call_id, 'call');
    assert.equal(req.session_id, 'session');
    assert.equal(req.run_id, f.runId);
    assert.ok(Date.parse(req.expires_at) > Date.parse(req.created_at));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.dir, req.id + '.request.json')).mode & 0o777, 0o600);
    f.store.writeApprovalDecision(f.dataDir, f.runId, req.id, outcome);
    assert.throws(() => f.store.writeApprovalDecision(f.dataDir, f.runId, req.id, 'allowed-once'), /not pending/);
    assert.equal(await decision, outcome);
    assert.deepEqual(f.events, [
      { type: 'approval_requested', approval_id: req.id, tool: 'pwsh', call_id: 'call', reason: req.reason, command: req.command, expires_at: req.expires_at },
      { type: 'approval_decided', approval_id: req.id, tool: 'pwsh', outcome },
    ]);
    // Concurrent decision writers can reuse an empty ticket directory until run cleanup.
    for (const entry of fs.readdirSync(f.dir)) {
      assert.equal(entry, req.id + '.decision.json.lock.d');
      assert.deepEqual(fs.readdirSync(path.join(f.dir, entry)), []);
    }
    f.store.cleanupRunApprovals(f.dataDir, f.runId);
    assert.equal(fs.existsSync(f.dir), false);
  });
}

test('abort cancels, expiry rejects, and both remove the pending request', async t => {
  const f = await fixture(t, 75);
  f.record('session', 'call', 'npm test');
  const controller = new AbortController();
  const aborting = f.decide({ signal: controller.signal });
  const expiring = f.decide();
  controller.abort();
  assert.equal(await aborting, 'cancelled');
  assert.equal(await expiring, 'rejected');
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test('invalid IDs, missing requests, invalid decisions and mismatched directories fail closed', async t => {
  const f = await fixture(t);
  f.record('session', 'call', 'npm test');
  assert.throws(() => f.store.listPendingApprovals(f.dataDir, '../outside'), /Invalid run_id/);
  assert.throws(() => f.store.cleanupRunApprovals(f.dataDir, '..'), /Invalid run_id/);
  for (const id of ['../outside', 'a/bcdefghi', 'short', 'A'.repeat(81)]) {
    assert.throws(() => f.store.writeApprovalDecision(f.dataDir, f.runId, id, 'allowed-once'), /Invalid approval ID/);
  }
  assert.throws(() => f.store.writeApprovalDecision(f.dataDir, f.runId, 'unknown_id', 'allowed-once'), /not pending/);
  const decision = f.decide();
  const [req] = f.store.listPendingApprovals(f.dataDir, f.runId);
  assert.throws(() => f.store.writeApprovalDecision(f.dataDir, f.runId, req.id, 'always'), /Invalid approval decision/);
  fs.writeFileSync(path.join(f.dir, req.id + '.decision.json'), '{"outcome":"always"}');
  assert.equal(await decision, 'unavailable');
  assert.deepEqual(fs.readdirSync(f.dir), []);
  f.install({ AGY_HUB_APPROVAL_DIR: path.join(f.dataDir, 'elsewhere', f.runId) });
  assert.equal(await f.decide(), 'unavailable');
  f.install({ AGY_HUB_RUN_ID: undefined });
  assert.equal(await f.decide({}, async () => 'cancelled'), 'cancelled');
});

test('active approvals retain long commands in the pending UI and stream', async t => {
  const f = await fixture(t);
  for (let i = 0; i <= 64; i++) f.record('session', String(i), 'x'.repeat(2100));
  const first = f.decide({ callId: '0' });
  const second = f.decide({ callId: '64' });
  const [old, recent] = ['0', '64'].map(call => f.store.listPendingApprovals(f.dataDir).find(req => req.call_id === call));
  assert.notEqual(old.id, recent.id);
  for (const request of [old, recent]) {
    assert.equal(request.command, 'x'.repeat(2100));
    assert.equal(f.events.find(e => e.approval_id === request.id).command, request.command);
  }
  f.store.writeApprovalDecision(f.dataDir, f.runId, recent.id, 'allowed-once');
  f.store.writeApprovalDecision(f.dataDir, f.runId, old.id, 'rejected');
  assert.deepEqual(await Promise.all([first, second]), ['rejected', 'allowed-once']);
  const fallback = f.decide({ callId: 'uncached', arguments: { command: 'npm run check' } });
  const [req] = f.store.listPendingApprovals(f.dataDir);
  assert.equal(req.command, 'npm run check');
  f.store.writeApprovalDecision(f.dataDir, f.runId, req.id, 'rejected');
  assert.equal(await fallback, 'rejected');
});

test('approval reasons accept DSH locales, structured display text and the plain fallback', async t => {
  const f = await fixture(t);
  f.record('session', 'call', 'npm test');
  for (const [displayReason, expected] of [[{ en: 'Allow command' }, 'Allow command'],
    ...['title', 'summary', 'message', 'reason', 'text'].map(field => [{ [field]: 'Run build' }, 'Run build']),
    [{ unknown: {} }, 'execute']]) {
    const pending = f.decide({ displayReason });
    const [req] = f.store.listPendingApprovals(f.dataDir);
    f.store.writeApprovalDecision(f.dataDir, f.runId, req.id, 'rejected');
    await pending;
    assert.equal(req.reason, expected);
    assert.equal(f.events.at(-2).reason, expected);
  }
});

test('workspace-write rejects approvals in host temp and active writable grants before publishing', async t => {
  const f = await fixture(t, 50);
  f.install({ DSH_PERMISSION_MODE: 'workspace-write' });
  assert.equal(await f.decide(), 'unavailable');
  assert.deepEqual(f.events, []);
  assert.equal(fs.existsSync(f.dir), false);
  f.install({ DSH_PERMISSION_MODE: 'read-only' }, { resolve: () => ({
    mode: 'workspace-write', workspaceRoot: process.cwd(), additionalWritableRoots: [f.dataDir],
  }) });
  assert.equal(await f.decide(), 'unavailable');
  assert.equal(fs.existsSync(f.dir), false);
});
