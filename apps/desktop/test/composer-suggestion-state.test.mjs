import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");

/*
 * The renderer half of `pi.composer.suggest`: whether an offer can go
 * on screen, what takes it down, and which key acts on it while the completion
 * list still owns Tab and the first Escape.
 */
const { ComposerSuggestionBridge } = await import(
  "../src/features/chat/composer/plugins/suggestion-bridge.ts"
);
const { composerSuggestionKeyAction } = await import(
  "../src/features/chat/composer/plugins/suggestion-keys.ts"
);

const SESSION = "session-1";
const TURN = "turn-1";

/** A composer that takes input, as `useComposerSuggestion` lends one. */
function makeHandle({
  sessionId = SESSION,
  text = "",
  references = [],
  caret = null,
} = {}) {
  return {
    state: { sessionId, text, references, caret, focused: false },
    read() {
      return {
        draftKey: this.state.sessionId || "home",
        sessionId: this.state.sessionId,
        text: this.state.text,
        pasting: this.state.pasting,
        references: this.state.references,
      };
    },
    focused() {
      return this.state.focused;
    },
    selection() {
      const end = this.state.caret ?? this.state.text.length;
      return { start: end, end };
    },
    write(nextText, nextReferences, nextCaret, focus) {
      this.state.text = nextText;
      this.state.references = nextReferences;
      this.state.caret = nextCaret;
      if (focus) this.state.focused = true;
    },
    async stage() {
      throw new Error("staging is not part of this test");
    },
  };
}

