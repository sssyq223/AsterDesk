import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { api } = await import("../src/lib/api.ts");
const { upsertLiveSessionMessage } = await import("../src/lib/session-transcript.ts");

const { default: i18n } = await import("i18next");
const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
const realQueuePrompt = api.queuePrompt;
const realRemoveQueuedPrompt = api.removeQueuedPrompt;

function fixture(optimisticIds = new Set()) {
  const draft = { text: "selected with attachment", fileReferences: [{ kind: "image", path: "x.png", name: "x.png", inlineData: "YWJj" }] };
  const toasts = [];
  const transcriptOps = [];
  let state = {
    activeSessionId: "s1", pendingPlans: {}, agentStatuses: { s1: { currentTurnId: "old" } },
    queuedPrompts: { s1: [{ id: "q1", sessionId: "s1", content: "selected", draft, createdAt: 1 }] },
    runningSessions: { s1: true }, sessions: [{ id: "s1" }], messages: [], showToast(message) { toasts.push(message); },
  };
  const deps = {
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    runtime: {
      submittedComposerDrafts: new Map(), sessionTranscriptCache: new Map(),
      optimisticUserMessageIds() { return optimisticIds; },
      insertOptimisticUserMessage(_session, message) { transcriptOps.push(["insert", message.id]); state.messages = upsertLiveSessionMessage(state.messages, message); },
      retractOptimisticUserMessage(_session, message) { transcriptOps.push(["retract", message.id]); state.messages = state.messages.filter((row) => row !== message); },
      forgetOptimisticUserMessage(_session, id) { transcriptOps.push(["forget", id]); },
    },
    withoutRecordKey: (record = {}, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
    isDefaultSessionTitle: () => false,
    triggerAutoTitleSummarization: async () => {},
    viewingSessionIdForPrompt: () => null,
    promptAttachmentsFromDraft: (refs) => refs,
    messageErrorFromUnknown: (error) => ({ code: error.code ?? "INTERNAL_ERROR", message: error.message ?? String(error), retriable: false }),
    assistantErrorMessage: (error) => ({ id: "error", role: "assistant", content: error.message }),
  };
  const slice = createQueueSlice(deps);
  state = { ...state, ...slice };
  api.listQueuedPrompts = async () => { throw new Error("refresh unavailable"); };
  api.abort = api.stop = async () => { assert.fail("immediate must never stop or abort"); };
  return { get: () => state, slice, draft, toasts, transcriptOps, deps };
}

test("selected non-head row appears optimistically, echoes dedupe by ID, duplicate clicks coalesce", async () => {
  const { get, slice, draft } = fixture();
  get().queuedPrompts.s1.unshift({ id: "ordinary", sessionId: "s1", content: "ordinary", draft, createdAt: 0 });
  let finish, calls = 0;
  api.prioritizeQueuedPrompt = async (id, expected) => {
    calls++;
    assert.equal(id, "q1"); assert.equal(expected, "old");
    await new Promise((resolve) => { finish = resolve; });
    return { delivery: "steered" };
  };
  const sending = slice.sendQueuedNow("q1");
  assert.equal(get().messages[0].id, "q1");
  assert.equal(get().messages[0].steering, true);
  assert.equal(get().queuedPrompts.s1[1].sendingNow, true);
  await slice.sendQueuedNow("q1");
  assert.equal(calls, 1);
  const echo = { ...get().messages[0], content: "selected" };
  get().messages = upsertLiveSessionMessage(get().messages, echo);
  finish(); await sending;
  assert.equal(get().messages.length, 1);
  assert.deepEqual(get().queuedPrompts.s1.map((row) => row.id), ["ordinary"]);
  assert.equal(get().agentStatuses.s1.currentTurnId, "old");
});

test("send failure retracts optimistic row and retains original attachments for retry despite refresh failure", async () => {
  const { get, slice, draft } = fixture();
  api.prioritizeQueuedPrompt = async () => { throw new Error("steer failed"); };
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 0);
  assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
  assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
  api.prioritizeQueuedPrompt = async () => ({ delivery: "steered" });
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 1);
});

test("two failed acknowledgements preserve the confirmed echo during and after retry", async () => {
  const { get, slice, draft } = fixture();
  let calls = 0, echo;
  api.prioritizeQueuedPrompt = async () => {
    calls++;
    if (calls === 1) {
      echo = { ...get().messages[0], content: "confirmed steering", status: "complete" };
      get().messages = upsertLiveSessionMessage(get().messages, echo);
    } else {
      assert.strictEqual(get().messages[0], echo, "retry must not overwrite the confirmed object");
    }
    throw new Error("acknowledgement lost");
  };
  await slice.sendQueuedNow("q1");
  assert.strictEqual(get().messages[0], echo);
  await slice.sendQueuedNow("q1");
  assert.equal(calls, 2);
  assert.equal(get().messages.length, 1);
  assert.strictEqual(get().messages[0], echo);
  assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
  assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
  assert.equal(get().agentStatuses.s1.currentTurnId, "old");
});

test("accepted steering with persistence cleanup failure keeps echo and original retryable row", async () => {
  const { get, slice, draft, toasts } = fixture();
  api.prioritizeQueuedPrompt = async () => ({ delivery: "steered", cleanupPending: true });
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 1);
  assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
  assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
  assert.equal(toasts.length, 1);
  api.prioritizeQueuedPrompt = async () => ({ delivery: "steered" });
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 1);
  assert.equal(get().queuedPrompts.s1?.length ?? 0, 0);
});

test("turn-ended/missing-ID fallback asks the Host to resolve the turn and reports a retained row", async () => {
  const { get, slice, toasts } = fixture();
  get().agentStatuses = {};
  // An unknown turn id must be sent as `undefined` ("resolve it yourself"), not
  // `null` ("there is no turn"): otherwise the Host parks the row at the queue
  // head and Ctrl+Enter silently fails to send the first queued message.
  api.prioritizeQueuedPrompt = async (_id, expected) => {
    assert.equal(expected, undefined);
    return { delivery: "queued" };
  };
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 0, "queued fallback has no ordinary transcript bubble");
  assert.equal(get().queuedPrompts.s1[0].presentedInTranscript, false);
  assert.equal(get().queuedPrompts.s1.length, 1);
  assert.equal(get().queuedPrompts.s1[0].priority, undefined);
  assert.equal(toasts.length, 1);
});

