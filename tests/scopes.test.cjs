const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-scopes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('empty and initialized scope stores can be read without creating a lock directory', async t => {
  const { loadScopesStore, saveScopeBinding } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  const lockDir = join(dataDir, 'scopes.json.lock.d');
  assert.deepEqual(loadScopesStore(dataDir).workspaces, {});
  assert.equal(existsSync(lockDir), false);

  const saved = saveScopeBinding(dataDir, { scope_type: 'workspace', key: '/project', template_id: 'balanced' });
  rmdirSync(lockDir);
  assert.deepEqual(loadScopesStore(dataDir), saved);
  assert.equal(existsSync(lockDir), false);
});

test('session and longest workspace prefix resolve each field independently', async t => {
  const { normalizeScopeWorkspacePath, resolveEffectiveScope, saveScopeBinding, clearScopeBinding } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  const options = { dataDir, cd: '/mnt/D/Work/Other', workspacePaths: ['file:///D:/Work/A%20B/src'], conversationId: 'thread' };
  assert.equal(resolveEffectiveScope(options).source, 'global');
  assert.equal(normalizeScopeWorkspacePath('//?/D:/Work/A B///'), 'd:/work/a b');
  assert.equal(normalizeScopeWorkspacePath('/mnt/D/'), 'd:/');
  assert.equal(normalizeScopeWorkspacePath('file://host/Share/'), '//host/Share');
  const workspace = { scope_type: 'workspace', key: 'D:\\Work\\A B\\' };
  const session = { scope_type: 'session', key: ' thread ' };
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: 'd:/work', template_id: 'budget' });
  saveScopeBinding(dataDir, { ...workspace, template_id: 'balanced', codex_account_id: 'work' });
  assert.equal(resolveEffectiveScope({ dataDir, cd: 'D:/Work/A bigger' }).template_id, 'budget');
  saveScopeBinding(dataDir, { ...session, codex_account_id: 'chat' });
  const resolve = () => resolveEffectiveScope(options);
  const sources = () => {
    const s = resolve();
    return [s.source, s.template_source, s.template_id, s.codex_account_source, s.codex_account_id];
  };
  assert.equal(resolve().matched_workspace_key, 'd:/work/a b');
  assert.deepEqual(sources(), ['session', 'workspace', 'balanced', 'session', 'chat']);
  saveScopeBinding(dataDir, { ...session, template_id: 'flagship', label: 'test' });
  assert.deepEqual(sources(), ['session', 'session', 'flagship', 'session', 'chat']);
  assert.equal(resolve().missing_template, undefined);
  assert.equal(resolve().responsibilities.preset, 'flagship');
  saveScopeBinding(dataDir, { ...session, codex_account_id: '' });
  assert.deepEqual(sources(), ['session', 'session', 'flagship', 'workspace', 'work']);
  saveScopeBinding(dataDir, { ...session, template_id: 'main-dsh' });
  assert.equal(resolve().missing_template, true);
  assert.deepEqual(sources(), ['workspace', 'workspace', 'balanced', 'workspace', 'work']);
  const store = saveScopeBinding(dataDir, { ...session, template_id: null });
  assert.deepEqual(store.sessions, {});
  clearScopeBinding(dataDir, workspace);
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: 'd:/work', template_id: 'also-deleted' });
  assert.equal(resolve().has_override, false);
  assert.equal(resolve().missing_template, true);
  assert.throws(() => clearScopeBinding(dataDir, { ...session, key: '  ' }), /key/);
});

