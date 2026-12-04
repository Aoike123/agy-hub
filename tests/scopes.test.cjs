const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-scopes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
  saveScopeBinding(dataDir, { ...session, template_id: 'main-dsh', label: 'test' });
  assert.deepEqual(sources(), ['session', 'session', 'main-dsh', 'session', 'chat']);
  saveScopeBinding(dataDir, { ...session, codex_account_id: '' });
  assert.deepEqual(sources(), ['session', 'session', 'main-dsh', 'workspace', 'work']);
  saveScopeBinding(dataDir, { ...session, template_id: 'deleted-custom' });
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
  assert.match(message(first), /current workspace/);
  assert.match(message(first), /Work account \(test\)/);
  assert.equal(first.terminationBehavior, '');
  assert.deepEqual(evaluate(), {});
  assert.deepEqual(evaluate('other'), first);
  const session = { scope_type: 'session', key: 'chat' };
  saveScopeBinding(dataDir, { ...session, template_id: 'balanced' });
  assert.match(message(evaluate()), /Balanced.*current session/);
  assert.deepEqual(evaluate(), {});
  writeFileSync(join(dataDir, 'quota-guard.json'), JSON.stringify({ paused: true, resets_at: Date.now() + 60_000 }));
  assert.match(message(evaluate()), /codex-native/);
  clearScopeBinding(dataDir, session);
  clearScopeBinding(dataDir, workspace);
  assert.equal(message(evaluate()), '[Agy Hub Scope Restored] Scoped override cleared; follow global rules/AGENTS.md Responsibility Matrix.');
  assert.deepEqual(evaluate(), {});
});

test('PreToolUse fills only missing conversation IDs and preserves nested delegate arguments', async () => {
  const { evaluateInjectConversationPayload } = await import('../dist/hooks/inject-conversation.js');
  const call = (name, args) => evaluateInjectConversationPayload({ conversationId: ' chat ', toolCall: { name, args } });
  const args = { ServerName: 'AGY-HUB', ToolName: 'delegate', Arguments: { PROMPT: 'test', cd: '/project' } };
  const allow = { decision: 'allow' };
  assert.deepEqual(call('call_mcp_tool', args), { ...allow, overwrite: { Arguments: { ...args.Arguments, conversation_id: 'chat' } } });
  assert.deepEqual(call('call_mcp_tool', { ...args, Arguments: { conversation_id: 'original' } }), allow);
  assert.deepEqual(call('call_mcp_tool', { ...args, ServerName: 'another' }), allow);
  assert.deepEqual(call('call_mcp_tool', { ...args, Arguments: [] }), allow);
  for (const name of ['delegate_start', 'mcp_plugin_agy-hub_delegate']) {
    assert.deepEqual(call(name, {}), { ...allow, overwrite: { conversation_id: 'chat' } });
    assert.deepEqual(call(name, { conversation_id: 'existing' }), allow);
  }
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
  const config = buildPresetConfig('flagship', { default_delegation_model: 'inherit', default_wait_mode: 'mcp_wait' });
  const rule = { ...config.rules.find(r => r.backend === 'codex'), id: 'scope-only', model: 'custom-model',
    reasoning_effort: 'high', path_globs: ['private/**'], strict_guard: true };
  writeFileSync(join(dataDir, 'responsibilities.json'), JSON.stringify({ ...config, custom_templates: [
    { id: 'restricted', name: 'Restricted', rules: [rule] },
  ] }));
  assert.equal(listAvailableScopeTemplates(dataDir).length, 5);
  saveScopeBinding(dataDir, { scope_type: 'workspace', key: dataDir, template_id: 'balanced', codex_account_id: 'work' });
  const builtin = resolveEffectiveScope({ dataDir, cd: dataDir }).responsibilities;
  assert.deepEqual([builtin.default_delegation_model, builtin.default_wait_mode], ['inherit', 'mcp_wait']);
  saveScopeBinding(dataDir, { scope_type: 'session', key: 'chat', template_id: 'restricted' });
  const options = { dataDir, pluginRoot: dataDir, env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: 'chat' } };
  const req = { cd: dataDir, backend: 'codex', responsibility_id: rule.id };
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
