const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { before, test } = require('node:test');

let createStreamDeltaRedactor, collectRedactionSecrets, checkAllRuntimesStatus, invalidateDoctorCache, getRuntimeUpdateCacheFilePath;
before(async () => {
  // These core modules are loaded from the output of the main build.
  ({ createStreamDeltaRedactor } = await import('../dist/core/runner.js'));
  ({ collectRedactionSecrets } = await import('../dist/core/gateways.js'));
  ({ checkAllRuntimesStatus } = await import('../dist/core/runtime-updater.js'));
  ({ invalidateDoctorCache } = await import('../dist/core/doctor.js'));
  ({ getRuntimeUpdateCacheFilePath } = await import('../dist/core/paths.js'));
});

const secret = 'alpha-token-1234';
const masked = 'alph****1234';
const draft = (raw_type, text, fields = {}) => ({ kind: 'step', title: 'Drafting response', raw_type, text, ...fields });

test('streamed credentials are masked across two chunks and across three deltas with a warning', () => {
  const r = createStreamDeltaRedactor([secret]);
  assert.deepEqual(r.push(draft('item.updated', 'seen alp')).event, draft('item.updated', 'seen '));
  assert.deepEqual(r.push(draft('item.delta', 'ha-token-1234')).event, draft('item.delta', masked));

  const prose = draft('item.updated', 'ordinary text');
  assert.deepEqual(r.push(prose).event, prose);
  assert.equal(r.push(draft('item.delta', 'al')).event, null);
  const warning = { kind: 'warning', raw_type: 'warning', text: 'retrying' };
  assert.deepEqual(r.push(warning), { flushed: [], event: warning });
  assert.equal(r.push(draft('item.delta', 'pha-to')).event, null);
  assert.deepEqual(r.push(draft('item.delta', 'ken-1234!')).event, draft('item.delta', masked + '!'));
  assert.deepEqual(r.flush(), []);
});

test('tool approval events preserve a credential split across deltas', () => {
  const r = createStreamDeltaRedactor([secret]);
  assert.deepEqual(r.push(draft('item.delta', 'seen alpha-token-')), { flushed: [], event: draft('item.updated', 'seen ') });
  for (const kind of ['approval_requested', 'approval_decided']) {
    const notice = { kind, raw_type: kind, tool: 'lookup', approval_id: 'request-1', text: secret };
    assert.deepEqual(r.push(notice), { flushed: [], event: { ...notice, text: masked } });
  }
  assert.deepEqual(r.push(draft('item.delta', '1234')), { flushed: [], event: draft('item.delta', masked) });
  assert.deepEqual(r.flush(), []);
});

test('a fully buffered update waits for the longest match and keeps the first visible event an update', () => {
  const short = 'alpha-token';
  const secrets = collectRedactionSecrets(undefined, [short, ' ' + secret + ' ', short + ' ', ' ']);
  assert.deepEqual(secrets, [secret, short]);
  const r = createStreamDeltaRedactor(secrets);
  const first = draft('item.updated', short);
  assert.deepEqual(r.push(first), { flushed: [], event: null });
  const delta = draft('item.delta', '-1234', { agent_title: 'new title' });
  assert.deepEqual(r.push(delta).event, { ...delta, raw_type: 'item.updated', text: masked });
  r.push(first);
  assert.deepEqual(r.flush(), [{ ...first, text: 'alph****oken' }]);

  const passthrough = createStreamDeltaRedactor([]);
  assert.deepEqual(passthrough.push(delta), { flushed: [], event: delta });
  assert.deepEqual(passthrough.flush(), []);
});

