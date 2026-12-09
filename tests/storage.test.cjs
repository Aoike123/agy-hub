const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spyOnFs(t, name) {
  const spy = t.mock.method(require('node:fs'), name);
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  return spy.mock;
}

test('sensitive gateway headers are masked in doctor and round-trip through a masked edit', async t => {
  const { loadGatewaysStore, maskGateway, maskSecretValue, redactSecrets, saveGatewayProfile } = await import('../dist/core/gateways.js');
  const { runDoctor } = await import('../dist/core/doctor.js');
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, env: { AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' } };
  const sensitive = { Authorization: 'Bearer fixture-value', 'Proxy-Authorization': 'proxy-password',
    'X-Api-Key': 'api-password', 'Api-Key': 'provider-password', 'X-Auth-Token': 'auth-password',
    'x-access-token': 'access-password', Cookie: 'sid=fixture-cookie', 'X-Client-Secret': 's3',
    'X-Service-Credential': 'credential-password' };
  const extra_headers = { ...sensitive, 'X-Tenant': 'public-tenant' };
  const expected = Object.fromEntries(Object.entries(sensitive).map(([key, val]) => [key, maskSecretValue(val)]));
  expected['X-Tenant'] = 'public-tenant';
  const input = { id: 'headers', base_url: 'https://headers.invalid', extra_headers };
  const { gateway } = saveGatewayProfile(dataDir, input);
  const stored = () => loadGatewaysStore(dataDir).gateways.find(g => g.id === input.id);
  assert.deepEqual(maskGateway(stored(), {}).extra_headers, expected);
  assert.deepEqual(gateway.extra_headers, expected);
  updateRuntimeConfig({ default_gateway_id: input.id }, options);
  const report = await runDoctor({ ...options, skipAuthProbe: true });
  assert.deepEqual(report.active_gateway.extra_headers, expected);
  assert.equal(redactSecrets(Object.values(extra_headers).join('|'), dataDir), Object.values(expected).join('|'));
  saveGatewayProfile(dataDir, { ...gateway, extra_headers: { ...gateway.extra_headers, Cookie: 'new-cookie' } });
  assert.deepEqual(stored().extra_headers, { ...extra_headers, Cookie: 'new-cookie' });
});

test('gateway key rotation keeps each loaded endpoint paired with its own secret', async t => {
  const { deleteGatewayProfile, loadGatewaysStore, resolveGatewaySecret, saveGatewayProfile } = await import('../dist/core/gateways.js');
  const dataDir = fixture(t);
  saveGatewayProfile(dataDir, { id: 'rotate', base_url: 'https://old.invalid', api_key: 'old-fixture-key' });
  const loaded = () => loadGatewaysStore(dataDir).gateways.find(g => g.id === 'rotate');
  const before = loaded();
  saveGatewayProfile(dataDir, { ...before, base_url: 'https://new.invalid', api_key: 'new-fixture-key' });
  const after = loaded();
  assert.notEqual(before.secret_ref, after.secret_ref);
  assert.match(after.secret_ref, /^gw:rotate:[0-9a-f]+$/);
  assert.deepEqual([before.base_url, resolveGatewaySecret(dataDir, before)], ['https://old.invalid', 'old-fixture-key']);
  assert.deepEqual([after.base_url, resolveGatewaySecret(dataDir, after)], ['https://new.invalid', 'new-fixture-key']);
  const shared = saveGatewayProfile(dataDir, { id: 'peer', base_url: after.base_url, secret_ref: after.secret_ref }).gateway;
  deleteGatewayProfile(dataDir, 'rotate');
  const recreated = saveGatewayProfile(dataDir, { id: 'rotate', base_url: 'https://another.invalid' }).gateway;
  assert.equal(resolveGatewaySecret(dataDir, recreated), '');
  assert.equal(resolveGatewaySecret(dataDir, shared), 'new-fixture-key');
});

test('case-only gateway ID collisions are rejected on save and on Windows home lookup', async t => {
  const { saveGatewayProfile } = await import('../dist/core/gateways.js');
  const { getIsolatedHomeDir } = await import('../dist/core/paths.js');
  const dataDir = fixture(t);
  const profile = { id: 'MyGateway', base_url: 'https://case.invalid' };
  saveGatewayProfile(dataDir, profile);
  assert.throws(() => saveGatewayProfile(dataDir, { ...profile, id: 'mygateway' }), /case|colli/i);
  if (process.platform === 'win32') {
    assert.throws(() => getIsolatedHomeDir(dataDir, 'codex', 'mygateway'), /case|colli/i);
    mkdirSync(getIsolatedHomeDir(dataDir, 'dsh', 'Retired'), { recursive: true });
    assert.throws(() => getIsolatedHomeDir(dataDir, 'dsh', 'retired'), /case|colli/i);
  }
});

test('credentialed gateway probes reject redirects and explain the failure', async t => {
  const { probeGatewayEndpoint } = await import('../dist/core/gateways.js');
  const dataDir = fixture(t);
  for (const protocol of ['openai-responses', 'anthropic-messages']) {
    let request;
    const result = await probeGatewayEndpoint(dataDir, { base_url: 'https://probe.invalid', protocol, api_key: 'probe-key' }, {
      fetchFn: async (_url, init) => {
        request = init;
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      },
    });
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers[protocol === 'openai-responses' ? 'Authorization' : 'x-api-key'],
      protocol === 'openai-responses' ? 'Bearer probe-key' : 'probe-key');
    assert.equal(result.ok, false);
    assert.match(result.error, /redirect/i);
  }
});

test('tar extraction rejects malformed octal sizes and truncated entry data or padding', async t => {
  const { gzipSync } = require('node:zlib');
  const { extractTarGzToDir } = await import('../dist/core/runtimes.js');
  const dataDir = fixture(t);
  for (const [sizeField, available] of [['1x', 512], ['-1', 0], ['2', 1], ['1', 1]]) {
    const tar = Buffer.alloc(512 + available);
    tar.write('entry');
    tar.write(sizeField, 124);
    assert.throws(() => extractTarGzToDir(gzipSync(tar), dataDir), /size|truncat|bounds|padding/i);
    assert.equal(existsSync(join(dataDir, 'entry')), false);
  }
  const padded = Buffer.alloc(1024);
  padded.write('entry');
  padded.write('00000000001', 124);
  padded.write('x', 512);
  extractTarGzToDir(gzipSync(padded), dataDir);
  assert.equal(readFileSync(join(dataDir, 'entry'), 'utf8'), 'x');
});

function writeRuntimeFixture(runtimeDir, version) {
  const pkg = join(runtimeDir, 'node_modules', '@openai', 'codex');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version, bin: 'cli.cjs' }));
  writeFileSync(join(pkg, 'cli.cjs'), '');
}

test('overlapping runtime checks share each execution and prefer an in-flight refresh', async t => {
  const { checkAllRuntimesStatus } = await import('../dist/core/runtime-updater.js');
  const dir = fixture(t);
  const options = { dataDir: dir, pluginRoot: dir, env: { npm_config_registry: 'https://registry.invalid' } };
  const fetches = t.mock.method(globalThis, 'fetch', async () => Response.json({ latest: '1.0.0' }));
  const check = force => checkAllRuntimesStatus({ ...options, force });
  const [ordinary, alsoOrdinary, forced, alsoForced, follower] = await Promise.all([
    check(false), check(false), check(true), check(true), check(false),
  ]);
  assert.ok(ordinary === alsoOrdinary && forced === alsoForced && forced === follower);
  assert.notEqual(ordinary, forced);
  const urls = fetches.mock.calls.map(call => call.arguments[0]);
  assert.ok(urls.length > 0);
  for (const url of new Set(urls)) assert.equal(urls.filter(value => value === url).length, 2);
});

test('overlapping doctor checks share the report even during a forced refresh of a warm cache', async t => {
  const { runDoctor } = await import('../dist/core/doctor.js');
  const dir = fixture(t);
  const options = { dataDir: dir, pluginRoot: dir, skipAuthProbe: true };
  t.mock.method(globalThis, 'fetch', async () => Response.json({ latest: '1.0.0' }));
  const [first, duplicate] = await Promise.all([runDoctor(options), runDoctor({ ...options, env: process.env })]);
  assert.ok(first === duplicate);
  const forced = { ...options, forceRefresh: true };
  const [fresh, alsoFresh, follower] = await Promise.all([runDoctor(forced), runDoctor(forced), runDoctor(options)]);
  assert.ok(fresh === alsoFresh && fresh === follower && fresh !== first);
});

test('concurrent runtime installs preserve the newer published version when the older one finishes last', async t => {
  const { installOrUpgradeBackend, readManagedPackageVersion } = await import('../dist/core/runtimes.js');
  const dataDir = fixture(t);
  let releaseOlder;
  const holdOlder = new Promise(resolve => { releaseOlder = resolve; });
  const install = (version, verified) => installOrUpgradeBackend('codex', {
    dataDir, pluginRoot: dataDir, registries: ['https://fixture.invalid'],
    runCommand: async (_command, args, { cwd }) => {
      if (args.includes('install')) writeRuntimeFixture(cwd, version);
      else await verified;
      return { exitCode: 0, stdout: version, stderr: '' };
    },
  });
  const older = install('1.9.0', holdOlder);
  const newer = await install('1.10.0');
  releaseOlder();
  const last = await older;
  assert.equal(newer.ok, true, newer.error);
  assert.equal(last.ok, true, last.error);
  assert.equal(readManagedPackageVersion(dataDir, 'codex', '@openai/codex'), '1.10.0');
  assert.equal(last.installed_version, '1.10.0');
  assert.equal(last.packages[0].installed_version, '1.10.0');
});

test('runtime resolution recovers an interrupted swap and removal retires leftover backups', async t => {
  const { resolveBackendBinary, removeManagedBackend, readManagedPackageVersion } = await import('../dist/core/runtimes.js');
  const dataDir = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, env: {} };
  const backup = join(dataDir, 'runtimes', '.old-codex-1700000000000-abcd');
  writeRuntimeFixture(backup, '1.10.0');
  assert.equal(resolveBackendBinary('codex', options).source, 'managed');
  assert.equal(readManagedPackageVersion(dataDir, 'codex', '@openai/codex'), '1.10.0');
  assert.equal(existsSync(backup), false);
  writeRuntimeFixture(backup, '1.9.0');
  assert.equal(removeManagedBackend('codex', options), true);
  assert.equal(resolveBackendBinary('codex', options).found, false);
});

for (const [file, flag, panelValue] of [
  ['config.json', 'copied_config', { default_model: 'panel-model' }],
  ['responsibilities.json', 'created_responsibilities', { preset: 'conservative', rules: [] }],
]) {
  test('migration respects a concurrent panel save holding the lock on ' + file, async t => {
    const { migrateFromLegacyAgyCodex } = await import('../dist/core/migration.js');
    const targetDataDir = fixture(t);
    const legacyDataDir = join(targetDataDir, 'legacy');
    mkdirSync(legacyDataDir);
    writeFileSync(join(legacyDataDir, 'config.json'), JSON.stringify({ default_model: 'legacy' }));
    const target = join(targetDataDir, file);
    const panel = spawn(process.execPath, ['--input-type=module', '-e', `
      import { existsSync, readdirSync } from 'node:fs';
      import { withFileLock, atomicWriteJson } from './dist/core/fs-atomic.js';
      const [target, value] = process.argv.slice(1);
      withFileLock(target, () => {
        process.send('locked');
        const deadline = Date.now() + 5000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(target) && readdirSync(target + '.lock.d').length === 1) {
          if (Date.now() > deadline) throw new Error('Migration never reached the panel file');
          Atomics.wait(wait, 0, 0, 5);
        }
        atomicWriteJson(target, JSON.parse(value));
      });
    `, target, JSON.stringify(panelValue)], { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
    t.after(() => panel.kill());
    const exited = once(panel, 'exit');
    await Promise.race([once(panel, 'message'), exited.then(() => { throw new Error('Panel exited before locking'); })]);
    const report = migrateFromLegacyAgyCodex({ targetDataDir, legacyDataDir, pluginRoot: targetDataDir, env: {} });
    assert.equal((await exited)[0], 0);
    assert.equal(report[flag], false);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), panelValue);
  });
}

