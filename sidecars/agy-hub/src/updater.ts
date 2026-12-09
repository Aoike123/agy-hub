// Opt-out-safe GitHub Release update checker & verified self-updater for Agy Hub.
// Pure ESM + Node.js built-ins only, zero external runtime dependencies, 1h local cache in update-cache.json.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expandHome, getUpdateCacheFilePath, resolveDataDir, resolvePluginRoot } from '../../../dist/core/paths.js';
import { readJsonSafe, withFileLock } from '../../../dist/core/fs-atomic.js';

export const GITHUB_REPO = 'Aoike123/agy-hub';
export const UPDATE_TTL_MS = 60 * 60 * 1000;
export const UPDATE_TIMEOUT_MS = 8 * 1000;
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 60 * 1000;
export const UPDATE_MAX_BYTES = 1024 * 1024;
export const UPDATE_ZIP_MAX_BYTES = 50 * 1024 * 1024;
export const GITHUB_LATEST_RELEASE_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const GITHUB_MANIFEST_FALLBACK_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/main/plugin.json`;
export const GITHUB_RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases/latest`;
export const GITHUB_DOWNLOAD_BASE = `https://github.com/${GITHUB_REPO}/releases/download`;

const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_ENTRY_BYTES = 15 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 100 * 1024 * 1024;

const SENTINEL_FILES: readonly string[] = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'backends.manifest.json',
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

const MANAGED_SUBDIRS: readonly string[] = [
  'bin',
  'dist',
  'rules',
  'skills',
  'sidecars/agy-hub/dist',
  'sidecars/agy-hub/web',
];

const IGNORED_MANAGED_DIRS = new Set([
  '__pycache__',
  '.pytest_cache',
  '.venv',
  '.data',
  'node_modules',
]);

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const TRUTHY_ENV_RE = /^(1|true|yes)$/i;

export type InstallMode = 'installed' | 'git' | 'readonly' | 'disabled' | 'unknown';

export interface InstallModeInfo {
  install_mode: InstallMode;
  can_self_update: boolean;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
  raw: string;
}

export interface ParsedRelease {
  latest_version: string;
  release_url: string;
  published_at: string | null;
  notes_summary: string | null;
  source: string;
}

export interface UpdateMeta {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  release_url: string;
  published_at: string | null;
  notes_summary: string | null;
  checked_at: string | null;
  source: string | null;
  stale: boolean;
  disabled?: boolean;
  error?: string;
  message?: string;
}

export interface UpdateStatusPayload extends UpdateMeta, InstallModeInfo {}

export type UpdateProgressStage =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'installing'
  | 'restarting'
  | 'done'
  | 'error';

export interface UpdateProgress {
  active: boolean;
  stage: UpdateProgressStage;
  version?: string | null;
  loaded?: number;
  total?: number | null;
  files_done?: number;
  files_total?: number;
  pct: number | null;
  error?: string;
  updated_at?: number;
}

export interface UpdateInstallResult {
  ok: boolean;
  updated?: boolean;
  previous_version?: string;
  version?: string;
  restarting?: boolean;
  install_mode: InstallMode;
  can_self_update?: boolean;
  files_written?: number;
  files_removed?: number;
  error?: string;
  message?: string;
}

export interface FetchBufferOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  onProgress?: ((info: { loaded: number; total: number | null; done: boolean }) => void) | null;
}

export type FetchJsonFn = (
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number }
) => Promise<unknown>;

export type FetchBufferFn = (url: string, opts: FetchBufferOptions) => Promise<Buffer>;

export type WriteFileFn = (dest: string, data: Buffer, seq: number, rel: string) => void | Promise<void>;

export interface CheckForUpdateOptions {
  updateCachePath?: string;
  currentVersion?: string;
  force?: boolean;
  timeoutMs?: number;
  now?: number;
  fetchJson?: FetchJsonFn | null;
  disabled?: boolean;
}

export interface InstallReleaseUpdateOptions {
  rootDir?: string;
  dataDir?: string;
  updateCachePath?: string;
  currentVersion?: string;
  targetVersion?: string | null;
  fetchJson?: FetchJsonFn | null;
  fetchBuffer?: FetchBufferFn | null;
  writeFile?: WriteFileFn | null;
  onProgress?: ((progress: Omit<UpdateProgress, 'active' | 'updated_at'>) => void) | null;
  timeoutMs?: number;
  now?: number;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function retryLockedFile(operation: () => void): void {
  for (let attempt = 0; ; attempt++) {
    try { operation(); return; } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 3 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      Atomics.wait(SLEEP_ARRAY, 0, 0, 15 * (attempt + 1));
    }
  }
}

