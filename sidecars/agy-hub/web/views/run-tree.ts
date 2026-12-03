import { esc } from '../api.js';
import {
  fmtEffortMeta,
  fmtRelativeTime,
  fmtRunStatus,
  liveDurSpan,
  shortSessionId,
  type Translator,
} from '../i18n.js';
import { CHECK_SVG, CHEV_SVG, CROSS_SVG, FOLDER_SVG, STOP_SVG } from '../icons.js';
import {
  normalizeWorkspacePath,
  resolveRootConversationId,
  runMatchesWorkspaces,
  sessionInWorkspaces,
  sessionMatchesFilters,
} from '../scope.js';
import type { AppState, Lang, RunStatus, SessionTreeNode } from '../types.js';

const UNLINKED_GROUP_KEY = '__unlinked__';
const UNLINKED_PROJECT_KEY = '__no_project__';

function renderStatusDot(status: RunStatus, lang: Lang): string {
  const label = fmtRunStatus(status, lang);
  if (status === 'running') {
    return `<span class="sdot is-running" title="${esc(label)}"><span class="ring-pulse" aria-hidden="true"></span></span>`;
  }
  const cls =
    status === 'error'
      ? 'is-error'
      : status === 'timeout'
        ? 'is-timeout'
        : status === 'cancelled'
          ? 'is-cancelled'
          : 'is-completed';
  return `<span class="sdot ${cls}" title="${esc(label)}" aria-label="${esc(label)}"></span>`;
}

export function primarySessionConversationId(sess: SessionTreeNode): string {
  const runs = Array.isArray(sess.runs) ? sess.runs : [];
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const cid = String(runs[i]?.conversation_id || '').trim();
    if (cid) return cid;
  }
  for (const cid of sess.conversation_ids || []) {
    const trimmed = String(cid || '').trim();
    if (trimmed) return trimmed;
  }
  return '';
}

export function resolveConversationDisplay(
  rawCid: string,
  state: Pick<AppState, 'conversationId' | 'conversations'>,
  t: Translator
): {
  cid: string;
  rootId: string;
  title: string;
  projectName: string;
  isCurrent: boolean;
  isSubagent: boolean;
} {
  const cid = String(rawCid || '').trim();
  const currentRoot = resolveRootConversationId(state.conversationId, state.conversations);
  if (!cid) {
    return {
      cid: '',
      rootId: '',
      title: t('agyUnlinkedGroup'),
      projectName: '',
      isCurrent: false,
      isSubagent: false,
    };
  }
  const rootId = resolveRootConversationId(cid, state.conversations);
  const direct = state.conversations?.[cid];
  const rootInfo = state.conversations?.[rootId];
  const title = rootInfo?.title || direct?.title || t('agyConvFallback', shortSessionId(rootId || cid));
  const projectName = rootInfo?.project_name || direct?.project_name || '';
  const isCurrent = Boolean(currentRoot && rootId && rootId === currentRoot);
  const isSubagent = Boolean(direct?.is_subagent);
  return { cid, rootId, title, projectName, isCurrent, isSubagent };
}

interface ConversationGroup {
  key: string;
  rootId: string;
  title: string;
  projectName: string;
  isCurrent: boolean;
  hasRunning: boolean;
  latestTimestamp: string;
  sessions: SessionTreeNode[];
}

interface ProjectGroup {
  key: string;
  title: string;
  cd: string;
  isCurrent: boolean;
  hasCurrentConv: boolean;
  hasRunning: boolean;
  latestTimestamp: string;
  sessionCount: number;
  sessions: SessionTreeNode[];
  convGroups: ConversationGroup[];
}

function pathBasename(rawPath: string): string {
  const cleaned = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function resolveSessionCd(sess: SessionTreeNode): string {
  const direct = String(sess.cd || '').trim();
  if (direct) return direct;
  const runs = Array.isArray(sess.runs) ? sess.runs : [];
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const cd = String(runs[i]?.cd || '').trim();
    if (cd) return cd;
  }
  return '';
}

