import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ALLOWED_REASONING_EFFORTS } from './config.js';
import { applyGatewayQuotas, clearDshPoolMembersAuthInvalid, isDshPoolGatewayId, listUnifiedDshModels, parseDshPoolId } from './dsh-pools.js';
import { detectGatewayQuotaKind } from './dsh-quota.js';
import {
  atomicWriteJson,
  atomicWriteText,
  readJsonSafe,
  setOwnerOnlyPermissions,
  withFileLock,
} from './fs-atomic.js';
import {
  assertNoGatewayIdCaseCollision,
  assertSafeId,
  getDshPoolsFilePath,
  getGatewaysFilePath,
  getGatewayModelsCachePath,
  getSecretsFilePath,
  resolveDshHome,
} from './paths.js';
import type {
  BackendId,
  BackendSelection,
  DshPoolEntry,
  DshPoolStrategy,
  DshMemberQuotaSummary,
  GatewayAuthType,
  GatewayProfile,
  GatewayProtocol,
  GatewaysStore,
  MaskedGatewayProfile,
  ResponsibilityRule,
  RuntimeConfig,
  UnifiedDshModel,
} from './types.js';

export const BUILTIN_CODEX_GATEWAY_ID = 'codex-native';

function quotaTokenKey(id: string): string {
  return `gw:${id}:quota_token`;
}

export function makeDefaultGatewaysStore(): GatewaysStore {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    default_gateway_id: BUILTIN_CODEX_GATEWAY_ID,
    gateways: [
      {
        id: BUILTIN_CODEX_GATEWAY_ID,
        name: 'OpenAI Codex Native (ChatGPT OAuth / Key)',
        protocol: 'native-oauth',
        base_url: '',
        auth_type: 'native',
        secret_ref: '',
        default_model: '',
        models: [],
        extra_headers: {},
        preferred_backend: 'codex',
        enabled: true,
        created_at: now,
        updated_at: now,
      },
    ],
    updated_at: now,
  };
}

export function maskSecretValue(secret: string): string {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function sensitiveHeaders(headers: Record<string, string> = {}): [string, string][] {
  return Object.entries(headers).filter(([name]) => /token|secret|key|auth|credential|cookie/i.test(name));
}

function restoreMaskedHeaders(submitted: Record<string, string>, stored: Record<string, string>): Record<string, string> {
  const result = { ...submitted };
  const originals = new Map(sensitiveHeaders(stored).map(([name, value]) => [name.toLowerCase(), value]));
  for (const [name, value] of sensitiveHeaders(submitted)) {
    const original = stored[name] ?? originals.get(name.toLowerCase());
    if (original && value === maskSecretValue(original)) result[name] = original;
  }
  return result;
}

export function readSecretsMap(dataDir: string): Record<string, string> {
  const raw = readJsonSafe<Record<string, unknown>>(getSecretsFilePath(dataDir));
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v.trim()) {
      out[k] = v.trim();
    }
  }
  return out;
}

export function writeSecretsMap(dataDir: string, secrets: Record<string, string>): void {
  const filePath = getSecretsFilePath(dataDir);
  atomicWriteJson(filePath, secrets, 0o600);
  setOwnerOnlyPermissions(filePath);
}

