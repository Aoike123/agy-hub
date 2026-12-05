// Read-only Antigravity conversation metadata resolver (titles, projects, subagent parent links).
// Uses Node.js built-in `node:sqlite` (strictly read-only, mtime+size cached) with optional
// local JSON fixture & SidecarApp.getConversationMetadata fallback.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { atomicWriteJson } from '../../../dist/core/fs-atomic.js';
import { expandHome } from '../../../dist/core/paths.js';

export interface AntigravityConversationInfo {
  conversation_id: string;
  title: string;
  parent_conversation_id: string;
  root_conversation_id: string;
  project_name: string;
  is_subagent: boolean;
}

const TITLE_MAX = 80;

interface SqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  DatabaseSync?: new (path: string, opts?: { readOnly?: boolean; timeout?: number }) => SqliteDatabase;
}

interface RawConversationEntry {
  title: string;
  parent_conversation_id: string;
  project_name: string;
}

interface DbSnapshot {
  stamp: string;
  entries: Map<string, RawConversationEntry>;
}

const dbCache = new Map<string, DbSnapshot>();
const sdkMetaCache = new Map<string, { at: number; info: RawConversationEntry | null }>();
const SDK_META_HIT_TTL_MS = 10 * 60_000;
const SDK_META_MISS_TTL_MS = 10 * 60_000;
const CONVERSATION_CACHE_LIMIT = 2000;
type CachedConversation = AntigravityConversationInfo & { updated_at: number };

function readConversationCache(path: string): Map<string, CachedConversation> {
  const cache = new Map<string, CachedConversation>();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    for (const [cid, item] of Object.entries(raw)) {
      const row = item as Partial<CachedConversation> | null;
      if (row?.conversation_id === cid && typeof row.title === 'string' && row.title.trim() &&
        typeof row.parent_conversation_id === 'string' && typeof row.root_conversation_id === 'string' &&
        typeof row.project_name === 'string' && typeof row.is_subagent === 'boolean' && Number.isFinite(row.updated_at)) {
        cache.set(cid, row as CachedConversation);
      }
    }
  } catch { /* Missing or malformed cache. Live metadata can repopulate it. */ }
  return cache;
}

let sqlitePromise: Promise<SqliteModule | null> | null = null;

async function loadNodeSqlite(): Promise<SqliteModule | null> {
  if (!sqlitePromise) {
    const spec = 'node:sqlite';
    sqlitePromise = import(spec)
      .then((m) => (m && typeof (m as SqliteModule).DatabaseSync === 'function' ? (m as SqliteModule) : null))
      .catch(() => null);
  }
  return sqlitePromise;
}

function truncateTitle(raw: unknown): string {
  const text = String(raw ?? '').trim().split(/\s+/).filter(Boolean).join(' ');
  if (!text) return '';
  const chars = Array.from(text);
  return chars.length <= TITLE_MAX ? text : `${chars.slice(0, TITLE_MAX - 1).join('')}…`;
}

function workspaceBasename(rawUri: string): string {
  const s = String(rawUri || '').trim();
  if (!s) return '';
  try {
    const cleaned = s.startsWith('file://')
      ? decodeURIComponent(new URL(s).pathname).replace(/^\/([A-Za-z]:)/, '$1')
      : s;
    const norm = cleaned.replace(/[\\/]+$/, '');
    return basename(norm) || '';
  } catch {
    return '';
  }
}

function firstWorkspaceFromRaw(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s) as unknown;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item.trim()) return item.trim();
        }
      }
    } catch {
      // fall through to regex split
    }
  }
  const first = s.split(/[\r\n,]+/).map((p) => p.trim()).find(Boolean);
  return first || '';
}

function fileStamp(p: string): string {
  try {
    const st = statSync(p);
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : '-';
  } catch {
    return '-';
  }
}

function loadProjectNames(antigravityDir: string): Map<string, string> {
  const names = new Map<string, string>();
  const geminiRoot = dirname(resolve(antigravityDir));
  const candidates = [
    join(geminiRoot, 'config', 'projects'),
    join(resolve(antigravityDir), 'projects'),
  ];
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const obj = JSON.parse(readFileSync(join(dir, f), 'utf8')) as {
          id?: unknown;
          name?: unknown;
          sidecar?: unknown;
        } | null;
        if (!obj || typeof obj !== 'object' || obj.sidecar) continue;
        const pid = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : f.slice(0, -5);
        const name = typeof obj.name === 'string' ? obj.name.trim() : '';
        if (pid && name && !names.has(pid)) names.set(pid, name);
      } catch {
        // ignore invalid project files
      }
    }
  }
  return names;
}

