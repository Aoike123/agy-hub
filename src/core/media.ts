import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StreamEvent } from './types.js';

export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 8;
export const ALLOWED_UPLOAD_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const ALLOWED_DISPLAY_MIMES = [...ALLOWED_UPLOAD_MIMES, 'image/bmp', 'image/x-icon', 'image/svg+xml'] as const;

const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
const extensions: Record<typeof ALLOWED_UPLOAD_MIMES[number], string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
};

export function sniffImageMime(buf: Buffer, ext = ''): string | null {
  if (buf.subarray(0, 8).equals(pngHeader)) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (['GIF87a', 'GIF89a'].includes(buf.toString('latin1', 0, 6))) return 'image/gif';
  if (buf.toString('latin1', 0, 2) === 'BM') return 'image/bmp';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'image/x-icon';
  if (/^\.?svg$/i.test(ext)) {
    try {
      const svg = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(svg) && /<svg(?:[\s/>])/.test(svg)) return 'image/svg+xml';
    } catch { /* Invalid UTF-8. */ }
  }
  return null;
}

function uploadMime(mime: string | null): mime is keyof typeof extensions {
  return ALLOWED_UPLOAD_MIMES.some(allowed => allowed === mime);
}

const messages = {
  invalid_image: 'Expected a base64-encoded image.',
  invalid_images: 'Expected an array of up to eight local image paths.',
  unsupported_media_type: 'Unsupported image format.',
  image_too_large: 'Image exceeds the 10 MiB limit.',
  path_not_allowed: 'Image path is outside the allowed locations.',
  not_found: 'Image file not found.',
  write_failed: 'Could not save the uploaded image.',
};

function failure<T extends keyof typeof messages>(error: T) {
  return { ok: false as const, error, message: messages[error] };
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

interface UploadInput {
  data_url?: string;
  dataUrl?: string;
  base64?: string;
  mime?: string;
  name?: string;
}

export function saveUploadedImage(dataDir: string, input: UploadInput) {
  const raw = input?.data_url ?? input?.dataUrl ?? input?.base64;
  if (typeof raw !== 'string') return failure('invalid_image');
  let encoded = raw.trim();
  if (/^data:/i.test(encoded)) {
    const comma = encoded.indexOf(',');
    if (comma < 0 || !/^data:[^,]*;base64$/i.test(encoded.slice(0, comma))) return failure('invalid_image');
    encoded = encoded.slice(comma + 1);
  }
  encoded = encoded.replace(/\s/g, '');
  if (encoded.length > 4 * Math.ceil(MAX_UPLOAD_IMAGE_BYTES / 3)) return failure('image_too_large');
  if (!encoded || !/^[a-z\d+/]+={0,2}$/i.test(encoded) || encoded.length % 4 === 1
    || (encoded.endsWith('=') && encoded.length % 4 !== 0)) return failure('invalid_image');
  const buf = Buffer.from(encoded, 'base64');
  if (buf.length > MAX_UPLOAD_IMAGE_BYTES) return failure('image_too_large');
  const mime = sniffImageMime(buf);
  if (!uploadMime(mime)) return failure('unsupported_media_type');
  const id = randomUUID();
  const filename = id + '.' + extensions[mime];
  const name = (typeof input.name === 'string' && win32.basename(input.name.trim())) || filename;
  try {
    mkdirSync(dataDir, { recursive: true });
    const root = join(realpathSync(dataDir), 'attachments');
    const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    for (const dir of [root, join(root, day)]) {
      mkdirSync(dir, { recursive: true });
      if (relative(dir, realpathSync(dir)) !== '') return failure('path_not_allowed');
    }
    const path = join(root, day, filename);
    writeFileSync(path, buf, { flag: 'wx', mode: 0o600 });
    return { ok: true as const, id, path, name, mime, bytes: buf.length };
  } catch {
    return failure('write_failed');
  }
}

export function extractLocalMarkdownImagePaths(text: string): string[] {
  const paths: string[] = [];
  const images = /!\[(?:\\.|[^\]\\])*\]\(\s*(?:<([^<>\r\n]+)>|((?:\\[()]|[^\s()]|\([^()\r\n]*\))+))(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g;
  for (const match of text.matchAll(images)) {
    const href = (match[1] ?? match[2]).replace(/\\([()])/g, '$1');
    if (localPath(href) !== undefined) paths.push(href);
  }
  return paths;
}

interface ImageLookup {
  dataDir: string;
  rawSrc: string;
  runCd?: string;
  events?: Pick<StreamEvent, 'kind' | 'images' | 'text'>[];
}

function localPath(raw: string): string | undefined {
  if (typeof raw !== 'string') return;
  let path = raw.trim();
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname || /^[\\/]{2}/.test(url.pathname)) return;
      path = fileURLToPath(url);
    } catch { return; }
  } else if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[/\\]/i.test(path)) {
    return;
  }
  if (path && !/^[\\/]{2}/.test(path)) return path;
}