export function collectRedactionSecrets(dataDir?: string, extraSecrets: string[] = []): string[] {
  const secrets = new Set<string>();
  for (const value of extraSecrets) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (trimmed) secrets.add(trimmed);
  }
  if (dataDir) {
    for (const val of Object.values(readSecretsMap(dataDir))) {
      if (val.length >= 6) secrets.add(val);
    }
    for (const gateway of readGatewaysStoreUnlocked(dataDir).gateways) {
      for (const [, value] of sensitiveHeaders(gateway.extra_headers)) secrets.add(value);
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactWithSecrets(text: string, sortedSecrets: string[]): string {
  let out = String(text ?? '');
  if (!out) return out;
  for (const secret of sortedSecrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join(maskSecretValue(secret));
    }
  }
  return out;
}

export function redactSecrets(text: string, dataDir?: string, extraSecrets: string[] = []): string {
  const value = String(text ?? '');
  return value && redactWithSecrets(value, collectRedactionSecrets(dataDir, extraSecrets));
}

function normalizeGatewayProfile(raw: unknown): GatewayProfile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Gateway profile must be an object');
  }
  const g = raw as Record<string, unknown>;
  const id = assertSafeId(String(g.id || '').trim(), 'gateway id');
  if (g.enabled !== undefined && typeof g.enabled !== 'boolean') throw new Error('Invalid enabled flag for gateway: ' + id);
  for (const key of ['order', 'max_concurrency']) {
    const value = g[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
      throw new Error('Invalid gateway ' + key + ': ' + id);
    }
  }
  const quotaUrl = typeof g.quota_url === 'string' ? g.quota_url.trim() : '';
  if ((g.quota_url !== undefined && typeof g.quota_url !== 'string') ||
      (quotaUrl && (!URL.canParse(quotaUrl) || !['http:', 'https:'].includes(new URL(quotaUrl).protocol)))) {
    throw new Error('Invalid gateway quota_url: ' + id);
  }
  const name = String(g.name || id).trim();
  const protocol = String(g.protocol || 'openai-completions').trim() as GatewayProtocol;
  if (!['native-oauth', 'openai-responses', 'openai-completions', 'anthropic-messages'].includes(protocol)) {
    throw new Error(`Unsupported gateway protocol: ${protocol}`);
  }

  const base_url = String(g.base_url || '').trim().replace(/\/+$/, '');
  if (protocol !== 'native-oauth' && base_url) {
    let parsed: URL;
    try {
      parsed = new URL(base_url);
    } catch {
      throw new Error(`Invalid base_url for gateway "${id}": ${base_url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Gateway "${id}" base_url must use http or https`);
    }
  } else if (protocol !== 'native-oauth' && !base_url) {
    throw new Error(`Gateway "${id}" (${protocol}) requires a non-empty base_url`);
  }

  const authRaw = String(g.auth_type || (protocol === 'native-oauth' ? 'native' : 'secret')).trim() as GatewayAuthType;
  if (!['native', 'secret', 'env'].includes(authRaw)) {
    throw new Error(`Unsupported auth_type: ${authRaw}`);
  }

  const secret_ref = String(g.secret_ref || (authRaw === 'secret' ? `gw:${id}` : '')).trim();
  if (authRaw === 'secret' && /^gw:[^:]+:quota_token$/.test(secret_ref)) {
    throw new Error('Cannot use a quota token as an inference secret reference');
  }
  const default_model = String(g.default_model || '').trim();
  const models = Array.isArray(g.models)
    ? [...new Set(g.models.map((m) => String(m || '').trim()).filter(Boolean))]
    : [];

  const extra_headers: Record<string, string> = {};
  if (g.extra_headers && typeof g.extra_headers === 'object' && !Array.isArray(g.extra_headers)) {
    for (const [k, v] of Object.entries(g.extra_headers as Record<string, unknown>)) {
      const key = k.trim();
      const val = String(v ?? '').trim();
      if (key && val) extra_headers[key] = val;
    }
  }

  const prefRaw = String(g.preferred_backend || 'auto').trim().toLowerCase();
  const preferred_backend: BackendSelection =
    prefRaw === 'codex' || prefRaw === 'dsh' || prefRaw === 'auto' ? prefRaw : 'auto';

  let peak2xWindow: GatewayProfile['peak_2x_window'];
  if (g.peak_2x_window !== undefined) {
    const peakRaw = typeof g.peak_2x_window === 'string' ? g.peak_2x_window.trim().toLowerCase() : '';
    if (peakRaw !== 'auto' && peakRaw !== 'deepseek' && peakRaw !== 'none') {
      throw new Error('Invalid gateway peak_2x_window: ' + id);
    }
    peak2xWindow = peakRaw;
  }

  return {
    id,
    name,
    protocol,
    base_url,
    auth_type: authRaw,
    secret_ref,
    default_model,
    models,
    extra_headers,
    preferred_backend,
    ...(peak2xWindow ? { peak_2x_window: peak2xWindow } : {}),
    ...(g.deepseek_official !== undefined ? { deepseek_official: g.deepseek_official === true } : {}),
    enabled: g.enabled !== false,
    order: g.order as number | undefined,
    max_concurrency: g.max_concurrency as number | undefined,
    quota_url: quotaUrl || undefined,
    quota_token_ref: g.quota_token_ref === 'secret:' + quotaTokenKey(id) ? g.quota_token_ref : undefined,
    last_quota: g.last_quota as DshMemberQuotaSummary | null | undefined,
    cooldown_until: typeof g.cooldown_until === 'number' || g.cooldown_until === null ? g.cooldown_until : undefined,
    cooldown_reason: typeof g.cooldown_reason === 'string' ? g.cooldown_reason : undefined,
    auth_invalid_at: typeof g.auth_invalid_at === 'string' ? g.auth_invalid_at : undefined,
    auth_invalid_reason: typeof g.auth_invalid_reason === 'string' ? g.auth_invalid_reason : undefined,
    created_at: typeof g.created_at === 'string' ? g.created_at : undefined,
    updated_at: typeof g.updated_at === 'string' ? g.updated_at : undefined,
  };
}

function readGatewaysStoreUnlocked(dataDir: string): GatewaysStore {
  const path = getGatewaysFilePath(dataDir);
  const raw = readJsonSafe<Record<string, unknown>>(path);
  if (!raw || !Array.isArray(raw.gateways) || raw.gateways.length === 0) {
    return makeDefaultGatewaysStore();
  }
  const gateways: GatewayProfile[] = [];
  const seen = new Set<string>();
  for (const item of raw.gateways) {
    try {
      const normalized = normalizeGatewayProfile(item);
      if (!seen.has(normalized.id)) {
        seen.add(normalized.id);
        gateways.push(normalized);
      }
    } catch {
      // ignore malformed entry
    }
  }
  if (!gateways.length) {
    return makeDefaultGatewaysStore();
  }
  const defaultId = typeof raw.default_gateway_id === 'string' && seen.has(raw.default_gateway_id)
    ? raw.default_gateway_id
    : gateways[0].id;
  return {
    schema_version: 1,
    default_gateway_id: defaultId,
    gateways,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
  };
}

function needsSecretRefMigration(store: GatewaysStore): boolean {
  return store.gateways.some((g) => g.auth_type === 'secret' && g.secret_ref === g.id);
}

// Must only be called while holding the gateways.json file lock.
function migrateGatewaySecretRefsUnlocked(dataDir: string): GatewaysStore {
  const store = readGatewaysStoreUnlocked(dataDir);
  if (!needsSecretRefMigration(store)) {
    return store;
  }

  const secrets = readSecretsMap(dataDir);
  let secretsAdded = false;
  const migratedOldRefs: string[] = [];

  for (const g of store.gateways) {
    if (g.auth_type !== 'secret' || g.secret_ref !== g.id) continue;
    const oldRef = g.secret_ref;
    const newRef = `gw:${g.id}`;
    if (!secrets[newRef] && secrets[oldRef]) {
      secrets[newRef] = secrets[oldRef];
      secretsAdded = true;
    }
    g.secret_ref = newRef;
    migratedOldRefs.push(oldRef);
  }

  // Write new secret keys before gateways.json so a crash never leaves a dangling ref.
  if (secretsAdded) {
    writeSecretsMap(dataDir, secrets);
  }
  store.updated_at = new Date().toISOString();
  atomicWriteJson(getGatewaysFilePath(dataDir), store);

  let secretsDeleted = false;
  for (const oldRef of migratedOldRefs) {
    const stillReferenced = store.gateways.some(
      (g) => g.auth_type === 'secret' && g.secret_ref === oldRef,
    );
    if (!stillReferenced && Object.hasOwn(secrets, oldRef)) {
      delete secrets[oldRef];
      secretsDeleted = true;
    }
  }
  if (secretsDeleted) {
    writeSecretsMap(dataDir, secrets);
  }

  return store;
}

