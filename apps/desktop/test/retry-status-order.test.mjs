import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createEventsSlice}=await import('../src/stores/slices/events-slice.ts');
const {mergeCompactionMark}=await import('@asterdesk/shared');
function fixture(){
 let state={activeSessionId:'other',agentStatuses:{},runningSessions:{},sessionCompactions:{},sessionOutcomes:{},latestTurnResults:{},pendingPermissions:{},pendingAsks:{},refreshSessions:async()=>{},refreshQueuedPrompts:async()=>{}};
 const noop=()=>{};
 const slice=createEventsSlice({get:()=>state,set:u=>{state={...state,...(typeof u==='function'?u(state):u)};},runtime:{submittedComposerDrafts:new Map(),cacheBackgroundTranscriptEvent:noop},withoutRecordKey:(r,k)=>{const n={...r};delete n[k];return n;},withCompactionMark:mergeCompactionMark,flushPendingSessionConfiguration:async()=>{},triggerAutoTitleSummarization:async()=>{}});
 let ts=0;
 const emit=(event,turnId='turn',time=++ts)=>slice.handleAgentEvent({sessionId:'s',turnId,ts:time,event});
 const status=(attempt,extra={})=>({type:'status',status:{isRunning:true,currentTurnId:'turn',contextGeneration:1,activity:{phase:'retrying',attempt,since:attempt,retryDelayMs:1},...extra}});
 return {get:()=>state,emit,status};
}
test('all twenty retry counts reach the renderer, then terminal failure clears them',()=>{
 const f=fixture(); f.emit({type:'agent_start'});
 for(let attempt=1;attempt<=20;attempt++){
  f.emit(f.status(attempt));assert.equal(f.get().agentStatuses.s.activity.attempt,attempt);
  f.emit(f.status(attempt,{activity:{phase:'waiting-model',retryAttempt:attempt,since:attempt}}));
  assert.equal(f.get().agentStatuses.s.activity.retryAttempt,attempt);
 }
 f.emit({type:'error',error:{code:'PROVIDER_ERROR',message:'exhausted',details:{retryAttempt:20}}});
 assert.equal(f.get().agentStatuses.s.activity,undefined);
 assert.equal(f.get().runningSessions.s,false);
 f.emit({type:'agent_start'},'next');
 f.emit(f.status(1,{currentTurnId:'next'}),'next');
 assert.equal(f.get().agentStatuses.s.activity.attempt,1,'a new request has its own budget');
});
test('a late context checkpoint cannot resurrect retry one after exhaustion',()=>{
 const f=fixture();f.emit({type:'agent_start'});f.emit(f.status(20));
 f.emit({type:'error',error:{code:'PROVIDER_ERROR',message:'exhausted'}});
 f.emit(f.status(1,{contextGeneration:2,contextTokens:123}));
 assert.equal(f.get().agentStatuses.s.contextTokens,123,'durable context still updates');
 assert.equal(f.get().agentStatuses.s.activity,undefined);
 assert.equal(f.get().agentStatuses.s.currentTurnId,undefined);
 assert.equal(f.get().agentStatuses.s.isRunning,false);
});
test('out-of-order statuses never rewind the displayed retry count',()=>{
 const f=fixture();f.emit({type:'agent_start'},'turn',1);
 f.emit(f.status(12),'turn',100);
 f.emit(f.status(1),'turn',10);
 assert.equal(f.get().agentStatuses.s.activity.attempt,12);
 f.emit(f.status(1,{contextGeneration:2,contextTokens:321}),'turn',11);
 assert.equal(f.get().agentStatuses.s.contextTokens,321);
 assert.equal(f.get().agentStatuses.s.activity.attempt,12);
});

test('background compaction commits its ledger without restoring its cached retry phase',()=>{
 const f=fixture();f.emit({type:'agent_start'});f.emit(f.status(1));
 f.emit({type:'compaction_start',reason:'auto',background:true});
 f.emit(f.status(2,{contextGeneration:2,contextTokens:42}));
 f.emit(f.status(20,{contextGeneration:1}));
 f.emit({type:'error',error:{code:'PROVIDER_ERROR',message:'exhausted'}});
 f.emit({type:'compaction_end',reason:'auto',background:true,ok:true});
 assert.equal(f.get().agentStatuses.s.contextTokens,42);
 assert.equal(f.get().agentStatuses.s.activity,undefined);
 assert.equal(f.get().agentStatuses.s.isRunning,false);
});

test('an old turn checkpoint cannot replace a new turn activity',()=>{
 const f=fixture();f.emit({type:'agent_start'});f.emit(f.status(20));
 f.emit({type:'error',error:{code:'PROVIDER_ERROR',message:'exhausted'}});
 f.emit({type:'agent_start'},'next');
 f.emit(f.status(1,{currentTurnId:'next'}),'next');
 f.emit(f.status(20,{contextGeneration:2,contextTokens:56}),'turn');
 assert.equal(f.get().agentStatuses.s.currentTurnId,'next');
 assert.equal(f.get().agentStatuses.s.activity.attempt,1);
 assert.equal(f.get().agentStatuses.s.contextTokens,56);
});

