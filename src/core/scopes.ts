import { createHash } from 'node:crypto';
import { loadCodexAccountsStore } from './codex-accounts.js';
import { ALLOWED_VERIFICATION_POLICIES, ALLOWED_WORKTREE_POLICIES, loadRuntimeConfig } from './config.js';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import { collectAvailableModelPool } from './model-pool.js';
import { getScopesFilePath, resolveDataDir } from './paths.js';
import { readQuotaGuard } from './quota-state.js';
import {
  ALLOWED_USAGE_PRIORITIES, buildPresetConfig, compileAgentsRoutingBlock,
  canonicalPresetId, compileQuotaPolicy, containsManagedMarkers, isCodexAvailable, isDshAvailable,
  isPriorityEngineAvailable, loadResponsibilities, normalizeOwner, normalizeUsagePriority,
  stripManagedMarkers, type AvailableModelPool,
} from './responsibilities.js';
import type {
  ResolvedScope, ResponsibilityConfig, ScopeBinding, ScopesStore, ScopeTemplateOption,
  ScopeType, UsagePriority, VerificationPolicy, WorktreePolicy,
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

function normalizeScopeBinding(raw: ScopeBinding | undefined): ScopeBinding | undefined {
  if (!raw || typeof raw !== 'object') return raw;
  const usage_priority = raw.usage_priority ? normalizeUsagePriority(raw.usage_priority) : undefined;
  return { ...raw, ...(usage_priority ? { usage_priority } : {}) };
}

function readScopesStore(path: string): ScopesStore {
  const raw = readJsonSafe<Partial<ScopesStore>>(path);
  if (!raw || typeof raw !== 'object') {
    return { schema_version: 2, workspaces: {}, sessions: {}, updated_at: new Date().toISOString() };
  }
  const mapEntries = (entries: Record<string, ScopeBinding> | undefined) => Object.fromEntries(
    Object.entries(entries || {}).map(([k, v]) => [k, normalizeScopeBinding(v) ?? v]),
  );
  return {
    schema_version: 2,
    workspaces: mapEntries(raw.workspaces),
    sessions: mapEntries(raw.sessions),
    updated_at: typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : new Date().toISOString(),
  };
}

export function loadScopesStore(dataDir: string): ScopesStore {
  const path = getScopesFilePath(dataDir);
  try {
    return readScopesStore(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
    return withFileLock(path, () => readScopesStore(path));
  }
}

type BindingKey = { scope_type: ScopeType; key: string };
type BindingUpdate = BindingKey & {
  template_id?: string | null;
  usage_priority?: UsagePriority | '' | null;
  codex_account_id?: string | null;
  verification_policy?: VerificationPolicy | '' | null;
  worktree_policy?: WorktreePolicy | '' | null;
  extra_guidelines?: string | null;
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
      else if (ALLOWED_USAGE_PRIORITIES.has(priority)) {
        binding.usage_priority = normalizeUsagePriority(priority);
      } else throw new Error('Invalid usage_priority');
    }
    if (input.verification_policy !== undefined) {
      const value = input.verification_policy;
      if (value !== null && typeof value !== 'string') throw new Error('Invalid verification_policy');
      const pol = value?.trim().toLowerCase();
      if (!pol) delete binding.verification_policy;
      else if (ALLOWED_VERIFICATION_POLICIES.has(pol)) binding.verification_policy = pol as VerificationPolicy;
      else throw new Error('Invalid verification_policy');
    }
    if (input.worktree_policy !== undefined) {
      const value = input.worktree_policy;
      if (value !== null && typeof value !== 'string') throw new Error('Invalid worktree_policy');
      const pol = value?.trim().toLowerCase();
      if (!pol) delete binding.worktree_policy;
      else if (ALLOWED_WORKTREE_POLICIES.has(pol)) binding.worktree_policy = pol as WorktreePolicy;
      else throw new Error('Invalid worktree_policy');
    }
    if (input.extra_guidelines !== undefined) {
      const value = input.extra_guidelines;
      if (value !== null && typeof value !== 'string') throw new Error('Invalid extra_guidelines');
      const text = value?.trim() || '';
      if (containsManagedMarkers(text)) throw new Error('extra_guidelines cannot contain managed responsibility markers');
      if (text.length > 2000) throw new Error('extra_guidelines cannot exceed 2000 characters');
      const cleaned = stripManagedMarkers(text);
      if (cleaned) binding.extra_guidelines = cleaned;
      else delete binding.extra_guidelines;
    }
    if (binding.template_id || binding.usage_priority || binding.codex_account_id
      || binding.verification_policy || binding.worktree_policy || binding.extra_guidelines) {
      store[map] = { ...entries, [key]: binding };
    } else {
      delete entries[key];
    }
    store.updated_at = updated_at;
    atomicWriteJson(path, store);
    return store;
  });
}

