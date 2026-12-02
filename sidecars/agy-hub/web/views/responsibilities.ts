import { esc } from '../api.js';
import { fmtEffort, fmtSandbox, type Translator } from '../i18n.js';
import { CHECK_SVG, CROSS_SVG } from '../icons.js';
import {
  REASONING_EFFORT_VALUES,
  SANDBOX_MODES,
  type AppState,
  type ResponsibilityConfig,
  type ResponsibilityRule,
  type SwimlaneId,
} from '../types.js';

const PRESETS: Array<{ id: 'balanced' | 'max-offload' | 'conservative' | 'dual-engine'; labelKey: 'rolesPresetBalanced' | 'rolesPresetMaxOffload' | 'rolesPresetConservative' | 'rolesPresetDualEngine' }> = [
  { id: 'balanced', labelKey: 'rolesPresetBalanced' },
  { id: 'max-offload', labelKey: 'rolesPresetMaxOffload' },
  { id: 'conservative', labelKey: 'rolesPresetConservative' },
  { id: 'dual-engine', labelKey: 'rolesPresetDualEngine' },
];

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

interface TreeSlotOption {
  target: string;
  label: string;
  group: 'codex' | 'dsh';
}

function collectNestedTreeSlots(state: AppState, rules: ResponsibilityRule[]): {
  codexModels: TreeSlotOption[];
  dshModels: TreeSlotOption[];
} {
  const codexModels: TreeSlotOption[] = [];
  const dshModels: TreeSlotOption[] = [];
  const seen = new Set<string>();

  const pushCodex = (model: string) => {
    const m = model.trim();
    if (!m) return;
    const target = `subagent|codex||${m}`;
    if (seen.has(target)) return;
    seen.add(target);
    codexModels.push({ target, label: m, group: 'codex' });
  };
  const pushDsh = (gwId: string, gwName: string, model: string) => {
    const m = model.trim();
    if (!m) return;
    const g = gwId.trim();
    const target = `subagent|dsh|${g}|${m}`;
    if (seen.has(target)) return;
    seen.add(target);
    const resolvedGwName = gwName || (g ? (state.gateways.find((x) => x.id === g)?.name || g) : '');
    const label = resolvedGwName ? `${resolvedGwName} · ${m}` : m;
    dshModels.push({ target, label, group: 'dsh' });
  };

  for (const slot of state.enginesOverview?.engine_models || []) {
    if (slot.backend === 'codex') pushCodex(slot.model);
    else if (slot.backend === 'dsh') pushDsh(slot.gateway_id, slot.gateway_name, slot.model);
  }
  const dshNames = new Set(state.gateways.filter((g) => g.protocol !== 'native-oauth').flatMap((g) => [g.default_model, ...(g.models || [])]).filter(Boolean));
  for (const entry of state.doctor?.models_catalog || []) {
    if (entry.slug && !dshNames.has(entry.slug)) pushCodex(entry.slug);
  }
  for (const gw of state.gateways) {
    if (!gw.enabled || gw.protocol === 'native-oauth') continue;
    const ms = gw.models?.length ? gw.models : (gw.default_model ? [gw.default_model] : []);
    for (const m of ms) pushDsh(gw.id, gw.name, m);
  }
  for (const r of rules) {
    if (r.owner === 'subagent' && r.backend === 'codex' && r.model) pushCodex(r.model);
    if (r.owner === 'subagent' && r.backend === 'dsh' && r.model) pushDsh(r.gateway_id || '', '', r.model);
  }
  return { codexModels, dshModels };
}

function formatInlineModifier(rule: ResponsibilityRule, state: AppState): string {
  if (rule.owner === 'antigravity') return '';
  const bits: string[] = [];
  if (rule.reasoning_effort) bits.push(fmtEffort(rule.reasoning_effort, state.lang));
  if (rule.sandbox === 'read-only') bits.push(fmtSandbox('read-only', state.lang));
  return bits.join(' · ');
}

