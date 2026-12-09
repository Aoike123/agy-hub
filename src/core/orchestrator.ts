import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadRuntimeConfig } from './config.js';
import { applyLiveness, makeRunId, readHistoryRuns, readPendingRun } from './history.js';
import { resolveDataDir, resolvePluginRoot } from './paths.js';
import { checkNestingDepth } from './nesting.js';
import { cancelRun, prepareRunSetup, startRunBackground } from './runner.js';
import { resolveEffectiveScope } from './scopes.js';
import { enqueueSteerMessage, waitForSteerAck } from './steer.js';
import { REASONING_EFFORT_VALUES, type ReasoningEffort, type ResponseMode, SANDBOX_MODES, type SandboxMode } from './types.js';
import { resolveWorkerVerifyDirective } from './verification-policy.js';
import { buildWaveWaitCommand } from './wait-command.js';
import {
  buildWorkerPromptPack, createWave, findWorker, makeWaveId, postAndUpdateWave,
  readBoardPosts, readWave, recordWaveLatest, resolveWaveId, syncWaveFromRuns,
  updateWave, validateWorkerName, type WaveState, type WorkerState, type WorkspacePolicy,
} from './wave-board.js';
import { createWorkerWorktree, mergeWorkerWorktree, removeWorkerWorktree } from './worktree.js';

export interface OrchestratorContext { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv; }

interface NormalizedTask {
  name: string; prompt: string; from?: string[]; responsibility_id?: string;
  backend?: string; gateway?: string; model?: string; reasoning_effort?: ReasoningEffort | null;
  sandbox?: SandboxMode | null; response_mode: ResponseMode; timeout_seconds?: number | null;
  title?: string; return_all_messages: boolean; image: string[];
  browser?: boolean; subagent?: boolean; allowed_paths?: string[]; workspace?: WorkspacePolicy; verify?: string;
}

const VALID_BACKENDS = new Set(['', 'auto', 'codex', 'dsh']);
const VALID_SANDBOXES = new Set<string>(SANDBOX_MODES);
const VALID_EFFORTS = new Set<string>(REASONING_EFFORT_VALUES);
const VALID_WORKSPACES = new Set(['auto', 'inherit', 'worktree']);
const VALID_BOARD_ACTIONS = new Set(['status', 'read', 'post', 'stop', 'merge', 'discard']);

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const errRes = (error_code: string, error: string, opts?: { retryable?: boolean; recovery_hint?: string; extra?: Record<string, unknown> }): Record<string, unknown> => ({
  success: false, status: 'error', error_code, retryable: opts?.retryable ?? false, error,
  ...(opts?.recovery_hint ? { recovery_hint: opts.recovery_hint } : {}), ...opts?.extra,
});

function parseStringList(raw: unknown, field: string): { ok: true; list?: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, list: undefined };
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || !item.trim())) {
    return { ok: false, error: `Invalid arguments: "${field}" must be an array of non-empty strings.` };
  }
  return { ok: true, list: raw.map((item) => item.trim()) };
}

function parseEnum<T extends string>(raw: unknown, allowed: Set<string>, field: string): { ok: true; value?: T } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string' || !allowed.has(raw)) return { ok: false, error: `Invalid arguments: invalid "${field}".` };
  return { ok: true, value: raw as T };
}

function nextAutoName(preferred: string | undefined, usedLower: Set<string>, counter: { n: number }): string {
  if (preferred) {
    const check = validateWorkerName(preferred);
    if (check.ok && !usedLower.has(check.name.toLowerCase())) {
      usedLower.add(check.name.toLowerCase());
      return check.name;
    }
  }
  while (true) {
    const candidate = `worker-${counter.n++}`;
    if (!usedLower.has(candidate)) { usedLower.add(candidate); return candidate; }
  }
}

