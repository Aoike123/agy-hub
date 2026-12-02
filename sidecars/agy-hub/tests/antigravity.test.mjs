import assert from 'node:assert/strict';
import { readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveAntigravityConversations } from '../dist/antigravity.js';
import { createSandbox } from './helpers/sidecar-harness.mjs';

test('deleted conversations retain SDK titles, project and root links after restart', async t => {
  const sb = createSandbox();
  t.after(() => sb.cleanup());
  const options = { dataDir: sb.dataDir, env: { AGY_CODEX_ANTIGRAVITY_DIR: 'off' } };
  const source = join(sb.dataDir, 'conversations.json');
  const path = join(sb.dataDir, 'conversation-cache.json');
  writeFileSync(source, JSON.stringify({
    middle: { parent_conversation_id: 'root' }, root: { title: 'Root chat', project_name: 'Project' },
  }));
  const original = await resolveAntigravityConversations(['child', 'untitled'], {
    ...options, getMetadata: id => id === 'child' ? { title: 'Child chat', parentConversationId: 'middle' } : null,
  });
  assert.deepEqual(original.child, { conversation_id: 'child', title: 'Child chat', project_name: 'Project',
    parent_conversation_id: 'middle', root_conversation_id: 'root', is_subagent: true });
  assert.equal(original.root.title, 'Root chat');
  const entries = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(entries).sort(), ['child', 'root']);
  assert.ok(Number.isFinite(entries.child.updated_at));
  utimesSync(path, 1, 1);
  unlinkSync(source);
  const { resolveAntigravityConversations: coldRead } = await import('../dist/antigravity.js?deleted');
  assert.deepEqual(await coldRead(['child', 'untitled'], { ...options, getMetadata: () => null }), original);
  assert.equal(statSync(path).mtimeMs, 1000);
  writeFileSync(source, JSON.stringify({ root: { title: 'Renamed', project_name: 'Project' } }));
  assert.equal((await coldRead(['child'], options)).root.title, 'Renamed');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).root.title, 'Renamed');
  utimesSync(path, 1, 1);
  await coldRead(['root'], options);
  assert.equal(statSync(path).mtimeMs, 1000);
});

test('conversation cache evicts the oldest metadata update at 2000 titles', async t => {
  const sb = createSandbox();
  t.after(() => sb.cleanup());
  const options = { dataDir: sb.dataDir, env: { AGY_CODEX_ANTIGRAVITY_DIR: 'off' } };
  const path = join(sb.dataDir, 'conversation-cache.json');
  const entries = Array.from({ length: 2000 }, (_, i) => {
    const cid = 'cid-' + i;
    return [cid, { conversation_id: cid, title: cid, project_name: '', parent_conversation_id: '',
      root_conversation_id: cid, is_subagent: false, updated_at: 2000 - i }];
  });
  writeFileSync(path, JSON.stringify(Object.fromEntries(entries)));
  await resolveAntigravityConversations(['new'], { ...options, getMetadata: () => ({ title: 'New chat' }) });
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(Object.keys(saved).length, 2000);
  assert.equal(saved.new.title, 'New chat');
  assert.equal(saved['cid-1999'], undefined);
  assert.deepEqual(saved['cid-0'], entries[0][1]);
});
