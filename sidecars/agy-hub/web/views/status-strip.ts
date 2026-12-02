import { esc } from '../api.js';
import { type Translator } from '../i18n.js';
import { REFRESH_SVG } from '../icons.js';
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

/**
 * Engines-tab flush top live concurrency bar + update check action.
 */
export function renderStatusStrip(state: AppState, t: Translator): string {
  const doc = state.doctor;
  const ok = Boolean(doc && doc.ok);
  const statusAttr = doc ? (ok ? 'ok' : 'error') : (state.doctorError ? 'error' : 'loading');
  const issueCount = doc?.issues?.length ?? (state.doctorError ? 1 : 0);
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

  const liveChips = totalLive > 0
    ? [...liveByChannel.values()]
        .map((item) => (
          `<span class="conc-chip"><span class="conc-dot is-live"></span><span>${esc(item.label)}</span><span class="num dim">×${item.count}</span></span>`
        ))
        .join('')
    : '';

  return [
    '<section class="conc-band" data-testid="controls-panel">',
    '  <div class="conc-band-head">',
    `    <button type="button" class="strip-status-btn${alertText ? ' is-alert' : ''}" data-action="goto-config" data-testid="doctor-badge" data-status="${esc(statusAttr)}" data-quota-paused="${quotaPaused}"><span class="conc-dot ${dotCls}" aria-hidden="true"></span><span class="num">${esc(statusLabel)}</span></button>`,
    `    <button type="button" class="quiet-btn" data-action="rt-check" data-testid="rt-check-btn"${state.runtimesChecking ? ' disabled' : ''}>${REFRESH_SVG}<span>${esc(state.runtimesChecking ? t('enginesCheckingBtn') : t('enginesCheckUpdatesBtn'))}</span></button>`,
    '  </div>',
    liveChips ? `  <div class="conc-pills">${liveChips}</div>` : '',
    '</section>',
  ].filter(Boolean).join('\n');
}
