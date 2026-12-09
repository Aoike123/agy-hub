import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAdapterStreamState, getBackendAdapter } from '../backends/index.js';
import { dshImageError } from '../backends/dsh.js';
import { ensureChromeMcpInstalled } from '../backends/chrome-mcp.js';
import { approvalTimeoutMs, cleanupRunApprovals, listPendingApprovals } from './approvals.js';
import { cleanupRunSteerDir } from './steer.js';
import { BrowserSessionOwnershipError } from './browser-types.js';
import { dshImageModels, isDshImageModel } from './model-pool.js';
import {
  acquireDirectDshLease, acquireDshPoolMember, bindSessionToDshPoolMember, isDshPoolGatewayId, markDshPoolMemberAuthInvalid,
  markDshPoolMemberCooldown, releaseDshPoolLease, toDshPoolGatewayId,
} from './dsh-pools.js';
import {
  bindSessionToCodexAccount, loadCodexAccountsStore, markCodexAccountAuthInvalid, markCodexAccountCooldown, selectCodexAccount,
} from './codex-accounts.js';
import { ALLOWED_DSH_SESSION_MODES, loadRuntimeConfig } from './config.js';
import { atomicWriteJson, atomicWriteText, readJsonSafe } from './fs-atomic.js';
import {
  collectRedactionSecrets, exposedGatewayModels, maskSecretValue, readGatewayModelsCache,
  redactSecrets, redactWithSecrets, resolveGatewaySecret, resolveRoute, updateGatewayRuntimeHealth,
} from './gateways.js';
import { clampDshEffort, resolveDshModelEfforts } from './model-efforts.js';
import { captureGitSnapshot, diffGitSnapshots } from './git.js';
import {
  applyLiveness,
  ensureRunFinalOutput,
  makeRunId,
  readHistoryRuns,
  readPendingRun,
  type RunStartParams,
  RunStreamRecorder,
} from './history.js';
import {
  assertSafeRunId,
  getActiveDirPath,
  getPendingDirPath,
  getRunEventsFilePath,
  getRunFinalOutputPath,
  resolveDataDir,
  resolvePluginRoot,
} from './paths.js';
import { readQuotaGuard, syncPoolQuotaGuard, writeQuotaGuard } from './quota-guard.js';
import { applyChildNestingEnv, checkNestingDepth } from './nesting.js';
import { quotaGuardPath } from './quota-state.js';
import { findResponsibilityRule, isRuleEngineAvailable, resolveEffectiveRules } from './responsibilities.js';
import { resolveEffectiveScope } from './scopes.js';
import { buildBackendSpawnSpec, buildModernCliEnv, installOrUpgradeBackend, resolveBackendBinary, resolveModernNodeAndNpm } from './runtimes.js';
import { drainAfterExit, killProcessTree } from './subprocess.js';
import { buildWaitCommand } from './wait-command.js';
import type {
  BackendId,
  ApprovalPolicy,
  DshSessionMode,
  GatewayProtocol,
  HistoryRecord,
  ReasoningEffort,
  ResponseMode,
  ResponsibilityConfig,
  RunStatus,
  SandboxMode,
} from './types.js';

