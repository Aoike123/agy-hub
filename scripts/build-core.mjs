import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');

function findTsc() {
  const candidates = [
    join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    join(REPO_ROOT, 'sidecars', 'agy-hub', 'node_modules', 'typescript', 'bin', 'tsc'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const tscPath = findTsc();
if (!tscPath) {
  console.error('[build:core] TypeScript compiler missing. Run npm install first.');
  process.exit(1);
}

const distDir = join(REPO_ROOT, 'dist');
rmSync(distDir, { recursive: true, force: true });

const env = { ...process.env };
if (process.versions.electron) {
  env.ELECTRON_RUN_AS_NODE = '1';
}

const res = spawnSync(process.execPath, [tscPath, '-p', join(REPO_ROOT, 'tsconfig.json')], {
  cwd: REPO_ROOT,
  env,
  stdio: 'inherit',
  windowsHide: true,
});

if (res.error) {
  console.error(`[build:core] Failed to run tsc: ${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

mkdirSync(join(distDir, 'mcp'), { recursive: true });
mkdirSync(join(distDir, 'hooks'), { recursive: true });

writeFileSync(
  join(distDir, 'mcp', 'worker.mjs'),
  [
    "import { main } from './server.js';",
    'main().catch((err) => {',
    "  process.stderr.write((err && err.stack ? err.stack : String(err)) + '\\n');",
    '  process.exit(1);',
    '});',
    '',
  ].join('\n'),
  'utf8',
);

writeFileSync(
  join(distDir, 'mcp', 'server.mjs'),
  [
    "import { main } from './supervisor.js';",
    'main().catch((err) => {',
    "  process.stderr.write((err && err.stack ? err.stack : String(err)) + '\\n');",
    '  process.exit(1);',
    '});',
    '',
  ].join('\n'),
  'utf8',
);

writeFileSync(
  join(distDir, 'cli.mjs'),
  [
    "import { main } from './cli.js';",
    'main().then(',
    '  (code) => {',
    "    if (typeof code === 'number' && code !== 0) process.exit(code);",
    '  },',
    '  (err) => {',
    "    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\\n');",
    '    process.exit(1);',
    '  },',
    ');',
    '',
  ].join('\n'),
  'utf8',
);

const hooks = ['guard-paths', 'scope-context', 'inject-conversation'];
for (const hook of hooks) {
  writeFileSync(join(distDir, 'hooks', hook + '.mjs'), [
    `import { main } from './${hook}.js';`,
    'process.exitCode = (await main()) ?? 0;',
    '',
  ].join('\n'), 'utf8');
}

const requiredOutputs = [
  'dist/cli.js',
  'dist/cli.mjs',
  'dist/mcp/server.js',
  'dist/mcp/server.mjs',
  'dist/mcp/supervisor.js',
  'dist/mcp/worker.mjs',
  ...hooks.flatMap(hook => [`dist/hooks/${hook}.js`, `dist/hooks/${hook}.mjs`]),
];

for (const rel of requiredOutputs) {
  const abs = join(REPO_ROOT, rel);
  if (!existsSync(abs) || statSync(abs).size === 0) {
    console.error(`[build:core] Missing or empty expected output: ${abs}`);
    process.exit(1);
  }
}

console.log('[build:core] Agy Hub core compiled successfully -> dist/');
