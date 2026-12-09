const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-win-sandbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DSH Windows ACL errors are detected without catching unrelated failures', () => {
  const { isDshWindowsAclError } = require('../dist/core/windows-sandbox.js');
  for (const text of [
    'sandbox-local: windows-acl failed with Win32 5',
    'sandbox-local: windows-acl: SetNamedSecurityInfoW returned 5',
    'sandbox-local: windows-acl denied SANDBOX_PREPARATION_FAILED',
    'prefix sandbox-local: WINDOWS-ACL failed with Win32 5 suffix',
  ]) {
    assert.equal(isDshWindowsAclError(text), true, text);
  }
  for (const text of [
    '', 'sandbox-local: permission denied', 'Win32 5 without the ACL marker',
    'SANDBOX_PREPARATION_FAILED: missing runtime', 'windows-acl succeeded',
  ]) {
    assert.equal(isDshWindowsAclError(text), false, text);
  }
});

test('Windows ACL hints are localized and include the workspace and repair script', () => {
  const { formatDshWindowsAclHint } = require('../dist/core/windows-sandbox.js');
  const zh = formatDshWindowsAclHint('D:\\Code\\Example');
  assert.match(zh, /Windows NTFS/);
  assert.match(zh, /D:\\Code\\Example/);
  assert.match(zh, /WRITE_OWNER\/WRITE_DAC/);
  assert.match(zh, /diagnose-windows-sandbox-acl\.ps1/);
  assert.match(formatDshWindowsAclHint(''), /Windows NTFS/);
  assert.doesNotMatch(formatDshWindowsAclHint(''), /（）/);

  const en = formatDshWindowsAclHint('D:\\Code\\Example', 'en');
  assert.match(en, /Windows NTFS ACL issue/);
  assert.match(en, /D:\\Code\\Example/);
  assert.match(en, /WRITE_OWNER\/WRITE_DAC/);
  assert.match(en, /diagnose-windows-sandbox-acl\.ps1/);
  assert.doesNotMatch(en, /Windows NTFS 权限异常/);
  assert.doesNotMatch(formatDshWindowsAclHint('', 'en'), /\(\)/);
});

test('findDshAclRepairScript only returns the installed DSH helper', t => {
  const { findDshAclRepairScript } = require('../dist/core/windows-sandbox.js');
  assert.equal(findDshAclRepairScript(''), null);
  const dataDir = fixture(t);
  assert.equal(findDshAclRepairScript(dataDir), null);
  const script = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai',
    'dsh-sandbox-windows-acl', 'assets', 'diagnose-windows-sandbox-acl', 'scripts',
    'diagnose-windows-sandbox-acl.ps1');
  mkdirSync(join(script, '..'), { recursive: true });
  writeFileSync(script, '# fixture');
  assert.equal(findDshAclRepairScript(dataDir), script);
  assert.equal(findDshAclRepairScript(join(dataDir, 'missing')), null);
});

test('repairWindowsWorkspaceAcl rejects empty, relative, root, system and missing paths', async t => {
  const { repairWindowsWorkspaceAcl } = require('../dist/core/windows-sandbox.js');
  const dataDir = fixture(t);
  const workspace = join(dataDir, 'workspace');
  mkdirSync(workspace);
  const invalid = [{}, { path: '' }, { path: '   ' }, { path: 'relative/workspace' },
    { path: join(dataDir, 'missing-workspace') }, { path: dataDir }];
  if (process.platform === 'win32') {
    invalid.push({ path: 'C:\\' }, { path: 'D:/' }, { path: 'C:\\Windows\\Temp' },
      { path: '\\\\server\\share\\' }, { path: '\\\\server\\share' });
    invalid.push({ path: join('C:\\Windows', 'agy-hub-workspace') });
  }
  for (const input of invalid) {
    const result = await repairWindowsWorkspaceAcl(input.path, dataDir);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.equal(result.backup_dir, '');
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
  }

  if (process.platform === 'win32') {
    const relative = await repairWindowsWorkspaceAcl('relative/workspace', dataDir);
    assert.match(relative.error, /absolute directory path/i);
    for (const path of ['C:\\', 'D:/', '\\\\server\\share\\']) {
      assert.match((await repairWindowsWorkspaceAcl(path, dataDir)).error, /drive root or UNC share root/i, path);
    }
    for (const path of ['C:\\Windows\\Temp', join('C:\\Windows', 'agy-hub-workspace')]) {
      assert.match((await repairWindowsWorkspaceAcl(path, dataDir)).error, /system folder/i, path);
    }
    const missing = await repairWindowsWorkspaceAcl(join(dataDir, 'missing-workspace'), dataDir);
    assert.match(missing.error, /does not exist or is not a directory/i);
    const validNoScript = await repairWindowsWorkspaceAcl(workspace, dataDir);
    assert.match(validNoScript.error, /repair script was not found/i);
  } else {
    const unsupported = await repairWindowsWorkspaceAcl(workspace, dataDir);
    assert.match(unsupported.error, /only supported on Windows/i);
  }
});
