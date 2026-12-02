import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import * as zlib from 'node:zlib';
import { readCodexQuota, readLiveCodexRateLimits } from '../../../dist/core/codex-quota.js';
import { resolveCodexHome } from '../../../dist/core/paths.js';
import { createSandbox } from './helpers/sidecar-harness.mjs';

function sandbox(t) {
  const sb = createSandbox();
  const original = process.env.CODEX_HOME;
  process.env.CODEX_HOME = sb.codexHome;
  t.after(async () => {
    if (original === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = original;
    await sb.cleanup();
  });
  assert.equal(resolveCodexHome(), sb.codexHome);
  const dir = join(sb.codexHome, 'sessions', '2026', '11');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function sample(time, totals, primary, secondary) {
  return {
    timestamp: new Date(time).toISOString(), type: 'event_msg', payload: {
      type: 'token_count', info: totals && { total_token_usage: totals },
      rate_limits: primary ? { plan_type: 'prolite', credits: { balance: '9.50' }, primary, secondary } : null,
    },
  };
}

function writeRows(path, rows) {
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

test('rollouts: snapshot order, per-session deltas across cycles, prices, cache invalidation and removal', async (t) => {
  const dir = sandbox(t);
  const path = join(dir, 'rollout-1.jsonl');
  const now = +new Date(2026, 10, 29, 12); // Sunday: 30 dates span six calendar weeks.
  const day = 86400000;
  const w = { window_minutes: 10080, resets_at: (now + day) / 1000, used_percent: 25 };
  const h = { window_minutes: 300, resets_at: (now + 3600000) / 1000, used_percent: 50 };
  const old = { ...w, resets_at: w.resets_at - 7 * 86400, used_percent: 50 };
  const base = { input_tokens: 1000000, cached_input_tokens: 500000, output_tokens: 100000, reasoning_output_tokens: 50000 };
  const last = { ...base, input_tokens: 2000000, output_tokens: 200000 };
  writeRows(path, [
    { type: 'session_meta', payload: { id: 'session-a', model: 'gpt-6.2-sol' } },
    sample(now - 7 * day, base, old, null),
    { type: 'turn_context', payload: { collaboration_mode: { settings: { model: 'gpt-6.2-astra' } } } },
    sample(now, last, h, w), sample(now, last, w, h),
  ]);
  // The same logical session can appear in multiple files. Quota-only records
  // and repeated cumulative counters must not become calls.
  const copy = join(dir, 'rollout-copy.jsonl');
  copyFileSync(path, copy);
  appendFileSync(path, '{unfinished');
  let q = await readCodexQuota(now);
  assert.equal(q.observed_at, now);
  assert.equal(q.plan_type, 'prolite');
  assert.equal(q.credits.balance, '9.50');
  assert.equal(q.weekly.remaining_percent, 75);
  assert.equal(q.weekly.reset_in_seconds, 86400);
  assert.equal(q.five_hour.remaining_percent, 50);
  assert.equal(q.five_hour.spend_usd, 12);
  assert.equal(q.five_hour.capacity_usd, 24);
  assert.deepEqual(q.cycles.map(c => c.capacity_usd), [4.1, 48]);
  assert.equal(q.weekly.peak_change_pct, 0);
  assert.ok(Math.abs(q.weekly.previous_change_pct - (48 / 4.1 - 1) * 100) < 1e-9);
  assert.deepEqual(q.overview.all, {
    ...last, sessions: 1, calls: 2, total_tokens: 1700000, spend_usd: 14.05, cost_partial: false, weekly_percent: 75,
  });
  assert.equal(q.overview.today.total_tokens, 1100000);
  assert.equal(q.overview['7d'].calls, 1);
  assert.equal(q.overview['30d'].calls, 2);
  assert.equal(q.heatmap.active_days, 2);
  assert.deepEqual(q.heatmap.weeks.map(row => row.length), [7, 7, 7, 7, 7]);
  const dates = q.heatmap.weeks.flat().filter(Boolean);
  assert.equal(new Set(dates.map(d => d.date)).size, 30);
  for (const row of q.heatmap.weeks) row.forEach((d, i) => {
    if (d) assert.equal(new Date(d.date + 'T12:00:00').getDay(), i);
  });
  assert.deepEqual(await readCodexQuota(now), q);
  unlinkSync(copy);
  appendFileSync(path, '\n' + JSON.stringify(sample(now + 1000, null, { ...w, used_percent: 0 }, null)));
  q = await readCodexQuota(now + 1000);
  assert.equal(q.weekly.capacity_usd, null);
  assert.equal(q.five_hour, null);
  assert.equal(q.overview.all.calls, 2);
  unlinkSync(path);
  assert.equal((await readCodexQuota(now)).observed_at, null);
});

test('30 local dates, quartile intensity, missing pricing, fallback reset and range cutoffs', async (t) => {
  const dir = sandbox(t);
  const now = new Date(2026, 10, 29, 12);
  const rows = [];
  let cumulative = 0;
  for (let offset = -30; offset <= 0; offset++) {
    cumulative += offset + 31;
    const time = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 10);
    rows.push(sample(time, { input_tokens: cumulative }, { used_percent: 10, window_minutes: 10080 }, null));
  }
  writeRows(join(dir, 'rollout-unknown.jsonl'), rows);
  const q = await readCodexQuota(+now);
  assert.equal(q.weekly.capacity_usd, null);
  assert.ok(q.weekly.resets_at > +now);
  assert.equal(q.overview.all.spend_usd, null);
  assert.deepEqual(['today', '7d', '30d', 'all'].map(r => q.overview[r].calls), [1, 7, 30, 31]);
  assert.equal(q.heatmap.active_days, 30);
  assert.deepEqual([...new Set(q.heatmap.weeks.flat().filter(Boolean).map(d => d.level))].sort(), [1, 2, 3, 4]);
});

test('second-scale reset drift keeps one cycle and mixed pricing retains the priced subtotal', async (t) => {
  const dir = sandbox(t);
  const now = Date.now();
  const reset = Math.floor(now / 1000) + 86400;
  const weekly = { window_minutes: 10080, resets_at: reset, used_percent: 20 };
  writeRows(join(dir, 'rollout-mixed.jsonl'), [
    { type: 'turn_context', payload: { model: 'unlisted-model' } },
    sample(now - 2000, { input_tokens: 1000000 }, weekly, null),
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    sample(now - 1000, { input_tokens: 2000000 }, { ...weekly, resets_at: reset + 12, used_percent: 25 }, null),
    // A second session's delayed account sample should not inflate the range percentage.
    sample(now, null, { ...weekly, used_percent: 25 }, null),
  ]);
  writeRows(join(dir, 'rollout-unobserved.jsonl'), [
    { type: 'session_meta', payload: { id: 'other', model: 'gpt-6.2-sol' } },
    sample(now - 3000, { input_tokens: 1000000 }, null, null),
  ]);
  const q = await readCodexQuota(now);
  assert.equal(q.cycles.length, 1);
  assert.equal(q.overview.all.sessions, 2);
  assert.equal(q.overview.all.weekly_percent, 25);
  assert.equal(q.overview.all.spend_usd, 4);
  assert.equal(q.overview.all.cost_partial, true);
  assert.equal(q.weekly.spend_usd, 4);
  assert.equal(q.weekly.capacity_usd, 16);
  assert.equal(q.weekly.cost_partial, true);
});

const dayMs = 86_400_000;
const minute = 60_000;
const session = (id, model = 'gpt-6.2-sol') => ({ type: 'session_meta', payload: { id, model } });
const weekly = (end, used_percent) => ({ window_minutes: 10080, resets_at: end / 1000, used_percent });
const inputs = n => ({ input_tokens: n });

test('weekly capacity compares with the last valued cycle across an empty cycle', async t => {
  const dir = sandbox(t);
  const now = Date.UTC(2026, 10, 29, 12);
  const weeklyInputs = [292e6, 215e6, 0, 215e6];
  for (const [i, tokens] of weeklyInputs.entries()) {
    const time = now - (3 - i) * 7 * dayMs;
    const id = `week-${i}`;
    writeRows(join(dir, id + '.jsonl'), [session(id),
      sample(time, tokens ? inputs(tokens) : null, weekly(time + dayMs, tokens ? 100 : 0))]);
  }
  const { cycles } = await readCodexQuota(now, { skipLive: true });
  assert.deepEqual(cycles.map(c => c.capacity_usd), [584, 430, null, 430]);
  const [, , empty, current] = cycles;
  assert.equal(empty.used_percent, 0);
  assert.equal(empty.previous_change_pct, null);
  assert.equal(current.previous_change_pct, 0);
  assert.equal(current.peak_change_pct, (430 / 584 - 1) * 100);
});

test('compressed rollouts restore earlier weekly cycles and survive rotation without double counting', async t => {
  const dir = sandbox(t);
  const opts = { dataDir: join(resolveCodexHome(), 'ledger'), skipLive: true };
  const now = Date.now();
  const end = now + dayMs;
  const plain = join(dir, 'old.jsonl');
  const archive = plain + '.zst';
  // A rollout without session_meta uses its original path as the session ID.
  writeRows(plain, [{ type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    sample(now - 7 * dayMs, inputs(1e6), weekly(end - 7 * dayMs, 50))]);
  writeRows(join(dir, 'current.jsonl'), [session('B'), sample(now, inputs(2e6), weekly(end, 25))]);
  const original = await readCodexQuota(now, opts);
  assert.deepEqual(original.cycles.map(c => c.capacity_usd), [4, 16]);
  const input = readFileSync(plain);
  if (typeof zlib.zstdCompressSync === 'function') {
    writeFileSync(archive, zlib.zstdCompressSync(input));
  } else {
    const result = spawnSync('zstd', ['-qc'], { input, windowsHide: true });
    if (result.error?.code === 'ENOENT') return t.skip('No zstd decoder installed for this Node version');
    assert.equal(result.status, 0);
    writeFileSync(archive, result.stdout);
  }
  assert.deepEqual(await readCodexQuota(now, opts), original);
  unlinkSync(plain);
  writeFileSync(join(dir, 'broken.jsonl.zst'), Buffer.from('incomplete archive'));
  assert.deepEqual(await readCodexQuota(now, { skipLive: true }), original);
  assert.deepEqual(await readCodexQuota(now, { ...opts, dataDir: join(dir, 'fresh-ledger') }), original);
});

test('usage ledger reuses unchanged files on cold start and reparses only changed files', async t => {
  const dir = sandbox(t);
  const opts = { dataDir: join(resolveCodexHome(), 'ledger'), skipLive: true };
  const ledgerPath = join(opts.dataDir, 'usage-ledger.json');
  const path = join(dir, 'one.jsonl');
  const other = join(dir, 'other.jsonl');
  const now = Date.now();
  writeRows(path, [session('A'), sample(now - 1000, inputs(10))]);
  writeRows(other, [session('B'), sample(now, inputs(20))]);
  const before = await readCodexQuota(now, opts);
  utimesSync(ledgerPath, 1, 1);
  const { readCodexQuota: coldRead } = await import('../../../dist/core/codex-quota.js?ledger-hit');
  const reads = [];
  const original = fs.createReadStream;
  const spy = t.mock.method(fs, 'createReadStream', (file, options) => {
    reads.push(file);
    return original(file, options);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(await coldRead(now, opts), before);
  assert.deepEqual(reads, []);
  assert.equal(statSync(ledgerPath).mtimeMs, 1000);
  appendFileSync(path, JSON.stringify(sample(now, inputs(30))) + '\n');
  assert.equal((await coldRead(now, opts)).overview.all.input_tokens, 50);
  assert.deepEqual(reads, [path]);
});

test('deleted rollout keeps costs, activity and cycles across restart until the last sample expires', async t => {
  const dir = sandbox(t);
  const opts = { dataDir: join(resolveCodexHome(), 'ledger'), skipLive: true };
  const path = join(dir, 'long.jsonl');
  const copy = join(dir, 'short.jsonl');
  const now = Date.now();
  const end = now + dayMs;
  const rows = [session('A'), sample(now - 401 * dayMs, inputs(10), weekly(now - 400 * dayMs, 5))];
  writeRows(path, [...rows, sample(now, inputs(1e6), weekly(end, 25))]);
  writeRows(copy, rows);
  const original = await readCodexQuota(now, opts);
  assert.equal(original.overview.all.calls, 2);
  assert.equal(original.overview.all.spend_usd, 2);
  assert.equal(original.heatmap.active_days, 1);
  assert.equal(original.cycles.length, 2);
  const ledger = () => JSON.parse(readFileSync(join(opts.dataDir, 'usage-ledger.json'), 'utf8'));
  assert.equal(ledger().rollouts.A.path, path);
  unlinkSync(path);
  assert.deepEqual(await readCodexQuota(now, opts), original);
  unlinkSync(copy);
  const { readCodexQuota: coldRead } = await import('../../../dist/core/codex-quota.js?deleted');
  assert.deepEqual(await coldRead(now, opts), original);
  assert.equal((await coldRead(now + 400 * dayMs, opts)).overview.all.calls, 2);
  assert.equal((await coldRead(now + 400 * dayMs + 1, opts)).overview.all.calls, 0);
  assert.deepEqual(ledger(), { version: 2, rollouts: {} });
});

test('invalid JSON, unsupported versions and malformed usage samples rebuild from sessions', async t => {
  const dir = sandbox(t);
  const now = Date.now();
  const path = join(dir, 'fallback.jsonl');
  writeRows(path, [sample(now, inputs(75))]);
  for (const [i, broken] of ['{', '{"version":3,"rollouts":{}}', JSON.stringify({ version: 2, rollouts: {
    bad: { path, size: 1, mtimeMs: now, firstTime: now, samples: [null] },
  } })].entries()) {
    const dataDir = join(resolveCodexHome(), 'ledger-' + i);
    mkdirSync(dataDir);
    const ledgerPath = join(dataDir, 'usage-ledger.json');
    writeFileSync(ledgerPath, broken);
    assert.equal((await readCodexQuota(now, { dataDir, skipLive: true })).overview.all.input_tokens, 75);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.version, 2);
    assert.deepEqual(Object.keys(ledger.rollouts), [path]);
    assert.equal(ledger.rollouts[path].samples.length, 1);
  }
});

test('local activity includes every scanned date and only today in the 24 hourly bins', async t => {
  const dir = sandbox(t);
  const local = (month, date, hour = 0) => +new Date(2026, month - 1, date, hour);
  const now = local(4, 2, 22);
  writeRows(join(dir, 'activity.jsonl'), [
    { ...session('A'), timestamp: new Date(local(2, 26)).toISOString() },
    sample(local(2, 27), null, weekly(local(3, 3), 5), null),
    sample(local(3, 1), inputs(100), null, null),
    sample(local(4, 1, 21), inputs(120), null, null),
    sample(local(4, 2), { input_tokens: 180, cached_input_tokens: 10, output_tokens: 5 }, null, null),
    sample(local(4, 2, 21), { input_tokens: 190, cached_input_tokens: 10, output_tokens: 15 }, null, null),
    sample(local(4, 3), inputs(1000), null, null),
  ]);
  const q = await readCodexQuota(now);
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: 0, calls: 0 }));
  hourly[0] = { hour: 0, tokens: 55, calls: 1 };
  hourly[21] = { hour: 21, tokens: 20, calls: 1 };
  assert.deepEqual(q.hourly_today, hourly);
  assert.deepEqual(q.daily.map(d => d.date), [
    '2026-02-26', '2026-02-27', '2026-02-28', ...Array.from({ length: 31 }, (_, i) => '2026-03-' + String(i + 1).padStart(2, '0')),
    '2026-04-01', '2026-04-02',
  ]);
  assert.deepEqual(q.daily.at(-1), { date: '2026-04-02', tokens: 75, calls: 2 });
  assert.equal(q.daily.reduce((n, d) => n + d.tokens, 0), q.overview.all.total_tokens);
  assert.equal(q.heatmap.active_days, 2);
});

test('manual reset keeps the peak and last explicit call, and assigns new spend to the new window', async t => {
  const dir = sandbox(t);
  const now = Date.now();
  const end = now + dayMs;
  const short = (used_percent) => ({ window_minutes: 300, resets_at: (now + minute) / 1000, used_percent });
  const row = (offset, n, used) => sample(now + offset, inputs(n * 1e6), weekly(end, used), short(used));
  writeRows(join(dir, 'manual.jsonl'), [session('A'), row(-3000, 1, 80), row(-2000, 2, 79),
    sample(now - 1500, inputs(3e6), null, null), row(-1000, 5, 1), sample(now, inputs(6e6), null, null)]);
  const q = await readCodexQuota(now);
  const [old, current] = q.cycles;
  assert.equal(q.cycles.length, 2);
  assert.equal(old.used_percent, 80);
  assert.equal(old.early_reset, true);
  assert.equal(old.reset_reason, 'manual');
  assert.equal(old.ended_at, now - 2000);
  assert.equal(old.cycle_duration_ms, old.ended_at - old.start_at);
  assert.equal(old.spend_usd, 4);
  assert.equal(current.resets_at, old.resets_at);
  assert.equal(current.start_at, now - 1000);
  assert.equal(current.ended_at, null);
  assert.equal(current.reset_reason, null);
  assert.equal(current.early_reset, false);
  assert.equal(current.cycle_duration_ms, end - current.start_at);
  assert.equal(current.spend_usd, 6);
  assert.equal(q.weekly.capacity_usd, 600);
  assert.equal(q.five_hour.start_at, current.start_at);
  assert.equal(q.five_hour.spend_usd, 6);
  assert.deepEqual(q.five_hour.segments, []);
  assert.equal(q.overview.all.weekly_percent, 81);
  assert.equal(q.overview.all.spend_usd, 12);
});

test('early reset clamps the next start to the transition, with half-open implicit ownership', async t => {
  const dir = sandbox(t);
  const now = Date.now();
  const split = now - minute;
  const next = now + 7 * dayMs; // The theoretical start is a minute after the first observation.
  writeRows(join(dir, 'early.jsonl'), [
    session('A'), sample(split - minute, inputs(1e6), weekly(now + dayMs, 60), null),
    sample(split, inputs(2e6), null, null),
    sample(split, inputs(3e6), weekly(next, 10), null),
    sample(now, inputs(5e6), null, null),
  ]);
  const q = await readCodexQuota(now);
  assert.deepEqual(q.cycles.map(c => c.spend_usd), [2, 8]);
  assert.equal(q.cycles[0].ended_at, split);
  assert.equal(q.cycles[0].reset_reason, 'early');
  assert.equal(q.cycles[0].early_reset, true);
  assert.equal(q.weekly.start_at, split);
  assert.equal(q.overview.all.weekly_percent, 70);
  const [only] = q.weekly.segments;
  assert.equal(only.one_sample, true);
  assert.equal(only.calls, 3);
  assert.equal(only.cost_usd, 8);
});

test('two explicit calls at the same reset instant retain their individual cycle ownership', async t => {
  const dir = sandbox(t);
  const now = Date.now();
  const end = now + dayMs;
  writeRows(join(dir, 'boundary.jsonl'), [
    session('A'), sample(now, inputs(1e6), weekly(end, 80), null),
    sample(now, inputs(4e6), weekly(end, 0), null), sample(now, inputs(5e6), null, null),
  ]);
  const q = await readCodexQuota(now);
  assert.deepEqual(q.cycles.map(c => c.spend_usd), [2, 8]);
  assert.equal(q.cycles[0].ended_at, q.cycles[1].start_at);
  assert.equal(q.weekly.capacity_usd, null);
});

test('concurrent dips and immediate rebounds keep one cycle, a sustained drop opens another', async t => {
  const dir = sandbox(t);
  const start = Date.now();
  const end = start + dayMs;
  writeRows(join(dir, 'jitter.jsonl'), [17, 16, 17, 10, 16, 17, 10, 11].map((used, i) =>
    sample(start + i * minute, null, weekly(end + i * 1000, used), null)));
  const q = await readCodexQuota(start + 8 * minute);
  assert.deepEqual(q.cycles.map(c => c.used_percent), [17, 11]);
  assert.equal(q.cycles[0].ended_at, start + 5 * minute);
  assert.equal(q.overview.all.weekly_percent, 28);
  const expired = await readCodexQuota(end + dayMs);
  assert.equal(expired.cycles[1].reset_reason, 'scheduled');
  assert.equal(expired.cycles[1].early_reset, true);
});

test('midweek reset estimates can drift several minutes while a new weekly window still splits', async t => {
  const dir = sandbox(t);
  const start = Date.now();
  const end = start + 7 * dayMs;
  const row = (offset, reset, used) => sample(start + offset, null, weekly(reset, used));
  writeRows(join(dir, 'weekly-drift.jsonl'), [
    row(0, end, 0), row(minute, end, 1),
    row(5 * minute, end + 5 * minute, 0), // New window began after the last observation.
    row(dayMs, end + 5 * minute, 39), row(dayMs + minute, end + 10.5 * minute, 39),
    row(dayMs + 2 * minute, end + 5 * minute, 40),
  ]);
  const q = await readCodexQuota(start + 2 * dayMs);
  assert.deepEqual(q.cycles.map(c => [c.resets_at, c.used_percent, c.reset_reason]), [
    [end, 1, 'early'], [end + 5 * minute, 40, null],
  ]);
});

test('weekly segments value settled intervals and keep external consumption and gaps separate', async t => {
  const dir = sandbox(t);
  const start = Math.floor(Date.now() / minute) * minute;
  const end = start + 7 * dayMs;
  const row = (secs, n, used) => sample(start + secs * 1000, n === null ? null : inputs(n),
    used === null ? null : weekly(end, used), null);
  writeRows(join(dir, 'a.jsonl'), [session('A'), row(0, null, 0), row(1, 250000, null),
    row(61, 750000, null), row(80, null, 10), row(120, 1250000, 20),
    row(180, 3250000, 30), row(240, null, 40), row(11000, 5250000, 80)]);
  writeRows(join(dir, 'b.jsonl'), [session('B', 'gpt-6.2-astra'), row(2, 62500, null)]);
  const q = await readCodexQuota(start + 11000 * 1000);
  const { segment_baseline_usd, segments } = q.cycles[0];
  assert.equal(segment_baseline_usd, 20);
  assert.deepEqual(segments.map(s => s.kind), ['normal', 'surge', 'slow', 'external', 'surge']);
  assert.deepEqual(segments.map(s => s.calls), [3, 1, 1, 0, 1]);
  assert.deepEqual(segments.map(s => s.implied_weekly_usd), [20, 10, 40, null, 10]);
  assert.deepEqual(segments.map(s => s.used_delta), [0.1, 0.1, 0.1, 0.1, 0.4]);
  assert.deepEqual(segments.map(s => s.burn_ratio), [1, 2, 0.5, null, 2]);
  assert.deepEqual(segments.map(s => s.is_gap), [false, false, false, false, true]);
  assert.equal(segments[0].peak_concurrency, 2);
  assert.equal(segments[0].p90_concurrency, 1);
  assert.equal(segments[0].top_model, 'gpt-6.2-sol');
  assert.equal(segments[3].top_model, null);
  assert.equal(segments[3].peak_concurrency, 0);
});

test('display merges through a nearby valley and absorbs a small tail without losing unpriced calls', async t => {
  const dir = sandbox(t);
  const start = Date.now();
  const end = start + 7 * dayMs;
  const row = (i, used) => sample(start + i * minute, inputs(i * 500000), weekly(end, used), null);
  writeRows(join(dir, 'valley.jsonl'), [
    session('A'), row(0, 0), row(1, 4), session('A', 'unknown'), row(2, 6),
    session('A'), row(3, 5), row(4, 8), row(5, 9), row(6, 10),
  ]);
  const q = await readCodexQuota(start + 6 * minute);
  assert.equal(q.cycles.length, 1);
  assert.deepEqual(q.weekly.segments.map(s => [s.used_delta, s.cost_usd, s.cost_partial, s.calls]),
    [[0.05, 2, true, 3], [0.05, 3, false, 3]]);
  assert.equal(q.weekly.segments[0].end_at, start + 3 * minute);
});

test('six idle rolling polls and first usage share one cycle and persist just two snapshots', async t => {
  sandbox(t);
  const dataDir = join(resolveCodexHome(), 'ledger');
  const first = Date.now();
  const polls = [];
  for (let i = 0; i < 7; i++) {
    const time = first + i * 3 * minute;
    const used = i === 6 ? 1 : 0;
    const window = minutes => ({ window_minutes: minutes, resets_at: time + minutes * minute, used_percent: used });
    const liveSnapshot = {
      observed_at: time, reset_credits: null,
      observation: { weekly: window(10080), five_hour: window(300), plan_type: 'plus', credits: null },
    };
    polls.push(liveSnapshot);
    const q = await readCodexQuota(time, { dataDir, liveSnapshot });
    assert.deepEqual(q.cycles.map(c => [c.resets_at, c.used_percent, c.early_reset]), [
      [time + 7 * dayMs, used, false],
    ]);
    assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'quota-snapshots.json'))),
      used ? [polls[0], liveSnapshot] : [polls[0]]);
  }
  // Older ledgers can still contain every idle poll.
  writeFileSync(join(dataDir, 'quota-snapshots.json'), JSON.stringify(polls));
  const q = await readCodexQuota(polls.at(-1).observed_at, { dataDir, skipLive: true });
  assert.deepEqual(q.cycles.map(c => [c.used_percent, c.reset_reason]), [[1, null]]);
});

