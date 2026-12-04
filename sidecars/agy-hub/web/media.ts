import { getJson, postJson } from './api.js';
import { esc } from './markdown.js';

export const MAX_CLIENT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CLIENT_IMAGES = 8;
export const ALLOWED_CLIENT_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export interface CachedLocalImage {
  status: 'loaded' | 'cleaned' | 'error';
  dataUrl?: string;
  mime?: string;
  bytes?: number;
  path?: string;
  name?: string;
  error?: string;
}

interface MediaReadApiResponse {
  ok: boolean;
  mime?: string;
  data_url?: string;
  bytes?: number;
  name?: string;
  path?: string;
  error?: string;
  message?: string;
}

interface MediaUploadApiResponse {
  ok: boolean;
  id?: string;
  path?: string;
  name?: string;
  mime?: string;
  bytes?: number;
  error?: string;
  message?: string;
}

const IMAGE_CACHE_MAX = 80;
const imageCache = new Map<string, CachedLocalImage>();
const inflightRequests = new Map<string, Promise<CachedLocalImage>>();

function makeCacheKey(runId: string, rawSrc: string): string {
  return `${runId || ''}\u0000${rawSrc}`;
}

function setCacheEntry(key: string, entry: CachedLocalImage): CachedLocalImage {
  if (imageCache.has(key)) {
    imageCache.delete(key);
  } else if (imageCache.size >= IMAGE_CACHE_MAX) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
  imageCache.set(key, entry);
  return entry;
}

export function getCachedLocalImage(runId: string, rawSrc: string): CachedLocalImage | undefined {
  const key = makeCacheKey(runId, rawSrc);
  const hit = imageCache.get(key);
  if (!hit) return undefined;
  imageCache.delete(key);
  imageCache.set(key, hit);
  return hit;
}

function applyResolvedImageToElement(el: HTMLElement, entry: CachedLocalImage, rawSrc: string): void {
  const alt = el.getAttribute('data-img-alt') || rawSrc || 'image';
  const variant = el.getAttribute('data-img-variant') || 'md';
  const group = el.getAttribute('data-img-group') || 'md';

  if (entry.status === 'loaded' && entry.dataUrl) {
    el.classList?.remove('is-local', 'is-cleaned', 'is-error');
    el.classList?.add('is-loaded');
    el.setAttribute('data-img-state', 'loaded');
    const resolvedPath = entry.path || rawSrc;
    const imgCls = variant === 'browser'
      ? 'browser-vp-img'
      : (variant === 'thumb' ? 'media-thumb-img' : 'md-img');
    el.innerHTML = `<img class="${imgCls}" src="${esc(entry.dataUrl)}" alt="${esc(alt)}" loading="lazy" data-action="open-lightbox" data-img-src="${esc(entry.dataUrl)}" data-img-alt="${esc(alt)}" data-img-path="${esc(resolvedPath)}" data-img-group="${esc(group)}">`;
    return;
  }

  if (entry.status === 'cleaned') {
    el.classList?.remove('is-local', 'is-loaded', 'is-error');
    el.classList?.add('is-cleaned');
    el.setAttribute('data-img-state', 'cleaned');
    const cleanedLabel = el.getAttribute('data-img-cleaned-label') || 'Image cleaned up';
    el.innerHTML = `<span class="media-img-cleaned${variant === 'browser' ? ' is-browser' : ''}" data-testid="media-img-cleaned" title="${esc(rawSrc)}">${esc(cleanedLabel)}</span>`;
    return;
  }

  el.classList?.remove('is-local', 'is-loaded', 'is-cleaned');
  el.classList?.add('is-error');
  el.setAttribute('data-img-state', 'error');
  const label = el.getAttribute('data-img-err-label') || entry.error || 'Image unavailable';
  el.innerHTML = `<span class="media-img-err" title="${esc(rawSrc)}">${esc(alt || label)}</span>`;
}

