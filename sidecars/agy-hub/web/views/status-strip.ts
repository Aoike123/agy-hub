import { esc } from '../api.js';
import { fmtEffort, type Translator } from '../i18n.js';
import {
  CHECK_SVG,
  CHEV_DOWN_SVG,
  GEAR_SVG,
  LOCK_SVG,
  UNLOCK_SVG,
} from '../icons.js';
import { REASONING_EFFORT_VALUES, type AppState } from '../types.js';

export function collectModelOptions(state: AppState): string[] {
  const models = new Set<string>();
  const add = (value?: string) => {
    const model = value?.trim();
    if (model) models.add(model);
  };
  for (const entry of state.doctor?.models_catalog ?? []) add(entry.slug);
  add(state.doctor?.defaults?.model);
  for (const gw of state.gateways) {
    add(gw.default_model);
    for (const m of gw.models || []) add(m);
  }
  for (const session of state.sessions) {
    const runs = session.runs ?? [];
    for (let i = runs.length - 1; i >= 0; i--) add(runs[i].model);
  }
  return models.size ? [...models] : ['gpt-5.4', 'deepseek-chat'];
}

const validEfforts = new Set<string>(REASONING_EFFORT_VALUES);

export function collectEffortOptions(
  state: AppState,
  modelSlug?: string,
  selectedEffort = state.doctor?.defaults?.reasoning_effort
): string[] {
  const catalog = state.doctor?.models_catalog;
  const slug = modelSlug || state.doctor?.defaults?.model || catalog?.[0]?.slug;
  const model = catalog?.find(entry => entry.slug === slug);
  const efforts = new Set(model?.supported_reasoning_levels?.filter(level => level && validEfforts.has(level)));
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
  t: Translator
): string {
  const models = collectModelOptions(state);
  const current = String(selectedModel || '').trim();
  const isDefault = current === '';
  const cliDefaultHint = current ? ` (${current})` : '';

  const opts: string[] = [
    `<option value=""${isDefault ? ' selected' : ''}>${esc(t('modelDefault'))}${isDefault ? '' : esc(cliDefaultHint)}</option>`,
  ];
  for (const m of models) {
    const sel = current === m ? ' selected' : '';
    opts.push(`<option value="${esc(m)}"${sel}>${esc(m)}</option>`);
  }
  return opts.join('');
}