function resolveProjectDisplay(
  sess: SessionTreeNode,
  state: Pick<AppState, 'conversationId' | 'conversations' | 'workspaceUris'>,
  t: Translator
): { key: string; title: string; cd: string; isCurrent: boolean } {
  const rawCid = primarySessionConversationId(sess);
  const convMeta = resolveConversationDisplay(rawCid, state, t);
  const rawCd = resolveSessionCd(sess);

  const wsNames = new Map<string, string>();
  for (const ws of state.workspaceUris || []) {
    const base = pathBasename(normalizeWorkspacePath(ws) || ws);
    if (base) wsNames.set(base.toLowerCase(), base);
  }

  let title = convMeta.projectName.trim();
  let matchedWorkspace = false;
  if (!title && rawCd) {
    for (const ws of state.workspaceUris || []) {
      if (runMatchesWorkspaces(rawCd, [ws])) {
        title = pathBasename(ws) || pathBasename(normalizeWorkspacePath(ws));
        matchedWorkspace = true;
        break;
      }
    }
    if (!title) {
      title = pathBasename(rawCd);
    }
  }

  if (!title) {
    return {
      key: UNLINKED_PROJECT_KEY,
      title: t('agyUnlinkedProject'),
      cd: rawCd,
      isCurrent: false,
    };
  }

  const key = title.toLowerCase();
  const isCurrent = Boolean(
    matchedWorkspace
    || wsNames.has(key)
    || (!convMeta.projectName.trim() && sessionInWorkspaces(sess, state.workspaceUris))
  );
  return { key, title, cd: rawCd, isCurrent };
}

function groupSessionsByConversation(
  sessions: SessionTreeNode[],
  state: Pick<AppState, 'conversationId' | 'conversations'>,
  t: Translator
): ConversationGroup[] {
  const groups = new Map<string, ConversationGroup>();
  for (const sess of sessions) {
    const rawCid = primarySessionConversationId(sess);
    const meta = resolveConversationDisplay(rawCid, state, t);
    const key = meta.rootId || UNLINKED_GROUP_KEY;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        rootId: meta.rootId,
        title: meta.title,
        projectName: meta.projectName,
        isCurrent: meta.isCurrent,
        hasRunning: false,
        latestTimestamp: sess.latest_timestamp || '',
        sessions: [],
      };
      groups.set(key, group);
    }
    group.sessions.push(sess);
    if (sess.status === 'running') group.hasRunning = true;
    if ((sess.latest_timestamp || '') > group.latestTimestamp) {
      group.latestTimestamp = sess.latest_timestamp || '';
    }
  }

  return Array.from(groups.values()).sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    const aUnlinked = a.key === UNLINKED_GROUP_KEY ? 1 : 0;
    const bUnlinked = b.key === UNLINKED_GROUP_KEY ? 1 : 0;
    if (aUnlinked !== bUnlinked) return aUnlinked - bUnlinked;
    if (a.hasRunning !== b.hasRunning) return a.hasRunning ? -1 : 1;
    if (a.latestTimestamp !== b.latestTimestamp) {
      return a.latestTimestamp < b.latestTimestamp ? 1 : -1;
    }
    return 0;
  });
}

