const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const test = require('node:test');

const REPO_ROOT = resolve(__dirname, '..');
const CLI_PATH = join(REPO_ROOT, 'dist', 'cli.mjs');

function tempDir(t, prefix = 'agy-v3-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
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

function setupFakeRecordingDsh(dataDir) {
  const dshPkg = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  mkdirSync(dshPkg, { recursive: true });
  writeFileSync(join(dshPkg, 'package.json'), JSON.stringify({ bin: 'dsh.cjs', version: '1.0.0' }));
  writeFileSync(join(dshPkg, 'dsh.cjs'), `
    const { appendFileSync } = require('node:fs');
    const { join } = require('node:path');
    let input = '';
    process.stdin.setEncoding('utf8').on('data', c => input += c).on('end', () => {
      const logDir = process.env.AGY_HUB_TEST_LOG_DIR;
      if (logDir) {
        appendFileSync(join(logDir, 'prompts.jsonl'), JSON.stringify({ args: process.argv.slice(2), prompt: input }) + '\\n');
      }
      console.log(JSON.stringify({ type: 'session', sessionId: 'dsh-v3-sess' }));
      console.log(JSON.stringify({ type: 'final', text: 'ok' }));
    });
  `);
  writeFileSync(join(dataDir, 'gateways.json'), JSON.stringify({
    default_gateway_id: 'chat',
    gateways: [
      {
        id: 'chat',
        name: 'Chat',
        protocol: 'openai-completions',
        base_url: 'http://localhost',
        auth_type: 'env',
        secret_ref: 'AGY_TEST_KEY',
        default_model: 'deepseek-test',
        models: ['deepseek-test'],
        preferred_backend: 'dsh',
        enabled: true,
      },
    ],
  }));
}

function waitWave(waveId, dataDir, env) {
  return spawnSync(
    process.execPath,
    [CLI_PATH, 'wait', '--wave', waveId, '--timeout', '15', '--poll-ms', '40', '--receipt', '--data-dir', dataDir],
    { env, encoding: 'utf8', timeout: 20000, windowsHide: true },
  );
}

test('config.json v3 defaults, ignores unknown legacy keys on read, and writes clean v3 JSON', async (t) => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = tempDir(t, 'agy-v3-cfg-');
  const opts = { dataDir, pluginRoot: dataDir, includeToml: false, env: {} };

  const initial = loadRuntimeConfig(opts);
  assert.equal(initial.schema_version, 3);
  assert.equal(initial.verification_policy, 'minimal');
  assert.equal(initial.max_nesting_depth, 1);

  // Unknown legacy file keys are ignored in strict v3
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    schema_version: 1,
    codex_network_access: false,
    dsh_browser_enabled: true,
    delegation_model: 'flash',
    wait_mode: 'mcp_wait',
    lock_model: true,
    lock_reasoning_effort: true,
    default_reasoning_effort: 'high',
    param_priority: 'role',
  }));
  const strictRead = loadRuntimeConfig(opts);
  assert.equal(strictRead.sandbox_network_access, true);
  assert.equal(strictRead.browser_policy, 'on_demand');

  // Writing writes pure v3 keys without propagating unknown legacy keys
  updateRuntimeConfig({ timeout_seconds: 180, sandbox_network_access: false, browser_policy: 'always' }, opts);
  const disk = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  assert.equal(disk.schema_version, 3);
  assert.equal(disk.sandbox_network_access, false);
  assert.equal(disk.browser_policy, 'always');
  assert.equal(disk.timeout_seconds, 180);
  for (const key of [
    'lock_model', 'lock_reasoning_effort', 'default_reasoning_effort', 'param_priority',
    'delegation_model', 'wait_mode', 'codex_network_access', 'dsh_browser_enabled',
  ]) {
    assert.equal(Object.hasOwn(disk, key), false, `${key} should not be present`);
  }
});

