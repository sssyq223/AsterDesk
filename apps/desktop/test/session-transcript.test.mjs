import assert from "node:assert/strict";
import test from "node:test";
import {
  dedupeSessionMessages,
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
  optimisticUserMessage,
  projectMessageEnd,
  reconcileUserMessageEvent,
  removeLiveSessionMessage,
  upsertLiveSessionMessage,
} from "../src/lib/session-transcript.ts";

const message = (id, overrides = {}) => ({
  id,
  role: "assistant",
  content: id,
  createdAt: "2026-08-31T00:00:00.000Z",
  ...overrides,
});

test("durable reads keep a live assistant tail that is not persisted yet", () => {
  const durable = [message("user", { role: "user", content: "prompt" })];
  const live = [
    ...durable,
    message("answer", { content: "partial", status: "streaming" }),
  ];

  assert.deepEqual(
    mergeLiveSessionMessages(durable, live).map(({ id, content }) => ({ id, content })),
    [
      { id: "user", content: "prompt" },
      { id: "answer", content: "partial" },
    ],
  );
});

test("a durable completed row remains authoritative over a stale live copy", () => {
  const durable = [message("answer", { content: "final", status: "complete" })];
  const live = [message("answer", { content: "partial", status: "complete" })];

  assert.strictEqual(mergeLiveSessionMessages(durable, live), durable);
});

test("live-only terminal rows are retained when detail arrives during a turn", () => {
  const durable = [message("user", { role: "user", content: "prompt" })];
  const live = [
    ...durable,
    message("answer", { content: "final", status: "complete" }),
  ];

  assert.equal(mergeLiveSessionMessages(durable, live).at(-1).id, "answer");
});

test("a completed live tail is not covered until the durable page has it (D324)", () => {
  const user = message("user", { role: "user", content: "prompt" });
  const answer = message("answer", { content: "final", status: "complete" });
  const durable = [user];
  const live = [user, answer];

  assert.equal(durableCoversLiveSessionMessages(durable, live), false);
  assert.equal(durableCoversLiveSessionMessages([user, answer], live), true);
  assert.equal(durableCoversLiveSessionMessages(durable, undefined), true);
  assert.equal(durableCoversLiveSessionMessages(durable, []), true);
  assert.deepEqual(
    mergeLiveSessionMessages(durable, live).map((row) => row.id),
    ["user", "answer"],
  );
});

test("repeated transcript rows keep one position and the latest value", () => {
  const first = message("user", { role: "user", content: "first" });
  const replacement = message("user", { role: "user", content: "latest" });
  const tail = message("answer", { content: "tail" });
  const tailReplacement = message("answer", { content: "latest tail" });
  const end = message("end", { content: "end" });
  const duplicate = [first, replacement, tail, tailReplacement, end];

  const normalized = dedupeSessionMessages(duplicate);
  assert.deepEqual(normalized.map(({ id, content }) => ({ id, content })), [
    { id: "user", content: "latest" },
    { id: "answer", content: "latest tail" },
    { id: "end", content: "end" },
  ]);
  const unique = [first, tail];
  assert.strictEqual(dedupeSessionMessages(unique), unique);
  assert.deepEqual(
    mergeLiveSessionMessages([first, tail], duplicate).map(({ id, content }) => ({
      id,
      content,
    })),
    [
      { id: "user", content: "first" },
      { id: "answer", content: "tail" },
      { id: "end", content: "end" },
    ],
  );
  assert.deepEqual(
    mergeLiveSessionMessages(duplicate, [first, tail]).map(({ id, content }) => ({
      id,
      content,
    })),
    [
      { id: "user", content: "latest" },
      { id: "answer", content: "latest tail" },
      { id: "end", content: "end" },
    ],
  );
});

test("live event upserts preserve array identity for unchanged rows", () => {
  const original = [message("answer", { status: "streaming" })];
  const updated = upsertLiveSessionMessage(original, {
    ...original[0],
    content: "new partial",
  });

  assert.notStrictEqual(updated, original);
  assert.equal(updated[0].content, "new partial");
  assert.strictEqual(upsertLiveSessionMessage(original, original[0]), original);
  assert.strictEqual(removeLiveSessionMessage(original, "missing"), original);
});

