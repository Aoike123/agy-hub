import { applyGatewayQuotas, isDeepSeekPeakWindow, isOpenCodeGoPeakWindow, listUnifiedDshModels, loadDshPoolsStore } from './dsh-pools.js';
import {
  loadGatewaysStore, redactSecrets, resolveDedicatedGatewayQuotaToken, resolveGatewayQuotaSecret,
  resolveGatewaySecret, updateGatewayQuota,
} from './gateways.js';
import type { DshMemberQuotaSummary, DshMemberQuotaWindow, GatewayProfile } from './types.js';

function customEndpoint(value?: string) {
  const text = value?.trim();
  if (!text || !URL.canParse(text)) return;
  const url = new URL(text);
  if (url.protocol === 'http:' || url.protocol === 'https:') return url;
}

export function detectGatewayQuotaKind(gateway: Pick<GatewayProfile, 'base_url' | 'deepseek_official' | 'quota_url'>): DshMemberQuotaSummary['provider_kind'] {
  const custom = customEndpoint(gateway.quota_url);
  const url = custom ?? customEndpoint(gateway.base_url);
  if (url?.hostname === 'opencode.ai' && /^\/(inference|zen)\/go(?:\/|$)/.test(url.pathname)) return 'opencode-go';
  if (url?.hostname === 'api.deepseek.com') return 'deepseek-official';
  return custom ? 'custom' : 'generic';
}

function isBareApiBaseUrl(url: URL): boolean {
  if (url.search || url.hash) return false;
  const p = url.pathname.replace(/\/+$/, '');
  return p === '' || /^\/v\d+(?:beta\d*)?$/i.test(p);
}

function deriveNewApiQuotaUrls(base: URL): string[] {
  const cleanPath = base.pathname.replace(/\/+$/, '');
  const prefix = cleanPath.replace(/\/v\d+(?:beta\d*)?$/i, '');
  const apiPrefix = prefix.replace(/\/api$/i, '');
  return [...new Set([
    base.origin + apiPrefix + '/api/usage/token/',
    ...(apiPrefix ? [base.origin + '/api/usage/token/'] : []),
    base.origin + (cleanPath || '/v1') + '/credits',
  ])];
}

interface QuotaOptions {
  fetchFn?: typeof fetch;
  now?: number;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

type JsonObject = Record<string, unknown>;
type Redact = (value: unknown) => string;
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasQuotaData(q: DshMemberQuotaSummary): boolean {
  return Boolean(q.balances?.length || q.windows?.length || q.summary_text || typeof q.is_available === 'boolean' ||
    q.rolling || q.weekly || q.monthly);
}

function isExplicitFailureEnvelope(raw: unknown): boolean {
  return object(raw) && (raw.success === false || raw.code === false || object(raw.error));
}

function buildQuotaHeaders(gateway: GatewayProfile, secret: string, dedicatedToken: string, targetUrl: URL, forceBearer: boolean): Record<string, string> {
  if (dedicatedToken || targetUrl.origin !== customEndpoint(gateway.base_url)?.origin) {
    const headers = Object.fromEntries(Object.entries(gateway.extra_headers ?? {}).filter(
      ([name]) => /^(?:user-agent|accept|accept-language)$/i.test(name),
    ));
    headers.Authorization = 'Bearer ' + secret;
    return headers;
  }
  if (forceBearer) {
    return {
      ...Object.fromEntries(Object.entries(gateway.extra_headers ?? {}).filter(([name]) => !/^authorization$/i.test(name))),
      Authorization: 'Bearer ' + secret,
    };
  }
  return gateway.protocol === 'anthropic-messages'
    ? { 'x-api-key': secret, 'anthropic-version': '2023-06-01', ...gateway.extra_headers }
    : { Authorization: 'Bearer ' + secret, ...gateway.extra_headers };
}

function quotaErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause;
  const detail = object(cause) ? cause.code || cause.message : cause;
  return detail ? err.message + ' (' + String(detail) + ')' : err.message;
}

