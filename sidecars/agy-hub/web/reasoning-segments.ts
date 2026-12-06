export const SOFT_SEGMENT_CHARS = 1200;
export const HARD_SEGMENT_CHARS = 2400;
export const MAX_FENCE_SEGMENT_CHARS = 4000;
export const DEFAULT_VISIBLE_SEGMENTS = 16;
export const DEFAULT_VISIBLE_MAX_CHARS = 12000;
export const MIN_VISIBLE_SEGMENTS = 4;
export const LOAD_MORE_SEGMENTS = 20;

export interface ReasoningSegment {
  id: number;
  start: number;
  end: number;
  text: string;
  isCodeFence: boolean;
  hash: string;
}

export interface VisibleReasoningWindow {
  startIndex: number;
  visible: ReasoningSegment[];
  hiddenCount: number;
  hiddenChars: number;
  totalCount: number;
}

interface FenceState {
  inFence: boolean;
  fenceChar: '`' | '~' | '';
  fenceLen: number;
  fenceOpenLine: string;
}

interface SegmentCacheEntry {
  source: string;
  segments: ReasoningSegment[];
  cumChars: number[];
  lastStartOffset: number;
  lastFenceState: FenceState;
}

const SEGMENT_CACHE_MAX = 64;
const segmentCache = new Map<string, SegmentCacheEntry>();

const INITIAL_FENCE_STATE: FenceState = {
  inFence: false,
  fenceChar: '',
  fenceLen: 0,
  fenceOpenLine: '',
};

function cloneFenceState(fs: FenceState): FenceState {
  return {
    inFence: fs.inFence,
    fenceChar: fs.fenceChar,
    fenceLen: fs.fenceLen,
    fenceOpenLine: fs.fenceOpenLine,
  };
}

