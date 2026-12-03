<#
.SYNOPSIS
Sync the agy-hub source repository into Antigravity's global plugins directory
(~/.gemini/config/plugins/agy-hub) for live local development.
#>
[CmdletBinding()]
param(
    [string]$TargetDir = "",
    [switch]$DryRun,
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BaseHome = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { $HOME }

if (-not $TargetDir) {
    if ($env:AGY_HUB_INSTALL_DIR) {
        $TargetDir = $env:AGY_HUB_INSTALL_DIR
    } else {
        $TargetDir = Join-Path $BaseHome ".gemini\config\plugins\agy-hub"
    }
}

$RunNodeScript = Join-Path $RepoRoot "bin\run-node.cjs"

function Get-SyncNodeBin {
    $candidates = @()
    if ($env:AGY_HUB_NODE_BIN) {
        $candidates += $env:AGY_HUB_NODE_BIN
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        $candidates += $cmd.Source
    }
    if ($env:ProgramFiles) {
        $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe")
    }
    foreach ($cand in $candidates) {
        if (-not $cand -or -not (Test-Path -LiteralPath $cand)) { continue }
        $base = [System.IO.Path]::GetFileName($cand).ToLowerInvariant()
        if ($base -match 'antigravity|electron') { continue }
        return @{ Bin = $cand; IsElectron = $false }
    }
    throw "Unable to locate a standard Node.js binary (>= 20). Install Node.js or set AGY_HUB_NODE_BIN."
}

if ($DryRun) {
    Write-Output "[dry-run] Agy Hub plugin sync (standard Node.js >= 20)"
    Write-Output "[dry-run] Source repo: $RepoRoot"
    Write-Output "[dry-run] Target dir:  $TargetDir"
    if (-not $SkipBuild) {
        Write-Output "[dry-run] Would run: run-node.cjs --build"
    }
    Write-Output "[dry-run] Would sync: plugin.json, mcp_config.json, hooks.json, backends.manifest.json, package.json, LICENSE, README.md, docs/README_EN.md, bin/run-node.cjs, assets, rules, skills, dist, scripts/dist, sidecars/agy-hub"
    return
}

$SyncRuntime = Get-SyncNodeBin

if (-not $SkipBuild) {
    if (-not (Test-Path -LiteralPath $RunNodeScript)) {
        throw "Missing Node runner: $RunNodeScript"
    }
    $prevElec = $env:ELECTRON_RUN_AS_NODE
    try {
        Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        & $SyncRuntime.Bin $RunNodeScript --build
        if ($LASTEXITCODE -ne 0) {
            throw "Workspace build failed with exit code $LASTEXITCODE"
        }
    } finally {
        if ($null -ne $prevElec) { $env:ELECTRON_RUN_AS_NODE = $prevElec } else { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    }
}

if (Test-Path -LiteralPath $TargetDir) {
    $item = Get-Item -LiteralPath $TargetDir -Force
    if ($item.LinkType -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        [System.IO.Directory]::Delete($TargetDir, $false)
    }
}

New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

$filesToCopy = @(
    "plugin.json",
    "mcp_config.json",
    "hooks.json",
    "backends.manifest.json",
    "package.json",
    "README.md",
    "LICENSE"
)
foreach ($file in $filesToCopy) {
    $src = Join-Path $RepoRoot $file
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination (Join-Path $TargetDir $file) -Force
    }
}

$enDocSrc = Join-Path $RepoRoot "docs\README_EN.md"
if (Test-Path -LiteralPath $enDocSrc) {
    $enDocDir = Join-Path $TargetDir "docs"
    New-Item -ItemType Directory -Path $enDocDir -Force | Out-Null
    Copy-Item -LiteralPath $enDocSrc -Destination (Join-Path $enDocDir "README_EN.md") -Force
}

$dstBinDir = Join-Path $TargetDir "bin"
New-Item -ItemType Directory -Path $dstBinDir -Force | Out-Null
Copy-Item -LiteralPath $RunNodeScript -Destination (Join-Path $dstBinDir "run-node.cjs") -Force

foreach ($dir in @("assets", "rules", "skills", "dist")) {
    $srcDir = Join-Path $RepoRoot $dir
    $dstDir = Join-Path $TargetDir $dir
    if (Test-Path -LiteralPath $srcDir) {
        if (Test-Path -LiteralPath $dstDir) {
            Remove-Item -LiteralPath $dstDir -Recurse -Force
        }
        Copy-Item -LiteralPath $srcDir -Destination $dstDir -Recurse -Force
    }
}

foreach ($legacyDir in @("agents", "src")) {
    $p = Join-Path $TargetDir $legacyDir
    if (Test-Path -LiteralPath $p) {
        Remove-Item -LiteralPath $p -Recurse -Force
    }
}

$srcScriptsDir = Join-Path $RepoRoot "scripts"
$dstScriptsDir = Join-Path $TargetDir "scripts"
if (Test-Path -LiteralPath $dstScriptsDir) {
    Remove-Item -LiteralPath $dstScriptsDir -Recurse -Force
}
New-Item -ItemType Directory -Path $dstScriptsDir -Force | Out-Null
foreach ($scriptFile in @("sync-plugin.ps1", "install.ps1", "install.sh")) {
    $srcScript = Join-Path $srcScriptsDir $scriptFile
    if (Test-Path -LiteralPath $srcScript) {
        Copy-Item -LiteralPath $srcScript -Destination (Join-Path $dstScriptsDir $scriptFile) -Force
    }
}
$srcScriptsDist = Join-Path $srcScriptsDir "dist"
if (Test-Path -LiteralPath $srcScriptsDist) {
    $dstScriptsDist = Join-Path $dstScriptsDir "dist"
    New-Item -ItemType Directory -Path $dstScriptsDist -Force | Out-Null
    Get-ChildItem -LiteralPath $srcScriptsDist -Filter "*.mjs" -File | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $dstScriptsDist $_.Name) -Force
    }
}

# Sync sidecars/agy-hub in-place (Antigravity sidecar holds CWD handle)
$srcSidecarDir = Join-Path $RepoRoot "sidecars\agy-hub"
$dstSidecarDir = Join-Path $TargetDir "sidecars\agy-hub"
New-Item -ItemType Directory -Path $dstSidecarDir -Force | Out-Null
foreach ($sf in @("sidecar.json", "package.json")) {
    $sPath = Join-Path $srcSidecarDir $sf
    if (Test-Path -LiteralPath $sPath) {
        Copy-Item -LiteralPath $sPath -Destination (Join-Path $dstSidecarDir $sf) -Force
    }
}
foreach ($sub in @("dist", "web")) {
    $sSub = Join-Path $srcSidecarDir $sub
    $dSub = Join-Path $dstSidecarDir $sub
    if (Test-Path -LiteralPath $sSub) {
        New-Item -ItemType Directory -Path $dSub -Force | Out-Null
        Get-ChildItem -LiteralPath $sSub -Recurse -File | Where-Object {
            ($sub -eq "dist" -and $_.Extension -in @(".js", ".mjs")) -or
            ($sub -eq "web" -and $_.Extension -in @(".html", ".css", ".svg"))
        } | ForEach-Object {
            $rel = $_.FullName.Substring($sSub.Length).TrimStart('\', '/')
            $dest = Join-Path $dSub $rel
            $parent = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $parent)) {
                New-Item -ItemType Directory -Path $parent -Force | Out-Null
            }
            Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
        }
    }
}

Write-Output "Synced agy-hub plugin -> $TargetDir"
