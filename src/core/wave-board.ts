import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadRuntimeConfig } from './config.js';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import { runDiff } from './git.js';
import { applyLiveness, ensureRunFinalOutput, normalizeWorkspacePath, readHistoryRuns, readPendingRun, utcIsoNow } from './history.js';
import { assertSafeId, getRunFinalOutputPath, getWavesDirPath } from './paths.js';
import type { BackendId, HistoryRecord, ResponseMode, RuleVerifyMode, RunStatus, SandboxMode } from './types.js';
import { checkScopeViolations, getWorktreeChanges, type WorktreeHandle } from './worktree.js';

const MAX_LATEST_ENTRIES = 200;
const MAX_CONTEXT_FILES_BYTES = 16 * 1024;
const MAX_WORKER_REF_BYTES = 12 * 1024;
const MAX_TOTAL_REF_BYTES = 24 * 1024;
const MAX_CONTINUITY_CHARS = 4000;
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_WORKER_NAMES = new Set(['all', 'host']);

export type WorkspacePolicy = 'auto' | 'inherit' | 'worktree';
export type WorktreeStatus = 'none' | 'active' | 'merged' | 'discarded';
export type BoardPostKind = 'wave_init' | 'brief' | 'note' | 'steer' | 'send' | 'done' | 'error' | 'stop' | 'merge' | 'discard';

export interface WorkerState {
  name: string;
  latest_run_id: string;
  run_ids: string[];
  session_id: string;
  backend?: BackendId;
  gateway?: string;
  responsibility_id?: string;
  model?: string;
  reasoning_effort?: string;
  sandbox?: SandboxMode;
  response_mode?: ResponseMode;
  timeout_seconds?: number | null;
  subagent?: boolean;
  verify?: string;
  verify_mode?: RuleVerifyMode;
  source?: string;
  workspace: 'inherit' | 'worktree';
  effective_cd: string;
  worktree?: WorktreeHandle;
  worktree_status: WorktreeStatus;
  allowed_paths?: string[];
  last_status: RunStatus;
  last_duration_ms?: number;
  last_summary?: string;
  last_error?: string;
  last_changed_files?: string[];
  last_scope_violations?: string[];
  final_output_path?: string;
  last_done_seq?: number;
  last_synced_run_id?: string;
}

export interface WaveState {
  schema_version: 1;
  wave_id: string;
  conversation_id: string;
  base_cd: string;
  goal?: string;
  contract?: string;
  context_files?: string[];
  head_seq: number;
  created_at: string;
  updated_at: string;
  workers: Record<string, WorkerState>;
}

export interface BoardPost {
  seq: number;
  at: string;
  author: string;
  kind: BoardPostKind;
  to?: string;
  run_id?: string;
  text: string;
  changed_files?: string[];
  scope_violations?: string[];
}

interface LatestIndex {
  by_conversation: Record<string, string>;
  by_cd: Record<string, string>;
  latest: string | null;
}

const getWaveDirPath = (dataDir: string, waveId: string) => join(getWavesDirPath(dataDir), assertSafeId(waveId, 'wave_id'));
const getWaveFilePath = (dataDir: string, waveId: string) => join(getWaveDirPath(dataDir, waveId), 'wave.json');
const getBoardFilePath = (dataDir: string, waveId: string) => join(getWaveDirPath(dataDir, waveId), 'board.jsonl');
const getLatestIndexPath = (dataDir: string) => join(getWavesDirPath(dataDir), 'latest.json');

export function makeWaveId(): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  return `wave-${stamp}-${randomBytes(4).toString('hex')}`;
}

export function validateWorkerName(
  rawName: unknown,
  existingNames?: Iterable<string>,
): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name || !WORKER_NAME_RE.test(name)) {
    return { ok: false, error: `Invalid worker name "${String(rawName ?? '')}": must match /^[a-z0-9][a-z0-9_-]{0,31}$/i.` };
  }
  const lower = name.toLowerCase();
  if (RESERVED_WORKER_NAMES.has(lower)) {
    return { ok: false, error: `Worker name "${name}" is reserved ("all" and "host" are reserved).` };
  }
  if (existingNames) {
    for (const existing of existingNames) {
      if (existing.toLowerCase() === lower) {
        return { ok: false, error: `Worker name "${name}" collides with "${existing}" (case-insensitive).` };
      }
    }
  }
  return { ok: true, name };
}

