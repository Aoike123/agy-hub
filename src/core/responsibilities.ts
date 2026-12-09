import { existsSync, readFileSync, rmSync } from 'node:fs';
import { isDshPoolGatewayId } from './dsh-pools.js';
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
  ExecutionBaselineConfig,
  ExecutionBaselinePreset,
  PromptLang,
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
export const ALLOWED_BASELINE_PRESETS = new Set<string>(['lean', 'risk_tested', 'custom']);
export const BUILTIN_PRESET_IDS = ['flagship', 'balanced', 'budget'] as const;

export const DEFAULT_EXECUTION_BASELINE: ExecutionBaselineConfig = {
  enabled: true,
  preset: 'lean',
};

export const BUILTIN_EXECUTION_BASELINES: Record<Exclude<ExecutionBaselinePreset, 'custom'>, Record<PromptLang, string>> = {
  lean: {
    zh: '按任务性质路由并保持最小改动，不擅自重构或增加抽象层；按风险做针对性验证，不弱化已有断言，无关历史失败只报告不越界修改；子代理仅运行分配范围内的局部检查，合流、全量验证与实机验收由主控完成；两轮受阻或返工后暂停并汇报根因与选项。',
    en: 'Route by task nature with minimal edits and no unsolicited refactors; verify by risk without relaxing assertions and report unrelated failures without out-of-scope edits; subagents run only assigned local checks while the main assistant handles integration, full fast suites, and live smoke; pause after 2 blocked or rework rounds to report root cause and options.',
  },
  risk_tested: {
    zh: '按任务性质路由并保持最小改动，不擅自重构或增加抽象层；按风险写测试：纯 UI/配置/文档免单测（以类型检查、构建和实机冒烟收口），非显而易见 Bug 或核心状态/并发改动补 1 条最小 Red→Green 行为用例，避免过度 mock、测内部细节或弱化断言；按「typecheck/lint → 受影响测试 → build」快失败执行并保持精简输出；子代理内循环只跑局部检查，合流或改共享核心后由主控跑一次全量快测，非明确要求不跑慢 E2E 或付费 API 测试；无关历史失败只报不改；两轮受阻或返工后暂停并汇报根因与选项。',
    en: 'Route by task nature with minimal edits and no unsolicited refactors; write risk-targeted tests only: skip unit tests for pure UI/config/docs (close with typecheck, build, and live smoke), and add 1 minimal Red->Green behavior test for non-obvious bugs or core/state/concurrency changes without over-mocking, testing internals, or relaxing assertions; fail fast via typecheck/lint -> affected tests -> build with concise output; subagents run only assigned local checks while the main assistant runs one full fast suite after integration or shared-core changes (avoid slow E2E or live paid API tests unless requested); report unrelated failures without out-of-scope edits; pause after 2 blocked or rework rounds to report root cause and options.',
  },
};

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
  legacyNames?: string[];
  legacyMatches?: string[];
  legacyNotes?: string[];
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
    legacyNotes: ['按任务性质判断归属并保持最小改动；合流时自查常规改动，按风险选择测试并负责最终收口'],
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
    legacyNotes: ['分发前为每条线写清允许修改的文件与局部验收命令；合流后统一执行跨模块验证'],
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
    legacyNotes: ['主控上下文集中在决策与验收，阅读与实现按矩阵分发给对应规则'],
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
    legacyMatches: [
      '疑难根因与复杂核心逻辑，以及实现规则两轮未闭环的问题',
      '跨模块疑难 Bug、并发竞态、复杂状态机与深层根因定位修复，以及主控两轮未解决的问题',
      'Cross-module bugs, concurrency races, complex state machines, deep root-cause fixes, and issues unresolved after 2 local attempts',
    ],
    legacyNotes: [
      '先写清契约边界与局部验收命令；一次完成定位、修复与验证，不中途反问；修 Bug 或改核心逻辑时补一条最小 Red→Green 行为用例，保持现有断言强度；结论须写明根因、改动与未验证风险',
      '先写清契约边界与局部验收命令；只做小而精确的改动（输出上限约 31K），需要大段新写时输出补丁方案交由主控或实现规则落地；修 Bug 时补一条最小 Red→Green 行为用例；只读诊断时可单次升到 max',
      '仅限上述疑难场景，常规并行实现一律走 impl-dsh；派单附契约边界与局部验收命令，一步完成定位修复并汇报根因、改动与残留风险',
      'Reserved for those hard cases; routine parallel implementation belongs to impl-dsh. Include contract boundaries and local check commands; locate and fix end-to-end, reporting root cause, changes, and residual risks',
    ],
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
    legacyNotes: [
      '先写清契约边界与局部验收命令；一次完成定位、修复与验证，不中途反问；修 Bug 或改核心逻辑时补一条最小 Red→Green 行为用例，保持现有断言强度；结论须写明根因、改动与未验证风险',
      '先写清契约边界与局部验收命令；只做小而精确的改动（输出上限约 31K），需要大段新写时输出补丁方案交由主控或实现规则落地；修 Bug 时补一条最小 Red→Green 行为用例；只读诊断时可单次升到 max',
    ],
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
    legacyNames: ['常规功能实现'],
    legacyMatches: [
      '常规前后端功能、批量改造与脚本工具',
      '契约明确的常规前后端功能、批量改造与脚本工具',
      'Well-scoped frontend/backend features, batch edits, and scripts/tooling',
    ],
    legacyNotes: [
      '只修改分配的文件并保持最小改动；运行指定的局部检查命令；修 Bug 时补一条最小 Red→Green 行为用例，保持现有断言强度；完成后交审查规则复核',
      '只修改分配的文件并保持最小改动；运行指定的局部检查命令；修 Bug 时补一条最小 Red→Green 行为用例，保持现有断言强度',
      '所有并行实现线统一由此规则承接，禁止拆到 hard-fix；仅修改分配文件并跑通局部检查，完成后交审查规则复核',
      'ALL parallel implementation lanes route here—never split to hard-fix; edit only assigned files, run local checks, and hand off for review',
    ],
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
    legacyMatches: ['大段新代码、模块 0→1、结合截图修复'],
    legacyNotes: [
      '只修改分配的文件并保持最小改动；运行指定的局部检查命令；修 Bug 时补一条最小 Red→Green 行为用例，保持现有断言强度；完成后交审查规则复核',
      '只修改分配的文件并保持最小改动；运行指定的局部检查命令；修 Bug 时补一条最小 Red→Green 行为用例，保持现有断言强度',
    ],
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
    legacyMatches: ['关键改动终审与全仓审计'],
    legacyNotes: [
      '只读审查：只报告 P0/P1 阻断问题、并发安全问题与缺失的关键回归验证；每条须附文件行号、触发条件与影响，不确定的标注待验证；被审代码由 minimax-m4 编写时改派 kimi-k3.1-pro 审查',
    ],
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
    legacyMatches: ['所有并行产出与核心改动的异构审查'],
    legacyNotes: [
      '只读审查：重点核对是否越出分配文件、需求遗漏、状态与并发问题及测试有效性；只报告 P0/P1 阻断问题；每条须附文件行号与影响；被审代码由 minimax-m4 编写时改派 kimi-k3.1-pro 审查',
    ],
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
    legacyNotes: ['中文自然表达、去 AI 腔；术语、数字、命令与链接以仓库现状为准，不确定处标注待核实；只改分配的文档与文案文件'],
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
    legacyMatches: ['大仓只读扫库、依赖梳理与日志整理', '大仓扫库、调用链与长日志'],
    legacyNotes: ['只读：只返回带文件路径与行号的结构化结论，未实际读到的内容不推测，保护主控上下文'],
  },
};

