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

const LANES: Array<{ id: SwimlaneId; labelKey: 'laneAgyTitle' | 'laneCodexTitle' | 'laneDshTitle' | 'laneAutoTitle'; dotCls: string }> = [
  { id: 'antigravity', labelKey: 'laneAgyTitle', dotCls: 'is-agy' },
  { id: 'codex', labelKey: 'laneCodexTitle', dotCls: 'is-codex' },
  { id: 'dsh', labelKey: 'laneDshTitle', dotCls: 'is-dsh' },
  { id: 'auto', labelKey: 'laneAutoTitle', dotCls: 'is-auto' },
];

export function ruleToLane(rule: ResponsibilityRule): SwimlaneId {
  if (rule.owner === 'antigravity') return 'antigravity';
  if (rule.backend === 'codex') return 'codex';
  if (rule.backend === 'dsh') return 'dsh';
  return 'auto';
}

export function applyLaneToRule(rule: ResponsibilityRule, lane: SwimlaneId): ResponsibilityRule {
  if (lane === 'antigravity') {
    return { ...rule, owner: 'antigravity', backend: '', gateway_id: '', model: '' };
  }
  if (lane === 'codex') {
    return {
      ...rule,
      owner: 'subagent',
      backend: 'codex',
      gateway_id: rule.backend === 'codex' ? rule.gateway_id : '',
      model: rule.backend === 'codex' ? rule.model : '',
    };
  }
  if (lane === 'dsh') {
    return {
      ...rule,
      owner: 'subagent',
      backend: 'dsh',
      gateway_id: rule.backend === 'dsh' ? rule.gateway_id : '',
      model: rule.backend === 'dsh' ? rule.model : '',
    };
  }
  return { ...rule, owner: 'subagent', backend: 'auto', gateway_id: '', model: '' };
}

function encodeRouteTarget(rule: ResponsibilityRule): string {
  if (rule.owner === 'antigravity') return 'antigravity';
  const backend = rule.backend || 'auto';
  const gwId = rule.gateway_id || '';
  const model = rule.model || '';
  return `subagent|${backend}|${gwId}|${model}`;
}

export function decodeRouteTarget(raw: string): Pick<ResponsibilityRule, 'owner' | 'backend' | 'gateway_id' | 'model'> {
  if (!raw || raw === 'antigravity') {
    return { owner: 'antigravity', backend: 'auto', gateway_id: '', model: '' };
  }
  const parts = raw.split('|');
  const backend = (parts[1] === 'codex' || parts[1] === 'dsh') ? parts[1] : 'auto';
  const gateway_id = (parts[2] || '').trim();
  const model = (parts[3] || '').trim();
  return { owner: 'subagent', backend, gateway_id, model };
}

function formatInlineModifier(rule: ResponsibilityRule, state: AppState): string {
  if (rule.owner === 'antigravity') return '';
  const bits: string[] = [];
  if (rule.model) bits.push(rule.model);
  if (rule.reasoning_effort) bits.push(fmtEffort(rule.reasoning_effort, state.lang));
  if (rule.sandbox === 'read-only') bits.push(fmtSandbox('read-only', state.lang));
  return bits.join(' · ');
}

function renderRuleEditor(rule: ResponsibilityRule, state: AppState, t: Translator): string {
  const curTarget = encodeRouteTarget(rule);
  const targetOpts: Array<{ value: string; label: string }> = [
    { value: 'antigravity', label: t('laneAgyTitle') },
    { value: 'subagent|auto||', label: t('laneAutoTitle') },
    { value: 'subagent|codex||', label: `Codex (${t('modelDefault')})` },
    { value: 'subagent|dsh||', label: `DSH (${t('modelDefault')})` },
  ];
  const seen = new Set(targetOpts.map((o) => o.value));
  for (const slot of state.enginesOverview?.engine_models || []) {
    const val = `subagent|${slot.backend}|${slot.backend === 'dsh' ? slot.gateway_id : ''}|${slot.model}`;
    if (seen.has(val)) continue;
    seen.add(val);
    targetOpts.push({
      value: val,
      label: slot.backend === 'dsh'
        ? `DSH · ${slot.model}${slot.gateway_name ? ` (${slot.gateway_name})` : ''}`
        : `Codex · ${slot.model}`,
    });
  }
  if (!seen.has(curTarget)) {
    targetOpts.push({ value: curTarget, label: rule.model || rule.backend || curTarget });
  }

  const targetOptionsHtml = targetOpts.map((o) => (
    `<option value="${esc(o.value)}"${curTarget === o.value ? ' selected' : ''}>${esc(o.label)}</option>`
  )).join('');
  const effortOptions = REASONING_EFFORT_VALUES.map((ef) => (
    `<option value="${esc(ef)}"${rule.reasoning_effort === ef ? ' selected' : ''}>${esc(fmtEffort(ef, state.lang))}</option>`
  )).join('');
  const sandboxOptions = SANDBOX_MODES.map((sb) => (
    `<option value="${esc(sb)}"${rule.sandbox === sb ? ' selected' : ''}>${esc(fmtSandbox(sb, state.lang))}</option>`
  )).join('');

  return [
    `<form id="resp-rule-form" class="lane-editor" data-testid="resp-rule-form">`,
    `  <input type="text" name="name" class="ctrl-input" required value="${esc(rule.name)}" placeholder="${esc(t('laneAddPh'))}" data-testid="resp-rule-name">`,
    '  <div class="lane-editor-row">',
    `    <select name="route_target" class="ctrl-select" data-testid="resp-rule-target">${targetOptionsHtml}</select>`,
    `    <select name="reasoning_effort" class="ctrl-select" data-testid="resp-rule-effort">${effortOptions}</select>`,
    `    <select name="sandbox" class="ctrl-select" data-testid="resp-rule-sandbox">${sandboxOptions}</select>`,
    '  </div>',
    `  <input type="text" name="notes" class="ctrl-input" value="${esc(rule.notes || '')}" placeholder="${esc(t('rolesRuleNotes'))}" data-testid="resp-rule-notes">`,
    '  <div class="lane-editor-acts">',
    `    <button type="submit" class="btn-xs btn-primary" data-testid="resp-rule-save"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesSaveRule'))}</button>`,
    `    <button type="button" class="quiet-btn" data-action="resp-cancel-edit" data-testid="resp-rule-cancel">${esc(t('close'))}</button>`,
    '  </div>',
    '</form>',
  ].join('\n');
}

