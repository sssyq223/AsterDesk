import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { ComposerSuggestionBridge } = await import("../src/features/chat/composer/plugins/suggestion-bridge.ts");

function editor(sessionId = "a", changes = {}) {
  const state = { sessionId, draftKey: sessionId, projectPath: "/one", revision: 7, text: "", references: [], ...changes };
  return { sessionId, state, read: () => state, write(text, references, caret, focus) {
    Object.assign(state, { text, references, caret, focus });
  } };
}

const target = (requestId, sessionId = "a", extra = {}) => ({
  requestId, sessionId, pluginId: "demo", turnId: "turn", retainForSession: true, ...extra,
});
const offer = (probeId, sessionId = "a", extra = {}) => ({
  ...target("group-" + probeId, sessionId), probeId, text: "One", candidates: ["One", "Two"],
  controls: { navigate: true, regenerate: true }, expiresAt: Date.now() + 1000, ...extra,
});
const inactive = { shown: false, reason: "session-not-visible", retained: true };

test("shell transitions invalidate only retired owners, including unselected pending probes", () => {
  const bridge = new ComposerSuggestionBridge();
  const state = { activeProjectPath: "/one", workspace: { path: "/one" }, sessionDeletionStates: {},
    sessions: ["a", "b"].map(id => ({ id, projectPath: "/one" })) };
  for (const id of ["a", "b"]) {
    const release = bridge.register(editor(id));
    bridge.probe(target(id, id));
    bridge.offer(offer(id, id));
    release();
  }
  const b = bridge.register(editor("b"));
  const current = bridge.get();
  bridge.syncOwners({ ...state, activeSessionId: "b", workspace: { path: "/one/" },
    sessionDeletionStates: { a: "pending" } }, state);
  assert.equal(bridge.get(), current);
  bridge.syncOwners({ ...state, sessionDeletionStates: { a: "deleted" } }, state);
  assert.equal(bridge.get(), current);
  b();
  const a = bridge.register(editor());
  assert.equal(bridge.get(), null);
  bridge.probe(target("pending"));
  a();
  bridge.syncOwners({ ...state, sessions: [{ id: "a", projectPath: "/other" }] }, state);
  assert.equal(bridge.offer(offer("pending")).retained, undefined);
  bridge.register(editor("b"));
  assert.equal(bridge.get(), current);
  bridge.syncOwners({ ...state, workspace: { path: "/two" } }, state);
  assert.equal(bridge.get(), null);
  bridge.register(editor("b"));
  assert.equal(bridge.get(), null);
});

test("inactive delivery never borrows the active editor or slot; switching preserves selection, Tab consumes once", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const rows = new Map();
  const bridge = new ComposerSuggestionBridge({ getItem: key => rows.get(key) ?? null,
    setItem: (key, value) => rows.set(key, value), removeItem: key => rows.delete(key) });
  const a = editor(), b = editor("b");
  const leave = bridge.register(a);
  assert.equal(bridge.probe(target("late")).shown, true);
  leave();
  const back = bridge.register(b);
  assert.equal(bridge.probe(target("b", "b")).shown, true);
  assert.deepEqual(bridge.offer(offer("b", "b")), { shown: true, retained: true });
  const visible = bridge.get();
  let changes = 0;
  const off = bridge.subscribe(() => changes++);
  b.read = () => assert.fail("another session's editor is private");
  assert.deepEqual(bridge.offer(offer("late")), inactive);
  assert.equal(bridge.offer(offer("late")).retained, undefined);
  assert.equal(bridge.get(), visible);
  assert.equal(changes, 0);
  off(); back();
  t.mock.timers.tick(120_000);
  const away = bridge.register(a);
  assert.equal(bridge.get().requestId, "group-late");
  assert.equal(bridge.get().turnId, "turn");
  assert.deepEqual(bridge.get().controls, { navigate: true, regenerate: true });
  assert.equal(bridge.cycle(1), true);
  away();
  assert.equal(rows.size, 0);
  const fresh = new ComposerSuggestionBridge();
  fresh.register(a);
  assert.equal(fresh.get(), null);
  bridge.register(a);
  assert.equal(bridge.get().group.index, 1);
  assert.equal(bridge.accept(), true);
  assert.equal(a.state.text, "Two");
  assert.equal(a.state.caret, 3);
  assert.equal(a.state.focus, true);
  a.state.text = "";
  bridge.register(a);
  assert.equal(bridge.get(), null);
});

test("only a visible empty composer issues a retained target; delivery is finite, opt-in and single use", () => {
  const bridge = new ComposerSuggestionBridge();
  assert.equal(bridge.probe(target("p")).shown, false);
  const a = editor();
  const leave = bridge.register(a);
  assert.equal(bridge.probe(target("p", "b")).shown, false);
  for (const change of [{ text: " " }, { references: [{}] }, { pasting: true }, { composing: true }]) {
    const original = { ...a.state };
    Object.assign(a.state, change);
    assert.equal(bridge.probe(target("p")).shown, false);
    Object.assign(a.state, original, { pasting: false, composing: false });
  }
  for (const invalid of [{ requestId: undefined }, { turnId: "other" }, { pluginId: "wrong" }, { candidates: [] },
    { expiresAt: null }, { expiresAt: NaN }, { expiresAt: Date.now() }, { retainForSession: false, controls: undefined }]) {
    assert.equal(bridge.probe(target("p")).shown, true);
    assert.equal(bridge.offer(offer("p", "a", invalid)).shown, false);
    assert.equal(bridge.offer(offer("p")).retained, undefined);
  }
  bridge.probe(target("ordinary", "a", { retainForSession: false }));
  assert.equal(bridge.offer(offer("ordinary")).retained, undefined);
  bridge.probe(target("away"));
  leave();
  assert.deepEqual(bridge.offer(offer("away")), inactive);
});

