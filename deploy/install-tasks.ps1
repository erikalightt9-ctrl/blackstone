# Registers Financial Monitoring, and the Cloudflare tunnel that publishes it, to start with
# the computer.
#
# Run this once, in an Administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File deploy\install-tasks.ps1
#
# The tasks run as SYSTEM, so the service comes up after a reboot without anyone signing in
# and without a stored password. Backups are taken by the service itself, every hour (set in
# start-service.cmd). Remove the tasks again with -Remove.
#
#   -TunnelConfig  the cloudflared config to run (default: finance.yml in the installing
#                  user's .cloudflared folder). Without one, no tunnel task is registered.

param([switch]$Remove, [string]$TunnelConfig = (Join-Path $env:USERPROFILE '.cloudflared\finance.yml'))

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $root 'data'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$caddy = (Get-Command caddy -ErrorAction SilentlyContinue).Source
$cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cloudflared) {
    $cloudflared = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages') -Filter cloudflared.exe -Recurse -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty FullName
}

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this in an Administrator PowerShell.'
}

# FinancialMonitoringBackup is no longer registered (the service backs itself up), but an
# older install may still have it, so it is removed with the rest.
$names = @('FinancialMonitoring', 'FinancialMonitoringTunnel', 'FinancialMonitoringProxy', 'FinancialMonitoringBackup')
foreach ($name in $names) {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
        Write-Host "Removed existing task: $name"
    }
}
if ($Remove) { Write-Host 'All tasks removed.'; return }

if (-not $node) { throw 'Node.js was not found on the PATH.' }
New-Item -ItemType Directory -Force $logs | Out-Null
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
# Restarted every minute if it stops, for as long as it takes: a service that gives up after
# three tries stays down until somebody notices.
$restart = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$atStartup = New-ScheduledTaskTrigger -AtStartup

# The service itself, its output appended to data\service.log.
Register-ScheduledTask -TaskName 'FinancialMonitoring' -Principal $principal -Settings $restart -Trigger $atStartup `
    -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/s /c `"`"$root\deploy\start-service.cmd`" >> `"$logs\service.log`" 2>&1`"" -WorkingDirectory $root) `
    -Description 'Financial Monitoring - Black Stone Mineral Resources Inc' | Out-Null
Write-Host 'Registered: FinancialMonitoring (starts with the computer)'

# The Cloudflare tunnel: the public address reaches the service only through it. It runs
# inside run-tunnel.cmd, which starts it again whenever it gives up on a network outage.
if ($cloudflared -and (Test-Path $TunnelConfig)) {
    Register-ScheduledTask -TaskName 'FinancialMonitoringTunnel' -Principal $principal -Settings $restart -Trigger $atStartup `
        -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/s /c `"`"$root\deploy\run-tunnel.cmd`" `"$cloudflared`" `"$TunnelConfig`" `"$logs\tunnel.log`"`"" -WorkingDirectory $root) `
        -Description 'Cloudflare tunnel for Financial Monitoring' | Out-Null
    Write-Host "Registered: FinancialMonitoringTunnel (starts with the computer, $TunnelConfig)"
} else {
    Write-Warning "No cloudflared or no tunnel config at $TunnelConfig, so the tunnel was not registered."
}

# The HTTPS front door for the office network.
if ($caddy) {
    Register-ScheduledTask -TaskName 'FinancialMonitoringProxy' -Principal $principal -Settings $restart -Trigger $atStartup `
        -Action (New-ScheduledTaskAction -Execute $caddy -Argument "run --config `"$root\deploy\Caddyfile`"" -WorkingDirectory "$root\deploy") `
        -Description 'HTTPS front door for Financial Monitoring' | Out-Null
    Write-Host 'Registered: FinancialMonitoringProxy (Caddy, starts with the computer)'
}

Write-Host ''
Write-Host 'Done. Start them now without rebooting (stop any copy started by hand first):'
Write-Host '  Start-ScheduledTask -TaskName FinancialMonitoring'
if ($cloudflared -and (Test-Path $TunnelConfig)) { Write-Host '  Start-ScheduledTask -TaskName FinancialMonitoringTunnel' }
if ($caddy) { Write-Host '  Start-ScheduledTask -TaskName FinancialMonitoringProxy' }
