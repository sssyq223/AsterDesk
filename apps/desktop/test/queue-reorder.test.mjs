import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import i18n from "i18next";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
const { api } = await import("../src/lib/api.ts");
const { reorderQueuedPrompt, QUEUE_DRAG_MIME } = await import("../src/lib/queued-prompts.ts");
const { hasComposerFileDrag, composerDropItems } = await import("../src/lib/composer-drop.ts");

function fixture() {
  const draft = { text: "original draft", fileReferences: [{ id: "image", kind: "image", path: "x.png", name: "x.png", inlineData: "YWJj" }] };
  const toasts = [];
  const rows = ["a", "b", "c"].map((id) => ({ id, sessionId: "s1", content: id, draft, createdAt: 1 }));
  let state = { activeSessionId: "s1", queuedPrompts: { s1: rows }, pendingPlans: {}, agentStatuses: {}, runningSessions: { s1: true }, sessions: [{ id: "s1" }], showToast: (message) => toasts.push(message) };
  const slice = createQueueSlice({ get: () => state, set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; }, runtime: {}, promptAttachmentsFromDraft: (refs) => refs });
  state = { ...state, ...slice };
  return { get: () => state, slice, draft, toasts, rows };
}
const destination = (targetId, placement = "before", sessionId = "s1") => ({ sessionId, targetId, placement });
const ids = (rows) => rows.map((row) => row.id);
const entries = (rows) => rows.map((row) => ({ ...row, createdAt: new Date(1).toISOString() }));

test("target order handles both edges, no-ops and all locked boundaries without losing attachments", () => {
  const f = fixture();
  const queues = f.get().queuedPrompts;
  assert.deepEqual(ids(reorderQueuedPrompt(queues, "s1", "c", destination("a")).s1), ["c", "a", "b"]);
  const end = reorderQueuedPrompt(queues, "s1", "a", destination("c", "after"));
  assert.deepEqual(ids(end.s1), ["b", "c", "a"]);
  assert.equal(end.s1[2].draft, f.draft);
  for (const target of [destination("a"), destination("b"), destination("missing"), destination("c", "after", "s2")]) {
    assert.equal(reorderQueuedPrompt(queues, "s1", "a", target), queues);
  }
  // In-flight transport stays a hard boundary: a move must not jump over a row
  // whose delivery is still being decided.
  const busy = { ...queues, s1: [queues.s1[0], { ...queues.s1[1], sendingNow: true }, queues.s1[2]] };
  assert.equal(reorderQueuedPrompt(busy, "s1", "a", destination("c", "after")), busy);
  assert.equal(reorderQueuedPrompt(busy, "s1", "c", destination("a")), busy);
  // Match Host boundaries: priority, transport and uncertain receipt rows cannot
  // be crossed or used as a drop target. Ordinary neighbours still reorder.
  for (const lock of [{ priority: 0 }, { sendingNow: true }, { queueStatus: "ambiguous" }, { queueStatus: "delivered" }]) {
    const locked = { ...queues, s1: [{ ...queues.s1[0], ...lock }, queues.s1[1], queues.s1[2]] };
    assert.equal(reorderQueuedPrompt(locked, "s1", "b", destination("a")), locked);
    assert.equal(reorderQueuedPrompt(locked, "s1", "c", destination("a", "after")), locked);
    assert.equal(reorderQueuedPrompt(locked, "s1", "a", destination("c")), locked);
    assert.deepEqual(ids(reorderQueuedPrompt(locked, "s1", "c", destination("b")).s1), ["a", "c", "b"]);
  }
});

test("pending rows reorder locally before Host admission without durable reorder IPC", async () => {
  const f = fixture();
  const pending = { ...f.rows[1], id: "pending:q1" };
  f.get().queuedPrompts.s1 = [f.rows[0], pending, f.rows[2]];
  api.reorderQueuedPrompt = async () => assert.fail("pending rows must not call durable reorder yet");
  await f.slice.moveQueuedPrompt("pending:q1", destination("a"));
  assert.deepEqual(ids(f.get().queuedPrompts.s1), ["pending:q1", "a", "c"]);
});

