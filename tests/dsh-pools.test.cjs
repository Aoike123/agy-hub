const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');

const pools = import('../dist/core/dsh-pools.js');
const quotas = import('../dist/core/dsh-quota.js');
const gateways = import('../dist/core/gateways.js');
const peak = Date.parse('2026-12-07T02:00:00Z'); // Monday
const gatewayList = [
  ['proxy', 'https://proxy.example/api'], ['go', 'https://opencode.ai/zen/go/v1'],
  ['ds', 'https://api.deepseek.com/v1'],
].map(([id, base_url]) => ({
  id, base_url, protocol: 'openai-completions', auth_type: 'env', secret_ref: 'POOL_KEY', enabled: true,
}));
const members = gatewayList.map((g, i) => ({ id: g.id, gateway_id: g.id, model: 'model-' + i, order: i }));
const windowAt = (used, reset = peak + 3600_000) => ({
  status: 'ok', used_percent: used, remaining_percent: 100 - used, resets_at: reset,
});
function write(dir, filename, value) {
  fs.writeFileSync(path.join(dir, filename), JSON.stringify(value));
}
async function fixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-pool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  write(dir, 'gateways.json', { gateways: gatewayList });
  const api = await pools;
  api.saveDshPool(dir, { id: 'main', name: 'Main pool', model_alias: 'shared', members, ...overrides });
  const acquire = (runId, opts = {}) => api.acquireDshPoolMember(dir, 'main', {
    runId, now: peak, env: { POOL_KEY: 'fixture-api-token' }, ...opts,
  });
  const member = (runId, opts) => acquire(runId, opts).member?.id;
  const occupancy = () => api.getDshPoolLiveOccupancy(dir, 'main', peak);
  return { dir, api, acquire, member, occupancy };
}

test('gateway settings validate limits, preserve runtime health and clear invalid auth on key replacement', async t => {
  const { dir } = await fixture(t);
  const { loadGatewaysStore, saveGatewayProfile, reorderGateways, updateGatewayRuntimeHealth, updateGatewayQuota } = await gateways;
  const input = { id: 'custom', base_url: 'https://example.test/v1', protocol: 'openai-completions' };
  for (const patch of [{ order: -1 }, { max_concurrency: 1.5 }, { max_concurrency: '2' }, { enabled: 'false' },
    { quota_url: 'invalid' }, { quota_url: 'file:///quota' }]) {
    assert.throws(() => saveGatewayProfile(dir, { ...input, ...patch }), /invalid/i);
  }
  saveGatewayProfile(dir, { ...input, order: 5, max_concurrency: 2, quota_url: ' https://example.test/credits  ', api_key: 'old-secret' });
  const health = { cooldown_until: peak, cooldown_reason: 'rate limit', auth_invalid_at: 'invalid', auth_invalid_reason: '401' };
  const quota = { provider_kind: 'custom', fetched_at: new Date(peak).toISOString(), summary_text: 'ok' };
  updateGatewayRuntimeHealth(dir, 'custom', health);
  updateGatewayQuota(dir, 'custom', quota);
  const saved = saveGatewayProfile(dir, { ...input, name: 'Edited' }).gateway;
  assert.deepEqual([saved.order, saved.max_concurrency, saved.quota_url], [5, 2, 'https://example.test/credits']);
  assert.deepEqual(saved.last_quota, quota);
  for (const [key, val] of Object.entries(health)) assert.equal(saved[key], val);
  reorderGateways(dir, ['ds', 'custom', 'go', 'proxy']);
  const ordered = loadGatewaysStore(dir).gateways;
  assert.deepEqual(ordered.map(g => [g.id, g.order]), [['ds', 0], ['custom', 1], ['go', 2], ['proxy', 3]]);
  const rotated = saveGatewayProfile(dir, { ...input, api_key: 'fresh-secret', quota_url: '', max_concurrency: 0 }).gateway;
  assert.equal(rotated.auth_invalid_at, undefined);
  assert.equal(rotated.auth_invalid_reason, undefined);
  assert.ok(!rotated.quota_url);
  assert.equal(rotated.max_concurrency, 0);
  assert.equal(rotated.cooldown_until, peak);
  updateGatewayRuntimeHealth(dir, 'custom', { cooldown_until: peak + 60_000, cooldown_reason: 'new quota failure' });
  updateGatewayRuntimeHealth(dir, 'custom', { cooldown_until: null, cooldown_reason: '' }, rotated);
  assert.equal(loadGatewaysStore(dir).gateways.find(g => g.id === 'custom').cooldown_until, peak + 60_000);
});

