const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-t2-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const gateway = { id: 'chat', protocol: 'openai-completions', enabled: true, base_url: 'https://chat.invalid/v1',
    models: ['glm-5.3', 'minimax-m4'], default_model: 'glm-5.3' };
  return { dataDir, gateway, secret: 'chat-fixture-key', baseEnv: {}, sandbox: 'workspace-write' };
}

test('official search follows the marked gateway independently of chat and masks its key', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { saveGatewayProfile, loadGatewaysStore, redactSecrets } = await import('../dist/core/gateways.js');
  const input = fixture(t);
  const key = 'official-fixture-key';
  const official = { ...input.gateway, id: 'official', deepseek_official: true,
    auth_type: 'env', secret_ref: 'OFFICIAL_KEY', base_url: 'https://proxy.invalid/custom/v1' };
  const prepare = overrides => {
    const prepared = dshAdapter.prepareIsolation({ ...input, ...overrides });
    return { ...prepared, yaml: fs.readFileSync(prepared.patchFilePath, 'utf8') };
  };
  function absent(prepared) {
    assert.equal(prepared.env.AGY_HUB_DEEPSEEK_SEARCH_KEY, undefined);
    assert.doesNotMatch(prepared.yaml, /AGY_HUB_DEEPSEEK_SEARCH_KEY/);
  }
  absent(prepare({ baseEnv: { AGY_HUB_DEEPSEEK_SEARCH_KEY: 'stale' } }));
  saveGatewayProfile(input.dataDir, official);
  absent(prepare({})); // A marker without a resolvable key is insufficient.
  assert.equal(loadGatewaysStore(input.dataDir).gateways.find(g => g.id === official.id).deepseek_official, true);
  for (const [gateway, secret, expected] of [
    [input.gateway, input.secret, 'https://proxy.invalid/anthropic/v1'],
    [{ ...official, base_url: 'https://api.deepseek.com/v1' }, key, 'https://api.deepseek.com/anthropic/v1'],
    [{ ...official, base_url: 'https://proxy.invalid/tenant/anthropic/v1/' }, key, 'https://proxy.invalid/tenant/anthropic/v1'],
  ]) {
    for (const mode of ['standard', 'compact', 'ptc']) {
      const p = prepare({ gateway, secret, dshSessionMode: mode, baseEnv: { OFFICIAL_KEY: key } });
      assert.equal(p.env.AGY_HUB_API_KEY, secret);
      assert.equal(p.env.AGY_HUB_DEEPSEEK_SEARCH_KEY, key);
      assert.match(p.yaml, /- id: web-search-deepseek\n  config:\n    apiKeyEnv: "AGY_HUB_DEEPSEEK_SEARCH_KEY"/);
      assert.ok(p.yaml.includes('    baseURL: "' + expected + '"'));
      assert.ok(!p.yaml.includes(key));
      assert.ok(p.secrets.includes(key));
      assert.ok(!redactSecrets('tool returned ' + key, input.dataDir, p.secrets).includes(key));
    }
  }
  saveGatewayProfile(input.dataDir, { ...official, enabled: false });
  absent(prepare({ baseEnv: { OFFICIAL_KEY: key } }));
});

test('network-disabled workspace-write DSH patches disable web plugins and omit the search key', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { saveGatewayProfile } = await import('../dist/core/gateways.js');
  const input = fixture(t);
  const key = 'network-off-search-key';
  const official = { ...input.gateway, id: 'official', deepseek_official: true, auth_type: 'env',
    secret_ref: 'OFFICIAL_KEY', base_url: 'https://api.deepseek.com/v1' };
  saveGatewayProfile(input.dataDir, official);
  const prepare = overrides => {
    const prepared = dshAdapter.prepareIsolation({ ...input, gateway: official, secret: key,
      baseEnv: { OFFICIAL_KEY: key }, ...overrides });
    return { ...prepared, yaml: fs.readFileSync(prepared.patchFilePath, 'utf8') };
  };

  const offline = prepare({ networkAccess: false });
  assert.equal(offline.env.AGY_HUB_DEEPSEEK_SEARCH_KEY, undefined);
  assert.doesNotMatch(offline.yaml, /AGY_HUB_DEEPSEEK_SEARCH_KEY/);
  assert.doesNotMatch(offline.yaml, /- id: web-search-deepseek\r?\n\s+config:/);
  for (const id of ['tool-web', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http']) {
    assert.match(offline.yaml, new RegExp(`- id: ${id}\\r?\\n\\s+disabled: true`), id);
  }

  const online = prepare({ networkAccess: true });
  assert.equal(online.env.AGY_HUB_DEEPSEEK_SEARCH_KEY, key);
  assert.match(online.yaml, /- id: web-search-deepseek\n  config:\n    apiKeyEnv: "AGY_HUB_DEEPSEEK_SEARCH_KEY"/);
  assert.doesNotMatch(online.yaml, /- id: (?:tool-web|web|web-search-deepseek|web-deepseek-api|web-fetch-http)\r?\n\s+disabled: true/);

  // The explicit danger-full-access override remains a network escape hatch.
  const dangerous = prepare({ networkAccess: false, sandbox: 'danger-full-access' });
  assert.equal(dangerous.env.AGY_HUB_DEEPSEEK_SEARCH_KEY, key);
  assert.doesNotMatch(dangerous.yaml, /- id: web-fetch-http\r?\n\s+disabled: true/);
});

