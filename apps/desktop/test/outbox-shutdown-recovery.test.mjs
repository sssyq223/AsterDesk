import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import * as outboxModule from "../electron/main/persistence-outbox.ts";

const { outputText } = ts.transpileModule(readFileSync(new URL("../electron/main/bootstrap/shutdown.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const entry = { key: "s:m", sessionId: "s", message: { id: "m" } };
async function fixture(t, { blocked = false, active = false, renameFailure = false } = {}) {
  const dir = await fs.mkdtemp(join(process.env.PI_SCRATCH_DIR, "outbox-shutdown-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session-message-outbox.json");
  const raw = Buffer.from(JSON.stringify(blocked ? [entry, null] : [entry]));
  await fs.writeFile(path, raw);
  const owner = createRequire(import.meta.url)("node:fs/promises");
  const open = owner.open, rename = owner.rename;
  owner.open = async (path, ...args) => {
    if (blocked && String(path).includes(".corrupt-")) throw new Error("quarantine denied");
    return open(path, ...args);
  };
  owner.rename = async (...args) => {
    if (renameFailure) throw new Error("ordinary rename failed");
    return rename(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { owner.open = open; owner.rename = rename; syncBuiltinESMExports(); });
  const calls = [], logs = [], handlers = new Map(), activeTurns = new Map(active ? [["s", "t"]] : []);
  const host = {
    isAvailable: () => true,
    async call(method) { calls.push(method); },
    async dispose() { calls.push("host.dispose"); },
  };
  const sidecar = {
    async call(method) { calls.push(method); activeTurns.clear(); },
    async dispose() { calls.push("sidecar.dispose"); },
  };
  const persistenceOutbox = new outboxModule.PersistenceOutbox(dir, (...row) => logs.push(row));
  const state = {
    shutdownComplete: false, shutdownPromise: null, quitting: false, quitConfirmed: true,
    closeBehavior: "quit", tray: null, pluginLauncherAccelerator: null, toggleWindowAccelerator: null,
  };
  const app = { on: (name, fn) => handlers.set(name, fn), quit: () => calls.push("app.quit") };
  let remoteHosts = { async closeAll() { calls.push("remote.close"); } };
  const imports = {
    electron: { app, globalShortcut: {} },
    "../persistence-outbox": outboxModule,
    "./remote-hosts": { getActiveRemoteHostsBoot: () => remoteHosts, setActiveRemoteHostsBoot: (value) => { remoteHosts = value; } },
  };
  const exports = {};
  new Function("require", "exports", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected import: ${id}`);
    return imports[id];
  }, exports);
  const disposal = (name, method) => ({ [method]: () => { calls.push(name); } });
  exports.registerShutdownHandlers({
    hasSingleInstanceLock: true, state, activeTurns, persistenceOutbox,
    stopAssistant: async () => calls.push("assistant.stop"),
    getHost: () => host, getSidecar: () => sidecar,
    getMcpControl: () => disposal("mcp.stop", "stop"),
    getLanRemote: () => disposal("lan.stop", "stop"), getRelayRemote: () => disposal("relay.stop", "stop"),
    inflightCheckpointer: { async flushAll() { calls.push("inflight.flush"); }, dispose() { calls.push("inflight.dispose"); } },
    pluginPanels: disposal("panels.close", "closeAll"), plugins: disposal("plugins.dispose", "disposeAll"),
    userMcp: disposal("userMcp.dispose", "disposeAll"), mcpOAuth: disposal("oauth.dispose", "disposeAll"),
    wallpaperEngine: disposal("wallpaper.dispose", "dispose"), browserPane: disposal("browser.dispose", "dispose"),
    pluginViews: disposal("views.dispose", "dispose"),
    pluginModelContext: disposal("modelContext.dispose", "dispose"),
    updater: { dispose() { calls.push("updater.dispose"); }, isInstallingUpdate: () => false },
    logger: { app: (...row) => logs.push(row) }, confirmQuitDialog: async () => true,
  });
  return { path, raw, calls, logs, state, persistenceOutbox,
    quit: () => handlers.get("before-quit")({ preventDefault() { calls.push("quit.prevent"); } }),
  };
}
const cleanup = ["host.dispose", "mcp.stop", "panels.close", "updater.dispose", "modelContext.dispose", "plugins.dispose", "wallpaper.dispose", "userMcp.dispose", "oauth.dispose", "browser.dispose", "views.dispose", "inflight.dispose", "sidecar.dispose", "app.quit"];

for (const active of [false, true]) {
  test(`real shutdown completes cleanup in order with recovery blocked and ${active ? "running" : "no running"} turns`, async (t) => {
    const f = await fixture(t, { blocked: true, active });
    f.quit();
    await f.state.shutdownPromise;
    assert.equal(f.state.shutdownComplete, true);
    assert.deepEqual(f.calls, ["quit.prevent", "assistant.stop", "remote.close", "lan.stop", "relay.stop", "inflight.flush", ...(active ? ["agent.abort"] : []), ...cleanup]);
    assert.equal(f.persistenceOutbox.size(), 1);
    assert.deepEqual(await fs.readFile(f.path), f.raw);
    assert.ok(f.logs.some((row) => row.includes("outbox recovery blocked during shutdown")));
  });
}

test("normal shutdown still drains pending rows before disposing any host resources", async (t) => {
  const f = await fixture(t);
  f.quit();
  await f.state.shutdownPromise;
  assert.deepEqual(f.calls, ["quit.prevent", "assistant.stop", "remote.close", "lan.stop", "relay.stop", "inflight.flush", "session.appendMessage", ...cleanup]);
  assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), []);
});

test("ordinary persistence errors retain existing shutdown rejection semantics", async (t) => {
  const f = await fixture(t, { renameFailure: true });
  f.quit();
  await assert.rejects(f.state.shutdownPromise, /ordinary rename failed/);
  assert.equal(f.state.shutdownComplete, true);
  assert.equal(f.calls.includes("host.dispose"), false);
  assert.deepEqual(await fs.readFile(f.path), f.raw);
});