test('strict v3 rejects legacy owner/usage_priority aliases and ignores execution_baseline', async (t) => {
  const { validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding } = await import('../dist/core/scopes.js');
  const dataDir = tempDir(t, 'agy-v3-strict-');

  const validMain = {
    id: 'main-daily', name: 'Main', enabled: true, priority: 10, match_description: 'main',
    path_globs: [], owner: 'host', backend: '', gateway_id: '', model: '',
    sandbox: 'workspace-write', reasoning_effort: '', strict_guard: false, notes: '',
  };

  assert.throws(
    () => validateResponsibilityConfig({
      schema_version: 2, preset: 'custom', fallback_owner: 'host',
      rules: [{ ...validMain, owner: 'antigravity' }],
    }),
    /invalid owner: antigravity/i,
  );
  assert.throws(
    () => validateResponsibilityConfig({
      schema_version: 2, preset: 'custom', fallback_owner: 'host',
      rules: [validMain, { ...validMain, id: 'w1', owner: 'subagent', backend: 'codex' }],
    }),
    /invalid owner: subagent/i,
  );

  const normalized = validateResponsibilityConfig({
    schema_version: 2,
    preset: 'main-dsh',
    usage_priority: 'antigravity',
    execution_baseline: { enabled: true, preset: 'custom', custom_text: 'Legacy custom text' },
    rules: [validMain],
  });
  assert.equal(normalized.preset, 'custom');
  assert.equal(normalized.usage_priority, 'matrix');
  assert.deepEqual(normalized.user_guidelines, { enabled: false, text: '' });

  assert.throws(
    () => saveScopeBinding(dataDir, { scope_type: 'workspace', key: dataDir, usage_priority: 'antigravity' }),
    /Invalid usage_priority/,
  );
});

test('verification_policy stacks cleanly with user_guidelines and scope extra_guidelines', async (t) => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const { compileScopedInjectionMessage, resolveEffectiveScope, saveScopeBinding } = await import('../dist/core/scopes.js');

  const base = buildPresetConfig('flagship', {
    user_guidelines: { enabled: true, text: 'Global rule: always use LF line endings.' },
  });

  const minimalZh = compileAgentsRoutingBlock(base, { verificationPolicy: 'minimal' });
  assert.match(minimalZh, /验证纪律.*verify="none"/);
  assert.match(minimalZh, /附加研发规范[\s\S]*Global rule: always use LF line endings\./);

  const offZh = compileAgentsRoutingBlock(base, { verificationPolicy: 'off' });
  assert.doesNotMatch(offZh, /验证纪律/);
  assert.match(offZh, /附加研发规范[\s\S]*Global rule: always use LF line endings\./);

  const dataDir = tempDir(t, 'agy-v3-scope-');
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ schema_version: 3, verification_policy: 'minimal' }));
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify(base));
  saveScopeBinding(dataDir, {
    scope_type: 'workspace',
    key: dataDir,
    verification_policy: 'risk_tested',
    worktree_policy: 'always',
    extra_guidelines: 'Scope rule: touch only backend files.',
  });

  const resolved = resolveEffectiveScope({ dataDir, cd: dataDir });
  assert.equal(resolved.verification_policy, 'risk_tested');
  assert.equal(resolved.worktree_policy, 'always');
  const scoped = compileScopedInjectionMessage(resolved, dataDir);
  assert.match(scoped.text, /已覆盖验证策略为 `risk_tested`/);
  assert.match(scoped.text, /已覆盖 Worktree 策略为 `always`/);
  assert.match(scoped.text, /Global rule: always use LF line endings\./);
  assert.match(scoped.text, /Scope rule: touch only backend files\./);
});