// A Windows process tree cannot be recovered from the DSH PID after DSH
// exits. Put the launcher in a kill-on-close job before spawning DSH so that
// Chrome descendants (even detached ones) inherit the run's lifetime.
const windowsBrowserJob = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Compile the launcher in the managed home, outside the backend's writable temp.
$backendTemp = $env:TEMP
$backendTmp = $env:TMP
$env:TEMP = $env:TMP = $PWD.Path
Add-Type -Namespace AgyHub -Name BrowserJob -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)]
static extern IntPtr CreateJobObject(IntPtr security, string name);
[DllImport("kernel32.dll", SetLastError=true)]
static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] limits, uint size);
[DllImport("kernel32.dll", SetLastError=true)]
static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
public static void Attach() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION has LimitFlags at offset 16 on both ABIs.
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000u).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, (uint)limits.Length) ||
        !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
}
'@
[AgyHub.BrowserJob]::Attach()
$env:TEMP = $backendTemp
$env:TMP = $backendTmp
$start = New-Object Diagnostics.ProcessStartInfo
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.FileName = $env:AGY_HUB_JOB_COMMAND
$start.Arguments = $env:AGY_HUB_JOB_ARGUMENTS
$start.WorkingDirectory = $env:AGY_HUB_JOB_CWD
$start.EnvironmentVariables.Remove('AGY_HUB_JOB_COMMAND')
$start.EnvironmentVariables.Remove('AGY_HUB_JOB_ARGUMENTS')
$start.EnvironmentVariables.Remove('AGY_HUB_JOB_CWD')
$backend = [Diagnostics.Process]::Start($start)
try { [Console]::OpenStandardInput().CopyTo($backend.StandardInput.BaseStream) }
catch [IO.IOException] { } # The backend can exit without consuming the prompt.
finally { $backend.StandardInput.BaseStream.Close() }
$backend.WaitForExit()
exit $backend.ExitCode
`;

function browserJobSpec(spec: ReturnType<typeof buildBackendSpawnSpec>, cd: string) {
  // ProcessStartInfo on Windows PowerShell takes a single Win32 argument string.
  const quoteArg = (arg: string) => !arg || /[\s"]/.test(arg)
    ? '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"' : arg;
  return {
    command: join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand',
      Buffer.from(windowsBrowserJob, 'utf16le').toString('base64')],
    env: { ...spec.env, AGY_HUB_JOB_COMMAND: spec.command, AGY_HUB_JOB_ARGUMENTS: spec.args.map(quoteArg).join(' '),
      AGY_HUB_JOB_CWD: resolve(cd) },
  };
}

export const SUMMARY_MAX_CHARS = 1500;
const QUOTA_ERROR_RE = /\b(?:usage\s+limit|rate\s+limit\s+reached|quota\s+exceeded)\b/i;
const DSH_MAX_BACKOFF_RETRIES = 8;

function classifyDshFailure(reason: string) {
  // The outer response or transport failure precedes any status quoted from upstream.
  const outer = /(?:^\s*|\b(?:http(?:\/[\d.]+)?|status|error|code)[:=\s]+)5\d{2}\b|\b(?:401|403|429|402|500|502|503|504|520|521|522|524)\b|overloaded|bad gateway|service unavailable|upstream request failed|proxy (?:error|failure)|hosted outside Europe and the United States|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|connection reset/i.exec(reason)?.[0];
  if (outer === '401' || outer === '403') return 'auth';
  if (outer === '429' || outer === '402') return 'quota';
  if (outer) return 'transient';
  if (/invalid[ _]api[ _]key|unauthorized/i.test(reason)) return 'auth';
  if (/rate[ -]?limit|quota|insufficient[ _]?(?:balance|credit|quota)|FreeUsageLimitError|too many requests/i.test(reason)) return 'quota';
  if (/trains on request data/i.test(reason)) return 'policy';
}

function dshRetryBaseMs(env: NodeJS.ProcessEnv): number {
  const ms = Number(env.AGY_HUB_DSH_RETRY_BASE_MS?.trim() || 1500);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : 1500;
}

function dshRetryMaxDelayMs(env: NodeJS.ProcessEnv): number {
  const ms = Number(env.AGY_HUB_DSH_RETRY_MAX_DELAY_MS?.trim() || 15000);
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : 15000;
}

function isCodexOAuthError(message: string): boolean {
  const text = message.replace(/[_-]/g, ' ');
  return /\b(?:invalid grant|refresh token (?:reused|was already used|has already been used)|token (?:has |is )?expired)\b/i.test(text)
    || /\b(?:authentication required|please (?:log|sign) in again)\b/i.test(text)
    || /(?:^\s*401\b|\b401\s+unauthorized\b|\b(?:http(?:\/[\d.]+)?|status|response|error|returned|received)(?: code)?["']?[:=\s]+401\b)/im.test(text);
}

export interface ExecuteRequest {
  prompt: string;
  cd: string;
  backend?: string;
  gateway?: string;
  dsh_session_mode?: DshSessionMode | null;
  responsibility_id?: string;
  sandbox?: SandboxMode | null;
  session_id?: string;
  skip_git_repo_check?: boolean;
  return_all_messages?: boolean;
  response_mode?: ResponseMode;
  image?: string[];
  browser?: boolean;
  subagent?: boolean;
  parallel_wave?: boolean;
  browser_session_id?: string;
  browser_source_run_id?: string;
  approval_policy?: ApprovalPolicy;
  model?: string;
  reasoning_effort?: ReasoningEffort | null;
  timeout_seconds?: number | null;
  yolo?: boolean;
  source?: string;
  conversation_id?: string;
  title?: string;
  run_id?: string;
  codex_account_id?: string;
}

export interface ExecutionResult {
  dsh_pool_id?: string;
  dsh_pool_member_id?: string;
  codex_account_id?: string;
  account_switched?: boolean;
  previous_session_id?: string;
  success: boolean;
  run_id: string;
  status: RunStatus | 'not_found';
  backend?: BackendId;
  gateway_id?: string;
  protocol?: GatewayProtocol;
  dsh_session_mode?: DshSessionMode;
  responsibility_id?: string;
  SESSION_ID?: string;
  agent_messages?: string;
  truncated?: boolean;
  changed_files?: string[];
  duration_ms?: number;
  elapsed_ms?: number;
  latest_activity?: string;
  error?: string;
  retryable?: boolean;
  recovery_hint?: string;
  events_file?: string;
  events_path?: string;
  final_output_path?: string;
  wait_command?: string;
  model?: string;
  reasoning_effort?: string;
  mode?: string;
  sandbox?: string;
  source?: string;
  title?: string;
  title_source?: string;
  overrides_applied?: string[];
  all_messages?: string[];
  cancelled?: boolean;
  timed_out?: boolean;
  quota_exhausted?: boolean;
  resets_at?: string;
}

/** Background runs are owned by detached workers, never by this process. */
export function hasActiveAsyncRuns(): boolean {
  return false;
}

export function truncateSummaryText(text: string, responseMode: ResponseMode, eventsFile: string): {
  text: string;
  truncated: boolean;
} {
  if (responseMode === 'full' || text.length <= SUMMARY_MAX_CHARS) {
    return { text, truncated: false };
  }
  const head = text.slice(0, SUMMARY_MAX_CHARS).trimEnd();
  return {
    text: `${head}\n\n... [truncated ${text.length - head.length} chars; full transcript saved to ${eventsFile}]`,
    truncated: true,
  };
}

export function resolveCallSource(source: string | undefined, prompt: string): string {
  const cleaned = String(source || '').trim().toLowerCase();
  if (cleaned === 'teamwork') return 'teamwork';
  if (cleaned === 'codex' || cleaned === 'dsh' || cleaned === 'direct' || cleaned === 'delegate') {
    return cleaned;
  }
  if (/\[teamwork\]|<!--\s*teamwork-source\s*-->/i.test(prompt) || (prompt.includes('## 契约与不变量') && prompt.includes('## 文件边界'))) {
    return 'teamwork';
  }
  return 'delegate';
}

function writeResultExtras(recorder: RunStreamRecorder, extras: Record<string, unknown>): void {
  const resultPath = recorder.eventsPath.replace(/\.jsonl$/, '.result.json');
  atomicWriteJson(resultPath, extras);
}

function parseQuotaResetMs(message: string, nowMs = Date.now()): number {
  const match = /\btry\s+again\s+at\s+(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}|\s*UTC)?)?)/i.exec(message);
  if (match && match[1]) {
    const parsed = Date.parse(match[1].replace(/\s*UTC$/i, 'Z').replace(' ', 'T'));
    if (Number.isFinite(parsed) && parsed > nowMs) return parsed;
  }
  return nowMs + 3_600_000;
}

function isRunCancelled(dataDir: string, runId: string): boolean {
  return existsSync(join(getActiveDirPath(dataDir), `${runId}.cancel`));
}

function registerActiveMarker(dataDir: string, runId: string, pid: number | null, startedAt: string,
  accountRouting: RunStreamRecorder['accountRouting']): string {
  const activeDir = getActiveDirPath(dataDir);
  mkdirSync(activeDir, { recursive: true });
  const markerPath = join(activeDir, `${runId}.json`);
  atomicWriteJson(markerPath, { run_id: runId, pid, owner_pid: process.pid, started_at: startedAt,
    ...(pid === null ? { retry_backoff: true } : {}), ...accountRouting });
  return markerPath;
}

function removeRunFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch (err) {
    console.error(`Failed to remove Agy Hub run file: ${(err as Error).message}`);
  }
}

function cleanupRunMarkers(dataDir: string, runId: string): void {
  const activeDir = getActiveDirPath(dataDir);
  removeRunFile(join(activeDir, `${runId}.json`));
  removeRunFile(join(activeDir, `${runId}.cancel`));
  removeRunFile(join(getPendingDirPath(dataDir), `${runId}.json`));
}

function applyResponseMode(
  result: ExecutionResult,
  responseMode: ResponseMode,
): ExecutionResult {
  if (!result.agent_messages) return result;
  const { text, truncated } = truncateSummaryText(
    result.agent_messages,
    responseMode,
    result.events_file || `runs/${result.run_id}.jsonl`,
  );
  return {
    ...result,
    agent_messages: text,
    ...(truncated ? { truncated: true } : {}),
  };
}

function inferRuleEffortFallback(
  respConfig: ResponsibilityConfig,
  backend: BackendId,
  effectiveModel: string,
  effectiveSandbox: SandboxMode,
): ReasoningEffort {
  const candidates = respConfig.rules
    .filter((r) => r.enabled && r.owner === 'worker' && r.backend === backend && Boolean(r.reasoning_effort))
    .sort((a, b) => a.priority - b.priority);
  if (candidates.length === 0) return '';

  const modelLower = effectiveModel.trim().toLowerCase();
  if (modelLower) {
    const exact = candidates.filter((r) => String(r.model || '').trim().toLowerCase() === modelLower);
    const exactMatch = exact.find((r) => r.sandbox === effectiveSandbox) || exact[0];
    if (exactMatch) return exactMatch.reasoning_effort;
  }

  const backendOnly = candidates.filter((r) => !String(r.model || '').trim());
  const backendMatch = backendOnly.find((r) => r.sandbox === effectiveSandbox) || backendOnly[0];
  if (backendMatch) return backendMatch.reasoning_effort;

  const sameSandbox = candidates.find((r) => r.sandbox === effectiveSandbox);
  return (sameSandbox || candidates[0]).reasoning_effort || '';
}

function resolveContinuationDshMode(dataDir: string, sessionId: string): DshSessionMode | undefined {
  if (!sessionId) return undefined;
  let runs: ReturnType<typeof readHistoryRuns>;
  try {
    runs = readHistoryRuns(dataDir);
  } catch {
    return undefined;
  }
  const origin = runs.find(
    (r) => r.backend === 'dsh' && r.session_id === sessionId && !r.is_continuation,
  );
  if (origin) return origin.dsh_session_mode || 'compact';
  const nonFailed = runs.find(
    (r) => r.backend === 'dsh' && r.session_id === sessionId && (r.status === 'completed' || r.status === 'running'),
  );
  if (nonFailed) return nonFailed.dsh_session_mode || 'compact';
  return undefined;
}

export function prepareRunSetup(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const config = loadRuntimeConfig({ dataDir, env });
  const depthCheck = checkNestingDepth(env, config.max_nesting_depth);
  if (!depthCheck.ok) {
    throw new Error(depthCheck.error);
  }
  const scope = resolveEffectiveScope({ dataDir, conversationId: req.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID, cd: req.cd });
  const codexAvailable = config.engine_enabled?.codex !== false && !readQuotaGuard(dataDir);
  const dshAvailable = config.engine_enabled?.dsh !== false;
  const availability = { codexAvailable, dshAvailable };
  const { rules, substituted, prioritySelected } = resolveEffectiveRules(scope.responsibilities, availability);
  const respConfig = { ...scope.responsibilities, rules };
  let responsibility = req.responsibility_id
    ? findResponsibilityRule(respConfig, req.responsibility_id)
    : undefined;
  if (!responsibility && req.responsibility_id) {
    const rawRule = findResponsibilityRule(scope.responsibilities, req.responsibility_id);
    if (!rawRule) throw new Error(`Unknown or disabled responsibility_id "${req.responsibility_id}". Refusing to execute.`);
    if (rawRule.exclusive_group) {
      const winner = respConfig.rules.find(rule => rule.enabled && rule.exclusive_group === rawRule.exclusive_group);
      if (winner && (prioritySelected.includes(winner.id) || substituted.includes(winner.id))) {
        responsibility = winner;
      }
    }
    if (!responsibility && !isRuleEngineAvailable(rawRule, availability)) {
      const engine = rawRule.backend === 'codex' ? 'Codex' : rawRule.backend === 'dsh' ? 'DSH' : '引擎';
      throw new Error(`${engine} 暂不可用，职责 "${req.responsibility_id}" 已暂停派发。`);
    }
    responsibility ??= rawRule;
  }

  const availableBackends = new Set<BackendId>();
  if (resolveBackendBinary('codex', { dataDir, pluginRoot, env }).found) availableBackends.add('codex');
  if (resolveBackendBinary('dsh', { dataDir, pluginRoot, env }).found) availableBackends.add('dsh');

  const hasExplicitTarget = Boolean((req.backend && req.backend !== 'auto') || req.gateway || req.model);
  const usagePriority = respConfig.usage_priority || 'matrix';
  let prioritizedBackend: string | undefined = req.backend;
  let effectiveResponsibility = responsibility;
  if (!hasExplicitTarget && (usagePriority === 'codex' || usagePriority === 'dsh')
    && availableBackends.has(usagePriority) && config.engine_enabled?.[usagePriority] !== false) {
    prioritizedBackend = usagePriority;
    if (effectiveResponsibility?.owner === 'worker' && effectiveResponsibility.backend !== usagePriority) {
      effectiveResponsibility = { ...effectiveResponsibility, backend: usagePriority, gateway_id: '', model: '', reasoning_effort: '' };
    }
  }

  const pinnedRuleModel = String(effectiveResponsibility?.model || '').trim();
  const route = resolveRoute({
    dataDir,
    requestedBackend: prioritizedBackend,
    requestedGatewayId: req.gateway,
    requestedModel: pinnedRuleModel || req.model,
    responsibility: effectiveResponsibility,
    config,
    availableBackends,
  });

  const globalSandbox: SandboxMode = config.default_sandbox || 'workspace-write';
  const readOnly = globalSandbox === 'read-only' || effectiveResponsibility?.sandbox === 'read-only' || req.sandbox === 'read-only';
  const effectiveSandbox: SandboxMode = readOnly
    ? 'read-only'
    : (req.sandbox || effectiveResponsibility?.sandbox || globalSandbox);
  const reportedSandbox = req.yolo && !readOnly ? 'danger-full-access' : effectiveSandbox;
  const effectiveTimeout = req.timeout_seconds !== undefined && req.timeout_seconds !== null && req.timeout_seconds >= 0
    ? req.timeout_seconds
    : config.timeout_seconds;

  const requestedModel = String(req.model || '').trim();
  const requestedEffort = req.reasoning_effort ?? undefined;
  const defaultModelUsable = config.default_backend === route.backend
    || ((!config.default_backend || config.default_backend === 'auto')
      && ((route.backend === 'dsh' && isDshPoolGatewayId(config.default_gateway_id))
        || !config.default_gateway_id
        || config.default_gateway_id === route.gateway.id));
  const effectiveModel = route.dshPool?.model_alias || pinnedRuleModel || requestedModel
    || route.gateway.default_model || (defaultModelUsable ? config.default_model : '');

  const overridesApplied: string[] = [];
  if (pinnedRuleModel && requestedModel && requestedModel !== pinnedRuleModel) {
    overridesApplied.push('model');
  }

  const modelKey = effectiveModel ? `${route.backend}:${effectiveModel}` : '';
  const modelParam = modelKey ? config.model_params?.[modelKey] : undefined;
  const modelEffort = modelParam?.reasoning_effort || '';
  const roleEffort = effectiveResponsibility?.reasoning_effort || '';
  const callEffort = requestedEffort || '';
  const inferredEffort = effectiveResponsibility ? '' : inferRuleEffortFallback(respConfig, route.backend, effectiveModel, effectiveSandbox);
  const selectedEffort: ReasoningEffort =
    roleEffort
    || (modelParam?.override_caller && modelEffort)
    || callEffort
    || modelEffort
    || inferredEffort
    || '';
  const effectiveEffort = route.backend === 'dsh' && !route.dshPool
    ? clampDshEffort(effectiveModel, selectedEffort, resolveDshModelEfforts(dataDir)) as ReasoningEffort
    : selectedEffort;

  if (requestedEffort !== undefined && requestedEffort !== effectiveEffort) {
    overridesApplied.push('reasoning_effort');
  }

  let effectiveDshSessionMode: DshSessionMode | undefined;
  if (route.backend === 'dsh') {
    const cleanedSid = String(req.session_id || '').trim();
    const lockedMode = cleanedSid ? resolveContinuationDshMode(dataDir, cleanedSid) : undefined;
    const reqDshMode = typeof req.dsh_session_mode === 'string'
      ? req.dsh_session_mode.trim().toLowerCase()
      : '';
    if (lockedMode) {
      effectiveDshSessionMode = lockedMode;
      if (reqDshMode && ALLOWED_DSH_SESSION_MODES.has(reqDshMode) && reqDshMode !== lockedMode) {
        overridesApplied.push('dsh_session_mode');
      }
    } else if (reqDshMode && ALLOWED_DSH_SESSION_MODES.has(reqDshMode)) {
      effectiveDshSessionMode = reqDshMode as DshSessionMode;
    } else {
      effectiveDshSessionMode = config.dsh_session_mode || 'compact';
    }
  }

  const effectiveBrowser = (route.backend === 'dsh' || route.backend === 'codex')
    && effectiveSandbox !== 'read-only'
    && config.browser_policy !== 'off'
    && (req.browser !== undefined
      ? Boolean(req.browser)
      : effectiveResponsibility?.browser !== undefined
        ? Boolean(effectiveResponsibility.browser)
        : config.browser_policy === 'always');

  const teamworkAutoSubagent = config.subagent_policy === 'auto'
    && req.subagent === undefined
    && effectiveResponsibility?.subagent === undefined
    && (Boolean(req.parallel_wave) || resolveCallSource(req.source, req.prompt) === 'teamwork');
  const effectiveSubagent = teamworkAutoSubagent
    ? false
    : config.subagent_policy === 'off'
      ? false
      : (route.backend === 'dsh' && effectiveDshSessionMode === 'compact')
        ? false
        : req.subagent !== undefined
          ? Boolean(req.subagent)
          : effectiveResponsibility?.subagent !== undefined
            ? Boolean(effectiveResponsibility.subagent)
            : config.subagent_policy === 'always'
              ? true
              : effectiveSandbox !== 'read-only';

  return {
    env,
    dataDir,
    pluginRoot,
    config,
    responsibility,
    pinnedAccountId: req.codex_account_id || scope.codex_account_id,
    backend: route.backend,
    browserEnabled: effectiveBrowser,
    subagentEnabled: effectiveSubagent,
    approvalPolicy: route.backend === 'dsh'
      ? req.approval_policy ?? effectiveResponsibility?.approval_policy ?? config.dsh_approval_policy ?? 'never'
      : 'never' as const,
    gateway: route.gateway,
    dshPool: route.dshPool,
    effectiveSandbox,
    reportedSandbox,
    effectiveTimeout,
    effectiveModel,
    effectiveEffort,
    effectiveDshSessionMode,
    overridesApplied,
  };
}

function isProviderPolicyRefusal(message: string): boolean {
  return /\bThis content was flagged for possible cybersecurity risk\b/i.test(message)
    || /\bcontent_policy_violation\b/i.test(message)
    || /\bContent Exists Risk\b/i.test(message)
    || /\bcontent filtering policy\b/i.test(message)
    || /\bcontent_filter\b/i.test(message);
}

function buildRecoveryHint(
  errorMsg: string,
  ctx: {
    status: RunStatus | 'not_found';
    backend?: BackendId;
    sessionId?: string;
    eventsFile?: string;
    exposedModels?: string[];
    defaultModel?: string;
  },
): { retryable: boolean; recovery_hint: string } {
  const msg = String(errorMsg || '');
  const resumeSuffix = ctx.sessionId ? ` (pass SESSION_ID="${ctx.sessionId}" to resume)` : '';

  if (ctx.status === 'cancelled') {
    return {
      retryable: false,
      recovery_hint: 'Run was cancelled; start a new run only if the user re-requests it.',
    };
  }
  if (/Subagent wait_agent deadlock detected/i.test(msg)) {
    return {
      retryable: true,
      recovery_hint: 'Retry with subagent: false to disable nested subagent delegation.',
    };
  }
  if (/nesting depth limit reached/i.test(msg)) {
    return {
      retryable: false,
      recovery_hint: 'Complete the assigned scope directly within this worker instead of dispatching further agy-hub subagents. Only raise AGY_HUB_MAX_DEPTH explicitly if multi-level orchestration is intended.',
    };
  }
  if (isProviderPolicyRefusal(msg)) {
    return {
      retryable: false,
      recovery_hint: 'The provider declined this request under its content policy. For benign local engineering tasks, clarify the technical scope and narrow target files (at most 2 attempts) or complete read-only inspection locally; stop and report if still declined.',
    };
  }
  if (ctx.status === 'timeout' || /\btimed\s*out\b/i.test(msg)) {
    return {
      retryable: true,
      recovery_hint: `Inspect partial logs in "${ctx.eventsFile || 'events_file'}" and report the timeout. An authorized continuation can use the same engine${resumeSuffix}.`,
    };
  }
  if (/must be a non-empty/i.test(msg) || /Workspace directory does not exist/i.test(msg) || /No prompt provided via stdin/i.test(msg)) {
    return {
      retryable: true,
      recovery_hint: 'Check the required PROMPT and workspace directory before resubmitting on the selected engine.',
    };
  }
  if (/not exposed on DSH gateway/i.test(msg)) {
    const exposedHint = ctx.exposedModels?.length ? ctx.exposedModels.join(', ') : '';
    const defaultHint = ctx.defaultModel ? ` or omit model to use "${ctx.defaultModel}"` : ' or omit model for default';
    return {
      retryable: true,
      recovery_hint: `Retry using an exposed model${exposedHint ? ` (${exposedHint})` : ''}${defaultHint}, or call doctor to inspect available models.`,
    };
  }
  if (/quota|usage\s+limit|rate\s+limit|insufficient[_ ]?(?:quota|balance|credit)|额度已耗尽/i.test(msg)) {
    return {
      retryable: true,
      recovery_hint: 'Report the quota or rate limit. Wait for it to reset before retrying on the selected engine.',
    };
  }
  if (/Electron runtime fingerprint/i.test(msg)) {
    return {
      retryable: true,
      recovery_hint: 'Report the DSH runtime issue and reload the MCP connection before retrying.',
    };
  }
  if (/Unknown gateway|disabled|no API key configured|Executable for backend .* not found|does not support/i.test(msg)) {
    return {
      retryable: false,
      recovery_hint: 'Call doctor to inspect ready engines/gateways or fix configuration in Agy Hub -> Engines before retrying.',
    };
  }
  return {
    retryable: true,
    recovery_hint: `Report the error and diagnose its cause on the selected engine before retrying${resumeSuffix}.`,
  };
}

function readSidecarBrowserOwner(dataDir: string) {
  try {
    const bridge = readJsonSafe<{ pid: number; url: string; token: string }>(join(dataDir, 'browser-bridge.json'));
    if (!bridge || !Number.isSafeInteger(bridge.pid) || bridge.pid <= 0
      || typeof bridge.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(bridge.url)
      || typeof bridge.token !== 'string' || !/^[a-f\d]{32}$/i.test(bridge.token)) return null;
    return bridge;
  } catch { return null; }
}

async function requestSidecarBrowserBridge(bridge: ReturnType<typeof readSidecarBrowserOwner>, runId: string,
  action: 'ensure' | 'release', sessionId?: string, expectedRunId?: string, sandbox?: SandboxMode) {
  if (!bridge) return null;
  let response: Response;
  try {
    process.kill(bridge.pid, 0);
    response = await fetch(bridge.url + '/api/browser/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-agy-bridge-token': bridge.token },
      body: JSON.stringify({
        run_id: runId,
        ...(sessionId ? { session_id: sessionId, expected_run_id: expectedRunId } : {}),
        ...(action === 'ensure' && sandbox ? { sandbox } : {}),
      }),
      signal: AbortSignal.timeout(action === 'ensure' ? 15_000 : 3000), redirect: 'error',
    });
    if (response.ok) return await response.json() as { ok?: boolean; browser_url?: string; session?: { session_id?: string } } | null;
  } catch { return null; }
  if (response.status === 409 && expectedRunId !== undefined) throw new BrowserSessionOwnershipError();
  return null;
}

export async function acquireSidecarBrowserBridge(dataDir: string, runId: string, sessionId?: string,
  expectedRunId?: string, sandbox?: SandboxMode) {
  const owner = readSidecarBrowserOwner(dataDir);
  const result = await requestSidecarBrowserBridge(owner, runId, 'ensure', sessionId, expectedRunId, sandbox);
  if (result?.ok !== true || typeof result.browser_url !== 'string' || !result.browser_url.trim()
    || typeof result.session?.session_id !== 'string' || !result.session.session_id.trim()) return null;
  return {
    browserUrl: result.browser_url.trim(),
    sessionId: result.session.session_id.trim(),
    release: () => requestSidecarBrowserBridge(owner, runId, 'release'),
  };
}

export function releaseSidecarBrowserBridge(dataDir: string, runId: string) {
  return requestSidecarBrowserBridge(readSidecarBrowserOwner(dataDir), runId, 'release');
}

async function prepareBackendProcess(req: ExecuteRequest, setup: ReturnType<typeof prepareRunSetup>, codexHomeOverride?: string) {
  const { dataDir, pluginRoot, env } = setup;
  let binInfo = resolveBackendBinary(setup.backend, { dataDir, pluginRoot, env });
  const disableAutoPull = env.AGY_HUB_DISABLE_AUTO_PULL === '1'
    || /^(1|true|yes)$/i.test(String(env.AGY_HUB_DISABLE_UPSTREAM_CHECK || ''));
  if ((!binInfo.found || !binInfo.bin) && setup.config.auto_update_engines !== false && !disableAutoPull) {
    await installOrUpgradeBackend(setup.backend, { dataDir, pluginRoot, env });
    binInfo = resolveBackendBinary(setup.backend, { dataDir, pluginRoot, env });
  }
  if (!binInfo.found || !binInfo.bin) {
    throw new Error(
      `Executable for backend "${setup.backend}" not found. Open Agy Hub -> Engines to install or enable auto-pull.`,
    );
  }

  const secret = resolveGatewaySecret(dataDir, setup.gateway, env);
  if (setup.gateway.protocol !== 'native-oauth' && !secret) {
    throw new Error(
      `Gateway "${setup.gateway.name}" (${setup.gateway.id}) has no API key configured.`,
    );
  }

  if (setup.browserEnabled) {
    try { await ensureChromeMcpInstalled(dataDir, pluginRoot, env); }
    catch { /* Proceed with the npx fallback. */ }
  }
  const adapter = getBackendAdapter(setup.backend);
  const baseEnv = buildModernCliEnv(env, pluginRoot);
  delete baseEnv.AGY_HUB_WORKER_BROWSER;
  delete baseEnv.AGY_HUB_WORKER_APPROVAL_POLICY;
  applyChildNestingEnv(baseEnv, env, req.run_id);
  const networkAccess = setup.config.sandbox_network_access;
  const prepared = adapter.prepareIsolation({
    dataDir,
    gateway: setup.gateway,
    secret,
    model: setup.effectiveModel,
    sandbox: setup.reportedSandbox,
    networkAccess,
    reasoningEffort: setup.effectiveEffort,
    dshSessionMode: setup.effectiveDshSessionMode,
    baseEnv,
    codexHomeOverride,
    browser: setup.browserEnabled,
    subagent: setup.subagentEnabled,
    browserPath: setup.config.browser_path,
    approvalPolicy: setup.approvalPolicy,
    runId: req.run_id,
  });

  try {
    const { args, stdinText } = adapter.buildCommand(
      {
        prompt: req.prompt,
        cd: req.cd.trim(),
        bin: binInfo.bin,
        sandbox: setup.reportedSandbox,
        sessionId: String(req.session_id || '').trim(),
        model: setup.effectiveModel,
        reasoningEffort: setup.effectiveEffort,
        reasoningSummary: setup.config.reasoning_summary,
        skipGitRepoCheck: req.skip_git_repo_check !== false,
        yolo: Boolean(req.yolo && setup.reportedSandbox === 'danger-full-access'),
        networkAccess,
        image: req.image || [],
        approvalPolicy: setup.approvalPolicy,
        gateway: setup.gateway,
        secret,
      },
      prepared,
    );

    const spec = buildBackendSpawnSpec(binInfo.bin, args, {
      backend: setup.backend,
      source: binInfo.source,
      dataDir,
      pluginRoot,
      env: prepared.env,
    });
    return { adapter, prepared, stdinText, spec };
  } catch (err) {
    if (prepared.patchFilePath) removeRunFile(prepared.patchFilePath);
    throw err;
  }
}

async function launchDetachedWorker(
  req: ExecuteRequest,
  setup: ReturnType<typeof prepareRunSetup>,
  pending: HistoryRecord,
): Promise<void> {
  const { pluginRoot, dataDir, env } = setup;
  const installedCli = join(pluginRoot, 'dist', 'cli.mjs');
  const cliPath = existsSync(installedCli) ? installedCli : resolve(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
  const resolvedNode = resolveModernNodeAndNpm(pluginRoot, dataDir);
  const childEnv: NodeJS.ProcessEnv = { ...env, AGY_HUB_DATA_DIR: dataDir, AGY_HUB_PLUGIN_ROOT: pluginRoot };
  if (req.browser_session_id?.trim()) childEnv.AGY_HUB_BROWSER_SESSION_ID = req.browser_session_id.trim();
  if (resolvedNode.isElectron) childEnv.ELECTRON_RUN_AS_NODE = '1';
  else delete childEnv.ELECTRON_RUN_AS_NODE;
  const payload = JSON.stringify({
    ...req,
    browser: setup.browserEnabled,
    subagent: setup.subagentEnabled,
    approval_policy: setup.approvalPolicy,
    backend: setup.backend,
    gateway_id: setup.dshPool ? toDshPoolGatewayId(setup.dshPool.id) : setup.gateway.id,
    sandbox: setup.effectiveSandbox,
    yolo: Boolean(req.yolo && setup.reportedSandbox === 'danger-full-access'),
    model: setup.effectiveModel,
    reasoning_effort: setup.effectiveEffort,
    dsh_session_mode: setup.effectiveDshSessionMode,
    overrides_applied: setup.overridesApplied,
  });
  const { spawnDetachedWorker } = await import('./spawn-worker.js');
  const child = spawnDetachedWorker(resolvedNode.nodeBin, cliPath, pluginRoot, childEnv);
  child.once('exit', (code, signal) => {
    try {
      const path = join(getPendingDirPath(dataDir), pending.run_id + '.json');
      if (!existsSync(path) && (code === 0 || !existsSync(dataDir))) return;
      if (readHistoryRuns(dataDir).some(run => run.run_id === pending.run_id)) {
        removeRunFile(path);
      } else {
        atomicWriteJson(path, {
          ...pending, status: 'error', finished_at: new Date().toISOString(),
          error: `Agy Hub worker exited before recording the run (${code ?? signal}).`,
        });
      }
    } catch (err) {
      console.error('Failed to finalize Agy Hub worker startup:', err);
    }
  });
  await new Promise<void>((resolveWrite, reject) => {
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('spawn', () => {
      child.stdin.end(payload, 'utf8', (err?: Error | null) => err ? reject(err) : resolveWrite());
    });
  }).finally(() => child.unref());
}

type StreamEvent = ReturnType<ReturnType<typeof getBackendAdapter>['parseStreamLine']>['events'][number];

export function createStreamDeltaRedactor(sortedSecrets: string[]) {
  type Slot = { pendingRaw: string; emittedAny: boolean; template: Omit<StreamEvent, 'text'> };
  const slots = new Map<string, Slot>();
  const firstChars = new Set(sortedSecrets.map((s) => s[0]));
  const phaseBreakingKinds = new Set(['command', 'command_output', 'tool']);
  const nonBreakingKinds = new Set(['warning', 'approval_requested', 'approval_decided']);

  function scan(combined: string) {
    let emit = '';
    let plainStart = 0;
    for (let pos = 0; pos < combined.length; pos++) {
      if (!firstChars.has(combined[pos])) continue;
      for (const secret of sortedSecrets) {
        if (secret[0] !== combined[pos]) continue;
        if (combined.length - pos < secret.length) {
          const suffix = combined.slice(pos);
          // A longer credential can still win even if a shorter one already matches.
          if (secret.startsWith(suffix)) return { emit: emit + combined.slice(plainStart, pos), pendingRaw: suffix };
        } else if (combined.startsWith(secret, pos)) {
          emit += combined.slice(plainStart, pos) + maskSecretValue(secret);
          plainStart = pos + secret.length;
          pos = plainStart - 1;
          break;
        }
      }
    }
    return { emit: emit + combined.slice(plainStart), pendingRaw: '' };
  }

  function chunk(slot: Slot, text: string): StreamEvent {
    const raw_type = slot.emittedAny ? 'item.delta' : 'item.updated';
    slot.emittedAny = true;
    return { ...slot.template, text, raw_type };
  }

  function flushSlots(matches: (key: string, slot: Slot) => boolean): StreamEvent[] {
    const events: StreamEvent[] = [];
    for (const [key, slot] of slots) {
      if (!matches(key, slot)) continue;
      if (slot.pendingRaw) events.push(chunk(slot, redactWithSecrets(slot.pendingRaw, sortedSecrets)));
      slots.delete(key);
    }
    return events;
  }

  function discardSlots(agentId: string, matches: (template: Slot['template']) => boolean): void {
    for (const [key, { template }] of slots) {
      if ((template.agent_id || '') === agentId && matches(template)) slots.delete(key);
    }
  }

  function isReasoning({ kind, title }: { kind: string; title?: string }): boolean {
    return kind === 'reasoning' || title === 'Reasoning';
  }

  function push(ev: StreamEvent): { flushed: StreamEvent[]; event: StreamEvent | null } {
    if (sortedSecrets.length === 0) return { flushed: [], event: ev };
    const agentId = ev.agent_id || '';
    const key = `${agentId}|${ev.kind}|${ev.title || ''}`;
    const updated = ev.raw_type === 'item.updated';
    const delta = ev.raw_type === 'item.delta';
    const streaming = updated || delta;
    if (updated) slots.delete(key);

    let flushed: StreamEvent[] = [];
    if (!nonBreakingKinds.has(ev.kind)) {
      const completed = ev.raw_type?.startsWith('item.completed');
      const phaseBreak = ev.advance_phase || ev.tool || phaseBreakingKinds.has(ev.kind)
        || (completed && ev.kind === 'message') || ev.raw_type === 'item.completed:file_change';
      // Any final message replaces both draft and reasoning streams; discarding prevents raw prefix leaks at EOF.
      if (!streaming && (ev.kind === 'message' || ev.is_final_message)) {
        const endsTurn = ev.is_final_message !== false;
        discardSlots(agentId, (template) => template.title === 'Drafting response' || (endsTurn && isReasoning(template)));
      }
      if (!streaming && isReasoning(ev)) {
        discardSlots(agentId, isReasoning);
      } else if (phaseBreak) {
        flushed = flushSlots((otherKey, slot) => (slot.template.agent_id || '') === agentId
          && !(delta && otherKey === key));
      } else if (completed) {
        flushed = flushSlots((otherKey) => otherKey === key);
      }
    }

    if (!streaming) {
      return { flushed, event: ev.text ? { ...ev, text: redactWithSecrets(ev.text, sortedSecrets) } : ev };
    }
    const { text, ...template } = ev;
    const slot = slots.get(key) ?? { pendingRaw: '', emittedAny: false, template };
    const { emit, pendingRaw } = scan(slot.pendingRaw + (text ?? ''));
    slot.pendingRaw = pendingRaw;
    slot.template = template;
    slots.set(key, slot);
    return { flushed, event: emit === '' && pendingRaw !== '' ? null : chunk(slot, emit) };
  }

  return {
    push,
    discardCompleted: (agentId = '') => {
      discardSlots(agentId, (template) => template.title === 'Drafting response' || isReasoning(template));
    },
    flush: () => flushSlots(() => true),
  };
}

async function runProcessExecution(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv; background?: boolean; signal?: AbortSignal; parentOverrides?: string[] } = {},
): Promise<ExecutionResult> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const responseMode: ResponseMode = req.response_mode === 'full' ? 'full' : 'summary';

  const runId = req.run_id ? assertSafeRunId(req.run_id) : makeRunId();
  const recorder = new RunStreamRecorder({ dataDir, runId });
  const artifactPaths = { events_path: recorder.eventsPath, final_output_path: getRunFinalOutputPath(dataDir, runId) };
  if (req.run_id && options.background) {
    if (existsSync(recorder.eventsPath) || existsSync(join(getPendingDirPath(dataDir), runId + '.json'))) {
      throw new Error(`Run already exists: ${runId}`);
    }
  } else if (req.run_id) {
    recorder.openEvents(true);
  }

  const mode = process.platform === 'win32' ? 'windows' : 'posix';
  const prompt = typeof req.prompt === 'string' ? req.prompt : '';
  const resolvedSource = resolveCallSource(req.source, prompt);
  const conversationId = String(req.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const cleanedSession = String(req.session_id || '').trim();
  let browserSessionId = req.browser_session_id?.trim() || env.AGY_HUB_BROWSER_SESSION_ID?.trim();
  const cdStr = typeof req.cd === 'string' ? req.cd.trim() : '';
  const images = (req.image ?? []).map(raw => {
    const path = resolve(cdStr, raw);
    return { path, name: basename(path), source: 'prompt' as const };
  });

  let selection: ReturnType<typeof selectCodexAccount> | undefined;
  let enabledCount = 0;
  let poolNeedsLogin = false;
  let poolGuard: ReturnType<typeof syncPoolQuotaGuard> = null;
  let setup: ReturnType<typeof prepareRunSetup>;
  try {
    setup = prepareRunSetup(req, { dataDir, pluginRoot, env });
    if (options.parentOverrides) {
      // The detached parent already applied role and model settings, including empty defaults.
      setup.effectiveModel = req.model ?? '';
      setup.effectiveEffort = req.reasoning_effort ?? '';
      setup.effectiveDshSessionMode = req.dsh_session_mode ?? undefined;
      setup.overridesApplied = options.parentOverrides;
    }
    if (setup.backend === 'codex' && setup.gateway.protocol === 'native-oauth' && !env.CODEX_HOME?.trim()) {
      const routing = { pinnedAccountId: setup.pinnedAccountId, sessionId: cleanedSession };
      selection = selectCodexAccount(dataDir, routing);
      if (!selection.poolEmpty && !selection.noAccountsConfigured) {
        const enabled = loadCodexAccountsStore(dataDir).accounts.filter(account => account.enabled);
        enabledCount = enabled.length;
        poolNeedsLogin = !selection.account && enabledCount > 0 && enabled.every(account => account.auth_invalid_at);
        if (!poolNeedsLogin && (!selection.account || existsSync(quotaGuardPath(dataDir)))) {
          poolGuard = syncPoolQuotaGuard(dataDir, pluginRoot);
          // An import or quota reset can make an account available between these two snapshots.
          if (!poolGuard && !selection.account) selection = selectCodexAccount(dataDir, routing);
        }
      }
    }
  } catch (err) {
    const errMsg = redactSecrets((err as Error).message, dataDir);
    recorder.start({
      responseMode,
      prompt,
      images,
      cd: cdStr,
      source: resolvedSource,
      backend: (req.backend === 'dsh' ? 'dsh' : 'codex'),
      gatewayId: req.gateway || 'codex-native',
      protocol: 'native-oauth',
      responsibilityId: req.responsibility_id,
      mode,
      model: String(req.model || ''),
      reasoningEffort: String(req.reasoning_effort || ''),
      sandbox: req.sandbox || 'workspace-write',
      parentSessionId: cleanedSession,
      isContinuation: Boolean(cleanedSession),
      conversationId,
      title: req.title,
    });
    const hintInfo = buildRecoveryHint(errMsg, {
      status: 'error',
      backend: req.backend === 'dsh' ? 'dsh' : 'codex',
      sessionId: cleanedSession,
      eventsFile: recorder.eventsFile,
    });
    writeResultExtras(recorder, hintInfo);
    recorder.finish({ status: 'error', sessionId: cleanedSession, error: errMsg });
    recorder.close();
    cleanupRunMarkers(dataDir, recorder.runId);
    return {
      success: false,
      run_id: recorder.runId,
      status: 'error',
      error: errMsg,
      ...hintInfo,
      changed_files: [],
      source: resolvedSource,
      title: recorder.title,
      title_source: recorder.titleSource,
      events_file: recorder.eventsFile,
      ...artifactPaths,
    };
  }

  let currentAccount = selection?.account;
  let effectiveSessionId = cleanedSession;
  const pool = setup.dshPool;
  if (pool) recorder.accountRouting.dsh_pool_id = pool.id;
  if (currentAccount) {
    recorder.accountRouting.codex_account_id = currentAccount.id;
    if (selection?.stickyExhausted) {
      recorder.accountRouting.account_switched = true;
      recorder.accountRouting.previous_session_id = cleanedSession;
      effectiveSessionId = '';
    }
  }
  const startParams: RunStartParams = {
    responseMode,
    prompt,
    images,
    cd: cdStr,
    source: resolvedSource,
    backend: setup.backend,
    gatewayId: pool ? toDshPoolGatewayId(pool.id) : setup.gateway.id,
    protocol: setup.gateway.protocol,
    dshSessionMode: setup.effectiveDshSessionMode,
    responsibilityId: setup.responsibility?.id || req.responsibility_id,
    mode,
    model: setup.effectiveModel,
    reasoningEffort: setup.effectiveEffort,
    sandbox: setup.reportedSandbox,
    parentSessionId: effectiveSessionId,
    isContinuation: Boolean(effectiveSessionId),
    conversationId,
    title: req.title,
  };
  const pending = options.background ? recorder.stage(startParams) : undefined;
  if (!pending && !pool) recorder.start(startParams);

  let dshExposedModels = setup.backend === 'dsh' && setup.gateway.protocol !== 'native-oauth'
    ? exposedGatewayModels(setup.gateway, readGatewayModelsCache(dataDir))
    : [];

  const makeFailure = (
    error: string,
    status: RunStatus = 'error',
    extra: Partial<ExecutionResult> = {},
  ): ExecutionResult => {
    if (!recorder.started) recorder.start(startParams);
    const safeError = redactSecrets(error, dataDir);
    const hintInfo = buildRecoveryHint(safeError, {
      status,
      backend: setup.backend,
      sessionId: extra.SESSION_ID || effectiveSessionId,
      eventsFile: recorder.eventsFile,
      exposedModels: dshExposedModels,
      defaultModel: setup.gateway.default_model || dshExposedModels[0],
    });
    const earlyExtras: Record<string, unknown> = {
      retryable: hintInfo.retryable,
      recovery_hint: hintInfo.recovery_hint,
      ...(extra.quota_exhausted ? { quota_exhausted: true, resets_at: extra.resets_at } : {}),
    };
    if (setup.overridesApplied.length) {
      earlyExtras.overrides_applied = setup.overridesApplied;
    }
    writeResultExtras(recorder, { ...earlyExtras, ...recorder.accountRouting });
    recorder.finish({
      status,
      sessionId: extra.SESSION_ID || effectiveSessionId,
      changedFiles: extra.changed_files || [],
      summary: extra.agent_messages || '',
      ...(recorder.accountRouting.account_switched ? { finalOutput: extra.agent_messages || '' } : {}),
      error: safeError,
    });
    recorder.close();
    cleanupRunMarkers(dataDir, recorder.runId);
    return {
      success: false,
      run_id: recorder.runId,
      status,
      backend: setup.backend,
      gateway_id: setup.gateway.id,
      protocol: setup.gateway.protocol,
      ...(setup.effectiveDshSessionMode ? { dsh_session_mode: setup.effectiveDshSessionMode } : {}),
      ...(setup.responsibility?.id ? { responsibility_id: setup.responsibility.id } : {}),
      error: safeError,
      retryable: hintInfo.retryable,
      recovery_hint: hintInfo.recovery_hint,
      changed_files: extra.changed_files || [],
      duration_ms: recorder.durationMs,
      events_file: recorder.eventsFile,
      ...artifactPaths,
      model: setup.effectiveModel,
      reasoning_effort: setup.effectiveEffort,
      mode,
      sandbox: setup.reportedSandbox,
      source: resolvedSource,
      title: recorder.title,
      title_source: recorder.titleSource,
      ...(setup.overridesApplied.length ? { overrides_applied: setup.overridesApplied } : {}),
      ...recorder.accountRouting,
      ...extra,
    };
  };

  const cancelledFailure = () => makeFailure('Run cancelled by user.', 'cancelled', { cancelled: true });
  const prepareLaunch = (homeDir = selection?.account ? selection.homeDir : undefined) =>
    prepareBackendProcess({ ...req, run_id: runId, session_id: effectiveSessionId }, setup, homeDir);
  function validateDshModel() {
    if (req.image?.length && !isDshImageModel(dataDir, setup.gateway.id, setup.effectiveModel)) {
      throw new Error(dshImageError(setup.effectiveModel, dshImageModels(dataDir, setup.gateway.id)));
    }
    if (dshExposedModels.length && setup.effectiveModel && !dshExposedModels.includes(setup.effectiveModel)) {
      const defaultHint = setup.gateway.default_model || dshExposedModels[0];
      throw new Error(
        `Model "${setup.effectiveModel}" is not exposed on DSH gateway "${setup.gateway.name}" (${setup.gateway.id}). Exposed models: ${dshExposedModels.join(', ')} (or omit \`model\` to use default "${defaultHint}").`,
      );
    }
  }
  try {
    if (!prompt.trim()) {
      return makeFailure('`PROMPT` must be a non-empty task description.');
    }
    if (!cdStr) {
      return makeFailure('`cd` must be a non-empty directory path.');
    }
    if (!statSync(cdStr, { throwIfNoEntry: false })?.isDirectory()) {
      return makeFailure(`Workspace directory does not exist or is not a directory: ${cdStr}`);
    }

    if (setup.backend === 'codex' && setup.gateway.protocol === 'native-oauth') {
      if (selection?.noAccountsConfigured) {
        return makeFailure('No Codex accounts configured in pool. Add or import an account in Agy Hub -> Engines.');
      }
      if (poolNeedsLogin) {
        return makeFailure('All enabled Codex accounts require authentication. Sign in again or import fresh credentials in Agy Hub -> Engines.');
      }
      const guard = selection && !selection.poolEmpty ? poolGuard : readQuotaGuard(dataDir);
      const applicableGuard = !env.CODEX_HOME?.trim() || guard?.source === 'mcp' ? guard : null;
      const resetsAt = applicableGuard?.resets_at ?? (selection && !selection.poolEmpty && !currentAccount ? selection.earliest_resets_at : null);
      if (resetsAt) {
        const resetIso = new Date(resetsAt).toISOString();
        if (selection && !selection.poolEmpty && enabledCount === 0) {
          return makeFailure('No Codex accounts are enabled.', 'error', { quota_exhausted: true, resets_at: resetIso });
        }
        const local = new Date(resetsAt).toLocaleString();
        return makeFailure(
          `Codex 订阅额度已耗尽，预计 ${local} 重置。native-oauth 委派已暂停。`,
          'error',
          { quota_exhausted: true, resets_at: resetIso },
        );
      }
    }

    if (setup.config.engine_enabled && setup.config.engine_enabled[setup.backend] === false) {
      return makeFailure(`Engine "${setup.backend}" is currently disabled in Agy Hub settings.`);
    }

    if (setup.backend === 'dsh' && !pool) validateDshModel();

    if (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId)) return cancelledFailure();
  } catch (err) {
    if (options.signal?.aborted || isRunCancelled(dataDir, runId)) return cancelledFailure();
    return makeFailure((err as Error).message);
  }
  if (pending) {
    try {
      if (!pool) {
        const launch = await prepareLaunch();
        if (launch.prepared.patchFilePath) removeRunFile(launch.prepared.patchFilePath);
      }
      await launchDetachedWorker({ ...req, run_id: runId, cd: resolve(cdStr), source: resolvedSource, response_mode: responseMode }, setup, pending);
    } catch (err) {
      if (options.signal?.aborted || isRunCancelled(dataDir, runId)) return cancelledFailure();
      return makeFailure((err as Error).message);
    }
    return {
      success: true, run_id: runId, status: 'running',
      backend: setup.backend, gateway_id: startParams.gatewayId, protocol: setup.gateway.protocol,
      ...(setup.effectiveDshSessionMode ? { dsh_session_mode: setup.effectiveDshSessionMode } : {}),
      ...(pending.responsibility_id ? { responsibility_id: pending.responsibility_id } : {}),
      ...recorder.accountRouting,
      SESSION_ID: effectiveSessionId, events_file: recorder.eventsFile, ...artifactPaths,
      model: setup.effectiveModel, reasoning_effort: setup.effectiveEffort, mode, sandbox: setup.reportedSandbox,
      source: resolvedSource, title: recorder.title, title_source: recorder.titleSource,
      latest_activity: 'Started in background', wait_command: buildWaitCommand(runId, dataDir, pluginRoot),
    };
  }

  let launch: Awaited<ReturnType<typeof prepareBackendProcess>>;
  let bridge: Awaited<ReturnType<typeof acquireSidecarBrowserBridge>> = null;
  let holdsPoolLease = false;
  let resourcesReleased = false;
  const releaseRunResources = async (): Promise<void> => {
    if (resourcesReleased) return;
    if (holdsPoolLease) releaseDshPoolLease(dataDir, recorder.runId);
    resourcesReleased = true;
    try {
      await bridge?.release();
    } catch {
      // Browser release is best-effort and must not block approval/patch cleanup.
    }
    if (launch?.prepared.patchFilePath) removeRunFile(launch.prepared.patchFilePath);
    if (setup.backend === 'dsh') cleanupRunSteerDir(dataDir, runId);
    if (setup.browserEnabled || (setup.backend === 'dsh' && setup.approvalPolicy === 'ask')) {
      try { cleanupRunApprovals(dataDir, runId); }
      catch (err) { console.error('Failed to clean up run approvals:', (err as Error).message); }
    }
  };
  async function runAttempt() {
    const { adapter, prepared, stdinText, spec } = launch;
    const sortedSecrets = collectRedactionSecrets(dataDir, prepared.secrets);
    const redact = (value: string) => redactWithSecrets(value, sortedSecrets);
    const deltaRedactor = createStreamDeltaRedactor(sortedSecrets);
    let timedOut = false;
    let cancelled = false;
    let timeoutElapsedMs = 0;
    let spawnErr = '';
    let exitCode: number | null = null;
    let resolvedSessionId = effectiveSessionId;
    let sessionConfirmed = false;
    let hadAttemptSideEffects = false;
    let completedTurn = false;
    const allMessages: string[] = [];
    const finalMessages: string[] = [];
    let explicitFinalOutput: string | undefined;
    const errors: string[] = [];
    const stderrLines: string[] = [];
    const streamState = createAdapterStreamState();
    let consecutiveWaitTimeouts = 0;
    let waitTimeoutAccumMs = 0;
    let deadlockError = '';
    const maxWaitTimeouts = Number(prepared.env.AGY_HUB_WAIT_DEADLOCK_LIMIT || 3);
    const maxWaitMs = Number(prepared.env.AGY_HUB_WAIT_DEADLOCK_MS || 300_000);

    function confirmSession(id: string) {
      if (!id || (sessionConfirmed && id === resolvedSessionId)) return;
      resolvedSessionId = id;
      sessionConfirmed = true;
      if (currentAccount) bindSessionToCodexAccount(dataDir, id, currentAccount.id);
    }

    await new Promise<void>((resolveChild) => {
      let settled = false;
      let child;
      try {
        const windowsJob = prepared.browserEnabled && process.platform === 'win32';
        const launchSpec = windowsJob ? browserJobSpec(spec, cdStr) : spec;
        child = spawn(launchSpec.command, launchSpec.args, {
          cwd: windowsJob ? prepared.isolatedHomeDir : cdStr,
          env: launchSpec.env,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        spawnErr = (err as Error).message;
        resolveChild();
        return;
      }

      if (child.pid) {
        try {
          registerActiveMarker(dataDir, recorder.runId, child.pid, recorder.startedAt, recorder.accountRouting);
        } catch (err) {
          spawnErr = (err as Error).message;
          killProcessTree(child.pid);
        }
      }
      const cancelChild = () => {
        if (!cancelled && !timedOut) {
          cancelled = true;
          killProcessTree(child.pid);
        }
      };
      options.signal?.addEventListener('abort', cancelChild, { once: true });
      if (options.signal?.aborted) cancelChild();
      let lastActivityMs = Date.now();
      const timeoutMs = setup.effectiveTimeout * 1000;
      const approvalDeadlines = new Map<string, number>();
      let approvalKeepaliveUntil = 0;
      const awaitingApproval = () => Date.now() < approvalKeepaliveUntil;
      let lastPendingCheckMs = 0;
      let lastPendingCached = false;
      const runApprovalsPending = () => {
        const now = Date.now();
        if (now - lastPendingCheckMs < 1000) return lastPendingCached;
        lastPendingCheckMs = now;
        try { lastPendingCached = listPendingApprovals(dataDir, runId).length > 0; }
        catch { lastPendingCached = false; }
        return lastPendingCached;
      };
      const timeoutChild = () => {
        if (cancelled || timedOut || child.exitCode !== null || child.signalCode !== null) return;
        if (awaitingApproval() || runApprovalsPending()) return touchActivity();
        timedOut = true;
        timeoutElapsedMs = Math.max(timeoutMs, Date.now() - lastActivityMs);
        killProcessTree(child.pid);
      };
      let timeoutTimer: NodeJS.Timeout | undefined;
      const armIdleTimer = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (timeoutMs > 0) {
          timeoutTimer = setTimeout(timeoutChild, timeoutMs);
          timeoutTimer.unref();
        }
      };
      const touchActivity = () => {
        if (settled) return;
        lastActivityMs = Date.now();
        if (!cancelled && !timedOut) armIdleTimer();
      };
      armIdleTimer();
      const cancelWatcher = setInterval(() => {
        if (isRunCancelled(dataDir, recorder.runId)) cancelChild();
        else if (awaitingApproval() || runApprovalsPending()) touchActivity();
        else if (timeoutMs > 0 && Date.now() - lastActivityMs >= timeoutMs) timeoutChild();
      }, 250);
      cancelWatcher.unref();

      const stopWatching = () => {
        approvalDeadlines.clear();
        approvalKeepaliveUntil = 0;
        options.signal?.removeEventListener('abort', cancelChild);
        clearInterval(cancelWatcher);
        if (timeoutTimer) clearTimeout(timeoutTimer);
      };
      drainAfterExit(child, () => {
        stopWatching();
        if (prepared.browserEnabled && process.platform !== 'win32' && !cancelled && !timedOut) {
          killProcessTree(child.pid);
        }
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.length > 0) touchActivity();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (chunk.length > 0) touchActivity();
      });

      const rlOut = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      const rlErr = createInterface({ input: child.stderr!, crlfDelay: Infinity });

      function emitStreamEvent(ev: StreamEvent) {
        const text = ev.text || '';
        if (req.return_all_messages && ev.kind === 'message' && text) allMessages.push(text);
        const eventBrowserSessionId = ev.browser_session_id ?? (ev.tool?.startsWith('mcp__chrome__') ? browserSessionId : undefined);
        recorder.emitEvent({
          kind: ev.kind,
          title: redact(ev.title || ''),
          text: ev.kind === 'command_output' && text.length > 8000 ? text.slice(0, 8000) + '\n... [truncated]' : text,
          command: redact(ev.command || ''),
          images: ev.images?.map(image => ({
            ...image, path: redact(image.path), name: image.name && redact(image.name),
          })),
          tool: ev.tool && redact(ev.tool),
          agent_id: ev.agent_id && redact(ev.agent_id),
          parent_agent_id: ev.parent_agent_id && redact(ev.parent_agent_id),
          agent_title: ev.agent_title && redact(ev.agent_title),
          browser_session_id: eventBrowserSessionId && redact(eventBrowserSessionId),
          approval_id: ev.approval_id && redact(ev.approval_id),
          exit_code: ev.exit_code ?? null,
          duration_ms: ev.duration_ms ?? 0,
          raw_type: redact(ev.raw_type ?? ev.kind),
          is_final_message: ev.is_final_message,
        });
      }

      rlOut.on('line', (rawLine) => {
        if (rawLine.trim()) touchActivity();
        const parsed = adapter.parseStreamLine(rawLine, streamState, prepared.isolatedHomeDir);
        if (parsed.completed) completedTurn = true;
        if (parsed.sessionId) {
          try { confirmSession(redact(parsed.sessionId)); }
          catch (err) { spawnErr = (err as Error).message; killProcessTree(child.pid); }
        }
        if (parsed.usage) recorder.addUsage(parsed.usage);
        if (parsed.finalOutput !== undefined) explicitFinalOutput = parsed.finalOutput;
        for (const msg of parsed.finalMessages) {
          finalMessages.push(msg);
        }
        for (const errText of parsed.errors) {
          errors.push(redact(errText));
        }
        for (const ev of parsed.events) {
          if (setup.approvalPolicy === 'ask' && ev.approval_id) {
            if (ev.kind === 'approval_requested') {
              const deadline = Date.now() + approvalTimeoutMs(prepared.env) + 15000;
              approvalDeadlines.set(ev.approval_id, deadline);
              approvalKeepaliveUntil = Math.max(approvalKeepaliveUntil, deadline);
              touchActivity();
            } else if (ev.kind === 'approval_decided') {
              approvalDeadlines.delete(ev.approval_id);
              approvalKeepaliveUntil = 0;
              for (const deadline of approvalDeadlines.values()) {
                approvalKeepaliveUntil = Math.max(approvalKeepaliveUntil, deadline);
              }
            }
          }
          if (setup.reportedSandbox !== 'read-only' &&
            (ev.kind === 'command' || ev.kind === 'command_output' || ev.raw_type === 'item.completed:file_change')) {
            hadAttemptSideEffects = true;
          }
          const { flushed, event } = deltaRedactor.push(ev);
          for (const prior of flushed) emitStreamEvent(prior);
          if (ev.advance_phase) {
            recorder.advancePhase();
          }
          if (event) emitStreamEvent(event);
          if (ev.kind === 'command_output' && ev.tool === 'wait_agent' && /"timedOut"\s*:\s*true/i.test(ev.text || '')) {
            consecutiveWaitTimeouts += 1;
            waitTimeoutAccumMs += ev.duration_ms || 0;
            if (!deadlockError && consecutiveWaitTimeouts >= maxWaitTimeouts && waitTimeoutAccumMs >= maxWaitMs) {
              deadlockError = `Subagent wait_agent deadlock detected (${consecutiveWaitTimeouts} consecutive timeouts over ${Math.round(waitTimeoutAccumMs / 1000)}s). Re-run with subagent: false.`;
              emitStreamEvent({ kind: 'error', title: 'Error', text: deadlockError, raw_type: 'wait_agent_deadlock' });
              killProcessTree(child.pid);
            }
          } else if (ev.raw_type === 'subagent_end' || ev.kind === 'message'
            || (ev.kind === 'command_output' && ev.exit_code === 0)) {
            consecutiveWaitTimeouts = 0;
            waitTimeoutAccumMs = 0;
          }
        }
        if (parsed.completed || parsed.finalOutput !== undefined) {
          deltaRedactor.discardCompleted('');
        }
      });

      rlErr.on('line', (rawLine) => {
        const safeLine = redact(rawLine).trim();
        if (safeLine) {
          touchActivity();
          stderrLines.push(safeLine);
          if (stderrLines.length > 8) stderrLines.shift();
        }
      });

      const finishChild = (code: number | null) => {
        if (settled) return;
        settled = true;
        stopWatching();
        rlOut.close();
        if (completedTurn || explicitFinalOutput !== undefined) deltaRedactor.discardCompleted('');
        for (const pendingEvent of deltaRedactor.flush()) emitStreamEvent(pendingEvent);
        rlErr.close();
        exitCode = code;
        resolveChild();
      };
      child.once('error', (err) => {
        if (settled) return;
        spawnErr = err.message;
        finishChild(null);
      });
      child.once('close', finishChild);
      child.stdin?.on('error', () => {
        // ignore EPIPE if child fails fast
      });
      child.stdin?.end(stdinText, 'utf8');
    });

    if (!timedOut && (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId))) {
      cancelled = true;
    }

    const combinedMessages = explicitFinalOutput ?? finalMessages.join('\n\n');
    const combinedErrors = Array.from(new Set([...errors, ...stderrLines].filter(Boolean)))
      .join('\n');

    let status: RunStatus = 'completed';
    let success = true;
    let errorMsg = '';

    if (spawnErr) {
      status = 'error';
      success = false;
      errorMsg = spawnErr;
    } else if (cancelled) {
      status = 'cancelled';
      success = false;
      errorMsg = 'Run cancelled by user.';
    } else if (timedOut) {
      status = 'timeout';
      success = false;
      errorMsg = timeoutElapsedMs - setup.effectiveTimeout * 1000 >= 2000
        ? `Execution timed out after no output (configured idle limit ${setup.effectiveTimeout}s, idle ${Math.round(timeoutElapsedMs / 1000)}s before termination was requested).`
        : `Execution timed out after ${setup.effectiveTimeout}s without output.`;
    } else if (deadlockError) {
      status = 'error';
      success = false;
      errorMsg = deadlockError;
    } else if (exitCode !== 0 || errors.length > 0) {
      status = 'error';
      success = false;
      errorMsg = combinedErrors || `${setup.backend} exited with code ${exitCode}`;
    } else if (!combinedMessages && !completedTurn) {
      status = 'error';
      success = false;
      errorMsg = combinedErrors || `${setup.backend} exited without a response or a completed turn.`;
    }

    if (completedTurn || success) confirmSession(resolvedSessionId);
    return { status, success, errorMsg, timedOut, cancelled, resolvedSessionId, hadAttemptSideEffects, combinedMessages, allMessages, redact };
  }

  const triedMembers = new Set<string>();
  const poolEffort = setup.effectiveEffort;
  function selectPoolMember(poolId: string) {
    const selected = acquireDshPoolMember(dataDir, poolId, {
      runId: recorder.runId, pid: process.pid, sessionId: effectiveSessionId, excludeMemberIds: triedMembers,
      env: setup.env,
      supportsModel: req.image?.length ? (gatewayId, model) => isDshImageModel(dataDir, gatewayId, model) : undefined,
    });
    if (!selected.member) return false;
    holdsPoolLease = true;
    const { member, gateway } = selected;
    setup.gateway = gateway;
    setup.effectiveModel = member.model;
    setup.effectiveEffort = clampDshEffort(member.model, poolEffort, resolveDshModelEfforts(dataDir)) as ReasoningEffort;
    if (selected.stickyExhausted || triedMembers.size) {
      if (cleanedSession) recorder.accountRouting.previous_session_id = cleanedSession;
      recorder.accountRouting.account_switched = true;
      effectiveSessionId = '';
      recorder.parentSessionId = '';
      recorder.isContinuation = false;
    }
    triedMembers.add(member.id);
    recorder.accountRouting.dsh_pool_member_id = member.id;
    recorder.gatewayId = gateway.id;
    recorder.protocol = gateway.protocol;
    recorder.model = member.model;
    recorder.reasoningEffort = setup.effectiveEffort;
    if (!recorder.started) recorder.start({
      ...startParams, gatewayId: gateway.id, protocol: gateway.protocol, model: member.model,
      reasoningEffort: setup.effectiveEffort, parentSessionId: effectiveSessionId, isContinuation: Boolean(effectiveSessionId),
    });
    dshExposedModels = exposedGatewayModels(gateway, readGatewayModelsCache(dataDir));
    validateDshModel();
    return true;
  }

  const execPromise = (async (): Promise<ExecutionResult> => {
    if (pool && !selectPoolMember(pool.id)) return makeFailure('No healthy members in DSH pool: ' + pool.id);
    if (!pool && setup.backend === 'dsh') {
      acquireDirectDshLease(dataDir, runId, setup.gateway.id, setup.effectiveModel);
      holdsPoolLease = true;
    }
    if (setup.browserEnabled && !env.AGY_HUB_BROWSER_URL?.trim()) {
      bridge = await acquireSidecarBrowserBridge(dataDir, runId, browserSessionId, req.browser_source_run_id, setup.reportedSandbox);
      if (bridge) {
        browserSessionId = bridge.sessionId;
        setup.env = { ...env, AGY_HUB_BROWSER_URL: bridge.browserUrl, AGY_HUB_BROWSER_SESSION_ID: browserSessionId };
      }
    }
    launch = await prepareLaunch();
    const gitBefore = setup.reportedSandbox === 'read-only' ? null : await captureGitSnapshot(cdStr);
    if (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId)) {
      await releaseRunResources();
      return cancelledFailure();
    }
    const triedAccountIds = new Set<string>();
    const maxAttempts = Math.max(1, enabledCount);
    let outcome = await runAttempt();
    let backoffRetries = 0;
    while (setup.backend === 'dsh' && outcome.status === 'error' && !outcome.hadAttemptSideEffects) {
      registerActiveMarker(dataDir, runId, null, recorder.startedAt, recorder.accountRouting);
      if (outcome.cancelled || options.signal?.aborted || isRunCancelled(dataDir, runId)) return cancelledFailure();
      const reason = outcome.errorMsg;
      if (/Subagent wait_agent deadlock detected/i.test(reason)) break;
      const failure = classifyDshFailure(reason);
      if (!failure) break;
      let switched = false;
      if (pool) {
        const failed = recorder.accountRouting.dsh_pool_member_id!;
        const target = { gateway_id: setup.gateway.id, model: setup.effectiveModel };
        if (failure === 'auth') {
          const failedGateway = updateGatewayRuntimeHealth(dataDir, setup.gateway.id, {
            auth_invalid_at: new Date().toISOString(), auth_invalid_reason: reason.slice(0, 200),
          }, setup.gateway);
          if (pool.is_explicit && failedGateway) {
            markDshPoolMemberAuthInvalid(dataDir, pool.id, failed, reason.slice(0, 200), { ...target, secret_ref: setup.gateway.secret_ref });
          }
        } else {
          const until = failure === 'quota' ? parseQuotaResetMs(reason) : Date.now() + 60_000;
          updateGatewayRuntimeHealth(dataDir, setup.gateway.id, { cooldown_until: until, cooldown_reason: reason.slice(0, 200) }, setup.gateway);
          setup.gateway.cooldown_until = until;
          if (pool.is_explicit) markDshPoolMemberCooldown(dataDir, pool.id, failed, until, reason.slice(0, 200), target);
        }
        // Acquire replaces this run's lease only when an untried member is available.
        switched = selectPoolMember(pool.id);
        if (switched) recorder.emitEvent({ kind: 'reconnect', title: 'Switching DSH pool member',
          text: failed + ' → ' + recorder.accountRouting.dsh_pool_member_id });
      }
      if (!switched) {
        if (failure !== 'transient' || backoffRetries >= DSH_MAX_BACKOFF_RETRIES) break;
        const waitMs = Math.min(dshRetryMaxDelayMs(env), dshRetryBaseMs(env) * 2 ** backoffRetries);
        backoffRetries++;
        recorder.emitEvent({ kind: 'reconnect', title: `Retrying DSH request (${backoffRetries}/${DSH_MAX_BACKOFF_RETRIES})...` });
        const deadline = performance.now() + waitMs;
        for (let remaining = waitMs; remaining > 0; remaining = deadline - performance.now()) {
          if (isRunCancelled(dataDir, runId)) return cancelledFailure();
          await delay(Math.min(remaining, 250), undefined, { signal: options.signal });
        }
      }
      if (options.signal?.aborted || isRunCancelled(dataDir, runId)) return cancelledFailure();
      if (launch.prepared.patchFilePath) removeRunFile(launch.prepared.patchFilePath);
      launch = await prepareLaunch();
      if (options.signal?.aborted || isRunCancelled(dataDir, runId)) return cancelledFailure();
      outcome = await runAttempt();
    }
    let poolReset: number | null = null;
    let stoppedAfterSideEffects: 'quota' | 'auth' | undefined;
    while (currentAccount && outcome.status === 'error') {
      registerActiveMarker(dataDir, runId, null, recorder.startedAt, recorder.accountRouting);
      const reason = outcome.errorMsg;
      const authInvalid = isCodexOAuthError(reason);
      if (authInvalid) {
        markCodexAccountAuthInvalid(dataDir, currentAccount.id, reason, currentAccount.auth_generation ?? 0);
      } else if (QUOTA_ERROR_RE.test(reason)) {
        markCodexAccountCooldown(dataDir, currentAccount.id, parseQuotaResetMs(reason), reason.slice(0, 200));
        poolReset = syncPoolQuotaGuard(dataDir, pluginRoot, Date.now(), 'mcp')?.resets_at ?? null;
      } else {
        break;
      }
      if (outcome.hadAttemptSideEffects) {
        stoppedAfterSideEffects = authInvalid ? 'auth' : 'quota';
        break;
      }
      if (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId)) {
        await releaseRunResources();
        return cancelledFailure();
      }
      triedAccountIds.add(currentAccount.id);
      if (triedAccountIds.size >= maxAttempts) break;
      const next = selectCodexAccount(dataDir, { excludeIds: triedAccountIds });
      if (!next.account) break;
      poolReset = null;
      recorder.accountRouting.account_switched = true;
      if (cleanedSession) recorder.accountRouting.previous_session_id = cleanedSession;
      effectiveSessionId = '';
      recorder.parentSessionId = '';
      recorder.isContinuation = false;
      recorder.emitEvent({
        kind: 'reconnect', title: 'Switching Codex account',
        text: 'Codex account ' + (currentAccount.label || currentAccount.id)
          + (authInvalid ? ' failed authentication' : ' hit quota limit') + ', switching to '
          + (next.account.label || next.account.id) + '...',
      });
      currentAccount = next.account;
      recorder.accountRouting.codex_account_id = currentAccount.id;
      if (launch.prepared.patchFilePath) removeRunFile(launch.prepared.patchFilePath);
      launch = await prepareLaunch(next.homeDir);
      if (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId)) {
        await releaseRunResources();
        return cancelledFailure();
      }
      outcome = await runAttempt();
    }
    const { status, success, errorMsg, timedOut, cancelled, resolvedSessionId, combinedMessages, allMessages } = outcome;
    if (success && setup.backend === 'dsh' && (pool || setup.gateway.cooldown_until != null)) {
      updateGatewayRuntimeHealth(dataDir, setup.gateway.id, { cooldown_until: null, cooldown_reason: '' }, setup.gateway);
    }
    if (pool && success && recorder.accountRouting.dsh_pool_member_id) {
      const memberId = recorder.accountRouting.dsh_pool_member_id;
      const target = { gateway_id: setup.gateway.id, model: setup.effectiveModel };
      if (pool.is_explicit) markDshPoolMemberCooldown(dataDir, pool.id, memberId, null, '', target);
      if (resolvedSessionId) bindSessionToDshPoolMember(dataDir, pool.id, resolvedSessionId, memberId, target);
    }
    const quotaExtras = {
      ...(poolReset || stoppedAfterSideEffects === 'quota' ? { quota_exhausted: true } : {}),
      ...(poolReset ? { resets_at: new Date(poolReset).toISOString() } : {}),
    };
    const changedFiles = gitBefore
      ? diffGitSnapshots(gitBefore, await captureGitSnapshot(cdStr), cdStr)
      : [];

    // Auto-engage Codex native quota guard if native-oauth hit usage limit
    if (
      !currentAccount && !success
      && setup.backend === 'codex'
      && setup.gateway.protocol === 'native-oauth'
      && QUOTA_ERROR_RE.test(errorMsg)
    ) {
      const resetsAt = parseQuotaResetMs(errorMsg);
      writeQuotaGuard(dataDir, {
        schema_version: 1,
        paused: true,
        reason: 'quota_exhausted',
        window: 'unknown',
        resets_at: resetsAt,
        paused_at: new Date().toISOString(),
        source: 'mcp',
        policy_applied: false,
      }, pluginRoot);
    }

    const safeAgentMsg = outcome.redact(combinedMessages);
    const safeErrorMsg = outcome.redact(errorMsg);
    const hintInfo = stoppedAfterSideEffects ? {
      retryable: true,
      recovery_hint: (stoppedAfterSideEffects === 'auth' ? 'The account needs to sign in again.' : 'The account was marked in cooldown.')
        + ' Inspect the workspace state before retrying on the next healthy account.',
    } : !success
      ? buildRecoveryHint(safeErrorMsg, {
          status,
          backend: setup.backend,
          sessionId: resolvedSessionId,
          eventsFile: recorder.eventsFile,
          exposedModels: dshExposedModels,
          defaultModel: setup.gateway.default_model || dshExposedModels[0],
        })
      : null;

    const extras: Record<string, unknown> = { ...recorder.accountRouting, ...quotaExtras };
    if (req.return_all_messages) {
      extras.all_messages = allMessages;
    }
    if (setup.overridesApplied.length) {
      extras.overrides_applied = setup.overridesApplied;
    }
    if (hintInfo) {
      extras.retryable = hintInfo.retryable;
      extras.recovery_hint = hintInfo.recovery_hint;
    }
    if (Object.keys(extras).length > 0) {
      writeResultExtras(recorder, extras);
    }
    await releaseRunResources();
    recorder.finish({
      status,
      sessionId: resolvedSessionId,
      changedFiles,
      summary: safeAgentMsg,
      finalOutput: safeAgentMsg,
      error: safeErrorMsg,
    });
    recorder.close();
    cleanupRunMarkers(dataDir, recorder.runId);

    const finalResult: ExecutionResult = {
      ...recorder.accountRouting,
      ...quotaExtras,
      success,
      run_id: recorder.runId,
      status,
      backend: setup.backend,
      gateway_id: setup.gateway.id,
      protocol: setup.gateway.protocol,
      ...(setup.effectiveDshSessionMode ? { dsh_session_mode: setup.effectiveDshSessionMode } : {}),
      ...(setup.responsibility?.id ? { responsibility_id: setup.responsibility.id } : {}),
      SESSION_ID: resolvedSessionId,
      agent_messages: safeAgentMsg,
      changed_files: changedFiles,
      duration_ms: recorder.durationMs,
      error: safeErrorMsg,
      ...(hintInfo ? { retryable: hintInfo.retryable, recovery_hint: hintInfo.recovery_hint } : {}),
      events_file: recorder.eventsFile,
      ...artifactPaths,
      model: setup.effectiveModel,
      reasoning_effort: setup.effectiveEffort,
      mode,
      sandbox: setup.reportedSandbox,
      source: resolvedSource,
      title: recorder.title,
      title_source: recorder.titleSource,
      ...(req.return_all_messages ? { all_messages: extras.all_messages as string[] } : {}),
      ...(setup.overridesApplied.length ? { overrides_applied: setup.overridesApplied } : {}),
      ...(cancelled ? { cancelled: true } : {}),
      ...(timedOut ? { timed_out: true } : {}),
    };

    return finalResult;
  })().catch(async (err: Error) => {
    await releaseRunResources();
    if (options.signal?.aborted || isRunCancelled(dataDir, runId)) return cancelledFailure();
    return makeFailure(err.message);
  }).finally(() => releaseRunResources());

  return applyResponseMode(await execPromise, responseMode);
}