test('concurrent sparse patches preserve rotated gateway URL and credentials', async t => {
  const { dir } = await fixture(t);
  const { saveGatewayProfile, patchGatewayProfile, loadGatewaysStore, resolveGatewaySecret, resolveGatewayQuotaSecret } = await gateways;
  const input = { id: 'rotating', name: 'Rotating provider', protocol: 'anthropic-messages', base_url: 'https://old.example',
    quota_url: 'https://meter.example/usage', api_key: 'old-secret', models: ['model'] };
  const before = saveGatewayProfile(dir, input).gateway;
  const moduleUrl = pathToFileURL(path.resolve(__dirname, '../dist/core/gateways.js')).href;
  const code = `import { patchGatewayProfile } from ${JSON.stringify(moduleUrl)};
    const patch = JSON.parse(process.argv[2]);
    patchGatewayProfile(process.argv[1], 'rotating', { ...patch, name: undefined });`;
  const quota = { provider_kind: 'custom', fetched_at: new Date(peak).toISOString(), is_available: true };
  assert.deepEqual(patchGatewayProfile(dir, 'rotating', { last_quota: quota }).gateway.last_quota, quota);
  const patches = [{ base_url: 'https://new.example', api_key: 'new-secret' }, { enabled: false, order: 5 },
    { quota_token: 'read-only', set_default: true }];
  await Promise.all(patches.map(patch => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', code, dir, JSON.stringify(patch)])));
  const store = loadGatewaysStore(dir);
  const g = store.gateways.find(g => g.id === 'rotating');
  assert.equal(store.default_gateway_id, g.id);
  assert.deepEqual([g.name, g.protocol, g.base_url, g.models, g.enabled, g.order],
    [input.name, input.protocol, 'https://new.example', input.models, false, 5]);
  assert.notEqual(g.secret_ref, before.secret_ref);
  assert.equal(resolveGatewaySecret(dir, g), 'new-secret');
  assert.equal(resolveGatewayQuotaSecret(dir, g), 'read-only');
  assert.equal(g.last_quota, undefined);
  assert.equal(patchGatewayProfile(dir, g.id, { id: g.id, clear_quota_token: true }).gateway.has_quota_token, false);
  assert.throws(() => patchGatewayProfile(dir, 'missing', { enabled: false }), /unknown/i);
});

test('changing or clearing the quota endpoint unblocks an exhausted explicit pool member', async t => {
  const { dir, api, member } = await fixture(t, { members: [members[0]] });
  const { patchGatewayProfile, saveGatewayProfile, updateGatewayQuota } = await gateways;
  const { refreshAllDshGatewayQuotas } = await quotas;
  patchGatewayProfile(dir, 'proxy', { quota_url: 'https://proxy.example/usage' });
  const exhaust = () => refreshAllDshGatewayQuotas(dir, 'proxy', { env: { POOL_KEY: 'test' },
    fetchFn: async () => Response.json({ total_available: 0 }) });
  for (const [i, change] of [
    () => patchGatewayProfile(dir, 'proxy', { quota_url: 'https://proxy.example/other' }),
    () => saveGatewayProfile(dir, { ...gatewayList[0], quota_url: '' }),
  ].entries()) {
    await exhaust();
    assert.equal(member('blocked-' + i), undefined);
    assert.equal(change().gateway.last_quota, undefined);
    assert.equal(member('recovered-' + i), 'proxy');
    api.releaseDshPoolLease(dir, 'recovered-' + i);
  }
  updateGatewayQuota(dir, 'proxy', { provider_kind: 'generic', fetched_at: new Date().toISOString(), is_available: false });
  assert.equal(patchGatewayProfile(dir, 'proxy', { order: 3 }).gateway.last_quota?.is_available, false);
  assert.equal(patchGatewayProfile(dir, 'proxy', { base_url: 'https://proxy2.example/v1' }).gateway.last_quota, undefined);
});

test('built-in provider and base URL changes clear quota snapshots while sparse toggles preserve them', async t => {
  const { dir, api, member } = await fixture(t, { members: [members[1]] });
  const { patchGatewayProfile, saveGatewayProfile, loadGatewaysStore } = await gateways;
  const { refreshAllDshGatewayQuotas } = await quotas;
  api.saveDshPool(dir, { id: 'another', members: [members[1], members[2]] });
  const gateway = () => loadGatewaysStore(dir).gateways.find(g => g.id === 'go');
  const snapshots = () => api.loadDshPoolsStore(dir).pools.flatMap(p => p.members.filter(m => m.gateway_id === 'go').map(m => m.last_quota));
  for (const [i, change] of [
    () => patchGatewayProfile(dir, 'go', { base_url: gatewayList[2].base_url }),
    () => saveGatewayProfile(dir, { ...gateway(), base_url: 'https://api.deepseek.com/other' }),
  ].entries()) {
    await refreshAllDshGatewayQuotas(dir, 'go', { env: { POOL_KEY: 'test' },
      fetchFn: async () => Response.json({ is_available: false }) });
    const exhausted = gateway().last_quota;
    assert.equal(exhausted.is_available, false);
    for (const enabled of [false, true]) {
      assert.deepEqual(patchGatewayProfile(dir, 'go', { enabled }).gateway.last_quota, exhausted);
      assert.deepEqual(snapshots(), [exhausted, exhausted]);
    }
    assert.equal(member('blocked-' + i), undefined);
    change();
    assert.equal(gateway().last_quota, undefined);
    assert.deepEqual(snapshots(), [undefined, undefined]);
    assert.equal(member('recovered-' + i), 'go');
    api.releaseDshPoolLease(dir, 'recovered-' + i);
  }
});

test('saving a replacement inference key restores only that provider’s explicit members', async t => {
  const { dir, api, member } = await fixture(t, { members: [members[0]] });
  const { patchGatewayProfile, saveGatewayProfile, loadGatewaysStore, updateGatewayRuntimeHealth } = await gateways;
  const input = { ...gatewayList[0], auth_type: 'secret', secret_ref: 'gw:proxy' };
  saveGatewayProfile(dir, { ...input, api_key: 'initial' });
  api.saveDshPool(dir, { id: 'second', members: [members[0], members[1]] });
  api.markDshPoolMemberAuthInvalid(dir, 'second', 'go', 'other provider');
  for (const replace of [() => saveGatewayProfile(dir, { ...input, api_key: 'replacement' }),
    () => patchGatewayProfile(dir, 'proxy', { api_key: 'rotated' })]) {
    const old = loadGatewaysStore(dir).gateways.find(g => g.id === 'proxy');
    for (const id of ['main', 'second']) api.markDshPoolMemberAuthInvalid(dir, id, 'proxy', 'HTTP 401');
    updateGatewayRuntimeHealth(dir, 'proxy', { auth_invalid_at: 'invalid', auth_invalid_reason: 'HTTP 401' });
    patchGatewayProfile(dir, 'proxy', { api_key: ' ', order: 3 });
    assert.equal(member('blocked'), undefined);
    assert.equal(replace().gateway.auth_invalid_at, undefined);
    api.markDshPoolMemberAuthInvalid(dir, 'main', 'proxy', 'late HTTP 401', {
      gateway_id: old.id, model: members[0].model, secret_ref: old.secret_ref,
    });
    const entries = api.loadDshPoolsStore(dir).pools.flatMap(p => p.members);
    assert.ok(entries.filter(m => m.gateway_id === 'proxy').every(m => !m.auth_invalid_at && !m.auth_invalid_reason));
    assert.equal(entries.find(m => m.gateway_id === 'go').auth_invalid_reason, 'other provider');
    assert.equal(member('recovered'), 'proxy');
    api.releaseDshPoolLease(dir, 'recovered');
  }
});

test('unified catalog resolves merged, pinned and explicit models and persists inherited round-robin rotation', async t => {
  const { dir, api } = await fixture(t);
  const { resolveRoute, listAvailableEngineModels } = await gateways;
  const [proxy, go, ds] = gatewayList;
  write(dir, 'gateways.json', { gateways: [
    { ...proxy, order: 5, models: ['merged', 'vendor/model', 'shared', 'main'] },
    { ...go, order: 1, default_model: 'merged', models: ['merged', 'vendor/model', 'shared', 'main'] },
    { ...ds, models: ['solo'] },
    { ...ds, id: 'disabled', enabled: false, models: ['solo', 'merged'] },
  ] });
  api.setDshGlobalStrategy(dir, 'round_robin');
  const catalog = api.listUnifiedDshModels(dir);
  assert.deepEqual(catalog.map(m => m.model_alias).sort(), ['merged', 'shared', 'solo', 'vendor/model']);
  assert.equal(catalog[0].is_explicit, true);
  const merged = catalog.find(m => m.model_alias === 'merged');
  assert.deepEqual([merged.id, merged.gateway_id, merged.is_explicit, merged.strategy, merged.effective_strategy],
    ['merged', 'pool:merged', false, 'inherit', 'round_robin']);
  assert.deepEqual(merged.members.map(m => m.gateway_id), ['go', 'proxy']);
  assert.equal(catalog.find(m => m.model_alias === 'solo').gateway_id, 'ds');
  const route = opts => resolveRoute({ dataDir: dir, config: {}, ...opts });
  for (const opts of [{ requestedModel: 'merged' }, { requestedGatewayId: 'pool:merged' }, { responsibility: { gateway_id: 'pool:merged' } }]) {
    assert.equal(route(opts).dshPool.id, merged.id);
  }
  const unsafe = catalog.find(m => m.model_alias === 'vendor/model');
  assert.equal(route({ requestedGatewayId: unsafe.gateway_id }).dshPool.model_alias, 'vendor/model');
  assert.equal(route({ requestedModel: 'merged', requestedGatewayId: 'proxy' }).dshPool, undefined);
  assert.equal(route({ requestedModel: 'shared' }).dshPool.id, 'main');
  const slots = listAvailableEngineModels(dir, {}).filter(s => s.model === 'merged');
  assert.equal(slots.length, 1);
  assert.deepEqual([slots[0].gateway_id, slots[0].pool_strategy, slots[0].pool_member_count], ['pool:merged', 'round_robin', 2]);
  for (const [i, provider] of ['go', 'proxy', 'go'].entries()) {
    const runId = 'rotation-' + i;
    assert.equal(api.acquireDshPoolMember(dir, merged.id, { runId, env: { POOL_KEY: 'test' } }).gateway.id, provider);
    api.releaseDshPoolLease(dir, runId);
  }
  assert.deepEqual(api.loadDshPoolsStore(dir).pools.map(p => p.id), ['main']);
  api.setDshPoolStrategy(dir, 'main', 'least_busy');
  assert.equal(api.listUnifiedDshModels(dir)[0].effective_strategy, 'least_busy');
  assert.equal(api.isDeepSeekPeakWindow(peak), true);
});

test('discovery cache cannot expose models or restrict an explicitly configured pool member', async t => {
  const { dir, api, member } = await fixture(t);
  const { exposedGatewayModels, listAvailableEngineModels } = await gateways;
  const discovered = Array.from({ length: 25 }, (_, i) => 'discovered-' + i);
  const cache = { proxy: { models: discovered } };
  write(dir, 'gateway-models-cache.json', cache);
  for (const [models, default_model, exposed] of [
    [[' discovered-1 ', '', 'discovered-1'], 'discovered-2', ['discovered-1', 'discovered-2']],
    [[], ' discovered-2 ', ['discovered-2']],
    [[], '', []],
  ]) {
    const gateway = { ...gatewayList[0], models, default_model };
    write(dir, 'gateways.json', { gateways: [gateway] });
    assert.deepEqual(exposedGatewayModels(gateway, cache), exposed);
    const catalog = ['shared', ...exposed];
    assert.deepEqual(api.listUnifiedDshModels(dir).map(m => m.model_alias), catalog);
    assert.deepEqual(listAvailableEngineModels(dir, {}).map(s => s.model), catalog);
  }
  assert.equal(member('explicit-member'), 'proxy');
});

test('provider occupancy and health apply across distinct models, explicit pools, auto pools and pins', async t => {
  const { dir, api } = await fixture(t);
  const { updateGatewayRuntimeHealth, updateGatewayQuota } = await gateways;
  const [proxy, go] = gatewayList;
  write(dir, 'gateways.json', { gateways: [
    { ...proxy, max_concurrency: 1, models: ['one', 'two'] }, { ...go, max_concurrency: 1, models: ['two'] },
  ] });
  api.saveDshPool(dir, { id: 'main', members: [{ ...members[0], id: 'alias', model: 'one' }] });
  const select = (pool, runId) => api.acquireDshPoolMember(dir, pool, { runId, env: { POOL_KEY: 'fixture' } });
  assert.equal(select('main', 'explicit').gateway.id, 'proxy');
  assert.equal(select('two', 'auto').gateway.id, 'go');
  assert.deepEqual(api.getDshGatewayLiveOccupancy(dir), { proxy: 1, go: 1 });
  api.releaseDshPoolLease(dir, 'explicit');
  api.releaseDshPoolLease(dir, 'auto');
  api.acquireDirectDshLease(dir, 'pin', 'proxy', 'one');
  assert.equal(select('two', 'auto2').gateway.id, 'go');
  api.releaseDshPoolLease(dir, 'pin');
  api.releaseDshPoolLease(dir, 'auto2');
  updateGatewayRuntimeHealth(dir, 'proxy', { auth_invalid_at: 'invalid' });
  assert.equal(select('two', 'healthy').gateway.id, 'go');
  updateGatewayQuota(dir, 'go', { provider_kind: 'custom', fetched_at: new Date().toISOString(), windows: [
    { label: 'quota', used_percent: 100, remaining_percent: 0 },
  ] });
  assert.equal(select('two', 'unavailable').member, null);
  api.releaseDshPoolLease(dir, 'healthy');
  assert.deepEqual(api.getDshGatewayLiveOccupancy(dir), {});
});

test('pool and member writes reject non-boolean enabled flags without changing stored state', async t => {
  const { dir, api } = await fixture(t);
  const original = api.loadDshPoolsStore(dir);
  for (const enabled of ['false', 'true', 0, 1, null]) {
    assert.throws(() => api.saveDshPool(dir, { id: 'main', enabled }), { message: 'Invalid enabled flag for DSH pool: main' });
    assert.throws(() => api.saveDshPool(dir, { id: 'main', members: [{ ...members[0], enabled }] }),
      { message: 'Invalid enabled flag for DSH pool member: proxy' });
    assert.throws(() => api.updateDshPoolMember(dir, 'main', 'proxy', { enabled }),
      { message: 'Invalid enabled flag for DSH pool member: proxy' });
  }
  assert.deepEqual(api.loadDshPoolsStore(dir), original);
  original.pools[0].enabled = original.pools[0].members[0].enabled = 'false';
  write(dir, 'dsh-pools.json', original);
  const saved = api.saveDshPool(dir, { id: 'main', members: [members[0]] });
  assert.equal(saved.enabled, false);
  assert.equal(saved.members[0].enabled, false);
});

test('sequential respects order and under-cap capacity, then overflows to the least loaded', async t => {
  const { dir, api, member, occupancy } = await fixture(t, { members: members.slice(0, 2).map(m => ({ ...m, max_concurrency: 1 })) });
  api.reorderDshPoolMembers(dir, 'main', ['go']);
  assert.deepEqual(['a', 'b', 'c', 'd'].map(id => member(id)), ['go', 'proxy', 'go', 'proxy']);
  assert.equal(member('b'), 'proxy');
  assert.deepEqual(occupancy(), { go: 2, proxy: 2 });
  api.releaseDshPoolLease(dir, 'c');
  assert.equal(member('e'), 'go');
});

test('least_busy compares load ratios, then occupancy and order', async t => {
  const { member } = await fixture(t, { strategy: 'least_busy', members: [
    { ...members[0], max_concurrency: 2 }, { ...members[1], max_concurrency: 4 },
  ] });
  assert.deepEqual(['a', 'b', 'c', 'd'].map(id => member(id)), ['proxy', 'go', 'go', 'proxy']);
});

test('parallel processes rotate round_robin and publish one lease per run', async t => {
  const { dir, api, occupancy } = await fixture(t, { strategy: 'round_robin' });
  const moduleUrl = pathToFileURL(path.resolve(__dirname, '../dist/core/dsh-pools.js')).href;
  const code = `import { acquireDshPoolMember } from ${JSON.stringify(moduleUrl)};
    acquireDshPoolMember(process.argv[1], 'main', { runId: process.argv[2], pid: Number(process.argv[3]), now: ${peak} });`;
  await Promise.all(Array.from({ length: 6 }, (_, i) =>
    promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, dir, 'run-' + i, String(process.pid)],
      { env: { ...process.env, POOL_KEY: 'fixture-api-token' } })));
  assert.deepEqual(occupancy(), { proxy: 2, go: 2, ds: 2 });
  assert.equal(api.loadDshPoolsStore(dir).pools[0].rr_cursor, 0);
});

test('most_remaining considers the tightest window, balance availability, expiry and exclusions', async t => {
  const { dir, api, member } = await fixture(t, { strategy: 'most_remaining' });
  const quota = (id, summary) => api.updateDshPoolMemberQuota(dir, 'main', id, { fetched_at: new Date(peak).toISOString(), ...summary });
  quota('go', { provider_kind: 'opencode-go', rolling: windowAt(1), weekly: windowAt(8), monthly: windowAt(45) });
  quota('ds', { provider_kind: 'deepseek-official', is_available: true });
  assert.equal(member('one'), 'ds');
  quota('ds', { provider_kind: 'deepseek-official', is_available: false });
  assert.equal(member('two'), 'proxy');
  quota('go', { provider_kind: 'opencode-go', rolling: windowAt(2) });
  assert.equal(member('three'), 'go');
  quota('go', { provider_kind: 'opencode-go', weekly: windowAt(100) });
  assert.equal(member('four', { excludeMemberIds: ['proxy'] }), undefined);
  assert.equal(member('five', { excludeMemberIds: ['proxy'], now: peak + 3600_000 }), 'go');
});

