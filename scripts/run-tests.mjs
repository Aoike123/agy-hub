import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const TESTS_DIR = join(HERE, 'tests');

function collectTestFiles() {
  if (!existsSync(TESTS_DIR)) return [];
  return readdirSync(TESTS_DIR, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith('.test.mjs'))
    .map((ent) => join('scripts', 'tests', ent.name))
    .sort((a, b) => a.localeCompare(b));
}

const requested = process.argv.slice(2);
const testFiles = requested.length > 0 ? requested : collectTestFiles();

if (testFiles.length === 0) {
  console.error(`[test:scripts] No .test.mjs files found in ${TESTS_DIR}`);
  process.exit(1);
}

const env = { ...process.env };
if (process.versions.electron) {
  env.ELECTRON_RUN_AS_NODE = '1';
}

const res = spawnSync(process.execPath, ['--test', ...testFiles], {
  cwd: REPO_ROOT,
  env,
  stdio: 'inherit',
  windowsHide: true,
});

if (res.error) {
  console.error(`[test:scripts] Failed to execute node --test: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
