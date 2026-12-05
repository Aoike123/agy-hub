import { timingSafeEqual } from 'node:crypto';
import { IncomingMessage, type ServerResponse } from 'node:http';
import type {
  BrowserSessionController, BrowserInputPayload, BrowserNavigatePayload,
} from '../../../dist/core/browser-types.js';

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
      const runId = url.searchParams.get('run_id');
      const sessions = controller.listSessions();
      return json(200, { ok: true, sessions: runId ? sessions.filter(s => s.run_id === runId) : sessions });
    }

    let body: unknown = {};
    if (req.method === 'POST') {
      if (req instanceof IncomingMessage) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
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
        await controller.closeRunSessions(runId);
        return json(200, { ok: true });
      }
      const browserUrl = await controller.getBrowserUrl(runId);
      if (!browserUrl) return fail(503, 'browser_unavailable');
      if (shutdown?.aborted || res?.destroyed) {
        await controller.closeRunSessions(runId);
        return fail(503, 'browser_unavailable');
      }
      const session = await controller.ensureTab({ runId });
      if (res?.destroyed) { await controller.closeRunSessions(runId); return; }
      return json(200, { ok: true, browser_url: browserUrl, session });
    }
    const { session_id, ...payload } = body;
    const id = req.method === 'GET' ? url.searchParams.get('session_id') : session_id;
    if (typeof id !== 'string' || !id.trim()) return fail(400, 'missing_session_id');
    const session = controller.getSession(id);
    if (!session) return fail(404, 'session_not_found');

    if (url.pathname === '/api/browser/stream') {
      if (!res || shutdown?.aborted) return fail(503, 'stream_unavailable');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      const { latest_frame, ...state } = session;
      send('state', state);
      if (latest_frame) send('frame', latest_frame);
      const unsubscribe = controller.subscribe(id, ({ type, data }) => {
        if (res.destroyed || res.writableEnded) return;
        if (type === 'frame' && res.writableNeedDrain) return;
        send(type, data);
        if (type === 'closed') res.end();
      });
      const end = () => { res.end(); };
      shutdown?.addEventListener('abort', end, { once: true });
      res.once('close', () => {
        shutdown?.removeEventListener('abort', end);
        unsubscribe();
      });
      return;
    }

    let result;
    switch (url.pathname) {
      case '/api/browser/input': {
        const input = payload.input ?? payload;
        if (!isInput(input)) return fail(400, 'invalid_input');
        result = await controller.dispatchInput(id, input, 'human');
        break;
      }
      case '/api/browser/navigate':
        if (!isNavigation(payload)) return fail(400, 'invalid_navigation');
        result = await controller.navigate(id, payload, 'human');
        break;
      case '/api/browser/takeover':
        if (payload.action === 'stop') {
          const runId = session.run_id;
          result = await controller.takeOver(id);
          if (result.ok && runId) await onTakeoverStop?.(runId);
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
