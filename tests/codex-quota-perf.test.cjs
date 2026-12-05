const assert = require('node:assert/strict');
const { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

test('codex quota writes compact usage ledger JSON and defers subsequent flushes', async (t) => {
  const { readCodexQuota } = await import('../dist/core/codex-quota.js');
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-perf-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const codexHome = join(dataDir, 'codex');
  const sessions = join(codexHome, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const rolloutPath = join(sessions, 'rollout.jsonl');
  const ledgerPath = join(dataDir, 'usage-ledger.json');
  const now = Date.parse('2026-12-02T10:00:00Z');
  const minute = 60_000;
  const read = (time) => readCodexQuota(time, { dataDir, codexHome, skipLive: true });
  const tokenCount = (time, inputTokens) => JSON.stringify({
    timestamp: new Date(time).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: inputTokens } } },
  }) + '\n';

  const meta = { timestamp: new Date(now).toISOString(), type: 'session_meta', payload: { id: 'session' } };
  writeFileSync(rolloutPath, JSON.stringify(meta) + '\n' + tokenCount(now, 10));
  assert.equal((await read(now)).overview.all.total_tokens, 10);
  const firstJson = readFileSync(ledgerPath, 'utf8');
  assert.equal(firstJson, JSON.stringify(JSON.parse(firstJson)));
  utimesSync(ledgerPath, 1, 1);
  const firstMtime = statSync(ledgerPath).mtimeMs;

  appendFileSync(rolloutPath, tokenCount(now + minute, 30));
  assert.equal((await read(now + minute)).overview.all.total_tokens, 30);
  assert.equal(readFileSync(ledgerPath, 'utf8'), firstJson);
  assert.equal(statSync(ledgerPath).mtimeMs, firstMtime);

  await read(now + 5 * minute + 1);
  const { rollouts } = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.deepEqual(rollouts.session.samples.map((sample) => sample.totals.input_tokens), [10, 30]);
});

