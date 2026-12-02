import type {
  AntigravityConversationInfo,
  AppState,
  ScopeFilter,
  SessionTreeNode,
} from './types.js';

const FILE_URL_RE = /^file:\/\//i;
const WIN_DRIVE_RE = /^[a-z]:(?:\/|$)/i;
const MNT_DRIVE_RE = /^\/mnt\/([a-z])(?:\/(.*))?$/i;

export function normalizeWorkspacePath(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) return '';

  if (FILE_URL_RE.test(s)) {
    try {
      const parsed = new URL(s);
      let pathname = decodeURIComponent(parsed.pathname || '');
      if (/^\/[a-z]:/i.test(pathname)) {
        pathname = pathname.slice(1);
      }
      if (parsed.host && parsed.host.toLowerCase() !== 'localhost') {
        s = `//${parsed.host}${pathname}`;
      } else {
        s = pathname;
      }
    } catch {
      s = s.replace(/^file:\/\/\/?/i, '');
      try {
        s = decodeURIComponent(s);
      } catch {
        // Keep raw decoded fallback
      }
      if (/^\/[a-z]:/i.test(s)) {
        s = s.slice(1);
      }
    }
  }

  s = s.replace(/\\/g, '/');
  if (s.startsWith('//?/')) {
    s = s.slice(4);
  }

  const mntMatch = MNT_DRIVE_RE.exec(s);
  if (mntMatch) {
    const drive = mntMatch[1].toLowerCase();
    const rest = (mntMatch[2] || '').replace(/\/+$/, '');
    s = rest ? `${drive}:/${rest}` : `${drive}:`;
  }

  if (s.length > 1) {
    s = s.replace(/\/+$/, '');
  }
  if (/^[a-z]:$/i.test(s)) {
    s = `${s.toLowerCase()}/`;
  } else if (WIN_DRIVE_RE.test(s)) {
    s = s.toLowerCase();
  }

  return s;
}

