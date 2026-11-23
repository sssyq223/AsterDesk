param([Parameter(Mandatory = $true)][string]$KeyHost)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing @'
using System;
using System.Windows.Forms;
public class EditingFixture : Form {
  public TextBox Editor = new TextBox();
  public int Saves;
  public EditingFixture() {
    Text = "AsterDesk isolated editing test";
    Width = 440; Height = 240; ShowInTaskbar = false;
    Editor.Multiline = true; Editor.Dock = DockStyle.Fill;
    Editor.Text = "one\r\ntwo\r\nthree";
    Editor.KeyDown += delegate(object sender, KeyEventArgs e) {
      if (e.Control && e.KeyCode == Keys.S) { Saves++; e.SuppressKeyPress = true; }
    };
    Controls.Add(Editor);
  }
}
'@
$form = New-Object EditingFixture
$helper = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../scripts/windows-send-key.ps1'))
function Send-TestKey([string]$Key, [string]$Modifier) {
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $KeyHost
  $info.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$helper`" -Hwnd $($form.Handle.ToInt64()) -TargetPid $PID -Office -Key $Key $Modifier"
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $child = [Diagnostics.Process]::Start($info)
  try {
    $deadline = [DateTime]::UtcNow.AddSeconds(12)
    while (-not $child.HasExited) {
      [Windows.Forms.Application]::DoEvents()
      if ([DateTime]::UtcNow -gt $deadline) { $child.Kill(); throw 'key helper timed out' }
      [Threading.Thread]::Sleep(10)
    }
    [Windows.Forms.Application]::DoEvents()
    $out = $child.StandardOutput.ReadToEnd()
    $err = $child.StandardError.ReadToEnd()
    if ($child.ExitCode -ne 0) { throw "key helper failed: $out $err" }
    $result = $out | ConvertFrom-Json
    if (-not $result.ok -or $result.sent -ne $result.expected) { throw "input refused: $out" }
  } finally { $child.Dispose() }
}
try {
  $form.Show()
  $form.Activate()
  [void]$form.Editor.Focus()
  [Windows.Forms.Application]::DoEvents()
  Send-TestKey 's' '-Control'
  if ($form.Saves -ne 1) { throw 'Ctrl+S was not received exactly once' }
  Send-TestKey 'a' '-Control'
  if ($form.Editor.SelectionLength -ne $form.Editor.TextLength) { throw 'Ctrl+A did not select the full editor' }
  Send-TestKey 'end' '-Control'
  if ($form.Editor.SelectionStart -ne $form.Editor.TextLength -or $form.Editor.SelectionLength -ne 0) { throw 'Ctrl+End did not reach the document end' }
  Send-TestKey 'home' '-Shift'
  if ($form.Editor.SelectedText -ne 'three') { throw 'Shift+Home did not select the last line' }
  @{ saves = $form.Saves; selection = $form.Editor.SelectedText; text = $form.Editor.Text } | ConvertTo-Json -Compress
} finally { $form.Close(); $form.Dispose() }
