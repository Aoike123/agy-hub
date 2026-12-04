import { Marked } from './vendor/marked.js';

export function esc(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_LINK_RE = /^(?:https?:|mailto:)/i;
const REMOTE_IMAGE_RE = /^https?:\/\//i;
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data):/i;

let activeCopyLabel = 'Copy';

interface RendererContext {
  parser: {
    parseInline(tokens: unknown[], renderer?: unknown): string;
    textRenderer?: unknown;
  };
  tablerow(token: { text: string }): string;
  tablecell(token: { tokens: unknown[]; header: boolean; align: 'center' | 'left' | 'right' | null }): string;
}

const mdParser = new Marked({
  gfm: true,
  breaks: true,
});

mdParser.use({
  renderer: {
    html({ text }: { text: string }): string {
      return esc(text);
    },
    link(this: RendererContext, { href, title, tokens }: { href: string; title?: string | null; tokens: unknown[] }): string {
      const label = this.parser.parseInline(tokens);
      const rawHref = String(href || '').trim();
      if (!SAFE_LINK_RE.test(rawHref)) {
        return label;
      }
      const titleAttr = title ? ` title="${esc(title)}"` : '';
      return `<a href="${esc(rawHref)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`;
    },
    image({ href, title, text }: { href: string; title?: string | null; text: string }): string {
      const rawHref = String(href || '').trim();
      const alt = String(text || rawHref || 'image');
      const titleAttr = title ? ` title="${esc(title)}"` : '';
      if (!rawHref) {
        return esc(alt);
      }
      if (REMOTE_IMAGE_RE.test(rawHref)) {
        return [
          '<figure class="md-img-wrap" data-img-group="md">',
          `  <img class="md-img" src="${esc(rawHref)}" alt="${esc(alt)}"${titleAttr} loading="lazy" referrerpolicy="no-referrer" data-action="open-lightbox" data-img-src="${esc(rawHref)}" data-img-alt="${esc(alt)}" data-img-path="${esc(rawHref)}">`,
          '</figure>',
        ].join('');
      }
      if (DATA_IMAGE_RE.test(rawHref)) {
        const cleanDataUrl = rawHref.replace(/\s+/g, '');
        return [
          '<figure class="md-img-wrap" data-img-group="md">',
          `  <img class="md-img" src="${esc(cleanDataUrl)}" alt="${esc(alt)}"${titleAttr} loading="lazy" data-action="open-lightbox" data-img-src="${esc(cleanDataUrl)}" data-img-alt="${esc(alt)}">`,
          '</figure>',
        ].join('');
      }
      if (UNSAFE_SCHEME_RE.test(rawHref)) {
        return esc(alt);
      }
      return [
        `<figure class="md-img-wrap is-local" data-img-group="md" data-img-variant="md" data-local-img-src="${esc(rawHref)}" data-img-alt="${esc(alt)}"${titleAttr}>`,
        `  <div class="md-img-skeleton" aria-busy="true">${esc(alt)}</div>`,
        '</figure>',
      ].join('');
    },
    code({ text, lang }: { text: string; lang?: string }): string {
      const langTag = String(lang || '').trim().split(/\s+/)[0] || '';
      const code = String(text || '').replace(/\n$/, '');
      return [
        '<div class="md-code-wrap">',
        '  <div class="md-code-head">',
        `    <span class="dim mono">${esc(langTag || 'code')}</span>`,
        `    <button type="button" class="quiet-btn md-code-copy" data-action="copy-code">${esc(activeCopyLabel)}</button>`,
        '  </div>',
        `  <pre class="md-code"><code>${esc(code)}</code></pre>`,
        '</div>\n',
      ].join('\n');
    },
    heading(this: RendererContext, { tokens, depth }: { tokens: unknown[]; depth: number }): string {
      const level = Math.min(6, Math.max(1, Number(depth) || 1));
      return `<div class="md-h md-h${level}">${this.parser.parseInline(tokens)}</div>\n`;
    },
    table(
      this: RendererContext,
      token: {
        header: Array<{ tokens: unknown[]; header: boolean; align: 'center' | 'left' | 'right' | null }>;
        rows: Array<Array<{ tokens: unknown[]; header: boolean; align: 'center' | 'left' | 'right' | null }>>;
      }
    ): string {
      let headerCells = '';
      for (let j = 0; j < token.header.length; j += 1) {
        headerCells += this.tablecell(token.header[j]);
      }
      const headerHtml = this.tablerow({ text: headerCells });
      let bodyHtml = '';
      for (let j = 0; j < token.rows.length; j += 1) {
        const row = token.rows[j];
        let rowCells = '';
        for (let k = 0; k < row.length; k += 1) {
          rowCells += this.tablecell(row[k]);
        }
        bodyHtml += this.tablerow({ text: rowCells });
      }
      const tbody = bodyHtml ? `<tbody>${bodyHtml}</tbody>` : '';
      return `<div class="md-table-wrap"><table class="md-table"><thead>\n${headerHtml}</thead>\n${tbody}</table></div>\n`;
    },
  },
});

const MD_CACHE_MAX = 500;
const mdCache = new Map<string, string>();

export function renderMarkdownHtml(raw: unknown, copyLabel = 'Copy'): string {
  const src = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!src) return '';
  const safeLabel = copyLabel || 'Copy';
  const cacheKey = `${safeLabel}\u0000${src}`;
  const cached = mdCache.get(cacheKey);
  if (cached !== undefined) {
    mdCache.delete(cacheKey);
    mdCache.set(cacheKey, cached);
    return cached;
  }
  activeCopyLabel = safeLabel;
  try {
    const html = String(mdParser.parse(src, undefined) || '').trim();
    if (mdCache.size >= MD_CACHE_MAX) {
      const oldest = mdCache.keys().next().value;
      if (oldest !== undefined) mdCache.delete(oldest);
    }
    mdCache.set(cacheKey, html);
    return html;
  } finally {
    activeCopyLabel = 'Copy';
  }
}
