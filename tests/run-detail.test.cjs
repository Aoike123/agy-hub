const assert = require('node:assert/strict');
const test = require('node:test');

test('a resumed session displays each warning, timeout and response in its own turn', async () => {
  const { buildDetailStreamItems } = await import('../sidecars/agy-hub/dist/web/views/run-detail.js');
  const { createTranslator } = await import('../sidecars/agy-hub/dist/web/i18n.js');
  const timeout = 'Execution timed out after 600s.';
  const first = { run_id: 'first', timestamp: '2026-12-01T10:00:00Z', status: 'timeout', duration_ms: 1200000,
    session_id: 'same-session', title: 'Initial task', prompt_preview: 'Initial task', error: timeout };
  const second = { ...first, run_id: 'second', timestamp: '2026-12-01T10:20:01Z', status: 'completed',
    duration_ms: 300000, title: 'Resume', prompt_preview: 'Resume', error: '' };
  const warning = { seq: 2, kind: 'warning', raw_type: 'item.completed:error', text: 'Under-development features enabled: prefer_mxc.' };
  const state = {
    lang: 'en', selectedRunId: 'second', gateways: [], expandedPrompts: new Set(),
    sessions: [{ session_key: 'session:codex:same-session', latest_run_id: 'second', runs: [first, second] }],
    detailCache: new Map([
      ['first', { run: { ...first, status: 'running', error: '', duration_ms: 0 }, events: [
        { seq: 1, kind: 'prompt', text: 'Initial task' }, warning,
      ], workedBlocks: [] }],
      ['second', { run: second, events: [
        { seq: 1, kind: 'prompt', text: 'Resume' }, warning, { seq: 3, kind: 'message', text: 'Finished the resumed task.' },
      ], workedBlocks: [] }],
    ]),
  };
  const render = () => buildDetailStreamItems(state, createTranslator('en')).items.map((item) => item.html).join('\n');
  const html = render();
  assert.match(html, /Total duration[^<]*<span[^>]*>25m/);
  const firstTurn = html.slice(html.indexOf('Turn 1'), html.indexOf('Turn 2'));
  const secondTurn = html.slice(html.indexOf('Turn 2'));
  assert.match(firstTurn, /Timed out/);
  assert.match(firstTurn, /20m/);
  assert.match(firstTurn, /stream-warning[^>]*>[^<]*Under-development/);
  assert.match(firstTurn, /stream-error[^>]*>Execution timed out after 600s\./);
  assert.match(secondTurn, /Done/);
  assert.match(secondTurn, /5m/);
  assert.match(secondTurn, /Finished the resumed task/);
  assert.doesNotMatch(secondTurn, /stream-error|Execution timed out/);
  assert.doesNotMatch(html, /live-indicator/);

  state.detailCache.get('first').events.push({ seq: 3, kind: 'error', text: timeout });
  assert.equal(render().split(timeout).length - 1, 1, 'a terminal error already in the stream appears once');
});
