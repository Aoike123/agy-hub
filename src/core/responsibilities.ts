import { existsSync, readFileSync, rmSync } from 'node:fs';
import { isDshPoolGatewayId } from './dsh-pools.js';
import {
  ALLOWED_BACKENDS,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_SANDBOXES,
  loadRuntimeConfig,
} from './config.js';
import { atomicWriteJson, atomicWriteText, readJsonSafe, withFileLock } from './fs-atomic.js';
import { assertSafeId, getResponsibilitiesFilePath, getRulesAgentsPath } from './paths.js';
import { quotaGuardPath, quotaRoutingBlock, readQuotaGuard } from './quota-state.js';
import { resolveHostVerificationRule } from './verification-policy.js';
import {
  RULE_VERIFY_MODES,
  RULE_WORKSPACE_MODES,
  type BackendSelection,
  type CustomResponsibilityTemplate,
  type PromptLang,
  type QuotaGuard,
  type ReasoningEffort,
  type ResponsibilityConfig,
  type ResponsibilityOwner,
  type ResponsibilityPreset,
  type ResponsibilityRule,
  type RuleVerifyMode,
  type RuleWorkspaceMode,
  type SandboxMode,
  type UsagePriority,
  type UserGuidelinesConfig,
  type VerificationPolicy,
} from './types.js';

export const ALLOWED_USAGE_PRIORITIES = new Set<string>(['matrix', 'host', 'codex', 'dsh']);
export const ALLOWED_RULE_VERIFY_MODES = new Set<string>(RULE_VERIFY_MODES);
export const ALLOWED_RULE_WORKSPACE_MODES = new Set<string>(RULE_WORKSPACE_MODES);
export const BUILTIN_PRESET_IDS = ['flagship', 'balanced', 'budget'] as const;
export const USER_GUIDELINES_MAX_CHARS = 4000;

export const DEFAULT_USER_GUIDELINES: UserGuidelinesConfig = {
  enabled: false,
  text: '',
};

export function normalizeOwner(raw: unknown, fallback: ResponsibilityOwner = 'worker'): ResponsibilityOwner {
  const norm = String(raw || '').trim().toLowerCase();
  if (norm === 'host') return 'host';
  if (norm === 'worker') return 'worker';
  return fallback;
}

export function normalizeUsagePriority(raw: unknown, fallback: UsagePriority = 'matrix'): UsagePriority {
  const norm = String(raw || '').trim().toLowerCase();
  if (norm === 'host' || norm === 'codex' || norm === 'dsh' || norm === 'matrix') return norm;
  return fallback;
}

export const RESPONSIBILITIES_START_MARKER = '<!-- agy-hub:responsibilities:start -->';
export const RESPONSIBILITIES_END_MARKER = '<!-- agy-hub:responsibilities:end -->';

export interface AvailableModelPool {
  codexModels?: string[];
  dshGateways?: Array<{ id: string; models: string[]; default_model?: string }>;
  preferredDshGatewayId?: string;
}

function pickCodexDefault(
  tier: 'hard' | 'review',
  pool?: AvailableModelPool,
): { gateway_id: string; model: string } {
  if (pool === undefined) return { gateway_id: '', model: '' };
  const codexModels = (pool.codexModels || []).map(model => String(model || '').trim()).filter(Boolean);
  const pattern = tier === 'hard' ? /(astra|pro|opus|max)/i : /(sol|sonnet|fable)/i;
  const hit = codexModels.find(model => pattern.test(model));
  const model = tier === 'hard'
    ? (hit || codexModels[0] || '')
    : (hit || codexModels[1] || codexModels[0] || '');
  return { gateway_id: 'codex-native', model };
}

function pickDshDefault(pool?: AvailableModelPool): { gateway_id: string; model: string } {
  if (pool === undefined) return { gateway_id: '', model: '' };
  const gateways = pool.dshGateways || [];
  const preferred = pool.preferredDshGatewayId
    ? gateways.find(gw => gw.id === pool.preferredDshGatewayId)
    : undefined;
  const gateway = preferred
    || gateways.find(gw => isDshPoolGatewayId(gw.id))
    || gateways[0];
  if (!gateway) return { gateway_id: '', model: '' };
  return { gateway_id: gateway.id, model: String(gateway.default_model || gateway.models[0] || '').trim() };
}

type BilingualText = Record<PromptLang, string>;

interface RoleTextEntry {
  name: BilingualText;
  match: BilingualText;
  notes: BilingualText;
}

