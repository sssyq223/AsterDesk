import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HostProcess } from "@asterdesk/host-runtime";
import ts from "typescript";
import { beginTurn, configureSession, createSession, endTurn } from "../../../scripts/e2e/session.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createHostRuntime } = await import("../electron/main/runtime/host.ts");
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");
const { invalidatePluginSessionScope } = await import("../electron/main/plugin-session-access.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const id = "demo.artifacts";
const read = "session.artifacts.read", preview = "session.artifacts.preview";
const grants = ["session.read.all", "ui.view", read, preview];
const versionId = "d19d576b-cbd4-42f7-b12d-a727f67242a7";
const list = { expectedSessionId: "a", limit: 2, recentTurns: 1, beforeRevision: 8 };
const version = { expectedSessionId: "a", versionId };
const event = "session:artifactsChanged";
const denied = { code: "PERMISSION_DENIED" }, stale = { code: "STALE_SESSION" };
const scratch = process.env.PI_SCRATCH_DIR ?? tmpdir();

// Load the actual docked view registry with only the Electron surface replaced.
const location = await import("../electron/main/plugin-view-location.ts");
const source = readFileSync(new URL("../electron/main/plugin-view-host.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function dockedViews() {
  const sent = [], delivered = Promise.withResolvers();
  let serial = 0;
  const surfaces = { create() {
    const sender = ++serial;
    const wc = Object.assign(new EventEmitter(), {
      id: sender, send: (...args) => { sent.push([sender, ...args]); delivered.resolve(); }, isDestroyed: () => false,
      setWindowOpenHandler() {}, async loadURL() {},
    });
    return { webContents: wc, ready: Promise.resolve(wc), destroy() {} };
  } };
  const modules = {
    electron: { session: { fromPartition: () => ({}) } }, "node:path": { join },
    "./work-panel-surface": { workPanelSurfaces: surfaces }, "./plugin-view-location": location,
    "./plugin-panel-host": { pluginSessionPartition: key => key, applyPluginEgressPolicy() {} },
  };
  const exports = {};
  new Function("require", "exports", "__dirname", code)(name => modules[name] ?? {}, exports, scratch);
  return { views: new exports.PluginViewHost(), sent, delivered: delivered.promise };
}

async function fixture(t, permissions = grants, options = {}) {
  const dir = mkdtempSync(join(scratch, "plugin-artifacts-"));
  const { views, sent, delivered } = dockedViews();
  const original = join(dir, "file.txt"), destination = join(dir, "copy.txt");
  const state = { project: dir, workspace: dir, original, destination, calls: [], revealed: [], names: [], sent, delivered, views, reading: Promise.withResolvers() };
  const scopes = new Map([[id, { mode: "projects", projects: [dir] }]]);
  state.host = { async call(method, params) {
    if (method === "session.get") {
      assert.deepEqual(params, { id: params.id, summaryOnly: true });
      assert.ok(["a", "b"].includes(params.id));
      state.reading.resolve();
      await state.summaryRead?.(params.id);
      return { session: state.missing ? null : { id: params.id, source: state.source, projectPath: state.project, ...state.summary } };
    }
    state.calls.push([method, params]);
    switch (method) {
      case "sessionArtifacts.list": return { items: [{ versionId }], turnCount: 1, nextBeforeRevision: null };
      case "sessionArtifacts.preview": return state.preview?.() ?? { base64: "SGk=" };
      case "sessionArtifacts.target": return { path: original };
      case "sessionArtifacts.name": return { name: "file.txt" };
      case "sessionArtifacts.saveCopy": return state.saved ?? { saved: true };
      default: assert.fail(method);
    }
  } };
  const getHost = () => state.host;
  const visibleSession = createVisibleSession(getHost, (_, path) => state.workspace === path);
  visibleSession.set({ sessionId: "a" });
  const runtime = new PluginRuntime({
    visibleSession, hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return {
        postMessage: message => child.connected && child.send(message),
        onMessage: handler => child.on("message", handler), onExit: handler => child.on("exit", handler),
        kill: () => child.kill(),
      };
    },
    artifacts: {
      getHost, getWorkspacePath: () => state.workspace, scopes, views,
      panels: {
        ownsPanelSender: (sender, owner) => sender === 21 && owner === id && !state.closed,
        broadcast(event, payload, accepts) {
          for (const sender of [21, 22]) if (accepts(sender)) state.panels.push([sender, event, payload]);
        },
      },
      reveal: path => state.revealed.push(path),
      chooseCopy: async name => { state.names.push(name); return state.choose ? state.choose() : state.destination; },
    },
  });
  t.after(async () => { await runtime.disposeAll(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "1.0.0", main: "main.cjs", permissions: grants,
  }));
  writeFileSync(join(dir, "main.cjs"), `
    const events = [];
    const activations = [];
    let initial, release;
    let initialized;
    const initialization = new Promise(resolve => initialized = resolve);
    exports.onLoad = async () => {
      pi.events.on("session:artifactsChanged", payload => events.push(payload));
      pi.events.on("session:activated", payload => activations.push(payload));
      ${options.duringLoad ? `initial = await pi.session.getActive(); await new Promise(resolve => { release = resolve; initialized(); });` : ""}
    };
    exports.onPanelInvoke = async (name, input) => {
      if (name === "initial") { await initialization; return initial; }
      if (name === "release") { release(); return; }
      if (name === "seen") return events.splice(0);
      if (name === "activations") return activations.splice(0);
      if (name === "active") return pi.session.getActive();
      return pi.session.artifacts[name](input);
    };
  `);
  if (options.duringLoad) visibleSession.turnStarted("a", "initial-turn", 42);
  const loading = runtime.loadFromPath(dir, permissions);
  if (options.duringLoad) {
    await state.reading.promise;
    await options.duringLoad({ runtime, visibleSession, state, dir });
  }
  await loading;
  const loaded = runtime.getLoaded(id);
  const open = (runtimeId, context, viewId) => views.open({ pluginId: id, runtimeId, viewId, context, htmlPath: original });
  open(loaded.runtimeId, { scope: "global" }, "global");
  open(loaded.runtimeId, { scope: "session", sessionId: "other", projectPath: dir }, "other");
  open(loaded.runtimeId, { scope: "project", projectPath: "wrong" }, "project");
  open("old", { scope: "global" }, "old");
  const child = (name, input) => runtime.invokePanelBridge(id, name, input);
  const view = (name, input, senderId = 1, senderIsMainFrame = true) => runtime.invokePanelBridge(id,
    name === "active" ? "session.getActive" : `session.artifacts.${name}`, input, { senderId, senderIsMainFrame });
  return Object.assign(state, { runtime, loaded, visibleSession, scopes, child, view, open, dir, panels: [] });
}

test("successful B readers clear alongside A while the B broadcast is pending", async t => {
  const f = await fixture(t);
  f.open(f.loaded.runtimeId, { scope: "session", sessionId: "a", projectPath: f.dir }, "a");
  f.open(f.loaded.runtimeId, { scope: "session", sessionId: "b", projectPath: f.dir }, "b");
  // Reopen the global page after the four-view cache evicted the original.
  f.open(f.loaded.runtimeId, { scope: "global" }, "global");
  await f.runtime.announceSessionActivated();
  f.sent.length = 0;
  f.panels.length = 0;
  await f.child("activations");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let first = true;
  f.summaryRead = async () => {
    if (!first) return;
    first = false;
    entered.resolve();
    await release.promise;
  };
  f.visibleSession.set({ sessionId: "b" });
  const pending = f.runtime.announceSessionActivated();
  await entered.promise;
  const b = { sessionId: "b", projectPath: f.dir, activeTurn: null };
  try {
    assert.deepEqual(await f.view("active", {}, 6), b);
    assert.deepEqual(await f.view("active", {}, 21), b);
    assert.deepEqual(await f.child("active"), b);
    f.visibleSession.set(null);
    await f.runtime.announceSessionActivated();
  } finally {
    release.resolve();
    await pending;
  }
  assert.deepEqual(await f.child("activations"), [null]);
  assert.deepEqual(f.panels, [[21, "session:activated", null]]);
  assert.deepEqual(f.sent, [5, 6, 7].map(sender => [sender, "pi-plugin-panel-event:session:activated", null]));
  await f.runtime.announceSessionActivated();
  assert.equal(f.sent.length, 3);
});

test("onLoad readers resynchronize a turn cancelled before ready", async t => {
  const f = await fixture(t, grants, { async duringLoad({ runtime, visibleSession, dir }) {
    const initial = await runtime.invokePanelBridge(id, "initial");
    assert.deepEqual(initial, { sessionId: "a", projectPath: dir,
      activeTurn: { turnId: "initial-turn", startedAt: 42 } });
    assert.equal(runtime.getLoaded(id).ready, false);
    visibleSession.turnEnded("a", "initial-turn");
    await runtime.announceSessionActivated();
    await runtime.invokePanelBridge(id, "release");
  } });
  const idle = { sessionId: "a", projectPath: f.dir, activeTurn: null };
  assert.deepEqual(await f.child("activations"), [idle]);
  assert.equal(f.loaded.ready, true);
});

test("guest getActive drops a snapshot when its final local-source check fails", async t => {
  const f = await fixture(t);
  let reads = 0;
  f.summaryRead = async () => { if (++reads === 2) f.source = "remote"; };
  assert.equal(await f.view("active", {}), null);
});

test("invalid visible selection clears the active snapshot and notifies followers", async t => {
  const f = await fixture(t);
  await f.child("activations");
  let changes = 0;
  f.visibleSession.onChange(() => changes++);
  try {
    assert.throws(() => f.visibleSession.set({ sessionId: "" }));
    assert.equal(changes, 1);
    await f.runtime.announceSessionActivated();
    assert.deepEqual(await f.child("activations"), [null]);
  } finally { f.visibleSession.onChange(() => {}); }
});

test("guest getActive returns null for unsupported local summaries without widening artifact access", async t => {
  const f = await fixture(t);
  for (const summary of [{ source: "remote" }, { source: "native-pi" }, { remote: true },
    { sideAskParent: { sessionId: "parent" } }, { projectPath: "remote-project:other" }]) {
    f.summary = summary;
    for (const invoke of [f.child, f.view, (name, input) => f.view(name, input, 21)]) {
      assert.equal(await invoke("active"), null, JSON.stringify(summary));
    }
    await assert.rejects(f.view("list", list), stale);
    await assert.rejects(f.view("active", {}, 22), denied);
    await assert.rejects(f.view("active", {}, 21, false), denied);
  }
  f.summary = {};
  f.missing = true;
  assert.equal(await f.view("active", {}, 21), null);
  await assert.rejects(f.view("list", list), stale);
  f.missing = false;
  for (const [change, reason] of [
    [() => f.visibleSession.set({ sessionId: "a" }), stale],
    [() => invalidatePluginSessionScope(f.loaded), denied],
  ]) {
    f.summaryRead = async () => { change(); };
    await assert.rejects(f.view("active", {}, 21), reason);
  }
  assert.deepEqual(f.calls, []);
});

test("owned panels can follow and clear a late snapshot but cannot read artifacts", async t => {
  const f = await fixture(t);
  const snapshot = { sessionId: "a", projectPath: f.dir, activeTurn: null };
  assert.deepEqual(await f.view("active", {}, 21), snapshot);
  for (const [api, sender, main] of [["active", 22, true], ["active", 21, false], ["list", 21, true]]) {
    await assert.rejects(f.view(api, {}, sender, main), { code: "PERMISSION_DENIED" });
  }
  f.visibleSession.set(null);
  await f.runtime.announceSessionActivated();
  f.visibleSession.set({ sessionId: "a" });
  const pending = f.runtime.announceSessionActivated();
  f.visibleSession.set({ sessionId: "a" });
  await pending;
  await f.runtime.announceSessionActivated();
  f.closed = true;
  await assert.rejects(f.view("active", {}, 21), { code: "PERMISSION_DENIED" });
  f.visibleSession.set(null);
  await f.runtime.announceSessionActivated();
  assert.deepEqual(f.panels, [[21, "session:activated", null], [21, "session:activated", snapshot]]);
});

test("a read-only process can follow without artifact grants, not remote selections", async t => {
  const f = await fixture(t, ["session.read.all"]);
  await f.runtime.announceSessionActivated();
  const snapshot = { sessionId: "a", projectPath: f.dir, activeTurn: null };
  assert.deepEqual(await f.child("active"), snapshot);
  assert.deepEqual(await f.child("activations"), [snapshot]);
  assert.deepEqual(f.panels, []);
  assert.deepEqual(f.sent, []);
  f.source = "remote";
  assert.equal(await f.child("active"), null);
});

test("process and docked view discover the visible conversation and use host-resolved versions", async t => {
  const f = await fixture(t);
  for (const invoke of [f.child, f.view]) {
    const { sessionId } = await invoke("active");
    assert.equal(sessionId, "a");
    const page = await invoke("list", { ...list, expectedSessionId: sessionId });
    const input = { expectedSessionId: sessionId, versionId: page.items[0].versionId };
    assert.deepEqual(await invoke("preview", input), { base64: "SGk=" });
    assert.deepEqual(await invoke("reveal", input), { revealed: true });
    assert.deepEqual(await invoke("saveAs", input), { saved: true });
    assert.deepEqual(f.calls.splice(0), [
      ["sessionArtifacts.list", { sessionId, recentTurns: 1, limit: 2, beforeRevision: 8 }],
      ["sessionArtifacts.preview", { sessionId, versionId }], ["sessionArtifacts.target", { sessionId, versionId }],
      ["sessionArtifacts.name", { sessionId, versionId }], ["sessionArtifacts.saveCopy", { sessionId, versionId, destination: f.destination }],
    ]);
  }
  assert.deepEqual(f.names, ["file.txt", "file.txt"]);
  assert.deepEqual(f.revealed, [f.original, f.original]);
  f.saved = { unavailable: "exists" };
  assert.deepEqual(await f.view("saveAs", version), f.saved);
  f.destination = undefined;
  assert.deepEqual(await f.child("saveAs", version), { saved: false });
  assert.equal(f.calls.at(-1)[0], "sessionArtifacts.name");
});

test("unknown fields, lookup IDs, paths, limits and non-docked or mismatched callers fail closed", async t => {
  const f = await fixture(t);
  for (const input of [{ limit: 201 }, { recentTurns: 1001 }, { recentTurns: 0 }, { beforeRevision: 2.5 },
    { path: f.original }, { sessionId: "a" }, { scope: "all" }, { pluginId: id }, { limit: "1" }]) {
    await assert.rejects(f.view("list", { ...list, ...input }), { code: "INVALID_PARAMS" });
  }
  await assert.rejects(f.view("list", { expectedSessionId: "other" }), stale);
  await assert.rejects(f.view("preview", { ...version, versionId: f.original }), { code: "INVALID_PARAMS" });
  await assert.rejects(f.view("saveAs", { ...version, destination: f.destination }), { code: "INVALID_PARAMS" });
  for (const sender of [2, 3, 4, 999]) await assert.rejects(f.view("list", list, sender), denied);
  await assert.rejects(f.view("list", list, 1, false), denied);
  await assert.rejects(f.runtime.invokePanelBridge(id, "session.artifacts.list", list), denied);
  f.project = "elsewhere";
  await assert.rejects(f.view("list", list), denied);
  f.project = "remote-project:other";
  await assert.rejects(f.view("list", list), stale);
  f.project = f.workspace;
  f.source = "native-pi";
  await assert.rejects(f.view("list", list), stale);
  f.visibleSession.set({ sessionId: "remote:other" });
  await assert.rejects(f.view("list", { expectedSessionId: "remote:other" }), stale);
  assert.deepEqual(f.calls, []);
});

test("neither grant implies the other, session.read.all, or an implicit legacy grant", async t => {
  const f = await fixture(t, ["ui.view", read]);
  await assert.rejects(f.view("active"), denied);
  await assert.rejects(f.child("active"), denied);
  await assert.rejects(f.view("preview", version), denied);
  await assert.rejects(f.view("saveAs", version), denied);
  assert.equal((await f.child("list", list)).turnCount, 1);
  assert.equal((await f.child("reveal", version)).revealed, true);
  await f.runtime.loadFromPath(f.dir, [preview, "session.read.all"]);
  await assert.rejects(f.child("preview", version), denied);
  await f.runtime.loadFromPath(f.dir);
  await assert.rejects(f.child("list", list), denied);
});

test("a pending read or dialog cannot survive selection ABA, project changes, revocation, restart or reload", async t => {
  const f = await fixture(t);
  const switchBack = () => { f.visibleSession.set({ sessionId: "other" }); f.visibleSession.set({ sessionId: "a" }); };
  const started = Promise.withResolvers(), result = Promise.withResolvers();
  f.preview = () => { started.resolve(); return result.promise; };
  const pending = f.view("preview", version);
  await started.promise;
  switchBack();
  result.resolve({ base64: "SGk=" });
  await assert.rejects(pending, stale);
  for (const [change, reason] of [
    [switchBack, stale], [() => invalidatePluginSessionScope(f.loaded), denied],
    [() => { f.host = { ...f.host }; }, stale], [() => { f.project = "other"; }, stale],
    [() => f.loaded.permissions.delete(preview), denied], [() => f.runtime.loadFromPath(f.dir, grants), denied],
  ]) {
    f.project = f.dir;
    f.loaded.permissions.add(preview);
    f.choose = async () => { await change(); return f.destination; };
    await assert.rejects(f.view("saveAs", version), reason);
  }
  assert.equal(f.calls.some(([name]) => name === "sessionArtifacts.saveCopy"), false);
});

test("host notifications expose only the current revision to scoped live recipients", async t => {
  const f = await fixture(t);
  const payload = { sessionId: "a", revision: 3 };
  const announce = input => f.runtime.announceArtifactsChanged(input);
  const host = { onNotification: fn => { host.notify = fn; }, onExit() {} };
  const state = { host };
  createHostRuntime({ runtimeState: state, plugins: f.runtime }).wireHost(host);
  state.host = null;
  host.notify("sessionArtifacts.changed", payload);
  state.host = host;
  f.runtime.broadcastEvent(event, [payload]);
  await announce({ sessionId: "other", revision: 4 });
  await announce({ ...payload, revision: 1.5 });
  f.project = "elsewhere";
  await announce(payload);
  f.project = f.dir;
  const pending = announce(payload);
  f.visibleSession.set({ sessionId: "b" });
  f.visibleSession.set({ sessionId: "a" });
  await pending;
  f.loaded.permissions.delete(read);
  await announce(payload);
  f.loaded.permissions.add(read);
  assert.deepEqual(await f.child("seen"), []);
  assert.deepEqual(f.sent, []);
  host.notify("sessionArtifacts.changed", { ...payload, path: f.original, versionId });
  await f.delivered;
  assert.deepEqual(await f.child("seen"), [payload]);
  assert.deepEqual(f.sent, [[1, `pi-plugin-panel-event:${event}`, payload]]);
});

async function withLocalTurn(t, run) {
  const f = await fixture(t);
  const dataDir = join(f.dir, "data"), workspace = join(f.dir, "workspace");
  mkdirSync(workspace);
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir, onStderr() {} });
  try {
    await host.handshake();
    f.host = host;
    await host.call("workspace.set", { path: workspace });
    const session = await createSession(host, workspace, "Artifacts");
    assert.ok(session.projectPath);
    f.workspace = session.projectPath;
    f.scopes.set(id, { mode: "projects", projects: [session.projectPath] });
    await configureSession(host, session, "agent", "auto");
    const sessionId = session.id;
    f.visibleSession.set({ sessionId });
    const turnId = await beginTurn(host, sessionId);
    await host.call("session.appendMessage", { sessionId, turnId,
      message: { id: "first", role: "user", content: "Create a file", createdAt: new Date().toISOString() } });
    await run({ f, host, sessionId, turnId, workspace });
  } finally {
    await host.dispose();
  }
}