test('finalized reasoning discards its own prefix and leaves a split draft credential buffered', () => {
  for (const done of [
    { kind: 'step', title: 'Reasoning', raw_type: 'item.completed', text: secret, advance_phase: true },
    { kind: 'reasoning', raw_type: 'final', text: secret },
  ]) {
    const r = createStreamDeltaRedactor([secret]);
    assert.equal(r.push(draft('item.updated', 'alpha-')).event, null);
    assert.equal(r.push(draft('item.updated', 'alpha-token-', { title: 'Reasoning' })).event, null);
    assert.deepEqual(r.push(done), { flushed: [], event: { ...done, text: masked } });
    assert.deepEqual(r.push(draft('item.delta', 'token-1234')).event, draft('item.updated', masked));
    assert.deepEqual(r.flush(), []);
  }
});

test('a final message discards its agent’s draft prefix before the masked final text and EOF', () => {
  for (const fields of [
    { kind: 'message', raw_type: 'final' }, { kind: 'message', raw_type: 'item.completed' },
    { kind: 'step', raw_type: 'final', is_final_message: true, advance_phase: true },
  ]) {
    const r = createStreamDeltaRedactor([secret]);
    const author = { agent_id: 'writer' };
    const prefix = draft('item.updated', 'alpha-token-', author);
    const final = { ...fields, ...author, text: secret };
    assert.deepEqual(r.push(prefix), { flushed: [], event: null });
    const sibling = { ...final, agent_id: 'sibling' };
    assert.deepEqual(r.push(sibling), { flushed: [], event: { ...sibling, text: masked } });
    assert.deepEqual(r.push(draft('item.delta', '1234', author)).event, draft('item.updated', masked, author));

    assert.deepEqual(r.push(prefix), { flushed: [], event: null });
    assert.deepEqual(r.push(final), { flushed: [], event: { ...final, text: masked } });
    assert.deepEqual(r.flush(), []);

    // Streaming Reasoning prefix is also discarded on final message or deduplicated completion
    assert.deepEqual(r.push(draft('item.updated', 'alpha-token-', { ...author, title: 'Reasoning' })), { flushed: [], event: null });
    assert.deepEqual(r.push(final), { flushed: [], event: { ...final, text: masked } });
    assert.deepEqual(r.flush(), []);
  }
  const dedup = createStreamDeltaRedactor([secret]);
  assert.deepEqual(dedup.push(draft('item.updated', 'alpha-token-', { title: 'Reasoning' })), { flushed: [], event: null });
  assert.deepEqual(dedup.push(draft('item.updated', 'alpha-token-')), { flushed: [], event: null });
  dedup.discardCompleted('');
  assert.deepEqual(dedup.flush(), []);

  // Non-final DSH progress text keeps Reasoning split prefix masked
  const progress = createStreamDeltaRedactor([secret]);
  assert.equal(progress.push(draft('item.updated', 'alpha-token-', { title: 'Reasoning' })).event, null);
  const progressMsg = { kind: 'message', title: 'Assistant', raw_type: 'text', is_final_message: false, text: 'working...' };
  assert.deepEqual(progress.push(progressMsg), { flushed: [], event: progressMsg });
  assert.deepEqual(progress.push(draft('item.delta', '1234', { title: 'Reasoning' })).event, draft('item.updated', masked, { title: 'Reasoning' }));
  assert.deepEqual(progress.flush(), []);
});

test('phase boundaries and EOF release partial non-secrets with the correct slot metadata', () => {
  for (const boundary of [
    { kind: 'command' }, { kind: 'command_output' }, { kind: 'step', tool: 'lookup' },
    { kind: 'status', advance_phase: true },
  ]) {
    const r = createStreamDeltaRedactor([secret]);
    r.push(draft('item.updated', 'seen alp'));
    const child = { agent_id: 'child' };
    r.push(draft('item.updated', 'alpha', child));
    r.push(draft('item.updated', 'a', child));
    const last = draft('item.delta', 'l', { ...child, agent_title: 'child title' });
    assert.equal(r.push(last).event, null);
    const event = { ...boundary, text: 'next' };
    assert.deepEqual(r.push(event), { flushed: [draft('item.delta', 'alp')], event });
    assert.deepEqual(r.flush(), [{ ...last, raw_type: 'item.updated', text: 'al' }]);
    assert.deepEqual(r.flush(), []);
  }
});

