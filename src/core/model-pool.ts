import { loadRuntimeConfig } from './config.js';
import { readCodexModelsCatalog } from './doctor.js';
import { listUnifiedDshModels } from './dsh-pools.js';
import { exposedGatewayModels, loadGatewaysStore, readGatewayModelsCache } from './gateways.js';
import { getCodexModelsCachePath } from './paths.js';
import type { AvailableModelPool } from './responsibilities.js';

export const KNOWN_DSH_IMAGE_MODELS = [
  'deepseek-v4.1-flash', 'glm-5.3-flash', 'kimi-k3-1', 'minimax-m4', 'kimi-k3.1-pro', 'step-5', 'deepseek-flash',
] as const;

function normalizeImageModels(models: readonly string[]): string[] {
  return models
    .filter(model => typeof model === 'string')
    .map(model => model.trim().toLowerCase())
    .filter(Boolean);
}

export function dshImageModels(dataDir: string, gatewayId: string): Set<string> {
  const configured = loadRuntimeConfig({ dataDir }).dsh_image_models;
  const base = Array.isArray(configured) ? configured : KNOWN_DSH_IMAGE_MODELS;
  const cached = readGatewayModelsCache(dataDir)[gatewayId]?.image_models;
  return new Set([
    ...normalizeImageModels(base),
    ...normalizeImageModels(Array.isArray(cached) ? cached : []),
  ]);
}

export function isDshImageModel(dataDir: string, gatewayId: string, model: string): boolean {
  return dshImageModels(dataDir, gatewayId).has(model.trim().toLowerCase());
}

export function collectAvailableModelPool(dataDir: string): AvailableModelPool {
  const cache = readGatewayModelsCache(dataDir);
  const dshGateways = [
    ...listUnifiedDshModels(dataDir).filter(p => p.is_pool && p.enabled).map(pool => ({
      id: pool.gateway_id, default_model: pool.model_alias, models: [pool.model_alias],
    })),
    ...loadGatewaysStore(dataDir).gateways
      .filter(gw => gw.enabled && gw.protocol !== 'native-oauth')
      .map(gw => ({ id: gw.id, default_model: gw.default_model, models: exposedGatewayModels(gw, cache) })),
  ];
  const preferredDshGatewayId = loadRuntimeConfig({ dataDir }).default_gateway_id.trim();
  const pool: AvailableModelPool = {
    codexModels: readCodexModelsCatalog(getCodexModelsCachePath(process.env, dataDir)).map(m => m.slug),
    dshGateways,
  };
  if (preferredDshGatewayId && dshGateways.some(gw => gw.id === preferredDshGatewayId)) {
    pool.preferredDshGatewayId = preferredDshGatewayId;
  }
  return pool;
}
