import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, REPO_ROOT, startSidecar } from './helpers/sidecar-harness.mjs';

test('GET /api/runs negotiates history, markers, query and conversation title changes', async (t) => {
  const sb = createSandbox('agy-api-version-');
  t.after(() => sb.cleanup());
  const api = await startSidecar({ env: { AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot, CODEX_HOME: sb.codexHome } });
  sb.track(() => api.stop());
  const history = join(sb.dataDir, 'history.jsonl');
  mkdirSync(history);
  assert.equal((await api.getJson('/api/runs')).status, 500);
  rmdirSync(history);
  const summary = 'a\t  ' + '字'.repeat(300);
  const preview = 'a ' + '字'.repeat(298) + '…';
  writeFileSync(history, JSON.stringify({ run_id: 'first', conversation_id: 'chat', summary }) + '\n');
  const titles = join(sb.dataDir, 'conversations.json');
  writeFileSync(titles, '{"chat":"First title"}');
  const poll = async (params = {}) => {
    const res = await api.getJson('/api/runs?' + new URLSearchParams(params));
    assert.equal(res.status, 200);
    assert.equal(typeof res.data.version, 'string');
    assert.ok(res.data.version.length > 0);
    return res.data;
  };
  const first = await poll();
  const since = first.version;
  assert.equal(first.conversations.chat.title, 'First title');
  assert.deepEqual(await poll({ since }), { unchanged: true, version: since });
  const lite = await poll({ lite: 1, since });
  assert.notEqual(lite.version, since);
  const liteTurn = lite.sessions[0].runs[0];
  assert.equal(liteTurn.summary, '');
  assert.equal(liteTurn.summary_truncated, true);
  assert.equal(liteTurn.summary_preview, preview);
  assert.deepEqual(await poll({ lite: 1, since: lite.version }), { unchanged: true, version: lite.version });
  const full = await poll({ since: lite.version });
  assert.equal(full.version, since);
  const fullTurn = full.sessions[0].runs[0];
  assert.equal(fullTurn.summary, summary);
  assert.equal(fullTurn.summary_truncated ?? false, false);
  assert.equal(fullTurn.summary_preview, preview);
  assert.equal((await api.getJson('/api/runs/detail?id=first&lite=1')).data.run.summary, summary);
  for (const params of [{ limit: 1 }, { conversationId: 'chat' }]) {
    const scoped = await poll({ since, ...params });
    assert.notEqual(scoped.version, since);
    assert.equal(scoped.stats.total_calls, 1);
  }
  appendFileSync(history, '{"run_id":"second"}\n');
  const added = await poll({ since });
  assert.notEqual(added.version, since);
  assert.equal(added.stats.total_calls, 2);
  writeFileSync(titles, '{"chat":"Updated title"}');
  const renamed = await poll({ since: added.version });
  assert.equal(renamed.conversations.chat.title, 'Updated title');
  let version = renamed.version;
  for (const dir of ['pending', 'active']) {
    mkdirSync(join(sb.dataDir, dir));
    const marker = join(sb.dataDir, dir, 'marker.json');
    for (const contents of ['{}', '{"pid":123}']) {
      writeFileSync(marker, contents);
      const full = await poll({ since: version });
      assert.equal(full.sessions.length, 2);
      assert.notEqual(full.version, version);
      version = full.version;
    }
  }
  assert.deepEqual(await poll({ since: version }), { unchanged: true, version });
});

