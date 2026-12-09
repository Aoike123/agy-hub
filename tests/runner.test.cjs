const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const runner = import('../dist/core/runner.js');

function fixture(t, codexSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const dataDir = path.join(root, 'data');
  const pkg = path.join(dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), codexSource ?? `
    let task = '';
    process.stdin.setEncoding('utf8').on('data', text => task += text).on('end', () => {
      const { message, phase, commentary, failure, duplicateError, code, delay, marker, completed, holdPipesMs } = JSON.parse(task);
      const args = process.argv.slice(2);
      if (args[args.indexOf('--sandbox') + 1] !== 'read-only') process.exit(13);
      if (holdPipesMs) {
        const grandchild = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + holdPipesMs + ')'], {
          stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,
        });
        grandchild.unref();
      }
      setTimeout(() => {
        if (marker) require('node:fs').writeFileSync(marker, 'completed');
        const lines = [];
        if (args.includes('--image')) {
          const image = args[args.indexOf('--image') + 1];
          lines.push({ type: 'item.completed', item: { type: 'image_view', path: 'fixture-secret-' + image } });
        }
        if (commentary) lines.push({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: commentary } });
        if (message) lines.push({ type: 'item.completed', item: { type: 'agent_message', phase, text: message } });
        if (duplicateError) lines.push({ type: 'error', message: duplicateError });
        if (failure) lines.push({ type: 'turn.failed', error: { message: failure } });
        if (completed) lines.push({ type: 'turn.completed' });
        process.stdout.write(lines.map(line => JSON.stringify(line)).join('\\n'));
        process.exitCode = code || 0;
      }, delay || 0);
    });
  `);
  const options = { dataDir, pluginRoot: root, env: { ...process.env, CODEX_HOME: path.join(root, 'home'),
    AGY_HUB_BROWSER_URL: '', AGY_HUB_BROWSER_SESSION_ID: '',
    AGY_HUB_DEPTH: '', AGY_HUB_MAX_DEPTH: '',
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
  assert.deepEqual(results.map(result => result.agent_messages), cases.map(task => task.message));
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
  assert.equal(fs.readFileSync(result.final_output_path, 'utf8'), '');
  assert.equal((await waitForRun(result.run_id, 0.1, options)).status, 'error');
});

test('a Codex OAuth failure releases the previous patch and keeps the run ID when switching accounts', async t => {
  const { options, request } = fixture(t, [
    "if (require('node:path').basename(process.env.CODEX_HOME) === 'expired') {",
    "  if (process.env.AGY_TEST_PARTIAL) console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'build' } }));",
    "  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'invalid_grant' } }));",
    "} else console.log(JSON.stringify({ type: 'turn.completed' }));",
  ].join('\n'));
  delete options.env.CODEX_HOME;
  const { executeRun } = await runner;
  const { importCodexAuthJson, loadCodexAccountsStore, updateCodexAccount } = await import('../dist/core/codex-accounts.js');
  const addAccount = id => importCodexAuthJson(options.dataDir,
    JSON.stringify({ tokens: { account_id: id, access_token: 'fixture-' + id } }));
  addAccount('expired');
  addAccount('healthy');
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const prepare = codexAdapter.prepareIsolation;
  const attempts = [];
  t.mock.method(codexAdapter, 'prepareIsolation', input => {
    if (attempts.length) assert.equal(fs.existsSync(attempts.at(-1).patchFilePath), false, 'previous patch still exists at preparation');
    const isolation = prepare.call(codexAdapter, input);
    const patchFilePath = path.join(isolation.isolatedHomeDir, 'attempt.patch');
    fs.writeFileSync(patchFilePath, '');
    attempts.push({ runId: input.runId, patchFilePath });
    return { ...isolation, patchFilePath };
  });
  const req = { ...request({}), sandbox: 'workspace-write', browser: false };
  const result = await executeRun(req, options);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.account_switched, true);
  assert.equal(result.codex_account_id, 'healthy');
  assert.deepEqual(attempts.map(a => a.runId), [result.run_id, result.run_id]);
  assert.ok(attempts.every(a => !fs.existsSync(a.patchFilePath)));
  const expired = () => loadCodexAccountsStore(options.dataDir).accounts.find(a => a.id === 'expired');
  assert.equal(expired().auth_invalid_reason, 'invalid_grant');
  assert.equal(expired().cooldown_until, null);

  addAccount('expired');
  options.env.AGY_TEST_PARTIAL = '1';
  const partial = await executeRun(req, options);
  assert.equal(partial.status, 'error');
  assert.equal(partial.error, 'invalid_grant');
  assert.equal(partial.codex_account_id, 'expired');
  assert.equal(partial.quota_exhausted, undefined);
  assert.equal(attempts.length, 3);
  assert.equal(expired().auth_invalid_reason, 'invalid_grant');

  updateCodexAccount(options.dataDir, 'healthy', { enabled: false });
  const blocked = await executeRun(req, options);
  assert.match(blocked.error, /authentication|sign in/i);
  assert.equal(blocked.quota_exhausted, undefined);
  assert.equal(attempts.length, 3);
});

test('an OAuth failure from a running legacy account leaves re-imported credentials valid', async t => {
  const { options, request } = fixture(t);
  delete options.env.CODEX_HOME;
  const { importCodexAuthJson, loadCodexAccountsStore } = await import('../dist/core/codex-accounts.js');
  const auth = token => JSON.stringify({ tokens: { account_id: 'account', access_token: token } });
  const { store } = importCodexAuthJson(options.dataDir, auth('old-token'));
  delete store.accounts[0].auth_generation;
  fs.writeFileSync(path.join(options.dataDir, 'codex-accounts.json'), JSON.stringify(store));
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const prepare = codexAdapter.prepareIsolation;
  t.mock.method(codexAdapter, 'prepareIsolation', input => {
    const prepared = prepare.call(codexAdapter, input);
    importCodexAuthJson(options.dataDir, auth('new-token'));
    return prepared;
  });
  const result = await (await runner).executeRun(request({ failure: 'invalid_grant' }), options);
  assert.equal(result.error, 'invalid_grant');
  const [account] = loadCodexAccountsStore(options.dataDir).accounts;
  assert.equal(account.auth_invalid_at, undefined);
  assert.equal(account.auth_generation, 1);
});

test('a full assignment keeps its unabridged final report across processes and separates commentary', async t => {
  const { options, request } = fixture(t);
  const { startRunBackground, waitForRun } = await runner;
  const message = '  ' + '最终报告。\n'.repeat(800) + '\n';
  const commentary = '检查进行中';
  const started = await startRunBackground({ ...request({ message, commentary, phase: 'final_answer' }),
    response_mode: 'full', return_all_messages: true }, options);
  assert.equal(started.status, 'running');
  assert.equal(path.isAbsolute(started.final_output_path), true);
  assert.equal(path.isAbsolute(started.events_path), true);
  assert.ok(started.wait_command.includes(started.run_id));
  const result = await waitForRun(started.run_id, 3, options);
  assert.equal(result.agent_messages, message);
  assert.deepEqual(result.all_messages, [commentary, message]);
  assert.equal(result.final_output_path, started.final_output_path);
  assert.equal(result.events_path, started.events_path);
  assert.equal(fs.readFileSync(result.final_output_path, 'utf8'), message);
  const summary = await waitForRun(started.run_id, 3, { ...options, responseMode: 'summary' });
  assert.equal(summary.truncated, true);
  const disk = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
    "import { waitForRun } from './dist/core/runner.js'; console.log(JSON.stringify(await waitForRun(process.argv[1], 1)))", started.run_id], {
    cwd: path.resolve(__dirname, '..'), env: { ...options.env, AGY_HUB_DATA_DIR: options.dataDir },
    windowsHide: true, encoding: 'utf8',
  }));
  assert.deepEqual(disk, result);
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
  fs.writeFileSync(path.join(options.dataDir, 'gateway-models-cache.json'), JSON.stringify({
    'test-gateway': { models: ['one', 'two'], image_models: ['two'] },
  }));
  const first = dshAdapter.prepareIsolation({ ...common, model: 'one', reasoningEffort: 'low' });
  const second = dshAdapter.prepareIsolation({ ...common, model: 'two', reasoningEffort: 'high' });
  const noneMapped = dshAdapter.prepareIsolation({ ...common, model: 'one', reasoningEffort: 'none' });
  const ultraMapped = dshAdapter.prepareIsolation({ ...common, model: 'two', reasoningEffort: 'ultra' });
  assert.equal(first.isolatedHomeDir, second.isolatedHomeDir);
  const firstYaml = fs.readFileSync(first.patchFilePath, 'utf8');
  assert.match(firstYaml, /- id: "one"\n\s+reasoningEfforts:/);
  assert.match(firstYaml, /- id: "two"\n\s+input: \["text", "image"\]/);
  assert.match(firstYaml, /reasoningEfforts:\n\s+off: null\n\s+minimal: "minimal"\n\s+low: "low"\n\s+medium: "medium"\n\s+high: "high"\n\s+xhigh: "xhigh"\n\s+max: "max"/);
  assert.match(firstYaml, /model: "one"\n    reasoningEffort: "low"/);
  assert.match(fs.readFileSync(second.patchFilePath, 'utf8'), /model: "two"\n    reasoningEffort: "high"/);
  assert.match(fs.readFileSync(noneMapped.patchFilePath, 'utf8'), /model: "one"\n    reasoningEffort: "off"/);
  assert.match(fs.readFileSync(ultraMapped.patchFilePath, 'utf8'), /model: "two"\n    reasoningEffort: "max"/);
});

