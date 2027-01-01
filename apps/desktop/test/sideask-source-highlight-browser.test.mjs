import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { launchIsolatedBrowser } from "./helpers/isolated-browser.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const { build } = require(require.resolve("esbuild", { paths: [require.resolve("vite")] }));
const selectedText = "PocketShop and linked phrase";

// Real transcript, composer, model picker and store. Only the host API is
// replaced; its persisted session summaries survive a full browser reload.
const fixture = `
import React from 'react';
import {createRoot} from 'react-dom/client';
import i18n from 'i18next';
import {initReactI18next} from 'react-i18next';
import {en} from ${JSON.stringify(join(root, "../../packages/i18n/src/locales/en/index.ts"))};
import {ChatTranscript} from ${JSON.stringify(join(root, "src/features/chat/transcript/ChatTranscript.tsx"))};
import {SideAskComposer} from ${JSON.stringify(join(root, "src/components/SideAskComposer.tsx"))};
import {useAppStore} from ${JSON.stringify(join(root, "src/stores/app-store.ts"))};
window.addEventListener('error',e=>document.body.dataset.error=String(e.error));
window.addEventListener('unhandledrejection',e=>document.body.dataset.error=String(e.reason));
await i18n.use(initReactI18next).init({lng:'en',resources:{en:{translation:en}},interpolation:{escapeValue:false}});
const answer={id:'answer',role:'assistant',content:'PocketShop and linked phrase. Before **PocketShop** and [linked phrase](https://example.test/source) after untouched tail.',timestamp:1};
const parent={id:'parent',title:'Parent',providerId:'p',modelId:'a',mode:'goal',thinkingLevel:'off',fastMode:true,messages:[answer],createdAt:1,updatedAt:1};
const other={...parent,id:'other',title:'Other',messages:[]};
const read=()=>JSON.parse(localStorage.getItem('source-highlight-sessions')||'null')||[parent,other];
const save=sessions=>localStorage.setItem('source-highlight-sessions',JSON.stringify(sessions));
const calls={fork:Number(localStorage.getItem('source-highlight-forks')||0),config:[],prompts:[],links:[]};
const api={
 forkSession:async(id,title,messageId,relation)=>{
  calls.fork++;localStorage.setItem('source-highlight-forks',String(calls.fork));
  const child={...parent,id:'child',title,mode:'agent',messages:[],sideAskParent:relation};
  const sessions=[...read(),child];save(sessions);return {session:child,sessions};
 },
 configureSession:async(id,config)=>{calls.config.push({id,config});const sessions=read().map(s=>s.id===id?{...s,...config}:s);save(sessions);return {session:sessions.find(s=>s.id===id)};},
 getStatus:async id=>({status:{sessionId:id,modelId:read().find(s=>s.id===id)?.modelId,isRunning:false,contextTokens:0,contextWindow:100000}}),
 onHostStatus:()=>()=>{},listProviderModels:async()=>({models:useAppStore.getState().providerModels.p}),
 listSessions:async()=>({sessions:read()}),
 getSession:async id=>({session:read().find(s=>s.id===id),messages:id==='parent'?[answer]:[],compactions:[]}),
 pendingPlans:async()=>({plans:[]}),
 assistantSnapshot:async()=>({sessions:[],tasks:[]}),
 saveSidebarState:async()=>{},saveSidebar:async()=>{},
 prompt:async args=>{calls.prompts.push(args);return {};},
 browserOpenExternal:async url=>{calls.links.push(url);},
};
window.fixture={api,calls,store:useAppStore,sideAskLabel:i18n.t('chat.sideAsk')};
useAppStore.setState({sessions:read(),messages:[answer],activeSessionId:'parent',mode:'goal',sessionMeta:{},sideAskPanelTarget:null,sideAskTranscripts:{},runningSessions:{},agentStatuses:{},workPanelTabs:[],workPanelContexts:{},activeWorkPanelTabId:null,
 settings:{...useAppStore.getState().settings,linkOpenTarget:'external'},
 providers:[{id:'p',name:'Provider',vendorKey:'openai',protocol:'openai',type:'native',enabled:true,authKind:'none',models:[{id:'a',thinkingLevels:['off']},{id:'b',thinkingLevels:['off']}],supportedThinkingLevels:['off'],defaultModelId:'a'}],
 providerModels:{p:['a','b'].map(modelId=>({providerId:'p',modelId,displayName:'Model '+modelId,contextWindow:100000,capabilities:['text']}))},
});
function App(){
 const id=useAppStore(s=>s.activeSessionId),messages=useAppStore(s=>s.messages);
 const target=useAppStore(s=>s.sideAskPanelTarget);
 const visible=useAppStore(s=>s.workPanelOpen&&s.activeWorkPanelTabId==='sideask');
 return <main style={{display:'flex',width:1400,height:740}}>
  <section style={{position:'relative',width:800,height:700}}>
   <nav><button id="other-session" onClick={()=>useAppStore.getState().selectSession('other')}>Other</button><button id="parent-session" onClick={()=>useAppStore.getState().selectSession('parent')}>Parent</button></nav>
   <ChatTranscript key={id} sessionId={id} messages={messages} isRunning={false} onRespondPermission={async()=>{}} onLoadToolOutput={async()=>''}/>
  </section>
  {target&&visible&&<aside style={{width:550}}><button id="close-sideask" onClick={()=>useAppStore.getState().closeSideAskPanel()}>Close</button><SideAskComposer parentSessionId={target.sessionId} messageId={target.messageId} childSessionId={target.childId??null} visible={true} loading={false}/></aside>}
 </main>;
}
createRoot(document.getElementById('root')).render(<App/>);
`;