export function findWorker(wave: WaveState, name: string): WorkerState | undefined {
  if (Object.hasOwn(wave.workers, name)) return wave.workers[name];
  const lower = name.trim().toLowerCase();
  return lower ? Object.values(wave.workers).find((w) => w.name.toLowerCase() === lower) : undefined;
}

function lruSet(map: Record<string, string>, key: string, value: string): void {
  if (!key) return;
  delete map[key];
  map[key] = value;
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length - MAX_LATEST_ENTRIES; i += 1) delete map[keys[i]];
}

export function recordWaveLatest(dataDir: string, wave: Pick<WaveState, 'wave_id' | 'conversation_id' | 'base_cd'>): void {
  const latestPath = getLatestIndexPath(dataDir);
  mkdirSync(getWavesDirPath(dataDir), { recursive: true });
  withFileLock(latestPath, () => {
    const raw = readJsonSafe<Partial<LatestIndex>>(latestPath);
    const index: LatestIndex = {
      by_conversation: raw?.by_conversation && typeof raw.by_conversation === 'object' ? { ...raw.by_conversation } : {},
      by_cd: raw?.by_cd && typeof raw.by_cd === 'object' ? { ...raw.by_cd } : {},
      latest: typeof raw?.latest === 'string' ? raw.latest : null,
    };
    if (wave.conversation_id) lruSet(index.by_conversation, wave.conversation_id, wave.wave_id);
    if (wave.base_cd) lruSet(index.by_cd, normalizeWorkspacePath(wave.base_cd), wave.wave_id);
    index.latest = wave.wave_id;
    atomicWriteJson(latestPath, index);
  });
}

export function createWave(
  dataDir: string,
  init: {
    wave_id?: string;
    conversation_id?: string;
    base_cd: string;
    goal?: string;
    contract?: string;
    context_files?: string[];
    workers?: Record<string, WorkerState>;
  },
): WaveState {
  const waveId = assertSafeId(init.wave_id || makeWaveId(), 'wave_id');
  const now = utcIsoNow();
  const wave: WaveState = {
    schema_version: 1,
    wave_id: waveId,
    conversation_id: init.conversation_id || '',
    base_cd: resolve(init.base_cd),
    ...(init.goal ? { goal: init.goal } : {}),
    ...(init.contract ? { contract: init.contract } : {}),
    ...(init.context_files?.length ? { context_files: [...init.context_files] } : {}),
    head_seq: 0,
    created_at: now,
    updated_at: now,
    workers: init.workers ? { ...init.workers } : {},
  };
  mkdirSync(getWaveDirPath(dataDir, waveId), { recursive: true });
  const wavePath = getWaveFilePath(dataDir, waveId);
  withFileLock(wavePath, () => atomicWriteJson(wavePath, wave));
  recordWaveLatest(dataDir, wave);
  return wave;
}

export function readWave(dataDir: string, waveId: string): WaveState | null {
  try {
    const safeId = assertSafeId(waveId, 'wave_id');
    const wave = readJsonSafe<WaveState>(getWaveFilePath(dataDir, safeId));
    return wave && typeof wave === 'object' && wave.wave_id === safeId && wave.workers ? wave : null;
  } catch {
    return null;
  }
}

export function updateWave(dataDir: string, waveId: string, updater: (wave: WaveState) => WaveState | void): WaveState {
  const safeId = assertSafeId(waveId, 'wave_id');
  const wavePath = getWaveFilePath(dataDir, safeId);
  return withFileLock(wavePath, () => {
    const current = readJsonSafe<WaveState>(wavePath);
    if (!current || current.wave_id !== safeId) throw new Error(`Wave not found: ${safeId}`);
    const next = updater(current) ?? current;
    next.updated_at = utcIsoNow();
    atomicWriteJson(wavePath, next);
    return next;
  });
}