test("a late canonical user event is inserted before the response it started", () => {
  const earlierAnswer = at("previous-answer", "2026-10-13T06:57:00.000Z", {
    content: "previous turn",
  });
  const interim = at("interim", "2026-10-13T06:58:56.200Z", {
    content: "I will continue after login",
    status: "streaming",
  });
  const lateUser = at("canonical-user", "2026-10-13T06:58:55.900Z", {
    role: "user",
    content: "I logged in for you",
    status: "complete",
  });

  assert.deepEqual(
    upsertLiveSessionMessage([earlierAnswer, interim], lateUser).map((row) => row.id),
    ["previous-answer", "canonical-user", "interim"],
  );
});

test("new assistant events retain host arrival order even with stale timestamps", () => {
  const existing = at("existing", "2026-10-13T06:58:56.200Z");
  const lateAssistant = at("late-assistant", "2026-10-13T06:58:55.900Z");
  assert.deepEqual(
    upsertLiveSessionMessage([existing], lateAssistant).map((row) => row.id),
    ["existing", "late-assistant"],
  );
});

test("optimistic user row carries the prompt and its file references under the renderer id (D288)", () => {
  const row = optimisticUserMessage(
    "11111111-2222-4333-8444-555555555555",
    "look at these",
    [
      { path: "/tmp/shot.png", name: "shot.png" },
      { path: "src/index.ts", name: "index.ts", kind: "file", mimeType: "text/plain" },
      { path: "/tmp/paste-1.txt", name: "paste-1.txt", token: "[paste #1]" },
    ],
    "2026-09-03T00:00:00.000Z",
  );
  assert.deepEqual(row, {
    id: "11111111-2222-4333-8444-555555555555",
    role: "user",
    content: "look at these",
    createdAt: "2026-09-03T00:00:00.000Z",
    status: "complete",
    attachments: [
      { kind: "image", name: "shot.png", ref: "/tmp/shot.png" },
      { kind: "file", name: "index.ts", ref: "src/index.ts", mimeType: "text/plain" },
    ],
  });
  assert.equal(
    "attachments" in optimisticUserMessage("id", "text only"),
    false,
    "a text-only prompt has no attachments key",
  );
});

test("host echo under the same id replaces the optimistic user row in place (D288)", () => {
  const optimistic = optimisticUserMessage("same-id", "/review src", [
    { path: "src/a.ts", name: "a.ts" },
  ]);
  const before = [message("earlier"), optimistic];
  const durable = message("same-id", {
    role: "user",
    content: "Review the code in src",
    command: "/review src",
    attachments: [{ kind: "file", name: "a.ts", ref: "sessions/x/a.ts" }],
  });
  const after = upsertLiveSessionMessage(before, durable);
  assert.equal(after.length, 2);
  assert.equal(after[1], durable);
  // A durable read that already holds the echo wins over the optimistic row;
  // one that does not yet hold it keeps the row visible.
  assert.deepEqual(mergeLiveSessionMessages([message("earlier"), durable], before), [
    message("earlier"),
    durable,
  ]);
  assert.deepEqual(mergeLiveSessionMessages([message("earlier")], before), before);
});

test("a queued turn without an optimistic row starts a new transcript turn", () => {
  const previous = message("previous-answer", {
    content: "previous reply",
    status: "complete",
  });
  const queued = message("queued-user", {
    role: "user",
    content: "queued follow-up",
    status: "complete",
  });

  const afterStart = reconcileUserMessageEvent([previous], queued);
  const afterEnd = reconcileUserMessageEvent(afterStart, queued);

  assert.deepEqual(afterStart.map((row) => row.id), ["previous-answer", "queued-user"]);
  assert.deepEqual(afterEnd.map((row) => row.id), ["previous-answer", "queued-user"]);
});

const at = (id, createdAt, overrides = {}) =>
  message(id, { createdAt, content: id, ...overrides });

test("a bounded durable page keeps a longer live history in chronological order (D317)", () => {
  const live = [
    at("old-1", "2026-09-05T00:00:00.000Z", { role: "user" }),
    at("old-2", "2026-09-05T00:00:01.000Z"),
    at("keep-1", "2026-09-05T00:00:02.000Z", { role: "user" }),
    at("keep-2", "2026-09-05T00:00:03.000Z"),
    at("prompt", "2026-09-05T00:00:04.000Z", { role: "user" }),
    at("answer", "2026-09-05T00:00:05.000Z", {
      content: "partial",
      status: "streaming",
    }),
  ];
  const durable = live.slice(2, 5);
  assert.deepEqual(
    mergeLiveSessionMessages(durable, live).map((row) => row.id),
    ["old-1", "old-2", "keep-1", "keep-2", "prompt", "answer"],
  );
});

