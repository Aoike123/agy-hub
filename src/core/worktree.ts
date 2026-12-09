import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync,
  rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteJson, readJsonSafe } from './fs-atomic.js';
import { parseChangedFileEntry } from './git.js';
import { assertSafeId, getWorktreesDirPath } from './paths.js';
import { runSubprocess } from './subprocess.js';

const GIT_TIMEOUT_MS = 30_000;
const MAX_PATCH_BYTES = 64 * 1024 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 10 * 1024 * 1024;
const LINKED_DEP_DIRS = ['node_modules', '.venv', 'venv'] as const;

export interface WorktreeHandle {
  worktree_path: string;
  base_repo_root: string;
  base_commit: string;
  wave_id: string;
  worker_name: string;
  linked_deps: string[];
  meta_path: string;
  created_at: string;
}

export type CreateWorktreeResult =
  | { ok: true; handle: WorktreeHandle }
  | { ok: false; fallbackReason: string };

export type MergeWorktreeResult =
  | { ok: true; merged_files: string[] }
  | { ok: false; error_code: 'merge_conflict' | 'git_error'; error: string; conflicts?: string[] };

function git(cwd: string, args: string[], maxStdoutBytes?: number) {
  return runSubprocess('git', ['-C', cwd, ...args], { timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes });
}

async function gitOrThrow(cwd: string, args: string[], fallbackError: string, maxStdoutBytes?: number) {
  const res = await git(cwd, args, maxStdoutBytes);
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || fallbackError);
  return res;
}

