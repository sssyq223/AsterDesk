param([Parameter(Mandatory = $true)][string]$CaptureHost)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -WarningAction SilentlyContinue @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class WgcTestWindow : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { CreateParams p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$target = New-Object WgcTestWindow
$target.Text = 'AsterDesk WGC test target'
$target.StartPosition = 'Manual'
$target.Bounds = New-Object Drawing.Rectangle 40,120,320,240
$target.BackColor = [Drawing.Color]::Lime
$target.ShowInTaskbar = $false
$cover = New-Object WgcTestWindow
$cover.Text = 'AsterDesk WGC test occluder'
$cover.StartPosition = 'Manual'
$cover.Bounds = New-Object Drawing.Rectangle 20,100,360,280
$cover.BackColor = [Drawing.Color]::Magenta
$cover.ShowInTaskbar = $false
$cover.TopMost = $true
$script = Join-Path $PSScriptRoot '../scripts/windows-wgc.ps1'
function Read-Capture([uint32]$OwnerPid) {
  $text = & $CaptureHost -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script -WindowId $target.Handle.ToInt64() -ProcessId $OwnerPid
  if ($LASTEXITCODE -ne 0) { throw 'capture helper exited unsuccessfully' }
  return ($text | ConvertFrom-Json)
}
try {
  $foreground = [WgcTestWindow]::GetForegroundWindow()
  $target.Show()
  $target.Refresh()
  $cover.Show()
  $cover.Refresh()
  [Windows.Forms.Application]::DoEvents()
  $foreground = [WgcTestWindow]::GetForegroundWindow()
  $shot = Read-Capture $PID
  $foregroundUnchanged = ($foreground -eq [WgcTestWindow]::GetForegroundWindow())
  $center = $null
  if ($shot.ok) {
    $stream = New-Object IO.MemoryStream(,[Convert]::FromBase64String($shot.png))
    $bitmap = [Drawing.Bitmap]::FromStream($stream)
    try { $pixel = $bitmap.GetPixel([int]($bitmap.Width / 2), [int]($bitmap.Height / 2)); $center = @($pixel.R, $pixel.G, $pixel.B) }
    finally { $bitmap.Dispose(); $stream.Dispose() }
  }
  $wrongOwner = Read-Capture ($PID + 1)
  $target.WindowState = 'Minimized'
  [Windows.Forms.Application]::DoEvents()
  $minimized = Read-Capture $PID
  @{ capture = @{ ok = $shot.ok; source = $shot.source; error = $shot.error; detail = $shot.detail; width = $shot.width; height = $shot.height };
    center = $center; wrong_owner = $wrongOwner.error; minimized = $minimized.error;
    foreground_unchanged = $foregroundUnchanged } | ConvertTo-Json -Compress -Depth 5
} finally {
  $cover.Dispose()
  $target.Dispose()
}
