import { existsSync, unlinkSync } from 'node:fs';
import { loadRuntimeConfig } from './config.js';
import { atomicWriteJson, withFileLock } from './fs-atomic.js';
import { earliestCodexAccountReset, isCodexAccountHealthy, loadCodexAccountsStore } from './codex-accounts.js';
import { getCodexAccountsFilePath } from './paths.js';
import { quotaGuardPath, readQuotaGuard } from './quota-state.js';
import { applyQuotaRoutingPolicy, loadResponsibilities, syncResponsibilitiesToPlugin } from './responsibilities.js';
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

export { readQuotaGuard };

export function writeQuotaGuard(
  dataDir: string,
  guard: QuotaGuard,
  pluginRoot?: string,
): QuotaGuard {
  const path = quotaGuardPath(dataDir);
  return withFileLock(path, () => {
    atomicWriteJson(path, guard);
    return pluginRoot ? applyQuotaRoutingPolicy(dataDir, pluginRoot, guard) : guard;
  });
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
  return withFileLock(quotaGuardPath(dataDir), () => restoreResponsibilities(dataDir, pluginRoot));
}

function restoreResponsibilities(dataDir: string, pluginRoot: string): boolean {
  const resp = loadResponsibilities(dataDir);
  const { engine_enabled, prompt_lang } = loadRuntimeConfig({ dataDir });
  syncResponsibilitiesToPlugin(pluginRoot, resp, engine_enabled?.codex !== false, engine_enabled?.dsh !== false, prompt_lang);
  try {
    unlinkSync(quotaGuardPath(dataDir));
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
  if (!process.env.CODEX_HOME?.trim() && existsSync(getCodexAccountsFilePath(dataDir))) {
    const guard = syncPoolGuardIfConfigured(dataDir, pluginRoot, now);
    if (guard !== undefined) return guard;
  }
  return withFileLock(quotaGuardPath(dataDir), () => updateQuotaGuard(dataDir, pluginRoot, snapshot, now));
}

function updateQuotaGuard(dataDir: string, pluginRoot: string, snapshot: QuotaSnapshot | null, now: number): QuotaGuard | null {
  const path = quotaGuardPath(dataDir);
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
    restoreResponsibilities(dataDir, pluginRoot);
    return null;
  }
  return guard ? applyQuotaRoutingPolicy(dataDir, pluginRoot, guard) : null;
}

function syncPoolGuardIfConfigured(dataDir: string, pluginRoot: string, now: number, source: QuotaGuard['source'] = 'sidecar'): QuotaGuard | null | undefined {
  const path = quotaGuardPath(dataDir);
  return withFileLock(path, () => {
    const { accounts } = loadCodexAccountsStore(dataDir);
    if (!accounts.length) return undefined;
    const enabled = accounts.filter(account => account.enabled);
    const previous = readQuotaGuard(dataDir, -Infinity);
    if (!enabled.length || enabled.some(account => isCodexAccountHealthy(account, now))) {
      if (enabled.length || previous) restoreResponsibilities(dataDir, pluginRoot);
      return null;
    }
    const resetsAt = earliestCodexAccountReset(enabled, now);
    if (previous?.resets_at === resetsAt) return applyQuotaRoutingPolicy(dataDir, pluginRoot, previous);
    const guard: QuotaGuard = {
      schema_version: 1, paused: true, reason: 'quota_exhausted', window: 'unknown',
      resets_at: resetsAt, paused_at: new Date(now).toISOString(), source, policy_applied: false,
    };
    atomicWriteJson(path, guard);
    return applyQuotaRoutingPolicy(dataDir, pluginRoot, guard);
  });
}

export function syncPoolQuotaGuard(dataDir: string, pluginRoot: string, now = Date.now(), source: QuotaGuard['source'] = 'sidecar'): QuotaGuard | null {
  const guard = syncPoolGuardIfConfigured(dataDir, pluginRoot, now, source);
  return guard === undefined ? readQuotaGuard(dataDir, now) : guard;
}
