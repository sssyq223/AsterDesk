import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { assistantWorkLink, assistantWorkLinks, assistantWorkMeta, assistantWorkState, assistantWorkTitle, hasRunningAssistantWork } = await import('../src/lib/assistant-work-links.ts');
const { assistantWorkCardTitle } = await import('../src/lib/assistant-work-links.ts');
const { readSessionCollaboration } = await import('../electron/main/services/session-collaboration.ts');
const receipt={accepted:true,action:'send',messageId:'receipt-1',sessionId:'worker',status:'running'};
const message={role:'tool',toolName:'plugin_pi_session_orchestrator_SessionTask',toolArgs:{action:'send',kind:'task'},toolResult:{content:[{type:'text',text:JSON.stringify(receipt)}],details:receipt,isError:false}};

test('real SessionTask content/details receipt creates one link and survives JSON reload',()=>{
 const link=assistantWorkLink(JSON.parse(JSON.stringify(message)));
 assert.equal(link.messageId,'receipt-1');assert.equal(link.sessionId,'worker');
 assert.deepEqual(assistantWorkLink({...message,toolResult:{content:message.toolResult.content}}),link);
 assert.deepEqual(assistantWorkLink({...message,toolResult:JSON.stringify(message.toolResult)}),link);
 assert.deepEqual(assistantWorkLinks([{kind:'activity',items:[{message},{message}]}]),[link]);
});
test('queries, rejected/denied calls and malformed receipts never become task chips',()=>{
 for(const altered of [{toolArgs:{action:'list'}},{toolResult:{...receipt,accepted:false}},{toolResult:{...receipt,messageId:''}},{toolResult:{isError:true,details:receipt}},{toolStatus:'denied'},{status:'error'},{toolResult:'not JSON'}])assert.equal(assistantWorkLink({...message,...altered}),undefined);
 assert.equal(assistantWorkLink({...message,toolArgs:{action:'spawn',title:'Review'}}).title,'Review');
});
test('only exact durable receipt controls state, never idle or another task completion',()=>{
 assert.equal(assistantWorkState({status:'completed',result:{messageId:'other',status:'completed'},recentExchanges:[]},'receipt-1'),'unknown');
 for(const status of ['queued','running','completed','failed','cancelled','interrupted'])assert.equal(assistantWorkState({result:{messageId:'receipt-1',status},recentExchanges:[]},'receipt-1'),status === 'completed' ? 'returned' : status);
});
test('durable read restores older tasks with one narrow Host lookup, no live worker read',async()=>{
 for(const status of ['queued','running','completed','failed','cancelled','interrupted']){
  const calls=[];
  const host={call:async(method,args)=>{calls.push([method,args]);return {message:{id:'receipt-1',targetSessionId:'worker',targetTitle:'Document check',status,content:'private instructions',result:'private report'}};}};
  const summary=await readSessionCollaboration(host,{call(){throw Error('must not query newest turn');}},'worker','receipt-1');
  assert.equal(assistantWorkState(summary,'receipt-1'),status === 'completed' ? 'returned' : status);
  assert.equal(JSON.stringify(summary).includes('private'),false);
  assert.deepEqual(calls,[['session.collaboration.message',{messageId:'receipt-1'}]]);
 }
});
test('wrong session and deleted receipt fail closed',async()=>{
 await assert.rejects(()=>readSessionCollaboration({call:async()=>({message:{targetSessionId:'other'}})},null,'worker','receipt-1'),/does not belong/);
 await assert.rejects(()=>readSessionCollaboration({call:async()=>({})},null,'worker','receipt-1'),/does not belong/);
});
test('assistant-only task entry, retained tabs and scoped-memory rules remain wired',()=>{
 const root=new URL('../../../',import.meta.url);
 const dialog=readFileSync(new URL('../src/components/AssistantPersonaDialog.tsx',import.meta.url),'utf8');
 assert.equal((dialog.match(/role="tabpanel"/g)||[]).length,5);
 assert.ok(dialog.includes('id="assistant-panel-voice"'));
 assert.ok(dialog.includes('node.tabIndex !== -1'));assert.ok(dialog.includes('ArrowRight'));
  const prompt=readFileSync(new URL('packages/agent-runtime/src/assistant-prompt.ts',root),'utf8');
  assert.ok(prompt.includes('not incidental keyword matches'));assert.ok(prompt.includes('rely on the linked work card'));assert.ok(prompt.includes('verify key assumptions against actual source files'));
});