export function resolveWaveId(
  dataDir: string,
  query: { wave_id?: string; conversation_id?: string; cd?: string; worker_name?: string },
): string | null {
  if (query.wave_id?.trim()) return readWave(dataDir, query.wave_id.trim())?.wave_id ?? null;

  const index = readJsonSafe<Partial<LatestIndex>>(getLatestIndexPath(dataDir));
  const convId = query.conversation_id?.trim() || '';
  const normCd = query.cd?.trim() ? normalizeWorkspacePath(query.cd.trim()) : '';
  const workerName = query.worker_name?.trim() || '';
  const candidates = [
    convId ? index?.by_conversation?.[convId] : undefined,
    normCd ? index?.by_cd?.[normCd] : undefined,
    index?.latest ?? undefined,
  ];
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    const wave = readWave(dataDir, cand);
    if (wave && (!workerName || findWorker(wave, workerName))) return wave.wave_id;
  }

  if (workerName) {
    const wavesDir = getWavesDirPath(dataDir);
    if (existsSync(wavesDir)) {
      const waves = readdirSync(wavesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => readWave(dataDir, e.name))
        .filter((w): w is WaveState => Boolean(w && findWorker(w, workerName)))
        .sort((a, b) => Date.parse(b.updated_at || b.created_at) - Date.parse(a.updated_at || a.created_at));
      if (convId) {
        const hit = waves.find((w) => w.conversation_id === convId);
        if (hit) return hit.wave_id;
      }
      if (normCd) {
        const hit = waves.find((w) => normalizeWorkspacePath(w.base_cd) === normCd);
        if (hit) return hit.wave_id;
      }
      if (waves[0]) return waves[0].wave_id;
    }
  }
  return null;
}

function parseBoardLine(line: string): BoardPost | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as BoardPost;
    return obj && typeof obj === 'object' && Number.isFinite(obj.seq) ? obj : null;
  } catch {
    return null;
  }
}

export function readBoardPosts(dataDir: string, waveId: string, opts?: { since?: number; limit?: number }): BoardPost[] {
  const boardPath = getBoardFilePath(dataDir, waveId);
  if (!existsSync(boardPath)) return [];
  const all = readFileSync(boardPath, 'utf8').split(/\r?\n/).map(parseBoardLine).filter((p): p is BoardPost => p !== null);
  const since = typeof opts?.since === 'number' && Number.isFinite(opts.since) ? opts.since : undefined;
  const limit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : undefined;
  if (since !== undefined) {
    const filtered = all.filter((p) => p.seq > since);
    return limit !== undefined ? filtered.slice(0, limit) : filtered;
  }
  return limit !== undefined && all.length > limit ? all.slice(all.length - limit) : all;
}

export function appendBoardPost(dataDir: string, waveId: string, input: Omit<BoardPost, 'seq' | 'at'>): BoardPost {
  const safeId = assertSafeId(waveId, 'wave_id');
  const boardPath = getBoardFilePath(dataDir, safeId);
  mkdirSync(getWaveDirPath(dataDir, safeId), { recursive: true });
  return withFileLock(boardPath, () => {
    let lastSeq = 0;
    if (existsSync(boardPath)) {
      const lines = readFileSync(boardPath, 'utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const parsed = parseBoardLine(lines[i]);
        if (parsed) { lastSeq = parsed.seq; break; }
      }
    }
    const post: BoardPost = {
      seq: lastSeq + 1,
      at: utcIsoNow(),
      author: input.author,
      kind: input.kind,
      ...(input.to ? { to: input.to } : {}),
      ...(input.run_id ? { run_id: input.run_id } : {}),
      text: input.text,
      ...(input.changed_files?.length ? { changed_files: input.changed_files } : {}),
      ...(input.scope_violations?.length ? { scope_violations: input.scope_violations } : {}),
    };
    appendFileSync(boardPath, JSON.stringify(post) + '\n', 'utf8');
    return post;
  });
}

/** Appends a board post and advances `wave.head_seq` (plus optional worker mutation) atomically under wave lock. */
export function postAndUpdateWave(
  dataDir: string,
  waveId: string,
  postInput: Omit<BoardPost, 'seq' | 'at'>,
  mutate?: (wave: WaveState, post: BoardPost) => void,
): { wave: WaveState; post: BoardPost } {
  let post!: BoardPost;
  const wave = updateWave(dataDir, waveId, (cur) => {
    post = appendBoardPost(dataDir, waveId, postInput);
    cur.head_seq = Math.max(cur.head_seq, post.seq);
    mutate?.(cur, post);
  });
  return { wave, post };
}

function readSummaryText(dataDir: string, record: HistoryRecord, finalOutputPath?: string): string {
  const direct = String(record.summary || '').trim();
  const path = finalOutputPath || getRunFinalOutputPath(dataDir, record.run_id);
  try {
    if (existsSync(path)) {
      const fileText = readFileSync(path, 'utf8').trim();
      if (fileText.length >= direct.length) return fileText;
    }
  } catch { /* fall back to inline summary */ }
  return direct;
}

