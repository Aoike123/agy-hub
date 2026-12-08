import { compareModelSlugs, esc, visibleModelCount } from '../api.js';
import {
  fmtCompactTokens,
  fmtDuration,
  localeFor,
  type Translator,
} from '../i18n.js';
import { CHEV_LEFT_SVG } from '../icons.js';
import {
  SCOPE_FILTERS,
  STATS_WINDOWS,
  type AppState,
  type CodexAccountEntry,
  type CodexQuota,
  type ContextBudgetSegment,
  type ContextEngineKey,
  type DailyActivity,
  type EngineContextBudget,
  type HourlyActivity,
  type ModelCatalogEntry,
  type QuotaCycle,
  type QuotaLimit,
  type QuotaSegment,
  type StatsEngineFilter,
  type StatsSummary,
  type StatsWindow,
  type ToolSurfaceItem,
} from '../types.js';

const CHEV = '<svg class="chev" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5"/></svg>';

const BAR_ROWS_MIN = 3;
const BAR_ROWS_MAX = 12;
const BAR_ASPECT_RATIO = 0.29;
const BAR_COLS_MONTH = 10;
const BAR_COLS_M3 = 14;
const BAR_COLS_ALL_MIN = 24;
const BAR_COLS_ALL_MAX = 52;
const HEAT_ALL_MIN_WEEKS = 26;
const HEAT_ALL_MAX_WEEKS = 52;
const MODEL_VISIBLE = 4;

// Luminous Google-tonal semantic stops matching Agy Lens quota meters.
const QUOTA_COLOR_STOPS: ReadonlyArray<readonly [number, readonly [number, number, number]]> = [
  [0.0, [242, 95, 92]],
  [0.2, [245, 132, 52]],
  [0.42, [249, 171, 0]],
  [0.68, [70, 198, 126]],
  [1.0, [56, 194, 124]],
];

