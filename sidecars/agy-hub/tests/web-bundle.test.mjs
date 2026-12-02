import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { runInMockBrowserVm } from './helpers/sidecar-harness.mjs';

process.env.AGY_CODEX_NO_SERVER = '1';
const {
  WEB_DIR,
  WEB_JS_DIR,
  bundleWebApp,
  getBundledAppJs,
  renderIndexHtml,
  resolveWebModule,
  stampAssetUrls,
  stripAppModuleType,
  tokenizeJs,
} = await import('../dist/main.mjs');

test('bundleWebApp produces valid classic IIFE from compiled dist/web and runs in mock browser VM without leaks', async () => {
  const code = getBundledAppJs(WEB_JS_DIR);
  assert.ok(code.length > 200);
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'app.js' }));

  const tokens = tokenizeJs(code);
  let depth = 0;
  let topImportOrExport = 0;
  for (const tok of tokens) {
    if (depth === 0 && tok.type === 'IDENT' && (tok.value === 'import' || tok.value === 'export')) {
      topImportOrExport += 1;
    }
    if (tok.type === 'PUNCT' && (tok.value === '{' || tok.value === '(' || tok.value === '[')) depth += 1;
    else if (tok.type === 'PUNCT' && (tok.value === '}' || tok.value === ')' || tok.value === ']')) depth -= 1;
  }
  assert.equal(topImportOrExport, 0);

  const vmRes = await runInMockBrowserVm(code, {
    '/api/doctor': {
      ok: true,
      mode: 'windows',
      latency_ms: 42,
      codex_cli: { found: true, version: 'codex-cli 0.169.0' },
      dsh_cli: { found: true, version: '1.0.0' },
      auth: { authenticated: true, status_text: 'Logged in' },
      defaults: { backend: 'auto', gateway_id: 'codex-native', model: 'gpt-5.4', reasoning_effort: 'medium', sandbox: 'workspace-write', timeout_seconds: 600 },
      hook: { name: 'agy-hub-path-guard', enabled: false, config_path: '' },
      issues: [],
    },
    '/api/responsibilities': {
      ok: true,
      config: {
        schema_version: 1,
        preset: 'balanced',
        default_delegation_model: 'flash_lite',
        default_wait_mode: 'native_wait',
        fallback_owner: 'antigravity',
        rules: [],
        updated_at: '2026-12-01T00:00:00Z',
      },
      compiled_preview: '',
    },
    '/api/gateways': {
      ok: true,
      default_gateway_id: 'codex-native',
      gateways: [],
    },
    '/api/runtimes': {
      ok: true,
      checked_at: '2026-12-01T00:00:00Z',
      registry: 'https://registry.npmjs.org',
      backends: {
        codex: { id: 'codex', display_name: 'OpenAI Codex CLI', found: true, source: 'host', bin: 'codex', installed_version: '0.169.0', latest_version: '0.169.0', update_available: false, packages: [], supported_protocols: ['native-oauth', 'openai-responses'], checked_at: null },
        dsh: { id: 'dsh', display_name: 'DeepSeek Harness (Minimal Headless)', found: true, source: 'managed', bin: 'dsh', installed_version: '1.0.0', latest_version: '1.0.0', update_available: false, packages: [], supported_protocols: ['openai-completions', 'openai-responses', 'anthropic-messages'], checked_at: null },
      },
    },
    '/api/runs': {
      sessions: [
        {
          session_key: 'session:s1',
          session_id: 's1',
          title: 'Test Session',
          source: 'teamwork',
          status: 'completed',
          latest_timestamp: '2026-11-30T03:00:00Z',
          total_duration_ms: 3000,
          turn_count: 1,
          latest_run_id: 'r1',
          changed_files_count: 1,
          runs: [
            {
              run_id: 'r1',
              timestamp: '2026-11-30T03:00:00Z',
              finished_at: '2026-11-30T03:00:03Z',
              duration_ms: 3000,
              status: 'completed',
              source: 'teamwork',
              title: 'Test Session',
              prompt_preview: 'Test prompt',
              session_id: 's1',
              parent_session_id: '',
              is_continuation: false,
              mode: 'windows',
              model: 'gpt-6.2-astra',
              reasoning_effort: 'medium',
              sandbox: 'workspace-write',
              changed_files: ['M web/app.ts'],
              changed_files_count: 1,
              summary: 'Done',
              error: '',
              events_file: 'runs/r1.jsonl',
            },
          ],
        },
      ],
      stats: { total_calls: 1, by_source: { codex: 0, teamwork: 1 }, success_count: 1, error_count: 0, avg_duration_ms: 3000, recent_runs: [] },
    },
    '/api/runs/detail': {
      ok: true,
      events: [{ seq: 1, ts: '2026-11-30T03:00:00Z', kind: 'message', text: 'Done' }],
      next_seq: 1,
      worked_blocks: [],
    },
  });

  assert.deepEqual(vmRes.leakedGlobals, []);
  assert.ok(vmRes.fetchCalls.some((c) => c.url.startsWith('/api/doctor')));
  assert.ok(vmRes.fetchCalls.some((c) => c.url.startsWith('/api/runs')));
  assert.ok(vmRes.fetchCalls.some((c) => c.url.startsWith('/api/runs/detail')));
  assert.match(vmRes.rootHtml, /Agy Hub/);
  assert.match(vmRes.rootHtml, /data-testid="tab-roles"/);
  assert.match(vmRes.rootHtml, /codex-cli 0\.169\.0/);
  assert.match(vmRes.rootHtml, /<span>Sessions<\/span><span class="hint num">1<\/span>/);
  assert.match(vmRes.rootHtml, /data-testid="doctor-badge"/);
  assert.match(vmRes.rootHtml, /data-testid="session-tree"/);
  assert.match(vmRes.rootHtml, /data-testid="run-detail"/);
  assert.match(vmRes.rootHtml, /1 file changed/);
  assert.equal(/quota-guard-badge|1×|4×|1x Safe|4x Risk/i.test(vmRes.rootHtml), false);
});