const ROLE_TEXTS: Record<string, RoleTextEntry> = {
  'main-daily': {
    name: { zh: '全栈日常主力与实机验收', en: 'Full-stack daily lead & live check' },
    match: {
      zh: '日常开发、需求拆解、界面交互、跨模块合流与最终实机验收',
      en: 'Routine features, requirement breakdown, UI/UX, cross-module integration, and final live check',
    },
    notes: {
      zh: '把关需求拆解、合流验证与最终实机验收',
      en: 'Own requirement breakdown, integration checks, and final live verification',
    },
  },
  'main-orchestrate': {
    name: { zh: '契约编排、合流与实机验收', en: 'Contract orchestration, integration & live check' },
    match: {
      zh: '需求拆解、接口契约与文件边界划分、任务分发、合流后跨模块验证、界面交互与最终实机验收',
      en: 'Requirement breakdown, interface contracts, file boundaries, dispatch, post-merge checks, UI, and final live check',
    },
    notes: {
      zh: '分发前写清允许修改的文件与局部验收命令；合流后统一执行跨模块验证',
      en: 'Specify allowed files and local check commands before dispatch; run cross-module checks after merging',
    },
  },
  'main-lite': {
    name: { zh: '决策、视觉定调与实机验收', en: 'Decisions, visual direction & live check' },
    match: {
      zh: '需求拆解、架构与接口契约拍板、核心视觉定调、一两行的顺手小改与最终实机验收',
      en: 'Requirement breakdown, architecture/interface sign-off, visual direction, tiny 1-2 line tweaks, and final live check',
    },
    notes: {
      zh: '聚焦决策、视觉定调与验收，阅读与实现按矩阵分发给外部引擎',
      en: 'Focus on decisions, visuals, and acceptance; route reading and implementation by matrix',
    },
  },
  'hard-fix': {
    name: { zh: '疑难攻坚与深层根因', en: 'Hard fixes & deep root-cause debugging' },
    match: {
      zh: '跨模块根因调试、并发竞态、复杂状态机，以及两次尝试后仍未解决的问题；不承接常规并行实现',
      en: 'Cross-module root-cause debugging, race conditions, complex state machines, and issues unresolved after 2 attempts—NOT routine parallel implementation',
    },
    notes: {
      zh: '派单附契约边界与局部验收命令；一步完成定位修复并汇报根因、改动与残留风险',
      en: 'Include contract boundaries and local check commands; locate and fix end-to-end, reporting root cause, changes, and residual risks',
    },
  },
  'core-build': {
    name: { zh: '核心逻辑与跨模块重构', en: 'Core logic & cross-module refactoring' },
    match: {
      zh: '复杂核心逻辑、跨模块重构与疑难定位',
      en: 'Complex core logic, cross-module refactoring, and deep debugging',
    },
    notes: {
      zh: '派单附契约边界与局部验收命令；一步完成定位重构并汇报根因、改动与残留风险',
      en: 'Include contract boundaries and local check commands; complete end-to-end, reporting root cause, changes, and residual risks',
    },
  },
  'impl-dsh': {
    name: { zh: '常规功能并行实现', en: 'Parallel routine implementation' },
    match: {
      zh: '所有边界明确的并行实现：前后端功能、核心模块、0→1 新代码、批量改造、脚本工具，以及文档与文案撰写润色',
      en: 'All well-scoped parallel implementation: frontend/backend features, core modules, 0-to-1 new code, batch edits, scripts/tooling, and documentation/copywriting',
    },
    notes: {
      zh: '仅修改分配文件并跑通局部检查，完成后交审查规则复核',
      en: 'Edit only assigned files, run local checks, and hand off for review',
    },
  },
  'longform-dsh': {
    name: { zh: '大段新代码与模块 0→1', en: 'Large new code & 0-to-1 modules' },
    match: {
      zh: '单轮大段新代码、组件或模块 0→1、结合截图修复',
      en: 'Substantial new code, 0-to-1 components/modules, and screenshot-guided fixes',
    },
    notes: {
      zh: '仅修改分配文件并跑通局部检查，完成后交审查规则复核',
      en: 'Edit only assigned files, run local checks, and hand off for review',
    },
  },
  'code-review': {
    name: { zh: '关键改动终审与深度审计', en: 'Critical diff review & deep audit' },
    match: {
      zh: '核心或高风险 Diff 终审、全仓/模块深度代码审计、并发与安全隐患排查',
      en: 'Final review of core/high-risk diffs, module-wide audits, and concurrency/security checks',
    },
    notes: {
      zh: '只读审查：仅报 P0/P1 阻断问题、并发/安全隐患与缺失关键回归验证，每条附文件行号与触发条件',
      en: 'Read-only review: report only P0/P1 blockers, concurrency/security risks, and missing regression checks with file/line and trigger',
    },
  },
  'code-review-balanced': {
    name: { zh: '并行产出与核心改动审查', en: 'Parallel output & core diff review' },
    match: {
      zh: '所有并行产出与核心改动的独立审查',
      en: 'Independent review of all parallel worker outputs and core changes',
    },
    notes: {
      zh: '只读审查：核对文件边界、需求遗漏、并发/状态风险与测试有效性；仅报 P0/P1 阻断问题并附行号与影响',
      en: 'Read-only review: verify file scope, missing requirements, state/concurrency risks, and test validity; report only P0/P1 blockers with line numbers and impact',
    },
  },
  'docs-dsh': {
    name: { zh: '中文文档与文案', en: 'Documentation & copywriting' },
    match: {
      zh: 'README、CHANGELOG、发布说明、界面文案与 i18n 中文词条的撰写与润色',
      en: 'Authoring and polishing README, CHANGELOG, release notes, UI copy, and i18n strings',
    },
    notes: {
      zh: '只改分配的文档与文案文件；自然表达、去 AI 腔，术语、数字、命令与链接以仓库现状为准',
      en: 'Edit only assigned doc/copy files; keep prose natural and verify terms, numbers, commands, and links against the repo',
    },
  },
  'research-dsh': {
    name: { zh: '大仓只读调研', en: 'Read-only codebase research' },
    match: {
      zh: '跨模块只读扫库、调用链追踪与长日志梳理',
      en: 'Cross-module repo scanning, call-chain tracing, and long log analysis',
    },
    notes: {
      zh: '只读调研：只返回带文件路径与行号的结构化结论，未实际读取的内容不推测',
      en: 'Read-only: return structured findings with file paths and line numbers only; never guess unread code',
    },
  },
};

function resolveRoleTextKey(rule: ResponsibilityRule): string | undefined {
  if (rule.id === 'code-review' || rule.id === 'code-review-m4' || rule.id === 'code-review-dsh') {
    const balanced = ROLE_TEXTS['code-review-balanced'];
    const candidates = [balanced.name.zh, balanced.name.en];
    if (candidates.includes(rule.name)) return 'code-review-balanced';
    return 'code-review';
  }
  if (rule.id === 'hard-fix-kimi' || rule.id === 'hard-fix-dsh') return 'hard-fix';
  if (rule.id === 'core-build-kimi') return 'core-build';
  return Object.hasOwn(ROLE_TEXTS, rule.id) ? rule.id : undefined;
}

function matchEntryField(value: string, text: BilingualText, targetLang: PromptLang): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (trimmed === text.zh || trimmed === text.en) {
    return text[targetLang];
  }
  return value;
}

export function localizeBuiltinRuleText(
  rule: ResponsibilityRule,
  lang: PromptLang = 'zh',
): Pick<ResponsibilityRule, 'name' | 'match_description' | 'notes'> {
  const key = resolveRoleTextKey(rule);
  if (!key) {
    return { name: rule.name, match_description: rule.match_description, notes: rule.notes };
  }
  const entry = ROLE_TEXTS[key];
  return {
    name: matchEntryField(rule.name, entry.name, lang),
    match_description: matchEntryField(rule.match_description, entry.match, lang),
    notes: matchEntryField(rule.notes, entry.notes, lang),
  };
}

type PresetId = Exclude<ResponsibilityPreset, 'custom'>;

export function canonicalPresetId(id: string): typeof BUILTIN_PRESET_IDS[number] | undefined {
  if (id === 'flagship' || id === 'balanced' || id === 'budget') return id;
  return undefined;
}

function makePresetRules(preset: PresetId, pool?: AvailableModelPool, lang: PromptLang = 'zh'): ResponsibilityRule[] {
  const dshDefault = pickDshDefault(pool);
  const routes = {
    main: { owner: 'host' as ResponsibilityOwner, backend: '' as BackendSelection, gateway_id: '', model: '' },
    codexHard: { owner: 'worker' as ResponsibilityOwner, backend: 'codex' as BackendSelection, ...pickCodexDefault('hard', pool) },
    codexReview: { owner: 'worker' as ResponsibilityOwner, backend: 'codex' as BackendSelection, ...pickCodexDefault('review', pool) },
    dsh: { owner: 'worker' as ResponsibilityOwner, backend: 'dsh' as BackendSelection, ...dshDefault },
  };

  function rule(
    priority: number, id: string, textKey: keyof typeof ROLE_TEXTS, route: keyof typeof routes,
    reasoning_effort: ReasoningEffort, sandbox: SandboxMode = 'workspace-write',
    opts?: { verify_mode?: RuleVerifyMode; workspace?: RuleWorkspaceMode },
  ): ResponsibilityRule {
    const entry = ROLE_TEXTS[textKey];
    return {
      priority,
      id,
      name: entry.name[lang],
      match_description: entry.match[lang],
      ...routes[route],
      reasoning_effort,
      notes: entry.notes[lang],
      sandbox,
      enabled: true,
      path_globs: [],
      strict_guard: false,
      ...(opts?.verify_mode && opts.verify_mode !== 'inherit' ? { verify_mode: opts.verify_mode } : {}),
      ...(opts?.workspace && opts.workspace !== 'auto' ? { workspace: opts.workspace } : {}),
    };
  }

  function hardPair(priority: number, codexEffort: ReasoningEffort): ResponsibilityRule[] {
    return [
      { ...rule(priority, 'hard-fix', 'hard-fix', 'codexHard', codexEffort, 'workspace-write', { verify_mode: 'risk_test' }), exclusive_group: 'hard' },
      { ...rule(priority + 1, 'hard-fix-dsh', 'hard-fix', 'dsh', 'max', 'workspace-write', { verify_mode: 'risk_test' }), exclusive_group: 'hard' },
    ];
  }

  function reviewPair(priority: number, textKey: 'code-review' | 'code-review-balanced'): ResponsibilityRule[] {
    return [
      { ...rule(priority, 'code-review', textKey, 'codexReview', 'max', 'read-only'), exclusive_group: 'review' },
      { ...rule(priority + 1, 'code-review-dsh', textKey, 'dsh', 'max', 'read-only'), exclusive_group: 'review' },
    ];
  }

  switch (canonicalPresetId(preset)) {
    case 'balanced':
      return [
        rule(10, 'main-orchestrate', 'main-orchestrate', 'main', ''),
        rule(20, 'impl-dsh', 'impl-dsh', 'dsh', 'max', 'workspace-write', { verify_mode: 'local_check' }),
        rule(30, 'research-dsh', 'research-dsh', 'dsh', 'max', 'read-only'),
        ...reviewPair(40, 'code-review-balanced'),
        ...hardPair(50, 'high'),
      ];
    case 'budget':
      return [
        rule(10, 'main-lite', 'main-lite', 'main', ''),
        rule(20, 'impl-dsh', 'impl-dsh', 'dsh', 'max', 'workspace-write', { verify_mode: 'local_check' }),
        rule(30, 'research-dsh', 'research-dsh', 'dsh', 'max', 'read-only'),
        ...reviewPair(40, 'code-review'),
        ...hardPair(50, 'max'),
      ];
    default:
      return [
        rule(10, 'main-daily', 'main-daily', 'main', ''),
        ...hardPair(20, 'max'),
        ...reviewPair(30, 'code-review'),
        rule(40, 'research-dsh', 'research-dsh', 'dsh', 'max', 'read-only'),
      ];
  }
}

