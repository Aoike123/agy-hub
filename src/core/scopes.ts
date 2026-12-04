import { createHash } from 'node:crypto';
import { loadCodexAccountsStore } from './codex-accounts.js';
import { atomicWriteJson, readJsonSafe, withFileLock } from './fs-atomic.js';
import { getScopesFilePath } from './paths.js';
import { quotaRoutingBlock, readQuotaGuard } from './quota-state.js';
import { buildPresetConfig, compileAgentsRoutingBlock, loadResponsibilities, type AvailableModelPool } from './responsibilities.js';
import type { ResolvedScope, ResponsibilityConfig, ScopeBinding, ScopesStore, ScopeTemplateOption, ScopeType } from './types.js';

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
  codex_account_id?: string | null;
  label?: string;
};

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
    if (binding.template_id || binding.codex_account_id) store[map] = { ...entries, [key]: binding };
    else delete entries[key];
    store.updated_at = updated_at;
    atomicWriteJson(path, store);
    return store;
  });
}

export function clearScopeBinding(dataDir: string, input: BindingKey): ScopesStore {
  return saveScopeBinding(dataDir, { ...input, template_id: null, codex_account_id: null });
}

const builtins = [
  { id: 'flagship', name: 'Flagship', description: 'Keep routine work with the main assistant and delegate specialist tasks.' },
  { id: 'balanced', name: 'Balanced', description: 'Share implementation and review across the available engines.' },
  { id: 'budget', name: 'Budget', description: 'Delegate more work to reduce main assistant usage.' },
  { id: 'main-dsh', name: 'Main DSH', description: 'Use DSH for the main delegated workload.' },
] as const;

export function listAvailableScopeTemplates(dataDir: string): ScopeTemplateOption[] {
  const custom = loadResponsibilities(dataDir).custom_templates ?? [];
  return [
    ...builtins.map(template => ({ ...template, kind: 'builtin' as const })),
    ...custom.map(({ id, name, description, usage_priority }) => ({ id, name, description, usage_priority, kind: 'custom' as const })),
  ];
}

export function resolveTemplateToConfig(templateId: string, globalResp: ResponsibilityConfig, pool?: AvailableModelPool): ResponsibilityConfig | null {
  const preset = builtins.find(t => t.id === templateId);
  if (preset) {
    const { default_delegation_model, default_wait_mode } = globalResp;
    return buildPresetConfig(preset.id, { default_delegation_model, default_wait_mode }, pool);
  }
  const template = globalResp.custom_templates?.find(t => t.id === templateId);
  if (!template) return null;
  return {
    ...globalResp, preset: 'custom', active_template_id: template.id,
    usage_priority: template.usage_priority ?? 'matrix',
    fallback_owner: template.fallback_owner ?? 'antigravity', rules: template.rules,
  };
}

export function resolveEffectiveScope(opts: {
  dataDir: string; conversationId?: string; workspacePaths?: string[]; cd?: string; pool?: AvailableModelPool;
}): ResolvedScope {
  const store = loadScopesStore(opts.dataDir);
  const globalResp = loadResponsibilities(opts.dataDir);
  const cid = opts.conversationId?.trim();
  const session = cid && Object.hasOwn(store.sessions, cid) ? store.sessions[cid] : undefined;
  let matched = '';
  for (const path of [opts.cd ?? '', ...(opts.workspacePaths ?? [])]) {
    const norm = normalizeScopeWorkspacePath(path);
    for (const ws of Object.keys(store.workspaces)) {
      if (ws.length > matched.length && (norm === ws || norm.startsWith(ws.endsWith('/') ? ws : ws + '/'))) matched = ws;
    }
  }
  const workspace = matched ? store.workspaces[matched] : undefined;
  let responsibilities = globalResp;
  let templateSource: ResolvedScope['template_source'] = 'global';
  let templateId = globalResp.active_template_id || globalResp.preset;
  let missing = false;
  for (const [source, binding] of [['session', session], ['workspace', workspace]] as const) {
    if (!binding?.template_id) continue;
    const config = resolveTemplateToConfig(binding.template_id, globalResp, opts.pool);
    if (config) {
      templateSource = source;
      templateId = binding.template_id;
      responsibilities = config;
      break;
    }
    missing = true;
  }
  const accountSource = session?.codex_account_id ? 'session' : workspace?.codex_account_id ? 'workspace' : 'global';
  const source = templateSource === 'session' || accountSource === 'session' ? 'session'
    : templateSource === 'workspace' || accountSource === 'workspace' ? 'workspace' : 'global';
  return {
    source, template_source: templateSource, template_id: templateId,
    template_name: builtins.find(t => t.id === templateId)?.name ?? globalResp.custom_templates?.find(t => t.id === templateId)?.name ?? templateId,
    codex_account_source: accountSource, codex_account_id: session?.codex_account_id || workspace?.codex_account_id || '',
    matched_workspace_key: matched, responsibilities, has_override: source !== 'global',
    ...(missing ? { missing_template: true } : {}),
  };
}

export function compileScopedInjectionMessage(resolved: ResolvedScope, dataDir: string): { text: string; hash: string } {
  const guard = readQuotaGuard(dataDir);
  const lines = [
    '[Agy Hub Scope Override]',
    `The scoped Responsibility Matrix “${resolved.template_name}” (\`${resolved.template_id}\`) overrides global \`rules/AGENTS.md\` for the current ${resolved.source}.`,
    guard ? quotaRoutingBlock(guard) : compileAgentsRoutingBlock(resolved.responsibilities),
  ];
  if (resolved.codex_account_id) {
    const id = resolved.codex_account_id;
    const account = loadCodexAccountsStore(dataDir).accounts.find(a => a.id === id);
    lines.push(`Pinned Codex account: ${account?.label && account.label !== id ? account.label + ' (' + id + ')' : id}.`);
  }
  const text = lines.join('\n\n');
  return { text, hash: createHash('sha256').update(text).digest('hex') };
}
