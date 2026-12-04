import { createHash } from 'node:crypto';
import { loadCodexAccountsStore } from './codex-accounts.js';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import { collectAvailableModelPool } from './model-pool.js';
import { getScopesFilePath, resolveDataDir } from './paths.js';
import { readQuotaGuard } from './quota-state.js';
import {
  ALLOWED_USAGE_PRIORITIES, buildBuiltinPresetsMap, buildPresetConfig, compileAgentsRoutingBlock,
  canonicalPresetId, compileQuotaPolicy, hasEnabledRuleForPriority, isCodexAvailable, loadResponsibilities,
  resolveEffectiveRules, type AvailableModelPool,
} from './responsibilities.js';
import type {
  ResolvedScope, ResponsibilityConfig, ResponsibilityRule, ScopeBinding, ScopesStore, ScopeTemplateOption, ScopeType, UsagePriority,
} from './types.js';

// Keep storage keys compatible with the sidecar workspace filter.
const FILE_URL_RE = /^file:\/\//i;
const WIN_DRIVE_RE = /^[a-z]:(?:\/|$)/i;
const MNT_DRIVE_RE = /^\/mnt\/([a-z])(?:\/(.*))?$/i;

export function normalizeScopeWorkspacePath(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) return '';

  if (FILE_URL_RE.test(s)) {
    try {
      const parsed = new URL(s);
      let pathname = decodeURIComponent(parsed.pathname || '');
      if (/^\/[a-z]:/i.test(pathname)) {
        pathname = pathname.slice(1);
      }
      if (parsed.host && parsed.host.toLowerCase() !== 'localhost') {
        s = `//${parsed.host}${pathname}`;
      } else {
        s = pathname;
      }
    } catch {
      s = s.replace(/^file:\/\/\/?/i, '');
      try {
        s = decodeURIComponent(s);
      } catch {
        // Keep raw decoded fallback
      }
      if (/^\/[a-z]:/i.test(s)) {
        s = s.slice(1);
      }
    }
  }

  s = s.replace(/\\/g, '/');
  if (s.startsWith('//?/')) {
    s = s.slice(4);
  }

  const mntMatch = MNT_DRIVE_RE.exec(s);
  if (mntMatch) {
    const drive = mntMatch[1].toLowerCase();
    const rest = (mntMatch[2] || '').replace(/\/+$/, '');
    s = rest ? `${drive}:/${rest}` : `${drive}:`;
  }

  if (s.length > 1) {
    s = s.replace(/\/+$/, '');
  }
  if (/^[a-z]:$/i.test(s)) {
    s = `${s.toLowerCase()}/`;
  } else if (WIN_DRIVE_RE.test(s)) {
    s = s.toLowerCase();
  }

  return s;
}

function readScopesStore(path: string): ScopesStore {
  return readJsonSafe<ScopesStore>(path) ?? {
    schema_version: 1, workspaces: {}, sessions: {}, updated_at: new Date().toISOString(),
  };
}

export function loadScopesStore(dataDir: string): ScopesStore {
  const path = getScopesFilePath(dataDir);
  return withFileLock(path, () => readScopesStore(path));
}

type BindingKey = { scope_type: ScopeType; key: string };
type BindingUpdate = BindingKey & {
  template_id?: string | null;
  usage_priority?: UsagePriority | '' | null;
  codex_account_id?: string | null;
  workspace_key?: string;
  pool?: AvailableModelPool;
  label?: string;
};

function matchWorkspaceKey(store: ScopesStore, paths: string[]): string {
  let matched = '';
  for (const path of paths) {
    const norm = normalizeScopeWorkspacePath(path);
    for (const ws of Object.keys(store.workspaces)) {
      if (ws.length > matched.length && (norm === ws || norm.startsWith(ws.endsWith('/') ? ws : ws + '/'))) matched = ws;
    }
  }
  return matched;
}

