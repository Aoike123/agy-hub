/**
 * Minimal headless stream tap injected into Cordis `--patch` for DSH.
 * Emits throttled `thinking_delta`, `text_delta`, and `stream_reset` NDJSON lines
 * on stdout so live reasoning and answer drafting stream smoothly before commit.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteText } from '../core/fs-atomic.js';

export const name = 'agy-hub-stream-tap';

interface StreamFrame {
  type?: string;
  chunk?: {
    type?: string;
    text?: string;
    blockType?: string;
    block?: { type?: string };
  };
}

interface StreamTapContext {
  on?: (event: string, listener: (...args: unknown[]) => void, prepend?: boolean) => unknown;
  get?: {
    (name: 'attachments'): { imageHostPath(ref: TapAttachment): string | undefined } | undefined;
    (name: 'agents'): TapAgents | undefined;
  };
}

interface TapAttachment {
  mediaType?: string;
}

interface TapBlock {
  type: string;
  text?: string;
  attachment?: TapAttachment;
}

interface TapSession {
  id?: string;
  header?: { origin?: string; parentSessionId?: string };
}

interface TapAgent {
  session?: TapSession;
  steer?: (message: ReturnType<typeof createSteerMessage>) => void;
}

interface TapAgents {
  roots?(): Iterable<TapAgent>;
  list?(): Iterable<TapAgent>;
  values?(): Iterable<TapAgent>;
  get?(sessionId: string): TapAgent | undefined;
}

type SteerAgent = TapAgent & Required<Pick<TapAgent, 'steer'>>;

function isRootSteerAgent(agent?: TapAgent): agent is SteerAgent {
  return typeof agent?.steer === 'function' && agent.session?.header?.origin !== 'subagent';
}

function createSteerMessage(text: string) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  });
}

function installSteerInbox(ctx: StreamTapContext, dir: string, emit: (fields: Record<string, unknown>) => void) {
  const consumed = new Set<string>();
  let root: SteerAgent | undefined;
  let disposed = false;
  let watcher: FSWatcher | undefined;
  const capture = (agent?: TapAgent) => {
    if (!agent || agent.session?.header?.origin === 'subagent' || disposed) return;
    if (typeof agent.steer !== 'function' && agent.session?.id) {
      try { agent = ctx.get?.('agents')?.get?.(agent.session.id); }
      catch { return; }
    }
    if (agent !== root && isRootSteerAgent(agent)) {
      root = agent;
      scan();
    }
  };

  function consume(id: string, file: string, agent: SteerAgent) {
    const path = join(dir, file);
    let ack: { ok: true; injected_at: string } | { ok: false; error: string };
    let text = '';
    try {
      const request = JSON.parse(readFileSync(path, 'utf8'));
      if (request?.id !== id || typeof request.text !== 'string') throw new Error('Invalid steer message');
      text = request.text.trim();
      if (request.images !== undefined) {
        if (!Array.isArray(request.images)) throw new Error('Invalid steer images');
        const paths = request.images.filter((p: unknown): p is string =>
          typeof p === 'string' && Boolean(p.trim()) && !/[\r\n\0]/.test(p)).map((p: string) => p.trim());
        if (paths.length) text = [text, 'Attached images:\n' + paths.join('\n')].filter(Boolean).join('\n\n');
      }
      if (!text) throw new Error('Empty steer message');
      // Mark before steer(), which can synchronously emit another agent event.
      consumed.add(id);
      agent.steer(createSteerMessage(text));
      ack = { ok: true, injected_at: new Date().toISOString() };
    } catch (err) {
      if (!consumed.has(id) && (err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
      consumed.add(id);
      ack = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try { unlinkSync(path); } catch { /* Best-effort cleanup. */ }
    try { atomicWriteText(join(dir, id + '.ack.json'), JSON.stringify(ack) + '\n', 0o600); }
    catch { /* The run may already have finished. */ }
    if (ack.ok) emit({ type: 'steer_injected', id, text });
  }

  function scan() {
    if (disposed) return;
    if (!root) {
      try {
        const agents = ctx.get?.('agents');
        for (const agent of agents?.roots?.() ?? agents?.list?.() ?? agents?.values?.() ?? []) {
          if (isRootSteerAgent(agent)) {
            root = agent;
            break;
          }
        }
      } catch { /* The agent service may register after the tap. */ }
      if (!root) return;
    }
    let files;
    try { files = readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const file of files) {
      if (!file.isFile()) continue;
      const id = /^([A-Za-z0-9._-]+)\.steer\.json$/.exec(file.name)?.[1];
      if (id && !consumed.has(id)) consume(id, file.name, root);
    }
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    watcher = watch(dir, { persistent: false }, (_event, file) => { if (!file || file.endsWith('.steer.json')) scan(); });
    watcher.unref?.();
    watcher.on('error', () => watcher?.close());
  } catch { /* The poll covers missing watch support. */ }
  const poll = setInterval(scan, 200).unref();
  scan();
  return {
    capture,
    dispose() {
      disposed = true;
      watcher?.close();
      clearInterval(poll);
      root = undefined;
      consumed.clear();
    },
  };
}

