import { esc } from '../api.js';
import {
  fmtAuthStatus,
  fmtClockTime,
  fmtDoctorIssue,
  fmtMode,
  fmtTimeout,
  type Translator,
} from '../i18n.js';
import {
  CHECK_SVG,
  CROSS_SVG,
  REFRESH_SVG,
  SEARCH_SVG,
} from '../icons.js';
import {
  BROWSER_POLICIES,
  MAX_NESTING_DEPTH_OPTIONS,
  MCP_AUTO_APPROVE_MODES,
  SCOPE_FILTERS,
  SUBAGENT_POLICIES,
  TIMEOUT_PRESETS,
  VERIFICATION_POLICIES,
  WORKTREE_POLICIES,
  type AppState,
} from '../types.js';
import { sessionMatchesScope } from '../scope.js';
import { renderRolesPane } from './responsibilities.js';
import { renderIssueActionBtns } from './status-strip.js';

export function hasScopedActiveSessions(
  state: Pick<AppState, 'sessions' | 'scopeFilter' | 'conversationId' | 'workspaceUris' | 'conversations'>,
): boolean {
  const sessions = Array.isArray(state.sessions) ? state.sessions : [];
  return sessions.some((sess) => (
    (sess.status === 'running' || (sess.runs || []).some((r) => r.status === 'running'))
    && sessionMatchesScope(
      sess,
      state.scopeFilter || 'all',
      state.conversationId || '',
      state.workspaceUris || [],
      state.conversations,
    )
  ));
}

