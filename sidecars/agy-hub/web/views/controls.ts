import { esc } from '../api.js';
import {
  fmtAuthStatus,
  fmtClockTime,
  fmtDoctorIssue,
  fmtEffort,
  fmtMode,
  fmtSandbox,
  fmtTimeout,
  middleEllipsis,
  type Translator,
} from '../i18n.js';
import {
  CHECK_SVG,
  COPY_SVG,
  CROSS_SVG,
  REFRESH_SVG,
  SEARCH_SVG,
  WARN_SVG,
} from '../icons.js';
import {
  SANDBOX_MODES,
  SCOPE_FILTERS,
  TIMEOUT_PRESETS,
  type AppState,
} from '../types.js';
import { renderGatewaysSection } from './gateways.js';
import { renderRuntimesSection } from './runtimes.js';
import { collectEffortOptions, renderModelOptionsHtml } from './status-strip.js';

export function renderTopBar(state: AppState, t: Translator): string {
  const isLive = state.activeTab === 'live';
  const isRoles = state.activeTab === 'roles';
  const isStats = state.activeTab === 'stats';
  const isSettings = state.activeTab === 'settings';
  return [
    '<header class="bar">',
    '  <nav class="tabs" role="tablist">',
    `    <button type="button" class="tab" role="tab" id="tab-live" data-tab="live" data-testid="tab-live" aria-selected="${isLive}">${esc(t('tabLive'))}</button>`,
    `    <button type="button" class="tab" role="tab" id="tab-roles" data-tab="roles" data-testid="tab-roles" aria-selected="${isRoles}">${esc(t('tabRoles'))}</button>`,
    `    <button type="button" class="tab" role="tab" id="tab-stats" data-tab="stats" data-testid="tab-stats" aria-selected="${isStats}">${esc(t('tabStats'))}</button>`,
    `    <button type="button" class="tab" role="tab" id="tab-settings" data-tab="settings" data-testid="tab-settings" aria-selected="${isSettings}">${esc(t('tabSettings'))}</button>`,
    '  </nav>',
    '  <div class="bar-actions">',
    `    <button type="button" class="icon-btn${state.doctorLoading ? ' busy' : ''}" data-action="refresh" data-testid="refresh-btn" aria-label="${esc(t('refresh'))}" title="${esc(t('refresh'))}">${REFRESH_SVG}</button>`,
    `    <div class="lang-pill" role="group" aria-label="${esc(t('langAria'))}">`,
    `      <button type="button" data-lang="en" data-testid="lang-en" aria-pressed="${state.lang === 'en'}">EN</button>`,
    `      <button type="button" data-lang="zh" data-testid="lang-zh" aria-pressed="${state.lang === 'zh'}">中</button>`,
    '    </div>',
    '  </div>',
    '</header>',
  ].join('\n');
}

