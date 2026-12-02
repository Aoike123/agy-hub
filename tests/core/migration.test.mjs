import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateFromLegacyAgyCodex } from '../../dist/core/migration.js';

test('migrateFromLegacyAgyCodex migrates legacy agy-codex artifacts idempotently', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-mig-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const legacyDir = join(root, 'agy-codex');
  const targetDir = join(root, 'agy-hub');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(join(legacyDir, 'runs'), { recursive: true });
  mkdirSync(join(pluginRoot, 'rules'), { recursive: true });
  writeFileSync(
    join(pluginRoot, 'rules', 'AGENTS.md'),
    '# Rules\n<!-- agy-hub:responsibilities:start -->\nplaceholder\n<!-- agy-hub:responsibilities:end -->\n',
    'utf8',
  );
  writeFileSync(join(legacyDir, 'history.jsonl'), '{"run_id":"r-1","status":"completed"}\n', 'utf8');
  writeFileSync(join(legacyDir, 'runs', 'r-1.jsonl'), '{"seq":1,"kind":"message","text":"ok"}\n', 'utf8');
  writeFileSync(
    join(legacyDir, 'config.json'),
    JSON.stringify({ schema_version: 1, default_model: 'gpt-5.4', guard_dirs: ['backend'] }),
    'utf8',
  );
  writeFileSync(
    join(legacyDir, 'quota-guard.json'),
    JSON.stringify({ paused: false, resets_at: 0 }),
    'utf8',
  );

  const first = migrateFromLegacyAgyCodex({
    legacyDataDir: legacyDir,
    targetDataDir: targetDir,
    pluginRoot,
  });

  assert.equal(first.migrated, true);
  assert.equal(first.already_migrated, false);
  assert.equal(first.legacy_found, true);
  assert.equal(first.copied_history, true);
  assert.equal(first.copied_runs, 1);
  assert.equal(first.copied_config, true);
  assert.equal(first.copied_quota_guard, true);
  assert.equal(existsSync(join(targetDir, 'history.jsonl')), true);
  assert.equal(existsSync(join(targetDir, 'runs', 'r-1.jsonl')), true);
  assert.equal(existsSync(join(targetDir, 'responsibilities.json')), true);
  assert.equal(existsSync(join(targetDir, 'config.json')), true);

  // Add sentinel modification and confirm second call is a no-op
  writeFileSync(join(targetDir, 'history.jsonl'), '{"run_id":"r-1"}\n{"run_id":"r-2"}\n', 'utf8');
  const second = migrateFromLegacyAgyCodex({
    legacyDataDir: legacyDir,
    targetDataDir: targetDir,
    pluginRoot,
  });
  assert.equal(second.already_migrated, true);
  assert.equal(second.migrated, false);
  const content = readFileSync(join(targetDir, 'history.jsonl'), 'utf8');
  assert.match(content, /r-2/);
});
