import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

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
  await tick(); f.saves[0].reject(new Error("save failed")); await first; f.flush();
  assert.deepEqual(f.draft.fileReferencesRef.current, [survivor]);
  assert.equal(f.render().pasting, true);
  f.complete(1); await second; f.flush();
  assert.equal(f.draft.fileReferencesRef.current[0].id, survivor.id);
  assert.deepEqual(f.errors, ["save failed"]);
});

test("HTML-only image paste intercepts synchronously and survives React clearing currentTarget", async () => {
  const f = fixture(); const event = f.event('<div data-asterdesk-clipboard="message-image"><img src="data:image/png;base64,YQ=="></div>', []);
  const job = f.render().pasteClipboardFiles(event);
  assert.equal(event.prevented, true);
  event.currentTarget = null;
  f.fetchGate.resolve({ ok: true, blob: async () => new Blob(["png"], { type: "image/png" }) });
  await tick(); assert.equal(f.saves.length, 1); f.complete(0); await job; f.flush();
  assert.equal(f.draft.fileReferencesRef.current.length, 1); assert.equal(f.paints, 0);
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