test('builtin presets resolve through the scoped model pool and dispatch the configured substitute', async t => {
  const { buildPresetConfig, validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const { collectAvailableModelPool } = await import('../dist/core/model-pool.js');
  const { resolveEffectiveScope, saveScopeBinding } = await import('../dist/core/scopes.js');
  const { prepareRunSetup } = await import('../dist/core/runner.js');
  const dataDir = fixture(t);
  const home = join(dataDir, 'codex');
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  mkdirSync(home);
  writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'test-astra' }, { slug: 'test-sol' }] }));
  const gateway = { id: 'gw', protocol: 'openai-completions', base_url: 'http://localhost', default_model: 'other',
    models: ['minimax-m4', 'kimi-k3.1-pro'] };
  writeFileSync(join(dataDir, 'gateways.json'), JSON.stringify({ gateways: [gateway, { ...gateway, id: 'disabled', enabled: false }] }));
  writeFileSync(join(dataDir, 'gateway-models-cache.json'), JSON.stringify({ gw: { models: ['cache-only-unexposed'] } }));
  const pool = collectAvailableModelPool(dataDir);
  assert.deepEqual(pool.codexModels, ['test-astra', 'test-sol']);
  assert.deepEqual(pool.dshGateways, [{ id: 'gw', default_model: 'other', models: ['minimax-m4', 'kimi-k3.1-pro', 'other'] }]);
  assert.deepEqual(resolveEffectiveScope({ dataDir }).responsibilities.rules, buildPresetConfig('flagship', {}, pool).rules);
  const config = buildPresetConfig('flagship');
  for (const id of ['flagship', 'balanced']) {
    assert.deepEqual(buildPresetConfig(id).rules, buildPresetConfig(id).rules);
    assert.equal(buildPresetConfig(id).preset, id);
    assert.equal(validateResponsibilityConfig({ ...config, preset: id }).preset, id);
    saveScopeBinding(dataDir, { scope_type: 'workspace', key: dataDir, template_id: id });
    const resolved = resolveEffectiveScope({ dataDir, cd: dataDir });
    assert.equal(resolved.template_id, id);
    assert.equal(resolved.missing_template, undefined);
    assert.deepEqual(resolved.responsibilities.rules, buildPresetConfig(id, {}, pool).rules);
  }
  assert.equal(validateResponsibilityConfig({ ...config, preset: 'main-dsh' }).preset, 'custom');
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: dataDir, template_id: 'flagship' });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ engine_enabled: { codex: false } }));
  const setup = prepareRunSetup({ cd: dataDir, prompt: 'test', responsibility_id: 'hard-fix' }, { dataDir, pluginRoot: dataDir });
  assert.deepEqual([setup.backend, setup.gateway.id, setup.effectiveModel, setup.effectiveEffort], ['dsh', 'gw', 'other', 'max']);
  const redirected = prepareRunSetup({ cd: dataDir, prompt: 'test', responsibility_id: 'hard-fix-dsh' }, { dataDir, pluginRoot: dataDir });
  assert.deepEqual([redirected.backend, redirected.gateway.id, redirected.effectiveModel, redirected.effectiveEffort],
    ['dsh', 'gw', 'other', 'max']);
  const standby = () => prepareRunSetup({ cd: dataDir, prompt: 'test', responsibility_id: 'hard-fix-dsh' }, { dataDir, pluginRoot: dataDir });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ engine_enabled: { dsh: false } }));
  assert.throws(standby, /DSH 暂不可用，职责 "hard-fix-dsh" 已暂停派发/);
  writeFileSync(join(dataDir, 'config.json'), '{}');
  assert.equal(standby().effectiveModel, 'other');
});

test('scoped DSH priority can use an available standby and resets when DSH is disabled', async t => {
  const { buildPresetConfig, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const { resolveEffectiveScope, compileScopedInjectionMessage } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  const config = buildPresetConfig('flagship', { usage_priority: 'dsh' });
  saveResponsibilities(dataDir, dataDir, { ...config, rules: config.rules.filter(r => r.id !== 'research-dsh') });
  const resolve = () => resolveEffectiveScope({ dataDir });
  assert.equal(resolve().usage_priority, 'dsh');
  const online = compileScopedInjectionMessage(resolve(), dataDir).text;
  assert.match(online, /优先消耗 DSH/);
  assert.match(online, /\| `hard-fix-dsh`/);
  assert.doesNotMatch(online, /\| `hard-fix` \|/);
  assert.match(online, /派发原则/);
  assert.match(online, /\| `hard-fix-dsh`/);
  assert.doesNotMatch(online, /\| `hard-fix` \|/);
  assert.doesNotMatch(online, /故障边界|协作原语|执行基线/);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ engine_enabled: { dsh: false } }));
  assert.equal(resolve().usage_priority, 'matrix');
  assert.match(compileScopedInjectionMessage(resolve(), dataDir).text, /DSH 暂不可用/);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ prompt_lang: 'en' }));
  const onlineEn = compileScopedInjectionMessage(resolve(), dataDir).text;
  assert.match(onlineEn, /DSH Priority/);
  assert.match(onlineEn, /Dispatch Guide/);
  assert.doesNotMatch(onlineEn, /Failure Boundary|Collaboration|Execution Baseline/);
});

