import { esc, formatInlineCodeHtml, formatMessageMarkdownHtml } from '../api.js';
import type { ReconcileItem } from '../dom.js';
import {
  fmtDuration,
  fmtEffort,
  fmtRunStatus,
  fmtSandbox,
  fmtTurnTokenUsage,
  fmtUsageTotalsLine,
  fmtWorkedBlockLabel,
  liveDurSpan,
  middleEllipsis,
  shortSessionId,
  type Translator,
} from '../i18n.js';
import {
  CHAT_SVG,
  CHECK_SVG,
  CHEV_DOWN_SVG,
  CHEV_LEFT_SVG,
  CHEV_RIGHT_SVG,
  CHEV_SVG,
  COPY_SVG,
  CROSS_SVG,
  EDIT_SVG,
  ERR_SVG,
  FILE_SVG,
  FOLDER_SVG,
  GLOBE_SVG,
  IMAGE_SVG,
  PLUS_SVG,
  REFRESH_SVG,
  SEARCH_SVG,
  SEND_SVG,
  SHIELD_SVG,
  SPARK_SVG,
  SPINNER_SVG,
  STOP_SVG,
  SUBAGENT_SVG,
  TERMINAL_SVG,
  TODO_SVG,
  WARN_SVG,
} from '../icons.js';
import { getCachedLocalImage } from '../media.js';
import { getEffortChoices } from '../model-efforts.js';
import {
  SANDBOX_MODES,
  type AppState,
  type ApprovalPolicy,
  type BrowserTabSnapshot,
  type CachedRunDetail,
  type ComposerImageAttachment,
  type HistoryRecord,
  type PendingApproval,
  type QueuedFollowup,
  type SessionTreeNode,
  type SessionTurnNode,
  type StreamEvent,
  type StreamImageRef,
  type WorkedBlock,
} from '../types.js';
import { findLiveBrowserSession, isBlankBrowserUrl, renderLiveBrowserViewportHtml } from './browser-pane.js';
import {
  computeVisibleReasoningWindow,
  formatHiddenCharsLabel,
  parseReasoningTextFast,
  snippetFromReasoningFast,
  splitReasoningSegments,
} from '../reasoning-segments.js';
import { resolveConversationDisplay } from './run-tree.js';
import { collectReadyModelSlots, type TreeSlotOption } from './responsibilities.js';
import { collectModelOptions } from './status-strip.js';

const LIFECYCLE_RAW_TYPES = new Set(['thread.started', 'turn.started', 'turn.completed']);

const STEER_ARROW_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M4 12L12 4M6 4h6v6"/>'
  + '</svg>';

function isLifecycleNoiseEvent(ev: StreamEvent): boolean {
  if (ev.kind !== 'status') return false;
  const rt = String(ev.raw_type || '').toLowerCase();
  if (LIFECYCLE_RAW_TYPES.has(rt)) return true;
  const title = String(ev.title || '').toLowerCase();
  return title === 'session started' || title === 'turn started' || title === 'turn completed';
}

export function findSelectedSession(state: AppState): SessionTreeNode | undefined {
  if (!state.selectedRunId) return undefined;
  return state.sessions.find((s) =>
    s.latest_run_id === state.selectedRunId || (s.runs || []).some((r) => r.run_id === state.selectedRunId)
  );
}

export function findSelectedTurn(state: AppState): SessionTurnNode | undefined {
  for (const s of state.sessions) {
    for (const r of s.runs || []) {
      if (r.run_id === state.selectedRunId) return r;
    }
  }
  return undefined;
}

export function turnToHistoryFallback(turn: SessionTurnNode): HistoryRecord {
  return {
    schema_version: 1,
    event: turn.status === 'running' ? 'run.started' : 'run.finished',
    run_id: turn.run_id,
    timestamp: turn.timestamp,
    finished_at: turn.finished_at,
    duration_ms: turn.duration_ms,
    status: turn.status,
    source: turn.source,
    backend: turn.backend,
    gateway_id: turn.gateway_id,
    protocol: turn.protocol,
    responsibility_id: turn.responsibility_id,
    title: turn.title,
    prompt_preview: turn.prompt_preview,
    cd: turn.cd || '',
    conversation_id: turn.conversation_id || '',
    session_id: turn.session_id,
    parent_session_id: turn.parent_session_id,
    is_continuation: turn.is_continuation,
    mode: turn.mode,
    model: turn.model,
    reasoning_effort: turn.reasoning_effort,
    sandbox: turn.sandbox,
    changed_files: turn.changed_files,
    changed_files_count: turn.changed_files_count,
    summary: turn.summary || turn.summary_preview || '',
    error: turn.error,
    events_file: turn.events_file,
    usage: turn.usage ?? null,
  };
}

function getTurnRecord(turn: SessionTurnNode, detail?: CachedRunDetail): HistoryRecord {
  const cached = detail?.run;
  if (!cached || (cached.status === 'running' && turn.status !== 'running')) return turnToHistoryFallback(turn);
  return cached;
}

export function getSelectedRunRecord(state: AppState): HistoryRecord | undefined {
  const turnFallback = findSelectedTurn(state);
  const cached = state.selectedRunId ? state.detailCache.get(state.selectedRunId) : undefined;
  return turnFallback ? getTurnRecord(turnFallback, cached) : cached?.run;
}

export function getReviewRunRecord(state: AppState): HistoryRecord | undefined {
  const latest = getSelectedRunRecord(state);
  if (!latest) return undefined;
  const latestCount = latest.changed_files_count || (latest.changed_files?.length ?? 0);
  if (latestCount > 0) return latest;
  const sess = findSelectedSession(state);
  if (sess && sess.runs.length > 1) {
    for (let i = sess.runs.length - 1; i >= 0; i -= 1) {
      const turn = sess.runs[i];
      const count = turn.changed_files_count || (turn.changed_files?.length ?? 0);
      if (count > 0) {
        return state.detailCache.get(turn.run_id)?.run ?? turnToHistoryFallback(turn);
      }
    }
  }
  return latest;
}

interface MergedCommandEvent {
  type: 'command';
  seq: number;
  title: string;
  command: string;
  tool?: string;
  text: string;
  exit_code: number | null;
  duration_ms: number;
  images: StreamImageRef[];
  agent_id?: string;
  parent_agent_id?: string;
  agent_title?: string;
  browser_session_id?: string;
}

type BlockDisplayItem =
  | MergedCommandEvent
  | { type: 'event'; event: StreamEvent };

type ToolCategory = 'read' | 'image' | 'search' | 'edit' | 'cmd' | 'browser' | 'subagent' | 'tool';

const SUBAGENT_TOOL_NAMES = new Set([
  'subagent',
  'subagent_fork',
  'wait_agent',
  'spawn_agent',
  'close_agent',
  'send_input',
  'resume_agent',
  'wait',
]);

interface DescribedTool {
  category: ToolCategory;
  badge: string;
  label: string;
  copyText: string;
}

const KNOWN_CLIENT_DSH_VISION_MODELS = new Set([
  'deepseek-v4.1-flash',
  'glm-5.3-flash',
  'kimi-k3-1',
  'minimax-m4',
  'kimi-k3.1-pro',
  'step-5',
]);

function dedupStreamImages(lists: Array<readonly StreamImageRef[] | undefined>): StreamImageRef[] {
  const seen = new Set<string>();
  const out: StreamImageRef[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const img of list) {
      if (!img || typeof img.path !== 'string') continue;
      const p = img.path.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push({ ...img, path: p });
    }
  }
  return out;
}

function formatImageMetaBadge(img: StreamImageRef): string {
  const parts: string[] = [];
  if (img.width && img.height) parts.push(`${img.width}×${img.height}`);
  if (img.bytes && img.bytes > 0) {
    parts.push(img.bytes >= 1024 * 1024 ? `${(img.bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(img.bytes / 1024))} KB`);
  }
  return parts.join(' · ');
}

function renderMediaThumbHtml(runId: string, img: StreamImageRef, group: string, t: Translator): string {
  const rawPath = String(img.path || '').trim();
  const alt = img.name || shortenFilePath(rawPath) || 'image';
  const meta = formatImageMetaBadge(img);
  const metaTitle = meta ? `${alt} (${meta})` : alt;

  const isInlineSrc = /^https?:\/\//i.test(rawPath) || /^data:image\//i.test(rawPath);
  if (isInlineSrc) {
    return [
      `<div class="media-thumb" title="${esc(metaTitle)}">`,
      `  <img class="media-thumb-img" src="${esc(rawPath)}" alt="${esc(alt)}" loading="lazy" referrerpolicy="no-referrer" data-action="open-lightbox" data-img-src="${esc(rawPath)}" data-img-alt="${esc(alt)}" data-img-path="${esc(rawPath)}" data-img-meta="${esc(meta)}" data-img-group="${esc(group)}">`,
      meta ? `  <span class="media-thumb-meta">${esc(meta)}</span>` : '',
      '</div>',
    ].filter(Boolean).join('');
  }

  const cached = getCachedLocalImage(runId, rawPath);
  if (cached?.status === 'loaded' && cached.dataUrl) {
    return [
      `<div class="media-thumb is-loaded" title="${esc(metaTitle)}">`,
      `  <img class="media-thumb-img" src="${esc(cached.dataUrl)}" alt="${esc(alt)}" loading="lazy" data-action="open-lightbox" data-img-src="${esc(cached.dataUrl)}" data-img-alt="${esc(alt)}" data-img-path="${esc(cached.path || rawPath)}" data-img-meta="${esc(meta)}" data-img-group="${esc(group)}">`,
      meta ? `  <span class="media-thumb-meta">${esc(meta)}</span>` : '',
      '</div>',
    ].filter(Boolean).join('');
  }
  if (cached?.status === 'cleaned') {
    return [
      `<div class="media-thumb is-cleaned" title="${esc(t('imageCleaned'))}" data-img-state="cleaned" data-testid="media-thumb-cleaned">`,
      `  <span class="media-img-cleaned">${esc(t('imageCleaned'))}</span>`,
      '</div>',
    ].join('');
  }
  if (cached?.status === 'error') {
    return [
      `<div class="media-thumb is-error" title="${esc(rawPath)}" data-img-state="error">`,
      `  <span class="media-img-err">${esc(alt)}</span>`,
      '</div>',
    ].join('');
  }

  return [
    `<div class="media-thumb is-local" title="${esc(metaTitle)}" data-run-id="${esc(runId)}" data-local-img-src="${esc(rawPath)}" data-img-alt="${esc(alt)}" data-img-variant="thumb" data-img-group="${esc(group)}" data-img-err-label="${esc(t('imageLoadFailed'))}" data-img-cleaned-label="${esc(t('imageCleaned'))}">`,
    `  <span class="media-thumb-skel">${IMAGE_SVG}<span class="ellipsis">${esc(alt)}</span></span>`,
    meta ? `  <span class="media-thumb-meta">${esc(meta)}</span>` : '',
    '</div>',
  ].filter(Boolean).join('');
}

function isDshVisionModel(state: AppState, gatewayId: string, model: string): boolean {
  const slug = model.trim().toLowerCase();
  if (!slug) return true;
  if (KNOWN_CLIENT_DSH_VISION_MODELS.has(slug)) return true;
  const gwMap = state.enginesOverview?.dsh_image_models;
  if (gwMap) {
    if (gatewayId && Array.isArray(gwMap[gatewayId]) && gwMap[gatewayId].some((m) => m.toLowerCase() === slug)) {
      return true;
    }
    for (const list of Object.values(gwMap)) {
      if (Array.isArray(list) && list.some((m) => m.toLowerCase() === slug)) return true;
    }
    return false;
  }
  return true;
}

function renderComposerAttachmentsHtml(images: readonly ComposerImageAttachment[] | undefined, composer: 'direct' | 'followup', t: Translator): string {
  if (!images || images.length === 0) return '';
  const group = `composer:${composer}`;
  const cards = images.map((img) => {
    const statusCls = img.error ? ' is-err' : (img.uploading ? ' is-uploading' : '');
    const title = img.error ? `${img.name}: ${img.error}` : img.name;
    return [
      `<div class="composer-att-item${statusCls}" title="${esc(title)}" data-testid="composer-att-${esc(img.id)}">`,
      img.previewUrl
        ? `  <img class="composer-att-img" src="${esc(img.previewUrl)}" alt="${esc(img.name)}" data-action="open-lightbox" data-img-src="${esc(img.previewUrl)}" data-img-alt="${esc(img.name)}" data-img-path="${esc(img.path || img.name)}" data-img-group="${esc(group)}">`
        : `  <span class="composer-att-ph">${IMAGE_SVG}</span>`,
      img.uploading ? `  <span class="composer-att-badge" aria-label="${esc(t('imageUploading'))}"><span class="spin" aria-hidden="true"></span></span>` : '',
      img.error ? `  <span class="composer-att-badge is-err" title="${esc(img.error)}">!</span>` : '',
      `  <button type="button" class="composer-att-del" data-action="remove-composer-image" data-composer="${composer}" data-img-id="${esc(img.id)}" aria-label="${esc(t('removeImage'))}" title="${esc(t('removeImage'))}">${CROSS_SVG}</button>`,
      '</div>',
    ].filter(Boolean).join('');
  }).join('');
  return `<div class="composer-attachments" data-testid="${composer}-attachments">${cards}</div>`;
}

function isDraft(ev: StreamEvent): boolean {
  return ev.raw_type === 'item.updated' && ev.title === 'Drafting response';
}

function isReasoning(ev: StreamEvent): boolean {
  return ev.kind === 'reasoning' || ev.title === 'Reasoning';
}

// History emits cumulative snapshots (and Draft updates may interleave before completion).
// Fold streaming updates to their finalized event and collapse consecutive identical reasoning items.
function* mergeReasoning(events: StreamEvent[]): Generator<StreamEvent> {
  let prevReasoning: StreamEvent | null = null;
  for (let i = 0; i < events.length; i++) {
    let ev = events[i];
    if (isReasoning(ev)) {
      const heldDrafts: StreamEvent[] = [];
      let j = i;
      while (ev.raw_type === 'item.updated') {
        let k = j + 1;
        while (k < events.length && isDraft(events[k])) k++;
        const next = events[k];
        if (!next || !isReasoning(next) || next.phase_id !== ev.phase_id) break;
        for (let d = j + 1; d < k; d++) heldDrafts.push(events[d]);
        ev = { ...next, seq: ev.seq, text: next.text || ev.text };
        j = k;
      }
      i = j;
      if (prevReasoning && prevReasoning.phase_id === ev.phase_id && (prevReasoning.text || '').trim() === (ev.text || '').trim()) {
        for (const d of heldDrafts) yield d;
        continue;
      }
      prevReasoning = ev;
      yield ev;
      for (const d of heldDrafts) yield d;
      continue;
    }
    if (!isDraft(ev)) prevReasoning = null;
    yield ev;
  }
}

function detailsAttrs(key: string, state: AppState, defaultOpen: boolean): string {
  const open = (defaultOpen || state.openKeys.has(key)) && !state.closedKeys.has(key);
  return `data-key="${esc(key)}"${open ? ' open data-rendered-open' : ''}`;
}

function cmdDetailsAttrs(key: string, state: AppState): string {
  const open = state.openKeys.has(key) && !state.closedKeys.has(key);
  return `data-key="${esc(key)}"${open ? ' open data-rendered-open' : ''}`;
}

const THINKING_DOTS_HTML = '<span class="thinking-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>';

function stripTrailingDots(text: string): string {
  return String(text || '').replace(/[.。…]+$/u, '').trimEnd();
}

const STREAM_PLAIN_TEXT_THRESHOLD = 4096;