function groupSessionsByProject(
  sessions: SessionTreeNode[],
  state: Pick<AppState, 'conversationId' | 'conversations' | 'workspaceUris'>,
  t: Translator
): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const sess of sessions) {
    const proj = resolveProjectDisplay(sess, state, t);
    let grp = groups.get(proj.key);
    if (!grp) {
      grp = {
        key: proj.key,
        title: proj.title,
        cd: proj.cd,
        isCurrent: proj.isCurrent,
        hasCurrentConv: false,
        hasRunning: false,
        latestTimestamp: sess.latest_timestamp || '',
        sessionCount: 0,
        sessions: [],
        convGroups: [],
      };
      groups.set(proj.key, grp);
    }
    grp.sessions.push(sess);
    grp.sessionCount += 1;
    if (proj.isCurrent) grp.isCurrent = true;
    if (!grp.cd && proj.cd) grp.cd = proj.cd;
    if (sess.status === 'running') grp.hasRunning = true;
    if ((sess.latest_timestamp || '') > grp.latestTimestamp) {
      grp.latestTimestamp = sess.latest_timestamp || '';
    }
  }

  for (const grp of groups.values()) {
    grp.convGroups = groupSessionsByConversation(grp.sessions, state, t);
    grp.hasCurrentConv = grp.convGroups.some((c) => c.isCurrent);
  }

  return Array.from(groups.values()).sort((a, b) => {
    if (a.hasCurrentConv !== b.hasCurrentConv) return a.hasCurrentConv ? -1 : 1;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    const aUnlinked = a.key === UNLINKED_PROJECT_KEY ? 1 : 0;
    const bUnlinked = b.key === UNLINKED_PROJECT_KEY ? 1 : 0;
    if (aUnlinked !== bUnlinked) return aUnlinked - bUnlinked;
    if (a.hasRunning !== b.hasRunning) return a.hasRunning ? -1 : 1;
    if (a.latestTimestamp !== b.latestTimestamp) {
      return a.latestTimestamp < b.latestTimestamp ? 1 : -1;
    }
    return 0;
  });
}

export function getFilteredSessions(state: AppState): SessionTreeNode[] {
  const filtered = state.sessions.filter((s) => sessionMatchesFilters(s, state));
  const currentRoot = resolveRootConversationId(state.conversationId, state.conversations);
  return [...filtered].sort((a, b) => {
    if (state.scopeFilter !== 'conversation') {
      const aRoot = resolveRootConversationId(primarySessionConversationId(a), state.conversations);
      const bRoot = resolveRootConversationId(primarySessionConversationId(b), state.conversations);
      const aCur = Boolean(currentRoot && aRoot && aRoot === currentRoot);
      const bCur = Boolean(currentRoot && bRoot && bRoot === currentRoot);
      if (aCur !== bCur) return aCur ? -1 : 1;
    }
    const aRun = a.status === 'running' ? 0 : 1;
    const bRun = b.status === 'running' ? 0 : 1;
    if (aRun !== bRun) return aRun - bRun;
    return 0;
  });
}

