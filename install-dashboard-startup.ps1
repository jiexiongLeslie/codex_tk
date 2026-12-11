param([switch]$AtStartup)

$ErrorActionPreference = 'Stop'
$taskName = 'Codex-TikTok-Dashboard'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$server = Join-Path $PSScriptRoot 'server.mjs'

& $node --check $server
if ($LASTEXITCODE -ne 0) { throw 'The dashboard server did not pass its syntax check.' }

# Propagate Node's exit code so Task Scheduler can retry startup failures.
$command = "& '{0}' '{1}'; exit `$LASTEXITCODE" -f $node.Replace("'", "''"), $server.Replace("'", "''")
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powerShell -Argument "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand $encoded" -WorkingDirectory $PSScriptRoot
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and !$AtStartup -and $existing.Principal.LogonType -eq 'Password') {
    throw 'Use -AtStartup to update the existing pre-sign-in task.'
}

if ($AtStartup) {
    $credential = Get-Credential -UserName $identity.Name -Message 'Enter your Windows account password to let Task Scheduler start the dashboard before sign-in.'
    if (!$credential -or $credential.UserName -ne $identity.Name) { throw 'Use the same Windows account that currently runs the dashboard.' }
    $trigger = New-ScheduledTaskTrigger -AtStartup
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings `
        -User $credential.UserName -Password $credential.GetNetworkCredential().Password -RunLevel Limited -Force | Out-Null
} else {
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings `
        -Principal $principal -Force | Out-Null
}

& (Join-Path $PSScriptRoot 'configure-ad-api.ps1')
