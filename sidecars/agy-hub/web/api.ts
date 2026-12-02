import { esc, renderMarkdownHtml } from './markdown.js';
import type {
  BackendId,
  BackendSelection,
  CancelRunResponse,
  CodexQuota,
  ConfigApiResponse,
  ConfigPatch,
  DoctorReport,
  EnginesOverviewPayload,
  FollowupAction,
  FollowupResponse,
  Lang,
  MaskedGatewayProfile,
  ResponsibilityConfig,
  ResponsibilityPreset,
  RunDetailResponse,
  RunDiffResponse,
  RunFilesResponse,
  RunsApiResponse,
  RuntimeBackendInfo,
  RuntimeInstallProgress,
  SandboxMode,
  StatsSummary,
  UpdateInstallResponse,
  UpdateProgressResponse,
  UpdateStatusResponse,
} from './types.js';

export { esc };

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

async function readErrorMessage(resp: Response, fallback: string): Promise<string> {
  if (resp && typeof resp.json === 'function') {
    try {
      const payload = (await resp.json()) as { message?: unknown; error?: unknown } | null;
      if (payload && typeof payload === 'object') {
        if (typeof payload.message === 'string' && payload.message.trim()) {
          return payload.message.trim();
        }
        if (typeof payload.error === 'string' && payload.error.trim()) {
          return payload.error.trim();
        }
      }
    } catch {
      // Ignore parse failures on non-JSON error responses
    }
  }
  return fallback;
}

export async function getJson<T = unknown>(
  path: string,
  query?: Record<string, string | number | boolean | undefined>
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
  const resp = await doFetch(url, { method: 'GET', cache: 'no-store' });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, `HTTP ${resp.status} for ${url}`));
  }
  return (await resp.json()) as T;
}

export async function postJson<T = unknown>(path: string, body: unknown): Promise<T> {
  const resp = await doFetch(path, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  if (!resp.ok) {
    throw new Error(await readErrorMessage(resp, `HTTP ${resp.status} for ${path}`));
  }
  return (await resp.json()) as T;
}

export function fetchDoctor(force = false): Promise<DoctorReport> {
  return getJson<DoctorReport>('/api/doctor', force ? { refresh: '1' } : undefined);
}

export function fetchRuns(limit = 100, conversationId = '', since = ''): Promise<RunsApiResponse> {
  return getJson<RunsApiResponse>('/api/runs', {
    limit,
    conversationId: conversationId.trim() || undefined,
    since: since.trim() || undefined,
    lite: 1,
  });
}

export function fetchQuota(refresh = false): Promise<CodexQuota> {
  return getJson<CodexQuota>('/api/quota', refresh ? { refresh: '1' } : undefined);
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

export function fetchRunDetail(runId: string, afterSeq = 0): Promise<RunDetailResponse> {
  return getJson<RunDetailResponse>('/api/runs/detail', { id: runId, after: afterSeq, lite: 1 });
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
  lang?: Lang;
}): Promise<FollowupResponse> {
  return postJson<FollowupResponse>('/api/action/followup', payload);
}

export function updateConfigApi(patch: ConfigPatch): Promise<ConfigApiResponse> {
  return postJson<ConfigApiResponse>('/api/config', patch);
}

export function fetchUpdateStatus(refresh = false): Promise<UpdateStatusResponse> {
  return getJson<UpdateStatusResponse>('/api/update', refresh ? { refresh: 'true' } : undefined);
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
}

export function fetchResponsibilities(): Promise<ResponsibilitiesApiResponse> {
  return getJson<ResponsibilitiesApiResponse>('/api/responsibilities');
}

export function saveResponsibilitiesApi(config: ResponsibilityConfig): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/save', { config });
}

export function applyResponsibilityPresetApi(preset: Exclude<ResponsibilityPreset, 'custom'>): Promise<ResponsibilitiesApiResponse> {
  return postJson<ResponsibilitiesApiResponse>('/api/responsibilities/preset', { preset });
}

// --- Gateways API ---

export interface GatewaysApiResponse {
  ok: boolean;
  default_gateway_id: string;
  gateways: MaskedGatewayProfile[];
  saved?: MaskedGatewayProfile;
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

export function saveGatewayApi(gateway: Partial<MaskedGatewayProfile> & { api_key?: string }): Promise<GatewaysApiResponse> {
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

export function fetchEnginesOverviewApi(refresh = false): Promise<EnginesOverviewPayload> {
  return getJson<EnginesOverviewPayload>('/api/engines/overview', refresh ? { refresh: 'true' } : undefined);
}

export function importHostCodexLoginApi(): Promise<{ ok: boolean; imported_files?: string[]; error?: string }> {
  return postJson<{ ok: boolean; imported_files?: string[]; error?: string }>('/api/engines/codex/import-login', {});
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
}): Promise<{ ok: boolean; message?: string }> {
  return postJson<{ ok: boolean; message?: string }>('/api/engines/model-params', payload);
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
  return getJson<RuntimesApiResponse>('/api/runtimes', refresh ? { refresh: 'true' } : undefined);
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
