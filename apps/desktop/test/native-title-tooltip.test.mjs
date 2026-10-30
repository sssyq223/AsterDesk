import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = (path) => JSON.stringify(path.replaceAll("\\", "/"));
function cssFile(file, seen = new Set()) {
  if (seen.has(file)) return "";
  seen.add(file);
  return readFileSync(file, "utf8").replace(/@import\s+["']([^"']+)["'][^;]*;/g,
    (_, spec) => spec.startsWith(".") ? cssFile(resolve(dirname(file), spec), seen) : "");
}

// Run the real React host, shared hook/portal and queue component in Chromium.
// Nothing launches Electron, accesses a user profile, or builds a release.
test("native titles share themed tooltips without changing queue layout or guest DOM", {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "native-tooltips-"));
  try {
    const entry = join(dir, "entry.jsx");
    writeFileSync(entry, `
import React from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import { NativeTitleTooltipHost } from ${modulePath(join(root, "src/components/NativeTitleTooltipHost.tsx"))};
import { Tooltip, TooltipButton, portalOverlay } from ${modulePath(join(root, "src/components/ui.tsx"))};
import { ComposerStatus } from ${modulePath(join(root, "src/features/chat/composer/ComposerStatus.tsx"))};
` + String.raw`
const checks = [];
const check = (ok, message) => { if (!ok) throw new Error(message); checks.push(message); };
const wait = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
const query = selector => document.querySelector(selector);
const tips = () => [...document.querySelectorAll('[role="tooltip"]')];
const text = () => tips().map(node => node.textContent).join('|');
const over = node => node.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
const out = node => node.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
const hover = async node => { over(node); await wait(370); };
const dismiss = async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(); };
const root = createRoot(document.getElementById('root'));
let enabled = false, session = 'one', label = 'Queued prompt with a long full text', title = 'First title';
const noop = () => {};
function Fixture() {
 return <>
  <div id="queue"><ComposerStatus t={key => key}
   queuedPrompts={[{id:'q1',sessionId:'one',content:label,createdAt:1,draft:{text:label,fileReferences:[]}}]}
   compactContext={noop} removeQueuedPrompt={noop} moveQueuedPrompt={noop} editQueuedPrompt={noop}
   sendQueuedNow={noop} approvalPending={false} enhancementError={null} clearEnhancementError={noop}
   droppedDirectories={[]} openDroppedFolderAsProject={noop} insertDroppedDirectoryPaths={noop} dismissDroppedDirectories={noop}/></div>
  <button id="dynamic" title={title}><svg aria-hidden="true" /></button>
  <button id="named" title="More detail" aria-label="Explicit name" />
  <button id="text-name" title="More detail">Visible name</button>
  <label htmlFor="labelled">Associated name</label><input id="labelled" title="More detail" />
  <button id="glyph" title="Close"><span aria-hidden="true">×</span></button>
  <select id="select-name" title="Choose value"><option>Value, not name</option></select>
  <input id="image-name" type="image" alt="Image action" title="More detail" />
  <span id="decorative" role="presentation" title="Decoration" />
  <button id="disabled" disabled title="Disabled reason" />
  <div id="parent" title="Inherited"><span id="child">Child</span><span id="empty" title=""><b id="blocked">Blocked</b></span><span id="nearest" title="Nearest">Nearest</span></div>
  <TooltipButton id="shared" tooltip="Shared button">Shared</TooltipButton>
  <Tooltip label="Shared wrapper"><span id="nested" title="Do not duplicate">Nested</span></Tooltip>
  <iframe id="frame" title="Frame name" srcDoc='<button title="Guest title">Guest</button>' />
  <webview id="guest" title="Webview name" />
  {portalOverlay(<button id="overlay-title" title="Overlay hint">Overlay</button>)}
  {enabled ? <NativeTitleTooltipHost resetKey={session} /> : null}
 </>;
}
const render = () => flushSync(() => root.render(<React.StrictMode><Fixture /></React.StrictMode>));
(async () => {
 render(); await wait();
 const queue = query('.composer-queued-prompt-text');
 const shape = () => [queue.parentElement.className, queue.parentElement.children.length, ...['x','y','width','height'].map(key => queue.getBoundingClientRect()[key])];
 const before = shape(); enabled = true; render(); await wait();
 check(JSON.stringify(before) === JSON.stringify(shape()), 'queue geometry and direct-child structure unchanged');
 check(queue.getAttribute('title') === '' && queue.dataset.uiTitle === label, 'queue native title suppressed');
 check(query('#dynamic').getAttribute('aria-label') === title, 'title-only control retains its accessible name');
 check(query('#named').getAttribute('aria-label') === 'Explicit name', 'explicit accessible name preserved');
 check(!query('#text-name').hasAttribute('aria-label') && !query('#labelled').hasAttribute('aria-label'), 'visible and associated names not overwritten');
 check(query('#glyph').getAttribute('aria-label') === 'Close', 'decorative glyph does not replace the title-only accessible name');
 check(query('#select-name').getAttribute('aria-label') === 'Choose value', 'select options are values rather than accessible names');
 check(!query('#image-name').hasAttribute('aria-label'), 'image input keeps its alt name');
 check(!query('#decorative').hasAttribute('aria-label'), 'presentational nodes do not gain an accessible name');
 check(query('#frame').title === 'Frame name' && query('#guest').title === 'Webview name', 'frame and webview titles untouched');
 check(document.title === 'Fixture document', 'document title untouched');
 check(query('#frame').contentDocument.querySelector('button').title === 'Guest title', 'guest DOM untouched');
 over(queue); await wait(120); check(tips().length === 0, 'uses shared 300ms hover delay');
 await wait(250); check(text() === label && tips().length === 1, 'real queue text shows exactly one themed tooltip');
 const style = getComputedStyle(tips()[0]);
 check(style.borderRadius === '4px' && style.boxShadow !== 'none' && style.pointerEvents === 'none', 'shared rounded shadow noninteractive style');
 document.documentElement.dataset.theme = 'light';
 check(getComputedStyle(tips()[0]).boxShadow !== 'none' && getComputedStyle(tips()[0]).borderRadius === '4px', 'light theme reuses the same rounded shadow bubble');
 document.documentElement.dataset.theme = 'dark';
 check(JSON.stringify(before) === JSON.stringify(shape()), 'visible tooltip adds no layout wrapper');
 label = 'Queue updated while hovering'; render(); await wait();
 check(text() === label && queue.dataset.uiTitle === label && queue.title === '', 'dynamic queue title refreshes without native duplicate');
 await dismiss(); check(tips().length === 0, 'Escape hides queue tooltip');
 await hover(query('#dynamic')); check(text() === 'First title', 'initial title-only tooltip');
 title = 'Updated title'; render(); await wait();
 check(text() === title && query('#dynamic').getAttribute('aria-label') === title, 'React title update also refreshes generated name');
 title = ''; render(); await wait(); check(tips().length === 0 && !query('#dynamic').hasAttribute('aria-label'), 'React empty title clears tooltip and generated name');
 title = 'Restored'; render(); await wait(370); check(text() === title, 'title restored on hovered element');
 title = undefined; render(); await wait(); check(tips().length === 0 && !query('#dynamic').hasAttribute('data-ui-title'), 'React title removal cannot leave stale data');
 title = 'Focus title'; render(); await wait(); query('#dynamic').focus(); await wait(370);
 check(text() === title, 'keyboard focus shows themed tooltip'); over(document.body); await wait(370); check(text() === title, 'unrelated pointer preserves keyboard focus tooltip'); query('#dynamic').blur(); await wait(); check(tips().length === 0, 'focus blur hides tooltip');
 await hover(query('#disabled')); check(text() === 'Disabled reason', 'disabled control hover works without a wrapper');
 await hover(query('#child')); check(text() === 'Inherited', 'nearest ancestor title is inherited');
 await hover(query('#blocked')); check(tips().length === 0, 'empty title blocks ancestor inheritance');
 await hover(query('#nearest')); check(text() === 'Nearest', 'nearest own title wins');
 await hover(query('#shared')); check(text() === 'Shared button' && tips().length === 1, 'existing tooltip replaces native tooltip');
 out(query('#shared')); await hover(queue); check(text() === label && tips().length === 1, 'native tooltip replaces existing tooltip');
 await hover(query('#nested')); check(text() === 'Shared wrapper' && tips().length === 1, 'nested legacy title never duplicates explicit Tooltip');
 out(query('#nested')); await dismiss();
 await hover(query('#overlay-title')); check(text() === 'Overlay hint', 'HTML-root overlay portal is covered');
 const dynamic = document.createElement('button'); dynamic.id = 'added'; dynamic.title = 'Added node'; document.body.append(dynamic); await wait();
 check(dynamic.title === '' && dynamic.dataset.uiTitle === 'Added node', 'new DOM nodes adopted incrementally');
 await hover(dynamic); check(text() === 'Added node', 'added title renders');
 dynamic.title = 'Updated DOM'; await wait(); check(text() === 'Updated DOM', 'imperative title updates render');
 dynamic.textContent = 'Visible name added'; await wait(); check(!dynamic.hasAttribute('aria-label'), 'new visible text takes precedence over generated name');
 dynamic.firstChild.textContent = 'Changed visible name'; await wait(); check(!dynamic.hasAttribute('aria-label'), 'character-data updates retain visible naming');
 dynamic.textContent = ''; await wait(); check(dynamic.getAttribute('aria-label') === 'Updated DOM', 'title-only fallback returns when visible text is removed');
 dynamic.remove(); await wait(); check(tips().length === 0 && dynamic.title === 'Updated DOM', 'removed anchor hides and releases adapted attributes');
 document.body.append(dynamic); await wait(); await hover(dynamic); dynamic.title = 'Reinserted updated'; await wait(370); check(text() === 'Reinserted updated', 'reinserted title update is observed'); dynamic.removeAttribute('title'); await wait(); check(tips().length === 0 && !dynamic.hasAttribute('data-ui-title'), 'reinserted title removal clears tooltip'); dynamic.remove(); await wait();
 for (const [name, fire] of [
  ['scroll', () => queue.dispatchEvent(new Event('scroll'))],
  ['click', () => queue.dispatchEvent(new MouseEvent('click', {bubbles:true}))],
  ['pointerdown', () => queue.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true}))],
  ['window blur', () => window.dispatchEvent(new Event('blur'))],
  ['session switch', () => {session += 'x'; render();}],
 ]) {
  out(queue); await hover(queue); check(text() === label, name + ' precondition'); fire(); await wait();
  check(tips().length === 0, name + ' hides visible tooltip');
  out(queue); over(queue); await wait(80); fire(); await wait(350);
  check(tips().length === 0, name + ' cancels pending tooltip');
 }
 over(queue); await wait(80); await dismiss(); await wait(350); check(tips().length === 0, 'Escape cancels pending tooltip');
 await hover(queue); query('#shared').focus(); await wait(370); check(text() === 'Shared button' && tips().length === 1, 'keyboard tooltip and native hover are mutually exclusive');
 session += 'x'; render(); await wait(); check(tips().length === 0, 'session switch hides existing shared tooltip too');
 // Streaming text updates must not trigger document-wide selector scans.
 const original = document.documentElement.querySelectorAll.bind(document.documentElement); let scans = 0;
 document.documentElement.querySelectorAll = (...args) => {scans++; return original(...args);};
 const stream = document.createElement('div'); document.body.append(stream); await wait();
 for (let i = 0; i < 20; i++) {stream.textContent = String(i); await wait(1);}
 check(scans === 0, 'mutations never rescan the whole document');
 document.documentElement.querySelectorAll = original;
 enabled = false; render(); await wait(); check(queue.title === label && !queue.hasAttribute('data-ui-title'), 'host teardown restores native attributes');
 root.unmount();
 document.getElementById('results').textContent = JSON.stringify({checks});
})().catch(error => {document.getElementById('results').textContent = JSON.stringify({error:String(error),stack:error.stack,checks});});
`);
    const bundle = await build({
      configFile: false, root, logLevel: "silent",
      esbuild: { jsx: "automatic" },
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: { write: false, minify: false, lib: { entry, name: "TooltipRegression", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find((item) => item.type === "chunk").code;
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><title>Fixture document</title><style>${cssFile(join(root, "src/styles/globals.css"))}</style></head><body><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, [
      "--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      `--user-data-dir=${join(dir, "profile")}`, "--window-size=1200,900", "--virtual-time-budget=20000",
      "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser regression results missing");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
    assert.equal(result.error, undefined, JSON.stringify(result, null, 2));
    assert.ok(result.checks.length >= 45, "all interaction assertions ran");
    console.log(`Chromium: ${result.checks.length} tooltip interaction assertions passed`);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