function parseTaskSpec(
  raw: Record<string, unknown>,
  defaults: {
    response_mode: ResponseMode; timeout_seconds?: number | null; backend?: string; gateway?: string;
    sandbox?: SandboxMode | null; model?: string; reasoning_effort?: ReasoningEffort | null; workspace?: WorkspacePolicy;
  },
  usedLower: Set<string>, counter: { n: number },
): { ok: true; task: NormalizedTask } | { ok: false; error: string } {
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
    return { ok: false, error: 'Invalid arguments: each task requires a non-empty "prompt".' };
  }
  const respId = typeof raw.responsibility_id === 'string' && raw.responsibility_id.trim() ? raw.responsibility_id.trim() : undefined;
  let name: string;
  if (raw.name !== undefined && raw.name !== null && raw.name !== '') {
    const check = validateWorkerName(raw.name, usedLower);
    if (!check.ok) return check;
    usedLower.add(check.name.toLowerCase());
    name = check.name;
  } else {
    name = nextAutoName(respId, usedLower, counter);
  }

  const backend = raw.backend !== undefined ? raw.backend : defaults.backend;
  if (backend !== undefined && (typeof backend !== 'string' || !VALID_BACKENDS.has(backend))) {
    return { ok: false, error: 'Invalid arguments: invalid "backend".' };
  }
  const sandbox = parseEnum<SandboxMode>(raw.sandbox, VALID_SANDBOXES, 'sandbox');
  if (!sandbox.ok) return sandbox;
  let reasoningEffort = defaults.reasoning_effort ?? null;
  if (raw.reasoning_effort !== undefined && raw.reasoning_effort !== null) {
    if (typeof raw.reasoning_effort !== 'string' || !VALID_EFFORTS.has(raw.reasoning_effort)) {
      return { ok: false, error: 'Invalid arguments: invalid "reasoning_effort".' };
    }
    reasoningEffort = raw.reasoning_effort as ReasoningEffort;
  }
  const responseMode = parseEnum<ResponseMode>(raw.response_mode, new Set(['summary', 'full']), 'response_mode');
  if (!responseMode.ok) return responseMode;
  let timeoutSeconds = defaults.timeout_seconds ?? null;
  if (raw.timeout_seconds !== undefined && raw.timeout_seconds !== null) {
    const ts = raw.timeout_seconds;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || (ts !== 0 && (ts < 10 || ts > 3600))) {
      return { ok: false, error: 'Invalid arguments: "timeout_seconds" must be 0 or between 10 and 3600.' };
    }
    timeoutSeconds = ts;
  }
  const image = parseStringList(raw.image, 'image');
  if (!image.ok) return image;
  const from = parseStringList(raw.from, 'from');
  if (!from.ok) return from;
  const allowedPaths = parseStringList(raw.allowed_paths, 'allowed_paths');
  if (!allowedPaths.ok) return allowedPaths;
  const ws = parseEnum<WorkspacePolicy>(raw.workspace, VALID_WORKSPACES, 'workspace');
  if (!ws.ok) return ws;
  for (const flag of ['return_all_messages', 'browser', 'subagent'] as const) {
    if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') return { ok: false, error: `Invalid arguments: "${flag}" must be boolean.` };
  }
  const title = typeof raw.title === 'string' ? Array.from(raw.title.trim().split(/[\r\n]/, 1)[0]).slice(0, 40).join('') : undefined;
  const verify = typeof raw.verify === 'string' && raw.verify.trim() ? raw.verify.trim() : undefined;
  return {
    ok: true,
    task: {
      name, prompt: raw.prompt, from: from.list, responsibility_id: respId,
      backend: typeof backend === 'string' ? backend : undefined,
      gateway: typeof raw.gateway === 'string' ? raw.gateway : defaults.gateway,
      model: typeof raw.model === 'string' ? raw.model : defaults.model,
      reasoning_effort: reasoningEffort, sandbox: sandbox.value ?? defaults.sandbox ?? null,
      response_mode: responseMode.value ?? defaults.response_mode, timeout_seconds: timeoutSeconds,
      title, return_all_messages: raw.return_all_messages === true, image: image.list ?? [],
      ...(raw.browser !== undefined ? { browser: raw.browser as boolean } : {}),
      ...(raw.subagent !== undefined ? { subagent: raw.subagent as boolean } : {}),
      allowed_paths: allowedPaths.list, workspace: ws.value ?? defaults.workspace,
      ...(verify ? { verify } : {}),
    },
  };
}

function isRunActiveLive(dataDir: string, runId: string, timeoutSeconds: number): boolean {
  if (!runId) return false;
  let record = readHistoryRuns(dataDir).find((r) => r.run_id === runId) ?? readPendingRun(dataDir, runId);
  if (!record) return false;
  if (record.status === 'running') [record] = applyLiveness([record], dataDir, timeoutSeconds);
  return record.status === 'running';
}

