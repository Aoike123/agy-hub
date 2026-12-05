import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, atomicWriteText, withFileLock } from './fs-atomic.js';
import {
  assertSafeId, getBackendHomeDir, getCodexAccountHomeDir, getCodexAccountLedgerDir,
  getCodexAccountsFilePath, resolveHostCodexHome,
} from './paths.js';
import type { CodexAccountEntry, CodexAccountQuotaSummary, CodexAccountsStore, CodexAccountStrategy } from './types.js';

export interface CodexAccountRecord extends CodexAccountEntry {
  auth_generation?: number;
  auth_invalid_at?: string;
  auth_invalid_reason?: string;
}

interface AccountStore extends CodexAccountsStore {
  accounts: CodexAccountRecord[];
}

export const CODEX_ACCOUNT_STRATEGIES = ['sequential', 'most_remaining', 'expiring_soon'] as const;

export function isCodexAccountStrategy(value: unknown): value is CodexAccountStrategy {
  return CODEX_ACCOUNT_STRATEGIES.some(strategy => strategy === value);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function firstString(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

export function extractCodexAuthIdentity(rawAuth: unknown) {
  const auth = object(rawAuth);
  const tokens = object(auth.tokens);
  let claims: Record<string, unknown> = {};
  const payload = firstString(tokens.id_token).split('.')[1];
  if (payload) {
    try { claims = object(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))); }
    catch { /* Direct fields are also supported for non-JWT credentials. */ }
  }
  const authClaims = object(claims['https://api.openai.com/auth']);
  const profile = object(claims['https://api.openai.com/profile']);
  return {
    account_id: firstString(tokens.account_id, auth.account_id, authClaims.chatgpt_account_id,
      claims['https://api.openai.com/auth.chatgpt_account_id'], claims.sub),
    email: firstString(claims.email, profile.email, claims['https://api.openai.com/profile.email'], auth.email),
    plan_type: firstString(authClaims.chatgpt_plan_type, claims.chatgpt_plan_type, claims['https://api.openai.com/auth.chatgpt_plan_type'], auth.plan_type) || null,
  };
}

export function codexAuthSecrets(value: unknown): string[] {
  const auth = object(value);
  const tokens = object(auth.tokens);
  return [auth.OPENAI_API_KEY, tokens.access_token, tokens.refresh_token, tokens.id_token]
    .filter((field): field is string => typeof field === 'string' && Boolean(field.trim()));
}

function parseAuth(raw: string) {
  try { return object(JSON.parse(raw.replace(/^\uFEFF/, ''))); }
  catch { throw new Error('Invalid Codex auth.json: expected JSON.'); }
}

function allocateId(dataDir: string, store: AccountStore, accountId: string): string {
  let id = accountId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/\.{2,}/g, '-').slice(0, 110).replace(/\.+$/, '');
  try { assertSafeId(id); } catch { id = 'acct-' + randomUUID().slice(0, 8); }
  const base = id;
  while (store.accounts.some(a => a.id.toLowerCase() === id.toLowerCase()) || existsSync(getCodexAccountHomeDir(dataDir, id))) {
    id = base + '-' + randomUUID().slice(0, 8);
  }
  return id;
}

interface ImportOptions {
  label?: string;
  copyConfig?: boolean;
}

