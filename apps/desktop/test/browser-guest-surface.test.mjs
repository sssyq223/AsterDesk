import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {IPC}=await import('@asterdesk/shared');
const {BrowserActivity}=await import('../electron/main/browser-activity.ts');
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');

function load(source,mocks){
 const exports={};
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 new Function('require','exports',code)(id=>mocks[id]??{},exports);
 return exports;
}

const {BrowserHost,BROWSER_PLUGIN_ID,BROWSER_VIEW_ID}=load(read('../electron/main/browser-host.ts'),{
 './browser-cdp':{BrowserCdp:class{}},
  './browser-plugin-id':await import('../electron/main/browser-plugin-id.ts'),
  './browser-element-pick-session':load(read('../electron/main/browser-element-pick-session.ts'),{}),

 './browser-tab-plan':{planNavigateTab:()=>({tab:undefined})},
 './browser-activity':{BrowserActivity},
  'node:async_hooks':await import('node:async_hooks'),
  './browser-tab-directory':await import('../electron/main/browser-tab-directory.ts'),
  './browser-downloads':await import('../electron/main/browser-downloads.ts'),
});

const browserSurface=(over={})=>({pluginId:BROWSER_PLUGIN_ID,viewId:BROWSER_VIEW_ID,visible:true,bounds:{x:0,y:0,width:1200,height:800},...over});

// A live guest needs both a visible surface and a rect that surface measured.
// Recording bounds is what would put the page on screen, so it is the assertion
// target: `setVisible(true)` alone cannot paint anything without them.
function fixture(onState=()=>{}){
 const calls=[];
 const pane={
  adoptPending:()=>false,
  setTabId:()=>{},
  suspendFileRoots:()=>false,
  hasPage:()=>false,hasPendingNavigation:()=>false,
  getState:()=>({url:'http://127.0.0.1:8000/',title:'SillyTavern',isLoading:false,canGoBack:false,canGoForward:false}),
  setVisible:v=>calls.push(['visible',v]),
  setBounds:b=>calls.push(['bounds',b]),
  disposeTab:()=>{},
  navigateAndWait:async()=>null,
  setViewportSize:()=>{},
 };
 const host=new BrowserHost({pane,getFileRoots:async()=>[],onState});
 return {host,calls};
}

const shown=(calls)=>calls.filter(([kind,value])=>kind==='visible'&&value===true).length;

test('returning chrome remeasures a retained page even when its viewport never resized',async()=>{
 const listeners=new Map(),nodes=new Map();
 let rect={x:0,y:36,width:700,height:420};
 const {host,calls}=fixture(state=>listeners.get('browser:state')?.(state));
 const element=id=>{
  if(!nodes.has(id))nodes.set(id,{
   value:'',style:{},dataset:{},classList:{toggle(){}},
   setAttribute(){},removeAttribute(){},replaceChildren(){},append(){},
   addEventListener(){},focus(){},select(){},getBoundingClientRect:()=>rect,
  });
  return nodes.get(id);
 };
 host.setChromeSession('A','tab-A');
 host.setChromeSurface(browserSurface());
 const bridge={on:(event,fn)=>listeners.set(event,fn),invoke:async(method,input)=>{
  if(method==='browser.getState')return host.getState();
  if(method==='browser.getHistory')return [];
  if(method==='browser.setBounds')return host.setGuestHole(BROWSER_PLUGIN_ID,input);
  if(method==='browser.setVisible')host.setGuestVisible(BROWSER_PLUGIN_ID,input.visible);
 }};
 const document={getElementById:element,createElement:element,createTextNode:()=>({}),
  documentElement:{dataset:{}},hasFocus:()=>false};
 const script=read('../resources/plugins/pi.browser/views/browser.html').match(/<script>([\s\S]*?)<\/script>/)[1];
 vm.runInNewContext(script,{window:{pluginBridge:bridge,matchMedia:()=>({matches:false}),addEventListener(){}},
  document,URL,location:{search:''},navigator:{language:'en'},
  requestAnimationFrame:()=>1,cancelAnimationFrame(){},ResizeObserver:class{observe(){}},
  setTimeout:()=>1,clearTimeout(){}});
 await new Promise(resolve=>setImmediate(resolve));
 assert.ok(shown(calls)>0,'initial navigation reports the page viewport');
 host.setChromeSurface(null);
 calls.length=0;
 host.setChromeSession('A','tab-A');
 assert.equal(shown(calls),0,'rebinding alone cannot reuse a dropped viewport');
 // No ResizeObserver event: the retained toolbar has exactly the same size.
 host.setChromeSurface(browserSurface());
 assert.ok(shown(calls)>0,'returning to A must request a fresh measurement without navigation');
 assert.equal(element('url').value,'http://127.0.0.1:8000/');
 assert.equal(element('empty').hidden,true);
 // A different body must still hide the page; only returning browser chrome refreshes it.
 calls.length=0;
 host.setChromeSurface({ ...browserSurface(),pluginId:'other.plugin',viewId:'other' });
 assert.equal(shown(calls),0);
 assert.deepEqual(calls.at(-1),['visible',false]);
 rect={x:0,y:36,width:500,height:300};
 host.setChromeSurface(browserSurface());
 assert.ok(calls.some(([kind,bounds])=>kind==='bounds'&&bounds.width===500&&bounds.height===300));
});