const EFFORT_SHORT: Record<string, string> = {
  none: 'None',
  minimal: 'Min',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

const PLAN_NAMES: Record<string, string> = {
  prolite: 'ChatGPT Pro Lite',
  plus: 'ChatGPT Plus',
  pro: 'ChatGPT Pro',
  team: 'ChatGPT Team',
  enterprise: 'ChatGPT Enterprise',
  free: 'ChatGPT Free',
};

export function computeSinceIso(win: StatsWindow): string {
  if (win === 'all') return '';
  const now = new Date();
  if (win === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    return start.toISOString();
  }
  const days = win === '7d' ? 7 : 30;
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function num(v: unknown): number {
  return isNum(v) ? v : 0;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseDay(s: string): Date {
  const [y, m, d] = String(s).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function makeHeatScale(values: number[]): (v: number) => number {
  const nz = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (!nz.length) return () => 0;
  const q = (p: number) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))];
  const cuts = [q(0.25), q(0.5), q(0.75)];
  return (v: number) => (v <= 0 ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4);
}

function fmtCost(v: number | null | undefined, partial = false): string {
  if (!isNum(v)) return '';
  return `${partial ? '≥' : ''}${fmtUsd(v)}`;
}

function fmtCycleDuration(ms: number | undefined, lang: AppState['lang']): string {
  if (!isNum(ms) || ms <= 0) return '';
  const hours = ms / 3_600_000;
  if (hours < 48) {
    const h = Math.max(1, Math.round(hours));
    return lang === 'zh' ? `${h}小时` : `${h}h`;
  }
  const days = hours / 24;
  const rounded = Math.round(days);
  const val = Math.abs(days - rounded) <= 0.05 ? String(rounded) : days.toFixed(1).replace(/\.0$/, '');
  return lang === 'zh' ? `${val}天` : `${val}d`;
}

export function cycleKeyOf(cy: QuotaCycle | null | undefined): string {
  if (!cy) return '';
  return `${cy.start_at}:${cy.resets_at}`;
}

export function findCycleByKey(q: CodexQuota | null, key: string): QuotaCycle | null {
  if (!q || !key || !Array.isArray(q.cycles)) return null;
  return q.cycles.find((c) => cycleKeyOf(c) === key) ?? null;
}

function findCurrentCycleKey(cycles: QuotaCycle[], current: QuotaLimit | null): string {
  if (!current) return '';
  const exact = cycles.find(
    (c) => c.resets_at === current.resets_at && c.start_at === current.start_at && c.ended_at == null
  );
  if (exact) return cycleKeyOf(exact);
  const sameStartOpen = [...cycles]
    .reverse()
    .find((c) => c.start_at === current.start_at && c.ended_at == null);
  if (sameStartOpen) return cycleKeyOf(sameStartOpen);
  const openMatch = [...cycles]
    .reverse()
    .find((c) => Math.abs(c.resets_at - current.resets_at) <= 120_000 && c.ended_at == null && !c.early_reset);
  if (openMatch) return cycleKeyOf(openMatch);
  const fallback = [...cycles].reverse().find((c) => Math.abs(c.resets_at - current.resets_at) <= 120_000);
  return fallback ? cycleKeyOf(fallback) : '';
}

function isEarlyCycle(cy: QuotaCycle): boolean {
  return Boolean(cy.early_reset) || cy.reset_reason === 'manual' || cy.reset_reason === 'early';
}

function formatSegSpan(startMs: number, endMs: number): string {
  const a = isNum(startMs) ? new Date(startMs) : null;
  const b = isNum(endMs) ? new Date(endMs) : null;
  if (!a && !b) return '—';
  const hm = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const dm = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
  if (!a && b) return `${dm(b)} ${hm(b)}`;
  if (a && !b) return `${dm(a)} ${hm(a)}`;
  if (!a || !b) return '—';
  const sameDay = a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
  return sameDay ? `${dm(a)} ${hm(a)}–${hm(b)}` : `${dm(a)} ${hm(a)}–${dm(b)} ${hm(b)}`;
}

export function pickDefaultSegIndex(segments: QuotaSegment[] | undefined): number {
  if (!Array.isArray(segments) || segments.length === 0) return -1;
  let bestSurgeIdx = -1;
  let bestSurgeRatio = -1;
  let lastValuedIdx = -1;
  for (let i = 0; i < segments.length; i += 1) {
    const s = segments[i];
    if (!s) continue;
    if (s.kind === 'surge' && isNum(s.burn_ratio) && s.burn_ratio > bestSurgeRatio) {
      bestSurgeRatio = s.burn_ratio;
      bestSurgeIdx = i;
    }
    if (isNum(s.implied_weekly_usd) && s.implied_weekly_usd > 0) {
      lastValuedIdx = i;
    }
  }
  if (bestSurgeIdx >= 0) return bestSurgeIdx;
  if (lastValuedIdx >= 0) return lastValuedIdx;
  return segments.length - 1;
}

export function renderSegmentFootHtml(
  seg: QuotaSegment | undefined,
  totalSegs: number,
  t: Translator,
  _lang: AppState['lang'] = 'en'
): string {
  if (!seg) return `<span class="sf-empty">${esc(t('cycleDrillNoSegs'))}</span>`;
  const span = formatSegSpan(seg.start_at, seg.end_at);
  const usedStr = fmtPctNum(num(seg.used_delta) * 100);
  if (seg.kind === 'external') {
    return `<span class="sf-val is-ext"><span class="seg-foot-val">${esc(t('cycleDrillExternal'))}</span></span>`
      + '<span class="sf-tag"></span>'
      + `<span class="sf-span">${esc(span)}</span>`
      + `<span class="sf-spend"><span class="sf-used">${esc(t('cycleDrillUsed', usedStr))}</span></span>`
      + '<span class="sf-conc"></span>';
  }
  let valInner = '<span class="seg-foot-val dim">&mdash;</span>';
  if (isNum(seg.implied_weekly_usd) && seg.implied_weekly_usd > 0) {
    const ratioStr = isNum(seg.burn_ratio) ? seg.burn_ratio.toFixed(1).replace(/\.0$/, '') : '';
    const badge = seg.kind === 'surge' && ratioStr
      ? `<span class="seg-foot-surge">${esc(t('cycleDrillSurge', ratioStr))}</span>`
      : '';
    valInner = `<span class="seg-foot-val">${esc(fmtUsd(seg.implied_weekly_usd))}</span>${badge}`;
  }
  const tagText = seg.is_gap
    ? t('cycleDrillGap')
    : ((seg.one_sample || (totalSegs === 1 && !seg.low_confidence))
      ? t('cycleDrillOneSample')
      : (seg.low_confidence ? t('cycleDrillLowSample') : ''));
  const spendStr = fmtCost(seg.cost_usd, Boolean(seg.cost_partial)) || fmtUsd(seg.cost_usd || 0);
  const concText = seg.peak_concurrency > 0
    ? t('cycleDrillConc', seg.peak_concurrency, seg.p90_concurrency || 0)
    : '';
  return `<span class="sf-val">${valInner}</span>`
    + `<span class="sf-tag">${tagText ? `<span class="seg-foot-gap">${esc(tagText)}</span>` : ''}</span>`
    + `<span class="sf-span">${esc(span)}</span>`
    + `<span class="sf-spend"><span class="sf-cost">${esc(spendStr)}</span><span class="sf-sep" aria-hidden="true">·</span><span class="sf-used">${esc(t('cycleDrillUsed', usedStr))}</span></span>`
    + `<span class="sf-conc">${concText ? esc(concText) : ''}</span>`;
}

export function renderDrillHeaderHtml(cy: QuotaCycle, poolRefVal: number, t: Translator): string {
  const dateLabel = isNum(cy.start_at) ? shortDate(cy.start_at) : '—';
  const refBase = (isNum(cy.segment_baseline_usd) && cy.segment_baseline_usd > 0 ? cy.segment_baseline_usd : 0)
    || poolRefVal
    || 0;
  const compactUsd = (v: number) => (v >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : fmtUsd(v));
  const navHtml = '<span class="wcy-drill-nav">'
    + `<button type="button" class="icon-btn cy-back-btn" data-cy-back aria-label="${esc(t('cycleDrillBack'))}" title="${esc(t('cycleDrillBack'))}">${CHEV_LEFT_SVG}</button>`
    + `<span class="cy-drill-title">${esc(t('cycleDrillTitle', dateLabel))}</span>`
    + '</span>';
  const statBits: string[] = [];
  if (isNum(cy.capacity_usd) && cy.capacity_usd > 0) {
    statBits.push(`<span>${esc(t('cycleDrillAvg', compactUsd(cy.capacity_usd)))}</span>`);
  }
  if (refBase > 0) {
    statBits.push(`<span>${esc(t('cycleDrillBase', compactUsd(refBase)))}</span>`);
  }
  const statsHtml = statBits.length > 0
    ? `<span class="wcy-drill-stats">${statBits.join('<span class="wcy-sep" aria-hidden="true">·</span>')}</span>`
    : '';
  return `<div class="wcy-head-drill num">${navHtml}${statsHtml}</div>`;
}

export function renderCycleDrillHtml(
  cy: QuotaCycle,
  poolRefVal = 0,
  activeIdx = -1,
  t: Translator,
  lang: AppState['lang'] = 'en'
): string {
  const segs = Array.isArray(cy.segments) ? cy.segments : [];
  if (segs.length === 0) {
    return `<div class="seg-empty">${esc(t('cycleDrillNoSegs'))}</div>`;
  }
  const selIdx = activeIdx >= 0 && activeIdx < segs.length ? activeIdx : pickDefaultSegIndex(segs);
  const baseVal = (isNum(cy.segment_baseline_usd) && cy.segment_baseline_usd > 0 ? cy.segment_baseline_usd : 0)
    || poolRefVal
    || 0;
  let maxY = baseVal > 0 ? baseVal : 0;
  for (const s of segs) {
    if (s && isNum(s.implied_weekly_usd) && s.implied_weekly_usd > maxY) {
      maxY = s.implied_weekly_usd;
    }
  }
  const totalDelta = segs.reduce((acc, s) => acc + Math.max(0.005, num(s?.used_delta)), 0) || segs.length;
  const refBottomPct = maxY > 0 && baseVal > 0 ? Math.max(2, Math.min(98, (baseVal / maxY) * 100)) : null;
  const refLine = refBottomPct !== null
    ? `<div class="seg-ref-line" style="bottom:${refBottomPct.toFixed(1)}%" aria-hidden="true"></div>`
    : '';

  const bars = segs.map((s, idx) => {
    const flexW = Math.max(8, (Math.max(0.005, num(s.used_delta)) / totalDelta) * 100);
    const hasVal = isNum(s.implied_weekly_usd) && s.implied_weekly_usd > 0 && maxY > 0;
    const hPct = hasVal && s.implied_weekly_usd != null
      ? Math.max(6, Math.min(100, (s.implied_weekly_usd / maxY) * 100))
      : (s.kind === 'external' ? 100 : 12);
    const cls = ['sbar'];
    if (s.kind === 'external') cls.push('is-ext');
    else if (s.kind === 'surge') cls.push('is-surge');
    else if (s.kind === 'slow') cls.push('is-slow');
    if (idx === selIdx) cls.push('is-active');
    const ratioStr = s.kind === 'surge' && isNum(s.burn_ratio) ? s.burn_ratio.toFixed(1).replace(/\.0$/, '') : '';
    const tagHtml = ratioStr && hPct >= 18 ? `<span class="sbar-tag">${esc(ratioStr)}×</span>` : '';
    const tipParts = [formatSegSpan(s.start_at, s.end_at)];
    if (s.kind === 'external') tipParts.push(t('cycleDrillExternal'));
    else if (hasVal) tipParts.push(fmtUsd(s.implied_weekly_usd));
    tipParts.push(t('cycleDrillUsed', fmtPctNum(num(s.used_delta) * 100)));
    if (s.peak_concurrency > 0) tipParts.push(t('cycleDrillConc', s.peak_concurrency, s.p90_concurrency || 0));
    return `<div class="${cls.join(' ')}" data-seg-idx="${idx}" tabindex="0" role="button" style="flex:${flexW.toFixed(2)} 1 0" aria-label="${esc(tipParts.join(' · '))}">`
      + `<div class="sbar-fill" style="height:${hPct.toFixed(1)}%">${tagHtml}</div></div>`;
  }).join('');

  const fmtX = (ms: number) => {
    if (!isNum(ms)) return '';
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };
  const xHtml = `<div class="seg-x"><span>${esc(fmtX(segs[0].start_at))}</span><span>${esc(fmtX(segs[segs.length - 1].end_at))}</span></div>`;
  const yHtml = maxY > 0
    ? `<div class="seg-y" aria-hidden="true"><span>${esc(fmtAxisUsd(maxY))}</span><span>${esc(fmtAxisUsd(maxY / 2))}</span><span>0</span></div>`
    : '<div class="seg-y" aria-hidden="true"></div>';
  const footHtml = `<div class="seg-foot num">${renderSegmentFootHtml(segs[selIdx], segs.length, t, lang)}</div>`;
  return `<div class="seg-chart">${xHtml}${yHtml}<div class="seg-plot">${refLine}${bars}</div></div>${footHtml}`;
}

function toHexByte(n: number): string {
  return Math.round(n).toString(16).padStart(2, '0');
}

function quotaColor(fraction: number): string {
  const x = Math.min(1, Math.max(0, fraction));
  for (let i = 1; i < QUOTA_COLOR_STOPS.length; i += 1) {
    const [x0, c0] = QUOTA_COLOR_STOPS[i - 1];
    const [x1, c1] = QUOTA_COLOR_STOPS[i];
    if (x <= x1) {
      const ratio = x1 > x0 ? (x - x0) / (x1 - x0) : 0;
      const r = c0[0] + ratio * (c1[0] - c0[0]);
      const g = c0[1] + ratio * (c1[1] - c0[1]);
      const b = c0[2] + ratio * (c1[2] - c0[2]);
      return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    }
  }
  const last = QUOTA_COLOR_STOPS[QUOTA_COLOR_STOPS.length - 1][1];
  return `#${toHexByte(last[0])}${toHexByte(last[1])}${toHexByte(last[2])}`;
}

function fmtUsd(v: number | null | undefined): string {
  if (!isNum(v)) return '';
  if (v > 0 && v < 0.01) return '<$0.01';
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtAxisUsd(v: number): string {
  if (!isNum(v) || v <= 0) return '0';
  if (v >= 1000) return `$${(v / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (v >= 10) return `$${Math.round(v)}`;
  return `$${v.toFixed(1).replace(/\.0$/, '')}`;
}

function fmtPctNum(p: number | null | undefined): string {
  if (!isNum(p) || p <= 0) return '0%';
  if (p < 0.1) return '<0.1%';
  if (p >= 100) return `${Math.round(p)}%`;
  const s = p.toFixed(1);
  return `${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
}

function fmtDeltaPct(p: number | null | undefined): string {
  if (!isNum(p)) return '';
  const r = Math.round(p * 10) / 10;
  if (r === 0) return '0%';
  const sign = r > 0 ? '+' : '-';
  const abs = Math.abs(r);
  if (abs >= 100) return `${sign}${Math.round(abs)}%`;
  const s = abs.toFixed(1);
  return `${sign}${s.endsWith('.0') ? s.slice(0, -2) : s}%`;
}

function deltaLevel(p: number | null | undefined): string {
  if (!isNum(p)) return '';
  const r = Math.round(p * 10) / 10;
  if (r <= -10) return 'crit';
  if (r < 0) return 'warn';
  if (r > 0) return 'ok';
  return '';
}

function limitLevel(remainingPct: number): string {
  if (remainingPct <= 10) return 'crit';
  if (remainingPct <= 30) return 'warn';
  return '';
}

function shortDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtClock(ms: number, lang: AppState['lang']): string {
  return new Date(ms).toLocaleTimeString(localeFor(lang), {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function snapZero(v: number): number {
  return Math.abs(v) < 1e-6 ? 0 : Math.max(0, v);
}

function formatEffortHint(levels: string[] | undefined): string {
  if (!Array.isArray(levels) || levels.length === 0) return '';
  const names = levels.map((lv) => EFFORT_SHORT[lv.toLowerCase()] || lv);
  if (names.length <= 3) return names.join(' · ');
  return `${names[0]} – ${names[names.length - 1]}`;
}

function renderVolumeDotRows(
  entries: Array<{ backend: 'codex' | 'dsh'; label: string; tokens: number }>,
  totalTokens: number,
  emptyLabel: string,
  lang: AppState['lang'],
  switchHint: string,
): string {
  const valid = entries.filter((e) => e.tokens > 0);
  if (valid.length === 0 || totalTokens <= 0) {
    return `<p class="meta">${esc(emptyLabel)}</p>`;
  }
  const loc = localeFor(lang);
  return [
    '<div class="vol-list">',
    ...valid.map((e) => {
      const f = Math.min(1, Math.max(0, e.tokens / totalTokens));
      const lit = Math.max(1, Math.round(f * 20));
      const pct = Math.round(f * 100);
      let dots = '';
      for (let i = 0; i < 20; i += 1) {
        dots += i < lit ? '<i class="on"></i>' : '<i></i>';
      }
      return [
        `<button type="button" class="vol-item is-clickable" data-stats-engine="${esc(e.backend)}" title="${esc(switchHint)}">`,
        '  <div class="vol-head">',
        `    <span class="ellipsis vol-name">${esc(e.label)}</span>`,
        `    <span class="num" title="${esc(e.tokens.toLocaleString(loc))} tokens"><b>${esc(fmtCompactTokens(e.tokens))}</b><span class="dim"> · ${esc(pct)}%</span></span>`,
        '  </div>',
        `  <div class="meter dot-row vol-dots" style="--mc:var(--accent)" aria-hidden="true">${dots}</div>`,
        '</button>',
      ].join('\n');
    }),
    '</div>',
  ].join('\n');
}

function meterHtml(remainingPct: number, name: string): string {
  const f = Math.min(1, Math.max(0, remainingPct / 100));
  const on = f > 0 ? Math.max(1, Math.round(f * 20)) : 0;
  const color = quotaColor(f);
  let dots = '';
  for (let i = 0; i < 20; i += 1) {
    dots += i < on ? '<i class="on"></i>' : '<i></i>';
  }
  return `<div class="meter dot-row" style="--mc:${color}" role="progressbar" aria-label="${esc(name)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(remainingPct)}">${dots}</div>`;
}

function renderLimit(
  w: QuotaLimit,
  title: string,
  showValuation: boolean,
  t: Translator,
  lang: AppState['lang']
): string {
  const left = Math.min(100, Math.max(0, w.remaining_percent));
  const minutes = Math.ceil((w.resets_at - Date.now()) / 60_000);
  const countdown = minutes <= 0
    ? t('resetPassed')
    : t('resetInFull', t('quotaTimeLeft', Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60));
  const resetTitle = new Date(w.resets_at).toLocaleString(localeFor(lang));
  const lvl = limitLevel(left);

  let valuationHtml = '';
  if (showValuation && (w.spend_usd != null || w.capacity_usd != null)) {
    const leftTxt = w.spend_usd != null ? t('cycleSpent', fmtUsd(w.spend_usd)) : '';
    const rightBase = w.capacity_usd != null ? t('weeklyEstValue', fmtUsd(w.capacity_usd)) : '';
    const deltaVal = w.previous_change_pct ?? null;
    const dStr = fmtDeltaPct(deltaVal);
    const dLvl = deltaLevel(deltaVal);
    const tipParts: string[] = [t(w.cost_partial ? 'partialCost' : 'cycleSpendTip')];
    if (isNum(w.previous_change_pct)) tipParts.push(`${t('vsLast')} ${fmtDeltaPct(w.previous_change_pct)}`);
    if (isNum(w.peak_change_pct)) tipParts.push(`${t('vsPeak')} ${fmtDeltaPct(w.peak_change_pct)}`);
    const deltaHtml = dStr
      ? `<span class="wdelta${dLvl ? ` ${dLvl}` : ''}" title="${esc(tipParts.join(' · '))}">${esc(dStr)}</span>`
      : '';
    valuationHtml = `<div class="wbudget-val num" title="${esc(tipParts.join(' · '))}">`
      + `<span>${esc(leftTxt)}</span>`
      + `<span>${esc(rightBase)}${deltaHtml}</span>`
      + '</div>';
  }

  return `<div class="limit${lvl ? ` ${lvl}` : ''}">`
    + '<div class="limit-head">'
    + `<span>${esc(title)} · ${esc(t('usedPct', fmtPctNum(w.used_percent)))}</span>`
    + `<span class="num" title="${esc(resetTitle)}">${esc(countdown)}</span>`
    + '</div>'
    + `<div class="limit-body">${meterHtml(left, title)}<div class="limit-pct num">${esc(fmtPctNum(left))}<span class="lbl">${esc(t('remaining'))}</span></div></div>`
    + valuationHtml
    + '</div>';
}

function renderModelChip(m: ModelCatalogEntry): string {
  const hint = formatEffortHint(m.supported_reasoning_levels);
  return `<span class="tag" title="${esc(m.slug)}">${esc(m.display_name || m.slug)}${hint ? `<span class="dim">${esc(hint)}</span>` : ''}</span>`;
}

function getCodexAccountDotClass(acct: CodexAccountEntry, now: number): string {
  if (!acct.enabled) return '';
  if (acct.cooldown_until && acct.cooldown_until > now) return 'is-warn';
  const q = acct.last_quota;
  if (q && !q.unlimited && !q.has_credits) {
    const fhExhausted = q.five_hour && q.five_hour.used_percent >= 100 && q.five_hour.resets_at > now;
    const wkExhausted = q.weekly && q.weekly.used_percent >= 100 && q.weekly.resets_at > now;
    if (fhExhausted || wkExhausted) return 'is-err';
  }
  return 'is-ok';
}

function renderCodexAccountPills(state: AppState, selectedAcctId: string): string {
  const poolAccounts = [...(state.codexAccounts ?? [])].sort((a, b) => a.order - b.order);
  if (poolAccounts.length <= 1) return '';
  const now = Date.now();
  return [
    '<div class="scheme-pills stats-acct-pills" role="tablist" data-testid="stats-codex-account-switcher">',
    ...poolAccounts.map((acct) => {
      const name = acct.label || acct.email || acct.account_id || acct.id;
      const active = acct.id === selectedAcctId;
      const dotCls = getCodexAccountDotClass(acct, now);
      return `  <button type="button" class="scheme-pill stats-acct-pill" role="tab" data-action="select-quota-account" data-account-id="${esc(acct.id)}" aria-pressed="${active}" aria-selected="${active}" title="${esc(acct.email || name)}"><span class="conc-dot ${dotCls}" aria-hidden="true"></span><span class="ellipsis">${esc(name)}</span></button>`;
    }),
    '</div>',
  ].join('\n');
}

function renderQuotaSection(
  q: CodexQuota,
  state: AppState,
  t: Translator,
  lang: AppState['lang'],
  isFirst = true,
  customTitle?: string,
  showAccountPills = false,
): string {
  const plan = q.plan_type
    ? (Object.hasOwn(PLAN_NAMES, q.plan_type) ? PLAN_NAMES[q.plan_type] : q.plan_type)
    : '';
  const hasVisibleCredit = q.credits?.unlimited
    || (q.credits?.balance != null && Number(q.credits.balance) > 0);
  const creditPart = hasVisibleCredit
    ? (q.credits?.unlimited ? t('unlimited') : `${t('credits')} ${q.credits?.balance}`)
    : '';
  const metaBits = [
    plan,
    creditPart,
    q.observed_at != null ? fmtClock(q.observed_at, lang) : '',
  ].filter(Boolean);
  const metaTip = q.observed_at != null
    ? `${t('quotaAsOf')} · ${new Date(q.observed_at).toLocaleString(localeFor(lang))}`
    : '';
  const availCards = q.reset_credits && q.reset_credits.available_count > 0
    ? q.reset_credits.available_count
    : 0;
  let resetCardHtml = '';
  if (availCards > 0) {
    const firstCard = q.reset_credits?.credits.find((c) => c.status === 'available')
      ?? q.reset_credits?.credits[0];
    const cardTitle = firstCard?.title || t('resetCardBadge', availCards);
    const expiresStr = firstCard?.expires_at
      ? new Date(firstCard.expires_at).toLocaleDateString(localeFor(lang))
      : '';
    const cardTip = t('resetCardTip', cardTitle, expiresStr);
    resetCardHtml = `<span class="reset-card-pill" data-testid="reset-card-badge" title="${esc(cardTip)}">${esc(t('resetCardBadge', availCards))}</span>`;
  }
  const wake = state.wakeState;
  const wakeModelName = wake?.model?.display_name || '';
  const autoOn = Boolean(wake?.auto);
  const isWaking = Boolean(wake?.in_flight);
  const wakeTipParts = [t('wakeAutoTip', wakeModelName)];
  if (wake?.last_success_at) {
    const okMs = Date.parse(wake.last_success_at);
    if (Number.isFinite(okMs)) wakeTipParts.push(t('wakeAutoOnMeta', fmtClock(okMs, lang)));
  }
  const wakeLabel = isWaking
    ? `<span class="spin" aria-hidden="true"></span><span>${esc(t('wakeBusy'))}</span>`
    : `<span>${esc(t('wakeAuto'))}</span>`;
  const wakeToggleHtml = q.weekly
    ? `<button type="button" class="wake-toggle" role="switch" aria-checked="${autoOn}" data-wake-toggle="codex" data-testid="codex-wake-toggle" title="${esc(wakeTipParts.join(' · '))}"${state.wakeToggleBusy || isWaking ? ' disabled' : ''}>${wakeLabel}<i class="switch-track" aria-hidden="true"></i></button>`
    : '';
  const headRight = resetCardHtml || metaBits.length > 0 || wakeToggleHtml
    ? `<div class="stats-head-right">${resetCardHtml}${metaBits.length > 0 ? `<span class="meta num stats-head-meta" title="${esc(metaTip)}">${esc(metaBits.join(' · '))}</span>` : ''}${wakeToggleHtml}</div>`
    : '';

  const limitsHtml = [
    q.weekly ? renderLimit(q.weekly, t('weeklyLimit'), true, t, lang) : '',
    q.five_hour ? renderLimit(q.five_hour, t('shortLimit'), false, t, lang) : '',
  ].filter(Boolean).join('');
  const wakeErrText = state.wakeNotice || (!isWaking && wake?.auto && wake.last_error ? t('wakeFail', wake.last_error) : '');
  const wakeErrHtml = wakeErrText ? `<div class="wake-note err">${esc(wakeErrText)}</div>` : '';

  const models = Array.isArray(q.models_catalog)
    ? [...q.models_catalog].sort((a, b) => compareModelSlugs(a.slug, b.slug))
    : [];
  const visible = visibleModelCount(models.map((m) => m.slug), MODEL_VISIBLE);
  const shownModels = models.slice(0, visible);
  const hiddenModels = models.slice(visible);
  const modelsHtml = models.length > 0
    ? '<div class="stats-sub-block quota-models">'
      + `<h3 class="stats-sub-title">${esc(t('modelCatalog'))}</h3>`
      + `<div class="tags">${shownModels.map(renderModelChip).join('')}</div>`
      + (hiddenModels.length > 0
        ? `<details class="more"><summary>${CHEV}<span>${esc(t('moreModels', hiddenModels.length))}</span></summary><div class="tags">${hiddenModels.map(renderModelChip).join('')}</div></details>`
        : '')
      + '</div>'
    : '';

  const selectedAcctId = q.account_id || state.selectedQuotaAccountId || state.codexActiveAccountId || (state.codexAccounts ?? [])[0]?.id || '';
  const accountPillsHtml = showAccountPills ? renderCodexAccountPills(state, selectedAcctId) : '';

  const sectionTitle = customTitle || t('quotaTitle');
  return [
    `<section class="${isFirst ? 'stats-sec stats-sec-first pool' : 'stats-sec pool'}" aria-label="${esc(sectionTitle)}">`,
    '  <div class="stats-sec-head">',
    `    <div class="pool-label ellipsis">${esc(sectionTitle)}</div>`,
    headRight ? `    ${headRight}` : '',
    '  </div>',
    accountPillsHtml,
    limitsHtml || `<p class="meta" style="margin-top:12px">${esc(t('noQuota'))}</p>`,
    wakeErrHtml,
    modelsHtml,
    '</section>',
  ].filter(Boolean).join('\n');
}

function cycleHeatLevel(val: number, maxVal: number): number {
  if (!isNum(val) || val <= 0 || !isNum(maxVal) || maxVal <= 0) return 0;
  const r = val / maxVal;
  return r >= 0.85 ? 4 : r >= 0.6 ? 3 : r >= 0.35 ? 2 : 1;
}

function cycleBarRows(cols: number): number {
  return Math.max(BAR_ROWS_MIN, Math.min(BAR_ROWS_MAX, Math.round(cols * BAR_ASPECT_RATIO)));
}

function cycleBarXAxis(cols: number, shown: QuotaCycle[], modeCls: string): string {
  if (shown.length === 0) return '';
  const startCol = cols - shown.length + 1;
  let ticks = '';
  if (cols <= 10) {
    for (let i = 0; i < shown.length; i += 1) {
      ticks += `<span class="ax c" style="grid-column:${startCol + i}">${esc(shortDate(shown[i].start_at))}</span>`;
    }
  } else if (cols <= 18) {
    const rightCol = Math.max(1, cols - 1);
    if (shown.length >= 2 && rightCol - startCol >= 3) {
      ticks += `<span class="ax" style="grid-column:${startCol} / span 2">${esc(shortDate(shown[0].start_at))}</span>`;
      if (rightCol - startCol >= 6) {
        const step = Math.max(3, Math.ceil(shown.length / 3));
        for (let i = step; i < shown.length - 1; i += step) {
          const col = startCol + i;
          if (col + 2 > rightCol - 1) break;
          ticks += `<span class="ax" style="grid-column:${col} / span 2">${esc(shortDate(shown[i].start_at))}</span>`;
        }
      }
    }
    ticks += `<span class="ax r" style="grid-column:${rightCol} / span ${Math.min(2, cols)}">${esc(shortDate(shown[shown.length - 1].start_at))}</span>`;
  } else {
    const rightCol = Math.max(1, cols - 3);
    if (shown.length >= 2 && rightCol - startCol >= 4) {
      ticks += `<span class="ax" style="grid-column:${startCol} / span 4">${esc(shortDate(shown[0].start_at))}</span>`;
      if (shown.length >= 12) {
        const step = Math.max(6, Math.ceil(shown.length / 4));
        for (let i = step; i < shown.length - 1; i += step) {
          const col = startCol + i;
          if (col + 4 > rightCol - 1) break;
          ticks += `<span class="ax" style="grid-column:${col} / span 4">${esc(shortDate(shown[i].start_at))}</span>`;
        }
      }
    }
    ticks += `<span class="ax r" style="grid-column:${rightCol} / span ${Math.min(4, cols)}">${esc(shortDate(shown[shown.length - 1].start_at))}</span>`;
  }
  return ticks ? `<div class="cy-x${modeCls ? ` ${modeCls}` : ''}" style="--cols:${cols}">${ticks}</div>` : '';
}

function renderCycleQuotaStrip(
  shown: QuotaCycle[],
  current: QuotaLimit | null,
  curKey: string,
  t: Translator
): string {
  if (shown.length === 0) return '';
  let count = 0;
  let usedPct = 0;
  let hasCurrent = false;
  let currentRemPct = 0;
  let closedCount = 0;
  let closedUsedPct = 0;

  for (const cy of shown) {
    const isCurrent = Boolean(curKey && cycleKeyOf(cy) === curKey);
    const u = Math.min(100, Math.max(0, isCurrent && current ? current.used_percent : cy.used_percent));
    const r = Math.max(0, Math.min(100 - u, isCurrent && current ? current.remaining_percent : 100 - u));
    count += 1;
    usedPct += u;
    if (isCurrent) {
      hasCurrent = true;
      currentRemPct += r;
    } else {
      closedCount += 1;
      closedUsedPct += u;
    }
  }
  if (count === 0) return '';

  const totalPct = count * 100;
  const used = snapZero(Math.min(totalPct, usedPct));
  const curRem = hasCurrent ? snapZero(Math.min(totalPct - used, currentRemPct)) : null;
  const pastUnused = snapZero(totalPct - used - (curRem ?? 0));
  const closedUtilPct = closedCount > 0 ? snapZero((closedUsedPct / (closedCount * 100)) * 100) : null;

  const usedStr = fmtPctNum(used);
  const totalStr = fmtPctNum(totalPct);
  const curStr = hasCurrent && curRem != null ? fmtPctNum(curRem) : '—';
  const unusedStr = closedCount > 0 ? fmtPctNum(pastUnused) : '—';

  const tipParts: string[] = [t('cycleQuotaTip', count, totalStr, usedStr)];
  if (hasCurrent) tipParts.push(t('cycleQuotaTipCur', curStr));
  if (closedCount > 0 && closedUtilPct != null) {
    tipParts.push(t('cycleQuotaTipPast', unusedStr, closedCount, fmtPctNum(closedUtilPct)));
  }
  const unusedCls = closedCount > 0 && closedUtilPct != null
    ? (closedUtilPct <= 60 ? ' is-warn' : (pastUnused < 5 ? ' is-ok' : ''))
    : ' dim';
  const unusedTitle = closedCount === 0 ? ` title="${esc(t('cycleQuotaNoPastTip'))}"` : '';
  const usedW = Math.min(100, Math.max(0, (used / totalPct) * 100));
  const curW = hasCurrent && curRem != null
    ? Math.min(100 - usedW, Math.max(0, (curRem / totalPct) * 100))
    : 0;

  return `<div class="cy-quota num" title="${esc(tipParts.join(' · '))}">`
    + '<div class="cy-q-grid">'
    + `<div class="cy-q-item"><div class="cy-q-lbl">${esc(t('cycleQuotaUsedTotal'))}</div><div class="cy-q-val"><b>${esc(usedStr)}</b><span class="dim"> / ${esc(totalStr)}</span></div></div>`
    + `<div class="cy-q-item"><div class="cy-q-lbl">${esc(t('currentLeft'))}</div><div class="cy-q-val${hasCurrent ? '' : ' dim'}"><b>${esc(curStr)}</b></div></div>`
    + `<div class="cy-q-item"${unusedTitle}><div class="cy-q-lbl">${esc(t('pastUnused'))}</div><div class="cy-q-val${unusedCls}"><b>${esc(unusedStr)}</b></div></div>`
    + '</div>'
    + `<div class="cy-q-bar" aria-hidden="true">${usedW > 0 ? `<span class="cy-q-used" style="width:${usedW.toFixed(2)}%"></span>` : ''}${curW > 0 ? `<span class="cy-q-cur" style="width:${curW.toFixed(2)}%"></span>` : ''}</div>`
    + '</div>';
}

function renderCyclesSection(
  q: CodexQuota,
  state: AppState,
  t: Translator,
  customTitle?: string,
): string {
  const sectionTitle = customTitle || t('cycleTitle');
  const range = state.cycleRange;
  const lang = state.lang;
  const now = new Date();
  const start = range === '1m'
    ? +new Date(now.getFullYear(), now.getMonth(), 1)
    : range === '3m'
      ? +new Date(now.getFullYear(), now.getMonth() - 3, now.getDate() + 1)
      : -Infinity;
  const current = q.weekly && q.weekly.resets_at > +now ? q.weekly : null;
  const curKey = findCurrentCycleKey(q.cycles, current);
  const cycles = q.cycles.filter((c) => (
    cycleKeyOf(c) === curKey || ((c.ended_at ?? c.resets_at) > start && c.start_at <= +now)
  ));
  const shown = cycles.slice(-BAR_COLS_ALL_MAX);

  const buttons = ([['1m', 'monthRange'], ['3m', 'quarterRange'], ['all', 'allRange']] as const)
    .map(([r, key]) => `<button type="button" class="pill" data-cycle-range="${r}" aria-selected="${range === r}" aria-pressed="${range === r}">${esc(t(key))}</button>`)
    .join('');

  if (shown.length === 0) {
    return `<section class="stats-sec wcycles" aria-label="${esc(sectionTitle)}">`
      + `<div class="stats-sec-head"><div class="pool-label">${esc(sectionTitle)}</div><div class="period-bar">${buttons}</div></div>`
      + `<p class="meta" style="margin-top:12px">${esc(t('noCycles'))}</p>`
      + '</section>';
  }

  const cols = range === 'all'
    ? Math.min(BAR_COLS_ALL_MAX, Math.max(BAR_COLS_ALL_MIN, shown.length))
    : range === '3m'
      ? Math.min(BAR_COLS_ALL_MAX, Math.max(BAR_COLS_M3, shown.length))
      : Math.min(BAR_COLS_ALL_MAX, Math.max(BAR_COLS_MONTH, shown.length));
  const rows = cycleBarRows(cols);
  const modeCls = cols > 32 ? 'all dense' : cols >= 19 ? 'all' : cols >= 11 ? 'm3' : '';

  let maxInRange = 0;
  let totalVal = 0;
  let valuedCount = 0;
  let earlyCount = 0;
  for (const cy of shown) {
    if (isEarlyCycle(cy)) earlyCount += 1;
    if (isNum(cy.capacity_usd) && cy.capacity_usd > 0) {
      maxInRange = Math.max(maxInRange, cy.capacity_usd);
      totalVal += cy.capacity_usd;
      valuedCount += 1;
    }
  }
  const allMax = q.cycles.reduce((m, cy) => (isNum(cy.capacity_usd) && cy.capacity_usd > 0 ? Math.max(m, cy.capacity_usd) : m), 0);
  const maxVal = maxInRange > 0 ? maxInRange : allMax;

  const isValued = (cy: QuotaCycle | null | undefined): cy is QuotaCycle => Boolean(cy && isNum(cy.capacity_usd) && cy.capacity_usd > 0);
  const curInShown = curKey ? shown.find((c) => cycleKeyOf(c) === curKey) ?? null : null;
  const refCy = isValued(curInShown)
    ? curInShown
    : isValued(current)
      ? current
      : ([...shown].reverse().find(isValued) ?? [...q.cycles].reverse().find(isValued) ?? null);
  const refKey = refCy ? cycleKeyOf(refCy) : '';
  const hasRef = Boolean(refCy && isNum(refCy.capacity_usd) && maxVal > 0);
  const refRows = hasRef && refCy && isNum(refCy.capacity_usd)
    ? Math.max(1, Math.min(rows, Math.round((refCy.capacity_usd / maxVal) * rows)))
    : 0;

  const emptyCells = '<span class="cell l0"></span>'.repeat(rows);
  const ghostCols = Math.max(0, cols - shown.length);
  let barsHtml = '';
  for (let i = 0; i < ghostCols; i += 1) {
    barsHtml += `<div class="cbar ghost" aria-hidden="true">${emptyCells}</div>`;
  }

  const loc = localeFor(lang);
  for (let i = 0; i < shown.length; i += 1) {
    const cy = shown[i];
    const cKey = cycleKeyOf(cy);
    const hasVal = isNum(cy.capacity_usd) && cy.capacity_usd > 0 && maxVal > 0;
    const isCur = Boolean(curKey && cKey === curKey);
    const isRefBar = Boolean(refKey && cKey === refKey);
    const isEarly = isEarlyCycle(cy);
    const litRows = hasVal && cy.capacity_usd != null
      ? Math.max(1, Math.min(rows, Math.round((cy.capacity_usd / maxVal) * rows)))
      : 0;
    const lvl = hasVal && cy.capacity_usd != null ? cycleHeatLevel(cy.capacity_usd, maxVal) : 0;

    let cells = '';
    for (let r = rows - 1; r >= 0; r -= 1) {
      if (hasVal && r < litRows) {
        const isShrink = hasRef && !isRefBar && r >= refRows;
        cells += `<span class="cell l${lvl}${isShrink ? ' diff-shrink' : ''}"></span>`;
      } else if (hasVal && hasRef && !isRefBar && r < refRows) {
        cells += '<span class="cell diff-grow"></span>';
      } else {
        cells += '<span class="cell l0"></span>';
      }
    }

    const badge = isCur
      ? t('currentValue')
      : (cy.reset_reason === 'manual' ? t('cycleManualReset') : (isEarly ? t('cycleEarlyMark') : ''));
    const endAt = cy.ended_at ?? cy.resets_at;
    const durStr = fmtCycleDuration(cy.cycle_duration_ms, lang);
    const tipParts = [
      badge,
      `${new Date(cy.start_at).toLocaleDateString(loc)} – ${new Date(endAt).toLocaleDateString(loc)}`,
      durStr,
      hasVal && cy.capacity_usd != null ? t('weeklyEstValue', fmtUsd(cy.capacity_usd)) : '',
      cy.spend_usd != null ? t('cycleSpent', fmtUsd(cy.spend_usd)) : '',
      t('usedPct', fmtPctNum(cy.used_percent)),
      t('cycleDrillClickHint'),
    ].filter(Boolean);
    const tip = tipParts.join(' · ');
    const colIdx = ghostCols + i;
    const oxPct = `${(((colIdx + 0.5) / cols) * 100).toFixed(1)}%`;
    barsHtml += `<div class="cbar cycle-column${isCur ? ' cur current' : ''}${isEarly ? ' is-early' : ''}${!hasVal ? ' unvalued' : ''}" data-cy-pool="codex" data-cy-key="${esc(cKey)}" data-cy-ox="${oxPct}"${cy.reset_reason ? ` data-reset-reason="${esc(cy.reset_reason)}"` : ''} role="button" tabindex="0" aria-label="${esc(tip)}" title="${esc(tip)}">${cells}</div>`;
  }

  const xHtml = cycleBarXAxis(cols, shown, modeCls);
  const yHtml = maxVal > 0
    ? `<div class="cy-y" aria-hidden="true"><span>${esc(fmtAxisUsd(maxVal))}</span><span>${esc(fmtAxisUsd(maxVal / 2))}</span><span>0</span></div>`
    : '<div class="cy-y" aria-hidden="true"></div>';

  const latest = shown[shown.length - 1];
  const peakHtml = maxVal > 0 ? `<span>${esc(t('peakValue'))} ${esc(fmtUsd(maxVal))}</span>` : '';
  const curValHtml = current && isNum(current.capacity_usd) && current.capacity_usd > 0
    ? `<span class="wcy-cur-grp"><span class="wtag">${esc(t('currentValue'))}</span><span class="wcy-cur">${esc(fmtUsd(current.capacity_usd))}</span></span>`
    : '';
  const deltaSrc = (current && isNum(current.previous_change_pct))
    ? current
    : (latest && isNum(latest.previous_change_pct))
      ? latest
      : null;
  const deltaVal = deltaSrc ? deltaSrc.previous_change_pct : null;
  let prevValued: QuotaCycle | null = null;
  if (deltaSrc) {
    const srcKey = (deltaSrc === current && curKey) ? curKey : cycleKeyOf(deltaSrc);
    const srcIdx = q.cycles.findIndex((c) => cycleKeyOf(c) === srcKey);
    const scanEnd = srcIdx >= 0 ? srcIdx : q.cycles.length;
    for (let i = scanEnd - 1; i >= 0; i -= 1) {
      const candidate = q.cycles[i];
      if (isValued(candidate)) {
        prevValued = candidate;
        break;
      }
    }
  }
  const dStr = fmtDeltaPct(deltaVal);
  const dLvl = deltaLevel(deltaVal);
  const dTip = prevValued && isNum(prevValued.capacity_usd) ? t('deltaTip', fmtUsd(prevValued.capacity_usd)) : '';
  const deltaHtml = dStr ? `<span class="wdelta${dLvl ? ` ${dLvl}` : ''}"${dTip ? ` title="${esc(dTip)}"` : ''}>${esc(dStr)}</span>` : '';
  const joinedMeta = [peakHtml, curValHtml].filter(Boolean).join('<span class="wcy-sep" aria-hidden="true">·</span>');
  const overMeta = joinedMeta || deltaHtml
    ? `<div class="wcy-head-over">${joinedMeta}${deltaHtml}</div>`
    : '';

  const summary = range === 'all'
    ? t('cycleAllResets', shown.length, earlyCount)
    : range === '3m'
      ? t('cycleInMonths', shown.length, 3, earlyCount)
      : t('cycleInMonth', shown.length, earlyCount);
  const summaryTip = valuedCount > 0
    ? t('cycleSummaryTip', fmtUsd(totalVal), fmtUsd(totalVal / valuedCount))
    : '';
  const legHtml = '<span class="cy-leg">'
    + `<span class="cy-leg-item"><span class="cell diff-shrink"></span><span>${esc(t('cycleLegShrink'))}</span></span>`
    + `<span class="cy-leg-item"><span class="cell diff-grow"></span><span>${esc(t('cycleLegGrow'))}</span></span>`
    + '</span>';
  const footHtml = `<div class="heat-foot"><span class="num"${summaryTip ? ` title="${esc(summaryTip)}"` : ''}>${esc(summary)}</span>${legHtml}</div>`;
  const quotaStripHtml = renderCycleQuotaStrip(shown, current, curKey, t);

  const drillEntry = state.cycleDrill;
  const drilledCy = drillEntry && drillEntry.cycleKey
    ? (shown.find((c) => cycleKeyOf(c) === drillEntry.cycleKey)
      ?? q.cycles.find((c) => cycleKeyOf(c) === drillEntry.cycleKey)
      ?? null)
    : null;
  const isDrilled = Boolean(drilledCy);
  const refVal = (refCy && isNum(refCy.capacity_usd) ? refCy.capacity_usd : 0) || maxVal || 0;
  const oxStyle = drillEntry && drillEntry.ox ? ` style="--ox:${esc(drillEntry.ox)}"` : '';
  const drillBody = isDrilled && drilledCy
    ? renderCycleDrillHtml(drilledCy, refVal, drillEntry?.activeIdx ?? -1, t, lang)
    : '';
  const drillMeta = isDrilled && drilledCy
    ? renderDrillHeaderHtml(drilledCy, refVal, t)
    : '';
  const metaHtml = overMeta || drillMeta
    ? `<div class="wcy-pool-meta num">${overMeta}${drillMeta}</div>`
    : '';

  const overviewHtml = '<div class="cy-overview">'
    + `<div class="cy-chart">${xHtml}${yHtml}<div class="cy-cols${modeCls ? ` ${modeCls}` : ''}" style="--cols:${cols};--rows:${rows}">${barsHtml}</div></div>`
    + footHtml
    + quotaStripHtml
    + '</div>';
  const stageHtml = `<div class="cy-stage" data-ref-val="${refVal}"${oxStyle}>${overviewHtml}<div class="cy-drill" aria-hidden="${!isDrilled}">${drillBody}</div></div>`;

  return `<section class="stats-sec wcycles" aria-label="${esc(sectionTitle)}">`
    + `<div class="stats-sec-head"><div class="pool-label">${esc(sectionTitle)}</div><div class="period-bar">${buttons}</div></div>`
    + '<div class="wcycles-body">'
    + `<div class="wcy-pool${isDrilled ? ' is-drill' : ''}" data-pool="codex" style="--heat-c:var(--c-tool)">`
    + (metaHtml ? `<div class="wcy-pool-head">${metaHtml}</div>` : '')
    + stageHtml
    + '</div>'
    + '</div>'
    + '</section>';
}

function resolveDailySeries(q: CodexQuota): DailyActivity[] {
  if (Array.isArray(q.daily) && q.daily.length > 0) {
    return q.daily;
  }
  const flat: DailyActivity[] = [];
  for (const week of q.heatmap?.weeks ?? []) {
    for (const day of week) {
      if (day) flat.push({ date: day.date, tokens: day.tokens, calls: day.calls });
    }
  }
  flat.sort((a, b) => a.date.localeCompare(b.date));
  return flat;
}

function renderHeatFooter(summary: string, t: Translator): string {
  const scaleHtml = `<span class="scale"><span class="t">${esc(t('less'))}</span>${[0, 1, 2, 3, 4].map((l) => `<span class="cell l${l}"></span>`).join('')}<span class="t">${esc(t('more'))}</span></span>`;
  return `<div class="heat-foot"><span class="num">${esc(summary)}</span>${scaleHtml}</div>`;
}

function renderHeatmapToday(hoursInput: HourlyActivity[] | null, daily: DailyActivity[], t: Translator, lang: AppState['lang']): string {
  const loc = localeFor(lang);
  const hours = Array.isArray(hoursInput) && hoursInput.length > 0 ? hoursInput : null;
  if (!hours) {
    const last = daily[daily.length - 1];
    if (!last) return '';
    const active = num(last.tokens) > 0;
    const tip = t('dayVolTip', last.date, fmtCompactTokens(num(last.tokens)));
    return `<div class="heat-d7 activity-grid" data-activity-mode="today" style="grid-template-columns:1fr"><div class="d7-item today"><span class="cell l${active ? 4 : 0}" data-date="${esc(last.date)}" style="height:28px;aspect-ratio:auto" title="${esc(tip)}" aria-label="${esc(tip)}"></span></div></div>`
      + renderHeatFooter(t('activeToday', active), t);
  }
  const byH = new Map(hours.map((h) => [num(h.hour), h]));
  const vals: number[] = [];
  for (let h = 0; h < 24; h += 1) vals.push(num(byH.get(h)?.tokens));
  const level = makeHeatScale(vals);
  let html = '<span class="ax" style="grid-row:1;grid-column:2 / span 2">00</span>'
    + '<span class="ax" style="grid-row:1;grid-column:8 / span 2">06</span>'
    + '<span class="ax r" style="grid-row:1;grid-column:12 / span 2">11</span>'
    + `<span class="ax row-lbl" style="grid-row:2;grid-column:1">${esc(t('am'))}</span>`
    + `<span class="ax row-lbl" style="grid-row:3;grid-column:1">${esc(t('pm'))}</span>`;
  let active = 0;
  for (let h = 0; h < 24; h += 1) {
    const e = byH.get(h) || { hour: h, tokens: 0, calls: 0 };
    if (num(e.tokens) > 0) active += 1;
    const r = h < 12 ? 2 : 3;
    const c = (h % 12) + 2;
    const h1 = pad2(h);
    const h2 = pad2(h + 1);
    const tip = t('hourVolTip', h1, h2, num(e.tokens).toLocaleString(loc));
    html += `<span class="cell l${level(num(e.tokens))}" data-hour="${h}" style="grid-row:${r};grid-column:${c}" title="${esc(tip)}" aria-label="${esc(tip)}"></span>`;
  }
  html += '<span class="ax" style="grid-row:4;grid-column:2 / span 2">12</span>'
    + '<span class="ax" style="grid-row:4;grid-column:8 / span 2">18</span>'
    + '<span class="ax r" style="grid-row:4;grid-column:12 / span 2">23</span>';
  return `<div class="heat heat-hours activity-grid" data-activity-mode="today">${html}</div>`
    + renderHeatFooter(t('activeHours', active), t);
}

function renderHeatmapD7(daily: DailyActivity[], t: Translator, lang: AppState['lang']): string {
  const loc = localeFor(lang);
  const slice = daily.slice(-7);
  if (slice.length === 0) return '';
  const level = makeHeatScale(slice.map((d) => num(d.tokens)));
  const wd = t('weekdaysShort').split(' ');
  let active = 0;
  const tiles = slice.map((e, i) => {
    const dt = parseDay(e.date);
    const isToday = i === slice.length - 1;
    if (num(e.tokens) > 0) active += 1;
    const w = Number.isNaN(dt.getTime()) ? '' : (wd[dt.getDay()] ?? '');
    const dayNum = Number.isNaN(dt.getTime()) ? '' : String(dt.getDate());
    const tip = t('dayVolTip', `${e.date} ${w}`.trim(), num(e.tokens).toLocaleString(loc));
    return `<div class="d7-item${isToday ? ' today' : ''}" title="${esc(tip)}">`
      + `<span class="cell l${level(num(e.tokens))}" data-date="${esc(e.date)}" aria-label="${esc(tip)}"></span>`
      + `<span class="d7-lbl">${esc(w)}<b>${esc(dayNum)}</b></span>`
      + '</div>';
  }).join('');
  return `<div class="heat-d7 activity-grid" data-activity-mode="7d">${tiles}</div>`
    + renderHeatFooter(t('activeDaysOf', active, slice.length), t);
}

function renderHeatmapD30(q: CodexQuota | null, daily: DailyActivity[], t: Translator, lang: AppState['lang']): string {
  const loc = localeFor(lang);
  const wd = t('weekdaysShort').split(' ');
  if (daily.length === 0 && q && q.heatmap.weeks.length > 0) {
    const heatHeaders = wd
      .map((d, c) => `<span class="ax wd" style="grid-row:1;grid-column:${c + 2}">${esc(d)}</span>`)
      .join('');
    const heatRows = q.heatmap.weeks.map((week, wIdx) => {
      const dates = week.flatMap((day) => (day ? [day.date] : [])).sort();
      const wkLbl = dates[0] ? shortDate(+new Date(`${dates[0]}T12:00:00`)) : '';
      const cells = week.map((day, cIdx) => {
        const style = `grid-row:${wIdx + 2};grid-column:${cIdx + 2}`;
        if (!day) return `<span class="cell future heat-blank" style="${style}"></span>`;
        const tip = t('dayVolTip', day.date, day.tokens.toLocaleString(loc));
        return `<span class="cell l${day.level}" style="${style}" data-date="${esc(day.date)}" title="${esc(tip)}" aria-label="${esc(tip)}"></span>`;
      }).join('');
      return `<span class="ax wk" style="grid-row:${wIdx + 2};grid-column:1">${esc(wkLbl)}</span>${cells}`;
    }).join('');
    return `<div class="heat heat-d30 activity-grid" data-activity-mode="30d">${heatHeaders}${heatRows}</div>`
      + renderHeatFooter(t('activeDaysOf', q.heatmap.active_days, 30), t);
  }
  if (daily.length === 0) return '';

  const byDay = new Map(daily.map((d) => [d.date, d]));
  const end = parseDay(daily[daily.length - 1].date);
  if (Number.isNaN(end.getTime())) return '';
  const minDay = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 29);
  const start = new Date(minDay.getFullYear(), minDay.getMonth(), minDay.getDate() - minDay.getDay());
  const endSat = new Date(end.getFullYear(), end.getMonth(), end.getDate() + (6 - end.getDay()));
  const totalDays = Math.round((endSat.getTime() - start.getTime()) / 86_400_000) + 1;
  const weeks = Math.round(totalDays / 7);
  const inRange: number[] = [];
  for (let i = 0; i < totalDays; i += 1) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (d >= minDay && d <= end) inRange.push(num(byDay.get(dayKey(d))?.tokens));
  }
  const level = makeHeatScale(inRange);
  let html = '';
  for (let c = 0; c < 7; c += 1) {
    html += `<span class="ax wd" style="grid-row:1;grid-column:${c + 2}">${esc(wd[c] ?? '')}</span>`;
  }
  let active = 0;
  for (let w = 0; w < weeks; w += 1) {
    const wkDay = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7);
    const lblDay = wkDay < minDay ? minDay : wkDay;
    const wkLbl = `${lblDay.getMonth() + 1}/${lblDay.getDate()}`;
    html += `<span class="ax wk" style="grid-row:${w + 2};grid-column:1">${esc(wkLbl)}</span>`;
    for (let c = 0; c < 7; c += 1) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + c);
      const style = `grid-row:${w + 2};grid-column:${c + 2}`;
      if (d < minDay || d > end) {
        html += `<span class="cell future heat-blank" style="${style}"></span>`;
        continue;
      }
      const dk = dayKey(d);
      const e = byDay.get(dk) || { date: dk, tokens: 0, calls: 0 };
      if (num(e.tokens) > 0) active += 1;
      const tip = t('dayVolTip', `${dk} ${wd[d.getDay()] ?? ''}`.trim(), num(e.tokens).toLocaleString(loc));
      html += `<span class="cell l${level(num(e.tokens))}" data-date="${esc(dk)}" style="${style}" title="${esc(tip)}" aria-label="${esc(tip)}"></span>`;
    }
  }
  return `<div class="heat heat-d30 activity-grid" data-activity-mode="30d">${html}</div>`
    + renderHeatFooter(t('activeDaysOf', active, 30), t);
}

function renderHeatmapAll(daily: DailyActivity[], t: Translator, lang: AppState['lang']): string {
  if (daily.length === 0) return '';
  const loc = localeFor(lang);
  const byDay = new Map(daily.map((d) => [d.date, d]));
  const end = parseDay(daily[daily.length - 1].date);
  if (Number.isNaN(end.getTime())) return '';
  const firstActive = daily.find((d) => num(d.tokens) > 0);
  let need = 0;
  if (firstActive) {
    const fa = parseDay(firstActive.date);
    const endSun = new Date(end.getFullYear(), end.getMonth(), end.getDate() - end.getDay());
    const firstSun = new Date(fa.getFullYear(), fa.getMonth(), fa.getDate() - fa.getDay());
    need = Math.round((endSun.getTime() - firstSun.getTime()) / (7 * 86_400_000)) + 1;
  }
  const weeks = Math.min(HEAT_ALL_MAX_WEEKS, Math.max(HEAT_ALL_MIN_WEEKS, need));
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - end.getDay() - 7 * (weeks - 1));
  const days: Date[] = [];
  for (let i = 0; i < weeks * 7; i += 1) {
    days.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  }
  const level = makeHeatScale(days.filter((d) => d <= end).map((d) => num(byDay.get(dayKey(d))?.tokens)));
  const wd = t('weekdaysShort').split(' ');
  let html = '';
  let lastLabelCol = -9;
  const minGap = weeks > 36 ? 6 : 3;
  for (let w = 0; w < weeks; w += 1) {
    const first = days[w * 7];
    const monthStart = days.slice(w * 7, w * 7 + 7).find((d) => d.getDate() === 1);
    if ((w === 0 || monthStart) && w - lastLabelCol >= minGap && w <= weeks - 3) {
      const m = (monthStart || first).toLocaleDateString(loc, { month: 'short' });
      html += `<span class="ax" style="grid-row:1;grid-column:${w + 2} / span 4">${esc(m)}</span>`;
      lastLabelCol = w;
    }
  }
  for (const r of [1, 3, 5]) {
    html += `<span class="ax" style="grid-row:${r + 2};grid-column:1">${esc(wd[r] ?? '')}</span>`;
  }
  let active = 0;
  days.forEach((d, i) => {
    const style = `grid-row:${(i % 7) + 2};grid-column:${Math.floor(i / 7) + 2}`;
    if (d > end) {
      html += `<span class="cell future heat-blank" style="${style}"></span>`;
      return;
    }
    const dk = dayKey(d);
    const e = byDay.get(dk) || { date: dk, tokens: 0, calls: 0 };
    if (num(e.tokens) > 0) active += 1;
    const tip = t('dayVolTip', `${dk} ${wd[d.getDay()] ?? ''}`.trim(), num(e.tokens).toLocaleString(loc));
    html += `<span class="cell l${level(num(e.tokens))}" data-date="${esc(dk)}" style="${style}" title="${esc(tip)}" aria-label="${esc(tip)}"></span>`;
  });
  const cls = weeks > 32 ? 'heat heat-all dense activity-grid' : 'heat heat-all activity-grid';
  return `<div class="${cls}" data-activity-mode="all" style="grid-template-columns:auto repeat(${weeks}, minmax(0, 1fr))">${html}</div>`
    + renderHeatFooter(t('activeDaysInWeeks', active, weeks), t);
}

