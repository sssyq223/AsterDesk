"use strict";
// Real runtime routing; only native processes and driver RPC are simulated.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const runtimePath = path.join(__dirname, "..", "runtime.js");
const packagedPath = "shell:appsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App";

function fixture({ foreground = true, nativeCode, afterActivation, windows = [] } = {}) {
  const calls = { driver: [], native: [], refocus: 0 };
  const sandbox = {
    module: { exports: {} }, Buffer, console, setTimeout, clearTimeout, setInterval, clearInterval,
    process: { platform: "win32", env: {} }, __dirname: path.dirname(runtimePath),
    require(name) {
      if (name === "./powershell") return { resolvePowerShell: () => "powershell.exe" };
      if (name === "./overlay") return { ControlBanner: class {} };
      if (name === "./window-capture") return { ...require("../window-capture"), captureWindow: async () => ({ ok: false, error: "fixture" }) };
      if (name === "node:child_process") return {
        spawn() { throw new Error("Live processes forbidden"); },
        spawnSync(exe, args) {
          if (args.some(arg => String(arg).endsWith("windows-uia-focus.ps1"))) {
            calls.refocus++; return { status: 0 };
          }
          if (args.some(arg => String(arg).endsWith("windows-focus-state.ps1"))) {
            return { status: 0, stdout: JSON.stringify({ ok: true, target_foreground: foreground }) };
          }
          assert.ok(args.some(arg => String(arg).endsWith("windows-send-key.ps1")));
          calls.native.push(args);
          const expected = 2 * (1 + ["-Shift", "-Control", "-Alt"].filter(flag => args.includes(flag)).length);
          return { status: nativeCode ? 1 : 0, stdout: JSON.stringify({ ok: !nativeCode,
            code: nativeCode || "transport_sent", sent: nativeCode ? 0 : expected, expected,
            foreground_hwnd: 100, focus_hwnd: 101, target_hwnd: 100, target_pid: 42, last_error: 0 }) };
        },
      };
      return require(name.startsWith("./") ? path.join(path.dirname(runtimePath), name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(runtimePath, "utf8"), sandbox, { filename: runtimePath });
  const runtime = new sandbox.module.exports.ComputerUseRuntime();
  runtime.ensureRunning = async () => {};
  runtime.beginControl = runtime.endControl = () => {};
  runtime._catalog = () => [];
  runtime._mergeInstalledCatalog = apps => apps;
  runtime._childEnv = () => ({});
  const target = { pid: 42, window_id: 100, app_name: "notepad.exe", snapshot_id: "s00000001",
    snapshot_actionable: true, tree_actionable: true, elements: [] };
  runtime.targets.set("notepad", target);
  runtime._rpcUnlocked = async (method, params) => {
    assert.equal(method, "tools/call");
    calls.driver.push({ name: params.name, args: params.arguments });
    if (params.name === "list_windows") return { structuredContent: { windows } };
    if (params.name === "list_apps") return { structuredContent: { apps: [
      { name: "Windows 记事本", launch_path: packagedPath, running: false, pid: 0 },
    ] } };
    if (params.name === "launch_app") return { structuredContent: { pid: 42,
      windows: [{ pid: 42, window_id: 100, app_name: "Notepad.exe" }] } };
    if (params.name === "bring_to_front") { if (afterActivation) afterActivation(runtime); return {}; }
    if (params.name === "get_window_state") return { structuredContent: { ...target } };
    return { structuredContent: { effect: "unverifiable" } };
  };
  return { runtime, calls, target,
    call: (name, args = {}, options = {}) => runtime.callTool(name, { app: "notepad", ...args }, options) };
}

test("discovered packaged name launches its exact AUMID and binds the returned window", async () => {
  const f = fixture();
  await f.call("list_apps", { include_installed: true, query: "notepad" });
  await f.call("launch_app", { name: "Windows 记事本" });
  const launch = f.calls.driver.find(c => c.name === "launch_app");
  assert.equal(launch.args.aumid, "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App");
  const resolved = await f.runtime._resolveTarget("Windows 记事本");
  assert.equal(resolved.window_id, 100);
  assert.equal(resolved.pid, 42);
});

test("explicit packaged launch_path uses activation identity rather than ShellExecute", async () => {
  const f = fixture();
  await f.call("launch_app", { launch_path: packagedPath });
  assert.equal(f.calls.driver[0].args.aumid, "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App");
});

test("localized launch alias lists the live editor and its owned dialog", async () => {
  const windows = [
    { pid: 42, window_id: 100, app_name: "Notepad.exe" },
    { pid: 42, window_id: 101, app_name: "Notepad.exe", title: "Save As" },
    { pid: 73, window_id: 200, app_name: "Other.exe" },
  ];
  const f = fixture({ windows });
  await f.call("list_apps", { include_installed: true });
  await f.call("launch_app", { name: "Windows 记事本" });
  const result = await f.call("list_windows", { app: "Windows 记事本" });
  assert.deepEqual(Array.from(result.structuredContent.windows, w => w.window_id), [100, 101]);
  windows.splice(0, 2, { pid: 42, window_id: 100, app_name: "Other.exe" });
  assert.equal((await f.call("list_windows", { app: "Windows 记事本" })).structuredContent.windows.length, 0,
    "a reused PID/HWND with a different executable must not inherit the alias");
});

test("window discovery and target resolution share catalog aliases without scanning", async () => {
  const f = fixture({ windows: [{ pid: 73, window_id: 200, app_name: "cloudmusic.exe" }] });
  f.runtime._catalog = ({ build } = {}) => {
    assert.notEqual(build, true);
    return [{ path: "C:\\Music\\cloudmusic.exe", exe: "cloudmusic.exe", names: ["网易云音乐"] }];
  };
  const listed = await f.call("list_windows", { app: "网易云音乐" });
  assert.equal(listed.structuredContent.windows[0]?.window_id, 200);
  assert.equal((await f.runtime._resolveTarget("网易云音乐")).window_id, 200);
  f.runtime.settings = { allowlist: "notepad" };
  assert.equal((await f.call("list_windows", { app: "网易云音乐" })).structuredContent.windows.length, 0);
});

test("an explicit desktop path wins over a discovered name and keeps its launch form", async () => {
  const f = fixture();
  await f.call("list_apps", { include_installed: true });
  await f.call("launch_app", { name: "Windows 记事本", path: "C:\\Apps\\editor.exe" });
  const args = f.calls.driver.find(c => c.name === "launch_app").args;
  assert.equal(args.path, "C:\\Apps\\editor.exe");
  assert.equal(args.aumid, undefined);
});

test("duplicate discovered labels do not select an arbitrary launch path", () => {
  const f = fixture();
  f.runtime._listedLaunchApps = [
    { name: "Editor", path: "C:\\A\\editor.exe" }, { name: "Editor", path: "C:\\B\\editor.exe" },
  ];
  assert.equal(f.runtime.resolveLaunchTarget("Editor"), null);
});

test("discovered launch identities are rechecked against current policy", () => {
  const f = fixture();
  f.runtime._listedLaunchApps = [{ name: "Editor", path: "C:\\Apps\\editor.exe" }];
  f.runtime.settings = { allowlist: "Calculator" };
  assert.equal(f.runtime.resolveLaunchTarget("Editor"), null);
});

for (const key of ["Ctrl+s", "Ctrl+a", "Ctrl+End", "Shift+Home", "BackSpace"]) {
  test(`${key} on an already foreground editor uses one native batch without refocusing`, async () => {
    const f = fixture();
    const result = await f.call("press_key", { key });
    assert.equal(f.calls.native.length, 1);
    assert.equal(f.calls.refocus, 0);
    assert.equal(f.calls.driver.filter(c => ["hotkey", "press_key"].includes(c.name)).length, 0);
    assert.equal(result.structuredContent.path, "win32-hwnd");
  });
}

test("explicit foreground Ctrl+End does not delegate to the driver's XAML accelerator route", async () => {
  const f = fixture();
  await f.call("press_key", { key: "Control_L+End", delivery_mode: "foreground" });
  assert.equal(f.calls.native.length, 1);
  assert.equal(f.calls.driver.filter(c => c.name === "hotkey").length, 0);
});

test("explicit background hotkey retains background delivery", async () => {
  const f = fixture();
  await f.call("press_key", { key: "Ctrl+s", delivery_mode: "background" });
  assert.equal(f.calls.native.length, 0);
  assert.equal(f.calls.driver.find(c => c.name === "hotkey").args.delivery_mode, "background");
});

test("native failure is not replayed through another transport", async () => {
  const f = fixture({ nativeCode: "focus_mismatch" });
  const result = await f.call("press_key", { key: "Ctrl+s" });
  assert.equal(result.structuredContent.code, "focus_mismatch");
  assert.equal(f.calls.native.length, 1);
  assert.equal(f.calls.driver.filter(c => c.name === "hotkey").length, 0);
});

test("background/unknown foreground does not opt into native editing", async () => {
  const f = fixture({ foreground: false });
  await f.call("press_key", { key: "Ctrl+s" });
  assert.equal(f.calls.native.length, 0);
  assert.equal(f.calls.driver.find(c => c.name === "hotkey").args.delivery_mode, "background");
});

test("stop during explicit activation prevents native key delivery", async () => {
  const f = fixture({ foreground: false, afterActivation: runtime => { runtime.stoppedByUser = true; } });
  const result = await f.call("press_key", { key: "Ctrl+End", delivery_mode: "foreground" });
  assert.equal(f.calls.native.length, 0);
  assert.equal(f.calls.driver.filter(c => c.name === "hotkey").length, 0);
  assert.equal(result.isError, true);
});

test("an explicit element key target is not silently replaced with current focus", async () => {
  const f = fixture();
  f.target.elements = [{ element_index: 1, element_token: "s00000001:1", role: "Button", name: "Action", enabled: true, visible: true }];
  await f.call("press_key", { key: "Ctrl+s", element_index: 1 });
  assert.equal(f.calls.native.length, 0);
  assert.equal(f.calls.driver.find(c => c.name === "hotkey").args.element_token, "s00000001:1");
});

test("editing workflow discovers, launches, saves, selects the last line and closes through public tools", async () => {
  const f = fixture();
  await f.call("list_apps", { include_installed: true });
  await f.call("launch_app", { name: "Windows 记事本" });
  await f.call("get_app_state", { app: "Windows 记事本", include_screenshot: false });
  for (const key of ["Ctrl+s", "Ctrl+a", "Ctrl+End", "Shift+Home", "Ctrl+s", "Ctrl+w"]) {
    const result = await f.call("press_key", { app: "Windows 记事本", key }, { observe: key !== "Ctrl+w" });
    assert.equal(result.structuredContent.path, "win32-hwnd");
  }
  assert.deepEqual(f.calls.native.map(args => args[args.indexOf("-Key") + 1]), ["s", "a", "end", "home", "s", "w"]);
  assert.equal(f.calls.refocus, 0);
  assert.equal(f.calls.driver.filter(c => c.name === "hotkey").length, 0);
});

for (const [app, role, actions, count, button, expected] of [
  ["explorer.exe", "ListItem", ["invoke", "select"], 2, "left", 1],
  ["notepad.exe", "Document", ["invoke"], 2, "left", 2],
  ["explorer.exe", "Edit", ["invoke"], 2, "left", 2],
  ["explorer.exe", "ListItem", ["select"], 2, "left", 2],
  ["explorer.exe", "ListItem", ["invoke"], 3, "left", 3],
  ["explorer.exe", "ListItem", ["invoke"], 2, "right", 2],
]) {
  test(`double-click routing preserves ${app}/${role}/${actions}/${count}/${button} semantics`, async () => {
    const f = fixture();
    f.target.app_name = app;
    f.target.elements = [{ element_index: 1, element_token: "s00000001:1", role,
      name: "test.txt", actions, enabled: true, visible: true }];
    await f.call("click", { element_index: 1, click_count: count, mouse_button: button });
    const click = f.calls.driver.find(c => c.name === "click");
    assert.equal(click.args.count, expected);
    assert.equal(click.args.element_token, "s00000001:1");
    assert.equal(f.calls.driver.filter(c => c.name === "click").length, 1);
  });
}