function upsert(dataDir: string, store: AccountStore, raw: string, auth: Record<string, unknown>,
  opts: ImportOptions, sourceHome?: string, migrateSessions = false) {
  const identity = extractCodexAuthIdentity(auth);
  const existing = store.accounts.find(a => identity.account_id && a.account_id === identity.account_id)
    ?? store.accounts.find(a => identity.email && a.email.toLowerCase() === identity.email.toLowerCase()
      && (!identity.account_id || !a.account_id));
  const now = new Date().toISOString();
  const id = existing?.id ?? allocateId(dataDir, store, identity.account_id);
  const account: CodexAccountRecord = existing ?? {
    id, ...identity, label: identity.email || id, enabled: true,
    order: Math.max(-1, ...store.accounts.map(a => a.order)) + 1,
    created_at: now, updated_at: now, cooldown_until: null, cooldown_reason: '', last_quota: null,
  };
  const home = getCodexAccountHomeDir(dataDir, id);
  if (sourceHome) {
    const files = opts.copyConfig ? ['config.toml', 'models_cache.json'] : ['models_cache.json'];
    for (const file of files) {
      if (existsSync(join(sourceHome, file))) atomicWriteText(join(home, file), readFileSync(join(sourceHome, file), 'utf8'), 0o600);
    }
    if (migrateSessions && existsSync(join(sourceHome, 'sessions'))) {
      cpSync(join(sourceHome, 'sessions'), join(home, 'sessions'), { recursive: true });
    }
  }
  atomicWriteText(join(home, 'auth.json'), raw, 0o600);
  account.auth_generation = (account.auth_generation ?? 0) + 1;
  account.account_id = identity.account_id || account.account_id;
  account.email = identity.email || account.email;
  account.plan_type = identity.plan_type ?? account.plan_type;
  account.label = opts.label?.trim() || account.label;
  account.updated_at = now;
  account.cooldown_until = null;
  account.cooldown_reason = '';
  delete account.auth_invalid_at;
  delete account.auth_invalid_reason;
  if (!existing) store.accounts.push(account);
  store.active_account_id ||= id;
  return { account, deduplicated: Boolean(existing), store };
}

function save(dataDir: string, store: AccountStore) {
  store.updated_at = new Date().toISOString();
  atomicWriteJson(getCodexAccountsFilePath(dataDir), store, 0o600);
}

function emptyAccountStore(): AccountStore {
  return {
    schema_version: 1, strategy: 'sequential', active_account_id: '', accounts: [],
    session_bindings: {}, updated_at: new Date().toISOString(),
  };
}

function loadOrMigrate(dataDir: string): AccountStore {
  try {
    return JSON.parse(readFileSync(getCodexAccountsFilePath(dataDir), 'utf8')) as AccountStore;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const store = emptyAccountStore();
  const source = getBackendHomeDir(dataDir, 'codex');
  if (existsSync(join(source, 'auth.json'))) {
    const raw = readFileSync(join(source, 'auth.json'), 'utf8');
    const auth = parseAuth(raw);
    if (codexAuthSecrets(auth).length) {
      upsert(dataDir, store, raw, auth, { copyConfig: true }, source, true);
    }
    save(dataDir, store);
  }
  return store;
}

export function ensureCodexAccountsMigrated(dataDir: string): AccountStore {
  const file = getCodexAccountsFilePath(dataDir);
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as AccountStore;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (!existsSync(join(getBackendHomeDir(dataDir, 'codex'), 'auth.json'))) return emptyAccountStore();
    } else if (!(err instanceof SyntaxError) && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
      throw err;
    }
  }
  return withFileLock(file, () => loadOrMigrate(dataDir));
}

export const loadCodexAccountsStore = ensureCodexAccountsMigrated;

function modify<T>(dataDir: string, change: (store: AccountStore) => T): T {
  return withFileLock(getCodexAccountsFilePath(dataDir), () => {
    const store = loadOrMigrate(dataDir);
    const result = change(store);
    save(dataDir, store);
    return result;
  });
}

export function upsertCodexAccountFromHome(dataDir: string, sourceHomeDir: string, opts: ImportOptions = {}) {
  const raw = readFileSync(join(sourceHomeDir, 'auth.json'), 'utf8');
  return importAccount(dataDir, raw, opts, sourceHomeDir);
}

export function importHostCodexAccount(dataDir: string) {
  return upsertCodexAccountFromHome(dataDir, resolveHostCodexHome(), { copyConfig: true });
}

export function importCodexAuthJson(dataDir: string, authJsonRaw: string, label?: string) {
  return importAccount(dataDir, authJsonRaw, { label });
}

function importAccount(dataDir: string, raw: string, opts: ImportOptions, sourceHome?: string) {
  const auth = parseAuth(raw);
  if (!codexAuthSecrets(auth).length) throw new Error('Invalid Codex auth.json: missing credentials.');
  return modify(dataDir, store => upsert(dataDir, store, raw, auth, opts, sourceHome));
}

function requireAccount(store: AccountStore, id: string) {
  const account = store.accounts.find(a => a.id === id);
  if (!account) throw new Error('Unknown Codex account: ' + id);
  return account;
}

