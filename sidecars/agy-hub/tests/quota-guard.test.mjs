import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateQuota, syncQuotaGuard } from '../../../dist/core/quota-guard.js';
import { loadRuntimeConfig, readHooksState, updateRuntimeConfig } from '../../../dist/core/config.js';
import { readCodexQuota } from '../../../dist/core/codex-quota.js';
import { createSandbox } from './helpers/sidecar-harness.mjs';

function updateConfig(patch, opts) {
  return updateRuntimeConfig(patch, opts);
}

const windowAt = (resets_at, used_percent = 100) => ({ resets_at, used_percent });

test('quota uses either exhausted window, the latest reset, and available credits', () => {
  const now = 1000;
  const primary = windowAt(3000);
  const secondary = windowAt(2000, 105);
  assert.deepEqual(evaluateQuota({ primary }, now), { window: 'primary', resets_at: 3000 });
  assert.deepEqual(evaluateQuota({ secondary }, now), { window: 'secondary', resets_at: 2000 });
  assert.deepEqual(evaluateQuota({ primary, secondary }, now), { window: 'secondary', resets_at: 3000 });
  assert.equal(evaluateQuota({ primary: windowAt(now), secondary: windowAt(2000, 99.99) }, now), null);
  for (const credits of [{ unlimited: true }, { has_credits: true }]) {
    assert.equal(evaluateQuota({ primary, secondary, credits }, now), null);
  }
});

function fixture(t) {
  const sb = createSandbox('agy-quota-guard-');
  t.after(() => sb.cleanup());
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = sb.codexHome;
  t.after(() => {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
  });
  mkdirSync(join(sb.pluginRoot, 'rules'));
  const rules = join(sb.pluginRoot, 'rules', 'AGENTS.md');
  const cfg = join(sb.dataDir, 'config.json');
  const guard = join(sb.dataDir, 'quota-guard.json');
  const start = 'prefix\r\n<!-- agy-hub:responsibilities:start -->';
  const end = '<!-- agy-hub:responsibilities:end -->\r\nsuffix';
  writeFileSync(rules, start + '\r\n\r\nexisting\r\n\r\n' + end);
  return { sb, cfg, guard, rules, start, end,
    sync: (snapshot, now) => syncQuotaGuard(sb.dataDir, sb.pluginRoot, snapshot, now) };
}

test('pause preserves config and surrounding rules, then expiry restores compiled responsibilities', (t) => {
  const { sb, cfg, guard, rules, start, end, sync } = fixture(t);
  const now = Date.now();
  const reset = now + 600_000;
  updateConfig({ default_reasoning_effort: 'high' }, sb);
  const configBefore = readFileSync(cfg, 'utf8');
  sync({ primary: windowAt(reset) }, now);
  assert.deepEqual(JSON.parse(readFileSync(guard)), {
    schema_version: 1, paused: true, reason: 'quota_exhausted', window: 'primary',
    resets_at: reset, paused_at: new Date(now).toISOString(), source: 'sidecar', policy_applied: true,
  });
  const pausedRules = readFileSync(rules, 'utf8');
  assert.ok(pausedRules.startsWith(start));
  assert.ok(pausedRules.includes('Codex 订阅额度暂已耗尽'));
  assert.ok(pausedRules.endsWith(end));
  assert.equal(readFileSync(cfg, 'utf8'), configBefore);
  sync(null, reset);
  assert.equal(existsSync(guard), false);
  assert.match(readFileSync(rules, 'utf8'), /\| ID \|/);
});

test('MCP policy retries when markers appear and only a new observation clears the pause', (t) => {
  const { cfg, guard, rules, start, end, sync } = fixture(t);
  const now = Date.now();
  const fromMcp = {
    schema_version: 1, paused: true, reason: 'quota_exhausted', window: 'unknown',
    resets_at: now + 60_000, paused_at: new Date(now).toISOString(), source: 'mcp', policy_applied: false,
  };
  writeFileSync(guard, JSON.stringify(fromMcp));
  writeFileSync(rules, 'custom rules');
  sync(null, now);
  assert.deepEqual(JSON.parse(readFileSync(guard)), fromMcp);
  writeFileSync(rules, start + '\r\n' + end);
  sync({ observed_at: now - 1, primary: windowAt(now + 1, 20) }, now);
  assert.deepEqual(JSON.parse(readFileSync(guard)), { ...fromMcp, policy_applied: true });
  assert.match(readFileSync(rules, 'utf8'), /Codex 订阅额度暂已耗尽/);
  sync({ observed_at: now + 1, primary: windowAt(now + 60_000, 10) }, now + 1);
  assert.equal(existsSync(guard), false);
  assert.equal(existsSync(cfg), false);
  assert.match(readFileSync(rules, 'utf8'), /\| ID \|/);
});

