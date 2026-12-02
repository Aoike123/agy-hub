import { esc } from '../api.js';
import { type Translator } from '../i18n.js';
import { CHECK_SVG, REFRESH_SVG, WARN_SVG } from '../icons.js';
import type { AppState, BackendId, RuntimeBackendInfo } from '../types.js';

function renderRuntimeCard(info: RuntimeBackendInfo, state: AppState, t: Translator): string {
  const busy = Boolean(state.runtimesProgress?.active);
  const sourceBadge = info.source === 'managed'
    ? `<span class="hub-badge hub-badge-subagent">${esc(t('runtimesSourceManaged'))}</span>`
    : (info.source === 'host' || info.source === 'env')
      ? `<span class="hub-badge">${esc(t('runtimesSourceSystem'))}</span>`
      : `<span class="hub-badge hub-badge-warn">${esc(t('runtimesSourceMissing'))}</span>`;
  const statusBadge = !info.found
    ? ''
    : info.update_available
      ? `<span class="hub-badge hub-badge-warn">${WARN_SVG}<span>${esc(t('runtimesUpdateAvail'))}</span></span>`
      : `<span class="hub-badge hub-badge-ok">${CHECK_SVG}<span>${esc(t('runtimesUpToDate'))}</span></span>`;

  const actionBtns: string[] = [];
  if (!info.found) {
    actionBtns.push(`<button type="button" class="btn-xs btn-primary" data-action="rt-install" data-backend="${info.id}" data-testid="rt-install-${info.id}"${busy ? ' disabled' : ''}>${esc(t('runtimesInstallBtn'))}</button>`);
  } else if (info.update_available || info.source === 'managed') {
    actionBtns.push(`<button type="button" class="btn-xs${info.update_available ? ' btn-primary' : ''}" data-action="rt-upgrade" data-backend="${info.id}" data-testid="rt-upgrade-${info.id}"${busy ? ' disabled' : ''}>${esc(t('runtimesUpgradeBtn'))}</button>`);
  } else {
    actionBtns.push(`<button type="button" class="quiet-btn" data-action="rt-install" data-backend="${info.id}" data-testid="rt-install-${info.id}"${busy ? ' disabled' : ''}>${esc(t('runtimesSwitchManagedBtn'))}</button>`);
  }
  if (info.source === 'managed') {
    actionBtns.push(`<button type="button" class="quiet-btn danger-text" data-action="rt-remove" data-backend="${info.id}" data-testid="rt-remove-${info.id}"${busy ? ' disabled' : ''}>${esc(t('runtimesRemoveBtn'))}</button>`);
  }

  const pkgText = Array.isArray(info.packages)
    ? info.packages
        .map((p) => `${p.name}@${p.installed_version || '-'}${p.latest_version ? ` (latest ${p.latest_version})` : ''}`)
        .join(' · ')
    : '';
  return [
    `<article class="hub-card" data-testid="rt-card-${info.id}">`,
    '  <div class="hub-rule-head">',
    '    <div class="hub-rule-title-wrap">',
    `      <strong>${esc(info.display_name)}</strong>`,
    `      ${sourceBadge}`,
    `      ${statusBadge}`,
    '    </div>',
    `    <div class="hub-rule-actions">${actionBtns.join('')}</div>`,
    '  </div>',
    '  <div class="hub-rule-meta">',
    `    <span>${esc(t('runtimesInstalledLbl'))}: <code class="mono">${esc(info.installed_version || '-')}</code></span>`,
    `    <span>${esc(t('runtimesUpstreamLbl'))}: <code class="mono">${esc(info.latest_version || '-')}</code></span>`,
    pkgText ? `    <span>Packages: <code class="mono">${esc(pkgText)}</code></span>` : '',
    '  </div>',
    info.bin ? `<div class="hub-rule-globs mono"><code>${esc(info.bin)}</code></div>` : '',
    info.error ? `<p class="error">${esc(info.error)}</p>` : '',
    '</article>',
  ].filter(Boolean).join('\n');
}

export function renderRuntimesSection(state: AppState, t: Translator): string {
  const backends: BackendId[] = ['codex', 'dsh'];
  const cards = state.runtimes
    ? backends.map((id) => renderRuntimeCard(state.runtimes![id], state, t)).join('\n')
    : `<p class="meta">${esc(t('doctorLoading'))}</p>`;

  const prog = state.runtimesProgress;
  const progHtml = prog && prog.active
    ? `<div class="hub-progress" data-testid="rt-progress"><div class="hub-progress-bar" style="width:${Math.max(4, Math.min(100, prog.pct || 0))}%"></div><span class="meta">${esc(prog.message || prog.stage)} (${prog.pct}%)</span></div>`
    : '';
  const noteHtml = state.runtimesNote
    ? `<p class="${state.runtimesNoteErr ? 'error' : 'ctrl-note'}" data-testid="rt-note">${esc(state.runtimesNote)}</p>`
    : '';
  const anyUpdate = Boolean(state.runtimes && backends.some((id) => state.runtimes![id]?.update_available));

  return [
    '<section class="pane-sec" data-testid="runtimes-section">',
    '  <div class="sec-head-row">',
    '    <div>',
    `      <h2>${esc(t('runtimesTitle'))}</h2>`,
    `      <p class="meta">${esc(t('runtimesSubtitle'))}</p>`,
    state.runtimesRegistry ? `<p class="meta">${esc(t('runtimesRegistryLbl'))}: <code class="mono">${esc(state.runtimesRegistry)}</code></p>` : '',
    '    </div>',
    '    <div class="hub-head-actions">',
    `      <button type="button" class="quiet-btn" data-action="rt-check" data-testid="rt-check-btn"${state.runtimesChecking ? ' disabled' : ''}>${REFRESH_SVG}<span>${esc(state.runtimesChecking ? t('runtimesCheckingBtn') : t('runtimesCheckBtn'))}</span></button>`,
    anyUpdate ? `<button type="button" class="btn-xs btn-primary" data-action="rt-upgrade-all" data-testid="rt-upgrade-all-btn"${prog?.active ? ' disabled' : ''}>${esc(t('runtimesUpgradeAllBtn'))}</button>` : '',
    '    </div>',
    '  </div>',
    progHtml,
    noteHtml,
    `  <div class="hub-card-list">${cards}</div>`,
    '</section>',
  ].filter(Boolean).join('\n');
}
