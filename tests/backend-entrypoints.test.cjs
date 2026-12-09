const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const test = require('node:test');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-entrypoints-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Chrome MCP selects either a browser endpoint or a local executable without SystemRoot', async t => {
  const { resolveChromeMcpLaunchSpec } = await import('../dist/backends/chrome-mcp.js');
  const dataDir = tempDir(t);
  const entry = path.join(dataDir, 'runtimes/chrome-mcp/node_modules/chrome-devtools-mcp/build/src/index.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  const systemRoot = process.env.SystemRoot;
  delete process.env.SystemRoot;
  t.after(() => { if (systemRoot !== undefined) process.env.SystemRoot = systemRoot; });
  const options = { dataDir, isolatedHomeDir: dataDir, env: {}, browserPath: 'fixture-chrome' };
  const local = resolveChromeMcpLaunchSpec(options);
  assert.deepEqual(local.args.slice(-2), ['--executablePath', options.browserPath]);
  if (process.platform === 'win32') {
    assert.ok(local.env.PATH.split(path.delimiter).includes(path.join(process.env.WINDIR || 'C:\\Windows', 'System32')));
  }
  const browserUrl = 'http://127.0.0.1:9222';
  const remote = resolveChromeMcpLaunchSpec({ ...options, browserUrl });
  assert.equal(remote.args[remote.args.indexOf('--browserUrl') + 1], browserUrl);
  assert.ok(!remote.args.includes('--executablePath') && !remote.args.includes(options.browserPath));
  const gated = resolveChromeMcpLaunchSpec({ ...options, runId: 'run-gate-1' });
  assert.equal(path.basename(gated.args[0]), 'chrome-mcp-gate.js');
  assert.equal(gated.args[1], gated.command);
  assert.equal(gated.env.AGY_HUB_RUN_ID, 'run-gate-1');
  assert.equal(gated.env.AGY_HUB_DATA_DIR, dataDir);
});

test('Codex snapshots gateway URLs and header credentials across overlapping preparations and resume', async t => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const dataDir = tempDir(t);
  const gateway = { id: 'shared', protocol: 'openai-responses', base_url: 'https://one.invalid/v1',
    extra_headers: { 'X-Tenant': 'first-tenant', 'X-First': 'first-only' } };
  const input = { gateway, dataDir, baseEnv: {}, prompt: 'continue', cd: dataDir, image: [], sandbox: 'read-only' };
  const first = codexAdapter.prepareIsolation({ ...input, secret: 'first-key' });
  const sessions = path.join(first.env.CODEX_HOME, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'saved.jsonl'), 'saved thread');
  gateway.base_url = 'https://two.invalid/v1';
  gateway.extra_headers = { 'X-Second': 'second-only' };
  const second = codexAdapter.prepareIsolation({ ...input, secret: 'second-key' });
  assert.equal(second.env.CODEX_HOME, first.env.CODEX_HOME);
  assert.equal(fs.readFileSync(path.join(sessions, 'saved.jsonl'), 'utf8'), 'saved thread');
  for (const [prepared, host, headers] of [[first, 'one', { 'X-Tenant': 'first-tenant', 'X-First': 'first-only' }],
    [second, 'two', { 'X-Second': 'second-only' }]]) {
    const { args } = codexAdapter.buildCommand({ ...input, sessionId: 'saved' }, prepared);
    const overrides = args.filter((_, i) => args[i - 1] === '-c');
    const config = fs.readFileSync(path.join(prepared.env.CODEX_HOME, 'config.toml'), 'utf8');
    assert.match(config, /^\[shell_environment_policy\]\r?\nexclude = \["AGY_HUB_API_KEY",\s*"AGY_HUB_GW_HDR_\*"\]$/m);
    assert.ok(overrides.includes('shell_environment_policy.exclude=["AGY_HUB_API_KEY","AGY_HUB_GW_HDR_*"]'));
    assert.ok(overrides.includes('model_providers.agy_gateway.base_url="https://' + host + '.invalid/v1"'));
    const table = overrides.find(s => s.startsWith('model_providers.agy_gateway.env_http_headers='));
    const pairs = [...table.matchAll(/"([^"]+)"\s*=\s*"(\w+)"/g)];
    assert.deepEqual(Object.fromEntries(pairs.map(([, header, variable]) => [header, prepared.env[variable]])), headers);
    const key = prepared === first ? 'first-key' : 'second-key';
    assert.equal(prepared.env.AGY_HUB_API_KEY, key);
    for (const value of [key, ...Object.values(headers)]) {
      assert.ok(prepared.secrets.includes(value));
      assert.ok(!args.join(' ').includes(value));
      assert.ok(!config.includes(value));
    }
    assert.deepEqual(args.slice(-3), ['resume', 'saved', '-']);
  }
});

test('Codex feature notices remain warnings in live output and older saved transcripts', async t => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const { getRunDetail } = await import('../dist/core/history.js');
  const notice = 'Under-development features enabled: prefer_mxc. Under-development features are incomplete and may behave unpredictably.';
  const messages = [notice, 'Failed to configure the sandbox.'];
  const live = messages.map(message => codexAdapter.parseStreamLine(JSON.stringify({
    type: 'item.completed', item: { type: 'error', message },
  }), createAdapterStreamState()).events[0]);
  assert.deepEqual(live.map(e => e.kind), ['warning', 'error']);
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'runs'));
  const legacy = live.map((e, i) => ({ ...e, seq: i + 1, kind: 'error', title: 'Item error' }));
  legacy.push({ ...legacy[0], seq: 3, raw_type: 'turn.failed' });
  const file = path.join(dir, 'runs', 'audit.jsonl');
  const original = legacy.map(e => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(file, original);
  const { events } = getRunDetail(dir, 'audit', 0, { lite: true });
  assert.deepEqual(events.map(e => e.kind), ['warning', 'error', 'error']);
  assert.equal(events[0].text, notice);
  assert.equal(fs.readFileSync(file, 'utf8'), original);

  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const dshWarn = dshAdapter.parseStreamLine(JSON.stringify({ type: 'warning', message: 'Gateway slow' }), createAdapterStreamState());
  assert.equal(dshWarn.events[0].kind, 'warning');
  assert.equal(dshWarn.errors.length, 0);
});

