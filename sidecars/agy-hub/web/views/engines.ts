import { esc } from '../api.js';
import { localeFor, type Translator } from '../i18n.js';
import { ARROW_UP_RIGHT_SVG, CHEV_LEFT_SVG, CROSS_SVG, GRIP_SVG, OK_CHECK_SVG, REFRESH_SVG } from '../icons.js';
import {
  DSH_SESSION_MODES,
  type AppState,
  type BackendId,
  type CodexAccountEntry,
  type CodexAccountQuotaWindow,
  type DshProviderDraft,
  type DshSessionMode,
  type GatewayProtocol,
  type MaskedGatewayProfile,
  type ProviderTemplateId,
  type RuntimeBackendInfo,
} from '../types.js';

export const PROVIDER_TEMPLATES: Record<ProviderTemplateId, { labelKey: 'dshTplDeepSeek' | 'dshTplAnthropic' | 'dshTplOpenAi' | 'dshTplCustom'; protocol: GatewayProtocol; base_url: string; default_name: string }> = {
  deepseek: {
    labelKey: 'dshTplDeepSeek',
    protocol: 'openai-completions',
    base_url: 'https://api.deepseek.com/v1',
    default_name: 'DeepSeek',
  },
  anthropic: {
    labelKey: 'dshTplAnthropic',
    protocol: 'anthropic-messages',
    base_url: 'https://api.anthropic.com',
    default_name: 'Anthropic',
  },
  'openai-compat': {
    labelKey: 'dshTplOpenAi',
    protocol: 'openai-completions',
    base_url: 'https://api.openai.com/v1',
    default_name: 'OpenAI 兼容服务商',
  },
  custom: {
    labelKey: 'dshTplCustom',
    protocol: 'openai-completions',
    base_url: '',
    default_name: '',
  },
};

function getBackendProgress(backend: BackendId, state: AppState) {
  const byMap = state.runtimesProgressByBackend?.[backend];
  if (byMap && (byMap.active || byMap.stage === 'error' || byMap.updated_at > 0)) {
    return byMap;
  }
  const top = state.runtimesProgress;
  if (top && (top.backend === backend || top.backend === 'all') && (top.active || top.stage === 'error')) {
    return top;
  }
  return null;
}

function formatProgressStageLabel(stage: string, pct: number, t: Translator): string {
  if (stage === 'cleaning') return t('engineStageCleaning');
  if (stage === 'verifying') return t('engineStageVerifying');
  if (stage === 'done') return t('engineStageDone');
  return `${t('engineStageInstalling')}${pct > 0 ? '' : ''}`;
}

function renderEngineProgress(backend: BackendId, state: AppState, t: Translator): string {
  const prog = getBackendProgress(backend, state);
  const donePhase = state.runtimesDonePhaseByBackend?.[backend];
  if (prog?.stage === 'error' && !prog.active) {
    const errTxt = (prog.error || prog.message || '').trim();
    return errTxt
      ? `<div class="eng-prog-err" data-testid="rt-progress-err-${backend}">${esc(errTxt)}</div>`
      : '';
  }
  if (!prog?.active && (donePhase === 'done' || donePhase === 'leaving')) {
    const leaveCls = donePhase === 'leaving' ? ' is-leaving' : '';
    return [
      `<div class="eng-prog-wrap${leaveCls}" data-testid="rt-progress-${backend}">`,
      '  <div class="eng-prog-head">',
      `    <span class="ellipsis">${OK_CHECK_SVG} <span data-eng-prog-label>${esc(t('engineUpdatedDone'))}</span></span>`,
      '    <span class="num" data-eng-prog-pct>100%</span>',
      '  </div>',
      '  <div class="eng-prog-track" data-testid="rt-progress">',
      '    <div class="eng-prog-fill is-done" data-eng-prog-fill style="width:100%"></div>',
      '  </div>',
      '</div>',
    ].join('\n');
  }
  if (!prog || !prog.active) return '';
  const pct = Math.max(4, Math.min(100, Math.round(prog.pct || 0)));
  const stageText = formatProgressStageLabel(prog.stage, pct, t);
  return [
    `<div class="eng-prog-wrap" data-testid="rt-progress-${backend}">`,
    '  <div class="eng-prog-head">',
    `    <span class="ellipsis"><span class="spin" data-eng-prog-icon aria-hidden="true"></span> <span data-eng-prog-label>${esc(stageText)}</span></span>`,
    `    <span class="num" data-eng-prog-pct>${pct}%</span>`,
    '  </div>',
    '  <div class="eng-prog-track" data-testid="rt-progress">',
    `    <div class="eng-prog-fill" data-eng-prog-fill style="width:${pct}%"></div>`,
    '  </div>',
    '</div>',
  ].join('\n');
}

function renderEngineVersionBadge(info: RuntimeBackendInfo | undefined, t: Translator): string {
  if (!info || !info.found) {
    return `<span class="eng-ver is-warn">${esc(t('enginesMissing'))}</span>`;
  }
  if (info.update_available && info.latest_version) {
    return `<span class="eng-ver is-warn num">${esc(`v${info.installed_version || '?'} → v${info.latest_version}`)}</span>`;
  }
  return info.installed_version ? `<span class="eng-ver num">v${esc(info.installed_version)}</span>` : '';
}