test("busy Ctrl+Enter steers directly; ordinary Enter queues durably and queue failure keeps draft", async () => {
  const { get, slice, draft } = fixture();
  let steers = 0, pushes = 0;
  api.queuePrompt = async (request) => {
    assert.deepEqual(request.attachments, draft.fileReferences);
    return { ...request, id: `accepted-${++pushes}`, position: 2, createdAt: new Date().toISOString() };
  };
  api.steer = async (request) => {
    steers++;
    assert.equal(request.expectedTurnId, "old");
    assert.deepEqual(request.attachments, draft.fileReferences);
  };
  assert.equal(await slice.sendPrompt("immediate", draft, undefined, true), true);
  assert.equal(steers, 1);
  assert.equal(pushes, 0);
  assert.equal(get().messages[0].content, "immediate");
  assert.equal(await slice.sendPrompt("ordinary", draft), true);
  assert.equal(steers, 1);
  assert.equal(pushes, 1);
  api.queuePrompt = async () => { throw new Error("queue write failed"); };
  assert.equal(await slice.sendPrompt("not accepted", draft), false);
  assert.equal(draft.fileReferences[0].inlineData, "YWJj");
});

test("a running command accepts both Ctrl+Enter drafts before the first receipt", async () => {
  const { get, slice } = fixture();
  get().messages = [{ id: "command", role: "tool", toolName: "Bash", toolStatus: "running" }];
  const original = api.steer;
  const calls = [];
  api.steer = (request) => new Promise(resolve => calls.push({ request, resolve }));
  try {
    const first = slice.sendPrompt("first", undefined, undefined, true);
    const second = slice.sendPrompt("second", undefined, undefined, true);
    assert.deepEqual(calls.map(({ request }) => [request.expectedTurnId, request.content]),
      [["old", "first"], ["old", "second"]]);
    assert.deepEqual(get().messages.filter(row => row.steering).map(row => row.content), ["first","second"]);
    assert.notEqual(calls[0].request.messageId, calls[1].request.messageId);
    calls.forEach(call => call.resolve({ accepted: true, turnId: "old" }));
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(get().messages.find(row => row.id === "command").toolStatus, "running");
  } finally { api.steer = original; }
});

test("busy Ctrl+Enter falls back to immediate queue admission while reconnect has no turn id", async () => {
  const { get, slice, draft } = fixture();
  get().agentStatuses = {};
  get().queuedPrompts = {};
  get().runningSessions = { s1: true };
  let queued;
  api.queuePrompt = async (request) => {
    queued = request;
    return { ...request, id: "accepted-reconnect", position: 0, createdAt: new Date().toISOString() };
  };
  api.steer = async () => { assert.fail("reconnect without a turn id must not steer"); };
  api.prioritizeQueuedPrompt = async () => ({ delivery: "queued" });
  assert.equal(await slice.sendPrompt("reconnect message", draft, undefined, true), true);
  assert.equal(queued.content, "reconnect message");
  assert.equal(get().messages.length, 0);
  assert.equal(get().queuedPrompts.s1[0].content, "reconnect message");
  assert.equal(get().queuedPrompts.s1[0].presentedInTranscript, false);
});

test("Ctrl+Enter dispatches an admitted queue head instead of leaving position zero queued", async () => {
  const { get, slice, draft } = fixture();
  get().agentStatuses = {};
  get().queuedPrompts = {};
  let prioritized;
  api.queuePrompt = async (request) => ({
    ...request,
    id: "accepted-head",
    position: 0,
    createdAt: new Date().toISOString(),
  });
  api.prioritizeQueuedPrompt = async (id, expectedTurnId) => {
    prioritized = { id, expectedTurnId };
    return { delivery: "steered" };
  };
  assert.equal(await slice.sendPrompt("head message", draft, undefined, true), true);
  assert.deepEqual(prioritized, { id: "accepted-head", expectedTurnId: undefined });
  assert.equal(get().queuedPrompts.s1?.length ?? 0, 0);
  assert.equal(get().messages[0].content, "head message");
});

test("idle Ctrl+Enter uses normal prompt with attachments, no steering", async () => {
  const { get, slice, draft } = fixture();
  get().runningSessions = {}; get().queuedPrompts = {};
  const prompts = [];
  api.prompt = async (request) => { prompts.push(request); return { accepted: true, turnId: "new" }; };
  api.queuePrompt = async () => { assert.fail("idle must not enqueue"); };
  api.prioritizeQueuedPrompt = async () => { assert.fail("idle must not steer"); };
  assert.equal(await slice.sendPrompt("idle immediate", draft, undefined, true), true);
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].attachments, draft.fileReferences);
});

test("pending transcript saves restore the draft without adding an error to the failed turn", async () => {
  const { get, slice, draft, toasts } = fixture();
  const previous = { id: "failure", role: "assistant", status: "error", content: "" };
  const result = { status: "failed", turnId: "old", finishedAt: 10 };
  Object.assign(get(), { runningSessions: {}, queuedPrompts: {}, messages: [previous],
    latestTurnResults: { s1: result }, sessionOutcomes: { s1: "failed" } });
  api.prompt = async () => {
    throw Object.assign(new Error("pending"), { code: "APP_DEGRADED", details: { sessionPersistencePending: true } });
  };
  assert.equal(await slice.sendPrompt("Continue", draft), false);
  assert.deepEqual(get().messages, [previous]);
  assert.deepEqual(get().latestTurnResults.s1, result);
  assert.equal(get().sessionOutcomes.s1, "failed");
  assert.equal(get().runningSessions.s1, false);
  assert.deepEqual(toasts, [zhCN.chat.sessionSavePending]);
});

test("a delayed save refusal cannot clear a newer turn while viewing another session", async () => {
  const { get, slice, draft } = fixture();
  Object.assign(get(), { runningSessions: {}, queuedPrompts: {} });
  api.prompt = async () => {
    get().agentStatuses.s1 = { currentTurnId: "new", isRunning: true };
    get().activeSessionId = "other";
    get().isRunning = true;
    throw Object.assign(new Error("pending"), { code: "APP_DEGRADED", details: { sessionPersistencePending: true } });
  };
  assert.equal(await slice.sendPrompt("Continue", draft), false);
  assert.equal(get().runningSessions.s1, true);
  assert.equal(get().isRunning, true);
});

test("provider retry exhaustion keeps one submitted row and does not restore the old draft", async () => {
  const { get, slice, draft, transcriptOps } = fixture();
  get().runningSessions = {}; get().queuedPrompts = {};
  let calls = 0;
  api.prompt = async () => {
    calls++;
    throw Object.assign(new Error("Request timed out after 10 retries"), {
      code: "PROVIDER_TIMEOUT",
      retriable: false,
    });
  };

  assert.equal(await slice.sendPrompt("failed old message", draft), true);
  assert.equal(await slice.sendPrompt("new message", draft), true);
  assert.equal(calls, 2);
  assert.equal(
    get().messages.filter((message) => message.role === "user" && message.content === "failed old message").length,
    1,
  );
  assert.equal(
    get().messages.filter((message) => message.role === "user" && message.content === "new message").length,
    1,
  );
  assert.equal(transcriptOps.filter(([kind]) => kind === "retract").length, 0);
  assert.equal(transcriptOps.filter(([kind]) => kind === "forget").length, 2);
});