export function buildBuiltinPresetsMap(
  pool?: AvailableModelPool,
  lang: PromptLang = 'zh',
  overrides?: ResponsibilityConfig['preset_overrides'],
): Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]> {
  return Object.fromEntries(BUILTIN_PRESET_IDS.map(id => {
    const override = overrides?.[id];
    const rules = override && override.length > 0 ? override : makePresetRules(id, pool, lang);
    return [id, rules.map((rule, index) => normalizeResponsibilityRule(rule, index))];
  })) as Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]>;
}

export function buildPresetConfig(
  preset: Exclude<ResponsibilityPreset, 'custom'> = 'flagship',
  overrides?: Partial<Pick<ResponsibilityConfig, 'usage_priority' | 'fallback_owner' | 'user_guidelines'>>,
  pool?: AvailableModelPool,
  lang: PromptLang = 'zh',
): ResponsibilityConfig {
  const storedPreset = canonicalPresetId(preset) ?? 'flagship';
  const usagePriority = normalizeUsagePriority(overrides?.usage_priority, 'matrix');
  return {
    schema_version: 2,
    preset: storedPreset,
    auto_substitute: true,
    usage_priority: usagePriority,
    user_guidelines: overrides?.user_guidelines
      ? normalizeUserGuidelines(overrides.user_guidelines)
      : { ...DEFAULT_USER_GUIDELINES },
    fallback_owner: normalizeOwner(overrides?.fallback_owner, storedPreset === 'budget' ? 'worker' : 'host'),
    rules: makePresetRules(storedPreset, pool, lang),
    updated_at: new Date().toISOString(),
  };
}

export function normalizeResponsibilityRule(raw: unknown, index = 0): ResponsibilityRule {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Rule #${index + 1} must be an object`);
  }
  const r = raw as Record<string, unknown>;
  const id = assertSafeId(String(r.id || `rule-${index + 1}`), 'responsibility rule id');
  const name = String(r.name || '').trim();
  if (!name) {
    throw new Error(`Rule "${id}" must have a non-empty name`);
  }
  const match_description = String(r.match_description || '').trim();
  if (!match_description) {
    throw new Error(`Rule "${name}" must have a match_description`);
  }
  const ownerRaw = String(r.owner || 'worker').trim().toLowerCase();
  if (ownerRaw !== 'host' && ownerRaw !== 'worker') {
    throw new Error(`Rule "${id}" has invalid owner: ${ownerRaw}`);
  }
  const owner = ownerRaw as ResponsibilityOwner;
  const group = owner === 'host' ? '' : String(r.exclusive_group ?? '').trim();

  const backendRaw = String(r.backend ?? (owner === 'worker' ? 'auto' : '')).trim().toLowerCase();
  if (!ALLOWED_BACKENDS.has(backendRaw)) {
    throw new Error(`Rule "${id}" has invalid backend: ${backendRaw}`);
  }
  const gateway_id = owner === 'host' ? '' : String(r.gateway_id || '').trim();
  const backend: BackendSelection = isDshPoolGatewayId(gateway_id) ? 'dsh' : owner === 'host' ? '' : (backendRaw as BackendSelection);
  const model = owner === 'host' ? '' : String(r.model || '').trim();

  const sandboxRaw = String(r.sandbox || 'workspace-write').trim();
  if (!ALLOWED_SANDBOXES.has(sandboxRaw)) {
    throw new Error(`Rule "${id}" has invalid sandbox: ${sandboxRaw}`);
  }

  const effortRaw = String(r.reasoning_effort || '').trim().toLowerCase();
  if (!ALLOWED_REASONING_EFFORTS.has(effortRaw)) {
    throw new Error(`Rule "${id}" has invalid reasoning_effort: ${effortRaw}`);
  }

  const path_globs = Array.isArray(r.path_globs)
    ? r.path_globs
        .map((g) => String(g || '').trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
    : [];

  const rawPriority = Number(r.priority ?? (index + 1) * 10);
  const approvalPolicy = r.approval_policy;
  if (approvalPolicy !== undefined && approvalPolicy !== 'ask' && approvalPolicy !== 'never') {
    throw new Error(`Rule "${id}" has invalid approval_policy`);
  }
  if (r.browser !== undefined && typeof r.browser !== 'boolean') throw new Error(`Rule "${id}" has invalid browser setting`);
  if (r.subagent !== undefined && typeof r.subagent !== 'boolean') throw new Error(`Rule "${id}" has invalid subagent setting`);
  const verifyModeRaw = r.verify_mode !== undefined && r.verify_mode !== null ? String(r.verify_mode).trim().toLowerCase() : '';
  if (verifyModeRaw && !ALLOWED_RULE_VERIFY_MODES.has(verifyModeRaw)) {
    throw new Error(`Rule "${id}" has invalid verify_mode: ${String(r.verify_mode)}`);
  }
  const verifyMode = owner === 'worker' && verifyModeRaw && verifyModeRaw !== 'inherit'
    ? (verifyModeRaw as RuleVerifyMode) : undefined;
  const workspaceRaw = r.workspace !== undefined && r.workspace !== null ? String(r.workspace).trim().toLowerCase() : '';
  if (workspaceRaw && !ALLOWED_RULE_WORKSPACE_MODES.has(workspaceRaw)) {
    throw new Error(`Rule "${id}" has invalid workspace: ${String(r.workspace)}`);
  }
  const workspaceMode = owner === 'worker' && workspaceRaw && workspaceRaw !== 'auto'
    ? (workspaceRaw as RuleWorkspaceMode) : undefined;
  const priority = Number.isFinite(rawPriority) ? Math.round(rawPriority) : (index + 1) * 10;

  return {
    id,
    name,
    enabled: r.enabled === undefined ? true : Boolean(r.enabled),
    ...(group ? { exclusive_group: assertSafeId(group, 'exclusive_group') } : {}),
    priority,
    match_description,
    path_globs,
    owner,
    backend,
    gateway_id,
    model,
    sandbox: sandboxRaw as SandboxMode,
    reasoning_effort: effortRaw as ReasoningEffort,
    strict_guard: owner === 'worker' ? Boolean(r.strict_guard) : false,
    ...(r.browser !== undefined ? { browser: r.browser } : {}),
    ...(r.subagent !== undefined ? { subagent: r.subagent } : {}),
    ...(approvalPolicy !== undefined ? { approval_policy: approvalPolicy } : {}),
    ...(verifyMode ? { verify_mode: verifyMode } : {}),
    ...(workspaceMode ? { workspace: workspaceMode } : {}),
    notes: String(r.notes || '').trim(),
  };
}