function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function resetTime(value: unknown): number | null {
  const n = numeric(value);
  if (n !== undefined) return n < 1e11 ? n * 1000 : n;
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function percentages(raw: JsonObject) {
  const remaining = numeric(raw.remaining_percent);
  const used = numeric(raw.used_percent ?? raw.percent) ?? (remaining === undefined ? undefined : 100 - remaining);
  if (used === undefined) return;
  return { used_percent: used, remaining_percent: Math.max(0, remaining ?? 100 - used) };
}

function quotaWindow(raw: unknown, redact: Redact): DshMemberQuotaWindow | null {
  if (!object(raw)) return null;
  const percents = percentages(raw);
  const reset = resetTime(raw.resetsAt ?? raw.resets_at);
  return percents && reset !== null ? { ...percents, status: redact(raw.status), resets_at: reset } : null;
}

const compactCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function balance(currency: string, remaining: number, redact: Redact) {
  return { currency, total_balance: redact(remaining), granted_balance: '', topped_up_balance: '' };
}

function limitWindow(label: string, limit: number, used?: number, remaining?: number) {
  const consumed = used ?? (remaining === undefined ? 0 : limit - remaining);
  const used_percent = 100 * consumed / limit;
  const left = remaining === undefined ? 100 - used_percent : 100 * remaining / limit;
  return { label, used_percent, remaining_percent: Math.max(0, Math.min(100, left)) };
}

function newApiTokenQuota(value: JsonObject, redact: Redact): Partial<DshMemberQuotaSummary> {
  const used = numeric(value.total_used);
  if (value.unlimited_quota === true) {
    return { is_available: true, summary_text: redact(used && used > 0 ? 'Unlimited · Used ' + used : 'Unlimited') };
  }
  const total = numeric(value.total_granted ?? value.total_credits);
  const remaining = numeric(value.total_available) ?? (total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined);
  const scoped = typeof value.scope === 'string';
  const creditUnit = value.object === 'credits' || (value.object === 'token_usage' && scoped);
  const currency = redact(value.currency ?? value.unit ?? (creditUnit ? 'Credits' : ''));
  const poolBalanceOnly = scoped && (used === undefined || used === 0) && remaining !== undefined && remaining === total;
  return {
    balances: remaining === undefined ? [] : [balance(currency, remaining, redact)],
    is_available: remaining === undefined ? undefined : remaining > 0,
    windows: total !== undefined && total > 0 && !poolBalanceOnly ? [{
      ...limitWindow('Quota', total, used, remaining), resets_at: resetTime(value.expires_at ?? value.expired_time),
    }] : undefined,
  };
}

const keyMeters = { credits: 'Credits', tokens: 'Tokens', daily_tokens: 'Daily' };
function workBuddyKeyQuota(value: JsonObject, redact: Redact): Partial<DshMemberQuotaSummary> | undefined {
  const meters = Object.entries(keyMeters).flatMap(([field, label]) => {
    const meter = value[field];
    return object(meter) && ['used', 'limit', 'remaining'].some(k => Object.hasOwn(meter, k))
      ? [{ label, used: numeric(meter.used), limit: numeric(meter.limit), remaining: numeric(meter.remaining) }] : [];
  });
  if (value.object !== 'key.usage' && !meters.length) return;
  const key = object(value.key) ? value.key : {};
  const result: Partial<DshMemberQuotaSummary> = { is_available: key.enabled !== false && key.expired !== true };
  const windows = [];
  const counts = [];
  for (const { label, used, limit, remaining } of meters) {
    if (limit !== undefined && limit > 0) {
      windows.push(limitWindow(label, limit, used, remaining));
      if ((used !== undefined && used >= limit) || (remaining !== undefined && remaining <= 0)) result.is_available = false;
    }
    if (label === 'Credits' && remaining !== undefined) result.balances = [balance(label, remaining, redact)];
    if (used !== undefined) counts.push(label + ' ' + (label === 'Credits' ? used : compactCount.format(used) + ' tok'));
  }
  if (windows.length) result.windows = windows;
  else result.summary_text = redact(counts.join(' · ') || 'Unlimited');
  return result;
}

const remainingFields = ['remaining', 'remaining_credits', 'balance', 'credits'];
const usedFields = ['used', 'used_credits'];
const totalFields = ['total', 'total_credits', 'limit'];
function firstNumber(row: JsonObject, fields: string[]) {
  for (const field of fields) {
    const n = numeric(row[field]);
    if (n !== undefined) return n;
  }
}

function workBuddyAccounts(value: unknown, redact: Redact): Partial<DshMemberQuotaSummary> | undefined {
  const stats = object(value) ? value : {};
  const collection = Array.isArray(value) ? value : stats.accounts ?? stats.snapshots ?? stats.items;
  let rows: JsonObject[] | undefined;
  if (Array.isArray(collection)) rows = collection.filter(object);
  else if (object(collection)) rows = Object.values(collection).filter(object);
  else {
    const accountFields = [...remainingFields, ...usedFields, ...totalFields];
    const entries = Object.values(stats);
    if (entries.length && entries.every(object) && entries.some(row => accountFields.some(k => Object.hasOwn(row, k)))) {
      rows = entries;
    }
  }
  const hasStats = ['remaining_credits', 'used_credits', 'active_accounts', 'total_accounts', 'today_tokens', 'total_tokens']
    .some(k => Object.hasOwn(stats, k));
  if (!rows && !hasStats) return;
  const active = rows?.filter(row => row.enabled !== false && row.deleted !== true && row.status !== 'disabled');
  const source = active ?? [stats];
  let remaining: number | undefined, used: number | undefined, total: number | undefined;
  for (const row of source) {
    const r = firstNumber(row, remainingFields);
    const t = firstNumber(row, totalFields);
    const u = firstNumber(row, usedFields) ?? (t !== undefined && r !== undefined ? t - r : undefined);
    if (r !== undefined) remaining = (remaining ?? 0) + r;
    if (u !== undefined) used = (used ?? 0) + u;
    if (t !== undefined) total = (total ?? 0) + t;
  }
  const count = active?.length ?? numeric(stats.active_accounts) ?? numeric(stats.total_accounts);
  const today = numeric(stats.today_tokens), tokens = numeric(stats.total_tokens);
  const parts = [];
  if (count !== undefined) parts.push(count + (count === 1 ? ' account' : ' accounts'));
  if (today !== undefined) parts.push('Today ' + compactCount.format(today) + ' tok');
  if (tokens !== undefined) parts.push('Total ' + compactCount.format(tokens) + ' tok');
  return {
    balances: remaining === undefined ? undefined : [balance('Credits', remaining, redact)],
    windows: total !== undefined && total > 0 ? [limitWindow('Credits', total, used, remaining)] : undefined,
    is_available: remaining === undefined ? undefined : remaining > 0,
    summary_text: parts.length ? redact(parts.join(' · ')) : undefined,
  };
}

function unwrapQuota(data: unknown) {
  let value = data;
  let peak: unknown;
  while (object(value)) {
    peak ??= value.is_peak_2x ?? value.isPeak2x;
    if (value.data !== undefined) value = value.data;
    else if (object(value.usage)) value = value.usage;
    else break;
  }
  return { value, peak };
}

function parseQuota({ value, peak }: ReturnType<typeof unwrapQuota>, summary: DshMemberQuotaSummary, now: number, redact: Redact, strict = false): DshMemberQuotaSummary | null {
  const result = (res: DshMemberQuotaSummary) => !strict || hasQuotaData(res) ? res : null;
  if (Array.isArray(value)) return result({ ...summary, ...workBuddyAccounts(value, redact) });
  if (!object(value)) return strict ? null : { ...summary, summary_text: redact(value) };
  if (['rolling', 'weekly', 'monthly'].some(key => Object.hasOwn(value, key))) {
    const mapped = { rolling: quotaWindow(value.rolling, redact), weekly: quotaWindow(value.weekly, redact),
      monthly: quotaWindow(value.monthly, redact) };
    const windows = Object.entries(mapped).flatMap(([label, w]) => w ? [{
      label, used_percent: w.used_percent, remaining_percent: w.remaining_percent, resets_at: w.resets_at,
    }] : []);
    return result({ ...summary, ...mapped, windows, is_peak_2x: typeof peak === 'boolean' ? peak : isOpenCodeGoPeakWindow(now) });
  }
  if (value.object === 'token_usage' || ['total_granted', 'total_available', 'total_used', 'unlimited_quota'].some(k => Object.hasOwn(value, k))) {
    return result({ ...summary, ...newApiTokenQuota(value, redact) });
  }
  const keyQuota = workBuddyKeyQuota(value, redact);
  if (keyQuota) return result({ ...summary, ...keyQuota });
  if (typeof value.is_available === 'boolean' || Array.isArray(value.balance_infos)) {
    const balances = Array.isArray(value.balance_infos) ? value.balance_infos.filter(object).map(b => ({
      currency: redact(b.currency), total_balance: redact(b.total_balance),
      granted_balance: redact(b.granted_balance), topped_up_balance: redact(b.topped_up_balance),
    })) : [];
    return result({ ...summary, is_available: typeof value.is_available === 'boolean' ? value.is_available : undefined, balances,
      is_peak_2x: isDeepSeekPeakWindow(now) });
  }
  if (Array.isArray(value.windows)) {
    const windows = value.windows.filter(object).flatMap(w => {
      const percents = percentages(w);
      return percents ? [{ label: redact(w.label ?? w.name), ...percents, resets_at: resetTime(w.resets_at ?? w.resetsAt) }] : [];
    });
    return result({ ...summary, windows });
  }
  const accounts = workBuddyAccounts(value, redact);
  if (accounts) return result({ ...summary, ...accounts });
  const used = numeric(value.total_usage ?? value.used_quota ?? value.used);
  const remaining = numeric(value.remaining ?? value.balance ?? value.credits);
  const total = numeric(value.total_credits ?? value.quota ?? value.total)
    ?? (remaining !== undefined && used !== undefined ? remaining + used : undefined);
  if (remaining !== undefined || total !== undefined) {
    const balance = remaining ?? (total! - (used ?? 0));
    const currency = redact(value.currency ?? value.unit);
    const parsed: DshMemberQuotaSummary = { ...summary, balances: [{
      currency, total_balance: redact(balance), granted_balance: '', topped_up_balance: '',
    }] };
    if (total !== undefined && total > 0) {
      const percent = 100 * (used ?? total - balance) / total;
      parsed.windows = [{ label: currency || 'Quota', used_percent: percent, remaining_percent: Math.max(0, 100 - percent) }];
    }
    return result(parsed);
  }
  if (strict) return null;
  const scalars = Object.entries(value).filter(([, v]) => ['number', 'boolean', 'string'].includes(typeof v));
  return { ...summary, summary_text: scalars.map(([k, v]) => redact(k) + ': ' + redact(v)).join(', ').slice(0, 500) };
}

export async function fetchDshGatewayQuota(dataDir: string, gateway: GatewayProfile, opts: QuotaOptions = {}): Promise<DshMemberQuotaSummary> {
  const provider_kind = detectGatewayQuotaKind(gateway);
  const now = opts.now ?? Date.now();
  const summary = { provider_kind, fetched_at: new Date(now).toISOString() };
  let secret = '';
  const extraSecrets = Object.entries(gateway.extra_headers ?? {}).filter(([name]) => /key|token|auth|secret|cookie|credential/i.test(name)).map(([, v]) => v);
  const redact = (value: unknown) => redactSecrets(String(value ?? ''), dataDir, [secret, ...extraSecrets]);
  try {
    const base = customEndpoint(gateway.base_url);
    if (provider_kind === 'generic' && !base) return summary;
    let dedicatedToken: string;
    try {
      dedicatedToken = resolveDedicatedGatewayQuotaToken(dataDir, gateway);
      try {
        extraSecrets.push(resolveGatewaySecret(dataDir, gateway, opts.env));
      } catch {
        // The quota credential can be used independently of the inference key.
      }
      secret = resolveGatewayQuotaSecret(dataDir, gateway, opts.env, dedicatedToken);
      if (!secret) throw new Error('Missing API key for gateway ' + gateway.id);
    } catch (err) {
      if (provider_kind === 'generic') return summary;
      throw err;
    }
    const doGet = (target: URL, forceBearer: boolean) => (opts.fetchFn ?? fetch)(target.href, {
      method: 'GET', headers: buildQuotaHeaders(gateway, secret, dedicatedToken, target, forceBearer),
      redirect: 'error', signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    });
    const endpoint = customEndpoint(gateway.quota_url);
    if (provider_kind === 'generic') {
      for (const target of deriveNewApiQuotaUrls(base!)) {
        try {
          const resp = await doGet(new URL(target), true);
          if (!resp.ok) continue;
          const raw: unknown = await resp.json();
          if (isExplicitFailureEnvelope(raw)) continue;
          const parsed = parseQuota(unwrapQuota(raw), summary, now, redact, true);
          if (parsed) return parsed;
        } catch {
          continue;
        }
      }
      return summary;
    }
    if (provider_kind === 'custom' && endpoint && isBareApiBaseUrl(endpoint)) {
      let firstErr: unknown;
      for (const target of deriveNewApiQuotaUrls(endpoint)) {
        try {
          const resp = await doGet(new URL(target), true);
          if (!resp.ok) {
            firstErr ??= new Error('HTTP ' + resp.status + ': ' + await resp.text());
            continue;
          }
          const raw: unknown = await resp.json();
          if (isExplicitFailureEnvelope(raw)) {
            firstErr ??= new Error(JSON.stringify(raw));
            continue;
          }
          const parsed = parseQuota(unwrapQuota(raw), summary, now, redact, true);
          if (parsed) return parsed;
          firstErr ??= new Error('Unrecognized quota response');
        } catch (err) {
          firstErr ??= err;
        }
      }
      throw firstErr ?? new Error('Unrecognized quota response');
    }
    const url = endpoint?.href ?? (provider_kind === 'opencode-go'
      ? new URL(gateway.base_url).origin + '/inference/go/v1/usage'
      : 'https://api.deepseek.com/user/balance');
    const targetUrl = new URL(url);
    const headers = buildQuotaHeaders(gateway, secret, dedicatedToken, targetUrl, false);
    const get = (href: string) => (opts.fetchFn ?? fetch)(href, {
      method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    });
    const resp = await get(targetUrl.href);
    if (!resp.ok) throw new Error('HTTP ' + resp.status + ': ' + await resp.text());
    const payload = unwrapQuota(await resp.json());
    const usage = parseQuota(payload, summary, now, redact) as DshMemberQuotaSummary;
    if (endpoint && object(payload.value) && payload.value.object === 'key.usage' && !usage.balances?.length && !usage.windows?.length) {
      try {
        const credits = await get(endpoint.origin + '/v1/credits');
        if (credits.ok) {
          const pool = parseQuota(unwrapQuota(await credits.json()), summary, now, redact) as DshMemberQuotaSummary;
          if (pool.balances?.length && typeof pool.is_available === 'boolean') {
            return { ...usage, balances: pool.balances, is_available: usage.is_available !== false && pool.is_available };
          }
        }
      } catch {
        // Pool credits are optional. The key usage summary is still valid.
      }
    }
    return usage;
  } catch (err) {
    try {
      return { ...summary, error: redact(quotaErrorMessage(err)).slice(0, 400) };
    } catch {
      // Redaction also reads the secret store, which may be the source of the failure.
      return { ...summary, error: 'Unable to read gateway credentials' };
    }
  }
}

async function refreshGateways(dataDir: string, gateways: GatewayProfile[], opts: QuotaOptions, skipEmptyGeneric = false) {
  const results = new Set<string>();
  await Promise.all(gateways.map(async g => {
    const quota = await fetchDshGatewayQuota(dataDir, g, opts);
    if (skipEmptyGeneric && quota.provider_kind === 'generic' && !hasQuotaData(quota) && !quota.error) return;
    const saved = updateGatewayQuota(dataDir, g.id, quota, g);
    if (saved?.last_quota) results.add(g.id);
  }));
  return results.size ? applyGatewayQuotas(dataDir, undefined, results) : loadDshPoolsStore(dataDir);
}

export async function refreshAllDshGatewayQuotas(dataDir: string, gatewayId?: string, opts: QuotaOptions = {}) {
  const gateways = loadGatewaysStore(dataDir).gateways.filter(g => g.protocol !== 'native-oauth' &&
    (gatewayId ? g.id === gatewayId : g.enabled));
  return refreshGateways(dataDir, gateways, opts, true);
}

export async function refreshDshPoolQuotas(dataDir: string, poolId?: string, opts: QuotaOptions = {}) {
  const pools = listUnifiedDshModels(dataDir).filter(p => p.is_pool && (!poolId || p.id === poolId));
  if (poolId && !pools.length) throw new Error('Unknown DSH pool: ' + poolId);
  const ids = new Set(pools.flatMap(p => p.members.map(m => m.gateway_id)));
  return refreshGateways(dataDir, loadGatewaysStore(dataDir).gateways.filter(g => g.protocol !== 'native-oauth' && ids.has(g.id)), opts, false);
}
