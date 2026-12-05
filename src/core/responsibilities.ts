import { existsSync, readFileSync, rmSync } from 'node:fs';
import {
  ALLOWED_BACKENDS,
  ALLOWED_DELEGATION_MODELS,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_SANDBOXES,
  ALLOWED_WAIT_MODES,
  loadRuntimeConfig,
} from './config.js';
import { atomicWriteJson, atomicWriteText, readJsonSafe, withFileLock } from './fs-atomic.js';
import { assertSafeId, getResponsibilitiesFilePath, getRulesAgentsPath } from './paths.js';
import { quotaGuardPath, quotaRoutingBlock, readQuotaGuard } from './quota-state.js';
import type {
  BackendSelection,
  CustomResponsibilityTemplate,
  DelegationModel,
  QuotaGuard,
  ReasoningEffort,
  ResponsibilityConfig,
  ResponsibilityOwner,
  ResponsibilityPreset,
  ResponsibilityRule,
  SandboxMode,
  UsagePriority,
  WaitMode,
} from './types.js';

export const ALLOWED_USAGE_PRIORITIES = new Set<string>(['matrix', 'antigravity', 'codex', 'dsh']);
export const BUILTIN_PRESET_IDS = ['flagship', 'balanced', 'budget'] as const;

export const RESPONSIBILITIES_START_MARKER = '<!-- agy-hub:responsibilities:start -->';
export const RESPONSIBILITIES_END_MARKER = '<!-- agy-hub:responsibilities:end -->';

export interface AvailableModelPool {
  codexModels?: string[];
  dshGateways?: Array<{ id: string; models: string[]; default_model?: string }>;
}

function matchCandidateModel(candidates: string[], pattern: string): string {
  const p = pattern.trim().toLowerCase();
  if (!p) return '';
  const exact = candidates.find((c) => c.trim().toLowerCase() === p);
  if (exact) return exact.trim();
  const partial = candidates.find((c) => c.trim().toLowerCase().includes(p));
  return partial ? partial.trim() : '';
}

function pickModelFromPool(
  backend: 'codex' | 'dsh',
  preferredPatterns: string[],
  pool?: AvailableModelPool,
): { gateway_id: string; model: string } {
  if (pool === undefined) return { gateway_id: '', model: preferredPatterns[0] || '' };
  if (backend === 'codex') {
    const candidates = (pool.codexModels || []).filter(Boolean);
    for (const pat of preferredPatterns) {
      const hit = matchCandidateModel(candidates, pat);
      if (hit) return { gateway_id: 'codex-native', model: hit };
    }
    return { gateway_id: 'codex-native', model: '' };
  }

  const gateways = pool.dshGateways || [];
  for (const pat of preferredPatterns) {
    for (const gw of gateways) {
      const list = [gw.default_model || '', ...(gw.models || [])].filter(Boolean);
      const hit = matchCandidateModel(list, pat);
      if (hit) return { gateway_id: gw.id, model: hit };
    }
  }
  return { gateway_id: '', model: '' };
}

const IMPL = '只修改分配的文件并保持最小改动；运行指定的局部检查命令；修 Bug 时补一条最小 Red→Green 行为用例，保持现有断言强度';
const CODEX_FIX = '先写清契约边界与局部验收命令；一次完成定位、修复与验证，不中途反问；修 Bug 或改核心逻辑时补一条最小 Red→Green 行为用例，保持现有断言强度；结论须写明根因、改动与未验证风险';
const KIMI_FIX = '先写清契约边界与局部验收命令；只做小而精确的改动（输出上限约 31K），需要大段新写时输出补丁方案交由主控或实现规则落地；修 Bug 时补一条最小 Red→Green 行为用例；只读诊断时可单次升到 max';
const REVIEW = '只读审查：只报告 P0/P1 阻断问题、并发安全问题与缺失的关键回归验证；每条须附文件行号、触发条件与影响，不确定的标注待验证；被审代码由 minimax-m4 编写时改派 kimi-k3.1-pro 审查';
const RESEARCH = '只读：只返回带文件路径与行号的结构化结论，未实际读到的内容不推测，保护主控上下文';
const WRITER = '中文自然表达、去 AI 腔；术语、数字、命令与链接以仓库现状为准，不确定处标注待核实；只改分配的文档与文案文件';

type PresetId = Exclude<ResponsibilityPreset, 'custom'>;

