import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const {createAssistantController}=await import('../electron/main/services/assistant-controller.ts');
const {remoteAssistant}=await import('../electron/main/remote-assistant.ts');
const {readSessionCollaboration}=await import('../electron/main/services/session-collaboration.ts');
async function fixture(t, initialLedger) {
 const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'assistant-controller-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let time=100000,available=true,failGrant=false,seq=0,changes=0;const receipts=new Map(),grants=new Map(),messages=new Map(),sessions=[];const calls=[];
 const identities=new Set(Array.isArray(initialLedger?.sessions) ? initialLedger.sessions.filter(row=>row && typeof row.sessionId==='string').map(row=>row.sessionId) : []);
 for(const id of identities)sessions.push({id});
 if(initialLedger !== undefined){await mkdir(join(dir,"assistant"),{recursive:true});await writeFile(join(dir,"assistant","controller.json"),typeof initialLedger==='string'?initialLedger:JSON.stringify(initialLedger));}
 const host={async call(method,input){calls.push([method,input]);if(method==='assistant.reminderSeriesPolicies')return {policies:[]};if(method==='session.assistant.is')return {isAssistant:identities.has(input.sessionId)};if(method==='session.assistant.register'){identities.add(input.sessionId);return {registered:true}}if(method==='memory.assistantSessions')return {sessions:[{sessionId:'old',title:'Project',running:false}],hasMore:false};if(method==='projects.list')return {projects:[{path:dir}]};if(method==='session.create'){const session={id:'assistant',projectPath:dir};sessions.push(session);return {session}}if(method==='session.get')return {session:sessions.find(s=>s.id===input.id)};if(method==='session.list')return {sessions};if(method==='session.collaboration.result'||method==='session.collaboration.message')return {message:messages.get(input.messageId)};if(method==='session.collaboration.taskGrant.ownsReceipt')return {owned:[...receipts].some(([key,row])=>key.startsWith(input.grantId+':') && (!input.idempotencyKey || key===input.idempotencyKey) && row.messageId===input.messageId)};if(method==='session.collaboration.status')return {status:sessions.find(s=>s.id===input.sessionId)?.liveStatus??'idle'};throw Error(method)}};
 const sidecar={async call(method,{sessionId}){
  assert.equal(method,'agent.getStatus');return {status:sessions.find(row=>row.id===sessionId)?.live};
 }};
 const deps={dataDir:dir,host:()=>host,available:()=>available,now:()=>time,changed(){changes++},log(){},
  readReportStatus:(sessionId,messageId)=>{
   calls.push(['live',{sessionId,messageId}]);return readSessionCollaboration(host,sidecar,sessionId,messageId);
  },
  collaboration:{
   async drain(){calls.push(['drain'])},
   async settle(sessionId,turnId){calls.push(['settle',sessionId,turnId])},
   async createDesktopTaskGrant(source,{taskId,expiresAt,projectPath}){if(failGrant)throw Error('offline');if(!grants.has(taskId))grants.set(taskId,{id:taskId,taskId,sourceSessionId:source,projectPath:projectPath||dir,expiresAt,pluginId:'asterdesk.desktop-assistant'});return grants.get(taskId)},
   async dispatchTaskGrant(grant,input){
    if(!receipts.has(input.idempotencyKey)){
     seq++;const receipt={sessionId:input.sessionId||'worker-'+seq,messageId:'message-'+seq};
     receipts.set(input.idempotencyKey,receipt);
     messages.set(receipt.messageId,{
      id:receipt.messageId,sourceSessionId:grants.get(grant).sourceSessionId,targetSessionId:receipt.sessionId,
      pluginId:'asterdesk.desktop-assistant',kind:'task',status:'running',turnId:'turn-'+seq,
     });
     calls.push(['dispatch',input]);
    }
    return receipts.get(input.idempotencyKey);
   },
   async cancelDesktopTask(grant,receipt){calls.push(['cancel',grant]);if(receipt)messages.set(receipt.messageId,{...messages.get(receipt.messageId),status:'cancelled'})}}};
 let controller=createAssistantController(deps);if(initialLedger === undefined)await controller.open(dir);
 return {dir,calls,sessions,messages,receipts,grants,identities,collaboration:deps.collaboration,get changes(){return changes},get controller(){return controller},restart(){controller=createAssistantController(deps)},time(value){time=value},fail(value){failGrant=value},available(value){available=value},input:{requestId:'task1',sourceSessionId:'assistant',projectPath:dir,title:'项目任务',objective:'实现功能',acceptance:'测试通过',reportAt:110000}};
}
test('only the matching worker turn advances, and a paused receipt waits for resume', async t => {
 const f = await fixture(t);
 await f.controller.create(f.input);
 await f.controller.tick(); await f.controller.tick();
 await f.controller.create({...f.input,requestId:'second'});
 const message = f.messages.get('message-1');
 Object.assign(message,{status:'completed',result:'Ready for acceptance'});
 const first = async () => (await f.controller.snapshot()).tasks.find(task=>task.id==='task1');
 await f.controller.settle(message.targetSessionId,'older-turn');
 assert.equal((await first()).state,'running');
 await f.controller.control({id:'task1',action:'pause'});
 await f.controller.settle(message.targetSessionId,message.turnId);
 assert.equal((await first()).state,'paused');
 await f.controller.control({id:'task1',action:'resume'});
 await f.controller.settle(message.targetSessionId,message.turnId);
 assert.equal((await first()).state,'completed');
 assert.equal((await f.controller.snapshot()).tasks.find(task=>task.id==='second').state,'pending');
 assert.equal(f.receipts.size,1);
});

test('a ledger saved before the activation marker recovers even after grant expiry',async t=>{
 const f=await fixture(t);
 await f.controller.create(f.input);
 const path=join(f.dir,'assistant','controller.json');
 const state=JSON.parse(await readFile(path,'utf8'));
 state.version=2;
 delete state.registrations[0].activated;
 await writeFile(path,JSON.stringify(state));
 f.time(state.registrations[0].expiresAt+1);
 f.restart();
 await f.controller.control({id:'task1',action:'cancel'});
 await f.controller.tick();
 const {pending,tasks}=await f.controller.snapshot();
 assert.equal(pending.length,0);
 assert.equal(tasks.length,1);
 assert.equal(tasks[0].state,'cancelled');
 assert.equal(f.receipts.size,0);
});

