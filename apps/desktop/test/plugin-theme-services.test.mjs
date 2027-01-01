import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { setImmediate as immediate } from "node:timers/promises";
import { IPC } from "@asterdesk/shared";
import { windows, controls, navigate, reset } from "./helpers/theme-electron-fixture.mjs";
register(new URL("./helpers/theme-electron-hooks.mjs", import.meta.url));
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { wirePluginThemeRuntimeServices } = await import("../electron/main/plugin-theme-services.ts");
const { previewTheme, releaseThemePreview } = await import("../electron/main/plugin-theme-preview.ts");
const { createThemeTrial } = await import("../electron/main/plugin-theme-trial.ts");
const { registerSettingsIpc } = await import("../electron/main/ipc/settings-ipc.ts");
const owner = "theme.service-fixture";
const theme = `plugin:${owner}:sample`;
function deferred() { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; }
const keep = win => navigate(win, "https://theme-trial.invalid/keep");
async function fixture(t) {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "theme-service-"));
  const runtime = new PluginRuntime({ hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess({ entry }) { const child = fork(entry, [], { execArgv: [], stdio: ["ignore","ignore","inherit","ipc"] });
      return { postMessage: m => child.connected && child.send(m), onMessage: h => child.on("message", m => { h(m); if (m.t === "res") state.onChildReply?.(m); }), onExit: h => child.on("exit", h), kill: () => child.kill() }; },
  });
  const state = { committed: "dark", shown: "dark", writes: [], events: [], writeGate: undefined, failWrite: false, onShow: undefined };
  const host = { async call(method, input) {
    if (method === "settings.get") return { theme: state.committed };
    assert.equal(method, "settings.set"); state.writes.push(input.theme);
    if (state.writeGate) await state.writeGate.promise;
    if (state.failWrite) throw new Error("Host write failed");
    state.committed = input.theme;
  } };
  const coordinator = wirePluginThemeRuntimeServices({ plugins: runtime, getHost: () => host,
    sendToRenderer: (channel, payload) => state.events.push({ channel, payload }),
    applyAppThemePreference: value => { state.shown = value; state.onShow?.(value); }, broadcastAppearance() {}, getLocale: () => "zh-CN" });
  t.after(async () => { await runtime.disposeAll(); releaseThemePreview(owner); reset(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: owner, name: owner, version: "1.0.0", main: "main.cjs", permissions: ["ui.theme", "agent.tool.register"] }));
  writeFileSync(join(dir, "main.cjs"), `exports.onLoad=async()=>pi.agent.registerTool({name:"themeProbe",description:"Theme test",schema:{type:"object"},execute:async args=>args.setTheme?pi.app.setTheme("light"):args.trial?pi.themes.trial("sample"):pi.themes.preview({action:"render"})}); exports.onPanelInvoke=async(channel,payload)=>{if(payload.before)await pi.app.getAppearance();if(channel==="fixture.hang")return pi.app.getAppearance();const result=await pi.themes.trial("sample");if(payload.twice)return pi.themes.trial("sample");if(payload.after){await pi.app.getAppearance();await pi.app.setTheme("light");}return result;};`);
  await runtime.loadFromPath(dir, ["ui.theme", "agent.tool.register"]);
  const invoke = (channel, input) => runtime.invokePanelBridge(owner, channel, input);
  await invoke("themes.upsert", { id: "sample", label: "Sample", base: "dark", css: ":root{--ds-bg-primary:#123456}" });
  return { runtime, state, invoke, coordinator, host };
}