export function resolveAntigravityDir(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const explicit = (env.AGY_HUB_ANTIGRAVITY_DIR || env.AGY_CODEX_ANTIGRAVITY_DIR)?.trim();
  if (explicit) {
    if (/^(none|off|0|false)$/i.test(explicit)) return null;
    return resolve(expandHome(explicit));
  }
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    return resolve(expandHome(appDataDir));
  }
  // Keep sandboxed tests & previews strictly isolated from host ~/.gemini/antigravity.
  if (env.AGY_HUB_DATA_DIR?.trim() || env.AGY_CODEX_DATA_DIR?.trim()) {
    return resolve(dataDir);
  }
  const geminiDir = env.ANTIGRAVITY_GEMINI_DIR?.trim();
  if (geminiDir) {
    return join(resolve(expandHome(geminiDir)), 'antigravity');
  }
  return join(homedir(), '.gemini', 'antigravity');
}

async function readSqliteSummaries(antigravityDir: string): Promise<Map<string, RawConversationEntry>> {
  const dbPath = join(antigravityDir, 'conversation_summaries.db');
  const stamp = `${fileStamp(dbPath)}|${fileStamp(`${dbPath}-wal`)}`;
  if (stamp === '-|-') {
    dbCache.delete(dbPath);
    return new Map();
  }
  const cached = dbCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    return cached.entries;
  }

  const sqlite = await loadNodeSqlite();
  if (!sqlite?.DatabaseSync) {
    return new Map();
  }

  const entries = new Map<string, RawConversationEntry>();
  const projectNames = loadProjectNames(antigravityDir);
  let conn: SqliteDatabase | null = null;
  try {
    conn = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 500 });
    const cols = new Set(
      conn.prepare('PRAGMA table_info(conversation_summaries)').all().map((r) => String(r.name || ''))
    );

    const ftsProject = new Map<string, string>();
    try {
      for (const frow of conn
        .prepare("SELECT conversation_id, project, workspace FROM conversations_fts WHERE project != '' OR workspace != ''")
        .all()) {
        const fid = frow.conversation_id ? String(frow.conversation_id).trim() : '';
        const pname = String(frow.project || '').trim() || String(frow.workspace || '').trim();
        if (fid && pname && !ftsProject.has(fid)) {
          ftsProject.set(fid, pname);
        }
      }
    } catch {
      // FTS table optional
    }

    const sel = ['conversation_id', 'title', 'preview', 'parent_conversation_id', 'project_id', 'workspace_uris']
      .map((c, idx) => (cols.has(c) ? c : `'' AS c${idx}`))
      .join(', ');

    for (const row of conn.prepare(`SELECT ${sel} FROM conversation_summaries`).all()) {
      const vals = Object.values(row);
      const cid = String(row.conversation_id ?? vals[0] ?? '').trim();
      if (!cid) continue;
      const title = truncateTitle(row.title ?? vals[1] ?? '') || truncateTitle(row.preview ?? vals[2] ?? '');
      const parentRaw = String(row.parent_conversation_id ?? vals[3] ?? '').trim();
      const parent = parentRaw && parentRaw !== cid ? parentRaw : '';
      const rawPid = String(row.project_id ?? vals[4] ?? '').trim();
      const firstWs = firstWorkspaceFromRaw(String(row.workspace_uris ?? vals[5] ?? ''));
      const ftsName = ftsProject.get(cid) || '';
      const projectName =
        (rawPid && rawPid !== 'outside-of-project' ? projectNames.get(rawPid) || '' : '')
        || ftsName
        || workspaceBasename(firstWs);
      entries.set(cid, {
        title,
        parent_conversation_id: parent,
        project_name: projectName,
      });
    }

    try {
      for (const row of conn.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()) {
        const cid = String(row.conversation_id || '').trim();
        const pid = String(row.parent_id || '').trim();
        if (!cid || !pid || pid === cid) continue;
        const cur = entries.get(cid);
        if (cur) {
          if (!cur.parent_conversation_id) cur.parent_conversation_id = pid;
        } else {
          entries.set(cid, { title: '', parent_conversation_id: pid, project_name: '' });
        }
      }
    } catch {
      // conversation_parents table optional
    }
  } catch {
    return cached?.entries || new Map();
  } finally {
    try {
      conn?.close();
    } catch {
      // ignore close errors
    }
  }

  dbCache.set(dbPath, { stamp, entries });
  return entries;
}

