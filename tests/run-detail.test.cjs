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