test('dispatch.verify, rule.verify_mode, rule.workspace, scope overrides, and bare prompt preservation work end-to-end', async (t) => {
  const { resolveWorkerVerifyDirective } = await import('../dist/core/verification-policy.js');
  const { buildWorkerPromptPack } = await import('../dist/core/wave-board.js');
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding } = await import('../dist/core/scopes.js');
  const { handleDispatch, handleSend } = await import('../dist/core/orchestrator.js');

  // Unit precedence: dispatch.verify > rule.verify_mode > verificationPolicy
  assert.match(resolveWorkerVerifyDirective({
    explicitVerify: 'none',
    ruleVerifyMode: 'risk_test',
    verificationPolicy: 'risk_tested',
    sandbox: 'workspace-write',
  }), /^NONE/);
  assert.match(resolveWorkerVerifyDirective({
    explicitVerify: 'node --test tests/foo.test.cjs',
    ruleVerifyMode: 'none',
    verificationPolicy: 'minimal',
    sandbox: 'workspace-write',
  }), /Run ONLY `node --test tests\/foo\.test\.cjs`/);
  assert.equal(resolveWorkerVerifyDirective({
    ruleVerifyMode: 'risk_test',
    verificationPolicy: 'minimal',
    sandbox: 'read-only',
  }), '');

  // Bare single-task prompt must stay verbatim when no extras and siblingCount <= 1
  const bare = await buildWorkerPromptPack({
    dataDir: tempDir(t, 'agy-v3-bare-'),
    wave: {
      wave_id: 'w-bare',
      conversation_id: '',
      base_cd: '.',
      workers: { 'w-bare': { name: 'w-bare' } },
    },
    worker: { name: 'w-bare' },
    taskPrompt: 'Inspect src/index.ts briefly',
  });
  assert.equal(bare, 'Inspect src/index.ts briefly');

  // End-to-end orchestrator dispatch & send with fake recording DSH
  const dataDir = tempDir(t, 'agy-v3-orch-data-');
  const repoDir = tempDir(t, 'agy-v3-orch-repo-');
  const logDir = tempDir(t, 'agy-v3-orch-logs-');
  initGitRepo(repoDir);
  setupFakeRecordingDsh(dataDir);

  const preset = buildPresetConfig('balanced');
  preset.rules.push(
    {
      id: 'rule-inherit-ws',
      name: 'Inherit Workspace Role',
      enabled: true,
      priority: 15,
      match_description: 'inherit workspace test',
      path_globs: [],
      owner: 'worker',
      backend: 'dsh',
      gateway_id: 'chat',
      model: 'deepseek-test',
      sandbox: 'workspace-write',
      reasoning_effort: 'low',
      verify_mode: 'local_check',
      workspace: 'inherit',
      strict_guard: false,
      notes: '',
    },
    {
      id: 'rule-wt-risk',
      name: 'Worktree Risk Role',
      enabled: true,
      priority: 16,
      match_description: 'worktree risk test',
      path_globs: [],
      owner: 'worker',
      backend: 'dsh',
      gateway_id: 'chat',
      model: 'deepseek-test',
      sandbox: 'workspace-write',
      reasoning_effort: 'low',
      verify_mode: 'risk_test',
      workspace: 'worktree',
      strict_guard: false,
      notes: '',
    },
  );
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    schema_version: 3,
    worktree_policy: 'always',
    verification_policy: 'minimal',
    max_nesting_depth: 1,
    sandbox_network_access: true,
  }));
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify(preset));
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: repoDir, worktree_policy: 'off' });

  const env = {
    ...process.env,
    AGY_HUB_DATA_DIR: dataDir,
    AGY_HUB_PLUGIN_ROOT: REPO_ROOT,
    AGY_HUB_TEST_LOG_DIR: logDir,
    AGY_TEST_KEY: 'test-key',
    AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
    AGY_HUB_DEPTH: '0',
  };
  const ctx = { dataDir, pluginRoot: REPO_ROOT, env };

  // 1. rule.workspace='worktree' overrides scope worktree_policy='off', and dispatch.verify='npm run check' wins & persists across send
  const wVerify = await handleDispatch({
    cd: repoDir,
    conversation_id: 'conv-v3',
    name: 'worker-v',
    responsibility_id: 'rule-wt-risk',
    verify: 'npm run check',
    prompt: 'Implement part A',
  }, ctx);
  assert.equal(wVerify.success, true, JSON.stringify(wVerify));
  assert.equal(wVerify.workers[0].workspace, 'worktree', 'rule.workspace=worktree overrides scope worktree_policy=off');
  const wait1 = waitWave(wVerify.wave_id, dataDir, env);
  assert.equal(wait1.status, 0, wait1.stderr);

  const sendRes = await handleSend({
    name: 'worker-v',
    wave_id: wVerify.wave_id,
    conversation_id: 'conv-v3',
    cd: repoDir,
    message: 'Refine error handling',
  }, ctx);
  assert.equal(sendRes.success, true, JSON.stringify(sendRes));
  const wait2 = waitWave(wVerify.wave_id, dataDir, env);
  assert.equal(wait2.status, 0, wait2.stderr);

  // 2. rule.workspace='inherit' keeps shared workspace even when global worktree_policy='always'
  const repoAlways = tempDir(t, 'agy-v3-repo-always-');
  initGitRepo(repoAlways);
  const wInherit = await handleDispatch({
    cd: repoAlways,
    conversation_id: 'conv-v3-b',
    name: 'worker-i',
    responsibility_id: 'rule-inherit-ws',
    verify: 'none',
    prompt: 'Update config comment',
  }, ctx);
  assert.equal(wInherit.success, true, JSON.stringify(wInherit));
  assert.equal(wInherit.workers[0].workspace, 'inherit', 'rule.workspace=inherit must skip worktree isolation');
  const wait3 = waitWave(wInherit.wave_id, dataDir, env);
  assert.equal(wait3.status, 0, wait3.stderr);

  const recorded = readFileSync(join(logDir, 'prompts.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(recorded.length, 3);
  assert.match(recorded[0].prompt, /Run ONLY `npm run check`/);
  assert.match(recorded[1].prompt, /Run ONLY `npm run check`/, 'verify directive must persist into send follow-up');
  assert.match(recorded[1].prompt, /Refine error handling/);
  assert.match(recorded[2].prompt, /- Verification: NONE/);
});

