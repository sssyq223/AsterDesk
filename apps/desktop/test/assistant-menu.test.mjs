import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source=readFileSync(new URL('../src/components/AssistantMenu.tsx',import.meta.url),'utf8');
function harness() {
  const slots=[];let cursor=0;let calls=0;let resolve,reject;
  const pending=new Promise((ok,fail)=>{resolve=ok;reject=fail;});
  const jsx=(type,props)=>({type,props});
  const modules={
    react:{useState:value=>{const i=cursor++;if(!(i in slots))slots[i]=value;return [slots[i],next=>{slots[i]=typeof next==='function'?next(slots[i]):next;}];},useRef:value=>{const i=cursor++;return slots[i]??(slots[i]={current:value});},useCallback:f=>f,useEffect:()=>{}},
    'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'fragment'},
    'lucide-react':{Ellipsis:'ellipsis',Fingerprint:'fingerprint',ListTodo:'tasks-icon',UserRound:'role-icon',RotateCcw:'restart-icon'},
    '../lib/api':{api:{assistantOpen:()=>{calls++;return pending;}}},
    './settings/AnchoredMenu':{AnchoredMenu:'menu'},
    './AssistantPersonaDialog':{AssistantPersonaDialog:'persona'},
    './AssistantPanel':{AssistantPanel:'tasks'},
    './AssistantRestartDialog':{AssistantRestartDialog:'restart'},
    './UnifiedMemoryManager':{UnifiedMemoryManager:'memory'},
    './assistant-menu.css':{},
  };
  const {outputText}=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}});
  const module={exports:{}};new Function('require','exports','module',outputText)(id=>{assert(id in modules,id);return modules[id];},module.exports,module);
  const render=()=>{cursor=0;return module.exports.AssistantMenu().props.children;};
  const menu=()=>render()[0];
  return {render,menu,resolve,reject,get calls(){return calls;},open(){menu().props.trigger({current:null}).props.onClick();},select(index){return menu().props.children[index].props.onClick();}};
}

test('assistant entry uses a single sidebar menu with fingerprint and role icons',()=>{
 const sidebar=readFileSync(new URL('../src/components/Sidebar.tsx',import.meta.url),'utf8');
 const chat=readFileSync(new URL('../src/components/ChatSurface.tsx',import.meta.url),'utf8');
 const css=readFileSync(new URL('../src/components/assistant-menu.css',import.meta.url),'utf8');
 assert.match(sidebar,/<AssistantMenu operationBusy=\{assistantOpening\}/);assert.doesNotMatch(chat,/AssistantContactHeader/);
 assert.match(css,/\.assistant-menu-trigger\s*\{[^}]*opacity:\s*0/);
 assert.match(css,/:hover \.assistant-menu-trigger/);assert.match(css,/:focus-within \.assistant-menu-trigger/);
 assert.match(css,/aria-expanded="true"/);
 const h=harness();assert.equal(h.menu().props.open,false);h.open();assert.equal(h.menu().props.open,true);
 assert.equal(h.menu().props.children[0].props.children[0].type,'role-icon');
 assert.equal(h.menu().props.children[1].props.children[0].type,'fingerprint');
});

test('role and task selections close the menu and open only their panel',()=>{
 for(const [index,panel]of [[0,'persona'],[2,'tasks'],[3,'restart']]){const h=harness();h.open();h.select(index);assert.equal(h.menu().props.open,false);assert.equal(h.render().filter(Boolean).at(-1).type,panel);assert.equal(h.calls,0);}
});

test('memory resolves the dedicated assistant instead of a selected worker',async()=>{
 const h=harness();h.open();h.select(1);assert.equal(h.calls,1);assert.equal(h.menu().props.children[1].props.disabled,true);
 h.resolve({sessionId:'dedicated-assistant'});await new Promise(r=>setImmediate(r));
 const memory=h.render().filter(Boolean).at(-1);assert.equal(memory.type,'memory');assert.equal(memory.props.sessionId,'dedicated-assistant');assert.equal(h.menu().props.open,false);
});

test('dismissal ignores late memory lookup and failures stay visible without opening a panel',async()=>{
 const h=harness();h.open();h.select(1);h.menu().props.onClose();h.resolve({sessionId:'late'});await new Promise(r=>setImmediate(r));assert.equal(h.render().filter(Boolean).length,1);
 const failed=harness();failed.open();failed.select(1);failed.reject(new Error('lookup unavailable'));await new Promise(r=>setImmediate(r));
 assert.equal(failed.menu().props.open,true);assert.equal(failed.menu().props.children[4].props.role,'alert');assert.equal(failed.menu().props.children[4].props.children,'lookup unavailable');
});

test('assistant entry shares live session status and aligns its trailing status slot', async () => {
  const sidebar=readFileSync(new URL('../src/components/Sidebar.tsx',import.meta.url),'utf8');
  assert.match(sidebar,/snapshot\.primarySessionId/);
  assert.match(sidebar,/const sessionId = await openAssistantSession\(\)/);
  assert.match(sidebar,/setAssistantSessionId\(sessionId\)/);
  assert.match(sidebar,/unreadAssistantReports\(notifications, assistantSessionIds\)/);
  assert.match(sidebar,/className="assistant-report-unread"/);
  assert.match(sidebar,/api\.onAssistantTasksChanged/);
  assert.match(sidebar,/const assistantStatus = assistantSessionId \? sidebarSessionStatus/);
  assert.match(sidebar,/runningSessions\[assistantSessionId\]/);
  assert.match(sidebar,/sessionOutcomes\[assistantSessionId\]/);
  assert.match(sidebar,/pendingPermissions\[assistantSessionId\]/);
  assert.match(sidebar,/renderSessionStatus\(assistantStatus\)/);
  const css=readFileSync(new URL('../src/components/assistant-panel.css',import.meta.url),'utf8');
  assert.match(css,/\.assistant-entry-status > \.thread-item-status \{ position: static; transform: none; \}/);
  let source=readFileSync(new URL('../src/lib/sidebar-session-status.ts',import.meta.url),'utf8');
  source=source.replace(/export \{ latestSessionOutcomes \} from "@asterdesk\/shared";/,'');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext}}).outputText;
  const {sidebarSessionStatus:status}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
  assert.equal(status({running:true,selected:false,outcome:'completed'}),'running');
  assert.equal(status({running:false,selected:false,outcome:'completed'}),'completed');
  assert.equal(status({running:false,selected:false,outcome:'failed'}),'failed');
  assert.equal(status({running:true,selected:false,hasPendingPermission:true}),'permission');
});