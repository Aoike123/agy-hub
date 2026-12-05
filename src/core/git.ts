import { lstat, open, realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { runSubprocess } from './subprocess.js';
import type { HistoryRecord } from './types.js';

const DIFF_LIMIT = 200 * 1024;
const MAX_CHANGED_FILES = 200;
const MAX_CONCURRENT_LSTATS = 32;

export type GitSnapshot = Map<string, { status: string; stat: string | null }>;
type Entry = { status: string; path: string };
type Counts = { added: number | null; deleted: number | null; binary: boolean };
type Repo = { ok: true; cwd: string };
type GitError = { ok: false; error: string; message: string };

export function parseChangedFileEntry(entry: string): Entry | null {
  const trimmed = String(entry ?? '').trim();
  if (!trimmed || /^\.\.\.\s+\(\+\d+\s+more\)$/.test(trimmed)) return null;
  const match = /^([MADRCUT?!]{1,2})\s+(.+)$/s.exec(trimmed);
  const status = match ? match[1] : 'M';
  const rawName = match ? match[2] : trimmed;
  const name = /[RC]/.test(status) ? rawName.split(' -> ').at(-1)! : rawName;
  const path = name.replace(/^"|"$/g, '').trim();
  if (
    !path
    || path.includes('\0')
    || win32.isAbsolute(path)
    || /^[a-z]:/i.test(path)
    || path.split(/[/\\]/).some((part) => part === '..' || part === '.')
  ) {
    return null;
  }
  return { status, path };
}

function git(repo: Repo, args: string[], maxStdoutBytes?: number) {
  const gitArgs = ['--literal-pathspecs', '-C', repo.cwd, '-c', 'core.quotepath=false', ...args];
  return runSubprocess('git', gitArgs, { timeoutMs: 5000, maxStdoutBytes });
}

export async function captureGitSnapshot(cd: string): Promise<GitSnapshot | null> {
  const repo: Repo = { ok: true, cwd: cd };
  const [prefix, res] = await Promise.all([
    git(repo, ['rev-parse', '--show-prefix']),
    git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']),
  ]);
  if (prefix.exitCode !== 0 || res.exitCode !== 0) return null;

  const workspacePrefix = prefix.stdout.replace(/\r?\n$/, '');
  const snap: GitSnapshot = new Map();
  const records = res.stdoutBuf.toString('utf8').split('\0');
  for (let i = 0; i < records.length - 1; i += 1) {
    const record = records[i];
    const status = record.slice(0, 2).trim();
    const repoPath = record.slice(3);
    if (/[RC]/.test(status)) i += 1; // The source follows the destination in porcelain -z.
    if (!repoPath.startsWith(workspacePrefix)) continue;
    const cleanPath = repoPath.slice(workspacePrefix.length);
    snap.set(cleanPath, { status, stat: null });
  }

  // Workers share the iterator and fill stamps in place, preserving Git's entry order.
  const entries = snap.entries();
  const workerCount = Math.min(snap.size, MAX_CONCURRENT_LSTATS);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (const [path, info] of entries) {
      try {
        const st = await lstat(join(cd, path));
        info.stat = `${st.size}:${st.mtimeMs}`;
      } catch {
        // Missing or inaccessible paths keep their null stamp.
      }
    }
  }));
  return snap;
}

export function diffGitSnapshots(before: GitSnapshot | null, after: GitSnapshot | null, cd?: string): string[] {
  if (!after) return [];
  const changed: string[] = [];
  if (!before) {
    for (const [path, info] of after.entries()) {
      changed.push(`${info.status} ${path}`);
    }
  } else {
    for (const [path, afterInfo] of after.entries()) {
      const prevInfo = before.get(path);
      if (!prevInfo || prevInfo.status !== afterInfo.status || prevInfo.stat !== afterInfo.stat) {
        changed.push(`${afterInfo.status} ${path}`);
      }
    }
    for (const [path, previous] of before.entries()) {
      if (!after.has(path)) {
        const status = cd && existsSync(join(cd, path)) ? (previous.stat === null ? 'A' : 'M') : 'D';
        changed.push(`${status} ${path}`);
      }
    }
  }
  if (changed.length > MAX_CHANGED_FILES) {
    const overflow = changed.length - MAX_CHANGED_FILES;
    return [...changed.slice(0, MAX_CHANGED_FILES), `... (+${overflow} more)`];
  }
  return changed;
}

export async function resolveRunCwd(cd: string): Promise<Repo | GitError> {
  const missing: GitError = { ok: false, error: 'no_repo', message: 'Run directory is unavailable or is not a Git work tree.' };
  if (!cd || cd.includes('\0') || !isAbsolute(cd)) return missing;
  const repo: Repo = { ok: true, cwd: cd };
  const probe = await git(repo, ['rev-parse', '--is-inside-work-tree']);
  return probe.exitCode === 0 && probe.stdout.trim() === 'true' ? repo : missing;
}