test("real theme service path renders synthetic isolated previews and retains scoped IDs", async t => {
  const { invoke } = await fixture(t);
  const caps = await invoke("themes.preview", { action: "capabilities" });
  assert.equal(caps.liveCanvas, false); assert.deepEqual(caps.scenes.map(s => s.id), ["shell","chat","settings","components"]);
  const result = await invoke("themes.preview", { action: "render", width: 100000, height: -4, base: "light", css: `[data-plugin-theme="plugin:${owner}:sample"]{--ds-bg-primary:red}` });
  const win = windows.at(-1);
  assert.equal(result.image, "data:image/png;base64,fixture"); assert.deepEqual(win.size, [2560,240]);
  assert.deepEqual(win.input.markers, [theme]); assert.equal(win.input.base, "light"); new Script(win.code);
  assert.equal(win.options.show, false); assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false); assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.preload, undefined); assert.equal(win.shown, false);
  assert.match(decodeURIComponent(win.url), /No real conversation is loaded/); assert.doesNotMatch(win.url, /file:/);
  for (const url of ["file:///private.png", "https://example.invalid", "plugin-asset://owner/file.png"]) win.request({ url }, result => assert.equal(result.cancel,true));
  assert.equal(win.permissionCheck(), false); win.permissionRequest(null,"camera", allowed => assert.equal(allowed,false));
  assert.deepEqual(win.popup({}), { action: "deny" }); assert.equal(navigate(win,"file:///private"),true);
  await invoke("themes.preview", { action: "dispose" }); assert.equal(win.isDestroyed(),true);
});

test("preview bounds pending work, watchdog, idle lifetime and rejects destroyed captures", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  t.after(() => { for (const id of ["owner","a","b","c","d","e"]) releaseThemePreview(id); reset(); });
  const gate = deferred(); controls.execute = () => gate.promise;
  const pending = Array.from({ length:4 }, () => previewTheme("owner",{action:"render"},[]));
  const rejected = pending.map(p => assert.rejects(p,/closed/));
  await assert.rejects(previewTheme("owner",{action:"render"},[]),/busy/);
  await immediate(); t.mock.timers.tick(15000); await Promise.all(rejected); gate.resolve({});
  controls.execute = undefined;
  await previewTheme("owner",{action:"render"},[]); const win=windows.at(-1);
  t.mock.timers.tick(29999); assert.equal(win.isDestroyed(),false); t.mock.timers.tick(1); assert.equal(win.isDestroyed(),true);
  for (const id of ["a","b","c","d"]) await previewTheme(id,{action:"inspect"},[]);
  await assert.rejects(previewTheme("e",{action:"inspect"},[]),/Too many/);
  for (const id of ["a","b","c","d"]) releaseThemePreview(id);
  const capture = deferred(); controls.capture = () => capture.promise;
  const stale = previewTheme("owner",{action:"render"},[]); const staleRejection=assert.rejects(stale,/closed/);
  await immediate(); releaseThemePreview("owner"); await staleRejection;
  capture.resolve({ isEmpty:()=>false, toDataURL:()=>"late-private-image" });
});

test("trial Keep persists once only after host guard, never during preview", async t => {
  const { invoke,state } = await fixture(t);
  const pending=invoke("themes.trial",{themeId:"sample"}); await immediate();
  const win=windows.at(-1);
  assert.equal(win.shown,true); assert.equal(state.shown,theme); assert.equal(state.committed,"dark"); assert.deepEqual(state.writes,[]);
  assert.equal(win.options.alwaysOnTop,true); assert.equal(win.options.webPreferences.javascript,false); assert.equal(win.options.webPreferences.preload,undefined);
  assert.match(decodeURIComponent(win.url), /保留此主题/); assert.doesNotMatch(decodeURIComponent(win.url), /<script/i);
  assert.deepEqual(await invoke("themes.trial",{themeId:"sample"}),{confirmed:false});
  assert.equal(navigate(win,"https://example.invalid/keep"),true); assert.deepEqual(state.writes,[]);
  assert.equal(keep(win),true); keep(win);
  assert.deepEqual(await pending,{confirmed:true}); assert.deepEqual(state.writes,[theme]); assert.equal(state.committed,theme);
});

test("trial close restores latest Host preference, not the start snapshot", async t => {
  const { invoke,state } = await fixture(t);
  const pending=invoke("themes.trial",{themeId:"sample"}); await immediate();
  state.committed="light"; windows.at(-1).destroy();
  assert.deepEqual(await pending,{confirmed:false}); assert.equal(state.shown,"light"); assert.deepEqual(state.writes,[]);
});

