const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const test = require('node:test');

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test('direct runs inherit configured permissions and report the resolved gateway while pending', async (t) => {
  const { readPendingRun, startDirectRun } = await import('../sidecars/agy-hub/dist/actions.js');
  const dataDir = tempDir(t);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'read-only' }));
  writeFileSync(join(dataDir, 'gateways.json'), JSON.stringify({
    default_gateway_id: 'local',
    gateways: [{ id: 'local', base_url: 'http://localhost', protocol: 'anthropic-messages', default_model: 'local-model' }],
  }));
  const input = { cd: dataDir, prompt: 'Inspect the workspace' };
  const result = await startDirectRun(dataDir, dataDir, input, async (request) => {
    const pending = readPendingRun(dataDir, request.run_id);
    assert.equal(request.sandbox, '');
    assert.equal(pending.sandbox, 'read-only');
    assert.equal(pending.backend, 'dsh');
    assert.equal(pending.protocol, 'anthropic-messages');
    assert.equal(pending.gateway_id, 'local');
    assert.equal(pending.model, 'local-model');
  });
  assert.equal(result.started, true);
  await startDirectRun(dataDir, dataDir, { ...input, sandbox: 'workspace-write' }, async (request) => {
    assert.equal(readPendingRun(dataDir, request.run_id).sandbox, 'read-only');
  });
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ default_sandbox: 'workspace-write' }));
  await startDirectRun(dataDir, dataDir, { ...input, sandbox: 'read-only' }, async (request) => {
    assert.equal(readPendingRun(dataDir, request.run_id).sandbox, 'read-only');
  });
});

test('saving and deleting a panel default updates the gateway used by the worker', async (t) => {
  const dir = tempDir(t);
  setEnv(t, {
    AGY_HUB_NO_SERVER: '1', AGY_HUB_DISABLE_UPSTREAM_CHECK: '1',
    AGY_HUB_PLUGIN_ROOT: dir, AGY_HUB_DATA_DIR: dir, DSH_HOME: join(dir, 'dsh'),
  });
  const { startSidecarApp } = await import('../sidecars/agy-hub/dist/main.js');
  const { loadRuntimeConfig } = await import('../dist/core/config.js');
  const { resolveRoute } = await import('../dist/core/gateways.js');
  const routes = new Map();
  let app;
  class SidecarApp {
    constructor() { app = this; }
    api(path, handler) { routes.set(path, handler); }
    page() {}
    async run() {}
    async close() {}
  }
  class Response {
    constructor(body, { status }) { this.body = JSON.parse(body); this.status = status; }
  }
  await startSidecarApp(undefined, { SidecarApp, Response });
  t.after(() => app.close());
  async function post(endpoint, body) {
    const response = await routes.get('/api/gateways/' + endpoint)({}, { body });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  }
  const effectiveId = () => resolveRoute({ dataDir: dir, config: loadRuntimeConfig({ dataDir: dir }) }).gateway.id;
  await post('default', { id: 'codex-native' });
  await post('save', { id: 'local', protocol: 'openai-completions', base_url: 'http://localhost', set_default: true });
  assert.equal(effectiveId(), 'local');
  await post('delete', { id: 'local' });
  assert.equal(loadRuntimeConfig({ dataDir: dir }).default_gateway_id, 'codex-native');
  assert.equal(effectiveId(), 'codex-native');
});

test('SDK-only conversations resolve nested ancestors and retain their root title offline', async (t) => {
  const { resolveAntigravityConversations } = await import('../sidecars/agy-hub/dist/antigravity.js');
  const options = { dataDir: tempDir(t), env: { AGY_HUB_ANTIGRAVITY_DIR: 'off' } };
  const metadata = {
    child: { title: 'Child', parentConversationId: 'middle' },
    middle: { title: 'Middle', parentConversationId: 'root' },
    root: { title: 'Original chat', projectName: 'Project' },
  };
  const online = await resolveAntigravityConversations(['child'], { ...options, getMetadata: (id) => metadata[id] });
  const offline = await resolveAntigravityConversations(['child'], options);
  for (const result of [online, offline]) {
    assert.equal(result.child.root_conversation_id, 'root');
    assert.equal(result.child.project_name, 'Project');
    assert.equal(result.root.title, 'Original chat');
  }
});

function installedFixture(dir) {
  const rootDir = join(dir, 'plugin');
  mkdirSync(join(rootDir, 'sidecars', 'agy-hub', 'dist'), { recursive: true });
  writeFileSync(join(rootDir, 'plugin.json'), JSON.stringify({ name: 'agy-hub', version: '1.0.0' }));
  writeFileSync(join(rootDir, 'sidecars', 'agy-hub', 'dist', 'main.mjs'), '');
  return rootDir;
}

test('self-update checks write the cache to the requested data directory', async (t) => {
  const { installReleaseUpdate } = await import('../sidecars/agy-hub/dist/updater.js');
  const dir = tempDir(t);
  const dataDir = join(dir, 'selected');
  setEnv(t, { AGY_HUB_DATA_DIR: join(dir, 'default'), AGY_HUB_NO_UPDATE_CHECK: '0', AGY_HUB_NO_SELF_UPDATE: '0' });
  const result = await installReleaseUpdate({
    rootDir: installedFixture(dir), dataDir, fetchJson: async () => ({ tag_name: 'v1.0.0' }),
  });
  assert.equal(result.updated, false);
  assert.equal(existsSync(join(dataDir, 'update-cache.json')), true);
  assert.equal(existsSync(join(dir, 'default', 'update-cache.json')), false);
});

test('self-update retains the backup when restoring a previous file fails', async (t) => {
  const { installReleaseUpdate } = await import('../sidecars/agy-hub/dist/updater.js');
  const { buildZipBuffer, RUNTIME_FILES } = await import('../scripts/dist/build-release.mjs');
  const dir = tempDir(t);
  setEnv(t, { AGY_HUB_NO_SELF_UPDATE: '0' });
  const rootDir = installedFixture(dir);
  const dataDir = join(dir, 'data');
  const archive = buildZipBuffer([
    ...RUNTIME_FILES, 'dist/mcp/server.mjs', 'dist/cli.mjs', 'dist/hooks/guard-paths.mjs',
    'sidecars/agy-hub/dist/main.mjs', 'sidecars/agy-hub/dist/web/app.js',
  ].map((rel) => ({
    name: 'agy-hub/' + rel,
    data: rel === 'plugin.json' ? JSON.stringify({ name: 'agy-hub', version: '1.1.0' }) : '{}',
  })));
  writeFileSync(join(rootDir, 'mcp_config.json'), 'original settings');
  const sums = Buffer.from(createHash('sha256').update(archive).digest('hex') + '  agy-hub-v1.1.0.zip');
  await assert.rejects(installReleaseUpdate({
    rootDir, dataDir, targetVersion: '1.1.0', fetchBuffer: async (url) => url.endsWith('.zip') ? archive : sums,
    writeFile: (dest, data, seq, rel) => {
      if (rel === 'mcp_config.json') {
        rmSync(dest);
        mkdirSync(dest);
        throw new Error('install interrupted');
      }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    },
  }), /Backups retained/);
  const backup = readdirSync(dataDir).find((name) => name.startsWith('.update-backup-'));
  assert.equal(readFileSync(join(dataDir, backup, 'mcp_config.json'), 'utf8'), 'original settings');
});
