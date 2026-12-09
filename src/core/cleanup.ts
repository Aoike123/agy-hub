import { existsSync, readFileSync, statSync, type Dirent, type Stats } from 'node:fs';
import { lstat, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicWriteText, withFileLock } from './fs-atomic.js';
import { getActiveDirPath, getHistoryFilePath, getPendingDirPath, getRunsDirPath } from './paths.js';
import { cleanupStaleWaves, collectProtectedWaveIds } from './wave-board.js';
import { cleanupStaleWorktrees } from './worktree.js';

const MAX_HISTORY_REWRITE_BYTES = 64 * 1024 * 1024;

interface CleanupOptions {
  now?: number;
  runRetentionDays?: number;
  summaryRetentionDays?: number;
  maxRunsBytes?: number;
  activeGraceMs?: number;
  minKeepRuns?: number;
  protectedProfileDirs?: Iterable<string>;
}

interface CleanupResult {
  removedActive: number;
  removedProfiles: number;
  removedEventLogs: number;
  removedRuns: number;
  removedHistoryRuns: number;
  removedWaves: number;
  removedWorktrees: number;
  freedBytes: number;
}

async function readDirectory(path: string): Promise<Dirent[] | undefined> {
  try {
    if (!(await lstat(path)).isDirectory()) return undefined;
    return await readdir(path, { withFileTypes: true });
  } catch (err) {
    // An unreadable marker directory cannot be treated as empty.
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined;
  }
}

function markerIds(entries: Dirent[]): string[] {
  return entries.filter(entry => entry.name.endsWith('.json')).map(entry => entry.name.slice(0, -5));
}

function isAbsent(path: string): Promise<boolean> {
  return lstat(path).then(() => false, err => err.code === 'ENOENT');
}

function sameFile(before: Stats, after: Stats): boolean {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function processHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function removeStaleMarkers(dir: string, entries: Dirent[], cutoff: number, result: CleanupResult) {
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(dir, entry.name);
    try {
      const stats = await lstat(path);
      if (!stats.isFile() || !(stats.mtimeMs < cutoff)) continue;
      const marker = JSON.parse(await readFile(path, 'utf8'));
      const pid = marker?.owner_pid || marker?.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || !processHasExited(pid)) continue;
      if (!sameFile(stats, await lstat(path))) continue;
      await unlink(path);
      result.removedActive++;
      if (await isAbsent(path)) await unlink(join(dir, entry.name.slice(0, -5) + '.cancel'));
    } catch {
      // A malformed marker or a failed removal must not stop the sweep.
    }
  }
}

function normalizeProfileDir(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

interface ProfileOwner {
  runId?: string;
  pid?: number;
}

async function readProfileOwner(dir: string): Promise<ProfileOwner | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, 'agy-hub-owner.json'), 'utf8')) as {
      run_id?: unknown;
      pid?: unknown;
    };
    if (!parsed || typeof parsed !== 'object') return undefined;
    return {
      runId: typeof parsed.run_id === 'string' && parsed.run_id ? parsed.run_id : undefined,
      pid: Number.isSafeInteger(parsed.pid) && (parsed.pid as number) > 0 ? (parsed.pid as number) : undefined,
    };
  } catch {
    return undefined;
  }
}

function isProfileOwnerAlive(
  owner: ProfileOwner | undefined,
  protectedIds: Set<string>,
  hasLocalDirList: boolean,
): boolean {
  if (!owner) return false;
  if (owner.runId && protectedIds.has(owner.runId)) return true;
  if (owner.pid !== undefined && (!hasLocalDirList || owner.pid !== process.pid) && !processHasExited(owner.pid)) {
    return true;
  }
  return false;
}