test("native readonly and pending Plan never enter immediate IPC", async () => {
  const { get, slice, draft } = fixture();
  api.prioritizeQueuedPrompt = api.queuePrompt = async () => { assert.fail("forbidden IPC"); };
  get().sessions[0].source = "pi-native";
  assert.equal(await slice.sendPrompt("immediate", draft, undefined, true), false);
  await slice.sendQueuedNow("q1");
  get().sessions[0].source = undefined;
  get().pendingPlans.s1 = { status: "pending" };
  assert.equal(await slice.sendPrompt("immediate", draft, undefined, true), false);
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 0);
});

test("normal fallback enqueue shows only the localized capacity toast through real IPC decoding", async () => {
  const before = globalThis.window;
  try {
    for (const details of [
      { queueFull: true, maxQueuedTurnsPerSession: 100 },
      { error: { data: { errorCode: "AGENT_BUSY", details: { queueFull: true, maxQueuedTurnsPerSession: 7 } } } },
      { data: { queueFull: true, maxQueuedTurnsPerSession: 0 } },
    ]) {
        const { get, slice, draft, toasts } = fixture();
        api.queuePrompt = realQueuePrompt;
        globalThis.window = { piDesktop: { invoke: async () => ({ ok: false, error: {
          code: "AGENT_BUSY", message: "Agent cannot accept another turn", details,
        } }) } };
        api.prioritizeQueuedPrompt = async () => assert.fail("rejected enqueue cannot steer");
        const originalDraft = structuredClone(draft);
        assert.equal(await slice.sendPrompt("full", draft), false);
        const limit = details.maxQueuedTurnsPerSession ?? details.error?.data.details.maxQueuedTurnsPerSession ?? details.data.maxQueuedTurnsPerSession;
        assert.deepEqual(toasts, [zhCN.chat.queueFull.replace("{{limit}}", String(limit))]);
        assert.doesNotMatch(toasts[0], /[a-z]/i);
        assert.deepEqual(draft, originalDraft);
        assert.equal(get().messages.length, 0);
        assert.deepEqual(get().queuedPrompts.s1.map(row => row.id), ["q1"]);
    }
  } finally { globalThis.window = before; }
});

test("capacity classification accepts nested errors and legacy specifics but never generic busy or other failures", async () => {
  const cases = [
    [{ error: { data: { code: "AGENT_BUSY", queueFull: true, maxQueuedTurnsPerSession: 12 } } }, 12],
    [Object.assign(new Error("busy"), { data: { details: { queueFull: true, maxQueuedTurnsPerSession: -1 } } }), 100],
    [Object.assign(new Error("legacy capacity"), { code: "QUEUE_FULL" }), 100],
    [new Error("session queue is full"), 100],
    [new Error("QUEUE_FULL"), 100],
    [{ error: { message: "nested transport failed", data: { errorCode: "IO_ERROR" } } }, "nested transport failed"],
    [Object.assign(new Error("agent already running"), { code: "AGENT_BUSY", details: { maxQueuedTurnsPerSession: 8 } }), "agent already running"],
    [Object.assign(new Error("host busy"), { code: "AGENT_BUSY", details: { queueFull: false } }), "host busy"],
    [new Error("disk write failed"), "disk write failed"],
  ];
  for (const [error, expected] of cases) {
    for (const immediate of [false, true]) {
      const { slice, draft, toasts } = fixture();
      api.queuePrompt = async () => { throw error; };
      assert.equal(await slice.enqueuePrompt("draft", draft, undefined, immediate), false);
      assert.deepEqual(toasts, [typeof expected === "number" ? zhCN.chat.queueFull.replace("{{limit}}", String(expected)) : expected]);
    }
  }
});

test("idle send rejection and queued-now fallback share capacity localization without changing steering", async () => {
  const error = Object.assign(new Error("Session queue is full"), {
    code: "AGENT_BUSY", details: { data: { details: { queueFull: true, maxQueuedTurnsPerSession: 9 } } },
  });
  for (const immediate of [false, true]) {
    const { get, slice, draft, toasts } = fixture();
    get().runningSessions = {};
    get().queuedPrompts = {};
    api.prompt = async () => { throw error; };
    assert.equal(await slice.sendPrompt("draft", draft, undefined, immediate), false);
    assert.deepEqual(toasts, [zhCN.chat.queueFull.replace("{{limit}}", "9")]);
    assert.equal(get().messages[0].content, toasts[0]);
    assert.equal(get().runningSessions.s1, false);
  }
  const { get, slice, draft, toasts } = fixture();
  api.prioritizeQueuedPrompt = async () => { throw error; };
  await slice.sendQueuedNow("q1");
  assert.deepEqual(toasts, [zhCN.chat.queueFull.replace("{{limit}}", "9")]);
  assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
  assert.equal(get().messages.length, 0);
});

test("capacity toasts reuse the existing translated limit/draft message in all eight locales", async () => {
  try {
    for (const locale of ["zh-CN", "zh-TW", "en", "de", "es", "fr", "ko", "tr"]) {
      const catalog = Object.values(await import(`../../../packages/i18n/src/locales/${locale}/index.ts`)).find(value => value?.chat?.queueFull);
      assert.ok(catalog, `missing capacity catalog: ${locale}`);
      i18n.addResourceBundle(locale, "translation", catalog);
      await i18n.changeLanguage(locale);
      const { slice, draft, toasts } = fixture();
      api.queuePrompt = async () => { throw { code: "AGENT_BUSY", data: { details: { queueFull: true, maxQueuedTurnsPerSession: 23 } } }; };
      assert.equal(await slice.enqueuePrompt("draft", draft), false);
      assert.deepEqual(toasts, [catalog.chat.queueFull.replace("{{limit}}", "23")]);
    }
  } finally { await i18n.changeLanguage("zh-CN"); }
});

test("legacy and explicitly unsent promoted rows cancel/edit only after durable success", async () => {
  for (const queueStatus of [undefined, "promoted"]) {
    for (const action of ["removeQueuedPrompt", "editQueuedPrompt"]) {
      const { get, slice, draft } = fixture();
      Object.assign(get().queuedPrompts.s1[0], { priority: 1, queueStatus });
      let finish, calls = 0;
      api.removeQueuedPrompt = async (id) => {
        assert.equal(id, "q1"); calls++;
        await new Promise((resolve) => { finish = resolve; });
      };
      const pending = slice[action]("q1");
      await slice[action]("q1");
      assert.equal(calls, 1);
      assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
      assert.equal(get().composerPrefill, undefined);
      api.prioritizeQueuedPrompt = async () => assert.fail("cannot send during removal");
      await slice.sendQueuedNow("q1");
      finish(); await pending;
      assert.equal(get().queuedPrompts.s1, undefined);
      if (action === "editQueuedPrompt") assert.deepEqual(get().composerPrefill, { sessionId: "s1", onlyWhenEmpty: true, ...draft });
      else assert.equal(get().composerPrefill, undefined);
      assert.equal(get().messages.length, 0);
    }
  }
});

