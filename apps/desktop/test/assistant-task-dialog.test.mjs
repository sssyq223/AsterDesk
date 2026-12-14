import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
const source=readFileSync(new URL('../src/components/AssistantChatTasks.tsx',import.meta.url),'utf8');
function harness(){
 const slots=[];let cursor=0;let effects=[];const calls=[];let resolve;
 const pending=new Promise(ok=>resolve=ok);
 const store={activeSessionId:'assistant',messages:[],retainedTranscripts:{}};
 const view={snapshot:{sessions:[{sessionId:'assistant',projectPath:'D:/repo'}],proposals:[],tasks:[{id:'old',state:'needs_confirmation'}]},busy:false,error:'',mutate:async action=>{view.busy=true;try{view.snapshot=await action();return true}finally{view.busy=false}}};
 const react={useState(initial){const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],v=>slots[i]=v]},useRef(initial){const i=cursor++;if(!(i in slots))slots[i]={current:initial};return slots[i]},useEffect(fn,deps){const i=cursor++;if(!slots[i]||deps.some((d,j)=>d!==slots[i][j])){slots[i]=deps;effects.push(fn)}}};
 const jsx=(type,props)=>({type,props});const exports={};
 const require=name=>{
  if(name==='react')return react;
  if(name==='react/jsx-runtime')return {jsx,jsxs:jsx,Fragment:'fragment'};
  if(name==='react-dom')return {createPortal:children=>({type:'portal',props:{children}})};
  if(name.endsWith('/api'))return {api:{assistantCreate:args=>{calls.push(args);return pending},assistantControl:args=>{calls.push(args);return pending}}};
  if(name.endsWith('/assistant-work-links'))return {assistantWorkLink:m=>m?.isDelegation?{messageId:m.id,sessionId:'worker',title:'Delegated'}:undefined};
  if(name.endsWith('/app-store'))return {useAppStore:selector=>selector(store)};
  if(name.endsWith('/use-assistant-task-snapshot'))return {useAssistantTaskSnapshot:()=>view};
  return {AssistantPanel:'AssistantPanel',AssistantWorkOverview:'AssistantWorkOverview',Button:'Button',ProposalCard:'ProposalCard',CentralDialog:'CentralDialog',useBlockingOverlay(){}};
 };
 new Function('require','exports','document',ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText)(require,exports,{body:{}});
 return {view,store,calls,resolve,render(){cursor=0;effects=[];const tree=exports.AssistantChatTasks({sessionId:'assistant'});effects.forEach(fn=>fn());return tree}};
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
 const css=readFileSync(new URL('../src/components/assistant-chat-tasks.css',import.meta.url),'utf8');assert.match(css,/assistant-task-confirm-launcher\{position:fixed/);assert.match(css,/overflow:auto/);
});

test('managed task launcher opens existing management without inserting task cards',()=>{
 const h=harness();h.view.snapshot.tasks=[{id:'work',sourceSessionId:'assistant',state:'reviewing'}];
 let tree=h.render();assert.ok(find(tree,'portal'));assert.equal(dialog(tree),undefined);
 find(tree,'Button').props.onClick();tree=h.render();assert.ok(find(tree,'AssistantPanel'));assert.equal(find(tree,'portal'),undefined);
 find(tree,'AssistantPanel').props.onClose();assert.ok(find(h.render(),'portal'));assert.equal(h.calls.length,0);
});

test('SessionTask delegations surface AssistantWorkOverview in the floating launcher and open AssistantPanel on request',()=>{
 const h=harness();
 h.store.messages=[{id:'m1',isDelegation:true}];
 let tree=h.render();
 assert.ok(find(tree,'portal'));
 const overview=find(tree,'AssistantWorkOverview');
 assert.ok(overview);
 assert.equal(overview.props.sessionId,'assistant');
 overview.props.onOpenPanel();
 tree=h.render();
 assert.ok(find(tree,'AssistantPanel'));
 assert.equal(find(tree,'portal'),undefined);
});