test("one durable move paints locally, avoids a stale refresh, and session switches never write into another session", async () => {
  const f = fixture();
  let release;
  let calls = 0;
  api.reorderQueuedPrompt = async (id, target) => {
    calls++;
    assert.equal(id, "c"); assert.deepEqual(target, destination("a"));
    await new Promise((resolve) => { release = resolve; });
    return { moved: true };
  };
  api.listQueuedPrompts = async (sessionId) => { assert.equal(sessionId, "s1"); return { entries: entries([f.rows[2], f.rows[0], f.rows[1]]) }; };
  const pending = f.slice.moveQueuedPrompt("c", destination("a"));
  assert.deepEqual(ids(f.get().queuedPrompts.s1), ["c", "a", "b"]);
  await f.slice.moveQueuedPrompt("c", destination("a"));
  assert.equal(calls, 1);
  f.get().activeSessionId = "s2";
  f.get().queuedPrompts.s2 = [{ ...f.rows[0], id: "other", sessionId: "s2" }];
  await f.slice.moveQueuedPrompt("c", destination("a"));
  release(); await pending;
  assert.deepEqual(ids(f.get().queuedPrompts.s1), ["c", "a", "b"]);
  assert.deepEqual(ids(f.get().queuedPrompts.s2), ["other"]);
  assert.deepEqual(f.get().queuedPrompts.s1[0].draft, f.draft);
});

test("failed reorder plus failed refresh preserves last confirmed order; later event recovers", async () => {
  const f = fixture();
  api.reorderQueuedPrompt = async () => { throw new Error("backend disk error"); };
  api.listQueuedPrompts = async () => { throw new Error("refresh offline"); };
  await f.slice.moveQueuedPrompt("c", destination("a"));
  assert.deepEqual(ids(f.get().queuedPrompts.s1), ["a", "b", "c"]);
  assert.deepEqual(f.toasts, ["backend disk error"]);
  f.slice.applyQueueChanged({ sessionId: "s1", entries: entries([f.rows[2], f.rows[0], f.rows[1]]) });
  assert.deepEqual(ids(f.get().queuedPrompts.s1), ["c", "a", "b"]);
  assert.deepEqual(f.get().queuedPrompts.s1[0].draft.fileReferences, f.draft.fileReferences);
});

test("queue MIME can never be interpreted as a file attachment", () => {
  const data = { types: [QUEUE_DRAG_MIME, "Files"], files: [{}], items: [{ kind: "file" }] };
  assert.equal(hasComposerFileDrag(data), false);
  assert.deepEqual(composerDropItems(data, () => { throw new Error("must not resolve file"); }), []);
});