test('waiting on an older provider refusal does not recommend resubmitting it', async t => {
  const { waitForRun } = await import('../dist/core/runner.js');
  const dir = tempDir(t);
  const run = { run_id: 'declined', event: 'run.finished', status: 'error', error: 'This content was flagged for possible cybersecurity risk.' };
  fs.mkdirSync(path.join(dir, 'runs'));
  fs.writeFileSync(path.join(dir, 'history.jsonl'), JSON.stringify(run) + '\n');
  fs.writeFileSync(path.join(dir, 'runs', 'declined.result.json'), JSON.stringify({ retryable: true, recovery_hint: 'Retry' }));
  const result = await waitForRun(run.run_id, 1, { dataDir: dir });
  assert.equal(result.error, run.error);
  assert.equal(result.retryable, false);
  assert.match(result.recovery_hint, /provider declined/i);
});

test('MCP rejects incomplete tasks before recording them and refuses new work on an outdated connection', async t => {
  const { createAgyHubMcpServer } = await import('../dist/mcp/server.js');
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  for (const [key, value] of Object.entries({ AGY_HUB_DATA_DIR: dataDir, AGY_HUB_PLUGIN_ROOT: root })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const manifest = path.join(root, 'plugin.json');
  fs.writeFileSync(manifest, '{"version":"1.0.0"}');
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const replies = createInterface({ input: stdout });
  const server = createAgyHubMcpServer({ stdin, stdout });
  const listening = server.listen();
  t.after(async () => { stdin.end(); await listening; replies.close(); });
  let id = 0;
  async function rpc(method, params) {
    const reply = once(replies, 'line');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const [line] = await reply;
    const msg = JSON.parse(line);
    assert.equal(msg.id, id);
    return msg;
  }
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
  const { tools } = (await rpc('tools/list', {})).result;
  assert.deepEqual(tools.map(tool => tool.name), ['dispatch', 'send', 'board', 'doctor', 'stats']);
  assert.equal(tools.find(tool => tool.name === 'doctor').annotations.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'stats').annotations.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'dispatch').annotations.readOnlyHint, false);
  assert.equal(tools.find(tool => tool.name === 'send').annotations.readOnlyHint, false);
  assert.equal(tools.find(tool => tool.name === 'board').annotations.readOnlyHint, false);

  for (const name of ['dispatch', 'send', 'board']) {
    assert.equal(tools.find(tool => tool.name === name).inputSchema.additionalProperties, false, name);
  }
  const dispatchTool = tools.find(tool => tool.name === 'dispatch');
  assert.equal(dispatchTool.inputSchema.properties.tasks.items.additionalProperties, false);

  for (const field of ['codex_account_id', 'skip_git_repo_check', 'yolo', 'approval_policy']) {
    const result = await call('dispatch', { prompt: 'inspect', cd: root, [field]: true });
    assert.equal(result.structuredContent.error_code, 'invalid_arguments', field);
  }
  for (const boolField of ['browser', 'subagent']) {
    const bad = await call('dispatch', { prompt: 'inspect', cd: root, [boolField]: 'yes' });
    assert.equal(bad.structuredContent.error_code, 'invalid_arguments', boolField);
  }
  for (const args of [{ cd: root, title: 'only a title' }, { prompt: ' \n ', cd: root },
    { prompt: 'read', cd: root, return_all_messages: 'false' }, { tasks: [{ prompt: 'ok', unknown_field: 1 }], cd: root }]) {
    const result = await call('dispatch', args);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error_code, 'invalid_arguments');
  }
  // Legacy tool names must be removed and return -32602 Unknown tool.
  for (const removed of ['start', 'run', 'wait', 'delegate', 'delegate_start', 'delegate_wait', 'delegate_doctor', 'delegate_stats']) {
    const errMsg = await rpc('tools/call', { name: removed, arguments: {} });
    assert.equal(errMsg.error.code, -32602, removed);
    assert.match(errMsg.error.message, /Unknown tool/);
  }
  assert.equal((await call('stats', {})).isError, false);
  fs.writeFileSync(manifest, '{"version":"1.0.1"}');
  for (const [name, args] of [
    ['dispatch', { prompt: 'read sample.txt', cd: root }],
    ['send', { name: 'w1', message: 'follow up' }],
    ['board', { action: 'post', message: 'note' }],
    ['board', { action: 'stop', name: 'w1' }],
    ['board', { action: 'merge', name: 'w1' }],
    ['board', { action: 'discard', name: 'w1' }],
  ]) {
    const staleRes = await call(name, args);
    assert.equal(staleRes.structuredContent.error_code, 'stale_mcp', `${name}:${args.action || ''}`);
    assert.match(staleRes.structuredContent.recovery_hint, /do not fall back to local edits/i);
  }
  assert.equal(fs.existsSync(path.join(dataDir, 'history.jsonl')), false);
});