test('gateway probe caches image modalities per gateway and declares only supported model inputs', async t => {
  const { probeGatewayEndpoint, readGatewayModelsCache } = await import('../dist/core/gateways.js');
  const { isDshImageModel } = await import('../dist/core/model-pool.js');
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const input = fixture(t);
  const data = ['legacy', { id: 'glm-5.3', supports_images: false }, { id: 'camera', supports_images: true },
    { id: 'iris', modalities: { input: ['text', 'image'] } }, { id: 'retina', input_modalities: ['image'] },
    { id: 'output-only', modalities: { output: ['image'] } }];
  const result = await probeGatewayEndpoint(input.dataDir, { ...input.gateway, api_key: input.secret }, {
    fetchFn: async () => new Response(JSON.stringify({ data })),
  });
  assert.ok(result.ok);
  assert.deepEqual(readGatewayModelsCache(input.dataDir).chat.image_models, ['camera', 'iris', 'retina']);
  assert.equal(isDshImageModel(input.dataDir, 'chat', ' CAMERA '), true);
  assert.equal(isDshImageModel(input.dataDir, 'other', 'camera'), false);
  assert.equal(isDshImageModel(input.dataDir, 'other', 'Minimax-M4'), true);
  const p = dshAdapter.prepareIsolation({ ...input, model: 'camera' });
  const yaml = fs.readFileSync(p.patchFilePath, 'utf8');
  assert.match(yaml, /- id: "camera"\n\s+input: \["text", "image"\]/);
  assert.match(yaml, /- id: "minimax-m4"\n\s+input:/);
  assert.match(yaml, /- id: "glm-5.3"\n\s+reasoningEfforts:/);
  const paths = ['a file.png', 'b.jpg'];
  const msg = dshAdapter.buildCommand({ ...input, model: 'camera', prompt: 'inspect', image: paths }, p);
  assert.equal(msg.stdinText, 'inspect\n\n[Attached image files — call `read_image` on these paths before answering:]\n- a file.png\n- b.jpg');
  const textOnly = dshAdapter.prepareIsolation(input);
  assert.throws(() => dshAdapter.buildCommand({ ...input, image: paths }, textOnly), (err) => {
    assert.match(err.message, /glm-5\.3/);
    for (const model of ['minimax-m4', 'kimi-k3.1-pro', 'deepseek-v4.1-flash', 'camera', 'iris', 'retina']) {
      assert.ok(err.message.includes(model), `expected ${model} in ${err.message}`);
    }
    return true;
  });
});