test('doctor polling reuses probes until refresh or a successful config write', async (t) => {
  const sb = createSandbox('agy-api-doctor-');
  t.after(() => sb.cleanup());
  const windows = process.platform === 'win32';
  const bin = join(sb.root, windows ? 'codex.cmd' : 'codex');
  const setVersion = version => writeFileSync(bin,
    windows ? `@echo off\r\necho ${version}\r\n` : `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  setVersion('v1');
  const api = await startSidecar({ env: {
    AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot, CODEX_HOME: sb.codexHome,
    AGY_HUB_CODEX_BIN: bin, ANTIGRAVITY_SIDECAR_UI_TOKEN: 'doctor-test',
  } });
  sb.track(() => api.stop());
  const version = async (query = '') => {
    const res = await api.getJson('/api/doctor' + query);
    assert.equal(res.status, 200);
    return res.data.codex_cli.version;
  };
  assert.equal(await version(), 'v1');
  setVersion('v2');
  assert.equal(await version('?refresh=false'), 'v1');
  assert.equal(await version('?refresh=1'), 'v2');
  setVersion('v3');
  assert.equal(await version(), 'v2');
  const saved = await api.postJson('/api/config', { reasoning_effort: 'high' }, { 'X-Sidecar-Token': 'doctor-test' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.doctor.codex_cli.version, 'v3');
  assert.equal(await version(), 'v3');
});

test('GET /api/quota reads isolated rollouts and returns an empty snapshot before sessions exist', async (t) => {
  const sb = createSandbox();
  t.after(() => sb.cleanup());
  assert.equal(existsSync(join(sb.codexHome, 'auth.json')), false);
  const api = await startSidecar({ env: { CODEX_HOME: sb.codexHome, AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot } });
  sb.track(() => api.stop());
  const empty = await api.getJson('/api/quota');
  assert.equal(empty.status, 200);
  assert.equal(empty.data.observed_at, null);
  assert.equal(empty.data.weekly, null);
  assert.deepEqual(empty.data.cycles, []);
  assert.equal(empty.data.overview.all.calls, 0);
  assert.equal(empty.data.heatmap.active_days, 0);
  assert.equal(empty.data.daily.length, 30);
  assert.equal(empty.data.hourly_today.length, 24);
  assert.equal(empty.data.reset_credits, null);
  assert.equal(empty.data.live_synced, false);
  const dir = join(sb.codexHome, 'sessions', '2026', '11', '30');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const rows = [
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    { timestamp: new Date(now).toISOString(), type: 'event_msg', payload: {
      type: 'token_count', info: { total_token_usage: { input_tokens: 1000000 } },
      rate_limits: { primary: { used_percent: 25, resets_at: Math.floor(now / 1000) + 86400, window_minutes: 10080 }, secondary: null, plan_type: 'plus' },
    } },
  ];
  writeFileSync(join(dir, 'rollout-api.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  writeFileSync(join(sb.codexHome, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'gpt-6.2-sol', visibility: 'list' }] }));
  for (const path of ['/api/quota', '/api/quota?refresh=1']) {
    const started = performance.now();
    const { status, data } = await api.getJson(path);
    assert.ok(performance.now() - started < 3000, path + ' should bypass live RPC without auth.json');
    assert.equal(status, 200);
    assert.equal(data.weekly.capacity_usd, 8);
    assert.equal(data.five_hour, null);
    assert.equal(data.overview.today.total_tokens, 1000000);
    assert.equal(data.models_catalog[0].slug, 'gpt-6.2-sol');
    assert.equal(data.hourly_today.length, 24);
    assert.equal(data.daily.at(-1).tokens, 1000000);
    assert.equal(data.reset_credits, null);
    assert.equal(data.live_synced, false);
    assert.equal(data.cycles[0].segments[0].calls, 1);
    assert.equal(data.cycles[0].segment_baseline_usd, 8);
  }
  const resetCredits = { available_count: 1, credits: [] };
  writeFileSync(join(sb.dataDir, 'quota-snapshots.json'), JSON.stringify([{ observed_at: now,
    observation: { weekly: { window_minutes: 10080, used_percent: 0, resets_at: rows[1].payload.rate_limits.primary.resets_at * 1000 },
      five_hour: null, plan_type: 'plus', credits: null }, reset_credits: resetCredits }]));
  const recovered = await api.getJson('/api/quota?refresh=1');
  assert.deepEqual(recovered.data.reset_credits, resetCredits);
  assert.equal(recovered.data.cycles[0].reset_reason, 'manual');
  assert.equal(recovered.data.weekly.used_percent, 0);
});

test('quota polling pauses delegation and both quota recovery and authorized resume restore the policy', async (t) => {
  const sb = createSandbox('agy-api-quota-guard-');
  t.after(() => sb.cleanup());
  mkdirSync(join(sb.pluginRoot, 'rules'));
  const rules = join(sb.pluginRoot, 'rules', 'AGENTS.md');
  writeFileSync(rules, '<!-- agy-hub:responsibilities:start -->\nold\n<!-- agy-hub:responsibilities:end -->');
  writeFileSync(join(sb.dataDir, 'config.json'), '{"default_sandbox":"read-only"}');
  const api = await startSidecar({ env: {
    AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot, CODEX_HOME: sb.codexHome,
    AGY_HUB_CODEX_BIN: join(sb.root, 'missing-codex'), ANTIGRAVITY_SIDECAR_UI_TOKEN: 'guard-test',
  } });
  sb.track(() => api.stop());
  const now = Date.now();
  const writeSnapshot = (observed_at, used_percent) =>
    writeFileSync(join(sb.dataDir, 'quota-snapshots.json'), JSON.stringify([{ observed_at,
    observation: { weekly: { window_minutes: 10080, used_percent, resets_at: now + 60_000 },
      five_hour: null, plan_type: 'plus', credits: null }, reset_credits: null }]));
  writeSnapshot(now - 2000, 100);
  const paused = await api.getJson('/api/quota');
  assert.equal(paused.data.weekly.used_percent, 100);
  const guardPath = join(sb.dataDir, 'quota-guard.json');
  const guard = JSON.parse(readFileSync(guardPath));
  assert.equal(guard.window, 'secondary');
  assert.deepEqual(paused.data.quota_guard, guard);
  assert.deepEqual((await api.getJson('/api/doctor')).data.quota_guard, guard);
  writeSnapshot(now - 1000, 0);
  const recovered = await api.getJson('/api/quota?refresh=1');
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.weekly.used_percent, 0);
  assert.equal(recovered.data.quota_guard, null);
  assert.equal(existsSync(guardPath), false);
  assert.match(readFileSync(rules, 'utf8'), /\| ID \|/);
  assert.equal((await api.getJson('/api/doctor')).data.quota_guard, null);

  writeSnapshot(now, 100);
  await api.getJson('/api/quota');
  const url = '/api/quota/guard/resume';
  assert.equal((await api.postJson(url, {})).status, 401);
  assert.match(readFileSync(rules, 'utf8'), /Codex 订阅额度暂已耗尽/);
  for (const resumed of [true, false]) {
    const result = await api.postJson(url, {}, { 'X-Sidecar-Token': 'guard-test' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, { ok: true, resumed, quota_guard: null });
    await api.getJson('/api/quota');
    assert.equal(existsSync(guardPath), false);
    assert.equal((await api.getJson('/api/doctor')).data.quota_guard, null);
    assert.match(readFileSync(rules, 'utf8'), /\| ID \|/);
  }
});

test('Git routes return scoped counts and diffs, including untracked files and unborn HEAD', async (t) => {
  const sb = createSandbox('agy-api-git-');
  t.after(() => sb.cleanup());
  const cd = join(sb.root, 'repository');
  mkdirSync(cd);
  const git = (...args) => execFileSync('git', ['-C', cd, ...args], { windowsHide: true });
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  const rows = [
    { run_id: 'changes', cd, changed_files: ['M tracked.txt', '?? new file.txt', '?? binary.bin', 'R old -> renamed.txt', '... (+2 more)'] },
    { run_id: 'bare', cd, changed_files: ['tracked.txt'] },
    { run_id: 'missing', cd: join(cd, 'missing'), changed_files: ['M a'] },
    { run_id: 'empty', cd: '' },
    { run_id: 'link', cd, changed_files: ['?? external/config.json'] },
  ];
  writeFileSync(join(sb.dataDir, 'history.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  writeFileSync(join(cd, 'new file.txt'), 'one\ntwo');
  writeFileSync(join(cd, 'binary.bin'), Buffer.from([1, 0, 2]));
  const api = await startSidecar({ env: { AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot, CODEX_HOME: sb.codexHome } });
  try {
    const files = () => api.getJson('/api/runs/files?id=changes');
    const diff = (file) => api.getJson('/api/runs/diff?id=changes&file=' + encodeURIComponent(file));
    assert.deepEqual((await files()).data.files[1], { status: '??', path: 'new file.txt', added: 2, deleted: 0, binary: false });
    const untracked = (await diff('new file.txt')).data;
    assert.equal(untracked.untracked, true);
    assert.equal(untracked.truncated, false);
    assert.match(untracked.diff, /--- \/dev\/null\n\+\+\+ b\/new file\.txt\n@@ -0,0 \+1,2 @@\n\+one\n\+two/);
    writeFileSync(join(cd, 'tracked.txt'), 'old\n');
    git('add', 'tracked.txt');
    git('-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base');
    writeFileSync(join(cd, 'tracked.txt'), 'new\nline\n');
    const summary = (await files()).data;
    assert.equal(summary.cd, cd);
    assert.equal(summary.files.length, 4);
    assert.equal(summary.files[3].path, 'renamed.txt');
    assert.deepEqual(summary.files[0], { status: 'M', path: 'tracked.txt', added: 2, deleted: 1, binary: false });
    assert.deepEqual(summary.files[2], { status: '??', path: 'binary.bin', added: null, deleted: null, binary: true });
    assert.match((await diff('tracked.txt')).data.diff, /-old\n\+new\n\+line/);
    const bareFiles = (await api.getJson('/api/runs/files?id=bare')).data;
    assert.deepEqual(bareFiles.files, [{ status: 'M', path: 'tracked.txt', added: 2, deleted: 1, binary: false }]);
    assert.match((await api.getJson('/api/runs/diff?id=bare&file=tracked.txt')).data.diff, /-old\n\+new\n\+line/);
    assert.equal((await diff('binary.bin')).data.diff, '');
    for (const path of ['old', '*.txt', 'tracked.txt\0', '../tracked.txt', 'other']) {
      const res = await diff(path);
      assert.equal(res.status, 400);
      assert.equal(res.data.error, 'invalid_file');
    }
    const missing = await api.getJson('/api/runs/files?id=missing');
    assert.equal(missing.status, 200);
    assert.equal(missing.data.error, 'no_repo');
    writeFileSync(join(sb.dataDir, 'config.json'), '{}');
    symlinkSync(sb.dataDir, join(cd, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
    const link = await api.getJson('/api/runs/diff?id=link&file=external/config.json');
    assert.ok(!link.data.diff);
    const linkSummary = (await api.getJson('/api/runs/files?id=link')).data;
    if (linkSummary.ok) assert.equal(linkSummary.files[0].added, null);
    assert.deepEqual((await api.getJson('/api/runs/files?id=empty')).data, { ok: true, cd: '', files: [] });
    for (const route of ['files', 'diff']) {
      assert.equal((await api.getJson('/api/runs/' + route + '?id=absent')).status, 404);
      assert.equal((await api.getJson('/api/runs/' + route + '?id=../x')).status, 400);
    }
    writeFileSync(join(cd, 'new file.txt'), 'a'.repeat(70000));
    assert.equal((await diff('new file.txt')).data.truncated, true);
    writeFileSync(join(cd, 'tracked.txt'), '界'.repeat(90000));
    const large = (await diff('tracked.txt')).data;
    assert.equal(large.truncated, true);
    assert.ok(Buffer.byteLength(large.diff) <= 204800);
    assert.ok(!large.diff.endsWith('\uFFFD'));
  } finally {
    await api.stop();
  }
});

test('API reconciles liveness across endpoints, rejects inactive cancellation and delivers followups', async (t) => {
  const sb = createSandbox('agy-api-actions-');
  t.after(() => sb.cleanup());
  const sent = join(sb.root, 'sent.jsonl');
  const env = { AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot, CODEX_HOME: sb.codexHome, E2E_SENT_LOG: sent };
  const rows = [
    { run_id: 'old', status: 'running', cd: '/proj', timestamp: new Date(Date.now() - 300000).toISOString(), conversation_id: 'c', prompt_preview: 'preview' },
    { run_id: 'fresh', status: 'running', timestamp: new Date().toISOString(), session_id: 's1',
      cd: sb.root, conversation_id: 'original', title: 'Original task', title_source: 'explicit',
      source: 'teamwork', model: 'original-model', reasoning_effort: 'high', sandbox: 'workspace-write' },
  ];
  writeFileSync(join(sb.dataDir, 'config.json'), JSON.stringify({ timeout_seconds: 30 }));
  writeFileSync(join(sb.dataDir, 'history.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  writeFileSync(join(sb.runsDir, 'old.jsonl'), JSON.stringify({ kind: 'prompt', text: 'full original prompt' }) + '\n');
  const api = await startSidecar({ env, captureLaunches: true, preloadConfig: { conversationId: 'different-chat' } });
  try {
    const runs = (await api.getJson('/api/runs')).data;
    assert.equal(runs.active_count, 1);
    assert.equal(runs.stats.error_count, 1);
    assert.equal((await api.getJson('/api/runs/detail?id=old')).data.run.status, 'error');
    const stats = (await api.getJson('/api/stats?' + new URLSearchParams({ since: rows[0].timestamp, conversation_id: 'c', workspaces: '["/proj"]' }))).data;
    assert.equal(stats.total_calls, 1);
    assert.equal(stats.error_count, 1);
    const inactive = await api.postJson('/api/runs/cancel', { id: 'old' });
    assert.equal(inactive.status, 404);
    assert.deepEqual(inactive.data, { ok: false, error: 'not_running', message: 'Run is not currently active.' });
    assert.equal((await api.postJson('/api/runs/cancel', { id: '../x' })).status, 400);
    const active = join(sb.dataDir, 'active');
    mkdirSync(active);
    writeFileSync(join(active, 'fresh.json'), '{"pid":0}');
    assert.equal((await api.postJson('/api/runs/cancel', { id: 'fresh' })).status, 400);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    try {
      await once(child, 'spawn');
      if (process.platform === 'win32') {
        const { cancelRun } = await import('../dist/actions.js');
        writeFileSync(join(active, 'order.json'), JSON.stringify({ pid: child.pid }));
        let invoked = false;
        await cancelRun(sb.dataDir, 'order', async (cmd, args, opts) => {
          assert.ok(Number.isFinite(Date.parse(readFileSync(join(active, 'order.cancel'), 'utf8'))));
          assert.equal(cmd, 'taskkill');
          assert.deepEqual(args, ['/PID', String(child.pid), '/T', '/F']);
          assert.equal(opts.timeoutMs, 5000);
          invoked = true;
        });
        assert.ok(invoked);
      }
      // A restricted Windows host can deny taskkill. The API acknowledges the
      // cancellation marker even when the process-tree signal is best-effort.
      const stopped = process.platform === 'win32' ? null : once(child, 'exit', { signal: AbortSignal.timeout(8000) });
      writeFileSync(join(active, 'fresh.json'), JSON.stringify({ pid: child.pid }));
      const [cancelled] = await Promise.all([api.postJson('/api/runs/cancel', { id: 'fresh' }), stopped]);
      assert.deepEqual(cancelled.data, { ok: true, cancelled: true });
      assert.ok(Number.isFinite(Date.parse(readFileSync(join(active, 'fresh.cancel'), 'utf8'))));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    const post = (body) => api.postJson('/api/action/followup', body);
    for (const action of ['resume', 'review']) {
      const missing = await post({ run_id: 'old', action });
      assert.equal(missing.status, 400);
      assert.equal(missing.data.error, 'no_session');
    }
    assert.equal((await post({ action: 'unknown', run_id: 'old' })).status, 400);
    assert.equal((await post({ action: 'retry', run_id: 'absent' })).status, 404);
    const fallback = await post({ action: 'retry', run_id: 'old', note: 'my note', lang: 'en' });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.data.message_text, 'full original prompt\n\nmy note');
    const latestLaunch = () => JSON.parse(readFileSync(join(sb.dataDir, 'launches.jsonl'), 'utf8').trim().split('\n').at(-1));
    assert.equal(latestLaunch().request.session_id, '');
    assert.equal(latestLaunch().request.conversation_id, 'c');

    for (const [action, extra, prompt, expectedSandbox = 'workspace-write'] of [
      ['resume', { note: 'Next step\nplease', model: 'o3-pro', reasoning_effort: 'xhigh', sandbox: ' read-only ' }, 'Next step\nplease', 'read-only'],
      ['resume', { prompt: 'Alternative input', sandbox: null }, 'Alternative input'],
      ['resume', { note: ' ', lang: 'en', sandbox: ' ' }, 'Continue the previous subagent task.'],
      ['review', { note: 'Check the diff', sandbox: 'danger-full-access' }, 'Review the code changes from this run in the original session and report any findings.\n\nCheck the diff', 'read-only'],
      ['retry', { note: 'More details' }, 'Retry the previous subagent task.\n\nMore details'],
    ]) {
      const res = await post({ action, run_id: 'fresh', conversation_id: 'spoofed', ...extra });
      assert.equal(res.status, 200);
      const { run_id } = res.data;
      assert.match(run_id, /^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
      assert.deepEqual(res.data, { ok: true, started: true, delivered: true, run_id, message_text: prompt });
      assert.deepEqual(latestLaunch(), { pluginRoot: sb.pluginRoot, request: {
        run_id, prompt, conversation_id: 'original', cd: sb.root, session_id: action === 'retry' ? '' : 's1',
        backend: 'codex', gateway_id: 'codex-native', responsibility_id: '',
        source: 'teamwork', title: 'Original task', model: extra.model || 'original-model',
        reasoning_effort: extra.reasoning_effort || 'high', sandbox: expectedSandbox,
      } });
      const pending = JSON.parse(readFileSync(join(sb.dataDir, 'pending', run_id + '.json'), 'utf8'));
      assert.equal(pending.sandbox, expectedSandbox);
      const detail = (await api.getJson('/api/runs/detail?id=' + run_id)).data;
      assert.equal(detail.run.status, 'running');
      assert.deepEqual(detail.events, []);
      const tree = (await api.getJson('/api/runs')).data.sessions.flatMap(session => session.runs);
      assert.equal(tree.filter(run => run.run_id === run_id && run.conversation_id === 'original').length, 1);
      assert.equal(existsSync(join(sb.runsDir, run_id + '.jsonl')), false);
    }
    assert.equal((await post({ action: 'resume', run_id: 'fresh', model: 'bad model!' })).data.error, 'invalid_model');
    assert.equal((await post({ action: 'resume', run_id: 'fresh', reasoning_effort: 'turbo' })).data.error, 'invalid_effort');
    const launchLog = join(sb.dataDir, 'launches.jsonl');
    const launchesBefore = readFileSync(launchLog, 'utf8');
    for (const sandbox of [42, 'unknown']) {
      const res = await post({ action: 'resume', run_id: 'fresh', sandbox });
      assert.equal(res.status, 400);
      assert.deepEqual(res.data, { ok: false, error: 'invalid_sandbox', message: 'Unsupported sandbox.' });
    }
    assert.equal(readFileSync(launchLog, 'utf8'), launchesBefore);
    assert.equal(existsSync(sent), false);
    assert.equal(readFileSync(join(sb.dataDir, 'history.jsonl'), 'utf8').split('\n').length, rows.length);
  } finally {
    await api.stop();
  }
});

test('followup rolls back its pending record if launch fails', async (t) => {
  const sb = createSandbox('agy-launch-failure-');
  t.after(() => sb.cleanup());
  const { followup } = await import('../dist/actions.js');
  const run = { run_id: 'parent', cd: sb.root, session_id: 'session', title: 'Title' };
  await assert.rejects(followup(sb.pluginRoot, sb.dataDir, run, { action: 'resume', conversation_id: 'other' },
    async request => {
      assert.equal(request.conversation_id, '');
      assert.equal(request.sandbox, 'workspace-write');
      throw new Error('launcher unavailable');
    }), /launcher unavailable/);
  assert.deepEqual(readdirSync(join(sb.dataDir, 'pending')), []);
});

test('Sidecar HTTP/IPC API serves static assets, doctor, runs, run detail, stats, and config toggles in isolation', async () => {
  const sb = createSandbox('agy-sidecar-api-');
  const repoHooksBefore = readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8');

  writeFileSync(
    join(sb.codexHome, 'config.toml'),
    'model = "gpt-6.2-astra"\nmodel_reasoning_effort = "medium"\n',
    'utf8'
  );

  writeFileSync(
    join(sb.dataDir, 'history.jsonl'),
    [
      JSON.stringify({
        schema_version: 1,
        event: 'run.started',
        run_id: 'run-100',
        timestamp: '2026-11-30T03:00:00Z',
        status: 'running',
        source: 'teamwork',
        title: 'Build sidecar',
        session_id: 'sess-xyz',
        events_file: 'runs/run-100.jsonl',
      }),
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-100',
        finished_at: '2026-11-30T03:00:05Z',
        duration_ms: 5000,
        status: 'completed',
        changed_files: ['A sidecars/agy-codex/src/main.ts'],
        summary: 'Built sidecar',
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  writeFileSync(
    join(sb.runsDir, 'run-100.jsonl'),
    [
      JSON.stringify({ seq: 1, ts: '2026-11-30T03:00:00Z', kind: 'prompt', text: 'Build sidecar' }),
      JSON.stringify({ seq: 2, ts: '2026-11-30T03:00:01Z', kind: 'step', phase_id: 'p1', duration_ms: 2000, title: 'Inspecting' }),
      JSON.stringify({ seq: 3, ts: '2026-11-30T03:00:03Z', kind: 'command', phase_id: 'p1', duration_ms: 1000, command: 'npm run build', exit_code: 0 }),
      JSON.stringify({ seq: 4, ts: '2026-11-30T03:00:04Z', kind: 'message', text: 'Done' }),
    ].join('\n') + '\n',
    'utf8'
  );

  const sidecar = await startSidecar({
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'test-secret-token',
    },
    preloadConfig: { conversationId: 'conv-123' },
  });

  try {
    // 1. Static HTML / CSS / JS / Preload
    const htmlRes = await sidecar.request('/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers['content-type'], /text\/html/);
    assert.match(htmlRes.headers['cache-control'], /no-store/);
    const html = htmlRes.text();
    assert.match(html, /<script src="\/preload\.js"><\/script>/);
    assert.match(html, /app\.js\?v=/);
    assert.equal(/\btype\s*=\s*["']?module/i.test(html), false);

    const cssRes = await sidecar.request('/styles.css');
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers['content-type'], /text\/css/);
    assert.match(cssRes.text(), /--accent:/);

    const jsRes = await sidecar.request('/app.js');
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers['content-type'], /javascript/);
    assert.match(jsRes.text(), /\(function \(\) \{/);

    const preloadRes = await sidecar.request('/preload.js');
    assert.equal(preloadRes.status, 200);
    assert.match(preloadRes.text(), /window\.sidecar/);

    // 2. GET /api/doctor
    const docRes = await sidecar.getJson('/api/doctor');
    assert.equal(docRes.status, 200);
    assert.ok(docRes.data.latency_ms < 2000);
    assert.equal(docRes.data.data_dir, sb.dataDir);
    assert.equal(docRes.data.hook.enabled, false);
    assert.equal(docRes.data.defaults.model, 'gpt-6.2-astra');

    // 3. GET /api/runs & /api/runs/detail & /api/stats
    const runsRes = await sidecar.getJson('/api/runs?limit=50');
    assert.equal(runsRes.status, 200);
    assert.equal(runsRes.data.data_dir, sb.dataDir);
    assert.equal(runsRes.data.sessions.length, 1);
    assert.equal(runsRes.data.sessions[0].session_id, 'sess-xyz');
    assert.equal(runsRes.data.stats.by_source.teamwork, 1);

    const detailRes = await sidecar.getJson('/api/runs/detail?id=run-100&after=2');
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.data.ok, true);
    assert.deepEqual(detailRes.data.events.map((e) => e.seq), [3, 4]);
    assert.equal(detailRes.data.next_seq, 4);
    assert.equal(detailRes.data.worked_blocks.length, 1);
    assert.equal(detailRes.data.worked_blocks[0].label, 'Worked for 3s');
    assert.equal(Object.hasOwn(detailRes.data, 'worked_blocks_omitted'), false);
    const liteRes = await sidecar.getJson('/api/runs/detail?id=run-100&after=2&lite=1');
    assert.equal(liteRes.status, 200);
    assert.deepEqual(liteRes.data, { ...detailRes.data, worked_blocks: [], worked_blocks_omitted: true });

    const missingDetailRes = await sidecar.getJson('/api/runs/detail?id=does-not-exist');
    assert.equal(missingDetailRes.status, 404);
    assert.match(missingDetailRes.headers['content-type'], /application\/json/);
    assert.match(missingDetailRes.headers['cache-control'], /no-store/);
    assert.equal(missingDetailRes.data.ok, false);
    assert.equal(missingDetailRes.data.error, 'not_found');

    const emptyIdRes = await sidecar.getJson('/api/runs/detail');
    assert.equal(emptyIdRes.status, 400);
    assert.match(emptyIdRes.headers['content-type'], /application\/json/);
    assert.match(emptyIdRes.headers['cache-control'], /no-store/);
    assert.equal(emptyIdRes.data.ok, false);
    assert.equal(emptyIdRes.data.error, 'invalid_run_id');

    const traversalIdRes = await sidecar.getJson('/api/runs/detail?id=../secrets');
    assert.equal(traversalIdRes.status, 400);
    assert.match(traversalIdRes.headers['content-type'], /application\/json/);
    assert.match(traversalIdRes.headers['cache-control'], /no-store/);
    assert.equal(traversalIdRes.data.ok, false);
    assert.equal(traversalIdRes.data.error, 'invalid_run_id');

    const statsRes = await sidecar.getJson('/api/stats?source=teamwork');
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.data.total_calls, 1);

    // 4. Token enforcement on POST /api/config
    const unauth = await sidecar.postJson('/api/config', { reasoning_effort: 'high' });
    assert.equal(unauth.status, 401);

    // 5. Authorized POST /api/config updates config.json + hooks.json + mcp_config.json
    const cfgRes = await sidecar.postJson(
      '/api/config',
      {
        reasoning_effort: 'high',
        hook_enabled: true,
      },
      { 'X-Sidecar-Token': 'test-secret-token' }
    );
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.ok, true);
    assert.equal(cfgRes.data.config.default_reasoning_effort, 'high');
    assert.equal(cfgRes.data.config.hook_enabled, true);
    assert.equal(cfgRes.data.doctor.mode, process.platform === 'win32' ? 'windows' : 'posix');
    assert.equal(cfgRes.data.doctor.hook.enabled, true);

    const invalidRes = await sidecar.postJson(
      '/api/config',
      { reasoning_effort: 'invalid-effort' },
      { 'X-Sidecar-Token': 'test-secret-token' }
    );
    assert.equal(invalidRes.status, 400);
    assert.match(invalidRes.headers['content-type'], /application\/json/);
    assert.match(invalidRes.headers['cache-control'], /no-store/);
    assert.equal(invalidRes.data.ok, false);
    assert.equal(invalidRes.data.error, 'invalid_config');

    const badTypeRes = await sidecar.postJson(
      '/api/config',
      { timeout_seconds: -5 },
      { 'X-Sidecar-Token': 'test-secret-token' }
    );
    assert.equal(badTypeRes.status, 400);
    assert.match(badTypeRes.headers['content-type'], /application\/json/);
    assert.match(badTypeRes.headers['cache-control'], /no-store/);
    assert.equal(badTypeRes.data.ok, false);
    assert.equal(badTypeRes.data.error, 'invalid_config');

    // Repo hooks.json untouched
    assert.equal(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'), repoHooksBefore);
  } finally {
    await sidecar.stop();
    await sb.cleanup();
  }
});

test('Sidecar exposes responsibilities, gateways, runtimes, and direct action routes cleanly', async (t) => {
  const sb = createSandbox('agy-hub-new-routes-');
  t.after(() => sb.cleanup());
  mkdirSync(join(sb.pluginRoot, 'rules'), { recursive: true });
  writeFileSync(
    join(sb.pluginRoot, 'rules', 'AGENTS.md'),
    '<!-- agy-hub:responsibilities:start -->\nold\n<!-- agy-hub:responsibilities:end -->\n',
    'utf8',
  );

  const api = await startSidecar({
    captureLaunches: true,
    env: {
      AGY_HUB_DATA_DIR: sb.dataDir,
      AGY_HUB_PLUGIN_ROOT: sb.pluginRoot,
      CODEX_HOME: sb.codexHome,
    },
  });
  sb.track(() => api.stop());

  const respGet = await api.getJson('/api/responsibilities');
  assert.equal(respGet.status, 200);
  assert.equal(respGet.data.ok, true);

  const presetRes = await api.postJson('/api/responsibilities/preset', { preset: 'dual-engine' });
  assert.equal(presetRes.status, 200);
  assert.equal(presetRes.data.config.preset, 'dual-engine');
  assert.match(readFileSync(join(sb.pluginRoot, 'rules', 'AGENTS.md'), 'utf8'), /Dual-Engine|backend-dsh/);

  const gwSave = await api.postJson('/api/gateways/save', {
    id: 'ds-custom',
    name: 'DeepSeek Direct',
    protocol: 'openai-completions',
    base_url: 'https://api.deepseek.com/v1',
    auth_type: 'secret',
    secret_ref: 'ds-custom',
    default_model: 'deepseek-chat',
    models: ['deepseek-chat'],
    preferred_backend: 'dsh',
    enabled: true,
    api_key: 'sk-abc123456789',
  });
  assert.equal(gwSave.status, 200);
  assert.equal(gwSave.data.saved.has_secret, true);

  const gwDef = await api.postJson('/api/gateways/default', { id: 'ds-custom' });
  assert.equal(gwDef.status, 200);
  assert.equal(gwDef.data.default_gateway_id, 'ds-custom');

  const rtGet = await api.getJson('/api/runtimes');
  assert.equal(rtGet.status, 200);
  assert.ok(rtGet.data.backends.codex);
  assert.ok(rtGet.data.backends.dsh);

  const directRes = await api.postJson('/api/action/direct', {
    prompt: 'Analyze backend module',
    cd: sb.root,
    backend: 'dsh',
    gateway_id: 'ds-custom',
    model: 'deepseek-chat',
  });
  assert.equal(directRes.status, 200);
  assert.equal(directRes.data.ok, true);
  assert.ok(directRes.data.run_id);

  const gwDel = await api.postJson('/api/gateways/delete', { id: 'ds-custom' });
  assert.equal(gwDel.status, 200);
  assert.equal(gwDel.data.gateways.some((g) => g.id === 'ds-custom'), false);

  const wakeInitial = await api.getJson('/api/quota/wake');
  assert.equal(wakeInitial.status, 200);
  assert.equal(wakeInitial.data.ok, true);
  assert.equal(wakeInitial.data.wake.auto, false);

  const wakeBad = await api.postJson('/api/quota/wake/config', { auto: 'yes' });
  assert.equal(wakeBad.status, 400);

  const wakeOn = await api.postJson('/api/quota/wake/config', { auto: true });
  assert.equal(wakeOn.status, 200);
  assert.equal(wakeOn.data.ok, true);
  assert.equal(wakeOn.data.wake.auto, true);

  const wakeOff = await api.postJson('/api/quota/wake/config', { auto: false });
  assert.equal(wakeOff.status, 200);
  assert.equal(wakeOff.data.wake.auto, false);
});