function readLocalConversationsJson(dataDir: string): Map<string, RawConversationEntry> {
  const out = new Map<string, RawConversationEntry>();
  const filePath = join(resolve(dataDir), 'conversations.json');
  if (!existsSync(filePath)) return out;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    const upsert = (cid: string, rec: Record<string, unknown>) => {
      const id = cid.trim();
      if (!id) return;
      const title = truncateTitle(rec.title ?? rec.summary ?? rec.name ?? '');
      const parentRaw = String(rec.parent_conversation_id ?? rec.parentConversationId ?? '').trim();
      const parent = parentRaw && parentRaw !== id ? parentRaw : '';
      const project = String(rec.project_name ?? rec.projectName ?? '').trim();
      out.set(id, { title, parent_conversation_id: parent, project_name: project });
    };
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          upsert(String(rec.conversation_id ?? rec.conversationId ?? rec.id ?? ''), rec);
        }
      }
    } else if (raw && typeof raw === 'object') {
      for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof val === 'string') {
          out.set(key.trim(), { title: truncateTitle(val), parent_conversation_id: '', project_name: '' });
        } else if (val && typeof val === 'object' && !Array.isArray(val)) {
          upsert(key, val as Record<string, unknown>);
        }
      }
    }
  } catch {
    // ignore malformed local fixture
  }
  return out;
}

function extractSdkMetadata(raw: unknown, cid: string): RawConversationEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const conv = (obj.conversation && typeof obj.conversation === 'object' ? obj.conversation : obj) as Record<string, unknown>;
  const meta = (conv.metadata && typeof conv.metadata === 'object' ? conv.metadata : {}) as Record<string, unknown>;
  const state = (conv.state && typeof conv.state === 'object' ? conv.state : {}) as Record<string, unknown>;
  const title = truncateTitle(
    conv.title ?? meta.title ?? state.summary ?? conv.summary ?? conv.name ?? ''
  );
  const parentRaw = String(
    conv.parentConversationId ?? conv.parent_conversation_id ?? meta.parentConversationId ?? ''
  ).trim();
  const parent = parentRaw && parentRaw !== cid ? parentRaw : '';
  const project = String(
    conv.projectName ?? conv.project_name ?? meta.projectName ?? ''
  ).trim();
  if (!title && !parent && !project) return null;
  return { title, parent_conversation_id: parent, project_name: project };
}

export interface ResolveConversationsOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  getMetadata?: ((conversationId: string, signal?: AbortSignal) => unknown | Promise<unknown>) | null;
  budgetMs?: number;
}

