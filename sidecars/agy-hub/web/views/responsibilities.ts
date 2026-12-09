import { compareModelSlugs, esc } from '../api.js';
import { fmtEffort, fmtSandbox, type Translator } from '../i18n.js';
import { CHECK_SVG, CHEV_DOWN_SVG, CROSS_SVG, EDIT_SVG, GRIP_SVG, SWAP_SVG } from '../icons.js';
import {
  SANDBOX_MODES,
  type AppState,
  type BuiltinPresetId,
  type DshPoolStrategy,
  type ExecutionBaselineConfig,
  type ExecutionBaselinePreset,
  type Lang,
  type MaskedGatewayProfile,
  type ResponsibilityConfig,
  type ResponsibilityRule,
  type RoleEditDraft,
  type RoleEditExecutorDraft,
  type RuleMigrationIssue,
  type RuleMigrationNotice,
  type SwimlaneId,
  type UsagePriority,
} from '../types.js';

const PRESETS: Array<{
  id: BuiltinPresetId;
  labelKey: 'rolesPresetFlagship' | 'rolesPresetBalanced' | 'rolesPresetBudget';
  descKey: 'rolesPresetFlagshipDesc' | 'rolesPresetBalancedDesc' | 'rolesPresetBudgetDesc';
}> = [
  { id: 'flagship', labelKey: 'rolesPresetFlagship', descKey: 'rolesPresetFlagshipDesc' },
  { id: 'balanced', labelKey: 'rolesPresetBalanced', descKey: 'rolesPresetBalancedDesc' },
  { id: 'budget', labelKey: 'rolesPresetBudget', descKey: 'rolesPresetBudgetDesc' },
];

export function hasEnabledRuleInLane(rules: ResponsibilityRule[], priority: UsagePriority): boolean {
  if (priority === 'matrix') return true;
  if (priority === 'antigravity') return rules.some((r) => r.enabled && r.owner === 'antigravity');
  if (priority === 'codex') return rules.some((r) => r.enabled && r.owner === 'subagent' && r.backend === 'codex');
  if (priority === 'dsh') return rules.some((r) => r.enabled && r.owner === 'subagent' && r.backend === 'dsh');
  return true;
}

function normalizeBuiltinPresetId(raw: string | undefined): BuiltinPresetId | null {
  if (!raw) return null;
  if (raw === 'flagship' || raw === 'conservative' || raw === 'main-dsh' || raw === 'ultra-dsh') return 'flagship';
  if (raw === 'balanced' || raw === 'dual-engine') return 'balanced';
  if (raw === 'budget' || raw === 'max-offload') return 'budget';
  return null;
}

export interface RuleChainState {
  state: 'active' | 'standby' | 'promoted' | 'priority' | 'rerouted' | 'paused' | 'disabled' | 'dormant';
  rank?: number;
  groupSize?: number;
  reroutedTo?: 'codex' | 'dsh';
  unavailableReason?: 'quota' | 'disabled';
}

export type FallbackPrimaryMode = 'codex' | 'substitute' | 'mixed' | 'none';

function isCodexSubagentRule(rule: ResponsibilityRule): boolean {
  return rule.owner === 'subagent' && rule.backend === 'codex';
}

export function resolveLiveEngineAvailability(
  state: Pick<AppState, 'respCodexAvailable' | 'respDshAvailable' | 'respCodexUnavailableReason' | 'enginesOverview' | 'doctor'>,
): {
  codexAvailable: boolean;
  dshAvailable: boolean;
  codexReason: '' | 'quota' | 'disabled';
} {
  const guard = state.doctor?.quota_guard;
  const quotaPaused = Boolean(guard?.paused && guard.resets_at > Date.now());
  const codexEnabled = state.enginesOverview?.engine_enabled?.codex ?? state.doctor?.defaults?.engine_enabled?.codex;
  const dshEnabled = state.enginesOverview?.engine_enabled?.dsh ?? state.doctor?.defaults?.engine_enabled?.dsh;
  const codexAvailable = state.respCodexAvailable !== undefined
    ? state.respCodexAvailable
    : (codexEnabled !== false && !quotaPaused);
  const dshAvailable = state.respDshAvailable !== undefined
    ? state.respDshAvailable
    : (dshEnabled !== false);
  const codexReason: '' | 'quota' | 'disabled' = !codexAvailable
    ? (state.respCodexUnavailableReason || (quotaPaused ? 'quota' : 'disabled'))
    : '';
  return { codexAvailable, dshAvailable, codexReason };
}

function isRuleAvailableNow(
  rule: ResponsibilityRule,
  opts: { codexAvailable: boolean; dshAvailable: boolean; codexReason?: '' | 'quota' | 'disabled' },
): { available: boolean; unavailableReason?: 'quota' | 'disabled' } {
  if (rule.owner !== 'subagent') return { available: true };
  if (rule.backend === 'codex') {
    return opts.codexAvailable
      ? { available: true }
      : { available: false, unavailableReason: opts.codexReason === 'quota' ? 'quota' : 'disabled' };
  }
  if (rule.backend === 'dsh') {
    return opts.dshAvailable ? { available: true } : { available: false, unavailableReason: 'disabled' };
  }
  if (opts.codexAvailable || opts.dshAvailable) return { available: true };
  return { available: false, unavailableReason: opts.codexReason === 'quota' ? 'quota' : 'disabled' };
}

export function computeRuleChainStates(
  rules: ResponsibilityRule[],
  opts: {
    codexAvailable: boolean;
    dshAvailable: boolean;
    codexReason?: '' | 'quota' | 'disabled';
    autoSubstitute: boolean;
    usagePriority?: UsagePriority;
  },
): Map<string, RuleChainState> {
  const result = new Map<string, RuleChainState>();
  const allByGroup = new Map<string, ResponsibilityRule[]>();
  const standalone: ResponsibilityRule[] = [];
  for (const rule of [...rules].sort((a, b) => a.priority - b.priority)) {
    const g = rule.exclusive_group?.trim() || '';
    if (g) {
      const list = allByGroup.get(g) || [];
      list.push(rule);
      allByGroup.set(g, list);
    } else {
      standalone.push(rule);
    }
  }

  const rawPri = opts.usagePriority || 'matrix';
  const effectivePriority: UsagePriority = (rawPri === 'codex' && !opts.codexAvailable)
    || (rawPri === 'dsh' && !opts.dshAvailable)
    ? 'matrix'
    : rawPri;
  const isMainOnly = effectivePriority === 'antigravity';
  const allInTarget = effectivePriority === 'codex' || effectivePriority === 'dsh' ? effectivePriority : null;

  for (const rule of standalone) {
    if (!rule.enabled) {
      result.set(rule.id, { state: 'disabled' });
      continue;
    }
    if (isMainOnly && rule.owner === 'subagent') {
      result.set(rule.id, { state: 'dormant' });
      continue;
    }
    if (allInTarget && rule.owner === 'subagent') {
      if (rule.backend !== allInTarget) {
        result.set(rule.id, { state: 'rerouted', reroutedTo: allInTarget });
      } else {
        result.set(rule.id, { state: 'active' });
      }
      continue;
    }
    const avail = isRuleAvailableNow(rule, opts);
    result.set(rule.id, avail.available ? { state: 'active' } : { state: 'paused', unavailableReason: avail.unavailableReason });
  }

  for (const list of allByGroup.values()) {
    const enabledList = list.filter((r) => r.enabled);
    const groupSize = enabledList.length;
    if (isMainOnly) {
      let rankCounter = 0;
      for (const r of list) {
        if (!r.enabled) {
          result.set(r.id, { state: 'disabled', groupSize });
          continue;
        }
        const rank = ++rankCounter;
        result.set(r.id, {
          state: r.owner === 'subagent' ? 'dormant' : 'active',
          rank,
          groupSize,
        });
      }
      continue;
    }
    if (allInTarget) {
      const preferred = enabledList.find(
        (r) => r.owner === 'subagent' && r.backend === allInTarget && isRuleAvailableNow(r, opts).available,
      );
      if (preferred) {
        let rankCounter = 0;
        for (const r of list) {
          if (!r.enabled) {
            result.set(r.id, { state: 'disabled', groupSize });
            continue;
          }
          const rank = ++rankCounter;
          if (r.id === preferred.id) {
            result.set(r.id, { state: 'priority', rank, groupSize, reroutedTo: allInTarget });
          } else {
            result.set(r.id, { state: 'standby', rank, groupSize });
          }
        }
        continue;
      }
    }

    let rankCounter = 0;
    let status: 'init' | 'waiting' | 'settled' = 'init';
    for (const r of list) {
      if (!r.enabled) {
        result.set(r.id, { state: 'disabled', groupSize });
        continue;
      }
      const rank = ++rankCounter;
      const avail = isRuleAvailableNow(r, opts);
      if (allInTarget && status !== 'settled' && r.owner === 'subagent') {
        status = 'settled';
        result.set(r.id, { state: 'rerouted', rank, groupSize, reroutedTo: allInTarget });
        continue;
      }
      if (!avail.available) {
        result.set(r.id, { state: 'paused', rank, groupSize, unavailableReason: avail.unavailableReason });
        if (status === 'init') {
          status = opts.autoSubstitute ? 'waiting' : 'settled';
        }
        continue;
      }
      if (status === 'init') {
        status = 'settled';
        result.set(r.id, { state: 'active', rank, groupSize });
      } else if (status === 'waiting') {
        status = 'settled';
        result.set(r.id, { state: 'promoted', rank, groupSize });
      } else {
        result.set(r.id, { state: 'standby', rank, groupSize });
      }
    }
  }
  return result;
}

function collectFallbackPairs(rules: ResponsibilityRule[]): Map<string, ResponsibilityRule[]> {
  const byGroup = new Map<string, ResponsibilityRule[]>();
  for (const r of [...rules].sort((a, b) => a.priority - b.priority)) {
    const g = r.exclusive_group?.trim();
    if (!g) continue;
    const arr = byGroup.get(g) || [];
    arr.push(r);
    byGroup.set(g, arr);
  }
  const mixed = new Map<string, ResponsibilityRule[]>();
  for (const [g, list] of byGroup.entries()) {
    const enabled = list.filter((r) => r.enabled);
    if (enabled.some(isCodexSubagentRule) && enabled.some((r) => !isCodexSubagentRule(r))) {
      mixed.set(g, list);
    }
  }
  return mixed;
}

export function detectFallbackPrimaryMode(rules: ResponsibilityRule[]): FallbackPrimaryMode {
  const pairs = collectFallbackPairs(rules);
  if (pairs.size === 0) return 'none';
  let codexFirst = 0;
  let subFirst = 0;
  for (const list of pairs.values()) {
    const first = list.find((r) => r.enabled);
    if (!first) continue;
    if (isCodexSubagentRule(first)) codexFirst += 1;
    else subFirst += 1;
  }
  if (codexFirst > 0 && subFirst > 0) return 'mixed';
  if (codexFirst > 0) return 'codex';
  if (subFirst > 0) return 'substitute';
  return 'none';
}

export function reorderFallbackPrimaryMode(rules: ResponsibilityRule[], mode: 'codex' | 'substitute'): ResponsibilityRule[] {
  const cloned = rules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  const pairs = collectFallbackPairs(cloned);
  if (pairs.size === 0) return cloned;
  for (const list of pairs.values()) {
    const slots = list.map((r) => r.priority).sort((a, b) => a - b);
    const reordered = [
      ...list.filter((r) => r.enabled && (mode === 'codex' ? isCodexSubagentRule(r) : !isCodexSubagentRule(r))),
      ...list.filter((r) => r.enabled && (mode === 'codex' ? !isCodexSubagentRule(r) : isCodexSubagentRule(r))),
      ...list.filter((r) => !r.enabled),
    ];
    reordered.forEach((r, idx) => {
      r.priority = slots[idx];
    });
  }
  return cloned.sort((a, b) => a.priority - b.priority);
}

export function promoteRuleInGroup(rules: ResponsibilityRule[], ruleId: string): ResponsibilityRule[] {
  const cloned = rules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  const target = cloned.find((r) => r.id === ruleId);
  const group = target?.exclusive_group?.trim();
  if (!target || !group) return cloned;
  const list = cloned
    .filter((r) => (r.exclusive_group?.trim() || '') === group)
    .sort((a, b) => a.priority - b.priority);
  if (list.length <= 1) return cloned;
  const slots = list.map((r) => r.priority).sort((a, b) => a - b);
  const reordered = [
    target,
    ...list.filter((r) => r.id !== ruleId && r.enabled),
    ...list.filter((r) => r.id !== ruleId && !r.enabled),
  ];
  reordered.forEach((r, idx) => {
    r.priority = slots[idx];
  });
  return cloned.sort((a, b) => a.priority - b.priority);
}

export function reorderRuleInGroup(
  rules: ResponsibilityRule[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after' = 'before',
): ResponsibilityRule[] {
  const cloned = rules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  if (!draggedId || !targetId || draggedId === targetId) return cloned;
  const src = cloned.find((r) => r.id === draggedId);
  const dst = cloned.find((r) => r.id === targetId);
  const group = src?.exclusive_group?.trim() || '';
  if (!src || !dst || !group || (dst.exclusive_group?.trim() || '') !== group) {
    return cloned;
  }
  const list = cloned
    .filter((r) => (r.exclusive_group?.trim() || '') === group)
    .sort((a, b) => a.priority - b.priority);
  const slots = list.map((r) => r.priority).sort((a, b) => a - b);
  const withoutSrc = list.filter((r) => r.id !== draggedId);
  const dstIdx = withoutSrc.findIndex((r) => r.id === targetId);
  if (dstIdx < 0) return cloned;
  const insertAt = position === 'after' ? dstIdx + 1 : dstIdx;
  withoutSrc.splice(insertAt, 0, src);
  withoutSrc.forEach((r, idx) => {
    r.priority = slots[idx];
  });
  return cloned.sort((a, b) => a.priority - b.priority);
}

export function moveRuleInGroup(
  rules: ResponsibilityRule[],
  ruleId: string,
  delta: -1 | 1,
): ResponsibilityRule[] {
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);
  const target = sorted.find((r) => r.id === ruleId);
  const group = target?.exclusive_group?.trim() || '';
  if (!target || !group) return rules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  const groupList = sorted.filter((r) => (r.exclusive_group?.trim() || '') === group);
  const idx = groupList.findIndex((r) => r.id === ruleId);
  const swapIdx = idx + delta;
  if (idx < 0 || swapIdx < 0 || swapIdx >= groupList.length) {
    return rules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  }
  return reorderRuleInGroup(rules, ruleId, groupList[swapIdx].id, delta < 0 ? 'before' : 'after');
}