export function renderLiveFilters(state: AppState, t: Translator): string {
  const scopeLabels: Record<string, string> = {
    conversation: t('scopeConversation'),
    workspace: t('scopeWorkspace'),
    all: t('scopeAll'),
  };
  const scopeBtns = SCOPE_FILTERS.map((sc) => (
    `<button type="button" class="seg-btn" data-scope="${esc(sc)}" data-testid="scope-${esc(sc)}" aria-selected="${state.scopeFilter === sc}">${esc(scopeLabels[sc] || sc)}</button>`
  )).join('');

  return [
    '<div class="live-filters">',
    `  <div class="seg seg-3" role="group" aria-label="${esc(t('activeScopeLabel'))}">${scopeBtns}</div>`,
    '  <div class="filter-row-sub">',
    '    <div class="period-bar" role="group">',
    `      <button type="button" class="pill" data-filter-source="" data-testid="filter-source-all" aria-selected="${state.sourceFilter === ''}">${esc(t('filterAll'))}</button>`,
    `      <button type="button" class="pill" data-filter-source="delegate" data-testid="filter-source-delegate" aria-selected="${state.sourceFilter === 'delegate'}">${esc(t('sourceDelegate'))}</button>`,
    `      <button type="button" class="pill" data-filter-source="dsh" data-testid="filter-source-dsh" aria-selected="${state.sourceFilter === 'dsh'}">${esc(t('sourceDsh'))}</button>`,
    `      <button type="button" class="pill" data-filter-source="direct" data-testid="filter-source-direct" aria-selected="${state.sourceFilter === 'direct'}">${esc(t('sourceDirect'))}</button>`,
    `      <button type="button" class="pill" data-filter-source="teamwork" data-testid="filter-source-teamwork" aria-selected="${state.sourceFilter === 'teamwork'}">${esc(t('sourceTeamwork'))}</button>`,
    '    </div>',
    `    <button type="button" class="pill" data-action="toggle-only-errors" data-testid="only-errors-btn" aria-pressed="${state.onlyErrors}">${esc(t('onlyErrors'))}</button>`,
    '  </div>',
    '  <div class="search-box">',
    `    <span class="search-ico" aria-hidden="true">${SEARCH_SVG}</span>`,
    `    <input id="session-search-input" class="search-input" type="search" data-testid="session-search-input" value="${esc(state.searchQuery)}" placeholder="${esc(t('searchPh'))}" aria-label="${esc(t('searchPh'))}">`,
    '  </div>',
    '</div>',
  ].join('\n');
}

