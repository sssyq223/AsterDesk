import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createWorkPanelSlice,switchWorkPanelSession}=await import('../src/stores/slices/work-panel-slice.ts');
const {browserPluginTab,switchWorkPanelContextState}=await import('../src/lib/work-panel-tabs.ts');
const {api}=await import('../src/lib/api.ts');
const {IPC}=await import('@asterdesk/shared');
const {commitWorkPanelPresentation}=await import('../src/lib/work-panel-presentation.ts');
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
function fixture(){
 let state={activeSessionId:'A',workPanelOpen:false,workPanelTabs:[],activeWorkPanelTabId:null,workPanelContexts:{},workPanelFileRequest:null,subagentPanel:null};
 const slice=createWorkPanelSlice({get:()=>state,set:u=>{state={...state,...(typeof u==='function'?u(state):u)};},isSessionSelectionPending:()=>false});Object.assign(state,slice);
 return {get:()=>state,slice,switchTo:id=>{state={...state,...switchWorkPanelSession(state,id),activeSessionId:id};}};
}
test('same URL in two sessions has independent native IDs and open states',()=>{
 const f=fixture();f.slice.openWorkPanelTab(browserPluginTab('https://example.com'));const a=f.get().activeWorkPanelTabId;
 f.switchTo('B');assert.equal(f.get().workPanelOpen,false);assert.deepEqual(f.get().workPanelTabs,[]);
 f.slice.openWorkPanelTab(browserPluginTab('https://example.com'));const b=f.get().activeWorkPanelTabId;assert.notEqual(a,b);
 f.slice.collapseWorkPanel();f.switchTo('A');assert.equal(f.get().workPanelOpen,true);assert.equal(f.get().activeWorkPanelTabId,a);
 f.switchTo('B');assert.equal(f.get().workPanelOpen,false);assert.equal(f.get().activeWorkPanelTabId,b);
});
test('late metadata updates never reopen or activate any session panel',()=>{
 const f=fixture();f.slice.openWorkPanelTab(browserPluginTab('https://example.com'));const a=f.get().activeWorkPanelTabId;
 f.slice.collapseWorkPanel();f.switchTo('B');f.slice.openWorkPanelTab(browserPluginTab('https://b.test'));const b=f.get().activeWorkPanelTabId;
 f.slice.updateWorkPanelBrowserState({tabId:a,url:'https://example.com/next',title:'A loaded',favicon:'https://a/icon'});
 assert.equal(f.get().activeWorkPanelTabId,b);assert.equal(f.get().workPanelContexts.A.open,false);assert.equal(f.get().workPanelContexts.A.tabs[0].title,'A loaded');
 f.switchTo('A');assert.equal(f.get().workPanelOpen,false);
 f.slice.updateWorkPanelBrowserState({tabId:a,url:'https://example.com/next',title:'updated'});
 assert.equal(f.get().workPanelOpen,false);
});
test('collapse keeps pages; explicit tab close disposes only that session guest',()=>{
 const closed=[];api.pluginViewClose=async(...args)=>{closed.push(args);};
 const f=fixture();f.slice.openWorkPanelTab(browserPluginTab('https://same.test'));const a=f.get().activeWorkPanelTabId;
 f.switchTo('B');f.slice.openWorkPanelTab(browserPluginTab('https://same.test'));const b=f.get().activeWorkPanelTabId;
 f.slice.collapseWorkPanel();assert.deepEqual(closed,[]);f.slice.closeWorkPanelTab(b);
 assert.deepEqual(closed,[['pi.browser','browser',b]]);f.switchTo('A');assert.equal(f.get().workPanelOpen,true);assert.equal(f.get().workPanelTabs[0].id,a);
});
function load(source,mocks){const exports={};const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;new Function('require','exports',code)(id=>mocks[id]??{},exports);return exports;}
test('native IPC ignores stale hides and closes without closing the current chrome',async()=>{
 const handlers=new Map(),calls=[];let owner={sessionId:'B',tabId:'tab-B'};
 const browserHost={ownsChromeSession:(s,t)=>s===owner.sessionId&&t===owner.tabId,isChromeTab:t=>t===owner.tabId,disposeTab:t=>calls.push(['dispose',t]),setChromeSession:(s,t)=>{owner={sessionId:s,tabId:t};}};
 const {registerPluginUiIpc}=load(read('../electron/main/ipc/plugin-ui-ipc.ts'),{'@asterdesk/shared':{IPC},'../browser-host':{BROWSER_PLUGIN_ID:'pi.browser',BROWSER_VIEW_ID:'browser'}});
 registerPluginUiIpc({registrar:{handle:(key,fn)=>handlers.set(key,fn)},browserHost,pluginViews:{setVisible:(...a)=>calls.push(['visible',...a]),close:(...a)=>calls.push(['close',...a])}});
 await handlers.get(IPC.invoke.pluginViewSetVisible)({pluginId:'pi.browser',viewId:'browser',sessionId:'A',tabId:'tab-A',visible:false});
 await handlers.get(IPC.invoke.pluginViewClose)({pluginId:'pi.browser',viewId:'browser',tabId:'tab-A'});
 assert.deepEqual(calls,[['dispose','tab-A']]);
 await handlers.get(IPC.invoke.pluginViewSetVisible)({pluginId:'pi.browser',viewId:'browser',sessionId:'B',tabId:'tab-B',visible:false});
 assert.equal(calls.at(-1)[0],'visible');
});
for (const destinationOpen of [true, false]) test('session switch fences stale completion and preserves dock exit: '+destinationOpen,async()=>{
 const source=read('../src/features/app/useAppShellRuntime.tsx'),tree=ts.createSourceFile('shell.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 let reset;
 function visit(n){if(ts.isCallExpression(n)&&n.expression.getText(tree)==='useLayoutEffect'&&n.arguments[0]?.getText(tree).includes('workPanelPresentationOwnerRef.current === activeSessionId'))reset=n.arguments[0];ts.forEachChild(n,visit);}visit(tree);assert.ok(reset,'session-owned transition reset required');
 const refs={workPanelPresentationOwnerRef:{current:'A'},workPanelReservationRequest:{current:1},workPanelExitGeneration:{current:1},workPanelExitClosing:{current:true},workPanelExitingRef:{current:true},presentedWorkPanelRef:{current:true}};
 let displayed=true,exiting=true;const deps={...refs,activeSessionId:'B',ready:true,page:'chat',workPanelOpen:destinationOpen,subagentPanelOpen:false,setPresentedWorkPanelOpen:x=>displayed=x,setWorkPanelExiting:x=>exiting=x,setWorkPanelMaximized:()=>{}};
 let release;const old=commitWorkPanelPresentation({reservation:new Promise(r=>release=r),isCurrent:()=>refs.workPanelReservationRequest.current===1,commit:()=>{displayed=false;}});
 const compiled=ts.transpileModule(`const reset=${reset.getText(tree)};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 new Function(...Object.keys(deps),compiled+'return reset;')(...Object.values(deps))();release();assert.equal(await old,false);
 assert.equal(displayed,true);assert.equal(exiting,!destinationOpen);assert.equal(refs.workPanelPresentationOwnerRef.current,'B');
});

test('an obsolete session restore cannot navigate the newly selected page',async()=>{
 const {BrowserHost}=load(read('../electron/main/browser-host.ts'),{'./browser-cdp':{BrowserCdp:class{}},'./browser-tab-plan':{}});
 const calls=[],pages=new Set(['tab-B']);let active,release;
 const waiting=new Promise(r=>release=r);
 const pane={adoptPending:()=>false,setTabId:id=>{active=id;},hasPage:()=>pages.has(active),getState:()=>null,setVisible:()=>{},disposeTab:id=>pages.delete(id),navigateAndWait:async(url,root,timeout,tabId)=>{calls.push({url,tabId});pages.add(tabId??active);}};
 const host=new BrowserHost({pane,getFileRoot:async sessionId=>sessionId==='A'?waiting:'root',onState:()=>{}});
 host.rememberLocation('A','https://a.test','tab-A');host.setChromeSession('A','tab-A');
 host.rememberLocation('B','https://b.test','tab-B');host.setChromeSession('B','tab-B');
 release('root');await new Promise(r=>setTimeout(r,0));assert.deepEqual(calls,[],'A restore must not load into B; B live page must not reload');
 host.disposeTab('tab-B');host.rememberLocation('B','https://b.test','tab-B');host.setChromeSession('B','tab-B');
 await new Promise(r=>setTimeout(r,0));assert.deepEqual(calls,[{url:'https://b.test',tabId:'tab-B'}],'explicitly closed page can be opened again');
});

test('unmount hides the session view without disposing its tab or reopening on URL metadata',async()=>{
 const effects=[],refs=[],calls=[];
 const react={useState:v=>[v,()=>{}],useRef:v=>{const ref={current:v};refs.push(ref);return ref;},useEffect:(fn,deps)=>effects.push({fn,deps})};
 const {PluginViewTab}=load(read('../src/components/workpanel/PluginViewTab.tsx'),{
  react,'react/jsx-runtime':{jsx:()=>({}),jsxs:()=>({})},'react-i18next':{useTranslation:()=>({t:x=>x})},
  '../../lib/api':{api:{pluginViewOpen:async(...args)=>calls.push(['open',...args]),onPluginChanged:()=>()=>{},pluginViewClose:async(...args)=>calls.push(['close',...args]),pluginViewSetVisible:async(...args)=>calls.push(['visible',...args])}},
 });
 PluginViewTab({pluginId:'pi.browser',viewId:'browser',title:'page',sessionId:'A',tabId:'tab-A',location:'https://a.test'});
 refs[0].current={};
 const closeOpen=effects[0].fn(),closeVisibility=effects[1].fn();
 await Promise.resolve();closeOpen();closeVisibility();
 assert.equal(calls.some(call=>call[0]==='close'),false);
 assert.deepEqual(calls.at(-1),['visible','pi.browser','browser',false,'A','tab-A']);
 assert.equal(effects[0].deps.includes('https://a.test'),false,'URL metadata is not an open/close lifecycle dependency');
});


test('legacy retained browser IDs are migrated per owner without losing selection or other tools',()=>{
 const browser=browserPluginTab('http://127.0.0.1:5173/');
 const tool={id:'git',kind:'git'};
 const context={open:true,tabs:[tool,browser],activeTabId:browser.id,fileRequest:null};
 const contexts={A:context,B:{...context}};
 const a=switchWorkPanelContextState(contexts,undefined,context,'A').visible;
 const b=switchWorkPanelContextState(contexts,undefined,context,'B').visible;
 assert.notEqual(a.tabs[1].id,b.tabs[1].id);
 assert.equal(a.activeTabId,a.tabs[1].id);assert.equal(b.activeTabId,b.tabs[1].id);
 assert.equal(a.tabs[1].location,browser.location);assert.deepEqual(a.tabs[0],tool);
 const again=switchWorkPanelContextState({A:a},undefined,context,'A').visible;
 assert.deepEqual(again,a,'restoring an already scoped ID is idempotent');
});
