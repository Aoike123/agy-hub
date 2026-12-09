import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import { exposedGatewayModels, loadGatewaysStore, readGatewayModelsCache, resolveGatewaySecret } from './gateways.js';
import { detectGatewayQuotaKind } from './dsh-quota.js';
import {
  assertSafeId, assertSafeRunId, getActiveDirPath, getDshPoolLeasesFilePath,
  getDshPoolsFilePath, getPendingDirPath,
} from './paths.js';
import type { DshMemberQuotaSummary, DshPoolEntry, DshPoolMember, DshPoolStrategy, DshPoolsStore, GatewayProfile, UnifiedDshModel } from './types.js';

export const DSH_POOL_GATEWAY_PREFIX = 'pool:';

export function isDshPoolGatewayId(id: unknown): id is `pool:${string}` {
  return typeof id === 'string' && id.startsWith(DSH_POOL_GATEWAY_PREFIX);
}

export function parseDshPoolId(id: string): string | null {
  return isDshPoolGatewayId(id) ? assertSafeId(id.slice(DSH_POOL_GATEWAY_PREFIX.length), 'pool id') : null;
}

export function toDshPoolGatewayId(poolId: string): string {
  return DSH_POOL_GATEWAY_PREFIX + assertSafeId(poolId, 'pool id');
}

export function loadDshPoolsStore(dataDir: string): DshPoolsStore {
  const store = readJsonSafe<DshPoolsStore>(getDshPoolsFilePath(dataDir));
  return { default_strategy: 'least_busy', ...(store ?? { schema_version: 1, pools: [], updated_at: '' }) };
}

export function resolveEffectivePoolStrategy(store: DshPoolsStore, pool: Pick<DshPoolEntry, 'strategy'>): DshPoolStrategy {
  return pool.strategy === 'inherit' ? store.default_strategy ?? 'least_busy' : pool.strategy;
}

export function setDshGlobalStrategy(dataDir: string, strategy: DshPoolStrategy) {
  return modify(dataDir, store => {
    store.default_strategy = validStrategy(strategy);
    return store;
  });
}

function modelId(slug: string, reserved: Set<string>): string {
  try { return assertSafeId(slug); } catch { /* Provider slugs can contain slashes and colons. */ }
  let id = 'model-' + createHash('sha256').update(slug).digest('hex').slice(0, 24);
  while (reserved.has(id)) id = 'model-' + createHash('sha256').update(id).digest('hex').slice(0, 24);
  return id;
}