const isTerminalStatus = (status: RunStatus) =>
  status === 'completed' || status === 'error' || status === 'cancelled' || status === 'timeout';

export async function syncWaveFromRuns(dataDir: string, waveId: string): Promise<WaveState | null> {
  const initial = readWave(dataDir, waveId);
  if (!initial) return null;

  const historyMap = new Map(readHistoryRuns(dataDir).map((r) => [r.run_id, r]));
  const timeoutSeconds = loadRuntimeConfig({ dataDir, includeToml: false }).timeout_seconds;
  const pendingSyncs: Array<{
    name: string; runId: string; record: HistoryRecord;
    changedFiles: string[]; scopeViolations: string[]; summary: string; finalOutputPath?: string;
  }> = [];

  for (const worker of Object.values(initial.workers)) {
    const runId = worker.latest_run_id;
    if (!runId || worker.last_synced_run_id === runId) continue;
    let record = historyMap.get(runId) || readPendingRun(dataDir, runId);
    if (!record) continue;
    if (record.status === 'running') [record] = applyLiveness([record], dataDir, timeoutSeconds);
    if (!isTerminalStatus(record.status)) continue;

    let changedFiles = Array.isArray(record.changed_files) ? [...record.changed_files] : [];
    if (worker.worktree && worker.worktree_status === 'active' && existsSync(worker.worktree.worktree_path)) {
      try { changedFiles = (await getWorktreeChanges(worker.worktree)).changed_files; } catch { /* keep record */ }
    }
    const scopeViolations = checkScopeViolations(changedFiles, worker.allowed_paths);
    let finalOutputPath: string | undefined;
    try { finalOutputPath = ensureRunFinalOutput(dataDir, record); } catch { /* optional on error */ }
    pendingSyncs.push({
      name: worker.name, runId, record, changedFiles, scopeViolations,
      summary: readSummaryText(dataDir, record, finalOutputPath), finalOutputPath,
    });
  }
  if (pendingSyncs.length === 0) return initial;

  const wavePath = getWaveFilePath(dataDir, waveId);
  return withFileLock(wavePath, () => {
    const current = readJsonSafe<WaveState>(wavePath);
    if (!current || current.wave_id !== initial.wave_id) return null;
    let mutated = false;
    for (const item of pendingSyncs) {
      const worker = current.workers[item.name];
      if (!worker || worker.latest_run_id !== item.runId || worker.last_synced_run_id === item.runId) continue;
      const isDone = item.record.status === 'completed';
      const post = appendBoardPost(dataDir, current.wave_id, {
        author: worker.name,
        kind: isDone ? 'done' : 'error',
        run_id: item.runId,
        text: (isDone ? (item.summary || 'Completed.') : (item.record.error || item.summary || `Ended with status ${item.record.status}.`)).slice(0, 600),
        changed_files: item.changedFiles,
        scope_violations: item.scopeViolations,
      });
      if (item.record.session_id) worker.session_id = item.record.session_id;
      worker.last_status = item.record.status;
      worker.last_duration_ms = item.record.duration_ms;
      worker.last_summary = item.summary;
      worker.last_error = item.record.error || '';
      worker.last_changed_files = item.changedFiles;
      worker.last_scope_violations = item.scopeViolations;
      if (item.finalOutputPath) worker.final_output_path = item.finalOutputPath;
      worker.last_done_seq = post.seq;
      worker.last_synced_run_id = item.runId;
      current.head_seq = Math.max(current.head_seq, post.seq);
      mutated = true;
    }
    if (mutated) {
      current.updated_at = utcIsoNow();
      atomicWriteJson(wavePath, current);
    }
    return current;
  });
}

function resolveContainedContextFile(baseCd: string, rawFile: string): string | null {
  try {
    const realBase = realpathSync(resolve(baseCd));
    const candidate = isAbsolute(rawFile) ? resolve(rawFile) : resolve(realBase, rawFile);
    if (!lstatSync(candidate).isFile()) return null;
    const realTarget = realpathSync(candidate);
    const rel = relative(realBase, realTarget);
    return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? realTarget : null;
  } catch {
    return null;
  }
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, maxBytes)), truncated: true };
}