test("trial loading and confirmation deadlines are bounded; disposal restores", async t => {
  t.mock.timers.enable({ apis:["setTimeout","Date"], now:1000 });
  t.after(reset);
  const loading=deferred(); controls.load=()=>loading.promise;
  const shown=[]; const writes=[];
  const service=createThemeTrial({preview:x=>shown.push(x),currentTheme:async()=>"light",commit:async x=>writes.push(x)});
  const timed=assert.rejects(service.start(theme),/load timed out/);
  t.mock.timers.tick(15000); await timed; loading.resolve(); await immediate(); assert.deepEqual(shown,[]);
  controls.load=undefined;
  const expires=service.start(theme); await immediate(); assert.equal(shown.at(-1),theme);
  t.mock.timers.tick(15000); assert.deepEqual(await expires,{confirmed:false}); assert.equal(shown.at(-1),"light"); assert.deepEqual(writes,[]);
  const disposed=service.start(theme); await immediate(); service.dispose(); assert.deepEqual(await disposed,{confirmed:false}); assert.equal(shown.at(-1),"light");
});

test("owner removal prevents Keep, unload cancels trial, accepted Keep remains non-cancellable", async t => {
  const { invoke,runtime,state } = await fixture(t);
  let pending=invoke("themes.trial",{themeId:"sample"}); await immediate(); const removed=windows.at(-1);
  await invoke("themes.remove",{themeId:"sample"}); keep(removed); assert.deepEqual(await pending,{confirmed:false}); assert.deepEqual(state.writes,[]);
  await invoke("themes.upsert",{id:"sample",label:"Sample",base:"dark",css:":root{}"});
  pending=invoke("themes.trial",{themeId:"sample"}); const unloaded=assert.rejects(pending,{code:"PLUGIN_UNLOADED"}); await immediate();
  await runtime.unload(owner); await unloaded; await immediate(); assert.equal(state.shown,"dark");
});

test("Keep accepted Host write survives disposal and retains exclusive slot", async t => {
  const { invoke,runtime,state } = await fixture(t);
  const gate=deferred(); state.writeGate=gate;
  const pending=invoke("themes.trial",{themeId:"sample"}); const rejected=assert.rejects(pending,{code:"PLUGIN_UNLOADED"}); await immediate();
  keep(windows.at(-1)); await immediate(); assert.deepEqual(state.writes,[theme]);
  assert.deepEqual(await invoke("themes.trial",{themeId:"sample"}),{confirmed:false});
  await runtime.unload(owner); await rejected; gate.resolve(); await immediate(); assert.equal(state.committed,theme); assert.equal(state.shown,theme);
});

test("failed Keep restores manual Host theme and fails visibly", async t => {
  const { invoke,state }=await fixture(t); state.failWrite=true;
  const pending=invoke("themes.trial",{themeId:"sample"}); const rejected=assert.rejects(pending,/Host write failed/); await immediate();
  state.committed="light"; keep(windows.at(-1)); await rejected; assert.equal(state.shown,"light"); assert.equal(state.committed,"light");
});

test("real child tool cancellation closes preview and reverts trial before confirmation", async t => {
  const { runtime,state }=await fixture(t);
  const tool=runtime.getTools().find(entry=>entry.name==="themeProbe"); assert.ok(tool);
  const shown=deferred(); state.onShow=value=>{ if(value===theme) shown.resolve(); };
  let pending=tool.execute({trial:true},{sessionId:"trial-cancel"}); let rejected=assert.rejects(pending,{code:"PLUGIN_TOOL_ABORTED"});
  await shown.promise; const guard=windows.at(-1); runtime.cancelSessionTools("trial-cancel"); await rejected; await immediate();
  assert.equal(guard.isDestroyed(),true); assert.equal(state.shown,"dark"); assert.deepEqual(state.writes,[]);
  const executed=deferred(),gate=deferred(); controls.execute=()=>{executed.resolve();return gate.promise;};
  pending=tool.execute({trial:false},{sessionId:"preview-cancel"}); rejected=assert.rejects(pending,{code:"PLUGIN_TOOL_ABORTED"});
  await executed.promise; const preview=windows.at(-1); runtime.cancelSessionTools("preview-cancel"); await rejected;
  assert.equal(preview.isDestroyed(),true); gate.resolve({ok:true});
});

