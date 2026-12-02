import { esc } from '../api.js';
import { type Translator } from '../i18n.js';
import { CHECK_SVG, CROSS_SVG, WARN_SVG } from '../icons.js';
import {
  REASONING_EFFORT_VALUES,
  SANDBOX_MODES,
  type AppState,
  type ResponsibilityConfig,
  type ResponsibilityRule,
} from '../types.js';

const PRESETS: Array<{ id: 'balanced' | 'max-offload' | 'conservative' | 'dual-engine'; labelKey: 'rolesPresetBalanced' | 'rolesPresetMaxOffload' | 'rolesPresetConservative' | 'rolesPresetDualEngine' }> = [
  { id: 'balanced', labelKey: 'rolesPresetBalanced' },
  { id: 'max-offload', labelKey: 'rolesPresetMaxOffload' },
  { id: 'conservative', labelKey: 'rolesPresetConservative' },
  { id: 'dual-engine', labelKey: 'rolesPresetDualEngine' },
];

function isCodexProtocolMismatch(rule: ResponsibilityRule, state: AppState): boolean {
  if (rule.owner !== 'subagent' || rule.backend !== 'codex') return false;
  const gwId = rule.gateway_id || state.defaultGatewayId;
  const gw = state.gateways.find((g) => g.id === gwId);
  if (!gw) return false;
  return gw.protocol === 'openai-completions' || gw.protocol === 'anthropic-messages';
}

function renderRuleEditor(rule: ResponsibilityRule, isNew: boolean, state: AppState, t: Translator): string {
  const gwOptions = [
    `<option value="">${esc(t('rolesGatewayDefault'))}</option>`,
    ...state.gateways.map((gw) => (
      `<option value="${esc(gw.id)}"${rule.gateway_id === gw.id ? ' selected' : ''}>${esc(gw.name)} (${esc(gw.protocol)})</option>`
    )),
  ].join('');
  const backendOptions = [
    `<option value="auto"${rule.backend === 'auto' ? ' selected' : ''}>${esc(t('rolesBackendAuto'))}</option>`,
    `<option value="codex"${rule.backend === 'codex' ? ' selected' : ''}>Codex CLI</option>`,
    `<option value="dsh"${rule.backend === 'dsh' ? ' selected' : ''}>Minimal DSH CLI</option>`,
  ].join('');
  const sandboxOptions = SANDBOX_MODES.map((sb) => (
    `<option value="${esc(sb)}"${rule.sandbox === sb ? ' selected' : ''}>${esc(sb)}</option>`
  )).join('');
  const effortOptions = REASONING_EFFORT_VALUES.map((ef) => (
    `<option value="${esc(ef)}"${rule.reasoning_effort === ef ? ' selected' : ''}>${esc(ef || 'auto')}</option>`
  )).join('');
  const mismatch = isCodexProtocolMismatch(rule, state);

  return [
    `<form id="resp-rule-form" class="hub-editor-card" data-testid="resp-rule-form" data-is-new="${isNew ? '1' : '0'}">`,
    '  <div class="hub-editor-grid">',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleName'))}</span>`,
    `      <input type="text" name="name" class="ctrl-input" required value="${esc(rule.name)}" data-testid="resp-rule-name">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleOwner'))}</span>`,
    '      <select name="owner" class="ctrl-select" data-testid="resp-rule-owner">',
    `        <option value="antigravity"${rule.owner === 'antigravity' ? ' selected' : ''}>${esc(t('rolesOwnerAgy'))}</option>`,
    `        <option value="subagent"${rule.owner === 'subagent' ? ' selected' : ''}>${esc(t('rolesOwnerSubagent'))}</option>`,
    '      </select>',
    '    </label>',
    '    <label class="hub-field hub-field-span">',
    `      <span>${esc(t('rolesRuleDesc'))}</span>`,
    `      <input type="text" name="match_description" class="ctrl-input" required value="${esc(rule.match_description)}" data-testid="resp-rule-desc">`,
    '    </label>',
    '    <label class="hub-field hub-field-span">',
    `      <span>${esc(t('rolesRuleGlobs'))}</span>`,
    `      <input type="text" name="path_globs" class="ctrl-input mono" value="${esc(rule.path_globs.join(', '))}" placeholder="src/**, sidecars/**" data-testid="resp-rule-globs">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleBackend'))}</span>`,
    `      <select name="backend" class="ctrl-select" data-testid="resp-rule-backend">${backendOptions}</select>`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleGateway'))}</span>`,
    `      <select name="gateway_id" class="ctrl-select" data-testid="resp-rule-gateway">${gwOptions}</select>`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleModel'))}</span>`,
    `      <input type="text" name="model" class="ctrl-input mono" value="${esc(rule.model || '')}" placeholder="auto" data-testid="resp-rule-model">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleSandbox'))}</span>`,
    `      <select name="sandbox" class="ctrl-select" data-testid="resp-rule-sandbox">${sandboxOptions}</select>`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('rolesRuleEffort'))}</span>`,
    `      <select name="reasoning_effort" class="ctrl-select" data-testid="resp-rule-effort">${effortOptions}</select>`,
    '    </label>',
    '    <label class="hub-field hub-check-field">',
    `      <input type="checkbox" name="strict_guard" ${rule.strict_guard ? 'checked' : ''} data-testid="resp-rule-strict">`,
    `      <span>${esc(t('rolesRuleStrictGuard'))}</span>`,
    '    </label>',
    '    <label class="hub-field hub-field-span">',
    `      <span>${esc(t('rolesRuleNotes'))}</span>`,
    `      <input type="text" name="notes" class="ctrl-input" value="${esc(rule.notes || '')}" data-testid="resp-rule-notes">`,
    '    </label>',
    '  </div>',
    mismatch ? `<p class="warn-note">${WARN_SVG}<span>${esc(t('rolesCompatWarn'))}</span></p>` : '',
    '  <div class="hub-editor-actions">',
    `    <button type="submit" class="btn-xs btn-primary" data-testid="resp-rule-save"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesSaveRule'))}</button>`,
    `    <button type="button" class="quiet-btn" data-action="resp-cancel-edit" data-testid="resp-rule-cancel">${esc(t('close'))}</button>`,
    '  </div>',
    '</form>',
  ].filter(Boolean).join('\n');
}