const realHost = { skip: !process.env.ASTERDESK_PROFILE_TEST_HOST, timeout: 30000 };

test("real host-core freezes a Write and saves its original bytes without replacing an existing copy", realHost,
  t => withLocalTurn(t, async ({ f, host, sessionId, turnId, workspace }) => {
    const write = await host.call("tools.execute", { sessionId, turnId, mode: "agent", toolCallId: "write",
      toolName: "Write", args: { path: "file.txt", content: "original" } });
    assert.equal(write.ok, true);
    await endTurn(host, turnId);
    const active = await f.child("active");
    assert.equal(active?.sessionId, sessionId);
    const page = await f.child("list", { expectedSessionId: active.sessionId });
    assert.equal(page.items.length, 1);
    const input = { expectedSessionId: sessionId, versionId: page.items[0].versionId };
    writeFileSync(join(workspace, "file.txt"), "changed");
    assert.deepEqual(await f.child("preview", input), { base64: Buffer.from("original").toString("base64") });
    assert.deepEqual(await f.view("saveAs", input), { saved: true });
    assert.equal(readFileSync(f.destination, "utf8"), "original");
    writeFileSync(f.destination, "keep");
    assert.deepEqual(await f.child("saveAs", input), { unavailable: "exists" });
    assert.equal(readFileSync(f.destination, "utf8"), "keep");
  }));

