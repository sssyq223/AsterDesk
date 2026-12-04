"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

// Fixed program, not model-authored shell. The target is passed as environment
// data; it is never interpolated into PowerShell source. No privilege elevation.
const WINDOWS_ACL = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Get-Item -LiteralPath $env:SLIPWING_STATE_TARGET -Force
function Assert-Ordinary($item) {
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'Linked state paths are not allowed.'
  }
}
Assert-Ordinary $root
$items = [Collections.Generic.List[IO.FileSystemInfo]]::new()
$items.Add($root)
# Enumerate explicitly without traversing junctions or symbolic links. Validate
# the whole tree before changing any ACL, including old snapshot files.
for ($i = 0; $i -lt $items.Count; $i++) {
  $item = $items[$i]
  Assert-Ordinary $item
  if ($item -is [IO.DirectoryInfo]) {
    foreach ($child in @(Get-ChildItem -LiteralPath $item.FullName -Force)) {
      Assert-Ordinary $child
      $items.Add($child)
      if ($items.Count -gt 20000) { throw 'State directory has too many entries.' }
    }
  }
}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$principals = @($user, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'), [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
foreach ($item in $items) {
  # Recheck immediately before writing; never intentionally follow a link.
  $current = Get-Item -LiteralPath $item.FullName -Force
  Assert-Ordinary $current
  $sections = [Security.AccessControl.AccessControlSections]'Access, Owner'
  $acl = $current.GetAccessControl($sections)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($old in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($old) }
  if ($current -is [IO.DirectoryInfo]) {
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  } else {
    $inherit = [Security.AccessControl.InheritanceFlags]::None
  }
  $acl.SetOwner($user)
  foreach ($sid in $principals) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  $current.SetAccessControl($acl)
}
`;
function failure(message) {
  return Object.assign(new Error(message), { code: "STATE_PERMISSIONS" });
}
function assertOrdinaryTree(root) {
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const stat = fs.lstatSync(item);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      throw failure("State directory must contain only ordinary files and directories.");
    }
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(item)) {
        queue.push(path.join(item, child));
        if (queue.length > 20000) throw failure("State directory has too many entries.");
      }
    }
  }
  return queue;
}
async function prepareStateDirectory(directory, { signal } = {}) {
  if (signal?.aborted) throw Object.assign(new Error("State preparation cancelled."), {code:"ABORTED"});
  if (typeof directory !== "string" || !path.isAbsolute(directory) || path.resolve(directory) === path.parse(path.resolve(directory)).root) {
    throw failure("State directory must be an absolute non-root path.");
  }
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const items = assertOrdinaryTree(directory);
    if (process.platform !== "win32") {
      for (const item of items) fs.chmodSync(item, fs.lstatSync(item).isDirectory() ? 0o700 : 0o600);
      return;
    }
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
    if (!systemRoot || !path.isAbsolute(systemRoot)) throw failure("Windows system directory is unavailable.");
    const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await new Promise((resolve, reject) => {
      const child = execFile(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WINDOWS_ACL, "utf16le").toString("base64")], {
        env: { SystemRoot: systemRoot, WINDIR: systemRoot, SLIPWING_STATE_TARGET: directory },
        windowsHide: true, shell: false, encoding: "utf8", timeout: 15000, maxBuffer: 65536,
      }, (error, _stdout, stderr) => {
        signal?.removeEventListener("abort", abort);
        if (signal?.aborted) reject(Object.assign(new Error("State preparation cancelled."), {code:"ABORTED"}));
        else if (error) reject(failure("Cannot secure the private Slipwing state directory: " + (stderr?.trim() || error.message).slice(0, 1500)));
        else resolve();
      });
      // This fixed ACL script creates no child processes. Resolve cancellation
      // only after execFile observes the PowerShell process closing.
      const abort = () => child.kill();
      signal?.addEventListener("abort", abort, {once:true});
      if (signal?.aborted) abort();
    });
  } catch (error) {
    if (["STATE_PERMISSIONS", "ABORTED"].includes(error.code)) throw error;
    throw failure("Cannot prepare the private Slipwing state directory: " + error.message);
  }
}
module.exports = { prepareStateDirectory };
