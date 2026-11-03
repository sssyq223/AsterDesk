import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import ts from "typescript";
import * as shared from "@asterdesk/shared";
import i18n from "i18next";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createInitialState } = await import("../src/stores/slices/initial-state.ts");
await i18n.init({ lng: "en", resources: { en: { translation: {
  chat: { forkPending: "Creating branch", forkTargetMissing: "Missing reply" },
  errors: { AGENT_BUSY: "Session running", sessionNotFound: "Missing session" },
} } } });
const nativeRequire = createRequire(import.meta.url);
const source = readFileSync(new URL("../electron/main/ipc/session-ipc.ts", import.meta.url), "utf8");
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const module = { exports: {} };
new Function("require", "exports", "module", output)(id => id === "@asterdesk/shared" ? shared : id.startsWith("node:") ? nativeRequire(id) : {}, module.exports, module);
const tail = { conversationLimit: 10, contentLimit: 65536, toolContentLimit: 4096, historyByteBudget: 524288, historyRecordBudget: 256 };
const row = (id) => ({ id, role: "assistant", content: "answer", status: "complete", createdAt: "2025-01-01T00:00:00Z" });
const child = (id = "child") => ({ id, title: "Branch", mode: "agent", messages: [row("child-answer")], messageStart: 750, hasMoreBefore: true });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function mainFixture() {
  const handlers = new Map(), calls = [], nativeCalls = [], activeTurns = new Map();
  let response = async () => ({ session: child() });
  module.exports.registerSessionIpc({
    registrar: { handle: (name, fn) => handlers.set(name, fn) },
    getHost: () => ({ call: async (method, input) => { calls.push([method, input]); return response(method, input); } }),
    getSidecar: () => ({ call: async (method, input) => { nativeCalls.push([method, input]); return { session: child("native-pi:child") }; } }),
    activeTurns, sessionProjects: new Map(), dataDir: "unused", persistenceOutbox: {},
    logger: { app() {} }, plugins: {}, sessionCapabilityContext: async () => ({}), enrichSession: s => s,
    acquireSessionOperation: async () => () => {}, stripWinLongPrefix: s => s,
  });
  return { calls, nativeCalls, activeTurns, respond: fn => { response = fn; }, invoke: input => handlers.get(shared.IPC.invoke.sessionFork)(input) };
}
function fixture(main = mainFixture()) {
  const toasts = [], reads = [];
  let state = { ...createInitialState(), activeSessionId: "source", messages: [row("answer")],
    sessions: [{ id: "source", title: "Source", mode: "agent" }, { id: "other", title: "Other", mode: "agent" }],
    navStack: [{ page: "chat", sessionId: "source" }], navIndex: 0,
    showToast: (message, options) => toasts.push([message, options]),
    restorePendingPlan: async () => {}, acknowledgeSessionOutcome: async () => {},
  };
  const access = { get: () => state, set: update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; } };
  const runtime = createSessionRuntime(access);
  const withoutRecordKey = (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));
  const deps = { ...access, runtime, withoutRecordKey, decorateSessions: sessions => sessions };
  const coordination = createSessionCoordination({ ...deps, untitledTaskTitle: () => "Untitled" });
  const slice = createSessionSlice({ ...deps, ...coordination, persistCurrentSidebar() {} });
  globalThis.window = { piDesktop: { invoke: async (channel, input) => {
    if (channel === shared.IPC.invoke.sessionFork) return { ok: true, data: await main.invoke(input) };
    if (channel === shared.IPC.invoke.sessionGet) { reads.push(input); return { ok: true, data: { session: child(input.id) } }; }
    if (channel === shared.IPC.invoke.assistantSnapshot) return { ok: true, data: { sessions: [] } };
    throw new Error(`Unexpected IPC ${channel}`);
  } } };
  return { main, slice, runtime, toasts, reads, state: access.get, set: access.set,
    navigate: () => { runtime.beginNavigationIntent(); access.set({ activeSessionId: "other", messages: [], error: "other session error", errorCode: "OTHER_ERROR" }); } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("same-source sidebar, message and SideAsk clicks share one deferred RPC and visible pending state", async () => {
  for (const first of ["sidebar", "message"]) {
    const f = fixture(), wait = deferred();
    f.main.respond(() => wait.promise);
    const pending = first === "sidebar" ? f.slice.forkSession("source") : f.slice.forkAssistantMessage("answer");
    assert.equal(f.state().pendingForkSessionIds.source, true);
    assert.equal(f.toasts[0][0], "Creating branch");
    await f.slice.forkSession("source");
    await f.slice.forkAssistantMessage("answer");
    assert.equal(await f.slice.sideAskAssistantMessage("answer", "why?"), false);
    await tick();
    assert.equal(f.main.calls.length, 1);
    assert.deepEqual(Object.fromEntries(Object.entries(f.main.calls[0][1]).filter(([key]) => key in tail)), tail);
    wait.resolve({ session: child() });
    await pending;
    assert.equal(f.state().activeSessionId, "child", "duplicate clicks must not supersede the first navigation intent");
    assert.deepEqual(f.state().pendingForkSessionIds, {});
    assert.deepEqual(f.state().sessionHistory.child, { messageStart: 750, hasMoreBefore: true, contentLimited: true });
    assert.deepEqual(f.runtime.sessionHistoryCache.get("child"), f.state().sessionHistory.child);
    assert.equal(f.reads.length, 0, "committing a fork must not refetch its transcript");
  }
});

test("running and missing targets provide feedback without creating children", async () => {
  const f = fixture();
  f.set({ runningSessions: { source: true } });
  await f.slice.forkSession("source");
  await f.slice.forkAssistantMessage("answer");
  assert.deepEqual(f.toasts.map(([text]) => text), ["Session running", "Session running"]);
  f.set({ runningSessions: {} });
  await f.slice.forkSession("missing");
  await f.slice.forkAssistantMessage("missing");
  assert.equal(f.toasts.at(-1)[0], "Missing reply");
  assert.equal(f.main.calls.length, 0);
  assert.deepEqual(f.state().pendingForkSessionIds, {});
});

test("RPC failure releases the source claim and a later click can retry", async () => {
  for (const entry of ["sidebar", "message"]) {
    const f = fixture(), wait = deferred();
    f.main.respond(() => wait.promise);
    const start = () => entry === "sidebar" ? f.slice.forkSession("source") : f.slice.forkAssistantMessage("answer");
    const pending = start();
    await tick();
    wait.reject(new Error("disk unavailable"));
    await pending;
    assert.equal(f.toasts.at(-1)[0], "disk unavailable");
    assert.equal(f.toasts.at(-1)[1].variant, "error");
    assert.deepEqual(f.state().pendingForkSessionIds, {});
    f.main.respond(async () => ({ session: child() }));
    await start();
    assert.equal(f.main.calls.length, 2);
    assert.equal(f.state().activeSessionId, "child");
  }
});

test("navigation during a fork retains the child and page boundaries without stealing the view", async () => {
  for (const entry of ["sidebar", "message"]) {
    const f = fixture(), wait = deferred();
    f.main.respond(() => wait.promise);
    const pending = entry === "sidebar" ? f.slice.forkSession("source") : f.slice.forkAssistantMessage("answer");
    await tick();
    f.navigate();
    const stack = f.state().navStack;
    wait.resolve({ session: child() });
    await pending;
    assert.equal(f.state().activeSessionId, "other");
    assert.equal(f.state().error, "other session error");
    assert.equal(f.state().errorCode, "OTHER_ERROR");
    assert.equal(f.state().sessions[0].id, "child");
    assert.equal(f.state().navStack, stack);
    assert.equal(f.state().sessionHistory.child.messageStart, 750);
    await f.slice.selectSession("child");
    assert.equal(f.reads.length, 1);
    assert.deepEqual(f.reads[0], { id: "child", ...tail }, "later selection only revalidates a bounded tail, never full history");
    assert.equal(f.state().sessionHistory.child.hasMoreBefore, true);
  }
});

test("settling one source does not clear another source's in-flight claim", async () => {
  const f = fixture(), first = deferred(), second = deferred();
  f.main.respond((_method, input) => input.sessionId === "source" ? first.promise : second.promise);
  const a = f.slice.forkSession("source");
  const b = f.slice.forkSession("other");
  await tick();
  first.resolve({ session: child("first") });
  await a;
  assert.deepEqual(f.state().pendingForkSessionIds, { other: true });
  assert.equal(f.state().activeSessionId, "source");
  second.resolve({ session: child("second") });
  await b;
  assert.deepEqual(f.state().pendingForkSessionIds, {});
  assert.equal(f.state().activeSessionId, "second");
});

test("Main keeps native fork parameters unchanged and reports host busy races", async () => {
  const main = mainFixture();
  await main.invoke({ sessionId: "native-pi:source", title: " Branch ", throughMessageId: "answer" });
  assert.deepEqual(main.nativeCalls, [["native.session.fork", { id: "native-pi:source", title: "Branch", throughMessageId: "answer" }]]);
  assert.deepEqual(main.calls, []);
  main.activeTurns.set("source", "turn");
  await assert.rejects(main.invoke({ sessionId: "source" }), error => error.errorCode === "AGENT_BUSY");
  main.activeTurns.clear();
  main.respond(async () => { throw Object.assign(new Error("busy"), { data: { errorCode: "CONFLICT" } }); });
  const f = fixture(main);
  await f.slice.forkSession("source");
  assert.equal(f.toasts.at(-1)[0], "Session running");
  assert.deepEqual(f.state().pendingForkSessionIds, {});
});
