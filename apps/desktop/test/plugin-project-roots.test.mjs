import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { register, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const testRoot = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "project-root-tests-"));
process.env.ASTERDESK_DATA_DIR = join(testRoot, "data");
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { invalidatePluginSessionScope } = await import("../electron/main/plugin-session-access.ts");
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const permissions = ["fs.read", "fs.write", "agent.tool.register"];
const id = "fixture.project-roots";
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(testRoot, "plugin-"));
  const workspace = join(dir, "workspace"), chosen = join(dir, "chosen"), legacy = join(dir, "legacy");
  for (const path of [workspace, chosen, legacy]) { mkdirSync(path); writeFileSync(join(path, "note.txt"), path); }
  let current = workspace, active = true, pick = chosen;
  let selectedSession = { id: "selected", projectPath: workspace };
  const host = { call: async () => ({ session: typeof selectedSession === "function" ? await selectedSession() : selectedSession }) };
  const visibleSession = createVisibleSession(() => host, () => active);
  if (options.selected) visibleSession.set({ sessionId: "selected" });
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return { postMessage: m => child.connected && child.send(m), onMessage: cb => child.on("message", cb),
        onExit: cb => child.on("exit", cb), kill: () => child.kill() };
    },
    getWorkspacePath: () => current,
    getWorkspacePathForSession: session => session === "matching" ? current : chosen,
    isPluginActiveInProject: () => active,
    visibleSession,
    pickDirectory: async () => typeof pick === "function" ? pick() : pick,
    protectedPaths: () => [join(dir, "private")],
    audit: entry => { audits.push(entry); options.audit?.(entry); },
  });
  t.after(async () => { await runtime.disposeAll(); rmSync(dir, { recursive: true, force: true }); });
  const grants = options.permissions ?? permissions;
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id, name: "Project roots fixture", version: "1.0.0", main: "main.cjs", permissions: grants,
    fs: { ...(grants.includes("fs.read") ? { read: { root: options.readRoot ?? "userSelected", scope: ["**"] } } : {}),
      ...(grants.includes("fs.write") ? { write: { root: options.writeRoot ?? "userSelected", scope: ["output/**"] } } : {}) } }));
  writeFileSync(join(dir, "main.cjs"), `exports.onLoad = async () => {
    if (pi.agent) await pi.agent.registerTool({name:'probe',description:'Probe directory grants',schema:{type:'object'},risk:'low',execute: input => pi.fs.projectRoot(input)});
  };
  exports.onPanelInvoke = async (channel, input) => {
    if(channel === 'fixture.root') return pi.fs.projectRoot(input);
    if(channel === 'fixture.legacy') return pi.fs.requestDirectory();
    if(channel === 'fixture.read') return pi.fs.readText(input.path);
    if(channel === 'fixture.write') return pi.fs.writeText(input.path, input.content);
    if(channel === 'fixture.stat') return pi.fs.stat(input.path, input.grantId);
  };`);
  // The tool is only registered for fixtures that have its independent grant.
  if (!grants.includes("agent.tool.register")) {
    writeFileSync(join(dir, "main.cjs"), `exports.onPanelInvoke = (channel, input) => pi.fs.projectRoot(input);`);
  }
  await runtime.loadFromPath(dir, grants);
  const invoke = input => runtime.invokePanelBridge(id, "fixture.root", input);
  return { runtime, dir, workspace, chosen, legacy, audits, invoke,
    reload: async () => runtime.loadFromPath(dir, grants),
    selected: value => { selectedSession = value; }, select: sessionId => visibleSession.set({ sessionId }),
    pick: value => { pick = value; }, active: value => { active = value; },
    workspaceTo: value => { current = value; runtime.broadcastEvent("workspace:changed", [{ path: value }]); },
    tool: (input, sessionId = "matching") => runtime.getTools().find(x => x.name === "probe").execute(input, { sessionId }),
  };
}

