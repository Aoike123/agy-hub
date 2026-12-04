import { esc } from '../api.js';
import type { Translator } from '../i18n.js';
import { CROSS_SVG, OK_CHECK_SVG } from '../icons.js';
import type { AppState, UpdateProgressResponse } from '../types.js';

const SAFE_RELEASE_URL_RE = /^https:\/\/github\.com\/Aoike123\/agy-hub(?:\/|$)/;

export function fmtUpdateBytes(bytes: unknown): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatUpdateProgressText(
  updateState: AppState['updateState'],
  ver: string,
  prog: UpdateProgressResponse | null,
  t: Translator
): string {
  if (updateState === 'reloading') return t('updateReloading', ver);
  const stage = prog && prog.stage ? String(prog.stage) : '';
  if (stage === 'downloading') {
    const loaded = typeof prog?.loaded === 'number' && Number.isFinite(prog.loaded) ? prog.loaded : 0;
    const total = typeof prog?.total === 'number' && Number.isFinite(prog.total) && prog.total > 0 ? prog.total : null;
    let detail = '';
    if (total) {
      detail = total >= 1024 * 1024
        ? `${(loaded / (1024 * 1024)).toFixed(1)} / ${(total / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.round(loaded / 1024)} / ${Math.round(total / 1024)} KB`;
    } else if (loaded > 0) {
      detail = fmtUpdateBytes(loaded);
    }
    return t('updateStageDownloading', ver, detail);
  }
  if (stage === 'verifying') return t('updateStageVerifying');
  if (stage === 'extracting') return t('updateStageExtracting');
  if (stage === 'installing') {
    const done = typeof prog?.files_done === 'number' && Number.isFinite(prog.files_done) ? prog.files_done : 0;
    const total = typeof prog?.files_total === 'number' && Number.isFinite(prog.files_total) ? prog.files_total : 0;
    return t('updateStageInstalling', done, total);
  }
  if (stage === 'restarting') return t('updateReloading', ver);
  return t('updatingTo', ver);
}

export interface UpdateBannerRenderResult {
  visible: boolean;
  isErr: boolean;
  isProgress: boolean;
  isRuntimeBanner?: boolean;
  html: string;
  progressLabel?: string;
  progressPct?: number | null;
  progressPctText?: string;
  progressDone?: boolean;
}