test('MCP stays connected and auto-hot-reloads after an on-disk plugin upgrade', async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  const engineDefaults = { dsh_session_mode: 'ptc', browser_policy: 'on_demand', dsh_approval_policy: 'ask', browser_path: '/test/chrome' };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ ...engineDefaults, timeout_seconds: 90 }));
  const manifest = path.join(root, 'plugin.json');
  fs.writeFileSync(manifest, '{"version":"1.0.0"}');
  const child = spawn(process.execPath, [path.join(__dirname, '../dist/mcp/server.mjs')], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PATH: '',
      AGY_HUB_PLUGIN_ROOT: root,
      AGY_HUB_DATA_DIR: dataDir,
      AGY_HUB_DISABLE_AUTO_PULL: '1',
      AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
      AGY_HUB_CODEX_BIN: '',
      AGY_HUB_DSH_BIN: '',
      CODEX_HOME: path.join(dataDir, 'home'),
      DSH_HOME: path.join(dataDir, 'dsh-home'),
    },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const replies = createInterface({ input: child.stdout });
  const pendingRpc = new Map();
  const notifications = [];
  const notifWaiters = [];
  replies.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && msg.id !== null) {
      const resolveRpc = pendingRpc.get(msg.id);
      if (resolveRpc) {
        pendingRpc.delete(msg.id);
        resolveRpc(msg);
      }
      return;
    }
    notifications.push(msg);
    for (let i = notifWaiters.length - 1; i >= 0; i -= 1) {
      if (notifWaiters[i].method === msg.method) {
        const [{ resolve }] = notifWaiters.splice(i, 1);
        resolve(msg);
      }
    }
  });
  try {
    let id = 0;
    function rpc(method, params) {
      const reqId = ++id;
      const reply = new Promise((resolve) => pendingRpc.set(reqId, resolve));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }) + '\n');
      return reply;
    }
    async function call(name, args) {
      const msg = await rpc('tools/call', { name, arguments: args });
      return msg.result.structuredContent;
    }
    function waitForNotification(method, timeoutMs = 4000) {
      const idx = notifications.findIndex((n) => n.method === method);
      if (idx >= 0) return Promise.resolve(notifications.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeoutMs);
        notifWaiters.push({ method, resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
      });
    }

    const initMsg = await rpc('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initMsg.result.serverInfo.version, '1.0.0');
    assert.equal(initMsg.result.capabilities.tools.listChanged, true);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const firstDoc = await call('doctor', {});
    assert.equal(firstDoc.defaults.timeout_seconds, 90);
    for (const [key, expected] of Object.entries(engineDefaults)) assert.equal(firstDoc.defaults[key], expected, key);
    assert.equal(firstDoc.running_mcp_version, '1.0.0');
    assert.equal(firstDoc.disk_plugin_version, '1.0.0');
    assert.ok(!firstDoc.issues.some((issue) => /reload|differs from installed plugin/i.test(issue)));

    fs.writeFileSync(manifest, '{"version":"1.0.1"}');
    const listChanged = await waitForNotification('notifications/tools/list_changed');
    assert.equal(listChanged.method, 'notifications/tools/list_changed');
    assert.equal(child.exitCode, null);

    const secondDoc = await call('doctor', {});
    assert.equal(secondDoc.running_mcp_version, '1.0.1');
    assert.equal(secondDoc.disk_plugin_version, '1.0.1');
    assert.ok(!secondDoc.issues.some((issue) => /reload|differs from installed plugin/i.test(issue)));
    const dispatchRes = await call('dispatch', { prompt: 'read sample.txt', cd: root });
    assert.notEqual(dispatchRes.error_code, 'stale_mcp');
    assert.equal(child.exitCode, null);
  } finally {
    replies.close();
    child.stdin.end();
    await closed;
  }
});

test('CLI worker validates and forwards native browser and approval settings from stdin', t => {
  const dir = tempDir(t);
  const cd = path.join(dir, 'workspace');
  fs.mkdirSync(cd);
  const pkg = path.join(dir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"bin":"dsh.cjs"}');
  fs.writeFileSync(path.join(pkg, 'dsh.cjs'), `
    const patch = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
    if (process.argv[process.argv.indexOf('--approval-policy') + 1] !== 'ask' ||
        !patch.includes('id: mcp-chrome') || !patch.includes('id: agy-hub-approval-bridge')) process.exit(2);
    console.log(JSON.stringify({ type: 'final', text: 'done' }));
  `);
  fs.writeFileSync(path.join(dir, 'gateways.json'), JSON.stringify({ gateways: [{
    id: 'local', protocol: 'openai-completions', base_url: 'http://localhost', auth_type: 'env', secret_ref: 'TEST_KEY',
  }] }));
  function worker(fields, nodeArgs = []) {
    return spawnSync(process.execPath, [...nodeArgs, path.join(__dirname, '../dist/cli.mjs'), 'worker'], {
      env: { ...process.env, AGY_HUB_DATA_DIR: dir, AGY_HUB_PLUGIN_ROOT: dir, AGY_HUB_BROWSER_URL: '',
        TEST_KEY: 'test-worker-key', AGY_HUB_DISABLE_AUTO_PULL: '1', AGY_HUB_DSH_BIN: '', DSH_BIN: '' },
      input: JSON.stringify({ run_id: 'worker-test', cd, prompt: 'inspect', backend: 'dsh', gateway_id: 'local', ...fields }),
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
  }
  for (const [field, value] of [['browser', 'false'], ['subagent', 'false'], ['approval_policy', 'always']]) {
    const invalid = worker({ [field]: value });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, new RegExp(field));
  }
  const valid = worker({ browser: true, approval_policy: 'ask' });
  assert.equal(valid.status, 0, valid.stderr);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ dsh_approval_policy: 'ask', browser_policy: 'always' }));
  const defaults = worker({ run_id: 'worker-defaults' });
  assert.equal(defaults.status, 0, defaults.stderr);

  // Detached worker with subagent=false must disable DSH subagent plugins even under writable standard mode
  fs.writeFileSync(path.join(pkg, 'dsh.cjs'), `
    const patch = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
    if (!/- id: tool-subagent\\r?\\n\\s+disabled: true/.test(patch)) process.exit(4);
    console.log(JSON.stringify({ type: 'final', text: 'subagent-disabled-ok' }));
  `);
  const noSub = worker({ run_id: 'worker-no-subagent', browser: false, subagent: false, approval_policy: 'never', sandbox: 'workspace-write' });
  assert.equal(noSub.status, 0, noSub.stderr);

  // Restore fake dsh.cjs requiring mcp-chrome for conflict followup check
  fs.writeFileSync(path.join(pkg, 'dsh.cjs'), `
    const patch = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
    if (process.argv[process.argv.indexOf('--approval-policy') + 1] !== 'ask' ||
        !patch.includes('id: mcp-chrome') || !patch.includes('id: agy-hub-approval-bridge')) process.exit(2);
    console.log(JSON.stringify({ type: 'final', text: 'done' }));
  `);

  fs.writeFileSync(path.join(dir, 'browser-bridge.json'), JSON.stringify({
    pid: process.pid, url: 'http://127.0.0.1:8401', token: 'a'.repeat(32),
  }));
  const conflict = `
    globalThis.fetch = async (_url, init) => {
      process.stdout.write(init.body);
      return new Response(null, { status: 409 });
    };
  `;
  const followup = worker({ run_id: 'followup', browser: true, sandbox: 'workspace-write',
    browser_session_id: 'tab', browser_source_run_id: 'original' }, ['--import', 'data:text/javascript,' + encodeURIComponent(conflict)]);
  assert.deepEqual(JSON.parse(followup.stdout), {
    run_id: 'followup',
    session_id: 'tab',
    expected_run_id: 'original',
    sandbox: 'workspace-write',
  });
  assert.equal(followup.status, 1);
  const last = JSON.parse(fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8').trimEnd().split('\n').at(-1));
  assert.equal(last.run_id, 'followup');
  assert.match(last.error, /no longer belongs to the expected run/);
});

