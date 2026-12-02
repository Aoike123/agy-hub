import { join } from 'node:path';
import { readJsonSafe } from './fs-atomic.js';
import type { QuotaGuard } from './types.js';

export function quotaGuardPath(dataDir: string): string {
  return join(dataDir, 'quota-guard.json');
}

export function readQuotaGuard(dataDir: string, now = Date.now()): QuotaGuard | null {
  const guard = readJsonSafe<QuotaGuard>(quotaGuardPath(dataDir));
  if (!guard || guard.paused !== true) return null;
  if (!Number.isSafeInteger(guard.resets_at) || guard.resets_at <= now) return null;
  return guard;
}

export function quotaRoutingBlock(guard: QuotaGuard): string {
  const local = new Date(guard.resets_at).toLocaleString();
  return `> **Codex 订阅额度暂已耗尽**（预计 ${local} 重置）：\`codex-native\` 网关暂停，请将子任务路由至 **DSH + 第三方网关** 或由 Antigravity 直接完成。`;
}
