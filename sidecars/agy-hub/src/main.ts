import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Server, type RequestListener } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function fetchConversationMetadataHidden(
  cid: string,
  appGetMeta?: ((conversationId: string) => unknown | Promise<unknown>) | null,
  signal?: AbortSignal,
): Promise<unknown> {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) {
    try {
      const { stdout } = await execFileAsync(exe, ['agentapi', 'get-conversation-metadata', cid], {
        encoding: 'utf8',
        env: process.env,
        windowsHide: true,
        timeout: 3000,
        signal,
      });
      const trimmed = String(stdout || '').trim();
      return trimmed ? JSON.parse(trimmed) : {};
    } catch {
      return null;
    }
  }
  // Avoid calling sidecar_sdk#execFileSync on Windows when ANTIGRAVITY_AGENTAPI_EXE is absent,
  // because unhidden agentapi.bat / execFileSync triggers visible conhost flashes.
  if (process.platform === 'win32') {
    return null;
  }
  if (typeof appGetMeta === 'function') {
    return appGetMeta(cid);
  }
  return null;
}
import { cleanupStaleDataDir } from '../../../dist/core/cleanup.js';
import {
  deleteCodexAccount, importCodexAuthJson, importHostCodexAccount, isCodexAccountStrategy, loadCodexAccountsStore,
  reorderCodexAccounts, setActiveCodexAccount, setCodexAccountStrategy, updateCodexAccount, upsertCodexAccountFromHome,
} from '../../../dist/core/codex-accounts.js';
import {
  flushUsageLedgers, readAllCodexAccountsQuota, readCodexAccountQuota, readCodexQuota, type CodexQuota,
} from '../../../dist/core/codex-quota.js';
import {
  buildCodexWakePayload,
  isCodexWeeklyPendingStart,
  loadWakeState,
  reconcileCodexWakeState,
  setCodexAutoWake,
  wakeCodexCycle,
} from '../../../dist/core/codex-wake.js';
import {
  DEFAULT_RUNTIME_CONFIG,
  loadRuntimeConfig,
  updateRuntimeConfig,
} from '../../../dist/core/config.js';
import { compareModelSlugs, invalidateDoctorCache, patchCachedDoctor, readCodexModelsCatalog, runDoctor } from '../../../dist/core/doctor.js';
import { approvalDirForRun, assertApprovalId, listPendingApprovals, writeApprovalDecision } from '../../../dist/core/approvals.js';
import { enqueueSteerMessage, waitForSteerAck } from '../../../dist/core/steer.js';
import type { BrowserSessionController } from '../../../dist/core/browser-types.js';
import { BrowserSessionManager } from '../../../dist/core/browser-session.js';
import { atomicWriteJson, readJsonSafe, withFileLock } from '../../../dist/core/fs-atomic.js';
import { describeToolSurface } from '../../../dist/core/dsh-capabilities.js';
import {
  deleteDshPool,
  getDshGatewayLiveOccupancy,
  getDshPoolLiveOccupancy,
  isDeepSeekPeakWindow,
  listUnifiedDshModels,
  loadDshPoolsStore,
  reorderDshPoolMembers,
  saveDshPool,
  setDshGlobalStrategy,
  setDshPoolStrategy,
  updateDshPoolMember,
} from '../../../dist/core/dsh-pools.js';
import { refreshAllDshGatewayQuotas, refreshDshPoolQuotas } from '../../../dist/core/dsh-quota.js';
import { computeContextBudget } from '../../../dist/core/context-budget.js';
import { collectAvailableModelPool, dshImageModels } from '../../../dist/core/model-pool.js';
import {
  deleteGatewayProfile,
  listAvailableEngineModels,
  listMaskedGateways,
  loadGatewaysStore,
  patchGatewayProfile,
  probeGatewayEndpoint,
  reorderGateways,
  resolveRoute,
  saveGatewayProfile,
  setDefaultGateway,
  testGateway,
  updateGatewayRuntimeHealth,
  type GatewayProbeInput,
} from '../../../dist/core/gateways.js';
import { runDiff, runFiles } from '../../../dist/core/git.js';
import { readAllowedImageAsDataUrl, saveUploadedImage, validateAttachmentImagePaths } from '../../../dist/core/media.js';
import { adaptConfigsForV2 } from '../../../dist/core/migration.js';
import {
  applyLiveness,
  buildSessionTree,
  computeStats,
  computeWorkedBlocks,
  getRunDetail,
  readHistoryRuns,
  readRunEvents,
} from '../../../dist/core/history.js';
import {
  assertSafeRunId,
  getCodexAccountHomeDir,
  getCodexAccountsFilePath,
  getCodexModelsCachePath,
  getUpdateCacheFilePath,
  resolveCodexHome,
  resolveDataDir,
  resolveHostCodexHome,
  resolvePluginRoot,
} from '../../../dist/core/paths.js';
import { resolveDshModelEfforts } from '../../../dist/core/model-efforts.js';
import { repairWindowsWorkspaceAcl } from '../../../dist/core/windows-sandbox.js';
import { readQuotaGuard, resumeQuotaGuard, syncPoolQuotaGuard, syncQuotaGuard, type QuotaSnapshot } from '../../../dist/core/quota-guard.js';
import { clearScopeBinding, listAvailableScopeTemplates, loadScopesStore, saveScopeBinding } from '../../../dist/core/scopes.js';
import {
  applyResponsibilityPreset,
  buildBuiltinPresetsMap,
  BUILTIN_EXECUTION_BASELINES,
  compileAgentsRoutingBlock,
  compileQuotaPolicy,
  isCodexAvailable,
  isDshAvailable,
  loadResponsibilities,
  localizeBuiltinRuleText,
  saveCustomTemplates,
  saveResponsibilities,
  setAutoSubstitute,
  setExecutionBaseline,
  syncStoredRoutingPolicy,
  validateResponsibilityConfig,
  type AvailableModelPool,
} from '../../../dist/core/responsibilities.js';
import { checkAllRuntimesStatus } from '../../../dist/core/runtime-updater.js';
import {
  hasHostCodexLogin,
  installOrUpgradeBackend,
  removeManagedBackend,
  resolveModernNodeAndNpm,
  startCodexLoginProcess,
} from '../../../dist/core/runtimes.js';
import { decodeProcessOutput } from '../../../dist/core/subprocess.js';
import {
  BACKEND_IDS,
  DSH_SESSION_MODES,
  SANDBOX_MODES,
  type BackendId,
  type CodexLoginStatus,
  type ConfigPatch,
  type HistoryRecord,
  type ResponsibilityConfig,
  type ResponsibilityPreset,
  type RuntimeInstallProgress,
  type RuntimeProgressMap,
  type UsagePriority,
} from '../../../dist/core/types.js';
import {
  cancelRun,
  followup,
  readPendingRun,
  readRunsSnapshot,
  readRunsWithPending,
  startDirectRun,
  type DirectLauncher,
} from './actions.js';
import { resolveAntigravityConversations, resolveAntigravityDir } from './antigravity.js';
import { browserRoutes, handleBrowserRoute, isBrowserBridgeRoute } from './browser-routes.js';
import { handleRunStreamRoute } from './run-stream-routes.js';
import {
  checkForUpdate,
  compareSemver,
  detectInstallMode,
  extractZipEntries,
  installReleaseUpdate,
  isAllowedUpdateUrl,
  parseGithubRelease,
  parseManifestRelease,
  parseSemver,
  parseSha256Sums,
  readCurrentVersion,
  readUpdateMeta,
  recoverPendingUpdate,
  sanitizeReleaseUrl,
  type UpdateInstallResult,
  type UpdateProgress,
  type UpdateStatusPayload,
} from './updater.js';
import {
  bundleWebApp,
  computeWebJsStamp,
  resolveWebModule,
  tokenizeJs,
  transformEsModule,
} from './web-bundle.js';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

export {
  buildSessionTree,
  bundleWebApp,
  checkForUpdate,
  compareSemver,
  computeStats,
  computeWebJsStamp,
  computeWorkedBlocks,
  decodeProcessOutput,
  detectInstallMode,
  extractZipEntries,
  getRunDetail,
  installReleaseUpdate,
  invalidateDoctorCache,
  isAllowedUpdateUrl,
  parseGithubRelease,
  parseManifestRelease,
  parseSemver,
  parseSha256Sums,
  readCodexModelsCatalog,
  readCurrentVersion,
  readHistoryRuns,
  readRunEvents,
  readUpdateMeta,
  recoverPendingUpdate,
  resolveAntigravityConversations,
  resolveAntigravityDir,
  resolveDataDir,
  resolvePluginRoot,
  resolveWebModule,
  runDoctor,
  sanitizeReleaseUrl,
  tokenizeJs,
  transformEsModule,
  updateRuntimeConfig,
};

export function resolveSidecarRoot(moduleUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl));
  const base = here.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (base === 'dist' || base === 'src') {
    return resolve(here, '..');
  }
  return here;
}

export const SIDECAR_ROOT = resolveSidecarRoot(import.meta.url);
export const PLUGIN_ROOT = resolvePluginRoot(SIDECAR_ROOT);
export const WEB_DIR = join(SIDECAR_ROOT, 'web');
export const WEB_JS_DIR = join(SIDECAR_ROOT, 'dist', 'web');

export function truthy(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes' || s === 'on';
  }
  return false;
}

export const NO_CACHE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  Pragma: 'no-cache',
};

