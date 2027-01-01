import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { AssistantTasks, FileTaskStore } = await import('../electron/main/services/assistant-tasks.ts');
function setup() {
  let data={version:2,tasks:[]},now=1000,api;
  const calls=[],reports=[],cancelled=[],receipts=new Map();
  const store={load:async()=>structuredClone(data),save:async value=>{data=structuredClone(value)}};
  const ports={now:()=>now,candidates:async()=>[],dispatch:async(task,key)=>{
    calls.push({key,selected:task.selectedSessionId});
    if(!receipts.has(key))receipts.set(key,{sessionId:task.selectedSessionId || 'worker',messageId:key});
    return receipts.get(key);
  },outcome:async()=>({status:'running'}),report:async(task,key)=>{reports.push({key,state:task.state})},cancel:async(task,receipt)=>{cancelled.push(receipt)}};
  const reset=()=>api=new AssistantTasks(store,ports);reset();
  const create=extra=>api.create({sourceSessionId:'source',projectPath:'D:/project',title:'Task',objective:'Implement',acceptance:'Tests pass',...extra});
  return {get api(){return api},ports,store,calls,reports,cancelled,receipts,reset,create,advance:ms=>now+=ms,task:async()=> (await api.list('source'))[0]};
}
async function running(s,options){const task=await s.create(options);await s.api.tick();await s.api.tick();assert.equal((await s.task()).state,'running');return task;}
test('recurring evidence commits with rearm and outlives failed chat notices', async () => {
  const s = setup();
  const task = await s.create({ startAt: 2000, recurrence: { frequency: 'daily' } });
  s.advance(1000);
  await s.api.tick(); await s.api.tick();
  const { receipt } = await s.task();
  assert.ok(receipt);
  const result = 'Result for the first occurrence';
  s.ports.outcome = async () => ({ status: 'completed', summary: result, grantId: 'original' });
  let failures = 0, lookups = 0;
  s.ports.notifyChat = async () => { failures++; throw Error('offline'); };
  s.ports.verifyRuns = async (_, runs) => { lookups++; return runs.map(() => result); };
  const save = s.store.save;
  s.store.save = async next => {
    if (next.completedRuns?.length) throw Error('disk full');
    await save(next);
  };
  assert.match((await s.api.tick()).errors[0].error, /disk full/);
  assert.deepEqual((await s.task()).receipt, receipt);
  assert.equal((await s.store.load()).completedRuns, undefined);
  assert.equal(failures, 0);
  s.store.save = save;
  s.reset();
  s.advance(1800000);
  await s.api.tick();
  for (let n = 0; n < 5; n++) { s.advance(1800000); await s.api.tick(); }
  assert.equal(failures, 5);
  assert.equal(s.calls.length, 1);
  const saved = await s.store.load();
  assert.equal(saved.chatNotices?.length ?? 0, 0);
  assert.equal(saved.completedRuns.length, 1);
  assert.equal(JSON.stringify(saved.completedRuns).includes(result), false);
  assert.equal((await s.task()).receipt, undefined);
  assert.equal((await s.task()).completedRuns, undefined);
  s.reset();
  const query = { taskId: task.id, timeline: false, countOnly: false, offset: 0, limit: 5 };
  assert.deepEqual(await s.api.status('other', query), { task: null });
  assert.equal((await s.api.status('source', { ...query, taskId: undefined })).completedRuns, undefined);
  assert.equal(lookups, 0);
  assert.deepEqual((await s.api.status('source', query)).completedRuns, [
    { occurrence: 0, attempt: 0, status: 'verified', receipt, summary: result },
  ]);
  assert.equal(lookups, 1);
  for (const patch of [{ taskId: 'other' }, { occurrence: 1 }, { eventIndex: -1 }, { digest: '' }]) {
    await save({ ...saved, completedRuns: [{ ...saved.completedRuns[0], ...patch }] });
    s.reset();
    await assert.rejects(s.task(), /Invalid assistant task run index/);
  }
  await save({ ...saved, completedRuns: [...saved.completedRuns, ...saved.completedRuns] });
  s.reset();
  await assert.rejects(s.task(), /Invalid assistant task run index/);
  delete saved.completedRuns;
  await save(saved);
  s.reset();
  assert.equal((await s.api.status('source', query)).completedRuns, undefined);
  assert.deepEqual(await s.store.load(), saved);
});

