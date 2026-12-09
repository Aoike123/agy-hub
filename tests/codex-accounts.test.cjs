const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, data: path.join(root, 'data') };
}

function auth(id) {
  const payload = {
    'https://api.openai.com/auth': { chatgpt_account_id: id, chatgpt_plan_type: 'plus' },
    'https://api.openai.com/profile': { email: id + '@example.test' },
  };
  return JSON.stringify({ tokens: { id_token: 'header.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sig' } });
}

async function pool(data) {
  const api = await import('../dist/core/codex-accounts.js');
  for (const id of ['first', 'second']) api.importCodexAuthJson(data, auth(id));
  return api;
}

function quota(used, reset) {
  return { observed_at: Date.now(), plan_type: 'plus', weekly: null,
    five_hour: { used_percent: used, remaining_percent: 100 - used, resets_at: reset, window_minutes: 300 } };
}

function fakeRunner(data, root, script) {
  const pkg = path.join(data, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), script);
  const env = { ...process.env, CODEX_HOME: '', AGY_HUB_CODEX_BIN: '', CODEX_BIN: '',
    AGY_HUB_DISABLE_UPSTREAM_CHECK: '1', AGY_HUB_DISABLE_AUTO_PULL: '1' };
  return { dataDir: data, pluginRoot: root, env };
}

test('sequential selection skips an auth-invalid account until its credentials are re-imported', async t => {
  const { data, root } = fixture(t);
  const api = await pool(data);
  assert.equal(api.selectCodexAccount(data).account.id, 'first');
  api.bindSessionToCodexAccount(data, 'bound', 'first');
  api.markCodexAccountAuthInvalid(data, 'first', 'login expired');
  const invalid = api.loadCodexAccountsStore(data).accounts.find(a => a.id === 'first');
  assert.ok(Number.isFinite(Date.parse(invalid.auth_invalid_at)));
  assert.equal(invalid.auth_invalid_reason, 'login expired');
  assert.equal(api.selectCodexAccount(data).account.id, 'second');
  assert.equal(api.selectCodexAccount(data, { pinnedAccountId: 'first', sessionId: 'bound' }).account.id, 'second');
  fs.writeFileSync(path.join(root, 'auth.json'), auth('first'));
  api.upsertCodexAccountFromHome(data, root);
  const refreshed = api.selectCodexAccount(data).account;
  assert.equal(refreshed.id, 'first');
  assert.equal(refreshed.auth_invalid_at, undefined);
  assert.equal(refreshed.auth_invalid_reason, undefined);
});

test('a stale auth failure cannot invalidate a re-imported Codex account', async t => {
  const { data } = fixture(t);
  const api = await import('../dist/core/codex-accounts.js');
  const first = api.importCodexAuthJson(data, auth('first')).account;
  const refreshed = api.importCodexAuthJson(data, auth('first')).account;
  const before = api.loadCodexAccountsStore(data);
  api.markCodexAccountAuthInvalid(data, first.id, 'old login expired', first.auth_generation ?? 0);
  assert.deepEqual(api.loadCodexAccountsStore(data), before);
  assert.equal(first.auth_generation, 1);
  assert.equal(refreshed.auth_generation, first.auth_generation + 1);
  api.markCodexAccountAuthInvalid(data, first.id, 'current login expired', refreshed.auth_generation);
  assert.equal(api.loadCodexAccountsStore(data).accounts[0].auth_invalid_reason, 'current login expired');
});

