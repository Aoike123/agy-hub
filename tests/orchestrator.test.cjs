const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');

const REPO_ROOT = resolve(__dirname, '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.mjs');

function tempDir(t, prefix = 'agy-orch-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'a.txt'), 'alpha-base\n', 'utf8');
  writeFileSync(join(dir, 'b.txt'), 'beta-base\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function setupFakeBackends(dataDir, dshScript, codexScript) {
  const dshPkg = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(dshPkg, { recursive: true });
  writeFileSync(join(dshPkg, 'package.json'), JSON.stringify({ bin: 'dsh.cjs', version: '1.0.0' }));
  writeFileSync(join(dshPkg, 'dsh.cjs'), dshScript);

  const codexPkg = join(dataDir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  mkdirSync(codexPkg, { recursive: true });
  writeFileSync(join(codexPkg, 'package.json'), JSON.stringify({ bin: 'codex.cjs', version: '1.0.0' }));
  writeFileSync(join(codexPkg, 'codex.cjs'), codexScript || 'console.log(JSON.stringify({ type: "turn.completed" }));');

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

function runWaveWait(waveId, dataDir, env, extraArgs = []) {
  const res = spawnSync(process.execPath, [CLI_PATH, 'wait', '--wave', waveId, '--timeout', '15', '--poll-ms', '40', '--receipt', '--data-dir', dataDir, ...extraArgs], {
    env, encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: res.stdout.trim() ? JSON.parse(res.stdout) : null };
}

test('orchestrator E2E: single dispatch, send resume & failover continuity, and codex busy/stop', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(dataDir);
  mkdirSync(repoDir);
  initGitRepo(repoDir);

  const promptsLog = join(root, 'prompts.jsonl');
  const dshScript = `
    const fs = require('node:fs');
    let input = '';
    process.stdin.setEncoding('utf8').on('data', c => input += c).on('end', () => {
      const resumeIdx = process.argv.indexOf('--session-id');
      const sid = resumeIdx !== -1 ? process.argv[resumeIdx + 1] : 'dsh-sess-1';
      fs.appendFileSync(${JSON.stringify(promptsLog)}, JSON.stringify({ backend: 'dsh', sid, resume: resumeIdx !== -1, prompt: input }) + '\\n');
      console.log(JSON.stringify({ type: 'session', sessionId: sid }));
      console.log(JSON.stringify({ type: 'final', text: 'Answer for: ' + input.slice(0, 60) }));
    });
  `;
  const holdFlag = join(root, 'hold-codex');
  const codexScript = `
    const fs = require('node:fs');
    let input = '';
    process.stdin.setEncoding('utf8').on('data', c => input += c).on('end', () => {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-sess-1' }));
      if (fs.existsSync(${JSON.stringify(holdFlag)})) {
        const timer = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(holdFlag)})) { clearInterval(timer); process.exit(0); }
        }, 50);
        return;
      }
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'codex ok' } }));
      console.log(JSON.stringify({ type: 'turn.completed' }));
    });
  `;
  setupFakeBackends(dataDir, dshScript, codexScript);

  const env = {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_PLUGIN_ROOT: REPO_ROOT,
    AGY_HUB_DISABLE_AUTO_PULL: '1',
    AGY_TEST_KEY: 'test-key',
    AGY_HUB_CODEX_BIN: '',
    AGY_HUB_DSH_BIN: '',
    AGY_HUB_DEPTH: '',
    AGY_HUB_MAX_DEPTH: '',
  };
  const ctx = { dataDir, pluginRoot: REPO_ROOT, env };
  const { handleBoard, handleDispatch, handleSend } = await import('../dist/core/orchestrator.js');
  const { updateWave } = await import('../dist/core/wave-board.js');

  // 1. Single-task dispatch (bare prompt verbatim, inherit workspace)
  const d1 = await handleDispatch({ prompt: 'Inspect repo state', cd: repoDir, backend: 'dsh', name: 'solo' }, ctx);
  assert.equal(d1.success, true, d1.error);
  assert.equal(d1.workers[0].workspace, 'inherit');
  const w1 = runWaveWait(d1.wave_id, dataDir, env);
  assert.equal(w1.status, 0, w1.stderr);
  assert.equal(w1.json.workers[0].status, 'completed');

  // 2. Send resumes existing session_id
  const s1 = await handleSend({ wave_id: d1.wave_id, name: 'solo', message: 'Follow up turn 2' }, ctx);
  assert.equal(s1.success, true, s1.error);
  assert.equal(s1.mode, 'resumed');
  assert.equal(s1.session_reset_fallback, undefined);
  assert.equal(runWaveWait(d1.wave_id, dataDir, env).status, 0);

  // 3. Failover continuity when session_id is absent -> session_reset_fallback + Previous Turn Continuity
  updateWave(dataDir, d1.wave_id, (wave) => { wave.workers.solo.session_id = ''; });
  const s2 = await handleSend({ wave_id: d1.wave_id, name: 'solo', message: 'Continue after reset' }, ctx);
  assert.equal(s2.success, true, s2.error);
  assert.equal(s2.mode, 'resumed');
  assert.equal(s2.session_reset_fallback, true);
  assert.equal(runWaveWait(d1.wave_id, dataDir, env).status, 0);

  const logged = readFileSync(promptsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(logged[0].prompt, 'Inspect repo state');
  assert.equal(logged[1].resume, true);
  assert.equal(logged[1].sid, 'dsh-sess-1');
  assert.equal(logged[2].resume, false);
  assert.match(logged[2].prompt, /## Previous Turn Continuity/);
  assert.match(logged[2].prompt, /## Task\nContinue after reset/);

  // 4. Codex busy rejects live send with worker_busy and board(stop) cancels it
  writeFileSync(holdFlag, '1');
  const dCodex = await handleDispatch({ prompt: 'Hold codex', cd: repoDir, backend: 'codex', name: 'cx' }, ctx);
  assert.equal(dCodex.success, true, dCodex.error);
  const busy = await handleSend({ wave_id: dCodex.wave_id, name: 'cx', message: 'Steer?' }, ctx);
  assert.equal(busy.success, false);
  assert.equal(busy.error_code, 'worker_busy');
  const stopped = await handleBoard({ wave_id: dCodex.wave_id, action: 'stop', name: 'cx' }, ctx);
  assert.equal(stopped.success, true);
  assert.deepEqual(stopped.stopped, ['cx']);
  if (existsSync(holdFlag)) unlinkSync(holdFlag);
});

test('orchestrator E2E: batch auto-worktree, live DSH steer, from diff forwarding, scope gate & merge/discard', async t => {
  const root = tempDir(t);
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(dataDir);
  mkdirSync(repoDir);
  initGitRepo(repoDir);

  const steerSignal = join(root, 'wait-steer');
  const dshScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    let input = '';
    process.stdin.setEncoding('utf8').on('data', c => input += c).on('end', () => {
      const sid = 'dsh-' + Math.random().toString(16).slice(2, 8);
      console.log(JSON.stringify({ type: 'session', sessionId: sid }));
      if (input.includes('MODE:EDIT_A')) {
        fs.writeFileSync(path.join(process.cwd(), 'a.txt'), 'alpha-edited\\n', 'utf8');
        console.log(JSON.stringify({ type: 'final', text: 'Edited a.txt cleanly' }));
        return;
      }
      if (input.includes('MODE:EDIT_B_VIOLATION')) {
        fs.writeFileSync(path.join(process.cwd(), 'b.txt'), 'beta-edited\\n', 'utf8');
        fs.writeFileSync(path.join(process.cwd(), 'outside.txt'), 'out-of-scope\\n', 'utf8');
        console.log(JSON.stringify({ type: 'final', text: 'Edited b.txt and outside.txt' }));
        return;
      }
      if (input.includes('MODE:STEER_LIVE')) {
        const steerDir = process.env.AGY_HUB_STEER_DIR;
        const poll = setInterval(() => {
          if (!steerDir || !fs.existsSync(steerDir)) return;
          const files = fs.readdirSync(steerDir).filter(f => f.endsWith('.steer.json'));
          if (!files.length) return;
          clearInterval(poll);
          const req = JSON.parse(fs.readFileSync(path.join(steerDir, files[0]), 'utf8'));
          fs.unlinkSync(path.join(steerDir, files[0]));
          fs.writeFileSync(path.join(steerDir, req.id + '.ack.json'), JSON.stringify({ ok: true, injected_at: new Date().toISOString() }));
          console.log(JSON.stringify({ type: 'final', text: 'Steered with: ' + req.text }));
        }, 40);
        return;
      }
      if (input.includes('MODE:REVIEW')) {
        const hasDiff = input.includes('alpha-edited') && input.includes('Shared contract v1');
        console.log(JSON.stringify({ type: 'final', text: hasDiff ? 'REVIEW_SAW_DIFF_AND_NOTE' : 'REVIEW_MISSING_CONTEXT' }));
        return;
      }
      console.log(JSON.stringify({ type: 'final', text: 'ok' }));
    });
  `;
  setupFakeBackends(dataDir, dshScript);

  const env = {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_PLUGIN_ROOT: REPO_ROOT,
    AGY_HUB_DISABLE_AUTO_PULL: '1',
    AGY_TEST_KEY: 'test-key',
    AGY_HUB_CODEX_BIN: '',
    AGY_HUB_DSH_BIN: '',
    AGY_HUB_DEPTH: '',
    AGY_HUB_MAX_DEPTH: '',
  };
  const ctx = { dataDir, pluginRoot: REPO_ROOT, env };
  const { handleBoard, handleDispatch, handleSend } = await import('../dist/core/orchestrator.js');

  // 1. Batch dispatch: 2 writable tasks -> auto worktree; 1 read-only task -> inherit
  const batch = await handleDispatch({
    cd: repoDir,
    goal: 'Parallel edits',
    tasks: [
      { name: 'alpha', prompt: 'MODE:EDIT_A', backend: 'dsh', sandbox: 'workspace-write', allowed_paths: ['a.txt'] },
      { name: 'beta', prompt: 'MODE:EDIT_B_VIOLATION', backend: 'dsh', sandbox: 'workspace-write', allowed_paths: ['b.txt'] },
      { name: 'watcher', prompt: 'MODE:STEER_LIVE', backend: 'dsh', sandbox: 'read-only' },
    ],
  }, ctx);
  assert.equal(batch.success, true, batch.error);
  const alphaReceipt = batch.workers.find((w) => w.name === 'alpha');
  const betaReceipt = batch.workers.find((w) => w.name === 'beta');
  const watcherReceipt = batch.workers.find((w) => w.name === 'watcher');
  assert.equal(alphaReceipt.workspace, 'worktree');
  assert.equal(betaReceipt.workspace, 'worktree');
  assert.equal(watcherReceipt.workspace, 'inherit');

  // 2. Live DSH steer while watcher is running
  const steered = await handleSend({ wave_id: batch.wave_id, name: 'watcher', message: 'Focus on perf' }, ctx);
  assert.equal(steered.success, true, steered.error);
  assert.equal(steered.mode, 'steered');

  // 3. Wait for whole wave
  const waited = runWaveWait(batch.wave_id, dataDir, env);
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(waited.json.status, 'completed');
  assert.equal(waited.json.workers.find((w) => w.name === 'watcher').summary, 'Steered with: Focus on perf');
  assert.ok(waited.json.workers.find((w) => w.name === 'beta').scope_violations.some((f) => f.endsWith('outside.txt')));

  // 4. board(post) + dispatch(from: ["alpha", "#<seq>"]) diff forwarding
  const posted = await handleBoard({ wave_id: batch.wave_id, action: 'post', message: 'Shared contract v1' }, ctx);
  assert.equal(posted.success, true);
  const rev = await handleDispatch({
    wave_id: batch.wave_id,
    cd: repoDir,
    name: 'reviewer',
    prompt: 'MODE:REVIEW',
    backend: 'dsh',
    sandbox: 'read-only',
    from: ['alpha', `#${posted.seq}`],
  }, ctx);
  assert.equal(rev.success, true, rev.error);
  const revWait = runWaveWait(batch.wave_id, dataDir, env);
  assert.equal(revWait.status, 0, revWait.stderr);
  assert.equal(revWait.json.workers.find((w) => w.name === 'reviewer').summary, 'REVIEW_SAW_DIFF_AND_NOTE');

  // 5. board(status / read / merge / scope_violation gate / force merge / discard)
  const st = await handleBoard({ wave_id: batch.wave_id, action: 'status' }, ctx);
  assert.equal(st.success, true);
  assert.equal(st.workers.length, 4);

  const rd = await handleBoard({ wave_id: batch.wave_id, action: 'read' }, ctx);
  assert.equal(rd.success, true);
  assert.ok(rd.posts.some((p) => p.kind === 'steer'));
  assert.ok(rd.posts.some((p) => p.kind === 'note' && p.text === 'Shared contract v1'));

  const mergeAlpha = await handleBoard({ wave_id: batch.wave_id, action: 'merge', name: 'alpha' }, ctx);
  assert.equal(mergeAlpha.success, true, mergeAlpha.error);
  assert.equal(readFileSync(join(repoDir, 'a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'alpha-edited\n');

  const blockedBeta = await handleBoard({ wave_id: batch.wave_id, action: 'merge', name: 'beta' }, ctx);
  assert.equal(blockedBeta.success, false);
  assert.equal(blockedBeta.error_code, 'scope_violation');

  const forcedBeta = await handleBoard({ wave_id: batch.wave_id, action: 'merge', name: 'beta', force: true }, ctx);
  assert.equal(forcedBeta.success, true, forcedBeta.error);
  assert.equal(readFileSync(join(repoDir, 'b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'beta-edited\n');
  assert.equal(readFileSync(join(repoDir, 'outside.txt'), 'utf8').replace(/\r\n/g, '\n'), 'out-of-scope\n');

  // Discard an active worktree drops it without touching main repo
  const extra = await handleDispatch({
    cd: repoDir, name: 'temp', prompt: 'MODE:EDIT_A', backend: 'dsh', sandbox: 'workspace-write', workspace: 'worktree',
  }, ctx);
  assert.equal(extra.success, true);
  assert.equal(runWaveWait(extra.wave_id, dataDir, env).status, 0);
  const discarded = await handleBoard({ wave_id: extra.wave_id, action: 'discard', name: 'temp' }, ctx);
  assert.equal(discarded.success, true);
  assert.equal(discarded.worktree_status, 'discarded');
  assert.equal(existsSync(extra.workers[0].effective_cd), false);
});
