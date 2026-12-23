import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptReadingRuntime } = await import(
  "../src/stores/runtime/transcript-reading-runtime.ts"
);
const { preserveHydratedPageBodies, transcriptViewMessages, transcriptSelectionConversationLimit } = await import("../src/lib/transcript-reading.ts");
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { prepareTranscriptAction } = await import("../src/stores/runtime/transcript-action.ts");

const target = (messageId) => ({ sessionId: "s", messageId, query: "needle" });
const message = (id, content = id, extra = {}) => ({
  id,
  role: "user",
  content,
  createdAt: `2026-09-13T00:00:00Z`,
  ...extra,
});
const page = (messages, options = {}) => ({
  session: {
    id: "s",
    messages,
    messageStart: 20,
    messageEnd: 80,
    hasMoreBefore: true,
    hasMoreAfter: true,
    ...options,
  },
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

test("selection window counts complete conversation groups and stays bounded", () => {
  assert.equal(transcriptSelectionConversationLimit(undefined), 10);
  assert.equal(transcriptSelectionConversationLimit([]), 10);
  const rows = Array.from({ length: 11 }, (_, i) => [
    message(`user-${i}`),
    message(`steer-${i}`, "Steering", { steering: true }),
    message(`answer-${i}`, "Answer", { role: "assistant" }),
  ]).flat();
  assert.equal(transcriptSelectionConversationLimit(rows), 11);
  assert.equal(transcriptSelectionConversationLimit(rows.slice(0, 9)), 10);
  assert.equal(transcriptSelectionConversationLimit([...rows, ...rows, ...rows]), 20);
});

function reader(read, overrides = {}) {
  const errors = [];
  let runtime;
  let state = {
    activeSessionId: "s",
    messages: [message("tail")],
    sessionHistory: { s: { messageStart: 120, hasMoreBefore: true } },
    transcriptViews: {},
    retainedSessionIds: ["s"],
    retainedTranscripts: {},
    runningSessions: {},
    subagentPanel: null,
    showToast: (error) => errors.push(error),
    ...overrides,
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
      runtime?.reconcile(state, previous);
    },
  };
  runtime = createTranscriptReadingRuntime(access, read);
  return {
    ...access,
    ...runtime.actions,
    errors,
    view: () => state.transcriptViews.s,
    visible: () => transcriptViewMessages(state.messages, state.transcriptViews.s),
  };
}

test("a search jump keeps complete focused text without changing live/model input", async () => {
  const calls = [];
  const content = `${"prefix ".repeat(15_000)}needle`;
  const r = reader(async (...args) => {
    calls.push(args);
    return page([message("old", content)]);
  });
  const live = r.get().messages;
  await r.navigateTranscript(target("old"));
  assert.deepEqual(calls, [["s", { messageAround: "old", messageLimit: 60, contentLimit: 65536,
    toolContentLimit: 4096 }]]);
  assert.equal(r.visible()[0].content, content);
  assert.equal(r.view().focus.messageId, "old");
  assert.equal(r.view().loading, null);
  assert.equal(r.get().messages, live);
});

test("the latest click owns completion and obsolete errors", async () => {
  const first = deferred();
  const second = deferred();
  let count = 0;
  const r = reader(() => (++count === 1 ? first : second).promise);
  const a = r.navigateTranscript(target("a"));
  const b = r.navigateTranscript(target("b"));
  second.resolve(page([message("b")]));
  await b;
  first.reject(new Error("obsolete request"));
  await a;
  assert.equal(r.view().focus.messageId, "b");
  assert.deepEqual(r.errors, []);
});

test("both directions use physical cursors, deduplicate overlap, and preserve focused text", async () => {
  const calls = [];
  const responses = [
    page([message("a"), message("b", "full needle"), message("c")]),
    page([message("b", "clipped"), message("c"), message("d")], {
      messageStart: 70,
      messageEnd: 130,
      hasMoreAfter: false,
    }),
    page([message("z"), message("a")], { messageStart: 0, messageEnd: 20, hasMoreBefore: false }),
  ];
  const r = reader(async (_id, options) => {
    calls.push(options);
    return responses.shift();
  });
  await r.navigateTranscript(target("b"));
  await r.loadTranscriptPage("s", "after");
  assert.equal(calls[1].messageBefore, 140);
  await r.loadTranscriptPage("s", "before");
  assert.equal(calls[2].messageBefore, 20);
  assert.deepEqual(
    r.visible().map((item) => item.id),
    ["z", "a", "b", "c", "d"],
  );
  assert.equal(r.visible()[2].content, "full needle");
  assert.equal(r.view().hasMoreBefore, false);
  assert.equal(r.view().hasMoreAfter, false);
  await r.loadTranscriptPage("s", "after");
  assert.equal(calls.length, 3);
});

test("ordinary history uses the same page ownership and keeps receiving live output", async () => {
  const calls = [];
  const first = deferred();
  const r = reader(async (_id, options) => {
    calls.push(options);
    return calls.length === 1
      ? first.promise
      : page([message("oldest")], {
          messageStart: 0,
          messageEnd: 20,
          hasMoreBefore: false,
          hasMoreAfter: true,
        });
  });
  const live = r.get().messages;
  const loading = r.loadTranscriptPage("s", "before");
  await r.loadTranscriptPage("s", "before");
  assert.equal(calls.length, 1, "coalesce repeated top-boundary events");
  first.resolve(page([message("older")], { messageStart: 20, messageEnd: 120 }));
  await loading;
  assert.equal(r.get().messages, live, "reading does not hydrate model input");
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["older", "tail"],
  );
  r.set({
    runningSessions: { s: true },
    messages: [...live, message("stream", "partial", { status: "streaming" })],
  });
  await r.loadTranscriptPage("s", "before");
  assert.equal(
    calls[1].messageBefore,
    20,
    "continue the reading cursor, not the live cache cursor",
  );
  assert.equal(calls[1].conversationLimit, 10);
  assert.equal(calls[1].historyByteBudget, undefined);
  assert.equal(calls[1].historyRecordBudget, undefined);
  assert.equal(calls[1].toolContentLimit, 4096);
  assert.equal(calls[1].messageLimit, undefined);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["oldest", "older", "tail", "stream"],
  );
  assert.equal(r.visible().at(-1).content, "partial");
});