async function diffAgainstHead(repo: Repo, options: string[], paths: string[], cap?: number) {
  const args = ['diff', '--relative', '--no-ext-diff', '--no-textconv', ...options];
  const result = await git(repo, [...args, 'HEAD', '--', ...paths], cap);
  if (result.exitCode === 0 || result.timedOut || result.errorCode) return result;
  const head = await git(repo, ['rev-parse', '--verify', 'HEAD']);
  if (head.exitCode === 0) return result;
  return git(repo, [...args, '--', ...paths], cap);
}

async function readLocalFile(root: string | null, path: string, limit: number, allowPartial: boolean) {
  if (!root) return null;
  try {
    const target = await realpath(resolve(root, path));
    const rel = relative(root, target);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
    if (!(await stat(target)).isFile()) return null;
    const handle = await open(target, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || (!allowPartial && info.size > limit)) return null;
      const buf = Buffer.alloc(Math.min(info.size, limit));
      let length = 0;
      while (length < buf.length) {
        const { bytesRead } = await handle.read(buf, length, buf.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      return { buf: buf.subarray(0, length), truncated: info.size > limit };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function parseNumstat(buf: Buffer): Map<string, Counts> {
  const stats = new Map<string, Counts>();
  const fields = buf.toString('utf8').split('\0');
  for (let i = 0; i < fields.length; i += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[i]);
    if (!match) continue;
    let path = match[3];
    if (!path) {
      i += 2;
      path = fields[i];
    }
    const binary = match[1] === '-';
    stats.set(path, { binary, added: binary ? null : Number(match[1]), deleted: binary ? null : Number(match[2]) });
  }
  return stats;
}

function entries(run: HistoryRecord): Entry[] {
  return run.changed_files.map(parseChangedFileEntry).filter((entry): entry is Entry => entry !== null);
}

function gitFailure(stderr: Buffer): GitError {
  return { ok: false, error: 'git_failed', message: stderr.toString('utf8').trim() || 'Git diff failed.' };
}

export async function runFiles(run: HistoryRecord) {
  const changed = entries(run);
  if (!changed.length) return { ok: true, cd: run.cd, files: [] };
  const repo = await resolveRunCwd(run.cd);
  if (!repo.ok) return repo;
  const result = await diffAgainstHead(repo, ['--numstat', '-z'], changed.map((entry) => entry.path));
  if (result.exitCode !== 0) return gitFailure(result.stderrBuf);
  const stats = parseNumstat(result.stdoutBuf);
  const root = await realpath(repo.cwd).catch(() => null);
  const files = [];
  for (const entry of changed) {
    let counts = stats.get(entry.path);
    if (!counts && (entry.status === '??' || entry.status === 'A')) {
      const file = await readLocalFile(root, entry.path, 256 * 1024, false);
      const binary = file?.buf.includes(0) ?? false;
      counts = { added: null, deleted: null, binary };
      if (file && !binary) {
        const text = file.buf.toString('utf8');
        counts.added = text ? text.replace(/\n$/, '').split('\n').length : 0;
        counts.deleted = 0;
      }
    }
    counts ??= { added: 0, deleted: 0, binary: false };
    files.push({ ...entry, ...counts });
  }
  return { ok: true, cd: run.cd, files };
}

export async function runDiff(run: HistoryRecord, file: unknown) {
  const entry = entries(run).find((item) => item.path === file);
  if (!entry) return { ok: false, error: 'invalid_file', message: 'File is not listed in the run history.' } as const;
  const repo = await resolveRunCwd(run.cd);
  if (!repo.ok) return repo;
  const result = await diffAgainstHead(repo, ['--no-color'], [entry.path], DIFF_LIMIT + 1);
  if (result.exitCode !== 0) return gitFailure(result.stderrBuf);
  let buf = result.stdoutBuf;
  let truncated = false;
  const untracked = entry.status === '??';
  if (!buf.length && (untracked || entry.status === 'A')) {
    const local = await readLocalFile(await realpath(repo.cwd).catch(() => null), entry.path, 64 * 1024, true);
    if (local && !local.buf.includes(0)) {
      truncated = local.truncated;
      const text = new TextDecoder().decode(local.buf, { stream: truncated });
      const lines = text ? text.replace(/\n$/, '').split('\n') : [];
      const header = `--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +${lines.length ? 1 : 0},${lines.length} @@\n`;
      buf = Buffer.from(header + lines.map((line) => '+' + line + '\n').join(''));
    }
  }
  truncated ||= buf.length > DIFF_LIMIT;
  let diff = new TextDecoder().decode(buf.subarray(0, DIFF_LIMIT), { stream: buf.length > DIFF_LIMIT });
  if (Buffer.byteLength(diff) > DIFF_LIMIT) {
    diff = new TextDecoder().decode(Buffer.from(diff).subarray(0, DIFF_LIMIT), { stream: true });
    truncated = true;
  }
  return { ok: true, file: entry.path, status: entry.status, diff, truncated, untracked } as const;
}
