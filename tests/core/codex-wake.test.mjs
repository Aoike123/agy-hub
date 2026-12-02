import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUTO_WAKE_COOLDOWN_MS, WAKE_PROMPT, WAKE_STATE_VERSION, buildCodexWakePayload,
  isCodexWeeklyActivelyRunning, isCodexWeeklyPendingStart, loadWakeState,
  pickCheapestCodexWakeModel, rankCodexWakeModels, reconcileCodexWakeState,
  saveWakeState, setCodexAutoWake, wakeCodexCycle,
} from '../../dist/core/codex-wake.js';

const now = Date.UTC(2026, 0, 1);
const weekly = { used_percent: 0, window_minutes: 10080, resets_at: now + 7 * 86400000 };
const pending = { observed_at: now, weekly };
const running = { ...pending, weekly: { ...weekly, used_percent: 1 } };
const catalog = [
  { slug: 'gpt-5.5', display_name: 'GPT 5.5', supported_reasoning_levels: ['none'] },
  { slug: 'gpt-5.4-mini', display_name: 'Mini', supported_reasoning_levels: ['low', 'minimal'] },
];

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-wake-test-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, quota: pending, nowFn: () => now, runProbe: t.mock.fn() };
}

test('state persists and defaults to disabled for missing, invalid or unsupported data', async t => {
  const opts = fixture(t);
  const { dataDir } = opts;
  const initial = loadWakeState(dataDir);
  assert.equal(initial.version, WAKE_STATE_VERSION);
  assert.equal(initial.auto, false);
  assert.equal((await wakeCodexCycle(opts)).reason, 'disabled');
  assert.equal(opts.runProbe.mock.callCount(), 0);
  const enabled = setCodexAutoWake(dataDir, true);
  assert.deepEqual(loadWakeState(dataDir), { ...initial, auto: true });
  saveWakeState(dataDir, { ...enabled, pending_latched: true, last_attempt_at: now });
  assert.deepEqual(setCodexAutoWake(dataDir, false), { ...initial, pending_latched: true, last_attempt_at: now });
  for (const raw of ['{', JSON.stringify({ ...enabled, version: 2 }), JSON.stringify({ ...enabled, auto: 'true' }),
    JSON.stringify({ ...enabled, last_attempt_at: 'yesterday' })]) {
    writeFileSync(join(dataDir, 'quota-wake.json'), raw);
    assert.deepEqual(loadWakeState(dataDir), initial);
  }
});

test('pending uses observation time and inclusive drift, active requires a future reset', () => {
  for (const drift of [-900000, 0, 900000]) {
    const quota = { ...pending, observed_at: now + drift };
    assert.equal(isCodexWeeklyPendingStart(quota, now + 86400000), true);
    assert.equal(isCodexWeeklyActivelyRunning(quota, now), false);
  }
  for (const observed_at of [null, '0', NaN, Infinity, now - 900001, now + 900001]) {
    assert.equal(isCodexWeeklyPendingStart({ weekly, observed_at }, now), false);
  }
  assert.equal(isCodexWeeklyPendingStart(running, now), false);
  assert.equal(isCodexWeeklyActivelyRunning(running, now), true);
  assert.equal(isCodexWeeklyActivelyRunning(running, weekly.resets_at), false);
  assert.equal(isCodexWeeklyActivelyRunning(null, now), false);
});

test('ranking uses catalog prices, stable ties, supported efforts and valid fallback candidates', () => {
  const unknown = { slug: 'preview-b', supported_reasoning_levels: ['high'] };
  const models = rankCodexWakeModels([null, unknown, ...catalog, { slug: '  ' },
    { slug: 'preview-a', supported_reasoning_levels: ['none', 'low'] }]);
  assert.deepEqual(models.map(({ id, effort }) => [id, effort]), [
    ['gpt-5.4-mini', 'minimal'], ['gpt-5.5', 'none'], ['preview-b', 'low'], ['preview-a', 'low'],
  ]);
  assert.deepEqual(pickCheapestCodexWakeModel(catalog), models[0]);
  assert.deepEqual(rankCodexWakeModels([]).map(m => m.id), ['gpt-6-luna', 'gpt-5.1-codex-mini', 'gpt-5.4-mini']);
  assert.equal(pickCheapestCodexWakeModel([{ slug: 'preview' }]).effort, 'low');
});

test('failed pre-probe write makes zero calls and releases the mutex', async t => {
  const opts = fixture(t);
  setCodexAutoWake(opts.dataDir, true);
  await assert.rejects(wakeCodexCycle({ ...opts, writeStateFn: async () => { throw Error('disk full'); } }), /disk full/);
  assert.equal(opts.runProbe.mock.callCount(), 0);
  assert.equal(loadWakeState(opts.dataDir).last_attempt_at, null);
  await wakeCodexCycle(opts);
  assert.equal(opts.runProbe.mock.callCount(), 1);
});

