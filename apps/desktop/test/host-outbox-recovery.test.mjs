import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import * as outboxModule from "../electron/main/persistence-outbox.ts";

const { outputText } = ts.transpileModule(readFileSync(new URL("../electron/main/runtime/host.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const entry = { key: "s:m", sessionId: "s", message: { id: "m" } };

async function fixture(t, raw) {
  const dir = await fs.mkdtemp(join(process.env.PI_SCRATCH_DIR, "host-outbox-recovery-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session-message-outbox.json");
  await fs.writeFile(path, raw);
  const calls = [], logs = [];
  class HostProcess {
    disposed = false;
    onNotification() {}
    onExit() {}
    async handshake() { calls.push("handshake"); }
    async call(method) { calls.push(method); }
    async dispose() { this.disposed = true; }
    isAvailable() { return !this.disposed; }
  }
  const imports = {
    "@asterdesk/shared": {},
    "../host-process": { HostProcess },
    "../linux-glibc": { assertLinuxGlibcSupported() {} },
    "../persistence-outbox": outboxModule,
  };
  const exports = {};
  new Function("require", "exports", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected import: ${id}`);
    return imports[id];
  }, exports);
  const runtimeState = { host: null };
  const persistenceOutbox = new outboxModule.PersistenceOutbox(dir, (...args) => logs.push(args));
  const runtime = exports.createHostRuntime({
    dataDir: dir, runtimeState, persistenceOutbox,
    logger: { app: (...args) => logs.push(args), child() {}, flushChild() {} },
    importLegacyScheduled: async () => {},
    isQuitting: () => false,
  });
  return { dir, path, calls, logs, runtimeState, persistenceOutbox, runtime };
}
function patch(t, method, handler) {
  const owner = createRequire(import.meta.url)("node:fs/promises");
  const original = owner[method];
  owner[method] = (...args) => handler(original, ...args);
  syncBuiltinESMExports();
  t.after(() => { owner[method] = original; syncBuiltinESMExports(); });
}

test("host startup survives blocked quarantine, still recovers inflight replies and reports pending outbox", async (t) => {
  const raw = Buffer.from(JSON.stringify([entry, null]));
  patch(t, "open", (original, path, ...args) => {
    if (String(path).includes(".corrupt-")) throw new Error("quarantine denied");
    return original(path, ...args);
  });
  const f = await fixture(t, raw);
  await f.runtime.startHost();
  assert.equal(f.runtimeState.host.isAvailable(), true);
  assert.deepEqual(f.calls, ["handshake", "session.recoverInflightMessages"]);
  assert.equal(f.persistenceOutbox.size(), 1);
  assert.deepEqual(await fs.readFile(f.path), raw);
  assert.ok(f.logs.some((row) => row.includes("outbox recovery blocked; host remains available")));
  await assert.rejects(f.persistenceOutbox.enqueue({ ...entry, key: "s:new" }, () => f.runtimeState.host), /outbox.*blocked/);
});

test("normal startup still drains durable outbox before inflight recovery", async (t) => {
  const f = await fixture(t, JSON.stringify([entry]));
  await f.runtime.startHost();
  assert.deepEqual(f.calls, ["handshake", "session.appendMessage", "session.recoverInflightMessages"]);
  assert.equal(f.persistenceOutbox.size(), 0);
  assert.deepEqual(JSON.parse(await fs.readFile(f.path, "utf8")), []);
});

test("ordinary atomic-write failure still rejects host startup", async (t) => {
  const f = await fixture(t, JSON.stringify([entry]));
  patch(t, "rename", () => { throw new Error("ordinary rename failed"); });
  await assert.rejects(f.runtime.startHost(), /ordinary rename failed/);
  assert.equal(f.runtimeState.host, null);
  assert.deepEqual(f.calls, ["handshake", "session.appendMessage"]);
});
