import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseCodexTomlTopLevel } from '../../../dist/core/config.js';
import { invalidateDoctorCache, readCodexModelsCatalog, runDoctor } from '../../../dist/core/doctor.js';
import { resolveBackendBinary } from '../../../dist/core/runtimes.js';
import { decodeProcessOutput } from '../../../dist/core/subprocess.js';
import { createSandbox } from './helpers/sidecar-harness.mjs';

test('models catalog follows CODEX_HOME, filters listed models, sorts, deduplicates and refreshes', (t) => {
  const sb = createSandbox('agy-models-');
  t.after(() => sb.cleanup());
  const path = join(sb.codexHome, 'models_cache.json');
  const read = () => readCodexModelsCatalog(path);
  assert.deepEqual(read(), []);
  for (const invalid of ['', '{broken', 'null', '{"models":{}}']) {
    writeFileSync(path, invalid);
    assert.deepEqual(read(), []);
  }
  const fallback = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const first = {
    slug: 'first', display_name: 'First model', description: 'Fast', default_reasoning_level: 'low',
    supported_reasoning_levels: ['none', { effort: 'max' }, 'max', 'ultra', 'unknown', '', null],
    visibility: 'list', priority: 2,
  };
  writeFileSync(path, JSON.stringify({
    models: [
      { slug: 'last', visibility: 'list' },
      { slug: 'hidden', priority: 1, visibility: 'hide' },
      { ...first, display_name: 'Duplicate', priority: 3 },
      null,
      { slug: ' ', visibility: 'list' },
      first,
    ],
  }));
  assert.deepEqual(read(), [
    {
      slug: 'first',
      display_name: 'First model',
      description: 'Fast',
      default_reasoning_level: 'low',
      supported_reasoning_levels: ['none', 'max', 'ultra'],
    },
    { slug: 'last', display_name: 'last', supported_reasoning_levels: fallback },
  ]);
  writeFileSync(path, JSON.stringify({ models: [{ slug: 'legacy' }, { slug: 9, visibility: 'list' }] }));
  assert.deepEqual(readCodexModelsCatalog(path), [
    { slug: 'legacy', display_name: 'legacy', supported_reasoning_levels: fallback },
  ]);
});

test('parseCodexTomlTopLevel reads only top-level model and model_reasoning_effort', () => {
  const sample = [
    '# global comment',
    'model_reasoning_effort = "high" # inline comment',
    "model = 'gpt-5.4'",
    '',
    '[profiles.fast]',
    'model = "should-ignore-section"',
    'model_reasoning_effort = "minimal"',
  ].join('\n');

  const parsed = parseCodexTomlTopLevel(sample);
  assert.equal(parsed.model, 'gpt-5.4');
  assert.equal(parsed.model_reasoning_effort, 'high');
});

test('decodeProcessOutput handles UTF-16LE without BOM from a Windows CLI', () => {
  const chineseMsg = '找不到 Codex CLI。';
  const raw = Buffer.from(chineseMsg + '\r\n', 'utf16le');
  assert.equal(decodeProcessOutput(raw).trim(), chineseMsg);

  const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Linux version 6\r\n', 'utf16le')]);
  assert.equal(decodeProcessOutput(withBom).trim(), 'Linux version 6');
});

test('resolveBackendBinary respects managed node_modules/.bin and env overrides', async (t) => {
  const sb = createSandbox('agy-doctor-bin-');
  t.after(() => sb.cleanup());

  const binDir = join(sb.root, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const fakeCodex = join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  writeFileSync(fakeCodex, '@echo codex-cli 0.169.0\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(fakeCodex, 0o755);

  const resolved = resolveBackendBinary('codex', {
    dataDir: sb.dataDir,
    pluginRoot: sb.pluginRoot,
    env: { ...process.env, AGY_HUB_CODEX_BIN: fakeCodex },
  });
  assert.equal(resolved.found, true);
  assert.equal(resolved.source, 'env');
  assert.equal(resolved.bin, fakeCodex);
});

test('runDoctor executes dual-backend diagnostics within 2000ms budget and caches results', async (t) => {
  const sb = createSandbox('agy-doctor-host-');
  t.after(() => sb.cleanup());
  invalidateDoctorCache();

  const fakeDir = mkdtempSync(join(sb.root, 'shims-'));
  const codexShim = join(fakeDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const dshShim = join(fakeDir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  writeFileSync(
    codexShim,
    process.platform === 'win32'
      ? '@echo off\r\nif "%1"=="--version" (echo codex-cli 0.169.0& exit /b 0)\r\necho Logged in >&2\r\nexit /b 0\r\n'
      : '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "codex-cli 0.169.0"; exit 0; fi\necho "Logged in" >&2\n',
    'utf8',
  );
  writeFileSync(
    dshShim,
    process.platform === 'win32'
      ? '@echo off\r\necho dsh 1.2.0\r\nexit /b 0\r\n'
      : '#!/usr/bin/env bash\necho "dsh 1.2.0"\n',
    'utf8',
  );
  if (process.platform !== 'win32') {
    chmodSync(codexShim, 0o755);
    chmodSync(dshShim, 0o755);
  }

  const t0 = Date.now();
  const report = await runDoctor({
    dataDir: sb.dataDir,
    pluginRoot: sb.pluginRoot,
    env: {
      ...process.env,
      CODEX_HOME: sb.codexHome,
      AGY_HUB_CODEX_BIN: codexShim,
      AGY_HUB_DSH_BIN: dshShim,
      AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
    },
    forceRefresh: true,
    skipAuthProbe: true,
  });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 2000, `Expected runDoctor < 2000ms, got ${elapsed}ms`);
  assert.ok(report.latency_ms < 2000, `Expected report.latency_ms < 2000ms, got ${report.latency_ms}ms`);
  assert.equal(report.mode, process.platform === 'win32' ? 'windows' : 'posix');
  assert.equal(report.data_dir, sb.dataDir);
  assert.equal(report.hook.name, 'agy-hub-path-guard');
  assert.equal(report.hook.enabled, false);
  assert.equal(report.codex_cli.found, true);
  assert.equal(report.dsh_cli?.found, true);
  assert.equal(report.quota_guard, null);

  // Cached hit should return identical report reference
  const cached = await runDoctor({
    dataDir: sb.dataDir,
    pluginRoot: sb.pluginRoot,
    env: { ...process.env, AGY_HUB_DISABLE_UPSTREAM_CHECK: '1' },
  });
  assert.equal(cached.checked_at, report.checked_at);
});
