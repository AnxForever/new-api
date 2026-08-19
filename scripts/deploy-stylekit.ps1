# Deploy the current branch to the stylekit new-api server.
#
# Pipeline: bun build (web/dist) -> cross-compile linux/amd64 binary with the
# current commit baked into common.Version -> scp to server -> run the remote
# install script -> verify the service restarted.
#
# Usage (from repo root):
#   powershell -File scripts/deploy-stylekit.ps1 [-HostAlias stylekit-jd] [-Note "what changed"]
#
# Requirements:
#   - bun + Go toolchain on this machine (frontend build + cross compile)
#   - ssh/scp reaching the server via ~/.ssh/config (Host stylekit-jd)
param(
    [string]$HostAlias = 'stylekit-jd',
    [string]$Note = 'deploy',
    [string]$Commit = ''
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

if (-not $Commit) {
    $Commit = (git rev-parse --short HEAD).Trim()
}
$Version = "v0.0.0+$Commit"
$Binary = "new-api-linux-amd64"

Write-Host "==> [1/4] Building frontend (web/dist)..." -ForegroundColor Cyan
Push-Location web
try {
    bun run build
    if ($LASTEXITCODE -ne 0) { throw "bun run build failed (exit $LASTEXITCODE)" }
}
finally {
    Pop-Location
}

Write-Host "==> [2/4] Cross-compiling linux/amd64 binary ($Version)..." -ForegroundColor Cyan
$env:GOWORK = 'off'
$env:CGO_ENABLED = '0'
$env:GOOS = 'linux'
$env:GOARCH = 'amd64'
go build -ldflags "-X 'github.com/QuantumNous/new-api/common.Version=$Version'" -o $Binary .
if ($LASTEXITCODE -ne 0) { throw "go build failed (exit $LASTEXITCODE)" }
Remove-Item Env:GOWORK, Env:CGO_ENABLED, Env:GOOS, Env:GOARCH -ErrorAction SilentlyContinue

Write-Host "==> [3/4] Uploading to $HostAlias..." -ForegroundColor Cyan
scp $Binary "${HostAlias}:/www/new-api/new-api.new"
scp scripts/deploy-stylekit-remote.sh "${HostAlias}:/www/new-api/deploy-remote.sh"

Write-Host "==> [4/4] Installing + restarting on server..." -ForegroundColor Cyan
ssh $HostAlias "bash /www/new-api/deploy-remote.sh $Commit '$Note'"

Write-Host "==> Done. Deployed $Version ($Note)" -ForegroundColor Green