test('DSH projects Chrome MCP instructions & vision filtering natively without stdin concatenation', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const input = fixture(t);
  input.baseEnv = { Path: path.join(input.dataDir, 'workspace', 'node_modules', '.bin'),
    NPM_CONFIG_USERCONFIG: 'workspace/.npmrc', npm_config_script_shell: 'workspace/shell', NODE_OPTIONS: '--inspect' };
  for (const [browser, browserPath, model] of [[undefined], [false], [true], [true, '/Applications/Chrome Test'], [true, undefined, 'minimax-m4']]) {
    const p = dshAdapter.prepareIsolation({ ...input, browser, browserPath, ...(model ? { model } : {}) });
    const yaml = fs.readFileSync(p.patchFilePath, 'utf8');
    assert.equal(p.browserEnabled, browser === true);
    assert.equal(yaml.includes('id: mcp-chrome'), browser === true);
    const { stdinText } = dshAdapter.buildCommand({ ...input, prompt: 'inspect' }, p);
    assert.equal(stdinText, 'inspect');
    if (browser) {
      const realHome = fs.realpathSync(p.isolatedHomeDir);
      const node = JSON.parse(yaml.match(/^\s+command: (.+)$/m)[1]);
      assert.ok(path.isAbsolute(node) && fs.existsSync(node));
      assert.equal(JSON.parse(yaml.match(/^\s+cwd: (.+)$/m)[1]), realHome);
      const [gate, nodeBin, npx, ...args] = JSON.parse(yaml.match(/^\s+args: (.+)$/m)[1]);
      assert.equal(path.basename(gate), 'chrome-mcp-gate.js');
      assert.ok(path.isAbsolute(nodeBin) && fs.existsSync(nodeBin));
      assert.ok(path.isAbsolute(npx) && fs.existsSync(npx));
      assert.equal(path.basename(npx), 'npx-cli.js');
      const env = JSON.parse(yaml.match(/^\s+env: (.+)$/m)[1]);
      assert.equal(env.NPM_CONFIG_USERCONFIG, path.join(realHome, '.npmrc'));
      assert.equal(env.npm_config_script_shell, '');
      assert.equal(env.NODE_OPTIONS, '');
      assert.ok(!env.Path.includes(input.baseEnv.Path));
      assert.match(env.AGY_HUB_CHROME_INSTRUCTIONS || '', /mcp__chrome__\*/);
      if (model === 'minimax-m4') {
        assert.equal(env.AGY_HUB_CHROME_DISABLED_TOOLS, undefined);
      } else {
        assert.equal(env.AGY_HUB_CHROME_DISABLED_TOOLS, 'take_screenshot');
      }
      assert.throws(() => dshAdapter.buildCommand({ ...input, cd: input.dataDir }, p), /outside the workspace/);
      assert.deepEqual(args, ['-y', 'chrome-devtools-mcp@0.12.0', '--headless',
        '--isolated', '--no-category-emulation', '--no-category-performance', '--no-category-network',
        ...(browserPath ? ['--executablePath', browserPath] : [])]);
    }
  }

  // Subagent Cordis plugin disabling independent of standard/ptc session mode
  const noSubagent = dshAdapter.prepareIsolation({ ...input, dshSessionMode: 'standard', subagent: false });
  const noSubYaml = fs.readFileSync(noSubagent.patchFilePath, 'utf8');
  assert.match(noSubYaml, /- id: tool-subagent\r?\n\s+disabled: true/);
  assert.match(noSubYaml, /- id: agent-team\r?\n\s+disabled: true/);
});

test('read-only never starts Chrome or advertises host file access', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { describeToolSurface } = await import('../dist/core/dsh-capabilities.js');
  const input = { ...fixture(t), sandbox: 'read-only', browser: true };
  const prepared = dshAdapter.prepareIsolation(input);
  assert.equal(prepared.browserEnabled, false);
  assert.doesNotMatch(fs.readFileSync(prepared.patchFilePath, 'utf8'), /mcp-chrome/);
  assert.equal(dshAdapter.buildCommand({ ...input, prompt: 'inspect' }, prepared).stdinText, 'inspect');
  const rows = describeToolSurface({ ...input, browserEnabled: true, gatewayId: 'chat', model: 'glm-5.3' });
  for (const name of ['upload_file', 'take_screenshot', 'take_snapshot']) {
    assert.equal(rows.find(row => row.tool === 'mcp__chrome__' + name).status, 'blocked_by_sandbox');
  }
});