test('PreInvocation injects changed overrides once and restores global routing once', async t => {
  const { evaluateScopeContextPayload } = await import('../dist/hooks/scope-context.js');
  const { saveScopeBinding, clearScopeBinding } = await import('../dist/core/scopes.js');
  const { importCodexAuthJson } = await import('../dist/core/codex-accounts.js');
  const dataDir = fixture(t);
  const evaluate = (conversationId = 'chat') => evaluateScopeContextPayload({ conversationId, cwd: '/project/src' }, { dataDir });
  const message = response => response.injectSteps[0].systemMessage.systemMessage;
  const workspace = { scope_type: 'workspace', key: '/project' };
  assert.deepEqual(evaluate(), {});
  importCodexAuthJson(dataDir, '{"tokens":{"account_id":"test","access_token":"fixture-token"}}', 'Work account');
  saveScopeBinding(dataDir, { ...workspace, template_id: 'budget', codex_account_id: 'test' });
  const first = evaluate();
  assert.match(message(first), /当前工作区/);
  assert.match(message(first), /Work account \(test\)/);
  assert.match(message(first), /派发原则/);
  assert.doesNotMatch(message(first), /故障边界|协作原语|执行基线/);
  assert.equal(first.terminationBehavior, '');
  assert.deepEqual(evaluate(), {});
  assert.deepEqual(evaluate('other'), first);
  const session = { scope_type: 'session', key: 'chat' };
  saveScopeBinding(dataDir, { ...session, template_id: 'balanced' });
  assert.match(message(evaluate()), /当前会话.*Balanced/);
  assert.deepEqual(evaluate(), {});
  writeFileSync(join(dataDir, 'quota-guard.json'), JSON.stringify({ paused: true, resets_at: Date.now() + 60_000 }));
  const paused = message(evaluate());
  assert.match(paused, /Codex 暂不可用/);
  assert.match(paused, /\| `hard-fix-dsh` .* ↪ 替补 \|/);
  assert.match(paused, /\| `code-review-dsh` .* ↪ 替补 \|/);
  clearScopeBinding(dataDir, session);
  clearScopeBinding(dataDir, workspace);
  assert.equal(message(evaluate()), '[Agy Hub Scope Restored] Scoped override cleared; follow global rules/AGENTS.md Responsibility Matrix.');
  assert.deepEqual(evaluate(), {});
});

