import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import {
  getCodexTomlPath,
  getConfigFilePath,
  getHooksFilePath,
  resolveDataDir,
  resolvePluginRoot,
} from './paths.js';
import {
  BACKEND_IDS,
  BROWSER_POLICIES,
  DSH_SESSION_MODES,
  MCP_AUTO_APPROVE_MODES,
  REASONING_EFFORT_VALUES,
  SANDBOX_MODES,
  SUBAGENT_POLICIES,
  WORKTREE_POLICIES,
  type BackendId,
  type BackendSelection,
  type BrowserPolicy,
  type ConfigPatch,
  type DelegationModel,
  type DshSessionMode,
  type McpAutoApproveMode,
  type ModelParamConfig,
  type ParamPriority,
  type PromptLang,
  type ReasoningEffort,
  type ReasoningSummary,
  type RuntimeConfig,
  type SandboxMode,
  type SubagentPolicy,
  type WaitMode,
  type WorktreePolicy,
} from './types.js';

export const ALLOWED_SANDBOXES = new Set<string>(SANDBOX_MODES);
export const ALLOWED_REASONING_EFFORTS = new Set<string>(REASONING_EFFORT_VALUES);
export const ALLOWED_BACKENDS = new Set<string>(['', 'auto', 'codex', 'dsh']);
export const ALLOWED_REASONING_SUMMARIES = new Set<string>(['auto', 'concise', 'detailed', 'none']);
export const ALLOWED_DELEGATION_MODELS = new Set<string>(['flash_lite', 'flash', 'inherit']);
export const ALLOWED_WAIT_MODES = new Set<string>(['native_wait', 'mcp_wait']);
export const ALLOWED_PARAM_PRIORITIES = new Set<string>(['panel', 'role', 'call']);
export const ALLOWED_DSH_SESSION_MODES = new Set<string>(DSH_SESSION_MODES);
export const ALLOWED_BROWSER_POLICIES = new Set<string>(BROWSER_POLICIES);
export const ALLOWED_SUBAGENT_POLICIES = new Set<string>(SUBAGENT_POLICIES);
export const ALLOWED_WORKTREE_POLICIES = new Set<string>(WORKTREE_POLICIES);
export const ALLOWED_MCP_AUTO_APPROVE_MODES = new Set<string>(MCP_AUTO_APPROVE_MODES);
export const ALLOWED_PROMPT_LANGS = new Set<string>(['zh', 'en']);

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  schema_version: 2,
  default_backend: 'auto',
  default_gateway_id: '',
  default_model: '',
  default_reasoning_effort: '',
  default_sandbox: 'workspace-write',
  timeout_seconds: 600,
  lock_model: false,
  lock_reasoning_effort: false,
  reasoning_summary: 'detailed',
  delegation_model: 'flash_lite',
  wait_mode: 'native_wait',
  guard_dirs: ['backend', 'server', 'api', 'migrations'],
  param_priority: 'panel',
  auto_update_engines: true,
  sandbox_network_access: true,
  codex_network_access: true,
  mcp_auto_approve: 'safe',
  engine_enabled: { dsh: true, codex: true },
  dsh_session_mode: 'standard',
  browser_policy: 'on_demand',
  subagent_policy: 'auto',
  worktree_policy: 'auto',
  dsh_browser_enabled: false,
  dsh_approval_policy: 'never',
  model_params: {},
  prompt_lang: 'zh',
  updated_at: '',
};

const TRUTHY_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSY_VALUES = new Set(['0', 'false', 'no', 'off']);

export function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (TRUTHY_VALUES.has(norm)) return true;
    if (FALSY_VALUES.has(norm)) return false;
  }
  return fallback;
}