export function normalizeWorkspaceList(uris: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of uris || []) {
    const norm = normalizeWorkspacePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function runMatchesWorkspaces(cd: string | undefined, workspaces: string[]): boolean {
  if (!cd || workspaces.length === 0) return false;
  const normCd = normalizeWorkspacePath(cd);
  if (!normCd) return false;

  for (const rawWs of workspaces) {
    const ws = normalizeWorkspacePath(rawWs);
    if (!ws) continue;
    if (normCd === ws) return true;
    const prefix = ws.endsWith('/') ? ws : `${ws}/`;
    if (normCd.startsWith(prefix)) return true;
  }
  return false;
}

export function resolveRootConversationId(
  cid: string,
  conversations?: Record<string, AntigravityConversationInfo>
): string {
  const trimmed = String(cid || '').trim();
  if (!trimmed) return '';
  const info = conversations?.[trimmed];
  return (info?.root_conversation_id || trimmed).trim();
}

export function sessionHasConversation(
  sess: SessionTreeNode,
  conversationId: string,
  conversations?: Record<string, AntigravityConversationInfo>
): boolean {
  const target = conversationId.trim();
  if (!target) return false;
  const targetRoot = resolveRootConversationId(target, conversations);
  const matchesId = (raw: string | undefined): boolean => {
    const id = String(raw || '').trim();
    if (!id) return false;
    if (id === target) return true;
    return resolveRootConversationId(id, conversations) === targetRoot;
  };
  if (Array.isArray(sess.conversation_ids) && sess.conversation_ids.some((id) => matchesId(id))) {
    return true;
  }
  return Array.isArray(sess.runs) && sess.runs.some((r) => matchesId(r.conversation_id));
}

function workspaceBasenames(workspaces: string[]): Set<string> {
  const names = new Set<string>();
  for (const rawWs of workspaces) {
    const cleaned = normalizeWorkspacePath(rawWs).replace(/\/+$/, '');
    if (!cleaned) continue;
    const parts = cleaned.split('/').filter(Boolean);
    const base = parts[parts.length - 1];
    if (base) names.add(base.toLowerCase());
  }
  return names;
}

export function sessionInWorkspaces(
  sess: SessionTreeNode,
  workspaces: string[],
  conversations?: Record<string, AntigravityConversationInfo>
): boolean {
  if (workspaces.length === 0) return false;
  if (runMatchesWorkspaces(sess.cd, workspaces)) return true;
  if (Array.isArray(sess.runs) && sess.runs.some((r) => runMatchesWorkspaces(r.cd, workspaces))) {
    return true;
  }
  if (!conversations) return false;

  const wsNames = workspaceBasenames(workspaces);
  if (wsNames.size === 0) return false;

  const convIds = new Set<string>(sess.conversation_ids || []);
  for (const r of sess.runs || []) {
    if (r.conversation_id) convIds.add(r.conversation_id);
  }
  for (const cid of convIds) {
    const info = conversations[cid];
    const pName = (info?.project_name || '').trim().toLowerCase();
    if (pName && wsNames.has(pName)) return true;
    const rootId = (info?.root_conversation_id || '').trim();
    if (rootId && rootId !== cid) {
      const rootPName = (conversations[rootId]?.project_name || '').trim().toLowerCase();
      if (rootPName && wsNames.has(rootPName)) return true;
    }
  }
  return false;
}

export function sessionMatchesScope(
  sess: SessionTreeNode,
  scope: ScopeFilter,
  conversationId: string,
  workspaces: string[],
  conversations?: Record<string, AntigravityConversationInfo>
): boolean {
  if (scope === 'all') return true;
  if (scope === 'conversation') {
    return sessionHasConversation(sess, conversationId, conversations);
  }
  if (scope === 'workspace') {
    return sessionInWorkspaces(sess, workspaces, conversations);
  }
  return true;
}

export function resolveDefaultScope(
  sessions: SessionTreeNode[],
  conversationId: string,
  workspaces: string[],
  conversations?: Record<string, AntigravityConversationInfo>
): ScopeFilter {
  if (conversationId.trim()) {
    return 'conversation';
  }
  if (workspaces.length > 0 && sessions.some((s) => sessionInWorkspaces(s, workspaces, conversations))) {
    return 'workspace';
  }
  return 'all';
}

export function sessionMatchesQuery(
  sess: SessionTreeNode,
  rawQuery: string,
  conversations?: Record<string, AntigravityConversationInfo>
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;

  if ((sess.title || '').toLowerCase().includes(q)) return true;
  if ((sess.session_id || '').toLowerCase().includes(q)) return true;
  if ((sess.cd || '').toLowerCase().includes(q)) return true;

  const convIds = new Set<string>(sess.conversation_ids || []);
  for (const r of sess.runs || []) {
    if (r.conversation_id) convIds.add(r.conversation_id);
  }
  for (const cid of convIds) {
    if (cid.toLowerCase().includes(q)) return true;
    const info = conversations?.[cid];
    if (info?.title && info.title.toLowerCase().includes(q)) return true;
    if (info?.project_name && info.project_name.toLowerCase().includes(q)) return true;
    const rootId = info?.root_conversation_id;
    if (rootId && rootId !== cid) {
      const rootInfo = conversations?.[rootId];
      if (rootInfo?.title && rootInfo.title.toLowerCase().includes(q)) return true;
    }
  }

  for (const r of sess.runs || []) {
    if ((r.title || '').toLowerCase().includes(q)) return true;
    if ((r.prompt_preview || '').toLowerCase().includes(q)) return true;
    if ((r.session_id || '').toLowerCase().includes(q)) return true;
    if ((r.cd || '').toLowerCase().includes(q)) return true;
    if ((r.model || '').toLowerCase().includes(q)) return true;
    if (Array.isArray(r.changed_files) && r.changed_files.some((f) => f.toLowerCase().includes(q))) {
      return true;
    }
  }
  return false;
}

export function sessionMatchesFilters(
  sess: SessionTreeNode,
  state: Pick<
    AppState,
    'scopeFilter' | 'sourceFilter' | 'onlyErrors' | 'searchQuery' | 'conversationId' | 'workspaceUris'
  > & { conversations?: Record<string, AntigravityConversationInfo> }
): boolean {
  if (!sessionMatchesScope(sess, state.scopeFilter, state.conversationId, state.workspaceUris, state.conversations)) {
    return false;
  }

  if (state.sourceFilter) {
    const matchesSource =
      (sess.source || '').toLowerCase() === state.sourceFilter
      || (Array.isArray(sess.runs) && sess.runs.some((r) => (r.source || '').toLowerCase() === state.sourceFilter));
    if (!matchesSource) return false;
  }

  if (state.onlyErrors) {
    const hasErr =
      sess.status === 'error'
      || sess.status === 'timeout'
      || sess.status === 'cancelled'
      || (Array.isArray(sess.runs) && sess.runs.some((r) => r.status === 'error' || r.status === 'timeout' || r.status === 'cancelled'));
    if (!hasErr) return false;
  }

  return sessionMatchesQuery(sess, state.searchQuery, state.conversations);
}
