import { esc } from '../api.js';
import type { Translator } from '../i18n.js';
import { ARROW_UP_RIGHT_SVG, CHEV_LEFT_SVG, CHEV_RIGHT_SVG, IMAGE_SVG, REFRESH_SVG } from '../icons.js';
import type { AppState, BrowserTabSnapshot, StreamEvent } from '../types.js';

export function isBlankBrowserUrl(url: string): boolean {
  return !url || url === 'about:blank';
}

export function browserFrameSrc(frame: BrowserTabSnapshot['latest_frame']): string {
  return frame?.data_base64 ? `data:${frame.mime || 'image/jpeg'};base64,${frame.data_base64}` : '';
}

function isBrowserToolEvent(ev: Pick<StreamEvent, 'kind' | 'tool' | 'command' | 'title'>): boolean {
  const tool = String(ev.tool || '').trim().toLowerCase();
  const cmd = String(ev.command || '').trim();
  const ttl = String(ev.title || '').trim();
  return /^mcp__chrome__/i.test(tool)
    || /^mcp__chrome__/i.test(cmd)
    || /^mcp__chrome__/i.test(ttl)
    || /^(?:browse\b|screenshot\b|snapshot page\b|browser\s*·)/i.test(cmd)
    || /^(?:browser\b|browse\b|screenshot\b|snapshot page\b)/i.test(ttl);
}

export function hasInFlightBrowserTool(
  events: Pick<StreamEvent, 'kind' | 'tool' | 'command' | 'title' | 'exit_code'>[],
): boolean {
  let pendingStarts = 0;
  for (const ev of events) {
    if (!isBrowserToolEvent(ev)) continue;
    if (ev.kind === 'command') {
      if (ev.exit_code === null || ev.exit_code === undefined) pendingStarts += 1;
    } else if (ev.kind === 'command_output') {
      if (ev.exit_code === null || ev.exit_code === undefined) return true;
      if (pendingStarts > 0) pendingStarts -= 1;
    }
  }
  return pendingStarts > 0;
}

export function isLiveBrowserSessionVisible(
  session: BrowserTabSnapshot,
  options?: {
    events?: Pick<StreamEvent, 'kind' | 'tool' | 'command' | 'title' | 'exit_code'>[];
    isRunning?: boolean;
  },
): boolean {
  if (session.mode !== 'agent') return true;
  if (!isBlankBrowserUrl(session.url)) return true;
  return Boolean(session.loading) || Boolean(options?.isRunning && hasInFlightBrowserTool(options?.events ?? []));
}

function browserSessionPriority(session: BrowserTabSnapshot, preferredSessionId?: string): number {
  let score = 0;
  if (session.mode === 'paused_handoff') score += 1000;
  else if (session.mode === 'human_takeover') score += 900;
  if (!isBlankBrowserUrl(session.url)) score += 100;
  if (preferredSessionId && session.session_id === preferredSessionId) score += 20;
  if (session.loading) score += 10;
  return score;
}