export async function handleDispatch(args: Record<string, unknown>, ctx: OrchestratorContext = {}): Promise<Record<string, unknown>> {
  const env = ctx.env || process.env;
  const dataDir = ctx.dataDir || resolveDataDir(env);
  const pluginRoot = ctx.pluginRoot || resolvePluginRoot(env);
  const runtimeCfg = loadRuntimeConfig({ dataDir, env, includeToml: false });
  const depthCheck = checkNestingDepth(env, runtimeCfg.max_nesting_depth);
  if (!depthCheck.ok) {
    return errRes('nesting_depth_exceeded', depthCheck.error || 'Subagent nesting depth limit reached.', {
      retryable: false,
      recovery_hint: depthCheck.recovery_hint,
      extra: { depth: depthCheck.depth, max_depth: depthCheck.maxDepth },
    });
  }

  const rawCd = typeof args.cd === 'string' ? args.cd.trim() : '';
  if (!rawCd || !existsSync(rawCd) || !statSync(rawCd).isDirectory()) {
    return errRes('invalid_arguments', 'Invalid arguments: "cd" is required and must be an existing directory.', {
      retryable: true, recovery_hint: 'Pass a valid existing workspace directory path as "cd".',
    });
  }
  const baseCd = resolve(rawCd);
  const hasPrompt = args.prompt !== undefined && args.prompt !== null;
  const hasTasks = args.tasks !== undefined && args.tasks !== null;
  if (hasPrompt === hasTasks) return errRes('invalid_arguments', 'Pass either "prompt" (single task) or "tasks" (batch), not both or neither.', { retryable: true });

  const topWs = parseEnum<WorkspacePolicy>(args.workspace, VALID_WORKSPACES, 'workspace');
  if (!topWs.ok) return errRes('invalid_arguments', topWs.error, { retryable: true });
  const ctxFiles = parseStringList(args.context_files, 'context_files');
  if (!ctxFiles.ok) return errRes('invalid_arguments', ctxFiles.error, { retryable: true });
  const topMode = parseEnum<ResponseMode>(args.response_mode, new Set(['summary', 'full']), 'response_mode');
  if (!topMode.ok) return errRes('invalid_arguments', topMode.error, { retryable: true });
  const topSandbox = parseEnum<SandboxMode>(args.sandbox, VALID_SANDBOXES, 'sandbox');
  if (!topSandbox.ok) return errRes('invalid_arguments', topSandbox.error, { retryable: true });

  const conversationId = typeof args.conversation_id === 'string' ? args.conversation_id.trim() : '';
  const source = typeof args.source === 'string' && args.source.trim() ? args.source.trim() : 'delegate';
  const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim() : undefined;
  const contract = typeof args.contract === 'string' && args.contract.trim() ? args.contract.trim() : undefined;
  const requestedWaveId = typeof args.wave_id === 'string' && args.wave_id.trim() ? args.wave_id.trim() : '';
  const existingWave = requestedWaveId ? readWave(dataDir, requestedWaveId) : null;
  if (requestedWaveId && !existingWave) return errRes('wave_not_found', `Wave "${requestedWaveId}" was not found.`);

  const usedLower = new Set<string>(existingWave ? Object.values(existingWave.workers).map((w) => w.name.toLowerCase()) : []);
  const counter = { n: 1 };
  const defaults = {
    response_mode: topMode.value ?? ('summary' as ResponseMode),
    timeout_seconds: typeof args.timeout_seconds === 'number' ? args.timeout_seconds : null,
    backend: typeof args.backend === 'string' ? args.backend : undefined,
    gateway: typeof args.gateway === 'string' ? args.gateway : undefined,
    sandbox: topSandbox.value ?? null,
    model: typeof args.model === 'string' ? args.model : undefined,
    reasoning_effort: (typeof args.reasoning_effort === 'string' ? args.reasoning_effort : null) as ReasoningEffort | null,
    workspace: topWs.value,
  };

  const rawItems = hasTasks ? (Array.isArray(args.tasks) ? args.tasks : []) : [args];
  if (hasTasks && (!Array.isArray(args.tasks) || rawItems.length < 1 || rawItems.length > 16 || rawItems.some((i) => !isPlainObject(i)))) {
    return errRes('invalid_arguments', 'Invalid arguments: "tasks" must contain 1 to 16 task objects.', { retryable: true });
  }
  const tasks: NormalizedTask[] = [];
  for (const item of rawItems) {
    const parsed = parseTaskSpec(item as Record<string, unknown>, defaults, usedLower, counter);
    if (!parsed.ok) return errRes('invalid_arguments', parsed.error, { retryable: true });
    tasks.push(parsed.task);
  }

  const totalWaveWorkers = (existingWave ? Object.keys(existingWave.workers).length : 0) + tasks.length;
  const isParallelWave = (hasTasks && tasks.length >= 2) || totalWaveWorkers >= 2;

  const setups: ReturnType<typeof prepareRunSetup>[] = [];
  for (const task of tasks) {
    try {
      setups.push(prepareRunSetup({
        prompt: task.prompt, cd: baseCd, backend: task.backend, gateway: task.gateway,
        responsibility_id: task.responsibility_id, sandbox: task.sandbox, model: task.model,
        reasoning_effort: task.reasoning_effort, timeout_seconds: task.timeout_seconds,
        source, conversation_id: conversationId, browser: task.browser, subagent: task.subagent,
        parallel_wave: isParallelWave,
      }, { dataDir, pluginRoot, env }));
    } catch (err) {
      return errRes('dispatch_failed', err instanceof Error ? err.message : String(err));
    }
  }

  const waveId = existingWave ? existingWave.wave_id : makeWaveId();
  const scope = resolveEffectiveScope({ dataDir, conversationId, cd: baseCd });
  const writableCount = setups.filter((s) => s.effectiveSandbox !== 'read-only').length;
  const prepared: Array<{ task: NormalizedTask; worker: WorkerState; runId: string; fallbackReason?: string }> = [];

  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    const setup = setups[i];
    const ruleWs = setup.responsibility?.workspace;
    const effectiveWtPolicy = scope.worktree_policy || 'auto';
    const wantsWorktree = setup.effectiveSandbox !== 'read-only' && (
      task.workspace === 'worktree'
      || (task.workspace === 'auto' && writableCount >= 2)
      || (task.workspace === undefined && (
        ruleWs === 'worktree'
          ? true
          : ruleWs === 'inherit'
            ? false
            : (effectiveWtPolicy === 'always' || (effectiveWtPolicy === 'auto' && writableCount >= 2))
      ))
    );

    let workspace: 'inherit' | 'worktree' = 'inherit';
    let effectiveCd = baseCd;
    let worktree: WorkerState['worktree'];
    let worktreeStatus: WorkerState['worktree_status'] = 'none';
    let fallbackReason: string | undefined;
    if (wantsWorktree) {
      const wt = await createWorkerWorktree({ dataDir, repoCd: baseCd, waveId, workerName: task.name });
      if (wt.ok) { workspace = 'worktree'; effectiveCd = wt.handle.worktree_path; worktree = wt.handle; worktreeStatus = 'active'; }
      else { fallbackReason = wt.fallbackReason; }
    }

    const runId = makeRunId();
    prepared.push({
      task, runId, fallbackReason,
      worker: {
        name: task.name, latest_run_id: runId, run_ids: [runId], session_id: '',
        backend: setup.backend, gateway: setup.gateway.id,
        ...(task.responsibility_id ? { responsibility_id: task.responsibility_id } : {}),
        model: setup.effectiveModel, reasoning_effort: setup.effectiveEffort, sandbox: setup.effectiveSandbox,
        response_mode: task.response_mode, timeout_seconds: task.timeout_seconds ?? null, source,
        ...(task.subagent !== undefined ? { subagent: task.subagent } : {}),
        ...(task.verify ? { verify: task.verify } : {}),
        ...(setup.responsibility?.verify_mode ? { verify_mode: setup.responsibility.verify_mode } : {}),
        workspace, effective_cd: effectiveCd, ...(worktree ? { worktree } : {}), worktree_status: worktreeStatus,
        ...(task.allowed_paths?.length ? { allowed_paths: task.allowed_paths } : {}),
        last_status: 'running',
      },
    });
  }

  let wave: WaveState;
  if (existingWave) {
    wave = updateWave(dataDir, waveId, (cur) => {
      if (goal && !cur.goal) cur.goal = goal;
      if (contract && !cur.contract) cur.contract = contract;
      if (ctxFiles.list?.length && !cur.context_files?.length) cur.context_files = ctxFiles.list;
      for (const item of prepared) cur.workers[item.worker.name] = item.worker;
    });
    recordWaveLatest(dataDir, wave);
  } else {
    wave = createWave(dataDir, {
      wave_id: waveId, conversation_id: conversationId, base_cd: baseCd, goal, contract,
      context_files: ctxFiles.list, workers: Object.fromEntries(prepared.map((p) => [p.worker.name, p.worker])),
    });
    wave = postAndUpdateWave(dataDir, waveId, {
      author: 'host', kind: 'wave_init', text: goal || `Wave started (${tasks.length} worker${tasks.length > 1 ? 's' : ''})`,
    }).wave;
  }

  for (const item of prepared) {
    wave = postAndUpdateWave(dataDir, waveId, { author: 'host', kind: 'brief', to: item.worker.name, run_id: item.runId, text: item.task.prompt }).wave;
  }

  const workerReceipts: Array<Record<string, unknown>> = [];
  let launchedCount = 0;
  for (const { task, worker, runId, fallbackReason } of prepared) {
    const verifyDirective = resolveWorkerVerifyDirective({
      explicitVerify: task.verify,
      ruleVerifyMode: worker.verify_mode,
      verificationPolicy: scope.verification_policy,
      sandbox: worker.sandbox ?? 'workspace-write',
    });
    const packedPrompt = await buildWorkerPromptPack({
      dataDir, wave, worker, taskPrompt: task.prompt, fromRefs: task.from,
      verifyDirective, explicitVerify: Boolean(task.verify),
    });
    const startRes = await startRunBackground({
      run_id: runId, prompt: packedPrompt, cd: worker.effective_cd, backend: task.backend, gateway: task.gateway,
      responsibility_id: task.responsibility_id, sandbox: task.sandbox, model: task.model,
      reasoning_effort: task.reasoning_effort, response_mode: task.response_mode, timeout_seconds: task.timeout_seconds,
      source, conversation_id: conversationId, title: task.title || worker.name,
      return_all_messages: task.return_all_messages, image: task.image, browser: task.browser, subagent: task.subagent,
      parallel_wave: isParallelWave, skip_git_repo_check: true,
    }, { dataDir, pluginRoot, env });

    if (startRes.success) {
      launchedCount += 1;
      wave = updateWave(dataDir, waveId, (cur) => {
        const w = cur.workers[worker.name];
        if (w) {
          w.backend = startRes.backend ?? w.backend; w.model = startRes.model ?? w.model;
          w.gateway = startRes.gateway_id ?? w.gateway; w.sandbox = (startRes.sandbox as SandboxMode) ?? w.sandbox;
        }
      });
      workerReceipts.push({
        name: worker.name, run_id: startRes.run_id, status: startRes.status, backend: startRes.backend,
        model: startRes.model, sandbox: startRes.sandbox, workspace: worker.workspace, effective_cd: worker.effective_cd,
        ...(fallbackReason ? { workspace_fallback_reason: fallbackReason } : {}),
      });
    } else {
      wave = postAndUpdateWave(dataDir, waveId, {
        author: worker.name, kind: 'error', run_id: runId, text: startRes.error || 'Failed to launch worker.',
      }, (cur, post) => {
        const w = cur.workers[worker.name];
        if (w) { w.last_status = 'error'; w.last_error = startRes.error || 'Failed to launch worker.'; w.last_done_seq = post.seq; w.last_synced_run_id = runId; }
      }).wave;
      workerReceipts.push({
        name: worker.name, run_id: startRes.run_id || runId, status: 'error', error: startRes.error,
        retryable: startRes.retryable, recovery_hint: startRes.recovery_hint, workspace: worker.workspace, effective_cd: worker.effective_cd,
      });
    }
  }

  if (launchedCount === 0) {
    const first = workerReceipts[0];
    return {
      success: false, wave_id: waveId, status: 'error', error_code: 'dispatch_failed',
      error: String(first?.error || 'All workers failed to start.'), retryable: Boolean(first?.retryable),
      ...(first?.recovery_hint ? { recovery_hint: first.recovery_hint } : {}), workers: workerReceipts,
    };
  }
  return {
    success: true, wave_id: waveId, status: 'running', head_seq: wave.head_seq, workers: workerReceipts,
    wait_command: buildWaveWaitCommand(waveId, dataDir, pluginRoot),
  };
}

