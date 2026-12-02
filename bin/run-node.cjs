'use strict';

var fs = require('fs');
var path = require('path');
var os = require('os');
var childProcess = require('child_process');

var REPO_ROOT = path.resolve(__dirname, '..');
var SIDECAR_ROOT = path.join(REPO_ROOT, 'sidecars', 'agy-hub');

function expandHome(raw) {
  if (!raw) return raw;
  if (raw === '~') return os.homedir();
  if (raw.indexOf('~/') === 0 || raw.indexOf('~\\') === 0) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

function parseSemver(str) {
  var m = String(str || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
}

function compareSemverDesc(a, b) {
  for (var i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}

function isElectronBinary(binPath) {
  var base = path.basename(String(binPath || '')).toLowerCase();
  return base.indexOf('antigravity') !== -1 || base.indexOf('electron') !== -1;
}

function buildProbeEnv(binPath, baseEnv) {
  var env = Object.assign({}, baseEnv || process.env);
  if (isElectronBinary(binPath) || (binPath === process.execPath && process.versions && process.versions.electron)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

function probeNodeVersion(binPath) {
  if (!binPath) return null;
  var resolved = path.resolve(expandHome(binPath));
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return null;
    }
  } catch (e) {
    return null;
  }

  var env = buildProbeEnv(resolved, process.env);
  var res = childProcess.spawnSync(resolved, ['-p', 'process.versions.node'], {
    env: env,
    encoding: 'utf8',
    timeout: 4000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  var ver = parseSemver(res.stdout);
  if (!ver || ver[0] < 20) return null;
  return {
    bin: resolved,
    version: ver,
    isElectron: isElectronBinary(resolved) || (resolved === process.execPath && Boolean(process.versions && process.versions.electron)),
  };
}

function collectVersionedNvmDirs(baseDir) {
  var results = [];
  if (!baseDir) return results;
  var resolvedBase = path.resolve(expandHome(baseDir));
  var entries;
  try {
    entries = fs.readdirSync(resolvedBase, { withFileTypes: true });
  } catch (e) {
    return results;
  }
  var parsed = [];
  for (var i = 0; i < entries.length; i += 1) {
    var ent = entries[i];
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    var ver = parseSemver(ent.name);
    if (ver && ver[0] >= 20) {
      parsed.push({ name: ent.name, ver: ver });
    }
  }
  parsed.sort(function (a, b) {
    return compareSemverDesc(a.ver, b.ver);
  });
  for (var j = 0; j < parsed.length; j += 1) {
    var dir = path.join(resolvedBase, parsed[j].name);
    if (process.platform === 'win32') {
      results.push(path.join(dir, 'node.exe'));
    } else {
      results.push(path.join(dir, 'bin', 'node'));
      results.push(path.join(dir, 'node'));
    }
  }
  return results;
}

function collectPathNodes() {
  var results = [];
  var rawPath = process.env.PATH || process.env.Path || '';
  if (!rawPath) return results;
  var parts = rawPath.split(path.delimiter);
  var names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  for (var i = 0; i < parts.length; i += 1) {
    var dir = parts[i].trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (var j = 0; j < names.length; j += 1) {
      results.push(path.join(dir, names[j]));
    }
  }
  return results;
}

function findNode20() {
  var checked = {};
  function tryCandidate(candidate) {
    if (!candidate) return null;
    var key = path.resolve(expandHome(candidate));
    if (process.platform === 'win32') key = key.toLowerCase();
    if (checked[key]) return null;
    checked[key] = true;
    return probeNodeVersion(candidate);
  }

  var explicitRaw = process.env.AGY_HUB_NODE_BIN || process.env.AGY_CODEX_NODE_BIN || '';
  if (explicitRaw && explicitRaw.trim()) {
    var explicit = tryCandidate(explicitRaw.trim());
    if (explicit) return explicit;
    throw new Error('AGY_HUB_NODE_BIN is set to "' + explicitRaw + '" but does not resolve to Node >= 20.');
  }

  if (process.versions && process.versions.node) {
    var curVer = parseSemver(process.versions.node);
    if (curVer && curVer[0] >= 20) {
      return {
        bin: process.execPath,
        version: curVer,
        isElectron: Boolean(process.versions.electron),
      };
    }
  }

  var pathNodes = collectPathNodes();
  for (var i = 0; i < pathNodes.length; i += 1) {
    var foundPath = tryCandidate(pathNodes[i]);
    if (foundPath) return foundPath;
  }

  var nvmCandidates = [];
  if (process.env.NVM_HOME) {
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(process.env.NVM_HOME, 'installs')));
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(process.env.NVM_HOME));
  }
  if (process.env.NVM_SYMLINK) {
    nvmCandidates.push(path.join(process.env.NVM_SYMLINK, process.platform === 'win32' ? 'node.exe' : 'node'));
  }
  if (process.env.LOCALAPPDATA) {
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'Author Software', 'nvm', 'installs')));
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'Author Software', 'nvm')));
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'nvm')));
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'fnm_multishells')));
  }
  if (process.env.APPDATA) {
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(process.env.APPDATA, 'nvm')));
  }
  if (process.env.ProgramFiles) {
    nvmCandidates.push(path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
  }
  if (process.platform !== 'win32') {
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(os.homedir(), '.nvm', 'versions', 'node')));
    nvmCandidates = nvmCandidates.concat(collectVersionedNvmDirs(path.join(os.homedir(), '.fnm', 'node-versions')));
    nvmCandidates.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node');
  }

  for (var j = 0; j < nvmCandidates.length; j += 1) {
    var foundNvm = tryCandidate(nvmCandidates[j]);
    if (foundNvm) return foundNvm;
  }

  var agyCandidates = [];
  if (process.env.LOCALAPPDATA) {
    agyCandidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe'));
    agyCandidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe'));
  }
  agyCandidates.push('D:\\Programs\\Antigravity\\Antigravity.exe');
  for (var k = 0; k < agyCandidates.length; k += 1) {
    var foundAgy = tryCandidate(agyCandidates[k]);
    if (foundAgy) return foundAgy;
  }

  throw new Error(
    'Unable to locate Node.js >= 20 (checked AGY_HUB_NODE_BIN, process.execPath, PATH, NVM, ProgramFiles, and Antigravity.exe).'
  );
}