test('live reset is durable without new rollout activity, snapshots deduplicate drift and preserve credit history', async t => {
  const dir = sandbox(t);
  const now = Date.now();
  const end = now + dayMs;
  writeRows(join(dir, 'rollout.jsonl'), [session('A'), sample(now - 1000, inputs(1e6), weekly(end, 80), null)]);
  const dataDir = join(resolveCodexHome(), 'ledger');
  mkdirSync(dataDir);
  const path = join(dataDir, 'quota-snapshots.json');
  writeFileSync(path, 'truncated');
  const credits = { available_count: 0, credits: [{ id: 'card', reset_type: 'weekly', status: 'redeemed',
    title: 'Weekly reset', description: null, granted_at: now - dayMs, expires_at: null, redeemed_at: now }] };
  const snapshot = (time, reset, used, cards) => ({ observed_at: time,
    observation: { weekly: { window_minutes: 10080, resets_at: reset, used_percent: used },
      five_hour: null, plan_type: 'plus', credits: null }, reset_credits: cards });
  const sync = (liveSnapshot) => readCodexQuota(liveSnapshot.observed_at, { dataDir, liveSnapshot });
  const q = await sync(snapshot(now, end, 0, credits));
  assert.equal(q.live_synced, true);
  assert.deepEqual(q.reset_credits, credits);
  assert.equal(q.cycles[0].reset_reason, 'manual');
  assert.equal(q.weekly.start_at, now);
  assert.equal(q.weekly.capacity_usd, null);
  assert.equal(q.overview.all.calls, 1);
  const stored = readFileSync(path, 'utf8');
  assert.equal(JSON.parse(stored).length, 1);
  await sync(snapshot(now + 500, end + 120000, 0, credits));
  assert.equal(readFileSync(path, 'utf8'), stored);
  const recovered = await readCodexQuota(now, { dataDir, skipLive: true });
  assert.deepEqual(recovered, { ...q, live_synced: false });
  const future = snapshot(now + 2000, end, 3, null);
  const asOf = await readCodexQuota(now, { dataDir, liveSnapshot: future });
  assert.deepEqual(asOf, q);
  assert.deepEqual((await readCodexQuota(now + 3000, { dataDir })).reset_credits, credits);
  assert.equal((await readCodexQuota(now - 1, { dataDir })).reset_credits, null);
  const newCredits = { available_count: 1, credits: [] };
  await Promise.all([
    sync(snapshot(now + 4000, end, 4, newCredits)),
    sync(snapshot(now + 3000, end, 3, newCredits)),
  ]);
  const entries = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(entries.map(s => s.observed_at), [now, now + 2000, now + 3000, now + 4000]);
  assert.deepEqual((await readCodexQuota(now + 4000, { dataDir })).reset_credits, newCredits);
});

