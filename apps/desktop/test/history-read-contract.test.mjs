import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
const shared = { IPC, IPC_WHITELIST, ErrorCodes };
const options = { conversationLimit: 10, contentLimit: 65536, toolContentLimit: 4096, historyByteBudget: 524288, historyRecordBudget: 256 };
function load(relative, resolve, globals = {}) {
  const output = ts.transpileModule(fs.readFileSync(new URL(relative, import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  new Function("require", "exports", ...Object.keys(globals), output)(resolve, exports, ...Object.values(globals));
  return exports;
}
function ipcHarness() {
  const handlers = new Map(), calls = [];
  const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", id => ({
    electron: { shell: {} }, "node:fs": fs, "node:path": path, "@asterdesk/shared": shared,
    "../importers": {}, "../services/session-collaboration": {}, "../services/session-search": {},
    "../runtime/session-experts": {},
    "../services/session-memory-enrollment": load("../electron/main/services/session-memory-enrollment.ts", id => assert.fail(id)),
    "../runtime/session-experts": {},
  })[id] ?? assert.fail(id));
  registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async (method, input) => { calls.push({ method, input }); return method === "session.getMessage" ? { message: null } : { session: null }; } }),
    getSidecar: () => null,
    sessionCapabilityContext: async () => ({ providers: [], defaults: {} }),
    enrichSession: () => assert.fail("not needed"),
    acquireSessionOperation: () => assert.fail("reads must not restore/write"),
    plugins: {}, persistenceOutbox: {}, logger: {}, activeTurns: new Map(), sessionProjects: new Map(),
  });
  let bridge;
  const browserElement = load("../electron/preload/browser-element.ts", id => ({
    electron: { ipcRenderer: { on: channel => assert.equal(channel, IPC.event.composerBrowserElement) } },
    "@asterdesk/shared/protocol": shared,
  })[id] ?? assert.fail(id));
  load("../electron/preload/index.ts", id => ({
    "./browser-element": browserElement,
    electron: { contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer: { invoke: async (channel, ...args) => ({ ok: true, data: await handlers.get(channel)(...args) }) }, webUtils: {} },
    "@asterdesk/shared/protocol": shared,
  })[id] ?? assert.fail(id));
  const { api } = load("../src/lib/api.ts", id => {
    if (id === "@asterdesk/shared") return shared;
    if (id === "./composer-suggestion-message") return {};
    if (id === "./builtin-command-label") return { localizeBuiltinCommand: command => command };
    if (id === "./composer-suggestion-message") return {};
    return assert.fail(id);
  }, { window: { piDesktop: bridge } });
  return { api, handlers, calls };
}
test("renderer/preload/session IPC forward both budgets and independent content caps", async () => {
  const h = ipcHarness(); await h.api.getSession("s", options);
  assert.deepEqual(h.calls, [{ method: "session.get", input: { id: "s", ...options } }]);
  await h.handlers.get(IPC.invoke.sessionGet)({ id: "s", toolContentLimit: -1, historyByteBudget: 1.5, historyRecordBudget: 0, unrelated: true });
  assert.deepEqual(h.calls[1].input, { id: "s" });
});
test("folded display pages opt into deferred host details", async () => {
  const h = ipcHarness();
  const read = { conversationLimit: 10, contentLimit: 65536, toolContentLimit: 4096, foldedToolDetails: true };
  await h.api.getSession("s", read);
  assert.deepEqual(h.calls, [{ method: "session.get", input: { id: "s", ...read } }]);
});
test("exact message read is allowlisted, read-only, validated, and never routed to native persistence", async () => {
  const h = ipcHarness(); assert.ok(IPC_WHITELIST.has("asterdesk/session/getMessage"));
  assert.deepEqual(await h.api.getSessionMessage("s", "m"), { message: null });
  assert.deepEqual(h.calls, [{ method: "session.getMessage", input: { id: "s", messageId: "m" } }]);
  const read = h.handlers.get(IPC.invoke.sessionGetMessage);
  for (const input of [undefined, { id: "s" }, { id: "s", messageId: " " }, { id: "native-pi:x", messageId: "m" }, { id: "s", messageId: "x".repeat(257) }]) await assert.rejects(() => read(input));
  assert.equal(h.calls.length, 1);
});
test("inflight history deduplication includes budgets, preview cap and stable target", async () => {
  const calls = [];
  const { createSessionRuntime } = load("../src/stores/runtime/session-runtime.ts", id => {
    if (id === "../../lib/api") return { api: { getSession: (sessionId, readOptions) => new Promise(resolve => calls.push({ sessionId, options: readOptions, resolve })) } };
    if (id === "../../lib/navigation-intent") return { createNavigationIntentController: () => ({}) };
    return {};
  });
  const runtime = createSessionRuntime({ get: () => ({}), set: () => assert.fail("null results cannot publish") });
  const first = runtime.loadSessionDetail("s", options);
  assert.equal(runtime.loadSessionDetail("s", { ...options }), first);
  const variants = [{ historyByteBudget: 1024 }, { historyRecordBudget: 1 }, { toolContentLimit: 8192 }, { messageAround: "m" }];
  for (const variant of variants) assert.notEqual(runtime.loadSessionDetail("s", { ...options, ...variant }), first);
  assert.equal(calls.length, 5); assert.deepEqual(calls[0].options, options);
  calls.forEach(call => call.resolve({ session: null })); await first;
});
test("switch, refresh, earlier/search, and side-ask UI reads retain the old normal-text limit", () => {
  for (const file of ["../src/stores/slices/session-slice.ts", "../src/stores/slices/transcript-slice.ts", "../src/stores/runtime/transcript-reading-runtime.ts", "../src/stores/slices/sideask-slice.ts", "../src/components/Sidebar.tsx"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /toolContentLimit: 4096/);
    assert.match(source, /conversationLimit: (10|TRANSCRIPT_CONVERSATION_PAGE_SIZE)/);
    assert.doesNotMatch(source, /historyByteBudget:|historyRecordBudget:|strictMessageLimit/);
    assert.match(source, /contentLimit: (64 \* 1024|TRANSCRIPT_CONTENT_LIMIT)/);
  }
});
