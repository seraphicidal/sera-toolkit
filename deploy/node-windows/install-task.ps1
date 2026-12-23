$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$adminTaskName = 'SERA extraction node'
$userTaskName = 'SERA extraction node (user)'
$user = "$env:USERDOMAIN\$env:USERNAME"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$watchdog = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 5)

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable -DontStopOnIdleEnd

if ($isAdmin) {
    $existingUser = Get-ScheduledTask -TaskName $userTaskName -ErrorAction SilentlyContinue
    if ($existingUser) {
        Stop-ScheduledTask -TaskName $userTaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $userTaskName -Confirm:$false -ErrorAction SilentlyContinue
    }

    $action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\cmd.exe" `
        -Argument "/d /c `"$dir\run-node.cmd`"" -WorkingDirectory $dir
    $boot = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited

    Register-ScheduledTask -TaskName $adminTaskName -Action $action -Principal $principal `
        -Trigger @($boot, $logon, $watchdog) -Settings $settings `
        -Description "Keeps this machine connected as a SERA extraction node. Wrapper and logs: $dir" `
        -Force | Out-Null
    Enable-ScheduledTask -TaskName $adminTaskName | Out-Null
    & (Join-Path $dir 'kill-orphans.ps1')
    Start-ScheduledTask -TaskName $adminTaskName
    "Registered and started '$adminTaskName'. Logs: $dir\node.log, $dir\ytdlp-update.log"
} else {
    $existingAdmin = Get-ScheduledTask -TaskName $adminTaskName -ErrorAction SilentlyContinue
    if ($existingAdmin -and $existingAdmin.State -ne 'Disabled') {
        "Elevated task '$adminTaskName' is already enabled (state=$($existingAdmin.State)). Run elevated to reconfigure it."
        exit 0
    }

    $action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" `
        -Argument "//B //Nologo `"$dir\start-hidden.vbs`"" -WorkingDirectory $dir
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask -TaskName $userTaskName -Action $action -Principal $principal `
        -Trigger @($logon, $watchdog) -Settings $settings `
        -Description "Keeps this machine connected as a SERA extraction node. Wrapper and logs: $dir" `
        -Force | Out-Null
    Enable-ScheduledTask -TaskName $userTaskName | Out-Null
    & (Join-Path $dir 'kill-orphans.ps1')
    Start-ScheduledTask -TaskName $userTaskName
    "Registered and started '$userTaskName'. Logs: $dir\node.log, $dir\ytdlp-update.log"
}