async function renderReferencedOutputs(dataDir: string, wave: WaveState, fromRefs: string[]): Promise<string> {
  const blocks: string[] = [];
  let remainingTotal = MAX_TOTAL_REF_BYTES;
  let postsCache: BoardPost[] | undefined;

  for (const rawRef of fromRefs) {
    if (remainingTotal <= 0) break;
    const ref = rawRef.trim();
    if (!ref) continue;
    const seqMatch = /^#(\d+)$/.exec(ref);
    if (seqMatch) {
      postsCache ??= readBoardPosts(dataDir, wave.wave_id);
      const post = postsCache.find((p) => p.seq === Number(seqMatch[1]));
      if (!post) continue;
      const capped = truncateUtf8Bytes(`### Post #${post.seq} (${post.author} [${post.kind}])\n${post.text}`, Math.min(MAX_WORKER_REF_BYTES, remainingTotal));
      blocks.push(capped.truncated ? `${capped.text}\n... [truncated]` : capped.text);
      remainingTotal -= Buffer.byteLength(capped.text, 'utf8');
      continue;
    }
    const refWorker = findWorker(wave, ref);
    if (!refWorker) continue;
    const parts: string[] = [`### Worker ${refWorker.name} (status: ${refWorker.last_status})`];
    if (refWorker.last_summary) parts.push(`Summary:\n${refWorker.last_summary.slice(0, 1500)}`);

    let diffText = '';
    if (refWorker.worktree && refWorker.worktree_status === 'active' && existsSync(refWorker.worktree.worktree_path)) {
      try { diffText = (await getWorktreeChanges(refWorker.worktree, MAX_WORKER_REF_BYTES)).diff; } catch { /* ignore */ }
    } else if (refWorker.last_changed_files?.length) {
      const historyRecord = readHistoryRuns(dataDir).find((r) => r.run_id === refWorker.latest_run_id);
      if (historyRecord) {
        const chunks: string[] = [];
        for (const entry of refWorker.last_changed_files.slice(0, 20)) {
          const clean = entry.replace(/^[MADRCUT?!]{1,2}\s+/, '').trim();
          if (!clean) continue;
          const res = await runDiff(historyRecord, clean);
          if (res.ok && res.diff) chunks.push(res.diff);
          if (Buffer.byteLength(chunks.join('\n'), 'utf8') >= MAX_WORKER_REF_BYTES) break;
        }
        diffText = chunks.join('\n');
      }
    }
    if (diffText) parts.push(`Diff:\n\`\`\`diff\n${diffText}\n\`\`\``);
    else if (refWorker.last_changed_files?.length) parts.push(`Changed files:\n${refWorker.last_changed_files.join('\n')}`);

    const capped = truncateUtf8Bytes(parts.join('\n'), Math.min(MAX_WORKER_REF_BYTES, remainingTotal));
    blocks.push(capped.truncated ? `${capped.text}\n... [truncated]` : capped.text);
    remainingTotal -= Buffer.byteLength(capped.text, 'utf8');
  }
  return blocks.join('\n\n');
}