export function reorderRoleUnits(
  rules: ResponsibilityRule[],
  draggedUnitKey: string,
  targetUnitKey: string,
  position: 'before' | 'after' = 'before',
): ResponsibilityRule[] {
  const cloned = rules.map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  if (!draggedUnitKey || !targetUnitKey || draggedUnitKey === targetUnitKey) return cloned;
  const sorted = [...cloned].sort((a, b) => a.priority - b.priority);
  const units: Array<{ key: string; items: ResponsibilityRule[] }> = [];
  const unitByKey = new Map<string, { key: string; items: ResponsibilityRule[] }>();
  for (const r of sorted) {
    const g = r.owner === 'subagent' ? (r.exclusive_group?.trim() || '') : '';
    const key = g ? `group:${g}` : `rule:${r.id}`;
    let unit = unitByKey.get(key);
    if (!unit) {
      unit = { key, items: [] };
      unitByKey.set(key, unit);
      units.push(unit);
    }
    unit.items.push(r);
  }
  const srcIdx = units.findIndex((u) => u.key === draggedUnitKey);
  if (srcIdx < 0) return cloned;
  const [moved] = units.splice(srcIdx, 1);
  const dstIdx = units.findIndex((u) => u.key === targetUnitKey);
  if (dstIdx < 0) return cloned;
  const insertAt = position === 'after' ? dstIdx + 1 : dstIdx;
  units.splice(insertAt, 0, moved);
  units.forEach((u, uIdx) => {
    const basePri = (uIdx + 1) * 10;
    u.items.forEach((item, mIdx) => {
      item.priority = basePri + mIdx;
    });
  });
  return cloned.sort((a, b) => a.priority - b.priority);
}

export function buildRoleEditDraft(rules: ResponsibilityRule[], unitKey: string): RoleEditDraft | null {
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);
  if (unitKey.startsWith('group:')) {
    const gId = unitKey.slice(6).trim();
    if (!gId) return null;
    const members = sorted.filter((r) => r.owner === 'subagent' && (r.exclusive_group?.trim() || '') === gId);
    if (members.length === 0) return null;
    const primary = members[0];
    return {
      unitKey: `group:${gId}`,
      isNew: false,
      originalRuleIds: members.map((m) => m.id),
      exclusiveGroup: gId,
      owner: 'subagent',
      name: primary.name,
      match_description: primary.match_description || '',
      notes: primary.notes || '',
      sandbox: primary.sandbox,
      browser: primary.browser,
      subagent: primary.subagent,
      path_globs: [...(primary.path_globs || [])],
      executors: members.map((m) => ({
        id: m.id,
        enabled: m.enabled,
        backend: m.backend,
        gateway_id: m.gateway_id || '',
        model: m.model || '',
        reasoning_effort: m.reasoning_effort || '',
      })),
    };
  }
  if (unitKey.startsWith('rule:')) {
    const rid = unitKey.slice(5);
    const found = sorted.find((r) => r.id === rid);
    if (!found) return null;
    return {
      unitKey: `rule:${found.id}`,
      isNew: false,
      originalRuleIds: [found.id],
      exclusiveGroup: '',
      owner: found.owner,
      name: found.name,
      match_description: found.match_description || '',
      notes: found.notes || '',
      sandbox: found.sandbox,
      browser: found.browser,
      subagent: found.subagent,
      path_globs: [...(found.path_globs || [])],
      executors: found.owner === 'subagent'
        ? [{
            id: found.id,
            enabled: found.enabled,
            backend: found.backend,
            gateway_id: found.gateway_id || '',
            model: found.model || '',
            reasoning_effort: found.reasoning_effort || '',
          }]
        : [],
    };
  }
  return null;
}

export function createNewRoleEditDraft(_rules: ResponsibilityRule[]): RoleEditDraft {
  return {
    unitKey: 'new',
    isNew: true,
    originalRuleIds: [],
    exclusiveGroup: '',
    owner: 'subagent',
    name: '',
    match_description: '',
    notes: '',
    sandbox: 'workspace-write',
    path_globs: [],
    executors: [
      {
        id: `exec-${Date.now().toString(36)}`,
        enabled: true,
        backend: 'codex',
        gateway_id: '',
        model: '',
        reasoning_effort: 'high',
      },
    ],
  };
}

export function commitRoleEditDraft(
  rules: ResponsibilityRule[],
  draft: RoleEditDraft,
  state: Pick<AppState, 'doctor' | 'respDshModelEfforts'>,
): ResponsibilityRule[] {
  const sorted = [...rules]
    .sort((a, b) => a.priority - b.priority)
    .map((r) => ({ ...r, path_globs: [...r.path_globs] }));
  const origSet = new Set(draft.originalRuleIds);
  const firstOrigIdx = sorted.findIndex((r) => origSet.has(r.id));
  const remaining = sorted.filter((r) => !origSet.has(r.id));

  const trimmedName = draft.name.trim();
  const trimmedDesc = draft.match_description.trim() || trimmedName;
  const trimmedNotes = draft.notes.trim();

  let replacements: ResponsibilityRule[];
  if (draft.owner === 'antigravity') {
    const origAgy = sorted.find((r) => origSet.has(r.id));
    replacements = [
      {
        id: origAgy?.id || draft.originalRuleIds[0] || `agy-${Date.now().toString(36)}`,
        name: trimmedName,
        enabled: origAgy ? origAgy.enabled : true,
        priority: 10,
        match_description: trimmedDesc,
        path_globs: [...(draft.path_globs || [])],
        owner: 'antigravity',
        backend: 'auto',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: '',
        strict_guard: false,
        notes: trimmedNotes,
      },
    ];
  } else {
    const rawExecutors: RoleEditExecutorDraft[] = draft.executors.length > 0
      ? draft.executors
      : [{ id: `exec-${Date.now().toString(36)}`, enabled: true, backend: 'codex', gateway_id: '', model: '', reasoning_effort: 'high' }];
    let resolvedGroup = '';
    if (rawExecutors.length > 1) {
      const existingGroups = new Set(remaining.map((r) => r.exclusive_group?.trim()).filter(Boolean));
      const desired = draft.exclusiveGroup.trim();
      if (desired && !existingGroups.has(desired)) {
        resolvedGroup = desired;
      } else {
        const slugBase = (rawExecutors[0]?.id || 'role').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'group';
        let cand = `grp-${slugBase}`;
        let idx = 2;
        while (existingGroups.has(cand)) cand = `grp-${slugBase}-${idx++}`;
        resolvedGroup = cand;
      }
    }
    const usedIds = new Set(remaining.map((r) => r.id));
    replacements = rawExecutors.map((ex, idx) => {
      let ruleId = ex.id.trim() || `rule-${Date.now().toString(36)}-${idx + 1}`;
      if (usedIds.has(ruleId)) {
        let suffix = 2;
        while (usedIds.has(`${ruleId}-${suffix}`)) suffix += 1;
        ruleId = `${ruleId}-${suffix}`;
      }
      usedIds.add(ruleId);
      const nextRule: ResponsibilityRule = {
        id: ruleId,
        name: trimmedName,
        enabled: ex.enabled,
        priority: 10,
        ...(resolvedGroup ? { exclusive_group: resolvedGroup } : {}),
        match_description: trimmedDesc,
        path_globs: [...(draft.path_globs || [])],
        owner: 'subagent',
        backend: ex.backend,
        gateway_id: ex.backend === 'dsh' ? ex.gateway_id : '',
        model: ex.backend === 'auto' ? '' : ex.model,
        sandbox: draft.sandbox,
        ...(draft.browser !== undefined ? { browser: draft.browser } : {}),
        ...(draft.subagent !== undefined ? { subagent: draft.subagent } : {}),
        reasoning_effort: ex.reasoning_effort,
        strict_guard: false,
        notes: trimmedNotes,
      };
      const effortInfo = collectRuleEffortChoices(nextRule, state);
      if (effortInfo.currentUnsupported) {
        nextRule.reasoning_effort = effortInfo.suggestedEffort;
      }
      return nextRule;
    });
  }

  let insertBeforeCount = remaining.length;
  if (!draft.isNew && firstOrigIdx >= 0) {
    insertBeforeCount = sorted.slice(0, firstOrigIdx).filter((r) => !origSet.has(r.id)).length;
  }
  const merged = [
    ...remaining.slice(0, insertBeforeCount),
    ...replacements,
    ...remaining.slice(insertBeforeCount),
  ];
  return merged.map((r, idx) => ({ ...r, priority: (idx + 1) * 10 }));
}

export function resolveGlobalSchemeKey(cfg: ResponsibilityConfig): string {
  if (cfg.active_template_id && (cfg.custom_templates || []).some((tpl) => tpl.id === cfg.active_template_id)) {
    return `tpl:${cfg.active_template_id}`;
  }
  const builtin = normalizeBuiltinPresetId(cfg.preset);
  if (builtin) return `preset:${builtin}`;
  return 'custom:unsaved';
}

export function getSavedRulesForSchemeKey(key: string, state: Pick<AppState, 'responsibilities' | 'respBuiltinPresets'>): ResponsibilityRule[] {
  const cfg = state.responsibilities;
  if (!cfg) return [];
  if (key.startsWith('preset:')) {
    const pid = key.slice(7) as BuiltinPresetId;
    const fromMap = state.respBuiltinPresets?.[pid];
    if (fromMap && fromMap.length > 0) return fromMap;
    if (normalizeBuiltinPresetId(cfg.preset) === pid && !cfg.active_template_id) {
      return cfg.rules;
    }
    return [];
  }
  if (key.startsWith('tpl:')) {
    const tid = key.slice(4);
    const tpl = (cfg.custom_templates || []).find((item) => item.id === tid);
    if (tpl) return tpl.rules;
  }
  return cfg.rules;
}

export function areRulesEqual(a: ResponsibilityRule[], b: ResponsibilityRule[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((rule, i) => {
    const other = b[i];
    return rule.id === other.id
      && rule.name === other.name
      && rule.enabled === other.enabled
      && (rule.exclusive_group || '') === (other.exclusive_group || '')
      && rule.priority === other.priority
      && rule.match_description === other.match_description
      && rule.path_globs.length === other.path_globs.length
      && rule.path_globs.every((glob, j) => glob === other.path_globs[j])
      && rule.owner === other.owner
      && rule.backend === other.backend
      && rule.gateway_id === other.gateway_id
      && rule.model === other.model
      && rule.sandbox === other.sandbox
      && rule.reasoning_effort === other.reasoning_effort
      && Boolean(rule.strict_guard) === Boolean(other.strict_guard)
      && rule.browser === other.browser
      && rule.subagent === other.subagent
      && rule.approval_policy === other.approval_policy
      && rule.notes === other.notes;
  });
}

export function resolveWorkbenchState(state: Pick<AppState, 'responsibilities' | 'respBuiltinPresets' | 'respViewingKey' | 'respDraftRulesByKey' | 'respDraftPriorityByKey'>) {
  const cfg = state.responsibilities!;
  const globalKey = resolveGlobalSchemeKey(cfg);
  const customTemplates = cfg.custom_templates || [];

  let viewingKey = state.respViewingKey || globalKey;
  if (viewingKey.startsWith('tpl:') && !customTemplates.some((tpl) => tpl.id === viewingKey.slice(4))) {
    viewingKey = globalKey;
  } else if (viewingKey === 'custom:unsaved' && globalKey !== 'custom:unsaved') {
    viewingKey = globalKey;
  } else if (viewingKey.startsWith('preset:') && !PRESETS.some((p) => p.id === viewingKey.slice(7))) {
    viewingKey = globalKey;
  }

  const draftRulesByKey = state.respDraftRulesByKey || {};
  const draftPriorityByKey = state.respDraftPriorityByKey || {};
  const savedRules = getSavedRulesForSchemeKey(viewingKey, state);
  const draftRules = draftRulesByKey[viewingKey];
  const isRulesDirty = Boolean(draftRules && !areRulesEqual(draftRules, savedRules));
  const viewingRules = isRulesDirty && draftRules ? draftRules : savedRules;

  const globalPriority: UsagePriority = cfg.usage_priority || 'matrix';
  const draftPriority = draftPriorityByKey[viewingKey];
  const viewingPriority: UsagePriority = draftPriority ?? globalPriority;
  const isPriorityDirty = Boolean(draftPriority && viewingPriority !== globalPriority);

  const isViewingCustom = viewingKey.startsWith('tpl:');
  const isViewingBuiltin = viewingKey.startsWith('preset:');
  const isViewingGlobalCustom = isViewingCustom && viewingKey === globalKey;
  const isRulesDifferentFromGlobal = !areRulesEqual(viewingRules, cfg.rules);
  const isDifferentFromGlobal = viewingKey !== globalKey || viewingPriority !== globalPriority || isRulesDirty || isRulesDifferentFromGlobal;
  const activeCustom = isViewingCustom ? customTemplates.find((tpl) => tpl.id === viewingKey.slice(4)) || null : null;
  const activeBuiltin = isViewingBuiltin ? PRESETS.find((p) => p.id === viewingKey.slice(7)) || null : null;

  return {
    globalKey,
    viewingKey,
    savedRules,
    viewingRules,
    globalPriority,
    viewingPriority,
    isRulesDirty,
    isPriorityDirty,
    isRulesDifferentFromGlobal,
    isDifferentFromGlobal,
    isViewingCustom,
    isViewingBuiltin,
    isViewingGlobalCustom,
    activeCustom,
    activeBuiltin,
  };
}

export function ruleToLane(rule: ResponsibilityRule): SwimlaneId {
  if (rule.owner === 'antigravity') return 'antigravity';
  if (rule.backend === 'codex') return 'codex';
  if (rule.backend === 'dsh') return 'dsh';
  return 'auto';
}

export function applyLaneToRule(rule: ResponsibilityRule, lane: SwimlaneId): ResponsibilityRule {
  return applyTargetToRule(rule, lane === 'antigravity' ? 'antigravity' : `subagent|${lane}||`);
}

export function encodeRouteTarget(rule: ResponsibilityRule): string {
  if (rule.owner === 'antigravity') return 'antigravity';
  const backend = rule.backend || 'auto';
  const gwId = backend === 'dsh' ? (rule.gateway_id || '') : '';
  const model = rule.model || '';
  return `subagent|${backend}|${gwId}|${model}`;
}

export function decodeRouteTarget(raw: string): Pick<ResponsibilityRule, 'owner' | 'backend' | 'gateway_id' | 'model'> {
  if (!raw || raw === 'antigravity') {
    return { owner: 'antigravity', backend: '', gateway_id: '', model: '' };
  }
  const parts = raw.split('|');
  const backend = (parts[1] === 'codex' || parts[1] === 'dsh') ? parts[1] : 'auto';
  const gateway_id = backend === 'dsh' ? (parts[2] || '').trim() : '';
  const model = (parts[3] || '').trim();
  return { owner: 'subagent', backend, gateway_id, model };
}

export function applyTargetToRule(rule: ResponsibilityRule, targetStr: string): ResponsibilityRule {
  const routed = decodeRouteTarget(targetStr);
  return {
    ...rule,
    owner: routed.owner,
    backend: routed.backend,
    gateway_id: routed.gateway_id,
    model: routed.model,
  };
}

export interface TreeSlotOption {
  target: string;
  label: string;
  model: string;
  gatewayId: string;
  gatewayName: string;
  group: 'codex' | 'dsh';
  isPool?: boolean;
  poolMemberCount?: number;
  poolStrategy?: DshPoolStrategy | 'inherit';
  /** Member provider names backing a pool option (tooltip / subtitle clarity). */
  poolMembers?: string[];
}

export function isDshPoolSlot(slot: { gateway_id?: string; is_pool?: boolean } | null | undefined): boolean {
  return Boolean(slot?.is_pool) || String(slot?.gateway_id || '').startsWith('pool:');
}

export function isDshPoolRule(rule: Pick<ResponsibilityRule, 'gateway_id'>): boolean {
  return String(rule.gateway_id || '').startsWith('pool:');
}

/** Enabled, non Codex-native DSH providers in backend `order` (stable name fallback). */
export function orderedDshProviders(state: Pick<AppState, 'gateways'>): MaskedGatewayProfile[] {
  return (state.gateways || [])
    .filter((g) => g.enabled && g.protocol !== 'native-oauth')
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || (a.name || '').localeCompare(b.name || ''));
}