test('renderIndexHtml strips type="module" on app.js and stamps local assets without touching /preload.js', () => {
  const html = renderIndexHtml(WEB_DIR, WEB_JS_DIR);
  assert.match(html, /<script src="\/preload\.js"><\/script>/);
  assert.match(html, /href="styles\.css\?v=[^"]+"/);
  assert.match(html, /<script src="app\.js\?v=[^"]+"><\/script>/);
  assert.equal(/\btype\s*=\s*["']?module/i.test(html), false);

  const custom = '<script src="/preload.js"></script><script type="module" src="./app.js"></script>';
  const stripped = stripAppModuleType(custom);
  assert.equal(stripped.includes('type="module"'), false);
  const stamped = stampAssetUrls(stripped, { 'app.js': 'abc123' });
  assert.ok(stamped.includes('src="/preload.js"'));
  assert.ok(stamped.includes('src="./app.js?v=abc123"'));
});

test('resolveWebModule rejects bare imports and path traversal, and bundleWebApp handles synthetic ESM graphs including nested ../ and ./ imports', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-web-bundle-'));
  try {
    mkdirSync(join(root, 'views'), { recursive: true });
    writeFileSync(
      join(root, 'shared.js'),
      'export const sharedTag = "root-shared";\n',
      'utf8'
    );
    writeFileSync(
      join(root, 'views', 'sibling.js'),
      'export const siblingVal = 7;\n',
      'utf8'
    );
    writeFileSync(
      join(root, 'views', 'child.js'),
      [
        "import { sharedTag } from '../shared.js';",
        "import { siblingVal } from './sibling.js';",
        'export function childInfo() { return `${sharedTag}:${siblingVal}`; }',
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      join(root, 'views', 'math.js'),
      [
        'export const factor = 2;',
        'export function double(n) { return n * factor; }',
        'export default function label() { return "math"; }',
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      join(root, 'reexport.js'),
      "export { double as timesTwo } from './views/math.js';\nexport * from './views/math.js';\n",
      'utf8'
    );
    writeFileSync(
      join(root, 'app.js'),
      [
        "import label, { factor } from './views/math.js';",
        "import { timesTwo } from './reexport.js';",
        "import { childInfo } from './views/child.js';",
        'const re = /foo\\/bar/i;',
        'const div = 10 / 2;',
        'globalThis.__bundleTestOut = `${label()}:${factor}:${timesTwo(3)}:${re.test("FOO/BAR")}:${div}:${typeof import.meta.url}:${childInfo()}`;',
      ].join('\n'),
      'utf8'
    );

    assert.throws(() => resolveWebModule('app.js', 'lodash', root), /non-relative/);
    assert.throws(() => resolveWebModule('app.js', '../secret.js', root), /escapes web root/);
    assert.equal(resolveWebModule('views/child.js', '../shared.js', root).id, 'shared.js');
    assert.equal(resolveWebModule('views/child.js', './sibling.js', root).id, 'views/sibling.js');

    const bundled = bundleWebApp(root, 'app.js');
    const sb = { globalThis: null };
    sb.globalThis = sb;
    vm.runInNewContext(bundled, sb, { filename: 'synthetic-app.js' });
    assert.equal(sb.__bundleTestOut, 'math:2:6:true:5:string:root-shared:7');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