export function saveScopeBinding(dataDir: string, input: BindingUpdate): ScopesStore {
  if (input.scope_type !== 'workspace' && input.scope_type !== 'session') throw new Error('Invalid scope_type');
  if (typeof input.key !== 'string') throw new Error('Expected a scope key');
  const key = input.scope_type === 'workspace' ? normalizeScopeWorkspacePath(input.key) : input.key.trim();
  if (!key) throw new Error('Expected a non-empty scope key');
  const path = getScopesFilePath(dataDir);
  return withFileLock(path, () => {
    const store = readScopesStore(path);
    const map = input.scope_type === 'workspace' ? 'workspaces' : 'sessions';
    const entries = store[map];
    const updated_at = new Date().toISOString();
    const binding: ScopeBinding = { ...(Object.hasOwn(entries, key) ? entries[key] : {}), updated_at };
    for (const field of ['template_id', 'codex_account_id', 'label'] as const) {
      const value = input[field];
      if (value === undefined) continue;
      if (value !== null && typeof value !== 'string') throw new Error('Invalid ' + field);
      if (value?.trim()) binding[field] = value.trim();
      else delete binding[field];
    }
    if (input.usage_priority !== undefined) {
      const value = input.usage_priority;
      if (value !== null && typeof value !== 'string') throw new Error('Invalid usage_priority');
      const priority = value?.trim().toLowerCase();
      if (!priority) delete binding.usage_priority;
      else if (ALLOWED_USAGE_PRIORITIES.has(priority)) binding.usage_priority = priority as UsagePriority;
      else throw new Error('Invalid usage_priority');
    }
    if (binding.usage_priority && binding.usage_priority !== 'matrix' &&
        (input.usage_priority !== undefined || input.template_id !== undefined)) {
      const isSession = input.scope_type === 'session';
      const workspace = isSession ? store.workspaces[matchWorkspaceKey(store, [input.workspace_key ?? key])] : binding;
      const { responsibilities } = resolveScopeTemplate(dataDir, loadResponsibilities(dataDir), isSession ? binding : undefined, workspace, input.pool);
      if (!hasEnabledRuleForPriority(responsibilities.rules, binding.usage_priority)) {
        if (input.usage_priority !== undefined) throw new Error('无法切换到该算力优先级：对应引擎分组必须至少有一条已启用场景。');
        delete binding.usage_priority;
      }
    }
    if (binding.template_id || binding.usage_priority || binding.codex_account_id) store[map] = { ...entries, [key]: binding };
    else delete entries[key];
    store.updated_at = updated_at;
    atomicWriteJson(path, store);
    return store;
  });
}

export function clearScopeBinding(dataDir: string, input: BindingKey): ScopesStore {
  return saveScopeBinding(dataDir, { ...input, template_id: null, usage_priority: null, codex_account_id: null });
}

const builtins = [
  { id: 'flagship', name: 'Flagship', description: '主控写大部分代码，引擎负责攻坚、终审与大仓阅读' },
  { id: 'balanced', name: 'Balanced', description: '主控定契约与合流，多引擎并行实现' },
  { id: 'budget', name: 'Budget', description: '主控只做决策与验收，阅读与实现全部委派' },
] as const;

export function listAvailableScopeTemplates(dataDir: string, pool?: AvailableModelPool): ScopeTemplateOption[] {
  const custom = loadResponsibilities(dataDir).custom_templates ?? [];
  const presets = buildBuiltinPresetsMap(pool);
  const supported = (rules: ResponsibilityRule[]) =>
    (['matrix', 'antigravity', 'codex', 'dsh'] as UsagePriority[]).filter(p => hasEnabledRuleForPriority(rules, p));
  return [
    ...builtins.map(template => ({ ...template, kind: 'builtin' as const, supported_priorities: supported(presets[template.id]) })),
    ...custom.map(({ id, name, description, usage_priority, rules }) => ({
      id, name, description, usage_priority, kind: 'custom' as const, supported_priorities: supported(rules),
    })),
  ];
}

export function resolveTemplateToConfig(templateId: string, globalResp: ResponsibilityConfig, pool?: AvailableModelPool, dataDir = resolveDataDir()): ResponsibilityConfig | null {
  const preset = canonicalPresetId(templateId);
  if (preset) {
    const { default_delegation_model, default_wait_mode } = globalResp;
    return {
      ...buildPresetConfig(preset, { default_delegation_model, default_wait_mode }, pool ?? collectAvailableModelPool(dataDir)),
      auto_substitute: globalResp.auto_substitute !== false,
    };
  }
  const template = globalResp.custom_templates?.find(t => t.id === templateId);
  if (!template) return null;
  return {
    ...globalResp, preset: 'custom', active_template_id: template.id,
    usage_priority: template.usage_priority ?? 'matrix',
    fallback_owner: template.fallback_owner ?? 'antigravity', rules: template.rules,
  };
}

