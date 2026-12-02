import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve } from 'node:path';
import { readJsonSafe } from './fs-atomic.js';
import {
  getBackendRuntimeDir,
  getManifestFilePath,
  resolveDataDir,
  resolvePluginRoot,
} from './paths.js';
import { runSubprocess } from './subprocess.js';
import type {
  BackendId,
  BackendManifestEntry,
  BackendsManifest,
  PackageVersionStatus,
  RuntimeBackendInfo,
  RuntimeInstallProgress,
  RuntimeSource,
} from './types.js';

const require = createRequire(import.meta.url);

export const DEFAULT_BACKENDS_MANIFEST: BackendsManifest = {
  schema_version: 1,
  backends: {
    dsh: {
      display_name: 'DeepSeek Harness (Minimal Headless)',
      install_kind: 'npm',
      package: '@deepseek-ai/dsh',
      extra_packages: ['@deepseek-ai/dsh-headless'],
      profile: 'headless',
      exclude_profiles: ['web', 'desktop'],
      npm_install_flags: ['--omit=optional', '--no-audit', '--no-fund'],
      dist_tag: 'latest',
      upstream_check: {
        kind: 'npm-dist-tags',
        packages: ['@deepseek-ai/dsh', '@deepseek-ai/dsh-headless'],
        github_repo: 'deepseek-ai/deepseek-harness',
      },
      bin_name: 'dsh',
      supported_protocols: ['openai-completions', 'openai-responses', 'anthropic-messages'],
    },
    codex: {
      display_name: 'OpenAI Codex CLI',
      install_kind: 'npm',
      package: '@openai/codex',
      extra_packages: [],
      npm_install_flags: ['--no-audit', '--no-fund'],
      dist_tag: 'latest',
      upstream_check: {
        kind: 'npm-dist-tags',
        packages: ['@openai/codex'],
        github_repo: 'openai/codex',
      },
      bin_name: 'codex',
      supported_protocols: ['native-oauth', 'openai-responses'],
    },
  },
};

export function loadBackendsManifest(pluginRoot?: string): BackendsManifest {
  const root = pluginRoot || resolvePluginRoot();
  const raw = readJsonSafe<BackendsManifest>(getManifestFilePath(root));
  if (!raw || typeof raw !== 'object' || !raw.backends) {
    return DEFAULT_BACKENDS_MANIFEST;
  }
  return {
    schema_version: 1,
    backends: {
      dsh: raw.backends.dsh || DEFAULT_BACKENDS_MANIFEST.backends.dsh,
      codex: raw.backends.codex || DEFAULT_BACKENDS_MANIFEST.backends.codex,
    },
  };
}

export function extractSemver(raw: string): string | null {
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(String(raw || ''));
  return match ? match[1] : null;
}