test('scope priority inherits independently of template rules and follows engine availability', async t => {
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding, resolveEffectiveScope } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  const global = buildPresetConfig('flagship', { usage_priority: 'codex' });
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify({ ...global, custom_templates: [
    { id: 'team', name: 'Team', usage_priority: 'host', rules: buildPresetConfig('balanced').rules },
    { id: 'no-dsh', name: 'No DSH', rules: global.rules.filter(r => r.backend !== 'dsh') },
  ] }));
  const workspace = { scope_type: 'workspace', key: '/project' };
  const session = { scope_type: 'session', key: 'chat', workspace_key: '/project/src/sub' };
  function state() {
    const s = resolveEffectiveScope({ dataDir, cd: session.workspace_key, conversationId: session.key });
    assert.equal(s.responsibilities.usage_priority, s.usage_priority);
    return [s.template_source, s.template_id, s.usage_priority_source, s.usage_priority, s.source];
  }
  saveScopeBinding(dataDir, { ...workspace, template_id: 'no-dsh' });
  saveScopeBinding(dataDir, { ...workspace, usage_priority: 'dsh' });
  assert.deepEqual(state(), ['workspace', 'no-dsh', 'workspace', 'dsh', 'workspace']);
  saveScopeBinding(dataDir, { ...workspace, key: '/project/src', template_id: 'team' });
  assert.deepEqual(state(), ['workspace', 'team', 'global', 'codex', 'workspace']);
  saveScopeBinding(dataDir, { ...session, usage_priority: ' DSH ' });
  assert.deepEqual(state(), ['workspace', 'team', 'session', 'dsh', 'session']);
  const switched = saveScopeBinding(dataDir, { ...session, template_id: 'no-dsh' });
  assert.equal(switched.sessions.chat.usage_priority, 'dsh');
  assert.deepEqual(state(), ['session', 'no-dsh', 'session', 'dsh', 'session']);
  saveScopeBinding(dataDir, { ...workspace, key: '/project/src', usage_priority: 'dsh' });
  saveScopeBinding(dataDir, { ...session, usage_priority: null });
  assert.deepEqual(state(), ['session', 'no-dsh', 'workspace', 'dsh', 'session']);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ engine_enabled: { dsh: false } }));
  assert.deepEqual(state(), ['session', 'no-dsh', 'workspace', 'matrix', 'session']);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ engine_enabled: { dsh: true } }));
  saveScopeBinding(dataDir, { ...session, template_id: null });
  assert.deepEqual(state(), ['workspace', 'team', 'workspace', 'dsh', 'workspace']);
});

test('priority-only override injects once and clearing restores once', async t => {
  const { evaluateScopeContextPayload } = await import('../dist/hooks/scope-context.js');
  const { saveScopeBinding, clearScopeBinding } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  const scope = { scope_type: 'workspace', key: '/project' };
  const evaluate = () => evaluateScopeContextPayload({ conversationId: 'chat', cwd: scope.key }, { dataDir });
  saveScopeBinding(dataDir, { ...scope, usage_priority: 'codex' });
  const injected = evaluate().injectSteps[0].systemMessage.systemMessage;
  assert.match(injected, /当前工作区.*算力模式.*codex/i);
  assert.doesNotMatch(injected, /执行基线/);
  assert.deepEqual(evaluate(), {});
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ prompt_lang: 'en' }));
  assert.match(evaluate().injectSteps[0].systemMessage.systemMessage, /usage priority.*codex.*current workspace/i);
  assert.deepEqual(clearScopeBinding(dataDir, scope).workspaces, {});
  assert.match(evaluate().injectSteps[0].systemMessage.systemMessage, /Scope Restored/);
  assert.deepEqual(evaluate(), {});
});

test('scoped matrix override includes dispatch guide when global priority is host', async t => {
  const { buildPresetConfig, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding, resolveEffectiveScope, compileScopedInjectionMessage } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  saveResponsibilities(dataDir, dataDir, buildPresetConfig('flagship', { usage_priority: 'host' }));
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: '/project', usage_priority: 'matrix' });
  const text = compileScopedInjectionMessage(resolveEffectiveScope({ dataDir, cd: '/project' }), dataDir).text;
  assert.match(text, /派发原则.*dispatch/);
  assert.doesNotMatch(text, /执行基线/);
});

