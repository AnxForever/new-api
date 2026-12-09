# Deploy the current branch to the Aliyun Seoul SWAS new-api server.
#
# 首尔站没有 SSH/scp，发布分两步：
#   1. 本机构建（web/dist + linux/amd64 二进制），把产物上传到 R2 桶，
#      通过 https://img.anxforever.cn/<key> 提供下载；
#   2. 用云助手（migrate/swas_exec.py）在服务器上 curl 下载 → 校验 sha256 →
#      备份旧二进制/旧前端 → 替换 → 重启 → 健康检查 → reload nginx。
#
# 前端由 nginx 从 /opt/new-api-web 静态托管（不是从二进制里的内嵌资源），
# 所以这里同时发布 web/dist；只发二进制会出现「后端更新了、页面没更新」。
# 安装成功后默认删除 R2 上的对象，产物只在公开域名上存在几分钟。
#
# Usage (from repo root):
#   powershell -File scripts/deploy-seoul.ps1 -Note "what changed"
#   powershell -File scripts/deploy-seoul.ps1 -Binary .\new-api-linux-amd64 -Note "hotfix"
#   powershell -File scripts/deploy-seoul.ps1 -SkipWeb -Note "backend only"
#   powershell -File scripts/deploy-seoul.ps1 -SyncNginx -Note "nginx snippet too"
#   powershell -File scripts/deploy-seoul.ps1 -DryRun
#
# -SyncNginx pushes scripts/vibi-deploy/voice-suite-locations.conf to
# /etc/nginx/snippets/. The server verifies its sha256, backs up the current
# file, and rolls the snippet back if nginx -t rejects it; nothing is reloaded
# unless the test passes.
#
# Requirements:
#   - bun + Go toolchain（用 -Binary / -SkipWebBuild 跳过构建时可不需要）
#   - python + aliyun swas SDK；云助手凭据在 migrate/.env
#   - npx wrangler 已登录（R2 上传/删除）
param(
    [string]$Note = 'deploy',
    [string]$Commit = '',
    [string]$Binary = '',
    [string]$Bucket = 'chatgpt2api-images',
    [string]$PublishBase = 'https://img.anxforever.cn',
    [string]$HomeAnnouncementId = '9',
    [switch]$SkipWebBuild,
    [switch]$SkipWeb,
    [switch]$KeepRemote,
    [switch]$SyncNginx,
    [string]$NginxSnippet = 'scripts/vibi-deploy/voice-suite-locations.conf',
    # Cloud-assistant client. The SDK client (migrate/swas_exec.py) honours the
    # machine's HTTP proxy and times out when it is unreachable; pass a
    # proxy-bypassing client (e.g. .local-tests/swas_rpc.py) in that case.
    [string]$RpcScript = 'migrate/swas_exec.py',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

if (-not $Commit) {
    $Commit = (git rev-parse --short HEAD).Trim()
}
$Version = "v0.0.0+$Commit"

# 远端脚本里的单引号字符串，先把换行和单引号处理掉。
$SafeNote = ($Note -replace "'", '') -replace "`r?`n", ' '

$Stamp = Get-Date -Format 'yyyyMMddHHmmss'
$Rand = -join ((48..57) + (97..122) | Get-Random -Count 8 | ForEach-Object { [char]$_ })

# ---------- 1. 构建 ----------

$BinaryPath = $Binary
if (-not $BinaryPath) {
    if (-not $SkipWebBuild -and -not $SkipWeb) {
        Write-Host "==> [1/5] Building frontend (web/dist)..." -ForegroundColor Cyan
        if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
            throw 'bun not found; install bun or pass -Binary to reuse an existing build'
        }
        Push-Location web
        $previousHomeAnnouncementId = $env:VITE_HOME_ANNOUNCEMENT_ID
        $env:VITE_HOME_ANNOUNCEMENT_ID = $HomeAnnouncementId
        try {
            bun run build
            if ($LASTEXITCODE -ne 0) { throw "bun run build failed (exit $LASTEXITCODE)" }
        }
        finally {
            $env:VITE_HOME_ANNOUNCEMENT_ID = $previousHomeAnnouncementId
            Pop-Location
        }
    }

    Write-Host "==> [2/5] Cross-compiling linux/amd64 binary ($Version)..." -ForegroundColor Cyan
    if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
        throw 'go not found; install Go or pass -Binary to reuse an existing build'
    }
    $env:GOWORK = 'off'
    $env:CGO_ENABLED = '0'
    $env:GOOS = 'linux'
    $env:GOARCH = 'amd64'
    try {
        go build -ldflags "-X 'github.com/QuantumNous/new-api/common.Version=$Version'" -o new-api-linux-amd64 .
        if ($LASTEXITCODE -ne 0) { throw "go build failed (exit $LASTEXITCODE)" }
    }
    finally {
        Remove-Item Env:GOWORK, Env:CGO_ENABLED, Env:GOOS, Env:GOARCH -ErrorAction SilentlyContinue
    }
    $BinaryPath = Join-Path $RepoRoot 'new-api-linux-amd64'
}
$BinaryPath = (Resolve-Path $BinaryPath).Path
$Sha256 = (Get-FileHash -Algorithm SHA256 -Path $BinaryPath).Hash.ToLower()
Write-Host "    binary: $BinaryPath"
Write-Host "    sha256: $Sha256"

