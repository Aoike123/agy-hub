import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isCodexFeatureWarning } from '../backends/codex.js';
import { appendJsonlRecord, atomicWriteText } from './fs-atomic.js';
import {
  assertSafeRunId,
  getHistoryFilePath,
  getPendingDirPath,
  getRunEventsFilePath,
  getRunFinalOutputPath,
  resolveDataDir,
} from './paths.js';
import type {
  BackendId,
  DshSessionMode,
  GatewayProtocol,
  HistoryRecord as BaseHistoryRecord,
  ResponseMode,
  RunStatus,
  StreamEvent,
  StreamImageRef,
  UsageTotals,
} from './types.js';

const WORK_EVENT_KINDS = new Set(['step', 'reasoning', 'command', 'command_output', 'status']);
const OVERFLOW_FILE_RE = /^\.\.\.\s+\(\+(\d+)\s+more\)$/;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_SUMMARY_CHARS = 4096;

type HistoryRecord = BaseHistoryRecord & { summary_truncated?: boolean };

export interface WorkedBlock {
  id: string;
  phase_id: string;
  label: string;
  duration_ms: number;
  start_seq: number;
  end_seq: number;
  event_count: number;
  events: StreamEvent[];
}

export interface SessionTurnNode {
  codex_account_id?: string;
  dsh_pool_id?: string;
  dsh_pool_member_id?: string;
  account_switched?: boolean;
  previous_session_id?: string;
  run_id: string;
  timestamp: string;
  finished_at: string;
  duration_ms: number;
  status: RunStatus;
  source: string;
  backend: BackendId;
  gateway_id: string;
  protocol: GatewayProtocol;
  dsh_session_mode?: DshSessionMode;
  responsibility_id?: string;
  title: string;
  title_source: string;
  prompt_preview: string;
  cd: string;
  conversation_id: string;
  usage: UsageTotals | null;
  session_id: string;
  parent_session_id: string;
  is_continuation: boolean;
  mode: string;
  model: string;
  reasoning_effort: string;
  sandbox: string;
  changed_files: string[];
  changed_files_count: number;
  summary: string;
  summary_preview: string;
  summary_truncated?: boolean;
  error: string;
  events_file: string;
}

export interface SessionTreeNode {
  session_key: string;
  cd: string;
  conversation_ids: string[];
  usage_totals: UsageTotals | null;
  session_id: string;
  title: string;
  source: string;
  backend: BackendId;
  gateway_id: string;
  status: RunStatus;
  latest_timestamp: string;
  total_duration_ms: number;
  turn_count: number;
  latest_run_id: string;
  changed_files_count: number;
  runs: SessionTurnNode[];
}

export interface StatsRecentRun {
  run_id: string;
  timestamp: string;
  duration_ms: number;
  source: string;
  backend: BackendId;
  gateway_id: string;
  status: RunStatus;
  session_id: string;
  changed_files: string[];
  changed_files_count: number;
  title: string;
}

export interface StatsSummary {
  total_calls: number;
  by_source: Record<string, number>;
  by_backend: Record<string, number>;
  by_gateway: Record<string, number>;
  by_responsibility: Record<string, number>;
  by_model: Record<string, number>;
  by_effort: Record<string, number>;
  tokens_by_backend: Record<string, number>;
  tokens_by_model: Record<string, number>;
  daily_tokens: Array<{ date: string; tokens: number; calls: number }>;
  hourly_tokens_today: Array<{ hour: number; tokens: number; calls: number }>;
  cancelled_count: number;
  usage_totals: UsageTotals;
  cache_hit_rate: number;
  success_count: number;
  error_count: number;
  avg_duration_ms: number;
  recent_runs: StatsRecentRun[];
}

export interface RunDetailResponse {
  ok: boolean;
  run?: HistoryRecord;
  events: StreamEvent[];
  next_seq: number;
  events_rev?: number;
  reset?: boolean;
  worked_blocks: WorkedBlock[];
  worked_blocks_omitted?: boolean;
  error?: string;
  message?: string;
}

export function utcIsoNow(): string {
  return new Date().toISOString();
}

export function makeRunId(): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

function compactTitleText(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, Math.max(0, maxLen - 3)).trimEnd() + '...';
}

export function stripMarkdownForTitle(rawLine: string): string {
  let s = String(rawLine || '').trim();
  if (!s) return '';
  s = s
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:>\s*)+/, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/\|/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

function isIgnorableMarkdownLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (/^```/.test(trimmed)) return true;
  if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed)) return true;
  if (/^[-*_]{3,}$/.test(trimmed)) return true;
  return false;
}

export function derivePromptTitle(prompt: string, maxLen = 80): string {
  const lines = String(prompt || '').split(/\r?\n/);
  let firstNonEmpty = '';
  for (const rawLine of lines) {
    if (isIgnorableMarkdownLine(rawLine)) continue;
    const cleaned = stripMarkdownForTitle(rawLine);
    if (!cleaned) continue;
    if (!firstNonEmpty) firstNonEmpty = cleaned;
    if (cleaned.length >= 6) return compactTitleText(cleaned, maxLen);
  }
  if (firstNonEmpty) return compactTitleText(firstNonEmpty, maxLen);
  return '';
}

export function firstSentenceSummary(summary: string, maxLen = 60): string {
  const lines = String(summary || '').split(/\r?\n/);
  const cleanedLines: string[] = [];
  for (const rawLine of lines) {
    if (isIgnorableMarkdownLine(rawLine)) continue;
    const cleaned = stripMarkdownForTitle(rawLine);
    if (cleaned) cleanedLines.push(cleaned);
  }
  const joined = cleanedLines.join('\n').trim();
  if (!joined) return '';
  const match = /[。！？.!?\n；;]/.exec(joined);
  const first = match ? joined.slice(0, match.index).trim() : joined;
  const candidate = first || joined;
  return compactTitleText(candidate, maxLen);
}

export function displayTitle(
  record: Pick<HistoryRecord, 'run_id' | 'status' | 'title' | 'title_source' | 'prompt_preview' | 'summary'>,
): string {
  const explicitSource = (record.title_source || '').trim();
  if (explicitSource) {
    if (record.title && record.title.trim()) return record.title.trim();
    const fromPrompt = derivePromptTitle(record.prompt_preview, 80);
    if (fromPrompt) return fromPrompt;
    return record.run_id || 'Delegate run';
  }
  if (record.status !== 'running' && record.summary && record.summary.trim()) {
    const fromSummary = firstSentenceSummary(record.summary, 60);
    if (fromSummary) return fromSummary;
  }
  const fromPrompt = derivePromptTitle(record.prompt_preview || record.title, 80);
  if (fromPrompt) return fromPrompt;
  return record.run_id || 'Delegate run';
}

function countChangedFiles(files: string[]): number {
  if (files.length === 0) return 0;
  const last = files[files.length - 1].trim();
  const m = OVERFLOW_FILE_RE.exec(last);
  return m ? (files.length - 1) + Number(m[1]) : files.length;
}

function normalizeString(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function normalizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((x): x is string => typeof x === 'string' && x.length > 0);
}

function normalizeStatus(val: unknown, eventName = 'run.finished'): RunStatus {
  if (val === 'running' || val === 'completed' || val === 'error' || val === 'timeout' || val === 'cancelled') {
    return val;
  }
  return eventName === 'run.started' ? 'running' : 'completed';
}

const USAGE_KEYS = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'] as const;

export function emptyUsage(): UsageTotals {
  return { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
}

function normalizeUsageTotals(usage: UsageTotals): UsageTotals {
  // Legacy DSH records stored uncached input and cache reads separately.
  return usage.cached_input_tokens > usage.input_tokens
    ? { ...usage, input_tokens: usage.input_tokens + usage.cached_input_tokens }
    : usage;
}

export function normalizeUsage(raw: unknown): UsageTotals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const usage = emptyUsage();
  let hasValue = false;
  for (const key of USAGE_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      usage[key] = Math.floor(value);
      hasValue = true;
    }
  }
  return hasValue ? normalizeUsageTotals(usage) : null;
}

function sumUsage(runs: { usage?: UsageTotals | null }[]): UsageTotals | null {
  let total: UsageTotals | null = null;
  for (const { usage } of runs) {
    if (!usage) continue;
    total ??= emptyUsage();
    const normalized = normalizeUsageTotals(usage);
    for (const key of USAGE_KEYS) total[key] += normalized[key];
  }
  return total;
}

function clampLimit(raw: unknown, def: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

function normalizeBackend(raw: unknown): BackendId {
  const s = normalizeString(raw, 'codex').trim().toLowerCase();
  return s === 'dsh' ? 'dsh' : 'codex';
}

function normalizeProtocol(raw: unknown): GatewayProtocol {
  const s = normalizeString(raw, 'native-oauth').trim().toLowerCase();
  if (s === 'openai-responses' || s === 'openai-completions' || s === 'anthropic-messages') {
    return s;
  }
  return 'native-oauth';
}

function normalizeDshSessionMode(raw: unknown): DshSessionMode | undefined {
  const s = normalizeString(raw).trim().toLowerCase();
  if (s === 'compact' || s === 'standard' || s === 'ptc') return s;
  return undefined;
}

function normalizeHistoryRecord(raw: Record<string, unknown>): HistoryRecord {
  const changedFiles = normalizeStringArray(raw.changed_files);
  const parsedCount = countChangedFiles(changedFiles);
  const eventName = normalizeString(raw.event, 'run.finished').trim() || 'run.finished';
  const durationMs =
    typeof raw.duration_ms === 'number' && Number.isFinite(raw.duration_ms) && raw.duration_ms >= 0
      ? raw.duration_ms
      : 0;
  const dshSessionMode = normalizeDshSessionMode(raw.dsh_session_mode);

  return {
    schema_version: typeof raw.schema_version === 'number' ? raw.schema_version : 1,
    event: eventName,
    run_id: normalizeString(raw.run_id).trim(),
    timestamp: normalizeString(raw.timestamp),
    finished_at: normalizeString(raw.finished_at),
    duration_ms: durationMs,
    status: normalizeStatus(raw.status, eventName),
    response_mode: raw.response_mode === 'full' || raw.response_mode === 'summary' ? raw.response_mode : undefined,
    source: normalizeString(raw.source, ''),
    backend: normalizeBackend(raw.backend),
    gateway_id: normalizeString(raw.gateway_id, 'codex-native').trim() || 'codex-native',
    protocol: normalizeProtocol(raw.protocol),
    codex_account_id: normalizeString(raw.codex_account_id) || undefined,
    dsh_pool_id: normalizeString(raw.dsh_pool_id) || undefined,
    dsh_pool_member_id: normalizeString(raw.dsh_pool_member_id) || undefined,
    account_switched: raw.account_switched === true || undefined,
    previous_session_id: normalizeString(raw.previous_session_id) || undefined,
    ...(dshSessionMode ? { dsh_session_mode: dshSessionMode } : {}),
    responsibility_id: normalizeString(raw.responsibility_id, '').trim() || undefined,
    title: normalizeString(raw.title),
    title_source: normalizeString(raw.title_source).trim(),
    prompt_preview: normalizeString(raw.prompt_preview),
    cd: normalizeString(raw.cd),
    conversation_id: normalizeString(raw.conversation_id).trim(),
    usage: normalizeUsage(raw.usage),
    session_id: normalizeString(raw.session_id).trim(),
    parent_session_id: normalizeString(raw.parent_session_id).trim(),
    is_continuation: Boolean(raw.is_continuation),
    mode: normalizeString(raw.mode, ''),
    model: normalizeString(raw.model),
    reasoning_effort: normalizeString(raw.reasoning_effort),
    sandbox: normalizeString(raw.sandbox),
    changed_files: changedFiles,
    changed_files_count:
      typeof raw.changed_files_count === 'number' && Number.isFinite(raw.changed_files_count) && raw.changed_files_count >= 0
        ? Math.max(Math.floor(raw.changed_files_count), parsedCount)
        : parsedCount,
    summary: normalizeString(raw.summary),
    ...(raw.summary_truncated === true ? { summary_truncated: true } : {}),
    error: normalizeString(raw.error),
    events_file: normalizeString(raw.events_file),
  };
}

function mergeHistoryRecords(prev: HistoryRecord, next: HistoryRecord): HistoryRecord {
  const pickNonEmpty = (a: string, b: string) => (b && b.trim() !== '' ? b : a);
  const changedFiles = next.changed_files.length > 0 ? next.changed_files : prev.changed_files;
  const explicitCount =
    next.changed_files.length > 0
      ? next.changed_files_count
      : Math.max(prev.changed_files_count, next.changed_files_count);
  const changedCount = Math.max(explicitCount, countChangedFiles(changedFiles));
  const isTerminal = next.event === 'run.finished' || next.status !== 'running';

  return {
    schema_version: next.schema_version || prev.schema_version || 1,
    event: pickNonEmpty(prev.event, next.event),
    run_id: pickNonEmpty(prev.run_id, next.run_id),
    timestamp: prev.timestamp || next.timestamp,
    finished_at: pickNonEmpty(prev.finished_at, next.finished_at),
    duration_ms: next.duration_ms > 0 || isTerminal ? next.duration_ms : prev.duration_ms,
    status: isTerminal ? next.status : (next.status || prev.status),
    response_mode: next.response_mode ?? prev.response_mode,
    source: pickNonEmpty(prev.source, next.source),
    backend: next.backend || prev.backend,
    gateway_id: pickNonEmpty(prev.gateway_id, next.gateway_id),
    protocol: next.protocol || prev.protocol,
    codex_account_id: next.codex_account_id ?? prev.codex_account_id,
    dsh_pool_id: next.dsh_pool_id ?? prev.dsh_pool_id,
    dsh_pool_member_id: next.dsh_pool_member_id ?? prev.dsh_pool_member_id,
    account_switched: next.account_switched ?? prev.account_switched,
    previous_session_id: next.previous_session_id ?? prev.previous_session_id,
    ...(next.dsh_session_mode ?? prev.dsh_session_mode ? { dsh_session_mode: next.dsh_session_mode ?? prev.dsh_session_mode } : {}),
    responsibility_id: pickNonEmpty(prev.responsibility_id || '', next.responsibility_id || '') || undefined,
    title: pickNonEmpty(prev.title, next.title),
    title_source: pickNonEmpty(prev.title_source ?? '', next.title_source ?? ''),
    prompt_preview: pickNonEmpty(prev.prompt_preview, next.prompt_preview),
    cd: pickNonEmpty(prev.cd, next.cd),
    conversation_id: pickNonEmpty(prev.conversation_id ?? '', next.conversation_id ?? ''),
    usage: next.usage ?? prev.usage ?? null,
    session_id: next.account_switched ? next.session_id : pickNonEmpty(prev.session_id, next.session_id),
    parent_session_id: next.account_switched ? next.parent_session_id : pickNonEmpty(prev.parent_session_id, next.parent_session_id),
    is_continuation: next.account_switched ? next.is_continuation : prev.is_continuation || next.is_continuation,
    mode: pickNonEmpty(prev.mode, next.mode),
    model: pickNonEmpty(prev.model, next.model),
    reasoning_effort: pickNonEmpty(prev.reasoning_effort, next.reasoning_effort),
    sandbox: pickNonEmpty(prev.sandbox, next.sandbox),
    changed_files: changedFiles,
    changed_files_count: changedCount,
    summary: next.summary || prev.summary,
    ...((next.summary ? next.summary_truncated : prev.summary_truncated) ? { summary_truncated: true } : {}),
    error: pickNonEmpty(prev.error, next.error),
    events_file: pickNonEmpty(prev.events_file, next.events_file),
  };
}

interface HistorySnapshot {
  stamp: string;
  runs: HistoryRecord[];
}

interface JsonlTail {
  ino: number;
  size: number;
  mtimeMs: number;
  offset: number;
  remainder: Buffer;
  droppingOversizedLine: boolean;
}

type FileStamp = Pick<JsonlTail, 'ino' | 'size' | 'mtimeMs'>;

function newJsonlTail({ ino, size, mtimeMs }: FileStamp): JsonlTail {
  return { ino, size, mtimeMs, offset: 0, remainder: Buffer.alloc(0), droppingOversizedLine: false };
}

function tailWasReplaced(tail: JsonlTail, { ino, size, mtimeMs }: FileStamp): boolean {
  return ino !== tail.ino || size < tail.offset || mtimeMs < tail.mtimeMs
    || (size === tail.offset && mtimeMs !== tail.mtimeMs);
}

function parseJsonlObject(bytes: Buffer): Record<string, unknown> | undefined {
  const line = bytes.toString('utf8').trim();
  if (!line) return;
  try {
    const obj = JSON.parse(line);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch { /* Ignore malformed or incomplete JSONL records. */ }
}

interface HistoryTail extends JsonlTail {
  byRunId: Map<string, HistoryRecord>;
  order: Map<string, number>;
  runs: HistoryRecord[];
  fullRuns?: HistoryRecord[];
  trailing?: { index: number; raw: HistoryRecord; run: HistoryRecord };
}

const historyCache = new Map<string, HistoryTail>();

function presentHistoryRecord(rec: HistoryRecord): HistoryRecord {
  return {
    ...rec,
    source: rec.source || 'delegate',
    mode: rec.mode || (process.platform === 'win32' ? 'windows' : 'posix'),
    title: displayTitle(rec),
  };
}

function parseHistoryRecord(bytes: Buffer): HistoryRecord | undefined {
  const raw = parseJsonlObject(bytes);
  if (!raw) return;
  const rec = normalizeHistoryRecord(raw);
  return rec.run_id ? rec : undefined;
}

function readHistoryTail(path: string, snapshot: HistoryTail, size: number): void {
  const dataDir = dirname(path);
  const cursor = { ...snapshot };
  const updates = new Map<string, HistoryRecord>();
  const fd = openSync(path, 'r');
  try {
    for (const line of readJsonlLines(fd, cursor, size)) {
      if (!line) continue;
      const rec = line.bytes === snapshot.remainder && snapshot.trailing
        ? snapshot.trailing.raw : parseHistoryRecord(line.bytes);
      if (!rec) continue;
      const prev = updates.get(rec.run_id) ?? snapshot.byRunId.get(rec.run_id);
      updates.set(rec.run_id, prev ? mergeHistoryRecords(prev, rec) : rec);
    }
  } finally {
    closeSync(fd);
  }
  // Publish complete records only after the read succeeds, replacing just the affected rows.
  for (const [id, rec] of updates) {
    const index = snapshot.order.get(id) ?? snapshot.runs.length;
    snapshot.order.set(id, index);
    snapshot.byRunId.set(id, rec);
    const run = presentHistoryRecord(rec);
    snapshot.runs[index] = run;
    if (snapshot.fullRuns) snapshot.fullRuns[index] = withFullSummary(dataDir, run);
  }
  snapshot.offset = cursor.offset;
  snapshot.remainder = cursor.remainder;
  snapshot.trailing = undefined;
  // A valid legacy last line is visible without a newline. Merge it only provisionally.
  const last = cursor.remainder.length ? parseHistoryRecord(cursor.remainder) : undefined;
  if (last) {
    const prev = snapshot.byRunId.get(last.run_id);
    snapshot.trailing = {
      index: snapshot.order.get(last.run_id) ?? snapshot.runs.length,
      raw: last,
      run: presentHistoryRecord(prev ? mergeHistoryRecords(prev, last) : last),
    };
  }
}

function historySnapshot(dataDir: string, fullSummaries: boolean): HistorySnapshot {
  const historyPath = getHistoryFilePath(dataDir);
  const resolvedDir = dirname(historyPath);
  let snapshot = historyCache.get(historyPath);
  try {
    const st = statSync(historyPath);
    let next = snapshot;
    if (!next || tailWasReplaced(next, st)) {
      next = { ...newJsonlTail(st), byRunId: new Map(), order: new Map(), runs: [] };
    }
    if (st.size > next.offset) readHistoryTail(historyPath, next, st.size);
    next.size = next.offset;
    next.mtimeMs = st.mtimeMs;
    historyCache.set(historyPath, next);
    snapshot = next;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      historyCache.delete(historyPath);
      return { stamp: '-', runs: [] };
    }
    if (!snapshot) throw err;
  }
  const records = fullSummaries
    ? (snapshot.fullRuns ??= snapshot.runs.map(run => withFullSummary(resolvedDir, run)))
    : snapshot.runs;
  const runs = records.slice();
  if (snapshot.trailing) {
    const { index, run } = snapshot.trailing;
    runs[index] = fullSummaries ? withFullSummary(resolvedDir, run) : run;
  }
  return { stamp: `${snapshot.ino}:${snapshot.size}:${snapshot.mtimeMs}`, runs };
}

export function readHistorySnapshot(dataDir: string): HistorySnapshot {
  return historySnapshot(dataDir, false);
}

function readFinalSummary(dataDir: string, runId: string): string | undefined {
  try {
    return readFileSync(getRunFinalOutputPath(dataDir, runId), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function withFullSummary(dataDir: string, run: HistoryRecord): HistoryRecord {
  if (!run.summary_truncated) return run;
  // waitForRun reads only its selected summary. Keep full Markdown out of the shared cache.
  return {
    ...run,
    get summary() {
      return readFinalSummary(dataDir, run.run_id) ?? recoverTruncatedSummary(dataDir, run.run_id, run.summary) ?? run.summary;
    },
  };
}

export function readHistoryRuns(dataDir: string = resolveDataDir()): HistoryRecord[] {
  return historySnapshot(dataDir, true).runs;
}

export function readPendingRun(dataDir: string, id: string): HistoryRecord | undefined {
  let safeId: string;
  try {
    safeId = assertSafeRunId(id);
  } catch {
    return undefined;
  }
  try {
    const raw = JSON.parse(readFileSync(resolve(getPendingDirPath(dataDir), safeId + '.json'), 'utf8'));
    return raw?.run_id === safeId && raw.event === 'pending' ? normalizeHistoryRecord(raw) : undefined;
  } catch (err) {
    if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function compareTimestampAsc(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const diff = Date.parse(a) - Date.parse(b);
  if (Number.isFinite(diff)) return diff;
  return a < b ? -1 : 1;
}

export function readActivePid(dataDir: string, runId: string, preferOwner = false): number | null {
  const path = resolve(dataDir, 'active', `${assertSafeRunId(runId)}.json`);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const marker = JSON.parse(raw);
  const pid = (preferOwner && marker?.owner_pid) || marker?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid active process id.');
  return pid;
}

function parseEventLineTimestamp(line: string): number | undefined {
  try {
    const ts = JSON.parse(line)?.ts;
    const ms = typeof ts === 'string' ? Date.parse(ts) : NaN;
    if (Number.isFinite(ms)) return ms;
  } catch { /* A crash can leave a partial final line. */ }
}

function readLastEventTimestampMs(eventsPath: string): number | undefined {
  try {
    const st = statSync(eventsPath);
    const saved = eventCache.get(eventsPath);
    if (saved && saved.ino === st.ino && saved.size === st.size && saved.mtimeMs === st.mtimeMs) {
      const trailing = saved.remainder.length ? parseEventLineTimestamp(saved.remainder.toString('utf8')) : undefined;
      return trailing ?? saved.lastEventMs ?? st.mtimeMs;
    }
    if (st.size === 0) return st.mtimeMs;

    const fd = openSync(eventsPath, 'r');
    try {
      for (const win of [64 * 1024, 256 * 1024, 1024 * 1024, 2 * 1024 * 1024]) {
        const offset = Math.max(0, st.size - win);
        const tail = Buffer.allocUnsafe(st.size - offset);
        let bytes = 0;
        while (bytes < tail.length) {
          const n = readSync(fd, tail, bytes, tail.length - bytes, offset + bytes);
          if (!n) break;
          bytes += n;
        }
        const lines = tail.toString('utf8', 0, bytes).split('\n');
        // The first fragment may start in the middle of a record.
        for (let i = lines.length - 1; i >= (offset ? 1 : 0); i--) {
          if (!lines[i]) continue;
          const ms = parseEventLineTimestamp(lines[i]);
          if (ms !== undefined) return ms;
        }
        if (offset === 0) break;
      }
    } finally {
      closeSync(fd);
    }
    return st.mtimeMs;
  } catch {
    return undefined;
  }
}

export function applyLiveness(runs: HistoryRecord[], dataDir: string, timeoutSeconds: number): HistoryRecord[] {
  const now = Date.now();
  return runs.map((run) => {
    if (run.status !== 'running') return run;
    const startedMs = Date.parse(run.timestamp);
    const age = now - startedMs;
    let pid: number | null;
    try {
      // The backend may have closed while the worker is still collecting the diff.
      pid = readActivePid(dataDir, run.run_id, true);
    } catch {
      return run;
    }
    if (pid === null) {
      const graceTimeout = timeoutSeconds > 0 ? timeoutSeconds : 600;
      if (!(age > (graceTimeout + 120) * 1000)) return run;
    } else {
      try {
        process.kill(pid, 0);
        return run;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM' || !(age > 30_000)) return run;
      }
    }
    let durationMs = run.duration_ms;
    if (!(durationMs > 0)) {
      const lastActivity = readLastEventTimestampMs(getRunEventsFilePath(dataDir, run.run_id)) ?? startedMs;
      durationMs = Math.max(0, Math.min(Math.round(lastActivity - startedMs), Math.max(0, age)));
    }
    return {
      ...run, status: 'error', duration_ms: durationMs,
      finished_at: run.finished_at || new Date(startedMs + durationMs).toISOString(),
      error: run.error || 'Run did not report completion (worker may have exited).',
    };
  });
}

function summaryPreview(summary: string): string {
  const collapsed = summary.replace(/\s+/gu, ' ');
  const preview = collapsed.match(/^.{0,300}/u)![0];
  return /^.{301}/su.test(summary) ? preview + '…' : preview;
}

export function buildSessionTree(runs: HistoryRecord[], limit: number = 100, lite = false): SessionTreeNode[] {
  const maxSessions = clampLimit(limit, 100, 500);
  const runOrder = new Map(runs.map((run, index) => [run.run_id, index]));
  const parsedTs = new Map<string, number>();
  const parseCachedTs = (ts: string): number => {
    let val = parsedTs.get(ts);
    if (val === undefined) {
      val = ts ? Date.parse(ts) : NaN;
      parsedTs.set(ts, val);
    }
    return val;
  };
  const compareCachedTsAsc = (a: string, b: string): number => {
    if (a === b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    const da = parseCachedTs(a);
    const db = parseCachedTs(b);
    if (Number.isFinite(da) && Number.isFinite(db)) return da - db;
    return a < b ? -1 : 1;
  };

  const parentMap = new Map<string, string>();
  for (const run of runs) {
    if (run.session_id && run.parent_session_id && run.parent_session_id !== run.session_id) {
      if (!parentMap.has(run.session_id)) {
        parentMap.set(run.session_id, run.parent_session_id);
      }
    }
  }

  const rootMemo = new Map<string, string>();
  const resolveRootSessionId = (sessionId: string): string => {
    const memo = rootMemo.get(sessionId);
    if (memo !== undefined) return memo;
    let cur = sessionId;
    const chain: string[] = [cur];
    const visited = new Set<string>([cur]);
    while (parentMap.has(cur)) {
      const parent = parentMap.get(cur)!;
      const parentMemo = rootMemo.get(parent);
      if (parentMemo !== undefined) {
        cur = parentMemo;
        break;
      }
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      chain.push(parent);
      cur = parent;
    }
    for (const id of chain) rootMemo.set(id, cur);
    return cur;
  };

  const groups = new Map<string, { rootSessionId: string; runs: HistoryRecord[] }>();
  for (const run of runs) {
    let sessionKey: string;
    let rootSessionId = '';
    if (run.session_id) {
      rootSessionId = resolveRootSessionId(run.session_id);
      sessionKey = `session:${run.backend || 'codex'}:${rootSessionId}`;
    } else {
      sessionKey = `run:${run.run_id}`;
    }

    let grp = groups.get(sessionKey);
    if (!grp) {
      grp = { rootSessionId, runs: [] };
      groups.set(sessionKey, grp);
    }
    grp.runs.push(run);
  }

  const nodes: SessionTreeNode[] = [];
  for (const [sessionKey, grp] of groups.entries()) {
    const sortedTurns = [...grp.runs].sort((a, b) => compareCachedTsAsc(a.timestamp, b.timestamp));

    const turns: SessionTurnNode[] = sortedTurns.map((r, idx) => ({
      run_id: r.run_id,
      timestamp: r.timestamp,
      finished_at: r.finished_at,
      duration_ms: r.duration_ms,
      status: r.status,
      source: r.source,
      backend: r.backend,
      gateway_id: r.gateway_id,
      protocol: r.protocol,
      codex_account_id: r.codex_account_id,
      dsh_pool_id: r.dsh_pool_id,
      dsh_pool_member_id: r.dsh_pool_member_id,
      account_switched: r.account_switched,
      previous_session_id: r.previous_session_id,
      ...(r.dsh_session_mode ? { dsh_session_mode: r.dsh_session_mode } : {}),
      responsibility_id: r.responsibility_id,
      title: displayTitle(r),
      title_source: r.title_source || '',
      prompt_preview: r.prompt_preview,
      cd: r.cd,
      conversation_id: r.conversation_id ?? '',
      usage: r.usage ?? null,
      session_id: r.session_id,
      parent_session_id: r.parent_session_id,
      is_continuation: Boolean(r.is_continuation || idx > 0),
      mode: r.mode,
      model: r.model,
      reasoning_effort: r.reasoning_effort,
      sandbox: r.sandbox,
      changed_files: r.changed_files,
      changed_files_count: r.changed_files_count,
      summary: lite ? '' : r.summary,
      summary_preview: summaryPreview(r.summary),
      ...(r.summary_truncated || (lite && r.summary) ? { summary_truncated: true } : {}),
      error: r.error,
      events_file: r.events_file,
    }));

    const first = turns[0];
    const latest = turns[turns.length - 1];
    const hasRunning = turns.some((t) => t.status === 'running');
    let latestTimestamp = '';
    let totalDurationMs = 0;
    for (const t of turns) {
      totalDurationMs += t.duration_ms || 0;
      const activityTs = t.finished_at || t.timestamp;
      if (compareCachedTsAsc(latestTimestamp, activityTs) < 0) {
        latestTimestamp = activityTs;
      }
    }

    const title = (latest.title_source === 'explicit' && latest.title)
      ? latest.title
      : (turns.find((t) => t.title)?.title || first.run_id);

    nodes.push({
      session_key: sessionKey,
      cd: latest.cd || turns.find((t) => t.cd)?.cd || '',
      conversation_ids: [...new Set(turns.map((t) => t.conversation_id).filter(Boolean))],
      usage_totals: sumUsage(turns),
      session_id: grp.rootSessionId || first.session_id,
      title,
      source: first.source || 'delegate',
      backend: latest.backend,
      gateway_id: latest.gateway_id,
      status: hasRunning ? 'running' : latest.status,
      latest_timestamp: latestTimestamp,
      total_duration_ms: totalDurationMs,
      turn_count: turns.length,
      latest_run_id: latest.run_id,
      changed_files_count: latest.changed_files_count,
      runs: turns,
    });
  }

  nodes.sort((a, b) => {
    const cmp = compareCachedTsAsc(b.latest_timestamp, a.latest_timestamp);
    if (cmp !== 0) return cmp;
    return runOrder.get(b.latest_run_id)! - runOrder.get(a.latest_run_id)!;
  });

  return nodes.slice(0, maxSessions);
}

export function formatWorkedLabel(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (safeMs === 0) return 'Worked for 0s';
  if (safeMs < 1000) return 'Worked for <1s';
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return `Worked for ${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `Worked for ${mins}m ${secs}s` : `Worked for ${mins}m`;
}

export function computeWorkedBlocks(events: StreamEvent[]): WorkedBlock[] {
  const blocks: WorkedBlock[] = [];
  let current: StreamEvent[] = [];
  let currentPhaseId = '';

  const flush = () => {
    if (current.length === 0) return;
    let sumDuration = 0;
    for (const ev of current) {
      if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms) && ev.duration_ms > 0) {
        sumDuration += ev.duration_ms;
      }
    }
    let durationMs = sumDuration;
    if (durationMs <= 0 && current.length >= 1) {
      const firstTs = Date.parse(current[0].ts || '');
      const lastTs = Date.parse(current[current.length - 1].ts || '');
      if (Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs) {
        durationMs = lastTs - firstTs;
      }
    }
    const startSeq = current[0].seq;
    const endSeq = current[current.length - 1].seq;
    const phaseId = currentPhaseId || `block-${blocks.length + 1}`;
    blocks.push({
      id: `${phaseId}:${startSeq}-${endSeq}`,
      phase_id: phaseId,
      label: formatWorkedLabel(durationMs),
      duration_ms: durationMs,
      start_seq: startSeq,
      end_seq: endSeq,
      event_count: current.length,
      events: current,
    });
    current = [];
    currentPhaseId = '';
  };

  for (const ev of events) {
    if (!WORK_EVENT_KINDS.has(ev.kind)) {
      flush();
      continue;
    }
    const evPhase = typeof ev.phase_id === 'string' ? ev.phase_id.trim() : '';
    if (current.length > 0 && evPhase && currentPhaseId && evPhase !== currentPhaseId) {
      flush();
    }
    if (!currentPhaseId && evPhase) {
      currentPhaseId = evPhase;
    }
    current.push(ev);
  }
  flush();

  return blocks;
}

