import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";

function load(relative, imports, globals = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", ...Object.keys(globals), outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected IPC dependency: ${id}`);
    return imports[id];
  }, module.exports, module, ...Object.values(globals));
  return module.exports;
}

const shared = { ErrorCodes, IPC, IPC_WHITELIST };
const collaboration = load("../electron/main/services/session-collaboration.ts", {
  "node:crypto": crypto,
  "@asterdesk/shared": shared,
  "../agent-host-bridge": {},
  "../plugin-agent-complete": {},
});
const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", {
  electron: { shell: {} },
  "node:fs": fs,
  "node:path": path,
  "@asterdesk/shared": shared,
  "../importers": {},
  "../services/session-collaboration": collaboration,
  "../services/session-search": { searchSessionsAcrossSources: async () => ({ hits: [], nextOffset: null }) },
  "../runtime/session-experts": {},
  "../services/session-memory-enrollment": load("../electron/main/services/session-memory-enrollment.ts", {}),
});
const summary = {
  sessionId: "worker-session-id",
  title: "Review",
  status: "running",
  observedAt: "2026-09-13T12:00:00.000Z",
  recentExchanges: [],
};

function harness(read = async () => summary, sidecar = null) {
  const handlers = new Map();
  const calls = [];
  let host = {
    call: async (method, input) => {
      calls.push({ method, input });
      return read(method, input);
    },
  };
  const unexpected = () => assert.fail("summary reads must not load or mutate session state");
  registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    sessionCapabilityContext: unexpected,
    enrichSession: unexpected,
    acquireSessionOperation: unexpected,
    plugins: { broadcastEvent: unexpected },
    persistenceOutbox: { dropSession: unexpected },
    logger: { app: unexpected },
    activeTurns: new Map(),
    sessionProjects: new Map(),
  });
  const handle = handlers.get(IPC.invoke.sessionCollaboration);
  assert.equal(typeof handle, "function");
  return { handle, links: handlers.get(IPC.invoke.sessionCollaborationLinks), calls, clearHost: () => { host = null; } };
}

function rendererApi(invoke) {
  let bridge;
  load("../electron/preload/index.ts", {
    "./browser-element": load("../electron/preload/browser-element.ts", {
      electron: { ipcRenderer: { on: channel => assert.equal(channel, IPC.event.composerBrowserElement) } },
      "@asterdesk/shared/protocol": shared,
    }),
    electron: {
      contextBridge: { exposeInMainWorld: (name, value) => {
        assert.equal(name, "piDesktop");
        bridge = value;
      } },
      ipcRenderer: { invoke },
      webUtils: {},
    },
    "@asterdesk/shared": shared,
    "@asterdesk/shared/protocol": shared,
  });
  const { api } = load("../src/lib/api.ts", {
    "@asterdesk/shared": shared,
    "./composer-suggestion-message": {},
    "./builtin-command-label": { localizeBuiltinCommand: command => command },
  }, {
    window: { piDesktop: bridge },
  });
  return { api, bridge };
}

test("the renderer reaches only the summary RPC through the allowed preload channel", async () => {
  const { handle, calls } = harness();
  const { api, bridge } = rendererApi(async (channel, ...args) => {
    assert.equal(channel, IPC.invoke.sessionCollaboration);
    return { ok: true, data: await handle(...args) };
  });
  assert.equal(IPC_WHITELIST.has(IPC.invoke.sessionCollaboration), true);
  assert.equal(bridge.channels.invoke.sessionCollaboration, IPC.invoke.sessionCollaboration);
  assert.equal(await api.getSessionCollaboration("worker-session-id"), summary);
  assert.deepEqual(calls, [{
    method: "session.collaboration.status",
    input: { sessionId: "worker-session-id" },
  }]);
});

