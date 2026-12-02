<#
.SYNOPSIS
Install or update Agy Hub (agy-hub) for Antigravity on Windows using Antigravity's built-in Node 24 runtime.

.DESCRIPTION
Usage (PowerShell):
  irm https://raw.githubusercontent.com/Aoike123/agy-hub/main/scripts/install.ps1 | iex
  .\scripts\install.ps1 -Local
  .\scripts\install.ps1 -DryRun -Local
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$RemainingArgs
)

$ErrorActionPreference = "Stop"

$Version = ""
$DryRun = $false
$Local = $false
$SkipCliSetup = $false
$VerifyChecksum = $false
$TargetDir = ""
$ShowHelp = $false

$argsList = @()
if ($RemainingArgs) { $argsList = @($RemainingArgs) }

for ($i = 0; $i -lt $argsList.Count; $i += 1) {
    $arg = [string]$argsList[$i]
    switch -Regex ($arg) {
        '^(--dry-run|-DryRun|-n)$' { $DryRun = $true; break }
        '^(--local|-Local|-l)$' { $Local = $true; break }
        '^(--skip-cli-setup|-SkipCliSetup)$' { $SkipCliSetup = $true; break }
        '^(--verify-checksum|-VerifyChecksum)$' { $VerifyChecksum = $true; break }
        '^(--help|-Help|-h)$' { $ShowHelp = $true; break }
        '^(--target-dir|-TargetDir)$' {
            if ($i + 1 -ge $argsList.Count) { throw "$arg requires a directory path" }
            $i += 1
            $TargetDir = [string]$argsList[$i]
            break
        }
        '^--target-dir=(.+)$' { $TargetDir = $Matches[1]; break }
        '^(-Version|--version)$' {
            if ($i + 1 -ge $argsList.Count) { throw "$arg requires a version" }
            $i += 1
            $Version = [string]$argsList[$i]
            break
        }
        default {
            if ($arg.StartsWith("-")) {
                throw "Unknown option: $arg"
            }
            if (-not $Version) {
                $Version = $arg
            } else {
                throw "Unexpected argument: $arg"
            }
        }
    }
}