test('Codex projects Chrome MCP via gate and native --disable flags without stdin concatenation', async t => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { dataDir } = fixture(t);
  const entry = path.join(dataDir, 'runtimes', 'chrome-mcp', 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'index.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  const browserPath = path.join(dataDir, 'Chrome Test');
  for (const browserUrl of [undefined, 'http://127.0.0.1:9222']) {
    const input = { dataDir, sandbox: 'workspace-write', browser: true, subagent: false, browserPath, cd: dataDir, prompt: 'inspect', image: [],
      gateway: { protocol: 'native-oauth' }, baseEnv: { CODEX_HOME: dataDir, AGY_HUB_BROWSER_URL: browserUrl } };
    const { args, stdinText } = codexAdapter.buildCommand(input, codexAdapter.prepareIsolation(input));
    assert.equal(stdinText, 'inspect');
    const config = args.filter((_, i) => args[i - 1] === '-c');
    assert.ok(config.includes('mcp_servers.chrome.command=' + JSON.stringify(process.execPath)));
    const chromeArgsRaw = config.find(c => c.startsWith('mcp_servers.chrome.args='))?.slice('mcp_servers.chrome.args='.length);
    const [gate, nodeBin, ...rest] = JSON.parse(chromeArgsRaw);
    assert.equal(path.basename(gate), 'chrome-mcp-gate.js');
    assert.ok(path.isAbsolute(nodeBin));
    assert.deepEqual(rest, [entry,
      ...(browserUrl ? ['--browserUrl', browserUrl] : ['--headless', '--isolated']),
      '--no-category-emulation', '--no-category-performance', '--no-category-network',
      ...(browserUrl ? [] : ['--executablePath', browserPath])]);
    const envRaw = config.find(c => c.startsWith('mcp_servers.chrome.env='))?.slice('mcp_servers.chrome.env='.length);
    assert.match(envRaw, /AGY_HUB_CHROME_INSTRUCTIONS/);
    for (const setting of ['approval_policy="never"', 'mcp_servers.chrome.default_tools_approval_mode="approve"',
      'mcp_servers.chrome.startup_timeout_sec=30', 'mcp_servers.chrome.tool_timeout_sec=86400',
      'mcp_servers.chrome.required=true']) assert.ok(config.includes(setting), setting);
    for (const flag of ['browser_use', 'browser_use_external', 'in_app_browser', 'multi_agent', 'multi_agent_v2']) {
      assert.ok(config.includes(`features.${flag}=false`), `expected -c features.${flag}=false`);
    }
  }
});

test('Chrome MCP installation is opt-out, locked, idempotent and falls back to npx offline', async t => {
  const { ensureChromeMcpInstalled, resolveChromeMcpLaunchSpec } = await import('../dist/backends/chrome-mcp.js');
  const { dataDir } = fixture(t);
  const prefix = path.join(dataDir, 'runtimes', 'chrome-mcp');
  const entry = path.join(prefix, 'node_modules', 'chrome-devtools-mcp', 'build', 'src', 'index.js');
  const bin = path.join(dataDir, 'bin');
  fs.mkdirSync(bin);
  const npm = path.join(bin, 'fake-npm.cjs');
  fs.writeFileSync(path.join(bin, 'run-node.cjs'), 'exports.findNode24 = () => ({ bin: process.execPath }); exports.findNpmCli = () => ' + JSON.stringify(npm));
  const calls = path.join(dataDir, 'calls.jsonl');
  fs.writeFileSync(npm, [
    "const fs = require('node:fs');",
    'fs.appendFileSync(' + JSON.stringify(calls) + ', JSON.stringify({ args: process.argv.slice(2), locks: fs.readdirSync('
      + JSON.stringify(prefix + '.lock.lock.d') + ') }) + "\\n");',
    'fs.mkdirSync(' + JSON.stringify(path.dirname(entry)) + ', { recursive: true });',
    'fs.writeFileSync(' + JSON.stringify(entry) + ', "");',
    'if (process.env.AGY_HUB_TEST_NPM_OFFLINE) process.exit(1);',
  ].join('\n'));
  const ensure = env => ensureChromeMcpInstalled(dataDir, dataDir, { ...process.env, AGY_HUB_DISABLE_AUTO_PULL: '0', ...env });
  await ensure({ AGY_HUB_DISABLE_AUTO_PULL: '1' });
  assert.equal(fs.existsSync(calls), false);
  await ensure({ AGY_HUB_TEST_NPM_OFFLINE: '1' });
  const fallback = resolveChromeMcpLaunchSpec({ dataDir, isolatedHomeDir: dataDir, env: {} });
  assert.equal(path.basename(fallback.args[0]), 'npx-cli.js');
  assert.deepEqual(fallback.args.slice(1, 3), ['-y', 'chrome-devtools-mcp@0.12.0']);
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const install = "import { ensureChromeMcpInstalled } from './dist/backends/chrome-mcp.js';"
    + 'await ensureChromeMcpInstalled(process.argv[1], process.argv[1], process.env);';
  const worker = () => exec(process.execPath, ['--input-type=module', '-e', install, dataDir], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, AGY_HUB_DISABLE_AUTO_PULL: '0' }, windowsHide: true,
  });
  await Promise.all([worker(), worker()]);
  await ensure({});
  assert.ok(fs.existsSync(entry));
  const installs = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(installs.length, 2);
  for (const { args, locks } of installs) {
    assert.equal(args[0], 'install');
    assert.equal(args[args.indexOf('--prefix') + 1], prefix);
    assert.ok(args.includes('chrome-devtools-mcp@0.12.0'));
    assert.ok(locks.length > 0);
  }
});

