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

test("SideAsk child composer configures, inspects, attaches, sends and rejects stale ownership", { timeout: 120_000 }, async () => {
  const temp = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? process.env.TEMP, "sideask-composer-ui-"));
  const entry = join(temp, "entry.tsx");
  const output = join(temp, "bundle.js");
  let browser;
  let server;
  try {
    writeFileSync(entry, `
import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { SideAskComposer } from ${JSON.stringify(join(root, "src/components/SideAskComposer.tsx"))};
const parent = { id:'parent', title:'Parent', providerId:'p', modelId:'a', mode:'agent', thinkingLevel:'off', fastMode:true, messages:[], permissionMode:'ask' };
const child = { ...parent, id:'child', title:'Child', fastMode:false, mode:'plan', sideAskParent:{sessionId:'parent',messageId:'answer'}, messages:[{id:'child-answer',role:'assistant',content:'Child answer',usage:{inputTokens:1234,outputTokens:10,cacheReadTokens:0,cacheWriteTokens:0,costUsd:0}}] };
const listeners = new Set();
const calls = {config:[],send:[],imports:[],abort:[],status:[],images:[]};
let pickResolve, importResolve, sendResolve;
let pickHeld=false, importHeld=false, sendHeld=false, sendResult=true, importFiles=[{path:'notes.txt',name:'notes.txt',kind:'file',mimeType:'text/plain'}];
const state = { workPanelTabs:[{id:'sideask',kind:'sideask'}], activeSessionId:'parent', activeProjectId:'project', workspaceRoot:'D:/fixture', sessions:[parent,child], projects:[], providers:[{id:'p',name:'Provider',vendorKey:'openai',protocol:'openai',type:'native',enabled:true,authKind:'api_key',hasSecret:true,apiStyle:'openai-responses',models:[{id:'a',fastModeAllowed:true,thinkingLevels:['off','low','medium','high']},{id:'b',fastModeAllowed:true,thinkingLevels:['off','low','medium','high']}],supportedThinkingLevels:['off','low','medium','high'],defaultModelId:'a'}], providerModels:{p:[{providerId:'p',modelId:'a',displayName:'Model A',contextWindow:100000,reasoning:true,capabilities:['text','reasoning']},{providerId:'p',modelId:'b',displayName:'Model B',contextWindow:100000,reasoning:true,capabilities:['text','reasoning']}]}, config:{}, sideAskPanelTarget:{sessionId:'parent',messageId:'answer',childId:'child'}, sessionMeta:{}, sessionFastMode:{parent:{enabled:true}}, sessionHistoryLoadState:{child:{status:'ready'}}, sessionHistoryMessageStart:{}, sessionCompactions:{}, sessionStatus:{}, agentStatuses:{}, retainedTranscripts:{child:child.messages,parent:[{id:'parent-diagnostic',role:'assistant',content:'Parent',usage:{inputTokens:98765,outputTokens:1,totalTokens:98766}}]},sessionHistory:{child:{messageStart:0}}, runningSessions:{parent:true}, copiedText:null,
  loadProviderModels:async()=>{},
  configureSideAsk:async(id,config={})=>{calls.config.push({id,config});let target=state.sessions.find(s=>s.id===id&&s.sideAskParent);if(!target){target={...child,id:'first-child',messages:[]};state.sessions=[...state.sessions,target];state.sideAskPanelTarget={...state.sideAskPanelTarget,childId:target.id};}Object.assign(target,config);emit();},
  sideAskAssistantMessage:async(...args)=>{calls.send.push(args);if(sendHeld)return await new Promise(resolve=>sendResolve=resolve);if(sendResult&&!state.sideAskPanelTarget.childId){const target={...child,id:'first-send-child',messages:[]};state.sessions=[...state.sessions,target];state.sideAskPanelTarget={...state.sideAskPanelTarget,childId:target.id};update();}return sendResult;},
  abortSession:async(id)=>{calls.abort.push(id);},
};
function emit(){for(const listener of listeners)listener();}
const subscribe = listener=>{listeners.add(listener);return()=>listeners.delete(listener);};
const useAppStore = selector=>{useSyncExternalStore(subscribe,()=>version);return selector(state);};
let version=0;const update=()=>{version++;emit();};
// All mutations notify React through the same external-store boundary.
const originalConfigure=state.configureSideAsk;state.configureSideAsk=async(...args)=>{await originalConfigure(...args);update();};
useAppStore.getState=()=>state;useAppStore.subscribe=listener=>subscribe(()=>listener(state,state));
const api={onHostStatus:()=>()=>{},pickFiles:async()=>pickHeld?await new Promise(resolve=>pickResolve=resolve):{token:'picked'},importFiles:async(id,token)=>{calls.imports.push({id,token});return importHeld?await new Promise(resolve=>importResolve=resolve):{files:importFiles};},getStatus:async(id)=>{calls.status.push(id);return {status:{sessionId:id,modelId:state.sessions.find(s=>s.id===id)?.modelId,contextWindow:100000,contextTokens:25000,contextDisplayTokens:25000,contextUsageState:'actual'}};},fsReadImageDataUrl:async(path)=>{calls.images.push(path);return{kind:'image',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGXsAAAAASUVORK5CYII='};}};
window.__sideask={state,calls,useAppStore,api,update,resetCalls:()=>Object.values(calls).forEach(value=>value.length=0),pick:(value)=>{pickResolve(value);pickHeld=false;},holdPick:()=>{pickHeld=true;},holdImport:()=>{importHeld=true;},resolveImport:(files)=>{importResolve({files});importHeld=false;},setFiles:(files)=>{importFiles=files;},setSendResult:(value)=>{sendResult=value;},holdSend:()=>{sendHeld=true;},resolveSend:(result)=>{sendResolve(result);sendHeld=false;},target:(parentId,messageId,childId)=>{state.activeSessionId=parentId;state.sideAskPanelTarget={sessionId:parentId,messageId,childId};update();},running:(ids)=>{state.runningSessions=Object.fromEntries(ids.map(id=>[id,true]));update();},hidden:false,hide:(value)=>{window.__sideask.hidden=value;update();}};
function App(){useSyncExternalStore(subscribe,()=>version);const target=state.sideAskPanelTarget;return <div hidden={window.__sideask.hidden}><SideAskComposer parentSessionId={target.sessionId} messageId={target.messageId} childSessionId={target.childId} selectedText="quoted excerpt" loading={false} visible={!window.__sideask.hidden}/></div>;}
createRoot(document.getElementById('root')).render(<App/>);
`);
    await build({ entryPoints: [entry], bundle: true, platform: "browser", format: "esm", outfile: output,
      absWorkingDir: root, nodePaths: [join(root, "node_modules")], jsx: "automatic", logLevel: "silent",
      plugins: [{ name: "sideask-external-boundaries", setup(plugin) {
        plugin.onResolve({ filter: /(?:stores\/app-store|lib\/api|^\.\/api|react-i18next|i18next)$/ }, args => ({ path: args.path, namespace: "sideask-fixture" }));
        plugin.onResolve({ filter: /locales\/en\/index\.ts$/, namespace: "sideask-fixture" }, args => ({ path: args.path, namespace: "file" }));
        plugin.onLoad({ filter: /.*/, namespace: "sideask-fixture" }, args => ({ loader: "js", contents:
          args.path.endsWith("app-store") ? "export const useAppStore=Object.assign(selector=>window.__sideask.useAppStore(selector),{getState:()=>window.__sideask.state,subscribe:listener=>window.__sideask.useAppStore.subscribe(listener)});" :
          args.path.endsWith("/api") ? "export const api=new Proxy({},{get:(_,key)=>(...args)=>{if(!window.__sideask.api[key])throw Error('Missing fixture API '+String(key));return window.__sideask.api[key](...args);}});" :
          `import { en } from ${JSON.stringify(join(root, "../../packages/i18n/src/locales/en/index.ts").replaceAll("\\", "/"))};const t=key=>{if(typeof key!=="string"||!key.split(".").reduce((value,part)=>value?.[part],en))throw Error("Missing locale key "+key);return key;};` +
          (args.path === "i18next" ? "export default {t};" : "export const useTranslation=()=>({t,i18n:{language:'en'}});") }));
      } }],
    });
    const bundle = readFileSync(output);
    server = createServer((request, response) => {
      response.setHeader("Content-Type", request.url === "/bundle.js" ? "application/javascript" : "text/html");
      response.end(request.url === "/bundle.js" ? bundle : '<!doctype html><div id="root"></div><script type="module" src="/bundle.js"></script>');
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    browser = await launchIsolatedBrowser(temp);
    const rawPage = await browser.newPage();
    const wrap = (locator, selector) => ({
      ...locator,
      inputValue: () => rawPage.evaluate(css => document.querySelector(css).value, selector),
      press: key => rawPage.evaluate(({css,key}) => document.querySelector(css).dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true})), {css:selector,key}),
    });
    const page = { ...rawPage,
      locator: selector => wrap(rawPage.locator(selector), selector),
      waitForSelector: selector => rawPage.waitForFunction(css => !!document.querySelector(css), selector),
    };
    const errors = []; rawPage.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForSelector(".sideask-panel-input").catch(error => { throw new Error(error.message + "\n" + errors.join("\n")); });
    const fixture = expression => page.evaluate(`() => { const f=window.__sideask; return (${expression}); }`);
    const send = page.getByRole("button", { name: "chat.send", exact: true });
    const upload = page.getByRole("button", { name: "chat.addFiles", exact: true });
    const input = page.locator(".sideask-panel-input");

    await input.fill("Raw child question");
    await page.getByRole("button", { name: "settings.modeGoal", exact: true }).click();
    await page.waitForFunction(() => window.__sideask.calls.config.length === 1 && !document.querySelector(".sideask-panel-input").disabled);
    await page.locator(".composer-model-thinking-chip").click();
    await page.locator(".composer-menu-entry").click();
    await page.waitForSelector(".composer-model-group-toggle");
    await page.locator(".composer-model-group-toggle").click();
    await page.waitForSelector(".composer-model-option");
    await page.locator('.composer-model-option[data-model-index="1"]').click();
    await page.waitForFunction(() => window.__sideask.state.sessions.find(s => s.id === "child").modelId === "b" && !document.querySelector(".sideask-panel-input").disabled);
    await page.locator(".composer-model-thinking-chip").click();
    await page.waitForSelector('[role="slider"]');
    await page.locator('[role="slider"]').press("End");
    await page.waitForFunction(() => window.__sideask.calls.config.some(call => call.config.thinkingLevel));
    await page.waitForFunction(() => !document.querySelector(".composer-model-menu"));
    await page.waitForSelector(".context-inspector-trigger");
    assert.equal(await page.locator(".composer-fast-mode").count(), 0);
    await page.locator(".context-inspector-trigger").click();
    await page.waitForFunction(() => /^(25|75)%$/.test(document.querySelector(".context-inspector-heading-percent")?.textContent.trim()));
    assert.equal(await page.locator(".context-inspector-popover").count(), 1);
    await page.locator(".context-inspector-trigger").click();
    await upload.click();
    await page.waitForSelector(".composer-file-reference");
    assert.equal(await fixture("f.calls.imports[0].id"), "child");
    await send.click();
    await page.waitForFunction(() => document.querySelector(".sideask-panel-input").value === "");
    const sent = await fixture("f.calls.send[0]");
    assert.equal(sent[1], "Raw child question");
    assert.deepEqual(sent.at(-1).attachments, [{ path: "notes.txt", name: "notes.txt", kind: "file", mimeType: "text/plain" }]);
    assert.deepEqual(await fixture("({modelId:f.state.sessions[0].modelId,mode:f.state.sessions[0].mode,running:f.state.runningSessions})"), { modelId: "a", mode: "agent", running: {parent:true} });
    assert.ok((await fixture("f.calls.config")).every(call => call.id === "child"));
    assert.ok((await fixture("f.calls.status")).every(id => id === "child"));

    await fixture("f.setSendResult(false)");
    await input.fill("Retry draft");
    await upload.click();
    await page.waitForSelector(".composer-file-reference");
    await send.click();
    await page.waitForSelector(".sideask-panel-error");
    assert.equal(await input.inputValue(), "Retry draft");
    assert.equal(await page.locator(".composer-file-reference").count(), 1);
    await page.getByRole("button", { name: "chat.removeFileReference" }).click();
    await fixture("f.hide(true)");
    await page.waitForFunction(() => document.querySelector("[hidden]") !== null);
    await fixture("f.hide(false)");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    assert.equal(await input.inputValue(), "Retry draft");

    await fixture("f.holdSend()");
    await send.click();
    await page.waitForFunction(() => window.__sideask.calls.send.length === 3);
    await input.fill("Newer draft typed while sending");
    await fixture("f.resolveSend(true)");
    await page.waitForFunction(() => !document.querySelector('[aria-label="chat.send"]').disabled);
    assert.equal(await input.inputValue(), "Newer draft typed while sending");
    await fixture("f.holdSend()");
    await send.click();
    await page.waitForFunction(() => window.__sideask.calls.send.length === 4);
    await fixture("f.target('other-parent','other-answer',null)");
    await page.waitForFunction(() => document.querySelector(".sideask-panel-input").value === "");
    await input.fill("New source draft");
    await fixture("f.resolveSend(true)");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    assert.equal(await input.inputValue(), "New source draft");

    await fixture("f.target('parent','answer','child')");
    await page.waitForFunction(() => document.querySelector(".sideask-panel-input").value === "");
    const importsBeforeCancel = await fixture("f.calls.imports.length");
    await fixture("f.holdPick()");
    await upload.click();
    await fixture("f.pick({canceled:true,token:null})");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    assert.equal(await fixture("f.calls.imports.length"), importsBeforeCancel);
    await fixture("f.holdPick()");
    await upload.click();
    await fixture("f.target('other-parent','other-answer',null)");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    await fixture("f.pick({token:'stale-picker'})");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    assert.equal(await fixture("f.calls.imports.length"), importsBeforeCancel);

    await fixture("f.target('parent','answer','child')");
    await fixture("f.holdImport()");
    await upload.click();
    await page.waitForFunction(count => window.__sideask.calls.imports.length > count, importsBeforeCancel);
    await fixture("f.target('other-parent','other-answer',null)");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    await fixture("f.resolveImport([{path:'stale.txt',name:'stale.txt',kind:'file'}])");
    assert.equal(await page.locator(".composer-file-reference").count(), 0);

    await fixture("f.target('parent','answer',null)");
    await page.waitForFunction(() => !document.querySelector(".sideask-panel-input").disabled);
    await fixture("f.setSendResult(true)");
    await input.fill("First raw fork question");
    await send.click();
    await page.waitForFunction(() => window.__sideask.state.sideAskPanelTarget.childId === "first-send-child" && document.querySelector(".sideask-panel-input").value === "");
    assert.equal(await fixture("f.calls.send.at(-1)[1]"), "First raw fork question");
    await fixture("f.target('parent','answer',null)");
    await page.waitForFunction(() => !document.querySelector('[aria-label="chat.addFiles"]').disabled);
    await input.fill("First child draft");
    await fixture("f.setFiles([{path:'picture.png',name:'picture.png',kind:'image',mimeType:'image/png'}])");
    await upload.click();
    await page.waitForSelector(".composer-file-reference img");
    assert.equal(await input.inputValue(), "First child draft");
    assert.equal(await fixture("f.calls.imports.at(-1).id"), "first-child");
    assert.ok((await fixture("f.calls.config")).some(call => call.id === "parent"));
    await page.getByRole("button", { name: "chat.removeFileReference" }).click();
    await fixture("f.running(['parent','first-child'])");
    await page.getByRole("button", { name: "chat.stopGenerating", exact: true }).click();
    assert.deepEqual(await fixture("f.calls.abort"), ["first-child"]);
    assert.ok((await fixture("f.state.runningSessions")).parent);
    await fixture("(f.running(['parent']), f.state.agentStatuses['first-child']={isRunning:true}, f.update())");
    await page.getByRole("button", { name: "chat.stopGenerating", exact: true }).click();
    assert.deepEqual(await fixture("f.calls.abort"), ["first-child", "first-child"]);
    assert.equal(await page.locator(".sideask-panel-input").count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(temp, { recursive: true, force: true });
  }
});
