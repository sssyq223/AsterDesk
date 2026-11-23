import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import ts from "typescript";
import * as topmost from "../electron/main/window-topmost.ts";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const shared = await import("../../../packages/shared/src/index.ts");
const geometry = await import("../electron/main/work-panel-window.ts");

const { outputText } = ts.transpileModule(readFileSync(new URL(
  "../electron/main/ipc/window-ipc.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const module = { exports: {} };
new Function("require", "exports", "module", outputText)((id) => {
  const imports = { electron: {}, "@asterdesk/shared": shared,
    "@asterdesk/plugin-sdk": {}, "../work-panel-window": geometry,
    "../window-topmost": topmost };
  assert.ok(Object.hasOwn(imports, id), id);
  return imports[id];
}, module.exports, module);

test("configured pin shortcut has no default conflicts and can be rebound or disabled", () => {
  const shortcut = shared.KEYBOARD_SHORTCUTS.find((item) => item.id === "toggleAlwaysOnTop");
  assert.equal(shortcut.defaultBinding, "Mod+Alt+T");
  for (const platform of ["win32", "linux", "darwin"]) {
    const binding = shared.resolveKeybinding(shortcut, undefined, platform);
    assert.equal(shared.KEYBOARD_SHORTCUTS.filter((item) =>
      shared.resolveKeybinding(item, undefined, platform) === binding).length, 1);
    assert.equal(shared.resolveKeybinding(shortcut, { toggleAlwaysOnTop: "Mod+Alt+P" }, platform), "Mod+Alt+P");
    assert.equal(shared.resolveKeybinding(shortcut, { toggleAlwaysOnTop: null }, platform), null);
  }
});

test("window IPC toggles native pin state twice without changing focus or visibility", async () => {
  let pinned = false;
  let destroyed = false;
  const window = { isDestroyed: () => destroyed, isMaximized: () => false,
    isAlwaysOnTop: () => pinned, setAlwaysOnTop: (value) => { pinned = value; } };
  const handlers = new Map();
  module.exports.registerWindowIpc({
    registrar: {
      handle: (name, handler) => handlers.set(name, handler),
      handleWithEvent: (name, handler) => handlers.set(name, handler),
    },
    getMainWindow: () => window,
  });
  const control = handlers.get(shared.IPC.invoke.windowControl);
  assert.equal((await control({ action: "getState" })).alwaysOnTop, false);
  assert.equal((await control({ action: "toggleAlwaysOnTop" })).alwaysOnTop, true);
  assert.equal(topmost.isMainWindowPinned(window), true);
  // macOS recovery restores the user's choice rather than clearing it.
  window.setAlwaysOnTop(topmost.isMainWindowPinned(window));
  assert.equal(pinned, true);
  assert.equal((await control({ action: "toggleAlwaysOnTop" })).alwaysOnTop, false);
  assert.equal(topmost.isMainWindowPinned(window), false);
  // A temporary recovery pin is removable with the same key.
  pinned = true;
  assert.equal((await control({ action: "toggleAlwaysOnTop" })).alwaysOnTop, false);
  await assert.rejects(control({ action: "unknown" }), /unsupported/);
  destroyed = true;
  await assert.rejects(control({ action: "toggleAlwaysOnTop" }), /unavailable/);
  assert.equal(topmost.isMainWindowPinned({}), false, "new windows start unpinned");
});
