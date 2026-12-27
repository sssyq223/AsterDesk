import {readFileSync} from 'node:fs';
import ts from 'typescript';
import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createTranscriptSlice}=await import('../src/stores/slices/transcript-slice.ts');
const {createSessionRuntime}=await import('../src/stores/runtime/session-runtime.ts');
const {mergePagedSessionMessages}=await import('../src/lib/session-transcript.ts');
const {api}=await import('../src/lib/api.ts');
const msg=(id,role='user',status='complete',n=0)=>({id,role,status,content:id,createdAt:new Date(1700000000000+n*1000).toISOString()});
function fixture(){
 const rows=[msg('request'),msg('reply','assistant','streaming',1),msg('tool','tool','streaming',2)];
 let state={activeSessionId:'s',sessions:[{id:'s'}],messages:rows,isRunning:true,runningSessions:{s:true},agentStatuses:{s:{isRunning:true,currentTurnId:'turn',turnStartedAt:1700000000000,activity:{phase:'waiting-model',since:1}}},latestTurnResults:{},pendingPermissions:[],sessionHistory:{s:{messageStart:500,hasMoreBefore:true}},transcriptViews:{s:{messages:rows,messageStart:490,hasMoreBefore:true}},retainedTranscripts:{s:rows},showToast:(...args)=>toasts.push(args)};
 const toasts=[],cached=[];let fullReads=0;
 const runtime={submittedComposerDrafts:new Map(),cacheSessionTranscript:(...args)=>cached.push(args),loadFullSessionMessages:async()=>{fullReads++;return rows;}};
 const access={get:()=>state,set:u=>{state={...state,...(typeof u==='function'?u(state):u)};}};
 const slice=createTranscriptSlice({...access,runtime,flushPendingSessionConfiguration:async()=>{}});
 return {get:()=>state,set:patch=>{state={...state,...patch};},slice,runtime,cached,toasts,fullReads:()=>fullReads,access};
}
test('confirmed stop settles timer/tool/edit signals without hydrating full history',async()=>{
 const f=fixture();api.abort=async()=>({});await f.slice.abort();const s=f.get();
 assert.equal(s.isRunning,false);assert.equal(s.runningSessions.s,false);assert.equal(s.agentStatuses.s.currentTurnId,undefined);assert.equal(s.agentStatuses.s.activity,undefined);assert.equal(s.agentStatuses.s.turnStartedAt,undefined);
 assert.equal(s.latestTurnResults.s.errorCode,'TURN_ABORTED');assert.equal(s.latestTurnResults.s.turnId,'turn');
 assert.equal(s.messages[1].status,'aborted');assert.equal(s.messages[2].status,'error');
 assert.equal(s.transcriptViews.s.messages[1].status,'aborted');assert.equal(s.retainedTranscripts.s[1].status,'aborted');
 assert.deepEqual(s.sessionHistory.s,{messageStart:500,hasMoreBefore:true});assert.equal(f.fullReads(),0);
});
test('failed stop does not pretend the host stopped',async()=>{
 const f=fixture();api.abort=async()=>{throw Error('host unavailable');};await f.slice.abort();
 assert.equal(f.get().isRunning,true);assert.equal(f.get().agentStatuses.s.currentTurnId,'turn');assert.equal(f.get().messages[1].status,'streaming');assert.equal(f.toasts.length,1);assert.equal(f.fullReads(),0);
});
test('stopping a background session does not stop the newly selected session',async()=>{
 const f=fixture();let resolve;api.abort=()=>new Promise(r=>resolve=r);const pending=f.slice.abort();
 f.set({activeSessionId:'other',messages:[msg('other')],isRunning:true,runningSessions:{s:true,other:true}});resolve({});await pending;
 assert.equal(f.get().isRunning,true);assert.equal(f.get().runningSessions.other,true);assert.equal(f.get().runningSessions.s,false);assert.equal(f.get().messages[0].id,'other');assert.equal(f.get().agentStatuses.s.activity,undefined);
});
test('a new queued turn is not settled by the old abort acknowledgement',async()=>{
 const f=fixture();let resolve;api.abort=()=>new Promise(r=>resolve=r);const pending=f.slice.abort();
 f.set({agentStatuses:{s:{isRunning:true,currentTurnId:'new-turn',activity:{phase:'waiting-model'}}}});resolve({});await pending;
 assert.equal(f.get().isRunning,true);assert.equal(f.get().agentStatuses.s.currentTurnId,'new-turn');assert.equal(f.get().latestTurnResults.s,undefined);
});
test('page merges discard old cached history but preserve streaming tail',()=>{
 const old=msg('old','user','complete',0),first=msg('first','user','complete',10),answer=msg('answer','assistant','streaming',11),tail=msg('tail','assistant','streaming',12);
 assert.deepEqual(mergePagedSessionMessages([first,answer],[old,first,answer,tail]).map(x=>x.id),['first','answer','tail']);
});
test('full and paged reads cannot share promises or overwrite the newest displayed page',async()=>{
 const f=fixture();f.set({runningSessions:{},agentStatuses:{},retainedTranscripts:{}});const runtime=createSessionRuntime(f.access),requests=[];
 api.getSession=(id,options)=>new Promise(resolve=>requests.push({id,options,resolve}));
 const full=runtime.loadSessionDetail('s');const page=runtime.loadSessionDetail('s',{conversationLimit:10});const again=runtime.loadSessionDetail('s',{conversationLimit:10});
 assert.notEqual(full,page);assert.equal(page,again);assert.equal(requests.length,2);
 requests[1].resolve({session:{messages:[msg('recent')],messageStart:500,hasMoreBefore:true}});await page;
 requests[0].resolve({session:{messages:[msg('old'),msg('recent')],messageStart:0,hasMoreBefore:false}});await full;
 assert.deepEqual(runtime.sessionTranscriptCache.get('s').map(x=>x.id),['recent']);assert.equal(runtime.sessionHistoryCache.get('s').messageStart,500);
});

