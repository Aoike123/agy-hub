import { existsSync, readFileSync } from 'node:fs';
import {
  ALLOWED_BACKENDS,
  ALLOWED_DELEGATION_MODELS,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_SANDBOXES,
  ALLOWED_WAIT_MODES,
} from './config.js';
import { atomicWriteJson, atomicWriteText, readJsonSafe } from './fs-atomic.js';
import { assertSafeId, getResponsibilitiesFilePath, getRulesAgentsPath } from './paths.js';
import type {
  BackendSelection,
  DelegationModel,
  ReasoningEffort,
  ResponsibilityConfig,
  ResponsibilityOwner,
  ResponsibilityPreset,
  ResponsibilityRule,
  SandboxMode,
  WaitMode,
} from './types.js';

export const RESPONSIBILITIES_START_MARKER = '<!-- agy-hub:responsibilities:start -->';
export const RESPONSIBILITIES_END_MARKER = '<!-- agy-hub:responsibilities:end -->';

function makePresetRules(preset: Exclude<ResponsibilityPreset, 'custom'>): ResponsibilityRule[] {
  const uiRule: ResponsibilityRule = {
    id: 'frontend-ui',
    name: '前端 UI 布局与视觉样式',
    enabled: true,
    priority: 10,
    match_description: '页面布局、组件结构、HTML/CSS 视觉样式、界面打磨与浏览器实机验收',
    path_globs: ['**/*.css', '**/*.scss', '**/web/views/**'],
    owner: 'antigravity',
    backend: '',
    gateway_id: '',
    model: '',
    sandbox: 'workspace-write',
    reasoning_effort: '',
    strict_guard: false,
    notes: '严禁委派外部子代理',
  };

  if (preset === 'conservative') {
    return [
      uiRule,
      {
        id: 'deep-debug',
        name: '极端疑难 Debug / 并发竞态排查',
        enabled: true,
        priority: 20,
        match_description: '跨文件根因定位、偶发并发竞态与失败单测闭环修复',
        path_globs: [],
        owner: 'subagent',
        backend: 'auto',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '指针式派单，返工带 SESSION_ID',
      },
      {
        id: 'code-review',
        name: '异构模型深度 Code Review',
        enabled: true,
        priority: 30,
        match_description: '核心 PR / git diff 并发安全、边界条件与回归风险交叉审查',
        path_globs: [],
        owner: 'subagent',
        backend: 'auto',
        gateway_id: '',
        model: '',
        sandbox: 'read-only',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '只读审查，按严重度输出',
      },
    ];
  }

  if (preset === 'max-offload') {
    return [
      uiRule,
      {
        id: 'code-research',
        name: '大仓库源码研究与架构梳理',
        enabled: true,
        priority: 15,
        match_description: '跨目录源码调研、调用链追踪与影响面分析（替代大量直接读文件）',
        path_globs: [],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: '',
        model: '',
        sandbox: 'read-only',
        reasoning_effort: 'medium',
        strict_guard: false,
        notes: '尽量卸载研究消耗，仅返回精简结论',
      },
      {
        id: 'backend-core',
        name: '后端 / 核心逻辑 / 脚本与重构',
        enabled: true,
        priority: 20,
        match_description: '后端接口、核心引擎、CLI、状态机、跨文件重构与缺陷修复',
        path_globs: ['backend/**', 'server/**', 'api/**', 'src/**', 'scripts/**'],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: true,
        notes: '按契约边界与验收命令派单',
      },
      {
        id: 'tests-coverage',
        name: '自动化测试编写与补全',
        enabled: true,
        priority: 25,
        match_description: '单元/集成测试、边界异常覆盖与失败修复闭环',
        path_globs: ['tests/**', '**/*.test.*'],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: 'medium',
        strict_guard: false,
        notes: '自主跑测至全绿',
      },
      {
        id: 'code-review',
        name: '异构模型深度 Code Review',
        enabled: true,
        priority: 30,
        match_description: 'git diff 交叉审查与安全/不变量审计',
        path_globs: [],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: 'codex-native',
        model: '',
        sandbox: 'read-only',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '只读交叉审查',
      },
    ];
  }

  if (preset === 'dual-engine') {
    return [
      uiRule,
      {
        id: 'backend-dsh',
        name: '日常后端 / API / 测试补齐 (DSH 网关)',
        enabled: true,
        priority: 20,
        match_description: '后端接口、常规重构、批处理脚本、单元测试与仓库调研',
        path_globs: ['backend/**', 'server/**', 'api/**', 'migrations/**', 'tests/**'],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: 'medium',
        strict_guard: true,
        notes: '优先走 DSH + 自定义网关降本增效',
      },
      {
        id: 'hard-algo-codex',
        name: '高难算法 / 状态机 / 深度 Review (Codex)',
        enabled: true,
        priority: 30,
        match_description: '复杂约束算法、疑难并发 Debug 与关键变更异构 Code Review',
        path_globs: [],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: 'codex-native',
        model: '',
        sandbox: 'read-only',
        reasoning_effort: 'high',
        strict_guard: false,
        notes: '核心实现按需传 workspace-write，Review 用 read-only',
      },
    ];
  }

  // default: 'balanced'
  return [
    uiRule,
    {
      id: 'backend-core',
      name: '后端逻辑 / API / 复杂状态机与重构',
      enabled: true,
      priority: 20,
      match_description: '后端接口、核心逻辑、并发控制、解析器、数据库迁移与跨文件重构',
      path_globs: ['backend/**', 'server/**', 'api/**', 'migrations/**'],
      owner: 'subagent',
      backend: 'auto',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: true,
      notes: '写明契约不变量与验收命令',
    },
    {
      id: 'debug-and-tests',
      name: '疑难 Bug 闭环与测试补齐',
      enabled: true,
      priority: 25,
      match_description: '跨文件根因定位、测试-修复闭环与边界测试编写',
      path_globs: [],
      owner: 'subagent',
      backend: 'auto',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '返工复用 SESSION_ID',
    },
    {
      id: 'code-review',
      name: '异构深度 Code Review',
      enabled: true,
      priority: 30,
      match_description: '关键改动 / git diff 并发、边界与回归风险交叉审查',
      path_globs: [],
      owner: 'subagent',
      backend: 'auto',
      gateway_id: '',
      model: '',
      sandbox: 'read-only',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '只读审查',
    },
  ];
}

