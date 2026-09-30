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

function fixture() {
  const draft = { text: "selected with attachment", fileReferences: [{ kind: "image", path: "x.png", name: "x.png", inlineData: "YWJj" }] };
  const toasts = [];
  const transcriptOps = [];
  let state = {
    activeSessionId: "s1", pendingPlans: {}, agentStatuses: { s1: { currentTurnId: "old" } },
    queuedPrompts: { s1: [{ id: "q1", sessionId: "s1", content: "selected", draft, createdAt: 1 }] },
    runningSessions: { s1: true }, sessions: [{ id: "s1" }], messages: [], showToast(message) { toasts.push(message); },
  };
  const slice = createQueueSlice({
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    runtime: {
      submittedComposerDrafts: new Map(), sessionTranscriptCache: new Map(),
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
  });
  state = { ...state, ...slice };
  api.listQueuedPrompts = async () => { throw new Error("refresh unavailable"); };
  api.abort = api.stop = async () => { assert.fail("immediate must never stop or abort"); };
  return { get: () => state, slice, draft, toasts, transcriptOps };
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

test("turn-ended/missing-ID fallback retains normal queue and explicitly reports it", async () => {
  const { get, slice, toasts } = fixture();
  get().agentStatuses = {};
  api.prioritizeQueuedPrompt = async (_id, expected) => { assert.equal(expected, null); return { delivery: "queued" }; };
  await slice.sendQueuedNow("q1");
  assert.equal(get().messages.length, 0);
  assert.equal(get().queuedPrompts.s1.length, 1);
  assert.equal(get().queuedPrompts.s1[0].priority, undefined);
  assert.equal(toasts.length, 1);
});

test("busy Ctrl+Enter queues durably then steers; ordinary Enter only queues; queue failure keeps draft", async () => {
  const { get, slice, draft } = fixture();
  let steers = 0, pushes = 0;
  let messageId;
  api.queuePrompt = async (request) => {
    if (request.userMessageId) {
      messageId = request.userMessageId;
      assert.equal(get().messages.at(-1).id, messageId, "body appears before durable queue IO");
      assert.equal(request.idempotencyKey, `immediate:${messageId}`);
    }
    assert.deepEqual(request.attachments, draft.fileReferences);
    return { ...request, id: `accepted-${++pushes}`, position: 2, createdAt: new Date().toISOString() };
  };
  api.prioritizeQueuedPrompt = async (_id, expected) => { assert.equal(expected, "old"); steers++; return { delivery: "steered" }; };
  assert.equal(await slice.sendPrompt("immediate", draft, undefined, true), true);
  assert.equal(steers, 1);
  assert.equal(get().messages[0].id, messageId);
  assert.equal(await slice.sendPrompt("ordinary", draft), true);
  assert.equal(steers, 1);
  api.queuePrompt = async () => { throw new Error("queue write failed"); };
  assert.equal(await slice.sendPrompt("not accepted", draft, undefined, true), false);
  assert.equal(draft.fileReferences[0].inlineData, "YWJj");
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

test("normal and immediate fallback enqueue show only localized capacity toast through real IPC decoding", async () => {
  const before = globalThis.window;
  try {
    for (const immediate of [false, true]) {
      for (const details of [
        { queueFull: true, maxQueuedTurnsPerSession: 100 },
        { error: { data: { errorCode: "AGENT_BUSY", details: { queueFull: true, maxQueuedTurnsPerSession: 7 } } } },
        { data: { queueFull: true, maxQueuedTurnsPerSession: 0 } },
      ]) {
        const { get, slice, draft, toasts } = fixture();
        get().agentStatuses = {}; // Immediate's missing-turn fallback must keep the draft too.
        api.queuePrompt = realQueuePrompt;
        globalThis.window = { piDesktop: { invoke: async () => ({ ok: false, error: {
          code: "AGENT_BUSY", message: "Agent cannot accept another turn", details,
        } }) } };
        api.prioritizeQueuedPrompt = async () => assert.fail("rejected enqueue cannot steer");
        const originalDraft = structuredClone(draft);
        assert.equal(await slice.sendPrompt("full", draft, undefined, immediate), false);
        const limit = details.maxQueuedTurnsPerSession ?? details.error?.data.details.maxQueuedTurnsPerSession ?? details.data.maxQueuedTurnsPerSession;
        assert.deepEqual(toasts, [zhCN.chat.queueFull.replace("{{limit}}", String(limit))]);
        assert.doesNotMatch(toasts[0], /[a-z]/i);
        assert.deepEqual(draft, originalDraft);
        assert.equal(get().messages.length, 0);
        assert.deepEqual(get().queuedPrompts.s1.map(row => row.id), ["q1"]);
      }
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

test("Ctrl+Enter retains one body object through admission and steering without a visible queue flash", async () => {
  const { get, slice, draft, transcriptOps } = fixture();
  get().queuedPrompts = {};
  let admit, deliver, entry;
  api.queuePrompt = (request) => new Promise((resolve) => {
    entry = { ...request, id: "inline", position: 1, createdAt: new Date().toISOString() };
    admit = () => resolve(entry);
  });
  api.prioritizeQueuedPrompt = () => new Promise((resolve) => { deliver = resolve; });
  const sending = slice.sendPrompt("INLINE", draft, undefined, true);
  const original = get().messages[0];
  assert.equal(original.content, "INLINE");
  assert.equal(original.steering, true);
  assert.ok(get().queuedPrompts.s1.every((item) => item.presentedInTranscript));
  // A queue event can precede the queuePrompt ACK; it must also be suppressed.
  slice.applyQueueChanged({ sessionId: "s1", entries: [entry] });
  assert.ok(get().queuedPrompts.s1.every((item) => item.presentedInTranscript));
  admit();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(get().messages[0], original);
  assert.ok(get().queuedPrompts.s1.every((item) => item.presentedInTranscript));
  slice.applyQueueChanged({ sessionId: "s1", entries: [{ ...entry, queueStatus: "sending" }] });
  assert.ok(get().queuedPrompts.s1.every((item) => item.presentedInTranscript));
  deliver({ delivery: "steered" });
  assert.equal(await sending, true);
  assert.strictEqual(get().messages[0], original);
  assert.deepEqual(transcriptOps, [["insert", original.id]], "no remove/reinsert cycle");
  assert.equal(get().queuedPrompts.s1.length, 0);
});

test("inline fallback, uncertain ACK and cleanup errors reveal the durable row and preserve attachments", async () => {
  for (const outcome of ["queued", "ambiguous", "cleanup", "approval"]) {
    const { get, slice, draft } = fixture();
    get().queuedPrompts = {};
    api.queuePrompt = async (request) => {
      if (outcome === "approval") get().pendingPlans.s1 = { status: "pending" };
      return { ...request, id: "inline", position: 1, createdAt: new Date().toISOString() };
    };
    api.prioritizeQueuedPrompt = async () => {
      if (outcome === "ambiguous") throw new Error("ACK lost");
      return outcome === "cleanup" ? { delivery: "steered", cleanupPending: true } : { delivery: "queued" };
    };
    assert.equal(await slice.sendPrompt("INLINE", draft, undefined, true), true, "durable admission succeeded");
    const [item] = get().queuedPrompts.s1;
    assert.equal(item.presentedInTranscript, false, outcome);
    assert.equal(item.sendingNow, false, outcome);
    assert.deepEqual(item.draft, draft);
    assert.equal(get().messages.length, outcome === "cleanup" ? 1 : 0);
    if (outcome === "ambiguous") assert.equal(item.queueStatus, "ambiguous");
    if (outcome === "cleanup") assert.equal(item.queueStatus, "delivered");
  }
});

test("inline lost ACK never removes a confirmed echo and never leaves the receipt hidden", async () => {
  const { get, slice, draft } = fixture();
  get().queuedPrompts = {};
  let echo;
  api.queuePrompt = async (request) => ({ ...request, id: "inline", position: 1, createdAt: new Date().toISOString() });
  api.prioritizeQueuedPrompt = async () => {
    echo = { ...get().messages[0], status: "complete" };
    get().messages = upsertLiveSessionMessage(get().messages, echo);
    throw new Error("ACK lost after echo");
  };
  assert.equal(await slice.sendPrompt("INLINE", draft, undefined, true), true);
  assert.strictEqual(get().messages[0], echo);
  assert.equal(get().queuedPrompts.s1[0].presentedInTranscript, false);
  assert.equal(get().queuedPrompts.s1[0].queueStatus, "ambiguous");
});

test("a late pre-steering queue snapshot cannot resurrect the delivered inline message", async () => {
  const { get, slice, draft } = fixture();
  get().queuedPrompts = {};
  let entry, staleRefresh, refreshes = 0;
  api.queuePrompt = async (request) => (entry = { ...request, id: "inline", position: 1, createdAt: new Date().toISOString() });
  api.prioritizeQueuedPrompt = async () => ({ delivery: "steered" });
  api.listQueuedPrompts = () => {
    if (++refreshes === 1) return new Promise((resolve) => { staleRefresh = resolve; });
    return Promise.resolve({ entries: [] });
  };
  assert.equal(await slice.sendPrompt("INLINE", draft, undefined, true), true);
  staleRefresh({ entries: [entry] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(get().queuedPrompts.s1?.length ?? 0, 0);
  assert.equal(get().messages.length, 1);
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