export function buildUpdateBannerState(state: AppState, t: Translator): UpdateBannerRenderResult {
  const info = state.updateInfo;
  const latest = info?.latest_version ? String(info.latest_version) : '';
  const current = info?.current_version ? String(info.current_version) : '';
  const rawUrl = String(info?.release_url || '');
  const safeUrl = SAFE_RELEASE_URL_RE.test(rawUrl) ? rawUrl : '';
  const linkHtml = safeUrl
    ? `<a class="update-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('viewRelease'))}</a>`
    : '';
  const dismissBtn = `<button type="button" class="update-dismiss" data-dismiss-update data-testid="update-dismiss-btn" aria-label="${esc(t('dismissUpdate'))}" title="${esc(t('dismissUpdate'))}">${CROSS_SVG}</button>`;
  const isProgress = state.updateState === 'installing' || state.updateState === 'reloading';

  if (isProgress) {
    const ver = state.updatingVersion || latest;
    const label = formatUpdateProgressText(state.updateState, ver, state.updateProgress, t);
    const rawPct = state.updateState === 'reloading'
      ? 100
      : (state.updateProgress && typeof state.updateProgress.pct === 'number' && Number.isFinite(state.updateProgress.pct)
        ? Math.max(0, Math.min(100, Math.round(state.updateProgress.pct)))
        : null);
    const isDone = state.updateState === 'reloading' || rawPct === 100;
    const pctText = rawPct !== null ? `${rawPct}%` : t('updatingBtn');
    const fillStyle = rawPct !== null ? ` style="width:${rawPct}%"` : '';
    const fillCls = `update-progress-fill${rawPct === null ? ' is-indeterminate' : ''}${isDone ? ' is-done' : ''}`;
    const ariaVal = rawPct !== null ? ` aria-valuenow="${rawPct}"` : '';
    const html = [
      `<div class="update-head"><span class="update-msg num"><span class="update-icon-slot" data-update-icon data-done="${isDone ? '1' : '0'}" aria-hidden="true">${isDone ? OK_CHECK_SVG : '<span class="spin"></span>'}</span><span class="ellipsis" data-update-label>${esc(label)}</span></span>`,
      `<span class="update-acts"><span class="update-pct num" data-update-pct>${esc(pctText)}</span></span></div>`,
      `<div class="update-progress" data-update-progress role="progressbar" aria-valuemin="0" aria-valuemax="100"${ariaVal}>`,
      `<div class="${fillCls}" data-update-fill${fillStyle}></div></div>`,
    ].join('');
    return {
      visible: true,
      isErr: false,
      isProgress: true,
      html,
      progressLabel: label,
      progressPct: rawPct,
      progressPctText: pctText,
      progressDone: isDone,
    };
  }

  if (state.updateState === 'restart-needed') {
    const ver = state.updatingVersion || latest;
    return {
      visible: true,
      isErr: false,
      isProgress: false,
      html: `<span class="update-msg num"><span class="update-dot is-ok" aria-hidden="true"></span><span class="ellipsis">${esc(t('updateRestartNeeded', ver))}</span></span>`
        + `<span class="update-acts"><button type="button" class="update-install-btn" data-reload-panel data-testid="update-reload-btn">${esc(t('updateReloadBtn'))}</button>${dismissBtn}</span>`,
    };
  }

  if (state.updateState === 'error') {
    const msgText = t('updateFailed', state.updateError);
    return {
      visible: true,
      isErr: true,
      isProgress: false,
      html: `<span class="update-msg num" title="${esc(state.updateError || msgText)}"><span class="update-dot is-err" aria-hidden="true"></span><span class="ellipsis">${esc(msgText)}</span></span>`
        + `<span class="update-acts"><button type="button" class="update-install-btn" data-install-update data-testid="update-retry-btn">${esc(t('updateRetry'))}</button>`
        + `${linkHtml}${dismissBtn}</span>`,
    };
  }

  const runtimeEntries = Object.values(state.runtimesProgressByBackend || {});
  const activeRuntimes = runtimeEntries.filter((p) => p && p.active);
  const topRtProg = activeRuntimes.length > 0
    ? {
        active: true,
        pct: Math.round(activeRuntimes.reduce((s, p) => s + (p.pct || 0), 0) / activeRuntimes.length),
      }
    : (state.runtimesProgress?.active ? state.runtimesProgress : null);

  if (!info || !info.update_available || !latest || state.dismissedUpdateVersion === latest) {
    if (state.activeTab === 'engines') {
      return { visible: false, isErr: false, isProgress: false, html: '' };
    }
    const anyRuntimeDone = (['codex', 'dsh'] as const).some((id) => state.runtimesDonePhaseByBackend?.[id] === 'done');
    if (topRtProg && topRtProg.active) {
      const pct = Math.max(0, Math.min(100, Math.round(topRtProg.pct || 0)));
      const label = t('engineBannerUpdating');
      const pctText = `${pct}%`;
      return {
        visible: true,
        isErr: false,
        isProgress: true,
        isRuntimeBanner: true,
        html: `<div class="update-head"><span class="update-msg num"><span class="update-icon-slot" data-update-icon data-done="0" aria-hidden="true"><span class="spin"></span></span><span class="ellipsis" data-update-label>${esc(label)}</span></span><span class="update-acts"><span class="update-pct num" data-update-pct>${esc(pctText)}</span></span></div>`
          + `<div class="update-progress" data-update-progress role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div class="update-progress-fill" data-update-fill style="width:${pct}%"></div></div>`,
        progressLabel: label,
        progressPct: pct,
        progressPctText: pctText,
        progressDone: pct >= 100,
      };
    }
    if (anyRuntimeDone) {
      const label = t('engineBannerUpdated');
      return {
        visible: true,
        isErr: false,
        isProgress: true,
        isRuntimeBanner: true,
        html: `<div class="update-head"><span class="update-msg num"><span class="update-icon-slot" data-update-icon data-done="1" aria-hidden="true">${OK_CHECK_SVG}</span><span class="ellipsis" data-update-label>${esc(label)}</span></span><span class="update-acts"><span class="update-pct num" data-update-pct>100%</span></span></div>`
          + `<div class="update-progress" data-update-progress role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><div class="update-progress-fill is-done" data-update-fill style="width:100%"></div></div>`,
        progressLabel: label,
        progressPct: 100,
        progressPctText: '100%',
        progressDone: true,
      };
    }
    const outdated = state.runtimes
      ? (['codex', 'dsh'] as const).filter((id) => state.runtimes?.[id]?.update_available)
      : [];
    if (outdated.length > 0 && state.dismissedUpdateVersion !== 'cli-engines') {
      const summary = outdated
        .map((id) => {
          const rt = state.runtimes![id];
          return `${rt.display_name} (${rt.installed_version || '-'} -> ${rt.latest_version || 'latest'})`;
        })
        .join(' · ');
      return {
        visible: true,
        isErr: false,
        isProgress: false,
        isRuntimeBanner: true,
        html: `<span class="update-msg num"><span class="update-dot" aria-hidden="true"></span><span class="ellipsis">${esc(t('engineUpdateBanner', summary))}</span></span>`
          + `<span class="update-acts"><button type="button" class="update-install-btn" data-action="rt-upgrade-all" data-testid="rt-banner-upgrade-btn">${esc(t('engineUpdateAllBtn'))}</button><button type="button" class="update-dismiss" data-dismiss-runtime-update aria-label="${esc(t('dismissUpdate'))}" title="${esc(t('dismissUpdate'))}">${CROSS_SVG}</button></span>`,
      };
    }
    return { visible: false, isErr: false, isProgress: false, html: '' };
  }

  const primaryBtn = info.can_self_update !== false
    ? `<button type="button" class="update-install-btn" data-install-update data-testid="update-install-btn">${esc(t('updateNow'))}</button>`
    : '';
  return {
    visible: true,
    isErr: false,
    isProgress: false,
    html: `<span class="update-msg num"><span class="update-dot" aria-hidden="true"></span><span class="ellipsis">${esc(t('updateAvailable', latest, current))}</span></span>`
      + `<span class="update-acts">${primaryBtn}${linkHtml}${dismissBtn}</span>`,
  };
}
