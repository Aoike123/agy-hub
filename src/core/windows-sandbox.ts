import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { runSubprocess } from './subprocess.js';

export type WindowsWorkspaceAclCheckResult = {
  supported: boolean;
  ok: boolean;
  path: string;
  missing_write_owner?: boolean;
  missing_write_dac?: boolean;
  detail?: string;
  repair_script_path?: string;
};

const ACL_CACHE_TTL_MS = 60_000;
const DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]?$/;
const UNC_ROOT_RE = /^\\\\[^\\]+[\\/]+[^\\]+[\\/]?$/;
const SYSTEM_DIR_NAMES = new Set(['windows', 'program files', 'program files (x86)', 'system32']);
const aclCache = new Map<string, { result: WindowsWorkspaceAclCheckResult; expiresAt: number }>();

export function findDshAclRepairScript(dataDir: string): string | null {
  if (!String(dataDir || '').trim()) return null;
  const scriptPath = join(dataDir, 'runtimes', 'dsh', 'node_modules', '@deepseek-ai',
    'dsh-sandbox-windows-acl', 'assets', 'diagnose-windows-sandbox-acl', 'scripts', 'diagnose-windows-sandbox-acl.ps1');
  return existsSync(scriptPath) ? scriptPath : null;
}

export function invalidateWindowsAclCache(workspacePath?: string): void {
  if (workspacePath === undefined) aclCache.clear();
  else aclCache.delete(resolve(String(workspacePath)).toLowerCase());
}

