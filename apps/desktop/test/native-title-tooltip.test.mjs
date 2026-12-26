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
    (_, spec) => {
      if (spec.startsWith(".")) return cssFile(resolve(dirname(file), spec), seen);
      const shared = /^@asterdesk\/chat-ui\/(sidebar|messages|prose|readability)\.css$/.exec(spec);
      return shared ? cssFile(resolve(root, `../../packages/chat-ui/src/${shared[1]}.css`), seen) : "";
    }).replace(/^@theme\s*\{/gm, ":root {");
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
import { installNativeTitleTooltips } from ${modulePath(join(root, "src/components/native-title-tooltips.ts"))};
import { ConversationMinimap } from ${modulePath(join(root, "src/components/ConversationMinimap.tsx"))};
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
 const longText = 'function test() {\n' + 'x'.repeat(5000) + '\n}';
 const long = document.createElement('button'); long.title = longText; document.body.append(long); await wait();
 await hover(long);
 const card = query('.ui-hover-card');
 check(card && card.offsetWidth <= 640 && card.offsetHeight <= innerHeight * .4 + 1, 'bounded long command preview');
 const body = card.querySelector('.ui-hover-body');
 check(body.textContent === longText && body.scrollHeight > body.clientHeight, 'full multiline command scrolls');
 long.dispatchEvent(new PointerEvent('pointerout',{bubbles:true,relatedTarget:body})); over(body);
 body.scrollTop = 120; body.dispatchEvent(new Event('scroll')); await wait(180);
 check(card.isConnected && body.scrollTop > 0, 'transfer and scroll keep preview open');
 let copied; Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText: async value => {copied=value;}}});
 card.querySelector('button').click(); await wait(); check(copied === longText, 'copy preserves the entire command');
 card.querySelector('button:last-child').click(); await wait(); out(card); await wait(180);
 check(card.isConnected && card.offsetHeight > innerHeight * .4, 'expanded details stay visible');
 await dismiss(); check(!card.isConnected, 'escape closes expanded details'); long.remove();
 const retry = document.createElement('span'); retry.tabIndex = 0;
 retry.title = 'Connection lost\nNETWORK · ECONNRESET · HTTP 503\n' + 'failure '.repeat(35);
 retry.style.cssText = 'position:fixed;bottom:1px;right:1px;width:32px;overflow:hidden';
 retry.textContent = 'Retrying'; document.body.append(retry); await wait(); retry.focus(); await wait(370);
 const details = query('.ui-hover-card'); const retryRect = details.getBoundingClientRect();
 check(details.parentNode === document.body && retryRect.right <= innerWidth - 7 && retryRect.bottom < retry.getBoundingClientRect().top && retryRect.width <= 520, 'focused retry detail escapes clipped bottom-right anchor');
 check(details.querySelector('.ui-hover-body').textContent === retry.dataset.uiTitle, 'retry detail retains codes and complete display message');
 document.body.click(); await wait(); check(!details.isConnected, 'outside click dismisses retry detail'); retry.remove();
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
 // A retained rail must keep its buttons without measuring skipped panes.
 const railHost = document.createElement('div'), scroller = document.createElement('div');
 scroller.style.cssText = 'height:200px;width:500px;overflow:auto';
 const content = document.createElement('div'); scroller.append(content);
 const railMessages = Array.from({length:20}, (_, i) => ({id:'rail-'+i, role:i%2 ? 'assistant':'user', content:'Message '+i, createdAt:'2026-11-10T00:00:00Z'}));
 for (const message of railMessages) {
   const row = document.createElement('div'); row.dataset.minimapId=message.id;
   row.style.height='80px'; row.textContent=message.content; content.append(row);
 }
 document.body.append(railHost, scroller);
 const railRoot = createRoot(railHost), scrollRef = {current:scroller};
 const realRaf=window.requestAnimationFrame, realCancel=window.cancelAnimationFrame;
 let frameId=0; const frames=new Map();
 window.requestAnimationFrame=fn=>{const id=++frameId;frames.set(id,fn);return id;};
 window.cancelAnimationFrame=id=>frames.delete(id);
 const flushRailFrames=async()=>{for(let i=0;i<3;i++){await wait(40);const pending=[...frames];frames.clear();for(const [,fn] of pending)fn(performance.now());}await wait(40);};
 let geometryReads=0; const rect = scroller.getBoundingClientRect.bind(scroller);
 scroller.getBoundingClientRect=()=>{geometryReads++;return rect();};
 const renderRail = active => flushSync(()=>railRoot.render(<ConversationMinimap scrollRef={scrollRef} messages={railMessages} active={active}/>));
 renderRail(true); await flushRailFrames();
 const retainedMarker=railHost.querySelector('.minimap-marker');
 check(!!retainedMarker && geometryReads>0, 'active rail measures real message positions');
 renderRail(false); await wait(40); const beforeHidden=geometryReads;
 content.style.paddingBottom='200px'; scroller.dispatchEvent(new Event('scroll')); window.dispatchEvent(new Event('resize'));
 await flushRailFrames();
 check(geometryReads===beforeHidden, 'inactive retained rail disconnects scroll and resize measurement');
 check(railHost.querySelector('.minimap-marker')===retainedMarker, 'inactive rail retains marker DOM identity');
 renderRail(true); await flushRailFrames();
 check(geometryReads>beforeHidden && railHost.querySelector('.minimap-marker')===retainedMarker, 'reveal refreshes offsets without remounting markers');
 let jumped; scroller.scrollTo = value => { jumped=value; };
 railHost.querySelectorAll('.minimap-marker')[10].click();
 check(jumped && Math.abs(jumped.top-776)<1, 'retained marker clicks preserve the existing 24px target inset');
 renderRail(false); await wait(40); const beforeRapid=geometryReads;
 renderRail(true); renderRail(false); await flushRailFrames();
 check(geometryReads===beforeRapid, 'rapid re-hide cancels pending rail frames');
 railRoot.unmount(); window.requestAnimationFrame=realRaf; window.cancelAnimationFrame=realCancel;
 railHost.remove(); scroller.remove();
 // Exercise the adapter directly after React teardown: real computed styles,
 // bounded large batches, and microtask checkpoints rather than timing budgets.
 const fixture = document.createElement('section');
 const fixtureStyle = document.createElement('style');
 fixtureStyle.textContent = '.tooltip-test-none { display: none } .tooltip-test-hidden { visibility: hidden }';
 document.head.append(fixtureStyle);
 const makeControls = () => Array.from({length: 240}, (_, index) => {
   const button = document.createElement('button');
   button.title = 'Fallback ' + index;
   const span = document.createElement('span');
   span.className = index % 3 === 0 ? 'tooltip-test-none' : index % 3 === 1 ? 'tooltip-test-hidden' : '';
   span.textContent = 'Descendant ' + index;
   button.append(span);
   return button;
 });
 const controls = makeControls();
 fixture.append(...controls);
 document.body.append(fixture);
 const computedStyle = window.getComputedStyle;
 const setAttribute = Element.prototype.setAttribute;
 const removeAttribute = Element.prototype.removeAttribute;
 let tracking = false, styleReads = 0, writes = [], readsAfterWrite = 0;
 const recordWrite = name => {
   if (tracking && ['title', 'data-ui-title', 'aria-label'].includes(name)) writes.push(name);
 };
 window.getComputedStyle = function(...args) {
   if (tracking) { styleReads++; if (writes.length) readsAfterWrite++; }
   return computedStyle.apply(this, args);
 };
 Element.prototype.setAttribute = function(name, value) {
   recordWrite(name);
   return setAttribute.call(this, name, value);
 };
 Element.prototype.removeAttribute = function(name) {
   recordWrite(name);
   return removeAttribute.call(this, name);
 };
 const startTracking = () => { styleReads = 0; writes = []; readsAfterWrite = 0; tracking = true; };
 // Two microtask turns include the observer's own title-sentinel delivery.
 const flushMutations = async () => { await Promise.resolve(); await Promise.resolve(); };
 const assertBatch = message => {
   tracking = false;
   check(styleReads >= 240 && writes.length > 0 && readsAfterWrite === 0, message);
 };
 let adapter;
 try {
   startTracking();
   adapter = installNativeTitleTooltips(noop);
   assertBatch('initial adoption batches all computed-style reads before attribute writes');
   check(controls.every((node, index) => node.getAttribute('aria-label') === (index % 3 === 2 ? null : node.dataset.uiTitle)), 'CSS-hidden descendants retain title names while visible descendants keep their own names');
   const added = makeControls();
   fixture.append(...added);
   startTracking(); await flushMutations();
   assertBatch('observer subtree adoption batches all computed-style reads before attribute writes');
   for (const node of controls) node.title = node.dataset.uiTitle;
   startTracking(); await flushMutations();
   assertBatch('title refresh batches reads before sentinel writes');
   check(writes.every(name => name === 'title'), 'unchanged titles never rewrite data or generated ARIA names');
   for (const node of controls) node.firstChild.firstChild.data += ' streamed';
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads >= 240 && writes.length === 0, 'streaming unchanged accessible names performs no attribute writes');
   for (const node of controls) node.title = 'Updated ' + node.dataset.uiTitle;
   startTracking(); await flushMutations();
   assertBatch('changed generated names still batch reads before writes');
   check(controls[0].getAttribute('aria-label') === controls[0].dataset.uiTitle, 'changed fallback replaces the owned label');

   const nameless = Array.from({length: 240}, () => {
     const button = document.createElement('button'); button.title = 'Icon action';
     button.innerHTML = '<span><span></span><svg><g><path d="M0 0L1 1"/><circle r="1"/></g></svg><span> </span></span>';
     return button;
   });
   fixture.append(...nameless);
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0 && nameless.every(node => node.getAttribute('aria-label') === 'Icon action'), 'large entirely nameless icon subtrees need zero computed-style reads and keep fallback names');
   for (const node of nameless) node.firstChild.append(document.createElement('span'));
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0 && writes.length === 0, 'nameless subtree mutations avoid both computed styles and unchanged fallback writes');

   const retained = document.createElement('section');
   retained.style.contentVisibility = 'hidden';
   retained.setAttribute('aria-hidden', 'true');
   retained.inert = true;
   const retainedControls = makeControls();
   retained.append(...retainedControls); fixture.append(retained);
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0, 'hidden retained panes never force descendant computed styles on adoption');
   for (const node of retainedControls) node.firstChild.textContent += ' streamed';
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0, 'background streaming inside a hidden pane does not render its skipped subtree');
   retained.style.contentVisibility = 'visible'; retained.removeAttribute('aria-hidden'); retained.inert = false;
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads >= 240 && retainedControls[0].getAttribute('aria-label') === 'Fallback 0' &&
     !retainedControls[2].hasAttribute('aria-label'), 'revealing a retained pane restores fallback names and preserves visible names');
   retained.setAttribute('aria-hidden', 'true'); retained.inert = true;
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0, 'hiding a populated pane does not force style reads');
   retained.removeAttribute('aria-hidden'); retained.inert = false;
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0 && writes.length === 0, 'unchanged retained controls reveal without repeated naming reads or writes');
   retained.setAttribute('aria-hidden', 'true'); retained.inert = true;
   await flushMutations();
   retainedControls[0].title = 'Changed while hidden';
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads === 0, 'a hidden title change defers its style reads');
   retained.removeAttribute('aria-hidden'); retained.inert = false;
   startTracking(); await flushMutations(); tracking = false;
   check(styleReads > 0 && styleReads < 5 && retainedControls[0].getAttribute('aria-label') === 'Changed while hidden', 'reveal refreshes only the changed hidden control');
   retained.remove(); await flushMutations();

   const contentCases = [
     ['visible nested text', '<span><span>Visible name</span></span>', false],
     ['display-none ancestor', '<span class="tooltip-test-none"><span>Hidden name</span></span>', true],
     ['visibility-hidden ancestor', '<span class="tooltip-test-hidden"><span style="visibility:visible">Hidden name</span></span>', true],
     ['HTML hidden ancestor', '<span hidden><span>Hidden name</span></span>', true],
     ['ARIA hidden ancestor', '<span aria-hidden="true"><span aria-label="Hidden name"></span></span>', true],
     ['SVG title', '<svg><title>Vector name</title><path d="M0 0L1 1"/></svg>', false],
     ['SVG ARIA name', '<svg aria-label="Vector name"><path d="M0 0L1 1"/></svg>', false],
     ['SVG labelledby name', '<svg aria-labelledby="external-label"><path d="M0 0L1 1"/></svg>', false],
     ['hidden SVG name', '<span class="tooltip-test-none"><svg aria-label="Hidden vector"><path d="M0 0L1 1"/></svg></span>', true],
     ['hidden candidate then visible sibling', '<span class="tooltip-test-none">Hidden</span><span><span>Visible</span></span>', false],
   ].map(([name, markup, fallback]) => {
     const node = document.createElement('button'); node.title = name; node.innerHTML = markup;
     fixture.append(node);
     return {node, name, fallback};
   });
   await flushMutations();
   for (const {node, name, fallback} of contentCases) {
     check(node.getAttribute('aria-label') === (fallback ? name : null), 'postorder visibility preserves ' + name);
   }

   const parent = document.createElement('div');
   parent.setAttribute('role', 'group'); parent.title = 'Parent';
   const child = document.createElement('span');
   child.setAttribute('role', 'img'); child.title = 'Child';
   parent.append(child); fixture.append(parent); await flushMutations();
   check(parent.getAttribute('aria-label') === 'Parent' && child.getAttribute('aria-label') === 'Child', 'initial nested adoption preserves parent-first title fallback semantics');
   child.textContent = 'Visible child'; await flushMutations();
   check(!parent.hasAttribute('aria-label') && !child.hasAttribute('aria-label'), 'nested visible content releases both generated names');
   child.textContent = ''; await flushMutations();
   check(!parent.hasAttribute('aria-label') && child.getAttribute('aria-label') === 'Child', 'ancestor sees newly planned descendant fallback in the same delivery');
   child.removeAttribute('title'); child.append(document.createTextNode('')); await flushMutations();
   check(parent.getAttribute('aria-label') === 'Parent' && !child.hasAttribute('aria-label'), 'ancestor sees descendant fallback release in the same delivery');
   child.title = 'Child again'; parent.title = 'Parent again'; await flushMutations();
   check(!parent.hasAttribute('aria-label') && child.getAttribute('aria-label') === 'Child again', 'child-first title changes preserve nested name dependency order');
   child.setAttribute('aria-label', 'Author replacement'); child.title = 'New description'; await flushMutations();
   check(child.getAttribute('aria-label') === 'Author replacement', 'author replacement takes ownership from a generated label');
   child.setAttribute('aria-label', ''); child.title = 'Empty author label'; await flushMutations();
   check(child.getAttribute('aria-label') === '', 'explicitly empty author ARIA remains authoritative');
   child.removeAttribute('aria-label'); child.setAttribute('aria-labelledby', 'external-label'); child.title = 'Referenced'; await flushMutations();
   check(!child.hasAttribute('aria-label') && child.getAttribute('aria-labelledby') === 'external-label', 'author labelledby is not replaced');
   const image = document.createElement('img'); image.alt = ''; image.title = 'Image description'; fixture.append(image); await flushMutations();
   check(!image.hasAttribute('aria-label') && image.hasAttribute('alt'), 'explicitly empty image alt remains authoritative');

   const transient = document.createElement('button'); transient.title = 'Transient';
   fixture.append(transient); transient.remove(); await flushMutations();
   check(transient.title === 'Transient' && !transient.hasAttribute('data-ui-title') && !transient.hasAttribute('aria-label'), 'same-delivery insertion and removal restores newly adopted titles');
   const detached = controls[0]; detached.title = 'Detached update'; detached.remove(); await flushMutations();
   check(detached.title === 'Detached update' && !detached.hasAttribute('data-ui-title') && !detached.hasAttribute('aria-label'), 'same-delivery title update and removal restores the latest title');
   fixture.append(detached); await flushMutations();
   check(detached.getAttribute('aria-label') === 'Detached update' && detached.title === '', 'reinserted updated title is adopted after release');
   adapter.dispose(); adapter = null;
   check(detached.title === 'Detached update' && !detached.hasAttribute('aria-label') && controls[1].title.startsWith('Updated '), 'disposal restores batched titles and releases generated names');
   check(child.getAttribute('aria-labelledby') === 'external-label' && child.title === 'Referenced', 'disposal preserves author ARIA');
 } finally {
   tracking = false;
   adapter?.dispose();
   window.getComputedStyle = computedStyle;
   Element.prototype.setAttribute = setAttribute;
   Element.prototype.removeAttribute = removeAttribute;
   fixture.remove(); fixtureStyle.remove();
 }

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