export function listUnifiedDshModels(dataDir: string, store = loadDshPoolsStore(dataDir),
  gateways = loadGatewaysStore(dataDir).gateways, cache?: ReturnType<typeof readGatewayModelsCache>): UnifiedDshModel[] {
  const byId = new Map(gateways.map(g => [g.id, g]));
  const covered = new Set(store.pools.flatMap(p => [p.id, p.model_alias]));
  const result: UnifiedDshModel[] = store.pools.map(pool => ({
    ...pool, gateway_id: toDshPoolGatewayId(pool.id), is_pool: true, is_explicit: true,
    effective_strategy: resolveEffectivePoolStrategy(store, pool),
    members: pool.members.map(m => {
      const g = byId.get(m.gateway_id);
      const providerCooldown = (g?.cooldown_until ?? 0) > (m.cooldown_until ?? 0);
      return { ...m, gateway_name: g?.name ?? m.gateway_id, max_concurrency: m.max_concurrency > 0 ? m.max_concurrency : g?.max_concurrency ?? 0,
        ...(providerCooldown && { cooldown_until: g?.cooldown_until ?? null, cooldown_reason: g?.cooldown_reason ?? '' }),
        auth_invalid_at: g?.auth_invalid_at || m.auth_invalid_at,
        auth_invalid_reason: g?.auth_invalid_at ? g.auth_invalid_reason : m.auth_invalid_reason,
        last_quota: g?.last_quota ?? m.last_quota };
    }),
  }));
  const groups = new Map<string, GatewayProfile[]>();
  const providers = gateways.filter(g => g.enabled && g.protocol !== 'native-oauth')
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
  for (const g of providers) {
    for (const slug of exposedGatewayModels(g, cache)) {
      if (covered.has(slug)) continue;
      const group = groups.get(slug);
      if (group) group.push(g);
      else groups.set(slug, [g]);
    }
  }
  const reserved = new Set([...covered, ...groups.keys()]);
  for (const [slug, group] of groups) {
    const id = modelId(slug, reserved);
    reserved.add(id);
    const pooled = group.length > 1;
    const runtime = store.implicit_runtime && Object.hasOwn(store.implicit_runtime, id) ? store.implicit_runtime[id] : undefined;
    result.push({
      id, name: slug, model_alias: slug, enabled: true, strategy: 'inherit', effective_strategy: store.default_strategy ?? 'least_busy',
      gateway_id: pooled ? toDshPoolGatewayId(id) : group[0].id, is_pool: pooled, is_explicit: false,
      rr_cursor: runtime?.rr_cursor ?? 0, session_bindings: runtime?.session_bindings ?? {}, created_at: '', updated_at: '',
      members: group.map(g => ({
        id: g.id, gateway_id: g.id, gateway_name: g.name, model: slug, enabled: true, order: g.order ?? 999,
        max_concurrency: g.max_concurrency ?? 0, cooldown_until: g.cooldown_until ?? null, cooldown_reason: g.cooldown_reason ?? '',
        auth_invalid_at: g.auth_invalid_at, auth_invalid_reason: g.auth_invalid_reason, last_quota: g.last_quota,
      })),
    });
  }
  return result;
}

function modify<T>(dataDir: string, change: (store: DshPoolsStore, timestamp: string) => T): T {
  const path = getDshPoolsFilePath(dataDir);
  return withFileLock(path, () => {
    const store = loadDshPoolsStore(dataDir);
    store.updated_at = new Date().toISOString();
    const result = change(store, store.updated_at);
    atomicWriteJson(path, store);
    return result;
  });
}

function requirePool(store: DshPoolsStore, id: string) {
  const pool = store.pools.find(p => p.id === id);
  if (!pool) throw new Error('Unknown DSH pool: ' + id);
  return pool;
}

function requireMember(pool: DshPoolEntry, id: string) {
  const member = pool.members.find(m => m.id === id);
  if (!member) throw new Error('Unknown DSH pool member: ' + id);
  return member;
}

function validStrategy(strategy: DshPoolStrategy) {
  if (!['sequential', 'least_busy', 'round_robin', 'most_remaining', 'off_peak'].includes(strategy)) {
    throw new Error('Unknown DSH pool strategy: ' + strategy);
  }
  return strategy;
}

type MemberInput = Partial<DshPoolMember> & Pick<DshPoolMember, 'id' | 'gateway_id' | 'model'>;
type PoolInput = Partial<Pick<DshPoolEntry, 'name' | 'model_alias' | 'strategy' | 'enabled'>> &
  { id: string; members?: MemberInput[] };

function normalizeMember(input: MemberInput, index: number, previous?: DshPoolMember): DshPoolMember {
  const id = assertSafeId(input.id, 'member id');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new Error('Invalid enabled flag for DSH pool member: ' + id);
  }
  const gateway_id = assertSafeId(input.gateway_id, 'member gateway id');
  const model = input.model.trim();
  if (!model) throw new Error('Missing model for DSH pool member: ' + id);
  const existing = previous?.gateway_id === gateway_id && previous.model === model ? previous : undefined;
  const member = {
    enabled: true, order: index, max_concurrency: 0, cooldown_until: null, cooldown_reason: '',
    ...existing, ...input, id, gateway_id, model,
  };
  if (!Number.isSafeInteger(member.max_concurrency) || !Number.isFinite(member.order)) {
    throw new Error('Invalid concurrency or order for DSH pool member: ' + id);
  }
  return { ...member, enabled: member.enabled === true };
}

