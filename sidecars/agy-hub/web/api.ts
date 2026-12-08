import { esc, renderMarkdownHtml } from './markdown.js';
import type {
  ApprovalPolicy,
  BackendId,
  BackendSelection,
  BrowserInputPayload,
  BrowserNavigatePayload,
  BrowserTabSnapshot,
  BuiltinPresetId,
  CancelRunResponse,
  CodexAccountsPayload,
  CodexAccountStrategy,
  CodexQuota,
  ConfigApiResponse,
  ConfigPatch,
  ContextBudgetReport,
  CustomResponsibilityTemplate,
  DoctorReport,
  DshGatewayOccupancy,
  DshPoolEntry,
  DshPoolMember,
  DshPoolOccupancy,
  DshPoolStrategy,
  DshSessionMode,
  EnginesOverviewPayload,
  ExecutionBaselineConfig,
  FollowupAction,
  FollowupResponse,
  Lang,
  MaskedGatewayProfile,
  PendingApproval,
  QueuedFollowup,
  ResponsibilityConfig,
  ResponsibilityPreset,
  ResponsibilityRule,
  RunDetailResponse,
  RunDiffResponse,
  RunFilesResponse,
  RunsApiResponse,
  RuntimeBackendInfo,
  RuntimeInstallProgress,
  SandboxMode,
  ScopeType,
  ScopesPayload,
  StatsSummary,
  ToolSurfaceItem,
  UpdateInstallResponse,
  UpdateProgressResponse,
  UpdateStatusResponse,
  UnifiedDshModel,
  UsagePriority,
} from './types.js';

export { esc };

const CURATED_MODEL_RANK: Array<[RegExp, number]> = [
  [/^claude[-_.]?(opus|fable)[-_.]?5/i, 96000],
  [/^claude[-_.]?sonnet[-_.]?5/i, 95000],
  // WorkBuddy pool: ordered by 2026-12 benchmark (3-ability average, then communication ease)
  [/^kimi[-_.]?k3\.1[-_.]?pro/i, 94500],
  [/^step[-_.]?5$/i, 94300],
  [/^minimax[-_.]?m4$/i, 94200],
  [/^deepseek[-_.]?v4\.1[-_.]?flash/i, 94000],
  [/^glm[-_.]?5\.3[-_.]?flash/i, 93000],
  [/^hy4std$/i, 91000],
  [/^glm[-_.]?5\.3$/i, 88000],
  [/^hy4flash[-_.]?free/i, 87000],
  // Low-utility / avoid models demoted into "More models" fold (rank <= 54000)
  [/^hy4flash$/i, 54000],
  [/^mimo[-_.]?/i, 50000],
  [/^glm[-_.]?5\.4$/i, 48000],
  [/^minimax[-_.]?/i, 44000],
  [/^space[-_.]?bunny$/i, 42000],
  [/^deepseek[-_.]?v4[-_.]?pro/i, 40000],
  [/^kimi[-_.]?k2\.8/i, 39000],
  [/^glm[-_.]?5\.2$/i, 38000],
  [/^kimi[-_.]?k3([-_.]1)?$/i, 37000],
];

// Menus cap the visible count, and explicitly demoted models always start the fold.
export function visibleModelCount(sortedSlugs: string[], limit: number): number {
  const firstDemoted = sortedSlugs.slice(0, limit).findIndex(slug => {
    const rank = CURATED_MODEL_RANK.find(([pattern]) => pattern.test(slug.trim()));
    return rank !== undefined && rank[1] <= 54000;
  });
  return firstDemoted < 0 ? Math.min(limit, sortedSlugs.length) : firstDemoted;
}