export function canonicalPresetId(id: string): typeof BUILTIN_PRESET_IDS[number] | undefined {
  switch (id) {
    case 'flagship':
    case 'conservative':
    case 'main-dsh':
    case 'ultra-dsh':
      return 'flagship';
    case 'balanced':
    case 'dual-engine':
      return 'balanced';
    case 'budget':
    case 'max-offload':
      return 'budget';
    default:
      return undefined;
  }
}

function makePresetRules(preset: PresetId, pool?: AvailableModelPool): ResponsibilityRule[] {
  const routes = {
    main: { owner: 'antigravity', backend: '', gateway_id: '', model: '' },
    astra: { owner: 'subagent', backend: 'codex', ...pickModelFromPool('codex', ['gpt-6.2-astra', 'astra'], pool) },
    sol: { owner: 'subagent', backend: 'codex', ...pickModelFromPool('codex', ['gpt-6.2-sol', 'sol'], pool) },
    flash: { owner: 'subagent', backend: 'dsh', ...pickModelFromPool('dsh', ['deepseek-v4.1-flash', 'step-5'], pool) },
    m4: { owner: 'subagent', backend: 'dsh', ...pickModelFromPool('dsh', ['minimax-m4', 'step-5'], pool) },
    kimi: { owner: 'subagent', backend: 'dsh', ...pickModelFromPool('dsh', ['kimi-k3.1-pro', 'step-5'], pool) },
    writer: { owner: 'subagent', backend: 'dsh', ...pickModelFromPool('dsh', ['glm-5.3-flash', 'step-5', 'kimi-k3.1-pro'], pool) },
  } as const;

  function rule(
    priority: number, id: string, name: string, match_description: string, route: keyof typeof routes,
    reasoning_effort: ReasoningEffort, notes: string, sandbox: SandboxMode = 'workspace-write',
  ): ResponsibilityRule {
    return { priority, id, name, match_description, ...routes[route], reasoning_effort, notes, sandbox,
      enabled: true, path_globs: [], strict_guard: false };
  }

  function hardPair(priority: number, id: string, name: string, match: string, effort: ReasoningEffort): ResponsibilityRule[] {
    return [
      { ...rule(priority, id, name, match, 'astra', effort, CODEX_FIX), exclusive_group: 'hard' },
      { ...rule(priority + 1, id + '-kimi', name, match, 'kimi', 'high', KIMI_FIX), exclusive_group: 'hard' },
    ];
  }

  function reviewPair(priority: number, name: string, match: string, notes = REVIEW): ResponsibilityRule[] {
    return [
      { ...rule(priority, 'code-review', name, match, 'sol', 'max', notes, 'read-only'), exclusive_group: 'review' },
      { ...rule(priority + 1, 'code-review-m4', name, match, 'm4', 'max', notes, 'read-only'), exclusive_group: 'review' },
    ];
  }

  switch (canonicalPresetId(preset)) {
    case 'balanced':
      return [
        rule(10, 'main-orchestrate', '契约编排、合流与实机验收', '需求拆解、接口契约与文件边界划分、任务分发、合流后跨模块验证、界面交互与最终实机验收',
          'main', '', '分发前为每条线写清允许修改的文件与局部验收命令；合流后统一执行跨模块验证'),
        ...hardPair(20, 'core-build', '核心逻辑与跨模块重构', '复杂核心逻辑、跨模块重构与疑难定位', 'high'),
        rule(30, 'impl-dsh', '常规功能并行实现', '契约明确的常规前后端功能、批量改造与脚本工具', 'flash', 'max', IMPL + '；完成后交审查规则复核'),
        rule(35, 'longform-dsh', '大段新代码与模块 0→1', '单轮大段新代码、组件或模块 0→1、结合截图修复', 'm4', 'xhigh', IMPL + '；完成后交审查规则复核'),
        ...reviewPair(40, '并行产出与核心改动审查', '所有并行产出与核心改动的异构审查',
          '只读审查：重点核对是否越出分配文件、需求遗漏、状态与并发问题及测试有效性；只报告 P0/P1 阻断问题；每条须附文件行号与影响；被审代码由 minimax-m4 编写时改派 kimi-k3.1-pro 审查'),
        rule(45, 'docs-dsh', '中文文档与文案', 'README、CHANGELOG、发布说明、界面文案与 i18n 中文词条的撰写与润色', 'writer', 'high', WRITER),
        rule(50, 'research-dsh', '大仓只读调研', '大仓只读扫库、依赖梳理与日志整理', 'flash', 'max', RESEARCH, 'read-only'),
      ];
    case 'budget':
      return [
        rule(10, 'main-lite', '决策、视觉定调与实机验收', '需求拆解、架构与接口契约拍板、核心视觉定调、一两行的顺手小改与最终实机验收',
          'main', '', '主控上下文集中在决策与验收，阅读与实现按矩阵分发给对应规则'),
        rule(20, 'impl-dsh', '常规功能实现', '常规前后端功能、批量改造与脚本工具', 'flash', 'max', IMPL),
        rule(25, 'longform-dsh', '大段新代码与模块 0→1', '大段新代码、模块 0→1、结合截图修复', 'm4', 'xhigh', IMPL),
        ...hardPair(30, 'hard-fix', '疑难攻坚与深层根因', '疑难根因与复杂核心逻辑，以及实现规则两轮未闭环的问题', 'max'),
        ...reviewPair(40, '关键改动终审与深度审计', '关键改动终审与全仓审计'),
        rule(45, 'docs-dsh', '中文文档与文案', 'README、CHANGELOG、发布说明、界面文案与 i18n 中文词条的撰写与润色', 'writer', 'high', WRITER),
        rule(50, 'research-dsh', '大仓只读调研', '大仓扫库、调用链与长日志', 'flash', 'max', RESEARCH, 'read-only'),
      ];
    default:
      return [
        rule(10, 'main-daily', '全栈日常主力与实机验收', '日常开发、需求拆解、界面交互、跨模块合流与最终实机验收',
          'main', '', '按任务性质判断归属并保持最小改动；合流时自查常规改动，按风险选择测试并负责最终收口'),
        ...hardPair(20, 'hard-fix', '疑难攻坚与深层根因', '跨模块疑难 Bug、并发竞态、复杂状态机与深层根因定位修复，以及主控两轮未解决的问题', 'max'),
        ...reviewPair(30, '关键改动终审与深度审计', '核心或高风险 Diff 终审、全仓/模块深度代码审计、并发与安全隐患排查'),
        rule(40, 'research-dsh', '大仓只读调研', '跨模块只读扫库、调用链追踪与长日志梳理', 'flash', 'max', RESEARCH, 'read-only'),
      ];
  }
}