test('browser and subagent policy inheritance across DSH and Codex obeys precedence and read-only guards', async t => {
  const { prepareRunSetup } = await import('../dist/core/runner.js');
  const { loadRuntimeConfig, updateRuntimeConfig } = await import('../dist/core/config.js');
  const { dataDir, gateway } = fixture(t);
  const options = { dataDir, pluginRoot: dataDir, env: {} };
  updateRuntimeConfig({ browser_path: '  /test/chrome  ' }, options);
  assert.equal(loadRuntimeConfig(options).browser_path, '/test/chrome');
  updateRuntimeConfig({ browser_path: '' }, options);
  assert.equal(loadRuntimeConfig(options).browser_path, undefined);
  fs.writeFileSync(path.join(dataDir, 'gateways.json'), JSON.stringify({ gateways: [
    gateway, { id: 'native', protocol: 'native-oauth' },
  ] }));
  fs.writeFileSync(path.join(dataDir, 'responsibilities.json'), JSON.stringify({ preset: 'custom', rules: [{
    id: 'browse', name: 'Browse', match_description: 'Browser requests', backend: 'dsh',
    browser: true, subagent: false, approval_policy: 'ask', gateway_id: gateway.id,
  }] }));
  function choice(overrides) {
    const setup = prepareRunSetup({ prompt: 'inspect', cd: dataDir, backend: 'dsh', gateway: gateway.id, ...overrides }, options);
    return [setup.browserEnabled, setup.approvalPolicy, setup.subagentEnabled];
  }
  // Default policies: browser_policy='on_demand' (false unless rule/call requests), subagent_policy='auto' (true writable, false read-only)
  assert.deepEqual(choice({}), [false, 'never', true]);
  assert.deepEqual(choice({ browser: true }), [true, 'never', true]);
  assert.deepEqual(choice({ sandbox: 'read-only', browser: true }), [false, 'never', false]);
  assert.deepEqual(choice({ responsibility_id: 'browse' }), [true, 'ask', false]);
  assert.deepEqual(choice({ responsibility_id: 'browse', browser: false, subagent: true, approval_policy: 'never' }), [false, 'never', true]);

  // browser_policy='always' and 'off'
  updateRuntimeConfig({ dsh_approval_policy: 'ask', browser_policy: 'always' }, options);
  assert.deepEqual(choice({}), [true, 'ask', true]);
  assert.deepEqual(choice({ sandbox: 'read-only' }), [false, 'ask', false]);
  updateRuntimeConfig({ browser_policy: 'off', subagent_policy: 'off' }, options);
  assert.deepEqual(choice({ browser: true, subagent: true }), [false, 'ask', false]);
  assert.deepEqual(choice({ responsibility_id: 'browse' }), [false, 'ask', false]);

  // subagent_policy='always' enables read-only on Codex, while DSH compact mode still disables subagents
  updateRuntimeConfig({ browser_policy: 'on_demand', subagent_policy: 'always' }, options);
  assert.deepEqual(choice({ backend: 'codex', gateway: 'native', sandbox: 'read-only', browser: true }), [false, 'never', true]);
  assert.deepEqual(choice({ dsh_session_mode: 'compact', sandbox: 'workspace-write' }), [false, 'ask', false]);
  assert.deepEqual(choice({ backend: 'codex', gateway: 'native', browser: true }), [true, 'never', true]);
});