/** Models a provider actually exposes, falling back to its single default model. */
function exposedProviderModels(gw: Pick<MaskedGatewayProfile, 'models' | 'default_model'>): string[] {
  const list = gw.models?.length ? gw.models : (gw.default_model ? [gw.default_model] : []);
  return [...new Set(list.map((m) => String(m || '').trim()).filter(Boolean))];
}

/**
 * Collect ready Codex, DSH pool and DSH single-provider slots.
 *
 * `dshPoolModels` holds ONLY real pools (`is_pool`): auto-merged multi-provider
 * aliases and explicit mappings, targeting `subagent|dsh|pool:<id>|<alias>`.
 * `dshModels` holds each enabled provider's exposed models, targeting
 * `subagent|dsh|<gw.id>|<model>` — never the pool targets, so the two never
 * duplicate each other in a menu.
 */
export function collectReadyModelSlots(state: AppState): {
  codexModels: TreeSlotOption[];
  dshPoolModels: TreeSlotOption[];
  dshModels: TreeSlotOption[];
} {
  const codexModels: TreeSlotOption[] = [];
  const dshPoolModels: TreeSlotOption[] = [];
  const dshModels: TreeSlotOption[] = [];
  const seen = new Set<string>();

  const pushCodex = (model: string) => {
    const m = model.trim();
    if (!m) return;
    const target = `subagent|codex||${m}`;
    if (seen.has(target)) return;
    seen.add(target);
    codexModels.push({ target, label: m, model: m, gatewayId: '', gatewayName: '', group: 'codex' });
  };
  const pushDsh = (gwId: string, gwName: string, model: string) => {
    const m = model.trim();
    const g = gwId.trim();
    if (!m || !g || g.startsWith('pool:')) return;
    const target = `subagent|dsh|${g}|${m}`;
    if (seen.has(target)) return;
    seen.add(target);
    const resolvedGwName = gwName || state.gateways.find((x) => x.id === g)?.name || g;
    dshModels.push({ target, label: `${resolvedGwName} · ${m}`, model: m, gatewayId: g, gatewayName: resolvedGwName, group: 'dsh' });
  };
  const pushPool = (
    gwId: string,
    name: string,
    alias: string,
    memberCount?: number,
    strategy?: DshPoolStrategy,
    memberNames?: string[],
  ) => {
    const m = alias.trim();
    let g = gwId.trim();
    if (!m) return;
    // Pool targets always use the virtual `pool:<id>` gateway so they stay distinct
    // from single-provider pins even when the backend reports the first member's id.
    if (!g.startsWith('pool:')) g = `pool:${g}`;
    const target = `subagent|dsh|${g}|${m}`;
    if (seen.has(target)) return;
    seen.add(target);
    dshPoolModels.push({
      target,
      label: m,
      model: m,
      gatewayId: g,
      gatewayName: name || 'DSH Pool',
      group: 'dsh',
      isPool: true,
      ...(typeof memberCount === 'number' ? { poolMemberCount: memberCount } : {}),
      ...(strategy ? { poolStrategy: strategy } : {}),
      ...(memberNames && memberNames.length > 0 ? { poolMembers: memberNames } : {}),
    });
  };

  // v2: the backend's unified model list is the source of truth for pools.
  for (const m of state.dshUnifiedModels || []) {
    if (m.enabled === false || m.is_pool !== true) continue;
    const strategy = m.effective_strategy || (m.strategy === 'inherit' ? undefined : m.strategy);
    const memberNames = (m.members || []).map((mem) => mem.gateway_name || mem.gateway_id).filter(Boolean);
    pushPool(m.gateway_id || `pool:${m.id}`, m.name, m.model_alias, m.members?.length ?? 0, strategy, memberNames);
  }
  for (const slot of state.enginesOverview?.engine_models || []) {
    if (slot.backend === 'codex') {
      pushCodex(slot.model);
    } else if (slot.backend === 'dsh' && isDshPoolSlot(slot) && slot.pool_id) {
      pushPool(`pool:${slot.pool_id}`, slot.gateway_name, slot.model, slot.pool_member_count, slot.pool_strategy);
    }
  }
  for (const pool of state.dshPools || []) {
    if (!pool.enabled) continue;
    const memberNames = (pool.members || [])
      .map((mem) => state.gateways.find((g) => g.id === mem.gateway_id)?.name || mem.gateway_id)
      .filter(Boolean);
    pushPool(`pool:${pool.id}`, pool.name, pool.model_alias, pool.members?.length ?? 0, pool.strategy === 'inherit' ? undefined : pool.strategy, memberNames);
  }

  // Single-provider pins: only what an enabled provider actually exposes, kept in
  // provider `order` so menus list providers the way the Engines pane does.
  const providers = orderedDshProviders(state);
  for (const gw of providers) {
    const models = exposedProviderModels(gw).sort(compareModelSlugs);
    for (const model of models) pushDsh(gw.id, gw.name, model);
  }

  const dshNames = new Set(providers.flatMap((g) => [g.default_model, ...(g.models || [])]).filter(Boolean));
  const poolAliases = new Set(dshPoolModels.map((s) => s.model));
  for (const entry of state.doctor?.models_catalog || []) {
    if (entry.slug && !dshNames.has(entry.slug) && !poolAliases.has(entry.slug)) pushCodex(entry.slug);
  }

  codexModels.sort((a, b) => compareModelSlugs(a.model, b.model));
  dshPoolModels.sort((a, b) => compareModelSlugs(a.model, b.model));
  // `dshModels` keeps provider order (then model order within a provider).
  return { codexModels, dshPoolModels, dshModels };
}

function collectNestedTreeSlots(state: AppState, _rules: ResponsibilityRule[]): {
  codexModels: TreeSlotOption[];
  dshPoolModels: TreeSlotOption[];
  dshModels: TreeSlotOption[];
} {
  // The picker only offers currently exposed models and active pools. Saved
  // rules may still point at retired models or deleted pools; their pills render
  // those values independently through formatEditorModelLabel.
  return collectReadyModelSlots(state);
}

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const DSH_SUPPORTED_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const FALLBACK_DSH_MODEL_EFFORTS: Record<string, readonly string[]> = {
  'deepseek-v4.1-flash': ['low', 'medium', 'high', 'max'],
  'minimax-m4': ['low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3.1-pro': ['low', 'medium', 'high', 'max'],
  'glm-5.3-flash': ['low', 'medium', 'high', 'xhigh', 'max'],
  'step-5': ['low', 'medium', 'high', 'xhigh', 'max'],
};
const CODEX_FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

function sortOrderedEfforts(levels: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const raw of levels) {
    const norm = String(raw || '').trim().toLowerCase();
    if (norm && EFFORT_ORDER.includes(norm as typeof EFFORT_ORDER[number])) {
      seen.add(norm);
    }
  }
  return EFFORT_ORDER.filter((lv) => seen.has(lv));
}

function collectCodexCatalogUnion(state: AppState): string[] {
  const catalog = state.doctor?.models_catalog || [];
  const union = sortOrderedEfforts(catalog.flatMap((m) => m.supported_reasoning_levels || []));
  return union.length > 0 ? union : [...CODEX_FALLBACK_EFFORTS];
}

export function pickNearestEffort(current: string, supported: readonly string[]): string {
  if (!supported.length) return '';
  const norm = String(current || '').trim().toLowerCase();
  if (supported.includes(norm)) return norm;
  const curIdx = EFFORT_ORDER.indexOf(norm as typeof EFFORT_ORDER[number]);
  if (curIdx < 0) return supported.includes('medium') ? 'medium' : supported[0];
  let best = supported[0];
  let bestDist = Infinity;
  let bestIdx: number = EFFORT_ORDER.length;
  for (const candidate of supported) {
    const idx = EFFORT_ORDER.indexOf(candidate as typeof EFFORT_ORDER[number]);
    const dist = idx < 0 ? EFFORT_ORDER.length : Math.abs(idx - curIdx);
    if (dist < bestDist || (dist === bestDist && idx < bestIdx)) {
      best = candidate;
      bestDist = dist;
      bestIdx = idx < 0 ? EFFORT_ORDER.length : idx;
    }
  }
  return best;
}

export function collectRuleEffortChoices(
  rule: ResponsibilityRule,
  state: Pick<AppState, 'doctor' | 'respDshModelEfforts'>,
): {
  supported: string[];
  choices: string[];
  currentUnsupported: boolean;
  suggestedEffort: string;
} {
  if (rule.owner !== 'subagent') {
    return { supported: [], choices: [], currentUnsupported: false, suggestedEffort: '' };
  }

  let supported: string[];
  if (rule.backend === 'codex') {
    const catalog = state.doctor?.models_catalog || [];
    const targetSlug = String(rule.model || state.doctor?.defaults?.model || '').trim().toLowerCase();
    const matched = targetSlug
      ? catalog.find((m) => (
          m.slug.toLowerCase() === targetSlug
          || String(m.display_name || '').toLowerCase() === targetSlug
        ))
      : undefined;
    const matchedLevels = matched?.supported_reasoning_levels?.length
      ? sortOrderedEfforts(matched.supported_reasoning_levels)
      : [];
    if (matchedLevels.length > 0) {
      supported = matchedLevels;
    } else if (!String(rule.model || '').trim() && catalog.some((m) => (m.supported_reasoning_levels || []).length > 0)) {
      supported = collectCodexCatalogUnion(state as AppState);
    } else {
      supported = [...CODEX_FALLBACK_EFFORTS];
    }
  } else if (rule.backend === 'dsh') {
    const modelKey = String(rule.model || '').trim().toLowerCase();
    const dshMap = state.respDshModelEfforts || FALLBACK_DSH_MODEL_EFFORTS;
    const knownLevels = modelKey && Object.hasOwn(dshMap, modelKey) ? dshMap[modelKey] : undefined;
    supported = knownLevels?.length ? sortOrderedEfforts(knownLevels) : [...DSH_SUPPORTED_EFFORTS];
  } else {
    const codexUnion = new Set(collectCodexCatalogUnion(state as AppState));
    const inter = DSH_SUPPORTED_EFFORTS.filter((lv) => codexUnion.has(lv));
    supported = inter.length > 0 ? [...inter] : ['low', 'medium', 'high', 'xhigh'];
  }

  const current = String(rule.reasoning_effort || '').trim().toLowerCase();
  const currentUnsupported = Boolean(current) && !supported.includes(current);
  const choices = ['', ...supported, ...(currentUnsupported ? [current] : [])];
  const suggestedEffort = currentUnsupported ? pickNearestEffort(current, supported) : current;
  return { supported, choices, currentUnsupported, suggestedEffort };
}

export function planCrossEngineTransfer(
  originalRule: ResponsibilityRule,
  targetStr: string,
  state: Pick<AppState, 'doctor' | 'lang'>,
): { nextRule: ResponsibilityRule; migration: RuleMigrationNotice | null } {
  const original: ResponsibilityRule = { ...originalRule, path_globs: [...originalRule.path_globs] };
  const fromLane = ruleToLane(original);
  const nextBase = applyTargetToRule(original, targetStr);
  const toLane = ruleToLane(nextBase);
  const issues: RuleMigrationIssue[] = [];

  if (toLane === 'antigravity' && fromLane !== 'antigravity') {
    if (original.model || original.gateway_id) {
      issues.push({ kind: 'model', fromLabel: original.model || original.gateway_id });
    }
    if (original.reasoning_effort) {
      issues.push({
        kind: 'effort',
        fromLabel: fmtEffort(original.reasoning_effort, state.lang),
        suggestedValue: '',
        suggestedLabel: fmtEffort('', state.lang),
      });
      nextBase.reasoning_effort = '';
    }
    if (original.sandbox && original.sandbox !== 'workspace-write') {
      issues.push({ kind: 'sandbox', fromLabel: fmtSandbox(original.sandbox, state.lang) });
      nextBase.sandbox = 'workspace-write';
    }
  } else {
    if (fromLane !== toLane && (original.model || original.gateway_id) && !nextBase.model) {
      issues.push({ kind: 'model', fromLabel: original.model || original.gateway_id });
    }
    const effortInfo = collectRuleEffortChoices(nextBase, state);
    if (effortInfo.currentUnsupported) {
      issues.push({
        kind: 'effort',
        fromLabel: fmtEffort(original.reasoning_effort, state.lang),
        suggestedValue: effortInfo.suggestedEffort,
        suggestedLabel: fmtEffort(effortInfo.suggestedEffort, state.lang),
      });
      nextBase.reasoning_effort = original.reasoning_effort;
    }
  }

  return {
    nextRule: nextBase,
    migration: issues.length > 0 ? { fromLane, toLane, originalRule: original, issues } : null,
  };
}

