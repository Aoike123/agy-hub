import type { StreamEvent, WorkedBlock } from './types.js';

const WORK_EVENT_KINDS = new Set(['step', 'reasoning', 'command', 'command_output', 'status']);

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