export function saveDshPool(dataDir: string, input: PoolInput): DshPoolEntry {
  return modify(dataDir, (store, now) => {
    const id = assertSafeId(input.id, 'pool id');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw new Error('Invalid enabled flag for DSH pool: ' + id);
    }
    const existing = store.pools.find(p => p.id === id);
    const pool: DshPoolEntry = existing ?? {
      id, name: id, model_alias: id, enabled: true, strategy: 'inherit', members: [],
      rr_cursor: 0, session_bindings: {}, created_at: now, updated_at: now,
    };
    pool.name = input.name?.trim() || pool.name;
    pool.model_alias = input.model_alias?.trim() || pool.model_alias;
    const strategy = input.strategy ?? pool.strategy;
    pool.strategy = strategy === 'inherit' ? strategy : validStrategy(strategy);
    pool.enabled = (input.enabled ?? pool.enabled) === true;
    if (input.members) {
      const members = input.members.map((m, i) => normalizeMember(m, i, pool.members.find(prev => prev.id === m.id)));
      if (new Set(members.map(m => m.id)).size !== members.length) throw new Error('Duplicate DSH pool member id');
      pool.members = members;
    }
    pool.updated_at = now;
    if (!existing) store.pools.push(pool);
    return pool;
  });
}

export function deleteDshPool(dataDir: string, poolId: string) {
  return modify(dataDir, store => {
    store.pools.splice(store.pools.indexOf(requirePool(store, poolId)), 1);
    return store;
  });
}

export function setDshPoolStrategy(dataDir: string, poolId: string, strategy: DshPoolEntry['strategy']) {
  return modify(dataDir, (store, now) => Object.assign(requirePool(store, poolId), {
    strategy: strategy === 'inherit' ? strategy : validStrategy(strategy), rr_cursor: 0, updated_at: now,
  }));
}

export function reorderDshPoolMembers(dataDir: string, poolId: string, ids: readonly string[]) {
  return modify(dataDir, (store, now) => {
    const pool = requirePool(store, poolId);
    const ordered = new Set(ids.map(id => requireMember(pool, id)));
    for (const member of pool.members.sort((a, b) => a.order - b.order)) ordered.add(member);
    pool.members = [...ordered];
    pool.members.forEach((m, i) => { m.order = i; });
    pool.rr_cursor = 0;
    pool.updated_at = now;
    return pool;
  });
}

export function updateDshPoolMember(dataDir: string, poolId: string, memberId: string,
  patch: Partial<Omit<DshPoolMember, 'id'>>) {
  return modify(dataDir, (store, now) => {
    const pool = requirePool(store, poolId);
    const previous = requireMember(pool, memberId);
    const member = normalizeMember({
      gateway_id: previous.gateway_id, model: previous.model, order: previous.order,
      enabled: previous.enabled, label: previous.label, max_concurrency: previous.max_concurrency,
      ...patch, id: memberId,
    }, previous.order, previous);
    pool.members[pool.members.indexOf(previous)] = member;
    pool.updated_at = now;
    return member;
  });
}

type MemberTarget = Pick<DshPoolMember, 'gateway_id' | 'model'>;

function matchesTarget(member: DshPoolMember, target?: MemberTarget) {
  return !target || (target.gateway_id === member.gateway_id && target.model === member.model);
}

// A gateway or model may have been replaced while the backend request was in flight.
function recordMemberHealth(dataDir: string, poolId: string, memberId: string, patch: Partial<DshPoolMember>,
  target?: MemberTarget & { secret_ref?: string }) {
  return modify(dataDir, (store, now) => {
    const pool = store.pools.find(p => p.id === poolId);
    const member = pool?.members.find(m => m.id === memberId);
    if (!pool || !member || !matchesTarget(member, target)) return;
    // A failed request can finish after its gateway key was replaced and member health cleared.
    if (target?.secret_ref !== undefined &&
        loadGatewaysStore(dataDir).gateways.find(g => g.id === target.gateway_id)?.secret_ref !== target.secret_ref) return;
    pool.updated_at = now;
    return Object.assign(member, patch);
  });
}