export async function handleSend(args: Record<string, unknown>, ctx: OrchestratorContext = {}): Promise<Record<string, unknown>> {
  const env = ctx.env || process.env;
  const dataDir = ctx.dataDir || resolveDataDir(env);
  const pluginRoot = ctx.pluginRoot || resolvePluginRoot(env);
  const runtimeCfg = loadRuntimeConfig({ dataDir, env, includeToml: false });
  const depthCheck = checkNestingDepth(env, runtimeCfg.max_nesting_depth);
  if (!depthCheck.ok) {
    return errRes('nesting_depth_exceeded', depthCheck.error || 'Subagent nesting depth limit reached.', {
      retryable: false,
      recovery_hint: depthCheck.recovery_hint,
      extra: { depth: depthCheck.depth, max_depth: depthCheck.maxDepth },
    });
  }

  const rawName = typeof args.name === 'string' ? args.name.trim() : '';
  const message = typeof args.message === 'string' ? args.message : '';
  if (!rawName || !message.trim()) return errRes('invalid_arguments', 'Invalid arguments: "name" and non-empty "message" are required.', { retryable: true });

  const sandboxParsed = parseEnum<SandboxMode>(args.sandbox, VALID_SANDBOXES, 'sandbox');
  if (!sandboxParsed.ok) return errRes('invalid_arguments', sandboxParsed.error, { retryable: true });
  const fromParsed = parseStringList(args.from, 'from');
  if (!fromParsed.ok) return errRes('invalid_arguments', fromParsed.error, { retryable: true });

  const waveId = resolveWaveId(dataDir, {
    wave_id: typeof args.wave_id === 'string' ? args.wave_id : undefined,
    conversation_id: typeof args.conversation_id === 'string' ? args.conversation_id : undefined,
    cd: typeof args.cd === 'string' ? args.cd : undefined,
    worker_name: rawName,
  });
  if (!waveId) return errRes('wave_not_found', `Could not resolve wave for worker "${rawName}".`);

  let wave = (await syncWaveFromRuns(dataDir, waveId)) ?? readWave(dataDir, waveId);
  if (!wave) return errRes('wave_not_found', `Wave "${waveId}" not found.`);
  const worker = findWorker(wave, rawName);
  if (!worker) return errRes('worker_not_found', `Worker "${rawName}" not found in wave "${waveId}".`);

  const timeoutSeconds = loadRuntimeConfig({ dataDir, env, includeToml: false }).timeout_seconds;
  if (isRunActiveLive(dataDir, worker.latest_run_id, timeoutSeconds)) {
    if (worker.backend !== 'dsh') {
      return errRes('worker_busy', `Worker "${worker.name}" (${worker.backend || 'codex'}) is currently running and cannot be steered live.`, {
        retryable: true, recovery_hint: 'Wait for the current run to finish before resuming with send, or call board(action="stop").',
      });
    }
    const { id, dir } = enqueueSteerMessage(dataDir, worker.latest_run_id, { text: message });
    const ack = await waitForSteerAck(dir, id, 4000);
    if (ack.ok) {
      const { post } = postAndUpdateWave(dataDir, waveId, { author: 'host', kind: 'steer', to: worker.name, run_id: worker.latest_run_id, text: message });
      return {
        success: true, mode: 'steered', wave_id: waveId, name: worker.name, run_id: worker.latest_run_id,
        seq: post.seq, status: 'running', wait_command: buildWaveWaitCommand(waveId, dataDir, pluginRoot),
      };
    }
    wave = (await syncWaveFromRuns(dataDir, waveId)) ?? wave;
    if (isRunActiveLive(dataDir, worker.latest_run_id, timeoutSeconds)) {
      return errRes('worker_busy', ack.error || `Worker "${worker.name}" did not acknowledge steer in time.`, {
        retryable: true, recovery_hint: 'Wait for the active turn to finish or retry send.',
      });
    }
  }

  const fresh = findWorker(wave, worker.name) ?? worker;
  const targetCd = (fresh.worktree_status === 'merged' || fresh.worktree_status === 'discarded' || !existsSync(fresh.effective_cd))
    ? wave.base_cd : fresh.effective_cd;
  const sessionResetFallback = !fresh.session_id;
  const sendScope = resolveEffectiveScope({ dataDir, conversationId: wave.conversation_id, cd: wave.base_cd });
  const effectiveSendSandbox = sandboxParsed.value ?? fresh.sandbox ?? 'workspace-write';
  const sendVerifyDirective = resolveWorkerVerifyDirective({
    explicitVerify: fresh.verify,
    ruleVerifyMode: fresh.verify_mode,
    verificationPolicy: sendScope.verification_policy,
    sandbox: effectiveSendSandbox,
  });
  const packedPrompt = await buildWorkerPromptPack({
    dataDir, wave, worker: fresh, taskPrompt: message, fromRefs: fromParsed.list, sessionResetFallback,
    verifyDirective: sendVerifyDirective, explicitVerify: Boolean(fresh.verify),
  });

  const runId = makeRunId();
  const { post } = postAndUpdateWave(dataDir, waveId, { author: 'host', kind: 'send', to: fresh.name, run_id: runId, text: message }, (cur) => {
    const w = cur.workers[fresh.name];
    if (w) {
      w.latest_run_id = runId; w.run_ids.push(runId); w.last_status = 'running'; w.last_error = '';
      w.effective_cd = targetCd; if (sandboxParsed.value) w.sandbox = sandboxParsed.value;
    }
  });
  recordWaveLatest(dataDir, wave);

  const startRes = await startRunBackground({
    run_id: runId, prompt: packedPrompt, cd: targetCd, backend: fresh.backend, gateway: fresh.gateway,
    responsibility_id: fresh.responsibility_id, sandbox: sandboxParsed.value ?? fresh.sandbox,
    session_id: fresh.session_id || '', model: fresh.model,
    response_mode: (args.response_mode === 'full' || args.response_mode === 'summary') ? args.response_mode : (fresh.response_mode ?? 'summary'),
    timeout_seconds: typeof args.timeout_seconds === 'number' ? args.timeout_seconds : fresh.timeout_seconds,
    source: fresh.source || 'delegate', conversation_id: wave.conversation_id || '', title: fresh.name,
    ...(fresh.subagent !== undefined ? { subagent: fresh.subagent } : {}),
    parallel_wave: Object.keys(wave.workers).length >= 2, skip_git_repo_check: true,
  }, { dataDir, pluginRoot, env });

  if (!startRes.success) {
    updateWave(dataDir, waveId, (cur) => {
      const w = cur.workers[fresh.name];
      if (w) { w.last_status = 'error'; w.last_error = startRes.error || 'Failed to resume worker.'; w.last_synced_run_id = runId; }
    });
    return errRes('send_failed', startRes.error || 'Failed to resume worker.', {
      retryable: startRes.retryable, recovery_hint: startRes.recovery_hint,
      extra: { wave_id: waveId, name: fresh.name, run_id: startRes.run_id || runId },
    });
  }
  return {
    success: true, mode: 'resumed', wave_id: waveId, name: fresh.name, run_id: startRes.run_id,
    seq: post.seq, status: 'running', ...(sessionResetFallback ? { session_reset_fallback: true } : {}),
    wait_command: buildWaveWaitCommand(waveId, dataDir, pluginRoot),
  };
}