test('confirmed abort is terminal evidence even when the sidecar end event is delayed',()=>{
 const f=fixture();f.emit({type:'agent_start'});f.emit(f.status(3));
 Object.assign(f.get().agentStatuses.s,{isRunning:false,currentTurnId:undefined,activity:undefined});
 f.get().runningSessions.s=false;
 f.get().latestTurnResults.s={turnId:'turn',status:'completed',finishedAt:Date.now(),errorCode:'TURN_ABORTED'};
 f.emit(f.status(4));f.emit({type:'agent_start'});
 assert.equal(f.get().agentStatuses.s.activity,undefined);assert.equal(f.get().runningSessions.s,false);
 f.emit(f.status(4,{contextGeneration:2,contextTokens:88}));
 assert.equal(f.get().agentStatuses.s.contextTokens,88);assert.equal(f.get().agentStatuses.s.isRunning,false);
 f.emit({type:'agent_start'},'next');f.emit(f.status(1,{currentTurnId:'next'}),'next');
 assert.equal(f.get().runningSessions.s,true);assert.equal(f.get().agentStatuses.s.currentTurnId,'next');
});
test('TURN_ABORTED records a settled result rather than deleting the clock release signal',()=>{
 const f=fixture();f.emit({type:'agent_start'});f.emit(f.status(1));
 f.emit({type:'error',error:{code:'TURN_ABORTED',message:'stopped'}});
 assert.equal(f.get().latestTurnResults.s.errorCode,'TURN_ABORTED');assert.equal(f.get().latestTurnResults.s.turnId,'turn');
 assert.equal(f.get().agentStatuses.s.currentTurnId,undefined);
});


test('IPC-only failure is terminal evidence for late status and durable checkpoints',()=>{
 const f=fixture();f.emit({type:'agent_start'});f.emit(f.status(1));
 Object.assign(f.get().agentStatuses.s,{isRunning:false,currentTurnId:undefined,activity:undefined});
 f.get().runningSessions.s=false;
 f.get().latestTurnResults.s={turnId:'turn',status:'failed',finishedAt:Date.now(),errorCode:'PLAN_CONFIGURATION_BLOCKED'};
 f.emit(f.status(2));f.emit({type:'agent_start'});
 assert.equal(f.get().agentStatuses.s.activity,undefined);assert.equal(f.get().runningSessions.s,false);
 f.emit(f.status(3,{contextGeneration:2,contextTokens:99}));
 assert.equal(f.get().agentStatuses.s.contextTokens,99);assert.equal(f.get().agentStatuses.s.isRunning,false);
 f.emit({type:'agent_start'},'next');f.emit(f.status(1,{currentTurnId:'next'}),'next');
 assert.equal(f.get().runningSessions.s,true);assert.equal(f.get().agentStatuses.s.currentTurnId,'next');
});

test('image context follows installed checkpoint generations and unknown frames do not invent zero',()=>{
 const f=fixture();f.emit(f.status(1,{contextImageCount:6}));
 f.emit({type:'compaction_start',reason:'auto',background:true});
 f.emit(f.status(2,{contextGeneration:2,contextImageCount:0}));
 assert.equal(f.get().agentStatuses.s.contextImageCount,6,'candidate is staged with token ledger');
 f.emit({type:'compaction_end',reason:'auto',background:true,ok:true});
 assert.equal(f.get().agentStatuses.s.contextImageCount,0);
 f.emit(f.status(3,{contextGeneration:1,contextImageCount:6}));
 assert.equal(f.get().agentStatuses.s.contextImageCount,0,'old generations cannot revive unloaded images');
 f.emit(f.status(4,{contextGeneration:2}));
 assert.equal(f.get().agentStatuses.s.contextImageCount,undefined,'missing field is unknown in the same session');
 assert.equal(f.get().agentStatuses.other,undefined,'background status does not leak to the selected session');
});

test('failed compaction discards staged image counts',()=>{
 const f=fixture();f.emit(f.status(1,{contextImageCount:6}));
 f.emit({type:'compaction_start',reason:'auto',background:true});
 f.emit(f.status(2,{contextGeneration:2,contextImageCount:0}));
 f.emit({type:'compaction_end',reason:'auto',background:true,ok:false});
 assert.equal(f.get().agentStatuses.s.contextImageCount,6);
 assert.equal(f.get().agentStatuses.s.contextGeneration,1);
});