test('app-server RPC handshakes over stdio, normalizes both wire formats and honors auth, cache and refresh', async t => {
  const dir = sandbox(t);
  const home = resolveCodexHome();
  const auth = join(home, 'auth.json');
  const script = join(home, 'server.mjs');
  const marker = join(home, 'started');
  const response = join(home, 'result.json');
  const windows = process.platform === 'win32';
  const bin = join(home, windows ? 'fake codex.cmd' : 'fake codex');
  for (const key of ['CODEX_BIN', 'AGY_CODEX_NO_LIVE_QUOTA']) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  process.env.CODEX_BIN = bin;
  delete process.env.AGY_CODEX_NO_LIVE_QUOTA;
  const opts = { dataDir: home };
  writeFileSync(bin, windows
    ? '@echo off\r\n"' + process.execPath + '" "%~dp0server.mjs" %*\r\n'
    : '#!/bin/sh\nexec "$AGY_QUOTA_TEST_NODE" "$CODEX_HOME/server.mjs" "$@"\n', { mode: 0o755 });
  const oldNode = process.env.AGY_QUOTA_TEST_NODE;
  process.env.AGY_QUOTA_TEST_NODE = process.execPath;
  t.after(() => { if (oldNode === undefined) delete process.env.AGY_QUOTA_TEST_NODE; else process.env.AGY_QUOTA_TEST_NODE = oldNode; });
  writeFileSync(script, `
    import assert from 'node:assert/strict';
    import { appendFileSync, readFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    assert.deepEqual(process.argv.slice(2), ['app-server']);
    appendFileSync(${JSON.stringify(marker)}, 'x');
    const expected = [
      { id: 1, method: 'initialize', params: { clientInfo: { name: 'agy-hub', version: '1.0.0' } } },
      { method: 'initialized', params: {} },
      { id: 2, method: 'account/rateLimits/read', params: {} },
    ];
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      assert.deepEqual(request, { jsonrpc: '2.0', ...expected.shift() });
      if (request.id) {
        const result = request.id === 1 ? {} : JSON.parse(readFileSync(${JSON.stringify(response)}, 'utf8'));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
      }
    }
  `);
  assert.equal(await readLiveCodexRateLimits(opts), null);
  assert.equal(existsSync(marker), false);
  writeFileSync(auth, '{}');
  process.env.AGY_HUB_NO_LIVE_QUOTA = '1';
  assert.equal(await readLiveCodexRateLimits(opts), null);
  assert.equal(existsSync(marker), false);
  delete process.env.AGY_HUB_NO_LIVE_QUOTA;
  const end = 1800000000;
  writeFileSync(response, JSON.stringify({
    rateLimitsByLimitId: { codex: { planType: 'plus', credits: { balance: 9, hasCredits: true },
      primary: { windowDurationMins: 300, usedPercent: 3, resetsAt: end },
      secondary: { windowDurationMins: 10080, usedPercent: 8, resetsAt: end + 1 } } },
    rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'a', resetType: 'weekly', status: 'ready',
      title: 'Reset', grantedAt: end, expiresAt: (end + 2) * 1000 }] },
  }));
  const live = await readLiveCodexRateLimits(opts);
  assert.deepEqual(live.observation, { plan_type: 'plus', credits: { balance: '9', unlimited: false, has_credits: true },
    five_hour: { window_minutes: 300, resets_at: end * 1000, used_percent: 3 },
    weekly: { window_minutes: 10080, resets_at: (end + 1) * 1000, used_percent: 8 } });
  assert.deepEqual(live.reset_credits, { available_count: 1, credits: [{ id: 'a', reset_type: 'weekly',
    title: 'Reset', description: null, status: 'ready', granted_at: end * 1000, expires_at: (end + 2) * 1000, redeemed_at: null }] });
  assert.deepEqual(await readLiveCodexRateLimits(opts), live);
  writeFileSync(response, JSON.stringify({ rate_limits: { primary: weekly(end * 1000, 9) },
    rate_limit_reset_credits: { available_count: 1, credits: [{ id: 'b', reset_type: 'weekly', status: 'available',
      title: 'Full reset', granted_at: end, expires_at: end + 86400 }] } }));
  const refreshed = await readLiveCodexRateLimits({ ...opts, forceRefresh: true });
  assert.equal(refreshed.observation.weekly.used_percent, 9);
  assert.equal(refreshed.reset_credits.available_count, 1);
  // Regression check: readCodexQuota(Date.now()) must not drop live snapshot whose observed_at finishes slightly after caller's now.
  const liveQuota = await readCodexQuota(Date.now(), { dataDir: home, forceRefresh: true });
  assert.equal(liveQuota.live_synced, true);
  assert.equal(liveQuota.reset_credits?.available_count, 1);
  assert.equal(liveQuota.weekly?.used_percent, 9);
  // Redeemed reset credit timestamp splits active cycle even if used_percent rebounded above previous peak.
  const now2 = Date.UTC(2026, 10, 30, 12);
  const reset2 = now2 + 5 * 86_400_000;
  const redeemedAt = now2 - 3_600_000;
  writeRows(join(dir, 'rollout-redeem.jsonl'), [
    { type: 'turn_context', payload: { model: 'gpt-6.2-sol' } },
    sample(now2 - 2 * 3_600_000, { input_tokens: 1_000_000 }, weekly(reset2, 12)),
    sample(now2 - 600_000, { input_tokens: 2_000_000 }, weekly(reset2, 15)),
  ]);
  const redeemedQuota = await readCodexQuota(now2, {
    liveSnapshot: {
      observed_at: now2,
      observation: {
        weekly: { resets_at: reset2, window_minutes: 10080, used_percent: 15 },
        five_hour: null,
        plan_type: 'prolite',
        credits: null,
      },
      reset_credits: {
        available_count: 0,
        credits: [{
          id: 'rc-1', reset_type: 'codexRateLimits', status: 'redeemed', title: 'Full reset',
          description: null, granted_at: now2 - 86_400_000, expires_at: now2 + 86_400_000, redeemed_at: redeemedAt,
        }],
      },
    },
  });
  assert.equal(redeemedQuota.cycles.length, 2);
  assert.equal(redeemedQuota.cycles[0].early_reset, true);
  assert.equal(redeemedQuota.cycles[0].reset_reason, 'manual');
  assert.equal(redeemedQuota.cycles[0].ended_at, redeemedAt);
  assert.equal(redeemedQuota.cycles[1].start_at, redeemedAt);
  unlinkSync(auth);
  assert.equal(await readLiveCodexRateLimits(opts), null);
  assert.equal(readFileSync(marker, 'utf8'), 'xxx');
});