test('the browser and subagent policies default cleanly and retain file and environment overrides across config updates', async t => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dataDir = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, includeToml: false, env: {} };
  const cfg = () => loadRuntimeConfig(options);
  assert.equal(cfg().browser_policy, 'on_demand');
  assert.equal(cfg().subagent_policy, 'auto');
  assert.equal(cfg().dsh_browser_enabled, false);
  options.env.AGY_HUB_DSH_BROWSER_ENABLED = 'true';
  assert.equal(cfg().browser_policy, 'always');
  assert.equal(cfg().dsh_browser_enabled, true);
  updateRuntimeConfig({ timeout_seconds: 90 }, options);
  delete options.env.AGY_HUB_DSH_BROWSER_ENABLED;
  assert.equal(cfg().browser_policy, 'on_demand');
  assert.equal(cfg().dsh_browser_enabled, false);
  updateRuntimeConfig({ browser_policy: 'always', subagent_policy: 'off' }, options);
  options.env.AGY_HUB_DSH_BROWSER_ENABLED = 'false';
  assert.equal(cfg().browser_policy, 'always');
  assert.equal(cfg().dsh_browser_enabled, true);
  assert.equal(cfg().subagent_policy, 'off');

  // Strict type validation, trimmed case normalization, and env subagent override preservation across unrelated saves
  const freshDir = fixture(t);
  const freshOpts = { dataDir: freshDir, pluginRoot: freshDir, includeToml: false, env: {} };
  assert.throws(() => updateRuntimeConfig({ browser_policy: ['off'] }, freshOpts), /Unsupported browser_policy/);
  assert.throws(() => updateRuntimeConfig({ subagent_policy: ['off'] }, freshOpts), /Unsupported subagent_policy/);
  updateRuntimeConfig({ timeout_seconds: 120 }, freshOpts);
  freshOpts.env.AGY_HUB_SUBAGENT_POLICY = 'off';
  assert.equal(loadRuntimeConfig(freshOpts).subagent_policy, 'off');
  const norm = updateRuntimeConfig({ browser_policy: ' ALWAYS ' }, freshOpts);
  assert.equal(norm.browser_policy, 'always');
  assert.equal(norm.dsh_browser_enabled, true);
  delete freshOpts.env.AGY_HUB_SUBAGENT_POLICY;
  const reloaded = loadRuntimeConfig(freshOpts);
  assert.equal(reloaded.browser_policy, 'always');
  assert.equal(reloaded.dsh_browser_enabled, true);

  const netDir = fixture(t);
  const netOpts = { dataDir: netDir, pluginRoot: netDir, includeToml: false, env: {} };
  assert.equal(loadRuntimeConfig(netOpts).codex_network_access, true);
  netOpts.env.AGY_HUB_CODEX_NETWORK_ACCESS = 'false';
  assert.equal(loadRuntimeConfig(netOpts).codex_network_access, false);
  delete netOpts.env.AGY_HUB_CODEX_NETWORK_ACCESS;
  assert.throws(() => updateRuntimeConfig({ codex_network_access: 'false' }, netOpts), /codex_network_access must be a boolean/);
  const disabledNet = updateRuntimeConfig({ codex_network_access: false }, netOpts);
  assert.equal(disabledNet.codex_network_access, false);
  netOpts.env.AGY_HUB_CODEX_NETWORK_ACCESS = 'true';
  assert.equal(loadRuntimeConfig(netOpts).codex_network_access, false);

  const mcpDir = fixture(t);
  const mcpOpts = { dataDir: mcpDir, pluginRoot: mcpDir, includeToml: false, env: {} };
  assert.equal(loadRuntimeConfig(mcpOpts).mcp_auto_approve, 'safe');
  mcpOpts.env.AGY_HUB_MCP_AUTO_APPROVE = 'readonly';
  assert.equal(loadRuntimeConfig(mcpOpts).mcp_auto_approve, 'readonly');
  updateRuntimeConfig({ timeout_seconds: 120 }, mcpOpts);
  delete mcpOpts.env.AGY_HUB_MCP_AUTO_APPROVE;
  assert.equal(loadRuntimeConfig(mcpOpts).mcp_auto_approve, 'safe');
  assert.throws(() => updateRuntimeConfig({ mcp_auto_approve: 'invalid' }, mcpOpts), /Unsupported mcp_auto_approve/);
  const savedMcp = updateRuntimeConfig({ mcp_auto_approve: 'off' }, mcpOpts);
  assert.equal(savedMcp.mcp_auto_approve, 'off');
  assert.equal(loadRuntimeConfig(mcpOpts).mcp_auto_approve, 'off');
});

test('sandbox network access aliases legacy codex network access bidirectionally with stored precedence', async t => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dir = fixture(t);
  const configPath = join(dir, 'config.json');
  const options = { dataDir: dir, pluginRoot: dir, includeToml: false, env: {} };
  const pair = () => {
    const cfg = loadRuntimeConfig(options);
    return [cfg.sandbox_network_access, cfg.codex_network_access];
  };
  assert.deepEqual(pair(), [true, true]);
  writeFileSync(configPath, JSON.stringify({ codex_network_access: false }));
  assert.deepEqual(pair(), [false, false]);
  writeFileSync(configPath, JSON.stringify({ sandbox_network_access: false, codex_network_access: true }));
  assert.deepEqual(pair(), [false, false], 'the canonical sandbox key wins over the legacy alias');
  writeFileSync(configPath, JSON.stringify({ sandbox_network_access: true, codex_network_access: false }));
  assert.deepEqual(pair(), [true, true]);

  writeFileSync(configPath, '{}');
  options.env.AGY_HUB_CODEX_NETWORK_ACCESS = 'false';
  assert.deepEqual(pair(), [false, false]);
  options.env.AGY_HUB_SANDBOX_NETWORK_ACCESS = 'true';
  assert.deepEqual(pair(), [true, true], 'the canonical sandbox env var wins over the legacy alias');
  delete options.env.AGY_HUB_SANDBOX_NETWORK_ACCESS;
  delete options.env.AGY_HUB_CODEX_NETWORK_ACCESS;
  for (const patch of [{ sandbox_network_access: 'false' }, { codex_network_access: 'false' }]) {
    const key = Object.keys(patch)[0];
    assert.throws(() => updateRuntimeConfig(patch, options), new RegExp(`${key} must be a boolean`));
  }

  const legacyWrite = updateRuntimeConfig({ codex_network_access: false }, options);
  assert.deepEqual([legacyWrite.sandbox_network_access, legacyWrite.codex_network_access], [false, false]);
  const stored = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual([stored.sandbox_network_access, stored.codex_network_access], [false, false]);
  const canonicalWrite = updateRuntimeConfig({ sandbox_network_access: true }, options);
  assert.deepEqual([canonicalWrite.sandbox_network_access, canonicalWrite.codex_network_access], [true, true]);
});

test('config updates drop legacy lock, priority and delegation keys from disk', async t => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dir = fixture(t);
  const options = { dataDir: dir, pluginRoot: dir, includeToml: false, env: {} };
  updateRuntimeConfig({
    timeout_seconds: 42, lock_model: true, lock_reasoning_effort: true,
    default_reasoning_effort: 'max', param_priority: 'panel', delegation_model: 'inherit', wait_mode: 'mcp_wait',
  }, options);
  const stored = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  for (const key of ['lock_model', 'lock_reasoning_effort', 'default_reasoning_effort', 'param_priority', 'delegation_model', 'wait_mode']) {
    assert.equal(Object.hasOwn(stored, key), false, `${key} must not be persisted`);
  }
  const cfg = loadRuntimeConfig(options);
  assert.equal(cfg.timeout_seconds, 42);
  assert.equal(cfg.param_priority, 'panel');
});

test('DSH pools default to least_busy and persist an explicitly chosen strategy', async t => {
  const { loadDshPoolsStore, resolveEffectivePoolStrategy, setDshGlobalStrategy } = await import('../dist/core/dsh-pools.js');
  const dir = fixture(t);
  const store = loadDshPoolsStore(dir);
  assert.equal(store.default_strategy, 'least_busy');
  assert.equal(resolveEffectivePoolStrategy(store, { strategy: 'inherit' }), 'least_busy');
  assert.equal(resolveEffectivePoolStrategy(store, { strategy: 'sequential' }), 'sequential');
  setDshGlobalStrategy(dir, 'round_robin');
  assert.equal(loadDshPoolsStore(dir).default_strategy, 'round_robin');
  assert.equal(resolveEffectivePoolStrategy(loadDshPoolsStore(dir), { strategy: 'inherit' }), 'round_robin');
});

test('overlapping config patches retain both changes', async (t) => {
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const dir = fixture(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    import { updateRuntimeConfig } from './dist/core/config.js';
    const dataDir = process.argv[1];
    const signal = join(dataDir, 'start');
    process.send('ready');
    while (!existsSync(signal)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    updateRuntimeConfig({ timeout_seconds: 99 }, { dataDir, pluginRoot: dataDir, env: {} });
  `, dir], { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill());
  const exited = once(child, 'exit');
  await Promise.race([once(child, 'message'), exited.then(() => { throw new Error('worker exited before ready'); })]);
  let signalled = false;
  updateRuntimeConfig({
    get default_model() {
      if (!signalled) {
        signalled = true;
        writeFileSync(join(dir, 'start'), '');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
      return 'fixture-model';
    },
  }, { dataDir: dir, pluginRoot: dir, env: {} });
  assert.equal((await exited)[0], 0);
  const config = loadRuntimeConfig({ dataDir: dir, includeToml: false, env: {} });
  assert.equal(config.default_model, 'fixture-model');
  assert.equal(config.timeout_seconds, 99);
});

test('a live JSONL writer keeps its lock and a dead writer releases it on recovery', async (t) => {
  const { appendJsonlRecord, withFileLock } = await import('../dist/core/fs-atomic.js');
  const target = join(fixture(t), 'history.jsonl');
  withFileLock(target, () => {
    assert.throws(() => appendJsonlRecord(target, { interrupted: true }, 100), /Timed out/);
  });
  const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { withFileLock } from './dist/core/fs-atomic.js';
    withFileLock(process.argv[1], () => process.exit(7));
  `, target], { cwd: join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(stopped.status, 7, stopped.stderr);
  appendJsonlRecord(target, { recovered: true }, 1000);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { recovered: true });
});

test('parallel workers append each history record exactly once', async (t) => {
  const target = join(fixture(t), 'history.jsonl');
  const workers = Array.from({ length: 8 }, () => spawn(process.execPath, ['--input-type=module', '-e', `
    import { appendJsonlRecord } from './dist/core/fs-atomic.js';
    for (let i = 0; i < 12; i++) appendJsonlRecord(process.argv[1], { pid: process.pid, i });
  `, target], { cwd: join(__dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }));
  const exits = await Promise.all(workers.map(worker => once(worker, 'exit')));
  assert.ok(exits.every(([code]) => code === 0));
  const records = readFileSync(target, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 96);
  assert.equal(new Set(records.map(record => record.pid + ':' + record.i)).size, 96);
});

test('DSH stream usage includes separate cache reads and writes in input tokens', async () => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const parse = usage => dshAdapter.parseStreamLine(JSON.stringify({ usage }), {}).usage;
  assert.deepEqual(parse({ inputTokens: 203300, cacheReadTokens: 6400000, outputTokens: 64700, totalTokens: 6668000 }), {
    input_tokens: 6603300, cached_input_tokens: 6400000, output_tokens: 64700, reasoning_output_tokens: 0,
  });
  assert.equal(parse({ input_tokens: 100, cached_input_tokens: 30, cache_creation_input_tokens: 20,
    output_tokens: 10, total_tokens: 162 }).input_tokens, 150);
  assert.equal(parse({ inputTokens: 100, cacheWriteTokens: 20 }).input_tokens, 120);
});

test('DSH stream usage preserves OpenAI prompt tokens that include cache reads', async () => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const usage = { prompt_tokens: 1000, prompt_cache_hit_tokens: 600, completion_tokens: 100, total_tokens: 1100 };
  assert.deepEqual(dshAdapter.parseStreamLine(JSON.stringify({ usage }), {}).usage, {
    input_tokens: 1000, cached_input_tokens: 600, output_tokens: 100, reasoning_output_tokens: 0,
  });
});

test('legacy DSH history counts cache reads in session totals and every stats breakdown', async t => {
  const { buildSessionTree, computeStats, readHistoryRuns } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const now = new Date();
  const usage = { input_tokens: 203300, cached_input_tokens: 6400000, output_tokens: 64700, reasoning_output_tokens: 0 };
  const record = { run_id: 'legacy-run', session_id: 'legacy-session', event: 'run.finished',
    timestamp: now.toISOString(), backend: 'dsh', model: 'legacy-model', usage };
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify(record) + '\n');
  const [run] = readHistoryRuns(dir);
  const legacyRuns = [{ ...run, usage }];
  const expected = { ...usage, input_tokens: 6603300 };
  assert.deepEqual(buildSessionTree(legacyRuns)[0].usage_totals, expected);
  for (const stats of [computeStats(dir), computeStats(legacyRuns)]) {
    assert.deepEqual(stats.usage_totals, expected);
    assert.equal(stats.tokens_by_backend.dsh, 6668000);
    assert.equal(stats.tokens_by_model['legacy-model'], 6668000);
    assert.equal(stats.daily_tokens[0].tokens, 6668000);
    assert.equal(stats.hourly_tokens_today[now.getHours()].tokens, 6668000);
    assert.equal(stats.cache_hit_rate, 6400000 / 6603300);
  }
});

test('history keeps append order for same-second turns and sorts mixed timestamp precision', async (t) => {
  const { buildSessionTree, computeStats, readHistoryRuns } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const ids = ['turn-z', 'turn-a', 'turn-b'];
  const records = ids.map((run_id, i) => ({
    run_id, session_id: 'fixture-session', event: 'run.finished',
    timestamp: i < 2 ? '2025-01-01T00:00:00Z' : '2025-01-01T00:00:00.500Z',
  }));
  writeFileSync(join(dir, 'history.jsonl'), records.map(record => JSON.stringify(record)).join('\n'));
  const runs = readHistoryRuns(dir);
  const [session] = buildSessionTree(runs);
  assert.deepEqual(session.runs.map(turn => turn.run_id), ids);
  assert.equal(session.latest_run_id, 'turn-b');
  assert.deepEqual(computeStats(runs).recent_runs.map(turn => turn.run_id), ids.slice().reverse());
});

