import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIDECAR_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(SIDECAR_ROOT, '..', '..');

const TSC_PATH = [
  join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
  join(SIDECAR_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
].find((p) => existsSync(p));

if (!TSC_PATH) {
  console.error('[build:sidecar] TypeScript compiler missing. Run npm install first.');
  process.exit(1);
}

function runTsc(tsconfig) {
  const env = { ...process.env };
  if (process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const res = spawnSync(process.execPath, [TSC_PATH, '-p', tsconfig], {
    cwd: SIDECAR_ROOT,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) {
    console.error(`[build:sidecar] Failed to run tsc -p ${tsconfig}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

const distDir = join(SIDECAR_ROOT, 'dist');
rmSync(distDir, { recursive: true, force: true });

runTsc('tsconfig.json');
runTsc('tsconfig.web.json');

mkdirSync(distDir, { recursive: true });
writeFileSync(join(distDir, 'main.mjs'), "export * from './main.js';\n", 'utf8');

const requiredOutputs = [
  'dist/main.js',
  'dist/main.mjs',
  'dist/actions.js',
  'dist/antigravity.js',
  'dist/updater.js',
  'dist/web-bundle.js',
  'dist/web/types.js',
  'dist/web/i18n.js',
  'dist/web/api.js',
  'dist/web/app.js',
  'dist/web/views/controls.js',
  'dist/web/views/engines.js',
  'dist/web/views/responsibilities.js',
  'dist/web/views/run-tree.js',
  'dist/web/views/run-detail.js',
  'dist/web/views/review-drawer.js',
  'dist/web/views/stats.js',
  'dist/web/views/status-strip.js',
];

for (const rel of requiredOutputs) {
  const abs = join(SIDECAR_ROOT, rel);
  if (!existsSync(abs) || statSync(abs).size === 0) {
    console.error(`[build:sidecar] Missing or empty expected build output: ${abs}`);
    process.exit(1);
  }
}

console.log('[build:sidecar] Agy Hub sidecar compiled successfully -> sidecars/agy-hub/dist/main.mjs');