test('assistant is projectless and restores the same identity without a hidden project',async t=>{
 const f=await fixture(t);
 const creates=f.calls.filter(([method])=>method==='session.create');
 assert.equal(creates.length,1);
 assert.equal(Object.hasOwn(creates[0][1],'projectPath'),false);
 const saved=JSON.parse(await readFile(join(f.dir,'assistant','controller.json'),'utf8'));
 assert.equal(saved.sessions.length,1);
 assert.equal(Object.hasOwn(saved.sessions[0],'projectPath'),false);
 const id=saved.primarySessionId;
 f.restart();
 const reopened=await f.controller.open();
 assert.equal(reopened.sessionId,id);
 assert.equal(f.calls.filter(([method])=>method==='session.create').length,1);
 assert.deepEqual(f.calls.filter(([method])=>method==='session.assistant.register').map(([,input])=>input),[{sessionId:id},{sessionId:id}]);
});
test('desktop task dispatch completes directly, records a report and does not duplicate registration',async t=>{
 const f=await fixture(t);let s=await f.controller.create(f.input);assert.equal(s.tasks.length,1);await f.controller.create(f.input);assert.equal(f.grants.size,1);
 await f.controller.tick();await f.controller.tick();await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'running');const work=s.tasks[0].receipt;
 f.messages.set(work.messageId,{...f.messages.get(work.messageId),status:'completed',result:'测试通过，产物已完成'});await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'completed');assert.equal(s.tasks[0].summary,'测试通过，产物已完成');assert.equal(f.receipts.size,1);
 f.time(111000);await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.reports.length,1);assert.equal(s.reports[0].summary,'测试通过，产物已完成');f.restart();await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'completed');assert.equal(s.reports.length,1);assert.equal(f.receipts.size,1);
});
test('offline registration recovers after deadline using persisted ID and reports once',async t=>{
 const f=await fixture(t);f.fail(true);let s=await f.controller.create(f.input);assert.equal(s.pending.length,1);assert.equal(s.tasks.length,0);f.restart();f.time(180000);f.fail(false);await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.pending.length,0);assert.equal(s.tasks.length,1);assert.equal(s.reports.length,1);await f.controller.create(f.input);assert.equal((await f.controller.snapshot()).tasks.length,1);
});
test('initial reuse choice is honored; paused task does not dispatch, cancellation survives restart',async t=>{
 const f=await fixture(t);f.sessions.push({id:'old',projectPath:f.dir,title:'已有开发上下文'});await f.controller.create({...f.input,sessionId:'old'});await f.controller.tick();let s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'dispatching');assert.equal(f.receipts.size,0);await f.controller.control({id:'task1',action:'pause'});await f.controller.tick();assert.equal(f.receipts.size,0);await f.controller.control({id:'task1',action:'resume'});await f.controller.tick();assert.equal((await f.controller.snapshot()).tasks[0].receipt.sessionId,'old');await f.controller.control({id:'task1',action:'cancel'});f.restart();await f.controller.tick();assert.equal((await f.controller.snapshot()).tasks[0].state,'cancelled');assert.equal(f.receipts.size,1);
});
test('corrupt controller ledger fails closed; cancelled pending registrations never restart',async t=>{
 const f=await fixture(t);f.fail(true);await f.controller.create(f.input);await f.controller.control({id:'task1',action:'cancel'});f.restart();f.fail(false);f.time(180000);await f.controller.tick();assert.equal((await f.controller.snapshot()).tasks.length,0);await writeFile(join(f.dir,'assistant','controller.json'),'{broken');f.restart();await assert.rejects(f.controller.snapshot());
});
test('request IDs reject payload conflicts and unregistered source sessions',async t=>{
 const f=await fixture(t);await f.controller.create(f.input);await assert.rejects(f.controller.create({...f.input,objective:'different'}),/编号/);await assert.rejects(f.controller.create({...f.input,requestId:'other',sourceSessionId:'untrusted'}),/个人助手会话/);
});

test('management status is scoped to a durable assistant identity and survives restart',async t=>{
 const f=await fixture(t);assert.equal(await f.controller.isAssistantSession('assistant'),true);assert.equal(await f.controller.isAssistantSession('worker'),false);
 await assert.rejects(f.controller.managementStatus('worker'),/PERMISSION_DENIED/);
 await f.controller.create(f.input);let status=await f.controller.managementStatus('assistant');assert.equal(status.tasks.length,1);assert.equal(status.tasks[0].id,'task1');assert.equal('objective' in status.tasks[0],false);assert.equal('registrations' in status,false);
 f.restart();assert.equal(await f.controller.isAssistantSession('assistant'),true);status=await f.controller.managementStatus('assistant');assert.equal(status.tasks.length,1);
 await writeFile(join(f.dir,'assistant','controller.json'),'{broken');f.restart();assert.equal(await f.controller.isAssistantSession('assistant'),true);assert.equal(await f.controller.isAssistantSession('worker'),false);await assert.rejects(f.controller.managementStatus('assistant'));
});

test('proposal lifecycle requires real user registration and survives restart',async t=>{
 const f=await fixture(t);const raw={projectPath:f.dir,title:'继续项目',objective:'完成用户指定的小功能',acceptance:'相关测试通过'};
 const result=await f.controller.proposeTask('assistant','call-one',raw);assert.equal(result.status,'awaiting_user_confirmation');
 assert.equal(f.grants.size,0);assert.equal((await f.controller.snapshot()).tasks.length,0);
 assert.deepEqual(await f.controller.proposeTask('assistant','call-one',raw),result);
 await assert.rejects(f.controller.proposeTask('assistant','call-one',{...raw,title:'替换内容'}));
 f.restart();const snap=await f.controller.snapshot();assert.equal(snap.proposals.length,1);
 const {createdAt,...input}=snap.proposals[0];
 await assert.rejects(f.controller.create({...input,objective:'不同目标'}));assert.equal(f.grants.size,0);
 await f.controller.create(input);await f.controller.create(input);assert.equal(f.grants.size,1);
 assert.equal((await f.controller.snapshot()).proposals.length,0);assert.equal((await f.controller.snapshot()).tasks.length,1);
 assert.equal((await f.controller.proposeTask('assistant','call-one',raw)).status,'registered');
});
test('proposal discard, identity and input checks do not grant authority',async t=>{
 const f=await fixture(t);const raw={projectPath:f.dir,title:'提案',objective:'工作',acceptance:'测试'};
 await assert.rejects(f.controller.proposeTask('worker','call',raw),/PERMISSION_DENIED/);
 await assert.rejects(f.controller.proposeTask('assistant','call',{...raw,sourceSessionId:'worker'}));
 await assert.rejects(f.controller.proposeTask('assistant','call',{...raw,reportAt:'tomorrow'}));
 const result=await f.controller.proposeTask('assistant','call',raw);const {createdAt,...input}=(await f.controller.snapshot()).proposals[0];
 await f.controller.control({id:result.proposalId,action:'cancel'});f.restart();
 assert.equal((await f.controller.snapshot()).proposals.length,0);await assert.rejects(f.controller.create(input));
 assert.equal((await f.controller.proposeTask('assistant','call',raw)).status,'cancelled');assert.equal(f.grants.size,0);
});

test('proposal pending registration is not reported as dispatched',async t=>{
 const f=await fixture(t);const raw={projectPath:f.dir,title:'提案',objective:'工作',acceptance:'测试'};
 await f.controller.proposeTask('assistant','retry-call',raw);const {createdAt,...input}=(await f.controller.snapshot()).proposals[0];
 f.fail(true);await f.controller.create(input);
 assert.equal((await f.controller.proposeTask('assistant','retry-call',raw)).status,'registering');
 assert.equal((await f.controller.managementStatus('assistant',{view:'pending'})).pending[0].status,'registering');
 assert.equal((await f.controller.snapshot()).tasks.length,0);assert.equal(f.grants.size,0);
 f.fail(false);f.time(180000);await f.controller.tick();
 assert.equal((await f.controller.proposeTask('assistant','retry-call',raw)).status,'registered');assert.equal(f.grants.size,1);
});
test('proposal backlog is bounded without starting work',async t=>{
 const f=await fixture(t);const raw={projectPath:f.dir,title:'提案',objective:'工作',acceptance:'测试'};
 for(let i=0;i<10;i++)await f.controller.proposeTask('assistant','bounded-'+i,raw);
 await assert.rejects(f.controller.proposeTask('assistant','overflow',raw),/待确认提案/);
 assert.equal((await f.controller.snapshot()).proposals.length,10);assert.equal(f.grants.size,0);
});

