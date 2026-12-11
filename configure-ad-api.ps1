# Run as the Windows user that runs the dashboard.
param([string]$CredentialFile)

$ErrorActionPreference = 'Stop'
$dashboardHost = '192.168.7.248'
$dashboardPort = 7788
$dashboardOrigin = "http://${dashboardHost}:$dashboardPort"
$node = (Get-Command node.exe).Source
$server = Join-Path $PSScriptRoot 'server.mjs'

if ($CredentialFile) {
    $credential = Get-Content -LiteralPath $CredentialFile -Raw | ConvertFrom-Json
    if ([string]$credential.auth_code -match '^https?://') {
        $match = [regex]::Match([string]$credential.auth_code, '[?&]auth_code=([^&#]+)')
        if (!$match.Success) { throw 'Complete advertiser authorization and enter the callback auth_code.' }
        $credential.auth_code = [uri]::UnescapeDataString($match.Groups[1].Value)
    }
    if ($credential.app_id -isnot [string] -or $credential.app_id -notmatch '^\d+$' -or
        !$credential.secret -or !$credential.auth_code) {
        throw 'The credential file requires a string app_id, secret, and auth_code.'
    }
    $directory = Join-Path $env:LOCALAPPDATA 'CodexTkAds'
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $tokenPath = Join-Path $directory 'marketing-access.json'
    $pendingPath = Join-Path $directory ("marketing-access-{0}.pending" -f [guid]::NewGuid())
    $query = @{
        Uri = 'https://business-api.tiktok.com/open_api/v1.3/oauth2/access_token/'
        Method = 'Post'
        ContentType = 'application/json'
        TimeoutSec = 20
        MaximumRedirection = 0
        Body = $credential | Select-Object app_id,secret,auth_code | ConvertTo-Json -Compress
    }
    try { $result = Invoke-RestMethod @query }
    catch { throw 'TikTok Ads token exchange failed at the HTTP layer.' }
    if ($result.code -ne 0 -or !$result.data.access_token -or !$result.data.advertiser_ids) {
        throw "TikTok Ads token exchange failed (code $($result.code), request $($result.request_id))."
    }
    $token = ConvertTo-SecureString -String $result.data.access_token -AsPlainText -Force
    try {
        [pscustomobject]@{
            protected_token = ConvertFrom-SecureString -SecureString $token
            advertiser_ids = @($result.data.advertiser_ids)
            scope = @($result.data.scope)
        } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $pendingPath -Encoding UTF8
        if (Test-Path -LiteralPath $tokenPath) {
            [IO.File]::Replace($pendingPath, $tokenPath, $null)
        } else {
            [IO.File]::Move($pendingPath, $tokenPath)
        }
    } finally {
        $token.Dispose()
        if (Test-Path -LiteralPath $pendingPath) { Remove-Item -LiteralPath $pendingPath -Force }
    }
}

& $node --check $server
if ($LASTEXITCODE -ne 0) { throw 'The dashboard server did not pass its syntax check.' }
Push-Location -LiteralPath $PSScriptRoot
try {
    & $node --input-type=module -e 'import {liveAccountIds,loadSnapshot} from "./ad-data.mjs"; if (!liveAccountIds(await loadSnapshot()).length) process.exitCode=1;'
    if ($LASTEXITCODE -ne 0) { throw 'No usable TikTok Ads authorization for the dashboard accounts.' }
} finally {
    Pop-Location
}

$dashboardTaskName = 'Codex-TikTok-Dashboard'
$dashboardTask = Get-ScheduledTask -TaskName $dashboardTaskName -TaskPath '\' -ErrorAction SilentlyContinue
$listener = Get-NetTCPConnection -LocalAddress $dashboardHost -LocalPort $dashboardPort -State Listen -ErrorAction SilentlyContinue
if ($listener) {
    $service = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    if ($service.Name -ne 'node.exe' -or $service.CommandLine -notmatch '(?:^|[\s"\\])server\.mjs(?:[\s"]|$)') {
        throw 'The listener is not the expected dashboard service.'
    }
}
if ($dashboardTask.State -eq 'Running') {
    Stop-ScheduledTask -InputObject $dashboardTask
}
if ($listener) {
    Stop-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    Wait-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue -Timeout 10
}
if ($dashboardTask -and $dashboardTask.State -ne 'Disabled') {
    Start-ScheduledTask -InputObject $dashboardTask
    $launchDescription = 'Task Scheduler task ' + $dashboardTaskName
} else {
    $dashboardService = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
    $launchDescription = 'PID ' + $dashboardService.Id
}
for ($attempt = 0; $attempt -lt 15; $attempt++) {
    try {
        $status = Invoke-RestMethod -Uri "$dashboardOrigin/api/ads/snapshot" -TimeoutSec 2
        if ($status.liveConfigured) {
            Write-Host "TikTok Ads is online for $($status.liveAccountIds.Count) accounts at $dashboardOrigin/"
            return
        }
    } catch {}
    Start-Sleep -Milliseconds 350
}
throw "The dashboard did not report an online connection ($launchDescription)."
