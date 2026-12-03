/**
 * Minimal headless stream tap injected into Cordis `--patch` for DSH.
 * Emits throttled `thinking_delta`, `text_delta`, and `stream_reset` NDJSON lines
 * on stdout so live reasoning and answer drafting stream smoothly before commit.
 */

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
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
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
      const rec = payload && typeof payload === 'object' ? (payload as { frame?: StreamFrame }) : null;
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

  const stopStream = typeof ctx?.on === 'function' ? ctx.on('agent/assistant-stream', onFrame) : undefined;
  const disposeAll = () => {
    try {
      clearTimer();
      flushAll();
    } catch {
      // best-effort flush
    }
    if (typeof stopStream === 'function') {
      (stopStream as () => void)();
    }
  };

  if (typeof ctx?.on === 'function') {
    ctx.on('dispose', disposeAll);
  }
  return disposeAll;
}

export function apply(ctx: StreamTapContext): void {
  installStreamTap(ctx);
}
