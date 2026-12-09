import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe } from './fs-atomic.js';
import type { BackendId } from './types.js';

export const PLUGIN_NAME = 'agy-hub';
export const LEGACY_PLUGIN_NAME = 'agy-codex';

export function expandHome(rawPath: string): string {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return join(homedir(), s.slice(2));
  }
  return s;
}

export function expandEnvAndHome(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = expandHome(rawPath);
  if (!out) return '';
  if (process.platform === 'win32') {
    out = out.replace(/%([A-Za-z0-9_]+)%/g, (full, name: string) => {
      const val = env[name];
      return val !== undefined ? val : full;
    });
  }
  return out;
}

export function isWindowsDrivePath(value: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(value);
}

function isUnsupportedExecDataDir(candidatePath: string): boolean {
  const normalized = resolve(candidatePath).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/\/sidecar_data(\/|$)/i.test(normalized)) {
    return true;
  }
  const match = /\/plugin_data\/([^/]+)$/i.exec(normalized);
  if (!match) return false;
  return match[1].toLowerCase() !== PLUGIN_NAME;
}

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGY_HUB_DATA_DIR?.trim();
  if (explicit) {
    return resolve(expandHome(explicit));
  }

  const pluginData = env.PLUGIN_DATA?.trim();
  if (pluginData) {
    const candidate = resolve(expandHome(pluginData));
    if (!isUnsupportedExecDataDir(candidate)) {
      return candidate;
    }
  }

  const execDataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim();
  if (execDataDir) {
    const candidate = resolve(expandHome(execDataDir));
    if (!isUnsupportedExecDataDir(candidate)) {
      return candidate;
    }
  }

  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    return resolve(expandHome(appDataDir), 'plugin_data', PLUGIN_NAME);
  }

  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
}

export function resolveLegacyCodexDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGY_CODEX_DATA_DIR?.trim();
  if (explicit) {
    return resolve(expandHome(explicit));
  }
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (appDataDir) {
    return resolve(expandHome(appDataDir), 'plugin_data', LEGACY_PLUGIN_NAME);
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', LEGACY_PLUGIN_NAME);
}

export function resolvePluginRoot(
  fromPathOrEnv?: string | NodeJS.ProcessEnv,
  maybeEnv?: NodeJS.ProcessEnv,
): string {
  const env = (typeof fromPathOrEnv === 'object' && fromPathOrEnv !== null ? fromPathOrEnv : maybeEnv) || process.env;
  const explicit = env.AGY_HUB_PLUGIN_ROOT?.trim();
  if (explicit) {
    return resolve(expandHome(explicit));
  }
  if (typeof fromPathOrEnv === 'string' && fromPathOrEnv.trim()) {
    const p = resolve(fromPathOrEnv);
    const b = basename(p).toLowerCase();
    if (b === 'agy-hub' && basename(dirname(p)).toLowerCase() === 'sidecars') {
      return resolve(p, '..', '..');
    }
    return p;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/core/paths.js -> plugin root is ../..
  return resolve(here, '..', '..');
}

export function resolveHostCodexHome(): string {
  return join(homedir(), '.codex');
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env, dataDir?: string): string {
  const raw = env.CODEX_HOME?.trim();
  if (raw) {
    return resolve(expandEnvAndHome(raw, env));
  }
  return getBackendHomeDir(dataDir || resolveDataDir(env), 'codex');
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env, dataDir?: string): string {
  const raw = env.DSH_HOME?.trim();
  if (raw) {
    return resolve(expandEnvAndHome(raw, env));
  }
  return getBackendHomeDir(dataDir || resolveDataDir(env), 'dsh');
}

export function getCodexTomlPath(env: NodeJS.ProcessEnv = process.env, dataDir?: string): string {
  return join(resolveCodexHome(env, dataDir), 'config.toml');
}

export function getCodexModelsCachePath(env: NodeJS.ProcessEnv = process.env, dataDir?: string): string {
  return join(resolveCodexHome(env, dataDir), 'models_cache.json');
}

export function getHistoryFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'history.jsonl');
}

export function getConfigFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'config.json');
}

export function getDshPoolsFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'dsh-pools.json');
}

export function getDshPoolLeasesFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'dsh-pool-leases.json');
}

export function getGatewaysFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'gateways.json');
}

export function getSecretsFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'secrets.json');
}

export function getGatewayModelsCachePath(dataDir: string): string {
  return join(resolve(dataDir), 'gateway-models-cache.json');
}

export function getResponsibilitiesFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'responsibilities.json');
}

export function getScopesFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'scopes.json');
}