export async function executeRun(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; parentOverrides?: string[] } = {},
): Promise<ExecutionResult> {
  return runProcessExecution(req, { ...options, background: false });
}

export async function startRunBackground(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecutionResult> {
  return runProcessExecution(req, { ...options, background: true });
}

function readLatestActivityLine(eventsPath: string): string {
  try {
    if (!existsSync(eventsPath)) return 'Starting...';
    const raw = readFileSync(eventsPath, 'utf8');
    const lines = raw.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]) as Record<string, unknown>;
        if (!obj || typeof obj.kind !== 'string') continue;
        const kind = obj.kind;
        if (kind === 'prompt') continue;
        const detail = String(obj.command || obj.title || obj.text || '').replace(/\s+/g, ' ').trim();
        return detail ? `[${kind}] ${detail.slice(0, 120)}` : `[${kind}]`;
      } catch {
        // ignore partial line
      }
    }
  } catch {
    // ignore
  }
  return 'Running...';
}

export async function waitForRun(
  runId: string,
  waitSeconds = 120,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv; responseMode?: ResponseMode; pollIntervalMs?: number; signal?: AbortSignal } = {},
): Promise<ExecutionResult> {
  options.signal?.throwIfAborted();
  const safeId = assertSafeRunId(runId);
  const dataDir = options.dataDir || resolveDataDir(options.env);
  const clampedWaitMs = Math.max(100, Math.min(1800, Number(waitSeconds) || 120) * 1000);
  const pollMs = Math.max(50, options.pollIntervalMs ?? 100);

  const eventsPath = getRunEventsFilePath(dataDir, safeId);
  const artifactPaths = { events_path: eventsPath, final_output_path: getRunFinalOutputPath(dataDir, safeId) };

  const deadline = Date.now() + clampedWaitMs;
  const activePath = join(getActiveDirPath(dataDir), `${safeId}.json`);
  let timeoutSeconds: number | undefined;

  while (true) {
    // Read the staging record first so its removal cannot race publication to history.
    const pending = readPendingRun(dataDir, safeId);
    let record = readHistoryRuns(dataDir).find((r) => r.run_id === safeId) || pending;
    if (record?.status === 'running') {
      timeoutSeconds ??= loadRuntimeConfig({ dataDir, env: options.env, includeToml: false }).timeout_seconds;
      [record] = applyLiveness([record], dataDir, timeoutSeconds);
    }
    if (record && (record.status === 'completed' || record.status === 'error' || record.status === 'cancelled' || record.status === 'timeout')) {
      const extras = readJsonSafe<{
        all_messages?: string[];
        overrides_applied?: string[];
        retryable?: boolean;
        recovery_hint?: string;
        quota_exhausted?: boolean;
        resets_at?: string;
      }>(
        eventsPath.replace(/\.jsonl$/, '.result.json'),
      );
      // Older receipts stored a generic retry hint for explicit provider policy refusals.
      const savedHint = record.status === 'error' && isProviderPolicyRefusal(record.error) ? undefined : extras;
      const fallbackHint = record.status !== 'completed' && savedHint?.recovery_hint === undefined
        ? buildRecoveryHint(record.error, {
            status: record.status,
            backend: record.backend,
            sessionId: record.session_id,
            eventsFile: record.events_file || `runs/${safeId}.jsonl`,
          })
        : null;
      const resolvedRetryable = savedHint?.retryable ?? fallbackHint?.retryable;
      const resolvedHint = savedHint?.recovery_hint ?? fallbackHint?.recovery_hint;
      const res: ExecutionResult = {
        success: record.status === 'completed',
        run_id: safeId,
        status: record.status,
        backend: record.backend,
        gateway_id: record.gateway_id,
        ...(record.dsh_pool_id ? { dsh_pool_id: record.dsh_pool_id, dsh_pool_member_id: record.dsh_pool_member_id } : {}),
        protocol: record.protocol,
        ...(record.dsh_session_mode ? { dsh_session_mode: record.dsh_session_mode } : {}),
        ...(record.responsibility_id ? { responsibility_id: record.responsibility_id } : {}),
        ...(record.codex_account_id ? { codex_account_id: record.codex_account_id } : {}),
        ...(record.account_switched ? { account_switched: true } : {}),
        ...(record.previous_session_id ? { previous_session_id: record.previous_session_id } : {}),
        SESSION_ID: record.session_id,
        agent_messages: record.summary,
        changed_files: record.changed_files,
        duration_ms: record.duration_ms,
        error: record.error,
        ...(resolvedRetryable !== undefined ? { retryable: resolvedRetryable } : {}),
        ...(resolvedHint ? { recovery_hint: resolvedHint } : {}),
        ...(extras?.quota_exhausted ? { quota_exhausted: true, resets_at: extras.resets_at } : {}),
        events_file: record.events_file || `runs/${safeId}.jsonl`,
        events_path: eventsPath,
        final_output_path: ensureRunFinalOutput(dataDir, record),
        model: record.model,
        reasoning_effort: record.reasoning_effort,
        mode: record.mode,
        sandbox: record.sandbox,
        source: record.source,
        title: record.title,
        title_source: record.title_source,
        ...(extras?.all_messages ? { all_messages: extras.all_messages } : {}),
        ...(extras?.overrides_applied ? { overrides_applied: extras.overrides_applied } : {}),
        ...(record.status === 'cancelled' ? { cancelled: true } : {}),
        ...(record.status === 'timeout' ? { timed_out: true } : {}),
      };
      return applyResponseMode(res, options.responseMode ?? record.response_mode ?? 'summary');
    }

    // The worker may be deleting its active marker just as it publishes a terminal receipt.
    const deadlineReached = Date.now() >= deadline;
    const active = !record || deadlineReached
      ? readJsonSafe<RunStreamRecorder['accountRouting'] & { started_at?: string }>(activePath) : null;
    if (!active && !record) {
      return {
        success: false,
        run_id: safeId,
        status: 'not_found',
        error: `Run not found: ${safeId}`,
      };
    }

    if (deadlineReached) {
      const startedMs = Date.parse(active?.started_at || record?.timestamp || '') || Date.now();
      const routing = active?.codex_account_id || active?.dsh_pool_member_id ? active : record;
      return {
        success: true,
        run_id: safeId,
        status: 'running',
        ...(routing?.dsh_pool_id ? { dsh_pool_id: routing.dsh_pool_id, dsh_pool_member_id: routing.dsh_pool_member_id } : {}),
        ...(routing?.codex_account_id ? { codex_account_id: routing.codex_account_id } : {}),
        ...(routing?.account_switched ? { account_switched: true } : {}),
        ...(routing?.previous_session_id ? { previous_session_id: routing.previous_session_id } : {}),
        elapsed_ms: Math.max(0, Date.now() - startedMs),
        latest_activity: readLatestActivityLine(eventsPath),
        events_file: `runs/${safeId}.jsonl`,
        ...artifactPaths,
      };
    }

    await delay(Math.min(pollMs, Math.max(0, deadline - Date.now())), undefined, { signal: options.signal });
  }
}

