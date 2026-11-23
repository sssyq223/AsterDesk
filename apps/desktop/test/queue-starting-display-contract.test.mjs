import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { upsertLiveSessionMessage } = await import("../src/lib/session-transcript.ts");

const entry = { id: "q1", sessionId: "s1", userMessageId: "u1", content: "same words", position: 1, createdAt: "2026-10-27T09:00:00Z", queueStatus: "queued" };
const visible = rows => (rows ?? []).filter(row => !row.presentedInTranscript && !row.sendingNow && row.queueStatus !== "sending");
function fixture(background = false) {
  const cache = new Map(background ? [["s1", []]] : []);
  const publications = [];
  let state = { activeSessionId: background ? "other" : "s1", messages: [], queuedPrompts: {}, retainedTranscripts: {}, showToast() {} };
  const transcript = () => background ? cache.get("s1") ?? [] : state.messages;
  const publish = () => publications.push({ messages: [...transcript()], cards: visible(state.queuedPrompts.s1) });
  // Match session-runtime: background cache updates do not publish store state.
  const replace = messages => { if (background) cache.set("s1", messages); else { state.messages = messages; publish(); } };
  const slice = createQueueSlice({
    get: () => state,
    set(update) { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; publish(); },
    runtime: {
      sessionTranscriptCache: cache,
      optimisticUserMessageIds: () => new Set(),
      insertOptimisticUserMessage(_session, message) { replace(upsertLiveSessionMessage(transcript(), message)); },
      retractOptimisticUserMessage(_session, message) { replace(transcript().filter(row => row !== message)); },
    },
    promptAttachmentsFromDraft: refs => refs,
  });
  return { get: () => state, slice, transcript, replace, publications };
}
const dispatch = (f, status, entries = [], error) => f.slice.applyQueueChanged({ sessionId: "s1", entries, dispatch: { status, entry, ...(error ? { error } : {}) } });

// Characterization only: this deliberately fabricated event is NOT emitted by
// AgentHost.drainAdmitted, which shifts the entry before publishing starting.
test("synthetic starting plus the dequeued entry reproduces double presentation", () => {
  const f = fixture();
  dispatch(f, "starting", [entry]);
  assert.equal(f.transcript()[0].id, "u1");
  assert.equal(f.transcript()[0].queuedTurnStarting, true);
  assert.equal(visible(f.get().queuedPrompts.s1).length, 1);
  f.slice.applyQueueChanged({ sessionId: "s1", entries: [entry] });
  assert.equal(visible(f.get().queuedPrompts.s1).length, 1);
});

for (const background of [false, true]) {
  test(`Host-shaped starting removes the queue card (background=${background})`, () => {
    const f = fixture(background);
    f.slice.applyQueueChanged({ sessionId: "s1", entries: [entry] });
    f.publications.length = 0;
    dispatch(f, "starting");
    assert.equal(f.transcript().length, 1);
    assert.equal(visible(f.get().queuedPrompts.s1).length, 0);
    assert.equal(f.publications.some(frame => frame.messages.some(row => row.id === "u1") && frame.cards.some(row => row.userMessageId === "u1")), !background, "active runtime insertion publishes before applyQueueEntries; this is not proof of a painted React frame");
    f.slice.applyQueueChanged({ sessionId: "s1", entries: [] });
    assert.equal(visible(f.get().queuedPrompts.s1).length, 0);
    if (background) assert.deepEqual(f.get().messages, []);
  });
}

for (const canonical of [false, true]) {
  test(`failed dispatch retracts only its provisional object (canonical=${canonical})`, () => {
    const f = fixture();
    dispatch(f, "starting");
    const echo = { id: "u1", role: "user", content: entry.content, status: "complete", createdAt: entry.createdAt };
    if (canonical) f.replace([echo]);
    // An artificial returned entry tests retraction independently of Host's
    // actual failure event, which does not restore the dequeued entry.
    dispatch(f, "failed", [entry], "prepare failed");
    assert.equal(visible(f.get().queuedPrompts.s1).length, 1);
    if (canonical) assert.strictEqual(f.transcript()[0], echo);
    else assert.deepEqual(f.transcript(), []);
  });
}

test("Host-shaped starting preserves a different stable ID with identical text", () => {
  const f = fixture();
  const next = { ...entry, id: "q2", userMessageId: "u2" };
  f.slice.applyQueueChanged({ sessionId: "s1", entries: [entry, next] });
  dispatch(f, "starting", [next]);
  assert.deepEqual(visible(f.get().queuedPrompts.s1).map(row => row.userMessageId), ["u2"]);
  assert.equal(f.transcript()[0].id, "u1");
});