test("rejected removal/edit preserves row, attachments and existing composer content", async () => {
  for (const action of ["removeQueuedPrompt", "editQueuedPrompt"]) {
    const { get, slice, draft, toasts } = fixture();
    get().queuedPrompts.s1[0].priority = 1;
    const existing = { sessionId: "s1", text: "new typing", fileReferences: [] };
    api.removeQueuedPrompt = async () => { get().composerPrefill = existing; throw new Error("not retractable"); };
    await slice[action]("q1");
    assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
    assert.strictEqual(get().composerPrefill, existing);
    assert.deepEqual(toasts, ["not retractable"]);
  }
});

test("an edited row stays removed when a stale queue event races its replacement", async () => {
  const { get, slice, draft } = fixture();
  try {
    api.removeQueuedPrompt = async () => {};
    await slice.editQueuedPrompt("q1");
    api.queuePrompt = async (request) => ({
      ...request,
      id: "q2",
      position: 1,
      createdAt: new Date().toISOString(),
    });
    await slice.enqueuePrompt("edited", draft);

    slice.applyQueueChanged({
      sessionId: "s1",
      entries: [
        { id: "q1", sessionId: "s1", content: "selected", createdAt: new Date().toISOString() },
        { id: "q2", sessionId: "s1", content: "edited", createdAt: new Date().toISOString() },
      ],
    });
    assert.deepEqual(get().queuedPrompts.s1.map((row) => row.id), ["q2"]);
  } finally {
    api.queuePrompt = realQueuePrompt;
    api.removeQueuedPrompt = realRemoveQueuedPrompt;
  }
});

test("sending/ambiguous/delivered receipts block cancellation/edit even outside UI", async () => {
  for (const flags of [{ sendingNow: true }, { queueStatus: "sending" }, { queueStatus: "ambiguous" }, { queueStatus: "delivered" }]) {
    const { get, slice, draft } = fixture();
    Object.assign(get().queuedPrompts.s1[0], { priority: 1, ...flags });
    api.removeQueuedPrompt = async () => assert.fail("receipt must block cancellation");
    await slice.removeQueuedPrompt("q1");
    await slice.editQueuedPrompt("q1");
    assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
    assert.equal(get().composerPrefill, undefined);
    if (flags.sendingNow || flags.queueStatus === "sending") {
      api.prioritizeQueuedPrompt = async () => assert.fail("already in flight");
      await slice.sendQueuedNow("q1");
    }
  }
});

test("promoted retries clear sendingNow in finally while retaining receipt guards until Host evidence", async () => {
  const { get, slice, draft } = fixture();
  get().queuedPrompts.s1[0].priority = 1;
  api.prioritizeQueuedPrompt = async () => { throw new Error("ACK lost"); };
  await slice.sendQueuedNow("q1");
  assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
  assert.equal(get().queuedPrompts.s1[0].queueStatus, "ambiguous");
  api.removeQueuedPrompt = async () => assert.fail("cannot cancel an unknown ACK");
  await slice.editQueuedPrompt("q1");
  api.prioritizeQueuedPrompt = async () => ({ delivery: "queued" });
  await slice.sendQueuedNow("q1");
  assert.equal(get().queuedPrompts.s1[0].queueStatus, "promoted");
  assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
  assert.deepEqual(get().queuedPrompts.s1[0].draft, draft);
  api.removeQueuedPrompt = async () => {};
  await slice.editQueuedPrompt("q1");
  assert.deepEqual(get().composerPrefill, { sessionId: "s1", onlyWhenEmpty: true, ...draft });
});

test("Host refresh hydrates legacy priority as unsent and clears stale receipt flags", async () => {
  const { get, slice } = fixture();
  Object.assign(get().queuedPrompts.s1[0], { sendingNow: true, queueStatus: "ambiguous" });
  api.listQueuedPrompts = async () => ({ entries: [{ id: "q1", sessionId: "s1", priority: 1, queueStatus: "promoted", content: "selected", createdAt: new Date().toISOString() }] });
  await slice.refreshQueuedPrompts("s1");
  assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
  assert.equal(get().queuedPrompts.s1[0].queueStatus, "promoted");
  api.removeQueuedPrompt = async () => {};
  await slice.removeQueuedPrompt("q1");
  assert.equal(get().queuedPrompts.s1, undefined);
});

test("Ctrl+Enter uses one direct steering body without creating a queue mirror", async () => {
  const { get, slice, draft, transcriptOps } = fixture();
  get().queuedPrompts = {};
  let request;
  api.queuePrompt = async () => assert.fail("direct steering must not enqueue");
  api.steer = async (input) => { request = input; };
  assert.equal(await slice.sendPrompt("INLINE", draft, undefined, true), true);
  assert.equal(request.content, "INLINE");
  assert.equal(request.expectedTurnId, "old");
  assert.deepEqual(request.attachments, draft.fileReferences);
  assert.equal(get().messages.length, 1);
  assert.equal(get().messages[0].steering, true);
  assert.deepEqual(transcriptOps, [["insert", get().messages[0].id]]);
  assert.deepEqual(get().queuedPrompts, {});
});

test("queue events supersede older refreshes without affecting another session", async () => {
  const { get, slice } = fixture();
  const pending = new Map();
  api.listQueuedPrompts = (id) => new Promise((resolve) => pending.set(id, resolve));
  const first = slice.refreshQueuedPrompts("s1");
  const other = slice.refreshQueuedPrompts("s2");
  slice.applyQueueChanged({ sessionId: "s1", entries: [] });
  const entry = { id: "stale", sessionId: "s1", content: "old", position: 1, createdAt: new Date().toISOString() };
  pending.get("s1")({ entries: [entry] });
  pending.get("s2")({ entries: [{ ...entry, id: "other", sessionId: "s2" }] });
  await Promise.all([first, other]);
  assert.equal(get().queuedPrompts.s1?.length ?? 0, 0);
  assert.equal(get().queuedPrompts.s2[0].id, "other");
});

test("receipt rows reconcile before send, edit, and delete", async () => {
  const first = fixture();
  first.get().queuedPrompts.s1[0].queueStatus = "ambiguous";
  api.prioritizeQueuedPrompt = async () => ({ delivery: "queued" });
  await first.slice.sendQueuedNow("q1");
  assert.equal(first.get().queuedPrompts.s1[0].queueStatus, "queued");
  api.removeQueuedPrompt = async () => {};
  await first.slice.editQueuedPrompt("q1");
  assert.deepEqual(first.get().composerPrefill, { sessionId: "s1", onlyWhenEmpty: true, ...first.draft });

  const second = fixture();
  second.get().queuedPrompts.s1[0].queueStatus = "delivered";
  api.prioritizeQueuedPrompt = async () => ({ delivery: "steered" });
  await second.slice.removeQueuedPrompt("q1");
  assert.equal(second.get().queuedPrompts.s1, undefined);
});

