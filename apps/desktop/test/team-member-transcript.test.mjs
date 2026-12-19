import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,existsSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {createRequire} from 'node:module';
const src=fileURLToPath(new URL('../src/',import.meta.url));
function fixture(){
 let index=0,states=[],effects=[],listener;
 const reads=[],cache=new Map(),toasts=[];
 const react={
  useState(initial){const n=index++;if(!(n in states))states[n]=initial;return[states[n],v=>{states[n]=typeof v==='function'?v(states[n]):v;}];},
  useRef(initial){const n=index++;return states[n]??={current:initial};},
  useCallback(fn){index++;return fn;},
  useEffect(fn,deps){const n=index++,previous=states[n];if(!previous||deps.some((value,i)=>value!==previous.deps[i])){const effect={deps,cleanup:null};states[n]=effect;effects.push(()=>{previous?.cleanup?.();effect.cleanup=fn();return effect.cleanup;});}}
 };
 const api={getSession(id,options){return new Promise((resolve,reject)=>reads.push({id,options,resolve,reject}));},onAgentEvent(fn){listener=fn;return()=>{listener=null;};}};
 function load(file){if(cache.has(file))return cache.get(file);const exports={};cache.set(file,exports);
  new Function('require','exports',ts.transpileModule(readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},fileName:file}).outputText)(id=>{
   if(id==='react')return react;
   if(id.endsWith('/api'))return{api};
   if(id.endsWith('/app-store'))return{useAppStore:{getState:()=>({showToast:message=>{toasts.push(message);}})}};
   if(id==='@asterdesk/shared')return load(resolve(src,'../../../packages/shared/src/message-stream.ts'));
   if(id.startsWith('@asterdesk/chat-ui/'))return createRequire(file)(resolve(src,'../../../packages/chat-ui/dist',id.slice('@asterdesk/chat-ui/'.length)+'.js'));
   const base=resolve(dirname(file),id);const target=[base,base+'.ts'].find(existsSync);assert.ok(target,id);return load(target);
  },exports);return exports;
 }
 const {useMemberTranscript}=load(resolve(src,'components/use-member-transcript.ts'));
 return{reads,toasts,render(){index=0;return useMemberTranscript('member');},start(){return effects.shift()();},emit(event,ts=1000){listener?.({sessionId:'member',ts,event});}};
}
const flush=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve();};
test('member history hydrates, streams real text and tools, loads older history and cleans up',async()=>{
 const f=fixture();f.render();const cleanup=f.start();
 const stamp='2026-12-18T00:00:00Z';
 const message={id:'stream',role:'assistant',content:'',createdAt:stamp,status:'streaming'};
 f.emit({type:'message_start',message});
 f.emit({type:'message_update',stream:'delta',message,deltaText:'Read artifact'});
 f.reads[0].resolve({session:{messages:[{id:'q',role:'user',content:'Task',createdAt:stamp}],messageStart:4,hasMoreBefore:true}});await flush();
 assert.equal(f.render().messages.find(m=>m.id==='stream').content,'Read artifact');
 f.emit({type:'tool_start',toolCallId:'read',toolName:'Read',args:{path:'evidence.json'}});
 f.emit({type:'tool_end',toolCallId:'read',result:'original artifact'},2500);
 const tool=f.render().messages.find(m=>m.id==='read');assert.equal(tool.toolDurationMs,1500);assert.equal(tool.toolResult,'original artifact');
 f.emit({type:'message_end',replacesMessageId:'stream',message:{...message,id:'durable',content:'Verified',status:'complete'}});
 assert.equal(f.render().messages.find(m=>m.role==='assistant').content,'Verified');
 const older=f.render().loadOlder();assert.equal(f.reads[1].options.messageBefore,4);
 f.reads[1].resolve({session:{messages:[{id:'old',role:'user',content:'Earlier request',createdAt:stamp}],messageStart:0,hasMoreBefore:false}});await older;
 let view=f.render();assert.ok(view.messages.some(m=>m.id==='old'));assert.ok(view.messages.some(m=>m.id==='read'));assert.equal(view.hasMoreBefore,false);
 cleanup();f.emit({type:'message_update',message,stream:'delta',deltaText:'late'});assert.equal(f.render().messages.length,view.messages.length);
});
test('a late member snapshot cannot repopulate a disposed panel',async()=>{
 const f=fixture();f.render();const cleanup=f.start();cleanup();
 f.reads[0].resolve({session:{messages:[{id:'late',role:'user',content:'late'}]}});await flush();assert.equal(f.render().messages.length,0);
});


test('a failed initial member read can retry without switching the active chat',async()=>{
 const f=fixture();f.render();f.start();f.reads[0].reject(Error('offline'));await flush();
 let view=f.render();assert.equal(view.failed,true);assert.deepEqual(f.toasts,['offline']);
 view.retry();f.render();const cleanup=f.start();
 f.reads[1].resolve({session:{messages:[{id:'recovered',role:'user',content:'Full history'}],messageStart:0,hasMoreBefore:false}});await flush();
 view=f.render();assert.equal(view.failed,false);assert.equal(view.loading,false);assert.equal(view.messages[0].id,'recovered');assert.ok(f.reads.every(read=>read.id==='member'));cleanup();
});
