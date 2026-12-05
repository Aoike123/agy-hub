const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const test = require('node:test');

const exec = promisify(execFile);
const repo = path.resolve(__dirname, '..');

test('readApprovalDecision handles missing and malformed decisions', async t => {
  const { readApprovalDecision } = await import('../dist/core/approvals.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-approval-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const decision = path.join(root, 'decision.json');
  assert.equal(readApprovalDecision(decision), undefined);
  fs.writeFileSync(decision, '{"outcome":');
  assert.equal(readApprovalDecision(decision), 'unavailable');

  const { syncBuiltinESMExports } = require('node:module');
  const read = fs.readFileSync;
  const race = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === decision) fs.unlinkSync(file);
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(readApprovalDecision(decision), undefined);
  } finally {
    race.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Windows batch subprocess preserves spaces, embedded quotes, and empty arguments', { skip: process.platform !== 'win32' }, async t => {
  const { runSubprocess } = await import('../dist/core/subprocess.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy batch '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const command = path.join(root, 'print %AGY_TEST_NODE% arguments.cmd');
  fs.writeFileSync(command, '@echo off\r\n"%AGY_TEST_NODE%" -p "JSON.stringify(process.argv.slice(1))" -- %*\r\n');
  const args = ['two words', 'a "quoted & spaced" value', 'path with spaces\\', '', '%AGY_TEST_NODE%'];
  const result = await runSubprocess(command, args, { env: { ...process.env, AGY_TEST_NODE: process.execPath } });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

function mcpFixture(backendScript) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy hub's cli-"));
  const dataDir = path.join(root, "agent's data");
  const cli = path.join(root, 'dist', 'cli.mjs');
  const pkg = path.join(dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, 'import ' + JSON.stringify(pathToFileURL(path.join(repo, 'dist', 'cli.mjs')).href) + ';\n');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fixture.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fixture.cjs'), backendScript);
  const env = {
    ...process.env, AGY_HUB_PLUGIN_ROOT: root, AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_CODEX_BIN: '', CODEX_BIN: '', AGY_HUB_DISABLE_AUTO_PULL: '1',
    CODEX_HOME: path.join(root, 'fixture-home'),
  };
  const server = spawn(process.execPath, [path.join(repo, 'dist', 'mcp', 'server.mjs')], {
    cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(server, 'close');
  const lines = createInterface({ input: server.stdout });
  async function start(prompt) {
    const startedLine = once(lines, 'line');
    server.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delegate_start', arguments: {
        PROMPT: prompt, cd: root, backend: 'codex', sandbox: 'read-only', response_mode: 'full',
      } },
    }) + '\n');
    const [line] = await startedLine;
    const result = JSON.parse(line).result.structuredContent;
    assert.equal(result.status, 'running', result.error);
    return result;
  }
  return { root, dataDir, cli, env, server, closed, start };
}

test('MCP background wait command survives shell quoting and returns a receipt; CLI result preserves bytes', async (t) => {
  const { root, dataDir, cli, env, server, closed, start } = mcpFixture(`
    const fs = require('node:fs');
    let input = '';
    process.stdin.setEncoding('utf8').on('data', chunk => input += chunk).on('end', () => {
      const { report, release } = JSON.parse(input);
      // Keep the run active until the separate bounded waiter has expired.
      const watcher = fs.watch(require('node:path').dirname(release), finish);
      const deadline = setTimeout(() => { watcher.close(); process.exitCode = 3; }, 15000);
      function finish() {
        if (!fs.existsSync(release)) return;
        watcher.close();
        clearTimeout(deadline);
        for (const event of [
          { type: 'thread.started', thread_id: 'fixture-session' },
          { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'Still working' } },
          { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: report } },
          { type: 'turn.completed' },
        ]) console.log(JSON.stringify(event));
      }
      finish();
    });
  `);
  const release = path.join(root, 'continue');
  t.after(async () => {
    fs.writeFileSync(release, '');
    server.stdin.end();
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const report = ' \t审查结果 🧪\r\n' + 'Unicode Ω.\r\n'.repeat(240) + '  \r\n\r\n';
  const started = await start(JSON.stringify({ report, release }));
  assert.match(started.wait_command, /--receipt/);
  const options = { cwd: os.tmpdir(), env: { ...env, AGY_HUB_DATA_DIR: path.join(root, 'other') },
    encoding: 'buffer', windowsHide: true, timeout: 10000 };
  const command = process.platform === 'win32'
    ? ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', started.wait_command]]
    : ['/bin/sh', ['-c', started.wait_command]];

  // This is the same single background waiter a host registers. It must not include the report.
  const waiting = exec(command[0], command[1], options);
  const bounded = exec(process.execPath, [cli, 'wait', started.run_id, '--timeout', '0.1', '--data-dir', dataDir], options);
  await assert.rejects(bounded, (err) => {
    assert.equal(err.code, 124);
    assert.equal(JSON.parse(err.stdout).status, 'running');
    assert.equal(JSON.parse(err.stdout).wait_timed_out, true);
    return true;
  });
  fs.writeFileSync(release, '');
  const receipt = JSON.parse((await waiting).stdout);
  assert.equal(receipt.status, 'completed', receipt.error);
  assert.equal(receipt.run_id, started.run_id);
  assert.equal(receipt.SESSION_ID, 'fixture-session');
  assert.equal(receipt.final_output_path, started.final_output_path);
  assert.equal(receipt.agent_messages, undefined);
  assert.ok(!JSON.stringify(receipt).includes('审查结果'));
  assert.deepEqual(fs.readFileSync(receipt.final_output_path), Buffer.from(report));

  const result = await exec(process.execPath, [cli, 'result', started.run_id, '--data-dir', dataDir], options);
  assert.deepEqual(result.stdout, Buffer.from(report));
  const inherited = await exec(process.execPath, [cli, 'wait', started.run_id, '--data-dir', dataDir], options);
  assert.equal(JSON.parse(inherited.stdout).agent_messages, report);
});

test('delegate_start survives immediate MCP server termination', async (t) => {
  const { root, dataDir, cli, env, server, closed, start } = mcpFixture(`
    setTimeout(() => console.log(JSON.stringify({
      type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'survived' }
    })), 200);
  `);
  t.after(async () => {
    server.kill();
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const started = await start('Finish after the MCP server exits');
  server.kill('SIGKILL');
  await closed;
  const { stdout } = await exec(process.execPath, [cli, 'wait', started.run_id, '--timeout', '5', '--data-dir', dataDir], {
    env, windowsHide: true,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.agent_messages, 'survived');
  assert.equal(fs.readFileSync(started.final_output_path, 'utf8'), 'survived');
});

test('buildWaitCommand always uses standard Node.js even inside an Electron host', async () => {
  const { buildWaitCommand } = await import('../dist/core/wait-command.js');
  const prevElectron = process.versions.electron;
  Object.defineProperty(process.versions, 'electron', { value: '35.0.0', configurable: true });
  try {
    const cmd = buildWaitCommand('20261203T014944Z-test01', os.tmpdir(), repo);
    assert.doesNotMatch(cmd, /ELECTRON_RUN_AS_NODE|antigravity/i);
    assert.match(cmd, /node(?:\.exe)?['"]?\s+['"].*dist[\\/]cli\.mjs/i);
  } finally {
    if (prevElectron === undefined) delete process.versions.electron;
    else Object.defineProperty(process.versions, 'electron', { value: prevElectron, configurable: true });
  }
});