test('CLI wait distinguishes an expired wait from task completion', t => {
  const dir = tempDir(t);
  const runId = 'still-working';
  fs.mkdirSync(path.join(dir, 'active'));
  fs.writeFileSync(path.join(dir, 'active', runId + '.json'), JSON.stringify({ pid: process.pid }));
  const result = spawnSync(process.execPath, [
    path.join(__dirname, '../dist/cli.mjs'), 'wait', runId, '--timeout', '0.1',
  ], { env: { ...process.env, AGY_HUB_DATA_DIR: dir }, encoding: 'utf8', timeout: 5000, windowsHide: true });
  assert.equal(result.status, 124, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, 'running');
});

test('an expired zero-usage snapshot does not wake a new subscription cycle', async () => {
  const { isCodexWeeklyPendingStart } = await import('../dist/core/codex-wake.js');
  const start = Date.UTC(2026, 0, 1);
  const end = start + 7 * 86400_000;
  const quota = { observed_at: start, weekly: { resets_at: end, window_minutes: 7 * 1440, used_percent: 0 } };
  assert.equal(isCodexWeeklyPendingStart(quota, start), true);
  assert.equal(isCodexWeeklyPendingStart(quota, end), false);
});

test('a staged runtime that fails its version probe leaves the previous installation intact', async t => {
  const { installOrUpgradeBackend } = await import('../dist/core/runtimes.js');
  const { runSubprocess } = await import('../dist/core/subprocess.js');
  const dir = tempDir(t);
  const target = path.join(dir, 'runtimes', 'dsh');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'original'), 'installed');
  const result = await installOrUpgradeBackend('dsh', {
    dataDir: dir, pluginRoot: dir, env: { ...process.env, NPM_CONFIG_USERCONFIG: path.join(dir, 'npmrc') },
    runCommand: async (command, args, options) => {
      if (!args.includes('install')) return runSubprocess(command, args, options);
      const pkg = path.join(options.cwd, 'node_modules', '@deepseek-ai', 'dsh');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), '{"bin":"dsh.cjs","version":"2.0.0"}');
      fs.writeFileSync(path.join(pkg, 'dsh.cjs'), "console.error('fixture cannot start'); process.exitCode = 2;");
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /fixture cannot start/);
  assert.equal(fs.readFileSync(path.join(target, 'original'), 'utf8'), 'installed');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['dsh']);
});