test('DSH enables the bridge only for an identified ask run and drops stale approval environment', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const input = fixture(t);
  for (const [approvalPolicy, runId] of [[undefined, 'run'], ['never', 'run'], ['ask', undefined], ['ask', 'run']]) {
    const enabled = approvalPolicy === 'ask' && Boolean(runId);
    const prepared = dshAdapter.prepareIsolation({ ...input, approvalPolicy, runId,
      baseEnv: { AGY_HUB_APPROVAL_DIR: 'stale', AGY_HUB_RUN_ID: 'stale' } });
    assert.equal(prepared.env.AGY_HUB_APPROVAL_DIR, enabled ? path.join(input.dataDir, 'approvals', runId) : undefined);
    assert.equal(prepared.env.AGY_HUB_RUN_ID, runId ?? undefined);
    assert.equal(fs.readFileSync(prepared.patchFilePath, 'utf8').includes('id: agy-hub-approval-bridge'), enabled);
    const { args } = dshAdapter.buildCommand({ ...input, approvalPolicy, prompt: 'test' }, prepared);
    assert.equal(args[args.indexOf('--approval-policy') + 1], approvalPolicy ?? 'never');
  }
});

test('tool descriptions match the P1 standard catalog, session mode, credential, sandbox and model', async t => {
  const { describeToolSurface } = await import('../dist/core/dsh-capabilities.js');
  const { dataDir } = fixture(t);
  const p1 = 'create_goal edit get_goal glob grep job_kill job_list job_output list_agents pwsh read read_image send_message skill subagent subagent_fork todo_write update_goal wait_agent web_fetch workflow working_directory write'.split(' ');
  const surface = opts => describeToolSurface({ dataDir, gatewayId: 'chat', model: 'minimax-m4', ...opts });
  const status = (opts, tool) => surface(opts).find(row => row.tool === tool)?.status;
  assert.deepEqual(surface({ browserEnabled: false }).filter(row => row.status === 'available').map(row => row.tool).sort(), p1);
  assert.equal(status({ sessionMode: 'compact' }, 'subagent'), 'disabled_by_mode');
  assert.equal(status({ sessionMode: 'compact' }, 'pwsh'), 'available');
  assert.equal(status({ sessionMode: 'ptc' }, 'workflow'), 'disabled_by_mode');
  assert.equal(status({ sessionMode: 'ptc' }, 'run_code'), 'available');
  assert.equal(status({ sandbox: 'read-only' }, 'edit'), 'blocked_by_sandbox');
  assert.equal(status({ model: 'glm-5.3' }, 'read_image'), 'unsupported_model');
  assert.equal(status({}, 'web_search'), 'needs_credential');
  assert.equal(status({ hasOfficialSearch: true }, 'web_search'), 'available');
  assert.equal(status({}, 'mcp__chrome__navigate_page'), 'available');
  assert.equal(status({ browserEnabled: false }, 'mcp__chrome__navigate_page'), 'disabled_by_policy');
  assert.equal(status({ model: 'glm-5.3', browserEnabled: true }, 'mcp__chrome__take_screenshot'), 'unsupported_model');
  assert.equal(status({ subagentEnabled: false }, 'subagent'), 'disabled_by_policy');
  assert.equal(status({ browserEnabled: true }, 'mcp__chrome__emulate'), undefined);
  assert.match(surface({ approvalPolicy: 'ask' }).find(row => row.tool === 'pwsh').reason, /sandbox_permissions/);
  assert.equal(status({ backend: 'codex', sandbox: 'read-only' }, 'apply_patch'), 'blocked_by_sandbox');
  assert.equal(status({ backend: 'codex', subagentEnabled: false }, 'multi_agent'), 'disabled_by_policy');
  assert.equal(status({ backend: 'codex', browserEnabled: false }, 'browser_use'), 'disabled_by_policy');
});