function runtimeOptions(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-hub-runtime-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return {
    dataDir, pluginRoot: resolve(__dirname, '..'),
    env: {
      npm_config_registry: 'https://registry.invalid', PATH: dataDir,
      AGY_HUB_CODEX_BIN: process.execPath, AGY_HUB_DSH_BIN: process.execPath,
    },
  };
}

function deferred() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

test('runtime checks share equivalent environments and isolate binary, PATH and fallback Path changes', async (t) => {
  const options = runtimeOptions(t);
  const gate = deferred();
  const fetch = t.mock.method(globalThis, 'fetch', () => gate.promise.then(() => Response.json({ latest: '2.3.4' })));
  const ordinary = checkAllRuntimesStatus(options);
  const packageCount = fetch.mock.callCount();
  const same = checkAllRuntimesStatus({ ...options, env: { ...options.env } });
  const bin = checkAllRuntimesStatus({ ...options, env: { ...options.env, AGY_HUB_CODEX_BIN: join(options.dataDir, 'other-codex') } });
  const otherDir = join(options.dataDir, 'other-path');
  const path = checkAllRuntimesStatus({ ...options, env: { ...options.env, PATH: otherDir } });
  const fallbackEnv = { ...options.env, PATH: '' };
  const fallbackA = checkAllRuntimesStatus({ ...options, env: { ...fallbackEnv, Path: options.dataDir } });
  const fallbackB = checkAllRuntimesStatus({ ...options, env: { ...fallbackEnv, Path: otherDir } });
  const forced = checkAllRuntimesStatus({ ...options, force: true });
  const alsoForced = checkAllRuntimesStatus({ ...options, force: true });
  const follower = checkAllRuntimesStatus(options);
  gate.release();
  const [original, , otherBin, otherPath, fromA, fromB] = await Promise.all([
    ordinary, same, bin, path, fallbackA, fallbackB, forced, alsoForced, follower,
  ]);
  assert.equal(ordinary, same);
  assert.equal(forced, alsoForced);
  assert.equal(forced, follower);
  assert.notEqual(ordinary, bin);
  assert.notEqual(ordinary, path);
  assert.notEqual(original, otherBin);
  assert.notEqual(original, otherPath);
  assert.equal(fallbackA, ordinary);
  assert.equal(fallbackB, path);
  assert.notEqual(fromA, fromB);
  assert.ok(packageCount > 0);
  assert.equal(fetch.mock.callCount(), 4 * packageCount);
});

test('doctor invalidation starts a fresh runtime check while the old one is still pending', async (t) => {
  const options = runtimeOptions(t);
  const oldGate = deferred();
  const newGate = deferred();
  let gate = oldGate;
  const fetch = t.mock.method(globalThis, 'fetch', () => gate.promise.then((latest) => Response.json({ latest })));
  const old = checkAllRuntimesStatus(options);
  const packageCount = fetch.mock.callCount();
  invalidateDoctorCache();
  gate = newGate;
  const fresh = checkAllRuntimesStatus(options);
  oldGate.release('1.0.0');
  await old;
  const oldWroteCache = existsSync(getRuntimeUpdateCacheFilePath(options.dataDir));
  const follower = checkAllRuntimesStatus(options);
  newGate.release('2.3.4');
  const [result] = await Promise.all([fresh, follower]);
  assert.equal(oldWroteCache, false);
  assert.notEqual(old, fresh);
  assert.equal(fresh, follower);
  assert.ok(packageCount > 0);
  assert.equal(fetch.mock.callCount(), 2 * packageCount);
  assert.equal(result.backends.codex.latest_version, '2.3.4');
});

