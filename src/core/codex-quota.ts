import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import * as zlib from 'node:zlib';
import { readCodexModelsCatalog } from './doctor.js';
import { extractCodexAuthIdentity, loadCodexAccountsStore, updateCodexAccountQuota } from './codex-accounts.js';
import { atomicWriteText, withFileLock } from './fs-atomic.js';
import { getCodexAccountHomeDir, getCodexAccountLedgerDir, resolveCodexHome, resolveDataDir, resolveHostCodexHome } from './paths.js';
import { buildBackendSpawnSpec, resolveBackendBinary } from './runtimes.js';
import type { CodexAccountQuotaSummary, ModelCatalogEntry, UsageTotals } from './types.js';

export interface QuotaSegment {
  start_at: number;
  end_at: number;
  used_delta: number;
  cost_usd: number;
  calls: number;
  cost_partial: boolean;
  implied_weekly_usd: number | null;
  burn_ratio: number | null;
  kind: 'normal' | 'surge' | 'slow' | 'external' | 'unvalued';
  is_gap: boolean;
  one_sample: boolean;
  low_confidence: boolean;
  peak_concurrency: number;
  p90_concurrency: number;
  top_model: string | null;
}

export interface QuotaResetCredit {
  id: string;
  reset_type: string;
  status: string;
  title: string;
  description: string | null;
  granted_at: number | null;
  expires_at: number | null;
  redeemed_at: number | null;
}

export interface QuotaResetCredits {
  available_count: number;
  credits: QuotaResetCredit[];
}

export interface QuotaCycle {
  ended_at: number | null;
  cycle_duration_ms: number;
  early_reset: boolean;
  reset_reason: 'scheduled' | 'manual' | 'early' | null;
  segment_baseline_usd: number | null;
  segments: QuotaSegment[];
  cost_partial: boolean;
  start_at: number;
  resets_at: number;
  used_percent: number;
  spend_usd: number | null;
  capacity_usd: number | null;
  previous_change_pct: number | null;
  peak_change_pct: number | null;
}

export interface QuotaLimit extends QuotaCycle {
  window_minutes: number;
  remaining_percent: number;
  reset_in_seconds: number;
}

export interface QuotaOverview extends UsageTotals {
  cost_partial: boolean;
  total_tokens: number;
  sessions: number;
  calls: number;
  spend_usd: number | null;
  weekly_percent: number | null;
}

export interface ActivityDay {
  date: string;
  tokens: number;
  calls: number;
  level: number;
}

export interface CodexQuota {
  observed_at: number | null;
  plan_type: string | null;
  credits: { balance: string | null; unlimited: boolean; has_credits: boolean } | null;
  weekly: QuotaLimit | null;
  five_hour: QuotaLimit | null;
  cycles: QuotaCycle[];
  overview: Record<'today' | '7d' | '30d' | 'all', QuotaOverview>;
  heatmap: { weeks: (ActivityDay | null)[][]; active_days: number };
  hourly_today: Array<{ hour: number; tokens: number; calls: number }>;
  daily: Array<{ date: string; tokens: number; calls: number }>;
  reset_credits: QuotaResetCredits | null;
  live_synced?: boolean;
  models_catalog: ModelCatalogEntry[];
}

const DAY = 86_400_000;
const RESET_DRIFT = 120_000;
const MIN_WEEKLY_VALUATION_USED = 3;
const ranges = ['today', '7d', '30d', 'all'] as const;
const kinds = ['weekly', 'five_hour'] as const;
type Kind = typeof kinds[number];
type Window = Pick<QuotaLimit, 'used_percent' | 'resets_at' | 'window_minutes'>;
type Observation = Record<Kind, Window | null> & Pick<CodexQuota, 'plan_type' | 'credits'>;
type Sample = { time: number; model: string; totals: UsageTotals | null; observation: Observation | null };
type Rollout = { id: string; firstTime: number; samples: Sample[] };
type FileCache = Rollout & { path: string; size: number; mtimeMs: number; lastTime: number };
type RolloutFiles = Map<string, FileCache>;
type SessionSample = Sample & { id: string };
type Call = { time: number; sessionId: string; model: string; cost: number | null };
type Point = { ms: number; used: number };
type Cycle = {
  start_at: number; resets_at: number; ended_at: number | null; reset_reason: QuotaCycle['reset_reason'];
  window_minutes: number;
  peakUsed: number; lastUsed: number; lastObsTime: number; points: Point[]; calls: Call[];
};

export interface LiveCodexRateLimits {
  observed_at: number;
  observation: Observation;
  reset_credits: QuotaResetCredits | null;
}

export interface ReadCodexQuotaOptions {
  dataDir?: string;
  pluginRoot?: string;
  forceRefresh?: boolean;
  skipLive?: boolean;
  liveSnapshot?: LiveCodexRateLimits | null;
  hostCodexHome?: string;
  codexHome?: string;
  accountLedgerId?: string;
  ledgerFlushIntervalMs?: number;
}

function readAuthAccountId(codexHome: string): string {
  try {
    const authPath = join(codexHome, 'auth.json');
    if (!existsSync(authPath)) return '';
    const auth = record(JSON.parse(readFileSync(authPath, 'utf8')));
    return extractCodexAuthIdentity(auth).account_id;
  } catch {
    // Missing or unreadable auth.json
  }
  return '';
}

export function resolveQuotaSessionDirs(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  hostCodexHomeOverride?: string,
): { dirs: string[]; accountId: string } {
  const resolvedHome = resolve(home);
  const accountId = readAuthAccountId(resolvedHome);
  const dirs = [join(resolvedHome, 'sessions')];
  if (!env.CODEX_HOME?.trim() && env.AGY_HUB_DISABLE_HOST_CODEX_SCAN !== '1' && accountId) {
    const hostHome = resolve(hostCodexHomeOverride || resolveHostCodexHome());
    if (hostHome.toLowerCase() !== resolvedHome.toLowerCase() && readAuthAccountId(hostHome) === accountId) {
      dirs.push(join(hostHome, 'sessions'));
    }
  }
  return { dirs, accountId };
}

