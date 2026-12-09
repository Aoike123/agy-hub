import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ensureRunFinalOutput, readHistoryRuns, readPendingRun } from './core/history.js';
import { runDoctor } from './core/doctor.js';
import { adaptConfigsForV2, migrateFromLegacyAgyCodex } from './core/migration.js';
import { assertSafeRunId, getPendingDirPath, resolveDataDir, resolvePluginRoot } from './core/paths.js';
import { executeRun, waitForRun } from './core/runner.js';
import { checkAllRuntimesStatus } from './core/runtime-updater.js';
import { installOrUpgradeBackend, removeManagedBackend } from './core/runtimes.js';
import { ALLOWED_DSH_SESSION_MODES, ALLOWED_REASONING_EFFORTS, ALLOWED_SANDBOXES } from './core/config.js';
import { BACKEND_IDS, type BackendId, type DshSessionMode, type ReasoningEffort, type SandboxMode } from './core/types.js';
import { formatWaveSummaryBudget, readWave, syncWaveFromRuns } from './core/wave-board.js';

function readStdinUtf8(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (c: Buffer | string) => {
      chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : c);
    });
    process.stdin.once('error', rejectPromise);
    process.stdin.once('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
  });
}

function parseArgs(argv: string[]): { flags: Record<string, string | boolean>; positionals: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!['full', 'receipt', 'json', 'refresh'].includes(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

async function cmdWaitWave(waveId: string, flags: Record<string, string | boolean>): Promise<number> {
  const mode = flags.mode === undefined ? 'all' : String(flags.mode).trim();
  if (mode !== 'all' && mode !== 'any') {
    throw new Error('--mode must be "all" or "any".');
  }
  const timeoutSec = flags.timeout === undefined ? Infinity : Number(flags.timeout);
  if (flags.timeout !== undefined && (typeof flags.timeout !== 'string' || !Number.isFinite(timeoutSec) || timeoutSec <= 0)) {
    throw new Error('--timeout requires a positive number of seconds.');
  }
  const pollMsRaw = Number(flags['poll-ms']);
  const pollMs = Number.isFinite(pollMsRaw) && pollMsRaw > 0 ? Math.max(25, pollMsRaw) : 250;
  const deadline = Date.now() + timeoutSec * 1000;
  const dataDir = cliDataDir(flags);

  if (!readWave(dataDir, waveId)) {
    process.stdout.write(JSON.stringify({ success: false, wave_id: waveId, status: 'not_found', error: `Wave not found: ${waveId}` }) + '\n');
    return 1;
  }

  let wave = await syncWaveFromRuns(dataDir, waveId);
  let settled = false;
  while (wave) {
    const workers = Object.values(wave.workers);
    settled = workers.length === 0 || (mode === 'any'
      ? workers.some((w) => w.last_status !== 'running')
      : workers.every((w) => w.last_status !== 'running'));
    if (settled || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(10, deadline - Date.now()))));
    wave = await syncWaveFromRuns(dataDir, waveId);
  }
  if (!wave) {
    process.stdout.write(JSON.stringify({ success: false, wave_id: waveId, status: 'not_found', error: `Wave not found: ${waveId}` }) + '\n');
    return 1;
  }

  const workers = Object.values(wave.workers);
  const budget = formatWaveSummaryBudget(workers.length);
  const workerItems = workers.map((w) => {
    const rawSummary = w.last_summary ?? '';
    const truncated = !flags.full && rawSummary.length > budget;
    const summary = truncated ? rawSummary.slice(0, budget).trimEnd() + '...' : rawSummary;
    return {
      name: w.name,
      run_id: w.latest_run_id,
      seq: w.last_done_seq,
      status: w.last_status,
      backend: w.backend,
      model: w.model,
      duration_ms: w.last_duration_ms,
      workspace: w.workspace,
      worktree_status: w.worktree_status,
      changed_files: w.last_changed_files ?? [],
      scope_violations: w.last_scope_violations ?? [],
      summary,
      truncated,
      final_output_path: w.final_output_path,
      ...(w.last_error ? { error: w.last_error } : {}),
    };
  });

  if (!settled) {
    process.stdout.write(JSON.stringify({
      success: false, wave_id: wave.wave_id, status: 'running', head_seq: wave.head_seq,
      workers: workerItems, wait_timed_out: true,
    }) + '\n');
    return 124;
  }

  const relevant = mode === 'any' ? workers.filter((w) => w.last_status !== 'running') : workers;
  const hasError = relevant.some((w) => w.last_status !== 'completed');
  const status = hasError ? 'error' : (workers.every((w) => w.last_status === 'completed') ? 'completed' : 'partial');
  process.stdout.write(JSON.stringify({
    success: !hasError, wave_id: wave.wave_id, status, head_seq: wave.head_seq, workers: workerItems,
  }) + '\n');
  return hasError ? 1 : 0;
}

