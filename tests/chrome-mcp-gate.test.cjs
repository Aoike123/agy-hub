const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const test = require('node:test');

test('chrome-mcp-gate holds tool results until browser approval is decided, re-issues approved navigations, and blocks workarounds on rejection', async t => {
  const { listPendingApprovals, requestRunApproval, writeApprovalDecision } = await import('../dist/core/approvals.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gate-test-'));
  const childScript = path.join(root, 'fake-chrome-mcp.cjs');
  fs.writeFileSync(childScript, `
    const readline = require('node:readline');
    let navCalls = 0;
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
        return;
      }
      if (msg.method === 'tools/call') {
        if (msg.params?.name === 'navigate_page') {
          navCalls += 1;
          const failFirst = msg.params?.arguments?.url === 'file:///D:/a.html' && navCalls === 1;
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: failFirst
              ? { isError: true, content: [{ type: 'text', text: 'Navigation timeout of 10000 ms exceeded' }] }
              : { content: [{ type: 'text', text: 'Navigated to ' + msg.params?.arguments?.url }] },
          }) + '\\n');
          return;
        }
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'pages: []' }] },
        }) + '\\n');
      }
    });
  `);

  const runId = 'gate-run-1';
  const gatePath = path.join(__dirname, '../dist/backends/chrome-mcp-gate.js');
  const gate = spawn(process.execPath, [gatePath, process.execPath, childScript], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, AGY_HUB_DATA_DIR: root, AGY_HUB_RUN_ID: runId },
    windowsHide: true,
  });

  const responses = new Map();
  const waiters = new Map();
  const rl = readline.createInterface({ input: gate.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      responses.set(msg.id, msg);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });

  t.after(async () => {
    rl.close();
    if (!gate.killed) gate.kill();
    await new Promise(resolve => gate.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const call = (id, method, params) => {
    const p = new Promise((resolve, reject) => {
      if (responses.has(id)) return resolve(responses.get(id));
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error('Timed out waiting for response id ' + id));
      }, 5000);
      waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
    });
    gate.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return p;
  };

  // (a) No pending approvals -> immediate passthrough.
  const init = await call(1, 'initialize', {});
  assert.equal(init.result.protocolVersion, '2024-11-05');
  const list = await call(2, 'tools/call', { name: 'list_pages', arguments: {} });
  assert.equal(list.result.content[0].text, 'pages: []');

  // (b) Pending browser approval holds navigate_page result, then re-issues once upon allow.
  const abortB = new AbortController();
  t.after(() => abortB.abort());
  const approvalPromiseB = requestRunApproval({
    dataDir: root,
    runId,
    sessionId: 'bs-1',
    toolName: 'browser_navigation',
    reason: 'Local file access requires confirmation.',
    reasonCode: 'file',
    command: 'file:///D:/a.html',
    timeoutMs: 0,
    signal: abortB.signal,
  });

  let pending = [];
  for (let i = 0; i < 40; i++) {
    pending = listPendingApprovals(root, runId);
    if (pending.length) break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(pending.length, 1);

  const navAllowedPromise = call(3, 'tools/call', {
    name: 'navigate_page',
    arguments: { url: 'file:///D:/a.html' },
  });
  await new Promise(r => setTimeout(r, 600));
  assert.equal(responses.has(3), false, 'response must be held while browser approval is pending');

  writeApprovalDecision(root, runId, pending[0].id, 'allowed-once');
  assert.equal(await approvalPromiseB, 'allowed-once');
  const navAllowed = await navAllowedPromise;
  assert.ok(!navAllowed.result.isError);
  assert.match(navAllowed.result.content[0].text, /User approved browser access to file:\/\/\/D:\/a\.html/);
  assert.equal(navAllowed.result.content[1].text, 'Navigated to file:///D:/a.html');

  // (c) Rejection replaces tool output with isError guidance not to work around.
  const abortC = new AbortController();
  t.after(() => abortC.abort());
  const approvalPromiseC = requestRunApproval({
    dataDir: root,
    runId,
    sessionId: 'bs-1',
    toolName: 'browser_navigation',
    reason: 'Localhost access requires confirmation.',
    reasonCode: 'loopback',
    command: 'http://127.0.0.1:9000/',
    timeoutMs: 0,
    signal: abortC.signal,
  });
  let pendingC = [];
  for (let i = 0; i < 40; i++) {
    pendingC = listPendingApprovals(root, runId);
    if (pendingC.length) break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(pendingC.length, 1);

  const navRejectedPromise = call(4, 'tools/call', {
    name: 'navigate_page',
    arguments: { url: 'http://127.0.0.1:9000/' },
  });
  await new Promise(r => setTimeout(r, 400));
  assert.equal(responses.has(4), false);

  writeApprovalDecision(root, runId, pendingC[0].id, 'rejected');
  assert.equal(await approvalPromiseC, 'rejected');
  const navRejected = await navRejectedPromise;
  assert.equal(navRejected.result.isError, true);
  assert.match(navRejected.result.content[0].text, /not approved/i);
  assert.match(navRejected.result.content[0].text, /Do not try to work around/i);
});

