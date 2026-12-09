import {
  applyResponsibilityPresetApi,
  bindScopeApi,
  cancelCodexLoginApi,
  cancelRunApi,
  captureBrowserScreenshotApi,
  checkRuntimeUpdatesApi,
  clearScopeApi,
  copyText,
  clearGatewayHealthApi,
  decideApprovalApi,
  deleteCodexAccountApi,
  deleteDshPool,
  deleteGatewayApi,
  esc,
  fetchBrowserSessionsApi,
  fetchCodexAccountsApi,
  fetchCodexLoginStatusApi,
  fetchContextBudgetApi,
  fetchDoctor,
  fetchDshPools,
  fetchEnginesOverviewApi,
  fetchGateways,
  fetchResponsibilities,
  fetchRunDetail,
  fetchRunDiff,
  fetchRunFiles,
  fetchRuns,
  fetchRuntimeProgress,
  fetchRuntimes,
  fetchScopesApi,
  fetchStats,
  fetchQuota,
  fetchUpdateProgress,
  fetchUpdateStatus,
  fetchCodexWakeStatus,
  importCodexAuthJsonApi,
  importHostCodexAccountApi,
  installRuntimeApi,
  installUpdateApi,
  previewResponsibilitiesApi,
  probeGatewayApi,
  refreshDshPoolQuotas,
  refreshGatewayQuotasApi,
  repairWindowsWorkspaceAclApi,
  reorderDshPoolMembers,
  reorderGatewaysApi,
  resumeQuotaGuardApi,
  saveCustomTemplatesApi,
  saveDshPool,
  saveEngineSettingsApi,
  saveGatewayApi,
  saveResponsibilitiesApi,
  selectFollowupQueueBatch,
  sendDirectRunApi,
  sendFollowupApi,
  sendBrowserInputApi,
  sendBrowserNavigateApi,
  sendBrowserTakeoverApi,
  serializeFollowupQueueStorage,
  setAutoSubstituteApi,
  setCodexAutoWakeApi,
  setDshPoolStrategy,
  setGlobalDshPoolStrategyApi,
  setUserGuidelinesApi,
  startCodexLoginApi,
  steerRunApi,
  testGatewayApi,
  updateCodexAccountApi,
  updateConfigApi,
  updateDshPoolMember,
  upgradeAllRuntimesApi,
  upgradeRuntimeApi,
} from './api.js';
import { patchRegion, patchTree, reconcileChildren } from './dom.js';
import {
  createTranslator,
  detectDefaultLang,
  fmtDuration,
  fmtEffort,
  fmtRelativeTime,
  localeFor,
  normalizeLang,
} from './i18n.js';
import { normalizeWorkspaceList, normalizeWorkspacePath, resolveDefaultScope } from './scope.js';
import {
  ALLOWED_CLIENT_IMAGE_TYPES,
  hydrateLocalImages,
  MAX_CLIENT_IMAGE_BYTES,
  MAX_CLIENT_IMAGES,
  readFileAsDataUrl,
  uploadImageFile,
} from './media.js';
import { getEffortChoices } from './model-efforts.js';
import { OK_CHECK_SVG } from './icons.js';
import {
  ACTIVE_TABS,
  SCOPE_FILTERS,
  STATS_WINDOWS,
  type ActiveTab,
  type AppState,
  type ApprovalPolicy,
  type BackendId,
  type BackendSelection,
  type BrowserPolicy,
  type BrowserTabSnapshot,
  type BuiltinPresetId,
  type CodexAccountStrategy,
  type ComposerImageAttachment,
  type ConfigPatch,
  type ContextEngineKey,
  type CustomResponsibilityTemplate,
  type DshGatewayOccupancy,
  type DshPoolDraft,
  type DshPoolEntry,
  type DshPoolOccupancy,
  type DshPoolStrategy,
  type DshProviderDraft,
  type DshSessionMode,
  type FollowupAction,
  type GatewayProtocol,
  type HistoryRecord,
  type Lang,
  type LightboxItem,
  type MaskedGatewayProfile,
  type McpAutoApproveMode,
  type PendingApproval,
  type ProviderTemplateId,
  type QueuedFollowup,
  type ResponsibilityConfig,
  type ResponsibilityOwner,
  type ResponsibilityPreset,
  type ResponsibilityRule,
  type RuleVerifyMode,
  type RuleWorkspaceMode,
  type RunDetailResponse,
  type SandboxMode,
  type ScopeFilter,
  type ScopeType,
  type SessionTreeNode,
  type SessionTurnNode,
  type SourceFilter,
  type StatsEngineFilter,
  type StatsWindow,
  type StreamEvent,
  type SubagentPolicy,
  type SwimlaneId,
  type UnifiedDshModel,
  type UsagePriority,
  type UserGuidelinesConfig,
  type VerificationPolicy,
  type WorkedBlock,
  type WorktreePolicy,
} from './types.js';
import { CHEV_DOWN_SVG } from './icons.js';
import { browserFrameSrc, findLiveBrowserSession, formatCursorState, isBlankBrowserUrl, renderCursorPillHtml } from './views/browser-pane.js';
import {
  hasScopedActiveSessions,
  renderConfigPane,
  renderLiveFooter,
  renderLiveFilters,
  renderTopBar,
} from './views/controls.js';
import {
  PROVIDER_TEMPLATES,
  dshPoolCandidateGateways,
  filterDshDraftModels,
  normalizeDshPoolStrategy,
  renderDshModelCheckListHtml,
  renderDshModelSearchMetaHtml,
  renderDshPoolDrilldown,
  renderDshProviderDrilldown,
  renderEnginesPane,
  sortedDshProviders,
} from './views/engines.js';
import { renderReviewDrawerList, renderReviewDrawerShell } from './views/review-drawer.js';
import {
  buildDetailStreamItems,
  findSelectedSession,
  getReviewRunRecord,
  getSelectedRunRecord,
  renderDetailDock,
  renderDetailFooter,
  renderDetailHeader,
  renderLightboxHtml,
  resolveActiveSessionBrowser,
} from './views/run-detail.js';
import { getFilteredSessions, renderSessionTree } from './views/run-tree.js';
import { USER_GUIDELINES_MAX_CHARS } from './views/guidelines-section.js';
import {
  applyTargetToRule,
  areRulesEqual,
  buildRoleEditDraft,
  collectReadyModelSlots,
  collectRuleEffortChoices,
  commitRoleEditDraft,
  createNewRoleEditDraft,
  decodeRouteTarget,
  hasEnabledRuleInLane,
  moveRuleInGroup,
  planCrossEngineTransfer,
  promoteRuleInGroup,
  reorderRoleUnits,
  reorderRuleInGroup,
  resolveGlobalSchemeKey,
  resolveWorkbenchState,
} from './views/responsibilities.js';
import {
  computeSinceIso,
  findCycleByKey,
  pickDefaultSegIndex,
  renderSegmentFootHtml,
  renderStatsPane,
} from './views/stats.js';
import { renderStatusStrip } from './views/status-strip.js';
import { buildUpdateBannerState } from './views/update-banner.js';
import { LOAD_MORE_SEGMENTS, parseReasoningTextFast, splitReasoningSegments } from './reasoning-segments.js';
import { StreamSmoother } from './stream-smoother.js';
import { canFastSkipReasoningRender, classifyDetailFetchFailure, computeWorkedBlocks, isStaleStreamPayload, mergeIncomingRunEvents } from './worked-blocks.js';

const TREE_POLL_MS = 3000;
const STREAM_POLL_MS = 160;
const RUN_STREAM_OPEN_TIMEOUT_MS = 4000;
const BROWSER_POLL_MS = 350;
const DOCTOR_POLL_MS = 60000;
const STATS_POLL_MS = 30000;
const UPDATE_POLL_MS = 30 * 60 * 1000;
const UPDATE_WAKE_THROTTLE_MS = 10 * 60 * 1000;
const UPDATE_MANUAL_FORCE_COOLDOWN_MS = 8 * 1000;
const UPDATE_RELOAD_POLL_MS = 600;
const UPDATE_RELOAD_MAX_ATTEMPTS = 25;
const UPDATE_PROGRESS_POLL_MS = 180;
const FOLLOWUP_QUEUE_STORAGE_KEY = 'agyHub.followupQueue';
const FOLLOWUP_QUEUE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Object-identity tracker for queued followups (Set or WeakSet). */
export interface QueueItemTracker {
  has(item: QueuedFollowup): boolean;
}

/** A queued followup that is mid-steer or was already steered must never be auto-dispatched. */
export function isQueueItemSteerLocked(
  item: QueuedFollowup,
  steeringQueue: QueueItemTracker,
  steeredQueue: QueueItemTracker,
): boolean {
  return steeringQueue.has(item) || steeredQueue.has(item);
}

/** Drop steer-locked items before auto-dispatch groups/batches are selected. */
export function filterQueueItemsForAutoDispatch(
  items: readonly QueuedFollowup[],
  steeringQueue: QueueItemTracker,
  steeredQueue: QueueItemTracker,
): QueuedFollowup[] {
  return items.filter((item) => !isQueueItemSteerLocked(item, steeringQueue, steeredQueue));
}

/**
 * Guard a steer click against a stale index (`data-queue-key`), double clicks,
 * already-steered items and disabled buttons.
 */
export function canStartQueueSteer(
  item: QueuedFollowup | undefined,
  queueKey: string | undefined,
  steeringQueue: QueueItemTracker,
  steeredQueue: QueueItemTracker,
  disabled = false,
): item is QueuedFollowup {
  if (!item || disabled) return false;
  if (queueKey && item.queuedAt !== queueKey) return false;
  return !isQueueItemSteerLocked(item, steeringQueue, steeredQueue);
}

/**
 * Drop items that an overlapping processFollowupQueue() already dispatched
 * (no longer present in the live queue) as well as steer-locked items.
 */
export function filterQueueItemsStillQueued(
  items: readonly QueuedFollowup[],
  liveQueue: readonly QueuedFollowup[],
  steeringQueue: QueueItemTracker,
  steeredQueue: QueueItemTracker,
): QueuedFollowup[] {
  const present = new Set(liveQueue);
  return items.filter((item) => present.has(item)
    && !isQueueItemSteerLocked(item, steeringQueue, steeredQueue));
}