export async function buildWorkerPromptPack(params: {
  dataDir: string; wave: WaveState; worker: WorkerState; taskPrompt: string;
  fromRefs?: string[]; sessionResetFallback?: boolean; verifyDirective?: string; explicitVerify?: boolean;
}): Promise<string> {
  const { dataDir, wave, worker, taskPrompt, fromRefs, sessionResetFallback, verifyDirective, explicitVerify } = params;
  const siblingCount = Object.keys(wave.workers).length;
  const hasContextFiles = Boolean(wave.context_files?.length);
  const hasAllowedPaths = Boolean(worker.allowed_paths?.length);
  const hasFromRefs = Boolean(fromRefs?.length);
  const hasContinuity = Boolean(sessionResetFallback && worker.last_summary);

  if (!wave.goal && !wave.contract && !hasContextFiles && !hasAllowedPaths && siblingCount <= 1 && !hasFromRefs && !hasContinuity && !explicitVerify && !worker.responsibility_id) {
    return taskPrompt;
  }

  const sections: string[] = [];
  const ctxLines = [
    `- Wave ID: ${wave.wave_id}`,
    `- Worker: ${worker.name}`,
    `- Workspace: ${worker.workspace} (${worker.effective_cd})`,
  ];
  if (wave.goal) ctxLines.push(`- Goal: ${wave.goal}`);
  if (wave.contract) ctxLines.push(`- Contract: ${wave.contract}`);
  if (hasAllowedPaths) ctxLines.push(`- Allowed Paths: ${worker.allowed_paths!.join(', ')}`);
  if (verifyDirective) ctxLines.push(`- Verification: ${verifyDirective}`);
  if (siblingCount > 1) {
    ctxLines.push(`- Siblings: ${Object.values(wave.workers).filter((w) => w.name !== worker.name).map((w) => `${w.name} (${w.last_status})`).join(', ')}`);
  }
  sections.push(`## Wave Context\n${ctxLines.join('\n')}`);

  if (hasContextFiles) {
    const fileBlocks: string[] = [];
    let remaining = MAX_CONTEXT_FILES_BYTES;
    for (const rawFile of wave.context_files!) {
      if (remaining <= 0) break;
      const resolvedFile = resolveContainedContextFile(wave.base_cd, rawFile);
      if (!resolvedFile) {
        fileBlocks.push(`### ${rawFile}\n[Skipped: path is outside workspace root or unreadable]`);
        continue;
      }
      const capped = truncateUtf8Bytes(readFileSync(resolvedFile, 'utf8'), remaining);
      fileBlocks.push(`### ${rawFile}\n\`\`\`\n${capped.text}${capped.truncated ? '\n... [truncated]' : ''}\n\`\`\``);
      remaining -= Buffer.byteLength(capped.text, 'utf8');
    }
    if (fileBlocks.length > 0) sections.push(`## Context Files\n${fileBlocks.join('\n\n')}`);
  }

  if (hasFromRefs) {
    const rendered = await renderReferencedOutputs(dataDir, wave, fromRefs!);
    if (rendered) sections.push(`## Referenced Outputs\n${rendered}`);
  }
  if (hasContinuity) {
    sections.push(`## Previous Turn Continuity\nPrevious session could not be resumed; prior summary:\n${worker.last_summary!.slice(0, MAX_CONTINUITY_CHARS)}`);
  }
  sections.push(`## Task\n${taskPrompt}`);
  return sections.join('\n\n');
}

export function formatWaveSummaryBudget(workerCount: number): number {
  if (workerCount <= 1) return 1500;
  return workerCount <= 4 ? 650 : 400;
}

export function collectProtectedWaveIds(dataDir: string, protectedRunIds: Set<string>): Set<string> {
  const protectedWaveIds = new Set<string>();
  const wavesDir = getWavesDirPath(dataDir);
  if (!existsSync(wavesDir)) return protectedWaveIds;
  for (const entry of readdirSync(wavesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const wave = readWave(dataDir, entry.name);
    if (wave && Object.values(wave.workers).some((w) => Boolean(w.latest_run_id && protectedRunIds.has(w.latest_run_id)))) {
      protectedWaveIds.add(wave.wave_id);
    }
  }
  return protectedWaveIds;
}

export function cleanupStaleWaves(dataDir: string, protectedRunIds: Set<string>, cutoffMs: number): number {
  const wavesDir = getWavesDirPath(dataDir);
  if (!existsSync(wavesDir)) return 0;

  let removed = 0;
  const removedIds = new Set<string>();
  for (const entry of readdirSync(wavesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const waveDir = join(wavesDir, entry.name);
    const wave = readWave(dataDir, entry.name);
    try {
      if (wave) {
        if (Object.values(wave.workers).some((w) => Boolean(w.latest_run_id && protectedRunIds.has(w.latest_run_id)))) continue;
        const parsedTs = Date.parse(wave.updated_at || wave.created_at);
        if (!((Number.isFinite(parsedTs) ? parsedTs : statSync(waveDir).mtimeMs) < cutoffMs)) continue;
      } else if (!(statSync(waveDir).mtimeMs < cutoffMs)) {
        continue;
      }
      rmSync(waveDir, { recursive: true, force: true });
      removed += 1;
      removedIds.add(entry.name);
    } catch { /* best effort */ }
  }

  const latestPath = getLatestIndexPath(dataDir);
  if (removedIds.size > 0 && existsSync(latestPath)) {
    try {
      withFileLock(latestPath, () => {
        const raw = readJsonSafe<Partial<LatestIndex>>(latestPath);
        if (!raw) return;
        atomicWriteJson(latestPath, {
          by_conversation: Object.fromEntries(Object.entries(raw.by_conversation || {}).filter(([, wid]) => !removedIds.has(wid))),
          by_cd: Object.fromEntries(Object.entries(raw.by_cd || {}).filter(([, wid]) => !removedIds.has(wid))),
          latest: raw.latest && !removedIds.has(raw.latest) ? raw.latest : null,
        });
      });
    } catch { /* best effort */ }
  }
  return removed;
}