test("send now before queue admission ACK is replayed after the durable ID arrives", async () => {
  const { get, slice, draft } = fixture();
  let admit;
  let steers = 0;
  api.queuePrompt = (request) => new Promise((resolve) => {
    admit = () => resolve({ ...request, id: "late", position: 2, createdAt: new Date().toISOString() });
  });
  api.prioritizeQueuedPrompt = async (_id, expected) => {
    assert.equal(expected, "old");
    steers += 1;
    return { delivery: "steered" };
  };
  const admitted = slice.enqueuePrompt("late draft", draft);
  const pending = get().queuedPrompts.s1.at(-1);
  await slice.sendQueuedNow(pending.id);
  assert.equal(get().queuedPrompts.s1.at(-1).sendingNow, true);
  admit();
  assert.equal(await admitted, true);
  assert.equal(steers, 1);
});


test("waiting first prompt allows guarded ordinary queue admission without a turn id", async () => {
  const originalPrompt = api.prompt, originalQueue = api.queuePrompt;
  const { get, slice } = fixture();
  get().runningSessions = {};
  get().agentStatuses = {};
  get().queuedPrompts = {};
  let finishFirst, finishQueue, promptCalls = 0, queueCalls = 0;
  api.prompt = () => { promptCalls++; return new Promise(resolve => { finishFirst = resolve; }); };
  api.queuePrompt = request => {
    queueCalls++;
    return new Promise(resolve => { finishQueue = () => resolve({ ...request, id: 'waiting-q', position: 1, createdAt: new Date().toISOString() }); });
  };
  const initial = slice.sendPrompt('first prompt');
  let queued;
  try {
    assert.equal(get().runningSessions.s1, true);
    assert.equal(get().agentStatuses.s1?.currentTurnId, undefined);
    queued = slice.sendPrompt('follow-up');
    assert.equal(queueCalls, 1, 'queue is admitted while prompt RPC is unresolved');
    assert.equal(get().queuedPrompts.s1[0].content, 'follow-up');
    assert.equal(get().queuedPrompts.s1[0].sendingNow, false);
    assert.deepEqual(get().messages.map(m => m.content), ['first prompt']);
    assert.equal(await slice.sendPrompt('duplicate'), false);
    finishFirst(); assert.equal(await initial, true);
    assert.equal(await slice.sendPrompt('still locked'), false);
    assert.equal(queueCalls, 1);
    finishQueue(); assert.equal(await queued, true);
    assert.equal(promptCalls, 1);
    assert.equal(get().queuedPrompts.s1[0].id, 'waiting-q');
  } finally {
    finishFirst?.(); finishQueue?.(); await Promise.all([initial, queued]);
    api.prompt = originalPrompt; api.queuePrompt = originalQueue;
  }
});


test('automatic dispatch paints immediately in a long transcript and merges its persisted echo', () => {
  const { get, slice, transcriptOps } = fixture();
  get().messages = Array.from({ length: 1500 }, (_, i) => ({ id: 'history-' + i, role: 'assistant', content: 'history' }));
  const entry = { id: 'q1', sessionId: 's1', userMessageId: 'auto-user', content: 'selected', position: 0, createdAt: new Date().toISOString() };
  const event = { sessionId: 's1', entries: [], dispatch: { status: 'starting', entry } };
  slice.applyQueueChanged(event);
  assert.equal(get().messages.length, 1501);
  assert.equal(get().messages.at(-1).id, 'auto-user');
  assert.equal(get().messages.at(-1).queuedTurnStarting, true, 'dispatch announces runway before runtime start');
  assert.equal(get().messages.at(-1).attachments[0].name, 'x.png');
  assert.equal(get().queuedPrompts.s1, undefined);
  slice.applyQueueChanged(event);
  assert.equal(transcriptOps.filter(([op]) => op === 'insert').length, 1);
  const { queuedTurnStarting: _startup, ...persisted } = get().messages.at(-1);
  get().messages = upsertLiveSessionMessage(get().messages, persisted);
  slice.applyQueueChanged({ ...event, dispatch: { status: 'accepted', entry } });
  assert.equal(get().messages.length, 1501);
  assert.equal(get().messages.at(-1), persisted);
});

test('queue removal never invents a message and failed automatic startup retracts its own projection', () => {
  const { get, slice, transcriptOps, toasts } = fixture();
  slice.applyQueueChanged({ sessionId: 's1', entries: [] });
  assert.equal(get().messages.length, 0);
  const entry = { id: 'q2', sessionId: 's1', userMessageId: 'auto-fail', content: 'queued', position: 0, createdAt: new Date().toISOString() };
  slice.applyQueueChanged({ sessionId: 's1', entries: [], dispatch: { status: 'starting', entry } });
  assert.equal(get().messages.length, 1);
  slice.applyQueueChanged({ sessionId: 's1', entries: [], dispatch: { status: 'failed', entry, error: 'startup failed' } });
  assert.equal(get().messages.length, 0);
  assert.equal(transcriptOps.at(-1)[0], 'retract');
  assert.ok(toasts.includes('startup failed'));
});

test('automatic dispatch does not duplicate an immediate-send user message', () => {
  const { get, slice, transcriptOps } = fixture();
  get().messages = [{ id: 'immediate-user', role: 'user', content: 'already painted' }];
  const entry = { id: 'q1', sessionId: 's1', userMessageId: 'immediate-user', content: 'already painted', position: 0, createdAt: new Date().toISOString() };
  slice.applyQueueChanged({ sessionId: 's1', entries: [], dispatch: { status: 'starting', entry } });
  slice.applyQueueChanged({ sessionId: 's1', entries: [], dispatch: { status: 'failed', entry } });
  assert.equal(get().messages.length, 1);
  assert.equal(transcriptOps.length, 0);
});

test("composer submission during queue promotion stays queued until the host starts it", async () => {
  const { get, slice, draft } = fixture();
  get().runningSessions.s1 = false;
  delete get().agentStatuses.s1.currentTurnId;
  let release;
  api.prioritizeQueuedPrompt = async () => {
    await new Promise((resolve) => { release = resolve; });
    return { delivery: "started" };
  };
  api.prompt = async () => assert.fail("must not start a competing direct turn");
  api.queuePrompt = async (input) => ({ id: "q2", ...input, createdAt: 2, status: "queued" });
  const first = slice.sendQueuedNow("q1");
  try {
    assert.equal(await slice.sendPrompt("second message", draft), true);
    assert.equal(get().messages.length, 1, "second message remains in the queue, not a false transcript echo");
    assert.equal(get().queuedPrompts.s1.find((row) => row.id === "q2").content, "second message");
  } finally { release(); await first; }
});

test("idle queue backlog is not overtaken by a fresh composer submission", async () => {
  const { get, slice, draft } = fixture();
  get().runningSessions.s1 = false;
  api.prompt = async () => assert.fail("older queued input must keep its order");
  api.queuePrompt = async (input) => ({ id: "q2", ...input, createdAt: 2, status: "queued" });
  assert.equal(await slice.sendPrompt("second message", draft), true);
  assert.equal(get().messages.length, 0);
  assert.deepEqual(get().queuedPrompts.s1.map((row) => row.id), ["q1", "q2"]);
});


