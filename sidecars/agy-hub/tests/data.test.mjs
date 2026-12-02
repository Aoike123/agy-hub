import assert from 'node:assert/strict';
import fs, { appendFileSync, mkdirSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox } from './helpers/sidecar-harness.mjs';

process.env.AGY_HUB_NO_SERVER = '1';
const {
  buildSessionTree,
  computeStats,
  computeWorkedBlocks,
  getRunDetail,
  readHistoryRuns,
  readRunEvents,
} = await import('../dist/main.mjs');
const { applyLiveness, normalizeWorkspacePath, runMatchesWorkspaces } = await import('../../../dist/core/history.js');

test('session turns preview folded whitespace and preserve Unicode at the 300-character boundary', (t) => {
  const sb = createSandbox('agy-summary-preview-');
  t.after(() => sb.cleanup());
  const boundary = '字'.repeat(299) + '😀';
  const cases = [
    ['', ''],
    ['one\t \r\ntwo', 'one two'],
    [boundary, boundary],
    [boundary + '末', boundary + '…'],
    ['a' + ' '.repeat(300) + 'b', 'a b…'],
  ];
  const records = cases.map(([summary], i) => ({ run_id: String(i), summary }));
  writeFileSync(join(sb.dataDir, 'history.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
  const runs = readHistoryRuns(sb.dataDir);
  for (const lite of [true, false]) {
    const turns = buildSessionTree(runs, 100, lite).flatMap(session => session.runs);
    assert.equal(turns.length, cases.length);
    for (const turn of turns) {
      const [summary, preview] = cases[Number(turn.run_id)];
      assert.equal(turn.summary_preview, preview);
      assert.equal(turn.summary, lite ? '' : summary);
      assert.equal(turn.summary_truncated ?? false, lite && summary.length > 0);
    }
  }
});

test('readHistoryRuns reuses the stat snapshot, returns fresh arrays and invalidates on mtime or size', (t) => {
  const sb = createSandbox('agy-history-cache-');
  t.after(() => sb.cleanup());
  const path = join(sb.dataDir, 'history.jsonl');
  const read = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  const firstTime = 1700000000;
  writeFileSync(path, '{"run_id":"a"}\n');
  utimesSync(path, firstTime, firstTime);
  readHistoryRuns(sb.dataDir).pop();
  assert.deepEqual(readHistoryRuns(sb.dataDir).map(r => r.run_id), ['a']);
  assert.equal(read.mock.callCount(), 1);
  writeFileSync(path, '{"run_id":"b"}\n');
  utimesSync(path, firstTime + 1, firstTime + 1);
  assert.equal(readHistoryRuns(sb.dataDir)[0].run_id, 'b');
  appendFileSync(path, '{"run_id":"c"}\n');
  utimesSync(path, firstTime + 1, firstTime + 1);
  assert.deepEqual(readHistoryRuns(sb.dataDir).map(r => r.run_id), ['b', 'c']);
  assert.equal(read.mock.callCount(), 3);
});

test('readHistoryRuns distinguishes missing and unreadable history with and without a snapshot', (t) => {
  const sb = createSandbox('agy-history-error-');
  t.after(() => sb.cleanup());
  const path = join(sb.dataDir, 'history.jsonl');
  assert.deepEqual(readHistoryRuns(sb.dataDir), []);
  mkdirSync(path);
  assert.throws(() => readHistoryRuns(sb.dataDir), err => Boolean(err.code && err.code !== 'ENOENT'));
  rmdirSync(path);
  writeFileSync(path, '{"run_id":"saved"}\n');
  const saved = readHistoryRuns(sb.dataDir);
  unlinkSync(path);
  mkdirSync(path);
  readHistoryRuns(sb.dataDir).pop();
  assert.deepEqual(readHistoryRuns(sb.dataDir), saved);
  rmdirSync(path);
  assert.deepEqual(readHistoryRuns(sb.dataDir), []);
});

test('readRunEvents reads only appended bytes, joins partial UTF-8 lines and resets after rewrites', (t) => {
  const sb = createSandbox('agy-event-tail-');
  t.after(() => sb.cleanup());
  const path = join(sb.runsDir, 'tail.jsonl');
  const events = () => readRunEvents(sb.dataDir, 'tail');
  const first = '{"seq":8,"kind":"step"}\n';
  const line = Buffer.from('{"kind":"message","text":"完成"}\r\n');
  const cut = line.indexOf('成') + 1;
  writeFileSync(path, Buffer.concat([Buffer.from(first), line.subarray(0, cut)]));
  const read = t.mock.method(fs, 'readSync');
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(events().map(e => e.seq), [8]);
  events().pop();
  assert.equal(read.mock.callCount(), 1);
  appendFileSync(path, line.subarray(cut, -1));
  assert.deepEqual(events().map(e => e.seq), [8]);
  assert.equal(read.mock.calls.at(-1).arguments[4], Buffer.byteLength(first) + cut);
  appendFileSync(path, '\n{"seq":2,"kind":"command"}\n');
  const appended = events();
  assert.equal(read.mock.calls.at(-1).arguments[4], Buffer.byteLength(first) + line.length - 1);
  assert.deepEqual(appended.map(e => e.seq), [2, 8, 9]);
  assert.equal(appended.at(-1).text, '完成');
  const detail = () => getRunDetail(sb.dataDir, 'tail');
  assert.equal(detail().worked_blocks[0].event_count, 2);
  writeFileSync(path, '{"kind":"step"}\n');
  assert.deepEqual(events().map(e => e.seq), [1]);
  assert.equal(read.mock.calls.at(-1).arguments[4], 0);
  assert.equal(detail().worked_blocks[0].event_count, 1);
  writeFileSync(path, '{"kind":"message","text":"replacement"}\n');
  utimesSync(path, 1600000000, 1600000000);
  assert.deepEqual(events().map(e => e.kind), ['message']);
  assert.equal(read.mock.calls.at(-1).arguments[4], 0);
  assert.deepEqual(detail().worked_blocks, []);
});

test('history merges usage and conversation IDs and aggregates scoped stats and session turns', async (t) => {
  const sb = createSandbox('agy-scoped-history-');
  t.after(() => sb.cleanup());
  const shared = { source: 'teamwork', cd: 'D:\\Work Dir\\Proj', conversation_id: ' conv ', session_id: 'session' };
  const rows = [
    { ...shared, run_id: 'a', event: 'run.started', timestamp: '2026-01-01T00:00:00Z', usage: { input_tokens: 10, output_tokens: true } },
    { run_id: 'a', event: 'run.finished', finished_at: '2026-02-01T00:00:00Z', conversation_id: ' ', usage: { input_tokens: false } },
    { ...shared, run_id: 'b', timestamp: '2026-02-02T00:00:00Z', usage: { input_tokens: 999 } },
    { run_id: 'b', status: 'cancelled', cd: 'D:/Work Dir/Proj/src', reasoning_effort: 'high', model: 'm',
      usage: { input_tokens: 30, cached_input_tokens: 20, output_tokens: 4, reasoning_output_tokens: -1 } },
    { ...shared, run_id: 'other-conv', conversation_id: 'other', timestamp: '2026-01-02', usage: [] },
    { ...shared, run_id: 'neighbour', cd: 'D:/Work Dir/Project', session_id: '', usage: { output_tokens: '1' }, timestamp: '2026-02-02' },
    { ...shared, run_id: 'older', session_id: '', usage: {}, timestamp: '2025-12-31' },
  ];
  writeFileSync(join(sb.dataDir, 'history.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  const runs = readHistoryRuns(sb.dataDir);
  const tree = buildSessionTree(runs).find((s) => s.session_id === 'session');
  assert.deepEqual(tree.conversation_ids, ['conv', 'other']);
  assert.equal(tree.cd, 'D:/Work Dir/Proj/src');
  assert.equal(tree.runs.at(-1).cd, tree.cd);
  assert.equal(tree.runs.at(-1).conversation_id, 'conv');
  assert.equal(tree.runs.at(-1).status, 'cancelled');
  assert.equal(tree.runs.at(-1).usage.input_tokens, 30);
  assert.equal(tree.runs.find((r) => r.run_id === 'other-conv').usage, null);
  assert.equal(buildSessionTree(runs).find((s) => s.latest_run_id === 'older').usage_totals, null);
  assert.equal(normalizeWorkspacePath('file:///D:/Work%20Dir/Proj/'), 'd:/work dir/proj');
  assert.equal(runMatchesWorkspaces('/mnt/d/Work Dir/Proj/sub', ['D:\\WORK DIR\\PROJ']), false);
  const stats = computeStats(sb.dataDir, { source: 'teamwork', since: '2026-02-01T01:00:00+01:00', conversation_id: 'conv',
    workspaces: JSON.stringify(['file:///D:/Work%20Dir/Proj/']), limit: 1 });
  assert.equal(stats.total_calls, 2);
  assert.deepEqual(stats.recent_runs.map((run) => run.run_id), ['b']);
  assert.equal(stats.cancelled_count, 1);
  assert.equal(stats.error_count, 0);
  assert.deepEqual(stats.usage_totals, { input_tokens: 40, cached_input_tokens: 20, output_tokens: 4, reasoning_output_tokens: 0 });
  assert.deepEqual(tree.usage_totals, stats.usage_totals);
  assert.equal(stats.cache_hit_rate, 0.5);
  assert.deepEqual(stats.by_effort, { auto: 1, high: 1 });
  assert.deepEqual(stats.by_model, { '': 1, m: 1 });
  assert.equal(computeStats(runs, { workspaces: '{' }).total_calls, 5);
  assert.equal(computeStats(runs, { conversation_id: 'other' }).total_calls, 1);
});

test('applyLiveness uses marker and timeout grace periods without mutating history', async (t) => {
  const sb = createSandbox('agy-liveness-');
  t.after(() => sb.cleanup());
  const active = join(sb.dataDir, 'active');
  mkdirSync(active);
  const ages = { stale: 181, recent: 179, live: 500, dead: 31, starting: 10, future: -60, cancelled: 500 };
  for (const [id, pid] of [['live', process.pid], ['dead', 2147483647], ['starting', 2147483647]]) {
    writeFileSync(join(active, id + '.json'), JSON.stringify({ pid }));
  }
  const rows = Object.entries(ages).map(([run_id, age]) => ({
    run_id, status: run_id === 'cancelled' ? 'cancelled' : 'running', timestamp: new Date(Date.now() - age * 1000).toISOString(),
    error: run_id === 'dead' ? 'Existing error' : '',
  }));
  writeFileSync(join(sb.dataDir, 'history.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  const runs = readHistoryRuns(sb.dataDir);
  const live = applyLiveness(runs, sb.dataDir, 60);
  assert.deepEqual(live.map((r) => r.status), ['error', 'running', 'running', 'error', 'running', 'running', 'cancelled']);
  assert.equal(live[0].error, 'Run did not report completion (worker may have exited).');
  assert.equal(live[3].error, 'Existing error');
  assert.equal(runs[0].status, 'running');
  assert.deepEqual(readHistoryRuns(sb.dataDir), runs);
});

test('readHistoryRuns merges run.started + run.finished without clobbering metadata and skips malformed lines', async () => {
  const sb = createSandbox('agy-data-merge-');
  try {
    const lines = [
      JSON.stringify({
        schema_version: 1,
        event: 'run.started',
        run_id: 'run-1',
        timestamp: '2026-11-30T03:00:00Z',
        status: 'running',
        source: 'teamwork',
        mode: 'wsl',
        title: 'Implement auth parser',
        title_source: 'explicit',
        prompt_preview: 'Implement auth parser',
        cd: 'd:\\repo',
        session_id: 'sess-A',
        events_file: 'runs/run-1.jsonl',
      }),
      '',
      '{"truncated_json_line": ',
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-1',
        finished_at: '2026-11-30T03:00:12Z',
        duration_ms: 12000,
        status: 'completed',
        title: '',
        session_id: 'sess-A',
        changed_files: ['M src/auth.ts', 'A tests/auth.test.ts'],
        summary: 'Implemented parser',
      }),
    ];
    writeFileSync(join(sb.dataDir, 'history.jsonl'), lines.join('\n') + '\n', 'utf8');

    const runs = readHistoryRuns(sb.dataDir);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'completed');
    assert.equal(runs[0].source, 'teamwork');
    assert.equal(runs[0].mode, 'wsl');
    assert.equal(runs[0].title, 'Implement auth parser');
    assert.equal(runs[0].timestamp, '2026-11-30T03:00:00Z');
    assert.equal(runs[0].finished_at, '2026-11-30T03:00:12Z');
    assert.equal(runs[0].duration_ms, 12000);
    assert.equal(runs[0].changed_files_count, 2);
    assert.deepEqual(runs[0].changed_files, ['M src/auth.ts', 'A tests/auth.test.ts']);
  } finally {
    await sb.cleanup();
  }
});

test('buildSessionTree nests SESSION_ID turns chronologically, protects cycles, and isolates empty session_id runs', () => {
  const runs = [
    {
      schema_version: 1,
      event: 'run.finished',
      run_id: 'r2',
      timestamp: '2026-11-30T03:05:00Z',
      finished_at: '2026-11-30T03:05:04Z',
      duration_ms: 4000,
      status: 'completed',
      source: 'teamwork',
      title: 'Follow-up turn',
      prompt_preview: '',
      cd: '',
      session_id: 'sess-1',
      parent_session_id: '',
      is_continuation: true,
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'high',
      sandbox: 'workspace-write',
      changed_files: ['M a.ts'],
      changed_files_count: 1,
      summary: '',
      error: '',
      events_file: '',
    },
    {
      schema_version: 1,
      event: 'run.finished',
      run_id: 'r1',
      timestamp: '2026-11-30T03:01:00Z',
      finished_at: '2026-11-30T03:01:06Z',
      duration_ms: 6000,
      status: 'completed',
      source: 'teamwork',
      title: 'Initial turn',
      prompt_preview: '',
      cd: '',
      session_id: 'sess-1',
      parent_session_id: '',
      is_continuation: false,
      mode: 'windows',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'high',
      sandbox: 'workspace-write',
      changed_files: [],
      changed_files_count: 0,
      summary: '',
      error: '',
      events_file: '',
    },
    {
      schema_version: 1,
      event: 'run.finished',
      run_id: 'r-empty-1',
      timestamp: '2026-11-30T03:02:00Z',
      finished_at: '2026-11-30T03:02:01Z',
      duration_ms: 1000,
      status: 'error',
      source: 'codex',
      title: 'Failed before session',
      prompt_preview: '',
      cd: '',
      session_id: '',
      parent_session_id: '',
      is_continuation: false,
      mode: 'windows',
      model: '',
      reasoning_effort: 'medium',
      sandbox: 'read-only',
      changed_files: [],
      changed_files_count: 0,
      summary: '',
      error: 'cli error',
      events_file: '',
    },
    {
      schema_version: 1,
      event: 'run.finished',
      run_id: 'r-empty-2',
      timestamp: '2026-11-30T03:03:00Z',
      finished_at: '2026-11-30T03:03:01Z',
      duration_ms: 1000,
      status: 'completed',
      source: 'codex',
      title: 'Second empty session',
      prompt_preview: '',
      cd: '',
      session_id: '',
      parent_session_id: '',
      is_continuation: false,
      mode: 'windows',
      model: '',
      reasoning_effort: 'medium',
      sandbox: 'read-only',
      changed_files: [],
      changed_files_count: 0,
      summary: '',
      error: '',
      events_file: '',
    },
    // Cycle guard test
    {
      schema_version: 1,
      event: 'run.finished',
      run_id: 'r-cyc-a',
      timestamp: '2026-11-30T03:00:10Z',
      finished_at: '2026-11-30T03:00:12Z',
      duration_ms: 2000,
      status: 'completed',
      source: 'codex',
      title: 'Cycle A',
      prompt_preview: '',
      cd: '',
      session_id: 'cyc-a',
      parent_session_id: 'cyc-b',
      is_continuation: false,
      mode: 'windows',
      model: '',
      reasoning_effort: 'medium',
      sandbox: 'read-only',
      changed_files: [],
      changed_files_count: 0,
      summary: '',
      error: '',
      events_file: '',
    },
    {
      schema_version: 1,
      event: 'run.finished',
      run_id: 'r-cyc-b',
      timestamp: '2026-11-30T03:00:11Z',
      finished_at: '2026-11-30T03:00:13Z',
      duration_ms: 2000,
      status: 'completed',
      source: 'codex',
      title: 'Cycle B',
      prompt_preview: '',
      cd: '',
      session_id: 'cyc-b',
      parent_session_id: 'cyc-a',
      is_continuation: false,
      mode: 'windows',
      model: '',
      reasoning_effort: 'medium',
      sandbox: 'read-only',
      changed_files: [],
      changed_files_count: 0,
      summary: '',
      error: '',
      events_file: '',
    },
  ];

  const tree = buildSessionTree(runs, 50);
  // 1 group for sess-1, 2 separate groups for empty session_id, plus cycle nodes (no hang!)
  const sess1 = tree.find((n) => n.session_key === 'session:codex:sess-1');
  assert.ok(sess1);
  assert.equal(sess1.turn_count, 2);
  assert.equal(sess1.runs[0].run_id, 'r1');
  assert.equal(sess1.runs[1].run_id, 'r2');
  assert.equal(sess1.runs[0].is_continuation, false);
  assert.equal(sess1.runs[1].is_continuation, true);
  assert.equal(sess1.total_duration_ms, 10000);
  assert.equal(sess1.latest_run_id, 'r2');
  assert.equal(sess1.changed_files_count, 1);

  assert.ok(tree.some((n) => n.session_key === 'run:r-empty-1'));
  assert.ok(tree.some((n) => n.session_key === 'run:r-empty-2'));
  assert.equal(tree[0].session_key, 'session:codex:sess-1');
});

test('getRunDetail computes full WorkedBlocks before slicing after=<seq> and rejects path traversal', async () => {
  const sb = createSandbox('agy-data-detail-');
  try {
    writeFileSync(
      join(sb.dataDir, 'history.jsonl'),
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-42',
        timestamp: '2026-11-30T03:10:00Z',
        finished_at: '2026-11-30T03:10:08Z',
        duration_ms: 8000,
        status: 'completed',
        source: 'codex',
        title: 'Run tests',
        session_id: 's42',
        events_file: 'runs/run-42.jsonl',
      }) + '\n',
      'utf8'
    );

    const events = [
      { seq: 1, ts: '2026-11-30T03:10:00Z', kind: 'prompt', text: 'Run pytest' },
      { seq: 2, ts: '2026-11-30T03:10:01Z', kind: 'step', phase_id: 'p1', duration_ms: 2100, title: 'Reading files' },
      { seq: 3, ts: '2026-11-30T03:10:03Z', kind: 'command', phase_id: 'p1', duration_ms: 1900, command: 'uv run pytest' },
      { seq: 4, ts: '2026-11-30T03:10:05Z', kind: 'command_output', phase_id: 'p1', text: '52 passed', exit_code: 0 },
      { seq: 5, ts: '2026-11-30T03:10:06Z', kind: 'message', text: 'All tests passed.' },
      { seq: 6, ts: '2026-11-30T03:10:07Z', kind: 'step', phase_id: 'p2', duration_ms: 1000, title: 'Final check' },
    ];
    writeFileSync(
      join(sb.runsDir, 'run-42.jsonl'),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8'
    );

    const full = getRunDetail(sb.dataDir, 'run-42', 0);
    assert.equal(full.ok, true);
    assert.equal(full.events.length, 6);
    assert.equal(full.next_seq, 6);
    assert.equal(full.worked_blocks.length, 2);
    assert.equal(full.worked_blocks[0].label, 'Worked for 4s');
    assert.equal(full.worked_blocks[0].start_seq, 2);
    assert.equal(full.worked_blocks[0].end_seq, 4);
    assert.equal(full.worked_blocks[1].label, 'Worked for 1s');

    // Incremental polling after seq 4 still preserves full worked_blocks!
    const incr = getRunDetail(sb.dataDir, 'run-42', 4);
    assert.equal(incr.ok, true);
    assert.deepEqual(incr.events.map((e) => e.seq), [5, 6]);
    assert.equal(incr.next_seq, 6);
    assert.equal(incr.worked_blocks.length, 2);
    assert.equal(incr.worked_blocks[0].label, 'Worked for 4s');
    assert.equal(Object.hasOwn(incr, 'worked_blocks_omitted'), false);
    const lite = getRunDetail(sb.dataDir, 'run-42', 4, { lite: true });
    assert.deepEqual(lite, { ...incr, worked_blocks: [], worked_blocks_omitted: true });
    assert.deepEqual(getRunDetail(sb.dataDir, 'run-42', 4), incr);

    const bad = getRunDetail(sb.dataDir, '../secrets', 0);
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid_run_id');

    const blocks = computeWorkedBlocks(events);
    assert.equal(blocks.length, 2);
  } finally {
    await sb.cleanup();
  }
});

test('computeStats deduplicates merged runs and filters by source and limit', async () => {
  const sb = createSandbox('agy-data-stats-');
  try {
    const records = [
      { event: 'run.started', run_id: 'a1', timestamp: '2026-11-30T03:00:00Z', status: 'running', source: 'codex', title: 'A1' },
      { event: 'run.finished', run_id: 'a1', finished_at: '2026-11-30T03:00:02Z', duration_ms: 2000, status: 'completed', source: 'codex' },
      { event: 'run.finished', run_id: 't1', timestamp: '2026-11-30T03:01:00Z', finished_at: '2026-11-30T03:01:04Z', duration_ms: 4000, status: 'completed', source: 'teamwork', title: 'T1' },
      { event: 'run.finished', run_id: 't2', timestamp: '2026-11-30T03:02:00Z', finished_at: '2026-11-30T03:02:06Z', duration_ms: 6000, status: 'timeout', source: 'teamwork', title: 'T2' },
    ];
    writeFileSync(join(sb.dataDir, 'history.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const all = computeStats(sb.dataDir, { limit: 10 });
    assert.equal(all.total_calls, 3);
    assert.equal(all.by_source.codex, 1);
    assert.equal(all.by_source.teamwork, 2);
    assert.equal(all.success_count, 2);
    assert.equal(all.error_count, 1);
    assert.equal(all.avg_duration_ms, 4000);
    assert.equal(all.recent_runs[0].run_id, 't2');

    const tw = computeStats(sb.dataDir, { limit: 1, source: 'teamwork' });
    assert.equal(tw.total_calls, 2);
    assert.equal(tw.by_source.teamwork, 2);
    assert.equal(tw.by_source.codex, 0);
    assert.equal(tw.recent_runs.length, 1);
    assert.equal(tw.recent_runs[0].run_id, 't2');
  } finally {
    await sb.cleanup();
  }
});

test('readHistoryRuns preserves >200 changed_files_count, trims IDs, and defaults run.started missing status to running', async () => {
  const sb = createSandbox('agy-data-polish-');
  try {
    const overflowFiles = Array.from({ length: 200 }, (_, i) => `M src/file_${i}.ts`);
    overflowFiles.push('... (+50 more)');

    const lines = [
      // 1. run.started with omitted status and padded session_id/run_id
      JSON.stringify({
        schema_version: 1,
        event: 'run.started',
        run_id: '  run-active-1  ',
        timestamp: '2026-11-30T04:00:00Z',
        source: 'codex',
        title: 'Active without explicit status',
        session_id: '  sess-pad  ',
        parent_session_id: '  parent-pad  ',
      }),
      // 2. Overflow changed_files (>200) without explicit changed_files_count, plus merge with explicit 250
      JSON.stringify({
        schema_version: 1,
        event: 'run.started',
        run_id: 'run-big',
        timestamp: '2026-11-30T04:01:00Z',
        session_id: 'sess-pad ',
      }),
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: ' run-big ',
        finished_at: '2026-11-30T04:01:10Z',
        duration_ms: 10000,
        status: 'completed',
        session_id: 'sess-pad',
        changed_files: overflowFiles,
        changed_files_count: 250,
      }),
      // 3. Whitespace-only session_id must isolate as run:<id>, not merge
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-ws-1',
        timestamp: '2026-11-30T04:02:00Z',
        status: 'completed',
        session_id: '   ',
      }),
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-ws-2',
        timestamp: '2026-11-30T04:03:00Z',
        status: 'completed',
        session_id: '  ',
      }),
      // 4. Overflow count derived purely from "... (+17 more)" when changed_files_count is omitted
      JSON.stringify({
        schema_version: 1,
        event: 'run.finished',
        run_id: 'run-derived-overflow',
        timestamp: '2026-11-30T04:04:00Z',
        status: 'completed',
        changed_files: ['M a.ts', 'M b.ts', '... (+17 more)'],
      }),
    ];
    writeFileSync(join(sb.dataDir, 'history.jsonl'), lines.join('\n') + '\n', 'utf8');

    const runs = readHistoryRuns(sb.dataDir);
    const active = runs.find((r) => r.run_id === 'run-active-1');
    assert.ok(active);
    assert.equal(active.status, 'running');
    assert.equal(active.session_id, 'sess-pad');
    assert.equal(active.parent_session_id, 'parent-pad');

    const big = runs.find((r) => r.run_id === 'run-big');
    assert.ok(big);
    assert.equal(big.changed_files.length, 201);
    assert.equal(big.changed_files_count, 250);

    const derived = runs.find((r) => r.run_id === 'run-derived-overflow');
    assert.ok(derived);
    assert.equal(derived.changed_files_count, 19);

    const tree = buildSessionTree(runs, 50);
    // parent_session_id was trimmed to 'parent-pad', so sess-pad resolves under session:parent-pad
    const paddedSess = tree.find((n) => n.session_key === 'session:codex:parent-pad');
    assert.ok(paddedSess);
    assert.equal(paddedSess.turn_count, 2);
    assert.equal(paddedSess.status, 'running');
    assert.ok(tree.some((n) => n.session_key === 'run:run-ws-1'));
    assert.ok(tree.some((n) => n.session_key === 'run:run-ws-2'));
  } finally {
    await sb.cleanup();
  }
});

