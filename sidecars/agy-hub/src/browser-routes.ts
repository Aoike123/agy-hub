import { timingSafeEqual } from 'node:crypto';
import { IncomingMessage, type ServerResponse } from 'node:http';
import { BrowserSessionOwnershipError } from '../../../dist/core/browser-types.js';
import type {
  BrowserSessionController, BrowserInputPayload, BrowserNavigatePayload,
} from '../../../dist/core/browser-types.js';
import type { SandboxMode } from '../../../dist/core/types.js';

const MAX_BRIDGE_BODY_BYTES = 64 * 1024;
const MAX_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;
const CLOSE_GRACE_MS = 500;
export const MAX_ACTIVE_BROWSER_STREAMS = 2;
export const MAX_BROWSER_STREAM_DURATION_MS = 5 * 60_000;
const activeBrowserStreams = new Set<{ clientId: string; close: () => void }>();

type Takeover = ReturnType<BrowserSessionController['takeOver']>;
const pendingTakeovers = new WeakMap<BrowserSessionController, Map<string, Takeover | null>>();

export const browserRoutes = {
  '/api/browser/ensure': 'POST',
  '/api/browser/release': 'POST',
  '/api/browser/sessions': 'GET',
  '/api/browser/stream': 'GET',
  '/api/browser/input': 'POST',
  '/api/browser/navigate': 'POST',
  '/api/browser/takeover': 'POST',
  '/api/browser/screenshot': 'POST',
} as const;

interface BrowserRouteContext {
  controller: BrowserSessionController | null;
  bridgeToken: string;
  onTakeoverStop?: (runId: string) => void | Promise<void>;
  shutdown?: AbortSignal;
}

