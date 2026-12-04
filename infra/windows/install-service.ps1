<#
  Runs the CraftOps server at logon as a per-user scheduled task (no admin rights, no Windows service).
  UNVERIFIED: parsed with PowerShell 5.1 but never executed; no task has been registered with it.

    .\install-service.ps1                 register and start the task
    .\install-service.ps1 -Uninstall      stop and remove it

  Build first:  pnpm --filter @craftops/orchestrator build
  Configuration comes from the user's environment variables (see infra\env.example).
#>
param(
  [switch]$Uninstall,
  [string]$TaskName = 'CraftOps Server',
  [string]$Bundle = (Join-Path $PSScriptRoot '..\..\services\orchestrator\dist\craftops-server.mjs')
)
$ErrorActionPreference = 'Stop'

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed scheduled task '$TaskName'."
  } else {
    Write-Host "No scheduled task named '$TaskName'."
  }
  return
}

$node = (Get-Command node).Source
$bundlePath = (Resolve-Path $Bundle).Path
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction -Execute $node -Argument "`"$bundlePath`"" -WorkingDirectory (Split-Path $bundlePath)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "Registered and started '$TaskName' for $user."