function resolveRoleTextKey(rule: ResponsibilityRule): string | undefined {
  if (rule.id === 'code-review' || rule.id === 'code-review-m4' || rule.id === 'code-review-dsh') {
    const balanced = ROLE_TEXTS['code-review-balanced'];
    const candidates = [balanced.name.zh, balanced.name.en, ...(balanced.legacyNames || [])];
    if (candidates.includes(rule.name)) return 'code-review-balanced';
    return 'code-review';
  }
  if (rule.id === 'hard-fix-kimi' || rule.id === 'hard-fix-dsh') return 'hard-fix';
  if (rule.id === 'core-build-kimi') return 'core-build';
  return Object.hasOwn(ROLE_TEXTS, rule.id) ? rule.id : undefined;
}

function matchEntryField(value: string, text: BilingualText, legacy: string[] | undefined, targetLang: PromptLang): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (trimmed === text.zh || trimmed === text.en || (legacy && legacy.includes(trimmed))) {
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
    name: matchEntryField(rule.name, entry.name, entry.legacyNames, lang),
    match_description: matchEntryField(rule.match_description, entry.match, entry.legacyMatches, lang),
    notes: matchEntryField(rule.notes, entry.notes, entry.legacyNotes, lang),
  };
}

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

function makePresetRules(preset: PresetId, pool?: AvailableModelPool, lang: PromptLang = 'zh'): ResponsibilityRule[] {
  const dshDefault = pickDshDefault(pool);
  const routes = {
    main: { owner: 'antigravity' as ResponsibilityOwner, backend: '' as BackendSelection, gateway_id: '', model: '' },
    codexHard: { owner: 'subagent' as ResponsibilityOwner, backend: 'codex' as BackendSelection, ...pickCodexDefault('hard', pool) },
    codexReview: { owner: 'subagent' as ResponsibilityOwner, backend: 'codex' as BackendSelection, ...pickCodexDefault('review', pool) },
    dsh: { owner: 'subagent' as ResponsibilityOwner, backend: 'dsh' as BackendSelection, ...dshDefault },
  };

  function rule(
    priority: number, id: string, textKey: keyof typeof ROLE_TEXTS, route: keyof typeof routes,
    reasoning_effort: ReasoningEffort, sandbox: SandboxMode = 'workspace-write',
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
    };
  }

  function hardPair(priority: number, codexEffort: ReasoningEffort): ResponsibilityRule[] {
    return [
      { ...rule(priority, 'hard-fix', 'hard-fix', 'codexHard', codexEffort), exclusive_group: 'hard' },
      { ...rule(priority + 1, 'hard-fix-dsh', 'hard-fix', 'dsh', 'max'), exclusive_group: 'hard' },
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
        rule(20, 'impl-dsh', 'impl-dsh', 'dsh', 'max'),
        rule(30, 'research-dsh', 'research-dsh', 'dsh', 'max', 'read-only'),
        ...reviewPair(40, 'code-review-balanced'),
        ...hardPair(50, 'high'),
      ];
    case 'budget':
      return [
        rule(10, 'main-lite', 'main-lite', 'main', ''),
        rule(20, 'impl-dsh', 'impl-dsh', 'dsh', 'max'),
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
  overrides?: Partial<Pick<ResponsibilityConfig, 'usage_priority' | 'default_delegation_model' | 'default_wait_mode' | 'fallback_owner' | 'execution_baseline'>>,
  pool?: AvailableModelPool,
  lang: PromptLang = 'zh',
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
    execution_baseline: overrides?.execution_baseline
      ? normalizeExecutionBaseline(overrides.execution_baseline)
      : { ...DEFAULT_EXECUTION_BASELINE },
    default_delegation_model: overrides?.default_delegation_model || 'flash_lite',
    default_wait_mode: overrides?.default_wait_mode || 'native_wait',
    fallback_owner: overrides?.fallback_owner || (storedPreset === 'budget' ? 'subagent' : 'antigravity'),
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
  const gateway_id = owner === 'antigravity' ? '' : String(r.gateway_id || '').trim();
  const backend: BackendSelection = isDshPoolGatewayId(gateway_id) ? 'dsh' : owner === 'antigravity' ? '' : (backendRaw as BackendSelection);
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
  if (r.subagent !== undefined && typeof r.subagent !== 'boolean') throw new Error(`Rule "${id}" has invalid subagent setting`);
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
    ...(r.subagent !== undefined ? { subagent: r.subagent } : {}),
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
    return rules.some(r => r.enabled && r.owner === 'subagent' && ruleBackend(r) === priority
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

export function containsManagedMarkers(text: string): boolean {
  return text.includes(RESPONSIBILITIES_START_MARKER) || text.includes(RESPONSIBILITIES_END_MARKER);
}

export function stripManagedMarkers(text: string): string {
  return text
    .replaceAll(RESPONSIBILITIES_START_MARKER, '')
    .replaceAll(RESPONSIBILITIES_END_MARKER, '')
    .trim();
}

export function normalizeExecutionBaseline(raw: unknown, strict = false): ExecutionBaselineConfig {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_EXECUTION_BASELINE };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('execution_baseline must be an object');
    return { ...DEFAULT_EXECUTION_BASELINE };
  }
  const r = raw as Record<string, unknown>;
  if (strict && r.enabled !== undefined && typeof r.enabled !== 'boolean') {
    throw new Error('execution_baseline.enabled must be a boolean');
  }
  const enabled = r.enabled === undefined ? true : Boolean(r.enabled);
  const presetRaw = String(r.preset ?? 'lean').trim().toLowerCase();
  if (strict && r.preset !== undefined && !ALLOWED_BASELINE_PRESETS.has(presetRaw)) {
    throw new Error(`Unsupported execution_baseline.preset: ${String(r.preset)}`);
  }
  const preset: ExecutionBaselinePreset = ALLOWED_BASELINE_PRESETS.has(presetRaw)
    ? (presetRaw as ExecutionBaselinePreset)
    : 'lean';
  if (strict && r.custom_text !== undefined && typeof r.custom_text !== 'string') {
    throw new Error('execution_baseline.custom_text must be a string');
  }
  const customRaw = typeof r.custom_text === 'string' ? r.custom_text.trim() : '';
  if (strict && containsManagedMarkers(customRaw)) {
    throw new Error('Custom execution baseline cannot contain managed responsibility markers');
  }
  if (strict && customRaw.length > 2000) {
    throw new Error('execution_baseline.custom_text cannot exceed 2000 characters');
  }
  const custom_text = stripManagedMarkers(customRaw).slice(0, 2000);
  if (strict && preset === 'custom' && enabled && !custom_text) {
    throw new Error('Custom execution baseline text cannot be empty when enabled');
  }
  return {
    enabled,
    preset,
    ...(custom_text ? { custom_text } : {}),
  };
}

export function resolveExecutionBaselineText(config: ResponsibilityConfig, lang: PromptLang = 'zh'): string {
  const baseline = normalizeExecutionBaseline(config.execution_baseline);
  if (!baseline.enabled) return '';
  if (baseline.preset === 'custom') return stripManagedMarkers(baseline.custom_text || '');
  const preset = baseline.preset === 'risk_tested' ? 'risk_tested' : 'lean';
  return BUILTIN_EXECUTION_BASELINES[preset][lang];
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
  const preset_overrides = normalizePresetOverrides(c.preset_overrides, Boolean(options.strict));
  const rawActiveId = typeof c.active_template_id === 'string' ? c.active_template_id.trim() : '';
  const active_template_id = rawActiveId && custom_templates.some((t) => t.id === rawActiveId)
    ? rawActiveId
    : '';

  const execution_baseline = normalizeExecutionBaseline(c.execution_baseline, Boolean(options.strict));

  if (options.strict && !hasEnabledRuleForPriority(rules, 'antigravity')) {
    throw new Error('主助手分组必须保留至少一条已启用场景，无法清空。');
  }

  return {
    schema_version: 1,
    preset,
    auto_substitute: c.auto_substitute !== false,
    ...(active_template_id ? { active_template_id } : {}),
    ...(custom_templates.length > 0 ? { custom_templates } : {}),
    ...(preset_overrides ? { preset_overrides } : {}),
    usage_priority,
    execution_baseline,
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
  if (rule.owner === 'antigravity') return true;
  if (ruleBackend(rule) === 'codex') return opts.codexAvailable;
  if (ruleBackend(rule) === 'dsh') return opts.dshAvailable !== false;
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
    if (preferredBackend && rule.owner === 'subagent' && ruleBackend(rule) !== preferredBackend) {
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
}

export function compileAgentsRoutingBlock(
  config: ResponsibilityConfig,
  opts?: CompileRoutingBlockOptions | string,
): string {
  const options = typeof opts === 'object' ? opts : undefined;
  const lang: PromptLang = options?.lang === 'en' ? 'en' : 'zh';
  const mode: 'full' | 'delta' = options?.mode === 'delta' ? 'delta' : 'full';
  const availability = { codexAvailable: options?.codexAvailable ?? true, dshAvailable: options?.dshAvailable ?? true };
  const { rules, substituted } = resolveEffectiveRules(config, availability);
  const activeRules = rules
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  const usagePriority = resolveUsagePriority(config.usage_priority, availability);
  const hasEnabledExternal = activeRules.some((r) => r.owner === 'subagent');
  const hasStrictGuard = activeRules.some((r) => r.owner === 'subagent' && r.strict_guard && r.path_globs.length > 0);
  const availableEngines = [
    ...(availability.codexAvailable ? ['`codex`'] : []),
    ...(availability.dshAvailable ? ['`dsh`'] : []),
  ];
  const fallbackZh = config.fallback_owner === 'subagent' ? '并发子代理' : '当前宿主';
  const fallbackEn = config.fallback_owner === 'subagent' ? 'concurrent engine subagent' : 'current host';
  const guardResetText = options?.quotaGuard && new Date(options.quotaGuard.resets_at).toLocaleString();

  const lines: string[] = [];
  if (usagePriority !== 'antigravity') {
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

  const dormantRuleIds = usagePriority === 'antigravity'
    ? activeRules.filter((r) => r.owner === 'subagent').map((r) => `\`${r.id}\``)
    : [];

  let modeLine = '';
  if (usagePriority === 'antigravity') {
    const enginesSuffixEn = availableEngines.length > 0
      ? ` Engines: ${availableEngines.join(', ')}${dormantRuleIds.length ? ` (rules: ${dormantRuleIds.join(', ')})` : ''}.`
      : '';
    const enginesSuffixZh = availableEngines.length > 0
      ? `可用引擎：${availableEngines.join('、')}${dormantRuleIds.length ? `（规则：${dormantRuleIds.join('、')}）` : ''}。`
      : '';
    modeLine = lang === 'en'
      ? `Active mode: **Current Host First**. Handle routine work in the current host; call \`agy-hub_mcp\` \`dispatch\` only when the user explicitly specifies an engine, gateway, or model.${enginesSuffixEn}`
      : `当前模式：**当前宿主优先**。常规任务由当前宿主直接处理；仅当用户显式指定引擎、网关或模型时，调用 \`agy-hub_mcp\` 的 \`dispatch\` 派发。${enginesSuffixZh}`;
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
  let baselineSection = '';
  if (usagePriority !== 'antigravity' && usesExternal) {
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
    if (usagePriority !== 'antigravity' && usesExternal) {
      bullets.push(lang === 'en'
        ? '- **Collaboration**: Batch parallel work in one `dispatch(tasks=[...])` (auto-isolates concurrent writes in worktrees) and run the single aggregate `wait_command`; steer mid-run or resume finished workers via `send(name, message)`; use `board` for `status`/`read`/`post`/`stop`/`merge`/`discard` (pass `from: ["worker"]` to forward diffs to reviewers).'
        : '- **协作原语**：多任务并行用一次 `dispatch(tasks=[...])`（并发写自动隔离 worktree）并执行返回的 1 条聚合 `wait_command`；运行中纠偏或完成后返工用 `send(name, message)`；查进度/读白板/止损/合流用 `board`（下游审查传 `from: ["worker名"]` 自动带入 diff）。');
      bullets.push(lang === 'en'
        ? '- **Failure Boundary**: On blocking errors (`stale_mcp`, quota exhaustion, auth/config failure, or unavailable backend), STOP and report to the user—never silently fall back to local edits without explicit approval (read-only inspection may fall back locally after 2 policy declines).'
        : '- **故障边界**：遇 `stale_mcp`、额度耗尽、鉴权/配置错误或引擎不可用等阻断异常时，立即停止并向用户报告；未经明确同意不得回退当前宿主本地修改（只读调研在连续两次策略拒答后可转由当前宿主本地完成）。');
    }
    const baselineText = resolveExecutionBaselineText(config, lang);
    if (baselineText) {
      if (/[\r\n]/.test(baselineText) || /^#+\s/.test(baselineText)) {
        baselineSection = lang === 'en'
          ? `### Execution Baseline\n\n${baselineText}`
          : `### 执行基线\n\n${baselineText}`;
      } else {
        bullets.push(lang === 'en'
          ? `- **Execution Baseline**: ${baselineText}`
          : `- **执行基线**：${baselineText}`);
      }
    }
  }
  if (bullets.length) {
    lines.push('', ...bullets);
  }
  if (baselineSection) {
    lines.push('', baselineSection);
  }
  if (usagePriority === 'antigravity') {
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
    if (r.owner === 'antigravity') {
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
      execOpts = `\`${r.sandbox}\`${r.strict_guard ? ' 🔒' : ''}`;
    }
    if (substituted.includes(r.id)) route += lang === 'en' ? ' ↪ fallback' : ' ↪ 替补';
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

export function compileQuotaPolicy(
  config: ResponsibilityConfig,
  guard: QuotaGuard,
  dshAvailable = true,
  opts?: { lang?: PromptLang; mode?: 'full' | 'delta' },
): string {
  const lang: PromptLang = opts?.lang === 'en' ? 'en' : 'zh';
  const mode: 'full' | 'delta' = opts?.mode === 'delta' ? 'delta' : 'full';
  const options: CompileRoutingBlockOptions = { codexAvailable: false, dshAvailable, quotaGuard: guard, lang, mode };
  if ((config.usage_priority === 'dsh' && dshAvailable) || config.usage_priority === 'antigravity') {
    return compileAgentsRoutingBlock(config, options);
  }
  if (!hasEnabledRuleForPriority(config.rules, 'codex')) return compileAgentsRoutingBlock(config, options);
  if (config.auto_substitute === false) return quotaRoutingBlock(guard, lang);

  const { rules, substituted } = resolveEffectiveRules(config, { codexAvailable: false, dshAvailable });
  const hasActiveSubagent = rules.some(r => r.enabled && r.owner === 'subagent');
  return substituted.length > 0 || hasActiveSubagent
    ? compileAgentsRoutingBlock(config, options) : quotaRoutingBlock(guard, lang);
}

export function syncResponsibilitiesToPlugin(
  pluginRoot: string,
  config: ResponsibilityConfig,
  codexEnabled = true,
  dshEnabled = true,
  lang: PromptLang = 'zh',
): boolean {
  return replaceAgentsManagedBlock(pluginRoot, compileAgentsRoutingBlock(config, {
    codexAvailable: codexEnabled,
    dshAvailable: dshEnabled,
    lang,
    mode: 'full',
  }));
}

export function applyQuotaRoutingPolicy(
  dataDir: string,
  pluginRoot: string,
  guard: QuotaGuard,
  config = loadResponsibilities(dataDir),
): QuotaGuard {
  const { prompt_lang } = loadRuntimeConfig({ dataDir });
  const applied = replaceAgentsManagedBlock(
    pluginRoot,
    compileQuotaPolicy(config, guard, isDshAvailable(dataDir), { lang: prompt_lang || 'zh', mode: 'full' }),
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
    const { engine_enabled, prompt_lang } = loadRuntimeConfig({ dataDir });
    return syncResponsibilitiesToPlugin(
      pluginRoot,
      config,
      engine_enabled?.codex !== false,
      engine_enabled?.dsh !== false,
      prompt_lang || 'zh',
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

export function setExecutionBaseline(
  dataDir: string,
  pluginRoot: string,
  rawBaseline: unknown,
): ResponsibilityConfig {
  return updateResponsibilitiesAndSync(dataDir, pluginRoot, () => {
    const existing = loadResponsibilities(dataDir);
    const execution_baseline = normalizeExecutionBaseline(rawBaseline, true);
    return {
      ...existing,
      execution_baseline,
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
      const preserveBaseline = hasPreserve && incoming.preserve_baseline !== false;
      input = {
        ...incoming,
        ...(hasPreserve ? { custom_templates: existing.custom_templates } : {}),
        ...(deleted ? { active_template_id: undefined, preset: 'custom' } : {}),
        ...((preserveBaseline || incoming.execution_baseline === undefined) && existing.execution_baseline
          ? { execution_baseline: existing.execution_baseline } : {}),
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
      default_delegation_model: existing.default_delegation_model,
      default_wait_mode: existing.default_wait_mode,
      execution_baseline: existing.execution_baseline,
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
