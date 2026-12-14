import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

function fixture(t, { custom = true, granted = ["ui.panel", "ui.view"] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "plugin-custom-settings-"));
  const windows = [], closed = [];
  const runtime = new PluginRuntime({
    hostEntry: join(here, "../electron/main/plugin-host-process.mjs"),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: message => { if (child.connected) child.send(message); },
        onMessage: callback => child.on("message", callback),
        onExit: callback => child.on("exit", code => callback(code ?? 0)),
        kill: () => child.kill(),
      };
    },
    getLocale: () => "zh-CN",
    openPanel: async request => { windows.push(request); },
    closePanel: async (id, surface) => { closed.push({ id, surface }); },
  });
  const manifest = {
    schemaVersion: 1, id: "fixture.settings", name: "Fixture", version: "0.1.0", main: "main.js",
    permissions: ["ui.panel", "ui.view"],
    ui: { panel: "chat.html", shape: "widget", width: 320, height: 460, ...(custom ? { settingsView: "settings" } : {}) },
    net: { domains: ["example.com"] },
    contributes: {
      settings: [{ key: "persona", title: "Persona", type: "string", default: "Whale" }],
      views: [{ id: "settings", title: { en: "Companion settings", "zh-CN": "陪伴设置" }, entry: "settings.html" }],
    },
  };
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(directory, "main.js"), `module.exports = { onPanelInvoke: async channel => {
    if (channel === 'fixture.open') return pi.ui.openSettings();
    if (channel === 'fixture.chat') return pi.ui.openPanel();
    if (channel === 'fixture.startup') return pi.ui.openPanel({focus:false});
    if (channel === 'fixture.close') return pi.ui.closePanel();
  } };`);
  for (const name of ["chat.html", "settings.html"]) writeFileSync(join(directory, name), "<!doctype html><p>fixture</p>");
  t.after(async () => { await runtime.unload(manifest.id); rmSync(directory, { recursive: true, force: true }); });
  return { runtime, directory, manifest, windows, closed, load: () => runtime.loadFromPath(directory, granted) };
}

test("a passive widget request does not change subsequent manual opens", async t => {
  const f = fixture(t); await f.load();
  await f.runtime.invokePanelBridge(f.manifest.id, "fixture.startup");
  await f.runtime.invokePanelBridge(f.manifest.id, "fixture.chat");
  assert.equal(f.windows[0].focus, false);
  assert.notEqual(f.windows[1].focus, false);
});

test("custom Settings opens the declared isolated page independently of chat and closes on unload", async t => {
  const f = fixture(t); await f.load();
  await f.runtime.invokePanelBridge(f.manifest.id, "fixture.chat");
  assert.equal(f.windows[0].shape, "widget");
  assert.deepEqual(await f.runtime.openSettings(f.manifest.id), { opened: true });
  const settings = f.windows[1];
  assert.equal(settings.surface, "settings");
  assert.equal(settings.shape, "panel");
  assert.equal(settings.htmlPath, join(f.directory, "settings.html"));
  assert.equal(settings.title, "陪伴设置");
  assert.deepEqual(settings.netDomains, ["example.com"]);
  assert.equal(settings.resizable, true);
  assert.equal(settings.alwaysOnTop, undefined);
  assert.deepEqual(await f.runtime.invokePanelBridge(f.manifest.id, "fixture.open"), { opened: true });
  assert.deepEqual(await f.runtime.invokePanelBridge(f.manifest.id, "ui.openSettings"), { opened: true });
  await f.runtime.invokePanelBridge(f.manifest.id, "fixture.close");
  assert.deepEqual(f.closed.at(-1), { id: f.manifest.id, surface: "panel" });
  await f.runtime.unload(f.manifest.id);
  assert.deepEqual(f.closed.at(-1), { id: f.manifest.id, surface: undefined });
  await assert.rejects(f.runtime.openSettings(f.manifest.id), { code: "NOT_FOUND" });
});

test("ordinary plugins keep generated fields and have no custom settings window", async t => {
  const f = fixture(t, { custom: false }); await f.load();
  assert.deepEqual(await f.runtime.openSettings(f.manifest.id), { opened: false });
  assert.equal(f.windows.length, 0);
  await f.runtime.setPluginSettings(f.manifest.id, { persona: "New whale" });
  assert.equal((await f.runtime.getPluginSettings(f.manifest.id))[0].value, "New whale");
});

test("custom settings re-check granted view permission and missing/escaped entries", async t => {
  const f = fixture(t); await f.load();
  const loaded = f.runtime.getLoaded(f.manifest.id);
  loaded.permissions.delete("ui.view");
  await assert.rejects(f.runtime.openSettings(f.manifest.id), { code: "PERMISSION_DENIED" });
  loaded.permissions.add("ui.view");
  loaded.manifest.contributes.views[0].entry = "../outside.html";
  await assert.rejects(f.runtime.openSettings(f.manifest.id), { code: "NOT_FOUND" });
  loaded.manifest.contributes.views[0].entry = "missing.html";
  await assert.rejects(f.runtime.openSettings(f.manifest.id), { code: "NOT_FOUND" });
  loaded.manifest.ui.settingsView = "missing-view";
  await assert.rejects(f.runtime.openSettings(f.manifest.id), { code: "NOT_FOUND" });
  assert.equal(f.windows.length, 0);
});

test("custom settings reject a symlinked directory resolving outside the plugin", async t => {
  const f = fixture(t); await f.load();
  const outside = mkdtempSync(join(tmpdir(), "settings-outside-"));
  writeFileSync(join(outside, "page.html"), "outside");
  const link = join(f.directory, "linked");
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  try {
    f.runtime.getLoaded(f.manifest.id).manifest.contributes.views[0].entry = "linked/page.html";
    await assert.rejects(f.runtime.openSettings(f.manifest.id), { code: "PERMISSION_DENIED" });
    assert.equal(f.windows.length, 0);
  } finally {
    unlinkSync(link);
    rmSync(outside, { recursive: true, force: true });
  }
});