function buildWindowDailySeries(rawDaily: Array<{ date: string; tokens: number; calls: number }> | undefined): DailyActivity[] {
  const map = new Map((rawDaily || []).map((d) => [d.date, d]));
  const now = new Date();
  const out: DailyActivity[] = [];
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const dk = dayKey(d);
    const found = map.get(dk);
    out.push({ date: dk, tokens: found?.tokens || 0, calls: found?.calls || 0 });
  }
  for (const [dk, v] of map.entries()) {
    if (!out.some((x) => x.date === dk)) {
      out.push({ date: dk, tokens: v.tokens, calls: v.calls });
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

function renderActivityBody(q: CodexQuota, win: StatsWindow, t: Translator, lang: AppState['lang']): string {
  const daily = resolveDailySeries(q);
  if (win === 'today') return renderHeatmapToday(q.hourly_today ?? null, daily, t, lang);
  if (win === '7d') return renderHeatmapD7(daily, t, lang);
  if (win === '30d') return renderHeatmapD30(q, daily, t, lang);
  return renderHeatmapAll(daily, t, lang);
}

function renderStatsActivityBody(stats: StatsSummary | null, win: StatsWindow, t: Translator, lang: AppState['lang']): string {
  if (!stats || (stats.total_calls === 0 && (!stats.daily_tokens || stats.daily_tokens.length === 0))) return '';
  const daily = buildWindowDailySeries(stats.daily_tokens);
  if (win === 'today') return renderHeatmapToday(stats.hourly_tokens_today ?? null, daily, t, lang);
  if (win === '7d') return renderHeatmapD7(daily, t, lang);
  if (win === '30d') return renderHeatmapD30(null, daily, t, lang);
  return renderHeatmapAll(daily, t, lang);
}

function renderAccountUsageSection(
  q: CodexQuota,
  state: AppState,
  winBtns: string,
  t: Translator,
  customTitle?: string,
): string {
  const sectionTitle = customTitle || t('accountUsage');
  const o = q.overview[state.statsWindow];
  const loc = localeFor(state.lang);
  const uncachedIn = Math.max(0, o.input_tokens - o.cached_input_tokens);
  const costVal = o.spend_usd != null ? `≈${fmtUsd(o.spend_usd)}` : '—';
  const costTip = t(o.spend_usd === null ? 'unknownCost' : o.cost_partial ? 'partialCost' : 'cycleSpendTip');
  const weekPctStr = o.weekly_percent == null ? '—' : `≈ ${fmtPctNum(o.weekly_percent)}`;
  const syncLabel = q.live_synced ? t('liveSynced') : t('localSynced');
  const weekSub = o.weekly_percent != null
    ? `<div class="hero-stat-sub ellipsis">Codex · ${esc(syncLabel)}</div>`
    : '';
  const activityHtml = renderActivityBody(q, state.statsWindow, t, state.lang);

  return [
    `<section class="stats-sec usage-overview-sec" aria-label="${esc(sectionTitle)}">`,
    '  <div class="stats-sec-head">',
    `    <div class="pool-label">${esc(sectionTitle)}</div>`,
    `    <div class="period-bar" role="tablist">${winBtns}</div>`,
    '  </div>',
    '  <div class="hero">',
    `    <div class="fig num" title="${esc(o.total_tokens.toLocaleString(loc))}"><span data-testid="account-tokens">${esc(fmtCompactTokens(o.total_tokens))}</span><span class="unit">tokens</span></div>`,
    `    <div class="sub num">${esc(t('exclCache'))}</div>`,
    '  </div>',
    '  <div class="hero-stats account-kpis">',
    `    <div><div class="lbl">${esc(t('inputUsage'))}</div><div class="v num" title="${esc(uncachedIn.toLocaleString(loc))}">${esc(fmtCompactTokens(uncachedIn))}</div></div>`,
    `    <div><div class="lbl">${esc(t('outputUsage'))}</div><div class="v num" title="${esc(o.output_tokens.toLocaleString(loc))}">${esc(fmtCompactTokens(o.output_tokens))}</div></div>`,
    `    <div><div class="lbl">${esc(t('cacheReads'))}</div><div class="v num" title="${esc(o.cached_input_tokens.toLocaleString(loc))}">${esc(fmtCompactTokens(o.cached_input_tokens))}</div></div>`,
    `    <div title="${esc(costTip)}"><div class="lbl">${esc(t('spend'))}</div><div class="v num">${esc(costVal)}</div></div>`,
    `    <div title="${esc(t('weekShareTip'))}"><div class="lbl">${esc(t('weekShare'))}</div><div class="v num"><span class="quota-share-val">${esc(weekPctStr)}</span></div>${weekSub}</div>`,
    '  </div>',
    activityHtml ? [
      '  <div class="stats-sub-block">',
      `    <h3 class="stats-sub-title">${esc(t('heatTitle'))}</h3>`,
      `    ${activityHtml}`,
      '  </div>',
    ].join('\n') : '',
    '</section>',
  ].filter(Boolean).join('\n');
}

/** Token/cache/usage figures shared by every stats overview variant. */
interface OverviewFigures {
  totalTokens: number;
  uncachedIn: number;
  outputTok: number;
  cachedTok: number;
  cacheHitStr: string;
}

function computeOverviewFigures(stats: StatsSummary | null): OverviewFigures {
  const usage = stats?.usage_totals;
  const rawIn = usage?.input_tokens || 0;
  const cachedTok = usage?.cached_input_tokens || 0;
  const totalIn = cachedTok > rawIn ? rawIn + cachedTok : rawIn;
  const outputTok = usage?.output_tokens || 0;
  const rawCacheRate = stats?.cache_hit_rate;
  const cacheRateRaw = typeof rawCacheRate === 'number' && rawCacheRate <= 1
    ? rawCacheRate
    : (totalIn > 0 ? cachedTok / totalIn : 0);
  const cacheRate = Math.max(0, Math.min(1, cacheRateRaw));
  return {
    totalTokens: totalIn + outputTok,
    uncachedIn: Math.max(0, totalIn - cachedTok),
    outputTok,
    cachedTok,
    cacheHitStr: totalIn > 0 ? `${(cacheRate * 100).toFixed(1)}%` : '—',
  };
}

/** Success rate over finished runs only (running/cancelled runs are excluded). */
function successRateLabel(stats: StatsSummary | null): string {
  if (!stats) return '—';
  const finished = (stats.success_count || 0) + (stats.error_count || 0);
  if (finished <= 0) return '—';
  return `${Math.round(((stats.success_count || 0) / finished) * 100)}%`;
}

function avgDurationLabel(stats: StatsSummary | null, lang: AppState['lang']): string {
  const ms = stats?.avg_duration_ms || 0;
  return ms > 0 ? fmtDuration(ms, lang) : '—';
}

function renderRankedRows(
  rows: Array<{ label: string; value: string; title?: string; fraction: number }>,
  emptyLabel: string,
): string {
  if (rows.length === 0) return `<p class="meta">${esc(emptyLabel)}</p>`;
  return [
    '<div class="rank-rows">',
    ...rows.map((row) => {
      const pct = Math.max(2, Math.min(100, Math.round(row.fraction * 100)));
      return [
        `<div class="rank-row"${row.title ? ` title="${esc(row.title)}"` : ''}>`,
        `  <span class="rank-row-lbl ellipsis">${esc(row.label)}</span>`,
        `  <span class="rank-row-val num">${esc(row.value)}</span>`,
        `  <span class="rank-row-bar" aria-hidden="true"><i style="width:${pct}%"></i></span>`,
        '</div>',
      ].join('\n');
    }),
    '</div>',
  ].join('\n');
}

/** Top-N entries of a `{ key: count }` map, sorted descending. */
function topEntries(map: Record<string, number> | undefined, limit: number): Array<{ key: string; value: number }> {
  return Object.entries(map || {})
    .filter(([key, value]) => key && value > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, value]) => ({ key, value }));
}

