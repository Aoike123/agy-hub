const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runner = import('../dist/core/runner.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const pkg = path.join(dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), `
    let task = '';
    process.stdin.setEncoding('utf8').on('data', text => task += text).on('end', () => {
      const { message, failure, code, delay, marker, completed } = JSON.parse(task);
      const args = process.argv.slice(2);
      if (args[args.indexOf('--sandbox') + 1] !== 'read-only') process.exit(13);
      setTimeout(() => {
        if (marker) require('node:fs').writeFileSync(marker, 'completed');
        const lines = [];
        if (message) lines.push({ type: 'item.completed', item: { type: 'agent_message', text: message } });
        if (failure) lines.push({ type: 'turn.failed', error: { message: failure } });
        if (completed) lines.push({ type: 'turn.completed' });
        process.stdout.write(lines.map(line => JSON.stringify(line)).join('\\n'));
        process.exitCode = code || 0;
      }, delay || 0);
    });
  `);
  const options = { dataDir, pluginRoot: root, env: { ...process.env, CODEX_HOME: path.join(root, 'home'),
    AGY_HUB_CODEX_BIN: '', CODEX_BIN: '', AGY_HUB_DISABLE_AUTO_PULL: '1' } };
  const request = task => ({ cd: root, backend: 'codex', sandbox: 'read-only', prompt: JSON.stringify(task) });
  return { root, options, request };
}

test('six simultaneous background audits retain their own output and terminal status', async t => {
  const { options, request } = fixture(t);
  const { startRunBackground, waitForRun } = await runner;
  const cases = [
    { message: 'long response '.repeat(250) },
    { message: 'partial answer', code: 7 },
    { message: 'partial answer', failure: 'turn rejected' },
    { message: 'audit A' }, { message: 'audit B' }, { message: 'audit C' },
  ];
  const runs = await Promise.all(cases.map(task => startRunBackground({ ...request(task), return_all_messages: true }, options)));
  assert.ok(runs.every(run => run.status === 'running'));
  assert.equal(new Set(runs.map(run => run.run_id)).size, 6);
  const results = await Promise.all(runs.map(run => waitForRun(run.run_id, 3, { ...options, responseMode: 'full' })));
  assert.deepEqual(results.map(result => result.status), ['completed', 'error', 'error', 'completed', 'completed', 'completed']);
  assert.match(results[1].error, /7/);
  assert.match(results[2].error, /turn rejected/);
  assert.deepEqual(results.map(result => result.agent_messages), cases.map(task => task.message.trim()));
  const summary = await waitForRun(runs[0].run_id, 3, options);
  assert.equal(summary.truncated, true);
  assert.equal((await waitForRun(runs[0].run_id, 3, { ...options, responseMode: 'full' })).truncated, undefined);
  const disk = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '../dist/cli.mjs'), 'wait', runs[0].run_id, '--full'], {
    env: { ...options.env, AGY_HUB_DATA_DIR: options.dataDir }, encoding: 'utf8', windowsHide: true,
  }));
  assert.deepEqual(disk, results[0]);
});

test('isolation setup failure leaves a terminal record that another process can wait for', async t => {
  const { options, request } = fixture(t);
  fs.writeFileSync(options.env.CODEX_HOME, 'not a directory');
  const { startRunBackground, waitForRun } = await runner;
  const result = await startRunBackground(request({ message: 'irrelevant' }), options);
  assert.equal(result.status, 'error');
  assert.equal((await waitForRun(result.run_id, 0.1, options)).status, 'error');
});

test('aborting a waiter preserves its background run; aborting synchronous execution stops the child', async t => {
  const { options, request } = fixture(t);
  const { executeRun, startRunBackground, waitForRun } = await runner;
  const bg = await startRunBackground(request({ message: 'finished', delay: 180 }), options);
  const waiting = new AbortController();
  const waiter = waitForRun(bg.run_id, 3, { ...options, signal: waiting.signal });
  waiting.abort();
  await assert.rejects(waiter, { name: 'AbortError' });
  assert.equal((await waitForRun(bg.run_id, 3, options)).status, 'completed');

  const execution = new AbortController();
  const marker = path.join(options.dataDir, 'completed.txt');
  const child = executeRun(request({ message: 'late', delay: 3000, marker }), { ...options, signal: execution.signal });
  setTimeout(() => execution.abort(), 100);
  const result = await child;
  assert.equal(result.status, 'cancelled');
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await waitForRun(result.run_id, 0.1, options)).status, 'cancelled');
});

test('concurrent DSH requests on one gateway use independent model and effort settings', async t => {
  const { options } = fixture(t);
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const common = { dataDir: options.dataDir, baseEnv: {}, gateway: { id: 'test-gateway', protocol: 'openai-completions',
    name: 'Test', models: ['one', 'two'], base_url: 'http://localhost' }, secret: 'fixture', sandbox: 'read-only' };
  const first = dshAdapter.prepareIsolation({ ...common, model: 'one', reasoningEffort: 'low' });
  const second = dshAdapter.prepareIsolation({ ...common, model: 'two', reasoningEffort: 'high' });
  assert.equal(first.isolatedHomeDir, second.isolatedHomeDir);
  assert.match(fs.readFileSync(first.patchFilePath, 'utf8'), /model: "one"\n    reasoningEffort: "low"/);
  assert.match(fs.readFileSync(second.patchFilePath, 'utf8'), /model: "two"\n    reasoningEffort: "high"/);
});

test('a read-only global setting applies to the actual backend command', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  fs.writeFileSync(path.join(options.dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'read-only' }));
  const result = await executeRun({ ...request({ message: 'audit' }), sandbox: 'workspace-write', yolo: true }, options);
  assert.equal(result.status, 'completed');
  assert.equal(result.sandbox, 'read-only');
});

test('disk waits follow pending runs and diagnose a worker that disappeared', async t => {
  const { options, request } = fixture(t);
  const { executeRun, waitForRun } = await runner;
  const pending = path.join(options.dataDir, 'pending');
  fs.mkdirSync(pending);
  const run_id = 'starting-worker';
  const pendingPath = path.join(pending, run_id + '.json');
  const record = { event: 'pending', run_id, status: 'running', timestamp: new Date().toISOString() };
  fs.writeFileSync(pendingPath, JSON.stringify(record));
  const wait = waitForRun(run_id, 3, { ...options, pollIntervalMs: 50 });
  const run = await executeRun({ ...request({ message: 'ok' }), run_id }, options);
  assert.equal((await wait).status, run.status);
  assert.equal(run.status, 'completed');

  fs.writeFileSync(path.join(pending, 'orphan.json'), JSON.stringify({
    ...record, run_id: 'orphan', timestamp: new Date(Date.now() - 7200000).toISOString(),
  }));
  const orphan = await waitForRun('orphan', 0.1, options);
  assert.equal(orphan.status, 'error');
  assert.match(orphan.error, /worker/);
});

test('empty output with a zero exit code requires a terminal protocol event', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  assert.equal((await executeRun(request({}), options)).status, 'error');
  assert.equal((await executeRun(request({ completed: true }), options)).status, 'completed');
});

test('an overlay cleanup failure leaves a single completed DSH result', async t => {
  const { options, request } = fixture(t);
  const { startRunBackground, waitForRun } = await runner;
  const pkg = path.join(options.dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), `
    const fs = require('node:fs');
    const overlay = process.argv[process.argv.indexOf('--patch') + 1];
    fs.unlinkSync(overlay);
    fs.mkdirSync(overlay);
    process.stdout.write(JSON.stringify({ type: 'final', text: 'done' }));
  `);
  options.env.AGY_HUB_DSH_BIN = '';
  options.env.DSH_BIN = '';
  options.env.AGY_FIXTURE_KEY = 'unused-fixture';
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({ gateways: [{
    id: 'test-gw', name: 'test', protocol: 'openai-completions', enabled: true,
    base_url: 'http://localhost', auth_type: 'env', secret_ref: 'AGY_FIXTURE_KEY', default_model: 'test', models: ['test'],
  }] }));
  const started = await startRunBackground({ ...request({}), backend: 'dsh', gateway: 'test-gw' }, options);
  assert.equal(started.status, 'running');
  const result = await waitForRun(started.run_id, 3, options);
  assert.equal(result.status, 'completed');
  const records = fs.readFileSync(path.join(options.dataDir, 'history.jsonl'), 'utf8').trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(records.filter(record => record.event === 'run.finished').map(record => record.status), ['completed']);
});