test("process project roots acquire independently, check, release and preserve legacy fs scope", async t => {
  const h = await fixture(t);
  h.pick(h.legacy);
  await h.runtime.invokePanelBridge(id, "fixture.legacy");
  h.pick(h.chosen);
  const first = await h.invoke({ kind: "choose" }), second = await h.invoke({ kind: "workspace" });
  assert.equal(first.path, h.chosen); assert.equal(second.path, h.workspace);
  assert.notEqual(first.id, second.id);
  const duplicate = await h.invoke({ kind: "choose" });
  assert.notEqual(duplicate.id, first.id);
  assert.deepEqual(await h.invoke({ kind: "check", id: first.id }), first);
  assert.equal(await h.runtime.invokePanelBridge(id, "fixture.read", { path: "note.txt" }), h.legacy);
  await h.runtime.invokePanelBridge(id, "fixture.write", { path: "output/allowed.txt", content: "allowed" });
  assert.equal(await h.runtime.invokePanelBridge(id, "fixture.read", { path: "output/allowed.txt" }), "allowed");
  for (const path of [join(h.chosen, "note.txt"), "../chosen/note.txt"]) {
    await assert.rejects(h.runtime.invokePanelBridge(id, "fixture.read", { path }));
    await assert.rejects(h.runtime.invokePanelBridge(id, "fixture.write", { path, content: "blocked" }));
  }
  // Legacy userSelected roots deliberately bypass glob scope within that root.
  await h.runtime.invokePanelBridge(id, "fixture.write", { path: "outside.txt", content: "legacy-allowed" });
  assert.equal(await h.runtime.invokePanelBridge(id, "fixture.read", { path: "outside.txt" }), "legacy-allowed");
  await assert.rejects(h.runtime.invokePanelBridge(id, "fixture.write", { path: ".ssh/key", content: "blocked" }));
  await assert.rejects(h.runtime.invokePanelBridge(id, "fixture.stat", { path: join(h.chosen, "note.txt"), grantId: first.id }));
  assert.equal(await h.invoke({ kind: "release", id: first.id }), null);
  assert.equal(await h.invoke({ kind: "release", id: first.id }), null);
  assert.equal(await h.invoke({ kind: "check", id: first.id }), null);
  assert.deepEqual(await h.invoke({ kind: "check", id: second.id }), second);
  await assert.rejects(h.runtime.invokePanelBridge(id, "fs.projectRoot", { kind: "choose" }), { code: "PERMISSION_DENIED" });
  assert.ok(h.audits.some(x => x.api === "fs.projectRoot" && x.ok));
  assert.ok(h.audits.filter(x => x.api === "fs.projectRoot").every(x => !("path" in x)));
});

test("project roots are per load and plugin; unknown checks/releases never reveal another owner", async t => {
  const h = await fixture(t), other = await fixture(t);
  const grant = await h.invoke({ kind: "choose" });
  assert.equal(await other.invoke({ kind: "check", id: grant.id }), null);
  assert.equal(await other.invoke({ kind: "release", id: grant.id }), null);
  assert.deepEqual(await h.invoke({ kind: "check", id: grant.id }), grant);
  await h.reload();
  assert.equal(await h.invoke({ kind: "check", id: grant.id }), null);
});

test("workspace switches permanently expire workspace grants but preserve chosen roots", async t => {
  const h = await fixture(t);
  const selected = await h.invoke({ kind: "choose" }), workspace = await h.invoke({ kind: "workspace" });
  h.workspaceTo(h.chosen); h.workspaceTo(h.workspace);
  assert.equal(await h.invoke({ kind: "check", id: workspace.id }), null);
  assert.deepEqual(await h.invoke({ kind: "check", id: selected.id }), selected);
  await assert.rejects(h.tool({ kind: "workspace" }, "other-project"), { code: "NOT_FOUND" });
  assert.equal((await h.tool({ kind: "workspace" })).path, h.workspace);
});

test("project root request validation is strict and cancelled pickers return null", async t => {
  const h = await fixture(t);
  for (const value of [null, [], {}, { kind: "other" }, { kind: "choose", path: h.chosen }, { kind: "workspace", id: "extra" },
    { kind: "check" }, { kind: "release", id: "../bad" }, { kind: "check", id: "ok", sessionId: "spoof" }]) {
    await assert.rejects(h.invoke(value), { code: "INVALID_ARGUMENT" });
  }
  h.pick(null);
  assert.equal(await h.invoke({ kind: "choose" }), null);
  h.active(false);
  await assert.rejects(h.invoke({ kind: "workspace" }), { code: "PERMISSION_DENIED" });
});

for (const options of [{ permissions: ["fs.read"] }, { permissions: ["fs.write"] }, { readRoot: "workspace" }, { writeRoot: "workspace" }]) {
  test(`both live fs permissions and userSelected policies are required ${JSON.stringify(options)}`, async t => {
    const h = await fixture(t, options);
    await assert.rejects(h.invoke({ kind: "choose" }), { code: "PERMISSION_DENIED" });
  });
}