async function removeOrphanProfiles(
  dir: string,
  protectedIds: Set<string>,
  protectedDirs: Set<string>,
  hasLocalDirList: boolean,
  cutoff: number,
  result: CleanupResult,
) {
  // BrowserSessionManager uses this sanitized run ID followed by a UUID.
  const livePrefixes = new Set([...protectedIds].map(id => id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)));
  const profileName = /^([a-z0-9_-]{1,64})-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
  for (const entry of await readDirectory(dir) ?? []) {
    if (!entry.isDirectory()) continue;
    const prefix = profileName.exec(entry.name)?.[1];
    const path = join(dir, entry.name);
    if (protectedDirs.has(normalizeProfileDir(path))) continue;
    if (!prefix || livePrefixes.has(prefix)) continue;
    if (isProfileOwnerAlive(await readProfileOwner(path), protectedIds, hasLocalDirList)) continue;
    try {
      const stats = await lstat(path);
      if (!stats.isDirectory() || !(stats.mtimeMs < cutoff)) continue;
      if (protectedDirs.has(normalizeProfileDir(path))) continue;
      if (isProfileOwnerAlive(await readProfileOwner(path), protectedIds, hasLocalDirList)) continue;
      await rm(path, { recursive: true });
      result.removedProfiles++;
    } catch {
      // A browser or another cleanup may already be removing this directory.
    }
  }
}

