import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readJsonSafe, withFileLock } from './fs-atomic.js';
import {
  getBackendRuntimeDir,
  getManifestFilePath,
  getRuntimesDir,
  getRuntimeUpdateCacheFilePath,
  resolveCodexHome,
  resolveDataDir,
  resolveHostCodexHome,
  resolvePluginRoot,
} from './paths.js';
import { decodeProcessOutput, runSubprocess } from './subprocess.js';
import type {
  BackendId,
  BackendManifestEntry,
  BackendsManifest,
  CodexLoginStatus,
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
      extra_packages: [],
      profile: 'headless',
      exclude_profiles: ['web', 'desktop'],
      npm_install_flags: ['--no-audit', '--no-fund'],
      dist_tag: 'latest',
      upstream_check: {
        kind: 'npm-dist-tags',
        packages: ['@deepseek-ai/dsh'],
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
  major: number;
}

const standardNodeCache = new Map<string, string | null>();
const modernNodeCache = new Map<string, ResolvedNodeAndNpm>();

export function resolveStandardNodeBin(pluginRoot?: string): string | null {
  const root = pluginRoot || resolvePluginRoot();
  const cacheKey = `${root}|${process.env.AGY_HUB_NODE_BIN || ''}`;
  if (standardNodeCache.has(cacheKey)) {
    const cached = standardNodeCache.get(cacheKey) ?? null;
    if (!cached || existsSync(cached)) return cached;
  }

  let resolved: string | null = null;
  const wrapperPath = join(root, 'bin', 'run-node.cjs');
  if (existsSync(wrapperPath)) {
    try {
      const mod = require(wrapperPath) as {
        findStandardNode?: (minMajor?: number) => { bin: string } | null;
      };
      const found = mod.findStandardNode?.(20);
      if (found?.bin) resolved = found.bin;
    } catch {
      // fall through
    }
  }
  if (!resolved) {
    const major = Number(process.versions.node?.split('.')[0] || 0);
    if (!process.versions.electron && major >= 20) {
      resolved = process.execPath;
    } else {
      resolved = findInPath(process.platform === 'win32' ? ['node.exe'] : ['node']) || null;
    }
  }
  standardNodeCache.set(cacheKey, resolved);
  return resolved;
}

export function resolveModernNodeAndNpm(pluginRoot?: string, dataDir?: string): ResolvedNodeAndNpm {
  const root = pluginRoot || resolvePluginRoot();
  const resolvedData = dataDir || resolveDataDir();
  const cacheKey = `${root}|${resolvedData}|${process.env.AGY_HUB_NODE_BIN || ''}`;
  const cached = modernNodeCache.get(cacheKey);
  if (cached && cached.nodeBin && existsSync(cached.nodeBin)) {
    return cached;
  }

  const cachedNpmCli = join(getRuntimesDir(resolvedData), '_npm', 'package', 'bin', 'npm-cli.js');
  const wrapperPath = join(root, 'bin', 'run-node.cjs');

  if (existsSync(wrapperPath)) {
    try {
      const mod = require(wrapperPath) as {
        findNode24?: () => { bin: string; major?: number; isElectron?: boolean };
        findNode20: () => { bin: string; major?: number; isElectron?: boolean };
        findNpmCli: (info: { bin: string }) => string | null;
      };
      const nodeInfo = typeof mod.findNode24 === 'function' ? mod.findNode24() : mod.findNode20();
      let npmCli = mod.findNpmCli(nodeInfo) || '';
      if (!npmCli && existsSync(cachedNpmCli)) {
        npmCli = cachedNpmCli;
      }
      if (!npmCli) {
        const pathNode = findInPath(process.platform === 'win32' ? ['node.exe'] : ['node']);
        if (pathNode) {
          npmCli = mod.findNpmCli({ bin: pathNode }) || '';
        }
      }
      const result: ResolvedNodeAndNpm = {
        nodeBin: nodeInfo.bin,
        npmCli,
        isElectron: Boolean(nodeInfo.isElectron),
        major: Number(nodeInfo.major || 24),
      };
      modernNodeCache.set(cacheKey, result);
      return result;
    } catch {
      // fall through
    }
  }

  const binDir = dirname(process.execPath);
  const candidates = [
    join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    cachedNpmCli,
  ];
  const npmCli = candidates.find((c) => existsSync(c)) || '';
  const fallback: ResolvedNodeAndNpm = {
    nodeBin: process.execPath,
    npmCli,
    isElectron: Boolean(process.versions.electron),
    major: Number(process.versions.node?.split('.')[0] || 20),
  };
  modernNodeCache.set(cacheKey, fallback);
  return fallback;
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
  if (resolved.isElectron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

export function resolveRegistryCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const list: string[] = [];
  const add = (url: string) => {
    const cleaned = String(url || '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cleaned) && !list.includes(cleaned)) {
      list.push(cleaned);
    }
  };
  const envReg = env.npm_config_registry || env.NPM_CONFIG_REGISTRY || '';
  if (envReg) add(envReg);
  const npmrcPath = env.NPM_CONFIG_USERCONFIG || join(homedir(), '.npmrc');
  try {
    if (existsSync(npmrcPath)) {
      const m = /^\s*registry\s*=\s*(.+)$/m.exec(readFileSync(npmrcPath, 'utf8'));
      if (m && m[1]) add(m[1]);
    }
  } catch {
    // ignore
  }
  add('https://registry.npmjs.org');
  add('https://registry.npmmirror.com');
  return list;
}

function parsePaxHeaders(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(' ', pos);
    const nl = text.indexOf('\n', pos);
    if (sp < 0 || nl < 0) break;
    const eq = text.indexOf('=', sp + 1);
    if (eq > sp && eq < nl) {
      out[text.slice(sp + 1, eq)] = text.slice(eq + 1, nl);
    }
    pos = nl + 1;
  }
  return out;
}

export function extractTarGzToDir(tgzBuf: Buffer, outDir: string): void {
  const tarBuf = gunzipSync(tgzBuf);
  const absOut = resolve(outDir);
  const prefix = absOut.endsWith(sep) ? absOut : absOut + sep;
  mkdirSync(absOut, { recursive: true });
  let offset = 0;
  let paxPath = '';
  let gnuLongName = '';

  while (offset < tarBuf.length) {
    if (offset + 512 > tarBuf.length) throw new Error(`Truncated tar header at offset ${offset}`);
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeOct = header.subarray(124, 136).toString('latin1').replace(/^ +|[\0 ]+$/g, '');
    const size = Number.parseInt(sizeOct || '0', 8);
    if (!/^[0-7]*$/.test(sizeOct) || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid tar entry size at header offset ${offset - 512}`);
    }
    const typeFlag = String.fromCharCode(header[156] || 48);
    const modeOct = header.subarray(100, 108).toString('utf8').replace(/\0.*$/, '').trim();
    const mode = modeOct ? parseInt(modeOct, 8) : 0o644;

    const dataEnd = offset + size;
    const nextOffset = offset + Math.ceil(size / 512) * 512;
    if (dataEnd > tarBuf.length) throw new Error(`Truncated tar entry data at offset ${offset} (size ${size})`);
    if (nextOffset > tarBuf.length) throw new Error(`Truncated tar entry padding at offset ${dataEnd}`);
    const payload = tarBuf.subarray(offset, dataEnd);
    offset = nextOffset;

    if (typeFlag === 'x') {
      const pax = parsePaxHeaders(payload);
      if (pax.path) paxPath = pax.path;
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }

    const combinedName = paxPath || gnuLongName || (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = '';
    gnuLongName = '';

    const normalized = combinedName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.split('/').some((seg) => seg === '..')) continue;
    const dest = resolve(absOut, normalized);
    if (dest !== absOut && !dest.startsWith(prefix)) continue;

    if (typeFlag === '5' || normalized.endsWith('/')) {
      mkdirSync(dest, { recursive: true });
    } else if (typeFlag === '0' || typeFlag === '\0') {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, payload);
      if (process.platform !== 'win32' && (mode & 0o111)) {
        try { chmodSync(dest, 0o755); } catch { /* ignore */ }
      }
    }
  }
}

async function fetchWithProgress(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  onBytes?: (loaded: number, total: number | null) => void,
): Promise<Buffer> {
  const resp = await fetchFn(url, {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} from ${url}`);
  }
  const lenHdr = resp.headers.get('content-length');
  const total = lenHdr ? Number(lenHdr) : null;
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    return Buffer.from(ab);
  }
  const chunks: Buffer[] = [];
  let loaded = 0;
  const reader = resp.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      const buf = Buffer.from(value);
      chunks.push(buf);
      loaded += buf.length;
      onBytes?.(loaded, total && Number.isFinite(total) ? total : null);
    }
  }
  return Buffer.concat(chunks);
}