export function clearScopeBinding(dataDir: string, input: BindingKey): ScopesStore {
  return saveScopeBinding(dataDir, {
    ...input,
    template_id: null,
    usage_priority: null,
    codex_account_id: null,
    verification_policy: null,
    worktree_policy: null,
    extra_guidelines: null,
  });
}

const builtins = [
  { id: 'flagship', name: 'Flagship', description: '主控写大部分代码，引擎负责攻坚、终审与大仓阅读' },
  { id: 'balanced', name: 'Balanced', description: '主控定契约与合流，多引擎并行实现' },
  { id: 'budget', name: 'Budget', description: '主控只做决策与验收，阅读与实现全部委派' },
] as const;

export function listAvailableScopeTemplates(dataDir: string, pool?: AvailableModelPool): ScopeTemplateOption[] {
  const custom = loadResponsibilities(dataDir, pool).custom_templates ?? [];
  const priorities = [...ALLOWED_USAGE_PRIORITIES] as UsagePriority[];
  return [
    ...builtins.map(template => ({ ...template, kind: 'builtin' as const, supported_priorities: [...priorities] })),
    ...custom.map(({ id, name, description, usage_priority }) => ({
      id, name, description, usage_priority, kind: 'custom' as const, supported_priorities: [...priorities],
    })),
  ];
}

