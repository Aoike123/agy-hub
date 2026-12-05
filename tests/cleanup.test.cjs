const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');

const minute = 60_000;
const day = 24 * 60 * minute;
const now = Date.UTC(2026, 0, 31);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cleanup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeAt(path, body, age) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  const time = new Date(now - age);
  utimesSync(path, time, time);
  return path;
}

function writeMarker(dir, runId, marker, age) {
  return writeAt(join(dir, 'active', runId + '.json'), JSON.stringify(marker), age);
}

function writeArtifacts(dir, runId, age, eventBody = '{}', summaryBody = '{}') {
  return [
    writeAt(join(dir, 'runs', `${runId}.jsonl`), eventBody, age),
    writeAt(join(dir, 'runs', `${runId}.final.md`), summaryBody, age),
    writeAt(join(dir, 'runs', `${runId}.result.json`), summaryBody, age),
  ];
}

function historyLines(records) {
  return records.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
}

function historyRunIds(dir) {
  return readFileSync(join(dir, 'history.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      try {
        return JSON.parse(line).run_id;
      } catch {
        return line;
      }
    });
}

function assertPathsExist(paths, expected) {
  for (const path of paths) assert.equal(existsSync(path), expected, path);
}

test('cleanup removes stale ESRCH markers and their cancel files', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const dir = tempDir(t);
  const deadPid = 2_000_000_001;
  const deniedPid = 2_000_000_002;
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== deadPid && pid !== deniedPid) return kill(pid, signal);
    assert.equal(signal, 0);
    throw Object.assign(new Error('fixture'), { code: pid === deadPid ? 'ESRCH' : 'EPERM' });
  });
  const dead = writeMarker(dir, 'dead', { pid: deadPid }, 6 * minute);
  const deadCancel = writeAt(join(dir, 'active', 'dead.cancel'), '', minute);
  const live = writeMarker(dir, 'live', { owner_pid: process.pid, pid: deadPid }, 6 * minute);
  const liveCancel = writeAt(join(dir, 'active', 'live.cancel'), '', 6 * minute);
  const denied = writeMarker(dir, 'denied', { owner_pid: deniedPid }, 6 * minute);
  const young = writeMarker(dir, 'young', { owner_pid: deadPid }, 5 * minute);
  const malformed = writeAt(join(dir, 'active', 'malformed.json'), '{', 6 * minute);

  assert.equal((await cleanupStaleDataDir(dir, { now })).removedActive, 1);
  assertPathsExist([dead, deadCancel], false);
  assertPathsExist([live, liveCancel, denied, young, malformed], true);
});

test('cleanup removes aged orphan browser profiles and preserves live, transferred, recent and persistent profiles', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const dir = tempDir(t);
  writeMarker(dir, 'live.run-1', { pid: process.pid }, 11 * minute);
  const profile = (prefix, age) => {
    const path = join(dir, 'browser-profiles', prefix + '-f5ab3c94-cb98-4c55-9dbb-8ecea7309afa');
    writeAt(join(path, 'Preferences'), '{}', age);
    const time = new Date(now - age);
    utimesSync(path, time, time);
    return path;
  };
  const liveSidecarPid = 2_000_000_003;
  const deadSidecarPid = 2_000_000_004;
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === liveSidecarPid) { assert.equal(signal, 0); return true; }
    if (pid === deadSidecarPid) { assert.equal(signal, 0); throw Object.assign(new Error('fixture'), { code: 'ESRCH' }); }
    return kill(pid, signal);
  });

  const live = profile('live_run-1', 11 * minute);
  const transferredToActive = profile('exited_old-run', 11 * minute);
  writeAt(join(transferredToActive, 'agy-hub-owner.json'), JSON.stringify({ run_id: 'live.run-1' }), 11 * minute);
  utimesSync(transferredToActive, new Date(now - 11 * minute), new Date(now - 11 * minute));
  const otherSidecarLive = profile('other_sidecar_live', 11 * minute);
  writeAt(join(otherSidecarLive, 'agy-hub-owner.json'), JSON.stringify({ run_id: 'exited', pid: liveSidecarPid }), 11 * minute);
  utimesSync(otherSidecarLive, new Date(now - 11 * minute), new Date(now - 11 * minute));
  const otherSidecarDead = profile('other_sidecar_dead', 11 * minute);
  writeAt(join(otherSidecarDead, 'agy-hub-owner.json'), JSON.stringify({ run_id: 'exited', pid: deadSidecarPid }), 11 * minute);
  utimesSync(otherSidecarDead, new Date(now - 11 * minute), new Date(now - 11 * minute));
  const pausedHuman = profile('paused_human', 11 * minute);
  const orphan = profile('live_run-1-other', 11 * minute);
  const recent = profile('recent', 6 * minute);
  const persistent = writeAt(join(dir, 'browser-profile', 'Preferences'), '{}', day);

  const res = await cleanupStaleDataDir(dir, { now, protectedProfileDirs: [pausedHuman] });
  assert.equal(res.removedProfiles, 2);
  assertPathsExist([orphan, otherSidecarDead], false);
  assertPathsExist([live, transferredToActive, otherSidecarLive, pausedHuman, recent, persistent], true);
});