function renderSessionItemHtml(
  sess: SessionTreeNode,
  state: AppState,
  t: Translator
): string {
  const runs = Array.isArray(sess.runs) ? sess.runs : [];
  const multiTurn = runs.length > 1;
  const targetRunId = sess.latest_run_id || runs[runs.length - 1]?.run_id || '';
  const isActive = state.mobilePane === 'detail'
    && (state.selectedRunId === targetRunId
      || runs.some((r) => r.run_id === state.selectedRunId));

  const latestTurn = runs[runs.length - 1];
  const backendId = sess.backend || latestTurn?.backend || '';
  const engineName = backendId === 'dsh' ? 'DSH' : backendId === 'codex' ? 'Codex' : '';
  const latestModel = latestTurn?.model || '';
  const engineModelTag = engineName && latestModel
    ? `${engineName} · ${latestModel}`
    : (engineName || latestModel);
  const gwId = sess.gateway_id || latestTurn?.gateway_id || '';
  const gwDisplay = gwId && gwId !== 'codex-native'
    ? (state.gateways.find((g) => g.id === gwId)?.name || gwId)
    : '';
  const convMeta = resolveConversationDisplay(primarySessionConversationId(sess), state, t);
  const runningTurn = runs.find((r) => r.status === 'running');
  const finishedSumMs = runs.reduce(
    (acc, r) => (r.status === 'running' ? acc : acc + (r.duration_ms || 0)),
    0
  );
  const durHtml = runningTurn
    ? liveDurSpan(runningTurn, finishedSumMs, state.lang)
    : liveDurSpan(
        { status: 'completed', duration_ms: runs.length > 0 ? finishedSumMs : (sess.total_duration_ms || 0) },
        0,
        state.lang
      );
  const agoLabel = fmtRelativeTime(sess.latest_timestamp, t);
  const latestEffort = latestTurn?.reasoning_effort
    ? fmtEffortMeta(latestTurn.reasoning_effort, state.lang)
    : '';
  const filesLabel = sess.changed_files_count > 0 ? t('filesChanged', sess.changed_files_count) : '';
  const sid = sess.session_id || '';
  const shortSid = shortSessionId(sid);

  const confirmingCancel = Boolean(runningTurn && state.cancelConfirmRunId === runningTurn.run_id);
  const cancelling = Boolean(runningTurn && state.cancellingRunId === runningTurn.run_id);
  const stopBtnHtml = runningTurn
    ? confirmingCancel
      ? `<span class="inline-confirm"><button type="button" class="icon-btn stop-confirm-btn" data-action="confirm-cancel-run" data-run-id="${esc(runningTurn.run_id)}" data-testid="list-confirm-stop-${esc(runningTurn.run_id)}" title="${esc(cancelling ? t('stopping') : t('confirmStop'))}" aria-label="${esc(t('confirmStop'))}"${cancelling ? ' disabled' : ''}>${CHECK_SVG}</button><button type="button" class="icon-btn stop-abort-btn" data-action="abort-cancel-run" title="${esc(t('cancelStop'))}" aria-label="${esc(t('cancelStop'))}">${CROSS_SVG}</button></span>`
      : `<button type="button" class="icon-btn stop-icon-btn" data-action="request-cancel-run" data-run-id="${esc(runningTurn.run_id)}" data-testid="list-stop-${esc(runningTurn.run_id)}" title="${esc(t('stopRun'))}" aria-label="${esc(t('stopRun'))}">${STOP_SVG}</button>`
    : '';

  const subBits = [
    engineModelTag,
    gwDisplay,
    convMeta.isSubagent ? t('agySubagentBadge') : '',
    latestEffort,
    multiTurn ? t('turnsCount', runs.length) : '',
    filesLabel,
  ].filter(Boolean);
  const prefixText = subBits.join(' · ');
  const agoHtml = sess.latest_timestamp
    ? `<span class="row-ago" data-relative-ts="${esc(sess.latest_timestamp)}">${esc(agoLabel)}</span>`
    : '';
  const subInnerHtml = [prefixText ? esc(prefixText) : '', agoHtml].filter(Boolean).join(' · ');

  const isRunning = sess.status === 'running' || Boolean(runningTurn);
  const rowCls = [
    'session-row',
    isActive ? 'is-active' : '',
  ].filter(Boolean).join(' ');

  const actionsHtml = [
    durHtml ? `<span class="row-dur">${durHtml}</span>` : '',
    stopBtnHtml,
  ].filter(Boolean).join('');

  return [
    `<li class="session-item" data-session-key="${esc(sess.session_key)}" data-testid="session-${esc(sess.session_key)}">`,
    `  <div class="${rowCls}" role="button" tabindex="0" data-run-id="${esc(targetRunId)}" data-session-row="${esc(sess.session_key)}">`,
    '    <div class="session-content">',
    '      <div class="session-main">',
    `        ${renderStatusDot(sess.status, state.lang)}`,
    `        <span class="row-title ellipsis${isRunning ? ' shimmer-text' : ''}">${esc(sess.title || shortSid || targetRunId)}</span>`,
    '      </div>',
    '      <div class="session-sub">',
    `        <span class="ellipsis">${subInnerHtml}</span>`,
    '      </div>',
    '    </div>',
    actionsHtml ? `    <div class="session-actions">${actionsHtml}</div>` : '',
    '  </div>',
    '</li>',
  ].filter(Boolean).join('\n');
}