test('history reads appended bytes, preserves split UTF-8 and resets after truncation', async t => {
  const { readHistorySnapshot } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const path = join(dir, 'history.jsonl');
  const start = JSON.stringify({ run_id: 'first', event: 'run.started', padding: 'x'.repeat(4 * 1024 * 1024) }) + '\n';
  writeFileSync(path, start);
  const reads = spyOnFs(t, 'readSync');
  const original = readHistorySnapshot(dir);
  assert.equal(original.runs[0].status, 'running');
  assert.ok(reads.callCount() >= 2 && reads.calls.every(c => c.arguments[3] <= 4 * 1024 * 1024));
  const count = reads.callCount();
  readHistorySnapshot(dir).runs.pop();
  assert.equal(reads.callCount(), count);

  const second = Buffer.from(JSON.stringify({ run_id: 'second', summary: '報告' }) + '\n');
  const split = second.indexOf(Buffer.from('報')) + 1;
  appendFileSync(path, second.subarray(0, split));
  assert.deepEqual(readHistorySnapshot(dir).runs.map(r => r.run_id), ['first']);
  assert.equal(reads.calls.at(-1).arguments[4], Buffer.byteLength(start));
  const finish = JSON.stringify({ run_id: 'first', event: 'run.finished', summary: 'done' });
  appendFileSync(path, Buffer.concat([second.subarray(split), Buffer.from(finish)]));
  const updated = readHistorySnapshot(dir);
  assert.equal(reads.calls.at(-1).arguments[4], Buffer.byteLength(start) + split);
  assert.deepEqual(updated.runs.map(r => [r.run_id, r.summary]), [['first', 'done'], ['second', '報告']]);
  assert.equal(original.runs[0].status, 'running');
  appendFileSync(path, '\n');
  assert.deepEqual(readHistorySnapshot(dir).runs, updated.runs);

  writeFileSync(path, '{"run_id":"replacement"}\n');
  assert.deepEqual(readHistorySnapshot(dir).runs.map(r => r.run_id), ['replacement']);
  assert.equal(reads.calls.at(-1).arguments[4], 0);
});

test('media distinguishes upload and display formats, checks byte limits and resolves cited files', async t => {
  const { readAllowedImageAsDataUrl, saveUploadedImage, MAX_UPLOAD_IMAGE_BYTES, validateAttachmentImagePaths,
    extractLocalMarkdownImagePaths } = await import('../dist/core/media.js');
  const dir = fixture(t);
  const cd = join(dir, 'work');
  const outside = join(dir, 'outside');
  mkdirSync(cd);
  mkdirSync(outside);
  for (const [ext, mime, hex, upload] of [
    ['jpg', 'image/jpeg', 'ffd8ff', true], ['gif', 'image/gif', '474946383961', true],
    ['webp', 'image/webp', '524946460000000057454250', true], ['bmp', 'image/bmp', '424d', false],
    ['ico', 'image/x-icon', '00000100', false], ['svg', 'image/svg+xml', '3c7376672f3e', false],
  ]) {
    const path = join(cd, 'image.' + ext);
    const data = Buffer.from(hex, 'hex');
    writeFileSync(path, data);
    const result = readAllowedImageAsDataUrl({ dataDir: dir, runCd: cd, rawSrc: path });
    assert.equal(result.mime, mime);
    assert.equal(result.data_url, 'data:' + mime + ';base64,' + data.toString('base64'));
    assert.equal(saveUploadedImage(dir, { base64: data.toString('base64') }).ok, upload);
    assert.equal(validateAttachmentImagePaths(dir, cd, [path]).ok, upload);
  }
  const svgPath = join(cd, 'image.svg');
  for (const invalid of [Buffer.from([0xff, ...Buffer.from('<svg/>')]), Buffer.from('<svg/>\0'), Buffer.alloc(0)]) {
    writeFileSync(svgPath, invalid);
    assert.equal(readAllowedImageAsDataUrl({ dataDir: dir, runCd: cd, rawSrc: svgPath }).error, 'unsupported_media_type');
  }
  const bytes = Buffer.alloc(MAX_UPLOAD_IMAGE_BYTES, 0);
  bytes.write('GIF89a');
  assert.equal(saveUploadedImage(dir, { dataUrl: 'data:image/gif;base64,' + bytes.toString('base64') }).bytes, bytes.length);
  const external = join(outside, 'extra.gif');
  writeFileSync(external, Buffer.concat([bytes, Buffer.from([0])]));
  const lookup = { dataDir: dir, runCd: cd, rawSrc: external, events: [{ kind: 'command', images: [{ path: external }] }] };
  assert.equal(readAllowedImageAsDataUrl(lookup).error, 'image_too_large');
  writeFileSync(external, 'GIF89a');
  assert.equal(readAllowedImageAsDataUrl(lookup).mime, 'image/gif');
  await t.test('a directory link cannot authorize an external image', t => {
    try {
      require('node:fs').symlinkSync(outside, join(cd, 'linked'), 'junction');
    } catch (err) {
      if (err.code !== 'EPERM' || process.platform !== 'win32') throw err;
      // Restricted Windows hosts can still exercise the authorization decision.
      const fs = require('node:fs');
      const realpath = fs.realpathSync;
      const mock = t.mock.method(fs, 'realpathSync', path =>
        path === join(cd, 'linked', 'extra.gif') ? external : realpath(path));
      const { syncBuiltinESMExports } = require('node:module');
      syncBuiltinESMExports();
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
    }
    assert.equal(readAllowedImageAsDataUrl({ dataDir: dir, runCd: cd, rawSrc: 'linked/extra.gif' }).error, 'path_not_allowed');
    const events = [{ kind: 'message', text: '![](linked/extra.gif)' }];
    for (const rawSrc of ['linked/extra.gif', external]) {
      assert.equal(readAllowedImageAsDataUrl({ ...lookup, rawSrc, events }).error, 'path_not_allowed');
    }
    const linkedAbs = join(cd, 'linked', 'extra.gif');
    assert.equal(readAllowedImageAsDataUrl({
      ...lookup, rawSrc: linkedAbs, events: [{ kind: 'command', images: [{ path: linkedAbs }] }],
    }).error, 'path_not_allowed');
  });
  assert.deepEqual(extractLocalMarkdownImagePaths(
    '![](<a b.png>) ![](sub/a(1).png "title") ![](https://host/img.jpg) ![](data:image/png;base64,xxx)'
  ), ['a b.png', 'sub/a(1).png']);
});

