import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, Math.max(1, Math.floor(ms)));
}

function retryFileOperation(operation: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try {
      operation();
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      sleepSync(8 + attempt * 10);
    }
  }
}

export function atomicWriteText(targetPath: string, content: string, mode?: number): void {
  const resolved = resolve(targetPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', ...(mode !== undefined ? { mode } : {}) });
    if (mode !== undefined && process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, mode);
      } catch {
        // ignore chmod failure on unsupported filesystems
      }
    }
    retryFileOperation(() => renameSync(tmpPath, resolved));
    if (mode !== undefined && process.platform !== 'win32') {
      try { chmodSync(resolved, mode); } catch { /* ignore */ }
    }
  } finally {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
}

export function atomicWriteJson(targetPath: string, value: unknown, mode?: number): void {
  atomicWriteText(targetPath, JSON.stringify(value, null, 2) + '\n', mode);
}

export function setOwnerOnlyPermissions(targetPath: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, 0o600);
  } catch {
    // ignore
  }
}

export function readJsonSafe<T = unknown>(targetPath: string): T | null {
  try {
    const raw = readFileSync(resolve(targetPath), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || err instanceof SyntaxError) {
      return null;
    }
    throw err;
  }
}

function unlinkClaim(path: string): void {
  try {
    retryFileOperation(() => unlinkSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

// Each contender owns a unique ticket file. Publishing a zero ticket before choosing
// its number lets concurrent processes order themselves even when they choose the same number.
export function withFileLock<T>(targetPath: string, operation: () => T, timeoutMs = 5000): T {
  const queue = resolve(targetPath) + '.lock.d';
  mkdirSync(queue, { recursive: true });
  const owner = process.pid + '-' + randomUUID();
  let claim = join(queue, owner + '.0');
  writeFileSync(claim, '', { flag: 'wx', mode: 0o600 });
  try {
    const ticketOf = (name: string) => Number(name.split('.').at(-1));
    let ticket = 1;
    for (const name of readdirSync(queue)) {
      const priority = ticketOf(name);
      if (Number.isSafeInteger(priority)) ticket = Math.max(ticket, priority + 1);
    }
    const name = owner + '.' + ticket;
    const ready = join(queue, name);
    retryFileOperation(() => renameSync(claim, ready));
    claim = ready;

    const blocks = (other: string): boolean => {
      const priority = ticketOf(other);
      if (priority > ticket || (priority === ticket && other >= name)) return false;
      const pid = Number(other.split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(priority)) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return true;
      }
      // Dead processes cannot republish this unique claim. Concurrent cleanup is safe.
      unlinkClaim(join(queue, other));
      return false;
    };
    const deadline = Date.now() + Math.max(100, timeoutMs);
    while (readdirSync(queue).some(blocks)) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock: ${targetPath}`);
      sleepSync(4 + Math.floor(Math.random() * 10));
    }
    return operation();
  } finally {
    unlinkClaim(claim);
  }
}

export function appendJsonlRecord(targetPath: string, record: Record<string, unknown>, timeoutMs = 5000): void {
  const line = JSON.stringify(record) + '\n';
  withFileLock(targetPath, () => appendFileSync(targetPath, line, 'utf8'), timeoutMs);
}
