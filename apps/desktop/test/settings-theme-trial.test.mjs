import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { IPC } from "@asterdesk/shared";
// Network/Chromium are external boundaries; no proxy operation is part of this flow.
register(`data:text/javascript,${encodeURIComponent(`export function resolve(s,c,n){if(s==="electron")return {url:"data:text/javascript,export const app={},net={},session={};",shortCircuit:true};return n(s,c);}`)}`);
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerSettingsIpc } = await import("../electron/main/ipc/settings-ipc.ts");
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(withThemePreferenceChange) {
  const handlers = new Map();
  const writes = [];
  const host = { call: async (method, value) => { if (method === "settings.set") writes.push(value); return {}; } };
  const state = { host };
  registerSettingsIpc({ registrar: { handle: (channel, fn) => handlers.set(channel, fn) },
    getHost: () => state.host, getSidecar: () => null, dataDir: "unused", userDataDir: "unused",
    normalizeSettings: value => value, validateSettingsWrite: value => value,
    testNetworkProxy: async () => {}, applyNetworkProxyFromAppSettings: async () => {},
    currentNetworkProxy: () => ({}), applyApplicationMenuSettings() {}, applyDeveloperMode() {},
    resolveEffectiveCommandShell: async () => [], withThemePreferenceChange });
  return { write: value => handlers.get(IPC.invoke.settingsSet)(value), writes, state };
}

test("Settings theme selection settles an active trial before admitting the user write", async () => {
  const gate = deferred(); let settled = false;
  const f = fixture(async write => { settled = true; await gate.promise; return write(); });
  const pending = f.write({ theme: "light" });
  await Promise.resolve(); assert.equal(settled, true); assert.deepEqual(f.writes, []);
  gate.resolve(); await pending; assert.deepEqual(f.writes, [{ theme: "light" }]);
});

test("non-theme Settings writes do not interrupt a trial", async () => {
  const f = fixture(async () => { assert.fail("unrelated setting cancelled trial"); });
  await f.write({ language: "en" }); assert.deepEqual(f.writes, [{ language: "en" }]);
});

test("Settings does not write across a Host replacement while a trial settles", async () => {
  const gate = deferred(); const f = fixture(async write => { await gate.promise; return write(); });
  const pending = f.write({ theme: "system" });
  f.state.host = { call: async () => assert.fail("replacement Host write") };
  gate.resolve(); await assert.rejects(pending, /host changed/i); assert.deepEqual(f.writes, []);
});