test("the summary handler rejects missing, non-string and oversized session IDs", async () => {
  const { handle, calls } = harness();
  const inputs = [
    undefined, null, {}, "worker-session-id", { sessionId: null },
    { sessionId: 42 }, { sessionId: ["worker-session-id"] },
    { sessionId: "" }, { sessionId: " \n\t " }, { sessionId: "s".repeat(257) },
  ];
  for (const input of inputs) {
    await assert.rejects(handle(input), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  assert.deepEqual(calls, []);
});

test("the handler normalizes the ID and never forwards unrelated caller fields", async () => {
  const { handle, calls } = harness();
  await handle({ sessionId: " worker-session-id ", activate: true, messageLimit: 1000 });
  assert.deepEqual(calls, [{
    method: "session.collaboration.status",
    input: { sessionId: "worker-session-id" },
  }]);
});

test("host disappearance fails without reusing an earlier summary", async () => {
  const { handle, calls, clearHost } = harness();
  assert.equal(await handle({ sessionId: summary.sessionId }), summary);
  clearHost();
  await assert.rejects(handle({ sessionId: summary.sessionId }), /host unavailable/);
  assert.equal(calls.length, 1);
});

test("missing sessions preserve the host's error instead of returning idle", async () => {
  const missing = Object.assign(new Error("Session not found"), {
    data: { errorCode: ErrorCodes.NOT_FOUND },
  });
  const { handle } = harness(async () => { throw missing; });
  await assert.rejects(handle({ sessionId: "deleted-session-id" }), (error) => error === missing);
});

test("live activity overlays durable outcomes without losing provenance", async () => {
  const stored = { ...summary, status: "completed", createdBySession: { sessionId: "parent", title: "Parent" } };
  for (const pendingToolConfirmations of [0, 1]) {
    const calls = [];
    const { handle } = harness(async () => stored, {
      call: async (method, input) => {
        calls.push({ method, input });
        return { status: { sessionId: summary.sessionId, isRunning: true, pendingToolConfirmations } };
      },
    });
    const next = await handle({ sessionId: summary.sessionId });
    assert.equal(next.status, pendingToolConfirmations ? "waiting_permission" : "running");
    assert.deepEqual(next.createdBySession, stored.createdBySession);
    assert.ok(Number.isFinite(Date.parse(next.observedAt)));
    assert.deepEqual(calls, [{ method: "agent.getStatus", input: { sessionId: summary.sessionId } }]);
  }
});

test("idle or unrelated live activity cannot replace the durable status", async () => {
  const stored = { ...summary, status: "interrupted" };
  for (const status of [
    { sessionId: summary.sessionId, isRunning: false, pendingToolConfirmations: 0 },
    { sessionId: "other-session", isRunning: true, pendingToolConfirmations: 1 },
  ]) {
    const { handle } = harness(async () => stored, { call: async () => ({ status }) });
    assert.equal(await handle({ sessionId: summary.sessionId }), stored);
  }
});

test("live read failures preserve durable outcomes and their original observation", async () => {
  for (const status of ["completed", "failed", "cancelled", "interrupted"]) {
    const stored = Object.freeze({
      ...summary,
      status,
      createdBySession: Object.freeze({ sessionId: "parent", title: "Parent" }),
    });
    const liveCalls = [];
    const { handle, calls } = harness(async () => stored, {
      call: async (method, input) => {
        liveCalls.push({ method, input });
        throw new Error("Agent runtime restarted");
      },
    });
    const next = await handle({ sessionId: summary.sessionId });
    assert.equal(next, stored, "an optional live read must not replace the durable result");
    assert.equal(next.status, status);
    assert.equal(next.observedAt, stored.observedAt, "a failed live read must not invent a fresh observation");
    assert.equal(next.createdBySession, stored.createdBySession);
    assert.equal(next.activity, undefined, "a failed live read must not invent runtime activity");
    assert.deepEqual(calls, [{ method: "session.collaboration.status", input: { sessionId: summary.sessionId } }]);
    assert.deepEqual(liveCalls, [{ method: "agent.getStatus", input: { sessionId: summary.sessionId } }]);
  }
});

test("durable read failures still reject when optional live status is also unavailable", async () => {
  const unavailable = new Error("Host read failed");
  const { handle, calls } = harness(async () => { throw unavailable; }, {
    call: async () => { throw new Error("Agent runtime restarted"); },
  });
  await assert.rejects(handle({ sessionId: summary.sessionId }), error => error === unavailable);
  assert.deepEqual(calls, [{ method: "session.collaboration.status", input: { sessionId: summary.sessionId } }]);
});

test("the renderer preserves failed Result codes and details", async () => {
  const { api } = rendererApi(async () => ({
    ok: false,
    error: { code: ErrorCodes.NOT_FOUND, message: "Session not found", details: { sessionId: "deleted" } },
  }));
  await assert.rejects(api.getSessionCollaboration("deleted"), {
    message: "Session not found",
    code: ErrorCodes.NOT_FOUND,
    details: { sessionId: "deleted" },
  });
});

test("adding a summary read does not expose arbitrary preload channels", async () => {
  let calls = 0;
  const { bridge } = rendererApi(async () => { calls += 1; });
  await assert.rejects(bridge.invoke("session.collaboration.status", { sessionId: summary.sessionId }), /IPC channel not allowed/);
  assert.equal(calls, 0);
});

test("archive IPC holds the session lock, rejects active turns and releases after host failures", async () => {
  const handlers = new Map(), calls = [], activeTurns = new Map();
  let locked = false, fail = false;
  registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async (method, input) => {
      assert.equal(locked, true); calls.push({ method, input });
      if (fail) throw Error("fixture persistence failed");
      return { sessionId: input.sessionId, archived: input.archived };
    } }),
    getSidecar: () => null, activeTurns,
    acquireSessionOperation: async id => { assert.equal(id, "worker"); assert.equal(locked, false); locked = true; return () => { locked = false; }; },
  });
  const archive = handlers.get(IPC.invoke.sessionArchive);
  const input = { sessionId: "worker", archived: true, skipPinned: true };
  assert.deepEqual(await archive(input), { sessionId: "worker", archived: true });
  assert.equal(locked, false);
  activeTurns.set("worker", {});
  await assert.rejects(archive(input), error => error.errorCode === ErrorCodes.AGENT_BUSY);
  assert.equal(calls.length, 1); assert.equal(locked, false);
  activeTurns.clear(); fail = true;
  await assert.rejects(archive(input), /persistence failed/);
  assert.equal(locked, false);
  await assert.rejects(archive({ sessionId: "native-pi:one", archived: true }), /not supported/);
  await assert.rejects(archive({}), /sessionId required/);
});