function laneTitleForId(lane: SwimlaneId, t: Translator): string {
  if (lane === 'antigravity') return t('laneAgyTitle');
  if (lane === 'codex') return t('laneCodexTitle');
  if (lane === 'dsh') return t('laneDshTitle');
  return t('laneAutoTitle');
}

function formatPoolBadgeHtml(
  rule: ResponsibilityRule,
  state: Pick<AppState, 'dshPools'>,
  t: Translator,
): string {
  if (rule.owner !== 'subagent' || rule.backend !== 'dsh' || !isDshPoolRule(rule)) return '';
  const pool = (state.dshPools || []).find((p) => `pool:${p.id}` === rule.gateway_id);
  const count = pool?.members?.length;
  const countTxt = typeof count === 'number' ? ` · ${t('dshPoolsMemberCount', count)}` : '';
  return `<span class="resp-pool-badge" data-testid="resp-pool-badge-${esc(rule.id)}">${esc(`${t('dshPoolNoteGroup')}${countTxt}`)}</span>`;
}

function formatEditorModelLabel(rule: ResponsibilityRule, state: AppState, t: Translator): string {
  if (rule.owner !== 'subagent' || (rule.backend !== 'codex' && rule.backend !== 'dsh')) return '';
  if (rule.model) {
    if (rule.backend === 'dsh' && isDshPoolRule(rule)) {
      return rule.model;
    }
    if (rule.backend === 'dsh' && rule.gateway_id && state.gateways.filter((g) => g.protocol !== 'native-oauth' && g.enabled).length > 1) {
      const gwName = state.gateways.find((g) => g.id === rule.gateway_id)?.name || rule.gateway_id;
      return `${gwName} · ${rule.model}`;
    }
    return rule.model;
  }
  return t('laneDefaultModel');
}

