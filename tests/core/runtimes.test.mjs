import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installOrUpgradeBackend } from '../../dist/core/runtimes.js';
import { checkAllRuntimesStatus, resolveNpmRegistry } from '../../dist/core/runtime-updater.js';

test('runtime updater checks npm dist-tags respecting mirror and installs minimal DSH without backup', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-hub-rt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, 'data');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(
    join(pluginRoot, 'backends.manifest.json'),
    JSON.stringify({
      schema_version: 1,
      backends: {
        codex: {
          display_name: 'OpenAI Codex CLI',
          install_kind: 'npm',
          package: '@openai/codex',
          extra_packages: [],
          npm_install_flags: ['--no-audit', '--no-fund'],
          dist_tag: 'latest',
          upstream_check: {
            kind: 'npm-dist-tags',
            packages: ['@openai/codex'],
            github_repo: 'openai/codex',
          },
          bin_name: 'codex',
          supported_protocols: ['native-oauth', 'openai-responses'],
        },
        dsh: {
          display_name: 'Minimal DSH CLI',
          install_kind: 'npm',
          package: '@deepseek-ai/dsh',
          extra_packages: ['@deepseek-ai/dsh-headless'],
          profile: 'headless',
          npm_install_flags: ['--omit=optional', '--no-audit', '--no-fund'],
          dist_tag: 'latest',
          upstream_check: {
            kind: 'npm-dist-tags',
            packages: ['@deepseek-ai/dsh', '@deepseek-ai/dsh-headless'],
            github_repo: 'deepseek-ai/deepseek-harness',
          },
          bin_name: 'dsh',
          supported_protocols: ['openai-responses', 'openai-completions', 'anthropic-messages'],
        },
      },
    }),
    'utf8',
  );

  // Pre-seed managed old versions of DSH dual packages + stale .bak check
  const dshPrefix = join(dataDir, 'runtimes', 'dsh');
  const nm = join(dshPrefix, 'node_modules', '@deepseek-ai');
  mkdirSync(join(nm, 'dsh'), { recursive: true });
  mkdirSync(join(nm, 'dsh-headless'), { recursive: true });
  mkdirSync(join(dshPrefix, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(nm, 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0' }), 'utf8');
  writeFileSync(join(nm, 'dsh-headless', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-headless', version: '1.0.0' }), 'utf8');
  const dshBinPath = join(dshPrefix, 'node_modules', '.bin', process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  writeFileSync(dshBinPath, '@echo 1.0.0\n', 'utf8');
  if (process.platform !== 'win32') {
    const { chmodSync } = await import('node:fs');
    chmodSync(dshBinPath, 0o755);
  }

  const srv = createServer((req, res) => {
    if (req.url === '/-/package/@deepseek-ai%2Fdsh/dist-tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '1.0.0' }));
      return;
    }
    if (req.url === '/-/package/@deepseek-ai%2Fdsh-headless/dist-tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '1.1.0' }));
      return;
    }
    if (req.url === '/-/package/@openai%2Fcodex/dist-tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latest: '2.0.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const registry = `http://127.0.0.1:${srv.address().port}`;

  const env = { ...process.env, npm_config_registry: registry, PATH: '' };
  assert.equal(resolveNpmRegistry(env), registry);

  const status = await checkAllRuntimesStatus({ dataDir, pluginRoot, env, force: true });
  assert.equal(status.registry, registry);
  // Even though @deepseek-ai/dsh is 1.0.0 == 1.0.0, headless package update triggers update_available=true!
  assert.equal(status.backends.dsh.found, true);
  assert.equal(status.backends.dsh.update_available, true);

  const capturedCalls = [];
  const res = await installOrUpgradeBackend('dsh', {
    dataDir,
    pluginRoot,
    env,
    runCommand: async (_cmd, args) => {
      capturedCalls.push(args);
      if (args.includes('install')) {
        // Simulate clean npm install creating new bin + package.json without backup
        mkdirSync(join(dshPrefix, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true });
        mkdirSync(join(dshPrefix, 'node_modules', '@deepseek-ai', 'dsh-headless'), { recursive: true });
        mkdirSync(join(dshPrefix, 'node_modules', '.bin'), { recursive: true });
        writeFileSync(join(dshPrefix, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0' }));
        writeFileSync(join(dshPrefix, 'node_modules', '@deepseek-ai', 'dsh-headless', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-headless', version: '1.1.0' }));
        writeFileSync(join(dshPrefix, 'node_modules', '.bin', process.platform === 'win32' ? 'dsh.cmd' : 'dsh'), '@echo 1.1.0\n');
      }
      return {
        exitCode: 0,
        stdout: 'installed',
        stderr: '',
        stdoutBuf: Buffer.from('installed'),
        stderrBuf: Buffer.from(''),
        timedOut: false,
        errorCode: '',
      };
    },
  });

  assert.equal(res.ok, true);
  assert.ok(capturedCalls.length >= 1);
  const npmArgs = capturedCalls[0];
  assert.ok(npmArgs.includes('--omit=optional'));
  assert.ok(npmArgs.includes('@deepseek-ai/dsh@latest'));
  assert.ok(npmArgs.includes('@deepseek-ai/dsh-headless@latest'));
  assert.equal(existsSync(`${dshPrefix}.bak`), false, 'Upgrades must NOT leave backup directories');
});