interface ActiveStream {
  event: StreamEvent;
  baseSeq: number;
  checkpoints: Array<{ seq: number; len: number }>;
  // The last full record followed by its raw delta chunks. Polls can copy just their suffix.
  textParts: string[];
}

interface EventSnapshot extends JsonlTail {
  lastEventMs?: number;
  events: StreamEvent[];
  replayGen: number;
  replayedBelowSeq: number;
  activeStreams: Map<string, ActiveStream>;
  approxBytes: number;
  syntheticSeq: number;
  worked?: WorkedBlock[];
}

const eventCache = new Map<string, EventSnapshot>();
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_STREAMS = 32;

function eventApproxBytes(ev: StreamEvent): number {
  return (ev.text?.length || 0) * 2 + (ev.command?.length || 0) * 2 + 256;
}

function totalCachedStreamBytes(): number {
  let bytes = 0;
  for (const snapshot of eventCache.values()) {
    bytes += snapshot.approxBytes + snapshot.remainder.length;
    for (const entry of snapshot.activeStreams.values()) bytes += entry.checkpoints.length * 16 + entry.textParts.length * 8;
  }
  return bytes;
}

function isRootStreamSlot(ev: StreamEvent): boolean {
  return ev.kind === 'step' && (ev.title === 'Reasoning' || ev.title === 'Drafting response') && !ev.agent_id;
}

