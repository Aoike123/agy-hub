import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteGatewayProfile,
  listMaskedGateways,
  redactSecrets,
  resolveRoute,
  saveGatewayProfile,
  setDefaultGateway,
  testGateway,
} from '../../dist/core/gateways.js';
import { DEFAULT_RUNTIME_CONFIG } from '../../dist/core/config.js';

test('gateways CRUD, masking, secret redaction, routing & connectivity test', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-gw-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const secret = 'sk-super-secret-token-123456';
  saveGatewayProfile(root, {
    id: 'ds-gateway',
    name: 'DeepSeek Completions',
    protocol: 'openai-completions',
    base_url: `http://127.0.0.1:${port}/v1`,
    auth_type: 'secret',
    secret_ref: 'ds-gateway',
    default_model: 'deepseek-chat',
    models: ['deepseek-chat'],
    preferred_backend: 'dsh',
    enabled: true,
    api_key: secret,
  });

  // Secrets stored separately and masked in listings
  const secretsRaw = readFileSync(join(root, 'secrets.json'), 'utf8');
  assert.ok(secretsRaw.includes(secret));
  const list = listMaskedGateways(root);
  const gw = list.gateways.find((g) => g.id === 'ds-gateway');
  assert.ok(gw);
  assert.equal(gw.has_secret, true);
  assert.ok(!gw.secret_masked.includes('123456') || gw.secret_masked.includes('••••'));
  const redacted = redactSecrets(`Authorization: Bearer ${secret}`, root);
  assert.equal(redacted.includes(secret), false);
  assert.match(redacted, /sk-s\*\*\*\*3456/);

  // Save without api_key preserves existing secret
  saveGatewayProfile(root, {
    id: 'ds-gateway',
    name: 'DeepSeek Updated',
    protocol: 'openai-completions',
    base_url: `http://127.0.0.1:${port}/v1`,
    auth_type: 'secret',
    secret_ref: 'ds-gateway',
    default_model: 'deepseek-reasoner',
    models: ['deepseek-reasoner'],
    preferred_backend: 'dsh',
    enabled: true,
  });
  assert.ok(readFileSync(join(root, 'secrets.json'), 'utf8').includes(secret));

  // Auto routing picks DSH for openai-completions, and rejects forcing Codex on openai-completions
  setDefaultGateway(root, 'ds-gateway');
  const autoRoute = resolveRoute({ dataDir: root, config: { ...DEFAULT_RUNTIME_CONFIG, default_gateway_id: 'ds-gateway' } });
  assert.equal(autoRoute.backend, 'dsh');
  assert.throws(
    () => resolveRoute({
      dataDir: root,
      requestedBackend: 'codex',
      requestedGatewayId: 'ds-gateway',
      config: DEFAULT_RUNTIME_CONFIG,
    }),
    /does not support "openai-completions"/i,
  );

  // Test gateway against mock HTTP server
  const probe = await testGateway(root, 'ds-gateway');
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.models, ['deepseek-chat', 'deepseek-reasoner']);

  // Cannot delete active codex-native built-in if requested, can delete ds-gateway
  deleteGatewayProfile(root, 'ds-gateway');
  const afterDel = listMaskedGateways(root);
  assert.equal(afterDel.gateways.some((g) => g.id === 'ds-gateway'), false);
});