test("a shifted durable window keeps the live prefix ahead of the new user row (D317)", () => {
  const live = [
    at("drop", "2026-09-05T00:00:00.000Z"),
    at("keep", "2026-09-05T00:00:01.000Z"),
    at("prompt", "2026-09-05T00:00:02.000Z", { role: "user" }),
  ];
  const durable = [
    at("keep", "2026-09-05T00:00:01.000Z"),
    at("prompt", "2026-09-05T00:00:02.000Z", {
      role: "user",
      content: "echoed",
    }),
  ];
  const merged = mergeLiveSessionMessages(durable, live);
  assert.deepEqual(
    merged.map((row) => row.id),
    ["drop", "keep", "prompt"],
  );
  assert.equal(merged.at(-1).content, "echoed");
});

test("older live rows appended after the durable page are healed back in front (D317)", () => {
  const durable = [
    at("keep-1", "2026-09-05T00:00:02.000Z"),
    at("prompt", "2026-09-05T00:00:03.000Z", { role: "user" }),
  ];
  const live = [
    ...durable,
    at("old-1", "2026-09-05T00:00:00.000Z", { role: "user" }),
    at("old-2", "2026-09-05T00:00:01.000Z"),
    at("answer", "2026-09-05T00:00:04.000Z", { status: "streaming" }),
  ];
  assert.deepEqual(
    mergeLiveSessionMessages(durable, live).map((row) => row.id),
    ["old-1", "old-2", "keep-1", "prompt", "answer"],
  );
});

test("an older page prepends ahead of the live window without overlap", () => {
  const older = [
    at("old-1", "2026-09-05T00:00:00.000Z", { role: "user" }),
    at("old-2", "2026-09-05T00:00:01.000Z"),
  ];
  const live = [
    at("keep-1", "2026-09-05T00:00:02.000Z", { role: "user" }),
    at("keep-2", "2026-09-05T00:00:03.000Z"),
  ];
  assert.deepEqual(
    mergeLiveSessionMessages(older, live).map((row) => row.id),
    ["old-1", "old-2", "keep-1", "keep-2"],
  );
});

test("a stale live row from a distant page region never prepends the durable page", () => {
  // Regression: a warm in-memory session held one old user row (plus its time
  // marker) from a region far older than the bounded page head. It is not a
  // predecessor of the page, so merging it painted one extra row that the
  // authoritative commit then removed, shifting the transcript on switch.
  const stale = at("stale", "2026-12-01T02:50:42.039Z", { role: "user" });
  const durable = [
    at("head", "2026-12-02T07:15:02.127Z", { role: "user" }),
    at("h1", "2026-12-02T07:15:20.000Z"),
    at("h2", "2026-12-02T07:15:41.000Z", { role: "user" }),
  ];
  const merged = mergeLiveSessionMessages(durable, [stale, ...durable]);
  assert.deepEqual(merged.map((row) => row.id), ["head", "h1", "h2"]);
  assert.equal(merged.length, durable.length);
});

test("live rows adjacent to the durable page head still prepend it", () => {
  const durable = [
    at("head", "2026-12-02T07:15:02.127Z", { role: "user" }),
    at("h1", "2026-12-02T07:15:20.000Z"),
  ];
  // Same conversational run as the page head: kept in front.
  const adjacent = [
    at("prev-0", "2026-12-02T06:40:00.000Z", { role: "user" }),
    at("prev-1", "2026-12-02T06:41:30.000Z"),
  ];
  assert.deepEqual(
    mergeLiveSessionMessages(durable, [...adjacent, ...durable]).map((row) => row.id),
    ["prev-0", "prev-1", "head", "h1"],
  );
  // Past the divider gap the row belongs to another run, not to this page.
  const beyondDivider = at("prev-far", "2026-12-02T00:00:00.000Z", { role: "user" });
  assert.deepEqual(
    mergeLiveSessionMessages(durable, [beyondDivider, ...adjacent.filter((row) => row.id === "prev-1"), ...durable])
      .map((row) => row.id),
    ["prev-1", "head", "h1"],
  );
  // The same holds when a previous merge left the distant row after the page.
  assert.deepEqual(
    mergeLiveSessionMessages(durable, [...durable, beyondDivider]).map((row) => row.id),
    ["head", "h1"],
  );
});