export function markDshPoolMemberCooldown(dataDir: string, poolId: string, memberId: string, until: number | null, reason: string, target?: MemberTarget) {
  return recordMemberHealth(dataDir, poolId, memberId, { cooldown_until: until, cooldown_reason: reason }, target);
}

export function markDshPoolMemberAuthInvalid(dataDir: string, poolId: string, memberId: string, reason: string,
  target?: MemberTarget & { secret_ref?: string }) {
  return recordMemberHealth(dataDir, poolId, memberId, { auth_invalid_at: new Date().toISOString(), auth_invalid_reason: reason }, target);
}

export function clearDshPoolMembersAuthInvalid(dataDir: string, gatewayId: string) {
  if (!existsSync(getDshPoolsFilePath(dataDir))) return;
  modify(dataDir, (store, now) => {
    for (const pool of store.pools) {
      for (const member of pool.members) {
        if (member.gateway_id !== gatewayId || (!member.auth_invalid_at && !member.auth_invalid_reason)) continue;
        delete member.auth_invalid_at;
        delete member.auth_invalid_reason;
        pool.updated_at = now;
      }
    }
  });
}

export function updateDshPoolMemberQuota(dataDir: string, poolId: string, memberId: string, quota: DshMemberQuotaSummary | null) {
  return updateDshPoolMember(dataDir, poolId, memberId, { last_quota: quota });
}

export function applyGatewayQuotas(dataDir: string, poolId: string | undefined, quotas: ReadonlyMap<string, DshMemberQuotaSummary> | ReadonlySet<string>) {
  return modify(dataDir, (store, now) => {
    // Refreshes and endpoint changes mirror the latest committed gateway state under the pool lock.
    const snapshots = 'get' in quotas ? quotas : new Map(loadGatewaysStore(dataDir).gateways
      .filter(g => quotas.has(g.id)).map(g => [g.id, g.last_quota]));
    for (const pool of store.pools) {
      if (poolId && pool.id !== poolId) continue;
      for (const member of pool.members) {
        if (!snapshots.has(member.gateway_id)) continue;
        const quota = snapshots.get(member.gateway_id);
        if (!quota || !member.last_quota || member.last_quota.fetched_at <= quota.fetched_at) {
          member.last_quota = quota;
          pool.updated_at = now;
        }
      }
    }
    return store;
  });
}

export function bindSessionToDshPoolMember(dataDir: string, poolId: string, sessionId: string, memberId: string,
  target?: MemberTarget) {
  if (!sessionId) return;
  modify(dataDir, (store, now) => {
    const explicit = store.pools.find(p => p.id === poolId);
    const pool = explicit ?? listUnifiedDshModels(dataDir, store).find(p => p.id === poolId && !p.is_explicit);
    const member = pool?.members.find(m => m.id === memberId);
    if (!pool || !member || !matchesTarget(member, target)) return;
    pool.session_bindings = { ...pool.session_bindings, [sessionId]: {
      member_id: member.id, gateway_id: member.gateway_id, model: member.model, updated_at: now,
    } };
    pool.updated_at = now;
    if (!explicit) saveImplicitRuntime(store, pool);
  });
}

