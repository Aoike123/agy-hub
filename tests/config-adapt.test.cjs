const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');

const REPO_ROOT = resolve(__dirname, '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.mjs');

function tempDir(t, prefix = 'agy-cfg-adapt-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

function setupFakeDsh(dataDir) {
  const dshPkg = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(dshPkg, { recursive: true });
  writeFileSync(join(dshPkg, 'package.json'), JSON.stringify({ bin: 'dsh.cjs', version: '1.0.0' }));
  writeFileSync(join(dshPkg, 'dsh.cjs'), `
    let input = '';
    process.stdin.setEncoding('utf8').on('data', c => input += c).on('end', () => {
      console.log(JSON.stringify({ type: 'session', sessionId: 'dsh-sess-wt' }));
      console.log(JSON.stringify({ type: 'final', text: 'ok' }));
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
    ],
  }));
}

function waitWave(waveId, dataDir, env) {
  return spawnSync(process.execPath, [CLI_PATH, 'wait', '--wave', waveId, '--timeout', '15', '--poll-ms', '40', '--receipt', '--data-dir', dataDir], {
    env, encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
}

test('worktree_policy config resolution, validation, sparse persistence, and doctor exposure', async (t) => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const { runDoctor, patchCachedDoctor } = await import('../dist/core/doctor.js');
  const dataDir = tempDir(t);
  const env = { AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' };
  const opts = { dataDir, pluginRoot: dataDir, includeToml: false, env };

  assert.equal(loadRuntimeConfig(opts).worktree_policy, 'auto');

  env.AGY_HUB_WORKTREE_POLICY = 'always';
  assert.equal(loadRuntimeConfig(opts).worktree_policy, 'always');

  // Unrelated save must NOT persist env fallback to config.json
  updateRuntimeConfig({ timeout_seconds: 300 }, opts);
  const storedAfterUnrelated = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  assert.equal(Object.hasOwn(storedAfterUnrelated, 'worktree_policy'), false);

  delete env.AGY_HUB_WORKTREE_POLICY;
  assert.equal(loadRuntimeConfig(opts).worktree_policy, 'auto');

  env.AGY_HUB_WORKTREE_POLICY = 'bogus';
  assert.equal(loadRuntimeConfig(opts).worktree_policy, 'auto');
  delete env.AGY_HUB_WORKTREE_POLICY;

  assert.throws(() => updateRuntimeConfig({ worktree_policy: 'invalid' }, opts), /Unsupported worktree_policy/);
  assert.throws(() => updateRuntimeConfig({ worktree_policy: 123 }, opts), /Unsupported worktree_policy/);

  const saved = updateRuntimeConfig({ worktree_policy: 'off' }, opts);
  assert.equal(saved.worktree_policy, 'off');
  env.AGY_HUB_WORKTREE_POLICY = 'always';
  assert.equal(loadRuntimeConfig(opts).worktree_policy, 'off', 'stored worktree_policy overrides env');
  delete env.AGY_HUB_WORKTREE_POLICY;

  const doc = await runDoctor({ dataDir, pluginRoot: dataDir, env: { ...env, AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' }, skipAuthProbe: true });
  assert.equal(doc.defaults.worktree_policy, 'off');

  const updated = updateRuntimeConfig({ worktree_policy: 'always' }, opts);
  const patched = patchCachedDoctor(dataDir, dataDir, { config: updated });
  if (patched) {
    assert.equal(patched.defaults.worktree_policy, 'always');
  }
});

test('orchestrator handleDispatch honors worktree_policy (auto vs always vs off) and explicit overrides', async (t) => {
  const root = tempDir(t, 'agy-wt-orch-');
  const dataDir = join(root, 'data');
  const repoDir = join(root, 'repo');
  mkdirSync(dataDir);
  mkdirSync(repoDir);
  initGitRepo(repoDir);
  setupFakeDsh(dataDir);

  const env = {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_PLUGIN_ROOT: REPO_ROOT,
    AGY_HUB_DISABLE_AUTO_PULL: '1',
    AGY_TEST_KEY: 'test-key',
    AGY_HUB_CODEX_BIN: '',
    AGY_HUB_DSH_BIN: '',
  };
  const ctx = { dataDir, pluginRoot: REPO_ROOT, env };
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const { handleDispatch } = await import('../dist/core/orchestrator.js');

  // 1. Default 'auto': single writable -> inherit; 2 writable -> worktree
  const dAutoSingle = await handleDispatch({ prompt: 'Single writable auto', cd: repoDir, backend: 'dsh', name: 's1' }, ctx);
  assert.equal(dAutoSingle.success, true, dAutoSingle.error);
  assert.equal(dAutoSingle.workers[0].workspace, 'inherit');
  waitWave(dAutoSingle.wave_id, dataDir, env);

  const dAutoWave = await handleDispatch({
    cd: repoDir, backend: 'dsh',
    tasks: [
      { name: 'a1', prompt: 'Task 1' },
      { name: 'a2', prompt: 'Task 2' },
    ],
  }, ctx);
  assert.equal(dAutoWave.success, true, dAutoWave.error);
  assert.equal(dAutoWave.workers[0].workspace, 'worktree');
  assert.equal(dAutoWave.workers[1].workspace, 'worktree');
  waitWave(dAutoWave.wave_id, dataDir, env);

  // 2. 'always': single writable -> worktree; read-only -> inherit; explicit 'inherit' -> inherit
  updateRuntimeConfig({ worktree_policy: 'always' }, ctx);
  const dAlwaysSingle = await handleDispatch({ prompt: 'Single writable always', cd: repoDir, backend: 'dsh', name: 'w1' }, ctx);
  assert.equal(dAlwaysSingle.success, true, dAlwaysSingle.error);
  assert.equal(dAlwaysSingle.workers[0].workspace, 'worktree');
  waitWave(dAlwaysSingle.wave_id, dataDir, env);

  const dAlwaysReadOnly = await handleDispatch({
    prompt: 'Read-only check', cd: repoDir, backend: 'dsh', sandbox: 'read-only', name: 'ro1',
  }, ctx);
  assert.equal(dAlwaysReadOnly.success, true, dAlwaysReadOnly.error);
  assert.equal(dAlwaysReadOnly.workers[0].workspace, 'inherit');
  waitWave(dAlwaysReadOnly.wave_id, dataDir, env);

  const dAlwaysExplicitInherit = await handleDispatch({
    prompt: 'Explicit inherit', cd: repoDir, backend: 'dsh', workspace: 'inherit', name: 'inh1',
  }, ctx);
  assert.equal(dAlwaysExplicitInherit.success, true, dAlwaysExplicitInherit.error);
  assert.equal(dAlwaysExplicitInherit.workers[0].workspace, 'inherit');
  waitWave(dAlwaysExplicitInherit.wave_id, dataDir, env);

  // 3. 'off': 2 writable -> inherit; explicit 'worktree' -> worktree; explicit 'auto' with 2 writable -> worktree
  updateRuntimeConfig({ worktree_policy: 'off' }, ctx);
  const dOffWave = await handleDispatch({
    cd: repoDir, backend: 'dsh',
    tasks: [
      { name: 'o1', prompt: 'Off 1' },
      { name: 'o2', prompt: 'Off 2' },
    ],
  }, ctx);
  assert.equal(dOffWave.success, true, dOffWave.error);
  assert.equal(dOffWave.workers[0].workspace, 'inherit');
  assert.equal(dOffWave.workers[1].workspace, 'inherit');
  waitWave(dOffWave.wave_id, dataDir, env);

  const dOffExplicitWt = await handleDispatch({
    prompt: 'Explicit worktree', cd: repoDir, backend: 'dsh', workspace: 'worktree', name: 'ew1',
  }, ctx);
  assert.equal(dOffExplicitWt.success, true, dOffExplicitWt.error);
  assert.equal(dOffExplicitWt.workers[0].workspace, 'worktree');
  waitWave(dOffExplicitWt.wave_id, dataDir, env);

  const dOffExplicitAuto = await handleDispatch({
    cd: repoDir, backend: 'dsh', workspace: 'auto',
    tasks: [
      { name: 'oa1', prompt: 'Auto 1' },
      { name: 'oa2', prompt: 'Auto 2' },
    ],
  }, ctx);
  assert.equal(dOffExplicitAuto.success, true, dOffExplicitAuto.error);
  assert.equal(dOffExplicitAuto.workers[0].workspace, 'worktree');
  assert.equal(dOffExplicitAuto.workers[1].workspace, 'worktree');
  waitWave(dOffExplicitAuto.wave_id, dataDir, env);
});

test('renderConfigPane renders worktree-policy-group and v2 hints in EN and ZH', async () => {
  const { renderConfigPane } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  for (const lang of ['en', 'zh']) {
    const t = createTranslator(lang);
    const state = {
      lang,
      activeTab: 'config',
      settingsTimeoutDraft: null,
      settingsTimeoutCustomOpen: false,
      doctor: {
        ok: true,
        mode: 'windows',
        codex_cli: { found: true, bin: 'codex', version: '0.173.0' },
        dsh_cli: { found: true, bin: 'dsh', version: '0.2.2' },
        auth: { authenticated: true, status_text: 'Ready' },
        defaults: {
          model: 'gpt-test',
          reasoning_effort: 'medium',
          sandbox: 'workspace-write',
          timeout_seconds: 600,
          worktree_policy: 'always',
          subagent_policy: 'auto',
          mcp_auto_approve: 'safe',
        },
        models_catalog: [],
        issues: [],
      },
      gateways: [],
      sessions: [],
      detailCache: new Map(),
      filesCache: new Map(),
      expandedPrompts: new Set(),
      workspaceUris: [],
    };
    const html = renderConfigPane(state, t);
    assert.match(html, /data-testid="worktree-policy-group"/);
    assert.match(html, /data-control-worktree-policy="auto"/);
    assert.match(html, /data-control-worktree-policy="always" data-testid="worktree-policy-always" aria-selected="true"/);
    assert.match(html, /data-control-worktree-policy="off" data-testid="worktree-policy-off" aria-selected="false"/);
    assert.match(html, /dispatch \/ send \/ board/);
  }
});