function renderRuleRow(rule: ResponsibilityRule, idx: number, total: number, state: AppState, t: Translator): string {
  const isEditing = state.respEditingRule && !state.respIsNewRule && state.respEditingRule.id === rule.id;
  if (isEditing && state.respEditingRule) {
    return renderRuleEditor(state.respEditingRule, false, state, t);
  }
  const gw = rule.gateway_id
    ? state.gateways.find((g) => g.id === rule.gateway_id)?.name || rule.gateway_id
    : t('rolesGatewayDefault');
  const ownerBadge = rule.owner === 'antigravity'
    ? `<span class="hub-badge hub-badge-agy">${esc(t('rolesOwnerAgy'))}</span>`
    : `<span class="hub-badge hub-badge-subagent">${esc(t('rolesOwnerSubagent'))}</span>`;
  const backendBadge = rule.owner === 'subagent'
    ? `<span class="hub-badge mono">${esc(rule.backend === 'auto' ? 'auto' : rule.backend)}</span>`
    : '';
  const strictBadge = rule.strict_guard
    ? `<span class="hub-badge hub-badge-guard">${CHECK_SVG}<span>Guard</span></span>`
    : '';
  const globs = rule.path_globs.length
    ? `<div class="hub-rule-globs mono">${rule.path_globs.map((g) => `<code>${esc(g)}</code>`).join(' ')}</div>`
    : '';
  const mismatchWarn = isCodexProtocolMismatch(rule, state)
    ? `<p class="warn-note">${WARN_SVG}<span>${esc(t('rolesCompatWarn'))}</span></p>`
    : '';

  return [
    `<article class="hub-rule-card${rule.enabled ? '' : ' is-disabled'}" data-testid="resp-rule-${esc(rule.id)}">`,
    '  <div class="hub-rule-head">',
    '    <div class="hub-rule-title-wrap">',
    `      <input type="checkbox" class="hub-rule-toggle" data-action="resp-toggle-rule" data-rule-id="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''} aria-label="${esc(t('rolesRuleEnabled'))}">`,
    `      <strong class="hub-rule-name">${esc(rule.name)}</strong>`,
    `      ${ownerBadge}`,
    `      ${backendBadge}`,
    `      ${strictBadge}`,
    '    </div>',
    '    <div class="hub-rule-actions">',
    `      <button type="button" class="quiet-btn" data-action="resp-move-rule" data-dir="up" data-rule-id="${esc(rule.id)}"${idx === 0 || state.respSaving ? ' disabled' : ''}>${esc(t('rolesMoveUp'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="resp-move-rule" data-dir="down" data-rule-id="${esc(rule.id)}"${idx === total - 1 || state.respSaving ? ' disabled' : ''}>${esc(t('rolesMoveDown'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="resp-edit-rule" data-rule-id="${esc(rule.id)}"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesEditRule'))}</button>`,
    `      <button type="button" class="quiet-btn danger-text" data-action="resp-delete-rule" data-rule-id="${esc(rule.id)}" title="${esc(t('rolesDeleteRule'))}"${state.respSaving ? ' disabled' : ''}>${CROSS_SVG}</button>`,
    '    </div>',
    '  </div>',
    `  <p class="hub-rule-desc">${esc(rule.match_description)}</p>`,
    globs,
    '  <div class="hub-rule-meta">',
    rule.owner === 'subagent'
      ? `<span>${esc(t('rolesRuleGateway'))}: <b>${esc(gw)}</b></span><span>${esc(t('rolesRuleModel'))}: <b class="mono">${esc(rule.model || 'auto')}</b></span><span>${esc(t('rolesRuleSandbox'))}: <b class="mono">${esc(rule.sandbox)}</b></span><span>${esc(t('rolesRuleEffort'))}: <b class="mono">${esc(rule.reasoning_effort)}</b></span>`
      : `<span>${esc(rule.notes || t('rolesOwnerAgy'))}</span>`,
    '  </div>',
    mismatchWarn,
    '</article>',
  ].filter(Boolean).join('\n');
}