function offer(overrides = {}) {
  return {
    pluginId: "demo.suggestion",
    sessionId: SESSION,
    turnId: TURN,
    text: "Explain the failing test",
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

const probe = (requestId, overrides = {}) => ({
  requestId, pluginId: "demo.suggestion", sessionId: SESSION, turnId: TURN, ...overrides,
});
const group = (probeId, overrides = {}) => offer({
  probeId, text: "First", candidates: ["First", "Second", "Third"], ...overrides,
});

test("a plugin refreshing its target cannot evict another plugin's live probe", () => {
  const bridge = new ComposerSuggestionBridge();
  const release = bridge.register(makeHandle());
  try {
    bridge.probe(probe("first", { pluginId: "first" }));
    for (let i = 0; i < 64; i++) bridge.probe(probe(String(i)));
    assert.equal(bridge.offer(group("first", { pluginId: "first" })).shown, true);
  } finally {
    release();
  }
});

test("bounded probes coexist, respect clear filters and never replace the displayed line", () => {
  const bridge = new ComposerSuggestionBridge();
  assert.equal(bridge.probe(probe("none")).shown, false);
  const handle = makeHandle();
  bridge.register(handle);
  bridge.offer(offer());
  const current = bridge.get();
  assert.equal(bridge.probe(probe("wrong", { sessionId: "other" })).reason, "session-not-visible");
  for (let i = 0; i < 100; i++) assert.equal(bridge.probe(probe(String(i))).shown, true);
  assert.equal(bridge.offer(group("0")).shown, false);
  assert.equal(bridge.probe(probe("other", { pluginId: "other" })).shown, true);
  bridge.clear({ pluginId: "other" });
  assert.equal(bridge.offer(group("other", { pluginId: "other" })).shown, false);
  assert.equal(bridge.get(), current);
  assert.equal(bridge.offer(group("99")).shown, true);
  assert.equal(bridge.offer(group("98")).shown, false, "a successful offer invalidates older probes");
  assert.equal(bridge.offer(group("99")).shown, false, "no replay");
  assert.equal(bridge.get().text, "First");
  bridge.dismiss();
});

test("candidate groups require one matching probe, a finite lifetime and one to three valid lines", () => {
  const bridge = new ComposerSuggestionBridge();
  bridge.register(makeHandle());
  assert.equal(bridge.offer(group(undefined)).shown, false);
  for (const invalid of [{ pluginId: "other" }, { sessionId: "other" }, { turnId: "other" },
    { turnId: undefined }, { candidates: undefined }, { candidates: [] }, { candidates: ["Other"] },
    { candidates: ["First", " "] }, { candidates: ["First", "2", "3", "4"] }, { expiresAt: null },
    { expiresAt: Date.now() - 1 }]) {
    assert.equal(bridge.probe(probe("p")).shown, true);
    assert.equal(bridge.offer(group("p", invalid)).shown, false);
    assert.equal(bridge.offer(group("p")).shown, false, "a failed offer consumes its probe");
  }
  assert.equal(bridge.get(), null);
});

test("edits, attachments, paste, ownership changes and user actions invalidate a pending probe", () => {
  const bridge = new ComposerSuggestionBridge();
  const handle = makeHandle();
  let unregister = bridge.register(handle);
  for (const change of [{ text: "x" }, { references: [{ kind: "image" }] }, { pasting: true }]) {
    assert.equal(bridge.probe(probe("p")).shown, true);
    Object.assign(handle.state, change);
    bridge.publish(handle);
    assert.equal(bridge.probe(probe("blocked")).reason, "draft-not-empty");
    Object.assign(handle.state, { text: "", references: [], pasting: false });
    bridge.publish(handle);
    assert.equal(bridge.offer(group("p")).shown, false);
  }
  for (const invalidate of [() => bridge.clear({ sessionId: SESSION }), () => bridge.offer(offer()),
    () => bridge.dismiss(), () => bridge.accept(), () => { unregister(); unregister = bridge.register(handle); }]) {
    bridge.offer(offer());
    assert.equal(bridge.probe(probe("p")).shown, true);
    invalidate();
    handle.state.text = "";
    assert.equal(bridge.offer(group("p")).shown, false);
  }
  unregister();
});

test("cycling preserves the initial deadline and a last-moment attachment blocks group acceptance", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const bridge = new ComposerSuggestionBridge();
  const handle = makeHandle();
  bridge.register(handle);
  bridge.probe(probe("p"));
  bridge.offer(group("p", { expiresAt: 1020 }));
  t.mock.timers.tick(15);
  assert.equal(bridge.cycle(-1), true);
  assert.equal(bridge.get().text, "Third");
  t.mock.timers.tick(5);
  assert.equal(bridge.get(), null);
  bridge.probe(probe("q"));
  assert.equal(bridge.offer(group("q", { candidates: ["First", "Second"] })).shown, true);
  handle.state.references = [{ kind: "image" }];
  assert.equal(bridge.accept(), false);
  assert.equal(handle.state.text, "");
});

test("an offer shows only in the empty draft of the session it names", () => {
  const bridge = new ComposerSuggestionBridge();
  const handle = makeHandle();

  // No composer takes input: the window says so instead of queueing.
  assert.deepEqual(bridge.offer(offer()), { shown: false, reason: "unsupported" });

  const unregister = bridge.register(handle);
  assert.deepEqual(bridge.offer(offer()), { shown: true });
  assert.equal(bridge.get()?.text, "Explain the failing test");
  assert.deepEqual(bridge.offer(offer({ sessionId: "session-2" })), {
    shown: false,
    reason: "session-not-visible",
  });

  handle.state.text = "half a sentence";
  assert.deepEqual(bridge.offer(offer()), { shown: false, reason: "draft-not-empty" });

  // A staged attachment is a draft too, even with no text at all.
  handle.state.text = "";
  handle.state.references = [{ id: "ref-1" }];
  assert.deepEqual(bridge.offer(offer()), { shown: false, reason: "draft-not-empty" });

  unregister();
  assert.equal(bridge.get(), null);
});

test("an offer that is already over never appears", () => {
  const bridge = new ComposerSuggestionBridge();
  bridge.register(makeHandle());
  assert.deepEqual(bridge.offer(offer({ expiresAt: Date.now() - 1 })), {
    shown: false,
    reason: "stale-turn",
  });
  assert.equal(bridge.get(), null);
});

test("Tab writes the suggestion into the draft, keeps references, and ends it", () => {
  const bridge = new ComposerSuggestionBridge();
  const image = { id: "image-1" };
  const handle = makeHandle({ references: [] });
  bridge.register(handle);
  // The draft is empty when the offer lands; an image staged afterwards keeps
  // the suggestion, because a reference is not text.
  assert.deepEqual(bridge.offer(offer({ text: "Explain the failing test" })), { shown: true });
  handle.state.references = [image];

  assert.equal(bridge.accept(), true);
  assert.equal(handle.state.text, "Explain the failing test");
  assert.equal(handle.state.caret, "Explain the failing test".length);
  assert.equal(handle.state.focused, true);
  assert.deepEqual(handle.state.references, [image]);
  assert.equal(bridge.get(), null);
});

test("taking a suggestion the draft no longer fits is refused, not applied", () => {
  const bridge = new ComposerSuggestionBridge();
  const handle = makeHandle();
  bridge.register(handle);
  bridge.offer(offer());
  // The user typed in the same beat; the draft wins.
  handle.state.text = "mine";

  assert.equal(bridge.accept(), false);
  assert.equal(handle.state.text, "mine");
  assert.equal(bridge.get(), null);
});

test("typing, switching session and losing the composer all end the suggestion", () => {
  const bridge = new ComposerSuggestionBridge();
  const handle = makeHandle();
  bridge.register(handle);

  bridge.offer(offer());
  handle.state.text = "x";
  bridge.publish(handle);
  assert.equal(bridge.get(), null, "a first character ends it");

  handle.state.text = "";
  bridge.offer(offer());
  handle.state.sessionId = "session-2";
  bridge.publish(handle);
  assert.equal(bridge.get(), null, "the draft of another session ends it");

  handle.state.sessionId = SESSION;
  bridge.offer(offer());
  handle.state.text = "restored";
  bridge.publish(handle);
  handle.state.text = "";
  bridge.publish(handle);
  assert.equal(bridge.get(), null, "a suggestion never comes back after a change");

  bridge.offer(offer());
  assert.equal(bridge.get()?.text, "Explain the failing test");
  bridge.dismiss();
});

test("the host's clear names a plugin, a session, or nothing", () => {
  const bridge = new ComposerSuggestionBridge();
  bridge.register(makeHandle());

  bridge.offer(offer());
  bridge.clear({ pluginId: "other.plugin" });
  assert.notEqual(bridge.get(), null, "another plugin's clear is not mine");

  bridge.clear({ pluginId: "demo.suggestion", sessionId: "session-2" });
  assert.notEqual(bridge.get(), null, "another session's clear is not this one");

  bridge.clear({ pluginId: "demo.suggestion" });
  assert.equal(bridge.get(), null);

  bridge.offer(offer());
  bridge.clear();
  assert.equal(bridge.get(), null, "an unfiltered clear drops everything");
});

test("a newer suggestion takes the slot, and the old one expires on its own clock", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const bridge = new ComposerSuggestionBridge();
  bridge.register(makeHandle());

  bridge.offer(offer({ text: "first" }));
  bridge.offer(offer({ pluginId: "other.plugin", text: "second" }));
  assert.equal(bridge.get()?.text, "second");
  assert.equal(bridge.get()?.pluginId, "other.plugin");

  bridge.offer(offer({ text: "short-lived", expiresAt: Date.now() + 20 }));
  assert.equal(bridge.get()?.text, "short-lived");
  t.mock.timers.tick(20);
  assert.equal(bridge.get(), null, "a suggestion ends when its lifetime does");
});

