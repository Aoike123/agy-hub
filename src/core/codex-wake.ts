import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CodexQuota } from './codex-quota.js';
import { atomicWriteJson, readJsonSafe } from './fs-atomic.js';
import { getCodexAccountLedgerDir, resolveCodexHome } from './paths.js';
import { buildBackendSpawnSpec, resolveBackendBinary } from './runtimes.js';
import { runSubprocess } from './subprocess.js';
import type { ModelCatalogEntry } from './types.js';

export const WAKE_STATE_VERSION = 1;
export const AUTO_WAKE_COOLDOWN_MS = 12 * 60 * 60 * 1000;
export const WAKE_PROMPT = 'Reply with only "OK". Do not use any tools.';

export interface CodexWakeState {
  version: typeof WAKE_STATE_VERSION;
  auto: boolean;
  pending_latched: boolean;
  last_attempt_at: number | null;
  last_success_at: number | null;
  last_model: string | null;
  last_model_name: string | null;
  last_error: string | null;
}

interface WakeModel {
  id: string;
  display_name: string;
  effort: 'minimal' | 'low' | 'none';
}

export interface CodexWakePayload {
  auto: boolean;
  pending: boolean;
  latched: boolean;
  in_flight: boolean;
  model: WakeModel;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_model: string | null;
  last_model_name: string | null;
  last_error: string | null;
}

type Quota = (Pick<CodexQuota, 'observed_at' | 'weekly'> & Partial<Pick<CodexQuota, 'models_catalog'>>) | null;
const defaults: CodexWakeState = {
  version: WAKE_STATE_VERSION, auto: false, pending_latched: false,
  last_attempt_at: null, last_success_at: null, last_model: null, last_model_name: null, last_error: null,
};

function readWakeStateInDir(dataDir: string): CodexWakeState {
  const raw = readJsonSafe<CodexWakeState>(join(dataDir, 'quota-wake.json'));
  if (raw?.version !== WAKE_STATE_VERSION || typeof raw.auto !== 'boolean'
    || typeof raw.pending_latched !== 'boolean'
    || ![raw.last_attempt_at, raw.last_success_at].every(v => v === null || (Number.isFinite(v) && Math.abs(v) <= 8.64e15))
    || ![raw.last_model, raw.last_model_name, raw.last_error].every(v => v === null || typeof v === 'string')) {
    return { ...defaults };
  }
  // Older versions latched failed probes as well as clean pending results.
  if (raw.last_error !== null) raw.pending_latched = false;
  return raw;
}

export function loadWakeState(dataDir: string, accountId?: string): CodexWakeState {
  const global = readWakeStateInDir(dataDir);
  if (!accountId) return global;
  return { ...readWakeStateInDir(getCodexAccountLedgerDir(dataDir, accountId)), auto: global.auto };
}

export function saveWakeState(dataDir: string, state: CodexWakeState, accountId?: string): void {
  const dir = accountId ? getCodexAccountLedgerDir(dataDir, accountId) : dataDir;
  atomicWriteJson(join(dir, 'quota-wake.json'), state);
}

export function setCodexAutoWake(dataDir: string, auto: boolean): CodexWakeState {
  const state = { ...loadWakeState(dataDir), auto: auto === true };
  saveWakeState(dataDir, state);
  return state;
}

export function isCodexWeeklyPendingStart(quota: Quota, nowMs = Date.now()): boolean {
  if (!quota?.weekly || quota.weekly.used_percent !== 0
    || quota.weekly.resets_at <= nowMs || quota.observed_at === null
    || !Number.isFinite(quota.observed_at) || quota.observed_at > nowMs) return false;
  const start = quota.weekly.resets_at - quota.weekly.window_minutes * 60_000;
  return Math.abs(start - quota.observed_at) <= 15 * 60_000;
}