async function removeOrphanApprovals(
  dataDir: string,
  protectedIds: Set<string>,
  cutoff: number,
): Promise<void> {
  const approvalsRoot = join(dataDir, 'approvals');
  for (const entry of await readDirectory(approvalsRoot) ?? []) {
    if (!entry.isDirectory() || protectedIds.has(entry.name)) continue;
    const dirPath = join(approvalsRoot, entry.name);
    try {
      const stats = await lstat(dirPath);
      if (!stats.isDirectory() || !(stats.mtimeMs < cutoff)) continue;
      if (protectedIds.has(entry.name)) continue;
      await rm(dirPath, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of orphan approval directories.
    }
  }
}

async function removeOrphanDshPatches(
  dataDir: string,
  cutoff: number,
): Promise<void> {
  const dshHomesDir = join(dataDir, 'homes', 'dsh');
  const patchRe = /^agy-hub-[a-f0-9-]+\.patch\.yml$/i;
  for (const gwDir of await readDirectory(dshHomesDir) ?? []) {
    if (!gwDir.isDirectory()) continue;
    const gwPath = join(dshHomesDir, gwDir.name);
    for (const file of await readDirectory(gwPath) ?? []) {
      if (!file.isFile() || !patchRe.test(file.name)) continue;
      const filePath = join(gwPath, file.name);
      try {
        const stats = await lstat(filePath);
        if (stats.isFile() && stats.mtimeMs < cutoff) {
          await unlink(filePath);
        }
      } catch {
        // Ignore concurrent removal or read errors.
      }
    }
  }
}

interface ArtifactFile {
  path: string;
  stats: Stats;
}

interface RunArtifacts {
  id: string;
  mtimeMs: number;
  eventLog?: ArtifactFile;
  summaries: ArtifactFile[];
}

interface PruneRunsResult {
  removedRunIds: Set<string>;
  existingRunIds?: Set<string>;
}

function hasRunArtifactSync(runsDir: string, runId: string): boolean {
  return (
    existsSync(join(runsDir, `${runId}.jsonl`))
    || existsSync(join(runsDir, `${runId}.final.md`))
    || existsSync(join(runsDir, `${runId}.result.json`))
  );
}

function hasMarkerSync(dir: string, runId: string): boolean {
  return existsSync(join(dir, `${runId}.json`));
}

async function isSafeToPrune(
  dataDir: string,
  groupId: string,
  files: ArtifactFile[],
  unreadable: Set<string>,
): Promise<boolean> {
  if (unreadable.has(groupId) || files.length === 0) return false;
  const current = await Promise.all(
    files.map(({ path, stats }) => lstat(path).then(latest => sameFile(stats, latest), () => false)),
  );
  if (current.includes(false)) return false;
  const marker = groupId + '.json';
  return (
    (await isAbsent(join(getPendingDirPath(dataDir), marker)))
    && (await isAbsent(join(getActiveDirPath(dataDir), marker)))
  );
}

async function pruneRuns(
  dataDir: string,
  protectedIds: Set<string>,
  eventCutoff: number,
  summaryCutoff: number,
  maxRunsBytes: number,
  minKeepRuns: number,
  result: CleanupResult,
): Promise<PruneRunsResult> {
  const dir = getRunsDirPath(dataDir);
  const entries = await readDirectory(dir);
  if (!entries) return { removedRunIds: new Set<string>(), existingRunIds: undefined };

  const groups = new Map<string, RunArtifacts>();
  const existingRunIds = new Set<string>();
  const unreadable = new Set<string>();
  let totalBytes = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = /^(.+)\.(jsonl|final\.md|result\.json)$/.exec(entry.name);
    const id = match?.[1];
    const ext = match?.[2];
    const path = join(dir, entry.name);
    try {
      const stats = await lstat(path);
      if (!stats.isFile()) continue;
      totalBytes += stats.size;
      if (!id || !ext) continue;
      existingRunIds.add(id);
      if (protectedIds.has(id)) continue;
      const group = groups.get(id) ?? { id, mtimeMs: stats.mtimeMs, summaries: [] };
      group.mtimeMs = Math.max(group.mtimeMs, stats.mtimeMs);
      const fileEntry: ArtifactFile = { path, stats };
      if (ext === 'jsonl') group.eventLog = fileEntry;
      else group.summaries.push(fileEntry);
      groups.set(id, group);
    } catch (err) {
      if (id) {
        existingRunIds.add(id);
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.add(id);
      }
    }
  }

  const terminal = [...groups.values()].sort((a, b) => a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id));
  const keep = Math.max(0, Math.ceil(minKeepRuns));
  const candidates = terminal.slice(0, Math.max(0, terminal.length - keep));
  const removedRunIds = new Set<string>();

  // Pass 1 (Tier 1): prune large .jsonl event streams first, keeping .final.md / .result.json intact.
  for (const group of candidates) {
    if (!(group.mtimeMs < eventCutoff || totalBytes > maxRunsBytes)) break;
    const eventLog = group.eventLog;
    if (!eventLog) continue;
    if (!(await isSafeToPrune(dataDir, group.id, [eventLog], unreadable))) continue;
    try {
      await unlink(eventLog.path);
      totalBytes -= eventLog.stats.size;
      result.freedBytes += eventLog.stats.size;
      result.removedEventLogs++;
      group.eventLog = undefined;
      if (group.summaries.length === 0 && !unreadable.has(group.id)) {
        existingRunIds.delete(group.id);
        if (group.mtimeMs < summaryCutoff) {
          result.removedRuns++;
          removedRunIds.add(group.id);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        totalBytes -= eventLog.stats.size;
        group.eventLog = undefined;
        if (group.summaries.length === 0 && !unreadable.has(group.id)) {
          existingRunIds.delete(group.id);
        }
      }
    }
  }

  // Pass 2 (Tier 2): only when past summaryCutoff OR runs/ still exceeds maxRunsBytes, remove remaining files.
  for (const group of candidates) {
    if (!(group.mtimeMs < summaryCutoff || totalBytes > maxRunsBytes)) break;
    const remaining = [...(group.eventLog ? [group.eventLog] : []), ...group.summaries];
    if (remaining.length === 0) continue;
    if (!(await isSafeToPrune(dataDir, group.id, remaining, unreadable))) continue;

    let removedAny = false;
    let removedAll = true;
    for (const file of remaining) {
      try {
        await unlink(file.path);
        totalBytes -= file.stats.size;
        result.freedBytes += file.stats.size;
        removedAny = true;
        if (group.eventLog && file.path === group.eventLog.path) {
          result.removedEventLogs++;
          group.eventLog = undefined;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          totalBytes -= file.stats.size;
          if (group.eventLog && file.path === group.eventLog.path) group.eventLog = undefined;
        } else {
          removedAll = false;
        }
      }
    }
    if (removedAny && removedAll) {
      result.removedRuns++;
      removedRunIds.add(group.id);
      existingRunIds.delete(group.id);
    }
  }

  return { removedRunIds, existingRunIds };
}