function renderRuleEditor(rule: ResponsibilityRule, state: AppState, t: Translator): string {
  const effortOptions = REASONING_EFFORT_VALUES.map((ef) => (
    `<option value="${esc(ef)}"${rule.reasoning_effort === ef ? ' selected' : ''}>${esc(fmtEffort(ef, state.lang))}</option>`
  )).join('');
  const sandboxOptions = SANDBOX_MODES.map((sb) => (
    `<option value="${esc(sb)}"${rule.sandbox === sb ? ' selected' : ''}>${esc(fmtSandbox(sb, state.lang))}</option>`
  )).join('');

  return [
    `<form id="resp-rule-form" class="lane-editor" data-testid="resp-rule-form">`,
    `  <input type="text" name="name" class="ctrl-input" required value="${esc(rule.name)}" placeholder="${esc(t('laneAddPh'))}" data-testid="resp-rule-name">`,
    rule.owner === 'subagent' ? [
      '  <div class="lane-editor-row-2">',
      `    <select name="reasoning_effort" class="ctrl-select" data-testid="resp-rule-effort">${effortOptions}</select>`,
      `    <select name="sandbox" class="ctrl-select" data-testid="resp-rule-sandbox">${sandboxOptions}</select>`,
      '  </div>',
    ].join('\n') : '',
    `  <input type="text" name="notes" class="ctrl-input" value="${esc(rule.notes || '')}" placeholder="${esc(t('rolesRuleNotes'))}" data-testid="resp-rule-notes">`,
    '  <div class="lane-editor-acts">',
    `    <button type="submit" class="btn-xs btn-primary" data-testid="resp-rule-save"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesSaveRule'))}</button>`,
    `    <button type="button" class="quiet-btn" data-action="resp-cancel-edit" data-testid="resp-rule-cancel">${esc(t('close'))}</button>`,
    '  </div>',
    '</form>',
  ].filter(Boolean).join('\n');
}

