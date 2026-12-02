import {
  applyResponsibilityPresetApi,
  cancelRunApi,
  checkRuntimeUpdatesApi,
  copyText,
  deleteGatewayApi,
  esc,
  fetchDoctor,
  fetchGateways,
  fetchResponsibilities,
  fetchRunDetail,
  fetchRunDiff,
  fetchRunFiles,
  fetchRuns,
  fetchRuntimeProgress,
  fetchRuntimes,
  fetchStats,
  fetchQuota,
  fetchUpdateProgress,
  fetchUpdateStatus,
  fetchCodexWakeStatus,
  installRuntimeApi,
  installUpdateApi,
  removeRuntimeApi,
  resumeQuotaGuardApi,
  saveGatewayApi,
  saveResponsibilitiesApi,
  sendDirectRunApi,
  sendFollowupApi,
  setCodexAutoWakeApi,
  setDefaultGatewayApi,
  testGatewayApi,
  updateConfigApi,
  upgradeAllRuntimesApi,
  upgradeRuntimeApi,
} from './api.js';
import { patchRegion, patchTree, reconcileChildren } from './dom.js';
import {
  createTranslator,
  detectDefaultLang,
  fmtDuration,
  fmtRelativeTime,
  localeFor,
  normalizeLang,
} from './i18n.js';
import { normalizeWorkspaceList, resolveDefaultScope } from './scope.js';
import {
  ACTIVE_TABS,
  SCOPE_FILTERS,
  STATS_WINDOWS,
  type ActiveTab,
  type AppState,
  type BackendId,
  type BackendSelection,
  type ConfigPatch,
  type DelegationModel,
  type FollowupAction,
  type GatewayAuthType,
  type GatewayProtocol,
  type HistoryRecord,
  type Lang,
  type QueuedFollowup,
  type ResponsibilityOwner,
  type ResponsibilityPreset,
  type ResponsibilityRule,
  type SandboxMode,
  type ScopeFilter,
  type SessionTreeNode,
  type SourceFilter,
  type StatsWindow,
  type WaitMode,
  type WorkedBlock,
} from './types.js';
import { CHEV_DOWN_SVG } from './icons.js';
import {
  renderLiveFooter,
  renderLiveFilters,
  renderSettingsPane,
  renderTopBar,
} from './views/controls.js';
import { renderRolesPane } from './views/responsibilities.js';
import { renderReviewDrawerList, renderReviewDrawerShell } from './views/review-drawer.js';
import {
  buildDetailStreamItems,
  findSelectedSession,
  getReviewRunRecord,
  getSelectedRunRecord,
  renderDetailFooter,
  renderDetailHeader,
} from './views/run-detail.js';
import { getFilteredSessions, renderSessionTree } from './views/run-tree.js';
import {
  computeSinceIso,
  findCycleByKey,
  pickDefaultSegIndex,
  renderSegmentFootHtml,
  renderStatsPane,
} from './views/stats.js';
import { collectEffortOptions, renderStatusStrip } from './views/status-strip.js';
import { buildUpdateBannerState, updateInstallCommand } from './views/update-banner.js';
import { computeWorkedBlocks } from './worked-blocks.js';

const TREE_POLL_MS = 3000;
const STREAM_POLL_MS = 700;
const DOCTOR_POLL_MS = 60000;
const STATS_POLL_MS = 30000;
const UPDATE_POLL_MS = 30 * 60 * 1000;
const UPDATE_WAKE_THROTTLE_MS = 10 * 60 * 1000;
const UPDATE_MANUAL_FORCE_COOLDOWN_MS = 60 * 1000;
const UPDATE_RELOAD_POLL_MS = 600;
const UPDATE_RELOAD_MAX_ATTEMPTS = 25;
const UPDATE_PROGRESS_POLL_MS = 180;
const FOLLOWUP_QUEUE_STORAGE_KEY = 'agyHub.followupQueue';
const FOLLOWUP_QUEUE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function readStorage(key: string, fallback: string): string {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
      return localStorage.getItem(key) || fallback;
    }
  } catch {
    // Storage unavailable
  }
  return fallback;
}

function readPrefStorage(hubKey: string, legacyKey: string, fallback: string): string {
  const cur = readStorage(hubKey, '');
  if (cur) return cur;
  return readStorage(legacyKey, fallback);
}

function writeStorage(key: string, val: string): void {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(key, val);
    }
  } catch {
    // Storage unavailable
  }
}

