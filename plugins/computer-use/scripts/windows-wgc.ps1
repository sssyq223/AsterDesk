param(
  [Parameter(Mandatory = $true)][long]$WindowId,
  [Parameter(Mandatory = $true)][uint32]$ProcessId,
  [ValidateRange(1, 4096)][int]$MaxDimension = 1280,
  [ValidateRange(1, 5000)][int]$TimeoutMs = 1500
)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding

try {
  Add-Type -AssemblyName System.Drawing
  $compile = @{ TypeDefinition = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-wgc.cs')) }
  if ($PSVersionTable.PSEdition -eq 'Core') {
    $compile.ReferencedAssemblies = @((Get-ChildItem (Join-Path $PSHOME 'ref/*.dll')).FullName) + @([System.Drawing.Bitmap].Assembly.Location)
    $compile.ReferencedAssemblies += @((Get-ChildItem (Join-Path $PSHOME 'System.Private.Windows.*.dll')).FullName)
    # .NET 10 annotates QueryInterface's GUID as 'in'; 'ref' is required on 5.1.
    $compile.CompilerOptions = '/nowarn:CS9191'
  } else { $compile.ReferencedAssemblies = @('System.Drawing') }
  Add-Type @compile
  $capture = [WindowGraphicsCapture]::Capture($WindowId, $ProcessId, $MaxDimension, $TimeoutMs)
  $capture | ConvertTo-Json -Compress -Depth 4
} catch {
  $cause = $_.Exception.GetBaseException()
  $detail = $cause.GetType().Name + ': ' + $cause.Message
  @{ ok = $false; source = 'wgc'; error = 'wgc_helper_failed'; detail = $detail.Substring(0, [Math]::Min(4096, $detail.Length)) } | ConvertTo-Json -Compress
}
