import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { loadRuntimeConfig } from './config.js';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import {
  getConfigFilePath,
  getHistoryFilePath,
  getResponsibilitiesFilePath,
  getRunsDirPath,
  resolveDataDir,
  resolveLegacyCodexDataDir,
  resolvePluginRoot,
} from './paths.js';
import { buildPresetConfig, syncStoredRoutingPolicy } from './responsibilities.js';
import type { ResponsibilityPreset } from './types.js';

export interface MigrationReport {
  migrated: boolean;
  already_migrated: boolean;
  legacy_found: boolean;
  legacy_dir: string;
  target_dir: string;
  copied_history: boolean;
  copied_runs: number;
  copied_config: boolean;
  copied_quota_guard: boolean;
  copied_usage_ledger: boolean;
  copied_quota_snapshots: boolean;
  copied_conversation_cache: boolean;
  copied_conversations: boolean;
  created_responsibilities: boolean;
  migrated_at: string;
}

const MIGRATION_MARKER = '.migrated-from-agy-codex.json';

function mapLegacyDelegationToPreset(pref: unknown): Exclude<ResponsibilityPreset, 'custom'> {
  const norm = String(pref || '').trim().toLowerCase();
  if (norm === 'conservative') return 'conservative';
  if (norm === 'aggressive') return 'max-offload';
  return 'balanced';
}