for (const elapsed of [0, 1]) {
  test(`an ordinary HTTP 503 cannot overwrite a forced success started ${elapsed} ms later`, async (t) => {
    const options = runtimeOptions(t);
    const now = 1_800_000_000_000;
    const slow = deferred();
    const ordinary = checkAllRuntimesStatus({ ...options, force: false, now, fetchFn: () => slow.promise });
    const forced = await checkAllRuntimesStatus({
      ...options, force: true, now: now + elapsed, fetchFn: () => Response.json({ latest: '2.3.4' }),
    });
    slow.release(new Response(null, { status: 503 }));
    const late = await ordinary;
    const failedForce = await checkAllRuntimesStatus({
      ...options, force: true, now: now + elapsed + 1, fetchFn: () => new Response(null, { status: 503 }),
    });
    const disk = JSON.parse(readFileSync(getRuntimeUpdateCacheFilePath(options.dataDir), 'utf8'));
    let fetches = 0;
    const next = await checkAllRuntimesStatus({
      ...options, force: false, now: now + elapsed + 1,
      fetchFn: () => { fetches++; return new Response(null, { status: 503 }); },
    });
    assert.equal(forced.backends.codex.latest_version, '2.3.4');
    assert.equal(late.backends.codex.latest_version, '2.3.4');
    assert.equal(failedForce.backends.codex.packages[0].error, 'HTTP 503');
    assert.equal(disk.checked_at, now + elapsed);
    assert.equal(disk.forced, true);
    assert.ok(Object.keys(disk.packages).length > 0);
    for (const pkg of Object.values(disk.packages)) assert.equal(pkg.latest, '2.3.4');
    assert.equal(fetches, 0);
    assert.equal(next.backends.codex.latest_version, '2.3.4');
  });
}

for (const [label, forced, latest] of [
  ['forced success', true, '2.3.4'], ['success without a force marker', false, '2.3.4'], ['forced failure', true, null],
]) {
  test(`a slower ordinary check adopts an external same-millisecond ${label}`, async (t) => {
    const options = runtimeOptions(t);
    const now = 1_800_000_000_000;
    const started = deferred();
    const slow = deferred();
    const packages = {};
    const ordinary = checkAllRuntimesStatus({
      ...options, force: false, now,
      fetchFn: (url) => {
        const pkg = decodeURIComponent(new URL(url).pathname.split('/').at(-2));
        packages[pkg] = { latest };
        started.release();
        return slow.promise.then(() => Response.json({ latest: '1.0.0' }));
      },
    });
    await started.promise;
    const path = getRuntimeUpdateCacheFilePath(options.dataDir);
    const external = JSON.stringify({
      schema_version: 1, checked_at: now, registry: options.env.npm_config_registry,
      ...(forced ? { forced: true } : {}), packages,
    });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, external);
    slow.release();

    const result = await ordinary;
    assert.equal(readFileSync(path, 'utf8'), external);
    assert.equal(result.backends.codex.latest_version, latest);
  });
}

test('a slower same-millisecond force check merges newer disk semver instead of downgrading', async (t) => {
  const options = runtimeOptions(t);
  const now = 1_800_000_000_000;
  const started = deferred();
  const slow = deferred();
  const externalPackages = {};
  const slowForce = checkAllRuntimesStatus({
    ...options, force: true, now,
    fetchFn: (url) => {
      const pkg = decodeURIComponent(new URL(url).pathname.split('/').at(-2));
      externalPackages[pkg] = { latest: '2.0.0' };
      started.release();
      return slow.promise.then(() => Response.json({ latest: '1.0.0' }));
    },
  });
  await started.promise;
  const path = getRuntimeUpdateCacheFilePath(options.dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schema_version: 1, checked_at: now, registry: options.env.npm_config_registry, forced: true, packages: externalPackages,
  }));
  slow.release();

  const res = await slowForce;
  assert.equal(res.backends.codex.latest_version, '2.0.0');
  const next = await checkAllRuntimesStatus({
    ...options, force: false, now: now + 1000,
    fetchFn: () => { throw new Error('unexpected network fetch'); },
  });
  assert.equal(next.backends.codex.latest_version, '2.0.0');
});
