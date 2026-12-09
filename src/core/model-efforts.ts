import { loadRuntimeConfig } from './config.js';
import { readGatewayModelsCache } from './gateways.js';

// Accepted by the gateway in smoke tests. Acceptance alone does not establish internal reasoning behavior.
export const KNOWN_DSH_MODEL_EFFORTS: Record<string, readonly string[]> = {
  'deepseek-v4.1-flash': ['low', 'medium', 'high', 'max'],
  'deepseek-flash': ['low', 'medium', 'high', 'max'],
  'minimax-m4': ['low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3.1-pro': ['low', 'medium', 'high', 'max'],
  'glm-5.3-flash': ['low', 'medium', 'high', 'xhigh', 'max'],
  'step-5': ['low', 'medium', 'high', 'xhigh', 'max'],
};

const EFFORT_LADDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function normalizeEfforts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const effort = item.trim().toLowerCase();
    if (!effort || seen.has(effort)) continue;
    seen.add(effort);
    out.push(effort);
  }
  return out;
}

export function resolveDshModelEfforts(dataDir?: string): Record<string, readonly string[]> {
  if (!dataDir) return { ...KNOWN_DSH_MODEL_EFFORTS };

  const merged: Record<string, readonly string[]> = {};
  for (const [model, efforts] of Object.entries(KNOWN_DSH_MODEL_EFFORTS)) {
    merged[model.toLowerCase()] = [...efforts];
  }

  const cache = readGatewayModelsCache(dataDir);
  for (const entry of Object.values(cache)) {
    if (!entry || typeof entry !== 'object') continue;
    const cachedEfforts = entry.model_efforts;
    if (!cachedEfforts || typeof cachedEfforts !== 'object' || Array.isArray(cachedEfforts)) continue;
    for (const [model, efforts] of Object.entries(cachedEfforts)) {
      const key = String(model || '').trim().toLowerCase();
      const levels = normalizeEfforts(efforts);
      if (key && levels.length > 0) merged[key] = levels;
    }
  }

  const configured = loadRuntimeConfig({ dataDir }).dsh_model_efforts;
  if (configured) {
    for (const [model, efforts] of Object.entries(configured)) {
      const key = String(model || '').trim().toLowerCase();
      const levels = normalizeEfforts(efforts);
      if (key && levels.length > 0) merged[key] = levels;
    }
  }

  return merged;
}

export function clampDshEffort(
  model: string,
  effort: string,
  effortsMap: Record<string, readonly string[]> = KNOWN_DSH_MODEL_EFFORTS,
): string {
  const key = model.trim().toLowerCase();
  const requested = effort.trim().toLowerCase();
  if (!requested || !Object.hasOwn(effortsMap, key)) return requested;
  const supported = effortsMap[key];
  if (supported.includes(requested)) return requested;
  const rank = EFFORT_LADDER.indexOf(requested);
  return supported.find(level => EFFORT_LADDER.indexOf(level) > rank) ?? supported[supported.length - 1];
}