test('config.max_nesting_depth is enforced by nesting.ts, prepareRunSetup, and orchestrator, with AGY_HUB_MAX_DEPTH override', async (t) => {
  const { checkNestingDepth, resolveMaxNestingDepth } = await import('../dist/core/nesting.js');
  const { prepareRunSetup } = await import('../dist/core/runner.js');
  const { handleDispatch } = await import('../dist/core/orchestrator.js');

  assert.equal(resolveMaxNestingDepth({}, 0), 0);
  assert.equal(resolveMaxNestingDepth({}, 2), 2);
  assert.equal(resolveMaxNestingDepth({ AGY_HUB_MAX_DEPTH: '1' }, 3), 1);

  assert.equal(checkNestingDepth({ AGY_HUB_DEPTH: '0' }, 0).ok, false);
  assert.equal(checkNestingDepth({ AGY_HUB_DEPTH: '1' }, 2).ok, true);
  assert.equal(checkNestingDepth({ AGY_HUB_DEPTH: '2' }, 2).ok, false);

  const dataDir = tempDir(t, 'agy-v3-nest-');
  const repoDir = tempDir(t, 'agy-v3-nest-repo-');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  setupFakeRecordingDsh(dataDir);

  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    schema_version: 3,
    max_nesting_depth: 0,
  }));
  const envDepth0 = { ...process.env, AGY_HUB_DATA_DIR: dataDir, AGY_HUB_DEPTH: '0', AGY_TEST_KEY: 'k' };
  delete envDepth0.AGY_HUB_MAX_DEPTH;

  assert.throws(
    () => prepareRunSetup({ cd: repoDir, prompt: 'test', backend: 'dsh', gateway: 'chat' }, { dataDir, pluginRoot: REPO_ROOT, env: envDepth0 }),
    /nesting depth limit reached/i,
  );
  const blockedOrch = await handleDispatch({
    cd: repoDir,
    prompt: 'blocked at 0',
  }, { dataDir, pluginRoot: REPO_ROOT, env: envDepth0 });
  assert.equal(blockedOrch.success, false);
  assert.equal(blockedOrch.error_code, 'nesting_depth_exceeded');

  // Raising max_nesting_depth=2 allows depth 1 in prepareRunSetup, blocks depth 2
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    schema_version: 3,
    max_nesting_depth: 2,
  }));
  const setup1 = prepareRunSetup(
    { cd: repoDir, prompt: 'allowed depth 1', backend: 'dsh', gateway: 'chat' },
    { dataDir, pluginRoot: REPO_ROOT, env: { ...envDepth0, AGY_HUB_DEPTH: '1' } },
  );
  assert.equal(setup1.backend, 'dsh');
  assert.throws(
    () => prepareRunSetup(
      { cd: repoDir, prompt: 'blocked depth 2', backend: 'dsh', gateway: 'chat' },
      { dataDir, pluginRoot: REPO_ROOT, env: { ...envDepth0, AGY_HUB_DEPTH: '2' } },
    ),
    /nesting depth limit reached/i,
  );
});

test('structural guardrails: MCP tools token budget < 1300 and orchestrator/wave-board stay <= 600 lines', async () => {
  const { estimateTokens } = await import('../dist/core/context-budget.js');
  const { MCP_TOOL_DEFINITIONS } = await import('../dist/mcp/server.js');
  const mcpTokens = estimateTokens(JSON.stringify(MCP_TOOL_DEFINITIONS));
  assert.ok(mcpTokens < 1300, `Expected MCP_TOOLS_TOKENS < 1300, got ${mcpTokens}`);

  const orchLines = readFileSync(join(REPO_ROOT, 'src', 'core', 'orchestrator.ts'), 'utf8').trimEnd().split(/\r?\n/).length;
  const wbLines = readFileSync(join(REPO_ROOT, 'src', 'core', 'wave-board.ts'), 'utf8').trimEnd().split(/\r?\n/).length;
  assert.ok(orchLines <= 600, `orchestrator.ts exceeds 600 lines (${orchLines})`);
  assert.ok(wbLines <= 600, `wave-board.ts exceeds 600 lines (${wbLines})`);
});