export function updateCodexAccount(dataDir: string, id: string, patch: Partial<Pick<CodexAccountEntry, 'enabled' | 'label' | 'cooldown_until' | 'cooldown_reason'>>) {
  return modify(dataDir, store => {
    const account = requireAccount(store, id);
    if (typeof patch.enabled === 'boolean') account.enabled = patch.enabled;
    if (typeof patch.label === 'string') account.label = patch.label.trim();
    if (patch.cooldown_until === null || (typeof patch.cooldown_until === 'number' && Number.isFinite(patch.cooldown_until))) {
      account.cooldown_until = patch.cooldown_until;
      if (account.cooldown_until === null) account.cooldown_reason = '';
    }
    if (typeof patch.cooldown_reason === 'string') account.cooldown_reason = patch.cooldown_reason;
    account.updated_at = new Date().toISOString();
    return account;
  });
}

export function reorderCodexAccounts(dataDir: string, ids: readonly string[]) {
  return modify(dataDir, store => {
    const ordered = [...new Set(ids)].map(id => requireAccount(store, id));
    for (const account of store.accounts.slice().sort((a, b) => a.order - b.order)) {
      if (!ordered.includes(account)) ordered.push(account);
    }
    const now = new Date().toISOString();
    ordered.forEach((account, order) => {
      account.order = order;
      account.updated_at = now;
    });
    store.accounts = ordered;
    return store;
  });
}

export function setCodexAccountStrategy(dataDir: string, strategy: CodexAccountStrategy) {
  if (!isCodexAccountStrategy(strategy)) throw new Error('Invalid Codex account strategy.');
  return modify(dataDir, store => {
    store.strategy = strategy;
    return store;
  });
}

export function setActiveCodexAccount(dataDir: string, id: string) {
  return modify(dataDir, store => {
    store.active_account_id = requireAccount(store, id).id;
    return store;
  });
}

export function deleteCodexAccount(dataDir: string, id: string) {
  return modify(dataDir, store => {
    requireAccount(store, id);
    rmSync(getCodexAccountHomeDir(dataDir, id), { recursive: true, force: true });
    rmSync(getCodexAccountLedgerDir(dataDir, id), { recursive: true, force: true });
    store.accounts = store.accounts.filter(a => a.id !== id);
    if (store.active_account_id === id) store.active_account_id = (store.accounts.find(a => a.enabled) ?? store.accounts[0])?.id ?? '';
    for (const [session, bound] of Object.entries(store.session_bindings)) {
      if (bound === id) delete store.session_bindings[session];
    }
    return store;
  });
}

export function markCodexAccountCooldown(dataDir: string, id: string, resetsAtMs: number | null, reason: string) {
  return modify(dataDir, store => {
    const account = requireAccount(store, id);
    account.cooldown_until = resetsAtMs;
    account.cooldown_reason = reason;
    account.updated_at = new Date().toISOString();
    return account;
  });
}

export function markCodexAccountAuthInvalid(dataDir: string, accountId: string, reason: string,
  expectedAuthGeneration?: number): CodexAccountRecord {
  return withFileLock(getCodexAccountsFilePath(dataDir), () => {
    const store = loadOrMigrate(dataDir);
    const account = requireAccount(store, accountId);
    if (expectedAuthGeneration !== undefined && (account.auth_generation ?? 0) !== expectedAuthGeneration) return account;
    account.updated_at = new Date().toISOString();
    account.auth_invalid_at = account.updated_at;
    account.auth_invalid_reason = reason;
    save(dataDir, store);
    return account;
  });
}

export function updateCodexAccountQuota(dataDir: string, id: string, quota: CodexAccountQuotaSummary | null) {
  return modify(dataDir, store => {
    const account = requireAccount(store, id);
    account.last_quota = quota;
    account.plan_type = quota?.plan_type ?? account.plan_type;
    account.updated_at = new Date().toISOString();
    return account;
  });
}

export function bindSessionToCodexAccount(dataDir: string, sessionId: string, accountId: string) {
  if (!sessionId) return;
  modify(dataDir, store => {
    const account = store.accounts.find(a => a.id === accountId);
    if (!account) return; // The account may have been removed while its child was running.
    account.last_used_at = new Date().toISOString();
    const entries = Object.entries(store.session_bindings).filter(([key]) => key !== sessionId);
    entries.push([sessionId, accountId]);
    store.session_bindings = Object.fromEntries(entries.slice(-500));
  });
}