export function buildBuiltinPresetsMap(pool?: AvailableModelPool): Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]> {
  return Object.fromEntries(BUILTIN_PRESET_IDS.map(id => [
    id, makePresetRules(id, pool).map(normalizeResponsibilityRule),
  ])) as Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]>;
}

export function buildPresetConfig(
  preset: Exclude<ResponsibilityPreset, 'custom'> = 'flagship',
  overrides?: Partial<Pick<ResponsibilityConfig, 'usage_priority' | 'default_delegation_model' | 'default_wait_mode' | 'fallback_owner'>>,
  pool?: AvailableModelPool,
): ResponsibilityConfig {
  const storedPreset = canonicalPresetId(preset) ?? 'flagship';
  const usagePriority = overrides?.usage_priority && ALLOWED_USAGE_PRIORITIES.has(overrides.usage_priority)
    ? overrides.usage_priority
    : 'matrix';
  return {
    schema_version: 1,
    preset: storedPreset,
    auto_substitute: true,
    usage_priority: usagePriority,
    default_delegation_model: overrides?.default_delegation_model || 'flash_lite',
    default_wait_mode: overrides?.default_wait_mode || 'native_wait',
    fallback_owner: overrides?.fallback_owner || (storedPreset === 'budget' ? 'subagent' : 'antigravity'),
    rules: makePresetRules(storedPreset, pool),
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
  const ownerRaw = String(r.owner || 'subagent').trim().toLowerCase();
  if (ownerRaw !== 'antigravity' && ownerRaw !== 'subagent') {
    throw new Error(`Rule "${id}" has invalid owner: ${ownerRaw}`);
  }
  const owner: ResponsibilityOwner = ownerRaw;
  const group = owner === 'antigravity' ? '' : String(r.exclusive_group ?? '').trim();

  const backendRaw = String(r.backend ?? (owner === 'subagent' ? 'auto' : '')).trim().toLowerCase();
  if (!ALLOWED_BACKENDS.has(backendRaw)) {
    throw new Error(`Rule "${id}" has invalid backend: ${backendRaw}`);
  }
  const backend: BackendSelection = owner === 'antigravity' ? '' : (backendRaw as BackendSelection);

  const gateway_id = owner === 'antigravity' ? '' : String(r.gateway_id || '').trim();
  const model = owner === 'antigravity' ? '' : String(r.model || '').trim();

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
    strict_guard: owner === 'subagent' ? Boolean(r.strict_guard) : false,
    ...(r.browser !== undefined ? { browser: r.browser } : {}),
    ...(approvalPolicy !== undefined ? { approval_policy: approvalPolicy } : {}),
    notes: String(r.notes || '').trim(),
  };
}