function renderDshProviderRow(gw: MaskedGatewayProfile, state: AppState, t: Translator): string {
  const isTesting = state.gatewayTestingId === gw.id;
  const testRes = state.gatewayTestResult && state.gatewayTestResult.gateway_id === gw.id
    ? state.gatewayTestResult
    : null;
  const dotCls = !gw.enabled
    ? ''
    : testRes
      ? (testRes.ok ? 'is-ok' : 'is-err')
      : (gw.has_secret ? 'is-ok' : 'is-warn');

  const models = gw.models && gw.models.length > 0
    ? gw.models
    : (gw.default_model ? [gw.default_model] : []);
  const modelTags = models.length > 0
    ? `<div class="eng-model-tags">${models.map((m) => `<span class="eng-model-tag">${esc(m)}</span>`).join('')}</div>`
    : '';

  const inlineMeta = testRes
    ? (testRes.ok ? `<span class="dsh-latency num">${esc(`${testRes.latency_ms}ms`)}</span>` : `<span class="dsh-err">${esc(testRes.error)}</span>`)
    : (!gw.enabled
      ? `<span class="dsh-latency">${esc(t('hookOff'))}</span>`
      : (!gw.has_secret ? `<span class="dsh-err">${esc(t('authErr'))}</span>` : ''));

  return [
    `<article class="dsh-prov-item" data-testid="dsh-provider-${esc(gw.id)}">`,
    '  <div class="dsh-prov-top">',
    '    <div class="dsh-prov-name">',
    `      <span class="conc-dot ${dotCls}" aria-hidden="true"></span>`,
    `      <span class="ellipsis">${esc(gw.name)}</span>`,
    inlineMeta,
    '    </div>',
    '    <div class="dsh-prov-acts">',
    `      <button type="button" class="quiet-btn" data-action="gw-test" data-gw-id="${esc(gw.id)}" data-testid="gw-test-${esc(gw.id)}"${isTesting ? ' disabled' : ''}>${esc(isTesting ? t('gatewayTestingBtn') : t('gatewayTestBtn'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="dsh-edit-provider" data-gw-id="${esc(gw.id)}" data-testid="gw-edit-${esc(gw.id)}">${esc(t('gatewayEditBtn'))}</button>`,
    `      <button type="button" class="row-del-btn" data-action="gw-delete" data-gw-id="${esc(gw.id)}" data-testid="gw-delete-${esc(gw.id)}" title="${esc(t('gatewayDeleteBtn'))}" aria-label="${esc(t('gatewayDeleteBtn'))}">${CROSS_SVG}</button>`,
    '    </div>',
    '  </div>',
    modelTags,
    '</article>',
  ].filter(Boolean).join('\n');
}