test('unchanged scheduler ticks do not notify; proposals and task transitions do',async t=>{
 const f=await fixture(t);const before=f.changes;await f.controller.tick();await f.controller.tick();assert.equal(f.changes,before);
 const raw={projectPath:f.dir,title:'事件提案',objective:'推进功能',acceptance:'测试通过'};await f.controller.proposeTask('assistant','event-call',raw);assert.ok(f.changes>before);
 const proposed=f.changes;await f.controller.tick();assert.equal(f.changes,proposed);
 const {createdAt,...input}=(await f.controller.snapshot()).proposals[0];await f.controller.create(input);const registered=f.changes;
 await f.controller.tick();assert.ok(f.changes>registered);await f.controller.tick();await f.controller.tick();const running=f.changes;
 await f.controller.tick();await f.controller.tick();assert.equal(f.changes,running);
 const snap=await f.controller.snapshot();const receipt=snap.tasks[0].receipt;f.messages.set(receipt.messageId,{...f.messages.get(receipt.messageId),status:'completed',result:'测试通过'});await f.controller.tick();assert.ok(f.changes>running);
});
test('pending registration cancellation publishes source-scoped state',async t=>{
 const f=await fixture(t);f.fail(true);await f.controller.create(f.input);const before=f.changes;
 const pending=(await f.controller.snapshot()).pending[0];assert.equal(pending.sourceSessionId,'assistant');
 await f.controller.control({id:'task1',action:'cancel'});assert.ok(f.changes>before);assert.equal((await f.controller.snapshot()).pending[0].cancelled,true);
});

test('parallel tasks keep independent reports and publish one refresh without chat progress',async t=>{
 const f=await fixture(t);
 for(const requestId of ['work','blocked','approval']) await f.controller.create({...f.input,requestId});
 await f.controller.tick();await f.controller.tick();
 const tasks=(await f.controller.snapshot()).tasks;
 const receipt=id=>tasks.find(row=>row.id===id).receipt;
 Object.assign(f.messages.get(receipt('work').messageId),{status:'completed',result:'work evidence'});
 Object.assign(f.messages.get(receipt('blocked').messageId),{status:'failed',error:'blocked by access'});
 const {sessionId,messageId}=receipt('approval');
 const live={sessionId,isRunning:true,currentTurnId:f.messages.get(messageId).turnId,pendingToolConfirmations:1};
 f.sessions.push({id:sessionId,live});
 const before=f.changes;f.time(110000);await f.controller.tick();
 const snapshot=await f.controller.snapshot();const byId=id=>snapshot.reports.find(row=>row.taskId===id);
 assert.equal(snapshot.reports.length,3);assert.equal(byId('work').summary,'work evidence');
 assert.equal(byId('blocked').reason,'blocked by access');assert.equal(byId('approval').state,'needs_confirmation');
 assert.equal(f.changes,before+1);assert.equal(f.calls.filter(([method])=>method==='drain').length,1);
 assert.deepEqual(f.calls.filter(([method])=>method==='live'),[['live',{sessionId,messageId}]]);
 f.restart();f.time(120000);await f.controller.tick();await f.controller.tick();
 assert.equal(f.changes,before+1);assert.deepEqual((await f.controller.snapshot()).reports,JSON.parse(JSON.stringify(snapshot.reports)));
 assert.equal(f.calls.some(([method])=>method==='session.appendMessage'),false);
 assert.equal(f.receipts.size,3);
 live.currentTurnId='unrelated';await f.controller.tick();
 assert.equal((await f.controller.snapshot()).tasks.find(row=>row.id==='approval').state,'running');
});

test('a verified pause cannot complete the task or trigger review',async t=>{
 const f=await fixture(t);await f.controller.create(f.input);
 const get=async()=>(await f.controller.snapshot()).tasks[0];
 await f.controller.tick();await f.controller.tick();const work=(await get()).receipt;
 const message=f.messages.get(work.messageId);
 Object.assign(message,{status:'completed',result:'older work success',taskOutcome:{state:'paused',note:'await user decision'}});
 await f.controller.tick();f.restart();await f.controller.tick();
 assert.equal((await get()).state,'needs_confirmation');assert.match((await get()).reason,/await user decision/);
 assert.equal((await get()).summary,undefined);assert.equal(f.receipts.size,1);
 await assert.rejects(f.controller.control({id:'task1',action:'complete'}),/未知任务操作/);
});

test('a delayed worker outcome cannot overwrite a newer blocker',async t=>{
 const f=await fixture(t);await f.controller.create(f.input);
 const get=async()=>(await f.controller.snapshot()).tasks[0];
 await f.controller.tick();await f.controller.tick();const work=(await get()).receipt;
 const message=f.messages.get(work.messageId);
 Object.assign(message,{status:'completed',result:'older work success'});
 await f.controller.tick();
 const done=await get();assert.equal(done.state,'completed');assert.equal(done.summary,'older work success');
 assert.equal(f.receipts.size,1);
 message.result='late success';message.taskOutcome={state:'paused',note:'late note'};f.time(120000);await f.controller.tick();const late=await get();assert.equal(late.state,'completed');assert.equal(late.summary,'older work success');
 assert.equal(f.receipts.size,1);
});

test('fresh settled receipts require the task owner, target, kind, desktop principal and grant',async t=>{
 for(const mismatch of [{sourceSessionId:'other'},{targetSessionId:'other'},{kind:'completion'},{pluginId:'other'},{grant:true}]) {
  const f=await fixture(t);await f.controller.create(f.input);await f.controller.tick();await f.controller.tick();
  const {receipt}=(await f.controller.snapshot()).tasks[0];
  Object.assign(f.messages.get(receipt.messageId),{status:'completed',result:'foreign evidence'},mismatch);
  if(mismatch.grant) f.receipts.clear();
  await f.controller.tick();const task=(await f.controller.snapshot()).tasks[0];
  assert.equal(task.workSummary,undefined);assert.equal(task.state,'running');assert.equal(task.transportFailures,1);
 }
});

test('bridge downtime saves every due snapshot without scheduling, resuming, or draining work',async t=>{
 const f=await fixture(t);await f.controller.create(f.input);await f.controller.create({...f.input,requestId:'paused'});
 await f.controller.control({id:'paused',action:'pause'});
 const before=f.changes;f.available(false);f.time(110000);await f.controller.tick();f.restart();await f.controller.tick();
 const snapshot=await f.controller.snapshot();assert.equal(f.changes,before+1);assert.equal(f.receipts.size,0);
 assert.deepEqual(snapshot.reports.map(row=>row.state).sort(),['paused','pending']);
 assert.equal(f.calls.some(([method])=>method==='drain'||method==='session.appendMessage'),false);
 f.available(true);await f.controller.tick();await f.controller.tick();
 assert.equal(f.receipts.size,1);assert.equal((await f.controller.snapshot()).reports.length,2);
});

test('recent history cannot displace a pending user decision from the panel',async t=>{
 const f=await fixture(t);await f.controller.create(f.input);await f.controller.tick();await f.controller.tick();
 const {receipt}=(await f.controller.snapshot()).tasks[0];
 Object.assign(f.messages.get(receipt.messageId),{status:'failed',error:'missing input'});
 await f.controller.tick();
 const file=join(f.dir,'assistant','tasks.json');const ledger=JSON.parse(await readFile(file,'utf8'));
 const current=ledger.tasks[0];
 for(let n=1;n<=101;n++) ledger.tasks.push({...current,id:'done-'+n,state:'completed',createdAt:current.createdAt+n});
 await writeFile(file,JSON.stringify(ledger));f.restart();
 const {tasks}=await f.controller.snapshot();assert.equal(tasks.length,100);
 assert.equal(tasks.find(row=>row.id==='task1')?.reason,'missing input');
 assert.equal(tasks.some(row=>row.id==='done-101'),true);
});

