$ErrorActionPreference = "Stop"

$ruleName = "ComputeNode-ChessStudio-Tailscale"
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -Protocol TCP `
        -LocalPort 38281 `
        -RemoteAddress 100.64.0.0/10,192.168.0.0/16,10.0.0.0/8,127.0.0.1 `
        -Action Allow | Out-Null
}

$taskName = "ComputeNode-ChessStudio-API"
$action = New-ScheduledTaskAction `
    -Execute "C:\Program Files\nodejs\node.exe" `
    -Argument "C:\Compute\chess-studio\supervisor.mjs" `
    -WorkingDirectory "C:\Compute\chess-studio"

$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = "PT20S"

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType S4U `
    -RunLevel Highest

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Force | Out-Null

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*chess-studio*supervisor.mjs*" } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName $taskName
Write-Output "Scheduled task $taskName started."