export function migrateFromLegacyAgyCodex(options: {
  targetDataDir?: string;
  legacyDataDir?: string;
  pluginRoot?: string;
  env?: NodeJS.ProcessEnv;
} = {}): MigrationReport {
  const env = options.env || process.env;
  const targetDir = options.targetDataDir || resolveDataDir(env);
  const customTargetOverride = Boolean(options.targetDataDir || env.AGY_HUB_DATA_DIR?.trim());
  const legacyDir = options.legacyDataDir
    || (env.AGY_HUB_LEGACY_DATA_DIR?.trim() || '')
    || (customTargetOverride && !env.AGY_CODEX_DATA_DIR?.trim() ? '' : resolveLegacyCodexDataDir(env));
  const pluginRoot = options.pluginRoot || resolvePluginRoot(env);
  const markerPath = join(targetDir, MIGRATION_MARKER);

  const existingMarker = readJsonSafe<MigrationReport>(markerPath);
  if (existingMarker?.migrated_at && existingMarker.legacy_found !== false) {
    return { ...existingMarker, already_migrated: true, migrated: false };
  }

  const report: MigrationReport = {
    migrated: false,
    already_migrated: false,
    legacy_found: Boolean(legacyDir && existsSync(legacyDir)),
    legacy_dir: legacyDir,
    target_dir: targetDir,
    copied_history: false,
    copied_runs: 0,
    copied_config: false,
    copied_quota_guard: false,
    copied_usage_ledger: false,
    copied_quota_snapshots: false,
    copied_conversation_cache: false,
    copied_conversations: false,
    created_responsibilities: false,
    migrated_at: new Date().toISOString(),
  };

  if (!report.legacy_found || !legacyDir || targetDir === legacyDir) {
    mkdirSync(targetDir, { recursive: true });
    return report;
  }

  mkdirSync(targetDir, { recursive: true });

  // 1. Copy history.jsonl if target does not have one yet
  const legacyHistory = getHistoryFilePath(legacyDir);
  const targetHistory = getHistoryFilePath(targetDir);
  if (existsSync(legacyHistory) && !existsSync(targetHistory)) {
    copyFileSync(legacyHistory, targetHistory);
    report.copied_history = true;
  } else if (existsSync(legacyHistory) && existsSync(targetHistory)) {
    // Append any missing lines conservatively only if target is empty
    const targetRaw = readFileSync(targetHistory, 'utf8').trim();
    if (!targetRaw) {
      copyFileSync(legacyHistory, targetHistory);
      report.copied_history = true;
    }
  }

  // 2. Copy runs/*.jsonl & *.result.json where missing
  const legacyRunsDir = getRunsDirPath(legacyDir);
  const targetRunsDir = getRunsDirPath(targetDir);
  if (existsSync(legacyRunsDir)) {
    mkdirSync(targetRunsDir, { recursive: true });
    for (const ent of readdirSync(legacyRunsDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith('.jsonl') && !ent.name.endsWith('.result.json')) continue;
      const dst = join(targetRunsDir, ent.name);
      if (!existsSync(dst)) {
        copyFileSync(join(legacyRunsDir, ent.name), dst);
        if (ent.name.endsWith('.jsonl')) {
          report.copied_runs += 1;
        }
      }
    }
  }

  // 3. Translate legacy config.json -> v2 config.json + initial responsibilities.json
  const legacyCfg = readJsonSafe<Record<string, unknown>>(getConfigFilePath(legacyDir));
  const targetCfgPath = getConfigFilePath(targetDir);
  const targetRespPath = getResponsibilitiesFilePath(targetDir);

  withFileLock(targetCfgPath, () => {
    if (!legacyCfg || existsSync(targetCfgPath)) return;
    const base = loadRuntimeConfig({ dataDir: targetDir, env, includeToml: false });
    const migratedCfg = {
      ...base,
      schema_version: 2 as const,
      default_backend: 'codex' as const,
      default_gateway_id: 'codex-native',
      default_model: typeof legacyCfg.default_model === 'string' ? legacyCfg.default_model : base.default_model,
      default_reasoning_effort: typeof legacyCfg.default_reasoning_effort === 'string'
        ? legacyCfg.default_reasoning_effort
        : base.default_reasoning_effort,
      default_sandbox: typeof legacyCfg.default_sandbox === 'string'
        ? legacyCfg.default_sandbox
        : base.default_sandbox,
      timeout_seconds: typeof legacyCfg.timeout_seconds === 'number'
        ? legacyCfg.timeout_seconds
        : base.timeout_seconds,
      lock_model: typeof legacyCfg.lock_model === 'boolean' ? legacyCfg.lock_model : base.lock_model,
      lock_reasoning_effort: typeof legacyCfg.lock_reasoning_effort === 'boolean'
        ? legacyCfg.lock_reasoning_effort
        : base.lock_reasoning_effort,
      guard_dirs: Array.isArray(legacyCfg.guard_dirs)
        ? legacyCfg.guard_dirs.map((d) => String(d))
        : base.guard_dirs,
      updated_at: new Date().toISOString(),
    };
    atomicWriteJson(targetCfgPath, migratedCfg);
    report.copied_config = true;
  });

  withFileLock(targetRespPath, () => {
    if (existsSync(targetRespPath)) return;
    const preset = mapLegacyDelegationToPreset(legacyCfg?.delegation_preference);
    const resp = buildPresetConfig(preset);
    if (Array.isArray(legacyCfg?.guard_dirs)) {
      const normalizedGlobs = legacyCfg.guard_dirs
        .map((d) => String(d || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, ''))
        .filter(Boolean)
        .map((d) => (d.includes('*') ? d : `${d}/**`));
      if (normalizedGlobs.length > 0) {
        const strictRule = resp.rules.find((r) => r.enabled && r.strict_guard);
        if (strictRule) {
          strictRule.path_globs = normalizedGlobs;
        }
      }
    }
    atomicWriteJson(targetRespPath, resp);
    report.created_responsibilities = true;
  });

  // 4. Copy quota-guard.json, usage-ledger.json, quota-snapshots.json, conversation-cache.json, conversations.json
  const legacyGuard = join(legacyDir, 'quota-guard.json');
  const targetGuard = join(targetDir, 'quota-guard.json');
  if (existsSync(legacyGuard) && !existsSync(targetGuard)) {
    writeFileSync(targetGuard, readFileSync(legacyGuard, 'utf8'), 'utf8');
    report.copied_quota_guard = true;
  }

  const extraFiles: Array<[string, 'copied_usage_ledger' | 'copied_quota_snapshots' | 'copied_conversation_cache' | 'copied_conversations']> = [
    ['usage-ledger.json', 'copied_usage_ledger'],
    ['quota-snapshots.json', 'copied_quota_snapshots'],
    ['conversation-cache.json', 'copied_conversation_cache'],
    ['conversations.json', 'copied_conversations'],
  ];
  for (const [filename, field] of extraFiles) {
    const src = join(legacyDir, filename);
    const dst = join(targetDir, filename);
    if (existsSync(src) && !existsSync(dst)) {
      copyFileSync(src, dst);
      report[field] = true;
    }
  }

  if (report.created_responsibilities || report.copied_quota_guard) {
    syncStoredRoutingPolicy(targetDir, pluginRoot);
  }

  report.migrated = Boolean(
    report.copied_history
    || report.copied_runs > 0
    || report.copied_config
    || report.copied_quota_guard
    || report.copied_usage_ledger
    || report.copied_quota_snapshots
    || report.copied_conversation_cache
    || report.copied_conversations
    || report.created_responsibilities,
  );
  atomicWriteJson(markerPath, report);
  return report;
}
