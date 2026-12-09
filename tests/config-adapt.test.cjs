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

test('adaptConfigsForV2 migrates v1.x configs, upgrades builtin legacyNotes, preserves custom data, and is idempotent', async (t) => {
  const { adaptConfigsForV2 } = await import('../dist/core/migration.js');
  const { loadRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = tempDir(t, 'agy-adapt-data-');
  const pluginRoot = tempDir(t, 'agy-adapt-plugin-');

  // Empty dir: no files, no crash
  const emptyReport = adaptConfigsForV2(dataDir, pluginRoot);
  assert.deepEqual(emptyReport, {
    config_updated: false,
    responsibilities_updated: false,
    agents_synced: false,
    removed_config_keys: [],
    upgraded_rule_ids: [],
  });
  assert.equal(existsSync(join(dataDir, 'config.json')), false);
  assert.equal(existsSync(join(dataDir, 'responsibilities.json')), false);

  // Seed v1.x config.json
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    schema_version: 1,
    default_backend: 'auto',
    default_sandbox: 'workspace-write',
    codex_network_access: false,
    dsh_browser_enabled: true,
    delegation_model: 'flash',
    wait_mode: 'mcp_wait',
    lock_model: true,
    lock_reasoning_effort: true,
    default_reasoning_effort: 'high',
    param_priority: 'role',
    prompt_lang: 'zh',
  }, null, 2));

  // Seed v1.x responsibilities.json with legacy notes, custom rule, custom_templates, execution_baseline, preset_overrides
  const customRule = {
    id: 'my-custom-rule',
    name: 'My Custom Rule',
    enabled: true,
    priority: 50,
    match_description: 'Custom match criteria',
    path_globs: ['custom/**'],
    owner: 'subagent',
    backend: 'dsh',
    gateway_id: 'custom-gw',
    model: 'custom-model-v1',
    sandbox: 'workspace-write',
    reasoning_effort: 'high',
    strict_guard: false,
    notes: 'Custom untouched note',
  };
  const customTemplates = [{
    id: 'tpl-custom',
    name: 'Custom Template',
    usage_priority: 'matrix',
    fallback_owner: 'antigravity',
    rules: [customRule],
  }];
  const executionBaseline = {
    enabled: true,
    preset: 'custom',
    custom_text: 'Keep custom baseline verbatim!',
  };
  const presetOverrides = {
    balanced: [{
      id: 'hard-fix',
      name: '疑难攻坚与深层根因',
      enabled: true,
      priority: 10,
      match_description: 'Custom override match',
      path_globs: [],
      owner: 'subagent',
      backend: 'codex',
      gateway_id: 'codex-native',
      model: 'gpt-override',
      sandbox: 'workspace-write',
      reasoning_effort: 'xhigh',
      strict_guard: false,
      notes: 'Override note stays intact',
    }],
  };

  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify({
    schema_version: 1,
    preset: 'flagship',
    default_delegation_model: 'flash',
    default_wait_mode: 'mcp_wait',
    fallback_owner: 'antigravity',
    custom_templates: customTemplates,
    execution_baseline: executionBaseline,
    preset_overrides: presetOverrides,
    rules: [
      {
        id: 'hard-fix',
        name: '疑难攻坚与深层根因',
        enabled: true,
        priority: 10,
        match_description: '疑难根因与复杂核心逻辑，以及实现规则两轮未闭环的问题',
        path_globs: [],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: 'codex-native',
        model: 'gpt-5.4-pro',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '仅限上述疑难场景，常规并行实现一律走 impl-dsh；派单附契约边界与局部验收命令，一步完成定位修复并汇报根因、改动与残留风险',
      },
      {
        id: 'impl-dsh',
        name: '常规功能实现',
        enabled: true,
        priority: 20,
        match_description: '常规前后端功能、批量改造与脚本工具',
        path_globs: ['src/**'],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: 'pool:main',
        model: 'deepseek-chat',
        reasoning_effort: 'medium',
        strict_guard: true,
        notes: '只修改分配的文件并保持最小改动；运行指定的局部检查命令；修 Bug 时补一条最小 Red→Green 行为用例，保持现有断言强度；完成后交审查规则复核',
      },
      customRule,
    ],
    updated_at: '2026-01-01T00:00:00.000Z',
  }, null, 2));

  // Seed rules/AGENTS.md with managed markers
  mkdirSync(join(pluginRoot, 'rules'), { recursive: true });
  writeFileSync(join(pluginRoot, 'rules', 'AGENTS.md'), [
    '# Rules',
    '<!-- agy-hub:responsibilities:start -->',
    'stale v1 routing block using start',
    '<!-- agy-hub:responsibilities:end -->',
    '',
  ].join('\n'), 'utf8');

  const first = adaptConfigsForV2(dataDir, pluginRoot);
  assert.equal(first.config_updated, true);
  assert.equal(first.responsibilities_updated, true);
  assert.equal(first.agents_synced, true);
  assert.deepEqual(first.removed_config_keys.sort(), [
    'codex_network_access',
    'default_reasoning_effort',
    'delegation_model',
    'dsh_browser_enabled',
    'lock_model',
    'lock_reasoning_effort',
    'param_priority',
    'wait_mode',
  ]);
  assert.deepEqual(first.upgraded_rule_ids, ['hard-fix', 'impl-dsh']);

  const adaptedCfg = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  assert.equal(adaptedCfg.schema_version, 2);
  assert.equal(adaptedCfg.sandbox_network_access, false);
  assert.equal(adaptedCfg.browser_policy, 'always');
  for (const key of first.removed_config_keys) {
    assert.equal(Object.hasOwn(adaptedCfg, key), false);
  }
  const runtimeCfg = loadRuntimeConfig({ dataDir, includeToml: false, env: {} });
  assert.equal(runtimeCfg.sandbox_network_access, false);
  assert.equal(runtimeCfg.browser_policy, 'always');

  const adaptedResp = JSON.parse(readFileSync(join(dataDir, 'responsibilities.json'), 'utf8'));
  assert.equal(Object.hasOwn(adaptedResp, 'default_delegation_model'), false);
  assert.equal(Object.hasOwn(adaptedResp, 'default_wait_mode'), false);
  assert.deepEqual(adaptedResp.custom_templates, customTemplates);
  assert.deepEqual(adaptedResp.execution_baseline, executionBaseline);
  assert.deepEqual(adaptedResp.preset_overrides, presetOverrides);

  const hardFix = adaptedResp.rules.find(r => r.id === 'hard-fix');
  assert.equal(hardFix.backend, 'codex');
  assert.equal(hardFix.gateway_id, 'codex-native');
  assert.equal(hardFix.model, 'gpt-5.4-pro');
  assert.equal(hardFix.reasoning_effort, 'high');
  assert.equal(hardFix.notes, '派单附契约边界与局部验收命令；一步完成定位修复并汇报根因、改动与残留风险');

  const implDsh = adaptedResp.rules.find(r => r.id === 'impl-dsh');
  assert.equal(implDsh.name, '常规功能并行实现');
  assert.equal(implDsh.gateway_id, 'pool:main');
  assert.equal(implDsh.model, 'deepseek-chat');
  assert.equal(implDsh.reasoning_effort, 'medium');

  const preservedCustom = adaptedResp.rules.find(r => r.id === 'my-custom-rule');
  assert.deepEqual(preservedCustom, customRule);

  const agentsMd = readFileSync(join(pluginRoot, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /dispatch/);
  assert.doesNotMatch(agentsMd, /stale v1 routing block/);

  // Idempotency check: second call does not write either file
  const cfgRawBefore = readFileSync(join(dataDir, 'config.json'), 'utf8');
  const respRawBefore = readFileSync(join(dataDir, 'responsibilities.json'), 'utf8');
  const second = adaptConfigsForV2(dataDir, pluginRoot);
  assert.deepEqual(second, {
    config_updated: false,
    responsibilities_updated: false,
    agents_synced: true,
    removed_config_keys: [],
    upgraded_rule_ids: [],
  });
  assert.equal(readFileSync(join(dataDir, 'config.json'), 'utf8'), cfgRawBefore);
  assert.equal(readFileSync(join(dataDir, 'responsibilities.json'), 'utf8'), respRawBefore);
});

test('cli migrate runs legacy migration and returns v2_adaptation', async (t) => {
  const root = tempDir(t, 'agy-cli-mig-');
  const targetDir = join(root, 'target');
  const legacyDir = join(root, 'legacy');
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'config.json'), JSON.stringify({
    default_model: 'gpt-legacy',
    default_sandbox: 'workspace-write',
  }));

  const res = spawnSync(process.execPath, [CLI_PATH, 'migrate'], {
    env: {
      ...process.env,
      AGY_HUB_DATA_DIR: targetDir,
      AGY_HUB_LEGACY_DATA_DIR: legacyDir,
      AGY_HUB_PLUGIN_ROOT: REPO_ROOT,
    },
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.copied_config, true);
  assert.ok(json.v2_adaptation);
  assert.equal(json.v2_adaptation.config_updated, true);
  assert.equal(json.v2_adaptation.agents_synced, true);
  const adapted = JSON.parse(readFileSync(join(targetDir, 'config.json'), 'utf8'));
  assert.equal(Object.hasOwn(adapted, 'lock_model'), false);
  assert.equal(Object.hasOwn(adapted, 'delegation_model'), false);
  assert.equal(Object.hasOwn(adapted, 'wait_mode'), false);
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
