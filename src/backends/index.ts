import type { BackendId } from '../core/types.js';
import type { BackendAdapter } from './base.js';
import { codexAdapter } from './codex.js';
import { dshAdapter } from './dsh.js';

const ADAPTERS: Record<BackendId, BackendAdapter> = {
  codex: codexAdapter,
  dsh: dshAdapter,
};

export function getBackendAdapter(backend: BackendId): BackendAdapter {
  const adapter = ADAPTERS[backend];
  if (!adapter) {
    throw new Error(`Unsupported backend adapter: ${backend}`);
  }
  return adapter;
}

export { codexAdapter, dshAdapter };
export { createAdapterStreamState } from './base.js';
export type {
  AdapterExecutionInput,
  AdapterStreamState,
  BackendAdapter,
  CanonicalEvent,
  ParsedLineOutput,
  PreparedIsolation,
} from './base.js';
