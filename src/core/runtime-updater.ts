import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteJson, readJsonSafe } from './fs-atomic.js';
import { getRuntimeUpdateCacheFilePath, resolveDataDir, resolvePluginRoot } from './paths.js';
import { loadBackendsManifest, probeBackendStatus } from './runtimes.js';
import { BACKEND_IDS, type BackendId, type PackageVersionStatus, type RuntimeBackendInfo } from './types.js';

export const RUNTIME_UPDATE_TTL_MS = 6 * 60 * 60 * 1000;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

export function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a: unknown, b: unknown): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai > bi ? 1 : -1;
    }
  }
  return 0;
}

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
  packages: Record<string, { latest: string | null; error?: string }>;
}

export async function checkAllRuntimesStatus(options: {
  dataDir?: string;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  force?: boolean;
  fetchFn?: typeof fetch;
  now?: number;
} = {}): Promise<{
  checked_at: string;
  registry: string;
  disabled: boolean;
  backends: Record<BackendId, RuntimeBackendInfo>;
}> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const now = options.now ?? Date.now();
  const disabled = /^(1|true|yes)$/i.test(String(env.AGY_HUB_DISABLE_UPSTREAM_CHECK || ''));
  const registry = resolveNpmRegistry(env);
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
    cache = {
      schema_version: 1,
      checked_at: now,
      registry,
      packages: pkgResults,
    };
    try {
      atomicWriteJson(cachePath, cache);
    } catch {
      // non-fatal if cache write fails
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
