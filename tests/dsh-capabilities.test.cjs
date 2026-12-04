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
  assert.throws(() => dshAdapter.buildCommand({ ...input, image: paths }, textOnly), /glm-5\.3.*minimax-m4.*kimi-k3\.1-pro.*deepseek-v4\.1-flash/);
});

test('DSH injects isolated native Chrome MCP and appends instructions when enabled by the runner', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const input = fixture(t);
  input.baseEnv = { Path: path.join(input.dataDir, 'workspace', 'node_modules', '.bin'),
    NPM_CONFIG_USERCONFIG: 'workspace/.npmrc', npm_config_script_shell: 'workspace/shell', NODE_OPTIONS: '--inspect' };
  for (const [browser, browserPath] of [[undefined], [false], [true], [true, '/Applications/Chrome Test']]) {
    const p = dshAdapter.prepareIsolation({ ...input, browser, browserPath });
    const yaml = fs.readFileSync(p.patchFilePath, 'utf8');
    assert.equal(p.browserEnabled, browser === true);
    assert.equal(yaml.includes('id: mcp-chrome'), browser === true);
    const { stdinText } = dshAdapter.buildCommand({ ...input, prompt: 'inspect' }, p);
    if (browser) {
      const realHome = fs.realpathSync(p.isolatedHomeDir);
      const node = JSON.parse(yaml.match(/^\s+command: (.+)$/m)[1]);
      assert.ok(path.isAbsolute(node) && fs.existsSync(node));
      assert.equal(JSON.parse(yaml.match(/^\s+cwd: (.+)$/m)[1]), realHome);
      const [npx, ...args] = JSON.parse(yaml.match(/^\s+args: (.+)$/m)[1]);
      assert.ok(path.isAbsolute(npx) && fs.existsSync(npx));
      assert.equal(path.basename(npx), 'npx-cli.js');
      const env = JSON.parse(yaml.match(/^\s+env: (.+)$/m)[1]);
      assert.equal(env.NPM_CONFIG_USERCONFIG, path.join(realHome, '.npmrc'));
      assert.equal(env.npm_config_script_shell, '');
      assert.equal(env.NODE_OPTIONS, '');
      assert.ok(!env.Path.includes(input.baseEnv.Path));
      assert.throws(() => dshAdapter.buildCommand({ ...input, cd: input.dataDir }, p), /outside the workspace/);
      assert.deepEqual(args, ['-y', 'chrome-devtools-mcp@0.12.0', '--headless',
        '--isolated', '--no-category-emulation', '--no-category-performance', '--no-category-network',
        ...(browserPath ? ['--executablePath', browserPath] : [])]);
      assert.match(stdinText, /mcp__chrome__\* tools for navigation, screenshots, console inspection, and page evaluation\.$/);
    } else {
      assert.equal(stdinText, 'inspect');
    }
  }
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

test('browser choice inherits the matched rule across DSH and Codex, accepts explicit false, and disables read-only', async t => {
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
    browser: true, approval_policy: 'ask', gateway_id: gateway.id,
  }] }));
  function choice(overrides) {
    const setup = prepareRunSetup({ prompt: 'inspect', cd: dataDir, backend: 'dsh', gateway: gateway.id, ...overrides }, options);
    return [setup.browserEnabled, setup.approvalPolicy];
  }
  assert.deepEqual(choice({}), [true, 'never']);
  assert.deepEqual(choice({ sandbox: 'read-only', browser: true }), [false, 'never']);
  assert.deepEqual(choice({ responsibility_id: 'browse' }), [true, 'ask']);
  assert.deepEqual(choice({ responsibility_id: 'browse', browser: false, approval_policy: 'never' }), [false, 'never']);
  updateRuntimeConfig({ dsh_approval_policy: 'ask', dsh_browser_enabled: false }, options);
  assert.deepEqual(choice({}), [false, 'ask']);
  assert.deepEqual(choice({ responsibility_id: 'browse' }), [true, 'ask']);
  assert.deepEqual(choice({ backend: 'codex', gateway: 'native', browser: true }), [true, 'never']);
  assert.deepEqual(choice({ backend: 'codex', gateway: 'native', sandbox: 'read-only', browser: true }), [false, 'never']);
});

test('DSH enables the bridge only for an identified ask run and drops stale approval environment', async t => {
  const { dshAdapter } = await import('../dist/backends/dsh.js');
  const input = fixture(t);
  for (const [approvalPolicy, runId] of [[undefined, 'run'], ['never', 'run'], ['ask', undefined], ['ask', 'run']]) {
    const enabled = approvalPolicy === 'ask' && Boolean(runId);
    const prepared = dshAdapter.prepareIsolation({ ...input, approvalPolicy, runId,
      baseEnv: { AGY_HUB_APPROVAL_DIR: 'stale', AGY_HUB_RUN_ID: 'stale' } });
    assert.equal(prepared.env.AGY_HUB_APPROVAL_DIR, enabled ? path.join(input.dataDir, 'approvals', runId) : undefined);
    assert.equal(prepared.env.AGY_HUB_RUN_ID, enabled ? runId : undefined);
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
  assert.equal(status({ browserEnabled: false }, 'mcp__chrome__navigate_page'), undefined);
  assert.equal(status({ browserEnabled: true }, 'mcp__chrome__emulate'), undefined);
  assert.match(surface({ approvalPolicy: 'ask' }).find(row => row.tool === 'pwsh').reason, /sandbox_permissions/);
  assert.equal(status({ backend: 'codex', sandbox: 'read-only' }, 'apply_patch'), 'blocked_by_sandbox');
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
  const child = { id: 'session-child', header: { origin: 'subagent', parentSessionId: 'session-root', delegationDepth: 1 } };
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
    ['subagent_tool_call', 'read', child.id, 'session-root'], ['tool_result', 'subagent', 'inspector', 'session-root'],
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
  assert.equal(spawnResult('b', 'second').agent_title, prefix + '…');
  assert.equal(spawnResult('a', 'first').agent_title, 'Audit');
  for (const [id, title] of [['first', 'Audit'], ['second', prefix + '…']]) {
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