test('runner records resolved prompt images, redacts tool references, and retains images on setup failure', async t => {
  const { root, options, request } = fixture(t);
  const { readRunEvents } = await import('../dist/core/history.js');
  const { executeRun } = await runner;
  const name = 'example.png';
  fs.writeFileSync(path.join(options.dataDir, 'secrets.json'), JSON.stringify({ test: 'fixture-secret' }));
  const input = { ...request({ message: 'done' }), image: [name] };
  const result = await executeRun(input, options);
  assert.equal(result.status, 'completed', result.error);
  const events = readRunEvents(options.dataDir, result.run_id);
  const expected = [{ path: path.join(root, name), name, source: 'prompt' }];
  assert.deepEqual(events.find(ev => ev.kind === 'prompt').images, expected);
  const [view] = events.find(ev => ev.kind === 'command_output').images;
  assert.equal(view.source, 'tool');
  assert.match(view.name, /\.png$/);
  assert.doesNotMatch(view.path + view.name, /fixture-secret/);
  const failed = await executeRun({ ...input, gateway: 'missing-gateway' }, options);
  assert.equal(failed.status, 'error');
  assert.deepEqual(readRunEvents(options.dataDir, failed.run_id).find(ev => ev.kind === 'prompt').images, expected);
});

test('Codex resume forwards image flags and streams local tool and generated images', async () => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  const paths = ['workspace/art/input.png', 'workspace/art/output.webp'];
  const cmd = codexAdapter.buildCommand({ prompt: 'inspect', sessionId: 'session', image: paths }, {});
  assert.deepEqual(cmd.args.slice(-7), ['resume', '--image', paths[0], '--image', paths[1], 'session', '-']);
  for (const [item, file, title, source] of [
    [{ type: 'image_view', path: paths[0] }, paths[0], 'Read image', 'tool'],
    [{ type: 'image_generation', saved_path: paths[1], revised_prompt: 'a tree' }, paths[1], 'Generated image', 'generated'],
    [{ type: 'mcp_tool_call', arguments: { path: paths[0] } }, paths[0], null, 'tool'],
    [{ type: 'mcp_tool_call', result: { content: [{ type: 'text', text: paths[1] }] } }, paths[1], null, 'tool'],
  ]) {
    for (const type of ['item.started', 'item.completed']) {
      const [event] = codexAdapter.parseStreamLine(JSON.stringify({ type, item }), state).events;
      assert.equal(event.kind, type === 'item.started' ? 'command' : 'command_output');
      if (title) assert.equal(event.title, title);
      assert.deepEqual(event.images, [{ path: file, name: path.basename(file), source }]);
      if (item.type === 'image_view') assert.match(event.command, /^view_image .*input\.png$/);
      if (item.type === 'image_generation') assert.equal(event.text, 'a tree');
    }
  }
});

test('Codex injects Chrome MCP launch overrides and browser instructions only in writable runs', async t => {
  const { options, root } = fixture(t, `
    let prompt = '';
    process.stdin.setEncoding('utf8').on('data', chunk => prompt += chunk).on('end', () => {
      const text = JSON.stringify({ args: process.argv.slice(2), prompt });
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text } }));
    });
  `);
  const browserPath = path.join(root, 'browser with spaces');
  const npxDir = path.join(options.dataDir, 'runtimes', '_npm', 'package', 'bin');
  fs.mkdirSync(npxDir, { recursive: true });
  fs.writeFileSync(path.join(npxDir, 'npx-cli.js'), '');
  fs.writeFileSync(path.join(options.dataDir, 'config.json'), JSON.stringify({ browser_path: browserPath }));
  Object.assign(options.env, { npm_lifecycle_script: 'untrusted lifecycle script', NODE_PATH: 'untrusted modules' });
  const { executeRun } = await runner;
  const run = async (sandbox, browser) => {
    const result = await executeRun({ cd: root, prompt: 'inspect', backend: 'codex', sandbox, browser, response_mode: 'full' }, options);
    assert.equal(result.status, 'completed', result.error);
    return JSON.parse(result.agent_messages);
  };
  const active = await run('workspace-write', true);
  const overrides = active.args.filter((arg, i) => active.args[i - 1] === '-c' && arg.startsWith('mcp_servers.chrome.'));
  assert.equal(overrides.length, 7);
  const setting = name => {
    const prefix = 'mcp_servers.chrome.' + name + '=';
    return overrides.find(arg => arg.startsWith(prefix)).slice(prefix.length);
  };
  assert.equal(JSON.parse(setting('default_tools_approval_mode')), 'approve');
  assert.equal(Number(setting('startup_timeout_sec')), 30);
  assert.equal(Number(setting('tool_timeout_sec')), 86400);
  assert.equal(setting('required'), 'true');
  assert.ok(path.isAbsolute(JSON.parse(setting('command'))));
  const [gate, nodeBin, npx, ...args] = JSON.parse(setting('args'));
  assert.equal(path.basename(gate), 'chrome-mcp-gate.js');
  assert.ok(path.isAbsolute(nodeBin));
  assert.equal(path.basename(npx), 'npx-cli.js');
  assert.deepEqual(args, ['-y', 'chrome-devtools-mcp@0.12.0', '--headless', '--isolated', '--no-category-emulation',
    '--no-category-performance', '--no-category-network', '--executablePath', browserPath]);
  assert.match(setting('env'), /"AGY_HUB_RUN_ID" = /);
  assert.match(setting('env'), /"AGY_HUB_CHROME_INSTRUCTIONS" = /);
  assert.match(setting('env'), /"npm_lifecycle_script" = ""/);
  assert.match(setting('env'), /"NODE_PATH" = ""/);
  assert.ok(setting('env').includes('"INIT_CWD" = ' + JSON.stringify(fs.realpathSync(options.env.CODEX_HOME))));
  assert.equal(active.prompt, 'inspect');
  for (const [sandbox, browser] of [['read-only', true], ['workspace-write', false]]) {
    const inactive = await run(sandbox, browser);
    assert.equal(inactive.prompt, 'inspect');
    assert.ok(!inactive.args.some(arg => arg.startsWith('mcp_servers.chrome.')));
  }
  const { resolveChromeMcpLaunchSpec } = await import('../dist/backends/chrome-mcp.js');
  const remote = resolveChromeMcpLaunchSpec({ ...options, isolatedHomeDir: root, browserUrl: 'http://localhost:9222' });
  assert.deepEqual(remote.args.slice(3, 5), ['--browserUrl', 'http://localhost:9222']);
  assert.ok(!remote.args.includes('--isolated') && !remote.args.includes('--headless'));
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const readOnly = codexAdapter.buildCommand({ sandbox: 'read-only', prompt: 'inspect', cd: root, image: [] },
    { browserEnabled: true, chromeMcp: remote });
  assert.equal(readOnly.stdinText, 'inspect');
  assert.ok(!readOnly.args.some(arg => arg.startsWith('mcp_servers.chrome.')));
});

