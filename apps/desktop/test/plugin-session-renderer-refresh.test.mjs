import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { api } = await import("../src/lib/api.ts");
const { captureComposerDraft, readComposerDraft } = await import("../src/lib/composer-draft-cache.ts");
const { ComposerSuggestionBridge } = await import("../src/features/chat/composer/plugins/suggestion-bridge.ts");
const { useAppStore: store } = await import("../src/stores/app-store.ts");
const { refreshPluginSessionChange } = await import("../src/stores/runtime/plugin-session-refresh.ts");
const get = store.getState;
const rows = content => [{ id: "same-row", role: "user", content, status: "complete" }];
const detail = (id, text) => ({ session: { id, messages: rows(text), messageStart: 7, hasMoreBefore: true } });

function setup(t, id) {
  const other = `${id}-other`;
  const sessions = [id, other].map(key => ({ id: key, title: key, mode: "agent", messageCount: 1 }));
  const messages = rows("old");
  store.setState({
    ...store.getInitialState(), sessions, activeSessionId: id, messages,
    retainedSessionIds: [id, other], retainedTranscripts: { [id]: messages, [other]: rows("background") },
    transcriptViews: { [id]: { messages, loading: "before" }, [other]: { messages: rows("stale") } },
    sessionHistory: { [id]: { messageStart: 4 }, [other]: { messageStart: 3 } },
    navStack: [{ page: "chat", sessionId: id }], openProjectPaths: ["/one"], page: "settings",
  }, true);
  const bridge = new ComposerSuggestionBridge();
  bridge.register({ sessionId: id, read: () => ({ sessionId: id, text: "", references: [], revision: 1 }) });
  const target = { sessionId: id, pluginId: "predictor", turnId: "turn", retainForSession: true };
  assert.equal(bridge.probe({ ...target, requestId: "probe" }).shown, true);
  assert.equal(bridge.offer({ ...target, requestId: "offer", probeId: "probe", text: "suggested",
    candidates: ["suggested"], expiresAt: Number.MAX_SAFE_INTEGER }).shown, true);
  t.after(() => bridge.dispose());
  const host = { sessions };
  const reads = [];
  t.mock.method(api, "listSessions", async () => ({ sessions: host.sessions }));
  t.mock.method(api, "getSession", (key, options) => {
    const pending = Promise.withResolvers();
    reads.push({ ...pending, key, options });
    return pending.promise;
  });
  t.mock.method(api, "assistantSnapshot", async () => ({ sessions: [] }));
  t.mock.method(api, "getStatus", async () => ({ status: {} }));
  t.mock.method(api, "pendingPlans", async () => ({ plans: [] }));
  const change = (method, sessionId = id) => refreshPluginSessionChange({
    reason: `plugin.session.${method}`, sessionId, projectPath: "/closed", selectSessionId: other,
  }, get(), bridge);
  const select = key => get().selectSession(key, { skipModelPin: true });
  return { id, other, bridge, host, reads, change, select };
}

for (const method of ["appendMessage", "replaceMessages", "deleteMessage", "truncateFrom"]) {
  test(`${method}: refresh the bounded page without navigation, draft changes or stale reading rows`, async t => {
    const { id, host, bridge, reads, change } = setup(t, method);
    const before = get();
    host.sessions = [{ ...host.sessions[0], title: "updated" }];
    const refresh = change(method);
    assert.equal(bridge.get(), null);
    assert.equal(reads[0].key, id);
    assert.ok(reads[0].options.conversationLimit > 0 && reads[0].options.contentLimit > 0);
    captureComposerDraft(id, "typed during refresh", []);
    reads[0].resolve(detail(id, "rewritten"));
    await refresh;
    assert.deepEqual(get().messages, rows("rewritten"));
    assert.equal(get().retainedTranscripts[id], get().messages);
    assert.equal(get().transcriptViews[id], undefined);
    assert.equal(get().sessionHistory[id].messageStart, 7);
    assert.equal(get().sessions[0].title, "updated");
    assert.equal(readComposerDraft(id).text, "typed during refresh");
    for (const key of ["activeSessionId", "page", "navStack", "openProjectPaths"]) assert.equal(get()[key], before[key]);
  });
}

test("rename and unaddressed changes only update the catalog; imports and other events fall through", async t => {
  const { id, bridge, host, reads, change } = setup(t, "rename");
  const before = get();
  host.sessions = [{ ...host.sessions[0], title: "renamed" }];
  await change("rename");
  assert.equal(get().sessions[0].title, "renamed");
  host.sessions = [{ ...host.sessions[0], title: "automatic" }];
  await change("setAutoTitle");
  assert.equal(get().sessions[0].title, "automatic");
  await refreshPluginSessionChange({ reason: "plugin.session.delete" }, get(), bridge);
  await change("deleteMessage", " ");
  for (const reason of ["plugin.session.import", "plugin.session.importBatch", "session.collaboration", "other"]) {
    assert.equal(refreshPluginSessionChange({ reason, sessionId: id }, get(), bridge), undefined);
  }
  assert.equal(get().messages, before.messages);
  assert.equal(get().transcriptViews, before.transcriptViews);
  assert.equal(bridge.get().text, "suggested");
  assert.equal(reads.length, 0);
});

