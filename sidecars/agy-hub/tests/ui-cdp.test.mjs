import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { findChrome, launchChromeCdp } from './helpers/cdp-harness.mjs';
import {
  REPO_ROOT,
  canLoopback,
  createSandbox,
  startSidecar,
} from './helpers/sidecar-harness.mjs';

function createFakeCodexBin(binDir, { ok = true } = {}) {
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const filePath = join(binDir, ok ? 'codex.cmd' : 'codex-bad.cmd');
    const script = ok
      ? [
          '@echo off',
          'if "%1"=="--version" (',
          '  echo codex-cli 0.169.0',
          '  exit /b 0',
          ')',
          'if "%1"=="login" if "%2"=="status" (',
          '  echo Logged in using ChatGPT',
          '  exit /b 0',
          ')',
          'exit /b 0',
          '',
        ].join('\r\n')
      : [
          '@echo off',
          'if "%1"=="--version" (',
          '  echo codex-cli 0.169.0',
          '  exit /b 0',
          ')',
          'if "%1"=="login" if "%2"=="status" (',
          '  echo Not logged in >&2',
          '  exit /b 1',
          ')',
          'exit /b 1',
          '',
        ].join('\r\n');
    writeFileSync(filePath, script, 'utf8');
    return filePath;
  }

  const filePath = join(binDir, ok ? 'codex' : 'codex-bad');
  const script = ok
    ? '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.169.0"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Logged in using ChatGPT"; exit 0; fi\n'
    : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.169.0"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Not logged in" >&2; exit 1; fi\n';
  writeFileSync(filePath, script, 'utf8');
  chmodSync(filePath, 0o755);
  return filePath;
}