test('chrome-mcp-gate injects initialize instructions, filters tools/list, and blocks disabled tools/call without AGY_HUB_RUN_ID', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gate-proj-'));
  const childScript = path.join(root, 'fake-chrome-mcp.cjs');
  const childCalls = [];
  fs.writeFileSync(childScript, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
        return;
      }
      if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'navigate_page' }, { name: 'take_screenshot' }, { name: 'take_snapshot' }] },
        }) + '\\n');
        return;
      }
      if (msg.method === 'tools/call') {
        fs.appendFileSync(${JSON.stringify(path.join(root, 'called.log'))}, msg.params?.name + '\\n');
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'ok:' + msg.params?.name }] },
        }) + '\\n');
      }
    });
  `);

  const gatePath = path.join(__dirname, '../dist/backends/chrome-mcp-gate.js');
  const gate = spawn(process.execPath, [gatePath, process.execPath, childScript], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      AGY_HUB_DATA_DIR: '',
      AGY_HUB_RUN_ID: '',
      AGY_HUB_CHROME_INSTRUCTIONS: 'Use mcp__chrome__* tools.',
      AGY_HUB_CHROME_DISABLED_TOOLS: 'take_screenshot',
    },
    windowsHide: true,
  });

  const responses = new Map();
  const waiters = new Map();
  const rl = readline.createInterface({ input: gate.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      responses.set(msg.id, msg);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });

  t.after(async () => {
    rl.close();
    if (!gate.killed) gate.kill();
    await new Promise(resolve => gate.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const call = (id, method, params) => {
    const p = new Promise((resolve, reject) => {
      if (responses.has(id)) return resolve(responses.get(id));
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error('Timed out waiting for response id ' + id));
      }, 5000);
      waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
    });
    gate.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return p;
  };

  const init = await call(1, 'initialize', {});
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.instructions, 'Use mcp__chrome__* tools.');

  const list = await call(2, 'tools/list', {});
  assert.deepEqual(list.result.tools.map(t => t.name), ['navigate_page', 'take_snapshot']);

  const blocked = await call(3, 'tools/call', { name: 'take_screenshot', arguments: {} });
  assert.equal(blocked.result.isError, true);
  assert.match(blocked.result.content[0].text, /disabled for this run/i);

  const allowed = await call(4, 'tools/call', { name: 'take_snapshot', arguments: {} });
  assert.equal(allowed.result.content[0].text, 'ok:take_snapshot');
  assert.equal(fs.readFileSync(path.join(root, 'called.log'), 'utf8').trim(), 'take_snapshot');
});

test('chrome-mcp-gate isolates concurrent read-only list_pages from pending navigate_page browser approval', async t => {
  const { requestRunApproval, writeApprovalDecision, listPendingApprovals } = await import('../dist/core/approvals.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gate-concurrent-'));
  const childScript = path.join(root, 'fake-chrome-mcp.cjs');
  fs.writeFileSync(childScript, `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
        return;
      }
      if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'navigate_page' }, { name: 'list_pages' }, { name: 'take_screenshot' }] } }) + '\\n');
        return;
      }
      if (msg.method === 'tools/call') {
        if (msg.params?.name === 'list_pages') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pages: []' }] } }) + '\\n');
          return;
        }
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'nav-ok' }] } }) + '\\n');
        }, 40);
      }
    });
  `);

  const runId = 'gate-conc-1';
  const gatePath = path.join(__dirname, '../dist/backends/chrome-mcp-gate.js');
  const gate = spawn(process.execPath, [gatePath, process.execPath, childScript], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      AGY_HUB_DATA_DIR: root,
      AGY_HUB_RUN_ID: runId,
      AGY_HUB_CHROME_INSTRUCTIONS: 'Projected instructions',
      AGY_HUB_CHROME_DISABLED_TOOLS: 'take_screenshot',
    },
    windowsHide: true,
  });

  const responses = new Map();
  const waiters = new Map();
  const rl = readline.createInterface({ input: gate.stdout, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      responses.set(msg.id, msg);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });

  t.after(async () => {
    rl.close();
    if (!gate.killed) gate.kill();
    await new Promise(resolve => gate.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const call = (id, method, params) => {
    const p = new Promise((resolve, reject) => {
      if (responses.has(id)) return resolve(responses.get(id));
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error('Timed out waiting for response id ' + id));
      }, 5000);
      waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
    });
    gate.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return p;
  };

  assert.equal((await call(1, 'initialize', {})).result.instructions, 'Projected instructions');
  assert.deepEqual((await call(2, 'tools/list', {})).result.tools.map(t => t.name), ['navigate_page', 'list_pages']);

  const abort = new AbortController();
  t.after(() => abort.abort());
  const approvalPromise = requestRunApproval({
    dataDir: root, runId, sessionId: 'bs-c', toolName: 'browser_navigation',
    reason: 'Localhost', reasonCode: 'loopback', command: 'http://127.0.0.1:8080/', timeoutMs: 0, signal: abort.signal,
  });
  let pending = [];
  for (let i = 0; i < 40; i++) {
    pending = listPendingApprovals(root, runId);
    if (pending.length) break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(pending.length, 1);

  const navPromise = call(3, 'tools/call', { name: 'navigate_page', arguments: { url: 'http://127.0.0.1:8080/' } });
  // Concurrent list_pages must resolve immediately without an approval note or stealing approval outcome
  const listRes = await call(4, 'tools/call', { name: 'list_pages', arguments: {} });
  assert.deepEqual(listRes.result.content, [{ type: 'text', text: 'pages: []' }]);

  writeApprovalDecision(root, runId, pending[0].id, 'allowed-once');
  assert.equal(await approvalPromise, 'allowed-once');
  const navRes = await navPromise;
  assert.equal(navRes.result.content[0].text, 'nav-ok');
  assert.match(navRes.result.content[1].text, /User approved browser access/);
});