test("bundled predictions survive time, restarts and image-only drafts until consumed", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const rows = new Map();
  const storage = {
    getItem: key => rows.get(key) ?? null,
    setItem: (key, value) => rows.set(key, value),
    removeItem: key => rows.delete(key),
    key: index => [...rows.keys()][index],
    get length() { return rows.size; },
  };
  const prediction = offer({ pluginId: "pi.tab-prediction", expiresAt: null });
  const image = { id: "img", kind: "image", path: "private.png" };
  const handle = makeHandle({ references: [image] });
  handle.modelKey = "provider/model";
  const first = new ComposerSuggestionBridge(storage);
  const leave = first.register(handle);
  assert.deepEqual(first.offer(prediction), { shown: true });
  t.mock.timers.tick(86400000);
  assert.equal(first.get()?.text, prediction.text);
  assert.equal(rows.size, 1);
  assert.doesNotMatch([...rows.values()][0], /private.png/);
  leave();
  assert.equal(first.get(), null);
  const next = new ComposerSuggestionBridge(storage);
  const other = makeHandle({ sessionId: "other" });
  const exit = next.register(other);
  next.restore(handle);
  next.restore(other);
  assert.equal(next.get(), null);
  exit();
  next.register(handle);
  next.restore(handle);
  assert.equal(next.get()?.text, prediction.text);
  next.publish(handle);
  assert.equal(next.accept(), true);
  assert.deepEqual(handle.state.references, [image]);
  assert.equal(handle.state.text, prediction.text);
  assert.equal(rows.size, 0);
  handle.state.text = "";
  assert.equal(next.offer(prediction).shown, true);
  handle.state.text = "文";
  next.publish(handle);
  assert.equal(next.get(), null);
  assert.equal(next.accept(), false);
  assert.equal(rows.size, 1);
  handle.state.text = "";
  next.publish(handle);
  assert.equal(next.get()?.text, prediction.text);
  next.dismiss();
  assert.equal(rows.size, 0);
  next.offer(prediction);
  const back = next.register(other);
  next.clear({ sessionId: SESSION });
  back();
  next.restore(handle);
  assert.equal(next.get(), null);
  assert.equal(rows.size, 0);
  next.offer(prediction);
  next.clear({ pluginId: prediction.pluginId });
  assert.equal(rows.size, 0);
  assert.equal(next.offer({ ...prediction, pluginId: "other" }).shown, false);
});

test("listeners see every change of the slot", () => {
  const bridge = new ComposerSuggestionBridge();
  bridge.register(makeHandle());
  let changes = 0;
  const off = bridge.subscribe(() => {
    changes += 1;
  });

  bridge.offer(offer());
  bridge.dismiss();
  off();
  bridge.offer(offer());
  assert.equal(changes, 2);
  bridge.dismiss();
});

test("the completion list keeps Tab, and the first Escape closes it", () => {
  const tab = { key: "Tab" };
  const escape = { key: "Escape" };
  const showing = { suggestion: true, completionItems: false, completionOpen: false };
  const listOpen = { suggestion: true, completionItems: true, completionOpen: true };

  assert.equal(composerSuggestionKeyAction(tab, showing), "accept");
  assert.equal(composerSuggestionKeyAction(escape, showing), "dismiss");
  assert.equal(composerSuggestionKeyAction(tab, listOpen), null, "the list owns Tab");
  assert.equal(
    composerSuggestionKeyAction(escape, { ...listOpen, completionItems: false }),
    null,
    "the first Escape closes the list",
  );
  assert.equal(
    composerSuggestionKeyAction(tab, { ...showing, suggestion: false }),
    null,
    "no suggestion, no key",
  );
  assert.equal(composerSuggestionKeyAction({ key: "Tab", shiftKey: true }, showing), null);
  assert.equal(composerSuggestionKeyAction({ key: "Tab", metaKey: true }, showing), null);
  assert.equal(composerSuggestionKeyAction({ key: "Enter" }, showing), null);
  assert.equal(composerSuggestionKeyAction({ key: "Escape", altKey: true }, showing), null);
});

test("a late key cannot accept a suggestion before its expiry callback runs", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const bridge = new ComposerSuggestionBridge();
  const handle = makeHandle();
  bridge.register(handle);
  bridge.offer(offer({ expiresAt: 2000 }));
  t.mock.timers.setTime(2000);
  assert.equal(bridge.accept(), false);
  assert.equal(handle.state.text, "");
});