test('wake timeout retries at cooldown expiry while other managed accounts wake independently', async t => {
  const { data } = fixture(t);
  const { AUTO_WAKE_COOLDOWN_MS, loadWakeState, setCodexAutoWake, wakeCodexCycle } = await import('../dist/core/codex-wake.js');
  setCodexAutoWake(data, true);
  const start = Date.now();
  let now = start;
  const quota = { observed_at: start, weekly: { used_percent: 0, window_minutes: 10080, resets_at: start + 10080 * 60000 } };
  const calls = [];
  const wake = accountId => wakeCodexCycle({
    dataDir: data, accountId, codexHome: path.join(data, 'homes', 'codex-accounts', accountId), quota, nowFn: () => now,
    runProbe(opts) {
      calls.push([opts.accountId, opts.codexHome]);
      if (accountId === 'first' && now === start) throw new Error('Codex wake probe timed out');
    },
    refreshQuota: () => quota,
  });
  const [failed, other, duplicate] = await Promise.all([wake('first'), wake('second'), wake('first')]);
  assert.match(failed.error, /timed out/);
  assert.equal(other.skipped, false);
  assert.equal(duplicate.reason, 'in_flight');
  const state = loadWakeState(data, 'first');
  assert.equal(state.last_attempt_at, start);
  assert.equal(state.pending_latched, false);
  now += AUTO_WAKE_COOLDOWN_MS - 1;
  assert.equal((await wake('first')).reason, 'cooldown');
  now += 1;
  assert.deepEqual(await wake('first'), { skipped: false, startedNow: false, error: null });
  assert.equal((await wake('first')).reason, 'latched');
  assert.equal((await wake('second')).reason, 'latched');
  assert.deepEqual(calls, ['first', 'second', 'first'].map(id => [id, path.join(data, 'homes', 'codex-accounts', id)]));
});

