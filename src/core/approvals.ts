import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, watch, type FSWatcher } from 'node:fs';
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
    (req.expires_at === undefined || Date.parse(req.expires_at) > Date.now()) &&
    !existsSync(join(dir, id + '.decision.json')) ? req : null;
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

export interface ApprovalOutcomeRecord {
  id: string;
  tool_name: string;
  command?: string;
  reason_code?: string;
  outcome: ApprovalOutcome;
  decided_at: string;
}

export function readApprovalOutcome(dataDir: string, runId: string, id: string): ApprovalOutcomeRecord | undefined {
  const dir = approvalDirForRun(dataDir, runId);
  const path = join(dir, assertApprovalId(id) + '.outcome.json');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  const record = readJsonSafe<ApprovalOutcomeRecord>(path);
  return record && record.id === id && typeof record.outcome === 'string' ? record : undefined;
}

export function consumeApprovalOutcome(dataDir: string, runId: string, id: string): ApprovalOutcomeRecord | undefined {
  const dir = approvalDirForRun(dataDir, runId);
  const path = join(dir, assertApprovalId(id) + '.outcome.json');
  const record = readApprovalOutcome(dataDir, runId, id);
  if (record) try { rmSync(path, { force: true }); } catch { /* Best-effort cleanup. */ }
  return record;
}

export interface RunApprovalRequest {
  dataDir: string;
  runId: string;
  sessionId: string;
  toolName: string;
  reason?: string;
  reasonCode?: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function requestRunApproval(req: RunApprovalRequest): Promise<ApprovalOutcome> {
  if (req.signal?.aborted) return 'cancelled';
  let requestFile: string | undefined;
  let decisionFile: string | undefined;
  try {
    const dir = approvalDirForRun(req.dataDir, req.runId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = assertApprovalId(randomUUID());
    const now = Date.now();
    const noExpiry = req.timeoutMs === 0;
    const expires = noExpiry ? undefined : now + (req.timeoutMs ?? approvalTimeoutMs(process.env));
    const pending: PendingApproval = {
      id,
      run_id: req.runId,
      session_id: req.sessionId,
      tool_name: req.toolName,
      reason: req.reason,
      ...(req.reasonCode ? { reason_code: req.reasonCode } : {}),
      command: req.command,
      created_at: new Date(now).toISOString(),
      ...(expires !== undefined ? { expires_at: new Date(expires).toISOString() } : {}),
    };
    requestFile = join(dir, id + '.request.json');
    decisionFile = join(dir, id + '.decision.json');
    const outcomeFile = join(dir, id + '.outcome.json');
    atomicWriteText(requestFile, JSON.stringify(pending) + '\n', 0o600);
    return await new Promise<ApprovalOutcome>(resolve => {
      let settled = false;
      let watcher: FSWatcher | undefined;
      let poll: NodeJS.Timeout | undefined;
      let timer: NodeJS.Timeout | undefined;
      const cancel = () => finish('cancelled');
      function finish(outcome: ApprovalOutcome) {
        if (settled) return;
        settled = true;
        watcher?.close();
        clearInterval(poll);
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', cancel);
        try {
          const record: ApprovalOutcomeRecord = {
            id,
            tool_name: req.toolName,
            ...(req.command !== undefined ? { command: req.command } : {}),
            ...(req.reasonCode ? { reason_code: req.reasonCode } : {}),
            outcome,
            decided_at: new Date().toISOString(),
          };
          atomicWriteText(outcomeFile, JSON.stringify(record) + '\n', 0o600);
        } catch { /* Best-effort outcome persistence. */ }
        resolve(outcome);
      }
      const check = () => {
        try {
          if (req.signal?.aborted) return cancel();
          if (expires !== undefined && Date.now() >= expires) return finish('rejected');
          const outcome = readApprovalDecision(decisionFile!);
          if (outcome) finish(outcome);
        } catch {
          finish('unavailable');
        }
      };
      try {
        watcher = watch(dir, (_event, file) => {
          if (!file || file === id + '.decision.json') check();
        });
        watcher.on('error', () => finish('unavailable'));
        poll = setInterval(check, 250).unref();
        if (expires !== undefined) {
          timer = setTimeout(() => finish('rejected'), Math.max(0, expires - Date.now())).unref();
        }
        req.signal?.addEventListener('abort', cancel, { once: true });
        check();
      } catch {
        finish('unavailable');
      }
    });
  } catch {
    return 'unavailable';
  } finally {
    for (const file of [requestFile, decisionFile]) {
      if (file) try { rmSync(file, { force: true }); } catch { /* Cleanup is best-effort. */ }
    }
  }
}