test("preview raster validation rejects SVG, escaped non-raster data, and registry URLs", async t => {
  const { invoke }=await fixture(t);
  for(const url of ["data:image/svg+xml;base64,PHN2Zz4=", "data:text/html;base64,WA==", "plugin-asset://owner/picked.png", String.raw`d\61 ta:image/svg+xml;base64,PHN2Zz4=`]) {
    await assert.rejects(invoke("themes.preview",{action:"validate",css:`:root{--image:url("${url}")}`}),{code:"INVALID_ARGUMENT"});
  }
  const valid=await invoke("themes.preview",{action:"validate",css:':root{--image:url("data:image/png;base64,iVBORw0KGgo=")}'});
  assert.deepEqual(valid.assets,["data:image/png;base64,iVBORw0KGgo="]);
});

test("stale preview crash cannot destroy a replacement surface", async t => {
  t.after(()=>{releaseThemePreview("replacement");reset();});
  await previewTheme("replacement",{action:"inspect"},[]); const previous=windows.at(-1); releaseThemePreview("replacement");
  await previewTheme("replacement",{action:"inspect"},[]); const current=windows.at(-1);
  previous.webContents.emit("render-process-gone"); previous.emit("unresponsive"); assert.equal(current.isDestroyed(),false);
});

test("trial renderer failure restores Host preference and does not persist", async t => {
  const { invoke,state }=await fixture(t);
  const pending=invoke("themes.trial",{themeId:"sample"}); const rejected=assert.rejects(pending,/crashed/); await immediate();
  state.committed="light"; windows.at(-1).webContents.emit("render-process-gone"); await rejected;
  assert.equal(state.shown,"light"); assert.deepEqual(state.writes,[]);
});

test("manual app theme selection cancels trial without restoring over the newer write", async t => {
  const { invoke,state }=await fixture(t);
  const trial=invoke("themes.trial",{themeId:"sample"}); await immediate();
  await invoke("app.setTheme",{themeId:"light"}); assert.deepEqual(await trial,{confirmed:false});
  assert.equal(state.shown,"light"); assert.equal(state.committed,"light"); assert.deepEqual(state.writes,["light"]);
});

test("queued app.setTheme is revoked on unload while an accepted Keep finishes", async t => {
  const { invoke, runtime, state } = await fixture(t);
  const gate = deferred(); state.writeGate = gate;
  const trial = invoke("themes.trial", { themeId: "sample" });
  const trialRejected = assert.rejects(trial, { code: "PLUGIN_UNLOADED" });
  await immediate(); keep(windows.at(-1)); await immediate();
  const selection = invoke("app.setTheme", { themeId: "light" });
  const selectionRejected = assert.rejects(selection, { code: "PLUGIN_UNLOADED" });
  await runtime.unload(owner); gate.resolve();
  await Promise.all([trialRejected, selectionRejected]); await immediate();
  assert.deepEqual(state.writes, [theme]); assert.equal(state.committed, theme);
});

test("queued child app.setTheme retains its cancellation signal until write admission", async t => {
  const { invoke, runtime, state } = await fixture(t);
  const gate = deferred(); state.writeGate = gate;
  const trial = invoke("themes.trial", { themeId: "sample" });
  await immediate(); keep(windows.at(-1)); await immediate();
  const tool = runtime.getTools().find(entry => entry.name === "themeProbe");
  const entered = deferred(); const original = runtime.services.setThemePreference;
  runtime.setServices({ setThemePreference: (...args) => { entered.resolve(); return original(...args); } });
  const selection = tool.execute({ setTheme: true }, { sessionId: "selection-cancel" });
  const rejected = assert.rejects(selection, { code: "PLUGIN_TOOL_ABORTED" });
  await entered.promise; runtime.cancelSessionTools("selection-cancel"); await rejected;
  gate.resolve(); assert.deepEqual(await trial, { confirmed: true }); await immediate();
  assert.deepEqual(state.writes, [theme]);
});

