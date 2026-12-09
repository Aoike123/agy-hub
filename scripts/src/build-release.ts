#!/usr/bin/env node
/**
 * Builds the pure Node.js direct-install release ZIP for Agy Hub (agy-hub)
 * using only built-in Node.js modules (zero external runtime dependencies, zero bundled CLIs).
 *
 * Outputs:
 *   <outDir>/agy-hub.zip
 *   <outDir>/agy-hub-v<version>.zip
 *   <outDir>/SHA256SUMS.txt
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const DEFAULT_DIST = join(ROOT, 'release');

export const TOP_DIR = 'agy-hub';

export const RUNTIME_FILES: readonly string[] = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'backends.manifest.json',
  'package.json',
  'README.md',
  'LICENSE',
  'docs/README_EN.md',
  'bin/run-node.cjs',
  'scripts/sync-plugin.ps1',
  'scripts/install.ps1',
  'scripts/install.sh',
  'sidecars/agy-hub/sidecar.json',
  'sidecars/agy-hub/package.json',
  'sidecars/agy-hub/web/index.html',
  'sidecars/agy-hub/web/styles.css',
];

const IGNORED_DIRS = new Set([
  '__pycache__',
  '.pytest_cache',
  '.venv',
  '.git',
  '.data',
  'node_modules',
  'runtimes',
  'release',
]);

const REQUIRED_SENTINELS = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'backends.manifest.json',
  'package.json',
  'bin/run-node.cjs',
  'dist/mcp/server.mjs',
  'dist/mcp/worker.mjs',
  'dist/cli.mjs',
  'dist/hooks/guard-paths.mjs',
  'sidecars/agy-hub/sidecar.json',
  'sidecars/agy-hub/package.json',
  'sidecars/agy-hub/dist/main.mjs',
  'sidecars/agy-hub/dist/web/app.js',
  'sidecars/agy-hub/web/index.html',
  'sidecars/agy-hub/web/styles.css',
];

export interface ZipEntryInput {
  name: string;
  data: Buffer | string;
  mtime?: Date;
  mode?: number;
}

export interface BuildReleaseOptions {
  rootDir?: string;
  outDir?: string;
  build?: boolean;
}

export interface BuildReleaseResult {
  version: string;
  size: number;
  hash: string;
  genericPath: string;
  versionedPath: string;
  sumsPath: string;
  files: number;
  fileList: string[];
}

function collectFiles(rootDir: string, relDir: string, exts: readonly string[]): string[] {
  const absDir = join(rootDir, relDir);
  if (!existsSync(absDir)) return [];
  const results: string[] = [];
  const walk = (absCur: string, relCur: string): void => {
    const entries = readdirSync(absCur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        walk(join(absCur, ent.name), posix.join(relCur, ent.name));
      } else if (ent.isFile()) {
        if (exts.some((ext) => ent.name.endsWith(ext))) {
          results.push(posix.join(relCur, ent.name));
        }
      }
    }
  };
  walk(absDir, relDir.replace(/\\/g, '/'));
  return results.sort();
}

export function collectRuntimeFiles(rootDir: string = ROOT): string[] {
  const files: string[] = [];
  for (const rel of RUNTIME_FILES) {
    if (existsSync(join(rootDir, rel))) {
      files.push(rel);
    }
  }
  files.push(...collectFiles(rootDir, 'assets', ['.png', '.svg', '.webp', '.ico']));
  files.push(...collectFiles(rootDir, 'rules', ['.md']));
  files.push(...collectFiles(rootDir, 'skills', ['.md']));
  files.push(...collectFiles(rootDir, 'dist', ['.js', '.mjs']));
  files.push(...collectFiles(rootDir, 'scripts/dist', ['.mjs']));
  files.push(...collectFiles(rootDir, 'sidecars/agy-hub/dist', ['.js', '.mjs']));
  files.push(...collectFiles(rootDir, 'sidecars/agy-hub/web', ['.html', '.css', '.svg']));
  return Array.from(new Set(files)).sort();
}

export function validateReleaseSource(rootDir: string = ROOT): { version: string } {
  for (const rel of REQUIRED_SENTINELS) {
    const abs = join(rootDir, rel);
    if (!existsSync(abs) || statSync(abs).size === 0) {
      throw new Error(`Missing or empty required runtime file: ${rel}`);
    }
  }

  const pluginJson = JSON.parse(readFileSync(join(rootDir, 'plugin.json'), 'utf8')) as {
    name?: unknown;
    version?: unknown;
  };
  if (pluginJson.name !== 'agy-hub') {
    throw new Error(`Invalid plugin.json name: expected "agy-hub", got ${String(pluginJson.name)}`);
  }
  const version = String(pluginJson.version || '').replace(/^v/, '').trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid plugin.json semver version: "${String(pluginJson.version)}"`);
  }

  const rootPkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, unknown>;
  };
  if (Object.keys(rootPkg.dependencies || {}).length > 0) {
    throw new Error('Invalid package.json: runtime dependencies must be empty');
  }

  const sidecarJson = JSON.parse(
    readFileSync(join(rootDir, 'sidecars', 'agy-hub', 'sidecar.json'), 'utf8'),
  ) as { command?: unknown; args?: unknown };
  if (
    sidecarJson.command !== 'node' ||
    !Array.isArray(sidecarJson.args) ||
    !sidecarJson.args.includes('dist/main.mjs')
  ) {
    throw new Error('Invalid sidecars/agy-hub/sidecar.json: must run node dist/main.mjs');
  }

  const sidecarPkg = JSON.parse(
    readFileSync(join(rootDir, 'sidecars', 'agy-hub', 'package.json'), 'utf8'),
  ) as { dependencies?: Record<string, unknown> };
  if (Object.keys(sidecarPkg.dependencies || {}).length > 0) {
    throw new Error('Invalid sidecars/agy-hub/package.json: runtime dependencies must be empty');
  }

  const hooksJson = JSON.parse(readFileSync(join(rootDir, 'hooks.json'), 'utf8')) as {
    'agy-hub-path-guard'?: { enabled?: unknown };
  };
  if (hooksJson['agy-hub-path-guard']?.enabled !== false) {
    throw new Error('Refusing release build: hooks.json agy-hub-path-guard.enabled must be false');
  }

  const customAgents = collectFiles(rootDir, 'agents', ['.md']);
  if (customAgents.length > 0) {
    throw new Error(
      `Refusing release build: custom plugin agent(s) are not permitted in agy-hub (${customAgents.join(', ')}). Remove agents/*.md before packaging.`,
    );
  }

  const collected = collectRuntimeFiles(rootDir);
  const forbidden = collected.filter((f) => f.endsWith('.py') || /(^|\/)(node_modules|runtimes)(\/|$)/.test(f));
  if (forbidden.length > 0) {
    throw new Error(`Refusing release build: forbidden bundled artifact(s): ${forbidden.join(', ')}`);
  }

  return { version };
}

function runPreBuild(rootDir: string): void {
  const runNode = join(rootDir, 'bin', 'run-node.cjs');
  const env = { ...process.env };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }

  const r1 = spawnSync(process.execPath, [runNode, '--build'], {
    cwd: rootDir,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (r1.error) throw r1.error;
  if (r1.status !== 0) {
    throw new Error(`Workspace build failed with exit code ${r1.status}`);
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { dosDate: number; dosTime: number } {
  const yr = Math.max(1980, date.getFullYear());
  const dosDate = ((yr - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosDate, dosTime };
}

/**
 * Minimal standard PKZIP writer using store or raw deflate + UTF-8 filenames.
 */