test('missing npx leaves the Codex browser disabled', async t => {
  const { root, options } = fixture(t);
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { syncBuiltinESMExports } = require('node:module');
  const exists = fs.existsSync;
  const mock = t.mock.method(fs, 'existsSync', candidate => path.basename(candidate) !== 'npx-cli.js' && exists(candidate));
  syncBuiltinESMExports();
  try {
    const prepared = codexAdapter.prepareIsolation({
      dataDir: options.dataDir, baseEnv: { CODEX_HOME: root }, gateway: { protocol: 'native-oauth' },
      browser: true, sandbox: 'workspace-write',
    });
    assert.equal(prepared.chromeMcp, null);
    assert.equal(prepared.browserEnabled, false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('browser bridge releases the sidecar that served ensure after its descriptor is replaced', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  const file = path.join(options.dataDir, 'browser-bridge.json');
  const a = { pid: process.pid, url: 'http://127.0.0.1:8401', token: 'a'.repeat(32) };
  const b = { pid: process.pid, url: 'http://127.0.0.1:8402', token: 'b'.repeat(32) };
  fs.writeFileSync(file, JSON.stringify(a));
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.headers['x-agy-bridge-token'], JSON.parse(init.body)]);
    if (url.endsWith('/ensure')) {
      fs.writeFileSync(file, JSON.stringify(b));
      return Response.json({ ok: true, browser_url: 'http://127.0.0.1:9222', session: { session_id: 'tab' } });
    }
    return Response.json({ ok: true });
  });
  fs.writeFileSync(options.env.CODEX_HOME, 'force preparation failure after ensure');
  const result = await executeRun({ ...request({}), sandbox: 'workspace-write', browser: true,
    browser_session_id: 'tab', browser_source_run_id: 'original' }, options);
  assert.equal(result.status, 'error');
  assert.deepEqual(calls, [
    [a.url + '/api/browser/ensure', a.token, { run_id: result.run_id, session_id: 'tab', expected_run_id: 'original', sandbox: 'workspace-write' }],
    [a.url + '/api/browser/release', a.token, { run_id: result.run_id }],
  ]);
});

test('Codex streams non-image MCP calls and native searches through start and completion', async () => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  for (const [item, tool, command] of [
    [{ server: 'chrome', tool: 'navigate_page', arguments: { url: 'about:blank' } }, 'mcp__chrome__navigate_page', 'Browse about:blank'],
    [{ tool: 'mcp__chrome__new_page', arguments: '{"url":"about:blank"}' }, 'mcp__chrome__new_page', 'Browse about:blank'],
    [{ server: 'chrome', tool: 'take_screenshot' }, 'mcp__chrome__take_screenshot', 'Screenshot'],
    [{ tool: 'mcp__chrome__take_snapshot' }, 'mcp__chrome__take_snapshot', 'Snapshot page'],
    [{ server: 'chrome', tool: 'press_key' }, 'mcp__chrome__press_key', 'Browser · press key'],
    [{ server: 'docs', tool: 'lookup' }, 'docs:lookup', 'docs:lookup'],
    [{ type: 'web_search', query: ' search terms ' }, 'web_search', 'Search search terms'],
    [{ type: 'web_search' }, 'web_search', 'Search'],
  ]) {
    for (const type of ['item.started', 'item.completed']) {
      const completed = type === 'item.completed';
      const result = completed ? { content: [{ type: 'text', text: 'tool result' }] } : null;
      const { events } = codexAdapter.parseStreamLine(JSON.stringify({
        type, item: { id: 'call', type: 'mcp_tool_call', ...item, result },
      }), state);
      assert.equal(events.length, 1);
      const [event] = events;
      assert.deepEqual([event.kind, event.tool, event.command], [completed ? 'command_output' : 'command', tool, command]);
      if (tool === 'web_search') assert.equal(event.title, 'Search');
      else if (completed) assert.equal(event.text, 'tool result');
      assert.equal(event.images, undefined);
    }
  }
});