function renderMovePopover(
  rule: ResponsibilityRule,
  slots: { codexModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  t: Translator,
): string {
  const cur = encodeRouteTarget(rule);
  const item = (target: string, label: string, indent = false) => (
    `<button type="button" class="hub-menu-item${indent ? ' is-indent' : ''}${cur === target ? ' is-selected' : ''}" data-action="hub-move-target" data-rule-id="${esc(rule.id)}" data-target="${esc(target)}">${esc(label)}</button>`
  );
  return [
    `<div class="hub-popover-menu is-right" data-testid="move-menu-${esc(rule.id)}">`,
    item('antigravity', t('laneAgyTitle')),
    item('subagent|auto||', t('laneAutoTitle')),
    `<div class="hub-menu-group">Codex</div>`,
    item('subagent|codex||', t('laneDefaultModel'), true),
    ...slots.codexModels.map((s) => item(s.target, s.label, true)),
    `<div class="hub-menu-group">DSH</div>`,
    item('subagent|dsh||', t('laneDefaultModel'), true),
    ...slots.dshModels.map((s) => item(s.target, s.label, true)),
    '</div>',
  ].join('\n');
}

function renderQuickForm(targetStr: string, t: Translator): string {
  return [
    `<form id="lane-quick-form" class="lane-quick-form" data-target="${esc(targetStr)}">`,
    `  <input id="lane-quick-input" type="text" class="ctrl-input lane-quick-input" required placeholder="${esc(t('laneAddPh'))}" data-testid="lane-quick-input">`,
    `  <button type="submit" class="quiet-btn is-ok" title="${esc(t('rolesSaveRule'))}">${CHECK_SVG}</button>`,
    `  <button type="button" class="quiet-btn" data-action="lane-quick-cancel" title="${esc(t('close'))}">${CROSS_SVG}</button>`,
    '</form>',
  ].join('\n');
}

function renderLaneItem(
  rule: ResponsibilityRule,
  slots: { codexModels: TreeSlotOption[]; dshModels: TreeSlotOption[] },
  state: AppState,
  t: Translator,
): string {
  const isEditing = state.respEditingRule && !state.respIsNewRule && state.respEditingRule.id === rule.id;
  if (isEditing && state.respEditingRule) {
    return renderRuleEditor(state.respEditingRule, state, t);
  }

  const modText = formatInlineModifier(rule, state);
  const menuOpen = state.openHubMenu === `move:${rule.id}`;

  return [
    `<div class="lane-item${rule.enabled ? '' : ' is-disabled'}" draggable="true" data-drag-rule-id="${esc(rule.id)}" data-testid="resp-rule-${esc(rule.id)}">`,
    '  <span class="lane-grip" aria-hidden="true">⋮⋮</span>',
    `  <input type="checkbox" class="hub-rule-toggle" data-action="resp-toggle-rule" data-rule-id="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''} aria-label="${esc(t('rolesRuleEnabled'))}">`,
    `  <button type="button" class="lane-item-btn" data-action="resp-edit-rule" data-rule-id="${esc(rule.id)}">`,
    `    <span class="ellipsis lane-item-name">${esc(rule.name)}</span>`,
    modText ? `    <span class="lane-item-mod ellipsis">${esc(modText)}</span>` : '',
    '  </button>',
    '  <div class="lane-item-acts">',
    '    <div class="hub-popover-wrap">',
    `      <button type="button" class="quiet-btn lane-switch-btn" data-action="toggle-hub-menu" data-menu="move:${esc(rule.id)}" aria-expanded="${menuOpen}" title="${esc(t('laneMoveAria'))}"${state.respSaving ? ' disabled' : ''}>⇄</button>`,
    menuOpen ? renderMovePopover(rule, slots, t) : '',
    '    </div>',
    `    <button type="button" class="quiet-btn danger-text lane-del-btn" data-action="resp-delete-rule" data-rule-id="${esc(rule.id)}" title="${esc(t('rolesDeleteRule'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`,
    '  </div>',
    '</div>',
  ].filter(Boolean).join('\n');
}

export function renderRolesPane(state: AppState, t: Translator): string {
  const cfg: ResponsibilityConfig | null = state.responsibilities;
  if (!cfg) {
    return `<section class="settings-sec" data-testid="roles-pane"><p class="meta">${esc(t('doctorLoading'))}</p></section>`;
  }

  const rules = [...cfg.rules].sort((a, b) => a.priority - b.priority);
  const slots = collectNestedTreeSlots(state, rules);

  const agyRules = rules.filter((r) => r.owner === 'antigravity');
  const codexRules = rules.filter((r) => r.owner === 'subagent' && r.backend === 'codex');
  const dshRules = rules.filter((r) => r.owner === 'subagent' && r.backend === 'dsh');
  const autoRules = rules.filter((r) => r.owner === 'subagent' && r.backend !== 'codex' && r.backend !== 'dsh');

  const presetMenuOpen = state.openHubMenu === 'preset';
  const presetMenuHtml = presetMenuOpen
    ? [
        '<div class="hub-popover-menu is-right" data-testid="resp-preset-menu">',
        ...PRESETS.map((p) => (
          `<button type="button" class="hub-menu-item${cfg.preset === p.id ? ' is-selected' : ''}" data-action="resp-preset" data-preset="${p.id}" data-testid="resp-preset-${p.id}">${esc(t(p.labelKey))}</button>`
        )),
        '</div>',
      ].join('\n')
    : '';

  const noteHtml = state.respNote
    ? `<p class="${state.respNoteErr ? 'error' : 'ctrl-note'}" style="margin:0 0 6px;" data-testid="resp-note">${esc(state.respNote)}</p>`
    : '';

  const renderFlatBranch = (targetStr: string, list: ResponsibilityRule[], emptyHint: string) => {
    const adding = state.respQuickAddTarget === targetStr;
    return [
      adding ? renderQuickForm(targetStr, t) : '',
      list.length > 0
        ? `<div class="lane-items">${list.map((r) => renderLaneItem(r, slots, state, t)).join('\n')}</div>`
        : (!adding ? `<div class="lane-empty">${esc(emptyHint)}</div>` : ''),
    ].filter(Boolean).join('\n');
  };

  const renderModelBranch = (
    targetStr: string,
    label: string,
    list: ResponsibilityRule[],
    allowQuickAdd = true,
  ) => {
    const adding = state.respQuickAddTarget === targetStr;
    return [
      `<div class="tree-branch" data-drop-target="${esc(targetStr)}">`,
      '  <div class="tree-branch-head">',
      `    <span class="tree-branch-lbl ellipsis">${esc(label)}${list.length > 0 ? ` <span class="dim num">(${list.length})</span>` : ''}</span>`,
      allowQuickAdd
        ? `    <button type="button" class="quiet-btn lane-add-btn" data-action="lane-add" data-target="${esc(targetStr)}"${state.respSaving ? ' disabled' : ''}>${esc(t('laneAddBtn'))}</button>`
        : '',
      '  </div>',
      adding ? renderQuickForm(targetStr, t) : '',
      list.length > 0
        ? `  <div class="lane-items">${list.map((r) => renderLaneItem(r, slots, state, t)).join('\n')}</div>`
        : '',
      '</div>',
    ].filter(Boolean).join('\n');
  };

  const codexDefaultRules = codexRules.filter((r) => !r.model);
  const dshDefaultRules = dshRules.filter((r) => !r.model);

  const codexBranchesHtml = [
    codexDefaultRules.length > 0 || slots.codexModels.length === 0 || state.respQuickAddTarget === 'subagent|codex||'
      ? renderModelBranch('subagent|codex||', t('laneDefaultModel'), codexDefaultRules, true)
      : '',
    ...slots.codexModels.map((slot) => {
      const mRules = codexRules.filter((r) => encodeRouteTarget(r) === slot.target);
      return renderModelBranch(slot.target, slot.label, mRules, true);
    }),
  ].filter(Boolean).join('\n');

  const dshBranchesHtml = [
    dshDefaultRules.length > 0 || slots.dshModels.length === 0 || state.respQuickAddTarget === 'subagent|dsh||'
      ? renderModelBranch('subagent|dsh||', t('laneDefaultModel'), dshDefaultRules, true)
      : '',
    ...slots.dshModels.map((slot) => {
      const mRules = dshRules.filter((r) => encodeRouteTarget(r) === slot.target);
      return renderModelBranch(slot.target, slot.label, mRules, true);
    }),
  ].filter(Boolean).join('\n');

  return [
    '<section class="pane-sec" data-testid="roles-pane">',
    '  <div class="sec-head-row">',
    `    <h2>${esc(t('laneRoleTitle'))}</h2>`,
    '    <div class="hub-popover-wrap">',
    `      <button type="button" class="btn-xs" data-action="toggle-hub-menu" data-menu="preset" data-testid="resp-preset-btn" aria-expanded="${presetMenuOpen}"${state.respSaving ? ' disabled' : ''}>${esc(t('laneTemplatesBtn'))} ▾</button>`,
    presetMenuHtml,
    '    </div>',
    '  </div>',
    noteHtml,
    '  <div class="lane-board" data-testid="resp-rules-list">',
    // 1. Main Assistant
    `    <section class="lane-sec" data-drop-target="antigravity" data-testid="lane-antigravity">`,
    '      <header class="lane-head">',
    '        <div class="lane-title-wrap">',
    '          <span class="conc-dot is-agy" aria-hidden="true"></span>',
    `          <span class="lane-title">${esc(t('laneAgyTitle'))}</span>`,
    `          <span class="lane-count num">${agyRules.length}</span>`,
    '        </div>',
    `        <button type="button" class="quiet-btn lane-add-btn" data-action="lane-add" data-target="antigravity" data-testid="lane-add-antigravity"${state.respSaving ? ' disabled' : ''}>${esc(t('laneAddBtn'))}</button>`,
    '      </header>',
    renderFlatBranch('antigravity', agyRules, t('laneEmptyHint')),
    '    </section>',
    // 2. Codex (Nested Model Tree)
    `    <section class="lane-sec" data-drop-target="subagent|codex||" data-testid="lane-codex">`,
    '      <header class="lane-head">',
    '        <div class="lane-title-wrap">',
    '          <span class="conc-dot is-codex" aria-hidden="true"></span>',
    `          <span class="lane-title">${esc(t('laneCodexTitle'))}</span>`,
    `          <span class="lane-count num">${codexRules.length}</span>`,
    '        </div>',
    `        <button type="button" class="quiet-btn lane-add-btn" data-action="lane-add" data-target="subagent|codex||" data-testid="lane-add-codex"${state.respSaving ? ' disabled' : ''}>${esc(t('laneAddBtn'))}</button>`,
    '      </header>',
    `      <div class="tree-children">${codexBranchesHtml}</div>`,
    '    </section>',
    // 3. DSH (Nested Model Tree)
    `    <section class="lane-sec" data-drop-target="subagent|dsh||" data-testid="lane-dsh">`,
    '      <header class="lane-head">',
    '        <div class="lane-title-wrap">',
    '          <span class="conc-dot is-dsh" aria-hidden="true"></span>',
    `          <span class="lane-title">${esc(t('laneDshTitle'))}</span>`,
    `          <span class="lane-count num">${dshRules.length}</span>`,
    '        </div>',
    `        <button type="button" class="quiet-btn lane-add-btn" data-action="lane-add" data-target="subagent|dsh||" data-testid="lane-add-dsh"${state.respSaving ? ' disabled' : ''}>${esc(t('laneAddBtn'))}</button>`,
    '      </header>',
    `      <div class="tree-children">${dshBranchesHtml}</div>`,
    '    </section>',
    // 4. Auto Dispatch
    `    <section class="lane-sec" data-drop-target="subagent|auto||" data-testid="lane-auto">`,
    '      <header class="lane-head">',
    '        <div class="lane-title-wrap">',
    '          <span class="conc-dot is-auto" aria-hidden="true"></span>',
    `          <span class="lane-title">${esc(t('laneAutoTitle'))}</span>`,
    `          <span class="lane-count num">${autoRules.length}</span>`,
    '        </div>',
    `        <button type="button" class="quiet-btn lane-add-btn" data-action="lane-add" data-target="subagent|auto||" data-testid="lane-add-auto"${state.respSaving ? ' disabled' : ''}>${esc(t('laneAddBtn'))}</button>`,
    '      </header>',
    renderFlatBranch('subagent|auto||', autoRules, t('laneEmptyHint')),
    '    </section>',
    '  </div>',
    '</section>',
  ].filter(Boolean).join('\n');
}