export function getScopeInjectCachePath(dataDir: string): string {
  return join(resolve(dataDir), 'scope-inject-cache.json');
}

export function getUpdateCacheFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'update-cache.json');
}

export function getRuntimeUpdateCacheFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'runtime-update-cache.json');
}

export function getRuntimesDir(dataDir: string): string {
  return join(resolve(dataDir), 'runtimes');
}

export function getBackendRuntimeDir(dataDir: string, backend: BackendId): string {
  return join(getRuntimesDir(dataDir), backend);
}

export function getHomesDir(dataDir: string): string {
  return join(resolve(dataDir), 'homes');
}

export function getCodexAccountsFilePath(dataDir: string): string {
  return join(resolve(dataDir), 'codex-accounts.json');
}

export function getCodexAccountsHomesDir(dataDir: string): string {
  return join(getHomesDir(dataDir), 'codex-accounts');
}

export function getCodexAccountHomeDir(dataDir: string, id: string): string {
  return join(getCodexAccountsHomesDir(dataDir), assertSafeId(id, 'codex_account_id'));
}

export function getCodexAccountLedgerDir(dataDir: string, id: string): string {
  return join(resolve(dataDir), 'codex-account-ledgers', assertSafeId(id, 'codex_account_id'));
}

export function getBackendHomeDir(dataDir: string, backend: BackendId): string {
  return join(getHomesDir(dataDir), backend);
}

export function assertNoGatewayIdCaseCollision(id: string, existingIds: string[]): void {
  const folded = id.toLowerCase();
  const collision = existingIds.find(other => other !== id && other.toLowerCase() === folded);
  if (collision) throw new Error(`Gateway ID "${id}" collides with "${collision}" (case-insensitive).`);
}

export function getIsolatedHomeDir(dataDir: string, backend: BackendId, gatewayId: string): string {
  const safeGw = assertSafeId(gatewayId, 'gateway_id');
  const parent = join(resolve(dataDir), 'isolated_homes', backend);
  if (process.platform === 'win32') {
    const store = readJsonSafe<{ gateways?: { id?: string }[] }>(getGatewaysFilePath(dataDir));
    if (Array.isArray(store?.gateways)) {
      assertNoGatewayIdCaseCollision(safeGw, store.gateways.map(g => String(g?.id ?? '').trim()));
    }
    if (existsSync(parent)) assertNoGatewayIdCaseCollision(safeGw, readdirSync(parent));
  }
  return join(parent, safeGw);
}

export function getRunsDirPath(dataDir: string): string {
  return join(resolve(dataDir), 'runs');
}

export function getActiveDirPath(dataDir: string): string {
  return join(resolve(dataDir), 'active');
}

export function getPendingDirPath(dataDir: string): string {
  return join(resolve(dataDir), 'pending');
}

export function getWavesDirPath(dataDir: string): string {
  return join(resolve(dataDir), 'waves');
}

export function getWorktreesDirPath(dataDir: string): string {
  return join(resolve(dataDir), 'worktrees');
}

export function getHooksFilePath(pluginRoot: string): string {
  return join(resolve(pluginRoot), 'hooks.json');
}

export function getMcpConfigFilePath(pluginRoot: string): string {
  return join(resolve(pluginRoot), 'mcp_config.json');
}

export function getManifestFilePath(pluginRoot: string): string {
  return join(resolve(pluginRoot), 'backends.manifest.json');
}

export function getRulesAgentsPath(pluginRoot: string): string {
  return join(resolve(pluginRoot), 'rules', 'AGENTS.md');
}

export function assertSafeId(raw: string, label = 'id'): string {
  const id = String(raw || '').trim();
  if (
    !id
    || id === '.'
    || id === '..'
    || id.includes('..')
    || !/^[A-Za-z0-9._-]{1,128}$/.test(id)
    || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(id)
  ) {
    throw new Error(`Invalid ${label}: ${String(raw)}`);
  }
  return id;
}

export function assertSafeRunId(runId: string): string {
  return assertSafeId(runId, 'run_id');
}

export function getRunFinalOutputPath(dataDir: string, runId: string): string {
  return join(getRunsDirPath(dataDir), `${assertSafeRunId(runId)}.final.md`);
}

export function getRunEventsFilePath(dataDir: string, runId: string): string {
  const safeId = assertSafeRunId(runId);
  const runsDir = resolve(getRunsDirPath(dataDir));
  const target = resolve(runsDir, `${safeId}.jsonl`);
  const prefix = runsDir.endsWith(sep) ? runsDir : `${runsDir}${sep}`;
  if (!target.startsWith(prefix)) {
    throw new Error(`run_id escapes runs directory: ${runId}`);
  }
  return target;
}
