import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "plugin-directory-browser-"));
process.env.ASTERDESK_DATA_DIR = join(root, "data");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
test.after(() => rmSync(root, { recursive: true, force: true }));
let sequence = 0;

async function harness(t, options = {}) {
  const dir = join(root, `plugin-${++sequence}`);
  const visible = join(dir, "visible");
  const bound = join(dir, "bound");
  for (const folder of [visible, bound]) {
    mkdirSync(join(folder, "folder"), { recursive: true });
    for (const name of ["page.HTML", "page.htm", "page.xhtml", "note.txt"]) writeFileSync(join(folder, name), "fixture");
  }
  const permissions = options.permissions ?? ["agent.tool.register", "fs.read", "browser.cdp"];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "directory.browser.test", name: "Directory Browser", version: "1.0.0", main: "main.js", permissions,
    ...(permissions.includes("fs.read") ? { fs: { read: { root: options.fsRoot ?? "workspace", scope: options.scope ?? ["**"] } } } : {}) }));
  writeFileSync(join(dir, "main.js"), `module.exports = { async onLoad() {
    await pi.agent.registerTool({ name: 'probe', description: 'Probe directory and browser APIs', schema: {type:'object'}, risk:'low', execute: async args => {
      if(args.action === 'directory') return await pi.session.getActiveDirectory();
      if(args.action === 'open') { await pi.fs.openInBrowser(args.path); return {ok:true}; }
      if(args.action === 'reveal') { await pi.browser.reveal(); return {ok:true}; }
    }});
  }};`);
  const opened = [], revealed = [], audits = [];
  let selection = { sessionId: "visible-session" };
  const directory = { sessionId: selection.sessionId, projectPath: visible, path: join(root, "data/scratch/visible-session") };
  const runtime = new PluginRuntime({
    hostEntry: join(here, "../electron/main/plugin-host-process.mjs"),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return { postMessage: m => child.connected && child.send(m), onMessage: cb => child.on("message", cb),
        onExit: cb => child.on("exit", code => cb(code ?? 0)), kill: () => child.kill() };
    },
    getWorkspacePath: () => visible,
    getWorkspacePathForSession: id => options.getWorkspacePathForSession?.(id) ?? (id === "bound-session" ? bound : null),
    visibleSession: { snapshot: () => selection },
    getActiveDirectory: async () => directory,
    openInBrowser: async (path, sessionId) => opened.push({ path, sessionId }),
    browser: { reveal: async id => revealed.push(id) },
    confirmFsAccess: options.confirmFsAccess,
    audit: entry => { audits.push(entry); options.audit?.(entry); },
  });
  t.after(() => runtime.unload("directory.browser.test"));
  await runtime.loadFromPath(dir, permissions);
  const tool = runtime.getTools().find(tool => tool.name === "probe");
  const execute = (args, sessionId = "bound-session") => tool.execute(args, { sessionId });
  return { runtime, execute, opened, revealed, audits, directory, visible, bound,
    select: sessionId => { selection = { sessionId }; } };
}

test("active directory follows UI selection even inside a bound tool without history permission", async t => {
  const h = await harness(t);
  assert.deepEqual(await h.execute({ action: "directory" }), h.directory);
  assert.deepEqual(await h.runtime.invokePanelBridge("directory.browser.test", "session.getActiveDirectory"), h.directory);
});

test("active directory requires fs.read and a workspace-root read rule", async t => {
  const missing = await harness(t, { permissions: ["agent.tool.register"] });
  await assert.rejects(() => missing.execute({ action: "directory" }), { code: "PERMISSION_DENIED" });
  const selected = await harness(t, { fsRoot: "userSelected" });
  await assert.rejects(() => selected.execute({ action: "directory" }), { code: "PERMISSION_DENIED" });
});

test("readable HTML opens in the calling session; panel uses visible session and legacy OS actions stay separate", async t => {
  const h = await harness(t);
  assert.deepEqual(await h.execute({ action: "open", path: "page.HTML" }), { ok: true });
  assert.deepEqual(h.opened, [{ path: join(h.bound, "page.HTML"), sessionId: "bound-session" }]);
  await h.runtime.invokePanelBridge("directory.browser.test", "fs.openInBrowser", { path: "page.htm" });
  assert.deepEqual(h.opened[1], { path: join(h.visible, "page.htm"), sessionId: "visible-session" });
  assert.ok(h.audits.some(a => a.api === "fs.openInBrowser" && a.ok));
});