interface TapToolEvent {
  type?: string;
  surfaceOp?: string;
  data?: {
    callId?: string;
    name?: string;
    arguments?: string;
    message?: { toolCallId?: string; toolName?: string; isError?: boolean; content?: TapBlock[] };
  };
}

const FLUSH_INTERVAL_MS = 32;
const IMMEDIATE_FLUSH_CHARS = 48;
const MAX_CHUNK_CHARS = 4096;

function writeSlices(sink: (chunk: string) => void, evType: 'thinking_delta' | 'text_delta', text: string): void {
  for (let offset = 0; offset < text.length; offset += MAX_CHUNK_CHARS) {
    const slice = text.slice(offset, offset + MAX_CHUNK_CHARS);
    sink(`${JSON.stringify({ type: evType, text: slice })}\n`);
  }
}

export function installStreamTap(
  ctx: StreamTapContext,
  writeSink: (chunk: string) => void = (chunk) => {
    process.stdout.write(chunk);
  },
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  let pendingReasoning = '';
  let pendingText = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inbox: ReturnType<typeof installSteerInbox> | undefined;
  if (env.AGY_HUB_STEER_DIR?.trim()) {
    try { inbox = installSteerInbox(ctx, env.AGY_HUB_STEER_DIR, emit); }
    catch { /* Stream telemetry still runs if the inbox cannot be opened. */ }
  }

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flushAll = () => {
    clearTimer();
    if (pendingReasoning) {
      const chunk = pendingReasoning;
      pendingReasoning = '';
      writeSlices(writeSink, 'thinking_delta', chunk);
    }
    if (pendingText) {
      const chunk = pendingText;
      pendingText = '';
      writeSlices(writeSink, 'text_delta', chunk);
    }
  };

  const scheduleFlush = () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      try {
        flushAll();
      } catch {
        // Never allow stream telemetry to disturb host execution.
      }
    }, FLUSH_INTERVAL_MS);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  };

  const onFrame = (payload: unknown) => {
    try {
      const rec = payload as { frame?: StreamFrame; agent?: TapAgent } | null;
      if (rec?.agent?.session?.header?.origin === 'subagent') return;
      inbox?.capture(rec?.agent);
      const frame = rec?.frame;
      if (!frame || typeof frame !== 'object') return;

      if (frame.type === 'start') {
        clearTimer();
        pendingReasoning = '';
        pendingText = '';
        writeSink(`${JSON.stringify({ type: 'stream_reset' })}\n`);
        return;
      }

      if (frame.type === 'end') {
        flushAll();
        return;
      }

      const chunk = frame.chunk;
      if (!chunk || typeof chunk !== 'object') return;

      switch (chunk.type) {
        case 'reasoning-delta': {
          const text = typeof chunk.text === 'string' ? chunk.text : '';
          if (!text) return;
          if (pendingText) flushAll();
          pendingReasoning += text;
          if (pendingReasoning.length >= IMMEDIATE_FLUSH_CHARS) {
            flushAll();
          } else {
            scheduleFlush();
          }
          return;
        }
        case 'text-delta': {
          const text = typeof chunk.text === 'string' ? chunk.text : '';
          if (!text) return;
          if (pendingReasoning) flushAll();
          pendingText += text;
          if (pendingText.length >= IMMEDIATE_FLUSH_CHARS) {
            flushAll();
          } else {
            scheduleFlush();
          }
          return;
        }
        case 'block-start':
        case 'block-end':
        case 'tool-call-delta':
        case 'finish':
          flushAll();
          return;
        default:
          return;
      }
    } catch {
      // Defensive: tap failures must stay silent.
    }
  };

  function getAttachments() {
    try {
      const store = ctx.get?.('attachments');
      if (typeof store?.imageHostPath === 'function') return store;
    } catch { /* The service may register after the tap. */ }
  }
  let attachments = getAttachments();
  function resultImages(content: TapBlock[]) {
    const images = new Map<string, { path: string; mime_type?: string }>();
    for (const block of content) {
      if (block?.type !== 'image' || !block.attachment) continue;
      try {
        attachments ??= getAttachments();
        const hostPath = attachments?.imageHostPath(block.attachment);
        if (hostPath) {
          const path = realpathSync(hostPath);
          images.set(path, { path, mime_type: block.attachment.mediaType });
        }
      } catch { /* Some attachments have no accessible host file. */ }
    }
    return [...images.values()];
  }

  const childCalls = new Map<string, Map<string, string>>();
  function emit(fields: Record<string, unknown>) {
    try {
      writeSink(JSON.stringify(fields) + '\n');
    } catch {
      // Telemetry must never interrupt the agent.
    }
  }
  function lifecycle(type: 'subagent_start' | 'subagent_end', raw: unknown) {
    const info = raw as { id?: string; parentSessionId?: string } | null;
    if (!info?.id) return;
    if (type === 'subagent_end') childCalls.delete(info.id);
    emit({ type, agent_id: info.id, parent_agent_id: info.parentSessionId });
  }
  function onSessionEvent(rawSession: unknown, rawEvent: unknown) {
    const session = rawSession as TapSession | null;
    if (!session) return;
    const child = session.header?.origin === 'subagent';
    const event = rawEvent as TapToolEvent | null;
    const data = event?.data;
    if (!data) return;
    const agent = { agent_id: session.id, parent_agent_id: session.header?.parentSessionId };
    if (event?.type === 'tool/call' && data.name && data.callId) {
      if (!child || !session.id) return;
      const calls = childCalls.get(session.id) ?? new Map<string, string>();
      calls.set(data.callId, data.name);
      childCalls.set(session.id, calls);
      emit({ type: 'subagent_tool_call', ...agent, callId: data.callId, tool: data.name,
        input: data.arguments?.slice(0, MAX_CHUNK_CHARS) });
    } else if (event?.type === 'tool/result' && event.surfaceOp === 'append') {
      const message = data.message;
      if (!message?.toolCallId) return;
      const content = Array.isArray(message.content) ? message.content : [];
      const images = resultImages(content);
      if (!child) {
        if (images.length) emit({ stream_tap: 'tool_media', call_id: message.toolCallId, tool_name: message.toolName, images });
        return;
      }
      if (!session.id) return;
      const calls = childCalls.get(session.id);
      const tool = calls?.get(message.toolCallId) ?? message.toolName;
      calls?.delete(message.toolCallId);
      let result = '';
      for (const block of content) {
        if (block?.type === 'text') result += block.text?.slice(0, MAX_CHUNK_CHARS - result.length) ?? '';
        if (result.length >= MAX_CHUNK_CHARS) break;
      }
      emit({ type: 'subagent_tool_result', ...agent, callId: message.toolCallId, tool,
        status: message.isError ? 'error' : 'completed', result, ...(images.length ? { images } : {}) });
    }
  }
  const subscriptions = [
    ctx.on?.('agent/assistant-stream', onFrame),
    inbox && ctx.on?.('agent/status', payload => inbox.capture((payload as { agent?: TapAgent } | null)?.agent)),
    ctx.on?.('subagent/start', info => lifecycle('subagent_start', info)),
    ctx.on?.('subagent/end', info => lifecycle('subagent_end', info)),
    // Publish attachment paths before the headless listener writes its text-only root result.
    ctx.on?.('session/event', onSessionEvent, true),
  ];
  const disposeAll = () => {
    inbox?.dispose();
    try {
      clearTimer();
      flushAll();
    } catch {
      // best-effort flush
    }
    childCalls.clear();
    for (const stop of subscriptions.splice(0)) if (typeof stop === 'function') stop();
  };

  if (typeof ctx?.on === 'function') {
    ctx.on('dispose', disposeAll);
  }
  return disposeAll;
}

export function apply(ctx: StreamTapContext): void {
  installStreamTap(ctx);
}
