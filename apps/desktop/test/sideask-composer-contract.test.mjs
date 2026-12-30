import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { createWorkPanelSlice } = await import("../src/stores/slices/work-panel-slice.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createSessionCoordination } = await import("../src/stores/runtime/session-coordination.ts");
const { createInitialState } = await import("../src/stores/slices/initial-state.ts");
const { api } = await import("../src/lib/api.ts");
const attachment = { path: "D:/project/diagram.png", name: "diagram.png", kind: "image", mimeType: "image/png" };
const answer = { id: "answer", role: "assistant", content: "Answer", status: "complete" };
const relation = { sessionId: "parent", messageId: "answer", question: "original" };
const deferred = () => Promise.withResolvers();

function fixture(t, withChild = true) {
  const parent = { id: "parent", title: "Parent", mode: "goal", providerId: "parent-provider", modelId: "parent-model", thinkingLevel: "high", permissionMode: "auto", fastMode: false };
  const child = { id: "child", title: "Child", mode: "agent", providerId: "child-provider", modelId: "child-model", thinkingLevel: "low", permissionMode: "ask", fastMode: true, sideAskParent: relation };
  const toasts = [];
  let state = { ...createInitialState(), activeSessionId: "parent", mode: "goal", messages: [answer], sessions: withChild ? [parent, child] : [parent], workPanelOpen: true, workPanelTabs: [{ id: "sideask", kind: "sideask" }], activeWorkPanelTabId: "sideask", sideAskPanelTarget: { sessionId: "parent", messageId: "answer", ...(withChild ? { childId: "child" } : {}) }, showToast: (message, options) => toasts.push([message, options]) };
  const access = { get: () => state, set: patch => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; } };
  const runtime = createSessionRuntime(access);
  const deps = { ...access, runtime,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
    decorateSessions: sessions => sessions,
    untitledTaskTitle: () => "Untitled", isDefaultSessionTitle: () => false,
    triggerAutoTitleSummarization: async () => {},
    viewingSessionIdForPrompt: () => null,
    promptAttachmentsFromDraft: refs => refs.map(({ path, name, kind, mimeType }) => ({ path, name, kind, ...(mimeType ? { mimeType } : {}) })),
    messageErrorFromUnknown: error => ({ code: error.code ?? "INTERNAL_ERROR", message: error.message, retriable: false }),
    assistantErrorMessage: error => ({ id: "error", role: "assistant", content: error.message, error }),
  };
  const coordination = createSessionCoordination(deps);
  access.set({ ...createSessionSlice({ ...deps, ...coordination, persistCurrentSidebar() {} }), ...createQueueSlice({ ...deps, ...coordination }), ...createWorkPanelSlice({ ...access, isSessionSelectionPending: () => false }) });
  t.mock.method(api, "forkSession", async () => ({ session: { ...child, messages: [] } }));
  t.mock.method(api, "prompt", async () => ({ accepted: true, turnId: "turn" }));
  t.mock.method(api, "configureSession", async (id, config) => ({ session: { ...access.get().sessions.find(row => row.id === id), ...config } }));
  return { ...access, runtime, parent, child, toasts };
}

test("child configuration defaults to child mode and never changes parent or global mode", async t => {
  const f = fixture(t);
  await f.get().configureSideAsk("child", { modelId: "next" });
  const [id, config] = api.configureSession.mock.calls[0].arguments;
  assert.equal(id, "child");
  assert.equal(config.mode, "agent");
  assert.equal(config.thinkingLevel, "low");
  assert.equal(config.modelId, "next");
  assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
  assert.equal(f.get().mode, "goal");
  assert.equal(f.get().sessions[1].permissionMode, "ask");
  assert.equal(f.get().sessions[1].fastMode, true);
  for (const mode of ["plan", "goal", "agent"]) {
    await f.get().configureSideAsk("child", { mode });
    assert.equal(f.get().sessions[1].mode, mode);
    assert.equal(f.get().mode, "goal");
    assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
  }
});

test("running child mode changes retain the existing deferred configuration policy", async t => {
  const f = fixture(t);
  f.set({ runningSessions: { child: true } });
  await f.get().configureSideAsk("child", { mode: "plan" });
  assert.equal(api.configureSession.mock.calls.length, 0);
  assert.equal(f.runtime.pendingSessionConfigurations.get("child").mode, "plan");
  assert.equal(f.get().sessions[1].mode, "plan");
  assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
});