test('Codex saves only recognized MCP image bytes to content-addressed files in the isolated home', async t => {
  const { root, options } = fixture(t);
  const { createHash } = require('node:crypto');
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const samples = [
    [Buffer.from('89504e470d0a1a0a', 'hex'), 'png', 'image/png'],
    [Buffer.from('ffd8ffdb', 'hex'), 'jpg', 'image/jpeg'],
    [Buffer.from('RIFF1234WEBP'), 'webp', 'image/webp'],
    [Buffer.from('GIF89a'), 'gif', 'image/gif'],
  ];
  const block = bytes => ({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' });
  const content = [...samples.map(([bytes]) => block(bytes)), block(samples[0][0]), block(Buffer.from('not an image')), block(Buffer.from('BM'))];
  const item = { type: 'mcp_tool_call', tool: 'mcp__chrome__take_screenshot', result: { content } };
  const line = JSON.stringify({ type: 'item.completed', item });
  for (let i = 0; i < 2; i++) {
    const [event] = codexAdapter.parseStreamLine(line, createAdapterStreamState(), root).events;
    assert.equal(event.images.length, samples.length);
    for (const [index, [bytes, ext, mime]] of samples.entries()) {
      const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '.' + ext;
      const file = path.join(fs.realpathSync(root), 'captured', name);
      assert.deepEqual(event.images[index], { path: file, name, source: 'tool', mime, bytes: bytes.length });
      assert.deepEqual(fs.readFileSync(file), bytes);
    }
  }
  assert.equal(fs.readdirSync(path.join(root, 'captured')).length, samples.length);
  assert.equal(fs.existsSync(path.join(options.dataDir, 'attachments')), false);
});

test('runner persists Codex collab participants, trimmed titles and browser session IDs in order', async t => {
  const title = 'Review the parser and check the expected output for each protocol event';
  const collab = { type: 'collab_tool_call', tool: 'spawn_agent', sender_thread_id: 'parent', receiver_thread_ids: ['child'],
    prompt: '   ' + title + '   ' };
  const rows = [
    { type: 'item.started', item: collab },
    { type: 'item.completed', item: { ...collab, tool: 'wait', receiver_thread_ids: ['child', 'peer'] } },
    { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'chrome', tool: 'take_snapshot', browser_session_id: 'tab-3' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
  ];
  const { options, request } = fixture(t, 'process.stdin.resume(); console.log(' + JSON.stringify(rows.map(row => JSON.stringify(row)).join('\n')) + ');');
  const result = await (await runner).executeRun(request({}), options);
  assert.equal(result.status, 'completed', result.error);
  const events = fs.readFileSync(result.events_path, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.kind);
  assert.deepEqual(events.map(ev => ev.seq), events.map((_, i) => i + 1));
  const agents = events.filter(ev => ev.tool === 'subagent');
  assert.deepEqual(agents.map(ev => [ev.kind, ev.agent_id]), [['command', 'child'], ['command_output', 'child'], ['command_output', 'peer']]);
  for (const event of agents) {
    assert.equal(event.parent_agent_id, 'parent');
    assert.equal(event.agent_title, title.slice(0, 48).trimEnd());
  }
  assert.equal(events.find(ev => ev.tool === 'mcp__chrome__take_snapshot').browser_session_id, 'tab-3');
});

test('DSH appends image instructions only to stdin and retains full read_image metadata', async () => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const file = 'workspace/art/first.png';
  const input = { prompt: 'compare', image: [file, 'second.png'] };
  const { stdinText, args } = dshAdapter.buildCommand(input, { imageCapable: true });
  assert.equal(stdinText, 'compare\n\n[Attached image files — call `read_image` on these paths before answering:]\n- ' + file + '\n- second.png');
  assert.equal(input.prompt, 'compare');
  assert.ok(!args.includes(file));
  const state = createAdapterStreamState();
  const parse = payload => dshAdapter.parseStreamLine(JSON.stringify({ callId: 'read1', ...payload }), state).events[0];
  const ref = { path: file, name: 'first.png', source: 'tool' };
  const call = parse({ type: 'tool_call', tool: 'read_image', input: { path: file } });
  assert.equal(call.title, 'Read image');
  assert.deepEqual(call.images, [ref]);
  const output = parse({ type: 'tool_result', result: '<path>/art/first.png</path>\n<content>\nimage/png image, 32x24 px, 160 bytes\n</content>' });
  assert.equal(output.kind, 'command_output');
  assert.deepEqual(output.images, [{ ...ref, path: '/art/first.png', width: 32, height: 24, mime: 'image/png', bytes: 160 }]);
  parse({ type: 'tool_call', tool: 'read_image', input: { file_path: file } });
  assert.equal(parse({ type: 'tool_result', status: 'error', error: 'missing' }).images, undefined);
});

test('DSH browser labels preserve tool names and merge images per session and call', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const { root } = fixture(t);
  const state = createAdapterStreamState();
  const parse = payload => dshAdapter.parseStreamLine(JSON.stringify(payload), state, root).events;
  for (const [action, input, command] of [
    ['navigate_page', { url: 'https://example.test/' }, 'Browse https://example.test/'],
    ['new_page', { url: 'about:blank' }, 'Browse about:blank'],
    ['take_screenshot', {}, 'Screenshot'], ['take_snapshot', {}, 'Snapshot page'],
    ['press_key', {}, 'Browser · press key'],
  ]) {
    const tool = 'mcp__chrome__' + action;
    const [event] = parse({ type: 'tool_call', tool, input: JSON.stringify(input) });
    assert.deepEqual([event.command, event.tool], [command, tool]);
  }
  const callId = 'shared';
  const tool = 'mcp__chrome__take_screenshot';
  const file = path.join(root, 'shot.png');
  const attachment = path.join(root, 'attachment.png');
  const image = path => ({ path, mime_type: 'image/png' });
  const ref = filePath => ({ path: filePath, name: path.basename(filePath), source: 'tool', mime: 'image/png' });
  const [shot] = parse({ type: 'tool_call', callId, tool, input: { filePath: 'shot.png' } });
  assert.equal(shot.command, 'Screenshot shot.png');
  assert.equal(shot.images, undefined);
  assert.deepEqual(parse({ stream_tap: 'tool_media', call_id: callId, tool_name: tool,
    images: [image(attachment), image(file), image(attachment)] }), []);
  const child = { callId, agent_id: 'child' };
  parse({ type: 'subagent_tool_call', ...child, tool: 'read_image', input: { path: file } });
  const [read] = parse({ type: 'subagent_tool_result', ...child, images: [image(file), image(file)],
    result: '<content>2x3 px, 20 bytes</content>' });
  assert.deepEqual(read.images, [{ ...ref(file), width: 2, height: 3, bytes: 20 }]);
  const [output] = parse({ type: 'tool_result', callId, result: 'saved' });
  assert.deepEqual([output.kind, output.tool, output.text], ['command_output', tool, 'saved']);
  assert.deepEqual(output.images, [ref(attachment), ref(file)]);
  parse({ type: 'tool_call', callId, tool, input: { filePath: 'missing.png' } });
  assert.equal(parse({ type: 'tool_result', callId, status: 'error' })[0].images, undefined);
  parse({ type: 'tool_call', callId, tool, input: { filePath: 'saved.png' } });
  assert.equal(parse({ type: 'tool_result', callId })[0].images[0].path, path.join(root, 'saved.png'));
});

test('DSH effort uses the accepted levels for each known model', async () => {
  const { clampDshEffort } = await import('../dist/core/model-efforts.js');
  for (const [model, expected] of [['deepseek-v4.1-flash', 'max'], ['kimi-k3.1-pro', 'max'], ['minimax-m4', 'xhigh'], ['glm-5.3-flash', 'xhigh'], ['step-5', 'xhigh']]) {
    assert.equal(clampDshEffort(model.toUpperCase(), ' XHIGH '), expected);
    for (const low of ['none', 'off', 'minimal']) assert.equal(clampDshEffort(model, low), 'low');
    assert.equal(clampDshEffort(model, 'ultra'), 'max');
    assert.equal(clampDshEffort(model, ''), '');
  }
  assert.equal(clampDshEffort('other', ' ULTRA '), 'ultra');
});

test('runner rejects cache-only models and records the effort sent to DSH after model configuration', async t => {
  const { root, options } = fixture(t);
  const pkg = path.join(options.dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), `
    const patch = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
    if (!patch.includes('model: "kimi-k3.1-pro"') || !patch.includes('reasoningEffort: "max"')) process.exit(2);
    let prompt = '';
    process.stdin.on('data', s => prompt += s).on('end', () => {
      if (!prompt.includes('[Attached image files') || !prompt.includes('\\n- sample.png') || prompt.includes('mcp__chrome__') || !patch.includes('id: mcp-chrome')) process.exit(3);
      console.log(JSON.stringify({ type: 'final', text: 'done ' + process.env.AGY_HUB_DEEPSEEK_SEARCH_KEY }));
    });
  `);
  Object.assign(options.env, { AGY_HUB_DSH_BIN: '', DSH_BIN: '', AGY_FIXTURE_KEY: 'fixture' });
  const local = {
    id: 'local', protocol: 'openai-completions', base_url: 'http://localhost',
    auth_type: 'env', secret_ref: 'AGY_FIXTURE_KEY', models: ['other'], default_model: 'other',
  };
  const search = { id: 'search', protocol: 'openai-completions', base_url: 'https://api.deepseek.com',
    auth_type: 'env', secret_ref: 'SEARCH_FIXTURE_KEY', deepseek_official: true };
  const saveGateways = () => fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({ gateways: [local, search] }));
  saveGateways();
  options.env.SEARCH_FIXTURE_KEY = 'private-search-fixture';
  fs.writeFileSync(path.join(options.dataDir, 'gateway-models-cache.json'), JSON.stringify({ local: { models: ['kimi-k3.1-pro'] } }));
  const cd = path.join(root, 'workspace');
  fs.mkdirSync(cd);
  const request = { prompt: 'test', cd, backend: 'dsh', gateway: 'local',
    model: 'kimi-k3.1-pro', image: ['sample.png'], browser: true, reasoning_effort: 'xhigh' };
  const { executeRun } = await runner;
  const cacheOnly = await executeRun(request, options);
  assert.equal(cacheOnly.status, 'error');
  assert.match(cacheOnly.error, /Model "kimi-k3\.1-pro" is not exposed on DSH gateway "local"/);
  local.models.push('kimi-k3.1-pro');
  saveGateways();
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.reasoning_effort, 'max');
  const records = fs.readFileSync(path.join(options.dataDir, 'history.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(records.filter(r => r.run_id === result.run_id).map(r => r.reasoning_effort), ['max', 'max']);
  for (const file of [result.events_path, result.final_output_path, path.join(options.dataDir, 'history.jsonl')]) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-search-fixture/);
  }
  const rejected = await (await runner).startRunBackground({ prompt: 'inspect', cd: root, backend: 'dsh',
    gateway: 'local', model: 'other', image: ['sample.png'], browser: true }, options);
  assert.equal(rejected.status, 'error');
  assert.match(rejected.error, /does not support image input.*minimax-m4/);
});

test('a read-only global setting applies to the actual backend command', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  fs.writeFileSync(path.join(options.dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'read-only' }));
  const result = await executeRun({ ...request({ message: 'audit' }), sandbox: 'workspace-write', yolo: true }, options);
  assert.equal(result.status, 'completed');
  assert.equal(result.sandbox, 'read-only');
});

function browserFixture(t, source) {
  const { root, options } = fixture(t);
  const cd = path.join(root, 'workspace');
  fs.mkdirSync(cd);
  const pkg = path.join(options.dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), source);
  Object.assign(options.env, { AGY_HUB_DSH_BIN: '', DSH_BIN: '', LOCAL_GATEWAY_KEY: 'test-key' });
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({ gateways: [{
    id: 'local', protocol: 'openai-completions', base_url: 'http://localhost', auth_type: 'env', secret_ref: 'LOCAL_GATEWAY_KEY',
  }] }));
  return { options, request: { prompt: 'test', cd, backend: 'dsh', gateway: 'local', browser: true } };
}