test('assistantWorkMeta extracts concise project and model labels without duplicating the title', () => {
  assert.equal(assistantWorkMeta('Review plan', { projectPath: 'D:\\AsterDesk', modelId: 'gpt-5.6-sol' }), 'AsterDesk · gpt-5.6-sol');
  assert.equal(assistantWorkMeta('评审方案（gpt-5.6-sol）', { projectPath: 'D:/AsterDesk/', modelId: 'gpt-5.6-sol' }), 'AsterDesk');
  assert.equal(assistantWorkMeta('AsterDesk 评审（gpt-5.6-sol）', { projectPath: 'D:/AsterDesk', modelId: 'gpt-5.6-sol' }), undefined);
  assert.equal(assistantWorkMeta('Review plan', {}), undefined);
});

test('exact running receipt reports waiting_permission only for the matching turn', async () => {
  const f = retryFixture();
  f.live.pendingToolConfirmations = 1;
  const waiting = await f.read('receipt-1');
  assert.equal(waiting.status, 'waiting_permission');
  assert.equal(waiting.activity, undefined);
  assert.equal(assistantWorkState(waiting, 'receipt-1'), 'waiting_permission');
  f.live.currentTurnId = 'other-turn';
  const unrelated = await f.read('receipt-1');
  assert.equal(unrelated.status, 'running');
  assert.equal(assistantWorkState(unrelated, 'receipt-1'), 'running');
});


test('reused workers keep independent receipt titles and legacy fallbacks', () => {
 const tool = (messageId, title) => ({toolName:'plugin_pi_session_orchestrator_SessionTask',status:'success',toolArgs:{action:'send',title},toolResult:{details:{accepted:true,sessionId:'worker',messageId,title:'Old worker title'}}});
 const old = assistantWorkLink(tool('old', 'Inspect document'));
 const next = assistantWorkLink(tool('next', 'Prepare confirmation checklist'));
 assert.equal(assistantWorkTitle(old, 'Renamed worker', 'Renamed worker'), 'Inspect document');
 assert.equal(assistantWorkTitle(next, 'Inspect document', 'Inspect document'), 'Prepare confirmation checklist');
 assert.equal(old.sessionId,next.sessionId);
 assert.notEqual(old.messageId,next.messageId);
 const legacy = assistantWorkLink(tool('legacy', undefined));
 assert.equal(assistantWorkTitle(legacy, 'Summary title', 'Session title'), 'Summary title');
 assert.equal(assistantWorkTitle(legacy, undefined, 'Session title'), 'Session title');
 assert.equal(assistantWorkTitle(legacy), '已安排工作');
});

test('unnamed task summaries come from original text and never mutable model identities', () => {
 const link = assistantWorkLink({...message, toolArgs:{action:'send',text:'  整理 Windows 常用快捷键\n完成后通知我。  '}});
 assert.equal(link.taskText, '整理 Windows 常用快捷键\n完成后通知我。');
 assert.equal(assistantWorkCardTitle(link, 'cn:model-id', 'model-id', ['model-id']), '整理 Windows 常用快捷键 完成后通知我。');
 assert.equal(assistantWorkCardTitle({...link,taskTitle:'Explicit name'}), 'Explicit name');
 assert.equal(assistantWorkCardTitle({...link,taskText:'😀'.repeat(70)}), '😀'.repeat(64)+'…');
 const legacy = {...link,taskText:undefined};
 assert.equal(assistantWorkCardTitle(legacy, 'cn:model-id', 'model-id', ['model-id']), undefined);
 assert.equal(assistantWorkCardTitle(legacy, 'Old task', 'model-id', ['model-id']), 'Old task');
 assert.equal(assistantWorkCardTitle({...link,taskText:'\u202e\u0000'}, undefined, undefined), undefined);
 assert.equal(assistantWorkLink({...message, toolArgs:{action:'send',text:{bad:true}}}).taskText, undefined);
});


