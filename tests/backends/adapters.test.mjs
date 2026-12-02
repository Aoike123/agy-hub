import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexAdapter, createAdapterStreamState, dshAdapter } from '../../dist/backends/index.js';
import { runSubprocess } from '../../dist/core/subprocess.js';

test('codex and minimal dsh adapters enforce isolation, headless flags, and event parsing', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agy-hub-adapters-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  assert.equal(codexAdapter.supportedProtocols.has('native-oauth'), true);
  assert.equal(codexAdapter.supportedProtocols.has('openai-completions'), false);
  assert.equal(dshAdapter.supportedProtocols.has('openai-completions'), true);
  assert.equal(dshAdapter.supportedProtocols.has('anthropic-messages'), true);

  const dshGateway = {
    id: 'ds-gw',
    name: 'DeepSeek',
    protocol: 'openai-completions',
    base_url: 'https://api.deepseek.com/v1',
    auth_type: 'secret',
    secret_ref: 'ds-gw',
    default_model: 'deepseek-chat',
    models: ['deepseek-chat'],
    extra_headers: { 'X-Custom': 'yes' },
    preferred_backend: 'dsh',
    enabled: true,
  };

  const dshPrep = dshAdapter.prepareIsolation({
    dataDir,
    gateway: dshGateway,
    secret: 'sk-test-dsh-secret',
    model: 'deepseek-chat',
    sandbox: 'workspace-write',
    reasoningEffort: 'high',
    baseEnv: { PATH: process.env.PATH || '' },
  });
  assert.ok(existsSync(dshPrep.isolatedHomeDir));
  assert.ok(!dshPrep.env.DEEPSEEK_API_KEY && !dshPrep.env.OPENAI_API_KEY);
  assert.equal(dshPrep.env.DSH_HOME, dshPrep.isolatedHomeDir);
  assert.equal(dshPrep.env.DSH_PROFILE, 'headless');

  const dshCmd = dshAdapter.buildCommand(
    {
      prompt: 'Inspect file',
      cd: dataDir,
      bin: 'dsh',
      sandbox: 'read-only',
      sessionId: '',
      model: 'deepseek-chat',
      reasoningEffort: 'medium',
      reasoningSummary: 'auto',
      skipGitRepoCheck: true,
      yolo: false,
      image: [],
      gateway: dshGateway,
      secret: 'sk-test-dsh-secret',
    },
    dshPrep,
  );
  const profIdx = dshCmd.args.indexOf('--profile');
  assert.ok(profIdx >= 0 && dshCmd.args[profIdx + 1] === 'headless', 'Minimal DSH must run strictly headless');
  assert.ok(!dshCmd.args.includes('web') && !dshCmd.args.includes('desktop'));

  const codexGw = {
    id: 'oa-resp',
    name: 'OpenAI Responses',
    protocol: 'openai-responses',
    base_url: 'https://gw.example.com/v1',
    auth_type: 'secret',
    secret_ref: 'oa-resp',
    default_model: 'gpt-5.4',
    models: ['gpt-5.4'],
    extra_headers: {},
    preferred_backend: 'codex',
    enabled: true,
  };
  const codexPrep = codexAdapter.prepareIsolation({
    dataDir,
    gateway: codexGw,
    secret: 'sk-test-codex-secret',
    model: 'gpt-5.4',
    sandbox: 'workspace-write',
    reasoningEffort: 'high',
    baseEnv: {},
  });
  assert.ok(existsSync(join(codexPrep.isolatedHomeDir, 'config.toml')));
  const toml = readFileSync(join(codexPrep.isolatedHomeDir, 'config.toml'), 'utf8');
  assert.match(toml, /base_url = "https:\/\/gw\.example\.com\/v1"/);

  const streamState = createAdapterStreamState();
  const parsed = codexAdapter.parseStreamLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'm1', type: 'agent_message', text: 'Done!' },
    }),
    streamState,
  );
  assert.deepEqual(parsed.finalMessages, ['Done!']);
});

test('runSubprocess preserves Windows cmd argument boundaries without metacharacter execution', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hub-win-cmd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sentinel = join(dir, 'pwned.txt');
  const scriptPath = join(dir, 'echo-args.cmd');
  writeFileSync(scriptPath, '@echo off\r\necho ARG1=%~1\r\n', 'utf8');

  // Verify spaced arg succeeds cleanly via cmd /d /c
  const safeRes = await runSubprocess(scriptPath, ['hello world'], { cwd: dir, timeoutMs: 5000 });
  assert.equal(safeRes.exitCode, 0);
  assert.match(safeRes.stdout, /ARG1=hello world/);

  // Verify shell metacharacters never execute injected file redirects
  const payload = `hello & type nul > "${sentinel}"`;
  await runSubprocess(scriptPath, [payload], { cwd: dir, timeoutMs: 5000 });
  assert.equal(existsSync(sentinel), false, 'cmd.exe must not execute injected & redirect');
});
