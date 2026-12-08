export const MIN_REVEAL_CHARS_PER_SEC = 48;
export const MAX_REVEAL_CHARS_PER_SEC = 3200;
export const TARGET_CATCHUP_SECONDS = 0.26;

export interface SmootherEntry {
  targetText: string;
  displayedLen: number;
}

export interface SmootherStep {
  key: string;
  prevLen: number;
  nextLen: number;
  targetText: string;
  done: boolean;
}

export function advanceRevealLength(
  currentLen: number,
  targetLen: number,
  dtMs: number,
  text: string,
): number {
  if (currentLen >= targetLen) return targetLen;
  const backlog = targetLen - currentLen;
  if (backlog <= 2) return targetLen;

  const safeDt = Math.max(1, Math.min(100, Number.isFinite(dtMs) ? dtMs : 16));
  const charsPerSec = Math.min(
    MAX_REVEAL_CHARS_PER_SEC,
    Math.max(MIN_REVEAL_CHARS_PER_SEC, backlog / TARGET_CATCHUP_SECONDS),
  );
  const step = Math.max(1, Math.round((charsPerSec * safeDt) / 1000));
  let nextLen = Math.min(targetLen, currentLen + step);

  // Never split a UTF-16 surrogate pair at the reveal boundary.
  if (nextLen < targetLen && nextLen > 0) {
    const prevCode = text.charCodeAt(nextLen - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      nextLen = Math.min(targetLen, nextLen + 1);
    }
  }
  return nextLen;
}

export class StreamSmoother {
  private readonly entries = new Map<string, SmootherEntry>();

  sync(key: string, targetText: string, isStreaming: boolean, reducedMotion = false): number {
    if (!isStreaming || reducedMotion) {
      this.entries.delete(key);
      return targetText.length;
    }
    const existing = this.entries.get(key);
    if (!existing) {
      // Snap on initial mount so historical reasoning never replays on open.
      this.entries.set(key, { targetText, displayedLen: targetText.length });
      return targetText.length;
    }
    if (targetText.length < existing.displayedLen) {
      existing.displayedLen = targetText.length;
    }
    existing.targetText = targetText;
    return existing.displayedLen;
  }

  getDisplayedLength(key: string): number | undefined {
    return this.entries.get(key)?.displayedLen;
  }

  hasPending(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.displayedLen < entry.targetText.length) return true;
    }
    return false;
  }

  step(dtMs: number): SmootherStep[] {
    const out: SmootherStep[] = [];
    for (const [key, entry] of this.entries) {
      const targetLen = entry.targetText.length;
      if (entry.displayedLen >= targetLen) continue;
      const prevLen = entry.displayedLen;
      const nextLen = advanceRevealLength(prevLen, targetLen, dtMs, entry.targetText);
      entry.displayedLen = nextLen;
      out.push({
        key,
        prevLen,
        nextLen,
        targetText: entry.targetText,
        done: nextLen >= targetLen,
      });
    }
    return out;
  }

  flush(key?: string): string[] {
    const flushed: string[] = [];
    if (key !== undefined) {
      const entry = this.entries.get(key);
      if (entry && entry.displayedLen < entry.targetText.length) {
        entry.displayedLen = entry.targetText.length;
        flushed.push(key);
      }
      return flushed;
    }
    for (const [k, entry] of this.entries) {
      if (entry.displayedLen < entry.targetText.length) {
        entry.displayedLen = entry.targetText.length;
        flushed.push(k);
      }
    }
    return flushed;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