test('a fresh managed Codex home can select the Windows sandbox while existing preferences survive', async t => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const dataDir = tempDir(t);
  const input = { gateway: { id: 'codex-native', protocol: 'native-oauth' }, sandbox: 'read-only',
    prompt: 'inspect', cd: dataDir, image: [], model: '', reasoningEffort: '', dataDir, baseEnv: {} };
  const managed = codexAdapter.prepareIsolation(input);
  const command = codexAdapter.buildCommand(input, managed);
  assert.equal(command.args.includes('features.prefer_mxc=true'), process.platform === 'win32');
  assert.equal(command.args[command.args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(command.stdinText, 'inspect');
  const config = path.join(managed.isolatedHomeDir, 'config.toml');
  fs.writeFileSync(config, '[windows]\nsandbox = "elevated"\n');
  const configured = codexAdapter.prepareIsolation(input);
  assert.ok(!codexAdapter.buildCommand(input, configured).args.includes('features.prefer_mxc=true'));
  assert.match(fs.readFileSync(config, 'utf8'), /elevated/);
  const external = codexAdapter.prepareIsolation({ ...input, baseEnv: { CODEX_HOME: path.join(dataDir, 'external') } });
  assert.ok(!codexAdapter.buildCommand(input, external).args.includes('features.prefer_mxc=true'));
});

test('Codex adapter forwards sandbox_workspace_write.network_access only in non-yolo workspace-write runs', async t => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const dataDir = tempDir(t);
  const baseInput = {
    gateway: { id: 'codex-native', protocol: 'native-oauth' },
    prompt: 'build workspace',
    cd: dataDir,
    image: [],
    model: '',
    reasoningEffort: '',
    dataDir,
    baseEnv: {},
  };
  const prepared = codexAdapter.prepareIsolation({ ...baseInput, sandbox: 'workspace-write' });

  const wsDefault = codexAdapter.buildCommand({ ...baseInput, sandbox: 'workspace-write', yolo: false }, prepared);
  assert.ok(wsDefault.args.includes('sandbox_workspace_write.network_access=true'));

  const wsDisabled = codexAdapter.buildCommand({ ...baseInput, sandbox: 'workspace-write', yolo: false, networkAccess: false }, prepared);
  assert.ok(wsDisabled.args.includes('sandbox_workspace_write.network_access=false'));

  const readOnly = codexAdapter.buildCommand({ ...baseInput, sandbox: 'read-only', yolo: false, networkAccess: true }, prepared);
  assert.ok(!readOnly.args.some(arg => arg.startsWith('sandbox_workspace_write.network_access=')));

  const yolo = codexAdapter.buildCommand({ ...baseInput, sandbox: 'workspace-write', yolo: true, networkAccess: false }, prepared);
  assert.ok(yolo.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.ok(!yolo.args.some(arg => arg.startsWith('sandbox_workspace_write.network_access=')));
});

test('gateway edits retain shared credentials and colliding display IDs get independent DSH keys', async t => {
  const { saveGatewayProfile, deleteGatewayProfile, resolveGatewaySecret, resolveRoute, syncDshNativeProviders } =
    await import('../dist/core/gateways.js');
  const dir = tempDir(t);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(dir, 'dsh');
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
  const profile = { protocol: 'openai-completions', base_url: 'http://localhost', secret_ref: 'shared' };
  saveGatewayProfile(dir, { ...profile, id: 'dev.one', api_key: 'fixture-a' });
  saveGatewayProfile(dir, { ...profile, id: 'dev-one', secret_ref: 'second', api_key: 'fixture-b' });
  saveGatewayProfile(dir, { ...profile, id: 'kept', set_default: true });
  const { dshHome } = syncDshNativeProviders(dir);
  const creds = fs.readFileSync(path.join(dshHome, '.credentials.yaml'), 'utf8');
  const keys = [...creds.matchAll(/^(AGY_DSH_KEY_\w+):/gm)].map(match => match[1]);
  assert.equal(new Set(keys).size, 3);
  deleteGatewayProfile(dir, 'dev.one');
  const { gateway } = resolveRoute({ dataDir: dir, config: { default_gateway_id: 'dev.one' } });
  assert.equal(gateway.id, 'kept');
  assert.equal(resolveGatewaySecret(dir, gateway), 'fixture-a');
});

test('doctor reports readiness using enabled gateways and enabled engines', async t => {
  const { runDoctor, invalidateDoctorCache } = await import('../dist/core/doctor.js');
  const dataDir = tempDir(t);
  const dsh = path.join(dataDir, 'runtimes/dsh/node_modules/@deepseek-ai/dsh');
  fs.mkdirSync(dsh, { recursive: true });
  fs.writeFileSync(path.join(dsh, 'package.json'), '{"bin":"dsh.cjs","version":"1.0.0"}');
  fs.writeFileSync(path.join(dsh, 'dsh.cjs'), '');
  const gateway = { id: 'g', base_url: 'http://localhost', auth_type: 'env', secret_ref: 'FIXTURE_KEY' };
  const env = { PATH: '', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1', FIXTURE_KEY: 'fixture', CODEX_HOME: path.join(dataDir, 'home') };
  async function check(gatewayEnabled, dshEnabled) {
    fs.writeFileSync(path.join(dataDir, 'gateways.json'), JSON.stringify({ gateways: [{ ...gateway, enabled: gatewayEnabled }] }));
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ engine_enabled: { codex: false, dsh: dshEnabled } }));
    invalidateDoctorCache();
    return runDoctor({ dataDir, pluginRoot: dataDir, env, skipAuthProbe: true });
  }
  assert.equal((await check(true, true)).ok, true);
  assert.equal((await check(true, false)).ok, false);
  const disabled = await check(false, true);
  assert.equal(disabled.ok, false);
  assert.equal(disabled.backends.dsh.authenticated, false);
});

