import { existsSync, mkdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, resolve } from 'node:path';
import { listPendingApprovals } from '../../../dist/core/approvals.js';
import { loadRuntimeConfig } from '../../../dist/core/config.js';
import { applyLiveness, getRunDetail } from '../../../dist/core/history.js';
import { assertSafeRunId, getRunEventsFilePath } from '../../../dist/core/paths.js';
import { readPendingRun } from './actions.js';

export const MAX_ACTIVE_RUN_STREAMS = 2;
export const MAX_STREAM_DURATION_MS = 5 * 60_000;
const activeRunStreams = new Set<{ clientId: string; close: () => void }>();
const MAX_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;
const WATCH_DEBOUNCE_MS = 24;
const FALLBACK_POLL_MS = 250;
const KEEPALIVE_MS = 15000;

export interface RunStreamContext {
  dataDir: string;
  shutdown?: AbortSignal;
}

export async function handleRunStreamRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  { dataDir, shutdown }: RunStreamContext,
): Promise<void> {
  const sendJsonError = (status: number, error: string, message: string) => {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: false, error, message }));
  };

  if (req.method !== 'GET') {
    sendJsonError(405, 'method_not_allowed', 'Method not allowed');
    return;
  }

  let runId: string;
  try {
    runId = assertSafeRunId(url.searchParams.get('id') ?? '');
  } catch (err) {
    sendJsonError(400, 'invalid_run_id', (err as Error).message);
    return;
  }

  const clientId = (url.searchParams.get('client') ?? '').trim().slice(0, 64);
  const rawAfter = Number(url.searchParams.get('after') ?? '0');
  let cursorSeq = Number.isFinite(rawAfter) && rawAfter > 0 ? Math.floor(rawAfter) : 0;
  const rawRevParam = url.searchParams.get('rev');
  const rawRev = rawRevParam !== null ? Number(rawRevParam) : NaN;
  let cursorRev: number | undefined = Number.isInteger(rawRev) && rawRev >= 0 ? rawRev : undefined;

  const resolvedDataDir = resolve(dataDir);
  const eventsPath = getRunEventsFilePath(resolvedDataDir, runId);
  const runsDir = dirname(eventsPath);
  const eventsBase = basename(eventsPath);
  let timeoutSec: number;
  let refreshTimeoutAt = 0;

  const readSnapshot = () => {
    const pending = readPendingRun(resolvedDataDir, runId);
    let detail = getRunDetail(resolvedDataDir, runId, cursorSeq, {
      lite: true,
      ...(cursorRev !== undefined ? { eventsRev: cursorRev } : {}),
    });
    if (cursorSeq > 0 && detail.ok && !detail.reset) {
      const revRegressed = cursorRev !== undefined && typeof detail.events_rev === 'number' && detail.events_rev < cursorRev;
      const seqRegressed = typeof detail.next_seq === 'number' && detail.next_seq < cursorSeq;
      if (revRegressed || seqRegressed) {
        const fullDetail = getRunDetail(resolvedDataDir, runId, 0, { lite: true });
        if (fullDetail.ok) detail = { ...fullDetail, reset: true };
      }
    }
    if (!detail.run && pending) {
      detail = {
        ok: true,
        run: pending,
        events: detail.events,
        next_seq: detail.next_seq,
        ...(typeof detail.events_rev === 'number' ? { events_rev: detail.events_rev } : {}),
        ...(detail.reset ? { reset: true } : {}),
        worked_blocks: detail.worked_blocks,
        worked_blocks_omitted: true,
      };
    }
    if (!detail.ok) return { ...detail, pending_approvals: [] as ReturnType<typeof listPendingApprovals> };
    if (detail.run) {
      const now = Date.now();
      if (now >= refreshTimeoutAt) {
        timeoutSec = loadRuntimeConfig({ dataDir: resolvedDataDir, includeToml: false }).timeout_seconds;
        refreshTimeoutAt = now + 5000;
      }
      [detail.run] = applyLiveness([detail.run], resolvedDataDir, timeoutSec);
    }
    const pendingApprovals = detail.run?.status === 'running' ? listPendingApprovals(resolvedDataDir, runId) : [];
    return { ...detail, pending_approvals: pendingApprovals };
  };

  const initial = readSnapshot();
  if (!initial.ok) {
    sendJsonError(
      initial.error === 'invalid_run_id' ? 400 : 404,
      initial.error || 'not_found',
      initial.message || `Run not found: ${runId}`,
    );
    return;
  }

  const socket = res.socket;
  let producersStopped = false;
  let ending = false;
  let endGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let maxLifetimeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastStatus = '';
  let lastSummary = '';
  let lastError = '';
  let lastSid = '';
  let lastFilesCount = -1;
  let lastApprovalsJson = '';
  let lastFileStamp = '';

  const stopProducers = () => {
    if (producersStopped) return;
    producersStopped = true;
    if (maxLifetimeTimer) clearTimeout(maxLifetimeTimer);
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (watcher) {
      try { watcher.close(); } catch { /* ignore */ }
      watcher = null;
    }
  };

  const onRequestClose = () => {
    if (req.aborted || res.destroyed || socket?.destroyed) cleanup();
  };

  const cleanup = () => {
    if (!activeRunStreams.delete(entry)) return;
    stopProducers();
    clearTimeout(endGraceTimer);
    req.off('close', onRequestClose);
    req.off('aborted', cleanup);
    res.off('finish', cleanup);
    res.off('close', cleanup);
    res.off('error', cleanup);
    socket?.off('close', cleanup);
    shutdown?.removeEventListener('abort', endStream);
  };

  const endStream = () => {
    if (ending || producersStopped) return;
    ending = true;
    stopProducers();
    if (res.destroyed || res.writableFinished) return cleanup();
    endGraceTimer = setTimeout(() => entry.close(), CLOSE_GRACE_MS);
    endGraceTimer.unref?.();
    if (!res.writableEnded) res.end(cleanup);
  };

  const entry = {
    clientId,
    close: () => {
      if (!activeRunStreams.has(entry)) return;
      cleanup();
      if (!res.destroyed && !res.writableEnded) res.end();
      if (socket && !socket.destroyed) socket.destroy();
    },
  };

  const writeSse = (chunk: string) => {
    if (producersStopped || res.destroyed || res.writableEnded || res.socket?.destroyed) return false;
    if (res.writableLength > MAX_STREAM_BUFFER_BYTES) {
      entry.close();
      return false;
    }
    try {
      res.write(chunk);
    } catch {
      endStream();
      return false;
    }
    if (res.writableLength > MAX_STREAM_BUFFER_BYTES) {
      entry.close();
      return false;
    }
    return true;
  };

  const emitEvent = (name: string, payload: unknown) => {
    return writeSse(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const recordRunState = (snap: ReturnType<typeof readSnapshot>, approvalsJson: string) => {
    if (!snap.ok) return;
    if (typeof snap.next_seq === 'number') cursorSeq = snap.next_seq;
    if (typeof snap.events_rev === 'number') cursorRev = snap.events_rev;
    if (snap.run) {
      lastStatus = snap.run.status;
      lastSummary = snap.run.summary || '';
      lastError = snap.run.error || '';
      lastSid = snap.run.session_id || '';
      lastFilesCount = snap.run.changed_files_count ?? 0;
    }
    lastApprovalsJson = approvalsJson;
  };

  const pushSnapshot = (snap: ReturnType<typeof readSnapshot>, isInitial = false) => {
    if (producersStopped) return;
    if (!snap.run) {
      emitEvent('done', { run_id: runId, status: 'missing', next_seq: cursorSeq });
      endStream();
      return;
    }
    if (!snap.ok) {
      emitEvent('error', { ok: false, error: snap.error || 'not_found', message: snap.message || 'Run not found' });
      endStream();
      return;
    }
    const approvalsJson = JSON.stringify(snap.pending_approvals || []);
    const runChanged = snap.run.status !== lastStatus
      || (snap.run.summary || '') !== lastSummary
      || (snap.run.error || '') !== lastError
      || (snap.run.session_id || '') !== lastSid
      || (snap.run.changed_files_count ?? 0) !== lastFilesCount;
    const hasDelta = isInitial
      || Boolean(snap.reset)
      || (Array.isArray(snap.events) && snap.events.length > 0)
      || runChanged
      || approvalsJson !== lastApprovalsJson;

    if (hasDelta) {
      recordRunState(snap, approvalsJson);
      if (!emitEvent('delta', snap)) return;
    }

    if (snap.run.status !== 'running') {
      emitEvent('done', { run_id: runId, status: snap.run.status, next_seq: cursorSeq });
      endStream();
    }
  };

  const checkAndPush = () => {
    if (producersStopped) return;
    try {
      const st = statSync(eventsPath, { throwIfNoEntry: false });
      lastFileStamp = st ? `${st.size}:${st.mtimeMs}` : '';
      pushSnapshot(readSnapshot(), false);
    } catch (err) {
      emitEvent('error', { ok: false, error: 'failed', message: (err as Error).message });
      endStream();
    }
  };

  const scheduleCheck = () => {
    if (producersStopped || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      checkAndPush();
    }, WATCH_DEBOUNCE_MS);
    debounceTimer.unref?.();
  };

  if (clientId) {
    for (const stream of activeRunStreams) {
      if (stream.clientId === clientId) stream.close();
    }
  }
  while (activeRunStreams.size >= MAX_ACTIVE_RUN_STREAMS) {
    activeRunStreams.values().next().value!.close();
  }
  activeRunStreams.add(entry);
  req.once('close', onRequestClose);
  req.once('aborted', cleanup);
  res.once('finish', cleanup);
  res.once('close', cleanup);
  res.once('error', cleanup);
  socket?.once('close', cleanup);
  shutdown?.addEventListener('abort', endStream, { once: true });
  maxLifetimeTimer = setTimeout(() => entry.close(), MAX_STREAM_DURATION_MS);
  maxLifetimeTimer.unref?.();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const initialSt = statSync(eventsPath, { throwIfNoEntry: false });
  lastFileStamp = initialSt ? `${initialSt.size}:${initialSt.mtimeMs}` : '';
  pushSnapshot(initial, true);
  if (producersStopped) return;

  try {
    if (!existsSync(runsDir)) mkdirSync(runsDir, { recursive: true });
    watcher = watch(runsDir, (_eventType, filename) => {
      if (producersStopped) return;
      if (!filename || filename === eventsBase) {
        scheduleCheck();
      }
    });
    watcher.on('error', () => {
      // Windows directory watches can emit transient errors; fallback polling stays active.
    });
  } catch {
    watcher = null;
  }

  let fallbackTick = 0;
  fallbackTimer = setInterval(() => {
    if (producersStopped) return;
    const st = statSync(eventsPath, { throwIfNoEntry: false });
    const nextStamp = st ? `${st.size}:${st.mtimeMs}` : '';
    if (nextStamp !== lastFileStamp || !st || (++fallbackTick % 4 === 0)) {
      checkAndPush();
    }
  }, FALLBACK_POLL_MS);
  fallbackTimer.unref?.();

  keepaliveTimer = setInterval(() => {
    writeSse(': keepalive\n\n');
  }, KEEPALIVE_MS);
  keepaliveTimer.unref?.();
}