export function loadGatewaysStore(dataDir: string): GatewaysStore {
  const store = readGatewaysStoreUnlocked(dataDir);
  if (!needsSecretRefMigration(store)) {
    return store;
  }
  return withFileLock(getGatewaysFilePath(dataDir), () => migrateGatewaySecretRefsUnlocked(dataDir));
}

export function maskGateway(
  gateway: GatewayProfile,
  secrets: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): MaskedGatewayProfile {
  let rawSecret = '';
  if (gateway.auth_type === 'secret' && gateway.secret_ref) {
    rawSecret = secrets[gateway.secret_ref] || '';
  } else if (gateway.auth_type === 'env' && gateway.secret_ref) {
    rawSecret = env[gateway.secret_ref] || '';
  }
  const { quota_token_ref, ...profile } = gateway;
  const quotaToken = quota_token_ref === 'secret:' + quotaTokenKey(gateway.id) ? secrets[quotaTokenKey(gateway.id)] : '';
  const extra_headers = { ...gateway.extra_headers };
  for (const [name, value] of sensitiveHeaders(extra_headers)) extra_headers[name] = maskSecretValue(value);
  return {
    ...profile,
    extra_headers,
    has_secret: gateway.auth_type === 'native' || Boolean(rawSecret),
    has_quota_token: Boolean(quotaToken),
    quota_token_masked: maskSecretValue(quotaToken),
    secret_masked: gateway.auth_type === 'native' ? 'native' : maskSecretValue(rawSecret),
  };
}