/** Largest positive value in a `{ key: count }` map (at least 1, so fractions stay finite). */
function maxValue(map: Record<string, number> | undefined): number {
  let max = 1;
  for (const value of Object.values(map || {})) if (value > max) max = value;
  return max;
}

/** Top 5 models by tokens, with their call counts. */
function renderTopModelsBlock(stats: StatsSummary | null, t: Translator): string {
  const tokensByModel = stats?.tokens_by_model || {};
  const max = maxValue(tokensByModel);
  const rows = topEntries(tokensByModel, 5).map(({ key, value }) => {
    const calls = stats?.by_model?.[key] || 0;
    return {
      label: key,
      value: `${fmtCompactTokens(value)}${calls > 0 ? ` · ${calls}` : ''}`,
      title: `${key} · ${value.toLocaleString('en-US')} tokens${calls > 0 ? ` · ${calls} ${t('callsUnit')}` : ''}`,
      fraction: value / max,
    };
  });
  return renderRankedRows(rows, t('noStats'));
}

/** Top 5 responsibilities mapped to human-readable rule names. */
function renderTopResponsibilitiesBlock(stats: StatsSummary | null, state: AppState, t: Translator): string {
  const byResp = stats?.by_responsibility || {};
  const nameById = new Map((state.responsibilities?.rules || []).map((r) => [r.id, r.name]));
  const top = topEntries(byResp, 5);
  const max = Math.max(1, ...top.map((e) => e.value));
  const rows = top.map(({ key, value }) => {
    const name = nameById.get(key);
    return {
      label: name || key,
      value: `${value}`,
      title: name ? `${name} (${key})` : key,
      fraction: value / max,
    };
  });
  return renderRankedRows(rows, t('noStats'));
}