function writeFileAtomicSameDir(
  destPath: string, data: Buffer | string, tmp = join(dirname(destPath), `.agy-update-${randomUUID()}.tmp`),
): void {
  mkdirSync(dirname(destPath), { recursive: true });
  const fd = openSync(tmp, 'wx');
  try {
    try { writeFileSync(fd, data, { flush: true }); } finally { closeSync(fd); }
    retryLockedFile(() => renameSync(tmp, destPath));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileAtomicSameDir(filePath, text);
}

export function detectInstallMode(rootDir: string = resolvePluginRoot()): InstallModeInfo {
  const resolved = resolve(expandHome(rootDir));
  if (TRUTHY_ENV_RE.test(String(process.env.AGY_HUB_NO_SELF_UPDATE || process.env.AGY_CODEX_NO_SELF_UPDATE || '').trim())) {
    return { install_mode: 'disabled', can_self_update: false };
  }
  if (existsSync(join(resolved, '.git'))) {
    return { install_mode: 'git', can_self_update: false };
  }
  if (
    existsSync(join(resolved, 'plugin.json'))
    && existsSync(join(resolved, 'sidecars', 'agy-hub', 'dist', 'main.mjs'))
  ) {
    try {
      accessSync(resolved, fsConstants.W_OK);
    } catch {
      return { install_mode: 'readonly', can_self_update: false };
    }
    return { install_mode: 'installed', can_self_update: true };
  }
  return { install_mode: 'unknown', can_self_update: false };
}

export function isAllowedUpdateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'github.com') {
      return parsed.pathname === `/${GITHUB_REPO}` || parsed.pathname.startsWith(`/${GITHUB_REPO}/`);
    }
    if (host === 'api.github.com') {
      return (
        parsed.pathname === `/repos/${GITHUB_REPO}`
        || parsed.pathname.startsWith(`/repos/${GITHUB_REPO}/`)
      );
    }
    if (host === 'raw.githubusercontent.com') {
      return parsed.pathname.startsWith(`/${GITHUB_REPO}/`);
    }
    return host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

export function readCurrentVersion(rootDir: string = resolvePluginRoot()): string {
  for (const rel of ['plugin.json', 'package.json']) {
    const p = join(rootDir, rel);
    if (!existsSync(p)) continue;
    try {
      const data = JSON.parse(readFileSync(p, 'utf8')) as { version?: unknown } | null;
      const ver = typeof data?.version === 'string' ? data.version.trim().replace(/^v/i, '') : '';
      if (ver) return ver;
    } catch {
      // try next manifest
    }
  }
  return '0.0.0';
}

export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = trimmed.match(SEMVER_RE);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = m[4] ? m[4].split('.').filter(Boolean) : [];
  const base = `${major}.${minor}.${patch}`;
  return {
    major,
    minor,
    patch,
    pre,
    raw: pre.length ? `${base}-${pre.join('.')}` : base,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

export function sanitizeReleaseUrl(url: unknown): string {
  try {
    const parsed = new URL(String(url || '').trim());
    if (
      parsed.protocol === 'https:'
      && parsed.hostname.toLowerCase() === 'github.com'
      && (parsed.pathname === `/${GITHUB_REPO}` || parsed.pathname.startsWith(`/${GITHUB_REPO}/`))
    ) {
      return parsed.href;
    }
  } catch {
    // fallback below
  }
  return GITHUB_RELEASES_PAGE;
}

function summarizeNotes(name: unknown, body: unknown): string | null {
  const sources = [body, name];
  for (const src of sources) {
    if (typeof src !== 'string' || !src.trim()) continue;
    const lines = src.split(/\r?\n/);
    for (const line of lines) {
      if (/^\s*!\[[^\]]*\]\([^)]+\)\s*$/.test(line)) continue;
      const cleaned = line
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*[-*+]\s+/, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[`*_~>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned) continue;
      const chars = Array.from(cleaned);
      return chars.length <= 160 ? cleaned : `${chars.slice(0, 159).join('')}…`;
    }
  }
  return null;
}

export function parseGithubRelease(json: unknown): ParsedRelease | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const rec = json as Record<string, unknown>;
  if (rec.draft === true || rec.prerelease === true) return null;
  const ver = parseSemver(String(rec.tag_name || rec.name || ''));
  if (!ver) return null;
  const published_at = typeof rec.published_at === 'string' && !Number.isNaN(Date.parse(rec.published_at))
    ? rec.published_at
    : null;
  return {
    latest_version: ver.raw,
    release_url: sanitizeReleaseUrl(rec.html_url),
    published_at,
    notes_summary: summarizeNotes(rec.name, rec.body),
    source: 'github_release',
  };
}

export function parseManifestRelease(json: unknown): ParsedRelease | null {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const rec = json as Record<string, unknown>;
  const ver = parseSemver(String(rec.version || ''));
  if (!ver) return null;
  return {
    latest_version: ver.raw,
    release_url: `https://github.com/${GITHUB_REPO}/releases/tag/v${ver.raw}`,
    published_at: null,
    notes_summary: null,
    source: 'github_manifest',
  };
}

export function readUpdateMeta(
  updateCachePath: string | null | undefined,
  currentVersion = '0.0.0',
  now = Date.now()
): UpdateMeta {
  const normCurrent = parseSemver(String(currentVersion || ''))?.raw
    || String(currentVersion || '0.0.0').trim().replace(/^v/i, '')
    || '0.0.0';
  const empty: UpdateMeta = {
    current_version: normCurrent,
    latest_version: null,
    update_available: false,
    release_url: GITHUB_RELEASES_PAGE,
    published_at: null,
    notes_summary: null,
    checked_at: null,
    source: null,
    stale: true,
  };
  if (!updateCachePath) return empty;
  const resolvedPath = expandHome(updateCachePath);
  if (!existsSync(resolvedPath)) return empty;
  try {
    const raw = JSON.parse(readFileSync(resolvedPath, 'utf8')) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
    const latestVer = parseSemver(String(raw.latest_version || ''))?.raw || null;
    const checked_at = typeof raw.checked_at === 'string' && !Number.isNaN(Date.parse(raw.checked_at))
      ? raw.checked_at
      : null;
    const age = checked_at ? now - Date.parse(checked_at) : Infinity;
    const stale = !latestVer || !checked_at || age < 0 || age >= UPDATE_TTL_MS;
    return {
      current_version: normCurrent,
      latest_version: latestVer,
      update_available: Boolean(latestVer && compareSemver(latestVer, normCurrent) > 0),
      release_url: sanitizeReleaseUrl(raw.release_url),
      published_at: typeof raw.published_at === 'string' && !Number.isNaN(Date.parse(raw.published_at))
        ? raw.published_at
        : null,
      notes_summary: typeof raw.notes_summary === 'string' && raw.notes_summary.trim()
        ? raw.notes_summary.trim()
        : null,
      checked_at,
      source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : null,
      stale,
    };
  } catch {
    return empty;
  }
}

export function fetchUpdateBuffer(
  url: string,
  {
    headers = {},
    timeoutMs = UPDATE_DOWNLOAD_TIMEOUT_MS,
    maxBytes = UPDATE_ZIP_MAX_BYTES,
    onProgress = null,
  }: FetchBufferOptions = {},
  redirects = 5
): Promise<Buffer> {
  const deadline = Date.now() + timeoutMs;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Promise.reject(new Error('invalid URL'));
  }
  if (parsed.protocol !== 'https:') return Promise.reject(new Error('non-https URL rejected'));
  if (!isAllowedUpdateUrl(parsed.href)) {
    return Promise.reject(new Error(`URL host not allowed: ${parsed.hostname}`));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err: Error | null, val?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise(val as Buffer);
    };
    const req = https.get(parsed, { headers, timeout: timeoutMs }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const remaining = Math.max(1000, deadline - Date.now());
        let next: string;
        try {
          next = new URL(res.headers.location, parsed).href;
        } catch {
          finish(new Error('invalid redirect URL'));
          return;
        }
        clearTimeout(timer);
        settled = true;
        fetchUpdateBuffer(next, { headers, timeoutMs: remaining, maxBytes, onProgress }, redirects - 1)
          .then(resolvePromise, rejectPromise);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        finish(new Error(`HTTP ${code}`));
        return;
      }
      const clRaw = Number.parseInt(String(res.headers['content-length'] || ''), 10);
      const expectedTotal = Number.isFinite(clRaw) && clRaw > 0 ? clRaw : null;
      if (expectedTotal !== null && expectedTotal > maxBytes) {
        req.destroy(new Error('response too large'));
        return;
      }
      const emitProgress = typeof onProgress === 'function'
        ? (loaded: number, done = false) => {
            try {
              onProgress({ loaded, total: expectedTotal, done });
            } catch {
              // ignore observer errors
            }
          }
        : null;
      if (emitProgress) emitProgress(0, false);
      const chunks: Buffer[] = [];
      let total = 0;
      let lastEmitAt = 0;
      let lastEmitBytes = 0;
      res.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy(new Error('response too large'));
          return;
        }
        chunks.push(chunk);
        if (emitProgress) {
          const nowMs = Date.now();
          if (nowMs - lastEmitAt >= 50 || total - lastEmitBytes >= 32768 || (expectedTotal && total >= expectedTotal)) {
            lastEmitAt = nowMs;
            lastEmitBytes = total;
            emitProgress(total, false);
          }
        }
      });
      res.on('end', () => {
        if (emitProgress) emitProgress(total, true);
        finish(null, Buffer.concat(chunks));
      });
      res.on('error', (e) => finish(e));
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => finish(e));
  });
}

