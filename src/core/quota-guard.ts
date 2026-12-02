import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, readJsonSafe } from './fs-atomic.js';
import { loadResponsibilities, replaceAgentsManagedBlock, syncResponsibilitiesToPlugin } from './responsibilities.js';
import type { QuotaGuard } from './types.js';

export interface QuotaWindowSnapshot {
  used_percent: number;
  resets_at: number;
}

export interface QuotaSnapshot {
  observed_at?: number | null;
  primary?: QuotaWindowSnapshot | null;
  secondary?: QuotaWindowSnapshot | null;
  five_hour?: QuotaWindowSnapshot | null;
  weekly?: QuotaWindowSnapshot | null;
  credits?: { unlimited?: boolean; has_credits?: boolean } | null;
}

export function readQuotaGuard(dataDir: string, now = Date.now()): QuotaGuard | null {
  const guard = readJsonSafe<QuotaGuard>(join(dataDir, 'quota-guard.json'));
  if (!guard || guard.paused !== true) return null;
  if (!Number.isSafeInteger(guard.resets_at) || guard.resets_at <= now) return null;
  return guard;
}

export function writeQuotaGuard(
  dataDir: string,
  guard: QuotaGuard,
): QuotaGuard {
  atomicWriteJson(join(dataDir, 'quota-guard.json'), guard);
  return guard;
}

export function evaluateQuota(
  snapshot: QuotaSnapshot,
  now = Date.now(),
): Pick<QuotaGuard, 'window' | 'resets_at'> | null {
  if (snapshot.credits?.unlimited === true || snapshot.credits?.has_credits === true) return null;
  const exhausted = (window?: QuotaWindowSnapshot | null) =>
    window && window.used_percent >= 100 && window.resets_at > now ? window.resets_at : 0;
  const primary = exhausted(snapshot.primary ?? snapshot.five_hour);
  const secondary = exhausted(snapshot.secondary ?? snapshot.weekly);
  if (!primary && !secondary) return null;
  return {
    window: secondary ? 'secondary' : 'primary',
    resets_at: Math.max(primary, secondary),
  };
}

export function resumeQuotaGuard(dataDir: string, pluginRoot: string): boolean {
  const resp = loadResponsibilities(dataDir);
  syncResponsibilitiesToPlugin(pluginRoot, resp);
  try {
    unlinkSync(join(dataDir, 'quota-guard.json'));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function syncQuotaGuard(
  dataDir: string,
  pluginRoot: string,
  snapshot: QuotaSnapshot | null,
  now = Date.now(),
): QuotaGuard | null {
  const path = join(dataDir, 'quota-guard.json');
  let guard = readQuotaGuard(dataDir, -Infinity);
  const updated = Boolean(
    snapshot
    && snapshot.observed_at !== null
    && !(guard?.source === 'mcp' && snapshot.observed_at !== undefined && snapshot.observed_at < Date.parse(guard.paused_at)),
  );
  const exhausted = updated && snapshot ? evaluateQuota(snapshot, now) : null;
  if (exhausted) {
    if (!guard || guard.resets_at !== exhausted.resets_at || guard.window !== exhausted.window) {
      guard = {
        schema_version: 1,
        paused: true,
        reason: 'quota_exhausted',
        ...exhausted,
        paused_at: guard && guard.resets_at > now ? guard.paused_at : new Date(now).toISOString(),
        source: 'sidecar',
        policy_applied: false,
      };
      atomicWriteJson(path, guard);
    }
  } else if (guard && (guard.resets_at <= now || updated)) {
    resumeQuotaGuard(dataDir, pluginRoot);
    return null;
  }
  if (guard && !guard.policy_applied) {
    const local = new Date(guard.resets_at).toLocaleString();
    const applied = replaceAgentsManagedBlock(
      pluginRoot,
      `> **Codex 订阅额度暂已耗尽**（预计 ${local} 重置）：\`codex-native\` 网关暂停，请将子任务路由至 **DSH + 第三方网关** 或由 Antigravity 直接完成。`,
    );
    if (applied) {
      guard = { ...guard, policy_applied: true };
      atomicWriteJson(path, guard);
    }
  }
  return guard;
}
