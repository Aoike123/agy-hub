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

const { default: ts } = await import('typescript');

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

function buildBootstrap() {
  const main = join(distDir, 'main.js');
  const updater = join(distDir, 'updater.js');
  const atomic = join(REPO_ROOT, 'dist', 'core', 'fs-atomic.js');
  const program = ts.createProgram([atomic, updater, main], { allowJs: true, noResolve: true, noLib: true });
  const checker = program.getTypeChecker();
  const imports = new Map([['node:fs', new Set(['realpathSync'])], ['node:path', new Set()]]);
  const globals = new Set();
  const declarations = new Set();

  // Inline the compiled recovery path, including its file lock. Any plugin module
  // imported before recovery could itself be one of the files awaiting rollback.
  function includeFunction(file, name) {
    const fn = program.getSourceFile(file)?.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === name);
    if (!fn) throw new Error(`Missing bootstrap function ${name} in ${file}`);
    include(fn);
  }

  function include(statement) {
    if (declarations.has(statement)) return;
    declarations.add(statement);
    ts.forEachChild(statement, visit);
  }

  function visit(node) {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const decl = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (decl && ts.isImportSpecifier(decl)) {
        const from = decl.parent.parent.parent.moduleSpecifier.text;
        const name = (decl.propertyName ?? decl.name).text;
        if (imports.has(from)) {
          imports.get(from).add(decl.getText());
        } else if (from.startsWith('.')) {
          includeFunction(resolve(dirname(decl.getSourceFile().fileName), from), name);
        } else if (from === 'node:crypto' && name === 'randomUUID') {
          globals.add(`  const ${decl.name.text} = () => globalThis.crypto.randomUUID();`);
        } else {
          throw new Error(`Unsupported bootstrap import ${name} from ${from}`);
        }
      } else if (decl) {
        const statement = ts.isVariableDeclaration(decl) ? decl.parent.parent : decl;
        if (statement.parent === node.getSourceFile()) include(statement);
      }
    }
    ts.forEachChild(node, visit);
  }

  includeFunction(updater, 'recoverAtRoot');
  const mainExports = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(main)))
    .map(symbol => symbol.name).filter(name => name !== 'default').sort();
  const recovery = program.getSourceFiles().flatMap(file => file.statements.filter(s => declarations.has(s)))
    .map(s => s.getText().replace(/^export /, '')).join('\n\n');
  return [
    ...Array.from(imports, ([from, names]) => `import { ${[...names].sort().join(', ')} } from '${from}';`),
    "import { fileURLToPath } from 'node:url';",
    '',
    '{',
    ...globals,
    recovery.replace(/^./gm, '  $&'),
    "  await recoverAtRoot(realpathSync(fileURLToPath(new URL('../../../', import.meta.url))));",
    '}',
    '',
    `export const {\n  ${mainExports.join(',\n  ')}\n} = await import('./main.js');`,
    '',
  ].join('\n');
}

mkdirSync(distDir, { recursive: true });
writeFileSync(join(distDir, 'main.mjs'), buildBootstrap(), 'utf8');

const requiredOutputs = [
  'dist/main.js',
  'dist/main.mjs',
  'dist/actions.js',
  'dist/antigravity.js',
  'dist/browser-routes.js',
  'dist/run-stream-routes.js',
  'dist/updater.js',
  'dist/web-bundle.js',
  'dist/web/types.js',
  'dist/web/i18n.js',
  'dist/web/api.js',
  'dist/web/app.js',
  'dist/web/stream-smoother.js',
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