async function cmdWait(rest: string[]): Promise<number> {
  const { flags, positionals } = parseArgs(rest);
  if (flags.wave !== undefined) {
    if (typeof flags.wave !== 'string' || !flags.wave.trim()) {
      process.stderr.write('Usage: agyhub wait --wave <wave_id> [--mode all|any] [--timeout seconds] [--poll-ms ms] [--full | --receipt] [--data-dir path]\n');
      return 1;
    }
    return cmdWaitWave(flags.wave.trim(), flags);
  }
  const runId = positionals[0];
  if (!runId) {
    process.stderr.write('Usage: agyhub wait <run_id> | --wave <wave_id> [--mode all|any] [--timeout seconds] [--poll-ms milliseconds] [--full | --receipt] [--data-dir path]\n');
    return 1;
  }
  const timeoutSec = flags.timeout === undefined ? Infinity : Number(flags.timeout);
  if (flags.timeout !== undefined && (typeof flags.timeout !== 'string' || !Number.isFinite(timeoutSec) || timeoutSec <= 0)) {
    throw new Error('--timeout requires a positive number of seconds.');
  }
  const deadline = Date.now() + timeoutSec * 1000;
  const dataDir = cliDataDir(flags);
  const pollMs = Number(flags['poll-ms']);
  let result;
  do {
    result = await waitForRun(runId, Math.min(1800, (deadline - Date.now()) / 1000), {
      dataDir,
      responseMode: flags.receipt ? 'summary' : flags.full ? 'full' : undefined,
      pollIntervalMs: Number.isFinite(pollMs) ? pollMs : undefined,
    });
  } while (result.status === 'running' && Date.now() < deadline);

  const rawSummary = result.agent_messages ?? '';
  const summaryTruncated = Boolean(result.truncated) || rawSummary.length > 1500;
  const summary = rawSummary.length > 1500 ? rawSummary.slice(0, 1500) : rawSummary;
  const output = flags.receipt ? {
    success: result.success,
    run_id: result.run_id,
    status: result.status,
    model: result.model,
    duration_ms: result.duration_ms,
    changed_files: result.changed_files ?? [],
    summary,
    truncated: summaryTruncated,
    codex_account_id: result.codex_account_id,
    account_switched: result.account_switched,
    previous_session_id: result.previous_session_id,
    ...(result.quota_exhausted ? { quota_exhausted: true, resets_at: result.resets_at } : {}),
    SESSION_ID: result.SESSION_ID,
    final_output_path: result.final_output_path,
    events_path: result.events_path,
    ...(result.error ? { error: result.error, retryable: result.retryable, recovery_hint: result.recovery_hint } : {}),
  } : result;
  const expired = result.status === 'running';
  process.stdout.write(JSON.stringify(expired ? { ...output, wait_timed_out: true } : output) + '\n');
  if (expired) return 124;
  return result.success ? 0 : 1;
}

function cliDataDir(flags: Record<string, string | boolean>): string {
  if (flags['data-dir'] === undefined) return resolveDataDir();
  const dir = flags['data-dir'];
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('--data-dir requires a directory path.');
  return resolve(dir);
}

