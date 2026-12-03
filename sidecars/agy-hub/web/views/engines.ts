import { esc } from '../api.js';
import { type Translator } from '../i18n.js';
import { CROSS_SVG, REFRESH_SVG } from '../icons.js';
import {
  DSH_SESSION_MODES,
  type AppState,
  type BackendId,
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
  if (!prog) return '';
  if (prog.stage === 'error' && !prog.active) {
    const errTxt = (prog.error || prog.message || '').trim();
    return errTxt
      ? `<div class="eng-prog-err" data-testid="rt-progress-err-${backend}">${esc(errTxt)}</div>`
      : '';
  }
  if (!prog.active) return '';
  const pct = Math.max(4, Math.min(100, Math.round(prog.pct || 0)));
  const countMatch = String(prog.message || '').match(/\((\d+)\)/);
  const stageText = formatProgressStageLabel(prog.stage, pct, t) + (countMatch ? ` (${countMatch[1]})` : '');
  return [
    `<div class="eng-prog-wrap" data-testid="rt-progress-${backend}">`,
    '  <div class="eng-prog-head">',
    `    <span class="ellipsis"><span class="spin" aria-hidden="true"></span> ${esc(stageText)}</span>`,
    `    <span class="num">${pct}%</span>`,
    '  </div>',
    '  <div class="eng-prog-track" data-testid="rt-progress">',
    `    <div class="eng-prog-fill" style="width:${pct}%"></div>`,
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
    `      <button type="button" class="quiet-btn danger-text" data-action="gw-delete" data-gw-id="${esc(gw.id)}" data-testid="gw-delete-${esc(gw.id)}" title="${esc(t('gatewayDeleteBtn'))}">${CROSS_SVG}</button>`,
    '    </div>',
    '  </div>',
    modelTags,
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

  const codexDoc = state.doctor?.backends?.codex;
  const codexAuthed = Boolean(codexDoc?.authenticated);
  const hostLoginAvail = Boolean(overview?.host_codex_login_available);
  const codexLogin = state.codexLogin;
  const codexLoginBusy = Boolean(codexLogin?.active);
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
      ? `<button type="button" class="btn-xs btn-primary" data-action="rt-install" data-backend="codex" data-testid="rt-install-codex"${codexBusy ? ' disabled' : ''}>${codexBusy ? `<span class="spin" aria-hidden="true"></span> ${esc(t('enginesInstallingBtn'))} ${Math.round(codexProg?.pct || 0)}%` : esc(t('enginesInstallBtn'))}</button>`
      : `<button type="button" class="btn-xs btn-primary" data-action="rt-upgrade" data-backend="codex" data-testid="rt-upgrade-codex" disabled><span class="spin" aria-hidden="true"></span> ${esc(t('enginesUpdatingBtn'))} ${Math.round(codexProg?.pct || 0)}%</button>`
    : codexInfo.update_available
      ? `<button type="button" class="btn-xs btn-primary" data-action="rt-upgrade" data-backend="codex" data-testid="rt-upgrade-codex">${esc(t('enginesUpdateBtn'))}</button>`
      : '';

  const dshActionBtn = !dshInfo?.found || dshBusy
    ? !dshInfo?.found
      ? `<button type="button" class="btn-xs btn-primary" data-action="rt-install" data-backend="dsh" data-testid="rt-install-dsh"${dshBusy ? ' disabled' : ''}>${dshBusy ? `<span class="spin" aria-hidden="true"></span> ${esc(t('enginesInstallingBtn'))} ${Math.round(dshProg?.pct || 0)}%` : esc(t('enginesInstallBtn'))}</button>`
      : `<button type="button" class="btn-xs btn-primary" data-action="rt-upgrade" data-backend="dsh" data-testid="rt-upgrade-dsh" disabled><span class="spin" aria-hidden="true"></span> ${esc(t('enginesUpdatingBtn'))} ${Math.round(dshProg?.pct || 0)}%</button>`
    : dshInfo.update_available
      ? `<button type="button" class="btn-xs btn-primary" data-action="rt-upgrade" data-backend="dsh" data-testid="rt-upgrade-dsh">${esc(t('enginesUpdateBtn'))}</button>`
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
        `<button type="button" class="quiet-btn" data-action="codex-login" data-mode="browser" data-testid="codex-login-btn"${codexLoginBusy ? ' disabled' : ''}>${esc(t('codexSwitchAccountBtn'))}</button>`,
        hostLoginAvail
          ? `<button type="button" class="quiet-btn" data-action="import-codex-login" data-testid="import-codex-login-btn"${state.codexImporting ? ' disabled' : ''}>${esc(state.codexImporting ? t('codexImportingBtn') : t('codexImportLoginBtn'))}</button>`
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
      ].filter(Boolean).join('');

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
          ? `<div class="codex-login-url-row"><a class="inline-link-btn" href="${esc(codexLogin.url)}" target="_blank" rel="noopener noreferrer">${esc(t('codexLoginOpenUrl'))} ↗</a></div>`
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
    `      <span>${esc(codexAuthed ? t('codexAccountSignedIn') : t('codexAccountSignedOut'))}</span>`,
    `      <div class="codex-acct-acts">${codexAcctActs}</div>`,
    '    </div>',
    codexLoginBoxHtml,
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
    `    <button type="button" class="drill-back" data-action="dsh-provider-back" data-testid="dsh-provider-back">← ${esc(t('dshBackCrumb'))}</button>`,
    '    <span class="drill-crumb-sep" aria-hidden="true">/</span>',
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