test('one assistant per environment regardless of selected project, including no project; survives restart',async t=>{
 const f=await fixture(t);const a=await f.controller.open();const b=await f.controller.open('not-a-project');assert.equal(a.sessionId,b.sessionId);assert.notEqual(a.projectPath,f.dir);f.restart();assert.equal((await f.controller.open()).sessionId,a.sessionId);assert.equal(f.calls.filter(([m])=>m==='session.create').length,1);
});
test('unified assistant refuses unspecified or unregistered task projects before authorization',async t=>{
 const f=await fixture(t);const {projectPath,...input}=f.input;await assert.rejects(f.controller.create(input),/项目目录/);await assert.rejects(f.controller.proposeTask('assistant','no-project',{title:'a',objective:'b',acceptance:'c'}),/项目目录/);const unknown=join(f.dir,'unknown');await mkdir(unknown);await assert.rejects(f.controller.create({...f.input,projectPath:unknown}),/项目/);assert.equal(f.grants.size,0);assert.equal((await f.controller.snapshot()).tasks.length,0);const status=await f.controller.managementStatus('assistant',{view:'projects'});assert.ok(status.projects.some(p=>p.path===f.dir));
});

test('session lookup is explicit metadata lookup, not automatic history reading or task completion',async t=>{
 const f=await fixture(t);await f.controller.managementStatus('assistant');
 assert.equal(f.calls.some(([m])=>m==='memory.assistantSessions'),false);
 const before=f.calls.length;const status=await f.controller.managementStatus('assistant',{sessionQuery:'Project',offset:20});
 assert.equal(status.sessionLookup.sessions[0].sessionId,'old');assert.deepEqual(Object.keys(status),['sessionLookup']);
 assert.deepEqual(f.calls.slice(before).find(([m])=>m==='memory.assistantSessions')[1],{sessionId:'assistant',sessionQuery:'Project',offset:20});
 assert.equal(f.calls.slice(before).some(([m])=>m==='session.get'||m==='session.history'),false);
 await assert.rejects(f.controller.managementStatus('worker',{sessionQuery:''}),/PERMISSION_DENIED/);
});

test('snapshot exposes the primary assistant identity after reload without creating sessions', async t => {
 const f=await fixture(t);
 const before=f.calls.filter(([method])=>method==='session.create').length;
 assert.equal((await f.controller.snapshot()).primarySessionId,'assistant');
 f.restart();
 assert.equal((await f.controller.snapshot()).primarySessionId,'assistant');
 assert.equal(f.calls.filter(([method])=>method==='session.create').length,before);
});
test('shared Git discovery finds an unregistered worktree and keeps its exact path through confirmation',async t=>{
 const f=await fixture(t);
 const git=(...args)=>execFileSync('git',['-C',f.dir,...args],{stdio:'pipe'});
 git('init');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','initial');
 const worktree=join(f.dir,'feature 工作树');git('worktree','add','-b','feature-test',worktree);
 const plain=await f.controller.managementStatus('assistant');assert.equal(plain.workspaceLookup,undefined);
 const status=await f.controller.managementStatus('assistant',{projectPath:f.dir});
 const found=status.workspaceLookup.worktrees.find(w=>w.branch==='feature-test');assert.ok(found);
 assert.equal(await realpath(found.path),await realpath(worktree));
 assert.equal(status.workspaceLookup.hasMore,false);
 const raw={projectPath:found.path,title:'Worktree inspection',objective:'Inspect only',acceptance:'Report findings'};
 await f.controller.proposeTask('assistant','worktree-call',raw);assert.equal(f.grants.size,0);
 let snap=await f.controller.snapshot();const {createdAt,...input}=snap.proposals[0];
 assert.equal(await realpath(input.projectPath),await realpath(worktree));
 const taskStatus=await f.controller.managementStatus('assistant',{view:'proposals'});assert.equal(taskStatus.proposals[0].projectPath,input.projectPath);
 await assert.rejects(f.controller.create({...input,projectPath:f.dir}));
 await f.controller.create(input);await f.controller.tick();await f.controller.tick();
 snap=await f.controller.snapshot();assert.equal(snap.tasks[0].state,'running');
 assert.equal(snap.tasks[0].projectPath,input.projectPath);assert.equal([...f.grants.values()][0].projectPath,input.projectPath);
 f.restart();assert.equal((await f.controller.snapshot()).tasks[0].projectPath,input.projectPath);
});

test('worktree proposals reject unrelated directories and revalidate removed worktrees at confirmation',async t=>{
 const f=await fixture(t);const git=(...args)=>execFileSync('git',['-C',f.dir,...args],{stdio:'pipe'});
 git('init');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','initial');
 const worktree=join(f.dir,'linked');git('worktree','add','-b','linked',worktree);
 const raw={projectPath:worktree,title:'Inspect',objective:'Read only',acceptance:'Findings'};
 const unrelated=join(f.dir,'unrelated');await mkdir(unrelated);
 await assert.rejects(f.controller.proposeTask('assistant','unrelated',{...raw,projectPath:unrelated}));
 await assert.rejects(f.controller.managementStatus('assistant',{projectPath:unrelated}));
 await assert.rejects(f.controller.managementStatus('worker',{projectPath:f.dir}),/PERMISSION_DENIED/);
 await f.controller.proposeTask('assistant','removed',raw);const {createdAt,...input}=(await f.controller.snapshot()).proposals[0];
 git('worktree','remove','--force',worktree);await mkdir(worktree);
 await assert.rejects(f.controller.create(input));assert.equal(f.grants.size,0);assert.equal(f.receipts.size,0);
});

test('first proposal confirmation selects reuse and proceeds directly to dispatch without a second choice',async t=>{
 const f=await fixture(t);f.sessions.push({id:'old',projectPath:f.dir,title:'Existing context'});
 const raw={projectPath:f.dir,title:'Continue',objective:'Continue existing work',acceptance:'Review evidence',sessionId:'old'};
 await f.controller.proposeTask('assistant','once',raw);
 const {createdAt,candidates,...input}=(await f.controller.snapshot()).proposals[0];
 input.independentReview=true;assert.equal(input.sessionId,'old');assert.equal(candidates.find(c=>c.sessionId==='old').reusable,true);assert.equal(f.grants.size,0);
 await f.controller.create(input);await f.controller.create(input);f.restart();
 await f.controller.tick();await f.controller.tick();let task=(await f.controller.snapshot()).tasks[0];
 assert.equal(task.state,'running');assert.equal(task.receipt.sessionId,'old');assert.equal(f.receipts.size,1);
 assert.equal(task.events.some(e=>e.state==='needs_confirmation'),false);
 await assert.rejects(f.controller.create({...input,sessionId:null}),/编号/);
 f.messages.set(task.receipt.messageId,{...f.messages.get(task.receipt.messageId),status:'completed',result:'Work done'});
 await f.controller.tick();await f.controller.tick();await f.controller.tick();task=(await f.controller.snapshot()).tasks[0];
 assert.equal(task.state,'completed');assert.equal(task.receipt.sessionId,'old');assert.equal(task.summary,'Work done');
});