test("search supersedes an ordinary page and return-to-latest cancels historical paging", async () => {
  const older = deferred();
  const later = deferred();
  let count = 0;
  const r = reader(() => {
    count += 1;
    return count === 1
      ? older.promise
      : count === 2
        ? Promise.resolve(page([message("hit")]))
        : later.promise;
  });
  const normal = r.loadTranscriptPage("s", "before");
  await r.navigateTranscript(target("hit"));
  older.resolve(page([message("obsolete")]));
  await normal;
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["hit"],
  );
  const load = r.loadTranscriptPage("s", "after");
  r.returnToLatestTranscript("s");
  later.resolve(page([message("obsolete-later")]));
  await load;
  assert.equal(r.view(), undefined);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["tail"],
  );
});

test("a nested result opens its real Task and exposes its answer even outside the page", async () => {
  const child = message("child", "needle", {
    role: "assistant",
    parentToolCallId: "task-call",
    agentName: "reviewer",
  });
  const parent = message("parent-row", "", {
    role: "tool",
    toolName: "Task",
    toolCallId: "task-call",
  });
  const r = reader(async () => page([child], { navigationParent: parent }));
  await r.navigateTranscript(target("child"));
  assert.equal(r.get().subagentPanel.delegationId, "task-call");
  assert.equal(r.get().subagentPanel.searchRequestId, r.view().focus.requestId);
  const { entries } = buildTranscriptEntries(r.visible());
  const task = entries[0].parts[0].items[0];
  assert.equal(task.message.id, parent.id);
  assert.equal(task.delegate.items[0].message.id, child.id);
  assert.equal(r.view().messageStart, 20, "parent context does not move physical cursors");
  r.returnToLatestTranscript("s");
  assert.equal(r.get().subagentPanel, null);
});