function finalizedStreamTitle(ev: StreamEvent): string | undefined {
  if (ev.kind === 'reasoning' || (ev.kind === 'step' && ev.title === 'Reasoning')) return 'Reasoning';
  if (ev.kind === 'message') return 'Drafting response';
}

function foldStreamEvent(snapshot: EventSnapshot, ev: StreamEvent, isDelta: boolean): StreamEvent {
  if (ev.agent_id || ev.kind === 'warning' || ev.kind === 'approval_requested' || ev.kind === 'approval_decided') {
    return ev;
  }
  const updating = ev.raw_type === 'item.updated' && isRootStreamSlot(ev);
  const title = updating ? ev.title : finalizedStreamTitle(ev);
  if (!title) {
    snapshot.activeStreams.clear();
    return ev;
  }

  const prev = snapshot.activeStreams.get(title);
  let next = ev;
  if (prev && prev.event.phase_id === ev.phase_id && ev.seq >= prev.event.seq) {
    const previous = prev.event;
    const idx = snapshot.events.lastIndexOf(previous);
    if (idx >= 0) {
      snapshot.events.splice(idx, 1);
      snapshot.approxBytes -= eventApproxBytes(previous);
    }
    if (updating && (isDelta || (previous.text.length > 0 && ev.text.startsWith(previous.text)))) {
      if (isDelta) {
        next = { ...ev, text: previous.text + ev.text };
        prev.textParts.push(ev.text);
      } else {
        prev.textParts = [ev.text];
      }
      prev.event = next;
      prev.checkpoints.push({ seq: next.seq, len: next.text.length });
      return next;
    }
    if (!updating && title === 'Reasoning' && !ev.text) next = { ...ev, text: previous.text };
  }
  if (updating) {
    snapshot.activeStreams.set(title, {
      event: next, baseSeq: next.seq, checkpoints: [{ seq: next.seq, len: next.text.length }], textParts: [next.text],
    });
  } else {
    snapshot.activeStreams.delete(title);
  }
  return next;
}