const orderedFixture = fixture.replace("const parent=", `
const split = answer.content.indexOf('**');
answer.assistantParts = [{type:'text',start:0,end:split},{type:'hostedSearch',roundId:'search'},{type:'text',start:split,end:answer.content.length}];
answer.hostedSearch = {status:'completed',rounds:[{id:'search',status:'completed',query:'Find source',sources:[]}]};
const parent=`);

async function rangeGeometry(page, text, occurrence = 0) {
  return page.evaluate(({ needle, occurrence }) => {
    const roots = [...document.querySelectorAll('[data-message-id="answer"]')];
    if (!roots.length) throw new Error(JSON.stringify({error:document.body.dataset.error,html:document.body.innerHTML.slice(-4000)}));
    const nodes = [];
    let full = "", node;
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while ((node = walker.nextNode())) { nodes.push({ node, start: full.length }); full += node.data; }
    }
    const firstMatch = full.indexOf(needle);
    const start = occurrence === 0 ? firstMatch : full.indexOf(needle, firstMatch + needle.length);
    if (start < 0) throw new Error(`Missing source text: ${needle}`);
    const range = document.createRange();
    const first = nodes.find(({ node, start: offset }) => offset + node.length > start);
    const last = nodes.find(({ node, start: offset }) => offset + node.length >= start + needle.length);
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, start + needle.length - last.start);
    const rects = [...range.getClientRects()].filter(rect => rect.width);
    const a = rects[0], b = rects.at(-1);
    return { x: a.left + 2, y: a.top + a.height / 2, endX: b.right - 1, endY: b.top + b.height / 2 };
  }, { needle: text, occurrence });
}
async function mouse(page, type, x, y, extra = {}) {
  await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
}
async function cursorAt(page, { x, y }) {
  await mouse(page, "mouseMoved", x, y, { button: "none", clickCount: 0 });
  return page.evaluate(({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)).cursor, { x, y });
}
async function clickText(page, text, occurrence = 0) {
  const { x, y } = await rangeGeometry(page, text, occurrence);
  await mouse(page, "mousePressed", x, y);
  await mouse(page, "mouseReleased", x, y);
}
async function highlights(page) {
  return page.evaluate(() => [...(CSS.highlights.get("sideask-source-selected") || [])].map(range => range.toString()));
}
async function assertPanelClosed(page) {
  assert.notEqual(await page.evaluate(() => window.fixture.store.getState().activeWorkPanelTabId), "sideask");
  assert.equal(await page.evaluate(() => Boolean(document.querySelector(".sideask-panel-input"))), false);
}
async function closePanel(page) {
  await page.locator("#close-sideask").click();
  await page.waitForFunction(() => !document.querySelector(".sideask-panel-input"));
  await assertPanelClosed(page);
}
async function waitForSameChild(page) {
  await page.waitForFunction(() => window.fixture.store.getState().activeWorkPanelTabId === "sideask" && Boolean(document.querySelector(".sideask-panel-input")));
  assert.equal(await page.evaluate(() => window.fixture.store.getState().activeWorkPanelTabId), "sideask");
  assert.equal(await page.evaluate(() => window.fixture.store.getState().sideAskPanelTarget?.childId), "child");
  assert.equal(await page.evaluate(() => window.fixture.calls.fork), 1);
}
async function waitForMark(page) {
  await page.waitForFunction(() => [...(CSS.highlights.get("sideask-source-selected") || [])].some(range => range.toString() === "PocketShop and linked phrase"));
  assert.deepEqual(await highlights(page), [selectedText]);
  assert.equal(await page.evaluate(() => document.querySelectorAll(".sideask-text-selected, .message-row.sideask-source-selected").length), 0);
}