test('explicit worker options take precedence over stale inherited browser and approval settings', async t => {
  const { options, request } = browserFixture(t, [
    "const yaml = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');",
    "const policy = process.argv[process.argv.indexOf('--approval-policy') + 1];",
    "console.log(JSON.stringify({ type: 'final', text: [yaml.includes('id: mcp-chrome'), policy].join(' ') }));",
  ].join('\n'));
  options.env.AGY_HUB_WORKER_BROWSER = '1';
  options.env.AGY_HUB_WORKER_APPROVAL_POLICY = 'ask';
  const result = await (await runner).executeRun({ ...request, browser: false, approval_policy: 'never' },
    { ...options, parentOverrides: [] });
  assert.equal(result.agent_messages, 'false never');
});

test('a second overlapping approval extends the idle keepalive past the first deadline', async t => {
  const { RunStreamRecorder } = await import('../dist/core/history.js');
  const { options, request } = browserFixture(t, [
    "function emit(id) { console.log(JSON.stringify({ type: 'approval_requested', approval_id: id })); }",
    "emit('approval_one');",
    "setTimeout(() => emit('approval_two'), 100);",
    "setTimeout(() => console.log(JSON.stringify({ type: 'final', text: 'done' })), 1550);",
  ].join('\n'));
  options.env.AGY_HUB_APPROVAL_TIMEOUT_MS = '1000';
  const clock = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => clock() + offset);
  const emit = RunStreamRecorder.prototype.emitEvent;
  t.mock.method(RunStreamRecorder.prototype, 'emitEvent', function (event) {
    const result = emit.call(this, event);
    if (event.kind === 'approval_requested') offset += 10000;
    return result;
  });
  const result = await (await runner).executeRun({ ...request, browser: false, approval_policy: 'ask', timeout_seconds: 1 }, options);
  assert.equal(offset, 20000);
  assert.equal(result.status, 'completed', result.error);
});

for (const status of ['completed', 'error', 'timeout', 'cancelled']) {
  test('browser process tree is cleaned up on ' + status, async t => {
    const { options, request } = browserFixture(t, [
      "const fs = require('node:fs');",
      "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: process.platform === 'win32', stdio: 'ignore', windowsHide: true });",
      "child.unref();",
      "fs.writeFileSync('child.pid', String(child.pid));",
      "console.log(JSON.stringify({ type: 'status', phase: 'turn_start' }));",
      status === 'completed' ? [
        "let prompt = ''; process.stdin.setEncoding('utf8').on('data', part => prompt += part).on('end', () => {",
        "  console.log(JSON.stringify({ type: 'final', text: prompt.split('\\n')[0] }));",
        "});",
      ].join('\n')
        : status === 'error' ? 'process.exitCode = 2;' : 'setInterval(() => {}, 5000);',
    ].join('\n'));
    const marker = path.join(request.cd, 'child.pid');
    const controller = new AbortController();
    const timer = setInterval(() => {
      if (status === 'cancelled' && fs.existsSync(marker)) controller.abort();
    }, 30);
    t.after(() => clearInterval(timer));
    const result = await (await runner).executeRun({ ...request, timeout_seconds: status === 'timeout' ? 3 : 10 },
      { ...options, signal: controller.signal });
    assert.equal(result.status, status, result.error);
    if (status === 'completed') assert.equal(result.agent_messages, request.prompt);
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    try {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (err.code === 'ESRCH') break;
          throw err;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });
}

test('detached DSH keeps a pending approval alive and persists redacted tool, agent and approval fields', async t => {
  const { root, options } = fixture(t);
  const { listPendingApprovals, writeApprovalDecision } = await import('../dist/core/approvals.js');
  const { readRunEvents } = await import('../dist/core/history.js');
  const { startRunBackground, waitForRun } = await runner;
  const pkg = path.join(options.dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), `
    (async () => {
      const patch = require('node:fs').readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
      if (process.argv[process.argv.indexOf('--approval-policy') + 1] !== 'ask') process.exit(2);
      const bridgeUrl = JSON.parse(patch.match(/id: agy-hub-approval-bridge\\s+name: (.+)/)[1]);
      const listeners = new Map();
      (await import(bridgeUrl)).apply({ on: (name, fn) => listeners.set(name, fn) });
      const session = { id: 'worker-session' };
      listeners.get('session/event')(session, { type: 'tool/call', data: { callId: 'build', arguments: JSON.stringify({ command: 'build ' + process.env.AGY_HUB_API_KEY }) } });
      const outcome = await listeners.get('approval/request')({ agent: { session }, toolName: 'pwsh', callId: 'build', reason: 'approve ' + process.env.AGY_HUB_API_KEY });
      console.log(JSON.stringify({ type: 'subagent_tool_call', tool: 'read', agent_id: 'child', parent_agent_id: session.id, callId: 'c' }));
      console.log(JSON.stringify({ type: 'final', text: outcome }));
    })().catch(err => { console.error(err); process.exitCode = 1; });
  `);
  Object.assign(options.env, { AGY_HUB_DSH_BIN: '', DSH_BIN: '', LOCAL_GATEWAY_KEY: 'private-test-key', AGY_HUB_APPROVAL_TIMEOUT_MS: '10000' });
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({ gateways: [{
    id: 'local', protocol: 'openai-completions', base_url: 'http://localhost', auth_type: 'env', secret_ref: 'LOCAL_GATEWAY_KEY',
  }] }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const started = await startRunBackground({ prompt: 'build', cd: workspace, backend: 'dsh', gateway: 'local',
    sandbox: 'read-only', approval_policy: 'ask', timeout_seconds: 1 }, options);
  assert.equal(started.status, 'running', started.error);
  const run = started.run_id;
  const deadline = Date.now() + 5000;
  let req;
  while (!req && Date.now() < deadline) {
    [req] = listPendingApprovals(options.dataDir, run);
    if (!req) await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.ok(req, 'Expected an approval from the worker');
  await new Promise(resolve => setTimeout(resolve, 1400));
  writeApprovalDecision(options.dataDir, run, req.id, 'allowed-once');
  const result = await waitForRun(run, 5, options);
  assert.equal(result.status, 'completed', result.error);
  const events = readRunEvents(options.dataDir, run);
  const approval = events.filter(e => e.approval_id === req.id);
  assert.deepEqual(approval.map(e => [e.kind, e.tool]), [['approval_requested', 'pwsh'], ['approval_decided', 'pwsh']]);
  assert.equal(approval[1].text, 'allowed-once');
  assert.match(approval[0].command, /^build /);
  assert.doesNotMatch(JSON.stringify(events), /private-test-key/);
  const child = events.find(e => e.agent_id === 'child');
  assert.equal(child.parent_agent_id, 'worker-session');
  assert.equal(child.tool, 'read');
  assert.equal(fs.existsSync(path.join(options.dataDir, 'approvals', run)), false);
});

test('detached worker retains the parent sandbox and model after config changes', async t => {
  const { root, options, request } = fixture(t);
  const config = path.join(options.dataDir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ default_sandbox: 'read-only', default_model: 'parent-model' }));
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({
    gateways: [
      { id: 'codex-native', protocol: 'native-oauth', auth_type: 'native' },
      { id: 'worker-gateway', protocol: 'anthropic-messages', base_url: 'http://localhost' },
    ],
  }));
  const workerConfig = {
    default_sandbox: 'danger-full-access', default_model: 'worker-model', default_gateway_id: 'worker-gateway',
    model_params: { 'codex:parent-model': { reasoning_effort: 'high', override_caller: true } },
  };
  fs.mkdirSync(path.join(root, 'dist'));
  const cli = require('node:url').pathToFileURL(path.resolve(__dirname, '../dist/cli.mjs')).href;
  fs.writeFileSync(path.join(root, 'dist', 'cli.mjs'), [
    "import { writeFileSync } from 'node:fs';",
    'writeFileSync(' + JSON.stringify(config) + ', ' + JSON.stringify(JSON.stringify(workerConfig)) + ');',
    'await import(' + JSON.stringify(cli) + ');',
  ].join('\n'));
  const { startRunBackground, waitForRun } = await runner;
  const started = await startRunBackground({ ...request({ message: 'checked' }), backend: 'auto',
    sandbox: 'workspace-write', yolo: true }, options);
  assert.equal(started.status, 'running', started.error);
  assert.equal(started.sandbox, 'read-only');
  const result = await waitForRun(started.run_id, 5, options);
  assert.equal(result.status, 'completed', result.error);
  for (const field of ['backend', 'gateway_id', 'model', 'reasoning_effort', 'sandbox']) {
    assert.equal(result[field], started[field], field);
  }
});