export function renderRolesPane(state: AppState, t: Translator): string {
  const cfg: ResponsibilityConfig | null = state.responsibilities;
  if (!cfg) {
    return `<section class="settings-sec" data-testid="roles-pane"><p class="meta">${esc(t('doctorLoading'))}</p></section>`;
  }

  const presetBtns = PRESETS.map((p) => (
    `<button type="button" class="seg-btn" data-action="resp-preset" data-preset="${p.id}" data-testid="resp-preset-${p.id}" aria-selected="${cfg.preset === p.id}"${state.respSaving ? ' disabled' : ''}>${esc(t(p.labelKey))}</button>`
  )).join('');

  const rules = [...cfg.rules].sort((a, b) => a.priority - b.priority);
  const rulesHtml = rules.map((r, i) => renderRuleRow(r, i, rules.length, state, t)).join('\n');
  const newEditor = state.respIsNewRule && state.respEditingRule
    ? renderRuleEditor(state.respEditingRule, true, state, t)
    : '';
  const noteHtml = state.respNote
    ? `<p class="${state.respNoteErr ? 'error' : 'ctrl-note'}" data-testid="resp-note">${esc(state.respNote)}</p>`
    : '';
  const previewHtml = state.respPreviewOpen && state.respPreview
    ? `<pre class="hub-preview-pre mono" data-testid="resp-preview-code">${esc(state.respPreview)}</pre>`
    : '';

  return [
    '<div class="hub-pane-wrap" data-testid="roles-pane">',
    '  <section class="settings-sec">',
    '    <div class="sec-head-row">',
    '      <div>',
    `        <h2>${esc(t('rolesTitle'))}</h2>`,
    `        <p class="meta">${esc(t('rolesSubtitle'))}</p>`,
    '      </div>',
    '      <div class="hub-head-actions">',
    `        <button type="button" class="quiet-btn" data-action="resp-toggle-preview" data-testid="resp-preview-toggle">${esc(state.respPreviewOpen ? t('rolesPreviewHide') : t('rolesPreviewToggle'))}</button>`,
    `        <button type="button" class="btn-xs" data-action="resp-new-rule" data-testid="resp-new-rule"${state.respSaving ? ' disabled' : ''}>${esc(t('rolesAddRule'))}</button>`,
    '      </div>',
    '    </div>',
    `    <div class="seg seg-4 hub-preset-seg" role="group" aria-label="${esc(t('rolesTitle'))}">${presetBtns}</div>`,
    '    <div class="hub-global-row">',
    '      <label class="hub-inline-ctrl">',
    `        <span>${esc(t('rolesGlobalDelegationModel'))}</span>`,
    '        <select id="resp-delegation-model" class="ctrl-select" data-testid="resp-delegation-model">',
    `          <option value="flash_lite"${cfg.default_delegation_model === 'flash_lite' ? ' selected' : ''}>flash_lite (Zero-waste)</option>`,
    `          <option value="flash"${cfg.default_delegation_model === 'flash' ? ' selected' : ''}>flash</option>`,
    `          <option value="inherit"${cfg.default_delegation_model === 'inherit' ? ' selected' : ''}>inherit</option>`,
    '        </select>',
    '      </label>',
    '      <label class="hub-inline-ctrl">',
    `        <span>${esc(t('rolesGlobalWaitMode'))}</span>`,
    '        <select id="resp-wait-mode" class="ctrl-select" data-testid="resp-wait-mode">',
    `          <option value="native_wait"${cfg.default_wait_mode === 'native_wait' ? ' selected' : ''}>${esc(t('rolesWaitCliExit'))}</option>`,
    `          <option value="mcp_wait"${cfg.default_wait_mode === 'mcp_wait' ? ' selected' : ''}>${esc(t('rolesWaitMcpBlocking'))}</option>`,
    '        </select>',
    '      </label>',
    '      <label class="hub-inline-ctrl">',
    `        <span>${esc(t('rolesFallbackOwner'))}</span>`,
    '        <select id="resp-fallback-owner" class="ctrl-select" data-testid="resp-fallback-owner">',
    `          <option value="antigravity"${cfg.fallback_owner === 'antigravity' ? ' selected' : ''}>${esc(t('rolesOwnerAgy'))}</option>`,
    `          <option value="subagent"${cfg.fallback_owner === 'subagent' ? ' selected' : ''}>${esc(t('rolesOwnerSubagent'))}</option>`,
    '        </select>',
    '      </label>',
    '    </div>',
    noteHtml,
    previewHtml,
    '  </section>',
    `  ${newEditor}`,
    `  <section class="hub-rules-list" data-testid="resp-rules-list">${rulesHtml}</section>`,
    '</div>',
  ].filter(Boolean).join('\n');
}