test('compaction commits display provenance with the new image/generation ledger, not the estimate',()=>{
 const f=fixture();
 const actual={contextTokens:80000,contextDisplayTokens:80000,contextUsageState:'actual',contextImageCount:6};
 const pending={contextTokens:15000,contextDisplayTokens:80000,contextUsageState:'awaiting',contextImageCount:0,contextGeneration:2};
 f.emit(f.status(1,actual));
 f.emit({type:'compaction_start',reason:'auto',background:true});
 f.emit(f.status(2,pending));
 assert.equal(f.get().agentStatuses.s.contextUsageState,'actual');
 f.emit({type:'compaction_end',reason:'auto',background:true,ok:true});
 assert.equal(f.get().agentStatuses.s.contextDisplayTokens,80000);
 assert.equal(f.get().agentStatuses.s.contextTokens,15000);
 assert.equal(f.get().agentStatuses.s.contextUsageState,'awaiting');
 assert.equal(f.get().agentStatuses.s.contextImageCount,0);
 assert.equal(f.get().agentStatuses.s.contextGeneration,2);
 f.emit(f.status(3,actual));
 assert.equal(f.get().agentStatuses.s.contextUsageState,'awaiting');
 f.emit({type:'error',error:{code:'TURN_ABORTED',message:'paused'}});
 assert.equal(f.get().agentStatuses.s.contextUsageState,'awaiting');
 f.emit({type:'agent_start'},'next');
 f.emit(f.status(1,{...pending,currentTurnId:'next',contextDisplayTokens:25000,contextUsageState:'actual'}),'next');
 assert.equal(f.get().agentStatuses.s.contextDisplayTokens,25000);
 assert.equal(f.get().agentStatuses.s.contextUsageState,'actual');
});
test('failed compaction never commits a staged display confirmation',()=>{
 const f=fixture();f.emit(f.status(1,{contextUsageState:'actual',contextDisplayTokens:80000}));
 f.emit({type:'compaction_start',reason:'auto',background:true});
 f.emit(f.status(2,{contextGeneration:2,contextUsageState:'awaiting',contextDisplayTokens:80000}));
 f.emit({type:'compaction_end',reason:'auto',background:true,ok:false});
 assert.equal(f.get().agentStatuses.s.contextUsageState,'actual');
 assert.equal(f.get().agentStatuses.s.contextGeneration,1);
});

test('settled compaction progress advances without reviving conversation or replacing its ledger',()=>{
 const f=fixture();f.emit({type:'agent_start'});
 const progress={version:1,id:'background',throughMessageId:'answer',phase:'running',attempt:1};
 f.emit(f.status(2,{contextTokens:999,compactionProgress:progress}));
 f.emit({type:'agent_end',messageIds:['answer']});
 const settled=f.get().agentStatuses.s;
 const preview={summary:'Readable before installation'};
 f.emit(f.status(1,{contextTokens:10,compactionProgress:{...progress,phase:'prepared',preview}}));
 assert.deepEqual(f.get().sessionCompactions.s[0].preview,preview);
 f.emit(f.status(1,{compactionProgress:{...progress,phase:'prepared'}}));
 assert.deepEqual(f.get().sessionCompactions.s[0].preview,preview,'durable echo retains live reader');
 assert.equal(f.get().sessionCompactions.s[0].phase,'prepared');
 assert.strictEqual(f.get().agentStatuses.s,settled,'progress-only frame leaves all settled status fields untouched');
 assert.equal(f.get().runningSessions.s,false);
 f.emit(f.status(1,{compactionProgress:progress}));
 assert.equal(f.get().sessionCompactions.s[0].phase,'prepared','late running cannot restart its clock');
 f.emit(f.status(1,{compactionProgress:{...progress,phase:'interrupted'}}));
 assert.equal(f.get().sessionCompactions.s[0].preview,undefined,'interruption invalidates reader');
 f.emit(f.status(1,{compactionProgress:{...progress,phase:'prepared',preview}}));
 assert.equal(f.get().sessionCompactions.s[0].preview,undefined,'late preview cannot revive interruption');
});

test('old-turn progress bypasses status timestamps but never changes new-turn activity',()=>{
 const f=fixture();f.emit({type:'agent_start'},'turn',1);
 const progress={version:1,id:'old-background',throughMessageId:'answer',phase:'running',attempt:1};
 f.emit(f.status(2,{compactionProgress:progress}),'turn',2);
 f.emit({type:'agent_end',messageIds:['answer']},'turn',3);
 f.emit({type:'agent_start'},'next',4);
 f.emit(f.status(12,{currentTurnId:'next',contextTokens:555}),'next',100);
 const next=f.get().agentStatuses.s;
 f.emit(f.status(1,{contextTokens:1,compactionProgress:{...progress,phase:'prepared'}}),'turn',5);
 assert.equal(f.get().sessionCompactions.s[0].phase,'prepared');
 assert.strictEqual(f.get().agentStatuses.s,next);
 assert.equal(f.get().runningSessions.s,true);
 f.emit(f.status(1,{compactionProgress:{...progress,phase:'interrupted'}}),'turn',6);
 f.emit(f.status(1,{compactionProgress:{...progress,phase:'prepared'}}),'turn',7);
 assert.equal(f.get().sessionCompactions.s[0].phase,'interrupted','late preparation never revives cancellation');
 assert.strictEqual(f.get().agentStatuses.s,next);
});