function initFixtureRepo(repoDir) {
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'src/app.ts'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
    writeFileSync(join(repoDir, 'src', 'app.ts'), 'export const v = 2;\nexport const ok = true;\n', 'utf8');
    writeFileSync(join(repoDir, 'src', 'controls.ts'), 'export const panel = true;\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

const catalogModels = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna'];
const fullEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const lunaEfforts = fullEfforts.filter(effort => effort !== 'ultra');

function seedModelsCatalog(sb) {
  const models = catalogModels.map((slug, i) => ({
    slug, priority: i + 1, visibility: 'list',
    supported_reasoning_levels: (slug === 'gpt-6-luna' ? lunaEfforts : fullEfforts).map(effort => ({ effort })),
  }));
  models.push({ slug: 'hidden-fixture', priority: 0, visibility: 'hide' });
  writeFileSync(join(sb.codexHome, 'models_cache.json'), JSON.stringify({ models }));
}

async function assertChoices(cdp, selector, attribute, expected, includeEmpty = true) {
  const choices = await cdp.evalJson(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}),
    el => el.getAttribute(${JSON.stringify(attribute)}))`);
  assert.deepEqual(choices, includeEmpty ? ['', ...expected] : expected);
}

function seedUiFixtures(sb, repoDir) {
  seedModelsCatalog(sb);
  const dir = join(sb.codexHome, 'sessions');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const rows = [{ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }];
  for (const [daysAgo, input] of [[120, 10], [40, 20], [0, 50]]) {
    const time = now - daysAgo * 86400000;
    rows.push({ type: 'event_msg', timestamp: new Date(time).toISOString(), payload: {
      type: 'token_count', info: { total_token_usage: { input_tokens: input } },
      rate_limits: { plan_type: 'pro', primary: { used_percent: 25, window_minutes: 10080, resets_at: Math.floor(time / 1000) + 86400 },
        secondary: { used_percent: 50, window_minutes: 300, resets_at: Math.floor(time / 1000) + 3600 } },
    } });
  }
  writeFileSync(join(dir, 'rollout-ui.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  writeFileSync(
    join(sb.dataDir, 'conversations.json'),
    JSON.stringify({
      'conv-cdp-1': { title: 'Upgrade Sidecar UI', project_name: 'agy-hub' },
      'conv-other-99': { title: 'Fix Auth Race Condition', project_name: 'auth-service' },
    }),
    'utf8'
  );

  writeFileSync(
    join(sb.dataDir, 'update-cache.json'),
    JSON.stringify({
      latest_version: '9.9.9',
      release_url: 'https://github.com/Aoike123/agy-hub/releases/tag/v9.9.9',
      published_at: '2026-11-30T00:00:00Z',
      notes_summary: 'Simulated newer release',
      source: 'github_release',
      checked_at: new Date().toISOString(),
    }),
    'utf8'
  );

  writeFileSync(
    join(sb.codexHome, 'config.toml'),
    'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "medium"\n',
    'utf8'
  );

  const historyLines = [
    JSON.stringify({
      schema_version: 1,
      event: 'run.finished',
      run_id: 'run-a1',
      timestamp: '2026-11-30T03:00:00Z',
      finished_at: '2026-11-30T03:00:03Z',
      duration_ms: 3200,
      status: 'completed',
      source: 'teamwork',
      title: 'Initial investigation',
      prompt_preview: 'Investigate sidecar routes',
      cd: repoDir,
      conversation_id: 'conv-cdp-1',
      session_id: 'sess-multi-01',
      is_continuation: false,
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'high',
      sandbox: 'read-only',
      changed_files: [],
      changed_files_count: 0,
      summary: 'Explored backend endpoints.',
      events_file: 'runs/run-a1.jsonl',
      usage: { input_tokens: 4000, cached_input_tokens: 2000, output_tokens: 300, reasoning_output_tokens: 100 },
    }),
    JSON.stringify({
      schema_version: 1,
      event: 'run.finished',
      run_id: 'run-a2',
      timestamp: '2026-11-30T03:05:00Z',
      finished_at: '2026-11-30T03:05:05Z',
      duration_ms: 4800,
      status: 'completed',
      source: 'teamwork',
      title: 'Implement controls <img src=x onerror="window.__xssFired=1">',
      title_source: 'explicit',
      prompt_preview: 'Implement Master-Detail controls',
      cd: repoDir,
      conversation_id: 'conv-cdp-1',
      session_id: 'sess-multi-01',
      is_continuation: true,
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'high',
      sandbox: 'workspace-write',
      changed_files: [
        'M src/app.ts',
        '?? src/controls.ts',
      ],
      changed_files_count: 2,
      summary: 'Updated controls and tree views.',
      events_file: 'runs/run-a2.jsonl',
      usage: { input_tokens: 6000, cached_input_tokens: 4000, output_tokens: 500, reasoning_output_tokens: 200 },
    }),
    JSON.stringify({
      schema_version: 1,
      event: 'run.finished',
      run_id: 'run-b1',
      timestamp: '2026-11-30T03:02:00Z',
      finished_at: '2026-11-30T03:02:02Z',
      duration_ms: 1500,
      status: 'error',
      source: 'codex',
      title: 'Other chat failing run',
      cd: repoDir,
      conversation_id: 'conv-other-99',
      session_id: 'sess-err-02',
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      sandbox: 'read-only',
      error: 'Stream disconnected',
      events_file: 'runs/run-b1.jsonl',
    }),
    JSON.stringify({
      schema_version: 1,
      event: 'run.started',
      run_id: 'run-live-03',
      timestamp: new Date().toISOString(),
      source: 'codex',
      title: 'Live streaming run',
      prompt_preview: 'Stream live events',
      cd: repoDir,
      conversation_id: 'conv-cdp-1',
      session_id: 'sess-live-03',
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      sandbox: 'workspace-write',
      events_file: 'runs/run-live-03.jsonl',
    }),
  ];
  writeFileSync(join(sb.dataDir, 'history.jsonl'), historyLines.join('\n') + '\n', 'utf8');

  writeFileSync(
    join(sb.runsDir, 'run-a2.jsonl'),
    [
      JSON.stringify({ seq: 1, ts: '2026-11-30T03:05:00Z', kind: 'prompt', text: 'Implement Master-Detail controls' }),
      JSON.stringify({ seq: 2, ts: '2026-11-30T03:05:01Z', kind: 'reasoning', phase_id: 'p1', duration_ms: 900, title: 'Reasoning', text: '**Reviewing control layout**' }),
      JSON.stringify({ seq: 3, ts: '2026-11-30T03:05:02Z', kind: 'step', phase_id: 'p1', duration_ms: 1300, title: 'Reading types' }),
      JSON.stringify({ seq: 4, ts: '2026-11-30T03:05:03Z', kind: 'command', phase_id: 'p1', duration_ms: 0, command: 'npm run build' }),
      JSON.stringify({ seq: 5, ts: '2026-11-30T03:05:03Z', kind: 'command', phase_id: 'p1', duration_ms: 0, command: 'npm run lint' }),
      JSON.stringify({ seq: 6, ts: '2026-11-30T03:05:04Z', kind: 'command_output', phase_id: 'p1', duration_ms: 1800, command: 'npm run build', text: 'Compiled successfully', exit_code: 0 }),
      JSON.stringify({ seq: 7, ts: '2026-11-30T03:05:04Z', kind: 'command_output', phase_id: 'p1', duration_ms: 600, command: 'npm run lint', text: '1 warning', exit_code: 1 }),
      JSON.stringify({ seq: 8, ts: '2026-11-30T03:05:04Z', kind: 'reconnect', text: 'Reconnecting stream (attempt 1/3)...' }),
      JSON.stringify({
        seq: 9,
        ts: '2026-11-30T03:05:05Z',
        kind: 'message',
        text: '## Summary\n\n| File | State |\n| --- | --- |\n| src/app.ts | updated |\n\nUpdated `src/app.ts` and controls. Safe literal: <script>window.__xssFired=2</script>',
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  writeFileSync(
    join(sb.runsDir, 'run-b1.jsonl'),
    [
      JSON.stringify({ seq: 1, ts: '2026-11-30T03:02:00Z', kind: 'prompt', text: 'Check error path' }),
      JSON.stringify({ seq: 2, ts: '2026-11-30T03:02:02Z', kind: 'error', text: 'Stream disconnected' }),
    ].join('\n') + '\n',
    'utf8'
  );

  writeFileSync(
    join(sb.runsDir, 'run-live-03.jsonl'),
    [
      JSON.stringify({ seq: 1, ts: '2026-11-30T03:08:00Z', kind: 'prompt', text: 'Run live stream' }),
      JSON.stringify({ seq: 2, ts: '2026-11-30T03:08:01Z', kind: 'step', phase_id: 'live-p1', duration_ms: 2000, title: 'Scanning workspace' }),
    ].join('\n') + '\n',
    'utf8'
  );
}

test('UI CDP: Scope filtering, live incremental stream + selection preservation, merged command, diff drawer, followup, stats, i18n, responsive', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome executable not found on host');
    return;
  }
  if (!(await canLoopback())) {
    t.skip('Loopback TCP unavailable for Chrome CDP');
    return;
  }

  const sb = createSandbox('agy-ui-cdp-main-');
  const fakeCodex = createFakeCodexBin(join(sb.root, 'bin'), { ok: true });
  const repoDir = join(sb.root, 'repo');
  const hasGit = initFixtureRepo(repoDir);
  const sentLogPath = join(sb.root, 'sent-messages.jsonl');
  seedUiFixtures(sb, repoDir);

  const sidecar = await startSidecar({
    captureLaunches: true,
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
      AGY_HUB_CODEX_BIN: fakeCodex,
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'cdp-secret-token',
      E2E_SENT_LOG: sentLogPath,
    },
    preloadConfig: {
      conversationId: 'conv-cdp-1',
      workspaceUris: [pathToFileURL(repoDir).href],
    },
  });

  const cdp = await launchChromeCdp({
    chromePath,
    url: `http://127.0.0.1:${sidecar.port}/`,
    viewport: { width: 1080, height: 800 },
    initScript: "try { localStorage.clear(); } catch (e) {}",
  });

  try {
    // 1. Doctor Green badge, CLI version, update banner prompt + dismiss, & master footer pinned to bottom
    await cdp.waitFor('document.querySelector(\'[data-testid="doctor-badge"]\')?.getAttribute("data-status") === "ok"');
    const stripText = await cdp.evalJson('document.querySelector(\'[data-testid="controls-panel"]\').textContent');
    assert.match(stripText, /Codex 0\.169\.0/i);

    await cdp.waitFor('!document.querySelector(\'[data-testid="update-banner"]\').hidden');
    const updText = await cdp.evalJson('document.querySelector(\'[data-testid="update-banner"]\').textContent');
    assert.match(updText, /9\.9\.9/);
    await cdp.evalJson('document.querySelector(\'[data-testid="update-dismiss-btn"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="update-banner"]\').hidden');

    const footerBox = await cdp.evalJson(`(() => {
      const m = document.querySelector('.master-pane')?.getBoundingClientRect();
      const f = document.getElementById('region-live-footer')?.getBoundingClientRect();
      return m && f ? { masterBottom: m.bottom, footerBottom: f.bottom, footerHeight: f.height } : null;
    })()`);
    assert.ok(footerBox, 'Expected master-pane and #region-live-footer rects');
    assert.ok(
      Math.abs(footerBox.masterBottom - footerBox.footerBottom) <= 2,
      `Expected master footer anchored to bottom (${footerBox.masterBottom} vs ${footerBox.footerBottom})`
    );

    // 2. Default scope is 'conversation' -> shows active Antigravity chat bar, sess-multi-01 & sess-live-03, hides conv-other-99
    await cdp.waitFor('document.querySelector(\'[data-testid="scope-conversation"]\')?.getAttribute("aria-selected") === "true"');
    const activeConvText = await cdp.evalJson('document.querySelector(\'[data-testid="agy-conv-context"]\')?.textContent || ""');
    assert.match(activeConvText, /Upgrade Sidecar UI/);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="session-session:codex:sess-multi-01"]\'))'), true);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="session-session:codex:sess-err-02"]\'))'), false);
    const convGeom = await cdp.evalJson(`(() => {
      const container = document.querySelector('#region-session-list')?.getBoundingClientRect();
      const row = document.querySelector('[data-session-row="session:codex:sess-multi-01"]')?.getBoundingClientRect();
      const list = document.querySelector('#region-session-list .session-list');
      const head = document.querySelector('[data-testid="agy-conv-context"]')?.getBoundingClientRect();
      return container && row && list && head
        ? { left: row.left, top: row.top - container.top, clientWidth: list.clientWidth, headH: head.height }
        : null;
    })()`);
    assert.ok(convGeom && convGeom.headH >= 30, `Expected conversation bar height >= 30, got ${JSON.stringify(convGeom)}`);

    // Switch to All -> groups sessions by Project -> Antigravity conversation -> Session with nested indentation (current pinned first)
    await cdp.evalJson('document.querySelector(\'[data-testid="scope-all"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="project-group-auth-service"]\'))');
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="project-group-agy-hub"]\'))'), true);
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="conv-group-conv-cdp-1"]\').textContent'), /Upgrade Sidecar UI/);
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="conv-group-conv-other-99"]\').textContent'), /Fix Auth Race Condition/);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="session-session:codex:sess-err-02"]\'))'), true);
    const allTreeGeom = await cdp.evalJson(`(() => {
      const proj = document.querySelector('[data-testid="project-group-agy-hub"] > .project-group-head')?.getBoundingClientRect();
      const conv = document.querySelector('[data-testid="conv-group-conv-cdp-1"] > .conv-group-head')?.getBoundingClientRect();
      const sess = document.querySelector('[data-session-row="session:codex:sess-multi-01"]')?.getBoundingClientRect();
      return proj && conv && sess ? { projLeft: proj.left, projH: proj.height, convLeft: conv.left, convH: conv.height, sessLeft: sess.left } : null;
    })()`);
    assert.ok(allTreeGeom && allTreeGeom.convLeft > allTreeGeom.projLeft + 8, `Expected conv group indented under project: ${JSON.stringify(allTreeGeom)}`);
    assert.ok(allTreeGeom.sessLeft > allTreeGeom.convLeft + 8, `Expected session indented under conv group: ${JSON.stringify(allTreeGeom)}`);
    assert.ok(allTreeGeom.projH >= 30 && allTreeGeom.convH >= 30, `Expected group headers >= 30px tall: ${JSON.stringify(allTreeGeom)}`);
    // Toggle project group collapse/expand
    await cdp.evalJson('document.querySelector(\'[data-testid="project-group-auth-service"] > .project-group-head\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="session-session:codex:sess-err-02"]\')');
    await cdp.evalJson('document.querySelector(\'[data-testid="project-group-auth-service"] > .project-group-head\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="session-session:codex:sess-err-02"]\'))');
    // Switch to Workspace -> groups by conversation with nested indentation, then back to Conversation
    await cdp.evalJson('document.querySelector(\'[data-testid="scope-workspace"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="conv-group-conv-cdp-1"]\')) && !document.querySelector(\'[data-testid="project-group-agy-hub"]\')');
    const wsTreeGeom = await cdp.evalJson(`(() => {
      const container = document.querySelector('#region-session-list')?.getBoundingClientRect();
      const conv = document.querySelector('[data-testid="conv-group-conv-cdp-1"] > .conv-group-head')?.getBoundingClientRect();
      const sess = document.querySelector('[data-session-row="session:codex:sess-multi-01"]')?.getBoundingClientRect();
      const list = document.querySelector('#region-session-list .session-list');
      return container && conv && sess && list
        ? { convLeft: conv.left, convH: conv.height, sessLeft: sess.left, sessTop: sess.top - container.top, clientWidth: list.clientWidth }
        : null;
    })()`);
    assert.ok(wsTreeGeom && wsTreeGeom.sessLeft > wsTreeGeom.convLeft + 8, `Expected session indented under conv in workspace scope: ${JSON.stringify(wsTreeGeom)}`);
    assert.ok(wsTreeGeom.convH >= 30, `Expected workspace conv head >= 30px tall: ${JSON.stringify(wsTreeGeom)}`);
    assert.ok(Math.abs(wsTreeGeom.sessLeft - convGeom.left) <= 1, `Expected stable left across scope switch: ${convGeom.left} vs ${wsTreeGeom.sessLeft}`);
    assert.ok(Math.abs(wsTreeGeom.sessTop - convGeom.top) <= 1, `Expected stable top across scope switch: ${convGeom.top} vs ${wsTreeGeom.sessTop}`);
    assert.ok(Math.abs(wsTreeGeom.clientWidth - convGeom.clientWidth) <= 1, `Expected stable clientWidth across scope switch: ${convGeom.clientWidth} vs ${wsTreeGeom.clientWidth}`);
    await cdp.evalJson('document.querySelector(\'[data-testid="scope-conversation"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="session-session:codex:sess-err-02"]\')');

    // 3. Multi-turn SESSION_ID stays a single flat session row (no nested sub-task cards)
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="session-session:codex:sess-multi-01"]\'))');
    assert.equal(await cdp.evalJson('document.querySelectorAll(".turn-children, [data-testid^=\\"turn-\\"]").length'), 0);
    const multiSessionSub = await cdp.evalJson('document.querySelector(\'[data-testid="session-session:codex:sess-multi-01"] .session-sub\')?.textContent || ""');
    assert.match(multiSessionSub, /2 turns/);
    const sessionRowHeight = await cdp.evalJson('document.querySelector(\'[data-session-row="session:codex:sess-multi-01"]\').getBoundingClientRect().height');
    assert.ok(sessionRowHeight >= 44, `Expected tall two-line session card >= 44px, got ${sessionRowHeight}`);

    // 4. Live 700ms incremental polling, in-place 1s timer tick (no row rebuild), pill strip, auto-scroll & selection preservation
    await cdp.evalJson('document.querySelector(\'[data-run-id="run-live-03"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="worked-block"]\')?.textContent.includes("2s")');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="live-indicator"]\'))');

    assert.equal(await cdp.evalJson('document.querySelectorAll(\'[data-testid="controls-panel"] select\').length'), 0);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="active-strip"]\'))'), false);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="running-hint"]\'))'), true);

    // Quick-switch popover keeps strip height invariant (flash replaces badge in place)
    const stripHeightBefore = await cdp.evalJson('document.querySelector(\'[data-testid="controls-panel"]\').getBoundingClientRect().height');
    await cdp.evalJson('document.querySelector(\'[data-testid="quick-effort-trigger"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="quick-effort-menu"]\'))');
    await assertChoices(cdp, '[data-quick-effort]', 'data-quick-effort', fullEfforts);
    await cdp.evalJson('document.querySelector(\'[data-quick-effort="ultra"]\').click()');
    await cdp.waitFor('/Switched|已切换/.test(document.querySelector(\'[data-testid="strip-config-note"]\')?.textContent || "")');
    const stripHeightFlash = await cdp.evalJson('document.querySelector(\'[data-testid="controls-panel"]\').getBoundingClientRect().height');
    assert.ok(Math.abs(stripHeightFlash - stripHeightBefore) <= 1, `Expected strip height unchanged, got ${stripHeightBefore} vs ${stripHeightFlash}`);

    const rowDur0 = await cdp.evalJson(`(() => {
      window.__liveRowRef = document.querySelector('[data-session-row="session:codex:sess-live-03"]');
      const multiLi = document.querySelector('[data-session-key="session:codex:sess-multi-01"]');
      if (multiLi) multiLi.__keep = 1;
      window.__multiLiRef = multiLi;
      return window.__liveRowRef?.querySelector('.live-dur')?.textContent || '';
    })()`);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-session-key="session:codex:sess-multi-01"] [data-relative-ts]\'))'), true);
    const durT0 = await cdp.evalJson('document.querySelector(\'[data-testid="detail-meta"]\')?.textContent || ""');
    await new Promise((r) => setTimeout(r, 2200));
    await cdp.evalJson('document.querySelector(\'[data-testid="refresh-btn"]\').click()');
    await new Promise((r) => setTimeout(r, 1000));
    const durT1 = await cdp.evalJson('document.querySelector(\'[data-testid="detail-meta"]\')?.textContent || ""');
    assert.notEqual(durT1, durT0, `Expected live running duration to advance after 2.2s (was ${durT0})`);
    const rowStable = await cdp.evalJson(`(() => {
      const cur = document.querySelector('[data-session-row="session:codex:sess-live-03"]');
      const multiLi = document.querySelector('[data-session-key="session:codex:sess-multi-01"]');
      return {
        sameNode: cur === window.__liveRowRef,
        sameMultiLi: multiLi === window.__multiLiRef && multiLi?.__keep === 1,
        dur: cur?.querySelector('.live-dur')?.textContent || '',
      };
    })()`);
    assert.equal(rowStable.sameNode, true, 'Expected 1s timer tick to update duration in place without rebuilding session row');
    assert.equal(rowStable.sameMultiLi, true, 'Expected list row DOM identity (__keep) to survive list polls');
    assert.notEqual(rowStable.dur, rowDur0, `Expected session row .live-dur to advance (was ${rowDur0})`);

    assert.equal(
      await cdp.evalJson("document.querySelector('#followup-input').placeholder"),
      'Codex is replying — messages you send now are queued and sent when this turn ends'
    );
    assert.equal(
      await cdp.evalJson("!document.querySelector('#followup-input').disabled && Boolean(document.querySelector('[data-testid=followup-box] [data-testid=cancel-run-btn]')) && Boolean(document.querySelector('[data-testid=followup-box] [data-testid=queue-followup-btn]')) && document.querySelector('[data-testid=send-followup-btn]') === null"),
      true
    );

    const liveEventsFile = join(sb.runsDir, 'run-live-03.jsonl');
    function appendLive(seq, title, text, raw_type = 'item.updated', kind = 'step') {
      const event = { seq, ts: '2026-11-30T03:08:02Z', phase_id: 'live-p1', kind, raw_type, title, text };
      appendFileSync(liveEventsFile, JSON.stringify(event) + '\n', 'utf8');
    }
    const worked = `document.querySelector('[data-testid="worked-block"]')`;
    const thought = `document.querySelector('.reasoning-block')`;
    const reply = `document.querySelector('.stream-response')`;
    assert.equal(await cdp.evalJson(`(window.__worked = ${worked}).open`), true);
    assert.equal(await cdp.evalJson(`Boolean(window.__firstStep = ${worked}.querySelector('.worked-body > [data-item-key]'))`), true);
    appendLive(3, 'Reasoning', 'Inspecting files');
    await cdp.waitFor(`${thought}?.innerText.includes('Inspecting files')`);
    assert.equal(await cdp.evalJson(`(window.__thought = ${thought}).open && ${worked} === window.__worked`), true);

    await cdp.evalJson(`${worked}.querySelector('summary').click()`);
    appendLive(4, 'Reasoning', 'Inspecting files and tests');
    await cdp.waitFor(`${thought}?.textContent.includes('files and tests')`);
    assert.equal(await cdp.evalJson(`${worked} === window.__worked && !${worked}.open`), true);
    await cdp.evalJson(`${worked}.querySelector('summary').click()`);
    appendLive(5, 'Reasoning', 'Inspected files and tests', 'item.completed');
    appendLive(6, 'Drafting response', 'Found a fix');
    await cdp.waitFor(`${reply}?.innerText.includes('Found a fix')`);
    assert.equal(await cdp.evalJson(`document.querySelectorAll('.reasoning-block').length === 1 &&
      ${thought} === window.__thought && ${thought}.innerText.includes('Inspected files and tests') &&
      ${thought}.querySelector('.work-sub-body').checkVisibility() &&
      window.__firstStep === ${worked}.querySelector('.worked-body').firstElementChild &&
      ${worked} === window.__worked && !${worked}.contains(${reply})`), true);

    await cdp.evalJson(`(() => {
      window.__reply = ${reply};
      const text = window.__reply.querySelector('.stream-message p').firstChild;
      window.getSelection().setBaseAndExtent(text, 0, text, 5);
    })()`);
    appendLive(7, 'Drafting response', 'Found a fix here');
    appendLive(8, 'Reconnect', 'Reconnecting', 'stream.reconnect', 'reconnect');
    await cdp.waitFor(`${reply}?.innerText.includes('Found a fix here')`);
    // The completion also corrects text without changing its length.
    appendLive(9, 'Response', 'Found a fix now!', 'item.completed', 'message');
    await cdp.waitFor(`${reply}?.innerText.includes('Found a fix now!')`);
    assert.equal(await cdp.evalJson(`document.querySelectorAll('.stream-response').length === 1 &&
      ${reply} === window.__reply && window.getSelection().toString() === 'Found' &&
      ${reply}.nextElementSibling.matches('[data-testid="stream-reconnect"]') &&
      !${worked}.textContent.includes('Drafting response')`), true);
    await cdp.evalJson('window.getSelection().removeAllRanges()');

    // Scroll test step 1: append enough visible items to overflow detail-stream while stuck at bottom -> auto-scrolls down
    const fillerLines = Array.from({ length: 14 }, (_, idx) =>
      JSON.stringify({
        seq: 10 + idx,
        ts: '2026-11-30T03:08:02Z',
        kind: 'command',
        phase_id: `live-p-${idx}`,
        duration_ms: 100,
        command: `echo step-${idx} && ${'x'.repeat(80)}`,
      })
    );
    fillerLines.push(
      JSON.stringify({
        seq: 25,
        ts: '2026-11-30T03:08:02Z',
        kind: 'message',
        text: Array.from({ length: 16 }, (_, idx) => `Streaming paragraph line ${idx}: detail-output`).join('\n\n'),
      })
    );
    appendFileSync(liveEventsFile, fillerLines.join('\n') + '\n', 'utf8');
    await cdp.waitFor('document.querySelector(\'[data-testid="detail-stream"]\')?.textContent.includes("Streaming paragraph line 15")');
    await cdp.waitFor(`(() => {
      const el = document.querySelector('[data-testid="detail-stream"]');
      return el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
    })()`);
    const stuckScroll = await cdp.evalJson(`(() => {
      const el = document.querySelector('[data-testid="detail-stream"]');
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        dist: el.scrollHeight - el.clientHeight - el.scrollTop,
      };
    })()`);
    assert.ok(stuckScroll.scrollHeight > stuckScroll.clientHeight, 'Expected detail-stream to overflow vertically');
    assert.ok(stuckScroll.dist < 48, `Expected auto-scroll to stay at bottom, dist=${stuckScroll.dist}`);

    // Scroll test step 2: scroll user back to top, create text selection in prompt, append new output -> keeps top scroll & preserves selection
    const selCreated = await cdp.evalJson(`(() => {
      const stream = document.querySelector('[data-testid="detail-stream"]');
      stream.scrollTo({ top: 0, behavior: 'instant' });
      stream.dispatchEvent(new Event('scroll', { bubbles: true }));
      const target = document.querySelector('[data-testid="stream-prompt"] .stream-prompt-text');
      if (!target) return '';
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
      let firstText = null;
      while (walker.nextNode()) {
        if (walker.currentNode.textContent && walker.currentNode.textContent.trim()) {
          firstText = walker.currentNode;
          break;
        }
      }
      if (!firstText) return '';
      const range = document.createRange();
      range.setStart(firstText, 0);
      range.setEnd(firstText, Math.min(8, firstText.textContent.length));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return sel.toString();
    })()`);
    assert.ok(selCreated.length > 0, 'Expected non-empty initial selection');

    appendFileSync(
      join(sb.runsDir, 'run-live-03.jsonl'),
      [
        JSON.stringify({ seq: 30, ts: '2026-11-30T03:08:03Z', kind: 'command', phase_id: 'live-p3', duration_ms: 3000, command: 'pytest -q' }),
        JSON.stringify({ seq: 31, ts: '2026-11-30T03:08:04Z', kind: 'command_output', phase_id: 'live-p3', command: 'pytest -q', text: '12 passed', exit_code: 0 }),
        JSON.stringify({ seq: 32, ts: '2026-11-30T03:08:05Z', kind: 'message', text: 'Live chunk arrived\n' + 'Line\n'.repeat(12) }),
      ].join('\n') + '\n',
      'utf8'
    );
    await cdp.waitFor('document.querySelector(\'[data-testid="detail-stream"]\')?.textContent.includes("Live chunk arrived")');
    await cdp.waitFor('!document.querySelector(\'[data-testid="jump-latest-btn"]\').hidden');
    const keptScroll = await cdp.evalJson('document.querySelector(\'[data-testid="detail-stream"]\').scrollTop');
    assert.ok(keptScroll < 48, `Expected manual scroll position preserved near top, got ${keptScroll}`);

    appendFileSync(
      join(sb.dataDir, 'history.jsonl'),
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-live-03',
        finished_at: new Date().toISOString(),
        duration_ms: 5000,
        status: 'completed',
        source: 'codex',
        conversation_id: 'conv-cdp-1',
        session_id: 'sess-live-03',
        summary: 'Live chunk arrived',
      }) + '\n',
      'utf8'
    );
    await cdp.waitFor('!document.querySelector(\'[data-testid="live-indicator"]\')');
    // Wait past one more poll tick to ensure selection isn't wiped
    await new Promise((r) => setTimeout(r, 850));
    const liveAfter = await cdp.evalJson(`(() => {
      const wb = document.querySelector('[data-testid="worked-block"]');
      return {
        open: Boolean(wb?.open),
        summary: wb?.querySelector('summary')?.textContent || '',
        text: document.querySelector('[data-testid="detail-stream"]')?.textContent || '',
        selection: window.getSelection()?.toString() || '',
      };
    })()`);
    assert.equal(liveAfter.open, true);
    assert.match(liveAfter.text, /pytest -q/);
    assert.match(liveAfter.text, /12 passed/);
    assert.equal(liveAfter.selection, selCreated);

    // Manual refresh spinner
    const refreshBusyNow = await cdp.evalJson(`(() => {
      document.querySelector('[data-testid="refresh-btn"]').click();
      return document.querySelector('[data-testid="refresh-btn"]').classList.contains('busy');
    })()`);
    assert.equal(refreshBusyNow, true);
    await cdp.waitFor('!document.querySelector(\'[data-testid="refresh-btn"]\').classList.contains("busy")');

    // 5. Select multi-turn session -> continuous stream (Turn 1 + Turn 2), no Prompt header, milestone reasoning, collapsed command with Succeeded badge, XSS safety, real Git diff drawer
    await cdp.evalJson('document.querySelector(\'[data-session-row="session:codex:sess-multi-01"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="detail-stream"]\')?.textContent.includes("Implement Master-Detail controls")');
    await cdp.waitFor('document.querySelector(\'[data-testid="detail-stream"]\')?.textContent.includes("Explored backend endpoints.")');
    const promptTexts = await cdp.evalJson('Array.from(document.querySelectorAll(\'[data-testid="stream-prompt"]\'), el => el.textContent.trim())');
    assert.ok(promptTexts.length >= 2, `Expected both Turn 1 and Turn 2 prompts in continuous stream, got ${JSON.stringify(promptTexts)}`);
    assert.equal(promptTexts.some((txt) => /^Prompt\b|^提示词\b/.test(txt)), false, `Expected no Prompt/提示词 label inside .stream-prompt, got ${JSON.stringify(promptTexts)}`);

    await cdp.evalJson('document.querySelector(\'[data-testid="worked-block"] > summary\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="worked-block"]\').open === true');
    const milestoneThought = await cdp.evalJson(`(() => {
      const el = document.querySelector('[data-testid="worked-block"] .work-thought');
      return el ? { tag: el.tagName, text: el.querySelector('.work-thought-text')?.textContent.trim() || '' } : null;
    })()`);
    assert.deepEqual(milestoneThought, { tag: 'DIV', text: 'Reviewing control layout' });
    const cmdsInitial = await cdp.evalJson(`Array.from(document.querySelectorAll('[data-testid="merged-command"]'), el => ({
      tag: el.tagName,
      open: el.open,
      head: el.querySelector('summary')?.textContent || '',
      status: el.querySelector('[data-testid="cmd-status"]')?.textContent || '',
    }))`);
    assert.equal(cmdsInitial.length, 2, `Expected 2 paired parallel commands with no duplicates, got ${cmdsInitial.length}`);
    assert.equal(cmdsInitial[0].tag, 'DETAILS');
    assert.equal(cmdsInitial[0].open, false, 'Expected command card to be collapsed by default');
    assert.equal(cmdsInitial[1].open, false, 'Expected second command card to be collapsed by default');
    assert.deepEqual(cmdsInitial.map((c) => c.status), ['Succeeded', 'Failed']);
    assert.doesNotMatch(cmdsInitial[0].head, /exit 0/i);
    assert.doesNotMatch(cmdsInitial[1].head, /exit 1/i);
    await cdp.evalJson('document.querySelector(\'[data-testid="merged-command"] > summary\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="merged-command"]\').open === true');
    const streamText = await cdp.evalJson('document.querySelector(\'[data-testid="detail-stream"]\').textContent');
    assert.match(streamText, /npm run build/);
    assert.match(streamText, /Compiled successfully/);
    assert.doesNotMatch(streamText, /\bexit 0\b/i);
    assert.match(streamText, /Updated src\/app\.ts/);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="detail-stream"] .md-h\'))'), true);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="detail-stream"] table.md-table\'))'), true);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="stream-message"] .stream-message.md-body\'))'), true);
    assert.equal(await cdp.evalJson('window.__xssFired === undefined'), true);

    // Diff Drawer
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="files-changed-count"]\').textContent'), /2 files changed/);
    await cdp.evalJson('document.querySelector(\'[data-testid="review-btn"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="review-drawer"]\').hidden');
    const drawerText = await cdp.evalJson('document.querySelector(\'[data-testid="review-drawer-list"]\').textContent');
    assert.match(drawerText, /src\/app\.ts/);
    assert.match(drawerText, /src\/controls\.ts/);
    if (hasGit) {
      await cdp.evalJson('document.querySelector(\'[data-testid="diff-file-src/app.ts"]\').click()');
      await cdp.waitFor('document.querySelector(\'[data-testid="diff-panel-src/app.ts"]\')?.textContent.includes("export const ok = true")');
    }
    await cdp.evalJson('document.querySelector(\'[data-testid="close-drawer-btn"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="review-drawer"]\').hidden');

    // 6. Send directly from the persistent composer and follow the new turn.
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="detail-conv-chip"]\')?.textContent || ""'), /Upgrade Sidecar UI/);
    await cdp.waitFor("document.querySelector('#followup-input')?.placeholder === 'Direct message to Codex…'");
    assert.equal(await cdp.evalJson("document.querySelector('#followup-input').disabled"), false);
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-resume-btn"]\') === null'), true);
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-review-btn"]\') === null'), true);
    assert.equal(await cdp.evalJson('document.querySelectorAll(\'[data-testid="followup-box"] select\').length'), 0);
    const composerWidths = await cdp.evalJson(`(() => {
      const p = document.querySelector('.detail-pane')?.getBoundingClientRect();
      const c = document.querySelector('[data-testid="followup-box"]')?.getBoundingClientRect();
      return p && c ? { paneW: p.width, composerW: c.width } : null;
    })()`);
    assert.ok(
      composerWidths && composerWidths.composerW >= composerWidths.paneW - 48,
      `Expected full-width composer card, got ${JSON.stringify(composerWidths)}`
    );

    const introText = await cdp.evalJson('document.querySelector(".detail-intro")?.textContent || ""');
    assert.equal(introText.includes('gpt-6.2-astra'), false);
    assert.equal(introText.includes('Workspace write'), false);
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-model-val"]\')?.textContent'), 'gpt-6.2-astra');
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-effort-val"]\')?.textContent'), 'High');
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-sandbox-val"]\')?.textContent'), 'Workspace write');

    await cdp.evalJson('document.querySelector(\'[data-testid="followup-model-trigger"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="followup-model-menu"]\'))');
    await assertChoices(cdp, '[data-followup-model]', 'data-followup-model', catalogModels, false);
    assert.equal(await cdp.evalJson("document.querySelector('[data-testid=followup-box] input') === null"), true);
    await cdp.evalJson("document.querySelector('[data-followup-model=\"gpt-6.2-astra\"]').click()");
    await cdp.evalJson("document.querySelector('[data-testid=followup-effort-trigger]').click()");
    await assertChoices(cdp, '[data-followup-effort]', 'data-followup-effort', fullEfforts, false);
    await cdp.evalJson("document.querySelector('[data-followup-effort=ultra]').click()");
    await cdp.evalJson("document.querySelector('[data-testid=followup-model-trigger]').click()");
    await cdp.evalJson("document.querySelector('[data-followup-model=gpt-6-luna]').click()");
    await cdp.evalJson("document.querySelector('[data-testid=followup-effort-trigger]').click()");
    await assertChoices(cdp, '[data-followup-effort]', 'data-followup-effort', lunaEfforts, false);
    assert.equal(await cdp.evalJson("document.querySelector('[data-followup-effort][aria-selected=true]').dataset.followupEffort"), 'high');
    await cdp.evalJson("document.querySelector('[data-followup-effort=max]').click()");
    await cdp.evalJson("document.querySelector('[data-testid=followup-sandbox-trigger]').click()");
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="followup-sandbox-menu"]\'))');
    await cdp.evalJson("document.querySelector('[data-followup-sandbox=danger-full-access]').click()");
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-sandbox-val"]\')?.textContent'), 'Full access');

    await cdp.evalJson(`(() => {
      const ta = document.querySelector('[data-testid="followup-input"]');
      ta.value = 'Add unit tests';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const pressEnter = shiftKey => cdp.evalJson(`document.querySelector('#followup-input').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: ${shiftKey}, bubbles: true, cancelable: true }))`);
    assert.equal(await pressEnter(true), true);
    assert.equal(existsSync(join(sb.dataDir, 'launches.jsonl')), false);
    assert.equal(await pressEnter(false), false);
    await cdp.waitFor("document.querySelector('[data-testid=followup-note]')?.textContent.includes('Sent to Codex')");
    const { request } = JSON.parse(readFileSync(join(sb.dataDir, 'launches.jsonl'), 'utf8').trim());
    assert.equal(existsSync(sentLogPath), false);
    assert.equal(request.prompt, 'Add unit tests');
    assert.equal(request.conversation_id, 'conv-cdp-1');
    assert.equal(request.session_id, 'sess-multi-01');
    assert.equal(request.model, 'gpt-6-luna');
    assert.equal(request.reasoning_effort, 'max');
    assert.equal(request.sandbox, 'danger-full-access');
    await cdp.waitFor(`Boolean(document.querySelector('[data-copy-key="cd:${request.run_id}"]'))`);
    assert.equal(await cdp.evalJson("document.querySelector('#followup-input').value"), '');
    assert.equal(await cdp.evalJson("document.querySelector('#followup-input').disabled"), false);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="followup-box"] [data-testid="cancel-run-btn"]\'))'), true);
    assert.equal(await cdp.evalJson('Boolean(document.querySelector(\'[data-testid="followup-box"] [data-testid="queue-followup-btn"]\'))'), true);
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="followup-box"] [data-testid="send-followup-btn"]\') === null'), true);
    assert.equal(await cdp.evalJson('document.querySelector(\'.detail-bar [data-testid="cancel-run-btn"]\') === null'), true);

    // Queue multiple follow-ups while running (Enter + button click + remove one)
    await cdp.evalJson(`(() => {
      const ta = document.querySelector('[data-testid="followup-input"]');
      ta.value = 'Queued part 1';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await pressEnter(false), false);
    await cdp.waitFor("document.querySelectorAll('[data-testid=followup-queue-item]').length === 1");
    await cdp.evalJson(`(() => {
      const ta = document.querySelector('[data-testid="followup-input"]');
      ta.value = 'Temp item';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid=queue-followup-btn]').click();
    })()`);
    await cdp.waitFor("document.querySelectorAll('[data-testid=followup-queue-item]').length === 2");
    await cdp.evalJson("document.querySelectorAll('[data-action=remove-queued-followup]')[1].click()");
    await cdp.waitFor("document.querySelectorAll('[data-testid=followup-queue-item]').length === 1");
    await cdp.evalJson(`(() => {
      const ta = document.querySelector('[data-testid="followup-input"]');
      ta.value = 'Queued part 2';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    assert.equal(await pressEnter(false), false);
    await cdp.waitFor("document.querySelectorAll('[data-testid=followup-queue-item]').length === 2");
    assert.equal(readFileSync(join(sb.dataDir, 'launches.jsonl'), 'utf8').trim().split('\n').length, 1);

    const pending = JSON.parse(readFileSync(join(sb.dataDir, 'pending', request.run_id + '.json'), 'utf8'));
    const historyPath = join(sb.dataDir, 'history.jsonl');
    const eventsPath = join(sb.runsDir, request.run_id + '.jsonl');
    appendFileSync(historyPath, JSON.stringify({ ...pending, event: 'run.started' }) + '\n');
    const publish = (seq, kind, text) => appendFileSync(eventsPath, JSON.stringify({
      seq, kind, text, ts: new Date().toISOString(),
    }) + '\n');
    publish(1, 'prompt', request.prompt);
    publish(2, 'message', 'Checking the test cases');
    await cdp.waitFor("document.querySelector('[data-testid=run-detail]').textContent.includes('Checking the test cases')");
    publish(3, 'message', 'Direct streaming complete');
    appendFileSync(historyPath, JSON.stringify({ ...pending, event: 'run.finished', status: 'completed',
      finished_at: new Date().toISOString(), summary: 'Direct streaming complete' }) + '\n');
    await cdp.waitFor("document.querySelector('[data-testid=run-detail]').textContent.includes('Direct streaming complete')");
    // Queued messages are merged and auto-dispatched once the running turn finishes
    await cdp.waitFor("document.querySelector('[data-testid=followup-queue]') === null && Boolean(document.querySelector('[data-testid=send-followup-btn]') || document.querySelector('[data-testid=queue-followup-btn]'))");
    await cdp.waitFor(() => {
      const lines = readFileSync(join(sb.dataDir, 'launches.jsonl'), 'utf8').trim().split('\n');
      return lines.length >= 2;
    });
    const queuedLaunch = JSON.parse(readFileSync(join(sb.dataDir, 'launches.jsonl'), 'utf8').trim().split('\n')[1]).request;
    assert.equal(queuedLaunch.prompt, 'Queued part 1\n\nQueued part 2');
    assert.equal(queuedLaunch.session_id, 'sess-multi-01');
    const queuedPending = JSON.parse(readFileSync(join(sb.dataDir, 'pending', queuedLaunch.run_id + '.json'), 'utf8'));
    appendFileSync(historyPath, JSON.stringify({ ...queuedPending, event: 'run.started' }) + '\n');
    appendFileSync(join(sb.runsDir, queuedLaunch.run_id + '.jsonl'), [
      JSON.stringify({ seq: 1, kind: 'prompt', text: queuedLaunch.prompt, ts: new Date().toISOString() }),
      JSON.stringify({ seq: 2, kind: 'message', text: 'Queued turn complete', ts: new Date().toISOString() }),
    ].join('\n') + '\n');
    appendFileSync(historyPath, JSON.stringify({ ...queuedPending, event: 'run.finished', status: 'completed',
      finished_at: new Date().toISOString(), summary: 'Queued turn complete' }) + '\n');
    await cdp.waitFor("document.querySelector('[data-testid=run-detail]').textContent.includes('Queued turn complete') && Boolean(document.querySelector('[data-testid=send-followup-btn]'))");
    // Verify follow-up stayed in the SAME single-row session and SAME continuous chat stream (no new task row, no cleared Turn 1/2)
    assert.equal(await cdp.evalJson('document.querySelectorAll(".turn-children, [data-testid^=\\"turn-\\"]").length'), 0);
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="session-session:codex:sess-multi-01"] .session-sub\')?.textContent || ""'), /4 turns/);
    const continuousStream = await cdp.evalJson('document.querySelector(\'[data-testid="detail-stream"]\')?.textContent || ""');
    assert.match(continuousStream, /Explored backend endpoints\./);
    assert.match(continuousStream, /Implement Master-Detail controls/);
    assert.match(continuousStream, /Add unit tests/);
    assert.match(continuousStream, /Direct streaming complete/);
    assert.match(continuousStream, /Queued part 1/);
    assert.match(continuousStream, /Queued turn complete/);

    // 7. Copy SESSION_ID (Clipboard API + fallback)
    await cdp.evalJson('document.querySelector(\'[data-testid="copy-session-btn"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="copy-session-btn"]\')?.getAttribute("data-copied") === "true"');
    assert.equal(await cdp.evalJson('window.__copiedTexts.at(-1)'), 'sess-multi-01');

    // 8. Stats Tab
    await cdp.evalJson('document.querySelector(\'[data-testid="tab-stats"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="stats-pane"]\').hidden');
    await cdp.evalJson('document.querySelector(\'[data-testid="stats-window-all"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="stats-total"]\')?.textContent === "5"');
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="stats-cache-hit"]\').textContent'), /60\.0%/);
    const statsText = await cdp.evalJson('document.querySelector(\'[data-testid="stats-pane"]\').textContent');
    await cdp.waitFor('document.querySelector("[data-testid=account-tokens]")?.textContent === "50"');
    assert.deepEqual(await cdp.evalJson('[...document.querySelectorAll(".dot-row")].map(el => [el.children.length, el.querySelectorAll(".on").length])'), [[20, 15], [20, 10]]);
    assert.equal(await cdp.evalJson('document.querySelectorAll(".account-kpis > div").length'), 6);
    assert.equal(await cdp.evalJson('document.querySelector(".activity-grid")?.getAttribute("data-activity-mode")'), 'all');
    assert.ok(await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-all [data-date]").length') >= 175);
    for (const [range, count, rows] of [['all', 3, 7], ['3m', 2, 4], ['1m', 1, 3]]) {
      await cdp.evalJson(`document.querySelector('[data-cycle-range="${range}"]').click()`);
      await cdp.waitFor(`document.querySelectorAll('.cycle-column').length === ${count}`);
      assert.equal(await cdp.evalJson('document.querySelector(".cycle-column").children.length'), rows);
    }
    // Cycle segment drill-down: click cycle bar -> in-place bloom -> back button returns to overview
    await cdp.evalJson('document.querySelector(".cbar[data-cy-key]").click()');
    await cdp.waitFor('document.querySelector(".wcy-pool")?.classList.contains("is-drill")');
    assert.equal(await cdp.evalJson('document.querySelector(".cy-drill")?.getAttribute("aria-hidden")'), 'false');
    assert.ok(await cdp.evalJson('document.querySelectorAll(".cy-drill .sbar[data-seg-idx]").length') >= 1);
    assert.ok((await cdp.evalJson('document.querySelector(".cy-drill .seg-foot")?.textContent || ""')).trim().length > 0);
    await cdp.evalJson('document.querySelector("[data-cy-back]").click()');
    await cdp.waitFor('!document.querySelector(".wcy-pool")?.classList.contains("is-drill")');

    for (const [range, tokens] of [['today', 30], ['7d', 30], ['30d', 30], ['all', 50]]) {
      await cdp.evalJson(`document.querySelector('[data-stats-window="${range}"]').click()`);
      await cdp.waitFor(`document.querySelector('[data-testid=account-tokens]').textContent === "${tokens}" && document.querySelector(".activity-grid")?.getAttribute("data-activity-mode") === "${range}"`);
      if (range === 'today') {
        assert.equal(await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-hours [data-hour]").length'), 24);
      } else if (range === '7d') {
        assert.equal(await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-d7 .d7-item").length'), 7);
        assert.equal(await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-d7 [data-date]").length'), 7);
      } else if (range === '30d') {
        const d30Dates = await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-d30 [data-date]").length');
        const d30Blanks = await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-d30 .heat-blank").length');
        assert.equal(d30Dates, 30);
        assert.equal((d30Dates + d30Blanks) % 7, 0);
      } else {
        assert.ok(await cdp.evalJson('document.querySelectorAll(".activity-grid.heat-all [data-date]").length') >= 175);
      }
    }
    assert.match(await cdp.evalJson('document.querySelector(".quota-models").textContent'), /gpt-6.2-sol/);
    assert.match(statsText, /Calls/);
    assert.match(statsText, /Cache hits/);
    assert.match(statsText, /Failed \/ Cancelled/);
    assert.match(statsText, /By source/);
    const barWidths = await cdp.evalJson('[...document.querySelectorAll(\'[data-testid="stats-pane"] .dist-fill\')].map((el) => el.style.width)');
    assert.ok(barWidths.some((w) => w === '80%' || w === '20%'), `Expected proportional percentage bar widths, got ${barWidths.join(', ')}`);

    // Switch back to Live tab
    await cdp.evalJson('document.querySelector(\'[data-testid="tab-live"]\').click()');
    await cdp.waitFor('!document.getElementById("pane-live").hidden');

    // 9. Single stream view (no view-mode switcher) & Full View
    assert.equal(await cdp.evalJson('document.querySelectorAll(\'[data-view-mode]\').length'), 0);

    await cdp.evalJson('document.querySelector(\'[data-testid="full-view-btn"]\').click()');
    await cdp.waitFor('document.querySelector(".shell")?.classList.contains("is-full-view")');
    const fullDetailWidth = await cdp.evalJson('document.querySelector(\'[data-testid="run-detail"]\').getBoundingClientRect().width');
    assert.ok(fullDetailWidth >= 1060, `Expected full-width detail >= 1060, got ${fullDetailWidth}`);
    await cdp.evalJson('document.querySelector(\'[data-testid="full-view-btn"]\').click()');
    await cdp.waitFor('!document.querySelector(".shell")?.classList.contains("is-full-view")');

    await cdp.evalJson("document.querySelector('[data-session-row=\"session:codex:sess-multi-01\"]').click()");
    // 10. Language toggle (EN -> ZH -> EN)
    await cdp.evalJson('document.querySelector(\'[data-testid="lang-zh"]\').click()');
    await cdp.waitFor('document.documentElement.lang === "zh-CN"');
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="files-changed-count"]\').textContent'), /2 个文件已变更/);
    assert.deepEqual(await cdp.evalJson('Array.from(document.querySelectorAll(\'[data-testid="cmd-status"]\'), el => el.textContent)'), ['成功', '失败']);
    await cdp.evalJson('document.querySelector(\'[data-testid="lang-en"]\').click()');
    await cdp.waitFor('document.documentElement.lang === "en"');

    // 10b. Light & Dark color-scheme fallback contrast
    await cdp.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    const lightTheme = await cdp.evalJson(`(() => {
      const bs = getComputedStyle(document.body);
      const ds = getComputedStyle(document.querySelector('[data-testid="review-drawer"]'));
      return { fg: bs.color, bg: bs.backgroundColor, drawerBg: ds.backgroundColor };
    })()`);
    assert.equal(lightTheme.fg, 'rgb(31, 31, 31)');
    assert.equal(lightTheme.bg, 'rgb(255, 255, 255)');
    assert.equal(lightTheme.drawerBg, 'rgb(255, 255, 255)');
    await cdp.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    const darkTheme = await cdp.evalJson(`(() => {
      const bs = getComputedStyle(document.body);
      const ds = getComputedStyle(document.querySelector('[data-testid="review-drawer"]'));
      return { fg: bs.color, bg: bs.backgroundColor, drawerBg: ds.backgroundColor };
    })()`);
    assert.equal(darkTheme.fg, 'rgb(227, 227, 227)');
    assert.equal(darkTheme.bg, 'rgb(20, 21, 24)');
    assert.equal(darkTheme.drawerBg, 'rgb(20, 21, 24)');

    // 11. Responsive layout assertions: 1080x800 side-by-side & 420x760 narrow aux-pane
    const wideRects = await cdp.evalJson(`(() => {
      const tree = document.querySelector('[data-testid="session-tree"]').getBoundingClientRect();
      const detail = document.querySelector('[data-testid="run-detail"]').getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        treeRight: tree.right,
        detailLeft: detail.left,
      };
    })()`);
    assert.ok(wideRects.scrollW <= wideRects.innerW, `Horizontal overflow at 1080px: ${wideRects.scrollW} > ${wideRects.innerW}`);
    assert.ok(wideRects.treeRight <= wideRects.detailLeft + 4);

    await cdp.setViewport(420, 760);
    await cdp.evalJson('document.querySelector(\'.session-row\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="run-detail"]\').getBoundingClientRect().width > 0');
    const narrowDetail = await cdp.evalJson(`(() => {
      const detail = document.querySelector('[data-testid="run-detail"]').getBoundingClientRect();
      const backBtn = document.querySelector('[data-testid="back-sessions-btn"]');
      const back = backBtn.getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        detailW: detail.width,
        detailRight: detail.right,
        backW: back.width,
        backHasSvg: Boolean(backBtn.querySelector('svg')),
        backAria: backBtn.getAttribute('aria-label') || '',
        backText: (backBtn.textContent || '').trim(),
      };
    })()`);
    assert.ok(narrowDetail.scrollW <= narrowDetail.innerW, `Horizontal overflow at 420px detail: ${narrowDetail.scrollW} > ${narrowDetail.innerW}`);
    assert.ok(narrowDetail.detailW > 0 && narrowDetail.detailRight <= 421);
    assert.ok(narrowDetail.backW > 0);
    assert.equal(narrowDetail.backHasSvg, true);
    assert.ok(narrowDetail.backAria.length > 0);
    assert.equal(narrowDetail.backText, '');

    await cdp.evalJson('document.querySelector(\'[data-testid="back-sessions-btn"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="controls-panel"]\').getBoundingClientRect().width > 0');
    const narrowMaster = await cdp.evalJson(`(() => {
      const ctrl = document.querySelector('[data-testid="controls-panel"]').getBoundingClientRect();
      const tree = document.querySelector('[data-testid="session-tree"]').getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        ctrlW: ctrl.width,
        ctrlRight: ctrl.right,
        treeW: tree.width,
        treeRight: tree.right,
      };
    })()`);
    assert.ok(narrowMaster.scrollW <= narrowMaster.innerW, `Horizontal overflow at 420px master: ${narrowMaster.scrollW} > ${narrowMaster.innerW}`);
    assert.ok(narrowMaster.ctrlW > 0 && narrowMaster.ctrlRight <= 421);
    assert.ok(narrowMaster.treeW > 0 && narrowMaster.treeRight <= 421);

    // Directly message a run belonging to a different conversation from the current panel.
    await cdp.evalJson("document.querySelector('[data-testid=scope-all]').click()");
    await cdp.evalJson("document.querySelector('[data-run-id=run-b1]').click()");
    await cdp.waitFor("document.querySelector('#followup-input')?.placeholder === 'Direct message to Codex…'");
    await cdp.evalJson(`(() => {
      const input = document.querySelector('#followup-input');
      input.value = 'Check the other workspace';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid=send-followup-btn]').click();
    })()`);
    await cdp.waitFor("document.querySelector('#followup-input')?.placeholder === 'Codex is replying — messages you send now are queued and sent when this turn ends'");
    const second = JSON.parse(readFileSync(join(sb.dataDir, 'launches.jsonl'), 'utf8').trim().split('\n').at(-1)).request;
    assert.equal(second.conversation_id, 'conv-other-99');
    assert.equal(second.session_id, 'sess-err-02');
    assert.equal(second.prompt, 'Check the other workspace');
    await cdp.waitFor(`Boolean(document.querySelector('[data-copy-key="cd:${second.run_id}"]'))`);

    // Queue a message while running, then cancel the run and verify it is restored to the textarea
    await cdp.evalJson(`(() => {
      const input = document.querySelector('#followup-input');
      input.value = 'Restore after cancel';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid=queue-followup-btn]').click();
    })()`);
    await cdp.waitFor("document.querySelectorAll('[data-testid=followup-queue-item]').length === 1");
    const secondPending = JSON.parse(readFileSync(join(sb.dataDir, 'pending', second.run_id + '.json'), 'utf8'));
    appendFileSync(historyPath, JSON.stringify({ ...secondPending, event: 'run.started' }) + '\n');
    appendFileSync(historyPath, JSON.stringify({ ...secondPending, event: 'run.finished', status: 'cancelled',
      finished_at: new Date().toISOString(), error: 'Cancelled by user' }) + '\n');
    await cdp.waitFor("document.querySelector('#followup-input')?.value === 'Restore after cancel' && document.querySelector('[data-testid=followup-queue]') === null");
    assert.equal(existsSync(sentLogPath), false);

    // First-turn completion switches session_key from run:<id> to session:<sid> without replacing existing DOM nodes
    const firstTurnId = 'run-first-turn';
    appendFileSync(historyPath, JSON.stringify({
      schema_version: 1,
      event: 'run.started',
      run_id: firstTurnId,
      timestamp: new Date().toISOString(),
      source: 'codex',
      title: 'First turn key transition',
      prompt_preview: 'Start fresh run',
      cd: repoDir,
      conversation_id: 'conv-cdp-1',
      session_id: '',
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'medium',
      sandbox: 'workspace-write',
      events_file: `runs/${firstTurnId}.jsonl`,
    }) + '\n');
    appendFileSync(join(sb.runsDir, `${firstTurnId}.jsonl`), [
      JSON.stringify({ seq: 1, ts: new Date().toISOString(), kind: 'prompt', text: 'Start fresh run' }),
      JSON.stringify({ seq: 2, ts: new Date().toISOString(), kind: 'message', text: 'First turn response stable node' }),
    ].join('\n') + '\n');
    await cdp.waitFor(`Boolean(document.querySelector('[data-session-row="run:${firstTurnId}"]'))`);
    await cdp.evalJson(`document.querySelector('[data-session-row="run:${firstTurnId}"]').click()`);
    await cdp.waitFor("document.querySelector('[data-testid=detail-stream]')?.textContent.includes('First turn response stable node')");
    await cdp.evalJson("window.__firstTurnResp = document.querySelector('.stream-response')");
    appendFileSync(historyPath, JSON.stringify({
      schema_version: 1,
      event: 'run.finished',
      run_id: firstTurnId,
      finished_at: new Date().toISOString(),
      duration_ms: 1200,
      status: 'completed',
      source: 'codex',
      conversation_id: 'conv-cdp-1',
      session_id: 'sess-first-turn',
      summary: 'First turn response stable node',
    }) + '\n');
    await cdp.waitFor(`Boolean(document.querySelector('[data-session-row="session:codex:sess-first-turn"]')) && !document.querySelector('[data-testid="live-indicator"]')`);
    assert.equal(await cdp.evalJson("document.querySelector('.stream-response') === window.__firstTurnResp"), true);

    await cdp.assertNoErrors();
  } finally {
    await cdp.close();
    await sidecar.stop();
    await sb.cleanup();
  }
});

test('UI CDP: Conversation launch, empty-list polling and switching conversations in a reused panel', async (t) => {
  const chromePath = findChrome();
  if (!chromePath || !(await canLoopback())) return t.skip('Chrome CDP unavailable');

  const sb = createSandbox('agy-ui-conversation-');
  t.after(() => sb.cleanup());
  const workspace = sb.root;
  const history = join(sb.dataDir, 'history.jsonl');
  function appendRun(conversationId, runId) {
    const timestamp = new Date().toISOString();
    appendFileSync(history, JSON.stringify({
      schema_version: 1, event: 'run.finished', status: 'completed',
      timestamp, finished_at: timestamp, cd: workspace, source: 'codex',
      conversation_id: conversationId, session_id: runId, run_id: runId, title: runId,
    }) + '\n');
  }
  appendRun('other', 'historical');
  const sidecar = await startSidecar({
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
      AGY_HUB_CODEX_BIN: createFakeCodexBin(join(sb.root, 'bin')),
    },
    preloadConfig: { workspaceUris: [pathToFileURL(workspace).href] },
  });
  sb.track(() => sidecar.stop());
  const cdp = await launchChromeCdp({
    chromePath, url: `http://127.0.0.1:${sidecar.port}/?conversationId=new-chat`,
    viewport: { width: 1080, height: 800 },
    initScript: `
      localStorage.setItem('agyHub.lang', 'en');
      localStorage.setItem('agyHub.scope', 'all');
      localStorage.setItem('agyHub.tab', 'settings');
      localStorage.setItem('agyHub.fullView', '1');
    `,
  });
  sb.track(() => cdp.close());

  const selected = id => `document.querySelector('[data-testid="${id}"][aria-selected="true"]')`;
  const click = id => cdp.evalJson(`document.querySelector('[data-testid="${id}"]').click()`);
  const emptyDetail = `document.querySelector('#region-detail-stream .empty')?.textContent.includes('Select a session')`;
  const conversationList = `${selected('tab-live')} && ${selected('scope-conversation')}`;
  await cdp.waitFor(`document.querySelector('[data-testid="empty-view-all-btn"]')`);
  assert.ok(await cdp.evalJson(`Boolean(${conversationList} && ${emptyDetail}
    && document.querySelector('[data-testid="agy-conv-context"]')
    && !document.querySelector('#shell-root.is-full-view')
    && document.querySelector('#region-session-list').getBoundingClientRect().width > 0)`));

  appendRun('other', 'other-update');
  // The new title in the empty state acknowledges that the tree poll consumed this update.
  writeFileSync(join(sb.dataDir, 'conversations.json'), JSON.stringify({ 'new-chat': { title: 'New chat' } }));
  await cdp.waitFor(`document.querySelector('.empty-title')?.textContent.includes('No subagent sessions in “New chat” yet')`, 12000);
  assert.ok(await cdp.evalJson(`Boolean(${conversationList} && ${emptyDetail})`));

  appendRun('new-chat', 'first-turn');
  await cdp.waitFor(`document.querySelector('.session-row.is-active[data-run-id="first-turn"]')
    && document.querySelector('[data-testid="detail-conv-chip"][data-copy-text="new-chat"]')`, 12000);

  await click('scope-all');
  appendRun('other', 'same-context-update');
  await cdp.evalJson(`document.dispatchEvent(new Event('visibilitychange'))`);
  await cdp.waitFor(`document.querySelector('[data-run-id="same-context-update"]')`, 12000);
  assert.ok(await cdp.evalJson(`Boolean(${selected('scope-all')})`));
  await click('tab-stats');
  await cdp.waitFor(selected('tab-stats'));
  await cdp.evalJson(`(() => {
    window.sidecar.conversationId = 'other';
    document.dispatchEvent(new Event('visibilitychange'));
  })()`);
  await cdp.waitFor(`${conversationList} && document.querySelector('.session-row.is-active')
    && !document.querySelector('[data-run-id="first-turn"]')
    && document.querySelector('[data-testid="detail-conv-chip"][data-copy-text="other"]')`);
  await cdp.assertNoErrors();
});