test('off_peak changes provider priority at UTC weekday boundaries', async t => {
  const { api, member } = await fixture(t, { strategy: 'off_peak' });
  for (const [time, expected] of [
    ['00:59', false], ['01:00', true], ['03:59', true], ['04:00', false],
    ['05:59', false], ['06:00', true], ['09:59', true], ['10:00', false],
  ]) {
    const now = Date.parse('2026-12-07T' + time + ':00Z');
    assert.equal(api.isOpenCodeGoPeakWindow(now), expected);
    assert.equal(member('run-' + time.replace(':', '-'), { now }), expected ? 'proxy' : 'go');
  }
  assert.equal(member('weekend', { now: Date.parse('2026-12-06T02:00Z') }), 'go');
});

test('peak 2x detection covers OpenCode Go, DeepSeek, WorkBuddy and DeepSeek-model gateways', async () => {
  const { isGatewayInPeak2x } = await pools;
  const base = { name: 'Gateway', base_url: 'https://generic.example/v1', models: [], default_model: 'model' };
  const cases = [
    ['opencode-go', { base_url: 'https://opencode.ai/inference/go/v1' }],
    ['deepseek-official URL', { base_url: 'https://api.deepseek.com/v1' }],
    ['WorkBuddy name', { name: 'WorkBuddy API' }],
    ['WorkBuddy URL', { base_url: 'https://api.workbuddy.example/v1' }],
    ['DeepSeek default model', { default_model: 'deepseek-v4.1-flash' }],
    ['DeepSeek exposed model', { models: ['gpt-5', 'deepseek-chat'], default_model: 'gpt-5' }],
  ];
  for (const [label, patch] of cases) {
    assert.equal(isGatewayInPeak2x({ ...base, ...patch }, peak), true, label);
    assert.equal(isGatewayInPeak2x({ ...base, ...patch }, peak + 3 * 3600_000), false, label + ' off peak');
  }
  assert.equal(isGatewayInPeak2x({ ...base, base_url: 'https://generic.example/v1' }, peak), false);
  assert.equal(isGatewayInPeak2x({
    ...base, base_url: 'https://opencode.ai/inference/go/v1', peak_2x_window: 'none',
    last_quota: { is_peak_2x: true, fetched_at: new Date(peak).toISOString() },
  }, peak), false, 'peak_2x_window=none forces the badge off');
  assert.equal(isGatewayInPeak2x({
    ...base, base_url: 'https://generic.example/v1', peak_2x_window: 'deepseek',
    last_quota: { is_peak_2x: false, fetched_at: new Date(peak).toISOString() },
  }, peak), true, 'an explicit deepseek window follows the local clock');
  assert.equal(isGatewayInPeak2x({
    ...base, base_url: 'https://generic.example/v1',
    last_quota: { is_peak_2x: true, fetched_at: new Date(peak - 10 * 60_000).toISOString() },
  }, peak), true, 'a fresh quota snapshot is authoritative');
  assert.equal(isGatewayInPeak2x({
    ...base, base_url: 'https://generic.example/v1',
    last_quota: { is_peak_2x: true, fetched_at: new Date(peak - 31 * 60_000).toISOString() },
  }, peak), false, 'a stale quota snapshot is ignored');
  assert.equal(isGatewayInPeak2x({
    ...base, base_url: 'https://opencode.ai/inference/go/v1',
    last_quota: { is_peak_2x: false, fetched_at: new Date(peak - 60_000).toISOString() },
  }, peak), false, 'a fresh explicit snapshot can suppress the provider fallback');
});

test('sticky affinity survives soft caps, and reports exhaustion for unavailable or reconfigured members', async t => {
  const { dir, api, acquire } = await fixture(t, { members: members.map(m => ({ ...m, max_concurrency: 1 })) });
  api.bindSessionToDshPoolMember(dir, 'main', 'session', 'go');
  const pick = id => acquire(id, { sessionId: 'session' });
  assert.equal(pick('a').member.id, 'go');
  assert.equal(pick('b').sticky, true);
  api.markDshPoolMemberCooldown(dir, 'main', 'go', peak + 1000, 'rate limit');
  assert.equal(pick('c').stickyExhausted, true);
  api.markDshPoolMemberAuthInvalid(dir, 'main', 'proxy', 'unauthorized');
  assert.equal(pick('d').member.id, 'ds');
  write(dir, 'gateways.json', { gateways: gatewayList.map(g => ({ ...g, enabled: g.id !== 'ds' })) });
  assert.equal(pick('e').member, null);
  api.updateDshPoolMember(dir, 'main', 'go', { model: 'replacement' });
  const replacement = pick('f');
  assert.equal(replacement.member.model, 'replacement');
  assert.equal(replacement.stickyExhausted, true);
});

test('lease reaping drops dead PIDs, orphaned six-hour leases and duplicate run IDs', async t => {
  const { dir, api, member, occupancy } = await fixture(t, { strategy: 'sequential' });
  const lease = { pool_id: 'main', member_id: 'proxy', gateway_id: 'proxy', model: 'model-0',
    pid: process.pid, acquired_at: new Date(peak - 6 * 3600_000 - 1).toISOString() };
  const child = await promisify(execFile)(process.execPath, ['-p', 'process.pid']);
  const records = ['orphan', 'active', 'pending', 'active', 'dead'].map(run_id => ({ ...lease, run_id }));
  records.at(-1).pid = Number(child.stdout);
  for (const marker of ['active', 'pending']) {
    fs.mkdirSync(path.join(dir, marker));
    write(path.join(dir, marker), marker + '.json', {});
  }
  write(dir, 'dsh-pool-leases.json', { leases: records });
  assert.equal(member('new'), 'proxy');
  assert.deepEqual(occupancy(), { proxy: 3 });
  api.releaseDshPoolLease(dir, 'new');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'dsh-pool-leases.json'))).leases.map(l => l.run_id), ['active', 'pending']);
});

test('quota fetchers map windows and balances, redact errors and refresh shared gateways once', async t => {
  const { dir, api } = await fixture(t);
  const { detectGatewayQuotaKind, fetchDshGatewayQuota, refreshDshPoolQuotas } = await quotas;
  const [generic, go, ds] = gatewayList;
  const now = peak, secret = 'synthetic-quota-token';
  const env = { POOL_KEY: secret };
  const calls = [];
  const balance = { currency: 'CNY', total_balance: '12.00', granted_balance: '3.00', topped_up_balance: '9.00' };
  const resetsAt = new Date(now + 3600_000).toISOString();
  const opts = { now, env, fetchFn: async (url, init) => {
    calls.push(url);
    assert.equal(init.headers.Authorization, 'Bearer ' + secret);
    assert.equal(init.method, 'GET');
    if (url.startsWith('https://proxy.example/')) return new Response(null, { status: 404 });
    if (url === 'https://api.deepseek.com/user/balance') return Response.json({ is_available: true, balance_infos: [balance] });
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage');
    return Response.json({ rolling: { status: 'ok', percent: 25, resetsAt }, weekly: { status: 'limited', percent: 101, resetsAt }, monthly: null });
  } };
  assert.equal(detectGatewayQuotaKind({ base_url: 'https://opencode.ai/inference/go' }), 'opencode-go');
  assert.equal(detectGatewayQuotaKind({ base_url: 'https://opencode.ai.example/zen/go' }), 'generic');
  const custom = { ...generic, deepseek_official: true };
  assert.equal(detectGatewayQuotaKind(custom), 'generic');
  assert.deepEqual(await fetchDshGatewayQuota(dir, custom, opts),
    { provider_kind: 'generic', fetched_at: new Date(now).toISOString() });
  assert.deepEqual(calls, ['https://proxy.example/api/usage/token/', 'https://proxy.example/api/credits']);
  calls.length = 0;
  const usage = await fetchDshGatewayQuota(dir, go, opts);
  assert.deepEqual(usage.rolling, windowAt(25));
  assert.equal(usage.weekly.remaining_percent, 0);
  assert.equal(usage.monthly, null);
  assert.equal(usage.is_peak_2x, true);
  const deepseekBalance = await fetchDshGatewayQuota(dir, ds, opts);
  assert.deepEqual(deepseekBalance.balances, [balance]);
  assert.equal(deepseekBalance.is_peak_2x, true);
  assert.deepEqual(await fetchDshGatewayQuota(dir, generic, opts), { provider_kind: 'generic', fetched_at: new Date(now).toISOString() });
  for (const fetchFn of [async () => { throw Error('failed ' + secret); }, async () => new Response(secret, { status: 403 })]) {
    const failure = await fetchDshGatewayQuota(dir, go, { ...opts, fetchFn });
    assert.ok(failure.error);
    assert.ok(!failure.error.includes(secret));
  }
  calls.length = 0;
  api.saveDshPool(dir, { id: 'secondary', members: [members[1]] });
  await refreshDshPoolQuotas(dir, undefined, opts);
  assert.equal(calls.filter(url => url.includes('opencode.ai')).length, 1);
  assert.equal(calls.filter(url => url.includes('deepseek.com')).length, 1);
  for (const pool of api.loadDshPoolsStore(dir).pools) {
    assert.deepEqual(pool.members.find(m => m.id === 'go').last_quota, usage);
  }
});

test('quota fetch errors preserve TLS codes and redact cause messages before truncation', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota } = await quotas;
  const secret = 'diagnostic-test-secret';
  const masked = (await gateways).maskSecretValue(secret);
  const code = 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR';
  for (const [cause, expected] of [
    [{ code }, 'fetch failed (' + code + ')'],
    [new Error('TLS ' + secret + ' ' + 'x'.repeat(400)), ('fetch failed (TLS ' + masked + ' ' + 'x'.repeat(400) + ')').slice(0, 400)],
  ]) {
    const result = await fetchDshGatewayQuota(dir, gatewayList[1], {
      env: { POOL_KEY: secret }, fetchFn: async () => { throw new TypeError('fetch failed', { cause }); },
    });
    assert.equal(result.error, expected);
  }
});