export const STATIC_HEADERS: Record<string, string> = {
  ...NO_CACHE_HEADERS,
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function fileStamp(filePath: string): string {
  try {
    const s = statSync(filePath);
    return s.isFile() ? `${s.mtimeMs}-${s.size}` : '-';
  } catch {
    return '-';
  }
}

function directoryFileStamps(dir: string): string[][] {
  try {
    return readdirSync(dir).sort().map((name) => [name, fileStamp(join(dir, name))]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

export function stampAssetUrls(html: string, stamps: Record<string, string | undefined>): string {
  let out = String(html);
  for (const [asset, raw] of Object.entries(stamps || {})) {
    if (!raw || raw === '-') continue;
    const v = encodeURIComponent(String(raw));
    const escaped = asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`((?:^|\\s)(?:href|src)=)(["'])((?:\\.?\\/)?${escaped})(?:\\?[^"']*)?\\2`, 'g');
    out = out.replace(re, (_, attr: string, quote: string, p: string) => `${attr}${quote}${p}?v=${v}${quote}`);
  }
  return out;
}

export function stripAppModuleType(html: string): string {
  return String(html).replace(/<script\b([^>]*)>/gi, (tag: string, attrs: string) => {
    if (!/\bsrc\s*=\s*(?:"[^"]*\bapp\.js(?:\?[^"]*)?"|'[^']*\bapp\.js(?:\?[^"]*)?')/i.test(attrs)) {
      return tag;
    }
    const cleaned = attrs.replace(/\s+\btype\s*=\s*(?:"module"|'module'|module\b)/gi, '');
    return `<script${cleaned}>`;
  });
}

export function renderIndexHtml(webDir: string = WEB_DIR, webJsDir: string = WEB_JS_DIR): string {
  const html = stripAppModuleType(readFileSync(join(webDir, 'index.html'), 'utf8'));
  return stampAssetUrls(html, {
    'styles.css': fileStamp(join(webDir, 'styles.css')),
    'app.js': computeWebJsStamp(webJsDir),
  });
}

let webBundleCache: { webDir: string; stamp: string; code: string } | null = null;

export function getBundledAppJs(webJsDir: string = WEB_JS_DIR): string {
  const resolvedDir = resolve(webJsDir);
  const stamp = computeWebJsStamp(resolvedDir);
  if (stamp !== '-' && webBundleCache && webBundleCache.webDir === resolvedDir && webBundleCache.stamp === stamp) {
    return webBundleCache.code;
  }
  const code = bundleWebApp(resolvedDir, 'app.js');
  if (stamp !== '-') {
    webBundleCache = { webDir: resolvedDir, stamp, code };
  }
  return code;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export function collectWebRoutes(dir: string, prefix = ''): Array<[string, string, string]> {
  const routes: Array<[string, string, string]> = [];
  if (!existsSync(dir)) return routes;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    const rel = prefix ? posix.join(prefix, ent.name) : ent.name;
    if (ent.isDirectory()) {
      routes.push(...collectWebRoutes(abs, rel));
    } else if (ent.isFile()) {
      const mime = MIME_TYPES[extname(ent.name).toLowerCase()];
      if (mime) routes.push([`/${rel}`, abs, mime]);
    }
  }
  return routes;
}

function mergePayload(data: Record<string, unknown>, ctx?: { body?: unknown }): Record<string, unknown> {
  if (ctx?.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body)) {
    return { ...data, ...(ctx.body as Record<string, unknown>) };
  }
  return data || {};
}

function isChoice<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some(choice => choice === value);
}

export async function startSidecarApp(
  launcher?: DirectLauncher,
  sdk?: typeof import('sidecar_sdk'),
  { browserController = null, readAccountQuota = readCodexAccountQuota }: {
    browserController?: BrowserSessionController | null;
    readAccountQuota?: typeof readCodexAccountQuota;
  } = {},
) {
  await recoverPendingUpdate(PLUGIN_ROOT, resolveDataDir());
  const { Response, SidecarApp } = sdk ?? await import('sidecar_sdk');
  const app = new SidecarApp();
  const shutdown = new AbortController();
  const browserContext = {
    controller: browserController,
    bridgeToken: randomBytes(16).toString('hex'),
    shutdown: shutdown.signal,
    async onTakeoverStop(runId: string) {
      const result = await cancelRun(resolveDataDir(), runId);
      if (!result.ok && result.error !== 'not_running') throw new Error(result.message || result.error);
    },
  };
  for (const [path, method] of Object.entries(browserRoutes)) {
    app.api(path, async (data, ctx) => {
      const url = new URL(path, 'http://localhost');
      for (const key of ['session_id', 'run_id']) {
        if (typeof data[key] === 'string') url.searchParams.set(key, data[key]);
      }
      const result = await handleBrowserRoute({ method, body: mergePayload(data, ctx) }, null, url, browserContext);
      if (result) return new Response(result.body, result);
    }, method);
  }

  const jsonResponse = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), {
      status,
      contentType: 'application/json; charset=utf-8',
      headers: NO_CACHE_HEADERS,
    });

  const staticRoutes: Array<[string, string, string]> = [
    ['/', join(WEB_DIR, 'index.html'), 'text/html; charset=utf-8'],
    ['/app.js', join(WEB_JS_DIR, 'app.js'), 'application/javascript; charset=utf-8'],
    ...collectWebRoutes(WEB_DIR),
  ];

  const logoPath = join(PLUGIN_ROOT, 'assets', 'logo.svg');
  app.page('/logo.svg', () => {
    try {
      const svg = readFileSync(logoPath, 'utf8');
      return new Response(svg, {
        status: 200,
        contentType: 'image/svg+xml; charset=utf-8',
        headers: NO_CACHE_HEADERS,
      });
    } catch {
      return new Response('Not found', { status: 404, contentType: 'text/plain; charset=utf-8' });
    }
  });

  for (const [routePath, absPath, contentType] of staticRoutes) {
    app.page(routePath, () => {
      try {
        let body: string;
        if (routePath === '/' || routePath === '/index.html') {
          body = renderIndexHtml(WEB_DIR, WEB_JS_DIR);
        } else if (routePath === '/app.js') {
          body = getBundledAppJs(WEB_JS_DIR);
        } else {
          body = readFileSync(absPath, 'utf8');
        }
        return new Response(body, {
          contentType,
          headers: STATIC_HEADERS,
        });
      } catch {
        return new Response('Not found', { status: 404, headers: STATIC_HEADERS });
      }
    });
  }

  app.api('/api/doctor', async (data) => {
    try {
      return await runDoctor({
        dataDir: resolveDataDir(),
        pluginRoot: PLUGIN_ROOT,
        forceRefresh: truthy(data?.refresh),
        workspacePath: typeof data?.workspace === 'string' && data.workspace.trim() ? data.workspace.trim() : undefined,
      });
    } catch (err) {
      let guard = null;
      try { guard = readQuotaGuard(resolveDataDir()); } catch { /* ignore */ }
      return jsonResponse(
        {
          ok: false,
          checked_at: new Date().toISOString(),
          latency_ms: 0,
          mode: process.platform === 'win32' ? 'windows' : 'posix',
          codex_cli: { found: false, bin: '', version: '' },
          dsh_cli: { found: false, bin: '', version: '' },
          auth: { authenticated: false, status_text: '' },
          defaults: {
            backend: DEFAULT_RUNTIME_CONFIG.default_backend,
            gateway_id: DEFAULT_RUNTIME_CONFIG.default_gateway_id,
            model: DEFAULT_RUNTIME_CONFIG.default_model,
            reasoning_effort: DEFAULT_RUNTIME_CONFIG.default_reasoning_effort,
            sandbox: DEFAULT_RUNTIME_CONFIG.default_sandbox,
            timeout_seconds: DEFAULT_RUNTIME_CONFIG.timeout_seconds,
            delegation_model: DEFAULT_RUNTIME_CONFIG.delegation_model,
            wait_mode: DEFAULT_RUNTIME_CONFIG.wait_mode,
            lock_model: DEFAULT_RUNTIME_CONFIG.lock_model,
            lock_reasoning_effort: DEFAULT_RUNTIME_CONFIG.lock_reasoning_effort,
            param_priority: DEFAULT_RUNTIME_CONFIG.param_priority,
            auto_update_engines: DEFAULT_RUNTIME_CONFIG.auto_update_engines,
            codex_network_access: DEFAULT_RUNTIME_CONFIG.codex_network_access,
            sandbox_network_access: DEFAULT_RUNTIME_CONFIG.sandbox_network_access,
            mcp_auto_approve: DEFAULT_RUNTIME_CONFIG.mcp_auto_approve,
            engine_enabled: DEFAULT_RUNTIME_CONFIG.engine_enabled,
            dsh_session_mode: DEFAULT_RUNTIME_CONFIG.dsh_session_mode,
            browser_policy: DEFAULT_RUNTIME_CONFIG.browser_policy,
            subagent_policy: DEFAULT_RUNTIME_CONFIG.subagent_policy,
            worktree_policy: DEFAULT_RUNTIME_CONFIG.worktree_policy,
            dsh_approval_policy: DEFAULT_RUNTIME_CONFIG.dsh_approval_policy,
            dsh_browser_enabled: DEFAULT_RUNTIME_CONFIG.dsh_browser_enabled,
            browser_path: DEFAULT_RUNTIME_CONFIG.browser_path,
            model_params: DEFAULT_RUNTIME_CONFIG.model_params,
          },
          hook: { name: 'agy-hub-path-guard', enabled: false, config_path: '', guard_dirs: DEFAULT_RUNTIME_CONFIG.guard_dirs },
          data_dir: resolveDataDir(),
          quota_guard: guard,
          issues: [(err as Error).message],
          error: 'failed',
          message: (err as Error).message,
        },
        500,
      );
    }
  }, 'GET');

  app.api('/api/windows-acl/repair', async (data, ctx) => {
    const payload = mergePayload(data, ctx);
    const path = payload.path;
    if (typeof path !== 'string' || path.trim().length === 0) {
      return jsonResponse({ ok: false, error: 'invalid_path', message: 'path must be a non-empty string' }, 400);
    }
    const res = await repairWindowsWorkspaceAcl(path.trim(), resolveDataDir());
    invalidateDoctorCache();
    return jsonResponse(res, res.ok ? 200 : 400);
  }, 'POST');

  // --- Responsibilities API ---
  app.api('/api/scopes', () => {
    const dir = resolveDataDir();
    return jsonResponse({ ok: true, scopes: loadScopesStore(dir), templates: listAvailableScopeTemplates(dir, collectAvailableModelPool(dir)) });
  }, 'GET');

  for (const action of ['bind', 'clear']) {
    app.api('/api/scopes/' + action, (data, ctx) => {
      try {
        const { scope_type, key, template_id, codex_account_id, usage_priority, workspace_key, label } = mergePayload(data, ctx);
        if ((scope_type !== 'workspace' && scope_type !== 'session') || typeof key !== 'string' || !key.trim()) {
          throw new Error('Expected a workspace or session scope and a non-empty key.');
        }
        const dir = resolveDataDir();
        if (action === 'clear') return jsonResponse({ ok: true, scopes: clearScopeBinding(dir, { scope_type, key }) });
        if ((template_id != null && typeof template_id !== 'string') ||
            (usage_priority != null && typeof usage_priority !== 'string') ||
            (workspace_key !== undefined && typeof workspace_key !== 'string') ||
            (codex_account_id != null && typeof codex_account_id !== 'string') ||
            (label !== undefined && typeof label !== 'string')) throw new Error('Invalid scope binding fields.');
        const pool = collectAvailableModelPool(dir);
        const scopes = saveScopeBinding(dir, {
          scope_type, key, template_id, codex_account_id, label, workspace_key, pool,
          usage_priority: usage_priority as UsagePriority | '' | null | undefined,
        });
        return jsonResponse({ ok: true, scopes, templates: listAvailableScopeTemplates(dir, pool) });
      } catch (err) {
        return jsonResponse({ ok: false, error: 'invalid_scope', message: (err as Error).message }, 400);
      }
    }, 'POST');
  }

  function responsibilityPreview(dataDir: string, config: ResponsibilityConfig) {
    const guard = readQuotaGuard(dataDir);
    const codexAvailable = !guard && isCodexAvailable(dataDir);
    const dshAvailable = isDshAvailable(dataDir);
    const lang = loadRuntimeConfig({ dataDir }).prompt_lang || 'zh';
    return {
      compiled_preview: guard ? compileQuotaPolicy(config, guard, dshAvailable, { lang, mode: 'full' })
        : compileAgentsRoutingBlock(config, { codexAvailable, dshAvailable, lang, mode: 'full' }),
      prompt_lang: lang,
      baseline_presets: BUILTIN_EXECUTION_BASELINES,
      dsh_model_efforts: resolveDshModelEfforts(dataDir),
      codex_available: codexAvailable,
      dsh_available: dshAvailable,
      codex_unavailable_reason: guard ? 'quota' : (codexAvailable ? '' : 'disabled'),
    };
  }

  function responsibilityResponse(dataDir: string, config: ResponsibilityConfig, pool: AvailableModelPool) {
    const preview = responsibilityPreview(dataDir, config);
    const localizedConfig: ResponsibilityConfig = {
      ...config,
      rules: config.rules.map((r) => ({ ...r, ...localizeBuiltinRuleText(r, preview.prompt_lang) })),
    };
    return jsonResponse({ ok: true, config: localizedConfig, ...preview, builtin_presets: buildBuiltinPresetsMap(pool, preview.prompt_lang, config.preset_overrides) });
  }

  app.api('/api/responsibilities', async () => {
    const dataDir = resolveDataDir();
    const config = loadResponsibilities(dataDir);
    return responsibilityResponse(dataDir, config, collectAvailableModelPool(dataDir));
  }, 'GET');

  app.api('/api/responsibilities/preview', async () => {
    const dataDir = resolveDataDir();
    const config = loadResponsibilities(dataDir);
    return jsonResponse({ ok: true, ...responsibilityPreview(dataDir, config) });
  }, 'GET');

  app.api('/api/responsibilities/preview', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      const base = loadResponsibilities(dataDir);
      const draftInput = {
        ...base,
        ...(payload.usage_priority !== undefined ? { usage_priority: payload.usage_priority } : {}),
        ...(Array.isArray(payload.rules) ? { rules: payload.rules } : {}),
      };
      const draft = validateResponsibilityConfig(draftInput);
      return jsonResponse({ ok: true, ...responsibilityPreview(dataDir, draft) });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_responsibilities', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/responsibilities/auto-substitute', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      if (typeof payload.auto_substitute !== 'boolean') throw new Error('auto_substitute must be a boolean');
      const dataDir = resolveDataDir();
      const saved = setAutoSubstitute(dataDir, PLUGIN_ROOT, payload.auto_substitute);
      patchCachedDoctor(dataDir, PLUGIN_ROOT, { responsibilities: saved });
      return responsibilityResponse(dataDir, saved, collectAvailableModelPool(dataDir));
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_responsibilities', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/responsibilities/baseline', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const baseline = payload.execution_baseline ?? payload;
      const dataDir = resolveDataDir();
      const saved = setExecutionBaseline(dataDir, PLUGIN_ROOT, baseline);
      patchCachedDoctor(dataDir, PLUGIN_ROOT, { responsibilities: saved });
      return responsibilityResponse(dataDir, saved, collectAvailableModelPool(dataDir));
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_responsibilities', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/responsibilities/templates/save', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const templates = Array.isArray(ctx?.body) ? ctx.body : payload.custom_templates ?? payload;
      const dataDir = resolveDataDir();
      const saved = saveCustomTemplates(dataDir, templates);
      patchCachedDoctor(dataDir, PLUGIN_ROOT, { responsibilities: saved });
      return responsibilityResponse(dataDir, saved, collectAvailableModelPool(dataDir));
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_responsibilities', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/responsibilities/save', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      const config = payload.config ?? payload;
      const saved = saveResponsibilities(dataDir, PLUGIN_ROOT, config && typeof config === 'object'
        ? { ...config, preserve_templates: payload.preserve_templates === true }
        : config);
      patchCachedDoctor(dataDir, PLUGIN_ROOT, { responsibilities: saved });
      return responsibilityResponse(dataDir, saved, collectAvailableModelPool(dataDir));
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_responsibilities', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/responsibilities/preset', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const preset = String(payload.preset || '').trim().toLowerCase() as Exclude<ResponsibilityPreset, 'custom'>;
      if (!['flagship', 'balanced', 'budget', 'main-dsh', 'ultra-dsh', 'max-offload', 'conservative', 'dual-engine'].includes(preset)) {
        return jsonResponse({ ok: false, error: 'invalid_preset', message: `Unsupported preset: ${preset}` }, 400);
      }
      const dataDir = resolveDataDir();
      const pool = collectAvailableModelPool(dataDir);
      const saved = applyResponsibilityPreset(dataDir, PLUGIN_ROOT, preset, pool);
      patchCachedDoctor(dataDir, PLUGIN_ROOT, { responsibilities: saved });
      return responsibilityResponse(dataDir, saved, pool);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'failed', message: (err as Error).message }, 400);
    }
  }, 'POST');

  // --- Gateways API ---
  app.api('/api/gateways', async () => {
    const dataDir = resolveDataDir();
    return jsonResponse({ ok: true, ...listMaskedGateways(dataDir) });
  }, 'GET');

  const gatewayError = (err: unknown) => jsonResponse({
    ok: false,
    error: 'invalid_gateway',
    message: err instanceof Error ? err.message : String(err),
  }, 400);

  app.api('/api/gateways/save', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
        throw new Error('enabled must be a boolean.');
      }
      if (payload.max_concurrency !== undefined && (
        typeof payload.max_concurrency !== 'number'
        || !Number.isSafeInteger(payload.max_concurrency)
        || payload.max_concurrency < 0
      )) {
        throw new Error('max_concurrency must be a non-negative integer.');
      }
      if (payload.quota_url !== undefined && typeof payload.quota_url !== 'string') {
        throw new Error('quota_url must be a string.');
      }
      if (payload.quota_token !== undefined && typeof payload.quota_token !== 'string') {
        throw new Error('quota_token must be a string.');
      }
      if (payload.clear_quota_token !== undefined && typeof payload.clear_quota_token !== 'boolean') {
        throw new Error('clear_quota_token must be a boolean.');
      }
      if (payload.order !== undefined && (
        typeof payload.order !== 'number'
        || !Number.isFinite(payload.order)
        || !Number.isInteger(payload.order)
      )) {
        throw new Error('order must be a finite integer.');
      }
      if (payload.peak_2x_window !== undefined && (
        payload.peak_2x_window !== 'auto'
        && payload.peak_2x_window !== 'deepseek'
        && payload.peak_2x_window !== 'none'
      )) {
        throw new Error('peak_2x_window must be one of: auto, deepseek, none.');
      }
      // The engines UI posts sparse updates (for example { id, enabled } to
      // toggle a provider). Patch existing profiles inside the gateways.json
      // lock so a concurrent base_url/secret_ref update is never clobbered by
      // a stale read-modify-write snapshot. The existence read below is only a
      // create-vs-update discriminator; it is never used as a merge source.
      const gatewayId = String(payload.id ?? '').trim();
      const patchExisting = Boolean(gatewayId)
        && loadGatewaysStore(dataDir).gateways.some(gateway => gateway.id === gatewayId);
      const res = patchExisting
        ? patchGatewayProfile(dataDir, gatewayId, { ...payload, id: gatewayId })
        : saveGatewayProfile(dataDir, payload as Parameters<typeof saveGatewayProfile>[1]);
      if (payload.set_default === true) {
        updateRuntimeConfig({ default_gateway_id: res.store.default_gateway_id }, { dataDir, pluginRoot: PLUGIN_ROOT });
      }
      invalidateDoctorCache();
      const snap = buildPoolsSnapshot(dataDir);
      return jsonResponse({
        ok: true,
        ...listMaskedGateways(dataDir),
        saved: res.gateway,
        dsh_unified_models: snap.unified_models,
        dsh_gateway_occupancy: snap.gateway_occupancy,
        dsh_pool_strategy: snap.pool_strategy,
        is_peak_2x: snap.is_peak_2x,
      });
    } catch (err) {
      return gatewayError(err);
    }
  }, 'POST');

  app.api('/api/gateways/delete', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const id = String(payload.id || '').trim();
      const dataDir = resolveDataDir();
      const store = deleteGatewayProfile(dataDir, id);
      if (loadRuntimeConfig({ dataDir }).default_gateway_id === id) {
        updateRuntimeConfig({ default_gateway_id: store.default_gateway_id }, { dataDir, pluginRoot: PLUGIN_ROOT });
      }
      invalidateDoctorCache();
      return jsonResponse({ ok: true, ...listMaskedGateways(dataDir) });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_gateway', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/gateways/default', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const id = String(payload.id || '').trim();
      const dataDir = resolveDataDir();
      setDefaultGateway(dataDir, id);
      updateRuntimeConfig({ default_gateway_id: id }, { dataDir, pluginRoot: PLUGIN_ROOT });
      invalidateDoctorCache();
      return jsonResponse({ ok: true, ...listMaskedGateways(dataDir) });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_gateway', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/gateways/test', async (data, ctx) => {
    const payload = mergePayload(data, ctx);
    const id = String(payload.id || '').trim();
    const dataDir = resolveDataDir();
    const res = await testGateway(dataDir, id);
    if (res.ok === true) {
      try { await refreshAllDshGatewayQuotas(dataDir, id); } catch { /* ignore */ }
      invalidateDoctorCache();
      const snap = buildPoolsSnapshot(dataDir);
      return jsonResponse({
        ...res,
        ...listMaskedGateways(dataDir),
        dsh_pools: snap.pools,
        dsh_unified_models: snap.unified_models,
        dsh_gateway_occupancy: snap.gateway_occupancy,
        dsh_pool_occupancy: snap.occupancy,
        dsh_pool_strategy: snap.pool_strategy,
        is_peak_2x: snap.is_peak_2x,
      }, 200);
    }
    return jsonResponse(res, 200);
  }, 'POST');

  app.api('/api/gateways/probe', async (data, ctx) => {
    const payload = mergePayload(data, ctx);
    const res = await probeGatewayEndpoint(resolveDataDir(), payload as unknown as GatewayProbeInput);
    return jsonResponse(res, 200);
  }, 'POST');

  app.api('/api/gateways/reorder', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      const ids = payload.ids;
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
        throw new Error('ids must be an array of gateway IDs.');
      }
      reorderGateways(dataDir, ids as string[]);
      invalidateDoctorCache();
      const snap = buildPoolsSnapshot(dataDir);
      return jsonResponse({
        ok: true,
        ...listMaskedGateways(dataDir),
        dsh_unified_models: snap.unified_models,
        dsh_gateway_occupancy: snap.gateway_occupancy,
        dsh_pool_strategy: snap.pool_strategy,
        is_peak_2x: snap.is_peak_2x,
      });
    } catch (err) {
      return gatewayError(err);
    }
  }, 'POST');

  app.api('/api/gateways/quota/refresh', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      const rawGatewayId = typeof payload.gateway_id === 'string' ? payload.gateway_id.trim() : '';
      await refreshAllDshGatewayQuotas(dataDir, rawGatewayId || undefined);
      invalidateDoctorCache();
      const snap = buildPoolsSnapshot(dataDir);
      return jsonResponse({
        ok: true,
        ...listMaskedGateways(dataDir),
        dsh_pools: snap.pools,
        dsh_unified_models: snap.unified_models,
        dsh_gateway_occupancy: snap.gateway_occupancy,
        dsh_pool_occupancy: snap.occupancy,
        dsh_pool_strategy: snap.pool_strategy,
        is_peak_2x: snap.is_peak_2x,
      });
    } catch (err) {
      return gatewayError(err);
    }
  }, 'POST');

  app.api('/api/gateways/health/clear', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      const gatewayId = String(payload.gateway_id ?? '').trim();
      if (!gatewayId) throw new Error('gateway_id is required.');
      const clearCooldown = payload.clear_cooldown === true;
      const clearAuthInvalid = payload.clear_auth_invalid === true;
      const gatewayPatch: Parameters<typeof updateGatewayRuntimeHealth>[2] = {};
      const memberPatch: Parameters<typeof updateDshPoolMember>[3] = {};
      if (clearCooldown) {
        gatewayPatch.cooldown_until = null;
        gatewayPatch.cooldown_reason = '';
        memberPatch.cooldown_until = null;
        memberPatch.cooldown_reason = '';
      }
      if (clearAuthInvalid) {
        gatewayPatch.auth_invalid_at = undefined;
        gatewayPatch.auth_invalid_reason = undefined;
        memberPatch.auth_invalid_at = undefined;
        memberPatch.auth_invalid_reason = undefined;
      }
      updateGatewayRuntimeHealth(dataDir, gatewayId, gatewayPatch);
      if (clearCooldown || clearAuthInvalid) {
        for (const pool of loadDshPoolsStore(dataDir).pools) {
          for (const member of pool.members) {
            if (member.gateway_id === gatewayId) updateDshPoolMember(dataDir, pool.id, member.id, memberPatch);
          }
        }
      }
      invalidateDoctorCache();
      const snap = buildPoolsSnapshot(dataDir);
      return jsonResponse({
        ok: true,
        ...listMaskedGateways(dataDir),
        dsh_pools: snap.pools,
        dsh_unified_models: snap.unified_models,
        dsh_gateway_occupancy: snap.gateway_occupancy,
      });
    } catch (err) {
      return gatewayError(err);
    }
  }, 'POST');

  // --- DSH Model Pools API ---
  function buildPoolsSnapshot(dataDir: string) {
    const store = loadDshPoolsStore(dataDir);
    const pools = store.pools;
    const occupancy = Object.fromEntries(pools.map((pool): [string, Record<string, number>] => (
      [pool.id, getDshPoolLiveOccupancy(dataDir, pool.id)]
    )));
    const gateway_occupancy = getDshGatewayLiveOccupancy(dataDir);
    const unified_models = listUnifiedDshModels(dataDir);
    const pool_strategy = store.default_strategy ?? 'sequential';
    const is_peak_2x = isDeepSeekPeakWindow(Date.now());
    return { pools, occupancy, gateway_occupancy, unified_models, pool_strategy, is_peak_2x };
  }

  // Pool members are normally created with client-side IDs, but accept a missing
  // one so the endpoint mirrors the optional id in its request contract.
  function assignMissingMemberIds(members: unknown): unknown {
    if (!Array.isArray(members)) return members;
    const used = new Set<string>();
    for (const raw of members) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const id = (raw as Record<string, unknown>).id;
        if (typeof id === 'string' && id.trim()) used.add(id.trim());
      }
    }
    return members.map((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
      const member = { ...(raw as Record<string, unknown>) };
      const currentId = member.id;
      if (typeof currentId !== 'string' || !currentId.trim()) {
        let id = `member-${index + 1}`;
        for (let suffix = 2; used.has(id); suffix += 1) id = `member-${index + 1}-${suffix}`;
        used.add(id);
        member.id = id;
      }
      return member;
    });
  }

  const poolsError = (err: unknown) => jsonResponse({
    ok: false,
    error: 'invalid_dsh_pool',
    message: err instanceof Error ? err.message : String(err),
  }, 400);

  app.api('/api/dsh/pools', () => {
    const dataDir = resolveDataDir();
    return jsonResponse({ ok: true, ...buildPoolsSnapshot(dataDir) });
  }, 'GET');

  app.api('/api/dsh/pools/save', (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
        throw new Error('enabled must be a boolean.');
      }
      if (Array.isArray(payload.members)) {
        for (const member of payload.members) {
          if (!member || typeof member !== 'object' || Array.isArray(member)) continue;
          const memberEnabled = (member as Record<string, unknown>).enabled;
          if (memberEnabled !== undefined && typeof memberEnabled !== 'boolean') {
            throw new Error('member enabled must be a boolean.');
          }
        }
      }
      if (payload.members !== undefined) payload.members = assignMissingMemberIds(payload.members);
      const saved = saveDshPool(dataDir, payload as unknown as Parameters<typeof saveDshPool>[1]);
      invalidateDoctorCache();
      return jsonResponse({ ok: true, saved, ...buildPoolsSnapshot(dataDir) });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  app.api('/api/dsh/pools/delete', (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      deleteDshPool(dataDir, String(payload.id ?? '').trim());
      invalidateDoctorCache();
      return jsonResponse({ ok: true, ...buildPoolsSnapshot(dataDir) });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  app.api('/api/dsh/pools/strategy', (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      const pool = setDshPoolStrategy(
        dataDir,
        String(payload.id ?? '').trim(),
        payload.strategy as Parameters<typeof setDshPoolStrategy>[2],
      );
      invalidateDoctorCache();
      return jsonResponse({ ok: true, pool, ...buildPoolsSnapshot(dataDir) });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  app.api('/api/dsh/pools/reorder', (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      const memberIds = payload.member_ids;
      if (!Array.isArray(memberIds) || !memberIds.every(id => typeof id === 'string')) {
        throw new Error('member_ids must be an array of member IDs.');
      }
      const pool = reorderDshPoolMembers(
        dataDir,
        String(payload.id ?? '').trim(),
        memberIds as string[],
      );
      invalidateDoctorCache();
      return jsonResponse({ ok: true, pool, ...buildPoolsSnapshot(dataDir) });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  app.api('/api/dsh/pools/member', (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      const patch: Parameters<typeof updateDshPoolMember>[3] = {};
      if (typeof payload.enabled === 'boolean') patch.enabled = payload.enabled;
      if (typeof payload.max_concurrency === 'number') patch.max_concurrency = payload.max_concurrency;
      if (payload.clear_cooldown === true) {
        patch.cooldown_until = null;
        patch.cooldown_reason = '';
      }
      if (payload.clear_auth_invalid === true) {
        // Explicit undefined keys override the previous member in normalizeMember's
        // spread and disappear from the persisted JSON, clearing stale auth failures.
        patch.auth_invalid_at = undefined;
        patch.auth_invalid_reason = undefined;
      }
      const member = updateDshPoolMember(
        dataDir,
        String(payload.pool_id ?? '').trim(),
        String(payload.member_id ?? '').trim(),
        patch,
      );
      invalidateDoctorCache();
      return jsonResponse({ ok: true, member, ...buildPoolsSnapshot(dataDir) });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  app.api('/api/dsh/pools/quota/refresh', async (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      const rawPoolId = typeof payload.pool_id === 'string' ? payload.pool_id.trim() : '';
      await refreshDshPoolQuotas(dataDir, rawPoolId || undefined);
      invalidateDoctorCache();
      return jsonResponse({ ok: true, ...buildPoolsSnapshot(dataDir) });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  app.api('/api/dsh/pool-strategy', (data, ctx) => {
    try {
      const dataDir = resolveDataDir();
      const payload = mergePayload(data, ctx);
      const store = setDshGlobalStrategy(dataDir, payload.strategy as Parameters<typeof setDshGlobalStrategy>[1]);
      invalidateDoctorCache();
      const snap = buildPoolsSnapshot(dataDir);
      return jsonResponse({
        ok: true,
        strategy: store.default_strategy,
        dsh_pools: snap.pools,
        dsh_unified_models: snap.unified_models,
        dsh_gateway_occupancy: snap.gateway_occupancy,
        dsh_pool_occupancy: snap.occupancy,
        dsh_pool_strategy: snap.pool_strategy,
        is_peak_2x: snap.is_peak_2x,
      });
    } catch (err) {
      return poolsError(err);
    }
  }, 'POST');

  function accountPoolPayload(dataDir: string) {
    const { strategy, active_account_id, accounts } = loadCodexAccountsStore(dataDir);
    return { ok: true, strategy, active_account_id, accounts,
      host_codex_login_available: hasHostCodexLogin(), quota_guard: readQuotaGuard(dataDir) };
  }

  function invalidateAccountCaches(clearQuota = true) {
    if (clearQuota) {
      lastFullQuota = null;
      lastQuotaAt = 0;
      cachedQuota = null;
      quotaRefreshPromise = null;
    }
    invalidateDoctorCache();
  }

  function accountsChanged(dataDir: string, clearQuota = true) {
    if (!process.env.CODEX_HOME?.trim()) syncPoolQuotaGuard(dataDir, PLUGIN_ROOT);
    invalidateAccountCaches(clearQuota);
  }

  app.api('/api/codex/accounts', async (data) => {
    const dataDir = resolveDataDir();
    if (truthy(data?.refresh)) {
      await readAllCodexAccountsQuota(dataDir, { pluginRoot: PLUGIN_ROOT, forceRefresh: true });
      accountsChanged(dataDir, false);
    }
    return jsonResponse(accountPoolPayload(dataDir));
  }, 'GET');

  function accountMutation(path: string, mutate: (dir: string, payload: Record<string, unknown>) => void | object, clearQuota = true) {
    app.api(path, (data, ctx) => {
      try {
        const dir = resolveDataDir();
        const result = mutate(dir, mergePayload(data, ctx));
        accountsChanged(dir, clearQuota);
        return jsonResponse({ ...accountPoolPayload(dir), ...result });
      } catch (err) {
        return jsonResponse({ ok: false, error: 'invalid_account', message: (err as Error).message }, 400);
      }
    }, 'POST');
  }

  for (const path of ['/api/codex/accounts/import-host', '/api/engines/codex/import-login']) {
    accountMutation(path, (dir) => {
      const { account } = importHostCodexAccount(dir);
      const imported_files = ['auth.json', 'config.toml', 'models_cache.json'].filter(file => existsSync(join(resolveHostCodexHome(), file)));
      return { account, imported_files, target_home: getCodexAccountHomeDir(dir, account.id) };
    });
  }
  accountMutation('/api/codex/accounts/import-json', (dir, { auth_json, label }) => {
    const raw = typeof auth_json === 'string' ? auth_json : JSON.stringify(auth_json);
    const { account } = importCodexAuthJson(dir, raw, typeof label === 'string' ? label : undefined);
    return { account };
  });
  accountMutation('/api/codex/accounts/update', (dir, payload) => {
    if (payload.strategy !== undefined) {
      if (!isCodexAccountStrategy(payload.strategy)) throw new Error('Invalid Codex account strategy.');
      setCodexAccountStrategy(dir, payload.strategy);
    } else if (payload.reorder !== undefined) {
      if (!Array.isArray(payload.reorder) || !payload.reorder.every(id => typeof id === 'string')) throw new Error('Expected an array of account IDs.');
      reorderCodexAccounts(dir, payload.reorder);
    } else {
      const id = String(payload.id || '');
      const { label, enabled } = payload;
      if ((enabled !== undefined && typeof enabled !== 'boolean') || (label !== undefined && typeof label !== 'string')) throw new Error('Invalid account fields.');
      updateCodexAccount(dir, id, { label, enabled, ...(payload.clear_cooldown === true ? { cooldown_until: null } : {}) });
      if (payload.set_active === true) setActiveCodexAccount(dir, id);
    }
  }, false);
  accountMutation('/api/codex/accounts/delete', (dir, { id }) => {
    deleteCodexAccount(dir, String(id || ''));
  });

  let codexLoginState: CodexLoginStatus = {
    active: false,
    mode: null,
    status: 'idle',
    url: '',
    code: '',
    message: '',
    updated_at: 0,
  };
  let codexLoginHandle: { cancel: () => void } | null = null;

  function startAccountLogin(payload: Record<string, unknown>) {
    const rawMode = String(payload.mode || 'browser').trim().toLowerCase();
    const mode: 'browser' | 'device' | 'api_key' =
      rawMode === 'device' ? 'device' : rawMode === 'api_key' ? 'api_key' : 'browser';
    const apiKey = typeof payload.api_key === 'string' ? payload.api_key.trim() : '';
    if (mode === 'api_key' && !apiKey) {
      return jsonResponse({ ok: false, error: 'missing_api_key', message: 'API key required' }, 400);
    }
    if (codexLoginHandle) {
      try { codexLoginHandle.cancel(); } catch { /* ignore */ }
      codexLoginHandle = null;
    }
    const dataDir = resolveDataDir();
    const label = typeof payload.label === 'string' ? payload.label : undefined;
    const stagingDir = process.env.CODEX_HOME?.trim() ? undefined : mkdtempSync(join(tmpdir(), 'agy-codex-login-'));
    function cleanup() {
      codexLoginHandle = null;
      if (!stagingDir) return;
      const remove = (attempt: number) => {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch (err) {
          console.error('Could not remove Codex login staging directory:', err);
          if (attempt < 3) setTimeout(() => remove(attempt + 1), 100 * (attempt + 1)).unref();
        }
      };
      remove(0);
    }
    try {
      const handle = startCodexLoginProcess({
        mode, apiKey, dataDir, pluginRoot: PLUGIN_ROOT, codexHomeOverride: stagingDir,
        onUpdate: (status) => {
          codexLoginState = status;
          if (status.status === 'error' || status.status === 'idle') cleanup();
        },
        onComplete: () => {
          try {
            if (stagingDir) {
              upsertCodexAccountFromHome(dataDir, stagingDir, { label });
              accountsChanged(dataDir);
            } else {
              invalidateAccountCaches();
            }
          } catch (err) {
            const message = (err as Error).message;
            codexLoginState = { ...codexLoginState, status: 'error', error: message, message };
          } finally {
            cleanup();
          }
        },
      });
      if (codexLoginState.active) codexLoginHandle = handle;
    } catch (err) {
      cleanup();
      return jsonResponse({ ok: false, error: 'login_failed', message: (err as Error).message }, 400);
    }
    return jsonResponse({ ok: true, login: codexLoginState });
  }
  for (const path of ['/api/codex/accounts/login', '/api/engines/codex/login']) {
    app.api(path, (data, ctx) => startAccountLogin(mergePayload(data, ctx)), 'POST');
  }

  app.api('/api/engines/codex/login/status', async () => {
    return jsonResponse({ ok: true, login: codexLoginState });
  }, 'GET');

  app.api('/api/engines/codex/login/cancel', async () => {
    if (codexLoginHandle) {
      try { codexLoginHandle.cancel(); } catch { /* ignore */ }
      codexLoginHandle = null;
    }
    codexLoginState = {
      active: false,
      mode: null,
      status: 'idle',
      url: '',
      code: '',
      message: '',
      updated_at: Date.now(),
    };
    return jsonResponse({ ok: true, login: codexLoginState });
  }, 'POST');

  app.api('/api/engines/model-params', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const dataDir = resolveDataDir();
      const patch: ConfigPatch = {};
      if (payload.model_params && typeof payload.model_params === 'object') {
        patch.model_params = payload.model_params as ConfigPatch['model_params'];
      }
      if (typeof payload.key === 'string' && payload.key.trim()) {
        patch.model_params = {
          [payload.key.trim()]: {
            reasoning_effort: typeof payload.reasoning_effort === 'string'
              ? (payload.reasoning_effort.trim().toLowerCase() as ConfigPatch['reasoning_effort'])
              : '',
            override_caller: payload.override_caller === undefined ? true : Boolean(payload.override_caller),
          },
        };
      }
      if (payload.engine_enabled && typeof payload.engine_enabled === 'object') {
        patch.engine_enabled = payload.engine_enabled as ConfigPatch['engine_enabled'];
      }
      if (typeof payload.auto_update_engines === 'boolean') {
        patch.auto_update_engines = payload.auto_update_engines;
      }
      if (payload.codex_network_access !== undefined) {
        if (typeof payload.codex_network_access !== 'boolean') {
          return jsonResponse({ ok: false, error: 'invalid_config', message: 'codex_network_access must be a boolean' }, 400);
        }
        patch.codex_network_access = payload.codex_network_access;
      }
      if (payload.sandbox_network_access !== undefined) {
        if (typeof payload.sandbox_network_access !== 'boolean') {
          return jsonResponse({ ok: false, error: 'invalid_config', message: 'sandbox_network_access must be a boolean' }, 400);
        }
        patch.sandbox_network_access = payload.sandbox_network_access;
      }
      if (payload.dsh_session_mode !== undefined) {
        if (typeof payload.dsh_session_mode !== 'string') {
          return jsonResponse({ ok: false, error: 'invalid_config', message: 'dsh_session_mode must be a string' }, 400);
        }
        patch.dsh_session_mode = payload.dsh_session_mode.trim().toLowerCase() as ConfigPatch['dsh_session_mode'];
      }
      const config = updateRuntimeConfig(patch, { dataDir, pluginRoot: PLUGIN_ROOT });
      if (patch.engine_enabled !== undefined) syncStoredRoutingPolicy(dataDir, PLUGIN_ROOT);
      invalidateDoctorCache();
      return jsonResponse({ ok: true, config });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_config', message: (err as Error).message }, 400);
    }
  }, 'POST');

  app.api('/api/tool-surface', (data) => {
    const dataDir = resolveDataDir();
    const config = loadRuntimeConfig({ dataDir });
    const store = loadGatewaysStore(dataDir);
    const gatewayId = data?.gateway_id || config.default_gateway_id || store.default_gateway_id;
    const gateway = store.gateways.find(g => g.id === gatewayId);
    const backend = data?.backend;
    const sessionMode = data?.session_mode ?? config.dsh_session_mode;
    const sandbox = data?.sandbox ?? config.default_sandbox;
    const approvalPolicy = data?.approval_policy ?? config.dsh_approval_policy;
    if ((backend !== undefined && !isChoice(BACKEND_IDS, backend)) || !isChoice(DSH_SESSION_MODES, sessionMode) || !isChoice(SANDBOX_MODES, sandbox)
      || (approvalPolicy !== undefined && !isChoice(['never', 'ask'] as const, approvalPolicy)) || typeof gatewayId !== 'string'
      || (data?.model !== undefined && typeof data.model !== 'string')) {
      return jsonResponse({ ok: false, error: 'invalid_tool_surface' }, 400);
    }
    try {
      const route = backend === undefined ? resolveRoute({
        dataDir, config, requestedGatewayId: typeof data?.gateway_id === 'string' ? data.gateway_id : undefined,
        requestedModel: data?.model,
      }) : undefined;
      const effectiveSandbox = config.default_sandbox === 'read-only' ? 'read-only' : sandbox;
      const browserEnabled = config.browser_policy === 'off'
        ? false
        : data?.browser === undefined
          ? config.browser_policy === 'always'
          : truthy(data.browser);
      const subagentEnabled = config.subagent_policy === 'off'
        ? false
        : data?.subagent !== undefined
          ? truthy(data.subagent)
          : config.subagent_policy === 'always'
            ? true
            : effectiveSandbox !== 'read-only';
      return jsonResponse({ ok: true, tools: describeToolSurface({
        backend: backend ?? route?.backend,
        dataDir,
        gatewayId: route?.gateway.id ?? gatewayId,
        model: data?.model || (route?.gateway ?? gateway)?.default_model || config.default_model,
        sessionMode,
        sandbox: effectiveSandbox,
        browserEnabled,
        subagentEnabled,
        approvalPolicy,
      }) });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_tool_surface', message: (err as Error).message }, 400);
    }
  }, 'GET');

  app.api('/api/context-budget', (data) => {
    const dataDir = resolveDataDir();
    const sandbox = data?.sandbox ?? loadRuntimeConfig({ dataDir }).default_sandbox;
    if (!isChoice(SANDBOX_MODES, sandbox)) {
      return jsonResponse({ ok: false, error: 'invalid_context_budget', message: 'Invalid sandbox mode' }, 400);
    }
    try {
      const budget = computeContextBudget({
        dataDir,
        pluginRoot: PLUGIN_ROOT,
        sandbox,
      });
      return jsonResponse({ ok: true, budget });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'failed', message: (err as Error).message }, 500);
    }
  }, 'GET');

  app.api('/api/engines/overview', async (data) => {
    const dataDir = resolveDataDir();
    const rt = await checkAllRuntimesStatus({
      dataDir,
      pluginRoot: PLUGIN_ROOT,
      force: truthy(data?.refresh),
    });
    const config = loadRuntimeConfig({ dataDir });
    const gw = listMaskedGateways(dataDir);
    const gateways = [...gw.gateways].sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
    const codexCatalog = readCodexModelsCatalog(getCodexModelsCachePath(process.env, dataDir));
    const engineModels = listAvailableEngineModels(dataDir, config, {
      codexCatalogModels: codexCatalog.map((m) => m.slug),
    }).sort((a, b) => {
      if (a.backend !== b.backend) return a.backend.localeCompare(b.backend);
      return compareModelSlugs(a.model, b.model);
    });
    const runs = applyLiveness(readRunsWithPending(dataDir), dataDir, config.timeout_seconds);
    const runningByEngine: Record<BackendId, number> = { dsh: 0, codex: 0 };
    const runningByGateway: Record<string, number> = {};
    const runningByModel: Record<string, number> = {};
    for (const r of runs) {
      if (r.status !== 'running') continue;
      if (r.backend === 'dsh' || r.backend === 'codex') {
        runningByEngine[r.backend] += 1;
      }
      if (r.gateway_id) {
        runningByGateway[r.gateway_id] = (runningByGateway[r.gateway_id] || 0) + 1;
      }
      if (r.backend && r.model) {
        const mk = `${r.backend}:${r.model}`;
        runningByModel[mk] = (runningByModel[mk] || 0) + 1;
      }
    }
    const nodeInfo = resolveModernNodeAndNpm(PLUGIN_ROOT, dataDir);
    const pool = loadCodexAccountsStore(dataDir);
    const dshPoolSnapshot = buildPoolsSnapshot(dataDir);
    return jsonResponse({
      ok: true,
      ...rt,
      progress: summarizeRuntimeProgress(),
      progress_by_backend: runtimeProgressByBackend,
      codex_login: codexLoginState,
      codex_accounts: pool.accounts,
      codex_accounts_strategy: pool.strategy,
      codex_active_account_id: pool.active_account_id,
      gateways,
      dsh_pools: dshPoolSnapshot.pools,
      dsh_pool_occupancy: dshPoolSnapshot.occupancy,
      dsh_gateway_occupancy: dshPoolSnapshot.gateway_occupancy,
      dsh_unified_models: dshPoolSnapshot.unified_models,
      dsh_pool_strategy: dshPoolSnapshot.pool_strategy,
      dsh_pool_is_peak_2x: dshPoolSnapshot.is_peak_2x,
      dsh_image_models: Object.fromEntries(gateways.filter(g => g.protocol !== 'native-oauth')
        .map(g => [g.id, [...dshImageModels(dataDir, g.id)]])),
      engine_models: engineModels,
      running_counts: {
        total: runningByEngine.dsh + runningByEngine.codex,
        by_engine: runningByEngine,
        by_gateway: runningByGateway,
        by_model: runningByModel,
      },
      host_codex_login_available: hasHostCodexLogin(),
      auto_update_engines: config.auto_update_engines,
      codex_network_access: config.codex_network_access,
      sandbox_network_access: config.sandbox_network_access,
      engine_enabled: config.engine_enabled,
      dsh_session_mode: config.dsh_session_mode,
      node_runtime: {
        major: nodeInfo.major,
        is_builtin: nodeInfo.isElectron,
      },
    });
  }, 'GET');

  // --- Runtimes & Upstream Watcher API (Per-Backend Non-Blocking Async) ---
  const makeIdleProgress = (backend: BackendId): RuntimeInstallProgress => ({
    active: false,
    backend,
    stage: 'idle',
    message: '',
    pct: 0,
    updated_at: 0,
  });
  const runtimeProgressByBackend: RuntimeProgressMap = {
    codex: makeIdleProgress('codex'),
    dsh: makeIdleProgress('dsh'),
  };
  const runtimeOpInFlight: Partial<Record<BackendId, Promise<void>>> = {};

  const summarizeRuntimeProgress = (): RuntimeInstallProgress & { progress_by_backend: RuntimeProgressMap } => {
    const entries = [runtimeProgressByBackend.dsh, runtimeProgressByBackend.codex];
    const activeOnes = entries.filter((p) => p.active);
    if (activeOnes.length > 0) {
      const avgPct = Math.round(activeOnes.reduce((s, p) => s + (p.pct || 0), 0) / activeOnes.length);
      const latest = activeOnes.sort((a, b) => b.updated_at - a.updated_at)[0];
      return {
        active: true,
        backend: activeOnes.length > 1 ? 'all' : latest.backend,
        stage: latest.stage,
        message: latest.message,
        pct: avgPct,
        updated_at: latest.updated_at,
        progress_by_backend: { ...runtimeProgressByBackend },
      };
    }
    const recent = [...entries].sort((a, b) => b.updated_at - a.updated_at)[0];
    return {
      ...recent,
      progress_by_backend: { ...runtimeProgressByBackend },
    };
  };

  const launchBackendInstallAsync = (backend: BackendId): boolean => {
    if (runtimeOpInFlight[backend]) return false;
    const dataDir = resolveDataDir();
    runtimeProgressByBackend[backend] = {
      active: true,
      backend,
      stage: 'cleaning',
      message: `Preparing ${backend}...`,
      pct: 8,
      updated_at: Date.now(),
    };
    runtimeOpInFlight[backend] = (async () => {
      try {
        const res = await installOrUpgradeBackend(backend, {
          dataDir,
          pluginRoot: PLUGIN_ROOT,
          onProgress: (p) => {
            runtimeProgressByBackend[backend] = p;
          },
        });
        invalidateDoctorCache();
        try {
          await checkAllRuntimesStatus({ dataDir, pluginRoot: PLUGIN_ROOT, force: true });
        } catch {
          // ignore status refresh transient error
        }
        runtimeProgressByBackend[backend] = {
          active: false,
          backend,
          stage: res.ok ? 'done' : 'error',
          message: res.ok ? 'Ready' : (res.error || 'Install failed'),
          pct: res.ok ? 100 : 0,
          ...(!res.ok && res.error ? { error: res.error } : {}),
          updated_at: Date.now(),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        invalidateDoctorCache();
        runtimeProgressByBackend[backend] = {
          active: false,
          backend,
          stage: 'error',
          message: msg,
          pct: 0,
          error: msg,
          updated_at: Date.now(),
        };
      } finally {
        delete runtimeOpInFlight[backend];
      }
    })();
    return true;
  };

  app.api('/api/runtimes', async (data) => {
    const status = await checkAllRuntimesStatus({
      dataDir: resolveDataDir(),
      pluginRoot: PLUGIN_ROOT,
      force: truthy(data?.refresh),
    });
    return jsonResponse({
      ok: true,
      ...status,
      progress: summarizeRuntimeProgress(),
      progress_by_backend: runtimeProgressByBackend,
    });
  }, 'GET');

  app.api('/api/runtimes/check', async () => {
    const status = await checkAllRuntimesStatus({
      dataDir: resolveDataDir(),
      pluginRoot: PLUGIN_ROOT,
      force: true,
    });
    invalidateDoctorCache();
    return jsonResponse({
      ok: true,
      ...status,
      progress: summarizeRuntimeProgress(),
      progress_by_backend: runtimeProgressByBackend,
    });
  }, 'POST');

  app.api('/api/runtimes/progress', async () => jsonResponse(summarizeRuntimeProgress()), 'GET');

  app.api('/api/runtimes/install', async (data, ctx) => {
    const payload = mergePayload(data, ctx);
    const backend = String(payload.backend || '').trim().toLowerCase() as BackendId;
    if (!BACKEND_IDS.includes(backend)) {
      return jsonResponse({ ok: false, error: 'invalid_backend', message: `Unsupported backend: ${backend}` }, 400);
    }
    const started = launchBackendInstallAsync(backend);
    return jsonResponse({
      ok: true,
      started,
      backends: [backend],
      progress: summarizeRuntimeProgress(),
      progress_by_backend: runtimeProgressByBackend,
    });
  }, 'POST');

  app.api('/api/runtimes/upgrade', async (data, ctx) => {
    const payload = mergePayload(data, ctx);
    const backend = String(payload.backend || '').trim().toLowerCase() as BackendId;
    if (!BACKEND_IDS.includes(backend)) {
      return jsonResponse({ ok: false, error: 'invalid_backend', message: `Unsupported backend: ${backend}` }, 400);
    }
    const started = launchBackendInstallAsync(backend);
    return jsonResponse({
      ok: true,
      started,
      backends: [backend],
      progress: summarizeRuntimeProgress(),
      progress_by_backend: runtimeProgressByBackend,
    });
  }, 'POST');

  app.api('/api/runtimes/upgrade-all', async () => {
    const dataDir = resolveDataDir();
    const cur = await checkAllRuntimesStatus({ dataDir, pluginRoot: PLUGIN_ROOT, force: false });
    const targets = BACKEND_IDS.filter((id) => cur.backends[id].update_available || !cur.backends[id].found);
    const launchList = targets.length ? targets : [...BACKEND_IDS];
    for (const id of launchList) {
      launchBackendInstallAsync(id);
    }
    return jsonResponse({
      ok: true,
      started: true,
      backends: launchList,
      progress: summarizeRuntimeProgress(),
      progress_by_backend: runtimeProgressByBackend,
    });
  }, 'POST');

  app.api('/api/runtimes/remove', async (data, ctx) => {
    const payload = mergePayload(data, ctx);
    const backend = String(payload.backend || '').trim().toLowerCase() as BackendId;
    if (!BACKEND_IDS.includes(backend)) {
      return jsonResponse({ ok: false, error: 'invalid_backend', message: `Unsupported backend: ${backend}` }, 400);
    }
    const dataDir = resolveDataDir();
    const removed = removeManagedBackend(backend, { dataDir });
    invalidateDoctorCache();
    const status = await checkAllRuntimesStatus({ dataDir, pluginRoot: PLUGIN_ROOT, force: false });
    return jsonResponse({ ok: true, removed, ...status });
  }, 'POST');

  // --- Quota, Stats, Runs & Direct Actions ---
  const configFor = (dataDir: string) => loadRuntimeConfig({ dataDir });
  const timeoutSecondsFor = (dataDir: string) => loadRuntimeConfig({ dataDir, includeToml: false }).timeout_seconds;
  const liveRuns = (dataDir: string) => applyLiveness(readRunsWithPending(dataDir), dataDir, timeoutSecondsFor(dataDir));
  const approvalsForRuns = (dataDir: string, ids: string[]) => ids.flatMap(id => listPendingApprovals(dataDir, id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));

  const quotaDataDir = resolveDataDir();
  let cachedQuota: QuotaSnapshot | null = null;
  let lastFullQuota: CodexQuota | null = null;
  let lastQuotaAt = 0;
  let quotaRefreshPromise: Promise<CodexQuota> | null = null;
  const wakeInFlightKeys = new Set<string>();
  const lastPoolQuotas = new Map<string, CodexQuota>();
  const lastPoolQuotaAt = new Map<string, number>();
  const poolQuotaInFlight = new Map<string, Promise<CodexQuota>>();
  let resumedAt = -Infinity;

  const isCodexAuthedFast = () => (
    Boolean(process.env.OPENAI_API_KEY?.trim())
    || existsSync(join(resolveCodexHome(process.env, quotaDataDir), 'auth.json'))
  );

  const emptyQuotaResponse = () => {
    const zero = {
      total_tokens: 0,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      calls: 0,
      spend_usd: null,
      cost_partial: false,
      weekly_percent: null,
    };
    return {
      logged_in: false,
      account_id: '',
      plan_type: null,
      observed_at: null,
      live_synced: false,
      five_hour: null,
      weekly: null,
      credits: null,
      overview: { today: { ...zero }, '7d': { ...zero }, '30d': { ...zero }, all: { ...zero } },
      daily: [],
      hourly_today: [],
      cycles: [],
      models_catalog: [],
      quota_guard: null,
    };
  };

  function activePoolAccountId(): string | undefined {
    if (process.env.CODEX_HOME?.trim()) return undefined;
    const pool = loadCodexAccountsStore(quotaDataDir);
    if (!pool.accounts.length) return undefined;
    return pool.active_account_id || pool.accounts.find(a => a.enabled && !a.auth_invalid_at)?.id || pool.accounts[0]?.id;
  }

  function wakeStatusPayload(accountId = activePoolAccountId()) {
    const quota = accountId ? (lastPoolQuotas.get(accountId) ?? null) : lastFullQuota;
    const flightKey = accountId || '__default__';
    return buildCodexWakePayload(loadWakeState(quotaDataDir, accountId), quota, { inFlight: wakeInFlightKeys.has(flightKey) });
  }

  function scheduleCodexAutoWake(
    quota: CodexQuota | null,
    opts: {
      accountId?: string;
      codexHome?: string;
      refreshQuota?: (force: boolean) => Promise<CodexQuota>;
    } = {},
  ) {
    if (!quota || truthy(process.env.AGY_HUB_NO_AUTO_WAKE)) return;
    const accountId = opts.accountId;
    const flightKey = accountId || '__default__';
    const st = reconcileCodexWakeState(quotaDataDir, quota, { accountId });
    if (!st.auto || !isCodexWeeklyPendingStart(quota) || wakeInFlightKeys.has(flightKey)) return;
    wakeInFlightKeys.add(flightKey);
    void wakeCodexCycle({
      dataDir: quotaDataDir,
      pluginRoot: PLUGIN_ROOT,
      accountId,
      codexHome: opts.codexHome,
      quota,
      catalog: quota.models_catalog,
      refreshQuota: opts.refreshQuota ?? ((force) => refreshQuota(force)),
    })
      .catch((err) => {
        console.error('Codex auto-wake failed:', err);
      })
      .finally(() => {
        wakeInFlightKeys.delete(flightKey);
      });
  }

  async function refreshQuota(forceRefresh: boolean) {
    if (!isCodexAuthedFast()) {
      lastFullQuota = null;
      cachedQuota = null;
      lastQuotaAt = 0;
      return emptyQuotaResponse() as unknown as CodexQuota;
    }
    if (!forceRefresh && quotaRefreshPromise) return quotaRefreshPromise;
    const p = readCodexQuota(Date.now(), { dataDir: quotaDataDir, pluginRoot: PLUGIN_ROOT, forceRefresh })
      .then((quota) => {
        if (quotaRefreshPromise !== p) return quota;
        lastFullQuota = quota;
        lastQuotaAt = Date.now();
        if (quota.observed_at !== null && quota.observed_at > resumedAt
          && quota.observed_at >= (cachedQuota?.observed_at ?? -Infinity)) {
          const { five_hour, weekly, credits, observed_at } = quota;
          cachedQuota = { five_hour, weekly, credits, observed_at };
        }
        return quota;
      })
      .finally(() => {
        if (quotaRefreshPromise === p) quotaRefreshPromise = null;
      });
    quotaRefreshPromise = p;
    return p;
  }

  function cachePoolQuota(id: string, quota: CodexQuota) {
    lastPoolQuotas.set(id, quota);
    lastPoolQuotaAt.set(id, Date.now());
    return quota;
  }

  function refreshPoolQuota(id: string, forceRefresh: boolean): Promise<CodexQuota> {
    const pending = poolQuotaInFlight.get(id);
    if (pending) return pending;
    const refresh = (async () => {
      let quota: CodexQuota;
      try {
        quota = await readAccountQuota(quotaDataDir, id, { pluginRoot: PLUGIN_ROOT, forceRefresh });
      } catch (err) {
        const cached = lastPoolQuotas.get(id);
        if (!cached) throw err;
        return cachePoolQuota(id, { ...cached, live_synced: false });
      }
      const cached = lastPoolQuotas.get(id);
      return cachePoolQuota(id, quota.live_synced === false && cached ? { ...cached, live_synced: false } : quota);
    })().finally(() => poolQuotaInFlight.delete(id));
    poolQuotaInFlight.set(id, refresh);
    return refresh;
  }

  app.api('/api/quota', async (data) => {
    const pool = process.env.CODEX_HOME?.trim() ? undefined : loadCodexAccountsStore(quotaDataDir);
    const force = truthy(data?.refresh);
    if (pool?.accounts.length) {
      const id = String(data?.accountId || pool.active_account_id || pool.accounts.find(a => a.enabled)?.id || '');
      if (!id) return emptyQuotaResponse();
      if (!pool.accounts.some(a => a.id === id)) {
        return jsonResponse({ ok: false, error: 'unknown_account', message: 'Unknown Codex account.' }, 404);
      }
      const cached = lastPoolQuotas.get(id);
      let quota: CodexQuota;
      if (!force && cached && Date.now() - (lastPoolQuotaAt.get(id) ?? 0) < 60_000) {
        quota = cached;
      } else if (!force && !cached) {
        const snapshot = await readAccountQuota(quotaDataDir, id, { pluginRoot: PLUGIN_ROOT, skipLive: true });
        const concurrent = lastPoolQuotas.get(id);
        if (concurrent) {
          quota = concurrent;
        } else {
          quota = cachePoolQuota(id, snapshot);
          void refreshPoolQuota(id, false).catch(() => {});
        }
      } else {
        quota = await refreshPoolQuota(id, force);
      }
      const previous = readQuotaGuard(quotaDataDir, -Infinity);
      const quota_guard = syncPoolQuotaGuard(quotaDataDir, PLUGIN_ROOT);
      if (!isDeepStrictEqual(previous, quota_guard)) invalidateDoctorCache();
      scheduleCodexAutoWake(quota, {
        accountId: id,
        codexHome: getCodexAccountHomeDir(quotaDataDir, id),
        refreshQuota: (forceRefresh) => refreshPoolQuota(id, forceRefresh),
      });
      return { ...quota, account_id: id, logged_in: true, quota_guard };
    }
    if ((pool && existsSync(getCodexAccountsFilePath(quotaDataDir))) || !isCodexAuthedFast()) {
      return emptyQuotaResponse();
    }
    let quota: CodexQuota;
    if (!force && lastFullQuota && Date.now() - lastQuotaAt < 60_000) {
      quota = lastFullQuota;
    } else if (!force && !lastFullQuota) {
      quota = await readCodexQuota(Date.now(), { dataDir: quotaDataDir, pluginRoot: PLUGIN_ROOT, skipLive: true });
      lastFullQuota = quota;
      lastQuotaAt = Date.now();
      void refreshQuota(false).catch(() => {});
    } else {
      quota = await refreshQuota(force);
    }
    const prevGuard = readQuotaGuard(quotaDataDir, -Infinity);
    const nextGuard = syncQuotaGuard(quotaDataDir, PLUGIN_ROOT, cachedQuota);
    if (!isDeepStrictEqual(prevGuard, nextGuard)) {
      invalidateDoctorCache();
    }
    scheduleCodexAutoWake(quota);
    return { ...quota, account_id: '', logged_in: true, quota_guard: readQuotaGuard(quotaDataDir) };
  }, 'GET');

  app.api('/api/quota/guard/resume', () => {
    const resumed = resumeQuotaGuard(quotaDataDir, PLUGIN_ROOT);
    if (resumed) {
      cachedQuota = null;
      resumedAt = Date.now();
    }
    invalidateDoctorCache();
    return { ok: true, resumed, quota_guard: null };
  }, 'POST');

  app.api('/api/quota/wake', (data) => {
    const accountId = typeof data?.accountId === 'string' && data.accountId.trim() ? data.accountId.trim() : undefined;
    return { ok: true, wake: wakeStatusPayload(accountId ?? activePoolAccountId()) };
  }, 'GET');

  app.api('/api/quota/wake/config', (data, ctx) => {
    const payload = mergePayload(data, ctx);
    if (typeof payload.auto !== 'boolean') {
      return jsonResponse({ ok: false, error: 'invalid_config', message: 'Expected boolean "auto".', wake: wakeStatusPayload() }, 400);
    }
    setCodexAutoWake(quotaDataDir, payload.auto);
    if (payload.auto) {
      const pool = process.env.CODEX_HOME?.trim() ? undefined : loadCodexAccountsStore(quotaDataDir);
      if (pool?.accounts.length) {
        for (const account of pool.accounts) {
          if (!account.enabled || account.auth_invalid_at) continue;
          const q = lastPoolQuotas.get(account.id);
          if (q) {
            scheduleCodexAutoWake(q, {
              accountId: account.id,
              codexHome: getCodexAccountHomeDir(quotaDataDir, account.id),
              refreshQuota: (forceRefresh) => refreshPoolQuota(account.id, forceRefresh),
            });
          }
        }
      } else if (lastFullQuota) {
        scheduleCodexAutoWake(lastFullQuota);
      }
    }
    return { ok: true, wake: wakeStatusPayload() };
  }, 'POST');

  app.api('/api/stats', async (data) => {
    try {
      return computeStats(liveRuns(resolveDataDir()), data);
    } catch (err) {
      return jsonResponse(
        {
          ...computeStats([]),
          error: 'failed',
          message: (err as Error).message,
        },
        500,
      );
    }
  }, 'GET');

  app.api('/api/runs', async (data) => {
    try {
      const dataDir = resolveDataDir();
      const pending = directoryFileStamps(join(dataDir, 'pending'));
      const active = directoryFileStamps(join(dataDir, 'active'));
      const snapshot = readRunsSnapshot(dataDir);
      const runs = applyLiveness(snapshot.runs, dataDir, timeoutSecondsFor(dataDir));
      const runningIds = runs.filter((run) => run.status === 'running').map((run) => run.run_id);
      const pendingApprovals = approvalsForRuns(dataDir, runningIds);
      const approvalStamps = runningIds.map(id => {
        const dir = approvalDirForRun(dataDir, id);
        return [id, statSync(dir, { throwIfNoEntry: false })?.mtimeMs, directoryFileStamps(dir)];
      });
      const limit = data?.limit !== undefined ? Number(data.limit) : 100;
      const lite = truthy(data?.lite);
      const queryCid = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
      const cfgCid = typeof app.config?.conversationId === 'string' ? app.config.conversationId.trim() : '';
      const agyDir = resolveAntigravityDir(dataDir);
      const db = agyDir && join(agyDir, 'conversation_summaries.db');
      const inputs = [
        dataDir, snapshot.stamp, pending, active, limit, lite, queryCid, cfgCid,
        statSync(join(dataDir, 'approvals'), { throwIfNoEntry: false })?.mtimeMs, approvalStamps, pendingApprovals,
        fileStamp(join(dataDir, 'conversations.json')), db && fileStamp(db), db && fileStamp(db + '-wal'),
        runningIds,
      ];
      const versionWithTitleCache = () => createHash('sha256')
        .update(JSON.stringify([...inputs, fileStamp(join(dataDir, 'conversation-cache.json'))])).digest('base64url');
      if (typeof data?.since === 'string') {
        const version = versionWithTitleCache();
        if (data.since === version) return jsonResponse({ unchanged: true, version, pending_approvals: pendingApprovals });
      }
      const sessions = buildSessionTree(runs, limit, lite);
      const stats = computeStats(runs, { limit: 20 });
      const convIds = new Set<string>();
      for (const sess of sessions) {
        for (const cid of sess.conversation_ids || []) {
          if (cid) convIds.add(cid);
        }
      }
      if (queryCid) convIds.add(queryCid);
      if (cfgCid) convIds.add(cfgCid);
      const conversations = await resolveAntigravityConversations(convIds, {
        dataDir,
        getMetadata: (cid, signal) => fetchConversationMetadataHidden(
          cid,
          typeof app.getConversationMetadata === 'function'
            ? (id) => app.getConversationMetadata(id)
            : null,
          signal,
        ),
      });
      return {
        version: versionWithTitleCache(),
        sessions,
        stats,
        active_count: runningIds.length,
        pending_approvals: pendingApprovals,
        data_dir: dataDir,
        conversations,
      };
    } catch (err) {
      return jsonResponse(
        {
          sessions: [],
          active_count: 0,
          stats: computeStats([]),
          data_dir: resolveDataDir(),
          conversations: {},
          error: 'failed',
          message: (err as Error).message,
        },
        500,
      );
    }
  }, 'GET');

  app.api('/api/runs/detail', async (data) => {
    const lite = truthy(data?.lite);
    try {
      const id = typeof data?.id === 'string' ? data.id.trim() : '';
      const rawRev = Number(data?.rev);
      const eventsRev = Number.isInteger(rawRev) && rawRev >= 0 ? rawRev : undefined;
      const afterNum = Number(data?.after ?? 0);
      const afterSeq = Number.isFinite(afterNum) && afterNum > 0 ? Math.floor(afterNum) : 0;
      const dataDir = resolveDataDir();
      const pending = readPendingRun(dataDir, id);
      let detail = getRunDetail(dataDir, id, afterSeq, {
        lite,
        ...(eventsRev !== undefined ? { eventsRev } : {}),
      });
      if (afterSeq > 0 && detail.ok && !detail.reset) {
        const revRegressed = eventsRev !== undefined && typeof detail.events_rev === 'number' && detail.events_rev < eventsRev;
        const seqRegressed = typeof detail.next_seq === 'number' && detail.next_seq < afterSeq;
        if (revRegressed || seqRegressed) {
          const fullDetail = getRunDetail(dataDir, id, 0, { lite });
          if (fullDetail.ok) detail = { ...fullDetail, reset: true };
        }
      }
      if (!detail.run && pending) {
        detail = {
          ok: true,
          run: pending,
          events: detail.events,
          next_seq: detail.next_seq,
          ...(typeof detail.events_rev === 'number' ? { events_rev: detail.events_rev } : {}),
          ...(detail.reset ? { reset: true } : {}),
          worked_blocks: detail.worked_blocks,
        };
        if (lite) detail.worked_blocks_omitted = true;
      }
      if (!detail.ok) {
        return jsonResponse(detail, detail.error === 'invalid_run_id' ? 400 : 404);
      }
      if (detail.run) [detail.run] = applyLiveness([detail.run], dataDir, timeoutSecondsFor(dataDir));
      return jsonResponse({ ...detail, pending_approvals: detail.run?.status === 'running' ? listPendingApprovals(dataDir, id) : [] });
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          events: [],
          next_seq: 0,
          worked_blocks: [],
          ...(lite && { worked_blocks_omitted: true }),
          error: 'failed',
          message: (err as Error).message,
        },
        500,
      );
    }
  }, 'GET');

  const failure = (status: number, error: string, message: string) => jsonResponse({ ok: false, error, message }, status);
  const withId = async (raw: unknown, handler: (id: string, dataDir: string) => Promise<unknown>) => {
    let id;
    try {
      id = assertSafeRunId(typeof raw === 'string' ? raw : '');
    } catch (err) {
      return failure(400, 'invalid_run_id', (err as Error).message);
    }
    try {
      return await handler(id, resolveDataDir());
    } catch (err) {
      return failure(500, 'failed', (err as Error).message);
    }
  };
  const withRun = (raw: unknown, handler: (run: HistoryRecord, dataDir: string) => Promise<unknown>) =>
    withId(raw, async (id, dataDir) => {
      const run = readRunsWithPending(dataDir).find((item) => item.run_id === id);
      return run ? handler(run, dataDir) : failure(404, 'not_found', `Run not found: ${id}`);
    });

  app.api('/api/approvals', (data) => {
    if (data?.runId !== undefined) {
      return withId(data.runId, async (id, dir) => {
        const running = liveRuns(dir).some(run => run.run_id === id && run.status === 'running');
        return jsonResponse({ ok: true, approvals: running ? listPendingApprovals(dir, id) : [] });
      });
    }
    const dir = resolveDataDir();
    const running = liveRuns(dir).filter(run => run.status === 'running').map(run => run.run_id);
    return jsonResponse({ ok: true, approvals: approvalsForRuns(dir, running) });
  }, 'GET');

  app.api('/api/approvals/decide', (data, ctx) => {
    const { run_id, approval_id, decision } = mergePayload(data, ctx);
    if (decision !== 'allowed-once' && decision !== 'rejected') {
      return failure(400, 'invalid_decision', 'Decision must be allowed-once or rejected.');
    }
    let approvalId: string;
    try {
      approvalId = assertApprovalId(typeof approval_id === 'string' ? approval_id : '');
    } catch (err) {
      return failure(400, 'invalid_approval_id', (err as Error).message);
    }
    return withRun(run_id, async (run, dir) => {
      if (applyLiveness([run], dir, timeoutSecondsFor(dir))[0].status !== 'running') {
        return failure(409, 'not_running', 'Run is no longer running.');
      }
      try {
        writeApprovalDecision(dir, run.run_id, approvalId, decision);
      } catch (err) {
        const error = err as NodeJS.ErrnoException;
        if (error.message === 'Approval is not pending' || error.code === 'EEXIST' || error.code === 'ENOENT') {
          return failure(409, 'not_pending', 'Approval is no longer pending.');
        }
        throw err;
      }
      return jsonResponse({ ok: true });
    });
  }, 'POST');

  function mediaResponse(result: ReturnType<typeof saveUploadedImage | typeof readAllowedImageAsDataUrl>) {
    const statuses = {
      invalid_image: 400, path_not_allowed: 403, not_found: 404, image_too_large: 413,
      unsupported_media_type: 415, write_failed: 500,
    };
    return jsonResponse(result, result.ok ? 200 : statuses[result.error]);
  }

  app.api('/api/media/upload', (data, ctx) =>
    mediaResponse(saveUploadedImage(resolveDataDir(), mergePayload(data, ctx))), 'POST');

  app.api('/api/media/image', (data) => {
    const rawSrc = typeof data?.path === 'string' ? data.path : '';
    if (!rawSrc.trim()) return failure(400, 'missing_path', 'Image path is required.');
    if (data.runId) {
      return withRun(data.runId, async (run, dataDir) => mediaResponse(readAllowedImageAsDataUrl({
        dataDir, rawSrc, runCd: run.cd, events: readRunEvents(dataDir, run.run_id),
      })));
    }
    return mediaResponse(readAllowedImageAsDataUrl({ dataDir: resolveDataDir(), rawSrc }));
  }, 'GET');

  app.api('/api/runs/steer', (data, ctx) => {
    const { run_id, note, images } = mergePayload(data, ctx);
    const text = typeof note === 'string' ? note.trim() : '';
    if (!text && !(Array.isArray(images) && images.length)) {
      return failure(400, 'empty_message', 'A note or at least one image is required.');
    }
    return withRun(run_id, async (run, dataDir) => {
      if (applyLiveness([run], dataDir, timeoutSecondsFor(dataDir))[0].status !== 'running') {
        return failure(409, 'run_not_running', 'Run is not currently running.');
      }
      if (run.backend !== 'dsh') {
        return failure(400, 'unsupported_backend', 'Live mid-turn steering is currently supported for running DSH sessions only.');
      }
      if (run.sandbox === 'read-only') {
        // A read-only DSH run cannot accept steering until its permission setup
        // has produced a live turn/stream; otherwise the injected message is lost.
        const events = readRunEvents(dataDir, run.run_id);
        let lastReconnectIdx = -1;
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i].kind === 'reconnect') {
            lastReconnectIdx = i;
            break;
          }
        }
        const currentAttemptEvents = lastReconnectIdx >= 0 ? events.slice(lastReconnectIdx + 1) : events;
        const active = currentAttemptEvents.some((event) => (
          event.kind === 'thinking'
          || event.kind === 'message'
          || event.kind === 'command'
          || event.kind === 'command_output'
          || event.kind === 'tool'
          || (event.kind === 'status' && event.raw_type === 'turn.started')
        ));
        if (!active) {
          return failure(409, 'steer_initializing', 'Run is still initializing read-only permissions; please retry in a moment.');
        }
      }
      const attachments = validateAttachmentImagePaths(dataDir, run.cd, images);
      if (!attachments.ok) return jsonResponse(attachments, 400);
      const { dir, id } = enqueueSteerMessage(dataDir, run.run_id, { text, images: attachments.paths });
      const res = await waitForSteerAck(dir, id, 4000);
      return res.ok ? jsonResponse({ ok: true, injected: true, id })
        : failure(504, res.error || 'steer_timeout', 'DSH did not confirm message injection.');
    });
  }, 'POST');

  app.api('/api/runs/cancel', (data, ctx) => {
    const body = ctx?.body;
    const id = body && typeof body === 'object' && 'id' in body ? body.id : data?.id;
    return withId(id, async (runId, dataDir) => {
      const result = await cancelRun(dataDir, runId);
      return jsonResponse(result, result.ok ? 200 : result.error === 'not_running' ? 404 : 400);
    });
  }, 'POST');

  app.api('/api/runs/files', (data) => withRun(data?.id, runFiles), 'GET');
  app.api('/api/runs/diff', (data) => withRun(data?.id, async (run) => {
    const result = await runDiff(run, data.file);
    return jsonResponse(result, !result.ok && result.error === 'invalid_file' ? 400 : 200);
  }), 'GET');

  app.api('/api/action/followup', (data, ctx) => {
    const payload = mergePayload(data, ctx);
    return withRun(payload.run_id, async (run, dir) => {
      const result = await followup(PLUGIN_ROOT, dir, run, payload, launcher);
      return jsonResponse(result, result.ok ? 200 : 400);
    });
  }, 'POST');

  app.api('/api/action/direct', async (data, ctx) => {
    try {
      const payload = mergePayload(data, ctx);
      const result = await startDirectRun(PLUGIN_ROOT, resolveDataDir(), payload, launcher);
      return jsonResponse(result, result.ok ? 200 : 400);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'failed', message: (err as Error).message }, 500);
    }
  }, 'POST');

  app.api('/api/config', async (data, ctx) => {
    if (
      ctx?.body !== undefined
      && ctx.body !== null
      && (typeof ctx.body !== 'object' || Array.isArray(ctx.body))
    ) {
      return jsonResponse({ ok: false, error: 'invalid_config', message: 'Config update body must be a JSON object' }, 400);
    }

    const payload = mergePayload(data, ctx);
    const dataDir = resolveDataDir();
    let config;
    try {
      config = updateRuntimeConfig(payload as ConfigPatch, { dataDir, pluginRoot: PLUGIN_ROOT });
    } catch (err) {
      return jsonResponse({ ok: false, error: 'invalid_config', message: (err as Error).message }, 400);
    }

    try {
      if (payload.engine_enabled !== undefined || payload.prompt_lang !== undefined) {
        syncStoredRoutingPolicy(dataDir, PLUGIN_ROOT);
      }
      const doctor = patchCachedDoctor(dataDir, PLUGIN_ROOT, { config });
      return jsonResponse({ ok: true, config, ...(doctor ? { doctor } : {}) }, 200);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'failed', message: (err as Error).message }, 500);
    }
  }, 'POST');

  // --- Plugin Self-Update API ---
  let updateInFlight: Promise<UpdateStatusPayload> | null = null;
  let updateInFlightForced = false;
  let updateInstallInFlight: Promise<UpdateInstallResult> | null = null;
  let updateInstallProgress: UpdateProgress | null = null;

  async function updateStatus({ refresh = false }: { refresh?: boolean } = {}): Promise<UpdateStatusPayload> {
    const dataDir = resolveDataDir();
    const updateCachePath = getUpdateCacheFilePath(dataDir);
    const currentVersion = readCurrentVersion(PLUGIN_ROOT);
    const mode = detectInstallMode(PLUGIN_ROOT);
    const noCheck = truthy(process.env.AGY_HUB_NO_UPDATE_CHECK || process.env.AGY_CODEX_NO_UPDATE_CHECK);
    if (!refresh) {
      const meta = readUpdateMeta(updateCachePath, currentVersion);
      if (!meta.stale || noCheck) {
        return noCheck ? { ...meta, ...mode, disabled: true } : { ...meta, ...mode };
      }
    }
    if (!updateInFlight || (refresh && !updateInFlightForced)) {
      const forced = Boolean(refresh);
      updateInFlightForced = forced;
      const pending = checkForUpdate({
        updateCachePath,
        currentVersion,
        force: forced,
      })
        .then((res) => ({ ...res, ...mode }))
        .finally(() => {
          if (updateInFlight === pending) {
            updateInFlight = null;
            updateInFlightForced = false;
          }
        });
      updateInFlight = pending;
    }
    return updateInFlight;
  }

  async function installUpdate(targetVersion: string | null = null): Promise<UpdateInstallResult> {
    const dataDir = resolveDataDir();
    const updateCachePath = getUpdateCacheFilePath(dataDir);
    const currentVersion = readCurrentVersion(PLUGIN_ROOT);
    const mode = detectInstallMode(PLUGIN_ROOT);
    if (!mode.can_self_update) {
      return {
        ok: false,
        error: 'unsupported',
        message: `Self-update is unavailable (${mode.install_mode})`,
        ...mode,
      };
    }
    if (!updateInstallInFlight) {
      updateInstallProgress = {
        active: true,
        stage: 'checking',
        version: targetVersion ? String(targetVersion).replace(/^v/i, '') : null,
        loaded: 0,
        total: null,
        files_done: 0,
        files_total: 0,
        pct: 2,
        updated_at: Date.now(),
      };
      updateInstallInFlight = installReleaseUpdate({
        rootDir: PLUGIN_ROOT,
        dataDir,
        updateCachePath,
        currentVersion,
        targetVersion,
        onProgress: (p) => {
          updateInstallProgress = { active: true, ...p, updated_at: Date.now() };
        },
      })
        .then((res) => {
          updateInstallProgress = {
            ...(updateInstallProgress || { pct: 100 }),
            active: Boolean(res && res.ok && res.updated && res.restarting),
            stage: res && res.updated ? 'restarting' : 'done',
            version: (res && res.version) || (updateInstallProgress && updateInstallProgress.version) || null,
            pct: 100,
            updated_at: Date.now(),
          };
          return res;
        })
        .catch((err) => {
          updateInstallProgress = {
            ...(updateInstallProgress || { pct: 0 }),
            active: false,
            stage: 'error',
            error: err instanceof Error ? err.message : String(err),
            updated_at: Date.now(),
          };
          throw err;
        })
        .finally(() => {
          updateInstallInFlight = null;
        });
    }
    return updateInstallInFlight;
  }

  app.api('/api/update', async (data) => {
    try {
      return await updateStatus({ refresh: truthy(data?.refresh) });
    } catch (err) {
      return {
        ...readUpdateMeta(getUpdateCacheFilePath(resolveDataDir()), readCurrentVersion(PLUGIN_ROOT)),
        ...detectInstallMode(PLUGIN_ROOT),
        error: 'failed',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }, 'GET');

  app.api('/api/update/progress', async () => (
    updateInstallProgress || { active: false, stage: 'idle', pct: 0 }
  ), 'GET');

  app.api('/api/update/install', async (data) => {
    try {
      const targetVer = typeof data?.version === 'string' && data.version.trim() ? data.version.trim() : null;
      const res = await installUpdate(targetVer);
      if (res && res.ok && res.updated && res.restarting) {
        setTimeout(() => {
          void flushUsageLedgers()
            .catch(err => console.error('Could not flush usage ledgers before restart:', err))
            .finally(() => process.exit(0));
        }, 300);
      }
      return res;
    } catch (err) {
      return {
        ok: false,
        error: 'install_failed',
        message: err instanceof Error ? err.message : String(err),
        ...detectInstallMode(PLUGIN_ROOT),
      };
    }
  }, 'POST');

  try {
    adaptConfigsForV2(quotaDataDir, PLUGIN_ROOT);
  } catch (err) {
    console.error('Could not adapt v2 configs / synchronize responsibilities to AGENTS.md on boot:', err);
  }

  const reconcileQuota = async () => {
    try {
      const pool = process.env.CODEX_HOME?.trim() ? undefined : loadCodexAccountsStore(quotaDataDir);
      if (pool?.accounts.length) {
        if (readQuotaGuard(quotaDataDir) || loadWakeState(quotaDataDir).auto) {
          for (const account of pool.accounts) {
            if (!account.enabled || account.auth_invalid_at) continue;
            try {
              const fresh = await refreshPoolQuota(account.id, false);
              scheduleCodexAutoWake(fresh, {
                accountId: account.id,
                codexHome: getCodexAccountHomeDir(quotaDataDir, account.id),
                refreshQuota: (force) => refreshPoolQuota(account.id, force),
              });
            } catch (err) {
              console.error(`Could not refresh quota for account ${account.id}:`, err);
            }
          }
        }
        const previous = readQuotaGuard(quotaDataDir, -Infinity);
        const next = syncPoolQuotaGuard(quotaDataDir, PLUGIN_ROOT);
        if (!isDeepStrictEqual(previous, next)) invalidateDoctorCache();
        return;
      }
      if (readQuotaGuard(quotaDataDir) || loadWakeState(quotaDataDir).auto) {
        try {
          const fresh = await refreshQuota(false);
          scheduleCodexAutoWake(fresh);
        } catch (err) {
          console.error('Could not refresh quota:', err);
        }
      }
      // Include an expired guard so restoring its rules also invalidates the cached doctor report.
      const previous = readQuotaGuard(quotaDataDir, -Infinity);
      const next = syncQuotaGuard(quotaDataDir, PLUGIN_ROOT, cachedQuota);
      if (!isDeepStrictEqual(previous, next)) invalidateDoctorCache();
    } catch (err) {
      console.error('Could not synchronize quota guard:', err);
    }
  };
  void reconcileQuota();
  const timer = setInterval(reconcileQuota, 60_000).unref();

  const reconcileRuntimes = async () => {
    try {
      if (
        truthy(process.env.AGY_HUB_DISABLE_UPSTREAM_CHECK)
        || truthy(process.env.AGY_HUB_DISABLE_AUTO_PULL)
      ) {
        return;
      }
      const cfg = configFor(quotaDataDir);
      if (!cfg.auto_update_engines) return;
      const status = await checkAllRuntimesStatus({ dataDir: quotaDataDir, pluginRoot: PLUGIN_ROOT, force: false });
      const activeRuns = liveRuns(quotaDataDir).filter((r) => r.status === 'running');
      for (const id of BACKEND_IDS) {
        if (runtimeOpInFlight[id]) continue;
        const info = status.backends[id];
        if (!info || info.source !== 'managed' || !info.update_available) continue;
        if (activeRuns.some((r) => r.backend === id)) continue;
        launchBackendInstallAsync(id);
      }
    } catch (err) {
      console.error('Could not reconcile engine updates:', err);
    }
  };
  const runtimeBootTimer = setTimeout(() => { void reconcileRuntimes(); }, 8000).unref();
  const runtimeTimer = setInterval(() => { void reconcileRuntimes(); }, 6 * 60 * 60_000).unref();
  const CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
  let cleanupInFlight: Promise<unknown> | null = null;
  const runScheduledCleanup = () => {
    if (shutdown.signal.aborted || cleanupInFlight) return;
    cleanupInFlight = cleanupStaleDataDir(quotaDataDir, {
      protectedProfileDirs: browserController?.listActiveProfileDirs?.(),
    })
      .catch(err => console.error('Could not run scheduled cleanup:', err))
      .finally(() => { cleanupInFlight = null; });
  };
  const cleanupBootTimer = truthy(process.env.AGY_HUB_DISABLE_AUTO_CLEANUP)
    ? undefined
    : setTimeout(runScheduledCleanup, 15_000).unref();
  const cleanupIntervalTimer = truthy(process.env.AGY_HUB_DISABLE_AUTO_CLEANUP)
    ? undefined
    : setInterval(runScheduledCleanup, CLEANUP_INTERVAL_MS).unref();

  const close = app.close.bind(app);
  const bridgeFile = join(quotaDataDir, 'browser-bridge.json');
  let bridgePublished = false;
  let closingBrowser: Promise<void> | undefined;
  function closeBrowser() {
    shutdown.abort();
    return closingBrowser ??= (async () => {
      try {
        if (bridgePublished && existsSync(bridgeFile)) {
          withFileLock(bridgeFile, () => {
            const owner = readJsonSafe<{ pid: number; token: string }>(bridgeFile);
            if (owner?.pid === process.pid && owner.token === browserContext.bridgeToken) rmSync(bridgeFile, { force: true });
          });
        }
      } finally { await browserController?.closeAll(); }
    })();
  }
  app.close = async () => {
    codexLoginHandle?.cancel();
    clearInterval(timer);
    clearTimeout(runtimeBootTimer);
    clearInterval(runtimeTimer);
    clearTimeout(cleanupBootTimer);
    clearInterval(cleanupIntervalTimer);
    await flushUsageLedgers().catch(err => console.error('Could not flush usage ledgers:', err));
    try { await closeBrowser(); }
    finally { await close(); }
  };
  try {
    const server = await app.run();
    if (server instanceof Server) {
      // The SDK buffers SSE and does not expose raw headers for bridge authentication.
      const sdkRequest = server.listeners('request')[0] as RequestListener | undefined;
      if (sdkRequest) server.removeListener('request', sdkRequest);
      server.prependListener('request', (req, res) => {
        const path = req.url?.split('?', 1)[0] ?? '';
        if (req.url && req.method === 'GET' && path === '/api/runs/stream') {
          void handleRunStreamRoute(req, res, new URL(req.url, 'http://localhost'), {
            dataDir: resolveDataDir(),
            shutdown: shutdown.signal,
          });
        } else if (
          browserController
          && req.url
          && (isBrowserBridgeRoute(path) || (req.method === 'GET' && path === '/api/browser/stream'))
        ) {
          void handleBrowserRoute(req, res, new URL(req.url, 'http://localhost'), browserContext);
        } else if (sdkRequest) {
          sdkRequest.call(server, req, res);
        } else {
          res.writeHead(404).end();
        }
      });
    }
    if (browserController && server instanceof Server) {
      const publishBridge = () => {
        const address = server.address();
        if (!address || typeof address === 'string' || shutdown.signal.aborted) return;
        try {
          withFileLock(bridgeFile, () => atomicWriteJson(bridgeFile, {
            pid: process.pid, url: 'http://127.0.0.1:' + address.port, token: browserContext.bridgeToken,
            updated_at: new Date().toISOString(),
          }, 0o600));
          bridgePublished = true;
        } catch (err) { console.error('Could not publish browser bridge:', err); }
      };
      if (server.listening) publishBridge();
      else server.once('listening', publishBridge);
    }
    if (server instanceof EventEmitter) {
      server.once('close', () => {
        void closeBrowser().catch(err => console.error('Could not close browser sessions:', err));
        void flushUsageLedgers().catch(err => console.error('Could not flush usage ledgers:', err));
        clearInterval(timer);
        clearTimeout(runtimeBootTimer);
        clearInterval(runtimeTimer);
        clearTimeout(cleanupBootTimer);
        clearInterval(cleanupIntervalTimer);
      });
    }
  } catch (err) {
    clearInterval(timer);
    clearTimeout(runtimeBootTimer);
    clearInterval(runtimeTimer);
    clearTimeout(cleanupBootTimer);
    clearInterval(cleanupIntervalTimer);
    await closeBrowser();
    throw err;
  }
}

if (!truthy(process.env.AGY_HUB_NO_SERVER || process.env.AGY_CODEX_NO_SERVER)) {
  const dataDir = resolveDataDir();
  const browserController = new BrowserSessionManager({
    dataDir,
    browserPath: loadRuntimeConfig({ dataDir }).browser_path,
  });
  await startSidecarApp(undefined, undefined, { browserController });
}
