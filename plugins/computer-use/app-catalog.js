"use strict";
// Installed-app catalog.
//
// The problem this solves: an agent is told "打开网易云音乐" and the only lookup
// available was a substring match against window titles. A running music player
// whose window title is the current track ("晴天 - 网易云音乐") *might* match, but
// a stopped app has no window at all, and an app whose window title is just
// "CloudMusic" never matches the Chinese name. Codex solves this with a
// "verified app catalog item" that maps a human name to a real launch identity.
//
// We build the same thing from three Windows sources, in order of trust:
//   1. App Paths        HKLM/HKCU ...\App Paths\*.exe  -> canonical exe path
//   2. Start-menu .lnk   name -> TargetPath (this is where "网易云音乐" lives)
//   3. Uninstall keys    DisplayName -> DisplayIcon (the localized product name)
//
// Source 2 used to be dead code. It built its paths out of $env:ProgramData and
// $env:AppData, and the host launches every plugin with a curated environment
// (pluginProcessEnv in the desktop main process) that has neither -- so both
// expanded to empty and the shortcut pass contributed nothing from the day it was
// written. The folders are asked for through [Environment]::GetFolderPath instead,
// which resolves them from the shell rather than from the environment and returns
// the same answer with every variable stripped. Source 3 was described in this
// comment but never implemented, which is why no localized name could be matched:
// every name came from an executable filename, so 网易云音乐 could only ever be
// "cloudmusic". Measured after the fix on this machine: 213 entries in ~2.2s
// (74 app-path, 247 shortcuts and 383 uninstall records reduced by path-dedup),
// and 网易云音乐 resolves at score 100 against cloudmusic.exe.
//
// Everything is cached on disk because enumerating Start Menu shortcuts and
// registry hives costs hundreds of milliseconds, and this is consulted on every
// unresolved target.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// Bumped whenever the sources or the entry shape change, so a cache written by an
// older build is discarded instead of being trusted for six hours.
const CACHE_VERSION = 2;

// Where the catalog file lives. The default is the user's app data dir, which is
// correct for a plain process and wrong for a plugin: the host launches every
// plugin as an Electron utilityProcess with a curated environment that does not
// include LOCALAPPDATA (see pluginProcessEnv in the desktop main process). Inside
// a plugin this therefore fell through to os.tmpdir(), a directory the catalog had
// never been written to, so peekCatalog() returned [] for every app -- and every
// lookup that depends on it (launch_app's name resolution, _resolveTarget's
// catalog fallback, list_apps include_installed) quietly answered "no such app".
//
// The plugin owns a writable data dir and already uses it for its temp files, so
// it points the catalog there instead. Same shape as native-cache.js's override:
// a module-level setter, default unchanged.
let cacheDirOverride = null;

function setCacheDir(dir) {
  cacheDirOverride = dir ? path.resolve(dir) : null;
}

function cacheFile() {
  if (cacheDirOverride) return path.join(cacheDirOverride, "app-catalog.json");
  const base = process.env.LOCALAPPDATA || os.tmpdir();
  return path.join(base, "AsterDesk", "app-catalog.json");
}

function normText(value) {
  return String(value == null ? "" : value)
    .toLowerCase()
    .replace(/\.(exe|lnk|appref-ms)$/i, "")
    .replace(/[\s_\-().·、,，]/g, "")
    .trim();
}

// "CloudMusic.exe" -> "cloudmusic"; "D:\网易云音乐\CloudMusic\cloudmusic.exe" ->
// "cloudmusic". The basename is what users and window titles actually mention.
function exeStem(target) {
  if (!target) return "";
  const leaf = String(target).split(/[\\/]/).pop() || "";
  return normText(leaf);
}

function displayStem(target) {
  if (!target) return "";
  const leaf = String(target).split(/[\\/]/).pop() || "";
  return leaf.replace(/\.[^.]+$/, "");
}

