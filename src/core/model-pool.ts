import { readCodexModelsCatalog } from './doctor.js';
import { exposedGatewayModels, loadGatewaysStore, readGatewayModelsCache } from './gateways.js';
import { getCodexModelsCachePath } from './paths.js';
import type { AvailableModelPool } from './responsibilities.js';

export function collectAvailableModelPool(dataDir: string): AvailableModelPool {
  const cache = readGatewayModelsCache(dataDir);
  return {
    codexModels: readCodexModelsCatalog(getCodexModelsCachePath(process.env, dataDir)).map(m => m.slug),
    dshGateways: loadGatewaysStore(dataDir).gateways
      .filter(gw => gw.enabled && gw.protocol !== 'native-oauth')
      .map(gw => ({ id: gw.id, default_model: gw.default_model, models: exposedGatewayModels(gw, cache) })),
  };
}