export function isCodexWeeklyActivelyRunning(quota: Quota, nowMs = Date.now()): boolean {
  return !!quota?.weekly && quota.weekly.resets_at > nowMs && !isCodexWeeklyPendingStart(quota, nowMs);
}

const inFlight = new Set<string>();
const attempts = new Map<string, number>();

function wakeKey(dataDir: string, accountId?: string): string {
  const key = resolve(dataDir);
  return accountId ? `${key}:${accountId}` : key;
}

export function reconcileCodexWakeState(dataDir: string, quota: Quota, opts: { nowFn?: () => number; accountId?: string } = {}): CodexWakeState {
  const state = loadWakeState(dataDir, opts.accountId);
  if (isCodexWeeklyActivelyRunning(quota, opts.nowFn?.() ?? Date.now())) {
    if (state.pending_latched) {
      state.pending_latched = false;
      saveWakeState(dataDir, state, opts.accountId);
    }
    attempts.delete(wakeKey(dataDir, opts.accountId));
  }
  return state;
}

// Input prices per million tokens, matching the quota accounting table.
const prices = new Map<string, number>([
  ['gpt-6-luna', 0.1], ['gpt-5.1-codex-mini', 0.25], ['gpt-5.4-mini', 0.75],
  ['gpt-6.1-terra', 1], ['gpt-5.1-codex-max', 1.25], ['gpt-5.1-codex', 1.25],
  ['gpt-5.1', 1.25], ['gpt-5-codex', 1.25], ['gpt-5', 1.25],
  ['gpt-5.3-codex', 1.75], ['gpt-5.2-codex', 1.75], ['gpt-5.2', 1.75],
  ['gpt-6.1-sol', 2], ['gpt-6.2-sol', 2], ['gpt-5.4', 2.5],
  ['gpt-5.5', 5], ['gpt-6.2-astra', 8], ['gpt-6-astra', 10],
]);

export function rankCodexWakeModels(catalog: ModelCatalogEntry[]): WakeModel[] {
  const models: WakeModel[] = [];
  for (const entry of catalog) {
    const id = typeof entry?.slug === 'string' ? entry.slug.trim() : '';
    if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(id)) continue;
    const levels = Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : [];
    const effort = (['minimal', 'low', 'none'] as const).find(level => levels.includes(level)) ?? 'low';
    models.push({ id, display_name: typeof entry.display_name === 'string' && entry.display_name.trim() || id, effort });
  }
  if (!models.length) {
    return ['gpt-6-luna', 'gpt-5.1-codex-mini', 'gpt-5.4-mini'].map(id => ({ id, display_name: id, effort: 'low' }));
  }
  const price = (model: WakeModel) => prices.get(model.id.replace(/-\d{4}-\d{2}-\d{2}$/, '')) ?? Infinity;
  return models.sort((a, b) => price(a) - price(b));
}

export function pickCheapestCodexWakeModel(catalog: ModelCatalogEntry[]): WakeModel {
  return rankCodexWakeModels(catalog)[0];
}

export function buildCodexWakePayload(state: CodexWakeState, quota: Quota, opts: { inFlight: boolean; catalog?: ModelCatalogEntry[] }): CodexWakePayload {
  return {
    auto: state.auto, pending: isCodexWeeklyPendingStart(quota), latched: state.pending_latched, in_flight: opts.inFlight,
    model: pickCheapestCodexWakeModel(opts.catalog ?? quota?.models_catalog ?? []),
    last_attempt_at: state.last_attempt_at === null ? null : new Date(state.last_attempt_at).toISOString(),
    last_success_at: state.last_success_at === null ? null : new Date(state.last_success_at).toISOString(),
    last_model: state.last_model, last_model_name: state.last_model_name, last_error: state.last_error,
  };
}

interface ProbeOptions {
  dataDir: string;
  pluginRoot?: string;
  codexHome?: string;
  accountId?: string;
  model: WakeModel;
  effort: WakeModel['effort'];
  prompt: string;
}