test("regeneration binds owner, turn and group; failed delivery preserves the old selection", () => {
  const bridge = new ComposerSuggestionBridge();
  bridge.register(editor());
  bridge.probe(target("p"));
  bridge.offer(offer("p"));
  bridge.cycle(-1);
  const old = bridge.get();
  const replace = { replaceRequestId: "group-p" };
  for (const stale of [{ pluginId: "other" }, { turnId: "other" }, { replaceRequestId: "wrong" }, { retainForSession: false }]) {
    assert.equal(bridge.probe(target("bad", "a", { ...replace, ...stale })).shown, false);
  }
  assert.equal(bridge.probe(target("retry", "a", replace)).shown, true);
  assert.equal(bridge.offer(offer("retry", "a", { expiresAt: 0 })).shown, false);
  assert.equal(bridge.get(), old);
  bridge.probe(target("replace", "a", replace));
  assert.equal(bridge.offer(offer("replace")).retained, true);
  assert.equal(bridge.get().requestId, "group-replace");
  assert.equal(bridge.get().group.index, 0);
  assert.equal(bridge.probe(target("stale", "a", replace)).shown, false);
  assert.equal(bridge.probe(target("pending", "a", { replaceRequestId: "group-replace" })).shown, true);
  bridge.dismiss();
  assert.equal(bridge.offer(offer("pending")).retained, undefined);
  bridge.register(editor());
  assert.equal(bridge.get(), null);
});

test("edits, ownership changes, clear, new turn and teardown invalidate retained groups and pending probes", () => {
  for (const change of [{ revision: 9 }, { draftKey: "different" }, { projectPath: "/two" }, { text: "x" },
    { references: [{ kind: "image" }] }, { composing: true }, { pasting: true }]) {
    const bridge = new ComposerSuggestionBridge();
    const leave = bridge.register(editor());
    bridge.probe(target("p")); bridge.offer(offer("p")); bridge.probe(target("q"));
    leave();
    const back = bridge.register(editor("a", change));
    assert.equal(bridge.get(), null);
    back();
    bridge.register(editor());
    assert.equal(bridge.offer(offer("q")).retained, undefined);
    assert.equal(bridge.get(), null);
  }
  for (const clear of [b => b.clear({ sessionId: "a" }), b => b.clear({ pluginId: "demo" }), b => b.clear(),
    b => b.clearRetained(), b => b.dispose(), b => b.draftEdited("a")]) {
    const bridge = new ComposerSuggestionBridge();
    const leave = bridge.register(editor());
    bridge.probe(target("p")); bridge.offer(offer("p")); bridge.probe(target("q"));
    leave(); clear(bridge);
    assert.equal(bridge.offer(offer("q")).retained, undefined);
    bridge.register(editor());
    assert.equal(bridge.get(), null);
  }
});

test("clear filters, active edits and newer ordinary offers respect session ownership", () => {
  const bridge = new ComposerSuggestionBridge();
  const leave = bridge.register(editor());
  bridge.probe(target("p")); leave();
  const other = bridge.register(editor("b"));
  bridge.clear({ sessionId: "b" }); bridge.clear({ pluginId: "other" }); bridge.dismiss();
  assert.deepEqual(bridge.offer(offer("p")), inactive);
  other();
  const a = editor();
  bridge.register(a);
  assert.equal(bridge.get().requestId, "group-p");
  a.state.revision++;
  assert.equal(bridge.accept(), false);
  assert.equal(a.state.text, "");
  bridge.probe(target("q")); bridge.offer(offer("q"));
  assert.equal(bridge.offer({ sessionId: "a", pluginId: "other", text: "ordinary", expiresAt: Date.now() + 1000 }).shown, true);
  bridge.register(a);
  assert.equal(bridge.get(), null);
});

test("an edit erased before publication still invalidates a target after deactivation", () => {
  const bridge = new ComposerSuggestionBridge();
  const a = editor();
  const leave = bridge.register(a);
  assert.equal(bridge.probe(target("p")).shown, true);
  a.state.revision += 2;
  bridge.publish(a);
  leave();
  assert.deepEqual(bridge.offer(offer("p")), { shown: false, reason: "stale-turn" });
});

test("clearing retained state does not consume a hidden Tab prediction", () => {
  const bridge = new ComposerSuggestionBridge();
  const a = editor();
  bridge.register(a);
  bridge.probe(target("p"));
  bridge.offer(offer("p"));
  const prediction = { sessionId: "a", pluginId: "pi.tab-prediction", turnId: "turn", text: "Predict", expiresAt: null };
  assert.equal(bridge.offer(prediction).shown, true);
  a.state.text = "private";
  bridge.draftEdited("a");
  bridge.publish(a);
  assert.equal(bridge.get(), null);
  bridge.clearRetained();
  a.state.text = "";
  bridge.publish(a);
  assert.equal(bridge.get().text, "Predict");
  bridge.dismiss();
  bridge.register(a);
  assert.equal(bridge.get(), null);
});

test("renderer retains only 64 sessions", () => {
  const bridge = new ComposerSuggestionBridge();
  for (let n = 0; n <= 64; n++) {
    const id = String(n);
    const leave = bridge.register(editor(id));
    bridge.probe(target(id, id));
    assert.equal(bridge.offer(offer(id, id)).retained, true);
    leave();
  }
  bridge.register(editor("0"));
  assert.equal(bridge.get(), null);
  bridge.register(editor("1"));
  assert.equal(bridge.get().requestId, "group-1");
});