function resolveScopeTemplate(dataDir: string, globalResp: ResponsibilityConfig, session?: ScopeBinding, workspace?: ScopeBinding, pool?: AvailableModelPool) {
  let missing = false;
  for (const [source, binding] of [['session', session], ['workspace', workspace]] as const) {
    if (!binding?.template_id) continue;
    const config = resolveTemplateToConfig(binding.template_id, globalResp, pool, dataDir);
    if (config) return { templateSource: source, templateId: canonicalPresetId(binding.template_id) ?? binding.template_id, responsibilities: config, missing };
    missing = true;
  }
  return { templateSource: 'global' as const, templateId: globalResp.active_template_id || globalResp.preset, responsibilities: globalResp, missing };
}

export function resolveEffectiveScope(opts: {
  dataDir: string; conversationId?: string; workspacePaths?: string[]; cd?: string; pool?: AvailableModelPool;
}): ResolvedScope {
  const store = loadScopesStore(opts.dataDir);
  const pool = opts.pool ?? collectAvailableModelPool(opts.dataDir);
  const globalResp = loadResponsibilities(opts.dataDir, pool);
  const cid = opts.conversationId?.trim();
  const session = cid && Object.hasOwn(store.sessions, cid) ? store.sessions[cid] : undefined;
  const matched = matchWorkspaceKey(store, [opts.cd ?? '', ...(opts.workspacePaths ?? [])]);
  const workspace = matched ? store.workspaces[matched] : undefined;
  const { templateSource, templateId, responsibilities, missing } = resolveScopeTemplate(opts.dataDir, globalResp, session, workspace, pool);
  const prioritySource = session?.usage_priority ? 'session' : workspace?.usage_priority ? 'workspace' : 'global';
  const rawPriority = session?.usage_priority || workspace?.usage_priority || globalResp.usage_priority || 'matrix';
  const effectivePriority = rawPriority !== 'matrix' && !hasEnabledRuleForPriority(
    resolveEffectiveRules(responsibilities, { codexAvailable: isCodexAvailable(opts.dataDir) }).rules, rawPriority,
  ) ? 'matrix' : rawPriority;
  const accountSource = session?.codex_account_id ? 'session' : workspace?.codex_account_id ? 'workspace' : 'global';
  const sources = [templateSource, prioritySource, accountSource];
  const source = sources.includes('session') ? 'session' : sources.includes('workspace') ? 'workspace' : 'global';
  return {
    source, template_source: templateSource, template_id: templateId,
    template_name: builtins.find(t => t.id === templateId)?.name ?? globalResp.custom_templates?.find(t => t.id === templateId)?.name ?? templateId,
    codex_account_source: accountSource, codex_account_id: session?.codex_account_id || workspace?.codex_account_id || '',
    usage_priority_source: prioritySource, usage_priority: effectivePriority,
    matched_workspace_key: matched, responsibilities: { ...responsibilities, usage_priority: effectivePriority }, has_override: source !== 'global',
    ...(missing ? { missing_template: true } : {}),
  };
}

export function compileScopedInjectionMessage(resolved: ResolvedScope, dataDir: string): { text: string; hash: string } {
  const guard = readQuotaGuard(dataDir);
  const lines = ['[Agy Hub Scope Override]'];
  if (resolved.template_source !== 'global') {
    lines.push(`The scoped Responsibility Matrix “${resolved.template_name}” (\`${resolved.template_id}\`) overrides global \`rules/AGENTS.md\` for the current ${resolved.template_source}.`);
  }
  if (resolved.usage_priority_source !== 'global') {
    lines.push(`The effective usage priority is \`${resolved.usage_priority}\` for the current ${resolved.usage_priority_source}.`);
  }
  lines.push(guard ? compileQuotaPolicy(resolved.responsibilities, guard)
    : compileAgentsRoutingBlock(resolved.responsibilities, { codexAvailable: isCodexAvailable(dataDir) }));
  if (resolved.codex_account_id) {
    const id = resolved.codex_account_id;
    const account = loadCodexAccountsStore(dataDir).accounts.find(a => a.id === id);
    lines.push(`Pinned Codex account: ${account?.label && account.label !== id ? account.label + ' (' + id + ')' : id}.`);
  }
  const text = lines.join('\n\n');
  return { text, hash: createHash('sha256').update(text).digest('hex') };
}