test('quota refresh uses the configured Go origin, unwraps usage and redacts all stored provider strings', async t => {
  const { dir, api } = await fixture(t);
  const { fetchDshGatewayQuota, refreshDshPoolQuotas } = await quotas;
  const [generic, go, ds] = gatewayList;
  const custom = { ...go, base_url: 'https://opencode.ai:9443/zen/go/v1' };
  write(dir, 'gateways.json', { gateways: [generic, custom, ds] });
  const secret = 'synthetic-provider-echo';
  const masked = (await gateways).maskSecretValue(secret);
  const resetsAt = new Date(peak + 3600_000).toISOString();
  const window = percent => ({ percent, resetsAt, status: 'usage ' + secret });
  const usage = { rolling: window(12), weekly: window(37), monthly: window(81), isPeak2x: false };
  const balances = { currency: secret, total_balance: secret, granted_balance: secret, topped_up_balance: secret };
  const opts = { env: { POOL_KEY: secret }, now: peak, fetchFn: async url => {
    if (url === 'https://api.deepseek.com/user/balance') return Response.json({ is_available: true, balance_infos: [balances] });
    assert.equal(url, 'https://opencode.ai:9443/inference/go/v1/usage');
    return Response.json({ usage });
  } };
  const result = await fetchDshGatewayQuota(dir, custom, opts);
  assert.equal(result.is_peak_2x, false);
  for (const [key, used] of [['rolling', 12], ['weekly', 37], ['monthly', 81]]) {
    assert.deepEqual(result[key], { ...windowAt(used), status: 'usage ' + masked });
  }
  const topLevel = await fetchDshGatewayQuota(dir, custom, { ...opts, fetchFn: async () => Response.json({ usage, is_peak_2x: true }) });
  assert.equal(topLevel.is_peak_2x, true);
  const balance = await fetchDshGatewayQuota(dir, ds, opts);
  assert.deepEqual(balance.balances, [{ currency: masked, total_balance: masked, granted_balance: masked, topped_up_balance: masked }]);
  await refreshDshPoolQuotas(dir, 'main', opts);
  const stored = api.loadDshPoolsStore(dir).pools[0];
  assert.deepEqual(stored.members.find(m => m.id === 'go').last_quota, result);
  assert.deepEqual(stored.members.find(m => m.id === 'ds').last_quota, balance);
  assert.ok(!JSON.stringify(stored).includes(secret));
});

async function fetchQuotaPayload(dir, endpoint, payload) {
  const { fetchDshGatewayQuota } = await quotas;
  const quota_url = 'https://meter.example' + endpoint;
  const urls = [];
  const result = await fetchDshGatewayQuota(dir, { ...gatewayList[0], quota_url }, {
    env: { POOL_KEY: 'inference-test-key' }, fetchFn: async (url, init) => {
      urls.push(url);
      assert.equal(init.method, 'GET');
      return Response.json(payload);
    },
  });
  assert.deepEqual(urls, [quota_url]);
  assert.equal(result.error, undefined);
  return result;
}

test('WorkBuddy key usage reports finite limits and exhaustion without fetching pool credits', async t => {
  const { dir } = await fixture(t);
  const fetchUsage = payload => fetchQuotaPayload(dir, '/v1/usage', payload);
  const meters = {
    object: 'key.usage',
    credits: { used: 15, limit: 20, remaining: 5 }, tokens: { limit: 100, remaining: 25 },
    daily_tokens: { limit: 100, used: 150, remaining: 0 },
  };
  const limited = await fetchUsage(meters);
  assert.equal(limited.is_available, false);
  assert.deepEqual(limited.windows.map(w => [w.label, w.used_percent, w.remaining_percent]),
    [['Credits', 75, 25], ['Tokens', 75, 25], ['Daily', 150, 0]]);
  assert.deepEqual(limited.balances, [{ currency: 'Credits', total_balance: '5', granted_balance: '', topped_up_balance: '' }]);
});

test('WorkBuddy unlimited key usage keeps counters and supplements them with same-origin pool credits', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota } = await quotas;
  const origin = 'http://127.0.0.1:7864';
  const gateway = { ...gatewayList[0], quota_url: origin + '/v1/usage' };
  const getUsage = async (creditResponse, key = {}) => {
    const calls = [];
    const result = await fetchDshGatewayQuota(dir, gateway, {
      env: { POOL_KEY: 'fixture-key' }, fetchFn: async (url, init) => {
        calls.push({ url, init });
        if (calls.length > 1) return creditResponse();
        return Response.json({ data: { usage: { object: 'key.usage', key,
          credits: { used: 12, limit: null, remaining: null }, tokens: { used: 1500, limit: 0 }, daily_tokens: { used: 1000 },
        } } });
      },
    });
    assert.deepEqual(calls.map(c => c.url), [gateway.quota_url, origin + '/v1/credits']);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer fixture-key');
    assert.equal(calls[1].init.headers, calls[0].init.headers);
    for (const { init } of calls) {
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
    }
    assert.equal(result.error, undefined);
    assert.equal(result.windows, undefined);
    assert.equal(result.summary_text, 'Credits 12 · Tokens 1.5K tok · Daily 1K tok');
    return result;
  };
  const credits = remaining => Response.json({ code: true, data: { object: 'credits', scope: 'cn',
    total_credits: 5043, total_available: remaining, total_used: 5043 - remaining } });
  const result = await getUsage(() => credits(5043));
  assert.equal(result.is_available, true);
  assert.deepEqual(result.balances, [{ currency: 'Credits', total_balance: '5043', granted_balance: '', topped_up_balance: '' }]);
  assert.equal((await getUsage(() => credits(0))).is_available, false);
  for (const key of [{ enabled: false }, { expired: true }]) {
    assert.equal((await getUsage(() => credits(5043), key)).is_available, false);
  }
  for (const response of [() => new Response(null, { status: 404 }), () => new Response('invalid JSON'),
    () => Response.json({}), () => { throw new Error('connection closed'); }]) {
    const fallback = await getUsage(response);
    assert.equal(fallback.is_available, true);
    assert.equal(fallback.balances, undefined);
  }
});

test('WorkBuddy scoped pool balances show Credits and only show progress for consumed quotas', async t => {
  const { dir } = await fixture(t);
  for (const [endpoint, fields] of [
    ['/v1/credits', { object: 'credits', total_credits: 5043 }],
    ['/api/usage/token/', { object: 'token_usage', unlimited_quota: false, total_granted: 5043 }],
  ]) {
    const fetchUsage = (used, remaining) => fetchQuotaPayload(dir, endpoint, { code: true,
      data: { ...fields, scope: 'cn', total_used: used, total_available: remaining } });
    for (const used of [0, undefined]) {
      const full = await fetchUsage(used, 5043);
      assert.deepEqual(full.balances, [{ currency: 'Credits', total_balance: '5043', granted_balance: '', topped_up_balance: '' }]);
      assert.equal(full.is_available, true);
      assert.equal(full.windows, undefined);
    }
    const limited = await fetchUsage(1000, 4043);
    assert.equal(limited.windows[0].used_percent, 100 * 1000 / 5043);
    assert.equal(limited.windows[0].remaining_percent, 100 * 4043 / 5043);
  }
});

test('new-api token usage maps finite, exhausted and unlimited quotas', async t => {
  const { dir } = await fixture(t);
  const fetchUsage = data => fetchQuotaPayload(dir, '/api/usage/token/', { data });
  const result = await fetchUsage({ object: 'token_usage', total_granted: '200', total_available: 150,
    currency: 'inference-test-key', expires_at: peak / 1000 });
  assert.equal(result.is_available, true);
  assert.deepEqual(result.windows, [{ label: 'Quota', used_percent: 25, remaining_percent: 75, resets_at: peak }]);
  assert.equal(result.balances[0].total_balance, '150');
  assert.equal(result.balances[0].currency, 'infe****-key');
  const exhausted = await fetchUsage({ total_granted: 20, total_used: 30, expired_time: new Date(peak).toISOString() });
  assert.equal(exhausted.is_available, false);
  assert.equal(exhausted.balances[0].total_balance, '0');
  assert.equal(exhausted.windows[0].resets_at, peak);
  const unlimited = await fetchUsage({ unlimited_quota: true, total_used: 32, total_available: 0 });
  assert.equal(unlimited.is_available, true);
  assert.match(unlimited.summary_text, /Unlimited.*32/);
  assert.equal(unlimited.windows, undefined);
});

test('WorkBuddy credit snapshots aggregate active accounts in arrays and record maps', async t => {
  const { dir } = await fixture(t);
  const accounts = { first: { credits: '30', used_credits: '10', total_credits: '40' },
    second: { remaining_credits: 0, used: 20, limit: 20 }, disabled: { enabled: false, balance: 99 },
    removed: { deleted: true, credits: 99 }, inactive: { status: 'disabled', remaining: 99 } };
  const list = Object.values(accounts);
  for (const payload of [list, accounts, { accounts: list }, { snapshots: accounts }, { items: list }]) {
    const result = await fetchQuotaPayload(dir, '/api/accounts/credits-snapshot', payload);
    assert.equal(result.summary_text, '2 accounts');
    assert.equal(result.is_available, true);
    assert.equal(result.balances[0].currency, 'Credits');
    assert.equal(result.balances[0].total_balance, '30');
    assert.deepEqual(result.windows, [{ label: 'Credits', used_percent: 50, remaining_percent: 50 }]);
  }
});

test('WorkBuddy stats report account and token counts with optional aggregate credits', async t => {
  const { dir } = await fixture(t);
  const stats = { active_accounts: 3, total_accounts: 5, today_tokens: 1200, total_tokens: 60000 };
  const result = await fetchQuotaPayload(dir, '/api/stats', { data: stats });
  assert.equal(result.summary_text, '3 accounts · Today 1.2K tok · Total 60K tok');
  assert.equal(result.is_available, undefined);
  const exhausted = await fetchQuotaPayload(dir, '/api/stats', { ...stats, remaining_credits: 0, used_credits: 20, total_credits: 20 });
  assert.equal(exhausted.is_available, false);
  assert.equal(exhausted.balances[0].total_balance, '0');
  assert.equal(exhausted.windows[0].used_percent, 100);
});

test('dedicated quota token is stored separately, masked, preserved, cleared and deleted', async t => {
  const { dir } = await fixture(t);
  const { upsertGateway, loadGatewaysStore, listMaskedGateways, resolveGatewayQuotaSecret, resolveGatewaySecret,
    readSecretsMap, deleteGatewayProfile, maskSecretValue } = await gateways;
  const profile = { ...gatewayList[0], protocol: 'anthropic-messages', quota_url: 'https://meter.example/api/stats' };
  const token = 'readonly-quota-test', inference = 'separate-inference-key', env = { POOL_KEY: inference };
  const get = () => loadGatewaysStore(dir).gateways.find(g => g.id === profile.id);
  const key = 'gw:proxy:quota_token';
  const masked = upsertGateway(dir, { ...profile, quota_token: '  ' + token + ' ' }).gateway;
  assert.equal(get().quota_token_ref, 'secret:' + key);
  assert.equal(readSecretsMap(dir)[key], token);
  assert.ok(!fs.readFileSync(path.join(dir, 'gateways.json'), 'utf8').includes(token));
  assert.equal(resolveGatewaySecret(dir, get(), env), inference);
  assert.equal(resolveGatewayQuotaSecret(dir, get(), env), token);
  assert.throws(() => upsertGateway(dir, { ...profile, auth_type: 'secret', secret_ref: key }), /quota token/);
  for (const entry of [masked, listMaskedGateways(dir, env).gateways.find(g => g.id === profile.id)]) {
    assert.equal(entry.has_quota_token, true);
    assert.equal(entry.quota_token_masked, maskSecretValue(token));
    assert.ok(!Object.hasOwn(entry, 'quota_token_ref'));
    assert.ok(!JSON.stringify(entry).includes(token));
  }
  upsertGateway(dir, { ...profile, name: 'renamed' });
  assert.equal(get().quota_token_ref, 'secret:' + key);
  const cleared = upsertGateway(dir, { ...profile, clear_quota_token: true }).gateway;
  assert.equal(cleared.has_quota_token, false);
  assert.equal(cleared.quota_token_masked, '');
  assert.equal(get().quota_token_ref, undefined);
  assert.equal(readSecretsMap(dir)[key], undefined);
  assert.equal(resolveGatewayQuotaSecret(dir, get(), env), inference);
  upsertGateway(dir, { ...profile, quota_token: token });
  deleteGatewayProfile(dir, profile.id);
  assert.equal(readSecretsMap(dir)[key], undefined);
});