/** One compact quota row per engine/provider; clicking jumps to the engine sub-tab. */
function renderQuotaGlanceSection(state: AppState, t: Translator, includeCodex = true): string {
  const rows: string[] = [];
  const q = includeCodex ? state.quota : null;
  if (q && q.logged_in !== false && (q.five_hour || q.weekly)) {
    const cells: string[] = [];
    if (q.five_hour) cells.push(`<span class="quota-glance-cell num">${esc(t('shortLimit'))} ${esc(fmtPctNum(Math.max(0, q.five_hour.remaining_percent)))}</span>`);
    if (q.weekly) cells.push(`<span class="quota-glance-cell num">${esc(t('weeklyLimit'))} ${esc(fmtPctNum(Math.max(0, q.weekly.remaining_percent)))}</span>`);
    rows.push([
      `<button type="button" class="quota-glance-row" data-stats-engine="codex" data-testid="quota-glance-codex" title="${esc(t('statsSwitchEngineHint'))}">`,
      `  <span class="quota-glance-name">Codex</span>`,
      `  <span class="quota-glance-cells">${cells.join('')}</span>`,
      '</button>',
    ].join('\n'));
  }

  for (const gw of state.gateways || []) {
    if (!gw.enabled || gw.protocol === 'native-oauth') continue;
    const lq = gw.last_quota;
    if (!lq) continue;
    const cells: string[] = [];
    let exhaustedWindow = false;

    // Prefer the concrete rolling/weekly/monthly windows. Only fall back to
    // custom `windows` so a provider that mirrors them in both shapes never
    // renders duplicate labels.
    const windows: Array<{ label?: string; used_percent: number; remaining_percent: number }> = [];
    for (const win of [lq.rolling, lq.weekly, lq.monthly]) {
      if (win) windows.push(win);
    }
    if (windows.length === 0 && Array.isArray(lq.windows)) {
      windows.push(...lq.windows);
    }
    for (const win of windows) {
      if (typeof win.remaining_percent !== 'number') continue;
      const isErr = win.remaining_percent <= 0 || win.used_percent >= 100;
      exhaustedWindow = exhaustedWindow || isErr;
      const label = String(win.label || '').trim();
      const pct = fmtPctNum(Math.max(0, win.remaining_percent));
      cells.push(`<span class="quota-glance-cell num${isErr ? ' is-err' : ''}">${esc(`${label ? `${label} ` : ''}${pct}`)}</span>`);
    }

    const balance = lq.balances?.find((b) => String(b.total_balance ?? '').trim() !== '');
    if (balance) {
      const balanceOk = lq.is_available !== false && Number(balance.total_balance) > 0;
      cells.push(`<span class="quota-glance-cell num ${balanceOk ? 'is-ok' : 'is-err'}">${esc(`${balance.currency} ${balance.total_balance}`)}</span>`);
    }

    if (lq.is_available === false && !exhaustedWindow) {
      cells.push(`<span class="quota-glance-cell is-err">${esc(t('dshPoolExhausted'))}</span>`);
    }
    if (lq.error) {
      cells.push(`<span class="quota-glance-cell is-err" title="${esc(lq.error)}">${esc(t('dshPoolQuotaError'))}</span>`);
    }

    if (cells.length === 0 && lq.summary_text) {
      cells.push(`<span class="quota-glance-cell">${esc(lq.summary_text)}</span>`);
    }
    if (cells.length === 0) continue;
    rows.push([
      `<button type="button" class="quota-glance-row" data-stats-engine="dsh" data-testid="quota-glance-${esc(gw.id)}" title="${esc(t('statsSwitchEngineHint'))}">`,
      `  <span class="quota-glance-name ellipsis">${esc(gw.name)}</span>`,
      `  <span class="quota-glance-cells">${cells.join('')}</span>`,
      '</button>',
    ].join('\n'));
  }

  if (rows.length === 0) return '';
  return [
    '<section class="stats-sec quota-glance-sec" data-testid="stats-quota-glance">',
    '  <div class="stats-sec-head">',
    `    <div class="pool-label">${esc(t('quotaGlanceTitle'))}</div>`,
    '  </div>',
    `  <div class="quota-glance-list">${rows.join('\n')}</div>`,
    '</section>',
  ].join('\n');
}

