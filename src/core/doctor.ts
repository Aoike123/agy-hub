import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ALLOWED_REASONING_EFFORTS, loadRuntimeConfig, readHooksState } from './config.js';
import { loadCodexAccountsStore } from './codex-accounts.js';
import { listUnifiedDshModels, loadDshPoolsStore } from './dsh-pools.js';
import { readJsonSafe } from './fs-atomic.js';
import { listMaskedGateways, redactSecrets } from './gateways.js';
import {
  getCodexAccountHomeDir,
  getCodexAccountsFilePath,
  getCodexModelsCachePath,
  resolveCodexHome,
  resolveDataDir,
  resolvePluginRoot,
} from './paths.js';
import { readQuotaGuard } from './quota-guard.js';
import { collectStrictGuardPatterns, loadResponsibilities, resolveEffectiveRules } from './responsibilities.js';
import { checkAllRuntimesStatus, invalidateRuntimeCheckInFlight, shareInFlightCheck } from './runtime-updater.js';
import { buildBackendSpawnSpec } from './runtimes.js';
import { runSubprocess } from './subprocess.js';
import { checkWindowsWorkspaceAcl } from './windows-sandbox.js';
import type {
  BackendDoctorInfo,
  BackendId,
  DoctorReport,
  ModelCatalogEntry,
  ResponsibilityConfig,
  RuntimeConfig,
} from './types.js';

const DOCTOR_CACHE_TTL_MS = 10_000;
const doctorInFlight = new Map<string, Promise<DoctorReport>>();
let cachedDoctor: { key: string; codexHome: string; at: number; report: DoctorReport } | null = null;
let doctorCacheEpoch = 0;

export function invalidateDoctorCache(): void {
  doctorCacheEpoch += 1;
  doctorInFlight.clear();
  invalidateRuntimeCheckInFlight();
  cachedDoctor = null;
}

export function patchCachedDoctor(
  dataDir: string,
  pluginRoot: string,
  patch: { config?: RuntimeConfig; responsibilities?: ResponsibilityConfig },
): DoctorReport | null {
  doctorCacheEpoch += 1;
  doctorInFlight.clear();
  const key = `${dataDir}|${pluginRoot}`;
  if (!cachedDoctor || cachedDoctor.key !== key) return null;
  let report = cachedDoctor.report;
  if (patch.config) {
    if ((patch.config.default_gateway_id && patch.config.default_gateway_id !== report.defaults.gateway_id)
      || patch.config.engine_enabled?.codex !== report.defaults.engine_enabled?.codex
      || patch.config.engine_enabled?.dsh !== report.defaults.engine_enabled?.dsh) {
      invalidateDoctorCache();
      return null;
    }
    report = {
      ...report,
      checked_at: new Date().toISOString(),
      defaults: {
        ...report.defaults,
        backend: patch.config.default_backend,
        gateway_id: patch.config.default_gateway_id || report.defaults.gateway_id,
        model: patch.config.default_model,
        reasoning_effort: patch.config.default_reasoning_effort,
        sandbox: patch.config.default_sandbox,
        timeout_seconds: patch.config.timeout_seconds,
        lock_model: patch.config.lock_model,
        lock_reasoning_effort: patch.config.lock_reasoning_effort,
        param_priority: patch.config.param_priority,
        auto_update_engines: patch.config.auto_update_engines,
        sandbox_network_access: patch.config.sandbox_network_access,
        codex_network_access: patch.config.sandbox_network_access,
        mcp_auto_approve: patch.config.mcp_auto_approve,
        engine_enabled: patch.config.engine_enabled,
        dsh_session_mode: patch.config.dsh_session_mode,
        browser_policy: patch.config.browser_policy,
        subagent_policy: patch.config.subagent_policy,
        worktree_policy: patch.config.worktree_policy,
        dsh_browser_enabled: patch.config.dsh_browser_enabled ?? false,
        dsh_approval_policy: patch.config.dsh_approval_policy,
        browser_path: patch.config.browser_path,
        model_params: patch.config.model_params,
        prompt_lang: patch.config.prompt_lang,
      },
    };
  }
  if (patch.responsibilities) {
    report = {
      ...report,
      checked_at: new Date().toISOString(),
      responsibilities_count: patch.responsibilities.rules.filter((r) => r.enabled).length,
      defaults: {
        ...report.defaults,
        delegation_model: patch.responsibilities.default_delegation_model || report.defaults.delegation_model,
        wait_mode: patch.responsibilities.default_wait_mode || report.defaults.wait_mode,
      },
    };
  }
  cachedDoctor = { ...cachedDoctor, report };
  return report;
}