const prices: Record<string, readonly [number, number, number]> = {
  'gpt-6.2-astra': [8, 0.4, 40],
  'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6-astra': [10, 1, 50],
  'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-5.5': [5, 0.5, 30],
  'gpt-5.4': [2.5, 0.25, 15],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-5.3-codex': [1.75, 0.175, 14],
  'gpt-5.2-codex': [1.75, 0.175, 14],
  'gpt-5.2': [1.75, 0.175, 14],
  'gpt-5.1-codex-max': [1.25, 0.125, 10],
  'gpt-5.1-codex-mini': [0.25, 0.025, 2],
  'gpt-5.1-codex': [1.25, 0.125, 10],
  'gpt-5.1': [1.25, 0.125, 10],
  'gpt-5-codex': [1.25, 0.125, 10],
  'gpt-5': [1.25, 0.125, 10],
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function zeroUsage(): UsageTotals {
  return { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
}

function timestamp(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseObservation(raw: unknown, time: number): Observation | null {
  if (!raw || typeof raw !== 'object') return null;
  const rate = record(raw);
  const limitId = rate.limit_id ?? rate.limitId;
  if (limitId && limitId !== 'codex') return null;
  const plan = rate.plan_type ?? rate.planType;
  const credits = record(rate.credits);
  const result: Observation = {
    weekly: null,
    five_hour: null,
    plan_type: typeof plan === 'string' ? plan : null,
    credits: rate.credits
      ? {
          balance: ['number', 'string'].includes(typeof credits.balance) ? String(credits.balance) : null,
          unlimited: credits.unlimited === true,
          has_credits: (credits.has_credits ?? credits.hasCredits) === true,
        }
      : null,
  };
  for (const rawWindow of [rate.primary, rate.secondary]) {
    const w = record(rawWindow);
    const minutes = number(w.window_minutes ?? w.windowDurationMins ?? w.window_duration_mins);
    const used = w.used_percent ?? w.usedPercent;
    if (!minutes || typeof used !== 'number' || !Number.isFinite(used)) continue;
    const kind = minutes <= 360 ? 'five_hour' : minutes >= 1440 ? 'weekly' : null;
    if (!kind) continue;
    const duration = minutes * 60_000;
    const anchor = kind === 'weekly' ? 4 * DAY : 0;
    const end = timestamp(w.resets_at ?? w.resetsAt);
    result[kind] = {
      resets_at: end !== null && end > 0 ? end : anchor + (Math.floor((time - anchor) / duration) + 1) * duration,
      window_minutes: minutes,
      used_percent: Math.min(100, number(used)),
    };
  }
  return result;
}

function parseResetCredits(value: unknown): QuotaResetCredits | null {
  const raw = record(value);
  if (!Array.isArray(raw.credits)) return null;
  return {
    available_count: number(raw.availableCount ?? raw.available_count),
    credits: raw.credits.map(record).map((c) => ({
      id: String(c.id ?? ''),
      reset_type: String(c.resetType ?? c.reset_type ?? ''),
      status: String(c.status ?? ''),
      title: String(c.title ?? ''),
      description: typeof c.description === 'string' ? c.description : null,
      granted_at: timestamp(c.grantedAt ?? c.granted_at),
      expires_at: timestamp(c.expiresAt ?? c.expires_at),
      redeemed_at: timestamp(c.redeemedAt ?? c.redeemed_at),
    })),
  };
}

function queryAppServer(cmd: string, args: string[], env: NodeJS.ProcessEnv, time: number): Promise<LiveCodexRateLimits | null> {
  return new Promise((resolveQuery) => {
    const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
    const child = spawn(
      batch ? env.ComSpec || 'cmd.exe' : cmd,
      batch ? ['/d', '/v:off', '/s', '/c', '""%AGY_QUOTA_CLI%" app-server"'] : args,
      {
        env: batch ? { ...env, AGY_QUOTA_CLI: cmd } : env,
        windowsVerbatimArguments: batch,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let finished = false;
    function finish(result: LiveCodexRateLimits | null = null) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (batch && child.pid && child.exitCode === null && child.signalCode === null) {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => child.kill('SIGKILL'));
        killer.once('exit', (code) => { if (code !== 0) child.kill('SIGKILL'); });
      } else {
        child.kill('SIGKILL');
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolveQuery(result);
    }
    const timer = setTimeout(finish, Math.max(0, time + 10_000 - Date.now()));
    const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    child.once('error', () => finish());
    child.once('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    lines.on('error', () => finish());
    child.stderr.resume();
    let expected = 1;
    lines.on('line', (line) => {
      if (finished) return;
      let reply;
      try { reply = record(JSON.parse(line)); } catch { return; }
      if (reply.id !== expected) return;
      if (reply.error || !reply.result) return finish();
      if (expected === 1) {
        expected = 2;
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
        return;
      }
      const r = record(reply.result);
      const byId = record(r.rateLimitsByLimitId ?? r.rate_limits_by_limit_id);
      const rate = r.rateLimits ?? r.rate_limits ?? byId.codex;
      const observation = parseObservation(rate, Date.now());
      finish(
        observation
          ? {
              observed_at: Date.now(),
              observation,
              reset_credits: parseResetCredits(
                r.rateLimitResetCredits ?? r.rate_limit_reset_credits
                  ?? record(rate).rateLimitResetCredits ?? record(rate).rate_limit_reset_credits,
              ),
            }
          : null,
      );
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agy-hub', version: '1.0.0' } } });
  });
}

const liveCache = new Map<string, { time: number; query: Promise<LiveCodexRateLimits | null> }>();
type LiveQueryOptions = Pick<ReadCodexQuotaOptions, 'forceRefresh' | 'dataDir' | 'pluginRoot'> & { codexHome?: string };

export async function readLiveCodexRateLimits(options: LiveQueryOptions = {}): Promise<LiveCodexRateLimits | null> {
  const time = Date.now();
  const home = options.codexHome ? resolve(options.codexHome) : resolveCodexHome(process.env, options.dataDir);
  if (!existsSync(join(home, 'auth.json')) || process.env.AGY_HUB_NO_LIVE_QUOTA === '1') return null;
  try {
    const resolved = resolveBackendBinary('codex', { dataDir: options.dataDir, pluginRoot: options.pluginRoot });
    if (!resolved.found || !resolved.bin) return null;
    const key = JSON.stringify([home, resolved.bin, readAuthAccountId(home)]);
    const cached = liveCache.get(key);
    if (!options.forceRefresh && cached && time - cached.time < 45_000) return cached.query;
    const spec = buildBackendSpawnSpec(resolved.bin, ['app-server'], {
      backend: 'codex',
      source: resolved.source,
      dataDir: options.dataDir,
      pluginRoot: options.pluginRoot,
      env: { ...process.env, CODEX_HOME: home },
    });
    const query = queryAppServer(spec.command, spec.args, spec.env, time).catch(() => null).then((res) => {
      if (!res && liveCache.get(key)?.query === query) liveCache.delete(key);
      return res;
    });
    liveCache.set(key, { time, query });
    return query;
  } catch {
    return null;
  }
}

function startsNearObservation(window: Window, observedAt: number): boolean {
  return number(window.resets_at) > 0 && number(window.window_minutes) > 0
    && isFiniteNumber(observedAt)
    && Math.abs((window.resets_at - window.window_minutes * 60_000) - observedAt) <= 15 * 60_000;
}

function isUnactivatedRollingWindow(window: Window | null | undefined, observedAt: number): boolean {
  return window?.used_percent === 0 && startsNearObservation(window, observedAt);
}

function sameSnapshot(a: LiveCodexRateLimits, b: LiveCodexRateLimits): boolean {
  return kinds.every((kind) => {
    const x = a.observation[kind];
    const y = b.observation[kind];
    if (!x || !y) return x === y;
    if (isUnactivatedRollingWindow(x, a.observed_at) && isUnactivatedRollingWindow(y, b.observed_at)) return true;
    const tolerance = x.used_percent >= 100 ? 0 : RESET_DRIFT;
    return x.used_percent === y.used_percent && Math.abs(x.resets_at - y.resets_at) <= tolerance;
  }) && isDeepStrictEqual(a.observation.credits, b.observation.credits)
    && isDeepStrictEqual(a.reset_credits, b.reset_credits);
}

function validWindows(obs: Record<string, unknown>): boolean {
  return kinds.every((kind) => {
    if (obs[kind] === null) return true;
    const w = record(obs[kind]);
    return typeof w.used_percent === 'number' && w.used_percent >= 0 && w.used_percent <= 100
      && number(w.window_minutes) > 0 && number(w.resets_at) > 0;
  });
}

function isStoredSnapshot(value: unknown): value is LiveCodexRateLimits {
  const row = record(value);
  return Number.isFinite(row.observed_at) && validWindows(record(row.observation));
}

async function writeLedgerJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(value));
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function updateLedger(path: string, live: LiveCodexRateLimits | null, accountId: string): Promise<LiveCodexRateLimits[]> {
  let rows: LiveCodexRateLimits[] = [];
  let storedAccountId = '';
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (Array.isArray(parsed)) {
      rows = parsed.filter(isStoredSnapshot);
    } else if (parsed?.version === 2 && Array.isArray(parsed.snapshots)) {
      storedAccountId = typeof parsed.account_id === 'string' ? parsed.account_id.trim() : '';
      rows = parsed.snapshots.filter(isStoredSnapshot);
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let dirty = false;
  if (accountId && accountId !== storedAccountId) {
    if (storedAccountId) rows = [];
    storedAccountId = accountId;
    dirty = true;
  }
  if (live) {
    const index = rows.findLastIndex((r) => r.observed_at <= live.observed_at);
    if (index < 0 || !sameSnapshot(rows[index], live)) {
      rows.splice(index + 1, 0, live);
      rows = rows.slice(-2000);
      dirty = true;
    }
  }
  if (dirty) {
    await writeLedgerJson(path, { version: 2, ...(storedAccountId ? { account_id: storedAccountId } : {}), snapshots: rows });
  }
  return rows;
}

const ledgerWrites = new Map<string, Promise<LiveCodexRateLimits[]>>();
async function readLedger(dataDir: string, live: LiveCodexRateLimits | null | Promise<LiveCodexRateLimits | null>, accountId: string) {
  const path = resolve(dataDir, 'quota-snapshots.json');
  const previous = ledgerWrites.get(path);
  const pending = Promise.all([previous?.catch(() => {}), live]).then(([, snapshot]) => updateLedger(path, snapshot, accountId));
  ledgerWrites.set(path, pending);
  try { return await pending; } finally {
    if (ledgerWrites.get(path) === pending) ledgerWrites.delete(path);
  }
}

async function parseRolloutStream(id: string, input: Readable): Promise<Rollout> {
  const rollout: Rollout = { id, firstTime: Infinity, samples: [] };
  let hasSessionId = false;
  let model = '';
  let baseline: UsageTotals | null = null;
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (rollout.firstTime !== Infinity && !line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) continue;
      let row;
      try { row = record(JSON.parse(line)); } catch { continue; }
      const p = record(row.payload);
      const time = Date.parse(String(row.timestamp));
      if (Number.isFinite(time)) rollout.firstTime = Math.min(rollout.firstTime, time);
      if (row.type === 'session_meta' || row.type === 'turn_context') {
        if (row.type === 'session_meta' && typeof p.id === 'string' && p.id) {
          if (!hasSessionId) {
            rollout.id = p.id;
            hasSessionId = true;
          } else if (p.id !== rollout.id) {
            continue;
          }
        }
        const next = p.model ?? record(record(p.collaboration_mode).settings).model;
        if (typeof next === 'string' && next) model = next;
        continue;
      }
      if (row.type !== 'event_msg' || p.type !== 'token_count' || !Number.isFinite(time)) continue;
      const info = record(p.info);
      const rawTotals = info.total_token_usage;
      const totals = rawTotals ? zeroUsage() : null;
      if (totals) {
        const totalsRec = record(rawTotals);
        for (const key of Object.keys(totals) as (keyof UsageTotals)[]) totals[key] = number(totalsRec[key]);
        if (!baseline && Object.values(totals).some((v) => v > 0)) {
          baseline = zeroUsage();
          if (info.last_token_usage && typeof info.last_token_usage === 'object') {
            const lastRec = record(info.last_token_usage);
            for (const key of Object.keys(baseline) as (keyof UsageTotals)[]) {
              if (isFiniteNumber(lastRec[key])) baseline[key] = Math.max(0, totals[key] - number(lastRec[key]));
            }
          }
        }
        if (baseline) {
          for (const key of Object.keys(totals) as (keyof UsageTotals)[]) {
            totals[key] = Math.max(0, totals[key] - baseline[key]);
          }
        }
      }
      rollout.samples.push({ time, model, totals, observation: parseObservation(p.rate_limits, time) });
    }
  } finally {
    input.destroy();
  }
  return rollout;
}

let missingZstd = false;
async function parseRollout(path: string): Promise<Rollout> {
  if (!path.endsWith('.zst')) return parseRolloutStream(path, createReadStream(path));
  const id = path.slice(0, -4);
  if (typeof zlib.createZstdDecompress === 'function') {
    return parseRolloutStream(id, createReadStream(path).compose(zlib.createZstdDecompress()));
  }
  const child = spawn('zstd', ['-dc', '--', path], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const [rollout, [code]] = await Promise.all([parseRolloutStream(id, child.stdout), once(child, 'close')]);
    if (code !== 0) throw new Error('Invalid zstd rollout');
    return rollout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') missingZstd = true;
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

function fileEntry(path: string, size: number, mtimeMs: number, rollout: Rollout): FileCache {
  const start = Number.isFinite(rollout.firstTime) ? rollout.firstTime : mtimeMs;
  const lastTime = rollout.samples.reduce((latest, s) => Math.max(latest, s.time), start);
  return { ...rollout, path, size, mtimeMs, lastTime };
}

async function scan(dir: string, cachedFiles: RolloutFiles, found: RolloutFiles): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await scan(path, cachedFiles, found);
    } else if (entry.isFile() && (entry.name.endsWith('.jsonl') || (!missingZstd && entry.name.endsWith('.jsonl.zst')))) {
      try {
        const { size, mtimeMs } = await stat(path);
        let cached = cachedFiles.get(path);
        if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs) {
          cached = fileEntry(path, size, mtimeMs, await parseRollout(path));
        }
        found.set(path, cached);
      } catch {
        // retry next poll
      }
    }
  }
}

function dayAt(now: number, offset: number): Date {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
}

function dayKey(d: Date): string {
  return [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

function heatmap(now: number, daily: Map<string, ActivityDay>): CodexQuota['heatmap'] {
  const weeks = Array.from({ length: 5 }, () => Array<ActivityDay | null>(7).fill(null));
  const first = dayAt(now, -29);
  const firstKey = dayKey(first);
  const tokens = [...daily.values()].filter((d) => d.date >= firstKey && d.tokens > 0).map((d) => d.tokens).sort((a, b) => a - b);
  const cuts = [0.25, 0.5, 0.75].map((q) => tokens[Math.floor(q * tokens.length)]);
  let active_days = 0;
  for (let i = 0; i < 30; i += 1) {
    const date = dayAt(now, i - 29);
    const key = dayKey(date);
    const day = daily.get(key) ?? { date: key, tokens: 0, calls: 0, level: 0 };
    if (day.calls) {
      active_days += 1;
      day.level = 1 + cuts.filter((cut) => day.tokens > cut).length;
    }
    const offset = first.getDay() === 6 ? 5 : first.getDay();
    weeks[Math.floor((offset + i) / 7)][date.getDay()] = day;
  }
  return { weeks, active_days };
}

function change(value: number | null, baseline: number | null): number | null {
  return value != null && baseline != null && baseline > 0 ? (value / baseline - 1) * 100 : null;
}

function sameCycleReset(active: Cycle, window: Window, kind: Kind): boolean {
  const drift = Math.abs(active.resets_at - window.resets_at);
  if (drift <= RESET_DRIFT) return true;
  const inferredStart = window.resets_at - window.window_minutes * 60_000;
  return kind === 'weekly' && drift <= 10 * 60_000 && inferredStart < active.lastObsTime - RESET_DRIFT;
}

function findEarlierCycle(cycles: Cycle[], window: Window, kind: Kind): Cycle | undefined {
  for (let i = cycles.length - 2; i >= 0; i -= 1) {
    if (sameCycleReset(cycles[i], window, kind)) return cycles[i];
  }
}

function splitCycles(samples: SessionSample[], kind: Kind, now: number, redeemedTimes: number[] = []) {
  const observations = samples.flatMap((sample) => {
    const window = sample.observation?.[kind];
    return window ? [{ sample, window }] : [];
  });
  const cycles: Cycle[] = [];
  const owners = new Map<SessionSample, Cycle>();
  const stale = new Set<SessionSample>();
  let active: Cycle | undefined;
  let latestWindow: Window | null = null;
  let latestObsTime: number | null = null;
  for (const [i, { sample, window }] of observations.entries()) {
    const { time } = sample;
    const { used_percent: used, resets_at: end } = window;
    let start = end - window.window_minutes * 60_000;
    if (active && end < active.resets_at && window.window_minutes >= active.window_minutes && !sameCycleReset(active, window, kind)) {
      const staleOwner = findEarlierCycle(cycles, window, kind);
      if (staleOwner) {
        if (used > staleOwner.peakUsed) {
          staleOwner.peakUsed = used;
          const point = { ms: Math.min(time, staleOwner.ended_at ?? time), used: used / 100 };
          // A prior sample can already be past the scheduled end.
          const index = staleOwner.points.findLastIndex(p => p.ms <= point.ms);
          staleOwner.points.splice(index + 1, 0, point);
        }
        owners.set(sample, staleOwner);
      }
      stale.add(sample);
      continue;
    }
    const redeemedAt = active
      ? redeemedTimes.find((t) => t > active!.lastObsTime && t <= time)
      : undefined;
    if (active && active.peakUsed === 0 && redeemedAt === undefined && time < active.resets_at && end >= active.resets_at
      && (isUnactivatedRollingWindow(window, time) || (used > 0 && start <= time + 15 * 60_000 && start >= active.start_at - RESET_DRIFT))) {
      active.resets_at = end;
      active.start_at = Math.max(active.start_at, cycles.at(-2)?.ended_at ?? -Infinity);
    } else if (active && !sameCycleReset(active, window, kind)) {
      const early = time < active.resets_at - 3_600_000;
      active.ended_at = early ? time : active.resets_at;
      active.reset_reason = redeemedAt !== undefined ? 'manual' : (early ? 'early' : 'scheduled');
      start = Math.max(active.ended_at, early ? Math.min(start, time) : start);
      active = undefined;
    } else if (active && redeemedAt !== undefined) {
      active.ended_at = redeemedAt;
      active.reset_reason = 'manual';
      start = redeemedAt;
      active = undefined;
    } else if (active && (active.peakUsed - used >= 5 || (used === 0 && active.peakUsed >= 3))) {
      let rebound = false;
      for (let j = i + 1; j < observations.length; j += 1) {
        const next = observations[j];
        if (next.sample.time > time + RESET_DRIFT) break;
        if (!sameCycleReset(active, next.window, kind)) {
          if (next.window.resets_at < active.resets_at) continue;
          break;
        }
        if (next.window.used_percent >= active.peakUsed - 1) {
          rebound = true;
          break;
        }
      }
      if (rebound) {
        owners.set(sample, active);
        continue;
      }
      active.ended_at = active.lastObsTime;
      active.reset_reason = 'manual';
      start = time;
      active = undefined;
    }
    if (!active) {
      active = {
        start_at: start, resets_at: end, window_minutes: window.window_minutes, ended_at: null, reset_reason: null,
        peakUsed: 0, lastUsed: 0, lastObsTime: time, points: [], calls: [],
      };
      cycles.push(active);
    }
    active.peakUsed = Math.max(active.peakUsed, used);
    active.lastUsed = used;
    active.lastObsTime = time;
    active.points.push({ ms: time, used: used / 100 });
    owners.set(sample, active);
    latestWindow = window;
    latestObsTime = time;
  }
  if (active && active.resets_at <= now) {
    active.ended_at = active.resets_at;
    active.reset_reason = 'scheduled';
  }
  return { cycles, owners, latestWindow, latestObsTime, stale };
}

type DisplaySpan = {
  start: number; end: number; delta: number; firstCall: number; pastCall: number;
  external: boolean; gap: boolean; valley: boolean;
};

const round = (n: number, places: number) => Number(n.toFixed(places));

function rawSpans(cycle: Cycle): DisplaySpan[] {
  const points = cycle.points.slice();
  if (points[0].used > 0 && points[0].ms > cycle.start_at) points.unshift({ ms: cycle.start_at, used: 0 });
  const suffixMin = new Array<number>(points.length + 1);
  suffixMin[points.length] = Infinity;
  for (let i = points.length - 1; i >= 0; i -= 1) suffixMin[i] = Math.min(points[i].used, suffixMin[i + 1]);

  const spans: DisplaySpan[] = [];
  let previous = points[0];
  let rawIndex = 0;
  let callIndex = 0;
  for (let i = 1; i < points.length; i += 1) {
    const point = points[i];
    if (point.used > suffixMin[i + 1] + 1e-6 || point.used <= previous.used + 1e-6) continue;
    const start = previous.ms;
    const end = point.ms;
    while (rawIndex < points.length && points[rawIndex].ms <= start) rawIndex += 1;
    const interior = rawIndex < points.length && points[rawIndex].ms < end;
    while (callIndex < cycle.calls.length && (cycle.calls[callIndex].time < start
      || (previous.used > 0 && cycle.calls[callIndex].time === start))) callIndex += 1;
    const firstCall = callIndex;
    while (callIndex < cycle.calls.length && cycle.calls[callIndex].time <= end) callIndex += 1;
    const delta = round(point.used - previous.used, 6);
    const external = firstCall === callIndex && delta >= 0.005;
    spans.push({
      start, end, delta, firstCall, pastCall: callIndex, external,
      gap: !external && end - start >= 2 * 3_600_000 && !interior && delta >= 0.005,
      valley: points[i - 1].used > point.used + 1e-6,
    });
    previous = point;
  }
  return spans;
}

function mergeSpans(raw: DisplaySpan[]): DisplaySpan[] {
  const total = raw.reduce((sum, s) => sum + s.delta, 0);
  const threshold = Math.max(0.04, Math.min(0.08, total / 10));
  const merged: DisplaySpan[] = [];
  let cur: DisplaySpan | undefined;
  function extend(span: DisplaySpan, next: DisplaySpan) {
    span.end = next.end;
    span.delta = round(span.delta + next.delta, 6);
    span.pastCall = next.pastCall;
    span.valley = next.valley;
  }
  for (const [i, span] of raw.entries()) {
    if (span.external || span.gap) {
      if (cur) merged.push(cur);
      cur = undefined;
      merged.push(span);
      continue;
    }
    if (cur) extend(cur, span);
    else cur = { ...span };
    if (cur.delta < threshold) continue;
    let nearValley = false;
    let extra = 0;
    for (let j = i + 1; !span.valley && j <= i + 2 && j < raw.length; j += 1) {
      const next = raw[j];
      extra += next.delta;
      if (next.external || next.gap || extra > 0.015 + 1e-6) break;
      if (next.valley) { nearValley = true; break; }
    }
    if (!nearValley) {
      merged.push(cur);
      cur = undefined;
    }
  }
  if (cur) {
    const last = merged.at(-1);
    if (cur.delta < 0.03 && last && !last.gap && !last.external) extend(last, cur);
    else merged.push(cur);
  }
  return merged;
}

function valueSegment(span: DisplaySpan, calls: Call[], one_sample: boolean): QuotaSegment {
  const minutes = new Map<number, Set<string>>();
  const models = new Map<string, number>();
  let cost_usd = 0;
  let cost_partial = false;
  let top_model: string | null = null;
  let topCost = 0;
  for (let i = span.firstCall; i < span.pastCall; i += 1) {
    const call = calls[i];
    const minute = Math.floor(call.time / 60_000);
    const sessions = minutes.get(minute) ?? new Set<string>();
    minutes.set(minute, sessions.add(call.sessionId));
    if (call.cost === null) { cost_partial = true; continue; }
    cost_usd += call.cost;
    const modelCost = (models.get(call.model) ?? 0) + call.cost;
    models.set(call.model, modelCost);
    if (call.model && modelCost > topCost) {
      top_model = call.model;
      topCost = modelCost;
    }
  }
  const sizes = Array.from(minutes.values(), (sessions) => sessions.size).sort((a, b) => a - b);
  const implied = !span.external && span.delta >= 0.003 && cost_usd > 0 ? round(cost_usd / span.delta, 2) : null;
  return {
    start_at: span.start, end_at: span.end, used_delta: span.delta, calls: span.pastCall - span.firstCall,
    cost_usd, cost_partial, top_model, peak_concurrency: sizes.at(-1) ?? 0,
    p90_concurrency: sizes[Math.floor((sizes.length - 1) * 0.9)] ?? 0,
    implied_weekly_usd: implied, kind: span.external ? 'external' : implied === null ? 'unvalued' : 'normal',
    low_confidence: !span.external && span.delta < 0.03, burn_ratio: null, is_gap: span.gap, one_sample,
  };
}

function drillDown(cycle: Cycle, result: QuotaCycle) {
  const raw = cycle.points.length > 1 ? rawSpans(cycle) : [];
  if (raw.length) {
    result.segments = mergeSpans(raw).map((s) => valueSegment(s, cycle.calls, false));
  } else if (result.used_percent > 0 || cycle.calls.length) {
    const delta = round(result.used_percent / 100, 6);
    result.segments = [valueSegment({
      start: cycle.start_at, end: cycle.lastObsTime, delta,
      firstCall: 0, pastCall: cycle.calls.length, external: !cycle.calls.length && delta >= 0.005,
      gap: false, valley: false,
    }, cycle.calls, true)];
  }
  const valued = result.segments.filter((s) => !s.low_confidence && s.implied_weekly_usd !== null);
  const regular = valued.filter((s) => !s.is_gap);
  const candidates = regular.length ? regular : valued;
  candidates.sort((a, b) => a.implied_weekly_usd! - b.implied_weekly_usd!);
  let remaining = candidates.reduce((sum, s) => sum + s.used_delta, 0) / 2;
  let baseline = result.capacity_usd;
  for (const s of candidates) {
    remaining -= s.used_delta;
    if (remaining <= 1e-9) { baseline = s.implied_weekly_usd; break; }
  }
  result.segment_baseline_usd = baseline;
  for (const s of result.segments) {
    if (!baseline || !s.implied_weekly_usd) continue;
    s.burn_ratio = round(baseline / s.implied_weekly_usd, 2);
    if (s.low_confidence) continue;
    if (s.burn_ratio >= 1.35) s.kind = 'surge';
    else if (s.burn_ratio <= 0.72) s.kind = 'slow';
  }
}

function cyclesOf(cycles: Cycle[], kind: Kind): QuotaCycle[] {
  const minUsed = kind === 'weekly' ? MIN_WEEKLY_VALUATION_USED : 1;
  let peak: number | null = null;
  let previous: number | null = null;
  return cycles.map((c) => {
    const { start_at, ended_at, resets_at, reset_reason } = c;
    const used = ended_at === null ? c.lastUsed : c.peakUsed;
    const duration = Math.max(0, (ended_at ?? resets_at) - start_at);
    const partial = c.calls.some((call) => call.cost === null);
    const priced = c.calls.some((call) => call.cost !== null);
    const spend = c.calls.reduce((sum, call) => sum + (call.cost ?? 0), 0);
    const capacity = priced && used >= minUsed ? spend * 100 / used : null;
    const result: QuotaCycle = {
      start_at, ended_at, resets_at, reset_reason, cycle_duration_ms: duration,
      early_reset: reset_reason === 'manual' || reset_reason === 'early' || (kind === 'weekly' && ended_at !== null && duration < 6.5 * DAY),
      used_percent: used, spend_usd: partial && !priced ? null : spend, cost_partial: partial,
      capacity_usd: capacity, previous_change_pct: change(capacity, previous),
      peak_change_pct: change(capacity, capacity === null ? peak : Math.max(peak ?? 0, capacity)),
      segments: [], segment_baseline_usd: null,
    };
    if (kind === 'weekly') drillDown(c, result);
    if (capacity !== null) peak = Math.max(peak ?? 0, capacity);
    if (capacity !== null) previous = capacity;
    return result;
  });
}

function summarize(
  rollouts: Iterable<Rollout>,
  now: number,
  home: string,
  snapshots: LiveCodexRateLimits[],
  liveSynced: boolean,
): CodexQuota {
  const historyFiles = Array.from(rollouts);
  const samples: SessionSample[] = historyFiles
    .flatMap((r) => r.samples.map((s) => ({ ...s, id: r.id })))
    .filter((s) => s.time <= now);
  let resetCredits: QuotaResetCredits | null = null;
  const redeemedSet = new Set<number>();
  for (const snapshot of snapshots) {
    if (snapshot.observed_at > now) continue;
    resetCredits = snapshot.reset_credits ?? resetCredits;
    for (const c of snapshot.reset_credits?.credits ?? []) {
      if (c.redeemed_at !== null && c.redeemed_at <= now) redeemedSet.add(c.redeemed_at);
    }
    samples.push({ time: snapshot.observed_at, observation: snapshot.observation, totals: null, model: '', id: '' });
  }
  const redeemedTimes = [...redeemedSet].sort((a, b) => a - b);
  samples.sort((a, b) => a.time - b.time);
  const intervals = {
    weekly: splitCycles(samples, 'weekly', now, redeemedTimes),
    five_hour: splitCycles(samples, 'five_hour', now, redeemedTimes),
  };
  let latest: Observation | null = null;
  let observed_at: number | null = null;
  const emptyOverview = (): QuotaOverview => ({
    ...zeroUsage(), total_tokens: 0, calls: 0, sessions: 0, spend_usd: 0, cost_partial: false, weekly_percent: null,
  });
  const overview = { today: emptyOverview(), '7d': emptyOverview(), '30d': emptyOverview(), all: emptyOverview() };
  const cutoffs = { today: +dayAt(now, 0), '7d': +dayAt(now, -6), '30d': +dayAt(now, -29), all: -Infinity };
  const sessions = { today: new Set<string>(), '7d': new Set<string>(), '30d': new Set<string>(), all: new Set<string>() };
  for (const sample of samples) {
    if (sample.observation && !intervals.weekly.stale.has(sample) && !intervals.five_hour.stale.has(sample)) {
      latest = sample.observation;
      observed_at = sample.time;
    }
  }
  for (const cycle of intervals.weekly.cycles) {
    let peak = 0;
    for (const point of cycle.points) {
      const next = Math.max(peak, round(point.used * 100, 10));
      for (const range of ranges) {
        if (point.ms >= cutoffs[range]) overview[range].weekly_percent = (overview[range].weekly_percent ?? 0) + (next - peak);
      }
      peak = next;
    }
  }

  const cursor = { weekly: 0, five_hour: 0 };
  const daily = new Map<string, ActivityDay>();
  const hourly_today = Array.from({ length: 24 }, (_, hour) => ({ hour, calls: 0, tokens: 0 }));
  const highWater = new Map<string, UsageTotals>();
  for (const s of samples) {
    if (!s.totals) continue;
    const prev = highWater.get(s.id) ?? zeroUsage();
    const delta = zeroUsage();
    for (const key of Object.keys(delta) as (keyof UsageTotals)[]) {
      delta[key] = Math.max(0, s.totals[key] - prev[key]);
      prev[key] += delta[key];
    }
    highWater.set(s.id, prev);
    if (!(delta.input_tokens || delta.output_tokens)) continue;
    delta.cached_input_tokens = Math.min(delta.input_tokens, delta.cached_input_tokens);
    const input = delta.input_tokens - delta.cached_input_tokens;
    const tokens = input + delta.output_tokens;
    const slug = s.model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    const price = Object.hasOwn(prices, slug) ? prices[slug] : null;
    const cost = price ? (input * price[0] + delta.cached_input_tokens * price[1] + delta.output_tokens * price[2]) / 1e6 : null;
    for (const range of ranges) {
      if (s.time < cutoffs[range]) continue;
      const o = overview[range];
      for (const key of Object.keys(delta) as (keyof UsageTotals)[]) o[key] += delta[key];
      o.total_tokens += tokens;
      o.calls += 1;
      o.sessions = sessions[range].add(s.id).size;
      if (cost === null) {
        if (o.calls === 1) o.spend_usd = null;
        o.cost_partial = true;
      } else {
        o.spend_usd = (o.spend_usd ?? 0) + cost;
      }
    }
    const localTime = new Date(s.time);
    const date = dayKey(localTime);
    const day = daily.get(date) ?? { date, tokens: 0, calls: 0, level: 0 };
    day.calls += 1;
    day.tokens += tokens;
    daily.set(date, day);
    if (s.time >= cutoffs.today) {
      const hour = hourly_today[localTime.getHours()];
      hour.calls += 1;
      hour.tokens += tokens;
    }
    const call: Call = { time: s.time, sessionId: s.id, model: s.model, cost };
    for (const kind of kinds) {
      const { cycles, owners } = intervals[kind];
      const explicit = owners.get(s);
      while (cursor[kind] < cycles.length) {
        const c = cycles[cursor[kind]];
        if (s.time < (c.ended_at ?? c.resets_at)) break;
        cursor[kind] += 1;
      }
      const c = explicit ?? cycles[cursor[kind]];
      if (!c || s.time < c.start_at) continue;
      const end = c.ended_at ?? c.resets_at;
      if (explicit || s.time < end) c.calls.push(call);
    }
  }

  const history: CodexQuota['daily'] = [];
  const first = historyFiles.reduce((time, r) => Math.min(time, r.firstTime), Math.min(samples[0]?.time ?? now, cutoffs['30d']));
  for (const d = dayAt(first, 0); +d <= cutoffs.today; d.setDate(d.getDate() + 1)) {
    const date = dayKey(d);
    const day = daily.get(date);
    history.push({ date, tokens: day?.tokens ?? 0, calls: day?.calls ?? 0 });
  }
  const cycles = cyclesOf(intervals.weekly.cycles, 'weekly');
  function limit(w: Window | null | undefined, list: QuotaCycle[]): QuotaLimit | null {
    const cycle = list.at(-1);
    if (!cycle || !w) return null;
    return {
      ...cycle, ...w, resets_at: cycle.resets_at, remaining_percent: 100 - w.used_percent,
      reset_in_seconds: Math.max(0, Math.ceil((cycle.resets_at - now) / 1000)),
    };
  }
  return {
    observed_at,
    plan_type: latest?.plan_type ?? null,
    credits: latest?.credits ?? null,
    weekly: latest?.weekly ? limit(intervals.weekly.latestWindow, cycles) : null,
    five_hour: latest?.five_hour ? limit(intervals.five_hour.latestWindow, cyclesOf(intervals.five_hour.cycles, 'five_hour')) : null,
    daily: history,
    hourly_today,
    reset_credits: resetCredits,
    live_synced: liveSynced,
    cycles,
    overview,
    heatmap: heatmap(now, daily),
    models_catalog: readCodexModelsCatalog(join(home, 'models_cache.json')),
  };
}

const memoryFiles = new Map<string, RolloutFiles>();
const scans = new Map<string, Promise<RolloutFiles>>();
function readSessionFiles(dirs: string[]): Promise<RolloutFiles> {
  const key = JSON.stringify(dirs);
  let pending = scans.get(key);
  if (!pending) {
    const found: RolloutFiles = new Map();
    const prev = memoryFiles.get(key) ?? new Map();
    pending = (async () => {
      for (const dir of dirs) {
        await scan(dir, prev, found);
      }
      memoryFiles.set(key, found);
      return found;
    })().finally(() => scans.delete(key));
    scans.set(key, pending);
  }
  return pending;
}

const USAGE_LEDGER_VERSION = 2;
const LEDGER_FLUSH_INTERVAL_MS = 5 * 60_000;

type UsageLedger = {
  accountId: string;
  byId: RolloutFiles;
  byPath: RolloutFiles;
  unflushedIds: Set<string>;
  dirty: boolean;
  migrating: boolean;
  accountSwitched: boolean;
  lastFlushedAt: number;
  pending: Promise<void>;
};

function validSample(value: unknown): value is Sample {
  const s = record(value);
  if (!Number.isFinite(s.time) || typeof s.model !== 'string') return false;
  if (s.totals !== null && !Object.keys(zeroUsage()).every((key) => Number.isFinite(record(s.totals)[key]))) return false;
  if (s.observation === null) return true;
  const obs = record(s.observation);
  const credits = record(obs.credits);
  return validWindows(obs) && (obs.plan_type === null || typeof obs.plan_type === 'string')
    && (obs.credits === null || ((credits.balance === null || typeof credits.balance === 'string')
      && typeof credits.unlimited === 'boolean' && typeof credits.has_credits === 'boolean'));
}

async function loadUsageLedger(path: string): Promise<UsageLedger> {
  const ledger: UsageLedger = {
    accountId: '', byId: new Map(), byPath: new Map(), unflushedIds: new Set(), dirty: false, migrating: false,
    accountSwitched: false, lastFlushedAt: -Infinity, pending: Promise.resolve(),
  };
  try {
    const raw = record(JSON.parse(await readFile(path, 'utf8')));
    const version = raw.version;
    if ((version !== 1 && version !== USAGE_LEDGER_VERSION) || !raw.rollouts || typeof raw.rollouts !== 'object' || Array.isArray(raw.rollouts)) {
      throw new SyntaxError('Invalid usage ledger');
    }
    ledger.accountId = typeof raw.account_id === 'string' ? raw.account_id.trim() : '';
    const migrating = version < USAGE_LEDGER_VERSION;
    for (const [id, value] of Object.entries(raw.rollouts)) {
      const row = record(value);
      if (!id || typeof row.path !== 'string' || !isFiniteNumber(row.size) || !isFiniteNumber(row.mtimeMs)
        || (row.firstTime !== null && !isFiniteNumber(row.firstTime))
        || !Array.isArray(row.samples) || !row.samples.every(validSample)) {
        throw new SyntaxError('Invalid usage ledger entry');
      }
      const entry = fileEntry(row.path, row.size, row.mtimeMs, { id, firstTime: row.firstTime ?? Infinity, samples: row.samples });
      ledger.byId.set(id, entry);
      if (!migrating) ledger.byPath.set(entry.path, entry);
    }
    if (migrating) {
      ledger.dirty = true;
      ledger.migrating = true;
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      ledger.accountId = '';
      ledger.byId.clear();
      ledger.byPath.clear();
      ledger.dirty = true;
      ledger.migrating = false;
    } else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return ledger;
}

function preferRollout(candidate: FileCache, current: FileCache): boolean {
  if (candidate.samples.length !== current.samples.length) return candidate.samples.length > current.samples.length;
  if (candidate.lastTime !== current.lastTime) return candidate.lastTime > current.lastTime;
  return candidate.mtimeMs > current.mtimeMs;
}

function shouldAdoptDiskRollout(disk: FileCache, mem: FileCache): boolean {
  if (disk.lastTime !== mem.lastTime) return disk.lastTime > mem.lastTime;
  if (disk.mtimeMs !== mem.mtimeMs) return disk.mtimeMs > mem.mtimeMs;
  if (disk.samples.length !== mem.samples.length) return disk.samples.length > mem.samples.length;
  return disk.size > mem.size;
}

async function persistUsageLedger(path: string, ledger: UsageLedger, now: number): Promise<void> {
  let skippedForeignAccount = false;
  withFileLock(path, () => {
    const cutoff = now - 400 * DAY;
    const merged = new Map(ledger.byId);
    if (existsSync(path)) {
      try {
        const raw = record(JSON.parse(readFileSync(path, 'utf8')));
        const diskAccountId = typeof raw.account_id === 'string' ? raw.account_id.trim() : '';
        if (raw.version === USAGE_LEDGER_VERSION && diskAccountId && ledger.accountId && diskAccountId !== ledger.accountId && !ledger.accountSwitched) {
          skippedForeignAccount = true;
          return;
        }
        if (raw.version === USAGE_LEDGER_VERSION && diskAccountId === ledger.accountId && raw.rollouts && typeof raw.rollouts === 'object' && !Array.isArray(raw.rollouts)) {
          for (const [id, value] of Object.entries(raw.rollouts)) {
            const row = record(value);
            if (!id || typeof row.path !== 'string' || !isFiniteNumber(row.size) || !isFiniteNumber(row.mtimeMs)
              || (row.firstTime !== null && !isFiniteNumber(row.firstTime))
              || !Array.isArray(row.samples) || !row.samples.every(validSample)) continue;
            const diskEntry = fileEntry(row.path, row.size, row.mtimeMs, { id, firstTime: row.firstTime ?? Infinity, samples: row.samples });
            if (diskEntry.lastTime < cutoff) continue;
            const memEntry = merged.get(id);
            if (!memEntry || shouldAdoptDiskRollout(diskEntry, memEntry)) {
              merged.set(id, diskEntry);
              ledger.byId.set(id, diskEntry);
              ledger.byPath.set(diskEntry.path, diskEntry);
            }
          }
        }
      } catch {
        // Ignore malformed on-disk ledger and publish the in-memory ledger cleanly.
      }
    }
    const rollouts = Object.fromEntries(Array.from(merged, ([id, { path: p, size, mtimeMs, firstTime, samples }]) =>
      [id, { path: p, size, mtimeMs, firstTime, samples }]));
    atomicWriteText(path, JSON.stringify({
      version: USAGE_LEDGER_VERSION,
      ...(ledger.accountId ? { account_id: ledger.accountId } : {}),
      rollouts,
    }));
  });
  ledger.lastFlushedAt = now;
  ledger.dirty = false;
  ledger.migrating = false;
  if (!skippedForeignAccount) ledger.accountSwitched = false;
  ledger.unflushedIds.clear();
}

async function scanUsageLedger(ledger: UsageLedger, path: string, dirs: string[], now: number, accountId: string, flushIntervalMs: number): Promise<RolloutFiles> {
  if (accountId && ledger.accountId !== accountId) {
    if (ledger.accountId) {
      ledger.byId.clear();
      ledger.byPath.clear();
      ledger.unflushedIds.clear();
      ledger.accountSwitched = true;
      // Flush the switched account immediately, including on retry after a failed write.
      ledger.lastFlushedAt = -Infinity;
    }
    ledger.accountId = accountId;
    ledger.dirty = true;
  }
  const found: RolloutFiles = new Map();
  for (const dir of dirs) {
    await scan(dir, ledger.byPath, found);
  }
  const next = new Map(ledger.byId);
  const cutoff = now - 400 * DAY;
  for (const [id, previous] of next) {
    const current = found.get(previous.path) ?? (ledger.migrating ? found.get(previous.path + '.zst') : undefined);
    if (ledger.migrating && current) {
      next.delete(id);
      continue;
    }
    const entry = current?.id === id ? current : previous;
    if (entry.lastTime < cutoff) next.delete(id);
    else next.set(id, entry);
  }
  for (const entry of found.values()) {
    if (entry.lastTime < cutoff) continue;
    const best = next.get(entry.id);
    if (!best || preferRollout(entry, best)) next.set(entry.id, entry);
  }
  for (const [id, entry] of next) {
    if (ledger.byId.get(id) !== entry) {
      ledger.dirty = true;
      ledger.unflushedIds.add(id);
    }
  }
  const lostUnflushedSource = [...ledger.unflushedIds].some((id) => {
    const entry = next.get(id);
    return Boolean(entry && !found.has(entry.path));
  });
  for (const [, entry] of next) {
    if (!found.has(entry.path)) found.set(entry.path, entry);
  }
  ledger.byPath = found;
  if (next.size !== ledger.byId.size) ledger.dirty = true;
  ledger.byId = next;
  if (ledger.dirty && (ledger.migrating || lostUnflushedSource || ledger.lastFlushedAt === -Infinity || now - ledger.lastFlushedAt >= flushIntervalMs)) {
    await persistUsageLedger(path, ledger, now);
  }
  return next;
}

const usageLedgers = new Map<string, Promise<UsageLedger>>();

export async function flushUsageLedgers(now = Date.now()): Promise<void> {
  await Promise.all(Array.from(usageLedgers.entries(), async ([path, loading]) => {
    try {
      const ledger = await loading;
      const work = ledger.pending.then(async () => {
        if (ledger.dirty) await persistUsageLedger(path, ledger, now);
      });
      ledger.pending = work.then(() => {}, () => {});
      await work;
    } catch {
      // Ignore failed ledger loads during shutdown flush.
    }
  }));
}
async function readUsageLedger(dataDir: string, dirs: string[], now: number, accountId: string, flushIntervalMs: number): Promise<RolloutFiles> {
  const path = resolve(dataDir, 'usage-ledger.json');
  let loading = usageLedgers.get(path);
  if (!loading) {
    loading = loadUsageLedger(path).catch((error) => { usageLedgers.delete(path); throw error; });
    usageLedgers.set(path, loading);
  }
  const ledger = await loading;
  const pending = ledger.pending.then(() => scanUsageLedger(ledger, path, dirs, now, accountId, flushIntervalMs));
  ledger.pending = pending.then(() => {}, () => {});
  return pending;
}

export async function readCodexQuota(now = Date.now(), options: ReadCodexQuotaOptions = {}): Promise<CodexQuota> {
  const liveQuery = options.liveSnapshot !== undefined
    ? options.liveSnapshot
    : (options.skipLive ? null : readLiveCodexRateLimits(options));
  const home = options.codexHome || resolveCodexHome(process.env, options.dataDir);
  const ledgerDir = options.accountLedgerId === undefined ? options.dataDir
    : getCodexAccountLedgerDir(options.dataDir ?? resolveDataDir(), options.accountLedgerId);
  const { dirs, accountId } = resolveQuotaSessionDirs(home, process.env, options.hostCodexHome);
  const flushIntervalMs = options.ledgerFlushIntervalMs ?? LEDGER_FLUSH_INTERVAL_MS;
  const rollouts = ledgerDir ? readUsageLedger(ledgerDir, dirs, now, accountId, flushIntervalMs) : readSessionFiles(dirs);
  const ledgerRows: Promise<LiveCodexRateLimits[]> = ledgerDir
    ? readLedger(ledgerDir, liveQuery, accountId)
    : Promise.resolve([]);
  const [found, live, snapshots] = await Promise.all([rollouts, liveQuery, ledgerRows]);
  if (live && !snapshots.some((s) => s.observed_at === live.observed_at && isDeepStrictEqual(s, live))) {
    snapshots.push(live);
    snapshots.sort((a, b) => a.observed_at - b.observed_at);
  }
  const effectiveNow = live && options.liveSnapshot === undefined ? Math.max(now, live.observed_at) : now;
  return summarize(found.values(), effectiveNow, home, snapshots, live !== null);
}

export function toCodexAccountQuotaSummary(quota: CodexQuota): CodexAccountQuotaSummary {
  function window(limit: QuotaLimit | null) {
    if (!limit) return null;
    const { used_percent, remaining_percent, resets_at, window_minutes } = limit;
    return { used_percent, remaining_percent, resets_at, window_minutes };
  }
  return {
    observed_at: quota.observed_at, plan_type: quota.plan_type,
    unlimited: quota.credits?.unlimited, has_credits: quota.credits?.has_credits,
    five_hour: window(quota.five_hour), weekly: window(quota.weekly),
  };
}

type AccountQuotaOptions = Omit<ReadCodexQuotaOptions, 'codexHome' | 'accountLedgerId' | 'dataDir'> & { now?: number };

export async function readCodexAccountQuota(dataDir: string, accountId: string, opts: AccountQuotaOptions = {}) {
  const quota = await readCodexQuota(opts.now, {
    ...opts, dataDir, codexHome: getCodexAccountHomeDir(dataDir, accountId), accountLedgerId: accountId,
  });
  updateCodexAccountQuota(dataDir, accountId, toCodexAccountQuotaSummary(quota));
  return quota;
}

export async function readAllCodexAccountsQuota(dataDir: string, opts: AccountQuotaOptions = {}): Promise<Record<string, CodexQuota>> {
  const { accounts } = loadCodexAccountsStore(dataDir);
  const entries = await Promise.all(accounts.map(async ({ id }) => [id, await readCodexAccountQuota(dataDir, id, opts)] as const));
  return Object.fromEntries(entries);
}
