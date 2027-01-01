import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const id = "theme.api-fixture";
async function fixture(t, permissions = ["ui.theme"], services = {}) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "theme-api-"));
  const runtime = new PluginRuntime({ hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return { postMessage: m => child.connected && child.send(m), onMessage: h => child.on("message", h), onExit: h => child.on("exit", h), kill: () => child.kill() };
    }, ...services });
  t.after(async () => { await runtime.disposeAll(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id, name: id, version: "1.0.0", main: "main.cjs", permissions }));
  writeFileSync(join(dir, "main.cjs"), `exports.onLoad=async()=>{}; exports.onPanelInvoke=async(channel,payload)=>{ if(channel==='fixture.preview')return pi.themes.preview(payload); if(channel==='fixture.trial')return pi.themes.trial(payload); return { intercepted: true }; };`);
  await runtime.loadFromPath(dir, permissions);
  return { runtime, dir, invoke: (c,p) => runtime.invokePanelBridge(id,c,p), reload: () => runtime.loadFromPath(dir,permissions) };
}
test("theme APIs enforce permission before services, including child routes", async t => {
  const { invoke } = await fixture(t, [], { previewTheme: () => assert.fail("unauthorized preview"), trialTheme: () => assert.fail("unauthorized trial") });
  for (const channel of ["themes.preview", "fixture.preview"]) await assert.rejects(invoke(channel, { action: "capabilities" }), { code: "PERMISSION_DENIED" });
  for (const channel of ["themes.trial", "fixture.trial"]) await assert.rejects(invoke(channel, { themeId: "test" }), { code: "PERMISSION_DENIED" });
});
test("real panel and child wiring sanitize fixtures and restrict trials to local owned IDs", async t => {
  const requests = [];
  const { runtime, invoke } = await fixture(t, ["ui.theme"], {
    previewTheme: async (owner, input) => { requests.push({ owner, input }); return { ok: true, css: input.css }; },
    trialTheme: async theme => ({ confirmed: theme === `plugin:${id}:sample` }),
  });
  await invoke("themes.upsert", { id: "sample", label: "Sample", css: ":root{--ds-bg-primary:#123456}", base: "dark" });
  const input = { action: "validate", css: ":root{--ds-bg-primary:#123456}" };
  assert.deepEqual(await invoke("themes.preview", input), await invoke("fixture.preview", input));
  assert.equal(requests[0].owner, id);
  assert.deepEqual(await invoke("themes.trial", { themeId: "sample" }), { confirmed: true });
  assert.deepEqual(await invoke("fixture.trial", "sample"), { confirmed: true });
  await assert.rejects(invoke("themes.trial", { themeId: `plugin:${id}:sample` }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(invoke("themes.trial", { themeId: "missing" }), { code: "NOT_FOUND" });
  await assert.rejects(invoke("themes.preview", { action: "render", css: "@import 'https://example.invalid/x';" }), { code: "INVALID_ARGUMENT" });
  await runtime.unload(id);
  await assert.rejects(invoke("themes.preview", input), { code: "NOT_FOUND" });
});
test("preview pixels cannot use runtime registered arbitrary external images", async t => {
  const { dir, invoke } = await fixture(t, ["ui.theme"], { previewTheme: async (_owner, input, assets) => ({ css: input.css, assets }) });
  const outside = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "private-picked-image-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const picked = join(outside, "picked.png"); writeFileSync(picked, Buffer.from([137,80,78,71]));
  const css = path => `:root{--ds-bg-sidebar-image:url("${path.replaceAll("\\", "/")}")}`;
  await invoke("themes.upsert", { id: "picked", css: css(picked), base: "dark", label: "Picked" });
  await assert.rejects(invoke("themes.preview", { action: "render", css: css(picked) }), { code: "INVALID_ARGUMENT" });
  mkdirSync(join(dir, "assets")); const own = join(dir, "assets", "own.png"); writeFileSync(own, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=", "base64"));
  const preview = await invoke("themes.preview", { action: "validate", css: css(own) });
  assert.match(preview.css, /data:image\/png;base64,/);
  const spoof = join(dir,"assets","spoof.png"); writeFileSync(spoof,"<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
  await assert.rejects(invoke("themes.preview",{action:"validate",css:css(spoof)}),{code:"INVALID_ARGUMENT"});
  const large=join(dir,"assets","large.png"),bytes=Buffer.alloc(1024*1024); Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes); writeFileSync(large,bytes);
  await assert.rejects(invoke("themes.preview",{action:"validate",css:css(large).repeat(32)}),{code:"INVALID_ARGUMENT"});
});
test("unload rejects late preview results and releases owner resources", async t => {
  let resolve; let entered; const started = new Promise(r => entered = r); const released = [];
  const { runtime, invoke } = await fixture(t, ["ui.theme"], { previewTheme: () => { entered(); return new Promise(r => resolve = r); }, releaseThemePreview: owner => released.push(owner) });
  const pending = invoke("themes.preview", { action: "render" });
  const rejection = assert.rejects(pending, { code: "PLUGIN_UNLOADED" });
  await started; await runtime.unload(id); resolve({ image: "private-old-result" }); await rejection;
  assert.ok(released.includes(id));
});

test("package GIF snapshots are preview-only and outside-root GIFs stay rejected", async t => {
  const { dir, invoke } = await fixture(t, ["ui.theme"], { previewTheme: async (_owner, input, assets) => ({ css: input.css, assets }) });
  const outside = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "theme-gif-outside-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  writeFileSync(join(dir, "sample.gif"), bytes); writeFileSync(join(outside, "private.gif"), bytes);
  const css = target => `:root{--image:url("${target.replaceAll("\\", "/")}")}`;
  const preview = await invoke("themes.preview", { action: "validate", css: css("./sample.gif") });
  assert.deepEqual(preview.assets, [`data:image/gif;base64,${bytes.toString("base64")}`]);
  await assert.rejects(invoke("themes.preview", { action: "validate", css: css(join(outside, "private.gif")) }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(invoke("themes.preview", { action: "validate", css: css("../private.gif") }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(invoke("themes.upsert", { id: "gif", label: "GIF", base: "dark", css: css("sample.gif") }), { code: "INVALID_ARGUMENT" });
});
