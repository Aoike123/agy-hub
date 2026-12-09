import { esc } from '../api.js';
import type { Translator } from '../i18n.js';
import type { AppState, ResponsibilityConfig, UserGuidelinesConfig } from '../types.js';

export const USER_GUIDELINES_MAX_CHARS = 4000;

export function renderUserGuidelinesBox(
  cfg: ResponsibilityConfig,
  state: AppState,
  t: Translator,
): string {
  const guidelines: UserGuidelinesConfig = cfg.user_guidelines || { enabled: false, text: '' };
  const enabled = Boolean(guidelines.enabled);
  const disabledAttr = state.respSaving ? ' disabled' : '';
  const draftVal = state.respGuidelinesDraft !== undefined
    ? state.respGuidelinesDraft
    : (guidelines.text || '');

  const bodyHtml = !enabled
    ? `  <p class="usage-priority-desc">${esc(t('guidelinesDisabledHint'))}</p>`
    : [
        `  <p class="ctrl-hint" style="margin-bottom:6px;">${esc(t('guidelinesStackHint'))}</p>`,
        `  <textarea id="resp-guidelines-textarea" class="lane-editor-textarea resp-baseline-textarea" rows="4" maxlength="${USER_GUIDELINES_MAX_CHARS}" placeholder="${esc(t('guidelinesPh'))}" data-testid="resp-guidelines-textarea"${disabledAttr}>${esc(draftVal)}</textarea>`,
        '  <div class="resp-baseline-acts">',
        `    <span id="resp-guidelines-count" class="resp-baseline-count num" data-testid="resp-guidelines-count">${draftVal.length} / ${USER_GUIDELINES_MAX_CHARS}</span>`,
        `    <button type="button" class="quiet-btn" data-action="resp-guidelines-clear" data-testid="resp-guidelines-clear"${disabledAttr}>${esc(t('guidelinesClear'))}</button>`,
        `    <button type="button" class="btn-xs btn-primary" data-action="resp-guidelines-save" data-testid="resp-guidelines-save"${disabledAttr}>${esc(t('guidelinesSave'))}</button>`,
        '  </div>',
      ].join('\n');

  return [
    '<div class="usage-priority-box resp-baseline-box" data-testid="resp-guidelines-box">',
    '  <div class="usage-priority-head">',
    `    <span class="usage-priority-lbl">${esc(t('guidelinesTitle'))}</span>`,
    `    <button type="button" class="wake-toggle" role="switch" aria-checked="${enabled}" aria-label="${esc(t('guidelinesEnableAria'))}" data-action="resp-guidelines-toggle" data-testid="resp-guidelines-toggle"${disabledAttr}>`,
    '      <span class="switch-track" aria-hidden="true"></span>',
    '    </button>',
    '  </div>',
    bodyHtml,
    '</div>',
  ].join('\n');
}
