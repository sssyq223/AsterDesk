import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
function load(file, imports = {}) {
 const js = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const module={exports:{}}; new Function('require','module','exports',js)(name=>imports[name]??{},module,module.exports);return module.exports;
}
const {BrowserCdp}=load('../electron/main/browser-cdp.ts');
function guest(id){const wc=new EventEmitter();let attached=false;const dbg=new EventEmitter();dbg.isAttached=()=>attached;dbg.attach=()=>{attached=true;};dbg.detach=()=>{attached=false;dbg.emit('detach');};dbg.sendCommand=async()=>({});Object.assign(wc,{id,debugger:dbg,isDestroyed:()=>false,getURL:()=>`https://test/${id}`,getTitle:()=>String(id),isLoading:()=>false,navigationHistory:{canGoBack:()=>false,canGoForward:()=>false}});return wc;}
test('AI connection follows actual guest and clears on transfer, external detach and destruction',async()=>{
 const events=[],cdp=new BrowserCdp((wc,on)=>events.push([wc.id,on]));const a=guest(1),b=guest(2);
 await cdp.attach(a);await cdp.attach(a);assert.deepEqual(events,[[1,true]]);
 await cdp.attach(b);assert.equal(a.debugger.isAttached(),false);assert.equal(a.debugger.listenerCount('message'),0);assert.deepEqual(events,[[1,true],[1,false],[2,true]]);
 b.debugger.detach();assert.deepEqual(events.at(-1),[2,false]);assert.equal(cdp.isAttached(b),false);
 await cdp.attach(a);a.emit('destroyed');assert.deepEqual(events.at(-1),[1,false]);
});
test('background connection updates report its own tab id, not the visible tab',()=>{
 const {BrowserPane}=load('../electron/main/browser-view.ts');const events=[];const pane=new BrowserPane(state=>events.push(state));const a=guest(1),b=guest(2);
 pane.entries.set('session:a:browser',{view:{webContents:a},favicon:''});pane.entries.set('session:b:browser',{view:{webContents:b},favicon:''});pane.activeKey='session:b:browser';
 pane.setAgentConnected(1,true);assert.equal(events[0].tabId,'session:a:browser');assert.equal(events[0].agentConnected,true);assert.equal(pane.getState().agentConnected,false);
 pane.setAgentConnected(1,false);assert.equal(events[1].tabId,'session:a:browser');assert.equal(events[1].agentConnected,false);
});
test('tab badge is connection-scoped and does not replace site icon or user-selected state',()=>{
 const source=readFileSync(new URL('../src/components/workpanel/WorkPanel.tsx',import.meta.url),'utf8');
 assert.match(source,/isBrowserTab && tab\.agentConnected === true/);assert.match(source,/agentConnected && "is-agent-connected"/);assert.match(source,/className="work-panel-tab-ai"/);assert.match(source,/selected && "active"/);assert.match(source,/<BrowserTabIcon favicon=\{favicon\}/);
});

test('failed connection initialization clears the badge',async()=>{const events=[],cdp=new BrowserCdp((wc,on)=>events.push(on)),a=guest(9);a.debugger.sendCommand=async()=>{throw Error('init failed');};await assert.rejects(cdp.attach(a),/init failed/);assert.deepEqual(events,[true,false]);assert.equal(cdp.isAttached(a),false);});