test("configuration honors task slots and pending plans and exposes API failures", async t => {
  const f = fixture(t);
  f.set({ taskSlots: { child: { kind: "plan" } } });
  await f.get().configureSideAsk("child", { mode: "goal" });
  assert.equal(api.configureSession.mock.calls.length, 0);
  assert.equal(f.toasts.at(-1)[1].variant, "warning");
  f.set({ taskSlots: {}, pendingPlans: { child: { status: "pending" } } });
  await f.get().configureSideAsk("child", { mode: "plan" });
  assert.equal(api.configureSession.mock.calls.length, 0);
  f.set({ pendingPlans: {} });
  t.mock.method(api, "configureSession", async () => { throw new Error("save failed"); });
  await assert.rejects(f.get().configureSideAsk("child", { mode: "plan" }), /save failed/);
  await assert.rejects(f.get().configureSideAsk("parent", { mode: "agent" }));
  assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
});

test("first fork forwards attachments and the unmodified question to its captured child after navigation", async t => {
  const f = fixture(t, false);
  const wait = deferred();
  t.mock.method(api, "forkSession", () => wait.promise);
  const question = "  Explain this image?\n";
  const sending = f.get().sideAskAssistantMessage("answer", question, "selected", "display", { attachments: [attachment] });
  f.set({ activeSessionId: "elsewhere", sideAskPanelTarget: null, messages: [] });
  wait.resolve({ session: { ...f.child, messages: [] } });
  assert.equal(await sending, true);
  assert.equal(api.prompt.mock.calls.length, 1);
  const request = api.prompt.mock.calls[0].arguments[0];
  assert.equal(request.sessionId, "child");
  assert.equal(request.content, question);
  assert.deepEqual(request.attachments, [attachment]);
  assert.equal(f.get().activeSessionId, "elsewhere");
  assert.equal(f.get().sideAskPanelTarget, null);
  assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
});

test("existing-child continuation sends attachments without another fork or parent message", async t => {
  const f = fixture(t);
  const original = f.get().messages;
  assert.equal(await f.get().sideAskAssistantMessage("answer", "next?", undefined, undefined, { attachments: [attachment] }), true);
  assert.equal(api.forkSession.mock.calls.length, 0);
  const request = api.prompt.mock.calls[0].arguments[0];
  assert.equal(request.sessionId, "child");
  assert.equal(request.content, "next?");
  assert.deepEqual(request.attachments, [attachment]);
  assert.equal(f.get().messages, original);
});

test("first-send admission failure remains observable and retries the durable child", async t => {
  const f = fixture(t, false);
  const failure = Object.assign(new Error("host unavailable"), { code: "HOST_UNAVAILABLE" });
  t.mock.method(api, "prompt", async () => { throw failure; });
  assert.equal(await f.get().sideAskAssistantMessage("answer", "question", undefined, undefined, { attachments: [attachment] }), false);
  assert.equal(f.get().sideAskPanelTarget.childId, "child");
  assert.equal(f.get().latestTurnResults.child.errorCode, "HOST_UNAVAILABLE");
  t.mock.method(api, "prompt", async () => ({ accepted: true, turnId: "retry" }));
  assert.equal(await f.get().sideAskAssistantMessage("answer", "question", undefined, undefined, { attachments: [attachment] }), true);
  assert.equal(api.forkSession.mock.calls.length, 1);
});
// Config ACKs and attachment conversion run through real store/coordination wiring.
test("a delayed child configuration acknowledgement never updates a newly visible parent", async t => {
  const f = fixture(t), wait = deferred();
  t.mock.method(api, "configureSession", (id, config) => {
    assert.equal(id, "child");
    return wait.promise.then(() => ({ session: { ...f.child, ...config } }));
  });
  const saving = f.get().configureSideAsk("child", { mode: "plan", providerId: "next-provider", modelId: "next-model", thinkingLevel: "high" });
  f.set({ activeSessionId: "elsewhere", mode: "agent" });
  wait.resolve();
  await saving;
  assert.equal(f.get().activeSessionId, "elsewhere");
  assert.equal(f.get().mode, "agent");
  assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
  const child = f.get().sessions.find(row => row.id === "child");
  assert.equal(child.mode, "plan");
  assert.equal(child.providerId, "next-provider");
  assert.equal(child.modelId, "next-model");
  assert.equal(child.thinkingLevel, "high");
});