test('displayTitle normalizes explicit, summary-derived, and markdown-stripped prompt titles', async () => {
  const { displayTitle } = await import('../../../dist/core/history.js');
  const sb = createSandbox('agy-data-titles-');
  try {
    writeFileSync(
      join(sb.dataDir, 'history.jsonl'),
      [
        JSON.stringify({
          schema_version: 1,
          event: 'run.started',
          run_id: 'r-prompt-md',
          timestamp: '2026-11-30T05:00:00Z',
          status: 'running',
          title: '## 目标',
          prompt_preview: '## 目标\n升级 `agy-codex` 的 [Sidecar](https://example.com) 后端',
          session_id: '',
        }),
        JSON.stringify({
          schema_version: 1,
          event: 'run.finished',
          run_id: 'r-legacy-sum',
          timestamp: '2026-11-30T05:01:00Z',
          finished_at: '2026-11-30T05:01:10Z',
          duration_ms: 10000,
          status: 'completed',
          title: '## 目标',
          prompt_preview: '## 目标\n完成修复',
          summary: '**已完成** 全部接口升级。额外说明第二句。',
          session_id: 'sess-titles',
        }),
        JSON.stringify({
          schema_version: 1,
          event: 'run.finished',
          run_id: 'r-explicit-turn',
          timestamp: '2026-11-30T05:02:00Z',
          finished_at: '2026-11-30T05:02:05Z',
          duration_ms: 5000,
          status: 'completed',
          title: '显式覆盖标题',
          title_source: 'explicit',
          summary: '不会被这段摘要覆盖。',
          session_id: 'sess-titles',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const runs = readHistoryRuns(sb.dataDir);
    assert.equal(runs.find((r) => r.run_id === 'r-prompt-md')?.title, '升级 agy-codex 的 Sidecar 后端');
    assert.equal(runs.find((r) => r.run_id === 'r-legacy-sum')?.title, '已完成 全部接口升级');
    assert.equal(runs.find((r) => r.run_id === 'r-explicit-turn')?.title, '显式覆盖标题');
    assert.equal(displayTitle({ run_id: 'x', status: 'running', title: '', prompt_preview: '> - `hello` world', summary: '' }), 'hello world');

    const tree = buildSessionTree(runs, 20);
    const multi = tree.find((s) => s.session_key === 'session:codex:sess-titles');
    assert.ok(multi);
    // Latest turn has title_source === 'explicit', so session adopts it over first turn
    assert.equal(multi.title, '显式覆盖标题');
  } finally {
    await sb.cleanup();
  }
});
