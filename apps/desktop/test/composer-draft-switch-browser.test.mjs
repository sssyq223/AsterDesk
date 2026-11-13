import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

test("session drafts switch before focus/input can read or delete another owner's editor", {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const scratch = resolve(process.env.PI_SCRATCH_DIR ?? tmpdir());
  const dir = mkdtempSync(join(scratch, "draft-switch-"));
  try {
    const entry = join(dir, "entry.jsx");
    const store = join(dir, "store.js");
    const api = join(dir, "api.js");
    writeFileSync(store, `export function useAppStore(select) { return select(globalThis.fixtureState); }
useAppStore.getState = () => globalThis.fixtureState;`);
    writeFileSync(api, "export const api = new Proxy({}, {get(){return () => Promise.reject(Error('No live API allowed'));}});");
    writeFileSync(entry, `
import React, { useState, useLayoutEffect } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import { useComposerDraft } from ${modulePath(join(root, "src/features/chat/composer/hooks/useComposerDraft.ts"))};
import { readEditorValue, paintEditorValue, setEditorCaret } from ${modulePath(join(root, "src/features/chat/composer/editor.ts"))};
import { writeComposerDraft, readComposerDraft, resetComposerDraftCache, HOME_DRAFT_KEY, scheduleHomeDraftAdopt } from ${modulePath(join(root, "src/lib/composer-draft-cache.ts"))};
` + String.raw`
const checks = [];
const check = (ok, message) => { if (!ok) throw Error(message); checks.push(message); };
const wait = () => new Promise(resolve => setTimeout(resolve, 30));
const noop = () => {};
const sessions = [{id:'a'},{id:'b'},{id:'c'}];
globalThis.fixtureState = {activeSessionId:'a'};
let changeOwner, controller, afterSwitch;
const observed = [];
function Fixture() {
  const [id, setId] = useState('a'); changeOwner = setId;
  const draft = useComposerDraft({variant:'docked',activeSessionId:id,workspacePath:'',sessions,
    composerPrefill:null,clearComposerPrefill:noop,t:key=>key,invalidatePromptEnhancement:noop,inputBlocked:false});
  controller = draft;
  // Composer focuses the editor in a later layout effect. Reproduce a native
  // edit at that boundary, before a passive owner effect can capture the DOM.
  useLayoutEffect(() => {
    const editor = draft.ref.current;
    observed.push({id,text:readEditorValue(editor),ref:draft.valueRef.current});
    afterSwitch?.(id, editor, draft);
  }, [id]);
  return <div ref={draft.ref} className="composer-input" contentEditable suppressContentEditableWarning
    onInput={event=>draft.handleInput(readEditorValue(event.currentTarget),readEditorValue(event.currentTarget).length)}
    onBlur={()=>draft.persistDraft()} />;
}
const app = createRoot(document.getElementById('root'));
const switchTo = id => flushSync(() => { fixtureState.activeSessionId=id; changeOwner(id); });
const text = () => readEditorValue(document.querySelector('.composer-input'));
(async () => {
  resetComposerDraftCache();
  writeComposerDraft('a',{text:'Only session A draft',fileReferences:[]});
  flushSync(() => app.render(<Fixture />)); await wait();
  afterSwitch = (id, editor, draft) => {
    if (id !== 'b') return;
    editor.textContent = ''; draft.handleInput('',0);
  };
  switchTo('b'); await wait();
  afterSwitch = undefined;
  switchTo('a'); await wait();
  const reproduction = {shownOnB:observed.find(x=>x.id==='b').text,returnedToA:text()};
  check(reproduction.shownOnB === '' && reproduction.returnedToA === 'Only session A draft',
    'A -> B -> delete -> A must isolate drafts: '+JSON.stringify(reproduction));

  flushSync(() => controller.setComposing(true));
  const editor = document.querySelector('.composer-input');
  editor.textContent = 'A native composition draft';
  flushSync(() => controller.setFileReferences([]));
  check(text() === 'A native composition draft' && controller.composing, 'same-owner rerenders preserve native composition');
  switchTo('b'); await wait();
  check(text() === '' && controller.valueRef.current === '', 'unfinished composition cannot leak into B');
  check(controller.composing === false, 'composition belongs to the departing owner');
  window.dispatchEvent(new Event('focus')); await wait();
  check(text() === '', 'window focus cannot adopt an outgoing DOM draft');
  switchTo('a'); await wait();
  check(text() === 'A native composition draft', 'outgoing live DOM is captured before repaint');

  writeComposerDraft('c',{text:'C attachment \uE000',fileReferences:[{path:'C:/scratch/notes.txt',name:'notes.txt',kind:'file',token:'\uE000'}]});
  switchTo('c'); await wait();
  check(text() === 'C attachment \uE000' && document.querySelectorAll('.composer-input [contenteditable="false"]').length > 0, 'destination text and attachment paint together');
  controller.persistDraft();
  check(readComposerDraft('c').fileReferences.length === 1, 'destination attachment survives the switch commit');
  for(let i=0;i<12;i++){switchTo('b');switchTo('a');}
  await wait();
  check(text() === 'A native composition draft', 'rapid repeated switching preserves A');
  switchTo('b'); await wait();
  controller.restoreDraftForKey('a',{text:'Late failed send',fileReferences:[]});
  await wait();
  check(text() === '', 'late restore for A cannot fill B');
  switchTo('a'); await wait();
  check(text() === 'A native composition draft', 'late failure cannot replace the existing A draft');
  switchTo('b'); await wait();
  const bEditor = document.querySelector('.composer-input');
  bEditor.textContent = 'Only session B draft';
  flushSync(() => bEditor.dispatchEvent(new InputEvent('input', {bubbles:true,inputType:'insertText',data:'Only session B draft'})));
  switchTo('a'); await wait();
  check(text() === 'A native composition draft', 'typing in B does not replace A');
  switchTo('b'); await wait();
  check(text() === 'Only session B draft', 'B retains its own native input');
  writeComposerDraft(HOME_DRAFT_KEY, {text:'Home draft',fileReferences:[]});
  switchTo(null); await wait();
  check(text() === 'Home draft', 'home has an independent draft');
  scheduleHomeDraftAdopt('c');
  switchTo('c'); await wait();
  check(text() === 'Home draft', 'home-to-created-session adoption survives atomic switching');
  switchTo('a'); await wait();
  flushSync(() => app.unmount());
  check(readComposerDraft('a').text === 'A native composition draft', 'unmount persists the correct owner');
  const empty = document.createElement('div'); empty.contentEditable = 'true'; document.body.append(empty);
  paintEditorValue(empty, '', new Map(), noop, noop, noop);
  empty.focus(); setEditorCaret(empty, 0);
  const textNode = empty.firstChild, caretRange = window.getSelection().getRangeAt(0);
  paintEditorValue(empty, '', new Map(), noop, noop, noop); setEditorCaret(empty, 0);
  check(empty.firstChild === textNode && window.getSelection().getRangeAt(0) === caretRange, 'empty-to-empty draft restores preserve the DOM node and native caret');
  paintEditorValue(empty, 'new text', new Map(), noop, noop, noop); setEditorCaret(empty, 8);
  check(readEditorValue(empty) === 'new text' && window.getSelection().anchorOffset === 8, 'changed drafts still replace content and restore the requested caret');
  empty.remove();
  document.getElementById('results').textContent = JSON.stringify({checks,reproduction});
})().catch(error => {document.getElementById('results').textContent = JSON.stringify({error:String(error),checks,observed});});
`);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [{ name: "isolated-draft-host", enforce: "pre", resolveId(source) {
        if (source.endsWith("/stores/app-store")) return store;
        if (source.endsWith("/lib/api")) return api;
      }}],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "DraftSwitch", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=7000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser regression results missing");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.checks.length, 18);
  } finally {
    assert.ok(resolve(dir).startsWith(scratch + sep));
    rmSync(dir, {recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
