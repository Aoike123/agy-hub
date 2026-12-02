import { existsSync } from 'node:fs';
import {
  atomicWriteJson,
  readJsonSafe,
  setOwnerOnlyPermissions,
} from './fs-atomic.js';
import {
  assertSafeId,
  getGatewaysFilePath,
  getGatewayModelsCachePath,
  getSecretsFilePath,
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

export function redactSecrets(text: string, dataDir?: string, extraSecrets: string[] = []): string {
  let out = String(text ?? '');
  if (!out) return out;
  const secrets = new Set<string>(extraSecrets.filter((s) => typeof s === 'string' && s.trim().length >= 6));
  if (dataDir) {
    for (const val of Object.values(readSecretsMap(dataDir))) {
      if (val.length >= 6) secrets.add(val);
    }
  }
  for (const secret of secrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join(maskSecretValue(secret));
    }
  }
  return out;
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
    enabled: g.enabled === undefined ? true : Boolean(g.enabled),
    created_at: typeof g.created_at === 'string' ? g.created_at : undefined,
    updated_at: typeof g.updated_at === 'string' ? g.updated_at : undefined,
  };
}

export function loadGatewaysStore(dataDir: string): GatewaysStore {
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
  return {
    ...gateway,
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
  const store = loadGatewaysStore(dataDir);
  const normalized = normalizeGatewayProfile(input);
  const now = new Date().toISOString();
  const idx = store.gateways.findIndex((g) => g.id === normalized.id);
  if (idx >= 0) {
    normalized.created_at = store.gateways[idx].created_at || now;
    normalized.updated_at = now;
    store.gateways[idx] = normalized;
  } else {
    normalized.created_at = now;
    normalized.updated_at = now;
    store.gateways.push(normalized);
  }

  const secrets = readSecretsMap(dataDir);
  if (typeof input.api_key === 'string' && input.api_key.trim()) {
    const ref = normalized.secret_ref || `gw:${normalized.id}`;
    normalized.secret_ref = ref;
    secrets[ref] = input.api_key.trim();
    writeSecretsMap(dataDir, secrets);
  }

  if (input.set_default === true || !store.default_gateway_id) {
    store.default_gateway_id = normalized.id;
  }
  store.updated_at = now;
  atomicWriteJson(getGatewaysFilePath(dataDir), store);
  return { store, gateway: maskGateway(normalized, secrets) };
}

export function deleteGatewayProfile(dataDir: string, gatewayId: string): GatewaysStore {
  const id = assertSafeId(gatewayId, 'gateway id');
  if (id === BUILTIN_CODEX_GATEWAY_ID) {
    throw new Error('Cannot delete built-in codex-native gateway');
  }
  const store = loadGatewaysStore(dataDir);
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

  if (removed.auth_type === 'secret' && removed.secret_ref) {
    const secrets = readSecretsMap(dataDir);
    if (Object.hasOwn(secrets, removed.secret_ref)) {
      delete secrets[removed.secret_ref];
      writeSecretsMap(dataDir, secrets);
    }
  }
  return store;
}

export function setDefaultGateway(dataDir: string, gatewayId: string): GatewaysStore {
  const id = assertSafeId(gatewayId, 'gateway id');
  const store = loadGatewaysStore(dataDir);
  if (!store.gateways.some((g) => g.id === id)) {
    throw new Error(`Gateway not found: ${id}`);
  }
  store.default_gateway_id = id;
  store.updated_at = new Date().toISOString();
  atomicWriteJson(getGatewaysFilePath(dataDir), store);
  return store;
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

export function resolveRoute(options: {
  dataDir: string;
  requestedBackend?: string;
  requestedGatewayId?: string;
  responsibility?: ResponsibilityRule;
  config: RuntimeConfig;
  availableBackends?: Set<BackendId>;
}): RouteResolution {
  const store = loadGatewaysStore(options.dataDir);
  const reqBackendRaw = String(options.requestedBackend || '').trim().toLowerCase();
  const reqGatewayRaw = String(options.requestedGatewayId || '').trim();

  const candidateGatewayId =
    reqGatewayRaw
    || options.responsibility?.gateway_id
    || options.config.default_gateway_id
    || store.default_gateway_id
    || BUILTIN_CODEX_GATEWAY_ID;

  let gateway = store.gateways.find((g) => g.id === candidateGatewayId);
  if (!gateway) {
    if (reqGatewayRaw) {
      throw new Error(`Unknown gateway: ${reqGatewayRaw}`);
    }
    gateway = store.gateways.find((g) => g.id === store.default_gateway_id) || store.gateways[0];
  }
  if (!gateway.enabled) {
    throw new Error(`Gateway "${gateway.id}" is disabled.`);
  }

  // If caller explicitly requests a backend without requesting a gateway, auto-pick compatible gateway if default isn't compatible
  const explicitBackend = reqBackendRaw === 'codex' || reqBackendRaw === 'dsh'
    ? (reqBackendRaw as BackendId)
    : undefined;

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

export function readGatewayModelsCache(dataDir: string): Record<string, { updated_at: string; models: string[] }> {
  const path = getGatewayModelsCachePath(dataDir);
  if (!existsSync(path)) return {};
  return readJsonSafe<Record<string, { updated_at: string; models: string[] }>>(path) || {};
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
  if (gateway.protocol === 'native-oauth') {
    return {
      ok: true,
      gateway_id: gateway.id,
      protocol: gateway.protocol,
      status_code: 200,
      latency_ms: 0,
      models: gateway.models,
      error: '',
    };
  }

  const secret = resolveGatewaySecret(dataDir, gateway, options.env);
  if (!secret) {
    return {
      ok: false,
      gateway_id: gateway.id,
      protocol: gateway.protocol,
      status_code: null,
      latency_ms: 0,
      models: [],
      error: gateway.auth_type === 'env'
        ? `Environment variable ${gateway.secret_ref || '(unset)'} is empty`
        : 'API key is not configured for this gateway',
    };
  }

  const base = gateway.base_url.replace(/\/+$/, '');
  const modelsUrl = gateway.protocol === 'anthropic-messages'
    ? (base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`)
    : (base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`);

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...gateway.extra_headers,
  };
  if (gateway.protocol === 'anthropic-messages') {
    headers['x-api-key'] = secret;
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${secret}`;
  }

  const fetchImpl = options.fetchFn || fetch;
  const started = Date.now();
  try {
    const resp = await fetchImpl(modelsUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });
    const latency_ms = Math.max(0, Date.now() - started);
    const bodyText = await resp.text();
    let models: string[] = [];
    try {
      const parsed = JSON.parse(bodyText) as { data?: Array<{ id?: string }> };
      if (Array.isArray(parsed?.data)) {
        models = [...new Set(parsed.data.map((m) => String(m?.id || '').trim()).filter(Boolean))];
      }
    } catch {
      // ignore non-JSON /models body
    }

    if (!resp.ok) {
      return {
        ok: false,
        gateway_id: gateway.id,
        protocol: gateway.protocol,
        status_code: resp.status,
        latency_ms,
        models,
        error: redactSecrets(`HTTP ${resp.status}: ${bodyText.slice(0, 240)}`, dataDir, [secret]),
      };
    }

    if (models.length > 0) {
      const cache = readGatewayModelsCache(dataDir);
      cache[gateway.id] = { updated_at: new Date().toISOString(), models };
      atomicWriteJson(getGatewayModelsCachePath(dataDir), cache);
    }

    return {
      ok: true,
      gateway_id: gateway.id,
      protocol: gateway.protocol,
      status_code: resp.status,
      latency_ms,
      models,
      error: '',
    };
  } catch (err) {
    return {
      ok: false,
      gateway_id: gateway.id,
      protocol: gateway.protocol,
      status_code: null,
      latency_ms: Math.max(0, Date.now() - started),
      models: [],
      error: redactSecrets((err as Error).message, dataDir, [secret]),
    };
  }
}