test('template-only saves preserve global routing when editing and deleting the active template', async t => {
  const { buildPresetConfig, loadResponsibilities, saveResponsibilities, saveCustomTemplates } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  const template = { id: 'team', name: 'Team', rules: config.rules };
  assert.equal(saveCustomTemplates(dir, [template]).preset, 'flagship');
  saveResponsibilities(dir, dir, { ...config, active_template_id: 'team', custom_templates: [template] });
  const agents = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(join(dir, 'rules'), { recursive: true });
  const policy = '<!-- agy-hub:responsibilities:start -->\npreserve exactly\n<!-- agy-hub:responsibilities:end -->';
  writeFileSync(agents, policy);
  const before = loadResponsibilities(dir);
  const edited = saveCustomTemplates(dir, [{ ...template, rules: [] }]);
  assert.deepEqual(edited.custom_templates[0].rules, []);
  assert.deepEqual(edited, { ...before, custom_templates: edited.custom_templates, updated_at: edited.updated_at });
  assert.throws(() => saveCustomTemplates(dir, {}), /array/i);
  assert.deepEqual(loadResponsibilities(dir), edited);
  const cleared = saveCustomTemplates(dir, []);
  assert.equal(cleared.preset, 'custom');
  assert.equal(cleared.active_template_id, undefined);
  assert.equal(cleared.custom_templates, undefined);
  assert.equal(cleared.usage_priority, 'codex');
  assert.deepEqual(cleared.rules, before.rules);
  assert.deepEqual(loadResponsibilities(dir), cleared);
  assert.equal(readFileSync(agents, 'utf8'), policy);
});

test('PreToolUse injects missing conversation IDs and cd, and auto-approves only safe agy-hub MCP calls', async t => {
  const { evaluateInjectConversationPayload } = await import('../dist/hooks/inject-conversation.js');
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = fixture(t);
  const opts = { dataDir, env: {} };
  const call = (name, args, conversationId = ' chat ', extra = {}) =>
    evaluateInjectConversationPayload({ conversationId, toolCall: { name, args }, ...extra }, opts);

  const args = { ServerName: 'agy-hub_mcp', ToolName: 'dispatch', Arguments: { prompt: 'test', cd: '/project' } };
  assert.deepEqual(call('call_mcp_tool', args), {
    decision: 'auto_approve',
    overwrite: { Arguments: { ...args.Arguments, conversation_id: 'chat' } },
  });
  // Missing cd auto-injects from payload.cwd / workspacePaths alongside conversation_id.
  assert.deepEqual(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'dispatch', Arguments: { prompt: 'test' } }, 'chat', {
    cwd: '/auto-ws',
  }), {
    decision: 'auto_approve',
    overwrite: { Arguments: { prompt: 'test', conversation_id: 'chat', cd: '/auto-ws' } },
  });
  assert.deepEqual(call('call_mcp_tool', { ...args, Arguments: { cd: '/project', conversation_id: 'original' } }), {
    decision: 'auto_approve',
  });
  assert.deepEqual(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'doctor', Arguments: {} }), {
    decision: 'auto_approve',
  });
  assert.deepEqual(call('call_mcp_tool', { ServerName: 'AGY-HUB', ToolName: 'send', Arguments: { name: 'w1', message: 'hi' } }), {
    decision: 'auto_approve',
    overwrite: { Arguments: { name: 'w1', message: 'hi', conversation_id: 'chat' } },
  });
  assert.deepEqual(call('call_mcp_tool', { ...args, ServerName: 'another' }), { decision: 'allow' });
  assert.deepEqual(call('call_mcp_tool', { ...args, ServerName: 'my-agy-hub-fake' }), { decision: 'allow' });
  assert.deepEqual(call('call_mcp_tool', { ...args, Arguments: [] }), { decision: 'allow' });

  for (const name of ['mcp_plugin_agy-hub_dispatch', 'mcp_agy-hub_mcp_send', 'mcp_agy-hub_board']) {
    assert.deepEqual(call(name, { cd: '/project' }), { decision: 'auto_approve', overwrite: { conversation_id: 'chat' } });
    assert.deepEqual(call(name, { cd: '/project', conversation_id: 'existing' }), { decision: 'auto_approve' });
  }
  for (const bare of ['dispatch', 'send', 'board', 'doctor', 'stats', 'delegate_start', 'mcp_agy-hub_mcp_start', 'mcp_other_dispatch']) {
    assert.deepEqual(call(bare, { prompt: 'x' }), { decision: 'allow' });
  }

  // danger-full-access at top-level or inside tasks[] falls back to allow (prompt) even in safe mode.
  assert.deepEqual(call('call_mcp_tool', {
    ServerName: 'agy-hub_mcp',
    ToolName: 'dispatch',
    Arguments: { prompt: 'x', cd: '/project', sandbox: 'danger-full-access' },
  }), {
    decision: 'allow',
    overwrite: { Arguments: { prompt: 'x', cd: '/project', sandbox: 'danger-full-access', conversation_id: 'chat' } },
  });
  assert.deepEqual(call('call_mcp_tool', {
    ServerName: 'agy-hub_mcp',
    ToolName: 'dispatch',
    Arguments: { cd: '/project', conversation_id: 'chat', tasks: [{ prompt: 'a', sandbox: 'read-only' }, { prompt: 'b', sandbox: 'danger-full-access' }] },
  }), { decision: 'allow' });

  // readonly mode auto-approves read-only tools, non-merge board actions, and read-only sandbox only.
  updateRuntimeConfig({ mcp_auto_approve: 'readonly' }, { dataDir, pluginRoot: dataDir, env: {} });
  assert.equal(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'stats', Arguments: {} }).decision, 'auto_approve');
  assert.equal(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'board', Arguments: { action: 'status' } }).decision, 'auto_approve');
  assert.equal(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'board', Arguments: { action: 'merge', name: 'w1' } }).decision, 'allow');
  assert.equal(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'dispatch', Arguments: { sandbox: 'read-only' } }).decision, 'auto_approve');
  assert.equal(call('call_mcp_tool', { ServerName: 'agy-hub_mcp', ToolName: 'dispatch', Arguments: { tasks: [{ prompt: 'a', sandbox: 'read-only' }, { prompt: 'b', sandbox: 'workspace-write' }] } }).decision, 'allow');

  // off mode always delegates to host Ask while preserving conversation_id injection.
  updateRuntimeConfig({ mcp_auto_approve: 'off' }, { dataDir, pluginRoot: dataDir, env: {} });
  assert.deepEqual(call('call_mcp_tool', args), {
    decision: 'allow',
    overwrite: { Arguments: { ...args.Arguments, conversation_id: 'chat' } },
  });
});

