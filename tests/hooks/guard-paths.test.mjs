import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveResponsibilities } from '../../dist/core/responsibilities.js';
import { evaluateHookPayload } from '../../dist/hooks/guard-paths.js';

test('agy-hub-path-guard enforces strict_guard globs from responsibilities.json', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  saveResponsibilities(dataDir, pluginRoot, {
    schema_version: 1,
    preset: 'custom',
    default_delegation_model: 'flash_lite',
    default_wait_mode: 'native_wait',
    fallback_owner: 'antigravity',
    updated_at: new Date().toISOString(),
    rules: [
      {
        id: 'backend-strict',
        name: 'Backend Core',
        enabled: true,
        priority: 10,
        match_description: 'Core TS modules',
        path_globs: ['src/core/**'],
        owner: 'subagent',
        backend: 'codex',
        gateway_id: '',
        model: '',
        sandbox: 'workspace-write',
        reasoning_effort: 'high',
        strict_guard: true,
        notes: '',
      },
    ],
  });

  // Read operations allowed everywhere
  const readRes = evaluateHookPayload(
    { toolCall: { name: 'read_file', args: { path: 'src/core/config.ts' } } },
    { dataDir },
  );
  assert.equal(readRes.decision, 'allow');

  // Direct edits in strict_guard glob denied
  const denyEdit = evaluateHookPayload(
    { toolCall: { name: 'write_to_file', args: { TargetFile: 'src/core/config.ts' } } },
    { dataDir },
  );
  assert.equal(denyEdit.decision, 'deny');
  assert.match(denyEdit.reason, /agy-hub-path-guard/i);

  // Direct edits outside strict_guard globs (e.g. frontend web UI) allowed
  const allowUi = evaluateHookPayload(
    { toolCall: { name: 'write_to_file', args: { TargetFile: 'sidecars/agy-hub/web/app.ts' } } },
    { dataDir },
  );
  assert.equal(allowUi.decision, 'allow');
});