function buildChildEnv(nodeInfo, stripOuterNpm) {
  var env = Object.assign({}, process.env);
  if (stripOuterNpm) {
    var keys = Object.keys(env);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var lower = k.toLowerCase();
      if (lower.indexOf('npm_config_') === 0 || lower === 'npm_execpath' || lower === 'npm_node_execpath') {
        delete env[k];
      }
    }
  }
  if (nodeInfo.isElectron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  var binDir = path.dirname(nodeInfo.bin);
  var curPath = env.PATH || env.Path || '';
  env.PATH = binDir + (curPath ? path.delimiter + curPath : '');
  if (env.Path !== undefined) env.Path = env.PATH;
  return env;
}

function findNpmCli(nodeInfo) {
  if (!nodeInfo || !nodeInfo.bin) return null;
  var binDir = path.dirname(nodeInfo.bin);
  var candidates = [
    path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (var i = 0; i < candidates.length; i += 1) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return null;
}

function findTscCli() {
  var candidates = [
    path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.join(SIDECAR_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
  ];
  for (var i = 0; i < candidates.length; i += 1) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  console.error('[run-node] TypeScript compiler not found. Ensure node_modules/typescript is installed.');
  process.exit(1);
}

function runSyncOrExit(nodeInfo, args, cwd, stripOuterNpm) {
  var res = childProcess.spawnSync(nodeInfo.bin, args, {
    cwd: cwd || process.cwd(),
    env: buildChildEnv(nodeInfo, stripOuterNpm),
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) {
    console.error('[run-node] Failed to execute ' + nodeInfo.bin + ': ' + res.error.message);
    process.exit(1);
  }
  if (typeof res.status === 'number' && res.status !== 0) {
    process.exit(res.status);
  }
  if (res.signal) {
    console.error('[run-node] Process terminated by signal ' + res.signal);
    process.exit(1);
  }
}

function spawnPassthrough(nodeInfo, args, cwd, stripOuterNpm) {
  var child = childProcess.spawn(nodeInfo.bin, args, {
    cwd: cwd || process.cwd(),
    env: buildChildEnv(nodeInfo, stripOuterNpm),
    stdio: 'inherit',
    windowsHide: true,
  });

  function forwardSignal(sig) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(sig); } catch (e) {}
    }
  }
  process.on('SIGINT', function () { forwardSignal('SIGINT'); });
  process.on('SIGTERM', function () { forwardSignal('SIGTERM'); });

  child.on('error', function (err) {
    console.error('[run-node] Failed to start ' + nodeInfo.bin + ': ' + err.message);
    process.exit(1);
  });
  child.on('exit', function (code, signal) {
    if (typeof code === 'number') {
      process.exit(code);
    }
    if (signal) {
      process.exit(1);
    }
    process.exit(0);
  });
}