export function renderStatusStrip(state: AppState, t: Translator): string {
  const doc = state.doctor;
  const ok = Boolean(doc && doc.ok);
  const statusAttr = doc ? (ok ? 'ok' : 'error') : (state.doctorError ? 'error' : 'loading');
  const liveClass = statusAttr === 'ok' ? 'live on' : statusAttr === 'error' ? 'live err' : 'live';
  const cliParts: string[] = [];
  if (doc?.codex_cli?.found) cliParts.push(`Codex ${doc.codex_cli.version || ''}`.trim());
  if (doc?.dsh_cli?.found) cliParts.push(`DSH ${doc.dsh_cli.version || ''}`.trim());
  const activeGw = state.gateways.find((g) => g.id === (doc?.defaults?.gateway_id || state.defaultGatewayId));
  const cliVer = cliParts.length
    ? `${cliParts.join(' · ')}${activeGw ? ` · ${activeGw.name}` : ''}`
    : (doc ? t('cliMissing') : '…');

  const issueCount = doc?.issues?.length ?? (state.doctorError ? 1 : 0);
  const quotaGuard = doc?.quota_guard;
  const quotaPaused = Boolean(quotaGuard?.paused && quotaGuard.resets_at > Date.now());
  const rawBadgeText = statusAttr === 'ok'
    ? t('doctorOk')
    : statusAttr === 'loading'
      ? t('doctorLoading')
      : (issueCount > 0 ? t('issuesCount', issueCount) : t('doctorErr'));
  const badgeText = quotaPaused ? `${rawBadgeText} · ${t('quotaPausedBadge')}` : rawBadgeText;
  const badgeClass = statusAttr === 'error' ? 'badge is-err' : statusAttr === 'loading' ? 'badge is-dim' : 'badge';

  const currentModel = doc?.defaults?.model ?? '';
  const currentEffort = doc?.defaults?.reasoning_effort ?? '';
  const locked = Boolean(doc?.defaults?.lock_model || doc?.defaults?.lock_reasoning_effort);
  const canLock = Boolean(currentModel || currentEffort);

  const showStripFlash =
    state.activeTab !== 'settings'
    && (state.configNoteKey === 'saving' || state.configNoteKey === 'switchedNextCall' || state.configNoteErr);

  let badgeSlotHtml = '';
  if (showStripFlash) {
    const flashText = state.configNoteErr
      ? (state.configNoteRaw || t('doctorErr'))
      : (state.configNoteKey === 'saving' ? t('saving') : t('switchedShort'));
    const flashCls = state.configNoteErr ? 'badge strip-flash is-err' : 'badge strip-flash';
    badgeSlotHtml = `<span class="${flashCls}" data-testid="strip-config-note" title="${esc(state.configNoteKey === 'switchedNextCall' ? t('switchedNextCall') : flashText)}">${esc(flashText)}</span>`;
  } else {
    badgeSlotHtml = `<button type="button" class="strip-badge-btn ${badgeClass}" data-action="goto-settings" data-testid="doctor-badge" data-status="${esc(statusAttr)}" data-quota-paused="${quotaPaused}" title="${esc(t('tabSettings'))}">${esc(badgeText)}</button>`;
  }

  const modelOpen = state.quickMenu === 'model';
  const effortOpen = state.quickMenu === 'effort';

  const modelChoices: Array<{ value: string; label: string }> = [
    { value: '', label: t('modelDefault') },
    ...collectModelOptions(state).map((m) => ({ value: m, label: m })),
  ];
  const modelMenuHtml = modelOpen
    ? [
        '<div class="quick-menu" role="listbox" data-testid="quick-model-menu">',
        ...modelChoices.map((item) => {
          const selected = currentModel === item.value;
          return `<button type="button" class="quick-menu-item" role="option" data-quick-model="${esc(item.value)}" aria-selected="${selected}"><span class="ellipsis">${esc(item.label)}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  const effortMenuHtml = effortOpen
    ? [
        '<div class="quick-menu" role="listbox" data-testid="quick-effort-menu">',
        ...['', ...collectEffortOptions(state, currentModel)].map((val) => {
          const selected = currentEffort === val;
          return `<button type="button" class="quick-menu-item" role="option" data-quick-effort="${esc(val)}" aria-selected="${selected}"><span class="ellipsis">${esc(fmtEffort(val, state.lang))}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  return [
    '<div class="strip" data-testid="controls-panel">',
    '  <div class="strip-top">',
    '    <div class="strip-health">',
    `      <span class="${liveClass}" aria-hidden="true"></span>`,
    `      <span class="mono ellipsis strip-cli" title="${esc(cliVer)}">${esc(cliVer)}</span>`,
    '    </div>',
    '    <div class="strip-health-acts">',
    `      ${badgeSlotHtml}`,
    state.activeTab !== 'settings'
      ? `      <button type="button" class="icon-btn" data-action="goto-settings" aria-label="${esc(t('tabSettings'))}" title="${esc(t('tabSettings'))}">${GEAR_SVG}</button>`
      : '',
    '    </div>',
    '  </div>',
    '  <div class="strip-quick">',
    '    <div class="quick-field">',
    `      <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="model" data-testid="quick-model-trigger" aria-haspopup="listbox" aria-expanded="${modelOpen}">`,
    `        <span class="dim">${esc(t('quickModel'))}</span>`,
    `        <span class="ellipsis quick-val" data-testid="quick-model-val">${esc(currentModel || t('modelDefault'))}</span>`,
    `        ${CHEV_DOWN_SVG}`,
    '      </button>',
    modelMenuHtml,
    '    </div>',
    '    <div class="quick-field">',
    `      <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="effort" data-testid="quick-effort-trigger" aria-haspopup="listbox" aria-expanded="${effortOpen}">`,
    `        <span class="dim">${esc(t('quickEffort'))}</span>`,
    `        <span class="ellipsis quick-val" data-testid="quick-effort-val">${esc(fmtEffort(currentEffort, state.lang))}</span>`,
    `        ${CHEV_DOWN_SVG}`,
    '      </button>',
    effortMenuHtml,
    '    </div>',
    `    <button type="button" class="pill quick-lock" data-action="toggle-quick-lock" data-testid="quick-lock-toggle" aria-pressed="${locked}" title="${esc(t('quickLockHint'))}"${!canLock ? ' disabled' : ''}>`,
    `      ${locked ? LOCK_SVG : UNLOCK_SVG}`,
    `      <span>${esc(t('quickLock'))}</span>`,
    '    </button>',
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}