/** Compact DSH-only provider/model breakdown for the DSH sub-tab. */
function renderDshBreakdownBlock(stats: StatsSummary | null, state: AppState, t: Translator): string {
  const nameById = new Map((state.gateways || []).map((g) => [g.id, g.name]));
  const gatewayMax = maxValue(stats?.by_gateway);
  const gwRows = topEntries(stats?.by_gateway, 6).map(({ key, value }) => ({
    label: nameById.get(key) || key,
    value: `${value}`,
    title: key,
    fraction: value / gatewayMax,
  }));
  const tokensByModel = stats?.tokens_by_model || {};
  const modelMax = maxValue(tokensByModel);
  const modelRows = topEntries(tokensByModel, 6).map(({ key, value }) => {
    const calls = stats?.by_model?.[key] || 0;
    return {
      label: key,
      value: `${fmtCompactTokens(value)}${calls > 0 ? ` · ${calls}` : ''}`,
      title: key,
      fraction: value / modelMax,
    };
  });
  return [
    `  <div class="stats-sub-block"><h3 class="stats-sub-title">${esc(t('distGateway'))}</h3>${renderRankedRows(gwRows, t('noStats'))}</div>`,
    `  <div class="stats-sub-block"><h3 class="stats-sub-title">${esc(t('volByModel'))}</h3>${renderRankedRows(modelRows, t('noStats'))}</div>`,
  ].join('\n');
}

