# Fast preview refresh for CSS-only changes.
#
# `pnpm run pack` recompiles Rust, bundles the agent runtime and runs
# electron-builder, which costs about four minutes. A stylesheet edit does not
# need any of that: `electron-vite build` alone regenerates out/renderer, and the
# unpacked preview app is a plain directory tree we can overwrite.
#
# Usage:
#   powershell -File tools/preview-css.ps1 -Release css-live
#
# The caller then reloads the renderer over CDP (Page.reload) and sees the change.

param(
  [string]$Release = "css-live",
  [switch]$Restart
)

$ErrorActionPreference = "Stop"

$repo = "D:\AsterDesk-worktrees\shell-pane-contrast"
$releaseRoot = "D:\AsterDesk-releases\$Release"
$appRoot = "$releaseRoot\win-unpacked\resources\app"
$outRoot = "$repo\apps\desktop\out\renderer"

if (-not (Test-Path "$appRoot\out\renderer\index.html")) {
  throw "Preview app not unpacked at $appRoot. Build it once with pnpm run pack."
}

$timer = [Diagnostics.Stopwatch]::StartNew()

Push-Location $repo
try {
  & pnpm --filter @asterdesk/desktop exec electron-vite build | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "electron-vite build failed" }
} finally {
  Pop-Location
}

# Copy only the built renderer tree; the asar-extracted app/ keeps the rest.
Copy-Item "$outRoot\*" "$appRoot\out\renderer\" -Recurse -Force

# The entry html names a content-hashed css file, so refresh that reference too.
$freshHtml = Get-Content "$outRoot\index.html" -Raw
Set-Content -Path "$appRoot\out\renderer\index.html" -Value $freshHtml -NoNewline -Encoding UTF8

$timer.Stop()

if ($Restart) {
  Get-Process AsterDesk -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -like "*$Release*" } |
    ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  Start-Process explorer.exe -ArgumentList "`"$releaseRoot\launch.bat`""
  Write-Output "rebuilt + restarted in $([int]$timer.Elapsed.TotalSeconds)s"
} else {
  Write-Output "rebuilt in $([int]$timer.Elapsed.TotalSeconds)s - reload the renderer to see it"
}