function Resolve-NodeRuntime {
    $candidates = @()
    if ($env:AGY_HUB_NODE_BIN) {
        $candidates += @{ Bin = $env:AGY_HUB_NODE_BIN; IsElectron = ($env:AGY_HUB_NODE_BIN -match 'antigravity|electron') }
    }
    $agyPaths = @(
        (Join-Path $env:LOCALAPPDATA "Programs\antigravity\Antigravity.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\Antigravity\Antigravity.exe"),
        (Join-Path $env:ProgramFiles "Antigravity\Antigravity.exe"),
        "D:\Programs\Antigravity\Antigravity.exe"
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
    foreach ($ap in $agyPaths) {
        $candidates += @{ Bin = $ap; IsElectron = $true }
    }
    $cmdNode = Get-Command node -ErrorAction SilentlyContinue
    if ($cmdNode -and $cmdNode.Source) {
        $candidates += @{ Bin = $cmdNode.Source; IsElectron = $false }
    }

    foreach ($cand in $candidates) {
        try {
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $cand.Bin
            $psi.Arguments = "-p `"process.versions.node`""
            $psi.UseShellExecute = $false
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $psi.CreateNoWindow = $true
            if ($cand.IsElectron) {
                $psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1"
            } else {
                $psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE") | Out-Null
            }
            $proc = [System.Diagnostics.Process]::Start($psi)
            $out = $proc.StandardOutput.ReadToEnd().Trim()
            $proc.WaitForExit(4000) | Out-Null
            if ($proc.ExitCode -eq 0 -and $out -match '^(\d+)\.') {
                $major = [int]$Matches[1]
                if ($major -ge 24 -or (-not $cand.IsElectron -and $major -ge 20)) {
                    return @{ Bin = $cand.Bin; Version = $out; Major = $major; IsElectron = $cand.IsElectron }
                }
            }
        } catch {
            # try next candidate
        }
    }
    throw "Unable to locate Antigravity built-in Node 24 or system Node.js >= 20."
}

function Invoke-NodeRuntime {
    param(
        [hashtable]$Runtime,
        [string[]]$NodeArgs,
        [string]$WorkingDir = ""
    )
    $prevElectron = $env:ELECTRON_RUN_AS_NODE
    try {
        if ($Runtime.IsElectron) {
            $env:ELECTRON_RUN_AS_NODE = "1"
        } else {
            Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        }
        if ($WorkingDir) { Push-Location $WorkingDir }
        & $Runtime.Bin @NodeArgs
        return $LASTEXITCODE
    } finally {
        if ($WorkingDir) { Pop-Location }
        if ($null -ne $prevElectron) {
            $env:ELECTRON_RUN_AS_NODE = $prevElectron
        } else {
            Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        }
    }
}

$Repo = "Aoike123/agy-hub"
$PluginName = "agy-hub"
$BaseHome = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { $HOME }

if (-not $TargetDir) {
    if ($env:AGY_HUB_INSTALL_DIR) {
        $TargetDir = $env:AGY_HUB_INSTALL_DIR
    } else {
        $TargetDir = Join-Path $BaseHome ".gemini\config\plugins\$PluginName"
    }
}

$PluginsRoot = Split-Path -Parent $TargetDir

if ($Version) {
    $Tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
    $Url = "https://github.com/$Repo/releases/download/$Tag/$PluginName-$Tag.zip"
    $SumsUrl = "https://github.com/$Repo/releases/download/$Tag/SHA256SUMS.txt"
} else {
    $Url = "https://github.com/$Repo/releases/latest/download/$PluginName.zip"
    $SumsUrl = "https://github.com/$Repo/releases/latest/download/SHA256SUMS.txt"
}

$RepoRoot = ""
if ($PSScriptRoot) {
    $candidateRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
    if (Test-Path -LiteralPath (Join-Path $candidateRoot "plugin.json")) {
        $RepoRoot = $candidateRoot
    }
}

if ($ShowHelp) {
    Write-Output @"
Agy Hub ($PluginName) Installer

Usage:
  .\scripts\install.ps1 [-DryRun] [-Local] [-TargetDir <dir>] [-SkipCliSetup] [-VerifyChecksum] [version]

Options:
  -DryRun, --dry-run                 Preview install actions without writing files
  -Local, --local                    Build and install from the checked-out repository
  -TargetDir, --target-dir <dir>     Override installation directory
  -SkipCliSetup, --skip-cli-setup    Skip upstream CLI pull (DSH & Codex)
  -VerifyChecksum, --verify-checksum Verify SHA256SUMS.txt on remote download
  -Help, --help                      Show this help message
"@
    return
}

if ($DryRun) {
    $rtPreview = try { Resolve-NodeRuntime } catch { $null }
    Write-Output "[dry-run] Agy Hub installer (Antigravity Node 24 first, zero legacy baggage)"
    if ($rtPreview) {
        Write-Output "[dry-run] Runtime:      $($rtPreview.Bin) (Node $($rtPreview.Version), electron=$($rtPreview.IsElectron))"
    }
    Write-Output "[dry-run] Repository:   $Repo"
    if ($Local) {
        Write-Output "[dry-run] Mode:         local ($RepoRoot)"
    } else {
        Write-Output "[dry-run] Mode:         remote ($Url)"
    }
    Write-Output "[dry-run] Target dir:   $TargetDir"
    if (-not $SkipCliSetup) {
        Write-Output "[dry-run] Would pull upstream CLIs (atomic staging, no backup): DSH & Codex CLI"
    }
    return
}

$Runtime = Resolve-NodeRuntime
Write-Host "Using runtime: $($Runtime.Bin) (Node $($Runtime.Version))" -ForegroundColor DarkCyan

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-hub-install-" + [guid]::NewGuid().ToString("N"))
$ExtractDir = Join-Path $TempDir "extract"
$ZipPath = Join-Path $TempDir "$PluginName.zip"

New-Item -ItemType Directory -Path $TempDir, $ExtractDir, $PluginsRoot -Force | Out-Null

try {
    if ($Local) {
        if (-not $RepoRoot) {
            throw "-Local requires running from inside an agy-hub repository"
        }
        $RunNode = Join-Path $RepoRoot "bin\run-node.cjs"
        if (-not (Test-Path -LiteralPath $RunNode)) {
            throw "Missing bin\run-node.cjs in $RepoRoot"
        }
        Write-Host "Building local Agy Hub release package..." -ForegroundColor Cyan
        $rc = Invoke-NodeRuntime -Runtime $Runtime -NodeArgs @($RunNode, "--build") -WorkingDir $RepoRoot
        if ($rc -ne 0) { throw "Build failed with exit code $rc" }
        $rc = Invoke-NodeRuntime -Runtime $Runtime -NodeArgs @($RunNode, (Join-Path $RepoRoot "scripts\dist\build-release.mjs"), "--out-dir", $TempDir) -WorkingDir $RepoRoot
        if ($rc -ne 0) { throw "build-release failed with exit code $rc" }
    } else {
        Write-Host "Downloading Agy Hub ($Url)..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $Url -OutFile $ZipPath -UseBasicParsing
        if ($VerifyChecksum) {
            $SumsPath = Join-Path $TempDir "SHA256SUMS.txt"
            Invoke-WebRequest -Uri $SumsUrl -OutFile $SumsPath -UseBasicParsing
            $ZipName = [System.IO.Path]::GetFileName($Url)
            $ExpectedLine = Get-Content -LiteralPath $SumsPath -Encoding UTF8 | Where-Object { $_ -match ("\b" + [regex]::Escape($ZipName) + "$") } | Select-Object -First 1
            if (-not $ExpectedLine) { throw "Checksum entry for $ZipName not found" }
            $ExpectedHash = ($ExpectedLine -split '\s+')[0].ToLowerInvariant()
            $ActualHash = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($ActualHash -ne $ExpectedHash) {
                throw "SHA256 mismatch for $ZipName (expected $ExpectedHash, got $ActualHash)"
            }
        }
    }

    Write-Host "Extracting package..." -ForegroundColor Cyan
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force

    $SourceDir = Join-Path $ExtractDir $PluginName
    foreach ($sentinel in @("plugin.json", "dist\mcp\server.mjs", "dist\cli.mjs", "sidecars\agy-hub\dist\main.mjs")) {
        if (-not (Test-Path -LiteralPath (Join-Path $SourceDir $sentinel))) {
            throw "Invalid package: missing $PluginName\$sentinel"
        }
    }
    $PkgAgentsDir = Join-Path $SourceDir "agents"
    if ((Test-Path -LiteralPath $PkgAgentsDir) -and (Get-ChildItem -LiteralPath $PkgAgentsDir -Recurse -Filter "*.md" -File -ErrorAction SilentlyContinue)) {
        throw "Refusing install: package contains unsupported custom plugin agents/*.md."
    }

    # Preserve existing hooks enabled toggle if target already exists
    $PrevHookEnabled = $false
    $ExistingHooks = Join-Path $TargetDir "hooks.json"
    if (Test-Path -LiteralPath $ExistingHooks) {
        try {
            $hObj = Get-Content -LiteralPath $ExistingHooks -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($hObj.'agy-hub-path-guard' -and $hObj.'agy-hub-path-guard'.enabled -eq $true) {
                $PrevHookEnabled = $true
            }
        } catch { }
    }

    # In-place safe update so an active Antigravity Sidecar holding a CWD handle never blocks Move-Item
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

    # Clean obsolete skill directories from earlier layouts
    $TargetSkillsDir = Join-Path $TargetDir "skills"
    if (Test-Path -LiteralPath $TargetSkillsDir) {
        foreach ($oldSkill in @("codex", "dsh", "delegate", "teamwork")) {
            $oldPath = Join-Path $TargetSkillsDir $oldSkill
            if (Test-Path -LiteralPath $oldPath) {
                Remove-Item -LiteralPath $oldPath -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    Get-ChildItem -LiteralPath $SourceDir -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($SourceDir.Length).TrimStart('\', '/')
        $dest = Join-Path $TargetDir $rel
        $parent = Split-Path -Parent $dest
        if (-not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
    }

    # Bind Antigravity built-in Node 24 directly into installed mcp_config.json & hooks.json when available
    if ($Runtime.IsElectron) {
        $InstalledMcp = Join-Path $TargetDir "mcp_config.json"
        if (Test-Path -LiteralPath $InstalledMcp) {
            try {
                $mcp = Get-Content -LiteralPath $InstalledMcp -Raw -Encoding UTF8 | ConvertFrom-Json
                $mcp.mcpServers.'agy-hub'.command = $Runtime.Bin
                $mcp.mcpServers.'agy-hub'.args = @('${PLUGIN_ROOT}/dist/mcp/server.mjs')
                $mcp.mcpServers.'agy-hub'.env | Add-Member -MemberType NoteProperty -Name "ELECTRON_RUN_AS_NODE" -Value "1" -Force
                $mcp | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $InstalledMcp -Encoding UTF8
            } catch {
                Write-Host "Warning: Failed to bind Node 24 into mcp_config.json: $($_.Exception.Message)" -ForegroundColor Yellow
            }
        }
    }

    $TargetHooks = Join-Path $TargetDir "hooks.json"
    if (Test-Path -LiteralPath $TargetHooks) {
        try {
            $hooks = Get-Content -LiteralPath $TargetHooks -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($PrevHookEnabled -and $hooks.'agy-hub-path-guard') {
                $hooks.'agy-hub-path-guard'.enabled = $true
            }
            if ($Runtime.IsElectron -and $hooks.'agy-hub-path-guard'.PreToolUse) {
                $guardScript = Join-Path $TargetDir "dist\hooks\guard-paths.mjs"
                $hookCmd = "cmd /d /c `"set ELECTRON_RUN_AS_NODE=1&& `"`"$($Runtime.Bin)`"`" `"`"$guardScript`"`"`""
                foreach ($rule in $hooks.'agy-hub-path-guard'.PreToolUse) {
                    foreach ($hk in $rule.hooks) {
                        $hk.command = $hookCmd
                    }
                }
            }
            $hooks | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $TargetHooks -Encoding UTF8
        } catch {
            Write-Host "Warning: Failed to update hooks.json: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    if (-not $SkipCliSetup) {
        $InstalledRunNode = Join-Path $TargetDir "bin\run-node.cjs"
        $InstalledCli = Join-Path $TargetDir "dist\cli.mjs"
        Write-Host "Pulling upstream CLI engines (DSH + Codex CLI, atomic staging, no backup)..." -ForegroundColor Cyan
        try {
            $rc = Invoke-NodeRuntime -Runtime $Runtime -NodeArgs @($InstalledRunNode, $InstalledCli, "runtime", "install", "dsh")
            if ($rc -ne 0) { Write-Host "Warning: DSH pull exited with code $rc" -ForegroundColor Yellow }
        } catch {
            Write-Host "Warning: DSH pull skipped/failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
        try {
            $rc = Invoke-NodeRuntime -Runtime $Runtime -NodeArgs @($InstalledRunNode, $InstalledCli, "runtime", "install", "codex")
            if ($rc -ne 0) { Write-Host "Warning: Codex CLI pull exited with code $rc" -ForegroundColor Yellow }
        } catch {
            Write-Host "Warning: Codex CLI pull skipped/failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    Write-Host ""
    Write-Host "Agy Hub installed to: $TargetDir" -ForegroundColor Green
    Write-Host "Restart Antigravity and enable 'Agy Hub' in Customizations -> Installed." -ForegroundColor Gray
} finally {
    if (Test-Path -LiteralPath $TempDir) {
        Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
