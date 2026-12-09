const assert = require('node:assert/strict');
const test = require('node:test');

test('a resumed session displays each warning, timeout and response in its own turn', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const timeout = 'Execution timed out after 600s.';
  const first = { run_id: 'first', timestamp: '2026-12-01T10:00:00Z', status: 'timeout', duration_ms: 1200000,
    session_id: 'same-session', title: 'Initial task', prompt_preview: 'Initial task', error: timeout };
  const second = { ...first, run_id: 'second', timestamp: '2026-12-01T10:20:01Z', status: 'completed',
    duration_ms: 300000, title: 'Resume', prompt_preview: 'Resume', error: '' };
  const warning = { seq: 2, kind: 'warning', raw_type: 'item.completed:error', text: 'Under-development features enabled: prefer_mxc.' };
  const state = {
    lang: 'en', selectedRunId: 'second', gateways: [], expandedPrompts: new Set(),
    sessions: [{ session_key: 'session:codex:same-session', latest_run_id: 'second', runs: [first, second] }],
    detailCache: new Map([
      ['first', { run: { ...first, status: 'running', error: '', duration_ms: 0 }, events: [
        { seq: 1, kind: 'prompt', text: 'Initial task' }, warning,
      ], workedBlocks: [] }],
      ['second', { run: second, events: [
        { seq: 1, kind: 'prompt', text: 'Resume' }, warning, { seq: 3, kind: 'message', text: 'Finished the resumed task.' },
      ], workedBlocks: [] }],
    ]),
  };
  const render = () => buildDetailStreamItems(state, createTranslator('en')).items.map((item) => item.html).join('\n');
  const html = render();
  assert.match(html, /Total duration[^<]*<span[^>]*>25m/);
  const firstTurn = html.slice(html.indexOf('Turn 1'), html.indexOf('Turn 2'));
  const secondTurn = html.slice(html.indexOf('Turn 2'));
  assert.match(firstTurn, /Timed out/);
  assert.match(firstTurn, /20m/);
  assert.match(firstTurn, /stream-warning[^>]*>[^<]*Under-development/);
  assert.match(firstTurn, /stream-error[^>]*>Execution timed out after 600s\./);
  assert.match(secondTurn, /Done/);
  assert.match(secondTurn, /5m/);
  assert.match(secondTurn, /Finished the resumed task/);
  assert.doesNotMatch(secondTurn, /stream-error|Execution timed out/);
  assert.doesNotMatch(html, /live-indicator/);

  state.detailCache.get('first').events.push({ seq: 3, kind: 'error', text: timeout });
  assert.equal(render().split(timeout).length - 1, 1, 'a terminal error already in the stream appears once');
});

test('consecutive identical error events and doubled legacy errors render a single error banner', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const policyMsg = 'This content was flagged for possible cybersecurity risk.';
  const run = {
    run_id: 'refused', timestamp: '2026-12-03T01:49:44Z', status: 'error', duration_ms: 1000,
    session_id: 'refused-session', title: 'Audit', prompt_preview: 'Audit', error: `${policyMsg}\n${policyMsg}`,
  };
  const state = {
    lang: 'en', selectedRunId: 'refused', gateways: [], expandedPrompts: new Set(),
    sessions: [{ session_key: 'session:codex:refused-session', latest_run_id: 'refused', runs: [run] }],
    detailCache: new Map([['refused', {
      run,
      events: [
        { seq: 1, kind: 'prompt', text: 'Audit' },
        { seq: 2, kind: 'error', raw_type: 'error', text: policyMsg },
        { seq: 3, kind: 'error', raw_type: 'turn.failed', text: policyMsg },
      ],
      workedBlocks: [],
    }]]),
  };
  const html = buildDetailStreamItems(state, createTranslator('en')).items.map((item) => item.html).join('\n');
  assert.equal(html.split('data-testid="stream-error"').length - 1, 1);
  assert.equal(html.split(policyMsg).length - 1, 1);
});