function renderActiveConversationBar(state: AppState, t: Translator): string {
  if (state.scopeFilter !== 'conversation' || !state.conversationId) return '';
  const meta = resolveConversationDisplay(state.conversationId, state, t);
  const tip = `${meta.title} (${state.conversationId})`;
  return [
    `<div class="conv-group-head agy-conv-bar is-static" data-testid="agy-conv-context" title="${esc(tip)}">`,
    '  <span class="tree-chev-spacer" aria-hidden="true"></span>',
    '  <span class="agy-conv-dot" aria-hidden="true"></span>',
    `  <span class="conv-group-title ellipsis">${esc(meta.title)}</span>`,
    `  <span class="conv-group-meta num">${esc(t('agyCurrentBadge'))}</span>`,
    '</div>',
  ].join('\n');
}

function renderConversationGroupsHtml(
  groups: ConversationGroup[],
  state: AppState,
  t: Translator,
  keyPrefix = ''
): string {
  return groups.map((grp) => {
    const collapseKey = keyPrefix ? `${keyPrefix}${grp.key}` : grp.key;
    const isGroupCollapsed = state.collapsedConvGroups.has(collapseKey);
    const tip = [grp.title, grp.projectName, grp.rootId].filter(Boolean).join(' · ');
    const metaParts: string[] = [];
    if (grp.isCurrent) metaParts.push(t('agyCurrentBadge'));
    metaParts.push(String(grp.sessions.length));
    const itemsHtml = isGroupCollapsed
      ? ''
      : grp.sessions.map((sess) => renderSessionItemHtml(sess, state, t)).join('\n');
    return [
      `<div class="conv-group${grp.isCurrent ? ' is-current' : ''}${isGroupCollapsed ? ' is-collapsed' : ''}" data-testid="conv-group-${esc(grp.key)}">`,
      `  <button type="button" class="conv-group-head" data-action="toggle-conv-group" data-conv-group="${esc(collapseKey)}" aria-expanded="${!isGroupCollapsed}" title="${esc(tip)}">`,
      `    ${CHEV_SVG}`,
      grp.isCurrent ? '    <span class="agy-conv-dot" aria-hidden="true"></span>' : '',
      `    <span class="conv-group-title ellipsis">${esc(grp.title)}</span>`,
      `    <span class="conv-group-meta num">${esc(metaParts.join(' · '))}</span>`,
      '  </button>',
      !isGroupCollapsed ? `  <ul class="session-list is-nested">${itemsHtml}</ul>` : '',
      '</div>',
    ].filter(Boolean).join('\n');
  }).join('\n');
}