function aclProbeScript(target: string): string {
  const literal = "'" + target.replaceAll("'", "''") + "'";
  return String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class AgyHubAclProbe { [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t); [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h); }'
function Invoke-AgyHubAclProbe([string]$Target, [uint32]$Access) {
  $h = [AgyHubAclProbe]::CreateFileW($Target, $Access, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
  if ($h.ToInt64() -eq -1) { return "0:$([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  [void][AgyHubAclProbe]::CloseHandle($h)
  return '1:0'
}
$dac = Invoke-AgyHubAclProbe ${literal} 0x00040000
$owner = Invoke-AgyHubAclProbe ${literal} 0x00080000
Write-Output ("DAC={0};OWNER={1}" -f $dac, $owner)`;
}

function probeWindowsAcl(target: string): { hasDac: boolean; hasOwner: boolean; detail: string } {
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', aclProbeScript(target)],
    { timeout: 3000, encoding: 'utf8', windowsHide: true });
  const stdout = typeof run.stdout === 'string' ? run.stdout : '';
  const match = /DAC=(\d):(\d+);OWNER=(\d):(\d+)/.exec(stdout);
  if (!match) {
    const stderr = typeof run.stderr === 'string' ? run.stderr.trim() : '';
    const reason = run.error?.message || stderr || (run.signal ? `terminated by ${run.signal}` : 'no probe output');
    return { hasDac: false, hasOwner: false, detail: `ACL probe failed: ${reason.slice(0, 300)}` };
  }
  const hasDac = match[1] === '1';
  const hasOwner = match[3] === '1';
  const dac = hasDac ? 'WRITE_DAC granted' : `WRITE_DAC denied (Win32 ${match[2]})`;
  const owner = hasOwner ? 'WRITE_OWNER granted' : `WRITE_OWNER denied (Win32 ${match[4]})`;
  return { hasDac, hasOwner, detail: `${dac}; ${owner}` };
}

export function checkWindowsWorkspaceAcl(workspacePath: string, dataDir?: string): WindowsWorkspaceAclCheckResult {
  const requested = String(workspacePath || '').trim();
  if (process.platform !== 'win32') return { supported: false, ok: true, path: workspacePath };

  const resolvedPath = resolve(requested || '.');
  const repairScriptPath = dataDir ? findDshAclRepairScript(dataDir) ?? undefined : undefined;
  const cached = aclCache.get(resolvedPath.toLowerCase());
  if (cached && cached.expiresAt > Date.now()) return { ...cached.result, repair_script_path: repairScriptPath };

  let isDirectory = false;
  try { isDirectory = statSync(resolvedPath, { throwIfNoEntry: false })?.isDirectory() === true; } catch { /* missing */ }
  if (!isDirectory) {
    return { supported: true, ok: false, path: resolvedPath, repair_script_path: repairScriptPath,
      detail: `Workspace path does not exist or is not a directory: ${resolvedPath}` };
  }

  const probe = probeWindowsAcl(resolvedPath);
  const result: WindowsWorkspaceAclCheckResult = {
    supported: true,
    ok: probe.hasDac && probe.hasOwner,
    path: resolvedPath,
    missing_write_dac: !probe.hasDac,
    missing_write_owner: !probe.hasOwner,
    detail: probe.detail,
    repair_script_path: repairScriptPath,
  };
  aclCache.set(resolvedPath.toLowerCase(), { result, expiresAt: Date.now() + ACL_CACHE_TTL_MS });
  return result;
}

export async function repairWindowsWorkspaceAcl(workspacePath: string, dataDir: string, backupRoot?: string):
  Promise<{ ok: boolean; path: string; backup_dir: string; recap?: unknown; output: string; error?: string }> {
  const requested = String(workspacePath || '').trim();
  if (process.platform !== 'win32') {
    return { ok: false, path: requested, backup_dir: '', output: '',
      error: 'Windows workspace ACL repair is only supported on Windows.' };
  }
  const resolvedPath = requested ? resolve(requested) : '';
  const fail = (error: string) => ({ ok: false as const, path: resolvedPath, backup_dir: '', output: '', error });

  if (!requested || !isAbsolute(requested)) return fail('workspacePath must be a non-empty absolute directory path.');
  if (DRIVE_ROOT_RE.test(resolvedPath) || UNC_ROOT_RE.test(resolvedPath)) {
    return fail('Refusing to repair a drive root or UNC share root.');
  }
  if (resolvedPath.split(/[\\/]+/).some(segment => SYSTEM_DIR_NAMES.has(segment.toLowerCase()))) {
    return fail('Refusing to repair a Windows system folder or a path inside one.');
  }
  if (statSync(resolvedPath, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return fail(`Workspace path does not exist or is not a directory: ${resolvedPath}`);
  }

  const repairScriptPath = findDshAclRepairScript(dataDir);
  if (!repairScriptPath) return fail('DSH ACL repair script was not found in the installed DSH runtime.');
  const backupDir = backupRoot || join(dataDir, 'acl-backups', String(Date.now()));
  try { mkdirSync(backupDir, { recursive: true }); }
  catch (err) { return fail(`Unable to create ACL backup directory "${backupDir}": ${(err as Error).message}`); }

  const run = await runSubprocess('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', repairScriptPath,
      '-Path', resolvedPath, '-AllowRoot', resolvedPath, '-Out', backupDir], { timeoutMs: 30_000 });
  const output = [run.stdout, run.stderr].map(part => part.trim()).filter(Boolean).join('\n').trim();
  let recap: unknown;
  const recapMatch = /RECAP\s+(\{[^\r\n]*\})/.exec(output);
  if (recapMatch) {
    try { recap = JSON.parse(recapMatch[1]); } catch { recap = undefined; }
  }
  invalidateWindowsAclCache(resolvedPath);

  const recapObj = recap && typeof recap === 'object' ? recap as Record<string, unknown> : null;
  const recapOk = typeof recapObj?.ok === 'boolean' ? recapObj.ok : undefined;
  const ok = !run.timedOut && !run.errorCode && run.exitCode === 0 && recapOk !== false;
  const recapError = typeof recapObj?.error === 'string' ? recapObj.error.trim() : '';
  const error = ok ? undefined : run.timedOut ? 'ACL repair timed out after 30 seconds.'
    : recapError || output || `ACL repair failed with exit code ${run.exitCode}.`;
  return { ok, path: resolvedPath, backup_dir: backupDir, ...(recap === undefined ? {} : { recap }), output,
    ...(error ? { error } : {}) };
}

export function isDshWindowsAclError(text: string): boolean {
  return /sandbox-local:\s*windows-acl.*(?:Win32\s*5|SetNamedSecurityInfoW|SANDBOX_PREPARATION_FAILED)/i.test(text);
}

export function formatDshWindowsAclHint(workspacePath: string, lang: 'zh' | 'en' = 'zh'): string {
  const target = String(workspacePath || '').trim();
  if (lang === 'en') {
    return `Windows NTFS ACL issue${target ? ` (${target})` : ''}: the sandbox process lacks WRITE_OWNER/WRITE_DAC `
      + 'on the workspace directory, which is common on non-system drives. '
      + 'Run Agy Hub\'s one-click ACL repair (diagnose-windows-sandbox-acl.ps1) and retry.';
  }
  return `Windows NTFS 权限异常${target ? `（${target}）` : ''}：沙箱进程缺少工作区目录的 WRITE_OWNER/WRITE_DAC 权限，`
    + '在非系统盘（D:/E: 等）上尤其常见。请运行 Agy Hub 的一键修复（diagnose-windows-sandbox-acl.ps1）后重试。';
}
