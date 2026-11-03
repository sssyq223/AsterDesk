import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as shared from "@asterdesk/shared";

const source = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
function load(path, dependencies, globals = {}) {
  const exports = {};
  const js = ts.transpileModule(source(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("require", "exports", ...Object.keys(globals), js)((name) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports, ...Object.values(globals));
  return exports;
}
function hooks() {
  let index = 0;
  const cells = [], effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
  return {
    begin() { index = 0; },
    flush() { for (const fn of effects.splice(0)) fn(); },
    useRef(value) { const i = index++; return cells[i] ??= { current: value }; },
    useState(value) { const i = index++; if (!(i in cells)) cells[i] = typeof value === "function" ? value() : value; return [cells[i], (next) => { cells[i] = typeof next === "function" ? next(cells[i]) : next; }]; },
    useMemo(fn, deps) { const i = index++; if (!same(cells[i]?.deps, deps)) cells[i] = { deps, value: fn() }; return cells[i].value; },
    useCallback(fn, deps) { return this.useMemo(() => fn, deps); },
    useEffect(fn, deps) { const i = index++; if (!same(cells[i]?.deps, deps)) { const previous = cells[i]; cells[i] = { deps }; effects.push(() => { previous?.cleanup?.(); cells[i].cleanup = fn(); }); } },
  };
}
function reactHooks() { const h = hooks(); return Object.fromEntries(Object.keys(h).map((k) => [k, h[k].bind(h)])); }
const defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture() {
  const react = reactHooks(), saves = [], timers = [], cache = new Map(), errors = [];
  const store = { activeSessionId: "a", showToast: (message) => errors.push(message) };
  let sequence = 0, paints = 0;
  const editor = { text: "before", selection: { start: 3, end: 3 } };
  const draft = {
    ref: { current: editor }, valueRef: { current: editor.text }, fileReferencesRef: { current: [] },
    snapshotReferences(owner) { return this.fileReferencesRef.current.filter((r) => r.sessionId === owner).map(({ path, name, kind, mimeType, token }) => ({ path, name, kind, mimeType, token })); },
    replaceFileReferences(refs) { this.fileReferencesRef.current = refs; },
    applyEditorDraft(text, refs) { paints++; editor.text = text; this.valueRef.current = text; this.fileReferencesRef.current = refs; },
  };
  const editorModule = load("features/chat/composer/editor.ts", { "@asterdesk/shared": { fileReferenceLabel: (path, name) => name ?? path, formatFileInsert: (p) => p } });
  const fetchGate = defer();
  const { useComposerAttachments } = load("features/chat/composer/hooks/useComposerAttachments.ts", {
    react,
    "../../../../stores/app-store": { useAppStore: { getState: () => store }, materializeDraftSession: async () => "a" },
    "../../../../lib/api": { api: { getDroppedFilePath: () => null, pasteFiles: async (id, payload) => { const gate = defer(); saves.push({ ...gate, id, payload }); return gate.promise; }, recordClipboardPaste: async () => {} } },
    "../../../../lib/composer-paste-file": { readComposerPasteFile: async (file) => ({ name: file.name, mimeType: file.type, data: await file.arrayBuffer() }) },
    "../../../../lib/composer-draft-cache": { HOME_DRAFT_KEY: "__home__", writeComposerDraft: (key, value) => cache.set(key, value), deleteComposerDraft: (key) => cache.delete(key) },
    "../../../../lib/composer-drop": {},
    "../editor": { ...editorModule, readEditorValue: (el) => el.text, editorSelectionRange: (el) => el.selection },
  }, { window: { setTimeout: (fn) => timers.push(fn) }, URL: { createObjectURL: () => `blob:test-${++sequence}` }, fetch: () => fetchGate.promise });
  const options = { inputBlocked: false, activeSessionId: "a", draftKey: "a", largePasteThreshold: 1000, t: (key) => key, draft };
  const render = () => { react.begin(); return useComposerAttachments(options); };
  const event = (html = "", files = [new File(["png"], "test.png", { type: "image/png" })]) => ({ currentTarget: editor, prevented: false, preventDefault() { this.prevented = true; }, clipboardData: { files, items: [], getData: (type) => type === "text/html" ? html : "" } });
  const complete = (i) => saves[i].resolve({ files: saves[i].payload.map((file) => ({ path: `C:/scratch/${i}-${file.name}`, name: file.name, kind: "image", mimeType: file.mimeType })) });
  return { render, event, editor, draft, saves, store, cache, errors, fetchGate, complete, flush: () => { for (const fn of timers.splice(0)) fn(); }, get paints() { return paints; } };
}

test("image persistence preserves live typing, attachment identity and editor DOM ownership", async () => {
  const f = fixture(); const job = f.render().pasteClipboardFiles(f.event());
  const immediate = f.draft.fileReferencesRef.current[0];
  assert.equal(immediate.token, undefined);
  assert.equal(f.paints, 0);
  f.editor.text = "before 中文正在输入";
  await tick(); f.complete(0); await job; f.flush();
  const saved = f.draft.fileReferencesRef.current[0];
  assert.equal(saved.id, immediate.id); assert.equal(saved.previewUrl, immediate.previewUrl);
  assert.equal(saved.token, undefined); assert.equal(f.paints, 0);
  assert.equal(f.editor.text, "before 中文正在输入");
  assert.equal(f.cache.get("a").text, f.editor.text);
});

test("consecutive pastes keep existing preview objects and wait for every save", async () => {
  const f = fixture(); const first = f.render().pasteClipboardFiles(f.event());
  const image = f.draft.fileReferencesRef.current[0];
  const busy = f.render(); assert.equal(busy.pasting, true);
  const second = busy.pasteClipboardFiles(f.event());
  assert.equal(f.draft.fileReferencesRef.current[0], image);
  let done = false; busy.waitForPasting().then(() => { done = true; });
  await tick(); assert.equal(f.saves.length, 2);
  f.complete(1); await second; f.flush(); await tick();
  assert.equal(done, false); assert.equal(f.render().pasting, true);
  f.complete(0); await first; f.flush(); await tick();
  assert.equal(done, true); assert.equal(f.render().pasting, false);
  assert.equal(f.draft.fileReferencesRef.current.length, 2);
  assert.ok(f.draft.fileReferencesRef.current.every((r) => !r.path.startsWith("pending:")));
});

test("one failed paste cannot delete another pending image", async () => {
  const f = fixture(); const first = f.render().pasteClipboardFiles(f.event());
  const second = f.render().pasteClipboardFiles(f.event());
  const survivor = f.draft.fileReferencesRef.current[1];
  const failed = f.draft.fileReferencesRef.current[0];
  await tick(); f.saves[0].reject(new Error("save failed")); await first; f.flush();
  assert.deepEqual(f.draft.fileReferencesRef.current, [failed, survivor]);
  assert.equal(f.render().pasting, true);
  f.complete(1); await second; f.flush();
  assert.equal(f.draft.fileReferencesRef.current[0], failed);
  assert.equal(f.draft.fileReferencesRef.current[1].id, survivor.id);
  assert.deepEqual(f.errors, ["save failed"]);
});

test("HTML-only image paste intercepts synchronously and survives React clearing currentTarget", async () => {
  const f = fixture(); const event = f.event('<div data-asterdesk-clipboard="message-image"><img src="data:image/png;base64,YQ=="></div>', []);
  const job = f.render().pasteClipboardFiles(event);
  assert.equal(event.prevented, true);
  let settled = false;
  const waiting = f.render().waitForPasting();
  assert.ok(waiting, "HTML decoding publishes the synchronous paste signal");
  waiting.then(() => { settled = true; });
  await tick(); assert.equal(settled, false);
  event.currentTarget = null;
  f.fetchGate.resolve({ ok: true, blob: async () => new Blob(["png"], { type: "image/png" }) });
  await tick(); assert.equal(f.saves.length, 1); f.complete(0); await job; f.flush();
  assert.equal(f.draft.fileReferencesRef.current.length, 1); assert.equal(f.paints, 0);
  await waiting; assert.equal(settled, true);
});

test("HTML fallback cannot paste into a session selected while clipboard decoding", async () => {
  const f = fixture(); const event = f.event('<div data-asterdesk-clipboard="message-image"><img src="data:image/png;base64,YQ=="></div>', []);
  const job = f.render().pasteClipboardFiles(event); f.store.activeSessionId = "b";
  f.fetchGate.resolve({ ok: true, blob: async () => new Blob(["png"], { type: "image/png" }) });
  await job; assert.equal(f.saves.length, 0); assert.equal(f.draft.fileReferencesRef.current.length, 0);
});

test("ready local preview is available before effects and never triggers a disk load", () => {
  const react = reactHooks(); let diskLoads = 0;
  const store = { activeSessionId: "a", workspace: { path: "C:/work" } };
  const { useComposerImagePreview } = load("features/chat/composer/hooks/useComposerImagePreview.ts", {
    react,
    "../../../../stores/app-store": { useAppStore: Object.assign((selector) => selector(store), { getState: () => store }) },
    "../../../../lib/referenced-image-cache": { loadReferencedImage: async () => { diskLoads++; return null; } },
    "../image-attachments": { isImageReference: (r) => r.kind === "image" },
  }, { URL: { revokeObjectURL() {} } });
  const image = { id: "one", sessionId: "a", path: "pending://clipboard/one", kind: "image", previewUrl: "blob:one" };
  const render = (references) => { react.begin(); return useComposerImagePreview({ references, value: "", sessionId: "a", editorRef: { current: null } }); };
  let preview = render([image]); assert.equal(preview.sources.get("one").src, "blob:one"); react.flush();
  preview = render([{ ...image, path: "C:/saved.png" }]);
  assert.equal(preview.sources.get("one").src, "blob:one"); react.flush(); assert.equal(diskLoads, 0);
});

// Run the real draft, attachment and submit hooks together. Only React's
// scheduler, editor DOM and IPC edges are controlled by this fixture.
function composerFixture() {
  const draftReact = reactHooks(), pasteReact = reactHooks(), submitReact = reactHooks();
  draftReact.useLayoutEffect = draftReact.useEffect;
  const cache = load("lib/composer-draft-cache.ts", {});
  cache.writeComposerDraft("a", { text: "send-time text", fileReferences: [] });
  const saves = [], timers = [], sent = [], errors = [];
  const store = { activeSessionId: "a", runningSessions: {}, workspace: { path: "C:/work" }, showToast: (message) => errors.push(message) };
  const editor = { text: "send-time text", selection: { start: 0, end: 0 }, focus() {} };
  const editorModule = { ...load("features/chat/composer/editor.ts", { "@asterdesk/shared": shared }),
    readEditorValue: (el) => el.text, editorSelectionRange: (el) => el.selection,
    paintEditorValue: (el, text) => { el.text = text; }, repaintEditorPreservingSelection: (_el, fn) => fn(), setEditorCaret() {},
  };
  const images = load("features/chat/composer/image-attachments.ts", {});
  const common = {
    "@asterdesk/shared": shared,
    "../../../../stores/app-store": { useAppStore: { getState: () => store }, materializeDraftSession: async () => "a" },
    "../../../../lib/composer-draft-cache": cache,
    "../editor": editorModule, "../image-attachments": images,
    "../../../../lib/api": { api: { getDroppedFilePath: () => null, pasteFiles: async (id, payload) => {
      const gate = defer(); saves.push({ ...gate, id, payload }); return gate.promise;
    } } },
  };
  const globals = { requestAnimationFrame() {}, document: { addEventListener() {}, removeEventListener() {} },
    window: { setTimeout: (fn) => timers.push(fn), addEventListener() {}, removeEventListener() {} },
    URL: { createObjectURL: () => "blob:preview" },
  };
  const { useComposerDraft } = load("features/chat/composer/hooks/useComposerDraft.ts", { ...common, react: draftReact,
    "./useComposerImagePreview": { useComposerImagePreview: () => ({}) },
  }, globals);
  const { useComposerAttachments } = load("features/chat/composer/hooks/useComposerAttachments.ts", { ...common, react: pasteReact,
    "../../../../lib/composer-paste-file": { readComposerPasteFile: async (file) => ({ name: file.name, mimeType: file.type, data: await file.arrayBuffer() }) },
    "../../../../lib/composer-drop": {},
  }, globals);
  const { useComposerSubmit } = load("features/chat/composer/hooks/useComposerSubmit.ts", { ...common, react: submitReact,
    "../../../../lib/referenced-image-cache": { loadReferencedImage: async () => ({}) },
    "../../../../lib/commands": {}, "../../../../hooks/use-composer-autocomplete": {},
  }, globals);
  let draft, attachments, submit;
  const render = () => {
    draftReact.begin(); draft = useComposerDraft({ variant: "docked", activeSessionId: store.activeSessionId,
      workspacePath: "C:/work", sessions: [{ id: "a" }, { id: "b" }], composerPrefill: null,
      clearComposerPrefill() {}, t: (key) => key, invalidatePromptEnhancement() {}, inputBlocked: false });
    draft.ref.current = editor;
    pasteReact.begin(); attachments = useComposerAttachments({ inputBlocked: false, activeSessionId: store.activeSessionId,
      draftKey: draft.draftKey, largePasteThreshold: 1000, t: (key) => key, draft });
    submitReact.begin(); submit = useComposerSubmit({ value: draft.value, draftKey: draft.draftKey, activeSessionId: store.activeSessionId,
      modelReady: true, sendBlocked: false, pasting: attachments.pasting, waitForPasting: attachments.waitForPasting,
      activeFileReferences: draft.activeFileReferences, t: (key) => key, showToast: store.showToast, draft,
      sendPrompt: async (...args) => { sent.push(args); return true; }, steerPrompt: async (...args) => { sent.push(args); return true; } });
    return { draft, attachments, submit };
  };
  render(); draftReact.flush(); render();
  const paste = () => attachments.pasteClipboardFiles({ currentTarget: editor, preventDefault() {},
    clipboardData: { files: [new File(["png"], "test.png", { type: "image/png" })], items: [], getData: () => "" } });
  return { render, paste, store, editor, cache, saves, sent, errors,
    get draft() { return draft; }, get submit() { return submit; },
    flush: () => { for (const fn of timers.splice(0)) fn(); },
    complete: (i) => saves[i].resolve({ files: [{ path: `C:/scratch/a/${i}.png`, name: "test.png", kind: "image", mimeType: "image/png" }] }),
    navigate(id) { draft.persistDraft(); store.activeSessionId = id; render(); draftReact.flush(); render(); draftReact.flush(); },
  };
}

for (const mode of [false, true, "immediate"]) {
  for (const sameTick of [false, true]) {
    test(`paste then submit (${mode}, stale pasting=${sameTick}) sends only the durable snapshot`, async () => {
      const f = composerFixture(); const paste = f.paste();
      if (!sameTick) f.render();
      const sending = f.submit.submit(mode);
      await tick(); assert.equal(f.sent.length, 0, "pending attachment must not be admitted");
      f.complete(0); await paste; f.flush(); await sending;
      assert.equal(f.sent.length, 1);
      assert.equal(f.sent[0][0], "send-time text");
      assert.equal(f.sent[0][1].text, "send-time text");
      assert.equal(f.sent[0][1].fileReferences[0].path, "C:/scratch/a/0.png");
    });
  }
}

test("failed save keeps the editable draft and removable failed preview, and never sends", async () => {
  const f = composerFixture(); const paste = f.paste(); f.render();
  const image = f.draft.fileReferencesRef.current[0]; const sending = f.submit.submit();
  await tick(); f.saves[0].reject(new Error("save failed")); await paste; f.flush(); await sending;
  assert.equal(f.sent.length, 0); assert.equal(f.editor.text, "send-time text");
  assert.equal(f.draft.fileReferencesRef.current[0].id, image.id);
  f.render(); f.draft.removeImage(image.id); f.render();
  assert.equal(f.draft.fileReferencesRef.current.length, 0);
});

test("submit waits for all concurrent pastes, including reverse save completion", async () => {
  const f = composerFixture(); const first = f.paste(), second = f.paste(); f.render();
  const sending = f.submit.submit(); await tick();
  f.complete(1); await second; f.flush(); await tick(); assert.equal(f.sent.length, 0);
  f.complete(0); await first; f.flush(); await sending;
  assert.deepEqual(f.sent[0][1].fileReferences.map((r) => r.path), ["C:/scratch/a/0.png", "C:/scratch/a/1.png"]);
});

test("navigation during paste never sends the new owner's text or references and updates only the source cache", async () => {
  const f = composerFixture(); const paste = f.paste(); f.render(); const sending = f.submit.submit();
  f.cache.writeComposerDraft("b", { text: "other owner", fileReferences: [{ path: "C:/b.png", name: "b.png", kind: "image" }] });
  f.navigate("b"); await tick(); f.complete(0); await paste; f.flush(); await sending;
  assert.equal(f.sent.length, 0); assert.equal(f.editor.text, "other owner");
  assert.equal(f.cache.readComposerDraft("a").text, "send-time text");
  assert.equal(f.cache.readComposerDraft("a").fileReferences[0].path, "C:/scratch/a/0.png");
  f.navigate("a"); await f.submit.submit();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0][1].fileReferences[0].path, "C:/scratch/a/0.png");
});