export function hydrateLocalImages(
  root: HTMLElement | null,
  errorLabel = 'Image unavailable',
  cleanedLabel = 'Image cleaned up',
): void {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  const targets = root.querySelectorAll<HTMLElement>('[data-local-img-src]');
  for (const el of targets) {
    const stateAttr = el.getAttribute('data-img-state');
    if (stateAttr === 'loaded' || stateAttr === 'cleaned' || stateAttr === 'error') continue;
    const rawSrc = el.getAttribute('data-local-img-src') || '';
    if (!rawSrc) continue;
    if (errorLabel && !el.getAttribute('data-img-err-label')) {
      el.setAttribute('data-img-err-label', errorLabel);
    }
    if (cleanedLabel && !el.getAttribute('data-img-cleaned-label')) {
      el.setAttribute('data-img-cleaned-label', cleanedLabel);
    }

    const runCarrier = el.closest?.('[data-run-id]') as HTMLElement | null;
    const runId = el.getAttribute('data-run-id') || runCarrier?.getAttribute('data-run-id') || '';
    const cached = getCachedLocalImage(runId, rawSrc);
    if (cached) {
      applyResolvedImageToElement(el, cached, rawSrc);
      continue;
    }

    const key = makeCacheKey(runId, rawSrc);
    if (inflightRequests.has(key)) continue;

    el.setAttribute('data-img-state', 'loading');
    const req = getJson<MediaReadApiResponse>('/api/media/image', {
      path: rawSrc,
      ...(runId ? { runId } : {}),
    })
      .then((res): CachedLocalImage => {
        if (res?.ok && res.data_url) {
          return setCacheEntry(key, {
            status: 'loaded',
            dataUrl: res.data_url,
            mime: res.mime,
            bytes: res.bytes,
            path: res.path || rawSrc,
            name: res.name,
          });
        }
        if (res?.error === 'not_found') {
          return setCacheEntry(key, {
            status: 'cleaned',
            error: cleanedLabel,
          });
        }
        return setCacheEntry(key, {
          status: 'error',
          error: res?.message || res?.error || errorLabel,
        });
      })
      .catch((err): CachedLocalImage => {
        const httpErr = err as { code?: string; status?: number } | null;
        if (httpErr?.code === 'not_found' || httpErr?.status === 404) {
          return setCacheEntry(key, {
            status: 'cleaned',
            error: cleanedLabel,
          });
        }
        return setCacheEntry(key, {
          status: 'error',
          error: err instanceof Error ? err.message : errorLabel,
        });
      })
      .finally(() => {
        inflightRequests.delete(key);
      });

    inflightRequests.set(key, req);
    void req.then((entry) => {
      if (typeof document === 'undefined') return;
      const currentTargets = root.querySelectorAll<HTMLElement>('[data-local-img-src]');
      for (const node of currentTargets) {
        if ((node.getAttribute('data-local-img-src') || '') !== rawSrc) continue;
        const nodeRunCarrier = node.closest?.('[data-run-id]') as HTMLElement | null;
        const nodeRunId = node.getAttribute('data-run-id') || nodeRunCarrier?.getAttribute('data-run-id') || '';
        if (nodeRunId !== runId) continue;
        applyResolvedImageToElement(node, entry, rawSrc);
      }
    });
  }
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('FileReader unavailable'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image data'));
      }
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

export async function uploadImageFile(
  file: File,
  dataUrl?: string,
): Promise<{ id: string; path: string; name: string; mime: string; bytes: number }> {
  const encoded = dataUrl || await readFileAsDataUrl(file);
  const res = await postJson<MediaUploadApiResponse>('/api/media/upload', {
    data_url: encoded,
    name: file.name || 'image.png',
    mime: file.type || undefined,
  });
  if (!res?.ok || !res.path) {
    throw new Error(res?.message || res?.error || 'Image upload failed');
  }
  return {
    id: res.id || res.path,
    path: res.path,
    name: res.name || file.name || 'image',
    mime: res.mime || file.type || 'image/png',
    bytes: typeof res.bytes === 'number' ? res.bytes : file.size,
  };
}