for (const variant of ["legacy", "ordered unique", "ordered repeated"]) test(`${variant}: saved exact source text survives close, navigation and reload and reopens the same SideAsk`, { timeout: 120000 }, async () => {
  const ordered = variant !== "legacy";
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? process.env.TEMP, "sideask-source-"));
  let server, browser, page;
  try {
    const entry = join(dir, "entry.tsx"), bundle = join(dir, "bundle.js");
    writeFileSync(entry, ordered ? orderedFixture : fixture);
    await build({ entryPoints: [entry], outfile: bundle, bundle: true, format: "esm", platform: "browser", jsx: "automatic", target: "es2022", loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl" }, nodePaths: [join(root, "node_modules"), join(root, "../../node_modules")], plugins: [{ name: "api-boundary", setup(b) {
      b.onResolve({ filter: /(?:^|[\\/])api(?:\.ts)?$/ }, a => ({ path: a.path, namespace: "mock-api" }));
      b.onLoad({ filter: /.*/, namespace: "mock-api" }, () => ({ loader: "js", contents: 'export const api=new Proxy({}, {get:(_,key)=>(...args)=>{const fn=window.fixture?.api[key];if(!fn)throw Error("Unexpected API: "+String(key));return fn(...args)}});' }));
    } }] });
    const css = ["tokens.css", "base.css", "chat-shell.css", "composer.css", "composer-menus.css", "responsive.css"].map(name => readFileSync(join(root, "src/styles", name), "utf8")).join("\n");
    server = createServer((req, res) => {
      res.setHeader("Content-Type", req.url === "/bundle.js" ? "text/javascript" : "text/html");
      res.end(req.url === "/bundle.js" ? readFileSync(bundle) : '<style>' + css + '</style><div id="root"></div><script type="module" src="/bundle.js"></script>');
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    browser = await launchIsolatedBrowser(dir);
    page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(String(error)));
    const url = `http://127.0.0.1:${server.address().port}`;
    await page.goto(url);
    await page.waitForFunction(() => Boolean(window.fixture && document.querySelector('[data-message-id="answer"]')));
    assert.deepEqual(await highlights(page), []);
    if (variant === "ordered unique") {
      const unique = await rangeGeometry(page, "untouched tail");
      await mouse(page, "mousePressed", unique.x - 2, unique.y);
      await mouse(page, "mouseMoved", unique.endX + 1, unique.endY, { buttons: 1 });
      await mouse(page, "mouseReleased", unique.endX + 1, unique.endY);
      assert.equal(await page.evaluate(() => getSelection().toString()), "untouched tail");
      const label = await page.evaluate(() => window.fixture.sideAskLabel);
      await page.getByRole("button", { name: label, exact: true }).click();
      await page.waitForFunction(() => Boolean(document.querySelector(".sideask-panel-input")));
      assert.deepEqual(await page.evaluate(() => {
        const target = window.fixture.store.getState().sideAskPanelTarget;
        return { messageId: target.messageId, selectedText: target.selectedText, occurrence: target.selectedTextOccurrence,
          highlights: [...(CSS.highlights.get("sideask-source-selected") || [])].map(range => range.toString()) };
      }), { messageId: "answer", selectedText: "untouched tail", occurrence: 0, highlights: ["untouched tail"] });
      await closePanel(page);
    }

    const rect = await rangeGeometry(page, selectedText, 1);
    await mouse(page, "mousePressed", rect.x - 2, rect.y);
    await mouse(page, "mouseMoved", rect.endX + 1, rect.endY, { buttons: 1 });
    await mouse(page, "mouseReleased", rect.endX + 1, rect.endY);
    assert.equal(await page.evaluate(() => getSelection().toString()), selectedText);
    const label = await page.evaluate(() => window.fixture.sideAskLabel);
    await page.getByRole("button", { name: label, exact: true }).click();
    await page.waitForFunction(() => Boolean(document.querySelector(".sideask-panel-input")));
    await page.locator(".composer-model-thinking-chip").click();
    await page.locator(".composer-menu-entry").click();
    await page.locator(".composer-model-group-toggle").click();
    await page.locator('.composer-model-option[data-model-index="1"]').click();
    await page.waitForFunction(() => window.fixture.calls.config.some(c => c.config.modelId === "b"));
    // Configuring materializes the child before Send. The exact source is
    // selectedText; question is empty and displayQuestion is optional here.
    assert.deepEqual(await page.evaluate(() => {
      const relation = window.fixture.store.getState().sessions.find(s => s.id === "child").sideAskParent;
      return { messageId: relation.messageId, question: relation.question, selectedText: relation.selectedText, occurrence: relation.selectedTextOccurrence, hasDisplayQuestion: "displayQuestion" in relation };
    }), { messageId: "answer", question: "", selectedText, occurrence: 1, hasDisplayQuestion: false });
    await page.locator(".sideask-panel-input").fill("Explain this selection");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForFunction(() => window.fixture.calls.prompts.length === 1);
    assert.equal(await page.evaluate(() => window.fixture.calls.prompts[0].sessionId), "child");
    assert.equal(await page.evaluate(() => window.fixture.calls.fork), 1);
    await closePanel(page);
    await waitForMark(page);
    assert.equal(await page.evaluate(() => document.querySelectorAll(".sideask-marker").length), 1);

    await clickText(page, "PocketShop");
    await assertPanelClosed(page);
    await clickText(page, "untouched tail");
    await assertPanelClosed(page);
    const mark = await rangeGeometry(page, "PocketShop", 1);
    assert.equal(await cursorAt(page, mark), "pointer");
    assert.notEqual(await cursorAt(page, await rangeGeometry(page, "PocketShop")), "pointer");
    assert.equal(await cursorAt(page, mark), "pointer");
    assert.notEqual(await cursorAt(page, await rangeGeometry(page, "untouched tail")), "pointer");
    assert.equal(await cursorAt(page, mark), "pointer");
    await mouse(page, "mousePressed", mark.x, mark.y);
    await mouse(page, "mouseMoved", mark.endX, mark.endY, { buttons: 1 });
    assert.notEqual(await page.evaluate(({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)).cursor, mark), "pointer");
    await mouse(page, "mouseReleased", mark.endX, mark.endY);
    assert.ok(await page.evaluate(() => getSelection().toString().length > 0));
    await assertPanelClosed(page);
    await page.evaluate(() => getSelection().removeAllRanges());
    await clickText(page, "linked phrase", 1);
    await assertPanelClosed(page);
    assert.deepEqual(await page.evaluate(() => window.fixture.calls.links), ["https://example.test/source"]);
    await clickText(page, "PocketShop", 1);
    await waitForSameChild(page);
    assert.equal(await page.evaluate(() => window.fixture.calls.fork), 1);
    await closePanel(page);
    await page.locator("#other-session").click();
    await page.waitForFunction(() => window.fixture.store.getState().activeSessionId === "other");
    assert.equal(await page.evaluate(() => window.fixture.store.getState().activeSessionId), "other");
    assert.deepEqual(await highlights(page), []);
    await page.locator("#parent-session").click();
    await page.waitForFunction(() => window.fixture.store.getState().activeSessionId === "parent");
    assert.equal(await page.evaluate(() => window.fixture.store.getState().activeSessionId), "parent");
    await waitForMark(page);
    await clickText(page, "PocketShop", 1);
    await waitForSameChild(page);
    await closePanel(page);

    await page.evaluate(() => { window.fixture.beforeReload = true; });
    await page.goto(url);
    await page.waitForFunction(() => Boolean(window.fixture && document.querySelector('[data-message-id="answer"]')));
    assert.equal(await page.evaluate(() => window.fixture.beforeReload ?? false), false);
    assert.deepEqual(await page.evaluate(() => window.fixture.store.getState().sessionMeta), {});
    await waitForMark(page);
    await clickText(page, "PocketShop", 1);
    await waitForSameChild(page);
    assert.equal(await page.evaluate(() => window.fixture.calls.fork), 1);
    await closePanel(page);
    await page.locator(".sideask-marker").click();
    await waitForSameChild(page);
    assert.equal(await page.evaluate(() => window.fixture.calls.fork), 1);
    assert.equal(await page.evaluate(() => document.body.dataset.error ?? null), null);
    assert.deepEqual(errors, []);
  } catch (error) {
    if (page) console.error(JSON.stringify(await page.evaluate(() => ({error:document.body.dataset.error,state:window.fixture?.store.getState().activeSessionId,sessions:window.fixture?.store.getState().sessions,meta:window.fixture?.store.getState().sessionMeta,target:window.fixture?.store.getState().sideAskPanelTarget,dom:document.querySelector('#root')?.innerHTML.slice(-5000)})),null,2));
    throw error;
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