test("snapshot uses owner-matched live references without changing its caller's text", () => {
  const f = composerFixture(); const stale = f.draft.draftSnapshot;
  f.draft.replaceFileReferences([{ id: "a", sessionId: "a", path: "C:/a.png", name: "a", kind: "image" },
    { id: "b", sessionId: "b", path: "C:/b.png", name: "b", kind: "image" }]);
  f.editor.text = "later typing";
  assert.deepEqual(stale("snapshot text"), { text: "snapshot text", fileReferences: [{ path: "C:/a.png", name: "a", kind: "image" }] });
});

test("a restored pending draft is rejected before preview IO or send", async () => {
  const f = composerFixture();
  f.draft.replaceFileReferences([{ id: "old", sessionId: "a", path: "pending://clipboard/old", name: "old.png", kind: "image" }]);
  f.render(); await f.submit.submit();
  assert.equal(f.sent.length, 0); assert.equal(f.editor.text, "send-time text");
});

test("new typing while paste saves is retained, not substituted into an older submission", async () => {
  const f = composerFixture(); const paste = f.paste(); const sending = f.submit.submit();
  f.editor.text = "newer unsent text";
  await tick(); f.complete(0); await paste; f.flush(); await sending;
  assert.equal(f.sent.length, 0); assert.equal(f.editor.text, "newer unsent text");
  assert.equal(f.draft.fileReferencesRef.current[0].path, "C:/scratch/a/0.png");
});