test('legacy global default_reasoning_effort and lock_reasoning_effort do not override unspecified or caller effort', async t => {
  const { options, request } = fixture(t);
  const { prepareRunSetup } = await runner;
  fs.mkdirSync(options.dataDir, { recursive: true });
  fs.writeFileSync(path.join(options.dataDir, 'responsibilities.json'), JSON.stringify({
    schema_version: 1,
    preset: 'custom',
    rules: [],
  }));
  fs.writeFileSync(path.join(options.dataDir, 'config.json'), JSON.stringify({
    default_reasoning_effort: 'medium',
    lock_reasoning_effort: true,
  }));
  const unspecified = prepareRunSetup(request({ message: 'check' }), options);
  assert.equal(unspecified.effectiveEffort, '');
  const callerLow = prepareRunSetup({ ...request({ message: 'check' }), reasoning_effort: 'low' }, options);
  assert.equal(callerLow.effectiveEffort, 'low');
});

test('dispatching a grouped role uses the active member under DSH priority and Codex quota fallback', async t => {
  const { options, root } = fixture(t);
  const { prepareRunSetup } = await runner;
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({
    gateways: [{ id: 'gw', protocol: 'openai-completions', base_url: 'http://localhost', models: ['kimi-k3.1-pro'] }],
  }));
  const config = buildPresetConfig('flagship', { usage_priority: 'dsh' });
  const configPath = path.join(options.dataDir, 'responsibilities.json');
  const dispatch = () => {
    const setup = prepareRunSetup({ cd: root, prompt: 'dispatch', responsibility_id: 'hard-fix' }, options);
    return [setup.responsibility.id, setup.backend, setup.gateway.id, setup.effectiveModel, setup.effectiveEffort];
  };
  const kimi = ['hard-fix-dsh', 'dsh', 'gw', '', 'max'];
  fs.writeFileSync(configPath, JSON.stringify(config));
  assert.deepEqual(dispatch(), kimi);
  fs.writeFileSync(configPath, JSON.stringify({ ...config, usage_priority: 'codex' }));
  fs.writeFileSync(path.join(options.dataDir, 'quota-guard.json'), JSON.stringify({ paused: true, resets_at: Date.now() + 60_000 }));
  assert.deepEqual(dispatch(), kimi);
  fs.writeFileSync(configPath, JSON.stringify({ ...config, usage_priority: 'codex', auto_substitute: false }));
  assert.throws(dispatch, /Codex 暂不可用，职责 "hard-fix" 已暂停派发/);
});

test('unknown and disabled explicit responsibilities are refused by both run entry points', async t => {
  const { options, root } = fixture(t, "console.log(JSON.stringify({ type: 'turn.completed' }));");
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const { executeRun, startRunBackground } = await runner;
  const config = buildPresetConfig('flagship');
  config.rules.find(rule => rule.id === 'hard-fix').enabled = false;
  fs.writeFileSync(path.join(options.dataDir, 'responsibilities.json'), JSON.stringify(config));
  for (const run of [executeRun, startRunBackground]) {
    for (const id of ['hard-fix', 'unknown-rule']) {
      const result = await run({ cd: root, backend: 'codex', prompt: 'test', responsibility_id: id, browser: false }, options);
      assert.equal(result.status, 'error');
      assert.ok(result.error.includes(id), result.error);
    }
  }
});

test('responsibility rule danger-full-access sandbox applies when global sandbox is not read-only', async t => {
  const { options, request } = fixture(t);
  const { prepareRunSetup } = await runner;
  fs.mkdirSync(options.dataDir, { recursive: true });
  fs.writeFileSync(path.join(options.dataDir, 'responsibilities.json'), JSON.stringify({
    schema_version: 1,
    preset: 'custom',
    rules: [{
      id: 'full-rule',
      name: 'Full sandbox rule',
      enabled: true,
      priority: 10,
      match_description: 'Needs full access',
      path_globs: [],
      owner: 'worker',
      backend: 'codex',
      gateway_id: '',
      model: '',
      sandbox: 'danger-full-access',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '',
    }],
  }));
  fs.writeFileSync(path.join(options.dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'workspace-write' }));
  const fullSetup = prepareRunSetup({ ...request({ message: 'run' }), responsibility_id: 'full-rule', sandbox: undefined }, options);
  assert.equal(fullSetup.effectiveSandbox, 'danger-full-access');

  fs.writeFileSync(path.join(options.dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'read-only' }));
  const roSetup = prepareRunSetup({ ...request({ message: 'run' }), responsibility_id: 'full-rule', sandbox: undefined }, options);
  assert.equal(roSetup.effectiveSandbox, 'read-only');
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

test('a child error settles the run even if close has not fired', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  const cp = require('node:child_process');
  const { PassThrough } = require('node:stream');
  const { syncBuiltinESMExports } = require('node:module');
  const child = new cp.ChildProcess();
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  let closed = false;
  const spawn = t.mock.method(cp, 'spawn', () => {
    queueMicrotask(() => {
      child.emit('error', new Error('fixture spawn error'));
      setImmediate(() => { closed = true; child.emit('close', 1); });
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const result = await executeRun(request({}), options);
  assert.equal(result.error, 'fixture spawn error');
  assert.equal(closed, false);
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

test('a finished backend reports its final unterminated JSON while a descendant holds its output pipes', async t => {
  const { root, options, request } = fixture(t);
  const { executeRun } = await runner;
  const marker = path.join(root, 'output-written');
  if (process.platform === 'win32') {
    const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'final output' } });
    const script = [
      "$p = New-Object Diagnostics.ProcessStartInfo",
      "$p.UseShellExecute = $false",
      "$p.CreateNoWindow = $true",
      "$p.WorkingDirectory = [IO.Path]::GetTempPath()",
      "$p.FileName = 'powershell.exe'",
      "$p.Arguments = '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 5'",
      "[void][Diagnostics.Process]::Start($p)",
      `[IO.File]::WriteAllText('${marker.replaceAll("'", "''")}', 'ready')`,
      `[Console]::Write('${message}')`,
    ].join('\n');
    const cmdPath = path.join(root, 'backend.cmd');
    fs.writeFileSync(cmdPath, '@echo off\r\npowershell.exe -NoProfile -NonInteractive -EncodedCommand ' +
      Buffer.from(script, 'utf16le').toString('base64') + '\r\n');
    options.env.AGY_HUB_CODEX_BIN = cmdPath;
  }
  const result = await executeRun({
    ...request({ message: 'final output', holdPipesMs: 5000, marker }), timeout_seconds: 30,
  }, options);
  assert.equal(result.status, 'completed');
  assert.equal(result.agent_messages, 'final output');
  assert.ok(Date.now() - fs.statSync(marker).mtimeMs < 3000, 'an inherited pipe should not extend the run until the descendant exits');
});

test('a deadline missed while the host was unavailable reports both the limit and wall-clock elapsed time', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  const wallClock = Date.now;
  let elapsedDuringPause = 0;
  t.mock.method(Date, 'now', () => wallClock() + elapsedDuringPause);
  const resultPromise = executeRun({ ...request({ message: 'late', delay: 2000 }), timeout_seconds: 5 }, options);
  const timer = setTimeout(() => { elapsedDuringPause = 60000; }, 100);
  t.after(() => clearTimeout(timer));
  const result = await resultPromise;
  assert.equal(result.status, 'timeout');
  assert.equal(result.timed_out, true);
  assert.match(result.error, /5s.*6\ds/);
});

test('identical error and turn.failed events are deduplicated in final result.error', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  const msg = 'This content was flagged for possible cybersecurity risk.';
  const result = await executeRun(request({ duplicateError: msg, failure: msg }), options);
  assert.equal(result.status, 'error');
  assert.equal(result.error, msg);
  assert.equal(result.retryable, false);
});