test("full queue gives only localized limit and restores the entire composer draft", async () => {
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: { chat: { queueFull: "队列已满（最多 {{limit}} 条）。草稿已保留" } } } } });
  const f = fixture();
  api.queuePrompt = async (request) => {
    assert.deepEqual(request.attachments, f.draft.fileReferences);
    throw Object.assign(new Error("the session queue is full"), { details: { queueFull: true, maxQueuedTurnsPerSession: 100 } });
  };
  const source = readFileSync(new URL("../src/features/chat/composer/hooks/useComposerSubmit.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  new Function("require", "exports", code)((id) => {
    if (id === "react") return { useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}] };
    if (id === "@asterdesk/shared") return { serializeInlineComposerFileReferences: (text) => text, serializeComposerFileReferences: (text) => text };
    if (id.endsWith("/image-attachments")) return { isImageReference: (reference) => reference.kind === "image" };
    if (id.endsWith("/referenced-image-cache")) return { loadReferencedImage: async () => null };
    if (id.endsWith("/stores/app-store")) return { useAppStore: { getState: f.get } };
    if (id.endsWith("/assistant-reply-quote")) return { getAssistantReplyQuote: () => null };
    if (id.endsWith("/composer-draft-cache")) return { draftKeyForSession: (id) => id ?? "__home__" };
    return {}; // Unused enhancement/slash-command imports.
  }, exports);
  let visibleDraft = f.draft;
  const submit = exports.useComposerSubmit({
    value: f.draft.text, draftKey: "s1", activeSessionId: "s1", modelReady: true, sendBlocked: false, pasting: false, waitForPasting: () => null,
    activeFileReferences: f.draft.fileReferences, t: i18n.t.bind(i18n), sendPrompt: f.slice.sendPrompt, showToast: f.get().showToast,
    draft: { ref: { current: null }, fileReferencesRef: { current: f.draft.fileReferences }, draftSnapshot: () => f.draft,
      clearDraftForKey: () => { visibleDraft = null; },
      restoreDraftForKey: (key, draft) => { assert.equal(key, "s1"); visibleDraft = draft; } },
  });
  await submit.submit();
  assert.equal(visibleDraft, f.draft);
  assert.deepEqual(visibleDraft.fileReferences, f.draft.fileReferences);
  assert.equal(f.get().queuedPrompts.s1.length, 3);
  assert.deepEqual(f.toasts, ["队列已满（最多 100 条）。草稿已保留"]);
});

test("a restored Host queue retains persisted attachment references", async () => {
  const f = fixture();
  f.get().queuedPrompts = {};
  api.listQueuedPrompts = async () => ({ entries: [{ id: "restored", sessionId: "s1", content: "", createdAt: new Date(1).toISOString(), attachments: [{ path: "x.png", name: "x.png", kind: "image" }] }] });
  await f.slice.refreshQueuedPrompts("s1");
  assert.deepEqual(f.get().queuedPrompts.s1[0].draft.fileReferences, [{ path: "x.png", name: "x.png", kind: "image" }]);
});

test("reorder state races are localized and retain rows when refresh is offline", async () => {
  const { zhCN } = await import("../../../packages/i18n/src/locales/zh-CN/index.ts");
  await i18n.init({ lng: "zh-CN", resources: { "zh-CN": { translation: zhCN } } });
  for (const outcome of ["started", "unknown", "no-move"]) {
    const f = fixture();
    let refreshes = 0;
    api.reorderQueuedPrompt = async () => {
      if (outcome === "started") throw new Error("Error invoking remote method: only a queued turn can be reordered");
      if (outcome === "unknown") throw new Error("turn c is unknown");
      return { moved: false };
    };
    api.listQueuedPrompts = async () => { refreshes++; throw new Error("offline"); };
    await f.slice.moveQueuedPrompt("c", destination("a"));
    assert.deepEqual(ids(f.get().queuedPrompts.s1), ["a", "b", "c"]);
    assert.deepEqual(f.get().queuedPrompts.s1[2].draft, f.draft);
    assert.equal(refreshes, 1);
    assert.match(f.toasts[0], /任务已开始或队列状态已变化/);
    assert.doesNotMatch(f.toasts[0], /only a queued turn|is unknown/);
  }
});

test("receipt-locked or in-flight rows cannot submit reorder IPC", async () => {
  for (const flags of [{ sendingNow: true }, { queueStatus: "sending" }, { queueStatus: "ambiguous" }, { queueStatus: "delivered" }, { priority: 1 }]) {
    const f = fixture();
    Object.assign(f.get().queuedPrompts.s1[2], flags);
    api.reorderQueuedPrompt = async () => { assert.fail("must not reorder a protected row"); };
    await f.slice.moveQueuedPrompt("c", destination("a"));
    assert.deepEqual(ids(f.get().queuedPrompts.s1), ["a", "b", "c"]);
  }
});
