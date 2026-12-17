import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import { canAcceptAssistantTask } from '@asterdesk/shared';
import { en } from '@asterdesk/i18n';
const source=readFileSync(new URL('../src/components/AssistantChatTasks.tsx',import.meta.url),'utf8');
function harness(){
 const slots=[];let cursor=0;let effects=[];const calls=[];let resolve;
 const pending=new Promise(ok=>resolve=ok);
 const store={activeSessionId:'assistant',messages:[],retainedTranscripts:{}};
 const view={snapshot:{sessions:[{sessionId:'assistant',projectPath:'D:/repo'}],proposals:[],tasks:[{id:'old',state:'needs_confirmation'}]},busy:false,error:'',mutate:async action=>{view.busy=true;try{view.snapshot=await action();return true}finally{view.busy=false}}};
 const react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],v=>slots[i]=v]},useRef(initial){const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i]},useEffect(fn,deps){const i=cursor++;if(!slots[i]||deps.some((d,j)=>d!==slots[i][j])){slots[i]=deps;effects.push(fn)}}};
 const jsx=(type,props)=>type && type===card.AssistantTaskCard ? type(props) : ({type,props});const exports={},card={};
 const require=name=>{
  if(name==='react')return react;
  if(name==='react-i18next')return {useTranslation:()=>({t:(key,values)=>key.split('.').reduce((catalog,part)=>catalog[part],en).replace(/{{(\w+)}}/g,(_,param)=>values[param])})};
  if(name==='@asterdesk/shared')return {canAcceptAssistantTask};
  if(name==='./AssistantTaskCard')return card;
  if(name==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};
  if(name==='react-dom')return {createPortal:children=>({type:'portal',props:{children}})};
  if(name.endsWith('/api'))return {api:{assistantCreate:args=>{calls.push(args);return pending},assistantControl:args=>{calls.push(args);return pending}}};
  if(name.endsWith('/assistant-work-links'))return {assistantWorkLink:m=>m?.isDelegation?{messageId:m.id,sessionId:'worker',title:'Delegated'}:undefined};
  if(name.endsWith('/app-store'))return {useAppStore:selector=>selector(store)};
  if(name.endsWith('/use-assistant-task-snapshot'))return {useAssistantTaskSnapshot:()=>view};
  return {AssistantPanel:'AssistantPanel',AssistantPanelView:'AssistantPanel',AssistantReminderPopover:'AssistantReminderPopover',AssistantWorkOverview:'AssistantWorkOverview',Button:'Button',ProposalCard:'ProposalCard',CentralDialog:'CentralDialog',useBlockingOverlay(){}};
 };
 const cardSource=readFileSync(new URL('../src/components/AssistantTaskCard.tsx',import.meta.url),'utf8');
 new Function('require','exports',ts.transpileModule(cardSource,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(require,card);
 new Function('require','exports','document',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(require,exports,{body:{}});
 return {view,store,calls,resolve,render(props = {}){cursor=0;effects=[];const tree=exports.AssistantChatTasks({sessionId:'assistant',...props});effects.forEach(fn=>fn());return tree}};
}
function nodes(tree){if(!tree||typeof tree!=='object')return[];if(Array.isArray(tree))return tree.flatMap(nodes);return[tree,...nodes(tree.props?.children)]}
const find=(tree,type)=>nodes(tree).find(n=>n.type===type);
const dialog=tree=>nodes(tree).find(n=>typeof n.type==='function');
const proposal={requestId:'p',sourceSessionId:'assistant',title:'Inspect',projectPath:'D:/repo',objective:'Read only',acceptance:'Report',createdAt:1,candidates:[]};
test('restored and new proposals stay collapsed until explicitly opened',()=>{
 const h=harness();assert.equal(h.render(),null);
 h.view.snapshot.proposals=[proposal];h.render();let tree=h.render();assert.equal(dialog(tree),undefined);assert.ok(find(tree,'portal'));
 find(tree,'Button').props.onClick();tree=h.render();assert.ok(dialog(tree));assert.equal(find(tree,'details').props.open,undefined);
 dialog(tree).props.onClose();tree=h.render();assert.equal(dialog(tree),undefined);assert.ok(find(tree,'portal'));assert.equal(h.calls.length,0);
 h.view.snapshot={...h.view.snapshot,proposals:[{...proposal}]};tree=h.render();assert.equal(dialog(tree),undefined);
 find(tree,'Button').props.onClick();assert.ok(dialog(h.render()));
 h.view.snapshot.proposals=[];assert.equal(h.render(),null);
});
test('confirmation is guarded synchronously and closes only after successful reconciliation',async()=>{
 const h=harness();h.view.snapshot.proposals=[proposal];find(h.render(),'Button').props.onClick();let tree=h.render();
 const card=find(tree,'ProposalCard');card.props.onConfirm(null,true);card.props.onConfirm(null,false);dialog(tree).props.onClose();
 assert.equal(h.calls.length,1);assert.ok(dialog(h.render()));assert.equal(h.calls[0].sessionId,null);assert.equal(h.calls[0].independentReview,true);assert.equal(h.calls[0].candidates,undefined);
 h.resolve({...h.view.snapshot,proposals:[]});await new Promise(ok=>setImmediate(ok));assert.equal(h.render(),null);
});
test('dialog uses native overlay protection and portal shell; launcher is outside document flow',()=>{
 assert.match(source,/useBlockingOverlay\(\)/);assert.match(source,/<CentralDialog/);assert.match(source,/aria-modal="true"/);
 const css=readFileSync(new URL('../src/components/assistant-chat-tasks.css',import.meta.url),'utf8');assert.match(css,/assistant-task-confirm-launcher\s*\{\s*position:\s*fixed/);assert.match(css,/overflow:auto/);
});

const task={id:'work',sourceSessionId:'assistant',title:'Audit project',state:'running',phase:'work',workSessionId:'worker'};
const taskCard=tree=>nodes(tree).find(n=>n.props?.className==='assistant-task-card');
test('a task opens its own row in the existing panel with the current subscription',()=>{
 const h=harness();h.view.snapshot.tasks=[{...task,phase:'review',state:'reviewing'}];
 let tree=h.render();assert.ok(find(tree,'portal'));assert.equal(dialog(tree),undefined);
 const card=taskCard(tree);assert.ok(card);assert.equal(card.props['aria-haspopup'],'dialog');
 assert.match(card.props['aria-label'],/Audit project.*Independent review/);
 card.props.onClick();tree=h.render();const panel=find(tree,'AssistantPanel');assert.equal(panel.props.initialTaskId,task.id);assert.equal(panel.props.taskSource,h.view);assert.equal(find(tree,'portal'),undefined);
 find(tree,'AssistantPanel').props.onClose();assert.ok(find(h.render(),'portal'));assert.equal(h.calls.length,0);
});

test('the live card separates acceptance from confirmation and review dispatch without mutating tasks',()=>{
 const h=harness();
 const receipt={messageId:'r',sessionId:'worker'};
 for(const [update,label] of [
  [{},'Running'],
  [{phase:'review',state:'selecting'},'Arranging independent review'],
  [{phase:'review',state:'dispatching'},'Arranging independent review'],
  [{phase:'review',state:'reviewing'},'Independent review'],
  [{state:'needs_confirmation',receipt,workSummary:'delivered',independentReview:false},'Awaiting acceptance'],
  [{state:'needs_confirmation',receipt,workSummary:'delivered',independentReview:false,resumeState:'running'},'Needs your confirmation'],
  [{state:'needs_confirmation',phase:'review',receipt,reviewSummary:'invalid reviewer'},'Needs your confirmation'],
  [{state:'needs_confirmation',phase:'review',receipt:{...receipt,sessionId:'reviewer'},reviewSummary:'reviewed'},'Awaiting acceptance'],
 ]){
  h.view.snapshot.tasks=[{...task,...update}];
  const card=taskCard(h.render());assert.ok(card);assert.ok(card.props['aria-label'].includes(label),card.props['aria-label']);
 }
 assert.equal(h.calls.length,0);
});

test('a single session-scoped card prioritizes decisions and counts only other open tasks',()=>{
 const h=harness();
 const decision={...task,id:'decision',title:'Pick a session',state:'needs_confirmation'};
 h.view.snapshot.tasks=Object.freeze([
  {...decision,sourceSessionId:'other',id:'foreign',title:'Foreign'},task,
  {...task,id:'old',state:'completed'},{...task,id:'stopped',state:'cancelled'},decision,
  {...task,id:'parked',state:'paused'},
 ]);
 const tree=h.render();const card=taskCard(tree);assert.ok(card);
 assert.match(card.props['aria-label'],/Pick a session.*Needs your confirmation.*2 more/);
 card.props.onClick();assert.equal(find(h.render(),'AssistantPanel').props.initialTaskId,'decision');
 find(h.render(),'AssistantPanel').props.onClose();
 h.view.snapshot.tasks=[{...task,state:'completed'}];
 const history=h.render();assert.equal(taskCard(history),undefined);assert.equal(find(history,'Button').props.children,'Tasks & reports');
 find(history,'Button').props.onClick();assert.equal(find(h.render(),'AssistantPanel').props.initialTaskId,undefined);
 assert.equal(h.calls.length,0);
});

test('delegation history alone leaves the chat launcher hidden',()=>{
 const h=harness();
 h.store.messages=[{id:'m1',isDelegation:true}];
 assert.equal(h.render(),null);
});

test('scheduled reminders surface the dedicated AssistantReminderPopover instead of opening the tasks panel',()=>{
 const h=harness();
 h.view.snapshot.primarySessionId='assistant';
 h.view.snapshot.reminders=[
  {id:'r1',sourceSessionId:'assistant',text:'运动',dueAt:Date.now()+60_000,createdAt:1,state:'scheduled',revision:1},
  {id:'r2',sourceSessionId:'assistant',text:'喝口水',dueAt:Date.now()-86_400_000,createdAt:1,state:'delivered',revision:2},
  {id:'r3',sourceSessionId:'other',text:'其他会话',dueAt:Date.now()+60_000,createdAt:1,state:'scheduled',revision:1},
 ];
 const tree=h.render();
 assert.ok(find(tree,'portal'));
 const popover=find(tree,'AssistantReminderPopover');
 assert.ok(popover);
 assert.equal(popover.props.enabled,true);
 assert.deepEqual(popover.props.reminders.map(r=>r.id),['r1','r2']);
 assert.equal(find(tree,'AssistantPanel'),undefined);
});

test('unified top-right bar mode hides scheduled, running, and finished chips, surfacing only non-scheduled needs_confirmation tasks',()=>{
 const h=harness();
 h.view.snapshot.tasks=[
  {...task,id:'done',state:'completed'},
  {...task,id:'canc',state:'cancelled'},
  {...task,id:'sched',state:'scheduled',startAt:Date.now()+60_000},
  {...task,id:'live',state:'running'},
  {...task,id:'disp',state:'dispatching'},
  {...task,id:'missed',state:'needs_confirmation',resumeState:'pending',startAt:Date.now()-3_600_000},
 ];
 assert.equal(h.render({hideReminderTrigger:true}),null);
 // Non-scheduled tasks awaiting explicit user decision still surface cleanly.
 h.view.snapshot.tasks=[{...task,id:'need',state:'needs_confirmation'}];
 const tree=h.render({hideReminderTrigger:true});
 assert.ok(taskCard(tree));
});