test('user may choose new on the first card despite an assistant reuse recommendation',async t=>{
 const f=await fixture(t);f.sessions.push({id:'old',projectPath:f.dir,title:'Existing context'});
 await f.controller.proposeTask('assistant','override',{projectPath:f.dir,title:'Inspect',objective:'Inspect',acceptance:'Findings',sessionId:'old'});
 const {createdAt,candidates,...input}=(await f.controller.snapshot()).proposals[0];
 await f.controller.create({...input,sessionId:null});await f.controller.tick();await f.controller.tick();
 const task=(await f.controller.snapshot()).tasks[0];assert.equal(task.state,'running');assert.notEqual(task.receipt.sessionId,'old');assert.equal(task.initialSessionId,null);
});

test('invalid reuse is rejected before authority; a post-confirmation status change pauses without substitution',async t=>{
 const f=await fixture(t);const old={id:'old',projectPath:f.dir,title:'Context',liveStatus:'idle'};f.sessions.push(old);
 const raw={projectPath:f.dir,title:'Inspect',objective:'Inspect',acceptance:'Findings',sessionId:'old'};
 await f.controller.proposeTask('assistant','stale',raw);const {createdAt,candidates,...input}=(await f.controller.snapshot()).proposals[0];
 old.liveStatus='running';await assert.rejects(f.controller.create(input),/不可复用/);assert.equal(f.grants.size,0);
 old.liveStatus='idle';old.archivedAt='today';await assert.rejects(f.controller.create(input),/不可复用/);delete old.archivedAt;
 await assert.rejects(f.controller.create({...input,sessionId:'assistant'}),/不可复用/);
 old.projectPath=join(f.dir,'missing');await assert.rejects(f.controller.create(input),/不可复用/);old.projectPath=f.dir;
 await f.controller.create(input);old.liveStatus='running';f.restart();await f.controller.tick();await f.controller.tick();
 const task=(await f.controller.snapshot()).tasks[0];assert.equal(task.state,'needs_confirmation');assert.match(task.reason,/原选会话/);assert.equal(f.receipts.size,0);
});

test('a new-session choice does not stall even when several context candidates exist',async t=>{
 const f=await fixture(t);f.sessions.push({id:'one',projectPath:f.dir},{id:'two',projectPath:f.dir});
 await f.controller.create({...f.input,sessionId:null});await f.controller.tick();f.restart();await f.controller.tick();
 const task=(await f.controller.snapshot()).tasks[0];assert.equal(task.state,'running');assert.equal(task.initialSessionId,null);assert.equal(task.events.some(e=>e.state==='needs_confirmation'),false);
});

const identityLedger = (session = {sessionId:'assistant'}) => ({version:1,primarySessionId:'assistant',sessions:[session],registrations:[],reports:[]});

test('pathless version-1 identity loads without rewriting the ledger or granting ordinary chats assistant authority', async t => {
 const f=await fixture(t,identityLedger());
 const path=join(f.dir,'assistant','controller.json');
 const before=await readFile(path,'utf8'), metadata=await stat(path);
 assert.equal(await f.controller.isAssistantSession('ordinary'),false);
 assert.equal(await f.controller.isAssistantSession('assistant'),true);
 assert.deepEqual((await f.controller.snapshot()).sessions,[{sessionId:'assistant'}]);
 assert.deepEqual((await f.controller.managementStatus('assistant')).tasks,[]);
 await assert.rejects(f.controller.managementStatus('ordinary'),/PERMISSION_DENIED/);
 await assert.rejects(f.controller.proposeTask('ordinary','call',{title:'a',objective:'b',acceptance:'c'}),/PERMISSION_DENIED/);
 await f.controller.tick();
 f.sessions.push({id:'assistant'});
 assert.deepEqual(await f.controller.open(),{sessionId:'assistant',assistantSessionIds:['assistant']});
 f.restart();
 assert.equal(await f.controller.isAssistantSession('ordinary'),false);
 assert.equal(await f.controller.isAssistantSession('assistant'),true);
 assert.equal(await readFile(path,'utf8'),before);
 const after=await stat(path);assert.equal(after.mtimeMs,metadata.mtimeMs);assert.equal(after.ino,metadata.ino);
 assert.deepEqual(await readdir(join(f.dir,'assistant')),['controller.json']);
 assert.equal(f.calls.some(([method])=>method==='session.create'),false);
 assert.equal(f.changes,0);assert.equal(f.grants.size,0);
});


test('project-bound version-1 identities and task listing remain compatible alongside pathless identities', async t => {
 const f=await fixture(t);
 await f.controller.create(f.input);
 const path=join(f.dir,'assistant','controller.json');
 const ledger=JSON.parse(await readFile(path,'utf8'));
 ledger.sessions=[{sessionId:'assistant',projectPath:f.dir},{sessionId:'pathless'}];f.identities.add('pathless');
 const before=JSON.stringify(ledger,null,2);await writeFile(path,before);f.restart();
 assert.equal(await f.controller.isAssistantSession('ordinary'),false);
 assert.equal(await f.controller.isAssistantSession('assistant'),true);
 assert.equal(await f.controller.isAssistantSession('pathless'),true);
 assert.equal((await f.controller.snapshot()).tasks.length,1);
 assert.equal((await f.controller.managementStatus('assistant')).tasks[0].id,'task1');
 assert.deepEqual((await f.controller.managementStatus('pathless')).tasks,[]);
 assert.equal(await readFile(path,'utf8'),before);
});


test('provided invalid project paths and corrupt ledgers block scheduling without controlling Host identity queries', async t => {
 const invalid=[null,'',' \t\n',false,0,42,{},[]].map(projectPath=>identityLedger({sessionId:'assistant',projectPath}));
 invalid.push('{broken',null,{...identityLedger(),version:3},{...identityLedger(),sessions:{}},
  {...identityLedger(),registrations:{}},{...identityLedger(),reports:{}},{...identityLedger(),proposals:{}},
  identityLedger({projectPath:'some-project'}),identityLedger({sessionId:''}),identityLedger(null),
  {...identityLedger(),registrations:[{input:{sourceSessionId:'assistant'},expiresAt:190000}]},
  {...identityLedger(),registrations:[{input:{requestId:'task',sourceSessionId:'assistant'},expiresAt:'invalid'}]});
 for (const ledger of invalid) {
  const f=await fixture(t,ledger);const path=join(f.dir,'assistant','controller.json');const before=await readFile(path,'utf8');
  assert.equal(await f.controller.isAssistantSession('ordinary'),false);
  assert.equal(await f.controller.isAssistantSession('assistant'),f.identities.has('assistant'));
  await assert.rejects(f.controller.snapshot());
  assert.equal(await readFile(path,'utf8'),before);assert.ok(f.calls.every(([method])=>method==='session.assistant.is'));assert.equal(f.changes,0);
 }
});


test('pathless non-primary proposals require an explicit project before candidate lookup or persistence', async t => {
 const ledger=identityLedger();delete ledger.primarySessionId;
 const f=await fixture(t,ledger);const path=join(f.dir,'assistant','controller.json');const before=await readFile(path,'utf8');
 const raw={title:'Inspect',objective:'Read only',acceptance:'Findings'};
 await assert.rejects(f.controller.proposeTask('assistant','missing-project',raw),/Project task requires an explicit project directory/);
 assert.equal(f.calls.some(([method])=>method==='session.list'),false);
 assert.equal(await readFile(path,'utf8'),before);assert.equal(f.grants.size,0);
 const result=await f.controller.proposeTask('assistant','explicit-project',{...raw,projectPath:f.dir});
 assert.equal(result.status,'awaiting_user_confirmation');assert.equal(f.grants.size,0);
});