async function ensureNpmCli(
  dataDir: string,
  registries: string[],
  fetchFn: typeof fetch,
  onStage?: (msg: string, pct: number) => void,
): Promise<string> {
  const npmRoot = join(getRuntimesDir(dataDir), '_npm');
  const cachedCli = join(npmRoot, 'package', 'bin', 'npm-cli.js');
  if (existsSync(cachedCli)) return cachedCli;

  mkdirSync(getRuntimesDir(dataDir), { recursive: true });
  let lastErr = '';
  for (const reg of registries) {
    const stagingNpm = join(getRuntimesDir(dataDir), `.staging-npm-${Date.now()}-${randomBytes(3).toString('hex')}`);
    try {
      onStage?.('Preparing built-in package installer...', 18);
      const metaResp = await fetchFn(`${reg}/npm/latest`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!metaResp.ok) throw new Error(`HTTP ${metaResp.status}`);
      const meta = (await metaResp.json()) as { dist?: { tarball?: string } };
      const tarballUrl = meta.dist?.tarball;
      if (!tarballUrl) throw new Error('Missing npm tarball URL');

      const tgz = await fetchWithProgress(tarballUrl, fetchFn, 60_000, (loaded, total) => {
        if (total && total > 0) {
          const frac = Math.min(1, loaded / total);
          onStage?.(`Downloading installer (${Math.round(frac * 100)}%)...`, Math.round(20 + frac * 14));
        }
      });
      extractTarGzToDir(tgz, stagingNpm);
      const stagedCli = join(stagingNpm, 'package', 'bin', 'npm-cli.js');
      if (!existsSync(stagedCli)) throw new Error('npm-cli.js missing in extracted tarball');
      rmSync(npmRoot, { recursive: true, force: true });
      renameSync(stagingNpm, npmRoot);
      return cachedCli;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      rmSync(stagingNpm, { recursive: true, force: true });
    }
  }
  throw new Error(`Could not prepare built-in package installer: ${lastErr || 'unknown error'}`);
}

