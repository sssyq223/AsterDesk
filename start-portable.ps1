$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
try {
    $releaseDir = Join-Path $root 'apps\desktop\release'
    $exe = Get-ChildItem -LiteralPath $releaseDir -Filter 'AsterDesk-Portable-*.exe' -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if ($null -eq $exe) { throw 'AsterDesk portable package not built. Run the Windows packaging command first.' }
    $running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(AsterDesk|asterdesk-host-core)' })
    if ($running.Count) { throw 'Exit AsterDesk completely (including the tray) before upgrading. No process was stopped.' }
    $data = Join-Path $env:USERPROFILE '.asterdesk'
    if (Test-Path -LiteralPath $data -PathType Container) {
        $backup = Join-Path 'D:\asterdesk-profile-backups' (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
        New-Item -ItemType Directory -Path $backup | Out-Null
        # Keep the stopped database and related records together. Exclude large
        # rebuildable caches/logs and scratch experiments; original scratch stays put.
        & robocopy $data $backup /E /XJ /R:1 /W:1 /XD (Join-Path $data 'scratch') (Join-Path $data 'cache') (Join-Path $data 'logs') /NFL /NDL /NJH /NJS
        if ($LASTEXITCODE -ge 8) { throw "Profile backup failed: robocopy $LASTEXITCODE. New version was not started." }
        $runningAfterBackup = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(AsterDesk|asterdesk-host-core)' })
        if ($runningAfterBackup.Count) { throw "An application started during backup. Treat $backup as incomplete; exit the application and retry. New version was not started." }
        Write-Host "Data snapshot saved: $backup"
    }
    # Packaged defaults preserve the original profile and the single-instance lock.
    Remove-Item Env:ASTERDESK_DATA_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:ASTERDESK_DEV -ErrorAction SilentlyContinue
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Remove-Item Env:ELECTRON_RENDERER_URL -ErrorAction SilentlyContinue
    Start-Process -FilePath $exe.FullName -WorkingDirectory $root
    Write-Host "AsterDesk portable started: $($exe.Name). Source edits do not reload this application."
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