export function hasEnabledRuleForPriority(
  rules: ResponsibilityRule[],
  priority: UsagePriority = 'matrix',
  availability?: RuleEngineAvailability,
): boolean {
  if (priority === 'matrix') return true;
  if (priority === 'host') return rules.some((r) => r.enabled && r.owner === 'host');
  if (priority === 'codex' || priority === 'dsh') {
    return rules.some(r => r.enabled && r.owner === 'worker' && ruleBackend(r) === priority
      && (!availability || isRuleEngineAvailable(r, availability)));
  }
  return true;
}

const MAX_CUSTOM_TEMPLATES = 24;

function normalizeTemplateRules(rawRules: unknown): ResponsibilityRule[] {
  if (!Array.isArray(rawRules)) {
    throw new Error('Template rules must be an array');
  }
  const seenIds = new Set<string>();
  const rules = rawRules.map((item, idx) => {
    const rule = normalizeResponsibilityRule(item, idx);
    if (seenIds.has(rule.id)) {
      throw new Error(`Duplicate responsibility rule id: ${rule.id}`);
    }
    seenIds.add(rule.id);
    return rule;
  });
  return rules.sort((a, b) => a.priority - b.priority);
}

function normalizePresetOverrides(
  raw: unknown,
  strict = false,
): ResponsibilityConfig['preset_overrides'] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('preset_overrides must be an object');
    return undefined;
  }
  const out: Partial<Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]>> = {};
  for (const id of BUILTIN_PRESET_IDS) {
    const value = (raw as Record<string, unknown>)[id];
    if (value === undefined) continue;
    try {
      out[id] = normalizeTemplateRules(value);
    } catch (err) {
      if (strict) throw err;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeCustomTemplates(raw: unknown, strict = false): CustomResponsibilityTemplate[] {
  if (!Array.isArray(raw)) return [];
  if (strict && raw.length > MAX_CUSTOM_TEMPLATES) {
    throw new Error(`Cannot exceed ${MAX_CUSTOM_TEMPLATES} custom templates`);
  }
  const items = raw.slice(0, MAX_CUSTOM_TEMPLATES);
  const out: CustomResponsibilityTemplate[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < items.length; i += 1) {
    try {
      const entry = items[i];
      if (!entry || typeof entry !== 'object') {
        throw new Error(`Template #${i + 1} must be an object`);
      }
      const t = entry as Record<string, unknown>;
      const id = assertSafeId(String(t.id || `tpl-${i + 1}`), 'custom template id');
      if (seenIds.has(id)) {
        throw new Error(`Duplicate custom template id: ${id}`);
      }
      const name = String(t.name || '').trim().slice(0, 40);
      if (!name) {
        throw new Error(`Template "${id}" must have a non-empty name`);
      }
      const description = typeof t.description === 'string' ? t.description.trim().slice(0, 120) : '';
      const usage_priority = normalizeUsagePriority(t.usage_priority, 'matrix');
      const fallback_owner = normalizeOwner(t.fallback_owner, 'host');
      const rules = normalizeTemplateRules(t.rules);
      seenIds.add(id);
      out.push({
        id,
        name,
        ...(description ? { description } : {}),
        usage_priority,
        fallback_owner,
        rules,
        ...(typeof t.created_at === 'string' && t.created_at ? { created_at: t.created_at } : {}),
        ...(typeof t.updated_at === 'string' && t.updated_at ? { updated_at: t.updated_at } : {}),
      });
    } catch (err) {
      if (strict) throw err;
    }
  }
  return out;
}

export function containsManagedMarkers(text: string): boolean {
  return text.includes(RESPONSIBILITIES_START_MARKER) || text.includes(RESPONSIBILITIES_END_MARKER);
}

export function stripManagedMarkers(text: string): string {
  return text
    .replaceAll(RESPONSIBILITIES_START_MARKER, '')
    .replaceAll(RESPONSIBILITIES_END_MARKER, '')
    .trim();
}

export function normalizeUserGuidelines(raw: unknown, strict = false): UserGuidelinesConfig {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_USER_GUIDELINES };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('user_guidelines must be an object');
    return { ...DEFAULT_USER_GUIDELINES };
  }
  const r = raw as Record<string, unknown>;
  if (strict && r.enabled !== undefined && typeof r.enabled !== 'boolean') {
    throw new Error('user_guidelines.enabled must be a boolean');
  }
  if (strict && r.text !== undefined && typeof r.text !== 'string') {
    throw new Error('user_guidelines.text must be a string');
  }
  const enabled = Boolean(r.enabled);
  const rawText = typeof r.text === 'string' ? r.text.trim() : '';
  if (strict && containsManagedMarkers(rawText)) {
    throw new Error('User guidelines cannot contain managed responsibility markers');
  }
  if (strict && rawText.length > USER_GUIDELINES_MAX_CHARS) {
    throw new Error(`user_guidelines.text cannot exceed ${USER_GUIDELINES_MAX_CHARS} characters`);
  }
  return {
    enabled,
    text: stripManagedMarkers(rawText).slice(0, USER_GUIDELINES_MAX_CHARS),
  };
}

export function validateResponsibilityConfig(
  raw: unknown,
  options: { strict?: boolean } = {},
): ResponsibilityConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Responsibilities config must be an object');
  }
  const c = raw as Record<string, unknown>;
  const presetRaw = String(c.preset || 'custom').trim().toLowerCase();
  const validPresets = new Set(['flagship', 'balanced', 'budget', 'custom']);
  const preset: ResponsibilityPreset = validPresets.has(presetRaw)
    ? (presetRaw as ResponsibilityPreset)
    : 'custom';

  const usage_priority = normalizeUsagePriority(c.usage_priority, 'matrix');
  const fallback_owner = normalizeOwner(c.fallback_owner, 'host');

  const rules = normalizeTemplateRules(c.rules);
  const custom_templates = normalizeCustomTemplates(c.custom_templates, Boolean(options.strict));
  const preset_overrides = normalizePresetOverrides(c.preset_overrides, Boolean(options.strict));
  const rawActiveId = typeof c.active_template_id === 'string' ? c.active_template_id.trim() : '';
  const active_template_id = rawActiveId && custom_templates.some((t) => t.id === rawActiveId)
    ? rawActiveId
    : '';

  const user_guidelines = c.user_guidelines !== undefined
    ? normalizeUserGuidelines(c.user_guidelines, Boolean(options.strict))
    : { ...DEFAULT_USER_GUIDELINES };

  if (options.strict && !hasEnabledRuleForPriority(rules, 'host')) {
    throw new Error('当前宿主分组必须保留至少一条已启用场景，无法清空。');
  }

  return {
    schema_version: 2,
    preset,
    auto_substitute: c.auto_substitute !== false,
    ...(active_template_id ? { active_template_id } : {}),
    ...(custom_templates.length > 0 ? { custom_templates } : {}),
    ...(preset_overrides ? { preset_overrides } : {}),
    usage_priority,
    user_guidelines,
    fallback_owner,
    rules,
    updated_at: typeof c.updated_at === 'string' && c.updated_at ? c.updated_at : new Date().toISOString(),
  };
}