export function renderSettingsPane(state: AppState, t: Translator): string {
  const doc = state.doctor;
  const mode = doc?.mode || 'windows';

  const currentModel = doc?.defaults?.model ?? '';
  const currentEffort = doc?.defaults?.reasoning_effort ?? '';
  const currentSandbox = doc?.defaults?.sandbox || 'workspace-write';
  const currentBackend = doc?.defaults?.backend || 'auto';
  const currentGatewayId = doc?.defaults?.gateway_id || state.defaultGatewayId || 'codex-native';
  const currentTimeout = doc?.defaults?.timeout_seconds ?? 600;
  const isTimeoutPreset = TIMEOUT_PRESETS.includes(currentTimeout);
  const timeoutCustomVal = state.settingsTimeoutDraft !== null ? state.settingsTimeoutDraft : String(currentTimeout);

  const lockModel = Boolean(doc?.defaults?.lock_model);
  const lockEffort = Boolean(doc?.defaults?.lock_reasoning_effort);
  const hookEnabled = Boolean(doc?.hook?.enabled);
  const guardDirs = Array.isArray(doc?.hook?.guard_dirs)
    ? doc!.hook.guard_dirs
    : ['backend', 'server', 'api', 'migrations'];
  const disabledAttr = state.configSaving ? ' disabled' : '';

  const effortOptionsHtml = ['', ...collectEffortOptions(state, currentModel)].map((val) => {
    const label = val ? fmtEffort(val, state.lang) : t('modelDefault');
    const selected = currentEffort === val ? ' selected' : '';
    return `<option value="${esc(val)}"${selected}>${esc(label)}</option>`;
  }).join('');

  const noteText = state.configNoteKey ? t(state.configNoteKey) : state.configNoteRaw;
  const noteHtml = noteText
    ? `<p class="wake-note${state.configNoteErr ? ' err' : ' ok'}" data-testid="config-note">${esc(noteText)}</p>`
    : '';

  const cliOk = Boolean(doc?.codex_cli?.found);
  const dshOk = Boolean(doc?.dsh_cli?.found);
  const authOk = Boolean(doc?.auth?.authenticated);
  const cliPathRaw = doc?.codex_cli?.bin || doc?.dsh_cli?.bin || (cliOk ? 'codex' : t('cliMissing'));
  const dataDirRaw = doc?.data_dir || state.dataDir || '—';

  const issues = doc?.issues && doc.issues.length > 0
    ? doc.issues.map((i) => fmtDoctorIssue(i, state.lang)).filter(Boolean)
    : (state.doctorError ? [state.doctorError] : []);

  const diagItems: Array<{ label: string; ok: boolean; text: string; fixCmd?: string }> = [
    {
      label: t('diagRuntime'),
      ok: true,
      text: fmtMode(mode, state.lang),
    },
    {
      label: 'Codex CLI',
      ok: cliOk,
      text: cliOk ? (doc?.codex_cli?.version || 'codex') : t('cliMissing'),
      fixCmd: cliOk ? undefined : 'npm install -g @openai/codex',
    },
    {
      label: 'Minimal DSH CLI',
      ok: dshOk,
      text: dshOk ? (doc?.dsh_cli?.version || 'dsh') : t('cliMissing'),
      fixCmd: dshOk ? undefined : 'npm install -g @deepseek-ai/dsh @deepseek-ai/dsh-headless --omit=optional',
    },
    {
      label: t('diagAuth'),
      ok: authOk,
      text: doc?.auth ? fmtAuthStatus(doc.auth.status_text, authOk, state.lang) : '—',
      fixCmd: cliOk && !authOk ? 'codex login' : undefined,
    },
  ];

  const diagListHtml = diagItems.map((item) => {
    const icon = item.ok
      ? `<span class="diag-ico is-ok" aria-hidden="true">${CHECK_SVG}</span>`
      : `<span class="diag-ico is-err" aria-hidden="true">${CROSS_SVG}</span>`;
    const copyKey = item.fixCmd ? `fix:${item.fixCmd}` : '';
    const fixHtml = item.fixCmd
      ? `<div class="diag-fix"><code class="inline-pill">${esc(item.fixCmd)}</code><button type="button" class="quiet-btn" data-copy-text="${esc(item.fixCmd)}" data-copy-key="${esc(copyKey)}">${esc(state.copiedKey === copyKey ? t('copied') : t('copyFixCmd'))}</button></div>`
      : '';
    return [
      '<li class="diag-check-item">',
      '  <div class="diag-check-row">',
      `    <span class="diag-lbl">${icon}<span>${esc(item.label)}</span></span>`,
      `    <span class="ellipsis">${esc(item.text)}</span>`,
      '  </div>',
      fixHtml,
      '</li>',
    ].filter(Boolean).join('\n');
  }).join('\n');

  const sandboxBtns = SANDBOX_MODES.map((sb) => (
    `<button type="button" class="seg-btn" data-control-sandbox="${esc(sb)}" data-testid="sandbox-${esc(sb)}" aria-selected="${currentSandbox === sb}"${disabledAttr}>${esc(fmtSandbox(sb, state.lang))}</button>`
  )).join('');

  const backendSelectHtml = [
    `<option value="auto"${currentBackend === 'auto' ? ' selected' : ''}>${esc(t('rolesBackendAuto'))}</option>`,
    `<option value="codex"${currentBackend === 'codex' ? ' selected' : ''}>Codex CLI</option>`,
    `<option value="dsh"${currentBackend === 'dsh' ? ' selected' : ''}>Minimal DSH CLI</option>`,
  ].join('');
  const gatewaySelectHtml = state.gateways.map((gw) => (
    `<option value="${esc(gw.id)}"${currentGatewayId === gw.id ? ' selected' : ''}>${esc(gw.name)} (${esc(gw.protocol)})</option>`
  )).join('');

  const timeoutBtns = [
    ...TIMEOUT_PRESETS.map((sec) => (
      `<button type="button" class="seg-btn num" data-control-timeout="${sec}" data-testid="timeout-${sec}" aria-selected="${!state.settingsTimeoutCustomOpen && currentTimeout === sec}"${disabledAttr}>${esc(fmtTimeout(sec, state.lang))}</button>`
    )),
    `<button type="button" class="seg-btn" data-action="toggle-custom-timeout" data-testid="timeout-custom-btn" aria-selected="${state.settingsTimeoutCustomOpen || !isTimeoutPreset}"${disabledAttr}>${esc(t('customOption'))}</button>`,
  ].join('');

  const guardTagsHtml = guardDirs.length > 0
    ? guardDirs.map((dir) => (
        `<span class="guard-tag" data-testid="guard-tag-${esc(dir)}"><span class="mono">${esc(dir)}</span><button type="button" class="tag-remove-btn" data-remove-guard="${esc(dir)}" data-testid="guard-remove-${esc(dir)}" aria-label="${esc(t('guardRemove'))} ${esc(dir)}"${disabledAttr}>${CROSS_SVG}</button></span>`
      )).join('')
    : `<p class="meta">${esc(t('guardEmpty'))}</p>`;

  return [
    '  <section class="settings-sec">',
    '    <div class="sec-head-row">',
    `      <h2>${esc(t('diagnosticsTitle'))}</h2>`,
    `      <button type="button" class="quiet-btn" data-action="refresh" data-testid="recheck-btn">${esc(t('recheckBtn'))}</button>`,
    '    </div>',
    `    <ul class="diag-check-list">${diagListHtml}</ul>`,
    issues.length > 0
      ? `<div class="error" data-testid="doctor-issues" role="alert">${issues.map((i) => `<div>${esc(i)}</div>`).join('')}</div>`
      : '',
    '  </section>',
    '  <section class="pane-sec">',
    `    <h2>${esc(t('defaultsTitle'))}</h2>`,
    '    <div class="ctrl-list">',
    '      <div class="ctrl-row">',
    `        <label class="ctrl-lbl" for="settings-backend-select">${esc(t('rolesRuleBackend'))}</label>`,
    `        <select id="settings-backend-select" class="ctrl-select" data-testid="settings-backend-select"${disabledAttr}>${backendSelectHtml}</select>`,
    '      </div>',
    state.gateways.length > 0 ? [
      '      <div class="ctrl-row">',
      `        <label class="ctrl-lbl" for="settings-gateway-select">${esc(t('rolesRuleGateway'))}</label>`,
      `        <select id="settings-gateway-select" class="ctrl-select" data-testid="settings-gateway-select"${disabledAttr}>${gatewaySelectHtml}</select>`,
      '      </div>',
    ].join('\n') : '',
    '      <div class="ctrl-row">',
    `        <label class="ctrl-lbl" for="settings-model-select">${esc(t('diagModel'))}</label>`,
    `        <select id="settings-model-select" class="ctrl-select" data-testid="settings-model-select"${disabledAttr}>${renderModelOptionsHtml(currentModel, state, t)}</select>`,
    '      </div>',
    '      <div class="ctrl-row">',
    `        <label class="ctrl-lbl" for="effort-select">${esc(t('diagEffort'))}</label>`,
    `        <select id="effort-select" class="ctrl-select" data-testid="effort-select"${disabledAttr}>${effortOptionsHtml}</select>`,
    '      </div>',
    '      <div class="ctrl-row">',
    `        <span class="ctrl-lbl">${esc(t('lockModelLbl'))}</span>`,
    `        <button type="button" class="wake-toggle" role="switch" aria-checked="${lockModel}" data-testid="lock-model-toggle"${state.configSaving || !currentModel ? ' disabled' : ''}>`,
    `          <span>${esc(lockModel ? t('hookOn') : t('hookOff'))}</span>`,
    '          <span class="switch-track" aria-hidden="true"></span>',
    '        </button>',
    '      </div>',
    '      <div class="ctrl-row">',
    `        <span class="ctrl-lbl">${esc(t('lockEffortLbl'))}</span>`,
    `        <button type="button" class="wake-toggle" role="switch" aria-checked="${lockEffort}" data-testid="lock-effort-toggle"${state.configSaving || !currentEffort ? ' disabled' : ''}>`,
    `          <span>${esc(lockEffort ? t('hookOn') : t('hookOff'))}</span>`,
    '          <span class="switch-track" aria-hidden="true"></span>',
    '        </button>',
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('diagSandbox'))}</span>`,
    `        <div class="seg seg-3" role="group">${sandboxBtns}</div>`,
    currentSandbox === 'danger-full-access'
      ? `<p class="warn-note">${WARN_SVG}<span>${esc(t('sandboxWarn'))}</span></p>`
      : '',
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('diagTimeout'))}</span>`,
    `        <div class="seg seg-5" role="group">${timeoutBtns}</div>`,
    state.settingsTimeoutCustomOpen || !isTimeoutPreset
      ? [
          '        <div class="distro-row">',
          `          <input id="settings-timeout-input" class="ctrl-input num" type="number" min="10" step="10" data-testid="settings-timeout-input" value="${esc(timeoutCustomVal)}" placeholder="${esc(t('timeoutCustom'))}"${disabledAttr}>`,
          `          <button type="button" class="btn-xs" data-action="apply-timeout" data-testid="apply-timeout-btn"${disabledAttr}>${esc(t('ctrlApply'))}</button>`,
          '        </div>',
        ].join('\n')
      : '',
    '      </div>',
    '    </div>',
    noteHtml,
    '  </section>',
    '  <section class="pane-sec">',
    '    <div class="ctrl-row">',
    `      <h2>${esc(t('guardTitle'))}</h2>`,
    `      <button type="button" class="wake-toggle" role="switch" aria-checked="${hookEnabled}" data-testid="hook-toggle"${disabledAttr}>`,
    `        <span>${esc(hookEnabled ? t('hookOn') : t('hookOff'))}</span>`,
    '        <span class="switch-track" aria-hidden="true"></span>',
    '      </button>',
    '    </div>',
    `    <p class="meta">${esc(t('guardDesc'))}</p>`,
    `    <div class="guard-tags" data-testid="guard-tags">${guardTagsHtml}</div>`,
    '    <div class="distro-row">',
    `      <input id="guard-dir-input" class="ctrl-input mono" type="text" data-testid="guard-dir-input" value="${esc(state.guardDirDraft)}" placeholder="${esc(t('guardPh'))}"${disabledAttr}>`,
    `      <button type="button" class="btn-xs" data-action="add-guard-dir" data-testid="guard-dir-add"${disabledAttr}>${esc(t('guardAdd'))}</button>`,
    '    </div>',
    '  </section>',
  renderGatewaysSection(state, t),
  renderRuntimesSection(state, t),
    '  <section class="pane-sec">',
    `    <h2>${esc(t('diagDataDir'))}</h2>`,
    '    <ul class="mini">',
    `      <li><span class="dim">${esc(t('diagCliPath'))}</span><span class="mini-copy-wrap"><span class="ellipsis mono" title="${esc(cliPathRaw)}">${esc(middleEllipsis(cliPathRaw, 26))}</span>${cliOk ? `<button type="button" class="mini-copy-btn" data-copy-text="${esc(cliPathRaw)}" data-copy-key="cfg:clipath" data-copied="${state.copiedKey === 'cfg:clipath'}" title="${esc(cliPathRaw)}">${COPY_SVG}</button>` : ''}</span></li>`,
    `      <li><span class="dim">${esc(t('diagDataDir'))}</span><span class="mini-copy-wrap"><span class="ellipsis mono" title="${esc(dataDirRaw)}">${esc(middleEllipsis(dataDirRaw, 26))}</span><button type="button" class="mini-copy-btn" data-copy-text="${esc(dataDirRaw)}" data-copy-key="cfg:datadir" data-copied="${state.copiedKey === 'cfg:datadir'}" title="${esc(dataDirRaw)}">${COPY_SVG}</button></span></li>`,
    '    </ul>',
    '  </section>',
  ].filter(Boolean).join('\n');
}

export function renderLiveFooter(state: AppState, t: Translator): string {
  const updatedStr = state.doctor?.checked_at ? fmtClockTime(state.doctor.checked_at, state.lang) : '';
  return `<footer><span>${esc(t('brand'))}</span>${updatedStr ? `<span class="num">${esc(t('updatedAt', updatedStr))}</span>` : ''}</footer>`;
}