test('remote image references are rejected before touching the filesystem', async t => {
  const fs = require('node:fs');
  const { syncBuiltinESMExports } = require('node:module');
  const { resolveAllowedImagePath, extractLocalMarkdownImagePaths } = await import('../dist/core/media.js');
  const touched = [];
  const mocks = ['realpathSync', 'statSync'].map(name => t.mock.method(fs, name, path => {
    touched.push(path);
    throw new Error('unexpected filesystem access');
  }));
  syncBuiltinESMExports();
  try {
    for (const rawSrc of [String.raw`\\server\share\a.png`, '//server/share/a.png', 'file://server/share/a.png', 'file:////server/share/a.png']) {
      assert.equal(resolveAllowedImagePath({ dataDir: '.', runCd: '.', rawSrc }).error, 'path_not_allowed');
      assert.deepEqual(extractLocalMarkdownImagePaths('![](' + rawSrc + ')'), []);
    }
    assert.deepEqual(touched, []);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('image references round-trip through prompt and tool history alongside legacy events', async t => {
  const { RunStreamRecorder, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'images' });
  const prompt = { path: 'original.png', name: 'original.png', source: 'prompt' };
  const tool = { path: 'preview.png', source: 'tool', width: 2, height: 3, mime: 'image/png', bytes: 40 };
  try {
    recorder.start({ prompt: 'inspect', cd: dir, images: [prompt] });
    recorder.emitEvent({ kind: 'command_output', images: [tool], tool: 'read_image', agent_id: 'child', parent_agent_id: 'root' });
    recorder.emitEvent({ kind: 'message', images: [] });
    recorder.emitEvent({ kind: 'message', text: 'legacy' });
  } finally {
    recorder.close();
  }
  const events = readRunEvents(dir, 'images');
  assert.deepEqual(events.map(ev => ev.images), [[prompt], [tool], undefined, undefined]);
  assert.deepEqual([events[1].tool, events[1].agent_id, events[1].parent_agent_id], ['read_image', 'child', 'root']);
  assert.ok(events.slice(2).every(ev => !Object.hasOwn(ev, 'images')));
});

test('stream updates store linear deltas and poll from the requested sequence', async t => {
  const { RunStreamRecorder, getRunDetail, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'stream' });
  t.after(() => recorder.close());
  recorder.start({ prompt: 'stream', cd: dir });
  const update = (title, text) => recorder.emitEvent({ kind: 'step', title, text, raw_type: 'item.updated' });
  const chunk = '字'.repeat(256);
  update('Reasoning', chunk);
  const firstPoll = getRunDetail(dir, recorder.runId);
  const child = recorder.emitEvent({ kind: 'step', title: 'Reasoning', text: 'child', agent_id: 'sub', raw_type: 'item.updated' });
  for (let i = 2; i <= 64; i++) update('Reasoning', chunk.repeat(i));
  const seq = recorder.seq;
  const duplicate = update('Reasoning', chunk.repeat(64));
  assert.equal(duplicate.seq, seq);
  assert.equal(duplicate.text, chunk.repeat(64));
  const poll = getRunDetail(dir, recorder.runId, firstPoll.next_seq);
  assert.deepEqual(poll.events.map(e => [e.seq, e.raw_type, e.text]), [
    [child.seq, 'item.updated', 'child'], [seq, 'item.delta', chunk.repeat(63)],
  ]);
  const full = getRunDetail(dir, recorder.runId, 0).events.filter(e => !e.agent_id && e.title === 'Reasoning');
  assert.deepEqual(full.map(e => [e.raw_type, e.text]), [['item.updated', chunk.repeat(64)]]);
  const lastChunk = getRunDetail(dir, recorder.runId, seq - 1);
  assert.deepEqual(lastChunk.events.map(e => [e.raw_type, e.text]), [['item.delta', chunk]]);
  assert.ok(Buffer.byteLength(JSON.stringify(lastChunk)) < 4 * Buffer.byteLength(chunk));
  const withBlocks = getRunDetail(dir, recorder.runId, seq - 1, { lite: false });
  assert.equal(withBlocks.worked_blocks.at(-1).events.at(-1).text, chunk.repeat(64));
  assert.equal(firstPoll.events.at(-1).text, chunk);
  assert.equal(firstPoll.worked_blocks.at(-1).events.at(-1).text, chunk);

  const reset = update('Reasoning', 'new plan');
  assert.deepEqual(getRunDetail(dir, recorder.runId, firstPoll.next_seq).events.at(-1), reset);
  update('Drafting response', 'draft');
  const reasoning = recorder.emitEvent({ kind: 'reasoning', raw_type: 'thinking' });
  const draft = update('Drafting response', 'draft answer');
  assert.deepEqual([draft.raw_type, draft.text], ['item.updated', 'draft answer']);
  const folded = getRunDetail(dir, recorder.runId, poll.next_seq);
  assert.deepEqual(folded.events.map(e => [e.seq, e.text]), [[reasoning.seq, 'new plan'], [draft.seq, 'draft answer']]);
  recorder.emitEvent({ kind: 'message', text: 'final answer', raw_type: 'final' });
  assert.deepEqual(readRunEvents(dir, recorder.runId).map(e => e.text), ['stream', 'child', 'new plan', 'final answer']);

  const log = readFileSync(recorder.eventsPath, 'utf8');
  assert.ok(Buffer.byteLength(log) < 64 * Buffer.byteLength(chunk) + 32 * 1024);
  const records = log.trimEnd().split('\n').map(line => JSON.parse(line)).filter(e => e.seq);
  assert.deepEqual(records.map(e => e.seq), Array.from({ length: recorder.seq }, (_, i) => i + 1));
  assert.equal(reset.seq, seq + 1);
  const onDisk = n => records.find(e => e.seq === n);
  assert.equal(onDisk(firstPoll.next_seq).raw_type, 'item.updated');
  assert.deepEqual([onDisk(child.seq + 1).raw_type, onDisk(child.seq + 1).text], ['item.delta', chunk]);
  assert.deepEqual([onDisk(reset.seq).raw_type, onDisk(reset.seq).text], ['item.updated', 'new plan']);
  assert.deepEqual([onDisk(draft.seq).raw_type, onDisk(draft.seq).text], ['item.delta', ' answer']);
});

test('warnings preserve both stream slots and finalized reasoning preserves the draft cursor', async t => {
  const { RunStreamRecorder, getRunDetail, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'warnings' });
  t.after(() => recorder.close());
  const step = (title, text, raw_type = 'item.updated') => recorder.emitEvent({ kind: 'step', title, text, raw_type });
  step('Reasoning', 'plan');
  const draft = step('Drafting response', 'draft');
  getRunDetail(dir, recorder.runId);
  recorder.emitEvent({ kind: 'warning', text: 'notice' });
  step('Reasoning', 'plan A');
  const longer = step('Drafting response', 'draft one');
  const poll = after => getRunDetail(dir, recorder.runId, after).events.map(e => [e.raw_type, e.text]);
  assert.deepEqual(poll(draft.seq), [['warning', 'notice'], ['item.delta', ' A'], ['item.delta', ' one']]);
  const disk = readFileSync(recorder.eventsPath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(disk.slice(-2).map(e => [e.raw_type, e.text]), [['item.delta', ' A'], ['item.delta', ' one']]);
  step('Reasoning', '', 'thinking');
  step('Drafting response', ' two', 'item.delta');
  assert.deepEqual(poll(longer.seq), [['thinking', 'plan A'], ['item.delta', ' two']]);
  assert.deepEqual(readRunEvents(dir, recorder.runId).map(e => e.text), ['notice', 'plan A', 'draft one two']);
});

test('a late tool event resets stale cursors and preserves reasoning on both sides', async t => {
  const { getRunDetail, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  mkdirSync(join(dir, 'runs'));
  const step = (seq, text, raw_type = 'item.updated') => JSON.stringify({ seq, kind: 'step', title: 'Reasoning', raw_type, text }) + '\n';
  for (const id of ['cold', 'polled']) {
    const path = join(dir, 'runs', id + '.jsonl');
    writeFileSync(path, step(1, 'plan') + step(3, 'plan B'));
    if (id === 'polled') {
      const first = getRunDetail(dir, id, 0);
      assert.equal(first.events_rev, 0);
      assert.equal(first.next_seq, 3);
      assert.deepEqual(first.events.map(e => e.seq), [3]);
    }
    appendFileSync(path, '{"seq":2,"kind":"command","title":"Tool"}\n');
    const replay = getRunDetail(dir, id, 3, { eventsRev: 0 });
    assert.equal(replay.reset, true);
    assert.ok(replay.events_rev >= 1);
    assert.equal(replay.next_seq, 3);
    assert.deepEqual(replay.events.map(e => [e.seq, e.kind, e.title, e.text]), [
      [1, 'step', 'Reasoning', 'plan'], [2, 'command', 'Tool', ''], [3, 'step', 'Reasoning', 'plan B'],
    ]);
    assert.deepEqual(getRunDetail(dir, id, 3), replay);
    assert.deepEqual(readRunEvents(dir, id), replay.events);

    const synced = { eventsRev: replay.events_rev };
    const next = getRunDetail(dir, id, 3, synced);
    assert.ok(!next.reset);
    assert.equal(next.events_rev, replay.events_rev);
    assert.deepEqual(next.events, []);
    const afterTool = getRunDetail(dir, id, 2, synced).events;
    assert.deepEqual(afterTool.map(e => [e.raw_type, e.text]), [['item.updated', 'plan B']]);
    appendFileSync(path, step(4, ' works', 'item.delta'));
    assert.deepEqual(getRunDetail(dir, id, 3, synced).events.map(e => [e.raw_type, e.text]), [['item.delta', ' works']]);
  }
});

test('replay revisions track the lowest late sequence across reads', async t => {
  const { getRunDetail } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const id = 'late-batch';
  mkdirSync(join(dir, 'runs'));
  const path = join(dir, 'runs', id + '.jsonl');
  const command = seq => JSON.stringify({ seq, kind: 'command' }) + '\n';
  writeFileSync(path, [1, 8, 5, 3].map(command).join(''));

  const before = getRunDetail(dir, id, 2);
  assert.ok(!before.reset);
  assert.deepEqual(before.events.map(e => e.seq), [3, 5, 8]);
  const first = getRunDetail(dir, id, 3);
  assert.equal(first.reset, true);
  appendFileSync(path, command(7));
  const second = getRunDetail(dir, id, 3, { eventsRev: first.events_rev });
  assert.equal(second.reset, true);
  assert.equal(second.events_rev, first.events_rev + 1);
  assert.deepEqual(second.events.map(e => e.seq), [1, 3, 5, 7, 8]);

  // Evict eventCache by scanning >32 distinct streams, then trigger another late event
  for (let i = 0; i < 40; i++) {
    const dummyId = `evict-${i}`;
    writeFileSync(join(dir, 'runs', `${dummyId}.jsonl`), command(1));
    getRunDetail(dir, dummyId, 0);
  }
  appendFileSync(path, command(9));
  appendFileSync(path, command(6));
  const afterEvict = getRunDetail(dir, id, 9, { eventsRev: second.events_rev });
  assert.equal(afterEvict.reset, true);
  assert.ok(afterEvict.events_rev > second.events_rev);
  assert.deepEqual(afterEvict.events.map(e => e.seq), [1, 3, 5, 6, 7, 8, 9]);

  // Approval events do not split active Drafting response / Reasoning continuity
  const approvalId = 'approval-continuity';
  writeFileSync(join(dir, 'runs', `${approvalId}.jsonl`), [
    JSON.stringify({ seq: 1, kind: 'step', title: 'Drafting response', raw_type: 'item.updated', text: 'part1' }),
    JSON.stringify({ seq: 2, kind: 'approval_requested', title: 'Approve', raw_type: 'approval_requested', tool: 'bash' }),
    JSON.stringify({ seq: 3, kind: 'approval_decided', title: 'Approved', raw_type: 'approval_decided', tool: 'bash' }),
    JSON.stringify({ seq: 4, kind: 'step', title: 'Drafting response', raw_type: 'item.delta', text: ' + part2' }),
  ].join('\n') + '\n');
  const folded = getRunDetail(dir, approvalId, 0);
  assert.equal(folded.events.find(e => e.title === 'Drafting response')?.text, 'part1 + part2');
});

test('native deltas, cumulative updates and subagent events replay the same cursor after cache eviction', async t => {
  const { RunStreamRecorder, getRunDetail, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'native' });
  t.after(() => recorder.close());
  const emit = (title, raw_type, text) => recorder.emitEvent({ kind: 'step', title, raw_type, text });
  emit('Reasoning', 'item.updated', 'plan');
  const base = emit('Drafting response', 'item.updated', '初');
  const empty = emit('Drafting response', 'item.delta', '');
  assert.equal(empty.seq, base.seq);
  const first = emit('Drafting response', 'item.delta', '🚀');
  const child = recorder.emitEvent({ kind: 'step', title: 'Drafting response', agent_id: 'child', text: 'child', raw_type: 'item.updated' });
  const reasoning = emit('Reasoning', 'item.updated', 'plan!');
  emit('Drafting response', 'item.delta', '🚀');
  const cumulative = emit('Drafting response', 'item.updated', '初🚀🚀 twice');
  const last = emit('Drafting response', 'item.delta', '.');

  const records = readFileSync(recorder.eventsPath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(e => [e.raw_type, e.text]), [
    ['item.updated', 'plan'], ['item.updated', '初'], ['item.delta', '🚀'], ['item.updated', 'child'],
    ['item.delta', '!'], ['item.delta', '🚀'], ['item.updated', '初🚀🚀 twice'], ['item.delta', '.'],
  ]);
  const detail = after => getRunDetail(dir, recorder.runId, after, { lite: true }).events.map(e => [e.seq, e.raw_type, e.text]);
  assert.deepEqual(detail(0), [
    [child.seq, 'item.updated', 'child'], [reasoning.seq, 'item.updated', 'plan!'], [last.seq, 'item.updated', '初🚀🚀 twice.'],
  ]);
  assert.deepEqual(readRunEvents(dir, recorder.runId).map(e => [e.seq, e.raw_type, e.text]), detail(0));
  const expected = [[child.seq, 'item.updated', 'child'], [reasoning.seq, 'item.delta', '!'], [last.seq, 'item.delta', '🚀 twice.']];
  assert.deepEqual(detail(first.seq), expected);
  assert.deepEqual(detail(child.seq), expected.slice(1));
  assert.deepEqual(detail(cumulative.seq), [[last.seq, 'item.delta', '.']]);
  assert.deepEqual(detail(last.seq), []);

  for (let i = 0; i < 32; i++) {
    const id = 'evict-' + i;
    writeFileSync(join(dir, 'runs', id + '.jsonl'), '');
    readRunEvents(dir, id);
  }
  const opens = spyOnFs(t, 'openSync');
  assert.deepEqual(detail(first.seq), expected);
  assert.ok(opens.calls.some(call => call.arguments[0] === recorder.eventsPath && call.arguments[1] === 'r'));
});

test('legacy cumulative stream lines compact across bounded UTF-8 reads', async t => {
  const { getRunDetail, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  mkdirSync(join(dir, 'runs'));
  const update = { kind: 'step', title: 'Drafting response', raw_type: 'item.updated', phase_id: 'p' };
  const prefix = '語'.repeat(750_000);
  const text = prefix + '。';
  const lines = [{ ...update, seq: 1, text: prefix }, { ...update, seq: 2, text }];
  writeFileSync(join(dir, 'runs', 'legacy.jsonl'), lines.map(e => JSON.stringify(e) + '\n').join(''));
  const reads = spyOnFs(t, 'readSync');
  const events = readRunEvents(dir, 'legacy');
  assert.deepEqual(events.map(e => e.seq), [2]);
  assert.ok(events[0].text === text);
  assert.deepEqual(getRunDetail(dir, 'legacy', 1).events.map(e => [e.raw_type, e.text]), [['item.delta', '。']]);
  assert.ok(reads.calls.length >= 2 && reads.calls.every(c => c.arguments[3] <= 4 * 1024 * 1024));
});

test('oversized lines break active streams across polls and the next orphan delta is readable', async t => {
  const { readRunEvents, getRunDetail } = await import('../dist/core/history.js');
  const dir = fixture(t);
  mkdirSync(join(dir, 'runs'));
  const path = join(dir, 'runs', 'oversized.jsonl');
  const before = { seq: 1, kind: 'step', title: 'Reasoning', raw_type: 'item.updated', text: 'before' };
  writeFileSync(path, JSON.stringify(before) + '\n');
  appendFileSync(path, Buffer.alloc(32 * 1024 * 1024 + 1, 0x20));
  assert.deepEqual(readRunEvents(dir, 'oversized').map(e => e.text), ['before']);
  const orphan = { ...before, seq: 3, raw_type: 'item.delta', text: 'tail' };
  appendFileSync(path, '{"seq":2,"kind":"message"}\n' + JSON.stringify(orphan) + '\n');
  assert.deepEqual(readRunEvents(dir, 'oversized').map(e => e.text), ['before', 'tail']);
  assert.deepEqual(getRunDetail(dir, 'oversized', 1).events.map(e => [e.seq, e.raw_type, e.text]), [[3, 'item.updated', 'tail']]);
});

test('legacy final-message recovery leaves active stream checkpoints intact', async t => {
  const { ensureRunFinalOutput, getRunDetail, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  mkdirSync(join(dir, 'runs'));
  const path = join(dir, 'runs', 'partial.jsonl');
  const start = { kind: 'step', title: 'Reasoning', seq: 1, raw_type: 'item.updated', text: 'a' };
  const delta = { ...start, seq: 2, raw_type: 'item.delta', text: 'b' };
  writeFileSync(path, JSON.stringify(start) + '\n' + JSON.stringify(delta));
  ensureRunFinalOutput(dir, { run_id: 'partial', status: 'error', summary: '' });
  assert.deepEqual(readRunEvents(dir, 'partial').map(e => e.text), ['a']);
  appendFileSync(path, '\n');
  assert.deepEqual(getRunDetail(dir, 'partial', 1).events.map(e => [e.raw_type, e.text]), [['item.delta', 'b']]);
  assert.deepEqual(readRunEvents(dir, 'partial').map(e => e.text), ['ab']);
});

test('finalization selects recorded messages without reopening the active event log', async t => {
  const { RunStreamRecorder } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'messages' });
  t.after(() => recorder.close());
  recorder.start({ prompt: 'fixture', cd: dir });
  recorder.emitEvent({ kind: 'message', is_final_message: false, text: 'progress' });
  recorder.emitEvent({ kind: 'message', raw_type: 'result', text: 'first' });
  recorder.emitEvent({ kind: 'message', is_final_message: true, text: '  second\n' });
  const opens = spyOnFs(t, 'openSync');
  recorder.finish({ status: 'completed', summary: '' });
  assert.equal(readFileSync(join(dir, 'runs', 'messages.final.md'), 'utf8'), 'first\n\n  second\n');
  assert.ok(opens.calls.every(call => call.arguments[0] !== recorder.eventsPath));
});

test('finalization publishes the exact Markdown before terminal history, including on retry', async (t) => {
  const { RunStreamRecorder, ensureRunFinalOutput, getRunDetail, readHistoryRuns, readHistorySnapshot } = await import('../dist/core/history.js');
  const { getRunFinalOutputPath } = await import('../dist/core/paths.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'artifact' });
  try {
    recorder.start({ prompt: 'fixture', cd: dir, source: 'delegate', backend: 'codex', gatewayId: 'fixture',
      protocol: 'native-oauth', mode: 'posix', model: '', reasoningEffort: '', sandbox: 'read-only', responseMode: 'full' });
    const path = getRunFinalOutputPath(dir, recorder.runId);
    const output = '  保留空白\r\n\r\n```js\r\n' + 'a'.repeat(64000) + '\r\n```\n\n';
    const result = { status: 'completed', finalOutput: output, summary: 'preview' };
    mkdirSync(path);
    assert.throws(() => recorder.finish(result));
    assert.equal(readHistoryRuns(dir)[0].status, 'running');
    rmSync(path, { recursive: true });
    recorder.finish(result);
    assert.equal(path, join(dir, 'runs', 'artifact.final.md'));
    assert.deepEqual(readFileSync(path), Buffer.from(output));
    for (const log of [recorder.historyPath, recorder.eventsPath]) {
      const last = JSON.parse(readFileSync(log, 'utf8').trimEnd().split('\n').at(-1));
      assert.equal(last.summary, output.slice(0, 4096));
      assert.equal(last.summary_truncated, true);
    }
    const [inline] = readHistorySnapshot(dir).runs;
    assert.equal(inline.summary_truncated, true);
    const detail = getRunDetail(dir, recorder.runId);
    assert.equal(detail.run.summary, output);
    assert.equal(detail.run.summary_truncated, undefined);
    assert.equal(inline.summary, output.slice(0, 4096));
    const [record] = readHistoryRuns(dir);
    assert.equal(record.response_mode, 'full');
    assert.equal(record.status, 'completed');
    assert.equal(record.summary, output);
    rmSync(path);
    assert.deepEqual(getRunDetail(dir, recorder.runId).run, inline);
    assert.throws(() => ensureRunFinalOutput(dir, inline), /full final output/i);
    assert.equal(existsSync(path), false);
    assert.throws(() => getRunFinalOutputPath(dir, '../outside'), /Invalid run_id/);
  } finally {
    recorder.close();
  }
});

test('a summary of exactly 4096 characters stays inline without a truncation flag', async t => {
  const { RunStreamRecorder, getRunDetail } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const recorder = new RunStreamRecorder({ dataDir: dir, runId: 'exact' });
  t.after(() => recorder.close());
  const summary = '界'.repeat(4096);
  recorder.finish({ status: 'completed', finalOutput: summary });
  const saved = JSON.parse(readFileSync(recorder.historyPath, 'utf8'));
  assert.equal(saved.summary, summary);
  assert.equal(Object.hasOwn(saved, 'summary_truncated'), false);
  rmSync(join(dir, 'runs', 'exact.final.md'));
  assert.equal(getRunDetail(dir, recorder.runId).run.summary, summary);
});

test('old terminal runs restore saved summaries or assistant messages and empty failures', async (t) => {
  const { ensureRunFinalOutput, readHistoryRuns } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const archived = { run_id: 'archived', status: 'completed', summary: '\n  Archived Ω\r\n\n' };
  const saved = ensureRunFinalOutput(dir, archived);
  assert.equal(readFileSync(saved, 'utf8'), archived.summary);
  ensureRunFinalOutput(dir, { ...archived, summary: 'stale description' });
  assert.equal(readFileSync(saved, 'utf8'), archived.summary);

  const events = [
    { kind: 'message', text: 'Progress', is_final_message: false },
    { kind: 'command_output', text: 'Tool result' },
    { kind: 'message', text: '  最终答复\n\n', is_final_message: true },
  ];
  writeFileSync(join(dir, 'runs', 'streamed.jsonl'), events.map(event => JSON.stringify(event)).join('\n'));
  const partial = ensureRunFinalOutput(dir, { run_id: 'streamed', status: 'timeout', summary: '' });
  assert.equal(readFileSync(partial, 'utf8'), '  最终答复\n\n');
  const full = 'r'.repeat(4096) + ' restored\n';
  writeFileSync(join(dir, 'history.jsonl'), JSON.stringify({
    run_id: 'restore-long', status: 'completed', summary: full.slice(0, 4096), summary_truncated: true,
  }) + '\n');
  writeFileSync(join(dir, 'runs', 'restore-long.jsonl'), JSON.stringify({ kind: 'message', text: full, is_final_message: true }) + '\n');
  const [recoverable] = readHistoryRuns(dir);
  assert.equal(recoverable.summary, full);
  assert.equal(readFileSync(ensureRunFinalOutput(dir, recoverable), 'utf8'), full);
  const empty = ensureRunFinalOutput(dir, { run_id: 'failed', status: 'error', summary: '' });
  assert.equal(readFileSync(empty).length, 0);
  assert.throws(() => ensureRunFinalOutput(dir, { run_id: 'live', status: 'running', summary: '' }), /finishes/);
  assert.equal(existsSync(join(dir, 'runs', 'live.final.md')), false);
});

test('applyLiveness recovers the duration from a bounded tail or a cached final line', async (t) => {
  const { applyLiveness, readRunEvents } = await import('../dist/core/history.js');
  const dir = fixture(t);
  const start = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
  const finished = new Date(start + 12_345).toISOString();
  const run = { event: 'run.started', run_id: 'interrupted', status: 'running',
    timestamp: new Date(start).toISOString(), finished_at: '', duration_ms: 0, events_file: 'runs/interrupted.jsonl' };
  mkdirSync(join(dir, 'runs'));
  const eventsPath = join(dir, run.events_file);
  writeFileSync(eventsPath, [
    JSON.stringify({ ts: run.timestamp, kind: 'prompt', text: 'x'.repeat(3 * 1024 * 1024) }),
    JSON.stringify({ ts: finished, kind: 'message' }),
    '{"text":"' + 'x'.repeat(70 * 1024),
  ].join('\n'));
  const reads = spyOnFs(t, 'readSync');
  const [result] = applyLiveness([run], dir, 60);
  assert.equal(result.status, 'error');
  assert.equal(result.duration_ms, 12_345);
  assert.equal(result.finished_at, finished);
  const bytes = reads.calls.reduce((sum, call) => sum + call.result, 0);
  assert.ok(bytes > 0 && bytes <= (64 + 256) * 1024, `read ${bytes} bytes`);

  appendFileSync(eventsPath, '","ts":"' + new Date(start + 20_000).toISOString() + '"}');
  readRunEvents(dir, run.run_id);
  const calls = reads.callCount();
  assert.equal(applyLiveness([run], dir, 60)[0].duration_ms, 20_000);
  assert.equal(reads.callCount(), calls);

  writeFileSync(eventsPath, '{"kind":"status"}\n');
  const modified = new Date(start + 8_000);
  utimesSync(eventsPath, modified, modified);
  assert.equal(applyLiveness([run], dir, 60)[0].duration_ms, 8_000);
});

test('engine usage priority overrides routine Antigravity rules symmetrically', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  for (const [backend, other, label] of [['codex', 'dsh', 'Codex'], ['dsh', 'codex', 'DSH']]) {
    const blockZh = compileAgentsRoutingBlock({ ...buildPresetConfig('balanced'), usage_priority: backend });
    assert.match(blockZh, new RegExp(`优先消耗 ${label}`));
    assert.ok(blockZh.includes('`backend="' + backend + '"`'));
    assert.ok(blockZh.includes('`sandbox="read-only"`'));
    assert.ok(blockZh.includes('`backend="' + other + '"`'));
    assert.match(blockZh, /未命中规则归 Antigravity 主控/);

    const blockEn = compileAgentsRoutingBlock({ ...buildPresetConfig('balanced'), usage_priority: backend }, { lang: 'en' });
    assert.match(blockEn, new RegExp(`\\*\\*${label} Priority\\*\\*`));
    assert.ok(blockEn.includes('via `start` with `backend="' + backend + '"`'));
    assert.ok(blockEn.includes('`sandbox="read-only"`'));
    assert.ok(blockEn.includes('explicit `backend="' + other + '"`/gateway/model calls remain honored'));
    assert.match(blockEn, /unmatched tasks stay on Antigravity main assistant/);
  }
});

test('engine priority survives validation and preset changes without a matching rule', async t => {
  const { applyResponsibilityPreset, buildPresetConfig, compileAgentsRoutingBlock, saveResponsibilities,
    validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const base = buildPresetConfig();
  for (const [priority, label] of [['dsh', 'DSH'], ['codex', 'Codex']]) {
    const config = { ...base, usage_priority: priority, rules: base.rules.filter(r => r.backend !== priority) };
    const validated = validateResponsibilityConfig(config, { strict: true });
    assert.equal(validated.usage_priority, priority);
    assert.equal(validateResponsibilityConfig(config).usage_priority, priority);
    const override = `优先消耗 ${label}`;
    assert.ok(compileAgentsRoutingBlock(validated).includes(override));
    assert.ok(!compileAgentsRoutingBlock(validated, { [priority + 'Available']: false }).includes(override));
    saveResponsibilities(dir, dir, config);
    assert.equal(applyResponsibilityPreset(dir, dir, 'balanced').usage_priority, priority);
  }
});

test('DSH priority selects enabled group members with their pinned routes intact', async () => {
  const { buildPresetConfig, resolveEffectiveRules, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'dsh' }, {
    dshGateways: [{ id: 'pinned', models: ['kimi-k3.1-pro', 'minimax-m4'] }],
  });
  const original = structuredClone(config.rules);
  const result = resolveEffectiveRules(config, { codexAvailable: true });
  assert.deepEqual(result.prioritySelected, ['hard-fix-dsh', 'code-review-dsh']);
  assert.deepEqual(result.substituted, []);
  assert.deepEqual(result.rerouted, []);
  assert.deepEqual(result.rules.filter(r => r.enabled && r.exclusive_group),
    original.filter(r => r.backend === 'dsh' && r.exclusive_group));
  assert.deepEqual(config.rules, original);
  assert.doesNotMatch(compileAgentsRoutingBlock(config), /↪ 替补/);
});

test('Codex priority reroutes standalone roles and group winners without a Codex candidate to Auto-Auto', async () => {
  const { buildPresetConfig, resolveEffectiveRules } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  config.rules.find(r => r.id === 'code-review').enabled = false;
  const research = config.rules.find(r => r.id === 'research-dsh');
  Object.assign(research, { gateway_id: 'research', path_globs: ['src/**'], strict_guard: true });
  const original = structuredClone(config.rules);
  const result = resolveEffectiveRules(config, { codexAvailable: true });
  assert.deepEqual(result.rerouted.sort(), ['code-review-dsh', 'research-dsh']);
  for (const id of result.rerouted) {
    assert.deepEqual(result.rules.find(r => r.id === id), {
      ...original.find(r => r.id === id), backend: 'codex', gateway_id: '', model: '', reasoning_effort: '', sandbox: 'read-only',
    });
  }
  assert.deepEqual(resolveEffectiveRules(config, { codexAvailable: true, dshAvailable: false }).rerouted, [research.id]);
  assert.deepEqual(config.rules, original);
});

test('Antigravity dispatch keeps routine work local and describes explicit external handoffs', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const blockZh = compileAgentsRoutingBlock(buildPresetConfig('flagship', { usage_priority: 'antigravity' }));
  assert.match(blockZh, /全力主助手/);
  assert.match(blockZh, /常规任务优先由主控直接处理/);
  assert.match(blockZh, /显式指定引擎、网关或模型时.*start/);
  assert.match(blockZh, /可用引擎：`codex`、`dsh`/);
  assert.match(blockZh, /hard-fix.*code-review.*research-dsh/);
  assert.doesNotMatch(blockZh, /路由铁律|工作流联动|故障边界|\| ID \|/);
  const matrixZh = compileAgentsRoutingBlock(buildPresetConfig('flagship', { usage_priority: 'matrix' }));
  assert.ok(blockZh.length < matrixZh.length * 0.65);

  const blockEn = compileAgentsRoutingBlock(buildPresetConfig('flagship', { usage_priority: 'antigravity' }), { lang: 'en' });
  assert.match(blockEn, /routine work directly in (?:the )?Antigravity main assistant/i);
  assert.match(blockEn, /start.*explicitly specifies an engine, gateway, or model/i);
  assert.match(blockEn, /Available engines: `codex`, `dsh`/);
  assert.doesNotMatch(blockEn, /Routing Rule|Workflow Integration|Failure Boundary|MUST be dispatched|\| ID \|/);
});