async function pruneHistoryEntries(
  dataDir: string,
  removedRunIds: Set<string>,
  existingRunIds: Set<string> | undefined,
  protectedIds: Set<string>,
  summaryCutoff: number,
  minKeepRuns: number,
  result: CleanupResult,
): Promise<void> {
  const historyPath = getHistoryFilePath(dataDir);
  const runsDir = getRunsDirPath(dataDir);
  const activeDir = getActiveDirPath(dataDir);
  const pendingDir = getPendingDirPath(dataDir);

  const planHistoryPrune = (raw: string, verifyLiveFs: boolean) => {
    const lines = raw.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

    const metaByRunId = new Map<string, { latestTs: number; lastIdx: number }>();
    const lineRunIds: Array<string | undefined> = lines.map((line, idx) => {
      const trimmed = (idx === 0 ? line.replace(/^\uFEFF/, '') : line).trim();
      if (!trimmed) return undefined;
      try {
        const obj = JSON.parse(trimmed) as { run_id?: unknown; finished_at?: unknown; timestamp?: unknown };
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
        const runId = typeof obj.run_id === 'string' && obj.run_id ? obj.run_id : undefined;
        if (!runId) return undefined;
        const prev = metaByRunId.get(runId);
        let latestTs = prev ? prev.latestTs : -Infinity;
        for (const rawTs of [obj.finished_at, obj.timestamp]) {
          if (typeof rawTs === 'string') {
            const parsed = Date.parse(rawTs);
            if (Number.isFinite(parsed) && parsed > latestTs) latestTs = parsed;
          }
        }
        metaByRunId.set(runId, { latestTs, lastIdx: idx });
        return runId;
      } catch {
        return undefined;
      }
    });

    const dropIds = new Set<string>();
    for (const id of removedRunIds) {
      if (!metaByRunId.has(id)) continue;
      if (
        !verifyLiveFs
        || (!hasMarkerSync(activeDir, id) && !hasMarkerSync(pendingDir, id) && !hasRunArtifactSync(runsDir, id))
      ) {
        dropIds.add(id);
      }
    }

    if (existingRunIds !== undefined) {
      const terminalEntries: Array<{ id: string; latestTs: number; lastIdx: number }> = [];
      for (const [id, meta] of metaByRunId) {
        if (removedRunIds.has(id) || protectedIds.has(id)) continue;
        if (verifyLiveFs && (hasMarkerSync(activeDir, id) || hasMarkerSync(pendingDir, id))) continue;
        terminalEntries.push({ id, latestTs: meta.latestTs, lastIdx: meta.lastIdx });
      }
      terminalEntries.sort((a, b) => {
        const tsA = Number.isFinite(a.latestTs) ? a.latestTs : Infinity;
        const tsB = Number.isFinite(b.latestTs) ? b.latestTs : Infinity;
        return tsA - tsB || a.lastIdx - b.lastIdx;
      });
      const keep = Math.max(0, Math.ceil(minKeepRuns));
      for (const entry of terminalEntries.slice(0, Math.max(0, terminalEntries.length - keep))) {
        if (
          !existingRunIds.has(entry.id)
          && Number.isFinite(entry.latestTs)
          && entry.latestTs < summaryCutoff
          && (!verifyLiveFs || !hasRunArtifactSync(runsDir, entry.id))
        ) {
          dropIds.add(entry.id);
        }
      }
    }

    const droppedRunIds = new Set<string>();
    const kept = lines.filter((_, idx) => {
      const rid = lineRunIds[idx];
      if (rid !== undefined && dropIds.has(rid)) {
        droppedRunIds.add(rid);
        return false;
      }
      return true;
    });
    return { kept, droppedLines: lines.length - kept.length, droppedRunIds };
  };

  try {
    const preStat = await lstat(historyPath);
    if (!preStat.isFile() || preStat.size === 0 || preStat.size > MAX_HISTORY_REWRITE_BYTES) return;
    const preRaw = await readFile(historyPath, 'utf8');
    if (planHistoryPrune(preRaw, false).droppedLines === 0) return;
  } catch {
    return;
  }

  try {
    withFileLock(historyPath, () => {
      const st = statSync(historyPath, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.size === 0 || st.size > MAX_HISTORY_REWRITE_BYTES) return;
      const raw = readFileSync(historyPath, 'utf8');
      const { kept, droppedLines, droppedRunIds } = planHistoryPrune(raw, true);
      if (droppedLines === 0) return;
      const next = kept.length ? kept.join('\n') + '\n' : '';
      atomicWriteText(historyPath, next);
      result.removedHistoryRuns += droppedRunIds.size;
      result.freedBytes += Math.max(0, Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(next, 'utf8'));
    });
  } catch {
    // History pruning is best effort and must not abort startup/periodic cleanup.
  }
}

