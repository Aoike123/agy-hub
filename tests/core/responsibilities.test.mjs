import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyResponsibilityPreset,
  buildPresetConfig,
  collectStrictGuardPatterns,
  loadResponsibilities,
  RESPONSIBILITIES_END_MARKER,
  RESPONSIBILITIES_START_MARKER,
  saveResponsibilities,
} from '../../dist/core/responsibilities.js';

test('responsibilities presets, custom CRUD compilation to AGENTS.md, and guard glob sync', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-resp-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(join(pluginRoot, 'rules'), { recursive: true });
  writeFileSync(
    join(pluginRoot, 'rules', 'AGENTS.md'),
    [
      '# Header Preserved',
      '',
      RESPONSIBILITIES_START_MARKER,
      'old content',
      RESPONSIBILITIES_END_MARKER,
      '',
      '# Footer Preserved',
    ].join('\n'),
    'utf8',
  );

  for (const preset of ['balanced', 'max-offload', 'conservative', 'dual-engine']) {
    const cfg = buildPresetConfig(preset);
    assert.equal(cfg.preset, preset);
    assert.ok(cfg.rules.length >= 2);
  }

  const applied = applyResponsibilityPreset(dataDir, pluginRoot, 'dual-engine');
  assert.equal(applied.preset, 'dual-engine');
  const agentsMd = readFileSync(join(pluginRoot, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /# Header Preserved/);
  assert.match(agentsMd, /# Footer Preserved/);
  assert.ok(!agentsMd.includes('old content'));
  assert.match(agentsMd, /\| ID \|/);

  // Save custom rules with strict_guard globs
  const custom = saveResponsibilities(dataDir, pluginRoot, {
    ...applied,
    preset: 'custom',
    default_delegation_model: 'flash_lite',
    default_wait_mode: 'native_wait',
    rules: [
      ...applied.rules,
      {
        id: 'payments-core',
        name: 'Payments Core',
        enabled: true,
        priority: 5,
        match_description: 'Payment ledger & webhooks',
        path_globs: ['services/payments/**'],
        owner: 'subagent',
        backend: 'dsh',
        gateway_id: 'deepseek-gateway',
        model: 'deepseek-reasoner',
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: true,
        notes: 'Use DSH engine',
      },
    ],
  });

  const reloaded = loadResponsibilities(dataDir);
  assert.equal(reloaded.preset, 'custom');
  assert.equal(reloaded.rules[0].id, 'payments-core');
  assert.ok(custom.rules.some((r) => r.id === 'payments-core'));

  const compiled = readFileSync(join(pluginRoot, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(compiled, /Payments Core/);
  assert.match(compiled, /services\/payments\/\*\*/);

  const globs = collectStrictGuardPatterns(dataDir, []);
  assert.ok(globs.includes('services/payments/**'));
});
