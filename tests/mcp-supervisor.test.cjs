const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const test = require('node:test');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-sup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function assertProcessExited(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      return;
    }
  }
  assert.fail(`Expected worker process ${pid} to have exited`);
}

function buildTestWorkerSource({ version, toolName, markerDir, tag, delayMs = 0 }) {
  const markerLit = JSON.stringify(markerDir);
  const verLit = JSON.stringify(version);
  const toolLit = JSON.stringify(toolName);
  const tagLit = JSON.stringify(tag);
  return `
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const markerDir = ${markerLit};
const tag = ${tagLit};
fs.writeFileSync(path.join(markerDir, tag + '.pid'), String(process.pid));

let initParams = null;
let sawInitialized = false;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    initParams = msg.params ?? null;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'fixture-worker', version: ${verLit} },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized') {
    sawInitialized = true;
    fs.writeFileSync(path.join(markerDir, tag + '.init'), JSON.stringify({ initParams, sawInitialized }));
    return;
  }
  if (msg.method === 'notifications/cancelled') {
    fs.writeFileSync(path.join(markerDir, tag + '.cancelled'), String(msg.params?.requestId ?? ''));
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: ${toolLit}, description: 'fixture', inputSchema: { type: 'object' } }] },
    });
    return;
  }
  if (msg.method === 'tools/call') {
    fs.writeFileSync(path.join(markerDir, tag + '.call-started'), String(msg.id));
    if (${delayMs} > 0) {
      await new Promise((r) => setTimeout(r, ${delayMs}));
    }
    const payload = { version: ${verLit}, tool: msg.params?.name };
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: false },
    });
  }
});

rl.once('close', () => {
  fs.writeFileSync(path.join(markerDir, tag + '.closed'), 'stdin_closed');
});
`;
}

function attachJsonRpcClient(stdin, stdout) {
  const rl = createInterface({ input: stdout, crlfDelay: Infinity });
  const pending = new Map();
  const events = [];
  const notifWaiters = [];
  let seq = 0;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const order = ++seq;
    if (msg.id !== undefined && msg.id !== null) {
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve({ msg, order });
      }
      return;
    }
    events.push({ msg, order });
    for (let i = notifWaiters.length - 1; i >= 0; i -= 1) {
      if (notifWaiters[i].method === msg.method) {
        const [{ resolve }] = notifWaiters.splice(i, 1);
        resolve({ msg, order });
      }
    }
  });

  let nextId = 0;
  return {
    rpc(method, params) {
      const id = ++nextId;
      const promise = new Promise((resolve) => pending.set(id, resolve));
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return promise;
    },
    notify(method, params) {
      stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
    },
    waitNotification(method, timeoutMs = 4000) {
      const idx = events.findIndex((e) => e.msg.method === method);
      if (idx >= 0) return Promise.resolve(events.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeoutMs);
        notifWaiters.push({ method, resolve: (entry) => { clearTimeout(timer); resolve(entry); } });
      });
    },
    close() {
      rl.close();
    },
  };
}