test('age retention prunes jsonl first at 14d and purges summaries plus history after 90d', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const dir = tempDir(t);
  const ancient = writeArtifacts(dir, 'ancient', 100 * day);
  const ancientJsonlOnly = [writeAt(join(dir, 'runs', 'ancient-jsonl-only.jsonl'), '{}', 100 * day)];
  const oldest = writeArtifacts(dir, 'oldest', 30 * day);
  const jsonlOnly = [writeAt(join(dir, 'runs', 'jsonl-only.jsonl'), '{}', 30 * day)];
  const floor = writeArtifacts(dir, 'floor', 20 * day);
  const recent = writeArtifacts(dir, 'recent', 25 * day);
  writeAt(recent[1], 'new final output', day);
  const active = writeArtifacts(dir, 'active', 40 * day);
  const pending = writeArtifacts(dir, 'pending', 40 * day);
  writeMarker(dir, 'active', { pid: process.pid }, day);
  writeAt(join(dir, 'pending', 'pending.json'), '{}', day);

  const iso = age => new Date(now - age).toISOString();
  writeFileSync(join(dir, 'history.jsonl'), historyLines([
    { run_id: 'ancient', timestamp: iso(101 * day) },
    { run_id: 'ancient', finished_at: iso(100 * day), status: 'completed', summary: 'ancient' },
    { run_id: 'ancient-jsonl-only', finished_at: iso(100 * day), status: 'completed', summary: 'ancient-jsonl-only' },
    { run_id: 'oldest', timestamp: iso(31 * day) },
    { run_id: 'oldest', finished_at: iso(30 * day), status: 'completed', summary: 'oldest' },
    { run_id: 'jsonl-only', finished_at: iso(30 * day), status: 'completed', summary: 'jsonl-only' },
    { run_id: 'floor', finished_at: iso(20 * day), status: 'completed', summary: 'floor' },
    { run_id: 'recent', finished_at: iso(day), status: 'completed', summary: 'recent' },
    { run_id: 'active', timestamp: iso(40 * day) },
    { run_id: 'pending', timestamp: iso(40 * day) },
  ]));

  const res1 = await cleanupStaleDataDir(dir, { now, minKeepRuns: 2 });
  assert.equal(res1.removedEventLogs, 4);
  assert.equal(res1.removedRuns, 2);
  assert.equal(res1.removedHistoryRuns, 2);
  assertPathsExist([...ancient, ...ancientJsonlOnly], false);
  assertPathsExist([oldest[0], jsonlOnly[0]], false);
  assertPathsExist(oldest.slice(1), true);
  assertPathsExist([...floor, ...recent, ...active, ...pending], true);
  assert.deepEqual(historyRunIds(dir), ['oldest', 'oldest', 'jsonl-only', 'floor', 'recent', 'active', 'pending']);

  const res2 = await cleanupStaleDataDir(dir, { now, minKeepRuns: 0 });
  assert.equal(res2.removedEventLogs, 1);
  assert.equal(res2.removedRuns, 0);
  assert.equal(res2.removedHistoryRuns, 0);
  assertPathsExist([floor[0]], false);
  assertPathsExist(floor.slice(1), true);
  assertPathsExist([...oldest.slice(1), ...recent, ...active, ...pending], true);
  assert.deepEqual(historyRunIds(dir), ['oldest', 'oldest', 'jsonl-only', 'floor', 'recent', 'active', 'pending']);
});

test('size retention drops jsonl before summaries and updates history only on full removal', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const dir = tempDir(t);
  const bigEvent = 'x'.repeat(20);
  const smallSummary = '{}';
  const oldest = writeArtifacts(dir, 'oldest', 4 * day, bigEvent, smallSummary);
  const next = writeArtifacts(dir, 'next', 3 * day, bigEvent, smallSummary);
  const newer = writeArtifacts(dir, 'newer', 2 * day, bigEvent, smallSummary);
  const newest = writeArtifacts(dir, 'newest', day, bigEvent, smallSummary);
  const active = writeArtifacts(dir, 'active', 5 * day, bigEvent, smallSummary);
  const pending = writeArtifacts(dir, 'pending', 5 * day, bigEvent, smallSummary);
  writeMarker(dir, 'active', { pid: process.pid }, day);
  writeAt(join(dir, 'pending', 'pending.json'), '{}', day);

  const iso = age => new Date(now - age).toISOString();
  writeFileSync(join(dir, 'history.jsonl'), historyLines([
    { run_id: 'oldest', finished_at: iso(4 * day), status: 'completed', summary: 'oldest' },
    { run_id: 'next', finished_at: iso(3 * day), status: 'completed', summary: 'next' },
    { run_id: 'newer', finished_at: iso(2 * day), status: 'completed', summary: 'newer' },
    { run_id: 'newest', finished_at: iso(day), status: 'completed', summary: 'newest' },
    { run_id: 'active', timestamp: iso(5 * day) },
    { run_id: 'pending', timestamp: iso(5 * day) },
  ]));

  const options = { now, minKeepRuns: 2, maxRunsBytes: 6 * 24 - 18 };
  const res1 = await cleanupStaleDataDir(dir, options);
  assert.equal(res1.removedEventLogs, 1);
  assert.equal(res1.removedRuns, 0);
  assert.equal(res1.removedHistoryRuns, 0);
  assertPathsExist([oldest[0]], false);
  assertPathsExist([...oldest.slice(1), ...next, ...newer, ...newest, ...active, ...pending], true);
  assert.deepEqual(historyRunIds(dir), ['oldest', 'next', 'newer', 'newest', 'active', 'pending']);

  const res2 = await cleanupStaleDataDir(dir, { ...options, maxRunsBytes: 0 });
  assert.equal(res2.removedEventLogs, 1);
  assert.equal(res2.removedRuns, 2);
  assert.equal(res2.removedHistoryRuns, 2);
  assertPathsExist([...oldest, ...next], false);
  assertPathsExist([...newer, ...newest, ...active, ...pending], true);
  assert.deepEqual(historyRunIds(dir), ['newer', 'newest', 'active', 'pending']);
});

