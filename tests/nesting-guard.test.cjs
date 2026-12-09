const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');

const REPO_ROOT = resolve(__dirname, '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.mjs');

function tempDir(t, prefix = 'agy-nesting-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'file.txt'), 'base\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function setupLoggedFakeBackends(dataDir, logPath) {
  const dshPkg = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(dshPkg, { recursive: true });
  writeFileSync(join(dshPkg, 'package.json'), JSON.stringify({ bin: 'dsh.cjs', version: '1.0.0' }));
  writeFileSync(join(dshPkg, 'dsh.cjs'), `
    const fs = require('node:fs');
    let prompt = '';
    process.stdin.setEncoding('utf8').on('data', c => prompt += c).on('end', () => {
      const patchIdx = process.argv.indexOf('--patch');
      const patch = patchIdx !== -1 ? fs.readFileSync(process.argv[patchIdx + 1], 'utf8') : '';
      const resumeIdx = process.argv.indexOf('--session-id');
      const sid = resumeIdx !== -1 ? process.argv[resumeIdx + 1] : 'dsh-sess-' + Math.random().toString(16).slice(2, 8);
      fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
        backend: 'dsh',
        argv: process.argv.slice(2),
        patch,
        depth: process.env.AGY_HUB_DEPTH ?? null,
        parentRunId: process.env.AGY_HUB_PARENT_RUN_ID ?? null,
        runId: process.env.AGY_HUB_RUN_ID ?? null,
        prompt,
      }) + '\\n');
      console.log(JSON.stringify({ type: 'session', sessionId: sid }));
      console.log(JSON.stringify({ type: 'final', text: 'dsh ok' }));
    });
  `);

  const codexPkg = join(dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  mkdirSync(codexPkg, { recursive: true });
  writeFileSync(join(codexPkg, 'package.json'), JSON.stringify({ bin: 'codex.cjs', version: '1.0.0' }));
  writeFileSync(join(codexPkg, 'codex.cjs'), `
    const fs = require('node:fs');
    let prompt = '';
    process.stdin.setEncoding('utf8').on('data', c => prompt += c).on('end', () => {
      fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
        backend: 'codex',
        argv: process.argv.slice(2),
        depth: process.env.AGY_HUB_DEPTH ?? null,
        parentRunId: process.env.AGY_HUB_PARENT_RUN_ID ?? null,
        prompt,
      }) + '\\n');
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-sess-' + Math.random().toString(16).slice(2, 8) }));
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'codex ok' } }));
      console.log(JSON.stringify({ type: 'turn.completed' }));
    });
  `);

  writeFileSync(join(dataDir, 'gateways.json'), JSON.stringify({
    default_gateway_id: 'chat',
    gateways: [
      {
        id: 'chat', name: 'Chat', protocol: 'openai-completions',
        base_url: 'http://localhost', auth_type: 'env', secret_ref: 'AGY_TEST_KEY',
        default_model: 'deepseek-test', models: ['deepseek-test'], preferred_backend: 'dsh', enabled: true,
      },
      {
        id: 'codex-native', name: 'Codex', protocol: 'openai-responses',
        base_url: 'http://localhost', auth_type: 'env', secret_ref: 'AGY_TEST_KEY',
        default_model: 'gpt-test', models: ['gpt-test'], preferred_backend: 'codex', enabled: true,
      },
    ],
  }));
}

function makeEnv(dataDir, extra = {}) {
  return {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_PLUGIN_ROOT: REPO_ROOT,
    AGY_HUB_DISABLE_AUTO_PULL: '1',
    AGY_TEST_KEY: 'test-key',
    AGY_HUB_CODEX_BIN: '',
    AGY_HUB_DSH_BIN: '',
    AGY_HUB_DEPTH: '',
    AGY_HUB_MAX_DEPTH: '',
    AGY_HUB_PARENT_RUN_ID: '',
    ...extra,
  };
}

function runWaveWait(waveId, dataDir, env) {
  const res = spawnSync(process.execPath, [CLI_PATH, 'wait', '--wave', waveId, '--timeout', '15', '--poll-ms', '40', '--receipt', '--data-dir', dataDir], {
    env, encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: res.stdout.trim() ? JSON.parse(res.stdout) : null };
}

function readLogs(logPath) {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('nesting module parses depth, resolves capped max depth, checks limits, and writes child env', async () => {
  const {
    DEFAULT_MAX_NESTING_DEPTH,
    HARD_MAX_NESTING_DEPTH,
    parseNestingDepth,
    resolveMaxNestingDepth,
    checkNestingDepth,
    applyChildNestingEnv,
  } = await import('../dist/core/nesting.js');

  assert.equal(DEFAULT_MAX_NESTING_DEPTH, 1);
  assert.equal(HARD_MAX_NESTING_DEPTH, 3);

  assert.equal(parseNestingDepth({}), 0);
  assert.equal(parseNestingDepth({ AGY_HUB_DEPTH: '  ' }), 0);
  assert.equal(parseNestingDepth({ AGY_HUB_DEPTH: '-1' }), 0);
  assert.equal(parseNestingDepth({ AGY_HUB_DEPTH: 'abc' }), 0);
  assert.equal(parseNestingDepth({ AGY_HUB_DEPTH: '2' }), 2);

  assert.equal(resolveMaxNestingDepth({}), 1);
  assert.equal(resolveMaxNestingDepth({ AGY_HUB_MAX_DEPTH: 'bad' }), 1);
  assert.equal(resolveMaxNestingDepth({ AGY_HUB_MAX_DEPTH: '0' }), 0);
  assert.equal(resolveMaxNestingDepth({ AGY_HUB_MAX_DEPTH: '2' }), 2);
  assert.equal(resolveMaxNestingDepth({ AGY_HUB_MAX_DEPTH: '99' }), 3);

  assert.deepEqual(checkNestingDepth({}), { ok: true, depth: 0, maxDepth: 1 });
  const blocked = checkNestingDepth({ AGY_HUB_DEPTH: '1' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.depth, 1);
  assert.equal(blocked.maxDepth, 1);
  assert.match(blocked.error, /AGY_HUB_DEPTH=1, max=1/);
  assert.match(blocked.recovery_hint, /AGY_HUB_MAX_DEPTH/);

  assert.deepEqual(checkNestingDepth({ AGY_HUB_DEPTH: '1', AGY_HUB_MAX_DEPTH: '2' }), { ok: true, depth: 1, maxDepth: 2 });

  const childEnv = {};
  applyChildNestingEnv(childEnv, { AGY_HUB_DEPTH: '1' }, 'run-parent-123');
  assert.equal(childEnv.AGY_HUB_DEPTH, '2');
  assert.equal(childEnv.AGY_HUB_PARENT_RUN_ID, 'run-parent-123');

  const noRunIdEnv = {};
  applyChildNestingEnv(noRunIdEnv, {});
  assert.equal(noRunIdEnv.AGY_HUB_DEPTH, '1');
  assert.equal(noRunIdEnv.AGY_HUB_PARENT_RUN_ID, undefined);
});

test('parallel wave auto-disables built-in subagents, headless DSH disables agent-team, and send preserves subagent choices', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  const logPath = join(root, 'calls.jsonl');
  mkdirSync(dataDir);
  mkdirSync(repoDir);
  initGitRepo(repoDir);
  setupLoggedFakeBackends(dataDir, logPath);

  const env = makeEnv(dataDir);
  const ctx = { dataDir, pluginRoot: REPO_ROOT, env };
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const { handleDispatch, handleSend } = await import('../dist/core/orchestrator.js');
  const { prepareRunSetup } = await import('../dist/core/runner.js');
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { readWave } = await import('../dist/core/wave-board.js');

  updateRuntimeConfig({ subagent_policy: 'auto', dsh_session_mode: 'standard' }, { dataDir, pluginRoot: REPO_ROOT, env });

  // Headless DSH always disables tool-agent-team and agent-team even when subagent: true
  const isolated = dshAdapter.prepareIsolation({
    dataDir,
    gateway: { id: 'chat', protocol: 'openai-completions', enabled: true, base_url: 'http://localhost', models: ['deepseek-test'], default_model: 'deepseek-test' },
    secret: 'test-key',
    model: 'deepseek-test',
    sandbox: 'workspace-write',
    dshSessionMode: 'standard',
    subagent: true,
    baseEnv: {},
  });
  const forcedPatch = readFileSync(isolated.patchFilePath, 'utf8');
  assert.match(forcedPatch, /- id: tool-agent-team\r?\n\s+disabled: true/);
  assert.match(forcedPatch, /- id: agent-team\r?\n\s+disabled: true/);
  assert.doesNotMatch(forcedPatch, /- id: tool-subagent\r?\n\s+disabled: true/);

  // Single writable dispatch still keeps subagentEnabled = true under subagent_policy='auto'
  assert.equal(prepareRunSetup({ prompt: 'single', cd: repoDir, backend: 'codex', sandbox: 'workspace-write' }, { dataDir, pluginRoot: REPO_ROOT, env }).subagentEnabled, true);

  // Batch parallel wave under auto disables built-in subagents for Codex and DSH unless explicitly overridden
  const waveRes = await handleDispatch({
    cd: repoDir,
    goal: 'Parallel wave',
    tasks: [
      { name: 'cx', prompt: 'WAVE:CODEX', backend: 'codex', sandbox: 'workspace-write' },
      { name: 'ds', prompt: 'WAVE:DSH', backend: 'dsh', sandbox: 'workspace-write' },
      { name: 'ds-explicit', prompt: 'WAVE:EXPLICIT', backend: 'dsh', sandbox: 'workspace-write', subagent: true },
    ],
  }, ctx);
  assert.equal(waveRes.success, true, waveRes.error);
  assert.equal(runWaveWait(waveRes.wave_id, dataDir, env).status, 0);

  let logs = readLogs(logPath);
  const cxInit = logs.find((l) => l.backend === 'codex' && l.prompt.includes('WAVE:CODEX'));
  const dsInit = logs.find((l) => l.backend === 'dsh' && l.prompt.includes('WAVE:DSH'));
  const dsExp = logs.find((l) => l.backend === 'dsh' && l.prompt.includes('WAVE:EXPLICIT'));
  assert.ok(cxInit && dsInit && dsExp);
  assert.ok(cxInit.argv.includes('features.multi_agent=false'));
  assert.ok(cxInit.argv.includes('features.multi_agent_v2=false'));
  assert.match(dsInit.patch, /- id: tool-subagent\r?\n\s+disabled: true/);
  assert.doesNotMatch(dsExp.patch, /- id: tool-subagent\r?\n\s+disabled: true/);
  assert.match(dsExp.patch, /- id: tool-agent-team\r?\n\s+disabled: true/);
  assert.match(dsExp.patch, /- id: agent-team\r?\n\s+disabled: true/);

  // Background dispatch propagates AGY_HUB_DEPTH=1 (not 2) and AGY_HUB_PARENT_RUN_ID=<run_id>
  assert.equal(cxInit.depth, '1');
  assert.equal(dsInit.depth, '1');
  assert.equal(dsInit.parentRunId, dsInit.runId);
  assert.equal(cxInit.parentRunId, waveRes.workers.find((w) => w.name === 'cx').run_id);

  // Send resume on multi-worker wave preserves wave auto-suppression for cx/ds and explicit subagent:true for ds-explicit
  const sendCx = await handleSend({ wave_id: waveRes.wave_id, name: 'cx', message: 'SEND:WAVE_CX' }, ctx);
  assert.equal(sendCx.success, true, sendCx.error);
  assert.equal(runWaveWait(waveRes.wave_id, dataDir, env).status, 0);
  logs = readLogs(logPath);
  const cxResumed = logs.find((l) => l.backend === 'codex' && l.prompt.includes('SEND:WAVE_CX'));
  assert.ok(cxResumed.argv.includes('features.multi_agent=false'));

  // Single worker wave: starts with subagentEnabled=true; adding a 2nd worker disables auto subagent; explicit subagent:false persists across send
  const singleFalse = await handleDispatch({
    cd: repoDir, name: 'cx-off', prompt: 'SINGLE:CX_OFF', backend: 'codex', sandbox: 'workspace-write', subagent: false,
  }, ctx);
  assert.equal(singleFalse.success, true, singleFalse.error);
  assert.equal(readWave(dataDir, singleFalse.wave_id).workers['cx-off'].subagent, false);
  assert.equal(runWaveWait(singleFalse.wave_id, dataDir, env).status, 0);

  const sendCxOff = await handleSend({ wave_id: singleFalse.wave_id, name: 'cx-off', message: 'SEND:CX_OFF' }, ctx);
  assert.equal(sendCxOff.success, true, sendCxOff.error);
  assert.equal(runWaveWait(singleFalse.wave_id, dataDir, env).status, 0);
  logs = readLogs(logPath);
  const cxOffResumed = logs.find((l) => l.backend === 'codex' && l.prompt.includes('SEND:CX_OFF'));
  assert.ok(cxOffResumed.argv.includes('features.multi_agent=false'));

  // Appending a 2nd worker to an existing 1-worker wave auto-disables subagent
  const singleAuto = await handleDispatch({
    cd: repoDir, name: 'first', prompt: 'SINGLE:AUTO', backend: 'codex', sandbox: 'workspace-write',
  }, ctx);
  assert.equal(singleAuto.success, true, singleAuto.error);
  assert.equal(runWaveWait(singleAuto.wave_id, dataDir, env).status, 0);
  const appendSecond = await handleDispatch({
    wave_id: singleAuto.wave_id, cd: repoDir, name: 'second', prompt: 'APPEND:SECOND', backend: 'codex', sandbox: 'workspace-write',
  }, ctx);
  assert.equal(appendSecond.success, true, appendSecond.error);
  assert.equal(runWaveWait(singleAuto.wave_id, dataDir, env).status, 0);
  logs = readLogs(logPath);
  const firstCall = logs.find((l) => l.backend === 'codex' && l.prompt.includes('SINGLE:AUTO'));
  const secondCall = logs.find((l) => l.backend === 'codex' && l.prompt.includes('APPEND:SECOND'));
  assert.equal(firstCall.argv.includes('features.multi_agent=false'), false);
  assert.equal(secondCall.argv.includes('features.multi_agent=false'), true);
});

test('depth guard blocks nested dispatch, send, and executeRun at AGY_HUB_DEPTH >= maxDepth and allows raised max', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  const logPath = join(root, 'calls.jsonl');
  mkdirSync(dataDir);
  mkdirSync(repoDir);
  initGitRepo(repoDir);
  setupLoggedFakeBackends(dataDir, logPath);

  const { handleDispatch, handleSend } = await import('../dist/core/orchestrator.js');
  const { executeRun, prepareRunSetup } = await import('../dist/core/runner.js');

  const depth1Env = makeEnv(dataDir, { AGY_HUB_DEPTH: '1' });
  const wavesDir = join(dataDir, 'waves');
  const worktreesDir = join(dataDir, 'worktrees');

  // Blocked at handleDispatch without creating wave/worktree artifacts
  const blockedDispatch = await handleDispatch({
    cd: repoDir,
    tasks: [
      { name: 'a', prompt: 'edit a', backend: 'dsh', sandbox: 'workspace-write' },
      { name: 'b', prompt: 'edit b', backend: 'dsh', sandbox: 'workspace-write' },
    ],
  }, { dataDir, pluginRoot: REPO_ROOT, env: depth1Env });
  assert.equal(blockedDispatch.success, false);
  assert.equal(blockedDispatch.error_code, 'nesting_depth_exceeded');
  assert.equal(blockedDispatch.depth, 1);
  assert.equal(blockedDispatch.max_depth, 1);
  assert.equal(existsSync(wavesDir), false);
  assert.equal(existsSync(worktreesDir), false);

  // Blocked at handleSend
  const blockedSend = await handleSend({ name: 'a', message: 'resume', cd: repoDir }, { dataDir, pluginRoot: REPO_ROOT, env: depth1Env });
  assert.equal(blockedSend.success, false);
  assert.equal(blockedSend.error_code, 'nesting_depth_exceeded');

  // Blocked at prepareRunSetup & executeRun
  assert.throws(() => prepareRunSetup({ prompt: 'test', cd: repoDir, backend: 'dsh' }, { dataDir, pluginRoot: REPO_ROOT, env: depth1Env }), /nesting depth limit reached/i);
  const execBlocked = await executeRun({ prompt: 'test', cd: repoDir, backend: 'dsh' }, { dataDir, pluginRoot: REPO_ROOT, env: depth1Env });
  assert.equal(execBlocked.success, false);
  assert.match(execBlocked.error, /nesting depth limit reached/i);
  assert.match(execBlocked.recovery_hint || '', /AGY_HUB_MAX_DEPTH/);

  // Raising AGY_HUB_MAX_DEPTH=2 allows depth 1 dispatch, increments child to AGY_HUB_DEPTH=2, and blocks depth 2
  const raisedEnv = makeEnv(dataDir, { AGY_HUB_DEPTH: '1', AGY_HUB_MAX_DEPTH: '2' });
  const allowed = await handleDispatch({
    cd: repoDir, name: 'level2', prompt: 'DEPTH:CHECK', backend: 'dsh', sandbox: 'workspace-write',
  }, { dataDir, pluginRoot: REPO_ROOT, env: raisedEnv });
  assert.equal(allowed.success, true, allowed.error);
  assert.equal(runWaveWait(allowed.wave_id, dataDir, raisedEnv).status, 0);
  const entry = readLogs(logPath).find((l) => l.prompt.includes('DEPTH:CHECK'));
  assert.equal(entry.depth, '2');

  const depth2Blocked = await handleDispatch({
    cd: repoDir, name: 'level3', prompt: 'SHOULD_BLOCK', backend: 'dsh',
  }, { dataDir, pluginRoot: REPO_ROOT, env: makeEnv(dataDir, { AGY_HUB_DEPTH: '2', AGY_HUB_MAX_DEPTH: '2' }) });
  assert.equal(depth2Blocked.success, false);
  assert.equal(depth2Blocked.error_code, 'nesting_depth_exceeded');
});

test('createWorkerWorktree blocks nested worktree creation inside an existing agy-hub worktree', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(dataDir);
  mkdirSync(repoDir);
  initGitRepo(repoDir);

  const { createWorkerWorktree } = await import('../dist/core/worktree.js');
  const outer = await createWorkerWorktree({ dataDir, repoCd: repoDir, waveId: 'wave-outer', workerName: 'worker-1' });
  assert.equal(outer.ok, true);

  const nested = await createWorkerWorktree({ dataDir, repoCd: outer.handle.worktree_path, waveId: 'wave-inner', workerName: 'worker-2' });
  assert.equal(nested.ok, false);
  assert.match(nested.fallbackReason, /nested worktree/i);
  assert.equal(existsSync(join(dataDir, 'worktrees', 'wave-inner')), false);
});
