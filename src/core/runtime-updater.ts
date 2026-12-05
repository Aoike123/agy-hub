import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import { getRuntimeUpdateCacheFilePath, resolveDataDir, resolvePluginRoot } from './paths.js';
import {
  compareSemver,
  loadBackendsManifest,
  parseSemver,
  probeBackendStatus,
  type ParsedSemver,
} from './runtimes.js';
import { BACKEND_IDS, type BackendId, type PackageVersionStatus, type RuntimeBackendInfo } from './types.js';

export { compareSemver, parseSemver, type ParsedSemver };

export const RUNTIME_UPDATE_TTL_MS = 6 * 60 * 60 * 1000;

export function resolveNpmRegistry(env: NodeJS.ProcessEnv = process.env): string {
  const envReg = (env.npm_config_registry || env.NPM_CONFIG_REGISTRY || '').trim();
  if (envReg) return envReg.replace(/\/+$/, '');
  const npmrcPaths = [
    env.NPM_CONFIG_USERCONFIG ? env.NPM_CONFIG_USERCONFIG : join(homedir(), '.npmrc'),
  ];
  for (const p of npmrcPaths) {
    try {
      if (!existsSync(p)) continue;
      const raw = readFileSync(p, 'utf8');
      const m = /^\s*registry\s*=\s*(.+)$/m.exec(raw);
      if (m && m[1]) {
        const cleaned = m[1].trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
        if (/^https?:\/\//i.test(cleaned)) return cleaned;
      }
    } catch {
      // ignore
    }
  }
  return 'https://registry.npmjs.org';
}

export async function fetchNpmDistTags(
  pkgName: string,
  options: { registry?: string; timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<{ ok: boolean; distTags: Record<string, string>; error?: string }> {
  const registry = (options.registry || 'https://registry.npmjs.org').replace(/\/+$/, '');
  const encodedPkg = encodeURIComponent(pkgName).replace(/^%40/, '@');
  const url = `${registry}/-/package/${encodedPkg}/dist-tags`;
  const fetchImpl = options.fetchFn || fetch;
  try {
    const resp = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
    });
    if (!resp.ok) {
      return { ok: false, distTags: {}, error: `HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as Record<string, unknown>;
    const distTags: Record<string, string> = {};
    for (const [k, v] of Object.entries(json || {})) {
      if (typeof v === 'string' && v.trim()) {
        distTags[k] = v.trim();
      }
    }
    return { ok: true, distTags };
  } catch (err) {
    return { ok: false, distTags: {}, error: (err as Error).message };
  }
}

interface RuntimeUpdateCacheFile {
  schema_version: 1;
  checked_at: number;
  registry: string;
  forced?: boolean;
  packages: Record<string, { latest: string | null; error?: string }>;
}

interface RuntimeCheckOptions {
  dataDir?: string;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  fetchFn?: typeof fetch;
  now?: number;
}

interface RuntimeCheckResult {
  checked_at: string;
  registry: string;
  disabled: boolean;
  backends: Record<BackendId, RuntimeBackendInfo>;
}

const runtimeCheckInFlight = new Map<string, Promise<RuntimeCheckResult>>();
let runtimeCheckEpoch = 0;
let runtimeCheckSeq = 0;
const lastCacheWriteByPath = new Map<string, {
  seq: number;
  checkedAt: number;
  registry: string;
  force: boolean;
  hasSuccess: boolean;
}>();

export function invalidateRuntimeCheckInFlight(): void {
  runtimeCheckEpoch += 1;
  runtimeCheckInFlight.clear();
}

export function shareInFlightCheck<T>(
  flights: Map<string, Promise<T>>, baseKey: string, force: boolean | undefined, check: () => Promise<T>,
): Promise<T> {
  const forceKey = baseKey + '|force';
  const key = force ? forceKey : baseKey + '|cached';
  const existing = flights.get(forceKey) ?? (force ? undefined : flights.get(key));
  if (existing) return existing;
  const p = check().finally(() => {
    if (flights.get(key) === p) flights.delete(key);
  });
  flights.set(key, p);
  return p;
}

export function checkAllRuntimesStatus(options: RuntimeCheckOptions = {}): Promise<RuntimeCheckResult> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const disabled = /^(1|true|yes)$/i.test(String(env.AGY_HUB_DISABLE_UPSTREAM_CHECK || ''));
  const registry = resolveNpmRegistry(env);
  const check = () => collectRuntimeStatus({ ...options, dataDir, pluginRoot, env }, registry, disabled);
  if (options.fetchFn || options.now !== undefined) return check();
  const baseKey = JSON.stringify([
    resolve(dataDir), resolve(pluginRoot), registry, disabled ? '1' : '0',
    Boolean((env.npm_config_registry || env.NPM_CONFIG_REGISTRY || '').trim()),
    env.PATH || env.Path || '', env.PATHEXT ?? '', env.ComSpec ?? '',
    env.AGY_HUB_CODEX_BIN ?? '', env.CODEX_BIN ?? '',
    env.AGY_HUB_DSH_BIN ?? '', env.DSH_BIN ?? '', env.AGY_HUB_NODE_BIN ?? '',
  ]);
  return shareInFlightCheck(runtimeCheckInFlight, baseKey, options.force, check);
}

async function collectRuntimeStatus(
  options: RuntimeCheckOptions & { dataDir: string; pluginRoot: string; env: NodeJS.ProcessEnv },
  registry: string,
  disabled: boolean,
): Promise<RuntimeCheckResult> {
  const startSeq = ++runtimeCheckSeq;
  const startEpoch = runtimeCheckEpoch;
  const { dataDir, pluginRoot, env } = options;
  const now = options.now ?? Date.now();
  const manifest = loadBackendsManifest(pluginRoot);
  const cachePath = getRuntimeUpdateCacheFilePath(dataDir);

  let cache = readJsonSafe<RuntimeUpdateCacheFile>(cachePath);
  const cacheValid = Boolean(
    !options.force
    && cache
    && typeof cache.checked_at === 'number'
    && now - cache.checked_at < RUNTIME_UPDATE_TTL_MS
    && cache.registry === registry,
  );

  if (!cacheValid && !disabled) {
    const allPkgs = new Set<string>();
    for (const id of BACKEND_IDS) {
      const entry = manifest.backends[id];
      const checkPkgs = entry?.upstream_check?.packages?.length
        ? entry.upstream_check.packages
        : [entry?.package, ...(entry?.extra_packages || [])].filter(Boolean);
      for (const pkg of checkPkgs) {
        allPkgs.add(pkg);
      }
    }
    const regEnv = (env.npm_config_registry || env.NPM_CONFIG_REGISTRY || '').trim();
    const hasCustomRegistry = Boolean(regEnv) || registry !== 'https://registry.npmjs.org';
    const pkgResults: Record<string, { latest: string | null; error?: string }> = {};
    await Promise.all(
      [...allPkgs].map(async (pkgName) => {
        let res = await fetchNpmDistTags(pkgName, { registry, fetchFn: options.fetchFn });
        if (!res.ok && !hasCustomRegistry) {
          const mirrorRes = await fetchNpmDistTags(pkgName, {
            registry: 'https://registry.npmmirror.com',
            fetchFn: options.fetchFn,
          });
          if (mirrorRes.ok) res = mirrorRes;
        }
        pkgResults[pkgName] = {
          latest: res.ok ? (res.distTags.latest || null) : null,
          ...(res.error ? { error: res.error } : {}),
        };
      }),
    );
    let nextCache: RuntimeUpdateCacheFile = {
      schema_version: 1,
      checked_at: now,
      registry,
      ...(options.force ? { forced: true } : {}),
      packages: pkgResults,
    };
    cache = nextCache;
    const hasAnySuccess = Object.values(pkgResults).some((p) => Boolean(p.latest));
    const allFailed = allPkgs.size > 0 && !hasAnySuccess;
    try {
      withFileLock(cachePath, () => {
        // Another process may have published a result during the registry requests.
        const diskCache = readJsonSafe<RuntimeUpdateCacheFile>(cachePath);
        const diskSameRegistry = Boolean(diskCache && diskCache.registry === registry && typeof diskCache.checked_at === 'number');
        const diskHasSuccess = diskSameRegistry && Object.values(diskCache!.packages ?? {}).some((p) => Boolean(p?.latest));
        const resolvedPath = resolve(cachePath);
        const prevWrite = lastCacheWriteByPath.get(resolvedPath);
        const prevWriteActive = diskSameRegistry && prevWrite?.registry === registry && prevWrite.checkedAt === diskCache!.checked_at;
        const staleByTime = diskSameRegistry && diskCache!.checked_at > now;
        const staleBySeq = prevWriteActive && prevWrite.seq > startSeq && prevWrite.checkedAt >= now;
        const staleByForce = !options.force && prevWriteActive && prevWrite.force && prevWrite.checkedAt >= now;
        const ordinaryAtSameMs = !options.force && diskSameRegistry && diskCache!.checked_at === now;
        const staleByDiskForce = ordinaryAtSameMs && Boolean(diskCache!.forced);
        const staleByDiskSameMsSuccess = ordinaryAtSameMs && diskHasSuccess;
        const staleByEpoch = startEpoch !== runtimeCheckEpoch && !options.force;
        const wouldClobberSuccessWithFailure = allFailed && diskHasSuccess;

        if (staleByTime || staleBySeq || staleByForce || staleByDiskForce || staleByDiskSameMsSuccess) {
          if (!options.force) cache = diskCache;
          return;
        }
        if (staleByEpoch || wouldClobberSuccessWithFailure) return;
        if (options.force && diskSameRegistry && diskCache!.checked_at === now && diskHasSuccess) {
          const mergedPackages = { ...nextCache.packages };
          for (const [pkgName, diskPkg] of Object.entries(diskCache!.packages ?? {})) {
            const diskLatest = diskPkg?.latest;
            if (!diskPkg || !diskLatest) continue;
            const curLatest = mergedPackages[pkgName]?.latest ?? null;
            if (!curLatest || (compareSemver(diskLatest, curLatest) ?? 0) > 0) {
              mergedPackages[pkgName] = { latest: diskLatest, ...(diskPkg.error ? { error: diskPkg.error } : {}) };
            }
          }
          nextCache = { ...nextCache, packages: mergedPackages };
          cache = nextCache;
        }
        atomicWriteJson(cachePath, nextCache);
        lastCacheWriteByPath.set(resolvedPath, {
          seq: startSeq, checkedAt: now, registry, force: Boolean(options.force), hasSuccess: hasAnySuccess,
        });
      });
    } catch {
      // Cache lock and write failures are non-fatal.
    }
  }

  const backends = {} as Record<BackendId, RuntimeBackendInfo>;
  await Promise.all(
    BACKEND_IDS.map(async (id) => {
      const status = await probeBackendStatus(id, { dataDir, pluginRoot, env });
      const pkgStatuses: PackageVersionStatus[] = status.packages.map((pkg) => {
        const cachedPkg = cache?.packages?.[pkg.name];
        const latest = cachedPkg?.latest || null;
        const cmp = latest && pkg.installed_version ? compareSemver(latest, pkg.installed_version) : null;
        const update_available = cmp !== null ? cmp > 0 : false;
        return {
          ...pkg,
          latest_version: latest,
          update_available,
          ...(cachedPkg?.error ? { error: cachedPkg.error } : {}),
        };
      });

      const primaryLatest = pkgStatuses[0]?.latest_version ?? null;
      const anyUpdate = pkgStatuses.some((p) => p.update_available);

      backends[id] = {
        ...status,
        latest_version: primaryLatest,
        update_available: status.found && anyUpdate,
        packages: pkgStatuses,
        checked_at: cache?.checked_at ? new Date(cache.checked_at).toISOString() : null,
      };
    }),
  );

  return {
    checked_at: new Date(cache?.checked_at || now).toISOString(),
    registry,
    disabled,
    backends,
  };
}