test("queue snapshot retirement cannot release a still pending send-now handoff", async () => {
  const { get, slice, draft } = fixture();
  get().runningSessions.s1 = false;
  let release;
  api.prioritizeQueuedPrompt = async () => { await new Promise(resolve => {release=resolve}); return {delivery:"started"}; };
  api.prompt = async () => assert.fail("in-flight handoff still owns admission");
  api.queuePrompt = async input => ({id:"q2",...input,createdAt:2,status:"queued"});
  const first=slice.sendQueuedNow("q1");
  slice.applyQueueChanged({sessionId:"s1",entries:[]});
  try {
    assert.equal(await slice.sendPrompt("after snapshot",draft),true);
    assert.equal(get().messages.length,1);
    assert.equal(get().queuedPrompts.s1[0].id,"q2");
  } finally {release();await first;}
});


test("raced busy admission retracts only the new echo and preserves the active turn", async () => {
  const { get, slice, draft } = fixture();
  get().runningSessions.s1=false;
  get().queuedPrompts={};
  get().messages=[{id:"first",role:"user",content:"already accepted"}];
  api.prompt=async()=>{throw Object.assign(new Error("input not accepted"),{code:"AGENT_BUSY"})};
  assert.equal(await slice.sendPrompt("second",draft),false);
  assert.deepEqual(get().messages.map(row=>row.id),["first"]);
  assert.equal(get().runningSessions.s1,true);
  assert.equal(get().sessionOutcomes?.s1,undefined);
});

for (const delivery of ["queued", "started", "steered"]) {
  test(`Ctrl+Enter admission resolves ${delivery} without an intermediate ordinary bubble`, async () => {
    const { get, slice, draft, transcriptOps } = fixture();
    let request, release;
    api.queuePrompt = async input => {
      request = input;
      return { ...input, id: "new", position: 2, createdAt: new Date().toISOString() };
    };
    api.prioritizeQueuedPrompt = () => new Promise(resolve => { release = resolve; });
    const sending = slice.enqueuePrompt("guidance", draft, undefined, true);
    for (let i = 0; i < 10 && !release; i++) await Promise.resolve();
    assert.equal(typeof release, "function");
    assert.equal(get().messages[0].steering, true);
    release({ delivery });
    assert.equal(await sending, true, "durable admission remains accepted");
    if (delivery === "queued") {
      assert.deepEqual(get().messages, []);
      assert.equal(transcriptOps.filter(([op]) => op === "insert").length, 1,
        "never replace the steering object with an ordinary bubble before rollback");
      const queued = get().queuedPrompts.s1.find(row => row.id === "new");
      assert.equal(queued.presentedInTranscript, false);
      assert.equal(queued.sendingNow, false);
      assert.equal(queued.userMessageId, request.userMessageId);
      assert.deepEqual(queued.draft, draft);
    } else {
      assert.equal(get().messages.length, 1);
      assert.equal(get().messages[0].id, request.userMessageId);
      assert.equal(get().messages[0].steering, delivery === "steered");
      assert.equal(get().queuedPrompts.s1.some(row => row.id === "new"), false);
      assert.equal(transcriptOps.some(([op]) => op === "retract"), false);
    }
  });
}

for (const delivery of ["queued", "started"]) {
  test(`late ${delivery} receipt never overwrites or retracts canonical steering echo`, async () => {
    const { get, slice, draft } = fixture();
    let confirmed;
    api.queuePrompt = async input => ({ ...input, id: "new", position: 2, createdAt: new Date().toISOString() });
    api.prioritizeQueuedPrompt = async () => {
      const original = get().messages[0];
      confirmed = { ...original, content: "canonical guidance", steering: true };
      get().messages = [confirmed];
      return { delivery };
    };
    assert.equal(await slice.enqueuePrompt("guidance", draft, undefined, true), true);
    assert.equal(get().messages[0], confirmed);
    const queued = get().queuedPrompts.s1.find(row => row.id === "new");
    if (queued) assert.equal(queued.presentedInTranscript, true, "no duplicate card for confirmed transcript row");
  });
}


test('durable queue start upgrades only an owned provisional row, not a canonical echo', () => {
  const { get, slice, transcriptOps } = fixture(new Set(['owned']));
  const provisional = { id: 'owned', role: 'user', content: 'selected', steering: true };
  get().messages = [provisional];
  const entry = { id: 'q1', sessionId: 's1', userMessageId: 'owned', content: 'selected', position: 0, createdAt: new Date().toISOString() };
  const event = { sessionId: 's1', entries: [], dispatch: { status: 'starting', entry } };
  slice.applyQueueChanged(event);
  assert.equal(get().messages.length, 1);
  assert.equal(get().messages[0].steering, false);
  assert.equal(get().messages[0].queuedTurnStarting, true);
  assert.notStrictEqual(get().messages[0], provisional);
  slice.applyQueueChanged(event);
  assert.equal(transcriptOps.length, 1, 'duplicate starting event is idempotent');
  const canonical = { id: 'owned', role: 'user', content: 'selected', status: 'complete' };
  get().messages = upsertLiveSessionMessage(get().messages, canonical);
  slice.applyQueueChanged({ ...event, dispatch: { status: 'failed', entry } });
  assert.strictEqual(get().messages[0], canonical, 'late failure cannot retract the durable echo');
});


test("failed prompt clears runtime activity and keeps the real turn identity", async () => {
 const {get,slice}=fixture(); get().runningSessions={};get().queuedPrompts={};
 const other={isRunning:true,currentTurnId:'other',activity:{phase:'working'}};
 get().agentStatuses.s2=other;
 api.prompt=async()=>{
  get().agentStatuses.s1={isRunning:true,currentTurnId:'real',turnStartedAt:123,contextTokens:42,activity:{phase:'waiting-model'}};
  throw Object.assign(Error('blocked'),{code:'PLAN_CONFIGURATION_BLOCKED'});
 };
 assert.equal(await slice.sendPrompt('request'),true);
 assert.equal(get().latestTurnResults.s1.turnId,'real');
 assert.equal(get().latestTurnResults.s1.errorCode,'PLAN_CONFIGURATION_BLOCKED');
 assert.equal(get().runningSessions.s1,false);
 assert.equal(get().agentStatuses.s1.activity,undefined);
 assert.equal(get().agentStatuses.s1.currentTurnId,undefined);
 assert.equal(get().agentStatuses.s1.turnStartedAt,undefined);
 assert.equal(get().agentStatuses.s1.contextTokens,42);
 assert.strictEqual(get().agentStatuses.s2,other);
 assert.equal(get().messages.at(-1).content,'blocked');
});