function renderReasoning(
  runId: string,
  ev: StreamEvent,
  state: AppState,
  t: Translator,
  isRunning: boolean,
  duration = '',
  isLatest = true,
  isActiveThought = false,
): ReconcileItem {
  const key = `reason:${runId}:${ev.seq}`;
  const fullRawText = String(ev.text || '').trim();
  const isStreaming = ev.raw_type === 'item.updated' && isRunning;
  const smoothedLen = isStreaming ? state.streamDisplayLengths?.get(key) : undefined;
  const rawText = smoothedLen !== undefined && smoothedLen < fullRawText.length
    ? fullRawText.slice(0, smoothedLen)
    : fullRawText;
  const parsed = parseReasoningTextFast(rawText);
  const showSheen = isStreaming || (isRunning && isActiveThought);
  const sig = `${ev.seq}:${isStreaming ? 1 : 0}:${showSheen ? 1 : 0}:${state.lang}:${duration}:${rawText.length}:${rawText.slice(0, 64)}:${rawText.slice(-64)}`;
  if (parsed.mode === 'milestones') {
    const rows = parsed.titles.map((title, idx) => {
      const clean = stripTrailingDots(title);
      const activeRow = showSheen && idx === parsed.titles.length - 1;
      const textHtml = activeRow
        ? `<span class="work-thought-text"><span class="shimmer-text">${esc(clean)}</span>${THINKING_DOTS_HTML}</span>`
        : `<span class="work-thought-text">${esc(clean)}.</span>`;
      return `  <div class="work-thought-row">${textHtml}${idx === 0 ? duration : ''}</div>`;
    }).join('\n');
    const html = [
      `<div class="work-thought reasoning-block${showSheen ? ' is-streaming' : ''}" data-item-key="${ev.seq}" data-testid="reasoning-block">`,
      rows,
      '</div>',
    ].join('\n');
    return { key, sig: `${sig}:m`, html };
  }
  const summaryLabel = parsed.heading || (isStreaming ? t('thinkingStreaming') : snippetFromReasoningFast(parsed.body) || t('thinkingLabel'));
  const cleanSummary = stripTrailingDots(summaryLabel);
  const titleHtml = showSheen
    ? `<span class="work-sub-title"><span class="shimmer-text">${esc(cleanSummary)}</span>${THINKING_DOTS_HTML}</span>`
    : `<span class="work-sub-title">${esc(cleanSummary)}.</span>`;
  const autoOpen = isRunning && isLatest;
  const isOpen = (autoOpen || state.openKeys.has(key)) && !state.closedKeys.has(key);
  const requestedCount = state.reasoningVisibleCounts?.get(key);
  const isUnfollowed = isStreaming && Boolean(state.reasoningUnfollowedKeys?.has(key));

  let bodyHtml = '';
  let followBarHtml = '';
  let windowSig = '';

  if (isOpen && parsed.body) {
    const segments = splitReasoningSegments(parsed.body, key);
    const win = computeVisibleReasoningWindow(segments, requestedCount);
    const scrollCls = isRunning
      ? ' is-live-scroll'
      : (win.hiddenCount > 0 || parsed.body.length > STREAM_PLAIN_TEXT_THRESHOLD ? ' is-bounded-scroll' : '');
    const segChunks: string[] = [];

    if (win.hiddenCount > 0) {
      const charsLabel = formatHiddenCharsLabel(win.hiddenChars);
      segChunks.push([
        `    <div class="reasoning-lazy-bar" data-seg-key="__lazy__" data-seg-sig="lazy:${win.hiddenCount}:${win.hiddenChars}:${state.lang}" data-testid="reasoning-lazy-bar">`,
        `      <button type="button" class="reasoning-lazy-btn" data-action="load-more-reasoning" data-reason-key="${esc(key)}" data-testid="reasoning-load-more-btn">${esc(t('reasoningLoadEarlier', win.hiddenCount, charsLabel))}</button>`,
        `      <button type="button" class="reasoning-lazy-btn is-all" data-action="load-all-reasoning" data-reason-key="${esc(key)}" data-testid="reasoning-load-all-btn">${esc(t('reasoningLoadAll'))}</button>`,
        '    </div>',
      ].join('\n'));
    }

    for (let i = win.startIndex; i < segments.length; i += 1) {
      const seg = segments[i];
      const isActiveTail = isStreaming && i === segments.length - 1;
      if (isActiveTail) {
        segChunks.push(
          `    <div class="reasoning-seg is-live-tail" data-seg-key="${seg.id}" data-seg-sig="tail:${seg.text.length}:${seg.hash}"><p class="reasoning-plain">${esc(seg.text)}</p></div>`,
        );
      } else {
        segChunks.push(
          `    <div class="reasoning-seg" data-seg-key="${seg.id}" data-seg-sig="md:${seg.text.length}:${seg.hash}:${state.lang}">${formatMessageMarkdownHtml(seg.text, t('copyCmd'))}</div>`,
        );
      }
    }

    bodyHtml = [
      `  <div class="work-sub-body md-body${scrollCls}" data-reason-key="${esc(key)}" data-reason-streaming="${isStreaming ? '1' : '0'}" data-reason-total-segs="${win.totalCount}" data-reason-hidden-segs="${win.hiddenCount}">`,
      ...segChunks,
      '  </div>',
    ].join('\n');

    if (isUnfollowed) {
      followBarHtml = `  <div class="reasoning-follow-bar"><button type="button" class="reasoning-follow-btn" data-action="follow-reasoning" data-reason-key="${esc(key)}" data-testid="reasoning-follow-btn">${CHEV_DOWN_SVG}<span>${esc(t('reasoningFollowLatest'))}</span></button></div>`;
    }

    windowSig = `:${win.startIndex}:${win.hiddenCount}:${win.totalCount}:${isUnfollowed ? 1 : 0}:${requestedCount ?? ''}`;
  }

  const html = [
    `<details class="work-sub reasoning-block${isStreaming ? ' is-streaming' : ''}" data-item-key="${ev.seq}" ${detailsAttrs(key, state, autoOpen)} data-testid="reasoning-block">`,
    `  <summary class="work-sub-summary">${CHEV_SVG}${titleHtml}${duration}</summary>`,
    bodyHtml,
    followBarHtml,
    '</details>',
  ].filter(Boolean).join('\n');
  return {
    key,
    sig: `${sig}:${autoOpen ? 1 : 0}:${isOpen ? 1 : 0}:${state.openKeys.has(key) ? 1 : 0}:${state.closedKeys.has(key) ? 1 : 0}${windowSig}`,
    html,
  };
}