$WebDist = Join-Path $RepoRoot 'web/dist'
$WebTar = $null
$WebSha256 = $null
if (-not $SkipWeb) {
    if (-not (Test-Path (Join-Path $WebDist 'index.html'))) {
        throw "web/dist is missing; build it first or pass -SkipWeb"
    }
    $WebTar = Join-Path ([IO.Path]::GetTempPath()) "web-dist-$Stamp.tar.gz"
    # PATH 里的 tar 常常先命中 Git 自带的 GNU tar（/usr/bin/tar），它把 "C:\..."
    # 当成远程主机，报 "Cannot connect to C: resolve failed"。优先用系统自带的
    # bsdtar，它认盘符。
    $TarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path $TarExe)) { $TarExe = 'tar' }
    & $TarExe -czf $WebTar -C $WebDist .
    if ($LASTEXITCODE -ne 0) { throw "tar failed for web/dist (exit $LASTEXITCODE)" }
    $WebSha256 = (Get-FileHash -Algorithm SHA256 -Path $WebTar).Hash.ToLower()
    Write-Host "    web dist: $WebDist"
    Write-Host "    web sha256: $WebSha256"
}

# The nginx snippet is small enough to ride along with the remote script
# instead of R2: it is embedded as base64 and checked by sha256 on the server.
$SnippetB64 = ''
$SnippetSha = ''
if ($SyncNginx) {
    $SnippetPath = Join-Path $RepoRoot $NginxSnippet
    if (-not (Test-Path $SnippetPath)) {
        throw "nginx snippet not found: $SnippetPath"
    }
    $SnippetB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($SnippetPath))
    $SnippetSha = (Get-FileHash -Algorithm SHA256 -Path $SnippetPath).Hash.ToLower()
    Write-Host "    nginx snippet: $SnippetPath"
    Write-Host "    snippet sha256: $SnippetSha"
}

# ---------- 2. 上传到 R2 ----------

$Key = "releases/new-api-$Commit-$Stamp-$Rand"
$Object = "$Bucket/$Key"
$Url = "$PublishBase/$Key"

$WebKey = $null
$WebObject = $null
$WebUrl = $null
if (-not $SkipWeb) {
    $WebKey = "releases/web-dist-$Commit-$Stamp-$Rand.tar.gz"
    $WebObject = "$Bucket/$WebKey"
    $WebUrl = "$PublishBase/$WebKey"
}

$UploadedObjects = @()