export async function cancelRun(
  dataDir: string,
  runId: string,
  killRunner?: (cmd: string, args: string[], opts: { timeoutMs: number }) => Promise<void> | void,
): Promise<{ ok: boolean; cancelled?: boolean; error?: string; message?: string }> {
  let safeId: string;
  try {
    safeId = assertSafeRunId(runId);
  } catch (err) {
    return { ok: false, error: 'invalid_run_id', message: (err as Error).message };
  }
  const activePath = join(getActiveDirPath(dataDir), `${safeId}.json`);
  const activeExists = existsSync(activePath);
  const activeMarker = readJsonSafe<{ pid?: number | null; retry_backoff?: boolean }>(activePath);
  const pendingMarker = readJsonSafe<{ status?: string }>(join(getPendingDirPath(dataDir), `${safeId}.json`));
  const pid = activeMarker?.pid;
  const inBackoff = activeMarker?.retry_backoff === true && pid === null;

  if (activeExists && !inBackoff && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) {
    return { ok: false, error: 'invalid_pid', message: 'Invalid active process id.' };
  }

  if (!pid && !inBackoff && pendingMarker?.status !== 'running') {
    return { ok: false, error: 'not_running', message: 'Run is not currently active.' };
  }

  atomicWriteText(join(getActiveDirPath(dataDir), `${safeId}.cancel`), new Date().toISOString());
  if (pid && Number.isSafeInteger(pid)) {
    if (killRunner && process.platform === 'win32') {
      await killRunner('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 5000 });
    } else {
      killProcessTree(pid);
    }
  }
  return { ok: true, cancelled: true };
}