test("a failed Process settling during the next round still delivers to its original round", realHost,
  t => withLocalTurn(t, async ({ f, host, sessionId, turnId, workspace }) => {
    const { effective } = await host.call("commandShells.list", {});
    const command = effective.dialect === "powershell"
      ? `while (!(Test-Path -LiteralPath 'release.flag')) { Start-Sleep -Milliseconds 50 }
         [IO.File]::WriteAllText((Join-Path $env:PI_OUTPUT_DIR 'result.txt'), 'partial'); exit 7`
      : `while [ ! -f release.flag ]; do sleep 0.05; done; printf partial > "$PI_OUTPUT_DIR/result.txt"; exit 7`;
    const changed = Promise.withResolvers();
    const unsubscribe = host.onNotification((method, params) => {
      if (method === "sessionArtifacts.changed" && params.sessionId === sessionId) changed.resolve(params);
    });
    const release = join(workspace, "release.flag");
    let timer;
    try {
      const start = await host.call("tools.execute", {
        sessionId, turnId, mode: "agent", toolCallId: "process", toolName: "Process",
        expectedCommandShellId: effective.id, expectedCommandShellDialect: effective.dialect,
        args: { action: "start", command },
      });
      assert.equal(start.ok, true, JSON.stringify(start.error));
      await endTurn(host, turnId);
      const next = await beginTurn(host, sessionId);
      await host.call("session.appendMessage", { sessionId, turnId: next,
        message: { id: "second", role: "user", content: "Next round", createdAt: new Date().toISOString() } });
      writeFileSync(release, "ready");
      timer = setTimeout(() => changed.reject(new Error("No artifact notification after process settlement")), 15000);
      const notification = await changed.promise;
      const selection = { expectedSessionId: sessionId };
      const { items, turnCount } = await f.child("list", selection);
      assert.equal(turnCount, 2);
      assert.equal(items.length, 1);
      const [item] = items;
      assert.deepEqual(notification, { sessionId, revision: item.revision });
      assert.equal(item.turnId, "first");
      assert.equal(item.turnNumber, 1);
      assert.equal(item.outcome, "failed");
      assert.equal(item.source, "managed-output");
      assert.deepEqual((await f.child("list", { ...selection, recentTurns: 1 })).items, []);
      assert.deepEqual(await f.child("preview", { ...selection, versionId: item.versionId }),
        { base64: Buffer.from("partial").toString("base64") });
      await endTurn(host, next);
    } finally {
      clearTimeout(timer);
      unsubscribe();
      writeFileSync(release, "done");
    }
  }));