test('ongoing streaming output keeps Codex and DSH alive past idle timeout and 0 disables timeout', async t => {
  const { options, request } = fixture(t);
  const { executeRun } = await runner;
  const { updateRuntimeConfig, loadRuntimeConfig } = await import('../dist/core/config.js');
  const pkgCodex = path.join(options.dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  fs.writeFileSync(path.join(pkgCodex, 'fake.cjs'), `
    let input = '';
    process.stdin.setEncoding('utf8').on('data', c => input += c).on('end', () => {
      let step = 0;
      const iv = setInterval(() => {
        step += 1;
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'step ' + step } }));
        if (step >= 4) {
          clearInterval(iv);
          console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'codex alive' } }));
          console.log(JSON.stringify({ type: 'turn.completed' }));
        }
      }, 350);
    });
  `);
  const codexRes = await executeRun({ ...request({}), timeout_seconds: 1 }, options);
  assert.equal(codexRes.status, 'completed');
  assert.equal(codexRes.agent_messages, 'codex alive');

  const pkgDsh = path.join(options.dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkgDsh, { recursive: true });
  fs.writeFileSync(path.join(pkgDsh, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkgDsh, 'fake.cjs'), `
    const mode = process.env.DSH_TEST_MODE || 'stream';
    if (mode === 'refusal') {
      console.log(JSON.stringify({ type: 'error', message: 'Content Exists Risk' }));
      process.exit(1);
    }
    let step = 0;
    const iv = setInterval(() => {
      step += 1;
      console.log(JSON.stringify({ type: 'thinking', text: 'think ' + step }));
      if (step >= 4) {
        clearInterval(iv);
        console.log(JSON.stringify({ type: 'assistant', text: 'dsh alive' }));
        console.log(JSON.stringify({ type: 'final' }));
      }
    }, 350);
  `);
  options.env.AGY_HUB_DSH_BIN = '';
  options.env.DSH_BIN = '';
  options.env.AGY_FIXTURE_KEY = 'unused-fixture';
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({ gateways: [{
    id: 'test-gw', name: 'test', protocol: 'openai-completions', enabled: true,
    base_url: 'http://localhost', auth_type: 'env', secret_ref: 'AGY_FIXTURE_KEY', default_model: 'test', models: ['test'],
  }] }));

  const dshRes = await executeRun({ ...request({}), backend: 'dsh', gateway: 'test-gw', timeout_seconds: 1 }, options);
  assert.equal(dshRes.status, 'completed');
  assert.equal(dshRes.agent_messages, 'dsh alive');

  updateRuntimeConfig({ timeout_seconds: 0 }, { dataDir: options.dataDir, pluginRoot: options.pluginRoot, env: options.env });
  assert.equal(loadRuntimeConfig({ dataDir: options.dataDir, includeToml: false, env: options.env }).timeout_seconds, 0);
  const unlimitedRes = await executeRun({ ...request({}), backend: 'dsh', gateway: 'test-gw' }, options);
  assert.equal(unlimitedRes.status, 'completed');

  const refusedRes = await executeRun({ ...request({}), backend: 'dsh', gateway: 'test-gw' }, {
    ...options, env: { ...options.env, DSH_TEST_MODE: 'refusal' },
  });
  assert.equal(refusedRes.status, 'error');
  assert.equal(refusedRes.retryable, false);
});

test('DSH stream tap emits live thinking_delta and text_delta and dshAdapter maps tools and callIds', async () => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const { installStreamTap } = await import('../dist/backends/dsh-stream-tap.js');

  const listeners = new Map();
  const tapLines = [];
  const dispose = installStreamTap(
    { on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev); } },
    (chunk) => tapLines.push(JSON.parse(chunk)),
  );
  const emitFrame = listeners.get('agent/assistant-stream');
  assert.equal(typeof emitFrame, 'function');
  emitFrame({ frame: { type: 'start' } });
  emitFrame({ frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'Analyze ' } } });
  emitFrame({ frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'shaders' } } });
  emitFrame({ frame: { type: 'chunk', chunk: { type: 'block-end', block: { type: 'reasoning' } } } });
  emitFrame({ frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'Done!' } } });
  emitFrame({ frame: { type: 'end' } });
  dispose();

  assert.deepEqual(tapLines, [
    { type: 'stream_reset' },
    { type: 'thinking_delta', text: 'Analyze shaders' },
    { type: 'text_delta', text: 'Done!' },
  ]);

  const state = createAdapterStreamState();
  const d1 = dshAdapter.parseStreamLine(JSON.stringify({ type: 'thinking_delta', text: 'Analyze ' }), state);
  const d2 = dshAdapter.parseStreamLine(JSON.stringify({ type: 'thinking_delta', text: 'shaders' }), state);
  assert.equal(d1.events[0].raw_type, 'item.updated');
  assert.equal(d1.events[0].text, 'Analyze ');
  assert.equal(d2.events[0].raw_type, 'item.delta');
  assert.equal(d2.events[0].text, 'shaders');

  const globCall = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_call', callId: 'c1', tool: 'glob', input: { pattern: '**/*.ts', path: 'd:/repo/src/core' },
  }), state);
  assert.equal(globCall.events[0].kind, 'command');
  assert.equal(globCall.events[0].title, 'Search');
  assert.equal(globCall.events[0].command, 'glob **/*.ts in src/core');

  const writeCall = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_call', callId: 'c2', tool: 'write', input: { file_path: 'd:/repo/out/index.html', content: '<html/>' },
  }), state);
  assert.equal(writeCall.events[0].title, 'Write');
  assert.equal(writeCall.events[0].command, 'write out/index.html');

  const todoCall = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_call', callId: 'c3', tool: 'todo_write', input: { todos: [{ content: 'Build shaders', status: 'completed' }] },
  }), state);
  assert.equal(todoCall.events[0].kind, 'step');
  assert.equal(todoCall.events[0].title, 'Todo list');
  assert.match(todoCall.events[0].text, /^\[x\] Build shaders$/);

  const todoRes = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_result', callId: 'c3', status: 'completed', result: 'ok',
  }), state);
  assert.equal(todoRes.events.length, 0);

  const globRes = dshAdapter.parseStreamLine(JSON.stringify({
    type: 'tool_result', callId: 'c1', status: 'completed', result: 'src/core/a.ts',
  }), state);
  assert.equal(globRes.events[0].kind, 'command_output');
  assert.equal(globRes.events[0].title, 'Search');
  assert.equal(globRes.events[0].command, 'glob **/*.ts in src/core');

  const { codexAdapter } = await import('../dist/backends/codex.js');
  const codexState = createAdapterStreamState();
  const codexReasonDelta = codexAdapter.parseStreamLine(JSON.stringify({
    type: 'item.updated', item: { id: 'r1', type: 'reasoning', text: '**Inspect**\nChecking...' },
  }), codexState);
  assert.equal(codexReasonDelta.events[0].title, 'Reasoning');
  assert.equal(codexReasonDelta.events[0].raw_type, 'item.updated');
  const codexMsgDelta = codexAdapter.parseStreamLine(JSON.stringify({
    type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: 'Draft answer...' },
  }), codexState);
  assert.equal(codexMsgDelta.events[0].title, 'Drafting response');
  assert.equal(codexMsgDelta.events[0].raw_type, 'item.updated');
});

test('DSH deduplicates trimmed final messages using fixed-size SHA-256 IDs', async () => {
  const { createHash } = require('node:crypto');
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  const text = '長文🙂'.repeat(3000);
  const parse = (type, value) => dshAdapter.parseStreamLine(JSON.stringify({ type, text: value }), state);
  assert.equal(parse('text', '  ' + text + '\n').events.length, 1);
  assert.deepEqual([...state.seenMessageIds], ['dsh-text:' + createHash('sha256').update(text).digest('hex')]);
  const duplicate = parse('final', text);
  assert.deepEqual(duplicate.events, []);
  assert.deepEqual(duplicate.finalMessages, [text]);
  assert.equal(parse('final', text + '!').events[0].text, text + '!');
});

