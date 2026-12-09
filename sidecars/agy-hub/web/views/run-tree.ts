import { esc } from '../api.js';
import {
  fmtEffortMeta,
  fmtRelativeTime,
  fmtRunStatus,
  liveDurSpan,
  shortSessionId,
  type Translator,
} from '../i18n.js';
import {
  CHEV_SVG,
  FOLDER_SVG,
  STOP_SVG,
} from '../icons.js';
import {
  normalizeWorkspacePath,
  resolveRootConversationId,
  runMatchesWorkspaces,
  sessionInWorkspaces,
  sessionMatchesFilters,
} from '../scope.js';
import type {
  AppState,
  BuiltinPresetId,
  Lang,
  ResponsibilityRule,
  RunStatus,
  ScopeBinding,
  ScopeTemplateOption,
  ScopeType,
  SessionTreeNode,
  UsagePriority,
  VerificationPolicy,
  WorktreePolicy,
} from '../types.js';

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

  const cancelling = Boolean(runningTurn && state.cancellingRunId === runningTurn.run_id);
  const stopBtnHtml = runningTurn
    ? `<button type="button" class="icon-btn stop-icon-btn" data-action="confirm-cancel-run" data-run-id="${esc(runningTurn.run_id)}" data-testid="list-stop-${esc(runningTurn.run_id)}" title="${esc(cancelling ? t('stopping') : t('stopRun'))}" aria-label="${esc(cancelling ? t('stopping') : t('stopRun'))}"${cancelling ? ' disabled' : ''}>${STOP_SVG}</button>`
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

  const hasPendingApproval = Boolean(
    Array.isArray(state.pendingApprovals)
    && runs.some((r) => r.status === 'running' && state.pendingApprovals!.some((ap) => ap.run_id === r.run_id))
  );
  const isRunning = sess.status === 'running' || Boolean(runningTurn);
  const rowCls = [
    'session-row',
    isActive ? 'is-active' : '',
    hasPendingApproval ? 'has-approval' : '',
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
    hasPendingApproval ? `        <span class="approval-row-pill" data-testid="session-approval-badge">${esc(t('approvalPendingBadge', 1))}</span>` : '',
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

const PRESET_LABEL_KEYS: Record<string, 'rolesPresetFlagship' | 'rolesPresetBalanced' | 'rolesPresetBudget'> = {
  flagship: 'rolesPresetFlagship',
  balanced: 'rolesPresetBalanced',
  budget: 'rolesPresetBudget',
};

function canonicalBuiltinId(raw: string | undefined): string {
  return String(raw || '').trim();
}

function getTemplateOptions(state: AppState, t: Translator): ScopeTemplateOption[] {
  if (Array.isArray(state.scopeTemplates) && state.scopeTemplates.length > 0) {
    return state.scopeTemplates;
  }
  const builtins: ScopeTemplateOption[] = [
    { id: 'flagship', name: t('rolesPresetFlagship'), kind: 'builtin' },
    { id: 'balanced', name: t('rolesPresetBalanced'), kind: 'builtin' },
    { id: 'budget', name: t('rolesPresetBudget'), kind: 'builtin' },
  ];
  const customs: ScopeTemplateOption[] = (state.responsibilities?.custom_templates || []).map((tpl) => ({
    id: tpl.id,
    name: tpl.name,
    kind: 'custom',
    description: tpl.description,
    usage_priority: tpl.usage_priority,
  }));
  return [...builtins, ...customs];
}

function resolveTemplateLabel(id: string | undefined, templates: ScopeTemplateOption[], t: Translator): string {
  const target = canonicalBuiltinId(id);
  if (!target) return '';
  const hit = templates.find((item) => item.id === target);
  if (hit) {
    const key = PRESET_LABEL_KEYS[hit.id];
    return hit.kind === 'builtin' && key ? t(key) : hit.name;
  }
  const key = PRESET_LABEL_KEYS[target];
  return key ? t(key) : t('scopeMissingTpl');
}

function resolveGlobalTemplateLabel(state: AppState, templates: ScopeTemplateOption[], t: Translator): string {
  const resp = state.responsibilities;
  if (!resp) return t('scopeGlobalLabel');
  if (resp.active_template_id) {
    return resolveTemplateLabel(resp.active_template_id, templates, t) || t('scopeGlobalLabel');
  }
  if (resp.preset && resp.preset !== 'custom') {
    return resolveTemplateLabel(resp.preset, templates, t) || t('scopeGlobalLabel');
  }
  return t('scopeGlobalLabel');
}

function findMatchingWorkspaceBinding(
  rawPath: string,
  workspaces: Record<string, ScopeBinding> | undefined,
): { key: string; binding: ScopeBinding } | null {
  const norm = normalizeWorkspacePath(rawPath);
  if (!norm || !workspaces) return null;
  let bestKey = '';
  let bestBinding: ScopeBinding | null = null;
  for (const [k, binding] of Object.entries(workspaces)) {
    const ws = normalizeWorkspacePath(k);
    if (!ws) continue;
    const prefix = ws.endsWith('/') ? ws : `${ws}/`;
    if (norm === ws || norm.startsWith(prefix)) {
      if (ws.length > bestKey.length) {
        bestKey = ws;
        bestBinding = binding;
      }
    }
  }
  return bestBinding ? { key: bestKey, binding: bestBinding } : null;
}

function resolveCanonicalWorkspaceKey(
  rawCd: string,
  workspaceUris: string[] | undefined,
): string {
  const normCd = normalizeWorkspacePath(rawCd);
  for (const ws of workspaceUris || []) {
    const normWs = normalizeWorkspacePath(ws);
    if (!normWs) continue;
    if (normCd && (normCd === normWs || normCd.startsWith(normWs.endsWith('/') ? normWs : `${normWs}/`))) {
      return normWs;
    }
  }
  if (normCd) return normCd;
  const firstWs = (workspaceUris || [])[0];
  return firstWs ? normalizeWorkspacePath(firstWs) : '';
}

function isKnownTemplateId(
  templateId: string,
  templates: ScopeTemplateOption[],
  state: AppState,
): boolean {
  const id = canonicalBuiltinId(templateId);
  if (!id) return false;
  if (templates.some((item) => item.id === id)) return true;
  if (state.respBuiltinPresets?.[id as BuiltinPresetId]) return true;
  if (state.responsibilities?.custom_templates?.some((tpl) => tpl.id === id)) return true;
  return false;
}

function formatPriorityLabel(priority: UsagePriority, t: Translator): string {
  if (priority === 'host') return t('usagePriorityAgy');
  if (priority === 'codex') return t('usagePriorityCodex');
  if (priority === 'dsh') return t('usagePriorityDsh');
  return t('usagePriorityMatrix');
}

function priorityDotClass(priority: UsagePriority): string {
  if (priority === 'host') return 'is-agy';
  if (priority === 'codex') return 'is-codex';
  if (priority === 'dsh') return 'is-dsh';
  return '';
}

function formatVerifyLabel(policy: VerificationPolicy, t: Translator): string {
  if (policy === 'risk_tested') return t('verificationPolicyRiskTested');
  if (policy === 'off') return t('verificationPolicyOff');
  return t('verificationPolicyMinimal');
}

function formatWorktreeLabel(policy: WorktreePolicy, t: Translator): string {
  if (policy === 'always') return t('worktreePolicyAlways');
  if (policy === 'off') return t('worktreePolicyOff');
  return t('worktreePolicyAuto');
}

function renderScopeBindControl(opts: {
  scopeType: ScopeType;
  scopeKey: string;
  title: string;
  anchorId: string;
  workspaceKey?: string;
  state: AppState;
  t: Translator;
}): string {
  const { scopeType, scopeKey, title, anchorId, workspaceKey, state, t } = opts;
  if (!scopeKey) return '';

  const templates = getTemplateOptions(state, t);
  const scopes = state.scopes;
  const direct: ScopeBinding | undefined = scopeType === 'workspace'
    ? scopes?.workspaces?.[scopeKey]
    : scopes?.sessions?.[scopeKey];

  const wsMatch = workspaceKey
    ? findMatchingWorkspaceBinding(workspaceKey, scopes?.workspaces)
    : null;

  const globalResp = state.responsibilities;
  const hasValidWsTpl = scopeType === 'session'
    && Boolean(wsMatch?.binding.template_id)
    && isKnownTemplateId(wsMatch!.binding.template_id!, templates, state);
  const parentTplSource = hasValidWsTpl ? t('scopeWorkspaceLabel') : t('scopeGlobalLabel');
  const inheritedTplName = hasValidWsTpl
    ? resolveTemplateLabel(wsMatch!.binding.template_id, templates, t)
    : resolveGlobalTemplateLabel(state, templates, t);

  const directTplId = direct?.template_id ? canonicalBuiltinId(direct.template_id) : '';
  const isTplBound = Boolean(directTplId);
  const directTplLabel = directTplId ? resolveTemplateLabel(directTplId, templates, t) : '';
  const tplPillLabel = directTplLabel || inheritedTplName;
  const tplTip = isTplBound
    ? t('scopeBoundTipTpl', directTplLabel)
    : t('scopeInheritTipTpl', parentTplSource, inheritedTplName);

  const hasWsPri = scopeType === 'session' && Boolean(wsMatch?.binding.usage_priority);
  const parentPriority: UsagePriority = hasWsPri
    ? wsMatch!.binding.usage_priority!
    : (globalResp?.usage_priority || 'matrix');
  const parentPrioritySource = hasWsPri ? t('scopeWorkspaceLabel') : t('scopeGlobalLabel');
  const parentPriorityLabel = formatPriorityLabel(parentPriority, t);

  const rawDirectPriority = direct?.usage_priority;
  const isPriBound = Boolean(rawDirectPriority);
  const rawDirectVerify = direct?.verification_policy;
  const rawDirectWorktree = direct?.worktree_policy;
  const isVerifyBound = Boolean(rawDirectVerify);
  const isWorktreeBound = Boolean(rawDirectWorktree);
  const hasAnyPolicyOverride = isPriBound || isVerifyBound || isWorktreeBound;
  const effectivePriority: UsagePriority = rawDirectPriority || parentPriority;
  const priPillLabel = formatPriorityLabel(effectivePriority, t);
  const priDot = isPriBound ? priorityDotClass(effectivePriority) : '';

  const globalVerify: VerificationPolicy = state.doctor?.defaults?.verification_policy || 'minimal';
  const hasWsVerify = scopeType === 'session' && Boolean(wsMatch?.binding.verification_policy);
  const parentVerify: VerificationPolicy = hasWsVerify ? wsMatch!.binding.verification_policy! : globalVerify;
  const parentVerifyLabel = formatVerifyLabel(parentVerify, t);

  const globalWorktree: WorktreePolicy = state.doctor?.defaults?.worktree_policy || 'auto';
  const hasWsWorktree = scopeType === 'session' && Boolean(wsMatch?.binding.worktree_policy);
  const parentWorktree: WorktreePolicy = hasWsWorktree ? wsMatch!.binding.worktree_policy! : globalWorktree;
  const parentWorktreeLabel = formatWorktreeLabel(parentWorktree, t);

  const priTip = isPriBound
    ? t('scopeBoundTipPriority', priPillLabel)
    : t('scopeInheritTipPriority', parentPrioritySource, priPillLabel);

  const tplAnchorId = `${anchorId}:tpl`;
  const priAnchorId = `${anchorId}:pri`;
  const isTplOpen = state.scopePopover?.anchorId === tplAnchorId
    || (state.scopePopover?.anchorId === anchorId && (state.scopePopover?.kind ?? 'template') === 'template');
  const isPriOpen = state.scopePopover?.anchorId === priAnchorId && state.scopePopover?.kind === 'priority';
  const isBusy = state.scopeSavingKey === `${scopeType}:${scopeKey}`;
  const scopeRoleLbl = scopeType === 'workspace' ? t('scopeWorkspaceLabel') : t('scopeSessionLabel');

  const tplPopoverHtml = isTplOpen
    ? [
        '<div class="hub-popover-menu is-right scope-popover" data-testid="scope-popover">',
        `  <div class="scope-popover-head"><span class="scope-popover-kind">${esc(scopeRoleLbl)}</span><span class="ellipsis">${esc(title)}</span></div>`,
        `  <div class="hub-menu-subgroup">${esc(t('scopeTplSection'))}</div>`,
        `  <button type="button" class="hub-menu-item${!directTplId ? ' is-selected' : ''}" data-action="scope-bind-template" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-template-id=""${isBusy ? ' disabled' : ''}>${esc(t('scopeRestoreInherit', inheritedTplName))}</button>`,
        ...templates.map((tpl) => {
          const tplLabel = resolveTemplateLabel(tpl.id, templates, t);
          return `<button type="button" class="hub-menu-item${directTplId === tpl.id ? ' is-selected' : ''}" data-action="scope-bind-template" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-template-id="${esc(tpl.id)}"${isBusy ? ' disabled' : ''}>${esc(tplLabel)}</button>`;
        }),
        '</div>',
      ].join('\n')
    : '';

  const resetCreditCount = state.quota?.reset_credits?.available_count ?? 0;
  const priorityOptions: Array<{ id: UsagePriority; label: string; desc: string }> = [
    { id: 'matrix', label: t('usagePriorityMatrix'), desc: t('usagePriorityDescMatrix') },
    { id: 'host', label: t('usagePriorityAgy'), desc: t('usagePriorityDescAgy') },
    { id: 'codex', label: t('usagePriorityCodex'), desc: t('usagePriorityDescCodex') },
    { id: 'dsh', label: t('usagePriorityDsh'), desc: t('usagePriorityDescDsh') },
  ];
  const verifyOptions: VerificationPolicy[] = ['minimal', 'risk_tested', 'off'];
  const worktreeOptions: WorktreePolicy[] = ['auto', 'always', 'off'];

  const priPopoverHtml = isPriOpen
    ? [
        '<div class="hub-popover-menu is-right scope-popover scope-pri-popover" data-testid="scope-priority-popover">',
        '  <div class="scope-popover-head">',
        `    <span class="scope-popover-kind">${esc(scopeRoleLbl)}</span>`,
        `    <span class="ellipsis">${esc(title)}</span>`,
        resetCreditCount > 0 ? `    <span class="pill-mini is-ok">${esc(t('usagePriorityResetHint'))} ×${resetCreditCount}</span>` : '',
        '  </div>',
        `  <div class="hub-menu-subgroup">${esc(t('scopePrioritySection'))}</div>`,
        `  <button type="button" class="hub-menu-item${!isPriBound ? ' is-selected' : ''}" data-action="scope-bind-priority" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-priority=""${isBusy ? ' disabled' : ''}>${esc(t('scopeRestoreInherit', parentPriorityLabel))}</button>`,
        ...priorityOptions.map((opt) => {
          const selected = isPriBound && rawDirectPriority === opt.id;
          const dotCls = priorityDotClass(opt.id);
          return [
            `<button type="button" class="hub-menu-item scope-pri-item${selected ? ' is-selected' : ''}" data-action="scope-bind-priority" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-priority="${opt.id}"${isBusy ? ' disabled' : ''}>`,
            `  <span class="hub-menu-item-title scope-pri-title">${dotCls ? `<span class="conc-dot ${dotCls}" aria-hidden="true"></span>` : ''}<span>${esc(opt.label)}</span></span>`,
            `  <span class="hub-menu-item-desc">${esc(opt.desc)}</span>`,
            '</button>',
          ].join('\n');
        }),
        `  <div class="hub-menu-subgroup">${esc(t('scopeVerifySection'))}</div>`,
        `  <button type="button" class="hub-menu-item${!isVerifyBound ? ' is-selected' : ''}" data-action="scope-bind-verification" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-verification-policy=""${isBusy ? ' disabled' : ''}>${esc(t('scopeRestoreInherit', parentVerifyLabel))}</button>`,
        ...verifyOptions.map((opt) => (
          `<button type="button" class="hub-menu-item${rawDirectVerify === opt ? ' is-selected' : ''}" data-action="scope-bind-verification" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-verification-policy="${opt}"${isBusy ? ' disabled' : ''}>${esc(formatVerifyLabel(opt, t))}</button>`
        )),
        `  <div class="hub-menu-subgroup">${esc(t('scopeWorktreeSection'))}</div>`,
        `  <button type="button" class="hub-menu-item${!isWorktreeBound ? ' is-selected' : ''}" data-action="scope-bind-worktree" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-worktree-policy=""${isBusy ? ' disabled' : ''}>${esc(t('scopeRestoreInherit', parentWorktreeLabel))}</button>`,
        ...worktreeOptions.map((opt) => (
          `<button type="button" class="hub-menu-item${rawDirectWorktree === opt ? ' is-selected' : ''}" data-action="scope-bind-worktree" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-label="${esc(title)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-worktree-policy="${opt}"${isBusy ? ' disabled' : ''}>${esc(formatWorktreeLabel(opt, t))}</button>`
        )),
        '</div>',
      ].filter(Boolean).join('\n')
    : '';

  return [
    '<div class="scope-bind-group">',
    '  <div class="hub-popover-wrap scope-bind-wrap">',
    `    <button type="button" class="scope-bind-btn is-tpl${isTplBound ? ' is-bound' : ' is-inherited'}" data-action="open-scope-popover" data-scope-kind="template" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-title="${esc(title)}" data-scope-anchor="${esc(tplAnchorId)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-testid="scope-bind-${esc(anchorId)}" aria-label="${esc(t('scopeTplAria'))}: ${esc(tplPillLabel)}" aria-expanded="${isTplOpen}" title="${esc(tplTip)}">`,
    `      <span class="ellipsis">${esc(tplPillLabel)}</span>`,
    '    </button>',
    tplPopoverHtml,
    '  </div>',
    '  <div class="hub-popover-wrap scope-bind-wrap">',
    `    <button type="button" class="scope-bind-btn is-pri${hasAnyPolicyOverride ? ' is-bound' : ' is-inherited'}" data-action="open-scope-popover" data-scope-kind="priority" data-scope-type="${scopeType}" data-scope-key="${esc(scopeKey)}" data-scope-title="${esc(title)}" data-scope-anchor="${esc(priAnchorId)}" data-scope-workspace-key="${esc(workspaceKey || '')}" data-testid="scope-priority-${esc(anchorId)}" aria-label="${esc(t('scopePriorityAria'))}: ${esc(priPillLabel)}" aria-expanded="${isPriOpen}" title="${esc(priTip)}">`,
    priDot ? `      <span class="conc-dot ${priDot}" aria-hidden="true"></span>` : '',
    `      <span class="ellipsis">${esc(priPillLabel)}</span>`,
    '    </button>',
    priPopoverHtml,
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderActiveWorkspaceBar(state: AppState, t: Translator): string {
  const rawWs = (state.workspaceUris || [])[0];
  if (state.scopeFilter !== 'workspace' || !rawWs) return '';
  const wsKey = normalizeWorkspacePath(rawWs);
  if (!wsKey) return '';
  const title = pathBasename(wsKey) || t('scopeCurrentWorkspaceFallback');
  const bindHtml = renderScopeBindControl({
    scopeType: 'workspace',
    scopeKey: wsKey,
    title,
    anchorId: `active-ws-${wsKey}`,
    state,
    t,
  });
  return [
    '<div class="project-group-head-row agy-ws-row">',
    `  <div class="project-group-head agy-ws-bar is-static" data-testid="agy-ws-context" title="${esc(wsKey)}">`,
    `    ${FOLDER_SVG}`,
    `    <span class="project-group-title ellipsis">${esc(title)}</span>`,
    `    <span class="project-group-meta num">${esc(t('agyCurrentProjectBadge'))}</span>`,
    '  </div>',
    bindHtml,
    '</div>',
  ].join('\n');
}

function renderActiveConversationBar(state: AppState, t: Translator): string {
  if (state.scopeFilter !== 'conversation' || !state.conversationId) return '';
  const meta = resolveConversationDisplay(state.conversationId, state, t);
  const currentCid = state.conversationId.trim();
  const wsKey = resolveCanonicalWorkspaceKey('', state.workspaceUris);
  const tip = `${meta.title} (${currentCid})`;
  const bindHtml = renderScopeBindControl({
    scopeType: 'session',
    scopeKey: currentCid,
    title: meta.title,
    anchorId: `active-conv-${currentCid}`,
    workspaceKey: wsKey,
    state,
    t,
  });
  return [
    '<div class="conv-group-head-row">',
    `  <div class="conv-group-head agy-conv-bar is-static" data-testid="agy-conv-context" title="${esc(tip)}">`,
    '    <span class="agy-conv-dot" aria-hidden="true"></span>',
    `    <span class="conv-group-title ellipsis">${esc(meta.title)}</span>`,
    `    <span class="conv-group-meta num">${esc(t('agyCurrentBadge'))}</span>`,
    '  </div>',
    bindHtml,
    '</div>',
  ].join('\n');
}

function renderConversationGroupsHtml(
  groups: ConversationGroup[],
  state: AppState,
  t: Translator,
  keyPrefix = '',
  projectWsKey = '',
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
    const sessWsKey = projectWsKey || resolveCanonicalWorkspaceKey(resolveSessionCd(grp.sessions[0] || ({} as SessionTreeNode)), state.workspaceUris);
    const bindHtml = grp.rootId
      ? renderScopeBindControl({
          scopeType: 'session',
          scopeKey: grp.rootId,
          title: grp.title,
          anchorId: `conv-${collapseKey}`,
          workspaceKey: sessWsKey,
          state,
          t,
        })
      : '';
    return [
      `<div class="conv-group${grp.isCurrent ? ' is-current' : ''}${isGroupCollapsed ? ' is-collapsed' : ''}" data-testid="conv-group-${esc(grp.key)}">`,
      '  <div class="conv-group-head-row">',
      `    <button type="button" class="conv-group-head" data-action="toggle-conv-group" data-conv-group="${esc(collapseKey)}" aria-expanded="${!isGroupCollapsed}" title="${esc(tip)}">`,
      `      ${CHEV_SVG}`,
      grp.isCurrent ? '      <span class="agy-conv-dot" aria-hidden="true"></span>' : '',
      `      <span class="conv-group-title ellipsis">${esc(grp.title)}</span>`,
      `      <span class="conv-group-meta num">${esc(metaParts.join(' · '))}</span>`,
      '    </button>',
      bindHtml,
      '  </div>',
      !isGroupCollapsed ? `  <ul class="session-list is-nested">${itemsHtml}</ul>` : '',
      '</div>',
    ].filter(Boolean).join('\n');
  }).join('\n');
}

export function renderSessionTree(state: AppState, t: Translator): string {
  const filtered = getFilteredSessions(state);
  const count = filtered.length;
  const activeConvBar = renderActiveConversationBar(state, t);
  const activeWsBar = renderActiveWorkspaceBar(state, t);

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
      activeWsBar ? `<div class="project-groups"><div class="project-group is-current" data-testid="project-group-active">${activeWsBar}</div></div>` : '',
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
        const projWsKey = proj.key !== UNLINKED_PROJECT_KEY
          ? resolveCanonicalWorkspaceKey(proj.cd, proj.isCurrent ? state.workspaceUris : [])
          : '';
        const bindHtml = projWsKey
          ? renderScopeBindControl({
              scopeType: 'workspace',
              scopeKey: projWsKey,
              title: proj.title,
              anchorId: `proj-${proj.key}`,
              state,
              t,
            })
          : '';
        const convHtml = isProjCollapsed
          ? ''
          : renderConversationGroupsHtml(proj.convGroups, state, t, `${proj.key}::`, projWsKey);
        return [
          `<div class="project-group${proj.isCurrent || proj.hasCurrentConv ? ' is-current' : ''}${isProjCollapsed ? ' is-collapsed' : ''}" data-testid="project-group-${esc(proj.key)}">`,
          '  <div class="project-group-head-row">',
          `    <button type="button" class="project-group-head" data-action="toggle-project-group" data-project-group="${esc(proj.key)}" aria-expanded="${!isProjCollapsed}" title="${esc(tip)}">`,
          `      ${CHEV_SVG}`,
          `      ${FOLDER_SVG}`,
          `      <span class="project-group-title ellipsis">${esc(proj.title)}</span>`,
          `      <span class="project-group-meta num">${esc(projMeta.join(' · '))}</span>`,
          '    </button>',
          bindHtml,
          '  </div>',
          !isProjCollapsed ? `  <div class="project-group-body">${convHtml}</div>` : '',
          '</div>',
        ].filter(Boolean).join('\n');
      }),
      '</div>',
    ].join('\n');
  } else {
    const groups = groupSessionsByConversation(filtered, state, t);
    const activeWsKey = resolveCanonicalWorkspaceKey('', state.workspaceUris);
    const convGroupsHtml = [
      '<div class="conv-groups">',
      renderConversationGroupsHtml(groups, state, t, '', activeWsKey),
      '</div>',
    ].join('\n');
    bodyHtml = activeWsBar
      ? [
          '<div class="project-groups">',
          '  <div class="project-group is-current" data-testid="project-group-active">',
          activeWsBar,
          `    <div class="project-group-body">${convGroupsHtml}</div>`,
          '  </div>',
          '</div>',
        ].join('\n')
      : convGroupsHtml;
  }

  return [
    '<section class="pane-sec session-sec" data-testid="session-tree">',
    `  <h2><span class="sec-title-group"><span>${esc(t('sessions'))}</span><span class="hint num">${esc(count)}</span></span><span class="hub-head-actions">${runningCount > 0 ? `<span class="running-hint" data-testid="running-hint"><span class="ring-pulse" aria-hidden="true"></span><span>${esc(t('runningBanner', runningCount))}</span></span>` : ''}<button type="button" class="btn-xs" data-action="open-direct-composer" data-testid="open-direct-btn">${esc(t('directBtn'))}</button></span></h2>`,
    bodyHtml,
    '</section>',
  ].join('\n');
}
