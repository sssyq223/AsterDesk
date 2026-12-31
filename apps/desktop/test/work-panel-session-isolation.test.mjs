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
const {BrowserActivity}=await import('../electron/main/browser-activity.ts');
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
function fixture(){
 let state={activeSessionId:'A',workPanelOpen:false,workPanelTabs:[],activeWorkPanelTabId:null,workPanelContexts:{},workPanelFileRequest:null,subagentPanel:null};
 const slice=createWorkPanelSlice({get:()=>state,set:u=>{state={...state,...(typeof u==='function'?u(state):u)};},isSessionSelectionPending:()=>false});Object.assign(state,slice);
 return {get:()=>state,slice,switchTo:id=>{state={...state,...switchWorkPanelSession(state,id),activeSessionId:id};}};
}
test('plugin reveals stay in the foreground desktop session outside navigation', async () => {
  const { createSessionRuntime } = await import('../src/stores/runtime/session-runtime.ts');
  const target = { pluginId: 'acme.tools', viewId: 'editor' };
  const event = { ...target, sessionId: 'A', location: 'item:7' };
  const local = { id: 'A', source: 'desktop', projectPath: 'D:/demo' };
  let state = {
    activeSessionId: 'A', sessions: [local], pluginViews: [target],
    workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null,
    workPanelContexts: {}, workPanelFileRequest: null, subagentPanel: null,
  };
  const access = {
    get: () => state,
    set: update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; },
  };
  const runtime = createSessionRuntime(access);
  const slice = createWorkPanelSlice({ ...access, isSessionSelectionPending: runtime.isSessionSelectionPending });
  Object.assign(state, slice);
  const pending = runtime.beginSessionSelection('B', runtime.beginNavigationIntent());
  slice.revealPluginView(event);
  assert.equal(state.workPanelOpen, false);
  assert.deepEqual(state.workPanelContexts, {});
  runtime.clearSessionSelection(pending);
  for (const source of ['remote', 'pi-native']) {
    access.set({ sessions: [{ ...local, source }] });
    slice.revealPluginView(event);
    assert.equal(state.workPanelOpen, false);
    assert.deepEqual(state.workPanelContexts, {});
  }
  access.set({ sessions: [local] });
  slice.revealPluginView(event);
  assert.equal(state.workPanelOpen, true);
  assert.equal(state.workPanelTabs.length, 1);
  assert.equal(state.workPanelTabs[0].location, event.location);
  assert.equal(state.activeWorkPanelTabId, state.workPanelTabs[0].id);
});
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
 const browserHost={hasChromeOwner:()=>owner.sessionId!==null||owner.tabId!==null,ownsChromeSession:(s,t)=>s===owner.sessionId&&t===owner.tabId,isChromeTab:t=>t===owner.tabId,disposeTab:t=>calls.push(['dispose',t]),setChromeSession:(s,t)=>{owner={sessionId:s,tabId:t};}};
 const {registerPluginUiIpc}=load(read('../electron/main/ipc/plugin-ui-ipc.ts'),{'@asterdesk/shared':{IPC},'../plugin-view-scope':await import('../electron/main/plugin-view-scope.ts'),'../browser-host':{BROWSER_PLUGIN_ID:'pi.browser',BROWSER_VIEW_ID:'browser'}});
 const loaded={permissions:new Set(['ui.view']),manifest:{contributes:{views:[{id:'browser'},{id:'panel'}]}}};
 registerPluginUiIpc({registrar:{handle(){},handleWithEvent:(key,fn)=>handlers.set(key,p=>fn({},p)),assertMainWindowSender(){}},
  plugins:{getLoaded:()=>loaded},pluginActiveInProject:()=>true,currentWorkspacePath:()=>null,browserHost,pluginViews:{setVisible:(...a)=>calls.push(['visible',...a]),close:(...a)=>calls.push(['close',...a])}});
 await handlers.get(IPC.invoke.pluginViewSetVisible)({pluginId:'pi.browser',viewId:'browser',sessionId:'A',tabId:'tab-A',visible:false});
 await handlers.get(IPC.invoke.pluginViewClose)({pluginId:'pi.browser',viewId:'browser',tabId:'tab-A'});
 assert.deepEqual(calls,[['dispose','tab-A']]);
 await handlers.get(IPC.invoke.pluginViewSetVisible)({pluginId:'pi.browser',viewId:'browser',sessionId:'B',tabId:'tab-B',visible:false});
 assert.equal(calls.at(-1)[0],'visible');
 await handlers.get(IPC.invoke.pluginViewSetVisible)({pluginId:'pi.browser',viewId:'browser',sessionId:'B',tabId:'tab-B',visible:true});
 assert.deepEqual(calls.at(-1),['visible','pi.browser','browser',true,{sessionId:'B',tabId:'tab-B'}]);
 await handlers.get(IPC.invoke.pluginViewSetVisible)({pluginId:'fixture',viewId:'panel',tabId:'home-tab',visible:true});
 assert.deepEqual(calls.at(-1),['visible','fixture','panel',true,{sessionId:null,tabId:'home-tab'}]);
});
function shellEffect(marker, hook) {
 const source=read('../src/features/app/useAppShellRuntime.tsx');
 const tree=ts.createSourceFile('shell.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 let effect;
 function visit(n){if(ts.isCallExpression(n)&&n.expression.getText(tree)===hook&&n.arguments[0]?.getText(tree).includes(marker))effect=n.arguments[0];ts.forEachChild(n,visit);}
 visit(tree);assert.ok(effect,marker);
 const js=ts.transpileModule('const run='+effect.getText(tree)+';', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 return deps=>new Function(...Object.keys(deps),js+';return run;')(...Object.values(deps))();
}
for (const destinationOpen of [true, false]) test('session switch fences stale completion and adopts destination allocation before paint: '+destinationOpen,async()=>{
 const run=shellEffect('workPanelPresentationOwnerRef.current === activeSessionId','useLayoutEffect');
 const refs={workPanelPresentationOwnerRef:{current:'A'},workPanelReservationRequest:{current:1},workPanelExitGeneration:{current:1},workPanelExitClosing:{current:true},instantPanelIntentRef:{current:undefined}};
 let displayed=!destinationOpen,exiting=true,instant=false;
 const deps={...refs,activeSessionId:'B',ready:true,page:'chat',workPanelOpen:destinationOpen,subagentPanelOpen:false,setPresentedWorkPanelOpen:x=>displayed=x,setWorkPanelExiting:x=>exiting=x,setInstantSessionLayout:x=>instant=x,setInstantSessionWidths:()=>{},setWorkPanelMaximized:()=>{}};
 let release;const reservation=new Promise(r=>release=r);let stale=false;
 const pending=commitWorkPanelPresentation({reservation,isCurrent:()=>refs.workPanelReservationRequest.current===1,commit:()=>stale=true});
 run(deps);assert.equal(displayed,destinationOpen);assert.equal(exiting,false);assert.equal(instant,true);assert.deepEqual(refs.instantPanelIntentRef.current,{owner:'B',open:destinationOpen});
 assert.equal(refs.workPanelExitGeneration.current,2);assert.equal(refs.workPanelExitClosing.current,false);
 release();await pending;assert.equal(stale,false);
 // Re-rendering the same owner must not restart the switch or cancel a manual toggle.
 run({...deps,workPanelOpen:!destinationOpen});assert.equal(displayed,destinationOpen);assert.equal(refs.workPanelExitGeneration.current,2);
});
for(const open of [true,false]) test('session layout does not wait for reservation, manual toggle restores motion: '+open,async()=>{
 const run=shellEffect('const shouldPresent =','useEffect');
 let requests=0,animations=0,commits=0,instant=true;
 const deps={ready:true,page:'chat',activeSessionId:'B',workPanelOpen:open,subagentPanelOpen:false,workPanelReservationRequest:{current:1},instantPanelIntentRef:{current:{owner:'B',open}},api:{setWorkPanelReservation:()=>{requests++;return new Promise(()=>{});}},setInstantSessionLayout:x=>instant=x,workPanelExitGeneration:{current:1},workPanelExitClosing:{current:false},presentedWorkPanelRef:{current:open},workPanelExitingRef:{current:false},setWorkPanelExiting:x=>{if(x)animations++;},beginWorkPanelExit:()=>animations++,commitWorkPanelPresentation:()=>commits++,setPresentedWorkPanelOpen:()=>{}};
 run(deps);assert.equal(requests,1);assert.equal(instant,true);assert.equal(commits,0);assert.equal(animations,0);
 run({...deps,workPanelOpen:!open});assert.equal(instant,false);assert.equal(deps.instantPanelIntentRef.current,undefined);
 if(open)assert.equal(animations,1);else assert.equal(commits,1);
});
test('session layout disables dock motion without changing manual animation rules',()=>{
 const css=read('../src/styles/work-panel.css'),shell=read('../src/features/app/AppShell.tsx');
 assert.match(shell,/instantSessionLayout && "session-layout-instant"/);
 assert.match(css,/session-width-instant[\s\S]*?--chat-width-transition: 0s/);
 assert.match(css,/session-layout-instant \.work-panel[\s\S]*?animation: none !important;/);
 assert.match(css,/animation: work-panel-in/);assert.match(css,/animation: work-panel-out/);
});

test('an obsolete session restore cannot navigate the newly selected page',async()=>{
 const {BrowserHost}=load(read('../electron/main/browser-host.ts'),{'./browser-cdp':{BrowserCdp:class{}},
  './browser-plugin-id':await import('../electron/main/browser-plugin-id.ts'),
  './browser-element-pick-session':load(read('../electron/main/browser-element-pick-session.ts'),{}),
  './browser-tab-plan':{},'./browser-activity':{BrowserActivity},
  'node:async_hooks':await import('node:async_hooks'),
  './browser-tab-directory':await import('../electron/main/browser-tab-directory.ts'),
  './browser-downloads':await import('../electron/main/browser-downloads.ts'),'./browser-file-target':{resolveLocalFile:()=>null}});
 const calls=[],pages=new Set(['tab-B']);let active,release;
 const waiting=new Promise(r=>release=r);
 const pane={adoptPending:()=>false,suspendFileRoots:()=>false,setTabId:id=>{active=id;},hasPage:()=>pages.has(active),hasPendingNavigation:()=>false,updateFileRoots:()=>{},getState:()=>null,setVisible:()=>{},disposeTab:id=>pages.delete(id),navigateAndWait:async(url,root,timeout,tabId)=>{calls.push({url,tabId});pages.add(tabId??active);}};
 const host=new BrowserHost({pane,getFileRoots:async sessionId=>sessionId==='A'?waiting:[],onState:()=>{}});
 host.rememberLocation('A','https://a.test','tab-A');host.setChromeSession('A','tab-A');
 host.rememberLocation('B','https://b.test','tab-B');host.setChromeSession('B','tab-B');
 release([]);await new Promise(r=>setTimeout(r,0));assert.deepEqual(calls,[],'A restore must not load into B; B live page must not reload');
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
 const tool={id:'review',kind:'review'};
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

test('width suppression ends after paint and cancels frames on another switch',()=>{
 const run=shellEffect('if (!instantSessionWidths) return','useEffect');
 const frames=new Map();let next=0,widths=true;
 const cleanup=run({instantSessionWidths:true,setInstantSessionWidths:x=>widths=x,window:{requestAnimationFrame:fn=>{frames.set(++next,fn);return next;},cancelAnimationFrame:id=>frames.delete(id)}});
 frames.get(1)();assert.equal(widths,true);frames.get(2)();assert.equal(widths,false);cleanup();assert.equal(frames.size,0);
});
