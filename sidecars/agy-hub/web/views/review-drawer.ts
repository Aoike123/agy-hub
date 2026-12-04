import { esc } from '../api.js';
import type { Translator } from '../i18n.js';
import { CHEV_SVG } from '../icons.js';
import type { AppState, HistoryRecord, RunFileEntry } from '../types.js';

interface ParsedChangedFile {
  badge: string;
  badgeClass: string;
  path: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

function parseFallbackChangedFile(entry: string): ParsedChangedFile | null {
  const trimmed = String(entry || '').trim();
  if (!trimmed || /^\.\.\.\s+\(\+\d+\s+more\)$/.test(trimmed)) return null;
  const m = /^([AMDRC?]{1,2})\s+(.+)$/.exec(trimmed);
  if (m) {
    const code = m[1][0];
    return {
      badge: m[1],
      badgeClass: `is-${code === '?' ? 'A' : code}`,
      path: m[2],
      added: null,
      deleted: null,
      binary: false,
    };
  }
  return { badge: '•', badgeClass: '', path: trimmed, added: null, deleted: null, binary: false };
}

function toParsedFile(entry: RunFileEntry): ParsedChangedFile {
  const code = String(entry.status || 'M').trim()[0] || 'M';
  return {
    badge: entry.status || 'M',
    badgeClass: `is-${code === '?' ? 'A' : code}`,
    path: entry.path,
    added: entry.added,
    deleted: entry.deleted,
    binary: Boolean(entry.binary),
  };
}

function renderColoredDiffHtml(diffText: string): string {
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  return lines.map((line) => {
    let cls = 'diff-line';
    if (line.startsWith('+') && !line.startsWith('+++')) {
      cls += ' is-add';
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      cls += ' is-del';
    } else if (line.startsWith('@@')) {
      cls += ' is-hunk';
    } else if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('---') || line.startsWith('+++')) {
      cls += ' is-meta';
    }
    return `<div class="${cls}">${esc(line || ' ')}</div>`;
  }).join('');
}

export function renderReviewDrawerShell(
  run: HistoryRecord | undefined,
  state: AppState,
  t: Translator
): string {
  if (!state.reviewDrawerOpen || !run) return '';
  const files = Array.isArray(run.changed_files) ? run.changed_files : [];
  const totalCount = run.changed_files_count || files.length;
  const cachedFiles = state.filesCache.get(run.run_id);
  const noRepo = Boolean(cachedFiles && !cachedFiles.loading && !cachedFiles.ok && cachedFiles.error === 'no_repo');

  return [
    '<div class="drawer-head">',
    `  <span class="drawer-title num">${esc(t('drawerTitle', totalCount))}</span>`,
    '  <div class="drawer-acts">',
    `    <button type="button" class="btn-xs" data-action="copy-all-paths" data-testid="copy-paths-btn">${esc(state.copiedKey === 'drawer:paths' ? t('copied') : t('copyAllPaths'))}</button>`,
    `    <button type="button" class="btn-xs" data-action="close-drawer" data-testid="close-drawer-btn">${esc(t('close'))}</button>`,
    '  </div>',
    '</div>',
    `<div class="drawer-note">${esc(noRepo ? t('drawerNoRepo') : t('drawerHeadNote'))}</div>`,
    '<div class="drawer-filter">',
    `  <input id="review-filter-input" type="search" data-testid="review-filter-input" value="${esc(state.reviewFilter)}" placeholder="${esc(t('drawerFilterPh'))}">`,
    '</div>',
    '<div class="drawer-list" id="review-drawer-list" data-testid="review-drawer-list"></div>',
  ].join('\n');
}

export function renderReviewDrawerList(
  run: HistoryRecord | undefined,
  state: AppState,
  t: Translator
): string {
  if (!state.reviewDrawerOpen || !run) return '';

  const cachedFiles = state.filesCache.get(run.run_id);
  const canQueryDiff = !cachedFiles || cachedFiles.ok || cachedFiles.loading;

  const baseFiles: ParsedChangedFile[] = cachedFiles && cachedFiles.ok && Array.isArray(cachedFiles.files)
    ? cachedFiles.files.map(toParsedFile)
    : (Array.isArray(run.changed_files)
      ? run.changed_files.map(parseFallbackChangedFile).filter((x): x is ParsedChangedFile => x !== null)
      : []);

  const query = state.reviewFilter.trim().toLowerCase();
  const parsed = baseFiles.filter((f) => {
    if (!query) return true;
    return f.path.toLowerCase().includes(query) || f.badge.toLowerCase().includes(query);
  });

  if (parsed.length === 0) {
    return `<p class="empty">${esc(t('noChanges'))}</p>`;
  }

  return parsed.map((f) => {
    const diffKey = `${run.run_id}:${f.path}`;
    const isExpanded = state.expandedDiffFiles.has(diffKey);
    const diffEntry = state.diffCache.get(diffKey);

    let statPill = '';
    if (f.binary) {
      statPill = `<span class="dim mono">${esc(t('binaryFile'))}</span>`;
    } else if (f.added !== null || f.deleted !== null) {
      statPill = `<span class="diff-counts num"><span class="diff-stat-add">+${f.added ?? 0}</span> <span class="diff-stat-del">-${f.deleted ?? 0}</span></span>`;
    }

    let diffBody = '';
    if (isExpanded) {
      if (!diffEntry || diffEntry.loading) {
        diffBody = `<div class="diff-panel-msg dim">${esc(t('loadingDiff'))}</div>`;
      } else if (!diffEntry.ok) {
        diffBody = `<div class="diff-panel-msg is-err">${esc(diffEntry.error || t('emptyDiff'))}</div>`;
      } else if (!diffEntry.diff.trim()) {
        diffBody = `<div class="diff-panel-msg dim">${esc(t('emptyDiff'))}</div>`;
      } else {
        diffBody = [
          diffEntry.truncated ? `<div class="diff-panel-msg dim">${esc(t('truncatedNotice'))}</div>` : '',
          `<div class="diff-code">${renderColoredDiffHtml(diffEntry.diff)}</div>`,
        ].filter(Boolean).join('');
      }
    }

    return [
      `<div class="diff-file-card${isExpanded ? ' is-open' : ''}">`,
      `  <button type="button" class="diff-file-row" data-action="toggle-diff-file" data-diff-file="${esc(f.path)}" data-testid="diff-file-${esc(f.path)}" aria-expanded="${isExpanded}"${canQueryDiff ? '' : ' disabled'}>`,
      `    ${canQueryDiff ? CHEV_SVG : ''}`,
      `    <span class="diff-badge ${esc(f.badgeClass)}">${esc(f.badge)}</span>`,
      `    <span class="diff-path ellipsis">${esc(f.path)}</span>`,
      `    ${statPill}`,
      '  </button>',
      isExpanded ? `  <div class="diff-panel" data-testid="diff-panel-${esc(f.path)}">${diffBody}</div>` : '',
      '</div>',
    ].filter(Boolean).join('\n');
  }).join('\n');
}