const DEFAULT_MODEL_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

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

  const claudeMatch = s.match(/^claude[-_.]?(opus|fable|sonnet|haiku)[-_.]?(\d+)(?:\.(\d+))?/i);
  if (claudeMatch) {
    const family = claudeMatch[1].toLowerCase();
    const major = Number(claudeMatch[2] || 0);
    const minor = Number(claudeMatch[3] || 0);
    let tier = 50;
    if (family === 'opus' || family === 'fable') tier = 90;
    else if (family === 'sonnet') tier = 70;
    else if (family === 'haiku') tier = 30;
    return 90_000 + major * 1000 + minor * 100 + tier;
  }

  const verMatch = s.match(/(\d+)(?:\.(\d+))?/);
  if (verMatch) {
    const major = Number(verMatch[1] || 0);
    const minor = Number(verMatch[2] || 0);
    let tier = 40;
    if (/(astra|pro|opus|max|reasoner)/i.test(s)) tier = 70;
    else if (/(sol|fable|sonnet|std)/i.test(s)) tier = 55;
    else if (/(terra|codex)/i.test(s)) tier = 50;
    else if (/(luna|flash|mini|free|preview|lite)/i.test(s)) tier = 30;
    return 10_000 + major * 1000 + minor * 100 + tier;
  }

  return 5000;
}

export function compareModelSlugs(a: string, b: string): number {
  const diff = rankModelSlug(b) - rankModelSlug(a);
  if (diff !== 0) return diff;
  return String(a || '').localeCompare(String(b || ''));
}

export function readCodexModelsCatalog(cachePath?: string): ModelCatalogEntry[] {
  const target = cachePath || getCodexModelsCachePath();
  const parsed = readJsonSafe<{ models?: Array<Record<string, unknown>> }>(target);
  if (!parsed || !Array.isArray(parsed.models)) return [];

  const entries: Array<{ priority: number; order: number; entry: ModelCatalogEntry }> = [];
  let order = 0;
  for (const item of parsed.models) {
    if (!item || typeof item !== 'object') continue;
    const slug = typeof item.slug === 'string' ? item.slug.trim() : '';
    if (!slug) continue;
    const visibility = String(item.visibility || 'list').trim().toLowerCase();
    if (visibility === 'hide' || visibility === 'hidden') continue;

    const rawLevels = Array.isArray(item.supported_reasoning_levels)
      ? item.supported_reasoning_levels
      : [];
    const seenLevels = new Set<string>();
    const levels: string[] = [];
    for (const lvl of rawLevels) {
      const val = typeof lvl === 'string'
        ? lvl.trim().toLowerCase()
        : (lvl && typeof lvl === 'object' ? String((lvl as Record<string, unknown>).effort || '').trim().toLowerCase() : '');
      if (val && ALLOWED_REASONING_EFFORTS.has(val) && !seenLevels.has(val)) {
        seenLevels.add(val);
        levels.push(val);
      }
    }

    const priority = typeof item.priority === 'number' && Number.isFinite(item.priority)
      ? item.priority
      : 9999;

    entries.push({
      priority,
      order: order++,
      entry: {
        slug,
        display_name: String(item.display_name || slug).trim(),
        ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
        ...(typeof item.default_reasoning_level === 'string' && item.default_reasoning_level
          ? { default_reasoning_level: item.default_reasoning_level }
          : {}),
        supported_reasoning_levels: levels.length > 0 ? levels : [...DEFAULT_MODEL_REASONING_LEVELS],
      },
    });
  }

  entries.sort((a, b) => (
    compareModelSlugs(a.entry.slug, b.entry.slug)
    || (a.priority - b.priority)
    || (a.order - b.order)
  ));
  const seenSlugs = new Set<string>();
  const deduped: ModelCatalogEntry[] = [];
  for (const item of entries) {
    if (seenSlugs.has(item.entry.slug)) continue;
    seenSlugs.add(item.entry.slug);
    deduped.push(item.entry);
  }
  return deduped;
}