test("inactive mutation revokes stale prefetch and retained history before the next select", async t => {
  const { other, bridge, reads, select, change } = setup(t, "background");
  const before = get();
  const prefetch = get().prefetchSession(other);
  await change("replaceMessages", other);
  assert.equal(get().messages, before.messages);
  assert.equal(bridge.get().text, "suggested");
  assert.equal(get().retainedTranscripts[other], undefined);
  assert.equal(get().transcriptViews[other], undefined);
  assert.equal(get().sessionHistory[other], undefined);
  reads[0].resolve(detail(other, "stale prefetch"));
  await prefetch;
  const selection = select(other);
  assert.deepEqual(get().messages, []);
  reads[1].resolve(detail(other, "fresh"));
  await selection;
  assert.deepEqual(get().messages, rows("fresh"));
});

test("switching during reload never paints the obsolete frame on return or overwrites a newer turn", async t => {
  const { id, other, change, reads, select } = setup(t, "switch");
  const refresh = change("truncateFrom");
  const away = select(other);
  reads[1].resolve(detail(other, "other"));
  await away;
  reads[0].resolve(detail(id, "late"));
  await refresh;
  assert.deepEqual(get().messages, rows("other"));
  const back = select(id);
  assert.deepEqual(get().messages, []);
  reads[2].resolve(detail(id, "valid"));
  await back;
  const pending = change("appendMessage");
  const turn = rows("optimistic");
  store.setState({ messages: turn });
  reads[3].resolve(detail(id, "before submission"));
  await pending;
  assert.equal(get().messages, turn);
  store.setState({ runningSessions: { [id]: true } });
  await change("replaceMessages");
  assert.equal(get().messages, turn);
  assert.equal(reads.length, 4);
});

test("latest edit wins; active deletion fences reads and stale lists without promoting another pane", async t => {
  const { id, other, change, reads, bridge } = setup(t, "deleted");
  const first = change("replaceMessages");
  const last = change("deleteMessage");
  reads[1].resolve(detail(id, "latest"));
  await last;
  reads[0].resolve(detail(id, "obsolete"));
  await first;
  assert.deepEqual(get().messages, rows("latest"));
  const pending = change("appendMessage");
  captureComposerDraft(other, "keep me", []);
  await change("delete");
  reads[2].resolve(detail(id, "gone"));
  await pending;
  assert.equal(get().activeSessionId, undefined);
  assert.deepEqual(get().messages, []);
  assert.deepEqual(get().retainedSessionIds, []);
  assert.deepEqual(get().sessions.map(row => row.id), [other]);
  assert.equal(get().sessionDeletionStates[id], "deleted");
  assert.equal(get().page, "settings");
  assert.equal(bridge.get(), null);
  assert.equal(readComposerDraft(other).text, "keep me");
});

test("a delete receipt supersedes the older user selection, including its delayed detail", async t => {
  const { other, change, reads, select } = setup(t, "select-delete");
  const selection = select(other);
  await change("delete", other);
  reads[0].resolve(detail(other, "gone"));
  await selection;
  assert.equal(get().activeSessionId, undefined);
  assert.deepEqual(get().retainedSessionIds, []);
  assert.equal(get().selectingSessionId, undefined);
});

test("deleting an inactive session preserves the current draft, suggestion, navigation and visible history", async t => {
  const { id, other, change, bridge } = setup(t, "inactive-delete");
  captureComposerDraft(id, "still editing", []);
  captureComposerDraft(other, "discard", []);
  const before = get();
  await change("delete", other);
  assert.equal(readComposerDraft(id).text, "still editing");
  assert.equal(readComposerDraft(other), undefined);
  assert.equal(get().activeSessionId, id);
  assert.equal(get().messages, before.messages);
  assert.equal(get().transcriptViews[id], before.transcriptViews[id]);
  assert.equal(bridge.get().text, "suggested");
  assert.deepEqual(get().retainedSessionIds, [id]);
});

test("deletion cancels even a completed selection's still-pending workspace alignment", async t => {
  const { other, reads, change, select } = setup(t, "pending-alignment");
  const lookup = Promise.withResolvers();
  api.assistantSnapshot.mock.mockImplementation(() => lookup.promise);
  const activate = t.mock.method(api, "setProject", async path => ({ workspace: { path } }));
  store.setState({ sessions: get().sessions.map(s => s.id === other ? { ...s, projectPath: "/closed" } : s) });
  const selection = select(other);
  reads[0].resolve(detail(other, "selected"));
  await selection;
  await change("delete", other);
  lookup.resolve({ sessions: [] });
  await new Promise(setImmediate);
  assert.equal(activate.mock.callCount(), 0);
  assert.deepEqual(get().openProjectPaths, ["/one"]);
});