function renderLocalOverviewSection(
  title: string,
  stats: StatsSummary | null,
  state: AppState,
  scopeBtns: string,
  winBtns: string,
  variant: 'home' | 'engine',
  t: Translator,
): string {
  const { totalTokens, uncachedIn, outputTok, cachedTok, cacheHitStr } = computeOverviewFigures(stats);
  const loc = localeFor(state.lang);
  const localActivityHtml = renderStatsActivityBody(stats, state.statsWindow, t, state.lang);
  const isHome = variant === 'home';

  const backendVolEntries = isHome
    ? (['codex', 'dsh'] as const)
        .map((k) => ({ backend: k, label: k === 'dsh' ? 'DSH' : 'Codex', tokens: stats?.tokens_by_backend?.[k] || 0 }))
        .filter((e) => e.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens)
    : [];

  const bodyBlocks: string[] = [];
  if (totalTokens === 0 && (stats?.total_calls ?? 0) === 0) {
    bodyBlocks.push(`  <p class="stats-empty-inline">${esc(t('noStats'))}</p>`);
  } else {
    bodyBlocks.push([
      '  <div class="hero">',
      `    <div class="fig num" title="${esc(totalTokens.toLocaleString(loc))}"><span data-testid="stats-tokens">${esc(fmtCompactTokens(totalTokens))}</span><span class="unit">tokens</span></div>`,
      `    <div class="sub num">${esc(t('exclCache'))}</div>`,
      '  </div>',
      '  <div class="hero-stats local-kpis">',
      `    <div><div class="lbl">${esc(t('statTotal'))}</div><div class="v num" data-testid="stats-calls">${esc(String(stats?.total_calls ?? 0))}</div></div>`,
      `    <div><div class="lbl">${esc(t('statSuccessRate'))}</div><div class="v num" data-testid="stats-success-rate">${esc(successRateLabel(stats))}</div></div>`,
      `    <div><div class="lbl">${esc(t('statAvg'))}</div><div class="v num" data-testid="stats-avg-duration">${esc(avgDurationLabel(stats, state.lang))}</div></div>`,
      `    <div><div class="lbl">${esc(t('statCacheHit'))}</div><div class="v num" data-testid="stats-cache-hit">${esc(cacheHitStr)}</div></div>`,
      '  </div>',
      '  <div class="hero-stats local-kpis is-tokens">',
      `    <div><div class="lbl">${esc(t('volInput'))}</div><div class="v num">${esc(uncachedIn > 0 ? fmtCompactTokens(uncachedIn) : '—')}</div></div>`,
      `    <div><div class="lbl">${esc(t('volOutput'))}</div><div class="v num">${esc(outputTok > 0 ? fmtCompactTokens(outputTok) : '—')}</div></div>`,
      `    <div><div class="lbl">${esc(t('volCache'))}</div><div class="v num">${esc(cachedTok > 0 ? fmtCompactTokens(cachedTok) : '—')}</div></div>`,
      '  </div>',
    ].join('\n'));

    if (backendVolEntries.length > 0) {
      bodyBlocks.push(`  <div class="stats-sub-block"><h3 class="stats-sub-title">${esc(t('volByEngine'))}</h3>${renderVolumeDotRows(backendVolEntries, totalTokens, t('noStats'), state.lang, t('statsSwitchEngineHint'))}</div>`);
    }
    if (isHome) {
      bodyBlocks.push(`  <div class="stats-sub-block"><h3 class="stats-sub-title">${esc(t('topModelsTitle'))}</h3>${renderTopModelsBlock(stats, t)}</div>`);
      bodyBlocks.push(`  <div class="stats-sub-block"><h3 class="stats-sub-title">${esc(t('topRespTitle'))}</h3>${renderTopResponsibilitiesBlock(stats, state, t)}</div>`);
    } else if (state.statsEngine === 'dsh') {
      bodyBlocks.push(renderDshBreakdownBlock(stats, state, t));
    }
    if (localActivityHtml) {
      bodyBlocks.push(`  <div class="stats-sub-block"><h3 class="stats-sub-title">${esc(t('heatTitle'))}</h3>${localActivityHtml}</div>`);
    }
  }

  return [
    `<section class="stats-sec stats-sec-first stats-local-sec" aria-label="${esc(title)}">`,
    '  <div class="stats-sec-head">',
    `    <div class="pool-label">${esc(title)}</div>`,
    `    <div class="period-bar" role="group" aria-label="${esc(t('activeScopeLabel'))}">${scopeBtns}</div>`,
    '  </div>',
    `  <div class="period-bar stats-local-win" role="tablist">${winBtns}</div>`,
    ...bodyBlocks,
    '</section>',
  ].filter(Boolean).join('\n');
}

function ctxEngineTitle(engine: ContextEngineKey, t: Translator): string {
  if (engine === 'antigravity') return t('ctxEngineAgy');
  if (engine === 'codex') return t('ctxEngineCodex');
  return t('ctxEngineDsh');
}

function ctxSegmentLabel(id: ContextBudgetSegment['id'], t: Translator): string {
  switch (id) {
    case 'rules': return t('ctxSegRules');
    case 'mcp_tools': return t('ctxSegMcpTools');
    case 'native_tools': return t('ctxSegNativeTools');
    case 'subagent_tools': return t('ctxSegSubagent');
    case 'browser_tools': return t('ctxSegBrowserTools');
    case 'browser_instructions': return t('ctxSegBrowserInstr');
  }
}

function ctxToolStatusMeta(status: ToolSurfaceItem['status'], t: Translator): { label: string; cls: string } {
  switch (status) {
    case 'available': return { label: t('toolStatusAvailable'), cls: 'is-ok' };
    case 'disabled_by_policy': return { label: t('toolStatusDisabledPolicy'), cls: 'is-muted' };
    case 'disabled_by_mode': return { label: t('toolStatusDisabledMode'), cls: 'is-muted' };
    case 'blocked_by_sandbox': return { label: t('toolStatusBlockedSandbox'), cls: 'is-warn' };
    case 'needs_credential': return { label: t('toolStatusNeedsCred'), cls: 'is-warn' };
    case 'unsupported_model': return { label: t('toolStatusUnsupportedModel'), cls: 'is-muted' };
  }
}

function renderContextEngineCard(
  entry: EngineContextBudget,
  expandedEngine: 'none' | ContextEngineKey,
  isSingleColumn: boolean,
  t: Translator,
): string {
  const isExpanded = expandedEngine === entry.engine;
  const displaySegments = entry.segments.filter((seg) => seg.tokens > 0);
  const segSum = displaySegments.reduce((acc, seg) => acc + seg.tokens, 0);
  const barHtml = segSum > 0
    ? [
        '<div class="ctx-bar" aria-hidden="true">',
        ...displaySegments.map((seg) => {
          const pct = Math.max(4, Math.round((seg.tokens / segSum) * 100));
          return `<span class="ctx-bar-seg is-${esc(seg.id)}" style="width:${pct}%" title="${esc(ctxSegmentLabel(seg.id, t))}: ${seg.tokens} tok"></span>`;
        }),
        '</div>',
      ].join('')
    : '<div class="ctx-bar is-empty" aria-hidden="true"></div>';

  const statusPills: string[] = [
    `<span class="ctx-pill num">${esc(t('ctxToolsExposed', entry.exposed_tools_count, entry.total_tools_count))}</span>`,
    `<span class="ctx-pill num is-ok">${esc(t('ctxStdinConcat', entry.stdin_injected_tokens))}</span>`,
  ];
  if (entry.engine !== 'antigravity') {
    statusPills.push(`<span class="ctx-pill ${entry.browser_enabled ? 'is-on' : 'is-off'}">${esc(entry.browser_enabled ? t('ctxBrowserOn') : t('ctxBrowserOff'))}</span>`);
    statusPills.push(`<span class="ctx-pill ${entry.subagent_enabled ? 'is-on' : 'is-off'}">${esc(entry.subagent_enabled ? t('ctxSubagentOn') : t('ctxSubagentOff'))}</span>`);
  }

  return [
    `<button type="button" class="ctx-card${isSingleColumn ? ' is-wide' : ''}${isExpanded ? ' is-active' : ''}" data-action="toggle-ctx-engine" data-ctx-engine="${esc(entry.engine)}" data-testid="ctx-card-${esc(entry.engine)}" aria-expanded="${isExpanded}">`,
    '  <div class="ctx-card-head">',
    `    <span class="ctx-card-title">${esc(ctxEngineTitle(entry.engine, t))}</span>`,
    `    <span class="ctx-proj-tag">${esc(entry.projection_label)}</span>`,
    '  </div>',
    '  <div class="ctx-card-kpi">',
    `    <span class="ctx-kpi-fig num">${esc(fmtCompactTokens(entry.injected_tokens))}<span class="ctx-kpi-unit">tok</span></span>`,
    `    <span class="ctx-kpi-sub">${esc(t('ctxInjectedLbl'))}${entry.tool_surface_tokens && entry.tool_surface_tokens !== entry.injected_tokens ? ` · ${esc(t('ctxSurfaceLbl'))} ${esc(fmtCompactTokens(entry.tool_surface_tokens))} tok` : ''}</span>`,
    '  </div>',
    `  ${barHtml}`,
    `  <div class="ctx-pill-row">${statusPills.join('')}</div>`,
    '</button>',
  ].join('\n');
}