export function loadResponsibilities(dataDir: string, pool?: AvailableModelPool): ResponsibilityConfig {
  const path = getResponsibilitiesFilePath(dataDir);
  const raw = readJsonSafe(path);
  if (!raw) {
    return buildPresetConfig('flagship', undefined, pool);
  }
  try {
    return validateResponsibilityConfig(raw);
  } catch {
    return buildPresetConfig('flagship', undefined, pool);
  }
}

function ruleBackend(rule: ResponsibilityRule): BackendSelection {
  return isDshPoolGatewayId(rule.gateway_id) ? 'dsh' : rule.backend;
}

type RuleEngineAvailability = { codexAvailable: boolean; dshAvailable?: boolean };

export function isPriorityEngineAvailable(priority: UsagePriority, availability: RuleEngineAvailability): boolean {
  if (priority === 'codex') return availability.codexAvailable;
  if (priority === 'dsh') return availability.dshAvailable !== false;
  return true;
}

export function isRuleEngineAvailable(rule: ResponsibilityRule, opts: RuleEngineAvailability): boolean {
  if (rule.owner === 'host') return true;
  if (ruleBackend(rule) === 'codex') return opts.codexAvailable;
  if (ruleBackend(rule) === 'dsh') return opts.dshAvailable !== false;
  if (rule.gateway_id === 'codex-native') return opts.codexAvailable;
  return opts.codexAvailable || opts.dshAvailable !== false;
}

function resolveUsagePriority(raw: UsagePriority | undefined, opts: RuleEngineAvailability): UsagePriority {
  const normalized = normalizeUsagePriority(raw, 'matrix');
  return ALLOWED_USAGE_PRIORITIES.has(normalized) && isPriorityEngineAvailable(normalized, opts) ? normalized : 'matrix';
}

export function resolveEffectiveRules(config: ResponsibilityConfig, opts: RuleEngineAvailability): {
  rules: ResponsibilityRule[]; substituted: string[]; rerouted: string[]; prioritySelected: string[];
} {
  const priority = resolveUsagePriority(config.usage_priority, opts);
  const preferredBackend = priority === 'codex' || priority === 'dsh' ? priority : undefined;
  const substituted: string[] = [];
  const rerouted: string[] = [];
  const prioritySelected: string[] = [];
  const rules = config.rules.map(rule => ({ ...rule, path_globs: [...rule.path_globs] }));
  // Stable sort keeps the user's order for candidates with equal priority.
  const candidates = rules.filter(rule => rule.enabled).sort((a, b) => a.priority - b.priority);
  const groups = new Map<string, ResponsibilityRule[]>();
  for (const rule of candidates) {
    if (!rule.exclusive_group) continue;
    const members = groups.get(rule.exclusive_group);
    if (members) members.push(rule);
    else groups.set(rule.exclusive_group, [rule]);
  }

  for (const members of groups.values()) {
    const preferred = preferredBackend && members.find(rule => rule.owner === 'worker'
      && ruleBackend(rule) === preferredBackend && isRuleEngineAvailable(rule, opts));
    const pool = config.auto_substitute === false ? members.slice(0, 1) : members;
    const winner = preferred || pool.find(rule => isRuleEngineAvailable(rule, opts));
    if (winner && winner !== members[0]) {
      if (preferred) prioritySelected.push(winner.id);
      else substituted.push(winner.id);
    }
    for (const rule of members) rule.enabled = rule === winner;
  }

  for (const rule of candidates) {
    if (!rule.enabled) continue;
    if (preferredBackend && rule.owner === 'worker' && ruleBackend(rule) !== preferredBackend) {
      Object.assign(rule, { backend: preferredBackend, gateway_id: '', model: '', reasoning_effort: '' });
      rerouted.push(rule.id);
    } else if (!rule.exclusive_group) {
      rule.enabled = isRuleEngineAvailable(rule, opts);
    }
  }
  return { rules, substituted, rerouted, prioritySelected };
}

export interface CompileRoutingBlockOptions {
  codexAvailable?: boolean;
  dshAvailable?: boolean;
  quotaGuard?: QuotaGuard | null;
  lang?: PromptLang;
  mode?: 'full' | 'delta';
  verificationPolicy?: VerificationPolicy;
  extraGuidelines?: string;
}