function sampleWithLast(time, totals, last, primary = null) {
  return {
    timestamp: new Date(time).toISOString(), type: 'event_msg', payload: {
      type: 'token_count',
      info: { total_token_usage: totals, last_token_usage: last },
      rate_limits: primary ? { plan_type: 'prolite', credits: null, primary, secondary: null } : null,
    },
  };
}

test('forked subagents keep their own session_meta ID instead of colliding with parent', async t => {
  const dir = sandbox(t);
  const opts = { dataDir: join(resolveCodexHome(), 'ledger'), skipLive: true };
  const now = Date.now();
  const end = now + dayMs;
  writeRows(join(dir, 'parent.jsonl'), [
    session('parent-1', 'gpt-6.2-astra'),
    sampleWithLast(now - 4 * minute, { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
      { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, weekly(end, 10)),
    sampleWithLast(now - 3 * minute, { input_tokens: 2e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
      { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, weekly(end, 20)),
    sampleWithLast(now - minute, { input_tokens: 3e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
      { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, weekly(end, 40)),
  ]);
  // Spawned subagent writes its own session_meta on line 1 and copies parent's session_meta on line 2.
  writeRows(join(dir, 'child.jsonl'), [
    { type: 'session_meta', payload: { id: 'child-1', forked_from_id: 'parent-1', model: 'gpt-6.2-astra' } },
    { type: 'session_meta', payload: { id: 'parent-1', model: 'gpt-6.2-sol' } },
    sampleWithLast(now - 2 * minute, { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
      { input_tokens: 1e6, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, weekly(end, 30)),
  ]);
  const q = await readCodexQuota(now, opts);
  assert.equal(q.overview.all.sessions, 2);
  assert.equal(q.overview.all.calls, 4);
  assert.equal(q.overview.all.input_tokens, 4e6);
  // 4M uncached gpt-6.2-astra = $32 across 40% => $80/week (no dropped child, no fake surge).
  assert.equal(q.overview.all.spend_usd, 32);
  assert.equal(q.weekly.capacity_usd, 80);
  const ledger = JSON.parse(readFileSync(join(opts.dataDir, 'usage-ledger.json'), 'utf8'));
  assert.deepEqual(Object.keys(ledger.rollouts).sort(), ['child-1', 'parent-1']);
});

test('forked and guardian rollouts subtract inherited pre-fork total_token_usage baseline', async t => {
  const dir = sandbox(t);
  const now = Date.now();
  const end = now + dayMs;
  const zero = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
  writeRows(join(dir, 'forked.jsonl'), [
    session('forked-1', 'gpt-6-astra'),
    // Leading empty token_count must not freeze baseline at zero.
    sampleWithLast(now - 4 * minute, zero, zero, weekly(end, 10)),
    // First real call inherits 10M input / 9M cached / 100k output from parent; own call is 200k / 100k / 10k.
    sampleWithLast(now - 3 * minute,
      { input_tokens: 10_200_000, cached_input_tokens: 9_100_000, output_tokens: 110_000, reasoning_output_tokens: 55_000 },
      { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000, reasoning_output_tokens: 5_000 },
      weekly(end, 15)),
    // Duplicate token_count event with identical totals must still deduplicate to 0 delta.
    sampleWithLast(now - 2 * minute,
      { input_tokens: 10_200_000, cached_input_tokens: 9_100_000, output_tokens: 110_000, reasoning_output_tokens: 55_000 },
      { input_tokens: 200_000, cached_input_tokens: 100_000, output_tokens: 10_000, reasoning_output_tokens: 5_000 },
      weekly(end, 15)),
    // Second real call adds 300k input / 200k cached / 20k output.
    sampleWithLast(now - minute,
      { input_tokens: 10_500_000, cached_input_tokens: 9_300_000, output_tokens: 130_000, reasoning_output_tokens: 65_000 },
      { input_tokens: 300_000, cached_input_tokens: 200_000, output_tokens: 20_000, reasoning_output_tokens: 10_000 },
      weekly(end, 20)),
  ]);
  const q = await readCodexQuota(now);
  assert.equal(q.overview.all.calls, 2);
  assert.equal(q.overview.all.input_tokens, 500_000);
  assert.equal(q.overview.all.cached_input_tokens, 300_000);
  assert.equal(q.overview.all.output_tokens, 30_000);
  assert.equal(q.overview.all.reasoning_output_tokens, 15_000);
  // 200k uncached ($2) + 300k cached ($0.30) + 30k output ($1.50) = $3.80
  assert.ok(Math.abs(q.overview.all.spend_usd - 3.8) < 1e-9);
});

test('usage ledger v1 migrates to v2: preserves deleted history while re-parsing disk files cleanly', async t => {
  const dir = sandbox(t);
  const dataDir = join(resolveCodexHome(), 'ledger-migrate');
  mkdirSync(dataDir, { recursive: true });
  const ledgerPath = join(dataDir, 'usage-ledger.json');
  const now = Date.now();
  const childPath = join(dir, 'child.jsonl');
  const guardianPath = join(dir, 'guardian.jsonl');
  writeRows(childPath, [
    { type: 'session_meta', payload: { id: 'child-real', model: 'gpt-6.2-sol' } },
    { type: 'session_meta', payload: { id: 'parent-id', model: 'gpt-6.2-sol' } },
    sampleWithLast(now - 2000, { input_tokens: 500_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
      { input_tokens: 500_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }),
  ]);
  writeRows(guardianPath, [
    session('guardian-1', 'gpt-6.2-sol'),
    sampleWithLast(now - 1000, { input_tokens: 5_100_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 },
      { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }),
  ]);
  const childStat = statSync(childPath);
  const guardianStat = statSync(guardianPath);
  // Simulate a stale v1 ledger: childPath mis-keyed under parent-id, guardian un-normalized, plus a deleted rollout.
  writeFileSync(ledgerPath, JSON.stringify({
    version: 1,
    rollouts: {
      'parent-id': {
        path: childPath, size: childStat.size, mtimeMs: childStat.mtimeMs, firstTime: now - 2000,
        samples: [{ time: now - 2000, model: 'gpt-6.2-sol', totals: { input_tokens: 500_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, observation: null }],
      },
      'guardian-1': {
        path: guardianPath, size: guardianStat.size, mtimeMs: guardianStat.mtimeMs, firstTime: now - 1000,
        samples: [{ time: now - 1000, model: 'gpt-6.2-sol', totals: { input_tokens: 5_100_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, observation: null }],
      },
      'deleted-1': {
        path: join(dir, 'deleted.jsonl'), size: 123, mtimeMs: now - 5000, firstTime: now - 5000,
        samples: [{ time: now - 5000, model: 'gpt-6.2-sol', totals: { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, observation: null }],
      },
    },
  }));
  const q = await readCodexQuota(now, { dataDir, skipLive: true });
  // 500k (child-real) + 100k (guardian-1 normalized) + 200k (deleted-1 preserved) = 800k, no duplicate parent-id!
  assert.equal(q.overview.all.sessions, 3);
  assert.equal(q.overview.all.input_tokens, 800_000);
  const migrated = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(migrated.version, 2);
  assert.deepEqual(Object.keys(migrated.rollouts).sort(), ['child-real', 'deleted-1', 'guardian-1']);
});
