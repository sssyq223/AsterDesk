import assert from 'node:assert/strict';
import test from 'node:test';
import {register} from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createTranscriptSlice}=await import('../src/stores/slices/transcript-slice.ts');
const {prepareTranscriptAction}=await import('../src/stores/runtime/transcript-action.ts');
const {api}=await import('../src/lib/api.ts');
const msg=(id,role='user')=>({id,role,status:'complete',content:id,createdAt:'2026-10-28T00:00:00Z'});
function fixture(){
 let state={activeSessionId:'s',messages:[msg('old'),msg('reply','assistant')],sessions:[{id:'s'}],isRunning:false,runningSessions:{},pendingPlans:{},latestTurnResults:{},sessionOutcomes:{},sessionHistory:{s:{messageStart:100,hasMoreBefore:true}},error:null,errorCode:null,errorRetriable:null,page:'chat'};
 const writes=[],cached=[],forgot=[];
 const get=()=>state;
 const set=update=>{state={...state,...(typeof update==='function'?update(state):update)};writes.push(state)};
 const runtime={
  cacheSessionTranscript:(...args)=>cached.push(args),
  forgetOptimisticUserMessage:(...args)=>forgot.push(args),
  insertOptimisticUserMessage:(_id,message)=>set({messages:[...state.messages,message]}),
  loadFullSessionMessages:async()=>{throw Error('unexpected full read')},
 };
 const slice=createTranscriptSlice({get,set,runtime,promptAttachmentsFromMessage:a=>a??[],viewingSessionIdForPrompt:()=>null,flushPendingSessionConfiguration:async()=>{}});
 return {get,set,runtime,slice,writes,cached,forgot};
}
function mock(t,name,value){const old=api[name];api[name]=value;t.after(()=>{api[name]=old})}
const page={session:{id:'s',messages:[msg('canonical')],messageStart:100,hasMoreBefore:true}};
test('edit failure reads only latest page and does not resurrect truncated ids',async t=>{
 const f=fixture();let calls=0;
 mock(t,'prompt',async()=>{throw Error('model unavailable')});
 mock(t,'getSession',async(id,options)=>{assert.equal(id,'s');assert.equal(options.conversationLimit,10);calls++;return page});
 assert.equal(await f.slice.editUserMessage('old','new text'),false);
 assert.equal(calls,1);assert.deepEqual(f.get().messages.map(m=>m.id),['canonical']);
 assert.equal(f.get().sessionHistory.s.hasMoreBefore,true);assert.equal(f.forgot.length,1);
 assert.equal(f.get().isRunning,false);
});
test('same-session edits and deletes cannot overlap before the first await',async t=>{
 const f=fixture();let release;const gate=new Promise(r=>release=r);let prompts=0;
 mock(t,'prompt',async()=>{prompts++;await gate;throw Error('model unavailable')});
 mock(t,'getSession',async()=>page);
 const first=f.slice.editUserMessage('old','one');
 assert.equal(await f.slice.editUserMessage('old','two'),false);
 await f.slice.deleteMessage('old');
 release();await first;assert.equal(prompts,1);
});
test('delete sends identities only and refreshes a bounded page without any full read',async t=>{
 const f=fixture();let calls=0;
 mock(t,'replaceSessionMessages',async()=>assert.fail('no full transcript replacement'));
 mock(t,'deleteSessionMessage',async(...args)=>{
  calls++;assert.deepEqual(args,['s','old']);
  assert.deepEqual(f.get().messages.map(m=>m.id),['old','reply']);
 });
 mock(t,'getSession',async(_id,options)=>{assert.equal(options.conversationLimit,10);return page});
 await f.slice.deleteMessage('old');assert.equal(calls,1);
 assert.deepEqual(f.get().messages.map(m=>m.id),['canonical']);
 assert.ok(f.writes.every(s=>s.messages.length<=2));assert.ok(f.cached.every(c=>c[1].length<=2));
});
test('delete failure releases the action lock for the next attempt',async t=>{
 const f=fixture();let calls=0;
 mock(t,'deleteSessionMessage',async()=>{if(++calls===1)throw Error('NOT_FOUND')});
 mock(t,'getSession',async()=>({session:{...page.session,messages:[msg('old')]}}));
 await f.slice.deleteMessage('old');assert.equal(f.get().error,'NOT_FOUND');
 await f.slice.deleteMessage('old');assert.equal(calls,2);assert.equal(f.get().error,null);
 assert.equal(f.get().sessionHistory.s.hasMoreBefore,true);
});
test('late delete response does not overwrite another conversation',async t=>{
 const f=fixture();
 mock(t,'deleteSessionMessage',async()=>{f.set({activeSessionId:'other',messages:[msg('other')],error:'other error'});throw Error('old error')});
 mock(t,'getSession',async()=>page);
 await f.slice.deleteMessage('old');assert.equal(f.get().error,'other error');assert.equal(f.get().messages[0].id,'other');
});
test('edit can explicitly remove every attachment without restoring originals',async t=>{
 const f=fixture();f.get().messages[0].attachments=[{kind:'image',ref:'data:image/png;base64,YQ==',name:'old.png'}];
 mock(t,'prompt',async input=>{assert.deepEqual(input.attachments,[]);assert.equal(input.content,'only text')});
 assert.equal(await f.slice.editUserMessage('old','only text',[]),true);
});
test('late edit failure leaves another session messages and error untouched',async t=>{
 const f=fixture();
 mock(t,'prompt',async()=>{f.set({activeSessionId:'other',messages:[msg('other')],isRunning:true,error:'other error'});throw Error('old error')});
 mock(t,'getSession',async()=>page);
 await f.slice.editUserMessage('old','edit');
 assert.equal(f.get().error,'other error');assert.equal(f.get().isRunning,true);assert.equal(f.get().messages[0].id,'other');
});
test('stale action id never expands history',async()=>{
 const f=fixture();assert.equal(await prepareTranscriptAction(f,f.runtime,'gone'),null);assert.equal(f.writes.length,0);
});
test('retry last prompt failure refreshes page and does not leak errors across sessions',async t=>{
 const f=fixture();
 mock(t,'prompt',async()=>{f.set({activeSessionId:'other',messages:[msg('other')],error:'other error',isRunning:true});throw Error('old error')});
 mock(t,'getSession',async(_id,options)=>{assert.equal(options.conversationLimit,10);return page});
 await f.slice.retryLastPrompt();assert.equal(f.get().error,'other error');assert.equal(f.get().messages[0].id,'other');assert.equal(f.get().isRunning,true);
});