export function buildZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const { name, data, mtime = new Date(), mode } of entries) {
    const normalized = name.replace(/\\/g, '/');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const nameBuf = Buffer.from(normalized, 'utf8');
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const payload = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const { dosDate, dosTime } = dosDateTime(mtime);
    const flags = 0x0800; // UTF-8 filename encoding
    const posixMode =
      mode ?? (normalized.endsWith('.sh') || normalized.endsWith('.py') ? 0o100755 : 0o100644);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix creator, version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((posixMode << 16) >>> 0, 38);
    central.writeUInt32LE(offset >>> 0, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function buildRelease(
  rootDir: string | BuildReleaseOptions = ROOT,
  outDir: string = DEFAULT_DIST,
  options: BuildReleaseOptions = {},
): BuildReleaseResult {
  let resolvedRoot = ROOT;
  let resolvedOut = DEFAULT_DIST;
  let resolvedOpts: BuildReleaseOptions = options;

  if (typeof rootDir === 'object' && rootDir !== null) {
    resolvedOpts = rootDir;
    resolvedRoot = rootDir.rootDir ? resolve(rootDir.rootDir) : ROOT;
    resolvedOut = rootDir.outDir ? resolve(rootDir.outDir) : join(resolvedRoot, 'dist');
  } else {
    resolvedRoot = rootDir ? resolve(rootDir) : ROOT;
    resolvedOut = outDir ? resolve(outDir) : join(resolvedRoot, 'dist');
  }

  if (resolvedOpts.build) {
    runPreBuild(resolvedRoot);
  }

  const { version } = validateReleaseSource(resolvedRoot);
  const fileList = collectRuntimeFiles(resolvedRoot);
  const entries: ZipEntryInput[] = fileList.map((rel) => {
    const abs = join(resolvedRoot, rel);
    return {
      name: `${TOP_DIR}/${rel}`,
      data: readFileSync(abs),
      mtime: statSync(abs).mtime,
    };
  });

  const zipBuf = buildZipBuffer(entries);
  mkdirSync(resolvedOut, { recursive: true });
  const genericName = `${TOP_DIR}.zip`;
  const versionedName = `${TOP_DIR}-v${version}.zip`;
  const genericPath = join(resolvedOut, genericName);
  const versionedPath = join(resolvedOut, versionedName);
  const sumsPath = join(resolvedOut, 'SHA256SUMS.txt');

  writeFileSync(genericPath, zipBuf);
  writeFileSync(versionedPath, zipBuf);

  const hash = createHash('sha256').update(zipBuf).digest('hex');
  const sums = `${hash}  ${genericName}\n${hash}  ${versionedName}\n`;
  writeFileSync(sumsPath, sums, 'utf8');

  return {
    version,
    size: zipBuf.length,
    hash,
    genericPath,
    versionedPath,
    sumsPath,
    files: entries.length,
    fileList,
  };
}

function parseCliArgs(argv: string[]): { outDir: string; build: boolean; help: boolean } {
  let outDir = DEFAULT_DIST;
  let build = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--build') {
      build = true;
    } else if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next) throw new Error('--out-dir requires a directory argument');
      outDir = resolve(next);
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = resolve(arg.slice('--out-dir='.length));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { outDir, build, help };
}

function printHelp(): void {
  console.log(`Agy Hub (${TOP_DIR}) release packager

Usage:
  node bin/run-node.cjs scripts/dist/build-release.mjs [options]

Options:
  --out-dir <dir>   Output directory for ZIPs and SHA256SUMS.txt (default: ./release)
  --build           Run core, sidecar, and scripts TypeScript builds before packaging
  --help, -h        Show this help message`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      printHelp();
      process.exit(0);
    }
    const res = buildRelease(ROOT, cli.outDir, { build: cli.build });
    console.log(
      `Built ${res.files} files -> ${res.genericPath} (${res.size} bytes, sha256=${res.hash.slice(0, 12)}…)`,
    );
    console.log(`Built versioned -> ${res.versionedPath}`);
    console.log(`Wrote checksums -> ${res.sumsPath}`);
  } catch (err) {
    console.error(`[build-release] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
