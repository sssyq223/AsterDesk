import assert from 'node:assert/strict';
import test from 'node:test';
import {register} from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createTranscriptSlice}=await import('../src/stores/slices/transcript-slice.ts');
const {prepareTranscriptAction}=await import('../src/stores/runtime/transcript-action.ts');
const {api}=await import('../src/lib/api.ts');
const {createTranscriptReadingRuntime}=await import('../src/stores/runtime/transcript-reading-runtime.ts');
const {transcriptViewMessages}=await import('../src/lib/transcript-reading.ts');
const msg=(id,role='user')=>({id,role,status:'complete',content:id,createdAt:'2026-10-28T00:00:00Z'});
function fixture(read){
 let state={activeSessionId:'s',messages:[msg('old'),msg('reply','assistant')],sessions:[{id:'s'}],isRunning:false,runningSessions:{},pendingPlans:{},latestTurnResults:{},sessionOutcomes:{},sessionHistory:{s:{messageStart:100,hasMoreBefore:true}},error:null,errorCode:null,errorRetriable:null,page:'chat',transcriptViews:{},retainedTranscripts:{},retainedSessionIds:['s','other'],subagentPanel:null,agentStatuses:{},pendingPermissions:[],queuedPrompts:{},showToast:()=>{}};
 const writes=[],cached=[],forgot=[];
 let reading;
 const get=()=>state;
 const set=update=>{const previous=state;state={...state,...(typeof update==='function'?update(state):update)};writes.push(state);reading?.reconcile(state,previous)};
 const runtime={
  submittedComposerDrafts:new Map(),
  sessionTranscriptCache:new Map(),
  invalidateSessionTranscript:()=>()=>true,
  cacheSessionTranscript:(...args)=>cached.push(args),
  forgetOptimisticUserMessage:(...args)=>forgot.push(args),
  insertOptimisticUserMessage:(_id,message)=>set({messages:[...state.messages,message]}),
  loadFullSessionMessages:async()=>{throw Error('unexpected full read')},
 };
 const slice=createTranscriptSlice({get,set,runtime,promptAttachmentsFromMessage:a=>a??[],viewingSessionIdForPrompt:()=>null,flushPendingSessionConfiguration:async()=>{}});
 reading=read?createTranscriptReadingRuntime({get,set},read):undefined;
 state={...state,...slice};
 return {get,set,runtime,slice,writes,cached,forgot,reading,visible:()=>transcriptViewMessages(state.messages,state.transcriptViews.s)};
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

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
const ordinary=messages=>({messages,messageStart:20,messageEnd:120,hasMoreBefore:true,hasMoreAfter:false,focus:null,loading:null});
function readingFixture(read){
 const f=fixture(read);
 const old={...msg('old'),content:'same prompt',revisionRootId:'root',activeRevision:2,revisionCount:2};
 const reply={...msg('reply','assistant'),status:'streaming'};
 const view=ordinary([msg('early'),old,reply]);
 f.set({messages:[old,reply]});
 f.set({transcriptViews:{s:view,other:ordinary([msg('other')])}});
 f.set({isRunning:true,runningSessions:{s:true}});
 return f;
}

for(const action of ['edit','retryAssistant']){
 test(`${action}: stop then rewrite retires ordinary history atomically and rejects a delayed old page`,async t=>{
  const stale=deferred(),promptDone=deferred(),requested=deferred();let reads=0;
  const f=readingFixture(async(_id,options)=>{
   reads++;
   if(reads===1)return stale.promise;
   assert.equal(options.messageBefore,100,'restart from the canonical physical cursor');
   return {session:{id:'s',messages:[msg('early')],messageStart:0,messageEnd:100,hasMoreBefore:false}};
  });
  const other=f.get().transcriptViews.other;
  const old=f.get().messages[0];
  const pendingPage=f.reading.actions.loadTranscriptPage('s','before');
  mock(t,'abort',async()=>({}));
  await f.slice.abort();
  assert.equal(f.get().transcriptViews.s.messages[1].activeRevision,2);
  let prompts=0,input;
  mock(t,'prompt',async value=>{prompts++;input=value;requested.resolve();await promptDone.promise});
  const invoke=()=>action==='edit'?f.slice.editUserMessage('old','same prompt'):
   f.slice.retryAssistantMessage('reply');
  const first=invoke(),second=invoke();
  await requested.promise;
  assert.equal(prompts,1,'two concurrent clicks send only one synthetic API request');
  assert.equal(input.truncateFromMessageId,'old');
  assert.equal(input.content,'same prompt');
  const commit=f.writes.findLast(s=>s.isRunning&&s.messages!==f.writes[0].messages);
  assert.equal(commit.transcriptViews.s,undefined,'the running + rewrite commit must already release the old view');
  assert.equal(f.get().transcriptViews.other,other,'another retained session keeps its history');
  assert.ok(!f.visible().some(m=>m.id==='old'||m.id==='reply'));
  // Simulate the canonical persisted echo: a new ID, same text, revision 3/3.
  const fresh={...old,id:input.messageId??'new-last',activeRevision:3,revisionCount:3};
  f.set({messages:[fresh]});
  stale.resolve({session:{id:'s',messages:[msg('stale-page'),old],messageStart:0,hasMoreBefore:false}});
  await pendingPage;
  assert.deepEqual(f.visible().map(m=>[m.id,m.activeRevision,m.revisionCount]),[[fresh.id,3,3]]);
  promptDone.resolve();await Promise.all([first,second]);
  assert.equal(prompts,1);
  await f.reading.actions.loadTranscriptPage('s','before');
  assert.deepEqual(f.visible().map(m=>m.id),['early',fresh.id],'unmodified history can be legally paged again');
 });
}

test('same-text revision 2/2 cannot remain beside canonical revision 3/3',async t=>{
 const stale=deferred();const f=readingFixture(()=>stale.promise);
 mock(t,'abort',async()=>({}));await f.slice.abort();
 const old=f.get().messages[0];let prompts=0;
 mock(t,'prompt',async input=>{
  prompts++;
  f.set({messages:[{...old,id:input.messageId,activeRevision:3,revisionCount:3}]});
 });
 await f.slice.editUserMessage('old','same prompt');
 assert.equal(prompts,1,'display duplication is independent of request count in this fixture');
 assert.deepEqual(f.visible().filter(m=>m.content==='same prompt').map(m=>`${m.activeRevision}/${m.revisionCount}`),['3/3']);
});

test('ordinary append-only starts retain history and its in-flight page owner',async()=>{
 const stale=deferred();const f=readingFixture(()=>stale.promise);
 f.set({isRunning:false,runningSessions:{s:false}});
 const pending=f.reading.actions.loadTranscriptPage('s','before');
 const owner=f.get().transcriptViews.s.pageRequest;
 f.set({messages:[...f.get().messages,msg('next')],isRunning:true,runningSessions:{s:true}});
 assert.equal(f.get().transcriptViews.s.pageRequest,owner);
 stale.resolve({session:{id:'s',messages:[msg('earliest')],messageStart:0,hasMoreBefore:false}});await pending;
 assert.deepEqual(f.visible().map(m=>m.id),['earliest','early','old','reply','next']);
});

test('revision activation after navigating away updates only its retained owner and cache',async t=>{
 const f=fixture();const replacement=[msg('revision-user'),msg('revision-answer','assistant')];
 f.set({sessionHistory:{s:{messageStart:0,hasMoreBefore:false}}});
 let cached;
 f.runtime.cacheSessionTranscript=(id,messages,history)=>{cached={id,messages,history}};
 mock(t,'getSession',async()=>({session:{...page.session,messages:replacement}}));
 mock(t,'activateSessionRevisionById',async()=>{
  f.set({activeSessionId:'other',messages:[msg('other')],error:'other error',errorCode:'OTHER'});
  return {ok:true};
 });
 await f.slice.activateMessageRevision('old',0);
 assert.deepEqual(f.get().retainedTranscripts.s,replacement);
 assert.deepEqual(cached,{id:'s',messages:replacement,history:{messageStart:100,hasMoreBefore:true,contentLimited:true}});
 assert.equal(f.get().transcriptViews.s,undefined);
 assert.equal(f.get().messages[0].id,'other');
 assert.equal(f.get().error,'other error');assert.equal(f.get().errorCode,'OTHER');
});
for(const action of ['revision','withdraw','delete']){
 test(`${action}: authoritative commit invalidates the owning session even after navigation`,async t=>{
  const stale=deferred();const f=readingFixture(()=>stale.promise);
  f.set({isRunning:false,runningSessions:{s:false},sessionHistory:{s:{messageStart:0,hasMoreBefore:false}}});
  mock(t,'getSessionMessage',async()=>({message:msg('old')}));
  const pending=f.reading.actions.loadTranscriptPage('s','before');
  const other=f.get().transcriptViews.other;
  const leave=()=>f.set({activeSessionId:'other',messages:[msg('other-live')],subagentPanel:{sessionId:'s',searchRequestId:4}});
  mock(t,'activateSessionRevisionById',async()=>{leave();return {ok:true}});
  mock(t,'replaceSessionMessages',async()=>{leave()});
  mock(t,'deleteSessionMessage',async()=>{leave()});
  mock(t,'getSession',async()=>page);
  if(action==='revision')await f.slice.activateMessageRevision('old',1);
  else if(action==='withdraw')await f.slice.withdrawAssistantRound('old');
  else await f.slice.deleteMessage('old');
  assert.equal(f.get().transcriptViews.s,undefined);
  assert.equal(f.get().transcriptViews.other,other);
  assert.equal(f.get().subagentPanel,null);
  assert.equal(f.get().messages[0].id,'other-live');
  stale.resolve({session:{id:'s',messages:[msg('resurrected')],messageStart:0}});await pending;
  assert.equal(f.get().transcriptViews.s,undefined);
 });
}

for(const offline of [false,true]){
 test(`smart-stop truncation cancels pending history (${offline?'offline':'durable'})`,async t=>{
  const stale=deferred();const f=readingFixture(()=>stale.promise);
  const rows=[msg('prior'),msg('unanswered')];
  f.set({messages:rows,transcriptViews:{s:ordinary(rows)}});
  f.runtime.submittedComposerDrafts.set('s',{messageCountBeforeSend:1,draft:{text:'unanswered',fileReferences:[]}});
  mock(t,'getSession',async()=>({session:offline?null:{messages:rows}}));
  mock(t,'abort',async()=>({}));mock(t,'replaceSessionMessages',async()=>({}));
  const pending=f.reading.actions.loadTranscriptPage('s','before');
  await f.slice.abort();
  stale.resolve({session:{id:'s',messages:rows,messageStart:0}});await pending;
  assert.deepEqual(f.visible().map(m=>m.id),['prior']);
  assert.equal(f.get().composerPrefill.text,'unanswered');
 });
}

test('confirmed smart-stop truncation retires reads even if navigation overtakes its acknowledgement',async t=>{
 const stale=deferred();const f=readingFixture(()=>stale.promise);
 const rows=[msg('prior'),msg('unanswered')];
 f.set({messages:rows,transcriptViews:{s:ordinary(rows)}});
 f.runtime.submittedComposerDrafts.set('s',{messageCountBeforeSend:1,draft:{text:'unanswered',fileReferences:[]}});
 mock(t,'getSession',async()=>({session:{messages:rows}}));
 mock(t,'abort',async()=>({}));
 mock(t,'replaceSessionMessages',async()=>{f.set({activeSessionId:'other',messages:[msg('other-live')]})});
 const pending=f.reading.actions.loadTranscriptPage('s','before');
 await f.slice.abort();
 assert.equal(f.get().transcriptViews.s,undefined);
 stale.resolve({session:{id:'s',messages:rows,messageStart:0}});await pending;
 assert.equal(f.get().transcriptViews.s,undefined);
 assert.equal(f.get().messages[0].id,'other-live');
 assert.equal(f.get().composerPrefill,undefined);
});

test('deleting a failed follow-up never pairs its outcome with the previous successful reply',async t=>{
 const f=fixture();const previous=f.get().messages;
 const failure={status:'failed',turnId:'second',finishedAt:Date.now()};
 f.set({messages:[...previous,msg('continue'),{...msg('error','assistant'),error:{code:'MODEL_ERROR'}}],
  latestTurnResults:{s:failure,other:failure},sessionOutcomes:{s:'failed',other:'completed'}});
 mock(t,'deleteSessionMessage',async()=>({ok:true,deletedCount:2}));
 mock(t,'getSession',async()=>({session:{...page.session,messages:previous}}));
 await f.slice.deleteMessage('continue');
 assert.deepEqual(f.get().messages,previous);
 assert.deepEqual(f.get().latestTurnResults,{other:failure});
 assert.deepEqual(f.get().sessionOutcomes,{other:'completed'});
 assert.ok(!f.writes.some(s=>s.messages===previous && s.latestTurnResults.s));
});

test('deleting history or a single reply preserves the current failure',async t=>{
 const f=fixture(),failure={status:'failed',turnId:'second',finishedAt:Date.now()};
 const latest=[msg('continue'),msg('partial','assistant')];
 f.set({messages:[...f.get().messages,...latest],latestTurnResults:{s:failure},sessionOutcomes:{s:'failed'}});
 mock(t,'deleteSessionMessage',async()=>({ok:true}));
 mock(t,'getSession',async()=>({session:{...page.session,messages:latest}}));
 await f.slice.deleteMessage('old');assert.equal(f.get().latestTurnResults.s,failure);
 mock(t,'getSession',async()=>({session:{...page.session,messages:latest.slice(0,1)}}));
 await f.slice.deleteMessage('partial');assert.equal(f.get().latestTurnResults.s,failure);
 assert.equal(f.get().sessionOutcomes.s,'failed');
});

test('a rejected deletion or a newer result during deletion keeps the applicable outcome',async t=>{
 const f=fixture(),failure={status:'failed',turnId:'first',finishedAt:Date.now()};
 const newer={...failure,turnId:'second'};
 f.set({latestTurnResults:{s:failure},sessionOutcomes:{s:'failed'}});
 mock(t,'getSession',async()=>({session:{...page.session,messages:f.get().messages}}));
 mock(t,'deleteSessionMessage',async()=>{throw Error('busy')});
 await f.slice.deleteMessage('old');assert.equal(f.get().latestTurnResults.s,failure);
 api.deleteSessionMessage=async()=>{f.set({latestTurnResults:{s:newer},sessionOutcomes:{s:'completed'}})};
 await f.slice.deleteMessage('old');assert.equal(f.get().latestTurnResults.s,newer);
 assert.equal(f.get().sessionOutcomes.s,'completed');
});

test('paged revision sends the live branch identity, never a prefix, and refreshes once',async t=>{
 const f=fixture(),calls=[];
 f.set({messages:[msg('prefix'),{...msg('old'),revisionRootId:'family'}]});
 mock(t,'activateSessionRevisionById',async input=>{calls.push(input);return {ok:true}});
 mock(t,'getSession',async (id,options)=>{assert.equal(options.conversationLimit,10);assert.ok(options.contentLimit);return page});
 await Promise.all([f.slice.activateMessageRevision('old',2),f.slice.activateMessageRevision('old',2)]);
 assert.deepEqual(calls,[{sessionId:'s',rootUserId:'family',expectedRootMessageId:'old',revisionIndex:2}]);
 assert.deepEqual(f.get().messages,page.session.messages);
 assert.equal(f.get().sessionHistory.s.messageStart,100);
});

test('withdraw restores only the canonical question and reloads a bounded page',async t=>{
 const f=fixture(),calls=[];
 f.set({messages:[{...msg('old'),content:'clipped',displayTruncated:true},msg('reply','assistant')]});
 mock(t,'getSessionMessage',async(id,target)=>({message:{...msg(target),command:'original command'}}));
 mock(t,'replaceSessionMessages',async(...args)=>calls.push(args));
 mock(t,'getSession',async(id,options)=>{assert.equal(options.conversationLimit,10);return page});
 await f.slice.withdrawAssistantRound('old');
 assert.deepEqual(calls,[['s',[],'old']]);
 assert.deepEqual(f.get().composerPrefill,{sessionId:'s',onlyWhenEmpty:true,text:'original command',fileReferences:[]});
 assert.deepEqual(f.get().messages,page.session.messages);
 assert.equal(f.get().sessionHistory.s.hasMoreBefore,true);
});

test('withdraw refuses a stale, clipped, attached or changed question before mutation',async t=>{
 let calls=0;
 mock(t,'replaceSessionMessages',async()=>{calls++});
 for(const patch of [{id:'other'},{displayTruncated:true},{attachments:[{}]},{sessionMessage:{}},null]){
  const f=fixture();
  mock(t,'getSessionMessage',async()=>{
   if(!patch) f.set({messages:[...f.get().messages,msg('next')]});
   return {message:{...msg('old'),...patch}};
  });
  await assert.rejects(f.slice.withdrawAssistantRound('old'));
  assert.equal(f.get().isRunning,false);
 }
 assert.equal(calls,0);
});

test('late revision page cannot overwrite a newer turn or its cache',async t=>{
 const f=fixture(),ready=deferred(),read=deferred();
 mock(t,'activateSessionRevisionById',async()=>({ok:true}));
 mock(t,'getSession',async()=>{ready.resolve();return read.promise});
 const action=f.slice.activateMessageRevision('old',1);
 await ready.promise;
 f.set({runningSessions:{s:true},messages:[msg('next')]});
 read.resolve(page);await action;
 assert.equal(f.get().messages[0].id,'next');assert.deepEqual(f.cached,[]);
});

test('smart stop after reload requires the full question before undoing a clipped row',async t=>{
 const f=fixture(),row={...msg('question'),content:'preview',displayTruncated:true};
 f.set({messages:[row],runningSessions:{s:true},isRunning:true});
 mock(t,'abort',async()=>({}));
 mock(t,'getSession',async()=>({session:{messages:[row]}}));
 mock(t,'getSessionMessage',async()=>({message:{...msg('question'),content:'complete original'}}));
 let cut;
 mock(t,'replaceSessionMessages',async(...args)=>{cut=args});
 await f.slice.abort();
 assert.equal(f.get().composerPrefill.text,'complete original');
 assert.deepEqual(cut,['s',[],undefined,{targetUserId:'question',expectedTailIds:['question']}]);
});

test('smart stop pages only through empty replies, preserving the structured draft',async t=>{
 const f=fixture(),rows=[msg('question'),{...msg('empty','assistant'),content:''}];
 const draft={text:'question',fileReferences:[{name:'note',path:'note'}]};
 f.runtime.submittedComposerDrafts.set('s',{messageCountBeforeSend:0,draft});
 f.set({messages:rows,runningSessions:{s:true},isRunning:true});
 mock(t,'abort',async()=>({}));
 const reads=[];
 mock(t,'getSession',async(id,options)=>{
  reads.push(options);
  return {session:options.messageBefore===10?{messages:rows.slice(0,1)}:{messages:rows.slice(1),messageStart:10,hasMoreBefore:true}};
 });
 let cut;
 mock(t,'replaceSessionMessages',async(...args)=>{cut=args});
 await f.slice.abort();
 assert.deepEqual(reads.map(o=>o.messageBefore),[undefined,10]);
 assert.ok(reads.every(o=>o.strictHistory&&o.messageLimit<=200&&o.contentLimit>0));
 assert.deepEqual(f.get().composerPrefill,{sessionId:'s',...draft});
 assert.deepEqual(cut,['s',[],undefined,{targetUserId:'question',expectedTailIds:['question','empty']}]);
});

test('smart stop cannot remove a replacement draft while the safety probe awaits',async t=>{
 const f=fixture(),rows=[msg('question')];
 const next={messageCountBeforeSend:1,draft:{text:'new draft',fileReferences:[]}};
 f.runtime.submittedComposerDrafts.set('s',{messageCountBeforeSend:0,draft:{text:'question',fileReferences:[]}});
 f.set({messages:rows,runningSessions:{s:true},isRunning:true});
 mock(t,'abort',async()=>({}));
 mock(t,'getSession',async()=>{f.runtime.submittedComposerDrafts.set('s',next);return {session:{messages:rows}}});
 let cut=false;
 mock(t,'replaceSessionMessages',async()=>{cut=true});
 await f.slice.abort();
 assert.equal(cut,false);assert.equal(f.runtime.submittedComposerDrafts.get('s'),next);
 assert.equal(f.get().composerPrefill,undefined);
});