function cmdResult(rest: string[]): number {
  const { flags, positionals } = parseArgs(rest);
  if (!positionals[0]) throw new Error('Usage: agyhub result <run_id> [--data-dir path]');
  const runId = assertSafeRunId(positionals[0]);
  const dataDir = cliDataDir(flags);
  const record = readHistoryRuns(dataDir).find(run => run.run_id === runId) ?? readPendingRun(dataDir, runId);
  if (!record) throw new Error(`Run not found: ${runId}`);
  if (record.status === 'running') throw new Error(`Run ${runId} has no final result yet.`);
  process.stdout.write(readFileSync(ensureRunFinalOutput(dataDir, record)));
  return 0;
}

async function cmdWorker(): Promise<number> {
  const raw = await readStdinUtf8();
  const request = JSON.parse(raw) as Record<string, unknown>;
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Expected JSON object on stdin');
  }
  for (const key of ['run_id', 'prompt', 'cd']) {
    if (typeof request[key] !== 'string' || !String(request[key]).trim()) {
      throw new Error(`Expected non-empty string for ${key}`);
    }
  }
  const effort = typeof request.reasoning_effort === 'string' && request.reasoning_effort.trim()
    ? request.reasoning_effort.trim().toLowerCase()
    : undefined;
  const sandbox = typeof request.sandbox === 'string' && request.sandbox.trim()
    ? request.sandbox.trim()
    : undefined;
  const dshSessionMode = typeof request.dsh_session_mode === 'string' && request.dsh_session_mode.trim()
    ? request.dsh_session_mode.trim().toLowerCase()
    : undefined;
  if (effort && !ALLOWED_REASONING_EFFORTS.has(effort)) throw new Error('Invalid reasoning_effort');
  if (sandbox && !ALLOWED_SANDBOXES.has(sandbox)) throw new Error('Invalid sandbox');
  if (dshSessionMode && !ALLOWED_DSH_SESSION_MODES.has(dshSessionMode)) throw new Error('Invalid dsh_session_mode');

  const timeout = request.timeout_seconds;
  if (timeout != null && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0)) {
    throw new Error('timeout_seconds must be a finite non-negative number or null');
  }
  const images = request.image;
  const { browser, subagent, approval_policy } = request;
  if (browser !== undefined && typeof browser !== 'boolean') throw new Error('browser must be a boolean');
  if (subagent !== undefined && typeof subagent !== 'boolean') throw new Error('subagent must be a boolean');
  if (approval_policy !== undefined && approval_policy !== 'never' && approval_policy !== 'ask') {
    throw new Error('approval_policy must be never or ask');
  }
  if (images !== undefined && !(Array.isArray(images) && images.every(image => typeof image === 'string'))) {
    throw new Error('image must be an array of strings');
  }
  const gateway = request.gateway_id || request.gateway;
  const parentOverrides = Array.isArray(request.overrides_applied) && request.overrides_applied.every(value => typeof value === 'string')
    ? request.overrides_applied : undefined;
  const dataDir = resolveDataDir();
  const runId = assertSafeRunId(String(request.run_id));
  try {
    const result = await executeRun({
      run_id: runId,
      prompt: String(request.prompt),
      cd: String(request.cd),
      backend: typeof request.backend === 'string' ? request.backend : undefined,
      gateway: typeof gateway === 'string' ? gateway : undefined,
      dsh_session_mode: (dshSessionMode as DshSessionMode) || null,
      responsibility_id: typeof request.responsibility_id === 'string' ? request.responsibility_id : undefined,
      session_id: typeof request.session_id === 'string' ? request.session_id : '',
      browser_session_id: typeof request.browser_session_id === 'string' ? request.browser_session_id : undefined,
      browser_source_run_id: typeof request.browser_source_run_id === 'string' ? request.browser_source_run_id : undefined,
      model: typeof request.model === 'string' ? request.model : '',
      reasoning_effort: (effort as ReasoningEffort) || null,
      sandbox: (sandbox as SandboxMode) || null,
      source: typeof request.source === 'string' && request.source ? request.source : 'direct',
      conversation_id: typeof request.conversation_id === 'string' ? request.conversation_id : '',
      title: typeof request.title === 'string' ? request.title : '',
      response_mode: request.response_mode === 'summary' ? 'summary' : 'full',
      return_all_messages: request.return_all_messages === true,
      skip_git_repo_check: request.skip_git_repo_check !== false,
      timeout_seconds: timeout,
      yolo: request.yolo === true,
      image: images,
      browser,
      subagent,
      approval_policy,
      ...(typeof request.codex_account_id === 'string' ? { codex_account_id: request.codex_account_id } : {}),
    }, { dataDir, parentOverrides });
    return result.success ? 0 : 1;
  } finally {
    rmSync(join(getPendingDirPath(dataDir), `${runId}.json`), { force: true });
  }
}