test("browser preview rejects non-HTML files, directories, traversal and missing read permission", async t => {
  const h = await harness(t);
  for (const path of ["note.txt", "folder", "../page.HTML"]) {
    await assert.rejects(() => h.execute({ action: "open", path }));
  }
  assert.equal(h.opened.length, 0);
  const denied = await harness(t, { permissions: ["agent.tool.register", "browser.cdp"] });
  await assert.rejects(() => denied.execute({ action: "open", path: "page.HTML" }), { code: "PERMISSION_DENIED" });
  assert.equal(denied.opened.length, 0);
});

test("browser reveal uses the calling session without navigating and requires its own permission", async t => {
  const h = await harness(t);
  assert.deepEqual(await h.execute({ action: "reveal" }), { ok: true });
  assert.deepEqual(h.revealed, ["bound-session"]);
  assert.equal(h.opened.length, 0);
  const denied = await harness(t, { permissions: ["agent.tool.register", "fs.read"] });
  await assert.rejects(() => denied.execute({ action: "reveal" }), { code: "PERMISSION_DENIED" });
  assert.deepEqual(denied.revealed, []);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function deferredReadHarness(t) {
  const entered = deferred(), consent = deferred(), completed = deferred();
  const h = await harness(t, {
    scope: ["other/**"],
    confirmFsAccess: () => { entered.resolve(); return consent.promise; },
    audit: entry => { if (entry.api === "fs.openInBrowser") completed.resolve(entry); },
  });
  t.after(() => consent.resolve("deny"));
  return { ...h, entered: entered.promise, resume: () => consent.resolve("once"), completed: completed.promise };
}

for (const next of ["other-session", "visible-session"]) {
  test(`panel preview refuses a changed selection identity during path resolution (${next})`, async t => {
    const h = await deferredReadHarness(t);
    const pending = h.runtime.invokePanelBridge("directory.browser.test", "fs.openInBrowser", { path: "page.htm" });
    const rejected = assert.rejects(pending, { code: "UNAVAILABLE" });
    await h.entered;
    h.select("other-session");
    if (next === "visible-session") h.select(next);
    h.resume();
    await rejected;
    assert.deepEqual(h.opened, []);
  });
}

test("bound preview keeps its calling session when the UI changes during path resolution", async t => {
  const h = await deferredReadHarness(t);
  const pending = h.execute({ action: "open", path: "page.HTML" });
  await h.entered;
  h.select("other-session");
  h.resume();
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(h.opened, [{ path: join(h.bound, "page.HTML"), sessionId: "bound-session" }]);
});

test("cancelled preview cannot dispatch or fall back to the UI after path resolution", async t => {
  const h = await deferredReadHarness(t);
  const pending = h.execute({ action: "open", path: "page.HTML" });
  const rejected = assert.rejects(pending, { code: "PLUGIN_TOOL_ABORTED" });
  await h.entered;
  h.runtime.cancelSessionTools("bound-session", "Test cancellation");
  h.select("other-session");
  h.resume();
  await rejected;
  assert.equal((await h.completed).errorCode, "PLUGIN_TOOL_ABORTED");
  assert.deepEqual(h.opened, []);
});


test("preview rejects a project-root change without a UI selection change", async t => {
  const entered = deferred(), consent = deferred();
  let movedRoot;
  const h = await harness(t, {
    scope: ["other/**"],
    getWorkspacePathForSession: () => movedRoot,
    confirmFsAccess: () => { entered.resolve(); return consent.promise; },
  });
  t.after(() => consent.resolve("deny"));
  const pending = h.execute({ action: "open", path: "page.HTML" });
  const rejected = assert.rejects(pending, { code: "PERMISSION_DENIED" });
  await entered.promise;
  movedRoot = h.visible;
  consent.resolve("once");
  await rejected;
  assert.deepEqual(h.opened, []);
});
