import { existsSync, readFileSync, rmSync } from 'node:fs';
import {
  ALLOWED_BACKENDS,
  ALLOWED_DELEGATION_MODELS,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_SANDBOXES,
  ALLOWED_WAIT_MODES,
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
export const BUILTIN_PRESET_IDS = ['flagship', 'balanced', 'budget', 'main-dsh'] as const;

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
  if (backend === 'codex') {
    const candidates = (pool?.codexModels || []).filter(Boolean);
    for (const pat of preferredPatterns) {
      const hit = matchCandidateModel(candidates, pat);
      if (hit) return { gateway_id: 'codex-native', model: hit };
    }
    return { gateway_id: 'codex-native', model: '' };
  }

  const gateways = pool?.dshGateways || [];
  for (const pat of preferredPatterns) {
    for (const gw of gateways) {
      const list = [gw.default_model || '', ...(gw.models || [])].filter(Boolean);
      const hit = matchCandidateModel(list, pat);
      if (hit) return { gateway_id: gw.id, model: hit };
    }
  }
  return { gateway_id: '', model: '' };
}

function makePresetRules(
  preset: Exclude<ResponsibilityPreset, 'custom'>,
  pool?: AvailableModelPool,
): ResponsibilityRule[] {
  const normalizedPreset = preset === 'max-offload'
    ? 'budget'
    : preset === 'dual-engine'
      ? 'balanced'
      : preset === 'conservative'
        ? 'flagship'
        : preset === 'ultra-dsh'
          ? 'main-dsh'
          : preset;

  const mainDailyRule: ResponsibilityRule = {
    id: 'main-daily',
    name: '全栈日常主力、视觉交互与实机验收',
    enabled: true,
    priority: 10,
    match_description: '日常开发、需求拆解、界面布局交互与最终实机验收',
    path_globs: [],
    owner: 'antigravity',
    backend: '',
    gateway_id: '',
    model: '',
    sandbox: 'workspace-write',
    reasoning_effort: '',
    strict_guard: false,
    notes: '遵循主控原生编排，按任务性质自主判断；严守最小改动，按风险精准测试并负责最终收口验收',
  };

  if (normalizedPreset === 'flagship') {
    return [
      mainDailyRule,
      {
        id: 'complex-codex',
        name: '复杂疑难 Bug 攻坚与跨模块深层逻辑',
        enabled: true,
        priority: 20,
        match_description: '复杂约束逻辑、并发竞态与跨模块深层根因定位修复',
        path_globs: [],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '写清契约边界与局部验收命令，修 Bug / 改核心逻辑补最小 Red→Green 行为用例，禁 Test Slop 与私跑全量',
      },
      {
        id: 'code-review',
        name: '关键 Diff、全仓深度代码审计与并发安全排查',
        enabled: true,
        priority: 30,
        match_description: '关键改动 / git diff 交叉审查，以及无 diff 的全仓/模块只读深度代码审计、存量并发与安全隐患排查',
        path_globs: [],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: '',
        model: '',
        sandbox: 'read-only',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '只读审查，仅报 P0/P1 阻断、并发安全及缺失的关键回归验证/假测试，禁 nitpick',
      },
    ];
  }

  if (normalizedPreset === 'budget') {
    const backendRoute = pickModelFromPool('dsh', ['deepseek-v4.1-flash', 'step-5'], pool);
    const researchRoute = pickModelFromPool('dsh', ['hy4flash-free', 'deepseek-v4.1-flash'], pool);
    return [
      {
        id: 'frontend-ui',
        name: '视觉交互、架构拍板与最终验收',
        enabled: true,
        priority: 10,
        match_description: '界面交互打磨、总体设计拍板与最终实机验收',
        path_globs: [],
        owner: 'antigravity',
        backend: '',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: '',
        strict_guard: false,
        notes: '严禁委派外部子代理；负责视觉实机与合流收口验收',
      },
      {
        id: 'backend-dsh',
        name: '常规业务与脚本实现',
        enabled: true,
        priority: 20,
        match_description: '契约明确的日常逻辑开发、常规改造与脚本工具处理',
        path_globs: [],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: backendRoute.gateway_id,
        model: backendRoute.model,
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '按契约与局部验收命令闭环，仅复杂分支/修 Bug 补精简行为用例，禁私跑全量',
      },
      {
        id: 'research-offload',
        name: '大仓只读调研与日志盘点卸载',
        enabled: true,
        priority: 25,
        match_description: '跨模块只读扫库、调用链追踪与日志梳理摘要',
        path_globs: [],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: researchRoute.gateway_id,
        model: researchRoute.model,
        sandbox: 'read-only',
        reasoning_effort: 'medium',
        strict_guard: false,
        notes: '零成本/极低倍率卸载上下文消耗',
      },
      {
        id: 'code-review',
        name: '低频关键 Diff 异构审查与卡死排查',
        enabled: true,
        priority: 30,
        match_description: '关键变更只读交叉审查与极端并发卡死定位',
        path_globs: [],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: '',
        model: '',
        sandbox: 'read-only',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '仅报 P0/P1 缺陷与关键漏测/假测试风险，保护周额度',
      },
    ];
  }

  if (normalizedPreset === 'main-dsh') {
    const dshMainRoute = pickModelFromPool('dsh', ['deepseek-v4.1-flash', 'step-5'], pool);
    const researchRoute = pickModelFromPool('dsh', ['hy4flash-free', 'deepseek-v4.1-flash'], pool);
    return [
      {
        id: 'main-core',
        name: '全栈主力、核心架构、复杂攻坚与视觉验收',
        enabled: true,
        priority: 10,
        match_description: '日常开发、核心架构、复杂疑难 Bug 攻坚、界面布局交互与最终实机验收',
        path_globs: [],
        owner: 'antigravity',
        backend: '',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: '',
        strict_guard: false,
        notes: '主控原生打穿核心与视觉全栈；严守最小改动，按风险精准测试并负责最终收口验收',
      },
      {
        id: 'review-dsh',
        name: '关键 Diff 异构交叉 Review',
        enabled: true,
        priority: 20,
        match_description: '关键改动 / git diff 并发安全、边界缺陷与回归风险异构复核',
        path_globs: [],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: dshMainRoute.gateway_id,
        model: dshMainRoute.model,
        sandbox: 'read-only',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '只读异构第二视角，仅报 P0/P1 阻断与关键漏测/假测试风险，禁 nitpick',
      },
      {
        id: 'parallel-dsh',
        name: '独立无冲突脚本与外围模块并行实现',
        enabled: true,
        priority: 25,
        match_description: '契约清晰、与主线无文件冲突的独立脚本、工具函数与外围模块并行开发',
        path_globs: [],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: dshMainRoute.gateway_id,
        model: dshMainRoute.model,
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '按契约与指定局部验收命令闭环，仅复杂分支补精简行为用例，禁私跑全量',
      },
      {
        id: 'research-offload',
        name: '大仓只读扫库、长日志盘点与摘要卸载',
        enabled: true,
        priority: 30,
        match_description: '跨模块只读扫库、依赖链路追踪与长日志整理回传',
        path_globs: [],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: researchRoute.gateway_id,
        model: researchRoute.model,
        sandbox: 'read-only',
        reasoning_effort: 'medium',
        strict_guard: false,
        notes: '低成本卸载大上下文检索，仅返回结构化结论保护主对话',
      },
    ];
  }

  // 'balanced' — Multi-engine parallel pipeline
  const parallelRoute = pickModelFromPool('dsh', ['deepseek-v4.1-flash', 'step-5'], pool);
  const researchRoute = pickModelFromPool('dsh', ['hy4flash-free', 'deepseek-v4.1-flash'], pool);
  return [
    {
      ...mainDailyRule,
      notes: '主控先定清目标边界与局部验收命令，再按任务性质并发下发并统一执行合流收口验收',
    },
    {
      id: 'core-codex',
      name: '核心架构、复杂重构与关键 Diff 异构审查',
      enabled: true,
      priority: 20,
      match_description: '复杂核心逻辑、跨模块重构、疑难定位及只读交叉审查',
      path_globs: [],
      owner: 'subagent',
      backend: 'codex',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '写清边界与局部验收命令，核心改动/修 Bug 补最小 Red→Green 行为用例，禁 Test Slop 与私跑全量',
    },
    {
      id: 'parallel-dsh',
      name: '独立业务与脚本模块并行实现',
      enabled: true,
      priority: 25,
      match_description: '契约清晰、无冲突的独立功能与脚本工具并行开发',
      path_globs: [],
      owner: 'subagent',
      backend: 'dsh',
      gateway_id: parallelRoute.gateway_id,
      model: parallelRoute.model,
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '按契约与指定局部验收命令闭环，仅复杂分支补精简行为用例，禁私跑全量',
    },
    {
      id: 'research-offload',
      name: '大仓只读扫库、日志整理与摘要卸载',
      enabled: true,
      priority: 30,
      match_description: '大仓库只读检索、依赖梳理与结构化结论回传',
      path_globs: [],
      owner: 'subagent',
      backend: 'dsh',
      gateway_id: researchRoute.gateway_id,
      model: researchRoute.model,
      sandbox: 'read-only',
      reasoning_effort: 'medium',
      strict_guard: false,
      notes: '仅返回结构化结论，保护主控上下文',
    },
  ];
}

