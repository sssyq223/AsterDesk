"use strict";
// Does this application speak CDP, and how do we turn it on?
//
// The protocol channel is not something built for one app. Any application whose UI
// is rendered by Chromium answers CDP, and Chromium embeds itself in a small number
// of recognisable ways:
//
//   cef       - the app ships libcef.dll next to its exe (网易云音乐, Spotify,
//               Steam client, Battle.net, many Chinese desktops apps)
//   electron  - the app ships resources/app.asar (VS Code, Slack, Discord, Obsidian,
//               Notion, ChatGPT's own desktop client)
//   webview2  - the app hosts msedgewebview2.exe (newer Office add-ins, Teams,
//               many .NET apps)
//   chromebased - Chrome, Edge, Brave and friends directly
//
// Everything else (native Win32, Qt, Unity, Java, Flutter) has no CDP at all and
// must stay on the semantic and pixel routes. Knowing which is which up front is
// what keeps the routing honest: we never pay a timeout to discover that an app was
// never going to answer.

const fs = require("node:fs");
const path = require("node:path");

const MARKERS = [
  // Checked most specific first: a CEF app also ships chrome_elf.dll.
  { engine: "cef", files: ["libcef.dll"], arg: "--remote-debugging-port" },
  { engine: "electron", files: [path.join("resources", "app.asar"), path.join("resources", "app")], arg: "--remote-debugging-port" },
  { engine: "webview2", files: ["msedgewebview2.exe"], arg: "--remote-debugging-port", env: "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" },
  // Chrome and Edge each brand their own ELF helper; both are Chromium.
  { engine: "chromebased", files: ["chrome_elf.dll", "msedge_elf.dll"], arg: "--remote-debugging-port" },
];

function exists(target) {
  try { return fs.existsSync(target); } catch { return false; }
}

// Where an install actually keeps its binaries.
//
// Chrome and Edge put a small launcher in Application\ and the real modules in a
// version subdirectory, so checking only the executable's own folder reports "not
// Chromium" for the two most common Chromium apps on the machine.
function moduleDirs(exeDir) {
  const dirs = [exeDir];
  try {
    const versions = fs.readdirSync(exeDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+\./.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(0, 3);
    for (const version of versions) dirs.push(path.join(exeDir, version));
  } catch { /* an unreadable install is simply not classified */ }
  return dirs;
  return dirs;
}

// Classify an installed application from its executable path.
//
// Pure filesystem inspection on purpose: it is cheap, it works before the app is
// running, and it cannot be fooled by a window title.
function classify(exePath) {
  const exe = String(exePath || "").trim();
  if (!exe) return { chromium: false, engine: null, reason: "no_exe_path" };
  const dir = path.dirname(exe);
  if (!exists(dir)) return { chromium: false, engine: null, reason: "exe_missing" };

  const dirs = moduleDirs(dir);
  for (const marker of MARKERS) {
    let hit = null;
    let where = null;
    for (const candidate of dirs) {
      hit = marker.files.find((file) => exists(path.join(candidate, file)));
      if (hit) { where = candidate; break; }
    }
    if (!hit) continue;
    return {
      chromium: true,
      engine: marker.engine,
      marker: hit,
      markerDir: where,
      // How to ask this kind of host to open a debug port.
      arg: marker.arg,
      env: marker.env || null,
      launchHint: marker.env
        ? `${marker.env}=--remote-debugging-port=<port>`
        : `${exe} ${marker.arg}=<port>`,
    };
  }
  return { chromium: false, engine: null, reason: "no_chromium_marker" };
}

// The argument to append to a relaunch, in the form the host understands.
function debugArgs(exePath, port) {
  const info = classify(exePath);
  if (!info.chromium) return { ok: false, code: "not_chromium", info };
  return { ok: true, engine: info.engine, env: info.env, arg: `${info.arg}=${port}` };
}

// Which apps may be restarted to enable the channel.
//
// A debug port only exists if the app is launched with the argument, and an app that
// is already running must therefore be restarted. That is cheap for a music player
// and destructive for an editor holding unsaved buffers or a browser holding typed
// form state, so the decision is made per app rather than globally.
//
// `caution: "unsaved_state"` means: tell the user and let them decide. Everything
// else may be restarted without asking, because nothing is lost.
const CAUTION_ENGINES = new Set(["electron", "chromebased", "webview2"]);
const CAUTION_NAMES = /code|devenv|studio|idea|webstorm|pycharm|goland|rider|clion|\bword\b|winword|excel|powerpnt|notepad\+\+|sublime|atom|brackets/i;

function restartPolicy(exePath) {
  const info = classify(exePath);
  if (!info.chromium) return { action: "not_applicable", info };
  if (!info.chromium) return { action: "not_applicable", info };
  // Engine alone is not enough: a music player and VS Code are both Electron, and
  // only one of them has unsaved work.
  const stem = path.basename(exePath, path.extname(exePath));
  if (CAUTION_NAMES.test(stem)) return { action: "ask", reason: "unsaved_state", info };
  if (CAUTION_ENGINES.has(info.engine)) return { action: "ask", reason: "unsaved_state", info };
  return { action: "restart", reason: "nothing_to_lose", info };
}

module.exports = { classify, debugArgs, restartPolicy, MARKERS };