export function rankModelSlug(slug: string): number {
  const s = String(slug || '').trim().toLowerCase();
  if (!s) return 0;

  const gptMatch = s.match(/^gpt[-_.]?(\d+)(?:\.(\d+))?(?:[-_.](.+))?$/i);
  if (gptMatch) {
    const major = Number(gptMatch[1] || 0);
    const minor = Number(gptMatch[2] || 0);
    const suffix = gptMatch[3] || '';
    let tier = 40;
    if (/(astra|pro|opus|max)/i.test(suffix)) tier = 90;
    else if (/(sol|fable|sonnet)/i.test(suffix)) tier = 70;
    else if (/(terra|codex)/i.test(suffix)) tier = 50;
    else if (/(luna|mini|flash|spark)/i.test(suffix)) tier = 30;
    return 100_000 + major * 1000 + minor * 100 + tier;
  }

  for (const [re, score] of CURATED_MODEL_RANK) {
    if (re.test(s)) return score;
  }

  const verMatch = s.match(/(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = Number(verMatch[1] || 0);
    const minor = Number(verMatch[2] || 0);
    let tier = 40;
    if (/(astra|pro|opus|max|reasoner)/i.test(s)) tier = 70;
    else if (/(sol|sonnet|std)/i.test(s)) tier = 55;
    else if (/(flash|mini|free|preview|lite)/i.test(s)) tier = 30;
    return 10_000 + major * 1000 + minor * 100 + tier;
  }

  return 5000;
}

export function compareModelSlugs(a: string, b: string): number {
  const diff = rankModelSlug(b) - rankModelSlug(a);
  if (diff !== 0) return diff;
  return String(a || '').localeCompare(String(b || ''));
}

export function formatInlineCodeHtml(raw: unknown): string {
  const text = String(raw ?? '');
  const parts = text.split(/(`[^`\r\n]+`)/g);
  let out = '';
  for (const part of parts) {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
      out += `<code class="inline-pill">${esc(part.slice(1, -1))}</code>`;
    } else {
      const escaped = esc(part);
      out += escaped.replace(/\*\*([^*\r\n]+)\*\*/g, '<strong>$1</strong>');
    }
  }
  return out;
}

export function formatMessageMarkdownHtml(raw: unknown, copyLabel = 'Copy'): string {
  return renderMarkdownHtml(String(raw ?? ''), copyLabel);
}

export async function copyText(text: string): Promise<boolean> {
  const val = String(text ?? '');
  if (!val) return false;
  try {
    if (
      typeof navigator !== 'undefined'
      && navigator.clipboard
      && typeof navigator.clipboard.writeText === 'function'
    ) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }

  if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
    return false;
  }
  const ta = document.createElement('textarea');
  ta.value = val;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function doFetch(url: string, init: RequestInit): Promise<Response> {
  if (typeof window !== 'undefined' && window.sidecar && typeof window.sidecar.fetch === 'function') {
    return window.sidecar.fetch(url, init);
  }
  return fetch(url, init);
}

async function readErrorDetails(resp: Response, fallback: string): Promise<{ message: string; code?: string }> {
  if (resp && typeof resp.json === 'function') {
    try {
      const payload = (await resp.json()) as { message?: unknown; error?: unknown } | null;
      if (payload && typeof payload === 'object') {
        const code = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
        if (typeof payload.message === 'string' && payload.message.trim()) {
          return { message: payload.message.trim(), ...(code ? { code } : {}) };
        }
        if (code) {
          return { message: code, code };
        }
      }
    } catch {
      // Ignore parse failures on non-JSON error responses
    }
  }
  return { message: fallback };
}

function makeHttpError(status: number, details: { message: string; code?: string }): Error {
  const err = new Error(details.message) as Error & { status?: number; code?: string };
  err.status = status;
  if (details.code) err.code = details.code;
  return err;
}

export const DEFAULT_GET_TIMEOUT_MS = 15_000;
export const SLOW_GET_TIMEOUT_MS = 30_000;
export const LIVE_POLL_TIMEOUT_MS = 8_000;

export async function getJson<T = unknown>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
  timeoutMs = DEFAULT_GET_TIMEOUT_MS,
): Promise<T> {
  let url = path;
  if (query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) {
        params.set(k, String(v));
      }
    }
    const qs = params.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const fetchPromise = (async () => {
    const resp = await doFetch(url, {
      method: 'GET',
      cache: 'no-store',
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!resp.ok) {
      throw makeHttpError(resp.status, await readErrorDetails(resp, `HTTP ${resp.status} for ${url}`));
    }
    return (await resp.json()) as T;
  })();
  // Prevent abandoned fetches from triggering window unhandledrejection after a timeout race.
  fetchPromise.catch(() => {});

  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0) || typeof setTimeout !== 'function') {
    return fetchPromise;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // Ignore abort errors on custom IPC fetch bridges
      }
      reject(new Error(`Request timed out after ${timeoutMs}ms: ${path}`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined && typeof clearTimeout === 'function') {
      clearTimeout(timer);
    }
  }
}

export async function postJson<T = unknown>(path: string, body: unknown): Promise<T> {
  const resp = await doFetch(path, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!resp.ok) {
    throw makeHttpError(resp.status, await readErrorDetails(resp, `HTTP ${resp.status} for ${path}`));
  }
  return (await resp.json()) as T;
}

export function fetchDoctor(force = false): Promise<DoctorReport> {
  return getJson<DoctorReport>(
    '/api/doctor',
    force ? { refresh: '1' } : undefined,
    force ? SLOW_GET_TIMEOUT_MS : DEFAULT_GET_TIMEOUT_MS,
  );
}

export function fetchRuns(limit = 100, conversationId = '', since = ''): Promise<RunsApiResponse> {
  return getJson<RunsApiResponse>('/api/runs', {
    limit,
    conversationId: conversationId.trim() || undefined,
    since: since.trim() || undefined,
    lite: 1,
  });
}

export function fetchQuota(refresh = false, accountId = ''): Promise<CodexQuota> {
  return getJson<CodexQuota>(
    '/api/quota',
    {
      ...(refresh ? { refresh: '1' } : {}),
      ...(accountId.trim() ? { accountId: accountId.trim() } : {}),
    },
    SLOW_GET_TIMEOUT_MS,
  );
}

export function fetchStats(params: {
  source?: string;
  backend?: string;
  since?: string;
  conversation_id?: string;
  workspaces?: string[];
  limit?: number;
} = {}): Promise<StatsSummary> {
  return getJson<StatsSummary>('/api/stats', {
    limit: params.limit ?? 50,
    source: params.source || undefined,
    backend: params.backend || undefined,
    since: params.since || undefined,
    conversation_id: params.conversation_id || undefined,
    workspaces: params.workspaces && params.workspaces.length > 0 ? JSON.stringify(params.workspaces) : undefined,
  });
}

export function fetchRunDetail(runId: string, afterSeq = 0, eventsRev?: number, timeoutMs?: number): Promise<RunDetailResponse> {
  return getJson<RunDetailResponse>(
    '/api/runs/detail',
    {
      id: runId,
      after: afterSeq,
      lite: 1,
      ...(afterSeq > 0 && typeof eventsRev === 'number' ? { rev: eventsRev } : {}),
    },
    timeoutMs ?? (afterSeq > 0 ? LIVE_POLL_TIMEOUT_MS : SLOW_GET_TIMEOUT_MS),
  );
}

export function fetchRunFiles(runId: string): Promise<RunFilesResponse> {
  return getJson<RunFilesResponse>('/api/runs/files', { id: runId });
}

export function fetchRunDiff(runId: string, file: string): Promise<RunDiffResponse> {
  return getJson<RunDiffResponse>('/api/runs/diff', { id: runId, file });
}

export function cancelRunApi(runId: string): Promise<CancelRunResponse> {
  return postJson<CancelRunResponse>('/api/runs/cancel', { id: runId });
}

export function sendFollowupApi(payload: {
  action: FollowupAction;
  run_id: string;
  note?: string;
  model?: string;
  reasoning_effort?: string;
  sandbox?: string;
  images?: string[];
  browser?: boolean;
  browser_session_id?: string;
  approval_policy?: ApprovalPolicy;
  lang?: Lang;
}): Promise<FollowupResponse> {
  return postJson<FollowupResponse>('/api/action/followup', payload);
}

export function steerRunApi(payload: {
  run_id: string;
  note: string;
  images?: string[];
}): Promise<{ ok: boolean; injected?: boolean; id?: string; error?: string; message?: string }> {
  return postJson<{ ok: boolean; injected?: boolean; id?: string; error?: string; message?: string }>('/api/runs/steer', payload);
}

export function updateConfigApi(patch: ConfigPatch): Promise<ConfigApiResponse> {
  return postJson<ConfigApiResponse>('/api/config', patch);
}

export function fetchUpdateStatus(refresh = false): Promise<UpdateStatusResponse> {
  return getJson<UpdateStatusResponse>(
    '/api/update',
    refresh ? { refresh: 'true' } : undefined,
    refresh ? SLOW_GET_TIMEOUT_MS : DEFAULT_GET_TIMEOUT_MS,
  );
}

export function fetchUpdateProgress(): Promise<UpdateProgressResponse> {
  return getJson<UpdateProgressResponse>('/api/update/progress');
}

export function installUpdateApi(version?: string): Promise<UpdateInstallResponse> {
  return postJson<UpdateInstallResponse>('/api/update/install', version ? { version } : {});
}

export interface QuotaGuardResumeResponse {
  ok: boolean;
  resumed?: boolean;
  quota_guard: null;
}

export function resumeQuotaGuardApi(): Promise<QuotaGuardResumeResponse> {
  return postJson<QuotaGuardResumeResponse>('/api/quota/guard/resume', {});
}

export function fetchCodexWakeStatus(): Promise<{ ok?: boolean; wake?: import('./types.js').CodexWakePayload }> {
  return getJson<{ ok?: boolean; wake?: import('./types.js').CodexWakePayload }>('/api/quota/wake');
}

export function setCodexAutoWakeApi(
  auto: boolean,
): Promise<{ ok: boolean; wake?: import('./types.js').CodexWakePayload; error?: string; message?: string }> {
  return postJson<{ ok: boolean; wake?: import('./types.js').CodexWakePayload; error?: string; message?: string }>(
    '/api/quota/wake/config',
    { auto },
  );
}

// --- Responsibilities API ---

export interface ResponsibilitiesApiResponse {
  ok: boolean;
  config: ResponsibilityConfig;
  compiled_preview: string;
  prompt_lang?: Lang;
  baseline_presets?: Record<'lean' | 'risk_tested', Record<Lang, string>>;
  builtin_presets?: Partial<Record<BuiltinPresetId, ResponsibilityRule[]>>;
  dsh_model_efforts?: Record<string, readonly string[]>;
  codex_available?: boolean;
  dsh_available?: boolean;
  codex_unavailable_reason?: '' | 'quota' | 'disabled';
}

export function fetchResponsibilities(): Promise<ResponsibilitiesApiResponse> {
  return getJson<ResponsibilitiesApiResponse>('/api/responsibilities');
}

export function saveResponsibilitiesApi(
  config: ResponsibilityConfig,
  options: { preserve_templates?: boolean } = {},
): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/save', {
    config,
    ...(options.preserve_templates ? { preserve_templates: true } : {}),
  });
}

export function saveCustomTemplatesApi(custom_templates: CustomResponsibilityTemplate[]): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/templates/save', { custom_templates });
}

export function setAutoSubstituteApi(auto_substitute: boolean): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/auto-substitute', { auto_substitute });
}

export function setExecutionBaselineApi(baseline: ExecutionBaselineConfig): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/baseline', baseline);
}

export function applyResponsibilityPresetApi(preset: Exclude<ResponsibilityPreset, 'custom'>): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/preset', { preset });
}

export function previewResponsibilitiesApi(payload: {
  usage_priority?: UsagePriority;
  rules?: ResponsibilityRule[];
}): Promise<{ ok: boolean; compiled_preview?: string; prompt_lang?: Lang }> {
  return postJson<{ ok: boolean; compiled_preview?: string; prompt_lang?: Lang }>('/api/responsibilities/preview', payload);
}

// --- Gateways API ---

export interface GatewaysApiResponse {
  ok: boolean;
  default_gateway_id: string;
  gateways: MaskedGatewayProfile[];
  saved?: MaskedGatewayProfile;
  dsh_unified_models?: UnifiedDshModel[];
  dsh_gateway_occupancy?: DshGatewayOccupancy;
  dsh_pool_strategy?: DshPoolStrategy;
  is_peak_2x?: boolean;
}

/** v2 unified provider-pool payload shared by the reorder / quota / health endpoints. */
export interface UnifiedPoolStatePayload {
  ok: boolean;
  gateways?: MaskedGatewayProfile[];
  dsh_pools?: DshPoolEntry[];
  dsh_unified_models?: UnifiedDshModel[];
  unified_models?: UnifiedDshModel[];
  dsh_gateway_occupancy?: DshGatewayOccupancy;
  gateway_occupancy?: DshGatewayOccupancy;
  dsh_pool_occupancy?: DshPoolOccupancy;
  dsh_pool_strategy?: DshPoolStrategy;
  pool_strategy?: DshPoolStrategy;
  is_peak_2x?: boolean;
  error?: string;
  message?: string;
}

export interface GatewaysReorderResponse extends UnifiedPoolStatePayload {
  gateways: MaskedGatewayProfile[];
}

export interface GatewaysQuotaRefreshResponse extends UnifiedPoolStatePayload {
  gateways: MaskedGatewayProfile[];
}

export interface GatewaysHealthClearResponse extends UnifiedPoolStatePayload {
  gateways: MaskedGatewayProfile[];
}

export interface DshGlobalStrategyResponse extends UnifiedPoolStatePayload {
  strategy: DshPoolStrategy;
}

export interface GatewayTestApiResponse {
  ok: boolean;
  gateway_id: string;
  latency_ms: number;
  models: string[];
  error: string;
}

export function fetchGateways(): Promise<GatewaysApiResponse> {
  return getJson<GatewaysApiResponse>('/api/gateways');
}

export function saveGatewayApi(gateway: Partial<MaskedGatewayProfile> & {
  api_key?: string;
  quota_token?: string;
  clear_quota_token?: boolean;
}): Promise<GatewaysApiResponse> {
  return postJson<GatewaysApiResponse>('/api/gateways/save', gateway);
}

export function deleteGatewayApi(id: string): Promise<GatewaysApiResponse> {
  return postJson<GatewaysApiResponse>('/api/gateways/delete', { id });
}

export function setDefaultGatewayApi(id: string): Promise<GatewaysApiResponse> {
  return postJson<GatewaysApiResponse>('/api/gateways/default', { id });
}

export function testGatewayApi(id: string): Promise<GatewayTestApiResponse> {
  return postJson<GatewayTestApiResponse>('/api/gateways/test', { id });
}

export function probeGatewayApi(payload: {
  id?: string;
  protocol: string;
  base_url: string;
  auth_type?: string;
  secret_ref?: string;
  api_key?: string;
}): Promise<GatewayTestApiResponse> {
  return postJson<GatewayTestApiResponse>('/api/gateways/probe', payload);
}

export function reorderGatewaysApi(ids: string[]): Promise<GatewaysReorderResponse> {
  return postJson<GatewaysReorderResponse>('/api/gateways/reorder', { ids });
}

export function refreshGatewayQuotasApi(gatewayId?: string): Promise<GatewaysQuotaRefreshResponse> {
  return postJson<GatewaysQuotaRefreshResponse>(
    '/api/gateways/quota/refresh',
    gatewayId ? { gateway_id: gatewayId } : {},
  );
}

export function clearGatewayHealthApi(payload: {
  gateway_id: string;
  clear_cooldown?: boolean;
  clear_auth_invalid?: boolean;
}): Promise<GatewaysHealthClearResponse> {
  return postJson<GatewaysHealthClearResponse>('/api/gateways/health/clear', payload);
}

export function setGlobalDshPoolStrategyApi(strategy: DshPoolStrategy): Promise<DshGlobalStrategyResponse> {
  return postJson<DshGlobalStrategyResponse>('/api/dsh/pool-strategy', { strategy });
}

export function fetchEnginesOverviewApi(refresh = false): Promise<EnginesOverviewPayload> {
  return getJson<EnginesOverviewPayload>('/api/engines/overview', refresh ? { refresh: 'true' } : undefined);
}

export function importHostCodexLoginApi(): Promise<{ ok: boolean; imported_files?: string[]; error?: string }> {
  return postJson<{ ok: boolean; imported_files?: string[]; error?: string }>('/api/engines/codex/import-login', {});
}

export function fetchCodexAccountsApi(refresh = false): Promise<CodexAccountsPayload> {
  return getJson<CodexAccountsPayload>(
    '/api/codex/accounts',
    refresh ? { refresh: '1' } : undefined,
    refresh ? SLOW_GET_TIMEOUT_MS : DEFAULT_GET_TIMEOUT_MS,
  );
}

export function importHostCodexAccountApi(): Promise<CodexAccountsPayload> {
  return postJson<CodexAccountsPayload>('/api/codex/accounts/import-host', {});
}

export function importCodexAuthJsonApi(auth_json: string, label?: string): Promise<CodexAccountsPayload> {
  return postJson<CodexAccountsPayload>('/api/codex/accounts/import-json', {
    auth_json,
    ...(label?.trim() ? { label: label.trim() } : {}),
  });
}

export function updateCodexAccountApi(payload: {
  strategy?: CodexAccountStrategy;
  reorder?: string[];
  id?: string;
  label?: string;
  enabled?: boolean;
  clear_cooldown?: boolean;
  set_active?: boolean;
}): Promise<CodexAccountsPayload> {
  return postJson<CodexAccountsPayload>('/api/codex/accounts/update', payload);
}

export function deleteCodexAccountApi(id: string): Promise<CodexAccountsPayload> {
  return postJson<CodexAccountsPayload>('/api/codex/accounts/delete', { id });
}

export function fetchScopesApi(): Promise<ScopesPayload> {
  return getJson<ScopesPayload>('/api/scopes');
}

export function bindScopeApi(payload: {
  scope_type: ScopeType;
  key: string;
  template_id?: string | null;
  usage_priority?: UsagePriority | null;
  codex_account_id?: string | null;
  workspace_key?: string;
  label?: string;
}): Promise<ScopesPayload> {
  return postJson<ScopesPayload>('/api/scopes/bind', payload);
}

export function clearScopeApi(payload: {
  scope_type: ScopeType;
  key: string;
}): Promise<ScopesPayload> {
  return postJson<ScopesPayload>('/api/scopes/clear', payload);
}

export function startCodexLoginApi(payload: {
  mode?: 'browser' | 'device' | 'api_key';
  api_key?: string;
} = {}): Promise<{ ok: boolean; login?: import('./types.js').CodexLoginStatus; error?: string; message?: string }> {
  return postJson('/api/engines/codex/login', payload);
}

export function fetchCodexLoginStatusApi(): Promise<{ ok: boolean; login?: import('./types.js').CodexLoginStatus }> {
  return getJson('/api/engines/codex/login/status');
}

export function cancelCodexLoginApi(): Promise<{ ok: boolean; login?: import('./types.js').CodexLoginStatus }> {
  return postJson('/api/engines/codex/login/cancel', {});
}

export function saveEngineSettingsApi(payload: {
  engine_enabled?: Partial<Record<BackendId, boolean>>;
  auto_update_engines?: boolean;
  codex_network_access?: boolean;
  dsh_session_mode?: DshSessionMode;
}): Promise<{ ok: boolean; message?: string }> {
  return postJson<{ ok: boolean; message?: string }>('/api/engines/model-params', payload);
}

// --- DSH Model Pools API ---

export interface DshPoolsStatePayload {
  ok: boolean;
  pools: DshPoolEntry[];
  occupancy: DshPoolOccupancy;
  is_peak_2x: boolean;
  error?: string;
  message?: string;
}

export interface DshPoolSaveMemberInput {
  id?: string;
  gateway_id: string;
  model: string;
  label?: string;
  enabled?: boolean;
  max_concurrency?: number;
}

export interface DshPoolSavePayload {
  id: string;
  name?: string;
  model_alias?: string;
  strategy?: DshPoolStrategy | 'inherit';
  enabled?: boolean;
  members?: DshPoolSaveMemberInput[];
}

export interface DshPoolSaveResponse extends DshPoolsStatePayload {
  saved: DshPoolEntry;
}

export interface DshPoolStrategyResponse extends DshPoolsStatePayload {
  pool: DshPoolEntry;
}

export interface DshPoolMemberResponse extends DshPoolsStatePayload {
  member: DshPoolMember;
}

export function fetchDshPools(): Promise<DshPoolsStatePayload> {
  return getJson<DshPoolsStatePayload>('/api/dsh/pools', undefined, SLOW_GET_TIMEOUT_MS);
}

export function saveDshPool(payload: DshPoolSavePayload): Promise<DshPoolSaveResponse> {
  return postJson<DshPoolSaveResponse>('/api/dsh/pools/save', payload);
}

export function deleteDshPool(id: string): Promise<DshPoolsStatePayload> {
  return postJson<DshPoolsStatePayload>('/api/dsh/pools/delete', { id });
}

export function setDshPoolStrategy(id: string, strategy: DshPoolStrategy | 'inherit'): Promise<DshPoolStrategyResponse> {
  return postJson<DshPoolStrategyResponse>('/api/dsh/pools/strategy', { id, strategy });
}

export function reorderDshPoolMembers(id: string, member_ids: string[]): Promise<DshPoolStrategyResponse> {
  return postJson<DshPoolStrategyResponse>('/api/dsh/pools/reorder', { id, member_ids });
}

export function updateDshPoolMember(payload: {
  pool_id: string;
  member_id: string;
  enabled?: boolean;
  max_concurrency?: number;
  clear_cooldown?: boolean;
  clear_auth_invalid?: boolean;
}): Promise<DshPoolMemberResponse> {
  return postJson<DshPoolMemberResponse>('/api/dsh/pools/member', payload);
}

export function refreshDshPoolQuotas(poolId?: string): Promise<DshPoolsStatePayload> {
  return postJson<DshPoolsStatePayload>('/api/dsh/pools/quota/refresh', poolId ? { pool_id: poolId } : {});
}

// --- Runtimes API ---

export interface RuntimesApiResponse {
  ok: boolean;
  started?: boolean;
  checked_at?: string;
  registry?: string;
  backends?: Record<BackendId, RuntimeBackendInfo>;
  progress?: RuntimeInstallProgress & { progress_by_backend?: Partial<Record<BackendId, RuntimeInstallProgress>> };
  progress_by_backend?: Partial<Record<BackendId, RuntimeInstallProgress>>;
  results?: Array<{ ok: boolean; backend: BackendId; version?: string; error?: string }>;
}

export type RuntimeProgressApiResponse = RuntimeInstallProgress & {
  progress_by_backend?: Partial<Record<BackendId, RuntimeInstallProgress>>;
};

export function fetchRuntimes(refresh = false): Promise<RuntimesApiResponse> {
  return getJson<RuntimesApiResponse>(
    '/api/runtimes',
    refresh ? { refresh: 'true' } : undefined,
    refresh ? SLOW_GET_TIMEOUT_MS : DEFAULT_GET_TIMEOUT_MS,
  );
}

export function checkRuntimeUpdatesApi(): Promise<RuntimesApiResponse> {
  return postJson<RuntimesApiResponse>('/api/runtimes/check', {});
}

export function fetchRuntimeProgress(): Promise<RuntimeProgressApiResponse> {
  return getJson<RuntimeProgressApiResponse>('/api/runtimes/progress');
}

export function installRuntimeApi(backend: BackendId): Promise<RuntimesApiResponse> {
  return postJson<RuntimesApiResponse>('/api/runtimes/install', { backend });
}

export function upgradeRuntimeApi(backend: BackendId): Promise<RuntimesApiResponse> {
  return postJson<RuntimesApiResponse>('/api/runtimes/upgrade', { backend });
}

export function upgradeAllRuntimesApi(): Promise<RuntimesApiResponse> {
  return postJson<RuntimesApiResponse>('/api/runtimes/upgrade-all', {});
}

export function removeRuntimeApi(backend: BackendId): Promise<RuntimesApiResponse> {
  return postJson<RuntimesApiResponse>('/api/runtimes/remove', { backend });
}

// --- Direct Run API ---

export interface DirectRunPayload {
  prompt: string;
  cd: string;
  backend?: BackendSelection;
  gateway_id?: string;
  model?: string;
  reasoning_effort?: string;
  sandbox?: SandboxMode;
  images?: string[];
  browser?: boolean;
  browser_session_id?: string;
  approval_policy?: ApprovalPolicy;
  lang?: Lang;
  conversation_id?: string;
  title?: string;
}

export interface DirectRunResponse {
  ok: boolean;
  run_id?: string;
  error?: string;
  message?: string;
}

export function sendDirectRunApi(payload: DirectRunPayload): Promise<DirectRunResponse> {
  return postJson<DirectRunResponse>('/api/action/direct', payload);
}

export function fetchToolSurfaceApi(params: {
  backend?: BackendId;
  gateway_id?: string;
  model?: string;
  session_mode?: DshSessionMode;
  sandbox?: SandboxMode;
  browser?: boolean;
  subagent?: boolean;
  approval_policy?: ApprovalPolicy;
} = {}): Promise<{ ok: boolean; tools?: ToolSurfaceItem[]; error?: string; message?: string }> {
  return getJson('/api/tool-surface', {
    backend: params.backend,
    gateway_id: params.gateway_id,
    model: params.model,
    session_mode: params.session_mode,
    sandbox: params.sandbox,
    browser: params.browser !== undefined ? String(params.browser) : undefined,
    subagent: params.subagent !== undefined ? String(params.subagent) : undefined,
    approval_policy: params.approval_policy,
  });
}

export function fetchContextBudgetApi(params: {
  sandbox?: SandboxMode;
} = {}): Promise<{ ok: boolean; budget?: ContextBudgetReport; error?: string; message?: string }> {
  return getJson('/api/context-budget', {
    sandbox: params.sandbox,
  });
}

export function fetchApprovalsApi(runId?: string): Promise<{ ok: boolean; approvals?: PendingApproval[]; error?: string }> {
  return getJson('/api/approvals', runId ? { runId } : undefined);
}

export function decideApprovalApi(payload: {
  run_id: string;
  approval_id: string;
  decision: 'allowed-once' | 'rejected';
}): Promise<{ ok: boolean; error?: string; message?: string }> {
  return postJson('/api/approvals/decide', payload);
}

// --- Managed Built-in Browser API (Tier 2) ---

export function fetchBrowserSessionsApi(
  runId?: string,
): Promise<{ ok: boolean; sessions?: BrowserTabSnapshot[]; error?: string; message?: string }> {
  return getJson('/api/browser/sessions', runId ? { run_id: runId } : undefined);
}

export function sendBrowserInputApi(
  sessionId: string,
  payload: BrowserInputPayload,
): Promise<{ ok: boolean; error?: string; message?: string }> {
  return postJson('/api/browser/input', { session_id: sessionId, ...payload });
}

export function sendBrowserNavigateApi(
  sessionId: string,
  payload: BrowserNavigatePayload,
): Promise<{ ok: boolean; session?: BrowserTabSnapshot; error?: string; message?: string }> {
  return postJson('/api/browser/navigate', { session_id: sessionId, ...payload });
}

export function sendBrowserTakeoverApi(
  sessionId: string,
  action: 'stop' | 'resume',
): Promise<{ ok: boolean; session?: BrowserTabSnapshot; error?: string; message?: string }> {
  return postJson('/api/browser/takeover', { session_id: sessionId, action });
}

export function captureBrowserScreenshotApi(
  sessionId: string,
): Promise<{ ok: boolean; path?: string; name?: string; mime?: string; bytes?: number; error?: string; message?: string }> {
  return postJson('/api/browser/screenshot', { session_id: sessionId });
}

/** Strip multi-MB base64 data URLs before persisting queued followups to localStorage. */
export function serializeFollowupQueueStorage(items: QueuedFollowup[]): string {
  const compact = items.map((item) => (
    Array.isArray(item.images) && item.images.length > 0
      ? { ...item, images: item.images.map(({ previewUrl: _drop, ...rest }) => ({ ...rest, previewUrl: '' })) }
      : item
  ));
  return JSON.stringify(compact);
}

export interface FollowupQueueBatch {
  batch: QueuedFollowup[];
  mergedNote: string;
  mergedImagePaths: string[];
  model: string;
  effort: string;
  sandbox: string;
  browser?: boolean;
  approvalPolicy?: ApprovalPolicy;
}

/** Select the longest non-splitting prefix batch of queued followups within the max-image budget. */
export function selectFollowupQueueBatch(matched: QueuedFollowup[], maxImages = 8): FollowupQueueBatch {
  const batch: QueuedFollowup[] = [];
  const mergedImagePaths: string[] = [];
  const seenImgPaths = new Set<string>();
  let model = '';
  let effort = '';
  let sandbox = '';
  let browser: boolean | undefined;
  let approvalPolicy: ApprovalPolicy | undefined;

  for (const item of matched) {
    const itemPaths: string[] = [];
    if (Array.isArray(item.images)) {
      for (const img of item.images) {
        if (!img.path || seenImgPaths.has(img.path) || itemPaths.includes(img.path)) continue;
        itemPaths.push(img.path);
      }
    }
    if (batch.length > 0 && mergedImagePaths.length + itemPaths.length > maxImages) {
      break;
    }
    batch.push(item);
    for (const p of itemPaths) {
      if (mergedImagePaths.length >= maxImages) break;
      seenImgPaths.add(p);
      mergedImagePaths.push(p);
    }
    if (item.model) model = item.model;
    if (item.effort) effort = item.effort;
    if (item.sandbox) sandbox = item.sandbox;
    if (item.browser !== undefined) browser = Boolean(item.browser);
    if (item.approval_policy) approvalPolicy = item.approval_policy;
  }

  return {
    batch,
    mergedNote: batch.map((m) => m.note).filter((s) => s.trim()).join('\n\n'),
    mergedImagePaths,
    model,
    effort,
    sandbox,
    browser,
    approvalPolicy,
  };
}