test("a failed search cannot restore a cancelled page's loading state or ownership", async () => {
  const older = deferred();
  const search = deferred();
  let calls = 0;
  const r = reader(() => (++calls === 1 ? older.promise : search.promise));
  const loading = r.loadTranscriptPage("s", "before");
  const navigation = r.navigateTranscript(target("missing"));
  older.resolve(page([message("discarded")]));
  await loading;
  search.resolve({ session: null });
  await navigation;
  assert.equal(r.view().loading, null);
  assert.equal(r.view().focus, null);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["tail"],
  );
});

test("deleted targets and missing parent tasks report failure and preserve the previous view", async () => {
  for (const response of [
    page([message("different")]),
    page([message("deleted", "needle", { parentToolCallId: "missing" })]),
  ]) {
    const r = reader(async () => response);
    await r.navigateTranscript(target("deleted"));
    assert.deepEqual(
      r.visible().map((m) => m.id),
      ["tail"],
    );
    assert.equal(r.view().focus, null);
    assert.match(r.errors[0], /no longer exists/);
  }
});

test("new turns, pane eviction, and canonical edits invalidate pending reads", async () => {
  for (const change of [
    { runningSessions: { s: true } },
    { retainedSessionIds: [] },
    { messages: [message("tail", "edited with the same id")] },
    { messages: [] },
  ]) {
    const pending = deferred();
    const r = reader(() => pending.promise);
    const navigation = r.navigateTranscript(target("old"));
    r.set(change);
    pending.resolve(page([message("old")]));
    await navigation;
    assert.equal(r.view(), undefined);
    assert.deepEqual(r.errors, []);
  }
});

test("a session switch cannot let an old nested search open the new session's panel", async () => {
  const pending = deferred();
  const r = reader(() => pending.promise);
  const navigation = r.navigateTranscript(target("child"));
  r.set({ activeSessionId: "other", retainedSessionIds: ["other", "s"] });
  pending.resolve(
    page([message("child", "needle", { parentToolCallId: "task" })], {
      navigationParent: message("task", "", { role: "tool", toolName: "Task", toolCallId: "task" }),
    }),
  );
  await navigation;
  assert.equal(r.get().subagentPanel, null);
  assert.equal(r.view(), undefined);
});

test("a stale message action never expands the visible transcript", async () => {
  let state = {
    activeSessionId: "s",
    messages: [message("tail")],
    sessionHistory: { s: { hasMoreBefore: false } },
  };
  const access = {
    get: () => state,
    set: (patch) => {
      state = { ...state, ...patch };
    },
  };
  const full = [message("old"), message("tail")];
  let reads = 0;
  let cached;
  const runtime = {
    loadFullSessionMessages: async (_id, cache) => {
      assert.equal(cache, false);
      reads += 1;
      return full;
    },
    cacheSessionTranscript: (_id, messages) => {
      cached = messages;
    },
  };
  assert.equal(await prepareTranscriptAction(access, runtime, "tail"), state);
  assert.equal(reads, 0);
  assert.equal(await prepareTranscriptAction(access, runtime, "old"), null);
  assert.equal(reads, 0);
  assert.deepEqual(state.messages.map((message) => message.id), ["tail"]);
  assert.equal(cached, undefined);
  assert.deepEqual(state.sessionHistory.s, { hasMoreBefore: false });
});