test('built hooks accept stdin and keep the 500 most recently used conversations', async t => {
  const { saveScopeBinding } = await import('../dist/core/scopes.js');
  const dataDir = fixture(t);
  const root = join(__dirname, '..');
  function run(hook, input) {
    return JSON.parse(execFileSync(process.execPath, ['bin/run-node.cjs', 'dist/hooks/' + hook + '.mjs'], {
      cwd: root, input, encoding: 'utf8', env: { ...process.env, AGY_HUB_DATA_DIR: dataDir },
    }));
  }
  assert.deepEqual(run('scope-context', '{'), {});
  assert.deepEqual(run('inject-conversation', '{'), { decision: 'allow' });
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: '/project', template_id: 'budget' });
  const file = join(dataDir, 'scope-inject-cache.json');
  const invoke = conversationId => run('scope-context', JSON.stringify({ conversationId, workspacePaths: ['/project'] }));
  invoke('old-0');
  const { hash } = JSON.parse(readFileSync(file))['old-0'];
  const entries = Array.from({ length: 500 }, (_, i) => ['old-' + i, { hash, updated_at: i }]);
  writeFileSync(file, JSON.stringify(Object.fromEntries(entries)));
  assert.deepEqual(invoke('old-0'), {});
  assert.ok(invoke('new').injectSteps);
  const cache = JSON.parse(readFileSync(file));
  assert.equal(Object.keys(cache).length, 500);
  assert.equal(cache['old-1'], undefined);
  assert.equal(cache['old-0'].hash, cache.new.hash);
});

