import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const {createAssistantController}=await import('../electron/main/services/assistant-controller.ts');
async function fixture(t) {
 const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'assistant-controller-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 let time=100000,available=true,failGrant=false,seq=0;const receipts=new Map(),grants=new Map(),messages=new Map(),sessions=[];const calls=[];
 const host={async call(method,input){calls.push([method,input]);if(method==='session.assistant.register')return {registered:true};if(method==='project.list')return {projects:[{path:dir}]};if(method==='session.create'){const session={id:'assistant',projectPath:dir};sessions.push(session);return {session}}if(method==='session.get')return {session:sessions.find(s=>s.id===input.id)};if(method==='session.list')return {sessions};if(method==='session.collaboration.result')return {message:messages.get(input.messageId)};if(method==='session.collaboration.status')return {status:'running'};throw Error(method)}};
 const deps={dataDir:dir,host:()=>host,available:()=>available,now:()=>time,changed(){},log(){},collaboration:{async drain(){},async createDesktopTaskGrant(source,{taskId,expiresAt}){if(failGrant)throw Error('offline');if(!grants.has(taskId))grants.set(taskId,{id:taskId,sourceSessionId:source,projectPath:dir,expiresAt,pluginId:'asterdesk.desktop-assistant'});return grants.get(taskId)},async dispatchTaskGrant(grant,input){if(!receipts.has(input.idempotencyKey)){const receipt={sessionId:input.sessionId||'worker-'+(++seq),messageId:'message-'+seq};receipts.set(input.idempotencyKey,receipt);messages.set(receipt.messageId,{id:receipt.messageId,status:'running'});calls.push(['dispatch',input])}return receipts.get(input.idempotencyKey)},async cancelDesktopTask(grant,receipt){calls.push(['cancel',grant]);if(receipt)messages.set(receipt.messageId,{id:receipt.messageId,status:'cancelled'})}}};
 let controller=createAssistantController(deps);await controller.open(dir);
 return {dir,calls,sessions,messages,receipts,grants,get controller(){return controller},restart(){controller=createAssistantController(deps)},time(value){time=value},fail(value){failGrant=value},available(value){available=value},input:{requestId:'task1',sourceSessionId:'assistant',title:'项目任务',objective:'实现功能',acceptance:'测试和独立评审通过',reportAt:110000}};
}
test('desktop task dispatch -> independent review -> explicit acceptance; persistent report and no duplicate registration',async t=>{
 const f=await fixture(t);let s=await f.controller.create(f.input);assert.equal(s.tasks.length,1);await f.controller.create(f.input);assert.equal(f.grants.size,1);
 await f.controller.tick();await f.controller.tick();await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'running');const work=s.tasks[0].receipt;
 f.messages.set(work.messageId,{id:work.messageId,status:'completed',result:'测试通过，产物已完成'});await f.controller.tick();await f.controller.tick();await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'reviewing');assert.notEqual(s.tasks[0].receipt.sessionId,work.sessionId);
 const review=s.tasks[0].receipt;f.messages.set(review.messageId,{id:review.messageId,status:'completed',result:'独立核验通过'});await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'needs_confirmation');
 await f.controller.control({id:'task1',action:'complete'});f.time(111000);await f.controller.tick();f.restart();await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'completed');assert.equal(s.reports.length,1);assert.equal(s.tasks[0].reviewSummary,'独立核验通过');assert.equal(s.reports[0].summary,'独立核验通过');assert.equal(f.receipts.size,2);
});
test('offline registration recovers after deadline using persisted ID and reports once',async t=>{
 const f=await fixture(t);f.fail(true);let s=await f.controller.create(f.input);assert.equal(s.pending.length,1);assert.equal(s.tasks.length,0);f.restart();f.time(180000);f.fail(false);await f.controller.tick();s=await f.controller.snapshot();assert.equal(s.pending.length,0);assert.equal(s.tasks.length,1);assert.equal(s.reports.length,1);await f.controller.create(f.input);assert.equal((await f.controller.snapshot()).tasks.length,1);
});
test('reuse requires confirmation; paused task does not dispatch, cancellation survives restart',async t=>{
 const f=await fixture(t);f.sessions.push({id:'old',projectPath:f.dir,title:'已有开发上下文'});await f.controller.create(f.input);await f.controller.tick();await f.controller.tick();let s=await f.controller.snapshot();assert.equal(s.tasks[0].state,'needs_confirmation');assert.equal(f.receipts.size,0);await f.controller.control({id:'task1',action:'resume',sessionId:'old'});await f.controller.control({id:'task1',action:'pause'});await f.controller.tick();assert.equal(f.receipts.size,0);await f.controller.control({id:'task1',action:'resume'});await f.controller.tick();assert.equal((await f.controller.snapshot()).tasks[0].receipt.sessionId,'old');await f.controller.control({id:'task1',action:'cancel'});f.restart();await f.controller.tick();assert.equal((await f.controller.snapshot()).tasks[0].state,'cancelled');assert.equal(f.receipts.size,1);
});
test('corrupt controller ledger fails closed; cancelled pending registrations never restart',async t=>{
 const f=await fixture(t);f.fail(true);await f.controller.create(f.input);await f.controller.control({id:'task1',action:'cancel'});f.restart();f.fail(false);f.time(180000);await f.controller.tick();assert.equal((await f.controller.snapshot()).tasks.length,0);await writeFile(join(f.dir,'assistant','controller.json'),'{broken');f.restart();await assert.rejects(f.controller.snapshot());
});
test('request IDs reject payload conflicts and unregistered source sessions',async t=>{
 const f=await fixture(t);await f.controller.create(f.input);await assert.rejects(f.controller.create({...f.input,objective:'different'}),/编号/);await assert.rejects(f.controller.create({...f.input,requestId:'other',sourceSessionId:'untrusted'}),/助理会话/);
});

test('management status is scoped to a durable assistant identity and survives restart',async t=>{
 const f=await fixture(t);assert.equal(await f.controller.isAssistantSession('assistant'),true);assert.equal(await f.controller.isAssistantSession('worker'),false);
 await assert.rejects(f.controller.managementStatus('worker'),/PERMISSION_DENIED/);
 await f.controller.create(f.input);let status=await f.controller.managementStatus('assistant');assert.equal(status.tasks.length,1);assert.equal(status.tasks[0].id,'task1');assert.equal('objective' in status.tasks[0],false);assert.equal('registrations' in status,false);
 f.restart();assert.equal(await f.controller.isAssistantSession('assistant'),true);status=await f.controller.managementStatus('assistant');assert.equal(status.tasks.length,1);
 await writeFile(join(f.dir,'assistant','controller.json'),'{broken');f.restart();await assert.rejects(f.controller.isAssistantSession('assistant'));await assert.rejects(f.controller.managementStatus('assistant'));
});