async function fetchUpdateJson(
  url: string,
  { headers = {}, timeoutMs = UPDATE_TIMEOUT_MS }: { headers?: Record<string, string>; timeoutMs?: number } = {}
): Promise<unknown> {
  const buf = await fetchUpdateBuffer(url, { headers, timeoutMs, maxBytes: UPDATE_MAX_BYTES });
  return JSON.parse(buf.toString('utf8'));
}

export async function checkForUpdate({
  updateCachePath = getUpdateCacheFilePath(resolveDataDir()),
  currentVersion = readCurrentVersion(),
  force = false,
  timeoutMs = UPDATE_TIMEOUT_MS,
  now = Date.now(),
  fetchJson = null,
  disabled = false,
}: CheckForUpdateOptions = {}): Promise<UpdateMeta> {
  const envDisabled = TRUTHY_ENV_RE.test(
    String(process.env.AGY_HUB_NO_UPDATE_CHECK || process.env.AGY_CODEX_NO_UPDATE_CHECK || '').trim(),
  );
  const cached = readUpdateMeta(updateCachePath, currentVersion, now);
  if (disabled || envDisabled) {
    return { ...cached, disabled: true };
  }
  if (!force && !cached.stale) {
    return cached;
  }

  const doFetch = typeof fetchJson === 'function' ? fetchJson : fetchUpdateJson;
  const forceHeaders: Record<string, string> = force ? { 'Cache-Control': 'no-cache' } : {};
  const attempts: Array<[string, string, Record<string, string>, (raw: unknown) => ParsedRelease | null]> = [
    [
      'github_release',
      GITHUB_LATEST_RELEASE_URL,
      { Accept: 'application/vnd.github+json', 'User-Agent': `agy-hub/${cached.current_version}`, ...forceHeaders },
      parseGithubRelease,
    ],
    [
      'github_manifest',
      GITHUB_MANIFEST_FALLBACK_URL,
      { Accept: 'application/json', 'User-Agent': `agy-hub/${cached.current_version}`, ...forceHeaders },
      parseManifestRelease,
    ],
  ];

  const errors: string[] = [];
  for (const [label, url, headers, parse] of attempts) {
    try {
      const raw = await doFetch(url, { headers, timeoutMs });
      const parsed = parse(raw);
      if (!parsed || !parsed.latest_version) throw new Error('missing release version');
      const checked_at = new Date(now).toISOString();
      const record = {
        ...parsed,
        checked_at,
      };
      if (updateCachePath) {
        try {
          writeJsonAtomic(updateCachePath, record);
        } catch {
          // cache write is best-effort
        }
      }
      return {
        current_version: cached.current_version,
        latest_version: parsed.latest_version,
        update_available: compareSemver(parsed.latest_version, cached.current_version) > 0,
        release_url: parsed.release_url,
        published_at: parsed.published_at,
        notes_summary: parsed.notes_summary,
        checked_at,
        source: parsed.source,
        stale: false,
      };
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { ...cached, error: 'failed', message: errors.join('; ') };
}

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const hash = m[1].toLowerCase();
    const file = m[2].trim().replace(/^\.\//, '');
    if (file) sums.set(file, hash);
  }
  return sums;
}

function validateZipEntryName(rawName: string, topDir: string): { isDir: boolean; rel: string } {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('Invalid ZIP entry: empty name');
  }
  if (/[\x00-\x1f\\]/.test(rawName) || rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Unsafe ZIP entry path: ${rawName}`);
  }
  const isDir = rawName.endsWith('/');
  const trimmed = isDir ? rawName.slice(0, -1) : rawName;
  if (!trimmed) throw new Error(`Unsafe ZIP entry path: ${rawName}`);
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new Error(`Unsafe ZIP entry traversal: ${rawName}`);
    }
  }
  if (!topDir) return { isDir, rel: trimmed };
  if (isDir && trimmed === topDir) return { isDir: true, rel: '' };
  const prefix = `${topDir}/`;
  if (!trimmed.startsWith(prefix)) {
    throw new Error(`Unexpected ZIP root prefix for entry: ${rawName}`);
  }
  const rel = trimmed.slice(prefix.length);
  if (!rel) throw new Error(`Invalid ZIP entry path: ${rawName}`);
  return { isDir, rel };
}

export function extractZipEntries(
  zipBuffer: Buffer | Uint8Array,
  { topDir = 'agy-hub' }: { topDir?: string } = {}
): Map<string, Buffer> {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  if (buf.length < 22) {
    throw new Error('Invalid ZIP: file too small');
  }
  let eocdOff = -1;
  const minScan = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minScan; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const cmtLen = buf.readUInt16LE(i + 20);
      if (i + 22 + cmtLen === buf.length) {
        eocdOff = i;
        break;
      }
    }
  }
  if (eocdOff < 0) {
    throw new Error('Invalid ZIP: EOCD header not found');
  }

  const diskNo = buf.readUInt16LE(eocdOff + 4);
  const cdDiskNo = buf.readUInt16LE(eocdOff + 6);
  const diskEntries = buf.readUInt16LE(eocdOff + 8);
  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOff = buf.readUInt32LE(eocdOff + 16);

  if (diskNo !== 0 || cdDiskNo !== 0 || diskEntries !== totalEntries) {
    throw new Error('Unsupported multi-disk ZIP');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    throw new Error('Unsupported ZIP64 archive');
  }
  if (totalEntries <= 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Invalid ZIP entry count: ${totalEntries}`);
  }
  if (cdOff + cdSize > eocdOff) {
    throw new Error('Invalid ZIP: truncated central directory');
  }

  const entries = new Map<string, Buffer>();
  let cursor = cdOff;
  let totalUncomp = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOff + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at index ${i}`);
    }
    const flags = buf.readUInt16LE(cursor + 8);
    if (flags & 0x0001) {
      throw new Error('Encrypted ZIP entries are not supported');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const cmtLen = buf.readUInt16LE(cursor + 32);
    const extAttrs = buf.readUInt32LE(cursor + 38);
    const localOff = buf.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + cmtLen > cdOff + cdSize) {
      throw new Error(`Truncated ZIP central directory record at index ${i}`);
    }
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + cmtLen;

    if (((extAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`Symlink ZIP entries are rejected: ${rawName}`);
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff) {
      throw new Error(`Unsupported ZIP64 entry size: ${rawName}`);
    }
    if (uncompSize > MAX_ZIP_ENTRY_BYTES || compSize > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(`ZIP entry exceeds size limit: ${rawName}`);
    }

    const { isDir, rel } = validateZipEntryName(rawName, topDir);
    if (isDir) {
      if (compSize !== 0 || uncompSize !== 0) {
        throw new Error(`Invalid directory entry size: ${rawName}`);
      }
      continue;
    }
    if (entries.has(rel)) {
      throw new Error(`Duplicate ZIP entry: ${rel}`);
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rel}`);
    }
    if (localOff + 30 > cdOff || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${rel}`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    if (localOff + 30 + lNameLen > cdOff) {
      throw new Error(`Truncated ZIP local file header for ${rel}`);
    }
    const localRawName = buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8');
    if (localRawName !== rawName) {
      throw new Error(`ZIP local header filename mismatch for ${rel}`);
    }
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOff) {
      throw new Error(`Truncated ZIP entry payload: ${rel}`);
    }

    const compData = buf.subarray(dataStart, dataEnd);
    let raw: Buffer;
    if (method === 0) {
      if (compSize !== uncompSize) {
        throw new Error(`Corrupt stored ZIP entry size: ${rel}`);
      }
      raw = Buffer.from(compData);
    } else {
      raw = inflateRawSync(compData, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    }
    if (raw.length !== uncompSize) {
      throw new Error(`Decompressed size mismatch for ZIP entry: ${rel}`);
    }
    totalUncomp += raw.length;
    if (totalUncomp > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('Total extracted ZIP size exceeds limit');
    }
    if (crc32(raw) !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for ZIP entry: ${rel}`);
    }
    entries.set(rel, raw);
  }

  return entries;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function checkedPath(realRoot: string, rel: string): string;