function unwrapOuterQuotes(text: string): string {
  let out = text.trim();
  if (out.length >= 4 && out.startsWith('""') && out.endsWith('""')) {
    return out.slice(2, -2).trim();
  }
  if (
    out.length >= 2
    && ((out.startsWith("'") && out.endsWith("'") && !out.slice(1, -1).includes("'"))
      || (out.startsWith('"') && out.endsWith('"') && !out.slice(1, -1).includes('"')))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out;
}

function formatCommandLabel(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let inner = trimmed;
  for (let i = 0; i < 3; i += 1) {
    const before = inner;
    const psMatch = /^(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|(?:[^\s/\\]*[/\\])*(?:powershell|pwsh)(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-Command\s+([\s\S]+)$/i.exec(inner);
    if (psMatch) {
      inner = unwrapOuterQuotes(psMatch[1]);
      continue;
    }
    const cmdMatch = /^(?:"[^"]*cmd(?:\.exe)?"|(?:[^\s/\\]*[/\\])*cmd(?:\.exe)?)\s+(?:\/(?:d|q|s|a|u|v:(?:on|off)|e:(?:on|off))\s+)*\/[ck]\s+([\s\S]+)$/i.exec(inner);
    if (cmdMatch) {
      inner = unwrapOuterQuotes(cmdMatch[1]);
      continue;
    }
    const shMatch = /^(?:"[^"]*(?:bash|sh|zsh)"|(?:[^\s/\\]*[/\\])*(?:bash|sh|zsh))\s+-(?:l?c)\s+([\s\S]+)$/i.exec(inner);
    if (shMatch) {
      inner = unwrapOuterQuotes(shMatch[1]);
      continue;
    }
    inner = unwrapOuterQuotes(inner);
    if (inner === before) break;
  }
  return (inner || trimmed).replace(/\s+/g, ' ');
}

function shortenToolPath(raw: string): string {
  const cleaned = String(raw || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : cleaned;
}

function parseLegacyToolJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function pickStr(obj: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!obj) return '';
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function describeToolEvent(command: string, title: string, t: Translator, tool = ''): DescribedTool {
  const raw = String(command || '').trim();
  const ttl = String(title || '').trim();
  const ttlLower = ttl.toLowerCase();
  const toolLower = String(tool || '').trim().toLowerCase();
  const jsonObj = parseLegacyToolJson(raw);
  const leadingCmdToken = raw.toLowerCase().split(/\s+/, 1)[0] || '';
  const jsonToolName = jsonObj
    ? ['tool', 'tool_name', 'name', 'command', 'action']
        .map((key) => {
          const value = jsonObj[key];
          return typeof value === 'string' ? (value.trim().toLowerCase().split(/\s+/, 1)[0] || '') : '';
        })
        .find((name) => SUBAGENT_TOOL_NAMES.has(name)) || ''
    : '';
  const subagentToolName = [ttlLower, toolLower, leadingCmdToken, jsonToolName]
    .find((name) => SUBAGENT_TOOL_NAMES.has(name)) || '';

  const badgeFor = (category: ToolCategory): string => {
    if (category === 'browser') return t('toolCatBrowser');
    if (category === 'read') return t('toolCatRead');
    if (category === 'search') return t('toolCatSearch');
    if (category === 'edit') return t('toolCatEdit');
    if (category === 'cmd') return t('toolCatCmd');
    return t('toolCatTool');
  };

  if (jsonObj) {
    if (subagentToolName) {
      const arg = pickStr(jsonObj, ['agent', 'agent_id', 'name', 'description', 'prompt', 'task', 'command', 'message', 'input']);
      const lbl = arg ? `${subagentToolName} ${arg.slice(0, 100)}` : subagentToolName;
      return { category: 'subagent', badge: badgeFor('tool'), label: lbl, copyText: lbl };
    }
    if (ttlLower === 'pwsh' || ttlLower === 'bash' || ttlLower === 'terminal_send') {
      const cmd = pickStr(jsonObj, ['command', 'cmd', 'script', 'input']) || ttl;
      const clean = formatCommandLabel(cmd);
      return { category: 'cmd', badge: badgeFor('cmd'), label: clean, copyText: cmd };
    }
    if (ttlLower === 'read_image' || ttlLower === 'view_image' || ttlLower === 'generated image' || ttlLower === 'image_generation') {
      const p = shortenToolPath(pickStr(jsonObj, ['file_path', 'path', 'saved_path', 'file', 'target_file']));
      const lbl = p ? `${ttlLower} ${p}` : ttl || 'image';
      return { category: 'image', badge: badgeFor('read'), label: lbl, copyText: lbl };
    }
    if (ttlLower === 'read') {
      const p = shortenToolPath(pickStr(jsonObj, ['file_path', 'path', 'file', 'target_file']));
      const lbl = p ? `read ${p}` : 'read';
      return { category: 'read', badge: badgeFor('read'), label: lbl, copyText: lbl };
    }
    if (ttlLower === 'write' || ttlLower === 'edit' || ttlLower === 'str_replace_editor' || ttlLower === 'apply_patch') {
      const p = shortenToolPath(pickStr(jsonObj, ['file_path', 'path', 'file', 'target_file']));
      const lbl = p ? `${ttlLower} ${p}` : ttlLower;
      return { category: 'edit', badge: badgeFor('edit'), label: lbl, copyText: lbl };
    }
    if (ttlLower === 'glob' || ttlLower === 'grep') {
      const pat = pickStr(jsonObj, ['pattern', 'query', 'regex']) || '*';
      const dir = shortenToolPath(pickStr(jsonObj, ['path', 'dir', 'cwd']));
      const lbl = `${ttlLower} ${pat}${dir ? ` in ${dir}` : ''}`;
      return { category: 'search', badge: badgeFor('search'), label: lbl, copyText: lbl };
    }
    if (ttlLower === 'working_directory') {
      return { category: 'tool', badge: badgeFor('tool'), label: 'working_directory', copyText: 'working_directory' };
    }
    const arg = pickStr(jsonObj, ['command', 'query', 'url', 'pattern', 'file_path', 'path', 'description', 'name']);
    const lbl = arg ? `${ttl || 'tool'} ${arg.slice(0, 100)}` : (ttl || 'tool');
    return { category: 'tool', badge: badgeFor('tool'), label: lbl, copyText: lbl };
  }

  const lowerCmd = raw.toLowerCase();
  if (subagentToolName) {
    const lbl = raw || ttl || subagentToolName;
    return { category: 'subagent', badge: badgeFor('tool'), label: lbl, copyText: lbl };
  }
  if (ttlLower === 'read image' || ttlLower === 'generated image' || /^(?:read_image|view_image|image_generation)\b/.test(lowerCmd)) {
    return { category: 'image', badge: badgeFor('read'), label: raw || ttl || 'image', copyText: raw || ttl || 'image' };
  }
  if (
    /^mcp__chrome__/i.test(toolLower)
    || /^mcp__chrome__/i.test(raw)
    || /^mcp__chrome__/i.test(ttl)
    || /^(?:browse\b|screenshot\b|snapshot page\b|browser\s*·)/i.test(raw)
    || /^(?:browser\b|browse\b|screenshot\b|snapshot page\b)/i.test(ttl)
  ) {
    const lbl = raw || ttl || tool || t('toolCatBrowser');
    return { category: 'browser', badge: badgeFor('browser'), label: lbl, copyText: lbl };
  }
  if (ttlLower === 'read' || /^read\b/.test(lowerCmd)) {
    return { category: 'read', badge: badgeFor('read'), label: raw || 'read', copyText: raw || 'read' };
  }
  if (ttlLower === 'search' || /^(?:glob|grep)\b/.test(lowerCmd)) {
    return { category: 'search', badge: badgeFor('search'), label: raw || ttlLower, copyText: raw || ttlLower };
  }
  if (ttlLower === 'write' || ttlLower === 'edit' || /^(?:write|edit|apply_patch)\b/.test(lowerCmd)) {
    return { category: 'edit', badge: badgeFor('edit'), label: raw || ttlLower, copyText: raw || ttlLower };
  }
  if (ttlLower === 'workspace' || lowerCmd === 'working_directory') {
    return { category: 'tool', badge: badgeFor('tool'), label: raw || 'working_directory', copyText: raw || 'working_directory' };
  }
  if (ttlLower === 'command' || ttlLower === 'pwsh' || ttlLower === 'bash' || ttlLower === 'tool' || ttlLower === 'tool output') {
    const clean = formatCommandLabel(raw);
    return { category: 'cmd', badge: badgeFor('cmd'), label: clean || raw || ttl, copyText: raw || clean };
  }
  return { category: 'tool', badge: badgeFor('tool'), label: formatCommandLabel(raw) || ttl || 'Tool', copyText: raw || ttl };
}

function mergeBlockEvents(events: StreamEvent[]): BlockDisplayItem[] {
  const meaningful = [...mergeReasoning(events)].filter((ev) => !isLifecycleNoiseEvent(ev) && !isDraft(ev));

  const out: BlockDisplayItem[] = [];
  const pendingByCmd = new Map<string, MergedCommandEvent[]>();
  const pendingAll: MergedCommandEvent[] = [];

  const enqueuePending = (entry: MergedCommandEvent) => {
    if (entry.exit_code !== null) return;
    pendingAll.push(entry);
    if (!entry.command) return;
    let q = pendingByCmd.get(entry.command);
    if (!q) {
      q = [];
      pendingByCmd.set(entry.command, q);
    }
    q.push(entry);
  };

  const takePending = (cmdStr: string): MergedCommandEvent | undefined => {
    if (cmdStr) {
      const q = pendingByCmd.get(cmdStr);
      if (q && q.length > 0) {
        const match = q.shift()!;
        const idx = pendingAll.indexOf(match);
        if (idx >= 0) pendingAll.splice(idx, 1);
        return match;
      }
      return pendingAll.shift();
    }
    const match = pendingAll.shift();
    if (match && match.command) {
      const q = pendingByCmd.get(match.command);
      if (q) {
        const idx = q.indexOf(match);
        if (idx >= 0) q.splice(idx, 1);
      }
    }
    return match;
  };

  for (const ev of meaningful) {
    if (ev.kind === 'command') {
      const entry: MergedCommandEvent = {
        type: 'command',
        seq: ev.seq,
        title: String(ev.title || '').trim(),
        command: String(ev.command || ev.title || '').trim(),
        tool: typeof ev.tool === 'string' ? ev.tool : undefined,
        text: String(ev.text || ''),
        exit_code: typeof ev.exit_code === 'number' ? ev.exit_code : null,
        duration_ms: typeof ev.duration_ms === 'number' ? ev.duration_ms : 0,
        images: dedupStreamImages([ev.images]),
        ...(ev.agent_id ? { agent_id: ev.agent_id } : {}),
        ...(ev.parent_agent_id ? { parent_agent_id: ev.parent_agent_id } : {}),
        ...(ev.agent_title ? { agent_title: ev.agent_title } : {}),
        ...(ev.browser_session_id ? { browser_session_id: ev.browser_session_id } : {}),
      };
      out.push(entry);
      enqueuePending(entry);
      continue;
    }

    if (ev.kind === 'command_output') {
      const cmdStr = String(ev.command || '').trim();
      const target = takePending(cmdStr);
      if (target) {
        if (!target.title && ev.title) target.title = String(ev.title).trim();
        if (!target.tool && typeof ev.tool === 'string') target.tool = ev.tool;
        if (ev.text) target.text = String(ev.text);
        if (typeof ev.exit_code === 'number') target.exit_code = ev.exit_code;
        if (typeof ev.duration_ms === 'number' && ev.duration_ms > 0) target.duration_ms = ev.duration_ms;
        if (!target.agent_id && ev.agent_id) target.agent_id = ev.agent_id;
        if (!target.parent_agent_id && ev.parent_agent_id) target.parent_agent_id = ev.parent_agent_id;
        if (!target.agent_title && ev.agent_title) target.agent_title = ev.agent_title;
        if (!target.browser_session_id && ev.browser_session_id) target.browser_session_id = ev.browser_session_id;
        if (Array.isArray(ev.images) && ev.images.length > 0) {
          target.images = dedupStreamImages([target.images, ev.images]);
        }
        if (target.exit_code === null) enqueuePending(target);
      } else {
        out.push({
          type: 'command',
          seq: ev.seq,
          title: String(ev.title || '').trim(),
          command: String(ev.command || ev.title || '').trim(),
          tool: typeof ev.tool === 'string' ? ev.tool : undefined,
          text: String(ev.text || ''),
          exit_code: typeof ev.exit_code === 'number' ? ev.exit_code : null,
          duration_ms: typeof ev.duration_ms === 'number' ? ev.duration_ms : 0,
          images: dedupStreamImages([ev.images]),
          ...(ev.agent_id ? { agent_id: ev.agent_id } : {}),
          ...(ev.parent_agent_id ? { parent_agent_id: ev.parent_agent_id } : {}),
          ...(ev.agent_title ? { agent_title: ev.agent_title } : {}),
          ...(ev.browser_session_id ? { browser_session_id: ev.browser_session_id } : {}),
        });
      }
      continue;
    }

    out.push({ type: 'event', event: ev });
  }
  return out;
}

function renderTodoListHtml(seq: number, rawText: string, title: string): string {
  const lines = String(rawText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = lines.map((line) => {
    const m = /^\[(x| )\]\s+(.+)$/i.exec(line);
    if (!m) {
      return `<li class="todo-item"><span>${formatInlineCodeHtml(line)}</span></li>`;
    }
    const done = m[1].toLowerCase() === 'x';
    return [
      `<li class="todo-item${done ? ' is-done' : ''}">`,
      `  <span class="todo-box" aria-hidden="true">${done ? CHECK_SVG : ''}</span>`,
      `  <span>${formatInlineCodeHtml(m[2])}</span>`,
      '</li>',
    ].join('');
  }).join('');
  return [
    `<div class="work-step work-plan" data-item-key="${seq}">`,
    `  <div class="work-step-head"><span class="step-label-ico">${TODO_SVG}<span>${esc(title)}</span></span></div>`,
    `  <ul class="todo-list">${items}</ul>`,
    '</div>',
  ].join('\n');
}

function shortenFilePath(raw: string): string {
  const cleaned = String(raw || '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/').filter(Boolean);
  return parts.length > 3 ? parts.slice(-3).join('/') : cleaned;
}

function parseEditedFileLine(line: string): { action: string; tag: string; cls: string; shortPath: string; fullPath: string } {
  const parts = line.split(/\s+/, 2);
  const rawAction = parts.length === 2 ? parts[0].trim() : '';
  const fullPath = parts.length === 2 ? parts[1].trim() : line.trim();
  const actLower = rawAction.toLowerCase();
  let tag = rawAction ? rawAction.slice(0, 1).toUpperCase() : 'M';
  let cls = 'is-edit';
  if (actLower === 'add' || actLower === 'added' || actLower === 'create' || actLower === 'created' || actLower === 'new') {
    tag = '+';
    cls = 'is-add';
  } else if (actLower === 'delete' || actLower === 'deleted' || actLower === 'remove' || actLower === 'removed' || actLower === 'del') {
    tag = '-';
    cls = 'is-del';
  } else if (actLower === 'update' || actLower === 'updated' || actLower === 'modify' || actLower === 'modified' || actLower === 'edit') {
    tag = 'M';
    cls = 'is-edit';
  }
  return { action: rawAction || 'update', tag, cls, shortPath: shortenFilePath(fullPath) || fullPath, fullPath };
}

function renderEditedFilesStepHtml(
  runId: string,
  seq: number,
  rawText: string,
  title: string,
  durHtml: string,
  state: AppState,
): string {
  const lines = String(rawText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const parsed = lines.map(parseEditedFileLine);
  const filesKey = `files:${runId}:${seq}`;
  const summaryLabel = parsed.length === 1
    ? `${esc(title)} · <code class="mono">${esc(parsed[0].shortPath)}</code>`
    : parsed.length > 1
      ? `${esc(title)} · ${parsed.length}`
      : esc(title);
  const items = parsed.map((item) => (
    `<div class="work-file-item" title="${esc(item.fullPath)}">`
    + `<span class="file-act-tag ${item.cls}" title="${esc(item.action)}">${esc(item.tag)}</span>`
    + `<code class="mono ellipsis">${esc(item.shortPath)}</code>`
    + '</div>'
  )).join('\n');
  return [
    `<details class="work-tool-group work-files-group" data-item-key="${seq}" data-testid="edited-files-group" ${detailsAttrs(filesKey, state, false)}>`,
    '  <summary class="work-tool-group-head">',
    `    <span class="work-tool-group-title">${CHEV_SVG}${EDIT_SVG}<span class="ellipsis">${summaryLabel}</span></span>`,
    durHtml ? `    <span class="work-cmd-meta">${durHtml}</span>` : '',
    '  </summary>',
    items ? `  <div class="work-tool-group-list">${items}</div>` : '',
    '</details>',
  ].filter(Boolean).join('\n');
}

function toolCategoryIcon(category: ToolCategory): string {
  if (category === 'read') return FILE_SVG;
  if (category === 'image') return IMAGE_SVG;
  if (category === 'browser') return GLOBE_SVG;
  if (category === 'search') return SEARCH_SVG;
  if (category === 'edit') return EDIT_SVG;
  if (category === 'cmd') return TERMINAL_SVG;
  if (category === 'subagent') return SUBAGENT_SVG;
  return SPARK_SVG;
}

function renderCompactToolItem(
  runId: string,
  item: MergedCommandEvent,
  state: AppState,
  t: Translator,
  isRunning: boolean,
): string {
  const cmdKey = `cmd:${runId}:${item.seq}`;
  const desc = describeToolEvent(item.command, item.title, t, item.tool);
  const exitCode = item.exit_code;
  const isToolActive = exitCode === null && isRunning;
  const toolIconHtml = isToolActive
    ? `<span class="tool-cat-ico is-${desc.category} is-spinning" title="${esc(t('toolRunning'))}" aria-label="${esc(t('toolRunning'))}">${SPINNER_SVG}</span>`
    : `<span class="tool-cat-ico is-${desc.category}" title="${esc(desc.badge)}" aria-label="${esc(desc.badge)}">${toolCategoryIcon(desc.category)}</span>`;
  const statusBadge = exitCode === 0
    ? `<span class="cmd-stat is-ok" data-testid="cmd-status" title="${esc(t('cmdSucceeded'))}" aria-label="${esc(t('cmdSucceeded'))}">${CHECK_SVG}</span>`
    : exitCode !== null
      ? `<span class="exit-pill is-err" data-testid="cmd-status">${esc(t('cmdFailed'))}</span>`
      : (isRunning ? `<span class="exit-pill is-run"><span class="tool-run-dot" aria-hidden="true"></span>${esc(t('toolRunning'))}</span>` : '');
  const durBadge = item.duration_ms > 0
    ? `<span class="dim num">${esc(fmtDuration(item.duration_ms, state.lang))}</span>`
    : '';
  const copyKey = `cmd:${runId}:${item.seq}`;
  const isCopied = state.copiedKey === copyKey;
  const copyBtn = desc.copyText
    ? `<button type="button" class="mini-copy-btn work-cmd-copy" data-copy-text="${esc(desc.copyText)}" data-copy-key="${esc(copyKey)}" data-copied="${isCopied}" title="${esc(t('copyCmd'))}" aria-label="${esc(t('copyCmd'))}">${COPY_SVG}</button>`
    : '';
  const toolImagesHtml = item.images.length > 0
    ? `  <div class="tool-image-strip" data-run-id="${esc(runId)}" data-img-group="tool:${esc(runId)}:${item.seq}" data-testid="tool-image-strip">${item.images.map((img) => renderMediaThumbHtml(runId, img, `tool:${runId}:${item.seq}`, t)).join('')}</div>`
    : '';
  const bodyHtml = item.text
    ? `  <pre class="cmd-output">${esc(item.text)}</pre>`
    : toolImagesHtml
      ? ''
      : `  <div class="cmd-output-empty dim">${esc(t('cmdNoOutput'))}</div>`;
  return [
    `<details class="work-cmd is-compact${exitCode !== null && exitCode !== 0 ? ' is-failed' : ''}${isToolActive ? ' is-active' : ''}" data-item-key="${item.seq}" data-testid="merged-command" ${cmdDetailsAttrs(cmdKey, state)}>`,
    '  <summary class="work-cmd-head">',
    `    <span class="work-cmd-title" title="${esc(desc.copyText || item.command)}"><span class="tool-ico-slot">${CHEV_SVG}${toolIconHtml}</span><code class="mono ellipsis${isToolActive ? ' shimmer-text' : ''}">${esc(desc.label)}</code></span>`,
    `    <span class="work-cmd-meta">${durBadge}${statusBadge}${copyBtn}</span>`,
    '  </summary>',
    bodyHtml,
    toolImagesHtml,
    '</details>',
  ].filter(Boolean).join('\n');
}

function renderToolGroup(
  runId: string,
  group: MergedCommandEvent[],
  state: AppState,
  t: Translator,
  isRunning: boolean,
  autoOpen = false,
): string {
  if (group.length === 1) {
    return renderCompactToolItem(runId, group[0], state, t, isRunning);
  }
  const groupKey = `tg:${runId}:${group[0].seq}`;
  const counts = new Map<string, number>();
  let totalDur = 0;
  let failedCount = 0;
  let doneCount = 0;
  let activeLabel = '';
  let allBrowser = group.length > 0;

  for (const item of group) {
    const desc = describeToolEvent(item.command, item.title, t, item.tool);
    if (desc.category !== 'browser') allBrowser = false;
    counts.set(desc.badge, (counts.get(desc.badge) ?? 0) + 1);
    if (item.duration_ms > 0) totalDur += item.duration_ms;
    if (item.exit_code !== null) {
      doneCount += 1;
      if (item.exit_code !== 0) failedCount += 1;
    } else if (!activeLabel) {
      activeLabel = desc.label;
    }
  }

  const breakdown = Array.from(counts.entries())
    .slice(0, 3)
    .map(([badge, count]) => `${badge} ×${count}`)
    .join(' · ');
  const isGroupActive = isRunning && doneCount < group.length && Boolean(activeLabel);
  const summaryText = isGroupActive
    ? t('toolGroupRunning', activeLabel, doneCount, group.length)
    : t('toolGroupSummary', group.length, breakdown);
  const durBadge = totalDur > 0
    ? `<span class="dim num">${esc(fmtDuration(totalDur, state.lang))}</span>`
    : '';
  const statusBadge = failedCount > 0
    ? `<span class="exit-pill is-err">${esc(t('toolGroupFailed', failedCount))}</span>`
    : isGroupActive
      ? `<span class="exit-pill is-run"><span class="tool-run-dot" aria-hidden="true"></span>${esc(t('toolRunning'))}</span>`
      : doneCount === group.length
        ? `<span class="cmd-stat is-ok" title="${esc(t('cmdSucceeded'))}" aria-label="${esc(t('cmdSucceeded'))}">${CHECK_SVG}</span>`
        : '';
  const groupIcon = allBrowser ? GLOBE_SVG : TERMINAL_SVG;
  const inner = group.map((item) => renderCompactToolItem(runId, item, state, t, isRunning)).join('\n');

  return [
    `<details class="work-tool-group" data-item-key="tg:${group[0].seq}" data-testid="tool-group" ${detailsAttrs(groupKey, state, autoOpen)}>`,
    '  <summary class="work-tool-group-head">',
    `    <span class="work-tool-group-title">${CHEV_SVG}${groupIcon}<span class="ellipsis${isGroupActive ? ' shimmer-text' : ''}">${esc(summaryText)}</span></span>`,
    `    <span class="work-cmd-meta">${durBadge}${statusBadge}</span>`,
    '  </summary>',
    `  <div class="work-tool-group-list">${inner}</div>`,
    '</details>',
  ].join('\n');
}

const BROWSER_REASON_KEYS = {
  file: 'browserApprovalReason_file',
  loopback: 'browserApprovalReason_loopback',
  private: 'browserApprovalReason_private',
  payment: 'browserApprovalReason_payment',
  data: 'browserApprovalReason_data',
  download: 'browserApprovalReason_download',
  other: 'browserApprovalReason_other',
} as const;

export function isBrowserApproval(ap: Pick<PendingApproval, 'tool_name'>): boolean {
  return ap.tool_name === 'browser_navigation' || ap.tool_name === 'browser_download';
}

export function browserApprovalLabel(ap: Pick<PendingApproval, 'reason_code'>, t: Translator): string {
  const code = ap.reason_code as keyof typeof BROWSER_REASON_KEYS | undefined;
  const key = code && Object.hasOwn(BROWSER_REASON_KEYS, code) ? BROWSER_REASON_KEYS[code] : 'browserApprovalReason_other';
  return t(key);
}

function approvalElapsedSec(ap: Pick<PendingApproval, 'created_at'>): number {
  const created = Date.parse(ap.created_at);
  return Number.isFinite(created) ? Math.max(0, Math.floor((Date.now() - created) / 1000)) : 0;
}

function renderBrowserApprovalStrip(ap: PendingApproval, state: AppState, t: Translator): string {
  const deciding = Boolean(state.approvalsDecidingIds?.has(ap.id));
  const waitedText = t('approvalWaited', approvalElapsedSec(ap));
  const label = browserApprovalLabel(ap, t);
  const actsHtml = deciding
    ? `<span class="browser-approval-deciding shimmer-text">${esc(t('browserApprovalDeciding'))}</span>`
    : [
        `<button type="button" class="btn-xs btn-primary" data-action="decide-approval" data-decision="allowed-once" data-run-id="${esc(ap.run_id)}" data-approval-id="${esc(ap.id)}" data-testid="approval-allow-${esc(ap.id)}">${esc(t('browserApprovalAllowOnce'))}</button>`,
        `<button type="button" class="quiet-btn" data-action="decide-approval" data-decision="rejected" data-run-id="${esc(ap.run_id)}" data-approval-id="${esc(ap.id)}" data-testid="approval-reject-${esc(ap.id)}">${esc(t('approvalReject'))}</button>`,
      ].join('');
  return [
    `<div class="browser-approval-strip" data-testid="browser-approval-strip-${esc(ap.id)}" data-approval-id="${esc(ap.id)}">`,
    `  <span class="browser-approval-ico" aria-hidden="true">${SHIELD_SVG}</span>`,
    '  <div class="browser-approval-body">',
    `    <div class="browser-approval-title"><span class="shimmer-text">${esc(label)}</span>${ap.command ? `<code class="inline-pill ellipsis" title="${esc(ap.command)}">${esc(ap.command)}</code>` : ''}</div>`,
    `    <div class="browser-approval-sub dim">${esc(t('browserApprovalHint'))} · <span class="num" data-approval-since="${esc(ap.created_at)}">${esc(waitedText)}</span></div>`,
    '  </div>',
    `  <div class="browser-approval-acts">${actsHtml}</div>`,
    '</div>',
  ].join('\n');
}

function renderTurnBrowserAnchorItem(
  turnRun: HistoryRecord,
  liveSession: BrowserTabSnapshot,
  state: AppState,
  t: Translator,
): ReconcileItem {
  const runId = turnRun.run_id;
  const isRunning = turnRun.status === 'running';
  const browserApprovals = isRunning && Array.isArray(state.pendingApprovals)
    ? state.pendingApprovals.filter((ap) => ap.run_id === runId && isBrowserApproval(ap))
    : [];
  const awaiting = browserApprovals.length > 0;
  const isSticky = isRunning || liveSession.mode !== 'agent' || awaiting;
  const cardKey = `bc:${runId}:${liveSession.session_id}`;
  const fullUrl = liveSession.url;
  const waitingForPage = isBlankBrowserUrl(fullUrl);
  const urlDisplay = waitingForPage ? t('browserWaitingPage') : fullUrl.replace(/^https?:\/\//i, '');
  const isCardActive = !awaiting && liveSession.mode === 'agent' && (isRunning || liveSession.loading);
  const isInteractiveOpen = liveSession.mode !== 'agent' || Boolean(state.browserInteractiveKeys?.has(cardKey));
  const vpCollapsed = Boolean(state.browserCardCollapsed?.has(cardKey));

  const statusHtml = awaiting
    ? `<span class="browser-status-await"><span class="await-dot" aria-hidden="true"></span><span class="shimmer-text">${esc(t('browserApprovalAwait'))}</span></span>`
    : liveSession.mode === 'paused_handoff'
      ? `<span class="browser-status-await"><span class="await-dot" aria-hidden="true"></span><span class="shimmer-text">${esc(t('browserHandoffShort'))}</span></span>`
      : liveSession.mode === 'human_takeover'
        ? `<span class="browser-status-live">${esc(t('browserTakeoverShort'))}</span>`
        : isCardActive
          ? `<span class="browser-status-live"><span class="tool-run-dot" aria-hidden="true"></span><span>${esc(t('browserActive'))}</span></span>`
          : '';

  const copyBtnHtml = !waitingForPage
    ? `<button type="button" class="mini-copy-btn browser-url-copy" data-copy-text="${esc(fullUrl)}" data-copy-key="url:${esc(cardKey)}" data-copied="${state.copiedKey === `url:${cardKey}`}" title="${esc(t('copyCmd'))}" aria-label="${esc(t('copyCmd'))}">${COPY_SVG}</button>`
    : '';

  const mediaActsHtml = [
    statusHtml,
    statusHtml ? '<span class="browser-acts-sep" aria-hidden="true"></span>' : '',
    `<button type="button" class="browser-mode-btn${isInteractiveOpen ? ' is-active' : ''}" data-action="toggle-browser-interactive" data-browser-card-key="${esc(cardKey)}" aria-pressed="${isInteractiveOpen}">${esc(isInteractiveOpen ? t('browserInteractiveClose') : t('browserInteractiveOpen'))}</button>`,
    `<button type="button" class="icon-btn browser-act-btn${vpCollapsed ? ' is-collapsed' : ''}" data-action="toggle-browser-viewport" data-browser-card-key="${esc(cardKey)}" aria-expanded="${!vpCollapsed}" title="${esc(vpCollapsed ? t('browserViewportShow') : t('browserViewportHide'))}" aria-label="${esc(vpCollapsed ? t('browserViewportShow') : t('browserViewportHide'))}">${CHEV_SVG}</button>`,
  ].filter(Boolean).join('');

  const topHtml = [
    '<div class="browser-card-top">',
    isCardActive ? '  <div class="browser-card-progress" aria-hidden="true"><div class="browser-card-progress-bar"></div></div>' : '',
    `  <span class="browser-url-main${waitingForPage ? ' is-waiting' : ''}" title="${esc(waitingForPage ? urlDisplay : fullUrl)}">${GLOBE_SVG}<span class="mono ellipsis">${esc(urlDisplay)}</span>${copyBtnHtml}</span>`,
    `  <div class="browser-card-acts">${mediaActsHtml}</div>`,
    '</div>',
  ].filter(Boolean).join('\n');

  const stripsHtml = browserApprovals.map((ap) => renderBrowserApprovalStrip(ap, state, t)).join('\n');

  const viewportHtml = !vpCollapsed
    ? [
        `<div class="browser-card-viewport is-live" data-run-id="${esc(runId)}" data-browser-live-slot="${esc(cardKey)}" data-browser-session-id="${esc(liveSession.session_id)}">`,
        renderLiveBrowserViewportHtml({
          runId,
          cardKey,
          session: liveSession,
          interactive: isInteractiveOpen,
          awaiting,
          urlDraft: state.browserUrlDrafts?.[liveSession.session_id],
          t,
        }),
        '</div>',
      ].join('\n')
    : '';

  const cardHtml = [
    `<div class="browser-card is-live${awaiting ? ' is-awaiting' : ''}" data-testid="browser-card" data-browser-card-key="${esc(cardKey)}" data-run-id="${esc(runId)}">`,
    topHtml,
    stripsHtml,
    viewportHtml,
    '</div>',
  ].filter(Boolean).join('\n');

  const html = [
    `<div class="stream-browser-anchor${isSticky ? ' is-sticky' : ''}${vpCollapsed ? ' is-collapsed' : ''}" data-testid="stream-browser-anchor" data-browser-card-key="${esc(cardKey)}" data-run-id="${esc(runId)}">`,
    cardHtml,
    '</div>',
  ].join('\n');

  const approvalSig = browserApprovals
    .map((ap) => `${ap.id}:${state.approvalsDecidingIds?.has(ap.id) ? '1' : '0'}`)
    .join(',');

  const sig = [
    liveSession.session_id,
    liveSession.url,
    liveSession.mode,
    liveSession.loading ? '1' : '0',
    liveSession.handoff_reason || '',
    isRunning ? '1' : '0',
    isSticky ? '1' : '0',
    isInteractiveOpen ? '1' : '0',
    vpCollapsed ? '1' : '0',
    liveSession.latest_frame ? '1' : '0',
    `${liveSession.latest_frame?.width || 0}x${liveSession.latest_frame?.height || 0}`,
    liveSession.cursor ? '1' : '0',
    state.browserUrlDrafts?.[liveSession.session_id] || '',
    state.copiedKey === `url:${cardKey}` ? '1' : '0',
    approvalSig,
    state.lang,
  ].join(':');

  return { key: cardKey, sig, html };
}

interface TurnSubagentTrack {
  agentId: string;
  parentAgentId: string;
  agentTitle: string;
  firstSeq: number;
  lastSeq: number;
  items: BlockDisplayItem[];
  finished: boolean;
  durationMs: number;
}

function isSubagentTerminalEvent(ev: StreamEvent): boolean {
  if (ev.kind === 'status' && /\bended\b/i.test(String(ev.title || ''))) return true;
  if (
    (ev.kind === 'command' || ev.kind === 'command_output')
    && (ev.tool === 'subagent' || ev.tool === 'subagent_fork')
    && (ev.command === 'wait' || ev.command === 'wait_agent' || ev.command === 'close_agent')
    && typeof ev.exit_code === 'number'
  ) {
    return true;
  }
  return false;
}

function sumEventDurations(events: readonly StreamEvent[]): number {
  let sum = 0;
  for (const ev of events) {
    if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms) && ev.duration_ms > 0) {
      sum += ev.duration_ms;
    }
  }
  if (sum > 0) return sum;
  if (events.length >= 2) {
    const firstTs = Date.parse(events[0].ts || '');
    const lastTs = Date.parse(events[events.length - 1].ts || '');
    if (Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs) {
      return lastTs - firstTs;
    }
  }
  return 0;
}

function extractTurnSubagents(events: readonly StreamEvent[]): {
  tracks: TurnSubagentTrack[];
  subagentSeqs: Set<number>;
} {
  const normalized = events.map((ev) => ({ ...ev }));
  const pendingSpawnByCmd = new Map<string, number[]>();

  for (let i = 0; i < normalized.length; i += 1) {
    const ev = normalized[i];
    const isSpawnTool = ev.tool === 'subagent' || ev.tool === 'subagent_fork';
    if (!isSpawnTool) continue;
    const cmdKey = String(ev.command || 'subagent').trim();
    const aid = String(ev.agent_id || '').trim();
    if (ev.kind === 'command' && !aid) {
      let queue = pendingSpawnByCmd.get(cmdKey);
      if (!queue) {
        queue = [];
        pendingSpawnByCmd.set(cmdKey, queue);
      }
      queue.push(i);
    } else if (ev.kind === 'command_output' && aid) {
      const queue = pendingSpawnByCmd.get(cmdKey);
      const matchIdx = queue?.shift();
      if (matchIdx !== undefined) {
        const paired = normalized[matchIdx];
        paired.agent_id = aid;
        if (!paired.parent_agent_id && ev.parent_agent_id) paired.parent_agent_id = ev.parent_agent_id;
        if (!paired.agent_title && ev.agent_title) paired.agent_title = ev.agent_title;
      }
    }
  }

  const rawById = new Map<string, StreamEvent[]>();
  const subagentSeqs = new Set<number>();
  for (const ev of normalized) {
    const aid = String(ev.agent_id || '').trim();
    if (!aid) continue;
    subagentSeqs.add(ev.seq);
    let list = rawById.get(aid);
    if (!list) {
      list = [];
      rawById.set(aid, list);
    }
    list.push(ev);
  }

  const tracks: TurnSubagentTrack[] = [];
  for (const [agentId, rawEvents] of rawById.entries()) {
    let parentAgentId = '';
    let agentTitle = '';
    let firstSeq = Number.POSITIVE_INFINITY;
    let lastSeq = -1;
    let finished = false;
    for (const ev of rawEvents) {
      if (ev.seq < firstSeq) firstSeq = ev.seq;
      if (ev.seq > lastSeq) lastSeq = ev.seq;
      if (!parentAgentId && ev.parent_agent_id) parentAgentId = String(ev.parent_agent_id).trim();
      if (!agentTitle && ev.agent_title) agentTitle = String(ev.agent_title).trim();
      if (!finished && isSubagentTerminalEvent(ev)) finished = true;
    }
    const items = mergeBlockEvents(rawEvents);
    let durationMs = 0;
    for (const item of items) {
      const d = item.type === 'command' ? item.duration_ms : item.event.duration_ms;
      if (typeof d === 'number' && Number.isFinite(d) && d > 0) durationMs += d;
    }
    if (durationMs <= 0) {
      durationMs = sumEventDurations(rawEvents);
    }
    tracks.push({
      agentId,
      parentAgentId,
      agentTitle,
      firstSeq,
      lastSeq,
      items,
      finished,
      durationMs,
    });
  }
  tracks.sort((a, b) => a.firstSeq - b.firstSeq);
  return { tracks, subagentSeqs };
}

function renderSubagentTrackHtml(
  runId: string,
  track: TurnSubagentTrack,
  state: AppState,
  t: Translator,
  isRunning: boolean,
): string {
  const subKey = `sub:${runId}:${track.agentId}`;
  let stepCount = 0;
  let totalDur = 0;
  let failedCount = 0;
  let activeStepLabel = '';
  let lastTextSummary = '';
  const innerChunks: string[] = [];
  let pendingTools: MergedCommandEvent[] = [];

  const flushSubTools = () => {
    if (pendingTools.length === 0) return;
    innerChunks.push(renderToolGroup(runId, pendingTools, state, t, isRunning && !track.finished, false));
    pendingTools = [];
  };

  for (const it of track.items) {
    if (it.type === 'command') {
      const desc = describeToolEvent(it.command, it.title, t, it.tool);
      if (it.duration_ms > 0) totalDur += it.duration_ms;
      if (it.exit_code !== null && it.exit_code !== 0) failedCount += 1;
      if (it.exit_code === null) activeStepLabel = desc.label;
      if (it.tool === 'subagent' || it.tool === 'subagent_fork') {
        if (it.text && it.text.trim()) lastTextSummary = it.text.trim();
        continue;
      }
      stepCount += 1;
      pendingTools.push(it);
      continue;
    }
    flushSubTools();
    const ev = it.event;
    if (ev.kind === 'status' && /^Subagent\s/i.test(String(ev.title || ''))) {
      if (ev.text && ev.text.trim()) lastTextSummary = ev.text.trim();
      continue;
    }
    if (ev.text && ev.text.trim()) lastTextSummary = ev.text.trim();
    const title = ev.title || ev.kind;
    innerChunks.push([
      `<div class="work-step" data-item-key="${ev.seq}">`,
      `  <div class="work-step-head"><span>${esc(title)}</span></div>`,
      ev.text ? `  <div class="dim">${formatInlineCodeHtml(ev.text)}</div>` : '',
      '</div>',
    ].filter(Boolean).join('\n'));
  }
  flushSubTools();

  const resolvedDur = totalDur > 0 ? totalDur : track.durationMs;
  const title = track.agentTitle || shortSessionId(track.agentId) || t('subagentBadge');
  const activeNow = isRunning && !track.finished;
  const liveLabel = activeStepLabel || t('subagentRunning');
  const durStr = resolvedDur > 0 ? fmtDuration(resolvedDur, state.lang) : '';
  const durBadge = durStr ? `<span class="dim num">${esc(durStr)}</span>` : '';
  const metaHtml = activeNow
    ? `<span class="exit-pill is-run subagent-status-live" title="${esc(liveLabel)}"><span class="tool-run-dot" aria-hidden="true"></span><span class="ellipsis">${esc(liveLabel)}</span></span>`
    : failedCount > 0
      ? `${durBadge}<span class="exit-pill is-err">${esc(t('toolGroupFailed', failedCount))}</span>`
      : [
          stepCount > 0
            ? `<span class="dim num">${esc(t('subagentStepsSummary', stepCount, durStr))}</span>`
            : durBadge,
          `<span class="cmd-stat is-ok subagent-status-done" title="${esc(t('cmdSucceeded'))}" aria-label="${esc(t('cmdSucceeded'))}">${CHECK_SVG}</span>`,
        ].filter(Boolean).join('');

  const summaryInline = innerChunks.length === 0 && !activeNow;
  const bodyHtml = innerChunks.length > 0
    ? innerChunks.join('\n')
    : summaryInline
      ? (lastTextSummary
          ? `<div class="subagent-summary-note">${esc(lastTextSummary.slice(0, 220))}</div>`
          : `<div class="subagent-summary-note dim">${esc(t('subagentCompletedNoSteps'))}</div>`)
      : `<div class="cmd-output-empty dim">${esc(t('subagentEmpty'))}</div>`;
  const summaryFooter = (!activeNow && !summaryInline && lastTextSummary && !innerChunks.some((c) => c.includes(lastTextSummary.slice(0, 24))))
    ? `<div class="subagent-summary-note dim">${esc(lastTextSummary.slice(0, 220))}</div>`
    : '';

  return [
    `<details class="work-tool-group subagent-group is-turn-level" data-item-key="sub:${esc(track.agentId)}" data-testid="subagent-card" data-agent-id="${esc(track.agentId)}" ${detailsAttrs(subKey, state, false)}>`,
    '  <summary class="work-tool-group-head subagent-group-head">',
    `    <span class="work-tool-group-title">${CHEV_SVG}${SUBAGENT_SVG}<span class="ellipsis${activeNow ? ' shimmer-text' : ''}" title="${esc(title)}">${esc(title)}</span><span class="subagent-role-tag">${esc(t('subagentBadge'))}</span></span>`,
    `    <span class="work-cmd-meta">${metaHtml}</span>`,
    '  </summary>',
    `  <div class="work-tool-group-list subagent-group-body">${bodyHtml}${summaryFooter}</div>`,
    '</details>',
  ].join('\n');
}

function renderWorkedBlock(
  runId: string,
  block: WorkedBlock,
  state: AppState,
  t: Translator,
  isRunning: boolean,
  latestReasoningSeq = -1,
  activeReasoningSeq = -1,
  autoOpenBlock = isRunning,
): { key: string; sig: string; html: string } | null {
  const displayItems = mergeBlockEvents(block.events || []);
  if (displayItems.length === 0) return null;

  let resolvedLatestReasoningSeq = latestReasoningSeq;
  if (resolvedLatestReasoningSeq < 0) {
    for (const item of displayItems) {
      if (item.type === 'event' && isReasoning(item.event)) {
        resolvedLatestReasoningSeq = item.event.seq;
      }
    }
  }

  const key = `wb:${runId}:${block.start_seq}`;

  type BlockSegment =
    | { type: 'tools'; items: MergedCommandEvent[] }
    | { type: 'event'; event: StreamEvent };
  const segments: BlockSegment[] = [];
  let pendingTools: MergedCommandEvent[] = [];
  const flushTools = () => {
    if (pendingTools.length === 0) return;
    segments.push({ type: 'tools', items: pendingTools });
    pendingTools = [];
  };
  for (const item of displayItems) {
    if (item.type === 'command') {
      pendingTools.push(item);
      continue;
    }
    flushTools();
    segments.push({ type: 'event', event: item.event });
  }
  flushTools();

  let logicalStepCount = 0;
  for (const seg of segments) {
    logicalStepCount += seg.type === 'tools' ? seg.items.length : 1;
  }
  const label = fmtWorkedBlockLabel(block.duration_ms, Math.max(1, logicalStepCount), state.lang);

  let activeToolGroupIdx = -1;
  if (autoOpenBlock) {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = segments[i];
      if (seg.type === 'tools' && seg.items.length > 1 && seg.items.some((item) => item.exit_code === null)) {
        activeToolGroupIdx = i;
        break;
      }
    }
  }

  const chunks: string[] = [];
  for (const [segIdx, seg] of segments.entries()) {
    if (seg.type === 'tools') {
      chunks.push(renderToolGroup(
        runId,
        seg.items,
        state,
        t,
        isRunning,
        autoOpenBlock && segIdx === activeToolGroupIdx,
      ));
      continue;
    }

    const ev = seg.event;
    const durHtml = typeof ev.duration_ms === 'number' && ev.duration_ms > 0
      ? `<span class="dim num">${esc(fmtDuration(ev.duration_ms, state.lang))}</span>`
      : '';

    if (isReasoning(ev)) {
      chunks.push(renderReasoning(
        runId,
        ev,
        state,
        t,
        isRunning,
        durHtml,
        ev.seq === resolvedLatestReasoningSeq,
        ev.seq === activeReasoningSeq,
      ).html);
      continue;
    }

    if (ev.title === 'Updated plan' || ev.title === 'Todo list') {
      chunks.push(renderTodoListHtml(ev.seq, String(ev.text || ''), t('planLabel')));
      continue;
    }

    if (ev.title === 'Edited files' || ev.title === 'File changes') {
      chunks.push(renderEditedFilesStepHtml(runId, ev.seq, String(ev.text || ''), t('editedFilesLabel'), durHtml, state));
      continue;
    }

    const title = ev.title || ev.kind;
    chunks.push([
      `<div class="work-step" data-item-key="${ev.seq}">`,
      `  <div class="work-step-head"><span>${esc(title)}</span>${durHtml}</div>`,
      ev.text ? `  <div class="dim">${formatInlineCodeHtml(ev.text)}</div>` : '',
      '</div>',
    ].filter(Boolean).join('\n'));
  }

  const innerItems = chunks.join('\n');
  const blockHtml = [
    `<details class="worked-block" ${detailsAttrs(key, state, autoOpenBlock)} data-testid="worked-block">`,
    `  <summary class="worked-summary">${CHEV_SVG}<span>${esc(label)}</span></summary>`,
    `  <div class="worked-body" data-run-id="${esc(runId)}">${innerItems}</div>`,
    '</details>',
  ].join('\n');

  return { key, sig: blockHtml, html: blockHtml };
}

function renderStreamBanner(kind: 'info' | 'warn' | 'crit', testId: string, text: string): string {
  const ico = { info: REFRESH_SVG, warn: WARN_SVG, crit: ERR_SVG }[kind];
  return [
    `<div class="stream-banner is-${kind}">`,
    `  <span class="stream-banner-ico" aria-hidden="true">${ico}</span>`,
    `  <div class="stream-banner-body" data-testid="${esc(testId)}">${formatInlineCodeHtml(text)}</div>`,
    '</div>',
  ].join('\n');
}

function renderResponse(
  runId: string,
  seq: number,
  ev: StreamEvent,
  state: AppState,
  t: Translator,
  isStreaming = false,
): ReconcileItem {
  const txt = String(ev.text || '');
  const plainStreaming = isStreaming && txt.length > STREAM_PLAIN_TEXT_THRESHOLD;
  return {
    key: `ev:${runId}:msg:${seq}`,
    sig: `${state.lang}:${plainStreaming ? 1 : 0}:${txt.length}:${txt.slice(0, 64)}:${txt.slice(-64)}`,
    html: [
      `<div class="stream-response" data-run-id="${esc(runId)}" data-testid="stream-message">`,
      plainStreaming
        ? `  <div class="stream-message md-body" style="white-space:pre-wrap;">${esc(txt)}</div>`
        : `  <div class="stream-message md-body">${formatMessageMarkdownHtml(txt, t('copyCmd'))}</div>`,
      '</div>',
    ].join('\n'),
  };
}

function renderSingleEvent(
  runId: string,
  ev: StreamEvent,
  state: AppState,
  t: Translator,
  isRunning: boolean,
  isLatestReasoning = true,
  isActiveThought = false,
): { key: string; sig: string; html: string } | null {
  if (ev.kind === 'prompt') {
    const rawText = String(ev.text || '');
    const promptImages = dedupStreamImages([ev.images]);
    const isLong = rawText.length > 180 || rawText.split(/\r?\n/).length > 3;
    const promptKey = `${runId}:${ev.seq}`;
    const expanded = state.expandedPrompts.has(promptKey) || state.expandedPrompts.has(runId);
    const key = `ev:${runId}:prompt:${ev.seq}`;
    const sig = `${rawText.length}:${promptImages.length}:${expanded ? '1' : '0'}:${state.lang}`;
    const interactiveAttrs = isLong
      ? ` tabindex="0" role="button" data-action="expand-prompt" data-run-id="${esc(promptKey)}" data-testid="prompt-bubble" aria-expanded="${expanded}"`
      : '';
    const promptImagesHtml = promptImages.length > 0
      ? `<div class="prompt-images-grid" data-run-id="${esc(runId)}" data-img-group="prompt:${esc(runId)}:${ev.seq}" data-testid="prompt-images-grid">${promptImages.map((img) => renderMediaThumbHtml(runId, img, `prompt:${runId}:${ev.seq}`, t)).join('')}</div>`
      : '';
    const html = [
      `<div class="stream-prompt${isLong ? (expanded ? ' is-expanded' : ' is-collapsible') : ''}" data-run-id="${esc(runId)}" data-testid="stream-prompt">`,
      `  <div class="stream-prompt-bubble"${interactiveAttrs}>`,
      promptImagesHtml,
      `    <div class="stream-prompt-body${isLong && !expanded ? ' is-clamped' : ''}">`,
      `      <div class="stream-prompt-text md-body">${formatMessageMarkdownHtml(rawText, t('copyCmd'))}</div>`,
      '    </div>',
      '  </div>',
      '</div>',
    ].filter(Boolean).join('\n');
    return { key, sig, html };
  }

  if (isReasoning(ev)) {
    return renderReasoning(runId, ev, state, t, isRunning, '', isLatestReasoning, isActiveThought);
  }

  if (ev.kind === 'reconnect' || ev.kind === 'warning') {
    const message = ev.text || ev.title || '';
    return {
      key: `ev:${runId}:${ev.kind}:${ev.seq}`,
      sig: message,
      html: renderStreamBanner('warn', `stream-${ev.kind}`, message),
    };
  }

  if (ev.kind === 'error') {
    const message = ev.text || ev.title || '';
    return {
      key: `ev:${runId}:err:${ev.seq}`,
      sig: `${ev.text || ''}`,
      html: renderStreamBanner('crit', 'stream-error', message),
    };
  }

  if (isLifecycleNoiseEvent(ev)) return null;

  return {
    key: `ev:${runId}:other:${ev.seq}`,
    sig: `${ev.kind}:${ev.title || ''}:${ev.text || ''}`,
    html: [
      '<div class="work-step">',
      `  <div class="work-step-head"><span>${esc(ev.title || ev.kind)}</span></div>`,
      ev.text ? `  <div class="dim">${formatInlineCodeHtml(ev.text)}</div>` : '',
      '</div>',
    ].filter(Boolean).join('\n'),
  };
}

function extractTokenUsageLine(run: HistoryRecord, events: StreamEvent[], state: AppState): string {
  if (run.usage) {
    const structured = fmtUsageTotalsLine(run.usage, state.lang);
    if (structured) return structured;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (String(ev.raw_type || '').toLowerCase() === 'turn.completed' && ev.text) {
      const formatted = fmtTurnTokenUsage(ev.text, state.lang);
      if (formatted) return formatted;
    }
  }
  return '';
}

function renderTurnChangesCard(turnRun: HistoryRecord, state: AppState, t: Translator): ReconcileItem | null {
  const changedCount = turnRun.changed_files_count || (turnRun.changed_files?.length ?? 0);
  if (changedCount <= 0) return null;

  const cachedFiles = state.filesCache?.get(turnRun.run_id);
  let addedSum = 0;
  let deletedSum = 0;
  let hasStats = false;
  const rows: Array<{ path: string; added: number | null; deleted: number | null }> = [];

  if (cachedFiles && cachedFiles.ok && cachedFiles.files.length > 0) {
    for (const f of cachedFiles.files) {
      if (typeof f.added === 'number') {
        addedSum += f.added;
        hasStats = true;
      }
      if (typeof f.deleted === 'number') {
        deletedSum += f.deleted;
        hasStats = true;
      }
      rows.push({ path: f.path, added: f.added ?? null, deleted: f.deleted ?? null });
    }
  } else {
    for (const raw of turnRun.changed_files || []) {
      const trimmed = String(raw || '').trim();
      if (!trimmed || /^\.\.\.\s+\(\+\d+\s+more\)$/.test(trimmed)) continue;
      const m = /^[AMDRC?]{1,2}\s+(.+)$/.exec(trimmed);
      rows.push({ path: m ? m[1] : trimmed, added: null, deleted: null });
    }
  }

  const diffHtml = hasStats
    ? `<span class="turn-changes-diff num"><span class="diff-stat-add">+${addedSum}</span><span class="diff-stat-del">-${deletedSum}</span></span>`
    : '';
  const listHtml = rows.length > 0
    ? [
        '  <div class="turn-changes-list">',
        ...rows.map((r) => {
          const short = shortenFilePath(r.path) || r.path;
          const rowStats = (r.added !== null || r.deleted !== null)
            ? `<span class="turn-changes-diff num">${r.added !== null ? `<span class="diff-stat-add">+${r.added}</span>` : ''}${r.deleted !== null ? `<span class="diff-stat-del">-${r.deleted}</span>` : ''}</span>`
            : '';
          return `    <div class="turn-change-row" title="${esc(r.path)}"><span class="turn-change-name ellipsis mono">${esc(short)}</span>${rowStats}</div>`;
        }),
        '  </div>',
      ].join('\n')
    : '';

  const chgKey = `chg:${turnRun.run_id}`;
  const html = [
    `<details class="turn-changes-card" ${detailsAttrs(chgKey, state, false)} data-testid="turn-changes-card">`,
    '  <summary class="turn-changes-head">',
    `    <span class="turn-changes-summary num">${CHEV_SVG}${FILE_SVG}<span class="turn-changes-count" data-testid="files-changed-count"><span>${esc(t('filesChanged', changedCount))}</span>${diffHtml}</span></span>`,
    `    <button type="button" class="review-btn" data-action="open-drawer" data-run-id="${esc(turnRun.run_id)}" data-testid="review-btn">${FILE_SVG}<span>${esc(t('review'))}</span></button>`,
    '  </summary>',
    listHtml,
    '</details>',
  ].filter(Boolean).join('\n');

  return {
    key: chgKey,
    sig: `${changedCount}:${hasStats ? `${addedSum}:${deletedSum}` : ''}:${rows.length}:${state.lang}`,
    html,
  };
}

function appendTurnStreamItems(
  items: ReconcileItem[],
  turnRun: HistoryRecord,
  turnCached: CachedRunDetail | undefined,
  state: AppState,
  t: Translator,
  isActiveRunningTurn = true,
  allowLiveBrowser = false,
): void {
  const turnStartIdx = items.length;
  const turnRunning = turnRun.status === 'running';
  const events = turnCached?.events ?? [];
  const workedBlocks = turnCached?.workedBlocks ?? [];
  if (turnRun.prompt_preview && events.length === 0 && workedBlocks.length === 0) {
    items.push({
      key: `fb:${turnRun.run_id}:prompt`,
      sig: `${turnRun.prompt_preview}:${state.lang}`,
      html: `<div class="stream-prompt" data-run-id="${esc(turnRun.run_id)}" data-testid="stream-prompt"><div class="stream-prompt-bubble"><div class="stream-prompt-body"><div class="stream-prompt-text md-body">${formatMessageMarkdownHtml(turnRun.prompt_preview, t('copyCmd'))}</div></div></div></div>`,
    });
  }

  let lastErrorText = '';
  const seenErrorTexts = new Set<string>();
  const { tracks: subagentTracks, subagentSeqs } = extractTurnSubagents(events);

  const mergedEvents = [...mergeReasoning(events)];
  let latestReasoningSeq = -1;
  let lastResponseSeq = -1;
  for (const ev of mergedEvents) {
    if (isReasoning(ev)) latestReasoningSeq = ev.seq;
    if (isDraft(ev) || ev.kind === 'message') lastResponseSeq = ev.seq;
  }
  const activeReasoningSeq = turnRunning && latestReasoningSeq > lastResponseSeq ? latestReasoningSeq : -1;
  const activeBlockStartSeq = turnRunning && isActiveRunningTurn
    ? (workedBlocks
        .filter((b) => b.end_seq > lastResponseSeq && (b.events || []).some((e) => !subagentSeqs.has(e.seq)))
        .at(-1)?.start_seq ?? -1)
    : -1;

  const blockByStart = new Map<number, WorkedBlock>();
  for (const b of workedBlocks) {
    blockByStart.set(b.start_seq, b);
  }

  let skipUntilSeq = -1;
  let draft: { seq: number; index: number; latest: StreamEvent } | undefined;
  for (const ev of mergedEvents) {
    const block = blockByStart.get(ev.seq);
    if (block) {
      const parentEvents = (block.events || []).filter((e) => !subagentSeqs.has(e.seq));
      if (parentEvents.length > 0) {
        const parentBlock: WorkedBlock = {
          ...block,
          events: parentEvents,
          duration_ms: sumEventDurations(parentEvents),
          event_count: parentEvents.length,
        };
        const rendered = renderWorkedBlock(
          turnRun.run_id,
          parentBlock,
          state,
          t,
          turnRunning,
          latestReasoningSeq,
          activeReasoningSeq,
          block.start_seq === activeBlockStartSeq,
        );
        if (rendered) {
          items.push(rendered);
          lastErrorText = '';
        }
      }
      skipUntilSeq = block.end_seq;
    }
    if (isDraft(ev)) {
      if (draft) draft.latest = ev;
      else draft = { seq: ev.seq, index: items.length, latest: ev };
    } else if (ev.kind === 'message') {
      // Complete the response where its first draft appeared, even across other events.
      const response = renderResponse(turnRun.run_id, draft?.seq ?? ev.seq, ev, state, t);
      items.splice(draft?.index ?? items.length, 0, response);
      draft = undefined;
      lastErrorText = '';
    } else if (ev.seq > skipUntilSeq) {
      if (subagentSeqs.has(ev.seq)) continue;
      if (ev.kind === 'error') {
        const errText = (ev.text || ev.title || '').trim();
        if (errText && errText === lastErrorText) continue;
        if (errText) {
          lastErrorText = errText;
          seenErrorTexts.add(errText);
        }
      }
      const single = renderSingleEvent(turnRun.run_id, ev, state, t, turnRunning, ev.seq === latestReasoningSeq, ev.seq === activeReasoningSeq);
      if (single) {
        items.push(single);
        if (ev.kind !== 'error') lastErrorText = '';
      }
    }
  }
  if (draft) {
    items.splice(draft.index, 0, renderResponse(turnRun.run_id, draft.seq, draft.latest, state, t, turnRunning));
  } else if (turnRun.summary && !events.some((ev) => ev.kind === 'message')) {
    items.push({
      key: `fb:${turnRun.run_id}:msg`,
      sig: `${turnRun.summary}:${state.lang}`,
      html: `<div class="stream-response" data-run-id="${esc(turnRun.run_id)}" data-testid="stream-message"><div class="stream-message md-body">${formatMessageMarkdownHtml(turnRun.summary, t('copyCmd'))}</div></div>`,
    });
  }
  const liveSession = allowLiveBrowser
    ? findLiveBrowserSession(state, turnRun.run_id, events.find((e) => e.browser_session_id)?.browser_session_id, {
        events,
        isRunning: turnRunning,
        onlyVisible: true,
      })
    : undefined;
  if (turnRunning && Array.isArray(state.pendingApprovals)) {
    const runApprovals = state.pendingApprovals.filter((ap) => ap.run_id === turnRun.run_id);
    for (const ap of runApprovals) {
      if (!(liveSession && isBrowserApproval(ap))) {
        items.push(renderPendingApprovalCard(ap, state, t));
      }
    }
  }
  const errorLines = Array.from(new Set(
    String(turnRun.error || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
  ));
  const normalizedTurnError = errorLines.join('\n') || turnRun.error;
  const alreadyShown = errorLines.length > 0 && errorLines.every((line) => seenErrorTexts.has(line));
  if (normalizedTurnError && !turnRunning && turnRun.status !== 'completed' && !alreadyShown) {
    items.push({
      key: `outcome:${turnRun.run_id}`,
      sig: normalizedTurnError,
      html: renderStreamBanner('crit', 'stream-error', normalizedTurnError),
    });
  }
  if (turnCached?.error) {
    items.push({
      key: `turn-err:${turnRun.run_id}`,
      sig: `warn:${turnCached.error}`,
      html: renderStreamBanner('warn', 'detail-load-error', turnCached.error),
    });
  } else if (turnRunning && turnCached?.syncNotice === 'retrying') {
    items.push({
      key: `turn-sync:${turnRun.run_id}`,
      sig: state.lang,
      html: renderStreamBanner('info', 'detail-sync-notice', t('detailSyncRetrying')),
    });
  }

  if (liveSession) {
    const firstTurnItem = items[turnStartIdx];
    const afterPrompt = Boolean(
      firstTurnItem
      && (firstTurnItem.key === `fb:${turnRun.run_id}:prompt` || firstTurnItem.html.includes('data-testid="stream-prompt"')),
    );
    items.splice(
      afterPrompt ? turnStartIdx + 1 : turnStartIdx,
      0,
      renderTurnBrowserAnchorItem(turnRun, liveSession, state, t),
    );
  }
}

export function renderDetailDock(state: AppState, t: Translator): string {
  if (state.directComposerOpen || !state.selectedRunId) return '';
  const selectedRun = getSelectedRunRecord(state);
  if (!selectedRun) return '';

  const sess = findSelectedSession(state);
  const turns = sess?.runs?.length
    ? sess.runs.map((turn) => getTurnRecord(turn, state.detailCache.get(turn.run_id)))
    : [selectedRun];

  const trackChunks: string[] = [];
  for (const turnRun of turns) {
    const events = state.detailCache.get(turnRun.run_id)?.events ?? [];
    if (events.length === 0) continue;
    const { tracks } = extractTurnSubagents(events);
    const turnRunning = turnRun.status === 'running';
    for (const track of tracks) {
      trackChunks.push(renderSubagentTrackHtml(turnRun.run_id, track, state, t, turnRunning));
    }
  }

  const reviewRun = getReviewRunRecord(state);
  const changesCard = reviewRun ? renderTurnChangesCard(reviewRun, state, t) : null;
  if (trackChunks.length === 0 && !changesCard) return '';

  const subagentListHtml = trackChunks.length > 0
    ? [
        `<div class="subagent-list" data-run-id="${esc(selectedRun.run_id)}" data-testid="subagent-list">`,
        ...trackChunks,
        '</div>',
      ].join('\n')
    : '';

  return [
    '<div class="detail-dock-card" data-testid="detail-dock-card">',
    subagentListHtml,
    changesCard ? changesCard.html : '',
    '</div>',
  ].filter(Boolean).join('\n');
}

export function resolveDirectWorkspace(state: Pick<AppState, 'directCd' | 'workspaceUris'>): string {
  const workspaces = state.workspaceUris || [];
  if (workspaces.length > 0) {
    return state.directCd && workspaces.includes(state.directCd) ? state.directCd : workspaces[0];
  }
  return String(state.directCd || '').trim();
}

function workspaceBasename(rawPath: string): string {
  const cleaned = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function resolveDirectRouteSelection(state: AppState, t: Translator): {
  backend: 'auto' | 'codex' | 'dsh';
  gatewayId: string;
  model: string;
  label: string;
  dotCls: string;
} {
  const backend = state.directBackend === 'codex' || state.directBackend === 'dsh' ? state.directBackend : 'auto';
  const model = String(state.directModel || '').trim();
  const gatewayId = String(state.directGatewayId || '').trim();
  if (backend === 'auto' && !model) {
    return {
      backend: 'auto',
      gatewayId: '',
      model: '',
      label: t('directModelAuto'),
      dotCls: 'is-auto',
    };
  }
  if (backend === 'codex') {
    return {
      backend: 'codex',
      gatewayId: '',
      model,
      label: model ? `Codex · ${model}` : 'Codex',
      dotCls: 'is-codex',
    };
  }
  if (backend === 'dsh') {
    const multiDshGw = state.gateways.filter((g) => g.enabled && g.protocol !== 'native-oauth').length > 1;
    // A pool target has no gateway row of its own — show the pool name instead of `pool:<id>`.
    const gwName = gatewayId.startsWith('pool:')
      ? (state.dshPools.find((p) => `pool:${p.id}` === gatewayId)?.name || 'DSH Pool')
      : (gatewayId ? (state.gateways.find((g) => g.id === gatewayId)?.name || gatewayId) : '');
    const prefix = multiDshGw && gwName ? gwName : 'DSH';
    return {
      backend: 'dsh',
      gatewayId,
      model,
      label: model ? `${prefix} · ${model}` : prefix,
      dotCls: 'is-dsh',
    };
  }
  return {
    backend: 'auto',
    gatewayId,
    model,
    label: model || t('directModelAuto'),
    dotCls: 'is-auto',
  };
}

export function renderDirectEmptyStageHtml(state: AppState, t: Translator): string {
  const boundWs = resolveDirectWorkspace(state);
  const hasHostWs = (state.workspaceUris || []).length > 0;
  const busyAttr = state.directSending ? ' disabled' : '';

  return [
    '<div class="direct-empty-stage" data-testid="direct-composer">',
    `  <div class="direct-hero-icon" aria-hidden="true">${SPARK_SVG}</div>`,
    `  <h2 class="direct-hero-title">${esc(t('directHeroTitle'))}</h2>`,
    `  <p class="direct-hero-sub">${esc(t('directSubtitle'))}</p>`,
    hasHostWs
      ? `  <div class="direct-hero-ws" title="${esc(boundWs)}">${FOLDER_SVG}<span class="mono ellipsis">${esc(middleEllipsis(boundWs, 56))}</span></div>`
      : [
          '  <div class="direct-ws-fallback">',
          `    <p class="direct-ws-fallback-hint">${esc(t('directNoWorkspace'))}</p>`,
          `    <input id="direct-cd-input" type="text" class="ctrl-input mono" data-testid="direct-cd-input" value="${esc(boundWs)}" placeholder="${esc(t('directCdPh'))}"${busyAttr}>`,
          '  </div>',
        ].join('\n'),
    '</div>',
  ].join('\n');
}

function renderDirectModelMenuHtml(
  state: AppState,
  t: Translator,
  activeBackend: string,
  activeGatewayId: string,
  activeModel: string,
): string {
  const { codexModels, dshPoolModels, dshModels } = collectReadyModelSlots(state);
  const isAutoSelected = activeBackend === 'auto' && !activeModel;

  const renderSlotBtn = (routeVal: string, label: string, selected: boolean, title?: string) => (
    `<button type="button" class="quick-menu-item" role="option" data-direct-route="${esc(routeVal)}" aria-selected="${selected}"${title ? ` title="${esc(title)}"` : ''}><span class="ellipsis">${esc(label)}</span>${selected ? CHECK_SVG : ''}</button>`
  );

  const parts: string[] = [
    '<div class="quick-menu is-up direct-model-menu" role="listbox" data-testid="direct-model-menu">',
    renderSlotBtn('auto||', t('directModelAuto'), isAutoSelected),
  ];

  if (codexModels.length > 0) {
    parts.push('<div class="quick-menu-group">Codex</div>');
    for (const s of codexModels) {
      parts.push(renderSlotBtn(`codex||${s.model}`, s.model, activeBackend === 'codex' && activeModel === s.model));
    }
  }

  const isDshSelected = (s: TreeSlotOption) => activeBackend === 'dsh'
    && activeModel === s.model
    && (!activeGatewayId || !s.gatewayId || activeGatewayId === s.gatewayId);

  if (dshPoolModels.length > 0) {
    parts.push(`<div class="quick-menu-group">${esc(t('dshPoolMenuGroup'))}</div>`);
    for (const s of dshPoolModels) {
      const count = typeof s.poolMemberCount === 'number' ? s.poolMemberCount : 0;
      const members = (s.poolMembers || []).join(' · ');
      const label = count > 1 ? `${s.model} ×${count}` : s.model;
      parts.push(renderSlotBtn(`dsh|${s.gatewayId}|${s.model}`, label, isDshSelected(s), members ? `${s.model}\n${members}` : s.model));
    }
  }

  const byProvider = new Map<string, TreeSlotOption[]>();
  for (const s of dshModels) {
    const list = byProvider.get(s.gatewayId || s.gatewayName) || [];
    list.push(s);
    byProvider.set(s.gatewayId || s.gatewayName, list);
  }
  for (const [gwKey, list] of byProvider.entries()) {
    parts.push(`<div class="quick-menu-group">${esc(list[0]?.gatewayName || gwKey)}</div>`);
    for (const s of list) {
      parts.push(renderSlotBtn(`dsh|${s.gatewayId}|${s.model}`, s.model, isDshSelected(s)));
    }
  }

  parts.push('</div>');
  return parts.join('\n');
}

export function renderDirectFooter(state: AppState, t: Translator): string {
  const busyAttr = state.directSending ? ' disabled' : '';
  const boundWs = resolveDirectWorkspace(state);
  const sendDisabledAttr = state.directSending || (!boundWs && (state.workspaceUris || []).length > 0) ? ' disabled' : '';
  const noteHtml = state.directNote
    ? `<div class="followup-note${state.directNoteErr ? ' is-err' : ' is-ok'}" data-testid="direct-note">${esc(state.directNote)}</div>`
    : '';

  const route = resolveDirectRouteSelection(state, t);
  const effectiveEffort = state.directEffort || '';
  const effectiveSandbox = state.directSandbox || 'workspace-write';

  const modelOpen = state.quickMenu === 'direct-model';
  const effortOpen = state.quickMenu === 'direct-effort';
  const sandboxOpen = state.quickMenu === 'direct-sandbox';

  const modelMenuHtml = modelOpen
    ? renderDirectModelMenuHtml(state, t, route.backend, route.gatewayId, route.model)
    : '';

  const effortOptions = getEffortChoices(route.backend, route.model, state);
  const effortItems = [
    { value: '', label: t('followupEffortDefault') },
    ...effortOptions.map((v) => ({ value: v, label: fmtEffort(v, state.lang) })),
  ];
  const effortMenuHtml = effortOpen
    ? [
        '<div class="quick-menu is-up" role="listbox" data-testid="direct-effort-menu">',
        ...effortItems.map((item) => {
          const selected = effectiveEffort === item.value;
          return `<button type="button" class="quick-menu-item" role="option" data-direct-effort="${esc(item.value)}" aria-selected="${selected}"><span class="ellipsis">${esc(item.label)}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  const sandboxMenuHtml = sandboxOpen
    ? [
        '<div class="quick-menu is-up" role="listbox" data-testid="direct-sandbox-menu">',
        ...SANDBOX_MODES.map((sb) => {
          const selected = effectiveSandbox === sb;
          return `<button type="button" class="quick-menu-item" role="option" data-direct-sandbox="${esc(sb)}" aria-selected="${selected}"><span class="ellipsis">${esc(fmtSandbox(sb, state.lang))}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  const directImages = state.directImages || [];
  const directAttHtml = renderComposerAttachmentsHtml(directImages, 'direct', t);
  const isDsh = route.backend === 'dsh';
  const showVisionHint = isDsh && directImages.length > 0 && !isDshVisionModel(state, route.gatewayId, route.model);

  return [
    noteHtml,
    '<div class="composer" data-composer-drop="direct" data-testid="direct-composer-box">',
    directAttHtml,
    showVisionHint ? `<div class="composer-vision-hint" data-testid="direct-vision-hint">${esc(t('nonVisionModelHint'))}</div>` : '',
    `  <textarea id="direct-prompt-input" class="composer-input" rows="2" data-testid="direct-prompt-input" placeholder="${esc(t('directPromptPh'))}"${busyAttr}>${esc(state.directPrompt)}</textarea>`,
    '  <div class="composer-bar">',
    '    <div class="composer-tools">',
    `      <input type="file" id="direct-image-input" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-composer-file="direct">`,
    `      <button type="button" class="pill quick-trigger composer-img-btn" data-action="pick-composer-image" data-composer="direct" data-testid="direct-attach-image-btn" title="${esc(t('attachImage'))}" aria-label="${esc(t('attachImage'))}"${busyAttr}>${PLUS_SVG}</button>`,
    '      <div class="quick-field">',
    `        <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="direct-model" data-testid="direct-model-trigger" aria-haspopup="listbox" aria-expanded="${modelOpen}"${busyAttr}>`,
    `          <span class="conc-dot ${route.dotCls}" aria-hidden="true"></span>`,
    `          <span class="ellipsis quick-val" data-testid="direct-model-val">${esc(route.label)}</span>`,
    `          ${CHEV_DOWN_SVG}`,
    '        </button>',
    modelMenuHtml,
    '      </div>',
    '      <div class="quick-field">',
    `        <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="direct-effort" data-testid="direct-effort-trigger" aria-haspopup="listbox" aria-expanded="${effortOpen}"${busyAttr}>`,
    `          <span class="dim">${esc(t('followupEffortLabel'))}</span>`,
    `          <span class="ellipsis quick-val" data-testid="direct-effort-val">${esc(effectiveEffort ? fmtEffort(effectiveEffort, state.lang) : t('followupEffortDefault'))}</span>`,
    `          ${CHEV_DOWN_SVG}`,
    '        </button>',
    effortMenuHtml,
    '      </div>',
    '      <div class="quick-field">',
    `        <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="direct-sandbox" data-testid="direct-sandbox-trigger" aria-haspopup="listbox" aria-expanded="${sandboxOpen}"${busyAttr}>`,
    `          <span class="dim">${esc(t('followupSandboxLabel'))}</span>`,
    `          <span class="ellipsis quick-val" data-testid="direct-sandbox-val">${esc(fmtSandbox(effectiveSandbox, state.lang))}</span>`,
    `          ${CHEV_DOWN_SVG}`,
    '        </button>',
    sandboxMenuHtml,
    '      </div>',
    '    </div>',
    '    <div class="composer-acts">',
    `      <button type="button" class="composer-send is-icon" data-action="send-direct-submit" data-testid="send-direct-btn" aria-label="${esc(state.directSending ? t('directLaunchingBtn') : t('directLaunchBtn'))}" title="${esc(t('sendHint'))}"${sendDisabledAttr}>${SEND_SVG}</button>`,
    '    </div>',
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}

export function resolveActiveSessionBrowser(state: AppState): { runId: string; session: BrowserTabSnapshot } | null {
  if (state.directComposerOpen || !state.selectedRunId) return null;
  const run = getSelectedRunRecord(state);
  if (!run) return null;
  const sess = findSelectedSession(state);
  const turns: HistoryRecord[] = sess && sess.runs.length > 0
    ? sess.runs.map((turn) => getTurnRecord(turn, state.detailCache.get(turn.run_id)))
    : [run];
  let fallback: { runId: string; session: BrowserTabSnapshot } | null = null;
  for (const tr of [...turns].reverse()) {
    const events = state.detailCache.get(tr.run_id)?.events ?? [];
    const hint = events.find((e) => e.browser_session_id)?.browser_session_id;
    const sessMatch = findLiveBrowserSession(state, tr.run_id, hint, {
      events,
      isRunning: tr.status === 'running',
      onlyVisible: true,
    });
    if (!sessMatch) continue;
    if (!fallback) fallback = { runId: tr.run_id, session: sessMatch };
    if (tr.status === 'running' || sessMatch.mode !== 'agent') {
      return { runId: tr.run_id, session: sessMatch };
    }
  }
  return fallback;
}

export function buildDetailStreamItems(state: AppState, t: Translator): {
  mode: 'empty' | 'loading' | 'error' | 'items';
  emptyHtml?: string;
  items: ReconcileItem[];
} {
  if (state.directComposerOpen) {
    return { mode: 'empty', emptyHtml: renderDirectEmptyStageHtml(state, t), items: [] };
  }
  const run = getSelectedRunRecord(state);
  if (!state.selectedRunId || !run) {
    return {
      mode: 'empty',
      emptyHtml: `<div class="empty-detail-wrap"><p class="empty">${esc(t('selectRun'))}</p><button type="button" class="btn-xs btn-primary" data-action="open-direct-composer" data-testid="empty-open-direct-btn">${esc(t('directBtn'))}</button></div>`,
      items: [],
    };
  }

  const sess = findSelectedSession(state);
  const turns: HistoryRecord[] = sess && sess.runs.length > 0
    ? sess.runs.map((turn) => getTurnRecord(turn, state.detailCache.get(turn.run_id)))
    : [run];
  const latestRun = turns[turns.length - 1] ?? run;
  const cachedLatest = state.detailCache.get(latestRun.run_id);
  const anyCached = turns.some((tr) => state.detailCache.has(tr.run_id));
  if (!cachedLatest && !anyCached) {
    return { mode: 'loading', emptyHtml: `<p class="empty">${esc(t('loadingDetail'))}</p>`, items: [] };
  }
  if (
    turns.length === 1
    && cachedLatest?.error
    && (cachedLatest.events?.length ?? 0) === 0
    && (cachedLatest.workedBlocks?.length ?? 0) === 0
  ) {
    return {
      mode: 'error',
      emptyHtml: `<div class="error"><b>${esc(t('doctorErr'))}</b>${esc(cachedLatest.error)}</div>`,
      items: [],
    };
  }

  const title = sess?.title || latestRun.title || latestRun.prompt_preview || latestRun.run_id;
  const sid = latestRun.session_id || sess?.session_id || '';
  const shortSid = shortSessionId(sid);
  const copyKey = `detail:${sid}`;
  const isCopied = state.copiedKey === copyKey;
  const runningTurn = turns.find((tr) => tr.status === 'running') ?? null;
  const isRunning = Boolean(runningTurn);
  const finishedSumMs = turns.reduce(
    (acc, tr) => (tr.status === 'running' ? acc : acc + (tr.duration_ms || 0)),
    0
  );
  const durMetaSig = isRunning ? 'running' : fmtDuration(finishedSumMs, state.lang);

  const metaItems = [
    latestRun.backend === 'dsh' ? 'DSH' : latestRun.backend === 'codex' ? 'Codex' : '',
    latestRun.gateway_id ? (state.gateways.find((g) => g.id === latestRun.gateway_id)?.name || latestRun.gateway_id) : '',
    turns.length > 1 ? t('turnsCount', turns.length) : '',
  ].filter(Boolean);

  const sidBtnHtml = sid
    ? `<button type="button" class="sid-copy-btn" data-testid="copy-session-btn" data-copy-sid="${esc(sid)}" data-copy-key="${esc(copyKey)}" data-copied="${isCopied ? 'true' : 'false'}" title="${esc(sid)}"><span class="dim">${esc(t('sessionLabel'))}</span><span class="mono">${esc(shortSid)}</span><span class="sid-act">${esc(isCopied ? t('copied') : t('copySid'))}</span></button>`
    : '';

  const cdCopyKey = `cd:${latestRun.run_id}`;
  const cdBtnHtml = latestRun.cd
    ? `<button type="button" class="sid-copy-btn" data-copy-text="${esc(latestRun.cd)}" data-copy-key="${esc(cdCopyKey)}" data-copied="${state.copiedKey === cdCopyKey ? 'true' : 'false'}" title="${esc(latestRun.cd)}">${FOLDER_SVG}<span class="mono">${esc(middleEllipsis(latestRun.cd, 28))}</span></button>`
    : '';

  const runCid = String(latestRun.conversation_id || '').trim();
  const convInfo = runCid ? resolveConversationDisplay(runCid, state, t) : null;
  const convCopyKey = `conv:${latestRun.run_id}`;
  const convChipHtml = convInfo
    ? `<button type="button" class="sid-copy-btn conv-chip${convInfo.isCurrent ? ' is-current' : ''}" data-testid="detail-conv-chip" data-copy-text="${esc(convInfo.rootId || runCid)}" data-copy-key="${esc(convCopyKey)}" data-copied="${state.copiedKey === convCopyKey ? 'true' : 'false'}" title="${esc(`${t('agyConvChipLabel')}: ${convInfo.title} (${runCid})`)}">${CHAT_SVG}<span class="ellipsis conv-chip-title">${esc(convInfo.title)}</span>${convInfo.isCurrent ? `<span class="conv-cur-pill">${esc(t('agyCurrentBadge'))}</span>` : ''}</button>`
    : '';

  const durLabel = turns.length > 1 ? esc(t('totalDuration')) + ' ' : '';
  const durHtml = `<span class="meta-item">${durLabel}${liveDurSpan(runningTurn ?? undefined, finishedSumMs, state.lang)}</span>`;
  const introKey = `intro:${sess?.session_key || latestRun.run_id}`;
  const introHtml = [
    '<div class="detail-intro">',
    `  <div class="detail-meta num" data-testid="detail-meta">${metaItems.map((m) => `<span class="meta-item">${esc(m)}</span>`).join('')}${durHtml}</div>`,
    (convChipHtml || sidBtnHtml || cdBtnHtml) ? `  <div class="detail-sid-row">${convChipHtml}${sidBtnHtml}${cdBtnHtml}</div>` : '',
    '</div>',
  ].filter(Boolean).join('\n');

  const items: ReconcileItem[] = [
    {
      key: introKey,
      sig: `${title}:${metaItems.join('|')}:${durMetaSig}:${sid}:${latestRun.cd}:${latestRun.run_id}:${runCid}:${convInfo?.title || ''}:${convInfo?.isCurrent ? '1' : '0'}:${state.copiedKey}:${state.lang}`,
      html: introHtml,
    },
  ];

  const activeRunningTurnId = [...turns].reverse().find((tr) => tr.status === 'running')?.run_id ?? '';
  const activeBrowserTurnId = resolveActiveSessionBrowser(state)?.runId ?? '';
  for (const [idx, turnRun] of turns.entries()) {
    if (turns.length > 1) {
      const html = `<h2 class="stream-turn-heading"><strong>${esc(t('turnLabel', idx + 1))}</strong><span>${esc(fmtRunStatus(turnRun.status, state.lang))}</span>${liveDurSpan(turnRun, 0, state.lang)}</h2>`;
      items.push({ key: `turn:${turnRun.run_id}`, sig: html, html });
    }
    appendTurnStreamItems(
      items,
      turnRun,
      state.detailCache.get(turnRun.run_id),
      state,
      t,
      turnRun.run_id === activeRunningTurnId,
      turnRun.run_id === activeBrowserTurnId,
    );
    if (turnRun.status !== 'running') continue;
    const turnCached = state.detailCache.get(turnRun.run_id);
    const runEvents = turnCached?.events ?? [];
    const hasActivity = (turnCached?.workedBlocks?.length ?? 0) > 0
      || runEvents.some((ev) => ev.kind !== 'prompt' && !isLifecycleNoiseEvent(ev));
    if (!hasActivity) {
      items.push({
        key: `live-indicator:${turnRun.run_id}`,
        sig: `thinking:${state.lang}`,
        html: `<div class="stream-live-indicator" data-testid="live-indicator"><span class="live-ind-label"><span class="shimmer-text">${esc(stripTrailingDots(t('thinkingLive')))}</span>${THINKING_DOTS_HTML}</span></div>`,
      });
    }
  }
  if (items.length === 1) {
    items.push({
      key: `fb:${latestRun.run_id}:empty`,
      sig: state.lang,
      html: `<p class="empty">${esc(t('noEvents'))}</p>`,
    });
  }

  const sessionUsageLine = sess?.usage_totals
    ? fmtUsageTotalsLine(sess.usage_totals, state.lang)
    : '';
  const usageLine = sessionUsageLine || extractTokenUsageLine(latestRun, cachedLatest?.events ?? [], state);
  if (usageLine) {
    items.push({
      key: `usage:${sess?.session_key || latestRun.run_id}`,
      sig: usageLine,
      html: `<div class="stream-usage num">${esc(usageLine)}</div>`,
    });
  }

  return { mode: 'items', items };
}

export function renderDetailHeader(state: AppState, t: Translator): string {
  if (state.directComposerOpen) {
    const workspaces = state.workspaceUris || [];
    const boundWs = resolveDirectWorkspace(state);
    const wsLabel = workspaceBasename(boundWs);
    let wsHtml = '';
    if (workspaces.length > 1) {
      const wsOpen = state.quickMenu === 'direct-workspace';
      const wsMenuHtml = wsOpen
        ? [
            '<div class="quick-menu is-right" role="listbox" data-testid="direct-workspace-menu">',
            ...workspaces.map((ws) => {
              const selected = ws === boundWs;
              return `<button type="button" class="quick-menu-item" role="option" data-direct-workspace="${esc(ws)}" aria-selected="${selected}" title="${esc(ws)}"><span class="ellipsis">${esc(workspaceBasename(ws))}</span>${selected ? CHECK_SVG : ''}</button>`;
            }),
            '</div>',
          ].join('')
        : '';
      wsHtml = [
        '  <div class="quick-field">',
        `    <button type="button" class="direct-ws-chip is-picker" data-action="toggle-quick-menu" data-menu="direct-workspace" data-testid="direct-workspace-badge" aria-haspopup="listbox" aria-expanded="${wsOpen}" title="${esc(boundWs)}">`,
        `      ${FOLDER_SVG}<span class="ellipsis">${esc(wsLabel)}</span>${CHEV_DOWN_SVG}`,
        '    </button>',
        wsMenuHtml,
        '  </div>',
      ].join('\n');
    } else if (boundWs) {
      wsHtml = `  <span class="direct-ws-chip" data-testid="direct-workspace-badge" title="${esc(boundWs)}">${FOLDER_SVG}<span class="ellipsis">${esc(wsLabel)}</span></span>`;
    }
    return [
      `  <button type="button" class="icon-btn back-btn" data-action="close-direct-composer" data-testid="back-sessions-btn" aria-label="${esc(t('backSessionsLabel'))}" title="${esc(t('backSessionsLabel'))}">${CHEV_LEFT_SVG}</button>`,
      `  <span class="detail-bar-title ellipsis">${esc(t('directTitle'))}</span>`,
      wsHtml,
    ].filter(Boolean).join('\n');
  }
  const run = getSelectedRunRecord(state);
  if (!state.selectedRunId || !run) {
    return '<div class="detail-bar-empty"></div>';
  }

  const sess = findSelectedSession(state);
  const hasRunningTurn = sess?.runs.some((turn) => getTurnRecord(turn, state.detailCache.get(turn.run_id)).status === 'running');
  const status = hasRunningTurn ? 'running' : run.status;
  const statusLiveCls =
    status === 'error' || status === 'cancelled'
      ? 'live err'
      : status === 'timeout'
        ? 'live warn'
        : status === 'running'
          ? 'live running'
          : 'live on';

  const runTitle = sess?.title || run.title || run.prompt_preview || run.run_id;

  return [
    `  <button type="button" class="icon-btn back-btn" data-action="back-master" data-testid="back-sessions-btn" aria-label="${esc(t('backSessionsLabel'))}" title="${esc(t('backSessionsLabel'))}">${CHEV_LEFT_SVG}</button>`,
    `  <span title="${esc(runTitle)}" class="detail-bar-title ellipsis${status === 'running' ? ' shimmer-text' : ''}">${esc(runTitle)}</span>`,
    `  <span class="detail-bar-status"><span class="${statusLiveCls}" aria-hidden="true"></span><span>${esc(fmtRunStatus(status, state.lang))}</span></span>`,
  ].join('\n');
}

export function renderDetailFooter(state: AppState, t: Translator): string {
  if (state.directComposerOpen) {
    return renderDirectFooter(state, t);
  }
  const run = getSelectedRunRecord(state);
  if (!state.selectedRunId || !run) return '';

  const sess = findSelectedSession(state);
  const isRunning = run.status === 'running';
  const hasSid = Boolean(run.session_id || sess?.session_id);
  const isFailure = run.status === 'error' || run.status === 'timeout' || run.status === 'cancelled';
  const action = hasSid ? state.followupAction : 'retry';
  const busyAttr = state.followupSending ? ' disabled' : '';
  const retryDisabledAttr = state.followupSending || isRunning ? ' disabled' : '';

  const noteHtml = state.followupNote
    ? `<div class="followup-note${state.followupNoteErr ? ' is-err' : ' is-ok'}" data-testid="followup-note">${esc(state.followupNote)}</div>`
    : '';

  const doc = state.doctor?.defaults;
  const effectiveModel = state.followupModel || run.model || doc?.model || '';
  const effectiveEffort = state.followupEffort || run.reasoning_effort || '';
  const effectiveSandbox = action === 'review'
    ? 'read-only'
    : (state.followupSandbox || run.sandbox || doc?.sandbox || 'workspace-write');

  const modelChoices = collectModelOptions(state);
  if (run.model && !modelChoices.includes(run.model)) {
    modelChoices.push(run.model);
  }
  if (effectiveModel && !modelChoices.includes(effectiveModel)) {
    modelChoices.push(effectiveModel);
  }
  const modelOpen = state.quickMenu === 'followup-model';
  const effortOpen = state.quickMenu === 'followup-effort';
  const sandboxOpen = state.quickMenu === 'followup-sandbox' && action !== 'review';

  const modelMenuItems = modelChoices.map((m) => ({ value: m, label: m }));
  const modelMenuHtml = modelOpen
    ? [
        '<div class="quick-menu is-up" role="listbox" data-testid="followup-model-menu">',
        ...modelMenuItems.map((item) => {
          const selected = effectiveModel === item.value;
          return `<button type="button" class="quick-menu-item" role="option" data-followup-model="${esc(item.value)}" aria-selected="${selected}"><span class="ellipsis">${esc(item.label)}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  const runBackend = run.backend || (run.mode === 'dsh' || run.mode === 'codex' ? run.mode : 'auto');
  const effortOptions = getEffortChoices(runBackend, effectiveModel, state);
  const effortMenuItems = effortOptions.map((v) => ({ value: v, label: fmtEffort(v, state.lang) }));
  const effortMenuHtml = effortOpen
    ? [
        '<div class="quick-menu is-up" role="listbox" data-testid="followup-effort-menu">',
        ...effortMenuItems.map((item) => {
          const selected = effectiveEffort === item.value;
          return `<button type="button" class="quick-menu-item" role="option" data-followup-effort="${esc(item.value)}" aria-selected="${selected}"><span class="ellipsis">${esc(item.label)}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  const sandboxDisabledAttr = state.followupSending || action === 'review' ? ' disabled' : '';
  const sandboxMenuHtml = sandboxOpen
    ? [
        '<div class="quick-menu is-up" role="listbox" data-testid="followup-sandbox-menu">',
        ...SANDBOX_MODES.map((sb) => {
          const selected = effectiveSandbox === sb;
          return `<button type="button" class="quick-menu-item" role="option" data-followup-sandbox="${esc(sb)}" aria-selected="${selected}"><span class="ellipsis">${esc(fmtSandbox(sb, state.lang))}</span>${selected ? CHECK_SVG : ''}</button>`;
        }),
        '</div>',
      ].join('')
    : '';

  const composerPlaceholder = isRunning ? t('composerBusy')
    : action === 'retry' ? t('composerPhRetry') : t('composerPhResume');
  const confirmingCancel = state.cancelConfirmRunId === run.run_id;
  const cancelling = state.cancellingRunId === run.run_id;
  const stopOrConfirmHtml = confirmingCancel
    ? [
        '<div class="inline-confirm">',
        `  <button type="button" class="btn-danger-xs" data-action="confirm-cancel-run" data-run-id="${esc(run.run_id)}" data-testid="confirm-cancel-run-btn"${cancelling ? ' disabled' : ''}>${esc(cancelling ? t('stopping') : t('confirmStop'))}</button>`,
        `  <button type="button" class="quiet-btn" data-action="abort-cancel-run">${esc(t('cancelStop'))}</button>`,
        '</div>',
      ].join('')
    : `<button type="button" class="composer-stop" data-action="request-cancel-run" data-run-id="${esc(run.run_id)}" data-testid="cancel-run-btn">${STOP_SVG}<span>${esc(t('stopRun'))}</span></button>`;
  const queueBtnHtml = `<button type="button" class="composer-send" data-action="send-followup-submit" data-testid="queue-followup-btn" aria-label="${esc(t('queueBtn'))}" title="${esc(t('sendHint'))}"${busyAttr}>${SEND_SVG}<span>${esc(t('queueBtn'))}</span></button>`;
  const retryActHtml = (isFailure || !hasSid)
    ? `<button type="button" class="btn-xs" data-action="followup-retry" data-testid="followup-retry-btn" aria-pressed="${action === 'retry'}"${retryDisabledAttr}>${esc(t('retryBtn'))}</button>`
    : '';
  const composerActHtml = isRunning
    ? `${queueBtnHtml}${stopOrConfirmHtml}`
    : `${retryActHtml}<button type="button" class="composer-send is-icon" data-action="send-followup-submit" data-testid="send-followup-btn" aria-label="${esc(state.followupSending ? t('sendingBtn') : t('sendBtn'))}" title="${esc(t('sendHint'))}"${busyAttr}>${SEND_SVG}</button>`;

  const sessionKey = sess?.session_key || '';
  const sessionRunIds = new Set<string>([run.run_id, ...(sess?.runs || []).map((r) => r.run_id)]);
  const showQueueSteer = isRunning && runBackend === 'dsh';
  const queuedItems: Array<{ item: QueuedFollowup; index: number }> = [];
  state.followupQueue.forEach((item, index) => {
    if ((sessionKey && item.sessionKey === sessionKey) || sessionRunIds.has(item.runId)) {
      queuedItems.push({ item, index });
    }
  });
  const queueHtml = queuedItems.length > 0
    ? [
        '<div class="composer-queue" data-testid="followup-queue">',
        ...queuedItems.map(({ item, index }) => [
          '<div class="composer-queue-row" data-testid="followup-queue-item">',
          `  <span class="composer-queue-tag dim">${esc(t('queuedLabel'))}</span>`,
          item.images && item.images.length > 0
            ? `  <span class="composer-queue-img-pill num">${IMAGE_SVG}<span>×${item.images.length}</span></span>`
            : '',
          `  <span class="composer-queue-text ellipsis" title="${esc(item.note)}">${esc(item.note)}</span>`,
          showQueueSteer
            ? `  <button type="button" class="mini-copy-btn composer-queue-steer" data-action="steer-queued-followup" data-testid="steer-queued-followup-btn" data-queue-idx="${index}" data-queue-key="${esc(item.queuedAt)}" data-run-id="${esc(run.run_id)}" title="${esc(t('queueSteerHint'))}" aria-label="${esc(t('queueSteerHint'))}">${STEER_ARROW_SVG}</button>`
            : '',
          `  <button type="button" class="mini-copy-btn composer-queue-del" data-action="remove-queued-followup" data-queue-idx="${index}" title="${esc(t('queueRemove'))}" aria-label="${esc(t('queueRemove'))}">${CROSS_SVG}</button>`,
          '</div>',
        ].filter(Boolean).join('')),
        '</div>',
      ].join('\n')
    : '';

  const followupImages = state.followupImages || [];
  const followupAttHtml = renderComposerAttachmentsHtml(followupImages, 'followup', t);
  const isDshRun = runBackend === 'dsh';
  const showFollowupVisionHint = isDshRun && followupImages.length > 0 && !isDshVisionModel(state, run.gateway_id || '', effectiveModel);

  const composerHtml = [
    '<div class="composer" data-composer-drop="followup" data-testid="followup-box">',
    queueHtml,
    followupAttHtml,
    showFollowupVisionHint ? `<div class="composer-vision-hint" data-testid="followup-vision-hint">${esc(t('nonVisionModelHint'))}</div>` : '',
    `  <textarea id="followup-input" class="composer-input" rows="2" data-testid="followup-input" placeholder="${esc(composerPlaceholder)}"${busyAttr}>${esc(state.followupDraft)}</textarea>`,
    '  <div class="composer-bar">',
    '    <div class="composer-tools">',
    `      <input type="file" id="followup-image-input" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-composer-file="followup">`,
    `      <button type="button" class="pill quick-trigger composer-img-btn" data-action="pick-composer-image" data-composer="followup" data-testid="followup-attach-image-btn" title="${esc(t('attachImage'))}" aria-label="${esc(t('attachImage'))}"${busyAttr}>${PLUS_SVG}</button>`,
    '      <div class="quick-field">',
    `        <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="followup-model" data-testid="followup-model-trigger" aria-haspopup="listbox" aria-expanded="${modelOpen}"${busyAttr}>`,
    `          <span class="dim">${esc(t('followupModelLabel'))}</span>`,
    `          <span class="ellipsis quick-val" data-testid="followup-model-val">${esc(effectiveModel || t('followupModelDefault'))}</span>`,
    `          ${CHEV_DOWN_SVG}`,
    '        </button>',
    modelMenuHtml,
    '      </div>',
    '      <div class="quick-field">',
    `        <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="followup-effort" data-testid="followup-effort-trigger" aria-haspopup="listbox" aria-expanded="${effortOpen}"${busyAttr}>`,
    `          <span class="dim">${esc(t('followupEffortLabel'))}</span>`,
    `          <span class="ellipsis quick-val" data-testid="followup-effort-val">${esc(effectiveEffort ? fmtEffort(effectiveEffort, state.lang) : t('followupEffortDefault'))}</span>`,
    `          ${CHEV_DOWN_SVG}`,
    '        </button>',
    effortMenuHtml,
    '      </div>',
    '      <div class="quick-field">',
    `        <button type="button" class="pill quick-trigger" data-action="toggle-quick-menu" data-menu="followup-sandbox" data-testid="followup-sandbox-trigger" aria-haspopup="listbox" aria-expanded="${sandboxOpen}"${sandboxDisabledAttr}>`,
    `          <span class="dim">${esc(t('followupSandboxLabel'))}</span>`,
    `          <span class="ellipsis quick-val" data-testid="followup-sandbox-val">${esc(fmtSandbox(effectiveSandbox, state.lang))}</span>`,
    `          ${CHEV_DOWN_SVG}`,
    '        </button>',
    sandboxMenuHtml,
    '      </div>',
    '    </div>',
    '    <div class="composer-acts">',
    `      ${composerActHtml}`,
    '    </div>',
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');

  return [
    noteHtml,
    composerHtml,
  ].filter(Boolean).join('\n');
}

function renderPendingApprovalCard(ap: PendingApproval, state: AppState, t: Translator): ReconcileItem {
  const deciding = Boolean(state.approvalsDecidingIds?.has(ap.id));
  const waitedText = t('approvalWaited', approvalElapsedSec(ap));
  const isBrowser = isBrowserApproval(ap);
  const titleText = isBrowser ? browserApprovalLabel(ap, t) : t('approvalPendingTitle');
  const allowText = t(isBrowser ? 'browserApprovalAllowOnce' : 'approvalAllowOnce');
  const decidingText = t(isBrowser ? 'browserApprovalDeciding' : 'approvalDeciding');
  const actsHtml = deciding
    ? `<span class="approval-card-deciding shimmer-text">${esc(decidingText)}</span>`
    : [
        `    <button type="button" class="btn-xs btn-primary" data-action="decide-approval" data-decision="allowed-once" data-run-id="${esc(ap.run_id)}" data-approval-id="${esc(ap.id)}" data-testid="approval-allow-${esc(ap.id)}">${esc(allowText)}</button>`,
        `    <button type="button" class="quiet-btn" data-action="decide-approval" data-decision="rejected" data-run-id="${esc(ap.run_id)}" data-approval-id="${esc(ap.id)}" data-testid="approval-reject-${esc(ap.id)}">${esc(t('approvalReject'))}</button>`,
      ].join('\n');
  const html = [
    `<div class="approval-card" data-testid="approval-card-${esc(ap.id)}" data-approval-id="${esc(ap.id)}">`,
    '  <div class="approval-card-head">',
    `    <span class="approval-card-title">${SHIELD_SVG}<span class="shimmer-text">${esc(titleText)}</span>${isBrowser ? '' : `<code class="mono">${esc(ap.tool_name)}</code>`}</span>`,
    `    <span class="approval-card-ttl num" data-approval-since="${esc(ap.created_at)}">${esc(waitedText)}</span>`,
    '  </div>',
    isBrowser
      ? `  <div class="approval-card-reason dim">${esc(t('browserApprovalHint'))}</div>`
      : (ap.reason ? `  <div class="approval-card-reason">${esc(ap.reason)}</div>` : ''),
    ap.command ? `  <pre class="approval-card-cmd mono">${esc(ap.command)}</pre>` : '',
    '  <div class="approval-card-acts">',
    actsHtml,
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
  return {
    key: `approval:${ap.run_id}:${ap.id}`,
    sig: `${ap.id}:${ap.command || ''}:${ap.reason || ''}:${deciding ? '1' : '0'}:${state.lang}`,
    html,
  };
}

export function renderLightboxHtml(state: AppState, t: Translator): string {
  const lb = state.lightbox;
  if (!lb || !Array.isArray(lb.items) || lb.items.length === 0) return '';
  const idx = Math.max(0, Math.min(lb.index, lb.items.length - 1));
  const item = lb.items[idx];
  const hasMulti = lb.items.length > 1;
  const copied = item.path && state.copiedKey === `lb:${item.path}`;
  return [
    '<div class="lightbox-backdrop" data-action="close-lightbox" data-testid="image-lightbox" role="dialog" aria-modal="true">',
    '  <div class="lightbox-dialog">',
    '    <div class="lightbox-top">',
    `      <span class="lightbox-title ellipsis">${esc(item.alt || 'image')}</span>`,
    hasMulti ? `      <span class="lightbox-counter num">${idx + 1} / ${lb.items.length}</span>` : '',
    `      <button type="button" class="icon-btn lightbox-close" data-action="close-lightbox" data-testid="lightbox-close-btn" aria-label="${esc(t('lightboxClose'))}" title="${esc(t('lightboxClose'))}">${CROSS_SVG}</button>`,
    '    </div>',
    '    <div class="lightbox-stage">',
    hasMulti ? `      <button type="button" class="icon-btn lightbox-nav is-prev" data-action="lightbox-prev" data-testid="lightbox-prev-btn" aria-label="${esc(t('lightboxPrev'))}">${CHEV_LEFT_SVG}</button>` : '',
    `      <img class="lightbox-img" src="${esc(item.src)}" alt="${esc(item.alt || 'image')}">`,
    hasMulti ? `      <button type="button" class="icon-btn lightbox-nav is-next" data-action="lightbox-next" data-testid="lightbox-next-btn" aria-label="${esc(t('lightboxNext'))}">${CHEV_RIGHT_SVG}</button>` : '',
    '    </div>',
    (item.path || item.meta) ? [
      '    <div class="lightbox-foot">',
      item.path ? `      <code class="lightbox-path mono ellipsis" title="${esc(item.path)}">${esc(item.path)}</code>` : '<span></span>',
      '      <div class="lightbox-foot-r">',
      item.meta ? `        <span class="dim num">${esc(item.meta)}</span>` : '',
      item.path ? `        <button type="button" class="btn-xs" data-copy-text="${esc(item.path)}" data-copy-key="lb:${esc(item.path)}" data-copied="${copied ? 'true' : 'false'}">${esc(copied ? t('copied') : t('copyPath'))}</button>` : '',
      '      </div>',
      '    </div>',
    ].filter(Boolean).join('\n') : '',
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}