function fnv1aHex(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function isMilestoneLine(trimmed: string): boolean {
  if (trimmed.length < 5 || !trimmed.startsWith('**') || !trimmed.endsWith('**')) return false;
  for (let i = 2; i < trimmed.length - 2; i += 1) {
    const ch = trimmed.charCodeAt(i);
    if (ch === 42 || ch === 10 || ch === 13) return false;
  }
  return true;
}

export function parseReasoningTextFast(raw: string):
  | { mode: 'milestones'; titles: string[] }
  | { mode: 'detailed'; heading: string; body: string } {
  const src = String(raw || '');
  if (!src.startsWith('**')) {
    return { mode: 'detailed', heading: '', body: src };
  }
  const len = src.length;
  let pos = 0;
  let firstLine = '';
  let firstLineStart = -1;
  let firstLineEnd = -1;

  while (pos < len) {
    const nl = src.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : len;
    const contentEnd = lineEnd > pos && src.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = src.slice(pos, contentEnd).trim();
    if (line) {
      firstLine = line;
      firstLineStart = pos;
      firstLineEnd = nl >= 0 ? nl + 1 : len;
      break;
    }
    pos = lineEnd + 1;
  }

  if (!firstLine || !isMilestoneLine(firstLine)) {
    return { mode: 'detailed', heading: '', body: src };
  }

  const heading = firstLine.slice(2, -2).trim();
  const titles: string[] = heading ? [heading] : [];
  let hasBody = false;
  pos = firstLineEnd;

  while (pos < len) {
    const nl = src.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : len;
    const contentEnd = lineEnd > pos && src.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
    const line = src.slice(pos, contentEnd).trim();
    if (line) {
      if (!isMilestoneLine(line)) {
        hasBody = true;
        break;
      }
      const title = line.slice(2, -2).trim();
      if (title) titles.push(title);
    }
    pos = lineEnd + 1;
  }

  if (!hasBody && titles.length > 0) {
    return { mode: 'milestones', titles };
  }

  if (heading && firstLineStart >= 0) {
    const rest = src.slice(firstLineEnd).trim();
    if (rest) return { mode: 'detailed', heading, body: rest };
  }
  return { mode: 'detailed', heading: '', body: src };
}

export function snippetFromReasoningFast(body: string): string {
  const src = String(body || '');
  const window = src.length > 512 ? src.slice(0, 512) : src;
  let pos = 0;
  while (pos < window.length) {
    const nl = window.indexOf('\n', pos);
    const end = nl >= 0 ? nl : window.length;
    const clean = window
      .slice(pos, end)
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^[#>*\-\s]+/, '')
      .trim();
    if (clean) {
      return clean.length > 64 ? `${clean.slice(0, 64)}…` : clean;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }
  return '';
}

function matchFenceOpen(trimmedLine: string): { char: '`' | '~'; len: number } | null {
  if (trimmedLine.length < 3) return null;
  const first = trimmedLine.charCodeAt(0);
  if (first !== 96 && first !== 126) return null;
  let count = 0;
  while (count < trimmedLine.length && trimmedLine.charCodeAt(count) === first) count += 1;
  if (count < 3) return null;
  // Backtick info strings cannot contain unescaped backticks per CommonMark.
  if (first === 96 && trimmedLine.indexOf('`', count) >= 0) return null;
  return { char: first === 96 ? '`' : '~', len: count };
}

function isFenceClose(trimmedLine: string, fenceChar: '`' | '~' | '', fenceLen: number): boolean {
  if (!fenceChar || trimmedLine.length < fenceLen) return false;
  const targetCode = fenceChar.charCodeAt(0);
  for (let i = 0; i < trimmedLine.length; i += 1) {
    if (trimmedLine.charCodeAt(i) !== targetCode) return false;
  }
  return true;
}

function isHeadingBoundary(trimmedLine: string): boolean {
  if (!trimmedLine) return false;
  if (trimmedLine.charCodeAt(0) === 35) {
    let hashes = 0;
    while (hashes < 6 && hashes < trimmedLine.length && trimmedLine.charCodeAt(hashes) === 35) hashes += 1;
    if (hashes >= 1 && hashes <= 6 && trimmedLine.length > hashes) {
      const next = trimmedLine.charCodeAt(hashes);
      if (next === 32 || next === 9) return true;
    }
  }
  return isMilestoneLine(trimmedLine);
}

function findLongLineCut(line: string, start: number, maxLen: number): number {
  const targetEnd = Math.min(line.length, start + maxLen);
  if (targetEnd >= line.length) return line.length;
  const minCut = start + Math.floor(maxLen / 2);

  // Prefer sentence boundaries in the second half of the window.
  for (let i = targetEnd - 1; i >= minCut; i -= 1) {
    const ch = line.charCodeAt(i);
    // CJK sentence punctuation: 。 (0x3002), ！ (0xFF01), ？ (0xFF1F), ； (0xFF1B)
    if (ch === 0x3002 || ch === 0xff01 || ch === 0xff1f || ch === 0xff1b) {
      return i + 1;
    }
    // ASCII sentence punctuation followed by whitespace
    if ((ch === 46 || ch === 33 || ch === 63 || ch === 59) && i + 1 < line.length) {
      const next = line.charCodeAt(i + 1);
      if (next === 32 || next === 9) {
        return i + 1;
      }
    }
  }

  // Fallback to last whitespace in the second half of the window.
  for (let i = targetEnd - 1; i >= minCut; i -= 1) {
    const ch = line.charCodeAt(i);
    if (ch === 32 || ch === 9) {
      return i + 1;
    }
  }

  let cut = targetEnd;
  if (cut > start) {
    const prevCode = line.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return cut > start ? cut : targetEnd;
}

function scanSegmentsFrom(
  src: string,
  initialOffset: number,
  initialFence: FenceState,
  prefixSegments: readonly ReasoningSegment[],
): {
  segments: ReasoningSegment[];
  lastStartOffset: number;
  lastFenceState: FenceState;
} {
  const segments: ReasoningSegment[] = prefixSegments.slice();
  let nextId = segments.length;
  let fenceState = cloneFenceState(initialFence);
  let lastSegmentStartOffset = initialOffset;
  let lastSegmentFenceState = cloneFenceState(fenceState);

  let segStart = -1;
  let segEnd = -1;
  let segPrefix = '';
  let segIsFence = fenceState.inFence;
  let segStartFence = cloneFenceState(fenceState);

  const curTextLen = () => (segStart >= 0 ? segPrefix.length + (segEnd - segStart) : 0);

  const pushSegment = (start: number, end: number, text: string, isCodeFence: boolean, segFence: FenceState) => {
    if (!text) return;
    lastSegmentStartOffset = start;
    lastSegmentFenceState = cloneFenceState(segFence);
    segments.push({
      id: nextId,
      start,
      end,
      text,
      isCodeFence,
      hash: fnv1aHex(text),
    });
    nextId += 1;
  };

  const flushCurrent = (closingSuffix = '') => {
    if (segStart < 0) return;
    const rawSlice = src.slice(segStart, segEnd);
    const fullText = segPrefix || closingSuffix ? `${segPrefix}${rawSlice}${closingSuffix}` : rawSlice;
    const trimmedCheck = fullText.trim();
    if (trimmedCheck) {
      pushSegment(segStart, segEnd, fullText, segIsFence, segStartFence);
    }
    segStart = -1;
    segEnd = -1;
    segPrefix = '';
    segIsFence = fenceState.inFence;
    segStartFence = cloneFenceState(fenceState);
  };

  const len = src.length;
  let pos = initialOffset;

  while (pos < len) {
    const nl = src.indexOf('\n', pos);
    const lineRawEnd = nl >= 0 ? nl : len;
    const lineContentEnd = lineRawEnd > pos && src.charCodeAt(lineRawEnd - 1) === 13 ? lineRawEnd - 1 : lineRawEnd;
    const nextPos = nl >= 0 ? nl + 1 : len;

    const line = src.slice(pos, lineContentEnd);
    const trimmed = line.trim();

    if (fenceState.inFence) {
      const closes = isFenceClose(trimmed, fenceState.fenceChar, fenceState.fenceLen);
      if (segStart < 0) {
        segStart = pos;
        segEnd = lineContentEnd;
        segIsFence = true;
        segStartFence = cloneFenceState(fenceState);
        if (!segPrefix && fenceState.fenceOpenLine) {
          segPrefix = `${fenceState.fenceOpenLine}\n`;
        }
      } else {
        const addedLen = (lineContentEnd - segEnd);
        if (!closes && curTextLen() + addedLen > MAX_FENCE_SEGMENT_CHARS) {
          const closeFenceStr = fenceState.fenceChar.repeat(fenceState.fenceLen);
          flushCurrent(`\n${closeFenceStr}`);
          segStart = pos;
          segEnd = lineContentEnd;
          segIsFence = true;
          segStartFence = cloneFenceState(fenceState);
          segPrefix = fenceState.fenceOpenLine ? `${fenceState.fenceOpenLine}\n` : '';
        } else {
          segEnd = lineContentEnd;
        }
      }

      if (closes) {
        fenceState = cloneFenceState(INITIAL_FENCE_STATE);
        flushCurrent();
      }
      pos = nextPos;
      continue;
    }

    // Outside code fence
    if (!trimmed) {
      flushCurrent();
      pos = nextPos;
      continue;
    }

    const openFence = matchFenceOpen(trimmed);
    if (openFence) {
      flushCurrent();
      fenceState = {
        inFence: true,
        fenceChar: openFence.char,
        fenceLen: openFence.len,
        fenceOpenLine: line,
      };
      segStart = pos;
      segEnd = lineContentEnd;
      segPrefix = '';
      segIsFence = true;
      segStartFence = cloneFenceState(INITIAL_FENCE_STATE);
      pos = nextPos;
      continue;
    }

    if (isHeadingBoundary(trimmed)) {
      flushCurrent();
    } else if (segStart >= 0 && curTextLen() >= SOFT_SEGMENT_CHARS) {
      flushCurrent();
    }

    if (line.length > HARD_SEGMENT_CHARS) {
      flushCurrent();
      let offset = 0;
      while (offset < line.length) {
        const cut = findLongLineCut(line, offset, HARD_SEGMENT_CHARS);
        const part = line.slice(offset, cut);
        if (part.trim()) {
          pushSegment(pos + offset, pos + cut, part, false, INITIAL_FENCE_STATE);
        }
        offset = cut;
      }
      pos = nextPos;
      continue;
    }

    if (segStart < 0) {
      segStart = pos;
      segEnd = lineContentEnd;
      segPrefix = '';
      segIsFence = false;
      segStartFence = cloneFenceState(INITIAL_FENCE_STATE);
    } else {
      segEnd = lineContentEnd;
    }

    pos = nextPos;
  }

  flushCurrent();

  return {
    segments,
    lastStartOffset: lastSegmentStartOffset,
    lastFenceState: lastSegmentFenceState,
  };
}

function buildCumChars(segments: readonly ReasoningSegment[]): number[] {
  const cum: number[] = new Array(segments.length);
  let total = 0;
  for (let i = 0; i < segments.length; i += 1) {
    total += segments[i].text.length;
    cum[i] = total;
  }
  return cum;
}

function saveCacheEntry(cacheKey: string, entry: SegmentCacheEntry): void {
  if (segmentCache.has(cacheKey)) {
    segmentCache.delete(cacheKey);
  } else if (segmentCache.size >= SEGMENT_CACHE_MAX) {
    const oldest = segmentCache.keys().next().value;
    if (oldest !== undefined) segmentCache.delete(oldest);
  }
  segmentCache.set(cacheKey, entry);
}

export function splitReasoningSegments(raw: string, cacheKey?: string): readonly ReasoningSegment[] {
  const src = String(raw || '');
  if (!src.trim()) return [];

  if (cacheKey) {
    const existing = segmentCache.get(cacheKey);
    if (existing) {
      if (src === existing.source) {
        segmentCache.delete(cacheKey);
        segmentCache.set(cacheKey, existing);
        return existing.segments;
      }
      if (src.length > existing.source.length && src.startsWith(existing.source)) {
        const prefix = existing.segments.length > 0 ? existing.segments.slice(0, -1) : [];
        const startOffset = existing.segments.length > 0 ? existing.lastStartOffset : 0;
        const startFence = existing.segments.length > 0 ? existing.lastFenceState : INITIAL_FENCE_STATE;
        const res = scanSegmentsFrom(src, startOffset, startFence, prefix);
        saveCacheEntry(cacheKey, {
          source: src,
          segments: res.segments,
          cumChars: buildCumChars(res.segments),
          lastStartOffset: res.lastStartOffset,
          lastFenceState: res.lastFenceState,
        });
        return res.segments;
      }
    }
  }

  const res = scanSegmentsFrom(src, 0, INITIAL_FENCE_STATE, []);
  if (cacheKey) {
    saveCacheEntry(cacheKey, {
      source: src,
      segments: res.segments,
      cumChars: buildCumChars(res.segments),
      lastStartOffset: res.lastStartOffset,
      lastFenceState: res.lastFenceState,
    });
  }
  return res.segments;
}

export function computeVisibleReasoningWindow(
  segments: readonly ReasoningSegment[],
  requested: number | 'all' | undefined,
  cumChars?: readonly number[],
): VisibleReasoningWindow {
  const totalCount = segments.length;
  if (totalCount === 0) {
    return { startIndex: 0, visible: [], hiddenCount: 0, hiddenChars: 0, totalCount: 0 };
  }

  let startIndex = 0;
  if (requested === 'all') {
    startIndex = 0;
  } else if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    const count = Math.min(totalCount, Math.floor(requested));
    startIndex = totalCount - count;
  } else {
    let count = 0;
    let chars = 0;
    let idx = totalCount - 1;
    while (idx >= 0 && count < DEFAULT_VISIBLE_SEGMENTS) {
      const segLen = segments[idx].text.length;
      if (count >= MIN_VISIBLE_SEGMENTS && chars + segLen > DEFAULT_VISIBLE_MAX_CHARS) {
        break;
      }
      chars += segLen;
      count += 1;
      idx -= 1;
    }
    startIndex = idx + 1;
  }

  const hiddenCount = startIndex;
  let hiddenChars = 0;
  if (hiddenCount > 0) {
    if (cumChars && cumChars.length === totalCount) {
      hiddenChars = cumChars[hiddenCount - 1];
    } else {
      for (let i = 0; i < hiddenCount; i += 1) {
        hiddenChars += segments[i].text.length;
      }
    }
  }

  return {
    startIndex,
    visible: segments.slice(startIndex),
    hiddenCount,
    hiddenChars,
    totalCount,
  };
}

export function formatHiddenCharsLabel(chars: number): string {
  if (!Number.isFinite(chars) || chars <= 0) return '';
  if (chars >= 1000) {
    return `~${(chars / 1000).toFixed(1)}k`;
  }
  return String(Math.round(chars));
}