function checkedPath(realRoot: string, rel: string, skipLinks: true): string | undefined;
function checkedPath(realRoot: string, rel: string, skipLinks = false): string | undefined {
  const dest = resolve(realRoot, rel);
  const fromRoot = relative(realRoot, dest);
  if (!fromRoot || !isInside(realRoot, dest)) throw new Error(`Path escapes update root: ${rel}`);
  let path = realRoot;
  for (const part of ['', ...fromRoot.split(sep)]) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (path === realRoot) throw new Error(`Missing update root: ${realRoot}`);
      break;
    }
    if (skipLinks && stat.isSymbolicLink()) return undefined;
    if (!isInside(realRoot, realpathSync(path))) throw new Error(`Path escapes update root: ${rel}`);
  }
  return dest;
}

function collectManagedFiles(realRoot: string): string[] {
  const files: string[] = [];
  const walk = (rel: string) => {
    const path = checkedPath(realRoot, rel, true);
    if (!path) return;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) files.push(rel);
    if (!stat?.isDirectory()) return;
    for (const ent of readdirSync(path, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name.startsWith('.') || (ent.isDirectory() && IGNORED_MANAGED_DIRS.has(ent.name))) continue;
      walk(posix.join(rel, ent.name));
    }
  };
  for (const base of MANAGED_SUBDIRS) walk(base);
  return files;
}