function renderMigrationBanner(
  migration: RuleMigrationNotice,
  effortUnsupported: boolean,
  isSubagent: boolean,
  t: Translator,
): string {
  if (migration.issues.length === 0) return '';
  const hasEffortFix = isSubagent
    && effortUnsupported
    && migration.issues.some((it) => it.kind === 'effort' && it.suggestedValue !== undefined);
  const itemsHtml = migration.issues.map((it) => {
    if (it.kind === 'model') return `<li>${esc(t('respMigrationModel', it.fromLabel))}</li>`;
    if (it.kind === 'effort') return `<li>${esc(t('respMigrationEffort', it.fromLabel, it.suggestedLabel || ''))}</li>`;
    return `<li>${esc(t('respMigrationSandbox', it.fromLabel))}</li>`;
  }).join('');

  return [
    '<div class="lane-migration-banner" data-testid="resp-migration-banner">',
    `  <div class="lane-migration-head">${esc(t('respMigrationTitle', laneTitleForId(migration.fromLane, t), laneTitleForId(migration.toLane, t), migration.issues.length))}</div>`,
    `  <ul class="lane-migration-list">${itemsHtml}</ul>`,
    '  <div class="lane-migration-acts">',
    hasEffortFix
      ? `    <button type="button" class="btn-xs btn-primary" data-action="resp-migration-apply-suggested" data-testid="resp-migration-apply">${esc(t('respMigrationApplySuggested'))}</button>`
      : '',
    `    <button type="button" class="btn-xs" data-action="resp-cancel-edit" data-testid="resp-migration-revert">${esc(t('respMigrationRevert'))}</button>`,
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderRuleEditor(
  rule: ResponsibilityRule,
  slots: { codexModels: TreeSlotOption[]; dshPoolModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  state: AppState,
  t: Translator,
  canDelete = true,
): string {
  const effortInfo = collectRuleEffortChoices(rule, state);
  const effortChoices = effortInfo.choices;
  const activeEffort = String(rule.reasoning_effort || '').trim().toLowerCase();
  const hasModelSelector = rule.owner === 'subagent' && (rule.backend === 'codex' || rule.backend === 'dsh');
  const laneTitle = laneTitleForId(ruleToLane(rule), t);
  const activeMigration = state.respMigration && state.respMigration.originalRule.id === rule.id && state.respMigration.issues.length > 0
    ? state.respMigration
    : null;
  const modelNeedsRepick = Boolean(activeMigration?.issues.some((it) => it.kind === 'model'));
  const migrationBannerHtml = activeMigration
    ? renderMigrationBanner(activeMigration, effortInfo.currentUnsupported, rule.owner === 'subagent', t)
    : '';
  const routeMenuOpen = hasModelSelector && state.openHubMenu === 'edit-route';
  const modelLabel = hasModelSelector ? formatEditorModelLabel(rule, state, t) : '';
  const routeDotCls = rule.owner === 'antigravity'
    ? 'is-agy'
    : rule.backend === 'codex'
      ? 'is-codex'
      : rule.backend === 'dsh'
        ? 'is-dsh'
        : 'is-auto';

  const editorDeleteBtn = `<button type="button" class="quiet-btn danger-text" data-action="resp-delete-rule" data-rule-id="${esc(rule.id)}" data-testid="resp-rule-delete"${!canDelete ? ` aria-label="${esc(t('laneAgyKeepOne'))}"` : ''}${state.respSaving || !canDelete ? ' disabled' : ''}>${esc(t('rolesDeleteRule'))}</button>`;
  const wrappedEditorDelete = !canDelete
    ? `<span class="hub-tip-wrap is-tip-l" data-tip="${esc(t('laneAgyKeepOne'))}">${editorDeleteBtn}</span>`
    : editorDeleteBtn;

  const sandboxLbl = rule.backend === 'codex'
    ? t('rolesRuleSandboxCodex')
    : rule.backend === 'dsh'
      ? t('rolesRuleSandboxDsh')
      : t('rolesRuleSandbox');

  return [
    `<form id="resp-rule-form" class="lane-editor${activeMigration ? ' is-migrating' : ''}" data-testid="resp-rule-form">`,
    migrationBannerHtml,
    '  <div class="lane-editor-head">',
    hasModelSelector
      ? `    <span class="lane-editor-lbl lane-editor-route-main"><span>${esc(t('rolesRuleModel'))}</span>${modelNeedsRepick ? `<span class="lane-migration-badge" data-testid="resp-model-repick-badge">${esc(t('respMigrationNeedRepick'))}</span>` : ''}</span>`
      : `    <span class="lane-editor-lbl lane-editor-route-main"><span class="conc-dot ${routeDotCls}" aria-hidden="true"></span><span>${esc(laneTitle)}</span></span>`,
    `    <button type="button" class="quiet-btn lane-editor-close" data-action="resp-cancel-edit" aria-label="${esc(t('close'))}" data-testid="resp-rule-close">${CROSS_SVG}</button>`,
    '  </div>',
    hasModelSelector ? [
      '  <div class="hub-popover-wrap is-full">',
      `    <button type="button" class="lane-editor-route-pill${modelNeedsRepick ? ' is-migration-attention' : ''}" data-action="toggle-hub-menu" data-menu="edit-route" aria-expanded="${routeMenuOpen}" aria-label="${esc(t('rolesRuleModel'))}">`,
      `      <span class="lane-editor-route-main ellipsis"><span class="conc-dot ${routeDotCls}" aria-hidden="true"></span><span class="ellipsis">${esc(modelLabel)}</span></span>`,
      `      ${CHEV_DOWN_SVG}`,
      '    </button>',
      routeMenuOpen ? renderModelPopover(rule, slots, t, 'edit-rule-route') : '',
      '  </div>',
    ].filter(Boolean).join('\n') : '',
    '  <label class="lane-editor-field">',
    `    <span class="lane-editor-lbl">${esc(t('rolesRuleName'))}</span>`,
    `    <input type="text" name="name" class="ctrl-input" required value="${esc(rule.name)}" placeholder="${esc(t('laneAddPh'))}" data-testid="resp-rule-name">`,
    '  </label>',
    '  <label class="lane-editor-field">',
    `    <span class="lane-editor-lbl">${esc(t('rolesRuleDesc'))}</span>`,
    `    <input type="text" name="match_description" class="ctrl-input" value="${esc(rule.match_description || '')}" placeholder="${esc(t('rolesRuleDescPh'))}" data-testid="resp-rule-desc">`,
    '  </label>',
    '  <label class="lane-editor-field">',
    `    <span class="lane-editor-lbl">${esc(t('rolesRuleNotes'))}</span>`,
    `    <input type="text" name="notes" class="ctrl-input" value="${esc(rule.notes || '')}" placeholder="${esc(t('rolesRuleNotesPh'))}" data-testid="resp-rule-notes">`,
    '  </label>',
    rule.owner === 'subagent' ? [
      '  <div class="lane-editor-field">',
      `    <span class="lane-editor-lbl">${esc(t('rolesRuleEffort'))}</span>`,
      `    <input type="hidden" name="reasoning_effort" value="${esc(rule.reasoning_effort)}">`,
      '    <div class="effort-pill-grid" role="group" data-testid="resp-rule-effort">',
      ...effortChoices.map((ef) => {
        const isUnsup = Boolean(ef) && effortInfo.currentUnsupported && ef === activeEffort;
        return `      <button type="button" class="effort-pill${isUnsup ? ' is-unsupported' : ''}" data-action="edit-rule-effort" data-effort="${esc(ef)}" aria-selected="${activeEffort === ef}"${isUnsup ? ' data-unsupported="true"' : ''}>${esc(fmtEffort(ef, state.lang))}</button>`;
      }),
      '    </div>',
      effortInfo.currentUnsupported ? [
        '    <div class="lane-effort-warn" data-testid="resp-effort-warn">',
        `      <span>${esc(t('respEffortUnsupportedHint', fmtEffort(activeEffort, state.lang), fmtEffort(effortInfo.suggestedEffort, state.lang)))}</span>`,
        `      <button type="button" class="btn-xs" data-action="fix-rule-effort" data-effort="${esc(effortInfo.suggestedEffort)}" data-testid="resp-effort-fix">${esc(t('respEffortFixBtn', fmtEffort(effortInfo.suggestedEffort, state.lang)))}</button>`,
        '    </div>',
      ].join('\n') : '',
      '  </div>',
      '  <label class="lane-editor-field">',
      `    <span class="lane-editor-lbl">${esc(t('rolesRuleExclusiveGroup'))}</span>`,
      `    <input type="text" name="exclusive_group" class="ctrl-input" value="${esc(rule.exclusive_group || '')}" placeholder="${esc(t('rolesRuleExclusiveGroupPh'))}" data-testid="resp-rule-group">`,
      '  </label>',
      '  <div class="lane-editor-field">',
      `    <span class="lane-editor-lbl">${esc(sandboxLbl)}</span>`,
      `    <input type="hidden" name="sandbox" value="${esc(rule.sandbox)}">`,
      '    <div class="effort-pill-grid" role="group" data-testid="resp-rule-sandbox">',
      ...SANDBOX_MODES.map((sb) => (
        `      <button type="button" class="effort-pill${sb === 'danger-full-access' ? ' is-danger-opt' : ''}" data-action="edit-rule-sandbox" data-sandbox="${esc(sb)}" aria-selected="${rule.sandbox === sb}">${esc(fmtSandbox(sb, state.lang))}</button>`
      )),
      '    </div>',
      '  </div>',
    ].filter(Boolean).join('\n') : '',
    '  <div class="lane-editor-acts">',
    `    ${wrappedEditorDelete}`,
    '    <div class="lane-editor-acts-r">',
    `      <button type="button" class="quiet-btn" data-action="resp-cancel-edit" data-testid="resp-rule-cancel">${esc(t('close'))}</button>`,
    `      <button type="submit" class="btn-xs btn-primary" data-testid="resp-rule-save"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesSaveRule'))}</button>`,
    '    </div>',
    '  </div>',
    '</form>',
  ].filter(Boolean).join('\n');
}

function renderPopoverGroupWithOverflow(
  items: TreeSlotOption[],
  renderItem: (s: TreeSlotOption) => string,
  moreLabel: string,
  topLimit = 5,
): string {
  if (items.length <= topLimit) {
    return items.map(renderItem).join('\n');
  }
  const head = items.slice(0, topLimit).map(renderItem).join('\n');
  const tail = items.slice(topLimit).map(renderItem).join('\n');
  return [
    head,
    '<details class="hub-menu-more">',
    `  <summary class="hub-menu-more-sum">${esc(moreLabel)} (${items.length - topLimit})</summary>`,
    tail,
    '</details>',
  ].join('\n');
}

/** Overflow collapse limit for the Codex model list inside the route popover. */
const CODEX_MENU_VISIBLE = 6;

function renderModelPopover(
  rule: ResponsibilityRule,
  slots: { codexModels: TreeSlotOption[]; dshPoolModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  t: Translator,
  pickAction = 'edit-rule-route',
): string {
  if (rule.owner !== 'subagent') {
    return '';
  }
  const cur = encodeRouteTarget(rule);
  const item = (target: string, label: string, selectedOverride = false) => (
    `<button type="button" class="hub-menu-item${selectedOverride || cur === target ? ' is-selected' : ''}" data-action="${esc(pickAction)}" data-rule-id="${esc(rule.id)}" data-target="${esc(target)}"><span class="ellipsis">${esc(label)}</span></button>`
  );

  const codexDefaultLabel = `${t('laneCodexTitle')} · ${t('laneDefaultModel')}`;
  const dshDefaultLabel = `${t('laneDshTitle')} · ${t('laneDefaultModel')}`;
  const autoLabel = `${t('laneAutoTitle')} (${t('laneAutoModelShort')})`;

  // 2. DSH model pools — one row per pool, alias left, `×N` badge right.
  const poolItems = slots.dshPoolModels || [];
  const poolGroupHtml = poolItems.length > 0
    ? [
      `<div class="hub-menu-group" data-testid="dsh-pool-menu-group">${esc(t('dshPoolMenuGroup'))}</div>`,
      ...poolItems.map((s) => {
        const count = typeof s.poolMemberCount === 'number' ? s.poolMemberCount : 0;
        const badge = count > 1 ? `<span class="hub-menu-pool-badge num">×${count}</span>` : '';
        const members = (s.poolMembers || []).join(' · ');
        const tip = members ? `${s.model}\n${members}` : s.model;
        return `<button type="button" class="hub-menu-item is-pool${cur === s.target ? ' is-selected' : ''}" data-action="${esc(pickAction)}" data-rule-id="${esc(rule.id)}" data-target="${esc(s.target)}" data-testid="dsh-pool-menu-item-${esc(s.model)}" title="${esc(tip)}"><span class="ellipsis">${esc(s.model)}</span>${badge}</button>`;
      }),
    ].join('\n')
    : '';

  // 3. One provider group per enabled DSH provider (always headed, even when single).
  const byProvider = new Map<string, TreeSlotOption[]>();
  for (const s of slots.dshModels) {
    if (s.isPool) continue;
    const key = s.gatewayId || s.gatewayName;
    const arr = byProvider.get(key) || [];
    arr.push(s);
    byProvider.set(key, arr);
  }
  // A saved rule that pins a model without a gateway highlights its unique provider slot.
  const singleModelSlotTarget = rule.backend === 'dsh' && !rule.gateway_id && rule.model
    ? (() => {
        const matched = slots.dshModels.filter((x) => !x.isPool && x.model === rule.model);
        return matched.length === 1 ? matched[0].target : '';
      })()
    : '';
  const providerGroupsHtml = [...byProvider.entries()].map(([gwKey, list]) => {
    const gwName = list[0]?.gatewayName || gwKey;
    return [
      `<div class="hub-menu-group" data-testid="dsh-provider-menu-group-${esc(gwKey)}">${esc(gwName)}</div>`,
      ...list.map((s) => item(s.target, s.model, Boolean(singleModelSlotTarget && s.target === singleModelSlotTarget))),
    ].join('\n');
  }).join('\n');

  // 4. Generic routing fallbacks.
  const routingGroupHtml = [
    `<div class="hub-menu-group">${esc(t('dshRoutingMenuGroup'))}</div>`,
    item('subagent|dsh||', dshDefaultLabel),
    item('subagent|auto||', autoLabel),
  ].join('\n');

  return [
    `<div class="hub-popover-menu is-model-menu" data-testid="move-menu-${esc(rule.id)}">`,
    // 1. Codex
    `<div class="hub-menu-group">${esc(t('laneCodexTitle'))}</div>`,
    item('subagent|codex||', codexDefaultLabel),
    renderPopoverGroupWithOverflow(
      slots.codexModels,
      (s) => item(s.target, s.label),
      t('laneMoreModels'),
      CODEX_MENU_VISIBLE,
    ),
    poolGroupHtml,
    providerGroupsHtml,
    routingGroupHtml,
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderQuickForm(targetStr: string, t: Translator): string {
  return [
    `<form id="lane-quick-form" class="lane-quick-form" data-target="${esc(targetStr)}">`,
    `  <input id="lane-quick-input" type="text" class="ctrl-input lane-quick-input" required placeholder="${esc(t('laneAddPh'))}" data-testid="lane-quick-input">`,
    `  <button type="submit" class="btn-xs btn-primary lane-quick-submit" data-testid="lane-quick-submit">${esc(t('laneQuickAddConfirm'))}</button>`,
    `  <button type="button" class="quiet-btn lane-quick-cancel" data-action="lane-quick-cancel" aria-label="${esc(t('close'))}">${CROSS_SVG}</button>`,
    '</form>',
  ].join('\n');
}

interface LaneGuardInfo {
  agyTotal: number;
  enabledAgyCount: number;
}

function getAgyRuleGuards(rule: ResponsibilityRule, guards: LaneGuardInfo): {
  canDelete: boolean;
  canDisable: boolean;
  canDrag: boolean;
} {
  if (rule.owner !== 'antigravity') {
    return { canDelete: true, canDisable: true, canDrag: true };
  }
  const isLastEnabled = rule.enabled && guards.enabledAgyCount <= 1;
  const isSole = guards.agyTotal <= 1;
  return {
    canDelete: !(isLastEnabled || isSole),
    canDisable: !isLastEnabled,
    canDrag: !(isLastEnabled || isSole),
  };
}

function formatGroupLabel(group: string, t: Translator): string {
  if (group === 'hard' || group === 'fb-hard') return t('respGroupHard');
  if (group === 'review' || group === 'fb-review') return t('respGroupReview');
  if (group === 'style') return t('respGroupStyle');
  if (group === 'ui-review') return t('respGroupUiReview');
  if (group === 'visual' || group === 'fb-visual') return t('respGroupVisual');
  return group;
}

function routeDotClass(rule: ResponsibilityRule): string {
  if (rule.owner === 'antigravity') return 'is-agy';
  if (rule.backend === 'codex') return 'is-codex';
  if (rule.backend === 'dsh') return 'is-dsh';
  return 'is-auto';
}

function backendShortLabel(backend: string, t: Translator): string {
  if (backend === 'codex') return t('laneCodexTitle');
  if (backend === 'dsh') return t('laneDshTitle');
  return t('laneAutoTitle');
}

function formatSubagentRouteDetail(
  rule: ResponsibilityRule,
  state: AppState,
  t: Translator,
  opts: { includeBackend?: boolean; includeDefaultModel?: boolean; showReadOnly?: boolean } = {},
): string {
  if (rule.owner !== 'subagent') return t('rolesOwnerAgy');
  const parts: string[] = [];
  if (opts.includeBackend) parts.push(backendShortLabel(rule.backend, t));
  if (rule.model) {
    if (rule.backend === 'dsh' && isDshPoolRule(rule)) {
      parts.push(rule.model);
    } else if (rule.backend === 'dsh' && rule.gateway_id && state.gateways.filter((g) => g.protocol !== 'native-oauth' && g.enabled).length > 1) {
      const gwName = state.gateways.find((g) => g.id === rule.gateway_id)?.name || rule.gateway_id;
      parts.push(`${gwName} · ${rule.model}`);
    } else {
      parts.push(rule.model);
    }
  } else if (opts.includeDefaultModel) {
    parts.push(t('laneDefaultModel'));
  }
  if (rule.reasoning_effort) parts.push(fmtEffort(rule.reasoning_effort, state.lang));
  if (opts.showReadOnly && rule.sandbox === 'read-only') parts.push(t('respReadOnlyTag'));
  else if (rule.sandbox === 'danger-full-access') parts.push(t('laneFullAccessShort'));
  return parts.join(' · ');
}

function formatChainBadgeHtml(
  rule: ResponsibilityRule,
  chain: RuleChainState | undefined,
  t: Translator,
): string {
  if (!chain) return '';
  if (chain.state === 'paused') {
    const pauseLbl = chain.unavailableReason === 'quota' ? t('respStateQuotaPaused') : t('respStateEngineOff');
    return `<span class="lane-status-pill is-paused" data-testid="resp-paused-${esc(rule.id)}">${esc(pauseLbl)}</span>`;
  }
  if (chain.state === 'dormant') {
    return `<span class="lane-status-pill is-dormant" data-testid="resp-dormant-${esc(rule.id)}">${esc(t('respStateDormant'))}</span>`;
  }
  if (chain.state === 'priority' && chain.reroutedTo) {
    const eng = chain.reroutedTo === 'codex' ? t('laneCodexTitle') : t('laneDshTitle');
    return `<span class="lane-status-pill is-priority" data-testid="resp-priority-${esc(rule.id)}">⚡ ${esc(t('respPriorityHit', eng))}</span>`;
  }
  if (chain.state === 'rerouted' && chain.reroutedTo) {
    const eng = chain.reroutedTo === 'codex' ? t('laneCodexTitle') : t('laneDshTitle');
    return `<span class="lane-status-pill is-rerouted" data-testid="resp-rerouted-${esc(rule.id)}">↪ ${esc(t('respReroutedAuto', eng))}</span>`;
  }
  if (chain.state === 'promoted') {
    return `<span class="lane-status-pill is-promoted" data-testid="resp-promoted-${esc(rule.id)}">${SWAP_SVG}<span>${esc(t('respRankPromoted'))}</span></span>`;
  }
  return '';
}

function renderRoleCheckHtml(opts: {
  action: 'resp-toggle-rule' | 'resp-toggle-group';
  checked: boolean;
  disabled: boolean;
  ariaLabel: string;
  ruleId?: string;
  groupId?: string;
}): string {
  const idAttr = opts.ruleId
    ? `data-rule-id="${esc(opts.ruleId)}"`
    : opts.groupId
      ? `data-group-id="${esc(opts.groupId)}"`
      : '';
  return `<button type="button" class="role-check" role="checkbox" aria-checked="${opts.checked}" data-action="${opts.action}" ${idAttr}${opts.disabled ? ' disabled' : ''} aria-label="${esc(opts.ariaLabel)}">${opts.checked ? CHECK_SVG : ''}</button>`;
}

function renderRoleSwitchHtml(opts: {
  action: 'resp-toggle-rule' | 'resp-toggle-group';
  checked: boolean;
  disabled: boolean;
  ariaLabel: string;
  ruleId?: string;
  groupId?: string;
  isSub?: boolean;
}): string {
  const idAttr = opts.ruleId
    ? `data-rule-id="${esc(opts.ruleId)}"`
    : opts.groupId
      ? `data-group-id="${esc(opts.groupId)}"`
      : '';
  return `<button type="button" class="role-switch${opts.isSub ? ' is-sub' : ''}" role="switch" aria-checked="${opts.checked}" data-action="${opts.action}" ${idAttr}${opts.disabled ? ' disabled' : ''} aria-label="${esc(opts.ariaLabel)}"><span class="switch-track" aria-hidden="true"></span></button>`;
}

function renderRoleUnitEditor(
  draft: RoleEditDraft,
  slots: { codexModels: TreeSlotOption[]; dshPoolModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  state: AppState,
  t: Translator,
  canDelete = true,
): string {
  const titleText = draft.isNew ? t('roleEditorNewTitle') : t('roleEditorTitle');
  const deleteBtn = !draft.isNew
    ? `<button type="button" class="quiet-btn danger-text" data-action="resp-delete-unit" data-unit-key="${esc(draft.unitKey)}" data-testid="resp-role-delete"${!canDelete ? ` aria-label="${esc(t('laneAgyKeepOne'))}"` : ''}${state.respSaving || !canDelete ? ' disabled' : ''}>${esc(t('roleEditorDeleteBtn'))}</button>`
    : '';
  const wrappedDelete = !draft.isNew && !canDelete
    ? `<span class="hub-tip-wrap is-tip-l" data-tip="${esc(t('laneAgyKeepOne'))}">${deleteBtn}</span>`
    : deleteBtn;

  const executorsHtml = draft.owner === 'subagent'
    ? [
        '<div class="role-exec-sec">',
        '  <div class="role-exec-head">',
        `    <span class="role-exec-title"><span>${esc(t('roleEditorChainLbl'))}</span>${draft.executors.length > 1 ? `<span class="role-exec-hint">· ${esc(t('roleEditorChainFallbackHint'))}</span>` : ''}</span>`,
        `    <button type="button" class="quiet-btn lane-add-btn" data-action="role-exec-add" data-testid="role-exec-add"${state.respSaving ? ' disabled' : ''}>${esc(t('roleEditorAddExecBtn'))}</button>`,
        '  </div>',
        '  <div class="role-exec-list">',
        ...draft.executors.map((ex, idx) => {
          const fakeRule: ResponsibilityRule = {
            id: ex.id,
            name: draft.name,
            enabled: ex.enabled,
            priority: idx + 1,
            match_description: draft.match_description,
            path_globs: draft.path_globs,
            owner: 'subagent',
            backend: ex.backend,
            gateway_id: ex.gateway_id,
            model: ex.model,
            sandbox: draft.sandbox,
            reasoning_effort: ex.reasoning_effort,
            strict_guard: false,
            notes: draft.notes,
          };
          const menuKey = `role-exec-route:${ex.id}`;
          const menuOpen = state.openHubMenu === menuKey;
          const engLabel = backendShortLabel(ex.backend, t);
          const modelLabel = ex.backend === 'auto'
            ? t('laneAutoModelShort')
            : (formatEditorModelLabel(fakeRule, state, t) || t('laneDefaultModel'));
          const effortInfo = collectRuleEffortChoices(fakeRule, state);
          const activeEffort = String(ex.reasoning_effort || '').trim().toLowerCase();
          const canReorder = draft.executors.length > 1 && !state.respSaving;
          const delExecBtn = draft.executors.length > 1
            ? `<button type="button" class="row-del-btn" data-action="role-exec-remove" data-exec-id="${esc(ex.id)}" aria-label="${esc(t('rolesDeleteRule'))}" title="${esc(t('rolesDeleteRule'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`
            : '';
          return [
            `<div class="role-exec-row${draft.executors.length <= 1 ? ' is-single-exec' : ''}" draggable="${canReorder ? 'true' : 'false'}" data-drag-exec-id="${esc(ex.id)}" data-testid="role-exec-row-${esc(ex.id)}">`,
            `  <span class="lane-grip is-sub${canReorder ? '' : ' is-locked'}" aria-hidden="true">${GRIP_SVG}</span>`,
            `  <span class="role-exec-rank num">${idx + 1}</span>`,
            '  <div class="hub-popover-wrap is-full">',
            `    <button type="button" class="role-exec-model-btn" data-action="toggle-hub-menu" data-menu="${esc(menuKey)}" aria-expanded="${menuOpen}"${state.respSaving ? ' disabled' : ''}>`,
            `      <span class="lane-editor-route-main ellipsis"><span class="conc-dot ${routeDotClass(fakeRule)}" aria-hidden="true"></span><span>${esc(engLabel)}</span><span class="role-exec-sep" aria-hidden="true">·</span><span class="role-exec-model-txt ellipsis">${esc(modelLabel)}</span></span>`,
            `      ${CHEV_DOWN_SVG}`,
            '    </button>',
            menuOpen ? renderModelPopover(fakeRule, slots, t, 'role-exec-route') : '',
            '  </div>',
            `  <select class="ctrl-select role-exec-effort" data-action="role-exec-effort" data-exec-id="${esc(ex.id)}" aria-label="${esc(t('rolesRuleEffort'))}"${state.respSaving ? ' disabled' : ''}>`,
            ...effortInfo.choices.map((ef) => (
              `<option value="${esc(ef)}"${activeEffort === ef ? ' selected' : ''}>${esc(fmtEffort(ef, state.lang))}</option>`
            )),
            '  </select>',
            delExecBtn ? `  ${delExecBtn}` : '',
            '</div>',
          ].filter(Boolean).join('\n');
        }),
        '  </div>',
        '</div>',
      ].join('\n')
    : [
        '<div class="role-exec-sec">',
        `  <span class="role-exec-agy"><span class="conc-dot is-agy" aria-hidden="true"></span><span>${esc(t('rolesOwnerAgy'))}</span></span>`,
        '</div>',
      ].join('\n');

  return [
    '<form id="resp-role-form" class="role-editor" data-testid="resp-role-form">',
    '  <div class="lane-editor-head">',
    `    <span class="role-editor-title">${esc(titleText)}</span>`,
    `    <button type="button" class="quiet-btn lane-editor-close" data-action="resp-cancel-edit" aria-label="${esc(t('close'))}" data-testid="resp-role-close">${CROSS_SVG}</button>`,
    '  </div>',
    '  <label class="lane-editor-field">',
    `    <span class="lane-editor-lbl">${esc(t('roleEditorNameLbl'))}</span>`,
    `    <input type="text" name="name" class="ctrl-input" required value="${esc(draft.name)}" placeholder="${esc(t('laneAddPh'))}" data-testid="resp-role-name">`,
    '  </label>',
    '  <label class="lane-editor-field">',
    `    <span class="lane-editor-lbl">${esc(t('rolesRuleDesc'))}</span>`,
    `    <input type="text" name="match_description" class="ctrl-input" value="${esc(draft.match_description)}" placeholder="${esc(t('rolesRuleDescPh'))}" data-testid="resp-role-desc">`,
    '  </label>',
    '  <label class="lane-editor-field">',
    `    <span class="lane-editor-lbl">${esc(t('rolesRuleNotes'))}</span>`,
    `    <input type="text" name="notes" class="ctrl-input" value="${esc(draft.notes)}" placeholder="${esc(t('rolesRuleNotesPh'))}" data-testid="resp-role-notes">`,
    '  </label>',
    draft.owner === 'subagent' ? [
      '  <div class="role-sandbox-row">',
      `    <span class="lane-editor-lbl">${esc(t('roleEditorSandboxLbl'))}</span>`,
      '    <div class="effort-pill-grid" role="group" data-testid="resp-role-sandbox">',
      ...SANDBOX_MODES.map((sb) => (
        `      <button type="button" class="effort-pill${sb === 'danger-full-access' ? ' is-danger-opt' : ''}" data-action="role-edit-sandbox" data-sandbox="${esc(sb)}" aria-selected="${draft.sandbox === sb}"${state.respSaving ? ' disabled' : ''}>${esc(fmtSandbox(sb, state.lang))}</button>`
      )),
      '    </div>',
      '  </div>',
      '  <div class="role-sandbox-row">',
      `    <span class="lane-editor-lbl">${esc(t('roleBrowserLbl'))}${draft.sandbox === 'read-only' ? ` <span class="dim">(${esc(t('roleReadOnlyBrowserHint'))})</span>` : ''}</span>`,
      '    <div class="effort-pill-grid" role="group" data-testid="resp-role-browser">',
      ...([
        { val: 'inherit', label: t('roleOverrideInherit'), selected: draft.browser === undefined },
        { val: 'on', label: t('roleOverrideOn'), selected: draft.browser === true },
        { val: 'off', label: t('roleOverrideOff'), selected: draft.browser === false },
      ]).map((opt) => (
        `      <button type="button" class="effort-pill" data-action="role-edit-browser" data-val="${opt.val}" aria-selected="${opt.selected}"${state.respSaving ? ' disabled' : ''}>${esc(opt.label)}</button>`
      )),
      '    </div>',
      '  </div>',
      '  <div class="role-sandbox-row">',
      `    <span class="lane-editor-lbl">${esc(t('roleSubagentLbl'))}</span>`,
      '    <div class="effort-pill-grid" role="group" data-testid="resp-role-subagent">',
      ...([
        { val: 'inherit', label: t('roleOverrideInherit'), selected: draft.subagent === undefined },
        { val: 'on', label: t('roleOverrideOn'), selected: draft.subagent === true },
        { val: 'off', label: t('roleOverrideOff'), selected: draft.subagent === false },
      ]).map((opt) => (
        `      <button type="button" class="effort-pill" data-action="role-edit-subagent" data-val="${opt.val}" aria-selected="${opt.selected}"${state.respSaving ? ' disabled' : ''}>${esc(opt.label)}</button>`
      )),
      '    </div>',
      '  </div>',
    ].join('\n') : '',
    executorsHtml,
    '  <div class="lane-editor-acts">',
    `    <span>${wrappedDelete}</span>`,
    '    <div class="lane-editor-acts-r">',
    `      <button type="button" class="quiet-btn" data-action="resp-cancel-edit" data-testid="resp-role-cancel">${esc(t('close'))}</button>`,
    `      <button type="submit" class="btn-xs btn-primary" data-testid="resp-role-save"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesSaveRule'))}</button>`,
    '    </div>',
    '  </div>',
    '</form>',
  ].filter(Boolean).join('\n');
}

function renderRoleUnitGroupSubRow(
  rule: ResponsibilityRule,
  _slots: { codexModels: TreeSlotOption[]; dshPoolModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  state: AppState,
  t: Translator,
  chainStates: Map<string, RuleChainState>,
  opts: { groupId: string; groupIndex: number; groupLen: number; showRowReadOnly: boolean; hideDormantBadge?: boolean },
): string {
  const chain = chainStates.get(rule.id);
  const chainBadgeHtml = opts.hideDormantBadge && chain?.state === 'dormant' ? '' : formatChainBadgeHtml(rule, chain, t);
  const modelText = formatSubagentRouteDetail(rule, state, t, {
    includeDefaultModel: true,
    showReadOnly: opts.showRowReadOnly,
  });
  const poolBadgeHtml = formatPoolBadgeHtml(rule, state, t);

  const rankNum = chain?.rank || (opts.groupIndex + 1);
  const engLabel = backendShortLabel(rule.backend, t);
  const isLit = rule.enabled && (chain?.state === 'active' || chain?.state === 'priority' || chain?.state === 'promoted');
  const rankCell = rule.enabled
    ? `<span class="role-rank-num${isLit ? ' is-active' : ''}" data-testid="resp-rank-${esc(rule.id)}">${rankNum}</span>`
    : '<span class="role-rank-num is-off">-</span>';

  const rowCls = [
    'role-sub-row',
    !rule.enabled ? 'is-disabled' : '',
    isLit ? 'is-lit' : '',
    chain?.state === 'paused' ? 'is-unavailable' : '',
    chain?.state === 'standby' ? 'is-standby' : '',
    chain?.state === 'priority' ? 'is-priority-hit' : '',
    chain?.state === 'dormant' ? 'is-dormant' : '',
  ].filter(Boolean).join(' ');

  const delBtn = `<button type="button" class="row-del-btn lane-del-btn" data-action="resp-delete-rule" data-rule-id="${esc(rule.id)}" aria-label="${esc(t('rolesDeleteRule'))}" title="${esc(t('rolesDeleteRule'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`;

  const switchHtml = renderRoleSwitchHtml({
    action: 'resp-toggle-rule',
    checked: rule.enabled,
    disabled: state.respSaving,
    ariaLabel: t('rolesRuleEnabled'),
    ruleId: rule.id,
    isSub: true,
  });

  return [
    `<div class="${rowCls}" draggable="${!state.respSaving ? 'true' : 'false'}" data-drag-rule-id="${esc(rule.id)}" data-drag-group="${esc(opts.groupId)}" data-testid="resp-rule-${esc(rule.id)}">`,
    `  <span class="lane-grip is-sub" aria-hidden="true">${GRIP_SVG}</span>`,
    `  ${rankCell}`,
    `  <div class="role-sub-info">`,
    `    <span class="role-eng-cell"><span class="conc-dot ${routeDotClass(rule)}" aria-hidden="true"></span><span class="ellipsis">${esc(engLabel)}</span></span>`,
    `    <span class="role-model-cell ellipsis">${esc(modelText)}</span>`,
    poolBadgeHtml ? `    ${poolBadgeHtml}` : '',
    '  </div>',
    '  <div class="role-sub-trail">',
    chainBadgeHtml ? `    ${chainBadgeHtml}` : '',
    `    <div class="role-hover-acts">${delBtn}</div>`,
    `    ${switchHtml}`,
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderSingleRoleUnit(
  rule: ResponsibilityRule,
  slots: { codexModels: TreeSlotOption[]; dshPoolModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  state: AppState,
  t: Translator,
  guards: LaneGuardInfo,
  chainStates: Map<string, RuleChainState>,
): string {
  const { canDelete, canDisable, canDrag } = getAgyRuleGuards(rule, guards);
  const unitKey = `rule:${rule.id}`;
  const isEditingRole = state.respEditingRole && !state.respEditingRole.isNew && state.respEditingRole.unitKey === unitKey;
  if (isEditingRole && state.respEditingRole) {
    return `<div class="role-unit is-single is-editing" data-drag-unit="${esc(unitKey)}" data-testid="resp-rule-${esc(rule.id)}">${renderRoleUnitEditor(state.respEditingRole, slots, state, t, canDelete)}</div>`;
  }
  const isEditing = state.respEditingRule && !state.respIsNewRule && state.respEditingRule.id === rule.id;
  if (isEditing && state.respEditingRule) {
    return `<div class="role-unit is-single is-editing" data-drag-unit="${esc(unitKey)}" data-testid="resp-rule-${esc(rule.id)}">${renderRuleEditor(state.respEditingRule, slots, state, t, canDelete)}</div>`;
  }

  const chain = chainStates.get(rule.id);
  const chainBadgeHtml = formatChainBadgeHtml(rule, chain, t);
  const toggleEl = renderRoleCheckHtml({
    action: 'resp-toggle-rule',
    checked: rule.enabled,
    disabled: state.respSaving || !canDisable,
    ariaLabel: t('rolesRuleEnabled'),
    ruleId: rule.id,
  });
  const wrappedToggle = !canDisable
    ? `<span class="hub-tip-wrap is-tip-l" data-tip="${esc(t('laneAgyKeepOne'))}">${toggleEl}</span>`
    : toggleEl;

  const routeText = formatSubagentRouteDetail(rule, state, t, {
    includeBackend: true,
    includeDefaultModel: true,
  });
  const poolBadgeHtml = formatPoolBadgeHtml(rule, state, t);
  const isReadOnly = rule.owner === 'subagent' && rule.sandbox === 'read-only';
  const makeGroupBtn = rule.owner === 'subagent'
    ? `<button type="button" class="quiet-btn role-add-sub-btn" data-action="resp-make-group" data-rule-id="${esc(rule.id)}" data-testid="resp-make-group-${esc(rule.id)}" aria-label="${esc(t('respMakeGroupBtn'))}" title="${esc(t('respMakeGroupBtn'))}"${state.respSaving ? ' disabled' : ''}>+</button>`
    : '';
  const delBtn = canDelete
    ? `<button type="button" class="row-del-btn lane-del-btn" data-action="resp-delete-rule" data-rule-id="${esc(rule.id)}" aria-label="${esc(t('rolesDeleteRule'))}" title="${esc(t('rolesDeleteRule'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`
    : '';

  const unitCls = [
    'role-unit is-single',
    !rule.enabled ? 'is-disabled' : '',
    chain?.state === 'paused' ? 'is-unavailable' : '',
    chain?.state === 'dormant' ? 'is-dormant' : '',
  ].filter(Boolean).join(' ');

  return [
    `<div class="${unitCls}" draggable="${canDrag && !state.respSaving ? 'true' : 'false'}" data-drag-unit="${esc(unitKey)}" data-testid="resp-rule-${esc(rule.id)}">`,
    '  <div class="role-unit-head">',
    `    <span class="lane-grip${canDrag ? '' : ' is-locked'}" aria-hidden="true">${GRIP_SVG}</span>`,
    `    ${wrappedToggle}`,
    `    <button type="button" class="role-main-btn" data-action="resp-edit-unit" data-unit-key="${esc(unitKey)}"${state.respSaving ? ' disabled' : ''}>`,
    `      <span class="role-name-wrap"><span class="lane-item-name ellipsis">${esc(rule.name)}</span>${isReadOnly ? `<span class="role-ro-tag">${esc(t('respReadOnlyTag'))}</span>` : ''}</span>`,
    `      <span class="role-single-trail">${chainBadgeHtml}<span class="role-route-summary"><span class="conc-dot ${routeDotClass(rule)}" aria-hidden="true"></span><span class="ellipsis">${esc(routeText)}</span></span>${poolBadgeHtml}</span>`,
    '    </button>',
    (makeGroupBtn || delBtn) ? `    <div class="role-hover-acts">${makeGroupBtn}${delBtn}</div>` : '',
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}

/** Max characters accepted by the custom execution-baseline textarea. */
export const BASELINE_MAX_CHARS = 2000;

export const DEFAULT_WEB_BASELINE_PRESETS: Record<'lean' | 'risk_tested', Record<Lang, string>> = {
  lean: {
    zh: '按任务性质路由并保持最小改动，不擅自重构或增加抽象层；按风险做针对性验证，不弱化已有断言，无关历史失败只报告不越界修改；子代理仅运行分配范围内的局部检查，合流、全量验证与实机验收由主控完成；两轮受阻或返工后暂停并汇报根因与选项。',
    en: 'Route by task nature with minimal edits and no unsolicited refactors; verify by risk without relaxing assertions and report unrelated failures without out-of-scope edits; subagents run only assigned local checks while the main assistant handles integration, full fast suites, and live smoke; pause after 2 blocked or rework rounds to report root cause and options.',
  },
  risk_tested: {
    zh: '按任务性质路由并保持最小改动，不擅自重构或增加抽象层；按风险写测试：纯 UI/配置/文档免单测（以类型检查、构建和实机冒烟收口），非显而易见 Bug 或核心状态/并发改动补 1 条最小 Red→Green 行为用例，避免过度 mock、测内部细节或弱化断言；按「typecheck/lint → 受影响测试 → build」快失败执行并保持精简输出；子代理内循环只跑局部检查，合流或改共享核心后由主控跑一次全量快测，非明确要求不跑慢 E2E 或付费 API 测试；无关历史失败只报不改；两轮受阻或返工后暂停并汇报根因与选项。',
    en: 'Route by task nature with minimal edits and no unsolicited refactors; write risk-targeted tests only: skip unit tests for pure UI/config/docs (close with typecheck, build, and live smoke), and add 1 minimal Red->Green behavior test for non-obvious bugs or core/state/concurrency changes without over-mocking, testing internals, or relaxing assertions; fail fast via typecheck/lint -> affected tests -> build with concise output; subagents run only assigned local checks while the main assistant runs one full fast suite after integration or shared-core changes (avoid slow E2E or live paid API tests unless requested); report unrelated failures without out-of-scope edits; pause after 2 blocked or rework rounds to report root cause and options.',
  },
};

export function resolveBaselinePresetText(
  preset: 'lean' | 'risk_tested',
  state: Pick<AppState, 'respBaselinePresets' | 'lang'>,
): string {
  const map = state.respBaselinePresets || DEFAULT_WEB_BASELINE_PRESETS;
  return map[preset]?.[state.lang] || DEFAULT_WEB_BASELINE_PRESETS[preset][state.lang];
}

function estimateClientTokens(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  let cjk = 0;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const other = len - cjk;
  return Math.ceil(cjk / 1.5) + Math.ceil(other / 3.8);
}

function renderPromptPreviewPanel(
  state: AppState,
  isDifferentFromGlobal: boolean,
  t: Translator,
): string {
  if (!state.respPreviewOpen) return '';
  const previewText = state.respPreview || '';
  const copied = state.copiedKey === 'resp-preview';
  const langLabel = state.lang === 'zh' ? '中文' : 'EN';
  const charCount = previewText.length;
  const tokenEst = estimateClientTokens(previewText);
  return [
    '<div class="resp-preview-panel" data-testid="resp-preview-panel">',
    '  <div class="resp-preview-head">',
    '    <div class="resp-preview-meta">',
    `      <span class="resp-preview-title">${esc(t('respPreviewTitle'))}</span>`,
    `      <span class="pill-mini">${esc(langLabel)}</span>`,
    `      <span class="dim num">${esc(t('respPreviewChars', charCount))} · ${esc(t('respPreviewTokens', tokenEst))}</span>`,
    isDifferentFromGlobal ? `      <span class="resp-status-badge is-pending">${esc(t('respPreviewDraftHint'))}</span>` : '',
    '    </div>',
    '    <div class="resp-preview-acts">',
    `      <button type="button" class="quiet-btn" data-action="resp-copy-preview" data-testid="resp-preview-copy"${previewText ? '' : ' disabled'}>${esc(copied ? t('respPreviewCopied') : t('respPreviewCopy'))}</button>`,
    `      <button type="button" class="quiet-btn lane-editor-close" data-action="resp-toggle-preview" aria-label="${esc(t('close'))}" data-testid="resp-preview-close">${CROSS_SVG}</button>`,
    '    </div>',
    '  </div>',
    `  <pre class="resp-preview-code" data-testid="resp-preview-code">${esc(previewText || t('respPreviewEmpty'))}</pre>`,
    '</div>',
  ].filter(Boolean).join('\n');
}

function renderExecutionBaselineBox(
  cfg: ResponsibilityConfig,
  state: AppState,
  t: Translator,
): string {
  const baseline: ExecutionBaselineConfig = cfg.execution_baseline || { enabled: true, preset: 'lean' };
  const enabled = baseline.enabled !== false;
  const preset: ExecutionBaselinePreset = baseline.preset === 'risk_tested' || baseline.preset === 'custom'
    ? baseline.preset
    : 'lean';
  const presets: Array<{ id: ExecutionBaselinePreset; label: string }> = [
    { id: 'lean', label: t('respBaselineLean') },
    { id: 'risk_tested', label: t('respBaselineRiskTested') },
    { id: 'custom', label: t('respBaselineCustom') },
  ];
  const disabledAttr = state.respSaving ? ' disabled' : '';

  let bodyHtml = '';
  if (!enabled) {
    bodyHtml = `  <p class="usage-priority-desc">${esc(t('respBaselineDisabledHint'))}</p>`;
  } else {
    const segBtns = presets.map((opt) => (
      `<button type="button" class="seg-btn" data-action="resp-baseline-preset" data-preset="${opt.id}" data-testid="resp-baseline-${opt.id}" aria-selected="${preset === opt.id}"${disabledAttr}>${esc(opt.label)}</button>`
    )).join('');

    let detailHtml = '';
    if (preset === 'custom') {
      const draftVal = state.respBaselineDraft !== undefined
        ? state.respBaselineDraft
        : (baseline.custom_text || resolveBaselinePresetText('lean', state));
      detailHtml = [
        `  <textarea id="resp-baseline-textarea" class="lane-editor-textarea resp-baseline-textarea" rows="4" maxlength="${BASELINE_MAX_CHARS}" placeholder="${esc(t('respBaselineCustomPh'))}" data-testid="resp-baseline-textarea"${disabledAttr}>${esc(draftVal)}</textarea>`,
        '  <div class="resp-baseline-acts">',
        `    <span id="resp-baseline-count" class="resp-baseline-count num" data-testid="resp-baseline-count">${draftVal.length} / ${BASELINE_MAX_CHARS}</span>`,
        `    <button type="button" class="quiet-btn" data-action="resp-baseline-reset" data-testid="resp-baseline-reset"${disabledAttr}>${esc(t('respBaselineReset'))}</button>`,
        `    <button type="button" class="btn-xs btn-primary" data-action="resp-baseline-save" data-testid="resp-baseline-save"${disabledAttr}>${esc(t('respBaselineSave'))}</button>`,
        '  </div>',
      ].join('\n');
    } else {
      const previewTxt = resolveBaselinePresetText(preset, state);
      detailHtml = [
        `  <p class="resp-baseline-preview" data-testid="resp-baseline-text">${esc(previewTxt)}</p>`,
        '  <div class="resp-baseline-acts">',
        `    <button type="button" class="quiet-btn" data-action="resp-baseline-customize" data-testid="resp-baseline-customize"${disabledAttr}>${esc(t('respBaselineCustomize'))}</button>`,
        '  </div>',
      ].join('\n');
    }

    bodyHtml = [
      `  <div class="seg seg-3" role="group">${segBtns}</div>`,
      detailHtml,
    ].join('\n');
  }

  return [
    '<div class="usage-priority-box resp-baseline-box" data-testid="resp-baseline-box">',
    '  <div class="usage-priority-head">',
    `    <span class="usage-priority-lbl">${esc(t('respBaselineTitle'))}</span>`,
    `    <button type="button" class="wake-toggle" role="switch" aria-checked="${enabled}" aria-label="${esc(t('respBaselineEnableAria'))}" data-action="resp-baseline-toggle" data-testid="resp-baseline-toggle"${disabledAttr}>`,
    '      <span class="switch-track" aria-hidden="true"></span>',
    '    </button>',
    '  </div>',
    bodyHtml,
    '</div>',
  ].join('\n');
}

function formatPriorityShort(priority: UsagePriority, t: Translator): string {
  if (priority === 'antigravity') return t('usagePriorityAgy');
  if (priority === 'codex') return t('usagePriorityCodex');
  if (priority === 'dsh') return t('usagePriorityDsh');
  return t('usagePriorityMatrix');
}

function resolveSchemeLabelByKey(key: string, cfg: ResponsibilityConfig, t: Translator): string {
  if (key.startsWith('preset:')) {
    const p = PRESETS.find((item) => item.id === key.slice(7));
    if (p) return t(p.labelKey);
  }
  if (key.startsWith('tpl:')) {
    const tpl = (cfg.custom_templates || []).find((item) => item.id === key.slice(4));
    if (tpl) return tpl.name;
  }
  return t('schemeUnsavedPill');
}

export function renderRolesPane(state: AppState, t: Translator): string {
  const cfg: ResponsibilityConfig | null = state.responsibilities;
  if (!cfg) {
    return `<section class="settings-sec" data-testid="roles-pane"><p class="meta">${esc(t('doctorLoading'))}</p></section>`;
  }

  const wb = resolveWorkbenchState(state);
  const baseRules = state.respEditingRule && !state.respIsNewRule
    ? wb.viewingRules.map((r) => (r.id === state.respEditingRule!.id ? state.respEditingRule! : r))
    : wb.viewingRules;
  const rules = [...baseRules].sort((a, b) => a.priority - b.priority);
  const slots = collectNestedTreeSlots(state, rules);

  const agyRules = rules.filter((r) => r.owner === 'antigravity');

  const enabledAgyCount = agyRules.filter((r) => r.enabled).length;
  const laneGuards: LaneGuardInfo = { agyTotal: agyRules.length, enabledAgyCount };

  const usagePriority: UsagePriority = wb.viewingPriority;
  const liveAvail = resolveLiveEngineAvailability(state);
  const autoSubstitute = cfg.auto_substitute !== false;
  const chainStates = computeRuleChainStates(rules, { ...liveAvail, autoSubstitute, usagePriority });
  const liveStatusTags: string[] = [];
  if (!liveAvail.codexAvailable) {
    liveStatusTags.push(liveAvail.codexReason === 'quota' ? t('respLiveCodexQuota') : t('respLiveCodexOff'));
  }
  if (!liveAvail.dshAvailable) {
    liveStatusTags.push(t('respLiveDshOff'));
  }

  const customTemplates = cfg.custom_templates || [];
  const activeCustom = wb.activeCustom;
  const activeBuiltin = wb.activeBuiltin;
  const showUnsavedCustomPill = wb.globalKey === 'custom:unsaved' || wb.viewingKey === 'custom:unsaved';
  const renamingTpl = state.respTemplateRenamingId
    ? customTemplates.find((tpl) => tpl.id === state.respTemplateRenamingId) || null
    : null;
  const showNameForm = Boolean(state.respTemplateCreating || renamingTpl);

  const isKeyDirty = (key: string) => {
    const draft = (state.respDraftRulesByKey || {})[key];
    return Boolean(draft && !areRulesEqual(draft, getSavedRulesForSchemeKey(key, state)));
  };

  const schemeSwitcherHtml = [
    '<div class="scheme-switcher" data-testid="resp-scheme-bar">',
    '  <div class="scheme-pills" role="tablist">',
    ...PRESETS.map((p) => {
      const key = `preset:${p.id}`;
      const selected = Boolean(activeBuiltin && activeBuiltin.id === p.id);
      const isGlobal = wb.globalKey === key;
      const isDirty = isKeyDirty(key);
      return `<button type="button" class="scheme-pill${isGlobal ? ' is-global-active' : ''}" role="tab" data-action="resp-preset" data-preset="${p.id}" data-testid="resp-preset-${p.id}" aria-selected="${selected}" title="${esc(t(p.descKey))}"${state.respSaving ? ' disabled' : ''}>${isGlobal ? `<span class="scheme-global-dot" title="${esc(t('respGlobalBadge'))}" aria-hidden="true"></span>` : ''}<span>${esc(t(p.labelKey))}</span>${isDirty ? `<span class="scheme-dirty-dot" title="${esc(t('respDraftDirtyBadge'))}" aria-hidden="true"></span>` : ''}</button>`;
    }),
    ...customTemplates.map((tpl) => {
      const key = `tpl:${tpl.id}`;
      const selected = Boolean(activeCustom && activeCustom.id === tpl.id);
      const isGlobal = wb.globalKey === key;
      const isDirty = isKeyDirty(key);
      return [
        `<span class="scheme-pill-wrap${selected ? ' is-selected' : ''}">`,
        `  <button type="button" class="scheme-pill is-custom${isGlobal ? ' is-global-active' : ''}" role="tab" data-action="resp-select-template" data-template-id="${esc(tpl.id)}" data-testid="resp-template-${esc(tpl.id)}" aria-selected="${selected}"${state.respSaving ? ' disabled' : ''}>${isGlobal ? `<span class="scheme-global-dot" title="${esc(t('respGlobalBadge'))}" aria-hidden="true"></span>` : ''}<span>${esc(tpl.name)}</span>${isDirty ? `<span class="scheme-dirty-dot" title="${esc(t('respDraftDirtyBadge'))}" aria-hidden="true"></span>` : ''}</button>`,
        `  <button type="button" class="scheme-pill-edit" data-action="resp-rename-template" data-template-id="${esc(tpl.id)}" data-testid="resp-rename-pill-${esc(tpl.id)}" aria-label="${esc(t('schemeRenameAria'))}" title="${esc(t('schemeRenameAria'))}"${state.respSaving ? ' disabled' : ''}>${EDIT_SVG}</button>`,
        `  <button type="button" class="scheme-pill-del" data-action="resp-delete-template" data-template-id="${esc(tpl.id)}" data-testid="resp-delete-template-${esc(tpl.id)}" aria-label="${esc(t('schemeDeleteAria'))}" title="${esc(t('schemeDeleteAria'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`,
        '</span>',
      ].join('');
    }),
    showUnsavedCustomPill
      ? [
          `<span class="scheme-pill-wrap${wb.viewingKey === 'custom:unsaved' ? ' is-selected' : ''}">`,
          `  <button type="button" class="scheme-pill is-custom is-unsaved${wb.globalKey === 'custom:unsaved' ? ' is-global-active' : ''}" role="tab" data-action="resp-select-unsaved" data-testid="resp-unsaved-pill" aria-selected="${wb.viewingKey === 'custom:unsaved'}"${state.respSaving ? ' disabled' : ''}>${wb.globalKey === 'custom:unsaved' ? `<span class="scheme-global-dot" title="${esc(t('respGlobalBadge'))}" aria-hidden="true"></span>` : ''}<span>${esc(t('schemeUnsavedPill'))}</span>${isKeyDirty('custom:unsaved') ? `<span class="scheme-dirty-dot" title="${esc(t('respDraftDirtyBadge'))}" aria-hidden="true"></span>` : ''}</button>`,
          `  <button type="button" class="scheme-pill-edit" data-action="resp-new-template" data-from-unsaved="1" data-testid="resp-save-unsaved-pill" aria-label="${esc(t('schemeSaveCurrentBtn'))}" title="${esc(t('schemeSaveCurrentBtn'))}"${state.respSaving ? ' disabled' : ''}>${EDIT_SVG}</button>`,
          `  <button type="button" class="scheme-pill-del" data-action="resp-delete-unsaved" data-testid="resp-delete-unsaved" aria-label="${esc(t('schemeDeleteAria'))}" title="${esc(t('schemeDeleteAria'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`,
          '</span>',
        ].join('')
      : '',
    `<button type="button" class="scheme-pill scheme-add-pill" data-action="resp-new-template" data-testid="resp-new-template-btn" aria-expanded="${Boolean(state.respTemplateCreating)}"${state.respSaving ? ' disabled' : ''}>${esc(t('schemeAddBtn'))}</button>`,
    '  </div>',
    '  <div class="scheme-desc-row">',
    activeCustom
      ? [
          `<p class="scheme-desc">${esc(t('schemeCustomDesc', rules.length))}</p>`,
          `<span class="scheme-desc-acts">`,
          `  <button type="button" class="quiet-btn scheme-rename-btn" data-action="resp-rename-template" data-template-id="${esc(activeCustom.id)}" data-testid="resp-rename-template-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('schemeRenameBtn'))}</button>`,
          `  <button type="button" class="quiet-btn danger-text scheme-delete-btn" data-action="resp-delete-template" data-template-id="${esc(activeCustom.id)}" data-testid="resp-delete-template-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('schemeDeleteBtn'))}</button>`,
          `</span>`,
        ].join('')
      : activeBuiltin
        ? `<p class="scheme-desc">${esc(t(activeBuiltin.descKey))}</p>`
        : [
            `<p class="scheme-desc">${esc(t('schemeUnsavedDesc'))}</p>`,
            `<span class="scheme-desc-acts">`,
            `  <button type="button" class="quiet-btn scheme-save-current-btn" data-action="resp-new-template" data-testid="resp-save-current-scheme-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('schemeSaveCurrentBtn'))}</button>`,
            `  <button type="button" class="quiet-btn danger-text scheme-delete-btn" data-action="resp-delete-unsaved" data-testid="resp-delete-unsaved-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('schemeDeleteBtn'))}</button>`,
            `</span>`,
          ].join(''),
    '  </div>',
    showNameForm
      ? [
          `<form id="scheme-name-form" class="lane-quick-form scheme-name-form" data-mode="${renamingTpl ? 'rename' : 'create'}" data-template-id="${esc(renamingTpl?.id || '')}">`,
          `  <input id="scheme-name-input" type="text" class="ctrl-input lane-quick-input" required maxlength="40" value="${esc(state.respSchemeNameDraft ?? (renamingTpl?.name || ''))}" placeholder="${esc(t('schemeNamePh'))}" data-testid="scheme-name-input">`,
          `  <button type="submit" class="btn-xs btn-primary lane-quick-submit" data-testid="scheme-name-submit">${esc(t('schemeSaveConfirm'))}</button>`,
          `  <button type="button" class="quiet-btn lane-quick-cancel" data-action="resp-template-cancel" aria-label="${esc(t('close'))}">${CROSS_SVG}</button>`,
          '</form>',
        ].join('\n')
      : '',
    '</div>',
  ].filter(Boolean).join('\n');

  const globalSummaryText = t(
    'respGlobalSummary',
    resolveSchemeLabelByKey(wb.globalKey, cfg, t),
    formatPriorityShort(wb.globalPriority, t),
  );
  const statusBadgeHtml = wb.isRulesDirty
    ? `<span class="resp-status-badge is-dirty" data-testid="resp-dirty-badge">${esc(t('respDraftDirtyBadge'))}</span>`
    : wb.isDifferentFromGlobal
      ? `<span class="resp-status-badge is-pending" data-testid="resp-pending-badge">${esc(t('respPendingGlobalBadge'))}</span>`
      : '';
  const showRevertBtn = wb.isRulesDirty || wb.isPriorityDirty;
  // Editing the active global custom scheme uses Apply/Save-to-Global only, so the
  // extra per-scheme save button would create a confusing split state.
  const showSaveSchemeBtn = (wb.isRulesDirty || wb.isPriorityDirty) && wb.isViewingCustom && !wb.isViewingGlobalCustom;
  const showSaveAsBtn = wb.isRulesDirty && !wb.isViewingCustom;

  const applyBarStateCls = wb.isRulesDirty
    ? 'is-dirty'
    : wb.isDifferentFromGlobal
      ? 'is-pending'
      : 'is-synced';
  const applyBarHtml = [
    `<div class="resp-apply-bar ${applyBarStateCls}" data-testid="resp-apply-bar">`,
    '  <div class="resp-apply-meta">',
    '    <span class="scheme-global-dot" aria-hidden="true"></span>',
    `    <span class="resp-apply-summary ellipsis">${esc(globalSummaryText)}</span>`,
    statusBadgeHtml,
    '  </div>',
    '  <div class="resp-apply-acts">',
    showRevertBtn
      ? `    <button type="button" class="resp-act-btn is-ghost" data-action="resp-revert-draft" data-testid="resp-revert-draft-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('respRevertDraftBtn'))}</button>`
      : '',
    showSaveSchemeBtn
      ? `    <button type="button" class="resp-act-btn is-secondary" data-action="resp-save-scheme" data-testid="resp-save-scheme-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('respSaveSchemeBtn'))}</button>`
      : '',
    showSaveAsBtn
      ? `    <button type="button" class="resp-act-btn is-secondary" data-action="resp-new-template" data-testid="resp-save-as-scheme-btn"${state.respSaving ? ' disabled' : ''}>${esc(t('schemeSaveCurrentBtn'))}</button>`
      : '',
    `    <button type="button" class="resp-act-btn${wb.isDifferentFromGlobal ? ' is-primary' : ' is-synced'}" data-action="resp-apply-global" data-testid="resp-apply-global-btn"${state.respSaving || !wb.isDifferentFromGlobal ? ' disabled' : ''}>${esc(wb.isDifferentFromGlobal ? t('respApplyGlobalBtn') : t('respAppliedGlobalBtn'))}</button>`,
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');

  const resetCreditCount = state.quota?.reset_credits?.available_count ?? 0;
  const hasCodexReset = resetCreditCount > 0;
  const priorityOpts: Array<{ id: UsagePriority; label: string; desc: string }> = [
    { id: 'matrix', label: t('usagePriorityMatrix'), desc: t('usagePriorityDescMatrix') },
    { id: 'antigravity', label: t('usagePriorityAgy'), desc: t('usagePriorityDescAgy') },
    { id: 'codex', label: t('usagePriorityCodex'), desc: t('usagePriorityDescCodex') },
    { id: 'dsh', label: t('usagePriorityDsh'), desc: t('usagePriorityDescDsh') },
  ];
  const activePriorityDesc = priorityOpts.find((o) => o.id === usagePriority)?.desc || '';
  const priorityBarHtml = [
    '<div class="usage-priority-box" data-testid="usage-priority-box">',
    '  <div class="usage-priority-head">',
    `    <span class="usage-priority-lbl">${esc(t('usagePriorityLbl'))}</span>`,
    '    <div class="usage-priority-badges">',
    liveStatusTags.length ? `      <span class="lane-status-pill is-paused">${esc(liveStatusTags.join(' · '))}</span>` : '',
    hasCodexReset ? `      <span class="pill-mini is-ok">${esc(t('usagePriorityResetHint'))} ×${resetCreditCount}</span>` : '',
    '    </div>',
    '  </div>',
    '  <div class="seg seg-4" role="group">',
    ...priorityOpts.map((opt) => (
      `<button type="button" class="seg-btn" data-action="resp-usage-priority" data-priority="${opt.id}" data-testid="usage-priority-${opt.id}" aria-selected="${usagePriority === opt.id}"${state.respSaving ? ' disabled' : ''}>${esc(opt.label)}</button>`
    )),
    '  </div>',
    `  <p class="usage-priority-desc">${esc(activePriorityDesc)}</p>`,
    '  <div class="resp-auto-sub-row has-sep">',
    `    <span class="resp-auto-sub-lbl">${esc(t('respAutoSubLbl'))}</span>`,
    `    <button type="button" class="wake-toggle" role="switch" aria-checked="${autoSubstitute}" data-action="resp-auto-substitute" data-testid="resp-auto-substitute-toggle"${state.respSaving ? ' disabled' : ''}>`,
    '      <span class="switch-track" aria-hidden="true"></span>',
    '    </button>',
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');

  const newRuleDraft = state.respIsNewRule && state.respEditingRule ? state.respEditingRule : null;
  type RoleUnit =
    | { kind: 'group'; key: string; groupId: string; items: ResponsibilityRule[] }
    | { kind: 'single'; key: string; rule: ResponsibilityRule };
  const units: RoleUnit[] = [];
  const groupUnitMap = new Map<string, Extract<RoleUnit, { kind: 'group' }>>();
  for (const r of rules) {
    const g = r.owner === 'subagent' ? (r.exclusive_group?.trim() || '') : '';
    if (g) {
      let grp = groupUnitMap.get(g);
      if (!grp) {
        grp = { kind: 'group', key: `group:${g}`, groupId: g, items: [] };
        groupUnitMap.set(g, grp);
        units.push(grp);
      }
      grp.items.push(r);
    } else {
      units.push({ kind: 'single', key: `rule:${r.id}`, rule: r });
    }
  }
  if (newRuleDraft && newRuleDraft.owner === 'subagent' && newRuleDraft.exclusive_group?.trim()) {
    const g = newRuleDraft.exclusive_group.trim();
    if (!groupUnitMap.has(g)) {
      const grp: Extract<RoleUnit, { kind: 'group' }> = { kind: 'group', key: `group:${g}`, groupId: g, items: [] };
      groupUnitMap.set(g, grp);
      units.push(grp);
    }
  }

  const unitsHtml = units.map((unit) => {
    if (unit.kind === 'single') {
      return renderSingleRoleUnit(unit.rule, slots, state, t, laneGuards, chainStates);
    }
    const g = unit.groupId;
    const list = unit.items;
    const anyEnabled = list.some((r) => r.enabled);
    const title = list[0]?.name || newRuleDraft?.name || formatGroupLabel(g, t);
    const activeSandboxes = new Set((list.some((r) => r.enabled) ? list.filter((r) => r.enabled) : list).map((r) => r.sandbox));
    const allReadOnly = activeSandboxes.size === 1 && activeSandboxes.has('read-only');
    const groupDormant = anyEnabled && list.every((r) => !r.enabled || chainStates.get(r.id)?.state === 'dormant');
    const addingInGroup = Boolean(newRuleDraft && (newRuleDraft.exclusive_group?.trim() || '') === g);
    const subRowsHtml = list.map((r, idx) => renderRoleUnitGroupSubRow(r, slots, state, t, chainStates, {
      groupId: g,
      groupIndex: idx,
      groupLen: list.length,
      showRowReadOnly: !allReadOnly,
      hideDormantBadge: groupDormant,
    })).join('\n');

    if (state.respEditingRole && !state.respEditingRole.isNew && state.respEditingRole.unitKey === unit.key) {
      return `<div class="role-unit is-group is-editing" data-drag-unit="${esc(unit.key)}" data-group-card="${esc(g)}" data-testid="resp-group-${esc(g)}">${renderRoleUnitEditor(state.respEditingRole, slots, state, t, true)}</div>`;
    }

    const groupCheckHtml = renderRoleCheckHtml({
      action: 'resp-toggle-group',
      checked: anyEnabled,
      disabled: state.respSaving,
      ariaLabel: title,
      groupId: g,
    });

    return [
      `<div class="role-unit is-group${anyEnabled ? '' : ' is-disabled'}${groupDormant ? ' is-dormant' : ''}" draggable="${!state.respSaving ? 'true' : 'false'}" data-drag-unit="${esc(unit.key)}" data-group-card="${esc(g)}" data-testid="resp-group-${esc(g)}">`,
      '  <div class="role-unit-head">',
      `    <span class="lane-grip" aria-hidden="true">${GRIP_SVG}</span>`,
      `    ${groupCheckHtml}`,
      `    <button type="button" class="role-head-btn" data-action="resp-edit-unit" data-unit-key="${esc(unit.key)}" data-testid="resp-edit-unit-${esc(g)}"${state.respSaving ? ' disabled' : ''}>`,
      `      <span class="role-name-wrap"><span class="lane-item-name ellipsis">${esc(title)}</span>${allReadOnly ? `<span class="role-ro-tag">${esc(t('respReadOnlyTag'))}</span>` : ''}</span>`,
      groupDormant ? `      <span class="lane-status-pill is-dormant" data-testid="resp-dormant-group-${esc(g)}">${esc(t('respStateDormant'))}</span>` : '',
      '    </button>',
      `    <div class="role-hover-acts"><button type="button" class="quiet-btn role-add-sub-btn" data-action="resp-add-backup" data-group-id="${esc(g)}" data-testid="resp-add-backup-${esc(g)}" aria-label="${esc(t('respMakeGroupBtn'))}" title="${esc(t('respMakeGroupBtn'))}"${state.respSaving ? ' disabled' : ''}>+</button></div>`,
      '  </div>',
      (list.length > 0 || addingInGroup) ? '  <div class="role-sub-list">' : '',
      list.length > 0 ? subRowsHtml : '',
      addingInGroup && newRuleDraft ? renderRuleEditor(newRuleDraft, slots, state, t, false) : '',
      (list.length > 0 || addingInGroup) ? '  </div>' : '',
      '</div>',
    ].filter(Boolean).join('\n');
  }).join('\n');

  const addingQuick = Boolean(state.respQuickAddTarget);
  const newRoleEditor = state.respEditingRole?.isNew
    ? `<div class="role-unit is-editing" data-testid="resp-role-new-editor">${renderRoleUnitEditor(state.respEditingRole, slots, state, t, false)}</div>`
    : '';
  const newStandaloneEditor = newRuleDraft && (!newRuleDraft.exclusive_group?.trim() || newRuleDraft.owner === 'antigravity')
    ? renderRuleEditor(newRuleDraft, slots, state, t, false)
    : '';

  return [
    '<section class="pane-sec" data-testid="roles-pane">',
    '  <div class="sec-head-row">',
    `    <h2>${esc(t('laneRoleTitle'))}</h2>`,
    `    <button type="button" class="quiet-btn" data-action="resp-toggle-preview" data-testid="resp-preview-btn" aria-expanded="${Boolean(state.respPreviewOpen)}">${esc(t('respPreviewBtn'))}</button>`,
    '  </div>',
    renderPromptPreviewPanel(state, wb.isDifferentFromGlobal, t),
    schemeSwitcherHtml,
    applyBarHtml,
    priorityBarHtml,
    '  <div class="role-board-head">',
    `    <span class="role-board-title">${esc(t('respRolesBoardTitle'))}<span class="lane-count num">${units.length}</span></span>`,
    `    <button type="button" class="quiet-btn lane-add-btn" data-action="resp-new-role" data-testid="lane-add-role"${state.respSaving ? ' disabled' : ''}>${esc(t('respAddRoleBtn'))}</button>`,
    '  </div>',
    addingQuick ? renderQuickForm(state.respQuickAddTarget, t) : '',
    newRoleEditor || newStandaloneEditor,
    `  <div class="role-list" data-testid="resp-rules-list">${unitsHtml || `<div class="lane-empty">${esc(t('laneEmptyHint'))}</div>`}</div>`,
    renderExecutionBaselineBox(cfg, state, t),
    '</section>',
  ].filter(Boolean).join('\n');
}