test("image-only save failure never emits an empty message", async () => {
  const f = composerFixture(); f.editor.text = "";
  const paste = f.paste(); const sending = f.submit.submit();
  await tick(); f.saves[0].reject(new Error("save failed")); await paste; f.flush(); await sending;
  assert.equal(f.sent.length, 0); assert.equal(f.draft.fileReferencesRef.current.length, 1);
});

test("stale submit callbacks and snapshots cannot borrow a newly selected owner's draft", async () => {
  const f = composerFixture(); const staleSubmit = f.submit.submit, staleSnapshot = f.draft.draftSnapshot;
  f.cache.writeComposerDraft("b", { text: "b's text", fileReferences: [{ path: "C:/b.png", name: "b.png", kind: "image" }] });
  f.navigate("b"); await staleSubmit();
  assert.equal(f.sent.length, 0); assert.equal(f.editor.text, "b's text");
  assert.deepEqual(staleSnapshot("a's text"), { text: "a's text", fileReferences: [] });
});

test("switch away and back while two saves run keeps both live attachment replacements", async () => {
  const f = composerFixture(); const first = f.paste(), second = f.paste();
  f.navigate("b"); await tick(); f.complete(1); await second; f.flush();
  f.navigate("a"); const sending = f.submit.submit();
  f.complete(0); await first; f.flush(); await sending;
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0][1].fileReferences.map((r) => r.path), ["C:/scratch/a/0.png", "C:/scratch/a/1.png"]);
});