const AGENTS_START_MARKER = '<!-- agy-hub:responsibilities:start -->';
const AGENTS_END_MARKER = '<!-- agy-hub:responsibilities:end -->';

export function preserveAgentsManagedBlock(existingAgentsPath: string, incomingAgentsBuf: Buffer): Buffer {
  try {
    if (!existsSync(existingAgentsPath)) return incomingAgentsBuf;
    const localRaw = readFileSync(existingAgentsPath, 'utf8');
    const localStart = localRaw.indexOf(AGENTS_START_MARKER);
    const localEnd = localRaw.indexOf(AGENTS_END_MARKER);
    if (
      localStart < 0
      || localEnd < localStart + AGENTS_START_MARKER.length
      || localStart !== localRaw.lastIndexOf(AGENTS_START_MARKER)
      || localEnd !== localRaw.lastIndexOf(AGENTS_END_MARKER)
    ) {
      return incomingAgentsBuf;
    }

    const nextRaw = incomingAgentsBuf.toString('utf8');
    const nextStart = nextRaw.indexOf(AGENTS_START_MARKER);
    const nextEnd = nextRaw.indexOf(AGENTS_END_MARKER);
    if (
      nextStart < 0
      || nextEnd < nextStart + AGENTS_START_MARKER.length
      || nextStart !== nextRaw.lastIndexOf(AGENTS_START_MARKER)
      || nextEnd !== nextRaw.lastIndexOf(AGENTS_END_MARKER)
    ) {
      return incomingAgentsBuf;
    }

    const fromLocal = localStart + AGENTS_START_MARKER.length;
    const managedBody = localRaw.slice(fromLocal, localEnd);
    const fromNext = nextStart + AGENTS_START_MARKER.length;
    const nextNewline = nextRaw.startsWith('\r\n', fromNext) || nextRaw.includes('\r\n') ? '\r\n' : '\n';
    const normalizedBody = managedBody.replace(/\r\n/g, '\n').replaceAll('\n', nextNewline);
    return Buffer.from(nextRaw.slice(0, fromNext) + normalizedBody + nextRaw.slice(nextEnd), 'utf8');
  } catch {
    return incomingAgentsBuf;
  }
}

function preserveLocalHooksState(existingHooksPath: string, nextHooksBuf: Buffer): Buffer {
  try {
    if (!existsSync(existingHooksPath)) return nextHooksBuf;
    const prev = JSON.parse(readFileSync(existingHooksPath, 'utf8')) as Record<string, { enabled?: unknown }> | null;
    const prevEnabled = prev?.['agy-hub-path-guard']?.enabled === true;
    if (!prevEnabled) return nextHooksBuf;
    const next = JSON.parse(nextHooksBuf.toString('utf8')) as Record<string, Record<string, unknown>> | null;
    if (next?.['agy-hub-path-guard'] && typeof next['agy-hub-path-guard'] === 'object') {
      next['agy-hub-path-guard'].enabled = true;
    }
    return Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    return nextHooksBuf;
  }
}

interface RollbackOp {
  rel: string;
  existed: boolean;
}

function pendingUpdatePath(realRoot: string): string {
  return join(realRoot, '.agy-hub-pending-update.json');
}