test('new assistant creation matches the pathless package contract without a synthetic workspace', async t => {
 const f=await fixture(t);
 const create=f.calls.find(([method])=>method==='session.create')[1];
 assert.deepEqual(create,{title:'个人助手',mode:'agent',permissionMode:'ask'});
 assert.deepEqual((await f.controller.snapshot()).sessions,[{sessionId:'assistant'}]);
 await assert.rejects(stat(join(f.dir,'assistant','workspace')),{code:'ENOENT'});
});


test('real session-launch resolver preserves ordinary and assistant policy with a pathless identity ledger', async t => {
 const {createSessionLaunchRuntime}=await import('../electron/main/runtime/session-launch.ts');
 const {capabilitiesFromModelConfig}=await import('@asterdesk/agent-runtime');
 const f=await fixture(t,identityLedger());
 const path=join(f.dir,'assistant','controller.json'), before=await readFile(path,'utf8');
 const provider={id:'fixture',name:'Fixture',enabled:true,authKind:'none',baseUrl:'http://127.0.0.1:1/v1',apiStyle:'openai-chat',models:[{id:'model',thinkingLevels:['off']}]};
 const shell={id:'bash',label:'Bash',dialect:'posix',available:true,isDefault:true};
 const calls=[];
 const runtime=createSessionLaunchRuntime({
  isAssistantSession:id=>f.controller.isAssistantSession(id),
  runtimeState:{host:{isAvailable:()=>true,async call(method){
   calls.push(method);
   if(method==='commandShells.list')return {configuredId:'bash',effective:shell,fallback:false,choices:[shell]};
   if(method==='plugins.list')return {plugins:[]};
   if(method==='providers.list')return {providers:[provider]};
   if(method==='providers.getSecret')return {};
   if(method==='agents.active')return {subagents:[]};
   if(method==='agents.disabledBuiltins')return {disabled:[]};
   if(method==='skills.active')return {skills:[]};
   if(method==='mcp.active')return {servers:[]};
   throw Error(`Unexpected launch host call: ${method}`);
  }}},
  logger:{app(){}},userMcp:{setRecords(){},toolsForProject:async()=>[]},
  plugins:{listLoaded:()=>[],getSkills:()=>[],getTools:()=>[],getAgentExtensions:()=>[]},
  sessionProjects:new Map(),dataDir:f.dir,vendorOAuth:{},
  modelsDevCatalog:{ensureLoaded:async()=>{},findModel:()=>undefined},
  getWorkspacePath:()=>null,pluginActiveInProject:()=>true,
  bindingForModel:(row,id)=>row.models.find(m=>m.id===id),modelsDevModelFor:()=>undefined,
  effectiveSubagentModelConfig:(_row,_id,modelConfig)=>({modelConfig,capabilities:capabilitiesFromModelConfig(modelConfig)}),
  normalizeThinkingLevel:()=> 'off',
 });
 const launch=id=>runtime.resolveAgentRuntimeLaunch(id,{providerId:'fixture',modelId:'model',mode:'agent'},{});
 const ordinary=(await launch('ordinary')).sidecarParams;
 assert.equal(ordinary.assistantCoordinator,false);
 assert.equal(ordinary.taskProgressEnabled,false);
 const assistant=(await launch('assistant')).sidecarParams;
 assert.equal(assistant.assistantCoordinator,true);
 assert.equal(assistant.taskProgressEnabled,false);
 assert.equal(assistant.allowSubagents,false);
 assert.equal(await readFile(path,'utf8'),before);
 // Corruption must not silently downgrade an assistant to ordinary execution rights.
 await writeFile(path,'{broken');f.restart();
 assert.equal((await launch('ordinary')).sidecarParams.assistantCoordinator,false);
 assert.equal((await launch('assistant')).sidecarParams.assistantCoordinator,true);
 await assert.rejects(f.controller.snapshot());
});

test('open fast-paths an already loaded primary assistant without stalling behind a slow tick', async t => {
 const f = await fixture(t);
 let releaseDrain;
 const drainStarted = new Promise(resolve => {
  const originalDrain = f.collaboration.drain;
  f.collaboration.drain = async () => {
   resolve();
   await new Promise(done => { releaseDrain = done; });
   return originalDrain();
  };
 });
 await f.controller.create({ requestId: 'slow-task', sourceSessionId: 'assistant', projectPath: f.dir, title: 'Slow', objective: 'Run', acceptance: 'Done' });
 await f.controller.tick();
 await f.controller.tick();
 const slowTick = f.controller.tick();
 await drainStarted;
 t.after(() => releaseDrain());
 const opened = await Promise.race([
  f.controller.open(),
  new Promise((_, reject) => setTimeout(() => reject(new Error('open blocked behind slow tick')), 500)),
 ]);
 assert.deepEqual(opened, { sessionId: 'assistant', assistantSessionIds: ['assistant'] });
 releaseDrain();
 await slowTick;
});

test('retired review choice is ignored on registration and tasks complete directly',async t=>{
 const f=await fixture(t);
 const raw={projectPath:f.dir,title:'Inspect',objective:'Read only',acceptance:'Report'};
 await assert.rejects(f.controller.proposeTask('assistant','choice',{...raw,independentReview:true}));
 await f.controller.proposeTask('assistant','choice',raw);
 const {createdAt,candidates,...input}=(await f.controller.snapshot()).proposals[0];
 assert.equal(f.grants.size,0);
 f.fail(true);await f.controller.create({...input,independentReview:true});f.restart();f.time(180000);f.fail(false);
 await f.controller.tick();await f.controller.tick();
 const task=(await f.controller.snapshot()).tasks[0];
 assert.equal(task.independentReview,undefined);
 const dispatch=f.calls.find(([name])=>name==='dispatch')[1];
 assert.match(dispatch.content,/任务：Inspect/);assert.doesNotMatch(dispatch.content,/独立评审/);
 f.messages.set(task.receipt.messageId,{...f.messages.get(task.receipt.messageId),status:'completed',result:'Findings'});
 await f.controller.tick();f.restart();await f.controller.tick();await f.controller.tick();
 assert.equal(f.receipts.size,1);
 const done=(await f.controller.snapshot()).tasks[0];
 assert.equal(done.state,'completed');assert.equal(done.summary,'Findings');
 assert.equal(JSON.parse(await readFile(join(f.dir,'assistant','tasks.json'),'utf8')).version,2);
});

test('offline registrations dispatch once after recovery and keep v2 ledgers', async t => {
 const f=await fixture(t);
 const version=async name=>JSON.parse(await readFile(join(f.dir,'assistant',name+'.json'),'utf8')).version;
 f.fail(true);await f.controller.create(f.input);
 assert.equal(await version('controller'),2);
 f.restart();f.fail(false);f.time(180000);await f.controller.tick();
 assert.equal(await version('controller'),2);
 assert.equal(await version('tasks'),2);
 await f.controller.tick(); // Wait for the dispatch receipt before cancelling.
 assert.equal(f.receipts.size,1);
 await f.controller.control({id:f.input.requestId,action:'cancel'});await f.controller.tick();
 assert.equal(await version('tasks'),2);
 assert.equal(f.receipts.size,1);
});