test('dshAdapter prepares compact, standard, and ptc patches and formats new tool calls', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const dataDir = tempDir(t);
  const baseInput = {
    dataDir,
    gateway: { id: 'ds', name: 'DeepSeek', protocol: 'openai-completions', base_url: 'http://localhost', models: ['deepseek-chat'] },
    secret: 'fixture-key',
    model: 'deepseek-chat',
    sandbox: 'workspace-write',
    reasoningEffort: 'medium',
    baseEnv: {},
  };

  const compactYaml = fs.readFileSync(dshAdapter.prepareIsolation({ ...baseInput, dshSessionMode: 'compact' }).patchFilePath, 'utf8');
  assert.match(compactYaml, /thresholdChars:\s*6000/);
  assert.match(compactYaml, /maxInlineTokens:\s*8000/);
  assert.match(compactYaml, /- id: tool-subagent\n\s+disabled: true/);
  assert.match(compactYaml, /- id: tool-web\n\s+disabled: true/);
  assert.match(compactYaml, /- id: tool-todo\n\s+disabled: true/);
  assert.match(compactYaml, /- id: ptc-runtime\n\s+disabled: true/);
  assert.match(compactYaml, /- id: plan-mode\n\s+disabled: true/);
  assert.match(compactYaml, /- id: user-questions\n\s+disabled: true/);
  assert.match(compactYaml, /- id: tool-executor-native\n\s+disabled: false/);
  assert.match(compactYaml, /- id: tool-executor-ptc\n\s+disabled: true/);

  const standardYaml = fs.readFileSync(dshAdapter.prepareIsolation({ ...baseInput, dshSessionMode: 'standard' }).patchFilePath, 'utf8');
  assert.doesNotMatch(standardYaml, /thresholdChars:\s*6000/);
  assert.doesNotMatch(standardYaml, /- id: tool-subagent\b/);
  assert.doesNotMatch(standardYaml, /- id: tool-web\b/);
  assert.doesNotMatch(standardYaml, /- id: tool-todo\b/);
  assert.doesNotMatch(standardYaml, /- id: tool-workflow\b/);
  assert.match(standardYaml, /- id: plan-mode\n\s+disabled: true/);
  assert.match(standardYaml, /- id: user-questions\n\s+disabled: true/);
  assert.match(standardYaml, /- id: session-telemetry-otel\n\s+disabled: true/);
  assert.match(standardYaml, /- id: tool-executor-native\n\s+disabled: false/);
  assert.match(standardYaml, /- id: tool-executor-ptc\n\s+disabled: true/);

  const ptcYaml = fs.readFileSync(dshAdapter.prepareIsolation({ ...baseInput, dshSessionMode: 'ptc' }).patchFilePath, 'utf8');
  assert.match(ptcYaml, /- id: tool-executor-native\n\s+disabled: true/);
  assert.match(ptcYaml, /- id: workflow-ptc\n\s+disabled: true/);
  assert.match(ptcYaml, /- id: tool-workflow\n\s+disabled: true/);
  assert.match(ptcYaml, /- id: tool-executor-ptc\n\s+disabled: false/);
  assert.match(ptcYaml, /- id: ptc-runtime\n\s+disabled: false/);

  const dshBin = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-hub', 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (fs.existsSync(dshBin)) {
    for (const mode of ['compact', 'standard', 'ptc']) {
      const iso = dshAdapter.prepareIsolation({ ...baseInput, dshSessionMode: mode });
      fs.writeFileSync(path.join(iso.isolatedHomeDir, 'cordis.patch.yml'), [
        '- id: tool-executor-native',
        '  disabled: true',
        '- id: tool-executor-ptc',
        '  disabled: false',
        '- id: ptc-runtime',
        '  disabled: true',
      ].join('\n') + '\n');
      const dumped = spawnSync(process.execPath, [dshBin, '--profile', 'headless', '--patch', iso.patchFilePath, '--dump-config'], {
        env: { ...iso.env, DSH_TELEMETRY_DISABLED: '1' },
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      });
      assert.equal(dumped.status, 0, dumped.stderr);
      const activeIds = new Set();
      let curId = '';
      let curDisabled = false;
      for (const line of dumped.stdout.split(/\r?\n/)) {
        const mId = line.match(/^\s*-?\s*id:\s*(\S+)/);
        if (mId) {
          if (curId && !curDisabled) activeIds.add(curId);
          curId = mId[1];
          curDisabled = false;
        } else if (/^\s*disabled:\s*true\b/.test(line)) {
          curDisabled = true;
        }
      }
      if (curId && !curDisabled) activeIds.add(curId);
      const activeExecutors = ['tool-executor-native', 'tool-executor-ptc'].filter(id => activeIds.has(id));
      assert.deepEqual(activeExecutors, mode === 'ptc' ? ['tool-executor-ptc'] : ['tool-executor-native']);
      if (mode === 'ptc') assert.equal(activeIds.has('ptc-runtime'), true);
      assert.equal(activeIds.has('plan-mode'), false);
      assert.equal(activeIds.has('user-questions'), false);
      assert.equal(activeIds.has('session-telemetry-otel'), false);
    }
  }

  const state = createAdapterStreamState();
  const ptcCall = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_call', callId: 'p1', tool: 'run_code', input: { description: 'Summarize errors' },
  }), state);
  assert.equal(ptcCall.events[0].title, 'PTC');
  assert.equal(ptcCall.events[0].command, 'run_code: Summarize errors');

  const subCall = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_call', callId: 's1', tool: 'subagent', input: { agent_preset: 'standard', task: 'Audit module' },
  }), state);
  assert.equal(subCall.events[0].title, 'Subagent');
  assert.equal(subCall.events[0].command, 'subagent standard');
});

