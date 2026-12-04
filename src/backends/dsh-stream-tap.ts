/**
 * Minimal headless stream tap injected into Cordis `--patch` for DSH.
 * Emits throttled `thinking_delta`, `text_delta`, and `stream_reset` NDJSON lines
 * on stdout so live reasoning and answer drafting stream smoothly before commit.
 */

import { realpathSync } from 'node:fs';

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
  get?: (name: 'attachments') => { imageHostPath(ref: TapAttachment): string | undefined } | undefined;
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

const FLUSH_INTERVAL_MS = 100;
const IMMEDIATE_FLUSH_CHARS = 160;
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
): () => void {
  let pendingReasoning = '';
  let pendingText = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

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
      const rec = payload as { frame?: StreamFrame; agent?: { session?: TapSession } } | null;
      if (rec?.agent?.session?.header?.origin === 'subagent') return;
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
    ctx.on?.('subagent/start', info => lifecycle('subagent_start', info)),
    ctx.on?.('subagent/end', info => lifecycle('subagent_end', info)),
    // Publish attachment paths before the headless listener writes its text-only root result.
    ctx.on?.('session/event', onSessionEvent, true),
  ];
  const disposeAll = () => {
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