export function normalizeGuardDirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new Error('guard_dirs must be an array of relative directory names');
  }
  if (raw.length > 32) {
    throw new Error('guard_dirs cannot exceed 32 entries');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error('guard_dirs entries must be strings');
    }
    if (/[\0\r\n]/.test(item)) {
      throw new Error(`Invalid guard_dirs pattern: ${item}`);
    }
    const cleaned = item.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.length > 200 || cleaned === '.' || cleaned.split('/').some((seg) => seg === '..')) {
      throw new Error(`Invalid guard_dirs pattern: ${item}`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function stripTomlInlineComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function unquoteTomlString(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\(["\\nrt])/g, (_, esc: string) => {
      if (esc === 'n') return '\n';
      if (esc === 'r') return '\r';
      if (esc === 't') return '\t';
      return esc;
    });
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseCodexTomlTopLevel(raw: string): { model?: string; model_reasoning_effort?: string } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const out: { model?: string; model_reasoning_effort?: string } = {};
  let inTopLevel = true;
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripTomlInlineComment(rawLine).trim();
    if (!cleaned) continue;
    if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
      inTopLevel = false;
      continue;
    }
    if (!inTopLevel) continue;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    const val = unquoteTomlString(cleaned.slice(eqIdx + 1).trim());
    if (key === 'model' && val !== undefined) out.model = val;
    if (key === 'model_reasoning_effort' && val !== undefined) out.model_reasoning_effort = val;
  }
  return out;
}

export function readCodexTomlTopLevel(
  codexTomlPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): { model?: string; model_reasoning_effort?: string } {
  const target = codexTomlPath || getCodexTomlPath(env, dataDir);
  try {
    if (!existsSync(target)) return {};
    return parseCodexTomlTopLevel(readFileSync(target, 'utf8'));
  } catch {
    return {};
  }
}

function normalizeEngineEnabled(raw: unknown): Record<BackendId, boolean> {
  const out: Record<BackendId, boolean> = { dsh: true, codex: true };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const id of BACKEND_IDS) {
      if (rec[id] !== undefined) out[id] = parseBool(rec[id], true);
    }
  }
  return out;
}

function normalizeModelParams(raw: unknown): Record<string, ModelParamConfig> {
  const out: Record<string, ModelParamConfig> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k || '').trim();
    if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const rec = v as Record<string, unknown>;
    const effortRaw = typeof rec.reasoning_effort === 'string' ? rec.reasoning_effort.trim().toLowerCase() : '';
    const effort = ALLOWED_REASONING_EFFORTS.has(effortRaw) ? (effortRaw as ReasoningEffort) : '';
    const overrideCaller = rec.override_caller === undefined ? true : parseBool(rec.override_caller, true);
    if (effort || rec.override_caller !== undefined) {
      out[key] = {
        ...(effort ? { reasoning_effort: effort } : {}),
        override_caller: overrideCaller,
      };
    }
  }
  return out;
}

function normalizeEffortList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const effort = item.trim().toLowerCase();
    if (!effort || !ALLOWED_REASONING_EFFORTS.has(effort) || seen.has(effort)) continue;
    seen.add(effort);
    out.push(effort);
  }
  return out;
}

function normalizeDshModelEfforts(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const model = String(key || '').trim().toLowerCase();
    if (!model) continue;
    const efforts = normalizeEffortList(value);
    if (efforts.length > 0) out[model] = efforts;
  }
  return out;
}

function normalizeDshImageModels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const model = item.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    out.push(model);
  }
  return out;
}

export interface LoadConfigOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  codexTomlPath?: string;
  includeToml?: boolean;
}