test('cached quota retains changed credits and the latest exhausted reset across offline reads', async (t) => {
  const { sb, guard, sync } = fixture(t);
  const now = Date.now();
  const reset = now + 3_600_000;
  const opts = { dataDir: sb.dataDir, skipLive: true };
  const observation = (used, end, available) => ({
    weekly: { ...windowAt(end, used), window_minutes: 10080 }, five_hour: null, plan_type: 'plus',
    credits: { unlimited: false, has_credits: available, balance: null },
  });
  for (const [index, sample] of [
    observation(90, reset, false), observation(100, reset + 1000, false),
    observation(100, reset + 2000, false), observation(100, reset + 2000, true),
  ].entries()) {
    const time = now + index;
    await readCodexQuota(time, { ...opts, liveSnapshot: { observed_at: time, observation: sample, reset_credits: null } });
    const offline = await readCodexQuota(time, opts);
    sync(offline, time);
    if ([1, 2].includes(index)) {
      assert.equal(JSON.parse(readFileSync(guard)).resets_at, sample.weekly.resets_at);
    } else {
      assert.equal(existsSync(guard), false);
    }
  }
});

test('background timer applies MCP pauses and restores delegation without quota requests', async (t) => {
  const { sb, guard, rules } = fixture(t);
  for (const [key, value] of Object.entries({
    AGY_HUB_DATA_DIR: sb.dataDir, AGY_HUB_PLUGIN_ROOT: sb.pluginRoot, AGY_HUB_NO_SERVER: '1',
    AGY_HUB_DISABLE_UPSTREAM_CHECK: '1', AGY_HUB_CODEX_BIN: join(sb.root, 'missing-codex'),
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await import('./helpers/mock-sdk-loader.mjs');
  const { SidecarApp } = await import('./helpers/mock-sdk.mjs');
  const server = new EventEmitter();
  const run = t.mock.method(SidecarApp.prototype, 'run', async () => server);
  const { startSidecarApp } = await import('../dist/main.js');
  const interval = t.mock.method(globalThis, 'setInterval');
  const clear = t.mock.method(globalThis, 'clearInterval');
  await startSidecarApp();
  const [{ arguments: [tick, period], result: timer }] = interval.mock.calls;
  t.after(() => clearInterval(timer));
  assert.equal(period, 60_000);
  assert.equal(timer.hasRef(), false);
  const now = Date.now();
  const pause = time => writeFileSync(guard, JSON.stringify({
    schema_version: 1, paused: true, reason: 'quota_exhausted', window: 'unknown',
    paused_at: new Date(time).toISOString(), resets_at: time + period, source: 'mcp', policy_applied: false,
  }));
  pause(now);
  await tick();
  assert.equal(JSON.parse(readFileSync(guard)).policy_applied, true);
  assert.match(readFileSync(rules, 'utf8'), /Codex 订阅额度暂已耗尽/);
  t.mock.method(Date, 'now', () => now + period);
  await tick();
  assert.equal(existsSync(guard), false);
  assert.match(readFileSync(rules, 'utf8'), /\| ID \|/);

  const restoredRules = readFileSync(rules, 'utf8');
  const time = Date.now();
  pause(time);
  await tick();
  const doctorGuard = async () => {
    const res = await run.mock.calls[0].this.dispatch('GET', '/api/doctor');
    assert.equal(res.status, 200);
    return JSON.parse(res.body).quota_guard;
  };
  assert.equal((await doctorGuard()).paused, true);
  writeFileSync(join(sb.dataDir, 'quota-snapshots.json'), JSON.stringify([{ observed_at: time,
    observation: { weekly: { ...windowAt(time + 604_800_000, 0), window_minutes: 10080 },
      five_hour: null, credits: null, plan_type: 'plus' }, reset_credits: null }]));
  await tick();
  assert.equal(existsSync(guard), false);
  assert.equal(readFileSync(rules, 'utf8'), restoredRules);
  assert.equal(await doctorGuard(), null);
  server.emit('close');
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === timer));
});