test("failure before any status settles and a retry starts independently", async()=>{
 const {get,slice}=fixture();get().runningSessions={};get().queuedPrompts={};get().agentStatuses={};
 api.prompt=async()=>{throw Object.assign(Error('not ready'),{code:'AGENT_UNAVAILABLE'});};
 assert.equal(await slice.sendPrompt('request'),false);
 const failed=get().latestTurnResults.s1;
 assert.equal(failed.status,'failed');assert.ok(failed.turnId);assert.equal(get().runningSessions.s1,false);
 api.prompt=async()=>{
  assert.equal(get().latestTurnResults.s1,undefined);
  get().agentStatuses.s1={isRunning:true,currentTurnId:'retry',activity:{phase:'waiting-model'}};
  return {accepted:true};
 };
 assert.equal(await slice.sendPrompt('retry'),true);
 assert.equal(get().agentStatuses.s1.currentTurnId,'retry');assert.equal(get().runningSessions.s1,true);
});

test("IPC rejection preserves a preceding terminal event rather than inventing another turn",async()=>{
 const {get,slice}=fixture();get().runningSessions={};get().queuedPrompts={};
 const terminal={turnId:'real-ended',status:'failed',finishedAt:123,errorCode:'PROVIDER_TIMEOUT'};
 api.prompt=async()=>{get().agentStatuses.s1={isRunning:false};get().latestTurnResults.s1=terminal;throw Error('timeout');};
 await slice.sendPrompt('request');assert.strictEqual(get().latestTurnResults.s1,terminal);
});

test("late IPC rejection cannot terminate a newer queued turn",async()=>{
 const {get,slice}=fixture();get().runningSessions={};get().queuedPrompts={};
 let rejectOld;
 api.prompt=()=>new Promise((_,reject)=>{rejectOld=reject;});
 const old=slice.sendPrompt('old');
 // Main has settled the first request and admitted the queued turn.
 const terminal={turnId:'old',status:'failed',finishedAt:123,errorCode:'PROVIDER_TIMEOUT'};
 get().latestTurnResults.s1=terminal;
 get().runningSessions.s1=true;
 get().agentStatuses.s1={isRunning:true,currentTurnId:'new',activity:{phase:'waiting-model'}};
 rejectOld(Error('late failure'));await old;
 assert.equal(get().runningSessions.s1,true);assert.equal(get().agentStatuses.s1.currentTurnId,'new');
 assert.strictEqual(get().latestTurnResults.s1,terminal);
});

test("unacknowledged first prompt allows immediate queue admission independently", async () => {
  const originalPrompt = api.prompt, originalQueue = api.queuePrompt;
  const originalPrioritize = api.prioritizeQueuedPrompt;
  const { get, slice } = fixture();
  get().runningSessions = {}; get().agentStatuses = {}; get().queuedPrompts = {};
  let finish, request, priority;
  api.prompt = () => new Promise(resolve => { finish = () => resolve({ accepted: true }); });
  api.queuePrompt = async value => {
    request = value;
    return { id: "immediate", sessionId: "s1", content: value.content, mode: "agent",
      status: "queued", createdAt: Date.now(), userMessageId: value.userMessageId };
  };
  api.prioritizeQueuedPrompt = async (id, expectedTurnId) => {
    priority = { id, expectedTurnId };
    return { delivery: "queued" };
  };
  const initial = slice.sendPrompt("first");
  try {
    assert.equal(await slice.sendPrompt("guide", undefined, "s1", true), true);
    assert.equal(request.sessionId, "s1");
    assert.deepEqual(priority, { id: "immediate", expectedTurnId: undefined });
    assert.equal(get().runningSessions.s1, true);
  } finally {
    finish(); await initial;
    api.prompt = originalPrompt; api.queuePrompt = originalQueue;
    api.prioritizeQueuedPrompt = originalPrioritize;
  }
});

for (const mode of ["send", "queue", "steer", "immediate"]) {
  test(`stale pending attachment snapshots never reach Host via ${mode}`, async () => {
    const { get, slice, toasts, transcriptOps } = fixture();
    get().queuedPrompts = {};
    if (mode === "send") get().runningSessions = {};
    const draft = { text: "keep this draft", fileReferences: [
      { path: "pending://clipboard/old", kind: "image", name: "old.png" },
    ] };
    const original = { prompt: api.prompt, queuePrompt: api.queuePrompt, steer: api.steer };
    const requests = [];
    api.prompt = api.queuePrompt = api.steer = async (request) => { requests.push(request); return {}; };
    try {
      const accepted = mode === "queue" ? await slice.enqueuePrompt(draft.text, draft)
        : mode === "steer" ? await slice.steerPrompt(draft.text, draft)
        : await slice.sendPrompt(draft.text, draft, undefined, mode === "immediate");
      assert.equal(accepted, false);
      assert.deepEqual(requests, []); assert.deepEqual(transcriptOps, []);
      assert.deepEqual(get().queuedPrompts, {});
      assert.equal(draft.fileReferences[0].path, "pending://clipboard/old");
      assert.equal(toasts.length, 1);
    } finally { Object.assign(api, original); }
  });
}

const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const flush = () => new Promise(resolve => setImmediate(resolve));

function idleRecoveryFixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { get, slice, draft, deps } = fixture();
  Object.assign(get(), { queuedPrompts: {}, sessionOutcomes: {}, latestTurnResults: {},
    pendingPermissions: {}, pendingAsks: {}, planCheckpoints: {},
    refreshSessions: async () => {}, refreshQueuedPrompts: async () => {} });
  const events = createEventsSlice({ ...deps, flushPendingSessionConfiguration: async () => {} });
  Object.assign(get(), events);
  let ts = 0;
  const emit = (event, turnId = "old") => events.handleAgentEvent({ sessionId: "s1", turnId, ts: ++ts, event });
  const idle = { sessionId: "s1", isRunning: false, contextTokens: 120, turnStartedAt: 1 };
  const status = { ...idle, currentTurnId: "old" };
  const read = t.mock.method(api, "getStatus", async () => ({ status }));
  emit({ type: "agent_start" });
  emit({ type: "status", status: { ...status, isRunning: true } });
  const advance = async () => { t.mock.timers.tick(5000); await flush(); };
  return { get, slice, draft, emit, idle, status, read, advance };
}

test("lost agent_end: confirmed idle stops the live clock and ordinary Send starts a fresh prompt", async t => {
  const { get, slice, draft, emit, idle, advance } = idleRecoveryFixture(t);
  emit({ type: "turn_end" });
  emit({ type: "status", status: idle });
  assert.equal(get().isRunning, true, "allow terminal delivery first");
  await advance();
  assert.equal(get().isRunning, false);
  assert.equal(get().runningSessions.s1, false);
  assert.equal(get().agentStatuses.s1.turnStartedAt, undefined);
  assert.equal(get().agentStatuses.s1.contextTokens, 120);
  assert.equal(get().latestTurnResults.s1, undefined, "do not invent success");
  const prompts = [];
  t.mock.method(api, "prompt", async request => { prompts.push(request); return { accepted: true, turnId: "next" }; });
  t.mock.method(api, "queuePrompt", async () => assert.fail("not a follow-up"));
  assert.equal(await slice.sendPrompt("next", draft), true);
  assert.equal(prompts[0].content, "next");
});