function collectTestFilesRecursive(dir, relBase) {
  if (!fs.existsSync(dir)) return [];
  var entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort(function (a, b) { return a.name.localeCompare(b.name); });
  var files = [];
  for (var i = 0; i < entries.length; i += 1) {
    var ent = entries[i];
    if (ent.name === 'e2e' || ent.name === 'helpers' || ent.name === 'node_modules') continue;
    var abs = path.join(dir, ent.name);
    var rel = relBase ? path.join(relBase, ent.name) : ent.name;
    if (ent.isDirectory()) {
      files = files.concat(collectTestFilesRecursive(abs, rel));
    } else if (ent.isFile() && ent.name.slice(-9) === '.test.mjs') {
      files.push(rel);
    }
  }
  return files;
}

function main() {
  var argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.error('Usage: node bin/run-node.cjs [--npm|--typecheck|--build|--test|--exec] [args...]');
    process.exit(1);
  }

  var nodeInfo = findNode20();
  var cmd = argv[0];
  var rest = argv.slice(1);

  if (cmd === '--npm') {
    var npmCli = findNpmCli(nodeInfo);
    if (!npmCli) {
      console.error('[run-node] Could not find npm-cli.js alongside ' + nodeInfo.bin);
      process.exit(1);
    }
    runSyncOrExit(nodeInfo, [npmCli].concat(rest), process.cwd(), true);
    return;
  }

  if (cmd === '--typecheck') {
    var tsc = findTscCli();
    runSyncOrExit(nodeInfo, [path.join(REPO_ROOT, 'scripts', 'build-core.mjs')], REPO_ROOT);
    runSyncOrExit(nodeInfo, [tsc, '--noEmit', '-p', 'tsconfig.json'], REPO_ROOT);
    runSyncOrExit(nodeInfo, [tsc, '--noEmit', '-p', 'tsconfig.json'], SIDECAR_ROOT);
    runSyncOrExit(nodeInfo, [tsc, '--noEmit', '-p', 'tsconfig.web.json'], SIDECAR_ROOT);
    runSyncOrExit(nodeInfo, [tsc, '--noEmit', '-p', path.join('scripts', 'tsconfig.json')], REPO_ROOT);
    return;
  }

  if (cmd === '--build') {
    runSyncOrExit(nodeInfo, [path.join(REPO_ROOT, 'scripts', 'build-core.mjs')].concat(rest), REPO_ROOT);
    runSyncOrExit(nodeInfo, [path.join(SIDECAR_ROOT, 'scripts', 'build.mjs')].concat(rest), SIDECAR_ROOT);
    runSyncOrExit(nodeInfo, [path.join(REPO_ROOT, 'scripts', 'build-scripts.mjs')].concat(rest), REPO_ROOT);
    return;
  }

  if (cmd === '--test') {
    runSyncOrExit(nodeInfo, [path.join(REPO_ROOT, 'scripts', 'build-core.mjs')], REPO_ROOT);
    runSyncOrExit(nodeInfo, [path.join(SIDECAR_ROOT, 'scripts', 'build.mjs')], SIDECAR_ROOT);
    runSyncOrExit(nodeInfo, [path.join(REPO_ROOT, 'scripts', 'build-scripts.mjs')], REPO_ROOT);
    if (rest.length > 0) {
      runSyncOrExit(nodeInfo, ['--test'].concat(rest), REPO_ROOT);
      return;
    }
    var rootTests = collectTestFilesRecursive(path.join(REPO_ROOT, 'tests'), 'tests');
    var sidecarTests = collectTestFilesRecursive(path.join(SIDECAR_ROOT, 'tests'), path.join('sidecars', 'agy-hub', 'tests'));
    var scriptTests = collectTestFilesRecursive(path.join(REPO_ROOT, 'scripts', 'tests'), path.join('scripts', 'tests'));
    var allTests = rootTests.concat(sidecarTests).concat(scriptTests);
    if (allTests.length === 0) {
      console.error('[run-node] No .test.mjs files found.');
      process.exit(1);
    }
    runSyncOrExit(nodeInfo, ['--test'].concat(allTests), REPO_ROOT);
    return;
  }

  if (cmd === '--exec') {
    if (rest.length === 0) {
      console.error('[run-node] --exec requires a script argument.');
      process.exit(1);
    }
    spawnPassthrough(nodeInfo, rest, process.cwd(), false);
    return;
  }

  spawnPassthrough(nodeInfo, argv, process.cwd(), false);
}

if (require.main === module) {
  main();
}

module.exports = {
  findNode20: findNode20,
  findNpmCli: findNpmCli,
  probeNodeVersion: probeNodeVersion,
  buildChildEnv: buildChildEnv,
};