test('probeGatewayEndpoint migrates legacy secret_ref === id to gw:id and write operations remain lock-safe', async t => {
  const { saveGatewayProfile, deleteGatewayProfile, setDefaultGateway, probeGatewayEndpoint, resolveGatewaySecret } =
    await import('../dist/core/gateways.js');
  const dir = tempDir(t);

  // Seed legacy unmigrated store (secret_ref === id) directly on disk
  fs.writeFileSync(path.join(dir, 'gateways.json'), JSON.stringify({
    schema_version: 1,
    default_gateway_id: 'legacy-prov',
    gateways: [
      {
        id: 'legacy-prov',
        name: 'Legacy Prov',
        protocol: 'openai-completions',
        base_url: 'https://example.invalid/v1',
        auth_type: 'secret',
        secret_ref: 'legacy-prov',
        default_model: 'model-a',
        models: ['model-a'],
        extra_headers: { 'x-tenant': 'stored' },
        preferred_backend: 'dsh',
        enabled: true,
      },
      {
        id: 'shared-ref-prov',
        name: 'Shared Ref Prov',
        protocol: 'openai-completions',
        base_url: 'https://example.invalid/v1',
        auth_type: 'secret',
        secret_ref: 'shared-pool',
        default_model: 'model-b',
        models: ['model-b'],
        extra_headers: {},
        preferred_backend: 'dsh',
        enabled: true,
      },
      {
        id: 'env-prov',
        name: 'Env Prov',
        protocol: 'anthropic-messages',
        base_url: 'https://example.invalid',
        auth_type: 'env',
        secret_ref: 'AGY_TEST_ENV_KEY',
        default_model: 'claude-test',
        models: ['claude-test'],
        extra_headers: {},
        preferred_backend: 'dsh',
        enabled: true,
      },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({
    'legacy-prov': 'sk-legacy-1234',
    'shared-pool': 'sk-shared-5678',
  }, null, 2));

  const seenCalls = [];
  const fetchFn = async (url, init) => {
    seenCalls.push({ url, headers: init?.headers || {} });
    return new Response(JSON.stringify({ data: [{ id: 'model-a' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const legacyProbe = await probeGatewayEndpoint(dir, {
    id: 'legacy-prov',
    protocol: 'openai-completions',
    base_url: 'https://example.invalid/v1',
  }, { fetchFn });
  assert.equal(legacyProbe.ok, true);
  assert.deepEqual(legacyProbe.models, ['model-a']);
  assert.equal(seenCalls[0].headers.Authorization, 'Bearer sk-legacy-1234');
  assert.equal(seenCalls[0].headers['x-tenant'], 'stored');

  // Verify on-disk migration to gw:<id> and cleanup of old key
  const migratedStore = JSON.parse(fs.readFileSync(path.join(dir, 'gateways.json'), 'utf8'));
  const migratedGw = migratedStore.gateways.find(g => g.id === 'legacy-prov');
  assert.equal(migratedGw.secret_ref, 'gw:legacy-prov');
  const migratedSecrets = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8'));
  assert.equal(migratedSecrets['gw:legacy-prov'], 'sk-legacy-1234');
  assert.equal(Object.hasOwn(migratedSecrets, 'legacy-prov'), false);
  assert.equal(migratedSecrets['shared-pool'], 'sk-shared-5678');

  const envProbe = await probeGatewayEndpoint(dir, {
    id: 'env-prov',
    protocol: 'anthropic-messages',
    base_url: 'https://example.invalid',
  }, { fetchFn, env: { AGY_TEST_ENV_KEY: 'sk-env-9999' } });
  assert.equal(envProbe.ok, true);
  assert.equal(seenCalls[1].headers['x-api-key'], 'sk-env-9999');

  const overrideProbe = await probeGatewayEndpoint(dir, {
    id: 'env-prov',
    protocol: 'anthropic-messages',
    base_url: 'https://example.invalid',
    api_key: 'sk-override-0000',
  }, { fetchFn, env: { AGY_TEST_ENV_KEY: 'sk-env-9999' } });
  assert.equal(overrideProbe.ok, true);
  assert.equal(seenCalls[2].headers['x-api-key'], 'sk-override-0000');

  const explicitMissingRefProbe = await probeGatewayEndpoint(dir, {
    id: 'legacy-prov',
    protocol: 'openai-completions',
    base_url: 'https://example.invalid/v1',
    secret_ref: 'nonexistent-ref',
  }, { fetchFn });
  assert.equal(explicitMissingRefProbe.ok, false);
  assert.equal(explicitMissingRefProbe.error, 'API key is required before testing connectivity.');

  // Editing without api_key or secret_ref preserves gw:<id> and custom shared refs
  const editedStandard = saveGatewayProfile(dir, {
    id: 'legacy-prov',
    name: 'Legacy Prov Renamed',
    protocol: 'openai-completions',
    base_url: 'https://example.invalid/v1',
  });
  assert.equal(editedStandard.gateway.secret_ref, 'gw:legacy-prov');
  assert.equal(editedStandard.gateway.has_secret, true);
  assert.equal(resolveGatewaySecret(dir, editedStandard.gateway), 'sk-legacy-1234');

  const editedShared = saveGatewayProfile(dir, {
    id: 'shared-ref-prov',
    name: 'Shared Ref Prov Renamed',
    protocol: 'openai-completions',
    base_url: 'https://example.invalid/v1',
  });
  assert.equal(editedShared.gateway.secret_ref, 'shared-pool');
  assert.equal(resolveGatewaySecret(dir, editedShared.gateway), 'sk-shared-5678');

  // Verify write operations work without lock deadlock on a fresh unmigrated legacy store
  const lockDir = tempDir(t);
  fs.writeFileSync(path.join(lockDir, 'gateways.json'), JSON.stringify({
    schema_version: 1,
    default_gateway_id: 'legacy-a',
    gateways: [
      { id: 'legacy-a', name: 'A', protocol: 'openai-completions', base_url: 'https://a.invalid/v1', auth_type: 'secret', secret_ref: 'legacy-a', enabled: true },
      { id: 'legacy-b', name: 'B', protocol: 'openai-completions', base_url: 'https://b.invalid/v1', auth_type: 'secret', secret_ref: 'legacy-b', enabled: true },
    ],
  }));
  fs.writeFileSync(path.join(lockDir, 'secrets.json'), JSON.stringify({
    'legacy-a': 'sk-a',
    'legacy-b': 'sk-b',
  }));
  const savedA = saveGatewayProfile(lockDir, {
    id: 'legacy-a',
    name: 'A Updated',
    protocol: 'openai-completions',
    base_url: 'https://a.invalid/v1',
  });
  assert.equal(savedA.gateway.secret_ref, 'gw:legacy-a');
  assert.equal(resolveGatewaySecret(lockDir, savedA.gateway), 'sk-a');
  const defaultRes = setDefaultGateway(lockDir, 'legacy-b');
  assert.equal(defaultRes.default_gateway_id, 'legacy-b');
  const afterDelete = deleteGatewayProfile(lockDir, 'legacy-a');
  assert.equal(afterDelete.gateways.some(g => g.id === 'legacy-a'), false);
  const lockSecrets = JSON.parse(fs.readFileSync(path.join(lockDir, 'secrets.json'), 'utf8'));
  assert.equal(lockSecrets['gw:legacy-b'], 'sk-b');
  assert.equal(Object.hasOwn(lockSecrets, 'legacy-b'), false);
});

test('runtime upgrade uses --prefer-online, cleans stale staging files, and falls back past lagging registries', async t => {
  const { installOrUpgradeBackend } = await import('../dist/core/runtimes.js');
  const { runSubprocess } = await import('../dist/core/subprocess.js');
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'runtime-update-cache.json'), JSON.stringify({
    schema_version: 1,
    checked_at: Date.now(),
    registry: 'https://registry.npmjs.org',
    packages: { '@openai/codex': { latest: '0.174.0' } },
  }));

  const calls = [];
  const progressEvents = [];
  const res = await installOrUpgradeBackend('codex', {
    dataDir: dir,
    pluginRoot: dir,
    env: { ...process.env, NPM_CONFIG_USERCONFIG: path.join(dir, 'npmrc') },
    registries: ['https://mirror.example.invalid', 'https://registry.npmjs.org'],
    onProgress: (ev) => { progressEvents.push(ev); },
    runCommand: async (command, args, options) => {
      if (!args.includes('install')) return runSubprocess(command, args, options);
      const reg = args[args.indexOf('--registry') + 1];
      const staleLockPresent = fs.existsSync(path.join(options.cwd, 'package-lock.json'));
      const stalePkgPresent = fs.existsSync(path.join(options.cwd, 'package.json'));
      calls.push({ reg, args: [...args], staleLockPresent, stalePkgPresent });

      const ver = reg.includes('mirror') ? '0.173.0' : '0.174.0';
      fs.writeFileSync(path.join(options.cwd, 'package.json'), JSON.stringify({ dependencies: { '@openai/codex': `^${ver}` } }));
      fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, resolvedVersion: ver }));
      const pkg = path.join(options.cwd, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codex: 'codex.cjs' }, version: ver }));
      fs.writeFileSync(path.join(pkg, 'codex.cjs'), `console.log('${ver}');`);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.installed_version, '0.174.0');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('--prefer-online'));
  assert.ok(!calls[0].args.includes('--prefer-offline'));
  assert.equal(calls[1].staleLockPresent, false);
  assert.equal(calls[1].stalePkgPresent, false);
  assert.ok(progressEvents.length >= 3);
  for (let i = 1; i < progressEvents.length; i += 1) {
    assert.ok(progressEvents[i].pct >= progressEvents[i - 1].pct, `pct regressed: ${progressEvents[i - 1].pct} -> ${progressEvents[i].pct}`);
  }
  for (const ev of progressEvents) {
    assert.doesNotMatch(ev.message || '', /\(\d+\)/);
  }
});

test('runtime upgrade fails and preserves existing runtime if all registries serve older than targetVersion', async t => {
  const { installOrUpgradeBackend } = await import('../dist/core/runtimes.js');
  const dir = tempDir(t);
  const target = path.join(dir, 'runtimes', 'codex');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'sentinel'), '0.173.0-kept');

  const res = await installOrUpgradeBackend('codex', {
    dataDir: dir,
    pluginRoot: dir,
    env: { ...process.env, NPM_CONFIG_USERCONFIG: path.join(dir, 'npmrc') },
    registries: ['https://mirror.example.invalid', 'https://registry.npmjs.org'],
    targetVersion: '0.174.0',
    runCommand: async (_command, args, options) => {
      if (!args.includes('install')) return { exitCode: 0, stdout: '0.173.0', stderr: '' };
      const pkg = path.join(options.cwd, 'node_modules', '@openai', 'codex');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codex: 'codex.cjs' }, version: '0.173.0' }));
      fs.writeFileSync(path.join(pkg, 'codex.cjs'), "console.log('0.173.0');");
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error || '', /0\.173\.0.*0\.174\.0/);
  assert.equal(fs.readFileSync(path.join(target, 'sentinel'), 'utf8'), '0.173.0-kept');
});

