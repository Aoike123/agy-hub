<#
.SYNOPSIS
Install or update Agy Hub (agy-hub) for Antigravity on Windows without git/clone/Python.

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
$LegacyTargetDir = Join-Path $PluginsRoot "agy-codex"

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
  -SkipCliSetup, --skip-cli-setup    Skip upstream CLI pull (Minimal DSH & Codex)
  -VerifyChecksum, --verify-checksum Verify SHA256SUMS.txt on remote download
  -Help, --help                      Show this help message
"@
    return
}

if ($DryRun) {
    Write-Output "[dry-run] Agy Hub installer (pure Node >= 20, zero Python)"
    Write-Output "[dry-run] Repository:   $Repo"
    if ($Local) {
        Write-Output "[dry-run] Mode:         local"
        Write-Output "[dry-run] Source repo:  $RepoRoot"
    } else {
        Write-Output "[dry-run] Mode:         remote"
        Write-Output "[dry-run] Download URL: $Url"
    }
    Write-Output "[dry-run] Target dir:   $TargetDir"
    if (Test-Path -LiteralPath $LegacyTargetDir) {
        Write-Output "[dry-run] Legacy plugin dir would be cleaned up: $LegacyTargetDir"
    }
    Write-Output "[dry-run] Would run migration: node bin/run-node.cjs dist/cli.mjs migrate"
    if (-not $SkipCliSetup) {
        Write-Output "[dry-run] Would pull upstream CLIs (no backup): Minimal DSH (--omit=optional headless) and Codex CLI"
    }
    return
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-hub-install-" + [guid]::NewGuid().ToString("N"))
$ExtractDir = Join-Path $TempDir "extract"
$ZipPath = Join-Path $TempDir "$PluginName.zip"
$StageDir = Join-Path $PluginsRoot (".agy-hub-stage-" + [guid]::NewGuid().ToString("N"))
$BackupDir = "$TargetDir.bak.$([System.Diagnostics.Process]::GetCurrentProcess().Id)"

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
        & node $RunNode --build
        if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }
        & node $RunNode (Join-Path $RepoRoot "scripts\dist\build-release.mjs") --out-dir $TempDir
        if ($LASTEXITCODE -ne 0) { throw "build-release failed with exit code $LASTEXITCODE" }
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

    Copy-Item -LiteralPath $SourceDir -Destination $StageDir -Recurse -Force

    $MovedBackup = $false
    if (Test-Path -LiteralPath $TargetDir) {
        $existing = Get-Item -LiteralPath $TargetDir -Force
        if ($existing.LinkType -or ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            [System.IO.Directory]::Delete($TargetDir, $false)
        } else {
            Move-Item -LiteralPath $TargetDir -Destination $BackupDir -Force
            $MovedBackup = $true
        }
    }

    try {
        Move-Item -LiteralPath $StageDir -Destination $TargetDir -Force
        if ($MovedBackup -and (Test-Path -LiteralPath $BackupDir)) {
            Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {
        if ($MovedBackup -and -not (Test-Path -LiteralPath $TargetDir) -and (Test-Path -LiteralPath $BackupDir)) {
            Move-Item -LiteralPath $BackupDir -Destination $TargetDir -Force -ErrorAction SilentlyContinue
        }
        throw
    }

    if (($LegacyTargetDir -ne $TargetDir) -and (Test-Path -LiteralPath $LegacyTargetDir)) {
        $LegacyHooksFile = Join-Path $LegacyTargetDir "hooks.json"
        $TargetHooksFile = Join-Path $TargetDir "hooks.json"
        if ((Test-Path -LiteralPath $LegacyHooksFile) -and (Test-Path -LiteralPath $TargetHooksFile)) {
            try {
                $LegacyHooks = Get-Content -LiteralPath $LegacyHooksFile -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($LegacyHooks.'codex-path-guard' -and $LegacyHooks.'codex-path-guard'.enabled -eq $true) {
                    $TargetHooks = Get-Content -LiteralPath $TargetHooksFile -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($TargetHooks.'agy-hub-path-guard') {
                        $TargetHooks.'agy-hub-path-guard'.enabled = $true
                        $TargetHooks | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $TargetHooksFile -Encoding UTF8
                    }
                }
            } catch {
                Write-Host "Warning: Failed to carry over legacy hooks.json toggle: $($_.Exception.Message)" -ForegroundColor Yellow
            }
        }
        Write-Host "Removing legacy agy-codex plugin folder: $LegacyTargetDir" -ForegroundColor Yellow
        Remove-Item -LiteralPath $LegacyTargetDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    $InstalledRunNode = Join-Path $TargetDir "bin\run-node.cjs"
    $InstalledCli = Join-Path $TargetDir "dist\cli.mjs"

    Write-Host "Running one-time data migration (if legacy agy-codex data exists)..." -ForegroundColor Cyan
    & node $InstalledRunNode $InstalledCli migrate | Out-Null

    if (-not $SkipCliSetup) {
        Write-Host "Pulling upstream CLI engines (Minimal DSH + Codex CLI, no backup)..." -ForegroundColor Cyan
        try {
            & node $InstalledRunNode $InstalledCli runtime install dsh
        } catch {
            Write-Host "Warning: Minimal DSH pull skipped/failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
        try {
            & node $InstalledRunNode $InstalledCli runtime install codex
        } catch {
            Write-Host "Warning: Codex CLI pull skipped/failed: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    Write-Host ""
    Write-Host "Agy Hub installed to: $TargetDir" -ForegroundColor Green
    Write-Host "Restart Antigravity and enable 'Agy Hub' in Customizations -> Installed." -ForegroundColor Gray
} finally {
    if (Test-Path -LiteralPath $StageDir) {
        Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $TempDir) {
        Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
