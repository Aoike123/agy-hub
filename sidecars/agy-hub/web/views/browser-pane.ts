import { esc } from '../api.js';
import type { Translator } from '../i18n.js';
import { ARROW_UP_RIGHT_SVG, CHEV_LEFT_SVG, CHEV_RIGHT_SVG, IMAGE_SVG } from '../icons.js';
import type { AppState, BrowserTabSnapshot } from '../types.js';

export function findLiveBrowserSession(
  state: AppState,
  runId: string,
  preferredSessionId?: string,
): BrowserTabSnapshot | undefined {
  const map = state.browserSessions;
  if (!map) return undefined;
  if (preferredSessionId && map[preferredSessionId]) {
    return map[preferredSessionId];
  }
  const list = Object.values(map);
  if (runId) {
    const byRun = list.find((s) => s.run_id === runId);
    if (byRun) return byRun;
  }
  return undefined;
}

function renderLiveCursorHtml(session: BrowserTabSnapshot, t: Translator): string {
  const cur = session.cursor;
  if (!cur || session.mode !== 'agent') return '';
  const w = session.latest_frame?.width || 1280;
  const h = session.latest_frame?.height || 800;
  const leftPct = Math.max(2, Math.min(96, (cur.x / Math.max(1, w)) * 100));
  const topPct = Math.max(2, Math.min(94, (cur.y / Math.max(1, h)) * 100));
  const label = cur.thinking ? t('browserThinkingCursor') : (cur.label || cur.action);
  return [
    `<div class="browser-live-cursor" data-testid="browser-live-cursor" style="left:${leftPct.toFixed(1)}%;top:${topPct.toFixed(1)}%;" aria-hidden="true">`,
    '  <svg class="browser-cursor-arrow" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M2.5 1.8l10.2 5.4-4.5 1.3-2 4.3-3.7-11z"/></svg>',
    label ? `  <span class="browser-cursor-pill${cur.thinking ? ' is-thinking' : ''}">${esc(label)}</span>` : '',
    '</div>',
  ].filter(Boolean).join('');
}

export function renderLiveBrowserViewportHtml(options: {
  runId: string;
  cardKey: string;
  session: BrowserTabSnapshot;
  interactive: boolean;
  urlDraft?: string;
  t: Translator;
}): string {
  const { cardKey, session, interactive, urlDraft, t } = options;
  const sid = session.session_id;
  const isAgent = session.mode === 'agent';
  const isTakeover = session.mode === 'human_takeover';
  const isHandoff = session.mode === 'paused_handoff';
  const showControls = interactive || !isAgent;
  const frame = session.latest_frame;
  const frameSrc = frame?.data_base64 ? `data:${frame.mime || 'image/jpeg'};base64,${frame.data_base64}` : '';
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
        `    <button type="button" class="icon-btn browser-nav-btn" data-action="browser-nav" data-nav-action="reload" data-browser-session-id="${esc(sid)}" title="${esc(t('browserReload'))}" aria-label="${esc(t('browserReload'))}">↻</button>`,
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
    ? `<button type="button" class="browser-stop-btn" data-action="browser-takeover-stop" data-browser-session-id="${esc(sid)}" data-browser-card-key="${esc(cardKey)}" data-testid="browser-stop-btn">${esc(t('browserStopTakeover'))}</button>`
    : '';

  const stageHtml = [
    `<div class="browser-live-stage${showControls ? ' is-interactive' : ''}" data-browser-canvas="${esc(sid)}" data-frame-w="${frame?.width || 1280}" data-frame-h="${frame?.height || 800}"${showControls ? ' tabindex="0"' : ''}>`,
    frameSrc
      ? `  <img class="browser-live-frame" src="${esc(frameSrc)}" alt="${esc(session.title || session.url || 'Browser live view')}" draggable="false">`
      : `  <div class="browser-vp-skel">${esc(t('browserLiveWaiting'))}</div>`,
    renderLiveCursorHtml(session, t),
    controlFoot ? `  <div class="browser-live-foot">${controlFoot}</div>` : '',
    '</div>',
  ].filter(Boolean).join('\n');

  return [
    bannerHtml,
    toolbarHtml,
    stageHtml,
  ].filter(Boolean).join('\n');
}