test('legacy offline registrations drop the retired review choice after upgrade', async t => {
 const f=await fixture(t);f.fail(true);await f.controller.create(f.input);
 const path=join(f.dir,'assistant','controller.json');
 const legacy=JSON.parse(await readFile(path,'utf8'));
 legacy.version=1;legacy.registrations[0].input.independentReview=true;
 await writeFile(path,JSON.stringify(legacy));f.restart();f.fail(false);f.time(180000);
 await f.controller.tick();await f.controller.tick();
 const task=(await f.controller.snapshot()).tasks[0];
 assert.equal(task.independentReview,undefined);
 assert.equal(f.receipts.size,1);
 f.messages.set(task.receipt.messageId,{...f.messages.get(task.receipt.messageId),status:'completed',result:'Done'});
 await f.controller.tick();await f.controller.tick();
 assert.equal((await f.controller.snapshot()).tasks[0].state,'completed');
 assert.equal(f.receipts.size,1);
 const saved=JSON.parse(await readFile(path,'utf8'));
 assert.equal(saved.version,2);
 assert.equal(saved.registrations.some(r=>r.input && 'independentReview' in r.input),false);
});

test('chat only projects receipts and proposals owned by the current assistant', async t => {
 const f=await fixture(t);
 const host={async call(method,{messageId}){
  assert.equal(method,'session.collaboration.message');
  return {message:{id:messageId,pluginId:messageId==='foreign'?'other':'pi.session-orchestrator',
   kind:'task',sourceSessionId:messageId==='unrelated'?'other':'assistant',targetSessionId:'worker',
   targetTitle:'Review',status:'completed',result:'private',content:'private',taskOutcome:{state:'paused',note:'private'}}};
 }};
 const api=remoteAssistant(f.controller,()=>host);
 await api.command({action:'open'});
 const {projectPath,title,objective,acceptance}=f.input;
 const {proposalId}=await f.controller.proposeTask('assistant','mobile',{projectPath,title,objective,acceptance});
 const chat=await api.chat({sessionId:'assistant',messageIds:['r','unrelated','foreign']});
 assert.deepEqual(chat.receipts,[{messageId:'r',sessionId:'worker',title:'Review',status:'completed',paused:true}]);
 assert.equal(chat.proposals[0].requestId,proposalId);
 assert.equal(typeof chat.proposals[0].createdAt,'number');
 assert.equal('sourceSessionId' in chat.proposals[0],false);
 await assert.rejects(api.chat({sessionId:'other',messageIds:[]}));
});

test('mobile uses the primary assistant, stored proposal and revision-protected reminder', async t => {
 const f=await fixture(t);
 const api=remoteAssistant(f.controller,()=>null);
 assert.deepEqual(await api.command({action:'open'}),{sessionId:'assistant'});
 const {projectPath,title,objective,acceptance}=f.input;
 const {proposalId}=await f.controller.proposeTask('assistant','mobile',{projectPath,title,objective,acceptance});
 const data=await api.snapshot();
 assert.equal(data.proposals[0].requestId,proposalId);
 assert.equal('sourceSessionId' in data.proposals[0],false);
 await api.command({action:'confirm',id:proposalId,independentReview:false});
 assert.equal((await api.snapshot()).proposals.length,0);
 await assert.rejects(api.command({action:'confirm',id:proposalId,independentReview:true}));
 const input={action:'createReminder',requestId:'phone-1',text:'Check results',dueAt:new Date(200000).toISOString()};
 await api.command(input);await api.command(input);
 const {reminders}=await api.snapshot();
 assert.equal(reminders.length,1);
 const {id,revision}=reminders[0];
 assert.equal('registrationKey' in reminders[0],false);
 await api.command({action:'updateReminder',id,revision,text:'Changed',dueAt:input.dueAt});
 await assert.rejects(api.command({action:'cancelReminder',id,revision}));
 await api.command({action:'cancelReminder',id,revision:revision+1});
 assert.equal((await api.snapshot()).reminders[0].state,'cancelled');

 // Recurring reminder create/update/clear + scheduled proposal confirm/reschedule/run_now.
 const recInput={action:'createReminder',requestId:'phone-rec-1',text:'Workout',dueAt:new Date(300000).toISOString(),recurrence:{frequency:'weekly',weekdays:[1,3,5]}};
 await api.command(recInput);
 const recurring=await api.snapshot();
 const recRow=recurring.reminders.find(r=>r.text==='Workout');
 const [offer]=recurring.reminderSeriesPolicies;
 assert.equal(offer.id,recRow.id);assert.equal(offer.revision,recRow.revision);
 assert.equal(offer.enabled,false);assert.equal(offer.policyRevision,0);
 assert.deepEqual(recRow.recurrence,{frequency:'weekly',weekdays:[1,3,5]});
 await api.command({action:'updateReminder',id:recRow.id,revision:recRow.revision,dueAt:new Date(400000).toISOString(),recurrence:null});
 const cleared=(await api.snapshot()).reminders.find(r=>r.id===recRow.id);
 assert.equal(cleared.recurrence,undefined);
 assert.equal(cleared.dueAt,400000);

 const {proposalId:schedProposal}=await f.controller.proposeTask('assistant','mobile-sched',{projectPath,title:'Scheduled build',objective,acceptance});
 const futureStart=500_000;
 await api.command({action:'confirm',id:schedProposal,startAt:futureStart});
 const schedTask=(await api.snapshot()).tasks.find(item=>item.title==='Scheduled build');
 assert.equal(schedTask.state,'scheduled');
 assert.equal(schedTask.canScheduleManage,true);
 assert.equal(schedTask.startAt,futureStart);
 const laterStart=600_000;
 await api.command({action:'reschedule',id:schedTask.id,startAt:laterStart});
 assert.equal((await api.snapshot()).tasks.find(item=>item.id===schedTask.id).startAt,laterStart);
 await api.command({action:'run_now',id:schedTask.id});
 assert.notEqual((await api.snapshot()).tasks.find(item=>item.id===schedTask.id).state,'scheduled');
});

test('mobile profile projects active global entries and rejects stale edits and unrelated scopes', async t => {
 const f=await fixture(t);
 const row={id:'m',revision:2,title:'Language',content:'Chinese'};
 const entry={...row,scope:'global',status:'active',origin:'private'};
 const updates=[];
 const host={async call(method,input){
   assert.equal(method,'memory.manage');
   if(input.action==='list'){
     assert.deepEqual(input,{action:'list',scope:'global',status:'active',includeDeleted:false,offset:50});
     return {total:51,memories:[entry]};
   }
   if(input.action==='get')return {memory:entry};
   updates.push(input);
 }};
 const api=remoteAssistant(f.controller,()=>host);
 assert.deepEqual(await api.profile(50),{total:51,memories:[row]});
 const archive={action:'archive',id:'m',revision:2};
 await assert.rejects(api.command({...archive,revision:1}));
 entry.scope='project';await assert.rejects(api.command(archive));
 entry.scope='global';await api.command(archive);
 assert.deepEqual(updates,[{action:'update',id:'m',revision:2,status:'reference'}]);
 f.identities.clear();await assert.rejects(api.profile(0));
});

