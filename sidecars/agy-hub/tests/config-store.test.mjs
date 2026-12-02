import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  loadRuntimeConfig,
  readHooksState,
  updateRuntimeConfig,
} from '../../../dist/core/config.js';
import {
  resolveDataDir,
  resolvePluginRoot,
} from '../../../dist/core/paths.js';
import { createSandbox, REPO_ROOT } from './helpers/sidecar-harness.mjs';

process.env.AGY_HUB_NO_SERVER = '1';
const { resolveSidecarRoot } = await import('../dist/main.mjs');

test('loadRuntimeConfig respects config.json > env > config.toml precedence', (t) => {
  const sb = createSandbox('agy-config-prec-');
  t.after(() => sb.cleanup());

  const env = { AGY_HUB_TIMEOUT_SECONDS: '42', AGY_HUB_DEFAULT_MODEL: 'env-model' };
  const toml = join(sb.codexHome, 'config.toml');
  writeFileSync(toml, 'model = "toml-model"\nmodel_reasoning_effort = "high"\n', 'utf8');

  const opts = { dataDir: sb.dataDir, codexTomlPath: toml, env };
  const initial = loadRuntimeConfig(opts);
  assert.equal(initial.timeout_seconds, 42);
  assert.equal(initial.default_model, 'env-model');
  assert.equal(initial.default_reasoning_effort, 'high');

  const updated = updateRuntimeConfig(
    { timeout_seconds: 120, lock_model: true, default_backend: 'dsh' },
    { dataDir: sb.dataDir, pluginRoot: sb.pluginRoot, env },
  );
  assert.equal(updated.timeout_seconds, 120);
  assert.equal(updated.lock_model, true);
  assert.equal(updated.default_backend, 'dsh');
  assert.equal(loadRuntimeConfig(opts).timeout_seconds, 120);
});

test('reasoning effort none, max and ultra persist cleanly in config.json', (t) => {
  const sb = createSandbox('agy-effort-');
  t.after(() => sb.cleanup());
  const opts = { dataDir: sb.dataDir, pluginRoot: sb.pluginRoot, env: { CODEX_HOME: sb.codexHome } };
  for (const effort of ['none', 'max', 'ultra']) {
    updateRuntimeConfig({ reasoning_effort: effort }, opts);
    assert.equal(loadRuntimeConfig(opts).default_reasoning_effort, effort);
  }
});

test('guard_dirs and locks validate inputs cleanly before writing', (t) => {
  const sb = createSandbox('agy-guard-dirs-');
  t.after(() => sb.cleanup());
  const opts = { dataDir: sb.dataDir, pluginRoot: sb.pluginRoot, codexTomlPath: join(sb.codexHome, 'missing'), env: {} };

  updateRuntimeConfig({ guard_dirs: [' /foo/ ', 'src\\bar', 'foo'], lock_model: true, lock_reasoning_effort: true }, opts);
  const disk = JSON.parse(readFileSync(join(sb.dataDir, 'config.json'), 'utf8'));
  assert.equal(disk.lock_model, true);
  assert.equal(disk.lock_reasoning_effort, true);
  assert.deepEqual(disk.guard_dirs, ['foo', 'src/bar']);

  for (const guard_dirs of [['a/../b'], ['a\\..\\b'], [42], ['  '], ['/'], ['a\0b'], ['a\n'], ['x'.repeat(201)], Array(33).fill('a')]) {
    assert.throws(() => updateRuntimeConfig({ guard_dirs }, opts), /guard_dirs/);
  }
  for (const field of ['lock_model', 'lock_reasoning_effort']) {
    assert.throws(() => updateRuntimeConfig({ [field]: 1 }, opts), /boolean/);
  }
});

test('resolveDataDir and resolvePluginRoot enforce isolation for agy-hub', () => {
  const sidecarRoot = resolveSidecarRoot();
  assert.equal(sidecarRoot, resolve(REPO_ROOT, 'sidecars', 'agy-hub'));
  assert.equal(resolvePluginRoot(sidecarRoot, {}), REPO_ROOT);
  assert.equal(resolvePluginRoot(sidecarRoot, { AGY_HUB_PLUGIN_ROOT: 'C:\\custom-plugin' }), resolve('C:\\custom-plugin'));

  assert.equal(
    resolveDataDir({ AGY_HUB_DATA_DIR: 'C:\\isolated-data', ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\other' }),
    resolve('C:\\isolated-data'),
  );
  assert.equal(
    resolveDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\Users\\x\\.gemini\\antigravity\\plugin_data\\agy-lens' }),
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-hub'),
  );
  assert.equal(
    resolveDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\Users\\x\\.gemini\\antigravity\\sidecar_data\\agy-hub\\agy-hub\\data' }),
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-hub'),
  );
  assert.equal(
    resolveDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\Users\\x\\.gemini\\antigravity\\plugin_data\\agy-hub' }),
    resolve('C:\\Users\\x\\.gemini\\antigravity\\plugin_data', 'agy-hub'),
  );
});

test('updateRuntimeConfig updates config.json and agy-hub-path-guard in hooks.json strictly within sandbox', () => {
  const sb = createSandbox('agy-config-store-');
  try {
    const updated = updateRuntimeConfig(
      { reasoning_effort: 'high', hook_enabled: true },
      { dataDir: sb.dataDir, pluginRoot: sb.pluginRoot, env: {} },
    );
    assert.equal(updated.default_reasoning_effort, 'high');
    assert.equal(updated.hook_enabled, true);

    assert.ok(existsSync(join(sb.dataDir, 'config.json')));
    const diskConfig = JSON.parse(readFileSync(join(sb.dataDir, 'config.json'), 'utf8'));
    assert.equal(diskConfig.schema_version, 2);
    assert.equal(diskConfig.default_reasoning_effort, 'high');

    const hooksAfter = JSON.parse(readFileSync(join(sb.pluginRoot, 'hooks.json'), 'utf8'));
    assert.equal(hooksAfter['agy-hub-path-guard'].enabled, true);
    assert.equal(readHooksState(sb.pluginRoot).enabled, true);

    const reverted = updateRuntimeConfig(
      { reasoning_effort: '', hook_enabled: false },
      { dataDir: sb.dataDir, pluginRoot: sb.pluginRoot, env: {} },
    );
    assert.equal(reverted.hook_enabled, false);
  } finally {
    void sb.cleanup();
  }
});