test('UI CDP: Quick model/effort/lock switch + Settings persistence (guard_dirs, hooks.json) across reload', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome executable not found on host');
    return;
  }
  if (!(await canLoopback())) {
    t.skip('Loopback TCP unavailable for Chrome CDP');
    return;
  }

  const sb = createSandbox('agy-ui-cdp-cfg-');
  seedModelsCatalog(sb);
  const fakeCodex = createFakeCodexBin(join(sb.root, 'bin'), { ok: true });
  const repoHooksBefore = readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8');

  const sidecar = await startSidecar({
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
      AGY_HUB_CODEX_BIN: fakeCodex,
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'cdp-cfg-token',
    },
  });

  const cdp = await launchChromeCdp({
    chromePath,
    url: `http://127.0.0.1:${sidecar.port}/`,
    viewport: { width: 1080, height: 800 },
  });

  try {
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="quick-model-trigger"]\'))');

    // 1. Switch to a catalog model, select Ultra, and enable both locks.
    await cdp.evalJson('document.querySelector(\'[data-testid="quick-model-trigger"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="quick-model-menu"]\'))');
    await cdp.waitFor("Boolean(document.querySelector('[data-quick-model=\"gpt-6.2-sol\"]'))");
    await assertChoices(cdp, '[data-quick-model]', 'data-quick-model', catalogModels);
    assert.equal(await cdp.evalJson("document.querySelector('#quick-model-custom-input') === null"), true);
    await cdp.evalJson("document.querySelector('[data-quick-model=\"gpt-6.2-sol\"]').click()");
    await cdp.waitFor('document.querySelector(\'[data-testid="quick-model-val"]\')?.textContent.trim() === "gpt-6.2-sol"');

    await cdp.evalJson('document.querySelector(\'[data-testid="quick-effort-trigger"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="quick-effort-menu"]\'))');
    await assertChoices(cdp, '[data-quick-effort]', 'data-quick-effort', fullEfforts);
    await cdp.evalJson('document.querySelector(\'[data-quick-effort="ultra"]\').click()');
    await cdp.waitFor('/Switched|已切换/.test(document.querySelector(\'[data-testid="strip-config-note"]\')?.textContent || "")');
    await cdp.waitFor('document.querySelector(\'[data-testid="quick-effort-val"]\')?.textContent.trim() === "Ultra"');

    await cdp.evalJson('document.querySelector(\'[data-testid="quick-lock-toggle"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="quick-lock-toggle"]\')?.getAttribute("aria-pressed") === "true"');

    // 2. Open Roles tab -> switch responsibility preset to 'dual-engine'
    await cdp.evalJson('document.querySelector(\'[data-testid="tab-roles"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="roles-pane"]\').hidden');
    await cdp.evalJson('document.querySelector(\'[data-testid="resp-preset-dual-engine"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="resp-preset-dual-engine"]\')?.getAttribute("aria-selected") === "true"');

    // 3. Open Settings tab -> verify native runtime diag and no WSL controls, update guard_dirs/hook toggle
    await cdp.evalJson('document.querySelector(\'[data-testid="tab-settings"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="settings-pane"]\').hidden');
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="settings-pane"]\').textContent'), process.platform === 'win32' ? /windows/i : /posix/i);
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-control="mode-wsl"]\') === null && document.querySelector(\'[data-control="mode-windows"]\') === null'), true);

    await assertChoices(cdp, '#settings-model-select option', 'value', catalogModels);
    assert.equal(await cdp.evalJson("document.querySelector('#settings-model-custom-input') === null"), true);
    await assertChoices(cdp, '#effort-select option', 'value', fullEfforts);
    await cdp.evalJson(`(() => {
      const model = document.querySelector('#settings-model-select');
      model.value = 'gpt-6-luna';
      model.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelector('[data-testid=quick-model-val]').textContent.trim() === 'gpt-6-luna'");
    assert.equal(await cdp.evalJson("document.querySelector('#effort-select').value"), 'ultra');
    await cdp.evalJson(`(() => {
      const effort = document.querySelector('#effort-select');
      effort.value = 'max';
      effort.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelector('[data-testid=quick-effort-val]').textContent.trim() === 'Max'");
    await assertChoices(cdp, '#effort-select option', 'value', lunaEfforts);

    // Add guard dir 'src/core' and remove 'migrations'
    await cdp.evalJson(`(() => {
      const inp = document.querySelector('[data-testid="guard-dir-input"]');
      inp.value = 'src/core';
      document.querySelector('[data-testid="guard-dir-add"]').click();
    })()`);
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="guard-tag-src/core"]\'))');

    await cdp.evalJson('document.querySelector(\'[data-testid="guard-remove-migrations"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="guard-tag-migrations"]\')');

    await cdp.evalJson('document.querySelector(\'[data-testid="hook-toggle"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="hook-toggle"]\')?.getAttribute("aria-checked") === "true"');

    // Verify disk persistence inside sandbox ONLY
    const diskConfig = JSON.parse(readFileSync(join(sb.dataDir, 'config.json'), 'utf8'));
    assert.equal(Object.hasOwn(diskConfig, 'use_wsl'), false);
    assert.equal(diskConfig.default_model, 'gpt-6-luna');
    assert.equal(diskConfig.default_reasoning_effort, 'max');
    assert.equal(diskConfig.lock_model, true);
    assert.equal(diskConfig.lock_reasoning_effort, true);
    assert.ok(diskConfig.guard_dirs.includes('src/core'));
    assert.equal(diskConfig.guard_dirs.includes('migrations'), false);

    const diskResponsibilities = JSON.parse(readFileSync(join(sb.dataDir, 'responsibilities.json'), 'utf8'));
    assert.equal(diskResponsibilities.preset, 'dual-engine');

    const diskHooks = JSON.parse(readFileSync(join(sb.pluginRoot, 'hooks.json'), 'utf8'));
    assert.equal(diskHooks['agy-hub-path-guard'].enabled, true);
    assert.equal(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'), repoHooksBefore);

    // Reload retains persisted values
    await cdp.reload();
    await cdp.waitFor('document.querySelector(\'[data-testid="quick-model-val"]\')?.textContent.trim() === "gpt-6-luna"');
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="quick-effort-val"]\').textContent.trim()'), 'Max');
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="quick-lock-toggle"]\').getAttribute("aria-pressed")'), 'true');
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="hook-toggle"]\').getAttribute("aria-checked")'), 'true');

    assert.equal(await cdp.evalJson("Boolean(document.querySelector('[data-testid=\"guard-tag-src/core\"]'))"), true);
    assert.equal(await cdp.evalJson("document.querySelector('[data-testid=guard-tag-migrations]') === null"), true);
    await cdp.evalJson('document.querySelector(\'[data-testid="tab-roles"]\').click()');
    await cdp.waitFor('!document.querySelector(\'[data-testid="roles-pane"]\').hidden');
    assert.equal(await cdp.evalJson('document.querySelector(\'[data-testid="resp-preset-dual-engine"]\').getAttribute("aria-selected")'), 'true');
    await cdp.assertNoErrors();
  } finally {
    await cdp.close();
    await sidecar.stop();
    await sb.cleanup();
  }
});