test('quota requests choose Bearer by credential source and redact both keys from responses', async t => {
  const { dir } = await fixture(t);
  const { upsertGateway } = await gateways;
  const { fetchDshGatewayQuota } = await quotas;
  const token = 'read-only-test-token', inference = 'inference-only-test-key';
  const profile = { ...gatewayList[0], protocol: 'anthropic-messages', quota_url: 'https://meter.example/api/stats' };
  const save = patch => upsertGateway(dir, { ...profile, ...patch }).store.gateways.find(g => g.id === profile.id);
  const withToken = save({ quota_token: token, extra_headers: { 'X-Api-Key': inference, authorization: inference, 'X-Plan': 'team' } });
  for (const failed of [true, false]) {
    const result = await fetchDshGatewayQuota(dir, withToken, { env: { POOL_KEY: inference }, fetchFn: async (_url, init) => {
      assert.deepEqual(init.headers, { Authorization: 'Bearer ' + token });
      const message = inference + ' / ' + token;
      return failed ? new Response(message, { status: 403 }) : Response.json({ message });
    } });
    const text = failed ? result.error : result.summary_text;
    assert.match(text, /infe\*\*\*\*-key \/ read\*\*\*\*oken/);
    assert.ok(!text.includes(token) && !text.includes(inference));
  }
  const sameValue = save({ quota_token: inference });
  const headersFor = async gateway => {
    let headers;
    const result = await fetchDshGatewayQuota(dir, gateway, { env: { POOL_KEY: inference }, fetchFn: async (_url, init) => {
      headers = init.headers;
      return Response.json({ total_available: 1 });
    } });
    assert.equal(result.error, undefined);
    return headers;
  };
  assert.deepEqual(await headersFor(sameValue), { Authorization: 'Bearer ' + inference });
  save({ clear_quota_token: true });
  assert.deepEqual(await headersFor(sameValue), { Authorization: 'Bearer ' + inference });
  assert.deepEqual(await headersFor({ ...sameValue, quota_url: sameValue.base_url + '/usage' }),
    { 'x-api-key': inference, 'anthropic-version': '2023-06-01' });
});

test('quota requests allow only safe extra headers across origins or when using a dedicated token', async t => {
  const { dir } = await fixture(t);
  const { patchGatewayProfile, loadGatewaysStore } = await gateways;
  const { fetchDshGatewayQuota } = await quotas;
  const safe = { 'User-Agent': 'fixture', Accept: 'application/json', 'aCcEpT-LaNgUaGe': 'en' };
  const extra_headers = { ...safe, Authorization: 'old', 'X-API-Key': 'old', 'Anthropic-Version': 'custom',
    'X-Session-ToKeN': 'private', 'X-Auth-Proxy': 'private', 'X-Signing-SECRET': 'private',
    Cookie: 'private', 'X-Credential-Id': 'private', 'X-Provider-Key': 'private',
    'X-API-Password': 'private', 'X-Plan': 'internal', 'Accept-Encoding': 'br', 'X-User-Agent': 'private' };
  for (const [base, endpoint, dedicated] of [
    ['https://proxy.example/api', 'https://proxy.example:8443/usage', false],
    ['invalid base URL', 'https://meter.example/usage', false],
    [undefined, 'https://meter.example/usage', false],
    ['https://proxy.example/api', 'https://proxy.example/usage', true],
  ]) {
    patchGatewayProfile(dir, 'proxy', { extra_headers, quota_url: endpoint, quota_token: dedicated ? 'readonly' : undefined });
    const gateway = loadGatewaysStore(dir).gateways.find(g => g.id === 'proxy');
    let headers;
    const result = await fetchDshGatewayQuota(dir, { ...gateway, base_url: base, protocol: 'anthropic-messages' }, {
      env: { POOL_KEY: 'inference' }, fetchFn: async (_url, init) => { headers = init.headers; return Response.json({ balance: 1 }); },
    });
    assert.equal(result.error, undefined);
    assert.deepEqual(headers, { ...safe, Authorization: 'Bearer ' + (dedicated ? 'readonly' : 'inference') });
  }
});

test('custom quota URLs support protocol authentication, nested balances, windows and redacted summaries', async t => {
  const { dir, api } = await fixture(t);
  const { fetchDshGatewayQuota, refreshAllDshGatewayQuotas } = await quotas;
  const { loadGatewaysStore } = await gateways;
  const secret = 'custom-quota-fixture';
  const g = { ...gatewayList[0], protocol: 'anthropic-messages', quota_url: 'https://proxy.example/usage',
    extra_headers: { 'X-Plan': 'paid', 'X-Secret': 'custom-header-key' } };
  let body;
  const opts = { env: { POOL_KEY: secret }, now: peak, fetchFn: async (url, init) => {
    assert.equal(url, g.quota_url);
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['x-api-key'], secret);
    assert.equal(init.headers['anthropic-version'], '2023-06-01');
    assert.equal(init.headers['X-Plan'], 'paid');
    return Response.json(body);
  } };
  const fetchBody = value => { body = value; return fetchDshGatewayQuota(dir, g, opts); };
  for (const fields of [{ total_credits: 20, total_usage: 5 }, { quota: '20', used_quota: '5' },
    { total: 20, remaining: 15 }, { used: 5, remaining: 15 }]) {
    const summary = await fetchBody({ data: { usage: { ...fields, unit: 'credits' } } });
    assert.equal(summary.provider_kind, 'custom');
    assert.equal(summary.balances[0].total_balance, '15');
    assert.deepEqual(summary.windows, [{ label: 'credits', used_percent: 25, remaining_percent: 75 }]);
  }
  assert.equal((await fetchBody({ balance: 0, currency: 'USD' })).balances[0].total_balance, '0');
  const windows = await fetchBody({ data: { windows: [{ name: secret, remaining_percent: 17, resetsAt: new Date(peak).toISOString() },
    { label: 'daily', percent: 90, resets_at: peak / 1000 }] } });
  assert.equal(windows.windows[0].used_percent, 83);
  assert.ok(!windows.windows[0].label.includes(secret));
  assert.deepEqual(windows.windows[1], { label: 'daily', used_percent: 90, remaining_percent: 10, resets_at: peak });
  assert.equal((await fetchBody({ data: { usage: { monthly: { percent: 75, resetsAt: new Date(peak).toISOString() } } } })).monthly.remaining_percent, 25);
  assert.equal((await fetchBody({ data: { is_available: false, balance_infos: [] } })).is_available, false);
  for (const payload of [secret, { [secret]: 'status ' + secret + ' custom-header-key' }]) {
    const { summary_text } = await fetchBody(payload);
    assert.ok(summary_text.includes('****'));
    assert.ok(!summary_text.includes(secret) && !summary_text.includes('custom-header-key'));
  }
  const error = await fetchDshGatewayQuota(dir, g, { ...opts, fetchFn: async () => new Response(secret, { status: 429 }) });
  assert.match(error.error, /429/);
  assert.ok(!error.error.includes(secret));
  for (const [url, kind] of [['https://opencode.ai/zen/go/usage', 'opencode-go'], ['https://api.deepseek.com/other', 'deepseek-official']]) {
    const summary = await fetchDshGatewayQuota(dir, { ...g, quota_url: url }, { ...opts, fetchFn: async endpoint => {
      assert.equal(endpoint, url);
      return Response.json({ credits: 8 });
    } });
    assert.equal(summary.provider_kind, kind);
    assert.equal(summary.balances[0].total_balance, '8');
  }
  write(dir, 'gateways.json', { gateways: [g, { ...gatewayList[1], enabled: false }, { ...gatewayList[0], id: 'no-quota' }] });
  api.saveDshPool(dir, { id: 'another', members: [members[0]] });
  body = { data: { total: 20, used: 5 } };
  await refreshAllDshGatewayQuotas(dir, undefined, { ...opts, fetchFn: async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url.startsWith('https://proxy.example/usage')) {
      assert.equal(init.headers['x-api-key'], secret);
      assert.equal(init.headers['anthropic-version'], '2023-06-01');
      assert.equal(init.headers['X-Plan'], 'paid');
      return Response.json(body);
    }
    assert.equal(init.headers.Authorization, 'Bearer ' + secret);
    assert.equal(init.headers['x-api-key'], undefined);
    assert.equal(init.headers['anthropic-version'], undefined);
    assert.equal(init.headers['X-Plan'], undefined);
    return new Response(null, { status: 404 });
  } });
  const stored = loadGatewaysStore(dir).gateways;
  assert.equal(stored[0].last_quota.windows[0].remaining_percent, 75);
  assert.ok(stored.slice(1).every(gateway => gateway.last_quota === undefined));
  for (const pool of api.loadDshPoolsStore(dir).pools) assert.deepEqual(pool.members[0].last_quota, stored[0].last_quota);
});

test('generic gateways auto-probe new-api token usage with Bearer authentication', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota } = await quotas;
  const origin = 'http://127.0.0.1:7864';
  const secret = 'new-api-generic-key';
  const payload = { code: true, data: { object: 'token_usage', unlimited_quota: false,
    total_granted: 5043, total_used: 0, total_available: 5043, scope: 'cn' } };
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    const calls = [];
    const gateway = { ...gatewayList[0], protocol, base_url: origin + '/v1', quota_url: '',
    extra_headers: { authorization: 'stale', 'X-Plan': 'paid' } };
    const result = await fetchDshGatewayQuota(dir, gateway, {
      env: { POOL_KEY: secret }, now: peak, fetchFn: async (url, init) => {
        calls.push({ url, init });
        return Response.json(payload);
      },
    });
    assert.deepEqual(calls.map(call => call.url), [origin + '/api/usage/token/']);
    for (const { init } of calls) {
      assert.equal(init.headers.Authorization, 'Bearer ' + secret);
      assert.equal(init.headers['x-api-key'], undefined);
      assert.equal(init.headers['X-Plan'], 'paid');
      assert.equal(Object.hasOwn(init.headers, 'authorization'), false);
      assert.equal(init.method, 'GET');
    }
    assert.deepEqual(result.balances, [{ currency: 'Credits', total_balance: '5043', granted_balance: '', topped_up_balance: '' }]);
    assert.equal(result.is_available, true);
    assert.equal(result.windows, undefined);
    assert.equal(result.error, undefined);
  }
});

