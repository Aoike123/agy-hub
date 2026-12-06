const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('estimateTokens weights CJK and ASCII text sensibly', async () => {
  const { estimateTokens } = await import('../dist/core/context-budget.js');
  assert.equal(estimateTokens(''), 0);
  const en = estimateTokens('hello world test');
  const zh = estimateTokens('你好世界测试');
  assert.ok(en > 0 && en <= 6);
  assert.ok(zh >= 4 && zh <= 6);
  assert.ok(estimateTokens('你好 world') > 0);
});

test('computeContextBudget measures all 3 engines accurately across browser_policy and sandbox', async t => {
  const { computeContextBudget } = await import('../dist/core/context-budget.js');
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pluginRoot = path.resolve(__dirname, '..');

  fs.writeFileSync(path.join(root, 'gateways.json'), JSON.stringify({
    default_gateway_id: 'chat',
    gateways: [
      { id: 'codex-native', name: 'Codex Native', protocol: 'native-oauth', preferred_backend: 'codex', enabled: true, default_model: 'gpt-6.2-astra', models: ['gpt-6.2-astra'] },
      { id: 'chat', name: 'Chat', protocol: 'openai-completions', preferred_backend: 'dsh', enabled: true, default_model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash'] },
    ],
  }));

  // 1. Default on_demand -> 0 browser tokens at baseline, non-zero Antigravity always-on + on-demand items
  const onDemand = computeContextBudget({ dataDir: root, pluginRoot, sandbox: 'workspace-write' });
  assert.equal(onDemand.browser_policy, 'on_demand');
  assert.equal(onDemand.subagent_policy, 'auto');
  assert.ok(onDemand.antigravity.injected_tokens > 0);
  const mcpSeg = onDemand.antigravity.segments.find(s => s.id === 'mcp_tools');
  assert.ok(mcpSeg && mcpSeg.tokens < 1300, `Expected compressed mcp_tools < 1300 tokens, got ${mcpSeg?.tokens}`);
  assert.equal(onDemand.antigravity.exposed_tools_count, 5);
  assert.ok((onDemand.antigravity.on_demand_items || []).some(i => i.name === 'skills/agy-hub/SKILL.md'));
  assert.equal(onDemand.codex.browser_enabled, false);
  assert.equal(onDemand.codex.injected_tokens, 0);
  assert.equal(onDemand.codex.stdin_injected_tokens, 0);
  assert.equal(onDemand.dsh.browser_enabled, false);
  assert.equal(onDemand.dsh.injected_tokens, 0);
  assert.equal(onDemand.dsh.stdin_injected_tokens, 0);
  assert.ok(onDemand.dsh.tool_surface_tokens > 0);

  // 2. Cached identical fingerprint returns same generated_at, and updating config.json immediately invalidates cache
  const cachedRepeat = computeContextBudget({ dataDir: root, pluginRoot, sandbox: 'workspace-write' });
  assert.equal(cachedRepeat.generated_at, onDemand.generated_at);

  // 3. browser_policy='always' -> Codex gets 19 Chrome tools; non-vision DSH gets 18 (take_screenshot filtered)
  updateRuntimeConfig({ browser_policy: 'always' }, { dataDir: root, pluginRoot });
  const always = computeContextBudget({ dataDir: root, pluginRoot, sandbox: 'workspace-write' });
  assert.equal(always.codex.browser_enabled, true);
  assert.equal(always.dsh.browser_enabled, true);
  assert.ok(always.codex.injected_tokens > 2000);
  assert.ok(always.dsh.injected_tokens > 2000);
  assert.equal(always.codex.stdin_injected_tokens, 0);
  assert.equal(always.dsh.stdin_injected_tokens, 0);
  const dshChromeSeg = always.dsh.segments.find(s => s.id === 'browser_tools');
  assert.equal(dshChromeSeg.count, 18);
  const dshScreenshot = always.dsh.tools.find(tool => tool.tool === 'mcp__chrome__take_screenshot');
  assert.equal(dshScreenshot.status, 'unsupported_model');

  // 4. Read-only view under browser_policy='always' + subagent_policy='auto' -> both browser & subagent off
  const ro = computeContextBudget({ dataDir: root, pluginRoot, sandbox: 'read-only' });
  assert.equal(ro.codex.browser_enabled, false);
  assert.equal(ro.codex.subagent_enabled, false);
  assert.equal(ro.dsh.browser_enabled, false);
  assert.equal(ro.dsh.subagent_enabled, false);

  // 5. Antigravity main-first priority compiles slim AGENTS.md with significantly fewer rules tokens than matrix
  const { buildPresetConfig, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const testPluginRoot = path.join(root, 'plugin');
  fs.mkdirSync(path.join(testPluginRoot, 'rules'), { recursive: true });
  fs.copyFileSync(path.join(pluginRoot, 'rules', 'AGENTS.md'), path.join(testPluginRoot, 'rules', 'AGENTS.md'));
  saveResponsibilities(root, testPluginRoot, buildPresetConfig('flagship', { usage_priority: 'matrix' }));
  const matrixBudget = computeContextBudget({ dataDir: root, pluginRoot: testPluginRoot, sandbox: 'workspace-write' });
  saveResponsibilities(root, testPluginRoot, buildPresetConfig('flagship', { usage_priority: 'antigravity' }));
  const agyBudget = computeContextBudget({ dataDir: root, pluginRoot: testPluginRoot, sandbox: 'workspace-write' });
  const matrixRulesSeg = matrixBudget.antigravity.segments.find(s => s.id === 'rules');
  const agyRulesSeg = agyBudget.antigravity.segments.find(s => s.id === 'rules');
  assert.ok(matrixRulesSeg && agyRulesSeg && agyRulesSeg.tokens < matrixRulesSeg.tokens * 0.65);
});
