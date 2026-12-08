import type { StreamEvent, WorkedBlock } from './types.js';

const WORK_EVENT_KINDS = new Set(['step', 'reasoning', 'command', 'command_output', 'status']);

export function isStaleStreamDeltaCursor(streamCursorSeq: number, cacheNextSeq: number, reset?: boolean): boolean {
  return !reset && streamCursorSeq < cacheNextSeq;
}

export function isStaleStreamPayload(params: {
  streamCursorSeq: number;
  cacheNextSeq: number;
  cacheEventsRev?: number;
  incomingNextSeq?: number;
  incomingEventsRev?: number;
  reset?: boolean;
  sameStreamVersion?: boolean;
}): boolean {
  if (params.sameStreamVersion === false) return true;
  const { streamCursorSeq, cacheNextSeq, cacheEventsRev, incomingNextSeq, incomingEventsRev, reset } = params;
  if (reset) {
    if (params.sameStreamVersion === true) return false;
    const cacheRev = cacheEventsRev ?? 0;
    const incomingRev = incomingEventsRev ?? 0;
    return incomingRev < cacheRev || (incomingRev === cacheRev && (incomingNextSeq ?? 0) < cacheNextSeq);
  }
  return isStaleStreamDeltaCursor(streamCursorSeq, cacheNextSeq)
    || (params.sameStreamVersion !== true
      && typeof incomingEventsRev === 'number' && typeof cacheEventsRev === 'number' && incomingEventsRev < cacheEventsRev);
}

export function isTransientDetailFetchError(err: unknown): boolean {
  const status = err && typeof err === 'object' && 'status' in err ? err.status : undefined;
  if (typeof status === 'number' && status >= 400 && status < 500) return false;
  const message = err && typeof err === 'object' && 'message' in err ? err.message : err;
  return typeof status !== 'number' || status >= 500
    || /timed out|timeout|network|failed to fetch|abort|load failed/i.test(String(message));
}

export function classifyDetailFetchFailure(params: {
  runIsRunning: boolean;
  streamActive: boolean;
  versionChanged: boolean;
  consecutiveFailures: number;
  error: unknown;
}): { action: 'ignore' | 'retry-silent' | 'sync-notice' | 'error'; nextFailures: number; message?: string } {
  if (params.versionChanged || params.streamActive) return { action: 'ignore', nextFailures: 0 };
  const nextFailures = params.consecutiveFailures + 1;
  if (params.runIsRunning && isTransientDetailFetchError(params.error)) {
    return { action: nextFailures < 3 ? 'retry-silent' : 'sync-notice', nextFailures };
  }
  return {
    action: 'error',
    nextFailures,
    message: params.error instanceof Error ? params.error.message : String(params.error),
  };
}

export function canFastSkipReasoningRender(params: {
  hasExisting: boolean;
  hadNoticeOrError: boolean;
  onlyReasoningIncoming: boolean;
  approvalsChanged: boolean;
  sigUnchanged: boolean;
  statusUnchanged: boolean;
  isRunning: boolean;
  isSelectedSession: boolean;
}): boolean {
  return !params.hadNoticeOrError && params.hasExisting && params.onlyReasoningIncoming
    && !params.approvalsChanged && params.sigUnchanged && params.statusUnchanged
    && params.isRunning && params.isSelectedSession;
}

