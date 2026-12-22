# Makes this laptop a dependable server. Run once, as administrator. Safe to run again.
#   - creates the backup folder (normal programs may not create folders directly on D:)
#   - starts the server with Windows, before anyone logs in, without a window
#   - stops Windows from sleeping while plugged in (battery settings are not touched)
#
# To undo:  Unregister-ScheduledTask MyExcalidraw
#           powercfg /change standby-timeout-ac 60
$ErrorActionPreference = 'Stop'
$app = $PSScriptRoot
$node = "$env:NVM_HOME\v26.15.1\node.exe"
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$log = "$app\data\setup.log"
try {
    if (-not (Test-Path $node)) { throw "Node not found: $node" }

    $backups = 'D:\Backups\my-excalidraw'
    New-Item -ItemType Directory -Force $backups | Out-Null
    icacls $backups /grant "${user}:(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE) { throw 'Could not set backup folder permissions' }

    $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -WorkingDirectory $app `
        -Argument "/d /c `"`"$node`" server\index.js >> data\server.log 2>&1`""
    # The second trigger brings the server back within 5 minutes if it ever stops.
    $triggers = @(
        (New-ScheduledTaskTrigger -AtStartup),
        (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))
    )
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    # S4U: runs as you, with normal rights, even when you are not logged in. No password is stored.
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
    Register-ScheduledTask -TaskName MyExcalidraw -Description 'Self-hosted Excalidraw server' -Force `
        -Action $action -Trigger $triggers -Settings $settings -Principal $principal | Out-Null

    powercfg /change standby-timeout-ac 0
    if ($LASTEXITCODE) { throw 'Could not change the sleep setting' }
    "OK $(Get-Date -Format s) $user" | Out-File $log -Encoding ascii
} catch {
    "FAILED $($_ | Out-String)" | Out-File $log -Encoding ascii
    exit 1
}