test('old recurring ledgers cannot seed a new progress report with the previous result',async()=>{
  for(const state of ['running','needs_confirmation','paused']) {
    const s=setup();await running(s,{reportAt:2000});
    const ledger=await s.store.load(),row=ledger.tasks[0];
    Object.assign(row,{state,occurrence:1,recurrence:{frequency:'daily'},startAt:1000,summary:'Previous result'});
    if(state==='paused')row.pausedState='running';
    await s.store.save(ledger);s.reset();
    const reports=[];s.ports.report=async report=>reports.push(report);
    s.advance(1000);await s.api.tick('reports');
    assert.equal(reports.length,1);assert.equal(reports[0].state,state);
    assert.equal(reports[0].summary,undefined,'a new report must describe the current occurrence');
    s.reset();assert.equal((await s.task()).summary,undefined);
    assert.equal(s.calls.length,1);
  }
});
test('a completed worker needs a nonblank result before settlement, including after restart',async()=>{
 const s=setup();await running(s);
 const {receipt}=await s.task();
 for(const summary of [undefined,'','  \t\n ',null,42,' '.repeat(8000)+'outside the retained result']){
   s.ports.outcome=async()=>({status:'completed',summary});
   await s.api.settle(receipt);
   const pending=await s.task();
   assert.equal(pending.state,'needs_confirmation');
   assert.deepEqual(pending.receipt,receipt);
   assert.ok(pending.reason);
   assert.equal(pending.summary,undefined);
   s.reset();await s.api.tick();
   assert.deepEqual(await s.task(),pending);
 }
 assert.equal(s.calls.length,1);
 s.ports.outcome=async()=>({status:'completed',summary:'Recovered result'});
 await s.api.settle(receipt);
 assert.equal((await s.task()).state,'completed');
 assert.equal((await s.task()).summary,'Recovered result');
 assert.equal(s.calls.length,1);
});
test('work completion finishes the task directly and terminal tasks reject further controls',async()=>{
 const s=setup(),task=await running(s);
 s.ports.outcome=async()=>({status:'completed',summary:'tests passed'});
 await s.api.tick();assert.equal((await s.task()).state,'completed');assert.equal((await s.task()).summary,'tests passed');
 assert.equal(s.calls.length,1);assert.equal(s.calls[0].selected,undefined);
 await assert.rejects(s.api.confirm('source',task.id,{action:'cancel',note:'late'}),/terminal/);
 s.reset();await s.api.tick();assert.equal((await s.task()).state,'completed');assert.equal(s.calls.length,1);
});
test('existing context candidates require a choice and retain their session on dispatch',async()=>{
 const s=setup();s.ports.candidates=async()=>[{sessionId:'existing',projectPath:'D:/project',summary:'half implemented',reusable:true},{sessionId:'wrong',projectPath:'D:/other',summary:'other',reusable:true}];
 const task=await s.create();await s.api.tick();assert.equal((await s.task()).state,'needs_confirmation');assert.equal(s.calls.length,0);
 await assert.rejects(s.api.confirm('source',task.id,{action:'resume',sessionId:'wrong',note:'choose'}),/eligible/);
 await s.api.confirm('source',task.id,{action:'resume',sessionId:'existing',note:'reuse confirmed'});await s.api.tick();assert.equal((await s.task()).receipt.sessionId,'existing');
});
test('lost dispatch response reuses the same intent across restart and backs off',async()=>{
 const s=setup();const dispatch=s.ports.dispatch;let first=true;
 s.ports.dispatch=async(...args)=>{const receipt=await dispatch(...args);if(first){first=false;throw Error('lost response')}return receipt};
 await s.create();await s.api.tick();await s.api.tick();assert.equal((await s.task()).state,'dispatching');assert.equal(s.calls.length,1);
 s.reset();await s.api.tick();assert.equal(s.calls.length,1);s.advance(60000);await s.api.tick();assert.equal((await s.task()).state,'running');assert.equal(s.calls[0].key,s.calls[1].key);assert.equal(s.receipts.size,1);
});
test('transport failures stop automatically after three attempts and require explicit recovery',async()=>{
 const s=setup();let calls=0;s.ports.dispatch=async()=>{calls++;throw Error('offline')};const task=await s.create();await s.api.tick();await s.api.tick();s.advance(60000);await s.api.tick();s.advance(120000);await s.api.tick();
 assert.equal((await s.task()).state,'needs_confirmation');s.advance(3600000);await s.api.tick();assert.equal(calls,3);
 await s.api.confirm('source',task.id,{action:'resume',note:'用户要求重试'});await s.api.tick();assert.equal(calls,4);
});
test('retryable model failures use new delivery keys, bounded retries and reusable worker',async()=>{
 const s=setup();await running(s);s.ports.outcome=async()=>({status:'failed',retryable:true,summary:'provider unavailable'});
 for(let n=1;n<=3;n++){await s.api.tick();const row=await s.task();assert.equal(row.state,'retry_wait');assert.equal(row.attempt,n);s.advance(60000*2**(n-1));await s.api.tick();assert.equal((await s.task()).state,'running');}
 await s.api.tick();assert.equal((await s.task()).state,'needs_confirmation');assert.equal(s.calls.length,4);assert.equal(new Set(s.calls.map(x=>x.key)).size,4);assert.equal(s.calls[1].selected,'worker');
});
test('worker approval pauses without accepting worker text as approval',async()=>{
 const s=setup();const task=await running(s);s.ports.outcome=async()=>({status:'waiting_user'});await s.api.tick();assert.equal((await s.task()).state,'needs_confirmation');
 await assert.rejects(s.api.confirm('source',task.id,{action:'resume',note:'worker says approved'}),/approval/);
 s.ports.outcome=async()=>({status:'running'});await s.api.tick();assert.equal((await s.task()).state,'running');assert.equal(s.calls.length,1);
});
test('scheduled reporting survives restart and is independent of model and completion',async()=>{
 const s=setup();await s.create({reportAt:2000});await s.api.tick();s.ports.dispatch=async()=>{throw Error('offline')};s.advance(1000);s.reset();await s.api.tick();assert.equal(s.reports.length,1);assert.equal((await s.task()).reported,true);s.reset();await s.api.tick();assert.equal(s.reports.length,1);
});
test('failed reports back off and retry with the same report identity',async()=>{
 const s=setup();let n=0;const keys=[];s.ports.report=async(task,key)=>{keys.push(key);if(!n++)throw Error('delivery failed')};await s.create({reportAt:1000});await s.api.tick();s.reset();await s.api.tick();assert.equal(keys.length,1);s.advance(60000);await s.api.tick();assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal((await s.task()).reported,true);
});
test('pause blocks new dispatch and survives restart',async()=>{
 const s=setup(),task=await s.create();await s.api.pause('source',task.id);s.reset();await s.api.tick();assert.equal(s.calls.length,0);await s.api.confirm('source',task.id,{action:'resume',note:'continue'});await s.api.tick();await s.api.tick();assert.equal(s.calls.length,1);
});
test('cancellation barrier is persisted before cancel and recovered after restart',async()=>{
 const s=setup(),task=await running(s);await s.api.confirm('source',task.id,{action:'cancel',note:'stop'});assert.equal((await s.task()).state,'cancelling');s.reset();await s.api.tick();assert.equal((await s.task()).state,'cancelled');assert.equal(s.cancelled[0].messageId,s.calls[0].key);assert.equal(s.calls.length,1);
});
test('a lost dispatch is reconciled only by cancellation, even when paused before restart', async () => {
 const s=setup(), dispatch=s.ports.dispatch, task=await s.create();
 s.ports.dispatch=async (...args)=>{await dispatch(...args);throw Error('lost response')};
 await s.api.tick();await s.api.tick();await s.api.pause('source',task.id);
 await s.api.confirm('source',task.id,{action:'cancel',note:'stop'});
 assert.equal((await s.task()).state,'cancelling');
 s.ports.cancel=async (row,receipt)=>{
  assert.equal(row.dispatchKey,task.dispatchKey);assert.equal(receipt,undefined);
  return 'pending';
 };
 s.reset();assert.deepEqual((await s.api.tick()).errors,[]);s.advance(60000);assert.deepEqual((await s.api.tick()).errors,[]);
 assert.equal((await s.task()).state,'cancelling');
 await assert.rejects(s.api.confirm('source',task.id,{action:'resume',note:'continue'}));
 s.ports.cancel=async()=>{};s.reset();await s.api.tick();
 assert.equal((await s.task()).state,'cancelled');assert.equal(s.calls.length,1);
});
test('a pending cancellation survives repeated transport failures and ignores stale work success', async () => {
 const s=setup(), task=await running(s), {receipt}=await s.task();
 s.ports.outcome=async()=>({status:'completed',summary:'Finished work'});
 s.ports.cancel=async()=>{throw Error('unavailable')};
 await s.api.confirm('source',task.id,{action:'cancel',note:'stop'});
 for(const backoff of [60000,120000,240000]) {
  assert.equal((await s.api.tick()).errors.length,1);
  s.reset();assert.equal((await s.task()).state,'cancelling');
  s.advance(backoff);
 }
 s.ports.cancel=async()=>'pending';assert.deepEqual((await s.api.tick()).errors,[]);
 await s.api.settle(receipt);assert.equal((await s.task()).state,'cancelling');
 s.ports.cancel=async()=>{};s.reset();await s.api.tick();
 assert.equal((await s.task()).state,'cancelled');assert.equal((await s.task()).summary,undefined);
 assert.equal(s.calls.length,1);
});
test('legacy cancellation barriers cannot be resumed as dispatches after reopening',async()=>{
 for(const resumeState of ['dispatching','cancelling']) for(const paused of [true,false]) {
  const s=setup(), task=await s.create();await s.api.tick();
  const saved=await s.store.load(), row=saved.tasks[0];
  row.state='needs_confirmation';row.resumeState=resumeState;
  row.reason=resumeState==='dispatching'?'派工结果尚未确认，需先核对派工回执，不能声称已取消':'transport failure';
  if(paused) {row.pausedState=row.state;row.pausedReason=row.reason;row.state='paused';row.reason='paused'}
  await s.store.save(saved);s.reset();
  await assert.rejects(s.api.confirm('source',task.id,{action:'resume',note:'continue'}));
  await s.api.tick();assert.equal((await s.task()).state,'cancelled');assert.equal(s.calls.length,0);
  assert.deepEqual(s.cancelled,[undefined]);
 }
});
test('settlement observes one matching receipt, leaving other work and reports to the clock',async()=>{
 const s=setup();await running(s);const {receipt}=await s.task();
 const other=await s.create({reportAt:1000});let changes=0;
 s.ports.tickChanged=()=>changes++;
 s.ports.outcome=async()=>({status:'completed',summary:'Executor evidence'});
 assert.deepEqual(await s.api.activeReceipts('other'),[]);
 const active=await s.api.activeReceipts(receipt.sessionId);assert.deepEqual(active,[receipt]);
 active[0].messageId='mutated';assert.deepEqual(await s.api.activeReceipts(receipt.sessionId),[receipt]);
 await s.api.settle({...receipt,messageId:'previous'});await s.api.settle({...receipt,sessionId:'other'});
 assert.equal((await s.task()).state,'running');assert.equal(changes,0);
 await Promise.all([s.api.settle(receipt),s.api.settle(receipt)]);
 const [first,second]=await s.api.list('source');
 assert.equal(first.state,'completed');assert.equal(first.summary,'Executor evidence');
 assert.deepEqual(await s.api.activeReceipts(receipt.sessionId),[]);
 assert.deepEqual(second,other);assert.equal(s.calls.length,1);assert.deepEqual(s.reports,[]);assert.equal(changes,1);
});
test('settlement honors pause, transport backoff and old attempts on a reused worker',async()=>{
 const s=setup(), task=await running(s), {receipt}=await s.task();
 s.ports.outcome=async()=>{throw Error('offline')};
 await s.api.pause('source',task.id);assert.deepEqual((await s.api.settle(receipt)).errors,[]);
 assert.deepEqual(await s.api.activeReceipts(receipt.sessionId),[]);
 await s.api.confirm('source',task.id,{action:'resume',note:'continue'});
 assert.equal((await s.api.settle(receipt)).errors[0].taskId,task.id);
 s.reset();assert.deepEqual((await s.api.settle(receipt)).errors,[]);
 assert.deepEqual(await s.api.activeReceipts(receipt.sessionId),[]);
 s.advance(60000);s.ports.outcome=async()=>({status:'failed',retryable:true});await s.api.settle(receipt);
 assert.equal((await s.task()).state,'retry_wait');s.advance(60000);await s.api.tick();
 const next=(await s.task()).receipt;assert.equal(next.sessionId,receipt.sessionId);assert.notEqual(next.messageId,receipt.messageId);
 s.ports.outcome=async()=>({status:'completed',summary:'Latest result'});await s.api.settle(receipt);
 assert.equal((await s.task()).state,'running');await s.api.settle(next);
 assert.equal((await s.task()).summary,'Latest result');
 assert.deepEqual(await s.api.activeReceipts(receipt.sessionId),[]);
});
test('failed ledger write leaves original state and prevents dispatch',async()=>{
 const s=setup();s.store.save=async()=>{throw Error('disk full')};await assert.rejects(s.create(),/disk full/);assert.deepEqual(await s.api.list('source'),[]);await s.api.tick();assert.equal(s.calls.length,0);
});
test('file ledger survives reopening, keeps evidence and fails closed on corruption',async()=>{
 assert.ok(process.env.PI_SCRATCH_DIR,'PI_SCRATCH_DIR required for test artifacts');const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'assistant-task-test-'));
 try{const path=join(dir,'tasks.json'),s=setup();let api=new AssistantTasks(new FileTaskStore(path),s.ports);const task=await api.create({sourceSessionId:'source',projectPath:'D:/project',title:'Test',objective:'Implement',acceptance:'Test'});api=new AssistantTasks(new FileTaskStore(path),s.ports);assert.equal((await api.list('source'))[0].id,task.id);assert.equal(JSON.parse(await readFile(path,'utf8')).version,2);await writeFile(path,'{broken');await assert.rejects(new AssistantTasks(new FileTaskStore(path),s.ports).list('source'));}
 finally{await rm(dir,{recursive:true,force:true})}
});
test('concurrent creates and ticks are serialized',async()=>{
 const s=setup();await Promise.all([s.create(),s.create()]);await Promise.all([s.api.tick(),s.api.tick(),s.api.tick()]);assert.equal((await s.api.list('source')).length,2);assert.equal(s.calls.length,2);
});

