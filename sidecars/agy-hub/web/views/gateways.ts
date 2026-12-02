import { esc } from '../api.js';
import { type Translator } from '../i18n.js';
import { CHECK_SVG, CROSS_SVG } from '../icons.js';
import type { AppState, GatewayProtocol, MaskedGatewayProfile } from '../types.js';

const PROTOCOLS: Array<{ id: GatewayProtocol; label: string }> = [
  { id: 'native-oauth', label: 'Native Codex OAuth' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'openai-completions', label: 'OpenAI Completions' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' },
];

function renderGatewayEditor(state: AppState, t: Translator): string {
  const ed = state.gatewayEditing;
  if (!ed) return '';
  const isNew = Boolean(ed.isNew);
  const protoOpts = PROTOCOLS.map((p) => (
    `<option value="${p.id}"${ed.protocol === p.id ? ' selected' : ''}>${esc(p.label)}</option>`
  )).join('');
  const authOpts = [
    `<option value="secret"${(ed.auth_type || 'secret') === 'secret' ? ' selected' : ''}>API Key (secrets.json)</option>`,
    `<option value="native"${ed.auth_type === 'native' ? ' selected' : ''}>Native OAuth</option>`,
    `<option value="env"${ed.auth_type === 'env' ? ' selected' : ''}>Environment Variable</option>`,
  ].join('');
  const prefOpts = [
    `<option value="auto"${(ed.preferred_backend || 'auto') === 'auto' ? ' selected' : ''}>Auto</option>`,
    `<option value="codex"${ed.preferred_backend === 'codex' ? ' selected' : ''}>Codex CLI</option>`,
    `<option value="dsh"${ed.preferred_backend === 'dsh' ? ' selected' : ''}>Minimal DSH CLI</option>`,
  ].join('');
  const modelsStr = Array.isArray(ed.models) ? ed.models.join(', ') : '';

  return [
    `<form id="gateway-editor-form" class="hub-editor-card" data-testid="gateway-editor-form" data-is-new="${isNew ? '1' : '0'}">`,
    '  <div class="hub-editor-grid">',
    '    <label class="hub-field">',
    `      <span>${esc(t('gatewayIdLbl'))}</span>`,
    `      <input type="text" name="id" class="ctrl-input mono" required ${isNew ? '' : 'readonly '}value="${esc(ed.id || '')}" placeholder="openai-gateway" data-testid="gw-edit-id">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('gatewayNameLbl'))}</span>`,
    `      <input type="text" name="name" class="ctrl-input" required value="${esc(ed.name || '')}" data-testid="gw-edit-name">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('gatewayProtocolLbl'))}</span>`,
    `      <select name="protocol" class="ctrl-select" data-testid="gw-edit-protocol">${protoOpts}</select>`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('gatewayAuthTypeLbl'))}</span>`,
    `      <select name="auth_type" class="ctrl-select" data-testid="gw-edit-auth">${authOpts}</select>`,
    '    </label>',
    '    <label class="hub-field hub-field-span">',
    `      <span>${esc(t('gatewayBaseUrlLbl'))}</span>`,
    `      <input type="url" name="base_url" class="ctrl-input mono" value="${esc(ed.base_url || '')}" placeholder="https://api.openai.com/v1" data-testid="gw-edit-url">`,
    '    </label>',
    '    <label class="hub-field hub-field-span">',
    `      <span>${esc(t('gatewaySecretLbl'))}</span>`,
    `      <input type="password" name="api_key" class="ctrl-input mono" autocomplete="off" value="" placeholder="${esc(ed.secret_masked || 'sk-...')}" data-testid="gw-edit-secret">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('gatewayDefaultModelLbl'))}</span>`,
    `      <input type="text" name="default_model" class="ctrl-input mono" value="${esc(ed.default_model || '')}" placeholder="gpt-5.4" data-testid="gw-edit-default-model">`,
    '    </label>',
    '    <label class="hub-field">',
    `      <span>${esc(t('gatewayPreferredBackendLbl'))}</span>`,
    `      <select name="preferred_backend" class="ctrl-select" data-testid="gw-edit-backend">${prefOpts}</select>`,
    '    </label>',
    '    <label class="hub-field hub-field-span">',
    `      <span>${esc(t('gatewayModelsLbl'))}</span>`,
    `      <input type="text" name="models" class="ctrl-input mono" value="${esc(modelsStr)}" placeholder="gpt-5.4, deepseek-reasoner" data-testid="gw-edit-models">`,
    '    </label>',
    '  </div>',
    '  <div class="hub-editor-actions">',
    `    <button type="submit" class="btn-xs btn-primary" data-testid="gw-edit-save">${esc(t('gatewaySaveBtn'))}</button>`,
    `    <button type="button" class="quiet-btn" data-action="gw-cancel-edit">${esc(t('close'))}</button>`,
    '  </div>',
    '</form>',
  ].join('\n');
}

function renderGatewayRow(gw: MaskedGatewayProfile, isDefault: boolean, state: AppState, t: Translator): string {
  const isTesting = state.gatewayTestingId === gw.id;
  const testRes = state.gatewayTestResult && state.gatewayTestResult.gateway_id === gw.id
    ? state.gatewayTestResult
    : null;
  const testHtml = testRes
    ? `<p class="${testRes.ok ? 'ctrl-note' : 'error'}">${esc(testRes.ok ? t('gatewayTestOk', testRes.latency_ms, testRes.models.length) : t('gatewayTestErr', testRes.error))}</p>`
    : '';

  return [
    `<article class="hub-card" data-testid="gw-card-${esc(gw.id)}">`,
    '  <div class="hub-rule-head">',
    '    <div class="hub-rule-title-wrap">',
    `      <strong>${esc(gw.name)}</strong>`,
    isDefault ? `<span class="hub-badge hub-badge-subagent">${CHECK_SVG}<span>${esc(t('gatewayDefaultBadge'))}</span></span>` : '',
    `      <span class="hub-badge mono">${esc(gw.protocol)}</span>`,
    gw.has_secret ? `<span class="hub-badge mono">${esc(gw.secret_masked || '••••')}</span>` : '',
    '    </div>',
    '    <div class="hub-rule-actions">',
    !isDefault ? `<button type="button" class="quiet-btn" data-action="gw-set-default" data-gw-id="${esc(gw.id)}" data-testid="gw-default-${esc(gw.id)}">${esc(t('gatewayDefaultBtn'))}</button>` : '',
    `      <button type="button" class="quiet-btn" data-action="gw-test" data-gw-id="${esc(gw.id)}" data-testid="gw-test-${esc(gw.id)}"${isTesting ? ' disabled' : ''}>${esc(isTesting ? t('gatewayTestingBtn') : t('gatewayTestBtn'))}</button>`,
    `      <button type="button" class="quiet-btn" data-action="gw-edit" data-gw-id="${esc(gw.id)}" data-testid="gw-edit-${esc(gw.id)}">${esc(t('gatewayEditBtn'))}</button>`,
    gw.id !== 'codex-native' ? `<button type="button" class="quiet-btn danger-text" data-action="gw-delete" data-gw-id="${esc(gw.id)}" data-testid="gw-delete-${esc(gw.id)}">${CROSS_SVG}</button>` : '',
    '    </div>',
    '  </div>',
    '  <div class="hub-rule-meta">',
    gw.base_url ? `<span>URL: <code class="mono">${esc(gw.base_url)}</code></span>` : '',
    gw.default_model ? `<span>${esc(t('gatewayDefaultModelLbl'))}: <code class="mono">${esc(gw.default_model)}</code></span>` : '',
    `<span>${esc(t('gatewayPreferredBackendLbl'))}: <b>${esc(gw.preferred_backend || 'auto')}</b></span>`,
    '  </div>',
    testHtml,
    '</article>',
  ].filter(Boolean).join('\n');
}

export function renderGatewaysSection(state: AppState, t: Translator): string {
  const rows = state.gateways.map((gw) => renderGatewayRow(gw, gw.id === state.defaultGatewayId, state, t)).join('\n');
  const noteHtml = state.gatewayNote
    ? `<p class="${state.gatewayNoteErr ? 'error' : 'ctrl-note'}" data-testid="gw-note">${esc(state.gatewayNote)}</p>`
    : '';
  return [
    '<section class="pane-sec" data-testid="gateways-section">',
    '  <div class="sec-head-row">',
    '    <div>',
    `      <h2>${esc(t('gatewaysTitle'))}</h2>`,
    `      <p class="meta">${esc(t('gatewaysSubtitle'))}</p>`,
    '    </div>',
    `    <button type="button" class="btn-xs" data-action="gw-new" data-testid="gw-add-btn">${esc(t('gatewayAddBtn'))}</button>`,
    '  </div>',
    noteHtml,
    renderGatewayEditor(state, t),
    `  <div class="hub-card-list">${rows}</div>`,
    '</section>',
  ].filter(Boolean).join('\n');
}