test('migration retries when the legacy data arrives after a prior empty check', async (t) => {
  const { migrateFromLegacyAgyCodex } = await import('../dist/core/migration.js');
  const dir = fixture(t);
  const dataDir = join(dir, 'new');
  const legacyDir = join(dir, 'old');
  const opts = { targetDataDir: dataDir, legacyDataDir: legacyDir, pluginRoot: dir, env: {} };
  assert.equal(migrateFromLegacyAgyCodex(opts).migrated, false);
  mkdirSync(legacyDir);
  writeFileSync(join(legacyDir, 'history.jsonl'), '{"run_id":"legacy"}\n');
  assert.equal(migrateFromLegacyAgyCodex(opts).copied_history, true);
  assert.equal(readFileSync(join(dataDir, 'history.jsonl'), 'utf8'), '{"run_id":"legacy"}\n');
  assert.equal(migrateFromLegacyAgyCodex(opts).already_migrated, true);
});

test('exclusive groups are validated in stored rules and custom templates by priority', async () => {
  const { buildPresetConfig, validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig();
  const main = { ...config.rules[0], exclusive_group: 'hard' };
  const first = { ...config.rules[1], id: 'first', exclusive_group: 'hard', priority: 15 };
  const later = { ...first, id: 'later', priority: 30 };
  const rules = [main, later, first];
  const template = { id: 'custom-hard', name: 'Hard', rules };
  for (const input of [{ ...config, rules }, { ...config, rules: [main], custom_templates: [template] }]) {
    const normalized = validateResponsibilityConfig(input);
    assert.deepEqual(validateResponsibilityConfig(input, { strict: true }), normalized);
    const result = normalized.custom_templates?.[0].rules ?? normalized.rules;
    assert.deepEqual(result.map(r => [r.id, r.enabled]), [[main.id, true], ['first', true], ['later', true]]);
    assert.equal(Object.hasOwn(result[0], 'exclusive_group'), false);
  }
  assert.throws(() => validateResponsibilityConfig({ ...config, rules: [main, { ...first, exclusive_group: '../x' }] }), /exclusive_group/);
  for (const value of [undefined, false, null, 0]) {
    assert.equal(validateResponsibilityConfig({ ...config, auto_substitute: value }).auto_substitute, value !== false);
  }
});

test('effective rules substitute the highest priority alternative and preserve stored rules', async () => {
  const { buildPresetConfig, resolveEffectiveRules, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  const hard = config.rules.find(r => r.id === 'hard-fix-dsh');
  config.rules.unshift({ ...hard, id: 'later', priority: 99, path_globs: [...hard.path_globs] });
  config.rules = config.rules.filter(r => r.id !== 'code-review-dsh');
  const original = structuredClone(config.rules);
  const off = { codexAvailable: false };
  const effective = resolveEffectiveRules(config, off);
  assert.deepEqual(effective.substituted, ['hard-fix-dsh']);
  assert.deepEqual(effective.prioritySelected, []);
  assert.deepEqual(effective.rerouted, []);
  assert.deepEqual(effective.rules.find(r => r.id === 'research-dsh'), original.find(r => r.id === 'research-dsh'));
  assert.deepEqual(effective.rules.filter(r => r.enabled).map(r => r.id), ['main-daily', 'hard-fix-dsh', 'research-dsh']);
  assert.deepEqual(config.rules, original);
  const paused = resolveEffectiveRules({ ...config, auto_substitute: false }, off);
  assert.deepEqual(paused.substituted, []);
  assert.deepEqual(paused.rules.filter(r => r.enabled).map(r => r.id), ['main-daily', 'research-dsh']);
  const online = resolveEffectiveRules(config, { codexAvailable: true });
  assert.deepEqual(online.substituted, []);
  assert.deepEqual(online.rules.filter(r => r.enabled).map(r => r.id), ['main-daily', 'hard-fix', 'code-review', 'research-dsh']);
  const block = compileAgentsRoutingBlock(config, off);
  assert.match(block, /> \*\*Codex 暂不可用\*\*（引擎已停用）/);
  assert.match(block, /\| `hard-fix-dsh` .* ↪ 替补 \|/);
  assert.doesNotMatch(block, /优先消耗 Codex|\| `hard-fix` \|/);
  const normal = compileAgentsRoutingBlock(config);
  assert.match(normal, /优先消耗 Codex/);
  assert.doesNotMatch(normal, /\| `hard-fix-dsh`|\| `later`/);
  assert.doesNotMatch(normal, /替补|Codex 暂不可用/);
  assert.equal(compileAgentsRoutingBlock(config, 'legacy-dir'), normal);
});

test('a DSH-first chain promotes available Codex in priority order and skips disabled candidates', async () => {
  const { buildPresetConfig, resolveEffectiveRules, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'dsh' });
  const [, codex, dsh] = config.rules;
  config.rules = [codex, { ...codex, id: 'tied' }, { ...dsh, priority: 10 }, { ...codex, id: 'disabled', priority: 5, enabled: false }];
  const off = { codexAvailable: true, dshAvailable: false };
  const result = resolveEffectiveRules(config, off);
  assert.deepEqual(result.rules.filter(r => r.enabled).map(r => r.id), [codex.id]);
  assert.deepEqual(result.substituted, [codex.id]);
  const block = compileAgentsRoutingBlock(config, off);
  assert.match(block, /DSH 暂不可用/);
  assert.doesNotMatch(block, /优先消耗 DSH/);
});

test('a sole Codex rule still reports its pause when substitution is off', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const config = buildPresetConfig('flagship', { usage_priority: 'codex' });
  config.auto_substitute = false;
  config.rules = [{ ...config.rules[1], exclusive_group: undefined }];
  const block = compileAgentsRoutingBlock(config, { codexAvailable: false });
  assert.match(block, /Codex 暂不可用.*无可用替补的 Codex 规则暂停派发/);
  assert.doesNotMatch(block, /优先消耗 Codex|\| `hard-fix`/);
});