test("action preparation cannot overwrite a later navigation or newly started turn", async () => {
  for (const change of [
    { activeSessionId: "other" },
    { isRunning: true },
    { messages: [message("tail", "edited")] },
  ]) {
    let state = { activeSessionId: "s", messages: [message("tail")], sessionHistory: {} };
    const pending = deferred();
    const read = prepareTranscriptAction(
      { get: () => state, set: () => assert.fail("stale action must not write") },
      {
        loadFullSessionMessages: () => pending.promise,
        cacheSessionTranscript: () => assert.fail("stale action must not replace the live cache"),
      },
      "old",
    );
    state = { ...state, ...change };
    pending.resolve([message("old")]);
    assert.equal(await read, null);
  }
});

test("a visible message acts immediately even when the tail is bounded or clipped", async () => {
  for (const history of [{ hasMoreBefore: true }, { hasMoreBefore: false, contentLimited: true }]) {
    const visible = message("visible", "current visible content");
    let state = {
      activeSessionId: "s",
      messages: [visible],
      sessionHistory: { s: history },
    };
    let reads = 0;
    const access = {
      get: () => state,
      set: (patch) => {
        state = { ...state, ...patch };
      },
    };
    const prepared = await prepareTranscriptAction(
      access,
      {
        loadFullSessionMessages: async () => {
          reads += 1;
          return [message("earlier"), visible];
        },
        cacheSessionTranscript: () => assert.fail("visible action must not replace the transcript"),
      },
      "visible",
    );
    assert.equal(prepared, state);
    assert.equal(reads, 0);
    assert.deepEqual(state.messages, [visible]);
    assert.equal(state.sessionHistory.s, history);
  }
});

test("paging during an existing stream never freezes its snapshot over newer tokens or completion", async () => {
  const delayed = deferred();
  const initial = message("reply", "first token", { role: "assistant", status: "streaming" });
  const r = reader(() => delayed.promise, { messages: [initial], runningSessions: { s: true } });
  const loading = r.loadTranscriptPage("s", "before");
  const streaming = { ...initial, content: "more tokens" };
  r.set({ messages: [streaming] });
  assert.equal(r.visible().at(-1), streaming);
  delayed.resolve(page([message("older"), initial], { messageStart: 0, hasMoreBefore: false }));
  await loading;
  assert.equal(r.visible().at(-1), streaming);
  const complete = { ...streaming, content: "complete answer", status: "complete" };
  r.set({ messages: [complete], runningSessions: {} });
  assert.deepEqual(
    r.visible().map((item) => item.id),
    ["older", "reply"],
  );
  assert.equal(r.visible().at(-1), complete);
});


const { preserveTranscriptPageBridge, isPreservedPageAdvance } = await import('../src/lib/transcript-reading.ts');
const { mergePagedSessionMessages } = await import('../src/lib/session-transcript.ts');
function gapFixture() {
  const rows = ['old','old-answer','request','answer','steering','final','new-request','new-answer'].map((id,i)=>message(id,id,{role:i%2?'assistant':'user',steering:id==='steering'}));
  const view={messages:rows.slice(0,2),messageStart:10,messageEnd:12,hasMoreBefore:true,hasMoreAfter:false,focus:null,loading:null};
  return {rows,view,next:rows.slice(6)};
}

test('bounded latest page preserves the displayed bridge including steering, without expanding latest cache',()=>{
 const {rows,view,next}=gapFixture();
 const latest=mergePagedSessionMessages(next,rows);
 assert.deepEqual(transcriptViewMessages(latest,view).map(m=>m.id),['old','old-answer','new-request','new-answer'],'reproduce old gap');
 const retained=preserveTranscriptPageBridge(view,rows,latest,16);
 assert.deepEqual(transcriptViewMessages(latest,retained).map(m=>m.id),rows.map(m=>m.id));
 assert.equal(latest.length,2);assert.equal(retained.messageStart,10);assert.equal(retained.messageEnd,17);
 assert.equal(isPreservedPageAdvance(retained,rows,latest),true);
 assert.equal(preserveTranscriptPageBridge(retained,rows,latest,16),retained,'same boundary is idempotent');
});