test('mobile assistant settings, config consent, and memory forget/restore stay scoped to primary assistant', async t => {
 const f=await fixture(t);
 let busy=false;
 const hostCalls=[];
 let storedSettings={assistantName:'小星',assistantPersona:'[用户画像与偏好]\n- 称呼：老板\n[/用户画像与偏好]',assistantTimeAwareness:true,defaultProviderId:'p1',defaultModelId:'m1'};
 let storedSession={id:'assistant',mode:'agent',providerId:'p1',modelId:'m1',thinkingLevel:'low',permissionMode:'ask'};
 const host={async call(method,input){
   hostCalls.push([method,input]);
   if(method==='settings.get')return storedSettings;
   if(method==='settings.set'){storedSettings={...storedSettings,...input};return storedSettings}
   if(method==='session.get')return {session:storedSession};
   if(method==='session.configure'){storedSession={...storedSession,...input};return {session:storedSession}}
   if(method==='memory.forget'||method==='memory.restore')return {ok:true};
   return {};
 }};
 const changed=[];
 const api=remoteAssistant(f.controller,()=>host,{
   isSessionBusy:()=>busy,
   onAssistantChanged:()=>changed.push('assistant'),
   onSessionConfigured:id=>changed.push('config:'+id),
 });
 await api.command({action:'open'});
 const loaded=await api.settings();
 assert.equal(loaded.assistantName,'小星');
 assert.equal(loaded.assistantTimeAwareness,true);
 assert.equal(loaded.session.permissionMode,'ask');
 assert.equal(loaded.session.isRunning,false);

 await api.command({action:'savePersona',assistantName:' 助手甲 ',assistantPersona:'自定义说明',assistantTimeAwareness:false});
 assert.equal(storedSettings.assistantName,'助手甲');
 assert.equal(storedSettings.assistantPersona,'自定义说明');
 assert.equal(storedSettings.assistantTimeAwareness,false);

 await assert.rejects(api.command({action:'saveConfig',permissionMode:'auto'}));
 await api.command({action:'saveConfig',providerId:'p2',modelId:'m2',thinkingLevel:'high',permissionMode:'auto',consentAuto:true});
 assert.equal(storedSession.providerId,'p2');
 assert.equal(storedSession.modelId,'m2');
 assert.equal(storedSession.permissionMode,'auto');

 busy=true;
 await assert.rejects(api.command({action:'saveConfig',permissionMode:'ask'}));
 busy=false;

 await api.command({action:'forgetMemory',id:'mem-1',scope:'daily',date:'2026-12-27'});
 await api.command({action:'restoreMemory',id:'mem-1',scope:'daily',date:'2026-12-27'});
 assert.deepEqual(hostCalls.slice(-2),[
   ['memory.forget',{sessionId:'assistant',scope:'daily',id:'mem-1',date:'2026-12-27'}],
   ['memory.restore',{sessionId:'assistant',scope:'daily',id:'mem-1',date:'2026-12-27'}],
 ]);
 assert.ok(changed.includes('assistant'));
 assert.ok(changed.includes('config:assistant'));
});

test('mobile profile reads and saves versioned personal profile document alongside global memories', async t => {
 const f=await fixture(t);
 const v1={id:'ver-1',major:0,minor:1,createdAt:1700000000000,source:'manual'};
 const v2={id:'ver-2',major:0,minor:2,createdAt:1700000060000,source:'manual'};
 const docs={
   'ver-1':{...v1,sections:[{section:'work_learning',content:'Windows PowerShell dev'}]},
   'ver-2':{...v2,sections:[{section:'work_learning',content:'Updated background'}]},
 };
 const saved=[];
 const host={async call(method,input){
   assert.equal(method,'memory.manage');
   if(input.action==='list')return {total:1,memories:[{id:'m1',revision:1,title:'Pref',content:'Short',scope:'global',status:'active'}]};
   if(input.action==='profileHistory'){assert.equal(input.profileSessionId,'assistant');return {versions:[v2,v1],currentVersionId:'ver-2'}}
   if(input.action==='profileDocument'){assert.equal(input.profileSessionId,'assistant');return {document:docs[input.versionId||'ver-2']}}
   if(input.action==='profileSave'){saved.push(input);return {document:docs['ver-2']}}
   return {};
 }};
 const api=remoteAssistant(f.controller,()=>host);
 await api.command({action:'open'});
 const latest=await api.profile(0);
 assert.equal(latest.memories.length,1);
 assert.equal(latest.profile.currentVersionId,'ver-2');
 assert.equal(latest.profile.document.id,'ver-2');
 assert.equal(latest.profile.versions.length,2);
 const older=await api.profile(0,'ver-1');
 assert.equal(older.profile.document.id,'ver-1');
 await api.command({action:'saveProfileDocument',expectedVersionId:'ver-2',sections:[{section:'work_learning',content:'Saved from phone'}]});
 assert.deepEqual(saved,[{action:'profileSave',profileSessionId:'assistant',expectedVersionId:'ver-2',sections:[{section:'work_learning',content:'Saved from phone'}]}]);
});

test('status reads only the selected ledger and keeps a missing ID distinct from an error',async t=>{
 const f=await fixture(t);
 await f.controller.create(f.input);
 const before=f.calls.length;
 const status=args=>f.controller.managementStatus('assistant',args);
 assert.deepEqual(await status({view:'tasks',countOnly:true}),{count:1});
 const task=await status({taskId:'task1'});assert.equal(task.task.id,'task1');
 assert.deepEqual(Object.keys(task),['task']);
 assert.deepEqual(await status({taskId:'missing'}),{task:null});
 assert.equal(f.calls.slice(before).some(([m])=>m==='projects.list'),false);
 for(const args of [{offset:0.5},{limit:11},{sessionQuery:'',taskId:'task1'},{view:'reports',projectPath:f.dir},{view:'unknown'}]) await assert.rejects(status(args));
});

test("a prior delivery from the same grant cannot supply evidence for this attempt", async t => {
 const f = await fixture(t);
 await f.controller.create(f.input);
 await f.controller.tick();
 await f.controller.tick();
 const [task] = (await f.controller.snapshot()).tasks;
 const old = { ...task.receipt, messageId: "old" };
 f.receipts.set(task.id + ":work:1", old);
 f.messages.set(old.messageId, { ...f.messages.get(task.receipt.messageId), id: old.messageId, status: "completed", result: "old success" });
 const path = join(f.dir, "assistant", "tasks.json");
 const ledger = JSON.parse(await readFile(path, "utf8"));
 ledger.tasks[0].receipt = old;
 await writeFile(path, JSON.stringify(ledger));
 f.restart();
 await f.controller.tick();
 const [after] = (await f.controller.snapshot()).tasks;
 assert.equal(after.state, "running");
 assert.equal(after.workSummary, undefined);
 assert.equal(after.transportFailures, 1);
});


test('open publishes a detached registered identity list on cold and warm paths', async t => {
 const f=await fixture(t,{version:1,primarySessionId:'assistant',sessions:[{sessionId:'assistant'},{sessionId:'legacy'}],registrations:[],reports:[]});
 for(const cold of [true,false]){
  if(cold)f.restart();
  const opened=await f.controller.open();
  assert.deepEqual(opened.assistantSessionIds,['assistant','legacy']);
  opened.assistantSessionIds.push('worker');
  assert.deepEqual((await f.controller.open()).assistantSessionIds,['assistant','legacy']);
 }
 const saved=JSON.parse(await readFile(join(f.dir,'assistant','controller.json'),'utf8'));
 assert.equal(Object.hasOwn(saved,'assistantSessionIds'),false,'open projection never changes ledger format');
});


test('new assistant open includes identity routing without persisting the projection', async t => {
 const f=await fixture(t,{version:1,sessions:[],registrations:[],reports:[]});
 const opened=await f.controller.open();
 assert.deepEqual(opened,{sessionId:'assistant',assistantSessionIds:['assistant']});
 const saved=JSON.parse(await readFile(join(f.dir,'assistant','controller.json'),'utf8'));
 assert.deepEqual(saved.sessions,[{sessionId:'assistant'}]);
 assert.equal(Object.hasOwn(saved.sessions[0],'assistantSessionIds'),false);
});
