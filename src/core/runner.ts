import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createAdapterStreamState, getBackendAdapter } from '../backends/index.js';
import { ALLOWED_DSH_SESSION_MODES, loadRuntimeConfig } from './config.js';
import { atomicWriteJson, atomicWriteText, readJsonSafe } from './fs-atomic.js';
import { redactSecrets, resolveGatewaySecret, resolveRoute } from './gateways.js';
import { captureGitSnapshot, diffGitSnapshots } from './git.js';
import {
  applyLiveness,
  ensureRunFinalOutput,
  makeRunId,
  readHistoryRuns,
  readPendingRun,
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
import { readQuotaGuard, writeQuotaGuard } from './quota-guard.js';
import { findResponsibilityRule, loadResponsibilities } from './responsibilities.js';
import { buildBackendSpawnSpec, buildModernCliEnv, installOrUpgradeBackend, resolveBackendBinary } from './runtimes.js';
import { drainAfterExit, killProcessTree } from './subprocess.js';
import { buildWaitCommand } from './wait-command.js';
import type {
  BackendId,
  DshSessionMode,
  GatewayProtocol,
  ReasoningEffort,
  ResponseMode,
  ResponsibilityConfig,
  RunStatus,
  SandboxMode,
} from './types.js';

export const SUMMARY_MAX_CHARS = 1500;
const QUOTA_ERROR_RE = /\b(?:usage\s+limit|rate\s+limit\s+reached|quota\s+exceeded)\b/i;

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
  model?: string;
  reasoning_effort?: ReasoningEffort | null;
  timeout_seconds?: number | null;
  yolo?: boolean;
  source?: string;
  conversation_id?: string;
  title?: string;
  run_id?: string;
}

export interface ExecutionResult {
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

interface AsyncRunState {
  responseMode: ResponseMode;
  promise: Promise<ExecutionResult>;
  result: ExecutionResult | null;
  recorder: RunStreamRecorder;
}

const MAX_FINISHED_ASYNC_RUNS = 64;
const activeAsyncRuns = new Map<string, AsyncRunState>();
const finishedAsyncQueue: string[] = [];

/** Return true if any background async run in this process has not finished yet. */
export function hasActiveAsyncRuns(): boolean {
  for (const entry of activeAsyncRuns.values()) {
    if (!entry.result) return true;
  }
  return false;
}

function trackFinishedAsyncRun(runId: string): void {
  finishedAsyncQueue.push(runId);
  while (finishedAsyncQueue.length > MAX_FINISHED_ASYNC_RUNS) {
    const oldest = finishedAsyncQueue.shift();
    if (oldest) activeAsyncRuns.delete(oldest);
  }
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
  const match = /\btry\s+again\s+at\s+([0-9T:+-]+(?:\s*UTC)?)/i.exec(message);
  if (match && match[1]) {
    const parsed = Date.parse(match[1].replace(' UTC', '+00:00'));
    if (Number.isFinite(parsed) && parsed > nowMs) return parsed;
  }
  return nowMs + 3_600_000;
}

function isRunCancelled(dataDir: string, runId: string): boolean {
  return existsSync(join(getActiveDirPath(dataDir), `${runId}.cancel`));
}

function registerActiveMarker(dataDir: string, runId: string, pid: number, startedAt: string): string {
  const activeDir = getActiveDirPath(dataDir);
  mkdirSync(activeDir, { recursive: true });
  const markerPath = join(activeDir, `${runId}.json`);
  atomicWriteJson(markerPath, { run_id: runId, pid, owner_pid: process.pid, started_at: startedAt });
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
    .filter((r) => r.enabled && r.owner === 'subagent' && r.backend === backend && Boolean(r.reasoning_effort))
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
  const respConfig = loadResponsibilities(dataDir);
  const responsibility = req.responsibility_id
    ? findResponsibilityRule(respConfig, req.responsibility_id)
    : undefined;

  const availableBackends = new Set<BackendId>();
  if (resolveBackendBinary('codex', { dataDir, pluginRoot, env }).found) availableBackends.add('codex');
  if (resolveBackendBinary('dsh', { dataDir, pluginRoot, env }).found) availableBackends.add('dsh');

  const hasExplicitTarget = Boolean((req.backend && req.backend !== 'auto') || req.gateway || req.model);
  const usagePriority = respConfig.usage_priority || 'matrix';
  let prioritizedBackend: string | undefined = req.backend;
  let effectiveResponsibility = responsibility;
  if (!hasExplicitTarget) {
    if (
      usagePriority === 'codex'
      && availableBackends.has('codex')
      && config.engine_enabled?.codex !== false
    ) {
      prioritizedBackend = 'codex';
      if (effectiveResponsibility && effectiveResponsibility.backend === 'dsh') {
        effectiveResponsibility = { ...effectiveResponsibility, backend: 'codex', gateway_id: '', model: '' };
      }
    } else if (
      usagePriority === 'dsh'
      && availableBackends.has('dsh')
      && config.engine_enabled?.dsh !== false
    ) {
      prioritizedBackend = 'dsh';
      if (effectiveResponsibility && effectiveResponsibility.backend === 'codex') {
        effectiveResponsibility = { ...effectiveResponsibility, backend: 'dsh', gateway_id: '', model: '' };
      }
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
  const effectiveModel = pinnedRuleModel || requestedModel || route.gateway.default_model || config.default_model;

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
  const effectiveEffort: ReasoningEffort =
    roleEffort
    || (modelParam?.override_caller && modelEffort)
    || callEffort
    || modelEffort
    || inferredEffort
    || '';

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

  return {
    env,
    dataDir,
    pluginRoot,
    config,
    responsibility,
    backend: route.backend,
    gateway: route.gateway,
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
      recovery_hint: `Retry using an exposed model${exposedHint ? ` (${exposedHint})` : ''}${defaultHint}, or call delegate_doctor to inspect available models.`,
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
      recovery_hint: 'Call delegate_doctor to inspect ready engines/gateways or fix configuration in Agy Hub -> Engines before retrying.',
    };
  }
  return {
    retryable: true,
    recovery_hint: `Report the error and diagnose its cause on the selected engine before retrying${resumeSuffix}.`,
  };
}

async function prepareBackendProcess(req: ExecuteRequest, setup: ReturnType<typeof prepareRunSetup>) {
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

  const adapter = getBackendAdapter(setup.backend);
  const baseEnv = buildModernCliEnv(env, pluginRoot);
  const prepared = adapter.prepareIsolation({
    dataDir,
    gateway: setup.gateway,
    secret,
    model: setup.effectiveModel,
    sandbox: setup.reportedSandbox,
    reasoningEffort: setup.effectiveEffort,
    dshSessionMode: setup.effectiveDshSessionMode,
    baseEnv,
  });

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
      image: req.image || [],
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
}

async function runProcessExecution(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv; background?: boolean; signal?: AbortSignal } = {},
): Promise<ExecutionResult> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const responseMode: ResponseMode = req.response_mode === 'full' ? 'full' : 'summary';