test("the visible chat offers a placeholder and Tab edits the live draft without sending", { timeout: 90000 }, async () => {
  const { build } = await import("vite");
  const rendererRoot = join(desktop, "src/features/chat/composer");
  const entry = join(rendererRoot, "suggestion-fixture.jsx").replaceAll("\\", "/");
  const fixture = `
    import { act } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { ComposerInput } from "./ComposerInput";
    import { useComposerDraft } from "./hooks/useComposerDraft";
    import { composerSuggestion as slot } from "./plugins/suggestion-bridge";
    import { readEditorValue, editorSelectionRange } from "./editor";
    const check = (ok, label) => { if (!ok) throw Error(label); };
    const noop = () => {};
    const app = createRoot(document.getElementById("root"));
    const sessions = [{ id: "a", providerId: "demo", modelId: "group/model" }, { id: "b" },
      { id: "remote", source: "remote" }, { id: "cli", source: "pi-native" }];
    const state = globalThis.chat = { page: "chat" };
    const reports = globalThis.reports = [];
    let draft, sends = 0, completions = 0;
    const ac = { open: false, hasItems: false, close() { this.open = this.hasItems = false; } };
    let pasting = false;
    function Fixture({ id, blocked }) {
      draft = useComposerDraft({ variant: "docked", activeSessionId: id, workspacePath: "", sessions,
        composerPrefill: null, clearComposerPrefill: noop, invalidatePromptEnhancement: noop,
        t: key => key, inputBlocked: blocked });
      const session = sessions.find(s => s.id === id);
      return <ComposerInput inputRef={draft.ref} value={draft.value} placeholderText="Compose"
        suggestionSource={{ draft, session, invalidatePromptEnhancement: noop }} inputBlocked={blocked} pasting={pasting}
        composerAc={ac} onAcceptCompletion={() => completions++} onSubmit={() => sends++}
        onInput={draft.handleInput} onCompositionStart={() => draft.setComposing(true)}
        onCompositionEnd={() => draft.setComposing(false)} />;
    }
    const show = (id, blocked = false, pane = id) => flushSync(() => {
      Object.assign(state, { activeSessionId: id, retainedSessionIds: [pane] });
      app.render(<Fixture id={id} blocked={blocked} />);
    });
    const offer = (text = "Continue") => flushSync(() => slot.offer({ sessionId: state.activeSessionId,
      pluginId: "demo", text, expiresAt: Date.now() + 60000 }));
    const line = () => document.querySelector(".composer-suggestion-text")?.textContent;
    const press = (key, options = {}) => flushSync(() => draft.ref.current.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options })));
    const type = text => flushSync(() => {
      draft.ref.current.textContent = text;
      draft.ref.current.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: text ? "insertText" : "deleteContentBackward" }));
    });
    const nativeKey = key => act(() => new Promise(resolve => {
      document.addEventListener("input", () => queueMicrotask(resolve), { once: true });
      console.log("NATIVE_KEY " + key);
    }));
    const nativeIme = (text, commit = false) => act(() => new Promise(resolve => {
      globalThis.imeDone = resolve;
      console.log("NATIVE_IME " + JSON.stringify({ text, commit }));
    }));
    globalThis.fixtureDone = (async () => {
    try {
      if (location.hash === "#cleared") {
        show("b");
        check(!readEditorValue(draft.ref.current) && !line() && !reports.at(-1)?.restorePrediction, "cleared draft and prediction stay gone after another restart");
        show("a");
        check(readEditorValue(draft.ref.current) === "failed send", "failed send survives restart");
        app.unmount();
        document.getElementById("results").textContent = "restored";
        return;
      }
      if (location.hash === "#restart") {
        show("b");
        check(reports.at(-1)?.restorePrediction && !line(), "cold start waits for authorization");
        await Promise.resolve();
        flushSync(() => {});
        check(readEditorValue(draft.ref.current) === "两个" && !line() && !sends, "restore draft before exposing prediction");
        type("");
        check(line() === "Look at this image" && !sends, "erase after Electron restart reveals the original prediction");
        press("Escape");
        check(!line() && !localStorage.getItem("pi.desktop.tabPrediction.v1:b"), "Escape clears saved suggestion");
        show("a");
        check(readEditorValue(draft.ref.current) === "another draft" && !line(), "other session restored independently");
        flushSync(() => draft.clearDraftForKey("a"));
        check(!readEditorValue(draft.ref.current), "submitted text cleared");
        flushSync(() => draft.restoreDraftForKey("a", { text: "failed send", fileReferences: [] }));
        check(readEditorValue(draft.ref.current) === "failed send", "failed send restores text");
        app.unmount();
        document.getElementById("results").textContent = "restored";
        return;
      }
      show("a");
      const editor = draft.ref.current;
      editor.focus();
      check(reports.at(-1)?.modelKey === "demo/group/model", "active model key");
      check(offer().shown && line() === "Continue" && !readEditorValue(editor), "placeholder only");
      check(!document.querySelector(".composer-suggestion-hint"), "no visible keyboard hint");
      const probe = requestId => slot.probe({ requestId, sessionId: "a", pluginId: "demo", turnId: "t" }).shown;
      const group = (probeId, candidates = ["One", "Two", "Three"]) => flushSync(() => slot.offer({
        probeId, sessionId: "a", pluginId: "demo", turnId: "t", candidates, text: candidates[0], expiresAt: Date.now() + 60000,
      })).shown;
      const controls = () => document.querySelector(".composer-suggestion-controls");
      check(press("ArrowUp") && !controls(), "single suggestion leaves history alone");
      check(probe("start") && line() === "Continue" && group("start"), "probe does not displace current line");
      check(line() === "One" && controls().textContent === "1/3", "first candidate");
      press("ArrowDown", { isComposing: true });
      press("ArrowUp", { shiftKey: true });
      Object.assign(ac, { open: true, hasItems: true, items: [1, 2], highlight: 0, setHighlight(i) { this.highlight = i; } });
      press("ArrowDown"); press("Escape");
      check(ac.highlight === 1 && line() === "One", "IME, selection and autocomplete keep priority");
      check(!press("ArrowUp") && line() === "Three" && !press("ArrowDown") && line() === "One", "wrap both ways");
      const click = key => flushSync(() => controls().querySelector('[aria-keyshortcuts="' + key + '"]').click());
      editor.blur();
      click("ArrowUp");
      check(line() === "Three" && document.activeElement === editor, "previous button returns focus for Tab");
      click("ArrowDown"); click("ArrowDown");
      check(line() === "Two" && !readEditorValue(editor) && !sends && controls().textContent === "2/3", "cycle without writing");
      press("Tab");
      check(!controls() && !line() && readEditorValue(editor) === "Two" && editorSelectionRange(editor).start === 3 &&
        document.activeElement === editor && !sends, "Tab accepts only the selected candidate");
      flushSync(() => draft.applyEditorDraft("", [], 0));
      check(probe("single") && group("single", ["Solo"]) && !controls() && press("ArrowDown"), "one candidate leaves history alone");
      press("Escape");
      check(!line() && !readEditorValue(editor) && !sends, "Escape discards candidate");
      check(probe("edit"), "empty before edit");
      flushSync(() => { draft.applyEditorDraft("x", [], 1); draft.applyEditorDraft("", [], 0); });
      check(!group("edit"), "batched edit and erase still invalidate the probe");
      check(probe("paste"), "empty before paste");
      flushSync(() => editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true })));
      check(!group("paste"), "cancelled paste invalidates the probe");
      check(probe("ime"), "empty before IME");
      flushSync(() => draft.setComposing(true));
      check(!probe("blocked"), "IME blocks probing");
      flushSync(() => draft.setComposing(false));
      check(!group("ime"), "cancelled IME invalidates the probe");
      check(probe("visible") && group("visible") && probe("away"), "visible owner");
      show("b"); show("a");
      check(!line() && !group("away"), "switch away and back drops both group and probe");
      const retained = { sessionId: "a", pluginId: "demo", turnId: "t", retainForSession: true };
      const target = requestId => slot.probe({ ...retained, requestId }).shown;
      const deliver = probeId => flushSync(() => slot.offer({ ...retained, probeId, requestId: "group-" + probeId,
        candidates: ["First", "Second"], text: "First", expiresAt: Date.now() + 60000 }));
      check(target("late"), "empty draft issues a retained target");
      show("b"); type("other draft");
      check(deliver("late").retained && !line() && readEditorValue(editor) === "other draft", "inactive delivery leaves draft alone");
      show("a");
      check(line() === "First" && !readEditorValue(editor), "restore against incoming editor, not departing draft");
      press("ArrowDown"); show("b"); type(""); show("a");
      check(line() === "Second", "other editor's changes preserve the selected candidate");
      press("Tab");
      check(!line() && readEditorValue(editor) === "Second" && !sends, "consume restored candidate into draft only");
      type(""); show("b"); show("a");
      check(!line() && target("erased"), "acceptance is final");
      flushSync(() => { draft.applyEditorDraft("x", [], 1); draft.applyEditorDraft("", [], 0); });
      show("b");
      check(!deliver("erased").retained, "batched edit and erase invalidates even after switching away");
      show("a");
      check(target("clear") && deliver("clear").shown, "install before inactive clear");
      show("b"); flushSync(() => draft.clearDraftForKey("a")); show("a");
      check(!line(), "inactive clear invalidates the retained group");
      editor.focus();
      const stage = document.querySelector(".composer-input-stage");
      const wrap = document.querySelector(".composer-input-wrap");
      const longText = "那到底问题出在哪？是 anima-base-v1.0 这个模型文件损坏了，还是加载器与显存的设置不匹配？请分别说明检查步骤和解决方法。".repeat(2);
      for (const width of [640, 280, 160]) {
        wrap.style.width = width + "px";
        for (const text of [longText, "unbroken_".repeat(22)]) {
          press("Escape"); offer(text);
          const ghost = document.querySelector(".composer-placeholder-suggestion");
          const label = document.querySelector(".composer-suggestion-text");
          const style = getComputedStyle(ghost);
          const editorStyle = getComputedStyle(editor);
          const lineHeight = parseFloat(editorStyle.lineHeight);
          check(line() === text && !readEditorValue(editor), "full prediction stays outside draft");
          check(ghost.getBoundingClientRect().height > lineHeight * 2, "prediction wraps to multiple lines");
          check(ghost.scrollWidth <= ghost.clientWidth + 1 && stage.scrollWidth <= stage.clientWidth + 1, "no horizontal clipping");
          check(getComputedStyle(label).textOverflow !== "ellipsis" && style.whiteSpace === "pre-wrap", "no ellipsis or single-line truncation");
          check(style.fontFamily === editorStyle.fontFamily && style.fontSize === editorStyle.fontSize && style.lineHeight === editorStyle.lineHeight, "prediction matches editor typography");
          check(Math.abs(ghost.getBoundingClientRect().top - editor.getBoundingClientRect().top) < 1, "prediction and caret share origin");
          const previewHeight = stage.getBoundingClientRect().height;
          check(previewHeight >= lineHeight * 3 && previewHeight <= lineHeight * 7 + 1, "composer grows within normal height limit");
          stage.scrollTop = stage.scrollHeight;
          check(stage.scrollTop + stage.clientHeight >= ghost.offsetHeight - 1, "prediction tail remains reachable");
          press("Tab");
          check(readEditorValue(editor) === text && !line() && !sends, "wrapped acceptance preserves full editable draft without sending");
          check(Math.abs(stage.getBoundingClientRect().height - previewHeight) < 2, "acceptance preserves composer height");
          flushSync(() => draft.applyEditorDraft("", [], 0));
        }
      }
      const root = document.getElementById("root");
      root.classList.add("assistant-message-composer");
      root.style.width = "640px";
      for (const width of [480, 220]) {
        wrap.style.width = width + "px";
        press("Escape");
        flushSync(() => draft.applyEditorDraft("", [], 0));
        const emptyHeight = stage.getBoundingClientRect().height;
        offer("下一次是什么时候？");
        const ghost = document.querySelector(".composer-placeholder-suggestion");
        const ghostStyle = getComputedStyle(ghost);
        const editorStyle = getComputedStyle(editor);
        check(Math.abs(stage.getBoundingClientRect().height - emptyHeight) < 1, "assistant single-line prediction preserves compact empty height");
        check(Math.abs(emptyHeight - 36) < 1, "assistant empty editor is one compact line");
        check(ghostStyle.padding === editorStyle.padding && ghostStyle.lineHeight === editorStyle.lineHeight, "assistant prediction shares editor padding and line height");
        press("Tab");
        check(readEditorValue(editor) === "下一次是什么时候？" && Math.abs(stage.getBoundingClientRect().height - emptyHeight) < 1, "assistant single-line acceptance does not resize editor");
        flushSync(() => draft.applyEditorDraft("", [], 0));
        offer(longText);
        const wrappedHeight = stage.getBoundingClientRect().height;
        check(wrappedHeight > emptyHeight, "assistant long prediction grows like the regular assistant editor");
        stage.scrollTop = stage.scrollHeight;
        check(stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 1, "assistant long prediction tail remains reachable");
        press("Tab");
        check(readEditorValue(editor) === longText && !sends, "assistant acceptance preserves complete draft without sending");
        check(Math.abs(stage.getBoundingClientRect().height - wrappedHeight) < 2, "assistant wrapped acceptance preserves height");
        flushSync(() => draft.applyEditorDraft("", [], 0));
      }
      root.classList.remove("assistant-message-composer");
      root.style.width = "";
      wrap.style.width = "";
      offer();
      press("Tab", { isComposing: true });
      press("Escape", { keyCode: 229 });
      check(line() && !readEditorValue(editor), "IME owns keys");
      ac.open = ac.hasItems = true;
      press("Tab"); press("Escape");
      check(completions === 1 && line() && !ac.open, "autocomplete takes priority");
      press("Escape");
      check(!line() && !readEditorValue(editor), "dismiss");
      offer(); press("Tab");
      check(readEditorValue(editor) === "Continue" && !line() && !sends &&
        editorSelectionRange(editor).start === 8 && document.activeElement === editor, "accept and focus");
      check(offer().reason === "draft-not-empty", "accepted draft protected");
      show("b", false, "a");
      check(reports.at(-1) === null && !offer().shown, "cold switch");
      show("b");
      check(reports.at(-1)?.sessionId === "b" && !("modelKey" in reports.at(-1)), "new owner");
      offer();
      flushSync(() => draft.setComposing(true));
      check(!line() && !offer().shown, "composition clears and blocks");
      flushSync(() => draft.setComposing(false));
      offer();
      flushSync(() => draft.setFileReferences([{ id: "ref", sessionId: "b", name: "notes", path: "notes" }]));
      check(!line() && offer().reason === "draft-not-empty", "attachment clears and blocks");
      flushSync(() => draft.setFileReferences([]));
      const predict = () => flushSync(() => slot.offer({ sessionId: "b", turnId: "t", pluginId: "pi.tab-prediction", text: "Look at this image", expiresAt: null }));
      offer();
      pasting = true;
      show("b");
      check(!line() && !offer().shown, "ordinary suggestions are blocked during paste");
      check(predict().shown && line(), "persistent prediction");
      const photo = { id: "photo", kind: "image", sessionId: "b", name: "photo", path: "pending://clipboard/1" };
      flushSync(() => draft.replaceFileReferences([photo]));
      check(line() === "Look at this image", "prediction stays during image paste");
      pasting = false;
      flushSync(() => draft.replaceFileReferences([{ ...photo, path: "photo.png" }]));
      check(line() && predict().shown, "prediction stays after image save");
      check(localStorage.getItem("pi.desktop.tabPrediction.v1:b"), "saved before unmount");
      show("a");
      check(readEditorValue(editor) === "Continue", "outgoing editor contains another session's text");
      show("b");
      check(reports.at(-1)?.restorePrediction && !line(), "request authorization before display");
      await Promise.resolve();
      flushSync(() => {});
      check(line() === "Look at this image", "remount restores only after host authorization");
      press("Tab");
      check(!line() && readEditorValue(editor) === "Look at this image" && draft.activeFileReferences[0]?.path === "photo.png" && !sends, "accept preserves image");
      flushSync(() => draft.applyEditorDraft("", [], 0));
      check(predict().shown, "offer before text entry");
      type("文字");
      check(!line() && readEditorValue(editor) === "文字" && localStorage.getItem("pi.desktop.tabPrediction.v1:b"), "typing hides without consuming");
      type("");
      check(line() === "Look at this image" && !readEditorValue(editor), "erasing reveals the same placeholder");
      editor.focus();
      await nativeIme("ni");
      check(!line() && draft.composing, "native IME hides the prediction");
      await nativeIme("你", true);
      check(!draft.composing && readEditorValue(editor) === "你", "native IME commits Chinese text");
      await nativeKey("Backspace");
      check(line() === "Look at this image" && !readEditorValue(editor), "erasing committed Chinese reveals prediction: " + JSON.stringify({ dom: editor.innerHTML, value: draft.value, composing: draft.composing }));
      await nativeIme("ni");
      await nativeIme("n");
      check(draft.composing && readEditorValue(editor) === "n" && !line(), "editing an active composition keeps the IME text intact");
      await nativeIme("");
      check(line() === "Look at this image" && !readEditorValue(editor), "cancelling native IME reveals prediction");
      flushSync(() => editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      show("a");
      flushSync(() => {
        editor.replaceChildren(document.createElement("br"));
        editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertLineBreak" }));
      });
      flushSync(() => editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" })));
      check(readEditorValue(editor) === "\\n", "a late composition end cannot clear another session's newline");
      show("b");
      await Promise.resolve();
      flushSync(() => {});
      check(line() === "Look at this image", "return restores the prediction after host authorization");
      for (const text of ["字", "hello"]) {
        flushSync(() => draft.applyEditorDraft(text, [], text.length));
        editor.focus();
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        selection.removeAllRanges();
        selection.addRange(range);
        await nativeKey("Backspace");
        check(line() === "Look at this image" && !readEditorValue(editor), "select-all deletion restores prediction: " + JSON.stringify({ text, dom: editor.innerHTML, value: draft.value }));
      }
      editor.focus();
      flushSync(() => document.execCommand("insertText", false, "字"));
      check(!line() && readEditorValue(editor) === "字", "native typing hides the prediction");
      flushSync(() => document.execCommand("delete"));
      check(line() === "Look at this image" && !readEditorValue(editor), "native backspace restores prediction");
      flushSync(() => document.execCommand("undo"));
      check(!line() && readEditorValue(editor) === "字", "undo restores text");
      flushSync(() => document.execCommand("redo"));
      check(line() === "Look at this image" && !readEditorValue(editor), "redo restores prediction");
      type("a\\n");
      flushSync(() => {
        editor.replaceChildren(document.createElement("br"));
        editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      });
      check(!line() && readEditorValue(editor) === "\\n", "preserve an intentional remaining newline");
      flushSync(() => editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
      flushSync(() => editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" })));
      check(!line() && readEditorValue(editor) === "\\n", "composition cancellation never removes a pre-existing newline");
      type("");
      press("Escape");
      check(!line() && !localStorage.getItem("pi.desktop.tabPrediction.v1:b"), "dismiss after erasing");
      flushSync(() => slot.clear({ sessionId: "b" }));
      type("文字"); type("");
      check(predict().shown && line(), "erased before prediction arrived");
      flushSync(() => slot.clear({ sessionId: "b" }));
      type("文字");
      check(predict().reason === "draft-not-empty" && !line(), "late offer stays hidden behind text");
      type("");
      check(line() === "Look at this image", "late offer appears on erase");
      press("Tab");
      check(readEditorValue(editor) === "Look at this image" && !sends, "take restored line without sending");
      type("");
      check(!line(), "accepted prediction stays consumed");
      flushSync(() => draft.setComposing(true));
      check(!predict().shown && !line(), "prediction waits for IME");
      flushSync(() => draft.setComposing(false));
      check(line() === "Look at this image", "cancelled composition reveals prediction");
      press("Escape");
      offer(); show("b", true);
      check(!line() && reports.at(-1) === null && !offer().shown, "blocked input");
      for (const id of ["remote", "cli", null]) {
        show(id);
        check(!offer().shown && reports.at(-1) === null, "non-local or absent session");
      }
      show("a");
      type("another draft");
      show("b");
      type("两个");
      check(localStorage.getItem("pi.desktop.composerDraft.v1:b") === "两个", "save live input before blur or unmount");
      check(predict().reason === "draft-not-empty" && !line(), "save a late prediction behind the draft before quit");
      Object.defineProperty(document, "hidden", { value: true });
      flushSync(() => document.dispatchEvent(new Event("visibilitychange")));
      check(!line() && !offer().shown && reports.at(-1) === null, "hidden window");
      app.unmount();
      document.getElementById("results").textContent = "passed";
    } catch (error) {
      document.getElementById("results").textContent = String(error);
    }
    })();
  `;
  const bundle = await build({
    configFile: false, root: desktop, logLevel: "silent", esbuild: { jsx: "automatic" },
    plugins: [{ name: "isolated-suggestion-host", enforce: "pre",
      resolveId(id) {
        if (id.replaceAll("\\", "/") === entry) return entry;
        if (id.endsWith("/stores/app-store")) return "\0store";
        if (id.endsWith("/lib/api")) return "\0api";
      },
      load(id) {
        if (id === entry) return fixture;
        if (id === "\0store") return "export const useAppStore = select => select(globalThis.chat); useAppStore.getState = () => globalThis.chat;";
        if (id === "\0api") return "export const api = { async pluginComposerActiveSession(input) { globalThis.reports.push(input); return { ok:true, restorePrediction:true }; } };";
      },
    }],
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: { write: false, minify: false, lib: { entry, name: "SuggestionFixture", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
  const script = output.find(item => item.type === "chunk").code;
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "suggestion-"));
  try {
    const page = join(dir, "test.html");
    const css = readFileSync(join(desktop, "src/styles/composer.css"), "utf8") + "\n" +
      readFileSync(join(desktop, "src/components/assistant-identity.css"), "utf8");
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>:root { --font-composer: Arial, sans-serif; --text-base: 14px; --leading-body: 1.5; --font-weight-normal: 400; } * { box-sizing: border-box; } body { margin: 0; } ${css}</style><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script>`);
    const { electronBinary } = resolveElectronBinary(root);
    const main = join(dir, "main.cjs");
    writeFileSync(main, [
      'const { app, BrowserWindow } = require("electron");',
      'const path = require("node:path");',
      'app.setPath("userData", path.join(__dirname, "profile"));',
      'app.commandLine.appendSwitch("disable-gpu");',
      'app.commandLine.appendSwitch("disable-background-networking");',
      'app.whenReady().then(async () => {',
      '  const window = new BrowserWindow({ show: false, width: 1024, height: 768, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });',
      '  window.webContents.on("console-message", event => {',
      '    if (!event.message.startsWith("NATIVE_KEY ")) return;',
      '    const keyCode = event.message.slice("NATIVE_KEY ".length);',
      '    window.webContents.focus();',
      '    for (const type of ["keyDown", "keyUp"]) window.webContents.sendInputEvent({ type, keyCode });',
      '  });',
      '  window.webContents.debugger.attach("1.3");',
      '  window.webContents.on("console-message", event => {',
      '    if (!event.message.startsWith("NATIVE_IME ")) return;',
      '    const { text, commit } = JSON.parse(event.message.slice("NATIVE_IME ".length));',
      '    void window.webContents.debugger.sendCommand(commit ? "Input.insertText" : "Input.imeSetComposition", commit ? { text } : { text, selectionStart: text.length, selectionEnd: text.length })',
      '      .then(() => window.webContents.executeJavaScript("globalThis.imeDone()"))',
      '      .catch(error => { console.error(error); app.exit(1); });',
      '  });',
      '  try {',
      '    await window.loadFile(path.join(__dirname, "test.html"), { hash: process.argv.includes("--cleared") ? "cleared" : process.argv.includes("--restart-fixture") ? "restart" : "" });',
      '    await window.webContents.executeJavaScript("globalThis.fixtureDone");',
      '    const result = await window.webContents.executeJavaScript("document.querySelector(\'pre\').textContent");',
      '    console.log("SUGGESTION_FIXTURE " + JSON.stringify(result));',
      '    app.quit();',
      '  } catch (error) {',
      '    console.error("SUGGESTION_FIXTURE " + JSON.stringify({ error: String(error) }));',
      '    app.exit(1);',
      '  }',
      '});',
    ].join("\n"));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // Two independent desktop processes, one isolated Chromium profile.
    for (const args of [[main], [main, "--restart-fixture"], [main, "--restart-fixture", "--cleared"]]) {
      const child = spawn(electronBinary, args, {
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (data) => { output += String(data); });
      }
      const timeout = setTimeout(() => child.kill("SIGKILL"), 60000);
      let code;
      try {
        code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
      } finally {
        clearTimeout(timeout);
      }
      const resultLine = output.split(/\r?\n/).find((line) => line.startsWith("SUGGESTION_FIXTURE "));
      assert.ok(resultLine, "renderer returned no fixture result (exit=" + code + "): " + output.slice(-2000));
      assert.equal(code, 0, output.slice(-6000));
      assert.equal(JSON.parse(resultLine.slice("SUGGESTION_FIXTURE ".length)), args.includes("--restart-fixture") ? "restored" : "passed", output.slice(-6000));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("late predictions follow the live draft, including edits before delivery or acceptance", () => {
  const bridge = new ComposerSuggestionBridge();
  const editor = makeHandle();
  bridge.register(editor);
  const prediction = offer({ pluginId: "pi.tab-prediction", expiresAt: null });
  const type = text => {
    editor.state.text = text;
    bridge.publish(editor);
  };
  bridge.clear({ sessionId: SESSION });
  type("ab"); type("");
  assert.deepEqual(bridge.offer(prediction), { shown: true });
  editor.state.text = "before publish";
  assert.equal(bridge.accept(), false);
  assert.equal(editor.state.text, "before publish");
  type("");
  assert.equal(bridge.get()?.turnId, TURN);
  bridge.clear({ sessionId: SESSION });
  type("ab");
  assert.deepEqual(bridge.offer({ ...prediction, turnId: "next" }), { shown: false, reason: "draft-not-empty" });
  assert.equal(bridge.get(), null);
  type(" ");
  assert.equal(bridge.get(), null);
  type("");
  assert.equal(bridge.get()?.turnId, "next");
  for (const filter of [{ sessionId: SESSION }, { pluginId: prediction.pluginId }, {}]) {
    type("ab");
    bridge.clear(filter);
    type("");
    assert.equal(bridge.get(), null, "a cleared hidden offer never returns");
    bridge.offer(prediction);
  }
});

test("a late background offer survives editing and waits for authorization and an empty draft", () => {
  const rows = new Map();
  const bridge = new ComposerSuggestionBridge({
    getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value),
    removeItem: key => rows.delete(key),
  });
  const prediction = offer({ pluginId: "pi.tab-prediction", expiresAt: null });
  const editor = makeHandle();
  const leave = bridge.register(editor);
  bridge.clear({ sessionId: SESSION });
  editor.state.text = "x";
  bridge.publish(editor);
  editor.state.text = "";
  bridge.publish(editor);
  leave();
  const other = bridge.register(makeHandle({ sessionId: "other" }));
  assert.deepEqual(bridge.offer(prediction), { shown: false, reason: "session-not-visible" });
  assert.equal(rows.size, 1);
  assert.equal(bridge.get(), null);
  other();
  bridge.register(editor);
  editor.state.text = "private draft";
  bridge.publish(editor);
  editor.state.text = "";
  bridge.publish(editor);
  assert.equal(bridge.get(), null, "erasing does not bypass Main authorization");
  editor.state.text = "private draft";
  bridge.restore(editor);
  assert.equal(bridge.get(), null);
  assert.equal(rows.size, 1);
  assert.doesNotMatch([...rows.values()][0], /private draft/);
  editor.state.text = "";
  bridge.publish(editor);
  assert.equal(bridge.get()?.turnId, TURN);
});