test('auto rules pinned to codex-native depend on Codex availability', async () => {
  const { buildPresetConfig, isRuleEngineAvailable } = await import('../dist/core/responsibilities.js');
  for (const backend of ['auto', '']) {
    const rule = { ...buildPresetConfig().rules[1], backend, gateway_id: 'codex-native' };
    assert.equal(isRuleEngineAvailable(rule, { codexAvailable: false, dshAvailable: true }), false);
    assert.equal(isRuleEngineAvailable(rule, { codexAvailable: true, dshAvailable: false }), true);
  }
});

test('Codex quota pause preserves available DSH and main priority without a fallback rule', async () => {
  const { buildPresetConfig, compileQuotaPolicy } = await import('../dist/core/responsibilities.js');
  const base = buildPresetConfig();
  const config = { ...base, rules: base.rules.slice(0, 2), usage_priority: 'dsh', auto_substitute: false };
  const guard = { resets_at: Date.now() + 60_000 };
  assert.match(compileQuotaPolicy(config, guard, true), /优先消耗 DSH/);
  assert.doesNotMatch(compileQuotaPolicy(config, guard, false), /优先消耗 DSH/);
  assert.match(compileQuotaPolicy({ ...config, usage_priority: 'antigravity' }, guard, false),
    /全力主助手/);
});

test('quota pause stays in the routing rules across saves, presets and startup, then restores the latest rules', async (t) => {
  const { readQuotaGuard, resumeQuotaGuard, syncQuotaGuard, writeQuotaGuard } = await import('../dist/core/quota-guard.js');
  const {
    applyResponsibilityPreset, buildPresetConfig, compileAgentsRoutingBlock, saveResponsibilities,
    isCodexAvailable, syncStoredRoutingPolicy, RESPONSIBILITIES_START_MARKER, RESPONSIBILITIES_END_MARKER,
  } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const rules = join(dir, 'rules', 'AGENTS.md');
  const initial = 'custom header\n' + RESPONSIBILITIES_START_MARKER + '\n\n' + RESPONSIBILITIES_END_MARKER + '\n';
  mkdirSync(join(dir, 'rules'));
  writeFileSync(rules, initial);
  assert.equal(isCodexAvailable(dir), true);
  const guard = syncQuotaGuard(dir, dir, { primary: { used_percent: 100, resets_at: Date.now() + 60_000 } });
  assert.equal(guard.policy_applied, true);
  assert.equal(isCodexAvailable(dir), false);
  const pausedText = readFileSync(rules, 'utf8');
  assert.ok(pausedText.includes('预计 ' + new Date(guard.resets_at).toLocaleString() + ' 重置'));
  assert.match(pausedText, / ↪ 替补/);
  saveResponsibilities(dir, dir, buildPresetConfig('flagship'));
  assert.equal(readFileSync(rules, 'utf8'), pausedText);
  const { quotaRoutingBlock } = await import('../dist/core/quota-state.js');
  const config = buildPresetConfig('flagship');
  for (const inactive of [{ ...config, auto_substitute: false }, { ...config, rules: config.rules.filter(r => !(r.exclusive_group && r.backend === 'dsh')) }]) {
    saveResponsibilities(dir, dir, inactive);
    if (inactive.auto_substitute === false) {
      assert.equal(applyResponsibilityPreset(dir, dir, 'budget').auto_substitute, false);
    }
    const expectedBlock = inactive.auto_substitute === false
      ? quotaRoutingBlock(guard)
      : compileAgentsRoutingBlock(inactive, { codexAvailable: false, quotaGuard: guard });
    assert.ok(readFileSync(rules, 'utf8').includes(expectedBlock.trim()));
  }
  const preset = applyResponsibilityPreset(dir, dir, 'balanced');
  const balancedText = initial.replace('\n\n', '\n\n' + compileAgentsRoutingBlock(preset, { codexAvailable: false, quotaGuard: guard }) + '\n\n');
  assert.equal(readFileSync(rules, 'utf8'), balancedText);
  writeFileSync(rules, initial);
  writeQuotaGuard(dir, { ...guard, policy_applied: false });
  assert.equal(syncStoredRoutingPolicy(dir, dir), true);
  assert.equal(readFileSync(rules, 'utf8'), balancedText);
  assert.equal(readQuotaGuard(dir).policy_applied, true);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ engine_enabled: { dsh: false } }));
  assert.equal(syncStoredRoutingPolicy(dir, dir), true);
  assert.ok(readFileSync(rules, 'utf8').includes(quotaRoutingBlock(guard)));
  assert.equal(resumeQuotaGuard(dir, dir), true);
  assert.ok(readFileSync(rules, 'utf8').includes(compileAgentsRoutingBlock(preset, { dshAvailable: false })));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ engine_enabled: { codex: false } }));
  assert.equal(isCodexAvailable(dir), false);
  assert.equal(syncStoredRoutingPolicy(dir, dir), true);
  assert.ok(readFileSync(rules, 'utf8').includes(compileAgentsRoutingBlock(preset, { codexAvailable: false })));
});

test('custom responsibility templates persist across saves, edits, and preset switches', async (t) => {
  const { applyResponsibilityPreset, buildPresetConfig, loadResponsibilities, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const base = buildPresetConfig('flagship');
  const customTpl = {
    id: 'tpl-daily',
    name: 'Daily Full-Stack',
    usage_priority: base.usage_priority,
    fallback_owner: base.fallback_owner,
    rules: base.rules.map((r) => ({ ...r, path_globs: [...r.path_globs] })),
  };
  const saved = saveResponsibilities(dir, dir, {
    ...base,
    preset: 'custom',
    active_template_id: 'tpl-daily',
    custom_templates: [customTpl],
  });
  assert.equal(saved.active_template_id, 'tpl-daily');
  assert.equal(saved.custom_templates.length, 1);

  const editedRules = [
    ...saved.rules,
    {
      id: 'extra-dsh',
      name: 'Extra DSH task',
      enabled: true,
      priority: 99,
      match_description: 'Extra DSH task',
      path_globs: [],
      owner: 'subagent',
      backend: 'dsh',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: '',
      strict_guard: false,
      notes: '',
    },
  ];
  const synced = saveResponsibilities(dir, dir, { ...saved, rules: editedRules });
  assert.equal(synced.active_template_id, 'tpl-daily');
  assert.equal(synced.custom_templates[0].rules.some((r) => r.id === 'extra-dsh'), true);

  const switched = applyResponsibilityPreset(dir, dir, 'balanced');
  assert.equal(switched.preset, 'balanced');
  assert.equal(switched.active_template_id, undefined);
  assert.equal(switched.custom_templates.length, 1);
  assert.equal(loadResponsibilities(dir).custom_templates[0].rules.some((r) => r.id === 'extra-dsh'), true);
});

test('applying unchanged global rules updates the selected named template', async t => {
  const { applyResponsibilityPreset, loadResponsibilities, saveCustomTemplates, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const global = applyResponsibilityPreset(dir, dir, 'balanced');
  saveCustomTemplates(dir, [{ id: 'team', name: 'Team', rules: global.rules.slice(0, 1) }]);
  saveResponsibilities(dir, dir, { ...global, preset: 'custom', active_template_id: 'team', preserve_templates: true });
  const saved = loadResponsibilities(dir);
  assert.equal(saved.active_template_id, 'team');
  assert.deepEqual(saved.custom_templates[0].rules.map(rule => rule.id), global.rules.map(rule => rule.id));
});

test('auto-substitute toggle preserves the latest stored rules and template edits', async t => {
  const { applyResponsibilityPreset, loadResponsibilities, saveCustomTemplates, setAutoSubstitute } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const latest = applyResponsibilityPreset(dir, dir, 'budget');
  const edited = saveCustomTemplates(dir, [{ id: 'draft', name: 'Draft', rules: latest.rules.slice(0, 1) }]);
  const saved = setAutoSubstitute(dir, dir, false);
  assert.deepEqual(saved, { ...edited, auto_substitute: false, updated_at: saved.updated_at });
  assert.deepEqual(loadResponsibilities(dir), saved);
});

test('global apply preserves template changes made after the client snapshot', async (t) => {
  const { buildPresetConfig, loadResponsibilities, saveCustomTemplates, saveResponsibilities, setAutoSubstitute } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const base = buildPresetConfig('balanced');
  const active = { id: 'active', name: 'Original', rules: base.rules };
  const snapshot = saveResponsibilities(dir, dir, { ...base, custom_templates: [active], active_template_id: active.id });
  const added = { id: 'added', name: 'Added elsewhere', rules: base.rules };
  const concurrent = saveCustomTemplates(dir, [{ ...active, name: 'Renamed elsewhere', rules: added.rules.slice(0, 1), updated_at: '2026-01-01' }, added]);
  const toggled = setAutoSubstitute(dir, dir, false);
  assert.equal(toggled.auto_substitute, false);
  assert.deepEqual(toggled.custom_templates, concurrent.custom_templates);
  const edit = { ...snapshot, preserve_templates: true, usage_priority: 'codex', fallback_owner: 'subagent', rules: buildPresetConfig('flagship').rules };
  const applied = saveResponsibilities(dir, dir, edit);
  assert.deepEqual(applied.custom_templates, [
    { ...concurrent.custom_templates[0], usage_priority: edit.usage_priority, fallback_owner: edit.fallback_owner, rules: edit.rules, updated_at: applied.updated_at },
    concurrent.custom_templates[1],
  ]);

  saveCustomTemplates(dir, [added]);
  saveResponsibilities(dir, dir, edit);
  const saved = loadResponsibilities(dir);
  assert.deepEqual(saved.custom_templates, [concurrent.custom_templates[1]]);
  assert.equal(saved.active_template_id, undefined);
  assert.equal(saved.preset, 'custom');
});

test('global save and preset roll back when the managed routing markers are missing', async (t) => {
  const { applyResponsibilityPreset, buildPresetConfig, saveResponsibilities } = await import('../dist/core/responsibilities.js');
  const dir = fixture(t);
  const path = join(dir, 'responsibilities.json');
  const agents = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(join(dir, 'rules'));
  const unmanaged = '# User rules\n';
  writeFileSync(agents, unmanaged);
  const previous = JSON.stringify(buildPresetConfig('flagship')) + '\r\n';
  const error = { message: 'Failed to sync rules/AGENTS.md: managed responsibilities markers missing or invalid.' };
  for (const original of [null, previous]) {
    if (original !== null) writeFileSync(path, original);
    for (const apply of [
      () => saveResponsibilities(dir, dir, buildPresetConfig('budget')),
      () => applyResponsibilityPreset(dir, dir, 'balanced'),
    ]) {
      assert.throws(apply, error);
      assert.equal(existsSync(path) ? readFileSync(path, 'utf8') : null, original);
      assert.equal(readFileSync(agents, 'utf8'), unmanaged);
    }
  }
});

const minute = 60_000;
const week = 10080 * minute;

function weeklySnapshot(observedAt, resetsAt, usedPercent) {
  return {
    observed_at: observedAt,
    observation: {
      weekly: { window_minutes: 10080, used_percent: usedPercent, resets_at: resetsAt },
      five_hour: null, plan_type: 'prolite', credits: null,
    },
    reset_credits: null,
  };
}

function writeQuotaRollout(home, file, sessionId, samples) {
  const timestamp = new Date(samples[0].time).toISOString();
  const records = [
    { timestamp, type: 'session_meta', payload: { id: sessionId } },
    { timestamp, type: 'turn_context', payload: { model: 'gpt-6.2-astra' } },
    ...samples.map(({ time, resetsAt, usedPercent, inputTokens }) => ({
      timestamp: new Date(time).toISOString(),
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: inputTokens } },
        rate_limits: { secondary: { window_minutes: 10080, used_percent: usedPercent, resets_at: resetsAt / 1000 } },
      },
    })),
  ];
  writeFileSync(join(home, 'sessions', file), records.map(row => JSON.stringify(row)).join('\n') + '\n');
}