function renderContextEngineDetail(entry: EngineContextBudget, t: Translator): string {
  const segRows = entry.segments.map((seg) => [
    '<div class="ctx-seg-row">',
    `  <span class="ctx-seg-lbl"><span class="ctx-dot is-${esc(seg.id)}" aria-hidden="true"></span><span>${esc(ctxSegmentLabel(seg.id, t))}</span></span>`,
    `  <span class="ctx-seg-val num">${seg.count !== undefined && seg.count > 0 ? `${seg.count} · ` : ''}${seg.tokens.toLocaleString()} tok</span>`,
    '</div>',
  ].join('\n')).join('\n');

  let extraHtml = '';
  if (entry.engine === 'antigravity' && entry.on_demand_items && entry.on_demand_items.length > 0) {
    extraHtml = [
      `<div class="ctx-subhead">${esc(t('ctxOnDemandTitle'))}</div>`,
      '<div class="ctx-tool-list">',
      ...entry.on_demand_items.map((item) => (
        `<div class="ctx-tool-row"><span class="ctx-tool-name">${esc(item.name)}</span><span class="ctx-tool-meta num">${item.tokens.toLocaleString()} tok · ${item.chars.toLocaleString()} c</span></div>`
      )),
      '</div>',
    ].join('\n');
  } else if (entry.tools && entry.tools.length > 0) {
    const grouped = new Map<string, ToolSurfaceItem[]>();
    for (const tool of entry.tools) {
      const list = grouped.get(tool.category);
      if (list) list.push(tool);
      else grouped.set(tool.category, [tool]);
    }
    const catBlocks: string[] = [];
    for (const [category, list] of grouped.entries()) {
      const availCount = list.filter((it) => it.status === 'available').length;
      if (category === 'browser' && list.length > 5 && availCount === 0) {
        const chromeItem = list.find((it) => it.tool.startsWith('mcp__chrome__')) || list[0];
        const firstStatus = ctxToolStatusMeta(chromeItem.status, t);
        const chromeCount = list.filter((it) => it.tool.startsWith('mcp__chrome__')).length;
        const suffix = list.length > chromeCount ? ' + built-in' : '';
        catBlocks.push([
          '<div class="ctx-tool-row">',
          `  <span class="ctx-tool-name">browser (${chromeCount} Chrome MCP${suffix})</span>`,
          `  <span class="ctx-status-pill ${firstStatus.cls}">${esc(firstStatus.label)}</span>`,
          '</div>',
        ].join('\n'));
        continue;
      }
      for (const item of list) {
        const meta = ctxToolStatusMeta(item.status, t);
        catBlocks.push([
          `<div class="ctx-tool-row" title="${esc(item.reason)}">`,
          `  <span class="ctx-tool-name">${esc(item.tool)}</span>`,
          `  <span class="ctx-status-pill ${meta.cls}">${esc(meta.label)}</span>`,
          '</div>',
        ].join('\n'));
      }
    }
    extraHtml = [
      `<div class="ctx-subhead">${esc(t('ctxToolListTitle'))}</div>`,
      `<div class="ctx-tool-list">${catBlocks.join('\n')}</div>`,
    ].join('\n');
  }

  return [
    `<div class="ctx-detail" data-testid="ctx-detail-${esc(entry.engine)}">`,
    '  <div class="ctx-detail-head">',
    `    <span class="ctx-detail-title">${esc(ctxEngineTitle(entry.engine, t))}${entry.model ? ` · ${esc(entry.model)}` : ''}${entry.mode ? ` (${esc(entry.mode)})` : ''}</span>`,
    `    <span class="dim num">${entry.injected_tokens.toLocaleString()} tok · ${entry.injected_chars.toLocaleString()} c</span>`,
    '  </div>',
    `  <div class="ctx-seg-list">${segRows}</div>`,
    extraHtml,
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderContextBudgetSection(
  state: AppState,
  engines: ContextEngineKey[],
  t: Translator,
): string {
  const activeSandbox = state.contextBudgetSandbox || 'workspace-write';
  const budget = state.contextBudget && state.contextBudget.sandbox === activeSandbox
    ? state.contextBudget
    : null;
  const expanded = state.contextBudgetExpanded || 'none';

  const sandboxBtns = [
    `<button type="button" class="pill" data-action="ctx-sandbox" data-ctx-sandbox="workspace-write" data-testid="ctx-sandbox-write" aria-selected="${activeSandbox !== 'read-only'}">${esc(t('ctxSandboxWrite'))}</button>`,
    `<button type="button" class="pill" data-action="ctx-sandbox" data-ctx-sandbox="read-only" data-testid="ctx-sandbox-readonly" aria-selected="${activeSandbox === 'read-only'}">${esc(t('ctxSandboxReadOnly'))}</button>`,
  ].join('');

  if (!budget) {
    return [
      '<section class="stats-sec ctx-sec" data-testid="stats-context-budget">',
      '  <div class="stats-sec-head">',
      `    <div class="pool-label">${esc(t('ctxBudgetTitle'))}</div>`,
      `    <div class="period-bar" role="group">${sandboxBtns}</div>`,
      '  </div>',
      `  <p class="stats-empty-inline">${esc(t('ctxBudgetLoading'))}</p>`,
      '</section>',
    ].join('\n');
  }

  const entries: EngineContextBudget[] = engines.map((k) => budget[k]);
  const gridCls = entries.length === 1 ? 'ctx-grid is-single' : 'ctx-grid';
  const cardsHtml = entries.map((e) => renderContextEngineCard(e, expanded, entries.length === 1, t)).join('\n');
  const detailTarget = expanded !== 'none'
    ? entries.find((e) => e.engine === expanded)
    : undefined;

  return [
    '<section class="stats-sec ctx-sec" data-testid="stats-context-budget">',
    '  <div class="stats-sec-head">',
    `    <div class="pool-label">${esc(t('ctxBudgetTitle'))}</div>`,
    `    <div class="period-bar" role="group">${sandboxBtns}</div>`,
    '  </div>',
    budget.browser_policy === 'on_demand'
      ? `  <p class="ctx-policy-note">${esc(t('ctxPolicyNoteOnDemand'))}</p>`
      : '',
    `  <div class="${gridCls}">${cardsHtml}</div>`,
    detailTarget ? renderContextEngineDetail(detailTarget, t) : `<p class="ctx-expand-hint">${esc(t('ctxExpandHint'))}</p>`,
    '</section>',
  ].filter(Boolean).join('\n');
}
export function renderStatsPane(state: AppState, t: Translator): string {
  const stats: StatsSummary | null = state.tabStats ?? state.stats;
  const engCats: Array<{ id: StatsEngineFilter; label: string }> = [
    { id: 'all', label: t('statsEngineAll') },
    { id: 'codex', label: t('statsEngineCodex') },
    { id: 'dsh', label: t('statsEngineDsh') },
  ];
  const engSwitchHtml = [
    '<div class="stats-eng-bar">',
    '  <div class="seg seg-3" role="tablist">',
    ...engCats.map((c) => (
      `<button type="button" class="seg-btn" role="tab" data-stats-engine="${c.id}" data-testid="stats-engine-${c.id}" aria-selected="${state.statsEngine === c.id}">${esc(c.label)}</button>`
    )),
    '  </div>',
    '</div>',
  ].join('\n');

  const winLabels: Record<StatsWindow, string> = {
    today: t('windowToday'),
    '7d': t('window7d'),
    '30d': t('window30d'),
    all: t('windowAll'),
  };
  const winBtns = STATS_WINDOWS.map((w) => (
    `<button type="button" class="pill" data-stats-window="${esc(w)}" data-testid="stats-window-${esc(w)}" aria-selected="${state.statsWindow === w}">${esc(winLabels[w])}</button>`
  )).join('');

  const scopeLabels: Record<string, string> = {
    conversation: t('scopeConversation'),
    workspace: t('scopeWorkspace'),
    all: t('scopeAll'),
  };
  const scopeBtns = SCOPE_FILTERS.map((sc) => (
    `<button type="button" class="pill" data-scope="${esc(sc)}" data-testid="stats-scope-${esc(sc)}" aria-selected="${state.scopeFilter === sc}">${esc(scopeLabels[sc] || sc)}</button>`
  )).join('');

  const codexAuthed = Boolean(state.doctor?.backends?.codex?.authenticated || (state.codexAccounts ?? []).some((a) => a.enabled));
  const hasQuota = Boolean(
    codexAuthed
    && state.quota
    && state.quota.logged_in !== false
    && (state.quota.five_hour || state.quota.weekly || state.quota.cycles?.length),
  );

  if (state.statsEngine === 'codex') {
    const codexCtxHtml = renderContextBudgetSection(state, ['codex'], t);
    if (!codexAuthed) {
      return [
        engSwitchHtml,
        `<section class="stats-sec stats-sec-first">`,
        `  <div class="pool-label">${esc(t('statsCodexTitle'))}</div>`,
        `  <p class="empty">${esc(t('statsCodexSignInHint'))}</p>`,
        '  <div class="empty-actions" style="justify-content:center;margin-top:10px;">',
        `    <button type="button" class="btn-xs btn-primary" data-action="codex-login" data-mode="browser">${esc(t('codexLoginBtn'))}</button>`,
        `    <button type="button" class="btn-xs" data-action="goto-engines">${esc(t('issueGotoEngines'))}</button>`,
        '  </div>',
        '</section>',
        codexCtxHtml,
      ].join('\n');
    }
    if (hasQuota && state.quota) {
      const selectedAcctId = state.quota.account_id || state.selectedQuotaAccountId || state.codexActiveAccountId || (state.codexAccounts ?? [])[0]?.id || '';
      const accountPillsHtml = renderCodexAccountPills(state, selectedAcctId);
      return [
        engSwitchHtml,
        accountPillsHtml ? `<div class="stats-acct-strip">${accountPillsHtml}</div>` : '',
        renderQuotaSection(state.quota, state, t, state.lang, true, t('quotaTitleShort'), false),
        renderAccountUsageSection(state.quota, state, winBtns, t, t('accountUsageShort')),
        renderCyclesSection(state.quota, state, t, t('cycleTitleShort')),
        codexCtxHtml,
      ].filter(Boolean).join('\n');
    }
    return [
      engSwitchHtml,
      renderLocalOverviewSection(t('statsCodexTitle'), stats, state, scopeBtns, winBtns, 'engine', t),
      codexCtxHtml,
      state.quotaFailed ? `<p class="meta" style="padding:8px 14px;">${esc(t('quotaFailed'))}</p>` : '',
    ].filter(Boolean).join('\n');
  }

  if (state.statsEngine === 'dsh') {
    return [
      engSwitchHtml,
      renderLocalOverviewSection(t('statsDshTitle'), stats, state, scopeBtns, winBtns, 'engine', t),
      renderQuotaGlanceSection(state, t, false),
      renderContextBudgetSection(state, ['dsh'], t),
    ].join('\n');
  }

  // 'all' — Stats Home: general cross-engine dispatch info only. Codex-specific
  // quota/cycle internals and per-engine context budgets live in their sub-tabs.
  return [
    engSwitchHtml,
    renderLocalOverviewSection(t('localRuns'), stats, state, scopeBtns, winBtns, 'home', t),
    renderQuotaGlanceSection(state, t),
    codexAuthed && state.quotaFailed ? `<p class="meta" style="padding:8px 14px;">${esc(t('quotaFailed'))}</p>` : '',
  ].filter(Boolean).join('\n');
}
