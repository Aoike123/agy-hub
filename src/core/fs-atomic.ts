import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, Math.max(1, Math.floor(ms)));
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
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmpPath, resolved);
        if (mode !== undefined && process.platform !== 'win32') {
          try { chmodSync(resolved, mode); } catch { /* ignore */ }
        }
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
          throw err;
        }
        sleepSync(8 + attempt * 10);
      }
    }
    throw lastErr;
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

export function appendJsonlRecord(targetPath: string, record: Record<string, unknown>, timeoutMs = 5000): void {
  const resolved = resolve(targetPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const line = JSON.stringify(record) + '\n';
  const lockPath = `${resolved}.lock`;
  const deadline = Date.now() + Math.max(100, timeoutMs);

  let lockAcquired = false;
  while (!lockAcquired) {
    try {
      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      lockAcquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      if (Date.now() >= deadline) {
        // Stale lock recovery if lock file is older than timeout
        try {
          rmSync(lockPath, { force: true });
          continue;
        } catch {
          throw new Error(`Timed out waiting for lock file: ${lockPath}`);
        }
      }
      sleepSync(4 + Math.floor(Math.random() * 10));
    }
  }

  try {
    const payload = Buffer.from(line, 'utf8');
    appendFileSync(resolved, payload);
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}