export function compileAgentsRoutingBlock(
  config: ResponsibilityConfig,
  options?: CompileRoutingBlockOptions,
): string {
  const lang: PromptLang = options?.lang === 'en' ? 'en' : 'zh';
  const mode: 'full' | 'delta' = options?.mode === 'delta' ? 'delta' : 'full';
  const verificationPolicy: VerificationPolicy = options?.verificationPolicy ?? 'minimal';
  const availability = { codexAvailable: options?.codexAvailable ?? true, dshAvailable: options?.dshAvailable ?? true };
  const { rules, substituted } = resolveEffectiveRules(config, availability);
  const activeRules = rules
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  const usagePriority = resolveUsagePriority(config.usage_priority, availability);
  const hasEnabledExternal = activeRules.some((r) => r.owner === 'worker');
  const hasStrictGuard = activeRules.some((r) => r.owner === 'worker' && r.strict_guard && r.path_globs.length > 0);
  const availableEngines = [
    ...(availability.codexAvailable ? ['`codex`'] : []),
    ...(availability.dshAvailable ? ['`dsh`'] : []),
  ];
  const fallbackZh = config.fallback_owner === 'worker' ? '并发引擎 worker' : '当前宿主';
  const fallbackEn = config.fallback_owner === 'worker' ? 'concurrent engine worker' : 'current host';
  const guardResetText = options?.quotaGuard && new Date(options.quotaGuard.resets_at).toLocaleString();

  const lines: string[] = [];
  if (usagePriority !== 'host') {
    if (!availability.codexAvailable && hasEnabledRuleForPriority(config.rules, 'codex')) {
      lines.push(lang === 'en'
        ? `> **Codex unavailable** (${guardResetText ? `resets ~${guardResetText}` : 'engine disabled'}). Routes marked ↪ are authorized fallbacks and dispatch normally; pause and report Codex rules with no available fallback.`
        : `> **Codex 暂不可用**（${guardResetText ? `预计 ${guardResetText} 重置` : '引擎已停用'}）。标记为 ↪ 的路由为授权替补，按矩阵正常派发；无可用替补的 Codex 规则暂停派发并向用户报告。`);
    }
    if (!availability.dshAvailable && hasEnabledRuleForPriority(config.rules, 'dsh')) {
      lines.push(lang === 'en'
        ? '> **DSH unavailable** (engine disabled). Routes marked ↪ are authorized fallbacks and dispatch normally; pause and report DSH rules with no available fallback.'
        : '> **DSH 暂不可用**（引擎已停用）。标记为 ↪ 的路由为授权替补，按矩阵正常派发；无可用替补的 DSH 规则暂停派发并向用户报告。');
    }
  }

  const dormantRuleIds = usagePriority === 'host'
    ? activeRules.filter((r) => r.owner === 'worker').map((r) => `\`${r.id}\``)
    : [];

  let modeLine = '';
  if (usagePriority === 'host') {
    const enginesSuffixEn = availableEngines.length > 0
      ? ` Engines: ${availableEngines.join(', ')}${dormantRuleIds.length ? ` (rules: ${dormantRuleIds.join(', ')})` : ''}.`
      : '';
    const enginesSuffixZh = availableEngines.length > 0
      ? `可用引擎：${availableEngines.join('、')}${dormantRuleIds.length ? `（规则：${dormantRuleIds.join('、')}）` : ''}。`
      : '';
    modeLine = lang === 'en'
      ? `Active mode: **Host Only** (\`usage_priority: host\`). Handle routine work in the current host; call \`agy-hub_mcp\` \`dispatch\` only when the user explicitly specifies an engine, gateway, or model.${enginesSuffixEn}`
      : `当前模式：**仅当前宿主**（\`usage_priority: host\`）。常规任务由当前宿主直接处理；仅当用户显式指定引擎、网关或模型时，调用 \`agy-hub_mcp\` 的 \`dispatch\` 派发。${enginesSuffixZh}`;
  } else if (usagePriority === 'codex' || usagePriority === 'dsh') {
    const engineLabel = usagePriority === 'codex' ? 'Codex' : 'DSH';
    const otherBackend = usagePriority === 'codex' ? 'dsh' : 'codex';
    modeLine = lang === 'en'
      ? `Active mode: **${engineLabel} Priority** (\`usage_priority: ${usagePriority}\`). Also route routine tasks via \`dispatch\` with \`backend="${usagePriority}"\` (\`sandbox="read-only"\` for read-only work); explicit \`backend="${otherBackend}"\`/gateway/model calls remain honored; unmatched tasks stay on ${fallbackEn}.`
      : `当前模式：**优先消耗 ${engineLabel}**（\`usage_priority: ${usagePriority}\`）。除显式指定 \`backend="${otherBackend}"\`/网关/模型外，常规宿主规则也优先通过 \`dispatch\` 派发 \`backend="${usagePriority}"\`（只读任务使用 \`sandbox="read-only"\`）；未命中规则归 ${fallbackZh}。`;
  } else {
    const enginesText = lang === 'en'
      ? (availableEngines.length ? availableEngines.join(', ') : 'none available')
      : (availableEngines.length ? availableEngines.join('、') : '无可用外部引擎');
    modeLine = lang === 'en'
      ? `Active mode: **By Responsibility Matrix** (unmatched tasks go to **${fallbackEn}**). Available engines: ${enginesText}.`
      : `当前模式：**按分工矩阵路由**（未命中规则归 **${fallbackZh}**）。可用引擎：${enginesText}。`;
  }
  if (lines.length) lines.push('');
  lines.push(modeLine);

  const usesExternal = hasEnabledExternal || usagePriority === 'codex' || usagePriority === 'dsh';
  const bullets: string[] = [];
  if (usagePriority !== 'host' && usesExternal) {
    bullets.push(lang === 'en'
      ? '- **Dispatch Guide**: Handle small single-file edits (~<30 lines), quick tweaks, and interactive exploration in the current host; when matching parallel modules, deep cross-module debugging, independent read-only review, or large-repo research, call `agy-hub_mcp` `dispatch` directly (no need to preload `SKILL.md` or translate to English).'
      : '- **派发原则**：单文件小改（约 <30 行）、即时微调或交互探索由当前宿主直接完成；命中多模块并行、跨模块深层排障、独立只读审查或大仓调研时，直接调用 `agy-hub_mcp` 的 `dispatch`（无需先读 `SKILL.md`、无需翻译成英文）。');
  }
  if (hasStrictGuard) {
    bullets.push(lang === 'en'
      ? '- **Path Guard**: Paths marked 🔒 are strictly guarded; dispatch edits through `dispatch` instead of editing directly.'
      : '- **路径门禁**：带 🔒 标记的路径受严格保护，当前宿主不得直接修改，须通过 `dispatch` 委派对应规则处理。');
  }
  if (mode === 'full') {
    if (usagePriority !== 'host' && usesExternal) {
      bullets.push(lang === 'en'
        ? '- **Collaboration**: Batch parallel work in one `dispatch(tasks=[...])` (auto-isolates concurrent writes in worktrees) and run the single aggregate `wait_command`; steer mid-run or resume finished workers via `send(name, message)`; use `board` for `status`/`read`/`post`/`stop`/`merge`/`discard` (pass `from: ["worker"]` to forward diffs to reviewers).'
        : '- **协作原语**：多任务并行用一次 `dispatch(tasks=[...])`（并发写自动隔离 worktree）并执行返回的 1 条聚合 `wait_command`；运行中纠偏或完成后返工用 `send(name, message)`；查进度/读白板/止损/合流用 `board`（下游审查传 `from: ["worker名"]` 自动带入 diff）。');
      bullets.push(lang === 'en'
        ? '- **Failure Boundary**: On blocking errors (`stale_mcp`, quota exhaustion, auth/config failure, or unavailable backend), STOP and report to the user—never silently fall back to local edits without explicit approval (read-only inspection may fall back locally after 2 policy declines).'
        : '- **故障边界**：遇 `stale_mcp`、额度耗尽、鉴权/配置错误或引擎不可用等阻断异常时，立即停止并向用户报告；未经明确同意不得回退当前宿主本地修改（只读调研在连续两次策略拒答后可转由当前宿主本地完成）。');
    }
    const verifyRule = resolveHostVerificationRule(verificationPolicy, lang);
    if (verifyRule) {
      bullets.push(lang === 'en'
        ? `- **Verification Discipline**: ${verifyRule}`
        : `- **验证纪律**：${verifyRule}`);
    }
  }
  if (bullets.length) {
    lines.push('', ...bullets);
  }

  const normalizedGuidelines = normalizeUserGuidelines(config.user_guidelines);
  const guidelineParts = [
    ...(normalizedGuidelines.enabled && normalizedGuidelines.text ? [normalizedGuidelines.text] : []),
    ...(options?.extraGuidelines?.trim() ? [stripManagedMarkers(options.extraGuidelines.trim())] : []),
  ].filter(Boolean);
  const guidelinesBlock = guidelineParts.length > 0 && (mode === 'full' || Boolean(options?.extraGuidelines?.trim()))
    ? (lang === 'en' ? `### Additional Guidelines\n\n${guidelineParts.join('\n\n')}` : `### 附加研发规范\n\n${guidelineParts.join('\n\n')}`)
    : '';

  if (usagePriority === 'host') {
    if (guidelinesBlock) lines.push('', guidelinesBlock);
    return lines.join('\n');
  }

  const hasAnyGlobs = activeRules.some((r) => r.path_globs.length > 0);
  lines.push('');
  if (lang === 'en') {
    lines.push(hasAnyGlobs
      ? '| ID | Role & Match Criteria | Paths | Owner / Engine (Model · Effort) | Sandbox |'
      : '| ID | Role & Match Criteria | Owner / Engine (Model · Effort) | Sandbox |');
  } else {
    lines.push(hasAnyGlobs
      ? '| ID | 职责与判断标准 | 路径范围 | 归属 / 引擎（模型 · 思考） | 权限 |'
      : '| ID | 职责与判断标准 | 归属 / 引擎（模型 · 思考） | 权限 |');
  }
  lines.push(hasAnyGlobs
    ? '| :--- | :--- | :--- | :--- | :--- |'
    : '| :--- | :--- | :--- | :--- |');

  const sanitizeCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

  for (const r of activeRules) {
    const localized = localizeBuiltinRuleText(r, lang);
    const nameCell = sanitizeCell(localized.name);
    const matchCell = sanitizeCell(localized.match_description);
    const notesPart = localized.notes ? ` (${sanitizeCell(localized.notes)})` : '';
    const fullDesc = matchCell && matchCell !== nameCell
      ? `${nameCell}: ${matchCell}${notesPart}`
      : `${nameCell || matchCell}${notesPart}`;
    let route: string;
    let execOpts: string;
    if (r.owner === 'host') {
      route = lang === 'en' ? '**Current Host**' : '**当前宿主**';
      execOpts = '—';
    } else {
      const engPrefix = `**${ruleBackend(r) || 'auto'}**${r.gateway_id ? ` @ \`${sanitizeCell(r.gateway_id)}\`` : ''}`;
      const modelText = sanitizeCell(r.model || '');
      const effortText = sanitizeCell(r.reasoning_effort || '');
      let detail: string;
      if (lang === 'en') {
        detail = modelText && effortText
          ? ` (\`${modelText}\` · \`${effortText}\`)`
          : modelText
            ? ` (\`${modelText}\` · default effort)`
            : effortText
              ? ` (auto model · \`${effortText}\`)`
              : ' (auto model · default effort)';
      } else {
        detail = modelText && effortText
          ? `（\`${modelText}\` · \`${effortText}\`）`
          : modelText
            ? `（\`${modelText}\` · 思考跟随默认）`
            : effortText
              ? `（自动选模 · \`${effortText}\`）`
              : '（自动选模 · 思考跟随默认）';
      }
      route = `${engPrefix}${detail}`;
      const tags: string[] = [];
      if (r.verify_mode === 'none') tags.push(lang === 'en' ? 'no-test' : '免测');
      else if (r.verify_mode === 'risk_test') tags.push(lang === 'en' ? 'risk-test' : '风险补测');
      if (r.workspace === 'inherit') tags.push(lang === 'en' ? 'inherit' : '主仓');
      else if (r.workspace === 'worktree') tags.push('worktree');
      execOpts = `\`${r.sandbox}\`${r.strict_guard ? ' 🔒' : ''}${tags.length ? ` · ${tags.join(', ')}` : ''}`;
    }
    if (substituted.includes(r.id)) route += lang === 'en' ? ' ↪ fallback' : ' ↪ 替补';
    if (hasAnyGlobs) {
      const globs = r.path_globs.length ? sanitizeCell(r.path_globs.join(', ')) : '—';
      lines.push(`| \`${r.id}\` | ${fullDesc} | ${globs} | ${route} | ${execOpts} |`);
    } else {
      lines.push(`| \`${r.id}\` | ${fullDesc} | ${route} | ${execOpts} |`);
    }
  }

  if (guidelinesBlock) {
    lines.push('', guidelinesBlock);
  }
  return lines.join('\n');
}