test('pause and resume preserve transport recovery states',async()=>{
 const s=setup(),task=await running(s);s.ports.outcome=async()=>({status:'completed',summary:'verified'});
 await s.api.pause('source',task.id);s.reset();await s.api.tick();assert.equal((await s.task()).state,'paused');
 await s.api.confirm('source',task.id,{action:'resume',note:'resume'});await s.api.tick();assert.equal((await s.task()).state,'completed');assert.equal((await s.task()).summary,'verified');
});
test('report retries replay a persisted snapshot even after task progress changes',async()=>{
 const s=setup(),reports=[];s.ports.report=async report=>{reports.push(report);if(reports.length===1)throw Error('receipt lost')};
 await s.create({reportAt:1000});await s.api.tick();await s.api.tick();assert.equal((await s.task()).state,'running');s.reset();s.advance(60000);await s.api.tick();assert.deepEqual(reports[0],reports[1]);assert.equal(reports[0].state,'pending');
});

test('dispatch-time busy conflict pauses immediately and allows explicit fresh-session recovery',async()=>{
 const f=setup();const dispatch=f.ports.dispatch;
 f.ports.candidates=async()=>[{sessionId:'old',projectPath:'D:/project',summary:'Context',reusable:true}];
 f.ports.dispatch=async()=>{throw Error('SESSION_BUSY: selected work session is busy')};
 const task=await f.create({initialSessionId:'old'});
 await f.api.tick();await f.api.tick();
 let current=(await f.api.list('source'))[0];
 assert.equal(current.state,'needs_confirmation');assert.equal(current.transportFailures,0);assert.equal(current.receipt,undefined);assert.match(current.reason,/变忙/);
 f.reset();f.ports.dispatch=dispatch;
 await f.api.confirm('source',task.id,{action:'resume',note:'Create a fresh session'});await f.api.tick();
 current=(await f.api.list('source'))[0];assert.equal(current.state,'running');assert.notEqual(current.receipt.sessionId,'old');
});
test('default work completes without dispatching review across restart', async () => {
 const s=setup(), task=await running(s);
 s.ports.outcome=async()=>({status:'waiting_user'});
 await s.api.tick();
 await assert.rejects(s.api.confirm('source',task.id,{action:'complete',note:'premature'}),/Unknown confirmation action/);
 s.ports.outcome=async()=>({status:'completed',summary:'Findings'});
 await s.api.tick();
 assert.equal((await s.task()).state,'completed');
 assert.equal((await s.task()).summary,'Findings');
 s.reset();
 s.ports.outcome=async()=>{throw Error('unexpected repeat poll')};
 assert.deepEqual((await s.api.tick()).errors,[]);
 assert.equal(s.calls.length,1);
});