export function resolveTemplateToConfig(templateId: string, globalResp: ResponsibilityConfig, pool?: AvailableModelPool, dataDir = resolveDataDir()): ResponsibilityConfig | null {
  const preset = canonicalPresetId(templateId);
  if (preset) {
    const { user_guidelines } = globalResp;
    const lang = loadRuntimeConfig({ dataDir }).prompt_lang || 'zh';
    const config = buildPresetConfig(
      preset,
      { user_guidelines },
      pool ?? collectAvailableModelPool(dataDir),
      lang,
    );
    const overrideRules = globalResp.preset_overrides?.[preset];
    if (overrideRules && overrideRules.length > 0) {
      config.rules = overrideRules.map(rule => ({ ...rule, path_globs: [...rule.path_globs] }));
    }
    config.auto_substitute = globalResp.auto_substitute !== false;
    return config;
  }
  const template = globalResp.custom_templates?.find(t => t.id === templateId);
  if (!template) return null;
  return {
    ...globalResp, preset: 'custom', active_template_id: template.id,
    usage_priority: normalizeUsagePriority(template.usage_priority, 'matrix'),
    fallback_owner: normalizeOwner(template.fallback_owner, 'host'), rules: template.rules,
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
  const runtimeCfg = loadRuntimeConfig({ dataDir: opts.dataDir, includeToml: false });
  const pool = opts.pool ?? collectAvailableModelPool(opts.dataDir);
  const globalResp = loadResponsibilities(opts.dataDir, pool);
  const cid = opts.conversationId?.trim();
  const session = cid && Object.hasOwn(store.sessions, cid) ? store.sessions[cid] : undefined;
  const matched = matchWorkspaceKey(store, [opts.cd ?? '', ...(opts.workspacePaths ?? [])]);
  const workspace = matched ? store.workspaces[matched] : undefined;
  const { templateSource, templateId, responsibilities, missing } = resolveScopeTemplate(opts.dataDir, globalResp, session, workspace, pool);
  const prioritySource = session?.usage_priority ? 'session' : workspace?.usage_priority ? 'workspace' : 'global';
  const rawPriority = normalizeUsagePriority(session?.usage_priority || workspace?.usage_priority || globalResp.usage_priority, 'matrix');
  let effectivePriority = rawPriority;
  if (rawPriority === 'codex' || rawPriority === 'dsh') {
    const availability = { codexAvailable: isCodexAvailable(opts.dataDir), dshAvailable: isDshAvailable(opts.dataDir) };
    if (!isPriorityEngineAvailable(rawPriority, availability)) effectivePriority = 'matrix';
  }
  const accountSource = session?.codex_account_id ? 'session' : workspace?.codex_account_id ? 'workspace' : 'global';
  const verifySource = session?.verification_policy ? 'session' : workspace?.verification_policy ? 'workspace' : 'global';
  const verificationPolicy: VerificationPolicy = session?.verification_policy || workspace?.verification_policy || runtimeCfg.verification_policy || 'minimal';
  const worktreeSource = session?.worktree_policy ? 'session' : workspace?.worktree_policy ? 'workspace' : 'global';
  const worktreePolicy: WorktreePolicy = session?.worktree_policy || workspace?.worktree_policy || runtimeCfg.worktree_policy || 'auto';
  const extraParts = [workspace?.extra_guidelines?.trim(), session?.extra_guidelines?.trim()].filter(Boolean) as string[];
  const extraGuidelines = extraParts.join('\n\n');
  const guidelinesSource: ScopeType | 'global' = session?.extra_guidelines?.trim()
    ? 'session' : workspace?.extra_guidelines?.trim() ? 'workspace' : 'global';
  const sources = [templateSource, prioritySource, accountSource, verifySource, worktreeSource, guidelinesSource];
  const source = sources.includes('session') ? 'session' : sources.includes('workspace') ? 'workspace' : 'global';
  return {
    source, template_source: templateSource, template_id: templateId,
    template_name: builtins.find(t => t.id === templateId)?.name ?? globalResp.custom_templates?.find(t => t.id === templateId)?.name ?? templateId,
    codex_account_source: accountSource, codex_account_id: session?.codex_account_id || workspace?.codex_account_id || '',
    usage_priority_source: prioritySource, usage_priority: effectivePriority,
    verification_policy_source: verifySource, verification_policy: verificationPolicy,
    worktree_policy_source: worktreeSource, worktree_policy: worktreePolicy,
    ...(extraGuidelines ? { extra_guidelines: extraGuidelines } : {}),
    matched_workspace_key: matched, responsibilities: { ...responsibilities, usage_priority: effectivePriority }, has_override: source !== 'global',
    ...(missing ? { missing_template: true } : {}),
  };
}

export function compileScopedInjectionMessage(resolved: ResolvedScope, dataDir: string): { text: string; hash: string } {
  const guard = readQuotaGuard(dataDir);
  const lang = loadRuntimeConfig({ dataDir }).prompt_lang || 'zh';
  const scopeNameZh = (src: ScopeType) => (src === 'session' ? '会话' : '工作区');
  const lines = ['[Agy Hub Scope Override]'];
  if (resolved.template_source !== 'global') {
    lines.push(lang === 'en'
      ? `The scoped Responsibility Matrix “${resolved.template_name}” (\`${resolved.template_id}\`) overrides global \`rules/AGENTS.md\` for the current ${resolved.template_source}.`
      : `当前${scopeNameZh(resolved.template_source)}已启用局部职责方案「${resolved.template_name}」（\`${resolved.template_id}\`），覆盖全局 \`rules/AGENTS.md\` 路由矩阵。`);
  }
  if (resolved.usage_priority_source !== 'global') {
    lines.push(lang === 'en'
      ? `The effective usage priority is \`${resolved.usage_priority}\` for the current ${resolved.usage_priority_source}.`
      : `当前${scopeNameZh(resolved.usage_priority_source)}已覆盖算力模式为 \`${resolved.usage_priority}\`。`);
  }
  if (resolved.verification_policy_source !== 'global') {
    lines.push(lang === 'en'
      ? `The effective verification policy is \`${resolved.verification_policy}\` for the current ${resolved.verification_policy_source}.`
      : `当前${scopeNameZh(resolved.verification_policy_source)}已覆盖验证策略为 \`${resolved.verification_policy}\`。`);
  }
  if (resolved.worktree_policy_source !== 'global') {
    lines.push(lang === 'en'
      ? `The effective worktree isolation policy is \`${resolved.worktree_policy}\` for the current ${resolved.worktree_policy_source}.`
      : `当前${scopeNameZh(resolved.worktree_policy_source)}已覆盖 Worktree 策略为 \`${resolved.worktree_policy}\`。`);
  }
  const dshAvailable = isDshAvailable(dataDir);
  const compileOpts = {
    lang,
    mode: 'delta' as const,
    verificationPolicy: resolved.verification_policy,
    extraGuidelines: resolved.extra_guidelines,
  };
  lines.push(guard
    ? compileQuotaPolicy(resolved.responsibilities, guard, dshAvailable, compileOpts)
    : compileAgentsRoutingBlock(resolved.responsibilities, { codexAvailable: isCodexAvailable(dataDir), dshAvailable, ...compileOpts }));
  if (resolved.codex_account_id) {
    const id = resolved.codex_account_id;
    const account = loadCodexAccountsStore(dataDir).accounts.find(a => a.id === id);
    const label = account?.label && account.label !== id ? `${account.label} (${id})` : id;
    lines.push(lang === 'en' ? `Pinned Codex account: ${label}.` : `已锁定 Codex 账号：${label}。`);
  }
  const text = lines.join('\n\n');
  return { text, hash: createHash('sha256').update(text).digest('hex') };
}