function readRegistryInstalled() {
  if (process.platform !== "win32") return [];
  // One PowerShell pass instead of many spawns; this runs at most once per cache
  // period. Output is JSON so no console encoding is involved.
  // Three sources, and the folder locations come from the shell rather than from
  // environment variables. That distinction is the whole fix: the previous script
  // built its Start-menu paths out of $env:ProgramData and $env:AppData, and the
  // plugin host passes only PATH/SystemRoot/windir/TEMP/TMP/TMPDIR/LANG to a child
  // process (apps/desktop/electron/main/plugin-runtime.ts pluginProcessEnv), so both
  // expanded to empty and the .lnk pass silently produced nothing from the day it
  // was written. SHGetKnownFolderPath asks Windows where these folders are on THIS
  // machine, in THIS user's locale, and needs no environment at all -- measured to
  // resolve all four under the exact restricted env, then read 247 shortcuts and 383
  // uninstall records from them.
  //
  // The uninstall keys are the reason a Chinese name now resolves: their DisplayName
  // is the localized product name (网易云音乐), while every name the catalog used to
  // build came from an executable filename and could only ever be "cloudmusic".
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    "$out=@();",
    "# App Paths: exe name -> path.",
    "$roots=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*',",
    "'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*',",
    "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\*');",
    "foreach($r in $roots){",
    "  Get-ItemProperty $r | ForEach-Object {",
    "    $p=$_.'(default)';",
    "    if($p){ $out += [pscustomobject]@{ kind='apppath'; exe=$_.PSChildName; path=$p } }",
    "  }",
    "}",
    "# Start menu shortcuts: the .lnk base name is the name a human clicks.",
    "$sh=New-Object -ComObject WScript.Shell;",
    "$sp=[Environment+SpecialFolder];",
    "$dirs=@(",
    "  (Join-Path ([Environment]::GetFolderPath($sp::CommonStartMenu)) 'Programs'),",
    "  (Join-Path ([Environment]::GetFolderPath($sp::StartMenu)) 'Programs'),",
    "  [Environment]::GetFolderPath($sp::CommonDesktopDirectory),",
    "  [Environment]::GetFolderPath($sp::DesktopDirectory)",
    ") | Where-Object { $_ -and (Test-Path $_) };",
    "foreach($d in $dirs){",
    "  Get-ChildItem -Path $d -Recurse -Filter *.lnk | ForEach-Object {",
    "    try{ $s=$sh.CreateShortcut($_.FullName); if($s.TargetPath){ $out += [pscustomobject]@{ kind='lnk'; name=$_.BaseName; path=$s.TargetPath } } }catch{}",
    "  }",
    "}",
    "# Uninstall records: DisplayName is the localized name, DisplayIcon points at the exe.",
    "$ur=@('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
    "'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*');",
    "foreach($r in $ur){",
    "  Get-ItemProperty $r | ForEach-Object {",
    "    $n=$_.DisplayName; if(-not $n){ return }",
    "    $icon=$_.DisplayIcon; if(-not $icon){ return }",
    "    # DisplayIcon is often 'C:\\path\\app.exe,0' -- keep only a real .exe.",
    "    $p=($icon -split ',')[0].Trim('\"').Trim();",
    "    if($p -match '\\.exe$'){ $out += [pscustomobject]@{ kind='uninstall'; name=$n; path=$p } }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject $out -Compress -Depth 3",
  ].join("\n");

  const result = spawnSync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { encoding: "utf8", timeout: 25_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
  );
  if (result.error || result.status !== 0 || !result.stdout) return [];
  try {
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function buildEntries(raw) {
  // The registry pass can return null, a single object, or an empty blob; none of
  // those is a reason to fail the whole catalog.
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const byPath = new Map();
  const add = (fields) => {
    const target = String(fields.path || "").trim();
    if (!target) return;
    // Only executables can be launched and matched against a process name.
    if (!/\.exe$/i.test(target)) return;
    const key = target.toLowerCase();
    const existing = byPath.get(key);
    const names = new Set(existing ? existing.names : []);
    if (fields.name) names.add(String(fields.name).trim());
    const stem = displayStem(target);
    if (stem) names.add(stem);
    byPath.set(key, {
      path: target,
      exe: (String(target).split(/[\\/]/).pop() || "").toLowerCase(),
      names: [...names].filter(Boolean),
      launch_name: (existing && existing.launch_name) || (fields.name ? String(fields.name).trim() : stem),
    });
  };

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "apppath") add({ path: item.path, name: item.exe });
    else if (item.kind === "lnk") add({ path: item.path, name: item.name });
    // DisplayName is the only source that carries the localized product name for an
    // app without a Start-menu shortcut, and it is what makes 网易云音乐 resolvable
    // rather than only "cloudmusic". The scan has already reduced DisplayIcon to a
    // real .exe, so an entry that reaches here is launchable.
    else if (item.kind === "uninstall") add({ path: item.path, name: item.name });
  }
  return [...byPath.values()];
}

// Read-only view of the catalog: never spawns, never blocks. Action routing sits
// on this path, and a 25s PowerShell rebuild there is exactly the "找不到应用"
// stall this catalog is meant to fix.
function peekCatalog() {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(), "utf8"));
    if (raw && raw.version === CACHE_VERSION && Array.isArray(raw.entries)) return raw.entries;
  } catch {
    // No cache yet: the caller gets an empty catalog and works without it.
  }
  return [];
}

function loadCatalog({ force = false } = {}) {
  const file = cacheFile();
  if (!force) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && raw.version === CACHE_VERSION && Array.isArray(raw.entries)
        && Date.now() - Number(raw.builtAt || 0) < CACHE_TTL_MS) {
        return raw.entries;
      }
    } catch {
      // fall through to a rebuild
    }
  }
  const entries = buildEntries(readRegistryInstalled());
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: CACHE_VERSION, builtAt: Date.now(), entries }));
  } catch {
    // A read-only profile is not fatal: the catalog still works this session.
  }
  return entries;
}

// Match an agent-supplied name against the catalog. Ranking matters more than
// recall: "网易云音乐" must resolve to cloudmusic.exe, not to the uninstaller
// shortcut that shares the same display name.
function matchCatalog(query, entries = []) {
  const needle = normText(query);
  if (!needle) return [];
  const scored = [];
  for (const entry of entries) {
    let best = 0;
    for (const name of entry.names || []) {
      const hay = normText(name);
      if (!hay) continue;
      if (hay === needle) best = Math.max(best, 100);
      else if (hay.startsWith(needle) || needle.startsWith(hay)) best = Math.max(best, 70);
      else if (hay.includes(needle) || needle.includes(hay)) best = Math.max(best, 50);
    }
    const stem = exeStem(entry.path);
    if (stem && (stem === needle || needle.includes(stem))) best = Math.max(best, 90);
    if (/unins|setup|update|crash|helper|report/i.test(entry.exe || "")) best -= 40;
    if (best > 0) scored.push({ ...entry, score: best });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

module.exports = {
  CACHE_VERSION,
  cacheFile,
  setCacheDir,
  normText,
  exeStem,
  displayStem,
  buildEntries,
  loadCatalog,
  peekCatalog,
  matchCatalog,
};