export function hasHostCodexLogin(): boolean {
  const hostHome = resolveHostCodexHome();
  return existsSync(join(hostHome, 'auth.json'));
}

export function importHostCodexLogin(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; imported_files: string[]; target_home: string; error?: string } {
  const hostHome = resolveHostCodexHome();
  const targetHome = resolveCodexHome(env, dataDir);
  const authSrc = join(hostHome, 'auth.json');
  if (!existsSync(authSrc)) {
    return {
      ok: false,
      imported_files: [],
      target_home: targetHome,
      error: 'Host Codex login credentials were not found.',
    };
  }
  mkdirSync(targetHome, { recursive: true });
  const imported: string[] = [];
  for (const name of ['auth.json', 'models_cache.json']) {
    const src = join(hostHome, name);
    if (!existsSync(src)) continue;
    const dst = join(targetHome, name);
    copyFileSync(src, dst);
    if (process.platform !== 'win32') {
      try { chmodSync(dst, 0o600); } catch { /* ignore */ }
    }
    imported.push(name);
  }
  return { ok: true, imported_files: imported, target_home: targetHome };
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

function resolveBinInDir(runtimeDir: string, entry: BackendManifestEntry): string {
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

export function resolveManagedEntryScriptInDir(
  runtimeDir: string,
  entry: BackendManifestEntry,
): string {
  const pkgDir = join(runtimeDir, 'node_modules', ...entry.package.split('/'));
  const pkg = readJsonSafe<{ bin?: string | Record<string, string> }>(join(pkgDir, 'package.json'));
  if (!pkg?.bin) return '';
  const rel = typeof pkg.bin === 'string'
    ? pkg.bin
    : (pkg.bin[entry.bin_name] || Object.values(pkg.bin)[0] || '');
  if (!rel) return '';
  const candidate = resolve(pkgDir, rel);
  return existsSync(candidate) ? candidate : '';
}

function resolveCodexNativeBinary(
  runtimeDir: string,
  binPath?: string,
): { exe: string; pkgRoot: string } | null {
  if (process.platform !== 'win32') return null;
  const archInfo = process.arch === 'arm64'
    ? { triple: 'aarch64-pc-windows-msvc', pkgShort: 'codex-win32-arm64' }
    : { triple: 'x86_64-pc-windows-msvc', pkgShort: 'codex-win32-x64' };

  const nodeModulesRoots: string[] = [];
  const pushNmRoot = (dir: string) => {
    if (!dir) return;
    const norm = resolve(dir);
    if (!nodeModulesRoots.includes(norm)) nodeModulesRoots.push(norm);
  };
  if (runtimeDir) pushNmRoot(join(runtimeDir, 'node_modules'));
  if (binPath) {
    const resolvedBin = resolve(binPath);
    const binNorm = resolvedBin.replaceAll('\\', '/');
    const nmIdx = binNorm.lastIndexOf('/node_modules/');
    if (nmIdx >= 0) {
      pushNmRoot(resolvedBin.slice(0, nmIdx + '/node_modules'.length));
    } else {
      pushNmRoot(join(dirname(resolvedBin), 'node_modules'));
    }
  }

  for (const nm of nodeModulesRoots) {
    const pkgRoot = join(nm, '@openai', 'codex');
    const candidates = [
      join(nm, '@openai', archInfo.pkgShort, 'vendor', archInfo.triple, 'bin', 'codex.exe'),
      join(pkgRoot, 'node_modules', '@openai', archInfo.pkgShort, 'vendor', archInfo.triple, 'bin', 'codex.exe'),
      join(pkgRoot, 'vendor', archInfo.triple, 'bin', 'codex.exe'),
    ];
    for (const exe of candidates) {
      if (existsSync(exe)) {
        return { exe, pkgRoot };
      }
    }
  }
  return null;
}

export function buildBackendSpawnSpec(
  binPath: string,
  args: string[],
  options: {
    backend: BackendId;
    source: RuntimeSource;
    dataDir?: string;
    runtimeDir?: string;
    pluginRoot?: string;
    env?: NodeJS.ProcessEnv;
  },
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const env = buildModernCliEnv(options.env || process.env, options.pluginRoot);
  const dataDir = options.dataDir || resolveDataDir(env);
  const runtimeDir = options.source === 'managed'
    ? options.runtimeDir || getBackendRuntimeDir(dataDir, options.backend)
    : '';

  // Bypass @openai/codex/bin/codex.js on Windows because its child spawn() lacks windowsHide: true
  if (process.platform === 'win32' && options.backend === 'codex') {
    const native = resolveCodexNativeBinary(runtimeDir, binPath);
    if (native) {
      return {
        command: native.exe,
        args,
        env: {
          ...env,
          ...(existsSync(native.pkgRoot) ? { CODEX_MANAGED_PACKAGE_ROOT: native.pkgRoot } : {}),
          CODEX_MANAGED_BY_NPM: '1',
        },
      };
    }
  }

  if (options.source === 'managed') {
    const manifest = loadBackendsManifest(options.pluginRoot).backends[options.backend];
    const script = resolveManagedEntryScriptInDir(runtimeDir, manifest);
    if (script && /\.(mjs|cjs|js)$/i.test(script)) {
      if (options.backend === 'dsh') {
        const standardNode = resolveStandardNodeBin(options.pluginRoot);
        if (standardNode) {
          const dshEnv: NodeJS.ProcessEnv = { ...env };
          delete dshEnv.ELECTRON_RUN_AS_NODE;
          const nodeDir = dirname(standardNode);
          const curPath = dshEnv.PATH || dshEnv.Path || '';
          const nextPath = curPath ? `${nodeDir}${delimiter}${curPath}` : nodeDir;
          dshEnv.PATH = nextPath;
          if (dshEnv.Path !== undefined) dshEnv.Path = nextPath;
          return {
            command: standardNode,
            args: [script, ...args],
            env: dshEnv,
          };
        }
      }
      const resolved = resolveModernNodeAndNpm(options.pluginRoot, dataDir);
      return {
        command: resolved.nodeBin,
        args: [script, ...args],
        env,
      };
    }
  }
  const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  return {
    command: isBatch ? (env.ComSpec || 'cmd.exe') : binPath,
    args: isBatch ? ['/d', '/c', binPath, ...args] : args,
    env,
  };
}

export function readPackageVersionInDir(
  runtimeDir: string,
  pkgName: string,
): string | null {
  const pkgJsonPath = join(runtimeDir, 'node_modules', ...pkgName.split('/'), 'package.json');
  const pkg = readJsonSafe<{ version?: string }>(pkgJsonPath);
  return pkg && typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
}

export function readManagedPackageVersion(
  dataDir: string,
  backend: BackendId,
  pkgName: string,
): string | null {
  return readPackageVersionInDir(getBackendRuntimeDir(dataDir, backend), pkgName);
}

function readCachedLatestVersion(dataDir: string, pkgName: string): string | null {
  const cache = readJsonSafe<{ packages?: Record<string, { latest?: unknown }> }>(
    getRuntimeUpdateCacheFilePath(dataDir),
  );
  const latest = cache?.packages?.[pkgName]?.latest;
  return typeof latest === 'string' && parseSemver(latest) ? latest.trim() : null;
}

function runtimeBackups(runtimesDir: string, backend: BackendId): string[] {
  const prefix = `.old-${backend}-`;
  return readdirSync(runtimesDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(prefix))
    .map(entry => join(runtimesDir, entry.name));
}

function withRuntimeLock<T>(dataDir: string, backend: BackendId, operation: (targetDir: string) => T): T {
  const runtimesDir = getRuntimesDir(dataDir);
  const targetDir = getBackendRuntimeDir(dataDir, backend);
  return withFileLock(join(runtimesDir, `${backend}.lock`), () => {
    // A publisher can exit between moving the old runtime and publishing its replacement.
    if (!existsSync(targetDir)) {
      const backup = runtimeBackups(runtimesDir, backend).sort().at(-1);
      if (backup) renameSync(backup, targetDir);
    }
    return operation(targetDir);
  });
}

export function resolveBackendBinary(
  backend: BackendId,
  options: { dataDir?: string; pluginRoot?: string; env?: NodeJS.ProcessEnv } = {},
): {
  found: boolean;
  source: RuntimeSource;
  bin: string;
  entry_script?: string;
  manifest: BackendManifestEntry;
} {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const manifest = loadBackendsManifest(options.pluginRoot).backends[backend];

  const envBin = resolveEnvOverrideBin(backend, env);
  if (envBin) {
    return { found: true, source: 'env', bin: envBin, manifest };
  }

  const findManaged = (managedDir: string) => {
    const managedBin = resolveBinInDir(managedDir, manifest);
    const entryScript = resolveManagedEntryScriptInDir(managedDir, manifest);
    if (!managedBin && !entryScript) return;
    return {
      found: true,
      source: 'managed' as const,
      bin: managedBin || entryScript,
      ...(entryScript ? { entry_script: entryScript } : {}),
      manifest,
    };
  };
  const managed = findManaged(getBackendRuntimeDir(dataDir, backend))
    ?? (existsSync(getRuntimesDir(dataDir)) && withRuntimeLock(dataDir, backend, findManaged));
  if (managed) return managed;

  const hostNames = process.platform === 'win32'
    ? [`${manifest.bin_name}.exe`, `${manifest.bin_name}.cmd`, `${manifest.bin_name}.bat`]
    : [manifest.bin_name];
  const hostBin = findInPath(hostNames, env);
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
    const spec = buildBackendSpawnSpec(resolved.bin, ['--version'], {
      backend,
      source: resolved.source,
      dataDir,
      pluginRoot: options.pluginRoot,
      env,
    });
    const res = await runSubprocess(spec.command, spec.args, {
      timeoutMs: 1500,
      env: spec.env,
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
    ...(resolved.entry_script ? { entry_script: resolved.entry_script } : {}),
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

function safeRmDir(targetPath: string): void {
  try {
    rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Ignore transient Windows Defender / handle release locks on temp staging dirs
  }
}

function swapRuntime(stagingDir: string, targetDir: string, backend: BackendId): void {
  const backup = join(dirname(targetDir), `.old-${backend}-${Date.now()}-${randomBytes(2).toString('hex')}`);
  const hadOld = existsSync(targetDir);
  if (hadOld) renameSync(targetDir, backup);
  try {
    renameSync(stagingDir, targetDir);
  } catch (err) {
    if (hadOld) renameSync(backup, targetDir);
    throw err;
  }
  if (hadOld) safeRmDir(backup);
}

async function pickFastestRegistryOrder(
  registries: string[],
  fetchFn: typeof fetch,
): Promise<string[]> {
  if (registries.length <= 1) return registries;
  const timed = await Promise.all(
    registries.map(async (reg, idx) => {
      const started = performance.now();
      try {
        const resp = await fetchFn(`${reg}/-/ping`, {
          method: 'GET',
          signal: AbortSignal.timeout(2500),
        });
        if (!resp.ok) return { reg, idx, ms: 90_000 + idx };
        return { reg, idx, ms: performance.now() - started };
      } catch {
        return { reg, idx, ms: 95_000 + idx };
      }
    }),
  );
  timed.sort((a, b) => a.ms - b.ms);
  return timed.map((item) => item.reg);
}

function runNpmInstallStreaming(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    onFetchProgress: (fetchedCount: number) => void;
  },
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let fetchedCount = 0;
    let settled = false;
    const finish = (exitCode: number | null, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = decodeProcessOutput(Buffer.concat(outChunks));
      const stderr = decodeProcessOutput(Buffer.concat(errChunks)) + (extraErr ? `\n${extraErr}` : '');
      resolvePromise({ exitCode, stdout, stderr: stderr.trim() });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(124, `npm install timed out after ${Math.round(options.timeoutMs / 1000)}s`);
    }, options.timeoutMs);

    const inspectChunk = (buf: Buffer) => {
      const text = decodeProcessOutput(buf);
      const matches = text.match(/npm http fetch/gi);
      if (matches && matches.length > 0) {
        fetchedCount += matches.length;
        options.onFetchProgress(fetchedCount);
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      outChunks.push(chunk);
      inspectChunk(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      errChunks.push(chunk);
      inspectChunk(chunk);
    });
    child.on('error', (err) => {
      finish(1, err.message);
    });
    child.on('exit', (code) => {
      finish(code);
    });
  });
}

export async function installOrUpgradeBackend(
  backend: BackendId,
  options: {
    dataDir?: string;
    pluginRoot?: string;
    env?: NodeJS.ProcessEnv;
    onProgress?: (progress: RuntimeInstallProgress) => void;
    runCommand?: typeof runSubprocess;
    fetchFn?: typeof fetch;
    targetVersion?: string | null;
    registries?: string[];
  } = {},
): Promise<InstallBackendResult> {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const manifest = loadBackendsManifest(pluginRoot).backends[backend];
  const runtimesDir = getRuntimesDir(dataDir);
  const runFn = options.runCommand || runSubprocess;
  const fetchFn = options.fetchFn || fetch;

  let maxPct = 0;
  const emit = (stage: RuntimeInstallProgress['stage'], message: string, pct: number, error?: string) => {
    const nextPct = stage !== 'error' && stage !== 'idle'
      ? (maxPct = Math.max(maxPct, Math.min(100, Math.round(pct))))
      : pct;
    options.onProgress?.({
      active: stage !== 'done' && stage !== 'error' && stage !== 'idle',
      backend,
      stage,
      message,
      pct: nextPct,
      ...(error ? { error } : {}),
      updated_at: Date.now(),
    });
  };

  mkdirSync(runtimesDir, { recursive: true });
  const stagingDir = join(runtimesDir, `.staging-${backend}-${Date.now()}-${randomBytes(3).toString('hex')}`);

  try {
    emit('cleaning', `Preparing staged update for ${backend}...`, 12);
    mkdirSync(stagingDir, { recursive: true });

    const rawRegistries = resolveRegistryCandidates(env);
    const registries = options.registries?.length
      ? [...options.registries]
      : (options.runCommand
        ? rawRegistries.slice(0, 1)
        : await pickFastestRegistryOrder(rawRegistries, fetchFn));
    const minTargetVersion = options.targetVersion !== undefined
      ? (options.targetVersion || null)
      : readCachedLatestVersion(dataDir, manifest.package);
    const resolvedNode = resolveModernNodeAndNpm(pluginRoot, dataDir);
    let npmCli = resolvedNode.npmCli;
    if (!npmCli) {
      if (options.runCommand) {
        npmCli = 'npm-cli.js';
      } else {
        npmCli = await ensureNpmCli(dataDir, registries, fetchFn, (msg, pct) => {
          emit('installing', msg, pct);
        });
      }
    }

    const tag = manifest.dist_tag || 'latest';
    const pkgSpecs = [manifest.package, ...(manifest.extra_packages || [])].map((pkg) => `${pkg}@${tag}`);
    const childEnv: NodeJS.ProcessEnv = { ...env };
    if (resolvedNode.isElectron) childEnv.ELECTRON_RUN_AS_NODE = '1';
    else delete childEnv.ELECTRON_RUN_AS_NODE;

    let installedOk = false;
    let lastErr = '';

    for (let i = 0; i < registries.length; i += 1) {
      const reg = registries[i];
      let currentPct = Math.max(maxPct, Math.min(45, 36 + i * 5));
      emit('installing', `Downloading ${pkgSpecs.join(', ')}...`, currentPct);
      const npmArgs = [
        npmCli,
        'install',
        '--prefix',
        stagingDir,
        '--registry',
        reg,
        '--prefer-online',
        '--loglevel=http',
        '--fetch-retries=2',
        '--fetch-retry-mintimeout=2000',
        '--fetch-retry-maxtimeout=10000',
        ...manifest.npm_install_flags,
        ...pkgSpecs,
      ];
      const tickTimer = setInterval(() => {
        if (currentPct < 79) {
          currentPct = Math.max(maxPct, Math.min(79, currentPct + 2));
          emit('installing', `Downloading ${pkgSpecs.join(', ')}...`, currentPct);
        }
      }, 1200);
      tickTimer.unref?.();
      let installRes: { exitCode: number | null; stdout: string; stderr: string };
      try {
        installRes = options.runCommand
          ? await runFn(resolvedNode.nodeBin, npmArgs, {
              cwd: stagingDir,
              env: childEnv,
              timeoutMs: 420_000,
            })
          : await runNpmInstallStreaming(resolvedNode.nodeBin, npmArgs, {
              cwd: stagingDir,
              env: childEnv,
              timeoutMs: 420_000,
              onFetchProgress: (count) => {
                const mapped = Math.min(78, 38 + Math.round(Math.min(1, count / (backend === 'dsh' ? 90 : 12)) * 40));
                if (mapped > currentPct) {
                  currentPct = mapped;
                  emit('installing', `Downloading ${pkgSpecs.join(', ')}...`, currentPct);
                }
              },
            });
      } finally {
        clearInterval(tickTimer);
      }
      if (installRes.exitCode === 0) {
        const stagedVer = readPackageVersionInDir(stagingDir, manifest.package);
        const cmp = minTargetVersion && stagedVer ? compareSemver(stagedVer, minTargetVersion) : null;
        if (cmp !== null && cmp < 0) {
          lastErr = `Registry ${reg} served ${manifest.package}@${stagedVer}, expected >= ${minTargetVersion}`;
        } else {
          installedOk = true;
          break;
        }
      } else {
        lastErr = (installRes.stderr || installRes.stdout || `npm exited with code ${installRes.exitCode}`).trim();
      }
      safeRmDir(join(stagingDir, 'node_modules'));
      safeRmDir(join(stagingDir, 'package.json'));
      safeRmDir(join(stagingDir, 'package-lock.json'));
    }

    if (!installedOk) {
      const errMsg = lastErr.slice(0, 400) || `Upstream install failed for ${backend}`;
      emit('error', `Upstream install failed for ${backend}`, 0, errMsg);
      return { ok: false, backend, installed_version: null, bin: '', packages: [], error: errMsg };
    }

    emit('verifying', `Verifying ${backend} runtime...`, 82);

    if (backend === 'dsh') {
      const webAppPkg = join(stagingDir, 'node_modules', '@deepseek-ai', 'dsh-web-app');
      if (existsSync(webAppPkg)) {
        safeRmDir(webAppPkg);
      }
    }

    const stagedBin = resolveBinInDir(stagingDir, manifest);
    const stagedScript = resolveManagedEntryScriptInDir(stagingDir, manifest);
    if (!stagedBin && !stagedScript) {
      const msg = `Installed ${backend} packages, but executable ${manifest.bin_name} was not created.`;
      emit('error', msg, 0, msg);
      return { ok: false, backend, installed_version: null, bin: '', packages: [], error: msg };
    }

    const verExec = buildBackendSpawnSpec(stagedBin || stagedScript, ['--version'], {
      backend, source: 'managed', dataDir, pluginRoot, env, runtimeDir: stagingDir,
    });
    const verRes = await runFn(verExec.command, verExec.args, {
      cwd: stagingDir,
      env: verExec.env,
      timeoutMs: 5000,
    });
    if (verRes.exitCode !== 0 || verRes.timedOut) {
      const msg = (verRes.stderr || verRes.stdout || `Verification failed for ${backend}`).trim().slice(0, 400);
      emit('error', msg, 0, msg);
      return { ok: false, backend, installed_version: null, bin: '', packages: [], error: msg };
    }

    const stagedVersion = readPackageVersionInDir(stagingDir, manifest.package)
      || extractSemver(`${verRes.stdout}\n${verRes.stderr}`);
    emit('verifying', `Switching ${backend} runtime atomically...`, 94);
    const published = withRuntimeLock(dataDir, backend, targetDir => {
      const currentVersion = readPackageVersionInDir(targetDir, manifest.package);
      if (compareSemver(currentVersion, stagedVersion) !== 1) {
        swapRuntime(stagingDir, targetDir, backend);
      }
      const packages = manifest.upstream_check.packages.map(name => {
        const version = readPackageVersionInDir(targetDir, name);
        return { name, installed_version: version, latest_version: version, update_available: false };
      });
      return {
        ok: true, backend, packages,
        installed_version: readPackageVersionInDir(targetDir, manifest.package) || stagedVersion,
        bin: resolveBinInDir(targetDir, manifest) || resolveManagedEntryScriptInDir(targetDir, manifest),
      };
    });
    emit('done', `${manifest.display_name} ${published.installed_version || ''} ready`.trim(), 100);
    return published;
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
    emit('error', msg, 0, msg);
    return { ok: false, backend, installed_version: null, bin: '', packages: [], error: msg };
  } finally {
    safeRmDir(stagingDir);
  }
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

export function startCodexLoginProcess(options: {
  mode: 'browser' | 'device' | 'api_key';
  apiKey?: string;
  codexHomeOverride?: string;
  dataDir?: string;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
  onUpdate: (status: CodexLoginStatus) => void;
  onComplete?: () => void;
}): { cancel: () => void } {
  const env = options.env || process.env;
  const dataDir = options.dataDir || resolveDataDir(env);
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const codexHome = options.codexHomeOverride || resolveCodexHome(env, dataDir);
  try {
    mkdirSync(codexHome, { recursive: true });
  } catch { /* ignore */ }

  const resolved = resolveBackendBinary('codex', { dataDir, pluginRoot, env });
  if (!resolved.found) {
    options.onUpdate({
      active: false,
      mode: options.mode,
      status: 'error',
      url: '',
      code: '',
      message: 'Codex CLI is not installed yet.',
      error: 'Codex CLI is not installed yet.',
      updated_at: Date.now(),
    });
    return { cancel: () => {} };
  }

  const args = options.mode === 'device'
    ? ['login', '--device-auth']
    : options.mode === 'api_key'
      ? ['login', '--with-api-key']
      : ['login'];
  const spec = buildBackendSpawnSpec(resolved.bin, args, {
    backend: 'codex',
    source: resolved.source,
    dataDir,
    pluginRoot,
    env: { ...env, CODEX_HOME: codexHome },
  });

  const child = spawn(spec.command, spec.args, {
    env: spec.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  if (options.mode === 'api_key') {
    child.stdin?.write(`${String(options.apiKey || '').trim()}\n`);
    child.stdin?.end();
  }

  let settled = false;
  let foundUrl = '';
  let foundCode = '';
  let lastLine = '';
  let rawText = '';

  const emitState = (status: CodexLoginStatus['status'], message: string, error?: string) => {
    options.onUpdate({
      active: status === 'pending',
      mode: options.mode,
      status,
      url: foundUrl,
      code: foundCode,
      message,
      ...(error ? { error } : {}),
      updated_at: Date.now(),
    });
  };

  emitState('pending', options.mode === 'device' ? 'Requesting device code…' : 'Waiting for Codex sign-in…');

  const inspectOutput = (chunk: Buffer) => {
    const clean = stripAnsi(decodeProcessOutput(chunk));
    if (!clean) return;
    rawText += clean;
    const urlMatch = rawText.match(/https:\/\/[^\s"'<>]+/i);
    if (urlMatch && urlMatch[0]) {
      foundUrl = urlMatch[0].replace(/[),.]+$/, '');
    }
    const codeMatch = rawText.match(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/);
    if (codeMatch && codeMatch[1]) {
      foundCode = codeMatch[1];
    }
    const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 0) {
      lastLine = lines[lines.length - 1];
    }
    if (!settled) {
      emitState('pending', foundCode ? `Code: ${foundCode}` : (lastLine || 'Waiting for Codex sign-in…'));
    }
  };

  child.stdout?.on('data', inspectOutput);
  child.stderr?.on('data', inspectOutput);

  const timeoutTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    try { child.kill(); } catch { /* ignore */ }
    emitState('error', 'Codex sign-in timed out.', 'Codex sign-in timed out after 5 minutes.');
  }, 5 * 60_000);
  timeoutTimer.unref?.();

  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    emitState('error', err.message, err.message);
  });

  child.on('exit', (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutTimer);
    if (code === 0) {
      emitState('done', 'Signed in to Codex');
      options.onComplete?.();
    } else {
      const errMsg = (lastLine || `Codex login exited with code ${code ?? 1}`).slice(0, 300);
      emitState('error', errMsg, errMsg);
    }
  });

  return {
    cancel: () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      try { child.kill(); } catch { /* ignore */ }
      emitState('idle', '');
    },
  };
}

export function removeManagedBackend(
  backend: BackendId,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const dataDir = options.dataDir || resolveDataDir(options.env);
  return withRuntimeLock(dataDir, backend, targetDir => {
    if (!existsSync(targetDir)) return false;
    for (const backup of runtimeBackups(dirname(targetDir), backend)) {
      rmSync(backup, { recursive: true, force: true });
    }
    rmSync(targetDir, { recursive: true, force: true });
    return true;
  });
}

export function listManagedNodeModulesDirs(dataDir: string, backend: BackendId): string[] {
  const nm = join(getBackendRuntimeDir(dataDir, backend), 'node_modules');
  if (!existsSync(nm)) return [];
  return readdirSync(nm);
}