test('codex quota flushes deferred samples immediately when a rollout disappears or ledgers flush on shutdown', async (t) => {
  const { flushUsageLedgers, readCodexQuota } = await import('../dist/core/codex-quota.js');
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-quota-flush-'));
  const restartDir = mkdtempSync(join(tmpdir(), 'agy-quota-restart-'));
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(restartDir, { recursive: true, force: true });
  });

  const makeFixture = (root) => {
    const codexHome = join(root, 'codex');
    const sessions = join(codexHome, 'sessions');
    mkdirSync(sessions, { recursive: true });
    return { codexHome, rolloutPath: join(sessions, 'rollout.jsonl'), ledgerPath: join(root, 'usage-ledger.json') };
  };

  const now = Date.parse('2026-12-02T10:00:00Z');
  const minute = 60_000;
  const meta = JSON.stringify({ timestamp: new Date(now).toISOString(), type: 'session_meta', payload: { id: 'session' } });
  const tokenCount = (time, inputTokens) => JSON.stringify({
    timestamp: new Date(time).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: { input_tokens: inputTokens } } },
  }) + '\n';

  // (a) Source removal inside the 5-min window triggers immediate flush
  const a = makeFixture(dataDir);
  writeFileSync(a.rolloutPath, meta + '\n' + tokenCount(now, 10));
  assert.equal((await readCodexQuota(now, { dataDir, codexHome: a.codexHome, skipLive: true })).overview.all.total_tokens, 10);
  appendFileSync(a.rolloutPath, tokenCount(now + minute, 30));
  assert.equal((await readCodexQuota(now + minute, { dataDir, codexHome: a.codexHome, skipLive: true })).overview.all.total_tokens, 30);
  rmSync(a.rolloutPath);
  assert.equal((await readCodexQuota(now + 2 * minute, { dataDir, codexHome: a.codexHome, skipLive: true })).overview.all.total_tokens, 30);
  const flushedOnRemove = JSON.parse(readFileSync(a.ledgerPath, 'utf8'));
  assert.deepEqual(flushedOnRemove.rollouts.session.samples.map((s) => s.totals.input_tokens), [10, 30]);

  // (b) Explicit graceful shutdown flush merges instead of downgrading a newer external ledger
  const b = makeFixture(restartDir);
  writeFileSync(b.rolloutPath, meta + '\n' + tokenCount(now, 10));
  assert.equal((await readCodexQuota(now, { dataDir: restartDir, codexHome: b.codexHome, skipLive: true })).overview.all.total_tokens, 10);
  appendFileSync(b.rolloutPath, tokenCount(now + minute, 30));
  assert.equal((await readCodexQuota(now + minute, { dataDir: restartDir, codexHome: b.codexHome, skipLive: true })).overview.all.total_tokens, 30);

  const newerDisk = JSON.parse(readFileSync(b.ledgerPath, 'utf8'));
  newerDisk.rollouts.session.samples.push(
    { time: now + minute, model: 'gpt-5', totals: { input_tokens: 30, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, observation: null },
    { time: now + 2 * minute, model: 'gpt-5', totals: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, observation: null },
  );
  newerDisk.rollouts.session.mtimeMs += 1000;
  newerDisk.rollouts.session.size += 100;
  writeFileSync(b.ledgerPath, JSON.stringify(newerDisk));

  await flushUsageLedgers(now + 2 * minute);
  const flushedOnShutdown = JSON.parse(readFileSync(b.ledgerPath, 'utf8'));
  assert.deepEqual(flushedOnShutdown.rollouts.session.samples.map((s) => s.totals.input_tokens), [10, 30, 50]);

  // (c) Rewritten compacted rollout (fewer samples, newer lastTime) wins over older multi-sample disk snapshot,
  // and flushing a stale account never overwrites a foreign account's newer disk ledger
  const compactedDir = mkdtempSync(join(tmpdir(), 'agy-quota-compact-'));
  const foreignDir = mkdtempSync(join(tmpdir(), 'agy-quota-foreign-'));
  t.after(() => {
    rmSync(compactedDir, { recursive: true, force: true });
    rmSync(foreignDir, { recursive: true, force: true });
  });

  const c = makeFixture(compactedDir);
  writeFileSync(c.rolloutPath, meta + '\n' + tokenCount(now, 10) + tokenCount(now + minute, 30));
  assert.equal((await readCodexQuota(now + minute, { dataDir: compactedDir, codexHome: c.codexHome, skipLive: true })).overview.all.total_tokens, 30);
  writeFileSync(c.rolloutPath, meta + '\n' + tokenCount(now + 2 * minute, 50));
  assert.equal((await readCodexQuota(now + 2 * minute, { dataDir: compactedDir, codexHome: c.codexHome, skipLive: true })).overview.all.total_tokens, 50);
  await flushUsageLedgers(now + 2 * minute);
  const compactedLedger = JSON.parse(readFileSync(c.ledgerPath, 'utf8'));
  assert.deepEqual(compactedLedger.rollouts.session.samples.map((s) => s.totals.input_tokens), [50]);

  const f = makeFixture(foreignDir);
  writeFileSync(join(f.codexHome, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-old' } }));
  writeFileSync(f.rolloutPath, meta + '\n' + tokenCount(now, 10));
  await readCodexQuota(now, { dataDir: foreignDir, codexHome: f.codexHome, skipLive: true });
  appendFileSync(f.rolloutPath, tokenCount(now + minute, 30));
  await readCodexQuota(now + minute, { dataDir: foreignDir, codexHome: f.codexHome, skipLive: true });
  const switchedPayload = JSON.stringify({ version: 2, account_id: 'acct-new', rollouts: { session2: { path: f.rolloutPath, size: 1, mtimeMs: now + 2 * minute, firstTime: now + 2 * minute, samples: [{ time: now + 2 * minute, model: 'gpt-5', totals: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 }, observation: null }] } } });
  writeFileSync(f.ledgerPath, switchedPayload);
  await flushUsageLedgers(now + 2 * minute);
  assert.equal(readFileSync(f.ledgerPath, 'utf8'), switchedPayload);
});