test('DSH keeps leading whitespace and resets each stream at its own boundaries', async () => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  const parse = (type, text, extra) => dshAdapter.parseStreamLine(JSON.stringify({ type, text, ...extra }), state)
    .events.map(e => [e.raw_type, e.text]);
  assert.deepEqual(parse('thinking_delta', ' \n'), []);
  assert.deepEqual(parse('text_delta', '\t'), []);
  assert.deepEqual(parse('thinking_delta', 'plan'), [['item.updated', ' \nplan']]);
  assert.deepEqual(parse('text_delta', 'answer'), [['item.updated', '\tanswer']]);
  parse('subagent_tool_call', '', { agent_id: 'child', tool: 'glob' });
  assert.deepEqual(parse('text_delta', ' '), [['item.delta', ' ']]);
  parse('thinking', 'plan');
  assert.deepEqual(parse('thinking_delta', 'again'), [['item.updated', 'again']]);
  assert.deepEqual(parse('text_delta', 'more'), [['item.delta', 'more']]);
  parse('text', 'answer more');
  assert.deepEqual(parse('text_delta', 'next'), [['item.updated', 'next']]);
  assert.deepEqual(parse('thinking_delta', ' step'), [['item.delta', ' step']]);
  for (const [type, extra] of [['stream_reset'], ['status', { phase: 'step_start' }], ['status', { phase: 'turn_start' }],
    ['tool_call', { tool: 'glob' }], ['final']]) {
    parse(type, '', extra);
    assert.deepEqual(parse('thinking_delta', 'R'), [['item.updated', 'R']]);
    assert.deepEqual(parse('text_delta', 'T'), [['item.updated', 'T']]);
  }
  parse('stream_reset');
  assert.deepEqual(parse('thinking_delta', '  '), []);
  parse('stream_reset');
  assert.deepEqual(parse('thinking_delta', 'R'), [['item.updated', 'R']]);
});

test('teamwork auto subagent defaults to false while delegate and explicit overrides stay honored', async t => {
  const { options, root } = fixture(t);
  const { prepareRunSetup } = await runner;
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  updateRuntimeConfig({ subagent_policy: 'auto' }, { dataDir: options.dataDir, pluginRoot: options.pluginRoot, env: options.env });
  const base = { cd: root, prompt: 'parallel implementation', backend: 'codex', sandbox: 'workspace-write' };
  assert.equal(prepareRunSetup({ ...base, source: 'teamwork' }, options).subagentEnabled, false);
  assert.equal(prepareRunSetup({ ...base, prompt: '<!-- teamwork-source -->\n## 契约与不变量\n## 文件边界', source: undefined }, options).subagentEnabled, false);
  assert.equal(prepareRunSetup({ ...base, source: 'teamwork', subagent: true }, options).subagentEnabled, true);
  assert.equal(prepareRunSetup({ ...base, source: 'delegate' }, options).subagentEnabled, true);
  updateRuntimeConfig({ subagent_policy: 'always' }, { dataDir: options.dataDir, pluginRoot: options.pluginRoot, env: options.env });
  assert.equal(prepareRunSetup({ ...base, source: 'teamwork' }, options).subagentEnabled, true);
});

test('wait_agent deadlock circuit breaker terminates hung waits with a retryable recovery hint', async t => {
  const { options, request } = fixture(t, `
    let task = '';
    process.stdin.setEncoding('utf8').on('data', text => task += text).on('end', () => {
      const wait = id => {
        console.log(JSON.stringify({ type: 'item.started', item: { id, type: 'mcp_tool_call', tool: 'wait_agent', arguments: {} } }));
        setTimeout(() => {
          console.log(JSON.stringify({ type: 'item.completed', item: { id, type: 'mcp_tool_call', tool: 'wait_agent',
            status: 'completed', result: { content: [{ type: 'text', text: '{"timedOut":true}' }] } } }));
        }, 25);
      };
      wait('wait-1');
      setTimeout(() => wait('wait-2'), 35);
      setInterval(() => {}, 1000);
    });
  `);
  options.env.AGY_HUB_WAIT_DEADLOCK_LIMIT = '2';
  options.env.AGY_HUB_WAIT_DEADLOCK_MS = '40';
  const { executeRun } = await runner;
  const result = await executeRun(request({}), options);
  assert.equal(result.status, 'error');
  assert.match(result.error, /Subagent wait_agent deadlock detected \(2 consecutive timeouts over \d+s\)/i);
  assert.match(result.error, /subagent: false/i);
  assert.equal(result.retryable, true);
  assert.match(result.recovery_hint, /Retry with subagent: false/i);
  const receipt = JSON.parse(fs.readFileSync(result.events_path.replace(/\.jsonl$/, '.result.json'), 'utf8'));
  assert.deepEqual([receipt.retryable, /subagent: false/.test(receipt.recovery_hint)], [true, true]);
});

test('dsh_session_mode persists in config and locks continuations to original session mode', async t => {
  const { root, options } = fixture(t);
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const { prepareRunSetup } = await runner;

  fs.mkdirSync(options.dataDir, { recursive: true });
  fs.writeFileSync(path.join(options.dataDir, 'gateways.json'), JSON.stringify({
    default_gateway_id: 'ds',
    gateways: [{
      id: 'ds', name: 'DeepSeek', protocol: 'openai-completions', enabled: true,
      base_url: 'http://localhost', auth_type: 'env', secret_ref: 'AGY_DSH_KEY', default_model: 'deepseek-chat', models: ['deepseek-chat'],
    }],
  }));

  assert.equal(loadRuntimeConfig({ dataDir: options.dataDir, env: {} }).dsh_session_mode, 'standard');
  updateRuntimeConfig({ dsh_session_mode: 'compact' }, { dataDir: options.dataDir, pluginRoot: root });
  assert.equal(loadRuntimeConfig({ dataDir: options.dataDir, env: { AGY_HUB_DSH_SESSION_MODE: 'standard' } }).dsh_session_mode, 'compact');
  assert.throws(() => updateRuntimeConfig({ dsh_session_mode: 'invalid' }, { dataDir: options.dataDir, pluginRoot: root }), /Unsupported dsh_session_mode/);

  const updated = updateRuntimeConfig({ dsh_session_mode: 'ptc' }, { dataDir: options.dataDir, pluginRoot: root });
  assert.equal(updated.dsh_session_mode, 'ptc');
  assert.equal(loadRuntimeConfig({ dataDir: options.dataDir, env: {} }).dsh_session_mode, 'ptc');

  fs.writeFileSync(path.join(options.dataDir, 'history.jsonl'), [
    JSON.stringify({ run_id: 'r-std', event: 'run.finished', status: 'completed', backend: 'dsh', session_id: 'sess-std', dsh_session_mode: 'standard' }),
    JSON.stringify({ run_id: 'r-legacy', event: 'run.finished', status: 'completed', backend: 'dsh', session_id: 'sess-legacy' }),
    JSON.stringify({ run_id: 'r-failed-cont', event: 'run.finished', status: 'error', is_continuation: true, backend: 'dsh', session_id: 'sess-legacy', parent_session_id: 'sess-legacy', dsh_session_mode: 'ptc' }),
    JSON.stringify({ run_id: 'r-failed-only', event: 'run.finished', status: 'error', is_continuation: true, backend: 'dsh', session_id: 'sess-failed-only', parent_session_id: 'sess-failed-only', dsh_session_mode: 'standard' }),
  ].join('\n') + '\n');

  const freshSetup = prepareRunSetup({ cd: root, backend: 'dsh', gateway: 'ds', prompt: 'new task' }, options);
  assert.equal(freshSetup.effectiveDshSessionMode, 'ptc');

  const resumeStd = prepareRunSetup({ cd: root, backend: 'dsh', gateway: 'ds', session_id: 'sess-std', prompt: 'continue' }, options);
  assert.equal(resumeStd.effectiveDshSessionMode, 'standard');

  const resumeConflicting = prepareRunSetup({ cd: root, backend: 'dsh', gateway: 'ds', session_id: 'sess-std', dsh_session_mode: 'ptc', prompt: 'override' }, options);
  assert.equal(resumeConflicting.effectiveDshSessionMode, 'standard');
  assert.ok(resumeConflicting.overridesApplied.includes('dsh_session_mode'));

  const resumeLegacy = prepareRunSetup({ cd: root, backend: 'dsh', gateway: 'ds', session_id: 'sess-legacy', prompt: 'continue legacy' }, options);
  assert.equal(resumeLegacy.effectiveDshSessionMode, 'compact');

  const resumeFailedOnly = prepareRunSetup({ cd: root, backend: 'dsh', gateway: 'ds', session_id: 'sess-failed-only', prompt: 'retry failed' }, options);
  assert.equal(resumeFailedOnly.effectiveDshSessionMode, 'ptc');
});
