import type { AppState, BackendSelection } from './types.js';

// Keep the browser table in sync with src/core/model-efforts.ts.
export const KNOWN_DSH_MODEL_EFFORTS: Record<string, readonly string[]> = {
  'deepseek-v4.1-flash': ['low', 'medium', 'high', 'max'],
  'deepseek-flash': ['low', 'medium', 'high', 'max'],
  'minimax-m4': ['low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3.1-pro': ['low', 'medium', 'high', 'max'],
  'glm-5.3-flash': ['low', 'medium', 'high', 'xhigh', 'max'],
  'step-5': ['low', 'medium', 'high', 'xhigh', 'max'],
};

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const DSH_SUPPORTED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const CODEX_FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

function sortOrderedEfforts(levels: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const raw of levels) {
    const norm = String(raw || '').trim().toLowerCase();
    if (norm && EFFORT_ORDER.includes(norm as typeof EFFORT_ORDER[number])) {
      seen.add(norm);
    }
  }
  return EFFORT_ORDER.filter((lv) => seen.has(lv));
}

function collectCodexCatalogUnion(state: Pick<AppState, 'doctor'>): string[] {
  const catalog = state.doctor?.models_catalog || [];
  const union = sortOrderedEfforts(catalog.flatMap((m) => m.supported_reasoning_levels || []));
  return union.length > 0 ? union : [...CODEX_FALLBACK_EFFORTS];
}

export function pickNearestEffort(current: string, supported: readonly string[]): string {
  if (!supported.length) return '';
  const norm = String(current || '').trim().toLowerCase();
  if (supported.includes(norm)) return norm;
  const curIdx = EFFORT_ORDER.indexOf(norm as typeof EFFORT_ORDER[number]);
  if (curIdx < 0) return supported.includes('medium') ? 'medium' : supported[0];
  let best = supported[0];
  let bestDist = Infinity;
  let bestIdx: number = EFFORT_ORDER.length;
  for (const candidate of supported) {
    const idx = EFFORT_ORDER.indexOf(candidate as typeof EFFORT_ORDER[number]);
    const dist = idx < 0 ? EFFORT_ORDER.length : Math.abs(idx - curIdx);
    if (dist < bestDist || (dist === bestDist && idx < bestIdx)) {
      best = candidate;
      bestDist = dist;
      bestIdx = idx < 0 ? EFFORT_ORDER.length : idx;
    }
  }
  return best;
}

export function getEffortChoices(
  backend: BackendSelection,
  model: string,
  state: Pick<AppState, 'doctor'> & Partial<Pick<AppState, 'respDshModelEfforts'>>,
): string[] {
  const slug = model.trim().toLowerCase();
  const dynamicDshLevels = slug ? state.respDshModelEfforts?.[slug] : undefined;
  // Legacy runs can carry a model without an explicit backend.
  if (slug && (!backend || backend === 'auto')) {
    if (dynamicDshLevels?.length || Object.hasOwn(KNOWN_DSH_MODEL_EFFORTS, slug)) backend = 'dsh';
    else if (state.doctor?.models_catalog?.some(entry => entry.slug.toLowerCase() === slug)) backend = 'codex';
  }
  if (backend === 'dsh') {
    if (dynamicDshLevels?.length) return [...dynamicDshLevels];
    return Object.hasOwn(KNOWN_DSH_MODEL_EFFORTS, slug)
      ? [...KNOWN_DSH_MODEL_EFFORTS[slug]]
      : [...DSH_SUPPORTED_EFFORTS];
  }
  if (backend === 'codex') {
    const target = slug || state.doctor?.defaults?.model?.trim().toLowerCase();
    const match = state.doctor?.models_catalog?.find(entry =>
      entry.slug.toLowerCase() === target || entry.display_name?.toLowerCase() === target);
    const levels = sortOrderedEfforts(match?.supported_reasoning_levels || []);
    if (levels.length) return levels;
    return slug ? [...CODEX_FALLBACK_EFFORTS] : collectCodexCatalogUnion(state);
  }
  const codexLevels = collectCodexCatalogUnion(state);
  const shared = DSH_SUPPORTED_EFFORTS.filter(level => codexLevels.includes(level));
  return shared.length ? shared : [...CODEX_FALLBACK_EFFORTS];
}