test('legacy review tasks normalize to completed and strip retired fields', async () => {
 const s=setup();
 await s.store.save({version:1,tasks:[
  {id:'legacy-review',sourceSessionId:'source',projectPath:'D:/project',title:'Legacy',objective:'Implement',acceptance:'Tests',state:'reviewing',phase:'review',independentReview:true,workSummary:'done',dispatchKey:'legacy-review:0',createdAt:1000,updatedAt:1000,attempt:0,events:[{at:1000,state:'reviewing',note:'legacy'}]},
  {id:'legacy-accept',sourceSessionId:'source',projectPath:'D:/project',title:'Legacy accept',objective:'Implement',acceptance:'Tests',state:'needs_confirmation',phase:'work',independentReview:false,workSummary:'finished',receipt:{sessionId:'worker',messageId:'m1'},dispatchKey:'legacy-accept:0',createdAt:1000,updatedAt:1000,attempt:0,events:[{at:1000,state:'needs_confirmation',note:'legacy'}]},
 ]});
 s.reset();
 const rows=await s.api.list('source');
 for(const row of rows){
  assert.equal(row.state,'completed');assert.equal(row.phase,undefined);assert.equal(row.independentReview,undefined);assert.equal(row.workSummary,undefined);assert.equal(row.reviewSummary,undefined);
 }
 assert.equal(rows[0].summary,'done');assert.equal(rows[1].summary,'finished');
 const saved=await s.store.load();assert.equal(saved.version,2);
 await s.api.tick();assert.equal(s.calls.length,0);
});