test('stream tap resolves root and child images after late attachment registration', async t => {
  const { installStreamTap } = await import('../dist/backends/dsh-stream-tap.js');
  const { dataDir } = fixture(t);
  const hostPath = path.join(dataDir, 'capture.png');
  fs.writeFileSync(hostPath, 'test image');
  let service;
  let sessionPrepend;
  const hooks = new Map();
  const lines = [];
  const dispose = installStreamTap({
    on(event, fn, prepend) {
      if (event === 'session/event') sessionPrepend = prepend;
      hooks.set(event, fn);
      return () => hooks.delete(event);
    },
    get(name) {
      assert.equal(name, 'attachments');
      if (!service) throw new Error('not registered yet');
      return service;
    },
  }, line => lines.push(JSON.parse(line)));
  t.after(dispose);
  assert.equal(sessionPrepend, true);
  const image = id => ({ type: 'image', attachment: { attachmentId: id, mediaType: 'image/png' } });
  const tool = 'mcp__chrome__take_screenshot';
  const result = { type: 'tool/result', surfaceOp: 'append', data: { message: { toolCallId: 'shared', toolName: tool,
    content: [{ type: 'text', text: 'x'.repeat(5000) }, image('missing'), image('invalid'), image('ok'), image('alias')] } } };
  const sessionEvent = hooks.get('session/event');
  sessionEvent({ id: 'root' }, result);
  assert.deepEqual(lines, []);
  service = { imageHostPath(ref) {
    if (ref.attachmentId === 'invalid') throw new Error('invalid attachment');
    if (ref.attachmentId === 'missing') return path.join(dataDir, 'missing');
    return ref.attachmentId === 'alias' ? dataDir + '/./capture.png' : hostPath;
  } };
  sessionEvent({ id: 'root' }, result);
  sessionEvent({ id: 'child', header: { origin: 'subagent', parentSessionId: 'root' } }, result);
  sessionEvent({ id: 'root' }, { ...result, surfaceOp: 'update' });
  const images = [{ path: fs.realpathSync(hostPath), mime_type: 'image/png' }];
  assert.deepEqual(lines, [
    { stream_tap: 'tool_media', call_id: 'shared', tool_name: tool, images },
    { type: 'subagent_tool_result', agent_id: 'child', parent_agent_id: 'root', callId: 'shared', tool,
      status: 'completed', result: 'x'.repeat(4096), images },
  ]);
});

test('P5 root subagent/wait sequence and Cordis child events retain independent call identities', async () => {
  const { installStreamTap } = await import('../dist/backends/dsh-stream-tap.js');
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  const events = [];
  const parse = line => events.push(...dshAdapter.parseStreamLine(line, state).events);
  const root = payload => parse(JSON.stringify(payload));
  const listeners = new Map();
  const dispose = installStreamTap({ on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); } }, parse);
  const child = { id: '84f22d69-b909-40f3-a032-d28fb4aefe3a', header: { origin: 'subagent', parentSessionId: 'session-root', delegationDepth: 1 } };
  const life = { id: child.id, parentSessionId: child.header.parentSessionId };
  const call = { type: 'tool/call', data: { callId: 'shared', name: 'read', arguments: '{"path":"src/test.ts"}' } };
  root({ type: 'session', sessionId: 'session-root' });
  root({ type: 'tool_call', callId: 'shared', tool: 'subagent',
    input: { description: ' Inspect session events ', title: 'Other title', prompt: 'Other prompt' } });
  listeners.get('subagent/start')(life);
  listeners.get('session/event')({ id: 'session-root' }, call);
  listeners.get('agent/assistant-stream')({ agent: { session: child }, frame: { type: 'start' } });
  listeners.get('session/event')(child, call);
  root({ type: 'tool_result', callId: 'shared', result: 'started subagent inspector' });
  root({ type: 'tool_call', callId: 'wait', name: 'wait_agent', input: { timeout_ms: 10000 } });
  const data = { message: { toolCallId: 'shared', content: [{ type: 'text', text: 'result' }, { type: 'image', data: 'binary' }] } };
  listeners.get('session/event')(child, { type: 'tool/result', surfaceOp: 'append', data });
  listeners.get('session/event')(child, { type: 'tool/result', surfaceOp: 'update', data });
  listeners.get('subagent/end')(life);
  root({ type: 'tool_result', callId: 'wait', result: '{"timedOut":false}' });
  dispose();
  assert.deepEqual(events.map(e => [e.raw_type, e.tool, e.agent_id, e.parent_agent_id]), [
    ['session'], ['tool_call', 'subagent'], ['subagent_start', undefined, child.id, 'session-root'],
    ['subagent_tool_call', 'read', child.id, 'session-root'], ['tool_result', 'subagent', child.id, 'session-root'],
    ['tool_call', 'wait_agent'], ['subagent_tool_result', 'read', child.id, 'session-root'],
    ['subagent_end', undefined, child.id, 'session-root'], ['tool_result', 'wait_agent'],
  ].map(([type, tool, agent, parent]) => [type, tool, agent, parent]));
  for (const event of events) {
    assert.equal(event.agent_title, event.agent_id ? 'Inspect session events' : undefined, event.raw_type);
  }
  assert.equal(events[6].text, 'result');
  assert.equal(events[6].command, 'read src/test.ts');
  assert.equal(listeners.has('session/event'), false);
});