function normalizeEventImages(raw: unknown): StreamImageRef[] {
  const images: StreamImageRef[] = [];
  if (!Array.isArray(raw)) return images;
  for (const value of raw) {
    if (!value || typeof value.path !== 'string' || !value.path.trim()) continue;
    const image: StreamImageRef = { path: value.path };
    for (const key of ['name', 'mime'] as const) {
      if (typeof value[key] === 'string' && value[key]) image[key] = value[key];
    }
    for (const key of ['width', 'height', 'bytes'] as const) {
      if (Number.isSafeInteger(value[key]) && value[key] >= 0) image[key] = value[key];
    }
    if (['prompt', 'tool', 'generated'].includes(value.source)) image.source = value.source;
    images.push(image);
  }
  return images;
}

function nextEventSeq(snapshot: EventSnapshot, obj: Record<string, unknown>): number | undefined {
  if (typeof obj.ts === 'string') {
    const ms = Date.parse(obj.ts);
    if (Number.isFinite(ms)) snapshot.lastEventMs = ms;
  }
  if ((obj.event === 'run.started' || obj.event === 'run.finished')
    && typeof obj.kind !== 'string' && typeof obj.seq !== 'number') return;
  const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? obj.seq : snapshot.syntheticSeq;
  snapshot.syntheticSeq = Math.max(snapshot.syntheticSeq + 1, seq + 1);
  return seq;
}

function appendStreamEvent(snapshot: EventSnapshot, obj: Record<string, unknown>, seq: number): void {
  const kind = normalizeString(obj.kind, normalizeString(obj.event, 'status'));
  const text = normalizeString(obj.text);
  const rawType = normalizeString(obj.raw_type);
  const images = normalizeEventImages(obj.images);
  const legacyWarning = kind === 'error' && rawType === 'item.completed:error' && isCodexFeatureWarning(text);
  const ev = foldStreamEvent(snapshot, {
    seq,
    ts: normalizeString(obj.ts, normalizeString(obj.timestamp)),
    kind: legacyWarning ? 'warning' : kind,
    phase_id: normalizeString(obj.phase_id),
    duration_ms: typeof obj.duration_ms === 'number' ? obj.duration_ms : 0,
    title: legacyWarning ? 'Codex warning' : normalizeString(obj.title),
    text,
    command: normalizeString(obj.command),
    exit_code: typeof obj.exit_code === 'number' ? obj.exit_code : null,
    raw_type: rawType === 'item.delta' ? 'item.updated' : rawType,
    ...(typeof obj.tool === 'string' ? { tool: obj.tool } : {}),
    ...(typeof obj.agent_id === 'string' ? { agent_id: obj.agent_id } : {}),
    ...(typeof obj.parent_agent_id === 'string' ? { parent_agent_id: obj.parent_agent_id } : {}),
    ...(typeof obj.agent_title === 'string' ? { agent_title: obj.agent_title } : {}),
    ...(typeof obj.browser_session_id === 'string' ? { browser_session_id: obj.browser_session_id } : {}),
    ...(typeof obj.approval_id === 'string' ? { approval_id: obj.approval_id } : {}),
    ...(typeof obj.is_final_message === 'boolean' ? { is_final_message: obj.is_final_message } : {}),
    ...(images.length ? { images } : {}),
  }, rawType === 'item.delta');
  snapshot.events.push(ev);
  snapshot.approxBytes += eventApproxBytes(ev);
  snapshot.worked = undefined;
}

function* readEventRecords(fd: number, snapshot: EventSnapshot, size: number) {
  for (const line of readJsonlLines(fd, snapshot, size, MAX_LINE_BYTES)) {
    if (!line) {
      yield null;
      continue;
    }
    const obj = parseJsonlObject(line.bytes);
    if (!obj) continue;
    const seq = nextEventSeq(snapshot, obj);
    if (seq !== undefined) yield { obj, seq, offset: line.offset, length: line.bytes.length };
  }
}

function* readJsonlLines(
  fd: number, snapshot: Pick<JsonlTail, 'offset' | 'remainder' | 'droppingOversizedLine'>,
  size: number, maxLineBytes = Infinity,
): Generator<{ offset: number; bytes: Buffer } | null> {
  const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - snapshot.offset));
  const fragments = snapshot.remainder.length ? [snapshot.remainder] : [];
  let lineBytes = snapshot.remainder.length;
  snapshot.remainder = Buffer.alloc(0);
  while (snapshot.offset < size) {
    const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, size - snapshot.offset), snapshot.offset);
    if (!bytes) break;
    snapshot.offset += bytes;
    const chunk = buffer.subarray(0, bytes);
    let start = 0;
    while (start < bytes) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? bytes : newline;
      if (!snapshot.droppingOversizedLine) {
        lineBytes += end - start;
        if (lineBytes > maxLineBytes) {
          fragments.length = 0;
          snapshot.droppingOversizedLine = true;
        } else if (newline < 0) {
          // The read buffer is reused. Keep unfinished UTF-8 bytes until the line is complete.
          fragments.push(Buffer.from(chunk.subarray(start, end)));
        }
      }
      if (newline < 0) break;
      if (snapshot.droppingOversizedLine) {
        yield null;
      } else {
        let data: Buffer = chunk.subarray(start, end);
        if (fragments.length === 1 && !data.length) {
          data = fragments[0];
        } else if (fragments.length) {
          fragments.push(data);
          data = Buffer.concat(fragments, lineBytes);
        }
        yield { offset: snapshot.offset - bytes + end - lineBytes, bytes: data };
      }
      fragments.length = 0;
      lineBytes = 0;
      snapshot.droppingOversizedLine = false;
      start = newline + 1;
    }
  }
  if (fragments.length) {
    snapshot.remainder = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, lineBytes);
  }
}

function newEventSnapshot(st: FileStamp): EventSnapshot {
  return {
    ...newJsonlTail(st), events: [], syntheticSeq: 1, activeStreams: new Map(), approxBytes: 0,
    replayGen: 0, replayedBelowSeq: Infinity,
  };
}

function appendEventTail(fd: number, snapshot: EventSnapshot, size: number): number | undefined {
  for (const record of readEventRecords(fd, snapshot, size)) {
    if (!record) {
      snapshot.activeStreams.clear();
      continue;
    }
    if (record.seq < (snapshot.events.at(-1)?.seq ?? -Infinity)) return record.seq;
    appendStreamEvent(snapshot, record.obj, record.seq);
  }
}

function replayEventsBySeq(fd: number, st: FileStamp, prev: EventSnapshot, lateSeq: number): EventSnapshot {
  const snapshot = newEventSnapshot(st);
  // A late event can separate two updates already folded on a previous poll.
  // Index byte ranges so replay never retains every cumulative version of the text.
  const index: Array<{ seq: number; offset: number; end: number; section: number }> = [];
  let section = 0;
  let maxSeenSeq = -Infinity;
  let minOutOfOrderSeq = lateSeq;
  let outOfOrderCount = 0;
  for (const record of readEventRecords(fd, snapshot, st.size)) {
    if (!record) {
      section++;
      continue;
    }
    if (record.seq < maxSeenSeq) {
      outOfOrderCount++;
      minOutOfOrderSeq = Math.min(minOutOfOrderSeq, record.seq);
    } else {
      maxSeenSeq = record.seq;
    }
    index.push({ seq: record.seq, offset: record.offset, end: record.offset + record.length + 1, section });
  }
  index.sort((a, b) => a.seq - b.seq);
  let activeSection = 0;
  for (let i = 0; i < index.length;) {
    const first = index[i];
    if (first.section !== activeSection) snapshot.activeStreams.clear();
    activeSection = first.section;
    // Adjacent records in the sorted order can share the same chunked read.
    let end = i + 1;
    while (end < index.length && index[end].offset === index[end - 1].end) end++;
    const cursor = { offset: first.offset, remainder: Buffer.alloc(0), droppingOversizedLine: false };
    let row = i;
    for (const line of readJsonlLines(fd, cursor, index[end - 1].end, MAX_LINE_BYTES)) {
      const obj = line && parseJsonlObject(line.bytes);
      if (!obj || row >= end) throw new Error('Event log changed during replay.');
      appendStreamEvent(snapshot, obj, index[row++].seq);
    }
    if (row !== end) throw new Error('Event log changed during replay.');
    i = end;
  }
  if (activeSection !== section) snapshot.activeStreams.clear();
  snapshot.replayGen = Math.max(prev.replayGen + 1, outOfOrderCount);
  snapshot.replayedBelowSeq = Math.min(prev.replayedBelowSeq, minOutOfOrderSeq);
  return snapshot;
}

