import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync, watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteText } from './fs-atomic.js';
import { assertSafeRunId } from './paths.js';

type SteerAck = { ok: boolean; error?: string; injected_at?: string };

function safeId(id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(id) || /^\.+$/.test(id)) {
    throw new Error('Invalid steer ID');
  }
  return id;
}

export function steerDirForRun(dataDir: string, runId: string): string {
  const root = join(resolve(dataDir), 'steer');
  const dir = join(root, assertSafeRunId(safeId(runId)));
  for (const path of [root, dir]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Invalid steer directory');
  }
  return dir;
}

export function enqueueSteerMessage(dataDir: string, runId: string, input: { id?: string; text: string; images?: string[] }) {
  const dir = steerDirForRun(dataDir, runId);
  const id = safeId(input.id ?? randomUUID());
  const filePath = join(dir, id + '.steer.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteText(filePath, JSON.stringify({ id, text: input.text, images: input.images }) + '\n', 0o600);
  return { id, dir, filePath };
}

function removeFile(path: string): void {
  try { unlinkSync(path); } catch { /* The other process or run cleanup may have removed it. */ }
}

export function waitForSteerAck(dir: string, id: string, timeoutMs = 4000): Promise<SteerAck> {
  const ackName = safeId(id) + '.ack.json';
  const ackPath = join(dir, ackName);
  return new Promise(resolveAck => {
    let watcher: FSWatcher | undefined;
    let settled = false;
    function finish(ack: SteerAck) {
      settled = true;
      watcher?.close();
      clearInterval(poll);
      clearTimeout(timer);
      resolveAck(ack);
    }
    function check() {
      if (settled) return;
      let ack: SteerAck;
      try {
        if (!lstatSync(ackPath, { throwIfNoEntry: false })?.isFile()) return;
        ack = JSON.parse(readFileSync(ackPath, 'utf8'));
        if (typeof ack?.ok !== 'boolean') throw new Error('Invalid ack');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        ack = { ok: false, error: 'invalid_steer_ack' };
      }
      removeFile(ackPath);
      finish(ack);
    }
    const poll = setInterval(check, 150);
    const timer = setTimeout(() => {
      check();
      if (settled) return;
      removeFile(join(dir, id + '.steer.json'));
      finish({ ok: false, error: 'steer_timeout' });
    }, timeoutMs);
    try {
      watcher = watch(dir, (_event, file) => { if (!file || file === ackName) check(); });
      watcher.on('error', () => watcher?.close());
    } catch { /* Polling also works when file watching is unavailable. */ }
    check();
  });
}

export function cleanupRunSteerDir(dataDir: string, runId: string): void {
  try { rmSync(steerDirForRun(dataDir, runId), { recursive: true, force: true }); }
  catch { /* Run cleanup is best-effort. */ }
}