export function loadRuntimeConfig(options: LoadConfigOptions = {}): RuntimeConfig {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const cfgPath = getConfigFilePath(dataDir);
  const stored = readJsonSafe<Record<string, unknown>>(cfgPath) || {};
  const toml = options.includeToml === false ? {} : readCodexTomlTopLevel(options.codexTomlPath, env, dataDir);

  const envBackend = (env.AGY_HUB_DEFAULT_BACKEND || '').trim().toLowerCase();
  const rawBackend = typeof stored.default_backend === 'string'
    ? stored.default_backend.trim().toLowerCase()
    : envBackend;
  const default_backend: BackendSelection = ALLOWED_BACKENDS.has(rawBackend)
    ? (rawBackend as BackendSelection)
    : DEFAULT_RUNTIME_CONFIG.default_backend;

  const default_gateway_id = typeof stored.default_gateway_id === 'string'
    ? stored.default_gateway_id.trim()
    : (env.AGY_HUB_DEFAULT_GATEWAY || '').trim();

  const envModel = (env.AGY_HUB_DEFAULT_MODEL || '').trim();
  const default_model = typeof stored.default_model === 'string' && stored.default_model.trim()
    ? stored.default_model.trim()
    : (envModel || (default_backend !== 'dsh' ? (toml.model || '') : ''));

  const default_reasoning_effort: ReasoningEffort = '';

  const rawSandbox = typeof stored.default_sandbox === 'string'
    ? stored.default_sandbox.trim()
    : ((env.AGY_HUB_DEFAULT_SANDBOX || '').trim());
  const default_sandbox: SandboxMode = ALLOWED_SANDBOXES.has(rawSandbox)
    ? (rawSandbox as SandboxMode)
    : DEFAULT_RUNTIME_CONFIG.default_sandbox;

  const rawTimeout = typeof stored.timeout_seconds === 'number'
    ? stored.timeout_seconds
    : (env.AGY_HUB_TIMEOUT_SECONDS !== undefined && String(env.AGY_HUB_TIMEOUT_SECONDS).trim() !== ''
        ? Number(env.AGY_HUB_TIMEOUT_SECONDS)
        : DEFAULT_RUNTIME_CONFIG.timeout_seconds);
  const timeout_seconds = Number.isFinite(rawTimeout) && rawTimeout === 0
    ? 0
    : (Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.min(3600, Math.max(10, Math.round(rawTimeout)))
        : DEFAULT_RUNTIME_CONFIG.timeout_seconds);

  const rawSummary = typeof stored.reasoning_summary === 'string'
    ? stored.reasoning_summary.trim().toLowerCase()
    : ((env.AGY_HUB_REASONING_SUMMARY || '').trim().toLowerCase());
  const reasoning_summary: ReasoningSummary = ALLOWED_REASONING_SUMMARIES.has(rawSummary)
    ? (rawSummary as ReasoningSummary)
    : DEFAULT_RUNTIME_CONFIG.reasoning_summary;

  const rawDelModel = typeof stored.delegation_model === 'string'
    ? stored.delegation_model.trim().toLowerCase()
    : DEFAULT_RUNTIME_CONFIG.delegation_model;
  const delegation_model: DelegationModel = ALLOWED_DELEGATION_MODELS.has(rawDelModel)
    ? (rawDelModel as DelegationModel)
    : DEFAULT_RUNTIME_CONFIG.delegation_model;

  const rawWaitMode = typeof stored.wait_mode === 'string'
    ? stored.wait_mode.trim().toLowerCase()
    : DEFAULT_RUNTIME_CONFIG.wait_mode;
  const wait_mode: WaitMode = ALLOWED_WAIT_MODES.has(rawWaitMode)
    ? (rawWaitMode as WaitMode)
    : DEFAULT_RUNTIME_CONFIG.wait_mode;

  let guard_dirs = [...DEFAULT_RUNTIME_CONFIG.guard_dirs];
  if (Array.isArray(stored.guard_dirs)) {
    try {
      guard_dirs = normalizeGuardDirs(stored.guard_dirs);
    } catch {
      guard_dirs = [...DEFAULT_RUNTIME_CONFIG.guard_dirs];
    }
  } else if (typeof env.AGY_HUB_GUARD_DIRS === 'string') {
    guard_dirs = env.AGY_HUB_GUARD_DIRS
      .replaceAll(';', ',')
      .split(',')
      .map((s) => s.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean);
  }

  const rawPriority = typeof stored.param_priority === 'string'
    ? stored.param_priority.trim().toLowerCase()
    : ((env.AGY_HUB_PARAM_PRIORITY || '').trim().toLowerCase());
  const param_priority: ParamPriority = ALLOWED_PARAM_PRIORITIES.has(rawPriority)
    ? (rawPriority as ParamPriority)
    : DEFAULT_RUNTIME_CONFIG.param_priority;

  const rawDshMode = typeof stored.dsh_session_mode === 'string'
    ? stored.dsh_session_mode.trim().toLowerCase()
    : ((env.AGY_HUB_DSH_SESSION_MODE || '').trim().toLowerCase());
  const dsh_session_mode: DshSessionMode = ALLOWED_DSH_SESSION_MODES.has(rawDshMode)
    ? (rawDshMode as DshSessionMode)
    : DEFAULT_RUNTIME_CONFIG.dsh_session_mode;

  const rawBrowserPolicy = typeof stored.browser_policy === 'string'
    ? stored.browser_policy.trim().toLowerCase()
    : ((env.AGY_HUB_BROWSER_POLICY || '').trim().toLowerCase());
  const legacyEnvBrowser = env.AGY_HUB_DSH_BROWSER_ENABLED !== undefined
    ? parseBool(env.AGY_HUB_DSH_BROWSER_ENABLED, false)
    : undefined;
  const legacyStoredBrowser = stored.dsh_browser_enabled !== undefined
    ? parseBool(stored.dsh_browser_enabled, false)
    : undefined;
  const browser_policy: BrowserPolicy = ALLOWED_BROWSER_POLICIES.has(rawBrowserPolicy)
    ? (rawBrowserPolicy as BrowserPolicy)
    : legacyStoredBrowser !== undefined
      ? (legacyStoredBrowser ? 'always' : 'on_demand')
      : legacyEnvBrowser !== undefined
        ? (legacyEnvBrowser ? 'always' : 'on_demand')
        : DEFAULT_RUNTIME_CONFIG.browser_policy;

  const rawSubagentPolicy = typeof stored.subagent_policy === 'string'
    ? stored.subagent_policy.trim().toLowerCase()
    : ((env.AGY_HUB_SUBAGENT_POLICY || '').trim().toLowerCase());
  const subagent_policy: SubagentPolicy = ALLOWED_SUBAGENT_POLICIES.has(rawSubagentPolicy)
    ? (rawSubagentPolicy as SubagentPolicy)
    : DEFAULT_RUNTIME_CONFIG.subagent_policy;

  const rawWorktreePolicy = typeof stored.worktree_policy === 'string'
    ? stored.worktree_policy.trim().toLowerCase()
    : ((env.AGY_HUB_WORKTREE_POLICY || '').trim().toLowerCase());
  const worktree_policy: WorktreePolicy = ALLOWED_WORKTREE_POLICIES.has(rawWorktreePolicy)
    ? (rawWorktreePolicy as WorktreePolicy)
    : DEFAULT_RUNTIME_CONFIG.worktree_policy;

  const rawMcpAutoApprove = typeof stored.mcp_auto_approve === 'string'
    ? stored.mcp_auto_approve.trim().toLowerCase()
    : ((env.AGY_HUB_MCP_AUTO_APPROVE || '').trim().toLowerCase());
  const mcp_auto_approve: McpAutoApproveMode = ALLOWED_MCP_AUTO_APPROVE_MODES.has(rawMcpAutoApprove)
    ? (rawMcpAutoApprove as McpAutoApproveMode)
    : DEFAULT_RUNTIME_CONFIG.mcp_auto_approve;

  const rawPromptLang = typeof stored.prompt_lang === 'string'
    ? stored.prompt_lang.trim().toLowerCase()
    : '';
  const prompt_lang: PromptLang = ALLOWED_PROMPT_LANGS.has(rawPromptLang)
    ? (rawPromptLang as PromptLang)
    : 'zh';

  const dsh_model_efforts = normalizeDshModelEfforts(stored.dsh_model_efforts);
  const dsh_image_models = normalizeDshImageModels(stored.dsh_image_models);

  const sandbox_network_access = parseBool(
    stored.sandbox_network_access ?? stored.codex_network_access,
    parseBool(env.AGY_HUB_SANDBOX_NETWORK_ACCESS ?? env.AGY_HUB_CODEX_NETWORK_ACCESS, true),
  );

  return {
    schema_version: 2,
    default_backend,
    default_gateway_id,
    default_model,
    default_reasoning_effort,
    default_sandbox,
    timeout_seconds,
    lock_model: false,
    lock_reasoning_effort: false,
    reasoning_summary,
    delegation_model,
    wait_mode,
    guard_dirs,
    param_priority,
    auto_update_engines: parseBool(stored.auto_update_engines, parseBool(env.AGY_HUB_AUTO_UPDATE_ENGINES, true)),
    sandbox_network_access,
    codex_network_access: sandbox_network_access,
    mcp_auto_approve,
    engine_enabled: normalizeEngineEnabled(stored.engine_enabled),
    dsh_session_mode,
    browser_policy,
    subagent_policy,
    worktree_policy,
    dsh_browser_enabled: browser_policy === 'always',
    dsh_approval_policy: stored.dsh_approval_policy === 'ask' ? 'ask' : 'never',
    ...(typeof stored.browser_path === 'string' && stored.browser_path.trim()
      ? { browser_path: stored.browser_path.trim() } : {}),
    model_params: normalizeModelParams(stored.model_params),
    ...(dsh_model_efforts !== undefined ? { dsh_model_efforts } : {}),
    ...(dsh_image_models !== undefined ? { dsh_image_models } : {}),
    prompt_lang,
    updated_at: typeof stored.updated_at === 'string' ? stored.updated_at : '',
  };
}