async function runCliProbe({ dataDir, pluginRoot, codexHome, model, effort, prompt }: ProbeOptions): Promise<void> {
  const env = { ...process.env, CODEX_HOME: codexHome || resolveCodexHome(process.env, dataDir) };
  const binary = resolveBackendBinary('codex', { dataDir, pluginRoot, env });
  if (!binary.found) throw new Error('Codex CLI not found');
  const cwd = mkdtempSync(join(tmpdir(), 'agy-codex-wake-'));
  try {
    const spec = buildBackendSpawnSpec(binary.bin, [
      'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--model', model.id,
      '-c', `model_reasoning_effort="${effort}"`, prompt,
    ], { backend: 'codex', source: binary.source, dataDir, pluginRoot, env });
    const result = await runSubprocess(spec.command, spec.args, { cwd, env: spec.env, timeoutMs: 25_000 });
    if (result.timedOut) throw new Error('Codex wake probe timed out');
    if (result.exitCode !== 0) throw new Error(result.stderr.trim().slice(-500) || result.errorCode || `Codex exited with code ${result.exitCode}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

interface WakeOptions {
  dataDir: string;
  pluginRoot?: string;
  codexHome?: string;
  accountId?: string;
  quota: Quota;
  catalog?: ModelCatalogEntry[];
  nowFn?: () => number;
  readStateFn?: typeof loadWakeState;
  writeStateFn?: (dataDir: string, state: CodexWakeState, accountId?: string) => void | Promise<void>;
  runProbe?: (opts: ProbeOptions) => void | Promise<void>;
  refreshQuota?: (force: boolean) => Quota | Promise<Quota>;
}

export async function wakeCodexCycle(options: WakeOptions) {
  const { dataDir, accountId, codexHome, quota, nowFn = Date.now, readStateFn = loadWakeState, writeStateFn = saveWakeState } = options;
  const key = wakeKey(dataDir, accountId);
  if (inFlight.has(key)) return { skipped: true, reason: 'in_flight' } as const;
  inFlight.add(key);
  try {
    const state = readStateFn(dataDir, accountId);
    if (state.auto !== true) return { skipped: true, reason: 'disabled' } as const;
    const now = nowFn();
    if (!isCodexWeeklyPendingStart(quota, now)) return { skipped: true, reason: 'not_pending' } as const;
    if (state.pending_latched) return { skipped: true, reason: 'latched' } as const;
    const last = Math.max(state.last_attempt_at ?? -Infinity, attempts.get(key) ?? -Infinity);
    if (now - last < AUTO_WAKE_COOLDOWN_MS) return { skipped: true, reason: 'cooldown' } as const;

    const model = pickCheapestCodexWakeModel(options.catalog ?? quota?.models_catalog ?? []);
    const attempted = { ...state, pending_latched: false, last_attempt_at: now };
    await writeStateFn(dataDir, attempted, accountId);
    attempts.set(key, now);
    let successAt: number | null = null;
    let startedNow = false;
    let error: string | null = null;
    try {
      await (options.runProbe ?? runCliProbe)({
        dataDir, pluginRoot: options.pluginRoot, accountId, codexHome, model, effort: model.effort, prompt: WAKE_PROMPT,
      });
      successAt = nowFn();
      const postQuota = await options.refreshQuota?.(true);
      startedNow = isCodexWeeklyActivelyRunning(postQuota ?? null, nowFn());
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    // The user may have disabled auto-wake while the subprocess was running.
    await writeStateFn(dataDir, {
      ...attempted, auto: readStateFn(dataDir, accountId).auto, pending_latched: error === null && !startedNow,
      last_success_at: successAt ?? state.last_success_at, last_model: model.id,
      last_model_name: model.display_name, last_error: error,
    }, accountId);
    if (startedNow) attempts.delete(key);
    return { skipped: false, startedNow, error } as const;
  } finally {
    inFlight.delete(key);
  }
}
