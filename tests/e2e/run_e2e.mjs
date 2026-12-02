#!/usr/bin/env node
/**
 * Agy Hub Pure-Node End-to-End Verification Suite
 * Covers:
 *  1. Legacy agy-codex -> agy-hub idempotent migration via dist/cli.mjs migrate
 *  2. MCP stdio server (dist/mcp/server.mjs) + fake codex/dsh shims + dist/cli.mjs wait zero-poll wakeup
 *  3. Sidecar HTTP server (/, /app.js, /api/doctor, /api/responsibilities/preset, /api/gateways/save+test,
 *     /api/runtimes/check against mock npm dist-tags, /api/action/direct, /api/stats)
 *  4. Hook CLI (dist/hooks/guard-paths.mjs) stdin/stdout allow & deny enforcement
 *  5. Release build (scripts/dist/build-release.mjs) cleanliness check + install.ps1 -DryRun -Local
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSidecar } from '../../sidecars/agy-hub/tests/helpers/sidecar-harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

function writeShim(binDir, name, scriptBody) {
  const jsPath = join(binDir, `${name}-shim.mjs`);
  writeFileSync(jsPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(binDir, name);
  writeFileSync(shPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

class McpStdioClient {
  constructor(proc) {
    this.proc = proc;
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`MCP RPC timeout waiting for ${method}`));
      }, 20000);
      this.pending.set(id, { resolve: resolveReq, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
}

async function startMockServers() {
  const mockRegistry = createServer((req, res) => {
    const url = req.url || '';
    if (url.includes('/-/package/@openai%2Fcodex/dist-tags') || url.includes('/-/package/@openai/codex/dist-tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '9.1.0' }));
      return;
    }
    if (url.includes('/-/package/@deepseek-ai%2Fdsh-headless/dist-tags') || url.includes('/-/package/@deepseek-ai/dsh-headless/dist-tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '2.3.4' }));
      return;
    }
    if (url.includes('/-/package/@deepseek-ai%2Fdsh/dist-tags') || url.includes('/-/package/@deepseek-ai/dsh/dist-tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '2.3.4' }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const mockGateway = createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if ((req.url || '').includes('/models')) {
      if (auth !== 'Bearer sk-e2e-gateway-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await Promise.all([
    new Promise((r) => mockRegistry.listen(0, '127.0.0.1', r)),
    new Promise((r) => mockGateway.listen(0, '127.0.0.1', r)),
  ]);
  const regAddr = mockRegistry.address();
  const gwAddr = mockGateway.address();
  return {
    registryUrl: `http://127.0.0.1:${regAddr.port}`,
    gatewayUrl: `http://127.0.0.1:${gwAddr.port}/v1`,
    close: async () => {
      await Promise.all([
        new Promise((r) => mockRegistry.close(r)),
        new Promise((r) => mockGateway.close(r)),
      ]);
    },
  };
}

async function scenario1Migration(root, envBase) {
  console.log('[E2E 1/5] Legacy agy-codex -> agy-hub migration via dist/cli.mjs migrate ...');
  const legacyDir = join(root, 'legacy-agy-codex');
  const dataDir = join(root, 'data');
  mkdirSync(join(legacyDir, 'runs'), { recursive: true });
  writeFileSync(
    join(legacyDir, 'config.json'),
    JSON.stringify({ schema_version: 1, default_model: 'gpt-5.4', delegation_preference: 'aggressive', guard_dirs: ['src/core'] }),
    'utf8',
  );
  writeFileSync(
    join(legacyDir, 'history.jsonl'),
    JSON.stringify({ schema_version: 1, event: 'run.finished', run_id: 'legacy-run-1', status: 'completed', timestamp: '2026-11-28T00:00:00Z' }) + '\n',
    'utf8',
  );
  writeFileSync(join(legacyDir, 'runs', 'legacy-run-1.jsonl'), '{"type":"result"}\n', 'utf8');

  const out = execFileSync(process.execPath, [join(REPO_ROOT, 'dist', 'cli.mjs'), 'migrate'], {
    env: {
      ...envBase,
      AGY_HUB_DATA_DIR: dataDir,
      AGY_HUB_LEGACY_DATA_DIR: legacyDir,
    },
    encoding: 'utf8',
  });
  const report = JSON.parse(out);
  assert.equal(report.migrated, true);
  assert.equal(existsSync(join(dataDir, 'config.json')), true);
  assert.equal(existsSync(join(dataDir, 'responsibilities.json')), true);
  assert.equal(existsSync(join(dataDir, 'runs', 'legacy-run-1.jsonl')), true);
  const migratedResp = JSON.parse(readFileSync(join(dataDir, 'responsibilities.json'), 'utf8'));
  assert.equal(migratedResp.preset, 'max-offload');
  assert.ok(readFileSync(join(dataDir, 'history.jsonl'), 'utf8').includes('legacy-run-1'));
}

async function scenario2McpAndWait(root, envBase) {
  console.log('[E2E 2/5] MCP stdio server (codex + dsh shims) + dist/cli.mjs wait ...');
  const workDir = join(root, 'workspace');
  mkdirSync(workDir, { recursive: true });

  const mcpProc = spawn(process.execPath, [join(REPO_ROOT, 'dist', 'mcp', 'server.mjs')], {
    cwd: workDir,
    env: envBase,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const client = new McpStdioClient(mcpProc);
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'agy-hub-e2e', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'agy-hub');

    const tools = await client.request('tools/list', {});
    const toolNames = tools.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ['delegate', 'delegate_doctor', 'delegate_start', 'delegate_stats', 'delegate_wait']);

    const { saveGatewayProfile } = await import('../../dist/core/gateways.js');
    saveGatewayProfile(envBase.AGY_HUB_DATA_DIR, {
      id: 'e2e-dsh-secret-gw',
      name: 'E2E DSH Gateway',
      protocol: 'openai-completions',
      base_url: 'https://api.deepseek.com/v1',
      auth_type: 'secret',
      secret_ref: 'e2e-dsh-secret-gw',
      default_model: 'deepseek-chat',
      models: ['deepseek-chat'],
      preferred_backend: 'dsh',
      enabled: true,
      api_key: 'sk-e2e-leak-secret',
    });

    // Async launch via delegate_start (dsh) -> wait wakes cleanly, truncates, redacts secrets
    const launched = await client.request('tools/call', {
      name: 'delegate_start',
      arguments: {
        prompt: 'Run headless DSH analysis',
        cd: workDir,
        backend: 'dsh',
        gateway: 'e2e-dsh-secret-gw',
      },
    });
    const launchData = JSON.parse(launched.result.content[0].text);
    assert.equal(launchData.success, true);
    assert.ok(launchData.run_id);

    const waitOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'dist', 'cli.mjs'), 'wait', launchData.run_id, '--timeout', '20', '--poll-ms', '80'],
      { env: envBase, encoding: 'utf8' },
    );
    const waited = JSON.parse(waitOut);
    assert.equal(waited.success, true);
    assert.equal(waited.backend, 'dsh');
    assert.equal(waited.truncated, true);
    assert.ok(waited.agent_messages.length < 2000);
    assert.ok(waited.agent_messages.includes('[truncated'));
    assert.equal(waited.agent_messages.includes('sk-e2e-leak-secret'), false);

    // Sync launch via delegate (codex)
    const syncCodex = await client.request('tools/call', {
      name: 'delegate',
      arguments: {
        prompt: 'Inspect core module',
        cd: workDir,
        backend: 'codex',
      },
    });
    const syncData = JSON.parse(syncCodex.result.content[0].text);
    assert.equal(syncData.success, true);
    assert.equal(syncData.backend, 'codex');
    assert.match(syncData.agent_messages, /codex-e2e-ok/);
  } finally {
    mcpProc.kill();
  }
}

async function scenario3SidecarHttp(root, pluginRoot, envBase, registryUrl, gatewayUrl) {
  console.log('[E2E 3/5] Sidecar HTTP server + Roles + Gateways + Runtimes + Direct Composer ...');
  const workDir = join(root, 'workspace');
  const api = await startSidecar({
    captureLaunches: false,
    env: {
      ...envBase,
      AGY_HUB_PLUGIN_ROOT: pluginRoot,
      AGY_HUB_DISABLE_UPSTREAM_CHECK: '0',
      NPM_CONFIG_REGISTRY: registryUrl,
      npm_config_registry: registryUrl,
    },
  });

  try {
    const htmlRes = await api.request('/', { method: 'GET' });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.text(), /Agy Hub/);

    const appJsRes = await api.request('/app.js', { method: 'GET' });
    assert.equal(appJsRes.status, 200);
    assert.ok(appJsRes.text().length > 10_000);

    const docRes = await api.getJson('/api/doctor');
    assert.equal(docRes.status, 200);
    assert.equal(docRes.data.ok, true);
    assert.equal(docRes.data.backends.codex.found, true);
    assert.equal(docRes.data.backends.codex.authenticated, true);
    assert.equal(docRes.data.backends.dsh.found, true);
    assert.equal(docRes.data.backends.dsh.authenticated, true);

    // Apply responsibility preset -> verify rules/AGENTS.md updated
    const presetRes = await api.postJson('/api/responsibilities/preset', { preset: 'dual-engine' });
    assert.equal(presetRes.status, 200);
    assert.equal(presetRes.data.ok, true);
    assert.equal(presetRes.data.config.preset, 'dual-engine');
    const agentsMd = readFileSync(join(pluginRoot, 'rules', 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /agy-hub:responsibilities:start/);
    assert.match(agentsMd, /backend-dsh|Dual-Engine/);

    // Save custom OpenAI-compatible gateway + test connectivity against mock gateway
    const gwSave = await api.postJson('/api/gateways/save', {
      id: 'e2e-ds',
      name: 'E2E DeepSeek Mock',
      protocol: 'openai-completions',
      base_url: gatewayUrl,
      auth_type: 'secret',
      secret_ref: 'e2e-ds',
      default_model: 'deepseek-chat',
      models: ['deepseek-chat'],
      preferred_backend: 'dsh',
      enabled: true,
      api_key: 'sk-e2e-gateway-secret',
    });
    assert.equal(gwSave.status, 200);
    assert.equal(gwSave.data.ok, true);
    assert.equal(gwSave.data.saved.has_secret, true);

    const gwTest = await api.postJson('/api/gateways/test', { id: 'e2e-ds' });
    assert.equal(gwTest.status, 200);
    assert.equal(gwTest.data.ok, true);

    // Check upstream runtimes against mock npm registry
    const rtCheck = await api.postJson('/api/runtimes/check', {});
    assert.equal(rtCheck.status, 200);
    assert.equal(rtCheck.data.ok, true);
    assert.equal(rtCheck.data.backends.codex.latest_version, '9.1.0');
    assert.equal(rtCheck.data.backends.dsh.latest_version, '2.3.4');

    // Direct composer launch + wait until real worker completes
    const directRes = await api.postJson('/api/action/direct', {
      prompt: 'Direct E2E task via gateway',
      cd: workDir,
      backend: 'dsh',
      gateway_id: 'e2e-ds',
      model: 'deepseek-chat',
    });
    assert.equal(directRes.status, 200);
    assert.equal(directRes.data.ok, true);
    assert.ok(directRes.data.run_id);

    const directWaitOut = execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'dist', 'cli.mjs'), 'wait', directRes.data.run_id, '--timeout', '20', '--poll-ms', '80'],
      { env: envBase, encoding: 'utf8' },
    );
    const directWaited = JSON.parse(directWaitOut);
    assert.equal(directWaited.success, true);

    const statsRes = await api.getJson('/api/stats?window=all');
    assert.equal(statsRes.status, 200);
    assert.ok(statsRes.data.total_calls >= 3, `Expected total_calls >= 3, got ${JSON.stringify(statsRes.data)}`);
  } finally {
    await api.stop();
  }
}

async function scenario4HookCli(envBase) {
  console.log('[E2E 4/5] Hook CLI dist/hooks/guard-paths.mjs stdin/stdout allow & deny ...');
  const denyRun = spawnSync(process.execPath, [join(REPO_ROOT, 'dist', 'hooks', 'guard-paths.mjs')], {
    input: JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: 'backend/service.ts' } } }),
    env: envBase,
    encoding: 'utf8',
  });
  assert.equal(denyRun.status, 0);
  const denyJson = JSON.parse(denyRun.stdout.trim());
  assert.equal(denyJson.decision, 'deny');
  assert.match(denyJson.reason, /agy-hub-path-guard/);

  const allowRun = spawnSync(process.execPath, [join(REPO_ROOT, 'dist', 'hooks', 'guard-paths.mjs')], {
    input: JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: 'docs/README_EN.md' } } }),
    env: envBase,
    encoding: 'utf8',
  });
  assert.equal(allowRun.status, 0);
  const allowJson = JSON.parse(allowRun.stdout.trim());
  assert.equal(allowJson.decision, 'allow');
}

async function scenario5ReleaseAndInstaller(root) {
  console.log('[E2E 5/5] Release build ZIP verification + install.ps1 -DryRun -Local ...');
  const outDir = join(root, 'release-out');
  execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'dist', 'build-release.mjs'), '--out-dir', outDir], {
    cwd: REPO_ROOT,
    stdio: 'pipe',
  });
  const zipPath = join(outDir, 'agy-hub.zip');
  assert.equal(existsSync(zipPath), true);
  assert.equal(existsSync(join(outDir, 'SHA256SUMS.txt')), true);

  if (process.platform === 'win32') {
    const zipList = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}'); $z.Entries | ForEach-Object { $_.FullName }; $z.Dispose()`,
      ],
      { encoding: 'utf8' },
    );
    assert.match(zipList, /agy-hub\/plugin\.json/);
    assert.equal(zipList.includes('.py'), false);
    assert.equal(/agy-hub\/agents\/.+\.md/i.test(zipList), false);

    const psDryRun = execFileSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO_ROOT, 'scripts', 'install.ps1'), '-DryRun', '-Local'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.match(psDryRun, /DRYRUN|agy-hub/i);
  }
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-e2e-'));
  const mockServers = await startMockServers();
  try {
    const binDir = join(root, 'bin');
    const codexHome = join(root, 'codex-home');
    const pluginRoot = join(root, 'plugin-root');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(pluginRoot, 'rules'), { recursive: true });
    cpSync(join(REPO_ROOT, 'plugin.json'), join(pluginRoot, 'plugin.json'));
    cpSync(join(REPO_ROOT, 'backends.manifest.json'), join(pluginRoot, 'backends.manifest.json'));
    cpSync(join(REPO_ROOT, 'hooks.json'), join(pluginRoot, 'hooks.json'));
    cpSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), join(pluginRoot, 'rules', 'AGENTS.md'));
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(join(REPO_ROOT, 'bin'), join(pluginRoot, 'bin'), linkType);
    symlinkSync(join(REPO_ROOT, 'dist'), join(pluginRoot, 'dist'), linkType);

    const fakeCodex = writeShim(
      binDir,
      'codex',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('codex-cli 0.169.0'); process.exit(0); }
      if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in via API key'); process.exit(0); }
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-e2e-1' }));
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'codex-e2e-ok' } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 25 } }));
      `,
    );

    const fakeDsh = writeShim(
      binDir,
      'dsh',
      `
      const args = process.argv.slice(2);
      if (args.includes('--version')) { console.log('2.0.0'); process.exit(0); }
      const longMsg = 'DSH-E2E:' + 'a'.repeat(2200) + ' sk-e2e-leak-secret';
      console.log(JSON.stringify({ type: 'session.started', session_id: 'dsh-sess-e2e-1' }));
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'message', role: 'assistant', text: longMsg, is_final: true }));
        console.log(JSON.stringify({ type: 'usage', input_tokens: 80, output_tokens: 40 }));
      }, 150);
      `,
    );

    const envBase = {
      ...process.env,
      AGY_HUB_DATA_DIR: join(root, 'data'),
      AGY_HUB_PLUGIN_ROOT: pluginRoot,
      AGY_HUB_CODEX_BIN: fakeCodex,
      AGY_HUB_DSH_BIN: fakeDsh,
      CODEX_HOME: codexHome,
    };

    await scenario1Migration(root, envBase);
    await scenario2McpAndWait(root, envBase);
    await scenario3SidecarHttp(root, pluginRoot, envBase, mockServers.registryUrl, mockServers.gatewayUrl);
    await scenario4HookCli(envBase);
    await scenario5ReleaseAndInstaller(root);

    console.log('ALL 5 AGY-HUB E2E SCENARIOS PASSED.');
  } finally {
    await mockServers.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