export function buildBuiltinPresetsMap(pool?: AvailableModelPool): Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]> {
  return Object.fromEntries(BUILTIN_PRESET_IDS.map(id => [id, makePresetRules(id, pool)])) as Record<typeof BUILTIN_PRESET_IDS[number], ResponsibilityRule[]>;
}

export function buildPresetConfig(
  preset: Exclude<ResponsibilityPreset, 'custom'> = 'flagship',
  overrides?: Partial<Pick<ResponsibilityConfig, 'usage_priority' | 'default_delegation_model' | 'default_wait_mode' | 'fallback_owner'>>,
  pool?: AvailableModelPool,
): ResponsibilityConfig {
  const storedPreset = preset === 'max-offload'
    ? 'budget'
    : preset === 'dual-engine'
      ? 'balanced'
      : preset === 'conservative'
        ? 'flagship'
        : preset === 'ultra-dsh'
          ? 'main-dsh'
          : preset;
  const usagePriority = overrides?.usage_priority && ALLOWED_USAGE_PRIORITIES.has(overrides.usage_priority)
    ? overrides.usage_priority
    : 'matrix';
  return {
    schema_version: 1,
    preset: storedPreset,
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
  const priority = Number.isFinite(rawPriority) ? Math.round(rawPriority) : (index + 1) * 10;

  return {
    id,
    name,
    enabled: r.enabled === undefined ? true : Boolean(r.enabled),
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
    notes: String(r.notes || '').trim(),
  };
}

export function hasEnabledRuleForPriority(
  rules: ResponsibilityRule[],
  priority: UsagePriority = 'matrix',
): boolean {
  if (priority === 'matrix') return true;
  if (priority === 'antigravity') return rules.some((r) => r.enabled && r.owner === 'antigravity');
  if (priority === 'codex') return rules.some((r) => r.enabled && r.owner === 'subagent' && r.backend === 'codex');
  if (priority === 'dsh') return rules.some((r) => r.enabled && r.owner === 'subagent' && r.backend === 'dsh');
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
  rules.sort((a, b) => a.priority - b.priority);
  return rules;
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
    ? (presetRaw as ResponsibilityPreset)
    : 'custom';

  const priorityRaw = String(c.usage_priority || 'matrix').trim().toLowerCase();
  let usage_priority: UsagePriority = ALLOWED_USAGE_PRIORITIES.has(priorityRaw)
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

  if (options.strict) {
    if (!hasEnabledRuleForPriority(rules, 'antigravity')) {
      throw new Error('主助手分组必须保留至少一条已启用场景，无法清空。');
    }
    if (usage_priority !== 'matrix' && !hasEnabledRuleForPriority(rules, usage_priority)) {
      throw new Error('无法切换到该算力优先级：对应引擎分组必须至少有一条已启用场景。');
    }
  } else if (usage_priority !== 'matrix' && !hasEnabledRuleForPriority(rules, usage_priority)) {
    usage_priority = 'matrix';
  }

  return {
    schema_version: 1,
    preset,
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

export function loadResponsibilities(dataDir: string): ResponsibilityConfig {
  const path = getResponsibilitiesFilePath(dataDir);
  const raw = readJsonSafe(path);
  if (!raw) {
    return buildPresetConfig('flagship');
  }
  try {
    return validateResponsibilityConfig(raw);
  } catch {
    return buildPresetConfig('flagship');
  }
}

export function compileAgentsRoutingBlock(config: ResponsibilityConfig, _dataDir?: string): string {
  const activeRules = [...config.rules]
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  const usagePriority: UsagePriority = config.usage_priority && ALLOWED_USAGE_PRIORITIES.has(config.usage_priority)
    ? config.usage_priority
    : 'matrix';
  const baselineCallout = '> **Execution Baseline**: Route by task nature (never rigid paths) · minimal edits (avoid unsolicited refactors or extra abstraction layers) · **risk-targeted tests only**: skip unit tests for pure UI/config/docs (close with typecheck, build, and live smoke); add 1 minimal Red->Green behavior test for non-obvious bugs or core/state/concurrency changes; avoid over-mocking, testing internals, or relaxing existing assertions; fail fast via `typecheck/lint -> affected tests -> build` with concise output (`--only-failures`); run narrow checks in inner loop, full fast suite once at handoff or shared-core changes, and avoid slow E2E/live paid API tests unless requested; parallel workers run only assigned local checks while the main assistant runs cross-module/full and live verification after merging; report unrelated pre-existing failures without out-of-scope edits · pause and report root cause plus options after 2 blocked/rework rounds.';
  const priorityCallout = usagePriority === 'antigravity'
    ? '> **Temporary Usage Priority: Antigravity Main Assistant**. When neither the call nor matched rule specifies an engine, prefer handling routine development, edits, and debugging in the main assistant.'
    : usagePriority === 'codex' || usagePriority === 'dsh'
      ? `> **Usage Priority Override: ${usagePriority === 'codex' ? 'Codex' : 'DSH'}**. Overrides routine \`antigravity\` rules (e.g. \`main-daily\`) for backend/core implementation, cross-module refactoring, bug root-cause investigation, read-only codebase audits, and diff review—dispatch these via \`delegate_start\` with \`backend="${usagePriority}"\` (using \`sandbox="read-only"\` for read-only investigation/planning). Explicit \`backend="${usagePriority === 'codex' ? 'dsh' : 'codex'}"\`/gateway/model calls and pure UI visual layout, live browser verification, or trivial one-line edits remain honored on their respective owners.`
      : '';
  const fallbackLabel = config.fallback_owner === 'subagent' ? 'concurrent engine subagent' : 'Antigravity main assistant';
  const dispatchCallout = `> **Dispatch Contract**: Honor explicit \`backend\` and role assignments. Tasks matching an external-engine role MUST be dispatched via \`delegate_start\` (uppercase \`PROMPT\`, absolute \`cd\`, \`responsibility_id\`)—never silently edited locally in the main assistant; leave only pure UI/visual work, small straightforward tweaks, and unmatched tasks on ${fallbackLabel}. Write concise English \`PROMPT\`s using precise engineering terms (\`concurrency race\`, \`state consistency\`, \`resource lifecycle\`, \`error handling\`; append \`Reply in Chinese.\` for Chinese chats). Run each returned \`wait_command\` once in host background shell—once \`task_id\` is returned, wait for the exit notification and avoid polling (\`schedule\`, \`manage_task\`, duplicate waits, or heartbeats; use \`delegate_wait\` only with no shell and no active waiter). Read \`final_output_path\` or \`cli.mjs result <run_id>\` on demand for full output, reuse \`SESSION_ID\` for follow-ups, and use a relay subagent only if host constraints require it (returning solely \`run_id\`, \`SESSION_ID\`, \`final_output_path\`). On an upstream policy decline for a benign local task, clarify technical scope and narrow target files (at most 2 attempts); pause and report if still declined (read-only audits may fall back locally). On any non-retryable or blocking MCP/engine failure (such as \`stale_mcp\`, quota exhaustion, auth/config errors, or unavailable backend), STOP immediately and report the blocker to the user—NEVER silently fall back to local edits in the main assistant without explicit user approval.`;
  const hasAnyGlobs = activeRules.some((r) => r.path_globs.length > 0);
  const lines = [
    baselineCallout,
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

export function syncResponsibilitiesToPlugin(pluginRoot: string, config: ResponsibilityConfig): boolean {
  return replaceAgentsManagedBlock(pluginRoot, compileAgentsRoutingBlock(config));
}

export function applyQuotaRoutingPolicy(dataDir: string, pluginRoot: string, guard: QuotaGuard): QuotaGuard {
  const applied = replaceAgentsManagedBlock(pluginRoot, quotaRoutingBlock(guard));
  if (applied !== guard.policy_applied) {
    guard = { ...guard, policy_applied: applied };
    atomicWriteJson(quotaGuardPath(dataDir), guard);
  }
  return guard;
}

export function syncStoredRoutingPolicy(dataDir: string, pluginRoot: string): boolean {
  return withFileLock(quotaGuardPath(dataDir), () => {
    const guard = readQuotaGuard(dataDir);
    return guard ? applyQuotaRoutingPolicy(dataDir, pluginRoot, guard).policy_applied
      : syncResponsibilitiesToPlugin(pluginRoot, loadResponsibilities(dataDir));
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

export function saveResponsibilities(
  dataDir: string,
  pluginRoot: string,
  nextRaw: unknown,
): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => {
    let input = nextRaw;
    if (nextRaw && typeof nextRaw === 'object' && 'preserve_templates' in nextRaw && nextRaw.preserve_templates === true) {
      const existing = loadResponsibilities(dataDir);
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
    if (active) {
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
    if (existing.custom_templates?.length) config.custom_templates = existing.custom_templates;
    if (!hasEnabledRuleForPriority(config.rules, config.usage_priority)) config.usage_priority = 'matrix';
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
  for (const rule of config.rules) {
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