test("continuation forwards file and image attachments and rejects a stale child relation", async t => {
  const f = fixture(t);
  const file = { path: "D:/project/notes.txt", name: "notes.txt", kind: "file" };
  assert.equal(await f.get().sideAskAssistantMessage("answer", "  files?\n", undefined, undefined, { attachments: [file, attachment] }), true);
  assert.deepEqual(api.prompt.mock.calls[0].arguments[0].attachments, [file, attachment]);
  assert.equal(api.prompt.mock.calls[0].arguments[0].content, "  files?\n");
  f.set({ sideAskPanelTarget: { sessionId: "parent", messageId: "answer", childId: "parent" } });
  assert.equal(await f.get().sideAskAssistantMessage("answer", "do not send"), false);
  assert.equal(api.prompt.mock.calls.length, 1);
  assert.equal(api.forkSession.mock.calls.length, 0);
  assert.equal(f.toasts.at(-1)[1].variant, "error");
});
for (const withChild of [true, false]) {
  test(`${withChild ? "continuation" : "first fork"} returns false on rejected queue admission without changing the parent`, async t => {
    const f = fixture(t, withChild);
    const messages = f.get().messages;
    const wait = deferred();
    const question = "  queued image?\n";
    f.set({ runningSessions: { child: true } });
    const admission = deferred();
    t.mock.method(api, "queuePrompt", () => { admission.resolve(); return wait.promise; });
    const sending = f.get().sideAskAssistantMessage("answer", question, undefined, undefined, { attachments: [attachment] });
    await admission.promise;
    const request = api.queuePrompt.mock.calls[0].arguments[0];
    assert.equal(request.sessionId, "child");
    assert.equal(request.content, question);
    assert.deepEqual(request.attachments, [attachment]);
    wait.reject(Object.assign(new Error("queue unavailable"), { code: "HOST_UNAVAILABLE" }));
    assert.equal(await sending, false);
    assert.equal(api.prompt.mock.calls.length, 0);
    assert.equal(api.forkSession.mock.calls.length, withChild ? 0 : 1);
    assert.deepEqual(f.get().queuedPrompts.child ?? [], []);
    assert.equal(f.toasts.at(-1)[1].variant, "error");
    assert.equal(f.get().messages, messages);
    assert.equal(f.get().activeSessionId, "parent");
    assert.equal(f.get().mode, "goal");
    assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
  });
}

for (const close of [true, false]) {
  test(`first-child materialization ${close ? "does not retarget a closed tab" : "preserves a hidden tab"}`, async t => {
    const f = fixture(t, false), wait = deferred();
    const target = f.get().sideAskPanelTarget;
    t.mock.method(api, "forkSession", () => wait.promise);
    const sending = f.get().sideAskAssistantMessage("answer", "question");
    if (close) f.get().closeWorkPanelTab("sideask");
    else f.get().collapseWorkPanel();
    const tabs = f.get().workPanelTabs;
    wait.resolve({ session: { ...f.child, messages: [] } });
    assert.equal(await sending, true);
    assert.equal(f.get().workPanelTabs, tabs);
    assert.equal(f.get().activeSessionId, "parent");
    if (close) {
      assert.equal(f.get().sideAskPanelTarget, target);
      assert.equal(f.get().workPanelTabs.some(tab => tab.kind === "sideask"), false);
    } else {
      assert.equal(f.get().sideAskPanelTarget.childId, "child");
      assert.equal(f.get().workPanelOpen, false);
      assert.equal(f.get().workPanelTabs.some(tab => tab.kind === "sideask"), true);
    }
    assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
  });
}
for (const configure of [true, false]) {
  test(`first ${configure ? "configuration" : "upload preparation"} materializes the source snapshot without a prompt`, async t => {
    const f = fixture(t, false);
    const target = { ...f.get().sideAskPanelTarget, selectedText: "selected source", displayQuestion: "source label" };
    f.set({ sideAskPanelTarget: target });
    const messages = f.get().messages;
    const relation = { sessionId: "parent", messageId: "answer", question: "", title: "Parent", selectedText: "selected source", displayQuestion: "source label" };
    t.mock.method(api, "forkSession", async () => ({ session: { ...f.child, sideAskParent: relation, messages: [...messages] } }));
    await f.get().configureSideAsk("parent", configure ? { mode: "plan", providerId: "initial-provider", modelId: "initial-model", thinkingLevel: "high" } : undefined);
    assert.deepEqual(api.forkSession.mock.calls[0].arguments.slice(2), ["answer", relation]);
    assert.equal(api.prompt.mock.calls.length, 0);
    assert.equal(f.get().sideAskPanelTarget.childId, "child");
    assert.deepEqual(f.get().sessionMeta.child.sideAskParent, relation);
    if (configure) {
      assert.equal(f.get().sessions.find(row => row.id === "child").mode, "plan");
      assert.deepEqual(api.configureSession.mock.calls[0].arguments, ["child", { mode: "plan", providerId: "initial-provider", modelId: "initial-model", thinkingLevel: "high" }]);
    }
    const question = "  raw first question\n";
    assert.equal(await f.get().sideAskAssistantMessage("answer", question, undefined, undefined, { attachments: [attachment] }), true);
    assert.equal(api.forkSession.mock.calls.length, 1);
    assert.equal(api.prompt.mock.calls[0].arguments[0].sessionId, "child");
    assert.equal(api.prompt.mock.calls[0].arguments[0].content, question);
    assert.deepEqual(api.prompt.mock.calls[0].arguments[0].attachments, [attachment]);
    assert.equal(f.get().messages, messages);
    assert.equal(f.get().activeSessionId, "parent");
    assert.equal(f.get().mode, "goal");
    assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
  });
}

