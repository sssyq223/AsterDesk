import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import * as sharedQueue from '@asterdesk/chat-ui/transcript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const queue=await import('../src/lib/queued-prompts.ts');
const source=readFileSync(new URL('../src/features/chat/composer/ComposerStatus.tsx',import.meta.url),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
const row=(id,extra={})=>({id,sessionId:'s',content:id,createdAt:1,draft:{text:id,fileReferences:[]},...extra});
function fixture(items=[row('a'),row('b'),row('c')]){
 const hooks=[];let cursor=0,tree;const calls=[];
 let release;const promise=new Promise(resolve=>release=resolve);
 const react={useRef:value=>{const index=cursor++;return hooks[index]??(hooks[index]={current:value});},useState:initial=>{const index=cursor++;if(!(index in hooks))hooks[index]=initial;return [hooks[index],v=>{hooks[index]=typeof v==='function'?v(hooks[index]):v;}];},useMemo:f=>f(),useEffect:()=>{}};
 const jsx=(type,props,key)=>({type,props,key});const exports={};
 new Function('require','exports',compiled)(id=>id==='./hooks/useQueuedCollaborationMessages'?{useQueuedCollaborationMessages:()=>({items:[],cancellingIds:new Set()})}:id==='react'?react:id==='react/jsx-runtime'?{jsx,jsxs:jsx}:id.endsWith('/queued-prompts')?queue:id==='@asterdesk/chat-ui/transcript'?sharedQueue:{},exports);
 const props={t:key=>key,queuedPrompts:items,queuePaused:false,droppedDirectories:[],moveQueuedPrompt:(...args)=>{calls.push(args);return promise;}};
 const walk=node=>{
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  if (typeof node!=='object') return [];
  if (node.type===sharedQueue.QueuedPromptList || node.type===sharedQueue.QueuedPromptRow) {
   const rendered=node.type(node.props);
   return [{...rendered,key:node.key},...walk(rendered.props.children)];
  }
  return [node,...walk(node.props?.children)];
 };
 const render=()=>{cursor=0;tree=exports.ComposerStatus(props);return tree;};render();
 const all=()=>walk(tree),list=()=>all().find(n=>n.props?.role==='list'),rows=()=>all().filter(n=>n.props?.['data-testid']==='queued-prompt');
 const item=id=>rows().find(n=>n.key===id);
 const data=new Map();const transfer={types:[queue.QUEUE_DRAG_MIME],getData:key=>data.get(key)||'',setData:(key,value)=>data.set(key,value),clearData:()=>data.clear()};
 const event=y=>({clientY:y,dataTransfer:transfer,preventDefault(){},stopPropagation(){},currentTarget:{getBoundingClientRect:()=>({top:0,height:34})}});
 const start=id=>walk(item(id)).find(n=>n.props?.draggable).props.onDragStart(event(0));
 return {render,item,list,rows,start,event,transfer,calls,release,flush:async()=>{await Promise.resolve();await Promise.resolve();},end:()=>list().props.onDragEnd(event(0)),endZone:()=>all().find(n=>n.props?.['data-testid']==='queued-prompt-drop-end')};
}
test('hover shows a stable insertion marker without moving hit targets; release commits it',async()=>{
 const f=fixture();f.start('a');f.item('c').props.onDragOver(f.event(30));f.render();
 assert.deepEqual(f.rows().map(n=>n.key),['a','b','c'],'hover must not reflow rows under the mouse');
 assert.equal(f.item('c').props['data-drop-position'],'after');
 f.item('c').props.onDrop(f.event(30));f.end();await f.flush();
 assert.deepEqual(f.calls,[['a',{sessionId:'s',targetId:'c',placement:'after'}]]);f.release();
});
test('an immediate release uses the newest hover even before React commits',async()=>{
 const f=fixture();f.start('c');f.item('a').props.onDragOver(f.event(2));
 // Native drop may happen before the state-driven indicator rerender.
 f.item('a').props.onDrop(f.event(32));await f.flush();
 assert.deepEqual(f.calls,[['c',{sessionId:'s',targetId:'a',placement:'before'}]]);f.release();
});
test('dropping in the inter-row gap keeps the last accepted insertion',async()=>{
 const f=fixture();f.start('a');f.item('b').props.onDragOver(f.event(30));
 f.list().props.onDrop(f.event(35));await f.flush();
 assert.deepEqual(f.calls,[['a',{sessionId:'s',targetId:'b',placement:'after'}]]);f.release();
});
test('end-zone uses the same placement and one native drop commits only once',async()=>{
 const f=fixture();f.start('a');f.endZone().props.onDragOver(f.event(0));
 f.endZone().props.onDrop(f.event(0));f.list().props.onDrop(f.event(0));f.end();await f.flush();
 assert.equal(f.calls.length,1);assert.equal(f.calls[0][1].targetId,'c');assert.equal(f.calls[0][1].placement,'after');f.release();
});
test('locked boundaries clear a previous valid marker and never dispatch a rejected move',async()=>{
 for(const lock of [{priority:0},{queueStatus:'ambiguous'},{queueStatus:'delivered'}]){
 const f=fixture([row('locked',lock),row('a'),row('b')]);f.start('b');f.item('a').props.onDragOver(f.event(2));f.render();
 assert.equal(f.item('a').props['data-drop-position'],'before');
 f.item('locked').props.onDragOver(f.event(2));f.render();assert.equal(f.transfer.dropEffect,'none');
 assert.equal(f.item('a').props['data-drop-position'],undefined);f.item('locked').props.onDrop(f.event(2));await f.flush();assert.deepEqual(f.calls,[]);
 }
});
test('cancel clears the plan and does not commit it on a later stray drop',async()=>{
 const f=fixture();f.start('a');f.item('c').props.onDragOver(f.event(30));f.end();f.list().props.onDrop(f.event(0));await f.flush();assert.deepEqual(f.calls,[]);
});

test('a hidden in-flight row remains a boundary for the visible drag targets',async()=>{
 const f=fixture([row('a'),row('sending',{sendingNow:true}),row('b')]);
 assert.deepEqual(f.rows().map(n=>n.key),['a','b']);
 f.start('b');f.item('a').props.onDragOver(f.event(2));
 assert.equal(f.transfer.dropEffect,'none');
 f.item('a').props.onDrop(f.event(2));await f.flush();assert.deepEqual(f.calls,[]);
});