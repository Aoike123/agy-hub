import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteText, readJsonSafe, withFileLock } from './fs-atomic.js';
import { assertSafeRunId } from './paths.js';
import type { ApprovalOutcome, PendingApproval } from './types.js';

export function approvalTimeoutMs(env: NodeJS.ProcessEnv): number {
  const ms = Number(env.AGY_HUB_APPROVAL_TIMEOUT_MS);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : 300_000;
}

export function assertApprovalId(id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(id)) throw new Error('Invalid approval ID');
  return id;
}

function assertDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('Invalid approval directory');
}

export function approvalDirForRun(dataDir: string, runId: string): string {
  const root = resolve(dataDir, 'approvals');
  const dir = join(root, assertSafeRunId(runId));
  assertDirectory(root);
  assertDirectory(dir);
  return dir;
}

function physicalPath(path: string): string {
  try { return realpathSync.native(path); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return resolve(path);
  }
}

export function isWritableApprovalDir(dir: string, roots: (string | undefined)[]): boolean {
  const writable = roots.filter((root): root is string => Boolean(root)).map(physicalPath);
  // Check each existing ancestor as well. A writable parent can replace a link
  // even when the current link target itself lies outside the writable roots.
  for (let path = dir; ; path = dirname(path)) {
    const physical = physicalPath(path);
    if (writable.some(root => {
      const rel = relative(root, physical);
      return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
    })) return true;
    if (dirname(path) === path) return false;
  }
}

function readPending(dir: string, runId: string, id: string): PendingApproval | null {
  const path = join(dir, id + '.request.json');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  const req = readJsonSafe<PendingApproval>(path);
  return req && req.id === id && req.run_id === runId && typeof req.tool_name === 'string' &&
    Date.parse(req.expires_at) > Date.now() && !existsSync(join(dir, id + '.decision.json')) ? req : null;
}

export function listPendingApprovals(dataDir: string, runId?: string): PendingApproval[] {
  const root = resolve(dataDir, 'approvals');
  assertDirectory(root);
  const ids = runId !== undefined ? [assertSafeRunId(runId)] : existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [];
  const pending: PendingApproval[] = [];
  for (const run of ids) {
    const dir = approvalDirForRun(dataDir, run);
    try {
      for (const file of readdirSync(dir)) {
        const match = /^([A-Za-z0-9_-]{8,80})\.request\.json$/.exec(file);
        const req = match && readPending(dir, run, match[1]);
        if (req) pending.push(req);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return pending.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function writeApprovalDecision(dataDir: string, runId: string, approvalId: string, outcome: 'allowed-once' | 'rejected'): void {
  const dir = approvalDirForRun(dataDir, runId);
  const id = assertApprovalId(approvalId);
  if (outcome !== 'allowed-once' && outcome !== 'rejected') throw new Error('Invalid approval decision');
  if (!existsSync(dir)) throw new Error('Approval is not pending');
  const path = join(dir, id + '.decision.json');
  // Two host clients may answer simultaneously. Only one may publish the decision.
  withFileLock(path, () => {
    if (!readPending(dir, runId, id)) throw new Error('Approval is not pending');
    atomicWriteText(path, JSON.stringify({ outcome }) + '\n', 0o600);
    if (!existsSync(join(dir, id + '.request.json'))) rmSync(path, { force: true });
  });
}

export function readApprovalDecision(path: string): ApprovalOutcome | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) return 'unavailable';
  try {
    const decision = JSON.parse(readFileSync(path, 'utf8'));
    return decision?.outcome === 'allowed-once' || decision?.outcome === 'rejected' ? decision.outcome : 'unavailable';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (err instanceof SyntaxError) return 'unavailable';
    throw err;
  }
}

export function cleanupRunApprovals(dataDir: string, runId: string): void {
  const dir = approvalDirForRun(dataDir, runId);
  rmSync(dir, { recursive: true, force: true });
}