test('bridge does not guess across disjoint history or search, and missing interior live rows are not a page advance',()=>{
 const {rows,view,next}=gapFixture();
 for(const v of [{...view,focus:target('old')},{...view,hasMoreAfter:true},{...view,messages:[message('unknown')]}])assert.equal(preserveTranscriptPageBridge(v,rows,next,16),v);
 assert.equal(preserveTranscriptPageBridge(view,rows,[message('unknown')],16),view);
 const retained=preserveTranscriptPageBridge(view,rows,next,16);
 assert.equal(isPreservedPageAdvance(retained,rows,next.slice(0,1)),false);
});

test('in-flight history page retains bridge and completes after a bounded-page replacement',async()=>{
 const {rows,view,next}=gapFixture();const pending=deferred();
 const h=reader(()=>pending.promise,{messages:rows,transcriptViews:{s:view}});
 const work=h.loadTranscriptPage('s','before');
 const retained=preserveTranscriptPageBridge(h.view(),rows,next,16);
 h.set({transcriptViews:{s:retained}});h.set({messages:next});
 assert.ok(h.view(),'bounded advance must not clear reading view');
 pending.resolve(page([message('earlier'),...view.messages],{messageStart:9,messageEnd:12,hasMoreBefore:false,hasMoreAfter:true}));await work;
 assert.equal(h.view().loading,null);assert.equal(h.view().messageStart,9);
 assert.deepEqual(transcriptViewMessages(next,h.view()).map(m=>m.id),['earlier',...rows.map(m=>m.id)]);
 assert.deepEqual(h.errors,[]);
 h.set({messages:next.slice(0,1)});assert.equal(h.view(),undefined,'real deletion still invalidates reading view');
});

test('failed history request keeps the bridge added while waiting',async()=>{
 const {rows,view,next}=gapFixture();const pending=deferred();const h=reader(()=>pending.promise,{messages:rows,transcriptViews:{s:view}});
 const work=h.loadTranscriptPage('s','before');h.set({transcriptViews:{s:preserveTranscriptPageBridge(h.view(),rows,next,16)}});h.set({messages:next});
 pending.reject(new Error('offline'));await work;
 assert.equal(h.view().loading,null);assert.deepEqual(transcriptViewMessages(next,h.view()).map(m=>m.id),rows.map(m=>m.id));
});


test('successive shrinking pages keep a shared boundary without dropping intervening rounds', () => {
  const { rows, view, next } = gapFixture();
  const first = preserveTranscriptPageBridge(view, rows, next, 16);
  const live = [...next, message('third-request'), message('third-answer', '', {role:'assistant'})];
  const latest = live.slice(2);
  const second = preserveTranscriptPageBridge(first, live, latest, 18);
  assert.deepEqual(transcriptViewMessages(latest, second).map(m=>m.id), [...rows.map(m=>m.id), 'third-request', 'third-answer']);
  assert.equal(second.messages.at(-1).id, 'third-request');
  assert.equal(isPreservedPageAdvance(second, live, latest), true);
  assert.equal(isPreservedPageAdvance(second, live, [{...latest[0],content:'edited'},latest[1]]), false);
});