export function buildPresetConfig(
  preset: Exclude<ResponsibilityPreset, 'custom'> = 'balanced',
  overrides?: Partial<Pick<ResponsibilityConfig, 'default_delegation_model' | 'default_wait_mode' | 'fallback_owner'>>,
): ResponsibilityConfig {
  return {
    schema_version: 1,
    preset,
    default_delegation_model: overrides?.default_delegation_model || 'flash_lite',
    default_wait_mode: overrides?.default_wait_mode || 'native_wait',
    fallback_owner: overrides?.fallback_owner || (preset === 'max-offload' ? 'subagent' : 'antigravity'),
    rules: makePresetRules(preset),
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

export function validateResponsibilityConfig(raw: unknown): ResponsibilityConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Responsibilities config must be an object');
  }
  const c = raw as Record<string, unknown>;
  const presetRaw = String(c.preset || 'custom').trim().toLowerCase();
  const validPresets = new Set(['balanced', 'max-offload', 'conservative', 'dual-engine', 'custom']);
  const preset: ResponsibilityPreset = validPresets.has(presetRaw)
    ? (presetRaw as ResponsibilityPreset)
    : 'custom';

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

  if (!Array.isArray(c.rules)) {
    throw new Error('Responsibilities config must contain a rules array');
  }

  const seenIds = new Set<string>();
  const rules = c.rules.map((item, idx) => {
    const rule = normalizeResponsibilityRule(item, idx);
    if (seenIds.has(rule.id)) {
      throw new Error(`Duplicate responsibility rule id: ${rule.id}`);
    }
    seenIds.add(rule.id);
    return rule;
  });

  rules.sort((a, b) => a.priority - b.priority);

  return {
    schema_version: 1,
    preset,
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
    return buildPresetConfig('balanced');
  }
  try {
    return validateResponsibilityConfig(raw);
  } catch {
    return buildPresetConfig('balanced');
  }
}

export function compileAgentsRoutingBlock(config: ResponsibilityConfig, dataDir?: string): string {
  const activeRules = [...config.rules]
    .filter((r) => r.enabled)
    .sort((a, b) => a.priority - b.priority);

  const modeLabel = `preset=\`${config.preset}\` · 委派子代理=\`${config.default_delegation_model}\` · 等待=\`${config.default_wait_mode}\` · 兜底=\`${config.fallback_owner}\``;
  const lines = [
    modeLabel,
    '',
    '| ID | 职责与触发场景 | 路径范围 | 归属 / 引擎 / 网关 | 沙箱 / 思考 |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];

  const sanitizeCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

  for (const r of activeRules) {
    const desc = sanitizeCell(r.match_description + (r.notes ? ` (${r.notes})` : ''));
    const globs = r.path_globs.length ? sanitizeCell(r.path_globs.join(', ')) : '—';
    const route = r.owner === 'antigravity'
      ? '**Antigravity 主控**'
      : `**${r.backend || 'auto'}**${r.gateway_id ? ` @ \`${sanitizeCell(r.gateway_id)}\`` : ''}${r.model ? ` (\`${sanitizeCell(r.model)}\`)` : ''}`;
    const execOpts = r.owner === 'antigravity'
      ? '—'
      : `\`${r.sandbox}\`${r.reasoning_effort ? ` / \`${r.reasoning_effort}\`` : ''}${r.strict_guard ? ' 🔒' : ''}`;
    lines.push(`| \`${r.id}\` | ${sanitizeCell(r.name)}: ${desc} | ${globs} | ${route} | ${execOpts} |`);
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

export function saveResponsibilities(
  dataDir: string,
  pluginRoot: string,
  nextRaw: unknown,
): ResponsibilityConfig {
  const validated = validateResponsibilityConfig(nextRaw);
  validated.updated_at = new Date().toISOString();
  atomicWriteJson(getResponsibilitiesFilePath(dataDir), validated);
  syncResponsibilitiesToPlugin(pluginRoot, validated);
  return validated;
}

export function applyResponsibilityPreset(
  dataDir: string,
  pluginRoot: string,
  preset: Exclude<ResponsibilityPreset, 'custom'>,
): ResponsibilityConfig {
  const existing = loadResponsibilities(dataDir);
  const next = buildPresetConfig(preset, {
    default_delegation_model: existing.default_delegation_model,
    default_wait_mode: existing.default_wait_mode,
  });
  atomicWriteJson(getResponsibilitiesFilePath(dataDir), next);
  syncResponsibilitiesToPlugin(pluginRoot, next);
  return next;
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
): string[] {
  const config = loadResponsibilities(dataDir);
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