test("directory replacement, junctions, remote roots and protected paths are refused", async t => {
  const h = await fixture(t);
  const grant = await h.invoke({ kind: "choose" });
  renameSync(h.chosen, h.chosen + "-old"); mkdirSync(h.chosen);
  assert.equal(await h.invoke({ kind: "check", id: grant.id }), null);
  const link = join(h.dir, "linked");
  symlinkSync(h.legacy, link, process.platform === "win32" ? "junction" : "dir");
  mkdirSync(join(h.legacy, "nested"));
  for (const path of [join(h.dir, "private/nested"), join(h.dir, ".ssh/nested")]) mkdirSync(path, { recursive: true });
  for (const path of [link, join(link, "nested"), join(h.dir, "private"), join(h.dir, "private/nested"), join(h.dir, ".ssh"), join(h.dir, ".ssh/nested"), "relative", "remote-project:test", "\\\\server\\share", join(h.legacy, "note.txt")]) {
    h.pick(path);
    await assert.rejects(h.invoke({ kind: "choose" }), { code: "NOT_FOUND" });
  }
});

test("each load allows at most 256 live roots and release restores capacity", async t => {
  const h = await fixture(t), roots = [];
  for (let i = 0; i < 256; i++) roots.push(await h.invoke({ kind: "workspace" }));
  assert.equal(new Set(roots.map(x => x.id)).size, 256);
  await assert.rejects(h.invoke({ kind: "workspace" }), { code: "LIMIT_EXCEEDED" });
  await h.invoke({ kind: "release", id: roots[0].id });
  assert.equal((await h.invoke({ kind: "workspace" })).path, h.workspace);
});

for (const change of ["permission", "scope", "unload"]) {
  test(`pending picker cannot mint a grant after ${change} changes`, async t => {
    const entered = deferred(), chosen = deferred();
    const h = await fixture(t);
    t.after(() => chosen.resolve(null));
    h.pick(() => { entered.resolve(); return chosen.promise; });
    const pending = h.invoke({ kind: "choose" });
    const rejected = assert.rejects(pending);
    await entered.promise;
    if (change === "permission") h.runtime.getLoaded(id).permissions.delete("fs.write");
    else if (change === "scope") invalidatePluginSessionScope(h.runtime.getLoaded(id));
    else await h.runtime.unload(id);
    chosen.resolve(h.chosen);
    await rejected;
  });
}

test("cancelled tool picker rejects after cancellation and cannot create late grants", async t => {
  const entered = deferred(), chosen = deferred(), settled = deferred();
  const h = await fixture(t, { audit: entry => { if (entry.api === "fs.projectRoot") settled.resolve(entry); } });
  t.after(() => chosen.resolve(null));
  h.pick(() => { entered.resolve(); return chosen.promise; });
  const pending = h.tool({ kind: "choose" });
  const rejected = assert.rejects(pending, { code: "PLUGIN_TOOL_ABORTED" });
  await entered.promise;
  h.runtime.cancelSessionTools("matching");
  chosen.resolve(h.chosen);
  await rejected;
  assert.equal((await settled.promise).ok, false);
});

test("workspace acquisition requires matching local selection and eligible workspace", async t => {
  const h = await fixture(t, { selected: true });
  assert.equal((await h.invoke({ kind: "workspace" })).path, h.workspace);
  for (const session of [{ id: "selected", projectPath: h.chosen }, { id: "selected", projectPath: h.workspace, remote: true },
    { id: "selected", projectPath: h.workspace, sideAskParent: "parent" }, { id: "selected", projectPath: h.workspace, source: "plugin" }, null]) {
    h.selected(session);
    await assert.rejects(h.invoke({ kind: "workspace" }), { code: "NOT_FOUND" });
  }
  for (const path of [null, "remote-project:test", "relative"]) {
    h.workspaceTo(path);
    await assert.rejects(h.invoke({ kind: "workspace" }), { code: "NOT_FOUND" });
  }
});

test("session selection changing A to B to A during metadata read rejects the late workspace", async t => {
  const h = await fixture(t, { selected: true }), entered = deferred(), resume = deferred();
  h.selected(async () => { entered.resolve(); await resume.promise; return { id: "selected", projectPath: h.workspace }; });
  t.after(() => resume.resolve());
  const pending = h.invoke({ kind: "workspace" });
  const rejected = assert.rejects(pending, { code: "NOT_FOUND" });
  await entered.promise;
  h.select("other"); h.select("selected");
  resume.resolve();
  await rejected;
});

