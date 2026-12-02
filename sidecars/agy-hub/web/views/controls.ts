import { esc } from '../api.js';
import {
  fmtAuthStatus,
  fmtClockTime,
  fmtDoctorIssue,
  fmtEffort,
  fmtMode,
  fmtSandbox,
  fmtTimeout,
  type Translator,
} from '../i18n.js';
import {
  CHECK_SVG,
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
  type ParamPriority,
} from '../types.js';
import { renderRolesPane } from './responsibilities.js';
import {
  collectEffortOptions,
  renderIssueActionBtns,
  renderModelOptionsHtml,
} from './status-strip.js';

export function renderTopBar(state: AppState, t: Translator): string {
  const isLive = state.activeTab === 'live';
  const isEngines = state.activeTab === 'engines';
  const isConfig = state.activeTab === 'config';
  const isStats = state.activeTab === 'stats';
  const activeCountHtml = state.activeCount > 0
    ? `<span class="tab-count num">(${state.activeCount})</span>`
    : '';
  return [
    '<header class="bar">',
    '  <nav class="tabs" role="tablist">',
    `    <button type="button" class="tab" role="tab" id="tab-live" data-tab="live" data-testid="tab-live" aria-selected="${isLive}">${esc(t('tabLive'))}${activeCountHtml}</button>`,
    `    <button type="button" class="tab" role="tab" id="tab-engines" data-tab="engines" data-testid="tab-engines" aria-selected="${isEngines}">${esc(t('tabEngines'))}</button>`,
    `    <button type="button" class="tab" role="tab" id="tab-config" data-tab="config" data-testid="tab-config" aria-selected="${isConfig}">${esc(t('tabConfig'))}</button>`,
    `    <button type="button" class="tab" role="tab" id="tab-stats" data-tab="stats" data-testid="tab-stats" aria-selected="${isStats}">${esc(t('tabStats'))}</button>`,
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
    `      <button type="button" class="pill" data-filter-source="codex" data-testid="filter-source-codex" aria-selected="${state.sourceFilter === 'codex'}">${esc(t('sourceCodex'))}</button>`,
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

export function renderConfigPane(state: AppState, t: Translator): string {
  const doc = state.doctor;
  const mode = doc?.mode || 'windows';

  const currentModel = doc?.defaults?.model ?? '';
  const currentEffort = doc?.defaults?.reasoning_effort ?? '';
  const currentSandbox = doc?.defaults?.sandbox || 'workspace-write';
  const currentTimeout = doc?.defaults?.timeout_seconds ?? 600;
  const currentPriority: ParamPriority = doc?.defaults?.param_priority || 'panel';
  const autoUpdateEngines = doc?.defaults?.auto_update_engines !== false;
  const isTimeoutPreset = TIMEOUT_PRESETS.includes(currentTimeout);
  const timeoutCustomVal = state.settingsTimeoutDraft !== null ? state.settingsTimeoutDraft : String(currentTimeout);

  const disabledAttr = state.configSaving ? ' disabled' : '';

  const priorityOptions: Array<{ id: ParamPriority; labelKey: 'paramPriorityPanel' | 'paramPriorityRole' | 'paramPriorityCall'; descKey: 'paramPriorityDescPanel' | 'paramPriorityDescRole' | 'paramPriorityDescCall' }> = [
    { id: 'panel', labelKey: 'paramPriorityPanel', descKey: 'paramPriorityDescPanel' },
    { id: 'role', labelKey: 'paramPriorityRole', descKey: 'paramPriorityDescRole' },
    { id: 'call', labelKey: 'paramPriorityCall', descKey: 'paramPriorityDescCall' },
  ];
  const priorityBtns = priorityOptions.map((opt) => (
    `<button type="button" class="seg-btn" data-control-priority="${opt.id}" data-testid="priority-${opt.id}" aria-selected="${currentPriority === opt.id}"${disabledAttr}>${esc(t(opt.labelKey))}</button>`
  )).join('');
  const activePriorityDesc = priorityOptions.find((opt) => opt.id === currentPriority)?.descKey || 'paramPriorityDescPanel';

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

  const rawIssues = doc?.issues && doc.issues.length > 0
    ? doc.issues
    : (state.doctorError ? [state.doctorError] : []);
  const issues = rawIssues
    .map((raw) => ({ raw, text: fmtDoctorIssue(raw, state.lang) }))
    .filter((item) => Boolean(item.text));

  const diagItems: Array<{ label: string; ok: boolean; text: string }> = [
    { label: t('diagRuntime'), ok: true, text: fmtMode(mode, state.lang) },
    { label: 'Codex', ok: cliOk, text: cliOk ? (doc?.codex_cli?.version || t('doctorOk')) : t('cliMissing') },
    { label: 'DSH', ok: dshOk, text: dshOk ? (doc?.dsh_cli?.version || t('doctorOk')) : t('cliMissing') },
    { label: t('diagAuth'), ok: authOk, text: doc?.auth ? fmtAuthStatus(doc.auth.status_text, authOk, state.lang) : '—' },
  ];

  const diagListHtml = diagItems.map((item) => {
    const icon = item.ok
      ? `<span class="diag-ico is-ok" aria-hidden="true">${CHECK_SVG}</span>`
      : `<span class="diag-ico is-err" aria-hidden="true">${CROSS_SVG}</span>`;
    return [
      '<li class="diag-check-item">',
      '  <div class="diag-check-row">',
      `    <span class="diag-lbl">${icon}<span>${esc(item.label)}</span></span>`,
      `    <span class="ellipsis">${esc(item.text)}</span>`,
      '  </div>',
      '</li>',
    ].join('\n');
  }).join('\n');

  const sandboxBtns = SANDBOX_MODES.map((sb) => (
    `<button type="button" class="seg-btn" data-control-sandbox="${esc(sb)}" data-testid="sandbox-${esc(sb)}" aria-selected="${currentSandbox === sb}"${disabledAttr}>${esc(fmtSandbox(sb, state.lang))}</button>`
  )).join('');

  const timeoutBtns = [
    ...TIMEOUT_PRESETS.map((sec) => (
      `<button type="button" class="seg-btn num" data-control-timeout="${sec}" data-testid="timeout-${sec}" aria-selected="${!state.settingsTimeoutCustomOpen && currentTimeout === sec}"${disabledAttr}>${esc(fmtTimeout(sec, state.lang))}</button>`
    )),
    `<button type="button" class="seg-btn" data-action="toggle-custom-timeout" data-testid="timeout-custom-btn" aria-selected="${state.settingsTimeoutCustomOpen || !isTimeoutPreset}"${disabledAttr}>${esc(t('customOption'))}</button>`,
  ].join('');

  return [
    renderRolesPane(state, t),
    '  <section class="pane-sec" data-testid="param-priority-sec">',
    `    <h2>${esc(t('paramPriorityTitle'))}</h2>`,
    '    <div class="ctrl-list">',
    '      <div class="ctrl-stack">',
    `        <div class="seg seg-3" role="group" aria-label="${esc(t('paramPriorityLbl'))}">${priorityBtns}</div>`,
    `        <p class="priority-desc">${esc(t(activePriorityDesc))}</p>`,
    '      </div>',
    '      <div class="cfg-grid-2">',
    '        <div class="ctrl-stack">',
    `          <label class="ctrl-lbl" for="settings-model-select">${esc(t('diagModel'))}</label>`,
    `          <select id="settings-model-select" class="ctrl-select" data-testid="settings-model-select"${disabledAttr}>${renderModelOptionsHtml(currentModel, state, t)}</select>`,
    '        </div>',
    '        <div class="ctrl-stack">',
    `          <label class="ctrl-lbl" for="effort-select">${esc(t('diagEffort'))}</label>`,
    `          <select id="effort-select" class="ctrl-select" data-testid="effort-select"${disabledAttr}>${effortOptionsHtml}</select>`,
    '        </div>',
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
    '      <div class="ctrl-row">',
    `        <span class="ctrl-lbl">${esc(t('autoUpdateEnginesLbl'))}</span>`,
    `        <button type="button" class="wake-toggle" role="switch" aria-checked="${autoUpdateEngines}" data-testid="auto-update-engines-toggle"${disabledAttr}>`,
    '          <span class="switch-track" aria-hidden="true"></span>',
    '        </button>',
    '      </div>',
    '    </div>',
    noteHtml,
    '  </section>',
    '  <section class="pane-sec" style="border-bottom:0;">',
    `    <details class="cfg-diag-details"${issues.length > 0 ? ' open' : ''}>`,
    '      <summary class="cfg-diag-summary">',
    '        <span class="cfg-diag-left">',
    `          <span class="conc-dot ${cliOk && dshOk && authOk && issues.length === 0 ? 'is-ok' : 'is-warn'}" aria-hidden="true"></span>`,
    `          <span>${esc(t('cfgSystemSummary'))}</span>`,
    `          <span class="dim num">${esc(issues.length > 0 ? t('issuesCount', issues.length) : t('doctorOk'))}</span>`,
    '        </span>',
    `        <button type="button" class="quiet-btn" data-action="refresh" data-testid="recheck-btn">${esc(t('recheckBtn'))}</button>`,
    '      </summary>',
    `      <ul class="diag-check-list" style="margin-top:8px;">${diagListHtml}</ul>`,
    issues.length > 0
      ? `<div class="error" data-testid="doctor-issues" role="alert">${issues.map((item) => {
          const btns = renderIssueActionBtns(item.raw, state, t)
            || `<button type="button" class="btn-xs" data-action="goto-engines">${esc(t('issueGotoEngines'))}</button>`;
          return `<div class="diag-issue-row"><span>${esc(item.text)}</span><div class="diag-issue-acts">${btns}</div></div>`;
        }).join('')}</div>`
      : '',
    '    </details>',
    '  </section>',
  ].filter(Boolean).join('\n');
}

export function renderLiveFooter(state: AppState, t: Translator): string {
  const updatedStr = state.doctor?.checked_at ? fmtClockTime(state.doctor.checked_at, state.lang) : '';
  return `<footer><span>${esc(t('brand'))}</span>${updatedStr ? `<span class="num">${esc(t('updatedAt', updatedStr))}</span>` : ''}</footer>`;
}