function retryFixture() {
 const message={id:'receipt-1',targetSessionId:'worker',targetTitle:'Test',status:'running',turnId:'turn-1'};
 const live={sessionId:'worker',isRunning:true,currentTurnId:'turn-1',pendingToolConfirmations:0,activity:{phase:'retrying',since:1,attempt:2,error:{code:'NETWORK_ERROR',message:'private transport details'}}};
 const summary={sessionId:'worker',title:'Test',status:'running',observedAt:'now',currentTask:{messageId:message.id,status:'running',turnId:'turn-1'},recentExchanges:[]};
 const calls=[];
 const host={call:async(method)=>{calls.push(method);return method==='session.collaboration.message'?{message}:summary;}};
 const sidecar={call:async(method,args)=>{assert.equal(method,'agent.getStatus');assert.deepEqual(args,{sessionId:'worker'});return {status:live};}};
 return {message,live,summary,host,sidecar,calls,read:id=>readSessionCollaboration(host,sidecar,'worker',id)};
}
test('retry backoff and retry requests project the same minimal activity to status and exact cards',async()=>{
 const f=retryFixture();
 for(const activity of [{phase:'retrying',since:1,attempt:2,error:{message:'private transport details'}},{phase:'waiting-model',since:2,retryAttempt:2}]) {
  f.live.activity=activity;
  for(const id of [undefined,'receipt-1']) {
   const value=await f.read(id);
   assert.equal(value.status,'running');
   assert.deepEqual(value.activity,{state:'retrying',messageId:'receipt-1',turnId:'turn-1'});
   assert.equal(JSON.stringify(value).includes('private transport details'),false);
   if(id) assert.equal(assistantWorkState(value,id),'retrying');
  }
 }
});
test('normal runtime activity clears retry visibility without a new delivery',async()=>{
 const f=retryFixture();assert.ok((await f.read('receipt-1')).activity);
 for(const activity of [undefined,{phase:'thinking',since:3},{phase:'waiting-model',since:3},{phase:'waiting-model',since:3,retryAttempt:0},{phase:'tool',since:3}]) {
  f.live.activity=activity;
  assert.equal((await f.read()).activity,undefined);
  const value=await f.read('receipt-1');assert.equal(value.activity,undefined);assert.equal(assistantWorkState(value,'receipt-1'),'running');
 }
});
test('retry hints require the same running session and nonempty turn, never a permission wait',async()=>{
 for(const change of [{sessionId:'other'},{currentTurnId:'new-turn'},{currentTurnId:undefined},{isRunning:false},{pendingToolConfirmations:1}]) {
  const f=retryFixture();Object.assign(f.live,change);
  for(const id of [undefined,'receipt-1']) assert.equal((await f.read(id)).activity,undefined);
 }
 for(const turnId of [undefined,'']) {
  const f=retryFixture();f.message.turnId=turnId;f.summary.currentTask.turnId=turnId;f.live.currentTurnId=turnId;
  for(const id of [undefined,'receipt-1']) assert.equal((await f.read(id)).activity,undefined);
 }
 const f=retryFixture();f.live.pendingToolConfirmations=1;assert.equal((await f.read()).status,'waiting_permission');
});
test('queued and terminal receipt reads never consult the live runtime',async()=>{
 for(const status of ['queued','completed','failed','cancelled','interrupted']) {
  const f=retryFixture();f.message.status=status;f.summary.currentTask.status=status;
  let reads=0;f.sidecar.call=async()=>{reads++;return {status:f.live};};
  const value=await f.read('receipt-1');assert.equal(value.activity,undefined);assert.equal(assistantWorkState(value,'receipt-1'),status === 'completed' ? 'returned' : status);assert.equal(reads,0);
 }
});
test('general status does not attach retry to a settled or absent current task',async()=>{
 for(const status of ['queued','completed','failed','cancelled','interrupted']) {
  const f=retryFixture();f.summary.currentTask.status=status;assert.equal((await f.read()).activity,undefined);
 }
 const f=retryFixture();delete f.summary.currentTask;assert.equal((await f.read()).activity,undefined);
});
test('runtime read failure preserves durable outcomes and Host validation still fails closed',async()=>{
 const f=retryFixture();f.sidecar.call=async()=>{throw Error('runtime disconnected');};
 const value=await f.read('receipt-1');assert.equal(value.result.status,'running');assert.equal(value.activity,undefined);
 assert.equal((await f.read()).status,'running');
 assert.equal((await readSessionCollaboration(f.host,null,'worker','receipt-1')).activity,undefined);
 f.host.call=async()=>{throw Error('unauthorized');};await assert.rejects(f.read('receipt-1'),/unauthorized/);
});
test('card retry hint is bound to receipt and never overrides settled or paused outcomes',()=>{
 const activity={state:'retrying',messageId:'receipt-1',turnId:'turn-1'};
 for(const status of ['queued','completed','failed','cancelled','interrupted']) {
  assert.equal(assistantWorkState({result:{messageId:'receipt-1',status},activity,recentExchanges:[]},'receipt-1'),status === 'completed' ? 'returned' : status);
 }
 assert.equal(assistantWorkState({result:{messageId:'receipt-1',status:'completed',taskOutcome:{state:'paused'}},activity,recentExchanges:[]},'receipt-1'),'paused');
 assert.equal(assistantWorkState({result:{messageId:'receipt-1',status:'running'},activity:{...activity,messageId:'new-task'},recentExchanges:[]},'receipt-1'),'running');
});