test('DSH correlates concurrent spawn results by call ID and keeps agent titles local to each stream', async () => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  const parse = (payload, stream = state) => dshAdapter.parseStreamLine(JSON.stringify(payload), stream).events[0];
  const prefix = '測'.repeat(46);
  parse({ type: 'session', sessionId: 'root' });
  parse({ type: 'tool_call', callId: 'a', tool: 'subagent', input: { description: ' ', title: ' Audit ', prompt: 'Review' } });
  parse({ type: 'tool_call', callId: 'b', tool: 'subagent_fork',
    input: JSON.stringify({ prompt: '  ' + prefix + '🧪 check\r\nOther instructions' }) });
  assert.equal(parse({ type: 'subagent_start', parent_agent_id: 'root', agent_id: 'fork-session', callId: 'b' }).agent_title,
    prefix + '…');
  const spawnResult = (callId, id) => parse({ type: 'tool_result', callId, result: 'started subagent ' + id });
  const fork = spawnResult('b', 'second');
  assert.deepEqual([fork.agent_id, fork.agent_title], ['fork-session', prefix + '…']);
  const first = spawnResult('a', 'first');
  assert.deepEqual([first.agent_id, first.agent_title], ['first', 'Audit']);
  for (const [id, title] of [['first', 'Audit'], ['fork-session', prefix + '…']]) {
    assert.equal(parse({ type: 'subagent_start', agent_id: id }).agent_title, title);
    assert.equal(parse({ type: 'subagent_end', agent_id: id }).agent_title, title);
  }
  const other = createAdapterStreamState();
  assert.equal(parse({ type: 'subagent_end', agent_id: 'first' }, other).agent_title, undefined);
  assert.equal(parse({ type: 'subagent_start', agent_id: 'first', prompt: ' Inspect headers  \r\nAdditional steps' }, other).agent_title,
    'Inspect headers');
  assert.equal(parse({ type: 'subagent_tool_call', agent_id: 'first', tool: 'read', callId: 'a' }, other).agent_title,
    'Inspect headers');
});

test('Codex collab results pair missing receivers by item and end only the relevant subagents', async () => {
  const { codexAdapter } = await import('../dist/backends/codex.js');
  const { createAdapterStreamState } = await import('../dist/backends/base.js');
  const state = createAdapterStreamState();
  const parse = (type, tool, item = {}) => codexAdapter.parseStreamLine(JSON.stringify({
    type: 'item.' + type, item: { type: 'collab_tool_call', id: 'i1', sender_thread_id: 'root', tool,
      receiver_thread_ids: [], agents_states: {}, ...item },
  }), state).events;
  for (const tool of ['wait', 'wait_agent', 'close_agent']) {
    const [start] = parse('started', tool);
    assert.ok(start.agent_id);
    if (tool !== 'close_agent') assert.equal(start.agent_title, 'Subagent');
    assert.notEqual(parse('started', tool, { id: 'i2' })[0].agent_id, start.agent_id);
    const result = parse('completed', tool, { status: 'failed' });
    assert.deepEqual(result.map(e => [e.kind, e.agent_id, e.parent_agent_id]), [
      ['command_output', start.agent_id, 'root'], ['status', start.agent_id, 'root'],
    ]);
    assert.equal(result[0].exit_code, 1);
    assert.equal(result[1].title, 'Subagent ' + start.agent_id + ' ended');
  }
  const events = parse('completed', 'spawn_agent', { prompt: 'Review', receiver_thread_ids: ['a', 'b'],
    agents_states: { a: { status: 'completed', message: 'done' }, b: { status: 'running' } } });
  assert.deepEqual(events.filter(e => e.tool === 'subagent').map(e => [e.agent_id, e.agent_title, e.exit_code]),
    [['a', 'Review', 0], ['b', 'Review', 0]]);
  assert.deepEqual(events.filter(e => e.kind === 'status').map(e => [e.title, e.agent_id, e.parent_agent_id, e.text]),
    [['Subagent a ended', 'a', 'root', 'done']]);
  for (const status of ['errored', 'interrupted', 'shutdown', 'not_found', 'closed']) {
    assert.deepEqual(parse('completed', 'spawn_agent', { agents_states: { a: { status } } }).map(e => e.kind),
      ['command_output', 'status'], status);
  }
});