export async function cleanupStaleDataDir(dataDir: string, options?: CleanupOptions): Promise<CleanupResult> {
  const result: CleanupResult = {
    removedActive: 0,
    removedProfiles: 0,
    removedEventLogs: 0,
    removedRuns: 0,
    removedHistoryRuns: 0,
    removedWaves: 0,
    removedWorktrees: 0,
    freedBytes: 0,
  };
  try {
    const {
      now = Date.now(),
      activeGraceMs,
      runRetentionDays = 14,
      summaryRetentionDays = 90,
      maxRunsBytes = 512 * 1024 * 1024,
      minKeepRuns = 20,
      protectedProfileDirs,
    } = options ?? {};
    const effectiveSummaryDays = Math.max(runRetentionDays, summaryRetentionDays);
    const activeDir = getActiveDirPath(dataDir);
    const active = await readDirectory(activeDir);
    if (!active) return result;
    await removeStaleMarkers(activeDir, active, now - (activeGraceMs ?? 5 * 60_000), result);

    const remainingActive = await readDirectory(activeDir);
    if (!remainingActive) return result;
    const activeIds = markerIds(remainingActive);
    const pending = await readDirectory(getPendingDirPath(dataDir));
    const protectedIds = new Set([...activeIds, ...(pending ? markerIds(pending) : [])]);
    const protectedDirs = new Set([...(protectedProfileDirs ?? [])].map(normalizeProfileDir));
    await removeOrphanProfiles(
      join(dataDir, 'browser-profiles'),
      protectedIds,
      protectedDirs,
      protectedProfileDirs !== undefined,
      now - (activeGraceMs ?? 10 * 60_000),
      result,
    );
    await removeOrphanApprovals(dataDir, protectedIds, now - (activeGraceMs ?? 10 * 60_000));
    await removeOrphanDshPatches(dataDir, now - Math.max(activeGraceMs ?? 10 * 60_000, 60 * 60_000));

    if (pending) {
      const eventCutoff = now - runRetentionDays * 24 * 60 * 60_000;
      const summaryCutoff = now - effectiveSummaryDays * 24 * 60 * 60_000;
      const { removedRunIds, existingRunIds } = await pruneRuns(
        dataDir,
        protectedIds,
        eventCutoff,
        summaryCutoff,
        maxRunsBytes,
        minKeepRuns,
        result,
      );
      await pruneHistoryEntries(
        dataDir,
        removedRunIds,
        existingRunIds,
        protectedIds,
        summaryCutoff,
        minKeepRuns,
        result,
      );
      const waveCutoff = now - runRetentionDays * 24 * 60 * 60_000;
      const worktreeCutoff = now - Math.min(runRetentionDays * 24 * 60 * 60_000, 24 * 60 * 60_000);
      const protectedWaveIds = collectProtectedWaveIds(dataDir, protectedIds);
      result.removedWorktrees = await cleanupStaleWorktrees(dataDir, protectedWaveIds, worktreeCutoff);
      result.removedWaves = cleanupStaleWaves(dataDir, protectedIds, waveCutoff);
    }
  } catch {
    // Startup cleanup is best effort.
  }
  return result;
}