test('new session uses harness composer bound to host workspace, config omits unified sandbox, and roles show scheme switcher', async () => {
  const { buildDetailStreamItems, renderDetailFooter, renderDetailHeader } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { renderConfigPane } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const baseState = {
    lang: 'zh',
    activeTab: 'config',
    doctor: {
      ok: true,
      mode: 'windows',
      codex_cli: { found: true, bin: 'codex', version: '0.173.0' },
      dsh_cli: { found: true, bin: 'dsh', version: '0.2.2' },
      auth: { authenticated: true, status_text: 'Logged in' },
      defaults: { model: 'gpt-6.2-astra', reasoning_effort: 'medium', sandbox: 'workspace-write', timeout_seconds: 600, auto_update_engines: true },
      models_catalog: [{ slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', supported_reasoning_levels: ['low', 'medium', 'high'] }],
      issues: [],
    },
    gateways: [
      { id: 'wb', name: 'Workbuddy', protocol: 'openai-completions', enabled: true, default_model: 'step-5', models: ['step-5'] },
    ],
    enginesOverview: { engine_models: [{ backend: 'codex', gateway_id: 'codex-native', gateway_name: 'Codex', model: 'gpt-6.2-astra' }] },
    sessions: [],
    detailCache: new Map(),
    filesCache: new Map(),
    expandedPrompts: new Set(),
    workspaceUris: ['d:/code/plugin/agy-hub'],
    directComposerOpen: true,
    directPrompt: '',
    directCd: 'd:/code/plugin/agy-hub',
    directBackend: 'codex',
    directGatewayId: '',
    directModel: 'gpt-6.2-astra',
    directEffort: 'high',
    directSandbox: '',
    directSending: false,
    directNote: '',
    directNoteErr: false,
    quickMenu: 'direct-model',
    settingsTimeoutCustomOpen: false,
    settingsTimeoutDraft: null,
    responsibilities: {
      schema_version: 1,
      preset: 'custom',
      active_template_id: 'tpl-1',
      custom_templates: [{ id: 'tpl-1', name: '我的方案', rules: [] }],
      usage_priority: 'matrix',
      default_delegation_model: 'flash_lite',
      default_wait_mode: 'native_wait',
      fallback_owner: 'antigravity',
      rules: [],
      updated_at: '2026-12-03T00:00:00Z',
    },
    respTemplateCreating: false,
    respTemplateRenamingId: '',
  };

  const headerHtml = renderDetailHeader(baseState, t);
  assert.match(headerHtml, /data-testid="direct-workspace-badge"/);
  assert.match(headerHtml, /agy-hub/);

  const stage = buildDetailStreamItems(baseState, t);
  assert.equal(stage.mode, 'empty');
  assert.match(stage.emptyHtml, /direct-empty-stage/);
  assert.doesNotMatch(stage.emptyHtml, /data-testid="direct-cd-input"/);

  const noWsStage = buildDetailStreamItems({ ...baseState, workspaceUris: [], directCd: '' }, t);
  assert.match(noWsStage.emptyHtml, /data-testid="direct-cd-input"/);

  const footerHtml = renderDetailFooter(baseState, t);
  assert.match(footerHtml, /data-testid="direct-prompt-input"/);
  assert.match(footerHtml, /data-testid="direct-model-trigger"/);
  assert.match(footerHtml, /data-testid="direct-model-menu"/);
  assert.match(footerHtml, /data-direct-route="dsh\|wb\|step-5"/);
  assert.match(footerHtml, /data-testid="direct-effort-trigger"/);
  assert.match(footerHtml, /data-testid="direct-sandbox-trigger"/);
  assert.match(footerHtml, /data-testid="send-direct-btn"/);

  const configHtml = renderConfigPane(baseState, t);
  assert.doesNotMatch(configHtml, /data-testid="sandbox-workspace-write"/);
  assert.doesNotMatch(configHtml, /统一代码权限/);
  assert.match(configHtml, /data-testid="resp-scheme-bar"/);
  assert.match(configHtml, /data-testid="resp-template-tpl-1"/);
  assert.match(configHtml, /data-testid="resp-new-template-btn"/);
});

test('detail composer effort follows active run effort and ignores legacy lock defaults', async () => {
  const { renderDetailFooter } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('en');
  const makeState = (runEffort) => {
    const run = {
      run_id: 'run-effort', timestamp: '2026-12-03T02:00:00Z', status: 'running', duration_ms: 0,
      session_id: 'sid-effort', title: 'Effort run', prompt_preview: 'Test', error: '',
      model: 'gpt-6.2-astra', reasoning_effort: runEffort, sandbox: 'workspace-write',
    };
    return {
      lang: 'en', selectedRunId: 'run-effort', gateways: [], expandedPrompts: new Set(),
      followupQueue: [], filesCache: new Map(), followupModel: '', followupEffort: '', followupSandbox: '',
      followupDraft: '', followupAction: 'resume',
      doctor: {
        defaults: { model: 'gpt-6.2-astra', reasoning_effort: 'medium', sandbox: 'workspace-write', param_priority: 'panel', lock_reasoning_effort: true },
        models_catalog: [{ slug: 'gpt-6.2-astra', supported_reasoning_levels: ['low', 'medium', 'high'] }],
      },
      sessions: [{ session_key: 'session:codex:sid-effort', latest_run_id: 'run-effort', runs: [run] }],
      detailCache: new Map([['run-effort', { run, events: [], workedBlocks: [] }]]),
    };
  };

  assert.match(renderDetailFooter(makeState('high'), t), /data-testid="followup-effort-val">High</);
  assert.doesNotMatch(renderDetailFooter(makeState('high'), t), /data-testid="followup-lock-note"/);
  assert.match(renderDetailFooter(makeState(''), t), /data-testid="followup-effort-val">Default</);
});

test('worked block collapses consecutive tools including legacy DSH JSON while keeping latest streaming reasoning open', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Build WebGL scene' },
    { seq: 2, kind: 'step', phase_id: 'phase-1', title: 'Reasoning', raw_type: 'thinking', text: '**Inspect workspace**\nChecking files first.' },
    { seq: 3, kind: 'command', phase_id: 'phase-1', title: 'glob', raw_type: 'tool_call', command: '{"pattern":"**/*"}' },
    { seq: 4, kind: 'command_output', phase_id: 'phase-1', title: 'Tool output', raw_type: 'tool_result', command: '', text: 'No files found', exit_code: 0, duration_ms: 15 },
    { seq: 5, kind: 'command', phase_id: 'phase-1', title: 'read', raw_type: 'tool_call', command: '{"file_path":"d:/app/src/main.ts"}' },
    { seq: 6, kind: 'command_output', phase_id: 'phase-1', title: 'Tool output', raw_type: 'tool_result', command: '', text: 'ok', exit_code: 0, duration_ms: 10 },
    { seq: 7, kind: 'step', phase_id: 'phase-1', title: 'Reasoning', raw_type: 'item.updated', text: 'Designing ACES bloom pass...' },
  ];
  const run = {
    run_id: 'stream-dsh', timestamp: '2026-12-03T03:00:00Z', status: 'running', duration_ms: 0,
    session_id: 'sid-stream', title: 'WebGL', prompt_preview: 'Build WebGL scene', error: '',
  };
  const state = {
    lang: 'zh', selectedRunId: 'stream-dsh', gateways: [], expandedPrompts: new Set(),
    openKeys: new Set(), closedKeys: new Set(),
    sessions: [{ session_key: 'session:dsh:sid-stream', latest_run_id: 'stream-dsh', runs: [run] }],
    detailCache: new Map([['stream-dsh', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
  };

  const html = buildDetailStreamItems(state, createTranslator('zh')).items.map((item) => item.html).join('\n');
  assert.match(html, /data-testid="tool-group"/);
  assert.match(html, /执行了 2 个工具/);
  assert.match(html, /glob \*\*\/\*/);
  assert.match(html, /read src\/main\.ts/);
  assert.doesNotMatch(html, /\{"pattern":"\*\*\/\*"\}/);
  assert.match(html, /class="work-sub reasoning-block" data-item-key="2" data-key="reason:stream-dsh:2" data-testid="reasoning-block">/);
  assert.match(html, /class="work-sub reasoning-block is-streaming" data-item-key="7" data-key="reason:stream-dsh:7" open data-rendered-open/);
});

test('responsibility rule editor displays and binds match_description field', async () => {
  const { renderConfigPane } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const rule = {
    id: 'non-ui',
    name: '非视觉逻辑',
    enabled: true,
    priority: 25,
    match_description: '除前端视觉界面以外的所有逻辑开发',
    path_globs: [],
    owner: 'worker',
    backend: 'codex',
    gateway_id: '',
    model: 'gpt-6.2-astra',
    sandbox: 'workspace-write',
    reasoning_effort: 'high',
    strict_guard: false,
    notes: '局部验收',
  };
  const state = {
    lang: 'zh',
    activeTab: 'config',
    doctor: { ok: true, mode: 'windows', defaults: { timeout_seconds: 600, auto_update_engines: true }, models_catalog: [], issues: [] },
    gateways: [],
    enginesOverview: { engine_models: [] },
    sessions: [],
    detailCache: new Map(),
    filesCache: new Map(),
    expandedPrompts: new Set(),
    workspaceUris: [],
    responsibilities: {
      schema_version: 2,
      preset: 'custom',
      usage_priority: 'matrix',
      fallback_owner: 'host',
      rules: [rule],
    },
    respEditingRule: { ...rule },
  };
  const html = renderConfigPane(state, createTranslator('zh'));
  assert.match(html, /<input[^>]*name="match_description"[^>]*value="除前端视觉界面以外的所有逻辑开发"[^>]*data-testid="resp-rule-desc">/);
  assert.match(html, /Codex 沙箱权限/);
  assert.match(html, /data-testid="resp-rule-sandbox"/);
  assert.match(html, /data-action="edit-rule-sandbox" data-sandbox="danger-full-access"/);
});

test('collectRuleEffortChoices reflects real per-engine and per-model supported reasoning levels', async () => {
  const { collectRuleEffortChoices } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');

  const state = {
    doctor: {
      ok: true,
      mode: 'windows',
      defaults: { model: 'gpt-6.2-astra' },
      models_catalog: [
        { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', supported_reasoning_levels: ['low', 'medium', 'high', 'ultra'] },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', supported_reasoning_levels: ['low', 'medium', 'high'] },
      ],
      issues: [],
    },
  };
  const baseRule = {
    id: 'r1',
    name: 'Logic',
    enabled: true,
    priority: 10,
    match_description: 'Logic tasks',
    path_globs: [],
    owner: 'worker',
    backend: 'codex',
    gateway_id: '',
    model: 'gpt-6.2-astra',
    sandbox: 'workspace-write',
    reasoning_effort: 'high',
    strict_guard: false,
    notes: '',
  };

  const astraInfo = collectRuleEffortChoices(baseRule, state);
  assert.deepEqual(astraInfo.choices, ['', 'low', 'medium', 'high', 'ultra']);
  assert.equal(astraInfo.currentUnsupported, false);

  const solMaxInfo = collectRuleEffortChoices({ ...baseRule, model: 'gpt-6.2-sol', reasoning_effort: 'max' }, state);
  assert.deepEqual(solMaxInfo.supported, ['low', 'medium', 'high']);
  assert.deepEqual(solMaxInfo.choices, ['', 'low', 'medium', 'high', 'max']);
  assert.equal(solMaxInfo.currentUnsupported, true);
  assert.equal(solMaxInfo.suggestedEffort, 'high');

  const dshUltraInfo = collectRuleEffortChoices({ ...baseRule, backend: 'dsh', model: 'step-5', reasoning_effort: 'ultra' }, state);
  assert.deepEqual(dshUltraInfo.supported, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(dshUltraInfo.currentUnsupported, true);
  assert.equal(dshUltraInfo.suggestedEffort, 'max');

  const agyInfo = collectRuleEffortChoices({ ...baseRule, owner: 'host', backend: '', model: '' }, state);
  assert.deepEqual(agyInfo.choices, []);
  assert.equal(agyInfo.currentUnsupported, false);
});

test('planCrossEngineTransfer detects non-portable options and renders migration draft in target lane', async () => {
  const { planCrossEngineTransfer, renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const doctor = {
    ok: true,
    mode: 'windows',
    defaults: { model: 'gpt-6.2-astra', timeout_seconds: 600, auto_update_engines: true },
    models_catalog: [
      { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', supported_reasoning_levels: ['low', 'medium', 'high', 'ultra'] },
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', supported_reasoning_levels: ['low', 'medium', 'high'] },
    ],
    issues: [],
  };

  const codexUltraRule = {
    id: 'logic-rule',
    name: '非视觉逻辑',
    enabled: true,
    priority: 20,
    match_description: '逻辑实现',
    path_globs: [],
    owner: 'subagent',
    backend: 'codex',
    gateway_id: '',
    model: 'gpt-6.2-astra',
    sandbox: 'workspace-write',
    reasoning_effort: 'ultra',
    strict_guard: false,
    notes: '',
  };

  // Codex (gpt-6.2-astra + ultra) -> DSH default should report incompatible model & effort
  const toDsh = planCrossEngineTransfer(codexUltraRule, 'subagent|dsh||', { doctor, lang: 'zh' });
  assert.ok(toDsh.migration);
  assert.equal(toDsh.migration.fromLane, 'codex');
  assert.equal(toDsh.migration.toLane, 'dsh');
  assert.deepEqual(toDsh.migration.issues.map((i) => i.kind), ['model', 'effort']);
  assert.equal(toDsh.migration.issues[1].suggestedValue, 'max');
  assert.equal(toDsh.nextRule.reasoning_effort, 'ultra');

  // Verify draft renders inside DSH lane with migration banner and unsupported effort fix button
  const rolesHtml = renderRolesPane({
    lang: 'zh',
    doctor,
    gateways: [],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respEditingRule: toDsh.nextRule,
    respMigration: toDsh.migration,
    responsibilities: {
      schema_version: 1,
      preset: 'custom',
      usage_priority: 'matrix',
      default_delegation_model: 'flash_lite',
      default_wait_mode: 'native_wait',
      fallback_owner: 'antigravity',
      rules: [codexUltraRule],
      updated_at: '2026-12-03T00:00:00Z',
    },
  }, t);
  const standaloneSection = rolesHtml.slice(rolesHtml.indexOf('data-testid="resp-rule-logic-rule"'));
  assert.match(standaloneSection, /class="lane-editor is-migrating"/);
  assert.match(standaloneSection, /data-testid="resp-migration-banner"/);
  assert.match(standaloneSection, /data-testid="resp-model-repick-badge"/);
  assert.match(standaloneSection, /class="lane-editor-route-pill is-migration-attention"/);
  assert.match(standaloneSection, /DSH 权限模式/);
  assert.match(standaloneSection, /data-testid="resp-effort-warn"/);
  assert.match(standaloneSection, /data-effort="max"[^>]*data-testid="resp-effort-fix"/);
  assert.match(standaloneSection, /data-action="edit-rule-effort" data-effort="ultra"[^>]*data-unsupported="true"/);

  // DSH (step-5 + max) -> Codex Sol should report effort downgrade without model reset
  const dshMaxRule = { ...codexUltraRule, backend: 'dsh', gateway_id: 'wb', model: 'step-5', reasoning_effort: 'max' };
  const toCodexSol = planCrossEngineTransfer(dshMaxRule, 'worker|codex||gpt-6.2-sol', { doctor, lang: 'zh' });
  assert.ok(toCodexSol.migration);
  assert.deepEqual(toCodexSol.migration.issues.map((i) => i.kind), ['effort']);
  assert.equal(toCodexSol.migration.issues[0].suggestedValue, 'high');

  // Codex read-only rule -> Host should report model, effort, sandbox
  const codexReadonlyRule = { ...codexUltraRule, owner: 'worker', sandbox: 'read-only', reasoning_effort: 'high' };
  const toAgy = planCrossEngineTransfer(codexReadonlyRule, 'host', { doctor, lang: 'zh' });
  assert.ok(toAgy.migration);
  assert.deepEqual(toAgy.migration.issues.map((i) => i.kind), ['model', 'effort', 'sandbox']);
  assert.equal(toAgy.nextRule.model, '');
  assert.equal(toAgy.nextRule.reasoning_effort, '');
  assert.equal(toAgy.nextRule.sandbox, 'workspace-write');

  // Compatible move: Codex default model + high effort -> DSH
  const compatRule = { ...codexUltraRule, owner: 'worker', model: '', reasoning_effort: 'high' };
  const toDshCompat = planCrossEngineTransfer(compatRule, 'worker|dsh||', { doctor, lang: 'zh' });
  assert.equal(toDshCompat.migration, null);
});

test('shimmer-text marks scoped sessions tab, running titles, and active reasoning/tool indicators', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { renderTopBar } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { renderSessionTree } = await import('../sidecars/agy-hub/dist/web/views/run-tree.js');
  const { buildDetailStreamItems, renderDetailHeader } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const css = readFileSync(join(__dirname, '../sidecars/agy-hub/web/styles.css'), 'utf8');
  assert.match(css, /\.shimmer-text\s*\{[\s\S]*background-color:\s*var\(--shimmer-base\)/);
  assert.match(css, /@keyframes\s+text-shimmer\s*\{[\s\S]*0%\s*\{\s*background-position:\s*100%\s+0;\s*\}[\s\S]*100%\s*\{\s*background-position:\s*0%\s+0;\s*\}/);

  const otherRunningSess = {
    session_key: 'session:codex:sid-other',
    latest_run_id: 'r-other',
    status: 'running',
    title: 'Other conv job',
    latest_timestamp: '2026-12-03T06:00:00Z',
    conversation_ids: ['conv-other'],
    runs: [{ run_id: 'r-other', conversation_id: 'conv-other', status: 'running', duration_ms: 0 }],
  };

  const topIdle = renderTopBar({ activeTab: 'engines', activeCount: 0, sessions: [], scopeFilter: 'all', doctorLoading: false, lang: 'zh' }, t);
  assert.doesNotMatch(topIdle, /shimmer-text/);

  const topOtherScope = renderTopBar({
    activeTab: 'live',
    activeCount: 1,
    scopeFilter: 'conversation',
    conversationId: 'conv-current',
    workspaceUris: [],
    conversations: {},
    sessions: [otherRunningSess],
    doctorLoading: false,
    lang: 'zh',
  }, t);
  assert.doesNotMatch(topOtherScope, /shimmer-text/);

  const topBusy = renderTopBar({
    activeTab: 'engines',
    activeCount: 2,
    scopeFilter: 'all',
    conversationId: 'conv-current',
    workspaceUris: [],
    conversations: {},
    sessions: [otherRunningSess],
    doctorLoading: false,
    lang: 'zh',
  }, t);
  assert.match(topBusy, /<span class="tab-label shimmer-text">会话<\/span>/);
  assert.doesNotMatch(topBusy, /tab-count|\(2\)/);

  const runningRun = {
    run_id: 'r-run', timestamp: '2026-12-03T06:00:00Z', status: 'running', duration_ms: 0,
    session_id: 'sid-run', title: 'Implementing shimmer', prompt_preview: 'Implementing shimmer', error: '',
    backend: 'codex', model: 'gpt-6.2-astra',
  };
  const doneRun = {
    run_id: 'r-done', timestamp: '2026-12-03T05:00:00Z', status: 'completed', duration_ms: 4000,
    session_id: 'sid-done', title: 'Finished job', prompt_preview: 'Finished job', error: '',
    backend: 'codex', model: 'gpt-6.2-astra',
  };
  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Implementing shimmer' },
    { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'Analyzing CSS...' },
    { seq: 3, kind: 'command', phase_id: 'p1', title: 'read', raw_type: 'tool_call', command: '{"file_path":"styles.css"}' },
    { seq: 4, kind: 'command', phase_id: 'p1', title: 'grep', raw_type: 'tool_call', command: '{"pattern":"tab"}' },
  ];
  const baseTreeState = {
    lang: 'zh',
    activeTab: 'live',
    selectedRunId: 'r-run',
    gateways: [],
    conversations: {},
    conversationId: '',
    workspaceUris: [],
    scopeFilter: 'all',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    expandedPrompts: new Set(),
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    collapsedSessions: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    sessions: [
      {
        session_key: 'session:codex:sid-run',
        latest_run_id: 'r-run',
        status: 'running',
        title: 'Implementing shimmer',
        latest_timestamp: '2026-12-03T06:00:00Z',
        backend: 'codex',
        changed_files_count: 0,
        runs: [runningRun],
      },
      {
        session_key: 'session:codex:sid-done',
        latest_run_id: 'r-done',
        status: 'completed',
        title: 'Finished job',
        latest_timestamp: '2026-12-03T05:00:00Z',
        backend: 'codex',
        changed_files_count: 0,
        runs: [doneRun],
      },
    ],
    detailCache: new Map([
      ['r-run', { run: runningRun, events, workedBlocks: computeWorkedBlocks(events) }],
      ['r-done', { run: doneRun, events: [], workedBlocks: [] }],
    ]),
  };

  const treeHtml = renderSessionTree({ ...baseTreeState, mobilePane: 'master' }, t);
  assert.match(treeHtml, /class="row-title ellipsis shimmer-text">Implementing shimmer<\/span>/);
  assert.match(treeHtml, /class="row-title ellipsis">Finished job<\/span>/);
  assert.doesNotMatch(treeHtml, /session-row is-active/);
  assert.match(renderSessionTree({ ...baseTreeState, mobilePane: 'detail' }, t), /session-row is-active/);

  const headerRunning = renderDetailHeader(baseTreeState, t);
  assert.match(headerRunning, /class="detail-bar-title ellipsis shimmer-text">Implementing shimmer<\/span>/);
  const headerDone = renderDetailHeader({ ...baseTreeState, selectedRunId: 'r-done' }, t);
  assert.match(headerDone, /class="detail-bar-title ellipsis">Finished job<\/span>/);

  const streamHtml = buildDetailStreamItems(baseTreeState, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(streamHtml, /<summary class="worked-summary">.*shimmer-text/);
  assert.match(streamHtml, /<span class="work-sub-title"><span class="shimmer-text">正在思考<\/span><span class="thinking-dots"/);
  assert.match(streamHtml, /class="work-tool-group-title">.*<span class="ellipsis shimmer-text">/s);
  assert.match(streamHtml, /class="mono ellipsis shimmer-text">read styles\.css<\/code>/);
  assert.doesNotMatch(streamHtml, /data-testid="live-indicator"/);
  assert.doesNotMatch(streamHtml, /stream-dot|ring-pulse/);

  const coldStartState = {
    ...baseTreeState,
    detailCache: new Map([
      ['r-run', { run: runningRun, events: [{ seq: 1, kind: 'prompt', phase_id: '', text: 'Cold start' }], workedBlocks: [] }],
    ]),
  };
  const coldStartHtml = buildDetailStreamItems(coldStartState, t).items.map((i) => i.html).join('\n');
  assert.match(coldStartHtml, /data-testid="live-indicator"><span class="live-ind-label"><span class="shimmer-text">[^<]+<\/span><span class="thinking-dots"/);

  const milestoneEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Audit' },
    { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.completed:reasoning', text: '**Testing a single write**' },
    { seq: 3, kind: 'command', phase_id: 'p1', title: 'read', raw_type: 'tool_call', command: '{"file_path":"a.ts"}' },
    { seq: 4, kind: 'step', phase_id: 'p2', title: 'Reasoning', raw_type: 'item.completed:reasoning', text: '**Created external build link...**' },
    { seq: 5, kind: 'command', phase_id: 'p2', title: 'pwsh', raw_type: 'tool_call', command: 'npm test' },
  ];
  const milestoneState = {
    ...baseTreeState,
    detailCache: new Map([
      ['r-run', { run: runningRun, events: milestoneEvents, workedBlocks: computeWorkedBlocks(milestoneEvents) }],
    ]),
  };
  const milestoneHtml = buildDetailStreamItems(milestoneState, t).items.map((i) => i.html).join('\n');
  assert.match(milestoneHtml, /<div class="work-thought-row"><span class="work-thought-text">Testing a single write\.<\/span><\/div>/);
  assert.match(milestoneHtml, /<div class="work-thought-row"><span class="work-thought-text"><span class="shimmer-text">Created external build link<\/span><span class="thinking-dots"/);
  assert.doesNotMatch(milestoneHtml, /data-testid="live-indicator"/);

  const afterReplyEvents = [...milestoneEvents, { seq: 6, kind: 'message', phase_id: 'p2', text: 'Done!' }];
  const afterReplyHtml = buildDetailStreamItems({
    ...baseTreeState,
    detailCache: new Map([
      ['r-run', { run: runningRun, events: afterReplyEvents, workedBlocks: computeWorkedBlocks(afterReplyEvents) }],
    ]),
  }, t).items.map((i) => i.html).join('\n');
  assert.match(afterReplyHtml, /<div class="work-thought-row"><span class="work-thought-text">Created external build link\.<\/span><\/div>/);
  assert.doesNotMatch(afterReplyHtml, /class="work-thought-text"><span class="shimmer-text"/);
});

test('tool items unwrap Windows cmd.exe wrappers while preserving full copyText', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const rawCmd = '"C:\\\\WINDOWS\\\\system32\\\\cmd.exe" /d /s /c "git status --short"';
  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Check status' },
    { seq: 2, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: rawCmd, exit_code: 0, duration_ms: 120 },
  ];
  const run = {
    run_id: 'cmd-unwrap', timestamp: '2026-12-03T08:00:00Z', status: 'completed', duration_ms: 120,
    session_id: 'sid-cmd', title: 'Status', prompt_preview: 'Check status', error: '',
  };
  const state = {
    lang: 'zh', selectedRunId: 'cmd-unwrap', gateways: [], expandedPrompts: new Set(),
    openKeys: new Set(), closedKeys: new Set(),
    sessions: [{ session_key: 'session:codex:sid-cmd', latest_run_id: 'cmd-unwrap', runs: [run] }],
    detailCache: new Map([['cmd-unwrap', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
  };
  const html = buildDetailStreamItems(state, createTranslator('zh')).items.map((item) => item.html).join('\n');
  assert.match(html, /class="tool-cat-ico is-cmd"/);
  assert.match(html, /<code class="mono ellipsis">git status --short<\/code>/);
  assert.match(html, /class="cmd-stat is-ok" data-testid="cmd-status"/);
  assert.match(html, /data-copy-text="&quot;C:\\\\WINDOWS\\\\system32\\\\cmd\.exe&quot; \/d \/s \/c &quot;git status --short&quot;"/);
});

test('auto-collapse keeps only active worked-block and active tool-group open, and makes edited files collapsible', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Fix and verify' },
    { seq: 2, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: 'npm run lint', exit_code: 1, duration_ms: 50 },
    { seq: 3, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: 'npm run typecheck', exit_code: 0, duration_ms: 80 },
    { seq: 4, kind: 'step', phase_id: 'p1', title: 'Edited files', raw_type: 'file_change', text: 'update D:\\Code\\Plugin\\agy-hub\\src\\core\\codex-quota.ts', duration_ms: 10 },
    { seq: 5, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: 'npm test', exit_code: 0, duration_ms: 90 },
    { seq: 6, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: 'node check.mjs' },
  ];
  const run = {
    run_id: 'auto-collapse', timestamp: '2026-12-03T08:00:00Z', status: 'running', duration_ms: 0,
    session_id: 'sid-auto', title: 'Auto collapse', prompt_preview: 'Fix and verify', error: '',
  };
  const makeState = (evList, status = 'running') => ({
    lang: 'zh', selectedRunId: 'auto-collapse', gateways: [], expandedPrompts: new Set(),
    openKeys: new Set(), closedKeys: new Set(),
    sessions: [{ session_key: 'session:codex:sid-auto', latest_run_id: 'auto-collapse', runs: [{ ...run, status }] }],
    detailCache: new Map([['auto-collapse', { run: { ...run, status }, events: evList, workedBlocks: computeWorkedBlocks(evList) }]]),
  });

  const runningHtml = buildDetailStreamItems(makeState(events, 'running'), createTranslator('zh')).items.map((item) => item.html).join('\n');
  assert.match(runningHtml, /<details class="worked-block" data-key="wb:auto-collapse:2" open data-rendered-open data-testid="worked-block">/);
  // First tool group had a failure but finished -> auto-collapsed (no open)
  assert.match(runningHtml, /<details class="work-tool-group" data-item-key="tg:2" data-testid="tool-group" data-key="tg:auto-collapse:2">/);
  // Second tool group is still running -> auto-opened
  assert.match(runningHtml, /<details class="work-tool-group" data-item-key="tg:5" data-testid="tool-group" data-key="tg:auto-collapse:5" open data-rendered-open>/);
  // Single edited file is collapsible (collapsed by default) with shortened path
  assert.match(runningHtml, /<details class="work-tool-group work-files-group" data-item-key="4" data-testid="edited-files-group" data-key="files:auto-collapse:4">/);
  assert.match(runningHtml, /<code class="mono">src\/core\/codex-quota\.ts<\/code>/);
  assert.match(runningHtml, /title="D:\\Code\\Plugin\\agy-hub\\src\\core\\codex-quota\.ts"/);

  // Once a reply arrives after the worked-block, worked-block auto-collapses too
  const withReply = [
    ...events.slice(0, 5),
    { seq: 6, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: 'node check.mjs', exit_code: 0, duration_ms: 40 },
    { seq: 7, kind: 'message', phase_id: 'p1', text: 'All done' },
  ];
  const afterReplyHtml = buildDetailStreamItems(makeState(withReply, 'running'), createTranslator('zh')).items.map((item) => item.html).join('\n');
  assert.match(afterReplyHtml, /<details class="worked-block" data-key="wb:auto-collapse:2" data-testid="worked-block">/);
});

test('detail stream removes response label, uses clickable prompt capsule, renders turn changes card in detail dock, and removes detail-foot-row', async () => {
  const { buildDetailStreamItems, renderDetailDock, renderDetailFooter, renderDetailHeader } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const longPrompt = 'Line 1\nLine 2\nLine 3\nLine 4 with details.';
  const makeState = (expanded = false, withSummaryFallback = false) => {
    const run = {
      run_id: 'callouts',
      timestamp: '2026-12-03T09:00:00Z',
      status: 'error',
      duration_ms: 1000,
      session_id: 'sid-callouts',
      title: 'Callouts',
      prompt_preview: longPrompt,
      changed_files_count: 2,
      changed_files: ['M src/core/codex-quota.ts', 'M tests/storage.test.cjs'],
      summary: withSummaryFallback ? 'Fallback summary reply.' : '',
      error: 'Execution failed cleanly.',
    };
    const events = [
      { seq: 1, kind: 'prompt', text: longPrompt },
      { seq: 2, kind: 'warning', text: 'To suppress this warning, set `suppress_unstable_features_warning = true`.' },
      ...(withSummaryFallback ? [] : [{ seq: 3, kind: 'message', text: 'Live stream reply.' }]),
    ];
    return {
      lang: 'zh',
      selectedRunId: 'callouts',
      gateways: [],
      expandedPrompts: expanded ? new Set(['callouts:1']) : new Set(),
      openKeys: new Set(),
      closedKeys: new Set(),
      filesCache: new Map([['callouts', {
        ok: true,
        files: [
          { path: 'src/core/codex-quota.ts', status: 'M', added: 91, deleted: 0, binary: false },
          { path: 'tests/storage.test.cjs', status: 'M', added: 0, deleted: 58, binary: false },
        ],
      }]]),
      followupQueue: [],
      sessions: [{ session_key: 'session:codex:sid-callouts', latest_run_id: 'callouts', runs: [run] }],
      detailCache: new Map([['callouts', { run, events, workedBlocks: [] }]]),
    };
  };

  const t = createTranslator('zh');
  const collapsedState = makeState(false, false);
  const headerHtml = renderDetailHeader(collapsedState, t);
  assert.match(headerHtml, /<span title="Callouts" class="detail-bar-title ellipsis">Callouts<\/span>/);

  const footerHtml = renderDetailFooter(collapsedState, t);
  assert.doesNotMatch(footerHtml, /detail-foot-row/);

  const collapsedHtml = buildDetailStreamItems(collapsedState, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(collapsedHtml, /detail-title/);
  assert.doesNotMatch(collapsedHtml, /stream-lbl|引擎回复|Assistant/);
  assert.doesNotMatch(collapsedHtml, /toggle-prompt-btn|stream-prompt-foot/);
  assert.doesNotMatch(collapsedHtml, /data-testid="turn-changes-card"/);
  assert.match(collapsedHtml, /<div class="stream-prompt-body is-clamped">/);
  assert.match(collapsedHtml, /data-action="expand-prompt" data-run-id="callouts:1" data-testid="prompt-bubble" aria-expanded="false"/);
  assert.match(collapsedHtml, /class="stream-banner is-warn"[\s\S]*class="stream-banner-ico"[\s\S]*data-testid="stream-warning"[\s\S]*<code class="inline-pill">suppress_unstable_features_warning = true<\/code>/);
  assert.match(collapsedHtml, /class="stream-banner is-crit"[\s\S]*class="stream-banner-ico"[\s\S]*data-testid="stream-error">Execution failed cleanly\./);

  const dockHtml = renderDetailDock(collapsedState, t);
  assert.match(dockHtml, /data-testid="detail-dock-card"/);
  assert.match(dockHtml, /data-testid="turn-changes-card"/);
  assert.match(dockHtml, /data-testid="files-changed-count">[^<]*<span>改动 2 个文件<\/span><span class="turn-changes-diff num"><span class="diff-stat-add">\+91<\/span><span class="diff-stat-del">-58<\/span>/);
  assert.match(dockHtml, /data-action="open-drawer" data-run-id="callouts" data-testid="review-btn"/);

  const expandedHtml = buildDetailStreamItems(makeState(true, true), t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(expandedHtml, /stream-lbl|引擎回复|Assistant/);
  assert.doesNotMatch(expandedHtml, /stream-prompt-body is-clamped/);
  assert.match(expandedHtml, /data-testid="prompt-bubble" aria-expanded="true"/);
});

test('session tree renders active workspace/conversation scope bindings & popover, and engines/stats render multi-account pool', async () => {
  const { renderSessionTree } = await import('../sidecars/agy-hub/dist/web/views/run-tree.js');
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { renderStatsPane } = await import('../sidecars/agy-hub/dist/web/views/stats.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('zh');
  const accounts = [
    {
      id: 'acct-1',
      account_id: 'org-1',
      email: 'one@example.com',
      label: '主力号',
      plan_type: 'pro',
      enabled: true,
      order: 0,
      cooldown_until: null,
      cooldown_reason: '',
      last_quota: {
        observed_at: Date.now(),
        plan_type: 'pro',
        five_hour: { used_percent: 20, remaining_percent: 80, resets_at: Date.now() + 3600_000, window_minutes: 300 },
        weekly: { used_percent: 40, remaining_percent: 60, resets_at: Date.now() + 86400_000, window_minutes: 10080 },
      },
      created_at: '2026-12-03T00:00:00Z',
      updated_at: '2026-12-03T00:00:00Z',
    },
    {
      id: 'acct-2',
      account_id: 'org-2',
      email: 'two@example.com',
      label: '备用号',
      plan_type: 'plus',
      enabled: true,
      order: 1,
      cooldown_until: Date.now() + 1800_000,
      cooldown_reason: 'quota',
      last_quota: null,
      created_at: '2026-12-03T00:00:00Z',
      updated_at: '2026-12-03T00:00:00Z',
    },
  ];

  // 0-record workspace bar with open scope popover
  const zeroWsHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'workspace',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: '',
    conversations: {},
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    codexAccounts: accounts,
    scopes: {
      schema_version: 1,
      workspaces: { 'd:/code/plugin/agy-hub': { template_id: 'budget', codex_account_id: 'acct-1', updated_at: '' } },
      sessions: {},
      updated_at: '',
    },
    scopePopover: {
      scopeType: 'workspace',
      key: 'd:/code/plugin/agy-hub',
      title: 'agy-hub',
      anchorId: 'active-ws-d:/code/plugin/agy-hub',
    },
  }, t);
  assert.match(zeroWsHtml, /data-testid="agy-ws-context"/);
  assert.match(zeroWsHtml, /data-testid="scope-popover"/);
  assert.match(zeroWsHtml, /data-action="scope-bind-template" data-scope-type="workspace"/);
  assert.doesNotMatch(zeroWsHtml, /data-action="scope-bind-account"/);
  assert.doesNotMatch(zeroWsHtml, /<button\b(?:(?!<\/button>).)*<button\b/s);

  // 0-record active sub-conversation bar binds exact conversationId (not parent rootId)
  const zeroConvHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'conversation',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: 'conv-abc',
    conversations: {
      'conv-abc': { conversation_id: 'conv-abc', title: 'Subtask', parent_conversation_id: 'root-parent', root_conversation_id: 'root-parent', project_name: 'agy-hub', is_subagent: true },
    },
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
  }, t);
  assert.match(zeroConvHtml, /data-testid="agy-conv-context"/);
  assert.match(zeroConvHtml, /data-testid="scope-bind-active-conv-conv-abc"/);
  assert.match(zeroConvHtml, /data-scope-key="conv-abc"/);

  // Engines pane multi-account pool
  const enginesHtml = renderEnginesPane({
    lang: 'zh',
    gateways: [],
    codexAccounts: accounts,
    codexAccountsStrategy: 'most_remaining',
    enginesOverview: {
      ok: true,
      checked_at: '',
      registry: '',
      backends: { codex: { id: 'codex', found: true, installed_version: '1.0.0' }, dsh: { id: 'dsh', found: true, installed_version: '0.2.2' } },
      gateways: [],
      engine_models: [],
      running_counts: { total: 0, by_engine: { codex: 0, dsh: 0 }, by_gateway: {}, by_model: {} },
      host_codex_login_available: true,
      auto_update_engines: true,
      engine_enabled: { codex: true, dsh: true },
    },
  }, t);
  assert.match(enginesHtml, /data-testid="codex-strategy-most_remaining" aria-selected="true"/);
  assert.match(enginesHtml, /data-testid="codex-strategy-expiring_soon"/);
  assert.match(enginesHtml, /data-testid="codex-strategy-desc"/);
  assert.match(enginesHtml, /data-testid="codex-account-acct-1"/);
  assert.match(enginesHtml, /data-drag-codex-account="acct-1"/);
  assert.match(enginesHtml, /lane-grip/);
  assert.doesNotMatch(enginesHtml, /data-action="codex-acct-up"/);
  assert.match(enginesHtml, /80%/);
  assert.match(enginesHtml, /data-testid="codex-account-acct-2"/);

  // Stats pane account switcher
  const statsHtml = renderStatsPane({
    lang: 'zh',
    statsWindow: '7d',
    statsEngine: 'all',
    scopeFilter: 'all',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: '',
    workspaceUris: [],
    codexAccounts: accounts,
    selectedQuotaAccountId: 'acct-1',
    quota: {
      account_id: 'acct-1',
      logged_in: true,
      observed_at: Date.now(),
      plan_type: 'pro',
      credits: null,
      five_hour: { used_percent: 20, remaining_percent: 80, resets_at: Date.now() + 3600_000, window_minutes: 300, start_at: Date.now() - 60_000, spend_usd: null, capacity_usd: null, cost_partial: false, previous_change_pct: null, peak_change_pct: null },
      weekly: { used_percent: 40, remaining_percent: 60, resets_at: Date.now() + 86400_000, window_minutes: 10080, start_at: Date.now() - 60_000, spend_usd: null, capacity_usd: null, cost_partial: false, previous_change_pct: null, peak_change_pct: null },
      cycles: [],
      overview: {
        today: { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
        '7d': { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
        '30d': { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
        all: { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
      },
      heatmap: { weeks: [], active_days: 0 },
      models_catalog: [],
    },
  }, t);
  assert.match(statsHtml, /data-testid="stats-quota-glance"/);
  assert.match(statsHtml, /data-testid="quota-glance-codex"/);
  assert.doesNotMatch(statsHtml, /data-testid="stats-codex-account-switcher"/);

  const codexStatsHtml = renderStatsPane({
    lang: 'zh',
    statsWindow: '7d',
    statsEngine: 'codex',
    scopeFilter: 'all',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: '',
    workspaceUris: [],
    codexAccounts: accounts,
    selectedQuotaAccountId: 'acct-1',
    quota: {
      account_id: 'acct-1',
      logged_in: true,
      observed_at: Date.now(),
      plan_type: 'pro',
      credits: null,
      five_hour: { used_percent: 20, remaining_percent: 80, resets_at: Date.now() + 3600_000, window_minutes: 300, start_at: Date.now() - 60_000, spend_usd: null, capacity_usd: null, cost_partial: false, previous_change_pct: null, peak_change_pct: null },
      weekly: { used_percent: 40, remaining_percent: 60, resets_at: Date.now() + 86400_000, window_minutes: 10080, start_at: Date.now() - 60_000, spend_usd: null, capacity_usd: null, cost_partial: false, previous_change_pct: null, peak_change_pct: null },
      cycles: [],
      overview: {
        today: { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
        '7d': { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
        '30d': { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
        all: { total_tokens: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, calls: 0, sessions: 0, spend_usd: null, cost_partial: false, weekly_percent: null },
      },
      heatmap: { weeks: [], active_days: 0 },
      models_catalog: [],
    },
  }, t);
  assert.match(codexStatsHtml, /data-testid="stats-codex-account-switcher"/);
  assert.match(codexStatsHtml, /class="scheme-pills stats-acct-pills"/);
  assert.match(codexStatsHtml, /data-action="select-quota-account" data-account-id="acct-1" aria-pressed="true"/);
  assert.match(codexStatsHtml, /class="stats-acct-strip"/);
  assert.match(codexStatsHtml, /class="scheme-pill stats-acct-pill"/);
});

test('global engine update banner hides on engines tab while staying active on other tabs', async () => {
  const { buildUpdateBannerState } = await import('../sidecars/agy-hub/dist/web/views/update-banner.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const progressState = {
    activeTab: 'engines',
    updateState: 'idle',
    updateInfo: null,
    runtimesProgress: null,
    runtimesProgressByBackend: {
      codex: { active: true, backend: 'codex', stage: 'installing', message: 'Downloading...', pct: 69, updated_at: 1 },
    },
    runtimes: {
      codex: { id: 'codex', display_name: 'OpenAI Codex CLI', found: true, installed_version: '0.173.0', latest_version: '0.174.0', update_available: true },
    },
  };
  assert.equal(buildUpdateBannerState(progressState, t).visible, false);

  const liveProgress = buildUpdateBannerState({ ...progressState, activeTab: 'live' }, t);
  assert.equal(liveProgress.visible, true);
  assert.equal(liveProgress.isProgress, true);
  assert.equal(liveProgress.isRuntimeBanner, true);
  assert.match(liveProgress.html, /data-update-progress/);
  assert.match(liveProgress.html, /data-update-fill/);

  const promptState = { ...progressState, runtimesProgressByBackend: {} };
  assert.equal(buildUpdateBannerState(promptState, t).visible, false);

  const livePrompt = buildUpdateBannerState({ ...promptState, activeTab: 'live' }, t);
  assert.equal(livePrompt.visible, true);
  assert.equal(livePrompt.isRuntimeBanner, true);
  assert.match(livePrompt.html, /data-testid="rt-banner-upgrade-btn"/);

  const pluginUpdateOnEngines = buildUpdateBannerState({
    ...progressState,
    updateInfo: { update_available: true, current_version: '1.2.1', latest_version: '1.2.2', can_self_update: true },
  }, t);
  assert.equal(pluginUpdateOnEngines.visible, true);
  assert.equal(Boolean(pluginUpdateOnEngines.isRuntimeBanner), false);
  assert.match(pluginUpdateOnEngines.html, /data-testid="update-install-btn"/);

  const doneBanner = buildUpdateBannerState({
    ...progressState,
    activeTab: 'live',
    runtimesProgressByBackend: { codex: { active: false, backend: 'codex', stage: 'done', message: 'Ready', pct: 100, updated_at: 2 } },
    runtimesDonePhaseByBackend: { codex: 'done' },
  }, t);
  assert.equal(doneBanner.visible, true);
  assert.equal(doneBanner.progressDone, true);
  assert.equal(doneBanner.progressPctText, '100%');
  assert.match(doneBanner.html, /ok-check-svg/);

  const leavingBanner = buildUpdateBannerState({
    ...progressState,
    activeTab: 'live',
    runtimesProgressByBackend: {},
    runtimesDonePhaseByBackend: { codex: 'leaving' },
    runtimes: {
      codex: { id: 'codex', display_name: 'OpenAI Codex CLI', found: true, installed_version: '0.174.0', latest_version: '0.174.0', update_available: false },
    },
  }, t);
  assert.equal(leavingBanner.visible, false);
});

test('engines progress omits raw fetch counts and renders completion state without flashing update button', async () => {
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const baseState = {
    lang: 'zh',
    gateways: [],
    runtimesProgress: null,
    runtimesProgressByBackend: {
      codex: { active: true, backend: 'codex', stage: 'installing', message: 'Downloading @openai/codex@latest (2)...', pct: 48, updated_at: 1 },
    },
    runtimesDonePhaseByBackend: {},
    runtimes: {
      codex: { id: 'codex', display_name: 'OpenAI Codex CLI', found: true, installed_version: '0.173.0', latest_version: '0.174.0', update_available: true },
      dsh: { id: 'dsh', display_name: 'DeepSeek Harness (Minimal Headless)', found: true, installed_version: '0.2.2-rc.5', latest_version: '0.2.2-rc.5', update_available: false },
    },
    doctor: { defaults: { engine_enabled: { codex: true, dsh: true }, dsh_session_mode: 'compact' }, models_catalog: [] },
  };

  const activeHtml = renderEnginesPane(baseState, t);
  assert.match(activeHtml, /正在下载安装…/);
  assert.doesNotMatch(activeHtml, /\(2\)/);
  assert.match(activeHtml, /data-eng-btn-pct="codex">48%/);

  const upgradeBtnHtml = renderEnginesPane({
    ...baseState,
    runtimesProgressByBackend: {},
  }, t);
  assert.match(upgradeBtnHtml, /class="eng-pill-btn"[^>]*data-testid="rt-upgrade-codex"/);

  const doneHtml = renderEnginesPane({
    ...baseState,
    runtimesProgressByBackend: {
      codex: { active: false, backend: 'codex', stage: 'done', message: 'Ready', pct: 100, updated_at: 2 },
    },
    runtimesDonePhaseByBackend: { codex: 'done' },
  }, t);
  assert.match(doneHtml, /data-testid="rt-done-codex"/);
  assert.match(doneHtml, /ok-check-svg/);
  assert.match(doneHtml, /class="eng-prog-fill is-done"/);
  assert.doesNotMatch(doneHtml, /data-testid="rt-upgrade-codex"/);
});

test('dual scope capsules enforce template rule guard and roles workbench separates draft from global', async () => {
  const { renderSessionTree } = await import('../sidecars/agy-hub/dist/web/views/run-tree.js');
  const { renderRolesPane, areRulesEqual } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const agyRule = {
    id: 'main-daily', name: '主控日常', enabled: true, priority: 10,
    match_description: '日常开发', path_globs: [], owner: 'antigravity',
    backend: '', gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: '', strict_guard: false, notes: '',
  };
  const codexRule = {
    id: 'complex-codex', name: 'Codex攻坚', enabled: true, priority: 20,
    match_description: '疑难逻辑', path_globs: [], owner: 'subagent',
    backend: 'codex', gateway_id: '', model: 'gpt-6.2-astra', sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false, notes: '',
  };
  const dshRule = {
    id: 'parallel-dsh', name: 'DSH并行', enabled: true, priority: 25,
    match_description: '脚本实现', path_globs: [], owner: 'subagent',
    backend: 'dsh', gateway_id: 'gw1', model: 'deepseek-v4.1-flash', sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false, notes: '',
  };

  // 1. Dual capsules: session inherits workspace template ('flagship', no DSH) & global priority ('matrix'),
  //    while priority popover disables DSH because effective template has no DSH rule.
  const priPopoverHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'conversation',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: 'conv-1',
    conversations: { 'conv-1': { conversation_id: 'conv-1', title: '内部数据问题梳理', parent_conversation_id: '', root_conversation_id: 'conv-1', project_name: 'agy-hub', is_subagent: false } },
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    responsibilities: {
      schema_version: 1, preset: 'balanced', usage_priority: 'matrix',
      default_delegation_model: 'flash_lite', default_wait_mode: 'native_wait', fallback_owner: 'antigravity',
      rules: [agyRule, codexRule, dshRule], updated_at: '',
    },
    scopeTemplates: [
      { id: 'flagship', name: 'Flagship', kind: 'builtin', supported_priorities: ['matrix', 'antigravity', 'codex'] },
      { id: 'balanced', name: 'Balanced', kind: 'builtin', supported_priorities: ['matrix', 'antigravity', 'codex', 'dsh'] },
    ],
    scopes: {
      schema_version: 1,
      workspaces: { 'd:/code/plugin/agy-hub': { template_id: 'flagship', updated_at: '' } },
      sessions: {},
      updated_at: '',
    },
    scopePopover: {
      kind: 'priority',
      scopeType: 'session',
      key: 'conv-1',
      title: '内部数据问题梳理',
      anchorId: 'active-conv-conv-1:pri',
      workspaceKey: 'd:/code/plugin/agy-hub',
    },
  }, t);
  assert.match(priPopoverHtml, /class="scope-bind-btn is-tpl is-inherited"[^>]*>\s*<span class="ellipsis">精兵攻坚<\/span>/);
  assert.match(priPopoverHtml, /class="scope-bind-btn is-pri is-inherited"[^>]*>\s*<span class="ellipsis">按分工<\/span>/);
  assert.match(priPopoverHtml, /data-testid="scope-priority-popover"/);
  assert.match(priPopoverHtml, /data-action="scope-bind-priority"[^>]*data-priority="codex"[^>]*>\s*<span class="hub-menu-item-title/s);
  assert.match(priPopoverHtml, /data-action="scope-bind-priority"[^>]*data-priority="dsh"[^>]*>\s*<span class="hub-menu-item-title/s);
  assert.doesNotMatch(priPopoverHtml, /请先在对应分组添加并启用至少一条场景/);

  // Bound priority renders solid .is-bound with engine dot
  const boundPriHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'conversation',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: 'conv-1',
    conversations: { 'conv-1': { conversation_id: 'conv-1', title: '内部数据问题梳理', parent_conversation_id: '', root_conversation_id: 'conv-1', project_name: 'agy-hub', is_subagent: false } },
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    responsibilities: {
      schema_version: 1, preset: 'flagship', usage_priority: 'matrix',
      default_delegation_model: 'flash_lite', default_wait_mode: 'native_wait', fallback_owner: 'antigravity',
      rules: [agyRule, codexRule], updated_at: '',
    },
    scopes: {
      schema_version: 1,
      workspaces: {},
      sessions: { 'conv-1': { usage_priority: 'codex', updated_at: '' } },
      updated_at: '',
    },
  }, t);
  assert.match(boundPriHtml, /class="scope-bind-btn is-pri is-bound"[^>]*>\s*<span class="conc-dot is-codex"/);

  // 2. Pure-config workbench: global is flagship+matrix, viewing custom tpl-custom with draft rule edits
  const rolesHtml = renderRolesPane({
    lang: 'zh',
    doctor: { ok: true, mode: 'windows', defaults: { model: 'gpt-6.2-astra' }, models_catalog: [], issues: [] },
    gateways: [],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respEditingRule: null,
    respMigration: null,
    respBuiltinPresets: {
      flagship: [agyRule, codexRule],
      balanced: [agyRule, codexRule, dshRule],
    },
    respViewingKey: 'tpl:tpl-custom',
    respDraftRulesByKey: {
      'tpl:tpl-custom': [agyRule, { ...dshRule, name: '新DSH脚本' }],
    },
    respDraftPriorityByKey: {
      'tpl:tpl-custom': 'dsh',
    },
    responsibilities: {
      schema_version: 1,
      preset: 'flagship',
      usage_priority: 'matrix',
      default_delegation_model: 'flash_lite',
      default_wait_mode: 'native_wait',
      fallback_owner: 'antigravity',
      rules: [agyRule, codexRule],
      custom_templates: [{ id: 'tpl-custom', name: 'FrontBuild 专用', rules: [agyRule, dshRule] }],
      updated_at: '',
    },
  }, t);
  assert.match(rolesHtml, /data-testid="resp-preset-flagship"[^>]*aria-selected="false"[^>]*><span class="scheme-global-dot"/);
  assert.match(rolesHtml, /data-testid="resp-template-tpl-custom"[^>]*aria-selected="true"[^>]*><span>FrontBuild 专用<\/span><span class="scheme-dirty-dot"/);
  assert.match(rolesHtml, /data-testid="resp-apply-bar"/);
  assert.match(rolesHtml, /当前全局：精兵攻坚 · 按分工/);
  assert.match(rolesHtml, /data-testid="resp-dirty-badge"/);
  assert.match(rolesHtml, /data-testid="resp-revert-draft-btn"/);
  assert.match(rolesHtml, /data-testid="resp-save-scheme-btn"/);
  assert.match(rolesHtml, /data-testid="resp-apply-global-btn"[^>]*>应用到全局<\/button>/);
  assert.match(rolesHtml, /data-testid="usage-priority-dsh" aria-selected="true"/);
  assert.match(rolesHtml, /data-testid="usage-priority-codex" aria-selected="false">/);
  assert.doesNotMatch(rolesHtml, /data-testid="usage-priority-codex"[^>]*disabled/);

  // 3. P1 regressions:
  // (a) Global custom template edited on disk -> apply button remains enabled even without local draft
  const editedGlobalTplHtml = renderRolesPane({
    lang: 'zh',
    doctor: { ok: true, mode: 'windows', defaults: { model: 'gpt-6.2-astra' }, models_catalog: [], issues: [] },
    gateways: [],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respEditingRule: null,
    respMigration: null,
    responsibilities: {
      schema_version: 1,
      preset: 'custom',
      active_template_id: 'tpl-custom',
      usage_priority: 'matrix',
      default_delegation_model: 'flash_lite',
      default_wait_mode: 'native_wait',
      fallback_owner: 'antigravity',
      rules: [agyRule, dshRule],
      custom_templates: [{ id: 'tpl-custom', name: 'FrontBuild 专用', rules: [agyRule, { ...dshRule, name: '新DSH脚本' }] }],
      updated_at: '',
    },
  }, t);
  assert.match(editedGlobalTplHtml, /data-testid="resp-apply-global-btn"[^>]*>应用到全局<\/button>/);
  assert.doesNotMatch(editedGlobalTplHtml, /data-testid="resp-apply-global-btn"[^>]*disabled/);

  // (b) Global priority downgrade in scheme A does not leak into scheme B
  const { resolveWorkbenchState } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const wbB = resolveWorkbenchState({
    responsibilities: {
      schema_version: 1, preset: 'flagship', usage_priority: 'codex',
      default_delegation_model: 'flash_lite', default_wait_mode: 'native_wait', fallback_owner: 'antigravity',
      rules: [agyRule, codexRule],
      custom_templates: [{ id: 'tpl-b', name: 'Scheme B', rules: [agyRule, codexRule] }],
      updated_at: '',
    },
    respBuiltinPresets: { flagship: [agyRule, codexRule], budget: [agyRule, dshRule] },
    respViewingKey: 'tpl:tpl-b',
    respDraftRulesByKey: {},
    respDraftPriorityByKey: { 'preset:budget': 'matrix' },
  });
  assert.equal(wbB.viewingPriority, 'codex');

  // (c) Sidebar global inheritance uses live global snapshot rules, and deleted session template falls back to workspace
  const deletedSessionTplHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'conversation',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: 'conv-1',
    conversations: { 'conv-1': { conversation_id: 'conv-1', title: '内部数据问题梳理', parent_conversation_id: '', root_conversation_id: 'conv-1', project_name: 'agy-hub', is_subagent: false } },
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    responsibilities: {
      schema_version: 1, preset: 'custom', active_template_id: 'tpl-global', usage_priority: 'matrix',
      default_delegation_model: 'flash_lite', default_wait_mode: 'native_wait', fallback_owner: 'antigravity',
      rules: [agyRule, codexRule],
      custom_templates: [{ id: 'tpl-global', name: 'GlobalCustom', rules: [agyRule, dshRule] }],
      updated_at: '',
    },
    scopeTemplates: [
      { id: 'balanced', name: 'Balanced', kind: 'builtin', supported_priorities: ['matrix', 'antigravity', 'codex', 'dsh'] },
      { id: 'tpl-global', name: 'GlobalCustom', kind: 'custom', supported_priorities: ['matrix', 'antigravity', 'dsh'] },
    ],
    scopes: {
      schema_version: 1,
      workspaces: { 'd:/code/plugin/agy-hub': { template_id: 'balanced', updated_at: '' } },
      sessions: { 'conv-1': { template_id: 'deleted-tpl', updated_at: '' } },
      updated_at: '',
    },
    scopePopover: {
      kind: 'priority',
      scopeType: 'session',
      key: 'conv-1',
      title: '内部数据问题梳理',
      anchorId: 'active-conv-conv-1:pri',
      workspaceKey: 'd:/code/plugin/agy-hub',
    },
  }, t);
  // Session falls back to workspace ('balanced') so both codex and dsh are enabled
  assert.match(deletedSessionTplHtml, /data-action="scope-bind-priority"[^>]*data-priority="codex"[^>]*>\s*<span class="hub-menu-item-title/s);
  assert.match(deletedSessionTplHtml, /data-action="scope-bind-priority"[^>]*data-priority="dsh"[^>]*>\s*<span class="hub-menu-item-title/s);
});

test('custom scheme pills expose inline rename and preserve the in-progress name draft', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const agyRule = {
    id: 'main-daily', name: '主控日常', enabled: true, priority: 10,
    match_description: '日常开发', path_globs: [], owner: 'antigravity',
    backend: '', gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: '', strict_guard: false, notes: '',
  };
  const baseState = {
    lang: 'zh',
    doctor: { ok: true, mode: 'windows', defaults: { model: 'gpt-6.2-astra' }, models_catalog: [], issues: [] },
    gateways: [],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respSchemeNameDraft: '',
    respEditingRule: null,
    respMigration: null,
    respBuiltinPresets: { flagship: [agyRule], balanced: [agyRule], budget: [agyRule] },
    respViewingKey: 'tpl:tpl-selected',
    respDraftRulesByKey: {},
    respDraftPriorityByKey: {},
    responsibilities: {
      schema_version: 1,
      preset: 'flagship',
      usage_priority: 'matrix',
      default_delegation_model: 'flash_lite',
      default_wait_mode: 'native_wait',
      fallback_owner: 'antigravity',
      rules: [agyRule],
      custom_templates: [
        { id: 'tpl-selected', name: '前端方案', rules: [agyRule] },
        { id: 'tpl-other', name: '后端方案', rules: [agyRule] },
      ],
      updated_at: '',
    },
  };

  const html = renderRolesPane(baseState, t);
  assert.match(html, /data-testid="resp-template-tpl-other"[^>]*aria-selected="false"/);
  assert.match(html, /class="scheme-pill-edit"[^>]*data-action="resp-rename-template"[^>]*data-testid="resp-rename-pill-tpl-other"/);

  const renameHtml = renderRolesPane({
    ...baseState,
    respTemplateRenamingId: 'tpl-selected',
    respSchemeNameDraft: '正在输入的新名字',
  }, t);
  assert.match(renameHtml, /id="scheme-name-input"[^>]*value="正在输入的新名字"/);
  assert.doesNotMatch(renameHtml, /id="scheme-name-input"[^>]*value="前端方案"/);

  const unsavedHtml = renderRolesPane({
    ...baseState,
    respViewingKey: 'custom:unsaved',
    responsibilities: {
      ...baseState.responsibilities,
      preset: 'custom',
      custom_templates: [],
      rules: [agyRule],
    },
  }, t);
  assert.match(unsavedHtml, /data-action="resp-new-template"[^>]*data-testid="resp-save-current-scheme-btn"[^>]*>存为方案</);
  assert.match(unsavedHtml, /class="scheme-pill-wrap is-selected"/);
  assert.match(unsavedHtml, /class="scheme-pill is-custom is-unsaved/);
  assert.match(unsavedHtml, /data-testid="resp-save-unsaved-pill"/);
  assert.match(unsavedHtml, /data-testid="resp-delete-unsaved"/);
  assert.match(unsavedHtml, /data-testid="resp-delete-unsaved-btn"/);
});

test('save scheme button appears when only the scheme priority draft differs from global', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const agyRule = {
    id: 'main-daily', name: '主控日常', enabled: true, priority: 10,
    match_description: '日常开发', path_globs: [], owner: 'antigravity',
    backend: '', gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: '', strict_guard: false, notes: '',
  };
  const state = {
    lang: 'zh',
    doctor: { ok: true, mode: 'windows', defaults: { model: 'gpt-6.2-astra' }, models_catalog: [], issues: [] },
    gateways: [],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respEditingRule: null,
    respMigration: null,
    respBuiltinPresets: { flagship: [agyRule], balanced: [agyRule], budget: [agyRule] },
    respViewingKey: 'tpl:tpl-priority',
    respDraftRulesByKey: {},
    respDraftPriorityByKey: { 'tpl:tpl-priority': 'dsh' },
    responsibilities: {
      schema_version: 1,
      preset: 'flagship',
      usage_priority: 'matrix',
      default_delegation_model: 'flash_lite',
      default_wait_mode: 'native_wait',
      fallback_owner: 'antigravity',
      rules: [agyRule],
      custom_templates: [{ id: 'tpl-priority', name: '优先级方案', rules: [agyRule] }],
      updated_at: '',
    },
  };

  const html = renderRolesPane(state, t);
  assert.match(html, /data-testid="resp-save-scheme-btn"/);
  assert.match(html, /data-testid="usage-priority-dsh" aria-selected="true"/);

  const syncedHtml = renderRolesPane({ ...state, respDraftPriorityByKey: {} }, t);
  assert.doesNotMatch(syncedHtml, /data-testid="resp-save-scheme-btn"/);
});

test('responsibility rule equality ignores property insertion order and detects each field change', async () => {
  const { areRulesEqual } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const rule = {
    id: 'review', name: 'Review', enabled: true, priority: 10, match_description: 'Review changes',
    path_globs: ['src/**', 'tests/**'], owner: 'subagent', backend: 'codex', gateway_id: '', model: 'astra',
    sandbox: 'read-only', reasoning_effort: 'high', strict_guard: false, notes: '',
  };
  const reordered = Object.fromEntries(Object.entries(structuredClone(rule)).reverse());
  assert.equal(areRulesEqual([rule], [reordered]), true);
  assert.equal(areRulesEqual([rule], [{ ...rule, exclusive_group: '', strict_guard: undefined }]), true);
  assert.equal(areRulesEqual([rule], []), false);
  assert.equal(areRulesEqual([rule], [{ ...rule, path_globs: [...rule.path_globs, 'docs/**'] }]), false);

  const changes = {
    id: 'fix', name: 'Fix', enabled: false, exclusive_group: 'review', priority: 20,
    match_description: 'Fix issues', path_globs: ['tests/**', 'src/**'], owner: 'antigravity',
    backend: 'dsh', gateway_id: 'gw', model: 'kimi', sandbox: 'workspace-write',
    reasoning_effort: 'low', strict_guard: true, browser: false, approval_policy: 'ask', notes: 'Updated',
  };
  for (const [field, value] of Object.entries(changes)) {
    assert.equal(areRulesEqual([rule], [{ ...rule, [field]: value }]), false, field);
  }
});

test('an applied flagship preset has no pending badge and disables apply to global', async () => {
  const { buildBuiltinPresetsMap, buildPresetConfig, validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const { resolveWorkbenchState, renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const state = {
    lang: 'zh',
    gateways: [],
    respSaving: false,
    responsibilities: validateResponsibilityConfig(buildPresetConfig('flagship')),
    respBuiltinPresets: buildBuiltinPresetsMap(),
  };
  const wb = resolveWorkbenchState(state);
  assert.equal(wb.isDifferentFromGlobal, false);
  assert.equal(wb.isRulesDirty, false);
  const html = renderRolesPane(state, createTranslator('zh'));
  assert.doesNotMatch(html, /data-testid="resp-pending-badge"/);
  assert.match(html, /<button\b[^>]*data-testid="resp-apply-global-btn"[^>]*\sdisabled\b/);
});

test('fallback chain helpers, DSH effort filtering, and legacy main-dsh rendering work cleanly', async () => {
  const {
    collectRuleEffortChoices,
    computeRuleChainStates,
    detectFallbackPrimaryMode,
    promoteRuleInGroup,
    renderRolesPane,
    reorderFallbackPrimaryMode,
  } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { renderSessionTree } = await import('../sidecars/agy-hub/dist/web/views/run-tree.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const agyRule = {
    id: 'main-daily', name: '主控日常', enabled: true, priority: 10,
    match_description: '日常', path_globs: [], owner: 'host',
    backend: '', gateway_id: '', model: '', sandbox: 'workspace-write',
    reasoning_effort: '', strict_guard: false, notes: '',
  };
  const hardCodex = {
    id: 'hard-fix', exclusive_group: 'hard', name: '疑难攻坚', enabled: true, priority: 20,
    match_description: '攻坚', path_globs: [], owner: 'worker',
    backend: 'codex', gateway_id: '', model: 'gpt-6.2-astra', sandbox: 'workspace-write',
    reasoning_effort: 'max', strict_guard: false, notes: '',
  };
  const hardKimi = {
    id: 'hard-fix-kimi', exclusive_group: 'hard', name: '疑难攻坚', enabled: true, priority: 21,
    match_description: '攻坚', path_globs: [], owner: 'worker',
    backend: 'dsh', gateway_id: 'gw', model: 'kimi-k3.1-pro', sandbox: 'workspace-write',
    reasoning_effort: 'high', strict_guard: false, notes: '',
  };
  const researchDsh = {
    id: 'research-dsh', name: '大仓调研', enabled: true, priority: 40,
    match_description: '扫库', path_globs: [], owner: 'worker',
    backend: 'dsh', gateway_id: 'gw', model: 'deepseek-v4.1-flash', sandbox: 'read-only',
    reasoning_effort: 'high', strict_guard: false, notes: '',
  };
  const rules = [agyRule, hardCodex, hardKimi, researchDsh];

  // 1. Primary order detection & non-destructive reordering (enabled remains true on both)
  assert.equal(detectFallbackPrimaryMode(rules), 'codex');
  const subFirst = reorderFallbackPrimaryMode(rules, 'substitute');
  assert.equal(detectFallbackPrimaryMode(subFirst), 'substitute');
  assert.equal(subFirst.find((r) => r.id === 'hard-fix-kimi').priority, 20);
  assert.equal(subFirst.find((r) => r.id === 'hard-fix').priority, 21);
  assert.equal(subFirst.every((r) => r.enabled), true);

  const promotedBack = promoteRuleInGroup(subFirst, 'hard-fix');
  assert.equal(detectFallbackPrimaryMode(promotedBack), 'codex');

  // 2. Chain states under normal, Codex quota-paused, DSH-disabled, and autoSubstitute=false
  const normalStates = computeRuleChainStates(rules, { codexAvailable: true, dshAvailable: true, autoSubstitute: true });
  assert.equal(normalStates.get('hard-fix').state, 'active');
  assert.equal(normalStates.get('hard-fix-kimi').state, 'standby');
  assert.equal(normalStates.get('hard-fix-kimi').rank, 2);

  const codexPausedStates = computeRuleChainStates(rules, {
    codexAvailable: false, dshAvailable: true, codexReason: 'quota', autoSubstitute: true,
  });
  assert.equal(codexPausedStates.get('hard-fix').state, 'paused');
  assert.equal(codexPausedStates.get('hard-fix').unavailableReason, 'quota');
  assert.equal(codexPausedStates.get('hard-fix-kimi').state, 'promoted');

  const dshOffOnSubFirst = computeRuleChainStates(subFirst, {
    codexAvailable: true, dshAvailable: false, autoSubstitute: true,
  });
  assert.equal(dshOffOnSubFirst.get('hard-fix-kimi').state, 'paused');
  assert.equal(dshOffOnSubFirst.get('hard-fix').state, 'promoted');
  assert.equal(dshOffOnSubFirst.get('research-dsh').state, 'paused');

  const noAutoSubStates = computeRuleChainStates(rules, {
    codexAvailable: false, dshAvailable: true, codexReason: 'disabled', autoSubstitute: false,
  });
  assert.equal(noAutoSubStates.get('hard-fix').state, 'paused');
  assert.equal(noAutoSubStates.get('hard-fix-kimi').state, 'standby');

  const mainOnlyStates = computeRuleChainStates(rules, {
    codexAvailable: true, dshAvailable: true, autoSubstitute: true, usagePriority: 'host',
  });
  assert.equal(mainOnlyStates.get('main-daily').state, 'active');
  assert.equal(mainOnlyStates.get('hard-fix').state, 'dormant');
  assert.equal(mainOnlyStates.get('hard-fix-kimi').state, 'dormant');
  assert.equal(mainOnlyStates.get('research-dsh').state, 'dormant');

  // 3. DSH effort filtering per model
  const dshState = {
    doctor: null,
    respDshModelEfforts: {
      'deepseek-v4.1-flash': ['low', 'medium', 'high', 'max'],
      'kimi-k3.1-pro': ['low', 'medium', 'high', 'max'],
      'minimax-m4': ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  };
  assert.deepEqual(collectRuleEffortChoices(researchDsh, dshState).supported, ['low', 'medium', 'high', 'max']);
  assert.deepEqual(collectRuleEffortChoices(hardKimi, dshState).supported, ['low', 'medium', 'high', 'max']);
  assert.deepEqual(collectRuleEffortChoices({ ...researchDsh, model: 'minimax-m4' }, dshState).supported, ['low', 'medium', 'high', 'xhigh', 'max']);

  // 4. renderRolesPane: 3 preset pills (no main-dsh), fallback controls, paused/promoted states & promote btn
  const baseRolesState = {
    lang: 'zh',
    doctor: { ok: true, mode: 'windows', defaults: { model: 'gpt-6.2-astra' }, models_catalog: [], issues: [] },
    gateways: [],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respEditingRule: null,
    respMigration: null,
    respBuiltinPresets: { flagship: rules, balanced: rules, budget: rules },
    respDshModelEfforts: dshState.respDshModelEfforts,
    respCodexAvailable: true,
    respDshAvailable: true,
    respCodexUnavailableReason: '',
    responsibilities: {
      schema_version: 2,
      preset: 'flagship',
      auto_substitute: true,
      usage_priority: 'matrix',
      fallback_owner: 'host',
      rules,
      updated_at: '',
    },
  };
  const {
    reorderRuleInGroup,
    moveRuleInGroup,
    reorderRoleUnits,
    buildRoleEditDraft,
    commitRoleEditDraft,
  } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const normalRolesHtml = renderRolesPane(baseRolesState, t);
  assert.match(normalRolesHtml, /data-testid="resp-preset-flagship"/);
  assert.match(normalRolesHtml, /data-testid="resp-preset-balanced"/);
  assert.match(normalRolesHtml, /data-testid="resp-preset-budget"/);
  assert.doesNotMatch(normalRolesHtml, /data-testid="resp-preset-main-dsh"/);
  assert.doesNotMatch(normalRolesHtml, /fallback-order-codex|fallback-order-substitute/);
  assert.doesNotMatch(normalRolesHtml, /class="resp-engine-box"/);
  assert.match(normalRolesHtml, /data-testid="usage-priority-box"[\s\S]*data-testid="resp-auto-substitute-toggle"/);
  assert.match(normalRolesHtml, /aria-checked="true"[^>]*data-testid="resp-auto-substitute-toggle"/);
  assert.match(normalRolesHtml, /data-testid="resp-rules-list"/);
  const rulesListSection = normalRolesHtml.slice(normalRolesHtml.indexOf('data-testid="resp-rules-list"'));
  assert.doesNotMatch(rulesListSection, /<input type="checkbox"/);
  assert.doesNotMatch(rulesListSection, />待命</);
  assert.doesNotMatch(rulesListSection, />\+\s*备选</);
  assert.doesNotMatch(rulesListSection, /data-action="resp-edit-rule"/);
  assert.match(rulesListSection, /data-action="resp-edit-unit" data-unit-key="group:hard"/);
  assert.match(rulesListSection, /class="[^"]*\bis-lit\b[^"]*"[^>]*data-testid="resp-rule-hard-fix"/);
  assert.match(rulesListSection, /class="[^"]*\bis-standby\b[^"]*"[^>]*data-testid="resp-rule-hard-fix-kimi"/);
  assert.match(rulesListSection, /class="role-check" role="checkbox"[^>]*data-action="resp-toggle-group" data-group-id="hard"/);
  assert.match(rulesListSection, /class="role-switch is-sub" role="switch"[^>]*data-action="resp-toggle-rule" data-rule-id="hard-fix"/);

  // Unified Role Editor draft/commit helpers & HTML rendering
  const groupDraft = buildRoleEditDraft(rules, 'group:hard');
  assert.ok(groupDraft);
  assert.equal(groupDraft.executors.length, 2);
  const editedGroupRules = commitRoleEditDraft(rules, {
    ...groupDraft,
    name: '架构重构攻坚',
    match_description: '跨模块并发重构',
    notes: '补充测试护栏',
    sandbox: 'read-only',
  }, dshState);
  const editedMembers = editedGroupRules.filter((r) => r.exclusive_group === 'hard');
  assert.equal(editedMembers.length, 2);
  assert.ok(editedMembers.every((r) => r.name === '架构重构攻坚' && r.match_description === '跨模块并发重构' && r.notes === '补充测试护栏' && r.sandbox === 'read-only'));

  const shrunkRules = commitRoleEditDraft(rules, {
    ...groupDraft,
    executors: [groupDraft.executors[0]],
  }, dshState);
  assert.equal(shrunkRules.find((r) => r.id === 'hard-fix').exclusive_group, undefined);
  assert.equal(shrunkRules.find((r) => r.id === 'hard-fix-kimi'), undefined);

  const singleDraft = buildRoleEditDraft(rules, 'rule:research-dsh');
  const expandedSingleRules = commitRoleEditDraft(rules, {
    ...singleDraft,
    executors: [
      ...singleDraft.executors,
      { id: 'research-codex-bak', enabled: true, backend: 'codex', gateway_id: '', model: '', reasoning_effort: 'high' },
    ],
  }, dshState);
  const expandedDsh = expandedSingleRules.find((r) => r.id === 'research-dsh');
  const expandedBak = expandedSingleRules.find((r) => r.id === 'research-codex-bak');
  assert.ok(expandedDsh.exclusive_group);
  assert.equal(expandedDsh.exclusive_group, expandedBak.exclusive_group);

  const roleEditorHtml = renderRolesPane({
    ...baseRolesState,
    respEditingRole: groupDraft,
  }, t);
  assert.match(roleEditorHtml, /data-testid="resp-role-form"/);
  assert.doesNotMatch(roleEditorHtml, /name="exclusive_group"/);
  assert.doesNotMatch(roleEditorHtml, /data-action="role-exec-move"/);
  assert.match(roleEditorHtml, /data-drag-exec-id="hard-fix" data-testid="role-exec-row-hard-fix"[\s\S]*class="lane-grip is-sub"/);
  assert.match(roleEditorHtml, /data-testid="role-exec-row-hard-fix-kimi"/);
  assert.match(normalRolesHtml, /data-testid="resp-group-hard"/);
  assert.doesNotMatch(normalRolesHtml, /data-testid="lane-standalone"/);
  assert.match(normalRolesHtml, /data-testid="resp-rank-hard-fix"[^>]*>1</);
  assert.match(normalRolesHtml, /data-testid="resp-rank-hard-fix-kimi"[^>]*>2</);

  const twoGroupRules = [
    ...rules,
    { ...hardCodex, id: 'code-review', exclusive_group: 'review', priority: 30, sandbox: 'read-only' },
    { ...hardKimi, id: 'code-review-m4', exclusive_group: 'review', priority: 31, sandbox: 'read-only' },
  ];
  const reorderedRules = reorderRuleInGroup(twoGroupRules, 'hard-fix-kimi', 'hard-fix', 'before');
  assert.deepEqual(
    reorderedRules.filter((r) => r.exclusive_group === 'hard').map((r) => [r.id, r.priority]),
    [['hard-fix-kimi', 20], ['hard-fix', 21]],
  );
  assert.deepEqual(
    reorderedRules.filter((r) => r.exclusive_group === 'review').map((r) => [r.id, r.priority]),
    [['code-review', 30], ['code-review-m4', 31]],
  );
  const movedBack = moveRuleInGroup(reorderedRules, 'hard-fix', -1);
  assert.deepEqual(
    movedBack.filter((r) => r.exclusive_group === 'hard').map((r) => r.id),
    ['hard-fix', 'hard-fix-kimi'],
  );

  const reorderedUnits = reorderRoleUnits(rules, 'group:hard', 'rule:research-dsh', 'after');
  assert.deepEqual(
    reorderedUnits.map((r) => r.id),
    ['main-daily', 'research-dsh', 'hard-fix', 'hard-fix-kimi'],
  );

  const dshAllInHtml = renderRolesPane({
    ...baseRolesState,
    responsibilities: { ...baseRolesState.responsibilities, usage_priority: 'dsh' },
  }, t);
  assert.match(dshAllInHtml, /data-testid="resp-rank-hard-fix"[^>]*>1</);
  assert.match(dshAllInHtml, /class="[^"]*\bis-standby\b[^"]*"[^>]*data-testid="resp-rule-hard-fix"/);
  assert.match(dshAllInHtml, /class="[^"]*\bis-lit\b[^"]*"[^>]*data-testid="resp-rule-hard-fix-kimi"/);
  assert.match(dshAllInHtml, /data-testid="resp-priority-hard-fix-kimi"[^>]*>⚡ DSH</);

  const codexAllInHtml = renderRolesPane({
    ...baseRolesState,
    responsibilities: {
      ...baseRolesState.responsibilities,
      usage_priority: 'codex',
      rules,
    },
  }, t);
  assert.match(codexAllInHtml, /data-testid="resp-rule-research-dsh"/);
  assert.match(codexAllInHtml, /data-testid="resp-rerouted-research-dsh"[^>]*>↪ 临时走 Codex · 自动</);

  const pausedRolesHtml = renderRolesPane({
    ...baseRolesState,
    respCodexAvailable: false,
    respCodexUnavailableReason: 'quota',
  }, t);
  assert.match(pausedRolesHtml, /class="[^"]*\bis-unavailable\b[^"]*"[^>]*data-testid="resp-rule-hard-fix"/);
  assert.match(pausedRolesHtml, /data-testid="resp-paused-hard-fix"[^>]*>[^<]*额度用尽/);
  assert.match(pausedRolesHtml, /data-testid="resp-promoted-hard-fix-kimi"/);

  // 5. Canonical flagship scope binding displays as Focused Strike, and removed legacy main-dsh shows deleted notice
  const canonicalScopeHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'conversation',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: 'conv-legacy',
    conversations: { 'conv-legacy': { conversation_id: 'conv-legacy', title: 'Legacy', parent_conversation_id: '', root_conversation_id: 'conv-legacy', project_name: 'agy-hub', is_subagent: false } },
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    responsibilities: baseRolesState.responsibilities,
    scopeTemplates: [
      { id: 'flagship', name: 'Focused Strike', kind: 'builtin', supported_priorities: ['matrix', 'host', 'codex', 'dsh'] },
    ],
    scopes: {
      schema_version: 2,
      workspaces: {},
      sessions: { 'conv-legacy': { template_id: 'flagship', updated_at: '' } },
      updated_at: '',
    },
  }, t);
  assert.match(canonicalScopeHtml, /class="scope-bind-btn is-tpl is-bound"[^>]*>\s*<span class="ellipsis">精兵攻坚<\/span>/);
  assert.doesNotMatch(canonicalScopeHtml, /模板已删除/);

  const unaliasedLegacyHtml = renderSessionTree({
    lang: 'zh',
    sessions: [],
    gateways: [],
    scopeFilter: 'conversation',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    conversationId: 'conv-legacy',
    conversations: { 'conv-legacy': { conversation_id: 'conv-legacy', title: 'Legacy', parent_conversation_id: '', root_conversation_id: 'conv-legacy', project_name: 'agy-hub', is_subagent: false } },
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    responsibilities: baseRolesState.responsibilities,
    scopeTemplates: [
      { id: 'flagship', name: 'Focused Strike', kind: 'builtin', supported_priorities: ['matrix', 'host', 'codex', 'dsh'] },
    ],
    scopes: {
      schema_version: 2,
      workspaces: {},
      sessions: { 'conv-legacy': { template_id: 'main-dsh', updated_at: '' } },
      updated_at: '',
    },
  }, t);
  assert.match(unaliasedLegacyHtml, /模板已删除/);
});

test('markdown & stream render remote, data-url, and local images, thinking thumbnails, and lightbox HTML', async () => {
  const { renderMarkdownHtml } = await import('../sidecars/agy-hub/dist/web/markdown.js');
  const { buildDetailStreamItems, renderLightboxHtml } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('zh');
  const mdHtml = renderMarkdownHtml([
    '![remote](https://example.com/a.png)',
    '![data](data:image/png;base64,iVBOR)',
    '![local](artifacts/shot.png)',
  ].join('\n\n'));
  assert.match(mdHtml, /class="md-img"[^>]*src="https:\/\/example\.com\/a\.png"[^>]*data-action="open-lightbox"/);
  assert.match(mdHtml, /class="md-img"[^>]*src="data:image\/png;base64,iVBOR"[^>]*data-action="open-lightbox"/);
  assert.match(mdHtml, /data-local-img-src="artifacts\/shot\.png"/);

  const events = [
    {
      seq: 1,
      kind: 'prompt',
      phase_id: '',
      text: 'Inspect this screenshot',
      images: [{ path: 'media/in-1.png', name: 'in-1.png', mime: 'image/png', bytes: 120 }],
    },
    {
      seq: 2,
      kind: 'command',
      phase_id: 'p1',
      title: 'read_image',
      tool: 'read_image',
      command: 'read_image docs/ui.png',
      exit_code: 0,
      duration_ms: 40,
      images: [{ path: 'docs/ui.png', name: 'ui.png', mime: 'image/png', bytes: 256 }],
    },
    {
      seq: 3,
      kind: 'response',
      phase_id: 'p1',
      text: 'Done: ![shot](docs/ui.png)',
    },
  ];
  const run = {
    run_id: 'img-run',
    timestamp: '2026-12-04T09:00:00Z',
    status: 'completed',
    duration_ms: 1200,
    session_id: 'sid-img',
    mode: 'dsh',
    model: 'deepseek-v4.1-flash',
    title: 'Image test',
    prompt_preview: 'Inspect',
    error: '',
  };
  const state = {
    lang: 'zh',
    selectedRunId: 'img-run',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(['wb:img-run:2', 'cmd:img-run:2']),
    closedKeys: new Set(),
    sessions: [{ session_key: 'session:dsh:sid-img', latest_run_id: 'img-run', runs: [run] }],
    detailCache: new Map([['img-run', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
  };
  const html = buildDetailStreamItems(state, t).items.map((item) => item.html).join('\n');
  assert.match(html, /class="prompt-images-grid" data-run-id="img-run"[^>]*data-testid="prompt-images-grid"/);
  assert.match(html, /<details class="work-cmd[^"]*"[^>]*data-item-key="2"[^>]*>[\s\S]*class="tool-image-strip" data-run-id="img-run"[^>]*data-testid="tool-image-strip"[\s\S]*<\/details>/);
  assert.doesNotMatch(html, /cmd-output-empty/);
  assert.doesNotMatch(html, /data-testid="worked-media-strip"|思考中查看了/);

  const lbHtml = renderLightboxHtml({
    copiedKey: '',
    lightbox: {
      items: [
        { src: 'https://example.com/a.png', alt: 'a.png', path: 'docs/a.png', meta: '100 B' },
        { src: 'https://example.com/b.png', alt: 'b.png', path: 'docs/b.png' },
      ],
      index: 0,
    },
  }, t);
  assert.match(lbHtml, /data-testid="image-lightbox"/);
  assert.match(lbHtml, /1 \/ 2/);
  assert.match(lbHtml, /data-testid="lightbox-prev-btn"/);
  assert.match(lbHtml, /data-testid="lightbox-next-btn"/);
});

test('DSH UI surfaces: engine-neutral composers/config/rules, browser stream & automatic screenshots, and 814b070 effort/ranking deltas', async () => {
  const { buildDetailStreamItems, renderDetailDock, renderDetailFooter } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { renderSessionTree } = await import('../sidecars/agy-hub/dist/web/views/run-tree.js');
  const { renderStatusStrip } = await import('../sidecars/agy-hub/dist/web/views/status-strip.js');
  const { renderRolesPane, areRulesEqual } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { renderConfigPane } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { compareModelSlugs, visibleModelCount } = await import('../sidecars/agy-hub/dist/web/api.js');
  const { REFRESH_SVG } = await import('../sidecars/agy-hub/dist/web/icons.js');
  const { getEffortChoices } = await import('../sidecars/agy-hub/dist/web/model-efforts.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('zh');
  const run = {
    run_id: 'dsh-ui-1',
    timestamp: '2026-12-04T09:10:00Z',
    status: 'running',
    duration_ms: 0,
    session_id: 'sid-dsh-ui',
    mode: 'dsh',
    gateway_id: 'gw-ds',
    model: 'deepseek-chat',
    sandbox: 'workspace-write',
    title: 'DSH approvals & subagents',
    prompt_preview: 'Browse example.com',
    error: '',
  };
  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Browse example.com' },
    { seq: 2, kind: 'command_output', phase_id: 'p1', tool: 'mcp__chrome__navigate_page', command: 'Browse https://example.com', exit_code: 0, duration_ms: 210 },
    { seq: 3, kind: 'command_output', phase_id: 'p1', tool: 'mcp__chrome__take_screenshot', command: 'Screenshot', images: [{ path: 'media/shot.png', mime_type: 'image/png' }], exit_code: 0, duration_ms: 95 },
    { seq: 4, kind: 'command_output', phase_id: 'p1', tool: 'pwsh', agent_id: 'agent-child-1', parent_agent_id: 'agent-root', agent_title: 'Inspect child worker logs', command: 'echo ok', exit_code: 0, duration_ms: 35 },
  ];
  const pendingApprovals = [{
    id: 'apr-1',
    run_id: 'dsh-ui-1',
    session_id: 'sid-dsh-ui',
    tool_name: 'pwsh',
    reason: 'Run outside sandbox',
    command: 'curl https://example.com',
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  }];

  const baseState = {
    lang: 'zh',
    activeTab: 'live',
    selectedRunId: 'dsh-ui-1',
    conversationId: 'conv-1',
    conversations: {},
    workspaceUris: ['d:\\Code\\Plugin\\agy-hub'],
    scopeFilter: 'all',
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    collapsedConvGroups: new Set(),
    collapsedProjectGroups: new Set(),
    gateways: [{ id: 'gw-ds', name: 'DeepSeek', protocol: 'openai-completions', base_url: 'https://api.deepseek.com/v1', auth_type: 'secret', secret_ref: 'gw:gw-ds', default_model: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-v4.1-flash'], extra_headers: {}, preferred_backend: 'dsh', enabled: true, has_secret: true, secret_masked: 'sk-***', deepseek_official: true }],
    defaultGatewayId: 'gw-ds',
    enginesOverview: {
      gateways: [],
      engine_models: [],
      running_counts: { total: 1, by_engine: { codex: 0, dsh: 1 }, by_gateway: {}, by_model: {} },
      host_codex_login_available: false,
      auto_update_engines: true,
      engine_enabled: { codex: true, dsh: true },
      dsh_image_models: { 'gw-ds': ['deepseek-v4.1-flash'] },
    },
    doctor: { ok: true, defaults: { backend: 'dsh', gateway_id: 'gw-ds', model: 'deepseek-v4.1-flash', reasoning_effort: 'high', sandbox: 'workspace-write', timeout_seconds: 600, engine_enabled: { codex: true, dsh: true }, dsh_session_mode: 'standard', dsh_approval_policy: 'ask' } },
    sessions: [{ session_key: 'session:dsh:sid-dsh-ui', latest_run_id: 'dsh-ui-1', runs: [run], status: 'running' }],
    detailCache: new Map([['dsh-ui-1', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    pendingApprovals,
    approvalsDecidingIds: new Set(),
    followupDraft: '',
    followupModel: '',
    followupEffort: '',
    followupSandbox: '',
    followupQueue: [],
    followupImages: [{ id: 'att-1', path: 'media/in.png', name: 'in.png', mime: 'image/png', bytes: 100, previewUrl: 'data:image/png;base64,AA==' }],
    followupBrowser: true,
    followupApprovalPolicy: 'ask',
    directComposerOpen: false,
    directPrompt: '',
    directCd: 'd:\\Code\\Plugin\\agy-hub',
    directBackend: 'dsh',
    directGatewayId: 'gw-ds',
    directModel: 'deepseek-chat',
    directEffort: 'high',
    directSandbox: 'workspace-write',
    directImages: [{ id: 'att-d1', path: 'media/d.png', name: 'd.png', mime: 'image/png', bytes: 80, previewUrl: 'data:image/png;base64,AA==' }],
    directBrowser: true,
    directApprovalPolicy: 'ask',
    quickMenu: 'direct-effort',
    toolSurfaceOpen: true,
    toolSurfaceLoading: false,
    toolSurfaceItems: [
      { tool: 'read_image', category: 'filesystem', status: 'unsupported_model', reason: 'Model does not accept images' },
      { tool: 'mcp__chrome__navigate_page', category: 'browser', status: 'disabled_by_mode', reason: 'Enable browser toggle' },
    ],
    responsibilities: { schema_version: 1, preset: 'flagship', auto_substitute: true, usage_priority: 'matrix', fallback_owner: 'antigravity', rules: [{ id: 'agy', name: 'Main', enabled: true, priority: 100, match_description: 'UI', path_globs: [], owner: 'antigravity', backend: 'auto', gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: '', strict_guard: false, notes: '' }, { id: 'dsh-1', name: 'DSH', enabled: true, priority: 50, match_description: 'Browser', path_globs: [], owner: 'subagent', backend: 'dsh', gateway_id: 'gw-ds', model: 'deepseek-v4.1-flash', sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false, notes: '', browser: true, approval_policy: 'ask' }], updated_at: '' },
    respBuiltinPresets: {},
    respDraftRulesByKey: {},
    respDraftPriorityByKey: {},
    respViewingKey: 'preset:flagship',
    respEditingRule: { id: 'dsh-1', name: 'DSH', enabled: true, priority: 50, match_description: 'Browser', path_globs: [], owner: 'subagent', backend: 'dsh', gateway_id: 'gw-ds', model: 'deepseek-v4.1-flash', sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false, notes: '', browser: true, approval_policy: 'ask' },
  };

  const streamHtml = buildDetailStreamItems(baseState, t).items.map((i) => i.html).join('\n');
  assert.match(streamHtml, /data-testid="approval-card-apr-1"/);
  assert.match(streamHtml, /data-testid="approval-allow-apr-1"/);
  assert.match(streamHtml, /data-testid="approval-reject-apr-1"/);
  assert.doesNotMatch(streamHtml, /data-testid="tool-timeline"/);
  assert.doesNotMatch(streamHtml, /data-testid="subagent-tree"/);
  assert.match(streamHtml, /data-testid="tool-group"/);
  assert.doesNotMatch(streamHtml, /data-testid="browser-card"/);
  assert.match(streamHtml, /example\.com/);
  assert.match(streamHtml, /data-testid="tool-image-strip"/);
  assert.match(streamHtml, /data-img-cleaned-label="图片已清理"/);
  assert.doesNotMatch(streamHtml, /data-testid="subagent-card"/);

  const dockHtml = renderDetailDock(baseState, t);
  assert.match(dockHtml, /class="work-tool-group subagent-group is-turn-level"[^>]*data-testid="subagent-card"/);
  assert.match(dockHtml, /Inspect child worker logs/);
  assert.match(dockHtml, /data-agent-id="agent-child-1"/);

  const completedRun = { ...run, status: 'completed' };
  const twoShotEvents = [
    ...events.slice(0, 3),
    { seq: 35, kind: 'command_output', phase_id: 'p1', tool: 'mcp__chrome__evaluate_script', command: 'Inspect canvas', images: [{ path: 'media/shot-2.png', mime_type: 'image/png' }], exit_code: 0, duration_ms: 85 },
  ];
  const twoShotHtml = buildDetailStreamItems({
    ...baseState,
    sessions: [{ ...baseState.sessions[0], status: 'completed', runs: [completedRun] }],
    detailCache: new Map([['dsh-ui-1', { run: completedRun, events: twoShotEvents, workedBlocks: computeWorkedBlocks(twoShotEvents) }]]),
  }, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(twoShotHtml, /data-testid="browser-card"/);
  const toolFolds = [...twoShotHtml.matchAll(/<details class="work-cmd\b[^"]*"([^>]*)>([\s\S]*?)<\/details>/g)];
  for (const [seq, path] of [[3, 'media/shot.png'], [35, 'media/shot-2.png']]) {
    const fold = toolFolds.find(([, attrs]) => attrs.includes(`data-item-key="${seq}"`));
    assert.ok(fold);
    assert.doesNotMatch(fold[1], /\sopen\b/, 'the screenshot tool starts collapsed');
    const body = fold[2].split('</summary>')[1];
    assert.match(body, /<div class="tool-image-strip"[^>]*data-testid="tool-image-strip">/);
    assert.ok(body.includes(`data-local-img-src="${path}"`));
  }

  // Browser command with no screenshots renders purely as native work-cmd without heavy card box
  const noShotEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Check snapshot' },
    { seq: 2, kind: 'command_output', phase_id: 'p1', tool: 'mcp__chrome__navigate_page', command: 'Browse https://example.com/health', exit_code: 0, duration_ms: 120 },
  ];
  const noShotHtml = buildDetailStreamItems({
    ...baseState,
    detailCache: new Map([['dsh-ui-1', { run, events: noShotEvents, workedBlocks: computeWorkedBlocks(noShotEvents) }]]),
  }, t).items.map((i) => i.html).join('\n');
  assert.match(noShotHtml, /data-testid="merged-command"/);
  assert.match(noShotHtml, /class="tool-cat-ico is-browser"/);
  assert.doesNotMatch(noShotHtml, /data-testid="browser-card"/);
  assert.doesNotMatch(noShotHtml, /browser-card-viewport/);

  // Live Built-in Browser Anchors cleanly inside detail stream: right below turn prompt and above worked blocks
  const liveAgentState = {
    ...baseState,
    browserSessions: {
      'bs-1': {
        session_id: 'bs-1',
        run_id: 'dsh-ui-1',
        target_id: 'tgt-1',
        url: 'https://example.com/login',
        title: 'Example Login',
        mode: 'agent',
        loading: true,
        cursor: { x: 640, y: 400, action: 'thinking', label: '', thinking: true, ts: '2026-12-04T10:00:00Z' },
        latest_frame: { data_base64: 'AAAA', mime: 'image/jpeg', width: 1280, height: 800, ts: '2026-12-04T10:00:00Z' },
        updated_at: '2026-12-04T10:00:00Z',
      },
    },
  };
  const liveItems = buildDetailStreamItems(liveAgentState, t).items;
  const promptIdx = liveItems.findIndex((i) => i.html.includes('data-testid="stream-prompt"'));
  const anchorIdx = liveItems.findIndex((i) => i.html.includes('data-testid="stream-browser-anchor"'));
  const workedIdx = liveItems.findIndex((i) => i.html.includes('data-testid="worked-block"'));
  assert.ok(promptIdx >= 0 && anchorIdx === promptIdx + 1 && workedIdx > anchorIdx, 'browser anchor must sit directly below prompt and above worked blocks');
  const liveStreamHtml = liveItems.map((i) => i.html).join('\n');
  assert.equal((liveStreamHtml.match(/data-testid="stream-browser-anchor"/g) || []).length, 1);
  assert.equal((liveStreamHtml.match(/data-testid="browser-card"/g) || []).length, 1);
  assert.doesNotMatch(liveItems[workedIdx].html, /data-testid="browser-card"/);

  const liveAgentHtml = liveItems[anchorIdx].html;
  assert.match(liveAgentHtml, /class="stream-browser-anchor is-sticky" data-testid="stream-browser-anchor"/);
  assert.match(liveAgentHtml, /class="browser-card is-live" data-testid="browser-card"/);
  assert.match(liveAgentHtml, /class="browser-live-surface" data-browser-canvas="bs-1"/);
  assert.match(liveAgentHtml, /class="browser-live-frame" src="data:image\/jpeg;base64,AAAA" data-frame-ts="2026-12-04T10:00:00Z"/);
  assert.match(liveAgentHtml, /class="mini-copy-btn browser-url-copy" data-copy-text="https:\/\/example\.com\/login"/);
  assert.match(liveAgentHtml, /<span class="browser-acts-sep" aria-hidden="true"><\/span><button type="button" class="browser-mode-btn"/);
  assert.doesNotMatch(liveAgentHtml, /open-browser-lightbox|browser-vp-pager/);
  assert.match(liveAgentHtml, /data-testid="browser-stop-btn"/);
  assert.match(liveAgentHtml, /data-testid="browser-live-cursor"/);
  assert.match(liveAgentHtml, /思考中…/);

  // Collapsed running anchor retains compact sticky chrome without viewport body
  const collapsedItems = buildDetailStreamItems({
    ...liveAgentState,
    browserCardCollapsed: new Set(['bc:dsh-ui-1:bs-1']),
  }, t).items;
  const collapsedAnchorHtml = collapsedItems.find((i) => i.html.includes('data-testid="stream-browser-anchor"'))?.html || '';
  assert.match(collapsedAnchorHtml, /class="stream-browser-anchor is-sticky is-collapsed"/);
  assert.doesNotMatch(collapsedAnchorHtml, /browser-card-viewport/);

  // Completed turn drops sticky behavior and returns to normal stream flow
  const completedBrowserItems = buildDetailStreamItems({
    ...liveAgentState,
    sessions: [{ ...baseState.sessions[0], status: 'completed', runs: [completedRun] }],
    detailCache: new Map([['dsh-ui-1', { run: completedRun, events, workedBlocks: computeWorkedBlocks(events) }]]),
  }, t).items;
  const completedAnchorHtml = completedBrowserItems.find((i) => i.html.includes('data-testid="stream-browser-anchor"'))?.html || '';
  assert.match(completedAnchorHtml, /class="stream-browser-anchor" data-testid="stream-browser-anchor"/);
  assert.doesNotMatch(completedAnchorHtml, /is-sticky/);

  // Multi-turn session with two browser sessions keeps only 1 live browser anchor in the active turn
  const turn2Run = { ...run, run_id: 'dsh-ui-2', title: 'Turn 2', prompt_preview: 'Next click' };
  const turn2Events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Next click' },
    { seq: 2, kind: 'command_output', phase_id: 'p1', tool: 'mcp__chrome__click', browser_session_id: 'bs-2', command: 'Click #go', exit_code: null, duration_ms: 0 },
  ];
  const multiTurnHtml = buildDetailStreamItems({
    ...liveAgentState,
    sessions: [{
      session_key: 'session:dsh:sid-dsh-ui',
      latest_run_id: 'dsh-ui-2',
      runs: [completedRun, turn2Run],
      status: 'running',
    }],
    detailCache: new Map([
      ['dsh-ui-1', { run: completedRun, events, workedBlocks: computeWorkedBlocks(events) }],
      ['dsh-ui-2', { run: turn2Run, events: turn2Events, workedBlocks: computeWorkedBlocks(turn2Events) }],
    ]),
    browserSessions: {
      ...liveAgentState.browserSessions,
      'bs-2': {
        ...liveAgentState.browserSessions['bs-1'],
        session_id: 'bs-2',
        run_id: 'dsh-ui-2',
        url: 'https://example.com/step2',
      },
    },
  }, t).items.map((i) => i.html).join('\n');
  assert.equal((multiTurnHtml.match(/data-testid="browser-card"/g) || []).length, 1);
  assert.match(multiTurnHtml, /data-browser-card-key="bc:dsh-ui-2:bs-2"/);

  const getAnchorHtml = (st) => buildDetailStreamItems(st, t).items.find((i) => i.html.includes('data-testid="stream-browser-anchor"'))?.html || '';

  // Cursor action variants: click with ripple + localized pill, pure move arrow without empty pill, and type pill
  const clickCursorHtml = getAnchorHtml({
    ...liveAgentState,
    browserSessions: {
      'bs-1': {
        ...liveAgentState.browserSessions['bs-1'],
        cursor: { x: 160, y: 120, action: 'click', label: 'Click Me', thinking: false, ts: '2026-12-04T10:00:01Z' },
      },
    },
  });
  assert.match(clickCursorHtml, /class="browser-live-cursor is-clicking"/);
  assert.match(clickCursorHtml, /class="browser-cursor-ripple"/);
  assert.match(clickCursorHtml, />点击 Click Me</);

  const moveCursorHtml = getAnchorHtml({
    ...liveAgentState,
    browserSessions: {
      'bs-1': {
        ...liveAgentState.browserSessions['bs-1'],
        cursor: { x: 240, y: 200, action: 'move', label: '', thinking: false, ts: '2026-12-04T10:00:02Z' },
      },
    },
  });
  assert.match(moveCursorHtml, /data-testid="browser-live-cursor"/);
  assert.doesNotMatch(moveCursorHtml, /browser-cursor-pill/);

  const typeCursorHtml = getAnchorHtml({
    ...liveAgentState,
    browserSessions: {
      'bs-1': {
        ...liveAgentState.browserSessions['bs-1'],
        cursor: { x: 300, y: 260, action: 'type', label: '搜索框', thinking: false, ts: '2026-12-04T10:00:03Z' },
      },
    },
  });
  assert.match(typeCursorHtml, />输入 搜索框</);

  for (const [url, lang, waitingPage] of [['about:blank', 'en', 'Waiting for page…'], ['', 'zh', '等待打开页面…']]) {
    const translate = createTranslator(lang);
    const waitingHtml = buildDetailStreamItems({
      ...liveAgentState,
      lang,
      browserSessions: { 'bs-1': { ...liveAgentState.browserSessions['bs-1'], url } },
    }, translate).items.find((i) => i.html.includes('data-testid="stream-browser-anchor"'))?.html || '';
    assert.match(waitingHtml, /class="browser-url-main is-waiting"/);
    assert.ok(waitingHtml.includes(`<span class="mono ellipsis">${waitingPage}</span>`));
    assert.match(waitingHtml, /class="browser-live-stage is-waiting"[^>]*data-browser-canvas="bs-1"/);
    assert.ok(waitingHtml.includes(`<div class="browser-vp-skel"><span class="browser-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span>${translate('browserLiveWaiting')}</span></div>`));
    assert.doesNotMatch(waitingHtml, /browser-url-copy|browser-live-frame|data:image\/jpeg|aspect-ratio:/);
  }

  const takeoverHtml = getAnchorHtml({
    ...liveAgentState,
    browserSessions: {
      'bs-1': { ...liveAgentState.browserSessions['bs-1'], mode: 'human_takeover', url: 'about:blank' },
    },
  });
  assert.match(takeoverHtml, /data-testid="browser-takeover-banner"/);
  assert.match(takeoverHtml, /data-testid="browser-toolbar"/);
  assert.match(takeoverHtml, /class="browser-mode-btn is-active"[^>]*aria-pressed="true"/);
  assert.match(takeoverHtml, /class="browser-live-frame" src="data:image\/jpeg;base64,AAAA"/);
  assert.equal(takeoverHtml.match(/data-nav-action="reload"[^>]*>([\s\S]*?)<\/button>/)?.[1], REFRESH_SVG);
  assert.match(takeoverHtml, /data-testid="browser-resume-btn"/);

  const handoffHtml = getAnchorHtml({
    ...liveAgentState,
    browserSessions: {
      'bs-1': { ...liveAgentState.browserSessions['bs-1'], mode: 'paused_handoff', handoff_reason: 'Please complete 2FA sign-in' },
    },
  });
  assert.match(handoffHtml, /<span class="browser-status-await"><span class="await-dot" aria-hidden="true"><\/span><span class="shimmer-text">等待验证<\/span><\/span>/);
  assert.match(handoffHtml, /data-testid="browser-handoff-banner"/);
  assert.match(handoffHtml, /Please complete 2FA sign-in/);
  assert.match(handoffHtml, /data-testid="browser-resume-btn"/);

  const browserApprovalStreamHtml = buildDetailStreamItems({
    ...liveAgentState,
    pendingApprovals: [
      {
        id: 'apr-b1',
        run_id: 'dsh-ui-1',
        session_id: 'bs-1',
        tool_name: 'browser_navigation',
        reason_code: 'file',
        command: 'file:///D:/a.html',
        created_at: '2026-12-05T12:00:00Z',
        expires_at: '2026-12-05T12:05:00Z',
      },
      {
        id: 'apr-cmd-1',
        run_id: 'dsh-ui-1',
        session_id: 's1',
        tool_name: 'pwsh',
        reason: 'Run outside sandbox',
        command: 'whoami',
        created_at: '2026-12-05T12:00:00Z',
        expires_at: '2026-12-05T12:05:00Z',
      },
    ],
  }, t).items.map((i) => i.html).join('\n');
  assert.match(browserApprovalStreamHtml, /data-testid="browser-approval-strip-apr-b1"/);
  assert.match(browserApprovalStreamHtml, /请求访问本地文件/);
  assert.match(browserApprovalStreamHtml, /data-approval-since=/);
  assert.match(browserApprovalStreamHtml, /已等待/);
  assert.doesNotMatch(browserApprovalStreamHtml, /approval-ttl-bar|剩余/);
  assert.match(browserApprovalStreamHtml, /browser-status-await/);
  assert.match(browserApprovalStreamHtml, /browser-await-veil/);
  assert.match(browserApprovalStreamHtml, /data-testid="approval-allow-apr-b1"/);
  assert.doesNotMatch(browserApprovalStreamHtml, /data-testid="approval-card-apr-b1"/);
  assert.match(browserApprovalStreamHtml, /data-testid="approval-card-apr-cmd-1"/);

  // Two separate worked blocks containing browser calls keep 1 single sticky anchor above blocks and 0 inside worked blocks
  const splitBrowserEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Check two steps' },
    { seq: 2, kind: 'command_output', phase_id: 'p1', tool: 'mcp__chrome__navigate_page', browser_session_id: 'bs-1', command: 'Browse https://example.com/step1', exit_code: 0, duration_ms: 120 },
    { seq: 3, kind: 'message', phase_id: '', text: 'middle reply between worked blocks' },
    { seq: 4, kind: 'command_output', phase_id: 'p2', tool: 'mcp__chrome__click', browser_session_id: 'bs-1', command: 'Browser · click #next', exit_code: null, duration_ms: 0 },
  ];
  const splitState = {
    ...liveAgentState,
    openKeys: new Set(['wb:dsh-ui-1:2', 'wb:dsh-ui-1:4']),
    detailCache: new Map([['dsh-ui-1', { run: { ...run, status: 'running' }, events: splitBrowserEvents, workedBlocks: computeWorkedBlocks(splitBrowserEvents) }]]),
  };
  const splitItems = buildDetailStreamItems(splitState, t).items;
  const splitBrowserHtml = splitItems.map((i) => i.html).join('\n');
  assert.equal((splitBrowserHtml.match(/data-testid="browser-card"/g) || []).length, 1);
  assert.ok(splitItems.findIndex((i) => i.html.includes('data-testid="stream-browser-anchor"')) < splitItems.findIndex((i) => i.html.includes('data-testid="worked-block"')));
  for (const it of splitItems) {
    if (it.html.includes('data-testid="worked-block"')) {
      assert.doesNotMatch(it.html, /data-testid="browser-card"/);
    }
  }

  const treeHtml = renderSessionTree(baseState, t);
  assert.match(treeHtml, /data-testid="session-approval-badge"/);
  const stripHtml = renderStatusStrip(baseState, t);
  assert.match(stripHtml, /待审批/);

  const followupFooterHtml = renderDetailFooter(baseState, t);
  assert.match(followupFooterHtml, /data-testid="followup-attachments"/);
  assert.match(followupFooterHtml, /data-testid="followup-attach-image-btn"[^>]*>[\s\S]*M8 3v10/);
  assert.match(followupFooterHtml, /class="composer-att-del"/);
  assert.match(followupFooterHtml, /data-testid="followup-vision-hint"/);
  assert.doesNotMatch(followupFooterHtml, /data-testid="followup-browser-toggle"/);
  assert.doesNotMatch(followupFooterHtml, /data-testid="followup-approval-toggle"/);

  const directFooterHtml = renderDetailFooter({ ...baseState, directComposerOpen: true }, t);
  assert.match(directFooterHtml, /data-testid="direct-attachments"/);
  assert.match(directFooterHtml, /data-testid="direct-attach-image-btn"[^>]*>[\s\S]*M8 3v10/);
  assert.match(directFooterHtml, /data-testid="direct-vision-hint"/);
  assert.doesNotMatch(directFooterHtml, /data-testid="direct-browser-toggle"/);
  assert.doesNotMatch(directFooterHtml, /data-testid="direct-approval-toggle"/);
  assert.match(directFooterHtml, /data-direct-effort="max"/);

  const configHtml = renderConfigPane(baseState, t);
  assert.doesNotMatch(configHtml, /data-testid="cfg-approval-never"/);
  assert.doesNotMatch(configHtml, /data-testid="cfg-approval-ask"/);
  assert.doesNotMatch(configHtml, /data-testid="cfg-browser-path-input"/);
  assert.doesNotMatch(configHtml, /data-testid="apply-browser-path-btn"/);

  const rolesHtml = renderRolesPane(baseState, t);
  assert.doesNotMatch(rolesHtml, /data-testid="resp-rule-browser"/);
  assert.doesNotMatch(rolesHtml, /data-testid="resp-rule-approval"/);
  assert.doesNotMatch(rolesHtml, /data-testid="tool-surface-panel"/);

  // 814b070 deltas: DSH model full effort list (including xhigh/max) & curated stats model ranking
  assert.deepEqual(getEffortChoices('dsh', 'minimax-m4', baseState), ['low', 'medium', 'high', 'xhigh', 'max']);
  const sorted = ['gpt-4o', 'kimi-k3.1-pro', 'deepseek-v4.1-flash', 'minimax-m4'].sort(compareModelSlugs);
  assert.equal(sorted[0], 'deepseek-v4.1-flash');
  assert.equal(visibleModelCount(['kimi-k3.1-pro', 'minimax-m4', 'gpt-4o'], 5), 3);
});

test('image HTML/attribute escaping prevents XSS and followup queue strips base64 and batches >8 images safely', async () => {
  const { renderMarkdownHtml } = await import('../sidecars/agy-hub/dist/web/markdown.js');
  const { buildDetailStreamItems, renderDetailFooter, renderLightboxHtml } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { serializeFollowupQueueStorage, selectFollowupQueueBatch } = await import('../sidecars/agy-hub/dist/web/api.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('en');
  const xssAlt = '" onerror="alert(1)"><script>alert(1)</script>';
  const xssSrc = 'artifacts/a" onclick="alert(2).png';
  const mdHtml = renderMarkdownHtml(`![${xssAlt}](<${xssSrc}>) ![remote](https://example.com/q.png?a=1&b=2#x"onmouseover="alert(3))`);
  assert.doesNotMatch(mdHtml, /<script/i);
  assert.doesNotMatch(mdHtml, /<[^>]*["']\s*on(?:error|load|click|mouseover)\s*=/i);

  const run = {
    run_id: 'xss-run', timestamp: '2026-12-04T09:20:00Z', status: 'completed', duration_ms: 100,
    session_id: 'sid-xss', mode: 'dsh', model: 'deepseek-v4.1-flash', title: 'XSS', prompt_preview: 'hi', error: '',
  };
  const maliciousAtt = {
    id: 'a" onclick="bad()',
    path: 'media/a" onerror="bad().png',
    name: 'bad"><img src=x onerror=alert(9)>.png',
    mime: 'image/png',
    bytes: 50,
    previewUrl: 'data:image/png;base64,AA==" onerror="alert(8)',
  };
  const footerHtml = renderDetailFooter({
    lang: 'en', selectedRunId: 'xss-run', gateways: [], followupDraft: '', followupModel: '', followupEffort: '', followupSandbox: '', followupQueue: [],
    followupImages: [maliciousAtt], followupBrowser: false, followupApprovalPolicy: 'never',
    sessions: [{ session_key: 'session:dsh:sid-xss', latest_run_id: 'xss-run', runs: [run] }],
    detailCache: new Map([['xss-run', { run, events: [], workedBlocks: [] }]]),
  }, t);
  assert.doesNotMatch(footerHtml, /<img\s+src=x/i);
  assert.doesNotMatch(footerHtml, /<[^>]*["']\s*on(?:error|load|click|mouseover)\s*=/i);

  const lbHtml = renderLightboxHtml({
    copiedKey: '',
    lightbox: {
      items: [{ src: maliciousAtt.previewUrl, alt: xssAlt, path: maliciousAtt.path, meta: '"><svg onload=alert(1)>' }],
      index: 0,
    },
  }, t);
  assert.doesNotMatch(lbHtml, /<script/i);
  assert.doesNotMatch(lbHtml, /<svg onload=/i);
  assert.doesNotMatch(lbHtml, /<[^>]*["']\s*on(?:error|load|click|mouseover)\s*=/i);

  const streamHtml = buildDetailStreamItems({
    lang: 'en', selectedRunId: 'xss-run', gateways: [], expandedPrompts: new Set(), openKeys: new Set(), closedKeys: new Set(),
    sessions: [{ session_key: 'session:dsh:sid-xss', latest_run_id: 'xss-run', runs: [run] }],
    detailCache: new Map([['xss-run', { run, events: [{ seq: 1, kind: 'prompt', phase_id: '', text: 'hi', images: [{ path: maliciousAtt.path, name: maliciousAtt.name }] }], workedBlocks: [] }]]),
  }, t).items.map(i => i.html).join('\n');
  assert.doesNotMatch(streamHtml, /<img\s+src=x/i);
  assert.doesNotMatch(streamHtml, /<[^>]*["']\s*on(?:error|load|click|mouseover)\s*=/i);

  const bigQueue = [
    {
      sessionKey: 's1', runId: 'r1', note: 'first', model: '', effort: '', queuedAt: '2026-12-04T09:00:00Z',
      browser: true, approval_policy: 'ask',
      images: Array.from({ length: 5 }, (_, i) => ({ id: `i${i}`, path: `p/${i}.png`, name: `${i}.png`, mime: 'image/png', bytes: 10, previewUrl: 'data:image/png;base64,' + 'A'.repeat(2048) })),
    },
    {
      sessionKey: 's1', runId: 'r1', note: 'second', model: '', effort: '', queuedAt: '2026-12-04T09:00:05Z',
      browser: false, approval_policy: 'never',
      images: Array.from({ length: 5 }, (_, i) => ({ id: `j${i}`, path: `p/${i + 5}.png`, name: `${i + 5}.png`, mime: 'image/png', bytes: 10, previewUrl: 'data:image/png;base64,' + 'B'.repeat(2048) })),
    },
  ];
  const serialized = serializeFollowupQueueStorage(bigQueue);
  assert.equal(serialized.includes('A'.repeat(100)), false);
  const batch = selectFollowupQueueBatch(bigQueue, 8);
  assert.equal(batch.batch.length, 1);
  assert.equal(batch.mergedImagePaths.length, 5);
  assert.equal(batch.browser, true);
  assert.equal(batch.approvalPolicy, 'ask');
});

test('hydrateLocalImages maps HTTP 404 not_found responses to cleaned state instead of broken error', async (t) => {
  const { hydrateLocalImages, getCachedLocalImage } = await import('../sidecars/agy-hub/dist/web/media.js');
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  t.after(() => {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
  });

  const targetClasses = new Set(['media-thumb', 'is-local']);
  const attrs = new Map([
    ['data-run-id', 'run-404'],
    ['data-local-img-src', 'temp/expired.png'],
    ['data-img-alt', 'expired.png'],
    ['data-img-variant', 'thumb'],
    ['data-img-group', 'worked:run-404:1'],
    ['data-img-cleaned-label', '临时截图已清理'],
    ['data-img-err-label', '图片不可用'],
  ]);
  const el = {
    innerHTML: '',
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => { attrs.set(k, String(v)); },
    closest: () => null,
    classList: {
      add: (...cls) => cls.forEach((c) => targetClasses.add(c)),
      remove: (...cls) => cls.forEach((c) => targetClasses.delete(c)),
      has: (c) => targetClasses.has(c),
    },
  };
  const root = { querySelectorAll: () => [el] };
  globalThis.document = {};
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'not_found', message: 'Image file not found.' }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  });

  hydrateLocalImages(root, '图片不可用', '临时截图已清理');
  for (let i = 0; i < 20 && el.getAttribute('data-img-state') === 'loading'; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(el.getAttribute('data-img-state'), 'cleaned');
  assert.equal(targetClasses.has('is-cleaned'), true);
  assert.equal(targetClasses.has('is-local'), false);
  assert.match(el.innerHTML, /media-img-cleaned/);
  assert.match(el.innerHTML, /临时截图已清理/);
  assert.equal(getCachedLocalImage('run-404', 'temp/expired.png')?.status, 'cleaned');
});

test('completed browser runs keep command errors and screenshots in tool folds across reasoning steps', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const { computeWorkedBlocks } = await import('../dist/core/history.js');
  const t = createTranslator('zh');
  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Browse local page' },
    { seq: 2, kind: 'command', phase_id: 'p1', tool: 'mcp__chrome__new_page', command: 'Browse http://127.0.0.1:54959/' },
    {
      seq: 3,
      kind: 'command_output',
      phase_id: 'p1',
      tool: 'mcp__chrome__new_page',
      command: 'Browse http://127.0.0.1:54959/',
      exit_code: 0,
      duration_ms: 120,
      text: '1: http://127.0.0.1:54959/ [selected]',
    },
    { seq: 4, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'All' },
    { seq: 5, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'All 5 steps succeeded.' },
    { seq: 6, kind: 'step', phase_id: 'p1', title: 'Drafting response', raw_type: 'item.updated', text: 'Working...' },
    { seq: 7, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'thinking', text: 'All 5 steps succeeded.' },
    { seq: 8, kind: 'command', phase_id: 'p1', tool: 'mcp__chrome__evaluate_script', command: 'Browser · evaluate script' },
    {
      seq: 9,
      kind: 'command_output',
      phase_id: 'p1',
      tool: 'mcp__chrome__evaluate_script',
      command: 'Browser · evaluate script',
      exit_code: 1,
      duration_ms: 15,
      text: 'MCP tool call requires approval, but approval policy is never',
    },
    { seq: 10, kind: 'command', phase_id: 'p1', tool: 'mcp__chrome__take_screenshot', command: 'Screenshot' },
    {
      seq: 11,
      kind: 'command_output',
      phase_id: 'p1',
      tool: 'mcp__chrome__take_screenshot',
      command: 'Screenshot',
      exit_code: 0,
      duration_ms: 210,
      images: [{ path: 'shots/page.png', name: 'page.png', mime: 'image/png' }],
    },
  ];
  const run = {
    run_id: 'ui-browser-fix',
    timestamp: '2026-12-05T02:50:00Z',
    status: 'completed',
    duration_ms: 500,
    session_id: 'sid-b1',
    mode: 'dsh',
    model: 'deepseek-v4.1-flash',
    title: 'Browser fix',
    prompt_preview: 'Browse local page',
    error: '',
  };
  const state = {
    lang: 'zh',
    selectedRunId: 'ui-browser-fix',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(['wb:ui-browser-fix:2']),
    closedKeys: new Set(),
    sessions: [{ session_key: 'session:dsh:sid-b1', latest_run_id: 'ui-browser-fix', runs: [run] }],
    detailCache: new Map([['ui-browser-fix', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
  };
  const html = buildDetailStreamItems(state, t).items.map((item) => item.html).join('\n');
  assert.match(html, /class="work-cmd is-compact is-failed"[^>]*data-item-key="8"[^>]*>[\s\S]*<pre class="cmd-output">MCP tool call requires approval, but approval policy is never<\/pre>/);
  assert.doesNotMatch(html, /data-testid="browser-card"/);
  assert.match(html, /data-testid="tool-image-strip"[^>]*>[\s\S]*?data-local-img-src="shots\/page.png"/);
  assert.doesNotMatch(html, /browser-card-dots|browser-card-drawer|browser-step-error|browser-card-counter/);
  assert.doesNotMatch(html, /<span class="mono ellipsis">浏览器<\/span>/);
  const reasonCount = (html.match(/data-testid="reasoning-block"/g) || []).length;
  assert.equal(reasonCount, 1);

  assert.doesNotMatch(html, /data-testid="worked-media-strip"|思考中查看了/);
});

test('subagents and diff render in elevated Detail Dock above composer, default closed, outside stream', async () => {
  const { buildDetailStreamItems, renderDetailDock } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const { computeWorkedBlocks } = await import('../dist/core/history.js');
  const t = createTranslator('zh');

  const codexEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Spawn child' },
    { seq: 2, kind: 'command', phase_id: 'p1', tool: 'subagent', command: 'wait', agent_id: 'codex-subagent-item_2', parent_agent_id: 'root-1', agent_title: 'Subagent' },
    { seq: 3, kind: 'command_output', phase_id: 'p1', tool: 'subagent', command: 'wait', exit_code: 0, duration_ms: 900, agent_id: 'codex-subagent-item_2', parent_agent_id: 'root-1', agent_title: 'Subagent' },
    { seq: 4, kind: 'status', phase_id: 'p1', title: 'Subagent codex-subagent-item_2 ended', agent_id: 'codex-subagent-item_2', parent_agent_id: 'root-1' },
  ];
  const codexRun = { run_id: 'sub-codex', timestamp: '2026-12-05T02:50:00Z', status: 'running', duration_ms: 0, session_id: 'root-1', mode: 'codex', model: 'gpt-6.2-astra', title: 'Sub', prompt_preview: 'Spawn child', error: '' };
  const codexState = {
    lang: 'zh',
    selectedRunId: 'sub-codex',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    sessions: [{ session_key: 'session:codex:root-1', latest_run_id: 'sub-codex', runs: [codexRun] }],
    detailCache: new Map([['sub-codex', { run: codexRun, events: codexEvents, workedBlocks: computeWorkedBlocks(codexEvents) }]]),
  };
  const codexStreamHtml = buildDetailStreamItems(codexState, t).items.map((item) => item.html).join('\n');
  const codexDockHtml = renderDetailDock(codexState, t);
  assert.doesNotMatch(codexStreamHtml, /data-testid="worked-block"|data-testid="subagent-card"/);
  assert.match(codexDockHtml, /data-testid="detail-dock-card"/);
  assert.match(codexDockHtml, /class="work-tool-group subagent-group is-turn-level"[^>]*data-testid="subagent-card"/);
  assert.match(codexDockHtml, /subagent-status-done/);
  assert.doesNotMatch(codexDockHtml, /subagent-status-live/);
  assert.doesNotMatch(codexDockHtml, /等待子代理步骤/);
  assert.match(codexDockHtml, /子代理已完成/);

  const dshEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Spawn DSH child' },
    { seq: 2, kind: 'command', phase_id: 'p1', tool: 'subagent', command: 'subagent fixture-reader' },
    { seq: 3, kind: 'status', phase_id: 'p1', title: 'Subagent uuid-child-1 started', agent_id: 'uuid-child-1', parent_agent_id: 'root-dsh', agent_title: 'Read fixture' },
    { seq: 4, kind: 'command_output', phase_id: 'p1', tool: 'subagent', command: 'subagent fixture-reader', text: 'started subagent fixture-reader', exit_code: 0, duration_ms: 15, agent_id: 'uuid-child-1', parent_agent_id: 'root-dsh', agent_title: 'Read fixture' },
    { seq: 5, kind: 'command', phase_id: 'p1', tool: 'read', command: 'read fixture.txt', agent_id: 'uuid-child-1', agent_title: 'Read fixture' },
    { seq: 6, kind: 'command_output', phase_id: 'p1', tool: 'read', command: 'read fixture.txt', text: 'ALPHA-9173', exit_code: 0, duration_ms: 5, agent_id: 'uuid-child-1', agent_title: 'Read fixture' },
    { seq: 7, kind: 'status', phase_id: 'p1', title: 'Subagent uuid-child-1 ended', agent_id: 'uuid-child-1', parent_agent_id: 'root-dsh', agent_title: 'Read fixture' },
  ];
  const dshRun = { run_id: 'sub-dsh', timestamp: '2026-12-05T02:50:00Z', status: 'completed', duration_ms: 50, session_id: 'root-dsh', mode: 'dsh', model: 'deepseek-v4.1-flash', title: 'Sub DSH', prompt_preview: 'Spawn', error: '' };
  const dshState = {
    lang: 'zh',
    selectedRunId: 'sub-dsh',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    sessions: [{ session_key: 'session:dsh:root-dsh', latest_run_id: 'sub-dsh', runs: [dshRun] }],
    detailCache: new Map([['sub-dsh', { run: dshRun, events: dshEvents, workedBlocks: computeWorkedBlocks(dshEvents) }]]),
  };
  const dshStreamHtml = buildDetailStreamItems(dshState, t).items.map((item) => item.html).join('\n');
  const dshDockHtml = renderDetailDock(dshState, t);
  const cards = dshDockHtml.match(/data-testid="subagent-card"/g) || [];
  assert.equal(cards.length, 1);
  assert.doesNotMatch(dshStreamHtml, /data-testid="worked-block"|data-testid="subagent-card"/);
  assert.match(dshDockHtml, /class="work-tool-group subagent-group is-turn-level"[^>]*data-testid="subagent-card"/);
  assert.match(dshDockHtml, /read fixture\.txt/);
  assert.doesNotMatch(dshDockHtml, /等待子代理步骤/);

  // Multi-phase concurrent async subagents: stream stays pure parent only, while dock holds subagent-list strictly above diff (both default closed)
  const asyncEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Run parent and two async subagents' },
    { seq: 2, kind: 'command', phase_id: 'p1', tool: 'read', command: 'read a.ts' },
    { seq: 3, kind: 'command_output', phase_id: 'p1', tool: 'read', command: 'read a.ts', text: 'A', exit_code: 0, duration_ms: 1000 },
    { seq: 4, kind: 'command', phase_id: 'p1', tool: 'subagent', command: 'subagent worker-a' },
    { seq: 5, kind: 'status', phase_id: 'p1', title: 'Subagent agent-a started', agent_id: 'agent-a', parent_agent_id: 'root-async', agent_title: 'Worker A' },
    { seq: 6, kind: 'command_output', phase_id: 'p1', tool: 'subagent', command: 'subagent worker-a', text: 'started agent-a', exit_code: 0, duration_ms: 20, agent_id: 'agent-a', parent_agent_id: 'root-async', agent_title: 'Worker A' },
    { seq: 7, kind: 'command', phase_id: 'p1', tool: 'read', command: 'read child-a.ts', agent_id: 'agent-a', agent_title: 'Worker A' },
    { seq: 8, kind: 'command', phase_id: 'p1', tool: 'subagent', command: 'subagent worker-b' },
    { seq: 9, kind: 'status', phase_id: 'p1', title: 'Subagent agent-b started', agent_id: 'agent-b', parent_agent_id: 'root-async', agent_title: 'Worker B' },
    { seq: 10, kind: 'command_output', phase_id: 'p1', tool: 'subagent', command: 'subagent worker-b', text: 'started agent-b', exit_code: 0, duration_ms: 20, agent_id: 'agent-b', parent_agent_id: 'root-async', agent_title: 'Worker B' },
    { seq: 11, kind: 'command', phase_id: 'p1', tool: 'read', command: 'read b.ts' },
    { seq: 12, kind: 'command_output', phase_id: 'p1', tool: 'read', command: 'read b.ts', text: 'B', exit_code: 0, duration_ms: 1000 },
    { seq: 13, kind: 'message', phase_id: 'p1', text: 'Parent phase 1 finished; waiting on background workers.' },
    { seq: 14, kind: 'command_output', phase_id: 'p2', tool: 'read', command: 'read child-a.ts', text: 'done', exit_code: 0, duration_ms: 12000, agent_id: 'agent-a', agent_title: 'Worker A' },
    { seq: 15, kind: 'status', phase_id: 'p2', title: 'Subagent agent-a ended', agent_id: 'agent-a', parent_agent_id: 'root-async', agent_title: 'Worker A' },
    { seq: 16, kind: 'command', phase_id: 'p2', tool: 'grep', command: 'grep foo', agent_id: 'agent-b', agent_title: 'Worker B' },
  ];
  const asyncRun = { run_id: 'async-multi', timestamp: '2026-12-05T03:45:00Z', status: 'running', duration_ms: 0, session_id: 'root-async', mode: 'dsh', model: 'deepseek-v4.1-flash', title: 'Async', prompt_preview: 'Run', error: '', changed_files_count: 2, changed_files: ['M a.ts', 'M b.ts'] };
  const asyncState = {
    lang: 'zh',
    selectedRunId: 'async-multi',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    sessions: [{ session_key: 'session:dsh:root-async', latest_run_id: 'async-multi', runs: [asyncRun] }],
    detailCache: new Map([['async-multi', { run: asyncRun, events: asyncEvents, workedBlocks: computeWorkedBlocks(asyncEvents) }]]),
  };
  const asyncHtml = buildDetailStreamItems(asyncState, t).items.map((i) => i.html).join('\n');
  const asyncDockHtml = renderDetailDock(asyncState, t);

  // Stream contains pure parent worked-block (2s duration, 2 grouped reads) and ZERO subagent-list / turn-changes-card
  const wbMatches = asyncHtml.match(/data-testid="worked-block"/g) || [];
  assert.equal(wbMatches.length, 1, 'phase 2 pure-subagent events must not produce an empty worked-block');
  assert.match(asyncHtml, /<summary class="worked-summary">[\s\S]*思考与执行 · 2 秒（2 步）<\/span><\/summary>/);
  assert.match(asyncHtml, /执行了 2 个工具 · 读取 ×2/);
  assert.doesNotMatch(asyncHtml, /data-testid="subagent-list"|data-testid="turn-changes-card"/);

  // Dock places subagent-list directly above turn-changes-card (diff), both default closed
  const subListIdx = asyncDockHtml.indexOf('data-testid="subagent-list"');
  const diffIdx = asyncDockHtml.indexOf('data-testid="turn-changes-card"');
  assert.ok(subListIdx >= 0 && diffIdx > subListIdx, 'subagent-list sits in dock strictly above diff');
  assert.equal((asyncDockHtml.match(/data-agent-id="agent-a"/g) || []).length, 1);
  assert.equal((asyncDockHtml.match(/data-agent-id="agent-b"/g) || []).length, 1);
  const [agentASection, agentBSection] = asyncDockHtml.split('<details class="work-tool-group subagent-group is-turn-level"').slice(1);
  assert.match(agentASection, /subagent-status-done/);
  assert.doesNotMatch(agentASection, /open data-rendered-open/, 'subagents default closed');
  assert.match(agentBSection, /subagent-status-live/);
  assert.doesNotMatch(agentBSection, /open data-rendered-open/, 'active async subagents also default closed until opened');
});

test('dom writer switching invalidates sigStore and multi-turn browser resolver finds active non-selected turn', async () => {
  const { patchRegion, reconcileChildren } = await import('../sidecars/agy-hub/dist/web/dom.js');
  const { resolveActiveSessionBrowser } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');

  // Mixed-writer invalidation: patchRegion -> reconcileChildren -> patchRegion must re-render identical form sig
  const container = { innerHTML: '' };
  assert.equal(patchRegion(container, '<form>provider</form>', 'dsh-form-sig'), true);
  assert.equal(patchRegion(container, '<form>provider</form>', 'dsh-form-sig'), false);
  reconcileChildren(container, [{ key: 'k1', sig: 's1', html: '<div>stream</div>' }]);
  assert.match(container.innerHTML, /stream/);
  assert.equal(patchRegion(container, '<form>provider</form>', 'dsh-form-sig'), true);
  assert.equal(container.innerHTML, '<form>provider</form>');

  // Multi-turn active browser resolution when an older turn owns an active browser while selectedRunId is a newer turn
  const turnA = { run_id: 'turn-a', status: 'running', timestamp: '2026-12-05T07:00:00Z' };
  const turnB = { run_id: 'turn-b', status: 'completed', timestamp: '2026-12-05T07:01:00Z' };
  const multiState = {
    directComposerOpen: false,
    selectedRunId: 'turn-b',
    sessions: [{ session_key: 's-multi', latest_run_id: 'turn-b', runs: [turnA, turnB], status: 'running' }],
    detailCache: new Map([
      ['turn-a', { run: turnA, events: [], workedBlocks: [] }],
      ['turn-b', { run: turnB, events: [], workedBlocks: [] }],
    ]),
    browserSessions: {
      'bs-turn-a': {
        session_id: 'bs-turn-a',
        run_id: 'turn-a',
        target_id: 'tgt-a',
        url: 'https://example.org',
        title: 'Turn A',
        mode: 'agent',
        updated_at: '2026-12-05T07:01:10Z',
      },
    },
  };
  const resolved = resolveActiveSessionBrowser(multiState);
  assert.equal(resolved?.runId, 'turn-a');
  assert.equal(resolved?.session.session_id, 'bs-turn-a');
});

test('idle about:blank browser session stays hidden until active and retracts after browser tool completion', async () => {
  const { buildDetailStreamItems, resolveActiveSessionBrowser } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../dist/core/history.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('en');
  const run = {
    run_id: 'idle-browser-1',
    status: 'running',
    timestamp: '2026-12-05T08:00:00Z',
    finished_at: '',
    duration_ms: 0,
    source: 'delegate',
    backend: 'codex',
    gateway_id: 'codex-native',
    protocol: 'native-oauth',
    title: 'Inspect files',
    prompt_preview: 'Inspect files',
    cd: '/repo',
    session_id: '',
    parent_session_id: '',
    is_continuation: false,
    mode: 'windows',
    model: 'gpt-6.2-astra',
    reasoning_effort: 'high',
    sandbox: 'workspace-write',
    changed_files: [],
    changed_files_count: 0,
    summary: '',
    error: '',
    events_file: 'runs/idle-browser-1.jsonl',
  };
  const blankSession = {
    session_id: 'bs-idle',
    run_id: 'idle-browser-1',
    target_id: 'tgt-idle',
    url: 'about:blank',
    title: '',
    mode: 'agent',
    loading: false,
    updated_at: '2026-12-05T08:00:01Z',
  };
  const nonBrowserEvents = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Inspect files' },
    { seq: 2, kind: 'command_output', phase_id: 'p1', title: 'Command', command: 'rg -n foo src', exit_code: 0, duration_ms: 40 },
  ];
  const makeState = (events, browserSessions) => ({
    lang: 'en',
    selectedRunId: 'idle-browser-1',
    directComposerOpen: false,
    gateways: [],
    conversations: {},
    expandedPrompts: new Set(),
    sessions: [{ session_key: 'run:idle-browser-1', latest_run_id: 'idle-browser-1', runs: [run], status: 'running' }],
    detailCache: new Map([['idle-browser-1', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
    openKeys: new Set(),
    closedKeys: new Set(),
    copiedKey: '',
    browserCardCollapsed: new Set(),
    browserInteractiveKeys: new Set(),
    browserUrlDrafts: {},
    browserSessions,
  });

  // 1. Eagerly created idle about:blank session with no browser tool must NOT render viewport
  const idleState = makeState(nonBrowserEvents, { 'bs-idle': blankSession });
  assert.equal(resolveActiveSessionBrowser(idleState), null);
  assert.doesNotMatch(buildDetailStreamItems(idleState, t).items.map((i) => i.html).join('\n'), /stream-browser-anchor/);

  // 2. In-flight browser tool on about:blank DOES show waiting viewport, and retracts once completed
  const inFlightEvents = [
    ...nonBrowserEvents,
    { seq: 3, kind: 'command', phase_id: 'p1', title: 'Browser', command: 'Browser · list pages', tool: 'mcp__chrome__list_pages', browser_session_id: 'bs-idle', exit_code: null },
  ];
  const inFlightState = makeState(inFlightEvents, { 'bs-idle': blankSession });
  assert.equal(resolveActiveSessionBrowser(inFlightState)?.session.session_id, 'bs-idle');
  assert.match(buildDetailStreamItems(inFlightState, t).items.map((i) => i.html).join('\n'), /stream-browser-anchor/);

  const finishedBrowserEvents = [
    ...inFlightEvents,
    { seq: 4, kind: 'command_output', phase_id: 'p1', title: 'Browser', command: 'Browser · list pages', tool: 'mcp__chrome__list_pages', browser_session_id: 'bs-idle', exit_code: 0, duration_ms: 50 },
  ];
  const retractedState = makeState(finishedBrowserEvents, { 'bs-idle': blankSession });
  assert.equal(resolveActiveSessionBrowser(retractedState), null);
  assert.doesNotMatch(buildDetailStreamItems(retractedState, t).items.map((i) => i.html).join('\n'), /stream-browser-anchor/);

  // 3. When both an idle about:blank tab and an active non-blank tab exist, prefer the active tab
  const multiTabState = makeState(finishedBrowserEvents, {
    'bs-idle': blankSession,
    'bs-live': {
      session_id: 'bs-live',
      run_id: 'idle-browser-1',
      target_id: 'tgt-live',
      url: 'https://example.com',
      title: 'Example',
      mode: 'agent',
      loading: false,
      updated_at: '2026-12-05T08:00:02Z',
    },
  });
  assert.equal(resolveActiveSessionBrowser(multiTabState)?.session.session_id, 'bs-live');
  assert.match(buildDetailStreamItems(multiTabState, t).items.map((i) => i.html).join('\n'), /data-browser-canvas="bs-live"/);
});

test('running untitled subagent keeps short ID title and constrains live step pill overflow', async () => {
  const { readFileSync } = await import('node:fs');
  const { renderDetailDock } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../dist/core/history.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('zh');
  const longCmd = 'Get-ChildItem -Force dist | Select-Object Name,Length,LastWriteTime | Format-Table -AutoSize; Write-Output done';
  const run = {
    run_id: 'subagent-layout-1',
    status: 'running',
    timestamp: '2026-12-05T08:50:00Z',
    finished_at: '',
    duration_ms: 0,
    source: 'delegate',
    backend: 'codex',
    gateway_id: 'codex-native',
    protocol: 'native-oauth',
    title: 'Subagent layout',
    prompt_preview: 'Subagent layout',
    cd: '/repo',
    session_id: '',
    parent_session_id: '',
    is_continuation: false,
    mode: 'windows',
    model: 'gpt-6.2-astra',
    reasoning_effort: 'high',
    sandbox: 'workspace-write',
    changed_files: [],
    changed_files_count: 0,
    summary: '',
    error: '',
    events_file: 'runs/subagent-layout-1.jsonl',
  };
  const events = [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Run child' },
    { seq: 2, kind: 'command', phase_id: 'p1', title: 'Command', command: longCmd, exit_code: null, agent_id: '36a96f3c-1122-3344-5566-778899aabbcc' },
  ];
  const state = {
    lang: 'zh',
    selectedRunId: 'subagent-layout-1',
    directComposerOpen: false,
    gateways: [],
    conversations: {},
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    sessions: [{ session_key: 'run:subagent-layout-1', latest_run_id: 'subagent-layout-1', runs: [run], status: 'running' }],
    detailCache: new Map([['subagent-layout-1', { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
  };
  const dockHtml = renderDetailDock(state, t);
  assert.match(dockHtml, /class="work-tool-group-title">[^\n]*<span class="ellipsis shimmer-text" title="36a96f3c">36a96f3c<\/span><span class="subagent-role-tag">子代理<\/span><\/span>/);
  assert.match(dockHtml, /class="exit-pill is-run subagent-status-live" title="[^"]*Get-ChildItem/);
  assert.doesNotMatch(dockHtml, /class="work-tool-group-title">[^\n]*Get-ChildItem/);

  const css = readFileSync('sidecars/agy-hub/web/styles.css', 'utf8');
  assert.match(css, /\.subagent-group\.is-turn-level > \.subagent-group-head > \.work-cmd-meta\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
  assert.match(css, /\.subagent-group\.is-turn-level > \.subagent-group-head \.subagent-status-live\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
});

test('mergeIncomingRunEvents folds streaming updates while preserving initial seq and subagent boundaries', async () => {
  const { mergeIncomingRunEvents } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');

  const initial = mergeIncomingRunEvents([], new Set(), [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Go' },
    { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'Step A' },
  ]);
  assert.equal(initial.changed, true);
  assert.equal(initial.events.length, 2);

  // Interleaved subagent event + incremental item.delta + interleaved Drafting response + warning/finalized Reasoning fold cleanly
  const batch2 = mergeIncomingRunEvents(initial.events, initial.seenSeqs, [
    { seq: 3, kind: 'command', phase_id: 'p1', title: 'Command', command: 'ls', agent_id: 'sub-1' },
    { seq: 4, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.delta', text: ' + Step B' },
    { seq: 5, kind: 'step', phase_id: 'p1', title: 'Drafting response', raw_type: 'item.updated', text: 'Draft 1' },
    { seq: 6, kind: 'warning', phase_id: 'p1', title: 'Warning', text: 'Transient notice' },
    { seq: 7, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.delta', text: ' + Step C' },
    { seq: 8, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'thinking', text: 'Step A + Step B + Step C' },
    { seq: 9, kind: 'step', phase_id: 'p1', title: 'Drafting response', raw_type: 'item.delta', text: ' + Draft 2' },
  ]);
  assert.equal(batch2.events.length, 5);
  assert.equal(batch2.events[1].seq, 2);
  assert.equal(batch2.events[1].raw_type, 'thinking');
  assert.equal(batch2.events[1].text, 'Step A + Step B + Step C');
  assert.equal(batch2.events[2].agent_id, 'sub-1');
  assert.equal(batch2.events[3].seq, 5);
  assert.equal(batch2.events[3].raw_type, 'item.updated');
  assert.equal(batch2.events[3].text, 'Draft 1 + Draft 2');
  assert.equal(batch2.events[4].kind, 'warning');

  // Finalized message removes Drafting response at seq 5; subsequent Reasoning & reset work cleanly
  const batch2Reset = mergeIncomingRunEvents(batch2.events, batch2.seenSeqs, [
    { seq: 10, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'Draft reasoning' },
    { seq: 11, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'Reset reasoning' },
  ]);
  assert.equal(batch2Reset.events[5].seq, 10);
  assert.equal(batch2Reset.events[5].text, 'Reset reasoning');

  // Finalized reasoning replaces streaming slot at seq 10; finalized message removes Drafting response at seq 5
  const batch3 = mergeIncomingRunEvents(batch2Reset.events, batch2Reset.seenSeqs, [
    { seq: 12, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'thinking', text: 'Step A + Step B final' },
    { seq: 13, kind: 'message', phase_id: 'p1', title: 'Assistant', raw_type: 'final', text: 'Final answer' },
  ]);
  assert.deepEqual(
    batch3.events.map((e) => ({ seq: e.seq, kind: e.kind, title: e.title, text: e.text, agent_id: e.agent_id })),
    [
      { seq: 1, kind: 'prompt', title: undefined, text: 'Go', agent_id: undefined },
      { seq: 2, kind: 'step', title: 'Reasoning', text: 'Step A + Step B + Step C', agent_id: undefined },
      { seq: 3, kind: 'command', title: 'Command', text: undefined, agent_id: 'sub-1' },
      { seq: 6, kind: 'warning', title: 'Warning', text: 'Transient notice', agent_id: undefined },
      { seq: 10, kind: 'step', title: 'Reasoning', text: 'Step A + Step B final', agent_id: undefined },
      { seq: 13, kind: 'message', title: 'Assistant', text: 'Final answer', agent_id: undefined },
    ],
  );

  // Intervening root command blocks folding across tool boundaries
  const batch4 = mergeIncomingRunEvents(batch3.events, batch3.seenSeqs, [
    { seq: 14, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'Before tool' },
    { seq: 15, kind: 'command', phase_id: 'p1', title: 'Command', command: 'echo ok' },
    { seq: 16, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: 'After tool' },
  ]);
  const reasonings = batch4.events.filter((e) => e.title === 'Reasoning');
  assert.equal(reasonings.length, 4);
  assert.deepEqual(reasonings.slice(-2).map((e) => e.text), ['Before tool', 'After tool']);
});

test('an HTTP update to seq 6 discards the overlapping SSE delta from seq 5 and resumes at seq 6', async () => {
  const { isStaleStreamDeltaCursor, mergeIncomingRunEvents } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const event = (seq, text, raw_type) => ({ seq, text, raw_type, title: 'Reasoning', kind: 'step' });
  const initial = mergeIncomingRunEvents([], new Set(), [event(5, 'A', 'item.updated')]);
  const http = mergeIncomingRunEvents(initial.events, initial.seenSeqs, [event(6, 'AB', 'item.updated')]);
  assert.equal(http.events[0].text, 'AB');

  const cacheNextSeq = 6;
  const deltaFrom = (cursor, text) => isStaleStreamDeltaCursor(cursor, cacheNextSeq)
    ? http
    : mergeIncomingRunEvents(http.events, http.seenSeqs, [event(7, text, 'item.delta')]);
  assert.equal(deltaFrom(5, 'BC').events[0].text, 'AB');
  assert.equal(deltaFrom(6, 'C').events[0].text, 'ABC');
  assert.equal(isStaleStreamDeltaCursor(5, 6, true), false);
  assert.equal(isStaleStreamDeltaCursor(7, 6), false);
});

test('a late SSE reset cannot roll back the revision and cursor already received over HTTP', async () => {
  const { isStaleStreamPayload } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const cache = { cacheEventsRev: 2, cacheNextSeq: 8 };
  const stale = (incomingEventsRev, incomingNextSeq, reset = true, streamCursorSeq = 8) =>
    isStaleStreamPayload({ ...cache, streamCursorSeq, incomingEventsRev, incomingNextSeq, reset });
  assert.equal(stale(1, 7), true);
  assert.equal(stale(1, 9), true);
  assert.equal(stale(2, 7), true);
  assert.equal(stale(2, 8), false);
  assert.equal(stale(3, 1, true, 0), false);
  assert.equal(stale(undefined, 9), true);
  assert.equal(stale(2, undefined), true);
  assert.equal(stale(1, 9, false), true);
  assert.equal(stale(2, 9, false, 7), true);
  assert.equal(stale(undefined, 9, false), false);
});

test('an HTTP status update invalidates an SSE reset at the same revision and sequence', async () => {
  const { isStaleStreamPayload } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const reset = { streamCursorSeq: 8, cacheNextSeq: 8, incomingNextSeq: 8, cacheEventsRev: 2, incomingEventsRev: 2, reset: true };
  assert.equal(isStaleStreamPayload({ ...reset, sameStreamVersion: true }), false);
  assert.equal(isStaleStreamPayload({ ...reset, sameStreamVersion: false }), true);
});

test('only the current SSE stream can reset the cache to a lower revision and sequence after log replacement', async () => {
  const { isStaleStreamPayload } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const replay = { streamCursorSeq: 8, cacheNextSeq: 8, cacheEventsRev: 2, incomingNextSeq: 3, incomingEventsRev: 0, reset: true };
  assert.equal(isStaleStreamPayload({ ...replay, sameStreamVersion: true }), false);
  assert.equal(isStaleStreamPayload({ ...replay, sameStreamVersion: false }), true);
  assert.equal(isStaleStreamPayload(replay), true);
});

test('an ordered SSE delta accepts revision zero after event-log replacement while still rejecting overlap', async () => {
  const { isStaleStreamPayload } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const delta = {
    streamCursorSeq: 8, cacheNextSeq: 8, incomingNextSeq: 9,
    cacheEventsRev: 2, incomingEventsRev: 0, reset: false, sameStreamVersion: true,
  };
  assert.equal(isStaleStreamPayload(delta), false);
  assert.equal(isStaleStreamPayload({ ...delta, streamCursorSeq: 7 }), true);
});

test('fetchRunDetail uses a shorter timeout for cursor polls than for initial snapshots', async (t) => {
  const { fetchRunDetail, LIVE_POLL_TIMEOUT_MS, SLOW_GET_TIMEOUT_MS } = await import('../sidecars/agy-hub/dist/web/api.js');
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ ok: true }) }));
  const timer = t.mock.method(globalThis, 'setTimeout');

  await fetchRunDetail('running', 7);
  await fetchRunDetail('running', 0);
  assert.equal(LIVE_POLL_TIMEOUT_MS, 8000);
  assert.equal(SLOW_GET_TIMEOUT_MS, 30000);
  assert.deepEqual(timer.mock.calls.map(call => call.arguments[1]), [LIVE_POLL_TIMEOUT_MS, SLOW_GET_TIMEOUT_MS]);
});

test('detail fetch failures respect newer stream data, consecutive timeouts and HTTP errors', async () => {
  const { classifyDetailFetchFailure } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const classify = (params) => classifyDetailFetchFailure({
    runIsRunning: true, streamActive: false, versionChanged: false, consecutiveFailures: 0,
    error: new Error('Request timed out'), ...params,
  });
  assert.equal(classify({ streamActive: true }).action, 'ignore');
  assert.equal(classify({ versionChanged: true }).action, 'ignore');
  let consecutiveFailures = 0;
  for (const action of ['retry-silent', 'retry-silent', 'sync-notice']) {
    const decision = classify({ consecutiveFailures });
    assert.equal(decision.action, action);
    assert.equal(decision.nextFailures, ++consecutiveFailures);
  }
  assert.equal(classify({ runIsRunning: false }).action, 'error');
  for (const status of [400, 404, 408, 429]) {
    const error = Object.assign(new Error('Request timed out'), { status });
    assert.equal(classify({ error }).action, 'error', `HTTP ${status}`);
  }
});

test('clearing a detail notice or error requires rendering even for reasoning-only updates', async () => {
  const { canFastSkipReasoningRender } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const params = {
    hasExisting: true, hadNoticeOrError: false, onlyReasoningIncoming: true, approvalsChanged: false,
    sigUnchanged: true, statusUnchanged: true, isRunning: true, isSelectedSession: true,
  };
  assert.equal(canFastSkipReasoningRender(params), true);
  assert.equal(canFastSkipReasoningRender({ ...params, hadNoticeOrError: true }), false);
});

test('a running turn shows an informational sync notice until detail polling recovers', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const run = { run_id: 'live', status: 'running', title: 'Live run', timestamp: '2026-12-08T00:00:00Z' };
  const cached = { run, events: [], workedBlocks: [], syncNotice: 'retrying' };
  const state = {
    lang: 'en', selectedRunId: run.run_id, gateways: [], expandedPrompts: new Set(),
    sessions: [{ session_key: 'live-session', latest_run_id: run.run_id, runs: [run] }],
    detailCache: new Map([[run.run_id, cached]]),
  };
  const render = () => {
    const { mode, items } = buildDetailStreamItems(state, createTranslator('en'));
    assert.equal(mode, 'items');
    return items.map(item => item.html).join('\n');
  };
  const html = render();
  assert.match(html, /class="stream-banner is-info"[^]*?data-testid="detail-sync-notice"/);
  assert.doesNotMatch(html, /detail-load-error/);
  delete cached.syncNotice;
  assert.doesNotMatch(render(), /detail-sync-notice|detail-load-error/);
});

test('getJson rejects promptly on timeout even when window.sidecar.fetch ignores AbortSignal', async (t) => {
  const { getJson } = await import('../sidecars/agy-hub/dist/web/api.js');
  const prevWindow = globalThis.window;
  let capturedSignal;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  globalThis.window = {
    sidecar: {
      fetch: (_url, init) => {
        capturedSignal = init?.signal;
        return new Promise(() => {
          // Intentionally never settles and ignores AbortSignal
        });
      },
    },
  };

  await assert.rejects(
    getJson('/api/runs/detail', { id: 'r1' }, 40),
    /Request timed out after 40ms: \/api\/runs\/detail/,
  );
  assert.equal(capturedSignal?.aborted, true);
});

test('buildDetailStreamItems segments large streaming reasoning with plain tail and lazy-loads collapsed history', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('en');
  const largeBody = '**Heading**\n' + 'Inspect **bold** token '.repeat(250);
  const run = {
    run_id: 'stream-md-1',
    timestamp: '2026-12-05T10:00:00Z',
    status: 'running',
    duration_ms: 0,
    session_id: '',
    title: 'Stream test',
    prompt_preview: 'Stream test',
  };
  const state = {
    lang: 'en',
    selectedRunId: 'stream-md-1',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    sessions: [{ session_key: 'run:stream-md-1', latest_run_id: 'stream-md-1', runs: [run], status: 'running' }],
    detailCache: new Map([
      ['stream-md-1', {
        run,
        events: [
          { seq: 1, kind: 'prompt', phase_id: '', text: 'Stream test' },
          { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: largeBody },
        ],
        workedBlocks: [],
      }],
    ]),
  };

  const liveHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.match(liveHtml, /class="reasoning-seg is-live-tail"/);
  assert.match(liveHtml, /<p class="reasoning-plain">/);
  assert.match(liveHtml, /<strong>bold<\/strong>/, 'finalized prefix segments render as Markdown');
  assert.match(liveHtml, /data-reason-key="reason:stream-md-1:2"/);
  assert.match(liveHtml, /data-reason-streaming="1"/);

  state.detailCache.set('stream-md-1', {
    run: { ...run, status: 'completed' },
    events: [
      { seq: 1, kind: 'prompt', phase_id: '', text: 'Stream test' },
      { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'thinking', text: largeBody },
    ],
    workedBlocks: [],
  });
  const collapsedFinalHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(collapsedFinalHtml, /work-sub-body/, 'collapsed completed reasoning omits body until opened');

  state.openKeys.add('reason:stream-md-1:2');
  const openedFinalHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(openedFinalHtml, /is-live-tail/);
  assert.match(openedFinalHtml, /is-bounded-scroll/);
  assert.match(openedFinalHtml, /<strong>bold<\/strong>/);
});

test('renderRolesPane renders prompt preview panel and stacked user guidelines controls', async () => {
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const baseState = {
    lang: 'zh',
    gateways: [],
    doctor: null,
    enginesOverview: null,
    respBuiltinPresets: {},
    respViewingKey: '',
    respDraftRulesByKey: {},
    respDraftPriorityByKey: {},
    respPreview: '当前模式：**按分工矩阵路由**',
    respPreviewOpen: true,
    respSaving: false,
    respEditingRule: null,
    respEditingRole: null,
    respIsNewRule: false,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    copiedKey: '',
    responsibilities: {
      schema_version: 2,
      preset: 'flagship',
      usage_priority: 'matrix',
      user_guidelines: { enabled: true, text: 'My custom rule' },
      fallback_owner: 'host',
      rules: [
        {
          id: 'main-daily', name: '主助手', enabled: true, priority: 10,
          match_description: '日常', path_globs: [], owner: 'host',
          backend: '', gateway_id: '', model: '', sandbox: 'workspace-write',
          reasoning_effort: '', strict_guard: false, notes: '',
        },
      ],
      updated_at: '',
    },
  };

  const html = renderRolesPane(baseState, t);
  assert.match(html, /data-testid="resp-preview-btn"/);
  assert.match(html, /data-testid="resp-preview-panel"/);
  assert.match(html, /当前模式：\*\*按分工矩阵路由\*\*/);
  assert.match(html, /data-testid="resp-guidelines-box"/);
  assert.match(html, /aria-checked="true"[^>]*data-testid="resp-guidelines-toggle"/);
  assert.match(html, /data-testid="resp-guidelines-textarea"[^>]*>My custom rule<\/textarea>/);
  assert.match(html, /data-testid="resp-guidelines-save"/);
  assert.match(html, /data-testid="resp-guidelines-clear"/);

  const customDraftHtml = renderRolesPane({
    ...baseState,
    respPreviewOpen: false,
    respGuidelinesDraft: 'Unsaved guidelines draft',
  }, t);
  assert.doesNotMatch(customDraftHtml, /data-testid="resp-preview-panel"/);
  assert.match(customDraftHtml, /data-testid="resp-guidelines-textarea"[^>]*>Unsaved guidelines draft<\/textarea>/);

  const offHtml = renderRolesPane({
    ...baseState,
    responsibilities: {
      ...baseState.responsibilities,
      user_guidelines: { enabled: false, text: 'My custom rule' },
    },
  }, t);
  assert.match(offHtml, /aria-checked="false"[^>]*data-testid="resp-guidelines-toggle"/);
  assert.doesNotMatch(offHtml, /data-testid="resp-guidelines-textarea"/);
});

test('Stats pane renders 3-engine Context Budget section while Config pane renders browser/subagent policies and Engines stays clean', async () => {
  const { renderStatsPane } = await import('../sidecars/agy-hub/dist/web/views/stats.js');
  const { renderConfigPane } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { areRulesEqual } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('zh');
  const sampleBudget = {
    generated_at: '2026-12-06T00:00:00Z',
    sandbox: 'workspace-write',
    browser_policy: 'on_demand',
    subagent_policy: 'auto',
    antigravity: {
      engine: 'antigravity', injected_tokens: 1850, injected_chars: 4200,
      exposed_tools_count: 5, total_tools_count: 5, stdin_injected_tokens: 0,
      browser_enabled: false, subagent_enabled: true, projection_label: 'AGENTS.md + MCP',
      segments: [{ id: 'rules', tokens: 1200, chars: 2000, count: 1 }, { id: 'mcp_tools', tokens: 650, chars: 2200, count: 5 }],
      on_demand_items: [{ name: 'skills/agy-hub/SKILL.md', chars: 3500, tokens: 920 }],
    },
    codex: {
      engine: 'codex', injected_tokens: 0, injected_chars: 0,
      exposed_tools_count: 3, total_tools_count: 23, stdin_injected_tokens: 0,
      browser_enabled: false, subagent_enabled: true, model: 'gpt-6.2-astra',
      projection_label: 'CLI --disable + MCP initialize',
      segments: [{ id: 'native_tools', tokens: 0, count: 2 }, { id: 'subagent_tools', tokens: 0, count: 1 }],
      tools: [{ tool: 'exec_command', category: 'shell', status: 'available', reason: 'ok' }],
    },
    dsh: {
      engine: 'dsh', injected_tokens: 0, injected_chars: 0, tool_surface_tokens: 2400,
      exposed_tools_count: 18, total_tools_count: 42, stdin_injected_tokens: 0,
      browser_enabled: false, subagent_enabled: true, model: 'deepseek-v4.1-flash', mode: 'standard',
      projection_label: 'Cordis Patch + MCP initialize',
      segments: [{ id: 'native_tools', tokens: 1700, count: 13 }, { id: 'subagent_tools', tokens: 700, count: 5 }],
      tools: [{ tool: 'read', category: 'filesystem', status: 'available', reason: 'ok' }],
    },
  };

  const state = {
    lang: 'zh',
    activeTab: 'stats',
    statsEngine: 'all',
    statsWindow: '7d',
    scopeFilter: 'all',
    contextBudgetSandbox: 'workspace-write',
    contextBudgetExpanded: 'antigravity',
    contextBudget: sampleBudget,
    doctor: {
      mode: 'windows',
      codex_cli: { found: true, version: '0.174.0' },
      dsh_cli: { found: true, version: '1.0.0' },
      auth: { authenticated: true, status_text: 'ok' },
      defaults: { timeout_seconds: 600, browser_policy: 'on_demand', subagent_policy: 'auto' },
      issues: [],
    },
    gateways: [],
    codexAccounts: [],
    responsibilities: { schema_version: 1, preset: 'flagship', fallback_owner: 'antigravity', rules: [], updated_at: '' },
    respBuiltinPresets: {},
    respDraftRulesByKey: {},
    respDraftPriorityByKey: {},
    respViewingKey: 'preset:flagship',
    respPreviewOpen: false,
    respPreview: '',
  };

  const statsAllHtml = renderStatsPane(state, t);
  assert.doesNotMatch(statsAllHtml, /data-testid="stats-context-budget"/);
  assert.doesNotMatch(statsAllHtml, /data-testid="ctx-card-antigravity"/);
  assert.doesNotMatch(statsAllHtml, /data-testid="ctx-card-codex"/);
  assert.doesNotMatch(statsAllHtml, /data-testid="ctx-card-dsh"/);
  assert.doesNotMatch(statsAllHtml, /data-testid="ctx-detail-antigravity"/);

  const statsCodexHtml = renderStatsPane({ ...state, statsEngine: 'codex' }, t);
  assert.match(statsCodexHtml, /data-testid="stats-context-budget"/);
  assert.match(statsCodexHtml, /data-testid="ctx-card-codex"/);

  const statsDshHtml = renderStatsPane({ ...state, statsEngine: 'dsh' }, t);
  assert.match(statsDshHtml, /data-testid="stats-context-budget"/);
  assert.doesNotMatch(statsDshHtml, /data-testid="ctx-card-codex"/);
  assert.match(statsDshHtml, /data-testid="ctx-card-dsh"/);

  const configHtml = renderConfigPane(state, t);
  assert.match(configHtml, /data-testid="browser-policy-on_demand"[^>]*aria-selected="true"/);
  assert.match(configHtml, /data-testid="subagent-policy-auto"[^>]*aria-selected="true"/);

  const enginesHtml = renderEnginesPane(state, t);
  assert.doesNotMatch(enginesHtml, /data-testid="stats-context-budget"/);

  // Mismatched-sandbox snapshot must never be rendered under the newly clicked sandbox pill
  const mismatchedHtml = renderStatsPane({ ...state, statsEngine: 'codex', contextBudgetSandbox: 'read-only' }, t);
  assert.match(mismatchedHtml, /data-testid="stats-context-budget"/);
  assert.doesNotMatch(mismatchedHtml, /data-testid="ctx-card-codex"/);
  assert.match(mismatchedHtml, /data-testid="ctx-sandbox-readonly"[^>]*aria-selected="true"/);

  // areRulesEqual detects subagent-only edits
  const r1 = [{ id: 'a', name: 'A', enabled: true, priority: 10, match_description: 'd', path_globs: [], owner: 'subagent', backend: 'codex', gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false, browser: true, subagent: true, notes: '' }];
  const r2 = [{ ...r1[0], subagent: false }];
  assert.equal(areRulesEqual(r1, r2), false);
  assert.equal(areRulesEqual(r1, [...r1]), true);
});

test('splitReasoningSegments handles paragraphs, headings, long single-newline blocks, code fences, and incremental cache parity', async () => {
  const {
    splitReasoningSegments,
    parseReasoningTextFast,
    snippetFromReasoningFast,
    HARD_SEGMENT_CHARS,
    MAX_FENCE_SEGMENT_CHARS,
  } = await import('../sidecars/agy-hub/dist/web/reasoning-segments.js');

  // Fast heading / milestone parsing
  assert.deepEqual(parseReasoningTextFast('**Step 1**\n**Step 2**'), { mode: 'milestones', titles: ['Step 1', 'Step 2'] });
  const detailedParsed = parseReasoningTextFast('**Audit**\nLine one\n\nLine two');
  assert.equal(detailedParsed.mode, 'detailed');
  assert.equal(detailedParsed.heading, 'Audit');
  assert.equal(detailedParsed.body, 'Line one\n\nLine two');
  assert.equal(snippetFromReasoningFast('### **Check** `foo`\nSecond line'), 'Check foo');

  // Natural paragraph breaks, heading boundaries without blank lines, and fenced code preservation across blank lines
  const structured = [
    'First paragraph line 1.',
    'First paragraph line 2.',
    '',
    'Second paragraph.',
    '### Next Section',
    'Under heading.',
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '**Trailing Milestone**',
    'Final note.',
  ].join('\n');
  const structuredSegs = splitReasoningSegments(structured);
  assert.deepEqual(
    structuredSegs.map((s) => s.text),
    [
      'First paragraph line 1.\nFirst paragraph line 2.',
      'Second paragraph.',
      '### Next Section\nUnder heading.',
      '```ts\nconst a = 1;\n\nconst b = 2;\n```',
      '**Trailing Milestone**\nFinal note.',
    ],
  );
  assert.equal(structuredSegs[3].isCodeFence, true);

  // Oversized single-newline block splits cleanly at line boundaries (> SOFT_SEGMENT_CHARS = 1200)
  const manyLines = Array.from({ length: 40 }, (_, i) => `- Bullet item ${i}: ${'detail '.repeat(12)}`).join('\n');
  const lineSplitSegs = splitReasoningSegments(manyLines);
  assert.ok(lineSplitSegs.length >= 3, `expected >=3 segments, got ${lineSplitSegs.length}`);
  assert.ok(lineSplitSegs.every((s) => s.text.length < 2200));

  // Giant single line with emoji surrogate pairs near HARD_SEGMENT_CHARS
  const prefixPad = 'x'.repeat(HARD_SEGMENT_CHARS - 1);
  const giantLine = `${prefixPad}🚀${'y'.repeat(800)}`;
  const giantSegs = splitReasoningSegments(giantLine);
  assert.equal(giantSegs.length, 2);
  assert.equal(giantSegs[0].text.length, HARD_SEGMENT_CHARS - 1, 'does not split UTF-16 surrogate pair');
  assert.ok(giantSegs[1].text.startsWith('🚀'));

  // Oversized code fence splits cleanly with balanced fences
  const bigCode = ['```rust', ...Array.from({ length: 140 }, (_, i) => `let line_${i} = ${'42 + '.repeat(10)}0;`), '```'].join('\n');
  const fenceSegs = splitReasoningSegments(bigCode);
  assert.ok(fenceSegs.length >= 2);
  for (const seg of fenceSegs) {
    assert.ok(seg.isCodeFence);
    assert.ok(seg.text.startsWith('```rust\n'));
    assert.ok(seg.text.endsWith('\n```'));
    assert.ok(seg.text.length <= MAX_FENCE_SEGMENT_CHARS + 200);
  }

  // Incremental prefix-cache parity across 50 streaming appends + 200KB performance check
  const chunks = Array.from({ length: 50 }, (_, i) =>
    (i % 7 === 0 ? '\n\n### Phase ' + i + '\n' : '\n') + `Reasoning chunk ${i}: ` + 'analysis '.repeat(60)
  );
  let acc = '';
  const cacheKey = 'test:inc:parity';
  for (const ch of chunks) {
    acc += ch;
    splitReasoningSegments(acc, cacheKey);
  }
  const incSegs = splitReasoningSegments(acc, cacheKey);
  const freshSegs = splitReasoningSegments(acc);
  assert.deepEqual(
    incSegs.map((s) => ({ id: s.id, start: s.start, end: s.end, hash: s.hash })),
    freshSegs.map((s) => ({ id: s.id, start: s.start, end: s.end, hash: s.hash })),
  );

  const t0 = performance.now();
  let bigAcc = '';
  const perfKey = 'test:inc:200kb';
  const unit = 'Paragraph content line with **markdown** tokens and code `foo`.\n\n';
  for (let i = 0; i < 80; i += 1) {
    bigAcc += unit.repeat(40); // ~200KB total across 80 polls
    splitReasoningSegments(bigAcc, perfKey);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `expected 200KB incremental segmentation < 500ms, took ${elapsedMs.toFixed(1)}ms`);
});

test('buildDetailStreamItems windows long reasoning, lazy-loads earlier segments, and shows follow button when unfollowed', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');

  const t = createTranslator('zh');
  const paras = Array.from({ length: 60 }, (_, i) => `Paragraph **P${i}** ` + 'detail '.repeat(35)).join('\n\n');
  const run = {
    run_id: 'long-reason-1',
    timestamp: '2026-12-06T12:00:00Z',
    status: 'running',
    duration_ms: 0,
    session_id: '',
    title: 'Long reasoning',
    prompt_preview: 'Go',
  };
  const state = {
    lang: 'zh',
    selectedRunId: 'long-reason-1',
    gateways: [],
    expandedPrompts: new Set(),
    openKeys: new Set(),
    closedKeys: new Set(),
    reasoningVisibleCounts: new Map(),
    reasoningUnfollowedKeys: new Set(),
    sessions: [{ session_key: 'run:long-reason-1', latest_run_id: 'long-reason-1', runs: [run], status: 'running' }],
    detailCache: new Map([
      ['long-reason-1', {
        run,
        events: [
          { seq: 1, kind: 'prompt', phase_id: '', text: 'Go' },
          { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'item.updated', text: paras },
        ],
        workedBlocks: [],
      }],
    ]),
  };

  const initialHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.match(initialHtml, /data-testid="reasoning-lazy-bar"/);
  assert.match(initialHtml, /data-testid="reasoning-load-more-btn"/);
  assert.match(initialHtml, /data-testid="reasoning-load-all-btn"/);
  assert.match(initialHtml, /加载更早的/);
  assert.doesNotMatch(initialHtml, /<strong>P0<\/strong>/, 'earliest paragraphs are omitted from initial window');
  assert.match(initialHtml, /P59/, 'tail paragraph is visible');
  assert.doesNotMatch(initialHtml, /data-testid="reasoning-follow-btn"/, 'follow button hidden while following');

  // Unfollowed state shows follow button
  state.reasoningUnfollowedKeys.add('reason:long-reason-1:2');
  const unfollowedHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.match(unfollowedHtml, /data-testid="reasoning-follow-btn"/);
  assert.match(unfollowedHtml, /跟随最新思考/);

  // Load all removes lazy bar and renders earliest paragraph
  state.reasoningVisibleCounts.set('reason:long-reason-1:2', 'all');
  const allHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(allHtml, /data-testid="reasoning-lazy-bar"/);
  assert.match(allHtml, /<strong>P0<\/strong>/);

  // Completed run never shows follow button even if key remained in reasoningUnfollowedKeys
  state.detailCache.set('long-reason-1', {
    run: { ...run, status: 'completed' },
    events: [
      { seq: 1, kind: 'prompt', phase_id: '', text: 'Go' },
      { seq: 2, kind: 'step', phase_id: 'p1', title: 'Reasoning', raw_type: 'thinking', text: paras },
    ],
    workedBlocks: [],
  });
  state.openKeys.add('reason:long-reason-1:2');
  state.reasoningVisibleCounts.delete('reason:long-reason-1:2');
  const completedHtml = buildDetailStreamItems(state, t).items.map((i) => i.html).join('\n');
  assert.doesNotMatch(completedHtml, /data-testid="reasoning-follow-btn"/);
  assert.match(completedHtml, /is-bounded-scroll/);
  assert.match(completedHtml, /data-testid="reasoning-lazy-bar"/);
});

test('dom.ts keyed work-sub-body reuses immutable reasoning-seg elements by data-seg-sig', async (t) => {
  const { patchTree } = await import('../sidecars/agy-hub/dist/web/dom.js');
  class MockText {
    constructor(data) {
      this.nodeType = 3;
      this.nodeName = '#text';
      this.data = data;
      this.length = data.length;
      this.parentNode = null;
    }
    isEqualNode() { return false; }
    replaceData(s, _c, ins) {
      this.data = this.data.slice(0, s) + ins;
      this.length = this.data.length;
    }
  }
  class MockElement {
    constructor(tag) {
      this.nodeType = 1;
      this.nodeName = tag.toUpperCase();
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.childNodes = [];
      this.parentNode = null;
      this.classList = {
        contains: (cls) => new Set(String(this.attrs.get('class') || '').split(/\s+/).filter(Boolean)).has(cls),
      };
    }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get firstElementChild() { return this.children[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    removeAttribute(k) { this.attrs.delete(k); }
    getAttributeNames() { return [...this.attrs.keys()]; }
    hasAttribute(k) { return this.attrs.has(k); }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    insertBefore(c, ref) {
      const curIdx = this.childNodes.indexOf(c);
      if (curIdx >= 0) this.childNodes.splice(curIdx, 1);
      c.parentNode = this;
      if (!ref) this.childNodes.push(c);
      else {
        const idx = this.childNodes.indexOf(ref);
        this.childNodes.splice(idx >= 0 ? idx : this.childNodes.length, 0, c);
      }
      return c;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    isEqualNode() { return false; }
  }
  class MockDetailsElement extends MockElement {}

  function parseSimpleHtml(html) {
    const root = new MockElement('template-root');
    const stack = [root];
    const tagRe = /<\/?([a-z0-9-]+)([^>]*)>|([^<]+)/gi;
    let m;
    while ((m = tagRe.exec(html)) !== null) {
      if (m[3] !== undefined) {
        if (m[3].trim()) {
          stack[stack.length - 1].appendChild(new MockText(m[3]));
        }
      } else if (m[0].startsWith('</')) {
        if (stack.length > 1) stack.pop();
      } else {
        const el = new MockElement(m[1]);
        const attrRe = /([a-z0-9-]+)="([^"]*)"/gi;
        let am;
        while ((am = attrRe.exec(m[2])) !== null) el.setAttribute(am[1], am[2]);
        stack[stack.length - 1].appendChild(el);
        stack.push(el);
      }
    }
    return root;
  }

  const prevDoc = globalThis.document;
  const prevEl = globalThis.Element;
  const prevText = globalThis.Text;
  const prevDetails = globalThis.HTMLDetailsElement;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevEl === undefined) delete globalThis.Element; else globalThis.Element = prevEl;
    if (prevText === undefined) delete globalThis.Text; else globalThis.Text = prevText;
    if (prevDetails === undefined) delete globalThis.HTMLDetailsElement; else globalThis.HTMLDetailsElement = prevDetails;
  });

  globalThis.Element = MockElement;
  globalThis.Text = MockText;
  globalThis.HTMLDetailsElement = MockDetailsElement;
  globalThis.document = {
    createElement: (tag) => {
      const el = new MockElement(tag);
      let _html = '';
      return Object.defineProperty(el, 'innerHTML', {
        get: () => _html,
        set: (v) => { _html = v; el.content = parseSimpleHtml(v); },
      });
    },
  };

  const container = new MockElement('div');
  const body1 = parseSimpleHtml('<div class="work-sub-body md-body"><div class="reasoning-seg" data-seg-key="0" data-seg-sig="md:5:aaa"><p>First</p></div><div class="reasoning-seg is-live-tail" data-seg-key="1" data-seg-sig="tail:3:bbb"><p class="reasoning-plain">Sec</p></div></div>').firstElementChild;
  container.appendChild(body1);
  const immutableNode = body1.children[0];
  let equalChecksOnImmutable = 0;
  immutableNode.isEqualNode = () => { equalChecksOnImmutable += 1; return false; };

  const html2 = '<div class="work-sub-body md-body"><div class="reasoning-seg" data-seg-key="0" data-seg-sig="md:5:aaa"><p>First</p></div><div class="reasoning-seg is-live-tail" data-seg-key="1" data-seg-sig="tail:6:ccc"><p class="reasoning-plain">Second</p></div></div>';
  patchTree(container, html2, 'sig-2');

  assert.equal(body1.children[0], immutableNode, 'immutable reasoning segment node instance is preserved');
  assert.equal(equalChecksOnImmutable, 0, 'data-seg-sig short-circuits before isEqualNode');
  assert.equal(body1.children[1].getAttribute('data-seg-sig'), 'tail:6:ccc');
});

test('DSH model search matches every whitespace token by substring or ordered subsequence and ranks literal hits first', async () => {
  const { matchesModelFuzzy, filterDshDraftModels } = await import('../sidecars/agy-hub/dist/web/views/engines.js');

  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', ''), true);
  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', '  \t '), true);
  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', 'DS Flash'), true);
  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', 'dsv4f'), true);
  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', 'flash ds'), true);
  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', 'ds nope'), false);
  assert.equal(matchesModelFuzzy('deepseek-v4.1-flash', 'dsv4fx'), false);
  assert.equal(matchesModelFuzzy('claude-sonnet-4', 'ds flash'), false);

  const models = ['d-s-v-4-f', 'xdsv4f', 'deepseek-v4.1-flash', 'claude-sonnet-4'];
  assert.deepEqual(filterDshDraftModels(models, ''), models);
  assert.deepEqual(filterDshDraftModels(models, '   '), models);
  assert.deepEqual(
    filterDshDraftModels(models, 'dsv4f'),
    ['xdsv4f', 'd-s-v-4-f', 'deepseek-v4.1-flash'],
    'literal matches keep source order and rank ahead of subsequence-only matches'
  );
  assert.deepEqual(filterDshDraftModels(models, 'ds flash'), ['deepseek-v4.1-flash']);
  assert.deepEqual(filterDshDraftModels(['b-dsv4f', 'a-dsv4f'], 'dsv4f'), ['b-dsv4f', 'a-dsv4f']);
});

test('DSH provider drilldown renders fuzzy model search, filtered rows, hidden selection count, and empty state', async () => {
  const { renderDshProviderDrilldown } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('en');
  const state = { gatewayNote: '', gatewayNoteErr: false };
  const draft = {
    isNew: true,
    template: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-completions',
    base_url: 'https://api.deepseek.com/v1',
    api_key: '',
    quota_token: '',
    discovered_models: ['deepseek-v4.1-flash', 'deepseek-chat', 'claude-sonnet-4'],
    selected_models: ['deepseek-v4.1-flash', 'claude-sonnet-4'],
    model_search: 'ds flash',
    manual_model_input: '',
    enabled: true,
    deepseek_official: false,
    probe_busy: false,
    probe_ok: null,
    probe_latency_ms: null,
    probe_error: '',
  };

  const html = renderDshProviderDrilldown(draft, state, t);
  assert.match(html, /for="dsh-prov-quota-token"/);
  assert.match(
    html,
    /id="dsh-prov-quota-token" type="password"[^>]*autocomplete="off"[^>]*data-dsh-field="quota_token"[^>]*data-testid="gw-edit-quota-token"[^>]*placeholder="Leave empty to reuse API key \(for read-only admin tokens\)"/
  );
  draft.has_quota_token = true;
  draft.quota_token_masked = 'sk-admin...abcd';
  const maskedHtml = renderDshProviderDrilldown(draft, state, t);
  assert.match(maskedHtml, /placeholder="Configured \(leave empty to keep\)"/);
  assert.match(maskedHtml, /data-testid="gw-quota-token-masked">sk-admin\.\.\.abcd</);
  draft.has_quota_token = false;
  draft.quota_token_masked = '';
  assert.match(html, /class="model-search-row"/);
  assert.match(html, /id="dsh-model-search" type="search" class="(?:model-search-input mono|mono model-search-input)"/);
  assert.match(html, /data-dsh-field="model_search"/);
  assert.match(html, /data-testid="dsh-model-search-input"/);
  assert.match(html, /value="ds flash"/);
  assert.match(html, /id="dsh-model-check-list" class="model-check-list" data-testid="dsh-model-check-list"/);
  assert.match(html, /data-testid="dsh-model-search-count">1\/3</);
  assert.match(html, /data-testid="dsh-model-search-clear"/);
  assert.match(html, /data-action="dsh-clear-model-search"/);
  assert.equal((html.match(/class="model-check-row/g) || []).length, 1);
  assert.match(html, /data-dsh-model-check="deepseek-v4\.1-flash" checked/);
  assert.doesNotMatch(html, /data-dsh-model-check="claude-sonnet-4"/);
  assert.match(html, /2 models selected/);

  draft.model_search = '';
  const cleared = renderDshProviderDrilldown(draft, state, t);
  assert.equal((cleared.match(/class="model-check-row/g) || []).length, 3);
  assert.match(cleared, /data-dsh-model-check="claude-sonnet-4" checked/);
  assert.doesNotMatch(cleared, /data-testid="dsh-model-search-count"/);
  assert.doesNotMatch(cleared, /data-testid="dsh-model-search-clear"/);

  draft.model_search = 'zzz';
  const empty = renderDshProviderDrilldown(draft, state, t);
  assert.match(empty, /data-testid="dsh-model-search-empty"/);
  assert.match(empty, /No models match &quot;zzz&quot;/);
  assert.match(empty, /data-testid="dsh-model-search-count">0\/3</);
  assert.equal((empty.match(/class="model-check-row/g) || []).length, 0);
  assert.match(empty, /2 models selected/);

  const zh = renderDshProviderDrilldown(draft, state, createTranslator('zh'));
  assert.match(zh, /placeholder="模糊搜索模型（如 ds flash、claude）…"/);
  assert.match(zh, /未找到匹配“zzz”的模型/);
});

test('StreamSmoother reveals deltas smoothly without history replay, preserves UTF-16 surrogates, and flushes on completion', async () => {
  const { StreamSmoother, advanceRevealLength } = await import('../sidecars/agy-hub/dist/web/stream-smoother.js');
  const smoother = new StreamSmoother();
  const key = 'reason:r1:8';

  // Initial sync snaps immediately so historical reasoning is never replayed.
  assert.equal(smoother.sync(key, 'Hello', true, false), 5);
  assert.equal(smoother.hasPending(), false);

  // Incoming delta queues smoothing.
  assert.equal(smoother.sync(key, 'Hello world, testing smooth streaming!', true, false), 5);
  assert.equal(smoother.hasPending(), true);
  const firstStep = smoother.step(16);
  assert.equal(firstStep.length, 1);
  assert.ok(firstStep[0].nextLen > 5 && firstStep[0].nextLen < 38);

  // Surrogate pair boundary check: '🚀' is 2 UTF-16 code units at indices 2..3.
  const surrogateText = 'ab🚀cd';
  const nextLen = advanceRevealLength(1, surrogateText.length, 16, surrogateText);
  assert.notEqual(nextLen, 3, 'reveal boundary must never land between high and low UTF-16 surrogates');

  // Reduced motion or non-streaming clears and returns full length immediately.
  assert.equal(smoother.sync(key, 'Hello world, testing smooth streaming!', false, false), 38);
  assert.equal(smoother.hasPending(), false);
  smoother.sync(key, 'Start', true, false);
  assert.equal(smoother.sync(key, 'Start more text', true, true), 15);
  assert.equal(smoother.hasPending(), false);
});

test('detail stream keeps drilldown compact while conversation stream reserves collapse breathing room', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const css = readFileSync(join(__dirname, '../sidecars/agy-hub/web/styles.css'), 'utf8');

  assert.match(css, /\.detail-stream\s*\{[^}]*padding:\s*2px 10px 28px 16px;/s);
  assert.match(
    css,
    /\.detail-stream:not\(\.is-drilldown\)\s*\{[^}]*padding:\s*2px 10px clamp\(120px,\s*30vh,\s*280px\) 16px;/s,
    'conversation stream must reserve a responsive mid-lower viewport collapse buffer'
  );
  const drilldownRule = /\.detail-stream\.is-drilldown\s*\{([^}]*)\}/.exec(css);
  assert.ok(drilldownRule, 'drilldown padding rule should exist');
  assert.match(drilldownRule[1], /padding-bottom:\s*28px;/, 'engine/pool/provider drilldowns keep compact bottom padding');
});

test('multi-line tool collapse anchors the toggled summary and suppresses re-sticking to bottom', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const appSrc = readFileSync(join(__dirname, '../sidecars/agy-hub/web/app.ts'), 'utf8');

  assert.match(appSrc, /let collapseAnchorUntil = 0;/);
  assert.match(appSrc, /let imeEndedAt = 0;/);
  assert.match(
    appSrc,
    /document\.addEventListener\('click', \(ev: Event\) => \{[\s\S]*?collapseAnchorUntil = Date\.now\(\) \+ 340;[\s\S]*?\}, true\);/,
    'a capture-phase click listener must arm the anchor before the native details toggle'
  );
  assert.match(appSrc, /const beforeTop = summary\.getBoundingClientRect\(\)\.top;/);
  assert.match(appSrc, /details\.matches\('details\.worked-block, details\.work-tool-group, details\.work-sub, details\.work-cmd, details\.turn-changes-card'\)/);
  assert.match(appSrc, /streamEl\.scrollTop \+= delta;/);
  assert.match(appSrc, /requestAnimationFrame\(\(\) => \{\s*compensate\(\);\s*requestAnimationFrame\(compensate\);\s*\}\);/);
  assert.match(appSrc, /details\.addEventListener\('transitionend', compensate, \{ once: true \}\);/);
  assert.match(appSrc, /setTimeout\(compensate, 220\);/);
  assert.match(appSrc, /if \(isClosing\) \{[\s\S]*?collapseCompensators\.get\(details\)\?\.\(\)/);
  assert.match(appSrc, /if \(ev\.isComposing \|\| state\.imeComposing \|\| ev\.keyCode === 229 \|\| Date\.now\(\) - imeEndedAt < 80\) return;/);
  assert.match(appSrc, /imeEndedAt = Date\.now\(\);/);

  const followingExpr = /const following = (inCollapseAnchor \? false : [^\n]+);/.exec(appSrc);
  assert.ok(followingExpr, 'the scroll handler must gate re-follow on the collapse anchor window');
  const computeFollowing = new Function(
    'inCollapseAnchor', 'nearBottom', 'followTarget', 'target', 'lastStreamTop',
    `return ${followingExpr[1]};`
  );
  assert.equal(
    computeFollowing(true, true, 10, { scrollTop: 500 }, 0),
    false,
    'scrollHeight shrinking while the anchor window is active must not re-enable stick-to-bottom'
  );
  assert.equal(computeFollowing(false, false, 10, { scrollTop: 500 }, 100), true);
  assert.equal(computeFollowing(false, true, null, { scrollTop: 0 }, 0), true);
});

test('running DSH queued followups expose a pure-icon steer control while other states do not', async () => {
  const { renderDetailFooter } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');

  const makeRun = (overrides = {}) => ({
    run_id: 'steer-run',
    timestamp: '2026-12-06T08:00:00Z',
    status: 'running',
    duration_ms: 0,
    session_id: 'sid-steer',
    backend: 'dsh',
    mode: 'dsh',
    title: 'Steer run',
    prompt_preview: 'Steer',
    error: '',
    model: 'deepseek-v4.1-flash',
    ...overrides,
  });
  const makeState = (run) => {
    const sessionKey = `session:${run.backend}:${run.session_id}`;
    return {
      lang: 'zh',
      selectedRunId: run.run_id,
      gateways: [],
      expandedPrompts: new Set(),
      followupDraft: '',
      followupModel: '',
      followupEffort: '',
      followupSandbox: '',
      followupQueue: [{
        sessionKey,
        runId: run.run_id,
        note: '实时补充一条方向说明',
        model: '',
        effort: '',
        images: [{ id: 'img-1', path: 'media/steer.png', name: 'steer.png', mime: 'image/png', bytes: 10, previewUrl: '' }],
        queuedAt: '2026-12-06T08:00:05Z',
      }],
      sessions: [{ session_key: sessionKey, latest_run_id: run.run_id, runs: [run] }],
      detailCache: new Map([[run.run_id, { run, events: [], workedBlocks: [] }]]),
    };
  };

  const dshFooter = renderDetailFooter(makeState(makeRun()), t);
  const queueRow = /<div class="composer-queue-row"[\s\S]*?<\/div>/.exec(dshFooter);
  assert.ok(queueRow, 'queued DSH followup should render a composer queue row');
  const steerButton = /<button[^>]*data-action="steer-queued-followup"[^>]*>([\s\S]*?)<\/button>/.exec(queueRow[0]);
  assert.ok(steerButton, 'running DSH queued items should render the steer arrow');
  assert.match(steerButton[0], /data-testid="steer-queued-followup-btn"/);
  assert.match(steerButton[0], /class="mini-copy-btn composer-queue-steer"/);
  assert.match(steerButton[0], /data-queue-idx="0"/);
  assert.match(steerButton[0], /data-queue-key="2026-12-06T08:00:05Z"/);
  assert.match(steerButton[0], /data-run-id="steer-run"/);
  assert.match(steerButton[0], /title="实时插入当前轮次（不中断）"/);
  assert.match(steerButton[0], /aria-label="实时插入当前轮次（不中断）"/);
  assert.match(steerButton[1], /^<svg/);
  assert.doesNotMatch(steerButton[1], /排队|插队/, 'the steer control must be icon-only');
  assert.doesNotMatch(queueRow[0], /<button[^>]*>\s*(?:排队|插队)\s*<\/button>/, 'no text queue/inject button inside the queue row');

  assert.doesNotMatch(
    renderDetailFooter(makeState(makeRun({ run_id: 'codex-run', backend: 'codex', mode: 'codex', session_id: 'sid-codex' })), t),
    /steer-queued-followup-btn/,
    'Codex runs never expose DSH mid-turn steering'
  );
  assert.doesNotMatch(
    renderDetailFooter(makeState(makeRun({ status: 'completed' })), t),
    /steer-queued-followup-btn/,
    'non-running DSH sessions must not expose mid-turn steering'
  );
});

test('queue steer guards double clicks and excludes in-flight or steered items from auto-dispatch', async () => {
  const { canStartQueueSteer, filterQueueItemsForAutoDispatch, isQueueItemSteerLocked } =
    await import('../sidecars/agy-hub/dist/web/app.js');
  const { selectFollowupQueueBatch } = await import('../sidecars/agy-hub/dist/web/api.js');
  const makeItem = (queuedAt, note) => ({
    sessionKey: 'session:dsh:sid-steer',
    runId: 'steer-run',
    note,
    model: '',
    effort: '',
    queuedAt,
  });
  const first = makeItem('2026-12-06T08:00:05Z', 'first');
  const second = makeItem('2026-12-06T08:00:06Z', 'second');
  const third = makeItem('2026-12-06T08:00:07Z', 'third');
  const steering = new Set();
  const steered = new WeakSet();

  assert.equal(canStartQueueSteer(first, first.queuedAt, steering, steered), true);
  steering.add(first);
  assert.equal(
    canStartQueueSteer(first, first.queuedAt, steering, steered),
    false,
    'a double click while the steer request is in flight must be rejected'
  );
  assert.equal(
    canStartQueueSteer(second, first.queuedAt, steering, steered),
    false,
    'a shifted queue index whose data-queue-key no longer matches must be rejected'
  );
  assert.equal(canStartQueueSteer(second, second.queuedAt, steering, steered), true);
  assert.equal(canStartQueueSteer(second, second.queuedAt, steering, steered, true), false, 'disabled buttons are rejected');
  assert.equal(canStartQueueSteer(undefined, undefined, steering, steered), false);

  steering.delete(first);
  steered.add(first);
  assert.equal(
    canStartQueueSteer(first, first.queuedAt, steering, steered),
    false,
    'a succeeded steer must not be steerable or auto-dispatched again'
  );
  assert.equal(isQueueItemSteerLocked({ ...first }, steering, steered), false, 'tracking is by object identity');

  steering.add(second);
  assert.deepEqual(
    filterQueueItemsForAutoDispatch([first, second, third], steering, steered),
    [third],
    'in-flight and already-steered items are excluded before processFollowupQueue groups or batches them'
  );
  const batch = selectFollowupQueueBatch(
    filterQueueItemsForAutoDispatch([first, second, third], steering, steered),
    8
  );
  assert.deepEqual(batch.batch, [third]);
  assert.equal(batch.mergedNote, 'third');

  steering.delete(second);
  assert.deepEqual(
    filterQueueItemsForAutoDispatch([first, second, third], steering, steered).map((item) => item.note),
    ['second', 'third']
  );
  assert.equal(
    canStartQueueSteer(third, undefined, steering, steered),
    true,
    'missing data-queue-key keeps legacy behavior'
  );
});

test('failed steer only redispatches on definitive run_not_running and stale batches skip removed items', async () => {
  const { filterQueueItemsStillQueued, shouldRedispatchAfterFailedSteer } =
    await import('../sidecars/agy-hub/dist/web/app.js');

  assert.equal(
    shouldRedispatchAfterFailedSteer(false, true, true),
    true,
    'a definitive run_not_running after the run finished can be auto-dispatched'
  );
  assert.equal(
    shouldRedispatchAfterFailedSteer(false, false, true),
    false,
    'steer_timeout/504 is ambiguous: injection may have happened before the run exited'
  );
  assert.equal(
    shouldRedispatchAfterFailedSteer(false, true, false),
    false,
    'a run that is still running must keep the queued item'
  );
  assert.equal(shouldRedispatchAfterFailedSteer(true, true, true), false);

  const makeItem = (queuedAt, note) => ({
    sessionKey: 'session:dsh:sid-stale',
    runId: 'stale-run',
    note,
    model: '',
    effort: '',
    queuedAt,
  });
  const first = makeItem('2026-12-07T08:00:01Z', 'first');
  const second = makeItem('2026-12-07T08:00:02Z', 'second');
  const third = makeItem('2026-12-07T08:00:03Z', 'third');

  // An overlapping processFollowupQueue() already dispatched `first`.
  const liveQueue = [second, third];
  const currentMatched = filterQueueItemsStillQueued([first, second, third], liveQueue, new Set(), new WeakSet());
  assert.deepEqual(currentMatched, [second, third], 'items removed by an overlapping dispatch are skipped');

  // A later overlap removes `second` after this loop selected its batch.
  assert.deepEqual(
    filterQueueItemsStillQueued(currentMatched, [third], new Set(), new WeakSet()),
    [third],
    'the pre-send re-check skips an item removed while awaiting an earlier group'
  );

  // Steer ownership is still enforced alongside live-queue membership.
  assert.deepEqual(
    filterQueueItemsStillQueued([second, third], [second, third], new Set([second]), new WeakSet()),
    [third]
  );
});

test('usage totals normalize cached input and clamp the cache hit percentage', async () => {
  const { fmtUsageTotalsLine } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const line = fmtUsageTotalsLine(
    { input_tokens: 203300, cached_input_tokens: 6400000, output_tokens: 64700 },
    'zh'
  );
  assert.equal(line, '输入 6.6M · 缓存 6.4M (97%) · 输出 64.7k');
  assert.doesNotMatch(line, /3148%/);

  const enLine = fmtUsageTotalsLine(
    { input_tokens: 203300, cached_input_tokens: 6400000, output_tokens: 64700 },
    'en'
  );
  assert.equal(enLine, '6.6M in · 6.4M cached (97%) · 64.7k out');
});

test('stats pane normalizes inflated cached tokens and rejects percent-scale cache rates', async () => {
  const { renderStatsPane } = await import('../sidecars/agy-hub/dist/web/views/stats.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const html = renderStatsPane({
    lang: 'zh',
    statsEngine: 'dsh',
    statsWindow: '7d',
    scopeFilter: 'all',
    gateways: [],
    stats: {
      total_calls: 3,
      usage_totals: { input_tokens: 203300, cached_input_tokens: 6400000, output_tokens: 64700 },
      tokens_by_backend: { dsh: 6668000 },
      cache_hit_rate: 31.48,
      daily_tokens: [],
    },
  }, t);
  assert.match(html, /data-testid="stats-cache-hit">96\.9%</);
  assert.doesNotMatch(html, /3148%/);
  assert.match(html, /data-testid="stats-tokens">6\.7M</);
});

test('custom scheme pill reserves fixed action width and keeps edit/del actions visible without hover flicker', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const css = readFileSync(join(__dirname, '../sidecars/agy-hub/web/styles.css'), 'utf8');

  const pillRule = /\.scheme-pill\s*\{([^}]*)\}/.exec(css);
  assert.ok(pillRule, 'scheme pill rule should exist');
  assert.match(pillRule[1], /white-space:\s*nowrap;/);

  const customRule = /\.scheme-pill\.is-custom\s*\{([^}]*)\}/.exec(css);
  assert.ok(customRule, 'custom scheme pill rule should exist');
  assert.match(customRule[1], /padding-right:\s*44px;/, 'custom pills must reserve constant action width');
  assert.doesNotMatch(customRule[1], /transition:[^;]*padding-right/, 'custom pills must not transition padding-right');
  assert.doesNotMatch(
    css,
    /\.scheme-pill-wrap(?::hover|:focus-within|\.is-selected)[^{]*\.scheme-pill\.is-custom\s*\{[^}]*padding-right:/s,
    'hover/focus/selected rules must not override padding-right on .scheme-pill.is-custom'
  );

  const actionsRule = /\.scheme-pill-del,\s*\.scheme-pill-edit\s*\{([^}]*)\}/.exec(css);
  assert.ok(actionsRule, 'scheme pill action rule should exist');
  assert.match(actionsRule[1], /top:\s*0;/);
  assert.match(actionsRule[1], /bottom:\s*0;/);
  assert.match(actionsRule[1], /margin:\s*auto 0;/);
  assert.match(actionsRule[1], /opacity:\s*0\.48;/);
  assert.match(actionsRule[1], /z-index:\s*2;/);
  assert.doesNotMatch(actionsRule[1], /opacity:\s*0;/);
  assert.doesNotMatch(actionsRule[1], /pointer-events:\s*none;/);
  assert.doesNotMatch(actionsRule[1], /transform:/);
  assert.match(
    css,
    /\.scheme-pill-del:disabled,\s*\.scheme-pill-edit:disabled\s*\{[^}]*pointer-events:\s*none;/s
  );
  assert.match(
    css,
    /\.scheme-pill-wrap:hover \.scheme-pill-del,[\s\S]*?\.scheme-pill-wrap:focus-within \.scheme-pill-edit\s*\{[^}]*opacity:\s*1;/s
  );
  assert.doesNotMatch(
    css,
    /\.scheme-pill-wrap:hover \.scheme-pill-del,[\s\S]*?\.scheme-pill-wrap\.is-selected \.scheme-pill-del\s*\{[^}]*transform:/s
  );
  assert.match(
    css,
    /\.scheme-pill-wrap\.is-selected \.scheme-pill-edit,\s*\.scheme-pill-wrap\.is-selected \.scheme-pill-del\s*\{[^}]*opacity:\s*1;/s,
    'selected custom pill actions must highlight to full opacity'
  );
});

test('grouped role sub-row wraps model cell and DSH pool badge inside .role-sub-model', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { renderRolesPane } = await import('../sidecars/agy-hub/dist/web/views/responsibilities.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('en');

  const html = renderRolesPane({
    lang: 'en',
    doctor: { ok: true, mode: 'windows', defaults: { model: 'gpt-6.2-astra' }, models_catalog: [], issues: [] },
    gateways: [],
    dshPools: [{ id: 'pool-1', name: 'Fast Pool', protocol: 'openai-responses', members: [{ gateway_id: 'gw-1' }, { gateway_id: 'gw-2' }] }],
    enginesOverview: { engine_models: [] },
    openHubMenu: '',
    respSaving: false,
    respIsNewRule: false,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respEditingRule: null,
    respEditingRole: null,
    respMigration: null,
    respBuiltinPresets: {},
    respDshModelEfforts: [],
    respCodexAvailable: true,
    respDshAvailable: true,
    respCodexUnavailableReason: '',
    responsibilities: {
      schema_version: 2,
      preset: 'flagship',
      auto_substitute: true,
      usage_priority: 'matrix',
      fallback_owner: 'host',
      rules: [
        {
          id: 'main-daily', name: 'Main', enabled: true, priority: 10,
          match_description: 'Daily', path_globs: [], owner: 'host',
          backend: '', gateway_id: '', model: '', sandbox: 'workspace-write',
          reasoning_effort: '', strict_guard: false, notes: '',
        },
        {
          id: 'grp-pool', name: 'Grouped Worker', enabled: true, priority: 20,
          exclusive_group: 'grp-w',
          match_description: 'Pool task', path_globs: [], owner: 'worker',
          backend: 'dsh', gateway_id: 'pool:pool-1', model: 'very-long-model-name-for-ellipsis-check',
          sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false, notes: '',
        },
        {
          id: 'grp-bak', name: 'Grouped Worker', enabled: true, priority: 30,
          exclusive_group: 'grp-w',
          match_description: 'Pool task', path_globs: [], owner: 'worker',
          backend: 'codex', gateway_id: '', model: '',
          sandbox: 'workspace-write', reasoning_effort: 'medium', strict_guard: false, notes: '',
        },
      ],
      updated_at: '',
    },
  }, t);

  const subRowStart = html.indexOf('data-testid="resp-rule-grp-pool"');
  assert.ok(subRowStart >= 0, 'pool sub-row should render');
  const subRowEnd = html.indexOf('data-testid="resp-rule-grp-bak"');
  const subRowHtml = html.slice(subRowStart, subRowEnd > subRowStart ? subRowEnd : undefined);

  const infoMatch = /<div class="role-sub-info">([\s\S]*?)<\/div>/.exec(subRowHtml);
  assert.ok(infoMatch, 'role-sub-info should render');
  assert.match(
    infoMatch[1],
    /^\s*<span class="role-eng-cell">[\s\S]*?<\/span>\s*<span class="role-sub-model"><span class="role-model-cell ellipsis" title="[^"]*">[^<]*<\/span><span class="resp-pool-badge" data-testid="resp-pool-badge-grp-pool">[^<]*<\/span><\/span>\s*$/
  );

  const css = readFileSync(join(__dirname, '../sidecars/agy-hub/web/styles.css'), 'utf8');
  const subModelRule = /\.role-sub-model\s*\{([^}]*)\}/.exec(css);
  assert.ok(subModelRule, '.role-sub-model CSS rule should exist');
  assert.match(subModelRule[1], /display:\s*flex;/);
  assert.match(subModelRule[1], /min-width:\s*0;/);
  const modelCellRule = /(?:^|\r?\n)\.role-model-cell\s*\{([^}]*)\}/.exec(css);
  assert.ok(modelCellRule, '.role-model-cell CSS rule should exist');
  assert.match(modelCellRule[1], /flex:\s*0 1 auto;/);
});

test('running tool rows spin with the dedicated spinner while completed subagent tools stay static', async () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { computeWorkedBlocks } = await import('../sidecars/agy-hub/dist/web/worked-blocks.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('en');

  const build = (run, events) => {
    const state = {
      lang: 'en',
      selectedRunId: run.run_id,
      gateways: [],
      expandedPrompts: new Set(),
      openKeys: new Set(),
      closedKeys: new Set(),
      sessions: [{ session_key: `session:codex:${run.session_id}`, latest_run_id: run.run_id, runs: [run] }],
      detailCache: new Map([[run.run_id, { run, events, workedBlocks: computeWorkedBlocks(events) }]]),
    };
    return buildDetailStreamItems(state, t).items.map((item) => item.html).join('\n');
  };

  const runningRun = {
    run_id: 'spin-run',
    timestamp: '2026-12-06T10:00:00Z',
    status: 'running',
    duration_ms: 0,
    session_id: 'sid-spin',
    title: 'Spin',
    prompt_preview: 'Run a tool',
    error: '',
  };
  const runningHtml = build(runningRun, [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Run a tool' },
    { seq: 2, kind: 'command', phase_id: 'p1', title: 'Command', raw_type: 'command_execution', command: 'node check.mjs' },
  ]);
  assert.match(runningHtml, /class="tool-cat-ico is-cmd is-spinning"/);
  assert.match(runningHtml, /class="tool-spinner-svg"/);
  assert.match(runningHtml, /title="Running" aria-label="Running"/);

  const doneRun = { ...runningRun, run_id: 'spin-done', session_id: 'sid-spin-done', status: 'completed' };
  const doneHtml = build(doneRun, [
    { seq: 1, kind: 'prompt', phase_id: '', text: 'Wait for agent' },
    { seq: 2, kind: 'command', phase_id: 'p1', title: 'Command', tool: 'wait_agent', command: 'wait_agent', exit_code: 0, duration_ms: 12 },
  ]);
  assert.match(doneHtml, /class="tool-cat-ico is-subagent"/);
  assert.doesNotMatch(doneHtml, /is-spinning/);
  assert.doesNotMatch(doneHtml, /tool-spinner-svg/);

  const css = readFileSync(join(__dirname, '../sidecars/agy-hub/web/styles.css'), 'utf8');
  assert.match(css, /\.tool-cat-ico\.is-spinning\s*\{[^}]*color:\s*var\(--accent\);[^}]*opacity:\s*\.92;/s);
  assert.match(css, /\.tool-cat-ico\.is-spinning svg\s*\{[^}]*animation:\s*spin \.9s linear infinite;[^}]*transform-origin:\s*center;/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.tool-cat-ico\.is-spinning svg\s*\{\s*animation:\s*none;/s);

  const icons = readFileSync(join(__dirname, '../sidecars/agy-hub/web/icons.ts'), 'utf8');
  assert.match(icons, /M8 1\.8L9\.6 6\.4L14\.2 8L9\.6 9\.6L8 14\.2L6\.4 9\.6L1\.8 8L6\.4 6\.4Z/);
  assert.match(icons, /class="tool-spinner-svg"/);
});

test('config pane uses one sandbox network toggle and shows per-engine readiness', async () => {
  const { renderConfigPane } = await import('../sidecars/agy-hub/dist/web/views/controls.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const base = {
    lang: 'zh',
    settingsTimeoutDraft: null,
    settingsTimeoutCustomOpen: false,
    doctor: {
      ok: true,
      mode: 'windows',
      backends: {
        codex: { id: 'codex', enabled: true, found: true, version: '0.1.0', authenticated: false, auth_text: 'Codex CLI not logged in' },
        dsh: { id: 'dsh', enabled: true, found: true, version: '0.2.2', authenticated: true, auth_text: '2 providers ready' },
      },
      auth: { authenticated: true, status_text: '2 providers ready' },
      defaults: {
        sandbox_network_access: false, engine_enabled: { codex: true, dsh: true },
        verification_policy: 'minimal', max_nesting_depth: 1,
        timeout_seconds: 600, auto_update_engines: true, model: 'gpt-5', sandbox: 'workspace-write',
      },
      codex_cli: { found: true, version: '0.1.0' },
      dsh_cli: { found: true, version: '0.2.2' },
      models_catalog: [],
      issues: [],
    },
  };
  const html = renderConfigPane(base, t);
  assert.match(html, /aria-checked="false" data-testid="sandbox-network-access-toggle"/);
  assert.doesNotMatch(html, /data-testid="codex-network-access-toggle"/);
  assert.match(html, /工作区沙箱允许联网/);
  assert.match(html, /data-testid="verification-policy-group"/);
  assert.match(html, /data-testid="max-nesting-depth-group"/);
  assert.match(html, /Codex[\s\S]*?0\.1\.0 · 未配置（可选）/);
  assert.match(html, /DSH[\s\S]*?0\.2\.2 · 2 个服务商已就绪/);
  assert.match(html, /class="diag-ico is-muted"[^>]*aria-hidden="true"/);
  assert.match(html, /class="diag-ico is-ok"[^>]*aria-hidden="true"/);

  const enabledHtml = renderConfigPane({
    ...base,
    doctor: { ...base.doctor, defaults: { ...base.doctor.defaults, sandbox_network_access: true } },
  }, t);
  assert.match(enabledHtml, /aria-checked="true" data-testid="sandbox-network-access-toggle"/);
});

test('engines Codex header groups add actions behind one quiet menu and keeps refresh disabled', async () => {
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const account = {
    id: 'acct-1', account_id: 'org-1', email: 'one@example.test', label: 'Main', plan_type: 'pro',
    enabled: true, order: 0, cooldown_until: null, cooldown_reason: '', last_quota: null,
    created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z',
  };
  const overview = {
    ok: true,
    backends: {
      codex: { id: 'codex', found: true, installed_version: '1.0.0' },
      dsh: { id: 'dsh', found: true, installed_version: '0.2.2' },
    },
    gateways: [], engine_models: [],
    running_counts: { total: 0, by_engine: { codex: 0, dsh: 0 }, by_gateway: {}, by_model: {} },
    host_codex_login_available: true, auto_update_engines: true, engine_enabled: { codex: true, dsh: true },
  };
  const html = renderEnginesPane({
    lang: 'zh', gateways: [], codexAccounts: [account], codexAccountsRefreshing: true,
    codexAddMenuOpen: true, enginesOverview: overview,
  }, t);
  assert.match(html, /<button[^>]*class="quiet-btn"[^>]*data-testid="codex-add-menu-btn"[^>]*aria-expanded="true"/);
  assert.doesNotMatch(html, /class="btn-xs btn-primary"[^>]*data-testid="codex-add-menu-btn"/);
  assert.match(html, /data-testid="codex-add-bar"/);
  assert.match(html, /data-testid="codex-login-btn"[^>]*>浏览器登录</);
  assert.match(html, /data-testid="codex-device-login-btn"/);
  assert.match(html, /data-testid="import-codex-login-btn"/);
  assert.match(html, /data-testid="codex-import-json-btn"/);
  assert.match(html, /data-testid="codex-refresh-accounts-btn"[^>]*disabled/);
  assert.doesNotMatch(html, /class="btn-xs btn-primary"[^>]*data-testid="codex-login-btn"/);
});

test('engines restore Peak 2x badges for DSH peak providers and DeepSeek-model gateways', async () => {
  const { renderEnginesPane } = await import('../sidecars/agy-hub/dist/web/views/engines.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const gateway = (id, patch) => ({
    id, name: id, protocol: 'openai-completions', enabled: true, has_secret: true,
    base_url: 'https://generic.example/v1', default_model: 'gpt-5', models: ['gpt-5'], order: 0, ...patch,
  });
  const gateways = [
    gateway('opencode', { base_url: 'https://opencode.ai/inference/go/v1' }),
    gateway('deepseek', { base_url: 'https://api.deepseek.com/v1' }),
    gateway('workbuddy', { name: 'WorkBuddy', base_url: 'https://workbuddy.example/v1' }),
    gateway('ds-model', { default_model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash'] }),
    gateway('plain', {}),
    gateway('no-peak', { base_url: 'https://opencode.ai/inference/go/v1', peak_2x_window: 'none' }),
  ];
  const overview = {
    backends: { codex: { found: true }, dsh: { found: true } }, gateways: [], engine_models: [],
    running_counts: { total: 0, by_engine: { codex: 0, dsh: 0 }, by_gateway: {}, by_model: {} },
    host_codex_login_available: false, auto_update_engines: true, engine_enabled: { codex: true, dsh: true },
  };
  const html = renderEnginesPane({ lang: 'zh', gateways, enginesOverview: overview, codexAccounts: [],
    codexAddMenuOpen: false, dshPoolIsPeak2x: true }, t);
  for (const id of ['opencode', 'deepseek', 'workbuddy', 'ds-model']) {
    assert.match(html, new RegExp(`data-testid="dsh-gw-peak-${id}"`), id);
  }
  assert.doesNotMatch(html, /data-testid="dsh-gw-peak-plain"/);
  assert.doesNotMatch(html, /data-testid="dsh-gw-peak-no-peak"/);

  const fresh = renderEnginesPane({ lang: 'zh', codexAccounts: [], enginesOverview: overview,
    gateways: [gateway('fresh', { last_quota: { is_peak_2x: true, fetched_at: new Date().toISOString() } })],
    dshPoolIsPeak2x: false }, t);
  assert.match(fresh, /data-testid="dsh-gw-peak-fresh"/);
});

test('running detail footer and session rows stop directly without an inline confirmation', async () => {
  const { renderDetailFooter } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { renderSessionTree } = await import('../sidecars/agy-hub/dist/web/views/run-tree.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const t = createTranslator('zh');
  const run = {
    run_id: 'run-stop', timestamp: '2026-12-03T02:00:00Z', status: 'running', duration_ms: 0,
    session_id: 'sid-stop', title: 'Stop run', prompt_preview: 'Stop', error: '', model: 'gpt-5',
    reasoning_effort: 'max', sandbox: 'workspace-write',
  };
  const state = {
    lang: 'zh', selectedRunId: run.run_id, gateways: [], expandedPrompts: new Set(),
    followupQueue: [], filesCache: new Map(), followupModel: '', followupEffort: '', followupSandbox: '',
    followupDraft: '', followupAction: 'resume', followupSending: false, cancelConfirmRunId: run.run_id,
    doctor: { defaults: { model: 'gpt-5', reasoning_effort: 'medium', sandbox: 'workspace-write' }, models_catalog: [] },
    sessions: [{ session_key: 'session:codex:sid-stop', latest_run_id: run.run_id, runs: [run], status: 'running' }],
    detailCache: new Map([[run.run_id, { run, events: [], workedBlocks: [] }]]),
  };
  const footer = renderDetailFooter(state, t);
  assert.match(footer, /class="composer-stop is-icon"[^>]*data-action="confirm-cancel-run"/);
  assert.match(footer, /data-testid="cancel-run-btn"/);
  assert.doesNotMatch(footer, /inline-confirm|data-action="request-cancel-run"|data-action="abort-cancel-run"|confirm-cancel-run-btn/);
  assert.match(footer, /class="composer-send is-icon"[^>]*data-testid="queue-followup-btn"/);

  const treeState = {
    lang: 'zh', sessions: state.sessions, gateways: [], scopeFilter: 'all', sourceFilter: '', onlyErrors: false,
    searchQuery: '', conversationId: '', conversations: {}, workspaceUris: [],
    collapsedConvGroups: new Set(), collapsedProjectGroups: new Set(), pendingApprovals: [], cancelConfirmRunId: run.run_id,
  };
  const tree = renderSessionTree(treeState, t);
  assert.match(tree, /data-action="confirm-cancel-run"[^>]*data-testid="list-stop-run-stop"/);
  assert.doesNotMatch(tree, /inline-confirm|data-action="request-cancel-run"|data-action="abort-cancel-run"|list-confirm-stop/);

  const done = { ...run, status: 'completed' };
  const doneFooter = renderDetailFooter({
    ...state, cancelConfirmRunId: '', sessions: [{ ...state.sessions[0], status: 'completed', runs: [done] }],
    detailCache: new Map([[run.run_id, { run: done, events: [], workedBlocks: [] }]]),
  }, t);
  assert.doesNotMatch(doneFooter, /composer-stop|cancel-run-btn/);
  assert.match(doneFooter, /class="composer-send is-icon"[^>]*data-testid="send-followup-btn"/);
});

test('composer and queue controls keep single-line alignment and session rows guard stop clicks', () => {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const css = readFileSync(join(__dirname, '../sidecars/agy-hub/web/styles.css'), 'utf8');
  assert.match(css, /\.composer-bar\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(css, /\.composer-queue-row\s*\{[^}]*line-height:\s*20px;/s);
  assert.match(css, /\.composer-queue-tag\s*\{[^}]*font-size:\s*var\(--fs-sub\);[^}]*line-height:\s*20px;/s);
  assert.match(css, /\.composer-queue-steer,\s*\.composer-queue-del\s*\{[^}]*width:\s*22px;[^}]*height:\s*22px;/s);
  assert.match(css, /\.composer-stop\.is-icon\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;[^}]*border-radius:\s*50%;/s);
  const app = readFileSync(join(__dirname, '../sidecars/agy-hub/web/app.ts'), 'utf8');
  assert.match(app, /const runBtn = target\.closest\('\[data-session-row\]\[data-run-id\]'\)/);
  assert.match(app, /runBtn\.dataset\.runId && !runBtn\.dataset\.action && !target\.closest\('\[data-action\]'\)/);
});

test('model ranking is dynamic and no curated rank table remains in core or web code', async () => {
  const { rankModelSlug, visibleModelCount } = await import('../sidecars/agy-hub/dist/web/api.js');
  const { rankModelSlug: rankCore } = await import('../dist/core/doctor.js');
  for (const rank of [rankModelSlug, rankCore]) {
    assert.ok(rank('claude-opus-5') > rank('claude-sonnet-5'));
    assert.ok(rank('claude-sonnet-5') > rank('claude-haiku-5'));
    assert.ok(rank('gpt-6.2-astra') > rank('gpt-6.2-sol'));
    assert.ok(rank('vendor-9') > rank('vendor-4'));
  }
  assert.equal(visibleModelCount(['a', 'b', 'c', 'd', 'e'], 3), 3);
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  for (const rel of ['src/core/doctor.ts', 'sidecars/agy-hub/web/api.ts']) {
    const source = readFileSync(join(__dirname, '..', rel), 'utf8');
    assert.doesNotMatch(source, /CURATED_MODEL_RANK/, rel);
  }
});