export function lookupSessionCodexAccount(dataDir: string, sessionId: string): string | null {
  const bindings = loadCodexAccountsStore(dataDir).session_bindings;
  return Object.hasOwn(bindings, sessionId) ? bindings[sessionId] : null;
}

export function isCodexAccountHealthy(account: CodexAccountRecord, now = Date.now()): boolean {
  if (!account.enabled || account.auth_invalid_at || (account.cooldown_until !== null && account.cooldown_until > now)) return false;
  const q = account.last_quota;
  return !q || Boolean(q.unlimited || q.has_credits) ||
    ![q.five_hour, q.weekly].some(w => w && w.used_percent >= 100 && w.resets_at > now);
}

export function earliestCodexAccountReset(accounts: CodexAccountEntry[], now: number): number {
  const times = accounts.flatMap(a => [a.cooldown_until, a.last_quota?.five_hour?.resets_at, a.last_quota?.weekly?.resets_at])
    .filter((time): time is number => typeof time === 'number' && Number.isFinite(time) && time > now);
  return times.length ? Math.min(...times) : now + 3_600_000;
}

function remaining(account: CodexAccountEntry): number {
  const q = account.last_quota;
  return q?.unlimited || q?.has_credits ? 101 : Math.min(q?.five_hour?.remaining_percent ?? 100, q?.weekly?.remaining_percent ?? 100);
}

function expiringKey(account: CodexAccountEntry, now: number) {
  const q = account.last_quota;
  if (q && !q.unlimited && !q.has_credits) {
    const fiveHour = q.five_hour;
    const fiveHourReset = fiveHour && fiveHour.remaining_percent > 0 && fiveHour.resets_at > now
      ? fiveHour.resets_at : Infinity;
    if (q.weekly && q.weekly.remaining_percent > 0 && q.weekly.resets_at > now) {
      return { tier: 0, primary: q.weekly.resets_at, secondary: fiveHourReset };
    }
    if (fiveHourReset < Infinity) return { tier: 1, primary: fiveHourReset, secondary: Infinity };
  }
  return { tier: 2, primary: Infinity, secondary: Infinity };
}

export function selectCodexAccount(dataDir: string, opts: {
  pinnedAccountId?: string; sessionId?: string; excludeIds?: ReadonlySet<string>; now?: number;
} = {}) {
  const store = loadCodexAccountsStore(dataDir);
  const poolInitialized = existsSync(getCodexAccountsFilePath(dataDir));
  if (poolInitialized && store.accounts.length === 0) {
    return { account: null, homeDir: '', sticky: false, stickyExhausted: false,
      earliest_resets_at: null, poolEmpty: false, noAccountsConfigured: true };
  }
  const now = opts.now ?? Date.now();
  const enabled = store.accounts.filter(a => a.enabled);
  const boundId = opts.sessionId && store.session_bindings[opts.sessionId];
  const bound = store.accounts.find(a => a.id === boundId && !opts.excludeIds?.has(a.id));
  const sticky = Boolean(bound && isCodexAccountHealthy(bound, now));
  const candidates = enabled.filter(a => !opts.excludeIds?.has(a.id) && isCodexAccountHealthy(a, now));
  candidates.sort((a, b) => {
    let priority = 0;
    if (store.strategy === 'expiring_soon') {
      const aKey = expiringKey(a, now);
      const bKey = expiringKey(b, now);
      priority = aKey.tier - bKey.tier || aKey.primary - bKey.primary || aKey.secondary - bKey.secondary;
    } else if (store.strategy === 'most_remaining') {
      priority = remaining(b) - remaining(a);
    }
    return priority || a.order - b.order || a.created_at.localeCompare(b.created_at);
  });
  const account = (sticky ? bound : candidates.find(a => a.id === opts.pinnedAccountId) ?? candidates[0]) ?? null;
  return {
    account, homeDir: account ? getCodexAccountHomeDir(dataDir, account.id) : getBackendHomeDir(dataDir, 'codex'),
    sticky, stickyExhausted: Boolean(bound && !sticky), poolEmpty: store.accounts.length === 0, noAccountsConfigured: false,
    earliest_resets_at: account ? null : earliestCodexAccountReset(enabled, now),
  };
}
