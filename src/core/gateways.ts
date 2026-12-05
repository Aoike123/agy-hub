import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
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
  getGatewaysFilePath,
  getGatewayModelsCachePath,
  getSecretsFilePath,
  resolveDshHome,
} from './paths.js';
import type {
  BackendId,
  BackendSelection,
  GatewayAuthType,
  GatewayProfile,
  GatewayProtocol,
  GatewaysStore,
  MaskedGatewayProfile,
  ResponsibilityRule,
  RuntimeConfig,
} from './types.js';

export const BUILTIN_CODEX_GATEWAY_ID = 'codex-native';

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
    ...(g.deepseek_official !== undefined ? { deepseek_official: g.deepseek_official === true } : {}),
    enabled: g.enabled === undefined ? true : Boolean(g.enabled),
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
  const extra_headers = { ...gateway.extra_headers };
  for (const [name, value] of sensitiveHeaders(extra_headers)) extra_headers[name] = maskSecretValue(value);
  return {
    ...gateway,
    extra_headers,
    has_secret: gateway.auth_type === 'native' || Boolean(rawSecret),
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

export function saveGatewayProfile(
  dataDir: string,
  input: Record<string, unknown> & { api_key?: string; set_default?: boolean },
): { store: GatewaysStore; gateway: MaskedGatewayProfile } {
  return withFileLock(getGatewaysFilePath(dataDir), () => saveProfile(dataDir, input));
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

function saveProfile(dataDir: string, input: Record<string, unknown>) {
  const store = migrateGatewaySecretRefsUnlocked(dataDir);
  const normalized = normalizeGatewayProfile(input);
  assertNoGatewayIdCaseCollision(normalized.id, store.gateways.map(g => g.id));
  if (normalized.auth_type === 'secret' && (!normalized.secret_ref || normalized.secret_ref === normalized.id)) {
    normalized.secret_ref = `gw:${normalized.id}`;
  }
  const now = new Date().toISOString();
  const secrets = readSecretsMap(dataDir);
  const idx = store.gateways.findIndex((g) => g.id === normalized.id);
  if (idx >= 0) {
    const existing = store.gateways[idx];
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

  if (normalized.auth_type === 'secret' && typeof input.api_key === 'string' && input.api_key.trim()) {
    if (idx >= 0) {
      // Readers may still hold the old endpoint and its secret ref.
      do {
        normalized.secret_ref = `gw:${normalized.id}:${randomBytes(4).toString('hex')}`;
      } while (Object.hasOwn(secrets, normalized.secret_ref));
    }
    secrets[normalized.secret_ref] = input.api_key.trim();
    writeSecretsMap(dataDir, secrets);
  }

  if (input.set_default === true || !store.default_gateway_id) {
    store.default_gateway_id = normalized.id;
  }
  store.updated_at = now;
  atomicWriteJson(getGatewaysFilePath(dataDir), store);
  try { syncDshNativeProvidersWithStore(dataDir, store); } catch { /* non-fatal */ }
  return { store, gateway: maskGateway(normalized, secrets) };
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
    ref === defaultRef || (removed.auth_type === 'secret' && ref === removed.secret_ref)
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
}

export function exposedGatewayModels(gateway: GatewayProfile, cache: ReturnType<typeof readGatewayModelsCache>): string[] {
  const cached = cache[gateway.id]?.models;
  const models = [...gateway.models, ...(Array.isArray(cached) ? cached : []), gateway.default_model];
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

  let gateway: GatewayProfile | undefined;
  const candidateGatewayId =
    reqGatewayRaw
    || options.responsibility?.gateway_id
    || '';

  if (candidateGatewayId) {
    gateway = store.gateways.find((g) => g.id === candidateGatewayId);
    if (!gateway && reqGatewayRaw) {
      throw new Error(`Unknown gateway: ${reqGatewayRaw}`);
    }
  }

  // Concurrent model-first lookup across all enabled gateways/providers
  if (!gateway && reqModel) {
    const cache = readGatewayModelsCache(options.dataDir);
    const matching = store.gateways.filter((g) => {
      if (!g.enabled) return false;
      if (explicitBackend && !isProtocolSupportedByBackend(g.protocol, explicitBackend)) return false;
      return exposedGatewayModels(g, cache).includes(reqModel);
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

  // If caller explicitly requests a backend without requesting a gateway, auto-pick compatible gateway if default isn't compatible
  if (explicitBackend && !reqGatewayRaw && !isProtocolSupportedByBackend(gateway.protocol, explicitBackend)) {
    const compat = store.gateways.find((g) => g.enabled && isProtocolSupportedByBackend(g.protocol, explicitBackend));
    if (compat) {
      gateway = compat;
    } else if (explicitBackend === 'dsh') {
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

type GatewayModelsCache = Record<string, { updated_at: string; models: string[]; image_models?: string[] }>;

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
        cache[gatewayId] = { updated_at: new Date().toISOString(), models, image_models: [...imageModels] };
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

  for (const gw of store.gateways) {
    if (!gw.enabled) continue;
    const isCodexNative = gw.protocol === 'native-oauth';
    const backend: BackendId = isCodexNative ? 'codex' : (
      isProtocolSupportedByBackend(gw.protocol, 'dsh') ? 'dsh' : 'codex'
    );
    if (config.engine_enabled && config.engine_enabled[backend] === false) continue;

    const rawModels = [
      ...(isCodexNative ? (options.codexCatalogModels || []) : []),
      ...(gw.models || []),
      ...(gw.default_model ? [gw.default_model] : []),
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
