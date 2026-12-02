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

function probeNodeVersion(binPath, minMajor) {
  var requiredMajor = typeof minMajor === 'number' ? minMajor : 20;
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
  if (!ver || ver[0] < requiredMajor) return null;
  return {
    bin: resolved,
    version: ver,
    isElectron: isElectronBinary(resolved) || (resolved === process.execPath && Boolean(process.versions && process.versions.electron)),
  };
}

function collectVersionedNvmDirs(baseDir, minMajor) {
  var requiredMajor = typeof minMajor === 'number' ? minMajor : 20;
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
    if (ver && ver[0] >= requiredMajor) {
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

function collectPathBins(names) {
  var results = [];
  var rawPath = process.env.PATH || process.env.Path || '';
  if (!rawPath) return results;
  var parts = rawPath.split(path.delimiter);
  for (var i = 0; i < parts.length; i += 1) {
    var dir = parts[i].trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (var j = 0; j < names.length; j += 1) {
      results.push(path.join(dir, names[j]));
    }
  }
  return results;
}

function collectPathNodes() {
  return collectPathBins(process.platform === 'win32' ? ['node.exe'] : ['node']);
}

function collectAntigravityCandidates() {
  var candidates = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe'));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'Antigravity.exe'));
    }
    if (process.env.ProgramFiles) {
      candidates.push(path.join(process.env.ProgramFiles, 'Antigravity', 'Antigravity.exe'));
    }
    candidates.push('D:\\Programs\\Antigravity\\Antigravity.exe');
    candidates = candidates.concat(collectPathBins(['Antigravity.exe', 'antigravity.exe']));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/MacOS/Antigravity');
    candidates.push(path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity'));
    candidates = candidates.concat(collectPathBins(['antigravity', 'Antigravity']));
  } else {
    candidates.push('/usr/share/antigravity/antigravity');
    candidates.push('/opt/antigravity/antigravity');
    candidates.push(path.join(os.homedir(), '.local', 'share', 'antigravity', 'antigravity'));
    candidates = candidates.concat(collectPathBins(['antigravity']));
  }
  return candidates;
}

function findAntigravityNode(minMajor) {
  var requiredMajor = typeof minMajor === 'number' ? minMajor : 24;
  var checked = {};
  var candidates = collectAntigravityCandidates();
  for (var i = 0; i < candidates.length; i += 1) {
    var candidate = candidates[i];
    if (!candidate) continue;
    var key = path.resolve(expandHome(candidate));
    if (process.platform === 'win32') key = key.toLowerCase();
    if (checked[key]) continue;
    checked[key] = true;
    var found = probeNodeVersion(candidate, requiredMajor);
    if (found) return found;
  }
  return null;
}

function collectSystemNodeCandidates(minMajor) {
  var requiredMajor = typeof minMajor === 'number' ? minMajor : 20;
  var candidates = collectPathNodes();
  if (process.env.NVM_HOME) {
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(process.env.NVM_HOME, 'installs'), requiredMajor));
    candidates = candidates.concat(collectVersionedNvmDirs(process.env.NVM_HOME, requiredMajor));
  }
  if (process.env.NVM_SYMLINK) {
    candidates.push(path.join(process.env.NVM_SYMLINK, process.platform === 'win32' ? 'node.exe' : 'node'));
  }
  if (process.env.LOCALAPPDATA) {
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'Author Software', 'nvm', 'installs'), requiredMajor));
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'Author Software', 'nvm'), requiredMajor));
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'nvm'), requiredMajor));
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(process.env.LOCALAPPDATA, 'fnm_multishells'), requiredMajor));
  }
  if (process.env.APPDATA) {
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(process.env.APPDATA, 'nvm'), requiredMajor));
  }
  if (process.env.ProgramFiles) {
    candidates.push(path.join(process.env.ProgramFiles, 'nodejs', 'node.exe'));
  }
  if (process.platform !== 'win32') {
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(os.homedir(), '.nvm', 'versions', 'node'), requiredMajor));
    candidates = candidates.concat(collectVersionedNvmDirs(path.join(os.homedir(), '.fnm', 'node-versions'), requiredMajor));
    candidates.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node');
  }
  return candidates;
}