// Filesystem promises are an external edge. Pause their real lstat results,
// keeping the complete process API, runtime and registry wiring intact.
async function inspectGate(t, target) {
  const original = fsPromises.lstat, entered = deferred(), resume = deferred();
  let paused = false;
  const stub = t.mock.method(fsPromises, "lstat", async (...args) => {
    const stat = await original(...args);
    if (args[0] === target && !paused) { paused = true; entered.resolve(); await resume.promise; }
    return stat;
  });
  syncBuiltinESMExports();
  t.after(() => { resume.resolve(); stub.mock.restore(); syncBuiltinESMExports(); });
  return { entered: entered.promise, resume: () => resume.resolve() };
}

for (const change of ["release", "permission", "scope", "workspace", "unload"]) {
  test(`pending identity check cannot outlive ${change}`, async t => {
    const h = await fixture(t), grant = await h.invoke({ kind: "workspace" });
    const gate = await inspectGate(t, h.workspace);
    const pending = h.invoke({ kind: "check", id: grant.id });
    const result = pending.then(value => ({ value }), error => ({ error }));
    await gate.entered;
    if (change === "release") await h.invoke({ kind: "release", id: grant.id });
    else if (change === "permission") h.runtime.getLoaded(id).permissions.delete("fs.read");
    else if (change === "scope") invalidatePluginSessionScope(h.runtime.getLoaded(id));
    else if (change === "workspace") { h.workspaceTo(h.chosen); h.workspaceTo(h.workspace); }
    else await h.runtime.unload(id);
    gate.resume();
    const settled = await result;
    if (["release", "workspace"].includes(change)) assert.equal(settled.value, null);
    else assert.ok(settled.error);
  });
}

test("device, inode, birth time and directory type changes permanently invalidate an ID", async t => {
  const h = await fixture(t);
  for (const field of ["dev", "ino", "birthtimeNs", "isDirectory"]) {
    const grant = await h.invoke({ kind: "choose" });
    const original = fsPromises.lstat;
    const stub = t.mock.method(fsPromises, "lstat", async (...args) => {
      const stat = await original(...args);
      if (args[0] === h.chosen) Object.defineProperty(stat, field, { value: field === "isDirectory" ? () => false : stat[field] + 1n });
      return stat;
    });
    syncBuiltinESMExports();
    try { assert.equal(await h.invoke({ kind: "check", id: grant.id }), null); }
    finally { stub.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(await h.invoke({ kind: "check", id: grant.id }), null);
  }
});

test("a granted directory replaced by a junction never follows the new target", async t => {
  const h = await fixture(t), grant = await h.invoke({ kind: "choose" });
  renameSync(h.chosen, h.chosen + "-old");
  symlinkSync(h.legacy, h.chosen, process.platform === "win32" ? "junction" : "dir");
  assert.equal(await h.invoke({ kind: "check", id: grant.id }), null);
  rmSync(h.chosen); renameSync(h.chosen + "-old", h.chosen);
  assert.equal(await h.invoke({ kind: "check", id: grant.id }), null);
});

test("workspace acquisition expires during a real filesystem inspection across A to B to A", async t => {
  const h = await fixture(t), gate = await inspectGate(t, h.workspace);
  const pending = h.invoke({ kind: "workspace" });
  const rejected = assert.rejects(pending, { code: "NOT_FOUND" });
  await gate.entered;
  h.workspaceTo(h.chosen); h.workspaceTo(h.workspace);
  gate.resume();
  await rejected;
});

test("tool cancellation during identity inspection cannot admit a late grant", async t => {
  const settled = deferred();
  const h = await fixture(t, { audit: e => { if (e.api === "fs.projectRoot") settled.resolve(e); } });
  const gate = await inspectGate(t, h.workspace);
  const pending = h.tool({ kind: "workspace" });
  const rejected = assert.rejects(pending, { code: "PLUGIN_TOOL_ABORTED" });
  await gate.entered;
  h.runtime.cancelSessionTools("matching"); gate.resume();
  await rejected;
  assert.equal((await settled.promise).ok, false);
});

test("one runtime isolates distinct plugin owners", async t => {
  const h = await fixture(t), other = await fixture(t);
  const otherId = "fixture.other-project-roots";
  const manifest = JSON.parse(readFileSync(join(other.dir, "manifest.json"), "utf8"));
  manifest.id = otherId;
  writeFileSync(join(other.dir, "manifest.json"), JSON.stringify(manifest));
  await h.runtime.loadFromPath(other.dir, permissions);
  const grant = await h.invoke({ kind: "choose" });
  assert.equal(await h.runtime.invokePanelBridge(otherId, "fixture.root", { kind: "check", id: grant.id }), null);
  assert.equal(await h.runtime.invokePanelBridge(otherId, "fixture.root", { kind: "release", id: grant.id }), null);
  assert.deepEqual(await h.invoke({ kind: "check", id: grant.id }), grant);
});