test('generic new-api probing falls back to credits after HTTP and envelope failures', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota } = await quotas;
  const origin = 'http://127.0.0.1:7864';
  const gateway = { ...gatewayList[0], base_url: origin + '/v1', quota_url: '' };
  for (const failure of [new Response(null, { status: 404 }), Response.json({ code: false, message: 'not found' })]) {
    const calls = [];
    const result = await fetchDshGatewayQuota(dir, gateway, {
      env: { POOL_KEY: 'key' }, fetchFn: async url => {
        calls.push(url);
        if (url.endsWith('/api/usage/token/')) return failure;
        return Response.json({ data: { object: 'credits', scope: 'cn', total_credits: 20,
          total_used: 5, total_available: 15 } });
      },
    });
    assert.deepEqual(calls, [origin + '/api/usage/token/', origin + '/v1/credits']);
    assert.equal(result.balances[0].total_balance, '15');
    assert.equal(result.is_available, true);
    assert.equal(result.error, undefined);
  }
});

test('generic new-api probing preserves subpaths and deduplicates candidates', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota } = await quotas;
  const calls = [];
  const result = await fetchDshGatewayQuota(dir,
    { ...gatewayList[0], base_url: 'https://host.example/sub/v1', quota_url: '' }, {
      env: { POOL_KEY: 'key' }, fetchFn: async url => {
        calls.push(url);
        if (url === 'https://host.example/sub/v1/credits') return Response.json({ total_available: 8 });
        return new Response(null, { status: 404 });
      },
    });
  assert.deepEqual(calls, ['https://host.example/sub/api/usage/token/',
    'https://host.example/api/usage/token/', 'https://host.example/sub/v1/credits']);
  assert.equal(result.balances[0].total_balance, '8');
});

test('unsupported generic gateways silently degrade and automatic refresh only saves discovered quotas', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota, refreshAllDshGatewayQuotas } = await quotas;
  const { loadGatewaysStore } = await gateways;
  const gateway = { ...gatewayList[0], base_url: 'https://unsupported.example/v1', quota_url: '' };
  const fetched_at = new Date(peak).toISOString();
  for (const fetchFn of [
    async () => new Response(null, { status: 404 }),
    async () => new Response('<html>not JSON</html>', { status: 200 }),
    async () => Response.json({ status: 'ok' }),
    async () => { throw new Error('network unavailable'); },
  ]) {
    assert.deepEqual(await fetchDshGatewayQuota(dir, gateway, { now: peak, env: { POOL_KEY: 'key' }, fetchFn }),
      { provider_kind: 'generic', fetched_at });
  }
  write(dir, 'gateways.json', { gateways: [
    { ...gateway, id: 'supported', base_url: 'https://supported.example/v1' },
    { ...gateway, id: 'unsupported' },
  ] });
  await refreshAllDshGatewayQuotas(dir, undefined, {
    now: peak, env: { POOL_KEY: 'key' }, fetchFn: async url => {
      if (url === 'https://supported.example/api/usage/token/') {
        return Response.json({ data: { object: 'token_usage', total_granted: 10, total_available: 7, total_used: 3 } });
      }
      return new Response(null, { status: 404 });
    },
  });
  const stored = loadGatewaysStore(dir).gateways;
  assert.equal(stored[0].last_quota.balances[0].total_balance, '7');
  assert.equal(stored[0].last_quota.error, undefined);
  assert.equal(stored[1].last_quota, undefined);
});

test('bare custom quota URLs auto-expand and report redacted first failures', async t => {
  const { dir } = await fixture(t);
  const { fetchDshGatewayQuota } = await quotas;
  const origin = 'http://127.0.0.1:7864';
  for (const quota_url of [origin, origin + '/v1']) {
    const calls = [];
    const result = await fetchDshGatewayQuota(dir, { ...gatewayList[0], quota_url }, {
      env: { POOL_KEY: 'fixture-key' }, fetchFn: async url => {
        calls.push(url);
        if (url.endsWith('/api/usage/token/')) return Response.json({ code: false, message: 'not found' });
        return Response.json({ data: { total_granted: 10, total_available: 6, total_used: 4 } });
      },
    });
    assert.equal(result.provider_kind, 'custom');
    assert.deepEqual(calls, [origin + '/api/usage/token/', origin + '/v1/credits']);
    assert.equal(result.balances[0].total_balance, '6');
    assert.equal(result.error, undefined);
  }
  const secret = 'bare-quota-secret';
  const failure = await fetchDshGatewayQuota(dir, { ...gatewayList[0], quota_url: origin }, {
    env: { POOL_KEY: secret }, fetchFn: async () => new Response('failure ' + secret, { status: 403 }),
  });
  assert.match(failure.error, /HTTP 403/);
  assert.ok(!failure.error.includes(secret));
});

test('a Codex responsibility keeps its backend when DSH pools expose the same model', async t => {
  const { dir } = await fixture(t);
  const { makeDefaultGatewaysStore, resolveRoute } = await gateways;
  const native = makeDefaultGatewaysStore().gateways[0];
  write(dir, 'gateways.json', { default_gateway_id: 'proxy', gateways: [
    ...gatewayList.map(g => ({ ...g, models: ['shared', 'auto-merged'] })), { ...native, models: ['shared'] },
  ] });
  const route = opts => resolveRoute({ dataDir: dir, config: {}, ...opts });
  for (const model of ['shared', 'auto-merged']) {
    const role = { backend: 'codex', model };
    const result = route({ responsibility: role });
    assert.deepEqual([result.backend, result.gateway.id, result.dshPool], ['codex', 'codex-native', undefined]);
    assert.equal(route({ responsibility: role, requestedBackend: 'dsh' }).backend, 'dsh');
  }
  assert.throws(() => route({ requestedGatewayId: 'pool:main', responsibility: { backend: 'codex' } }), /requires the DSH backend/);
});

test('an explicit Codex backend overrides only the incompatible inherited gateway', async t => {
  const { dir } = await fixture(t);
  const { makeDefaultGatewaysStore, resolveRoute } = await gateways;
  const native = makeDefaultGatewaysStore().gateways[0];
  write(dir, 'gateways.json', { default_gateway_id: native.id, gateways: [
    ...gatewayList, native, { ...gatewayList[0], id: 'responses', protocol: 'openai-responses' },
  ] });
  const route = (gateway_id, requestedGatewayId) => resolveRoute({ dataDir: dir, config: {}, requestedBackend: 'codex',
    requestedGatewayId, responsibility: { backend: 'dsh', gateway_id, model: 'shared' } });
  for (const id of ['pool:main', 'proxy']) {
    const result = route(id);
    assert.deepEqual([result.backend, result.gateway.id, result.dshPool], ['codex', native.id, undefined]);
  }
  assert.equal(route('responses').gateway.id, 'responses');
  assert.throws(() => route('proxy', 'pool:main'), /requires the DSH backend/);
});

test('a saved virtual pool route and a fresh lease survive a reduction to one provider', async t => {
  const { dir, api } = await fixture(t);
  const { resolveRoute, patchGatewayProfile, deleteGatewayProfile } = await gateways;
  const slug = 'vendor/merged-model';
  write(dir, 'gateways.json', { gateways: gatewayList.slice(0, 2).map(g => ({ ...g, models: [slug] })) });
  const { gateway_id, id } = api.listUnifiedDshModels(dir).find(p => p.model_alias === slug);
  const route = opts => resolveRoute({ dataDir: dir, config: {}, ...opts });
  assert.ok(gateway_id.startsWith('pool:'));
  patchGatewayProfile(dir, 'proxy', { enabled: false });
  for (const opts of [{ requestedGatewayId: gateway_id }, { responsibility: { gateway_id, model: slug } }]) {
    const result = route(opts);
    assert.equal(result.dshPool.id, id);
    assert.equal(result.gateway.id, 'go');
    const lease = api.acquireDshPoolMember(dir, id, { runId: 'continuation', env: { POOL_KEY: 'key' } });
    assert.equal(lease.member.gateway_id, 'go');
    api.releaseDshPoolLease(dir, 'continuation');
  }
  assert.equal(route({ requestedModel: slug }).dshPool, undefined);
  deleteGatewayProfile(dir, 'go');
  assert.throws(() => route({ requestedGatewayId: gateway_id }), /unknown or disabled/i);
});

test('routing resolves pool IDs, aliases and responsibilities while honoring explicit concrete gateways', async t => {
  const { dir, api } = await fixture(t);
  const { listAvailableEngineModels, resolveRoute } = await gateways;
  const { collectAvailableModelPool } = await import('../dist/core/model-pool.js');
  const { isRuleEngineAvailable } = await import('../dist/core/responsibilities.js');
  const route = opts => resolveRoute({ dataDir: dir, config: {}, ...opts });
  for (const opts of [{ requestedGatewayId: 'pool:main' }, { responsibility: { gateway_id: 'pool:main' } },
    { requestedModel: 'shared' }, { requestedModel: 'main' }]) {
    const resolved = route(opts);
    assert.equal(resolved.dshPool.id, 'main');
    assert.equal(resolved.gateway.id, 'proxy');
    assert.equal(resolved.backend, 'dsh');
  }
  assert.equal(route({ requestedGatewayId: 'go', requestedModel: 'shared' }).dshPool, undefined);
  assert.throws(() => route({ requestedGatewayId: 'pool:unknown' }), /unknown/i);
  const slot = listAvailableEngineModels(dir, {})[0];
  assert.equal(slot.is_pool, true);
  assert.equal(slot.pool_member_count, 3);
  assert.equal(slot.pool_strategy, 'least_busy');
  assert.equal(slot.model, 'shared');
  assert.equal(collectAvailableModelPool(dir).dshGateways[0].id, 'pool:main');
  assert.equal(isRuleEngineAvailable({ owner: 'subagent', backend: 'auto', gateway_id: 'pool:main' },
    { codexAvailable: true, dshAvailable: false }), false);
  api.saveDshPool(dir, { id: 'main', enabled: false });
  assert.throws(() => route({ requestedGatewayId: 'pool:main' }), /disabled/i);
  assert.ok(!listAvailableEngineModels(dir, {}).some(s => s.is_pool));
});