test("sidebar reads only bounded provenance through the local preload channel", async () => {
  const result = { links: [{ sessionId: "child", creatorSessionId: "parent" }] };
  const { links, calls } = harness(async () => result);
  const { api } = rendererApi(async (channel, input) => {
    assert.equal(channel, IPC.invoke.sessionCollaborationLinks);
    return { ok: true, data: await links(input) };
  });
  assert.deepEqual(await api.getSessionCollaborationLinks(["child"]), result);
  for (const input of [{}, { sessionIds: ["a"], text: true }, ...[null, "abc", [1], [""], [" a"], ["a\n1"],
    ["x".repeat(257)], Array(501).fill("id")].map(sessionIds => ({ sessionIds }))]) {
    await assert.rejects(links(input), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  await assert.rejects(links({ sessionIds: ["native-pi:one"] }), /not supported/);
  assert.deepEqual(calls, [{ method: "session.collaboration.links", input: { sessionIds: ["child"] } }]);
  const full = Array.from({ length: 500 }, (_, i) => i ? String(i) : "𐐷".repeat(256));
  for (const sessionIds of [[], full]) {
    await api.getSessionCollaborationLinks(sessionIds);
    assert.deepEqual(calls.at(-1), { method: "session.collaboration.links", input: { sessionIds } });
  }
});