function readEventSnapshot(eventsPath: string, strict = false): EventSnapshot | undefined {
  try {
    const st = statSync(eventsPath);
    let snapshot = eventCache.get(eventsPath);
    if (!snapshot || tailWasReplaced(snapshot, st)) snapshot = newEventSnapshot(st);
    if (st.size > snapshot.offset) {
      const fd = openSync(eventsPath, 'r');
      try {
        const lateSeq = appendEventTail(fd, snapshot, st.size);
        if (lateSeq !== undefined) snapshot = replayEventsBySeq(fd, st, snapshot, lateSeq);
      } finally {
        closeSync(fd);
      }
    }
    snapshot.size = snapshot.offset;
    snapshot.mtimeMs = st.mtimeMs;
    eventCache.delete(eventsPath);
    eventCache.set(eventsPath, snapshot);
    while (eventCache.size > MAX_CACHED_STREAMS || (eventCache.size > 1 && totalCachedStreamBytes() > MAX_CACHED_STREAM_BYTES)) {
      eventCache.delete(eventCache.keys().next().value!);
    }
    return snapshot;
  } catch (err) {
    eventCache.delete(eventsPath);
    if (strict && (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

export function readRunEvents(dataDir: string, runId: string): StreamEvent[] {
  const path = getRunEventsFilePath(resolve(dataDir), runId);
  return readEventSnapshot(path)?.events.slice() ?? [];
}

function readLegacyFinalMessages(dataDir: string, runId: string): string {
  const saved = readEventSnapshot(getRunEventsFilePath(dataDir, runId), true);
  if (!saved) return '';
  // A completed legacy JSONL file can end without a newline.
  const snapshot = saved.remainder.length ? {
    ...saved,
    events: saved.events.slice(),
    activeStreams: new Map([...saved.activeStreams].map(([title, entry]) => [
      title, { ...entry, checkpoints: [...entry.checkpoints], textParts: [...entry.textParts] },
    ])),
  } : saved;
  if (snapshot !== saved) {
    const obj = parseJsonlObject(saved.remainder);
    if (obj) {
      const seq = nextEventSeq(snapshot, obj);
      if (seq !== undefined) appendStreamEvent(snapshot, obj, seq);
    }
  }
  const messages = snapshot.events.filter(event => event.kind === 'message');
  if (snapshot !== saved) messages.sort((a, b) => a.seq - b.seq);
  return selectFinalMessageText(messages);
}

type RecordedMessage = Pick<StreamEvent, 'text' | 'raw_type' | 'is_final_message'>;

function selectFinalMessageText(messages: RecordedMessage[]): string {
  const finals = messages.filter(event => event.is_final_message === true
    || (event.is_final_message === undefined && ['final', 'result', 'turn.completed'].includes(event.raw_type)));
  // Older streams lack a final-message flag. Keep their recorded message text in order.
  const selected = finals.length ? finals : messages.filter(event => event.is_final_message !== false);
  return selected.map(event => event.text).join('\n\n');
}

function recoverTruncatedSummary(dataDir: string, runId: string, prefix: string): string | undefined {
  const output = readLegacyFinalMessages(dataDir, runId);
  if (output.length > prefix.length && output.startsWith(prefix)) return output;
}

export function ensureRunFinalOutput(
  dataDir: string,
  record: Pick<HistoryRecord, 'run_id' | 'status' | 'summary' | 'summary_truncated'>,
): string {
  if (record.status === 'running') throw new Error('Final output is available after the run finishes.');
  const path = getRunFinalOutputPath(dataDir, record.run_id);
  const existing = statSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile()) throw new Error(`Expected final output file at ${path}`);
  } else {
    const summary = record.summary;
    const output = record.summary_truncated && summary.length <= MAX_HISTORY_SUMMARY_CHARS
      ? recoverTruncatedSummary(dataDir, record.run_id, summary) : summary || readLegacyFinalMessages(dataDir, record.run_id);
    if (output === undefined) throw new Error(`Full final output is unavailable for run ${record.run_id}.`);
    atomicWriteText(path, output, 0o600);
  }
  return path;
}

function snapshotWorkedBlocks(snapshot: EventSnapshot): WorkedBlock[] {
  snapshot.worked ??= computeWorkedBlocks(snapshot.events);
  return snapshot.worked.map((block) => ({ ...block, events: block.events.slice() }));
}

function eventsAfter(events: StreamEvent[], seq: number): StreamEvent[] {
  if (!seq) return events.slice();
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (events[mid].seq <= seq) lo = mid + 1;
    else hi = mid;
  }
  return events.slice(lo);
}

function sliceDeltaForAfterSeq(snapshot: EventSnapshot, events: StreamEvent[], afterSeq: number): StreamEvent[] {
  return events.map(ev => {
    const entry = snapshot.activeStreams.get(ev.title);
    if (!entry || entry.event !== ev || entry.baseSeq > afterSeq) return ev;

    // Locate the last checkpoint the caller has seen. Live polls usually trail by only one chunk.
    const { checkpoints, textParts } = entry;
    let hi = checkpoints.length - 1;
    let back = 1;
    while (back < hi && checkpoints[hi - back].seq > afterSeq) back *= 2;
    let lo = Math.max(0, hi - back);
    while (lo + 1 < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (checkpoints[mid].seq <= afterSeq) lo = mid;
      else hi = mid;
    }

    const cp = checkpoints[lo];
    let text: string;
    if (textParts.length === 1) {
      text = ev.text.slice(cp.len);
    } else {
      // Slicing the concatenated event text would flatten the entire stream on every poll.
      const fullIndex = checkpoints.length - textParts.length;
      const prefix = lo < fullIndex ? textParts[0].slice(cp.len) : '';
      text = prefix + textParts.slice(Math.max(1, lo - fullIndex + 1)).join('');
    }
    return { ...ev, raw_type: 'item.delta', text };
  });
}

export function getRunDetail(
  dataDir: string,
  runId: string,
  afterSeqRaw: unknown = 0,
  options?: { lite?: boolean; eventsRev?: number },
): RunDetailResponse {
  const afterNum = Number(afterSeqRaw);
  const afterSeq = Number.isFinite(afterNum) && afterNum > 0 ? Math.floor(afterNum) : 0;
  // Worked blocks contain the full text. Cursor polls only include them on explicit request.
  const omitWorkedBlocks = options?.lite ?? (afterSeq > 0);
  const omitted = omitWorkedBlocks ? { worked_blocks_omitted: true } : {};
  let eventsPath: string;
  try {
    eventsPath = getRunEventsFilePath(resolve(dataDir), runId);
  } catch (err) {
    return {
      ok: false,
      events: [],
      next_seq: 0,
      worked_blocks: [],
      ...omitted,
      error: 'invalid_run_id',
      message: (err as Error).message,
    };
  }

  const { runs } = readHistorySnapshot(dataDir);
  let matchedRun = runs.find((r) => r.run_id === runId);
  if (matchedRun?.summary_truncated) {
    const summary = readFinalSummary(dataDir, runId);
    if (summary !== undefined) {
      matchedRun = { ...matchedRun, summary };
      delete matchedRun.summary_truncated;
    }
  }
  if (!matchedRun && !existsSync(eventsPath)) {
    return {
      ok: false,
      events: [],
      next_seq: afterSeq,
      worked_blocks: [],
      ...omitted,
      error: 'not_found',
      message: `Run not found: ${runId}`,
    };
  }

  const snapshot = readEventSnapshot(eventsPath);
  const allEvents = snapshot?.events ?? [];
  const eventsRev = snapshot?.replayGen ?? 0;
  const reset = snapshot && afterSeq > 0 && eventsRev > 0
    && afterSeq >= snapshot.replayedBelowSeq && (options?.eventsRev ?? 0) < eventsRev;
  const events = snapshot && afterSeq > 0 && !reset
    ? sliceDeltaForAfterSeq(snapshot, eventsAfter(allEvents, afterSeq), afterSeq)
    : allEvents.slice();

  return {
    ok: true,
    run: matchedRun,
    events,
    next_seq: allEvents.at(-1)?.seq ?? afterSeq,
    events_rev: eventsRev,
    ...(reset ? { reset: true } : {}),
    worked_blocks: snapshot && !omitWorkedBlocks ? snapshotWorkedBlocks(snapshot) : [],
    ...omitted,
  };
}

export function normalizeWorkspacePath(raw: string): string {
  let path = raw.trim();
  if (/^file:\/\//i.test(path)) {
    try {
      const uri = new URL(path);
      path = (uri.host ? '//' + uri.host : '') + decodeURIComponent(uri.pathname);
    } catch {
      return '';
    }
  }
  path = path.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1');
  if (path === '/') return path;
  path = path.replace(/\/+$/, '');
  return /^[a-z]:/i.test(path) ? path.toLowerCase() : path;
}

export function runMatchesWorkspaces(cd: string, workspaces: string[]): boolean {
  const path = normalizeWorkspacePath(cd);
  return workspaces.some((raw) => {
    const ws = normalizeWorkspacePath(raw);
    return !!ws && (path === ws || path.startsWith(ws === '/' ? '/' : ws + '/'));
  });
}

function parseWorkspaces(raw: unknown): string[] {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  return normalizeStringArray(raw).filter((ws) => normalizeWorkspacePath(ws));
}

export function computeStats(
  input: string | HistoryRecord[] = resolveDataDir(),
  opts: {
    limit?: unknown;
    source?: unknown;
    backend?: unknown;
    gateway?: unknown;
    since?: unknown;
    conversation_id?: unknown;
    workspaces?: unknown;
  } = {},
): StatsSummary {
  const limit = clampLimit(opts.limit, 20, 500);
  const sourceFilter = typeof opts.source === 'string' ? opts.source.trim().toLowerCase() : '';
  const backendFilter = typeof opts.backend === 'string' ? opts.backend.trim().toLowerCase() : '';
  const gatewayFilter = typeof opts.gateway === 'string' ? opts.gateway.trim() : '';

  const allRuns = typeof input === 'string' ? readHistorySnapshot(input).runs : input;
  const since = Date.parse(normalizeString(opts.since));
  const conversationId = normalizeString(opts.conversation_id);
  const workspaces = parseWorkspaces(opts.workspaces);

  const filtered = allRuns.filter((run) =>
    (!sourceFilter || run.source.toLowerCase() === sourceFilter)
    && (!backendFilter || run.backend.toLowerCase() === backendFilter)
    && (!gatewayFilter || run.gateway_id === gatewayFilter)
    && (!conversationId || run.conversation_id === conversationId)
    && (!Number.isFinite(since) || Date.parse(run.finished_at || run.timestamp) >= since)
    && (!workspaces.length || runMatchesWorkspaces(run.cd, workspaces)),
  ).reverse().sort((a, b) => {
    const aTs = a.finished_at || a.timestamp;
    const bTs = b.finished_at || b.timestamp;
    return compareTimestampAsc(bTs, aTs);
  });

  const bySource = new Map<string, number>([['delegate', 0], ['codex', 0], ['dsh', 0], ['teamwork', 0]]);
  const byBackend = new Map<string, number>([['codex', 0], ['dsh', 0]]);
  const byGateway = new Map<string, number>();
  const byResponsibility = new Map<string, number>();
  const byModel = new Map<string, number>();
  const byEffort = new Map<string, number>();
  const tokensByBackend = new Map<string, number>([['codex', 0], ['dsh', 0]]);
  const tokensByModel = new Map<string, number>();
  const dailyMap = new Map<string, { tokens: number; calls: number }>();
  const hourlyToday = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, calls: 0 }));
  const nowLocal = new Date();
  const todayLocalKey = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}-${String(nowLocal.getDate()).padStart(2, '0')}`;
  const usage = sumUsage(filtered) ?? emptyUsage();
  let cancelledCount = 0;
  let successCount = 0;
  let errorCount = 0;
  let durationSum = 0;
  let durationCount = 0;

  for (const run of filtered) {
    const src = (run.source || 'delegate').toLowerCase();
    bySource.set(src, (bySource.get(src) ?? 0) + 1);
    byBackend.set(run.backend, (byBackend.get(run.backend) ?? 0) + 1);
    byGateway.set(run.gateway_id || 'codex-native', (byGateway.get(run.gateway_id || 'codex-native') ?? 0) + 1);
    if (run.responsibility_id) {
      byResponsibility.set(run.responsibility_id, (byResponsibility.get(run.responsibility_id) ?? 0) + 1);
    }
    const model = run.model || '';
    const effort = run.reasoning_effort || 'auto';
    byModel.set(model, (byModel.get(model) ?? 0) + 1);
    byEffort.set(effort, (byEffort.get(effort) ?? 0) + 1);

    const runUsage = run.usage && normalizeUsageTotals(run.usage);
    const runTok = runUsage ? Math.max(0, (runUsage.input_tokens || 0) + (runUsage.output_tokens || 0)) : 0;
    tokensByBackend.set(run.backend, (tokensByBackend.get(run.backend) ?? 0) + runTok);
    if (model || runTok > 0) {
      const mKey = model || 'auto';
      tokensByModel.set(mKey, (tokensByModel.get(mKey) ?? 0) + runTok);
    }
    const tsMs = Date.parse(run.finished_at || run.timestamp || '');
    if (Number.isFinite(tsMs)) {
      const d = new Date(tsMs);
      const dk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const prevD = dailyMap.get(dk) || { tokens: 0, calls: 0 };
      prevD.tokens += runTok;
      prevD.calls += 1;
      dailyMap.set(dk, prevD);
      if (dk === todayLocalKey) {
        const h = d.getHours();
        if (hourlyToday[h]) {
          hourlyToday[h].tokens += runTok;
          hourlyToday[h].calls += 1;
        }
      }
    }

    if (run.status === 'completed') successCount += 1;
    else if (run.status === 'error' || run.status === 'timeout') errorCount += 1;
    else if (run.status === 'cancelled') cancelledCount += 1;

    if (run.status !== 'running' && typeof run.duration_ms === 'number' && Number.isFinite(run.duration_ms) && run.duration_ms >= 0) {
      durationSum += run.duration_ms;
      durationCount += 1;
    }
  }

  const dailyTokens = [...dailyMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, v]) => ({ date, tokens: v.tokens, calls: v.calls }));

  const recentRuns: StatsRecentRun[] = filtered.slice(0, limit).map((r) => ({
    run_id: r.run_id,
    timestamp: r.timestamp,
    duration_ms: r.duration_ms,
    source: r.source,
    backend: r.backend,
    gateway_id: r.gateway_id,
    status: r.status,
    session_id: r.session_id,
    changed_files: r.changed_files,
    changed_files_count: r.changed_files_count,
    title: r.title || r.prompt_preview || r.run_id,
  }));

  return {
    total_calls: filtered.length,
    by_source: Object.fromEntries(bySource),
    by_backend: Object.fromEntries(byBackend),
    by_gateway: Object.fromEntries(byGateway),
    by_responsibility: Object.fromEntries(byResponsibility),
    by_model: Object.fromEntries(byModel),
    by_effort: Object.fromEntries(byEffort),
    tokens_by_backend: Object.fromEntries(tokensByBackend),
    tokens_by_model: Object.fromEntries(tokensByModel),
    daily_tokens: dailyTokens,
    hourly_tokens_today: hourlyToday,
    cancelled_count: cancelledCount,
    usage_totals: usage,
    cache_hit_rate: usage.input_tokens > 0 ? Math.min(1, usage.cached_input_tokens / usage.input_tokens) : 0,
    success_count: successCount,
    error_count: errorCount,
    avg_duration_ms: durationCount > 0 ? Math.round(durationSum / durationCount) : 0,
    recent_runs: recentRuns,
  };
}

export interface RunStartParams {
  dsh_pool_id?: string;
  dsh_pool_member_id?: string;
  images?: StreamImageRef[];
  prompt: string;
  cd: string;
  source: string;
  backend: BackendId;
  gatewayId: string;
  protocol: GatewayProtocol;
  dshSessionMode?: DshSessionMode;
  responsibilityId?: string;
  mode: 'windows' | 'posix';
  model: string;
  reasoningEffort: string;
  sandbox: string;
  parentSessionId?: string;
  isContinuation?: boolean;
  conversationId?: string;
  title?: string;
  responseMode?: ResponseMode;
}

export class RunStreamRecorder {
  readonly dataDir: string;
  readonly runId: string;
  readonly eventsFile: string;
  readonly historyPath: string;
  readonly eventsPath: string;
  readonly startedMono: number;

  startedAt: string;
  seq = 0;
  phaseIndex = 1;
  phaseStartMono: number;
  started = false;
  finished = false;
  durationMs = 0;
  responseMode?: ResponseMode;

  source = 'delegate';
  backend: BackendId = 'codex';
  gatewayId = 'codex-native';
  protocol: GatewayProtocol = 'native-oauth';
  dshSessionMode?: DshSessionMode;
  responsibilityId = '';
  accountRouting: Pick<HistoryRecord, 'codex_account_id' | 'account_switched' | 'previous_session_id' | 'dsh_pool_id' | 'dsh_pool_member_id'> = {};
  title = 'Delegate run';
  titleSource = 'prompt';
  promptPreview = '';
  cd = '';
  conversationId = '';
  parentSessionId = '';
  isContinuation = false;
  mode: 'windows' | 'posix' = process.platform === 'win32' ? 'windows' : 'posix';
  model = '';
  reasoningEffort = '';
  sandbox = 'read-only';
  usageTotals: UsageTotals = emptyUsage();
  hasUsage = false;

  private eventsFd: number | null = null;
  private lastStreamText = new Map<string, { phaseId: string; text: string }>();
  private recordedMessages: RecordedMessage[] = [];

  constructor(options: { dataDir?: string; runId?: string } = {}) {
    this.dataDir = options.dataDir || resolveDataDir();
    this.runId = options.runId ? assertSafeRunId(options.runId) : makeRunId();
    this.eventsFile = `runs/${this.runId}.jsonl`;
    this.historyPath = getHistoryFilePath(this.dataDir);
    this.eventsPath = getRunEventsFilePath(this.dataDir, this.runId);
    this.startedAt = utcIsoNow();
    this.startedMono = performance.now();
    this.phaseStartMono = this.startedMono;
  }

  openEvents(exclusive = false): void {
    if (this.eventsFd !== null) return;
    mkdirSync(dirname(this.eventsPath), { recursive: true });
    const flags = fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_APPEND | (exclusive ? fsConstants.O_EXCL : 0);
    this.eventsFd = openSync(this.eventsPath, flags, 0o666);
  }

  close(): void {
    this.lastStreamText.clear();
    this.recordedMessages = [];
    if (this.eventsFd !== null) {
      try { closeSync(this.eventsFd); } catch { /* ignore */ }
      this.eventsFd = null;
    }
  }

  private appendEventRecord(record: StreamEvent | Record<string, unknown>): void {
    this.openEvents(false);
    appendFileSync(this.eventsFd!, JSON.stringify(record) + '\n', 'utf8');
  }

  private initialRecord(params: RunStartParams) {
    this.startedAt = utcIsoNow();
    this.phaseStartMono = performance.now();

    this.source = params.source || 'delegate';
    this.responseMode = params.responseMode;
    this.backend = params.backend;
    this.gatewayId = params.gatewayId;
    if (params.dsh_pool_id) this.accountRouting.dsh_pool_id = params.dsh_pool_id;
    if (params.dsh_pool_member_id) this.accountRouting.dsh_pool_member_id = params.dsh_pool_member_id;
    this.protocol = params.protocol;
    this.dshSessionMode = params.dshSessionMode;
    this.responsibilityId = params.responsibilityId || '';
    const explicitTitle = (params.title || '').trim().slice(0, 80);
    this.title = explicitTitle || derivePromptTitle(params.prompt) || 'Delegate run';
    this.titleSource = explicitTitle ? 'explicit' : 'prompt';
    this.promptPreview = compactTitleText(params.prompt, 240);
    this.cd = params.cd;
    this.conversationId = (params.conversationId || '').trim();
    this.parentSessionId = params.parentSessionId || '';
    this.isContinuation = Boolean(params.isContinuation);
    this.mode = params.mode;
    this.model = params.model;
    this.reasoningEffort = params.reasoningEffort;
    this.sandbox = params.sandbox;

    return {
      schema_version: 2,
      event: 'run.started',
      run_id: this.runId,
      timestamp: this.startedAt,
      finished_at: '',
      duration_ms: 0,
      status: 'running',
      response_mode: this.responseMode,
      source: this.source,
      backend: this.backend,
      gateway_id: this.gatewayId,
      ...this.accountRouting,
      protocol: this.protocol,
      ...(this.dshSessionMode ? { dsh_session_mode: this.dshSessionMode } : {}),
      ...(this.responsibilityId ? { responsibility_id: this.responsibilityId } : {}),
      title: this.title,
      title_source: this.titleSource,
      prompt_preview: this.promptPreview,
      cd: this.cd,
      session_id: this.parentSessionId,
      conversation_id: this.conversationId,
      parent_session_id: this.parentSessionId,
      is_continuation: this.isContinuation,
      mode: this.mode,
      model: this.model,
      reasoning_effort: this.reasoningEffort,
      sandbox: this.sandbox,
      changed_files: [],
      changed_files_count: 0,
      summary: '',
      error: '',
      events_file: this.eventsFile,
    } satisfies HistoryRecord;
  }

  stage(params: RunStartParams): HistoryRecord {
    const pending = { ...this.initialRecord(params), event: 'pending' };
    const dir = getPendingDirPath(this.dataDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, this.runId + '.json'), JSON.stringify(pending), { flag: 'wx' });
    return pending;
  }

  start(params: RunStartParams): void {
    if (this.started) return;
    this.started = true;
    const startedRecord = this.initialRecord(params);
    appendJsonlRecord(this.historyPath, startedRecord);
    this.appendEventRecord(startedRecord);

    this.emitEvent({
      kind: 'prompt',
      phase_id: '',
      duration_ms: 0,
      title: 'Prompt',
      text: params.prompt,
      images: params.images,
      raw_type: 'prompt',
    });
  }

  emitEvent(params: Pick<StreamEvent, 'images' | 'tool' | 'agent_id' | 'parent_agent_id' | 'agent_title' | 'browser_session_id' | 'approval_id'> & {
    kind: string;
    phase_id?: string;
    duration_ms?: number;
    title?: string;
    text?: string;
    command?: string;
    exit_code?: number | null;
    raw_type?: string;
    is_final_message?: boolean;
  }): StreamEvent {
    const ev: StreamEvent = {
      seq: this.seq + 1,
      ts: utcIsoNow(),
      kind: params.kind,
      phase_id: params.phase_id ?? `phase-${this.phaseIndex}`,
      duration_ms: Math.max(0, Math.round(params.duration_ms ?? 0)),
      title: params.title ?? '',
      text: params.text ?? '',
      command: params.command ?? '',
      exit_code: params.exit_code ?? null,
      raw_type: params.raw_type ?? params.kind,
      ...(params.tool !== undefined ? { tool: params.tool } : {}),
      ...(params.agent_id !== undefined ? { agent_id: params.agent_id } : {}),
      ...(params.parent_agent_id !== undefined ? { parent_agent_id: params.parent_agent_id } : {}),
      ...(params.agent_title !== undefined ? { agent_title: params.agent_title } : {}),
      ...(params.browser_session_id !== undefined ? { browser_session_id: params.browser_session_id } : {}),
      ...(params.approval_id !== undefined ? { approval_id: params.approval_id } : {}),
      ...(params.is_final_message !== undefined ? { is_final_message: params.is_final_message } : {}),
      ...(params.images?.length ? { images: params.images } : {}),
    };
    if (ev.raw_type === 'item.delta' && isRootStreamSlot(ev)) {
      if (!ev.text) return { ...ev, seq: this.seq };
      this.appendEventRecord(ev);
      this.seq = ev.seq;
      this.lastStreamText.delete(ev.title);
      return ev;
    }
    const updating = ev.raw_type === 'item.updated' && isRootStreamSlot(ev);
    const slot = updating ? this.lastStreamText.get(ev.title) : undefined;
    const prev = slot?.phaseId === ev.phase_id ? slot : undefined;
    if (prev && ev.text === prev.text) return { ...ev, seq: this.seq };
    const record = prev && ev.text.startsWith(prev.text)
      ? { ...ev, raw_type: 'item.delta', text: ev.text.slice(prev.text.length) }
      : ev;
    this.appendEventRecord(record);
    this.seq = ev.seq;
    if (prev) prev.text = ev.text;
    else if (updating) this.lastStreamText.set(ev.title, { phaseId: ev.phase_id, text: ev.text });
    else if (!ev.agent_id && ev.kind !== 'warning') {
      const title = finalizedStreamTitle(ev);
      if (title) this.lastStreamText.delete(title);
      else this.lastStreamText.clear();
    }
    if (ev.kind === 'message') {
      this.recordedMessages.push({ text: ev.text, raw_type: ev.raw_type, is_final_message: ev.is_final_message });
    }
    return ev;
  }

  addUsage(usage: Partial<UsageTotals> | null | undefined): void {
    if (!usage) return;
    const norm = normalizeUsage({
      input_tokens: usage.input_tokens ?? 0,
      cached_input_tokens: usage.cached_input_tokens ?? 0,
      output_tokens: usage.output_tokens ?? 0,
      reasoning_output_tokens: usage.reasoning_output_tokens ?? 0,
    });
    if (!norm) return;
    this.hasUsage = true;
    this.usageTotals.input_tokens += norm.input_tokens;
    this.usageTotals.cached_input_tokens += norm.cached_input_tokens;
    this.usageTotals.output_tokens += norm.output_tokens;
    this.usageTotals.reasoning_output_tokens += norm.reasoning_output_tokens;
  }

  advancePhase(): void {
    this.lastStreamText.clear();
    this.phaseIndex += 1;
    this.phaseStartMono = performance.now();
  }

  finish(params: {
    status: RunStatus;
    sessionId?: string;
    changedFiles?: string[];
    summary?: string;
    finalOutput?: string;
    error?: string;
  }): void {
    if (this.finished) return;

    const changedFiles = params.changedFiles ?? [];
    const durationMs = Math.max(0, Math.round(performance.now() - this.startedMono));
    const finishedAt = utcIsoNow();
    const effectiveSummary = params.finalOutput ?? (params.summary || (this.started
      ? selectFinalMessageText(this.recordedMessages) : readLegacyFinalMessages(this.dataDir, this.runId)));
    const derivedTitle = this.titleSource === 'explicit'
      ? this.title
      : (firstSentenceSummary(effectiveSummary, 60) || this.title);
    this.title = derivedTitle;
    this.durationMs = durationMs;

    const finishedRecord: Record<string, unknown> = {
      schema_version: 2,
      event: 'run.finished',
      run_id: this.runId,
      timestamp: this.startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      status: params.status,
      response_mode: this.responseMode,
      source: this.source,
      backend: this.backend,
      gateway_id: this.gatewayId,
      ...this.accountRouting,
      protocol: this.protocol,
      ...(this.dshSessionMode ? { dsh_session_mode: this.dshSessionMode } : {}),
      ...(this.responsibilityId ? { responsibility_id: this.responsibilityId } : {}),
      title: derivedTitle,
      title_source: this.titleSource,
      prompt_preview: this.promptPreview,
      cd: this.cd,
      session_id: params.sessionId || this.parentSessionId,
      conversation_id: this.conversationId,
      parent_session_id: this.parentSessionId,
      is_continuation: this.isContinuation,
      mode: this.mode,
      model: this.model,
      reasoning_effort: this.reasoningEffort,
      sandbox: this.sandbox,
      changed_files: changedFiles,
      changed_files_count: countChangedFiles(changedFiles),
      summary: effectiveSummary.slice(0, MAX_HISTORY_SUMMARY_CHARS),
      ...(effectiveSummary.length > MAX_HISTORY_SUMMARY_CHARS ? { summary_truncated: true } : {}),
      error: params.error ?? '',
      events_file: this.eventsFile,
      ...(this.hasUsage ? { usage: this.usageTotals } : {}),
    };

    const path = getRunFinalOutputPath(this.dataDir, this.runId);
    atomicWriteText(path, effectiveSummary, 0o600);
    appendJsonlRecord(this.historyPath, finishedRecord);
    this.finished = true;
    this.appendEventRecord(finishedRecord);
    this.lastStreamText.clear();
    this.recordedMessages = [];
  }
}