async function cmdRuntime(rest: string[]): Promise<number> {
  const { flags, positionals } = parseArgs(rest);
  const sub = positionals[0] || 'list';
  const target = positionals[1] as BackendId | 'all' | undefined;
  const dataDir = resolveDataDir();
  const pluginRoot = resolvePluginRoot();

  if (sub === 'list' || sub === 'check') {
    const status = await checkAllRuntimesStatus({
      dataDir,
      pluginRoot,
      force: sub === 'check' || Boolean(flags.refresh),
    });
    process.stdout.write(JSON.stringify(status, null, 2) + '\n');
    return 0;
  }

  if (sub === 'install' || sub === 'upgrade') {
    const targets: BackendId[] = !target || target === 'all'
      ? [...BACKEND_IDS]
      : [target];
    for (const b of targets) {
      if (!BACKEND_IDS.includes(b)) {
        process.stderr.write(`Unknown backend: ${b}\n`);
        return 1;
      }
    }
    const results = [];
    for (const b of targets) {
      const res = await installOrUpgradeBackend(b, {
        dataDir,
        pluginRoot,
        onProgress: (p) => {
          if (!flags.json) {
            process.stderr.write(`[${b}] ${p.stage}: ${p.message}\n`);
          }
        },
      });
      results.push(res);
      if (!res.ok) {
        process.stdout.write(JSON.stringify({ ok: false, results }, null, 2) + '\n');
        return 1;
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, results }, null, 2) + '\n');
    return 0;
  }

  if (sub === 'upgrade-all') {
    return cmdRuntime(['upgrade', 'all', ...rest.slice(1)]);
  }

  if (sub === 'remove') {
    if (!target || !BACKEND_IDS.includes(target as BackendId)) {
      process.stderr.write('Usage: agyhub runtime remove <codex|dsh>\n');
      return 1;
    }
    const removed = removeManagedBackend(target as BackendId, { dataDir });
    process.stdout.write(JSON.stringify({ ok: true, backend: target, removed }) + '\n');
    return 0;
  }

  process.stderr.write(`Unknown runtime subcommand: ${sub}\n`);
  return 1;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === 'wait') {
    return cmdWait(rest);
  }
  if (cmd === 'result') {
    return cmdResult(rest);
  }
  if (cmd === 'worker') {
    return cmdWorker();
  }
  if (cmd === 'migrate') {
    const report = migrateFromLegacyAgyCodex();
    const v2_adaptation = adaptConfigsForV2(report.target_dir, resolvePluginRoot());
    process.stdout.write(JSON.stringify({ ...report, v2_adaptation }, null, 2) + '\n');
    return 0;
  }
  if (cmd === 'runtime') {
    return cmdRuntime(rest);
  }
  if (cmd === 'doctor') {
    const { flags } = parseArgs(rest);
    const report = await runDoctor({ forceRefresh: Boolean(flags.refresh) });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return report.ok ? 0 : 1;
  }
  if (cmd === '--version' || cmd === '-v') {
    try {
      const pkg = JSON.parse(readFileSync(join(resolvePluginRoot(), 'plugin.json'), 'utf8')) as { version?: string };
      process.stdout.write((pkg.version || '1.0.0') + '\n');
    } catch {
      process.stdout.write('1.0.0\n');
    }
    return 0;
  }

  process.stderr.write('Usage: cli.mjs <wait|result|worker|migrate|runtime|doctor|--version>\n');
  return 1;
}