test("configuration, upload preparation and first send share one pending materialization", async t => {
  const f = fixture(t, false), wait = deferred();
  t.mock.method(api, "forkSession", () => wait.promise);
  const configuring = f.get().configureSideAsk("parent", { mode: "plan" });
  const uploading = f.get().configureSideAsk("parent");
  const sending = f.get().sideAskAssistantMessage("answer", "  unchanged\n");
  assert.equal(api.forkSession.mock.calls.length, 1);
  assert.equal(f.get().pendingForkSessionIds.parent, true);
  wait.resolve({ session: { ...f.child, messages: [] } });
  await Promise.all([configuring, uploading]);
  assert.equal(await sending, true);
  assert.equal(api.forkSession.mock.calls.length, 1);
  assert.equal(api.prompt.mock.calls.length, 1);
  assert.equal(api.prompt.mock.calls[0].arguments[0].content, "  unchanged\n");
  assert.equal(api.prompt.mock.calls[0].arguments[0].sessionId, "child");
  assert.equal(f.get().pendingForkSessionIds.parent, undefined);
});

for (const action of ["close", "hide", "reopen"]) {
  test(`pending first configuration honors ${action} ownership`, async t => {
    const f = fixture(t, false), wait = deferred();
    const owner = f.get().sideAskPanelTarget;
    t.mock.method(api, "forkSession", () => wait.promise);
    const configuring = f.get().configureSideAsk("parent", { modelId: "initial-model" });
    if (action === "hide") f.get().collapseWorkPanel();
    else {
      f.get().closeWorkPanelTab("sideask");
      if (action === "reopen") f.get().openWorkPanelTab({ id: "sideask", kind: "sideask" });
    }
    const tabs = f.get().workPanelTabs;
    wait.resolve({ session: { ...f.child, messages: [] } });
    await configuring;
    assert.equal(f.get().workPanelTabs, tabs);
    assert.equal(api.prompt.mock.calls.length, 0);
    assert.equal(f.get().activeSessionId, "parent");
    if (action === "hide") {
      assert.equal(f.get().sideAskPanelTarget.childId, "child");
      assert.equal(f.get().workPanelOpen, false);
    } else {
      assert.equal(f.get().sideAskPanelTarget, owner);
      assert.equal(f.get().sideAskPanelTarget.childId, undefined);
      assert.equal(f.get().workPanelTabs.length, action === "close" ? 0 : 1);
    }
  });
}

test("initial materialization failure rejects observably, releases ownership and permits retry", async t => {
  const f = fixture(t, false);
  const error = Object.assign(new Error("host unavailable"), { code: "HOST_UNAVAILABLE" });
  t.mock.method(api, "forkSession", async () => { throw error; });
  await assert.rejects(f.get().configureSideAsk("parent"), /host unavailable/);
  assert.equal(api.prompt.mock.calls.length, 0);
  assert.equal(f.toasts.at(-1)[1].variant, "error");
  assert.equal(f.get().pendingForkSessionIds.parent, undefined);
  assert.equal(f.get().sideAskPanelTarget.childId, undefined);
  t.mock.method(api, "forkSession", async () => ({ session: { ...f.child, messages: [] } }));
  await f.get().configureSideAsk("parent");
  assert.equal(f.get().sideAskPanelTarget.childId, "child");
});

for (const invalid of ["streaming", "missing", "wrong-owner"]) {
  test(`initial materialization rejects a ${invalid} source without a fork or prompt`, async t => {
    const f = fixture(t, false);
    if (invalid === "streaming") f.set({ messages: [{ ...f.get().messages[0], status: "streaming" }] });
    if (invalid === "missing") f.set({ messages: [] });
    if (invalid === "wrong-owner") f.set({ sideAskPanelTarget: { sessionId: "elsewhere", messageId: "answer" } });
    await assert.rejects(f.get().configureSideAsk("parent"));
    assert.equal(api.forkSession.mock.calls.length, 0);
    assert.equal(api.prompt.mock.calls.length, 0);
    assert.equal(f.get().activeSessionId, "parent");
    assert.deepEqual(f.get().sessions, [f.parent]);
  });
}