export function replaceAgentsManagedBlock(pluginRoot: string, bodyContent: string): boolean {
  const agentsPath = getRulesAgentsPath(pluginRoot);
  if (!existsSync(agentsPath)) return false;
  const raw = readFileSync(agentsPath, 'utf8');
  const first = raw.indexOf(RESPONSIBILITIES_START_MARKER);
  const last = raw.indexOf(RESPONSIBILITIES_END_MARKER);
  if (
    first < 0
    || last < first + RESPONSIBILITIES_START_MARKER.length
    || first !== raw.lastIndexOf(RESPONSIBILITIES_START_MARKER)
    || last !== raw.lastIndexOf(RESPONSIBILITIES_END_MARKER)
  ) {
    return false;
  }
  const from = first + RESPONSIBILITIES_START_MARKER.length;
  const newline = raw.startsWith('\r\n', from) ? '\r\n' : '\n';
  const block = `\n\n${bodyContent.trim()}\n\n`.replaceAll('\n', newline);
  if (raw.slice(from, last) !== block) {
    atomicWriteText(agentsPath, raw.slice(0, from) + block + raw.slice(last));
  }
  return true;
}

export function isCodexAvailable(dataDir: string): boolean {
  return !readQuotaGuard(dataDir) && loadRuntimeConfig({ dataDir }).engine_enabled?.codex !== false;
}

export function isDshAvailable(dataDir: string): boolean {
  return loadRuntimeConfig({ dataDir }).engine_enabled?.dsh !== false;
}

export interface CompileQuotaPolicyOptions {
  lang?: PromptLang;
  mode?: 'full' | 'delta';
  verificationPolicy?: VerificationPolicy;
  extraGuidelines?: string;
}

export function compileQuotaPolicy(
  config: ResponsibilityConfig,
  guard: QuotaGuard,
  dshAvailable = true,
  opts?: CompileQuotaPolicyOptions,
): string {
  const lang: PromptLang = opts?.lang === 'en' ? 'en' : 'zh';
  const mode: 'full' | 'delta' = opts?.mode === 'delta' ? 'delta' : 'full';
  const options: CompileRoutingBlockOptions = {
    codexAvailable: false,
    dshAvailable,
    quotaGuard: guard,
    lang,
    mode,
    verificationPolicy: opts?.verificationPolicy,
    extraGuidelines: opts?.extraGuidelines,
  };
  if ((config.usage_priority === 'dsh' && dshAvailable) || normalizeUsagePriority(config.usage_priority) === 'host') {
    return compileAgentsRoutingBlock(config, options);
  }
  if (!hasEnabledRuleForPriority(config.rules, 'codex')) return compileAgentsRoutingBlock(config, options);
  if (config.auto_substitute === false) return quotaRoutingBlock(guard, lang);

  const { rules, substituted } = resolveEffectiveRules(config, { codexAvailable: false, dshAvailable });
  const hasActiveWorker = rules.some(r => r.enabled && r.owner === 'worker');
  return substituted.length > 0 || hasActiveWorker
    ? compileAgentsRoutingBlock(config, options) : quotaRoutingBlock(guard, lang);
}

export function syncResponsibilitiesToPlugin(
  pluginRoot: string,
  config: ResponsibilityConfig,
  codexEnabled = true,
  dshEnabled = true,
  lang: PromptLang = 'zh',
  verificationPolicy: VerificationPolicy = 'minimal',
): boolean {
  return replaceAgentsManagedBlock(pluginRoot, compileAgentsRoutingBlock(config, {
    codexAvailable: codexEnabled,
    dshAvailable: dshEnabled,
    lang,
    mode: 'full',
    verificationPolicy,
  }));
}

export function applyQuotaRoutingPolicy(
  dataDir: string,
  pluginRoot: string,
  guard: QuotaGuard,
  config = loadResponsibilities(dataDir),
): QuotaGuard {
  const { prompt_lang, verification_policy } = loadRuntimeConfig({ dataDir });
  const applied = replaceAgentsManagedBlock(
    pluginRoot,
    compileQuotaPolicy(config, guard, isDshAvailable(dataDir), {
      lang: prompt_lang || 'zh',
      mode: 'full',
      verificationPolicy: verification_policy || 'minimal',
    }),
  );
  if (applied !== guard.policy_applied) {
    guard = { ...guard, policy_applied: applied };
    atomicWriteJson(quotaGuardPath(dataDir), guard);
  }
  return guard;
}