export function isOpenCodeGoPeakWindow(nowMs: number): boolean {
  const date = new Date(nowMs);
  const hour = date.getUTCHours();
  return date.getUTCDay() >= 1 && date.getUTCDay() <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

export const isDeepSeekPeakWindow = isOpenCodeGoPeakWindow;

const PEAK_QUOTA_FRESHNESS_MS = 30 * 60_000;

export function isGatewayInPeak2x(
  gw: Pick<GatewayProfile, 'name' | 'base_url' | 'models' | 'default_model' | 'last_quota' | 'peak_2x_window'>,
  nowMs = Date.now(),
): boolean {
  if (gw.peak_2x_window === 'none') return false;
  if (gw.peak_2x_window === 'deepseek') return isDeepSeekPeakWindow(nowMs);
  const quota = gw.last_quota;
  if (quota && typeof quota.is_peak_2x === 'boolean') {
    const fetchedAt = Date.parse(quota.fetched_at);
    if (Number.isFinite(fetchedAt) && Math.abs(nowMs - fetchedAt) <= PEAK_QUOTA_FRESHNESS_MS) {
      return quota.is_peak_2x;
    }
  }
  const kind = detectGatewayQuotaKind(gw);
  const deepSeekFamily = kind === 'opencode-go' || kind === 'deepseek-official'
    || /workbuddy/i.test(gw.name + ' ' + gw.base_url)
    || [gw.default_model, ...(gw.models || [])].some(model => /^deepseek/i.test(model || ''));
  return deepSeekFamily && isDeepSeekPeakWindow(nowMs);
}

function saveImplicitRuntime(store: DshPoolsStore, pool: DshPoolEntry) {
  store.implicit_runtime = { ...store.implicit_runtime, [pool.id]: { rr_cursor: pool.rr_cursor, session_bindings: pool.session_bindings } };
}

interface Lease {
  run_id: string;
  pool_id: string;
  member_id: string;
  gateway_id: string;
  model: string;
  pid: number;
  acquired_at: string | number;
}

function readLeases(dataDir: string): Lease[] {
  return readJsonSafe<{ leases: Lease[] }>(getDshPoolLeasesFilePath(dataDir))?.leases ?? [];
}

function writeLeases(dataDir: string, leases: Lease[]) {
  atomicWriteJson(getDshPoolLeasesFilePath(dataDir), { schema_version: 1, leases });
}

// All lease operations share the pool store lock with membership and cursor updates.
function liveLeases(dataDir: string, now: number) {
  const leases = readLeases(dataDir);
  const live = new Map<string, Lease>();
  for (const lease of leases) {
    if (!Number.isSafeInteger(lease.pid) || lease.pid <= 0) continue;
    try { process.kill(lease.pid, 0); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') continue; }
    const acquired = typeof lease.acquired_at === 'number' ? lease.acquired_at : Date.parse(lease.acquired_at);
    if (!Number.isFinite(acquired) || now - acquired > 6 * 3600_000) {
      const filename = assertSafeRunId(lease.run_id) + '.json';
      if (![getActiveDirPath(dataDir), getPendingDirPath(dataDir)].some(dir => existsSync(join(dir, filename)))) continue;
    }
    live.set(lease.run_id, lease);
  }
  const result = [...live.values()];
  if (result.length !== leases.length) writeLeases(dataDir, result);
  return result;
}

function occupancy(leases: Lease[], poolId?: string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const lease of leases) {
    if (poolId !== undefined && lease.pool_id !== poolId) continue;
    const id = poolId === undefined ? lease.gateway_id : lease.member_id;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

export function getDshPoolLiveOccupancy(dataDir: string, poolId: string, now = Date.now()) {
  return withFileLock(getDshPoolsFilePath(dataDir), () => occupancy(liveLeases(dataDir, now), poolId));
}

export function getDshGatewayLiveOccupancy(dataDir: string, now = Date.now()) {
  return withFileLock(getDshPoolsFilePath(dataDir), () => occupancy(liveLeases(dataDir, now)));
}

export function acquireDirectDshLease(dataDir: string, runId: string, gatewayId: string, model: string) {
  assertSafeRunId(runId);
  withFileLock(getDshPoolsFilePath(dataDir), () => {
    const leases = liveLeases(dataDir, Date.now());
    const prior = leases.find(l => l.run_id === runId);
    if (prior && (prior.pool_id !== '__direct__' || prior.pid !== process.pid)) throw new Error('Run already holds a DSH lease: ' + runId);
    writeLeases(dataDir, [...leases.filter(l => l !== prior), { run_id: runId, pool_id: '__direct__', member_id: gatewayId,
      gateway_id: gatewayId, model, pid: process.pid, acquired_at: new Date().toISOString() }]);
  });
}

function isHealthy(member: Pick<GatewayProfile, 'enabled' | 'auth_invalid_at' | 'cooldown_until' | 'last_quota'>, now: number) {
  if (member.enabled !== true || member.auth_invalid_at || (member.cooldown_until ?? 0) > now) return false;
  const q = member.last_quota;
  if (!q) return true;
  return q.is_available !== false && ![q.rolling, q.weekly, q.monthly, ...(q.windows ?? [])].some(w =>
    w && (w.resets_at == null || w.resets_at > now) && (w.used_percent >= 100 || w.remaining_percent <= 0));
}

export function acquireDshPoolMember(dataDir: string, poolId: string, opts: {
  runId: string; pid?: number; sessionId?: string; excludeMemberIds?: Iterable<string>; now?: number;
  env?: NodeJS.ProcessEnv; supportsModel?: (gatewayId: string, model: string) => boolean;
}) {
  const runId = assertSafeRunId(opts.runId);
  const pid = opts.pid ?? process.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid DSH lease PID');
  const path = getDshPoolsFilePath(dataDir);
  return withFileLock(path, () => {
    const store = loadDshPoolsStore(dataDir);
    const profiles = loadGatewaysStore(dataDir).gateways;
    const now = opts.now ?? Date.now();
    const leases = liveLeases(dataDir, now);
    const prior = leases.find(l => l.run_id === runId);
    if (prior && (prior.pool_id !== poolId || prior.pid !== pid)) throw new Error('Run already holds a DSH lease: ' + runId);
    const explicit = store.pools.find(p => p.id === poolId);
    // A provider can be removed mid-run, leaving one provider for a previously merged slug.
    const pool = explicit ?? listUnifiedDshModels(dataDir, store, profiles).find(p => p.id === poolId);
    if (!pool) throw new Error('Unknown DSH pool: ' + poolId);
    const counts = occupancy(leases.filter(l => l !== prior));
    const gateways = new Map(profiles.filter(g => g.protocol !== 'native-oauth' && isHealthy(g, now)).map(g => [g.id, g]));
    const excluded = new Set(opts.excludeMemberIds);
    const ordered = pool.members.slice().sort((a, b) => a.order - b.order ||
      (gateways.get(a.gateway_id)?.order ?? a.order) - (gateways.get(b.gateway_id)?.order ?? b.order));
    const candidates = ordered.filter(m => {
      const g = gateways.get(m.gateway_id);
      if (pool.enabled !== true || !g || excluded.has(m.id) || !isHealthy(m, now)) return false;
      if (g.auth_type !== 'native' && !resolveGatewaySecret(dataDir, g, opts.env)) return false;
      const declaresModels = g.models.length > 0 || Boolean(g.default_model);
      if (declaresModels && !exposedGatewayModels(g).includes(m.model)) return false;
      return opts.supportsModel?.(g.id, m.model) ?? true;
    });
    const binding = opts.sessionId && Object.hasOwn(pool.session_bindings, opts.sessionId) ? pool.session_bindings[opts.sessionId] : undefined;
    const sticky = binding && candidates.find(m => m.id === binding.member_id && matchesTarget(m, binding));
    const member = candidates.find(m => m.id === prior?.member_id && matchesTarget(m, prior)) ?? sticky
      ?? rankMembers(pool, resolveEffectivePoolStrategy(store, pool), ordered, candidates, counts, gateways, now);
    const affinity = { sticky: Boolean(sticky && member === sticky), stickyExhausted: Boolean(binding && !sticky) };
    if (!member) return { member: null, gateway: null, ...affinity };
    const timestamp = new Date(now).toISOString();
    store.updated_at = pool.updated_at = member.last_used_at = timestamp;
    if (!explicit) saveImplicitRuntime(store, pool);
    atomicWriteJson(path, store);
    writeLeases(dataDir, [...leases.filter(l => l !== prior), {
      run_id: runId, pool_id: poolId, member_id: member.id, gateway_id: member.gateway_id,
      model: member.model, pid, acquired_at: timestamp,
    }]);
    return { member, gateway: gateways.get(member.gateway_id)!, ...affinity };
  });
}

function rankMembers(pool: DshPoolEntry, strategy: DshPoolStrategy, ordered: DshPoolMember[], candidates: DshPoolMember[],
  counts: Record<string, number>, gateways: Map<string, GatewayProfile>, now: number): DshPoolMember | undefined {
  const flight = (m: DshPoolMember) => Object.hasOwn(counts, m.gateway_id) ? counts[m.gateway_id] : 0;
  const cap = (m: DshPoolMember) => m.max_concurrency > 0 ? m.max_concurrency : gateways.get(m.gateway_id)?.max_concurrency ?? 0;
  const byFlight = (a: DshPoolMember, b: DshPoolMember) => flight(a) - flight(b) || a.order - b.order;
  const underCap = candidates.filter(m => cap(m) <= 0 || flight(m) < cap(m));
  if (!underCap.length) return candidates.sort(byFlight)[0];
  const quotaFor = (m: DshPoolMember) => gateways.get(m.gateway_id)?.last_quota ?? m.last_quota;
  const kind = (m: DshPoolMember) => quotaFor(m)?.provider_kind ?? detectGatewayQuotaKind(gateways.get(m.gateway_id)!);
  switch (strategy) {
    case 'round_robin': {
      const start = pool.rr_cursor % ordered.length;
      const eligible = new Set(underCap);
      const next = [...ordered.slice(start), ...ordered.slice(0, start)].find(m => eligible.has(m))!;
      pool.rr_cursor = (ordered.indexOf(next) + 1) % ordered.length;
      return next;
    }
    case 'least_busy': {
      const ratio = (m: DshPoolMember) => flight(m) / (cap(m) || 1);
      return underCap.sort((a, b) => ratio(a) - ratio(b) || byFlight(a, b))[0];
    }
    case 'most_remaining': {
      const remaining = (m: DshPoolMember) => {
        const quota = quotaFor(m);
        if (quota?.windows?.length) return Math.min(...quota.windows.map(w => w.remaining_percent));
        if (kind(m) === 'deepseek-official' || quota?.is_available !== undefined) return quota?.is_available ? 80 : 0;
        if (kind(m) !== 'opencode-go' && !(quota?.rolling || quota?.weekly || quota?.monthly)) return 75;
        return Math.min(quota?.rolling?.remaining_percent ?? 100, quota?.weekly?.remaining_percent ?? 100,
          quota?.monthly?.remaining_percent ?? 100);
      };
      return underCap.sort((a, b) => remaining(b) - remaining(a) || byFlight(a, b))[0];
    }
    case 'off_peak': {
      const peak = isOpenCodeGoPeakWindow(now);
      const tiers = { 'deepseek-official': 2, 'opencode-go': peak ? 1 : 0, generic: peak ? 0 : 1, custom: peak ? 0 : 1 };
      const inPeak2x = (m: DshPoolMember) => isGatewayInPeak2x(gateways.get(m.gateway_id)!, now) ? 1 : 0;
      return underCap.sort((a, b) => inPeak2x(a) - inPeak2x(b)
        || tiers[kind(a)] - tiers[kind(b)] || byFlight(a, b))[0];
    }
    case 'sequential': return underCap[0];
  }
}

export function releaseDshPoolLease(dataDir: string, runId: string) {
  withFileLock(getDshPoolsFilePath(dataDir), () => {
    const leases = readLeases(dataDir);
    const remaining = leases.filter(lease => lease.run_id !== runId);
    if (remaining.length !== leases.length) writeLeases(dataDir, remaining);
  });
}