test("idle completion keeps the loaded history and pending page for proven append-only assistant output", async () => {
  const finalizing = message("answer", "partial", { role: "assistant", status: "streaming" });
  const prompt = message("prompt");
  const old = message("old");
  const view = { messages: [old, prompt, finalizing], messageStart: 10, messageEnd: 13,
    hasMoreBefore: true, hasMoreAfter: false, focus: null, loading: null };
  const request = deferred();
  const h = reader(() => request.promise, { messages: [prompt, finalizing], transcriptViews: { s: view } });
  const pending = h.loadTranscriptPage("s", "before");
  const owner = h.view();
  const completed = { ...finalizing, content: "partial and final chunk", status: "complete" };
  h.set({ messages: [prompt, completed] });
  assert.equal(h.view(), owner, "idle completion must not discard the history read owner");
  assert.deepEqual(transcriptViewMessages(h.get().messages, h.view()).map(m => m.id), ["old", "prompt", "answer"]);
  assert.equal(transcriptViewMessages(h.get().messages, h.view()).at(-1).content, completed.content);
  request.resolve(page([message("earlier"), old], { messageStart: 9, messageEnd: 11, hasMoreBefore: false }));
  await pending;
  assert.equal(h.view().loading, null);
  assert.deepEqual(transcriptViewMessages(h.get().messages, h.view()).map(m => m.id), ["earlier", "old", "prompt", "answer"]);
});

test("only explicit assistant streaming or preview expansion avoids rewrite invalidation", async () => {
  const { transcriptWasRewritten } = await import("../src/lib/transcript-reading.ts");
  const base = message("answer", "prefix", { role: "assistant", status: "streaming", activeRevision: 0 });
  for (const status of ["streaming", "complete"]) {
    assert.equal(transcriptWasRewritten([base], [{ ...base, status, content: "prefix extended" }]), false);
  }
  const preview = { ...base, status: "complete", displayTruncated: true };
  assert.equal(transcriptWasRewritten([preview], [{ ...preview, displayTruncated: false, content: "prefix full" }]), false);
  for (const [before, after] of [
    [base, { ...base, content: "different body" }],
    [base, { ...base, content: "prefix extended", activeRevision: 1 }],
    [{ ...base, status: "complete" }, { ...base, status: "complete", content: "prefix edited" }],
    [{ ...base, role: "user" }, { ...base, role: "user", content: "prefix edited" }],
    [base, { ...base, role: "user", content: "prefix extended" }],
    [base, { ...base, status: "aborted", content: "prefix extended" }],
    [base, { ...base, content: "pre" }],
  ]) assert.equal(transcriptWasRewritten([before], [after]), true);
  assert.equal(transcriptWasRewritten([base], []), true);
});


test("first page bridge requires an explicit previous physical window and retains only the retired prefix", () => {
  const oldAI = message("oldAI", "completed answer", { role: "assistant", status: "complete" });
  const prompt = message("currentUser");
  const stream = message("stream", "partial", { role: "assistant", status: "streaming" });
  const rows = [oldAI, prompt, stream];
  const next = rows.slice(1);
  const window = { messageStart: 40, hasMoreBefore: true };
  const view = preserveTranscriptPageBridge(undefined, rows, next, 85, window);
  assert.deepEqual(view.messages, [oldAI, prompt]);
  assert.equal(view.messageStart, 40, "physical offsets need not equal logical row counts");
  assert.equal(view.messageEnd, 86);
  assert.equal(isPreservedPageAdvance(view, rows, next), true);
  assert.deepEqual(transcriptViewMessages(next, view), rows);
  assert.equal(preserveTranscriptPageBridge(undefined, rows, next, 85), undefined);
  for (const start of [0, 39, 40]) {
    assert.equal(preserveTranscriptPageBridge(undefined, rows, next, start, window), undefined);
  }
  for (const invalid of [
    [], [message("unrelated")], [prompt],
    [{ ...prompt, content: "edited" }, stream],
    [prompt, { ...stream, activeRevision: 1 }],
  ]) assert.equal(preserveTranscriptPageBridge(undefined, rows, invalid, 85, window), undefined);
});