test('a returning browser tab waits for its own rect instead of reusing the previous one',()=>{
 const {host,calls}=fixture();
 host.setChromeSession('A','tab-A');
 host.setChromeSurface(browserSurface({bounds:{x:0,y:0,width:1200,height:800}}));
 host.setGuestHole(BROWSER_PLUGIN_ID,{x:80,y:120,width:700,height:420});
 assert.equal(shown(calls),1,'the page is on screen while its surface is');
 // The panel stops showing this plugin view: the subagent panel, another tab or
 // another session took the body over.
 host.setChromeSurface(null);
 assert.deepEqual(calls.at(-1),['visible',false]);
 calls.length=0;
 // The same tab comes back before its page has reported a new rect.
 host.setChromeSurface(browserSurface({bounds:{x:0,y:0,width:900,height:700}}));
 assert.equal(shown(calls),0,'a rect measured for the old surface must not place the page again');
 assert.equal(calls.some(([kind])=>kind==='bounds'),false);
});

test('a session keeps owning the chrome after its tab was disposed',()=>{
 const {host}=fixture();
 host.setChromeSession('A','tab-A');
 host.disposeTab('tab-A');
 assert.equal(host.hasChromeOwner(),true,'the surface is still claimed');
 assert.equal(host.ownsChromeSession('A','tab-A'),true,'its own hide can still take the surface down');
 assert.equal(host.ownsChromeSession('B','tab-B'),false,'another session never inherits it');
});

function ipcHarness(host){
 const handlers=new Map(),views=[];
 const {registerPluginUiIpc}=load(read('../electron/main/ipc/plugin-ui-ipc.ts'),{
  '@asterdesk/shared':{IPC},
  '../browser-host':{BROWSER_PLUGIN_ID,BROWSER_VIEW_ID},
 });
 registerPluginUiIpc({
  registrar:{handle(){},handleWithEvent:(key,fn)=>handlers.set(key,p=>fn({},p)),assertMainWindowSender(){}},
  browserHost:host,
  pluginViews:{setVisible:(...args)=>views.push(args),close:()=>{}},
 });
 return {handlers,views};
}

const hide=(handlers,sessionId,tabId)=>handlers.get(IPC.invoke.pluginViewSetVisible)({
 pluginId:BROWSER_PLUGIN_ID,viewId:BROWSER_VIEW_ID,sessionId,tabId,visible:false,
});

test('a hide that arrives before any owner is recorded still takes the surface down',async()=>{
 const {host}=fixture();
 const {handlers,views}=ipcHarness(host);
 await hide(handlers,'A','tab-A');
 assert.deepEqual(views,[[BROWSER_PLUGIN_ID,BROWSER_VIEW_ID,false]],'nothing owned the chrome, so the surface must come down');
});

test('a stale session cannot take down the surface another session owns',async()=>{
 const {host}=fixture();
 const {handlers,views}=ipcHarness(host);
 host.setChromeSession('B','tab-B');
 await hide(handlers,'A','tab-A');
 assert.deepEqual(views,[],'A must not blank the surface B is showing');
 await hide(handlers,'B','tab-B');
 assert.deepEqual(views,[[BROWSER_PLUGIN_ID,BROWSER_VIEW_ID,false]],'B can still take its own surface down');
});

test('a page cannot stay painted after the panel stops showing its surface',()=>{
 const {host,calls}=fixture();
 host.setChromeSession('A','tab-A');
 host.setChromeSurface(browserSurface());
 host.setGuestHole(BROWSER_PLUGIN_ID,{x:80,y:120,width:700,height:420});
 assert.equal(shown(calls),1);
 host.setChromeSurface(null);
 calls.length=0;
 // The plugin view is never destroyed, so it keeps reporting itself visible.
 host.setGuestVisible(BROWSER_PLUGIN_ID,true);
 host.setGuestVisible(BROWSER_PLUGIN_ID,true);
 assert.equal(shown(calls),0,'a view that outlived its surface cannot revive the page over the next panel content');
});
