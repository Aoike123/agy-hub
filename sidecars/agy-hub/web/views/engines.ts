import { esc } from '../api.js';
import { localeFor, type Translator } from '../i18n.js';
import { ARROW_UP_RIGHT_SVG, CHEV_LEFT_SVG, CROSS_SVG, GRIP_SVG, OK_CHECK_SVG, REFRESH_SVG, SEARCH_SVG } from '../icons.js';
import {
  DSH_POOL_STRATEGIES,
  DSH_SESSION_MODES,
  type AppState,
  type BackendId,
  type CodexAccountEntry,
  type CodexAccountQuotaWindow,
  type DshPoolDraft,
  type DshPoolStrategy,
  type DshProviderDraft,
  type DshSessionMode,
  type GatewayProtocol,
  type MaskedGatewayProfile,
  type ProviderTemplateId,
  type RuntimeBackendInfo,
  type UnifiedDshModel,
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

function renderDshQuotaWindowMini(
  label: string,
  win: { used_percent: number; remaining_percent: number; resets_at?: number | null } | null | undefined,
  lang: AppState['lang'],
  now: number,
): string {
  if (!win) return '';
  const rem = Math.max(0, Math.min(100, Math.round(Number(win.remaining_percent) || 0)));
  const fillCls = rem <= 5 ? 'is-err' : rem <= 25 ? 'is-warn' : 'is-ok';
  const resetsAt = Number(win.resets_at || 0);
  const resetHint = resetsAt > now ? fmtResetCountdown(resetsAt, lang, now) : '';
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

function getDshGatewayQuotaKind(gw: MaskedGatewayProfile): 'opencode-go' | 'deepseek-official' | 'custom' | 'generic' {
  const q = gw.last_quota;
  if (q?.provider_kind) return q.provider_kind;
  if (gw.quota_url?.trim()) return 'custom';
  const url = (() => {
    try {
      return new URL(gw.base_url);
    } catch {
      return null;
    }
  })();
  if (url?.hostname === 'opencode.ai' && /^\/(inference|zen)\/go(?:\/|$)/.test(url.pathname)) return 'opencode-go';
  if (gw.deepseek_official || url?.hostname === 'api.deepseek.com') return 'deepseek-official';
  return 'generic';
}

function renderDshGatewayQuotaBody(gw: MaskedGatewayProfile, state: AppState, t: Translator, now: number): string {
  const q = gw.last_quota;
  if (!q) return '';
  const lang = state.lang || 'en';
  const kind = getDshGatewayQuotaKind(gw);
  const parts: string[] = [];

  if (kind === 'opencode-go' && (q.rolling || q.weekly || q.monthly)) {
    const bars = [
      renderDshQuotaWindowMini(t('dshPoolQuota5h'), q.rolling, lang, now),
      renderDshQuotaWindowMini(t('dshPoolQuotaWeekly'), q.weekly, lang, now),
      renderDshQuotaWindowMini(t('dshPoolQuotaMonthly'), q.monthly, lang, now),
    ].filter(Boolean).join('');
    if (bars) parts.push(`<div class="codex-acct-bars">${bars}</div>`);
  }

  if (kind === 'custom' && Array.isArray(q.windows) && q.windows.length > 0) {
    const bars = q.windows
      .map((w) => renderDshQuotaWindowMini(w.label, w, lang, now))
      .filter(Boolean)
      .join('');
    if (bars) parts.push(`<div class="codex-acct-bars">${bars}</div>`);
  }

  const badges: string[] = [];
  if (Array.isArray(q.balances) && q.balances.length > 0) {
    for (const b of q.balances) {
      const amount = String(b.total_balance ?? '').trim();
      if (!amount) continue;
      const currency = String(b.currency ?? '').trim();
      badges.push(
        `<span class="dsh-pool-badge is-balance num">${esc(`${t('dshPoolBalance')} ${amount}${currency ? ` ${currency}` : ''}`)}</span>`,
      );
    }
  }
  if (q.summary_text) {
    badges.push(`<span class="dsh-pool-badge">${esc(q.summary_text)}</span>`);
  }
  if (badges.length > 0) parts.push(`<div class="dsh-pool-badges">${badges.join('')}</div>`);

  if (parts.length === 0) {
    // `generic` providers (e.g. WorkBuddy without quota_url) intentionally show nothing;
    // a balance/summary is never accompanied by a "not synced" placeholder.
    if (q.error) parts.push(`<div class="dsh-pool-badges"><span class="dsh-pool-badge is-err" title="${esc(q.error)}">${esc(t('dshPoolQuotaError'))}</span></div>`);
    else if (kind !== 'generic') parts.push(`<div class="codex-acct-meta-empty">${esc(t('dshPoolNoQuota'))}</div>`);
  }

  return parts.join('');
}

function renderDshProviderRow(gw: MaskedGatewayProfile, state: AppState, t: Translator, now: number): string {
  const isTesting = state.gatewayTestingId === gw.id;
  const testRes = state.gatewayTestResult && state.gatewayTestResult.gateway_id === gw.id
    ? state.gatewayTestResult
    : null;
  const enabled = Boolean(gw.enabled);
  const q = gw.last_quota;
  const kind = getDshGatewayQuotaKind(gw);
  const inCooldown = Boolean(gw.cooldown_until && gw.cooldown_until > now);
  const authInvalid = Boolean(gw.auth_invalid_at);
  const exhausted = q?.provider_kind === 'deepseek-official' || q?.provider_kind === 'custom'
    ? q.is_available === false
    : (q?.provider_kind === 'opencode-go'
      ? [q.rolling, q.weekly, q.monthly].some((w) => w && w.resets_at > now && (w.used_percent >= 100 || w.remaining_percent <= 0))
      : false);

  const dotCls = !enabled
    ? ''
    : authInvalid || exhausted
      ? 'is-err'
      : inCooldown
        ? 'is-warn'
        : testRes
          ? (testRes.ok ? 'is-ok' : 'is-err')
          : (gw.has_secret ? 'is-ok' : 'is-warn');

  const occupancy = state.dshGatewayOccupancy || {};
  const inFlight = Number(occupancy[gw.id] || 0);
  const maxConc = Number(gw.max_concurrency || 0);
  const concBadge = (maxConc > 0 || inFlight > 0)
    ? `<span class="dsh-pool-conc num${maxConc > 0 && inFlight >= maxConc ? ' is-full' : inFlight > 0 ? ' is-busy' : ''}" title="${esc(t('dshGwMaxConcurrencyLbl'))}">${esc(maxConc > 0 ? `${inFlight}/${maxConc}` : `${inFlight}/∞`)}</span>`
    : '';

  const peakBadge = state.dshPoolIsPeak2x && (kind === 'opencode-go' || kind === 'deepseek-official' || /workbuddy/i.test(`${gw.name} ${gw.base_url}`))
    ? `<span class="dsh-pool-badge is-peak" data-testid="dsh-gw-peak-${esc(gw.id)}">${esc(t('dshPoolPeakBadge'))}</span>`
    : '';

  let statusBadge = '';
  let recoverBtn = '';
  if (authInvalid) {
    statusBadge = `<span class="codex-acct-status is-exhausted" title="${esc(gw.auth_invalid_reason || '')}">${esc(t('dshPoolAuthInvalid'))}</span>`;
    recoverBtn = `<button type="button" class="quiet-btn" data-action="dsh-gw-health-clear" data-gw-id="${esc(gw.id)}" data-clear="auth">${esc(t('dshPoolRecoverBtn'))}</button>`;
  } else if (inCooldown && gw.cooldown_until) {
    statusBadge = `<span class="codex-acct-status is-cooldown num" title="${esc(gw.cooldown_reason || '')}">${esc(t('dshPoolCooldown', new Date(gw.cooldown_until).toLocaleTimeString(localeFor(state.lang || 'en'), { hour: '2-digit', minute: '2-digit' })))}</span>`;
    recoverBtn = `<button type="button" class="quiet-btn" data-action="dsh-gw-health-clear" data-gw-id="${esc(gw.id)}" data-clear="cooldown">${esc(t('dshPoolRecoverBtn'))}</button>`;
  } else if (exhausted) {
    statusBadge = `<span class="codex-acct-status is-exhausted">${esc(t('dshPoolExhausted'))}</span>`;
  } else if (!enabled) {
    statusBadge = `<span class="codex-acct-status">${esc(t('hookOff'))}</span>`;
  } else if (!gw.has_secret) {
    statusBadge = `<span class="dsh-err">${esc(t('authErr'))}</span>`;
  }

  const testMeta = testRes
    ? (testRes.ok ? `<span class="dsh-latency num">${esc(`${testRes.latency_ms}ms`)}</span>` : `<span class="dsh-err">${esc(testRes.error)}</span>`)
    : '';

  const models = gw.models && gw.models.length > 0
    ? gw.models
    : (gw.default_model ? [gw.default_model] : []);
  const modelTags = models.length > 0
    ? `<div class="eng-model-tags">${models.map((m) => `<span class="eng-model-tag">${esc(m)}</span>`).join('')}</div>`
    : '';

  const quotaBody = renderDshGatewayQuotaBody(gw, state, t, now);

  return [
    `<article class="codex-acct-item dsh-pool-member dsh-prov-item${enabled ? '' : ' is-disabled'}" draggable="true" data-drag-dsh-gateway="${esc(gw.id)}" data-drop-dsh-gateway="${esc(gw.id)}" data-testid="dsh-provider-${esc(gw.id)}">`,
    '  <div class="codex-acct-top">',
    '    <div class="codex-acct-id-wrap">',
    `      <span class="lane-grip" aria-hidden="true">${GRIP_SVG}</span>`,
    `      <span class="conc-dot ${dotCls}" aria-hidden="true"></span>`,
    `      <span class="codex-acct-name ellipsis">${esc(gw.name)}</span>`,
    concBadge,
    peakBadge,
    statusBadge,
    testMeta,
    '    </div>',
    '    <div class="codex-acct-acts">',
    recoverBtn,
    `      <button type="button" class="quiet-btn" data-action="gw-test" data-gw-id="${esc(gw.id)}" data-testid="gw-test-${esc(gw.id)}"${isTesting ? ' disabled' : ''}>${esc(isTesting ? t('gatewayTestingBtn') : t('gatewayTestBtn'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="dsh-edit-provider" data-gw-id="${esc(gw.id)}" data-testid="gw-edit-${esc(gw.id)}">${esc(t('gatewayEditBtn'))}</button>`,
    `      <button type="button" class="wake-toggle" role="switch" aria-checked="${enabled}" aria-label="${esc(gw.name)}" data-action="dsh-gw-toggle" data-gw-id="${esc(gw.id)}" data-testid="dsh-gw-toggle-${esc(gw.id)}"><span class="switch-track" aria-hidden="true"></span></button>`,
    `      <button type="button" class="row-del-btn" data-action="gw-delete" data-gw-id="${esc(gw.id)}" data-testid="gw-delete-${esc(gw.id)}" title="${esc(t('gatewayDeleteBtn'))}" aria-label="${esc(t('gatewayDeleteBtn'))}">${CROSS_SVG}</button>`,
    '    </div>',
    '  </div>',
    quotaBody ? `  <div class="codex-acct-body">${quotaBody}</div>` : '',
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

  const dshProviders = sortedDshProviders(state);
  const dshListHtml = dshProviders.length > 0
    ? dshProviders.map((gw) => renderDshProviderRow(gw, state, t, now)).join('\n')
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
      ? `<div class="codex-model-strip${codexAccounts.length > 0 ? ' is-indented' : ''}">${codexModels.map((m) => `<span class="eng-model-tag">${esc(m)}</span>`).join('')}</div>`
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
    renderDshProviderPoolSection(state, t, now),
    '  </section>',
    '</div>',
  ].filter(Boolean).join('\n');
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let pos = 0;
  for (let i = 0; i < haystack.length && pos < needle.length; i += 1) {
    if (haystack[i] === needle[pos]) pos += 1;
  }
  return pos === needle.length;
}

function modelSearchTokens(rawQuery: string): string[] {
  const query = String(rawQuery || '').trim().toLowerCase();
  return query ? query.split(/\s+/).filter(Boolean) : [];
}

function tokenMatchesModel(token: string, modelId: string): boolean {
  return modelId.includes(token) || isOrderedSubsequence(token, modelId);
}

export function matchesModelFuzzy(modelId: string, rawQuery: string): boolean {
  const tokens = modelSearchTokens(rawQuery);
  if (tokens.length === 0) return true;
  const haystack = String(modelId || '').toLowerCase();
  return tokens.every((token) => tokenMatchesModel(token, haystack));
}

export function filterDshDraftModels(models: string[], rawQuery: string): string[] {
  const tokens = modelSearchTokens(rawQuery);
  if (tokens.length === 0) return [...models];
  const literal: string[] = [];
  const fuzzy: string[] = [];
  for (const model of models) {
    const haystack = String(model || '').toLowerCase();
    if (tokens.every((token) => haystack.includes(token))) {
      literal.push(model);
    } else if (tokens.every((token) => tokenMatchesModel(token, haystack))) {
      fuzzy.push(model);
    }
  }
  return [...literal, ...fuzzy];
}

export function renderDshModelCheckListHtml(draft: DshProviderDraft, t: Translator): string {
  const allModels = [...new Set([...draft.discovered_models, ...draft.selected_models])];
  const visibleModels = filterDshDraftModels(allModels, draft.model_search || '');
  if (visibleModels.length === 0) {
    return `<p class="meta model-search-empty" data-testid="dsh-model-search-empty">${esc(t('dshModelSearchEmpty', (draft.model_search || '').trim()))}</p>`;
  }
  return visibleModels.map((m) => {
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
}

export function renderDshModelSearchMetaHtml(draft: DshProviderDraft, t: Translator): string {
  const allModels = [...new Set([...draft.discovered_models, ...draft.selected_models])];
  const visibleModels = filterDshDraftModels(allModels, draft.model_search || '');
  if (!(draft.model_search || '').trim()) return '';
  return `<span class="model-search-count num" data-testid="dsh-model-search-count">${visibleModels.length}/${allModels.length}</span><button type="button" class="quiet-btn model-search-clear" data-action="dsh-clear-model-search" data-testid="dsh-model-search-clear" aria-label="${esc(t('clearSearch'))}" title="${esc(t('clearSearch'))}">${CROSS_SVG}</button>`;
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
  const searchRowHtml = allModels.length > 0
    ? [
      '<div class="model-search-row">',
      `  <span class="model-search-ico" aria-hidden="true">${SEARCH_SVG}</span>`,
      `  <input id="dsh-model-search" type="search" class="model-search-input mono" value="${esc(draft.model_search || '')}" data-dsh-field="model_search" data-testid="dsh-model-search-input" placeholder="${esc(t('dshModelSearchPh'))}" autocomplete="off">`,
      `  <span id="dsh-model-search-meta" class="model-search-meta">${renderDshModelSearchMetaHtml(draft, t)}</span>`,
      '</div>',
    ].join('\n')
    : '';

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
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-prov-max-conc"><span>${esc(t('dshGwMaxConcurrencyLbl'))}</span></label>`,
    `        <input id="dsh-prov-max-conc" type="number" min="0" step="1" class="ctrl-input num" value="${esc(String(draft.max_concurrency ?? 0))}" data-dsh-field="max_concurrency" data-testid="gw-edit-max-concurrency" placeholder="${esc(t('dshGwMaxConcurrencyPh'))}">`,
    '      </div>',
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-prov-quota-url"><span>${esc(t('dshGwQuotaUrlLbl'))}</span></label>`,
    `        <input id="dsh-prov-quota-url" type="url" class="ctrl-input mono" value="${esc(draft.quota_url || '')}" data-dsh-field="quota_url" data-testid="gw-edit-quota-url" placeholder="${esc(t('dshGwQuotaUrlPh'))}">`,
    '      </div>',
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-prov-quota-token"><span>${esc(t('dshGwQuotaTokenLbl'))}</span></label>`,
    `        <input id="dsh-prov-quota-token" type="password" class="ctrl-input mono" autocomplete="off" value="${esc(draft.quota_token || '')}" data-dsh-field="quota_token" data-testid="gw-edit-quota-token" placeholder="${esc(draft.has_quota_token ? t('dshGwQuotaTokenKeepPh') : t('dshGwQuotaTokenPh'))}">`,
    draft.has_quota_token
      ? `        <div class="meta" data-testid="gw-quota-token-masked">${esc(draft.quota_token_masked || '••••••')}</div>`
      : '',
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
      ? [
        searchRowHtml,
        `<div id="dsh-model-check-list" class="model-check-list" data-testid="dsh-model-check-list">${renderDshModelCheckListHtml(draft, t)}</div>`,
      ].join('\n')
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

// --- DSH Unified Provider Pool (v2) ---

/** The 3 global strategies surfaced in the compact Codex-aligned strategy bar. */
const DSH_GLOBAL_STRATEGIES: readonly DshPoolStrategy[] = ['sequential', 'least_busy', 'most_remaining'];

const DSH_POOL_STRATEGY_META: Record<DshPoolStrategy, {
  labelKey: 'dshPoolStrategySeq' | 'dshPoolStrategyLeastBusy' | 'dshPoolStrategyRoundRobin' | 'dshPoolStrategyMostRemaining' | 'dshPoolStrategyOffPeak';
  descKey: 'dshPoolStrategySeqDesc' | 'dshPoolStrategyLeastBusyDesc' | 'dshPoolStrategyRoundRobinDesc' | 'dshPoolStrategyMostRemainingDesc' | 'dshPoolStrategyOffPeakDesc';
}> = {
  sequential: { labelKey: 'dshPoolStrategySeq', descKey: 'dshPoolStrategySeqDesc' },
  least_busy: { labelKey: 'dshPoolStrategyLeastBusy', descKey: 'dshPoolStrategyLeastBusyDesc' },
  round_robin: { labelKey: 'dshPoolStrategyRoundRobin', descKey: 'dshPoolStrategyRoundRobinDesc' },
  most_remaining: { labelKey: 'dshPoolStrategyMostRemaining', descKey: 'dshPoolStrategyMostRemainingDesc' },
  off_peak: { labelKey: 'dshPoolStrategyOffPeak', descKey: 'dshPoolStrategyOffPeakDesc' },
};

export function normalizeDshPoolStrategy(raw: string | undefined): DshPoolStrategy {
  return (DSH_POOL_STRATEGIES as readonly string[]).includes(String(raw || ''))
    ? (raw as DshPoolStrategy)
    : 'sequential';
}

/** Configured DSH (non Codex-native) gateways that can back pool members. */
export function dshPoolCandidateGateways(state: Pick<AppState, 'gateways'>): MaskedGatewayProfile[] {
  return (state.gateways || []).filter((g) => g.protocol !== 'native-oauth');
}

function gatewayModelChoices(gw: MaskedGatewayProfile | undefined): string[] {
  if (!gw) return [];
  return [...new Set([gw.default_model, ...(gw.models || [])].map((m) => String(m || '').trim()).filter(Boolean))];
}

/** Providers sorted by the backend-provided `order`, falling back to a stable name sort. */
export function sortedDshProviders(state: Pick<AppState, 'gateways'>): MaskedGatewayProfile[] {
  return [...dshPoolCandidateGateways(state)].sort(
    (a, b) => (a.order ?? 999) - (b.order ?? 999) || (a.name || '').localeCompare(b.name || ''),
  );
}

function renderDshUnifiedModelsStrip(state: AppState, t: Translator): string {
  const models = [...(state.dshUnifiedModels || [])].sort(
    (a, b) => compareUnifiedModelRank(b) - compareUnifiedModelRank(a) || (a.model_alias || '').localeCompare(b.model_alias || ''),
  );
  if (models.length === 0) {
    return `<p class="meta dsh-unified-empty" data-testid="dsh-unified-empty">${esc(t('dshUnifiedModelsEmpty'))}</p>`;
  }
  const chips = models.map((m) => {
    const members = m.members || [];
    const badge = m.is_pool && members.length > 1
      ? `<span class="dsh-unified-count num">×${members.length}</span>`
      : '';
    const explicit = m.is_explicit
      ? `<span class="dsh-unified-explicit">${esc(t('dshUnifiedExplicitTag'))}</span>`
      : '';
    return `<button type="button" class="eng-model-tag dsh-unified-chip${m.is_explicit ? ' is-explicit' : ''}" data-action="dsh-unified-model" data-pool-id="${esc(m.id)}" data-testid="dsh-unified-${esc(m.id)}" title="${esc(m.model_alias)}"><span class="ellipsis">${esc(m.model_alias)}</span>${badge}${explicit}</button>`;
  }).join('');
  return [
    '<div class="dsh-unified-strip" data-testid="dsh-unified-strip">',
    `  <span class="dsh-unified-lbl">${esc(t('dshUnifiedModelsLbl'))}</span>`,
    `  <div class="eng-model-tags dsh-unified-tags">${chips}</div>`,
    '</div>',
  ].join('\n');
}

function compareUnifiedModelRank(m: UnifiedDshModel): number {
  return (m.is_pool ? 1000 : 0) + (m.members?.length || 0);
}

function renderDshProviderPoolSection(state: AppState, t: Translator, now: number): string {
  const providers = sortedDshProviders(state);
  const strategy = normalizeDshPoolStrategy(state.dshPoolStrategy);
  const isGlobalVisible = (DSH_GLOBAL_STRATEGIES as readonly string[]).includes(strategy);

  const segBtns = DSH_GLOBAL_STRATEGIES.map((s) => (
    `<button type="button" class="seg-btn" data-action="dsh-global-strategy" data-strategy="${s}" data-testid="dsh-global-strategy-${s}" aria-selected="${strategy === s}">${esc(t(DSH_POOL_STRATEGY_META[s].labelKey))}</button>`
  )).join('');

  const strategyDesc = isGlobalVisible
    ? t(DSH_POOL_STRATEGY_META[strategy].descKey)
    : t('dshPoolStrategyOtherNote', t(DSH_POOL_STRATEGY_META[strategy].labelKey));

  const noteHtml = state.dshPoolNote
    ? `<p class="${state.dshPoolNoteErr ? 'error' : 'ctrl-note'}" style="padding:4px 0 0;margin:0;" data-testid="dsh-pool-note">${esc(state.dshPoolNote)}</p>`
    : '';

  const listHtml = providers.length > 0
    ? providers.map((gw) => renderDshProviderRow(gw, state, t, now)).join('\n')
    : `<p class="meta" style="padding:8px 0;">${esc(t('dshNoProviders'))}</p>`;

  return [
    '<div class="dsh-provider-pool" data-testid="dsh-provider-pool">',
    '  <div class="eng-acct-row">',
    `    <span>${esc(`${t('dshProviderPoolTitle')} (${providers.length})`)}</span>`,
    '    <div class="codex-acct-acts">',
    `      <button type="button" class="quiet-btn" data-action="dsh-add-provider" data-testid="gw-add-btn">${esc(t('dshAddProviderBtn'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="dsh-pool-add" data-testid="dsh-pool-add-btn">${esc(t('dshPoolMapBtn'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="dsh-gw-refresh-quotas" data-testid="dsh-pool-refresh-btn"${state.dshPoolQuotaRefreshing ? ' disabled' : ''}>${REFRESH_SVG}<span>${esc(state.dshPoolQuotaRefreshing ? t('dshPoolsRefreshingBtn') : t('dshPoolsRefreshBtn'))}</span></button>`,
    '    </div>',
    '  </div>',
    noteHtml,
    '  <div class="codex-pool-row" data-testid="dsh-pool-bar">',
    '    <div class="codex-pool-bar">',
    `      <span class="codex-pool-lbl">${esc(t('dshPoolStrategyLbl'))}</span>`,
    `      <div class="seg seg-3 codex-strategy-seg" role="group" aria-label="${esc(t('dshPoolStrategyLbl'))}">${segBtns}</div>`,
    '    </div>',
    `    <p class="dsh-mode-desc" data-testid="dsh-global-strategy-desc">${esc(strategyDesc)}</p>`,
    '  </div>',
    `  <div class="dsh-nested codex-acct-nested" data-testid="gateways-section">${listHtml}</div>`,
    renderDshUnifiedModelsStrip(state, t),
    '</div>',
  ].filter(Boolean).join('\n');
}

/**
 * Model-mapping drilldown: binds any (provider, upstream model) pairs — including
 * heterogeneous model names — to one logical model alias.
 */
export function renderDshPoolDrilldown(draft: DshPoolDraft, state: AppState, t: Translator): string {
  const gateways = dshPoolCandidateGateways(state);
  const rawStrategy = String(draft.strategy || 'inherit');
  const isInherit = rawStrategy === 'inherit';
  const activeStrategy = isInherit ? normalizeDshPoolStrategy(state.dshPoolStrategy) : normalizeDshPoolStrategy(rawStrategy);
  const saveBusy = state.dshPoolNote === t('dshMappingSavingBtn') && !state.dshPoolNoteErr;
  const draftMembers = draft.members || [];

  const strategyBtns = [
    `<button type="button" class="seg-btn" data-action="dsh-pool-draft-strategy" data-strategy="inherit" data-testid="dsh-pool-draft-strategy-inherit" aria-selected="${isInherit}">${esc(t('dshMappingStrategyInherit'))}</button>`,
    ...DSH_POOL_STRATEGIES.map((s) => (
      `<button type="button" class="seg-btn" data-action="dsh-pool-draft-strategy" data-strategy="${s}" data-testid="dsh-pool-draft-strategy-${s}" aria-selected="${!isInherit && activeStrategy === s}">${esc(t(DSH_POOL_STRATEGY_META[s].labelKey))}</button>`
    )),
  ].join('');

  const memberRowsHtml = draftMembers.map((m, idx) => {
    const gw = gateways.find((g) => g.id === m.gateway_id);
    const models = gatewayModelChoices(gw);
    const datalistId = `dsh-map-models-${idx}`;
    const gwOptions = [
      `<option value=""${m.gateway_id ? '' : ' selected'}>${esc(t('dshMappingMemberGatewayLbl'))}</option>`,
      ...gateways.map((g) => `<option value="${esc(g.id)}"${m.gateway_id === g.id ? ' selected' : ''}>${esc(g.name)}</option>`),
    ].join('');
    const datalistHtml = models.length > 0
      ? `<datalist id="${esc(datalistId)}">${models.map((slug) => `<option value="${esc(slug)}"></option>`).join('')}</datalist>`
      : '';
    return [
      `<div class="dsh-pool-draft-row" data-testid="dsh-pool-draft-member-${idx}">`,
      `  <span class="role-exec-rank num">${idx + 1}</span>`,
      `  <select class="ctrl-select" data-dsh-pool-member="gateway" data-idx="${idx}" data-testid="dsh-pool-draft-gw-${idx}" aria-label="${esc(t('dshMappingMemberGatewayLbl'))}">${gwOptions}</select>`,
      `  <input type="text" class="ctrl-input mono" list="${esc(datalistId)}" data-dsh-pool-member="model" data-idx="${idx}" data-testid="dsh-pool-draft-model-${idx}" value="${esc(m.model || '')}" placeholder="${esc(t('dshMappingMemberModelPh'))}" aria-label="${esc(t('dshMappingMemberModelLbl'))}">`,
      datalistHtml,
      `  <input type="number" min="0" step="1" class="ctrl-input num dsh-pool-draft-conc" data-dsh-pool-member="max_concurrency" data-idx="${idx}" data-testid="dsh-pool-draft-conc-${idx}" value="${esc(String(m.max_concurrency ?? 0))}" placeholder="${esc(t('dshGwMaxConcurrencyPh'))}" aria-label="${esc(t('dshGwMaxConcurrencyLbl'))}" title="${esc(t('dshGwMaxConcurrencyPh'))}">`,
      `  <button type="button" class="row-del-btn" data-action="dsh-pool-draft-member-remove" data-idx="${idx}" aria-label="${esc(t('dshMappingMemberRemoveBtn'))}" title="${esc(t('dshMappingMemberRemoveBtn'))}">${CROSS_SVG}</button>`,
      '</div>',
    ].filter(Boolean).join('\n');
  }).join('\n');

  const membersHtml = gateways.length === 0
    ? `<p class="meta">${esc(t('dshMappingMemberNoGateways'))}</p>`
    : [
      '    <div class="dsh-pool-draft-head">',
      `      <span>${esc(t('dshMappingMemberGatewayLbl'))}</span>`,
      `      <span>${esc(t('dshMappingMemberModelLbl'))}</span>`,
      `      <span>${esc(t('dshGwMaxConcurrencyLbl'))}</span>`,
      '      <span></span>',
      '    </div>',
      `    <div class="dsh-pool-draft-list" data-testid="dsh-pool-draft-members">${memberRowsHtml}</div>`,
    ].join('\n');

  const deleteBtnHtml = draft.isExplicit && !draft.isNew
    ? `<button type="button" class="quiet-btn danger-text" data-action="dsh-pool-delete" data-pool-id="${esc(draft.id)}" data-testid="dsh-mapping-delete">${esc(t('dshMappingDeleteBtn'))}</button>`
    : '';

  return [
    '<form id="dsh-pool-form" class="drill-wrap" data-testid="dsh-pool-drilldown">',
    '  <header class="drill-nav">',
    `    <button type="button" class="icon-btn drill-back" data-action="dsh-pool-back" data-testid="dsh-pool-back" aria-label="${esc(t('dshMappingBackLabel'))}" title="${esc(t('dshMappingBackLabel'))}">${CHEV_LEFT_SVG}</button>`,
    `    <span class="drill-title ellipsis">${esc(draft.isNew ? t('dshMappingNewTitle') : t('dshMappingTitle'))}</span>`,
    '  </header>',
    `  <div class="drill-owner-note">${esc(t('dshMappingOwnerNote'))}</div>`,
    '  <div class="drill-body">',
    '    <section class="drill-step">',
    `      <div class="drill-step-head"><span><span class="drill-step-idx">01</span>${esc(t('dshMappingStep1'))}</span></div>`,
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-pool-alias"><span>${esc(t('dshPoolsAliasLbl'))}</span></label>`,
    `        <input id="dsh-pool-alias" type="text" class="ctrl-input mono" required value="${esc(draft.model_alias)}" data-dsh-pool-field="model_alias" data-testid="dsh-pool-alias" placeholder="${esc(t('dshPoolAliasPh'))}">`,
    `        <p class="dsh-mode-desc">${esc(t('dshMappingAliasHint'))}</p>`,
    '      </div>',
    '      <div class="drill-field">',
    `        <label class="drill-field-lbl" for="dsh-pool-name"><span>${esc(t('dshMappingNameLbl'))}</span></label>`,
    `        <input id="dsh-pool-name" type="text" class="ctrl-input" value="${esc(draft.name)}" data-dsh-pool-field="name" data-testid="dsh-pool-name" placeholder="${esc(t('dshMappingNamePh'))}">`,
    '      </div>',
    '      <div class="drill-field">',
    `        <span class="drill-field-lbl"><span>${esc(t('dshPoolStrategyLbl'))}</span></span>`,
    `        <div class="seg seg-5 dsh-pool-strategy-seg" role="group" aria-label="${esc(t('dshPoolStrategyLbl'))}">${strategyBtns}</div>`,
    `        <p class="dsh-mode-desc">${esc(t('dshMappingStrategyHint'))}</p>`,
    '      </div>',
    '    </section>',
    '    <section class="drill-step">',
    '      <div class="drill-step-head">',
    `        <span><span class="drill-step-idx">02</span>${esc(t('dshMappingStep2'))}</span>`,
    `        <span class="hub-head-actions"><button type="button" class="quiet-btn" data-action="dsh-pool-draft-member-add" data-testid="dsh-pool-draft-add"${gateways.length === 0 ? ' disabled' : ''}>${esc(t('dshMappingMemberAddBtn'))}</button></span>`,
    '      </div>',
    membersHtml,
    '    </section>',
    state.dshPoolNote && state.dshPoolNoteErr
      ? `<p class="error" style="padding:0 14px 10px;" data-testid="dsh-pool-drill-note">${esc(state.dshPoolNote)}</p>`
      : '',
    '  </div>',
    '  <footer class="drill-foot">',
    `    <span class="drill-foot-note num">${esc(t('dshMappingMemberCountFooter', draftMembers.length))}</span>`,
    '    <span class="drill-foot-acts">',
    deleteBtnHtml,
    `      <button type="submit" class="btn-xs btn-primary" data-testid="dsh-pool-save"${saveBusy ? ' disabled' : ''}>${esc(saveBusy ? t('dshMappingSavingBtn') : t('dshMappingSaveBtn'))}</button>`,
    '    </span>',
    '  </footer>',
    '</form>',
  ].filter(Boolean).join('\n');
}