export function hasEnabledRuleForPriority(
  rules: ResponsibilityRule[],
  priority: UsagePriority = 'matrix',
  availability?: RuleEngineAvailability,
): boolean {
  if (priority === 'matrix') return true;
  if (priority === 'antigravity') return rules.some((r) => r.enabled && r.owner === 'antigravity');
  if (priority === 'codex' || priority === 'dsh') {
    return rules.some(r => r.enabled && r.owner === 'subagent' && r.backend === priority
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
      const priRaw = String(t.usage_priority || 'matrix').trim().toLowerCase();
      const usage_priority: UsagePriority = ALLOWED_USAGE_PRIORITIES.has(priRaw)
        ? (priRaw as UsagePriority)
        : 'matrix';
      const fallbackRaw = String(t.fallback_owner || 'antigravity').trim().toLowerCase();
      const fallback_owner: ResponsibilityOwner = fallbackRaw === 'subagent' ? 'subagent' : 'antigravity';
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

export function validateResponsibilityConfig(
  raw: unknown,
  options: { strict?: boolean } = {},
): ResponsibilityConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Responsibilities config must be an object');
  }
  const c = raw as Record<string, unknown>;
  const presetRaw = String(c.preset || 'custom').trim().toLowerCase();
  const validPresets = new Set(['flagship', 'balanced', 'budget', 'main-dsh', 'ultra-dsh', 'max-offload', 'conservative', 'dual-engine', 'custom']);
  const preset: ResponsibilityPreset = validPresets.has(presetRaw)
    ? (canonicalPresetId(presetRaw) ?? 'custom')
    : 'custom';

  const priorityRaw = String(c.usage_priority || 'matrix').trim().toLowerCase();
  const usage_priority: UsagePriority = ALLOWED_USAGE_PRIORITIES.has(priorityRaw)
    ? (priorityRaw as UsagePriority)
    : 'matrix';

  const delModelRaw = String(c.default_delegation_model || 'flash_lite').trim().toLowerCase();
  const default_delegation_model: DelegationModel = ALLOWED_DELEGATION_MODELS.has(delModelRaw)
    ? (delModelRaw as DelegationModel)
    : 'flash_lite';

  const waitRaw = String(c.default_wait_mode || 'native_wait').trim().toLowerCase();
  const default_wait_mode: WaitMode = ALLOWED_WAIT_MODES.has(waitRaw)
    ? (waitRaw as WaitMode)
    : 'native_wait';

  const fallbackRaw = String(c.fallback_owner || 'antigravity').trim().toLowerCase();
  const fallback_owner: ResponsibilityOwner = fallbackRaw === 'subagent' ? 'subagent' : 'antigravity';

  const rules = normalizeTemplateRules(c.rules);
  const custom_templates = normalizeCustomTemplates(c.custom_templates, Boolean(options.strict));
  const rawActiveId = typeof c.active_template_id === 'string' ? c.active_template_id.trim() : '';
  const active_template_id = rawActiveId && custom_templates.some((t) => t.id === rawActiveId)
    ? rawActiveId
    : '';

  if (options.strict && !hasEnabledRuleForPriority(rules, 'antigravity')) {
    throw new Error('主助手分组必须保留至少一条已启用场景，无法清空。');
  }

  return {
    schema_version: 1,
    preset,
    auto_substitute: c.auto_substitute !== false,
    ...(active_template_id ? { active_template_id } : {}),
    ...(custom_templates.length > 0 ? { custom_templates } : {}),
    usage_priority,
    default_delegation_model,
    default_wait_mode,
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

function isCodexRule(rule: ResponsibilityRule): boolean {
  return rule.owner === 'subagent' && rule.backend === 'codex';
}

type RuleEngineAvailability = { codexAvailable: boolean; dshAvailable?: boolean };

export function isPriorityEngineAvailable(priority: UsagePriority, availability: RuleEngineAvailability): boolean {
  if (priority === 'codex') return availability.codexAvailable;
  if (priority === 'dsh') return availability.dshAvailable !== false;
  return true;
}

export function isRuleEngineAvailable(rule: ResponsibilityRule, opts: RuleEngineAvailability): boolean {
  if (rule.owner === 'antigravity') return true;
  if (rule.backend === 'codex') return opts.codexAvailable;
  if (rule.backend === 'dsh') return opts.dshAvailable !== false;
  if (rule.gateway_id === 'codex-native') return opts.codexAvailable;
  return opts.codexAvailable || opts.dshAvailable !== false;
}

function resolveUsagePriority(raw: UsagePriority | undefined, opts: RuleEngineAvailability): UsagePriority {
  return raw && ALLOWED_USAGE_PRIORITIES.has(raw) && isPriorityEngineAvailable(raw, opts) ? raw : 'matrix';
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
    const preferred = preferredBackend && members.find(rule => rule.owner === 'subagent'
      && rule.backend === preferredBackend && isRuleEngineAvailable(rule, opts));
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
    if (preferredBackend && rule.owner === 'subagent' && rule.backend !== preferredBackend) {
      Object.assign(rule, { backend: preferredBackend, gateway_id: '', model: '', reasoning_effort: '' });
      rerouted.push(rule.id);
    } else if (!rule.exclusive_group) {
      rule.enabled = isRuleEngineAvailable(rule, opts);
    }
  }
  return { rules, substituted, rerouted, prioritySelected };
}

export function compileAgentsRoutingBlock(config: ResponsibilityConfig, opts?: { codexAvailable?: boolean; dshAvailable?: boolean; quotaGuard?: QuotaGuard | null } | string): string {
  const options = typeof opts === 'object' ? opts : undefined;
  const availability = { codexAvailable: options?.codexAvailable ?? true, dshAvailable: options?.dshAvailable ?? true };
  const { rules, substituted } = resolveEffectiveRules(config, availability);
  const activeRules = rules
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  const usagePriority = resolveUsagePriority(config.usage_priority, availability);
  const baselineCallout = '> **Execution Baseline**: Route by task nature (never rigid paths) · minimal edits (avoid unsolicited refactors or extra abstraction layers) · **risk-targeted tests only**: skip unit tests for pure UI/config/docs (close with typecheck, build, and live smoke); add 1 minimal Red->Green behavior test for non-obvious bugs or core/state/concurrency changes; avoid over-mocking, testing internals, or relaxing existing assertions; fail fast via `typecheck/lint -> affected tests -> build` with concise output (`--only-failures`); run narrow checks in inner loop, full fast suite once at handoff or shared-core changes, and avoid slow E2E/live paid API tests unless requested; parallel workers run only assigned local checks while the main assistant runs cross-module/full and live verification after merging; report unrelated pre-existing failures without out-of-scope edits · pause and report root cause plus options after 2 blocked/rework rounds.';
  const priorityCallout = usagePriority === 'antigravity'
    ? '> **Usage Priority Override: Antigravity Main Assistant**. Prioritize handling tasks directly in the Antigravity main assistant without restricting by task type; honor explicit `backend`/gateway/model requests.'
    : usagePriority === 'codex' || usagePriority === 'dsh'
      ? `> **Usage Priority Override: ${usagePriority === 'codex' ? 'Codex' : 'DSH'}**. Prefer routing tasks via \`delegate_start\` with \`backend="${usagePriority}"\` (using \`sandbox="read-only"\` for read-only tasks) across routine \`antigravity\` rules as well, without hardcoding UI vs. backend task splits. Explicit \`backend="${usagePriority === 'codex' ? 'dsh' : 'codex'}"\`/gateway/model calls remain honored.`
      : '';
  const fallbackLabel = config.fallback_owner === 'subagent' ? 'concurrent engine subagent' : 'Antigravity main assistant';
  const dispatchPolicy = usagePriority === 'antigravity'
    ? 'Handle routine work directly in the Antigravity Main Assistant and leave unmatched tasks on Antigravity main assistant. Use external `delegate_start` when the user explicitly specifies an engine/gateway/model or for a non-routine handoff (uppercase `PROMPT`, absolute `cd`, `responsibility_id`).'
    : `Honor explicit \`backend\` and role assignments. Tasks matching an external-engine role MUST be dispatched via \`delegate_start\` (uppercase \`PROMPT\`, absolute \`cd\`, \`responsibility_id\`)—never silently edited locally in the main assistant; leave unmatched tasks on ${fallbackLabel}.`;
  const dispatchCallout = `> **Dispatch Contract**: ${dispatchPolicy} Write concise English \`PROMPT\`s using precise engineering terms (\`concurrency race\`, \`state consistency\`, \`resource lifecycle\`, \`error handling\`; append \`Reply in Chinese.\` for Chinese chats). Run each returned \`wait_command\` once in host background shell—once \`task_id\` is returned, wait for the exit notification and avoid polling (\`schedule\`, \`manage_task\`, duplicate waits, or heartbeats; use \`delegate_wait\` only with no shell and no active waiter). Read \`final_output_path\` or \`cli.mjs result <run_id>\` on demand for full output, reuse \`SESSION_ID\` for follow-ups, and use a relay subagent only if host constraints require it (returning solely \`run_id\`, \`SESSION_ID\`, \`final_output_path\`). On an upstream policy decline for a benign local task, clarify technical scope and narrow target files (at most 2 attempts); pause and report if still declined (read-only audits may fall back locally). On any non-retryable or blocking MCP/engine failure (such as \`stale_mcp\`, quota exhaustion, auth/config errors, or unavailable backend), STOP immediately and report the blocker to the user—NEVER silently fall back to local edits in the main assistant without explicit user approval.`;
  const hasAnyGlobs = activeRules.some((r) => r.path_globs.length > 0);
  const guardResetText = options?.quotaGuard && new Date(options.quotaGuard.resets_at).toLocaleString();
  const lines = [
    baselineCallout,
    ...(!availability.codexAvailable && hasEnabledRuleForPriority(config.rules, 'codex')
      ? ['', `> **Codex 暂不可用**（${guardResetText ? `预计 ${guardResetText} 重置` : '引擎已停用'}）。标记为 ↪ 的路由是用户预先授权的降级替补，按矩阵正常派发；未配置可用替补的 Codex 规则暂停派发并向用户报告。`] : []),
    ...(!availability.dshAvailable && hasEnabledRuleForPriority(config.rules, 'dsh')
      ? ['', '> **DSH 暂不可用**（引擎已停用）。标记为 ↪ 的路由是用户预先授权的降级替补，按矩阵正常派发；未配置可用替补的 DSH 规则暂停派发并向用户报告。'] : []),
    ...(priorityCallout ? ['', priorityCallout] : []),
    '',
    dispatchCallout,
    '',
    hasAnyGlobs
      ? '| ID | 职责与判断标准 | 路径范围 | 归属 / 引擎（模型 · 思考） | 权限 |'
      : '| ID | 职责与判断标准 | 归属 / 引擎（模型 · 思考） | 权限 |',
    hasAnyGlobs
      ? '| :--- | :--- | :--- | :--- | :--- |'
      : '| :--- | :--- | :--- | :--- |',
  ];

  const sanitizeCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

  for (const r of activeRules) {
    const nameCell = sanitizeCell(r.name);
    const matchCell = sanitizeCell(r.match_description);
    const notesPart = r.notes ? ` (${sanitizeCell(r.notes)})` : '';
    const fullDesc = matchCell && matchCell !== nameCell
      ? `${nameCell}: ${matchCell}${notesPart}`
      : `${nameCell || matchCell}${notesPart}`;
    let route: string;
    let execOpts: string;
    if (r.owner === 'antigravity') {
      route = '**Antigravity 主控**';
      execOpts = '—';
    } else {
      const engPrefix = `**${r.backend || 'auto'}**${r.gateway_id ? ` @ \`${sanitizeCell(r.gateway_id)}\`` : ''}`;
      const modelText = sanitizeCell(r.model || '');
      const effortText = sanitizeCell(r.reasoning_effort || '');
      const detail = modelText && effortText
        ? `（\`${modelText}\` · \`${effortText}\`）`
        : modelText
          ? `（\`${modelText}\` · 思考跟随默认）`
          : effortText
            ? `（自动选模 · \`${effortText}\`）`
            : '（自动选模 · 思考跟随默认）';
      route = `${engPrefix}${detail}`;
      execOpts = `\`${r.sandbox}\`${r.strict_guard ? ' 🔒' : ''}`;
    }
    if (substituted.includes(r.id)) route += ' ↪ 替补';
    if (hasAnyGlobs) {
      const globs = r.path_globs.length ? sanitizeCell(r.path_globs.join(', ')) : '—';
      lines.push(`| \`${r.id}\` | ${fullDesc} | ${globs} | ${route} | ${execOpts} |`);
    } else {
      lines.push(`| \`${r.id}\` | ${fullDesc} | ${route} | ${execOpts} |`);
    }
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

export function compileQuotaPolicy(config: ResponsibilityConfig, guard: QuotaGuard, dshAvailable = true): string {
  const options = { codexAvailable: false, dshAvailable, quotaGuard: guard };
  if ((config.usage_priority === 'dsh' && dshAvailable) || config.usage_priority === 'antigravity') {
    return compileAgentsRoutingBlock(config, options);
  }
  if (!hasEnabledRuleForPriority(config.rules, 'codex')) return compileAgentsRoutingBlock(config, options);
  if (config.auto_substitute === false) return quotaRoutingBlock(guard);

  const { rules, substituted } = resolveEffectiveRules(config, options);
  const hasActiveSubagent = rules.some(r => r.enabled && r.owner === 'subagent');
  const hasGroupedAlternative = config.rules.some(r => r.enabled && r.exclusive_group && !isCodexRule(r));
  return substituted.length || (hasActiveSubagent && hasGroupedAlternative)
    ? compileAgentsRoutingBlock(config, options) : quotaRoutingBlock(guard);
}

export function syncResponsibilitiesToPlugin(pluginRoot: string, config: ResponsibilityConfig, codexEnabled = true, dshEnabled = true): boolean {
  return replaceAgentsManagedBlock(pluginRoot, compileAgentsRoutingBlock(config, { codexAvailable: codexEnabled, dshAvailable: dshEnabled }));
}

export function applyQuotaRoutingPolicy(dataDir: string, pluginRoot: string, guard: QuotaGuard, config = loadResponsibilities(dataDir)): QuotaGuard {
  const applied = replaceAgentsManagedBlock(pluginRoot, compileQuotaPolicy(config, guard, isDshAvailable(dataDir)));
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
    const { engine_enabled } = loadRuntimeConfig({ dataDir });
    return syncResponsibilitiesToPlugin(pluginRoot, config, engine_enabled?.codex !== false, engine_enabled?.dsh !== false);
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

export function saveResponsibilities(
  dataDir: string,
  pluginRoot: string,
  nextRaw: unknown,
): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => {
    let input = nextRaw;
    let existing: ResponsibilityConfig | undefined;
    if (nextRaw && typeof nextRaw === 'object' && 'preserve_templates' in nextRaw && nextRaw.preserve_templates === true) {
      existing = loadResponsibilities(dataDir);
      const incoming = nextRaw as Record<string, unknown>;
      const activeId = typeof incoming.active_template_id === 'string' ? incoming.active_template_id.trim() : '';
      const deleted = activeId && !existing.custom_templates?.some(tpl => tpl.id === activeId);
      input = {
        ...incoming,
        custom_templates: existing.custom_templates,
        ...(deleted ? { active_template_id: undefined, preset: 'custom' } : {}),
      };
    }
    const validated = validateResponsibilityConfig(input, { strict: true });
    validated.updated_at = new Date().toISOString();
    const active = validated.custom_templates?.find(tpl => tpl.id === validated.active_template_id);
    if (active && (!existing || validated.usage_priority !== existing.usage_priority
      || validated.fallback_owner !== existing.fallback_owner || JSON.stringify(validated.rules) !== JSON.stringify(existing.rules))) {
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
    const config = buildPresetConfig(preset, {
      usage_priority: existing.usage_priority || 'matrix',
      default_delegation_model: existing.default_delegation_model,
      default_wait_mode: existing.default_wait_mode,
    }, pool);
    config.auto_substitute = existing.auto_substitute !== false;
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
    if (!rule.enabled || rule.owner !== 'subagent' || !rule.strict_guard) continue;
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