export function findInPath(
  names: string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const pathVal = env.PATH || env.Path || '';
  if (!pathVal) return '';
  const dirs = pathVal.split(delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return '';
}

export interface ResolvedNodeAndNpm {
  nodeBin: string;
  npmCli: string;
  isElectron: boolean;
}

export function resolveModernNodeAndNpm(pluginRoot?: string): ResolvedNodeAndNpm {
  const root = pluginRoot || resolvePluginRoot();
  const wrapperPath = join(root, 'bin', 'run-node.cjs');
  if (existsSync(wrapperPath)) {
    try {
      const mod = require(wrapperPath) as {
        findNode20: () => { bin: string; isElectron: boolean };
        findNpmCli: (info: { bin: string }) => string | null;
      };
      const nodeInfo = mod.findNode20();
      let npmCli = mod.findNpmCli(nodeInfo) || '';
      if (!npmCli) {
        // If Node >= 20 was Antigravity Electron, check standard NVM/ProgramFiles nodes for npm-cli.js
        const pathNode = findInPath(process.platform === 'win32' ? ['node.exe'] : ['node']);
        if (pathNode) {
          npmCli = mod.findNpmCli({ bin: pathNode }) || '';
        }
      }
      return { nodeBin: nodeInfo.bin, npmCli, isElectron: Boolean(nodeInfo.isElectron) };
    } catch {
      // fall through
    }
  }
  const binDir = dirname(process.execPath);
  const candidates = [
    join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const npmCli = candidates.find((c) => existsSync(c)) || '';
  return {
    nodeBin: process.execPath,
    npmCli,
    isElectron: Boolean(process.versions.electron),
  };
}

export function buildModernCliEnv(baseEnv: NodeJS.ProcessEnv = process.env, pluginRoot?: string): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  const resolved = resolveModernNodeAndNpm(pluginRoot);
  if (resolved.nodeBin) {
    const nodeDir = dirname(resolved.nodeBin);
    const curPath = env.PATH || env.Path || '';
    const nextPath = curPath ? `${nodeDir}${delimiter}${curPath}` : nodeDir;
    env.PATH = nextPath;
    if (env.Path !== undefined) env.Path = nextPath;
  }
  if (!resolved.isElectron) {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

function resolveEnvOverrideBin(
  backend: BackendId,
  env: NodeJS.ProcessEnv,
): string {
  const keys = backend === 'codex'
    ? ['AGY_HUB_CODEX_BIN', 'CODEX_BIN']
    : ['AGY_HUB_DSH_BIN', 'DSH_BIN'];
  for (const key of keys) {
    const raw = (env[key] || '').trim();
    if (!raw) continue;
    if (raw.includes('/') || raw.includes('\\') || /^[A-Za-z]:/.test(raw)) {
      if (existsSync(raw)) return resolve(raw);
      if (process.platform === 'win32') {
        for (const ext of ['.exe', '.cmd', '.bat']) {
          if (existsSync(`${raw}${ext}`)) return resolve(`${raw}${ext}`);
        }
      }
    } else {
      const names = process.platform === 'win32'
        ? [raw, `${raw}.exe`, `${raw}.cmd`, `${raw}.bat`]
        : [raw];
      const found = findInPath(names, env);
      if (found) return found;
    }
  }
  return '';
}

function resolveManagedBin(dataDir: string, backend: BackendId, entry: BackendManifestEntry): string {
  const runtimeDir = getBackendRuntimeDir(dataDir, backend);
  const binDir = join(runtimeDir, 'node_modules', '.bin');
  const names = process.platform === 'win32'
    ? [`${entry.bin_name}.cmd`, `${entry.bin_name}.exe`, entry.bin_name]
    : [entry.bin_name];
  for (const name of names) {
    const candidate = join(binDir, name);
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function resolveHostBin(entry: BackendManifestEntry, env: NodeJS.ProcessEnv): string {
  const names = process.platform === 'win32'
    ? [entry.bin_name, `${entry.bin_name}.exe`, `${entry.bin_name}.cmd`, `${entry.bin_name}.bat`]
    : [entry.bin_name];
  return findInPath(names, env);
}

export function readManagedPackageVersion(
  dataDir: string,
  backend: BackendId,
  pkgName: string,
): string | null {
  const pkgJsonPath = join(getBackendRuntimeDir(dataDir, backend), 'node_modules', ...pkgName.split('/'), 'package.json');
  const pkg = readJsonSafe<{ version?: string }>(pkgJsonPath);
  return pkg && typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
}

export function resolveBackendBinary(
  backend: BackendId,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
): {
  found: boolean;
  source: RuntimeSource;
  bin: string;
  manifest: BackendManifestEntry;
} {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const manifest = loadBackendsManifest(options.pluginRoot).backends[backend];

  const envBin = resolveEnvOverrideBin(backend, env);
  if (envBin) {
    return { found: true, source: 'env', bin: envBin, manifest };
  }

  const managedBin = resolveManagedBin(dataDir, backend, manifest);
  if (managedBin) {
    return { found: true, source: 'managed', bin: managedBin, manifest };
  }

  const hostBin = resolveHostBin(manifest, env);
  if (hostBin) {
    return { found: true, source: 'host', bin: hostBin, manifest };
  }

  return { found: false, source: 'missing', bin: '', manifest };
}

export async function probeBackendStatus(
  backend: BackendId,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RuntimeBackendInfo> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const resolved = resolveBackendBinary(backend, options);
  const { manifest } = resolved;

  const pkgStatuses: PackageVersionStatus[] = [];
  let installedVersion: string | null = null;

  if (resolved.source === 'managed') {
    for (const pkgName of manifest.upstream_check.packages) {
      const ver = readManagedPackageVersion(dataDir, backend, pkgName);
      pkgStatuses.push({
        name: pkgName,
        installed_version: ver,
        latest_version: null,
        update_available: false,
      });
    }
    installedVersion = pkgStatuses[0]?.installed_version ?? null;
  } else if (resolved.found) {
    const res = await runSubprocess(resolved.bin, ['--version'], {
      timeoutMs: 1500,
      env: buildModernCliEnv(env, options.pluginRoot),
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    installedVersion = extractSemver(combined) || (res.exitCode === 0 ? combined.trim().split(/\r?\n/)[0] || null : null);
    for (const pkgName of manifest.upstream_check.packages) {
      pkgStatuses.push({
        name: pkgName,
        installed_version: pkgName === manifest.package ? installedVersion : null,
        latest_version: null,
        update_available: false,
      });
    }
  } else {
    for (const pkgName of manifest.upstream_check.packages) {
      pkgStatuses.push({
        name: pkgName,
        installed_version: null,
        latest_version: null,
        update_available: false,
      });
    }
  }

  return {
    id: backend,
    display_name: manifest.display_name,
    found: resolved.found,
    source: resolved.source,
    bin: resolved.bin,
    installed_version: installedVersion,
    latest_version: null,
    update_available: false,
    packages: pkgStatuses,
    supported_protocols: manifest.supported_protocols,
    checked_at: null,
    release_url: manifest.upstream_check.github_repo
      ? `https://github.com/${manifest.upstream_check.github_repo}/releases`
      : null,
    error: null,
  };
}

export interface InstallBackendResult {
  ok: boolean;
  backend: BackendId;
  installed_version: string | null;
  bin: string;
  packages: PackageVersionStatus[];
  error?: string;
}

export async function installOrUpgradeBackend(
  backend: BackendId,
  options: {
    dataDir?: string;
    pluginRoot?: string;
    env?: NodeJS.ProcessEnv;
    onProgress?: (progress: RuntimeInstallProgress) => void;
    runCommand?: typeof runSubprocess;
  } = {},
): Promise<InstallBackendResult> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const manifest = loadBackendsManifest(pluginRoot).backends[backend];
  const targetDir = getBackendRuntimeDir(dataDir, backend);
  const runFn = options.runCommand || runSubprocess;

  const emit = (stage: RuntimeInstallProgress['stage'], message: string, pct: number, error?: string) => {
    options.onProgress?.({
      active: stage !== 'done' && stage !== 'error' && stage !== 'idle',
      backend,
      stage,
      message,
      pct,
      ...(error ? { error } : {}),
      updated_at: Date.now(),
    });
  };

  // No backup policy: delete existing managed directory before fresh upstream pull
  emit('cleaning', `Cleaning previous ${backend} runtime (no backup)...`, 15);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const resolvedNode = resolveModernNodeAndNpm(pluginRoot);
  if (!resolvedNode.npmCli) {
    const msg = 'Could not locate npm-cli.js alongside Node.js >= 20';
    emit('error', msg, 0, msg);
    return { ok: false, backend, installed_version: null, bin: '', packages: [], error: msg };
  }

  const tag = manifest.dist_tag || 'latest';
  const pkgSpecs = [manifest.package, ...(manifest.extra_packages || [])].map((pkg) => `${pkg}@${tag}`);
  const npmArgs = [
    resolvedNode.npmCli,
    'install',
    '--prefix',
    targetDir,
    ...manifest.npm_install_flags,
    ...pkgSpecs,
  ];

  emit('installing', `Pulling ${pkgSpecs.join(', ')} from upstream npm...`, 45);
  const childEnv: NodeJS.ProcessEnv = { ...env };
  if (resolvedNode.isElectron) childEnv.ELECTRON_RUN_AS_NODE = '1';
  else delete childEnv.ELECTRON_RUN_AS_NODE;

  const installRes = await runFn(resolvedNode.nodeBin, npmArgs, {
    cwd: targetDir,
    env: childEnv,
    timeoutMs: 180_000,
  });

  if (installRes.exitCode !== 0) {
    const errText = (installRes.stderr || installRes.stdout || `npm exited with code ${installRes.exitCode}`).trim();
    emit('error', `Upstream install failed for ${backend}`, 0, errText.slice(0, 400));
    return {
      ok: false,
      backend,
      installed_version: null,
      bin: '',
      packages: [],
      error: errText.slice(0, 400),
    };
  }

  emit('verifying', `Verifying ${backend} runtime...`, 85);

  if (backend === 'dsh') {
    const webAppPkg = join(targetDir, 'node_modules', '@deepseek-ai', 'dsh-web-app');
    if (existsSync(webAppPkg)) {
      rmSync(webAppPkg, { recursive: true, force: true });
    }
  }

  const binPath = resolveManagedBin(dataDir, backend, manifest);
  if (!binPath) {
    const msg = `Installed ${backend} packages, but executable ${manifest.bin_name} was not created.`;
    emit('error', msg, 0, msg);
    return { ok: false, backend, installed_version: null, bin: '', packages: [], error: msg };
  }

  const verRes = await runFn(binPath, ['--version'], {
    cwd: targetDir,
    env: buildModernCliEnv(env, pluginRoot),
    timeoutMs: 5000,
  });
  const mainVer = readManagedPackageVersion(dataDir, backend, manifest.package)
    || extractSemver(`${verRes.stdout}\n${verRes.stderr}`);

  const packages: PackageVersionStatus[] = manifest.upstream_check.packages.map((pkgName) => ({
    name: pkgName,
    installed_version: readManagedPackageVersion(dataDir, backend, pkgName),
    latest_version: readManagedPackageVersion(dataDir, backend, pkgName),
    update_available: false,
  }));

  emit('done', `${manifest.display_name} ${mainVer || ''} ready`.trim(), 100);
  return {
    ok: true,
    backend,
    installed_version: mainVer,
    bin: binPath,
    packages,
  };
}

export function removeManagedBackend(
  backend: BackendId,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const dataDir = options.dataDir || resolveDataDir(options.env);
  const targetDir = getBackendRuntimeDir(dataDir, backend);
  if (!existsSync(targetDir)) return false;
  rmSync(targetDir, { recursive: true, force: true });
  return true;
}

export function listManagedNodeModulesDirs(dataDir: string, backend: BackendId): string[] {
  const nm = join(getBackendRuntimeDir(dataDir, backend), 'node_modules');
  if (!existsSync(nm)) return [];
  return readdirSync(nm);
}
