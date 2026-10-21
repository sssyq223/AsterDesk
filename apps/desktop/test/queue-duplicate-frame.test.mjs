import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { api } = await import("../src/lib/api.ts");

const draft = { text: "", fileReferences: [] };

function fixture() {
  let state = {
    activeSessionId: "s1",
    queuedPrompts: {},
    pendingPlans: {},
    agentStatuses: { s1: { currentTurnId: "turn-1" } },
    runningSessions: { s1: true },
    sessions: [{ id: "s1" }],
    showToast: () => {},
  };
  const slice = createQueueSlice({
    get: () => state,
    set: (update) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
    runtime: {
      insertOptimisticUserMessage: () => {},
      retractOptimisticUserMessage: () => {},
    },
    promptAttachmentsFromDraft: (refs) => refs,
  });
  state = { ...state, ...slice };
  return { get: () => state, slice };
}

const contents = (get) => (get().queuedPrompts.s1 ?? []).map((row) => row.content);
const countOf = (get, text) => contents(get).filter((value) => value === text).length;

test("a snapshot that beats the admission reply does not draw the card twice", async () => {
  // The reply is streaming, so a queue refresh fires while `queuePrompt` is
  // still in flight. The host already lists the durable row carrying the same
  // userMessageId this client submitted, but the pending row has not been
  // replaced yet. Recognising the submission keeps one card on screen instead
  // of a mirror row plus a pending row with identical text.
  const f = fixture();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let submittedId;
  api.queuePrompt = async (request) => {
    submittedId = request.userMessageId;
    await gate;
    return {
      id: "host-1",
      sessionId: "s1",
      content: request.content,
      userMessageId: request.userMessageId,
      queueStatus: "queued",
      createdAt: new Date(1).toISOString(),
    };
  };
  // The host echoes the very id this client submitted.
  api.listQueuedPrompts = async () => ({
    entries: [
      {
        id: "host-1",
        sessionId: "s1",
        content: "hello",
        userMessageId: submittedId,
        queueStatus: "queued",
        createdAt: new Date(1).toISOString(),
      },
    ],
  });

  const sending = f.slice.sendPrompt("hello", draft);
  await Promise.resolve();
  await f.slice.refreshQueuedPrompts("s1");
  assert.equal(
    countOf(f.get, "hello"),
    1,
    `duplicate while the reply streams: ${JSON.stringify(f.get().queuedPrompts.s1)}`,
  );

  release();
  await sending;
  assert.equal(countOf(f.get, "hello"), 1, "must stay one card once confirmed");
});

test("two prompts with identical text still render as two cards", async () => {
  const f = fixture();
  const rows = [];
  api.queuePrompt = async (request) => {
    rows.push({
      id: `host-${rows.length + 1}`,
      sessionId: "s1",
      content: request.content,
      userMessageId: request.userMessageId,
      queueStatus: "queued",
      createdAt: new Date(1).toISOString(),
    });
    return rows[rows.length - 1];
  };
  api.listQueuedPrompts = async () => ({ entries: rows.map((row) => ({ ...row })) });

  assert.equal(await f.slice.enqueuePrompt("same words", draft), true);
  assert.equal(await f.slice.enqueuePrompt("same words", draft), true);
  f.slice.applyQueueChanged({ sessionId: "s1", entries: rows.map((row) => ({ ...row })) });

  assert.equal(countOf(f.get, "same words"), 2);
});