export function listMaskedGateways(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { default_gateway_id: string; gateways: MaskedGatewayProfile[] } {
  const store = loadGatewaysStore(dataDir);
  const secrets = readSecretsMap(dataDir);
  return {
    default_gateway_id: store.default_gateway_id,
    gateways: store.gateways.map((g) => maskGateway(g, secrets, env)),
  };
}

export function resolveGatewaySecret(
  dataDir: string,
  gateway: GatewayProfile,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (gateway.auth_type === 'native') return '';
  if (gateway.auth_type === 'env') {
    return gateway.secret_ref ? String(env[gateway.secret_ref] || '').trim() : '';
  }
  const secrets = readSecretsMap(dataDir);
  return gateway.secret_ref ? String(secrets[gateway.secret_ref] || '').trim() : '';
}

export function resolveDedicatedGatewayQuotaToken(dataDir: string, gateway: GatewayProfile): string {
  const key = quotaTokenKey(gateway.id);
  return gateway.quota_token_ref === 'secret:' + key ? readSecretsMap(dataDir)[key] || '' : '';
}

export function resolveGatewayQuotaSecret(
  dataDir: string, gateway: GatewayProfile, env: NodeJS.ProcessEnv = process.env,
  dedicatedToken = resolveDedicatedGatewayQuotaToken(dataDir, gateway),
): string {
  return dedicatedToken || resolveGatewaySecret(dataDir, gateway, env);
}

export function saveGatewayProfile(
  dataDir: string,
  input: Record<string, unknown> & { api_key?: string; quota_token?: string; clear_quota_token?: boolean; set_default?: boolean },
): { store: GatewaysStore; gateway: MaskedGatewayProfile } {
  return persistGatewayProfile(dataDir, input);
}

export { saveGatewayProfile as upsertGateway };

export function patchGatewayProfile(dataDir: string, gatewayId: string, patch: Record<string, unknown>) {
  return persistGatewayProfile(dataDir, patch, assertSafeId(gatewayId, 'gateway id'));
}

function persistGatewayProfile(dataDir: string, input: Record<string, unknown>, patchId?: string) {
  const { store, gateway, apiKeyReplaced, syncQuota } = withFileLock(getGatewaysFilePath(dataDir), () => {
    const store = migrateGatewaySecretRefsUnlocked(dataDir);
    return saveProfile(dataDir, store, input, patchId);
  });
  if (apiKeyReplaced) clearDshPoolMembersAuthInvalid(dataDir, gateway.id);
  if (syncQuota && existsSync(getDshPoolsFilePath(dataDir))) applyGatewayQuotas(dataDir, undefined, new Set([gateway.id]));
  return { store, gateway };
}

export function resolveOfficialDeepSeekSearch(
  dataDir: string, env: NodeJS.ProcessEnv = process.env,
  active?: { gateway: GatewayProfile; secret: string },
): { key: string; baseURL: string } | undefined {
  const stored = loadGatewaysStore(dataDir).gateways;
  const candidates = active ? [active.gateway, ...stored.filter(g => g.id !== active.gateway.id)] : stored;
  for (const gateway of candidates) {
    if (gateway.enabled === false || gateway.deepseek_official !== true || !gateway.base_url) continue;
    const key = gateway === active?.gateway ? active.secret : resolveGatewaySecret(dataDir, gateway, env);
    if (!key) continue;
    const url = new URL(gateway.base_url);
    const path = url.pathname.replace(/\/+$/, '');
    return { key, baseURL: url.origin + (path.endsWith('/anthropic/v1') ? path : '/anthropic/v1') };
  }
}

function saveProfile(dataDir: string, store: GatewaysStore, input: Record<string, unknown>, patchId?: string) {
  const id = patchId ?? String(input.id || '').trim();
  const idx = store.gateways.findIndex(g => g.id === id);
  const existing = store.gateways[idx];
  let profile = input;
  if (patchId) {
    if (!existing) throw new Error('Unknown gateway: ' + patchId);
    if (input.id !== undefined && input.id !== patchId) throw new Error('Cannot change gateway id');
    const fields = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    profile = { ...existing, ...fields, id: patchId };
    if (profile.auth_type !== existing.auth_type && fields.secret_ref === undefined) delete profile.secret_ref;
  }
  const normalized = normalizeGatewayProfile(profile);
  assertNoGatewayIdCaseCollision(normalized.id, store.gateways.map(g => g.id));
  if (normalized.auth_type === 'secret' && (!normalized.secret_ref || normalized.secret_ref === normalized.id)) {
    normalized.secret_ref = `gw:${normalized.id}`;
  }
  const now = new Date().toISOString();
  const secrets = readSecretsMap(dataDir);
  normalized.quota_token_ref = existing?.quota_token_ref;
  if (existing) {
    if (input.order === undefined) normalized.order = existing.order;
    if (input.max_concurrency === undefined) normalized.max_concurrency = existing.max_concurrency;
    if (input.quota_url === undefined) normalized.quota_url = existing.quota_url;
    if (input.peak_2x_window === undefined) normalized.peak_2x_window = existing.peak_2x_window;
    if (!patchId) {
      normalized.last_quota = existing.last_quota;
      normalized.cooldown_until = existing.cooldown_until;
      normalized.cooldown_reason = existing.cooldown_reason;
      normalized.auth_invalid_at = existing.auth_invalid_at;
      normalized.auth_invalid_reason = existing.auth_invalid_reason;
    }
    normalized.extra_headers = restoreMaskedHeaders(normalized.extra_headers, existing.extra_headers);
    if (input.deepseek_official === undefined) normalized.deepseek_official = existing.deepseek_official;
    const hasExplicitSecretRef = typeof input.secret_ref === 'string' && input.secret_ref.trim().length > 0;
    if (!hasExplicitSecretRef && normalized.auth_type === existing.auth_type && existing.secret_ref) {
      normalized.secret_ref = existing.secret_ref;
    }
    normalized.created_at = existing.created_at || now;
    normalized.updated_at = now;
    store.gateways[idx] = normalized;
  } else {
    normalized.created_at = now;
    normalized.updated_at = now;
    store.gateways.push(normalized);
  }

  const quotaKind = detectGatewayQuotaKind(normalized);
  const invalidateQuota = existing !== undefined && (
    existing.base_url !== normalized.base_url || existing.quota_url !== normalized.quota_url ||
    detectGatewayQuotaKind(existing) !== quotaKind
  );
  if (invalidateQuota) normalized.last_quota = undefined;
  const syncQuota = invalidateQuota || (patchId !== undefined && input.last_quota !== undefined);

  const tokenKey = quotaTokenKey(normalized.id);
  const quotaToken = typeof input.quota_token === 'string' ? input.quota_token.trim() : '';
  let secretsChanged = false;
  if (input.clear_quota_token === true) {
    delete normalized.quota_token_ref;
  } else if (quotaToken) {
    normalized.quota_token_ref = 'secret:' + tokenKey;
    secrets[tokenKey] = quotaToken;
    secretsChanged = true;
  }
  const apiKey = typeof input.api_key === 'string' ? input.api_key.trim() : '';
  const apiKeyReplaced = normalized.auth_type === 'secret' && Boolean(apiKey);
  if (apiKeyReplaced) {
    if (idx >= 0) {
      // Readers may still hold the old endpoint and its secret ref.
      do {
        normalized.secret_ref = `gw:${normalized.id}:${randomBytes(4).toString('hex')}`;
      } while (Object.hasOwn(secrets, normalized.secret_ref));
    }
    secrets[normalized.secret_ref] = apiKey;
    delete normalized.auth_invalid_at;
    delete normalized.auth_invalid_reason;
    secretsChanged = true;
  }
  if (secretsChanged) writeSecretsMap(dataDir, secrets);

  if (input.set_default === true || !store.default_gateway_id) {
    store.default_gateway_id = normalized.id;
  }
  store.updated_at = now;
  atomicWriteJson(getGatewaysFilePath(dataDir), store);
  if (input.clear_quota_token === true && Object.hasOwn(secrets, tokenKey)) {
    delete secrets[tokenKey];
    writeSecretsMap(dataDir, secrets);
  }
  try { syncDshNativeProvidersWithStore(dataDir, store); } catch { /* non-fatal */ }
  return { store, gateway: maskGateway(normalized, secrets), apiKeyReplaced, syncQuota };
}

function modifyGateways<T>(dataDir: string, change: (store: GatewaysStore) => T) {
  const path = getGatewaysFilePath(dataDir);
  return withFileLock(path, () => {
    const store = migrateGatewaySecretRefsUnlocked(dataDir);
    const result = change(store);
    store.updated_at = new Date().toISOString();
    atomicWriteJson(path, store);
    return result;
  });
}

export function reorderGateways(dataDir: string, ids: readonly string[]) {
  return modifyGateways(dataDir, store => {
    const ordered = new Set<GatewayProfile>();
    for (const id of ids) {
      const gateway = store.gateways.find(g => g.id === id);
      if (!gateway) throw new Error('Unknown gateway: ' + id);
      ordered.add(gateway);
    }
    for (const g of store.gateways.sort((a, b) => (a.order ?? 999) - (b.order ?? 999))) ordered.add(g);
    store.gateways = [...ordered];
    store.gateways.forEach((gateway, index) => { gateway.order = index; });
    return store;
  });
}

function sameGatewayTarget(g: GatewayProfile, snapshot?: GatewayProfile) {
  return !snapshot || (g.base_url === snapshot.base_url && g.secret_ref === snapshot.secret_ref &&
    g.auth_type === snapshot.auth_type && g.protocol === snapshot.protocol);
}

type GatewayHealthPatch = Partial<Pick<GatewayProfile, 'cooldown_until' | 'cooldown_reason' | 'auth_invalid_at' | 'auth_invalid_reason'>>;
export function updateGatewayRuntimeHealth(dataDir: string, gatewayId: string, patch: GatewayHealthPatch, snapshot?: GatewayProfile) {
  return modifyGateways(dataDir, store => {
    const gateway = store.gateways.find(g => g.id === gatewayId);
    if (!gateway || !sameGatewayTarget(gateway, snapshot)) return;
    // A successful sibling run must not erase a newer cooldown on this provider.
    if (patch.cooldown_until === null && snapshot && gateway.cooldown_until !== snapshot.cooldown_until) return;
    if ('cooldown_until' in patch) gateway.cooldown_until = patch.cooldown_until;
    if ('cooldown_reason' in patch) gateway.cooldown_reason = patch.cooldown_reason;
    if ('auth_invalid_at' in patch) gateway.auth_invalid_at = patch.auth_invalid_at;
    if ('auth_invalid_reason' in patch) gateway.auth_invalid_reason = patch.auth_invalid_reason;
    return gateway;
  });
}

export function updateGatewayQuota(dataDir: string, gatewayId: string, quota: DshMemberQuotaSummary | null, snapshot?: GatewayProfile) {
  return modifyGateways(dataDir, store => {
    const gateway = store.gateways.find(g => g.id === gatewayId);
    if (!gateway || !sameGatewayTarget(gateway, snapshot) ||
        (snapshot && (snapshot.quota_url !== gateway.quota_url || snapshot.quota_token_ref !== gateway.quota_token_ref))) return;
    if (!quota || !gateway.last_quota || quota.fetched_at >= gateway.last_quota.fetched_at) gateway.last_quota = quota;
    return gateway;
  });
}

export function deleteGatewayProfile(dataDir: string, gatewayId: string): GatewaysStore {
  return withFileLock(getGatewaysFilePath(dataDir), () => deleteProfile(dataDir, gatewayId));
}

function deleteProfile(dataDir: string, gatewayId: string): GatewaysStore {
  const id = assertSafeId(gatewayId, 'gateway id');
  if (id === BUILTIN_CODEX_GATEWAY_ID) {
    throw new Error('Cannot delete built-in codex-native gateway');
  }
  const store = migrateGatewaySecretRefsUnlocked(dataDir);
  const removed = store.gateways.find((g) => g.id === id);
  if (!removed) {
    throw new Error(`Gateway not found: ${id}`);
  }
  store.gateways = store.gateways.filter((g) => g.id !== id);
  if (store.default_gateway_id === id) {
    store.default_gateway_id = store.gateways[0]?.id || BUILTIN_CODEX_GATEWAY_ID;
  }
  store.updated_at = new Date().toISOString();
  atomicWriteJson(getGatewaysFilePath(dataDir), store);

  const referenced = new Set(store.gateways.filter(g => g.auth_type === 'secret').map(g => g.secret_ref));
  const secrets = readSecretsMap(dataDir);
  const defaultRef = `gw:${id}`;
  const retired = Object.keys(secrets).filter(ref => !referenced.has(ref) && (
    ref === quotaTokenKey(id) || ref === defaultRef || (removed.auth_type === 'secret' && ref === removed.secret_ref)
    || (ref.startsWith(defaultRef + ':') && /^[0-9a-f]{8}$/.test(ref.slice(defaultRef.length + 1)))
  ));
  if (retired.length) {
    for (const ref of retired) delete secrets[ref];
    writeSecretsMap(dataDir, secrets);
  }
  try { syncDshNativeProvidersWithStore(dataDir, store); } catch { /* non-fatal */ }
  return store;
}

export function syncDshNativeProviders(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { dshHome: string; providersCount: number } {
  return syncDshNativeProvidersWithStore(dataDir, loadGatewaysStore(dataDir), env);
}

function syncDshNativeProvidersWithStore(
  dataDir: string,
  store: GatewaysStore,
  env: NodeJS.ProcessEnv = process.env,
): { dshHome: string; providersCount: number } {
  const secrets = readSecretsMap(dataDir);
  const dshHome = resolveDshHome(env, dataDir);
  mkdirSync(dshHome, { recursive: true });

  const dshGateways = store.gateways.filter(
    (g) => g.enabled && isProtocolSupportedByBackend(g.protocol, 'dsh') && g.base_url,
  );

  const settingsLines: string[] = [
    '# Auto-generated by Agy Hub — synced DSH providers inside plugin managed home',
    'defaultProfile: headless',
    'llm-pi-ai:',
    '  providers:',
  ];
  const credLines: string[] = ['# Auto-generated by Agy Hub — DSH provider credentials'];

  if (dshGateways.length === 0) {
    settingsLines.push('    {}');
  } else {
    for (const gw of dshGateways) {
      const api = gw.protocol === 'anthropic-messages'
        ? 'anthropic-messages'
        : gw.protocol === 'openai-responses'
          ? 'openai-responses'
          : 'openai-completions';
      const envKey = `AGY_DSH_KEY_${Buffer.from(gw.id).toString('hex').toUpperCase()}`;
      const models = gw.models.length > 0
        ? gw.models
        : (gw.default_model ? [gw.default_model] : []);

      settingsLines.push(
        `    ${JSON.stringify(gw.id)}:`,
        `      api: ${JSON.stringify(api)}`,
        `      baseURL: ${JSON.stringify(gw.base_url)}`,
        `      apiKeyEnv: ${JSON.stringify(envKey)}`,
        `      models:`,
      );
      if (models.length === 0) {
        settingsLines.push('        []');
      } else {
        for (const m of models) {
          settingsLines.push(
            `        - id: ${JSON.stringify(m)}`,
            '          input: [text, image]',
            '          reasoningEfforts:',
            '            off: null',
            '            minimal: "minimal"',
            '            low: "low"',
            '            medium: "medium"',
            '            high: "high"',
            '            xhigh: "xhigh"',
            '            max: "max"',
          );
        }
      }

      const secretVal = gw.auth_type === 'env'
        ? String(env[gw.secret_ref] || '').trim()
        : String((gw.secret_ref && secrets[gw.secret_ref]) || '').trim();
      if (secretVal) {
        credLines.push(`${envKey}: ${JSON.stringify(secretVal)}`);
      }
    }
  }

  atomicWriteText(join(dshHome, 'settings.yaml'), `${settingsLines.join('\n')}\n`, 0o600);
  const credPath = join(dshHome, '.credentials.yaml');
  atomicWriteText(credPath, `${credLines.join('\n')}\n`, 0o600);
  setOwnerOnlyPermissions(credPath);
  return { dshHome, providersCount: dshGateways.length };
}

export function setDefaultGateway(dataDir: string, gatewayId: string): GatewaysStore {
  const id = assertSafeId(gatewayId, 'gateway id');
  const path = getGatewaysFilePath(dataDir);
  return withFileLock(path, () => {
    const store = migrateGatewaySecretRefsUnlocked(dataDir);
    if (!store.gateways.some((g) => g.id === id && g.enabled)) {
      throw new Error(`Gateway not found or disabled: ${id}`);
    }
    store.default_gateway_id = id;
    store.updated_at = new Date().toISOString();
    atomicWriteJson(path, store);
    return store;
  });
}

export function isProtocolSupportedByBackend(protocol: GatewayProtocol, backend: BackendId): boolean {
  if (backend === 'codex') {
    return protocol === 'native-oauth' || protocol === 'openai-responses';
  }
  if (backend === 'dsh') {
    return protocol === 'openai-completions'
      || protocol === 'openai-responses'
      || protocol === 'anthropic-messages';
  }
  return false;
}

export interface RouteResolution {
  backend: BackendId;
  gateway: GatewayProfile;
  dshPool?: UnifiedDshModel;
}

function firstPoolGateway(pool: DshPoolEntry, store: GatewaysStore) {
  const available = new Map(store.gateways.filter(g => g.enabled && isProtocolSupportedByBackend(g.protocol, 'dsh')).map(g => [g.id, g]));
  return pool.members.filter(m => m.enabled).sort((a, b) => a.order - b.order)
    .map(m => available.get(m.gateway_id)).find(g => g !== undefined);
}

function buildPoolRoute(pool: UnifiedDshModel, store: GatewaysStore): RouteResolution {
  const member = pool.members.find(m => m.enabled);
  if (!member) throw new Error('No enabled members in DSH pool: ' + pool.id);
  const initial: GatewayProfile = firstPoolGateway(pool, store) ?? {
    id: member.gateway_id, name: pool.name, protocol: 'openai-completions', base_url: '', auth_type: 'secret',
    secret_ref: '', default_model: member.model, models: [], extra_headers: {}, preferred_backend: 'dsh', enabled: true,
  };
  return { backend: 'dsh', gateway: initial, dshPool: pool };
}

export function exposedGatewayModels(gateway: GatewayProfile, _cache?: ReturnType<typeof readGatewayModelsCache>): string[] {
  const models = [...gateway.models, gateway.default_model];
  return [...new Set(models.map(m => String(m || '').trim()).filter(Boolean))];
}

export function resolveRoute(options: {
  dataDir: string;
  requestedBackend?: string;
  requestedGatewayId?: string;
  requestedModel?: string;
  responsibility?: ResponsibilityRule;
  config: RuntimeConfig;
  availableBackends?: Set<BackendId>;
}): RouteResolution {
  const store = loadGatewaysStore(options.dataDir);
  const reqBackendRaw = String(options.requestedBackend || '').trim().toLowerCase();
  const reqGatewayRaw = String(options.requestedGatewayId || '').trim();
  const reqModel = String(options.requestedModel || options.responsibility?.model || '').trim();
  const explicitBackend = reqBackendRaw === 'codex' || reqBackendRaw === 'dsh'
    ? (reqBackendRaw as BackendId)
    : undefined;
  const ruleBackend = options.responsibility?.backend === 'codex' || options.responsibility?.backend === 'dsh'
    ? options.responsibility.backend : undefined;
  const effectiveBackend = explicitBackend ?? ruleBackend;

  let gateway: GatewayProfile | undefined;
  let candidateGatewayId = reqGatewayRaw || options.responsibility?.gateway_id || '';
  if (explicitBackend === 'codex' && !reqGatewayRaw && candidateGatewayId) {
    const inherited = store.gateways.find(g => g.id === candidateGatewayId);
    if (!inherited || !isProtocolSupportedByBackend(inherited.protocol, 'codex')) candidateGatewayId = '';
  }

  if (!candidateGatewayId && effectiveBackend !== 'codex'
    && isDshPoolGatewayId(options.config.default_gateway_id)
    && (effectiveBackend === 'dsh' || !effectiveBackend)) {
    candidateGatewayId = options.config.default_gateway_id;
  }

  if (!candidateGatewayId && effectiveBackend === 'dsh' && !reqModel) {
    const configuredId = options.config.default_gateway_id || store.default_gateway_id;
    const configured = configuredId ? store.gateways.find(g => g.id === configuredId) : undefined;
    if (!configuredId || isDshPoolGatewayId(configuredId) || !configured
      || !isProtocolSupportedByBackend(configured.protocol, 'dsh')) {
      const explicitPool = listUnifiedDshModels(options.dataDir, undefined, store.gateways)
        .find(p => p.is_pool && p.is_explicit && p.enabled && p.members.some(m => m.enabled));
      if (explicitPool) return buildPoolRoute(explicitPool, store);
    }
  }

  const virtual = isDshPoolGatewayId(candidateGatewayId);
  if (virtual || (!candidateGatewayId && reqModel && effectiveBackend !== 'codex')) {
    const pools = listUnifiedDshModels(options.dataDir, undefined, store.gateways);
    const id = parseDshPoolId(candidateGatewayId);
    const pool = virtual ? pools.find(p => p.id === id) : pools.find(p => p.is_pool && p.enabled && (p.model_alias === reqModel || p.id === reqModel));
    if (virtual && !pool?.enabled) throw new Error('Unknown or disabled DSH pool: ' + candidateGatewayId);
    if (pool) {
      if (effectiveBackend === 'codex') throw new Error('DSH pool requires the DSH backend: ' + pool.id);
      return buildPoolRoute(pool, store);
    }
  }

  if (candidateGatewayId) {
    gateway = store.gateways.find((g) => g.id === candidateGatewayId);
    if (!gateway && reqGatewayRaw) {
      throw new Error(`Unknown gateway: ${reqGatewayRaw}`);
    }
  }

  // Concurrent model-first lookup across all enabled gateways/providers
  if (!gateway && reqModel) {
    const matching = store.gateways.filter((g) => {
      if (!g.enabled) return false;
      if (effectiveBackend && !isProtocolSupportedByBackend(g.protocol, effectiveBackend)) return false;
      return exposedGatewayModels(g).includes(reqModel);
    });
    if (matching.length > 0) {
      gateway = matching[0];
    }
  }

  if (!gateway) {
    gateway = store.gateways.find((g) => g.id === options.config.default_gateway_id && g.enabled)
      || store.gateways.find((g) => g.id === store.default_gateway_id && g.enabled)
      || store.gateways.find((g) => g.enabled)
      || store.gateways[0];
  }

  if (!gateway.enabled) {
    throw new Error(`Gateway "${gateway.id}" is disabled.`);
  }

  // A model-only role may fall back to a default gateway with an incompatible protocol.
  const requiredBackend = candidateGatewayId ? explicitBackend : effectiveBackend;
  if (requiredBackend && !reqGatewayRaw && !isProtocolSupportedByBackend(gateway.protocol, requiredBackend)) {
    const compat = store.gateways.find((g) => g.enabled && isProtocolSupportedByBackend(g.protocol, requiredBackend));
    if (compat) {
      gateway = compat;
    } else if (requiredBackend === 'dsh') {
      throw new Error(
        `DSH does not support protocol "${gateway.protocol}" on gateway "${gateway.id}". Configure an openai-completions, openai-responses, or anthropic-messages gateway for DSH.`,
      );
    } else {
      throw new Error(
        `Codex CLI only supports native-oauth or openai-responses gateways (not "${gateway.protocol}" on "${gateway.id}"). Use DSH for ${gateway.protocol}.`,
      );
    }
  }

  if (explicitBackend) {
    if (!isProtocolSupportedByBackend(gateway.protocol, explicitBackend)) {
      if (explicitBackend === 'codex') {
        throw new Error(
          `Codex CLI does not support "${gateway.protocol}" (gateway "${gateway.id}") — Codex removed wire_api="chat". Select DSH instead.`,
        );
      }
      throw new Error(`Backend "${explicitBackend}" does not support protocol "${gateway.protocol}".`);
    }
    return { backend: explicitBackend, gateway };
  }

  const candidates: BackendSelection[] = [
    options.responsibility?.backend || '',
    gateway.preferred_backend,
    options.config.default_backend,
  ];
  for (const cand of candidates) {
    if (cand === 'codex' || cand === 'dsh') {
      if (isProtocolSupportedByBackend(gateway.protocol, cand)) {
        return { backend: cand, gateway };
      }
    }
  }

  // Protocol default auto routing
  if (gateway.protocol === 'native-oauth') {
    return { backend: 'codex', gateway };
  }
  if (gateway.protocol === 'openai-completions' || gateway.protocol === 'anthropic-messages') {
    return { backend: 'dsh', gateway };
  }
  // openai-responses
  if (options.availableBackends && !options.availableBackends.has('codex') && options.availableBackends.has('dsh')) {
    return { backend: 'dsh', gateway };
  }
  return { backend: 'codex', gateway };
}

export interface GatewayTestResult {
  ok: boolean;
  gateway_id: string;
  protocol: GatewayProtocol;
  status_code: number | null;
  latency_ms: number;
  models: string[];
  error: string;
}

type GatewayModelsCache = Record<string, {
  updated_at: string;
  models: string[];
  image_models?: string[];
  model_efforts?: Record<string, string[]>;
}>;

export function readGatewayModelsCache(dataDir: string): GatewayModelsCache {
  const path = getGatewayModelsCachePath(dataDir);
  if (!existsSync(path)) return {};
  return readJsonSafe<GatewayModelsCache>(path) || {};
}

export interface GatewayProbeInput {
  id?: string;
  protocol: GatewayProtocol;
  base_url: string;
  auth_type?: GatewayAuthType;
  secret_ref?: string;
  api_key?: string;
  extra_headers?: Record<string, string>;
}

export async function probeGatewayEndpoint(
  dataDir: string,
  input: GatewayProbeInput,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {},
): Promise<GatewayTestResult> {
  const protocol = String(input.protocol || 'openai-completions').trim() as GatewayProtocol;
  const gatewayId = String(input.id || 'probe').trim() || 'probe';
  if (protocol === 'native-oauth') {
    return {
      ok: true,
      gateway_id: gatewayId,
      protocol,
      status_code: 200,
      latency_ms: 0,
      models: Array.isArray((input as { models?: string[] }).models) ? (input as { models?: string[] }).models! : [],
      error: '',
    };
  }

  const base = String(input.base_url || '').trim().replace(/\/+$/, '');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(base);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('http/https required');
    }
  } catch {
    return {
      ok: false,
      gateway_id: gatewayId,
      protocol,
      status_code: null,
      latency_ms: 0,
      models: [],
      error: 'Please enter a valid http(s) endpoint URL.',
    };
  }

  const storedGateway = input.id
    ? loadGatewaysStore(dataDir).gateways.find((g) => g.id === input.id)
    : undefined;
  const authType = (input.auth_type || storedGateway?.auth_type || 'secret') as GatewayAuthType;
  let secret = String(input.api_key || '').trim();
  const explicitSecretRef = String(input.secret_ref || '').trim();
  const effectiveSecretRef = explicitSecretRef
    || storedGateway?.secret_ref
    || (authType === 'secret' && input.id ? `gw:${input.id}` : '');
  if (!secret && authType === 'env' && effectiveSecretRef) {
    secret = String((options.env || process.env)[effectiveSecretRef] || '').trim();
  }
  if (!secret && authType === 'secret' && effectiveSecretRef) {
    secret = String(readSecretsMap(dataDir)[effectiveSecretRef] || '').trim();
  }

  if (!secret) {
    return {
      ok: false,
      gateway_id: gatewayId,
      protocol,
      status_code: null,
      latency_ms: 0,
      models: [],
      error: 'API key is required before testing connectivity.',
    };
  }

  const modelsUrl = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(storedGateway?.extra_headers || {}),
    ...restoreMaskedHeaders(input.extra_headers ?? {}, storedGateway?.extra_headers ?? {}),
  };
  if (protocol === 'anthropic-messages') {
    headers['x-api-key'] = secret;
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${secret}`;
  }

  const fetchImpl = options.fetchFn || fetch;
  const probeSecrets = [secret, ...sensitiveHeaders(headers).map(([, value]) => value)];
  const redirectError = 'Gateway redirected the models request. Configure the final endpoint URL to test it with credentials.';
  const started = Date.now();
  try {
    const resp = await fetchImpl(modelsUrl, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });
    const latency_ms = Math.max(0, Date.now() - started);
    const bodyText = await resp.text();
    const modelIds = new Set<string>();
    const imageModels = new Set<string>();
    const modelEfforts = new Map<string, string[]>();
    let validList = false;
    try {
      const parsed = JSON.parse(bodyText) as { data?: unknown; models?: unknown };
      const rawList = Array.isArray(parsed?.data)
        ? parsed.data
        : Array.isArray(parsed?.models)
          ? parsed.models
          : undefined;
      validList = rawList !== undefined;
      for (const entry of rawList ?? []) {
        const id = typeof entry === 'string' ? entry.trim() : String(entry?.id || '').trim();
        if (!id) continue;
        modelIds.add(id);
        if (entry.supports_images === true ||
          [entry.modalities?.input, entry.input_modalities].some(list => Array.isArray(list) && list.includes('image'))) {
          imageModels.add(id);
        }
        const rawLevels = entry && typeof entry === 'object'
          ? ((entry as Record<string, unknown>).supported_reasoning_levels
            ?? (entry as Record<string, unknown>).reasoning_efforts
            ?? (entry as Record<string, unknown>).reasoningEfforts)
          : undefined;
        if (Array.isArray(rawLevels)) {
          const seenLevels = new Set<string>();
          const levels: string[] = [];
          for (const level of rawLevels) {
            const value = typeof level === 'string'
              ? level.trim().toLowerCase()
              : (level && typeof level === 'object'
                ? String((level as Record<string, unknown>).effort || '').trim().toLowerCase()
                : '');
            if (!value || !ALLOWED_REASONING_EFFORTS.has(value) || seenLevels.has(value)) continue;
            seenLevels.add(value);
            levels.push(value);
          }
          if (levels.length > 0) modelEfforts.set(id, levels);
        }
      }
    } catch {
      // ignore non-JSON /models body
    }

    const models = [...modelIds];
    if (!resp.ok) {
      return {
        ok: false,
        gateway_id: gatewayId,
        protocol,
        status_code: resp.status,
        latency_ms,
        models,
        error: [301, 302, 303, 307, 308].includes(resp.status)
          ? redirectError
          : `HTTP ${resp.status}: ${redactSecrets(bodyText, dataDir, probeSecrets).slice(0, 240)}`,
      };
    }

    if (input.id && validList) {
      const cachePath = getGatewayModelsCachePath(dataDir);
      withFileLock(cachePath, () => {
        const cache = readGatewayModelsCache(dataDir);
        cache[gatewayId] = {
          updated_at: new Date().toISOString(),
          models,
          image_models: [...imageModels],
          ...(modelEfforts.size > 0 ? { model_efforts: Object.fromEntries(modelEfforts) } : {}),
        };
        atomicWriteJson(cachePath, cache);
      });
    }

    return {
      ok: true,
      gateway_id: gatewayId,
      protocol,
      status_code: resp.status,
      latency_ms,
      models,
      error: '',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error ? err.cause : undefined;
    return {
      ok: false,
      gateway_id: gatewayId,
      protocol,
      status_code: null,
      latency_ms: Math.max(0, Date.now() - started),
      models: [],
      error: /redirect/i.test(`${message} ${cause}`) ? redirectError : redactSecrets(message, dataDir, probeSecrets),
    };
  }
}

export interface EngineModelSlot {
  is_pool?: boolean;
  pool_id?: string;
  pool_member_count?: number;
  pool_strategy?: DshPoolStrategy;
  key: string;
  backend: BackendId;
  gateway_id: string;
  gateway_name: string;
  protocol: GatewayProtocol;
  model: string;
  reasoning_effort: string;
  override_caller: boolean;
  enabled: boolean;
}

export function listAvailableEngineModels(
  dataDir: string,
  config: RuntimeConfig,
  options: { codexCatalogModels?: string[] } = {},
): EngineModelSlot[] {
  const store = loadGatewaysStore(dataDir);
  const out: EngineModelSlot[] = [];
  const seen = new Set<string>();
  if (config.engine_enabled?.dsh !== false) {
    for (const pool of listUnifiedDshModels(dataDir, undefined, store.gateways).filter(p => p.enabled && p.is_pool)) {
      const key = 'dsh:' + pool.model_alias;
      const param = config.model_params?.[key];
      out.push({
        key, backend: 'dsh', gateway_id: pool.gateway_id, gateway_name: pool.name,
        protocol: firstPoolGateway(pool, store)?.protocol ?? 'openai-completions', model: pool.model_alias,
        reasoning_effort: param?.reasoning_effort || '', override_caller: param?.override_caller !== false, enabled: true,
        is_pool: true, pool_id: pool.id, pool_member_count: pool.members.length, pool_strategy: pool.effective_strategy,
      });
      seen.add(key);
    }
  }

  for (const gw of store.gateways) {
    if (!gw.enabled) continue;
    const isCodexNative = gw.protocol === 'native-oauth';
    const backend: BackendId = isCodexNative ? 'codex' : (
      isProtocolSupportedByBackend(gw.protocol, 'dsh') ? 'dsh' : 'codex'
    );
    if (config.engine_enabled && config.engine_enabled[backend] === false) continue;

    const rawModels = [
      ...(isCodexNative ? (options.codexCatalogModels || []) : []),
      ...exposedGatewayModels(gw),
    ];
    for (const m of rawModels) {
      const slug = String(m || '').trim();
      if (!slug) continue;
      const key = `${backend}:${slug}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const param = config.model_params?.[key];
      out.push({
        key,
        backend,
        gateway_id: gw.id,
        gateway_name: gw.name,
        protocol: gw.protocol,
        model: slug,
        reasoning_effort: param?.reasoning_effort || '',
        override_caller: param?.override_caller !== false,
        enabled: true,
      });
    }
  }
  return out;
}

export async function testGateway(
  dataDir: string,
  gatewayId: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch } = {},
): Promise<GatewayTestResult> {
  const store = loadGatewaysStore(dataDir);
  const gateway = store.gateways.find((g) => g.id === gatewayId);
  if (!gateway) {
    return {
      ok: false,
      gateway_id: gatewayId,
      protocol: 'openai-completions',
      status_code: null,
      latency_ms: 0,
      models: [],
      error: `Gateway not found: ${gatewayId}`,
    };
  }
  return probeGatewayEndpoint(dataDir, gateway, options);
}