export async function handleBoard(args: Record<string, unknown>, ctx: OrchestratorContext = {}): Promise<Record<string, unknown>> {
  const env = ctx.env || process.env;
  const dataDir = ctx.dataDir || resolveDataDir(env);
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (!VALID_BOARD_ACTIONS.has(action)) {
    return errRes('invalid_arguments', 'Invalid arguments: "action" must be status, read, post, stop, merge, or discard.', { retryable: true });
  }
  const rawName = typeof args.name === 'string' ? args.name.trim() : '';
  const waveId = resolveWaveId(dataDir, {
    wave_id: typeof args.wave_id === 'string' ? args.wave_id : undefined,
    conversation_id: typeof args.conversation_id === 'string' ? args.conversation_id : undefined,
    cd: typeof args.cd === 'string' ? args.cd : undefined,
    worker_name: rawName && rawName.toLowerCase() !== 'all' ? rawName : undefined,
  });
  if (!waveId) return errRes('wave_not_found', 'No matching wave found.');
  const wave = (await syncWaveFromRuns(dataDir, waveId)) ?? readWave(dataDir, waveId);
  if (!wave) return errRes('wave_not_found', `Wave "${waveId}" not found.`);

  if (action === 'status') {
    return {
      success: true, wave_id: wave.wave_id, goal: wave.goal, base_cd: wave.base_cd, head_seq: wave.head_seq,
      workers: Object.values(wave.workers).map((w) => ({
        name: w.name, run_id: w.latest_run_id, status: w.last_status, backend: w.backend, model: w.model,
        workspace: w.workspace, worktree_status: w.worktree_status, changed_files: w.last_changed_files ?? [],
        scope_violations: w.last_scope_violations ?? [], done_seq: w.last_done_seq,
      })),
    };
  }
  if (action === 'read') {
    const since = typeof args.since === 'number' && Number.isFinite(args.since) ? args.since : undefined;
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
    return { success: true, wave_id: waveId, head_seq: wave.head_seq, posts: readBoardPosts(dataDir, waveId, { since, limit }) };
  }
  if (action === 'post') {
    const message = typeof args.message === 'string' ? args.message : '';
    if (!message.trim()) return errRes('invalid_arguments', 'Invalid arguments: "message" is required for board post.', { retryable: true });
    const { post } = postAndUpdateWave(dataDir, waveId, { author: 'host', kind: 'note', ...(rawName ? { to: rawName } : {}), text: message });
    return { success: true, wave_id: waveId, seq: post.seq, post };
  }

  const timeoutSeconds = loadRuntimeConfig({ dataDir, env, includeToml: false }).timeout_seconds;
  if (action === 'stop') {
    const targets = (!rawName || rawName.toLowerCase() === 'all')
      ? Object.values(wave.workers)
      : (() => { const f = findWorker(wave, rawName); return f ? [f] : null; })();
    if (!targets) return errRes('worker_not_found', `Worker "${rawName}" not found in wave "${waveId}".`);
    const stopped: string[] = [];
    for (const w of targets) {
      if (isRunActiveLive(dataDir, w.latest_run_id, timeoutSeconds) && (await cancelRun(dataDir, w.latest_run_id)).ok) stopped.push(w.name);
    }
    const { post } = postAndUpdateWave(dataDir, waveId, {
      author: 'host', kind: 'stop', ...(rawName ? { to: rawName } : {}),
      text: stopped.length ? `Stopped: ${stopped.join(', ')}` : 'No active workers to stop.',
    }, (cur) => { for (const n of stopped) if (cur.workers[n]) cur.workers[n].last_status = 'cancelled'; });
    return { success: true, wave_id: waveId, stopped, seq: post.seq };
  }

  if (!rawName) return errRes('invalid_arguments', `Invalid arguments: "name" is required for board "${action}".`, { retryable: true });
  const worker = findWorker(wave, rawName);
  if (!worker) return errRes('worker_not_found', `Worker "${rawName}" not found in wave "${waveId}".`);

  if (action === 'merge') {
    if (isRunActiveLive(dataDir, worker.latest_run_id, timeoutSeconds) || worker.last_status === 'running') {
      return errRes('worker_busy', `Worker "${worker.name}" is still running.`, { retryable: true });
    }
    if (!worker.worktree || worker.worktree_status !== 'active') {
      return errRes('no_active_worktree', `Worker "${worker.name}" has no active worktree to merge (status: ${worker.worktree_status}).`);
    }
    const violations = worker.last_scope_violations ?? [];
    if (violations.length > 0 && args.force !== true) {
      return errRes('scope_violation', `Worker "${worker.name}" touched files outside allowed_paths: ${violations.join(', ')}.`, {
        recovery_hint: 'Review the out-of-scope files and pass force=true to merge anyway or board(action="discard") to drop.',
        extra: { wave_id: waveId, name: worker.name, scope_violations: violations },
      });
    }
    const mergeRes = await mergeWorkerWorktree(worker.worktree);
    if (!mergeRes.ok) return errRes(mergeRes.error_code, mergeRes.error, { extra: { wave_id: waveId, name: worker.name, conflicts: mergeRes.conflicts } });
    const { post } = postAndUpdateWave(dataDir, waveId, {
      author: 'host', kind: 'merge', to: worker.name,
      text: mergeRes.merged_files.length ? `Merged ${mergeRes.merged_files.length} file(s): ${mergeRes.merged_files.join(', ')}` : 'Merged (no file changes).',
      changed_files: mergeRes.merged_files,
    }, (cur) => { if (cur.workers[worker.name]) cur.workers[worker.name].worktree_status = 'merged'; });
    return { success: true, wave_id: waveId, name: worker.name, worktree_status: 'merged', merged_files: mergeRes.merged_files, seq: post.seq };
  }

  if (isRunActiveLive(dataDir, worker.latest_run_id, timeoutSeconds)) await cancelRun(dataDir, worker.latest_run_id);
  if (worker.worktree) await removeWorkerWorktree(worker.worktree);
  const { post } = postAndUpdateWave(dataDir, waveId, {
    author: 'host', kind: 'discard', to: worker.name, text: `Discarded worktree for ${worker.name}.`,
  }, (cur) => {
    const w = cur.workers[worker.name];
    if (w) { w.worktree_status = 'discarded'; if (w.last_status === 'running') w.last_status = 'cancelled'; }
  });
  return { success: true, wave_id: waveId, name: worker.name, worktree_status: 'discarded', seq: post.seq };
}
