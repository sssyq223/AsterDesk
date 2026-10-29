import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source=readFileSync(new URL('../src/components/AssistantWithdrawalDialog.tsx',import.meta.url),'utf8');
function harness(){
 let slot=null, dialogMode=false; const errors=[], calls=[];
 let resolve; const pending=new Promise(r=>resolve=r);
 const state={activeSessionId:'s',isRunning:false,runningSessions:{},messages:[{id:'u',role:'user'},{id:'a',role:'assistant'}],withdrawAssistantRound:id=>{calls.push(id);return pending;}};
 const store=selector=>selector(state);store.getState=()=>state;
 const jsx=(type,props)=>({type,props});
 const modules={react:{useEffect:()=>{},useId:()=> 'dialog',useRef:v=>({current:v}),useState:v=>dialogMode ? [v,n=>errors.push(n)] : [slot,n=>{slot=n;}]},'react/jsx-runtime':{jsx,jsxs:jsx},'react-dom':{createPortal:x=>x},'../stores/app-store':{useAppStore:store},'../lib/blocking-overlay':{useBlockingOverlay:()=>{}},'./ui':{Button:'button'}};
 const {outputText}=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}});
 const module={exports:{}};
 new Function('require','exports','module','document',outputText)(id=>{assert(id in modules,id);return modules[id];},module.exports,module,{body:{}});
 const hook=()=>module.exports.useAssistantWithdrawal('s');
 function open(){hook().request();const element=hook().dialog;if(!element)return null;dialogMode=true;const tree=element.type(element.props);const section=tree.props.children;const actions=section.props.children.at(-1);return {section,cancel:actions.props.children[0],confirm:actions.props.children[1]};}
 return {state,calls,errors,open,resolve,get target(){return slot;}};
}

test('assistant withdrawal uses an application dialog, cancellation makes no mutation',()=>{
 assert(!source.includes('window.confirm'));
 const h=harness(),ui=h.open();assert.equal(ui.section.props.role,'alertdialog');
 ui.cancel.props.onClick();assert.equal(h.target,null);assert.deepEqual(h.calls,[]);
});
test('busy sessions cannot open withdrawal',()=>{const h=harness();h.state.isRunning=true;assert.equal(h.open(),null);});
test('confirmation rejects a changed conversation or newer messages',()=>{
 for(const mutate of [h=>h.state.activeSessionId='other',h=>h.state.isRunning=true,h=>h.state.messages.push({id:'new',role:'assistant'})]){
  const h=harness(),ui=h.open();mutate(h);ui.confirm.props.onClick();assert.deepEqual(h.calls,[]);assert(h.errors.some(v=>typeof v==='string'&&v.includes('状态已变化')));
 }
});
test('repeated confirmation and cancellation during submission cannot duplicate or abandon withdrawal',async()=>{
 const h=harness(),ui=h.open();ui.confirm.props.onClick();ui.confirm.props.onClick();ui.cancel.props.onClick();assert.deepEqual(h.calls,['u']);assert(h.target);h.resolve();await new Promise(r=>setImmediate(r));assert.equal(h.target,null);
});


test('hidden collaboration receipts select the real user round and show only Close',()=>{
 const h=harness();h.state.messages.push({id:'receipt',role:'user',sessionMessage:{kind:'completion'}});
 const ui=h.open();assert.equal(h.target.messageId,'u');assert.equal(ui.confirm,false);
 assert.equal(ui.cancel.props.children,'关闭');ui.cancel.props.onClick();assert.equal(h.target,null);assert.deepEqual(h.calls,[]);
});
test('attachments are blocked before submission',()=>{
 const h=harness();h.state.messages[0].attachments=[{name:'example'}];const ui=h.open();
 assert.equal(ui.confirm,false);assert.deepEqual(h.calls,[]);
});
test('collaboration arriving after dialog opens prevents stale confirmation',()=>{
 const h=harness();const ui=h.open();
 h.state.messages.push({id:'receipt',role:'user',sessionMessage:{kind:'completion'}});
 ui.confirm.props.onClick();assert.deepEqual(h.calls,[]);assert.match(h.errors.join(' '),/协作回执/);
 ui.cancel.props.onClick();assert.equal(h.target,null);
});