function cleanAuthText(stdout: string, stderr: string, exitCode: number | null): string {
  const combined = `${stdout}\n${stderr}`;
  if (/error loading configuration|CODEX_HOME points to|does not exist/i.test(combined)) {
    return 'Not logged in';
  }
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/(logged\s+in|not\s+logged\s+in|unauthenticated|login\s+required)/i.test(line)
      && !/^warning:/i.test(line)) {
      return line;
    }
  }
  const filtered = lines.filter((l) => !/^(warning:|warn\b|location:|caused\s+by:)/i.test(l));
  if (filtered.length > 0) return filtered[filtered.length - 1];
  return exitCode === 0 ? 'Logged in' : 'Not logged in';
}

interface DoctorOptions {
  dataDir?: string;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  forceRefresh?: boolean;
  skipAuthProbe?: boolean;
  workspacePath?: string;
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const cacheKey = `${dataDir}|${pluginRoot}`;
  const check = () => collectDoctorReport({ ...options, env, dataDir, pluginRoot }, cacheKey);
  if (options.env !== undefined && options.env !== process.env) return check();
  const flightBase = JSON.stringify([
    dataDir, pluginRoot, env.CODEX_HOME?.trim() ?? '', options.skipAuthProbe ? '1' : '0',
    env.PATH || env.Path || '', env.AGY_HUB_CODEX_BIN ?? '', env.CODEX_BIN ?? '',
    env.AGY_HUB_DSH_BIN ?? '', env.DSH_BIN ?? '',
  ]);
  return shareInFlightCheck(doctorInFlight, flightBase, options.forceRefresh, check);
}

