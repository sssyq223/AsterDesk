import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
function load(file, imports = {}) {
 const js = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const module={exports:{}}; new Function('require','module','exports',js)(name=>imports[name]??{},module,module.exports);return module.exports;
}
const automation=load('../electron/main/browser-automation.ts');
const accent=load('../electron/main/agent-accent.ts', {'../../src/lib/appearance-colors.ts':load('../src/lib/appearance-colors.ts')});
const cursor=load('../electron/main/agent-cursor.ts', {'../../../../plugins/computer-use/cursor-style.json':{default:JSON.parse(readFileSync(new URL('../../../plugins/computer-use/cursor-style.json',import.meta.url),'utf8'))}});
const {BrowserCdp}=load('../electron/main/browser-cdp.ts', {'./browser-automation':automation,'./agent-accent':accent,'./agent-cursor':cursor});
function guest(id){const wc=new EventEmitter();let attached=false;const dbg=new EventEmitter();dbg.isAttached=()=>attached;dbg.attach=()=>{attached=true;};dbg.detach=()=>{attached=false;dbg.emit('detach');};dbg.sendCommand=async()=>({});Object.assign(wc,{id,debugger:dbg,isDestroyed:()=>false,getURL:()=>`https://test/${id}`,getTitle:()=>String(id),isLoading:()=>false,isCurrentlyAudible:()=>false,navigationHistory:{canGoBack:()=>false,canGoForward:()=>false}});return wc;}
test('AI activity clears while the reusable debugger remains attached',async()=>{
 const events=[],cdp=new BrowserCdp((wc,on)=>events.push([wc.id,on]));const a=guest(1),b=guest(2);
 await cdp.attach(a);await cdp.attach(a);assert.deepEqual(events,[],'an idle connection is not agent activity');
 cdp.setAgentActive(a,true);cdp.setAgentActive(a,true);assert.deepEqual(events,[[1,true]]);
 cdp.setAgentActive(a,false);assert.equal(cdp.isAttached(a),true);assert.deepEqual(events.at(-1),[1,false]);
 await cdp.attach(b);cdp.setAgentActive(b,true);assert.equal(a.debugger.isAttached(),false);assert.equal(a.debugger.listenerCount('message'),0);
 b.debugger.detach();assert.deepEqual(events.at(-1),[2,false]);assert.equal(cdp.isAttached(b),false);
 await cdp.attach(a);cdp.setAgentActive(a,true);a.emit('destroyed');assert.deepEqual(events.at(-1),[1,false]);
});
test('background connection updates report its own tab id, not the visible tab',()=>{
 const {BrowserPane}=load('../electron/main/browser-view.ts');const events=[];const pane=new BrowserPane(state=>events.push(state));const a=guest(1),b=guest(2);
 pane.entries.set('session:a:browser',{view:{webContents:a},favicon:''});pane.entries.set('session:b:browser',{view:{webContents:b},favicon:''});pane.activeKey='session:b:browser';
 pane.setAgentConnected(1,true);assert.equal(events[0].tabId,'session:a:browser');assert.equal(events[0].agentConnected,true);assert.equal(pane.getState().agentConnected,false);
 pane.setAgentConnected(1,false);assert.equal(events[1].tabId,'session:a:browser');assert.equal(events[1].agentConnected,false);
});
test('tab activity badge does not replace site icon or user-selected state',()=>{
 const source=readFileSync(new URL('../src/components/workpanel/WorkPanel.tsx',import.meta.url),'utf8');
 assert.match(source,/isBrowserTab && tab\.agentConnected === true/);assert.match(source,/agentConnected && "is-agent-connected"/);assert.match(source,/className="work-panel-tab-ai"/);assert.match(source,/selected && "active"/);assert.match(source,/<BrowserTabIcon favicon=\{favicon\}/);
});

test('failed connection initialization clears active presence',async()=>{const events=[],cdp=new BrowserCdp((wc,on)=>events.push(on)),a=guest(9);cdp.setAgentActive(a,true);a.debugger.sendCommand=async()=>{throw Error('init failed');};await assert.rejects(cdp.attach(a),/init failed/);assert.deepEqual(events,[true,false]);assert.equal(cdp.isAttached(a),false);});

test('destroyed guest cleanup does not access its invalid native debugger getter', async () => {
 const wc=guest(20),debuggerSession=wc.debugger,cdp=new BrowserCdp();
 await cdp.attach(wc);
 wc.isDestroyed=()=>true;
 Object.defineProperty(wc,'debugger',{get(){throw Error('Object has been destroyed');}});
 assert.doesNotThrow(()=>wc.emit('destroyed'));
 assert.equal(debuggerSession.listenerCount('message'),0);
 assert.equal(wc.listenerCount('did-navigate'),0);
 assert.doesNotThrow(()=>cdp.detach());
});

test('DOM raw input requires the matching focused host webview and rechecks after awaiting', async () => {
 for(const hostFocused of [false,true]) {
  const wc=guest(21),cdp=new BrowserCdp(),sent=[];
  wc.isFocused=()=>true;
  wc.debugger.sendCommand=async method=>{sent.push(method);return {};};
  wc.hostWebContents={isDestroyed:()=>false,executeJavaScript:async()=>hostFocused?'focused':'background'};
  if(hostFocused)await cdp.send(wc,'Input.insertText',{text:'guest'});
  else await assert.rejects(cdp.send(wc,'Input.insertText',{text:'guest'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
  assert.equal(sent.includes('Input.insertText'),hostFocused);
 }
 const wc=guest(22),cdp=new BrowserCdp(),sent=[];
 let focused=true;
 wc.isFocused=()=>focused;
 wc.debugger.sendCommand=async method=>{sent.push(method);return {};};
 wc.hostWebContents={isDestroyed:()=>false,executeJavaScript:async()=>{focused=false;return 'focused';}};
 await assert.rejects(cdp.send(wc,'Input.insertText',{text:'stale'}),{code:'BROWSER_INPUT_FOCUS_FAILED'});
 assert.equal(sent.includes('Input.insertText'),false);
});