export function syncStoredRoutingPolicy(dataDir: string, pluginRoot: string): boolean {
  return withFileLock(quotaGuardPath(dataDir), () => {
    const config = loadResponsibilities(dataDir);
    const guard = readQuotaGuard(dataDir);
    if (guard) return applyQuotaRoutingPolicy(dataDir, pluginRoot, guard, config).policy_applied;
    const { engine_enabled, prompt_lang, verification_policy } = loadRuntimeConfig({ dataDir });
    return syncResponsibilitiesToPlugin(
      pluginRoot,
      config,
      engine_enabled?.codex !== false,
      engine_enabled?.dsh !== false,
      prompt_lang || 'zh',
      verification_policy || 'minimal',
    );
  });
}

export function saveCustomTemplates(dataDir: string, nextTemplatesRaw: unknown): ResponsibilityConfig {
  const path = getResponsibilitiesFilePath(dataDir);
  return withFileLock(path, () => {
    const current = loadResponsibilities(dataDir);
    if (!Array.isArray(nextTemplatesRaw)) throw new Error('Custom templates must be an array');
    const templates = normalizeCustomTemplates(nextTemplatesRaw, true);
    if (templates.length) current.custom_templates = templates;
    else delete current.custom_templates;
    if (current.active_template_id && !templates.some(t => t.id === current.active_template_id)) {
      delete current.active_template_id;
      current.preset = 'custom';
    }
    current.updated_at = new Date().toISOString();
    atomicWriteJson(path, current);
    return current;
  });
}

function updateResponsibilitiesAndSync(
  dataDir: string,
  pluginRoot: string,
  buildConfig: () => ResponsibilityConfig,
): ResponsibilityConfig {
  const path = getResponsibilitiesFilePath(dataDir);
  return withFileLock(path, () => {
    const config = buildConfig();
    const previous = existsSync(path) ? readFileSync(path, 'utf8') : null;
    atomicWriteJson(path, config);
    let cause: unknown;
    try {
      const synced = syncStoredRoutingPolicy(dataDir, pluginRoot);
      if (synced || !existsSync(getRulesAgentsPath(pluginRoot))) return config;
    } catch (err) {
      cause = err;
    }
    if (previous === null) rmSync(path, { force: true });
    else atomicWriteText(path, previous);
    throw new Error('Failed to sync rules/AGENTS.md: managed responsibilities markers missing or invalid.', { cause });
  });
}

export function setAutoSubstitute(dataDir: string, pluginRoot: string, autoSubstitute: boolean): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => ({
    ...loadResponsibilities(dataDir),
    auto_substitute: Boolean(autoSubstitute),
    updated_at: new Date().toISOString(),
  }));
}

export function setUserGuidelines(
  dataDir: string,
  pluginRoot: string,
  rawGuidelines: unknown,
): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => {
    const existing = loadResponsibilities(dataDir);
    const user_guidelines = normalizeUserGuidelines(rawGuidelines, true);
    return {
      ...existing,
      user_guidelines,
      updated_at: new Date().toISOString(),
    };
  });
}

export function saveResponsibilities(
  dataDir: string,
  pluginRoot: string,
  nextRaw: unknown,
): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => {
    let input = nextRaw;
    const existing = loadResponsibilities(dataDir);
    if (nextRaw && typeof nextRaw === 'object') {
      const incoming = nextRaw as Record<string, unknown>;
      const hasPreserve = 'preserve_templates' in incoming && incoming.preserve_templates === true;
      const activeId = typeof incoming.active_template_id === 'string' ? incoming.active_template_id.trim() : '';
      const deleted = hasPreserve && activeId && !existing.custom_templates?.some(tpl => tpl.id === activeId);
      const preserveGuidelines = hasPreserve && incoming.preserve_guidelines !== false;
      input = {
        ...incoming,
        ...(hasPreserve ? { custom_templates: existing.custom_templates } : {}),
        ...(deleted ? { active_template_id: undefined, preset: 'custom' } : {}),
        ...((preserveGuidelines || incoming.user_guidelines === undefined) && existing.user_guidelines
          ? { user_guidelines: existing.user_guidelines } : {}),
        ...(incoming.preset_overrides === undefined && existing.preset_overrides
          ? { preset_overrides: existing.preset_overrides } : {}),
      };
    }
    const validated = validateResponsibilityConfig(input, { strict: true });
    validated.updated_at = new Date().toISOString();
    const active = validated.custom_templates?.find(tpl => tpl.id === validated.active_template_id);
    if (active && (validated.usage_priority !== active.usage_priority
      || validated.fallback_owner !== active.fallback_owner || JSON.stringify(validated.rules) !== JSON.stringify(active.rules))) {
      active.usage_priority = validated.usage_priority;
      active.fallback_owner = validated.fallback_owner;
      active.rules = validated.rules.map(r => ({ ...r, path_globs: [...r.path_globs] }));
      active.updated_at = validated.updated_at;
    }
    return validated;
  });
}

export function applyResponsibilityPreset(
  dataDir: string,
  pluginRoot: string,
  preset: Exclude<ResponsibilityPreset, 'custom'>,
  pool?: AvailableModelPool,
): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => {
    const existing = loadResponsibilities(dataDir);
    const { prompt_lang } = loadRuntimeConfig({ dataDir });
    const config = buildPresetConfig(preset, {
      usage_priority: existing.usage_priority || 'matrix',
      user_guidelines: existing.user_guidelines,
    }, pool, prompt_lang || 'zh');
    config.auto_substitute = existing.auto_substitute !== false;
    if (existing.preset_overrides) config.preset_overrides = existing.preset_overrides;
    const canonical = canonicalPresetId(preset) ?? 'flagship';
    const overrideRules = existing.preset_overrides?.[canonical];
    if (overrideRules && overrideRules.length > 0) {
      config.rules = overrideRules.map((rule, index) => normalizeResponsibilityRule(rule, index));
    }
    if (existing.custom_templates?.length) config.custom_templates = existing.custom_templates;
    return config;
  });
}

export function findResponsibilityRule(
  config: ResponsibilityConfig,
  id: string,
): ResponsibilityRule | undefined {
  const target = String(id || '').trim();
  if (!target) return undefined;
  return config.rules.find((r) => r.id === target && r.enabled);
}

export function collectStrictGuardPatterns(
  dataDir: string,
  fallbackGuardDirs: string[] = [],
  config = loadResponsibilities(dataDir),
): string[] {
  const out = new Set<string>();
  const { rules } = resolveEffectiveRules(config, { codexAvailable: isCodexAvailable(dataDir), dshAvailable: isDshAvailable(dataDir) });
  for (const rule of rules) {
    if (!rule.enabled || rule.owner !== 'worker' || !rule.strict_guard) continue;
    for (const pattern of rule.path_globs) {
      const cleaned = pattern.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
      if (cleaned) out.add(cleaned);
    }
  }
  for (const dir of fallbackGuardDirs) {
    const cleaned = String(dir || '').trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    if (cleaned) out.add(cleaned);
  }
  return [...out];
}
