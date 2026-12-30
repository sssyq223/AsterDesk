import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {launchIsolatedBrowser} from './helpers/isolated-browser.mjs';
const root=fileURLToPath(new URL('..',import.meta.url));
const require=createRequire(import.meta.url);
const {build}=require(require.resolve('esbuild',{paths:[require.resolve('vite')]}));
test('SideAsk real store user path and closed-tab async lifetime',{timeout:120000},async()=>{
 const temp=mkdtempSync(join(process.env.PI_SCRATCH_DIR??process.env.TEMP,'sideask-real-'));let browser,server;
 try{
 const entry=join(temp,'entry.tsx'),bundle=join(temp,'bundle.js');
 writeFileSync(entry,`import React from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from ${JSON.stringify(join(root,"../../packages/i18n/src/locales/en/index.ts"))};
import { SideAskComposer } from ${JSON.stringify(join(root,"src/components/SideAskComposer.tsx"))};
import { useAppStore } from ${JSON.stringify(join(root,"src/stores/app-store.ts"))};
window.addEventListener('error',e=>document.body.dataset.error=String(e.error));window.addEventListener('unhandledrejection',e=>document.body.dataset.error=String(e.reason));
await i18n.use(initReactI18next).init({lng:'en',resources:{en:{translation:en}},interpolation:{escapeValue:false}});
const answer={id:'answer',role:'assistant',content:'Parent answer',timestamp:1};
const parent={id:'parent',title:'Parent',providerId:'p',modelId:'a',mode:'goal',thinkingLevel:'off',fastMode:true,messages:[answer],createdAt:1,updatedAt:1};
const calls={fork:[],config:[],imports:[],queue:[],prompts:[],status:[],picked:0,imported:0,forked:0};
let picked={canceled:false,token:'pick'}, heldImport=false, heldFork=false, rejectQueue=false;
let releasePicker,releaseImport,releaseFork;
const child=(id='child')=>({...parent,id,title:'Child',mode:'agent',fastMode:false,sideAskParent:{sessionId:'parent',messageId:'answer'},messages:[]});
const api={
 forkSession:async(...args)=>{calls.fork.push(args);if(heldFork)await new Promise(r=>releaseFork=r);calls.forked++;return {session:child(),sessions:[parent,child()]};},
 configureSession:async(id,config)=>{calls.config.push({id,config});return {session:{...useAppStore.getState().sessions.find(s=>s.id===id),...config}};},
 pickFiles:async()=>{const result=typeof picked==='string'?await new Promise(r=>releasePicker=r):picked;calls.picked++;return result;},
 importFiles:async(id,token)=>{calls.imports.push({id,token});if(heldImport)await new Promise(r=>releaseImport=r);calls.imported++;return {files:[{path:'attachments/file',name:'notes.txt',kind:'file',mimeType:'text/plain'}]};},
 getStatus:async id=>{calls.status.push(id);return {status:{sessionId:id,modelId:useAppStore.getState().sessions.find(s=>s.id===id)?.modelId,isRunning:false,contextTokens:25000,contextWindow:100000,contextDisplayTokens:25000,contextUsageState:'actual'}};},
 onHostStatus:()=>()=>{},listProviderModels:async()=>({models:useAppStore.getState().providerModels.p}),
 getSession:async id=>({session:useAppStore.getState().sessions.find(s=>s.id===id),messages:[],compactions:[]}),
 saveSidebarState:async()=>{},saveSidebar:async()=>{},
 prompt:async args=>{calls.prompts.push(args);if(rejectQueue)throw Error('Queue rejected');return {};},
 queuePrompt:async args=>{calls.queue.push(args);if(rejectQueue)throw Error('Queue rejected');return {id:'queued-'+calls.queue.length,sessionId:args.sessionId,content:args.content,status:'queued',createdAt:1,updatedAt:1};},
};
window.__real={api,calls,useAppStore,parent,
 pick:()=>{picked='held'},resolvePick:()=>releasePicker({canceled:false,token:'late'}),
 holdImport:()=>heldImport=true,resolveImport:()=>{heldImport=false;releaseImport()},
 holdFork:()=>heldFork=true,resolveFork:()=>{heldFork=false;releaseFork()},
 reject:()=>rejectQueue=true,idle:()=>useAppStore.setState({runningSessions:{},agentStatuses:{}}),
 reset:()=>{useAppStore.setState({activeSessionId:'parent',mode:'goal',messages:[answer],sessions:[parent],sessionMeta:{},sideAskPanelTarget:null,sideAskTranscripts:{},runningSessions:{},agentStatuses:{},workPanelTabs:[],workPanelContexts:{},activeWorkPanelTabId:null});useAppStore.getState().openSideAskPanel('answer')},
 reopen:()=>{const state=useAppStore.getState();state.openSideAskPanel('answer',{childId:state.sideAskPanelTarget?.childId})},
 close:()=>useAppStore.getState().closeWorkPanelTab('sideask'),
 hide:()=>useAppStore.getState().toggleWorkPanel(),
 show:()=>useAppStore.getState().openWorkPanel(),
};
useAppStore.setState({providers:[{id:'p',name:'Provider',vendorKey:'openai',protocol:'openai',type:'native',enabled:true,authKind:'none',models:[{id:'a',thinkingLevels:['off','low','high']},{id:'b',thinkingLevels:['off','low','high']}],supportedThinkingLevels:['off','low','high'],defaultModelId:'a'}],providerModels:{p:[{providerId:'p',modelId:'a',displayName:'Model A',contextWindow:100000,reasoning:true,capabilities:['text','reasoning']},{providerId:'p',modelId:'b',displayName:'Model B',contextWindow:100000,reasoning:true,capabilities:['text','reasoning']}]}});
window.__real.reset();
function App(){const target=useAppStore(s=>s.sideAskPanelTarget);const visible=useAppStore(s=>s.workPanelOpen&&s.activeWorkPanelTabId==='sideask');return target&&<div hidden={!visible}><SideAskComposer parentSessionId="parent" messageId="answer" childSessionId={target.childId??null} visible={visible} loading={false}/></div>}
createRoot(document.getElementById('root')).render(<App/>);
`);
 await build({entryPoints:[entry],outfile:bundle,bundle:true,format:'esm',platform:'browser',jsx:'automatic',target:'es2022',nodePaths:[join(root,'node_modules'),join(root,'../../node_modules')],plugins:[{name:'api-boundary',setup(b){
 b.onResolve({filter:/(?:^|[\\/])api(?:\.ts)?$/},a=>({path:a.path,namespace:'mock-api'}));
 b.onLoad({filter:/.*/,namespace:'mock-api'},()=>({loader:'js',contents:'export const api=new Proxy({}, {get:(_,key)=>(...args)=>{const fn=window.__real?.api[key];if(!fn)throw Error("Unexpected API: "+String(key));return fn(...args)}});'}));
 }}]});
 server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/bundle.js'?'text/javascript':'text/html');res.end(req.url==='/bundle.js'?readFileSync(bundle):'<style>'+['tokens.css','base.css','chat-shell.css','composer.css','composer-menus.css','responsive.css'].map(name=>readFileSync(join(root,'src/styles',name),'utf8')).join('')+'</style><div id="root"></div><script type="module" src="/bundle.js"></script>')});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));browser=await launchIsolatedBrowser(temp);const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.goto('http://127.0.0.1:'+server.address().port);try{await page.waitForFunction(()=>!!document.querySelector('.sideask-panel-input'))}catch(e){throw Error(JSON.stringify({errors,body:await page.evaluate(()=>({html:document.body.innerHTML,fixture:!!window.__real,state:window.__real&&JSON.stringify({target:window.__real.useAppStore.getState().sideAskPanelTarget,tabs:window.__real.useAppStore.getState().workPanelTabs,toasts:window.__real.useAppStore.getState().toasts})}))}))}
 for (const width of [600,480,360,320]) {
  const layout=await page.evaluate((width)=>{
   document.getElementById('root').style.width=width+'px';
   const shell=document.querySelector('.sideask-panel-compose');
   const box=(element)=>{const r=element.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
   return {shell:box(shell),attachment:box(shell.querySelector('[aria-label="Add files"]')),send:box(shell.querySelector('[aria-label="Send"]')),model:box(shell.querySelector('.composer-model-thinking-chip'))};
  },width);
  assert.ok(layout.attachment.left<layout.model.left,'attachment precedes model at '+width);
  assert.ok(layout.model.right<=layout.send.left,'send is rightmost at '+width);
  assert.ok(Math.abs((layout.attachment.top+layout.attachment.bottom-layout.send.top-layout.send.bottom)/2)<2,'actions share one row at '+width);
  assert.equal(layout.send.width,28,'main composer send size');
  assert.equal(layout.send.height,28,'main composer send height');
  assert.ok(layout.shell.height<=125,'compact empty composer at '+width);
  assert.ok(layout.send.right<=layout.shell.right,'send stays inside composer at '+width);
 }
 await page.evaluate(()=>{document.getElementById('root').style.width='600px'});
 assert.equal(await page.evaluate(()=>document.querySelectorAll('.sideask-panel-compose .composer-mode-switch').length),0,'SideAsk is ordinary chat without Agent/Plan/Goal mode controls');
 const f=code=>page.evaluate(code=>Function('f','with(f){return ('+code+')}')(window.__real),code);
 const value=()=>page.evaluate(()=>document.querySelector('.sideask-panel-input')?.value);
 const rendered=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
 const wait=fn=>page.waitForFunction(`()=>Boolean((${fn.toString()})())`);
 const input=page.locator('.sideask-panel-input');
 const emptyHeight=await page.evaluate(()=>document.querySelector('.sideask-panel-input').clientHeight);
 await input.fill('First line\nSecond line\nThird line');await rendered();
 const multiline=await page.evaluate(()=>{const e=document.querySelector('.sideask-panel-input');return {height:e.clientHeight,content:e.scrollHeight}});
 assert.ok(multiline.height>emptyHeight,'multiline text expands the composer');
 assert.ok(multiline.content<=multiline.height+1,'three lines remain visible without scrolling');
 await input.fill('');await rendered();
 assert.equal(await page.evaluate(()=>document.querySelector('.sideask-panel-input').clientHeight),emptyHeight,'clearing text restores compact height');
 const placeholder=await page.evaluate(()=>{const e=document.querySelector('.sideask-panel-compose .composer-placeholder');if(!e)return null;const s=getComputedStyle(e);return {whiteSpace:s.whiteSpace,overflow:s.overflow,textOverflow:s.textOverflow}});
 assert.deepEqual(placeholder,{whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'},'placeholder shares the main single-line treatment');
 await input.fill('First question');await page.getByRole('button',{name:'Add files',exact:true}).click();
 try{await wait(()=>window.__real.calls.imports.length===1)}catch(e){throw Error(JSON.stringify(await page.evaluate(()=>({calls:window.__real.calls,html:document.body.innerHTML,target:window.__real.useAppStore.getState().sideAskPanelTarget}))))}
 await wait(()=>document.querySelector('.composer-file-reference'));
 assert.equal(await value(),'First question');assert.equal(await f('calls.imports[0].id'),'child');
 assert.equal(await f('calls.fork.length'),1);assert.equal(await f('calls.prompts.length'),0);assert.equal(await value(),'First question');
 assert.equal(await f('useAppStore.getState().activeSessionId'),'parent');
 assert.equal(await f('useAppStore.getState().sessions.find(s=>s.id==="child").mode'),'agent');
 await page.locator('.composer-model-thinking-chip').click();await page.locator('.composer-menu-entry').click();await page.locator('.composer-model-group-toggle').click();await page.locator('.composer-model-option[data-model-index="1"]').click();
 await wait(()=>window.__real.calls.config.some(c=>c.config.modelId==='b'));
 await wait(()=>document.querySelector('.context-inspector-trigger'));await page.locator('.context-inspector-trigger').click();await wait(()=>document.querySelector('.context-inspector-popover'));
 assert.ok((await f('calls.status')).every(id=>id==='child'));
 await page.locator('.context-inspector-trigger').click();
 await f("useAppStore.setState({providerModels:{p:useAppStore.getState().providerModels.p.map(m=>({...m,displayName:'A very long child model name for narrow panel layout'}))}})");await rendered();
 for (const width of [600,480,360,320]) {
  await page.evaluate(width=>{document.getElementById('root').style.width=width+'px'},width);await rendered();
  const crowded=await page.evaluate(()=>{
   const shell=document.querySelector('.sideask-panel-compose');
   const box=s=>{const r=shell.querySelector(s).getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
   return {left:box('.composer-left'),context:box('.context-inspector-trigger'),model:box('.composer-model-thinking-chip'),send:box('[aria-label="Send"]'),right:shell.getBoundingClientRect().right,overflow:shell.scrollWidth>shell.clientWidth};
  });
  assert.ok(crowded.left.right<=crowded.context.left,'context follows attachment action at '+width);
  assert.ok(crowded.context.right<=crowded.model.left,'context precedes model at '+width);
  assert.ok(crowded.model.right<=crowded.send.left,'long model leaves Send rightmost at '+width);
  assert.ok(crowded.model.width>0,'model picker remains visible at '+width);
  assert.ok(crowded.send.right<=crowded.right&&!crowded.overflow,'child context and long model fit at '+width);
  assert.ok(Math.abs(crowded.send.top-crowded.context.top)<2,'context and Send share a row at '+width);
 }
 await page.evaluate(()=>{document.getElementById('root').style.width='600px'});await rendered();
 await page.getByRole('button',{name:'Send',exact:true}).click();await wait(()=>document.querySelector('.sideask-panel-input')?.value==='');
 assert.equal(await f('calls.prompts.at(-1).content'),'First question');assert.equal(await f('calls.prompts.at(-1).sessionId'),'child');assert.equal(await f('calls.prompts.at(-1).attachments[0].name'),'notes.txt');
 assert.deepEqual(await f('useAppStore.getState().sessions.find(s=>s.id==="parent")'),await f('({...parent,pinned:false,archived:false})'));
 await f('idle()');await input.fill('Retain on rejection');await page.getByRole('button',{name:'Add files',exact:true}).click();await wait(()=>document.querySelector('.composer-file-reference'));
 // Host queue handoff can precede the running-status event. Exercise real queue admission from an enabled composer.
 await f('reject()');await f('useAppStore.setState({runningSessions:{},agentStatuses:{},queuedPrompts:{child:[{id:"older",sessionId:"child",content:"Earlier accepted prompt",status:"pending",createdAt:1}]}})');
 await page.getByRole('button',{name:'Send',exact:true}).click();
 try{await wait(()=>document.querySelector('.sideask-panel-error'))}catch(e){throw Error(JSON.stringify(await page.evaluate(()=>({calls:window.__real.calls,body:document.body.textContent,input:document.querySelector('textarea')?.value,send:document.querySelector('[aria-label=Send]')?.disabled,running:window.__real.useAppStore.getState().runningSessions}))))}
 assert.equal(await f('calls.queue.length'),1);assert.equal(await value(),'Retain on rejection');assert.ok(await page.evaluate(()=>!!document.querySelector('.composer-file-reference')));
 await f('hide()');await rendered();assert.equal(await page.evaluate(()=>document.querySelector('.sideask-panel-input').closest('[hidden]')!==null),true);await f('show()');await rendered();assert.equal(await value(),'Retain on rejection');
 await f('pick()');const picked=await f('calls.picked');await page.getByRole('button',{name:'Add files',exact:true}).click();
 const imports=await f('calls.imports.length');await f('(close(),reopen(),resolvePick())');await wait(`()=>window.__real.calls.picked===${picked+1}`);await rendered();await wait(()=>!!document.querySelector('.sideask-panel-input'));
 assert.equal(await f('calls.imports.length'),imports);assert.equal(await value(),'');
 const imported=await f('calls.imported');await f('holdImport()');await f('api.pickFiles=async()=>({canceled:false,token:"held-import"})');await page.getByRole('button',{name:'Add files',exact:true}).click();await wait(()=>window.__real.calls.imports.at(-1)?.token==='held-import');
 await f('(close(),reopen(),resolveImport())');await wait(`()=>window.__real.calls.imported===${imported+1}`);await rendered();await wait(()=>!!document.querySelector('.sideask-panel-input'));assert.equal(await page.evaluate(()=>document.querySelectorAll('.composer-file-reference').length),0);
 await f('reset()');await f('holdFork()');const forks=await f('calls.fork.length');await input.fill('Close during materialization');await page.getByRole('button',{name:'Send',exact:true}).click();await page.waitForFunction(n=>window.__real.calls.fork.length>n,forks);await f('close()');await f('resolveFork()');await wait(`()=>window.__real.calls.forked===${forks+1}`);await rendered();await wait(()=>!window.__real.useAppStore.getState().workPanelTabs.some(t=>t.id==='sideask'));assert.equal(await f('calls.imports.length'),imports+1);
 await f('reset()');await wait(()=>!!document.querySelector('.sideask-panel-input'));
 const modelForks=await f('calls.fork.length');const modelPrompts=await f('calls.prompts.length');
 await page.locator('.composer-model-thinking-chip').click();await page.locator('.composer-menu-entry').click();await page.locator('.composer-model-group-toggle').click();await page.locator('.composer-model-option[data-model-index="1"]').click();
 await wait(()=>window.__real.useAppStore.getState().sessions.find(s=>s.id==='child')?.modelId==='b');
 assert.equal(await f('calls.fork.length'),modelForks+1);assert.equal(await f('calls.prompts.length'),modelPrompts);
 assert.equal(await f('useAppStore.getState().sessions.find(s=>s.id==="child").mode'),'agent');
 assert.equal(await f('useAppStore.getState().sessions.find(s=>s.id==="parent").mode'),'goal');
 await f('reset()');await f('holdFork()');const closingModelForks=await f('calls.fork.length');
 await page.locator('.composer-model-thinking-chip').click();await page.locator('.composer-menu-entry').click();await page.locator('.composer-model-group-toggle').click();await page.locator('.composer-model-option[data-model-index="1"]').click();await wait(`()=>window.__real.calls.fork.length===${closingModelForks+1}`);await f('(close(),resolveFork())');await rendered();assert.equal(await f('useAppStore.getState().workPanelTabs.some(t=>t.id==="sideask")'),false);
 assert.deepEqual(errors,[]);
 }finally{await browser?.close();if(server)await new Promise(r=>server.close(r));rmSync(temp,{recursive:true,force:true});}
});