test('review: bounded preview shortening is page evidence, not a global rewrite exemption', async () => {
  const { transcriptWasRewritten } = await import('../src/lib/transcript-reading.ts');
  const old = message('old');
  const full = message('answer', 'complete full answer', { role: 'assistant', status: 'complete', activeRevision: 0 });
  const preview = { ...full, content: 'complete', displayTruncated: true };
  const previous = [old, full];
  const view = preserveTranscriptPageBridge(undefined, previous, [preview], 50, { messageStart: 40, hasMoreBefore: true });
  assert.ok(view, 'bounded same-revision prefix preview must not discard the bridge');
  assert.equal(isPreservedPageAdvance(view, previous, [preview]), true);
  const h = reader(async () => page([]), { messages: previous });
  h.set({ transcriptViews: { s: view }, messages: [preview] });
  assert.ok(h.view(), 'idle reconciliation accepts the one-shot page marker');
  assert.equal(transcriptWasRewritten([full], [preview]), true, 'ordinary edits retain strict semantics');
  for (const invalid of [[], [{ ...preview, content: 'different' }], [{ ...preview, displayTruncated: false }],
    [{ ...preview, activeRevision: 1 }], [{ ...preview, role: 'user' }]]) {
    assert.equal(preserveTranscriptPageBridge(undefined, previous, invalid, 50, { messageStart: 40, hasMoreBefore: true }), undefined);
  }
  h.set({ messages: [] });
  assert.equal(h.view(), undefined, 'deletion still retires the view');
});

test('displayed transcript payload refresh rejects role and revision identity changes', async () => {
  const { currentDisplayedTranscript } = await import('../src/lib/transcript-reading.ts');
  const old = message('old', 'partial', { role: 'assistant', status: 'streaming', activeRevision: 0 });
  const finished = { ...old, content: 'complete answer', status: 'complete' };
  assert.deepEqual(currentDisplayedTranscript([old], [finished]), [finished]);
  assert.deepEqual(currentDisplayedTranscript([old], [{ ...finished, role: 'user' }]), []);
  assert.deepEqual(currentDisplayedTranscript([old], [{ ...finished, activeRevision: 1 }]), []);
  assert.deepEqual(currentDisplayedTranscript([old], []), []);
});


test('review: local clamp requires displayed membership, an exact suffix, and a known cursor', async () => {
  const { preserveTranscriptPaintAhead, currentDisplayedTranscript } = await import('../src/lib/transcript-reading.ts');
  const rows = [message('old'), message('boundary'), message('tail')];
  const window = { messageStart: 40, hasMoreBefore: true };
  const next = rows.slice(1);
  assert.equal(preserveTranscriptPaintAhead(undefined, rows, rows, next), undefined);
  assert.equal(preserveTranscriptPaintAhead(undefined, [], rows, next, window), undefined);
  assert.equal(preserveTranscriptPaintAhead(undefined, rows, rows, [rows[1]], window), undefined);
  assert.equal(preserveTranscriptPaintAhead(undefined, rows, rows.slice(1), rows.slice(2), window), undefined, 'missing canonical IDs cannot be revived');
  assert.deepEqual(currentDisplayedTranscript(rows, rows.slice(1)), []);
  const search = { messages: rows, messageStart: 40, hasMoreBefore: true, hasMoreAfter: false, focus: target('old'), loading: null };
  assert.equal(preserveTranscriptPaintAhead(search, rows, rows, next, window), search);
  const view = preserveTranscriptPaintAhead(undefined, rows, rows, next, window);
  assert.deepEqual(view.messages, rows.slice(0, 2));
  assert.equal(view.messageStart, 40);
  assert.equal(view.messageEnd, undefined);
});

test("a warm page reuses identical rows and applies nested host corrections", () => {
  const window = { messageStart: 120, hasMoreBefore: true };
  const previous = [message("user"), message("tool", "output", { toolResult: { details: [1, 2] } })];
  const incoming = structuredClone(previous);
  assert.equal(preserveHydratedPageBodies(incoming, previous, 120, window), previous);
  incoming[1].toolResult.details[1] = 3;
  const changed = preserveHydratedPageBodies(incoming, previous, 120, window);
  assert.equal(changed[0], previous[0]);
  assert.equal(changed[1], incoming[1]);
});