function fmtResetCountdown(resetsAt: number, lang: AppState['lang'], now = Date.now()): string {
  const diffSec = Math.max(0, Math.round((resetsAt - now) / 1000));
  if (diffSec < 60) return lang === 'zh' ? `${diffSec}秒` : `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return lang === 'zh' ? `${mins}分` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return lang === 'zh' ? `${hrs}小时` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return lang === 'zh' ? `${days}天` : `${days}d`;
}

function renderCodexQuotaWindowMini(
  label: string,
  win: CodexAccountQuotaWindow | null,
  lang: AppState['lang'],
  now: number,
): string {
  if (!win) return '';
  const rem = Math.max(0, Math.min(100, Math.round(win.remaining_percent)));
  const fillCls = rem <= 5 ? 'is-err' : rem <= 25 ? 'is-warn' : 'is-ok';
  const resetHint = win.resets_at > now ? fmtResetCountdown(win.resets_at, lang, now) : '';
  return [
    '<div class="codex-acct-bar-row">',
    `  <span class="codex-acct-bar-lbl">${esc(label)}</span>`,
    '  <div class="codex-acct-bar-track">',
    `    <div class="codex-acct-bar-fill ${fillCls}" style="width:${rem}%"></div>`,
    '  </div>',
    `  <span class="codex-acct-bar-pct num">${rem}%${resetHint ? ` · ${esc(resetHint)}` : ''}</span>`,
    '</div>',
  ].join('');
}

function getCodexAccountHealth(acct: CodexAccountEntry, now: number): 'disabled' | 'cooldown' | 'exhausted' | 'healthy' {
  if (!acct.enabled) return 'disabled';
  if (acct.cooldown_until && acct.cooldown_until > now) return 'cooldown';
  const q = acct.last_quota;
  if (q && !q.unlimited && !q.has_credits) {
    const fhExhausted = q.five_hour && q.five_hour.used_percent >= 100 && q.five_hour.resets_at > now;
    const wkExhausted = q.weekly && q.weekly.used_percent >= 100 && q.weekly.resets_at > now;
    if (fhExhausted || wkExhausted) return 'exhausted';
  }
  return 'healthy';
}

function renderCodexAccountRow(
  acct: CodexAccountEntry,
  state: AppState,
  t: Translator,
  now: number,
): string {
  const health = getCodexAccountHealth(acct, now);
  const dotCls = health === 'healthy'
    ? 'is-ok'
    : health === 'cooldown'
      ? 'is-warn'
      : health === 'exhausted'
        ? 'is-err'
        : '';
  const statusText = health === 'disabled'
    ? t('codexAcctDisabled')
    : health === 'cooldown' && acct.cooldown_until
      ? t('codexAcctCooldown', new Date(acct.cooldown_until).toLocaleTimeString(localeFor(state.lang), { hour: '2-digit', minute: '2-digit' }))
      : health === 'exhausted'
        ? t('codexAcctExhausted')
        : '';
  const busy = state.codexAccountsBusyId === acct.id;
  const q = acct.last_quota;
  const barsHtml = q?.unlimited
    ? `<div class="codex-acct-meta-empty">${esc(t('codexAcctUnlimited'))}</div>`
    : q && (q.five_hour || q.weekly)
      ? `<div class="codex-acct-bars">${renderCodexQuotaWindowMini(t('codexAcct5h'), q.five_hour, state.lang, now)}${renderCodexQuotaWindowMini(t('codexAcctWeekly'), q.weekly, state.lang, now)}</div>`
      : `<div class="codex-acct-meta-empty">${esc(t('codexAcctNoQuota'))}</div>`;

  const displayName = acct.label || acct.email || acct.account_id || acct.id;
  const subEmail = acct.email && acct.email !== displayName ? acct.email : '';
  const planBadge = acct.plan_type ? `<span class="eng-ver">${esc(acct.plan_type)}</span>` : '';

  return [
    `<article class="codex-acct-item${acct.enabled ? '' : ' is-disabled'}" draggable="true" data-drag-codex-account="${esc(acct.id)}" data-drop-codex-account="${esc(acct.id)}" data-testid="codex-account-${esc(acct.id)}">`,
    '  <div class="codex-acct-top">',
    '    <div class="codex-acct-id-wrap">',
    `      <span class="lane-grip" aria-hidden="true">${GRIP_SVG}</span>`,
    `      <span class="conc-dot ${dotCls}" aria-hidden="true"></span>`,
    `      <span class="codex-acct-name ellipsis">${esc(displayName)}</span>`,
    planBadge,
    statusText ? `      <span class="codex-acct-status is-${health} num">${esc(statusText)}</span>` : '',
    '    </div>',
    '    <div class="codex-acct-acts">',
    health === 'cooldown'
      ? `      <button type="button" class="quiet-btn" data-action="codex-acct-clear-cooldown" data-account-id="${esc(acct.id)}"${busy ? ' disabled' : ''}>${esc(t('codexAcctClearCooldown'))}</button>`
      : '',
    `      <button type="button" class="wake-toggle" role="switch" aria-checked="${acct.enabled}" data-action="codex-acct-toggle" data-account-id="${esc(acct.id)}" data-testid="codex-acct-toggle-${esc(acct.id)}"${busy ? ' disabled' : ''}><span class="switch-track" aria-hidden="true"></span></button>`,
    `      <button type="button" class="row-del-btn" data-action="codex-acct-delete" data-account-id="${esc(acct.id)}" data-testid="codex-acct-delete-${esc(acct.id)}" title="${esc(t('codexAcctDelete'))}" aria-label="${esc(t('codexAcctDelete'))}"${busy ? ' disabled' : ''}>${CROSS_SVG}</button>`,
    '    </div>',
    '  </div>',
    subEmail || barsHtml
      ? `  <div class="codex-acct-body">${subEmail ? `<div class="codex-acct-email ellipsis">${esc(subEmail)}</div>` : ''}${barsHtml}</div>`
      : '',
    '</article>',
  ].filter(Boolean).join('\n');
}

export function renderEnginesPane(state: AppState, t: Translator): string {
  const overview = state.enginesOverview;
  const codexInfo = overview?.backends?.codex ?? state.runtimes?.codex;
  const dshInfo = overview?.backends?.dsh ?? state.runtimes?.dsh;
  const engineEnabled = overview?.engine_enabled ?? state.doctor?.defaults?.engine_enabled ?? { codex: true, dsh: true };
  const codexProg = getBackendProgress('codex', state);
  const dshProg = getBackendProgress('dsh', state);
  const codexBusy = Boolean(codexProg?.active);
  const dshBusy = Boolean(dshProg?.active);
  const codexDonePhase = state.runtimesDonePhaseByBackend?.codex;
  const dshDonePhase = state.runtimesDonePhaseByBackend?.dsh;
  const codexDone = !codexBusy && (codexDonePhase === 'done' || codexDonePhase === 'leaving');
  const dshDone = !dshBusy && (dshDonePhase === 'done' || dshDonePhase === 'leaving');

  const codexAccounts = [...(state.codexAccounts ?? overview?.codex_accounts ?? [])].sort((a, b) => a.order - b.order);
  const codexStrategy = state.codexAccountsStrategy ?? overview?.codex_accounts_strategy ?? 'sequential';
  const codexDoc = state.doctor?.backends?.codex;
  const codexAuthed = codexAccounts.some((a) => a.enabled) || Boolean(codexDoc?.authenticated);
  const hostLoginAvail = Boolean(overview?.host_codex_login_available);
  const codexLogin = state.codexLogin;
  const codexLoginBusy = Boolean(codexLogin?.active);
  const now = Date.now();
  const dshModelSet = new Set(
    state.gateways
      .filter((g) => g.protocol !== 'native-oauth')
      .flatMap((g) => [g.default_model, ...(g.models || [])])
      .filter(Boolean),
  );
  const overviewCodexModels = (overview?.engine_models || [])
    .filter((slot) => slot.backend === 'codex')
    .map((slot) => slot.model);
  const codexModels = (overviewCodexModels.length > 0
    ? overviewCodexModels
    : (state.doctor?.models_catalog || [])
        .map((m) => m.slug)
        .filter((slug) => slug && !dshModelSet.has(slug))
  ).slice(0, 6);

  const codexActionBtn = !codexInfo?.found || codexBusy
    ? !codexInfo?.found
      ? `<button type="button" class="eng-pill-btn" data-action="rt-install" data-backend="codex" data-testid="rt-install-codex"${codexBusy ? ' disabled' : ''}>${codexBusy ? `<span class="spin" aria-hidden="true"></span> ${esc(t('enginesInstallingBtn'))} <span data-eng-btn-pct="codex">${Math.round(codexProg?.pct || 0)}%</span>` : esc(t('enginesInstallBtn'))}</button>`
      : `<button type="button" class="eng-pill-btn" data-action="rt-upgrade" data-backend="codex" data-testid="rt-upgrade-codex" disabled><span class="spin" aria-hidden="true"></span> ${esc(t('enginesUpdatingBtn'))} <span data-eng-btn-pct="codex">${Math.round(codexProg?.pct || 0)}%</span></button>`
    : codexDone
      ? `<span class="eng-done-pill${codexDonePhase === 'leaving' ? ' is-leaving' : ''}" data-testid="rt-done-codex">${OK_CHECK_SVG} ${esc(t('engineUpdatedDone'))}</span>`
      : codexInfo.update_available
        ? `<button type="button" class="eng-pill-btn" data-action="rt-upgrade" data-backend="codex" data-testid="rt-upgrade-codex">${esc(t('enginesUpdateBtn'))}</button>`
        : '';

  const dshActionBtn = !dshInfo?.found || dshBusy
    ? !dshInfo?.found
      ? `<button type="button" class="eng-pill-btn" data-action="rt-install" data-backend="dsh" data-testid="rt-install-dsh"${dshBusy ? ' disabled' : ''}>${dshBusy ? `<span class="spin" aria-hidden="true"></span> ${esc(t('enginesInstallingBtn'))} <span data-eng-btn-pct="dsh">${Math.round(dshProg?.pct || 0)}%</span>` : esc(t('enginesInstallBtn'))}</button>`
      : `<button type="button" class="eng-pill-btn" data-action="rt-upgrade" data-backend="dsh" data-testid="rt-upgrade-dsh" disabled><span class="spin" aria-hidden="true"></span> ${esc(t('enginesUpdatingBtn'))} <span data-eng-btn-pct="dsh">${Math.round(dshProg?.pct || 0)}%</span></button>`
    : dshDone
      ? `<span class="eng-done-pill${dshDonePhase === 'leaving' ? ' is-leaving' : ''}" data-testid="rt-done-dsh">${OK_CHECK_SVG} ${esc(t('engineUpdatedDone'))}</span>`
      : dshInfo.update_available
        ? `<button type="button" class="eng-pill-btn" data-action="rt-upgrade" data-backend="dsh" data-testid="rt-upgrade-dsh">${esc(t('enginesUpdateBtn'))}</button>`
        : '';

  const dshProviders = state.gateways.filter((g) => g.protocol !== 'native-oauth');
  const dshListHtml = dshProviders.length > 0
    ? dshProviders.map((gw) => renderDshProviderRow(gw, state, t)).join('\n')
    : `<p class="meta" style="padding:8px 0;">${esc(t('dshNoProviders'))}</p>`;

  const rawDshMode = overview?.dsh_session_mode ?? state.doctor?.defaults?.dsh_session_mode;
  const dshMode: DshSessionMode = rawDshMode === 'standard' || rawDshMode === 'ptc' ? rawDshMode : 'compact';
  const dshModeMeta: Record<DshSessionMode, { labelKey: 'dshModeCompact' | 'dshModeStandard' | 'dshModePtc'; descKey: 'dshModeCompactDesc' | 'dshModeStandardDesc' | 'dshModePtcDesc' }> = {
    compact: { labelKey: 'dshModeCompact', descKey: 'dshModeCompactDesc' },
    standard: { labelKey: 'dshModeStandard', descKey: 'dshModeStandardDesc' },
    ptc: { labelKey: 'dshModePtc', descKey: 'dshModePtcDesc' },
  };
  const dshModeBtnsHtml = DSH_SESSION_MODES.map((m) => (
    `<button type="button" class="seg-btn" data-action="set-dsh-session-mode" data-mode="${m}" data-testid="dsh-mode-${m}" aria-selected="${dshMode === m}">${esc(t(dshModeMeta[m].labelKey))}</button>`
  )).join('');
  const dshModeDesc = t(dshModeMeta[dshMode].descKey);

  const noticeText = state.enginesNote || state.runtimesNote;
  const noticeErr = state.enginesNote ? state.enginesNoteErr : state.runtimesNoteErr;
  const noteHtml = noticeText
    ? `<p class="${noticeErr ? 'error' : 'ctrl-note'}" style="padding:8px 14px 0;margin:0;" data-testid="engines-note">${esc(noticeText)}</p>`
    : '';

  const codexAcctActs = codexAuthed
    ? [
        codexInfo?.found
          ? `<button type="button" class="quiet-btn" data-action="codex-login" data-mode="browser" data-testid="codex-login-btn"${codexLoginBusy ? ' disabled' : ''}>${esc(codexAccounts.length > 0 ? t('codexAddAccountBtn') : t('codexSwitchAccountBtn'))}</button>`
          : '',
        codexInfo?.found
          ? `<button type="button" class="quiet-btn" data-action="codex-login" data-mode="device" data-testid="codex-device-login-btn"${codexLoginBusy ? ' disabled' : ''}>${esc(t('codexDeviceLoginBtn'))}</button>`
          : '',
        hostLoginAvail
          ? `<button type="button" class="quiet-btn" data-action="import-codex-login" data-testid="import-codex-login-btn"${state.codexImporting ? ' disabled' : ''}>${esc(state.codexImporting ? t('codexImportingBtn') : t('codexImportLoginBtn'))}</button>`
          : '',
        `<button type="button" class="quiet-btn" data-action="codex-toggle-import-json" data-testid="codex-import-json-btn">${esc(t('codexImportJsonBtn'))}</button>`,
        codexAccounts.length > 0
          ? `<button type="button" class="quiet-btn" data-action="codex-refresh-accounts" data-testid="codex-refresh-accounts-btn"${state.codexAccountsRefreshing ? ' disabled' : ''}>${REFRESH_SVG}<span>${esc(t('codexRefreshQuotaBtn'))}</span></button>`
          : '',
      ].filter(Boolean).join('')
    : [
        codexInfo?.found
          ? `<button type="button" class="btn-xs btn-primary" data-action="codex-login" data-mode="browser" data-testid="codex-login-btn"${codexLoginBusy ? ' disabled' : ''}>${esc(t('codexLoginBtn'))}</button>`
          : '',
        codexInfo?.found
          ? `<button type="button" class="quiet-btn" data-action="codex-login" data-mode="device" data-testid="codex-device-login-btn"${codexLoginBusy ? ' disabled' : ''}>${esc(t('codexDeviceLoginBtn'))}</button>`
          : '',
        hostLoginAvail
          ? `<button type="button" class="quiet-btn" data-action="import-codex-login" data-testid="import-codex-login-btn"${state.codexImporting ? ' disabled' : ''}>${esc(state.codexImporting ? t('codexImportingBtn') : t('codexImportLoginBtn'))}</button>`
          : '',
        `<button type="button" class="quiet-btn" data-action="codex-toggle-import-json" data-testid="codex-import-json-btn">${esc(t('codexImportJsonBtn'))}</button>`,
      ].filter(Boolean).join('');

  const importJsonBoxHtml = state.codexImportJsonOpen
    ? [
        '<form id="codex-import-json-form" class="codex-import-box" data-testid="codex-import-json-form">',
        `  <input id="codex-import-json-label" type="text" class="ctrl-input" value="${esc(state.codexImportJsonLabel || '')}" placeholder="${esc(t('codexImportJsonLabelPh'))}">`,
        `  <textarea id="codex-import-json-text" class="ctrl-input mono" rows="4" required placeholder="${esc(t('codexImportJsonPh'))}" data-testid="codex-import-json-text">${esc(state.codexImportJsonText || '')}</textarea>`,
        '  <div class="codex-import-acts">',
        `    <button type="button" class="quiet-btn" data-action="codex-toggle-import-json">${esc(t('codexLoginCancel'))}</button>`,
        `    <button type="submit" class="btn-xs btn-primary" data-testid="codex-import-json-submit"${state.codexImporting ? ' disabled' : ''}>${esc(state.codexImporting ? t('codexImportingBtn') : t('codexImportJsonSubmit'))}</button>`,
        '  </div>',
        '</form>',
      ].join('\n')
    : '';

  const codexStrategyDescKey = codexStrategy === 'most_remaining'
    ? 'codexStrategyRemainingDesc'
    : codexStrategy === 'expiring_soon'
      ? 'codexStrategyExpiringDesc'
      : 'codexStrategySeqDesc';
  const codexStrategyBarHtml = codexAccounts.length > 0
    ? [
        '<div class="codex-pool-row" data-testid="codex-pool-bar">',
        '  <div class="codex-pool-bar">',
        `    <span class="codex-pool-lbl">${esc(t('codexStrategyLbl'))}</span>`,
        '    <div class="seg seg-3 codex-strategy-seg" role="group">',
        `      <button type="button" class="seg-btn" data-action="codex-strategy" data-strategy="sequential" data-testid="codex-strategy-sequential" aria-selected="${codexStrategy === 'sequential'}">${esc(t('codexStrategySeq'))}</button>`,
        `      <button type="button" class="seg-btn" data-action="codex-strategy" data-strategy="most_remaining" data-testid="codex-strategy-most_remaining" aria-selected="${codexStrategy === 'most_remaining'}">${esc(t('codexStrategyRemaining'))}</button>`,
        `      <button type="button" class="seg-btn" data-action="codex-strategy" data-strategy="expiring_soon" data-testid="codex-strategy-expiring_soon" aria-selected="${codexStrategy === 'expiring_soon'}">${esc(t('codexStrategyExpiring'))}</button>`,
        '    </div>',
        '  </div>',
        `  <p class="dsh-mode-desc" data-testid="codex-strategy-desc">${esc(t(codexStrategyDescKey))}</p>`,
        '</div>',
      ].join('\n')
    : '';

  const codexPoolListHtml = codexAccounts.length > 0
    ? `<div class="dsh-nested codex-acct-nested" data-testid="codex-accounts-list">${codexAccounts.map((acct) => renderCodexAccountRow(acct, state, t, now)).join('\n')}</div>`
    : '';

  const codexLoginBoxHtml = codexLogin && (codexLogin.active || codexLogin.status === 'error')
    ? [
        `<div class="codex-login-box${codexLogin.status === 'error' ? ' is-err' : ''}" data-testid="codex-login-box">`,
        '  <div class="codex-login-top">',
        `    <span class="ellipsis">${codexLogin.active ? '<span class="spin" aria-hidden="true"></span> ' : ''}${esc(codexLogin.status === 'error' ? (codexLogin.error || codexLogin.message) : (codexLogin.message || t('codexLoginPending')))}</span>`,
        codexLogin.active
          ? `    <button type="button" class="quiet-btn" data-action="codex-login-cancel">${esc(t('codexLoginCancel'))}</button>`
          : '',
        '  </div>',
        codexLogin.code
          ? `<div class="codex-login-code-row"><span class="dim">${esc(t('codexLoginDeviceHint'))}</span><code class="codex-login-code num" data-copy-text="${esc(codexLogin.code)}">${esc(codexLogin.code)}</code></div>`
          : '',
        codexLogin.url
          ? `<div class="codex-login-url-row"><a class="inline-link-btn" href="${esc(codexLogin.url)}" target="_blank" rel="noopener noreferrer"><span>${esc(t('codexLoginOpenUrl'))}</span>${ARROW_UP_RIGHT_SVG}</a></div>`
          : '',
        '</div>',
      ].filter(Boolean).join('\n')
    : '';

  return [
    '<div class="hub-pane-wrap" data-testid="engines-pane-wrap">',
    noteHtml,
    // Engine 1: Codex
    '  <section class="eng-sec" data-testid="rt-card-codex">',
    '    <div class="eng-head">',
    '      <div class="eng-title-wrap">',
    `        <span class="conc-dot ${codexInfo?.found && engineEnabled.codex !== false ? 'is-ok' : 'is-warn'}"></span>`,
    '        <span class="eng-name">Codex</span>',
    `        ${renderEngineVersionBadge(codexInfo, t)}`,
    '      </div>',
    '      <div class="eng-actions">',
    codexActionBtn,
    `        <button type="button" class="wake-toggle" role="switch" aria-checked="${engineEnabled.codex !== false}" data-action="toggle-engine" data-backend="codex" data-testid="toggle-engine-codex">`,
    '          <span class="switch-track" aria-hidden="true"></span>',
    '        </button>',
    '      </div>',
    '    </div>',
    renderEngineProgress('codex', state, t),
    '    <div class="eng-acct-row">',
    `      <span>${esc(codexAccounts.length > 0 ? `${t('codexPoolTitle')} (${codexAccounts.length})` : (codexAuthed ? t('codexAccountSignedIn') : t('codexAccountSignedOut')))}</span>`,
    `      <div class="codex-acct-acts">${codexAcctActs}</div>`,
    '    </div>',
    codexLoginBoxHtml,
    importJsonBoxHtml,
    codexStrategyBarHtml,
    codexPoolListHtml,
    codexModels.length > 0
      ? `<div class="eng-model-tags">${codexModels.map((m) => `<span class="eng-model-tag">${esc(m)}</span>`).join('')}</div>`
      : '',
    '  </section>',
    // Engine 2: DSH + Nested Providers
    '  <section class="eng-sec" style="border-bottom:0;" data-testid="rt-card-dsh">',
    '    <div class="eng-head">',
    '      <div class="eng-title-wrap">',
    `        <span class="conc-dot ${dshInfo?.found && engineEnabled.dsh !== false ? 'is-ok' : 'is-warn'}"></span>`,
    '        <span class="eng-name">DSH</span>',
    `        ${renderEngineVersionBadge(dshInfo, t)}`,
    '      </div>',
    '      <div class="eng-actions">',
    dshActionBtn,
    `        <button type="button" class="wake-toggle" role="switch" aria-checked="${engineEnabled.dsh !== false}" data-action="toggle-engine" data-backend="dsh" data-testid="toggle-engine-dsh">`,
    '          <span class="switch-track" aria-hidden="true"></span>',
    '        </button>',
    '      </div>',
    '    </div>',
    renderEngineProgress('dsh', state, t),
    '    <div class="dsh-mode-row" data-testid="dsh-session-mode-row">',
    '      <div class="dsh-mode-top">',
    `        <span class="dsh-mode-lbl">${esc(t('dshSessionModeLbl'))}</span>`,
    `        <div class="seg seg-3 dsh-mode-seg" role="group" aria-label="${esc(t('dshSessionModeLbl'))}">${dshModeBtnsHtml}</div>`,
    '      </div>',
    `      <p class="dsh-mode-desc" data-testid="dsh-session-mode-desc">${esc(dshModeDesc)}</p>`,
    '    </div>',
    '    <div class="dsh-sub-head">',
    `      <span>${esc(t('dshProvidersTitle'))} <span class="num">(${dshProviders.length})</span></span>`,
    `      <button type="button" class="btn-xs" data-action="dsh-add-provider" data-testid="gw-add-btn">${esc(t('dshAddProviderBtn'))}</button>`,
    '    </div>',
    `    <div class="dsh-nested" data-testid="gateways-section">${dshListHtml}</div>`,
    '  </section>',
    '</div>',
  ].filter(Boolean).join('\n');
}

export function renderDshProviderDrilldown(draft: DshProviderDraft, state: AppState, t: Translator): string {
  const tplBtns = (['deepseek', 'anthropic', 'openai-compat', 'custom'] as ProviderTemplateId[]).map((tplId) => {
    const tpl = PROVIDER_TEMPLATES[tplId];
    return `<button type="button" class="tpl-chip" data-action="dsh-tpl" data-tpl="${tplId}" aria-pressed="${draft.template === tplId}">${esc(t(tpl.labelKey))}</button>`;
  }).join('');

  const protocolOptions: Array<{ id: GatewayProtocol; label: string }> = [
    { id: 'openai-completions', label: 'OpenAI Chat Completions (/v1/models)' },
    { id: 'anthropic-messages', label: 'Anthropic Messages (/v1/models)' },
    { id: 'openai-responses', label: 'OpenAI Responses (/v1/models)' },
  ];
  const protocolSelectHtml = protocolOptions.map((opt) => (
    `<option value="${esc(opt.id)}"${draft.protocol === opt.id ? ' selected' : ''}>${esc(opt.label)}</option>`
  )).join('');

  const allModels = [...new Set([...draft.discovered_models, ...draft.selected_models])];
  const modelsHtml = allModels.map((m) => {
    const checked = draft.selected_models.includes(m);
    return [
      `<label class="model-check-row${checked ? ' is-checked' : ''}">`,
      '  <span class="model-check-left">',
      `    <input type="checkbox" data-dsh-model-check="${esc(m)}" ${checked ? 'checked' : ''}>`,
      `    <span>${esc(m)}</span>`,
      '  </span>',
      '</label>',
    ].join('\n');
  }).join('\n');

  const probeMsgHtml = draft.probe_busy
    ? `<span class="probe-status dim num"><span class="spin" aria-hidden="true"></span> ${esc(t('dshProbingBtn'))}</span>`
    : draft.probe_ok === true
      ? `<span class="probe-status is-ok num">${esc(t('dshProbeOk', draft.probe_latency_ms ?? 0, draft.discovered_models.length))}</span>`
      : draft.probe_ok === false
        ? `<span class="probe-status is-err">${esc(t('dshProbeFail', draft.probe_error))}</span>`
        : '';

  const saveBusy = Boolean(state.gatewayNote === t('dshSavingBtn'));

  return [
    '<form id="dsh-provider-form" class="drill-wrap" data-testid="dsh-provider-drilldown">',
    '  <header class="drill-nav">',
    `    <button type="button" class="icon-btn drill-back" data-action="dsh-provider-back" data-testid="dsh-provider-back" aria-label="${esc(t('dshProviderBackLabel'))}" title="${esc(t('dshProviderBackLabel'))}">${CHEV_LEFT_SVG}</button>`,
    `    <span class="drill-title ellipsis">${esc(draft.isNew ? t('dshProviderAddTitle') : t('dshProviderEditTitle'))}</span>`,
    '  </header>',
    `  <div class="drill-owner-note">${esc(t('dshProviderOwnerNote'))}</div>`,
    '  <div class="drill-body">',
    '    <section class="drill-step">',
    `      <div class="drill-step-head"><span><span class="drill-step-idx">01</span>${esc(t('dshStep1Title'))}</span></div>`,
    `      <div class="tpl-grid">${tplBtns}</div>`,
    '      <div class="drill-field" style="margin-top:8px;">',
    `        <label class="drill-field-lbl" for="dsh-prov-protocol"><span>${esc(t('dshProtocolLbl'))}</span></label>`,
    `        <select id="dsh-prov-protocol" class="ctrl-select" data-action="dsh-protocol" data-testid="dsh-protocol-select">${protocolSelectHtml}</select>`,
    '      </div>',
    '    </section>',
    '    <section class="drill-step">',
    `      <div class="drill-step-head"><span><span class="drill-step-idx">02</span>${esc(t('dshStep2Title'))}</span></div>`,
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-prov-name"><span>${esc(t('dshProvNameLbl'))}</span></label>`,
    `        <input id="dsh-prov-name" type="text" class="ctrl-input" required value="${esc(draft.name)}" data-dsh-field="name" data-testid="gw-edit-name" placeholder="DeepSeek">`,
    '      </div>',
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-prov-url"><span>${esc(t('dshProvUrlLbl'))}</span></label>`,
    `        <input id="dsh-prov-url" type="url" class="ctrl-input mono" required value="${esc(draft.base_url)}" data-dsh-field="base_url" data-testid="gw-edit-url" placeholder="https://api.deepseek.com/v1">`,
    '      </div>',
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-prov-key"><span>${esc(t('dshProvKeyLbl'))}</span></label>`,
    `        <input id="dsh-prov-key" type="password" class="ctrl-input mono" autocomplete="off" value="${esc(draft.api_key)}" data-dsh-field="api_key" data-testid="gw-edit-secret" placeholder="${esc(draft.secret_masked || 'sk-...')}">`,
    '      </div>',
    '      <label class="drill-check-row" style="margin-top:8px;">',
    `        <input type="checkbox" data-dsh-field="deepseek_official" data-testid="dsh-official-check" ${draft.deepseek_official ? 'checked' : ''}>`,
    `        <span>${esc(t('dshOfficialSearchLbl'))}</span>`,
    '      </label>',
    '      <div class="probe-row">',
    probeMsgHtml || `        <span class="meta">${esc(t('dshAutoDiscoverHint'))}</span>`,
    `        <button type="button" class="quiet-btn" data-action="dsh-probe-provider" data-testid="dsh-probe-btn"${draft.probe_busy ? ' disabled' : ''}>${REFRESH_SVG}<span>${esc(draft.probe_busy ? t('dshProbingBtn') : t('dshProbeBtn'))}</span></button>`,
    '      </div>',
    '    </section>',
    '    <section class="drill-step">',
    '      <div class="drill-step-head">',
    `        <span><span class="drill-step-idx">03</span>${esc(t('dshStep3Title'))}</span>`,
    allModels.length > 0
      ? `        <span class="hub-head-actions"><button type="button" class="quiet-btn" data-action="dsh-select-all-models">${esc(t('dshSelectAllBtn'))}</button><button type="button" class="quiet-btn" data-action="dsh-clear-models">${esc(t('dshClearModelsBtn'))}</button></span>`
      : '',
    '      </div>',
    allModels.length > 0
      ? `<div class="model-check-list" data-testid="dsh-model-check-list">${modelsHtml}</div>`
      : '',
    '      <details class="dsh-manual-fallback" style="margin-top:8px;">',
    `        <summary>${esc(t('dshManualSummary'))}</summary>`,
    '        <div class="distro-row" style="margin-top:6px;">',
    `          <input id="dsh-manual-model" type="text" class="ctrl-input mono" value="${esc(draft.manual_model_input)}" data-dsh-field="manual_model_input" data-testid="dsh-manual-model-input" placeholder="${esc(t('dshManualModelPh'))}">`,
    `          <button type="button" class="btn-xs" data-action="dsh-add-manual-model" data-testid="dsh-manual-model-add">${esc(t('dshManualModelBtn'))}</button>`,
    '        </div>',
    '      </details>',
    '    </section>',
    state.gatewayNote && state.gatewayNoteErr
      ? `<p class="error" style="padding:0 14px 10px;" data-testid="gw-note">${esc(state.gatewayNote)}</p>`
      : '',
    '  </div>',
    '  <footer class="drill-foot">',
    `    <span class="drill-foot-note num">${esc(t('dshSelectedCount', draft.selected_models.length))}</span>`,
    `    <button type="submit" class="btn-xs btn-primary" data-testid="gw-edit-save"${saveBusy ? ' disabled' : ''}>${esc(saveBusy ? t('dshSavingBtn') : t('dshSaveProviderBtn'))}</button>`,
    '  </footer>',
    '</form>',
  ].filter(Boolean).join('\n');
}