test("cancelling a preview does not cancel a separate same-owner trial", async t => {
  const { invoke, runtime, state } = await fixture(t);
  const trial = invoke("themes.trial", { themeId: "sample" }); await immediate();
  const guard = windows.at(-1);
  const entered = deferred(), gate = deferred(); controls.execute = () => { entered.resolve(); return gate.promise; };
  const tool = runtime.getTools().find(entry => entry.name === "themeProbe");
  const preview = tool.execute({ trial: false }, { sessionId: "independent-preview" });
  const rejected = assert.rejects(preview, { code: "PLUGIN_TOOL_ABORTED" });
  await entered.promise; runtime.cancelSessionTools("independent-preview"); await rejected; await immediate();
  assert.equal(guard.isDestroyed(), false); assert.equal(state.shown, theme);
  keep(guard); assert.deepEqual(await trial, { confirmed: true }); gate.resolve({});
});

test("nested trial suspends only its originating remaining deadline once, and timeout revokes late writes", async t => {
  const { invoke, runtime, state } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const preprocessing = deferred(), entered = deferred(), after = deferred(), afterEntered = deferred();
  let reads = 0;
  runtime.setServices({ getAppearance: () => { if (++reads === 1) { entered.resolve(); return preprocessing.promise; } if (reads === 3) afterEntered.resolve(); return after.promise; } });
  const loading = deferred(), loadEntered = deferred(); controls.load = () => { loadEntered.resolve(); return loading.promise; };
  const pending = invoke("fixture.trial", { before: true, after: true });
  let settled = false; pending.then(() => settled = true, () => settled = true);
  const rejected = assert.rejects(pending, { code: "TIMEOUT" });
  await entered.promise; t.mock.timers.tick(20000); preprocessing.resolve({}); await loadEntered.promise;
  const unrelated = invoke("fixture.hang", {}); const unrelatedRejected = assert.rejects(unrelated, { code: "TIMEOUT" });
  t.mock.timers.tick(12000); loading.resolve();
  const shown = deferred(); state.onShow = value => { if (value === theme) shown.resolve(); }; await shown.promise;
  const guard = windows.at(-1); t.mock.timers.tick(14999); await immediate();
  assert.equal(settled, false); assert.equal(guard.isDestroyed(), false);
  keep(guard); await afterEntered.promise; await immediate();
  t.mock.timers.tick(3001); await unrelatedRejected; assert.equal(settled, false);
  t.mock.timers.tick(6998); await immediate(); assert.equal(settled, false);
  t.mock.timers.tick(1); await rejected;
  const childFinished = deferred(); state.onChildReply = () => childFinished.resolve();
  after.resolve({}); await childFinished.promise;
  assert.deepEqual(state.writes, [theme]); assert.equal(state.committed, theme);
});

test("a parent that timed out before trial dispatch cannot open or commit a late trial", async t => {
  const { invoke, runtime, state } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const gate = deferred(), entered = deferred();
  runtime.setServices({ getAppearance: () => { entered.resolve(); return gate.promise; } });
  const pending = invoke("fixture.trial", { before: true }); const rejected = assert.rejects(pending, { code: "TIMEOUT" });
  await entered.promise; t.mock.timers.tick(30000); await rejected;
  const childFinished = deferred(); state.onChildReply = () => childFinished.resolve();
  gate.resolve({}); await childFinished.promise;
  assert.equal(windows.length, 0); assert.deepEqual(state.writes, []);
});

test("a second nested trial cannot suspend the same parent twice or commit after timeout", async t => {
  const { invoke, runtime, state } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const gate = deferred(), entered = deferred(), shown = deferred();
  runtime.setServices({ getAppearance: () => { entered.resolve(); return gate.promise; } });
  state.onShow = value => { if (value === theme) shown.resolve(); };
  const pending = invoke("fixture.trial", { before: true, twice: true });
  const rejected = assert.rejects(pending, { code: "TIMEOUT" });
  await entered.promise; t.mock.timers.tick(20000); gate.resolve({}); await shown.promise;
  const first = windows.at(-1), secondShown = deferred();
  state.onShow = value => { if (value === theme && windows.at(-1) !== first) secondShown.resolve(); };
  keep(first); await secondShown.promise; const second = windows.at(-1);
  t.mock.timers.tick(10000); await rejected; await immediate();
  assert.equal(second.isDestroyed(), true); keep(second);
  assert.deepEqual(state.writes, [theme]);
});