  const runId = req.run_id ? assertSafeRunId(req.run_id) : makeRunId();
  const recorder = new RunStreamRecorder({ dataDir, runId });
  const artifactPaths = { events_path: recorder.eventsPath, final_output_path: getRunFinalOutputPath(dataDir, runId) };
  if (req.run_id) {
    recorder.openEvents(true);
  }

  const mode = process.platform === 'win32' ? 'windows' : 'posix';
  const resolvedSource = resolveCallSource(req.source, req.prompt);
  const conversationId = String(req.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const cleanedSession = String(req.session_id || '').trim();
  const cdStr = String(req.cd || '').trim();

  let setup: ReturnType<typeof prepareRunSetup>;
  try {
    setup = prepareRunSetup(req, { dataDir, pluginRoot, env });
  } catch (err) {
    const errMsg = redactSecrets((err as Error).message, dataDir);
    recorder.start({
      responseMode,
      prompt: req.prompt,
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
    recorder.finish({ status: 'error', sessionId: cleanedSession, error: errMsg });
    recorder.close();
    cleanupRunMarkers(dataDir, recorder.runId);
    const hintInfo = buildRecoveryHint(errMsg, {
      status: 'error',
      backend: req.backend === 'dsh' ? 'dsh' : 'codex',
      sessionId: cleanedSession,
      eventsFile: recorder.eventsFile,
    });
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

  recorder.start({
    responseMode,
    prompt: req.prompt,
    cd: cdStr,
    source: resolvedSource,
    backend: setup.backend,
    gatewayId: setup.gateway.id,
    protocol: setup.gateway.protocol,
    dshSessionMode: setup.effectiveDshSessionMode,
    responsibilityId: setup.responsibility?.id || req.responsibility_id,
    mode,
    model: setup.effectiveModel,
    reasoningEffort: setup.effectiveEffort,
    sandbox: setup.reportedSandbox,
    parentSessionId: cleanedSession,
    isContinuation: Boolean(cleanedSession),
    conversationId,
    title: req.title,
  });

  const dshExposedModels = setup.backend === 'dsh' && setup.gateway.protocol !== 'native-oauth'
    ? [...new Set(
        [...(setup.gateway.models || []), setup.gateway.default_model || '']
          .map((s) => String(s || '').trim())
          .filter(Boolean),
      )]
    : [];

  const makeFailure = (
    error: string,
    status: RunStatus = 'error',
    extra: Partial<ExecutionResult> = {},
  ): ExecutionResult => {
    const safeError = redactSecrets(error, dataDir);
    const hintInfo = buildRecoveryHint(safeError, {
      status,
      backend: setup.backend,
      sessionId: extra.SESSION_ID || cleanedSession,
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
    writeResultExtras(recorder, earlyExtras);
    recorder.finish({
      status,
      sessionId: extra.SESSION_ID || cleanedSession,
      changedFiles: extra.changed_files || [],
      summary: extra.agent_messages || '',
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
      ...extra,
    };
  };

  if (!String(req.prompt || '').trim()) {
    return makeFailure('`PROMPT` must be a non-empty task description.');
  }
  if (!cdStr) {
    return makeFailure('`cd` must be a non-empty directory path.');
  }
  if (!existsSync(cdStr) || !statSync(cdStr).isDirectory()) {
    return makeFailure(`Workspace directory does not exist or is not a directory: ${cdStr}`);
  }

  if (setup.backend === 'codex' && setup.gateway.protocol === 'native-oauth') {
    const guard = readQuotaGuard(dataDir);
    if (guard) {
      const resetIso = new Date(guard.resets_at).toISOString();
      const local = new Date(guard.resets_at).toLocaleString();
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

  if (setup.backend === 'dsh' && setup.gateway.protocol !== 'native-oauth') {
    if (dshExposedModels.length > 0 && setup.effectiveModel && !dshExposedModels.includes(setup.effectiveModel)) {
      const defaultHint = setup.gateway.default_model || dshExposedModels[0];
      return makeFailure(
        `Model "${setup.effectiveModel}" is not exposed on DSH gateway "${setup.gateway.name}" (${setup.gateway.id}). Exposed models: ${dshExposedModels.join(', ')} (or omit \`model\` to use default "${defaultHint}").`,
      );
    }
  }

  const cancelledFailure = () => makeFailure('Run cancelled by user.', 'cancelled', { cancelled: true });
  if (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId)) return cancelledFailure();
  let launch: Awaited<ReturnType<typeof prepareBackendProcess>>;
  try {
    launch = await prepareBackendProcess(req, setup);
  } catch (err) {
    return makeFailure((err as Error).message);
  }
  const { adapter, prepared, stdinText, spec } = launch;

  const execPromise = (async (): Promise<ExecutionResult> => {
    const gitBefore = setup.reportedSandbox === 'read-only' ? null : await captureGitSnapshot(cdStr);
    if (options.signal?.aborted || isRunCancelled(dataDir, recorder.runId)) return cancelledFailure();
    let timedOut = false;
    let cancelled = false;
    let timeoutElapsedMs = 0;
    let spawnErr = '';
    let exitCode: number | null = null;
    let resolvedSessionId = cleanedSession;
    let completedTurn = false;
    const allMessages: string[] = [];
    const finalMessages: string[] = [];
    let explicitFinalOutput: string | undefined;
    const errors: string[] = [];
    const stderrLines: string[] = [];
    const streamState = createAdapterStreamState();

    await new Promise<void>((resolveChild) => {
      let child;
      try {
        child = spawn(spec.command, spec.args, {
          cwd: cdStr,
          env: spec.env,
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
          registerActiveMarker(dataDir, recorder.runId, child.pid, recorder.startedAt);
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
      let lastActivityMs = Date.now();
      const timeoutMs = setup.effectiveTimeout * 1000;
      const timeoutChild = () => {
        if (cancelled || timedOut || child.exitCode !== null || child.signalCode !== null) return;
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
        lastActivityMs = Date.now();
        if (!cancelled && !timedOut) armIdleTimer();
      };
      armIdleTimer();
      const cancelWatcher = setInterval(() => {
        if (isRunCancelled(dataDir, recorder.runId)) cancelChild();
        else if (timeoutMs > 0 && Date.now() - lastActivityMs >= timeoutMs) timeoutChild();
      }, 250);
      cancelWatcher.unref();

      const stopWatching = () => {
        options.signal?.removeEventListener('abort', cancelChild);
        clearInterval(cancelWatcher);
        if (timeoutTimer) clearTimeout(timeoutTimer);
      };
      drainAfterExit(child, stopWatching);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (chunk.length > 0) touchActivity();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (chunk.length > 0) touchActivity();
      });

      const rlOut = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      const rlErr = createInterface({ input: child.stderr!, crlfDelay: Infinity });

      rlOut.on('line', (rawLine) => {
        if (rawLine.trim()) touchActivity();
        const safeLine = redactSecrets(rawLine, dataDir, prepared.secrets);
        const parsed = adapter.parseStreamLine(safeLine, streamState);
        if (parsed.completed) completedTurn = true;
        if (parsed.sessionId) resolvedSessionId = parsed.sessionId;
        if (parsed.usage) recorder.addUsage(parsed.usage);
        if (parsed.finalOutput !== undefined) explicitFinalOutput = parsed.finalOutput;
        for (const msg of parsed.finalMessages) {
          finalMessages.push(msg);
        }
        for (const errText of parsed.errors) {
          errors.push(errText);
        }
        for (const ev of parsed.events) {
          if (req.return_all_messages && ev.kind === 'message' && ev.text) allMessages.push(ev.text);
          if (ev.advance_phase) {
            recorder.advancePhase();
          }
          recorder.emitEvent({
            kind: ev.kind,
            title: ev.title,
            text: ev.text ? redactSecrets(ev.text, dataDir, prepared.secrets) : '',
            command: ev.command ? redactSecrets(ev.command, dataDir, prepared.secrets) : '',
            exit_code: ev.exit_code ?? null,
            duration_ms: ev.duration_ms ?? 0,
            raw_type: ev.raw_type,
            is_final_message: ev.is_final_message,
          });
        }
      });

      rlErr.on('line', (rawLine) => {
        const safeLine = redactSecrets(rawLine, dataDir, prepared.secrets).trim();
        if (safeLine) {
          touchActivity();
          stderrLines.push(safeLine);
          if (stderrLines.length > 8) stderrLines.shift();
        }
      });

      child.stdin?.on('error', () => {
        // ignore EPIPE if child fails fast
      });
      child.stdin?.end(stdinText, 'utf8');

      child.once('error', (err) => {
        spawnErr = (err as Error).message;
      });

      child.once('close', (code) => {
        stopWatching();
        rlOut.close();
        rlErr.close();
        exitCode = code;
        resolveChild();
      });
    });

    if (!timedOut && isRunCancelled(dataDir, recorder.runId)) {
      cancelled = true;
    }

    const changedFiles = gitBefore
      ? diffGitSnapshots(gitBefore, await captureGitSnapshot(cdStr), cdStr)
      : [];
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
    } else if (exitCode !== 0 || errors.length > 0) {
      status = 'error';
      success = false;
      errorMsg = combinedErrors || `${setup.backend} exited with code ${exitCode}`;
    } else if (!combinedMessages && !completedTurn) {
      status = 'error';
      success = false;
      errorMsg = combinedErrors || `${setup.backend} exited without a response or a completed turn.`;
    }

    // Auto-engage Codex native quota guard if native-oauth hit usage limit
    if (
      !success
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

    const safeAgentMsg = redactSecrets(combinedMessages, dataDir, prepared.secrets);
    const safeErrorMsg = redactSecrets(errorMsg, dataDir, prepared.secrets);
    const hintInfo = !success
      ? buildRecoveryHint(safeErrorMsg, {
          status,
          backend: setup.backend,
          sessionId: resolvedSessionId,
          eventsFile: recorder.eventsFile,
          exposedModels: dshExposedModels,
          defaultModel: setup.gateway.default_model || dshExposedModels[0],
        })
      : null;

    const extras: Record<string, unknown> = {};
    if (req.return_all_messages) {
      extras.all_messages = allMessages.map((m) => redactSecrets(m, dataDir, prepared.secrets));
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
  })().catch((err: Error) => makeFailure(err.message)).finally(() => {
    if (prepared.patchFilePath) removeRunFile(prepared.patchFilePath);
  });

  if (options.background) {
    const state: AsyncRunState = {
      responseMode,
      promise: execPromise,
      result: null,
      recorder,
    };
    activeAsyncRuns.set(recorder.eventsPath, state);
    execPromise.then((res) => {
      state.result = res;
      trackFinishedAsyncRun(recorder.eventsPath);
    }, () => {
      // Persistence itself failed. Waiters on this promise receive that failure.
      activeAsyncRuns.delete(recorder.eventsPath);
    });

    return {
      success: true,
      run_id: recorder.runId,
      status: 'running',
      backend: setup.backend,
      gateway_id: setup.gateway.id,
      protocol: setup.gateway.protocol,
      ...(setup.effectiveDshSessionMode ? { dsh_session_mode: setup.effectiveDshSessionMode } : {}),
      ...(setup.responsibility?.id ? { responsibility_id: setup.responsibility.id } : {}),
      SESSION_ID: cleanedSession,
      events_file: recorder.eventsFile,
      ...artifactPaths,
      model: setup.effectiveModel,
      reasoning_effort: setup.effectiveEffort,
      mode,
      sandbox: setup.reportedSandbox,
      source: resolvedSource,
      title: recorder.title,
      title_source: recorder.titleSource,
      latest_activity: 'Started in background',
    };
  }

  return applyResponseMode(await execPromise, responseMode);
}

export async function executeRun(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<ExecutionResult> {
  return runProcessExecution(req, { ...options, background: false });
}

export async function startRunBackground(
  req: ExecuteRequest,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ExecutionResult> {
  const result = await runProcessExecution(req, { ...options, background: true });
  if (result.status !== 'running') return result;
  const dataDir = options.dataDir || resolveDataDir(options.env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(options.env);
  return { ...result, wait_command: buildWaitCommand(result.run_id, dataDir, pluginRoot) };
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
  const pollMs = Math.max(50, options.pollIntervalMs ?? 250);

  const eventsPath = getRunEventsFilePath(dataDir, safeId);
  const artifactPaths = { events_path: eventsPath, final_output_path: getRunFinalOutputPath(dataDir, safeId) };
  const memState = activeAsyncRuns.get(eventsPath);
  if (memState) {
    const responseMode = options.responseMode ?? memState.responseMode;
    if (memState.result) {
      return applyResponseMode(memState.result, responseMode);
    }
    const timer = new AbortController();
    const stopWaiting = () => timer.abort();
    options.signal?.addEventListener('abort', stopWaiting, { once: true });
    const raced = await Promise.race([
      memState.promise,
      delay(clampedWaitMs, 'timeout' as const, { signal: timer.signal }),
    ]).finally(() => {
      timer.abort();
      options.signal?.removeEventListener('abort', stopWaiting);
    });
    if (raced !== 'timeout') {
      return applyResponseMode(raced, responseMode);
    }
    return {
      success: true,
      run_id: safeId,
      status: 'running',
      elapsed_ms: Math.max(0, Math.round(performance.now() - memState.recorder.startedMono)),
      latest_activity: readLatestActivityLine(memState.recorder.eventsPath),
      events_file: memState.recorder.eventsFile,
      ...artifactPaths,
    };
  }

  const deadline = Date.now() + clampedWaitMs;
  const activePath = join(getActiveDirPath(dataDir), `${safeId}.json`);
  let timeoutSeconds: number | undefined;

  while (true) {
    // Read the staging record first so its removal cannot race publication to history.
    const pending = readPendingRun(dataDir, safeId);
    const active = readJsonSafe<{ started_at?: string }>(activePath);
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
        protocol: record.protocol,
        ...(record.responsibility_id ? { responsibility_id: record.responsibility_id } : {}),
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

    if (!active && !record) {
      return {
        success: false,
        run_id: safeId,
        status: 'not_found',
        error: `Run not found: ${safeId}`,
      };
    }

    if (Date.now() >= deadline) {
      const startedMs = Date.parse(active?.started_at || record?.timestamp || '') || Date.now();
      return {
        success: true,
        run_id: safeId,
        status: 'running',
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
  const activeMarker = readJsonSafe<{ pid?: number }>(activePath);
  const pendingMarker = readJsonSafe<{ status?: string }>(join(getPendingDirPath(dataDir), `${safeId}.json`));
  const pid = activeMarker?.pid;

  if (activeExists && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) {
    return { ok: false, error: 'invalid_pid', message: 'Invalid active process id.' };
  }

  if (!pid && pendingMarker?.status !== 'running') {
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
