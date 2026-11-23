// Precompiled native helper assemblies.
//
// Every helper script used to embed its C# inline, so each call recompiled it:
// ~260ms of Roslyn work before any real work happened, paid per keystroke and
// per paste. The scripts are synchronous and spawn-per-call by design, so the
// cheapest safe win is to compile once and load the assembly afterwards, which
// measured 258ms cheaper per call.
//
// Compilation happens on a background process the first time a script needs it.
// If it is unavailable, slow, or fails, the script falls back to its inline
// Add-Type and still works; this module never makes a helper fail.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");

const SCRIPTS_DIR = path.join(__dirname, "scripts");
let configuredCacheDir = null;
const SCRIPT_TIMEOUT_MS = 30_000;

// One entry per script whose C# is worth caching. `type` is the type the script
// checks before compiling, so the script can run from the assembly alone, and
// `env` is the variable the script reads to find that assembly.
//
// Only scripts the runtime actually spawns belong here. windows-capture.ps1 and
// windows-foreground.ps1 also carry inline C#, but nothing on the hot path runs
// them, so precompiling them would only cost warm-up time.
const UNITS = {
  "windows-send-key.ps1": { type: "WinSendKey", dll: "WinSendKey.dll", env: "OCU_WINSENDKEY_DLL" },
};
function cacheDir() {
  const override = process.env.OCU_NATIVE_CACHE;
  return override ? String(override) : configuredCacheDir || path.join(os.tmpdir(), "asterdesk-cua-native");
}

function setCacheDir(dir) {
  configuredCacheDir = dir ? path.resolve(String(dir)) : null;
}

function sourceOf(scriptPath) {
  const text = fs.readFileSync(scriptPath, "utf8");
  const match = /Add-Type @"\r?\n([\s\S]*?)\r?\n"@/.exec(text);
  return match ? match[1] : null;
}

function digestOf(scriptPath) {
  const source = sourceOf(scriptPath);
  if (!source) return null;
  return crypto.createHash("sha256").update(source).digest("hex").slice(0, 16);
}

// Path of the cached assembly for a script, or null when this script is not
// precompiled at all.
function assemblyFor(scriptPath) {
  const name = path.basename(String(scriptPath || ""));
  const unit = UNITS[name];
  if (!unit) return null;
  const digest = digestOf(scriptPath);
  if (!digest) return null;
  // The digest is in the filename: an edited script never loads a stale assembly.
  return { path: path.join(cacheDir(), `${path.parse(unit.dll).name}-${digest}.dll`), type: unit.type };
}

function isReady(scriptPath) {
  const assembly = assemblyFor(scriptPath);
  return Boolean(assembly && fs.existsSync(assembly.path));
}

// Compile synchronously. Used by the standalone warm-up script and tests.
function compile(scriptPath, { powershell } = {}) {
  const assembly = assemblyFor(scriptPath);
  if (!assembly || fs.existsSync(assembly.path)) return Boolean(assembly);
  const source = sourceOf(scriptPath);
  if (!source) return false;

  fs.mkdirSync(path.dirname(assembly.path), { recursive: true });
  const sourceFile = path.join(path.dirname(assembly.path), `src-${process.pid}-${Date.now()}.cs`);
  fs.writeFileSync(sourceFile, source, "utf8");
  try {
    const { spawnSync } = require("node:child_process");
    const result = spawnSync(powershell || "powershell", compileArgs(sourceFile, assembly.path),
      { timeout: SCRIPT_TIMEOUT_MS, windowsHide: true, encoding: "utf8" });
    return result.status === 0 && fs.existsSync(assembly.path);
  } catch {
    return false;
  } finally {
    try { fs.rmSync(sourceFile, { force: true }); } catch { /* best effort */ }
  }
}

function compileArgs(sourceFile, outputPath) {
  return [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
    `Add-Type -TypeDefinition (Get-Content -LiteralPath '${sourceFile}' -Raw) ` +
    `-OutputAssembly '${outputPath}' -OutputType Library`,
  ];
}

// Asynchronous compile for the plugin's own warm-up.
//
// The plugin runs inside Electron, where process.execPath is the AsterDesk binary
// and cannot be relaunched as a node helper, so the warm-up cannot live in a
// child process of its own. Spawning PowerShell asynchronously keeps the main
// thread responsive for the ~700ms the compile takes, and every outcome is a
// boolean: warm-up can never break an action.
function compileAsync(scriptPath, { powershell } = {}) {
  const assembly = assemblyFor(scriptPath);
  if (!assembly) return Promise.resolve(false);
  if (fs.existsSync(assembly.path)) return Promise.resolve(true);
  const source = sourceOf(scriptPath);
  if (!source) return Promise.resolve(false);

  fs.mkdirSync(path.dirname(assembly.path), { recursive: true });
  const sourceFile = path.join(path.dirname(assembly.path), `src-${process.pid}-${Date.now()}.cs`);
  fs.writeFileSync(sourceFile, source, "utf8");

  return new Promise((resolve) => {
    let child;
    const finish = (ok) => {
      try { fs.rmSync(sourceFile, { force: true }); } catch { /* best effort */ }
      resolve(ok && fs.existsSync(assembly.path));
    };
    try {
      const { spawn } = require("node:child_process");
      child = spawn(powershell || "powershell", compileArgs(sourceFile, assembly.path),
        { windowsHide: true, stdio: "ignore" });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(false);
    }, SCRIPT_TIMEOUT_MS);
    if (typeof timer.unref === "function") timer.unref();
    child.once("error", () => { clearTimeout(timer); finish(false); });
    child.once("exit", (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

// Decide, cheaply and without spawning, what this script should be told.
// `mode` is what the script uses: "assembly" to load the DLL, "inline" to compile.
function planFor(scriptPath) {
  const assembly = assemblyFor(scriptPath);
  if (!assembly) return { mode: "inline", assembly: null, type: null };
  if (fs.existsSync(assembly.path)) return { mode: "assembly", assembly: assembly.path, type: assembly.type };
  return { mode: "inline", assembly: assembly.path, type: assembly.type };
}

// Environment additions that tell a script to load its assembly instead of
// compiling. Empty when the script must compile inline or is not cached at all.
function envFor(scriptPath) {
  const plan = planFor(scriptPath);
  const unit = UNITS[path.basename(String(scriptPath || ""))];
  if (plan.mode !== "assembly" || !unit) return {};
  return { [unit.env]: plan.assembly };
}

module.exports = {
  UNITS, assemblyFor, isReady, compile, compileAsync, planFor, envFor, cacheDir, setCacheDir, sourceOf, digestOf,
};