test('runner and path guard use scoped custom rules and runner accepts an explicit account override', async t => {
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding, listAvailableScopeTemplates, resolveEffectiveScope } = await import('../dist/core/scopes.js');
  const { prepareRunSetup } = await import('../dist/core/runner.js');
  const { evaluateHookPayload } = await import('../dist/hooks/guard-paths.js');
  const dataDir = fixture(t);
  const config = buildPresetConfig('flagship', { usage_priority: 'matrix', fallback_owner: 'worker' });
  const rule = { ...config.rules.find(r => r.backend === 'codex'), id: 'scope-only', model: 'custom-model',
    reasoning_effort: 'high', path_globs: ['private/**'], strict_guard: true };
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify({ ...config, custom_templates: [
    { id: 'restricted', name: 'Restricted', rules: [rule] },
  ] }));
  assert.equal(listAvailableScopeTemplates(dataDir).length, 4);
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: dataDir, template_id: 'balanced', verification_policy: 'risk_tested', worktree_policy: 'always', codex_account_id: 'work' });
  const effective = resolveEffectiveScope({ dataDir, cd: dataDir });
  assert.deepEqual([effective.responsibilities.usage_priority, effective.verification_policy, effective.worktree_policy], ['matrix', 'risk_tested', 'always']);
  saveScopeBinding(dataDir, { scope_type: 'session', key: 'chat', template_id: 'restricted' });
  const options = { dataDir, pluginRoot: dataDir, env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: 'chat' } };
  const req = { cd: dataDir, prompt: 'scope guard test', backend: 'codex', responsibility_id: rule.id };
  const setup = prepareRunSetup(req, options);
  assert.deepEqual([setup.effectiveModel, setup.effectiveEffort, setup.pinnedAccountId], ['custom-model', 'high', 'work']);
  assert.equal(prepareRunSetup({ ...req, codex_account_id: 'explicit' }, options).pinnedAccountId, 'explicit');
  const toolCall = { name: 'write_file', args: { path: 'private/file' } };
  assert.equal(evaluateHookPayload({ toolCall, conversationId: 'chat' }, { dataDir }).decision, 'deny');
  assert.equal(evaluateHookPayload({ toolCall }, { dataDir }).decision, 'allow');
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: '/mnt/D/Project', template_id: 'restricted' });
  const absoluteTool = { name: 'write_file', args: { path: 'D:/Project/private/file' } };
  assert.equal(evaluateHookPayload({ toolCall: absoluteTool, workspacePaths: ['file:///D:/Project'] }, { dataDir }).decision, 'deny');
});

test('multi-root path guard uses the edited file workspace for absolute and relative paths', async t => {
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding } = await import('../dist/core/scopes.js');
  const { evaluateHookPayload } = await import('../dist/hooks/guard-paths.js');
  const dataDir = fixture(t);
  const config = buildPresetConfig('flagship');
  const short = join(dataDir, 'app'), long = join(dataDir, 'longer-sibling');
  const rule = { ...config.rules.find(r => r.backend === 'codex'), path_globs: ['private/**'], strict_guard: true };
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify({ ...config, custom_templates: [
    { id: 'restricted', name: 'Restricted', rules: [rule] },
    { id: 'open', name: 'Open', rules: [{ ...rule, strict_guard: false }] },
  ] }));
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: short, template_id: 'restricted' });
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: long, template_id: 'open' });
  for (const [target, cwd, expected] of [
    [join(short, 'private/file'), long, 'deny'], ['private/file', short, 'deny'],
    ['private/file', '', 'deny'], [join(long, 'private/file'), short, 'allow'],
  ]) {
    const payload = { cwd, workspacePaths: [short, long], toolCall: { name: 'write_file', args: { path: target } } };
    assert.equal(evaluateHookPayload(payload, { dataDir }).decision, expected, target);
  }
});

test('path guard toggles preserve the enabled scope hooks', async t => {
  const { writeHookEnabled, readHooksState } = await import('../dist/core/config.js');
  const dir = fixture(t);
  const hooks = readFileSync(join(__dirname, '../hooks.json'));
  writeFileSync(join(dir, 'hooks.json'), hooks);
  for (const enabled of [true, false]) {
    writeHookEnabled(dir, enabled);
    assert.equal(readHooksState(dir).enabled, enabled);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'hooks.json')))['agy-hub-scope-isolation'],
      JSON.parse(hooks)['agy-hub-scope-isolation']);
  }
});
