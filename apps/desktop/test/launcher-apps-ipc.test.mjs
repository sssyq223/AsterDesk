import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerLauncherAppsIpc } = await import("../electron/main/ipc/launcher-apps-ipc.ts");

function fixture() {
  const handlers = new Map();
  const launched = [];
  const frame = {};
  let destroyed = false;
  let window = { isDestroyed: () => destroyed, webContents: { id: 42, mainFrame: frame } };
  const event = { sender: { id: 42 }, senderFrame: frame };
  let list = async () => [{
    id: "app:editor", name: "Editor", executableName: "editor.exe", source: "start-menu",
    launchTarget: "C:/Applications/editor.exe", shortcutPath: "C:/Menu/Editor.lnk",
    launchArgs: ["--profile", "private"], iconPath: "C:/private.ico", iconDataUrl: "data:image/png;base64,AA==",
  }];
  registerLauncherAppsIpc({
    registrar: { handleWithEvent: (channel, handler) => handlers.set(channel, handler) },
    getPluginLauncherWindow: () => window,
    localApps: { list: () => list(), launch: async (id) => launched.push(id) },
  });
  return { handlers, event, launched, setWindow: (value) => { window = value; },
    destroy: () => { destroyed = true; }, setList: (fn) => { list = fn; } };
}

test("launcher catalog exposes display metadata and opens only discovered ids", async () => {
  const f = fixture();
  const result = await f.handlers.get(IPC.invoke.pluginLauncherApps)(f.event);
  assert.deepEqual(result, { apps: [{ id: "app:editor", name: "Editor", executableName: "editor.exe",
    source: "start-menu", iconDataUrl: "data:image/png;base64,AA==" }] });
  assert.deepEqual(await f.handlers.get(IPC.invoke.pluginLauncherOpenApp)(f.event, { appId: "app:editor" }), { ok: true });
  assert.deepEqual(f.launched, ["app:editor"]);
});

test("other windows, child frames, destroyed and missing launchers cannot enumerate or open apps", async () => {
  const f = fixture();
  for (const event of [{ ...f.event, sender: { id: 9 } }, { ...f.event, senderFrame: {} }]) {
    for (const handler of f.handlers.values()) await assert.rejects(handler(event, { appId: "app:editor" }), { errorCode: "PERMISSION_DENIED" });
  }
  f.destroy();
  await assert.rejects(f.handlers.get(IPC.invoke.pluginLauncherApps)(f.event), { errorCode: "PERMISSION_DENIED" });
  f.setWindow(null);
  await assert.rejects(f.handlers.get(IPC.invoke.pluginLauncherOpenApp)(f.event, { appId: "app:editor" }), { errorCode: "PERMISSION_DENIED" });
  assert.deepEqual(f.launched, []);
});

test("renderer requests cannot add executable paths, arguments or alternate payloads", async () => {
  const f = fixture();
  for (const value of [null, [], "app:editor", {}, { appId: 42 }, { appId: "C:/editor.exe" },
    { appId: "app:editor", path: "C:/bad.exe" }, { appId: "app:editor", args: ["--bad"] },
    { appId: `app:${"x".repeat(512)}` }]) {
    await assert.rejects(f.handlers.get(IPC.invoke.pluginLauncherOpenApp)(f.event, value), { errorCode: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(f.launched, []);
});

test("a catalog result cannot leak to a launcher replaced during discovery", async () => {
  const f = fixture();
  let resolve;
  f.setList(() => new Promise((done) => { resolve = done; }));
  const pending = f.handlers.get(IPC.invoke.pluginLauncherApps)(f.event);
  await new Promise(setImmediate);
  f.setWindow(null);
  resolve([]);
  await assert.rejects(pending, { errorCode: "PERMISSION_DENIED" });
});

test("discovery failures remain observable", async () => {
  const f = fixture();
  f.setList(async () => { throw new Error("fixture discovery failure"); });
  await assert.rejects(f.handlers.get(IPC.invoke.pluginLauncherApps)(f.event), /fixture discovery failure/);
});

test("untrusted application labels and icons stay within display budgets", async () => {
  const f = fixture();
  f.setList(async () => [{ id: "app:large", source: "desktop-entry", name: "x".repeat(500),
    executableName: "y".repeat(500), iconDataUrl: "data:image/svg+xml,<svg onload='bad()'/>" }]);
  const { apps } = await f.handlers.get(IPC.invoke.pluginLauncherApps)(f.event);
  assert.equal(apps[0].name.length, 200);
  assert.equal(apps[0].executableName.length, 200);
  assert.equal(apps[0].iconDataUrl, undefined);
});