export function formatWorkedLabel(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (safeMs === 0) return 'Worked for 0s';
  if (safeMs < 1000) return 'Worked for <1s';
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return `Worked for ${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `Worked for ${mins}m ${secs}s` : `Worked for ${mins}m`;
}

export function computeWorkedBlocks(events: StreamEvent[]): WorkedBlock[] {
  const blocks: WorkedBlock[] = [];
  let current: StreamEvent[] = [];
  let currentPhaseId = '';

  const flush = () => {
    if (current.length === 0) return;
    let sumDuration = 0;
    for (const ev of current) {
      if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms) && ev.duration_ms > 0) {
        sumDuration += ev.duration_ms;
      }
    }
    let durationMs = sumDuration;
    if (durationMs <= 0 && current.length >= 1) {
      const firstTs = Date.parse(current[0].ts || '');
      const lastTs = Date.parse(current[current.length - 1].ts || '');
      if (Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs) {
        durationMs = lastTs - firstTs;
      }
    }
    const startSeq = current[0].seq;
    const endSeq = current[current.length - 1].seq;
    const phaseId = currentPhaseId || `block-${blocks.length + 1}`;
    blocks.push({
      id: `${phaseId}:${startSeq}-${endSeq}`,
      phase_id: phaseId,
      label: formatWorkedLabel(durationMs),
      duration_ms: durationMs,
      start_seq: startSeq,
      end_seq: endSeq,
      event_count: current.length,
      events: current,
    });
    current = [];
    currentPhaseId = '';
  };

  for (const ev of events) {
    if (!WORK_EVENT_KINDS.has(ev.kind)) {
      flush();
      continue;
    }
    const evPhase = typeof ev.phase_id === 'string' ? ev.phase_id.trim() : '';
    if (current.length > 0 && evPhase && currentPhaseId && evPhase !== currentPhaseId) {
      flush();
    }
    if (!currentPhaseId && evPhase) {
      currentPhaseId = evPhase;
    }
    current.push(ev);
  }
  flush();

  return blocks;
}

function isRootStreamingIncoming(ev: StreamEvent, title?: 'Reasoning' | 'Drafting response'): boolean {
  if (ev.agent_id || ev.kind !== 'step') return false;
  if (ev.raw_type !== 'item.updated' && ev.raw_type !== 'item.delta') return false;
  if (title) return ev.title === title;
  return ev.title === 'Reasoning' || ev.title === 'Drafting response';
}

function isRootStreamingStored(ev: StreamEvent, title?: 'Reasoning' | 'Drafting response'): boolean {
  if (ev.agent_id || ev.kind !== 'step' || ev.raw_type !== 'item.updated') return false;
  if (title) return ev.title === title;
  return ev.title === 'Reasoning' || ev.title === 'Drafting response';
}

function findTrailingStreamIndex(
  events: StreamEvent[],
  targetTitle: 'Reasoning' | 'Drafting response',
  phaseId: string | undefined,
): number {
  const targetPhase = phaseId ?? '';
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const cur = events[i];
    if (cur.agent_id) continue;
    if ((cur.phase_id ?? '') === targetPhase && isRootStreamingStored(cur, targetTitle)) {
      return i;
    }
    if (cur.kind === 'warning' || cur.kind === 'approval_requested' || cur.kind === 'approval_decided') continue;
    if ((cur.phase_id ?? '') === targetPhase && isRootStreamingStored(cur)) {
      continue;
    }
    if (
      targetTitle === 'Drafting response'
      && (cur.phase_id ?? '') === targetPhase
      && (cur.kind === 'reasoning' || (cur.kind === 'step' && cur.title === 'Reasoning'))
    ) {
      continue;
    }
    return -1;
  }
  return -1;
}

export function mergeIncomingRunEvents(
  existingEvents: StreamEvent[],
  seenSeqs: Set<number>,
  incoming: StreamEvent[],
): { events: StreamEvent[]; seenSeqs: Set<number>; changed: boolean } {
  const events = [...existingEvents];
  const nextSeen = new Set<number>(seenSeqs);
  let changed = false;
  let needsSort = false;
  let prevLastSeq = events.length > 0 ? events[events.length - 1].seq : -Infinity;

  for (const ev of incoming) {
    if (nextSeen.has(ev.seq)) continue;
    nextSeen.add(ev.seq);
    changed = true;

    if (isRootStreamingIncoming(ev, 'Reasoning') || isRootStreamingIncoming(ev, 'Drafting response')) {
      const targetTitle = ev.title as 'Reasoning' | 'Drafting response';
      const idx = findTrailingStreamIndex(events, targetTitle, ev.phase_id);
      if (idx >= 0) {
        const prev = events[idx];
        const nextText = ev.raw_type === 'item.delta'
          ? `${prev.text || ''}${ev.text || ''}`
          : (ev.text || prev.text);
        events[idx] = { ...ev, seq: prev.seq, raw_type: 'item.updated', text: nextText };
        continue;
      }
      const normalized = ev.raw_type === 'item.delta' ? { ...ev, raw_type: 'item.updated' } : ev;
      if (normalized.seq < prevLastSeq) needsSort = true;
      events.push(normalized);
      prevLastSeq = Math.max(prevLastSeq, normalized.seq);
      continue;
    }

    if (!ev.agent_id && (ev.kind === 'reasoning' || (ev.kind === 'step' && ev.title === 'Reasoning'))) {
      const idx = findTrailingStreamIndex(events, 'Reasoning', ev.phase_id);
      if (idx >= 0) {
        const prev = events[idx];
        events[idx] = { ...ev, seq: prev.seq, text: ev.text || prev.text };
        continue;
      }
    } else if (!ev.agent_id && ev.kind === 'message') {
      const idx = findTrailingStreamIndex(events, 'Drafting response', ev.phase_id);
      if (idx >= 0) {
        events.splice(idx, 1);
        prevLastSeq = events.length > 0 ? events[events.length - 1].seq : -Infinity;
      }
    }

    if (ev.seq < prevLastSeq) needsSort = true;
    events.push(ev);
    prevLastSeq = Math.max(prevLastSeq, ev.seq);
  }

  if (needsSort) {
    events.sort((a, b) => a.seq - b.seq);
  }

  return { events, seenSeqs: nextSeen, changed };
}
