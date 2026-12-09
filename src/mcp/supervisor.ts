import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export interface McpSupervisorOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  workerEntryPath?: string;
  debounceMs?: number;
  drainTimeoutMs?: number;
}

export interface McpSupervisor {
  listen(): Promise<void>;
  close(): Promise<void>;
}

type JsonRpcId = string | number;
type JsonRpcMsg = Record<string, unknown>;

const INTERNAL_INIT_PREFIX = '__agy_sup_init_';
const INIT_REPLAY_TIMEOUT_MS = 8000;
const KILL_GRACE_MS = 1500;

function expandHome(raw: string): string {
  const s = raw.trim();
  if (s === '~') return homedir();
  return s.startsWith('~/') || s.startsWith('~\\') ? join(homedir(), s.slice(2)) : s;
}

function resolveRoot(explicitRoot: string | undefined, env: NodeJS.ProcessEnv): string {
  const raw = explicitRoot?.trim() || env.AGY_HUB_PLUGIN_ROOT?.trim();
  return raw ? resolve(expandHome(raw)) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function resolveWorkerEntryPath(pluginRoot: string, explicitPath?: string): string {
  if (explicitPath?.trim()) return resolve(expandHome(explicitPath));
  const diskWorker = join(pluginRoot, 'dist', 'mcp', 'worker.mjs');
  return existsSync(diskWorker) ? diskWorker : join(dirname(fileURLToPath(import.meta.url)), 'worker.mjs');
}

function readDiskVersion(pluginRoot: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')) as { version?: unknown };
    return typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined;
  } catch { return undefined; }
}

function parseJsonLine(line: string): JsonRpcMsg | null | 'parse_error' {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonRpcMsg) : null;
  } catch { return 'parse_error'; }
}

function hasId(msg: JsonRpcMsg): msg is JsonRpcMsg & { id: JsonRpcId } {
  return typeof msg.id === 'string' || typeof msg.id === 'number';
}

function patchInitListChanged(msg: JsonRpcMsg): void {
  if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) return;
  const result = msg.result as Record<string, unknown>;
  const caps = (result.capabilities && typeof result.capabilities === 'object' && !Array.isArray(result.capabilities)
    ? result.capabilities : {}) as Record<string, unknown>;
  const tools = (caps.tools && typeof caps.tools === 'object' && !Array.isArray(caps.tools)
    ? caps.tools : {}) as Record<string, unknown>;
  tools.listChanged = true;
  caps.tools = tools;
  result.capabilities = caps;
}