function Publish-R2Object {
    param([string]$LocalPath, [string]$ObjectPath)
    Push-Location (Join-Path $RepoRoot 'r2-uploader')
    try {
        npx --yes wrangler@3 r2 object put $ObjectPath --file $LocalPath `
            --content-type application/octet-stream --cache-control 'no-store'
        if ($LASTEXITCODE -ne 0) { throw "wrangler r2 object put failed (exit $LASTEXITCODE) for $ObjectPath" }
    }
    finally { Pop-Location }
    $script:UploadedObjects += $ObjectPath
}

function Remove-RemoteObjects {
    if ($KeepRemote) {
        Write-Host "    keeping uploaded objects (-KeepRemote)" -ForegroundColor Yellow
        return
    }
    foreach ($objectPath in $script:UploadedObjects) {
        Push-Location (Join-Path $RepoRoot 'r2-uploader')
        try {
            npx --yes wrangler@3 r2 object delete $objectPath
            if ($LASTEXITCODE -eq 0) {
                Write-Host "    removed r2://$objectPath"
            }
            else {
                Write-Warning "wrangler r2 object delete failed (exit $LASTEXITCODE); delete $objectPath manually"
            }
        }
        finally { Pop-Location }
    }
    $script:UploadedObjects = @()
}

Write-Host "==> [3/5] Uploading to r2://$Object ..." -ForegroundColor Cyan
Publish-R2Object -LocalPath $BinaryPath -ObjectPath $Object
Write-Host "    download: $Url"

if (-not $SkipWeb) {
    Write-Host "==> [4/5] Uploading to r2://$WebObject ..." -ForegroundColor Cyan
    Publish-R2Object -LocalPath $WebTar -ObjectPath $WebObject
    Write-Host "    download: $WebUrl"
}

# 公开下载地址先自检，避免服务器白跑一趟。
$Checks = @(@{ Url = $Url; Label = 'binary' })
if (-not $SkipWeb) { $Checks += @{ Url = $WebUrl; Label = 'web dist' } }
foreach ($check in $Checks) {
    $HeadCode = & curl.exe -sS -o NUL -w '%{http_code}' --head --max-time 60 $check.Url
    if ($LASTEXITCODE -ne 0 -or $HeadCode -ne '200') {
        Remove-RemoteObjects
        throw "uploaded $($check.Label) is not reachable at $($check.Url) (HEAD $HeadCode)"
    }
    Write-Host "    public HEAD 200 ok ($($check.Label))"
}

if ($DryRun) {
    Write-Host '==> DryRun: upload + reachability verified, server untouched.' -ForegroundColor Green
    Remove-RemoteObjects
    if ($WebTar) { Remove-Item $WebTar -Force -ErrorAction SilentlyContinue }
    return
}

# ---------- 3. 远端安装（云助手） ----------

$Remote = @'
set -e
URL='__URL__'
SHA='__SHA__'
WEB_URL='__WEBURL__'
WEB_SHA='__WEBSHA__'
SKIP_WEB='__SKIPWEB__'
COMMIT='__COMMIT__'
NOTE='__NOTE__'

TMP=$(mktemp /tmp/new-api.XXXXXX)
WEBTMP=$(mktemp /tmp/web-dist.XXXXXX.tar.gz)
cleanup() { rm -f "$TMP" "$WEBTMP"; }
trap cleanup EXIT

curl -fsSL --retry 3 --retry-delay 2 -o "$TMP" "$URL"
echo "$SHA  $TMP" | sha256sum -c -

if [ "$SKIP_WEB" != '1' ]; then
  curl -fsSL --retry 3 --retry-delay 2 -o "$WEBTMP" "$WEB_URL"
  echo "$WEB_SHA  $WEBTMP" | sha256sum -c -
fi

TS=$(date +%Y%m%d-%H%M%S)

if [ "$SKIP_WEB" != '1' ]; then
  install -d /opt/new-api-web
  # 只备份入口页，不做整目录快照：旧分包按 14 天保留在 live 目录里（见下面的
  # prune），整目录备份只是把上一版再抄一份，回滚价值没有多出一点。
  # 回滚时把备份里的 index.html 拷回去即可，它引用的分包那时都还在。
  WEB_BAK=''
  if [ -f /opt/new-api-web/index.html ]; then
    WEB_BAK="/opt/new-api-web.bak-$TS"
    install -d "$WEB_BAK"
    cp -a /opt/new-api-web/index.html "$WEB_BAK/index.html"
  fi
  # 先解到临时目录并确认 index.html 存在，再替换线上目录；避免解包失败留下半套文件。
  WEBSTAGE=$(mktemp -d /tmp/web-dist.XXXXXX)
  tar -xzf "$WEBTMP" -C "$WEBSTAGE"
  test -f "$WEBSTAGE/index.html"
  # 不要清空旧文件：浏览器可能还缓存着上一版 index.html，它引用的 hash 分包
  # 一旦被删就会整页白屏。新文件覆盖同名，旧资源留 14 天再清。
  find /opt/new-api-web/static -type f -mtime +14 -delete 2>/dev/null || true
  cp -a "$WEBSTAGE"/. /opt/new-api-web/
  rm -rf "$WEBSTAGE"
  chmod -R a+rX /opt/new-api-web
  echo "web installed: $(du -sh /opt/new-api-web | cut -f1); backup ${WEB_BAK:-none (first install)}"
fi

install -d -o new-api -g new-api /opt/new-api
cp /opt/new-api/new-api "/opt/new-api/new-api.bak-$TS"
chmod 0755 "$TMP"
chown new-api:new-api "$TMP"
mv "$TMP" /opt/new-api/new-api

printf 'local_commit=%s\ndeployed_at=%s\nnote=%s\n' \
  "$COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%S+00:00)" "$NOTE" > /opt/new-api/deploy-commit.txt

systemctl restart new-api
sleep 5
if ! systemctl is-active --quiet new-api; then
  echo 'new-api failed to start; rolling back'
  cp "/opt/new-api/new-api.bak-$TS" /opt/new-api/new-api
  chown new-api:new-api /opt/new-api/new-api
  systemctl restart new-api
  echo "rolled back to new-api.bak-$TS"
  exit 1
fi

CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:3000/api/status || true)
echo "status=$CODE"
if [ "$CODE" != '200' ]; then
  echo '/api/status is not 200; rolling back'
  cp "/opt/new-api/new-api.bak-$TS" /opt/new-api/new-api
  chown new-api:new-api /opt/new-api/new-api
  systemctl restart new-api
  echo "rolled back to new-api.bak-$TS"
  exit 1
fi

systemctl is-active new-api
cat /opt/new-api/deploy-commit.txt

# ---- nginx snippet (optional) ----
if [ '__SYNCNGINX__' = '1' ]; then
  SNIPPET=/etc/nginx/snippets/voice-suite-locations.conf
  echo '__SNIPPET_B64__' | base64 -d > /tmp/voice-suite-locations.conf.new
  echo '__SNIPPET_SHA__  /tmp/voice-suite-locations.conf.new' | sha256sum -c - || {
    echo 'nginx snippet checksum mismatch; nginx left untouched'
    exit 1
  }
  if [ -f "$SNIPPET" ]; then cp -a "$SNIPPET" "$SNIPPET.bak-$TS"; fi
  install -m 0644 /tmp/voice-suite-locations.conf.new "$SNIPPET"
  if ! nginx -t; then
    echo 'nginx rejected the new snippet; restoring the previous one'
    if [ -f "$SNIPPET.bak-$TS" ]; then cp -a "$SNIPPET.bak-$TS" "$SNIPPET"; fi
    nginx -t && systemctl reload nginx
    exit 1
  fi
  echo "nginx snippet installed (backup $SNIPPET.bak-$TS)"
fi

if command -v nginx >/dev/null 2>&1; then
  if nginx -t; then
    systemctl reload nginx
    echo 'nginx reloaded'
  else
    echo 'nginx config test failed; not reloading'
  fi
fi
'@

$Remote = $Remote.Replace('__URL__', $Url).Replace('__SHA__', $Sha256).
    Replace('__WEBURL__', [string]$WebUrl).Replace('__WEBSHA__', [string]$WebSha256).
    Replace('__SKIPWEB__', $(if ($SkipWeb) { '1' } else { '0' })).
    Replace('__SYNCNGINX__', $(if ($SyncNginx) { '1' } else { '0' })).
    Replace('__SNIPPET_B64__', $SnippetB64).Replace('__SNIPPET_SHA__', $SnippetSha).
    Replace('__COMMIT__', $Commit).Replace('__NOTE__', $SafeNote)

$TempScript = Join-Path ([IO.Path]::GetTempPath()) "deploy-seoul-$Stamp.sh"
[IO.File]::WriteAllText($TempScript, $Remote, (New-Object System.Text.UTF8Encoding($false)))

Write-Host '==> [5/5] Installing on server via cloud assistant...' -ForegroundColor Cyan
$Exit = 1
try {
    python -I $RpcScript --file $TempScript --timeout 300 --poll 600
    $Exit = $LASTEXITCODE
}
finally {
    Remove-Item $TempScript -Force -ErrorAction SilentlyContinue
}

if ($WebTar) { Remove-Item $WebTar -Force -ErrorAction SilentlyContinue }

if ($Exit -ne 0) {
    Write-Warning "remote install failed (exit $Exit); uploaded objects kept for retry"
    throw "deploy failed (exit $Exit)"
}

Remove-RemoteObjects
Write-Host "==> Done. Deployed $Version ($SafeNote)" -ForegroundColor Green