function removeStorage(key: string): void {
  try {
    if (typeof localStorage !== 'undefined' && typeof localStorage.removeItem === 'function') {
      localStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable
  }
}

function workedSignature(blocks: WorkedBlock[]): string {
  return blocks.map((b) => `${b.id}:${b.event_count}:${b.duration_ms}`).join('|');
}

function getElById(id: string): HTMLElement | null {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null;
  return document.getElementById(id);
}

function queryEl<T extends HTMLElement = HTMLElement>(selector: string): T | null {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
  return document.querySelector(selector) as T | null;
}

function isFocusedWithin(container: HTMLElement | null): boolean {
  if (!container || typeof document === 'undefined') return false;
  const active = document.activeElement;
  if (!active || typeof container.contains !== 'function') return false;
  if (!container.contains(active)) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

function readSidecarConversationId(): string {
  if (typeof window === 'undefined') return '';
  const fromBridge = window.sidecar ? String(window.sidecar.conversationId || '').trim() : '';
  if (fromBridge) return fromBridge;
  try {
    if (window.location && typeof window.location.search === 'string') {
      return String(new URLSearchParams(window.location.search).get('conversationId') || '').trim();
    }
  } catch {
    // ignore URL parse error
  }
  return '';
}

function normalizeTabStorage(raw: string): ActiveTab {
  if (raw === 'overview') return 'live';
  return (ACTIVE_TABS as readonly string[]).includes(raw) ? (raw as ActiveTab) : 'live';
}

function renderFatal(err: unknown, lang: Lang = 'en'): void {
  const root = getElById('app');
  if (!root) return;
  const t = createTranslator(lang);
  const msg = err instanceof Error ? err.message : String(err);
  root.innerHTML = `<div class="error" role="alert"><b>${esc(t('fatalLoad'))}</b>${esc(msg)}</div>`;
}

async function boot(): Promise<void> {
  const root = getElById('app');
  if (!root) return;

  const navLang = typeof navigator !== 'undefined' ? (navigator.language || '') : '';
  const initialLang = detectDefaultLang(navLang, readPrefStorage('agyHub.lang', 'agyCodex.lang', ''));
  const initialConversationId = readSidecarConversationId();
  const storedWindow = readPrefStorage('agyHub.statsWindow', 'agyCodex.statsWindow', '7d');
  const initialWindow: StatsWindow = (STATS_WINDOWS as readonly string[]).includes(storedWindow)
    ? (storedWindow as StatsWindow)
    : '7d';

  const state: AppState = {
    lang: initialLang,
    activeTab: initialConversationId ? 'live' : normalizeTabStorage(readPrefStorage('agyHub.tab', 'agyCodex.tab', 'live')),
    doctor: null,
    doctorLoading: false,
    doctorError: '',
    sessions: [],
    stats: null,
    tabStats: null,
    quota: null,
    quotaFailed: false,
    quotaResuming: false,
    cycleRange: '1m',
    cycleDrill: null,
    tabStatsLoading: false,
    statsWindow: initialWindow,
    dataDir: '',
    runsVersion: '',
    activeCount: 0,
    conversationId: initialConversationId,
    conversations: {},
    workspaceUris: [],
    scopeFilter: initialConversationId ? 'conversation' : 'all',
    scopeManual: false,
    sourceFilter: '',
    onlyErrors: false,
    searchQuery: '',
    imeComposing: false,
    selectedRunId: '',
    stickToBottom: false,
    hasNewBelow: false,
    fullView: !initialConversationId && readPrefStorage('agyHub.fullView', 'agyCodex.fullView', '') === '1',
    mobilePane: 'master',
    reviewDrawerOpen: false,
    reviewFilter: '',
    collapsedSessions: new Set<string>(),
    collapsedConvGroups: new Set<string>(),
    collapsedProjectGroups: new Set<string>(),
    expandedShowAllSessions: new Set<string>(),
    expandedPrompts: new Set<string>(),
    openKeys: new Set<string>(),
    closedKeys: new Set<string>(),
    detailCache: new Map(),
    filesCache: new Map(),
    diffCache: new Map(),
    expandedDiffFiles: new Set<string>(),
    configSaving: false,
    configNoteKey: '',
    configNoteRaw: '',
    configNoteErr: false,
    quickMenu: '',
    settingsTimeoutCustomOpen: false,
    settingsTimeoutDraft: null,
    guardDirDraft: '',
    cancelConfirmRunId: '',
    cancellingRunId: '',
    followupAction: 'resume',
    followupDraft: '',
    followupModel: '',
    followupEffort: '',
    followupSandbox: '',
    followupSending: false,
    followupNote: '',
    followupNoteErr: false,
    followupQueue: [],
    copiedKey: '',
    updateInfo: null,
    updateState: 'idle',
    updateError: '',
    updatingVersion: '',
    updatePreviousVersion: '',
    updateProgress: null,
    dismissedUpdateVersion: readPrefStorage('agyHub.dismissedUpdate', 'agyCodex.dismissedUpdate', ''),
    responsibilities: null,
    respPreview: '',
    respPreviewOpen: false,
    respSaving: false,
    respNote: '',
    respNoteErr: false,
    respEditingRule: null,
    respIsNewRule: false,
    gateways: [],
    defaultGatewayId: 'codex-native',
    gatewayEditing: null,
    gatewayNote: '',
    gatewayNoteErr: false,
    gatewayTestingId: '',
    gatewayTestResult: null,
    runtimes: null,
    runtimesRegistry: '',
    runtimesProgress: null,
    runtimesChecking: false,
    runtimesNote: '',
    runtimesNoteErr: false,
    directComposerOpen: false,
    directPrompt: '',
    directCd: '',
    directBackend: 'auto',
    directGatewayId: '',
    directModel: '',
    directEffort: '',
    directSandbox: 'workspace-write',
    directSending: false,
    directNote: '',
    directNoteErr: false,
    wakeState: null,
    wakeToggleBusy: false,
    wakeNotice: '',
  };

  let t = createTranslator(state.lang);
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  let stripNoteTimer: ReturnType<typeof setTimeout> | null = null;
  let streamTimer: ReturnType<typeof setTimeout> | null = null;
  let liveTickTimer: ReturnType<typeof setInterval> | null = null;
  let updateProgressTimer: ReturnType<typeof setInterval> | null = null;
  let runtimeProgressTimer: ReturnType<typeof setInterval> | null = null;
  let updateProgressInFlight = false;
  let runtimeProgressInFlight = false;
  let lastUpdateCheckAt = 0;
  let lastManualUpdateForceAt = 0;
  let deferredRolesPatch = false;
  const detailInFlight = new Set<string>();
  const queueDispatching = new Set<string>();
  let runsInFlight = false;
  let runsSeq = 0;
  let doctorSeq = 0;
  let statsSeq = 0;
  let deferredSettingsPatch = false;
  let deferredStripPatch = false;
  let streamRenderedKey = '';
  let streamRenderedRunIds = new Set<string>();
  let renderRafId: number | ReturnType<typeof setTimeout> | null = null;
  let renderUseRaf = false;
  let followTarget: number | null = null;
  let lastStreamTop = 0;

  function persistFollowupQueue(): void {
    if (state.followupQueue.length === 0) {
      removeStorage(FOLLOWUP_QUEUE_STORAGE_KEY);
      return;
    }
    writeStorage(FOLLOWUP_QUEUE_STORAGE_KEY, JSON.stringify(state.followupQueue));
  }

  function loadFollowupQueue(): QueuedFollowup[] {
    const raw = readStorage(FOLLOWUP_QUEUE_STORAGE_KEY, '');
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      removeStorage(FOLLOWUP_QUEUE_STORAGE_KEY);
      return [];
    }
    if (!Array.isArray(parsed)) {
      removeStorage(FOLLOWUP_QUEUE_STORAGE_KEY);
      return [];
    }
    const now = Date.now();
    const valid: QueuedFollowup[] = [];
    let dropped = false;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') {
        dropped = true;
        continue;
      }
      const rec = item as Record<string, unknown>;
      const sessionKey = typeof rec.sessionKey === 'string' ? rec.sessionKey : '';
      const runId = typeof rec.runId === 'string' ? rec.runId : '';
      const note = typeof rec.note === 'string' ? rec.note : '';
      const model = typeof rec.model === 'string' ? rec.model : '';
      const effort = typeof rec.effort === 'string' ? rec.effort : '';
      const sandbox = typeof rec.sandbox === 'string' ? rec.sandbox : '';
      const queuedAt = typeof rec.queuedAt === 'string' ? rec.queuedAt : '';
      const ts = Date.parse(queuedAt);
      if (!note.trim() || (!sessionKey && !runId) || !Number.isFinite(ts) || now - ts > FOLLOWUP_QUEUE_MAX_AGE_MS) {
        dropped = true;
        continue;
      }
      valid.push({ sessionKey, runId, note, model, effort, sandbox, queuedAt });
    }
    if (dropped) {
      if (valid.length === 0) removeStorage(FOLLOWUP_QUEUE_STORAGE_KEY);
      else writeStorage(FOLLOWUP_QUEUE_STORAGE_KEY, JSON.stringify(valid));
    }
    return valid;
  }

  state.followupQueue = loadFollowupQueue();

  function applyDocumentLang(): void {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = localeFor(state.lang);
    }
  }

  function buildFullHtml(): string {
    const selectedRun = getSelectedRunRecord(state);
    const shellClasses = [
      'shell',
      state.fullView && selectedRun ? 'is-full-view' : '',
      state.mobilePane === 'detail' ? 'mobile-detail' : '',
    ].filter(Boolean).join(' ');

    const detailRes = buildDetailStreamItems(state, t);
    const streamHtml = detailRes.mode === 'items'
      ? detailRes.items.map((it) => it.html).join('\n')
      : (detailRes.emptyHtml || '');

    return [
      `<div id="shell-root" class="${shellClasses}">`,
      '  <aside class="master-pane">',
      `    <div id="region-bar">${renderTopBar(state, t)}</div>`,
      '    <div id="region-update-banner" class="update-banner" role="status" data-testid="update-banner" hidden></div>',
      `    <div id="region-strip">${renderStatusStrip(state, t)}</div>`,
      `    <div class="pane" id="pane-live" role="tabpanel" aria-labelledby="tab-live"${state.activeTab === 'live' ? '' : ' hidden'}>`,
      '      <div id="region-quota-banner" class="update-banner is-err" role="status" data-testid="quota-guard-banner" hidden></div>',
      `      <div id="region-filters">${renderLiveFilters(state, t)}</div>`,
      `      <div id="region-session-list">${renderSessionTree(state, t)}</div>`,
      '    </div>',
      `    <div class="pane" id="pane-roles" role="tabpanel" aria-labelledby="tab-roles" data-testid="roles-pane"${state.activeTab === 'roles' ? '' : ' hidden'}>${renderRolesPane(state, t)}</div>`,
      `    <div class="pane" id="pane-stats" role="tabpanel" aria-labelledby="tab-stats" data-testid="stats-pane"${state.activeTab === 'stats' ? '' : ' hidden'}>${renderStatsPane(state, t)}</div>`,
      `    <div class="pane" id="pane-settings" role="tabpanel" aria-labelledby="tab-settings" data-testid="settings-pane"${state.activeTab === 'settings' ? '' : ' hidden'}>${renderSettingsPane(state, t)}</div>`,
      `    <div id="region-live-footer">${renderLiveFooter(state, t)}</div>`,
      '  </aside>',
      '  <section class="detail-pane" data-testid="run-detail">',
      `    <header class="detail-bar" id="region-detail-bar">${renderDetailHeader(state, t)}</header>`,
      `    <div class="detail-stream" id="region-detail-stream" data-testid="detail-stream">${streamHtml}</div>`,
      `    <button type="button" id="jump-latest-btn" class="jump-latest-btn" data-action="jump-latest" data-testid="jump-latest-btn"${state.hasNewBelow && selectedRun?.status === 'running' && !state.stickToBottom ? '' : ' hidden'}>${CHEV_DOWN_SVG}<span>${esc(t('jumpToLatest'))}</span></button>`,
      `    <footer class="detail-foot" id="region-detail-foot">${renderDetailFooter(state, t)}</footer>`,
      `    <aside class="review-drawer" id="region-review-drawer" data-testid="review-drawer" role="dialog" aria-modal="false"${state.reviewDrawerOpen && selectedRun ? '' : ' hidden'}>`,
      renderReviewDrawerShell(selectedRun, state, t),
      '    </aside>',
      '  </section>',
      '</div>',
    ].join('\n');
  }

  function syncComposerHeight(): void {
    const ta = getElById('followup-input') as HTMLTextAreaElement | null;
    if (!ta || !ta.style) return;
    ta.style.height = 'auto';
    if (ta.scrollHeight > 0) {
      ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
    }
  }

  function focusComposerEnd(): void {
    const inp = getElById('followup-input') as HTMLTextAreaElement | null;
    if (!inp) return;
    inp.focus();
    const len = inp.value.length;
    if (typeof inp.setSelectionRange === 'function') {
      inp.setSelectionRange(len, len);
    }
  }

  function renderUpdateBanner(): void {
    const el = getElById('region-update-banner');
    if (!el) return;
    const res = buildUpdateBannerState(state, t);
    el.classList?.toggle('is-err', res.isErr);
    el.classList?.toggle('is-progress', res.isProgress);
    if (!res.visible) {
      el.hidden = true;
      if (el.innerHTML !== '') el.innerHTML = '';
      return;
    }
    if (res.isProgress) {
      const existingBar = el.querySelector?.('[data-update-progress]') as HTMLElement | null;
      const existingLabel = existingBar ? el.querySelector?.('[data-update-label]') : null;
      const existingPct = existingBar ? el.querySelector?.('[data-update-pct]') : null;
      const existingFill = existingBar ? (el.querySelector?.('[data-update-fill]') as HTMLElement | null) : null;
      if (existingBar && existingLabel && existingPct && existingFill) {
        existingLabel.textContent = res.progressLabel || '';
        existingPct.textContent = res.progressPctText || '';
        if (res.progressPct !== null && res.progressPct !== undefined) {
          existingBar.setAttribute('aria-valuenow', String(res.progressPct));
          existingFill.classList.remove('is-indeterminate');
          if (existingFill.style) existingFill.style.width = `${res.progressPct}%`;
        } else {
          existingBar.removeAttribute('aria-valuenow');
          existingFill.classList.add('is-indeterminate');
          if (existingFill.style) existingFill.style.width = '';
        }
        existingFill.classList.toggle('is-done', Boolean(res.progressDone));
        el.hidden = false;
        return;
      }
    }
    el.innerHTML = res.html;
    el.hidden = false;
  }

  function formatQuotaResetLocal(resetsAt: number): string {
    if (!Number.isFinite(resetsAt) || resetsAt <= 0) return '—';
    try {
      return new Date(resetsAt).toLocaleString(localeFor(state.lang), {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    } catch {
      return new Date(resetsAt).toISOString();
    }
  }

  function renderQuotaBanner(): void {
    const el = getElById('region-quota-banner');
    if (!el) return;
    const guard = state.doctor?.quota_guard;
    const active = Boolean(guard?.paused && guard.resets_at > Date.now());
    if (!active || !guard) {
      el.hidden = true;
      patchRegion(el, '', 'hidden');
      return;
    }
    const resetText = formatQuotaResetLocal(guard.resets_at);
    const btnText = state.quotaResuming ? t('quotaPausedResuming') : t('quotaPausedResume');
    const html = `<span class="update-msg num"><span class="update-dot is-err" aria-hidden="true"></span><span class="ellipsis">${esc(t('quotaPausedBanner', resetText))}</span></span>`
      + `<span class="update-acts"><button type="button" class="update-install-btn" data-action="resume-quota-guard" data-testid="quota-resume-btn"${state.quotaResuming ? ' disabled' : ''}>${esc(btnText)}</button></span>`;
    el.hidden = false;
    patchRegion(el, html, html);
  }

  async function resumeQuotaGuard(): Promise<void> {
    if (state.quotaResuming) return;
    state.quotaResuming = true;
    renderQuotaBanner();
    try {
      await resumeQuotaGuardApi();
      await loadDoctor(true);
    } finally {
      state.quotaResuming = false;
      render();
    }
  }

  function stopUpdateProgressPoll(): void {
    if (updateProgressTimer !== null && typeof clearInterval === 'function') {
      clearInterval(updateProgressTimer);
      updateProgressTimer = null;
    }
    updateProgressInFlight = false;
  }

  async function pollUpdateProgressOnce(): Promise<void> {
    if (state.updateState !== 'installing' || updateProgressInFlight) return;
    updateProgressInFlight = true;
    try {
      const res = await fetchUpdateProgress();
      if (state.updateState !== 'installing') return;
      if (res && typeof res === 'object' && res.stage && res.stage !== 'idle') {
        if (res.active || res.stage === 'restarting' || res.stage === 'done') {
          state.updateProgress = res;
          renderUpdateBanner();
        }
      }
    } catch {
      // progress poll is best-effort
    } finally {
      updateProgressInFlight = false;
    }
  }

  function startUpdateProgressPoll(): void {
    stopUpdateProgressPoll();
    if (typeof setInterval === 'function') {
      updateProgressTimer = setInterval(() => {
        void pollUpdateProgressOnce();
      }, UPDATE_PROGRESS_POLL_MS);
    }
  }

  function reloadPanel(): boolean {
    if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
      window.location.reload();
      return true;
    }
    return false;
  }

  async function waitForUpdatedReload(targetVer: string, prevVer: string): Promise<void> {
    await new Promise((r) => setTimeout(r, 500));
    for (let i = 0; i < UPDATE_RELOAD_MAX_ATTEMPTS; i += 1) {
      try {
        const res = await fetchUpdateStatus(false);
        if (res && typeof res === 'object' && !res.error) {
          const cur = res.current_version ? String(res.current_version) : '';
          if ((targetVer && cur === targetVer) || (!res.update_available && cur && cur !== prevVer)) {
            if (reloadPanel()) return;
            break;
          }
        }
      } catch {
        // sidecar restarting: ignore transient connection failures
      }
      await new Promise((r) => setTimeout(r, UPDATE_RELOAD_POLL_MS));
    }
    state.updateState = 'restart-needed';
    renderUpdateBanner();
  }

  async function installUpdate(): Promise<void> {
    if (state.updateState === 'installing' || state.updateState === 'reloading') return;
    const targetVer = state.updateInfo?.latest_version ? String(state.updateInfo.latest_version) : state.updatingVersion;
    const prevVer = state.updateInfo?.current_version ? String(state.updateInfo.current_version) : state.updatePreviousVersion;
    state.updateState = 'installing';
    state.updateError = '';
    state.updatingVersion = targetVer || '';
    state.updatePreviousVersion = prevVer || '';
    state.updateProgress = { active: true, stage: 'checking', pct: null, loaded: 0, total: null, files_done: 0, files_total: 0 };
    state.dismissedUpdateVersion = '';
    removeStorage('agyHub.dismissedUpdate');
    removeStorage('agyCodex.dismissedUpdate');
    renderUpdateBanner();
    startUpdateProgressPoll();
    try {
      const res = await installUpdateApi(targetVer || undefined);
      stopUpdateProgressPoll();
      if (!res || res.error || !res.ok) {
        throw new Error((res && (res.message || res.error)) || 'Update failed');
      }
      const resolvedVer = res.version ? String(res.version) : state.updatingVersion;
      state.updatingVersion = resolvedVer;
      if (!res.updated) {
        state.updateProgress = null;
        if (!reloadPanel()) {
          state.updateState = 'restart-needed';
          renderUpdateBanner();
        }
        return;
      }
      state.updateProgress = { active: true, stage: 'restarting', pct: 100 };
      state.updateState = 'reloading';
      renderUpdateBanner();
      await waitForUpdatedReload(resolvedVer, prevVer || (res.previous_version ? String(res.previous_version) : ''));
    } catch (err) {
      stopUpdateProgressPoll();
      state.updateProgress = null;
      state.updateState = 'error';
      state.updateError = err instanceof Error ? err.message : String(err);
      renderUpdateBanner();
    }
  }

  async function checkUpdate(refresh = false): Promise<void> {
    if (state.updateState === 'installing' || state.updateState === 'reloading' || state.updateState === 'restart-needed') {
      return;
    }
    const nowMs = Date.now();
    lastUpdateCheckAt = nowMs;
    if (refresh) lastManualUpdateForceAt = nowMs;
    try {
      const res = await fetchUpdateStatus(refresh);
      if (res && typeof res === 'object' && !res.error) {
        state.updateInfo = res;
        if (state.updateState === 'error' && !res.update_available) {
          state.updateState = 'idle';
          state.updateError = '';
        }
        renderUpdateBanner();
      }
    } catch {
      // update check is best-effort and never blocks panel startup
    }
  }

  async function copyUpdateCommand(btn: HTMLElement | null): Promise<void> {
    const cmd = updateInstallCommand();
    const ok = await copyText(cmd);
    if (ok && btn) {
      btn.textContent = t('copied');
      setTimeout(() => {
        const curBtn = getElById('region-update-banner')?.querySelector('[data-copy-update]');
        if (curBtn) curBtn.textContent = t('copyUpdateCmd');
      }, 1500);
    }
  }

  function cancelScheduledRender(): void {
    if (renderRafId === null) return;
    if (renderUseRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(renderRafId as number);
    } else if (!renderUseRaf && typeof clearTimeout === 'function') {
      clearTimeout(renderRafId as ReturnType<typeof setTimeout>);
    }
    renderRafId = null;
  }

  function scheduleRender(): void {
    if (renderRafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      renderUseRaf = true;
      renderRafId = requestAnimationFrame(() => {
        renderRafId = null;
        render();
      });
    } else if (typeof setTimeout === 'function') {
      renderUseRaf = false;
      renderRafId = setTimeout(() => {
        renderRafId = null;
        render();
      }, 16);
    } else {
      render();
    }
  }

  function render(forceInteractive = false): void {
    cancelScheduledRender();
    const shellRoot = getElById('shell-root');
    const stripEl = getElById('region-strip');

    if (!shellRoot || !stripEl) {
      root!.innerHTML = buildFullHtml();
      const drawerList = getElById('review-drawer-list');
      if (drawerList) {
        drawerList.innerHTML = renderReviewDrawerList(getSelectedRunRecord(state), state, t);
      }
      renderUpdateBanner();
      renderQuotaBanner();
      syncComposerHeight();
      updateLiveDurations();
      updateRelativeTimes();
      return;
    }

    const selectedRun = getSelectedRunRecord(state);
    shellRoot.className = [
      'shell',
      state.fullView && selectedRun ? 'is-full-view' : '',
      state.mobilePane === 'detail' ? 'mobile-detail' : '',
    ].filter(Boolean).join(' ');

    const barHtml = renderTopBar(state, t);
    patchRegion(getElById('region-bar'), barHtml, `${state.activeTab}:${state.doctorLoading}:${state.lang}`);

    if (!forceInteractive && isFocusedWithin(stripEl)) {
      deferredStripPatch = true;
    } else {
      deferredStripPatch = false;
      const stripHtml = renderStatusStrip(state, t);
      patchRegion(stripEl, stripHtml, stripHtml);
    }

    const paneLive = getElById('pane-live');
    const paneRoles = getElById('pane-roles');
    const paneStats = getElById('pane-stats');
    const paneSettings = getElById('pane-settings');
    if (paneLive) paneLive.hidden = state.activeTab !== 'live';
    if (paneRoles) paneRoles.hidden = state.activeTab !== 'roles';
    if (paneStats) paneStats.hidden = state.activeTab !== 'stats';
    if (paneSettings) paneSettings.hidden = state.activeTab !== 'settings';

    if (state.activeTab === 'live') {
      const filtersEl = getElById('region-filters');
      if (forceInteractive || (!isFocusedWithin(filtersEl) && !state.imeComposing)) {
        const filtersHtml = renderLiveFilters(state, t);
        patchRegion(filtersEl, filtersHtml, `${state.scopeFilter}:${state.sourceFilter}:${state.onlyErrors}:${state.lang}`);
        const searchInput = getElById('session-search-input') as HTMLInputElement | null;
        if (searchInput && searchInput.value !== state.searchQuery) {
          searchInput.value = state.searchQuery;
        }
      }

      patchSessionList();
    }

    const liveFootHtml = renderLiveFooter(state, t);
    patchRegion(getElById('region-live-footer'), liveFootHtml, liveFootHtml);

    if (state.activeTab === 'roles' && paneRoles) {
      if (!forceInteractive && isFocusedWithin(paneRoles)) {
        deferredRolesPatch = true;
      } else {
        deferredRolesPatch = false;
        const rolesHtml = renderRolesPane(state, t);
        patchRegion(paneRoles, rolesHtml, rolesHtml);
      }
    }

    if (state.activeTab === 'stats' && paneStats) {
      const statsHtml = renderStatsPane(state, t);
      patchRegion(paneStats, statsHtml, statsHtml);
    }

    if (state.activeTab === 'settings' && paneSettings) {
      if (!forceInteractive && isFocusedWithin(paneSettings)) {
        deferredSettingsPatch = true;
      } else {
        deferredSettingsPatch = false;
        const settingsHtml = renderSettingsPane(state, t);
        patchRegion(paneSettings, settingsHtml, settingsHtml);
      }
    }

    const detailBarHtml = renderDetailHeader(state, t);
    patchRegion(getElById('region-detail-bar'), detailBarHtml, detailBarHtml);

    const streamEl = getElById('region-detail-stream');
    const selectedSess = findSelectedSession(state);
    const activeStreamId = selectedSess?.session_key || state.selectedRunId;
    if (streamEl) {
      const prevScrollHeight = streamEl.scrollHeight;
      const prevChildCount = streamEl.children.length;
      const detailRes = buildDetailStreamItems(state, t);
      const currentRunIds = selectedSess && selectedSess.runs.length > 0
        ? selectedSess.runs.map((r) => r.run_id)
        : (state.selectedRunId ? [state.selectedRunId] : []);
      const exactSameStream = streamRenderedKey === `items:${activeStreamId}`;
      const sameSessionByRun = !exactSameStream
        && streamRenderedKey.startsWith('items:')
        && currentRunIds.some((rid) => streamRenderedRunIds.has(rid));
      const sameStream = exactSameStream || sameSessionByRun;
      if (!sameStream) followTarget = null;

      if (detailRes.mode === 'items') {
        if (!sameStream) {
          streamEl.innerHTML = '';
        }
        streamRenderedKey = `items:${activeStreamId}`;
        streamRenderedRunIds = new Set(currentRunIds);
        reconcileChildren(streamEl, detailRes.items);
      } else {
        streamRenderedKey = `empty:${detailRes.mode}:${activeStreamId}`;
        streamRenderedRunIds = new Set();
        if (forceInteractive || !state.directComposerOpen || !isFocusedWithin(streamEl)) {
          patchRegion(streamEl, detailRes.emptyHtml || '', `${streamRenderedKey}:${detailRes.emptyHtml}`);
        }
      }

      streamEl.classList.toggle('is-following', state.stickToBottom);
      if (state.stickToBottom) {
        const bottom = Math.max(0, streamEl.scrollHeight - streamEl.clientHeight);
        if (bottom !== followTarget && Math.abs(bottom - streamEl.scrollTop) > 1) {
          lastStreamTop = streamEl.scrollTop;
          followTarget = bottom;
          streamEl.scrollTo({ top: bottom, behavior: sameStream ? 'auto' : 'instant' });
        }
        state.hasNewBelow = false;
      } else {
        followTarget = null;
        if (
          selectedRun?.status === 'running'
          && (streamEl.scrollHeight > prevScrollHeight + 4 || streamEl.children.length > prevChildCount)
        ) {
          state.hasNewBelow = true;
        }
      }
    }

    const jumpBtn = getElById('jump-latest-btn');
    if (jumpBtn) {
      const showJump = Boolean(state.hasNewBelow && selectedRun?.status === 'running' && !state.stickToBottom);
      jumpBtn.hidden = !showJump;
      const jumpHtml = `${CHEV_DOWN_SVG}<span>${esc(t('jumpToLatest'))}</span>`;
      patchRegion(jumpBtn, jumpHtml, `${state.lang}`);
    }

    const detailFootEl = getElById('region-detail-foot');
    const footContext = selectedRun ? selectedRun.run_id + ':' + selectedRun.status : '';
    if (detailFootEl && (detailFootEl.dataset.context !== footContext || forceInteractive || !isFocusedWithin(detailFootEl))) {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const hadComposerFocus = Boolean(activeEl && activeEl.id === 'followup-input');
      const prevSelStart = hadComposerFocus ? (activeEl as HTMLTextAreaElement).selectionStart : null;
      const prevSelEnd = hadComposerFocus ? (activeEl as HTMLTextAreaElement).selectionEnd : null;
      detailFootEl.dataset.context = footContext;
      const footHtml = renderDetailFooter(state, t);
      const patched = patchRegion(detailFootEl, footHtml, footHtml);
      if (patched && hadComposerFocus) {
        const nextInp = getElById('followup-input') as HTMLTextAreaElement | null;
        if (nextInp && !nextInp.disabled) {
          nextInp.focus();
          if (prevSelStart !== null && prevSelEnd !== null && typeof nextInp.setSelectionRange === 'function') {
            const maxLen = nextInp.value.length;
            nextInp.setSelectionRange(Math.min(prevSelStart, maxLen), Math.min(prevSelEnd, maxLen));
          }
        }
      }
    }

    const drawerEl = getElById('region-review-drawer');
    if (drawerEl) {
      const reviewRun = getReviewRunRecord(state);
      const shouldShow = Boolean(state.reviewDrawerOpen && reviewRun);
      drawerEl.hidden = !shouldShow;
      if (shouldShow) {
        const cachedFiles = state.filesCache.get(reviewRun!.run_id);
        const noRepo = Boolean(cachedFiles && !cachedFiles.loading && !cachedFiles.ok && cachedFiles.error === 'no_repo');
        const shellSig = `${reviewRun!.run_id}:${reviewRun!.changed_files_count}:${noRepo}:${state.lang}:${state.copiedKey === 'drawer:paths'}`;
        if (drawerEl.dataset.shellSig !== shellSig) {
          drawerEl.innerHTML = renderReviewDrawerShell(reviewRun, state, t);
          drawerEl.dataset.shellSig = shellSig;
        }
        const listEl = getElById('review-drawer-list');
        if (listEl) {
          const listHtml = renderReviewDrawerList(reviewRun, state, t);
          patchRegion(listEl, listHtml, listHtml);
        }
      } else {
        drawerEl.dataset.shellSig = '';
      }
    }

    renderUpdateBanner();
    renderQuotaBanner();
    syncComposerHeight();
    updateLiveDurations();
    updateRelativeTimes();
  }

  function ensureSelection(preferFiltered = false): void {
    const filtered = getFilteredSessions(state);
    if (state.selectedRunId) {
      const matchedAll = state.sessions.find((s) =>
        (s.runs || []).some((r) => r.run_id === state.selectedRunId)
      );
      const matchedFiltered = filtered.find((s) =>
        (s.runs || []).some((r) => r.run_id === state.selectedRunId)
      );
      if (matchedAll && (!preferFiltered || matchedFiltered)) {
        const activeSess = matchedFiltered ?? matchedAll;
        if (activeSess.latest_run_id && activeSess.latest_run_id !== state.selectedRunId) {
          state.selectedRunId = activeSess.latest_run_id;
          if (isSelectedRunRunning()) state.stickToBottom = true;
        }
        return;
      }
    }
    const firstSess = filtered[0];
    const nextId = firstSess?.latest_run_id || firstSess?.runs?.[0]?.run_id || '';
    if (!nextId) {
      state.fullView = false;
      state.reviewDrawerOpen = false;
    }
    if (nextId !== state.selectedRunId) {
      resetFollowup();
      state.selectedRunId = nextId;
      state.stickToBottom = isSelectedRunRunning();
      state.hasNewBelow = false;
    }
  }

  function patchSessionList(): void {
    const listHtml = renderSessionTree(state, t);
    const treeSig = listHtml.replace(
      /(<span\b[^>]*\bdata-relative-ts="[^"]*"[^>]*>)[^<]*(<\/span>)/g,
      '$1$2'
    );
    patchTree(getElById('region-session-list'), listHtml, treeSig);
  }

  function updateRelativeTimes(): void {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const els = document.querySelectorAll('[data-relative-ts]');
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i] as HTMLElement;
      const iso = el.getAttribute('data-relative-ts') || '';
      const nextText = fmtRelativeTime(iso, t);
      if (el.textContent !== nextText) {
        el.textContent = nextText;
      }
    }
  }

  function updateLiveDurations(): void {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    const now = Date.now();
    const els = document.querySelectorAll('[data-live-start]');
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i] as HTMLElement;
      const startIso = el.getAttribute('data-live-start') || '';
      const started = Date.parse(startIso);
      const offsetRaw = Number(el.getAttribute('data-live-offset') || '0');
      const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
      const ms = (Number.isFinite(started) ? Math.max(0, now - started) : 0) + offset;
      const nextText = fmtDuration(ms, state.lang);
      if (el.textContent !== nextText) {
        el.textContent = nextText;
      }
    }
  }

  function anyRunRunning(): boolean {
    if (isSelectedRunRunning()) return true;
    return state.sessions.some((s) => s.status === 'running' || (s.runs || []).some((r) => r.status === 'running'));
  }

  function syncLiveTicker(): void {
    const running = anyRunRunning();
    if (running) {
      if (liveTickTimer === null && typeof setInterval === 'function') {
        liveTickTimer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          if (!anyRunRunning()) {
            syncLiveTicker();
            return;
          }
          updateLiveDurations();
        }, 1000);
      }
    } else if (liveTickTimer !== null && typeof clearInterval === 'function') {
      clearInterval(liveTickTimer);
      liveTickTimer = null;
    }
  }

  function isSelectedRunRunning(): boolean {
    if (!state.selectedRunId) return false;
    const cachedRun = state.detailCache.get(state.selectedRunId)?.run;
    if (cachedRun) return cachedRun.status === 'running';
    for (const s of state.sessions) {
      for (const r of s.runs || []) {
        if (r.run_id === state.selectedRunId) return r.status === 'running';
      }
    }
    return false;
  }

  function scheduleStreamPoll(): void {
    if (streamTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    if (typeof setTimeout !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!state.selectedRunId || !isSelectedRunRunning()) return;
    streamTimer = setTimeout(() => {
      streamTimer = null;
      void loadRunDetail(state.selectedRunId, false);
    }, STREAM_POLL_MS);
  }

  async function loadWorkspaceUris(): Promise<void> {
    if (typeof window === 'undefined' || !window.sidecar || typeof window.sidecar.getWorkspaceUris !== 'function') {
      return;
    }
    try {
      const uris = await window.sidecar.getWorkspaceUris();
      if (Array.isArray(uris)) {
        state.workspaceUris = normalizeWorkspaceList(uris);
      }
    } catch {
      // Ignore host workspace lookup error
    }
  }

  async function loadDoctor(force = false): Promise<void> {
    const seq = ++doctorSeq;
    state.doctorLoading = true;
    try {
      const report = await fetchDoctor(force);
      if (seq === doctorSeq) {
        state.doctor = report;
        state.doctorError = '';
      }
    } catch (err) {
      if (seq === doctorSeq) {
        state.doctorError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (seq === doctorSeq) {
        state.doctorLoading = false;
      }
    }
  }

  async function loadResponsibilities(): Promise<void> {
    try {
      const res = await fetchResponsibilities();
      if (res?.ok && res.config) {
        state.responsibilities = res.config;
        state.respPreview = res.compiled_preview || '';
      }
    } catch {
      // Ignore transient error
    }
  }

  async function loadGateways(): Promise<void> {
    try {
      const res = await fetchGateways();
      if (res?.ok && Array.isArray(res.gateways)) {
        state.gateways = res.gateways;
        state.defaultGatewayId = res.default_gateway_id || 'codex-native';
      }
    } catch {
      // Ignore transient error
    }
  }

  function stopRuntimeProgressPoll(): void {
    if (runtimeProgressTimer !== null && typeof clearInterval === 'function') {
      clearInterval(runtimeProgressTimer);
    }
    runtimeProgressTimer = null;
    runtimeProgressInFlight = false;
  }

  function startRuntimeProgressPoll(): void {
    stopRuntimeProgressPoll();
    if (typeof setInterval !== 'function') return;
    runtimeProgressTimer = setInterval(() => {
      if (runtimeProgressInFlight) return;
      runtimeProgressInFlight = true;
      void fetchRuntimeProgress()
        .then((prog) => {
          state.runtimesProgress = prog;
          render();
          if (!prog.active) {
            stopRuntimeProgressPoll();
          }
        })
        .catch(() => {
          // Wait for main request to finish
        })
        .finally(() => {
          runtimeProgressInFlight = false;
        });
    }, 350);
  }

  async function loadRuntimes(force = false): Promise<void> {
    try {
      const res = await fetchRuntimes(force);
      if (res?.ok && res.backends) {
        state.runtimes = res.backends;
        state.runtimesRegistry = res.registry || '';
        if (res.progress) state.runtimesProgress = res.progress;
        renderUpdateBanner();
      }
    } catch {
      // Ignore transient error
    }
  }

  async function runRuntimeAction(fn: () => ReturnType<typeof installRuntimeApi>): Promise<void> {
    state.runtimesNote = '';
    state.runtimesNoteErr = false;
    state.runtimesProgress = {
      active: true,
      backend: 'all',
      stage: 'installing',
      message: 'Installing…',
      pct: 10,
      updated_at: Date.now(),
    };
    render(true);
    startRuntimeProgressPoll();
    try {
      const res = await fn();
      stopRuntimeProgressPoll();
      state.runtimesProgress = {
        active: false,
        backend: null,
        stage: res.ok ? 'done' : 'error',
        message: res.ok ? 'Ready' : (res.results?.find((r) => !r.ok)?.error || 'Operation failed'),
        pct: res.ok ? 100 : 0,
        updated_at: Date.now(),
      };
      if (res.backends) {
        state.runtimes = res.backends;
        state.runtimesRegistry = res.registry || state.runtimesRegistry;
      }
      state.runtimesNote = res.ok ? t('saved') : (res.results?.find((r) => !r.ok)?.error || t('doctorErr'));
      state.runtimesNoteErr = !res.ok;
      renderUpdateBanner();
      await loadDoctor(true);
    } catch (err) {
      stopRuntimeProgressPoll();
      state.runtimesProgress = null;
      state.runtimesNote = err instanceof Error ? err.message : String(err);
      state.runtimesNoteErr = true;
    }
    render(true);
  }

  async function saveResponsibilitiesObject(nextCfg: NonNullable<AppState['responsibilities']>): Promise<void> {
    state.respSaving = true;
    state.respNote = t('saving');
    state.respNoteErr = false;
    render(true);
    try {
      const res = await saveResponsibilitiesApi(nextCfg);
      if (!res?.ok) throw new Error('Save failed');
      state.responsibilities = res.config;
      state.respPreview = res.compiled_preview || '';
      state.respNote = t('rolesSavedNote');
      state.respNoteErr = false;
      state.respEditingRule = null;
      state.respIsNewRule = false;
      await loadDoctor(true);
    } catch (err) {
      state.respNote = err instanceof Error ? err.message : String(err);
      state.respNoteErr = true;
    } finally {
      state.respSaving = false;
      render(true);
    }
  }

  async function submitDirectRun(): Promise<void> {
    const promptEl = getElById('direct-prompt-input') as HTMLTextAreaElement | null;
    const cdEl = getElById('direct-cd-input') as HTMLInputElement | null;
    const modelEl = getElById('direct-model-input') as HTMLInputElement | null;
    const prompt = (promptEl ? promptEl.value : state.directPrompt).trim();
    const cd = (cdEl ? cdEl.value : (state.directCd || state.workspaceUris[0] || '')).trim();
    const model = (modelEl ? modelEl.value : state.directModel).trim();
    if (!prompt || !cd) {
      state.directNote = !prompt ? t('directPromptPh') : t('directCdPh');
      state.directNoteErr = true;
      render(true);
      return;
    }
    state.directPrompt = prompt;
    state.directCd = cd;
    state.directModel = model;
    state.directSending = true;
    state.directNote = '';
    state.directNoteErr = false;
    render(true);
    try {
      const res = await sendDirectRunApi({
        prompt,
        cd,
        backend: state.directBackend || undefined,
        gateway_id: state.directGatewayId || undefined,
        model: model || undefined,
        reasoning_effort: state.directEffort || undefined,
        sandbox: state.directSandbox,
        conversation_id: state.conversationId || undefined,
      });
      if (!res?.ok || !res.run_id) {
        throw new Error(res?.message || res?.error || 'Direct launch failed');
      }
      state.directSending = false;
      state.directComposerOpen = false;
      state.directPrompt = '';
      state.directNote = t('directSentNote');
      state.directNoteErr = false;
      await loadRuns(true);
      selectRun(res.run_id, true);
    } catch (err) {
      state.directSending = false;
      state.directNote = err instanceof Error ? err.message : String(err);
      state.directNoteErr = true;
      render(true);
    }
  }

  async function loadRunFilesIfNeeded(runId: string, force = false): Promise<void> {
    if (!runId) return;
    const existing = state.filesCache.get(runId);
    if (!force && existing && (existing.loading || existing.ok)) return;

    const run = state.detailCache.get(runId)?.run ?? getReviewRunRecord(state);
    const changedCount = run?.changed_files_count || (run?.changed_files?.length ?? 0);
    if (changedCount === 0) return;

    state.filesCache.set(runId, { loading: true, ok: false, files: [] });
    try {
      const res = await fetchRunFiles(runId);
      state.filesCache.set(runId, {
        loading: false,
        ok: Boolean(res?.ok),
        cd: res?.cd,
        files: Array.isArray(res?.files) ? res.files : [],
        note: res?.note,
        error: res?.error,
        message: res?.message,
      });
    } catch (err) {
      state.filesCache.set(runId, {
        loading: false,
        ok: false,
        files: [],
        error: 'failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    if (isRunInSelectedSession(runId)) render();
  }

  async function loadFileDiff(runId: string, filePath: string): Promise<void> {
    const diffKey = `${runId}:${filePath}`;
    const existing = state.diffCache.get(diffKey);
    if (existing && (existing.loading || existing.ok)) return;

    state.diffCache.set(diffKey, { loading: true, ok: false, diff: '', truncated: false, untracked: false });
    render();
    try {
      const res = await fetchRunDiff(runId, filePath);
      state.diffCache.set(diffKey, {
        loading: false,
        ok: Boolean(res?.ok),
        diff: String(res?.diff || ''),
        truncated: Boolean(res?.truncated),
        untracked: Boolean(res?.untracked),
        error: res?.message || res?.error,
      });
    } catch (err) {
      state.diffCache.set(diffKey, {
        loading: false,
        ok: false,
        diff: '',
        truncated: false,
        untracked: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    render();
  }

  function resetForConversationLaunch(conversationId: string): void {
    state.conversationId = conversationId;
    state.activeTab = 'live';
    state.scopeFilter = 'conversation';
    state.scopeManual = false;
    state.sourceFilter = '';
    state.onlyErrors = false;
    state.searchQuery = '';
    state.mobilePane = 'master';
    state.fullView = false;
    state.reviewDrawerOpen = false;
    state.reviewFilter = '';
    state.quickMenu = '';
    state.cancelConfirmRunId = '';
    state.runsVersion = '';
    ensureSelection(true);
    render(true);
  }

  async function loadRuns(preferFiltered = false, force = false): Promise<boolean> {
    if (runsInFlight && !force) return false;
    const seq = ++runsSeq;
    runsInFlight = true;
    let shouldProcessQueue = false;
    try {
      const nextCid = readSidecarConversationId() || state.conversationId;
      const cidChanged = Boolean(nextCid && nextCid !== state.conversationId);
      if (cidChanged) resetForConversationLaunch(nextCid);
      const since = force ? '' : state.runsVersion;
      const data = await fetchRuns(100, state.conversationId, since);
      if (seq !== runsSeq) return false;
      if (data.unchanged) {
        if (typeof data.version === 'string') {
          state.runsVersion = data.version;
        }
        return false;
      }
      state.runsVersion = typeof data.version === 'string' ? data.version : '';
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      state.stats = data.stats ?? null;
      state.dataDir = data.data_dir || '';
      state.activeCount = typeof data.active_count === 'number' ? data.active_count : 0;
      if (data.conversations && typeof data.conversations === 'object') {
        state.conversations = data.conversations;
      }
      if (!state.scopeManual) {
        state.scopeFilter = resolveDefaultScope(
          state.sessions,
          state.conversationId,
          state.workspaceUris,
          state.conversations
        );
      }
      ensureSelection(preferFiltered || cidChanged);
      syncLiveTicker();
      shouldProcessQueue = true;
      return true;
    } catch {
      // Keep previous runs on transient failure
      return false;
    } finally {
      if (seq === runsSeq) runsInFlight = false;
      if (shouldProcessQueue) {
        void processFollowupQueue();
      }
    }
  }

  let wakeNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  function loadWakeState(): Promise<void> {
    return fetchCodexWakeStatus().then((res) => {
      if (res && res.wake) {
        state.wakeState = res.wake;
        if (state.activeTab === 'stats') render();
      }
    }).catch(() => {
      // ignore if wake endpoint unavailable
    });
  }

  async function toggleCodexAutoWake(): Promise<void> {
    if (state.wakeToggleBusy || state.wakeState?.in_flight) return;
    const nextAuto = !Boolean(state.wakeState?.auto);
    state.wakeToggleBusy = true;
    state.wakeNotice = '';
    if (wakeNoticeTimer) {
      clearTimeout(wakeNoticeTimer);
      wakeNoticeTimer = null;
    }
    render();
    try {
      const res = await setCodexAutoWakeApi(nextAuto);
      if (res.wake) state.wakeState = res.wake;
      if (!res.ok) {
        state.wakeNotice = res.message || res.error || 'Failed to update auto-wake setting';
      } else if (nextAuto && res.wake?.pending && !res.wake?.in_flight) {
        setTimeout(() => { void loadWakeState(); }, 2500);
      }
    } catch (err) {
      state.wakeNotice = err instanceof Error ? err.message : String(err);
    } finally {
      state.wakeToggleBusy = false;
      render();
      if (state.wakeNotice) {
        wakeNoticeTimer = setTimeout(() => {
          state.wakeNotice = '';
          if (state.activeTab === 'stats') render();
        }, 5000);
      }
    }
  }

  let quotaRequest: Promise<void> | null = null;
  function loadQuota(forceRefresh = false): Promise<void> {
    if (forceRefresh) quotaRequest = null;
    quotaRequest ??= fetchQuota(forceRefresh).then(quota => {
      state.quota = quota;
      state.quotaFailed = false;
      const wasPaused = Boolean(state.doctor?.quota_guard?.paused);
      const stillExhausted = quota.five_hour && quota.weekly
        ? !(quota.credits?.unlimited || quota.credits?.has_credits)
          && (quota.weekly.used_percent >= 100 || quota.five_hour.used_percent >= 100)
        : true;
      if (wasPaused && !stillExhausted && state.doctor) {
        state.doctor.quota_guard = null;
        renderQuotaBanner();
        render();
        void loadDoctor(true);
      } else if (wasPaused && quota.observed_at !== null) {
        void loadDoctor(true);
      }
      void loadWakeState();
    }).catch(() => {
      state.quotaFailed = true;
    }).finally(() => {
      quotaRequest = null;
      if (state.activeTab === 'stats') render();
    });
    return quotaRequest;
  }

  async function loadTabStats(refreshQuota = true, forceQuota = false): Promise<void> {
    if (refreshQuota) void loadQuota(forceQuota);
    const seq = ++statsSeq;
    state.tabStatsLoading = true;
    try {
      const since = computeSinceIso(state.statsWindow);
      const res = await fetchStats({
        limit: 50,
        source: state.sourceFilter || undefined,
        since: since || undefined,
        conversation_id: state.scopeFilter === 'conversation' ? (state.conversationId || '__none__') : undefined,
        workspaces: state.scopeFilter === 'workspace' ? state.workspaceUris : undefined,
      });
      if (seq === statsSeq) {
        state.tabStats = res;
      }
    } catch {
      // Fall back to existing stats
    } finally {
      if (seq === statsSeq) {
        state.tabStatsLoading = false;
      }
    }
  }

  function isRunInSelectedSession(runId: string): boolean {
    if (!runId) return false;
    if (state.selectedRunId === runId) return true;
    const sess = findSelectedSession(state);
    return Boolean(sess && (sess.runs || []).some((r) => r.run_id === runId));
  }

  async function loadSessionDetails(primaryRunId: string, forcePrimary = false): Promise<void> {
    if (!primaryRunId) return;
    const sess = state.sessions.find((s) =>
      s.latest_run_id === primaryRunId || (s.runs || []).some((r) => r.run_id === primaryRunId)
    );
    const runIds = sess && sess.runs.length > 0
      ? sess.runs.map((r) => r.run_id)
      : [primaryRunId];

    await loadRunDetail(primaryRunId, forcePrimary);

    const earlierIds = runIds.filter((rid) => rid !== primaryRunId && !state.detailCache.has(rid));
    if (earlierIds.length === 0) return;
    let cursor = 0;
    const concurrency = Math.min(2, earlierIds.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < earlierIds.length) {
        const idx = cursor;
        cursor += 1;
        await loadRunDetail(earlierIds[idx], true);
      }
    });
    await Promise.all(workers);
  }

  async function loadRunDetail(runId: string, forceFull = false): Promise<void> {
    if (!runId || detailInFlight.has(runId)) return;
    detailInFlight.add(runId);
    try {
      const existing = forceFull ? undefined : state.detailCache.get(runId);
      const afterSeq = existing ? existing.nextSeq : 0;
      const res = await fetchRunDetail(runId, afterSeq);

      if (!res || !res.ok) {
        state.detailCache.set(runId, {
          events: existing?.events || [],
          seenSeqs: existing?.seenSeqs || new Set<number>(),
          nextSeq: existing?.nextSeq || 0,
          workedBlocks: existing?.workedBlocks || [],
          workedSig: existing?.workedSig || '',
          run: existing?.run,
          error: res?.message || res?.error || 'Failed to load run detail',
        });
        if (isRunInSelectedSession(runId)) scheduleRender();
        return;
      }

      const prevStatus = existing?.run?.status;
      const prevSig = existing?.workedSig || '';
      const nextRun = res.run ?? existing?.run;
      const nextSeq = Math.max(existing?.nextSeq || 0, typeof res.next_seq === 'number' ? res.next_seq : 0);
      const incoming = res.events || [];

      let hasNewEvents = false;
      for (const ev of incoming) {
        if (!existing || !existing.seenSeqs.has(ev.seq)) {
          hasNewEvents = true;
          break;
        }
      }

      if (existing && !hasNewEvents) {
        const statusChanged = nextRun?.status !== prevStatus;
        const summaryChanged = nextRun?.summary !== existing.run?.summary;
        const errorChanged = nextRun?.error !== existing.run?.error;
        const sidChanged = nextRun?.session_id !== existing.run?.session_id;
        const filesChanged = nextRun?.changed_files_count !== existing.run?.changed_files_count;
        const clearedError = Boolean(existing.error);
        let nextWorked = existing.workedBlocks;
        let nextSig = prevSig;
        if (!res.worked_blocks_omitted && Array.isArray(res.worked_blocks)) {
          nextWorked = res.worked_blocks;
          nextSig = workedSignature(nextWorked);
        }
        const sigChanged = nextSig !== prevSig;

        if (!statusChanged && !summaryChanged && !errorChanged && !sidChanged && !filesChanged && !sigChanged && !clearedError) {
          existing.nextSeq = nextSeq;
          if (res.run) existing.run = res.run;
          return;
        }

        state.detailCache.set(runId, {
          run: nextRun,
          events: existing.events,
          seenSeqs: existing.seenSeqs,
          nextSeq,
          workedBlocks: nextWorked,
          workedSig: nextSig,
        });
        if (isRunInSelectedSession(runId)) {
          scheduleRender();
        }
        if (
          nextRun
          && nextRun.status !== 'running'
          && (nextRun.changed_files_count > 0 || (nextRun.changed_files?.length ?? 0) > 0)
          && (runId === getReviewRunRecord(state)?.run_id || (state.reviewDrawerOpen && isRunInSelectedSession(runId)))
        ) {
          void loadRunFilesIfNeeded(runId, prevStatus === 'running');
        }
        if (prevStatus === 'running' && nextRun?.status !== 'running') {
          void processFollowupQueue();
        }
        return;
      }

      const mergedEvents = existing ? [...existing.events] : [];
      const seenSeqs = existing ? new Set<number>(existing.seenSeqs) : new Set<number>();
      let appended = false;

      for (const ev of incoming) {
        if (!seenSeqs.has(ev.seq)) {
          seenSeqs.add(ev.seq);
          mergedEvents.push(ev);
          appended = true;
        }
      }
      if (appended) {
        mergedEvents.sort((a, b) => a.seq - b.seq);
      }

      const nextWorked = res.worked_blocks_omitted
        ? computeWorkedBlocks(mergedEvents)
        : (Array.isArray(res.worked_blocks) ? res.worked_blocks : []);
      const nextSig = workedSignature(nextWorked);

      state.detailCache.set(runId, {
        run: nextRun,
        events: mergedEvents,
        seenSeqs,
        nextSeq,
        workedBlocks: nextWorked,
        workedSig: nextSig,
      });

      const changed = !existing || appended || nextSig !== prevSig || nextRun?.status !== prevStatus;
      if (changed && isRunInSelectedSession(runId)) {
        scheduleRender();
      }
      if (
        nextRun
        && nextRun.status !== 'running'
        && (nextRun.changed_files_count > 0 || (nextRun.changed_files?.length ?? 0) > 0)
        && (runId === getReviewRunRecord(state)?.run_id || (state.reviewDrawerOpen && isRunInSelectedSession(runId)))
      ) {
        void loadRunFilesIfNeeded(runId, prevStatus === 'running');
      }
      if (prevStatus === 'running' && nextRun?.status !== 'running') {
        void processFollowupQueue();
      }
    } catch (err) {
      const existing = state.detailCache.get(runId);
      state.detailCache.set(runId, {
        events: existing?.events || [],
        seenSeqs: existing?.seenSeqs || new Set<number>(),
        nextSeq: existing?.nextSeq || 0,
        workedBlocks: existing?.workedBlocks || [],
        workedSig: existing?.workedSig || '',
        run: existing?.run,
        error: err instanceof Error ? err.message : String(err),
      });
      if (isRunInSelectedSession(runId)) scheduleRender();
    } finally {
      detailInFlight.delete(runId);
      if (isRunInSelectedSession(runId)) {
        scheduleStreamPoll();
        syncLiveTicker();
      }
    }
  }

  async function applyConfigPatch(
    patch: ConfigPatch,
    successNoteKey: 'saved' | 'switchedNextCall' = 'saved'
  ): Promise<void> {
    if (state.configSaving) return;
    state.configSaving = true;
    state.configNoteKey = 'saving';
    state.configNoteRaw = '';
    state.configNoteErr = false;
    render(true);
    try {
      const res = await updateConfigApi(patch);
      if (!res || !res.ok) {
        state.configNoteKey = '';
        state.configNoteRaw = res?.message || res?.error || 'Config update failed';
        state.configNoteErr = true;
      } else {
        doctorSeq += 1;
        if (res.doctor) {
          state.doctor = res.doctor;
          state.doctorError = '';
          state.doctorLoading = false;
        } else {
          await loadDoctor();
        }
        state.settingsTimeoutDraft = null;
        state.settingsTimeoutCustomOpen = false;
        state.configNoteKey = successNoteKey;
        state.configNoteRaw = '';
        state.configNoteErr = false;
        if (stripNoteTimer !== null && typeof clearTimeout === 'function') {
          clearTimeout(stripNoteTimer);
          stripNoteTimer = null;
        }
        if (successNoteKey === 'switchedNextCall' && typeof setTimeout === 'function') {
          stripNoteTimer = setTimeout(() => {
            stripNoteTimer = null;
            if (state.configNoteKey === 'switchedNextCall') {
              state.configNoteKey = '';
              render();
            }
          }, 1800);
        }
      }
    } catch (err) {
      state.configNoteKey = '';
      state.configNoteRaw = err instanceof Error ? err.message : String(err);
      state.configNoteErr = true;
    } finally {
      state.configSaving = false;
      render(true);
    }
  }

  async function handleCopy(text: string, copyKey: string): Promise<void> {
    const ok = await copyText(text);
    if (!ok) return;
    state.copiedKey = copyKey;
    render();
    if (copyResetTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(copyResetTimer);
    }
    if (typeof setTimeout === 'function') {
      copyResetTimer = setTimeout(() => {
        copyResetTimer = null;
        if (state.copiedKey === copyKey) {
          state.copiedKey = '';
          render();
        }
      }, 1500);
    }
  }

  function resetFollowup(): void {
    state.followupAction = 'resume';
    state.followupModel = '';
    state.followupEffort = '';
    state.followupSandbox = '';
    state.followupDraft = '';
    state.followupNote = '';
    state.quickMenu = '';
  }

  function selectRun(runId: string, stickToBottom = false): void {
    if (!runId) return;
    state.directComposerOpen = false;
    const sess = state.sessions.find((s) =>
      s.latest_run_id === runId || (s.runs || []).some((r) => r.run_id === runId)
    );
    const targetId = sess?.latest_run_id || runId;
    const prevSess = findSelectedSession(state);
    const sameSession = Boolean(sess && prevSess && sess.session_key === prevSess.session_key);
    const changed = state.selectedRunId !== targetId;
    state.selectedRunId = targetId;
    state.stickToBottom = stickToBottom || isSelectedRunRunning();
    state.hasNewBelow = false;
    state.mobilePane = 'detail';
    if (!sameSession) {
      state.reviewDrawerOpen = false;
      state.reviewFilter = '';
    }
    state.cancelConfirmRunId = '';
    resetFollowup();
    syncLiveTicker();
    render();
    void processFollowupQueue();
    if (changed || !state.detailCache.has(targetId) || (sess && sess.runs.some((r) => !state.detailCache.has(r.run_id)))) {
      void loadSessionDetails(targetId, !state.detailCache.has(targetId));
    } else {
      scheduleStreamPoll();
      void loadRunFilesIfNeeded(targetId);
    }
  }

  function openFollowup(action: FollowupAction): void {
    state.followupAction = action;
    state.followupNote = '';
    state.quickMenu = '';
    render(true);
    focusComposerEnd();
  }

  function getLatestSessionRunRecord(sess: SessionTreeNode): HistoryRecord | undefined {
    const turns = sess.runs || [];
    const latestTurn = turns[turns.length - 1];
    if (!latestTurn) return undefined;
    const cached = state.detailCache.get(latestTurn.run_id)?.run;
    if (cached) {
      return cached.session_id ? cached : { ...cached, session_id: latestTurn.session_id || sess.session_id };
    }
    return {
      schema_version: 1,
      event: 'history',
      timestamp: latestTurn.timestamp,
      finished_at: latestTurn.finished_at,
      duration_ms: latestTurn.duration_ms,
      status: latestTurn.status,
      source: latestTurn.source,
      title: latestTurn.title,
      prompt_preview: latestTurn.prompt_preview,
      cd: latestTurn.cd ?? sess.cd ?? '',
      conversation_id: latestTurn.conversation_id,
      session_id: latestTurn.session_id || sess.session_id,
      parent_session_id: latestTurn.parent_session_id,
      is_continuation: latestTurn.is_continuation,
      mode: latestTurn.mode,
      model: latestTurn.model,
      reasoning_effort: latestTurn.reasoning_effort,
      sandbox: latestTurn.sandbox,
      changed_files: latestTurn.changed_files,
      changed_files_count: latestTurn.changed_files_count,
      summary: latestTurn.summary || latestTurn.summary_preview || '',
      error: latestTurn.error,
      events_file: latestTurn.events_file,
      run_id: latestTurn.run_id,
      usage: latestTurn.usage,
    };
  }

  function restoreQueuedItemsToDraft(matched: QueuedFollowup[]): void {
    const removeSet = new Set(matched);
    state.followupQueue = state.followupQueue.filter((item) => !removeSet.has(item));
    persistFollowupQueue();
    const mergedNote = matched.map((m) => m.note).join('\n\n');
    state.followupDraft = state.followupDraft.trim()
      ? `${mergedNote}\n\n${state.followupDraft}`
      : mergedNote;
    state.followupNote = t('queueRestored');
    state.followupNoteErr = true;
  }

  async function processFollowupQueue(): Promise<void> {
    if (state.followupQueue.length === 0 || state.sessions.length === 0) return;

    const groups = new Map<string, { sess: SessionTreeNode; items: QueuedFollowup[] }>();
    for (const item of state.followupQueue) {
      const sess = state.sessions.find((s) =>
        (item.sessionKey && s.session_key === item.sessionKey)
        || (s.runs || []).some((r) => r.run_id === item.runId)
      );
      if (!sess) continue;
      let grp = groups.get(sess.session_key);
      if (!grp) {
        grp = { sess, items: [] };
        groups.set(sess.session_key, grp);
      }
      grp.items.push(item);
    }

    for (const [dispatchKey, { sess, items: matched }] of groups) {
      if (queueDispatching.has(dispatchKey)) continue;
      const latest = getLatestSessionRunRecord(sess);
      if (!latest || latest.status === 'running') continue;

      const isCurrentSelected = () => {
        const curSess = findSelectedSession(state);
        return Boolean(
          curSess && (
            curSess.session_key === sess.session_key
            || (curSess.runs || []).some((r) => r.run_id === latest.run_id)
          )
        );
      };

      if (latest.status !== 'completed' || !latest.session_id) {
        if (isCurrentSelected()) {
          restoreQueuedItemsToDraft(matched);
          render(true);
        }
        continue;
      }

      const mergedNote = matched.map((m) => m.note).join('\n\n');
      let model = '';
      let effort = '';
      let sandbox = '';
      for (const m of matched) {
        if (m.model) model = m.model;
        if (m.effort) effort = m.effort;
        if (m.sandbox) sandbox = m.sandbox;
      }

      queueDispatching.add(dispatchKey);
      let restoredDraft = false;
      try {
        const res = await sendFollowupApi({
          action: 'resume',
          run_id: latest.run_id,
          note: mergedNote,
          model: model || undefined,
          reasoning_effort: effort || undefined,
          sandbox: sandbox || undefined,
          lang: state.lang,
        });
        if (!res.ok || !res.started || !res.run_id) {
          throw new Error(res.message || res.error || t('followupFailed'));
        }
        const removeSet = new Set(matched);
        state.followupQueue = state.followupQueue.filter((item) => !removeSet.has(item));
        persistFollowupQueue();
        await loadRuns(false, true);
        if (isCurrentSelected()) {
          const savedDraft = state.followupDraft;
          const savedModel = state.followupModel;
          const savedEffort = state.followupEffort;
          const savedSandbox = state.followupSandbox;
          selectRun(res.run_id, true);
          state.followupDraft = savedDraft;
          state.followupModel = savedModel;
          state.followupEffort = savedEffort;
          state.followupSandbox = savedSandbox;
          state.followupNote = t('followupSent');
          state.followupNoteErr = false;
        }
      } catch {
        if (isCurrentSelected()) {
          restoreQueuedItemsToDraft(matched);
          restoredDraft = true;
        }
      } finally {
        queueDispatching.delete(dispatchKey);
        render(restoredDraft);
      }
    }
  }

  async function handleFollowup(action: FollowupAction, note = ''): Promise<void> {
    const run = getSelectedRunRecord(state);
    if (!run || state.followupSending) return;
    if (run.status === 'running') {
      if (!note.trim()) return;
      const sess = findSelectedSession(state);
      state.followupQueue.push({
        sessionKey: sess?.session_key || run.run_id,
        runId: run.run_id,
        note,
        model: state.followupModel,
        effort: state.followupEffort,
        sandbox: state.followupSandbox,
        queuedAt: new Date().toISOString(),
      });
      persistFollowupQueue();
      state.followupDraft = '';
      const inp = getElById('followup-input') as HTMLTextAreaElement | null;
      if (inp) inp.value = '';
      state.followupNote = t('queuedNote');
      state.followupNoteErr = false;
      state.quickMenu = '';
      render(true);
      return;
    }
    state.followupSending = true;
    state.followupNote = '';
    state.followupNoteErr = false;
    state.quickMenu = '';
    render(true);
    try {
      const res = await sendFollowupApi({
        action: run.session_id ? action : 'retry',
        run_id: run.run_id,
        note: note.trim() ? note : undefined,
        model: state.followupModel || undefined,
        reasoning_effort: state.followupEffort || undefined,
        sandbox: state.followupSandbox || undefined,
        lang: state.lang,
      });
      if (!res.ok || !res.started || !res.run_id) {
        throw new Error(res.message || res.error || t('followupFailed'));
      }
      await loadRuns(false, true);
      selectRun(res.run_id, true);
      state.followupNote = t('followupSent');
    } catch (err) {
      state.followupNote = err instanceof Error ? err.message : String(err);
      state.followupNoteErr = true;
    } finally {
      state.followupSending = false;
      render(true);
    }
  }

  async function handleCancelRun(runId: string): Promise<void> {
    if (!runId || state.cancellingRunId) return;
    state.cancellingRunId = runId;
    render(true);
    try {
      await cancelRunApi(runId);
      state.cancelConfirmRunId = '';
      await Promise.all([loadRuns(), loadRunDetail(runId, true)]);
    } catch {
      state.cancelConfirmRunId = '';
    } finally {
      state.cancellingRunId = '';
      render(true);
    }
  }

  function openCycleDrill(bar: HTMLElement): void {
    const key = bar.dataset.cyKey || '';
    if (!key) return;
    const cy = findCycleByKey(state.quota, key);
    if (!cy) return;
    const ox = bar.dataset.cyOx || '50%';
    state.cycleDrill = {
      cycleKey: key,
      ox,
      activeIdx: pickDefaultSegIndex(cy.segments),
    };
    render();
  }

  function selectCycleSegment(poolEl: HTMLElement, idx: number): void {
    const st = state.cycleDrill;
    if (!st || !Number.isInteger(idx) || idx < 0 || st.activeIdx === idx) return;
    const cy = findCycleByKey(state.quota, st.cycleKey);
    const segs = Array.isArray(cy?.segments) ? cy.segments : [];
    if (!segs[idx]) return;
    st.activeIdx = idx;
    poolEl.querySelectorAll('.sbar').forEach((b) => {
      b.classList.toggle('is-active', Number(b.getAttribute('data-seg-idx')) === idx);
    });
    const foot = poolEl.querySelector('.seg-foot');
    if (foot) {
      foot.innerHTML = renderSegmentFootHtml(segs[idx], segs.length, t, state.lang);
    }
  }

  function moveSelection(delta: number): void {
    const list = getFilteredSessions(state);
    if (list.length === 0) return;
    const idx = list.findIndex((s) =>
      s.latest_run_id === state.selectedRunId || (s.runs || []).some((r) => r.run_id === state.selectedRunId)
    );
    const nextIdx = idx < 0 ? 0 : Math.min(list.length - 1, Math.max(0, idx + delta));
    const nextId = list[nextIdx]?.latest_run_id || list[nextIdx]?.runs?.[0]?.run_id;
    if (nextId) selectRun(nextId);
  }

  if (typeof root.addEventListener === 'function') {
    root.addEventListener('click', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;

      const tabBtn = target.closest('[data-tab]') as HTMLElement | null;
      if (tabBtn && tabBtn.dataset.tab) {
        const nextTab = tabBtn.dataset.tab as ActiveTab;
        if ((ACTIVE_TABS as readonly string[]).includes(nextTab)) {
          state.activeTab = nextTab;
          state.mobilePane = 'master';
          writeStorage('agyHub.tab', nextTab);
          render(true);
          if (nextTab === 'stats') {
            void loadTabStats().then(() => render());
          } else if (nextTab === 'roles' && !state.responsibilities) {
            void loadResponsibilities().then(() => render(true));
          } else if (nextTab === 'settings' && !state.runtimes) {
            void loadRuntimes(false).then(() => render());
          }
        }
        return;
      }

      if (target.closest('[data-action="goto-settings"]')) {
        state.activeTab = 'settings';
        state.mobilePane = 'master';
        writeStorage('agyHub.tab', 'settings');
        render(true);
        return;
      }

      const scopeBtn = target.closest('[data-scope]') as HTMLElement | null;
      if (scopeBtn && scopeBtn.dataset.scope) {
        const nextScope = scopeBtn.dataset.scope as ScopeFilter;
        if ((SCOPE_FILTERS as readonly string[]).includes(nextScope)) {
          state.scopeFilter = nextScope;
          state.scopeManual = true;
          ensureSelection(true);
          render();
          if (state.selectedRunId) {
            void loadSessionDetails(state.selectedRunId, !state.detailCache.has(state.selectedRunId));
          }
          if (state.activeTab === 'stats') {
            void loadTabStats().then(() => render());
          }
        }
        return;
      }

      const copySidBtn = target.closest('[data-copy-sid]') as HTMLElement | null;
      if (copySidBtn) {
        const sid = copySidBtn.dataset.copySid || '';
        const ckey = copySidBtn.dataset.copyKey || `sid:${sid}`;
        void handleCopy(sid, ckey);
        return;
      }

      const copyTextBtn = target.closest('[data-copy-text]') as HTMLElement | null;
      if (copyTextBtn) {
        if (copyTextBtn.closest('summary')) {
          ev.preventDefault();
          ev.stopPropagation();
        }
        const txt = copyTextBtn.dataset.copyText || '';
        const ckey = copyTextBtn.dataset.copyKey || `txt:${txt.slice(0, 16)}`;
        void handleCopy(txt, ckey);
        return;
      }

      const copyCodeBtn = target.closest('[data-action="copy-code"]') as HTMLElement | null;
      if (copyCodeBtn) {
        const wrap = copyCodeBtn.closest('.md-code-wrap');
        const codeEl = wrap?.querySelector('pre.md-code');
        if (codeEl && codeEl.textContent) {
          void copyText(codeEl.textContent).then((ok) => {
            if (ok) {
              copyCodeBtn.textContent = t('copied');
              setTimeout(() => { copyCodeBtn.textContent = t('copyCmd'); }, 1200);
            }
          });
        }
        return;
      }

      if (target.closest('[data-install-update]')) {
        void installUpdate();
        return;
      }

      if (target.closest('[data-reload-panel]')) {
        reloadPanel();
        return;
      }

      const copyUpdBtn = target.closest('[data-copy-update]') as HTMLElement | null;
      if (copyUpdBtn) {
        void copyUpdateCommand(copyUpdBtn);
        return;
      }

      if (target.closest('[data-dismiss-update]')) {
        const ver = state.updateInfo?.latest_version || state.updatingVersion || '';
        if (ver) {
          state.dismissedUpdateVersion = String(ver);
          writeStorage('agyHub.dismissedUpdate', state.dismissedUpdateVersion);
        }
        state.updateState = 'idle';
        state.updateError = '';
        renderUpdateBanner();
        return;
      }

      if (target.closest('[data-dismiss-runtime-update]')) {
        state.dismissedUpdateVersion = 'cli-engines';
        writeStorage('agyHub.dismissedUpdate', state.dismissedUpdateVersion);
        renderUpdateBanner();
        return;
      }

      const projectGroupBtn = target.closest('[data-action="toggle-project-group"]') as HTMLElement | null;
      if (projectGroupBtn) {
        const pkey = projectGroupBtn.dataset.projectGroup || '';
        if (pkey) {
          if (state.collapsedProjectGroups.has(pkey)) state.collapsedProjectGroups.delete(pkey);
          else state.collapsedProjectGroups.add(pkey);
          render();
        }
        return;
      }

      const convGroupBtn = target.closest('[data-action="toggle-conv-group"]') as HTMLElement | null;
      if (convGroupBtn) {
        const gkey = convGroupBtn.dataset.convGroup || '';
        if (gkey) {
          if (state.collapsedConvGroups.has(gkey)) state.collapsedConvGroups.delete(gkey);
          else state.collapsedConvGroups.add(gkey);
          render();
        }
        return;
      }

      const collapseBtn = target.closest('[data-action="toggle-collapse"]') as HTMLElement | null;
      if (collapseBtn) {
        const skey = collapseBtn.dataset.sessionKey || '';
        if (skey) {
          if (state.collapsedSessions.has(skey)) state.collapsedSessions.delete(skey);
          else state.collapsedSessions.add(skey);
          render();
        }
        return;
      }

      const showMoreBtn = target.closest('[data-show-more-turns]') as HTMLElement | null;
      if (showMoreBtn) {
        const skey = showMoreBtn.dataset.showMoreTurns || '';
        if (skey) {
          state.expandedShowAllSessions.add(skey);
          render();
        }
        return;
      }

      const promptToggleBtn = target.closest('[data-action="toggle-prompt"]') as HTMLElement | null;
      if (promptToggleBtn) {
        const rid = promptToggleBtn.dataset.runId || '';
        if (rid) {
          if (state.expandedPrompts.has(rid)) state.expandedPrompts.delete(rid);
          else state.expandedPrompts.add(rid);
          render();
        }
        return;
      }

      const runBtn = target.closest('[data-run-id]') as HTMLElement | null;
      if (runBtn && runBtn.dataset.runId && !runBtn.dataset.action) {
        selectRun(runBtn.dataset.runId);
        return;
      }

      const langBtn = target.closest('[data-lang]') as HTMLElement | null;
      if (langBtn && langBtn.dataset.lang) {
        const nextLang = normalizeLang(langBtn.dataset.lang);
        if (nextLang !== state.lang) {
          state.lang = nextLang;
          t = createTranslator(state.lang);
          writeStorage('agyHub.lang', state.lang);
          applyDocumentLang();
          render();
        }
        return;
      }

      const filterBtn = target.closest('[data-filter-source]') as HTMLElement | null;
      if (filterBtn) {
        state.sourceFilter = (filterBtn.dataset.filterSource || '') as SourceFilter;
        ensureSelection(true);
        render();
        if (state.activeTab === 'stats') {
          void loadTabStats().then(() => render());
        }
        return;
      }

      if (target.closest('[data-action="toggle-only-errors"]')) {
        state.onlyErrors = !state.onlyErrors;
        ensureSelection(true);
        render();
        return;
      }

      if (target.closest('[data-cy-back]')) {
        state.cycleDrill = null;
        render();
        return;
      }

      const segBar = target.closest('.sbar[data-seg-idx]') as HTMLElement | null;
      if (segBar) {
        const poolEl = segBar.closest('.wcy-pool.is-drill') as HTMLElement | null;
        if (poolEl) {
          selectCycleSegment(poolEl, Number(segBar.getAttribute('data-seg-idx')));
        }
        return;
      }

      const cycleBar = target.closest('.cbar[data-cy-key]') as HTMLElement | null;
      if (cycleBar) {
        openCycleDrill(cycleBar);
        return;
      }

      const cycleRange = (target.closest('[data-cycle-range]') as HTMLElement | null)?.dataset.cycleRange;
      if (cycleRange === '1m' || cycleRange === '3m' || cycleRange === 'all') {
        state.cycleDrill = null;
        state.cycleRange = cycleRange;
        render();
        return;
      }

      const statsWinBtn = target.closest('[data-stats-window]') as HTMLElement | null;
      if (statsWinBtn && statsWinBtn.dataset.statsWindow) {
        const nextWin = statsWinBtn.dataset.statsWindow as StatsWindow;
        if ((STATS_WINDOWS as readonly string[]).includes(nextWin)) {
          state.statsWindow = nextWin;
          writeStorage('agyHub.statsWindow', nextWin);
          render();
          void loadTabStats(!state.quota).then(() => render());
        }
        return;
      }

      if (target.closest('[data-action="jump-latest"]')) {
        state.stickToBottom = true;
        state.hasNewBelow = false;
        render();
        return;
      }

      if (target.closest('[data-action="refresh"]')) {
        state.doctorLoading = true;
        render();
        void checkUpdate(Date.now() - lastManualUpdateForceAt >= UPDATE_MANUAL_FORCE_COOLDOWN_MS);
        void (async () => {
          await Promise.all([
            loadDoctor(true),
            loadResponsibilities(),
            loadGateways(),
            loadRuntimes(true),
            loadRuns(),
            state.activeTab === 'stats' ? loadTabStats(true, true) : Promise.resolve(),
          ]);
          render();
          if (state.selectedRunId) await loadSessionDetails(state.selectedRunId, true);
        })();
        return;
      }

      const menuBtn = target.closest('[data-action="toggle-quick-menu"]') as HTMLElement | null;
      if (menuBtn && menuBtn.dataset.menu) {
        const nextMenu = menuBtn.dataset.menu as 'model' | 'effort' | 'followup-model' | 'followup-effort' | 'followup-sandbox';
        state.quickMenu = state.quickMenu === nextMenu ? '' : nextMenu;
        render(true);
        return;
      }

      const followupModelBtn = target.closest('[data-followup-model]') as HTMLElement | null;
      if (followupModelBtn && followupModelBtn.dataset.followupModel !== undefined) {
        const val = followupModelBtn.dataset.followupModel;
        const run = getSelectedRunRecord(state);
        state.followupModel = val && val === (run?.model || '') ? '' : val;
        const model = state.followupModel || run?.model || state.doctor?.defaults?.model || '';
        if (!collectEffortOptions(state, model, '').includes(state.followupEffort)) {
          state.followupEffort = '';
        }
        state.quickMenu = '';
        render(true);
        focusComposerEnd();
        return;
      }

      const followupEffortBtn = target.closest('[data-followup-effort]') as HTMLElement | null;
      if (followupEffortBtn && followupEffortBtn.dataset.followupEffort !== undefined) {
        const val = followupEffortBtn.dataset.followupEffort;
        const run = getSelectedRunRecord(state);
        state.followupEffort = val && val === (run?.reasoning_effort || '') ? '' : val;
        state.quickMenu = '';
        render(true);
        focusComposerEnd();
        return;
      }

      const followupSandboxBtn = target.closest('[data-followup-sandbox]') as HTMLElement | null;
      if (followupSandboxBtn && followupSandboxBtn.dataset.followupSandbox !== undefined) {
        const val = followupSandboxBtn.dataset.followupSandbox;
        const run = getSelectedRunRecord(state);
        state.followupSandbox = val && val === (run?.sandbox || '') ? '' : val;
        state.quickMenu = '';
        render(true);
        focusComposerEnd();
        return;
      }

      const quickModelBtn = target.closest('[data-quick-model]') as HTMLElement | null;
      if (quickModelBtn && quickModelBtn.dataset.quickModel !== undefined) {
        const val = quickModelBtn.dataset.quickModel;
        state.quickMenu = '';
        void applyConfigPatch({ default_model: val }, 'switchedNextCall');
        return;
      }

      const quickEffortBtn = target.closest('[data-quick-effort]') as HTMLElement | null;
      if (quickEffortBtn && quickEffortBtn.dataset.quickEffort !== undefined) {
        const val = quickEffortBtn.dataset.quickEffort;
        state.quickMenu = '';
        void applyConfigPatch({ reasoning_effort: val }, 'switchedNextCall');
        return;
      }

      if (target.closest('[data-action="toggle-quick-lock"]')) {
        state.quickMenu = '';
        const doc = state.doctor;
        const curLocked = Boolean(doc?.defaults?.lock_model || doc?.defaults?.lock_reasoning_effort);
        const next = !curLocked;
        const hasModel = Boolean(doc?.defaults?.model);
        const hasEffort = Boolean(doc?.defaults?.reasoning_effort);
        void applyConfigPatch(
          {
            lock_model: next ? hasModel : false,
            lock_reasoning_effort: next ? hasEffort : false,
          },
          'switchedNextCall'
        );
        return;
      }

      if (target.closest('[data-testid="lock-model-toggle"]')) {
        const next = !Boolean(state.doctor?.defaults?.lock_model);
        void applyConfigPatch({ lock_model: next });
        return;
      }

      if (target.closest('[data-testid="lock-effort-toggle"]')) {
        const next = !Boolean(state.doctor?.defaults?.lock_reasoning_effort);
        void applyConfigPatch({ lock_reasoning_effort: next });
        return;
      }

      const sbBtn = target.closest('[data-control-sandbox]') as HTMLElement | null;
      if (sbBtn && sbBtn.dataset.controlSandbox) {
        void applyConfigPatch({ default_sandbox: sbBtn.dataset.controlSandbox });
        return;
      }

      const prefBtn = target.closest('[data-delegation-pref]') as HTMLElement | null;
      if (prefBtn && prefBtn.dataset.delegationPref) {
        const pref = prefBtn.dataset.delegationPref;
        if (pref === 'conservative' || pref === 'balanced' || pref === 'aggressive') {
          void applyConfigPatch({ delegation_preference: pref });
        }
        return;
      }

      const toBtn = target.closest('[data-control-timeout]') as HTMLElement | null;
      if (toBtn && toBtn.dataset.controlTimeout) {
        const sec = Number(toBtn.dataset.controlTimeout);
        if (Number.isFinite(sec) && sec > 0) {
          void applyConfigPatch({ timeout_seconds: sec });
        }
        return;
      }

      if (target.closest('[data-action="toggle-custom-timeout"]')) {
        state.settingsTimeoutCustomOpen = !state.settingsTimeoutCustomOpen;
        render();
        return;
      }

      if (target.closest('[data-action="apply-timeout"]')) {
        const inp = getElById('settings-timeout-input') as HTMLInputElement | null;
        const sec = Number(inp ? inp.value : 0);
        if (Number.isFinite(sec) && sec > 0) {
          void applyConfigPatch({ timeout_seconds: Math.round(sec) });
        }
        return;
      }

      if (target.closest('[data-testid="hook-toggle"]')) {
        const nextHook = !Boolean(state.doctor?.hook?.enabled);
        void applyConfigPatch({ hook_enabled: nextHook });
        return;
      }

      const removeGuardBtn = target.closest('[data-remove-guard]') as HTMLElement | null;
      if (removeGuardBtn && removeGuardBtn.dataset.removeGuard) {
        const targetDir = removeGuardBtn.dataset.removeGuard;
        const curDirs = state.doctor?.hook?.guard_dirs || ['backend', 'server', 'api', 'migrations'];
        const nextDirs = curDirs.filter((d) => d !== targetDir);
        void applyConfigPatch({ guard_dirs: nextDirs });
        return;
      }

      if (target.closest('[data-action="add-guard-dir"]')) {
        const inp = getElById('guard-dir-input') as HTMLInputElement | null;
        const raw = (inp ? inp.value : state.guardDirDraft).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (!raw) return;
        const curDirs = state.doctor?.hook?.guard_dirs || ['backend', 'server', 'api', 'migrations'];
        if (!curDirs.includes(raw)) {
          state.guardDirDraft = '';
          void applyConfigPatch({ guard_dirs: [...curDirs, raw] });
        } else {
          state.guardDirDraft = '';
          render();
        }
        return;
      }

      if (target.closest('[data-action="resume-quota-guard"]')) {
        void resumeQuotaGuard();
        return;
      }

      if (target.closest('[data-wake-toggle="codex"]')) {
        void toggleCodexAutoWake();
        return;
      }

      if (target.closest('[data-action="request-cancel-run"]')) {
        const btn = target.closest('[data-action="request-cancel-run"]') as HTMLElement;
        state.cancelConfirmRunId = btn.dataset.runId || state.selectedRunId;
        render();
        return;
      }

      if (target.closest('[data-action="abort-cancel-run"]')) {
        state.cancelConfirmRunId = '';
        render();
        return;
      }

      if (target.closest('[data-action="confirm-cancel-run"]')) {
        const btn = target.closest('[data-action="confirm-cancel-run"]') as HTMLElement;
        void handleCancelRun(btn.dataset.runId || state.selectedRunId);
        return;
      }

      if (target.closest('[data-action="toggle-followup"]')) {
        openFollowup('resume');
        return;
      }

      const removeQueueBtn = target.closest('[data-action="remove-queued-followup"]') as HTMLElement | null;
      if (removeQueueBtn) {
        const idx = Number(removeQueueBtn.dataset.queueIdx);
        if (Number.isInteger(idx) && idx >= 0 && idx < state.followupQueue.length) {
          state.followupQueue.splice(idx, 1);
          persistFollowupQueue();
          render(true);
        }
        return;
      }

      if (target.closest('[data-action="send-followup-submit"]')) {
        const inp = getElById('followup-input') as HTMLTextAreaElement | null;
        const note = inp ? inp.value : state.followupDraft;
        void handleFollowup(state.followupAction, note);
        return;
      }

      if (target.closest('[data-action="followup-review"]')) {
        openFollowup('review');
        return;
      }

      if (target.closest('[data-action="followup-retry"]')) {
        openFollowup('retry');
        return;
      }

      if (target.closest('[data-action="toggle-full-view"]')) {
        state.fullView = !state.fullView;
        writeStorage('agyHub.fullView', state.fullView ? '1' : '0');
        render();
        return;
      }

      if (target.closest('[data-action="back-master"]')) {
        state.mobilePane = 'master';
        render();
        return;
      }

      if (target.closest('[data-action="open-drawer"]')) {
        state.reviewDrawerOpen = true;
        render();
        const reviewRunId = getReviewRunRecord(state)?.run_id;
        if (reviewRunId) {
          void loadRunFilesIfNeeded(reviewRunId);
        }
        return;
      }

      if (target.closest('[data-action="close-drawer"]')) {
        state.reviewDrawerOpen = false;
        render();
        return;
      }

      const diffFileBtn = target.closest('[data-action="toggle-diff-file"]') as HTMLElement | null;
      if (diffFileBtn && diffFileBtn.dataset.diffFile) {
        const filePath = diffFileBtn.dataset.diffFile;
        const runId = getReviewRunRecord(state)?.run_id || state.selectedRunId;
        if (!runId) return;
        const diffKey = `${runId}:${filePath}`;
        if (state.expandedDiffFiles.has(diffKey)) {
          state.expandedDiffFiles.delete(diffKey);
          render();
        } else {
          state.expandedDiffFiles.add(diffKey);
          render();
          void loadFileDiff(runId, filePath);
        }
        return;
      }

      if (target.closest('[data-action="copy-all-paths"]')) {
        const run = getReviewRunRecord(state);
        const lines = (run?.changed_files || []).join('\n');
        void handleCopy(lines, 'drawer:paths');
        return;
      }

      // --- Roles / Responsibilities Handlers ---
      const presetBtn = target.closest('[data-action="resp-preset"]') as HTMLElement | null;
      if (presetBtn && presetBtn.dataset.preset) {
        const preset = presetBtn.dataset.preset as Exclude<ResponsibilityPreset, 'custom'>;
        state.respSaving = true;
        state.respNote = t('saving');
        state.respNoteErr = false;
        render(true);
        void applyResponsibilityPresetApi(preset)
          .then(async (res) => {
            if (res?.ok && res.config) {
              state.responsibilities = res.config;
              state.respPreview = res.compiled_preview || '';
              state.respNote = t('rolesSavedNote');
              state.respNoteErr = false;
              state.respEditingRule = null;
              await loadDoctor(true);
            }
          })
          .catch((err) => {
            state.respNote = err instanceof Error ? err.message : String(err);
            state.respNoteErr = true;
          })
          .finally(() => {
            state.respSaving = false;
            render(true);
          });
        return;
      }

      if (target.closest('[data-action="resp-toggle-preview"]')) {
        state.respPreviewOpen = !state.respPreviewOpen;
        render(true);
        return;
      }

      if (target.closest('[data-action="resp-new-rule"]')) {
        const rules = state.responsibilities?.rules || [];
        const maxPri = rules.reduce((m, r) => Math.max(m, r.priority || 0), 0);
        state.respIsNewRule = true;
        state.respEditingRule = {
          id: `rule-${Date.now()}`,
          name: '',
          enabled: true,
          priority: maxPri + 10,
          match_description: '',
          path_globs: [],
          owner: 'subagent',
          backend: 'auto',
          gateway_id: '',
          model: '',
          sandbox: 'workspace-write',
          reasoning_effort: '',
          strict_guard: false,
          notes: '',
        };
        render(true);
        return;
      }

      const editRuleBtn = target.closest('[data-action="resp-edit-rule"]') as HTMLElement | null;
      if (editRuleBtn && editRuleBtn.dataset.ruleId && state.responsibilities) {
        const found = state.responsibilities.rules.find((r) => r.id === editRuleBtn.dataset.ruleId);
        if (found) {
          state.respIsNewRule = false;
          state.respEditingRule = { ...found, path_globs: [...found.path_globs] };
          render(true);
        }
        return;
      }

      if (target.closest('[data-action="resp-cancel-edit"]')) {
        state.respEditingRule = null;
        state.respIsNewRule = false;
        render(true);
        return;
      }

      const delRuleBtn = target.closest('[data-action="resp-delete-rule"]') as HTMLElement | null;
      if (delRuleBtn && delRuleBtn.dataset.ruleId && state.responsibilities) {
        const rid = delRuleBtn.dataset.ruleId;
        const nextCfg = {
          ...state.responsibilities,
          preset: 'custom' as const,
          rules: state.responsibilities.rules.filter((r) => r.id !== rid),
        };
        void saveResponsibilitiesObject(nextCfg);
        return;
      }

      const moveRuleBtn = target.closest('[data-action="resp-move-rule"]') as HTMLElement | null;
      if (moveRuleBtn && moveRuleBtn.dataset.ruleId && moveRuleBtn.dataset.dir && state.responsibilities) {
        const rid = moveRuleBtn.dataset.ruleId;
        const dir = moveRuleBtn.dataset.dir;
        const sorted = [...state.responsibilities.rules].sort((a, b) => a.priority - b.priority);
        const idx = sorted.findIndex((r) => r.id === rid);
        const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
        if (idx >= 0 && swapIdx >= 0 && swapIdx < sorted.length) {
          const tmp = sorted[idx];
          sorted[idx] = sorted[swapIdx];
          sorted[swapIdx] = tmp;
          const reindexed = sorted.map((r, i) => ({ ...r, priority: (i + 1) * 10 }));
          void saveResponsibilitiesObject({
            ...state.responsibilities,
            preset: 'custom',
            rules: reindexed,
          });
        }
        return;
      }

      // --- Gateways Handlers ---
      if (target.closest('[data-action="gw-new"]')) {
        state.gatewayEditing = {
          isNew: true,
          id: '',
          name: '',
          protocol: 'openai-completions',
          base_url: '',
          auth_type: 'secret',
          secret_ref: '',
          default_model: '',
          models: [],
          preferred_backend: 'dsh',
          enabled: true,
        };
        render(true);
        return;
      }

      const gwEditBtn = target.closest('[data-action="gw-edit"]') as HTMLElement | null;
      if (gwEditBtn && gwEditBtn.dataset.gwId) {
        const gw = state.gateways.find((g) => g.id === gwEditBtn.dataset.gwId);
        if (gw) {
          state.gatewayEditing = { ...gw, models: [...(gw.models || [])], isNew: false };
          render(true);
        }
        return;
      }

      if (target.closest('[data-action="gw-cancel-edit"]')) {
        state.gatewayEditing = null;
        render(true);
        return;
      }

      const gwDeleteBtn = target.closest('[data-action="gw-delete"]') as HTMLElement | null;
      if (gwDeleteBtn && gwDeleteBtn.dataset.gwId) {
        const id = gwDeleteBtn.dataset.gwId;
        void deleteGatewayApi(id)
          .then(async (res) => {
            if (res?.ok) {
              state.gateways = res.gateways;
              state.defaultGatewayId = res.default_gateway_id;
              state.gatewayNote = t('saved');
              state.gatewayNoteErr = false;
              await loadDoctor(true);
            }
          })
          .catch((err) => {
            state.gatewayNote = err instanceof Error ? err.message : String(err);
            state.gatewayNoteErr = true;
          })
          .finally(() => render(true));
        return;
      }

      const gwDefBtn = target.closest('[data-action="gw-set-default"]') as HTMLElement | null;
      if (gwDefBtn && gwDefBtn.dataset.gwId) {
        const id = gwDefBtn.dataset.gwId;
        void setDefaultGatewayApi(id)
          .then(async (res) => {
            if (res?.ok) {
              state.gateways = res.gateways;
              state.defaultGatewayId = res.default_gateway_id;
              state.gatewayNote = t('saved');
              state.gatewayNoteErr = false;
              await loadDoctor(true);
            }
          })
          .catch((err) => {
            state.gatewayNote = err instanceof Error ? err.message : String(err);
            state.gatewayNoteErr = true;
          })
          .finally(() => render(true));
        return;
      }

      const gwTestBtn = target.closest('[data-action="gw-test"]') as HTMLElement | null;
      if (gwTestBtn && gwTestBtn.dataset.gwId) {
        const id = gwTestBtn.dataset.gwId;
        state.gatewayTestingId = id;
        render(true);
        void testGatewayApi(id)
          .then((res) => {
            state.gatewayTestResult = res;
          })
          .catch((err) => {
            state.gatewayTestResult = {
              gateway_id: id,
              ok: false,
              latency_ms: 0,
              models: [],
              error: err instanceof Error ? err.message : String(err),
            };
          })
          .finally(() => {
            state.gatewayTestingId = '';
            render(true);
          });
        return;
      }

      // --- Runtimes / Upstream Sync Handlers ---
      if (target.closest('[data-action="rt-check"]')) {
        state.runtimesChecking = true;
        render(true);
        void checkRuntimeUpdatesApi()
          .then(async (res) => {
            if (res?.backends) {
              state.runtimes = res.backends;
              state.runtimesRegistry = res.registry || state.runtimesRegistry;
            }
            renderUpdateBanner();
            await loadDoctor(true);
          })
          .catch((err) => {
            state.runtimesNote = err instanceof Error ? err.message : String(err);
            state.runtimesNoteErr = true;
          })
          .finally(() => {
            state.runtimesChecking = false;
            render(true);
          });
        return;
      }

      const rtInstallBtn = target.closest('[data-action="rt-install"]') as HTMLElement | null;
      if (rtInstallBtn && rtInstallBtn.dataset.backend) {
        const backend = rtInstallBtn.dataset.backend as BackendId;
        void runRuntimeAction(() => installRuntimeApi(backend));
        return;
      }

      const rtUpgradeBtn = target.closest('[data-action="rt-upgrade"]') as HTMLElement | null;
      if (rtUpgradeBtn && rtUpgradeBtn.dataset.backend) {
        const backend = rtUpgradeBtn.dataset.backend as BackendId;
        void runRuntimeAction(() => upgradeRuntimeApi(backend));
        return;
      }

      if (target.closest('[data-action="rt-upgrade-all"]')) {
        void runRuntimeAction(() => upgradeAllRuntimesApi());
        return;
      }

      const rtRemoveBtn = target.closest('[data-action="rt-remove"]') as HTMLElement | null;
      if (rtRemoveBtn && rtRemoveBtn.dataset.backend) {
        const backend = rtRemoveBtn.dataset.backend as BackendId;
        void removeRuntimeApi(backend)
          .then(async (res) => {
            if (res?.backends) state.runtimes = res.backends;
            state.runtimesNote = t('saved');
            state.runtimesNoteErr = false;
            renderUpdateBanner();
            await loadDoctor(true);
          })
          .catch((err) => {
            state.runtimesNote = err instanceof Error ? err.message : String(err);
            state.runtimesNoteErr = true;
          })
          .finally(() => render(true));
        return;
      }

      // --- Direct Composer Handlers ---
      if (target.closest('[data-action="open-direct-composer"]')) {
        state.directComposerOpen = true;
        state.selectedRunId = '';
        state.directCd = state.directCd || state.workspaceUris[0] || '';
        state.directNote = '';
        state.directNoteErr = false;
        state.mobilePane = 'detail';
        render(true);
        return;
      }

      if (target.closest('[data-action="close-direct-composer"]')) {
        state.directComposerOpen = false;
        ensureSelection(false);
        render(true);
        return;
      }

      if (target.closest('[data-action="send-direct-submit"]')) {
        void submitDirectRun();
      }
    });

    root.addEventListener('change', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;

      if (target.id === 'settings-backend-select') {
        const val = (target as HTMLSelectElement).value as BackendSelection;
        void applyConfigPatch({ default_backend: val });
        return;
      }

      if (target.id === 'settings-gateway-select') {
        const val = (target as HTMLSelectElement).value;
        void applyConfigPatch({ default_gateway_id: val }).then(() => {
          state.defaultGatewayId = val;
        });
        return;
      }

      if (target.id === 'settings-model-select') {
        const val = (target as HTMLSelectElement).value;
        void applyConfigPatch({ default_model: val });
        return;
      }

      if (target.id === 'effort-select') {
        const sel = target as HTMLSelectElement;
        void applyConfigPatch({ reasoning_effort: sel.value });
        return;
      }

      if (target.id === 'resp-delegation-model' && state.responsibilities) {
        const val = (target as HTMLSelectElement).value as DelegationModel;
        void saveResponsibilitiesObject({ ...state.responsibilities, default_delegation_model: val });
        return;
      }

      if (target.id === 'resp-wait-mode' && state.responsibilities) {
        const val = (target as HTMLSelectElement).value as WaitMode;
        void saveResponsibilitiesObject({ ...state.responsibilities, default_wait_mode: val });
        return;
      }

      if (target.id === 'resp-fallback-owner' && state.responsibilities) {
        const val = (target as HTMLSelectElement).value as ResponsibilityOwner;
        void saveResponsibilitiesObject({ ...state.responsibilities, fallback_owner: val });
        return;
      }

      if (target.matches?.('.hub-rule-toggle') && state.responsibilities) {
        const rid = target.getAttribute('data-rule-id') || '';
        const checked = (target as HTMLInputElement).checked;
        const nextRules = state.responsibilities.rules.map((r) => (
          r.id === rid ? { ...r, enabled: checked } : r
        ));
        void saveResponsibilitiesObject({ ...state.responsibilities, preset: 'custom', rules: nextRules });
        return;
      }

      if (target.id === 'direct-backend-select') {
        state.directBackend = (target as HTMLSelectElement).value as BackendSelection;
        return;
      }
      if (target.id === 'direct-gateway-select') {
        state.directGatewayId = (target as HTMLSelectElement).value;
        return;
      }
      if (target.id === 'direct-effort-select') {
        state.directEffort = (target as HTMLSelectElement).value;
        return;
      }
      if (target.id === 'direct-sandbox-select') {
        state.directSandbox = (target as HTMLSelectElement).value as SandboxMode;
      }
    });

    root.addEventListener('submit', (ev: Event) => {
      const form = (ev.target as HTMLElement | null)?.closest('form') as HTMLFormElement | null;
      if (!form) return;
      if (form.id === 'resp-rule-form' && state.responsibilities && state.respEditingRule) {
        ev.preventDefault();
        const fd = new FormData(form);
        const globsRaw = String(fd.get('path_globs') || '');
        const updatedRule: ResponsibilityRule = {
          ...state.respEditingRule,
          name: String(fd.get('name') || '').trim(),
          owner: (String(fd.get('owner') || 'subagent') as ResponsibilityOwner),
          match_description: String(fd.get('match_description') || '').trim(),
          path_globs: globsRaw.split(',').map((s) => s.trim()).filter(Boolean),
          backend: (String(fd.get('backend') || 'auto') as BackendSelection),
          gateway_id: String(fd.get('gateway_id') || '').trim(),
          model: String(fd.get('model') || '').trim(),
          sandbox: (String(fd.get('sandbox') || 'workspace-write') as SandboxMode),
          reasoning_effort: String(fd.get('reasoning_effort') || ''),
          strict_guard: fd.has('strict_guard'),
          notes: String(fd.get('notes') || '').trim(),
        };
        const existingIdx = state.responsibilities.rules.findIndex((r) => r.id === updatedRule.id);
        const nextRules = existingIdx >= 0
          ? state.responsibilities.rules.map((r, i) => (i === existingIdx ? updatedRule : r))
          : [...state.responsibilities.rules, updatedRule];
        void saveResponsibilitiesObject({
          ...state.responsibilities,
          preset: 'custom',
          rules: nextRules,
        });
        return;
      }
      if (form.id === 'gateway-editor-form') {
        ev.preventDefault();
        const fd = new FormData(form);
        const id = String(fd.get('id') || '').trim();
        const authType = String(fd.get('auth_type') || 'secret') as GatewayAuthType;
        const apiKey = String(fd.get('api_key') || '').trim();
        const modelsRaw = String(fd.get('models') || '');
        const payload = {
          id,
          name: String(fd.get('name') || '').trim() || id,
          protocol: String(fd.get('protocol') || 'openai-completions') as GatewayProtocol,
          base_url: String(fd.get('base_url') || '').trim(),
          auth_type: authType,
          secret_ref: state.gatewayEditing?.secret_ref || (authType === 'secret' ? id : ''),
          default_model: String(fd.get('default_model') || '').trim(),
          models: modelsRaw.split(',').map((s) => s.trim()).filter(Boolean),
          preferred_backend: String(fd.get('preferred_backend') || 'auto') as BackendSelection,
          enabled: true,
          ...(apiKey ? { api_key: apiKey } : {}),
        };
        void saveGatewayApi(payload)
          .then(async (res) => {
            if (res?.ok) {
              state.gateways = res.gateways;
              state.defaultGatewayId = res.default_gateway_id;
              state.gatewayEditing = null;
              state.gatewayNote = t('saved');
              state.gatewayNoteErr = false;
              await loadDoctor(true);
            }
          })
          .catch((err) => {
            state.gatewayNote = err instanceof Error ? err.message : String(err);
            state.gatewayNoteErr = true;
          })
          .finally(() => render(true));
      }
    });

    root.addEventListener('scroll', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || target.id !== 'region-detail-stream') return;
      const dist = target.scrollHeight - target.clientHeight - target.scrollTop;
      const nearBottom = dist < 48;
      const following = nearBottom || (followTarget !== null && target.scrollTop > lastStreamTop);
      if (!following || dist <= 1) followTarget = null;
      lastStreamTop = target.scrollTop;
      const changed = state.stickToBottom !== following || (nearBottom && state.hasNewBelow);
      state.stickToBottom = following;
      target.classList.toggle('is-following', following);
      if (nearBottom) {
        state.hasNewBelow = false;
      }
      if (changed) {
        const jumpBtn = getElById('jump-latest-btn');
        if (jumpBtn) {
          const selectedStatus = getSelectedRunRecord(state)?.status;
          jumpBtn.hidden = !(state.hasNewBelow && selectedStatus === 'running' && !state.stickToBottom);
        }
      }
    }, true);

    root.addEventListener('compositionstart', () => {
      state.imeComposing = true;
    });

    root.addEventListener('compositionend', (ev: Event) => {
      state.imeComposing = false;
      const target = ev.target as HTMLElement | null;
      if (target && target.id === 'session-search-input') {
        state.searchQuery = (target as HTMLInputElement).value;
        render();
      } else if (target && target.id === 'review-filter-input') {
        state.reviewFilter = (target as HTMLInputElement).value;
        render();
      }
    });

    root.addEventListener('input', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.id === 'settings-timeout-input') {
        state.settingsTimeoutDraft = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'guard-dir-input') {
        state.guardDirDraft = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'direct-prompt-input') {
        state.directPrompt = (target as HTMLTextAreaElement).value;
        return;
      }
      if (target.id === 'direct-cd-input') {
        state.directCd = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'direct-model-input') {
        state.directModel = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'followup-input') {
        state.followupDraft = (target as HTMLTextAreaElement).value;
        syncComposerHeight();
        return;
      }
      if (target.id === 'session-search-input') {
        state.searchQuery = (target as HTMLInputElement).value;
        if (!state.imeComposing) {
          patchSessionList();
          updateRelativeTimes();
        }
        return;
      }
      if (target.id === 'review-filter-input') {
        state.reviewFilter = (target as HTMLInputElement).value;
        if (!state.imeComposing) {
          const listEl = getElById('review-drawer-list');
          if (listEl) {
            const listHtml = renderReviewDrawerList(getReviewRunRecord(state), state, t);
            patchRegion(listEl, listHtml, listHtml);
          }
        }
      }
    });

    root.addEventListener('focusout', () => {
      if (deferredSettingsPatch || deferredStripPatch || deferredRolesPatch) {
        setTimeout(() => {
          if (deferredSettingsPatch || deferredStripPatch || deferredRolesPatch) {
            render();
          }
        }, 0);
      }
    });

    root.addEventListener('keydown', (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.id === 'guard-dir-input' && ev.key === 'Enter') {
        ev.preventDefault();
        const addBtn = queryEl('[data-action="add-guard-dir"]');
        addBtn?.click();
        return;
      }
      if (target.id === 'followup-input' && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        void handleFollowup(state.followupAction, (target as HTMLTextAreaElement).value);
        return;
      }
      if ((ev.key === 'Enter' || ev.key === ' ') && target.hasAttribute('data-session-row')) {
        ev.preventDefault();
        const runId = target.getAttribute('data-run-id') || '';
        if (runId) selectRun(runId);
        return;
      }
      if (ev.key === 'Enter' || ev.key === ' ') {
        const cycleBar = target.closest?.('.cbar[data-cy-key]') as HTMLElement | null;
        if (cycleBar) {
          ev.preventDefault();
          openCycleDrill(cycleBar);
          return;
        }
        const segBar = target.closest?.('.sbar[data-seg-idx]') as HTMLElement | null;
        if (segBar) {
          const poolEl = segBar.closest('.wcy-pool.is-drill') as HTMLElement | null;
          if (poolEl) {
            ev.preventDefault();
            selectCycleSegment(poolEl, Number(segBar.getAttribute('data-seg-idx')));
          }
        }
      }
    });

    root.addEventListener('mouseover', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      const segBar = target.closest('.sbar[data-seg-idx]') as HTMLElement | null;
      if (!segBar) return;
      const poolEl = segBar.closest('.wcy-pool.is-drill') as HTMLElement | null;
      if (!poolEl) return;
      selectCycleSegment(poolEl, Number(segBar.getAttribute('data-seg-idx')));
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('toggle', (ev: Event) => {
      const el = ev.target as HTMLDetailsElement | null;
      if (!el || typeof el.matches !== 'function' || !el.matches('details[data-key]')) return;
      const key = el.dataset.key || '';
      if (!key || el.open === el.hasAttribute('data-rendered-open')) return;
      el.toggleAttribute('data-rendered-open', el.open);
      if (el.open) {
        state.openKeys.add(key);
        state.closedKeys.delete(key);
      } else {
        state.openKeys.delete(key);
        state.closedKeys.add(key);
      }
    }, true);

    document.addEventListener('click', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (state.quickMenu && (!target || typeof target.closest !== 'function' || !target.closest('.quick-field'))) {
        const clickedComposerInput = Boolean(target && typeof target.closest === 'function' && target.closest('#followup-input'));
        state.quickMenu = '';
        render(true);
        if (clickedComposerInput) {
          focusComposerEnd();
        }
      }
    });

    document.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (state.quickMenu) {
          const wasFollowupMenu =
            state.quickMenu === 'followup-model'
            || state.quickMenu === 'followup-effort'
            || state.quickMenu === 'followup-sandbox';
          state.quickMenu = '';
          render(true);
          if (wasFollowupMenu) {
            focusComposerEnd();
          }
          return;
        }
        if (state.reviewDrawerOpen) {
          state.reviewDrawerOpen = false;
          render();
          return;
        }
        if (state.cycleDrill) {
          state.cycleDrill = null;
          render();
          return;
        }
        if (state.cancelConfirmRunId) {
          state.cancelConfirmRunId = '';
          render();
          return;
        }
        if (state.mobilePane === 'detail') {
          state.mobilePane = 'master';
          render();
        }
        return;
      }

      if (isEditableTarget(ev.target)) return;

      if (ev.key === '/') {
        ev.preventDefault();
        if (state.activeTab !== 'live') {
          state.activeTab = 'live';
          state.mobilePane = 'master';
          render();
        }
        (getElById('session-search-input') as HTMLInputElement | null)?.focus();
        return;
      }
      if (ev.key === 'j') {
        moveSelection(1);
        return;
      }
      if (ev.key === 'k') {
        moveSelection(-1);
        return;
      }
      if (ev.key === 'f') {
        state.fullView = !state.fullView;
        writeStorage('agyHub.fullView', state.fullView ? '1' : '0');
        render();
      }
    });
  }

  if (typeof window !== 'undefined' && window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange((uris: string[]) => {
      state.workspaceUris = normalizeWorkspaceList(uris);
      if (!state.scopeManual) {
        state.scopeFilter = resolveDefaultScope(
          state.sessions,
          state.conversationId,
          state.workspaceUris,
          state.conversations
        );
      }
      render();
      if (state.activeTab === 'stats') {
        void loadTabStats().then(() => render());
      }
    });
  }

  const onWakeUpdate = () => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (Date.now() - lastUpdateCheckAt >= UPDATE_WAKE_THROTTLE_MS) {
      void checkUpdate(false);
    }
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onWakeUpdate);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (streamTimer !== null && typeof clearTimeout === 'function') {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        return;
      }
      const nextCid = readSidecarConversationId();
      if (nextCid && nextCid !== state.conversationId) {
        void loadRuns(true, true).then(async (changed) => {
          if (!changed) return;
          render();
          if (state.selectedRunId) await loadSessionDetails(state.selectedRunId, true);
        });
        return;
      }
      if (state.selectedRunId && isSelectedRunRunning()) {
        void loadRunDetail(state.selectedRunId, false);
      }
      updateRelativeTimes();
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onWakeUpdate);
  }

  applyDocumentLang();
  state.doctorLoading = true;
  render();

  await loadWorkspaceUris();

  const runsTask = (async () => {
    await loadRuns(true);
    render();
    if (state.selectedRunId) {
      await loadSessionDetails(state.selectedRunId, true);
    }
    if (state.activeTab === 'stats') {
      await loadTabStats();
      render();
    }
  })();

  const doctorTask = (async () => {
    await Promise.all([
      loadDoctor(),
      loadResponsibilities(),
      loadGateways(),
      loadRuntimes(false),
    ]);
    render();
  })();

  void checkUpdate(false);
  await Promise.all([runsTask, doctorTask]);

  if (typeof setInterval === 'function') {
    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void (async () => {
        if (await loadRuns(false)) {
          render();
        }
        if (state.selectedRunId) {
          const sess = findSelectedSession(state);
          const missingEarlier = Boolean(sess && sess.runs.some((r) => !state.detailCache.has(r.run_id)));
          if (missingEarlier) {
            await loadSessionDetails(state.selectedRunId, false);
          }
        }
      })();
    }, TREE_POLL_MS);

    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void (async () => {
        await loadDoctor();
        render();
      })();
    }, DOCTOR_POLL_MS);

    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (state.activeTab !== 'stats') return;
      void (async () => {
        await loadTabStats();
        render();
      })();
    }, STATS_POLL_MS);

    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void checkUpdate(false);
    }, UPDATE_POLL_MS);

    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      updateRelativeTimes();
    }, 30_000);
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('error', (ev: ErrorEvent) => renderFatal(ev.error || ev.message));
    window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => renderFatal(ev.reason));
  }
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => { void boot(); });
  } else {
    void boot();
  }
}