// An expired lookup is retryable. Only a completed lookup can populate the miss cache.
async function lookupSdkMetadata(
  getMetadata: NonNullable<ResolveConversationsOptions['getMetadata']>, cid: string, remainingMs: number,
): Promise<RawConversationEntry | null | undefined> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>(done => {
    timer = setTimeout(() => { controller.abort(); done(null); }, Math.ceil(remainingMs));
  });
  try {
    const raw = await Promise.race([getMetadata(cid, controller.signal), timeout]);
    return controller.signal.aborted ? undefined : extractSdkMetadata(raw, cid);
  } catch {
    return controller.signal.aborted ? undefined : null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveAntigravityConversations(
  requestedIds: Iterable<string>,
  options: ResolveConversationsOptions
): Promise<Record<string, AntigravityConversationInfo>> {
  const deadline = performance.now() + (options.budgetMs ?? 2500);
  const uniqueIds = new Set<string>();
  for (const raw of requestedIds) {
    const id = String(raw || '').trim();
    if (id) uniqueIds.add(id);
  }
  if (uniqueIds.size === 0) return {};

  const env = options.env || process.env;
  const agyDir = resolveAntigravityDir(options.dataDir, env);
  const merged = new Map<string, RawConversationEntry>();

  if (agyDir) {
    const dbMap = await readSqliteSummaries(agyDir);
    for (const [k, v] of dbMap.entries()) {
      merged.set(k, v);
    }
  }

  const localMap = readLocalConversationsJson(options.dataDir);
  for (const [k, v] of localMap.entries()) {
    const prev = merged.get(k);
    merged.set(k, {
      title: v.title || prev?.title || '',
      parent_conversation_id: v.parent_conversation_id || prev?.parent_conversation_id || '',
      project_name: v.project_name || prev?.project_name || '',
    });
  }

  const cachePath = resolve(options.dataDir, 'conversation-cache.json');
  const preloadedCache = readConversationCache(cachePath);

  if (typeof options.getMetadata === 'function') {
    const now = Date.now();
    const lookupDepth = new Map([...uniqueIds].map((cid) => [cid, 0]));
    for (const [cid, depth] of lookupDepth) {
      const cur = merged.get(cid);
      const diskHit = preloadedCache.get(cid);
      if (!cur?.title && diskHit?.title) {
        merged.set(cid, {
          title: diskHit.title,
          parent_conversation_id: cur?.parent_conversation_id || diskHit.parent_conversation_id,
          project_name: cur?.project_name || diskHit.project_name,
        });
      } else if (!cur?.title) {
        const sdkKey = JSON.stringify([resolve(options.dataDir), cid]);
        const cached = sdkMetaCache.get(sdkKey);
        let fromSdk: RawConversationEntry | null = null;
        const ttlMs = cached?.info ? SDK_META_HIT_TTL_MS : SDK_META_MISS_TTL_MS;
        if (cached && now - cached.at < ttlMs) {
          fromSdk = cached.info;
        } else {
          const remaining = deadline - performance.now();
          if (remaining > 0) {
            const info = await lookupSdkMetadata(options.getMetadata, cid, remaining);
            if (info !== undefined) {
              fromSdk = info;
              sdkMetaCache.set(sdkKey, { at: Date.now(), info });
            }
          }
        }
        if (fromSdk) {
          merged.set(cid, {
            title: cur?.title || fromSdk.title,
            parent_conversation_id: cur?.parent_conversation_id || fromSdk.parent_conversation_id,
            project_name: cur?.project_name || fromSdk.project_name,
          });
        }
      }
      const parent = merged.get(cid)?.parent_conversation_id;
      if (parent && depth < 10 && !lookupDepth.has(parent)) {
        lookupDepth.set(parent, depth + 1);
      }
    }
  }

  // Keep the disk read/merge/rename together after all asynchronous source lookups.
  const path = cachePath;
  const cache = readConversationCache(path);
  const resolveRoot = (startId: string): string => {
    let cur = startId;
    const seen = new Set<string>([cur]);
    while (true) {
      const live = merged.get(cur);
      const saved = cache.get(cur);
      if (!live && saved) return saved.root_conversation_id;
      const parent = live?.parent_conversation_id || '';
      if (!parent || seen.has(parent)) break;
      // An intermediate parent need not have appeared in a previous API response.
      if (!merged.has(parent) && !cache.has(parent) && saved?.parent_conversation_id === parent) {
        return saved.root_conversation_id;
      }
      seen.add(parent);
      cur = parent;
    }
    return cur;
  };

  // Ensure parent/root conversations are also included so subagents display under their root chat title.
  const allToEmit = new Set<string>(uniqueIds);
  for (const cid of uniqueIds) {
    const rootId = resolveRoot(cid);
    if (rootId) allToEmit.add(rootId);
  }

  const out: Record<string, AntigravityConversationInfo> = Object.create(null);
  let changed = false;
  for (const cid of allToEmit) {
    const saved = cache.get(cid);
    const live = merged.get(cid);
    const rec = live ?? saved;
    const rootId = resolveRoot(cid);
    const parentId = rec?.parent_conversation_id || '';
    const rootRec = merged.get(rootId) ?? cache.get(rootId);
    const info = {
      conversation_id: cid,
      title: rec?.title || saved?.title || '',
      parent_conversation_id: parentId,
      root_conversation_id: rootId,
      project_name: rec?.project_name || rootRec?.project_name || '',
      is_subagent: Boolean(parentId && rootId !== cid),
    };
    out[cid] = info;
    if (live?.title && (!saved || saved.title !== info.title || saved.parent_conversation_id !== parentId ||
      saved.root_conversation_id !== rootId || saved.project_name !== info.project_name || saved.is_subagent !== info.is_subagent)) {
      cache.set(cid, { ...info, updated_at: Date.now() });
      changed = true;
    }
  }
  if (cache.size > CONVERSATION_CACHE_LIMIT) {
    const oldest = [...cache.values()].sort((a, b) => a.updated_at - b.updated_at);
    for (const row of oldest.slice(0, cache.size - CONVERSATION_CACHE_LIMIT)) cache.delete(row.conversation_id);
    changed = true;
  }
  if (changed) atomicWriteJson(path, Object.fromEntries(cache));
  return out;
}
