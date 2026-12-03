import { esc } from '../api.js';
import { fmtDoctorIssue, type Translator } from '../i18n.js';
import { CHEV_DOWN_SVG } from '../icons.js';
import { REASONING_EFFORT_VALUES, type AppState } from '../types.js';

export function collectModelOptions(state: AppState): string[] {
  const models = new Set<string>();
  const add = (value?: string) => {
    const model = value?.trim();
    if (model) models.add(model);
  };
  for (const slot of state.enginesOverview?.engine_models ?? []) add(slot.model);
  for (const entry of state.doctor?.models_catalog ?? []) add(entry.slug);
  add(state.doctor?.defaults?.model);
  for (const gw of state.gateways) {
    add(gw.default_model);
    for (const m of gw.models || []) add(m);
  }
  for (const session of state.sessions) {
    const runs = session.runs ?? [];
    for (let i = runs.length - 1; i >= 0; i -= 1) add(runs[i].model);
  }
  return models.size ? [...models] : ['gpt-5.4', 'deepseek-reasoner', 'deepseek-chat'];
}

const validEfforts = new Set<string>(REASONING_EFFORT_VALUES);

export function collectEffortOptions(
  state: AppState,
  modelSlug?: string,
  selectedEffort = state.doctor?.defaults?.reasoning_effort,
): string[] {
  const catalog = state.doctor?.models_catalog;
  const slug = modelSlug || state.doctor?.defaults?.model || catalog?.[0]?.slug;
  const model = catalog?.find((entry) => entry.slug === slug);
  const efforts = new Set(model?.supported_reasoning_levels?.filter((level) => level && validEfforts.has(level)));
  if (!efforts.size) {
    for (const level of REASONING_EFFORT_VALUES) {
      if (level && level !== 'none') efforts.add(level);
    }
  }
  if (selectedEffort) efforts.add(selectedEffort);
  return [...efforts];
}

export function renderModelOptionsHtml(
  selectedModel: string,
  state: AppState,
  t: Translator,
): string {
  const models = collectModelOptions(state);
  const current = String(selectedModel || '').trim();
  const isDefault = current === '';
  const hint = current ? ` (${current})` : '';

  const opts: string[] = [
    `<option value=""${isDefault ? ' selected' : ''}>${esc(t('modelDefault'))}${isDefault ? '' : esc(hint)}</option>`,
  ];
  for (const m of models) {
    const sel = current === m ? ' selected' : '';
    opts.push(`<option value="${esc(m)}"${sel}>${esc(m)}</option>`);
  }
  return opts.join('');
}

export function renderIssueActionBtns(rawIssue: string, state: AppState, t: Translator): string {
  const s = String(rawIssue || '');
  const btns: string[] = [];
  if (/dsh cli not installed|minimal dsh cli/i.test(s)) {
    const busy = Boolean(state.runtimesProgressByBackend?.dsh?.active);
    btns.push(`<button type="button" class="btn-xs btn-primary" data-action="rt-install" data-backend="dsh"${busy ? ' disabled' : ''}>${esc(busy ? `${t('enginesInstallingBtn')}…` : t('issueFixInstallDsh'))}</button>`);
  } else if (/codex cli.*missing|codex cli not found/i.test(s)) {
    const busy = Boolean(state.runtimesProgressByBackend?.codex?.active);
    btns.push(`<button type="button" class="btn-xs btn-primary" data-action="rt-install" data-backend="codex"${busy ? ' disabled' : ''}>${esc(busy ? `${t('enginesInstallingBtn')}…` : t('issueFixInstallCodex'))}</button>`);
  } else if (/not authenticated|not\s+logged\s+in|unauthenticated|not logged in/i.test(s)) {
    const busy = Boolean(state.codexLogin?.active);
    btns.push(`<button type="button" class="btn-xs btn-primary" data-action="codex-login" data-mode="browser"${busy ? ' disabled' : ''}>${esc(t('issueFixLoginCodex'))}</button>`);
    if (state.enginesOverview?.host_codex_login_available) {
      btns.push(`<button type="button" class="btn-xs" data-action="import-codex-login"${state.codexImporting ? ' disabled' : ''}>${esc(t('issueFixImportCodex'))}</button>`);
    }
  } else if (/no cli backend installed/i.test(s)) {
    btns.push(`<button type="button" class="btn-xs btn-primary" data-action="rt-install" data-backend="dsh">${esc(t('issueFixInstallDsh'))}</button>`);
    btns.push(`<button type="button" class="btn-xs" data-action="rt-install" data-backend="codex">${esc(t('issueFixInstallCodex'))}</button>`);
  }
  return btns.join('');
}