function normalizePlatformAlias(p: string): string {
  const normalized = resolve(p);
  if (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(normalized)) {
    return '/private' + normalized;
  }
  return normalized;
}

export function resolveAllowedImagePath({ dataDir, rawSrc, runCd, events }: ImageLookup) {
  const src = localPath(rawSrc);
  if (!src || (runCd && !localPath(runCd))) return failure('path_not_allowed');
  let cd: string | undefined;
  if (runCd?.trim()) {
    try {
      if (statSync(runCd).isDirectory()) cd = realpathSync(runCd);
    } catch { /* Only an existing workspace can authorize paths. */ }
  }
  if (!isAbsolute(src) && !cd) return failure('path_not_allowed');
  const path = resolve(cd || '', src);
  let canonical: string;
  try {
    canonical = realpathSync(path);
  } catch {
    return failure('not_found');
  }
  const allowed = { ok: true as const, path: canonical };
  if (cd && inside(cd, canonical)) return allowed;
  try {
    if (inside(join(realpathSync(dataDir), 'attachments'), canonical)) return allowed;
  } catch { /* A cited path may still be available. */ }
  // External citations authorize only the absolute file named in history.
  // Re-resolving a historical alias would let a later junction change that grant.
  if (!isAbsolute(src) || relative(normalizePlatformAlias(path), canonical) !== '') return failure('path_not_allowed');
  for (const ev of events ?? []) {
    const paths = ev.images?.map(image => image.path) ?? [];
    if ((ev.kind === 'prompt' || ev.kind === 'message') && ev.text) paths.push(...extractLocalMarkdownImagePaths(ev.text));
    for (const raw of paths) {
      const cited = localPath(raw);
      if (cited && isAbsolute(cited) && relative(normalizePlatformAlias(cited), canonical) === '') return allowed;
    }
  }
  return failure('path_not_allowed');
}

function readImage(options: ImageLookup) {
  const resolved = resolveAllowedImagePath(options);
  if (!resolved.ok) return resolved;
  const { path } = resolved;
  let fd: number | undefined;
  try {
    const expected = statSync(path);
    if (!expected.isFile()) return failure('not_found');
    fd = openSync(path, 'r');
    const stat = fstatSync(fd);
    if (expected.dev !== stat.dev || expected.ino !== stat.ino || relative(realpathSync(path), path) !== '') {
      return failure('path_not_allowed');
    }
    if (!stat.isFile()) return failure('not_found');
    if (stat.size > MAX_UPLOAD_IMAGE_BYTES) return failure('image_too_large');
    const buf = Buffer.alloc(stat.size);
    let bytes = 0;
    while (bytes < buf.length) {
      const n = readSync(fd, buf, bytes, buf.length - bytes, null);
      if (!n) break;
      bytes += n;
    }
    const data = buf.subarray(0, bytes);
    const mime = sniffImageMime(data, extname(path));
    if (!mime) return failure('unsupported_media_type');
    return { ok: true as const, path, mime, data };
  } catch {
    return failure('not_found');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readAllowedImageAsDataUrl(options: ImageLookup) {
  const image = readImage(options);
  if (!image.ok) return image;
  const { path, mime, data } = image;
  return { ok: true as const, mime, data_url: 'data:' + mime + ';base64,' + data.toString('base64'),
    bytes: data.length, name: basename(path), path };
}

export function validateAttachmentImagePaths(dataDir: string, cd: string, rawImages: unknown) {
  const paths: string[] = [];
  if (rawImages === undefined) return { ok: true as const, paths };
  if (!Array.isArray(rawImages) || rawImages.length > MAX_IMAGES_PER_MESSAGE) return failure('invalid_images');
  for (const rawSrc of rawImages) {
    if (typeof rawSrc !== 'string' || !rawSrc.trim()) return failure('invalid_images');
    const image = readImage({ dataDir, runCd: cd, rawSrc });
    if (!image.ok) return image;
    if (!uploadMime(image.mime)) return failure('unsupported_media_type');
    paths.push(image.path);
  }
  return { ok: true as const, paths };
}