export function findLiveBrowserSession(
  state: AppState,
  runId: string,
  preferredSessionId?: string,
  options?: {
    events?: Pick<StreamEvent, 'kind' | 'tool' | 'command' | 'title' | 'exit_code'>[];
    isRunning?: boolean;
    onlyVisible?: boolean;
  },
): BrowserTabSnapshot | undefined {
  const map = state.browserSessions;
  if (!map) return undefined;
  const candidates: BrowserTabSnapshot[] = [];
  const seen = new Set<string>();
  const add = (sess?: BrowserTabSnapshot) => {
    if (!sess || seen.has(sess.session_id)) return;
    if (options?.onlyVisible && !isLiveBrowserSessionVisible(sess, options)) return;
    seen.add(sess.session_id);
    candidates.push(sess);
  };
  if (preferredSessionId && map[preferredSessionId]) {
    add(map[preferredSessionId]);
  }
  if (runId) {
    for (const s of Object.values(map)) {
      if (s.run_id === runId) add(s);
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => {
    const diff = browserSessionPriority(b, preferredSessionId) - browserSessionPriority(a, preferredSessionId);
    if (diff !== 0) return diff;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
  return candidates[0];
}

export interface FormattedCursorState {
  leftPct: string;
  topPct: string;
  action: string;
  thinking: boolean;
  label: string;
  ts: string;
}

export function formatCursorState(session: BrowserTabSnapshot, t: Translator): FormattedCursorState | null {
  const cur = session.cursor;
  if (!cur || session.mode !== 'agent') return null;
  const w = session.latest_frame?.width || 1280;
  const h = session.latest_frame?.height || 800;
  const left = Math.max(0.5, Math.min(98.5, (cur.x / Math.max(1, w)) * 100));
  const top = Math.max(0.5, Math.min(97.5, (cur.y / Math.max(1, h)) * 100));
  const target = (cur.label || '').trim();
  const label = cur.thinking
    ? t('browserThinkingCursor')
    : cur.action === 'click'
      ? (target ? `${t('browserCursorClick')} ${target}` : t('browserCursorClick'))
      : cur.action === 'type'
        ? (target ? `${t('browserCursorType')} ${target}` : t('browserCursorType'))
        : cur.action === 'scroll'
          ? t('browserCursorScroll')
          : target;
  return {
    leftPct: left.toFixed(1),
    topPct: top.toFixed(1),
    action: cur.action,
    thinking: Boolean(cur.thinking),
    label,
    ts: cur.ts || '',
  };
}

export function renderCursorPillHtml(formatted: FormattedCursorState): string {
  if (!formatted.label) return '';
  return formatted.thinking
    ? `<span class="browser-cursor-pill is-thinking"><span class="browser-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span class="browser-cursor-text shimmer-text">${esc(formatted.label)}</span></span>`
    : `<span class="browser-cursor-pill"><span class="browser-cursor-text">${esc(formatted.label)}</span></span>`;
}

function renderLiveCursorHtml(session: BrowserTabSnapshot, t: Translator): string {
  const formatted = formatCursorState(session, t);
  if (!formatted) return '';
  const pillHtml = renderCursorPillHtml(formatted);
  const clicking = !formatted.thinking && formatted.action === 'click';
  return [
    `<div class="browser-live-cursor${clicking ? ' is-clicking' : ''}" data-testid="browser-live-cursor" data-cursor-ts="${esc(formatted.ts)}" data-cursor-action="${esc(formatted.action)}" style="left:${formatted.leftPct}%;top:${formatted.topPct}%;" aria-hidden="true">`,
    clicking ? '  <span class="browser-cursor-ripple" aria-hidden="true"></span>' : '',
    '  <svg class="browser-cursor-arrow" width="18" height="18" viewBox="0 0 18 18"><path d="M3 2l11.2 5.9-4.8 1.4-2.2 4.7L3 2z" fill="var(--accent)" stroke="#ffffff" stroke-width="1.35" stroke-linejoin="round"/></svg>',
    pillHtml ? `  ${pillHtml}` : '',
    '</div>',
  ].filter(Boolean).join('');
}

export function renderLiveBrowserViewportHtml(options: {
  runId: string;
  cardKey: string;
  session: BrowserTabSnapshot;
  interactive: boolean;
  awaiting?: boolean;
  urlDraft?: string;
  t: Translator;
}): string {
  const { cardKey, session, interactive, awaiting = false, urlDraft, t } = options;
  const sid = session.session_id;
  const isAgent = session.mode === 'agent';
  const isTakeover = session.mode === 'human_takeover';
  const isHandoff = session.mode === 'paused_handoff';
  const showControls = interactive || !isAgent;
  const frame = session.latest_frame;
  const waitingForPage = isAgent && isBlankBrowserUrl(session.url);
  const frameSrc = waitingForPage ? '' : browserFrameSrc(frame);
  const urlValue = urlDraft !== undefined ? urlDraft : (session.url || '');

  const bannerHtml = isHandoff
    ? [
        '<div class="browser-handoff-banner" data-testid="browser-handoff-banner">',
        `  <span class="ellipsis">${esc(session.handoff_reason || t('browserHandoffBanner'))}</span>`,
        `  <button type="button" class="btn-xs btn-primary" data-action="browser-takeover-resume" data-browser-session-id="${esc(sid)}" data-testid="browser-resume-btn">${esc(t('browserHandoffContinue'))}</button>`,
        '</div>',
      ].join('\n')
    : isTakeover
      ? [
          '<div class="browser-takeover-banner" data-testid="browser-takeover-banner">',
          `  <span class="ellipsis">${esc(t('browserTakeoverBanner'))}</span>`,
          `  <button type="button" class="btn-xs" data-action="browser-takeover-resume" data-browser-session-id="${esc(sid)}" data-testid="browser-resume-btn">${esc(t('browserResumeAi'))}</button>`,
          '</div>',
        ].join('\n')
      : '';

  const toolbarHtml = showControls
    ? [
        '<div class="browser-toolbar" data-testid="browser-toolbar">',
        '  <div class="browser-toolbar-nav">',
        `    <button type="button" class="icon-btn browser-nav-btn" data-action="browser-nav" data-nav-action="back" data-browser-session-id="${esc(sid)}" title="${esc(t('browserBack'))}" aria-label="${esc(t('browserBack'))}">${CHEV_LEFT_SVG}</button>`,
        `    <button type="button" class="icon-btn browser-nav-btn" data-action="browser-nav" data-nav-action="forward" data-browser-session-id="${esc(sid)}" title="${esc(t('browserForward'))}" aria-label="${esc(t('browserForward'))}">${CHEV_RIGHT_SVG}</button>`,
        `    <button type="button" class="icon-btn browser-nav-btn" data-action="browser-nav" data-nav-action="reload" data-browser-session-id="${esc(sid)}" title="${esc(t('browserReload'))}" aria-label="${esc(t('browserReload'))}">${REFRESH_SVG}</button>`,
        '  </div>',
        `  <input type="text" class="browser-nav-input mono" data-browser-url-input="${esc(sid)}" value="${esc(urlValue)}" placeholder="https://..." aria-label="URL">`,
        '  <div class="browser-toolbar-acts">',
        `    <button type="button" class="icon-btn browser-nav-btn" data-action="browser-capture-chat" data-browser-session-id="${esc(sid)}" title="${esc(t('browserCaptureChat'))}" aria-label="${esc(t('browserCaptureChat'))}">${IMAGE_SVG}</button>`,
        session.url ? `    <button type="button" class="icon-btn browser-nav-btn" data-action="open-external-url" data-url="${esc(session.url)}" title="${esc(t('browserOpenExternal'))}" aria-label="${esc(t('browserOpenExternal'))}">${ARROW_UP_RIGHT_SVG}</button>` : '',
        '  </div>',
        '</div>',
      ].filter(Boolean).join('\n')
    : '';

  const controlFoot = isAgent
    ? `<button type="button" class="browser-stop-btn" data-action="browser-takeover-stop" data-browser-session-id="${esc(sid)}" data-browser-card-key="${esc(cardKey)}" data-testid="browser-stop-btn"><span class="browser-stop-ico" aria-hidden="true"></span><span>${esc(t('browserStopTakeover'))}</span></button>`
    : '';

  const frameW = frame?.width || 1280;
  const frameH = frame?.height || 800;
  const awaitVeilHtml = awaiting
    ? `<div class="browser-await-veil" aria-hidden="true"><span class="browser-cursor-pill is-thinking"><span class="browser-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span class="browser-cursor-text">${esc(t('browserApprovalVeil'))}</span></span></div>`
    : '';
  const stageHtml = frameSrc
    ? [
        `<div class="browser-live-stage${awaiting ? ' is-awaiting' : ''}${showControls ? ' is-interactive' : ''}">`,
        `  <div class="browser-live-surface" data-browser-canvas="${esc(sid)}" data-frame-w="${frameW}" data-frame-h="${frameH}"${showControls ? ' tabindex="0"' : ''}>`,
        `    <img class="browser-live-frame" src="${esc(frameSrc)}" data-frame-ts="${esc(frame?.ts || '')}" alt="${esc(session.title || session.url || 'Browser live view')}" draggable="false">`,
        awaiting ? '' : renderLiveCursorHtml(session, t),
        '  </div>',
        awaitVeilHtml,
        controlFoot ? `  <div class="browser-live-foot">${controlFoot}</div>` : '',
        '</div>',
      ].filter(Boolean).join('\n')
    : [
        `<div class="browser-live-stage${waitingForPage ? ' is-waiting' : ''}${awaiting ? ' is-awaiting' : ''}${showControls ? ' is-interactive' : ''}" data-browser-canvas="${esc(sid)}" data-frame-w="${frameW}" data-frame-h="${frameH}"${showControls ? ' tabindex="0"' : ''}>`,
        awaiting ? '' : `  <div class="browser-vp-skel"><span class="browser-thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span>${esc(t('browserLiveWaiting'))}</span></div>`,
        awaiting ? '' : renderLiveCursorHtml(session, t),
        awaitVeilHtml,
        controlFoot ? `  <div class="browser-live-foot">${controlFoot}</div>` : '',
        '</div>',
      ].filter(Boolean).join('\n');

  return [
    bannerHtml,
    toolbarHtml,
    stageHtml,
  ].filter(Boolean).join('\n');
}