/** Only re-dispatch when the steer definitively never reached the run. */
export function shouldRedispatchAfterFailedSteer(
  resOk: boolean,
  definitiveNotRunning: boolean,
  runFinished: boolean,
): boolean {
  return !resOk && definitiveNotRunning && runFinished;
}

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
  if (raw === 'roles' || raw === 'settings') return 'config';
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
  const storedLangPref = readStorage('agyHub.lang', '');
  const initialLang = detectDefaultLang(navLang, storedLangPref);
  const initialConversationId = readSidecarConversationId();
  const storedWindow = readStorage('agyHub.statsWindow', '7d');
  const initialWindow: StatsWindow = (STATS_WINDOWS as readonly string[]).includes(storedWindow)
    ? (storedWindow as StatsWindow)
    : '7d';
  const storedEngine = readStorage('agyHub.statsEngine', 'all');
  const initialStatsEngine: StatsEngineFilter =
    storedEngine === 'codex' || storedEngine === 'dsh' ? storedEngine : 'all';

  const state: AppState = {
    lang: initialLang,
    activeTab: initialConversationId ? 'live' : normalizeTabStorage(readStorage('agyHub.tab', 'live')),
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
    statsEngine: initialStatsEngine,
    contextBudget: null,
    contextBudgetLoading: false,
    contextBudgetSandbox: 'workspace-write',
    contextBudgetExpanded: 'none',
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
    fullView: !initialConversationId && readStorage('agyHub.fullView', '') === '1',
    mobilePane: 'master',
    detailMode: 'run',
    reviewDrawerOpen: false,
    reviewFilter: '',
    collapsedSessions: new Set<string>(),
    collapsedConvGroups: new Set<string>(),
    collapsedProjectGroups: new Set<string>(),
    expandedShowAllSessions: new Set<string>(),
    expandedPrompts: new Set<string>(),
    openKeys: new Set<string>(),
    closedKeys: new Set<string>(),
    reasoningVisibleCounts: new Map<string, number | 'all'>(),
    reasoningUnfollowedKeys: new Set<string>(),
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
    dismissedUpdateVersion: readStorage('agyHub.dismissedUpdate', ''),
    responsibilities: null,
    respBuiltinPresets: {},
    respDshModelEfforts: undefined,
    respCodexAvailable: undefined,
    respDshAvailable: undefined,
    respCodexUnavailableReason: undefined,
    respViewingKey: '',
    respDraftRulesByKey: {},
    respDraftPriorityByKey: {},
    respPreview: '',
    respPreviewOpen: false,
    respGuidelinesDraft: undefined,
    respSaving: false,
    respNote: '',
    respNoteErr: false,
    respEditingRule: null,
    respEditingRole: null,
    respIsNewRule: false,
    respMigration: null,
    respQuickAddLane: null,
    respQuickAddTarget: '',
    respTemplateCreating: false,
    respTemplateRenamingId: '',
    respSchemeNameDraft: '',
    openHubMenu: '',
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
    runtimesProgressByBackend: {},
    runtimesDonePhaseByBackend: {},
    runtimesChecking: false,
    runtimesNote: '',
    runtimesNoteErr: false,
    enginesOverview: null,
    enginesLoading: false,
    enginesNote: '',
    enginesNoteErr: false,
    codexImporting: false,
    codexLogin: null,
    codexAccounts: [],
    codexAccountsStrategy: 'sequential',
    codexActiveAccountId: '',
    codexAccountsRefreshing: false,
    codexAccountsBusyId: '',
    codexAddMenuOpen: false,
    codexImportJsonOpen: false,
    codexImportJsonText: '',
    codexImportJsonLabel: '',
    selectedQuotaAccountId: '',
    scopes: null,
    scopeTemplates: [],
    scopePopover: null,
    scopeSavingKey: '',
    stripIssuesOpen: false,
    dshProviderDraft: null,
    dshPools: [],
    dshPoolOccupancy: {},
    dshGatewayOccupancy: {},
    dshUnifiedModels: [],
    dshPoolStrategy: 'sequential',
    dshPoolIsPeak2x: false,
    dshPoolDraft: null,
    dshPoolQuotaRefreshing: false,
    dshPoolNote: '',
    dshPoolNoteErr: false,
    directComposerOpen: false,
    directPrompt: '',
    directCd: '',
    directBackend: 'auto',
    directGatewayId: '',
    directModel: '',
    directEffort: '',
    directSandbox: '',
    directSending: false,
    directNote: '',
    directNoteErr: false,
    directImages: [],
    followupImages: [],
    lightbox: undefined,
    browserCardCollapsed: new Set<string>(),
    browserSessions: {},
    browserInteractiveKeys: new Set<string>(),
    browserUrlDrafts: {},
    streamDisplayLengths: new Map(),
    pendingApprovals: [],
    approvalsDecidingIds: new Set<string>(),
    wakeState: null,
    wakeToggleBusy: false,
    wakeNotice: '',
  };

  let t = createTranslator(state.lang);
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  let stripNoteTimer: ReturnType<typeof setTimeout> | null = null;
  let respToastTimer: ReturnType<typeof setTimeout> | null = null;
  let streamTimer: ReturnType<typeof setTimeout> | null = null;
  const streamClientId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let runStreamSource: EventSource | null = null;
  let runStreamRunId = '';
  let runStreamConnected = false;
  let runStreamOpenTimer: ReturnType<typeof setTimeout> | null = null;
  let runStreamBlockedUntil = 0;
  let runStreamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let runStreamReconnectDelayMs = 2000;
  const streamSmoother = new StreamSmoother();
  let smootherRafId: number | null = null;
  let smootherLastTs = 0;
  let browserPollTimer: ReturnType<typeof setInterval> | null = null;
  let browserSessionsRequest: ReturnType<typeof fetchBrowserSessionsApi> | null = null;
  let browserStreamSource: EventSource | null = null;
  let browserStreamSessionId = '';
  let browserStreamConnected = false;
  let browserStreamOpenTimer: ReturnType<typeof setTimeout> | null = null;
  let browserStreamBlockedUntil = 0;
  const closedBrowserSessionIds = new Set<string>();
  let liveTickTimer: ReturnType<typeof setInterval> | null = null;
  let updateProgressTimer: ReturnType<typeof setInterval> | null = null;
  let runtimeProgressTimer: ReturnType<typeof setInterval> | null = null;
  let codexLoginTimer: ReturnType<typeof setInterval> | null = null;
  let dshAutoProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let bannerExitTimer: ReturnType<typeof setTimeout> | null = null;
  const runtimeDoneTimers: Partial<Record<BackendId, ReturnType<typeof setTimeout>>> = {};
  let updateProgressInFlight = false;
  let runtimeProgressInFlight = false;
  let codexLoginInFlight = false;
  const prevRuntimeActive: Record<BackendId, boolean> = { codex: false, dsh: false };
  let lastUpdateCheckAt = 0;
  let lastManualUpdateForceAt = 0;
  let manualRefreshCount = 0;
  let deferredEnginesPatch = false;
  const detailInFlight = new Set<string>();
  const detailPayloadVersion = new Map<string, number>();
  const detailConsecutiveFailures = new Map<string, number>();
  const queueDispatching = new Set<string>();
  const steeringQueueItems = new Set<QueuedFollowup>();
  const steeredQueueItems = new WeakSet<QueuedFollowup>();
  let runsInFlight = false;
  let runsSeq = 0;
  let doctorSeq = 0;
  let enginesOverviewSeq = 0;
  let dshModeSeq = 0;
  let statsSeq = 0;
  let ctxBudgetSeq = 0;
  let configPatchSeq = 0;
  let langSyncSeq = 0;
  let deferredConfigPatch = false;
  let deferredStripPatch = false;
  let deferredDshDrillPatch = false;
  let dshDrillPatchEpoch = 0;
  let streamRenderedKey = '';
  let streamRenderedRunIds = new Set<string>();
  let renderRafId: number | ReturnType<typeof setTimeout> | null = null;
  let renderUseRaf = false;
  let followTarget: number | null = null;
  const MAX_DETAIL_CACHE_ENTRIES = 20;
  const MAX_FILES_CACHE_ENTRIES = 30;
  const MAX_DIFF_CACHE_ENTRIES = 30;
  let lastStreamTop = 0;
  let collapseAnchorUntil = 0;
  let imeEndedAt = 0;
  const collapseCompensators = new WeakMap<HTMLDetailsElement, () => void>();
  let alignedBrowserAnchorKey = '';
  const reasonLastScrollTop = new Map<string, number>();
  const reasonExpectedScrollTop = new Map<string, number>();
  let pendingReasoningAnchor: { key: string; prevScrollHeight: number; prevScrollTop: number } | null = null;

  function pruneReasoningState(): void {
    const MAX_REASONING_TRACKED = 128;
    const vis = state.reasoningVisibleCounts;
    if (vis) {
      while (vis.size > MAX_REASONING_TRACKED) {
        const oldest = vis.keys().next().value;
        if (oldest === undefined) break;
        vis.delete(oldest);
      }
    }
    const unfollowed = state.reasoningUnfollowedKeys;
    if (unfollowed) {
      while (unfollowed.size > MAX_REASONING_TRACKED) {
        const oldest = unfollowed.values().next().value;
        if (oldest === undefined) break;
        unfollowed.delete(oldest);
      }
    }
    while (reasonLastScrollTop.size > MAX_REASONING_TRACKED) {
      const oldest = reasonLastScrollTop.keys().next().value;
      if (oldest === undefined) break;
      reasonLastScrollTop.delete(oldest);
      reasonExpectedScrollTop.delete(oldest);
    }
  }

  function loadMoreReasoningSegments(key: string, bodyEl: HTMLElement | null, loadAll: boolean): void {
    if (!key) return;
    if (bodyEl?.dataset.reasonStreaming === '1') {
      state.reasoningUnfollowedKeys ??= new Set();
      state.reasoningUnfollowedKeys.add(key);
    }
    if (bodyEl) {
      pendingReasoningAnchor = {
        key,
        prevScrollHeight: bodyEl.scrollHeight,
        prevScrollTop: bodyEl.scrollTop,
      };
    }
    state.reasoningVisibleCounts ??= new Map();
    if (loadAll) {
      state.reasoningVisibleCounts.set(key, 'all');
    } else {
      const total = Number(bodyEl?.dataset.reasonTotalSegs || '0');
      const hidden = Number(bodyEl?.dataset.reasonHiddenSegs || '0');
      const curVisible = Math.max(0, total - hidden);
      state.reasoningVisibleCounts.set(key, curVisible + LOAD_MORE_SEGMENTS);
    }
    pruneReasoningState();
    render(true);
  }

  function syncReasoningScrollContainers(streamEl: HTMLElement): void {
    const bodies = Array.from(streamEl.querySelectorAll<HTMLElement>('.work-sub-body[data-reason-key]'));
    let anchoredKey = '';
    if (pendingReasoningAnchor) {
      const anchor = pendingReasoningAnchor;
      pendingReasoningAnchor = null;
      const target = bodies.find((el) => el.dataset.reasonKey === anchor.key);
      if (target) {
        const delta = target.scrollHeight - anchor.prevScrollHeight;
        const targetTop = Math.max(0, anchor.prevScrollTop + delta);
        reasonExpectedScrollTop.set(anchor.key, targetTop);
        target.scrollTop = targetTop;
        reasonLastScrollTop.set(anchor.key, targetTop);
        anchoredKey = anchor.key;
      }
    }

    for (const el of bodies) {
      if (!el.classList.contains('is-live-scroll')) continue;
      if (el.dataset.reasonStreaming !== '1') continue;
      const key = el.dataset.reasonKey || '';
      if (!key || key === anchoredKey || state.reasoningUnfollowedKeys?.has(key)) continue;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (maxScroll > 0 && Math.abs(maxScroll - el.scrollTop) > 1) {
        reasonExpectedScrollTop.set(key, maxScroll);
        el.scrollTop = maxScroll;
        reasonLastScrollTop.set(key, maxScroll);
      }
    }
  }

  function handleReasoningBodyScroll(el: HTMLElement): void {
    const key = el.dataset.reasonKey || '';
    if (!key) return;
    const expected = reasonExpectedScrollTop.get(key);
    if (expected !== undefined) {
      reasonExpectedScrollTop.delete(key);
      if (Math.abs(el.scrollTop - expected) <= 4) {
        reasonLastScrollTop.set(key, el.scrollTop);
        return;
      }
    }

    const prevTop = reasonLastScrollTop.get(key) ?? el.scrollTop;
    const curTop = el.scrollTop;
    reasonLastScrollTop.set(key, curTop);
    pruneReasoningState();

    const distFromBottom = el.scrollHeight - el.clientHeight - curTop;
    const nearBottom = distFromBottom <= 36;
    const isStreaming = el.dataset.reasonStreaming === '1';

    if (isStreaming) {
      state.reasoningUnfollowedKeys ??= new Set();
      if (!nearBottom && curTop < prevTop - 2) {
        if (!state.reasoningUnfollowedKeys.has(key)) {
          state.reasoningUnfollowedKeys.add(key);
          scheduleRender();
        }
      } else if (nearBottom && state.reasoningUnfollowedKeys.has(key)) {
        state.reasoningUnfollowedKeys.delete(key);
        scheduleRender();
      }
    }

    const hiddenCount = Number(el.dataset.reasonHiddenSegs || '0');
    if (pendingReasoningAnchor === null && hiddenCount > 0 && curTop <= 48 && curTop < prevTop) {
      loadMoreReasoningSegments(key, el, false);
    }
  }

  function isDetailPaneVisible(): boolean {
    return state.mobilePane === 'detail' || (state.fullView && Boolean(getSelectedRunRecord(state)));
  }

  function isRunDetailVisible(): boolean {
    return isDetailPaneVisible()
      && !(state.mobilePane === 'detail' && (state.detailMode === 'dsh-provider' || state.detailMode === 'dsh-pool'));
  }

  function isDshDrilldownMode(): boolean {
    if (state.mobilePane !== 'detail') return false;
    if (state.detailMode === 'dsh-pool') return Boolean(state.dshPoolDraft);
    return state.detailMode === 'dsh-provider' && Boolean(state.dshProviderDraft);
  }

  function activeSessionRunIds(): Set<string> {
    const protectedIds = new Set<string>();
    if (state.selectedRunId) protectedIds.add(state.selectedRunId);
    const selectedSess = findSelectedSession(state);
    if (selectedSess?.runs) {
      for (const r of selectedSess.runs) {
        if (r.run_id) protectedIds.add(r.run_id);
      }
    }
    return protectedIds;
  }

  function setLruMapEntry<V>(
    map: Map<string, V>,
    key: string,
    val: V,
    maxEntries: number,
    isProtected: (k: string) => boolean,
  ): void {
    map.delete(key);
    map.set(key, val);
    if (map.size <= maxEntries) return;
    for (const k of map.keys()) {
      if (map.size <= maxEntries) break;
      if (isProtected(k)) continue;
      map.delete(k);
    }
  }

  function setDetailCacheEntry(
    runId: string,
    entry: AppState['detailCache'] extends Map<string, infer V> ? V : never,
  ): void {
    const protectedIds = activeSessionRunIds();
    setLruMapEntry(state.detailCache, runId, entry, MAX_DETAIL_CACHE_ENTRIES, (k) => protectedIds.has(k));
  }

  function setFilesCacheEntry(
    runId: string,
    entry: AppState['filesCache'] extends Map<string, infer V> ? V : never,
  ): void {
    const protectedIds = activeSessionRunIds();
    setLruMapEntry(state.filesCache, runId, entry, MAX_FILES_CACHE_ENTRIES, (k) => protectedIds.has(k));
  }

  function setDiffCacheEntry(
    diffKey: string,
    entry: AppState['diffCache'] extends Map<string, infer V> ? V : never,
  ): void {
    const protectedIds = activeSessionRunIds();
    setLruMapEntry(state.diffCache, diffKey, entry, MAX_DIFF_CACHE_ENTRIES, (k) => {
      const idx = k.indexOf(':');
      return idx > 0 && protectedIds.has(k.slice(0, idx));
    });
  }

  function persistFollowupQueue(): boolean {
    if (state.followupQueue.length === 0) {
      removeStorage(FOLLOWUP_QUEUE_STORAGE_KEY);
      return true;
    }
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
        localStorage.setItem(FOLLOWUP_QUEUE_STORAGE_KEY, serializeFollowupQueueStorage(state.followupQueue));
      }
      return true;
    } catch {
      return false;
    }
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
      const images: ComposerImageAttachment[] = Array.isArray(rec.images)
        ? rec.images
            .filter((img): img is ComposerImageAttachment => Boolean(img && typeof img === 'object' && typeof (img as ComposerImageAttachment).path === 'string' && (img as ComposerImageAttachment).path.trim()))
            .map((img) => ({
              id: String(img.id || img.path),
              path: String(img.path),
              name: String(img.name || 'image'),
              mime: String(img.mime || 'image/png'),
              bytes: typeof img.bytes === 'number' ? img.bytes : 0,
              previewUrl: typeof img.previewUrl === 'string' ? img.previewUrl : '',
            }))
        : [];
      const browser = typeof rec.browser === 'boolean' ? rec.browser : undefined;
      const approvalPolicy: ApprovalPolicy | undefined = rec.approval_policy === 'ask'
        ? 'ask'
        : (rec.approval_policy === 'never' ? 'never' : undefined);
      const ts = Date.parse(queuedAt);
      if ((!note.trim() && images.length === 0) || (!sessionKey && !runId) || !Number.isFinite(ts) || now - ts > FOLLOWUP_QUEUE_MAX_AGE_MS) {
        dropped = true;
        continue;
      }
      valid.push({
        sessionKey,
        runId,
        note,
        model,
        effort,
        sandbox,
        ...(images.length > 0 ? { images } : {}),
        ...(browser !== undefined ? { browser } : {}),
        ...(approvalPolicy ? { approval_policy: approvalPolicy } : {}),
        queuedAt,
      });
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

    const showDetail = isDetailPaneVisible();
    const isDshDrill = showDetail && isDshDrilldownMode();
    const detailRes = !showDetail || isDshDrill ? null : buildDetailStreamItems(state, t);
    const dockHtml = !showDetail || isDshDrill ? '' : renderDetailDock(state, t);
    const streamHtml = !showDetail
      ? ''
      : (isDshDrill
        ? (state.detailMode === 'dsh-pool' && state.dshPoolDraft
          ? renderDshPoolDrilldown(state.dshPoolDraft, state, t)
          : renderDshProviderDrilldown(state.dshProviderDraft!, state, t))
        : (detailRes!.mode === 'items'
          ? detailRes!.items.map((it) => it.html).join('\n')
          : (detailRes!.emptyHtml || '')));

    return [
      `<div id="shell-root" class="${shellClasses}">`,
      '  <aside class="master-pane">',
      `    <div id="region-bar">${renderTopBar(state, t)}</div>`,
      '    <div id="region-update-banner" class="update-banner" role="status" data-testid="update-banner" hidden></div>',
      `    <div class="pane" id="pane-live" role="tabpanel" aria-labelledby="tab-live"${state.activeTab === 'live' ? '' : ' hidden'}>`,
      '      <div id="region-quota-banner" class="update-banner is-err" role="status" data-testid="quota-guard-banner" hidden></div>',
      `      <div id="region-filters">${renderLiveFilters(state, t)}</div>`,
      `      <div id="region-session-list">${renderSessionTree(state, t)}</div>`,
      '    </div>',
      `    <div class="pane" id="pane-engines" role="tabpanel" aria-labelledby="tab-engines" data-testid="engines-pane"${state.activeTab === 'engines' ? '' : ' hidden'}>`,
      `      <div id="region-strip">${renderStatusStrip(state, t)}</div>`,
      `      <div id="region-engines-body">${renderEnginesPane(state, t)}</div>`,
      '    </div>',
      `    <div class="pane" id="pane-config" role="tabpanel" aria-labelledby="tab-config" data-testid="config-pane"${state.activeTab === 'config' ? '' : ' hidden'}>${renderConfigPane(state, t)}</div>`,
      `    <div class="pane" id="pane-stats" role="tabpanel" aria-labelledby="tab-stats" data-testid="stats-pane"${state.activeTab === 'stats' ? '' : ' hidden'}>${renderStatsPane(state, t)}</div>`,
      `    <div id="region-live-footer">${renderLiveFooter(state, t)}</div>`,
      '  </aside>',
      '  <section class="detail-pane" data-testid="run-detail">',
      `    <header class="detail-bar" id="region-detail-bar"${!showDetail || isDshDrill ? ' hidden' : ''}>${!showDetail || isDshDrill ? '' : renderDetailHeader(state, t)}</header>`,
      `    <div class="detail-stream${isDshDrill ? ' is-drilldown' : ''}" id="region-detail-stream" data-testid="detail-stream">${streamHtml}</div>`,
      `    <button type="button" id="jump-latest-btn" class="jump-latest-btn" data-action="jump-latest" data-testid="jump-latest-btn"${showDetail && !isDshDrill && state.hasNewBelow && selectedRun?.status === 'running' && !state.stickToBottom ? '' : ' hidden'}>${CHEV_DOWN_SVG}<span>${esc(t('jumpToLatest'))}</span></button>`,
      `    <div class="detail-dock" id="region-detail-dock" data-testid="detail-dock"${!showDetail || isDshDrill || !dockHtml ? ' hidden' : ''}>${dockHtml}</div>`,
      `    <footer class="detail-foot" id="region-detail-foot"${!showDetail || isDshDrill ? ' hidden' : ''}>${!showDetail || isDshDrill ? '' : renderDetailFooter(state, t)}</footer>`,
      `    <aside class="review-drawer" id="region-review-drawer" data-testid="review-drawer" role="dialog" aria-modal="false"${showDetail && !isDshDrill && state.reviewDrawerOpen && selectedRun ? '' : ' hidden'}>`,
      showDetail && !isDshDrill ? renderReviewDrawerShell(selectedRun, state, t) : '',
      '    </aside>',
      '  </section>',
      '  <div id="region-toast" class="hub-toast" role="status" aria-live="polite" data-testid="resp-note" hidden></div>',
      '  <div id="region-lightbox"></div>',
      '</div>',
    ].join('\n');
  }

  function syncTextareaHeight(id: string): void {
    const ta = getElById(id) as HTMLTextAreaElement | null;
    if (!ta || !ta.style) return;
    ta.style.height = 'auto';
    if (ta.scrollHeight > 0) {
      ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
    }
  }

  function syncComposerHeight(): void {
    syncTextareaHeight('followup-input');
  }

  function syncDirectComposerHeight(): void {
    syncTextareaHeight('direct-prompt-input');
  }

  function focusTextareaEnd(id: string): void {
    const inp = getElById(id) as HTMLTextAreaElement | null;
    if (!inp) return;
    inp.focus();
    const len = inp.value.length;
    if (typeof inp.setSelectionRange === 'function') {
      inp.setSelectionRange(len, len);
    }
  }

  function focusComposerEnd(): void {
    focusTextareaEnd('followup-input');
  }

  function focusDirectComposerEnd(): void {
    focusTextareaEnd('direct-prompt-input');
  }

  function syncDirectWorkspace(): void {
    if (state.workspaceUris.length > 0 && (!state.directCd || !state.workspaceUris.includes(state.directCd))) {
      state.directCd = state.workspaceUris[0];
    }
  }

  function ensureDirectDefaults(): void {
    syncDirectWorkspace();
    if (state.directBackend === 'auto' && !state.directModel) {
      const { codexModels, dshPoolModels, dshModels } = collectReadyModelSlots(state);
      // Pools first: a pool alias routes across providers, a pin routes to one.
      const dshCandidates = [...dshPoolModels, ...dshModels];
      const defaultModel = (state.doctor?.defaults?.model || '').trim();
      const codexReady = state.doctor?.backends?.codex?.found && state.doctor?.backends?.codex?.authenticated;
      const defaultCodex = defaultModel ? codexModels.find((s) => s.model === defaultModel) : undefined;
      const defaultDsh = defaultModel ? dshCandidates.find((s) => s.model === defaultModel) : undefined;
      if (defaultCodex && codexReady) {
        state.directBackend = 'codex';
        state.directGatewayId = '';
        state.directModel = defaultCodex.model;
      } else if (defaultDsh) {
        state.directBackend = 'dsh';
        state.directGatewayId = defaultDsh.gatewayId;
        state.directModel = defaultDsh.model;
      } else if (codexReady && codexModels.length > 0) {
        state.directBackend = 'codex';
        state.directGatewayId = '';
        state.directModel = codexModels[0].model;
      } else if (dshCandidates.length > 0) {
        state.directBackend = 'dsh';
        state.directGatewayId = dshCandidates[0].gatewayId;
        state.directModel = dshCandidates[0].model;
      }
    }
  }

  function renderUpdateBanner(): void {
    const el = getElById('region-update-banner');
    if (!el) return;
    const res = buildUpdateBannerState(state, t);
    el.classList?.toggle('is-err', res.isErr);
    el.classList?.toggle('is-progress', res.isProgress);
    el.classList?.toggle('is-clickable', Boolean(res.isRuntimeBanner));
    if (res.isRuntimeBanner) el.setAttribute?.('data-rt-banner-goto', 'engines');
    else el.removeAttribute?.('data-rt-banner-goto');
    if (!res.visible) {
      el.classList?.remove('is-entering');
      if (el.hidden) {
        if (el.innerHTML !== '') el.innerHTML = '';
        return;
      }
      if (typeof setTimeout === 'function' && el.classList && typeof el.classList.add === 'function') {
        if (bannerExitTimer !== null) clearTimeout(bannerExitTimer);
        el.classList.add('is-leaving');
        bannerExitTimer = setTimeout(() => {
          bannerExitTimer = null;
          el.hidden = true;
          el.innerHTML = '';
          el.classList?.remove('is-leaving');
        }, 240);
      } else {
        el.hidden = true;
        if (el.innerHTML !== '') el.innerHTML = '';
      }
      return;
    }
    if (bannerExitTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(bannerExitTimer);
      bannerExitTimer = null;
    }
    el.classList?.remove('is-leaving');
    const wasHidden = Boolean(el.hidden);
    if (res.isProgress && !wasHidden) {
      const existingBar = el.querySelector?.('[data-update-progress]') as HTMLElement | null;
      const existingLabel = existingBar ? el.querySelector?.('[data-update-label]') : null;
      const existingPct = existingBar ? el.querySelector?.('[data-update-pct]') : null;
      const existingFill = existingBar ? (el.querySelector?.('[data-update-fill]') as HTMLElement | null) : null;
      const existingIcon = existingBar ? (el.querySelector?.('[data-update-icon]') as HTMLElement | null) : null;
      if (existingBar && existingLabel && existingPct && existingFill) {
        existingLabel.textContent = res.progressLabel || '';
        existingPct.textContent = res.progressPctText || '';
        if (existingIcon) {
          const nextDone = res.progressDone ? '1' : '0';
          if (existingIcon.dataset?.done !== nextDone) {
            if (existingIcon.dataset) existingIcon.dataset.done = nextDone;
            existingIcon.innerHTML = res.progressDone ? OK_CHECK_SVG : '<span class="spin"></span>';
          }
        }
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
    if (wasHidden && el.classList && typeof requestAnimationFrame === 'function') {
      el.classList.add('is-entering');
      el.innerHTML = res.html;
      el.hidden = false;
      void el.offsetHeight;
      requestAnimationFrame(() => {
        el.classList?.remove('is-entering');
      });
      return;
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

  function renderRespToast(): void {
    const el = getElById('region-toast');
    if (!el) return;
    const msg = String(state.respNote || '').trim();
    if (!msg) {
      el.hidden = true;
      el.classList?.toggle('is-err', false);
      patchRegion(el, '', 'hidden');
      return;
    }
    el.hidden = false;
    el.classList?.toggle('is-err', Boolean(state.respNoteErr));
    const html = `<span class="hub-toast-dot" aria-hidden="true"></span><span>${esc(msg)}</span>`;
    patchRegion(el, html, `${state.respNoteErr ? 'err' : 'ok'}:${msg}`);
  }

  function showRespToast(msg: string, isErr = false, autoHideMs?: number): void {
    if (respToastTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(respToastTimer);
      respToastTimer = null;
    }
    state.respNote = msg;
    state.respNoteErr = isErr;
    renderRespToast();
    const delay = autoHideMs !== undefined ? autoHideMs : (isErr ? 3600 : 2200);
    if (msg && delay > 0 && typeof setTimeout === 'function') {
      respToastTimer = setTimeout(() => {
        respToastTimer = null;
        if (state.respNote === msg && state.respNoteErr === isErr) {
          state.respNote = '';
          state.respNoteErr = false;
          renderRespToast();
        }
      }, delay);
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
      await Promise.all([
        loadDoctor(true),
        ...(state.responsibilities ? [loadResponsibilities()] : []),
      ]);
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
          const prev = state.updateProgress;
          if (res.updated_at && prev?.updated_at && res.updated_at < prev.updated_at) return;
          const prevPct = typeof prev?.pct === 'number' && Number.isFinite(prev.pct) ? prev.pct : null;
          const nextPct = typeof res.pct === 'number' && Number.isFinite(res.pct) ? res.pct : null;
          const clampedPct = prevPct !== null
            ? (nextPct !== null ? Math.max(prevPct, nextPct) : prevPct)
            : nextPct;
          state.updateProgress = { ...res, pct: clampedPct };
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
    try {
      const res = await fetchUpdateStatus(refresh);
      if (res && typeof res === 'object' && !res.error) {
        if (refresh) lastManualUpdateForceAt = Date.now();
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

  function renderLightbox(): void {
    const el = getElById('region-lightbox');
    if (!el) return;
    const html = renderLightboxHtml(state, t);
    if (el.innerHTML !== html) {
      el.innerHTML = html;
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
      renderRespToast();
      renderLightbox();
      hydrateLocalImages(root, t('imageLoadFailed'), t('imageCleaned'));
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

    const tabHasActive = hasScopedActiveSessions(state);
    const barHtml = renderTopBar(state, t);
    patchRegion(getElById('region-bar'), barHtml, `${state.activeTab}:${state.doctorLoading}:${tabHasActive ? '1' : '0'}:${state.lang}`);

    if (!forceInteractive && isFocusedWithin(stripEl)) {
      deferredStripPatch = true;
    } else {
      deferredStripPatch = false;
      const stripHtml = renderStatusStrip(state, t);
      patchRegion(stripEl, stripHtml, stripHtml);
    }

    const paneLive = getElById('pane-live');
    const paneEngines = getElById('pane-engines');
    const paneConfig = getElById('pane-config');
    const paneStats = getElById('pane-stats');
    if (paneLive) paneLive.hidden = state.activeTab !== 'live';
    if (paneEngines) paneEngines.hidden = state.activeTab !== 'engines';
    if (paneConfig) paneConfig.hidden = state.activeTab !== 'config';
    if (paneStats) paneStats.hidden = state.activeTab !== 'stats';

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

    const enginesBody = getElById('region-engines-body');
    if (state.activeTab === 'engines' && enginesBody) {
      if (!forceInteractive && isFocusedWithin(enginesBody)) {
        deferredEnginesPatch = true;
      } else {
        deferredEnginesPatch = false;
        const enginesHtml = renderEnginesPane(state, t);
        patchRegion(enginesBody, enginesHtml, enginesHtml);
      }
    }

    if (state.activeTab === 'config' && paneConfig) {
      if (!forceInteractive && isFocusedWithin(paneConfig)) {
        deferredConfigPatch = true;
      } else {
        deferredConfigPatch = false;
        const configHtml = renderConfigPane(state, t);
        patchRegion(paneConfig, configHtml, configHtml);
      }
    }

    if (state.activeTab === 'stats' && paneStats) {
      const statsHtml = renderStatsPane(state, t);
      patchRegion(paneStats, statsHtml, statsHtml);
    }

    const isDshDrill = isDshDrilldownMode();
    if (!isDshDrill) {
      deferredDshDrillPatch = false;
      if (streamRenderedKey === 'dsh-provider' || streamRenderedKey === 'dsh-pool') {
        streamRenderedKey = '';
        state.imeComposing = false;
      }
    }

    if (!isDetailPaneVisible()) {
      syncRunEventStream();
      scheduleStreamPoll();
      syncBrowserEventStream();
      syncBrowserPoll();
      renderUpdateBanner();
      renderQuotaBanner();
      renderRespToast();
      renderLightbox();
      updateLiveDurations();
      updateRelativeTimes();
      return;
    }

    const detailBarEl = getElById('region-detail-bar');
    const streamEl = getElById('region-detail-stream');
    const jumpBtn = getElById('jump-latest-btn');
    const detailDockEl = getElById('region-detail-dock');
    const detailFootEl = getElById('region-detail-foot');
    const drawerEl = getElById('region-review-drawer');

    if (isDshDrill) {
      const isPoolDrill = state.detailMode === 'dsh-pool' && Boolean(state.dshPoolDraft);
      if (detailBarEl) detailBarEl.hidden = true;
      if (detailDockEl) detailDockEl.hidden = true;
      if (detailFootEl) detailFootEl.hidden = true;
      if (jumpBtn) jumpBtn.hidden = true;
      if (drawerEl) {
        drawerEl.hidden = true;
        drawerEl.dataset.shellSig = '';
      }
      if (streamEl) {
        streamEl.classList.toggle('is-drilldown', true);
        streamEl.classList.toggle('is-following', false);
        const drillKey = isPoolDrill ? 'dsh-pool' : 'dsh-provider';
        const drillHtml = isPoolDrill
          ? renderDshPoolDrilldown(state.dshPoolDraft!, state, t)
          : renderDshProviderDrilldown(state.dshProviderDraft!, state, t);
        if (state.imeComposing && streamRenderedKey === drillKey) {
          deferredDshDrillPatch = true;
        } else if (forceInteractive || deferredDshDrillPatch || streamRenderedKey !== drillKey || !isFocusedWithin(streamEl)) {
          deferredDshDrillPatch = false;
          const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
          const activeInsideDrill = Boolean(activeEl && streamEl.contains(activeEl) && activeEl.id);
          const activeId = activeInsideDrill ? activeEl!.id : '';
          const selStart = activeInsideDrill && activeEl && 'selectionStart' in activeEl
            ? (activeEl as HTMLInputElement).selectionStart
            : null;
          const selEnd = activeInsideDrill && activeEl && 'selectionEnd' in activeEl
            ? (activeEl as HTMLInputElement).selectionEnd
            : null;
          streamRenderedKey = drillKey;
          streamRenderedRunIds = new Set();
          const patched = patchRegion(streamEl, drillHtml, `dsh:${dshDrillPatchEpoch}:${drillHtml}`);
          if (patched && activeId) {
            const nextFocused = getElById(activeId) as HTMLInputElement | null;
            if (nextFocused) {
              nextFocused.focus();
              if (selStart !== null && selEnd !== null && typeof nextFocused.setSelectionRange === 'function') {
                const maxLen = nextFocused.value.length;
                try {
                  nextFocused.setSelectionRange(Math.min(selStart, maxLen), Math.min(selEnd, maxLen));
                } catch {
                  // ignore inputs that disallow selectionRange (e.g. select)
                }
              }
            }
          }
        }
      }
      renderUpdateBanner();
      renderQuotaBanner();
      renderRespToast();
      updateLiveDurations();
      updateRelativeTimes();
      return;
    }

    if (detailBarEl) detailBarEl.hidden = false;
    if (detailFootEl) detailFootEl.hidden = false;
    if (streamEl) streamEl.classList.toggle('is-drilldown', false);

    const detailBarHtml = renderDetailHeader(state, t);
    patchRegion(detailBarEl, detailBarHtml, detailBarHtml);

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
      if (!sameStream) {
        followTarget = null;
        alignedBrowserAnchorKey = '';
      }

      if (detailRes.mode === 'items') {
        if (!sameStream) {
          streamEl.innerHTML = '';
        }
        streamRenderedKey = `items:${activeStreamId}`;
        streamRenderedRunIds = new Set(currentRunIds);
        reconcileChildren(streamEl, detailRes.items);
        syncReasoningScrollContainers(streamEl);
        const activeBrowser = resolveActiveSessionBrowser(state);
        if (activeBrowser) {
          if (activeBrowser.session.latest_frame) {
            patchBrowserFrame(activeBrowser.session);
          }
          patchBrowserCursor(activeBrowser.session);
        }
      } else {
        streamRenderedKey = `empty:${detailRes.mode}:${activeStreamId}`;
        streamRenderedRunIds = new Set();
        if (forceInteractive || !state.directComposerOpen || !isFocusedWithin(streamEl)) {
          patchRegion(streamEl, detailRes.emptyHtml || '', `${streamRenderedKey}:${detailRes.emptyHtml}`);
        }
      }

      const stickyAnchor = streamEl.querySelector<HTMLElement>('.stream-browser-anchor.is-sticky:not(.is-collapsed)');
      let didAlignBrowser = false;
      if (stickyAnchor) {
        const nextAnchorKey = `${state.selectedRunId}:${stickyAnchor.dataset.browserCardKey || ''}`;
        if (nextAnchorKey !== alignedBrowserAnchorKey) {
          alignedBrowserAnchorKey = nextAnchorKey;
          if (typeof streamEl.getBoundingClientRect === 'function' && streamEl.clientHeight > 0) {
            const streamRect = streamEl.getBoundingClientRect();
            const anchorRect = stickyAnchor.getBoundingClientRect();
            const anchorTopInStream = anchorRect.top - streamRect.top + streamEl.scrollTop;
            if (
              anchorRect.top < streamRect.top - 4
              || anchorRect.bottom > streamRect.bottom + 4
              || anchorRect.top > streamRect.top + streamEl.clientHeight * 0.32
            ) {
              const targetOffset = Math.round(Math.min(110, streamEl.clientHeight * 0.16));
              const maxScroll = Math.max(0, streamEl.scrollHeight - streamEl.clientHeight);
              const desiredTop = Math.max(0, Math.min(maxScroll, anchorTopInStream - targetOffset));
              if (Math.abs(desiredTop - streamEl.scrollTop) > 4) {
                lastStreamTop = desiredTop;
                followTarget = null;
                streamEl.scrollTo({ top: desiredTop, behavior: sameStream ? 'smooth' : 'instant' });
                didAlignBrowser = true;
              }
            }
          }
        }
      } else if (!streamEl.querySelector('.stream-browser-anchor.is-sticky')) {
        alignedBrowserAnchorKey = '';
      }

      streamEl.classList.toggle('is-following', state.stickToBottom);
      if (!didAlignBrowser && state.stickToBottom) {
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

    if (jumpBtn) {
      const showJump = Boolean(state.hasNewBelow && selectedRun?.status === 'running' && !state.stickToBottom);
      jumpBtn.hidden = !showJump;
      const jumpHtml = `${CHEV_DOWN_SVG}<span>${esc(t('jumpToLatest'))}</span>`;
      patchRegion(jumpBtn, jumpHtml, `${state.lang}`);
    }

    const directAttSig = (state.directImages || []).map((img) => `${img.id}:${img.uploading ? 'u' : (img.error ? 'e' : 'r')}:${img.path || ''}`).join(',');
    const followupAttSig = (state.followupImages || []).map((img) => `${img.id}:${img.uploading ? 'u' : (img.error ? 'e' : 'r')}:${img.path || ''}`).join(',');
    const footContext = state.directComposerOpen
      ? `direct:${state.directSending ? '1' : '0'}:${state.quickMenu}:${directAttSig}`
      : (selectedRun
          ? `${selectedRun.run_id}:${selectedRun.status}:${state.followupQueue.length}:${followupAttSig}`
          : '');
    if (detailDockEl) {
      const dockHtml = renderDetailDock(state, t);
      detailDockEl.hidden = !dockHtml;
      if (patchRegion(detailDockEl, dockHtml, dockHtml) && dockHtml) {
        hydrateLocalImages(detailDockEl, t('imageLoadFailed'), t('screenshotCleaned'));
      }
    }

    if (detailFootEl && (detailFootEl.dataset.context !== footContext || forceInteractive || !isFocusedWithin(detailFootEl))) {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const activeComposerId = activeEl && (activeEl.id === 'followup-input' || activeEl.id === 'direct-prompt-input')
        ? activeEl.id
        : '';
      const prevSelStart = activeComposerId ? (activeEl as HTMLTextAreaElement).selectionStart : null;
      const prevSelEnd = activeComposerId ? (activeEl as HTMLTextAreaElement).selectionEnd : null;
      detailFootEl.dataset.context = footContext;
      const footHtml = renderDetailFooter(state, t);
      const patched = patchRegion(detailFootEl, footHtml, footHtml);
      if (patched && activeComposerId) {
        const nextInp = getElById(activeComposerId) as HTMLTextAreaElement | null;
        if (nextInp && !nextInp.disabled) {
          nextInp.focus();
          if (prevSelStart !== null && prevSelEnd !== null && typeof nextInp.setSelectionRange === 'function') {
            const maxLen = nextInp.value.length;
            nextInp.setSelectionRange(Math.min(prevSelStart, maxLen), Math.min(prevSelEnd, maxLen));
          }
        }
      }
    }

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
    renderRespToast();
    renderLightbox();
    hydrateLocalImages(root, t('imageLoadFailed'), t('imageCleaned'));
    syncComposerHeight();
    syncDirectComposerHeight();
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
          setSelectedRunId(activeSess.latest_run_id);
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
      setSelectedRunId(nextId);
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

  function patchDshModelList(): void {
    const draft = state.dshProviderDraft;
    if (!draft) return;
    const listEl = getElById('dsh-model-check-list');
    if (listEl) {
      dshDrillPatchEpoch += 1;
      const listHtml = renderDshModelCheckListHtml(draft, t);
      patchRegion(listEl, listHtml, listHtml);
    }
    const metaEl = getElById('dsh-model-search-meta');
    if (metaEl) {
      dshDrillPatchEpoch += 1;
      const metaHtml = renderDshModelSearchMetaHtml(draft, t);
      patchRegion(metaEl, metaHtml, metaHtml);
    }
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
    const sinceEls = document.querySelectorAll('[data-approval-since]');
    for (let i = 0; i < sinceEls.length; i += 1) {
      const el = sinceEls[i] as HTMLElement;
      const createdIso = el.getAttribute('data-approval-since') || '';
      const createdTs = Date.parse(createdIso);
      const elapsedSec = Number.isFinite(createdTs) ? Math.max(0, Math.floor((now - createdTs) / 1000)) : 0;
      const nextText = t('approvalWaited', elapsedSec);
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
    return getSelectedRunRecord(state)?.status === 'running';
  }

  function isRunCurrentlyRunning(runId: string): boolean {
    return state.detailCache.get(runId)?.run?.status === 'running'
      || state.sessions.some((session) => session.runs.some((turn) => turn.run_id === runId && turn.status === 'running'));
  }

  function setSelectedRunId(runId: string): void {
    if (runId === state.selectedRunId) return;
    state.selectedRunId = runId;
    state.browserSessions = {};
    browserSessionsRequest = null;
    streamSmoother.clear();
    state.streamDisplayLengths?.clear();
    if (smootherRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(smootherRafId);
      smootherRafId = null;
      smootherLastTs = 0;
    }
    syncRunEventStream();
    syncBrowserEventStream();
    syncBrowserPoll();
    if (runId && !document.hidden && isRunDetailVisible()) void refreshBrowserSessions(runId);
  }

  function isOlderIso(candidate?: string, current?: string): boolean {
    if (!candidate || !current) return false;
    const tc = Date.parse(candidate);
    const tcur = Date.parse(current);
    return Number.isFinite(tc) && Number.isFinite(tcur) ? tc < tcur : candidate < current;
  }

  function mergeBrowserSessionSnapshot(
    prev: BrowserTabSnapshot | undefined,
    incoming: BrowserTabSnapshot,
  ): BrowserTabSnapshot {
    if (!prev) return incoming;
    if (isOlderIso(incoming.updated_at, prev.updated_at)) {
      return prev;
    }
    const merged: BrowserTabSnapshot = { ...prev, ...incoming };
    const urlChanged = incoming.url !== prev.url;
    if (incoming.latest_frame && prev.latest_frame && isOlderIso(incoming.latest_frame.ts, prev.latest_frame.ts)) {
      merged.latest_frame = prev.latest_frame;
    } else if (!incoming.latest_frame) {
      merged.latest_frame = !urlChanged && !isBlankBrowserUrl(incoming.url) && isOlderIso(incoming.updated_at, prev.updated_at)
        ? prev.latest_frame
        : undefined;
    }
    if (urlChanged || incoming.mode !== 'agent') {
      merged.cursor = incoming.cursor;
    } else if (incoming.cursor && prev.cursor && isOlderIso(incoming.cursor.ts, prev.cursor.ts)) {
      merged.cursor = prev.cursor;
    } else {
      merged.cursor = incoming.cursor;
    }
    return merged;
  }

  function applyBrowserHttpSession(sid: string, incoming?: BrowserTabSnapshot | null): boolean {
    if (!sid || !incoming || closedBrowserSessionIds.has(sid)) return false;
    state.browserSessions ??= {};
    state.browserSessions[sid] = mergeBrowserSessionSnapshot(state.browserSessions[sid], incoming);
    return true;
  }

  function hasActiveSelectedBrowserSession(mode?: BrowserTabSnapshot['mode']): boolean {
    const active = resolveActiveSessionBrowser(state);
    return Boolean(active && (!mode || active.session.mode === mode));
  }

  function syncBrowserPoll(): void {
    const shouldPoll = state.selectedRunId && !document.hidden && !browserStreamConnected
      && isRunDetailVisible()
      && (isSelectedRunRunning() || hasActiveSelectedBrowserSession());
    if (shouldPoll && browserPollTimer === null && typeof setInterval === 'function') {
      browserPollTimer = setInterval(() => {
        if (!browserSessionsRequest) void refreshBrowserSessions(state.selectedRunId, true);
      }, BROWSER_POLL_MS);
    } else if (!shouldPoll && browserPollTimer !== null) {
      clearInterval(browserPollTimer);
      browserPollTimer = null;
    }
  }

  function isReducedMotion(): boolean {
    if (typeof document !== 'undefined' && document.hidden) return true;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      } catch {
        return false;
      }
    }
    return false;
  }

  function patchTextNodePrefix(el: HTMLElement, nextText: string): void {
    const first = el.firstChild;
    if (first && first.nodeType === 3 && el.childNodes.length === 1) {
      const textNode = first as Text;
      const cur = textNode.data;
      let start = 0;
      while (start < cur.length && start < nextText.length && cur.charCodeAt(start) === nextText.charCodeAt(start)) {
        start += 1;
      }
      textNode.replaceData(start, cur.length - start, nextText.slice(start));
    } else {
      el.textContent = nextText;
    }
  }

  function tryFastPatchReasoningTail(key: string, prevText: string, nextText: string): boolean {
    if (!root || typeof document === 'undefined' || !isRunDetailVisible()) return false;
    const prevParsed = parseReasoningTextFast(prevText);
    const nextParsed = parseReasoningTextFast(nextText);
    if (
      prevParsed.mode !== 'detailed'
      || nextParsed.mode !== 'detailed'
      || prevParsed.heading !== nextParsed.heading
      || !nextParsed.body
    ) {
      return false;
    }
    const nextSegs = splitReasoningSegments(nextParsed.body, `${key}:smooth`);
    if (nextSegs.length === 0) return false;
    const lastSeg = nextSegs[nextSegs.length - 1];
    const bodyEl = root.querySelector<HTMLElement>(`.work-sub-body[data-reason-key="${CSS.escape(key)}"]`);
    if (!bodyEl || bodyEl.dataset.reasonStreaming !== '1') return false;
    const detailsEl = bodyEl.closest('details') as HTMLDetailsElement | null;
    if (!detailsEl || !detailsEl.open) return false;
    const tailSegEl = bodyEl.querySelector<HTMLElement>(`.reasoning-seg.is-live-tail[data-seg-key="${lastSeg.id}"]`);
    const plainEl = tailSegEl?.querySelector<HTMLElement>('.reasoning-plain');
    if (!tailSegEl || !plainEl) return false;

    patchTextNodePrefix(plainEl, lastSeg.text);
    tailSegEl.setAttribute('data-seg-sig', `tail:${lastSeg.text.length}:${lastSeg.hash}`);

    if (bodyEl.classList.contains('is-live-scroll') && !state.reasoningUnfollowedKeys?.has(key)) {
      const maxScroll = Math.max(0, bodyEl.scrollHeight - bodyEl.clientHeight);
      if (maxScroll > 0 && Math.abs(maxScroll - bodyEl.scrollTop) > 1) {
        reasonExpectedScrollTop.set(key, maxScroll);
        bodyEl.scrollTop = maxScroll;
        reasonLastScrollTop.set(key, maxScroll);
      }
    }
    const streamEl = getElById('region-detail-stream');
    if (streamEl && state.stickToBottom) {
      const bottom = Math.max(0, streamEl.scrollHeight - streamEl.clientHeight);
      if (bottom !== followTarget && Math.abs(bottom - streamEl.scrollTop) > 1) {
        lastStreamTop = streamEl.scrollTop;
        followTarget = bottom;
        streamEl.scrollTo({ top: bottom, behavior: 'auto' });
      }
    }
    return true;
  }

  function flushAllSmoothing(): void {
    const flushed = streamSmoother.flush();
    for (const key of flushed) {
      state.streamDisplayLengths?.delete(key);
    }
    if (smootherRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(smootherRafId);
      smootherRafId = null;
      smootherLastTs = 0;
    }
  }

  function stepSmootherFrame(ts: number): void {
    smootherRafId = null;
    const dt = smootherLastTs > 0 ? ts - smootherLastTs : 16;
    smootherLastTs = ts;
    if (isReducedMotion()) {
      flushAllSmoothing();
      scheduleRender();
      return;
    }
    const steps = streamSmoother.step(dt);
    let needsFullRender = false;
    for (const st of steps) {
      state.streamDisplayLengths ??= new Map();
      state.streamDisplayLengths.set(st.key, st.nextLen);
      const patched = tryFastPatchReasoningTail(
        st.key,
        st.targetText.slice(0, st.prevLen),
        st.targetText.slice(0, st.nextLen),
      );
      if (!patched) {
        needsFullRender = true;
      }
    }
    if (needsFullRender) {
      scheduleRender();
    }
    if (streamSmoother.hasPending() && typeof requestAnimationFrame === 'function') {
      smootherRafId = requestAnimationFrame(stepSmootherFrame);
    } else {
      smootherLastTs = 0;
    }
  }

  function startSmootherLoop(): void {
    if (!streamSmoother.hasPending()) return;
    if (isReducedMotion() || typeof requestAnimationFrame !== 'function') {
      flushAllSmoothing();
      scheduleRender();
      return;
    }
    if (smootherRafId === null) {
      smootherLastTs = 0;
      smootherRafId = requestAnimationFrame(stepSmootherFrame);
    }
  }

  function scheduleStreamPoll(): void {
    if (streamTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    syncBrowserPoll();
    if (typeof setTimeout !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!state.selectedRunId || !isRunDetailVisible()) return;
    if (!isSelectedRunRunning()) {
      if (hasActiveSelectedBrowserSession('agent')) void refreshBrowserSessions(state.selectedRunId);
      return;
    }
    if (runStreamConnected) return;
    const failures = detailConsecutiveFailures.get(state.selectedRunId) ?? 0;
    streamTimer = setTimeout(() => {
      streamTimer = null;
      void loadRunDetail(state.selectedRunId, false);
    }, failures > 0 ? Math.min(1500, STREAM_POLL_MS * (failures + 1)) : STREAM_POLL_MS);
  }

  function clearRunStreamOpenTimer(): void {
    if (runStreamOpenTimer !== null) clearTimeout(runStreamOpenTimer);
    runStreamOpenTimer = null;
  }

  function clearRunStreamReconnect(): void {
    if (runStreamReconnectTimer !== null) clearTimeout(runStreamReconnectTimer);
    runStreamReconnectTimer = null;
  }

  function isRunStreamActive(runId: string): boolean {
    return Boolean(runId && runStreamConnected && runStreamRunId === runId);
  }

  function hasHealthyDetailStream(runId: string, includeOpening = false): boolean {
    const cached = state.detailCache.get(runId);
    return Boolean(cached && !cached.error && !cached.syncNotice && (
      isRunStreamActive(runId) || (includeOpening && runStreamSource && runStreamRunId === runId)
    ));
  }

  function syncRunEventStream(reconnecting = false): void {
    const shouldStream = Boolean(
      isRunDetailVisible()
      && (typeof document === 'undefined' || !document.hidden)
      && state.selectedRunId
      && isSelectedRunRunning()
    );
    const targetRunId = shouldStream ? state.selectedRunId : '';
    if (runStreamRunId === targetRunId) return;
    clearRunStreamOpenTimer();
    clearRunStreamReconnect();
    if (!reconnecting) runStreamReconnectDelayMs = 2000;
    runStreamSource?.close();
    runStreamSource = null;
    runStreamConnected = false;
    if (targetRunId && Date.now() < runStreamBlockedUntil) {
      scheduleStreamPoll();
      return;
    }
    runStreamRunId = targetRunId;
    if (!targetRunId || typeof EventSource === 'undefined') return;
    const retryStream = () => {
      clearRunStreamOpenTimer();
      runStreamSource?.close();
      runStreamSource = null;
      runStreamConnected = false;
      scheduleStreamPoll();
      runStreamReconnectTimer = setTimeout(() => {
        runStreamReconnectTimer = null;
        if (state.selectedRunId !== targetRunId || document.hidden || !isRunDetailVisible() || !isSelectedRunRunning()) return;
        runStreamRunId = '';
        syncRunEventStream(true);
      }, runStreamReconnectDelayMs);
      runStreamReconnectDelayMs = Math.min(15_000, runStreamReconnectDelayMs * 2);
    };
    try {
      const existing = state.detailCache.get(targetRunId);
      const after = existing ? existing.nextSeq : 0;
      let esCursorSeq = after;
      let esExpectedVersion = detailPayloadVersion.get(targetRunId) ?? 0;
      const rev = after > 0 && existing?.eventsRev !== undefined
        ? `&rev=${encodeURIComponent(String(existing.eventsRev))}`
        : '';
      const es = new EventSource(
        `/api/runs/stream?id=${encodeURIComponent(targetRunId)}&after=${encodeURIComponent(String(after))}${rev}&client=${encodeURIComponent(streamClientId)}`,
      );
      runStreamSource = es;
      runStreamOpenTimer = setTimeout(() => {
        if (runStreamSource !== es || runStreamConnected) return;
        runStreamOpenTimer = null;
        es.close();
        runStreamSource = null;
        runStreamConnected = false;
        runStreamRunId = '';
        runStreamBlockedUntil = Date.now() + 60_000;
        clearRunStreamReconnect();
        scheduleStreamPoll();
      }, RUN_STREAM_OPEN_TIMEOUT_MS);
      es.addEventListener('open', () => {
        if (runStreamSource !== es) return;
        runStreamBlockedUntil = 0;
        clearRunStreamOpenTimer();
        clearRunStreamReconnect();
        runStreamReconnectDelayMs = 2000;
        runStreamConnected = true;
        scheduleStreamPoll();
      });
      es.addEventListener('delta', (ev) => {
        if (runStreamSource !== es) return;
        try {
          const payload = JSON.parse((ev as MessageEvent).data) as RunDetailResponse;
          const cached = state.detailCache.get(targetRunId);
          const currentVersion = detailPayloadVersion.get(targetRunId) ?? 0;
          const sameStreamVersion = esExpectedVersion === currentVersion;
          if (isStaleStreamPayload({
            streamCursorSeq: esCursorSeq,
            cacheNextSeq: cached?.nextSeq ?? 0,
            cacheEventsRev: cached?.eventsRev,
            incomingNextSeq: payload.next_seq,
            incomingEventsRev: payload.events_rev,
            reset: payload.reset,
            sameStreamVersion,
          })) {
            es.close();
            clearRunStreamOpenTimer();
            clearRunStreamReconnect();
            runStreamSource = null;
            runStreamConnected = false;
            runStreamRunId = '';
            syncRunEventStream(true);
            return;
          }
          applyRunDetailPayload(targetRunId, payload, true);
          esExpectedVersion = detailPayloadVersion.get(targetRunId) ?? esExpectedVersion;
          const nextSeq = typeof payload.next_seq === 'number' ? payload.next_seq : 0;
          esCursorSeq = payload.reset ? nextSeq : Math.max(esCursorSeq, nextSeq);
        } catch {
          // Ignore malformed SSE payload
        }
      });
      es.addEventListener('done', () => {
        if (runStreamSource !== es) return;
        clearRunStreamOpenTimer();
        clearRunStreamReconnect();
        runStreamReconnectDelayMs = 2000;
        es.close();
        runStreamSource = null;
        runStreamConnected = false;
        runStreamRunId = '';
        void loadRuns(true);
        scheduleStreamPoll();
        syncLiveTicker();
      });
      es.addEventListener('error', () => {
        if (runStreamSource !== es) return;
        retryStream();
      });
    } catch {
      retryStream();
    }
  }

  function clearBrowserStreamOpenTimer(): void {
    if (browserStreamOpenTimer !== null) clearTimeout(browserStreamOpenTimer);
    browserStreamOpenTimer = null;
  }

  function syncBrowserEventStream(): void {
    const nextSid = isRunDetailVisible() ? (resolveActiveSessionBrowser(state)?.session.session_id || '') : '';
    if (browserStreamSessionId === nextSid) return;
    clearBrowserStreamOpenTimer();
    browserStreamSource?.close();
    browserStreamSource = null;
    browserStreamConnected = false;
    if (nextSid && Date.now() < browserStreamBlockedUntil) {
      syncBrowserPoll();
      return;
    }
    browserStreamSessionId = nextSid;
    if (!nextSid || typeof EventSource === 'undefined') return;
    try {
      const es = new EventSource(`/api/browser/stream?session_id=${encodeURIComponent(nextSid)}&client=${encodeURIComponent(streamClientId)}`);
      browserStreamSource = es;
      browserStreamOpenTimer = setTimeout(() => {
        if (browserStreamSource !== es || browserStreamConnected) return;
        browserStreamOpenTimer = null;
        es.close();
        browserStreamSource = null;
        browserStreamSessionId = '';
        browserStreamBlockedUntil = Date.now() + 60_000;
        syncBrowserPoll();
      }, RUN_STREAM_OPEN_TIMEOUT_MS);
      es.addEventListener('open', () => {
        if (browserStreamSource !== es) return;
        clearBrowserStreamOpenTimer();
        browserStreamBlockedUntil = 0;
        browserStreamConnected = true;
        syncBrowserPoll();
      });
      es.addEventListener('error', () => {
        if (browserStreamSource !== es) return;
        clearBrowserStreamOpenTimer();
        es.close();
        browserStreamSource = null;
        browserStreamConnected = false;
        // Keep the attempted session ID so polling a Webview does not reopen a dead stream every frame.
        syncBrowserPoll();
      });
      const updateSnap = (patchFn: (cur: BrowserTabSnapshot) => void) => {
        const cur = state.browserSessions?.[nextSid];
        if (browserStreamSource !== es || !cur) return;
        patchFn(cur);
        render(false);
      };
      es.addEventListener('frame', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data);
          const cur = state.browserSessions?.[nextSid];
          if (browserStreamSource !== es || !cur || closedBrowserSessionIds.has(nextSid)) return;
          if (isOlderIso(data?.ts, cur.latest_frame?.ts)) return;
          const hadFrame = Boolean(cur.latest_frame?.data_base64);
          const prevW = cur.latest_frame?.width;
          const prevH = cur.latest_frame?.height;
          cur.latest_frame = data;
          if (data?.ts && !isOlderIso(data.ts, cur.updated_at)) cur.updated_at = data.ts;
          if (!hadFrame || prevW !== data?.width || prevH !== data?.height || !patchBrowserFrame(cur)) {
            render(false);
          }
        } catch {}
      });
      es.addEventListener('cursor', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data);
          const cur = state.browserSessions?.[nextSid];
          if (browserStreamSource !== es || !cur || closedBrowserSessionIds.has(nextSid)) return;
          if (data && isOlderIso(data.ts, cur.cursor?.ts)) return;
          cur.cursor = data ?? undefined;
          if (data?.ts && !isOlderIso(data.ts, cur.updated_at)) cur.updated_at = data.ts;
          if (!patchBrowserCursor(cur)) render(false);
        } catch {}
      });
      es.addEventListener('state', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data);
          const cur = state.browserSessions?.[nextSid];
          if (browserStreamSource !== es || !cur || closedBrowserSessionIds.has(nextSid)) return;
          const prevUrl = cur.url;
          const prevFrameTs = cur.latest_frame?.ts;
          Object.assign(cur, data);
          const urlChanged = Boolean(prevUrl && cur.url && cur.url !== prevUrl);
          if (urlChanged && !('latest_frame' in data)) {
            cur.latest_frame = undefined;
          }
          if (!('cursor' in data) && (urlChanged || cur.mode !== 'agent')) {
            cur.cursor = undefined;
          }
          render(false);
          if (cur.latest_frame?.ts && cur.latest_frame.ts !== prevFrameTs) {
            patchBrowserFrame(cur);
          }
          patchBrowserCursor(cur);
        } catch {}
      });
      es.addEventListener('handoff', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data);
          updateSnap((cur) => {
            cur.mode = 'paused_handoff';
            cur.handoff_reason = String(data?.reason || cur.handoff_reason || '');
          });
        } catch {}
      });
      es.addEventListener('closed', () => {
        if (browserStreamSource !== es) return;
        browserSessionsRequest = null;
        if (closedBrowserSessionIds.size > 100) closedBrowserSessionIds.clear();
        closedBrowserSessionIds.add(nextSid);
        if (state.browserSessions) delete state.browserSessions[nextSid];
        syncBrowserEventStream();
        syncBrowserPoll();
        render(false);
      });
    } catch {
      // An opaque-origin Webview can reject the stream URL. Session polling stays active.
    }
  }

  function patchBrowserFrame(session: BrowserTabSnapshot): boolean {
    if (session.mode === 'agent' && isBlankBrowserUrl(session.url)) return false;
    const src = browserFrameSrc(session.latest_frame);
    if (!src) return false;
    const frameTs = session.latest_frame?.ts || '';
    const frames = root!.querySelectorAll<HTMLImageElement>(
      `[data-browser-canvas="${CSS.escape(session.session_id)}"] .browser-live-frame`,
    );
    for (const img of frames) {
      if (frameTs && img.dataset.frameTs === frameTs) continue;
      img.src = src;
      img.dataset.frameTs = frameTs;
    }
    return frames.length > 0;
  }

  function patchBrowserCursor(session: BrowserTabSnapshot): boolean {
    const formatted = formatCursorState(session, t);
    const canvasSel = `[data-browser-canvas="${CSS.escape(session.session_id)}"]`;
    const nodes = root!.querySelectorAll<HTMLElement>(`${canvasSel} [data-testid="browser-live-cursor"]`);
    if (!formatted) {
      for (const el of nodes) el.remove();
      return true;
    }
    if (nodes.length === 0) return false;
    const clicking = !formatted.thinking && formatted.action === 'click';
    const pillHtml = renderCursorPillHtml(formatted);
    for (const el of nodes) {
      el.style.left = `${formatted.leftPct}%`;
      el.style.top = `${formatted.topPct}%`;
      const isNewClick = clicking && el.dataset.cursorTs !== formatted.ts;
      el.classList.toggle('is-clicking', clicking);
      el.dataset.cursorTs = formatted.ts;
      el.dataset.cursorAction = formatted.action;
      if (isNewClick) {
        el.querySelector('.browser-cursor-ripple')?.remove();
        const ripple = document.createElement('span');
        ripple.className = 'browser-cursor-ripple';
        ripple.setAttribute('aria-hidden', 'true');
        el.prepend(ripple);
      } else if (!clicking) {
        el.querySelector('.browser-cursor-ripple')?.remove();
      }
      const existingPill = el.querySelector('.browser-cursor-pill');
      if (pillHtml) {
        const tpl = document.createElement('template');
        tpl.innerHTML = pillHtml;
        const nextPill = tpl.content.firstElementChild;
        if (nextPill) {
          if (existingPill) existingPill.replaceWith(nextPill);
          else el.appendChild(nextPill);
        }
      } else {
        existingPill?.remove();
      }
    }
    return true;
  }

  async function refreshBrowserSessions(runId: string, fallbackPoll = false): Promise<void> {
    if (!runId || !isRunDetailVisible()) return;
    const request = fetchBrowserSessionsApi();
    browserSessionsRequest = request;
    try {
      const res = await request;
      if (request !== browserSessionsRequest || runId !== state.selectedRunId || !isRunDetailVisible()) return;
      if (!res?.ok || !Array.isArray(res.sessions) || (fallbackPoll && browserStreamConnected)) return;
      const selectedSess = findSelectedSession(state);
      const targetRunIds = new Set<string>([runId]);
      if (selectedSess?.runs?.length) {
        for (const tr of selectedSess.runs) {
          if (tr.run_id) targetRunIds.add(tr.run_id);
        }
      }
      const previous = state.browserSessions || {};
      const next: Record<string, BrowserTabSnapshot> = {};
      for (const s of res.sessions) {
        if (!s?.session_id || closedBrowserSessionIds.has(s.session_id)) continue;
        if (s.run_id && !targetRunIds.has(s.run_id)) continue;
        next[s.session_id] = mergeBrowserSessionSnapshot(previous[s.session_id], s);
      }
      state.browserSessions = next;
      syncBrowserEventStream();

      let needsRender = Object.keys(previous).length !== Object.keys(next).length;
      for (const session of Object.values(next)) {
        const prev = previous[session.session_id];
        const frame = session.latest_frame;
        const frameChanged = prev?.latest_frame?.ts !== frame?.ts;
        const cursorChanged = prev?.cursor?.ts !== session.cursor?.ts
          || (Boolean(prev?.cursor) !== Boolean(session.cursor));
        const metaUpdatedOnly = prev?.updated_at !== session.updated_at && !frameChanged && !cursorChanged;
        const structChanged = !prev || prev.url !== session.url || prev.title !== session.title
          || prev.mode !== session.mode || prev.loading !== session.loading
          || prev.handoff_reason !== session.handoff_reason
          || metaUpdatedOnly
          || Boolean(prev.latest_frame?.data_base64) !== Boolean(frame?.data_base64)
          || prev.latest_frame?.width !== frame?.width || prev.latest_frame?.height !== frame?.height;
        const patchedFrame = !frameChanged || patchBrowserFrame(session);
        const patchedCursor = !cursorChanged || patchBrowserCursor(session);
        if (structChanged || !patchedFrame || !patchedCursor) {
          needsRender = true;
        }
      }
      if (needsRender) render(false);
    } catch {
      // ignore if browser route disabled
    } finally {
      if (request === browserSessionsRequest) {
        browserSessionsRequest = null;
        syncBrowserPoll();
      }
    }
  }

  async function loadWorkspaceUris(): Promise<void> {
    if (typeof window === 'undefined' || !window.sidecar || typeof window.sidecar.getWorkspaceUris !== 'function') {
      return;
    }
    try {
      const uris = await window.sidecar.getWorkspaceUris();
      if (Array.isArray(uris)) {
        state.workspaceUris = normalizeWorkspaceList(uris);
        syncDirectWorkspace();
      }
    } catch {
      // Ignore host workspace lookup error
    }
  }

  async function loadDoctor(force = false): Promise<void> {
    const seq = ++doctorSeq;
    state.doctorLoading = true;
    const workspace = normalizeWorkspacePath(state.workspaceUris[0] || '');
    try {
      const report = await fetchDoctor(force, workspace || undefined);
      if (seq === doctorSeq) {
        state.doctor = report;
        state.doctorError = '';
      }
    } catch (err) {
      if (seq === doctorSeq) {
        state.doctorError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (seq === doctorSeq && manualRefreshCount === 0) {
        state.doctorLoading = false;
      }
    }
  }

  function applyResponsibilitiesPayload(
    res: Awaited<ReturnType<typeof fetchResponsibilities>>,
    opts: { syncGuidelinesDraft?: boolean } = {},
  ): void {
    state.responsibilities = res.config;
    state.respBuiltinPresets = res.builtin_presets || state.respBuiltinPresets;
    if (res.dsh_model_efforts) state.respDshModelEfforts = res.dsh_model_efforts;
    if (res.codex_available !== undefined) state.respCodexAvailable = res.codex_available;
    if (res.dsh_available !== undefined) state.respDshAvailable = res.dsh_available;
    if (res.codex_unavailable_reason !== undefined) state.respCodexUnavailableReason = res.codex_unavailable_reason;
    const wb = res.config ? resolveWorkbenchState({ ...state, responsibilities: res.config }) : null;
    if (!state.respPreviewOpen || !wb?.isDifferentFromGlobal) {
      const prevPreview = state.respPreview;
      state.respPreview = res.compiled_preview || '';
      if (state.respPreview !== prevPreview) {
        if (state.activeTab === 'stats') void loadContextBudget().then(() => render());
        else state.contextBudget = null;
      }
    }
    const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    if (opts.syncGuidelinesDraft || (state.respGuidelinesDraft === undefined && activeEl?.id !== 'resp-guidelines-textarea')) {
      state.respGuidelinesDraft = res.config.user_guidelines?.text;
    }
  }

  async function loadResponsibilities(): Promise<void> {
    const saveSeq = respSaveSeq;
    const langSeq = langSyncSeq;
    try {
      const res = await fetchResponsibilities();
      if (saveSeq !== respSaveSeq || langSeq !== langSyncSeq) return;
      if (res?.ok && res.config) {
        applyResponsibilitiesPayload(res);
        if (state.respViewingKey.startsWith('tpl:')
          && !(res.config.custom_templates || []).some((tpl) => tpl.id === state.respViewingKey.slice(4))) {
          state.respViewingKey = '';
        } else if (state.respViewingKey === 'custom:unsaved' && resolveGlobalSchemeKey(res.config) !== 'custom:unsaved') {
          state.respViewingKey = '';
        }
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

  /** Apply any v2 unified-pool payload shape (pools / gateways / unified models / occupancy). */
  function applyUnifiedPoolPayload(res: {
    pools?: DshPoolEntry[];
    dsh_pools?: DshPoolEntry[];
    occupancy?: DshPoolOccupancy;
    dsh_pool_occupancy?: DshPoolOccupancy;
    dsh_gateway_occupancy?: DshGatewayOccupancy;
    gateway_occupancy?: DshGatewayOccupancy;
    dsh_unified_models?: UnifiedDshModel[];
    unified_models?: UnifiedDshModel[];
    dsh_pool_strategy?: DshPoolStrategy;
    pool_strategy?: DshPoolStrategy;
    is_peak_2x?: boolean;
    gateways?: MaskedGatewayProfile[];
  } | null | undefined): void {
    if (!res) return;
    const pools = res.pools ?? res.dsh_pools;
    if (Array.isArray(pools)) state.dshPools = pools;
    const poolOcc = res.occupancy ?? res.dsh_pool_occupancy;
    if (poolOcc && typeof poolOcc === 'object') state.dshPoolOccupancy = poolOcc;
    const gatewayOcc = res.dsh_gateway_occupancy ?? res.gateway_occupancy;
    if (gatewayOcc && typeof gatewayOcc === 'object') {
      state.dshGatewayOccupancy = gatewayOcc;
    }
    const unifiedModels = res.dsh_unified_models ?? res.unified_models;
    if (Array.isArray(unifiedModels)) state.dshUnifiedModels = unifiedModels;
    const poolStrategy = res.dsh_pool_strategy ?? res.pool_strategy;
    if (poolStrategy) state.dshPoolStrategy = normalizeDshPoolStrategy(poolStrategy);
    if (typeof res.is_peak_2x === 'boolean') state.dshPoolIsPeak2x = res.is_peak_2x;
    if (Array.isArray(res.gateways)) state.gateways = res.gateways;
    if (state.enginesOverview) {
      state.enginesOverview = {
        ...state.enginesOverview,
        ...(Array.isArray(res.gateways) ? { gateways: state.gateways } : {}),
        dsh_pools: state.dshPools,
        dsh_pool_occupancy: state.dshPoolOccupancy,
        dsh_gateway_occupancy: state.dshGatewayOccupancy,
        dsh_unified_models: state.dshUnifiedModels,
        dsh_pool_strategy: state.dshPoolStrategy,
        dsh_pool_is_peak_2x: state.dshPoolIsPeak2x,
      };
    }
  }

  async function loadDshPools(): Promise<void> {
    try {
      const res = await fetchDshPools();
      if (res?.ok) applyUnifiedPoolPayload(res);
    } catch {
      // Ignore transient error
    }
  }

  async function loadCodexAccounts(refresh = false): Promise<void> {
    if (refresh) state.codexAccountsRefreshing = true;
    try {
      const res = await fetchCodexAccountsApi(refresh);
      if (res?.ok) {
        state.codexAccounts = Array.isArray(res.accounts) ? res.accounts : [];
        state.codexAccountsStrategy = res.strategy || 'sequential';
        state.codexActiveAccountId = res.active_account_id || '';
        if (state.selectedQuotaAccountId && !state.codexAccounts.some((a) => a.id === state.selectedQuotaAccountId)) {
          state.selectedQuotaAccountId = '';
        }
      }
    } catch {
      // Ignore transient error
    } finally {
      if (refresh) state.codexAccountsRefreshing = false;
    }
  }

  async function loadScopes(): Promise<void> {
    try {
      const res = await fetchScopesApi();
      if (res?.ok) {
        state.scopes = res.scopes;
        if (Array.isArray(res.templates)) state.scopeTemplates = res.templates;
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

  function clearRuntimeDonePhase(backend: BackendId): void {
    const timer = runtimeDoneTimers[backend];
    if (timer !== undefined && typeof clearTimeout === 'function') {
      clearTimeout(timer);
    }
    delete runtimeDoneTimers[backend];
    if (state.runtimesDonePhaseByBackend?.[backend]) {
      const next = { ...state.runtimesDonePhaseByBackend };
      delete next[backend];
      state.runtimesDonePhaseByBackend = next;
    }
  }

  function triggerRuntimeDoneCelebration(backend: BackendId): void {
    clearRuntimeDonePhase(backend);
    const rt = state.runtimes?.[backend];
    if (rt) {
      state.runtimes = {
        ...state.runtimes!,
        [backend]: {
          ...rt,
          found: true,
          update_available: false,
          ...(rt.latest_version ? { installed_version: rt.latest_version } : {}),
        },
      };
    }
    if (state.enginesOverview?.backends?.[backend]) {
      const ov = state.enginesOverview.backends[backend];
      state.enginesOverview = {
        ...state.enginesOverview,
        backends: {
          ...state.enginesOverview.backends,
          [backend]: {
            ...ov,
            found: true,
            update_available: false,
            ...(ov.latest_version ? { installed_version: ov.latest_version } : {}),
          },
        },
      };
    }
    state.runtimesDonePhaseByBackend = {
      ...(state.runtimesDonePhaseByBackend || {}),
      [backend]: 'done',
    };
    if (typeof setTimeout === 'function') {
      runtimeDoneTimers[backend] = setTimeout(() => {
        state.runtimesDonePhaseByBackend = {
          ...(state.runtimesDonePhaseByBackend || {}),
          [backend]: 'leaving',
        };
        renderUpdateBanner();
        render();
        runtimeDoneTimers[backend] = setTimeout(() => {
          delete runtimeDoneTimers[backend];
          if (state.runtimesDonePhaseByBackend?.[backend]) {
            const next = { ...state.runtimesDonePhaseByBackend };
            delete next[backend];
            state.runtimesDonePhaseByBackend = next;
            renderUpdateBanner();
            render();
          }
        }, 260);
      }, 1400);
    }
  }

  function patchEnginesProgressInPlace(): boolean {
    if (state.activeTab !== 'engines') return true;
    const enginesBody = getElById('region-engines-body');
    if (!enginesBody || typeof enginesBody.querySelector !== 'function') return false;
    for (const b of ['codex', 'dsh'] as const) {
      const prog = state.runtimesProgressByBackend?.[b];
      const donePhase = state.runtimesDonePhaseByBackend?.[b];
      if (donePhase) {
        if (!enginesBody.querySelector(`[data-testid="rt-done-${b}"]`)) return false;
        continue;
      }
      if (!prog?.active) continue;
      const wrap = enginesBody.querySelector(`[data-testid="rt-progress-${b}"]`) as HTMLElement | null;
      if (!wrap) return false;
      const pct = Math.max(4, Math.min(100, Math.round(prog.pct || 0)));
      const labelEl = wrap.querySelector('[data-eng-prog-label]');
      const pctEl = wrap.querySelector('[data-eng-prog-pct]');
      const fillEl = wrap.querySelector('[data-eng-prog-fill]') as HTMLElement | null;
      const btnPctEl = enginesBody.querySelector(`[data-eng-btn-pct="${b}"]`);
      const stageLabel = prog.stage === 'cleaning'
        ? t('engineStageCleaning')
        : prog.stage === 'verifying'
          ? t('engineStageVerifying')
          : prog.stage === 'done'
            ? t('engineStageDone')
            : t('engineStageInstalling');
      if (labelEl) labelEl.textContent = stageLabel;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (fillEl?.style) fillEl.style.width = `${pct}%`;
      if (btnPctEl) btnPctEl.textContent = `${pct}%`;
    }
    return true;
  }

  function applyRuntimeProgressPayload(prog: ReturnType<typeof fetchRuntimeProgress> extends Promise<infer U> ? U : never): boolean {
    const byBackend = prog.progress_by_backend || {};
    let finishedAny = false;
    let errMsg = '';
    for (const b of ['codex', 'dsh'] as const) {
      const entry = byBackend[b] || (prog.backend === b ? prog : undefined);
      if (!entry) continue;
      const prev = state.runtimesProgressByBackend[b];
      const wasActive = prevRuntimeActive[b];
      let nextEntry = entry;
      if (entry.active && prev?.active) {
        if (entry.updated_at > 0 && prev.updated_at > 0 && entry.updated_at < prev.updated_at) {
          nextEntry = prev;
        } else {
          nextEntry = { ...entry, pct: Math.max(prev.pct || 0, entry.pct || 0) };
        }
      } else if (wasActive && !entry.active) {
        finishedAny = true;
        if (entry.stage === 'error') {
          errMsg = entry.error || entry.message || '';
          clearRuntimeDonePhase(b);
        } else {
          nextEntry = { ...entry, pct: 100 };
          triggerRuntimeDoneCelebration(b);
        }
      }
      state.runtimesProgressByBackend = {
        ...state.runtimesProgressByBackend,
        [b]: nextEntry,
      };
      prevRuntimeActive[b] = Boolean(nextEntry.active);
    }
    const mergedEntries = (['codex', 'dsh'] as const)
      .map((b) => state.runtimesProgressByBackend[b])
      .filter((p): p is NonNullable<typeof p> => Boolean(p));
    const activeEntries = mergedEntries.filter((p) => p.active);
    if (activeEntries.length > 0) {
      const avgPct = Math.round(activeEntries.reduce((s, p) => s + (p.pct || 0), 0) / activeEntries.length);
      const latest = [...activeEntries].sort((a, b) => b.updated_at - a.updated_at)[0];
      state.runtimesProgress = {
        ...latest,
        active: true,
        backend: activeEntries.length > 1 ? 'all' : latest.backend,
        pct: avgPct,
      };
    } else {
      state.runtimesProgress = prog;
    }
    if (finishedAny) {
      if (errMsg) {
        state.enginesNote = errMsg;
        state.enginesNoteErr = true;
      } else {
        state.enginesNote = '';
        state.enginesNoteErr = false;
      }
      void Promise.all([loadDoctor(true), loadEnginesOverview()]).then(() => {
        renderUpdateBanner();
        render(true);
      });
    }
    return Boolean(
      activeEntries.length > 0
      || state.runtimesProgressByBackend.codex?.active
      || state.runtimesProgressByBackend.dsh?.active,
    );
  }

  function startRuntimeProgressPoll(): void {
    if (runtimeProgressTimer !== null) return;
    if (typeof setInterval !== 'function') return;
    runtimeProgressTimer = setInterval(() => {
      if (runtimeProgressInFlight) return;
      runtimeProgressInFlight = true;
      void fetchRuntimeProgress()
        .then((prog) => {
          const stillActive = applyRuntimeProgressPayload(prog);
          renderUpdateBanner();
          if (!stillActive || !patchEnginesProgressInPlace()) {
            render();
          }
          if (!stillActive) {
            stopRuntimeProgressPoll();
          }
        })
        .catch(() => {
          // Wait for next tick
        })
        .finally(() => {
          runtimeProgressInFlight = false;
        });
    }, 500);
  }

  function stopCodexLoginPoll(): void {
    if (codexLoginTimer !== null && typeof clearInterval === 'function') {
      clearInterval(codexLoginTimer);
    }
    codexLoginTimer = null;
    codexLoginInFlight = false;
  }

  function startCodexLoginPoll(): void {
    if (codexLoginTimer !== null) return;
    if (typeof setInterval !== 'function') return;
    codexLoginTimer = setInterval(() => {
      if (codexLoginInFlight) return;
      codexLoginInFlight = true;
      void fetchCodexLoginStatusApi()
        .then(async (res) => {
          if (!res?.ok || !res.login) return;
          state.codexLogin = res.login;
          if (!res.login.active) {
            stopCodexLoginPoll();
            if (res.login.status === 'done') {
              state.enginesNote = t('codexLoginDone');
              state.enginesNoteErr = false;
              await Promise.all([loadDoctor(true), loadEnginesOverview(), loadCodexAccounts(false)]);
              if (state.activeTab === 'stats') void loadTabStats(true, true);
            } else if (res.login.status === 'error') {
              state.enginesNote = res.login.error || res.login.message;
              state.enginesNoteErr = true;
            }
          }
          render(true);
        })
        .catch(() => {
          // Ignore transient polling errors
        })
        .finally(() => {
          codexLoginInFlight = false;
        });
    }, 1000);
  }

  async function loadRuntimes(force = false): Promise<void> {
    try {
      const res = await fetchRuntimes(force);
      if (res?.ok && res.backends) {
        state.runtimes = res.backends;
        state.runtimesRegistry = res.registry || '';
        if (res.progress) {
          const stillActive = applyRuntimeProgressPayload({
            ...res.progress,
            progress_by_backend: res.progress_by_backend || res.progress.progress_by_backend,
          });
          if (stillActive) startRuntimeProgressPoll();
        }
        renderUpdateBanner();
      }
    } catch {
      // Ignore transient error
    }
  }

  async function loadEnginesOverview(): Promise<void> {
    const seq = ++enginesOverviewSeq;
    state.enginesLoading = true;
    try {
      const res = await fetchEnginesOverviewApi();
      if (seq !== enginesOverviewSeq) return;
      if (res?.ok) {
        state.enginesOverview = res;
        if (Array.isArray(res.dsh_pools)) state.dshPools = res.dsh_pools;
        if (res.dsh_pool_occupancy) state.dshPoolOccupancy = res.dsh_pool_occupancy;
        if (res.dsh_gateway_occupancy) state.dshGatewayOccupancy = res.dsh_gateway_occupancy;
        if (Array.isArray(res.dsh_unified_models)) state.dshUnifiedModels = res.dsh_unified_models;
        if (res.dsh_pool_strategy) state.dshPoolStrategy = normalizeDshPoolStrategy(res.dsh_pool_strategy);
        if (typeof res.dsh_pool_is_peak_2x === 'boolean') state.dshPoolIsPeak2x = res.dsh_pool_is_peak_2x;
        if (Array.isArray(res.gateways) && res.gateways.length > 0) state.gateways = res.gateways;
        if (res.backends) {
          state.runtimes = res.backends;
        }
        if (res.codex_login) {
          state.codexLogin = res.codex_login;
          if (res.codex_login.active) startCodexLoginPoll();
        }
        if (Array.isArray(res.codex_accounts)) {
          state.codexAccounts = res.codex_accounts;
          if (res.codex_accounts_strategy) state.codexAccountsStrategy = res.codex_accounts_strategy;
          if (res.codex_active_account_id !== undefined) state.codexActiveAccountId = res.codex_active_account_id;
        }
        if (res.progress) {
          const stillActive = applyRuntimeProgressPayload({
            ...res.progress,
            progress_by_backend: res.progress_by_backend || res.progress.progress_by_backend,
          });
          if (stillActive) startRuntimeProgressPoll();
        }
        renderUpdateBanner();
      }
    } catch {
      // Ignore transient error
    } finally {
      if (seq === enginesOverviewSeq) {
        state.enginesLoading = false;
      }
    }
  }

  function setDshPoolNote(msg: string, isErr = false): void {
    state.dshPoolNote = msg;
    state.dshPoolNoteErr = isErr;
  }

  function sortedDshPoolMembers(poolId: string) {
    const pool = state.dshPools.find((p) => p.id === poolId);
    return pool ? [...pool.members].sort((a, b) => a.order - b.order) : [];
  }

  async function runDshPoolMemberAction(
    payload: Parameters<typeof updateDshPoolMember>[0],
  ): Promise<void> {
    setDshPoolNote('');
    render(true);
    try {
      const res = await updateDshPoolMember(payload);
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Update failed');
      applyUnifiedPoolPayload(res);
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
    } finally {
      render(true);
    }
  }

  async function runDshPoolReorder(poolId: string, memberIds: string[]): Promise<void> {
    setDshPoolNote('');
    // Optimistic local reorder so the list does not flicker while the request is in flight.
    const pool = state.dshPools.find((p) => p.id === poolId);
    if (pool) {
      const byId = new Map<string, DshPoolEntry['members'][number]>();
      for (const m of pool.members) byId.set(m.id, m);
      const ordered: DshPoolEntry['members'] = [];
      for (const id of memberIds) {
        const found = byId.get(id);
        if (found && !ordered.includes(found)) ordered.push(found);
      }
      for (const m of pool.members) {
        if (!ordered.includes(m)) ordered.push(m);
      }
      state.dshPools = state.dshPools.map((p) => (
        p.id === poolId ? { ...p, members: ordered.map((m, idx) => ({ ...m, order: idx })) } : p
      ));
    }
    render(true);
    try {
      const res = await reorderDshPoolMembers(poolId, memberIds);
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Reorder failed');
      applyUnifiedPoolPayload(res);
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
      await loadDshPools();
    } finally {
      render(true);
    }
  }

  async function runDshPoolMove(poolId: string, memberId: string, delta: -1 | 1): Promise<void> {
    const sorted = sortedDshPoolMembers(poolId);
    const idx = sorted.findIndex((m) => m.id === memberId);
    const swapIdx = idx + delta;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sorted.length) return;
    const next = [...sorted];
    const [moved] = next.splice(idx, 1);
    next.splice(swapIdx, 0, moved);
    await runDshPoolReorder(poolId, next.map((m) => m.id));
  }

  async function runDshPoolStrategy(poolId: string, strategy: DshPoolStrategy): Promise<void> {
    const pool = state.dshPools.find((p) => p.id === poolId);
    if (!pool || pool.strategy === strategy) return;
    state.dshPools = state.dshPools.map((p) => (p.id === poolId ? { ...p, strategy } : p));
    setDshPoolNote('');
    render(true);
    try {
      const res = await setDshPoolStrategy(poolId, strategy);
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Strategy update failed');
      applyUnifiedPoolPayload(res);
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
      await loadDshPools();
    } finally {
      render(true);
    }
  }

  async function runDshPoolQuotaRefresh(gatewayId?: string): Promise<void> {
    if (state.dshPoolQuotaRefreshing) return;
    state.dshPoolQuotaRefreshing = true;
    setDshPoolNote('');
    render(true);
    try {
      const res = await refreshGatewayQuotasApi(gatewayId);
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Refresh failed');
      applyUnifiedPoolPayload(res);
      setDshPoolNote(t('dshMappingQuotaRefreshedOk'));
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
    } finally {
      state.dshPoolQuotaRefreshing = false;
      render(true);
    }
  }

  async function runGlobalDshStrategy(strategy: DshPoolStrategy): Promise<void> {
    if (state.dshPoolStrategy === strategy) return;
    const prev = state.dshPoolStrategy;
    state.dshPoolStrategy = strategy;
    setDshPoolNote('');
    render(true);
    try {
      const res = await setGlobalDshPoolStrategyApi(strategy);
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Strategy update failed');
      applyUnifiedPoolPayload(res);
    } catch (err) {
      state.dshPoolStrategy = prev;
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
    } finally {
      render(true);
    }
  }

  async function runDshGatewayReorder(ids: string[]): Promise<void> {
    setDshPoolNote('');
    // Optimistic local reorder keyed by the backend `order` field.
    const byId = new Map((state.gateways || []).map((g) => [g.id, g]));
    const ordered: MaskedGatewayProfile[] = [];
    for (const id of ids) {
      const found = byId.get(id);
      if (found && !ordered.includes(found)) ordered.push(found);
    }
    for (const g of state.gateways || []) {
      if (!ordered.includes(g)) ordered.push(g);
    }
    state.gateways = ordered.map((g, idx) => ({ ...g, order: idx }));
    render(true);
    try {
      const res = await reorderGatewaysApi(ids);
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Reorder failed');
      applyUnifiedPoolPayload(res);
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
      await Promise.all([loadGateways(), loadEnginesOverview()]);
    } finally {
      render(true);
    }
  }

  async function runDshGatewayToggle(gw: MaskedGatewayProfile): Promise<void> {
    setDshPoolNote('');
    render(true);
    try {
      const res = await saveGatewayApi({ id: gw.id, enabled: !gw.enabled });
      if (!res?.ok) throw new Error('Save failed');
      if (Array.isArray(res.gateways)) state.gateways = res.gateways;
      await Promise.all([loadEnginesOverview(), loadDshPools()]);
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
    } finally {
      render(true);
    }
  }

  async function runDshGatewayHealthClear(gatewayId: string, kind: 'cooldown' | 'auth'): Promise<void> {
    setDshPoolNote('');
    render(true);
    try {
      const res = await clearGatewayHealthApi({
        gateway_id: gatewayId,
        ...(kind === 'cooldown' ? { clear_cooldown: true } : { clear_auth_invalid: true }),
      });
      if (!res?.ok) throw new Error(res?.message || res?.error || 'Clear failed');
      applyUnifiedPoolPayload(res);
    } catch (err) {
      setDshPoolNote(err instanceof Error ? err.message : String(err), true);
    } finally {
      render(true);
    }
  }

  /** Open the model-mapping drilldown for an existing unified model, or a blank new one. */
  function openDshPoolDraft(model: UnifiedDshModel | DshPoolEntry | null): void {
    setDshPoolNote('');
    const isUnified = Boolean(model && 'is_explicit' in model);
    const unified = isUnified ? (model as UnifiedDshModel) : null;
    const nextDraft: DshPoolDraft = model
      ? {
          isNew: false,
          id: model.id,
          name: model.name,
          model_alias: model.model_alias,
          strategy: model.strategy === 'inherit' ? 'inherit' : normalizeDshPoolStrategy(model.strategy),
          enabled: model.enabled !== false,
          isExplicit: unified ? unified.is_explicit : true,
          members: [...(model.members || [])]
            .sort((a, b) => a.order - b.order)
            .map((m) => ({
              id: m.id,
              gateway_id: m.gateway_id,
              model: m.model,
              enabled: m.enabled !== false,
              max_concurrency: m.max_concurrency || 0,
            })),
        }
      : {
          isNew: true,
          id: '',
          name: '',
          model_alias: '',
          strategy: 'inherit',
          enabled: true,
          isExplicit: true,
          members: [],
        };
    state.dshPoolDraft = nextDraft;
    state.dshProviderDraft = null;
    state.detailMode = 'dsh-pool';
    state.directComposerOpen = false;
    state.mobilePane = 'detail';
    dshDrillPatchEpoch += 1;
    state.imeComposing = false;
    deferredDshDrillPatch = false;
    render(true);
  }

  function closeDshPoolDraft(): void {
    state.dshPoolDraft = null;
    state.detailMode = 'run';
    state.mobilePane = 'master';
    setDshPoolNote('');
    state.imeComposing = false;
    deferredDshDrillPatch = false;
    render(true);
  }

  async function runDshProbe(draft: DshProviderDraft): Promise<void> {
    if (draft.probe_busy) return;
    const baseUrl = draft.base_url.trim();
    if (!baseUrl) {
      draft.probe_ok = false;
      draft.probe_error = 'Base URL required';
      render(true);
      return;
    }
    draft.probe_busy = true;
    draft.probe_ok = null;
    draft.probe_error = '';
    render(true);
    try {
      const trimmedKey = draft.api_key.trim();
      const res = await probeGatewayApi({
        id: draft.isNew ? undefined : draft.id,
        protocol: draft.protocol,
        base_url: baseUrl,
        ...(!draft.isNew && draft.auth_type ? { auth_type: trimmedKey ? 'secret' : draft.auth_type } : {}),
        ...(!draft.isNew && !trimmedKey && draft.secret_ref ? { secret_ref: draft.secret_ref } : {}),
        ...(trimmedKey ? { api_key: trimmedKey } : {}),
      });
      if (state.dshProviderDraft !== draft) return;
      draft.probe_ok = Boolean(res?.ok);
      draft.probe_latency_ms = res?.latency_ms ?? 0;
      draft.probe_error = res?.ok ? '' : (res?.error || 'Connection failed');
      if (Array.isArray(res?.models) && res.models.length > 0) {
        draft.discovered_models = [...new Set([...res.models, ...draft.selected_models])];
        if (draft.selected_models.length === 0) {
          draft.selected_models = res.models.slice(0, Math.min(6, res.models.length));
        }
      }
    } catch (err) {
      if (state.dshProviderDraft !== draft) return;
      draft.probe_ok = false;
      draft.probe_error = err instanceof Error ? err.message : String(err);
    } finally {
      if (state.dshProviderDraft === draft) {
        draft.probe_busy = false;
        render(true);
      }
    }
  }

  function scheduleDshAutoProbe(immediate = false): void {
    if (dshAutoProbeTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(dshAutoProbeTimer);
      dshAutoProbeTimer = null;
    }
    const draft = state.dshProviderDraft;
    if (!draft || state.detailMode !== 'dsh-provider') return;
    const url = draft.base_url.trim();
    const hasUrl = /^https?:\/\/[^/\s]+/i.test(url);
    const hasKey = draft.api_key.trim().length >= 4 || (!draft.isNew && Boolean(draft.has_secret));
    if (!hasUrl || !hasKey) return;
    if (immediate || typeof setTimeout !== 'function') {
      void runDshProbe(draft);
      return;
    }
    dshAutoProbeTimer = setTimeout(() => {
      dshAutoProbeTimer = null;
      if (state.detailMode === 'dsh-provider' && state.dshProviderDraft === draft) {
        void runDshProbe(draft);
      }
    }, 600);
  }

  async function runRuntimeAction(
    backends: BackendId[],
    fn: () => ReturnType<typeof installRuntimeApi>,
  ): Promise<void> {
    state.runtimesNote = '';
    state.runtimesNoteErr = false;
    state.enginesNote = '';
    state.enginesNoteErr = false;
    for (const b of backends) {
      clearRuntimeDonePhase(b);
      prevRuntimeActive[b] = true;
      state.runtimesProgressByBackend = {
        ...state.runtimesProgressByBackend,
        [b]: {
          active: true,
          backend: b,
          stage: 'cleaning',
          message: `Preparing ${b}...`,
          pct: 8,
          updated_at: 0,
        },
      };
    }
    state.runtimesProgress = {
      active: true,
      backend: backends.length > 1 ? 'all' : backends[0],
      stage: 'cleaning',
      message: 'Preparing…',
      pct: 8,
      updated_at: 0,
    };
    renderUpdateBanner();
    render(true);
    startRuntimeProgressPoll();
    try {
      const res = await fn();
      if (res.progress || res.progress_by_backend) {
        applyRuntimeProgressPayload({
          ...(res.progress || state.runtimesProgress!),
          progress_by_backend: res.progress_by_backend || res.progress?.progress_by_backend,
        });
      }
      if (!res.started && res.backends) {
        state.runtimes = res.backends;
        state.runtimesRegistry = res.registry || state.runtimesRegistry;
        stopRuntimeProgressPoll();
        for (const b of backends) prevRuntimeActive[b] = false;
        state.enginesNote = res.ok ? t('saved') : (res.results?.find((r) => !r.ok)?.error || t('doctorErr'));
        state.enginesNoteErr = !res.ok;
        await Promise.all([loadDoctor(true), loadEnginesOverview()]);
      }
    } catch (err) {
      stopRuntimeProgressPoll();
      for (const b of backends) {
        prevRuntimeActive[b] = false;
        state.runtimesProgressByBackend = {
          ...state.runtimesProgressByBackend,
          [b]: {
            active: false,
            backend: b,
            stage: 'error',
            message: err instanceof Error ? err.message : String(err),
            pct: 0,
            error: err instanceof Error ? err.message : String(err),
            updated_at: Date.now(),
          },
        };
      }
      state.enginesNote = err instanceof Error ? err.message : String(err);
      state.enginesNoteErr = true;
    }
    renderUpdateBanner();
    render(true);
  }

  function syncEditingRuleDraftFromDom(): void {
    if (!state.respEditingRule) return;
    const form = getElById('resp-rule-form') as HTMLFormElement | null;
    if (!form) return;
    const nameInp = form.querySelector('input[name="name"]') as HTMLInputElement | null;
    const descInp = form.querySelector('textarea[name="match_description"], input[name="match_description"]') as HTMLTextAreaElement | HTMLInputElement | null;
    const notesInp = form.querySelector('input[name="notes"]') as HTMLInputElement | null;
    const groupInp = form.querySelector('input[name="exclusive_group"]') as HTMLInputElement | null;
    if (nameInp) state.respEditingRule.name = nameInp.value;
    if (descInp) state.respEditingRule.match_description = descInp.value;
    if (notesInp) state.respEditingRule.notes = notesInp.value;
    if (groupInp) {
      const g = groupInp.value.trim();
      if (g) state.respEditingRule.exclusive_group = g;
      else delete state.respEditingRule.exclusive_group;
    }
  }

  function syncRoleEditorInputsFromDom(): void {
    if (!state.respEditingRole) return;
    const form = getElById('resp-role-form') as HTMLFormElement | null;
    if (!form) return;
    const nameInp = form.querySelector('input[name="name"]') as HTMLInputElement | null;
    const descInp = form.querySelector('textarea[name="match_description"], input[name="match_description"]') as HTMLTextAreaElement | HTMLInputElement | null;
    const notesInp = form.querySelector('input[name="notes"]') as HTMLInputElement | null;
    if (nameInp) state.respEditingRole.name = nameInp.value;
    if (descInp) state.respEditingRole.match_description = descInp.value;
    if (notesInp) state.respEditingRole.notes = notesInp.value;
  }

  let respSaveSeq = 0;
  let respPreviewSeq = 0;

  async function refreshResponsibilitiesPreview(): Promise<void> {
    if (!state.responsibilities) return;
    const seq = ++respPreviewSeq;
    const wb = resolveWorkbenchState(state);
    try {
      const res = await previewResponsibilitiesApi({
        usage_priority: wb.viewingPriority,
        rules: wb.viewingRules,
      });
      if (seq !== respPreviewSeq) return;
      if (res?.ok && typeof res.compiled_preview === 'string') {
        state.respPreview = res.compiled_preview;
        render(true);
      }
    } catch {
      // Ignore transient preview error
    }
  }

  function hasEnabledInLane(rules: ResponsibilityRule[], priority: UsagePriority): boolean {
    return hasEnabledRuleInLane(rules, priority);
  }

  function showAgyKeepOneError(): void {
    showRespToast(t('laneAgyKeepOne'), true);
  }

  function clearResolvedMigrationEffort(): void {
    if (!state.respEditingRule || !state.respMigration) return;
    if (!collectRuleEffortChoices(state.respEditingRule, state).currentUnsupported) {
      state.respMigration = {
        ...state.respMigration,
        issues: state.respMigration.issues.filter((it) => it.kind !== 'effort'),
      };
    }
  }

  function updateDraftRules(nextRules: ResponsibilityRule[], customNote?: string): void {
    if (!state.responsibilities || state.respSaving) return;
    const wb = resolveWorkbenchState(state);
    const cloned = nextRules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
    state.respDraftRulesByKey = {
      ...state.respDraftRulesByKey,
      [wb.viewingKey]: cloned,
    };
    state.respEditingRule = null;
    state.respEditingRole = null;
    state.respIsNewRule = false;
    state.respMigration = null;
    state.openHubMenu = '';
    if (customNote) {
      showRespToast(customNote, false);
    } else {
      showRespToast('', false, 0);
    }
    render(true);
    if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
  }

  function handleRuleRouteTransfer(rid: string, targetStr: string): void {
    if (!state.responsibilities || state.respSaving) return;
    const wb = resolveWorkbenchState(state);
    const original = wb.viewingRules.find((r) => r.id === rid);
    if (!original) return;
    state.openHubMenu = '';
    const { nextRule, migration } = planCrossEngineTransfer(original, targetStr, state);
    const previewRules = wb.viewingRules.map((r) => (r.id === rid ? nextRule : r));
    if (!hasEnabledInLane(previewRules, 'host')) {
      showAgyKeepOneError();
      return;
    }
    if (migration) {
      state.respEditingRule = nextRule;
      state.respIsNewRule = false;
      state.respMigration = migration;
      state.respQuickAddTarget = '';
      state.respQuickAddLane = null;
      showRespToast(t('respMigrationToast'), false, 5000);
      render(true);
      requestAnimationFrame(() => getElById('resp-rule-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
      return;
    }
    updateDraftRules(previewRules);
  }

  async function saveTemplatesOnly(
    nextTemplates: CustomResponsibilityTemplate[],
    options: {
      nextViewingKey?: string;
      customNote?: string;
      clearDraftKey?: string;
      submittedRules?: ResponsibilityRule[];
      onSuccess?: () => void;
    } = {},
  ): Promise<void> {
    if (!state.responsibilities) return;
    const prevCfg = state.responsibilities;
    const seq = ++respSaveSeq;
    state.respSaving = true;
    state.respEditingRule = null;
    state.respEditingRole = null;
    state.respIsNewRule = false;
    state.respMigration = null;
    showRespToast('', false, 0);
    render(true);
    try {
      const res = await saveCustomTemplatesApi(nextTemplates);
      if (!res?.ok) throw new Error('Save failed');
      if (seq === respSaveSeq) {
        applyResponsibilitiesPayload(res);
        if (options.nextViewingKey !== undefined) {
          state.respViewingKey = options.nextViewingKey;
        }
        if (options.clearDraftKey) {
          const curDraft = state.respDraftRulesByKey[options.clearDraftKey];
          if (!options.submittedRules || (curDraft && areRulesEqual(curDraft, options.submittedRules))) {
            const nextDrafts = { ...state.respDraftRulesByKey };
            delete nextDrafts[options.clearDraftKey];
            state.respDraftRulesByKey = nextDrafts;
          }
        }
        options.onSuccess?.();
        showRespToast(options.customNote || t('respSchemeSavedOnlyToast'), false);
        void loadScopes().then(() => render());
      }
    } catch (err) {
      if (seq === respSaveSeq) {
        state.responsibilities = prevCfg;
        showRespToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      if (seq === respSaveSeq) {
        state.respSaving = false;
        render(true);
      }
    }
  }

  async function saveResponsibilitiesObject(
    nextCfg: NonNullable<AppState['responsibilities']>,
    options: { customNote?: string; preserveTemplates?: boolean; onSuccess?: () => void } = {},
  ): Promise<void> {
    const prevCfg = state.responsibilities;
    const seq = ++respSaveSeq;
    state.respSaving = true;
    state.responsibilities = nextCfg;
    state.respEditingRule = null;
    state.respEditingRole = null;
    state.respIsNewRule = false;
    state.respMigration = null;
    showRespToast('', false, 0);
    render(true);
    try {
      const res = await saveResponsibilitiesApi(nextCfg, { preserve_templates: options.preserveTemplates });
      if (!res?.ok) throw new Error('Save failed');
      if (seq === respSaveSeq) {
        applyResponsibilitiesPayload(res);
        options.onSuccess?.();
        showRespToast(options.customNote || t('rolesSavedNote'), false);
        void loadScopes().then(() => render());
      }
    } catch (err) {
      if (seq === respSaveSeq) {
        if (prevCfg) state.responsibilities = prevCfg;
        showRespToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      if (seq === respSaveSeq) {
        state.respSaving = false;
        render(true);
      }
    }
  }

  async function discardUnsavedGlobalScheme(): Promise<void> {
    if (!state.responsibilities) return;
    const prevCfg = state.responsibilities;
    const seq = ++respSaveSeq;
    state.respSaving = true;
    state.respEditingRule = null;
    state.respEditingRole = null;
    state.respIsNewRule = false;
    state.respMigration = null;
    showRespToast('', false, 0);
    render(true);
    try {
      const res = await applyResponsibilityPresetApi('flagship');
      if (!res?.ok) throw new Error('Save failed');
      if (seq === respSaveSeq) {
        applyResponsibilitiesPayload(res);
        state.respViewingKey = '';
        showRespToast(t('schemeDeletedToast'), false);
        void Promise.all([loadScopes(), loadDoctor(true)]).then(() => render());
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
      }
    } catch (err) {
      if (seq === respSaveSeq) {
        state.responsibilities = prevCfg;
        showRespToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      if (seq === respSaveSeq) {
        state.respSaving = false;
        render(true);
      }
    }
  }

  function setComposerMediaNote(composer: 'direct' | 'followup', message: string, isErr = true): void {
    if (composer === 'direct') {
      state.directNote = message;
      state.directNoteErr = isErr;
    } else {
      state.followupNote = message;
      state.followupNoteErr = isErr;
    }
  }

  function addComposerImages(composer: 'direct' | 'followup', files: FileList | File[] | null | undefined): void {
    if (!files || files.length === 0) return;
    const list = composer === 'direct'
      ? (state.directImages ??= [])
      : (state.followupImages ??= []);
    const rawArr = Array.from(files);
    const validTypeFiles = rawArr.filter((f) => ALLOWED_CLIENT_IMAGE_TYPES.has((f.type || '').toLowerCase()));
    if (validTypeFiles.length === 0) {
      setComposerMediaNote(composer, t('imageUnsupported'), true);
      render(true);
      return;
    }
    if (validTypeFiles.length < rawArr.length) {
      setComposerMediaNote(composer, t('imageUnsupported'), true);
    }

    let remaining = Math.max(0, MAX_CLIENT_IMAGES - list.length);
    if (remaining === 0) {
      setComposerMediaNote(composer, t('imageLimitReached'), true);
      render(true);
      return;
    }

    const accepted: File[] = [];
    for (const file of validTypeFiles) {
      if (file.size > MAX_CLIENT_IMAGE_BYTES) {
        setComposerMediaNote(composer, t('imageTooLarge'), true);
        continue;
      }
      if (remaining <= 0) {
        setComposerMediaNote(composer, t('imageLimitReached'), true);
        break;
      }
      accepted.push(file);
      remaining -= 1;
    }
    if (accepted.length === 0) {
      render(true);
      return;
    }

    const addedEntries: Array<{ item: ComposerImageAttachment; file: File }> = accepted.map((file, idx) => {
      const localId = `att-${Date.now().toString(36)}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
      const item: ComposerImageAttachment = {
        id: localId,
        path: '',
        name: file.name || `image-${idx + 1}.png`,
        mime: file.type || 'image/png',
        bytes: file.size || 0,
        previewUrl: '',
        uploading: true,
      };
      return { item, file };
    });

    for (const { item } of addedEntries) {
      list.push(item);
    }
    render(true);

    for (const { item, file } of addedEntries) {
      void readFileAsDataUrl(file)
        .then((dataUrl) => {
          item.previewUrl = dataUrl;
          render(true);
          return uploadImageFile(file, dataUrl);
        })
        .then((uploaded) => {
          item.id = uploaded.id;
          item.path = uploaded.path;
          item.name = uploaded.name;
          item.mime = uploaded.mime;
          item.bytes = uploaded.bytes;
          item.uploading = false;
          delete item.error;
          render(true);
        })
        .catch((err) => {
          item.uploading = false;
          item.error = err instanceof Error ? err.message : String(err);
          setComposerMediaNote(composer, item.error, true);
          render(true);
        });
    }
  }

  function collectReadyImagePaths(items: ComposerImageAttachment[] | undefined): string[] {
    return (items || [])
      .filter((img) => !img.uploading && !img.error && Boolean(img.path))
      .map((img) => img.path);
  }

  async function submitDirectRun(): Promise<void> {
    const promptEl = getElById('direct-prompt-input') as HTMLTextAreaElement | null;
    const cdEl = getElById('direct-cd-input') as HTMLInputElement | null;
    const rawPrompt = (promptEl ? promptEl.value : state.directPrompt).trim();
    const cd = state.workspaceUris.length > 0
      ? (state.directCd && state.workspaceUris.includes(state.directCd) ? state.directCd : state.workspaceUris[0])
      : (cdEl ? cdEl.value : state.directCd).trim();
    const model = state.directModel.trim();
    if ((state.directImages || []).some((img) => Boolean(img.uploading))) {
      state.directNote = t('imageUploading');
      state.directNoteErr = true;
      render(true);
      return;
    }
    const readyImagePaths = collectReadyImagePaths(state.directImages);
    const prompt = rawPrompt || (readyImagePaths.length > 0 ? 'Please inspect the attached image(s).' : '');
    if (!prompt || !cd) {
      state.directNote = !prompt ? t('directPromptPh') : t('directCdPh');
      state.directNoteErr = true;
      render(true);
      return;
    }
    state.directPrompt = rawPrompt;
    state.directCd = cd;
    state.directModel = model;
    state.directSending = true;
    state.directNote = '';
    state.directNoteErr = false;
    state.quickMenu = '';
    render(true);
    try {
      const res = await sendDirectRunApi({
        prompt,
        cd,
        backend: state.directBackend || undefined,
        gateway_id: state.directGatewayId || undefined,
        model: model || undefined,
        reasoning_effort: state.directEffort || undefined,
        sandbox: (state.directSandbox || 'workspace-write') as SandboxMode,
        conversation_id: state.conversationId || undefined,
        ...(readyImagePaths.length > 0 ? { images: readyImagePaths } : {}),
      });
      if (!res?.ok || !res.run_id) {
        throw new Error(res?.message || res?.error || 'Direct launch failed');
      }
      state.directSending = false;
      state.directComposerOpen = false;
      state.directPrompt = '';
      state.directImages = [];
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

    setFilesCacheEntry(runId, { loading: true, ok: false, files: [] });
    try {
      const res = await fetchRunFiles(runId);
      setFilesCacheEntry(runId, {
        loading: false,
        ok: Boolean(res?.ok),
        cd: res?.cd,
        files: Array.isArray(res?.files) ? res.files : [],
        note: res?.note,
        error: res?.error,
        message: res?.message,
      });
    } catch (err) {
      setFilesCacheEntry(runId, {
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

    setDiffCacheEntry(diffKey, { loading: true, ok: false, diff: '', truncated: false, untracked: false });
    render();
    try {
      const res = await fetchRunDiff(runId, filePath);
      setDiffCacheEntry(diffKey, {
        loading: false,
        ok: Boolean(res?.ok),
        diff: String(res?.diff || ''),
        truncated: Boolean(res?.truncated),
        untracked: Boolean(res?.untracked),
        error: res?.message || res?.error,
      });
    } catch (err) {
      setDiffCacheEntry(diffKey, {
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
    state.detailMode = 'run';
    state.dshProviderDraft = null;
    state.dshPoolDraft = null;
    state.directComposerOpen = false;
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
        if (Array.isArray(data.pending_approvals)) {
          const prevJson = JSON.stringify(state.pendingApprovals || []);
          const nextJson = JSON.stringify(data.pending_approvals);
          if (prevJson !== nextJson) {
            state.pendingApprovals = data.pending_approvals;
            return true;
          }
        }
        return false;
      }
      state.runsVersion = typeof data.version === 'string' ? data.version : '';
      state.sessions = Array.isArray(data.sessions) ? data.sessions : [];
      state.stats = data.stats ?? null;
      state.dataDir = data.data_dir || '';
      state.activeCount = typeof data.active_count === 'number' ? data.active_count : 0;
      if (Array.isArray(data.pending_approvals)) {
        state.pendingApprovals = data.pending_approvals;
      } else if (state.activeCount === 0 && (state.pendingApprovals?.length ?? 0) > 0) {
        state.pendingApprovals = [];
      }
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
    quotaRequest ??= fetchQuota(forceRefresh, state.selectedQuotaAccountId || '').then(quota => {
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
      const hasUsableQuota = Boolean(state.quota && state.quota.observed_at !== null);
      state.quotaFailed = !hasUsableQuota;
      if (hasUsableQuota && forceRefresh) showRespToast(t('quotaFailed'), true);
    }).finally(() => {
      quotaRequest = null;
      if (state.activeTab === 'stats') render();
    });
    return quotaRequest;
  }

  let ctxBudgetInFlight: { sandbox: SandboxMode; promise: Promise<void> } | null = null;

  async function loadContextBudget(): Promise<void> {
    const sandbox: SandboxMode = state.contextBudgetSandbox || 'workspace-write';
    if (ctxBudgetInFlight && ctxBudgetInFlight.sandbox === sandbox) {
      return ctxBudgetInFlight.promise;
    }
    const seq = ++ctxBudgetSeq;
    state.contextBudgetLoading = true;
    const reqEntry = { sandbox, promise: Promise.resolve() };
    reqEntry.promise = (async () => {
      try {
        const res = await fetchContextBudgetApi({ sandbox });
        if (seq === ctxBudgetSeq && res?.ok && res.budget) {
          state.contextBudget = res.budget;
        }
      } catch {
        // Keep last known context budget snapshot
      } finally {
        if (seq === ctxBudgetSeq) {
          state.contextBudgetLoading = false;
        }
        if (ctxBudgetInFlight === reqEntry) {
          ctxBudgetInFlight = null;
        }
      }
    })();
    ctxBudgetInFlight = reqEntry;
    return reqEntry.promise;
  }

  async function loadTabStats(refreshQuota = true, forceQuota = false, forceContextBudget = false): Promise<void> {
    if (refreshQuota) void loadQuota(forceQuota);
    const activeSandbox = state.contextBudgetSandbox || 'workspace-write';
    if (forceContextBudget || !state.contextBudget || state.contextBudget.sandbox !== activeSandbox) {
      void loadContextBudget().then(() => {
        if (state.activeTab === 'stats') render();
      });
    }
    const seq = ++statsSeq;
    state.tabStatsLoading = true;
    try {
      const since = computeSinceIso(state.statsWindow);
      const res = await fetchStats({
        limit: 50,
        source: state.sourceFilter || undefined,
        backend: state.statsEngine === 'all' ? undefined : state.statsEngine,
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

  function needsTurnDetail(turn: SessionTurnNode): boolean {
    if (hasHealthyDetailStream(turn.run_id)) return false;
    const cached = state.detailCache.get(turn.run_id);
    return !cached || Boolean(cached.error || cached.syncNotice) || Boolean(cached.run?.status !== turn.status);
  }

  async function loadSessionDetails(primaryRunId: string, forcePrimary = false): Promise<void> {
    if (!primaryRunId) return;
    const sess = state.sessions.find((s) =>
      s.latest_run_id === primaryRunId || (s.runs || []).some((r) => r.run_id === primaryRunId)
    );
    if (!hasHealthyDetailStream(primaryRunId, true)) await loadRunDetail(primaryRunId, forcePrimary);

    const earlierIds = (sess?.runs || []).filter((r) => r.run_id !== primaryRunId && needsTurnDetail(r)).map((r) => r.run_id);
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

  function syncReasoningSmoothingForRun(
    runId: string,
    events: StreamEvent[],
    isRunning: boolean,
    allowFastSkip: boolean,
  ): boolean {
    const prefix = `reason:${runId}:`;
    const activeKeys = new Set<string>();
    const reduced = isReducedMotion();

    if (isRunning) {
      for (const ev of events) {
        if (!ev.agent_id && (ev.kind === 'reasoning' || ev.title === 'Reasoning') && ev.raw_type === 'item.updated') {
          const rKey = `${prefix}${ev.seq}`;
          activeKeys.add(rKey);
          const target = String(ev.text || '').trim();
          const displayedLen = streamSmoother.sync(rKey, target, true, reduced);
          if (!reduced && displayedLen < target.length) {
            state.streamDisplayLengths ??= new Map();
            state.streamDisplayLengths.set(rKey, displayedLen);
          } else {
            state.streamDisplayLengths?.delete(rKey);
          }
        }
      }
    }

    if (state.streamDisplayLengths) {
      for (const k of Array.from(state.streamDisplayLengths.keys())) {
        if (k.startsWith(prefix) && !activeKeys.has(k)) {
          state.streamDisplayLengths.delete(k);
          streamSmoother.delete(k);
        }
      }
    }

    if (!isRunning || reduced) {
      return false;
    }

    const canFastSkip = Boolean(
      allowFastSkip
      && activeKeys.size > 0
      && streamSmoother.hasPending()
      && root
      && typeof document !== 'undefined'
      && isRunDetailVisible()
      && Array.from(activeKeys).some((k) => {
        const bodyEl = root!.querySelector<HTMLElement>(`.work-sub-body[data-reason-key="${CSS.escape(k)}"]`);
        const detailsEl = bodyEl?.closest('details') as HTMLDetailsElement | null;
        return Boolean(
          bodyEl
          && detailsEl?.open
          && bodyEl.dataset.reasonStreaming === '1'
          && bodyEl.querySelector('.reasoning-seg.is-live-tail .reasoning-plain'),
        );
      })
    );

    if (streamSmoother.hasPending()) {
      startSmootherLoop();
    }
    return canFastSkip;
  }

  function applyRunDetailPayload(runId: string, res: RunDetailResponse, useExisting = true): void {
    const existing = useExisting ? state.detailCache.get(runId) : undefined;
    if (!res || !res.ok) {
      setDetailCacheEntry(runId, {
        events: existing?.events || [],
        seenSeqs: existing?.seenSeqs || new Set<number>(),
        nextSeq: existing?.nextSeq || 0,
        eventsRev: existing?.eventsRev,
        workedBlocks: existing?.workedBlocks || [],
        workedSig: existing?.workedSig || '',
        run: existing?.run,
        error: res?.message || res?.error || 'Failed to load run detail',
      });
      if (isRunInSelectedSession(runId)) scheduleRender();
      return;
    }

    detailPayloadVersion.set(runId, (detailPayloadVersion.get(runId) ?? 0) + 1);
    detailConsecutiveFailures.delete(runId);
    const prevStatus = existing?.run?.status;
    const prevSig = existing?.workedSig || '';
    const nextRun = res.run ?? existing?.run;
    const resetEvents = Boolean(res.reset);
    const nextEventsRev = typeof res.events_rev === 'number' ? res.events_rev : (existing?.eventsRev ?? 0);
    const nextSeq = resetEvents
      ? (typeof res.next_seq === 'number' ? res.next_seq : 0)
      : Math.max(existing?.nextSeq || 0, typeof res.next_seq === 'number' ? res.next_seq : 0);
    const incoming = res.events || [];
    let approvalsChanged = false;
    if (Array.isArray(res.pending_approvals)) {
      const prevRunApprovals = (state.pendingApprovals || []).filter((ap) => ap.run_id === runId);
      const nextRunApprovals = res.pending_approvals;
      if (JSON.stringify(prevRunApprovals) !== JSON.stringify(nextRunApprovals)) {
        approvalsChanged = true;
        state.pendingApprovals = [
          ...(state.pendingApprovals || []).filter((ap) => ap.run_id !== runId),
          ...nextRunApprovals,
        ];
      }
    }

    if (resetEvents) {
      const replaced = mergeIncomingRunEvents([], new Set<number>(), incoming);
      const nextWorked = res.worked_blocks_omitted
        ? computeWorkedBlocks(replaced.events)
        : (Array.isArray(res.worked_blocks) ? res.worked_blocks : []);
      const nextSig = workedSignature(nextWorked);

      setDetailCacheEntry(runId, {
        run: nextRun,
        events: replaced.events,
        seenSeqs: replaced.seenSeqs,
        nextSeq,
        eventsRev: nextEventsRev,
        workedBlocks: nextWorked,
        workedSig: nextSig,
      });

      syncReasoningSmoothingForRun(runId, replaced.events, nextRun?.status === 'running', false);
      if (isRunInSelectedSession(runId)) {
        syncRunEventStream();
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
      const clearedError = Boolean(existing.error || existing.syncNotice);
      let nextWorked = existing.workedBlocks;
      let nextSig = prevSig;
      if (!res.worked_blocks_omitted && Array.isArray(res.worked_blocks)) {
        nextWorked = res.worked_blocks;
        nextSig = workedSignature(nextWorked);
      }
      const sigChanged = nextSig !== prevSig;

      if (!statusChanged && !summaryChanged && !errorChanged && !sidChanged && !filesChanged && !sigChanged && !clearedError && !approvalsChanged) {
        existing.nextSeq = nextSeq;
        existing.eventsRev = nextEventsRev;
        if (res.run) existing.run = res.run;
        return;
      }

      setDetailCacheEntry(runId, {
        run: nextRun,
        events: existing.events,
        seenSeqs: existing.seenSeqs,
        nextSeq,
        eventsRev: nextEventsRev,
        workedBlocks: nextWorked,
        workedSig: nextSig,
      });
      syncReasoningSmoothingForRun(runId, existing.events, nextRun?.status === 'running', false);
      if (isRunInSelectedSession(runId)) {
        syncRunEventStream();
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

    const merged = mergeIncomingRunEvents(
      existing ? existing.events : [],
      existing ? existing.seenSeqs : new Set<number>(),
      incoming,
    );

    const nextWorked = res.worked_blocks_omitted
      ? computeWorkedBlocks(merged.events)
      : (Array.isArray(res.worked_blocks) ? res.worked_blocks : []);
    const nextSig = workedSignature(nextWorked);

    setDetailCacheEntry(runId, {
      run: nextRun,
      events: merged.events,
      seenSeqs: merged.seenSeqs,
      nextSeq,
      eventsRev: nextEventsRev,
      workedBlocks: nextWorked,
      workedSig: nextSig,
    });

    const onlyReasoningIncoming = incoming.length > 0 && incoming.every((ev) => (
      !ev.agent_id
      && (ev.kind === 'reasoning' || ev.title === 'Reasoning')
      && (ev.raw_type === 'item.delta' || ev.raw_type === 'item.updated')
    ));
    const clearedNoticeOrError = Boolean(existing?.error || existing?.syncNotice);
    const allowFastSkip = canFastSkipReasoningRender({
      hasExisting: Boolean(existing),
      hadNoticeOrError: clearedNoticeOrError,
      onlyReasoningIncoming,
      approvalsChanged,
      sigUnchanged: nextSig === prevSig,
      statusUnchanged: nextRun?.status === prevStatus,
      isRunning: nextRun?.status === 'running',
      isSelectedSession: isRunInSelectedSession(runId),
    });
    const fastSkipped = syncReasoningSmoothingForRun(runId, merged.events, nextRun?.status === 'running', allowFastSkip);

    const changed = !existing || clearedNoticeOrError || merged.changed || nextSig !== prevSig || nextRun?.status !== prevStatus || approvalsChanged;
    if (changed && isRunInSelectedSession(runId)) {
      syncRunEventStream();
      if (!fastSkipped) {
        scheduleRender();
      }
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
  }

  async function loadRunDetail(runId: string, forceFull = false): Promise<void> {
    if (!runId || detailInFlight.has(runId)) return;
    if (!forceFull && hasHealthyDetailStream(runId)) return;
    const startVersion = detailPayloadVersion.get(runId) ?? 0;
    detailInFlight.add(runId);
    try {
      const existing = forceFull ? undefined : state.detailCache.get(runId);
      const afterSeq = existing ? existing.nextSeq : 0;
      const res = await fetchRunDetail(runId, afterSeq, afterSeq > 0 ? existing?.eventsRev : undefined);
      if ((detailPayloadVersion.get(runId) ?? 0) !== startVersion) return;
      applyRunDetailPayload(runId, res, !forceFull);
    } catch (err) {
      const decision = classifyDetailFetchFailure({
        runIsRunning: isRunCurrentlyRunning(runId),
        streamActive: isRunStreamActive(runId),
        versionChanged: (detailPayloadVersion.get(runId) ?? 0) !== startVersion,
        consecutiveFailures: detailConsecutiveFailures.get(runId) ?? 0,
        error: err,
      });
      if (decision.action === 'ignore') return;
      detailConsecutiveFailures.set(runId, decision.nextFailures);
      if (decision.action === 'retry-silent') return;
      const existing = state.detailCache.get(runId);
      setDetailCacheEntry(runId, {
        events: existing?.events || [],
        seenSeqs: existing?.seenSeqs || new Set<number>(),
        nextSeq: existing?.nextSeq || 0,
        eventsRev: existing?.eventsRev,
        workedBlocks: existing?.workedBlocks || [],
        workedSig: existing?.workedSig || '',
        run: existing?.run,
        ...(decision.action === 'sync-notice' ? { syncNotice: 'retrying' } : { error: decision.message }),
      });
      if (isRunInSelectedSession(runId)) scheduleRender();
    } finally {
      detailInFlight.delete(runId);
      if (isRunInSelectedSession(runId)) {
        syncRunEventStream();
        scheduleStreamPoll();
        syncLiveTicker();
      }
    }
  }

  async function applyConfigPatch(
    patch: ConfigPatch,
    successNoteKey: 'saved' | 'switchedNextCall' = 'saved'
  ): Promise<void> {
    const seq = ++configPatchSeq;
    const prevDoctor = state.doctor;
    const networkAccess = patch.sandbox_network_access;
    const mergedEngineEnabled = patch.engine_enabled !== undefined
      ? ({ codex: true, dsh: true, ...(state.doctor?.defaults?.engine_enabled || {}), ...patch.engine_enabled } as Record<BackendId, boolean>)
      : undefined;
    if (state.doctor?.defaults) {
      state.doctor = {
        ...state.doctor,
        defaults: {
          ...state.doctor.defaults,
          ...(patch.default_backend !== undefined ? { backend: patch.default_backend } : {}),
          ...(patch.default_gateway_id !== undefined ? { gateway_id: patch.default_gateway_id } : {}),
          ...(patch.default_model !== undefined ? { model: patch.default_model } : {}),
          ...(patch.default_sandbox !== undefined ? { sandbox: patch.default_sandbox } : {}),
          ...(patch.timeout_seconds !== undefined ? { timeout_seconds: patch.timeout_seconds } : {}),
          ...(patch.auto_update_engines !== undefined ? { auto_update_engines: patch.auto_update_engines } : {}),
          ...(networkAccess !== undefined ? { sandbox_network_access: networkAccess } : {}),
          ...(patch.mcp_auto_approve !== undefined ? { mcp_auto_approve: patch.mcp_auto_approve } : {}),
          ...(patch.dsh_session_mode !== undefined ? { dsh_session_mode: patch.dsh_session_mode } : {}),
          ...(patch.browser_policy !== undefined ? { browser_policy: patch.browser_policy } : {}),
          ...(patch.subagent_policy !== undefined ? { subagent_policy: patch.subagent_policy } : {}),
          ...(patch.worktree_policy !== undefined ? { worktree_policy: patch.worktree_policy } : {}),
          ...(patch.verification_policy !== undefined ? { verification_policy: patch.verification_policy } : {}),
          ...(patch.max_nesting_depth !== undefined ? { max_nesting_depth: patch.max_nesting_depth } : {}),
          ...(patch.dsh_approval_policy !== undefined ? { dsh_approval_policy: patch.dsh_approval_policy } : {}),
          ...(patch.browser_path !== undefined ? { browser_path: patch.browser_path } : {}),
          ...(mergedEngineEnabled !== undefined ? { engine_enabled: mergedEngineEnabled } : {}),
        },
      };
    }
    state.configSaving = true;
    state.configNoteKey = '';
    state.configNoteRaw = '';
    state.configNoteErr = false;
    render(true);
    try {
      const res = await updateConfigApi(patch);
      if (seq !== configPatchSeq) return;
      if (!res || !res.ok) {
        if (prevDoctor) state.doctor = prevDoctor;
        state.configNoteKey = '';
        state.configNoteRaw = res?.message || res?.error || 'Config update failed';
        state.configNoteErr = true;
      } else {
        doctorSeq += 1;
        state.doctorLoading = false;
        if (res.doctor) {
          const doctorNetworkAccess = res.doctor.defaults?.sandbox_network_access ?? networkAccess;
          state.doctor = doctorNetworkAccess !== undefined
            ? {
                ...res.doctor,
                defaults: {
                  ...res.doctor.defaults,
                  sandbox_network_access: doctorNetworkAccess,
                },
              }
            : res.doctor;
          state.doctorError = '';
        } else if (res.config && state.doctor?.defaults) {
          const syncedEngineEnabled = res.config.engine_enabled
            ? ({ codex: true, dsh: true, ...res.config.engine_enabled } as Record<BackendId, boolean>)
            : state.doctor.defaults.engine_enabled;
          const configNetworkAccess = res.config.sandbox_network_access ?? networkAccess;
          state.doctor = {
            ...state.doctor,
            defaults: {
              ...state.doctor.defaults,
              backend: res.config.default_backend,
              gateway_id: res.config.default_gateway_id || state.doctor.defaults.gateway_id,
              model: res.config.default_model,
              sandbox: res.config.default_sandbox,
              timeout_seconds: res.config.timeout_seconds,
              auto_update_engines: res.config.auto_update_engines,
              sandbox_network_access: configNetworkAccess,
              mcp_auto_approve: res.config.mcp_auto_approve ?? state.doctor.defaults.mcp_auto_approve,
              engine_enabled: syncedEngineEnabled,
              dsh_session_mode: res.config.dsh_session_mode ?? state.doctor.defaults.dsh_session_mode,
              browser_policy: res.config.browser_policy ?? state.doctor.defaults.browser_policy,
              subagent_policy: res.config.subagent_policy ?? state.doctor.defaults.subagent_policy,
              worktree_policy: res.config.worktree_policy ?? state.doctor.defaults.worktree_policy,
              verification_policy: res.config.verification_policy ?? state.doctor.defaults.verification_policy,
              max_nesting_depth: res.config.max_nesting_depth ?? state.doctor.defaults.max_nesting_depth,
              dsh_approval_policy: res.config.dsh_approval_policy ?? state.doctor.defaults.dsh_approval_policy,
              browser_path: res.config.browser_path ?? state.doctor.defaults.browser_path,
            },
          };
        }
        const overviewNetworkAccess = res.config?.sandbox_network_access ?? networkAccess;
        if (state.enginesOverview && (mergedEngineEnabled || res.config?.dsh_session_mode || overviewNetworkAccess !== undefined)) {
          state.enginesOverview = {
            ...state.enginesOverview,
            ...(mergedEngineEnabled ? { engine_enabled: mergedEngineEnabled } : {}),
            ...(res.config?.dsh_session_mode ? { dsh_session_mode: res.config.dsh_session_mode } : {}),
            ...(overviewNetworkAccess !== undefined ? { sandbox_network_access: overviewNetworkAccess } : {}),
          };
          void loadEnginesOverview().then(() => render());
        }
        if (patch.verification_policy !== undefined) {
          void loadResponsibilities().then(() => render());
        }
        if (state.activeTab === 'stats') void loadContextBudget().then(() => render());
        else state.contextBudget = null;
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
      if (seq !== configPatchSeq) return;
      if (prevDoctor) state.doctor = prevDoctor;
      state.configNoteKey = '';
      state.configNoteRaw = err instanceof Error ? err.message : String(err);
      state.configNoteErr = true;
    } finally {
      if (seq === configPatchSeq) {
        state.configSaving = false;
        render(true);
      }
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
    state.followupImages = [];
    state.quickMenu = '';
  }

  function selectRun(runId: string, stickToBottom = false): void {
    if (!runId) return;
    state.directComposerOpen = false;
    state.detailMode = 'run';
    state.dshProviderDraft = null;
    state.dshPoolDraft = null;
    const sess = state.sessions.find((s) =>
      s.latest_run_id === runId || (s.runs || []).some((r) => r.run_id === runId)
    );
    const targetId = sess?.latest_run_id || runId;
    const prevSess = findSelectedSession(state);
    const sameSession = Boolean(sess && prevSess && sess.session_key === prevSess.session_key);
    const changed = state.selectedRunId !== targetId;
    state.mobilePane = 'detail';
    setSelectedRunId(targetId);
    state.stickToBottom = stickToBottom || isSelectedRunRunning();
    state.hasNewBelow = false;
    if (!sameSession) {
      state.reviewDrawerOpen = false;
      state.reviewFilter = '';
    }
    state.cancelConfirmRunId = '';
    resetFollowup();
    syncLiveTicker();
    render();
    if (isRunDetailVisible() && !document.hidden) {
      syncRunEventStream();
      syncBrowserEventStream();
      syncBrowserPoll();
      if (!changed) void refreshBrowserSessions(targetId);
    }
    void processFollowupQueue();
    if ((changed && !hasHealthyDetailStream(targetId)) || !state.detailCache.has(targetId) || sess?.runs.some(needsTurnDetail)) {
      void loadSessionDetails(targetId, !state.detailCache.has(targetId));
    } else {
      syncRunEventStream();
      scheduleStreamPoll();
      void loadRunFilesIfNeeded(targetId);
    }
  }

  function toggleFullView(): void {
    state.fullView = !state.fullView;
    writeStorage('agyHub.fullView', state.fullView ? '1' : '0');
    render();
    if (isRunDetailVisible() && !document.hidden) {
      syncRunEventStream();
      syncBrowserEventStream();
      syncBrowserPoll();
      scheduleStreamPoll();
      if (state.selectedRunId) {
        const sess = findSelectedSession(state);
        const primary = state.detailCache.get(state.selectedRunId);
        if (!primary || Boolean(primary.error) || sess?.runs.some(needsTurnDetail)) {
          void loadSessionDetails(state.selectedRunId, !primary || Boolean(primary.error));
        }
        void refreshBrowserSessions(state.selectedRunId);
      }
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
    const mergedNote = matched.map((m) => m.note).filter((s) => s.trim()).join('\n\n');
    if (mergedNote) {
      state.followupDraft = state.followupDraft.trim()
        ? `${mergedNote}\n\n${state.followupDraft}`
        : mergedNote;
    }
    for (const m of matched) {
      if (Array.isArray(m.images)) {
        state.followupImages ??= [];
        for (const img of m.images) {
          if (state.followupImages.length >= MAX_CLIENT_IMAGES) break;
          if (state.followupImages.some((cur) => cur.path === img.path)) continue;
          state.followupImages.push({
            id: img.id || img.path,
            path: img.path,
            name: img.name || img.path.split(/[\\/]/).pop() || 'image',
            mime: img.mime || 'image/png',
            bytes: img.bytes || 0,
            previewUrl: img.previewUrl || '',
          });
        }
      }
    }
    state.followupNote = t('queueRestored');
    state.followupNoteErr = true;
  }

  function followupBrowserSessionId(targetRunId: string): string | undefined {
    if (!targetRunId) return undefined;
    const preserved = Object.values(state.browserSessions || {}).find(
      (s) => s.run_id === targetRunId && s.mode !== 'agent',
    );
    if (preserved?.session_id) return preserved.session_id;
    const active = resolveActiveSessionBrowser(state);
    return active?.session.run_id === targetRunId ? active.session.session_id : undefined;
  }

  /** `dsh_pool_id` is emitted by the sidecar but not declared on the web record types. */
  function getRunDshPoolId(run: HistoryRecord | SessionTurnNode | undefined): string {
    if (!run) return '';
    const raw = (run as { dsh_pool_id?: unknown }).dsh_pool_id;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  /**
   * Follow-ups for a DSH pool run must route back through the pool.
   *
   * `run.model` on a pooled run is the concrete member's upstream model, and the sidecar's
   * `followup()` rebuilds `pool:<id>` from `run.dsh_pool_id` while letting an explicit
   * `fields.model` win over the pool's `model_alias`. Echoing the member model back would
   * therefore pin the request off-pool, so only honour a selection the user actually
   * changed (anything else is left out and the sidecar reconstructs the pool route).
   */
  function resolveFollowupModelPayload(
    run: HistoryRecord | SessionTurnNode | undefined,
    selected: string,
  ): string | undefined {
    const picked = (selected || '').trim();
    if (!picked) return undefined;
    const poolId = getRunDshPoolId(run);
    if (!poolId) return picked;
    const poolAlias = (state.dshPools || []).find((p) => p.id === poolId)?.model_alias?.trim() || '';
    const runModel = (run?.model || '').trim();
    if (picked === runModel || (poolAlias && picked === poolAlias)) return undefined;
    return picked;
  }

  async function processFollowupQueue(): Promise<void> {
    if (state.followupQueue.length === 0 || state.sessions.length === 0) return;

    const groups = new Map<string, { sess: SessionTreeNode; items: QueuedFollowup[] }>();
    for (const item of state.followupQueue) {
      // Steering owns this item until its API call settles; never dispatch it
      // through the normal follow-up path in the meantime.
      if (isQueueItemSteerLocked(item, steeringQueueItems, steeredQueueItems)) continue;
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

    for (const [dispatchKey, { sess, items: grouped }] of groups) {
      if (queueDispatching.has(dispatchKey)) continue;
      // Re-check liveness per group: an earlier group's await may have let a
      // steer start or another processFollowupQueue() remove these items.
      const currentMatched = filterQueueItemsStillQueued(
        grouped, state.followupQueue, steeringQueueItems, steeredQueueItems,
      );
      if (currentMatched.length === 0) continue;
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
          restoreQueuedItemsToDraft(currentMatched);
          render(true);
        }
        continue;
      }

      const {
        batch: selectedBatch,
        mergedNote,
        mergedImagePaths,
        model,
        effort,
        sandbox,
      } = selectFollowupQueueBatch(currentMatched, MAX_CLIENT_IMAGES);

      // A steer may have claimed a batch item between grouping and dispatch;
      // never include it (or any previously steered/removed item) in this request.
      const batch = filterQueueItemsStillQueued(
        selectedBatch, state.followupQueue, steeringQueueItems, steeredQueueItems,
      );
      if (batch.length === 0 || batch.length !== selectedBatch.length) continue;

      queueDispatching.add(dispatchKey);
      let restoredDraft = false;
      try {
        const browserSessionId = followupBrowserSessionId(latest.run_id);
        // Another processFollowupQueue() may have removed these items while we
        // awaited an earlier group; re-check immediately before sending.
        const dispatchBatch = filterQueueItemsStillQueued(
          batch, state.followupQueue, steeringQueueItems, steeredQueueItems,
        );
        if (dispatchBatch.length === 0 || dispatchBatch.length !== batch.length) continue;
        const res = await sendFollowupApi({
          action: 'resume',
          run_id: latest.run_id,
          note: mergedNote || (mergedImagePaths.length > 0 ? 'Please inspect the attached image(s).' : ''),
          model: resolveFollowupModelPayload(latest, model),
          reasoning_effort: effort || undefined,
          sandbox: sandbox || undefined,
          ...(browserSessionId ? { browser_session_id: browserSessionId } : {}),
          ...(mergedImagePaths.length > 0 ? { images: mergedImagePaths } : {}),
          lang: state.lang,
        });
        if (!res.ok || !res.started || !res.run_id) {
          throw new Error(res.message || res.error || t('followupFailed'));
        }
        const removeSet = new Set(dispatchBatch);
        state.followupQueue = state.followupQueue.filter((item) => !removeSet.has(item));
        persistFollowupQueue();
        await loadRuns(false, true);
        if (isCurrentSelected()) {
          const savedDraft = state.followupDraft;
          const savedModel = state.followupModel;
          const savedEffort = state.followupEffort;
          const savedSandbox = state.followupSandbox;
          const savedImages = state.followupImages;
          selectRun(res.run_id, true);
          state.followupDraft = savedDraft;
          state.followupModel = savedModel;
          state.followupEffort = savedEffort;
          state.followupSandbox = savedSandbox;
          state.followupImages = savedImages;
          state.followupNote = t('followupSent');
          state.followupNoteErr = false;
        }
      } catch {
        if (isCurrentSelected()) {
          restoreQueuedItemsToDraft(batch);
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
    if ((state.followupImages || []).some((img) => Boolean(img.uploading))) {
      state.followupNote = t('imageUploading');
      state.followupNoteErr = true;
      render(true);
      return;
    }
    const readyAtts = (state.followupImages || []).filter((img) => !img.uploading && !img.error && Boolean(img.path));
    const readyImagePaths = collectReadyImagePaths(state.followupImages);
    if (run.status === 'running') {
      if (!note.trim() && readyAtts.length === 0) return;
      const sess = findSelectedSession(state);
      state.followupQueue.push({
        sessionKey: sess?.session_key || run.run_id,
        runId: run.run_id,
        note,
        model: state.followupModel,
        effort: state.followupEffort,
        sandbox: state.followupSandbox,
        ...(readyAtts.length > 0 ? { images: readyAtts } : {}),
        queuedAt: new Date().toISOString(),
      });
      const persistedOk = persistFollowupQueue();
      state.followupDraft = '';
      state.followupImages = [];
      const inp = getElById('followup-input') as HTMLTextAreaElement | null;
      if (inp) inp.value = '';
      state.followupNote = persistedOk ? t('queuedNote') : `${t('queuedNote')} (storage full — keep tab open)`;
      state.followupNoteErr = !persistedOk;
      state.quickMenu = '';
      render(true);
      return;
    }
    const effectiveNote = note.trim() ? note : (readyImagePaths.length > 0 ? 'Please inspect the attached image(s).' : undefined);
    state.followupSending = true;
    state.followupNote = '';
    state.followupNoteErr = false;
    state.quickMenu = '';
    render(true);
    try {
      const browserSessionId = followupBrowserSessionId(run.run_id);
      const res = await sendFollowupApi({
        action: run.session_id ? action : 'retry',
        run_id: run.run_id,
        note: effectiveNote,
        model: resolveFollowupModelPayload(run, state.followupModel),
        reasoning_effort: state.followupEffort || undefined,
        sandbox: state.followupSandbox || undefined,
        ...(browserSessionId ? { browser_session_id: browserSessionId } : {}),
        ...(readyImagePaths.length > 0 ? { images: readyImagePaths } : {}),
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

  function beginTemplateRename(templateId: string): void {
    const tpl = (state.responsibilities?.custom_templates || []).find((item) => item.id === templateId);
    if (!tpl) return;
    const alreadyOpen = state.respTemplateRenamingId === templateId && !state.respTemplateCreating;
    if (!alreadyOpen) {
      state.respSchemeNameDraft = tpl.name;
      state.respTemplateRenamingId = templateId;
      state.respTemplateCreating = false;
      state.openHubMenu = '';
      render(true);
    }
    requestAnimationFrame(() => {
      const inp = getElById('scheme-name-input') as HTMLInputElement | null;
      if (inp) {
        inp.focus();
        inp.select();
      }
    });
  }

  let lastSchemePillClickId = '';
  let lastSchemePillClickAt = 0;

  if (typeof root.addEventListener === 'function') {
    root.addEventListener('click', async (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;

      if (state.openHubMenu && !target.closest('.hub-popover-wrap')) {
        syncEditingRuleDraftFromDom();
        state.openHubMenu = '';
        render(true);
      }
      if (state.scopePopover && !target.closest('.scope-bind-wrap')) {
        state.scopePopover = null;
        render(true);
      }

      const tabBtn = target.closest('[data-tab]') as HTMLElement | null;
      if (tabBtn && tabBtn.dataset.tab) {
        const nextTab = tabBtn.dataset.tab as ActiveTab;
        if ((ACTIVE_TABS as readonly string[]).includes(nextTab)) {
          state.activeTab = nextTab;
          state.mobilePane = 'master';
          state.detailMode = 'run';
          state.dshProviderDraft = null;
          state.dshPoolDraft = null;
          state.directComposerOpen = false;
          state.openHubMenu = '';
          state.scopePopover = null;
          writeStorage('agyHub.tab', nextTab);
          render(true);
          if (nextTab === 'stats') {
            const needQuota = Boolean((state.doctor?.backends?.codex?.authenticated || (state.codexAccounts?.length ?? 0) > 0) && (!state.quota || state.quota.logged_in === false));
            void loadTabStats(needQuota).then(() => render());
          } else if (nextTab === 'engines') {
            void Promise.all([loadEnginesOverview(), loadGateways(), loadCodexAccounts(false), loadDshPools()]).then(() => render());
          } else if (nextTab === 'config' && !state.responsibilities) {
            void loadResponsibilities().then(() => render(true));
          }
        }
        return;
      }

      if (target.closest('[data-action="goto-engines"]')) {
        state.activeTab = 'engines';
        state.mobilePane = 'master';
        state.detailMode = 'run';
        state.dshProviderDraft = null;
        state.dshPoolDraft = null;
        state.openHubMenu = '';
        writeStorage('agyHub.tab', 'engines');
        render(true);
        void Promise.all([loadEnginesOverview(), loadGateways()]).then(() => render());
        return;
      }

      if (target.closest('[data-action="repair-windows-acl"]')) {
        const btn = target.closest('[data-action="repair-windows-acl"]') as HTMLElement | null;
        const path = btn?.dataset.path || state.workspaceUris[0] || '';
        if (!path) return;
        state.configNoteKey = '';
        state.configNoteRaw = '';
        state.configNoteErr = false;
        render(true);
        void repairWindowsWorkspaceAclApi(path)
          .then(async (res) => {
            if (!res?.ok) throw new Error(res?.message || res?.error || 'Repair failed');
            state.configNoteRaw = res.message || t('saved');
            state.configNoteErr = false;
            await loadDoctor(true);
          })
          .catch((err) => {
            state.configNoteRaw = err instanceof Error ? err.message : String(err);
            state.configNoteErr = true;
          })
          .finally(() => {
            render(true);
          });
        return;
      }

      if (target.closest('[data-action="toggle-strip-issues"]')) {
        state.stripIssuesOpen = !state.stripIssuesOpen;
        render(true);
        return;
      }

      if (target.closest('[data-action="goto-config"]')) {
        state.activeTab = 'config';
        state.mobilePane = 'master';
        state.detailMode = 'run';
        state.dshProviderDraft = null;
        state.dshPoolDraft = null;
        writeStorage('agyHub.tab', 'config');
        render(true);
        if (!state.responsibilities) {
          void loadResponsibilities().then(() => render(true));
        }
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
          if (state.selectedRunId && isRunDetailVisible()) {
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

      if (target.closest('[data-rt-banner-goto="engines"]') && !target.closest('button, a')) {
        state.activeTab = 'engines';
        state.mobilePane = 'master';
        state.detailMode = 'run';
        state.dshProviderDraft = null;
        state.dshPoolDraft = null;
        state.openHubMenu = '';
        writeStorage('agyHub.tab', 'engines');
        render(true);
        void Promise.all([loadEnginesOverview(), loadGateways(), loadCodexAccounts(false)]).then(() => render());
        return;
      }

      const openScopeBtn = target.closest('[data-action="open-scope-popover"]') as HTMLElement | null;
      if (openScopeBtn) {
        const kind = (openScopeBtn.dataset.scopeKind === 'priority' ? 'priority' : 'template') as 'template' | 'priority';
        const scopeType = (openScopeBtn.dataset.scopeType === 'workspace' ? 'workspace' : 'session') as ScopeType;
        const key = openScopeBtn.dataset.scopeKey || '';
        const title = openScopeBtn.dataset.scopeTitle || '';
        const anchorId = openScopeBtn.dataset.scopeAnchor || '';
        const workspaceKey = openScopeBtn.dataset.scopeWorkspaceKey || '';
        if (state.scopePopover?.anchorId === anchorId && state.scopePopover?.kind === kind) {
          state.scopePopover = null;
        } else if (key && anchorId) {
          state.scopePopover = { kind, scopeType, key, title, anchorId, workspaceKey };
        }
        render(true);
        return;
      }

      const bindTplBtn = target.closest('[data-action="scope-bind-template"]') as HTMLElement | null;
      if (bindTplBtn) {
        const scopeType = (bindTplBtn.dataset.scopeType === 'workspace' ? 'workspace' : 'session') as ScopeType;
        const key = bindTplBtn.dataset.scopeKey || '';
        const label = bindTplBtn.dataset.scopeLabel || '';
        const workspaceKey = bindTplBtn.dataset.scopeWorkspaceKey || '';
        const templateId = bindTplBtn.dataset.templateId ?? '';
        if (key) {
          state.scopeSavingKey = `${scopeType}:${key}`;
          state.scopePopover = null;
          render(true);
          void bindScopeApi({
            scope_type: scopeType,
            key,
            template_id: templateId || null,
            ...(workspaceKey ? { workspace_key: workspaceKey } : {}),
            ...(label ? { label } : {}),
          })
            .then((res) => {
              if (res?.ok && res.scopes) state.scopes = res.scopes;
              if (res?.ok && Array.isArray(res.templates)) state.scopeTemplates = res.templates;
            })
            .catch((err) => {
              showRespToast(err instanceof Error ? err.message : String(err), true);
            })
            .finally(() => {
              state.scopeSavingKey = '';
              render(true);
            });
        }
        return;
      }

      const bindPriBtn = target.closest('[data-action="scope-bind-priority"]') as HTMLElement | null;
      if (bindPriBtn) {
        if (bindPriBtn.hasAttribute('disabled') || bindPriBtn.getAttribute('aria-disabled') === 'true') {
          return;
        }
        const scopeType = (bindPriBtn.dataset.scopeType === 'workspace' ? 'workspace' : 'session') as ScopeType;
        const key = bindPriBtn.dataset.scopeKey || '';
        const label = bindPriBtn.dataset.scopeLabel || '';
        const workspaceKey = bindPriBtn.dataset.scopeWorkspaceKey || '';
        const priority = (bindPriBtn.dataset.priority ?? '') as UsagePriority | '';
        if (key) {
          state.scopeSavingKey = `${scopeType}:${key}`;
          state.scopePopover = null;
          render(true);
          void bindScopeApi({
            scope_type: scopeType,
            key,
            usage_priority: priority || null,
            ...(workspaceKey ? { workspace_key: workspaceKey } : {}),
            ...(label ? { label } : {}),
          })
            .then((res) => {
              if (res?.ok && res.scopes) state.scopes = res.scopes;
              if (res?.ok && Array.isArray(res.templates)) state.scopeTemplates = res.templates;
            })
            .catch((err) => {
              showRespToast(err instanceof Error ? err.message : String(err), true);
            })
            .finally(() => {
              state.scopeSavingKey = '';
              render(true);
            });
        }
        return;
      }

      const bindVerifyBtn = target.closest('[data-action="scope-bind-verification"]') as HTMLElement | null;
      if (bindVerifyBtn) {
        if (bindVerifyBtn.hasAttribute('disabled') || bindVerifyBtn.getAttribute('aria-disabled') === 'true') {
          return;
        }
        const scopeType = (bindVerifyBtn.dataset.scopeType === 'workspace' ? 'workspace' : 'session') as ScopeType;
        const key = bindVerifyBtn.dataset.scopeKey || '';
        const label = bindVerifyBtn.dataset.scopeLabel || '';
        const workspaceKey = bindVerifyBtn.dataset.scopeWorkspaceKey || '';
        const policy = (bindVerifyBtn.dataset.verificationPolicy ?? '') as VerificationPolicy | '';
        if (key) {
          state.scopeSavingKey = `${scopeType}:${key}`;
          state.scopePopover = null;
          render(true);
          void bindScopeApi({
            scope_type: scopeType,
            key,
            verification_policy: policy || null,
            ...(workspaceKey ? { workspace_key: workspaceKey } : {}),
            ...(label ? { label } : {}),
          })
            .then((res) => {
              if (res?.ok && res.scopes) state.scopes = res.scopes;
              if (res?.ok && Array.isArray(res.templates)) state.scopeTemplates = res.templates;
            })
            .catch((err) => {
              showRespToast(err instanceof Error ? err.message : String(err), true);
            })
            .finally(() => {
              state.scopeSavingKey = '';
              render(true);
            });
        }
        return;
      }

      const bindWorktreeBtn = target.closest('[data-action="scope-bind-worktree"]') as HTMLElement | null;
      if (bindWorktreeBtn) {
        if (bindWorktreeBtn.hasAttribute('disabled') || bindWorktreeBtn.getAttribute('aria-disabled') === 'true') {
          return;
        }
        const scopeType = (bindWorktreeBtn.dataset.scopeType === 'workspace' ? 'workspace' : 'session') as ScopeType;
        const key = bindWorktreeBtn.dataset.scopeKey || '';
        const label = bindWorktreeBtn.dataset.scopeLabel || '';
        const workspaceKey = bindWorktreeBtn.dataset.scopeWorkspaceKey || '';
        const policy = (bindWorktreeBtn.dataset.worktreePolicy ?? '') as WorktreePolicy | '';
        if (key) {
          state.scopeSavingKey = `${scopeType}:${key}`;
          state.scopePopover = null;
          render(true);
          void bindScopeApi({
            scope_type: scopeType,
            key,
            worktree_policy: policy || null,
            ...(workspaceKey ? { workspace_key: workspaceKey } : {}),
            ...(label ? { label } : {}),
          })
            .then((res) => {
              if (res?.ok && res.scopes) state.scopes = res.scopes;
              if (res?.ok && Array.isArray(res.templates)) state.scopeTemplates = res.templates;
            })
            .catch((err) => {
              showRespToast(err instanceof Error ? err.message : String(err), true);
            })
            .finally(() => {
              state.scopeSavingKey = '';
              render(true);
            });
        }
        return;
      }

      const selectQuotaAcctBtn = target.closest('[data-action="select-quota-account"]') as HTMLElement | null;
      if (selectQuotaAcctBtn) {
        const aid = selectQuotaAcctBtn.dataset.accountId || '';
        if (aid && aid !== state.selectedQuotaAccountId) {
          state.selectedQuotaAccountId = aid;
          render();
          void loadQuota(true);
        }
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

      const toggleInteractiveBtn = target.closest('[data-action="toggle-browser-interactive"]') as HTMLElement | null;
      if (toggleInteractiveBtn) {
        const cardKey = toggleInteractiveBtn.dataset.browserCardKey || '';
        if (cardKey) {
          if (!state.browserInteractiveKeys) state.browserInteractiveKeys = new Set<string>();
          if (state.browserInteractiveKeys.has(cardKey)) state.browserInteractiveKeys.delete(cardKey);
          else {
            state.browserInteractiveKeys.add(cardKey);
            state.browserCardCollapsed?.delete(cardKey);
          }
          render(true);
        }
        return;
      }

      const browserStopBtn = target.closest('[data-action="browser-takeover-stop"]') as HTMLElement | null;
      if (browserStopBtn) {
        const sid = browserStopBtn.dataset.browserSessionId || '';
        const cardKey = browserStopBtn.dataset.browserCardKey || '';
        if (sid) {
          if (cardKey) {
            if (!state.browserInteractiveKeys) state.browserInteractiveKeys = new Set<string>();
            state.browserInteractiveKeys.add(cardKey);
          }
          void sendBrowserTakeoverApi(sid, 'stop').then((res) => {
            if (applyBrowserHttpSession(sid, res?.session)) render(true);
          }).catch(() => {});
        }
        return;
      }

      const browserResumeBtn = target.closest('[data-action="browser-takeover-resume"]') as HTMLElement | null;
      if (browserResumeBtn) {
        const sid = browserResumeBtn.dataset.browserSessionId || '';
        if (sid) {
          void sendBrowserTakeoverApi(sid, 'resume').then((res) => {
            if (applyBrowserHttpSession(sid, res?.session)) render(true);
          }).catch(() => {});
        }
        return;
      }

      const browserNavBtn = target.closest('[data-action="browser-nav"]') as HTMLElement | null;
      if (browserNavBtn) {
        const sid = browserNavBtn.dataset.browserSessionId || '';
        const navAction = browserNavBtn.dataset.navAction as 'back' | 'forward' | 'reload' | undefined;
        if (sid && navAction) {
          void sendBrowserNavigateApi(sid, { action: navAction }).then((res) => {
            if (applyBrowserHttpSession(sid, res?.session)) {
              if (state.browserUrlDrafts) delete state.browserUrlDrafts[sid];
              render(true);
            }
          }).catch(() => {});
        }
        return;
      }

      const browserCaptureBtn = target.closest('[data-action="browser-capture-chat"]') as HTMLElement | null;
      if (browserCaptureBtn) {
        const sid = browserCaptureBtn.dataset.browserSessionId || '';
        if (sid) {
          void captureBrowserScreenshotApi(sid).then((res) => {
            if (res?.ok && res.path) {
              state.followupImages ??= [];
              if (state.followupImages.length < MAX_CLIENT_IMAGES && !state.followupImages.some((i) => i.path === res.path)) {
                state.followupImages.push({
                  id: res.path,
                  path: res.path,
                  name: res.name || 'browser.png',
                  mime: res.mime || 'image/png',
                  bytes: res.bytes || 0,
                  previewUrl: '',
                });
              }
              render(true);
            }
          }).catch(() => {});
        }
        return;
      }

      const openExternalUrlBtn = target.closest('[data-action="open-external-url"]') as HTMLElement | null;
      if (openExternalUrlBtn) {
        const rawUrl = openExternalUrlBtn.dataset.url || '';
        if (rawUrl && typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(rawUrl, '_blank', 'noopener,noreferrer');
        }
        return;
      }

      const browserToggleBtn = target.closest('[data-action="toggle-browser-viewport"]') as HTMLElement | null;
      if (browserToggleBtn) {
        const cardKey = browserToggleBtn.dataset.browserCardKey || '';
        if (cardKey) {
          if (!state.browserCardCollapsed) state.browserCardCollapsed = new Set<string>();
          if (state.browserCardCollapsed.has(cardKey)) {
            state.browserCardCollapsed.delete(cardKey);
            alignedBrowserAnchorKey = '';
          } else {
            state.browserCardCollapsed.add(cardKey);
          }
          render(true);
        }
        return;
      }

      const openLbTarget = target.closest('[data-action="open-lightbox"]') as HTMLElement | null;
      if (openLbTarget) {
        ev.preventDefault();
        const src = openLbTarget.dataset.imgSrc || openLbTarget.getAttribute('src') || '';
        if (src) {
          const group = openLbTarget.dataset.imgGroup || '';
          const groupRoot = openLbTarget.closest('[data-run-id], [data-composer-drop], .stream-body') || root || document;
          const allInGroup = group
            ? Array.from(groupRoot.querySelectorAll<HTMLElement>(`[data-action="open-lightbox"][data-img-group="${group.replace(/"/g, '\\"')}"]`))
            : [openLbTarget];
          const items: LightboxItem[] = [];
          let activeIdx = 0;
          for (const node of allInGroup) {
            const nodeSrc = node.dataset.imgSrc || node.getAttribute('src') || '';
            if (!nodeSrc) continue;
            if (node === openLbTarget) activeIdx = items.length;
            items.push({
              src: nodeSrc,
              alt: node.dataset.imgAlt || node.getAttribute('alt') || 'image',
              ...(node.dataset.imgPath ? { path: node.dataset.imgPath } : {}),
              ...(node.dataset.imgMeta ? { meta: node.dataset.imgMeta } : {}),
            });
          }
          if (items.length === 0) {
            items.push({
              src,
              alt: openLbTarget.dataset.imgAlt || openLbTarget.getAttribute('alt') || 'image',
              ...(openLbTarget.dataset.imgPath ? { path: openLbTarget.dataset.imgPath } : {}),
              ...(openLbTarget.dataset.imgMeta ? { meta: openLbTarget.dataset.imgMeta } : {}),
            });
          }
          state.lightbox = { items, index: activeIdx };
          render(true);
        }
        return;
      }

      if (target.closest('.lightbox-close') || (target.dataset?.action === 'close-lightbox' && target.classList?.contains('lightbox-backdrop'))) {
        state.lightbox = undefined;
        render(true);
        return;
      }

      if (target.closest('[data-action="lightbox-prev"]') && state.lightbox && state.lightbox.items.length > 0) {
        const len = state.lightbox.items.length;
        state.lightbox = { ...state.lightbox, index: (state.lightbox.index - 1 + len) % len };
        render(true);
        return;
      }

      if (target.closest('[data-action="lightbox-next"]') && state.lightbox && state.lightbox.items.length > 0) {
        const len = state.lightbox.items.length;
        state.lightbox = { ...state.lightbox, index: (state.lightbox.index + 1) % len };
        render(true);
        return;
      }

      const pickImgBtn = target.closest('[data-action="pick-composer-image"]') as HTMLElement | null;
      if (pickImgBtn) {
        const composer = pickImgBtn.dataset.composer === 'direct' ? 'direct' : 'followup';
        const fileEl = getElById(composer === 'direct' ? 'direct-image-input' : 'followup-image-input') as HTMLInputElement | null;
        fileEl?.click();
        return;
      }

      const removeImgBtn = target.closest('[data-action="remove-composer-image"]') as HTMLElement | null;
      if (removeImgBtn) {
        const composer = removeImgBtn.dataset.composer === 'direct' ? 'direct' : 'followup';
        const imgId = removeImgBtn.dataset.imgId || '';
        if (composer === 'direct') {
          state.directImages = (state.directImages || []).filter((img) => img.id !== imgId);
        } else {
          state.followupImages = (state.followupImages || []).filter((img) => img.id !== imgId);
        }
        render(true);
        return;
      }

      const decideApprovalBtn = target.closest('[data-action="decide-approval"]') as HTMLElement | null;
      if (decideApprovalBtn) {
        const runId = decideApprovalBtn.dataset.runId || '';
        const approvalId = decideApprovalBtn.dataset.approvalId || '';
        const decision = decideApprovalBtn.dataset.decision === 'allowed-once' ? 'allowed-once' : 'rejected';
        if (runId && approvalId && !state.approvalsDecidingIds?.has(approvalId)) {
          if (!state.approvalsDecidingIds) state.approvalsDecidingIds = new Set<string>();
          state.approvalsDecidingIds.add(approvalId);
          render(true);
          void decideApprovalApi({ run_id: runId, approval_id: approvalId, decision })
            .then(async (res) => {
              if (!res?.ok) throw new Error(res?.message || res?.error || 'Decision failed');
              state.pendingApprovals = (state.pendingApprovals || []).filter((ap) => !(ap.run_id === runId && ap.id === approvalId));
              await Promise.all([loadRunDetail(runId, false), loadRuns(false, true)]);
            })
            .catch((err) => {
              state.followupNote = err instanceof Error ? err.message : String(err);
              state.followupNoteErr = true;
            })
            .finally(() => {
              state.approvalsDecidingIds?.delete(approvalId);
              render(true);
            });
        }
        return;
      }

      const promptBubble = target.closest('[data-action="expand-prompt"]') as HTMLElement | null;
      if (promptBubble) {
        const rid = promptBubble.dataset.runId || '';
        if (rid && !state.expandedPrompts.has(rid)) {
          state.expandedPrompts.add(rid);
          render();
          for (const node of Array.from((root ?? document).querySelectorAll<HTMLElement>('[data-action="expand-prompt"]'))) {
            if (node.dataset.runId === rid) {
              node.focus({ preventScroll: true });
              break;
            }
          }
        }
        return;
      }

      const runBtn = target.closest('[data-session-row][data-run-id]') as HTMLElement | null;
      if (runBtn && runBtn.dataset.runId && !runBtn.dataset.action && !target.closest('[data-action]')) {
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
          render(true);
          const seq = ++langSyncSeq;
          void updateConfigApi({ prompt_lang: nextLang })
            .then(() => {
              if (seq !== langSyncSeq) return;
              return Promise.all([loadResponsibilities(), loadScopes()]);
            })
            .then(() => {
              if (state.activeTab === 'stats') void loadContextBudget().then(() => render());
              else state.contextBudget = null;
              if (seq === langSyncSeq) render(true);
            })
            .catch(() => {});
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

      const statsEngBtn = target.closest('[data-stats-engine]') as HTMLElement | null;
      if (statsEngBtn && statsEngBtn.dataset.statsEngine) {
        const nextEng = statsEngBtn.dataset.statsEngine as StatsEngineFilter;
        if (nextEng === 'all' || nextEng === 'codex' || nextEng === 'dsh') {
          state.statsEngine = nextEng;
          writeStorage('agyHub.statsEngine', nextEng);
          render();
          void loadTabStats(!state.quota).then(() => render());
        }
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

      const ctxSandboxBtn = target.closest('[data-action="ctx-sandbox"]') as HTMLElement | null;
      if (ctxSandboxBtn && ctxSandboxBtn.dataset.ctxSandbox) {
        const sb = ctxSandboxBtn.dataset.ctxSandbox as SandboxMode;
        if (sb === 'workspace-write' || sb === 'read-only') {
          state.contextBudgetSandbox = sb;
          if (state.contextBudget && state.contextBudget.sandbox !== sb) {
            state.contextBudget = null;
          }
          render();
          void loadContextBudget().then(() => render());
        }
        return;
      }

      const ctxCardBtn = target.closest('[data-action="toggle-ctx-engine"]') as HTMLElement | null;
      if (ctxCardBtn && ctxCardBtn.dataset.ctxEngine) {
        const eng = ctxCardBtn.dataset.ctxEngine as ContextEngineKey;
        state.contextBudgetExpanded = state.contextBudgetExpanded === eng ? 'none' : eng;
        render(true);
        return;
      }

      if (target.closest('[data-action="jump-latest"]')) {
        state.stickToBottom = true;
        state.hasNewBelow = false;
        render();
        return;
      }

      const loadMoreBtn = target.closest('[data-action="load-more-reasoning"]') as HTMLElement | null;
      if (loadMoreBtn) {
        const key = loadMoreBtn.dataset.reasonKey || '';
        const bodyEl = loadMoreBtn.closest('.work-sub-body') as HTMLElement | null;
        loadMoreReasoningSegments(key, bodyEl, false);
        return;
      }

      const loadAllBtn = target.closest('[data-action="load-all-reasoning"]') as HTMLElement | null;
      if (loadAllBtn) {
        const key = loadAllBtn.dataset.reasonKey || '';
        const bodyEl = loadAllBtn.closest('.work-sub-body') as HTMLElement | null;
        loadMoreReasoningSegments(key, bodyEl, true);
        return;
      }

      const followReasonBtn = target.closest('[data-action="follow-reasoning"]') as HTMLElement | null;
      if (followReasonBtn) {
        const key = followReasonBtn.dataset.reasonKey || '';
        if (key) {
          state.reasoningUnfollowedKeys?.delete(key);
          state.reasoningVisibleCounts?.delete(key);
          render(true);
        }
        return;
      }

      if (target.closest('[data-action="refresh"]')) {
        manualRefreshCount += 1;
        state.doctorLoading = true;
        render();
        const forceDoctor = state.activeTab === 'engines'
          || state.activeTab === 'config'
          || Boolean(target.closest('[data-testid="recheck-btn"]'));
        const forceUpdate = Date.now() - lastManualUpdateForceAt >= UPDATE_MANUAL_FORCE_COOLDOWN_MS;
        const updateRefresh = checkUpdate(forceUpdate);
        const runsRefresh = loadRuns(false, true).then(async () => {
          render();
          if (state.selectedRunId && isRunDetailVisible()) {
            const primary = state.detailCache.get(state.selectedRunId);
            await loadSessionDetails(state.selectedRunId, !primary || Boolean(primary.error));
          }
        });
        const doctorRefresh = loadDoctor(forceDoctor).finally(() => render());
        const enginesRefresh = state.activeTab === 'engines'
          ? refreshGatewayQuotasApi()
              .then(applyUnifiedPoolPayload)
              .catch(() => undefined)
              .then(() => Promise.all([loadEnginesOverview(), loadGateways(), loadDshPools()]))
          : Promise.all([loadEnginesOverview(), loadGateways(), loadDshPools()]);
        void Promise.allSettled([
          updateRefresh,
          runsRefresh,
          doctorRefresh,
          loadResponsibilities(),
          enginesRefresh,
          loadScopes(),
          loadRuntimes(false),
          loadCodexAccounts(state.activeTab === 'engines'),
          state.activeTab === 'stats'
            ? loadTabStats(Boolean(state.doctor?.backends?.codex?.authenticated || (state.codexAccounts?.length ?? 0) > 0), true, true)
            : Promise.resolve(),
        ]).finally(() => {
          manualRefreshCount = Math.max(0, manualRefreshCount - 1);
          if (manualRefreshCount === 0) state.doctorLoading = false;
          render();
        });
        return;
      }

      const menuBtn = target.closest('[data-action="toggle-quick-menu"]') as HTMLElement | null;
      if (menuBtn && menuBtn.dataset.menu) {
        const nextMenu = menuBtn.dataset.menu as AppState['quickMenu'];
        state.quickMenu = state.quickMenu === nextMenu ? '' : nextMenu;
        render(true);
        return;
      }

      const directRouteBtn = target.closest('[data-direct-route]') as HTMLElement | null;
      if (directRouteBtn && directRouteBtn.dataset.directRoute !== undefined) {
        const parts = directRouteBtn.dataset.directRoute.split('|');
        const nextBackend = (parts[0] === 'codex' || parts[0] === 'dsh') ? parts[0] : 'auto';
        const nextGatewayId = nextBackend === 'dsh' ? (parts[1] || '').trim() : '';
        const nextModel = (parts[2] || '').trim();
        state.directBackend = nextBackend;
        state.directGatewayId = nextGatewayId;
        state.directModel = nextModel;
        if (nextModel && !getEffortChoices(nextBackend, nextModel, state).includes(state.directEffort)) {
          state.directEffort = '';
        }
        state.quickMenu = '';
        render(true);
        focusDirectComposerEnd();
        return;
      }

      const directEffortBtn = target.closest('[data-direct-effort]') as HTMLElement | null;
      if (directEffortBtn && directEffortBtn.dataset.directEffort !== undefined) {
        state.directEffort = directEffortBtn.dataset.directEffort;
        state.quickMenu = '';
        render(true);
        focusDirectComposerEnd();
        return;
      }

      const directSandboxBtn = target.closest('[data-direct-sandbox]') as HTMLElement | null;
      if (directSandboxBtn && directSandboxBtn.dataset.directSandbox !== undefined) {
        state.directSandbox = directSandboxBtn.dataset.directSandbox as AppState['directSandbox'];
        state.quickMenu = '';
        render(true);
        focusDirectComposerEnd();
        return;
      }

      const directWsBtn = target.closest('[data-direct-workspace]') as HTMLElement | null;
      if (directWsBtn && directWsBtn.dataset.directWorkspace) {
        state.directCd = directWsBtn.dataset.directWorkspace;
        state.quickMenu = '';
        render(true);
        focusDirectComposerEnd();
        return;
      }

      const followupModelBtn = target.closest('[data-followup-model]') as HTMLElement | null;
      if (followupModelBtn && followupModelBtn.dataset.followupModel !== undefined) {
        const val = followupModelBtn.dataset.followupModel;
        const run = getSelectedRunRecord(state);
        state.followupModel = val && val === (run?.model || '') ? '' : val;
        const model = state.followupModel || run?.model || state.doctor?.defaults?.model || '';
        const backend = ((run?.mode === 'codex' || run?.mode === 'dsh') ? run.mode : state.doctor?.defaults?.backend || 'auto') as BackendSelection;
        if (!getEffortChoices(backend, model, state).includes(state.followupEffort)) {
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

      if (target.closest('[data-testid="auto-update-engines-toggle"]')) {
        const cur = state.doctor?.defaults?.auto_update_engines !== false;
        void applyConfigPatch({ auto_update_engines: !cur });
        return;
      }

      if (target.closest('[data-testid="sandbox-network-access-toggle"]')) {
        const cur = state.doctor?.defaults?.sandbox_network_access !== false;
        void applyConfigPatch({ sandbox_network_access: !cur });
        return;
      }

      const browserPolicyBtn = target.closest('[data-control-browser-policy]') as HTMLElement | null;
      if (browserPolicyBtn && browserPolicyBtn.dataset.controlBrowserPolicy) {
        const pol = browserPolicyBtn.dataset.controlBrowserPolicy as BrowserPolicy;
        if (pol === 'on_demand' || pol === 'always' || pol === 'off') {
          void applyConfigPatch({ browser_policy: pol });
        }
        return;
      }

      const subagentPolicyBtn = target.closest('[data-control-subagent-policy]') as HTMLElement | null;
      if (subagentPolicyBtn && subagentPolicyBtn.dataset.controlSubagentPolicy) {
        const pol = subagentPolicyBtn.dataset.controlSubagentPolicy as SubagentPolicy;
        if (pol === 'auto' || pol === 'always' || pol === 'off') {
          void applyConfigPatch({ subagent_policy: pol });
        }
        return;
      }

      const worktreePolicyBtn = target.closest('[data-control-worktree-policy]') as HTMLElement | null;
      if (worktreePolicyBtn && worktreePolicyBtn.dataset.controlWorktreePolicy) {
        const pol = worktreePolicyBtn.dataset.controlWorktreePolicy as WorktreePolicy;
        if (pol === 'auto' || pol === 'always' || pol === 'off') {
          void applyConfigPatch({ worktree_policy: pol });
        }
        return;
      }

      const mcpApproveBtn = target.closest('[data-control-mcp-auto-approve]') as HTMLElement | null;
      if (mcpApproveBtn && mcpApproveBtn.dataset.controlMcpAutoApprove) {
        const modeVal = mcpApproveBtn.dataset.controlMcpAutoApprove as McpAutoApproveMode;
        if (modeVal === 'safe' || modeVal === 'readonly' || modeVal === 'off') {
          void applyConfigPatch({ mcp_auto_approve: modeVal });
        }
        return;
      }

      const verifyPolicyBtn = target.closest('[data-control-verification-policy]') as HTMLElement | null;
      if (verifyPolicyBtn && verifyPolicyBtn.dataset.controlVerificationPolicy) {
        const pol = verifyPolicyBtn.dataset.controlVerificationPolicy as VerificationPolicy;
        if (pol === 'minimal' || pol === 'risk_tested' || pol === 'off') {
          void applyConfigPatch({ verification_policy: pol });
        }
        return;
      }

      const depthBtn = target.closest('[data-control-max-nesting-depth]') as HTMLElement | null;
      if (depthBtn && depthBtn.dataset.controlMaxNestingDepth !== undefined) {
        const depth = Number(depthBtn.dataset.controlMaxNestingDepth);
        if (Number.isInteger(depth) && depth >= 0 && depth <= 3) {
          void applyConfigPatch({ max_nesting_depth: depth });
        }
        return;
      }

      const toBtn = target.closest('[data-control-timeout]') as HTMLElement | null;
      if (toBtn && toBtn.dataset.controlTimeout) {
        const sec = Number(toBtn.dataset.controlTimeout);
        if (Number.isFinite(sec) && sec >= 0) {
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
        const sec = inp && inp.value.trim() !== '' ? Number(inp.value) : -1;
        if (Number.isFinite(sec) && sec >= 0) {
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
        void handleCancelRun(btn.dataset.runId || state.selectedRunId);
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

      const steerQueueBtn = target.closest('[data-action="steer-queued-followup"]') as HTMLButtonElement | null;
      if (steerQueueBtn) {
        const idx = Number(steerQueueBtn.dataset.queueIdx);
        const item = state.followupQueue[idx];
        const queueKey = steerQueueBtn.dataset.queueKey;
        if (!canStartQueueSteer(item, queueKey, steeringQueueItems, steeredQueueItems, steerQueueBtn.disabled)) return;
        const targetRunId = steerQueueBtn.dataset.runId || item.runId || getSelectedRunRecord(state)?.run_id || '';
        if (!targetRunId) return;
        const imagePaths = Array.isArray(item.images)
          ? item.images.map((img) => img?.path || '').filter(Boolean)
          : [];
        // Claim the item and disable the button synchronously so a double click
        // or a turn-completion poll cannot dispatch the same message twice.
        steerQueueBtn.disabled = true;
        steeringQueueItems.add(item);
        let resOk = false;
        let definitiveNotRunning = false;
        try {
          const res = await steerRunApi({
            run_id: targetRunId,
            note: item.note,
            ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
          });
          resOk = Boolean(res?.ok);
          if (resOk) {
            steeredQueueItems.add(item);
            const curIdx = state.followupQueue.indexOf(item);
            if (curIdx >= 0) state.followupQueue.splice(curIdx, 1);
            persistFollowupQueue();
            state.followupNote = t('queueSteerOk');
            state.followupNoteErr = false;
            render(true);
          } else {
            definitiveNotRunning = res?.error === 'run_not_running';
            state.followupNote = res?.message || t('queueSteerErr');
            state.followupNoteErr = true;
            render(true);
          }
        } catch (err) {
          // postJson() rejects non-2xx responses, so the definitive 409 code
          // arrives on the thrown error rather than in `res.error`.
          definitiveNotRunning = (err as { code?: unknown } | null)?.code === 'run_not_running';
          state.followupNote = (err instanceof Error ? err.message : '') || t('queueSteerErr');
          state.followupNoteErr = true;
          render(true);
        } finally {
          steeringQueueItems.delete(item);
          steerQueueBtn.disabled = false;
          // A failed steer leaves the item queued. Only auto-dispatch when the
          // message definitively never reached the run; steer_timeout/504 and
          // network failures are ambiguous because injection may have happened.
          if (shouldRedispatchAfterFailedSteer(resOk, definitiveNotRunning, !isSelectedRunRunning())) {
            void processFollowupQueue();
          }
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
        toggleFullView();
        return;
      }

      if (target.closest('[data-action="back-master"]')) {
        state.mobilePane = 'master';
        state.detailMode = 'run';
        state.dshProviderDraft = null;
        state.directComposerOpen = false;
        render();
        return;
      }

      const openDrawerBtn = target.closest('[data-action="open-drawer"]') as HTMLElement | null;
      if (openDrawerBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        state.reviewDrawerOpen = true;
        render();
        const reviewRunId = openDrawerBtn.dataset.runId || getReviewRunRecord(state)?.run_id;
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

      // --- Roles / Responsibilities Handlers (Nested Engine->Model Tree + Dark Popover) ---
      const hubMenuBtn = target.closest('[data-action="toggle-hub-menu"]') as HTMLElement | null;
      if (hubMenuBtn && hubMenuBtn.dataset.menu) {
        syncEditingRuleDraftFromDom();
        const nextMenu = hubMenuBtn.dataset.menu;
        state.openHubMenu = state.openHubMenu === nextMenu ? '' : nextMenu;
        render(true);
        return;
      }

      const hubMoveBtn = target.closest('[data-action="hub-move-target"]') as HTMLElement | null;
      if (hubMoveBtn && hubMoveBtn.dataset.ruleId && state.responsibilities) {
        const rid = hubMoveBtn.dataset.ruleId;
        const targetStr = hubMoveBtn.dataset.target || 'host';
        handleRuleRouteTransfer(rid, targetStr);
        return;
      }

      const editRouteBtn = target.closest('[data-action="edit-rule-route"]') as HTMLElement | null;
      if (editRouteBtn && state.respEditingRule) {
        syncEditingRuleDraftFromDom();
        const targetStr = editRouteBtn.dataset.target || '';
        const nextRouted = decodeRouteTarget(targetStr);
        if (state.respEditingRule.owner === 'worker' && nextRouted.owner === 'worker') {
          if (nextRouted.backend === state.respEditingRule.backend) {
            state.respEditingRule = applyTargetToRule(state.respEditingRule, targetStr);
            if (state.respEditingRule.model && state.respMigration) {
              state.respMigration = {
                ...state.respMigration,
                issues: state.respMigration.issues.filter((it) => it.kind !== 'model'),
              };
            }
            clearResolvedMigrationEffort();
          } else {
            const { nextRule, migration } = planCrossEngineTransfer(state.respEditingRule, targetStr, state);
            state.respEditingRule = applyTargetToRule(nextRule, targetStr);
            state.respMigration = migration;
          }
        }
        state.openHubMenu = '';
        render(true);
        return;
      }

      const editEffortBtn = target.closest('[data-action="edit-rule-effort"]') as HTMLElement | null;
      if (editEffortBtn && state.respEditingRule) {
        syncEditingRuleDraftFromDom();
        state.respEditingRule.reasoning_effort = editEffortBtn.dataset.effort ?? '';
        clearResolvedMigrationEffort();
        render(true);
        return;
      }

      const editSandboxBtn = target.closest('[data-action="edit-rule-sandbox"]') as HTMLElement | null;
      if (editSandboxBtn && state.respEditingRule && editSandboxBtn.dataset.sandbox) {
        syncEditingRuleDraftFromDom();
        state.respEditingRule.sandbox = editSandboxBtn.dataset.sandbox as SandboxMode;
        render(true);
        return;
      }

      const fixEffortBtn = target.closest('[data-action="fix-rule-effort"]') as HTMLElement | null;
      if (fixEffortBtn && state.respEditingRule) {
        syncEditingRuleDraftFromDom();
        state.respEditingRule.reasoning_effort = fixEffortBtn.dataset.effort ?? '';
        clearResolvedMigrationEffort();
        render(true);
        return;
      }

      if (target.closest('[data-action="resp-migration-apply-suggested"]') && state.respEditingRule && state.respMigration) {
        syncEditingRuleDraftFromDom();
        const effortIssue = state.respMigration.issues.find((it) => it.kind === 'effort');
        if (effortIssue && effortIssue.suggestedValue !== undefined) {
          state.respEditingRule.reasoning_effort = effortIssue.suggestedValue;
        }
        clearResolvedMigrationEffort();
        render(true);
        return;
      }

      const toggleGroupBtn = target.closest('[data-action="resp-toggle-group"]') as HTMLElement | null;
      if (toggleGroupBtn && toggleGroupBtn.dataset.groupId && state.responsibilities && !state.respSaving) {
        const gId = toggleGroupBtn.dataset.groupId;
        const wb = resolveWorkbenchState(state);
        const members = wb.viewingRules.filter((r) => r.owner === 'worker' && (r.exclusive_group?.trim() || '') === gId);
        const anyEnabled = members.some((r) => r.enabled);
        const nextEnabled = !anyEnabled;
        if (state.respEditingRule && (state.respEditingRule.exclusive_group?.trim() || '') === gId) {
          state.respEditingRule = { ...state.respEditingRule, enabled: nextEnabled };
        }
        updateDraftRules(wb.viewingRules.map((r) => (
          r.owner === 'worker' && (r.exclusive_group?.trim() || '') === gId
            ? { ...r, enabled: nextEnabled }
            : r
        )));
        return;
      }

      const toggleRuleBtn = target.closest('[data-action="resp-toggle-rule"]') as HTMLElement | null;
      if (toggleRuleBtn && toggleRuleBtn.dataset.ruleId && state.responsibilities && !state.respSaving) {
        const rid = toggleRuleBtn.dataset.ruleId;
        const viewing = resolveWorkbenchState(state).viewingRules;
        const curRule = viewing.find((r) => r.id === rid);
        if (!curRule) return;
        const nextEnabled = !curRule.enabled;
        const nextRules = viewing.map((r) => (r.id === rid ? { ...r, enabled: nextEnabled } : r));
        if (!hasEnabledInLane(nextRules, 'host')) {
          showAgyKeepOneError();
          return;
        }
        if (state.respEditingRule && state.respEditingRule.id === rid) {
          state.respEditingRule = { ...state.respEditingRule, enabled: nextEnabled };
        }
        updateDraftRules(nextRules);
        return;
      }

      const moveInGroupBtn = target.closest('[data-action="resp-move-in-group"]') as HTMLElement | null;
      if (moveInGroupBtn && moveInGroupBtn.dataset.ruleId && state.responsibilities && !state.respSaving) {
        const rid = moveInGroupBtn.dataset.ruleId;
        const delta: -1 | 1 = Number(moveInGroupBtn.dataset.dir) < 0 ? -1 : 1;
        const wb = resolveWorkbenchState(state);
        updateDraftRules(moveRuleInGroup(wb.viewingRules, rid, delta));
        return;
      }

      const addBackupBtn = target.closest('[data-action="resp-add-backup"]') as HTMLElement | null;
      if (addBackupBtn && addBackupBtn.dataset.groupId && state.responsibilities && !state.respSaving) {
        const gId = addBackupBtn.dataset.groupId;
        const wb = resolveWorkbenchState(state);
        const draft = buildRoleEditDraft(wb.viewingRules, `group:${gId}`);
        if (!draft) return;
        const hasCodex = draft.executors.some((ex) => ex.backend === 'codex');
        draft.executors.push({
          id: `${gId}-b-${Date.now().toString(36)}`,
          enabled: true,
          backend: hasCodex ? 'dsh' : 'codex',
          gateway_id: '',
          model: '',
          reasoning_effort: 'high',
        });
        state.respEditingRole = draft;
        state.respEditingRule = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.respQuickAddLane = null;
        state.respQuickAddTarget = '';
        state.openHubMenu = '';
        render(true);
        requestAnimationFrame(() => getElById('resp-role-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
        return;
      }

      const makeGroupBtn = target.closest('[data-action="resp-make-group"]') as HTMLElement | null;
      if (makeGroupBtn && makeGroupBtn.dataset.ruleId && state.responsibilities && !state.respSaving) {
        const rid = makeGroupBtn.dataset.ruleId;
        const wb = resolveWorkbenchState(state);
        const draft = buildRoleEditDraft(wb.viewingRules, `rule:${rid}`);
        if (!draft || draft.owner !== 'worker') return;
        const hasCodex = draft.executors.some((ex) => ex.backend === 'codex');
        draft.executors.push({
          id: `${rid.slice(0, 32)}-b-${Date.now().toString(36)}`,
          enabled: true,
          backend: hasCodex ? 'dsh' : 'codex',
          gateway_id: '',
          model: '',
          reasoning_effort: 'high',
        });
        state.respEditingRole = draft;
        state.respEditingRule = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.respQuickAddLane = null;
        state.respQuickAddTarget = '';
        state.openHubMenu = '';
        render(true);
        requestAnimationFrame(() => getElById('resp-role-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
        return;
      }

      const editUnitBtn = target.closest('[data-action="resp-edit-unit"]') as HTMLElement | null;
      if (editUnitBtn && editUnitBtn.dataset.unitKey && state.responsibilities) {
        const wb = resolveWorkbenchState(state);
        const draft = buildRoleEditDraft(wb.viewingRules, editUnitBtn.dataset.unitKey);
        if (draft) {
          state.respEditingRole = draft;
          state.respEditingRule = null;
          state.respIsNewRule = false;
          state.respMigration = null;
          state.respQuickAddLane = null;
          state.respQuickAddTarget = '';
          state.openHubMenu = '';
          render(true);
          requestAnimationFrame(() => {
            const inp = getElById('resp-role-form')?.querySelector('input[name="name"]') as HTMLInputElement | null;
            inp?.focus();
          });
        }
        return;
      }

      if (target.closest('[data-action="resp-new-role"]') && state.responsibilities && !state.respSaving) {
        const viewing = resolveWorkbenchState(state).viewingRules;
        state.respEditingRole = createNewRoleEditDraft(viewing);
        state.respEditingRule = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.respQuickAddLane = null;
        state.respQuickAddTarget = '';
        state.openHubMenu = '';
        render(true);
        requestAnimationFrame(() => {
          const inp = getElById('resp-role-form')?.querySelector('input[name="name"]') as HTMLInputElement | null;
          inp?.focus();
        });
        return;
      }

      const roleSandboxBtn = target.closest('[data-action="role-edit-sandbox"]') as HTMLElement | null;
      if (roleSandboxBtn && state.respEditingRole && roleSandboxBtn.dataset.sandbox) {
        syncRoleEditorInputsFromDom();
        state.respEditingRole.sandbox = roleSandboxBtn.dataset.sandbox as SandboxMode;
        render(true);
        return;
      }

      const roleBrowserBtn = target.closest('[data-action="role-edit-browser"]') as HTMLElement | null;
      if (roleBrowserBtn && state.respEditingRole && roleBrowserBtn.dataset.val) {
        syncRoleEditorInputsFromDom();
        const val = roleBrowserBtn.dataset.val;
        state.respEditingRole.browser = val === 'on' ? true : val === 'off' ? false : undefined;
        render(true);
        return;
      }

      const roleSubagentBtn = target.closest('[data-action="role-edit-subagent"]') as HTMLElement | null;
      if (roleSubagentBtn && state.respEditingRole && roleSubagentBtn.dataset.val) {
        syncRoleEditorInputsFromDom();
        const val = roleSubagentBtn.dataset.val;
        state.respEditingRole.subagent = val === 'on' ? true : val === 'off' ? false : undefined;
        render(true);
        return;
      }

      const roleVerifyBtn = target.closest('[data-action="role-edit-verify-mode"]') as HTMLElement | null;
      if (roleVerifyBtn && state.respEditingRole && roleVerifyBtn.dataset.val) {
        syncRoleEditorInputsFromDom();
        const val = roleVerifyBtn.dataset.val as RuleVerifyMode;
        state.respEditingRole.verify_mode = val === 'inherit' ? undefined : val;
        render(true);
        return;
      }

      const roleWorkspaceBtn = target.closest('[data-action="role-edit-workspace"]') as HTMLElement | null;
      if (roleWorkspaceBtn && state.respEditingRole && roleWorkspaceBtn.dataset.val) {
        syncRoleEditorInputsFromDom();
        const val = roleWorkspaceBtn.dataset.val as RuleWorkspaceMode;
        state.respEditingRole.workspace = val === 'auto' ? undefined : val;
        render(true);
        return;
      }

      const roleRouteBtn = target.closest('[data-action="role-exec-route"]') as HTMLElement | null;
      if (roleRouteBtn && state.respEditingRole) {
        const execId = roleRouteBtn.dataset.ruleId || '';
        const targetStr = roleRouteBtn.dataset.target || '';
        const decoded = decodeRouteTarget(targetStr);
        if (execId && decoded && decoded.owner === 'worker') {
          syncRoleEditorInputsFromDom();
          state.respEditingRole.executors = state.respEditingRole.executors.map((ex) => {
            if (ex.id !== execId) return ex;
            const nextExec = {
              ...ex,
              backend: decoded.backend,
              gateway_id: decoded.gateway_id,
              model: decoded.model,
            };
            const effortInfo = collectRuleEffortChoices({
              id: nextExec.id,
              name: state.respEditingRole?.name || '',
              enabled: nextExec.enabled,
              priority: 10,
              match_description: '',
              path_globs: [],
              owner: 'worker',
              backend: nextExec.backend,
              gateway_id: nextExec.gateway_id,
              model: nextExec.model,
              sandbox: state.respEditingRole?.sandbox || 'workspace-write',
              reasoning_effort: nextExec.reasoning_effort,
              strict_guard: false,
              notes: '',
            }, state);
            if (effortInfo.currentUnsupported) {
              nextExec.reasoning_effort = effortInfo.suggestedEffort;
            }
            return nextExec;
          });
          state.openHubMenu = '';
          render(true);
        }
        return;
      }

      if (target.closest('[data-action="role-exec-add"]') && state.respEditingRole && state.respEditingRole.owner === 'worker') {
        syncRoleEditorInputsFromDom();
        const hasCodex = state.respEditingRole.executors.some((ex) => ex.backend === 'codex');
        state.respEditingRole.executors = [
          ...state.respEditingRole.executors,
          {
            id: `exec-${Date.now().toString(36)}-${state.respEditingRole.executors.length + 1}`,
            enabled: true,
            backend: hasCodex ? 'dsh' : 'codex',
            gateway_id: '',
            model: '',
            reasoning_effort: 'high',
          },
        ];
        render(true);
        return;
      }

      const roleExecRemoveBtn = target.closest('[data-action="role-exec-remove"]') as HTMLElement | null;
      if (roleExecRemoveBtn && state.respEditingRole && state.respEditingRole.executors.length > 1) {
        const execId = roleExecRemoveBtn.dataset.execId || '';
        syncRoleEditorInputsFromDom();
        state.respEditingRole.executors = state.respEditingRole.executors.filter((ex) => ex.id !== execId);
        render(true);
        return;
      }

      const delUnitBtn = target.closest('[data-action="resp-delete-unit"]') as HTMLElement | null;
      if (delUnitBtn && delUnitBtn.dataset.unitKey && state.responsibilities && !state.respSaving) {
        const uKey = delUnitBtn.dataset.unitKey;
        const wb = resolveWorkbenchState(state);
        const nextRules = wb.viewingRules.filter((r) => {
          if (uKey.startsWith('group:')) {
            const gId = uKey.slice(6).trim();
            return !(r.owner === 'worker' && (r.exclusive_group?.trim() || '') === gId);
          }
          if (uKey.startsWith('rule:')) {
            return r.id !== uKey.slice(5);
          }
          return true;
        });
        if (!hasEnabledInLane(nextRules, 'host')) {
          showAgyKeepOneError();
          return;
        }
        updateDraftRules(nextRules);
        return;
      }

      if (target.closest('[data-action="resp-auto-substitute"]') && state.responsibilities && !state.respSaving) {
        const prevCfg = state.responsibilities;
        const nextAuto = !(prevCfg.auto_substitute !== false);
        const seq = ++respSaveSeq;
        state.respSaving = true;
        state.responsibilities = { ...prevCfg, auto_substitute: nextAuto };
        showRespToast('', false, 0);
        render(true);
        void setAutoSubstituteApi(nextAuto)
          .then((res) => {
            if (!res?.ok) throw new Error('Save failed');
            if (seq === respSaveSeq) {
              applyResponsibilitiesPayload(res);
              showRespToast(t('rolesSavedNote'), false);
              void loadScopes().then(() => render());
            }
          })
          .catch((err) => {
            if (seq === respSaveSeq) {
              state.responsibilities = prevCfg;
              showRespToast(err instanceof Error ? err.message : String(err), true);
            }
          })
          .finally(() => {
            if (seq === respSaveSeq) {
              state.respSaving = false;
              render(true);
            }
          });
        return;
      }

      if (target.closest('[data-action="resp-toggle-preview"]')) {
        state.respPreviewOpen = !state.respPreviewOpen;
        render(true);
        if (state.respPreviewOpen) {
          if (state.responsibilities && resolveWorkbenchState(state).isDifferentFromGlobal) {
            void refreshResponsibilitiesPreview();
          } else {
            void loadResponsibilities().then(() => render(true));
          }
        }
        return;
      }

      if (target.closest('[data-action="resp-copy-preview"]')) {
        void handleCopy(state.respPreview || '', 'resp-preview');
        return;
      }

      const saveGuidelines = (nextGuidelines: UserGuidelinesConfig, toastMsg = t('guidelinesSavedToast')) => {
        if (!state.responsibilities || state.respSaving) return;
        const prevCfg = state.responsibilities;
        const seq = ++respSaveSeq;
        state.respSaving = true;
        state.responsibilities = { ...prevCfg, user_guidelines: nextGuidelines };
        showRespToast('', false, 0);
        render(true);
        void setUserGuidelinesApi(nextGuidelines)
          .then((res) => {
            if (!res?.ok) throw new Error('Save failed');
            if (seq === respSaveSeq) {
              applyResponsibilitiesPayload(res, { syncGuidelinesDraft: true });
              showRespToast(toastMsg, false);
              void loadScopes().then(() => render());
            }
          })
          .catch((err) => {
            if (seq === respSaveSeq) {
              state.responsibilities = prevCfg;
              showRespToast(err instanceof Error ? err.message : String(err), true);
            }
          })
          .finally(() => {
            if (seq === respSaveSeq) {
              state.respSaving = false;
              render(true);
            }
          });
      };

      if (target.closest('[data-action="resp-guidelines-toggle"]') && state.responsibilities && !state.respSaving) {
        const cur = state.responsibilities.user_guidelines || { enabled: false, text: '' };
        const text = (state.respGuidelinesDraft !== undefined ? state.respGuidelinesDraft : cur.text || '').trim();
        saveGuidelines({ enabled: !cur.enabled, text });
        if (!cur.enabled) {
          requestAnimationFrame(() => (getElById('resp-guidelines-textarea') as HTMLTextAreaElement | null)?.focus());
        }
        return;
      }

      if (target.closest('[data-action="resp-guidelines-clear"]') && state.responsibilities && !state.respSaving) {
        const cur = state.responsibilities.user_guidelines || { enabled: false, text: '' };
        state.respGuidelinesDraft = '';
        saveGuidelines({ enabled: Boolean(cur.enabled), text: '' }, t('guidelinesSavedToast'));
        return;
      }

      if (target.closest('[data-action="resp-guidelines-save"]') && state.responsibilities && !state.respSaving) {
        const textarea = getElById('resp-guidelines-textarea') as HTMLTextAreaElement | null;
        const text = (textarea ? textarea.value : (state.respGuidelinesDraft ?? '')).trim();
        state.respGuidelinesDraft = text;
        saveGuidelines({ enabled: true, text });
        return;
      }

      const promoteRuleBtn = target.closest('[data-action="resp-promote-rule"]') as HTMLElement | null;
      if (promoteRuleBtn && promoteRuleBtn.dataset.ruleId && state.responsibilities && !state.respSaving) {
        const rid = promoteRuleBtn.dataset.ruleId;
        const wb = resolveWorkbenchState(state);
        const found = wb.viewingRules.find((r) => r.id === rid);
        if (found) {
          updateDraftRules(promoteRuleInGroup(wb.viewingRules, rid), t('respPromotedToast', found.name));
        }
        return;
      }

      const usagePriBtn = target.closest('[data-action="resp-usage-priority"]') as HTMLElement | null;
      if (usagePriBtn && usagePriBtn.dataset.priority && state.responsibilities && !state.respSaving) {
        const wb = resolveWorkbenchState(state);
        const nextPriority = usagePriBtn.dataset.priority as UsagePriority;
        const nextPriMap = { ...state.respDraftPriorityByKey };
        if (nextPriority === wb.globalPriority) delete nextPriMap[wb.viewingKey];
        else nextPriMap[wb.viewingKey] = nextPriority;
        state.respDraftPriorityByKey = nextPriMap;
        render(true);
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        return;
      }

      if (target.closest('[data-action="resp-revert-draft"]') && state.responsibilities && !state.respSaving) {
        const wb = resolveWorkbenchState(state);
        const nextDrafts = { ...state.respDraftRulesByKey };
        delete nextDrafts[wb.viewingKey];
        state.respDraftRulesByKey = nextDrafts;
        const nextPriMap = { ...state.respDraftPriorityByKey };
        delete nextPriMap[wb.viewingKey];
        state.respDraftPriorityByKey = nextPriMap;
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.openHubMenu = '';
        showRespToast(t('respDraftRevertedToast'), false);
        render(true);
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        return;
      }

      if (target.closest('[data-action="resp-save-scheme"]') && state.responsibilities && !state.respSaving) {
        const wb = resolveWorkbenchState(state);
        if (!wb.isViewingCustom || !wb.activeCustom) return;
        const now = new Date().toISOString();
        const rulesCopy = wb.viewingRules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
        const savedPriority = wb.viewingPriority;
        const nextTemplates = (state.responsibilities.custom_templates || []).map((tpl) => (
          tpl.id === wb.activeCustom!.id
            ? { ...tpl, usage_priority: wb.viewingPriority, rules: rulesCopy, updated_at: now }
            : tpl
        ));
        void saveTemplatesOnly(nextTemplates, {
          nextViewingKey: wb.viewingKey,
          clearDraftKey: wb.viewingKey,
          submittedRules: rulesCopy,
          customNote: t('respSchemeSavedOnlyToast'),
          onSuccess: () => {
            if (state.respDraftPriorityByKey[wb.viewingKey] === savedPriority) {
              const nextPriMap = { ...state.respDraftPriorityByKey };
              delete nextPriMap[wb.viewingKey];
              state.respDraftPriorityByKey = nextPriMap;
            }
          },
        });
        return;
      }

      if (target.closest('[data-action="resp-apply-global"]') && state.responsibilities && !state.respSaving) {
        const wb = resolveWorkbenchState(state);
        const rulesCopy = wb.viewingRules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
        if (!hasEnabledInLane(rulesCopy, 'host')) {
          showAgyKeepOneError();
          return;
        }
        const usage_priority = wb.viewingPriority;
        const now = new Date().toISOString();
        let nextPreset: ResponsibilityPreset = 'custom';
        let nextActiveTplId = '';
        let nextFallbackOwner: ResponsibilityOwner = state.responsibilities.fallback_owner || 'host';
        let nextTemplates = state.responsibilities.custom_templates || [];
        if (wb.isViewingCustom && wb.activeCustom) {
          nextPreset = 'custom';
          nextActiveTplId = wb.activeCustom.id;
          nextFallbackOwner = wb.activeCustom.fallback_owner || 'host';
          nextTemplates = nextTemplates.map((tpl) => (
            tpl.id === wb.activeCustom!.id
              ? { ...tpl, usage_priority, fallback_owner: nextFallbackOwner, rules: rulesCopy, updated_at: now }
              : tpl
          ));
        } else if (wb.isViewingBuiltin && wb.activeBuiltin && !wb.isRulesDirty) {
          nextPreset = wb.activeBuiltin.id;
          nextActiveTplId = '';
          nextFallbackOwner = wb.activeBuiltin.id === 'budget' ? 'worker' : 'host';
        }
        const appliedKey = wb.viewingKey;
        const submittedPriority = state.respDraftPriorityByKey[appliedKey];
        const { user_guidelines: _keepServerGuidelines, ...restResp } = state.responsibilities;
        const nextCfg: ResponsibilityConfig = {
          ...restResp,
          preset: nextPreset,
          active_template_id: nextActiveTplId,
          custom_templates: nextTemplates,
          usage_priority,
          fallback_owner: nextFallbackOwner,
          rules: rulesCopy,
        };
        void saveResponsibilitiesObject(nextCfg, {
          preserveTemplates: true,
          customNote: t('respAppliedGlobalToast'),
          onSuccess: () => {
            const curDraft = state.respDraftRulesByKey[appliedKey];
            if (!curDraft || areRulesEqual(curDraft, rulesCopy)) {
              const nextDrafts = { ...state.respDraftRulesByKey };
              delete nextDrafts[appliedKey];
              state.respDraftRulesByKey = nextDrafts;
            }
            if (state.respDraftPriorityByKey[appliedKey] === submittedPriority) {
              const nextPriMap = { ...state.respDraftPriorityByKey };
              delete nextPriMap[appliedKey];
              state.respDraftPriorityByKey = nextPriMap;
            }
            state.respViewingKey = '';
          },
        });
        return;
      }

      const newTplBtn = target.closest('[data-action="resp-new-template"]') as HTMLElement | null;
      if (newTplBtn) {
        if (newTplBtn.dataset.fromUnsaved === '1') {
          const switching = state.respViewingKey !== 'custom:unsaved';
          state.respViewingKey = 'custom:unsaved';
          state.respTemplateCreating = switching ? true : !state.respTemplateCreating;
        } else {
          state.respTemplateCreating = !state.respTemplateCreating;
        }
        state.respSchemeNameDraft = '';
        state.respTemplateRenamingId = '';
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        state.openHubMenu = '';
        render(true);
        if (state.respTemplateCreating) {
          requestAnimationFrame(() => (getElById('scheme-name-input') as HTMLInputElement | null)?.focus());
        }
        return;
      }

      const renameTplBtn = target.closest('[data-action="resp-rename-template"]') as HTMLElement | null;
      if (renameTplBtn && renameTplBtn.dataset.templateId) {
        beginTemplateRename(renameTplBtn.dataset.templateId);
        return;
      }

      if (target.closest('[data-action="resp-template-cancel"]')) {
        state.respSchemeNameDraft = '';
        state.respTemplateCreating = false;
        state.respTemplateRenamingId = '';
        render(true);
        return;
      }

      const selectTplBtn = target.closest('[data-action="resp-select-template"]') as HTMLElement | null;
      if (selectTplBtn && selectTplBtn.dataset.templateId && state.responsibilities && !state.respSaving) {
        const tid = selectTplBtn.dataset.templateId;
        const tpl = (state.responsibilities.custom_templates || []).find((item) => item.id === tid);
        if (!tpl) return;
        const clickAt = Date.now();
        const isSecondPillClick = lastSchemePillClickId === tid && clickAt - lastSchemePillClickAt < 400;
        lastSchemePillClickId = tid;
        lastSchemePillClickAt = clickAt;
        state.respViewingKey = `tpl:${tpl.id}`;
        state.respSchemeNameDraft = '';
        state.respTemplateCreating = false;
        state.respTemplateRenamingId = '';
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.openHubMenu = '';
        render(true);
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        if (isSecondPillClick) beginTemplateRename(tid);
        return;
      }

      if (target.closest('[data-action="resp-select-unsaved"]') && state.responsibilities && !state.respSaving) {
        const clickAt = Date.now();
        const isSecondPillClick = lastSchemePillClickId === 'custom:unsaved' && clickAt - lastSchemePillClickAt < 400;
        lastSchemePillClickId = 'custom:unsaved';
        lastSchemePillClickAt = clickAt;
        state.respViewingKey = 'custom:unsaved';
        state.respSchemeNameDraft = '';
        state.respTemplateCreating = isSecondPillClick;
        state.respTemplateRenamingId = '';
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.openHubMenu = '';
        render(true);
        if (isSecondPillClick) {
          requestAnimationFrame(() => (getElById('scheme-name-input') as HTMLInputElement | null)?.focus());
        }
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        return;
      }

      const delTplBtn = target.closest('[data-action="resp-delete-template"]') as HTMLElement | null;
      if (delTplBtn && delTplBtn.dataset.templateId && state.responsibilities && !state.respSaving) {
        const tid = delTplBtn.dataset.templateId;
        const nextTemplates = (state.responsibilities.custom_templates || []).filter((item) => item.id !== tid);
        const deletedKey = `tpl:${tid}`;
        // Resolve the workbench BEFORE mutating so a delete of the active global
        // custom scheme still resets the viewing key instead of leaving a dangling view.
        const wb = resolveWorkbenchState(state);
        const deletingViewed = wb.viewingKey === deletedKey || state.respViewingKey === deletedKey;
        if (state.respTemplateRenamingId === tid) {
          state.respTemplateRenamingId = '';
          state.respSchemeNameDraft = '';
        }
        state.respTemplateCreating = false;
        const nextPriMap = { ...state.respDraftPriorityByKey };
        delete nextPriMap[deletedKey];
        state.respDraftPriorityByKey = nextPriMap;
        void saveTemplatesOnly(nextTemplates, {
          ...(deletingViewed ? { nextViewingKey: '' } : {}),
          clearDraftKey: deletedKey,
          customNote: t('schemeDeletedToast'),
        });
        return;
      }

      if (target.closest('[data-action="resp-delete-unsaved"]') && state.responsibilities && !state.respSaving) {
        // Resolve the workbench before clearing drafts so deleting the active global
        // unsaved scheme still knows it must reset the global preset, not just local drafts.
        const wb = resolveWorkbenchState(state);
        const nextDrafts = { ...state.respDraftRulesByKey };
        delete nextDrafts['custom:unsaved'];
        state.respDraftRulesByKey = nextDrafts;
        const nextPriMap = { ...state.respDraftPriorityByKey };
        delete nextPriMap['custom:unsaved'];
        state.respDraftPriorityByKey = nextPriMap;
        state.respSchemeNameDraft = '';
        state.respTemplateCreating = false;
        state.respTemplateRenamingId = '';
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.openHubMenu = '';
        if (wb.globalKey === 'custom:unsaved') {
          void discardUnsavedGlobalScheme();
        } else {
          state.respViewingKey = '';
          render(true);
          if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        }
        return;
      }

      const presetBtn = target.closest('[data-action="resp-preset"]') as HTMLElement | null;
      if (presetBtn && presetBtn.dataset.preset && state.responsibilities && !state.respSaving) {
        const preset = presetBtn.dataset.preset as BuiltinPresetId;
        state.respViewingKey = `preset:${preset}`;
        state.openHubMenu = '';
        state.respSchemeNameDraft = '';
        state.respTemplateCreating = false;
        state.respTemplateRenamingId = '';
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        render(true);
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        return;
      }

      if (target.closest('[data-action="lane-add"]')) {
        const laneBtn = target.closest('[data-action="lane-add"]') as HTMLElement | null;
        const nextTarget = laneBtn?.dataset.target || (laneBtn?.dataset.lane ? (laneBtn.dataset.lane === 'host' ? 'host' : `worker|${laneBtn.dataset.lane}||`) : '');
        if (nextTarget) {
          state.respQuickAddTarget = state.respQuickAddTarget === nextTarget ? '' : nextTarget;
          state.respQuickAddLane = null;
          state.respEditingRule = null;
          state.respEditingRole = null;
          state.respIsNewRule = false;
          state.respMigration = null;
          state.openHubMenu = '';
          render(true);
          if (state.respQuickAddTarget) {
            requestAnimationFrame(() => getElById('lane-quick-input')?.focus());
          }
        }
        return;
      }

      if (target.closest('[data-action="lane-quick-cancel"]')) {
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        render(true);
        return;
      }

      if (target.closest('[data-action="resp-add-rule"]') || target.closest('[data-action="resp-new-rule"]')) {
        const rules = state.responsibilities ? resolveWorkbenchState(state).viewingRules : [];
        const maxPri = rules.reduce((m, r) => Math.max(m, r.priority || 0), 0);
        state.respIsNewRule = true;
        state.respMigration = null;
        state.respQuickAddLane = null;
        state.respEditingRule = {
          id: `rule-${Date.now()}`,
          name: '',
          enabled: true,
          priority: maxPri + 10,
          match_description: '',
          path_globs: [],
          owner: 'worker',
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
        const found = resolveWorkbenchState(state).viewingRules.find((r) => r.id === editRuleBtn.dataset.ruleId);
        if (found) {
          state.respIsNewRule = false;
          state.respMigration = null;
          state.respQuickAddLane = null;
          state.respQuickAddTarget = '';
          state.openHubMenu = '';
          state.respEditingRule = { ...found, path_globs: [...found.path_globs] };
          render(true);
          requestAnimationFrame(() => {
            const inp = getElById('resp-rule-form')?.querySelector('input[name="name"]') as HTMLInputElement | null;
            inp?.focus();
          });
        }
        return;
      }

      if (target.closest('[data-action="resp-cancel-edit"]')) {
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respIsNewRule = false;
        state.respMigration = null;
        state.openHubMenu = '';
        render(true);
        return;
      }

      const delRuleBtn = target.closest('[data-action="resp-delete-rule"]') as HTMLElement | null;
      if (delRuleBtn && delRuleBtn.dataset.ruleId && state.responsibilities) {
        const rid = delRuleBtn.dataset.ruleId;
        const wb = resolveWorkbenchState(state);
        const nextRules = wb.viewingRules.filter((r) => r.id !== rid);
        if (!hasEnabledInLane(nextRules, 'host')) {
          showAgyKeepOneError();
          return;
        }
        updateDraftRules(nextRules);
        return;
      }

      const moveRuleBtn = target.closest('[data-action="resp-move-rule"]') as HTMLElement | null;
      if (moveRuleBtn && moveRuleBtn.dataset.ruleId && moveRuleBtn.dataset.dir && state.responsibilities) {
        const rid = moveRuleBtn.dataset.ruleId;
        const dir = moveRuleBtn.dataset.dir;
        const sorted = [...resolveWorkbenchState(state).viewingRules].sort((a, b) => a.priority - b.priority);
        const idx = sorted.findIndex((r) => r.id === rid);
        const swapIdx = dir === 'up' ? idx - 1 : idx + 1;
        if (idx >= 0 && swapIdx >= 0 && swapIdx < sorted.length) {
          const tmp = sorted[idx];
          sorted[idx] = sorted[swapIdx];
          sorted[swapIdx] = tmp;
          const reindexed = sorted.map((r, i) => ({ ...r, priority: (i + 1) * 10 }));
          updateDraftRules(reindexed);
        }
        return;
      }

      // --- Engines & Nested DSH Providers Handlers ---
      const toggleEngBtn = target.closest('[data-action="toggle-engine"]') as HTMLElement | null;
      if (toggleEngBtn && toggleEngBtn.dataset.backend) {
        const backend = toggleEngBtn.dataset.backend as BackendId;
        const curMap = state.enginesOverview?.engine_enabled ?? state.doctor?.defaults?.engine_enabled ?? { codex: true, dsh: true };
        const curEnabled = curMap[backend] !== false;
        const nextMap = { ...curMap, [backend]: !curEnabled };
        state.enginesNote = '';
        state.enginesNoteErr = false;
        void saveEngineSettingsApi({ engine_enabled: nextMap })
          .then(async (res) => {
            if (!res?.ok) throw new Error(res?.message || 'Update failed');
            await Promise.all([
              loadEnginesOverview(),
              loadDoctor(true),
              ...(state.responsibilities ? [loadResponsibilities()] : []),
            ]);
          })
          .catch((err) => {
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
          })
          .finally(() => render(true));
        return;
      }

      const dshModeBtn = target.closest('[data-action="set-dsh-session-mode"]') as HTMLElement | null;
      if (dshModeBtn && dshModeBtn.dataset.mode) {
        const mode = dshModeBtn.dataset.mode as DshSessionMode;
        if (mode !== 'compact' && mode !== 'standard' && mode !== 'ptc') return;
        const rawCur = state.enginesOverview?.dsh_session_mode ?? state.doctor?.defaults?.dsh_session_mode;
        const curMode: DshSessionMode = rawCur === 'standard' || rawCur === 'ptc' ? rawCur : 'compact';
        if (mode === curMode) return;
        const seq = ++dshModeSeq;
        enginesOverviewSeq += 1;
        doctorSeq += 1;
        const prevMode = curMode;
        if (state.enginesOverview) {
          state.enginesOverview = { ...state.enginesOverview, dsh_session_mode: mode };
        }
        if (state.doctor?.defaults) {
          state.doctor = { ...state.doctor, defaults: { ...state.doctor.defaults, dsh_session_mode: mode } };
        }
        state.enginesNote = '';
        state.enginesNoteErr = false;
        render(true);
        void saveEngineSettingsApi({ dsh_session_mode: mode })
          .then(async (res) => {
            if (seq !== dshModeSeq) return;
            if (!res?.ok) throw new Error(res?.message || 'Update failed');
            state.enginesNote = t('switchedNextCall');
            state.enginesNoteErr = false;
            await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
          })
          .catch((err) => {
            if (seq !== dshModeSeq) return;
            if (state.enginesOverview) {
              state.enginesOverview = { ...state.enginesOverview, dsh_session_mode: prevMode };
            }
            if (state.doctor?.defaults) {
              state.doctor = { ...state.doctor, defaults: { ...state.doctor.defaults, dsh_session_mode: prevMode } };
            }
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
            void Promise.all([loadEnginesOverview(), loadDoctor(true)]).then(() => render(true));
          })
          .finally(() => {
            if (seq === dshModeSeq) render(true);
          });
        return;
      }

      if (target.closest('[data-action="codex-toggle-add-menu"]')) {
        state.codexAddMenuOpen = !state.codexAddMenuOpen;
        render();
        return;
      }

      if (target.closest('[data-action="import-codex-login"]')) {
        if (state.codexImporting) return;
        state.codexImporting = true;
        state.enginesNote = '';
        state.enginesNoteErr = false;
        render(true);
        void importHostCodexAccountApi()
          .then(async (res) => {
            if (!res?.ok) throw new Error(res?.message || res?.error || 'Import failed');
            state.codexAccounts = Array.isArray(res.accounts) ? res.accounts : state.codexAccounts;
            state.codexAccountsStrategy = res.strategy || state.codexAccountsStrategy;
            state.codexActiveAccountId = res.active_account_id || state.codexActiveAccountId;
            state.enginesNote = t('codexAcctImportedOk');
            state.enginesNoteErr = false;
            state.codexLogin = null;
            await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
          })
          .catch((err) => {
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
          })
          .finally(() => {
            state.codexImporting = false;
            render(true);
          });
        return;
      }

      if (target.closest('[data-action="codex-toggle-import-json"]')) {
        state.codexImportJsonOpen = !state.codexImportJsonOpen;
        render(true);
        return;
      }

      if (target.closest('[data-action="codex-refresh-accounts"]')) {
        if (state.codexAccountsRefreshing) return;
        state.enginesNote = '';
        state.enginesNoteErr = false;
        render(true);
        void loadCodexAccounts(true)
          .then(async () => {
            state.enginesNote = t('codexAcctQuotaRefreshed');
            state.enginesNoteErr = false;
            await loadDoctor(true);
          })
          .catch((err) => {
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
          })
          .finally(() => {
            render(true);
          });
        return;
      }

      const codexStrategyBtn = target.closest('[data-action="codex-strategy"]') as HTMLElement | null;
      if (codexStrategyBtn) {
        const rawStrategy = codexStrategyBtn.dataset.strategy;
        const strategy: CodexAccountStrategy = rawStrategy === 'most_remaining'
          ? 'most_remaining'
          : rawStrategy === 'expiring_soon'
            ? 'expiring_soon'
            : 'sequential';
        if (strategy !== state.codexAccountsStrategy) {
          state.codexAccountsStrategy = strategy;
          render(true);
          void updateCodexAccountApi({ strategy })
            .then((res) => {
              if (res?.ok) {
                state.codexAccounts = res.accounts;
                state.codexAccountsStrategy = res.strategy;
              }
            })
            .catch((err) => {
              state.enginesNote = err instanceof Error ? err.message : String(err);
              state.enginesNoteErr = true;
              render(true);
            });
        }
        return;
      }

      const codexAcctToggle = target.closest('[data-action="codex-acct-toggle"]') as HTMLElement | null;
      if (codexAcctToggle) {
        const id = codexAcctToggle.dataset.accountId || '';
        const acct = (state.codexAccounts || []).find((a) => a.id === id);
        if (id && acct) {
          state.codexAccountsBusyId = id;
          render(true);
          void updateCodexAccountApi({ id, enabled: !acct.enabled })
            .then(async (res) => {
              if (res?.ok) {
                state.codexAccounts = res.accounts;
                state.codexActiveAccountId = res.active_account_id;
              }
              await loadDoctor(true);
            })
            .catch((err) => {
              state.enginesNote = err instanceof Error ? err.message : String(err);
              state.enginesNoteErr = true;
            })
            .finally(() => {
              state.codexAccountsBusyId = '';
              render(true);
            });
        }
        return;
      }

      const codexAcctClearBtn = target.closest('[data-action="codex-acct-clear-cooldown"]') as HTMLElement | null;
      if (codexAcctClearBtn) {
        const id = codexAcctClearBtn.dataset.accountId || '';
        if (id) {
          state.codexAccountsBusyId = id;
          render(true);
          void updateCodexAccountApi({ id, clear_cooldown: true })
            .then(async (res) => {
              if (res?.ok) state.codexAccounts = res.accounts;
              await loadDoctor(true);
            })
            .catch((err) => {
              state.enginesNote = err instanceof Error ? err.message : String(err);
              state.enginesNoteErr = true;
            })
            .finally(() => {
              state.codexAccountsBusyId = '';
              render(true);
            });
        }
        return;
      }

      const codexAcctDelBtn = target.closest('[data-action="codex-acct-delete"]') as HTMLElement | null;
      if (codexAcctDelBtn) {
        const id = codexAcctDelBtn.dataset.accountId || '';
        if (id) {
          state.codexAccountsBusyId = id;
          render(true);
          void deleteCodexAccountApi(id)
            .then(async (res) => {
              if (res?.ok) {
                state.codexAccounts = res.accounts;
                state.codexActiveAccountId = res.active_account_id;
                state.enginesNote = t('codexAcctDeletedOk');
                state.enginesNoteErr = false;
              }
              await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
            })
            .catch((err) => {
              state.enginesNote = err instanceof Error ? err.message : String(err);
              state.enginesNoteErr = true;
            })
            .finally(() => {
              state.codexAccountsBusyId = '';
              render(true);
            });
        }
        return;
      }

      const codexLoginBtn = target.closest('[data-action="codex-login"]') as HTMLElement | null;
      if (codexLoginBtn) {
        const mode = (codexLoginBtn.dataset.mode === 'device' ? 'device' : 'browser') as 'browser' | 'device';
        state.enginesNote = '';
        state.enginesNoteErr = false;
        state.activeTab = 'engines';
        state.mobilePane = 'master';
        writeStorage('agyHub.tab', 'engines');
        state.codexLogin = {
          active: true,
          mode,
          status: 'pending',
          url: '',
          code: '',
          message: t('codexLoginPending'),
          updated_at: Date.now(),
        };
        render(true);
        startCodexLoginPoll();
        void startCodexLoginApi({ mode })
          .then((res) => {
            if (res?.login) state.codexLogin = res.login;
            render(true);
          })
          .catch((err) => {
            stopCodexLoginPoll();
            state.codexLogin = {
              active: false,
              mode,
              status: 'error',
              url: '',
              code: '',
              message: err instanceof Error ? err.message : String(err),
              error: err instanceof Error ? err.message : String(err),
              updated_at: Date.now(),
            };
            render(true);
          });
        return;
      }

      if (target.closest('[data-action="codex-login-cancel"]')) {
        stopCodexLoginPoll();
        void cancelCodexLoginApi()
          .then((res) => {
            state.codexLogin = res?.login || null;
            render(true);
          })
          .catch(() => {
            state.codexLogin = null;
            render(true);
          });
        return;
      }

      if (target.closest('[data-action="dsh-add-provider"]')) {
        const tpl = PROVIDER_TEMPLATES.deepseek;
        state.gatewayNote = '';
        state.gatewayNoteErr = false;
        state.dshProviderDraft = {
          isNew: true,
          id: '',
          template: 'deepseek',
          name: tpl.default_name,
          protocol: tpl.protocol,
          base_url: tpl.base_url,
          auth_type: 'secret',
          secret_ref: '',
          extra_headers: {},
          api_key: '',
          discovered_models: [],
          selected_models: [],
          model_search: '',
          manual_model_input: '',
          enabled: true,
          deepseek_official: false,
          max_concurrency: 0,
          quota_url: '',
          quota_token: '',
          has_quota_token: false,
          quota_token_masked: '',
          probe_busy: false,
          probe_ok: null,
          probe_latency_ms: null,
          probe_error: '',
        };
        state.detailMode = 'dsh-provider';
        state.directComposerOpen = false;
        state.mobilePane = 'detail';
        dshDrillPatchEpoch += 1;
        state.imeComposing = false;
        deferredDshDrillPatch = false;
        render(true);
        return;
      }

      const dshEditBtn = target.closest('[data-action="dsh-edit-provider"]') as HTMLElement | null;
      if (dshEditBtn && dshEditBtn.dataset.gwId) {
        const gw = state.gateways.find((g) => g.id === dshEditBtn.dataset.gwId);
        if (gw) {
          let template: ProviderTemplateId = 'custom';
          if (gw.protocol === 'anthropic-messages' || /anthropic\.com/i.test(gw.base_url)) {
            template = 'anthropic';
          } else if (/deepseek\.com/i.test(gw.base_url)) {
            template = 'deepseek';
          } else if (/openai\.com/i.test(gw.base_url)) {
            template = 'openai-compat';
          }
          const initialModels = [...new Set([...(gw.models || []), ...(gw.default_model ? [gw.default_model] : [])])];
          state.gatewayNote = '';
          state.gatewayNoteErr = false;
          state.dshProviderDraft = {
            isNew: false,
            id: gw.id,
            template,
            name: gw.name,
            protocol: gw.protocol === 'anthropic-messages' || gw.protocol === 'openai-responses'
              ? gw.protocol
              : 'openai-completions',
            base_url: gw.base_url,
            auth_type: gw.auth_type,
            secret_ref: gw.secret_ref,
            extra_headers: gw.extra_headers ? { ...gw.extra_headers } : {},
            api_key: '',
            secret_masked: gw.secret_masked,
            has_secret: gw.has_secret,
            discovered_models: [...initialModels],
            selected_models: [...initialModels],
            model_search: '',
            manual_model_input: '',
            enabled: gw.enabled,
            deepseek_official: Boolean(gw.deepseek_official),
            max_concurrency: Number(gw.max_concurrency || 0),
            quota_url: gw.quota_url || '',
            quota_token: '',
            has_quota_token: Boolean(gw.has_quota_token),
            quota_token_masked: gw.quota_token_masked || '',
            probe_busy: false,
            probe_ok: null,
            probe_latency_ms: null,
            probe_error: '',
          };
          state.detailMode = 'dsh-provider';
          state.directComposerOpen = false;
          state.mobilePane = 'detail';
          dshDrillPatchEpoch += 1;
          state.imeComposing = false;
          deferredDshDrillPatch = false;
          render(true);
        }
        return;
      }

      if (target.closest('[data-action="dsh-provider-back"]')) {
        state.dshProviderDraft = null;
        state.detailMode = 'run';
        state.mobilePane = 'master';
        state.gatewayNote = '';
        state.gatewayNoteErr = false;
        state.imeComposing = false;
        deferredDshDrillPatch = false;
        render(true);
        return;
      }

      // --- DSH Unified Provider Pool (v2) ---
      if (target.closest('[data-action="dsh-pool-add"]')) {
        openDshPoolDraft(null);
        return;
      }

      const dshUnifiedChip = target.closest('[data-action="dsh-unified-model"]') as HTMLElement | null;
      if (dshUnifiedChip && dshUnifiedChip.dataset.poolId) {
        const model = (state.dshUnifiedModels || []).find((m) => m.id === dshUnifiedChip.dataset.poolId)
          || state.dshPools.find((p) => p.id === dshUnifiedChip.dataset.poolId)
          || null;
        if (model) openDshPoolDraft(model);
        return;
      }

      if (target.closest('[data-action="dsh-pool-back"]')) {
        closeDshPoolDraft();
        return;
      }

      if (target.closest('[data-action="dsh-gw-refresh-quotas"]')) {
        void runDshPoolQuotaRefresh();
        return;
      }

      const dshGlobalStrategyBtn = target.closest('[data-action="dsh-global-strategy"]') as HTMLElement | null;
      if (dshGlobalStrategyBtn) {
        void runGlobalDshStrategy(normalizeDshPoolStrategy(dshGlobalStrategyBtn.dataset.strategy));
        return;
      }

      const dshGwToggleBtn = target.closest('[data-action="dsh-gw-toggle"]') as HTMLElement | null;
      if (dshGwToggleBtn && dshGwToggleBtn.dataset.gwId) {
        const gw = (state.gateways || []).find((g) => g.id === dshGwToggleBtn.dataset.gwId);
        if (gw) void runDshGatewayToggle(gw);
        return;
      }

      const dshGwHealthBtn = target.closest('[data-action="dsh-gw-health-clear"]') as HTMLElement | null;
      if (dshGwHealthBtn && dshGwHealthBtn.dataset.gwId) {
        void runDshGatewayHealthClear(
          dshGwHealthBtn.dataset.gwId || '',
          dshGwHealthBtn.dataset.clear === 'auth' ? 'auth' : 'cooldown',
        );
        return;
      }

      const dshPoolDeleteBtn = target.closest('[data-action="dsh-pool-delete"]') as HTMLElement | null;
      if (dshPoolDeleteBtn && dshPoolDeleteBtn.dataset.poolId) {
        const poolId = dshPoolDeleteBtn.dataset.poolId;
        setDshPoolNote('');
        render(true);
        void deleteDshPool(poolId)
          .then(async (res) => {
            if (!res?.ok) throw new Error(res?.message || res?.error || 'Delete failed');
            applyUnifiedPoolPayload(res);
            setDshPoolNote(t('dshMappingDeletedOk'));
            state.dshPoolDraft = null;
            state.detailMode = 'run';
            state.mobilePane = 'master';
            await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
          })
          .catch((err) => {
            setDshPoolNote(err instanceof Error ? err.message : String(err), true);
          })
          .finally(() => render(true));
        return;
      }

      const dshPoolDraftStrategyBtn = target.closest('[data-action="dsh-pool-draft-strategy"]') as HTMLElement | null;
      if (dshPoolDraftStrategyBtn && state.dshPoolDraft) {
        const raw = dshPoolDraftStrategyBtn.dataset.strategy;
        state.dshPoolDraft.strategy = raw === 'inherit' ? 'inherit' : normalizeDshPoolStrategy(raw);
        render(true);
        return;
      }

      if (target.closest('[data-action="dsh-pool-draft-member-add"]') && state.dshPoolDraft) {
        const gateways = dshPoolCandidateGateways(state);
        const first = gateways[0];
        const models = first
          ? [...new Set([first.default_model, ...(first.models || [])].map((m) => String(m || '').trim()).filter(Boolean))]
          : [];
        state.dshPoolDraft.members.push({
          gateway_id: first?.id || '',
          model: models[0] || '',
          enabled: true,
          max_concurrency: 0,
        });
        render(true);
        return;
      }

      const dshPoolDraftRemoveBtn = target.closest('[data-action="dsh-pool-draft-member-remove"]') as HTMLElement | null;
      if (dshPoolDraftRemoveBtn && state.dshPoolDraft) {
        const idx = Number(dshPoolDraftRemoveBtn.dataset.idx);
        if (Number.isInteger(idx) && idx >= 0 && idx < state.dshPoolDraft.members.length) {
          state.dshPoolDraft.members.splice(idx, 1);
          render(true);
        }
        return;
      }

      const tplBtn = target.closest('[data-action="dsh-tpl"]') as HTMLElement | null;
      if (tplBtn && tplBtn.dataset.tpl && state.dshProviderDraft) {
        const tplId = tplBtn.dataset.tpl as ProviderTemplateId;
        const tpl = PROVIDER_TEMPLATES[tplId];
        if (tpl) {
          const prevTpl = PROVIDER_TEMPLATES[state.dshProviderDraft.template];
          const shouldReplaceName = state.dshProviderDraft.isNew
            && (!state.dshProviderDraft.name.trim() || state.dshProviderDraft.name === prevTpl?.default_name);
          state.dshProviderDraft.template = tplId;
          state.dshProviderDraft.protocol = tpl.protocol;
          state.dshProviderDraft.base_url = tpl.base_url;
          if (shouldReplaceName) {
            state.dshProviderDraft.name = tpl.default_name;
          }
          state.dshProviderDraft.probe_ok = null;
          state.dshProviderDraft.probe_error = '';
          render(true);
          scheduleDshAutoProbe(true);
        }
        return;
      }

      if (target.closest('[data-action="dsh-probe-provider"]') && state.dshProviderDraft) {
        void runDshProbe(state.dshProviderDraft);
        return;
      }

      if (target.closest('[data-action="dsh-select-all-models"]') && state.dshProviderDraft) {
        const draft = state.dshProviderDraft;
        const allModels = [...new Set([...draft.discovered_models, ...draft.selected_models])];
        const query = (draft.model_search || '').trim();
        if (query) {
          draft.selected_models = [...new Set([...draft.selected_models, ...filterDshDraftModels(allModels, query)])];
        } else {
          draft.selected_models = allModels;
        }
        render(true);
        return;
      }

      if (target.closest('[data-action="dsh-clear-models"]') && state.dshProviderDraft) {
        const draft = state.dshProviderDraft;
        const query = (draft.model_search || '').trim();
        if (query) {
          const allModels = [...new Set([...draft.discovered_models, ...draft.selected_models])];
          const visible = new Set(filterDshDraftModels(allModels, query));
          draft.selected_models = draft.selected_models.filter((m) => !visible.has(m));
        } else {
          draft.selected_models = [];
        }
        render(true);
        return;
      }

      if (target.closest('[data-action="dsh-clear-model-search"]') && state.dshProviderDraft) {
        state.dshProviderDraft.model_search = '';
        const searchInput = getElById('dsh-model-search') as HTMLInputElement | null;
        if (searchInput) searchInput.value = '';
        patchDshModelList();
        searchInput?.focus();
        return;
      }

      if (target.closest('[data-action="dsh-add-manual-model"]') && state.dshProviderDraft) {
        const draft = state.dshProviderDraft;
        const inp = getElById('dsh-manual-model') as HTMLInputElement | null;
        const rawModel = (inp ? inp.value : draft.manual_model_input).trim();
        if (rawModel) {
          if (!draft.discovered_models.includes(rawModel)) {
            draft.discovered_models = [...draft.discovered_models, rawModel];
          }
          if (!draft.selected_models.includes(rawModel)) {
            draft.selected_models = [...draft.selected_models, rawModel];
          }
          draft.manual_model_input = '';
          render(true);
        }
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
              state.contextBudget = null;
              state.enginesNote = t('saved');
              state.enginesNoteErr = false;
              await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
            }
          })
          .catch((err) => {
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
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
            applyUnifiedPoolPayload(res);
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

      // --- Engine Version Sync Handlers ---
      if (target.closest('[data-action="rt-check"]')) {
        state.runtimesChecking = true;
        render(true);
        const forcePluginUpdate = Date.now() - lastManualUpdateForceAt >= UPDATE_MANUAL_FORCE_COOLDOWN_MS;
        const pluginUpdateCheck = checkUpdate(forcePluginUpdate);
        void Promise.allSettled([
          checkRuntimeUpdatesApi()
            .then(async (res) => {
              if (res?.backends) {
                state.runtimes = res.backends;
                state.runtimesRegistry = res.registry || state.runtimesRegistry;
              }
              renderUpdateBanner();
              await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
            })
            .catch((err) => {
              state.enginesNote = err instanceof Error ? err.message : String(err);
              state.enginesNoteErr = true;
            }),
          pluginUpdateCheck,
        ]).finally(() => {
          state.runtimesChecking = false;
          render(true);
        });
        return;
      }

      const rtInstallBtn = target.closest('[data-action="rt-install"]') as HTMLElement | null;
      if (rtInstallBtn && rtInstallBtn.dataset.backend) {
        const backend = rtInstallBtn.dataset.backend as BackendId;
        state.activeTab = 'engines';
        state.mobilePane = 'master';
        writeStorage('agyHub.tab', 'engines');
        void runRuntimeAction([backend], () => installRuntimeApi(backend));
        return;
      }

      const rtUpgradeBtn = target.closest('[data-action="rt-upgrade"]') as HTMLElement | null;
      if (rtUpgradeBtn && rtUpgradeBtn.dataset.backend) {
        const backend = rtUpgradeBtn.dataset.backend as BackendId;
        state.activeTab = 'engines';
        state.mobilePane = 'master';
        writeStorage('agyHub.tab', 'engines');
        void runRuntimeAction([backend], () => upgradeRuntimeApi(backend));
        return;
      }

      if (target.closest('[data-action="rt-upgrade-all"]')) {
        const targets = (['codex', 'dsh'] as const).filter(
          (id) => state.runtimes?.[id]?.update_available || !state.runtimes?.[id]?.found,
        );
        const list: BackendId[] = targets.length > 0 ? [...targets] : ['codex', 'dsh'];
        void runRuntimeAction(list, () => upgradeAllRuntimesApi());
        return;
      }

      // --- New Session Composer Handlers ---
      if (target.closest('[data-action="open-direct-composer"]')) {
        state.directComposerOpen = true;
        state.detailMode = 'new-session';
        state.dshProviderDraft = null;
        setSelectedRunId('');
        state.quickMenu = '';
        ensureDirectDefaults();
        state.directNote = '';
        state.directNoteErr = false;
        state.mobilePane = 'detail';
        render(true);
        requestAnimationFrame(() => focusDirectComposerEnd());
        return;
      }

      if (target.closest('[data-action="close-direct-composer"]')) {
        state.directComposerOpen = false;
        state.detailMode = 'run';
        state.mobilePane = 'master';
        state.quickMenu = '';
        ensureSelection(false);
        render(true);
        return;
      }

      if (target.closest('[data-action="send-direct-submit"]')) {
        void submitDirectRun();
      }
    });

    root.addEventListener('dblclick', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      const pill = target.closest('[data-action="resp-select-template"]') as HTMLElement | null;
      if (pill?.dataset.templateId && state.responsibilities && !state.respSaving) {
        ev.preventDefault();
        lastSchemePillClickId = '';
        lastSchemePillClickAt = 0;
        beginTemplateRename(pill.dataset.templateId);
      }
    });

    root.addEventListener('change', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;

      if (target.matches?.('[data-action="role-exec-effort"]') && state.respEditingRole) {
        const execId = target.getAttribute('data-exec-id') || '';
        const val = (target as HTMLSelectElement).value;
        syncRoleEditorInputsFromDom();
        state.respEditingRole.executors = state.respEditingRole.executors.map((ex) => (
          ex.id === execId ? { ...ex, reasoning_effort: val } : ex
        ));
        return;
      }

      if (target.matches?.('[data-action="edit-rule-readonly"]') && state.respEditingRule) {
        syncEditingRuleDraftFromDom();
        state.respEditingRule.sandbox = (target as HTMLInputElement).checked ? 'read-only' : 'workspace-write';
        render(true);
        return;
      }

      if (target.matches?.('[data-action="resp-preset-select"]') && state.responsibilities && !state.respSaving) {
        const sel = target as HTMLSelectElement;
        const preset = sel.value as BuiltinPresetId | '';
        if (!preset) return;
        sel.value = '';
        state.respViewingKey = `preset:${preset}`;
        state.respQuickAddLane = null;
        state.respQuickAddTarget = '';
        state.respEditingRule = null;
        state.respEditingRole = null;
        state.respMigration = null;
        render(true);
        if (state.respPreviewOpen) void refreshResponsibilitiesPreview();
        return;
      }

      if (target.matches?.('[data-action="lane-move"]') && state.responsibilities) {
        const rid = target.getAttribute('data-rule-id') || '';
        const nextLane = (target as HTMLSelectElement).value as SwimlaneId;
        handleRuleRouteTransfer(rid, nextLane === 'host' ? 'host' : `worker|${nextLane}||`);
        return;
      }

      if (target.matches?.('[data-action="resp-global"]') && state.responsibilities) {
        const field = target.getAttribute('data-field');
        const val = (target as HTMLSelectElement).value;
        if (field === 'fallback_owner') {
          void saveResponsibilitiesObject({ ...state.responsibilities, fallback_owner: val as ResponsibilityOwner });
        }
        return;
      }

      const dshModelAttr = target.getAttribute?.('data-dsh-model-check');
      if (dshModelAttr && state.dshProviderDraft) {
        const checked = (target as HTMLInputElement).checked;
        const cur = state.dshProviderDraft.selected_models;
        state.dshProviderDraft.selected_models = checked
          ? (cur.includes(dshModelAttr) ? cur : [...cur, dshModelAttr])
          : cur.filter((m) => m !== dshModelAttr);
        render(true);
        return;
      }

      if (target.getAttribute?.('data-action') === 'dsh-protocol' && state.dshProviderDraft) {
        state.dshProviderDraft.protocol = (target as HTMLSelectElement).value as GatewayProtocol;
        state.dshProviderDraft.probe_ok = null;
        state.dshProviderDraft.probe_error = '';
        render(true);
        scheduleDshAutoProbe(true);
        return;
      }

      const composerFileAttr = target.getAttribute?.('data-composer-file');
      if (composerFileAttr === 'direct' || composerFileAttr === 'followup') {
        const input = target as HTMLInputElement;
        addComposerImages(composerFileAttr, input.files);
        input.value = '';
        return;
      }

      if (target.getAttribute?.('data-dsh-field') === 'deepseek_official' && state.dshProviderDraft) {
        state.dshProviderDraft.deepseek_official = Boolean((target as HTMLInputElement).checked);
        return;
      }

      const dshPoolMemberAttr = target.getAttribute?.('data-dsh-pool-member');
      if (dshPoolMemberAttr && state.dshPoolDraft) {
        const idx = Number(target.getAttribute('data-idx'));
        const member = Number.isInteger(idx) ? state.dshPoolDraft.members[idx] : undefined;
        if (member) {
          if (dshPoolMemberAttr === 'gateway') {
            member.gateway_id = (target as HTMLSelectElement).value;
            const gw = dshPoolCandidateGateways(state).find((g) => g.id === member.gateway_id);
            const models = gw
              ? [...new Set([gw.default_model, ...(gw.models || [])].map((m) => String(m || '').trim()).filter(Boolean))]
              : [];
            member.model = models.includes(member.model) ? member.model : (models[0] || '');
            render(true);
          } else if (dshPoolMemberAttr === 'model') {
            member.model = (target as HTMLInputElement).value;
          } else if (dshPoolMemberAttr === 'max_concurrency') {
            const raw = Number((target as HTMLInputElement).value);
            member.max_concurrency = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
          }
        }
        return;
      }

      if (target.getAttribute?.('data-dsh-pool-field') === 'enabled' && state.dshPoolDraft) {
        state.dshPoolDraft.enabled = Boolean((target as HTMLInputElement).checked);
        return;
      }
    });

    root.addEventListener('submit', (ev: Event) => {
      const form = (ev.target as HTMLElement | null)?.closest('form') as HTMLFormElement | null;
      if (!form) return;
      if (form.id === 'codex-import-json-form') {
        ev.preventDefault();
        if (state.codexImporting) return;
        const textEl = form.querySelector('#codex-import-json-text') as HTMLTextAreaElement | null;
        const labelEl = form.querySelector('#codex-import-json-label') as HTMLInputElement | null;
        const rawJson = (textEl?.value ?? state.codexImportJsonText ?? '').trim();
        const label = (labelEl?.value ?? state.codexImportJsonLabel ?? '').trim();
        if (!rawJson) return;
        state.codexImporting = true;
        state.enginesNote = '';
        state.enginesNoteErr = false;
        render(true);
        void importCodexAuthJsonApi(rawJson, label || undefined)
          .then(async (res) => {
            if (!res?.ok) throw new Error(res?.message || res?.error || 'Import failed');
            state.codexAccounts = Array.isArray(res.accounts) ? res.accounts : state.codexAccounts;
            state.codexAccountsStrategy = res.strategy || state.codexAccountsStrategy;
            state.codexActiveAccountId = res.active_account_id || state.codexActiveAccountId;
            state.codexImportJsonOpen = false;
            state.codexImportJsonText = '';
            state.codexImportJsonLabel = '';
            state.enginesNote = t('codexAcctImportedOk');
            state.enginesNoteErr = false;
            await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
          })
          .catch((err) => {
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
          })
          .finally(() => {
            state.codexImporting = false;
            render(true);
          });
        return;
      }
      if (form.id === 'scheme-name-form' && state.responsibilities) {
        ev.preventDefault();
        const inp = form.querySelector('#scheme-name-input') as HTMLInputElement | null;
        const name = (inp?.value || '').trim().slice(0, 40);
        if (!name) return;
        const mode = form.dataset.mode === 'rename' ? 'rename' : 'create';
        const templates = state.responsibilities.custom_templates || [];
        if (mode === 'rename') {
          const tid = form.dataset.templateId || '';
          const dup = templates.some((tpl) => tpl.id !== tid && tpl.name.toLowerCase() === name.toLowerCase());
          if (dup) {
            showRespToast(t('schemeDuplicateName'), true);
            return;
          }
          const now = new Date().toISOString();
          const nextTemplates = templates.map((tpl) => (
            tpl.id === tid ? { ...tpl, name, updated_at: now } : tpl
          ));
          state.respSchemeNameDraft = '';
          state.respTemplateRenamingId = '';
          void saveTemplatesOnly(nextTemplates, { customNote: t('saved') });
          return;
        }
        if (templates.some((tpl) => tpl.name.toLowerCase() === name.toLowerCase())) {
          showRespToast(t('schemeDuplicateName'), true);
          return;
        }
        const wb = resolveWorkbenchState(state);
        const now = new Date().toISOString();
        const newRules = wb.viewingRules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
        const newTemplate: CustomResponsibilityTemplate = {
          id: `tpl-${Date.now()}`,
          name,
          usage_priority: wb.viewingPriority,
          fallback_owner: wb.isViewingBuiltin && wb.activeBuiltin
            ? (wb.activeBuiltin.id === 'budget' ? 'worker' : 'host')
            : (wb.activeCustom?.fallback_owner || state.responsibilities.fallback_owner || 'host'),
          rules: newRules,
          created_at: now,
          updated_at: now,
        };
        state.respSchemeNameDraft = '';
        state.respTemplateCreating = false;
        const promoteUnsavedGlobal = wb.viewingKey === 'custom:unsaved' && wb.globalKey === 'custom:unsaved';
        if (promoteUnsavedGlobal) {
          const { user_guidelines: _keepServerGuidelines, ...restResp } = state.responsibilities;
          const nextCfg: ResponsibilityConfig = {
            ...restResp,
            preset: 'custom',
            active_template_id: newTemplate.id,
            custom_templates: [...templates, newTemplate],
            usage_priority: wb.viewingPriority,
            fallback_owner: newTemplate.fallback_owner!,
            rules: newRules,
          };
          const clearPriorityDraft = (key: string) => {
            if (state.respDraftPriorityByKey[key] === undefined) return;
            const nextPriMap = { ...state.respDraftPriorityByKey };
            delete nextPriMap[key];
            state.respDraftPriorityByKey = nextPriMap;
          };
          clearPriorityDraft(`tpl:${newTemplate.id}`);
          clearPriorityDraft('custom:unsaved');
          void saveResponsibilitiesObject(nextCfg, {
            preserveTemplates: false,
            customNote: t('schemeSavedToast'),
            onSuccess: () => {
              const nextDrafts = { ...state.respDraftRulesByKey };
              delete nextDrafts['custom:unsaved'];
              state.respDraftRulesByKey = nextDrafts;
              const nextPriMap = { ...state.respDraftPriorityByKey };
              delete nextPriMap['custom:unsaved'];
              delete nextPriMap[`tpl:${newTemplate.id}`];
              state.respDraftPriorityByKey = nextPriMap;
              state.respViewingKey = `tpl:${newTemplate.id}`;
            },
          });
          return;
        }
        if (wb.viewingPriority !== wb.globalPriority) {
          state.respDraftPriorityByKey = {
            ...state.respDraftPriorityByKey,
            [`tpl:${newTemplate.id}`]: wb.viewingPriority,
          };
        }
        void saveTemplatesOnly([...templates, newTemplate], {
          nextViewingKey: `tpl:${newTemplate.id}`,
          ...((wb.isViewingBuiltin || wb.viewingKey === 'custom:unsaved')
            ? { clearDraftKey: wb.viewingKey, submittedRules: wb.viewingRules }
            : {}),
          customNote: t('schemeSavedToast'),
          onSuccess: () => {
            if (state.respDraftPriorityByKey['custom:unsaved'] === undefined) return;
            const nextPriMap = { ...state.respDraftPriorityByKey };
            delete nextPriMap['custom:unsaved'];
            state.respDraftPriorityByKey = nextPriMap;
          },
        });
        return;
      }
      if (form.id === 'lane-quick-form' && state.responsibilities) {
        ev.preventDefault();
        const targetStr = form.dataset.target || (form.dataset.lane ? (form.dataset.lane === 'host' ? 'host' : `worker|${form.dataset.lane}||`) : 'worker|auto||');
        const inp = form.querySelector('#lane-quick-input') as HTMLInputElement | null;
        const label = (inp?.value || '').trim();
        if (!label) return;
        const rules = resolveWorkbenchState(state).viewingRules;
        const maxPri = rules.reduce((m, r) => Math.max(m, r.priority || 0), 0);
        const baseRule: ResponsibilityRule = applyTargetToRule({
          id: `rule-${Date.now()}`,
          name: label,
          enabled: true,
          priority: maxPri + 10,
          match_description: label,
          path_globs: [],
          owner: 'worker',
          backend: 'auto',
          gateway_id: '',
          model: '',
          sandbox: 'workspace-write',
          reasoning_effort: '',
          strict_guard: false,
          notes: '',
        }, targetStr);
        state.respQuickAddTarget = '';
        state.respQuickAddLane = null;
        updateDraftRules([...rules, baseRule]);
        return;
      }
      if (form.id === 'resp-role-form' && state.responsibilities && state.respEditingRole) {
        ev.preventDefault();
        const fd = new FormData(form);
        const nameVal = String(fd.get('name') || '').trim();
        if (!nameVal) return;
        const descVal = String(fd.get('match_description') || '').trim();
        const notesVal = String(fd.get('notes') || '').trim();
        const nextDraft = {
          ...state.respEditingRole,
          name: nameVal,
          match_description: descVal || nameVal,
          notes: notesVal,
        };
        const baseRules = resolveWorkbenchState(state).viewingRules;
        const nextRules = commitRoleEditDraft(baseRules, nextDraft, state);
        if (!hasEnabledInLane(nextRules, 'host')) {
          showAgyKeepOneError();
          return;
        }
        updateDraftRules(nextRules);
        return;
      }
      if (form.id === 'resp-rule-form' && state.responsibilities && state.respEditingRule) {
        ev.preventDefault();
        const fd = new FormData(form);
        const nameVal = String(fd.get('name') || '').trim();
        const descVal = String(fd.get('match_description') || '').trim();
        const routeRaw = fd.has('route_target') ? String(fd.get('route_target') || 'host') : '';
        const routed = routeRaw ? decodeRouteTarget(routeRaw) : null;
        const roCheck = form.querySelector('input[name="read_only"]') as HTMLInputElement | null;
        const resolvedSandbox: SandboxMode = state.respEditingRule.owner === 'host'
          ? state.respEditingRule.sandbox
          : roCheck
            ? (roCheck.checked ? 'read-only' : 'workspace-write')
            : (fd.has('sandbox')
                ? (String(fd.get('sandbox') || 'workspace-write') as SandboxMode)
                : state.respEditingRule.sandbox);
        const groupRaw = fd.has('exclusive_group')
          ? String(fd.get('exclusive_group') || '').trim()
          : String(state.respEditingRule.exclusive_group || '').trim();
        const safeGroup = state.respEditingRule.owner === 'host' || routed?.owner === 'host' ? '' : groupRaw;
        if (
          safeGroup
          && (
            safeGroup === '.'
            || safeGroup === '..'
            || safeGroup.includes('..')
            || !/^[A-Za-z0-9._-]{1,128}$/.test(safeGroup)
            || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(safeGroup)
          )
        ) {
          showRespToast(t('rolesRuleExclusiveGroupInvalid'), true);
          return;
        }
        const updatedRule: ResponsibilityRule = {
          ...state.respEditingRule,
          name: nameVal,
          match_description: descVal || nameVal || state.respEditingRule.match_description,
          path_globs: state.respEditingRule.path_globs || [],
          ...(routed || {}),
          sandbox: resolvedSandbox,
          reasoning_effort: fd.has('reasoning_effort')
            ? String(fd.get('reasoning_effort') || '')
            : state.respEditingRule.reasoning_effort,
          strict_guard: false,
          notes: String(fd.get('notes') || '').trim(),
        };
        if (safeGroup) updatedRule.exclusive_group = safeGroup;
        else delete updatedRule.exclusive_group;
        let adjustedEffortNote: string | undefined;
        if (updatedRule.owner === 'host') {
          updatedRule.reasoning_effort = '';
          updatedRule.sandbox = 'workspace-write';
          delete updatedRule.exclusive_group;
        } else {
          const effortInfo = collectRuleEffortChoices(updatedRule, state);
          if (effortInfo.currentUnsupported) {
            updatedRule.reasoning_effort = effortInfo.suggestedEffort;
            adjustedEffortNote = t('respEffortAutoAdjusted', fmtEffort(effortInfo.suggestedEffort, state.lang));
          }
        }
        state.openHubMenu = '';
        const baseRules = resolveWorkbenchState(state).viewingRules;
        const existingIdx = baseRules.findIndex((r) => r.id === updatedRule.id);
        const nextRules = existingIdx >= 0
          ? baseRules.map((r, i) => (i === existingIdx ? updatedRule : r))
          : [...baseRules, updatedRule];
        if (!hasEnabledInLane(nextRules, 'host')) {
          showAgyKeepOneError();
          return;
        }
        updateDraftRules(nextRules, adjustedEffortNote);
        return;
      }
      if (form.id === 'dsh-provider-form' && state.dshProviderDraft) {
        ev.preventDefault();
        const draft = state.dshProviderDraft;
        const name = draft.name.trim() || PROVIDER_TEMPLATES[draft.template]?.default_name || 'DSH Provider';
        const baseUrl = draft.base_url.trim();
        if (!baseUrl) {
          state.gatewayNote = 'Base URL required';
          state.gatewayNoteErr = true;
          render(true);
          return;
        }
        const rawSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'dsh-provider';
        const id = draft.isNew
          ? `${rawSlug}-${Date.now().toString(36).slice(-4)}`
          : (draft.id || rawSlug);
        const pendingManual = draft.manual_model_input.trim();
        const models = draft.selected_models.length > 0
          ? draft.selected_models
          : (pendingManual ? [pendingManual] : (draft.discovered_models.length > 0 ? [draft.discovered_models[0]] : []));
        const trimmedKey = draft.api_key.trim();
        const trimmedQuotaToken = (draft.quota_token || '').trim();
        const authType = trimmedKey
          ? ('secret' as const)
          : (!draft.isNew && draft.auth_type ? draft.auth_type : ('secret' as const));
        const secretRef = draft.isNew
          ? `gw:${id}`
          : (trimmedKey
              ? (draft.auth_type === 'secret' && draft.secret_ref ? draft.secret_ref : `gw:${id}`)
              : (draft.secret_ref || `gw:${id}`));
        const payload = {
          id,
          name,
          protocol: draft.protocol,
          base_url: baseUrl,
          auth_type: authType,
          secret_ref: secretRef,
          default_model: models[0] || '',
          models,
          ...(draft.extra_headers && Object.keys(draft.extra_headers).length > 0
            ? { extra_headers: draft.extra_headers }
            : {}),
          preferred_backend: 'dsh' as const,
          enabled: draft.isNew ? true : draft.enabled,
          max_concurrency: Number.isFinite(draft.max_concurrency) && (draft.max_concurrency ?? 0) > 0
            ? Math.floor(draft.max_concurrency!)
            : 0,
          quota_url: (draft.quota_url || '').trim(),
          ...(trimmedQuotaToken ? { quota_token: trimmedQuotaToken } : {}),
          ...(draft.clear_quota_token ? { clear_quota_token: true } : {}),
          ...(draft.deepseek_official !== undefined ? { deepseek_official: Boolean(draft.deepseek_official) } : {}),
          ...(trimmedKey ? { api_key: trimmedKey } : {}),
        };
        state.gatewayNote = t('dshSavingBtn');
        state.gatewayNoteErr = false;
        render(true);
        void saveGatewayApi(payload)
          .then(async (res) => {
            if (!res?.ok) throw new Error('Save failed');
            state.gateways = res.gateways;
            state.defaultGatewayId = res.default_gateway_id;
            state.contextBudget = null;
            state.dshProviderDraft = null;
            state.detailMode = 'run';
            state.mobilePane = 'master';
            state.gatewayNote = '';
            state.gatewayNoteErr = false;
            state.enginesNote = t('saved');
            state.enginesNoteErr = false;
            await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
          })
          .catch((err) => {
            state.gatewayNote = err instanceof Error ? err.message : String(err);
            state.gatewayNoteErr = true;
          })
          .finally(() => render(true));
      }
      if (form.id === 'dsh-pool-form' && state.dshPoolDraft) {
        ev.preventDefault();
        const draft = state.dshPoolDraft;
        const name = draft.name.trim();
        const modelAlias = draft.model_alias.trim();
        const members = draft.members
          .map((m) => ({
            ...(m.id ? { id: m.id } : {}),
            gateway_id: m.gateway_id.trim(),
            model: m.model.trim(),
            enabled: m.enabled,
            max_concurrency: Number.isFinite(m.max_concurrency) && m.max_concurrency > 0
              ? Math.floor(m.max_concurrency)
              : 0,
          }))
          .filter((m) => m.gateway_id && m.model);
        if (!name) {
          setDshPoolNote(t('dshPoolErrNameRequired'), true);
          render(true);
          return;
        }
        if (!modelAlias) {
          setDshPoolNote(t('dshMappingErrAliasRequired'), true);
          render(true);
          return;
        }
        if (members.length === 0) {
          setDshPoolNote(t('dshMappingErrMembersRequired'), true);
          render(true);
          return;
        }
        const rawSlug = ((name || modelAlias).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'dsh-pool');
        const id = draft.isNew || !draft.id
          ? `${rawSlug}-${Date.now().toString(36).slice(-4)}`
          : draft.id;
        setDshPoolNote(t('dshMappingSavingBtn'));
        render(true);
        void saveDshPool({
          id,
          name: name || modelAlias,
          model_alias: modelAlias,
          strategy: draft.strategy === 'inherit' ? 'inherit' : normalizeDshPoolStrategy(draft.strategy),
          enabled: draft.enabled,
          members,
        })
          .then(async (res) => {
            if (!res?.ok) throw new Error(res?.message || res?.error || 'Save failed');
            applyUnifiedPoolPayload(res);
            state.dshPoolDraft = null;
            state.detailMode = 'run';
            state.mobilePane = 'master';
            setDshPoolNote(t('dshMappingSavedOk'));
            state.imeComposing = false;
            deferredDshDrillPatch = false;
            await Promise.all([loadEnginesOverview(), loadDoctor(true)]);
          })
          .catch((err) => {
            setDshPoolNote(err instanceof Error ? err.message : String(err), true);
          })
          .finally(() => render(true));
      }
    });

    // Drag-and-drop ordering for Config roles (whole units + fallback sub-rows + editor executors) & Codex account pool
    let dragRuleId = '';
    let dragRuleGroup = '';
    let dragUnitKey = '';
    let dragExecId = '';
    let dragCodexAcctId = '';
    let dragDshPoolMemberId = '';
    let dragDshPoolId = '';
    const clearDropIndicators = () => {
      root.querySelectorAll('.is-drag-over, .is-drop-before, .is-drop-after').forEach((el) => {
        el.classList.remove('is-drag-over', 'is-drop-before', 'is-drop-after');
      });
    };
    root.addEventListener('dragstart', (ev: DragEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      if (targetEl?.closest?.('input, button, select, textarea, .lane-editor, .hub-popover-menu')) {
        ev.preventDefault();
        return;
      }
      const acctRow = targetEl?.closest('[data-drag-codex-account]') as HTMLElement | null;
      if (acctRow && acctRow.dataset.dragCodexAccount) {
        dragCodexAcctId = acctRow.dataset.dragCodexAccount;
        acctRow.classList.add('is-dragging');
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', dragCodexAcctId);
        }
        return;
      }
      const poolMemberRow = targetEl?.closest('[data-drag-dsh-gateway]') as HTMLElement | null;
      if (poolMemberRow && poolMemberRow.dataset.dragDshGateway) {
        dragDshPoolMemberId = poolMemberRow.dataset.dragDshGateway;
        dragDshPoolId = '';
        poolMemberRow.classList.add('is-dragging');
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', dragDshPoolMemberId);
        }
        return;
      }
      const execRow = targetEl?.closest('[data-drag-exec-id]') as HTMLElement | null;
      if (execRow && execRow.dataset.dragExecId && execRow.getAttribute('draggable') === 'true') {
        dragExecId = execRow.dataset.dragExecId;
        dragRuleId = '';
        dragRuleGroup = '';
        dragUnitKey = '';
        state.openHubMenu = '';
        execRow.classList.add('is-dragging');
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', dragExecId);
        }
        return;
      }
      const row = targetEl?.closest('[data-drag-rule-id][data-drag-group]') as HTMLElement | null;
      if (row && row.dataset.dragRuleId && row.dataset.dragGroup) {
        dragRuleId = row.dataset.dragRuleId;
        dragRuleGroup = row.dataset.dragGroup;
        dragUnitKey = '';
        state.openHubMenu = '';
        row.classList.add('is-dragging');
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', dragRuleId);
        }
        return;
      }
      const unitRow = targetEl?.closest('[data-drag-unit]') as HTMLElement | null;
      if (!unitRow || !unitRow.dataset.dragUnit || unitRow.getAttribute('draggable') !== 'true') return;
      dragUnitKey = unitRow.dataset.dragUnit;
      dragRuleId = '';
      dragRuleGroup = '';
      state.openHubMenu = '';
      unitRow.classList.add('is-dragging');
      if (ev.dataTransfer) {
        ev.dataTransfer.effectAllowed = 'move';
        ev.dataTransfer.setData('text/plain', dragUnitKey);
      }
    });
    root.addEventListener('dragend', () => {
      dragRuleId = '';
      dragRuleGroup = '';
      dragUnitKey = '';
      dragExecId = '';
      dragCodexAcctId = '';
      dragDshPoolMemberId = '';
      dragDshPoolId = '';
      root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
      clearDropIndicators();
    });
    root.addEventListener('dragover', (ev: DragEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      if (ev.dataTransfer?.types?.includes('Files')) {
        const dropComposer = targetEl?.closest('[data-composer-drop]') as HTMLElement | null;
        if (dropComposer) {
          ev.preventDefault();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
          dropComposer.classList.add('is-drag-over');
          return;
        }
      }
      if (dragCodexAcctId) {
        const dropAcct = targetEl?.closest('[data-drop-codex-account]') as HTMLElement | null;
        if (!dropAcct || dropAcct.dataset.dropCodexAccount === dragCodexAcctId) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
        root.querySelectorAll('.is-drag-over').forEach((el) => {
          if (el !== dropAcct) el.classList.remove('is-drag-over');
        });
        dropAcct.classList.add('is-drag-over');
        return;
      }
      if (dragDshPoolMemberId) {
        const dropMember = targetEl?.closest('[data-drop-dsh-gateway]') as HTMLElement | null;
        if (!dropMember || dropMember.dataset.dropDshGateway === dragDshPoolMemberId) return;
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
        root.querySelectorAll('.is-drag-over').forEach((el) => {
          if (el !== dropMember) el.classList.remove('is-drag-over');
        });
        dropMember.classList.add('is-drag-over');
        return;
      }
      if (dragExecId) {
        const dstExec = targetEl?.closest('[data-drag-exec-id]') as HTMLElement | null;
        if (dstExec && dstExec.dataset.dragExecId && dstExec.dataset.dragExecId !== dragExecId) {
          ev.preventDefault();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
          const rect = dstExec.getBoundingClientRect();
          const placeAfter = ev.clientY > rect.top + rect.height / 2;
          clearDropIndicators();
          dstExec.classList.add(placeAfter ? 'is-drop-after' : 'is-drop-before');
          return;
        }
      }
      if (dragRuleId && dragRuleGroup) {
        const dstRow = targetEl?.closest('[data-drag-rule-id]') as HTMLElement | null;
        if (dstRow && dstRow.dataset.dragGroup === dragRuleGroup && dstRow.dataset.dragRuleId !== dragRuleId) {
          ev.preventDefault();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
          const rect = dstRow.getBoundingClientRect();
          const placeAfter = ev.clientY > rect.top + rect.height / 2;
          clearDropIndicators();
          dstRow.classList.add(placeAfter ? 'is-drop-after' : 'is-drop-before');
          return;
        }
      }
      if (dragUnitKey) {
        const dstUnit = targetEl?.closest('[data-drag-unit]') as HTMLElement | null;
        if (dstUnit && dstUnit.dataset.dragUnit && dstUnit.dataset.dragUnit !== dragUnitKey) {
          ev.preventDefault();
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
          const rect = dstUnit.getBoundingClientRect();
          const placeAfter = ev.clientY > rect.top + rect.height / 2;
          clearDropIndicators();
          dstUnit.classList.add(placeAfter ? 'is-drop-after' : 'is-drop-before');
          return;
        }
      }
      const dropEl = targetEl?.closest('[data-drop-target]') as HTMLElement | null;
      if (!dropEl || !dragRuleId) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
      clearDropIndicators();
      dropEl.classList.add('is-drag-over');
    });
    root.addEventListener('dragleave', (ev: DragEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      const dropComposer = targetEl?.closest('[data-composer-drop]') as HTMLElement | null;
      if (dropComposer && !dropComposer.contains(ev.relatedTarget as Node | null)) {
        dropComposer.classList.remove('is-drag-over');
      }
      const dropAcct = targetEl?.closest('[data-drop-codex-account]') as HTMLElement | null;
      if (dropAcct && !dropAcct.contains(ev.relatedTarget as Node | null)) {
        dropAcct.classList.remove('is-drag-over');
      }
      const dropMember = targetEl?.closest('[data-drop-dsh-gateway]') as HTMLElement | null;
      if (dropMember && !dropMember.contains(ev.relatedTarget as Node | null)) {
        dropMember.classList.remove('is-drag-over');
      }
      const dstExec = targetEl?.closest('[data-drag-exec-id]') as HTMLElement | null;
      if (dstExec && !dstExec.contains(ev.relatedTarget as Node | null)) {
        dstExec.classList.remove('is-drop-before', 'is-drop-after');
      }
      const dstRow = targetEl?.closest('[data-drag-rule-id]') as HTMLElement | null;
      if (dstRow && !dstRow.contains(ev.relatedTarget as Node | null)) {
        dstRow.classList.remove('is-drop-before', 'is-drop-after');
      }
      const dstUnit = targetEl?.closest('[data-drag-unit]') as HTMLElement | null;
      if (dstUnit && !dstUnit.contains(ev.relatedTarget as Node | null)) {
        dstUnit.classList.remove('is-drop-before', 'is-drop-after');
      }
      const dropEl = targetEl?.closest('[data-drop-target]') as HTMLElement | null;
      if (dropEl && !dropEl.contains(ev.relatedTarget as Node | null)) {
        dropEl.classList.remove('is-drag-over');
      }
    });
    root.addEventListener('drop', (ev: DragEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      if (ev.dataTransfer?.types?.includes('Files')) {
        const dropComposer = targetEl?.closest('[data-composer-drop]') as HTMLElement | null;
        root.querySelectorAll('.composer.is-drag-over').forEach((el) => el.classList.remove('is-drag-over'));
        if (dropComposer && ev.dataTransfer.files?.length) {
          ev.preventDefault();
          const composer = dropComposer.dataset.composerDrop === 'direct' ? 'direct' : 'followup';
          addComposerImages(composer, ev.dataTransfer.files);
          return;
        }
      }
      if (dragCodexAcctId) {
        const dropAcct = targetEl?.closest('[data-drop-codex-account]') as HTMLElement | null;
        clearDropIndicators();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        const srcId = dragCodexAcctId;
        const dstId = dropAcct?.dataset.dropCodexAccount || '';
        dragCodexAcctId = '';
        if (!dstId || srcId === dstId) return;
        ev.preventDefault();
        const sorted = [...(state.codexAccounts || [])].sort((a, b) => a.order - b.order);
        const fromIdx = sorted.findIndex((a) => a.id === srcId);
        const toIdx = sorted.findIndex((a) => a.id === dstId);
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
        const [moved] = sorted.splice(fromIdx, 1);
        sorted.splice(toIdx, 0, moved);
        const nextIds = sorted.map((a) => a.id);
        state.codexAccounts = sorted.map((a, idx) => ({ ...a, order: idx }));
        state.codexAccountsBusyId = srcId;
        render(true);
        void updateCodexAccountApi({ reorder: nextIds })
          .then((res) => {
            if (res?.ok) state.codexAccounts = res.accounts;
          })
          .catch((err) => {
            state.enginesNote = err instanceof Error ? err.message : String(err);
            state.enginesNoteErr = true;
          })
          .finally(() => {
            state.codexAccountsBusyId = '';
            render(true);
          });
        return;
      }
      if (dragDshPoolMemberId) {
        const dropMember = targetEl?.closest('[data-drop-dsh-gateway]') as HTMLElement | null;
        clearDropIndicators();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        const srcId = dragDshPoolMemberId;
        const dstId = dropMember?.dataset.dropDshGateway || '';
        dragDshPoolMemberId = '';
        dragDshPoolId = '';
        if (!dstId || srcId === dstId) return;
        ev.preventDefault();
        const sorted = sortedDshProviders(state);
        const fromIdx = sorted.findIndex((g) => g.id === srcId);
        const toIdx = sorted.findIndex((g) => g.id === dstId);
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
        const next = [...sorted];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        void runDshGatewayReorder(next.map((g) => g.id));
        return;
      }
      if (dragExecId) {
        const dstExec = targetEl?.closest('[data-drag-exec-id]') as HTMLElement | null;
        const srcId = dragExecId;
        dragExecId = '';
        const placeAfter = dstExec ? ev.clientY > dstExec.getBoundingClientRect().top + dstExec.getBoundingClientRect().height / 2 : false;
        clearDropIndicators();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        if (dstExec && dstExec.dataset.dragExecId && dstExec.dataset.dragExecId !== srcId && state.respEditingRole) {
          ev.preventDefault();
          syncRoleEditorInputsFromDom();
          const list = [...state.respEditingRole.executors];
          const srcIdx = list.findIndex((ex) => ex.id === srcId);
          if (srcIdx >= 0) {
            const [moved] = list.splice(srcIdx, 1);
            const dstIdx = list.findIndex((ex) => ex.id === dstExec.dataset.dragExecId);
            if (dstIdx >= 0) {
              list.splice(placeAfter ? dstIdx + 1 : dstIdx, 0, moved);
              state.respEditingRole.executors = list;
              render(true);
            }
          }
        }
        return;
      }
      if (dragRuleId && dragRuleGroup) {
        const dstRow = targetEl?.closest('[data-drag-rule-id]') as HTMLElement | null;
        const rid = dragRuleId;
        const rGroup = dragRuleGroup;
        dragRuleId = '';
        dragRuleGroup = '';
        dragUnitKey = '';
        const placeAfter = dstRow ? ev.clientY > dstRow.getBoundingClientRect().top + dstRow.getBoundingClientRect().height / 2 : false;
        clearDropIndicators();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        if (dstRow && dstRow.dataset.dragGroup === rGroup && dstRow.dataset.dragRuleId && dstRow.dataset.dragRuleId !== rid && state.responsibilities) {
          ev.preventDefault();
          const wb = resolveWorkbenchState(state);
          updateDraftRules(reorderRuleInGroup(wb.viewingRules, rid, dstRow.dataset.dragRuleId, placeAfter ? 'after' : 'before'));
        }
        return;
      }
      if (dragUnitKey) {
        const dstUnit = targetEl?.closest('[data-drag-unit]') as HTMLElement | null;
        const srcKey = dragUnitKey;
        dragUnitKey = '';
        dragRuleId = '';
        dragRuleGroup = '';
        const placeAfter = dstUnit ? ev.clientY > dstUnit.getBoundingClientRect().top + dstUnit.getBoundingClientRect().height / 2 : false;
        clearDropIndicators();
        root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
        if (dstUnit && dstUnit.dataset.dragUnit && dstUnit.dataset.dragUnit !== srcKey && state.responsibilities) {
          ev.preventDefault();
          const wb = resolveWorkbenchState(state);
          updateDraftRules(reorderRoleUnits(wb.viewingRules, srcKey, dstUnit.dataset.dragUnit, placeAfter ? 'after' : 'before'));
        }
        return;
      }
      const dropEl = targetEl?.closest('[data-drop-target]') as HTMLElement | null;
      clearDropIndicators();
      root.querySelectorAll('.is-dragging').forEach((el) => el.classList.remove('is-dragging'));
      if (!dropEl || !dragRuleId || !state.responsibilities) {
        dragRuleId = '';
        dragRuleGroup = '';
        dragUnitKey = '';
        return;
      }
      ev.preventDefault();
      const targetStr = dropEl.dataset.dropTarget;
      const rid = dragRuleId;
      dragRuleId = '';
      dragRuleGroup = '';
      dragUnitKey = '';
      if (!targetStr) return;
      handleRuleRouteTransfer(rid, targetStr);
    });

    root.addEventListener('paste', (ev: ClipboardEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      const dropComposer = targetEl?.closest('[data-composer-drop]') as HTMLElement | null;
      const isDirectInput = targetEl?.id === 'direct-prompt-input' || dropComposer?.dataset.composerDrop === 'direct';
      const isFollowupInput = targetEl?.id === 'followup-input' || dropComposer?.dataset.composerDrop === 'followup';
      if (!isDirectInput && !isFollowupInput) return;
      const cd = ev.clipboardData;
      if (!cd) return;
      const imgFiles: File[] = [];
      if (cd.items && cd.items.length > 0) {
        for (const item of Array.from(cd.items)) {
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) imgFiles.push(file);
          }
        }
      }
      if (imgFiles.length === 0 && cd.files && cd.files.length > 0) {
        for (const file of Array.from(cd.files)) {
          if (file.type.startsWith('image/')) imgFiles.push(file);
        }
      }
      if (imgFiles.length === 0) return;
      ev.preventDefault();
      addComposerImages(isDirectInput ? 'direct' : 'followup', imgFiles);
    });

    root.addEventListener('error', (ev: Event) => {
      const img = ev.target as HTMLImageElement | null;
      if (!img || img.tagName !== 'IMG' || !img.classList?.contains('md-img')) return;
      const wrap = img.closest('.md-img-wrap') as HTMLElement | null;
      const alt = img.getAttribute('alt') || t('imageLoadFailed');
      const fallback = document.createElement('span');
      fallback.className = 'media-img-err';
      fallback.title = img.getAttribute('src') || '';
      fallback.textContent = alt;
      if (wrap) {
        wrap.replaceWith(fallback);
      } else {
        img.replaceWith(fallback);
      }
    }, true);

    root.addEventListener('scroll', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (target.classList?.contains('work-sub-body') && target.dataset?.reasonKey) {
        handleReasoningBodyScroll(target);
        return;
      }
      if (target.id !== 'region-detail-stream') return;
      const dist = target.scrollHeight - target.clientHeight - target.scrollTop;
      const nearBottom = dist < 48;
      const inCollapseAnchor = Date.now() < collapseAnchorUntil;
      const following = inCollapseAnchor ? false : (nearBottom || (followTarget !== null && target.scrollTop > lastStreamTop));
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
      imeEndedAt = Date.now();
      state.imeComposing = false;
      const target = ev.target as HTMLElement | null;
      if (target && target.id === 'session-search-input') {
        state.searchQuery = (target as HTMLInputElement).value;
        render();
      } else if (target && target.id === 'review-filter-input') {
        state.reviewFilter = (target as HTMLInputElement).value;
        render();
      } else if (target && target.id === 'dsh-model-search' && state.dshProviderDraft) {
        state.dshProviderDraft.model_search = (target as HTMLInputElement).value;
        if (deferredDshDrillPatch) render(true);
        else patchDshModelList();
      } else if (deferredDshDrillPatch) {
        render(true);
      }
    });

    root.addEventListener('input', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const dshPoolField = target.getAttribute?.('data-dsh-pool-field');
      if (dshPoolField && state.dshPoolDraft) {
        const val = (target as HTMLInputElement).value;
        if (dshPoolField === 'name') state.dshPoolDraft.name = val;
        else if (dshPoolField === 'model_alias') state.dshPoolDraft.model_alias = val;
        return;
      }

      if (target.getAttribute?.('data-dsh-pool-member') === 'max_concurrency' && state.dshPoolDraft) {
        const idx = Number(target.getAttribute('data-idx'));
        const member = Number.isInteger(idx) ? state.dshPoolDraft.members[idx] : undefined;
        if (member) {
          const raw = Number((target as HTMLInputElement).value);
          member.max_concurrency = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
        }
        return;
      }

      const dshField = target.getAttribute?.('data-dsh-field');
      if (dshField && state.dshProviderDraft) {
        const val = (target as HTMLInputElement).value;
        if (dshField === 'name') state.dshProviderDraft.name = val;
        else if (dshField === 'base_url') {
          state.dshProviderDraft.base_url = val;
          scheduleDshAutoProbe(false);
        } else if (dshField === 'api_key') {
          state.dshProviderDraft.api_key = val;
          scheduleDshAutoProbe(false);
        } else if (dshField === 'max_concurrency') {
          const raw = Number(val);
          state.dshProviderDraft.max_concurrency = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
        } else if (dshField === 'quota_url') {
          state.dshProviderDraft.quota_url = val.trim();
        } else if (dshField === 'quota_token') {
          state.dshProviderDraft.quota_token = val;
        } else if (dshField === 'model_search') {
          state.dshProviderDraft.model_search = val;
          if (!state.imeComposing) patchDshModelList();
        } else if (dshField === 'manual_model_input') state.dshProviderDraft.manual_model_input = val;
        return;
      }
      if (target.id === 'codex-import-json-text') {
        state.codexImportJsonText = (target as HTMLTextAreaElement).value;
        return;
      }
      if (target.id === 'codex-import-json-label') {
        state.codexImportJsonLabel = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'settings-timeout-input') {
        state.settingsTimeoutDraft = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'guard-dir-input') {
        state.guardDirDraft = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'resp-guidelines-textarea') {
        const nextVal = (target as HTMLTextAreaElement).value;
        state.respGuidelinesDraft = nextVal;
        const countEl = getElById('resp-guidelines-count');
        if (countEl) {
          countEl.textContent = `${nextVal.length} / ${USER_GUIDELINES_MAX_CHARS}`;
          countEl.classList.toggle('is-near', nextVal.length >= USER_GUIDELINES_MAX_CHARS * 0.9 && nextVal.length < USER_GUIDELINES_MAX_CHARS);
          countEl.classList.toggle('is-full', nextVal.length >= USER_GUIDELINES_MAX_CHARS);
        }
        return;
      }
      if (target.id === 'scheme-name-input') {
        state.respSchemeNameDraft = (target as HTMLInputElement).value;
        return;
      }
      const browserUrlSid = target.dataset?.browserUrlInput || '';
      if (browserUrlSid) {
        state.browserUrlDrafts ??= {};
        state.browserUrlDrafts[browserUrlSid] = (target as HTMLInputElement).value;
        return;
      }
      if (target.id === 'direct-prompt-input') {
        state.directPrompt = (target as HTMLTextAreaElement).value;
        syncDirectComposerHeight();
        return;
      }
      if (target.id === 'direct-cd-input') {
        state.directCd = (target as HTMLInputElement).value;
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

    root.addEventListener('focusout', (ev: Event) => {
      if (state.imeComposing) {
        state.imeComposing = false;
        const target = ev.target as HTMLElement | null;
        if (target && target.id === 'dsh-model-search' && state.dshProviderDraft) {
          state.dshProviderDraft.model_search = (target as HTMLInputElement).value;
          if (!deferredDshDrillPatch) {
            patchDshModelList();
          }
        }
      }
      if (deferredConfigPatch || deferredStripPatch || deferredEnginesPatch || deferredDshDrillPatch) {
        setTimeout(() => {
          if (deferredConfigPatch || deferredStripPatch || deferredEnginesPatch || deferredDshDrillPatch) {
            render();
          }
        }, 0);
      }
    });

    root.addEventListener('keydown', (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (state.lightbox) return;
      if (ev.key === 'Escape') {
        if (target.id === 'scheme-name-input' || target.closest('#scheme-name-form')) {
          ev.preventDefault();
          state.respSchemeNameDraft = '';
          state.respTemplateCreating = false;
          state.respTemplateRenamingId = '';
          render(true);
          return;
        }
        if (target.id === 'lane-quick-input' || target.closest('#lane-quick-form')) {
          ev.preventDefault();
          state.respQuickAddTarget = '';
          state.respQuickAddLane = null;
          render(true);
          return;
        }
        if (target.closest('#resp-rule-form') || target.closest('#resp-role-form')) {
          ev.preventDefault();
          if (state.openHubMenu) {
            state.openHubMenu = '';
          } else {
            state.respEditingRule = null;
            state.respEditingRole = null;
            state.respIsNewRule = false;
            state.respMigration = null;
          }
          render(true);
          return;
        }
      }
      const browserUrlSid = target.dataset?.browserUrlInput || '';
      if (browserUrlSid && ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        const urlVal = (target as HTMLInputElement).value.trim();
        if (urlVal) {
          void sendBrowserNavigateApi(browserUrlSid, { action: 'goto', url: urlVal }).then((res) => {
            if (applyBrowserHttpSession(browserUrlSid, res?.session)) {
              if (state.browserUrlDrafts) delete state.browserUrlDrafts[browserUrlSid];
              render(true);
            }
          }).catch(() => {});
        }
        return;
      }
      const browserCanvas = target.closest?.('[data-browser-canvas]') as HTMLElement | null;
      if (browserCanvas && target === browserCanvas) {
        const sid = browserCanvas.dataset.browserCanvas || '';
        const sess = sid ? state.browserSessions?.[sid] : undefined;
        if (sid && sess && sess.mode !== 'agent') {
          ev.preventDefault();
          void sendBrowserInputApi(sid, {
            type: ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey ? 'char' : 'keyDown',
            key: ev.key,
            code: ev.code,
            text: ev.key.length === 1 ? ev.key : undefined,
          }).catch(() => {});
        }
        return;
      }
      if (target.id === 'dsh-model-search' && ev.key === 'Enter' && !ev.isComposing && !state.imeComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        return;
      }
      if (target.id === 'dsh-manual-model' && ev.key === 'Enter') {
        ev.preventDefault();
        const addBtn = queryEl('[data-action="dsh-add-manual-model"]');
        addBtn?.click();
        return;
      }
      if (target.id === 'guard-dir-input' && ev.key === 'Enter') {
        ev.preventDefault();
        const addBtn = queryEl('[data-action="add-guard-dir"]');
        addBtn?.click();
        return;
      }
      if (target.id === 'direct-prompt-input' && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        void submitDirectRun();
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
      if (segBar) {
        const poolEl = segBar.closest('.wcy-pool.is-drill') as HTMLElement | null;
        if (poolEl) selectCycleSegment(poolEl, Number(segBar.getAttribute('data-seg-idx')));
      }
    });

    const sendCanvasPointer = (ev: MouseEvent, type: 'mouseDown' | 'mouseUp' | 'mouseWheel') => {
      const target = ev.target as HTMLElement | null;
      const canvas = target?.closest?.('[data-browser-canvas]') as HTMLElement | null;
      if (!canvas) return;
      const sid = canvas.dataset.browserCanvas || '';
      const sess = sid ? state.browserSessions?.[sid] : undefined;
      if (!sid || !sess || sess.mode === 'agent') return;
      const rect = canvas.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      const fw = Number(canvas.dataset.frameW || '1280') || 1280;
      const fh = Number(canvas.dataset.frameH || '800') || 800;
      const x = Math.round(((ev.clientX - rect.left) / rect.width) * fw);
      const y = Math.round(((ev.clientY - rect.top) / rect.height) * fh);
      if (type === 'mouseWheel') {
        const wev = ev as WheelEvent;
        void sendBrowserInputApi(sid, { type: 'mouseWheel', x, y, deltaX: wev.deltaX || 0, deltaY: wev.deltaY || 0 }).catch(() => {});
        return;
      }
      const button = ev.button === 2 ? 'right' : (ev.button === 1 ? 'middle' : 'left');
      if (type === 'mouseDown') canvas.focus({ preventScroll: true });
      void sendBrowserInputApi(sid, { type, x, y, button, clickCount: 1 }).catch(() => {});
    };

    root.addEventListener('mousedown', (ev: MouseEvent) => sendCanvasPointer(ev, 'mouseDown'));
    root.addEventListener('mouseup', (ev: MouseEvent) => sendCanvasPointer(ev, 'mouseUp'));
    root.addEventListener('wheel', (ev: WheelEvent) => sendCanvasPointer(ev, 'mouseWheel'), { passive: true });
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
      if (key.startsWith('reason:')) {
        render(true);
      }
    }, true);

    document.addEventListener('click', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('button, a')) return;
      const summary = target.closest('summary') as HTMLElement | null;
      const details = summary?.parentElement as HTMLDetailsElement | null;
      if (!summary || !details || details.tagName !== 'DETAILS') return;
      if (!details.open) return;
      if (!details.matches('details.worked-block, details.work-tool-group, details.work-sub, details.work-cmd, details.turn-changes-card')) return;
      if (!summary.closest('#region-detail-stream')) return;

      const beforeTop = summary.getBoundingClientRect().top;
      const blockHeight = details.offsetHeight;
      collapseAnchorUntil = Date.now() + 340;

      if (blockHeight > 64) {
        state.stickToBottom = false;
        followTarget = null;
        getElById('region-detail-stream')?.classList.remove('is-following');
        const jumpBtn = getElById('jump-latest-btn');
        if (jumpBtn) {
          const selectedStatus = getSelectedRunRecord(state)?.status;
          jumpBtn.hidden = !(state.hasNewBelow && selectedStatus === 'running' && !state.stickToBottom);
        }
      }

      const compensate = (): void => {
        const streamEl = getElById('region-detail-stream');
        if (!streamEl || !summary.isConnected) return;
        const delta = summary.getBoundingClientRect().top - beforeTop;
        if (Math.abs(delta) > 0.5) {
          streamEl.scrollTop += delta;
          lastStreamTop = streamEl.scrollTop;
        }
      };
      collapseCompensators.set(details, compensate);
      requestAnimationFrame(() => {
        compensate();
        requestAnimationFrame(compensate);
      });
      details.addEventListener('transitionend', compensate, { once: true });
      setTimeout(compensate, 220);
    }, true);

    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || !CSS.supports('selector(::details-content)')) {
      const detailsAnims = new WeakMap<HTMLDetailsElement, Animation>();
      document.addEventListener('click', (ev: Event) => {
        const target = ev.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        if (target.closest('button, a')) return;
        const summary = target.closest('summary') as HTMLElement | null;
        const details = summary?.parentElement as HTMLDetailsElement | null;
        if (!summary || !details || details.tagName !== 'DETAILS') return;
        if (!details.matches('details.worked-block, details.work-tool-group, details.work-sub, details.work-cmd, details.turn-changes-card')) return;
        if (typeof details.animate !== 'function') return;
        if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

        ev.preventDefault();
        detailsAnims.get(details)?.cancel();

        const isClosing = details.open;
        const startHeight = details.offsetHeight;
        if (!isClosing && details.dataset.key?.startsWith('reason:')) {
          const rKey = details.dataset.key;
          state.openKeys.add(rKey);
          state.closedKeys.delete(rKey);
          render(true);
        }
        details.style.overflow = 'hidden';
        details.style.height = `${startHeight}px`;
        if (!isClosing) details.open = true;
        const endHeight = isClosing ? summary.offsetHeight : details.scrollHeight;

        const anim = details.animate(
          { height: [`${startHeight}px`, `${endHeight}px`] },
          { duration: isClosing ? 200 : 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        );
        detailsAnims.set(details, anim);
        anim.onfinish = () => {
          if (detailsAnims.get(details) !== anim) return;
          detailsAnims.delete(details);
          if (isClosing) details.open = false;
          details.style.height = '';
          details.style.overflow = '';
          if (isClosing) {
            collapseCompensators.get(details)?.();
            requestAnimationFrame(() => collapseCompensators.get(details)?.());
          }
        };
        anim.oncancel = () => {
          if (detailsAnims.get(details) !== anim) return;
          detailsAnims.delete(details);
          details.style.height = '';
          details.style.overflow = '';
        };
      });
    }

    document.addEventListener('click', (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (state.quickMenu && (!target || typeof target.closest !== 'function' || !target.closest('.quick-field'))) {
        const clickedFollowupInput = Boolean(target && typeof target.closest === 'function' && target.closest('#followup-input'));
        const clickedDirectInput = Boolean(target && typeof target.closest === 'function' && target.closest('#direct-prompt-input'));
        state.quickMenu = '';
        render(true);
        if (clickedFollowupInput) {
          focusComposerEnd();
        } else if (clickedDirectInput) {
          focusDirectComposerEnd();
        }
      }
      if (state.expandedPrompts.size > 0) {
        const insidePrompt = target && typeof target.closest === 'function'
          ? (target.closest('[data-action="expand-prompt"]') as HTMLElement | null)
          : null;
        const keepId = insidePrompt?.dataset.runId || '';
        let changed = false;
        for (const id of Array.from(state.expandedPrompts)) {
          if (id !== keepId) {
            state.expandedPrompts.delete(id);
            changed = true;
          }
        }
        if (changed) render();
      }
    });

    document.addEventListener('focusout', (ev: FocusEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target || typeof target.matches !== 'function' || !target.matches('.stream-prompt-bubble[data-action="expand-prompt"]')) return;
      const related = ev.relatedTarget as Node | null;
      if (related && target.contains(related)) return;
      const rid = target.dataset.runId || '';
      if (rid && state.expandedPrompts.delete(rid)) {
        render();
      }
    });

    document.addEventListener('keydown', (ev: KeyboardEvent) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && ev.target instanceof HTMLElement && ev.target.matches('.stream-prompt-bubble[data-action="expand-prompt"]')) {
        const rid = ev.target.dataset.runId || '';
        if (rid && !state.expandedPrompts.has(rid)) {
          ev.preventDefault();
          state.expandedPrompts.add(rid);
          render();
          for (const node of Array.from((root ?? document).querySelectorAll<HTMLElement>('[data-action="expand-prompt"]'))) {
            if (node.dataset.runId === rid) {
              node.focus({ preventScroll: true });
              break;
            }
          }
        }
        return;
      }
      if (state.lightbox) {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          state.lightbox = undefined;
          render(true);
          return;
        }
        if (ev.key === 'ArrowLeft' && state.lightbox.items.length > 1) {
          ev.preventDefault();
          const len = state.lightbox.items.length;
          state.lightbox = { ...state.lightbox, index: (state.lightbox.index - 1 + len) % len };
          render(true);
          return;
        }
        if (ev.key === 'ArrowRight' && state.lightbox.items.length > 1) {
          ev.preventDefault();
          const len = state.lightbox.items.length;
          state.lightbox = { ...state.lightbox, index: (state.lightbox.index + 1) % len };
          render(true);
          return;
        }
      }
      if (ev.key === 'Escape') {
        if (ev.isComposing || state.imeComposing || ev.keyCode === 229 || Date.now() - imeEndedAt < 80) return;
        if (state.scopePopover) {
          state.scopePopover = null;
          render(true);
          return;
        }
        if (state.expandedPrompts.size > 0) {
          state.expandedPrompts.clear();
          render();
          return;
        }
        if (state.quickMenu) {
          const wasFollowupMenu =
            state.quickMenu === 'followup-model'
            || state.quickMenu === 'followup-effort'
            || state.quickMenu === 'followup-sandbox';
          const wasDirectMenu =
            state.quickMenu === 'direct-model'
            || state.quickMenu === 'direct-effort'
            || state.quickMenu === 'direct-sandbox';
          state.quickMenu = '';
          render(true);
          if (wasFollowupMenu) {
            focusComposerEnd();
          } else if (wasDirectMenu) {
            focusDirectComposerEnd();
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
          state.detailMode = 'run';
          state.dshProviderDraft = null;
          state.directComposerOpen = false;
          state.imeComposing = false;
          deferredDshDrillPatch = false;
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
        toggleFullView();
      }
    });
  }

  if (typeof window !== 'undefined' && window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange((uris: string[]) => {
      state.workspaceUris = normalizeWorkspaceList(uris);
      syncDirectWorkspace();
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
      syncBrowserPoll();
      if (document.hidden) {
        flushAllSmoothing();
        syncRunEventStream();
        if (streamTimer !== null && typeof clearTimeout === 'function') {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        return;
      }
      syncRunEventStream();
      if (state.selectedRunId && isSelectedRunRunning()) scheduleStreamPoll();
      const nextCid = readSidecarConversationId();
      if (nextCid && nextCid !== state.conversationId) {
        void loadRuns(true, true).then(async (changed) => {
          if (!changed) return;
          render();
          if (state.selectedRunId && isRunDetailVisible()) await loadSessionDetails(state.selectedRunId, true);
        });
        return;
      }
      if (isRunDetailVisible()) {
        if (state.selectedRunId && isSelectedRunRunning()) {
          if (!hasHealthyDetailStream(state.selectedRunId, true)) void loadRunDetail(state.selectedRunId, false);
        } else if (state.selectedRunId) {
          void refreshBrowserSessions(state.selectedRunId);
        }
      }
      updateRelativeTimes();
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', onWakeUpdate);
    const closePageStreams = () => {
      clearBrowserStreamOpenTimer();
      clearRunStreamOpenTimer();
      clearRunStreamReconnect();
      runStreamSource?.close();
      runStreamSource = null;
      runStreamRunId = '';
      runStreamConnected = false;
      browserStreamSource?.close();
      browserStreamSource = null;
      browserStreamSessionId = '';
      browserStreamConnected = false;
    };
    window.addEventListener('pagehide', closePageStreams);
    window.addEventListener('beforeunload', closePageStreams);
  }

  applyDocumentLang();
  state.doctorLoading = true;
  render();

  await loadWorkspaceUris();

  const runsTask = (async () => {
    await loadRuns(true);
    render();
    if (state.selectedRunId && isRunDetailVisible()) {
      await loadSessionDetails(state.selectedRunId, true);
    }
    if (state.activeTab === 'stats') {
      await loadTabStats();
      render();
    }
  })();

    const doctorTask = (async () => {
    await Promise.all([
      loadDoctor().finally(() => render()),
      loadResponsibilities(),
      loadGateways(),
      loadRuntimes(false),
      loadEnginesOverview(),
      loadDshPools(),
      loadCodexAccounts(false),
      loadScopes(),
    ]);
    const serverPromptLang = state.doctor?.defaults?.prompt_lang;
    if (storedLangPref && serverPromptLang && serverPromptLang !== state.lang) {
      const seq = ++langSyncSeq;
      void updateConfigApi({ prompt_lang: state.lang })
        .then(() => {
          if (seq === langSyncSeq) return loadResponsibilities();
        })
        .then(() => {
          if (seq === langSyncSeq) render();
        })
        .catch(() => {});
    }
    render();
  })();

  void checkUpdate(false);

  if (typeof setInterval === 'function') {
    setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void (async () => {
        if (await loadRuns(false)) {
          render();
        }
        if (state.selectedRunId && isRunDetailVisible()) {
          const sess = findSelectedSession(state);
          if (sess?.runs.some(needsTurnDetail)) {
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
      if (state.activeCount === 0 && state.tabStats) return;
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

  await Promise.all([runsTask, doctorTask]);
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