async function collectDoctorReport(
  options: DoctorOptions & { dataDir: string; pluginRoot: string; env: NodeJS.ProcessEnv },
  cacheKey: string,
): Promise<DoctorReport> {
  const { dataDir, pluginRoot, env } = options;
  if (
    !options.forceRefresh
    && cachedDoctor
    && cachedDoctor.key === cacheKey
    && cachedDoctor.codexHome === (env.CODEX_HOME?.trim() ?? '')
    && Date.now() - cachedDoctor.at < DOCTOR_CACHE_TTL_MS
  ) {
    return cachedDoctor.report;
  }

  const started = performance.now();
  const startEpoch = doctorCacheEpoch;
  const config = loadRuntimeConfig({ dataDir, env });
  const hookState = readHooksState(pluginRoot);
  const respConfig = loadResponsibilities(dataDir);
  const strictPatterns = collectStrictGuardPatterns(dataDir, config.guard_dirs);
  const gwList = listMaskedGateways(dataDir, env);
  const enabledGateways = gwList.gateways.filter(g => g.enabled);
  const activeGateway = enabledGateways.find(g => g.id === config.default_gateway_id)
    || enabledGateways.find(g => g.id === gwList.default_gateway_id) || enabledGateways[0] || null;
  const quotaGuard = readQuotaGuard(dataDir);

  const runtimeCheck = await checkAllRuntimesStatus({
    dataDir,
    pluginRoot,
    env,
    force: Boolean(options.forceRefresh),
  });

  const codexInfo = runtimeCheck.backends.codex;
  const dshInfo = runtimeCheck.backends.dsh;

  let codexAuthed = Boolean(env.OPENAI_API_KEY?.trim());
  let codexAuthText = codexAuthed ? 'OPENAI_API_KEY set' : 'Not checked';

  const pool = env.CODEX_HOME?.trim() ? undefined : loadCodexAccountsStore(dataDir);
  const enabled = pool?.accounts.filter(account => account.enabled) ?? [];
  const eligible = enabled.filter(account => !account.auth_invalid_at);
  const active = eligible.find(account => account.id === pool?.active_account_id) ?? eligible[0];
  if (pool?.accounts.length) {
    const authenticated = eligible.filter(account => existsSync(join(getCodexAccountHomeDir(dataDir, account.id), 'auth.json')));
    codexAuthed ||= authenticated.length > 0;
    codexAuthText = `Codex accounts: ${authenticated.length}/${enabled.length} enabled accounts authenticated; active: ${active?.id || 'none'}`;
  } else if (pool && existsSync(getCodexAccountsFilePath(dataDir))) {
    codexAuthed = false;
    codexAuthText = 'No Codex accounts configured';
  } else if (!codexAuthed) {
    const codexHome = resolveCodexHome(env, dataDir);
    try {
      mkdirSync(codexHome, { recursive: true });
    } catch { /* ignore */ }
    const authJsonExists = existsSync(join(codexHome, 'auth.json'));
    if (!codexInfo.found) {
      codexAuthed = false;
      codexAuthText = 'Codex CLI missing';
    } else if (options.skipAuthProbe) {
      codexAuthed = authJsonExists;
      codexAuthText = authJsonExists ? 'Logged in (auth.json)' : 'Not logged in';
    } else {
      const spec = buildBackendSpawnSpec(codexInfo.bin, ['login', 'status'], {
        backend: 'codex',
        source: codexInfo.source,
        dataDir,
        pluginRoot,
        env: { ...env, CODEX_HOME: codexHome },
      });
      const authRes = await runSubprocess(spec.command, spec.args, {
        timeoutMs: 3000,
        env: spec.env,
      });
      codexAuthed = authRes.exitCode === 0;
      codexAuthText = redactSecrets(cleanAuthText(authRes.stdout, authRes.stderr, authRes.exitCode), dataDir);
    }
  }

  const readyDshCount = enabledGateways.filter(g => g.protocol !== 'native-oauth' && g.has_secret).length;
  const dshAuthed = Boolean(dshInfo.found && readyDshCount > 0);
  const dshAuthText = !dshInfo.found
    ? 'DSH CLI missing'
    : dshAuthed
      ? `${readyDshCount} provider${readyDshCount === 1 ? '' : 's'} ready`
      : 'No DSH provider configured';

  const nativeReady = codexAuthed && enabledGateways.some(g => g.protocol === 'native-oauth');
  const codexGatewayReady = enabledGateways.some(g => g.protocol === 'openai-responses' && g.has_secret);
  const backends: Record<BackendId, BackendDoctorInfo> = {
    codex: {
      id: 'codex',
      display_name: codexInfo.display_name,
      enabled: config.engine_enabled?.codex !== false,
      found: codexInfo.found,
      source: codexInfo.source,
      bin: codexInfo.bin,
      version: codexInfo.installed_version || '',
      latest_version: codexInfo.latest_version,
      update_available: codexInfo.update_available,
      authenticated: nativeReady || codexGatewayReady,
      auth_text: !nativeReady && codexGatewayReady ? 'Gateway API key ready' : codexAuthText,
      supported_protocols: codexInfo.supported_protocols,
    },
    dsh: {
      id: 'dsh',
      display_name: dshInfo.display_name,
      enabled: config.engine_enabled?.dsh !== false,
      found: dshInfo.found,
      source: dshInfo.source,
      bin: dshInfo.bin,
      version: dshInfo.installed_version || '',
      latest_version: dshInfo.latest_version,
      update_available: dshInfo.update_available,
      authenticated: dshAuthed,
      auth_text: dshAuthText,
      supported_protocols: dshInfo.supported_protocols,
    },
  };

  const codexReady = Boolean(backends.codex.enabled && codexInfo.found && backends.codex.authenticated);
  const dshReady = Boolean(backends.dsh.enabled && dshInfo.found && dshAuthed);
  const anyEngineReady = codexReady || dshReady;

  // Merge Codex models_cache.json + user-exposed models from enabled DSH/custom gateways
  const poolCache = active && join(getCodexAccountHomeDir(dataDir, active.id), 'models_cache.json');
  const codexCatalog = readCodexModelsCatalog(poolCache && existsSync(poolCache) ? poolCache : getCodexModelsCachePath(env, dataDir));
  const seenSlugs = new Set(codexCatalog.map((m) => m.slug));
  const combinedCatalog: ModelCatalogEntry[] = [...codexCatalog];
  for (const gw of gwList.gateways) {
    if (!gw.enabled || gw.protocol === 'native-oauth') continue;
    const models = gw.models.length > 0 ? gw.models : (gw.default_model ? [gw.default_model] : []);
    for (const slug of models) {
      if (slug && !seenSlugs.has(slug)) {
        seenSlugs.add(slug);
        combinedCatalog.push({
          slug,
          display_name: `${slug} (${gw.name})`,
          supported_reasoning_levels: ['low', 'medium', 'high'],
        });
      }
    }
  }

  const issues: string[] = [];
  const anyEnabledCliFound = Boolean(
    (backends.codex.enabled && codexInfo.found) || (backends.dsh.enabled && dshInfo.found),
  );
  if (!codexInfo.found && !dshInfo.found) {
    issues.push('No CLI backend installed. Install DSH (minimal) or Codex in Settings -> Runtimes.');
  } else {
    if (!anyEnabledCliFound) {
      if (backends.dsh.enabled && !dshInfo.found) {
        issues.push('Minimal DSH CLI not installed (recommended for third-party OpenAI/Anthropic gateways).');
      }
      if (backends.codex.enabled && !codexInfo.found) {
        issues.push('Codex CLI not installed.');
      }
    }
    if (!anyEngineReady) {
      issues.push('No execution engine is authenticated yet. Sign in to Codex or configure a DSH provider in Engines.');
    }
  }
  if (activeGateway && activeGateway.protocol !== 'native-oauth' && !activeGateway.has_secret) {
    issues.push(`Active gateway "${activeGateway.name}" is missing its API key.`);
  }

  const ruleTargetReady = (rule: ResponsibilityConfig['rules'][number]) => {
    const backend = rule.gateway_id.startsWith('pool:') ? 'dsh' : rule.backend;
    if (backend === 'codex' || rule.gateway_id === 'codex-native') return codexReady;
    if (backend === 'dsh') return dshReady;
    return codexReady || dshReady;
  };
  const effective = resolveEffectiveRules(respConfig, { codexAvailable: codexReady, dshAvailable: dshReady });
  const readyGroups = new Set(effective.rules
    .filter(rule => rule.enabled && rule.owner === 'subagent' && rule.exclusive_group && ruleTargetReady(rule))
    .map(rule => rule.exclusive_group!));
  const unresolvedRules = anyEngineReady
    ? respConfig.rules.filter(rule => rule.enabled && rule.owner === 'subagent' && !ruleTargetReady(rule)
      && !(rule.exclusive_group && readyGroups.has(rule.exclusive_group)))
    : [];
  if (unresolvedRules.length > 0) {
    issues.push(`Enabled subagent rules have no ready engine fallback: ${unresolvedRules.map(rule => rule.id).join(', ')}. Sign in to Codex or configure a DSH provider in Engines.`);
  }

  const codexRuleWithoutFallback = unresolvedRules.some(rule =>
    rule.gateway_id === 'codex-native' || (!rule.gateway_id.startsWith('pool:') && rule.backend === 'codex'));
  if (quotaGuard && (!dshReady || codexRuleWithoutFallback)) {
    issues.push(`Codex native quota exhausted; resets at ${new Date(quotaGuard.resets_at).toLocaleString()}.`);
  }

  const readyEngines = [
    ...(dshReady ? [`DSH: ${dshAuthText}`] : []),
    ...(codexReady ? [`Codex: ${backends.codex.auth_text}`] : []),
  ];
  const windowsSandbox = options.workspacePath && process.platform === 'win32' && backends.dsh.enabled && dshInfo.found
    ? checkWindowsWorkspaceAcl(options.workspacePath, dataDir)
    : undefined;
  if (windowsSandbox && !windowsSandbox.ok) {
    issues.push(`Windows workspace ACL missing WRITE_OWNER for DSH sandbox: ${windowsSandbox.path}`);
  }

  const dshPools = loadDshPoolsStore(dataDir);
  const report: DoctorReport = {
    ok: anyEngineReady,
    checked_at: new Date().toISOString(),
    latency_ms: Math.max(0, Math.round(performance.now() - started)),
    mode: process.platform === 'win32' ? 'windows' : 'posix',
    backends,
    codex_cli: {
      found: codexInfo.found,
      bin: codexInfo.bin,
      version: codexInfo.installed_version || '',
    },
    dsh_cli: {
      found: dshInfo.found,
      bin: dshInfo.bin,
      version: dshInfo.installed_version || '',
    },
    auth: {
      authenticated: anyEngineReady,
      status_text: readyEngines.length > 0 ? readyEngines.join(' · ') : 'No execution engine ready',
    },
    active_gateway: activeGateway,
    dsh_pools: dshPools.pools,
    dsh_unified_models: listUnifiedDshModels(dataDir, dshPools),
    gateways_count: gwList.gateways.length,
    responsibilities_count: respConfig.rules.filter((r) => r.enabled).length,
    defaults: {
      backend: config.default_backend,
      gateway_id: activeGateway?.id || '',
      model: config.default_model,
      reasoning_effort: config.default_reasoning_effort,
      sandbox: config.default_sandbox,
      timeout_seconds: config.timeout_seconds,
      lock_model: config.lock_model,
      lock_reasoning_effort: config.lock_reasoning_effort,
      delegation_model: respConfig.default_delegation_model || config.delegation_model,
      wait_mode: respConfig.default_wait_mode || config.wait_mode,
      param_priority: config.param_priority,
      auto_update_engines: config.auto_update_engines,
      sandbox_network_access: config.sandbox_network_access,
      codex_network_access: config.sandbox_network_access,
      mcp_auto_approve: config.mcp_auto_approve,
      engine_enabled: config.engine_enabled,
      dsh_session_mode: config.dsh_session_mode,
      browser_policy: config.browser_policy,
      subagent_policy: config.subagent_policy,
      worktree_policy: config.worktree_policy,
      dsh_browser_enabled: config.dsh_browser_enabled ?? false,
      dsh_approval_policy: config.dsh_approval_policy,
      browser_path: config.browser_path,
      model_params: config.model_params,
      prompt_lang: config.prompt_lang,
    },
    hook: {
      ...hookState,
      guard_dirs: strictPatterns,
    },
    data_dir: dataDir,
    quota_guard: quotaGuard,
    models_catalog: combinedCatalog,
    ...(windowsSandbox ? { windows_sandbox: windowsSandbox } : {}),
    issues,
  };

  if (doctorCacheEpoch === startEpoch) {
    cachedDoctor = { key: cacheKey, codexHome: env.CODEX_HOME?.trim() ?? '', at: Date.now(), report };
  } else {
    const latestCfg = loadRuntimeConfig({ dataDir, env });
    const latestResp = loadResponsibilities(dataDir);
    report.defaults = {
      ...report.defaults,
      backend: latestCfg.default_backend,
      gateway_id: latestCfg.default_gateway_id || report.defaults.gateway_id,
      model: latestCfg.default_model,
      reasoning_effort: latestCfg.default_reasoning_effort,
      sandbox: latestCfg.default_sandbox,
      timeout_seconds: latestCfg.timeout_seconds,
      lock_model: latestCfg.lock_model,
      lock_reasoning_effort: latestCfg.lock_reasoning_effort,
      delegation_model: latestResp.default_delegation_model || latestCfg.delegation_model,
      wait_mode: latestResp.default_wait_mode || latestCfg.wait_mode,
      param_priority: latestCfg.param_priority,
      auto_update_engines: latestCfg.auto_update_engines,
      sandbox_network_access: latestCfg.sandbox_network_access,
      codex_network_access: latestCfg.sandbox_network_access,
      mcp_auto_approve: latestCfg.mcp_auto_approve,
      engine_enabled: latestCfg.engine_enabled,
      dsh_session_mode: latestCfg.dsh_session_mode,
      browser_policy: latestCfg.browser_policy,
      subagent_policy: latestCfg.subagent_policy,
      worktree_policy: latestCfg.worktree_policy,
      dsh_browser_enabled: latestCfg.dsh_browser_enabled ?? false,
      dsh_approval_policy: latestCfg.dsh_approval_policy,
      browser_path: latestCfg.browser_path,
      model_params: latestCfg.model_params,
      prompt_lang: latestCfg.prompt_lang,
    };
  }
  return report;
}