test('cleanup prunes aged orphaned history rows safely and invalidates readHistoryRuns cache', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const { readHistoryRuns } = await import('../dist/core/history.js');
  const dir = tempDir(t);
  writeMarker(dir, 'active-orphan', { pid: process.pid }, day);
  writeArtifacts(dir, 'recent-a', 2 * day);
  writeArtifacts(dir, 'recent-b', day);

  const iso = age => new Date(now - age).toISOString();
  writeFileSync(join(dir, 'history.jsonl'), historyLines([
    { run_id: 'aged-orphan', timestamp: iso(101 * day), status: 'running' },
    { run_id: 'aged-orphan', finished_at: iso(100 * day), status: 'completed', summary: 'gone' },
    '{not-valid-json',
    { run_id: 'recent-orphan', finished_at: iso(30 * day), status: 'completed', summary: 'keep-under-90d' },
    { run_id: 'active-orphan', timestamp: iso(100 * day), status: 'running' },
    { run_id: 'recent-a', finished_at: iso(2 * day), status: 'completed', summary: 'a' },
    { run_id: 'recent-b', finished_at: iso(day), status: 'completed', summary: 'b' },
  ]));

  assert.deepEqual(readHistoryRuns(dir).map(r => r.run_id), ['aged-orphan', 'recent-orphan', 'active-orphan', 'recent-a', 'recent-b']);

  const res = await cleanupStaleDataDir(dir, { now, minKeepRuns: 2 });
  assert.equal(res.removedHistoryRuns, 1);
  assert.deepEqual(historyRunIds(dir), ['{not-valid-json', 'recent-orphan', 'active-orphan', 'recent-a', 'recent-b']);
  assert.deepEqual(readHistoryRuns(dir).map(r => r.run_id), ['recent-orphan', 'active-orphan', 'recent-a', 'recent-b']);
});

test('cleanup removes orphaned approval directories and stale DSH patch files while keeping active runs', async t => {
  const { cleanupStaleDataDir } = await import('../dist/core/cleanup.js');
  const dir = tempDir(t);
  writeMarker(dir, 'live-run', { pid: process.pid }, 0);

  const staleAppDir = join(dir, 'approvals', 'crashed-run');
  const liveAppDir = join(dir, 'approvals', 'live-run');
  const freshAppDir = join(dir, 'approvals', 'fresh-orphan');
  mkdirSync(staleAppDir, { recursive: true });
  mkdirSync(liveAppDir, { recursive: true });
  mkdirSync(freshAppDir, { recursive: true });
  writeFileSync(join(staleAppDir, 'a1.request.json'), '{}');
  writeFileSync(join(liveAppDir, 'a2.request.json'), '{}');
  const staleAt = new Date(now - 2 * 60 * 60_000);
  const freshAt = new Date(now - 30_000);
  utimesSync(staleAppDir, staleAt, staleAt);
  utimesSync(liveAppDir, staleAt, staleAt);
  utimesSync(freshAppDir, freshAt, freshAt);

  const dshHome = join(dir, 'homes', 'dsh', 'chat');
  mkdirSync(dshHome, { recursive: true });
  const stalePatch = join(dshHome, 'agy-hub-1234-abcd.patch.yml');
  const freshPatch = join(dshHome, 'agy-hub-5678-ef01.patch.yml');
  const keepFile = join(dshHome, 'settings.json');
  writeFileSync(stalePatch, 'patch');
  writeFileSync(freshPatch, 'patch');
  writeFileSync(keepFile, '{}');
  utimesSync(stalePatch, staleAt, staleAt);
  utimesSync(freshPatch, freshAt, freshAt);
  utimesSync(keepFile, staleAt, staleAt);

  await cleanupStaleDataDir(dir, { now });
  assert.equal(existsSync(staleAppDir), false);
  assert.equal(existsSync(liveAppDir), true);
  assert.equal(existsSync(freshAppDir), true);
  assert.equal(existsSync(stalePatch), false);
  assert.equal(existsSync(freshPatch), true);
  assert.equal(existsSync(keepFile), true);
});