test('UI CDP: Red doctor badge state when Codex CLI fails auth', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome executable not found on host');
    return;
  }
  if (!(await canLoopback())) {
    t.skip('Loopback TCP unavailable for Chrome CDP');
    return;
  }

  const sb = createSandbox('agy-ui-cdp-red-');
  const badCodex = createFakeCodexBin(join(sb.root, 'bin'), { ok: false });

  const sidecar = await startSidecar({
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
      AGY_HUB_CODEX_BIN: badCodex,
    },
  });

  const cdp = await launchChromeCdp({
    chromePath,
    url: `http://127.0.0.1:${sidecar.port}/`,
    viewport: { width: 1080, height: 800 },
  });

  try {
    await cdp.waitFor('document.querySelector(\'[data-testid="doctor-badge"]\')?.getAttribute("data-status") === "error"');
    await cdp.evalJson('document.querySelector(\'[data-testid="tab-settings"]\').click()');
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="doctor-issues"]\'))');
    const issuesText = await cdp.evalJson('document.querySelector(\'[data-testid="doctor-issues"]\')?.textContent || ""');
    assert.match(issuesText, /Not logged in/i);
    await cdp.assertNoErrors();
  } finally {
    await cdp.close();
    await sidecar.stop();
    await sb.cleanup();
  }
});