function isPathInside(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSameOrInsidePath(parentPath: string, childPath: string): boolean {
  const norm = (p: string) => {
    const resolved = resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const p = norm(parentPath);
  const c = norm(childPath);
  return p === c || isPathInside(p, c);
}

function isSafeSingleSegment(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

function hasLstatEntry(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Unlinks only top-level dependency junctions/symlinks inside the worktree
 * before any recursive delete or git worktree remove, preventing deletion of
 * shared dependency directories in the main repository.
 */
function unlinkLinkedDeps(handle: WorktreeHandle): void {
  for (const dep of handle.linked_deps ?? []) {
    if (!isSafeSingleSegment(dep)) continue;
    const depPath = join(handle.worktree_path, dep);
    let lst;
    try {
      lst = lstatSync(depPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    if (!lst.isSymbolicLink()) continue;
    try {
      unlinkSync(depPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR')) {
        rmdirSync(depPath);
      } else {
        throw err;
      }
    }
  }
}

function copyUntrackedFiles(repoRoot: string, wtPath: string, rawList: Buffer): void {
  const realRepoRoot = realpathSync(repoRoot);
  const resolvedWt = resolve(wtPath);
  for (const rel of rawList.toString('utf8').split('\0')) {
    if (!rel || isAbsolute(rel) || rel.split(/[/\\]/).some((part) => part === '..')) continue;
    const src = resolve(repoRoot, rel);
    let lst;
    try {
      lst = lstatSync(src);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_UNTRACKED_FILE_BYTES) continue;
    let realSrc: string;
    try {
      realSrc = realpathSync(src);
    } catch {
      continue;
    }
    if (!isPathInside(realRepoRoot, realSrc)) continue;
    const dst = resolve(wtPath, rel);
    if (!isPathInside(resolvedWt, dst)) continue;
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(realSrc, dst);
  }
}

function linkDependencyDirs(repoRoot: string, wtPath: string): string[] {
  const linked: string[] = [];
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const dep of LINKED_DEP_DIRS) {
    const src = join(repoRoot, dep);
    const dst = join(wtPath, dep);
    try {
      if (!existsSync(src) || !statSync(src).isDirectory() || hasLstatEntry(dst)) continue;
      symlinkSync(src, dst, linkType);
      linked.push(dep);
    } catch {
      // Dependency linking is best-effort.
    }
  }
  return linked;
}

async function syncDirtyWorkingTree(
  repoRoot: string,
  wtPath: string,
  waveDir: string,
  workerName: string,
): Promise<string> {
  const diffRes = await gitOrThrow(repoRoot, ['diff', 'HEAD', '--binary'], 'Failed to capture tracked repository diff.', MAX_PATCH_BYTES);
  if (diffRes.stdoutBuf.length > 0) {
    const basePatchPath = join(waveDir, `${workerName}.base.patch`);
    writeFileSync(basePatchPath, diffRes.stdoutBuf);
    try {
      await gitOrThrow(wtPath, ['apply', '--binary', '--whitespace=nowarn', basePatchPath], 'Failed to apply tracked diff into worktree.');
    } finally {
      try { unlinkSync(basePatchPath); } catch { /* ignore */ }
    }
  }

  const untrackedRes = await gitOrThrow(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], 'Failed to list untracked repository files.', MAX_PATCH_BYTES);
  copyUntrackedFiles(repoRoot, wtPath, untrackedRes.stdoutBuf);

  const statusRes = await gitOrThrow(wtPath, ['status', '--porcelain'], 'Failed to check worktree status.');
  if (statusRes.stdout.trim().length > 0) {
    await gitOrThrow(wtPath, ['add', '-A'], 'Failed to stage baseline worktree changes.');
    const stagedCheck = await git(wtPath, ['diff', '--cached', '--quiet']);
    if (stagedCheck.exitCode === 1) {
      await gitOrThrow(
        wtPath,
        ['-c', 'user.name=agy-hub', '-c', 'user.email=agy-hub@local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'agy-hub: worktree base'],
        'Failed to create worktree baseline commit.',
      );
    }
  }

  const wtHeadRes = await gitOrThrow(wtPath, ['rev-parse', 'HEAD'], 'Failed to resolve worktree HEAD commit.');
  const headSha = wtHeadRes.stdout.trim();
  if (!headSha) throw new Error('Failed to resolve worktree HEAD commit.');
  return headSha;
}

async function stageWorktreeChanges(handle: WorktreeHandle): Promise<void> {
  const deps = (handle.linked_deps ?? []).filter(isSafeSingleSegment);
  const ignored = new Set<string>();
  if (deps.length > 0) {
    const checkRes = await git(handle.worktree_path, ['-c', 'core.quotepath=false', 'check-ignore', '--', ...deps]);
    if (checkRes.exitCode === 0) {
      for (const line of checkRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) ignored.add(trimmed);
      }
    }
  }
  const excludes = deps.filter((dep) => !ignored.has(dep)).map((dep) => `:!${dep}`);
  await gitOrThrow(handle.worktree_path, ['add', '-A', '--', '.', ...excludes], 'Failed to stage worktree changes.');
}

function parseNameStatusZ(buf: Buffer): string[] {
  const fields = buf.toString('utf8').split('\0');
  const entries: string[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i];
    if (!status) continue;
    if (/^[RC]/.test(status)) {
      i += 2;
      if (fields[i]) entries.push(`${status[0]} ${fields[i]}`);
    } else {
      i += 1;
      if (fields[i]) entries.push(`${status} ${fields[i]}`);
    }
  }
  return entries;
}

async function readStagedChangedFiles(handle: WorktreeHandle): Promise<string[]> {
  const res = await gitOrThrow(
    handle.worktree_path,
    ['-c', 'core.quotepath=false', 'diff', '--cached', '--name-status', '-z', handle.base_commit],
    'Failed to list worktree changes.',
  );
  return parseNameStatusZ(res.stdoutBuf);
}

export async function createWorkerWorktree(params: {
  dataDir: string;
  repoCd: string;
  waveId: string;
  workerName: string;
}): Promise<CreateWorktreeResult> {
  const safeWaveId = assertSafeId(params.waveId, 'wave_id');
  const safeWorkerName = assertSafeId(params.workerName, 'worker_name');

  const topRes = await git(params.repoCd, ['rev-parse', '--show-toplevel']);
  if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
    return { ok: false, fallbackReason: topRes.stderr.trim() || 'Target directory is not a Git repository.' };
  }
  const repoRoot = resolve(topRes.stdout.trim());
  const worktreesDir = getWorktreesDirPath(params.dataDir);
  const safeReal = (p: string) => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  if (isSameOrInsidePath(safeReal(worktreesDir), safeReal(repoRoot))) {
    return { ok: false, fallbackReason: 'Nested worktree creation inside an existing agy-hub worktree is disabled.' };
  }

  const headRes = await git(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
    return { ok: false, fallbackReason: headRes.stderr.trim() || 'Git repository has no HEAD commit.' };
  }

  const waveDir = join(getWorktreesDirPath(params.dataDir), safeWaveId);
  const wtPath = join(waveDir, safeWorkerName);
  const metaPath = join(waveDir, `${safeWorkerName}.meta.json`);

  const handle: WorktreeHandle = {
    worktree_path: wtPath, base_repo_root: repoRoot, base_commit: '',
    wave_id: safeWaveId, worker_name: safeWorkerName, linked_deps: [], meta_path: metaPath, created_at: '',
  };

  if (hasLstatEntry(wtPath) || existsSync(metaPath)) {
    const existing = readJsonSafe<WorktreeHandle>(metaPath);
    await removeWorkerWorktree(existing?.worktree_path ? existing : { ...handle, linked_deps: [...LINKED_DEP_DIRS] });
  }

  mkdirSync(waveDir, { recursive: true });
  let addRes = await git(repoRoot, ['worktree', 'add', '--detach', wtPath, 'HEAD']);
  if (addRes.exitCode !== 0) {
    await git(repoRoot, ['worktree', 'prune']);
    addRes = await git(repoRoot, ['worktree', 'add', '--detach', wtPath, 'HEAD']);
  }
  if (addRes.exitCode !== 0) {
    return { ok: false, fallbackReason: addRes.stderr.trim() || 'git worktree add failed.' };
  }

  try {
    handle.base_commit = await syncDirtyWorkingTree(repoRoot, wtPath, waveDir, safeWorkerName);
    handle.linked_deps = linkDependencyDirs(repoRoot, wtPath);
    handle.created_at = new Date().toISOString();
    atomicWriteJson(metaPath, handle);
    return { ok: true, handle };
  } catch (err) {
    await removeWorkerWorktree(handle).catch(() => {});
    return { ok: false, fallbackReason: err instanceof Error ? err.message : String(err) };
  }
}

export async function getWorktreeChanges(
  handle: WorktreeHandle,
  maxDiffBytes = 64 * 1024,
): Promise<{ changed_files: string[]; diff: string; truncated: boolean }> {
  await stageWorktreeChanges(handle);
  const changed_files = await readStagedChangedFiles(handle);
  const limit = Math.max(0, maxDiffBytes);
  const diffRes = await gitOrThrow(
    handle.worktree_path, ['diff', '--cached', '--no-color', handle.base_commit], 'Failed to read worktree diff.', limit + 1,
  );

  const buf = diffRes.stdoutBuf;
  let truncated = buf.length > limit;
  let diff = new TextDecoder().decode(buf.subarray(0, limit), { stream: truncated });
  if (Buffer.byteLength(diff) > limit) {
    diff = new TextDecoder().decode(Buffer.from(diff).subarray(0, limit), { stream: true });
    truncated = true;
  }
  return { changed_files, diff, truncated };
}

export async function mergeWorkerWorktree(handle: WorktreeHandle): Promise<MergeWorktreeResult> {
  let mergedFiles: string[];
  let patchBuf: Buffer;
  try {
    await stageWorktreeChanges(handle);
    mergedFiles = await readStagedChangedFiles(handle);
    const patchRes = await gitOrThrow(
      handle.worktree_path, ['diff', '--cached', '--binary', handle.base_commit], 'Failed to generate worktree patch.', MAX_PATCH_BYTES,
    );
    patchBuf = patchRes.stdoutBuf;
  } catch (err) {
    return { ok: false, error_code: 'git_error', error: err instanceof Error ? err.message : String(err) };
  }

  if (patchBuf.length === 0) {
    await removeWorkerWorktree(handle);
    return { ok: true, merged_files: [] };
  }

  const patchFile = `${handle.meta_path}.patch`;
  mkdirSync(dirname(patchFile), { recursive: true });
  writeFileSync(patchFile, patchBuf);
  try {
    const checkRes = await git(handle.base_repo_root, ['apply', '--check', '--binary', patchFile]);
    if (checkRes.exitCode !== 0) {
      return {
        ok: false,
        error_code: 'merge_conflict',
        error: checkRes.stderr.trim() || 'Patch does not apply cleanly.',
        conflicts: mergedFiles,
      };
    }
    const applyRes = await git(handle.base_repo_root, ['apply', '--binary', '--whitespace=nowarn', patchFile]);
    if (applyRes.exitCode !== 0) {
      return { ok: false, error_code: 'git_error', error: applyRes.stderr.trim() || 'Failed to apply worktree patch.' };
    }
  } finally {
    try { unlinkSync(patchFile); } catch { /* ignore */ }
  }

  await removeWorkerWorktree(handle);
  return { ok: true, merged_files: mergedFiles };
}

export async function removeWorkerWorktree(handle: WorktreeHandle): Promise<void> {
  unlinkLinkedDeps(handle);

  if (handle.base_repo_root && handle.worktree_path) {
    await git(handle.base_repo_root, ['worktree', 'remove', '--force', handle.worktree_path]);
  }
  if (handle.worktree_path && hasLstatEntry(handle.worktree_path)) {
    rmSync(handle.worktree_path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (handle.base_repo_root) {
      await git(handle.base_repo_root, ['worktree', 'prune']);
    }
  }
  if (handle.meta_path) {
    try {
      unlinkSync(handle.meta_path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  const waveDir = handle.meta_path ? dirname(handle.meta_path) : (handle.worktree_path ? dirname(handle.worktree_path) : '');
  if (waveDir && existsSync(waveDir)) {
    try {
      if (readdirSync(waveDir).length === 0) rmdirSync(waveDir);
    } catch {
      // Ignore concurrent directory removal.
    }
  }
}

function normalizeScopePath(raw: string): string {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

function globToRegex(pattern: string): RegExp {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern.startsWith('**/', i)) {
      regex += '(?:.*/)?';
      i += 2;
    } else if (pattern.startsWith('**', i)) {
      regex += '.*';
      i += 1;
    } else if (pattern[i] === '*') {
      regex += '[^/]*';
    } else if (pattern[i] === '?') {
      regex += '[^/]';
    } else {
      regex += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '');
}

function matchesScopePattern(filePath: string, pattern: string): boolean {
  if (/[*?]/.test(pattern)) return globToRegex(pattern).test(filePath);
  if (process.platform === 'win32') {
    const f = filePath.toLowerCase();
    const p = pattern.toLowerCase();
    return f === p || f.startsWith(`${p}/`);
  }
  return filePath === pattern || filePath.startsWith(`${pattern}/`);
}

function parseScopeEntry(entry: string) {
  const direct = parseChangedFileEntry(entry);
  if (direct) return direct;
  const trimmed = String(entry ?? '').trim();
  const cleaned = trimmed
    .replace(/^([MADRCUT?!]{1,2}\s+)?(?:\.[\\/])+/, '$1')
    .replace(/(\s+->\s+)(?:\.[\\/])+/, '$1');
  return cleaned !== trimmed ? parseChangedFileEntry(cleaned) : null;
}

export function checkScopeViolations(changedFiles: string[], allowedPaths?: string[]): string[] {
  if (!allowedPaths?.length) return [];
  if (allowedPaths.some((p) => {
    const t = String(p ?? '').trim().replace(/\\/g, '/');
    return t === '.' || t === './' || t === '/';
  })) {
    return [];
  }
  const patterns = allowedPaths.map(normalizeScopePath).filter(Boolean);
  if (!patterns.length) return [];

  const violations: string[] = [];
  for (const entry of changedFiles) {
    const parsed = parseScopeEntry(entry);
    if (!parsed) {
      const trimmed = String(entry ?? '').trim();
      if (trimmed && !/^\.\.\.\s+\(\+\d+\s+more\)$/.test(trimmed)) violations.push(entry);
      continue;
    }
    const normalizedFile = normalizeScopePath(parsed.path);
    if (!normalizedFile) continue;
    if (!patterns.some((pattern) => matchesScopePattern(normalizedFile, pattern))) {
      violations.push(entry);
    }
  }
  return violations;
}

export async function cleanupStaleWorktrees(
  dataDir: string,
  protectedWaveIds: Set<string>,
  cutoffMs: number,
): Promise<number> {
  const worktreesDir = getWorktreesDirPath(dataDir);
  if (!existsSync(worktreesDir)) return 0;

  let removed = 0;
  for (const waveEntry of readdirSync(worktreesDir, { withFileTypes: true })) {
    if (!waveEntry.isDirectory()) continue;
    const waveId = waveEntry.name;
    if (protectedWaveIds.has(waveId)) continue;

    const waveDir = join(worktreesDir, waveId);
    for (const fileEntry of readdirSync(waveDir, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.meta.json')) continue;
      const metaPath = join(waveDir, fileEntry.name);
      try {
        const handle = readJsonSafe<WorktreeHandle>(metaPath);
        if (!handle || !handle.worktree_path) continue;
        const parsedTs = Date.parse(handle.created_at);
        const createdMs = Number.isFinite(parsedTs) ? parsedTs : statSync(metaPath).mtimeMs;
        if (!(createdMs < cutoffMs)) continue;
        await removeWorkerWorktree(handle);
        removed += 1;
      } catch {
        // Keep sweeping remaining stale worktrees if one removal fails.
      }
    }
  }
  return removed;
}