async function quotaFixture(t) {
  const { readCodexQuota } = await import('../dist/core/codex-quota.js');
  const dataDir = fixture(t);
  const home = join(dataDir, 'homes', 'codex');
  mkdirSync(join(home, 'sessions'), { recursive: true });
  const prevHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevHome;
  });
  return { dataDir, home, read: (now, liveSnapshot = null) => readCodexQuota(now, { dataDir, liveSnapshot }) };
}

test('codex quota merges host sessions for the same account, isolates different accounts, and resets on switch', async (t) => {
  const { readCodexQuota } = await import('../dist/core/codex-quota.js');
  const prevCodexHome = process.env.CODEX_HOME;
  const prevDisableScan = process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN;
  delete process.env.CODEX_HOME;
  delete process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevDisableScan === undefined) delete process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN;
    else process.env.AGY_HUB_DISABLE_HOST_CODEX_SCAN = prevDisableScan;
  });

  const root = fixture(t);
  const dataDir = join(root, 'data');
  const pluginCodex = join(dataDir, 'homes', 'codex');
  const hostCodex = join(root, 'host-codex');
  mkdirSync(join(pluginCodex, 'sessions'), { recursive: true });
  mkdirSync(join(hostCodex, 'sessions'), { recursive: true });

  writeFileSync(join(pluginCodex, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-shared' } }));
  writeFileSync(join(hostCodex, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-shared' } }));
  const resetsAt = Date.parse('2026-12-09T00:00:00.000Z');
  const pluginSample = { time: Date.parse('2026-12-02T10:00:00Z'), resetsAt, usedPercent: 4, inputTokens: 2_000_000 };
  writeQuotaRollout(pluginCodex, 'p1.jsonl', 'sess-plugin', [pluginSample]);
  writeQuotaRollout(hostCodex, 'h1.jsonl', 'sess-host', [
    { time: Date.parse('2026-12-02T11:00:00Z'), resetsAt, usedPercent: 8, inputTokens: 2_000_000 },
  ]);
  // Duplicate session ID across both dirs must only count once
  writeQuotaRollout(hostCodex, 'dup.jsonl', 'sess-plugin', [pluginSample]);

  const now = Date.parse('2026-12-03T01:00:00.000Z');
  const merged = await readCodexQuota(now, { dataDir, skipLive: true, hostCodexHome: hostCodex });
  assert.equal(merged.cycles.length, 1);
  assert.equal(merged.cycles[0].spend_usd, 32);
  assert.equal(merged.cycles[0].capacity_usd, 400);

  // Switching plugin to a different account clears stale ledger rollouts and excludes host sessions
  writeFileSync(join(pluginCodex, 'auth.json'), JSON.stringify({ tokens: { account_id: 'acct-other' } }));
  const isolated = await readCodexQuota(now, { dataDir, skipLive: true, hostCodexHome: hostCodex });
  assert.equal(isolated.cycles.length, 1);
  assert.equal(isolated.cycles[0].spend_usd, 16);
  assert.equal(isolated.cycles[0].capacity_usd, 400);
});

test('codex quota routes interleaved stale rollouts and live snapshots to the closed week', async (t) => {
  const { home, read } = await quotaFixture(t);
  const midnight = new Date(2026, 11, 3).getTime();
  const oldEnd = midnight - 10 * minute;
  const newEnd = oldEnd + week;
  writeQuotaRollout(home, 'old.jsonl', 'old', [
    { time: oldEnd - minute, resetsAt: oldEnd, usedPercent: 90, inputTokens: 1_000_000 },
    { time: midnight + minute, resetsAt: oldEnd, usedPercent: 94, inputTokens: 3_000_000 },
  ]);
  writeQuotaRollout(home, 'new.jsonl', 'new', [
    { time: midnight, resetsAt: newEnd, usedPercent: 3, inputTokens: 1_000_000 },
  ]);
  const current = weeklySnapshot(midnight + 2 * minute, newEnd, 7);
  current.observation.five_hour = { window_minutes: 300, used_percent: 1, resets_at: midnight + 300 * minute };
  await read(current.observed_at, current);
  const stale = weeklySnapshot(midnight + 3 * minute, oldEnd, 96);
  const q = await read(stale.observed_at, stale);
  assert.deepEqual(q.cycles.map(c => [c.resets_at, c.ended_at, c.reset_reason, c.used_percent, c.spend_usd]), [
    [oldEnd, oldEnd, 'scheduled', 96, 24],
    [newEnd, null, null, 7, 8],
  ]);
  assert.equal(q.overview.today.weekly_percent, 7);
  assert.equal(q.weekly.resets_at, newEnd);
  assert.equal(q.weekly.used_percent, 7);
  assert.equal(q.five_hour.resets_at, current.observation.five_hour.resets_at);
});

test('codex quota ignores a zero dip that rebounds at the same reset within two minutes', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  const end = start + week;
  for (const [offset, resetsAt, used] of [[0, end, 20], [minute, end, 0], [1.5 * minute, start, 90]]) {
    await read(start + offset, weeklySnapshot(start + offset, resetsAt, used));
  }
  const q = await read(start + 2 * minute, weeklySnapshot(start + 2 * minute, end, 21));
  assert.deepEqual(q.cycles.map(c => [c.used_percent, c.reset_reason]), [[21, null]]);
  assert.equal(q.overview.today.weekly_percent, 21);
});

test('codex quota absorbs a rolling zero window when usage is first observed well after activation', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  const activated = start + 30 * minute;
  const observed = activated + 45 * minute;
  await read(start, weeklySnapshot(start, start + week, 0));
  const q = await read(observed, weeklySnapshot(observed, activated + week, 4));
  assert.deepEqual(q.cycles.map(c => [c.start_at, c.resets_at, c.used_percent, c.reset_reason]), [
    [start, activated + week, 4, null],
  ]);
});

test('codex quota preserves spend below three percent and compares against the last valued week', async (t) => {
  const { home, read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  writeQuotaRollout(home, 'valuation.jsonl', 'valuation', [
    { time: start - 2 * week, resetsAt: start - week, usedPercent: 4, inputTokens: 1_000_000 },
    { time: start - week, resetsAt: start, usedPercent: 1, inputTokens: 2_000_000 },
    { time: start, resetsAt: start + week, usedPercent: 2, inputTokens: 5_000_000 },
  ]);
  const early = (await read(start)).weekly;
  assert.deepEqual([early.spend_usd, early.capacity_usd, early.previous_change_pct], [24, null, null]);
  const q = await read(start + minute, weeklySnapshot(start + minute, start + week, 3));
  assert.deepEqual(q.cycles.map(c => [c.spend_usd, c.capacity_usd, c.previous_change_pct]), [
    [8, 200, null], [8, null, null], [24, 800, 300],
  ]);
});

test('codex quota migrates legacy snapshots and clears the ledger when the account changes', async (t) => {
  const { dataDir, home, read } = await quotaFixture(t);
  const start = Date.parse('2026-12-02T10:00:00Z');
  const legacy = weeklySnapshot(start, start + week, 37);
  const path = join(dataDir, 'quota-snapshots.json');
  writeFileSync(path, JSON.stringify([legacy]));
  const auth = join(home, 'auth.json');
  writeFileSync(auth, JSON.stringify({ account_id: 'first' }));
  assert.equal((await read(start)).weekly.used_percent, 37);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 2, account_id: 'first', snapshots: [legacy] });
  writeFileSync(auth, JSON.stringify({ account_id: 'second' }));
  assert.equal((await read(start)).weekly, null);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { version: 2, account_id: 'second', snapshots: [] });
});

test('codex quota keeps weekly resets_at aligned with active cycle despite 1s reset drift', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-03T07:38:03.000Z');
  const end = start + week;
  await read(start, weeklySnapshot(start, end, 0));
  await read(start + 30_000, weeklySnapshot(start + 30_000, end + 1000, 0));
  const q = await read(start + 60_000, weeklySnapshot(start + 60_000, end, 3));
  assert.equal(q.cycles.length, 1);
  assert.equal(q.weekly.start_at, q.cycles.at(-1).start_at);
  assert.equal(q.weekly.resets_at, q.cycles.at(-1).resets_at);
});

test('codex quota hides five_hour when current plan omits it despite historical 5h records', async (t) => {
  const { read } = await quotaFixture(t);
  const start = Date.parse('2026-12-01T10:00:00.000Z');
  const oldSnap = weeklySnapshot(start, start + week, 10);
  oldSnap.observation.five_hour = { window_minutes: 300, used_percent: 100, resets_at: start + 300 * minute };
  await read(start, oldSnap);
  const currentSnap = weeklySnapshot(start + 2 * 24 * 60 * minute, start + week, 25);
  const q = await read(currentSnap.observed_at, currentSnap);
  assert.equal(q.five_hour, null);
  assert.equal(q.weekly.used_percent, 25);
});

test('compileAgentsRoutingBlock avoids duplicate name: name cells and preserves distinct trigger descriptions', async () => {
  const { buildPresetConfig, compileAgentsRoutingBlock } = await import('../dist/core/responsibilities.js');
  const cfg = buildPresetConfig('flagship');
  cfg.rules.push(
    {
      id: 'same-desc',
      name: '非视觉逻辑实现',
      enabled: true,
      priority: 40,
      match_description: '非视觉逻辑实现',
      path_globs: [],
      owner: 'subagent',
      backend: 'codex',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '局部检查',
    },
    {
      id: 'distinct-desc',
      name: '非视觉逻辑',
      enabled: true,
      priority: 50,
      match_description: '所有非界面视觉的功能代码与数据处理',
      path_globs: [],
      owner: 'subagent',
      backend: 'codex',
      gateway_id: '',
      model: '',
      sandbox: 'workspace-write',
      reasoning_effort: 'high',
      strict_guard: false,
      notes: '',
    },
  );
  const compiled = compileAgentsRoutingBlock(cfg);
  assert.ok(compiled.includes('| `same-desc` | 非视觉逻辑实现 (局部检查) |'));
  assert.ok(!compiled.includes('非视觉逻辑实现: 非视觉逻辑实现'));
  assert.ok(compiled.includes('| `distinct-desc` | 非视觉逻辑: 所有非界面视觉的功能代码与数据处理 |'));
  assert.match(compiled, /通过 `start`（必填大写 `PROMPT`、绝对路径 `cd` 与 `responsibility_id`）派发/);
  assert.match(compiled, /立即停止并向用户报告；未经明确同意不得回退主控本地修改/);
});