test('UI CDP: Quota-exhaustion pause banner shows and resumes cleanly', async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('Chrome executable not found on host');
    return;
  }
  if (!(await canLoopback())) {
    t.skip('Loopback TCP unavailable for Chrome CDP');
    return;
  }

  const sb = createSandbox('agy-ui-cdp-quota-');
  const okCodex = createFakeCodexBin(join(sb.root, 'bin'), { ok: true });
  const guardPath = join(sb.dataDir, 'quota-guard.json');
  writeFileSync(guardPath, JSON.stringify({
    schema_version: 1,
    paused: true,
    reason: 'quota_exhausted',
    window: 'secondary',
    resets_at: Date.now() + 3_600_000,
    paused_at: new Date().toISOString(),
    source: 'sidecar',
    policy_applied: true,
  }), 'utf8');
  writeFileSync(join(sb.dataDir, 'config.json'), JSON.stringify({
    schema_version: 1,
    delegation_preference: 'aggressive',
  }), 'utf8');
  mkdirSync(join(sb.pluginRoot, 'rules'), { recursive: true });
  writeFileSync(
    join(sb.pluginRoot, 'rules', 'AGENTS.md'),
    '<!-- agy-hub:responsibilities:start -->\n**paused**\n<!-- agy-hub:responsibilities:end -->\n',
    'utf8'
  );

  const sidecar = await startSidecar({
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
      AGY_HUB_CODEX_BIN: okCodex,
    },
  });

  const cdp = await launchChromeCdp({
    chromePath,
    url: `http://127.0.0.1:${sidecar.port}/`,
    viewport: { width: 1080, height: 800 },
  });

  try {
    await cdp.waitFor('document.querySelector(\'[data-testid="doctor-badge"]\')?.getAttribute("data-quota-paused") === "true"');
    await cdp.waitFor('document.querySelector(\'[data-testid="quota-guard-banner"]\')?.hidden === false');
    const bannerText = await cdp.evalJson('document.querySelector(\'[data-testid="quota-guard-banner"]\')?.textContent || ""');
    assert.match(bannerText, /quota exhausted|额度已耗尽/i);
    assert.match(await cdp.evalJson('document.querySelector(\'[data-testid="doctor-badge"]\')?.textContent || ""'), /Paused|已暂停/i);

    await cdp.evalJson('document.querySelector(\'[data-testid="quota-resume-btn"]\').click()');
    await cdp.waitFor('document.querySelector(\'[data-testid="quota-guard-banner"]\')?.hidden === true');
    await cdp.waitFor('document.querySelector(\'[data-testid="doctor-badge"]\')?.getAttribute("data-quota-paused") === "false"');

    assert.equal(existsSync(guardPath), false);
    assert.match(readFileSync(join(sb.pluginRoot, 'rules', 'AGENTS.md'), 'utf8'), /\| ID \|/);
    await cdp.assertNoErrors();
  } finally {
    await cdp.close();
    await sidecar.stop();
    await sb.cleanup();
  }
});