test("normal terminal cancels the idle check and tool-loop turn_end alone never releases Send", async t => {
  const { get, emit, idle, read, advance } = idleRecoveryFixture(t);
  emit({ type: "turn_end" });
  await advance();
  assert.equal(get().isRunning, true);
  emit({ type: "status", status: idle });
  emit({ type: "agent_end", messageIds: [] });
  await advance();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(get().latestTurnResults.s1.status, "completed");
  assert.equal(get().isRunning, false);
});

test("a stale idle read cannot clear the next turn or its active clock", async t => {
  const { get, emit, idle, read, advance } = idleRecoveryFixture(t);
  let resolve;
  read.mock.mockImplementation(() => new Promise(done => { resolve = done; }));
  emit({ type: "status", status: idle });
  await advance();
  emit({ type: "agent_start" }, "next");
  emit({ type: "status", status: { ...idle, isRunning: true, currentTurnId: "next" } }, "next");
  resolve({ status: idle });
  await flush();
  assert.equal(get().isRunning, true);
  assert.equal(get().runningSessions.s1, true);
  assert.equal(get().agentStatuses.s1.currentTurnId, "next");
});

test("an idle snapshot needs confirmation for the same run and must respect pending work", async t => {
  const { get, emit, idle, status, read, advance } = idleRecoveryFixture(t);
  for (const extra of [{ isRunning: true }, { currentTurnId: "other" }, { runningSubagents: 1 },
    { pendingToolConfirmations: 1 }, { activity: { phase: "retrying" } }]) {
    read.mock.mockImplementation(async () => ({ status: { ...status, ...extra } }));
    emit({ type: "status", status: { ...idle } });
    await advance();
    assert.equal(get().isRunning, true);
  }
});

test("background idle recovery retries a failed read and leaves the current session alone", async t => {
  const { get, emit, idle, read, advance } = idleRecoveryFixture(t);
  read.mock.mockImplementationOnce(async () => { throw new Error("temporary disconnect"); });
  emit({ type: "status", status: idle });
  get().activeSessionId = "other";
  get().runningSessions.other = true;
  await advance();
  assert.equal(get().runningSessions.s1, true);
  await advance();
  assert.equal(read.mock.callCount(), 2);
  assert.equal(get().runningSessions.s1, false);
  assert.equal(get().runningSessions.other, true);
  assert.equal(get().isRunning, true);
});

test("real terminal wins after idle recovery; stale status cannot remount the clock", async t => {
  const { get, emit, idle, status, advance } = idleRecoveryFixture(t);
  emit({ type: "status", status: idle });
  await advance();
  emit({ type: "status", status: { ...status, isRunning: true } });
  assert.equal(get().agentStatuses.s1.currentTurnId, undefined);
  emit({ type: "agent_end", messageIds: [] });
  assert.equal(get().latestTurnResults.s1.turnId, "old");
  assert.equal(get().latestTurnResults.s1.status, "completed");
});

test("late terminal cannot release a fresh optimistic send awaiting its first event", async t => {
  const { get, emit, idle, slice, advance } = idleRecoveryFixture(t);
  emit({ type: "status", status: idle });
  await advance();
  t.mock.method(api, "prompt", async () => ({ accepted: true, turnId: "next" }));
  assert.equal(await slice.sendPrompt("next"), true);
  emit({ type: "agent_end", messageIds: [] });
  assert.equal(get().runningSessions.s1, true);
  assert.equal(get().isRunning, true);
  assert.equal(get().latestTurnResults.s1, undefined);
});


async function sideAskSendFixture() {
  const { createSessionRuntime } = await import('../src/stores/runtime/session-runtime.ts');
  const f = fixture();
  Object.assign(f.get(), { runningSessions: {}, queuedPrompts: {}, agentStatuses: {},
    isRunning: false, latestTurnResults: {}, sessionOutcomes: {}, retainedTranscripts: {},
    transcriptViews: {}, sessionHistory: {}, sessionMeta: {}, retainedSessionIds: [],
    sessions: [{ id: 's1' }, { id: 'child' }],
    sideAskPanelTarget: { parentId: 's1', childId: 'child' } });
  const runtime = createSessionRuntime(f.deps);
  const slice = createQueueSlice({ ...f.deps, runtime });
  Object.assign(f.get(), slice);
  runtime.cacheSessionTranscript('child', []);
  return { ...f, slice, runtime };
}

for (const switchParent of [false, true]) {
  test(`SideAsk send preserves active parent error and recovery callback (switch=${switchParent})`, async t => {
    const { get, slice, runtime, deps } = await sideAskSendFixture();
    let recoveries = 0;
    const recover = async () => { recoveries++; };
    const parentError = { error: 'parent needs recovery', errorCode: 'HOST_UNAVAILABLE', errorRetriable: recover };
    const parentRows = [{ id: 'parent', role: 'user', content: 'parent transcript' }];
    Object.assign(get(), parentError, { messages: parentRows });
    let finish;
    const prompt = t.mock.method(api, 'prompt', () => new Promise(resolve => { finish = resolve; }));
    const sending = slice.sendPrompt('child follow-up', undefined, 'child');
    assert.equal(prompt.mock.callCount(), 1);
    assert.equal(prompt.mock.calls[0].arguments[0].sessionId, 'child');
    const errorState = () => ({ error: get().error, errorCode: get().errorCode, errorRetriable: get().errorRetriable });
    const atAdmission = errorState();
    let expected = parentError;
    if (switchParent) {
      expected = { error: 'other parent needs recovery', errorCode: 'APP_DEGRADED', errorRetriable: async () => { recoveries++; } };
      deps.set({ activeSessionId: 'other-parent', ...expected });
    }
    finish({ accepted: true });
    assert.equal(await sending, true);
    assert.deepEqual(atAdmission, parentError);
    assert.deepEqual(errorState(), expected);
    await get().errorRetriable();
    assert.equal(recoveries, 1);
    assert.equal(get().messages, parentRows);
    assert.equal(get().isRunning, false);
    assert.equal(get().runningSessions.child, true);
    assert.equal(runtime.sessionTranscriptCache.get('child').at(-1).content, 'child follow-up');
  });
}

test('active-session send still clears its own error and recovery callback', async t => {
  const { get, slice } = await sideAskSendFixture();
  Object.assign(get(), { error: 'old failure', errorCode: 'HOST_UNAVAILABLE', errorRetriable: async () => {} });
  t.mock.method(api, 'prompt', async () => ({ accepted: true }));
  assert.equal(await slice.sendPrompt('parent retry'), true);
  assert.equal(get().error, null);
  assert.equal(get().errorCode, null);
  assert.equal(get().errorRetriable, null);
  assert.equal(get().isRunning, true);
});