test('builtin presets share notes within fallback groups, omit legacy model hacks, and support bilingual + baseline compilation', async (t) => {
  const {
    BUILTIN_EXECUTION_BASELINES, buildPresetConfig, compileAgentsRoutingBlock, setExecutionBaseline,
  } = await import('../dist/core/responsibilities.js');
  const flagship = buildPresetConfig('flagship');
  const hard = flagship.rules.filter(r => r.exclusive_group === 'hard');
  const review = flagship.rules.filter(r => r.exclusive_group === 'review');
  assert.equal(hard.length, 2);
  assert.equal(review.length, 2);
  assert.equal(hard[0].notes, hard[1].notes);
  assert.equal(review[0].notes, review[1].notes);
  assert.doesNotMatch(review[0].notes, /minimax-m4|kimi-k3\.1-pro/);
  assert.doesNotMatch(hard[1].notes, /31K/);

  // Legacy stored notes map cleanly to upgraded bilingual wording while custom rules stay intact.
  const legacyCfg = structuredClone(flagship);
  legacyCfg.rules.find(r => r.id === 'code-review').notes =
    '只读审查：只报告 P0/P1 阻断问题、并发安全问题与缺失的关键回归验证；每条须附文件行号、触发条件与影响，不确定的标注待验证；被审代码由 minimax-m4 编写时改派 kimi-k3.1-pro 审查';
  legacyCfg.rules.push({
    id: 'custom-role', name: '我的自定义规则', enabled: true, priority: 90,
    match_description: '自定义触发', path_globs: [], owner: 'subagent', backend: 'dsh',
    gateway_id: '', model: '', sandbox: 'workspace-write', reasoning_effort: 'high', strict_guard: false,
    notes: '保持我的自定义备注',
  });
  const enCompiled = compileAgentsRoutingBlock(legacyCfg, { lang: 'en' });
  assert.doesNotMatch(enCompiled, /minimax-m4/);
  assert.match(enCompiled, /Critical diff review & deep audit/);
  assert.match(enCompiled, /\| `custom-role` \| 我的自定义规则: 自定义触发 \(保持我的自定义备注\) \|/);
  assert.match(enCompiled, new RegExp(BUILTIN_EXECUTION_BASELINES.lean.en.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // Execution baseline variants and delta mode.
  const riskCompiled = compileAgentsRoutingBlock({ ...flagship, execution_baseline: { enabled: true, preset: 'risk_tested' } });
  assert.match(riskCompiled, /Red→Green/);
  const disabledCompiled = compileAgentsRoutingBlock({ ...flagship, execution_baseline: { enabled: false, preset: 'lean' } });
  assert.doesNotMatch(disabledCompiled, /执行基线/);
  const deltaCompiled = compileAgentsRoutingBlock(flagship, { mode: 'delta' });
  assert.match(deltaCompiled, /路由铁律/);
  assert.doesNotMatch(deltaCompiled, /故障边界|工作流联动|执行基线/);

  const dir = fixture(t);
  const rulesPath = join(dir, 'rules', 'AGENTS.md');
  mkdirSync(join(dir, 'rules'));
  writeFileSync(rulesPath, '<!-- agy-hub:responsibilities:start -->\n\n<!-- agy-hub:responsibilities:end -->\n');
  assert.throws(() => setExecutionBaseline(dir, dir, { enabled: true, preset: 'custom', custom_text: '   ' }), /empty/i);
  assert.throws(
    () => setExecutionBaseline(dir, dir, { enabled: true, preset: 'custom', custom_text: 'bad <!-- agy-hub:responsibilities:end -->' }),
    /managed responsibility markers/i,
  );
  const savedCustom = setExecutionBaseline(dir, dir, { enabled: true, preset: 'custom', custom_text: 'Always run targeted checks only.' });
  assert.equal(savedCustom.execution_baseline?.preset, 'custom');
  assert.match(readFileSync(rulesPath, 'utf8'), /Always run targeted checks only\./);
});

test('builtin presets are five-role MECE schemes with dynamic DSH defaults and localized notes', async () => {
  const { buildPresetConfig } = await import('../dist/core/responsibilities.js');
  const pool = {
    codexModels: ['gpt-astra', 'gpt-sol'],
    dshGateways: [
      { id: 'first-provider', default_model: 'first-model', models: ['first-model'] },
      { id: 'preferred-provider', default_model: 'preferred-model', models: ['preferred-model', 'preferred-alt'] },
    ],
    preferredDshGatewayId: 'preferred-provider',
  };
  const expectedIds = {
    flagship: ['main-daily', 'hard-fix', 'hard-fix-dsh', 'code-review', 'code-review-dsh', 'research-dsh'],
    balanced: ['main-orchestrate', 'impl-dsh', 'research-dsh', 'code-review', 'code-review-dsh', 'hard-fix', 'hard-fix-dsh'],
    budget: ['main-lite', 'impl-dsh', 'research-dsh', 'code-review', 'code-review-dsh', 'hard-fix', 'hard-fix-dsh'],
  };
  for (const [preset, ids] of Object.entries(expectedIds)) {
    const config = buildPresetConfig(preset, {}, pool);
    assert.deepEqual(config.rules.map(r => r.id), ids, preset);
    assert.deepEqual(config.rules.filter(r => r.backend === 'dsh').map(r => [r.gateway_id, r.model]),
      config.rules.filter(r => r.backend === 'dsh').map(() => ['preferred-provider', 'preferred-model']));
    for (const removed of ['core-build', 'core-build-kimi', 'longform-dsh', 'docs-dsh']) {
      assert.equal(config.rules.some(r => r.id === removed), false, `${preset} must not restore ${removed}`);
    }
    assert.deepEqual(config.rules.filter(r => r.backend === 'codex').map(r => r.model),
      ids.filter(id => ['hard-fix', 'code-review'].includes(id)).map(id => id === 'hard-fix' ? 'gpt-astra' : 'gpt-sol'));
  }
  assert.equal(buildPresetConfig('flagship').rules.some(r => r.id === 'impl-dsh'), false);
  assert.ok(buildPresetConfig('balanced').rules.some(r => r.id === 'impl-dsh'));
  assert.ok(buildPresetConfig('budget').rules.some(r => r.id === 'impl-dsh'));

  const hardZh = buildPresetConfig('flagship').rules.filter(r => r.exclusive_group === 'hard');
  const reviewZh = buildPresetConfig('flagship').rules.filter(r => r.exclusive_group === 'review');
  assert.equal(hardZh[0].notes, hardZh[1].notes);
  assert.equal(reviewZh[0].notes, reviewZh[1].notes);
  assert.match(hardZh[0].notes, /常规并行实现一律走 impl-dsh/);
  const hardEn = buildPresetConfig('flagship', {}, pool, 'en').rules.filter(r => r.exclusive_group === 'hard');
  assert.match(hardEn[0].notes, /routine parallel implementation belongs to impl-dsh/i);
  assert.notEqual(hardEn[0].name, hardZh[0].name);
  assert.match(hardEn[0].match_description, /NOT routine parallel implementation/);

  // A DSH default gateway without an explicit preference still resolves to the first provider.
  const fallback = buildPresetConfig('flagship', {}, { codexModels: [], dshGateways: [{ id: 'only', models: ['only-model'] }] });
  assert.deepEqual(fallback.rules.filter(r => r.backend === 'dsh').map(r => [r.gateway_id, r.model]),
    ['hard-fix-dsh', 'code-review-dsh', 'research-dsh'].map(() => ['only', 'only-model']));
});

test('presets prefer a configured virtual DeepSeek pool for DSH routes and fallbacks', async t => {
  const { buildPresetConfig, compileAgentsRoutingBlock, resolveEffectiveRules } = await import('../dist/core/responsibilities.js');
  const { collectAvailableModelPool } = await import('../dist/core/model-pool.js');
  const { updateRuntimeConfig } = await import('../dist/core/config.js');
  const dir = fixture(t);
  const gateway = id => ({
    id, name: id.toUpperCase(), protocol: 'openai-completions', base_url: `https://${id}.invalid/v1`,
    auth_type: 'env', secret_ref: `${id.toUpperCase()}_KEY`, enabled: true, order: 0,
    default_model: 'deepseek-v4.1-flash', models: ['deepseek-v4.1-flash'],
  });
  writeFileSync(join(dir, 'gateways.json'), JSON.stringify({ gateways: [gateway('primary'), gateway('backup')] }));
  updateRuntimeConfig({ default_gateway_id: 'pool:deepseek-v4.1-flash' },
    { dataDir: dir, pluginRoot: dir, includeToml: false, env: {} });
  const pool = collectAvailableModelPool(dir);
  assert.equal(pool.preferredDshGatewayId, 'pool:deepseek-v4.1-flash');
  assert.ok(pool.dshGateways.some(g => g.id === 'pool:deepseek-v4.1-flash'));

  const config = buildPresetConfig('flagship', {}, pool);
  const dshRules = config.rules.filter(rule => rule.backend === 'dsh');
  assert.deepEqual(dshRules.map(rule => [rule.id, rule.gateway_id, rule.model]), ['hard-fix-dsh', 'code-review-dsh', 'research-dsh']
    .map(id => [id, 'pool:deepseek-v4.1-flash', 'deepseek-v4.1-flash']));
  const fallback = resolveEffectiveRules(config, { codexAvailable: false, dshAvailable: true });
  assert.deepEqual(fallback.substituted, ['hard-fix-dsh', 'code-review-dsh']);
  assert.deepEqual(fallback.rules.filter(rule => rule.enabled).map(rule => rule.id),
    ['main-daily', 'hard-fix-dsh', 'code-review-dsh', 'research-dsh']);
  const block = compileAgentsRoutingBlock(config, { codexAvailable: false });
  assert.match(block, /\*\*dsh\*\* @ `pool:deepseek-v4\.1-flash`/);
  assert.match(block, /\| `hard-fix-dsh` .* ↪ 替补 \|/);
});

test('preset overrides survive validation, saves and preset application', async t => {
  const { applyResponsibilityPreset, buildBuiltinPresetsMap, buildPresetConfig, loadResponsibilities,
    resolveEffectiveRules, saveResponsibilities, validateResponsibilityConfig } = await import('../dist/core/responsibilities.js');
  const { saveScopeBinding, resolveEffectiveScope } = await import('../dist/core/scopes.js');
  const dir = fixture(t);
  const base = buildPresetConfig('flagship');
  const override = {
    ...base.rules.find(r => r.id === 'main-daily'),
    id: 'custom-main', name: 'Custom main', priority: 5,
    match_description: 'Custom scoped main rule', path_globs: ['scoped/**'],
  };
  const validated = validateResponsibilityConfig({ ...base, preset_overrides: { flagship: [override] } }, { strict: true });
  assert.deepEqual(validated.preset_overrides.flagship.map(r => [r.id, r.priority]), [['custom-main', 5]]);
  const saved = saveResponsibilities(dir, dir, validated);
  assert.deepEqual(saved.preset_overrides.flagship.map(r => r.id), ['custom-main']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'responsibilities.json'), 'utf8')).preset_overrides.flagship[0].id, 'custom-main');
  const built = buildBuiltinPresetsMap(undefined, 'zh', saved.preset_overrides);
  assert.deepEqual(built.flagship.map(r => r.id), ['custom-main']);
  assert.ok(built.balanced.length > 1, 'other presets keep their built-in rules');

  const applied = applyResponsibilityPreset(dir, dir, 'flagship');
  assert.equal(applied.preset, 'flagship');
  assert.deepEqual(applied.rules.map(r => r.id), ['custom-main']);
  assert.deepEqual(applied.preset_overrides.flagship.map(r => r.id), ['custom-main']);
  assert.deepEqual(loadResponsibilities(dir).rules.map(r => r.id), ['custom-main']);

  saveScopeBinding(dir, { scope_type: 'workspace', key: dir, template_id: 'flagship' });
  const scoped = resolveEffectiveScope({ dataDir: dir, cd: dir });
  assert.deepEqual(scoped.responsibilities.rules.map(r => r.id), ['custom-main']);
  assert.deepEqual(resolveEffectiveRules(scoped.responsibilities, { codexAvailable: true }).rules.map(r => r.id), ['custom-main']);
});

test('DSH model effort resolution merges known, probed, and user-configured levels', async t => {
  const { clampDshEffort, resolveDshModelEfforts } = await import('../dist/core/model-efforts.js');
  const dir = fixture(t);
  writeFileSync(join(dir, 'gateway-models-cache.json'), JSON.stringify({
    gw: {
      updated_at: new Date().toISOString(), models: ['probed-model'],
      model_efforts: { 'probed-model': ['MINIMAL', 'high', 'high', 'bogus'], 'probed-only': ['low', 'max'] },
    },
  }));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    dsh_model_efforts: { 'probed-model': ['medium', 'xhigh'], 'configured-only': ['low'], 'deepseek-v4.1-flash': ['max'] },
  }));
  const efforts = resolveDshModelEfforts(dir);
  assert.deepEqual(efforts['probed-model'], ['medium', 'xhigh']);
  assert.deepEqual(efforts['probed-only'], ['low', 'max']);
  assert.deepEqual(efforts['configured-only'], ['low']);
  assert.deepEqual(efforts['deepseek-v4.1-flash'], ['max']);
  assert.ok(efforts['kimi-k3.1-pro'].includes('max'), 'the known table remains available');
  assert.equal(clampDshEffort('probed-model', 'max', efforts), 'xhigh');
  assert.equal(clampDshEffort('probed-model', 'low', efforts), 'medium');
  assert.equal(clampDshEffort('probed-only', 'high', efforts), 'max');
  assert.equal(clampDshEffort('unknown-model', 'ultra', efforts), 'ultra');
});