function settingsWriter({ host, coordinator, state }) {
  const handlers = new Map();
  registerSettingsIpc({ registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => null, dataDir: "unused", userDataDir: "unused",
    normalizeSettings: value => value, validateSettingsWrite: value => value,
    testNetworkProxy: async () => {}, applyNetworkProxyFromAppSettings: async () => {},
    currentNetworkProxy: () => ({}), applyApplicationMenuSettings: value => { if (value.theme) state.shown = value.theme; },
    applyDeveloperMode() {}, resolveEffectiveCommandShell: async () => [],
    withThemePreferenceChange: write => coordinator.withPreferenceChange(write),
  });
  return value => handlers.get(IPC.invoke.settingsSet)(value);
}

test("real Settings IPC cancels an active trial and restores before the manual theme wins", async t => {
  const f = await fixture(t), write = settingsWriter(f);
  const trial = f.invoke("themes.trial", { themeId: "sample" }); await immediate();
  const guard = windows.at(-1);
  await write({ theme: "light" });
  assert.deepEqual(await trial, { confirmed: false }); assert.equal(guard.isDestroyed(), true);
  assert.deepEqual(f.state.writes, ["light"]); assert.equal(f.state.committed, "light"); assert.equal(f.state.shown, "light");
});

test("real Settings IPC waits for an accepted Keep before writing the newer manual choice", async t => {
  const f = await fixture(t), write = settingsWriter(f), gate = deferred(); f.state.writeGate = gate;
  const trial = f.invoke("themes.trial", { themeId: "sample" }); await immediate(); keep(windows.at(-1)); await immediate();
  const manual = write({ theme: "light" }); await immediate();
  assert.deepEqual(f.state.writes, [theme]);
  gate.resolve(); assert.deepEqual(await trial, { confirmed: true }); await manual;
  assert.deepEqual(f.state.writes, [theme, "light"]); assert.equal(f.state.committed, "light"); assert.equal(f.state.shown, "light");
});

test("preference-change wrapper excludes new trials until the manual write settles", async t => {
  const f = await fixture(t), gate = deferred(); f.state.writeGate = gate;
  const manual = settingsWriter(f)({ theme: "light" }); await immediate();
  assert.deepEqual(await f.invoke("themes.trial", { themeId: "sample" }), { confirmed: false });
  assert.equal(windows.length, 0); gate.resolve(); await manual;
  const trial = f.invoke("themes.trial", { themeId: "sample" }); await immediate(); windows.at(-1).destroy();
  assert.deepEqual(await trial, { confirmed: false }); assert.equal(f.state.shown, "light");
});

test("a nested trial gets the full 15-second countdown after 20-second preprocessing and slow loading", async t => {
  const { invoke, runtime, state } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  const gate = deferred(), entered = deferred(), loading = deferred(), loadEntered = deferred(), shown = deferred();
  runtime.setServices({ getAppearance: () => { entered.resolve(); return gate.promise; } });
  controls.load = () => { loadEntered.resolve(); return loading.promise; };
  state.onShow = value => { if (value === theme) shown.resolve(); };
  const pending = invoke("fixture.trial", { before: true });
  await entered.promise; t.mock.timers.tick(20000); gate.resolve({}); await loadEntered.promise;
  t.mock.timers.tick(12000); loading.resolve(); await shown.promise;
  const guard = windows.at(-1); t.mock.timers.tick(14999); assert.equal(guard.isDestroyed(), false);
  t.mock.timers.tick(1); assert.deepEqual(await pending, { confirmed: false });
  assert.equal(guard.isDestroyed(), true); assert.equal(state.shown, "dark"); assert.deepEqual(state.writes, []);
});