test('dsh runtime upgrade also uses --prefer-online and falls back past stale prerelease registries', async t => {
  const { installOrUpgradeBackend } = await import('../dist/core/runtimes.js');
  const { runSubprocess } = await import('../dist/core/subprocess.js');
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'runtime-update-cache.json'), JSON.stringify({
    schema_version: 1,
    checked_at: Date.now(),
    registry: 'https://registry.npmjs.org',
    packages: { '@deepseek-ai/dsh': { latest: '0.2.2-rc.6' } },
  }));

  const calls = [];
  const res = await installOrUpgradeBackend('dsh', {
    dataDir: dir,
    pluginRoot: dir,
    env: { ...process.env, NPM_CONFIG_USERCONFIG: path.join(dir, 'npmrc') },
    registries: ['https://mirror.example.invalid', 'https://registry.npmjs.org'],
    runCommand: async (command, args, options) => {
      if (!args.includes('install')) return runSubprocess(command, args, options);
      const reg = args[args.indexOf('--registry') + 1];
      const staleLockPresent = fs.existsSync(path.join(options.cwd, 'package-lock.json'));
      calls.push({ reg, args: [...args], staleLockPresent });

      const ver = reg.includes('mirror') ? '0.2.2-rc.5' : '0.2.2-rc.6';
      fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, resolvedVersion: ver }));
      const pkg = path.join(options.cwd, 'node_modules', '@deepseek-ai', 'dsh');
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { dsh: 'dsh.cjs' }, version: ver }));
      fs.writeFileSync(path.join(pkg, 'dsh.cjs'), `console.log('${ver}');`);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.installed_version, '0.2.2-rc.6');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('--prefer-online'));
  assert.equal(calls[1].staleLockPresent, false);
});