export function createMcpSupervisor(options: McpSupervisorOptions = {}): McpSupervisor {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const pluginRoot = resolveRoot(options.pluginRoot, env);
  const debounceMs = options.debounceMs ?? 150;
  const drainTimeoutMs = options.drainTimeoutMs ?? 5000;

  let activeChild: ChildProcess | null = null, activeVersion = readDiskVersion(pluginRoot), lastFailedVersion: string | undefined;
  let hostInitialized = false, cachedInitParams: unknown = undefined, receivedInitialized = false, closing = false;
  let reloadInFlight: Promise<void> | null = null, closePromise: Promise<void> | null = null;
  let initSeq = 0, lastSpawnAt = 0, quickCrashCount = 0;
  let watcher: FSWatcher | null = null, watchTimer: NodeJS.Timeout | null = null, listenResolve: (() => void) | null = null;
  const inFlight = new Set<JsonRpcId>(), pendingHostInitIds = new Set<JsonRpcId>(), queuedMessages: JsonRpcMsg[] = [];
  const expectedExits = new WeakSet<ChildProcess>(), drainWaiters = new Set<() => void>();
  const internalInitWaiters = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();

  const writeToHost = (msg: JsonRpcMsg): void => {
    const w = stdout as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean };
    if (!w.destroyed && !w.writableEnded) try { stdout.write(JSON.stringify(msg) + '\n'); } catch { /* closed */ }
  };
  const sendErrorToHost = (id: JsonRpcId | null, code: number, message: string): void =>
    writeToHost({ jsonrpc: '2.0', id, error: { code, message } });
  const writeToChild = (child: ChildProcess | null, msg: JsonRpcMsg): boolean => {
    if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try { child.stdin.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
  };
  const notifyDrainWaiters = (): void => {
    if (inFlight.size === 0) { for (const done of drainWaiters) done(); drainWaiters.clear(); }
  };
  const waitForDrain = (timeoutMs: number): Promise<void> => {
    if (inFlight.size === 0 || timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((res) => {
      const done = () => { clearTimeout(timer); drainWaiters.delete(done); res(); };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      drainWaiters.add(done);
    });
  };
  const failInFlight = (message: string): void => {
    for (const id of inFlight) { pendingHostInitIds.delete(id); sendErrorToHost(id, -32603, message); }
    inFlight.clear();
    notifyDrainWaiters();
  };
  const failQueuedRequests = (message: string, list: JsonRpcMsg[] = queuedMessages.splice(0)): void => {
    for (const q of list) { if (hasId(q)) sendErrorToHost(q.id, -32603, message); }
  };

  async function terminateChild(child: ChildProcess | null): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    expectedExits.add(child);
    await new Promise<void>((res) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(killTimer); res(); } };
      child.once('exit', finish);
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { finish(); } }, KILL_GRACE_MS);
      killTimer.unref?.();
      try { child.stdin?.end(); } catch { try { child.kill('SIGKILL'); } catch { finish(); } }
    });
  }

  function handleChildMessage(child: ChildProcess, line: string): void {
    const msg = parseJsonLine(line);
    if (!msg || msg === 'parse_error') return;
    if (typeof msg.id === 'string' && msg.id.startsWith(INTERNAL_INIT_PREFIX)) {
      const waiter = internalInitWaiters.get(msg.id);
      if (!waiter) return;
      internalInitWaiters.delete(msg.id);
      if (msg.error) {
        const e = msg.error as Record<string, unknown>;
        waiter.reject(new Error(typeof e.message === 'string' ? e.message : 'Internal initialize failed'));
      } else waiter.resolve();
      return;
    }
    if (child !== activeChild) return;
    if (hasId(msg)) {
      inFlight.delete(msg.id);
      if (pendingHostInitIds.delete(msg.id) && msg.result && typeof msg.result === 'object') {
        patchInitListChanged(msg);
        hostInitialized = true;
      }
      notifyDrainWaiters();
    }
    writeToHost(msg);
  }

  function spawnWorker(workerPath: string): ChildProcess {
    const childEnv: NodeJS.ProcessEnv = { ...env };
    if (process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE = '1';
    if (options.pluginRoot && !childEnv.AGY_HUB_PLUGIN_ROOT) childEnv.AGY_HUB_PLUGIN_ROOT = pluginRoot;
    lastSpawnAt = Date.now();
    const child = spawn(process.execPath, [workerPath], { env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
    const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => handleChildMessage(child, line));
    child.on('error', (err) => process.stderr.write(`[mcp-supervisor] worker error: ${err.message}\n`));
    child.once('exit', (code, signal) => {
      rl.close();
      if (expectedExits.has(child) || child !== activeChild) return;
      activeChild = null;
      failInFlight(`MCP worker exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      if (closing || reloadInFlight) return;
      quickCrashCount = Date.now() - lastSpawnAt < 2000 ? quickCrashCount + 1 : 0;
      if (quickCrashCount >= 2) { if (activeVersion) lastFailedVersion = activeVersion; return; }
      const diskVer = readDiskVersion(pluginRoot);
      if (diskVer && diskVer === lastFailedVersion) return;
      void triggerReload();
    });
    return child;
  }

  async function replayInitialize(child: ChildProcess, params: unknown, sendInitialized: boolean): Promise<void> {
    const internalId = `${INTERNAL_INIT_PREFIX}${++initSeq}`;
    await new Promise<void>((res, rej) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true; clearTimeout(timer); internalInitWaiters.delete(internalId);
        child.off('exit', onExit); child.off('error', onError);
        if (err) rej(err); else res();
      };
      const onExit = (c: number | null, s: NodeJS.Signals | null) => done(new Error(`Worker exited during initialize (code=${c ?? 'null'}, signal=${s ?? 'null'})`));
      const onError = (err: Error) => done(err);
      const timer = setTimeout(() => done(new Error(`Timed out waiting for worker initialize (${INIT_REPLAY_TIMEOUT_MS}ms)`)), INIT_REPLAY_TIMEOUT_MS);
      timer.unref?.();
      internalInitWaiters.set(internalId, { resolve: () => done(), reject: (err) => done(err) });
      child.once('exit', onExit);
      child.once('error', onError);
      if (child.exitCode !== null || child.signalCode !== null) return onExit(child.exitCode, child.signalCode);
      if (!writeToChild(child, { jsonrpc: '2.0', id: internalId, method: 'initialize', params: params ?? {} })) {
        done(new Error('Failed to write initialize to worker stdin'));
      }
    });
    if (sendInitialized) writeToChild(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  function forwardToActiveChild(msg: JsonRpcMsg): void {
    const method = typeof msg.method === 'string' ? msg.method : '';
    if (method === 'initialize' && hasId(msg)) { cachedInitParams = msg.params ?? {}; pendingHostInitIds.add(msg.id); }
    else if (method === 'notifications/initialized' && !hasId(msg)) receivedInitialized = true;
    if (!activeChild) { if (hasId(msg)) sendErrorToHost(msg.id, -32603, 'MCP worker is unavailable'); return; }
    if (hasId(msg)) inFlight.add(msg.id);
    if (!writeToChild(activeChild, msg) && hasId(msg)) {
      inFlight.delete(msg.id); pendingHostInitIds.delete(msg.id); notifyDrainWaiters();
      sendErrorToHost(msg.id, -32603, 'Failed to forward request to MCP worker');
    }
  }

  async function performReload(): Promise<void> {
    try {
      await waitForDrain(drainTimeoutMs);
      if (closing) return;
      const prevChild = activeChild;
      activeChild = null;
      await terminateChild(prevChild);
      if (closing) return;
      failInFlight('MCP worker reloaded before request completed');

      const targetVersion = readDiskVersion(pluginRoot);
      const workerPath = resolveWorkerEntryPath(pluginRoot, options.workerEntryPath);
      try {
        const nextChild = spawnWorker(workerPath);
        activeChild = nextChild;
        if (hostInitialized && cachedInitParams !== undefined) {
          await replayInitialize(nextChild, cachedInitParams, receivedInitialized);
        }
        activeVersion = targetVersion;
        lastFailedVersion = undefined;
        quickCrashCount = 0;
        if (hostInitialized) writeToHost({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      } catch (err) {
        if (targetVersion) lastFailedVersion = targetVersion;
        const failedChild = activeChild;
        activeChild = null;
        await terminateChild(failedChild);
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[mcp-supervisor] Reload failed: ${message}\n`);
        const pending = queuedMessages.splice(0);
        reloadInFlight = null;
        failQueuedRequests(`MCP worker reload failed: ${message}`, pending);
        return;
      }
      const pending = queuedMessages.splice(0);
      reloadInFlight = null;
      for (const q of pending) { if (!closing) forwardToActiveChild(q); }
    } finally {
      reloadInFlight = null;
      if (!closing && needsVersionReload()) void triggerReload();
    }
  }

  const needsVersionReload = (): boolean => {
    const diskVer = readDiskVersion(pluginRoot);
    return Boolean(diskVer && diskVer !== activeVersion && diskVer !== lastFailedVersion);
  };

  function triggerReload(): Promise<void> {
    if (closing) return Promise.resolve();
    if (!reloadInFlight) reloadInFlight = performReload();
    return reloadInFlight;
  }

  function handleHostLine(line: string): void {
    if (closing) return;
    const msg = parseJsonLine(line);
    if (msg === 'parse_error') { sendErrorToHost(null, -32700, 'Parse error'); return; }
    if (!msg) return;
    const method = typeof msg.method === 'string' ? msg.method : '';
    if (method === 'notifications/cancelled' && !hasId(msg)) {
      const reqId = msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>).requestId : undefined;
      if (((typeof reqId === 'string' || typeof reqId === 'number') && inFlight.has(reqId)) || !reloadInFlight) {
        writeToChild(activeChild, msg);
      }
      return;
    }
    if (reloadInFlight || ((method === 'tools/list' || method === 'tools/call' || !activeChild) && needsVersionReload())) {
      queuedMessages.push(msg);
      if (!reloadInFlight) void triggerReload();
      return;
    }
    forwardToActiveChild(msg);
  }

  function startWatcher(): void {
    try {
      watcher = watch(pluginRoot, { persistent: false }, () => {
        if (closing) return;
        if (watchTimer) clearTimeout(watchTimer);
        watchTimer = setTimeout(() => { watchTimer = null; if (!closing && needsVersionReload()) void triggerReload(); }, debounceMs);
        watchTimer.unref?.();
      });
      watcher.on('error', () => {});
    } catch { /* best-effort watch */ }
  }

  async function shutdown(): Promise<void> {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closing = true;
      if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
      if (watcher) { try { watcher.close(); } catch { /* ignore */ } watcher = null; }
      failQueuedRequests('MCP supervisor shutting down');
      await waitForDrain(drainTimeoutMs);
      if (reloadInFlight) await reloadInFlight.catch(() => {});
      const child = activeChild; activeChild = null;
      await terminateChild(child);
      listenResolve?.(); listenResolve = null;
    })();
    return closePromise;
  }

  return {
    async listen(): Promise<void> {
      activeVersion = readDiskVersion(pluginRoot);
      activeChild = spawnWorker(resolveWorkerEntryPath(pluginRoot, options.workerEntryPath));
      startWatcher();
      const rl = createInterface({ input: stdin, crlfDelay: Infinity });
      rl.on('line', handleHostLine);
      await new Promise<void>((res) => { listenResolve = res; rl.once('close', () => { void shutdown(); }); });
      rl.close();
    },
    close: shutdown,
  };
}

export async function main(): Promise<void> {
  const supervisor = createMcpSupervisor();
  const onSig = () => { void supervisor.close(); };
  process.once('SIGINT', onSig); process.once('SIGTERM', onSig);
  try { await supervisor.listen(); } finally { process.off('SIGINT', onSig); process.off('SIGTERM', onSig); }
}