/**
 * Engines-tab flush top live concurrency + expandable issue bar (no duplicate refresh button).
 */
export function renderStatusStrip(state: AppState, t: Translator): string {
  const doc = state.doctor;
  const ok = Boolean(doc && doc.ok);
  const statusAttr = doc ? (ok ? 'ok' : 'error') : (state.doctorError ? 'error' : 'loading');
  const rawIssues = doc?.issues && doc.issues.length > 0
    ? doc.issues
    : (state.doctorError ? [state.doctorError] : []);
  const issueCount = rawIssues.length;
  const quotaGuard = doc?.quota_guard;
  const quotaPaused = Boolean(quotaGuard?.paused && quotaGuard.resets_at > Date.now());
  const rawBadgeText = statusAttr === 'ok'
    ? t('doctorOk')
    : statusAttr === 'loading'
      ? t('doctorLoading')
      : (issueCount > 0 ? t('issuesCount', issueCount) : t('doctorErr'));
  const alertText = quotaPaused
    ? `${rawBadgeText} · ${t('quotaPausedBadge')}`
    : (statusAttr === 'error' ? rawBadgeText : '');

  // Summarize live running channels across active runs
  const liveByChannel = new Map<string, { label: string; count: number }>();
  for (const sess of state.sessions) {
    for (const run of sess.runs || []) {
      if (run.status !== 'running') continue;
      const eng = run.backend === 'dsh' ? 'DSH' : 'Codex';
      const gwName = run.gateway_id
        ? (state.gateways.find((g) => g.id === run.gateway_id)?.name || run.gateway_id)
        : '';
      const label = run.model
        ? `${eng} / ${run.model}${gwName && run.backend === 'dsh' ? ` (${gwName})` : ''}`
        : (gwName ? `${eng} / ${gwName}` : eng);
      const prev = liveByChannel.get(label);
      liveByChannel.set(label, { label, count: (prev?.count || 0) + 1 });
    }
  }

  const totalLive = [...liveByChannel.values()].reduce((acc, item) => acc + item.count, 0);
  const dotCls = alertText ? (quotaPaused ? 'is-warn' : 'is-err') : (totalLive > 0 ? 'is-live' : 'is-ok');
  const statusLabel = alertText || (totalLive > 0 ? t('concRunningCount', totalLive) : t('concIdle'));
  const actionAttr = alertText && issueCount > 0 ? 'toggle-strip-issues' : 'goto-config';

  const liveChips = totalLive > 0
    ? [...liveByChannel.values()]
        .map((item) => (
          `<span class="conc-chip"><span class="conc-dot is-live"></span><span>${esc(item.label)}</span><span class="num dim">×${item.count}</span></span>`
        ))
        .join('')
    : '';

  const issuesPanelHtml = state.stripIssuesOpen && issueCount > 0
    ? [
        '<div class="strip-issues-panel" data-testid="strip-issues-panel">',
        ...rawIssues.map((raw) => {
          const text = fmtDoctorIssue(raw, state.lang);
          const acts = renderIssueActionBtns(raw, state, t);
          return [
            '<div class="strip-issue-row">',
            `  <span class="strip-issue-txt">${esc(text)}</span>`,
            acts ? `  <div class="strip-issue-acts">${acts}</div>` : '',
            '</div>',
          ].filter(Boolean).join('\n');
        }),
        '</div>',
      ].join('\n')
    : '';

  return [
    '<section class="conc-band" data-testid="controls-panel">',
    '  <div class="conc-band-head">',
    `    <h2 class="conc-title">${esc(t('enginesTitle'))}</h2>`,
    '    <div class="conc-band-right">',
    totalLive > 0 ? `      <div class="conc-inline-pills">${liveChips}</div>` : '',
    `      <button type="button" class="strip-status-btn${alertText ? ' is-alert' : ''}" data-action="${actionAttr}" data-testid="doctor-badge" data-status="${esc(statusAttr)}" data-quota-paused="${quotaPaused}"${alertText && issueCount > 0 ? ` aria-expanded="${state.stripIssuesOpen}"` : ''}><span class="conc-dot ${dotCls}" aria-hidden="true"></span><span class="num">${esc(statusLabel)}</span>${alertText && issueCount > 0 ? `<span class="strip-chev${state.stripIssuesOpen ? ' is-open' : ''}">${CHEV_DOWN_SVG}</span>` : ''}</button>`,
    '    </div>',
    '  </div>',
    issuesPanelHtml,
    '</section>',
  ].filter(Boolean).join('\n');
}