test("existing child can be configured without a visible source tab", async t => {
  const f = fixture(t);
  f.set({ workPanelTabs: [], workPanelOpen: false, sideAskPanelTarget: null, activeSessionId: "elsewhere" });
  await f.get().configureSideAsk("child", { mode: "plan" });
  assert.equal(api.forkSession.mock.calls.length, 0);
  assert.equal(api.prompt.mock.calls.length, 0);
  assert.equal(api.configureSession.mock.calls[0].arguments[0], "child");
  assert.equal(f.get().activeSessionId, "elsewhere");
  assert.equal(f.get().mode, "goal");
});
test("initial materialization exposes the existing running-parent host refusal", async t => {
  const f = fixture(t, false);
  f.set({ runningSessions: { parent: true }, isRunning: true });
  t.mock.method(api, "forkSession", async () => {
    throw Object.assign(new Error("Cannot fork a running session"), { errorCode: "AGENT_BUSY" });
  });
  await assert.rejects(f.get().configureSideAsk("parent"), /Cannot fork a running session/);
  assert.equal(api.forkSession.mock.calls[0].arguments[2], "answer");
  assert.equal(api.forkSession.mock.calls[0].arguments[3].question, "");
  assert.equal(api.prompt.mock.calls.length, 0);
  assert.equal(f.get().sideAskPanelTarget.childId, undefined);
  assert.equal(f.get().pendingForkSessionIds.parent, undefined);
  assert.equal(f.toasts.at(-1)[1].variant, "error");
  assert.equal(f.get().runningSessions.parent, true);
  assert.deepEqual(f.get().sessions, [f.parent]);
});

test("a first send waits for its initial child configuration acknowledgement", async t => {
  const f = fixture(t, false), configured = deferred(), request = deferred();
  t.mock.method(api, "configureSession", (id, config) => {
    request.resolve();
    return configured.promise.then(() => ({ session: { ...f.child, ...config } }));
  });
  const configuring = f.get().configureSideAsk("parent", { mode: "plan", modelId: "selected-model" });
  const sending = f.get().sideAskAssistantMessage("answer", "use selected configuration");
  await request.promise;
  // Drain runnable work while the explicitly gated configuration remains pending.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.prompt.mock.calls.length, 0);
  configured.resolve();
  await configuring;
  assert.equal(await sending, true);
  assert.equal(api.prompt.mock.calls[0].arguments[0].sessionId, "child");
  assert.equal(f.get().sessions.find(row => row.id === "child").modelId, "selected-model");
});
test("queued initial configuration retains its captured child when the source target changes", async t => {
  const f = fixture(t, false), fork = deferred();
  t.mock.method(api, "forkSession", () => fork.promise);
  const first = f.get().configureSideAsk("parent", { mode: "plan" });
  const second = f.get().configureSideAsk("parent", { thinkingLevel: "high" });
  const next = { sessionId: "parent", messageId: "next-answer" };
  f.set({ sideAskPanelTarget: next, messages: [{ ...answer, id: "next-answer" }] });
  fork.resolve({ session: { ...f.child, messages: [] } });
  await Promise.all([first, second]);
  assert.equal(api.forkSession.mock.calls.length, 1);
  assert.deepEqual(api.configureSession.mock.calls.map(call => call.arguments[0]), ["child", "child"]);
  const child = f.get().sessions.find(row => row.id === "child");
  assert.equal(child.mode, "plan");
  assert.equal(child.thinkingLevel, "high");
  assert.equal(f.get().sideAskPanelTarget, next);
  assert.equal(api.prompt.mock.calls.length, 0);
});

test("a failed initial configuration retains the send draft and never dispatches a prompt", async t => {
  const f = fixture(t, false), configured = deferred(), request = deferred();
  t.mock.method(api, "configureSession", () => { request.resolve(); return configured.promise; });
  const configuring = f.get().configureSideAsk("parent", { modelId: "unavailable-model" });
  const sending = f.get().sideAskAssistantMessage("answer", "retain this", undefined, undefined, { attachments: [attachment] });
  const rejected = assert.rejects(configuring, /model unavailable/);
  await request.promise;
  configured.reject(new Error("model unavailable"));
  await rejected;
  assert.equal(await sending, false);
  assert.equal(api.prompt.mock.calls.length, 0);
  assert.equal(f.get().sideAskPanelTarget.childId, "child");
  assert.deepEqual(f.get().sessions.find(row => row.id === "parent"), f.parent);
});