test('supervisor hot-swaps live worker code on disk, drains in-flight calls, and terminates child on stdin EOF', async (t) => {
  const root = tempDir(t);
  const markerDir = path.join(root, 'markers');
  const workerPath = path.join(root, 'dist', 'mcp', 'worker.mjs');
  const manifestPath = path.join(root, 'plugin.json');
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(path.dirname(workerPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(workerPath, buildTestWorkerSource({
    version: '1.0.0', toolName: 'v1_tool', markerDir, tag: 'v1', delayMs: 250,
  }));

  const sup = spawn(process.execPath, [path.join(__dirname, '../dist/mcp/server.mjs')], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, AGY_HUB_PLUGIN_ROOT: root },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const supClosed = once(sup, 'close');
  const client = attachJsonRpcClient(sup.stdin, sup.stdout);

  try {
    const init = await client.rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test-host' } });
    assert.equal(init.msg.result.serverInfo.version, '1.0.0');
    assert.equal(init.msg.result.capabilities.tools.listChanged, true);
    client.notify('notifications/initialized');

    const list1 = await client.rpc('tools/list', {});
    assert.deepEqual(list1.msg.result.tools.map((tool) => tool.name), ['v1_tool']);

    await waitForFile(path.join(markerDir, 'v1.pid'));
    const v1Pid = Number(fs.readFileSync(path.join(markerDir, 'v1.pid'), 'utf8'));

    // Start an in-flight tool call on v1 worker and wait until v1 is actively handling it
    const slowCallPromise = client.rpc('tools/call', { name: 'v1_tool', arguments: {} });
    await waitForFile(path.join(markerDir, 'v1.call-started'));

    // Upgrade worker code and manifest on disk while slowCallPromise is in-flight
    const listChangedPromise = client.waitNotification('notifications/tools/list_changed');
    fs.writeFileSync(workerPath, buildTestWorkerSource({
      version: '2.0.0', toolName: 'v2_tool', markerDir, tag: 'v2', delayMs: 0,
    }));
    fs.writeFileSync(manifestPath, JSON.stringify({ version: '2.0.0' }));

    const [slowReply, listChanged] = await Promise.all([slowCallPromise, listChangedPromise]);
    assert.equal(slowReply.msg.result.structuredContent.version, '1.0.0');
    assert.ok(slowReply.order < listChanged.order, 'in-flight v1 call must complete before swap notification');
    assert.equal(listChanged.msg.method, 'notifications/tools/list_changed');

    await assertProcessExited(v1Pid);
    assert.equal(fs.readFileSync(path.join(markerDir, 'v1.closed'), 'utf8'), 'stdin_closed');

    const list2 = await client.rpc('tools/list', {});
    assert.deepEqual(list2.msg.result.tools.map((tool) => tool.name), ['v2_tool']);

    await waitForFile(path.join(markerDir, 'v2.init'));
    const v2Init = JSON.parse(fs.readFileSync(path.join(markerDir, 'v2.init'), 'utf8'));
    assert.equal(v2Init.sawInitialized, true);
    assert.equal(v2Init.initParams.clientInfo.name, 'test-host');

    const v2Pid = Number(fs.readFileSync(path.join(markerDir, 'v2.pid'), 'utf8'));
    sup.stdin.end();
    const [code] = await supClosed;
    assert.equal(code, 0);
    await assertProcessExited(v2Pid);
    assert.equal(fs.readFileSync(path.join(markerDir, 'v2.closed'), 'utf8'), 'stdin_closed');
  } finally {
    client.close();
    if (sup.exitCode === null) {
      sup.stdin.end();
      await supClosed;
    }
  }
});

test('supervisor guards against broken worker fork-bombs, forwards cancellations, and recovers on next valid version', async (t) => {
  const { createMcpSupervisor } = await import('../dist/mcp/supervisor.js');
  const root = tempDir(t);
  const markerDir = path.join(root, 'markers');
  const workerPath = path.join(root, 'dist', 'mcp', 'worker.mjs');
  const manifestPath = path.join(root, 'plugin.json');
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(path.dirname(workerPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ version: '1.0.0' }));
  fs.writeFileSync(workerPath, buildTestWorkerSource({
    version: '1.0.0', toolName: 'v1_tool', markerDir, tag: 'v1', delayMs: 0,
  }));

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sup = createMcpSupervisor({
    stdin, stdout, pluginRoot: root, debounceMs: 30, drainTimeoutMs: 500,
  });
  const listening = sup.listen();
  const client = attachJsonRpcClient(stdin, stdout);

  try {
    const init = await client.rpc('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.msg.result.capabilities.tools.listChanged, true);

    const call1 = await client.rpc('tools/call', { name: 'v1_tool', arguments: {} });
    assert.equal(call1.msg.result.structuredContent.version, '1.0.0');
    client.notify('notifications/cancelled', { requestId: 999 });
    await waitForFile(path.join(markerDir, 'v1.cancelled'));
    assert.equal(fs.readFileSync(path.join(markerDir, 'v1.cancelled'), 'utf8'), '999');

    // Upgrade to broken 2.0.0 worker -> must record lastFailedVersion and return clean JSON-RPC error
    fs.writeFileSync(workerPath, 'throw new Error("broken worker fixture");\n');
    fs.writeFileSync(manifestPath, JSON.stringify({ version: '2.0.0' }));

    const failedCall = await client.rpc('tools/call', { name: 'v1_tool', arguments: {} });
    assert.equal(failedCall.msg.error.code, -32603);
    assert.match(failedCall.msg.error.message, /unavailable|reload failed/i);

    // Subsequent call on same broken 2.0.0 version immediately errors without respawning
    const repeatFailed = await client.rpc('tools/list', {});
    assert.equal(repeatFailed.msg.error.code, -32603);

    // Fix worker and bump to 2.0.1 -> supervisor recovers cleanly
    const listChangedPromise = client.waitNotification('notifications/tools/list_changed');
    fs.writeFileSync(workerPath, buildTestWorkerSource({
      version: '2.0.1', toolName: 'v2_recovered', markerDir, tag: 'v2r', delayMs: 0,
    }));
    fs.writeFileSync(manifestPath, JSON.stringify({ version: '2.0.1' }));

    const recoveredCall = await client.rpc('tools/list', {});
    assert.deepEqual(recoveredCall.msg.result.tools.map((tool) => tool.name), ['v2_recovered']);
    await listChangedPromise;
  } finally {
    client.close();
    stdin.end();
    await listening;
  }
});
