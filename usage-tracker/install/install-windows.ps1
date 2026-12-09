# Windows: starts the collector at every logon, hidden in the background, and restarts it
# within a minute if it ever stops. Safe to run again after updating the code.
# `collector.mjs setup` runs this for you. To run it by hand, from PowerShell inside this folder:
#   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
$collector = (Resolve-Path "$PSScriptRoot\..\collector\collector.mjs").Path
$node = (Get-Command node -ErrorAction Stop).Source
$taskName = "AI Usage Collector"

# Stop the running copy (and any stray collector processes) so only the updated code runs.
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*collector.mjs*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

# The wrapper loop starts node again 60 seconds after it exits for any reason.
$loop = "while (`$true) { & '$node' '$collector'; Start-Sleep -Seconds 60 }"
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -Command `"$loop`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "Installed and started. Log: $env:USERPROFILE\.ai-usage-tracker\collector.log"
Write-Host "To remove: Unregister-ScheduledTask -TaskName '$taskName'"