test('failed work still needs a decision and terminal states reject acceptance', async () => {
 const s=setup(), task=await running(s);
 s.ports.outcome=async()=>({status:'failed',summary:'No result'});
 await s.api.tick();assert.equal((await s.task()).state,'needs_confirmation');assert.equal((await s.task()).reason,'No result');
 await assert.rejects(s.api.confirm('source',task.id,{action:'complete',note:'accepted'}),/Unknown confirmation action/);
 s.ports.outcome=async()=>({status:'completed',summary:'Findings'});
 await s.api.tick();assert.equal((await s.task()).state,'completed');
 const saved=await s.store.load();saved.tasks[0].state='cancelling';await s.store.save(saved);s.reset();
 await s.api.tick();assert.equal((await s.task()).state,'cancelled');
});

test('repeated blockers survive restart without event churn and a changed decision still arrives',async()=>{
 const s=setup();await running(s);
 for(const status of ['failed','interrupted','waiting_user']) {
  const note=status+' evidence';
  s.ports.outcome=async()=>({status,summary:note});
  await s.api.tick();const blocked=await s.task();
  assert.equal(blocked.state,'needs_confirmation');assert.equal(blocked.reason,note);
  s.reset();s.advance(3000);await s.api.tick();assert.deepEqual(await s.task(),blocked);
 }
 s.ports.outcome=async()=>({status:'completed',summary:'resolved'});
 await s.api.tick();assert.equal((await s.task()).summary,'resolved');assert.equal((await s.task()).state,'completed');
});