function findNode24() {
  var checked = {};
  function tryCandidate(candidate, minMajor) {
    if (!candidate) return null;
    var key = path.resolve(expandHome(candidate));
    if (process.platform === 'win32') key = key.toLowerCase();
    var cacheKey = key + '@' + String(minMajor);
    if (checked[cacheKey]) return null;
    checked[cacheKey] = true;
    return probeNodeVersion(candidate, minMajor);
  }

  // 1. Explicit override
  var explicitRaw = process.env.AGY_HUB_NODE_BIN || '';
  if (explicitRaw && explicitRaw.trim()) {
    var explicit = tryCandidate(explicitRaw.trim(), 20);
    if (explicit) return explicit;
    throw new Error('AGY_HUB_NODE_BIN is set to "' + explicitRaw + '" but does not resolve to Node >= 20.');
  }

  var curVer = process.versions && process.versions.node ? parseSemver(process.versions.node) : null;
  var curIsElectron = Boolean(process.versions && process.versions.electron);

  // 2. Current process if already running inside Antigravity Electron Node >= 24
  if (curIsElectron && curVer && curVer[0] >= 24) {
    return {
      bin: process.execPath,
      version: curVer,
      isElectron: true,
    };
  }

  // 3. Antigravity built-in Electron Node >= 24 (zero external Node dependency)
  var agyNode = findAntigravityNode(24);
  if (agyNode) return agyNode;

  // 4. Current process if Node >= 24
  if (curVer && curVer[0] >= 24) {
    return {
      bin: process.execPath,
      version: curVer,
      isElectron: curIsElectron,
    };
  }

  // 5. System PATH / NVM / fnm Node >= 24
  var nodes24 = collectSystemNodeCandidates(24);
  for (var i = 0; i < nodes24.length; i += 1) {
    var found24 = tryCandidate(nodes24[i], 24);
    if (found24) return found24;
  }

  // 6. Fallback to Node >= 20 (for CI / legacy test runners)
  if (curVer && curVer[0] >= 20) {
    return {
      bin: process.execPath,
      version: curVer,
      isElectron: curIsElectron,
    };
  }
  var nodes20 = collectSystemNodeCandidates(20);
  for (var j = 0; j < nodes20.length; j += 1) {
    var found20 = tryCandidate(nodes20[j], 20);
    if (found20) return found20;
  }

  throw new Error(
    'Unable to locate Antigravity built-in Node 24 or system Node.js >= 20 (checked AGY_HUB_NODE_BIN, Antigravity binary, process.execPath, PATH, NVM, and ProgramFiles).'
  );
}

function findNode20() {
  return findNode24();
}

function findStandardNode(minMajor) {
  var requiredMajor = typeof minMajor === 'number' ? minMajor : 20;
  var checked = {};
  function tryStd(candidate, minM) {
    if (!candidate) return null;
    var key = path.resolve(expandHome(candidate));
    if (process.platform === 'win32') key = key.toLowerCase();
    var cacheKey = key + '@' + String(minM);
    if (checked[cacheKey]) return null;
    checked[cacheKey] = true;
    var found = probeNodeVersion(candidate, minM);
    return found && !found.isElectron ? found : null;
  }

  var explicitRaw = process.env.AGY_HUB_NODE_BIN || '';
  if (explicitRaw && explicitRaw.trim()) {
    var explicit = tryStd(explicitRaw.trim(), requiredMajor);
    if (explicit) return explicit;
  }

  var curVer = process.versions && process.versions.node ? parseSemver(process.versions.node) : null;
  var curIsElectron = Boolean(process.versions && process.versions.electron);
  if (!curIsElectron && curVer && curVer[0] >= requiredMajor) {
    return {
      bin: process.execPath,
      version: curVer,
      isElectron: false,
    };
  }

  var nodes24 = collectSystemNodeCandidates(24);
  for (var i = 0; i < nodes24.length; i += 1) {
    var found24 = tryStd(nodes24[i], 24);
    if (found24) return found24;
  }

  var nodesMin = collectSystemNodeCandidates(requiredMajor);
  for (var j = 0; j < nodesMin.length; j += 1) {
    var foundMin = tryStd(nodesMin[j], requiredMajor);
    if (foundMin) return foundMin;
  }

  return null;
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

function main() {
  var argv = process.argv.slice(2);
  if (argv.length === 0) {
    console.error('Usage: node bin/run-node.cjs [--npm|--typecheck|--build|--exec] [args...]');
    process.exit(1);
  }

  var nodeInfo = findNode24();
  var cmd = argv[0];
  var rest = argv.slice(1);

  if (cmd === '--print-node') {
    process.stdout.write(JSON.stringify(nodeInfo) + '\n');
    return;
  }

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
  findNode24: findNode24,
  findNode20: findNode20,
  findStandardNode: findStandardNode,
  findAntigravityNode: findAntigravityNode,
  findNpmCli: findNpmCli,
  probeNodeVersion: probeNodeVersion,
  buildChildEnv: buildChildEnv,
};