test('undo of an unanswered paged request preserves unseen history and the reading window',async()=>{
 const f=fixture();const old=msg('old'),oldReply=msg('oldReply','assistant','complete',1),prior=msg('prior','assistant','complete',2),request=msg('new','user','complete',3);
 f.set({messages:[prior,request],retainedTranscripts:{s:[prior,request]},transcriptViews:{s:{messages:[prior,request],messageStart:500,hasMoreBefore:true}}});
 f.runtime.submittedComposerDrafts.set('s',{messageCountBeforeSend:1,draft:{text:'new',fileReferences:[]}});
 let rewritten,readCache;
 f.runtime.loadFullSessionMessages=async(id,cache)=>{readCache=cache;return [old,oldReply,prior,request];};
 api.abort=async()=>({});api.replaceSessionMessages=async(...args)=>{rewritten=args;};
 await f.slice.abort();
 assert.equal(readCache,false,'full safety reads must not pollute the paged cache');
 assert.deepEqual(rewritten,['s',[],undefined,{targetUserId:'new',expectedTailIds:['new']}]);
 assert.deepEqual(f.get().messages.map(x=>x.id),['prior']);
 assert.deepEqual(f.get().sessionHistory.s,{messageStart:500,hasMoreBefore:true});
 assert.equal(f.get().composerPrefill.text,'new');
 assert.equal(f.get().latestTurnResults.s.errorCode,'TURN_ABORTED');
});

test('the actual transcript latch releases stopped turns but accepts a different new turn',async()=>{
 const source=readFileSync(new URL('../src/features/chat/transcript/ChatTranscript.tsx',import.meta.url),'utf8');
 const start=source.indexOf('  const confirmedAbort ='),end=source.indexOf('  const approvalPending',start);
 assert.ok(start>=0&&end>start);
 const code=ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
// The slice below now delegates the final decision to the extracted helper, so
// the test injects the real implementation instead of stubbing the predicate.
const { advanceTranscriptTurnLatch, resolveTranscriptRunning, transcriptHasLiveTurn } = await import(
  "../src/lib/transcript-live-turn.ts"
);
const run=new Function('latestTurnResult','runtimeTurnId','isRunning','agentActivity','runtimeTurnLatchRef','request','readingWindow','resolveTranscriptRunning','transcriptHasLiveTurn','runtimeReported','messages','advanceTranscriptTurnLatch','sessionId','manualCompactionSince','manualCompaction',code+'return transcriptRunning;');
const terminal={turnId:'old',status:'completed',errorCode:'TURN_ABORTED'};
const latch=()=>({current:{sessionId:'s',active:true,turnId:'old'}});
const decide=(...args)=>run(...args,resolveTranscriptRunning,transcriptHasLiveTurn,true,[],advanceTranscriptTurnLatch,'s',undefined,undefined);
assert.equal(decide(terminal,'old',false,{phase:'waiting-model'},latch(),{id:'request'},false),false);
assert.equal(decide(terminal,undefined,false,undefined,latch(),{id:'request'},false),false);
assert.equal(decide(terminal,'new',true,{phase:'waiting-model'},latch(),{id:'next'},false),true);
assert.equal(run(
 {turnId:'old',status:'completed'},undefined,true,{phase:'compacting'},
 {current:{sessionId:'s',active:false,turnId:'old'}},{id:'request'},false,
 resolveTranscriptRunning,transcriptHasLiveTurn,true,[],advanceTranscriptTurnLatch,'s',1000,{requestedAt:1000},
),false,'manual compaction must not reopen the settled conversational turn');
});

test('Stop preserves admitted delegates and their permissions but not an unstarted Task',async(t)=>{
  const f=fixture(), denied=[];
  const child={requestId:'child',sessionId:'s',parentToolCallId:'task'};
  const root={requestId:'root',sessionId:'s'};
  const task={...msg('task','tool','streaming'),toolName:'Task',toolCallId:'task',toolResult:{details:{delegationId:'d',status:'running'}}};
  const rows=[...f.get().messages,task,{...msg('child','tool','streaming'),parentToolCallId:'task'},
    {...msg('pending','tool','streaming'),toolName:'Task'}];
  f.set({messages:rows,retainedTranscripts:{s:rows},pendingPermissions:{s:[child,root]}});
  t.mock.method(api,'abort',async()=>({}));
  t.mock.method(api,'resolvePermission',async({requestId})=>{denied.push(requestId);});
  await f.slice.abort();
  assert.deepEqual(denied,['root']);
  assert.deepEqual(f.get().pendingPermissions.s,[child]);
  for(const view of [f.get().messages,f.get().retainedTranscripts.s]) {
    assert.deepEqual(view.slice(-3).map(row=>row.status),['streaming','streaming','error']);
  }
});
