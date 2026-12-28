import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import * as shared from "@asterdesk/shared";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";

function load(path, imports) {
  const output = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  new Function("require", "exports", output)((id) => {
    if (id.startsWith("node:")) return createRequire(import.meta.url)(id);
    if (Object.hasOwn(imports, id)) return imports[id];
    return {};
  }, exports);
  return exports;
}
const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", {
  "@asterdesk/shared": shared, "../runtime/session-experts": { expertProcesses: { release: async () => {} } },
});
const { registerWorkspaceIpc } = load("../electron/main/ipc/workspace-ipc.ts", {
  "@asterdesk/shared": shared,
  "../git-watch": { GitProjectWatcher: class {} },
  "../session-link-recovery": { createSessionLinkRecovery: () => ({}) },
});
const entry = { key: "s:m", sessionId: "s", message: { id: "m" } };
async function fixture(t, mode = "valid") {
  const dir = await fs.mkdtemp(join(process.env.PI_SCRATCH_DIR, "outbox-delete-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session-message-outbox.json");
  const raw = Buffer.from(JSON.stringify(mode === "quarantine" ? [entry, null] : [entry]));
  await fs.writeFile(path, raw);
  const owner = createRequire(import.meta.url)("node:fs/promises");
  const method = mode === "read" ? "readFile" : "open";
  const original = owner[method];
  if (mode !== "valid") {
    owner[method] = async (target, ...args) => {
      if ((mode === "read" && String(target) === path) || (mode === "quarantine" && String(target).includes(".corrupt-"))) {
        throw Object.assign(new Error("recovery permission denied"), { code: "EACCES" });
      }
      return original(target, ...args);
    };
    syncBuiltinESMExports();
  }
  const restore = () => { owner[method] = original; syncBuiltinESMExports(); };
  t.after(restore);
  const calls = [], handlers = new Map(), records = new Set(["s"]), sessionProjects = new Map([["s", "project"]]);
  const host = {
    isAvailable: () => true,
    call: async (method, params) => {
      calls.push(method);
      if (method === "session.delete") {

        records.delete(params.id);
        return { ok: true };
      }
      if (method === "projects.remove") { records.clear(); return { removed: true, sessionsRemoved: 1 }; }
      if (method === "session.appendMessage") records.add(params.sessionId);
      return {};
    },
  };
  const sidecar = {
    clearProjectInstructionRoot() { calls.push("instruction.clear"); },
    clearVendorAuthBindings() { calls.push("auth.clear"); },
    async call(method) { calls.push(method); return {}; },
  };
  let outbox = new PersistenceOutbox(dir, () => undefined);
  if (mode === "quarantine") await assert.rejects(outbox.flush(() => null), /outbox.*blocked/i);
  else await outbox.flush(() => null);
  const wire = () => {
    handlers.clear();
    const dependencies = {
      registrar: { handle: (name, fn) => handlers.set(name, fn), handleWithEvent() {} },
      getHost: () => host, getSidecar: () => sidecar, dataDir: dir,
      activeTurns: new Map(), acquireSessionOperation: async () => () => {}, sessionProjects, persistenceOutbox: outbox,
      logger: { app() {} }, releaseBrowserSession: () => calls.push("browser.release"),
      currentWorkspacePath: () => null, setCurrentWorkspacePath() {},
    };
    registerSessionIpc(dependencies);
    registerWorkspaceIpc(dependencies);
  };
  wire();
  return {
    dir, path, raw, restore, calls, records, sessionProjects,
    outbox: () => outbox,
    deleteSession: () => handlers.get(shared.IPC.invoke.sessionDelete)("s"),
    deleteProject: () => handlers.get(shared.IPC.invoke.projectRemove)({ path: dir }),
    restart: () => { outbox = new PersistenceOutbox(dir, () => undefined); wire(); },
    host: () => host,
  };
}

for (const mode of ["quarantine", "read"]) {
  test(`session deletion is refused before Host delete on ${mode} failure and fresh recovery permits retry`, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.deleteSession(), /outbox.*blocked/i);
    assert.deepEqual(f.calls, []);
    assert.equal(f.records.has("s"), true);
    assert.equal(f.sessionProjects.has("s"), true);
    f.restore();
    assert.deepEqual(await fs.readFile(f.path), f.raw);
    // The same instance remains blocked after permissions are repaired.
    await assert.rejects(f.deleteSession(), /outbox.*blocked/i);
    assert.deepEqual(f.calls, []);
    f.restart();
    assert.deepEqual(await f.deleteSession(), { ok: true });
    assert.deepEqual(f.calls, ["session.delete", "browser.release", "instruction.clear", "auth.clear", "agent.disposeSession"]);
    assert.equal(f.records.has("s"), false);
    assert.equal(f.outbox().size(), 0);
    assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), []);
    f.restart();
    await f.outbox().flush(f.host);
    assert.equal(f.records.has("s"), false);
  });

  test(`project deletion is refused before projects.remove on ${mode} failure`, async (t) => {
    const f = await fixture(t, mode);
    await assert.rejects(f.deleteProject(), /outbox.*blocked/i);
    assert.deepEqual(f.calls, []);
    assert.equal(f.records.has("s"), true);
    f.restore();
    assert.deepEqual(await fs.readFile(f.path), f.raw);
  });
}

test("normal session delete retains Host/browser/outbox/runtime order without flushing the deleted row", async (t) => {
  const f = await fixture(t);
  const drop = f.outbox().dropSession.bind(f.outbox());
  f.outbox().dropSession = async (...args) => { f.calls.push("outbox.drop"); return drop(...args); };
  await f.deleteSession();
  assert.deepEqual(f.calls, ["session.delete", "browser.release", "outbox.drop", "instruction.clear", "auth.clear", "agent.disposeSession"]);
  assert.equal(f.outbox().size(), 0);
  assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), []);
});

test("normal project removal still goes directly to Host without flushing pending entries", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.deleteProject(), { removed: true, sessionsRemoved: 1 });
  assert.deepEqual(f.calls, ["projects.remove"]);
  assert.equal(f.outbox().size(), 1);
  assert.deepEqual(await fs.readFile(f.path), f.raw);
});

test("direct drop refuses unknown unread entries instead of silently succeeding", async (t) => {
  const f = await fixture(t, "read");
  await assert.rejects(f.outbox().dropSession("s"), /outbox.*blocked/i);
  f.restore();
  assert.deepEqual(await fs.readFile(f.path), f.raw);
});