test('returned reports are not acceptance or confirmation evidence, regardless of prose', () => {
 for (const text of ['Blocked: please answer these questions', 'Waiting for user confirmation', 'Review passed; accepted; completed']) {
  const summary = {sessionId:'worker',status:'completed',result:{messageId:'receipt-1',status:'completed',text},recentExchanges:[]};
  assert.equal(assistantWorkState(summary,'receipt-1'),'returned');
  assert.equal(summary.result.status,'completed'); // presentation never rewrites durable transport state
 }
});
test('stale and unrelated summary business hints cannot promote or pause an exact receipt', () => {
 const summary = {sessionId:'worker',status:'waiting_permission',
  currentTask:{messageId:'new-task',status:'completed',taskOutcome:{state:'paused'}},
  result:{messageId:'new-task',status:'completed',text:'Accepted after review'},
  recentExchanges:[{messageId:'receipt-1',status:'completed',preview:'Awaiting confirmation'}]};
 assert.equal(assistantWorkState(summary,'receipt-1'),'returned');
 assert.equal(assistantWorkState(summary,'missing'),'unknown');
 summary.recentExchanges[0].taskOutcome = {state:'paused'};
 assert.equal(assistantWorkState(summary,'receipt-1'),'paused');
 // An exact result wins over a conflicting historical summary row.
 summary.result = {messageId:'receipt-1',status:'completed'};
 assert.equal(assistantWorkState(summary,'receipt-1'),'returned');
});

test('hasRunningAssistantWork detects active delegated SessionTask workers and durable tasks', () => {
 assert.equal(hasRunningAssistantWork([message], { worker: true }), true);
 assert.equal(hasRunningAssistantWork([message], { worker: false }), false);
 assert.equal(hasRunningAssistantWork([message], { unrelated: true }), false);
 assert.equal(hasRunningAssistantWork(undefined, {}, [{ state: 'running' }]), true);
 assert.equal(hasRunningAssistantWork(undefined, {}, [{ state: 'dispatching' }]), true);
 assert.equal(hasRunningAssistantWork(undefined, {}, [{ state: 'cancelling' }]), false);
 assert.equal(hasRunningAssistantWork(undefined, {}, [{ state: 'completed' }]), false);
});

test('scheduled dispatch work pills set keepCompleted while ordinary SessionTask calls do not', () => {
 assert.equal(assistantWorkLink(message).keepCompleted, undefined);
 const explicit = assistantWorkLink({
  ...message,
  toolArgs: { action: 'spawn', title: 'Scheduled audit', scheduled: true },
  toolResult: JSON.stringify({ accepted: true, action: 'spawn', sessionId: 'worker', messageId: 'receipt-2', scheduled: true }),
 });
 assert.equal(explicit.keepCompleted, true);
 const legacyScheduled = assistantWorkLink({
  ...message,
  id: 'task-notice:sched-1:started:0:pill',
 });
 assert.equal(legacyScheduled.keepCompleted, true);
});