export function readHooksState(pluginRoot: string): {
  name: string;
  enabled: boolean;
  config_path: string;
} {
  const hooksPath = getHooksFilePath(pluginRoot);
  const raw = readJsonSafe<Record<string, unknown>>(hooksPath);
  const section = raw && typeof raw['agy-hub-path-guard'] === 'object' && raw['agy-hub-path-guard'] !== null
    ? (raw['agy-hub-path-guard'] as Record<string, unknown>)
    : null;
  return {
    name: 'agy-hub-path-guard',
    enabled: Boolean(section?.enabled),
    config_path: existsSync(hooksPath) ? hooksPath : join(pluginRoot, 'hooks.json'),
  };
}

export function writeHookEnabled(pluginRoot: string, enabled: boolean): boolean {
  const hooksPath = getHooksFilePath(pluginRoot);
  const raw = readJsonSafe<Record<string, unknown>>(hooksPath) || {
    'agy-hub-path-guard': {
      enabled: false,
      PreToolUse: [
        {
          matcher: 'edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file',
          hooks: [
            {
              type: 'command',
              command: 'node ./bin/run-node.cjs ./dist/hooks/guard-paths.mjs',
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
  const existing = (raw['agy-hub-path-guard'] as Record<string, unknown>) || {};
  raw['agy-hub-path-guard'] = { ...existing, enabled: Boolean(enabled) };
  atomicWriteJson(hooksPath, raw);
  return Boolean(enabled);
}

export function updateRuntimeConfig(
  patch: ConfigPatch,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
): RuntimeConfig & { hook_enabled: boolean } {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  return withFileLock(getConfigFilePath(dataDir), () => applyConfigPatch(patch, dataDir, pluginRoot, env));
}

function applyConfigPatch(
  patch: ConfigPatch, dataDir: string, pluginRoot: string, env: NodeJS.ProcessEnv,
): RuntimeConfig & { hook_enabled: boolean } {
  const current = loadRuntimeConfig({ dataDir, env, includeToml: false });

  const next: RuntimeConfig = { ...current, schema_version: 2 };

  if (patch.default_backend !== undefined) {
    const val = String(patch.default_backend).trim().toLowerCase();
    if (!ALLOWED_BACKENDS.has(val)) {
      throw new Error(`Unsupported backend: ${patch.default_backend}`);
    }
    next.default_backend = val as BackendSelection;
  }

  if (patch.default_gateway_id !== undefined) {
    next.default_gateway_id = String(patch.default_gateway_id).trim();
  }

  if (patch.default_model !== undefined) {
    const val = String(patch.default_model).trim();
    if (val && !/^[A-Za-z0-9._:/-]{1,128}$/.test(val)) {
      throw new Error('Invalid default_model identifier');
    }
    next.default_model = val;
  }

  const rawEffort = patch.default_reasoning_effort ?? patch.reasoning_effort;
  if (rawEffort !== undefined) {
    const val = String(rawEffort).trim().toLowerCase();
    if (!ALLOWED_REASONING_EFFORTS.has(val)) {
      throw new Error(`Unsupported reasoning_effort: ${rawEffort}`);
    }
    next.default_reasoning_effort = val as ReasoningEffort;
  }

  if (patch.default_sandbox !== undefined) {
    const val = String(patch.default_sandbox).trim();
    if (!ALLOWED_SANDBOXES.has(val)) {
      throw new Error(`Unsupported sandbox: ${patch.default_sandbox}`);
    }
    next.default_sandbox = val as SandboxMode;
  }

  if (patch.timeout_seconds !== undefined) {
    const n = Number(patch.timeout_seconds);
    if (!Number.isFinite(n) || (n !== 0 && (n < 10 || n > 3600))) {
      throw new Error('timeout_seconds must be 0 (unlimited) or between 10 and 3600');
    }
    next.timeout_seconds = Math.round(n);
  }

  if (patch.lock_model !== undefined) {
    if (typeof patch.lock_model !== 'boolean') {
      throw new Error('lock_model must be a boolean');
    }
    next.lock_model = patch.lock_model;
  }
  if (patch.lock_reasoning_effort !== undefined) {
    if (typeof patch.lock_reasoning_effort !== 'boolean') {
      throw new Error('lock_reasoning_effort must be a boolean');
    }
    next.lock_reasoning_effort = patch.lock_reasoning_effort;
  }
  if (patch.reasoning_summary !== undefined) {
    const val = String(patch.reasoning_summary).trim().toLowerCase();
    if (!ALLOWED_REASONING_SUMMARIES.has(val)) {
      throw new Error(`Unsupported reasoning_summary: ${patch.reasoning_summary}`);
    }
    next.reasoning_summary = val as ReasoningSummary;
  }
  if (patch.delegation_model !== undefined) {
    const val = String(patch.delegation_model).trim().toLowerCase();
    if (!ALLOWED_DELEGATION_MODELS.has(val)) {
      throw new Error(`Unsupported delegation_model: ${patch.delegation_model}`);
    }
    next.delegation_model = val as DelegationModel;
  }
  if (patch.wait_mode !== undefined) {
    const val = String(patch.wait_mode).trim().toLowerCase();
    if (!ALLOWED_WAIT_MODES.has(val)) {
      throw new Error(`Unsupported wait_mode: ${patch.wait_mode}`);
    }
    next.wait_mode = val as WaitMode;
  }
  if (patch.guard_dirs !== undefined) {
    next.guard_dirs = normalizeGuardDirs(patch.guard_dirs);
  }
  if (patch.param_priority !== undefined) {
    const val = String(patch.param_priority).trim().toLowerCase();
    if (!ALLOWED_PARAM_PRIORITIES.has(val)) {
      throw new Error(`Unsupported param_priority: ${patch.param_priority}`);
    }
    next.param_priority = val as ParamPriority;
  }
  if (patch.auto_update_engines !== undefined) {
    next.auto_update_engines = Boolean(patch.auto_update_engines);
  }
  if (patch.sandbox_network_access !== undefined && typeof patch.sandbox_network_access !== 'boolean') {
    throw new Error('sandbox_network_access must be a boolean');
  }
  if (patch.codex_network_access !== undefined && typeof patch.codex_network_access !== 'boolean') {
    throw new Error('codex_network_access must be a boolean');
  }
  const networkAccess = patch.sandbox_network_access ?? patch.codex_network_access;
  if (networkAccess !== undefined) {
    next.sandbox_network_access = networkAccess;
    next.codex_network_access = networkAccess;
  }
  if (patch.mcp_auto_approve !== undefined) {
    if (typeof patch.mcp_auto_approve !== 'string') {
      throw new Error(`Unsupported mcp_auto_approve: ${patch.mcp_auto_approve}`);
    }
    const val = patch.mcp_auto_approve.trim().toLowerCase();
    if (!ALLOWED_MCP_AUTO_APPROVE_MODES.has(val)) {
      throw new Error(`Unsupported mcp_auto_approve: ${patch.mcp_auto_approve}`);
    }
    next.mcp_auto_approve = val as McpAutoApproveMode;
  }
  if (patch.engine_enabled && typeof patch.engine_enabled === 'object') {
    const merged: Record<BackendId, boolean> = { ...next.engine_enabled };
    for (const id of BACKEND_IDS) {
      if (patch.engine_enabled[id] !== undefined) {
        merged[id] = Boolean(patch.engine_enabled[id]);
      }
    }
    next.engine_enabled = merged;
  }
  if (patch.dsh_session_mode !== undefined) {
    const val = String(patch.dsh_session_mode).trim().toLowerCase();
    if (!ALLOWED_DSH_SESSION_MODES.has(val)) {
      throw new Error(`Unsupported dsh_session_mode: ${patch.dsh_session_mode}`);
    }
    next.dsh_session_mode = val as DshSessionMode;
  }
  if (patch.browser_path !== undefined) {
    if (typeof patch.browser_path !== 'string') throw new Error('browser_path must be a string');
    next.browser_path = patch.browser_path.trim() || undefined;
  }
  if (patch.browser_policy !== undefined) {
    if (typeof patch.browser_policy !== 'string') {
      throw new Error(`Unsupported browser_policy: ${patch.browser_policy}`);
    }
    const val = patch.browser_policy.trim().toLowerCase();
    if (!ALLOWED_BROWSER_POLICIES.has(val)) {
      throw new Error(`Unsupported browser_policy: ${patch.browser_policy}`);
    }
    next.browser_policy = val as BrowserPolicy;
    next.dsh_browser_enabled = val === 'always';
  } else if (patch.dsh_browser_enabled !== undefined) {
    if (typeof patch.dsh_browser_enabled !== 'boolean') throw new Error('dsh_browser_enabled must be a boolean');
    next.dsh_browser_enabled = patch.dsh_browser_enabled;
    next.browser_policy = patch.dsh_browser_enabled ? 'always' : 'on_demand';
  }
  if (patch.subagent_policy !== undefined) {
    if (typeof patch.subagent_policy !== 'string') {
      throw new Error(`Unsupported subagent_policy: ${patch.subagent_policy}`);
    }
    const val = patch.subagent_policy.trim().toLowerCase();
    if (!ALLOWED_SUBAGENT_POLICIES.has(val)) {
      throw new Error(`Unsupported subagent_policy: ${patch.subagent_policy}`);
    }
    next.subagent_policy = val as SubagentPolicy;
  }
  if (patch.worktree_policy !== undefined) {
    if (typeof patch.worktree_policy !== 'string') {
      throw new Error(`Unsupported worktree_policy: ${patch.worktree_policy}`);
    }
    const val = patch.worktree_policy.trim().toLowerCase();
    if (!ALLOWED_WORKTREE_POLICIES.has(val)) {
      throw new Error(`Unsupported worktree_policy: ${patch.worktree_policy}`);
    }
    next.worktree_policy = val as WorktreePolicy;
  }
  if (patch.dsh_approval_policy !== undefined) {
    if (patch.dsh_approval_policy !== 'ask' && patch.dsh_approval_policy !== 'never') {
      throw new Error('dsh_approval_policy must be ask or never');
    }
    next.dsh_approval_policy = patch.dsh_approval_policy;
  }
  if (patch.model_params && typeof patch.model_params === 'object') {
    const merged: Record<string, ModelParamConfig> = { ...next.model_params };
    for (const [key, val] of Object.entries(patch.model_params)) {
      const cleanedKey = String(key || '').trim();
      if (!cleanedKey) continue;
      if (val === null) {
        delete merged[cleanedKey];
      } else if (val && typeof val === 'object') {
        const effRaw = typeof val.reasoning_effort === 'string' ? val.reasoning_effort.trim().toLowerCase() : '';
        if (effRaw && !ALLOWED_REASONING_EFFORTS.has(effRaw)) {
          throw new Error(`Unsupported reasoning_effort: ${val.reasoning_effort}`);
        }
        const eff = effRaw as ReasoningEffort;
        const overrideCaller = val.override_caller === undefined ? true : Boolean(val.override_caller);
        if (!eff && val.override_caller === undefined) {
          delete merged[cleanedKey];
        } else {
          merged[cleanedKey] = {
            ...(eff ? { reasoning_effort: eff } : {}),
            override_caller: overrideCaller,
          };
        }
      }
    }
    next.model_params = merged;
  }
  if (patch.dsh_model_efforts !== undefined) {
    if (patch.dsh_model_efforts === null) {
      delete next.dsh_model_efforts;
    } else if (typeof patch.dsh_model_efforts === 'object' && !Array.isArray(patch.dsh_model_efforts)) {
      const merged: Record<string, string[]> = { ...(next.dsh_model_efforts || {}) };
      for (const [key, value] of Object.entries(patch.dsh_model_efforts)) {
        const model = String(key || '').trim().toLowerCase();
        if (!model) continue;
        if (value === null) {
          delete merged[model];
          continue;
        }
        if (!Array.isArray(value)) continue;
        const efforts = normalizeEffortList(value);
        if (efforts.length > 0) merged[model] = efforts;
        else delete merged[model];
      }
      if (Object.keys(merged).length > 0) next.dsh_model_efforts = merged;
      else delete next.dsh_model_efforts;
    }
  }
  if (patch.dsh_image_models !== undefined) {
    if (patch.dsh_image_models === null) {
      delete next.dsh_image_models;
    } else if (Array.isArray(patch.dsh_image_models)) {
      next.dsh_image_models = normalizeDshImageModels(patch.dsh_image_models);
    } else {
      throw new Error('dsh_image_models must be an array of strings or null');
    }
  }
  if (patch.prompt_lang !== undefined) {
    const val = typeof patch.prompt_lang === 'string' ? patch.prompt_lang.trim().toLowerCase() : '';
    if (!ALLOWED_PROMPT_LANGS.has(val)) {
      throw new Error(`Unsupported prompt_lang: ${patch.prompt_lang}`);
    }
    next.prompt_lang = val as PromptLang;
  }

  next.updated_at = new Date().toISOString();
  // An unrelated panel change must not turn the browser environment fallback into a stored override.
  const configPath = getConfigFilePath(dataDir);
  const existingStored = readJsonSafe<ConfigPatch>(configPath);
  const storedBrowser = patch.dsh_browser_enabled !== undefined
    ? patch.dsh_browser_enabled
    : patch.browser_policy !== undefined
      ? next.dsh_browser_enabled
      : existingStored?.dsh_browser_enabled;
  const storedBrowserPolicy = patch.browser_policy !== undefined
    ? next.browser_policy
    : patch.dsh_browser_enabled !== undefined
      ? next.browser_policy
      : existingStored?.browser_policy;
  const storedSubagentPolicy = patch.subagent_policy !== undefined
    ? next.subagent_policy
    : existingStored?.subagent_policy;
  const storedWorktreePolicy = patch.worktree_policy !== undefined
    ? next.worktree_policy
    : existingStored?.worktree_policy;
  const storedMcpAutoApprove = patch.mcp_auto_approve !== undefined
    ? next.mcp_auto_approve
    : existingStored?.mcp_auto_approve;
  const storedConfig: Record<string, unknown> = {
    ...next,
    browser_policy: storedBrowserPolicy,
    subagent_policy: storedSubagentPolicy,
    worktree_policy: storedWorktreePolicy,
    mcp_auto_approve: storedMcpAutoApprove,
    dsh_browser_enabled: storedBrowser,
  };
  for (const key of [
    'lock_model',
    'lock_reasoning_effort',
    'default_reasoning_effort',
    'param_priority',
    'delegation_model',
    'wait_mode',
  ]) {
    delete storedConfig[key];
  }
  atomicWriteJson(configPath, storedConfig);

  let hookEnabled = readHooksState(pluginRoot).enabled;
  if (patch.hook_enabled !== undefined) {
    hookEnabled = writeHookEnabled(pluginRoot, Boolean(patch.hook_enabled));
  }

  return { ...next, hook_enabled: hookEnabled };
}