test('managed wake CLI receives the requested CODEX_HOME', async t => {
  const { data, root } = fixture(t);
  const accountHome = path.join(data, 'homes', 'codex-accounts', 'first');
  const { env } = fakeRunner(data, root, `
    if (process.env.CODEX_HOME !== ${JSON.stringify(accountHome)}) throw new Error('Wrong CODEX_HOME');
  `);
  const { setCodexAutoWake } = await import('../dist/core/codex-wake.js');
  setCodexAutoWake(data, true);
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { wakeCodexCycle } from './dist/core/codex-wake.js';
    const [dataDir, pluginRoot, codexHome] = process.argv.slice(1);
    const now = Date.now();
    const quota = { observed_at: now, weekly: { used_percent: 0, window_minutes: 10080, resets_at: now + 10080 * 60000 } };
    console.log(JSON.stringify(await wakeCodexCycle({ dataDir, pluginRoot, codexHome, accountId: 'first', quota })));
  `, data, root, accountHome], { cwd: path.join(__dirname, '..'), env: { ...env, CODEX_HOME: root }, encoding: 'utf8', windowsHide: true });
  assert.deepEqual(JSON.parse(output), { skipped: false, startedNow: false, error: null });
});

test('deleting the last migrated account leaves the pool empty for selection, execution and doctor', async t => {
  const { data, root } = fixture(t);
  const api = await import('../dist/core/codex-accounts.js');
  const legacy = path.join(data, 'homes', 'codex');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'auth.json'), auth('old'));
  assert.equal(api.selectCodexAccount(data).account.id, 'old');
  api.deleteCodexAccount(data, 'old');
  assert.deepEqual(api.ensureCodexAccountsMigrated(data).accounts, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'codex-accounts.json'))).accounts, []);
  assert.deepEqual(api.selectCodexAccount(data), { account: null, homeDir: '', sticky: false,
    stickyExhausted: false, earliest_resets_at: null, poolEmpty: false, noAccountsConfigured: true });
  const options = fakeRunner(data, root, '');
  const { executeRun } = await import('../dist/core/runner.js');
  const failed = await executeRun({ cd: root, prompt: 'check', backend: 'codex' }, options);
  assert.equal(failed.error, 'No Codex accounts configured in pool. Add or import an account in Agy Hub -> Engines.');
  const { runDoctor } = await import('../dist/core/doctor.js');
  const report = await runDoctor({ ...options, env: { ...options.env, OPENAI_API_KEY: 'fixture' }, skipAuthProbe: true });
  assert.equal(report.backends.codex.authenticated, false);
  assert.equal(report.backends.codex.auth_text, 'No Codex accounts configured');
});

test('multi-engine doctor accepts a ready DSH engine and only flags rules without a fallback', async t => {
  const { data, root } = fixture(t);
  const { env } = fakeRunner(data, root, "console.log('0.0.1');");
  const dshPkg = path.join(data, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(dshPkg, { recursive: true });
  fs.writeFileSync(path.join(dshPkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(dshPkg, 'fake.cjs'), "console.log('0.2.2');");
  fs.writeFileSync(path.join(data, 'gateways.json'), JSON.stringify({ gateways: [{
    id: 'dsh-provider', protocol: 'openai-completions', base_url: 'https://dsh.invalid/v1',
    default_model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash'],
    auth_type: 'env', secret_ref: 'DSH_FIXTURE_KEY', enabled: true,
  }] }));
  const { invalidateDoctorCache, runDoctor } = await import('../dist/core/doctor.js');
  const options = { dataDir: data, pluginRoot: root, skipAuthProbe: true,
    env: { ...env, OPENAI_API_KEY: '', DSH_FIXTURE_KEY: 'fixture-key',
      AGY_HUB_DISABLE_AUTO_PULL: '1', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' } };
  invalidateDoctorCache();
  const ready = await runDoctor(options);
  assert.equal(ready.backends.dsh.found, true);
  assert.equal(ready.backends.dsh.authenticated, true);
  assert.equal(ready.backends.codex.authenticated, false);
  assert.equal(ready.auth.authenticated, true);
  assert.equal(ready.ok, true, ready.issues.join('\n'));
  assert.match(ready.auth.status_text, /DSH: 1 provider ready/);
  assert.equal(ready.issues.some(issue => /codex.*not logged in/i.test(issue)), false);

  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship');
  const codexOnly = { ...config, rules: [config.rules.find(rule => rule.id === 'hard-fix')] };
  fs.writeFileSync(path.join(data, 'responsibilities.json'), JSON.stringify(codexOnly));
  invalidateDoctorCache();
  const unresolved = await runDoctor(options);
  assert.match(unresolved.issues.join('\n'), /no ready engine fallback: hard-fix/);

  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ engine_enabled: { codex: false, dsh: false } }));
  fs.writeFileSync(path.join(data, 'responsibilities.json'), JSON.stringify(buildPresetConfig('flagship')));
  invalidateDoctorCache();
  const none = await runDoctor(options);
  assert.equal(none.ok, false);
  assert.equal(none.auth.authenticated, false);
  assert.match(none.issues.join('\n'), /No execution engine is authenticated/);
});

test('empty and initialized Codex account stores can be read without creating a lock directory', async t => {
  const { data } = fixture(t);
  const { ensureCodexAccountsMigrated, loadCodexAccountsStore } = await import('../dist/core/codex-accounts.js');
  const lockDir = path.join(data, 'codex-accounts.json.lock.d');
  assert.deepEqual(loadCodexAccountsStore(data).accounts, []);
  assert.equal(fs.existsSync(lockDir), false);

  const legacy = path.join(data, 'homes', 'codex');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'auth.json'), auth('old'));
  const migrated = ensureCodexAccountsMigrated(data);
  assert.equal(migrated.active_account_id, 'old');
  fs.rmdirSync(lockDir);

  assert.deepEqual(loadCodexAccountsStore(data), migrated);
  assert.equal(fs.existsSync(lockDir), false);
});

test('credential-less imports preserve existing credentials from JSON and home imports', async t => {
  const { data, root } = fixture(t);
  const api = await pool(data);
  const dest = path.join(api.selectCodexAccount(data).homeDir, 'auth.json');
  const original = fs.readFileSync(dest, 'utf8');
  for (const tokens of [{ account_id: 'first' }, { account_id: 'first', access_token: ' ', refresh_token: 1 }]) {
    const raw = JSON.stringify({ tokens, OPENAI_API_KEY: '', auth_mode: 'chatgpt' });
    fs.writeFileSync(path.join(root, 'auth.json'), raw);
    assert.throws(() => api.importCodexAuthJson(data, raw), /Invalid Codex auth.json/);
    assert.throws(() => api.upsertCodexAccountFromHome(data, root), /Invalid Codex auth.json/);
    assert.equal(fs.readFileSync(dest, 'utf8'), original);
  }
});

test('native OAuth isolation redacts credentials from command output and errors', async t => {
  const { data, root } = fixture(t);
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { executeRun } = await import('../dist/core/runner.js');
  const { importCodexAuthJson, selectCodexAccount } = await import('../dist/core/codex-accounts.js');
  const credentials = { OPENAI_API_KEY: 'fixture-api-key', tokens: { access_token: 'fixture-access',
    refresh_token: 'fixture-"refresh"', id_token: 'tYp3' } };
  const values = [credentials.OPENAI_API_KEY, ...Object.values(credentials.tokens)];
  importCodexAuthJson(data, JSON.stringify(credentials));
  const prepared = codexAdapter.prepareIsolation({ dataDir: data, baseEnv: {}, gateway: { protocol: 'native-oauth' },
    codexHomeOverride: selectCodexAccount(data).homeDir });
  assert.deepEqual(new Set(prepared.secrets), new Set(values));
  const output = values.join(' ');
  const options = fakeRunner(data, root, [
    'console.log(JSON.stringify(' + JSON.stringify({ type: 'item.completed', item: { type: 'command_execution',
      command: 'show', aggregated_output: output } }) + '));',
    'console.error(' + JSON.stringify(output) + '); process.exitCode = 1;',
  ].join('\n'));
  const result = await executeRun({ cd: root, backend: 'codex', prompt: 'check', sandbox: 'read-only' }, options);
  const events = fs.readFileSync(result.events_path, 'utf8');
  assert.match(events, /command_output/);
  assert.match(result.error, /\*\*\*\*/);
  for (const value of values) assert.ok(!events.includes(value) && !result.error.includes(value));
});

for (const [type, item] of [
  ['item.started', { type: 'command_execution', command: 'edit' }],
  ['item.completed', { type: 'command_execution', aggregated_output: 'edited' }],
  ['item.completed', { type: 'file_change', changes: [{ path: 'file.txt', kind: 'update' }] }],
]) {
  test('a writable quota failure stops after ' + type + ':' + item.type, async t => {
    const { data, root } = fixture(t);
    const api = await pool(data);
    const options = fakeRunner(data, root, [
      "require('node:fs').appendFileSync('attempts', require('node:path').basename(process.env.CODEX_HOME) + '\\n');",
      'console.log(JSON.stringify(' + JSON.stringify({ type, item }) + '));',
      "console.error('usage limit'); process.exitCode = 1;",
    ].join('\n'));
    const { executeRun, waitForRun } = await import('../dist/core/runner.js');
    const result = await executeRun({ cd: root, backend: 'codex', sandbox: 'workspace-write', prompt: 'edit' }, options);
    assert.equal(fs.readFileSync(path.join(root, 'attempts'), 'utf8').trim(), 'first');
    assert.equal(api.selectCodexAccount(data).account.id, 'second');
    for (const r of [result, await waitForRun(result.run_id, 1, options)]) {
      assert.equal(r.success, false);
      assert.equal(r.quota_exhausted, true);
      assert.equal(r.retryable, true);
      assert.match(r.recovery_hint, /cooldown/i);
      assert.match(r.recovery_hint, /inspect.*workspace/i);
    }
  });
}

test('failed resume leaves an unconfirmed caller session unbound', async t => {
  const { data, root } = fixture(t);
  const api = await pool(data);
  const { executeRun } = await import('../dist/core/runner.js');
  const options = fakeRunner(data, root, "console.error('unknown session'); process.exitCode = 1;");
  const result = await executeRun({ cd: root, backend: 'codex', prompt: 'continue', session_id: 'unknown' }, options);
  assert.equal(result.status, 'error');
  assert.equal(api.lookupSessionCodexAccount(data, 'unknown'), null);
});

test('explicit CODEX_HOME bypasses a pool guard and honors an MCP guard', async t => {
  const { data, root } = fixture(t);
  const api = await pool(data);
  const { executeRun } = await import('../dist/core/runner.js');
  const { syncPoolQuotaGuard } = await import('../dist/core/quota-guard.js');
  const reset = Date.now() + 60_000;
  for (const id of ['first', 'second']) api.markCodexAccountCooldown(data, id, reset, 'limit');
  const guard = syncPoolQuotaGuard(data, root);
  assert.equal(guard.source, 'sidecar');
  const options = fakeRunner(data, root, "console.log(JSON.stringify({ type: 'turn.completed' }));");
  options.env.CODEX_HOME = path.join(root, 'external');
  const req = { cd: root, backend: 'codex', prompt: 'check' };
  const result = await executeRun(req, options);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.codex_account_id, undefined);
  fs.writeFileSync(path.join(data, 'quota-guard.json'), JSON.stringify({ ...guard, source: 'mcp' }));
  assert.equal((await executeRun(req, options)).quota_exhausted, true);
});

test('migration copies the legacy home and JWT identity, re-import refreshes the same account', async t => {
  const { data } = fixture(t);
  const api = await import('../dist/core/codex-accounts.js');
  const legacy = path.join(data, 'homes', 'codex');
  fs.mkdirSync(path.join(legacy, 'sessions'), { recursive: true });
  for (const [name, contents] of Object.entries({ 'auth.json': auth('first'), 'config.toml': 'model="x"',
    'models_cache.json': '{}', 'sessions/thread.jsonl': 'thread' })) fs.writeFileSync(path.join(legacy, name), contents);
  const store = api.loadCodexAccountsStore(data);
  assert.equal(store.active_account_id, 'first');
  const { account, deduplicated } = api.importCodexAuthJson(data, auth('first'));
  assert.equal(deduplicated, true);
  assert.deepEqual([account.account_id, account.email, account.plan_type], ['first', 'first@example.test', 'plus']);
  assert.equal(api.loadCodexAccountsStore(data).accounts.length, 1);
  assert.doesNotMatch(fs.readFileSync(path.join(data, 'codex-accounts.json'), 'utf8'), /id_token|header\./);
  for (const name of ['auth.json', 'config.toml', 'models_cache.json', 'sessions/thread.jsonl']) {
    assert.deepEqual(fs.readFileSync(path.join(data, 'homes', 'codex-accounts', 'first', name)), fs.readFileSync(path.join(legacy, name)));
  }
});

test('expiring_soon ranks active weekly windows, then five-hour windows, then fallback accounts', async t => {
  const { data } = fixture(t);
  const api = await import('../dist/core/codex-accounts.js');
  const now = Date.UTC(2026, 0, 1);
  const window = (offset, minutes) => offset === null ? null
    : { used_percent: 50, remaining_percent: 50, resets_at: now + offset, window_minutes: minutes };
  for (const [id, weekly, fiveHour, flags] of [
    ['missing', null, null], ['expired', -1, 0], ['unlimited', 1, 1, { unlimited: true }],
    ['credits', 1, 1, { has_credits: true }], ['five-later', 0, 4], ['five-sooner', null, 2],
    ['weekly-later', 30, 1], ['weekly-only', 20, 0], ['tie-first', 20, 10], ['tie-second', 20, 10],
  ]) {
    api.importCodexAuthJson(data, auth(id));
    if (id !== 'missing') api.updateCodexAccountQuota(data, id, { observed_at: now, plan_type: 'plus',
      weekly: window(weekly, 10080), five_hour: window(fiveHour, 300), ...flags });
  }
  api.setCodexAccountStrategy(data, 'expiring_soon');
  const excludeIds = new Set();
  for (const id of ['tie-first', 'tie-second', 'weekly-only', 'weekly-later', 'five-sooner', 'five-later',
    'missing', 'expired', 'unlimited', 'credits']) {
    assert.equal(api.selectCodexAccount(data, { now, excludeIds }).account.id, id);
    excludeIds.add(id);
  }
  const pinned = { now, pinnedAccountId: 'missing' };
  assert.equal(api.selectCodexAccount(data, pinned).account.id, 'missing');
  api.bindSessionToCodexAccount(data, 'thread', 'five-later');
  assert.equal(api.selectCodexAccount(data, { ...pinned, sessionId: 'thread' }).account.id, 'five-later');
});

test('session affinity takes precedence over pins with most_remaining', async t => {
  const { data } = fixture(t);
  const api = await pool(data);
  api.updateCodexAccountQuota(data, 'first', quota(70, Date.now() + 60_000));
  assert.equal(api.selectCodexAccount(data).account.id, 'first');
  api.setCodexAccountStrategy(data, 'most_remaining');
  assert.equal(api.selectCodexAccount(data).account.id, 'second');
  api.bindSessionToCodexAccount(data, 'thread', 'first');
  const opts = { pinnedAccountId: 'second', sessionId: 'thread' };
  assert.equal(api.selectCodexAccount(data, opts).account.id, 'first');
  api.markCodexAccountCooldown(data, 'first', Date.now() + 60_000, 'limit');
  assert.equal(api.selectCodexAccount(data, opts).stickyExhausted, true);
  assert.equal(api.selectCodexAccount(data, opts).account.id, 'second');
});

test('parallel quota reads keep both ledgers and cached summaries scoped to their account', async t => {
  const { data } = fixture(t);
  const api = await pool(data);
  const { readCodexAccountQuota, readAllCodexAccountsQuota } = await import('../dist/core/codex-quota.js');
  const now = Date.now();
  const files = ['quota-snapshots.json', 'usage-ledger.json'];
  for (const file of files) fs.writeFileSync(path.join(data, file), 'legacy ledger');
  await Promise.all(['first', 'second'].map((id, i) => readCodexAccountQuota(data, id, {
    now, liveSnapshot: {
      observed_at: now, reset_credits: null,
      observation: { weekly: { used_percent: 20 + i, resets_at: now + 86_400_000, window_minutes: 10080 },
        five_hour: null, plan_type: 'pro', credits: null },
    },
  })));
  const quotas = await readAllCodexAccountsQuota(data, { skipLive: true, now });
  assert.deepEqual([quotas.first.weekly.used_percent, quotas.second.weekly.used_percent], [20, 21]);
  const accounts = api.loadCodexAccountsStore(data).accounts;
  assert.deepEqual(accounts.map(a => a.last_quota.weekly.remaining_percent), [80, 79]);
  for (const [i, account] of accounts.entries()) {
    assert.equal(account.plan_type, 'pro');
    for (const file of files) {
      const ledger = JSON.parse(fs.readFileSync(path.join(data, 'codex-account-ledgers', account.id, file)));
      assert.equal(ledger.account_id, account.id);
      if (file === 'quota-snapshots.json') assert.equal(ledger.snapshots[0].observation.weekly.used_percent, 20 + i);
      assert.equal(fs.readFileSync(path.join(data, file), 'utf8'), 'legacy ledger');
    }
  }
  api.bindSessionToCodexAccount(data, 'thread', 'first');
  api.deleteCodexAccount(data, 'first');
  assert.equal(api.lookupSessionCodexAccount(data, 'thread'), null);
  assert.equal(fs.existsSync(path.join(data, 'codex-account-ledgers', 'first')), false);
  assert.equal(fs.existsSync(path.join(data, 'homes', 'codex-accounts', 'first')), false);
  assert.equal(api.loadCodexAccountsStore(data).active_account_id, 'second');
});

test('pool guard pauses only on exhaustion of every enabled account and restores routing', async t => {
  const { data, root } = fixture(t);
  const api = await pool(data);
  const { syncPoolQuotaGuard } = await import('../dist/core/quota-guard.js');
  fs.mkdirSync(path.join(root, 'rules'));
  fs.copyFileSync(path.join(__dirname, '../rules/AGENTS.md'), path.join(root, 'rules', 'AGENTS.md'));
  const now = Date.now();
  api.updateCodexAccountQuota(data, 'first', quota(100, now + 80_000));
  assert.equal(syncPoolQuotaGuard(data, root, now), null);
  api.markCodexAccountCooldown(data, 'second', now + 40_000, 'limit');
  const rules = path.join(root, 'rules', 'AGENTS.md');
  const guard = syncPoolQuotaGuard(data, root, now);
  const pausedRules = fs.readFileSync(rules, 'utf8');
  assert.equal(guard.policy_applied, true);
  assert.equal(guard.resets_at, now + 40_000);
  api.updateCodexAccountQuota(data, 'first', quota(10, now + 80_000));
  assert.equal(syncPoolQuotaGuard(data, root, now), null);
  assert.equal(fs.existsSync(path.join(data, 'quota-guard.json')), false);
  assert.notEqual(fs.readFileSync(rules, 'utf8'), pausedRules);
});

test('runtime quota switch starts a fresh thread and persists the winning account in receipts', async t => {
  const { data, root } = fixture(t);
  const api = await pool(data);
  const { executeRun, waitForRun } = await import('../dist/core/runner.js');
  const pkg = path.join(data, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'fake.cjs' }));
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), [
    "const fs = require('node:fs'), path = require('node:path');",
    "const id = path.basename(process.env.CODEX_HOME), args = process.argv.slice(2);",
    "fs.appendFileSync('attempts', JSON.stringify({ id, args }) + '\\n');",
    "if (id === 'first') { console.error('usage limit'); process.exitCode = 1; }",
    "else { console.log(JSON.stringify({ type: 'thread.started', thread_id: 'new-thread' }));",
    "console.log(JSON.stringify({ type: 'turn.completed' })); }",
  ].join('\n'));
  const env = { ...process.env, AGY_HUB_CODEX_BIN: '', CODEX_BIN: '', AGY_HUB_DISABLE_AUTO_PULL: '1' };
  delete env.CODEX_HOME;
  api.bindSessionToCodexAccount(data, 'old-thread', 'first');
  const options = { dataDir: data, pluginRoot: root, env };
  const request = { cd: root, backend: 'codex', sandbox: 'read-only', session_id: 'old-thread', prompt: 'continue' };
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  const readAttempts = () => fs.readFileSync(path.join(root, 'attempts'), 'utf8').trim().split('\n').map(JSON.parse);
  const [a, b] = readAttempts();
  assert.deepEqual([a.id, b.id], ['first', 'second']);
  assert.ok(a.args.includes('resume'));
  assert.ok(!b.args.includes('resume'));
  assert.ok(api.loadCodexAccountsStore(data).accounts[0].cooldown_until > Date.now());
  assert.equal(api.lookupSessionCodexAccount(data, 'new-thread'), 'second');
  assert.equal(api.lookupSessionCodexAccount(data, 'old-thread'), 'first');
  assert.equal(fs.existsSync(path.join(data, 'quota-guard.json')), false);
  const { readHistoryRuns, buildSessionTree, readRunEvents } = await import('../dist/core/history.js');
  const history = readHistoryRuns(data);
  assert.ok(readRunEvents(data, result.run_id).some(event => event.kind === 'reconnect' && event.text.includes('switching')));
  const extras = JSON.parse(fs.readFileSync(path.join(data, 'runs', result.run_id + '.result.json')));
  for (const row of [extras, history[0], buildSessionTree(history)[0].runs[0]]) {
    assert.deepEqual([row.codex_account_id, row.account_switched, row.previous_session_id], ['second', true, 'old-thread']);
  }
  const receipt = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '../dist/cli.mjs'), 'wait',
    result.run_id, '--receipt', '--data-dir', data], { encoding: 'utf8' }));
  for (const record of [result, receipt, await waitForRun(result.run_id, 1, options)]) {
    assert.deepEqual([record.account_switched, record.codex_account_id, record.previous_session_id, record.SESSION_ID],
      [true, 'second', 'old-thread', 'new-thread']);
  }
  const preflight = await executeRun(request, options);
  assert.equal(preflight.previous_session_id, 'old-thread');
  assert.equal(preflight.account_switched, true);
  assert.equal(readAttempts().length, 3);
  assert.ok(!readAttempts()[2].args.includes('resume'));

  const explicit = path.join(root, 'external-home');
  const bypass = await executeRun(request, { ...options, env: { ...env, CODEX_HOME: explicit } });
  assert.equal(bypass.codex_account_id, undefined);
  assert.equal(readAttempts()[3].id, 'external-home');
  assert.ok(readAttempts()[3].args.includes('resume'));

  // The remaining account now fails with a known UTC reset.
  const reset = new Date(Date.now() + 90_000).toISOString();
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), 'console.error(' + JSON.stringify('usage limit; try again at ' + reset) + '); process.exitCode = 1;');
  const exhausted = await executeRun(request, options);
  assert.equal(exhausted.quota_exhausted, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'quota-guard.json'))).source, 'mcp');
  assert.equal(exhausted.resets_at, reset);
  for (const failed of [await waitForRun(exhausted.run_id, 1, options), await executeRun(request, options)]) {
    assert.equal(failed.quota_exhausted, true);
    assert.equal(failed.resets_at, reset);
  }
});