function renderLaneItem(rule: ResponsibilityRule, lane: SwimlaneId, state: AppState, t: Translator): string {
  const isEditing = state.respEditingRule && !state.respIsNewRule && state.respEditingRule.id === rule.id;
  if (isEditing && state.respEditingRule) {
    return renderRuleEditor(state.respEditingRule, state, t);
  }

  const modText = formatInlineModifier(rule, state);
  const moveOpts = LANES.map((l) => (
    `<option value="${l.id}"${l.id === lane ? ' selected' : ''}>${esc(t(l.labelKey))}</option>`
  )).join('');

  return [
    `<div class="lane-item${rule.enabled ? '' : ' is-disabled'}" draggable="true" data-drag-rule-id="${esc(rule.id)}" data-testid="resp-rule-${esc(rule.id)}">`,
    `  <input type="checkbox" class="hub-rule-toggle" data-action="resp-toggle-rule" data-rule-id="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''} aria-label="${esc(t('rolesRuleEnabled'))}">`,
    `  <button type="button" class="lane-item-btn" data-action="resp-edit-rule" data-rule-id="${esc(rule.id)}">`,
    `    <span class="ellipsis lane-item-name">${esc(rule.name)}</span>`,
    modText ? `    <span class="lane-item-mod ellipsis">${esc(modText)}</span>` : '',
    '  </button>',
    '  <div class="lane-item-acts">',
    `    <select class="lane-move-sel" data-action="lane-move" data-rule-id="${esc(rule.id)}" aria-label="${esc(t('laneMoveAria'))}"${state.respSaving ? ' disabled' : ''}>${moveOpts}</select>`,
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
  const byLane = new Map<SwimlaneId, ResponsibilityRule[]>([
    ['antigravity', []],
    ['codex', []],
    ['dsh', []],
    ['auto', []],
  ]);
  for (const r of rules) {
    byLane.get(ruleToLane(r))?.push(r);
  }

  const presetOpts = [
    `<option value="" selected>${esc(t('lanePresetSelect'))}</option>`,
    ...PRESETS.map((p) => (
      `<option value="${p.id}">${esc(t(p.labelKey))}</option>`
    )),
  ].join('');

  const noteHtml = state.respNote
    ? `<p class="${state.respNoteErr ? 'error' : 'ctrl-note'}" style="margin:0 0 6px;" data-testid="resp-note">${esc(state.respNote)}</p>`
    : '';

  const lanesHtml = LANES.map((lane) => {
    const items = byLane.get(lane.id) || [];
    const addingHere = state.respQuickAddLane === lane.id;
    const quickForm = addingHere
      ? [
          `<form id="lane-quick-form" class="lane-quick-form" data-lane="${lane.id}">`,
          `  <input id="lane-quick-input" type="text" class="ctrl-input lane-quick-input" required placeholder="${esc(t('laneAddPh'))}" data-testid="lane-quick-input">`,
          `  <button type="submit" class="quiet-btn is-ok" title="${esc(t('rolesSaveRule'))}">${CHECK_SVG}</button>`,
          `  <button type="button" class="quiet-btn" data-action="lane-quick-cancel" title="${esc(t('close'))}">${CROSS_SVG}</button>`,
          '</form>',
        ].join('\n')
      : '';

    const listBody = items.length > 0
      ? items.map((r) => renderLaneItem(r, lane.id, state, t)).join('\n')
      : (!addingHere ? `<div class="lane-empty">${esc(t('laneEmptyHint'))}</div>` : '');

    return [
      `<section class="lane-sec" data-drop-lane="${lane.id}" data-testid="lane-${lane.id}">`,
      '  <header class="lane-head">',
      '    <div class="lane-title-wrap">',
      `      <span class="conc-dot ${lane.dotCls}" aria-hidden="true"></span>`,
      `      <span class="lane-title">${esc(t(lane.labelKey))}</span>`,
      `      <span class="lane-count num">${items.length}</span>`,
      '    </div>',
      `    <button type="button" class="quiet-btn lane-add-btn" data-action="lane-add" data-lane="${lane.id}" data-testid="lane-add-${lane.id}"${state.respSaving ? ' disabled' : ''}>${esc(t('laneAddBtn'))}</button>`,
      '  </header>',
      quickForm,
      `  <div class="lane-items">${listBody}</div>`,
      '</section>',
    ].filter(Boolean).join('\n');
  }).join('\n');

  return [
    '<section class="pane-sec" data-testid="roles-pane">',
    '  <div class="sec-head-row">',
    `    <h2>${esc(t('laneRoleTitle'))}</h2>`,
    `    <select class="lane-preset-sel" data-action="resp-preset-select" data-testid="resp-preset-select"${state.respSaving ? ' disabled' : ''}>${presetOpts}</select>`,
    '  </div>',
    noteHtml,
    `  <div class="lane-board" data-testid="resp-rules-list">${lanesHtml}</div>`,
    '</section>',
  ].filter(Boolean).join('\n');
}