test('a due report snapshot freezes the completed summary and replays it on retry',async()=>{
 const s=setup(), reports=[];await running(s,{reportAt:2000});
 s.ports.report=async report=>{reports.push(report);if(reports.length===1)throw Error('lost acknowledgment')};
 s.ports.outcome=async()=>({status:'completed',summary:'old success'});
 s.advance(1000);await s.api.tick();
 // Observation runs before freezing: the finished turn completes the task and its summary is reported once.
 assert.equal(reports.length,1);assert.equal(reports[0].state,'completed');assert.equal(reports[0].summary,'old success');
 s.advance(60000);await s.api.tick();
 assert.deepEqual(reports[1],reports[0]);assert.equal((await s.task()).state,'completed');assert.equal((await s.task()).summary,'old success');
 assert.equal((await s.task()).reported,true);
});

test('a later persistence failure cannot hide a committed update for another task',async()=>{
 const s=setup();let changes=0;
 await s.create({initialSessionId:null});const other=await s.create({initialSessionId:null});
 s.ports.tickChanged=()=>{changes++};const save=s.store.save;
 // Both the transition and its transport-error record fail on a full disk.
 s.store.save=async ledger=>{
  const row=ledger.tasks.find(row=>row.id===other.id);
  if(row.state!=='pending'||row.transportFailures) throw Error('disk full');
  return save(ledger);
 };
 await assert.rejects(s.api.tick(),/disk full/);
 assert.equal(changes,1);s.reset();assert.equal((await s.task()).state,'dispatching');
});

test('failed task in needs_confirmation can be resumed with a fresh bounded dispatchKey <= 80 chars', async () => {
 const s = setup();
 const longId = 'a'.repeat(80);
 const created = await s.api.create({ sourceSessionId: 'assistant', projectPath: '/repo', title: 'Long', objective: 'Obj', acceptance: 'Acc', initialSessionId: null }, longId);
 assert.equal(created.id, longId);
 assert.ok(created.dispatchKey.length <= 80);
 s.ports.outcome = async () => ({ status: 'failed', summary: 'worker crashed', retryable: false });
 await s.api.tick(); // selecting -> dispatching
 await s.api.tick(); // dispatching -> running
 await s.api.tick(); // running -> needs_confirmation (failed)
 const stuck = (await s.api.list('assistant')).find(t => t.id === longId);
 assert.equal(stuck.state, 'needs_confirmation');
 const resumed = await s.api.confirm('assistant', longId, { action: 'resume', note: 'retry after failure' });
 assert.equal(resumed.state, 'dispatching');
 assert.equal(resumed.receipt, undefined);
 assert.equal(resumed.attempt, 1);
 assert.ok(resumed.dispatchKey.length <= 80);
 assert.notEqual(resumed.dispatchKey, created.dispatchKey);
});