test("a durable-only new user row stays ahead of a live streaming tail (D317)", () => {
  const live = [
    at("keep", "2026-09-05T00:00:01.000Z"),
    at("answer", "2026-09-05T00:00:03.000Z", { status: "streaming" }),
  ];
  const durable = [
    at("keep", "2026-09-05T00:00:01.000Z"),
    at("prompt", "2026-09-05T00:00:02.000Z", { role: "user" }),
  ];
  assert.deepEqual(
    mergeLiveSessionMessages(durable, live).map((row) => row.id),
    ["keep", "prompt", "answer"],
  );
});


test("Ctrl+Enter durable echo cannot jump ahead of an older live assistant tail", () => {
  const user = message("original", { role: "user", createdAt: "2026-08-31T00:00:00.000Z" });
  const answer = message("answer", { status: "streaming", content: "partial", createdAt: "2026-08-31T00:00:01.000Z" });
  const inserted = message("inserted", { role: "user", createdAt: "2026-08-31T00:00:02.000Z" });
  // The durable echo can arrive before the live cache receives the optimistic row.
  const merged = mergeLiveSessionMessages([user, inserted], [user, answer]);
  assert.deepEqual(merged.map(m => m.id), ["original", "answer", "inserted"]);
  const updated = upsertLiveSessionMessage(merged, { ...answer, content: "still streaming" });
  assert.deepEqual(updated.map(m => m.id), ["original", "answer", "inserted"]);
  const final = mergeLiveSessionMessages([user, { ...answer, status: "complete" }, inserted], updated);
  assert.deepEqual(final.map(m => m.id), ["original", "answer", "inserted"]);
});

test("new canonical prompt stays before its newer streaming answer", () => {
  const old = message("old", { role: "user" });
  const prompt = message("new-prompt", { role: "user", createdAt: "2026-08-31T00:00:01.000Z" });
  const answer = message("new-answer", { status: "streaming", createdAt: "2026-08-31T00:00:02.000Z" });
  assert.deepEqual(mergeLiveSessionMessages([old, prompt], [old, answer]).map(m => m.id), ["old", "new-prompt", "new-answer"]);
});

test("guidance received before the first delta appears before the reserved stream row", () => {
  const empty = message("stream", { content: "", status: "streaming" });
  const first = message("g1", { role: "user", steering: true });
  const second = { ...first, id: "g2" };
  const pending = upsertLiveSessionMessage(upsertLiveSessionMessage([empty], first), second);
  assert.deepEqual(pending, [first, second, empty]);
  for (const fields of [{ content: "answer" }, { thinking: "working" }]) {
    const output = { ...empty, ...fields };
    const resumed = upsertLiveSessionMessage(pending, output);
    assert.deepEqual(resumed, [first, second, output]);
    const later = { ...second, id: "g3" };
    assert.deepEqual(upsertLiveSessionMessage(resumed, later), [...resumed, later]);
  }
});


test("Task snapshot monotonicity is scoped to the same row, invocation, and delegation", () => {
  const terminal = message("task-row", { role: "tool", toolName: "Task", toolCallId: "task-call",
    toolStatus: "success", status: "complete", content: "completed",
    toolResult: { details: { delegationId: "d1", status: "completed" } } });
  const stale = { ...terminal, content: "running",
    toolResult: { details: { delegationId: "d1", status: "running" } } };
  const rows = [terminal];
  // Active, cached and retained message_end paths all share this projection.
  assert.strictEqual(projectMessageEnd(rows, { type: "message_end", message: stale }), rows);
  for (const incoming of [
    { ...stale, id: "new-row", toolCallId: "new-call" },
    { ...stale, toolCallId: "new-call" },
    { ...stale, toolResult: { details: { delegationId: "d2", status: "running" } } },
    { ...terminal, content: "corrected failure", toolResult: { details: { delegationId: "d1", status: "failed" } } },
  ]) {
    assert.strictEqual(upsertLiveSessionMessage(rows, incoming).at(-1), incoming,
      "new invocation/handle and terminal corrections retain normal replacement semantics");
  }
  const ordinary = { ...terminal, toolName: "Read" };
  const ordinaryUpdate = { ...stale, toolName: "Read" };
  assert.strictEqual(upsertLiveSessionMessage([ordinary], ordinaryUpdate)[0], ordinaryUpdate);
});
