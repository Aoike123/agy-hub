import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
  console.error('[build:scripts] TypeScript compiler missing. Run npm install first.');
  process.exit(1);
}

const TSCONFIG_PATH = join(HERE, 'tsconfig.json');
const DIST_DIR = join(HERE, 'dist');

rmSync(DIST_DIR, { recursive: true, force: true });

const env = { ...process.env };
if (process.versions.electron) {
  env.ELECTRON_RUN_AS_NODE = '1';
}

const res = spawnSync(process.execPath, [tscPath, '-p', TSCONFIG_PATH], {
  cwd: HERE,
  env,
  stdio: 'inherit',
  windowsHide: true,
});

if (res.error) {
  console.error(`[build:scripts] Failed to execute tsc: ${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

function rewriteJsToMjs(dir) {
  if (!existsSync(dir)) return;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) {
      rewriteJsToMjs(abs);
      continue;
    }
    if (!ent.isFile() || !ent.name.endsWith('.js')) continue;
    const raw = readFileSync(abs, 'utf8');
    const rewritten = raw.replace(
      /(from\s+['"](\.\.?\/[^'"]+)\.js['"]|import\s*\(\s*['"](\.\.?\/[^'"]+)\.js['"]\s*\))/g,
      (match) => match.replace(/\.js(['"])/, '.mjs$1'),
    );
    const targetMjs = abs.slice(0, -3) + '.mjs';
    writeFileSync(targetMjs, rewritten, 'utf8');
    unlinkSync(abs);
  }
}

rewriteJsToMjs(DIST_DIR);

const requiredOutputs = [
  'build-release.mjs',
  'auto-push.mjs',
];

for (const rel of requiredOutputs) {
  const abs = join(DIST_DIR, rel);
  if (!existsSync(abs) || statSync(abs).size === 0) {
    console.error(`[build:scripts] Missing or empty expected output: ${abs}`);
    process.exit(1);
  }
}

console.log('[build:scripts] Scripts compiled successfully -> scripts/dist/*.mjs');