export function isBrowserBridgeRoute(path: string): boolean {
  return path === '/api/browser/ensure' || path === '/api/browser/release';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isInput(value: unknown): value is BrowserInputPayload {
  if (!isObject(value)) return false;
  return typeof value.type === 'string'
    && ['mouseMove', 'mouseDown', 'mouseUp', 'mouseWheel', 'keyDown', 'keyUp', 'char'].includes(value.type)
    && ['x', 'y', 'clickCount', 'deltaX', 'deltaY', 'modifiers'].every(k => value[k] === undefined || Number.isFinite(value[k]))
    && ['key', 'code', 'text'].every(k => value[k] === undefined || typeof value[k] === 'string')
    && (value.button === undefined || value.button === 'left' || value.button === 'right' || value.button === 'middle');
}

function isNavigation(value: Record<string, unknown>): value is Record<string, unknown> & BrowserNavigatePayload {
  return (value.url === undefined || typeof value.url === 'string')
    && (value.action === 'goto' ? typeof value.url === 'string' && !!value.url.trim()
      : value.action === 'back' || value.action === 'forward' || value.action === 'reload');
}

// The SDK supplies a parsed body for JSON APIs. Its Node server supplies the live SSE response.
export async function handleBrowserRoute(
  req: IncomingMessage | { method: string; body: unknown },
  res: ServerResponse | null,
  url: URL,
  { controller, bridgeToken, onTakeoverStop, shutdown }: BrowserRouteContext,
) {
  function json(status: number, payload: unknown) {
    const response = { status, body: JSON.stringify(payload), contentType: 'application/json; charset=utf-8', headers: { 'Cache-Control': 'no-store' } };
    if (res) {
      res.writeHead(status, { 'Content-Type': response.contentType, ...response.headers });
      res.end(response.body);
    }
    return response;
  }
  const fail = (status: number, error: string) => json(status, { ok: false, error });

  if (!Object.hasOwn(browserRoutes, url.pathname)) return fail(404, 'not_found');
  const bridge = isBrowserBridgeRoute(url.pathname);
  if (bridge) {
    const token = req instanceof IncomingMessage && req.headers['x-agy-bridge-token'];
    if (typeof token !== 'string' || Buffer.byteLength(token) !== bridgeToken.length
      || !timingSafeEqual(Buffer.from(token), Buffer.from(bridgeToken))) return fail(401, 'unauthorized');
  }
  if (req.method !== browserRoutes[url.pathname as keyof typeof browserRoutes]) return fail(405, 'method_not_allowed');
  if (!controller) return fail(503, 'browser_unavailable');

  try {
    if (url.pathname === '/api/browser/sessions') {
      const runId = url.searchParams.get('run_id') || undefined;
      const sessions = controller.listSessions(runId);
      return json(200, { ok: true, sessions: runId ? sessions.filter(s => s.run_id === runId) : sessions });
    }

    let body: unknown = {};
    if (req.method === 'POST') {
      if (req instanceof IncomingMessage) {
        const tooLarge = () => {
          if (res) res.shouldKeepAlive = false;
          req.resume();
          return fail(413, 'payload_too_large');
        };
        if (bridge && Number(req.headers['content-length']) > MAX_BRIDGE_BODY_BYTES) return tooLarge();
        const chunks: Buffer[] = [];
        let received = 0;
        // An early 413 must still reach the client when we stop reading a chunked request.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += bytes.length;
          if (bridge && received > MAX_BRIDGE_BODY_BYTES) return tooLarge();
          chunks.push(bytes);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return fail(400, 'invalid_json'); }
      } else {
        body = req.body;
      }
    }
    if (!isObject(body)) return fail(400, 'invalid_body');
    if (bridge) {
      const runId = typeof body.run_id === 'string' && body.run_id.trim();
      if (!runId) return fail(400, 'missing_run_id');
      if (url.pathname === '/api/browser/release') {
        await controller.closeRunSessions(runId, { preserveHumanTakeover: true });
        return json(200, { ok: true });
      }
      const sessionId = typeof body.session_id === 'string' && body.session_id.trim();
      const expectedRunId = body.expected_run_id;
      if (expectedRunId !== undefined && typeof expectedRunId !== 'string') return fail(400, 'invalid_expected_run_id');
      let sandbox: SandboxMode | undefined;
      if (body.sandbox !== undefined) {
        if (body.sandbox !== 'read-only' && body.sandbox !== 'workspace-write' && body.sandbox !== 'danger-full-access') {
          return fail(400, 'invalid_sandbox');
        }
        sandbox = body.sandbox;
      }
      let transferredSession: Record<string, unknown> | undefined;
      let transferredUrl: string | undefined;
      if (sessionId && controller.transferSessionOwnership) {
        try {
          const result: unknown = sandbox !== undefined
            ? await controller.transferSessionOwnership(sessionId, runId, expectedRunId, sandbox)
            : await controller.transferSessionOwnership(sessionId, runId, expectedRunId);
          if (isObject(result) && result.ok !== false) {
            if (isObject(result.session)) {
              transferredSession = result.session;
              const url = result.browser_url ?? result.browserUrl;
              if (typeof url === 'string') transferredUrl = url;
            } else if (typeof result.session_id === 'string') {
              transferredSession = result;
            }
          }
        } catch (error) {
          if (error instanceof BrowserSessionOwnershipError) return fail(409, 'session_owner_changed');
          // A closed session can be replaced with a fresh tab.
        }
      }
      const browserUrl = transferredUrl || await (sandbox !== undefined ? controller.getBrowserUrl(runId, sandbox) : controller.getBrowserUrl(runId));
      if (!browserUrl) return fail(503, 'browser_unavailable');
      const releaseInterrupted = async () => {
        await controller.closeRunSessions(runId);
        if (!res?.destroyed) return fail(503, 'browser_unavailable');
      };
      if (shutdown?.aborted || res?.destroyed) return await releaseInterrupted();
      const session = transferredSession ?? await controller.ensureTab(sandbox !== undefined ? { runId, sandbox } : { runId });
      if (shutdown?.aborted || res?.destroyed) return await releaseInterrupted();
      return json(200, { ok: true, browser_url: browserUrl, session });
    }
    const { session_id, ...payload } = body;
    const id = req.method === 'GET' ? url.searchParams.get('session_id') : session_id;
    if (typeof id !== 'string' || !id.trim()) return fail(400, 'missing_session_id');
    const session = controller.getSession(id);
    if (!session) return fail(404, 'session_not_found');

    if (url.pathname === '/api/browser/stream') {
      if (!res || shutdown?.aborted) return fail(503, 'stream_unavailable');
      const clientId = (url.searchParams.get('client') ?? '').trim().slice(0, 64);
      const socket = res.socket;
      const streamReq = 'once' in req ? req : undefined;
      const pending = new Map<string, unknown>();
      let waitingForDrain = false;
      let producersStopped = false;
      let ending = false;
      let endGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      let maxLifetimeTimer: ReturnType<typeof setTimeout>;
      const stopProducers = () => {
        if (producersStopped) return;
        producersStopped = true;
        clearTimeout(maxLifetimeTimer);
        pending.clear();
        res.off('drain', flush);
        unsubscribe?.();
      };
      const onRequestClose = () => {
        if (streamReq?.aborted || res.destroyed || socket?.destroyed) cleanup();
      };
      const cleanup = () => {
        if (!activeBrowserStreams.delete(entry)) return;
        stopProducers();
        clearTimeout(endGraceTimer);
        streamReq?.off('close', onRequestClose);
        streamReq?.off('aborted', cleanup);
        res.off('finish', cleanup);
        res.off('close', cleanup);
        res.off('error', cleanup);
        socket?.off('close', cleanup);
        shutdown?.removeEventListener('abort', end);
      };
      const end = () => {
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
          if (!activeBrowserStreams.has(entry)) return;
          cleanup();
          if (!res.destroyed && !res.writableEnded) res.end();
          if (socket && !socket.destroyed) socket.destroy();
        },
      };
      const overflow = () => {
        if (res.writableLength > MAX_STREAM_BUFFER_BYTES) {
          entry.close();
          return true;
        }
        return false;
      };
      const send = (type: string, data: unknown) => {
        if (producersStopped || overflow()) return;
        if (type !== 'closed' && (waitingForDrain || res.writableNeedDrain)) {
          pending.delete(type);
          pending.set(type, data);
        } else {
          let writable: boolean;
          try {
            writable = res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          } catch {
            entry.close();
            return;
          }
          if (overflow() || writable) return;
        }
        // A false write already queued its bytes. Only subsequent updates need replaying.
        if (!waitingForDrain) {
          waitingForDrain = true;
          res.once('drain', flush);
        }
      };
      const flush = () => {
        if (producersStopped) return;
        waitingForDrain = false;
        if (res.destroyed || res.writableEnded) { cleanup(); return; }
        for (const [type, data] of pending) {
          pending.delete(type);
          send(type, data);
          if (waitingForDrain || producersStopped) break;
        }
      };
      if (clientId) {
        for (const stream of activeBrowserStreams) {
          if (stream.clientId === clientId) stream.close();
        }
      }
      while (activeBrowserStreams.size >= MAX_ACTIVE_BROWSER_STREAMS) {
        activeBrowserStreams.values().next().value!.close();
      }
      activeBrowserStreams.add(entry);
      streamReq?.once('close', onRequestClose);
      streamReq?.once('aborted', cleanup);
      res.once('finish', cleanup);
      res.once('close', cleanup);
      res.once('error', cleanup);
      socket?.once('close', cleanup);
      shutdown?.addEventListener('abort', end, { once: true });
      maxLifetimeTimer = setTimeout(() => entry.close(), MAX_BROWSER_STREAM_DURATION_MS);
      maxLifetimeTimer.unref?.();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      const { latest_frame, ...state } = session;
      send('state', state);
      if (latest_frame) send('frame', latest_frame);
      if (producersStopped) return;
      unsubscribe = controller.subscribe(id, ({ type, data }) => {
        if (producersStopped) return;
        if (res.destroyed || res.writableEnded) { cleanup(); return; }
        if (type === 'state' && isObject(data)) {
          const { latest_frame, ...state } = data;
          // Navigation can invalidate an older frame while the socket is blocked.
          if ('target_id' in state && latest_frame === undefined) pending.delete('frame');
          send(type, state);
        } else {
          send(type, data);
        }
        if (type === 'closed') end();
      });
      if (producersStopped) unsubscribe();
      return;
    }

    const takeoverKey = JSON.stringify([id, session.run_id]);
    const takeOverAndStop = () => {
      const takeovers = pendingTakeovers.get(controller) ?? new Map<string, Takeover | null>();
      const pending = takeovers.get(takeoverKey);
      if (pending) return pending;
      pendingTakeovers.set(controller, takeovers);
      const takeover = (async () => {
        const result = await controller.takeOver(id);
        if (result.ok && session.run_id) await onTakeoverStop?.(session.run_id);
        takeovers.delete(takeoverKey);
        return result;
      })().catch(error => {
        // The mode may already be human_takeover. Retry the stop on the next interaction.
        takeovers.set(takeoverKey, null);
        throw error;
      });
      takeovers.set(takeoverKey, takeover);
      return takeover;
    };
    const humanAction = async (dispatch: () => Promise<{ ok: boolean; error?: string }>) => {
      if ((session.mode === 'paused_handoff' && session.run_id) || pendingTakeovers.get(controller)?.has(takeoverKey)) {
        const takeover = await takeOverAndStop();
        if (!takeover.ok) return takeover;
        if (controller.getSession(id)?.run_id !== session.run_id) return { ok: false, error: 'session_owner_changed' };
      }
      return dispatch();
    };
    let result;
    switch (url.pathname) {
      case '/api/browser/input': {
        const input = payload.input ?? payload;
        if (!isInput(input)) return fail(400, 'invalid_input');
        result = await humanAction(() => controller.dispatchInput(id, input, 'human'));
        break;
      }
      case '/api/browser/navigate':
        if (!isNavigation(payload)) return fail(400, 'invalid_navigation');
        result = await humanAction(() => controller.navigate(id, payload, 'human'));
        break;
      case '/api/browser/takeover':
        if (payload.action === 'stop') {
          result = await takeOverAndStop();
        } else if (payload.action === 'resume') {
          result = await controller.resumeAgent(id);
        } else {
          return fail(400, 'invalid_takeover_action');
        }
        break;
      case '/api/browser/screenshot':
        result = await controller.captureScreenshot(id);
        break;
      default:
        return fail(404, 'not_found');
    }
    return json(result.ok ? 200 : 400, result);
  } catch {
    if (res?.headersSent) { res.end(); return; }
    return fail(500, 'browser_operation_failed');
  }
}