export function renderTopBar(state: AppState, t: Translator): string {
  const isLive = state.activeTab === 'live';
  const isEngines = state.activeTab === 'engines';
  const isConfig = state.activeTab === 'config';
  const isStats = state.activeTab === 'stats';
  const hasActive = hasScopedActiveSessions(state);
  return [
    '<header class="bar">',
    '  <nav class="tabs" role="tablist">',
    `    <button type="button" class="tab" role="tab" id="tab-live" data-tab="live" data-testid="tab-live" aria-selected="${isLive}"><span class="tab-label${hasActive ? ' shimmer-text' : ''}">${esc(t('tabLive'))}</span></button>`,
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

  const currentTimeout = doc?.defaults?.timeout_seconds ?? 600;
  const autoUpdateEngines = doc?.defaults?.auto_update_engines !== false;
  const sandboxNetworkAccess = doc?.defaults?.sandbox_network_access !== false;
  const currentBrowserPolicy = doc?.defaults?.browser_policy || 'on_demand';
  const currentSubagentPolicy = doc?.defaults?.subagent_policy || 'auto';
  const currentWorktreePolicy = doc?.defaults?.worktree_policy || 'auto';
  const currentVerificationPolicy = doc?.defaults?.verification_policy || 'minimal';
  const currentMaxNestingDepth = doc?.defaults?.max_nesting_depth ?? 1;
  const currentMcpAutoApprove = doc?.defaults?.mcp_auto_approve || 'safe';
  const isTimeoutPreset = TIMEOUT_PRESETS.includes(currentTimeout);
  const timeoutCustomVal = state.settingsTimeoutDraft !== null ? state.settingsTimeoutDraft : String(currentTimeout);

  const disabledAttr = state.configSaving ? ' disabled' : '';

  const noteText = state.configNoteKey ? t(state.configNoteKey) : state.configNoteRaw;
  const noteHtml = noteText
    ? `<p class="wake-note${state.configNoteErr ? ' err' : ' ok'}" data-testid="config-note">${esc(noteText)}</p>`
    : '';

  const codexBackend = doc?.backends?.codex;
  const dshBackend = doc?.backends?.dsh;
  const codexEnabled = codexBackend?.enabled ?? (doc?.defaults?.engine_enabled?.codex !== false);
  const dshEnabled = dshBackend?.enabled ?? (doc?.defaults?.engine_enabled?.dsh !== false);
  const codexFound = codexBackend?.found ?? Boolean(doc?.codex_cli?.found);
  const dshFound = dshBackend?.found ?? Boolean(doc?.dsh_cli?.found);
  const authOk = Boolean(doc?.auth?.authenticated);

  const rawIssues = doc?.issues && doc.issues.length > 0
    ? doc.issues
    : (state.doctorError ? [state.doctorError] : []);
  const issues = rawIssues
    .map((raw) => ({ raw, text: fmtDoctorIssue(raw, state.lang) }))
    .filter((item) => Boolean(item.text));

  const engineDiagStatus = (authenticated: boolean, enabled: boolean): 'ok' | 'muted' | 'err' => (
    authenticated && enabled ? 'ok' : (authOk ? 'muted' : 'err')
  );
  const codexVersion = codexFound
    ? ((codexBackend?.version || doc?.codex_cli?.version) || t('doctorOk'))
    : t('cliMissing');
  const dshVersion = dshFound
    ? ((dshBackend?.version || doc?.dsh_cli?.version) || t('doctorOk'))
    : t('cliMissing');
  const codexAuthSummary = !codexEnabled
    ? t('engineDisabledMuted')
    : codexBackend?.authenticated
      ? fmtAuthStatus(codexBackend.auth_text || '', true, state.lang)
      : authOk
        ? t('engineOptionalMuted')
        : fmtAuthStatus(codexBackend?.auth_text || '', false, state.lang);

  const diagItems: Array<{ label: string; status: 'ok' | 'muted' | 'err'; text: string }> = [
    { label: t('diagRuntime'), status: 'ok', text: fmtMode(mode, state.lang) },
    {
      label: 'Codex',
      status: engineDiagStatus(Boolean(codexBackend?.authenticated), codexEnabled),
      text: `${codexVersion} · ${codexAuthSummary}`,
    },
    {
      label: 'DSH',
      status: engineDiagStatus(Boolean(dshBackend?.authenticated), dshEnabled),
      text: `${dshVersion} · ${fmtAuthStatus(dshBackend?.auth_text || '', Boolean(dshBackend?.authenticated), state.lang)}`,
    },
  ];

  const diagListHtml = diagItems.map((item) => {
    const icon = item.status === 'ok'
      ? `<span class="diag-ico is-ok" aria-hidden="true">${CHECK_SVG}</span>`
      : item.status === 'muted'
        ? `<span class="diag-ico is-muted" aria-hidden="true">${CROSS_SVG}</span>`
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

  const timeoutBtns = [
    ...TIMEOUT_PRESETS.map((sec) => (
      `<button type="button" class="seg-btn num" data-control-timeout="${sec}" data-testid="timeout-${sec}" aria-selected="${!state.settingsTimeoutCustomOpen && currentTimeout === sec}"${disabledAttr}>${esc(fmtTimeout(sec, state.lang))}</button>`
    )),
    `<button type="button" class="seg-btn" data-action="toggle-custom-timeout" data-testid="timeout-custom-btn" aria-selected="${state.settingsTimeoutCustomOpen || !isTimeoutPreset}"${disabledAttr}>${esc(t('customOption'))}</button>`,
  ].join('');

  const browserPolicyLabels: Record<string, string> = {
    on_demand: t('browserPolicyOnDemand'),
    always: t('browserPolicyAlways'),
    off: t('browserPolicyOff'),
  };
  const browserPolicyBtns = BROWSER_POLICIES.map((pol) => (
    `<button type="button" class="seg-btn" data-control-browser-policy="${pol}" data-testid="browser-policy-${pol}" aria-selected="${currentBrowserPolicy === pol}"${disabledAttr}>${esc(browserPolicyLabels[pol] || pol)}</button>`
  )).join('');

  const subagentPolicyLabels: Record<string, string> = {
    auto: t('subagentPolicyAuto'),
    always: t('subagentPolicyAlways'),
    off: t('subagentPolicyOff'),
  };
  const subagentPolicyBtns = SUBAGENT_POLICIES.map((pol) => (
    `<button type="button" class="seg-btn" data-control-subagent-policy="${pol}" data-testid="subagent-policy-${pol}" aria-selected="${currentSubagentPolicy === pol}"${disabledAttr}>${esc(subagentPolicyLabels[pol] || pol)}</button>`
  )).join('');

  const worktreePolicyLabels: Record<string, string> = {
    auto: t('worktreePolicyAuto'),
    always: t('worktreePolicyAlways'),
    off: t('worktreePolicyOff'),
  };
  const worktreePolicyBtns = WORKTREE_POLICIES.map((pol) => (
    `<button type="button" class="seg-btn" data-control-worktree-policy="${pol}" data-testid="worktree-policy-${pol}" aria-selected="${currentWorktreePolicy === pol}"${disabledAttr}>${esc(worktreePolicyLabels[pol] || pol)}</button>`
  )).join('');

  const verificationPolicyLabels: Record<string, string> = {
    minimal: t('verificationPolicyMinimal'),
    risk_tested: t('verificationPolicyRiskTested'),
    off: t('verificationPolicyOff'),
  };
  const verificationPolicyBtns = VERIFICATION_POLICIES.map((pol) => (
    `<button type="button" class="seg-btn" data-control-verification-policy="${pol}" data-testid="verification-policy-${pol}" aria-selected="${currentVerificationPolicy === pol}"${disabledAttr}>${esc(verificationPolicyLabels[pol] || pol)}</button>`
  )).join('');

  const maxNestingDepthLabels: Record<number, string> = {
    0: t('maxNestingDepth0'),
    1: t('maxNestingDepth1'),
    2: t('maxNestingDepth2'),
    3: t('maxNestingDepth3'),
  };
  const maxNestingDepthBtns = MAX_NESTING_DEPTH_OPTIONS.map((depth) => (
    `<button type="button" class="seg-btn num" data-control-max-nesting-depth="${depth}" data-testid="max-nesting-depth-${depth}" aria-selected="${currentMaxNestingDepth === depth}"${disabledAttr}>${esc(maxNestingDepthLabels[depth] || String(depth))}</button>`
  )).join('');

  const mcpAutoApproveLabels: Record<string, string> = {
    safe: t('mcpAutoApproveSafe'),
    readonly: t('mcpAutoApproveReadonly'),
    off: t('mcpAutoApproveOff'),
  };
  const mcpAutoApproveBtns = MCP_AUTO_APPROVE_MODES.map((modeKey) => (
    `<button type="button" class="seg-btn" data-control-mcp-auto-approve="${modeKey}" data-testid="mcp-auto-approve-${modeKey}" aria-selected="${currentMcpAutoApprove === modeKey}"${disabledAttr}>${esc(mcpAutoApproveLabels[modeKey] || modeKey)}</button>`
  )).join('');
  const mcpAllowCopied = state.copiedKey === 'mcp-allow-rule';

  return [
    renderRolesPane(state, t),
    '  <section class="pane-sec" data-testid="param-priority-sec">',
    `    <h2>${esc(t('collabPolicyTitle'))}</h2>`,
    '    <div class="ctrl-list">',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('verificationPolicyLbl'))}</span>`,
    `        <div class="seg seg-3" role="group" data-testid="verification-policy-group">${verificationPolicyBtns}</div>`,
    `        <p class="ctrl-hint">${esc(t('verificationPolicyHint'))}</p>`,
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('worktreePolicyLbl'))}</span>`,
    `        <div class="seg seg-3" role="group" data-testid="worktree-policy-group">${worktreePolicyBtns}</div>`,
    `        <p class="ctrl-hint">${esc(t('worktreePolicyHint'))}</p>`,
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('maxNestingDepthLbl'))}</span>`,
    `        <div class="seg seg-4" role="group" data-testid="max-nesting-depth-group">${maxNestingDepthBtns}</div>`,
    `        <p class="ctrl-hint">${esc(t('maxNestingDepthHint'))}</p>`,
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('subagentPolicyLbl'))}</span>`,
    `        <div class="seg seg-3" role="group" data-testid="subagent-policy-group">${subagentPolicyBtns}</div>`,
    `        <p class="ctrl-hint">${esc(t('subagentPolicyAutoHint'))}</p>`,
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('browserPolicyLbl'))}</span>`,
    `        <div class="seg seg-3" role="group" data-testid="browser-policy-group">${browserPolicyBtns}</div>`,
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('diagTimeout'))}</span>`,
    `        <div class="seg seg-5" role="group">${timeoutBtns}</div>`,
    state.settingsTimeoutCustomOpen || !isTimeoutPreset
      ? [
          '        <div class="distro-row">',
          `          <input id="settings-timeout-input" class="ctrl-input num" type="number" min="0" step="10" data-testid="settings-timeout-input" value="${esc(timeoutCustomVal)}" placeholder="${esc(t('timeoutCustom'))}"${disabledAttr}>`,
          `          <button type="button" class="btn-xs" data-action="apply-timeout" data-testid="apply-timeout-btn"${disabledAttr}>${esc(t('ctrlApply'))}</button>`,
          '        </div>',
        ].join('\n')
      : '',
    '      </div>',
    '      <div class="ctrl-stack">',
    `        <span class="ctrl-lbl">${esc(t('mcpAutoApproveLbl'))}</span>`,
    `        <div class="seg seg-3" role="group" data-testid="mcp-auto-approve-group">${mcpAutoApproveBtns}</div>`,
    `        <p class="ctrl-hint">${esc(t('mcpAutoApproveHint'))} <code>mcp(agy-hub_mcp/*)</code> <button type="button" class="quiet-btn" data-copy-text="mcp(agy-hub_mcp/*)" data-copy-key="mcp-allow-rule" data-testid="copy-mcp-allow-rule">${esc(mcpAllowCopied ? t('copied') : t('mcpAllowRuleCopy'))}</button></p>`,
    '      </div>',
    '      <div class="ctrl-stack">',
    '        <div class="ctrl-row">',
    `          <span class="ctrl-lbl">${esc(t('sandboxNetworkAccessLbl'))}</span>`,
    `          <button type="button" class="wake-toggle" role="switch" aria-checked="${sandboxNetworkAccess}" data-testid="sandbox-network-access-toggle"${disabledAttr}>`,
    '            <span class="switch-track" aria-hidden="true"></span>',
    '          </button>',
    '        </div>',
    `        <p class="ctrl-hint">${esc(t('sandboxNetworkAccessHint'))}</p>`,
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
    `          <span class="conc-dot ${authOk && issues.length === 0 ? 'is-ok' : 'is-warn'}" aria-hidden="true"></span>`,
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