async function withUpdateLock<T>(pointer: string, operation: () => T | Promise<T>): Promise<T> {
  const realRoot = dirname(pointer);
  const ownerFile = checkedPath(realRoot, basename(pointer) + '.owner');
  checkedPath(realRoot, basename(ownerFile) + '.lock.d');
  const deadline = Date.now() + UPDATE_DOWNLOAD_TIMEOUT_MS;
  // withFileLock guards synchronous operations. The owner file keeps the install
  // exclusive across awaited writes without blocking other requests on the event loop.
  while (!withFileLock(ownerFile, () => {
    const pid = readJsonSafe<number>(ownerFile);
    if (pid !== null) {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid update lock owner: ${ownerFile}`);
      try { process.kill(pid, 0); return false; } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return false;
      }
    }
    writeJsonAtomic(ownerFile, process.pid);
    return true;
  })) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for update lock: ${ownerFile}`);
    await new Promise<void>(done => setTimeout(done, 25));
  }
  try { return await operation(); }
  finally { retryLockedFile(() => unlinkSync(ownerFile)); }
}

function rollbackUpdatedFiles(realRoot: string, backupDir: string, ops: RollbackOp[]): string[] {
  // Preflight the entire journal before replay, including backups retained across restarts.
  for (const { rel, existed } of ops) {
    checkedPath(realRoot, rel);
    if (existed && !lstatSync(checkedPath(backupDir, 'files/' + rel)).isFile()) {
      throw new Error(`Invalid rollback backup: ${rel}`);
    }
  }
  const failed: string[] = [];
  for (let i = ops.length - 1; i >= 0; i -= 1) {
    const { rel, existed } = ops[i];
    try {
      retryLockedFile(() => {
        const dest = checkedPath(realRoot, rel);
        if (existed) {
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(checkedPath(backupDir, 'files/' + rel), dest);
        } else {
          try { unlinkSync(dest); } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        }
      });
    } catch {
      failed.push(rel);
    }
  }
  return failed;
}

function removeBackup(backupDir: string): void {
  try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* best effort after retirement */ }
}

function retireJournal(pointer: string, backupDir: string): void {
  retryLockedFile(() => unlinkSync(pointer));
  removeBackup(backupDir);
}

function recoverUnderLock(realRoot: string, pointer: string): void {
  if (!lstatSync(pointer, { throwIfNoEntry: false })) return;
  const backupName: unknown = JSON.parse(readFileSync(checkedPath(realRoot, basename(pointer)), 'utf8'));
  if (typeof backupName !== 'string' || !/^\.update-backup-[a-zA-Z0-9-]+$/.test(backupName)) {
    throw new Error(`Invalid rollback pointer: ${pointer}`);
  }
  const backupDir = checkedPath(realRoot, backupName, true);
  if (!backupDir) throw new Error(`Unsafe rollback directory: ${backupName}`);
  const journal = JSON.parse(readFileSync(checkedPath(backupDir, 'pending-rollback.json'), 'utf8'));
  if (typeof journal?.realRoot !== 'string' || relative(realRoot, journal.realRoot) !== ''
    || !parseSemver(journal.targetVersion) || !Array.isArray(journal.files)
    || !journal.files.every((op: RollbackOp) => op && typeof op.rel === 'string' && typeof op.existed === 'boolean')) {
    throw new Error(`Invalid rollback journal in ${backupDir}`);
  }
  // Only plugin.json commits the release. package.json may already have been replaced.
  const manifest = readJsonSafe<{ version?: string }>(checkedPath(realRoot, 'plugin.json'));
  const committed = parseSemver(manifest?.version ?? '');
  if (!committed || compareSemver(committed.raw, journal.targetVersion) < 0) {
    const failed = rollbackUpdatedFiles(realRoot, backupDir, journal.files);
    if (failed.length) throw new Error(`Could not restore ${failed.join(', ')}. Backups retained at ${backupDir}.`);
  }
  retireJournal(pointer, backupDir);
}

// The build also embeds this recovery path in main.mjs, before the plugin is loaded.
async function recoverAtRoot(realRoot: string): Promise<void> {
  const pointer = pendingUpdatePath(realRoot);
  if (lstatSync(pointer, { throwIfNoEntry: false })) {
    await withUpdateLock(pointer, () => recoverUnderLock(realRoot, pointer));
  }
}

export async function recoverPendingUpdate(rootDir: string, _dataDir: string): Promise<void> {
  const resolvedRoot = resolve(expandHome(rootDir));
  if (lstatSync(resolvedRoot, { throwIfNoEntry: false })) {
    await recoverAtRoot(realpathSync(resolvedRoot));
  }
}

async function installVerifiedFiles(
  realRoot: string, pointer: string, targetVersion: string, entries: Map<string, Buffer>,
  write: WriteFileFn | null, onFile: (done: number) => void,
): Promise<number> {
  const obsolete = collectManagedFiles(realRoot).filter(rel => !entries.has(rel));
  const changes = [...entries.keys()].filter(rel => rel !== 'plugin.json').concat(obsolete, 'plugin.json');
  for (const rel of changes) checkedPath(realRoot, rel);

  const hooks = entries.get('hooks.json');
  if (hooks) entries.set('hooks.json', preserveLocalHooksState(checkedPath(realRoot, 'hooks.json'), hooks));
  const agents = entries.get('rules/AGENTS.md');
  if (agents) entries.set('rules/AGENTS.md', preserveAgentsManagedBlock(checkedPath(realRoot, 'rules/AGENTS.md'), agents));

  const backupDir = mkdtempSync(join(realRoot, '.update-backup-'));
  const tempName = `.agy-update-${randomUUID()}.tmp`;
  try {
    const files = changes.map(rel => {
      const dest = checkedPath(realRoot, rel);
      const existed = !!lstatSync(dest, { throwIfNoEntry: false });
      if (existed) {
        const backup = checkedPath(backupDir, 'files/' + rel);
        mkdirSync(dirname(backup), { recursive: true });
        copyFileSync(dest, backup, fsConstants.COPYFILE_EXCL);
      }
      return { rel, existed };
    });
    if (!write) {
      // A crash inside writeFileSync can leave the same-directory staging file behind.
      const temps = new Set([...entries.keys()].map(rel => posix.join(posix.dirname(rel), tempName)));
      for (const rel of temps) {
        if (lstatSync(checkedPath(realRoot, rel), { throwIfNoEntry: false })) throw new Error(`Staging file exists: ${rel}`);
        files.push({ rel, existed: false });
      }
    }
    writeJsonAtomic(join(backupDir, 'pending-rollback.json'), { realRoot, targetVersion, files });
    writeJsonAtomic(pointer, basename(backupDir));
  } catch (err) {
    removeBackup(backupDir);
    throw err;
  }

  let done = 0;
  try {
    for (const rel of changes) {
      const dest = checkedPath(realRoot, rel);
      const bytes = entries.get(rel);
      if (!bytes) {
        unlinkSync(dest);
        continue;
      }
      done++;
      if (write) await write(dest, bytes, done, rel);
      else writeFileAtomicSameDir(dest, bytes, join(dirname(dest), tempName));
      if ((rel === 'scripts/install.sh' || rel === 'bin/run-node.cjs') && process.platform !== 'win32') {
        const path = checkedPath(realRoot, rel);
        try { chmodSync(path, 0o755); } catch { /* best-effort executable bit */ }
      }
      if (done === entries.size - 1 || done % 4 === 0) onFile(done);
    }
  } catch (err) {
    try { recoverUnderLock(realRoot, pointer); } catch (restoreError) {
      throw new Error(`Update failed (${String(err)}). ${String(restoreError)}`, { cause: err });
    }
    throw err;
  }
  retireJournal(pointer, backupDir);
  return obsolete.length;
}

export async function installReleaseUpdate({
  rootDir = resolvePluginRoot(),
  dataDir = resolveDataDir(),
  updateCachePath = getUpdateCacheFilePath(dataDir),
  currentVersion,
  targetVersion = null,
  fetchJson = null,
  fetchBuffer = null,
  writeFile = null,
  onProgress = null,
  timeoutMs = UPDATE_DOWNLOAD_TIMEOUT_MS,
  now = Date.now(),
}: InstallReleaseUpdateOptions = {}): Promise<UpdateInstallResult> {
  const resolvedRoot = resolve(expandHome(rootDir));
  await recoverPendingUpdate(resolvedRoot, dataDir);
  const mode = detectInstallMode(resolvedRoot);
  if (!mode.can_self_update) {
    throw new Error(`Self-update is unavailable in install_mode="${mode.install_mode}"`);
  }

  const realRoot = realpathSync(resolvedRoot);
  const pointer = pendingUpdatePath(realRoot);
  const normCurrent = parseSemver(currentVersion ?? '')?.raw ?? readCurrentVersion(resolvedRoot);

  let resolvedTarget = '';
  let maxPct = 0;
  const emitProgress = (patch: Partial<Omit<UpdateProgress, 'active' | 'updated_at'>> & { stage: UpdateProgressStage }) => {
    const incomingPct = patch.pct;
    const nextPct = typeof incomingPct === 'number' && Number.isFinite(incomingPct)
      ? (maxPct = Math.max(maxPct, Math.min(100, Math.round(incomingPct))))
      : (maxPct > 0 ? maxPct : null);
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({
        version: resolvedTarget || null,
        loaded: 0,
        total: null,
        files_done: 0,
        files_total: 0,
        ...patch,
        pct: nextPct,
      });
    } catch {
      // progress observer is best-effort
    }
  };

  let releaseMeta: UpdateMeta | null = null;
  if (targetVersion !== null && targetVersion !== undefined && String(targetVersion).trim()) {
    const parsed = parseSemver(String(targetVersion));
    if (!parsed) throw new Error(`Invalid target version: ${targetVersion}`);
    resolvedTarget = parsed.raw;
    emitProgress({ stage: 'checking', pct: 2 });
  } else {
    emitProgress({ stage: 'checking', pct: 2 });
    const checkRes = await checkForUpdate({
      updateCachePath,
      currentVersion: normCurrent,
      force: true,
      timeoutMs: Math.min(timeoutMs, UPDATE_TIMEOUT_MS),
      now,
      fetchJson,
    });
    if (!checkRes.latest_version) {
      throw new Error(checkRes.message || 'Unable to determine latest release version');
    }
    resolvedTarget = checkRes.latest_version;
    releaseMeta = checkRes;
  }

  const checkInstalled = () => {
    recoverUnderLock(realRoot, pointer);
    if (relative(realRoot, realpathSync(resolvedRoot)) !== '') throw new Error('Plugin root changed during update');
    checkedPath(realRoot, 'plugin.json');
    const freshCurrent = readCurrentVersion(resolvedRoot);
    const unchanged: UpdateInstallResult | undefined = compareSemver(resolvedTarget, freshCurrent) <= 0 ? {
      ok: true,
      updated: false,
      previous_version: freshCurrent,
      version: freshCurrent,
      restarting: false,
      install_mode: mode.install_mode,
    } : undefined;
    return { freshCurrent, unchanged };
  };
  const { unchanged } = await withUpdateLock(pointer, checkInstalled);
  if (unchanged) return unchanged;

  const doFetchBuffer = typeof fetchBuffer === 'function' ? fetchBuffer : fetchUpdateBuffer;
  const zipName = `agy-hub-v${resolvedTarget}.zip`;
  const sumsUrl = `${GITHUB_DOWNLOAD_BASE}/v${resolvedTarget}/SHA256SUMS.txt`;
  const zipUrl = `${GITHUB_DOWNLOAD_BASE}/v${resolvedTarget}/${zipName}`;
  const reqHeaders = { 'User-Agent': `agy-hub/${normCurrent}` };

  emitProgress({ stage: 'checking', pct: 4 });
  const sumsBuf = await doFetchBuffer(sumsUrl, {
    headers: { ...reqHeaders, Accept: 'text/plain' },
    timeoutMs: Math.min(timeoutMs, UPDATE_TIMEOUT_MS),
    maxBytes: UPDATE_MAX_BYTES,
  });
  const sums = parseSha256Sums(sumsBuf.toString('utf8'));
  const expectedHex = sums.get(zipName);
  if (!expectedHex) {
    throw new Error(`Release checksum missing for ${zipName}`);
  }

  emitProgress({ stage: 'downloading', loaded: 0, total: null, pct: 5 });
  const zipBuf = await doFetchBuffer(zipUrl, {
    headers: { ...reqHeaders, Accept: 'application/octet-stream' },
    timeoutMs,
    maxBytes: UPDATE_ZIP_MAX_BYTES,
    onProgress: ({ loaded = 0, total = null }) => {
      const pct = total && total > 0
        ? Math.min(78, 5 + Math.round((Math.min(loaded, total) / total) * 73))
        : null;
      emitProgress({ stage: 'downloading', loaded, total, pct });
    },
  });
  const zipTotal = zipBuf.length;
  emitProgress({ stage: 'verifying', loaded: zipTotal, total: zipTotal, pct: 82 });
  const actualHex = createHash('sha256').update(zipBuf).digest('hex');
  if (!timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'))) {
    throw new Error(`SHA-256 checksum mismatch for ${zipName}`);
  }

  emitProgress({ stage: 'extracting', loaded: zipTotal, total: zipTotal, pct: 86 });
  const entries = extractZipEntries(zipBuf, { topDir: 'agy-hub' });
  for (const requiredRel of SENTINEL_FILES) {
    if (!entries.has(requiredRel)) {
      throw new Error(`Release archive missing required file: ${requiredRel}`);
    }
  }
  let nextManifest: { name?: unknown; version?: unknown };
  try {
    nextManifest = JSON.parse(entries.get('plugin.json')!.toString('utf8')) as {
      name?: unknown;
      version?: unknown;
    };
  } catch (err) {
    throw new Error(`Invalid plugin.json in release archive: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!nextManifest || nextManifest.name !== 'agy-hub') {
    throw new Error('Invalid plugin.json name in release archive');
  }
  const archiveVer = parseSemver(String(nextManifest.version || ''))?.raw;
  if (archiveVer !== resolvedTarget) {
    throw new Error(`Archive version mismatch: expected ${resolvedTarget}, got ${archiveVer || 'invalid'}`);
  }

  return withUpdateLock(pointer, async () => {
    const { freshCurrent, unchanged } = checkInstalled();
    if (unchanged) return unchanged;
    const filesTotal = entries.size;
    const installing = (done: number) => emitProgress({
      stage: 'installing', loaded: zipTotal, total: zipTotal, files_done: done, files_total: filesTotal,
      pct: Math.min(98, 90 + Math.round((done / filesTotal) * 8)),
    });
    installing(0);
    const removed = await installVerifiedFiles(realRoot, pointer, resolvedTarget, entries, writeFile, installing);
    emitProgress({
      stage: 'restarting', loaded: zipTotal, total: zipTotal, files_done: filesTotal, files_total: filesTotal, pct: 100,
    });

    if (updateCachePath) {
      try {
        const prevMeta = releaseMeta || readUpdateMeta(updateCachePath, resolvedTarget, now);
        const sameVer = prevMeta && prevMeta.latest_version === resolvedTarget;
        writeJsonAtomic(updateCachePath, {
          latest_version: resolvedTarget,
          release_url: `https://github.com/${GITHUB_REPO}/releases/tag/v${resolvedTarget}`,
          published_at: sameVer ? (prevMeta.published_at || null) : null,
          notes_summary: sameVer ? (prevMeta.notes_summary || null) : null,
          source: (sameVer && prevMeta.source) || 'github_release',
          checked_at: new Date(now).toISOString(),
        });
      } catch {
        // best-effort cache refresh
      }
    }

    return {
      ok: true, updated: true, previous_version: freshCurrent, version: resolvedTarget, restarting: true,
      install_mode: mode.install_mode, files_written: entries.size, files_removed: removed,
    };
  });
}