test('doctor reports configured pools and responsibility Markdown identifies their backend', async t => {
  const { dir } = await fixture(t);
  const { runDoctor } = await import('../dist/core/doctor.js');
  const { compileAgentsRoutingBlock, buildPresetConfig, normalizeResponsibilityRule } = await import('../dist/core/responsibilities.js');
  const rule = normalizeResponsibilityRule({ id: 'pooled', name: 'Pooled work', match_description: 'Handle pooled work',
    gateway_id: 'pool:main', model: 'shared' });
  const config = { ...buildPresetConfig(), usage_priority: 'matrix', rules: [rule] };
  const block = compileAgentsRoutingBlock(config, { lang: 'en' });
  assert.match(block, /\*\*dsh\*\* @ `pool:main`/);
  assert.doesNotMatch(compileAgentsRoutingBlock(config, { lang: 'en', dshAvailable: false }), /pool:main/);
  const report = await runDoctor({ dataDir: dir, pluginRoot: dir, skipAuthProbe: true,
    env: { ...process.env, AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' } });
  assert.deepEqual(report.dsh_pools.map(p => p.id), ['main']);
  assert.ok(report.dsh_unified_models.some(m => m.id === 'main' && m.is_explicit));
});

async function runnerFixture(t, errors, sideEffects = false) {
  const models = ['kimi-k3.1-pro', 'glm-5.3-flash', 'minimax-m4', 'step-5'];
  const providers = [...gatewayList, { ...gatewayList[0], id: 'backup' }];
  const entries = models.map((model, i) => ({ id: 'm' + i, gateway_id: providers[i].id, model }));
  const f = await fixture(t, { members: entries });
  write(f.dir, 'gateways.json', { gateways: providers });
  const pkg = path.join(f.dir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(pkg, { recursive: true });
  write(pkg, 'package.json', { bin: 'fake.cjs' });
  fs.writeFileSync(path.join(pkg, 'fake.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = process.env.POOL_TEST_DIR;
    const leasesPath = path.join(dir, 'dsh-pool-leases.json');
    const lease = fs.existsSync(leasesPath) ? JSON.parse(fs.readFileSync(leasesPath)).leases[0] : undefined;
    const patchPath = process.argv[process.argv.indexOf('--patch') + 1];
    const patch = fs.readFileSync(patchPath, 'utf8');
    const model = patch.match(/^    model: "([^"]+)"/m)?.[1];
    const effort = patch.match(/^    reasoningEffort: "([^"]+)"/m)?.[1];
    const log = path.join(dir, 'attempts.jsonl');
    const previous = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse) : [];
    const attempt = previous.filter(a => a.lease?.member_id === lease?.member_id).length;
    fs.appendFileSync(log, JSON.stringify({ lease, model, effort, patchPath, resume: process.argv.includes('--session-id') }) + '\\n');
    const errors = JSON.parse(process.env.POOL_ERRORS)[lease?.pool_id === '__direct__' ? 'direct' : lease?.member_id];
    const error = Array.isArray(errors) ? errors[attempt] : errors;
    const emit = event => console.log(JSON.stringify(event));
    if (error) {
      if (process.env.POOL_SIDE_EFFECTS === '1') emit({ type: 'tool_call', name: 'bash', arguments: { command: 'echo test' } });
      emit({ type: 'error', error, sessionId: 'failed-session' });
    } else emit({ type: 'final', text: 'done', sessionId: 'final-session' });
  `);
  const options = { dataDir: f.dir, pluginRoot: f.dir, env: { ...process.env, AGY_HUB_DSH_BIN: '', DSH_BIN: '',
    AGY_HUB_DISABLE_AUTO_PULL: '1', POOL_TEST_DIR: f.dir, POOL_ERRORS: JSON.stringify(errors),
    AGY_HUB_DSH_RETRY_BASE_MS: '5', AGY_HUB_DSH_RETRY_MAX_DELAY_MS: '20',
    POOL_KEY: 'fixture-api-token', POOL_SIDE_EFFECTS: sideEffects ? '1' : '0' } };
  const request = { cd: f.dir, prompt: 'test', gateway: 'pool:main', session_id: 'original', reasoning_effort: 'xhigh',
    browser: false, sandbox: sideEffects ? 'workspace-write' : 'read-only' };
  return { ...f, options, request, attempts: () => fs.readFileSync(path.join(f.dir, 'attempts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) };
}

test('implicit pool failover persists provider cooldown, clears recovered health and resumes on the winning provider', async t => {
  const { dir, api, attempts, request, options } = await runnerFixture(t, {
    proxy: '503 upstream request failed', go: ['socket hang up'],
  });
  const slug = 'kimi-k3.1-pro';
  write(dir, 'gateways.json', { gateways: gatewayList.slice(0, 2).map(g => ({ ...g, models: [slug] })) });
  const { executeRun } = await import('../dist/core/runner.js');
  const { loadGatewaysStore } = await gateways;
  const first = await executeRun({ ...request, gateway: undefined, model: slug }, options);
  assert.equal(first.status, 'completed', first.error);
  assert.equal(first.dsh_pool_id, slug);
  assert.deepEqual(attempts().map(a => a.lease.gateway_id), ['proxy', 'go', 'go']);
  const [failed, recovered] = loadGatewaysStore(dir).gateways;
  assert.ok(failed.cooldown_until > Date.now());
  assert.match(failed.cooldown_reason, /503/);
  assert.equal(recovered.cooldown_until, null);
  assert.ok(!api.loadDshPoolsStore(dir).pools.some(p => p.id === slug));
  const follow = await executeRun({ ...request, gateway: 'pool:' + slug, session_id: first.SESSION_ID }, options);
  assert.equal(follow.status, 'completed', follow.error);
  assert.equal(follow.dsh_pool_member_id, 'go');
  assert.ok(attempts().at(-1).resume);
  assert.deepEqual(api.getDshGatewayLiveOccupancy(dir), {});
});

test('runner switches on auth, quota and upstream errors, clears the resumed session and records the final route', async t => {
  const { dir, api, attempts, options, request, occupancy } = await runnerFixture(t,
    { m0: '401 invalid_api_key', m1: 'FreeUsageLimitError', m2: '503 overloaded' });
  const { executeRun, waitForRun } = await import('../dist/core/runner.js');
  const { readHistoryRuns } = await import('../dist/core/history.js');
  api.bindSessionToDshPoolMember(dir, 'main', 'original', 'm0');
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual([result.dsh_pool_id, result.dsh_pool_member_id, result.gateway_id, result.model],
    ['main', 'm3', 'backup', 'step-5']);
  assert.deepEqual(attempts().map(a => [a.lease.member_id, a.model, a.effort, a.resume]), [
    ['m0', 'kimi-k3.1-pro', 'max', true], ['m1', 'glm-5.3-flash', 'xhigh', false],
    ['m2', 'minimax-m4', 'xhigh', false], ['m3', 'step-5', 'xhigh', false],
  ]);
  const pool = api.loadDshPoolsStore(dir).pools[0];
  assert.ok(pool.members[0].auth_invalid_at);
  assert.ok(pool.members[1].cooldown_until > Date.now());
  assert.ok(pool.members[2].cooldown_until > Date.now());
  const providers = (await gateways).loadGatewaysStore(dir).gateways;
  assert.ok(providers.find(g => g.id === 'proxy').auth_invalid_at);
  assert.ok(providers.find(g => g.id === 'go').cooldown_until > Date.now());
  assert.ok(providers.find(g => g.id === 'ds').cooldown_until > Date.now());
  assert.equal(pool.session_bindings['final-session'].member_id, 'm3');
  assert.equal(pool.session_bindings['failed-session'], undefined);
  const history = readHistoryRuns(dir)[0];
  assert.equal(history.dsh_pool_member_id, 'm3');
  assert.equal(history.parent_session_id, '');
  assert.equal(history.model, 'step-5');
  assert.equal((await waitForRun(result.run_id, 1, options)).dsh_pool_member_id, 'm3');
  const events = fs.readFileSync(result.events_path, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  assert.equal(events.filter(e => e.kind === 'reconnect').length, 3);
  assert.deepEqual(occupancy(), {});
});

test('selection skips gateways with missing credentials or unexposed models before launching the healthy backup', async t => {
  const { dir, api, options, request, attempts, occupancy } = await runnerFixture(t, {});
  const [proxy, go, ds] = gatewayList;
  const pool = api.loadDshPoolsStore(dir).pools[0];
  write(dir, 'gateways.json', { gateways: [
    { ...proxy, secret_ref: 'MISSING_KEY' }, { ...go, models: ['different-model'] }, { ...ds, models: [pool.members[2].model] },
  ] });
  delete options.env.MISSING_KEY;
  const unexposed = { id: 'unexposed', gateway_id: ds.id, model: 'discovered-only', order: 2 };
  api.saveDshPool(dir, { id: 'main', members: [pool.members[0], pool.members[1], unexposed, { ...pool.members[2], order: 3 }] });
  write(dir, 'gateway-models-cache.json', { ds: { models: [unexposed.model] } });
  const { executeRun } = await import('../dist/core/runner.js');
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.gateway_id, 'ds');
  assert.deepEqual(attempts().map(a => a.lease.member_id), ['m2']);
  assert.deepEqual(reconnects(result), []);
  assert.deepEqual(occupancy(), {});
});

test('runner stops after a side effect and reports an unavailable pool when all keys are missing', async t => {
  const { dir, occupancy, options, request, attempts } = await runnerFixture(t, { m0: '429 rate limit' }, true);
  const { executeRun } = await import('../dist/core/runner.js');
  const result = await executeRun(request, options);
  assert.equal(result.status, 'error', result.error);
  assert.equal(attempts().length, 1);
  assert.deepEqual(occupancy(), {});
  delete options.env.POOL_KEY;
  const launchError = await executeRun(request, options);
  assert.match(launchError.error, /no healthy members/i);
  assert.equal(launchError.dsh_pool_member_id, undefined);
  assert.equal(attempts().length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'dsh-pool-leases.json'))).leases, []);
});

test('background worker acquires its own pool lease and preserves pool routing through wait', async t => {
  const { options, request, attempts, occupancy } = await runnerFixture(t, { m0: 'bad gateway' });
  const { startRunBackground, waitForRun } = await import('../dist/core/runner.js');
  const started = await startRunBackground(request, options);
  assert.equal(started.status, 'running', started.error);
  assert.equal(started.dsh_pool_id, 'main');
  const result = await waitForRun(started.run_id, 15, options);
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.dsh_pool_member_id, 'm1');
  assert.ok(attempts().every(a => a.lease.pid !== process.pid));
  assert.deepEqual(occupancy(), {});
});

function reconnects(result) {
  return fs.readFileSync(result.events_path, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(event => event.kind === 'reconnect').map(event => event.title);
}

for (const backend of ['dsh', 'codex']) {
  test(backend + ' clears the exited child PID before announcing a switch', async t => {
    const { dir, options, request } = await runnerFixture(t, { m0: '503' });
    if (backend === 'codex') {
      const { importCodexAuthJson } = await import('../dist/core/codex-accounts.js');
      const pkg = path.join(dir, 'runtimes', 'codex', 'node_modules', '@openai', 'codex');
      fs.mkdirSync(pkg, { recursive: true });
      write(pkg, 'package.json', { bin: 'fake.cjs' });
      fs.writeFileSync(path.join(pkg, 'fake.cjs'), "console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'invalid_grant' } }));");
      write(dir, 'gateways.json', (await gateways).makeDefaultGatewaysStore());
      for (const id of ['expired', 'backup']) {
        importCodexAuthJson(dir, JSON.stringify({ tokens: { account_id: id, access_token: 'fixture-' + id } }));
      }
      delete options.env.CODEX_HOME;
      Object.assign(options.env, { AGY_HUB_CODEX_BIN: '', CODEX_BIN: '' });
      Object.assign(request, { backend, gateway: 'codex-native', session_id: '' });
    }
    const { executeRun, cancelRun } = await import('../dist/core/runner.js');
    const { RunStreamRecorder } = await import('../dist/core/history.js');
    const emit = RunStreamRecorder.prototype.emitEvent;
    let cancellation;
    t.mock.method(RunStreamRecorder.prototype, 'emitEvent', function (event) {
      if (event.kind === 'reconnect') {
        const marker = JSON.parse(fs.readFileSync(path.join(dir, 'active', this.runId + '.json')));
        assert.equal(marker.pid, null);
        assert.equal(marker.owner_pid, process.pid);
        cancellation = cancelRun(dir, this.runId);
      }
      return emit.call(this, event);
    });
    const result = await executeRun(request, options);
    assert.equal(result.status, 'cancelled', result.error);
    assert.equal((await cancellation).cancelled, true);
  });
}

test('OpenCode Go HTTP 400 region policy cools the member for one minute and switches before backoff', async t => {
  const reason = 'HTTP 400: provider is hosted outside Europe and the United States';
  const { dir, api, attempts, options, request, occupancy } = await runnerFixture(t, { m1: reason });
  api.reorderDshPoolMembers(dir, 'main', ['m1', 'm0']);
  const { executeRun } = await import('../dist/core/runner.js');
  const before = Date.now();
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(attempts().map(a => a.lease.member_id), ['m1', 'm0']);
  assert.deepEqual(reconnects(result), ['Switching DSH pool member']);
  const failed = api.loadDshPoolsStore(dir).pools[0].members.find(m => m.id === 'm1');
  assert.equal(failed.gateway_id, 'go');
  assert.match(failed.cooldown_reason, /hosted outside Europe/);
  assert.ok(failed.cooldown_until >= before + 60_000 && failed.cooldown_until <= Date.now() + 60_000);
  assert.deepEqual(occupancy(), {});
});

const retryTitles = Array.from({ length: 8 }, (_, i) => `Retrying DSH request (${i + 1}/8)...`);

test('a proxy 502 wrapping upstream 401 retries without invalidating the pool credential', async t => {
  const { dir, api, request, options, attempts } = await runnerFixture(t, { m0: [
    'HTTP 502 Bad Gateway: upstream returned 401', 'upstream request failed: HTTP 403 unauthorized',
  ] });
  const [only] = api.loadDshPoolsStore(dir).pools[0].members;
  api.saveDshPool(dir, { id: 'main', members: [only] });
  const { executeRun } = await import('../dist/core/runner.js');
  const { loadGatewaysStore } = await gateways;
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(reconnects(result), retryTitles.slice(0, 2));
  assert.equal(attempts().length, 3);
  const provider = () => loadGatewaysStore(dir).gateways.find(g => g.id === only.gateway_id);
  assert.equal(provider().auth_invalid_at, undefined);
  assert.equal(api.loadDshPoolsStore(dir).pools[0].members[0].auth_invalid_at, undefined);
  options.env.POOL_ERRORS = JSON.stringify({ m0: 'HTTP 401 Unauthorized: upstream request failed' });
  const direct401 = await executeRun(request, options);
  assert.equal(direct401.status, 'error');
  assert.deepEqual(reconnects(direct401), []);
  assert.ok(provider().auth_invalid_at);
});

test('outer HTTP 5xx statuses retry wrapped auth and quota errors while a direct 429 cools the member', async t => {
  const failures = ['HTTP 520: upstream returned 401', 'HTTP/1.1 501: upstream returned 429',
    'request failed (status=599): upstream returned 403', '507 upstream returned 402'];
  const { dir, api, request, options, attempts } = await runnerFixture(t, { m0: failures });
  const [only] = api.loadDshPoolsStore(dir).pools[0].members;
  api.saveDshPool(dir, { id: 'main', members: [only] });
  const { executeRun } = await import('../dist/core/runner.js');
  const { loadGatewaysStore } = await gateways;
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(reconnects(result), retryTitles.slice(0, failures.length));
  assert.equal(attempts().length, failures.length + 1);
  const provider = () => loadGatewaysStore(dir).gateways.find(g => g.id === only.gateway_id);
  assert.equal(provider().auth_invalid_at, undefined);
  assert.equal(provider().cooldown_until, null);
  options.env.POOL_ERRORS = JSON.stringify({ m0: 'HTTP 429: upstream returned HTTP 520' });
  const rateLimited = await executeRun(request, options);
  assert.equal(rateLimited.status, 'error');
  assert.deepEqual(reconnects(rateLimited), []);
  assert.ok(provider().cooldown_until > Date.now());
  assert.equal(provider().auth_invalid_at, undefined);
});

test('a successful same-member retry clears its cooldown for an immediate sticky continuation', async t => {
  const { dir, api, options, request, attempts } = await runnerFixture(t, { m1: ['503 overloaded'] });
  const [first, recovering] = api.loadDshPoolsStore(dir).pools[0].members;
  api.saveDshPool(dir, { id: 'main', members: [{ ...first, enabled: false }, recovering] });
  const { executeRun } = await import('../dist/core/runner.js');
  const result = await executeRun(request, options);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(reconnects(result), [retryTitles[0]]);
  const pool = api.loadDshPoolsStore(dir).pools[0];
  assert.equal(pool.members[1].cooldown_until, null);
  assert.equal(pool.members[1].cooldown_reason, '');
  assert.equal(pool.session_bindings[result.SESSION_ID].member_id, 'm1');
  api.updateDshPoolMember(dir, 'main', first.id, { enabled: true });
  const continuation = await executeRun({ ...request, session_id: result.SESSION_ID }, options);
  assert.equal(continuation.status, 'completed', continuation.error);
  assert.deepEqual(attempts().map(a => a.lease.member_id), ['m1', 'm1', 'm1']);
  assert.equal(attempts().at(-1).resume, true);
});

for (const pooled of [true, false]) {
  const target = pooled ? 'single-member pool' : 'direct gateway';
  test(target + ' succeeds on transient retry eight with fresh launch patches', async t => {
    const { dir, api, attempts, options, request, occupancy } = await runnerFixture(t,
      { [pooled ? 'm0' : 'direct']: ['500 upstream request failed', ...Array(7).fill('socket hang up')] });
    if (pooled) {
      const [member] = api.loadDshPoolsStore(dir).pools[0].members;
      api.saveDshPool(dir, { id: 'main', members: [member] });
    } else {
      request.gateway = 'proxy';
      request.model = 'kimi-k3.1-pro';
      options.env.AGY_HUB_DSH_RETRY_BASE_MS = '0';
    }
    const { executeRun } = await import('../dist/core/runner.js');
    const timers = require('node:timers/promises');
    const { syncBuiltinESMExports } = require('node:module');
    const { signal } = new AbortController();
    const delays = new Map();
    const delay = timers.setTimeout;
    const timerMock = t.mock.method(timers, 'setTimeout', (ms, value, opts) => {
      if (opts?.signal === signal) {
        const attempt = attempts().length;
        // Long waits can be split into smaller cancellation polls.
        if (!delays.has(attempt)) delays.set(attempt, ms);
      }
      return delay(ms, value, opts);
    });
    syncBuiltinESMExports();
    t.after(() => { timerMock.mock.restore(); syncBuiltinESMExports(); });
    const result = await executeRun(request, { ...options, signal });
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual([...delays.values()], pooled ? [5, 10, 20, 20, 20, 20, 20, 20] : []);
    assert.deepEqual(reconnects(result), retryTitles);
    const log = attempts();
    assert.equal(log.length, 9);
    for (const attempt of log) {
      assert.equal(attempt.model, 'kimi-k3.1-pro');
      assert.equal(attempt.resume, true);
      assert.equal(attempt.lease.member_id, pooled ? 'm0' : 'proxy');
      assert.equal(attempt.lease.pool_id, pooled ? 'main' : '__direct__');
      assert.equal(attempt.lease.run_id, result.run_id);
      assert.ok(!fs.existsSync(attempt.patchPath));
    }
    assert.equal(new Set(log.map(a => a.patchPath)).size, 9);
    assert.deepEqual(occupancy(), {});
  });

  test((pooled ? 'pool' : 'direct gateway') + ' stops on transient failure after a writable tool call', async t => {
    const { dir, api, attempts, options, request, occupancy } = await runnerFixture(t,
      { m0: 'ECONNRESET', direct: 'ECONNRESET' }, true);
    if (!pooled) Object.assign(request, { gateway: 'proxy', model: 'kimi-k3.1-pro' });
    const { executeRun } = await import('../dist/core/runner.js');
    const result = await executeRun(request, options);
    assert.equal(result.status, 'error');
    assert.match(result.error, /ECONNRESET/);
    assert.equal(attempts().length, 1);
    assert.deepEqual(reconnects(result), []);
    assert.equal(api.loadDshPoolsStore(dir).pools[0].members[0].cooldown_until, null);
    assert.deepEqual(occupancy(), {});
  });
}

test('pool exhausts healthy alternatives before spending all eight retries on the last target', async t => {
  const { attempts, options, request, occupancy } = await runnerFixture(t, {
    m0: 'insufficient_credit', m1: 'trains on request data', m2: '403', m3: 'EAI_AGAIN',
  });
  const { executeRun } = await import('../dist/core/runner.js');
  const result = await executeRun(request, options);
  assert.equal(result.status, 'error');
  assert.match(result.error, /EAI_AGAIN/);
  assert.deepEqual(attempts().map(a => a.lease.member_id), ['m0', 'm1', 'm2', ...Array(9).fill('m3')]);
  assert.deepEqual(reconnects(result).slice(3), retryTitles);
  assert.deepEqual(occupancy(), {});
});

for (const cancellation of ['abort signal', 'cancelRun']) {
  test(cancellation + ' interrupts pool backoff before relaunch and releases its lease', async t => {
    const { dir, api, attempts, options, request, occupancy } = await runnerFixture(t, { m0: 'ETIMEDOUT' });
    const [member] = api.loadDshPoolsStore(dir).pools[0].members;
    api.saveDshPool(dir, { id: 'main', members: [member] });
    const { executeRun, cancelRun } = await import('../dist/core/runner.js');
    const { RunStreamRecorder } = await import('../dist/core/history.js');
    const emit = RunStreamRecorder.prototype.emitEvent;
    const controller = new AbortController();
    let cancelResult;
    let backoffStarted;
    t.mock.method(RunStreamRecorder.prototype, 'emitEvent', function (event) {
      const result = emit.call(this, event);
      if (event.kind === 'reconnect') {
        backoffStarted = performance.now();
        setTimeout(() => {
          if (cancellation === 'abort signal') controller.abort();
          else cancelResult = cancelRun(dir, this.runId);
        }, 5);
      }
      return result;
    });
    options.env.AGY_HUB_DSH_RETRY_BASE_MS = '5000';
    options.env.AGY_HUB_DSH_RETRY_MAX_DELAY_MS = '5000';
    const result = await executeRun(request, { ...options, signal: controller.signal });
    assert.ok(performance.now() - backoffStarted < 4000, 'cancellation must interrupt the 5-second backoff');
    if (cancellation === 'cancelRun') assert.equal((await cancelResult).cancelled, true);
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(reconnects(result), [retryTitles[0]]);
    assert.equal(attempts().length, 1);
    assert.deepEqual(occupancy(), {});
  });
}