export function renderSessionTree(state: AppState, t: Translator): string {
  const filtered = getFilteredSessions(state);
  const count = filtered.length;
  const activeConvBar = renderActiveConversationBar(state, t);

  if (count === 0) {
    const hasAnySessions = state.sessions.length > 0;
    const isScopedNonAll = hasAnySessions && state.scopeFilter !== 'all';
    const emptyTitle = state.scopeFilter === 'conversation' && state.conversationId
      ? t('agyConvEmptyTitle', resolveConversationDisplay(state.conversationId, state, t).title)
      : (hasAnySessions ? t('sessionsFilteredEmpty') : t('sessionsEmpty'));
    return [
      '<section class="pane-sec session-sec" data-testid="session-tree">',
      `  <h2><span class="sec-title-group"><span>${esc(t('sessions'))}</span><span class="hint num">0</span></span><button type="button" class="btn-xs" data-action="open-direct-composer" data-testid="open-direct-btn">${esc(t('directBtn'))}</button></h2>`,
      activeConvBar ? `<div class="conv-groups"><div class="conv-group is-current" data-testid="conv-group-active">${activeConvBar}</div></div>` : '',
      '  <div class="empty-block">',
      `    <p class="empty-title">${esc(emptyTitle)}</p>`,
      !hasAnySessions ? `    <p class="empty-sub">${esc(t('sessionsEmptyHint'))}</p>` : '',
      isScopedNonAll
        ? `    <button type="button" class="btn-xs empty-action-btn" data-scope="all" data-testid="empty-view-all-btn">${esc(t('viewAllScope'))}</button>`
        : `    <button type="button" class="btn-xs btn-primary empty-action-btn" data-action="open-direct-composer">${esc(t('directBtn'))}</button>`,
      '  </div>',
      '</section>',
    ].filter(Boolean).join('\n');
  }

  const runningCount = filtered.reduce(
    (sum, s) => sum + (s.runs || []).filter((r) => r.status === 'running').length,
    0
  );

  let bodyHtml = '';
  if (state.scopeFilter === 'conversation') {
    const itemsHtml = filtered.map((sess) => renderSessionItemHtml(sess, state, t)).join('\n');
    const listHtml = `<ul class="session-list${activeConvBar ? ' is-nested is-conv-child' : ''}">${itemsHtml}</ul>`;
    bodyHtml = activeConvBar
      ? [
          '<div class="conv-groups">',
          '  <div class="conv-group is-current" data-testid="conv-group-active">',
          activeConvBar,
          listHtml,
          '  </div>',
          '</div>',
        ].join('\n')
      : listHtml;
  } else if (state.scopeFilter === 'all') {
    const projects = groupSessionsByProject(filtered, state, t);
    bodyHtml = [
      '<div class="project-groups">',
      ...projects.map((proj) => {
        const isProjCollapsed = state.collapsedProjectGroups.has(proj.key);
        const projMeta: string[] = [];
        if (proj.isCurrent) projMeta.push(t('agyCurrentProjectBadge'));
        projMeta.push(String(proj.sessionCount));
        const tip = [proj.title, proj.cd].filter(Boolean).join(' · ');
        const convHtml = isProjCollapsed
          ? ''
          : renderConversationGroupsHtml(proj.convGroups, state, t, `${proj.key}::`);
        return [
          `<div class="project-group${proj.isCurrent || proj.hasCurrentConv ? ' is-current' : ''}${isProjCollapsed ? ' is-collapsed' : ''}" data-testid="project-group-${esc(proj.key)}">`,
          `  <button type="button" class="project-group-head" data-action="toggle-project-group" data-project-group="${esc(proj.key)}" aria-expanded="${!isProjCollapsed}" title="${esc(tip)}">`,
          `    ${CHEV_SVG}`,
          `    ${FOLDER_SVG}`,
          `    <span class="project-group-title ellipsis">${esc(proj.title)}</span>`,
          `    <span class="project-group-meta num">${esc(projMeta.join(' · '))}</span>`,
          '  </button>',
          !isProjCollapsed ? `  <div class="project-group-body">${convHtml}</div>` : '',
          '</div>',
        ].filter(Boolean).join('\n');
      }),
      '</div>',
    ].join('\n');
  } else {
    const groups = groupSessionsByConversation(filtered, state, t);
    bodyHtml = [
      '<div class="conv-groups">',
      renderConversationGroupsHtml(groups, state, t),
      '</div>',
    ].join('\n');
  }

  return [
    '<section class="pane-sec session-sec" data-testid="session-tree">',
    `  <h2><span class="sec-title-group"><span>${esc(t('sessions'))}</span><span class="hint num">${esc(count)}</span></span><span class="hub-head-actions">${runningCount > 0 ? `<span class="running-hint" data-testid="running-hint"><span class="ring-pulse" aria-hidden="true"></span><span>${esc(t('runningBanner', runningCount))}</span></span>` : ''}<button type="button" class="btn-xs" data-action="open-direct-composer" data-testid="open-direct-btn">${esc(t('directBtn'))}</button></span></h2>`,
    bodyHtml,
    '</section>',
  ].join('\n');
}