test('disk and memory enforce independent cooldowns, only active quota re-arms the latch', async t => {
  const opts = fixture(t);
  const { dataDir } = opts;
  const enabled = setCodexAutoWake(dataDir, true);
  assert.equal(AUTO_WAKE_COOLDOWN_MS, 43200000);
  saveWakeState(dataDir, { ...enabled, last_attempt_at: now - AUTO_WAKE_COOLDOWN_MS + 1 });
  assert.equal((await wakeCodexCycle(opts)).reason, 'cooldown');
  saveWakeState(dataDir, { ...enabled, last_attempt_at: now - AUTO_WAKE_COOLDOWN_MS });
  await wakeCodexCycle(opts);
  assert.equal((await wakeCodexCycle({ ...opts, nowFn: () => now + AUTO_WAKE_COOLDOWN_MS })).reason, 'latched');
  for (const quota of [null, { error: 'offline' }, pending]) {
    assert.equal(reconcileCodexWakeState(dataDir, quota, opts).pending_latched, true);
  }
  saveWakeState(dataDir, enabled); // Simulate losing the disk copy of the attempt.
  reconcileCodexWakeState(dataDir, null, opts);
  reconcileCodexWakeState(dataDir, { error: 'offline' }, opts);
  assert.equal((await wakeCodexCycle(opts)).reason, 'cooldown');
  saveWakeState(dataDir, { ...enabled, pending_latched: true });
  assert.equal(reconcileCodexWakeState(dataDir, running, opts).pending_latched, false);
  assert.equal(loadWakeState(dataDir).pending_latched, false);
  await wakeCodexCycle(opts);
  assert.equal(opts.runProbe.mock.callCount(), 2);
});

test('in-flight exclusion is per directory and completion preserves a concurrent opt-out', async t => {
  const opts = fixture(t);
  const other = fixture(t);
  setCodexAutoWake(opts.dataDir, true);
  setCodexAutoWake(other.dataDir, true);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = wakeCodexCycle({ ...opts, runProbe: () => gate });
  try {
    assert.equal((await wakeCodexCycle(opts)).reason, 'in_flight');
    assert.equal((await wakeCodexCycle(other)).skipped, false);
    setCodexAutoWake(opts.dataDir, false);
  } finally {
    release();
    await first;
  }
  assert.equal((await wakeCodexCycle(opts)).reason, 'disabled');
});

test('probe errors persist and refresh errors keep the attempt latched', async t => {
  const opts = fixture(t);
  setCodexAutoWake(opts.dataDir, true);
  const refreshQuota = t.mock.fn(() => { throw Error('refresh failed'); });
  await wakeCodexCycle({ ...opts, refreshQuota, runProbe: () => { throw Error('probe failed'); } });
  const failed = loadWakeState(opts.dataDir);
  assert.equal(failed.last_error, 'probe failed');
  assert.equal(failed.pending_latched, true);
  assert.equal(failed.last_success_at, null);
  assert.equal(refreshQuota.mock.callCount(), 0);
  reconcileCodexWakeState(opts.dataDir, running, opts);
  await wakeCodexCycle({ ...opts, nowFn: () => now + AUTO_WAKE_COOLDOWN_MS, refreshQuota });
  assert.equal(loadWakeState(opts.dataDir).pending_latched, true);
  assert.equal(loadWakeState(opts.dataDir).last_error, 'refresh failed');
});

test('success persists the attempt before probing and uses the forced refresh to detect activation', async t => {
  const opts = fixture(t);
  const { dataDir } = opts;
  setCodexAutoWake(dataDir, true);
  assert.equal((await wakeCodexCycle({ ...opts, quota: running })).reason, 'not_pending');
  assert.equal(opts.runProbe.mock.callCount(), 0);
  const model = { id: 'gpt-5.4-mini', display_name: 'Mini', effort: 'minimal' };
  const refreshQuota = t.mock.fn(() => running);
  const probe = t.mock.fn(args => {
    assert.deepEqual(args.model, model);
    assert.equal(args.effort, 'minimal');
    assert.equal(args.prompt, WAKE_PROMPT);
    assert.equal(args.prompt, 'Reply with only "OK". Do not use any tools.');
    const persisted = loadWakeState(dataDir);
    assert.equal(persisted.last_attempt_at, now);
    assert.equal(persisted.pending_latched, true);
  });
  const result = await wakeCodexCycle({ ...opts, catalog, runProbe: probe, refreshQuota });
  assert.deepEqual(result, { skipped: false, startedNow: true, error: null });
  assert.equal(probe.mock.callCount(), 1);
  assert.deepEqual(refreshQuota.mock.calls.map(call => call.arguments), [[true]]);
  const state = loadWakeState(dataDir);
  const timestamp = new Date(now).toISOString();
  assert.deepEqual(buildCodexWakePayload(state, running, { inFlight: false, catalog }), {
    auto: true, pending: false, latched: false, in_flight: false, model, last_error: null,
    last_model: model.id, last_model_name: 'Mini', last_attempt_at: timestamp, last_success_at: timestamp,
  });
  assert.equal((await wakeCodexCycle(opts)).reason, 'cooldown');
  saveWakeState(dataDir, { ...state, last_attempt_at: null });
  assert.equal((await wakeCodexCycle(opts)).skipped, false);
});