test("selection and live turns follow the visible session in the child and the owned view", async t => {
  const f = await fixture(t);
  f.sent.length = 0;
  await f.child("activations");
  const selected = { sessionId: "a", modelKey: "local:test" };
  const idle = { ...selected, projectPath: f.dir, activeTurn: null };
  const v = f.visibleSession;
  v.set({ ...selected, projectPath: "forged", activeTurn: { turnId: "forged", startedAt: 0 } });
  assert.deepEqual(await f.child("active"), idle);
  assert.deepEqual(await f.view("active"), idle);
  const identity = v.snapshot();
  const changed = [];
  v.onChange(() => changed.push(f.runtime.announceSessionActivated()));
  const flush = async () => { await Promise.all(changed.splice(0)); return f.child("activations"); };
  v.turnStarted("a", "one", 42);
  const running = { ...idle, activeTurn: { turnId: "one", startedAt: 42 } };
  assert.deepEqual(await flush(), [running]);
  assert.equal(v.snapshot(), identity);
  assert.deepEqual(f.sent, [[1, "pi-plugin-panel-event:session:activated", running]]);
  v.set(null);
  assert.deepEqual(await flush(), [null]);
  assert.equal(await f.child("active"), null);
  v.set(selected);
  assert.deepEqual(await flush(), [running]);
  assert.deepEqual(await f.view("active"), running);
  v.turnStarted("a", "two", 95);
  v.turnEnded("a", "one");
  assert.deepEqual(await flush(), [{ ...idle, activeTurn: { turnId: "two", startedAt: 95 } }]);
  v.turnEnded("a", "two");
  assert.deepEqual(await flush(), [idle]);
  assert.deepEqual(await f.child("active"), idle);
  v.turnStarted("other", "background", 98);
  v.set(selected);
  assert.deepEqual(await flush(), []);
  f.runtime.broadcastEvent("session:activated", [{ sessionId: "forged" }]);
  assert.deepEqual(await flush(), []);
});

test("session follow drops stale reads, unauthorized projects, remote and revoked recipients", async t => {
  const f = await fixture(t);
  f.sent.length = 0;
  await f.child("activations");
  const announce = () => f.runtime.announceSessionActivated();
  const pending = announce();
  f.visibleSession.set(null);
  f.visibleSession.set({ sessionId: "a" });
  await pending;
  f.project = "elsewhere";
  await announce();
  f.project = f.dir;
  f.source = "remote";
  await announce();
  f.source = "desktop";
  const revoked = announce();
  f.loaded.permissions.delete("session.read.all");
  await revoked;
  await announce();
  assert.deepEqual(await f.child("activations"), [null]);
  assert.deepEqual(f.sent, [[1, "pi-plugin-panel-event:session:activated", null]]);
});
