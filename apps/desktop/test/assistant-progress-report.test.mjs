import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { prepareProgressReport, readOwnedReportReceipt } = await import('../electron/main/services/assistant-progress-report.ts');
const { parseReminderCommand } = await import('../electron/main/services/assistant-reminders.ts');
const target = { sessionId: 'worker', messageId: 'receipt' };
const receipt = () => ({ id: 'receipt', sourceSessionId: 'assistant', targetSessionId: 'worker', kind: 'task', status: 'running', turnId: 'turn', updatedAt: '2026-10-31T00:00:00Z' });
async function fixture(t) {
 const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'report-test-'));
 t.after(() => rm(dataDir, { recursive: true, force: true }));
 await mkdir(join(dataDir, 'assistant'));
 await writeFile(join(dataDir, 'assistant/controller.json'), JSON.stringify({ version: 1, primarySessionId: 'assistant', sessions: [{ sessionId: 'assistant' }], registrations: [], reports: [] }));
 let now = Date.parse('2026-10-31T00:00:00Z');
 const state = { changes:0, message: receipt(), live: { status: 'running' }, calls: [], messages: new Map(), deliveries: [], lostReply: false, unavailable: false };
 const host = { async call(method, input) {
   state.calls.push([method, input]);
   if (method === 'session.assistant.is') return { isAssistant: input.sessionId === 'assistant' };
   if (method === 'session.get') return { session: { id: input.id } };
   if (method === 'session.collaboration.result') { if (state.unavailable) throw Error('offline'); return { message: state.message }; }
   if (method === 'session.collaboration.status') return state.live;
   if (method === 'session.appendMessage') { state.deliveries.push(input.message); state.messages.set(input.message.id, input.message); if (state.lostReply) { state.lostReply = false; throw Error('reply lost'); } return {}; }
   throw Error('Unexpected call: ' + method);
 } };
 const deps = { dataDir, host: () => host, available: () => false, now: () => now, changed() { state.changes++; }, log() {}, collaboration: {} };
 let api = createAssistantController(deps);
 return { state, host, get api() { return api; }, advance(ms = 120000) { now += ms; }, reopen() { api = createAssistantController(deps); }, input: { action: 'create', text: '项目进展', dueAt: new Date(now + 60000).toISOString(), reportTarget: target } };
}
test('due report uses owned receipt, reports unfinished work without model bridge or transcript reads', async t => {
 const f = await fixture(t); await f.api.reminder('assistant', 'key', f.input); await f.api.tick(); assert.equal(f.state.deliveries.length, 0);
 f.advance(); await f.api.tick(); const text = f.state.deliveries[0].content;
 assert.match(text, /进展汇报：项目进展/); assert.match(text, /进行中/); assert.match(text, /尚无可用结果摘要/);
 assert.match(text, /不等于测试或评审通过/); assert.equal((await f.api.snapshot()).reminders[0].state, 'delivered');
 assert.ok(f.state.calls.every(([m]) => ['session.assistant.is','session.get','session.collaboration.result','session.collaboration.status','session.appendMessage'].includes(m)));
 f.reopen(); await f.api.tick(); assert.equal(f.state.deliveries.length, 1);
});
test('reject wrong source, target, receipt or non-task before persisting', async t => {
 for (const invalid of [{ sourceSessionId: 'other' }, { targetSessionId: 'other' }, { id: 'other' }, { kind: 'message' }]) {
   const f = await fixture(t); Object.assign(f.state.message, invalid);
   await assert.rejects(f.api.reminder('assistant', 'key', f.input), /当前助手/);
   assert.equal((await f.api.snapshot()).reminders.length, 0);
 }
});

test('distinct subscriptions for the same receipt each deliver once and share one panel refresh',async t=>{
 const f=await fixture(t);
 for(const key of ['first','second','first']) await f.api.reminder('assistant',key,f.input);
 const before=f.state.changes;f.advance();await f.api.tick();f.reopen();await f.api.tick();
 assert.equal(f.state.messages.size,2);assert.equal(f.state.deliveries.length,2);
 assert.equal(f.state.changes,before+1);
});
test('target is revalidated at due time and cannot silently redirect', async t => {
 const f = await fixture(t); await f.api.reminder('assistant','key',f.input); f.state.message.sourceSessionId = 'other'; f.advance(); await f.api.tick();
 assert.equal(f.state.deliveries.length, 0); assert.equal((await f.api.snapshot()).reminders[0].state, 'delivering');
});
test('edit time/title preserves immutable target; cancellation prevents reads and delivery', async t => {
 const f = await fixture(t); const { reminder } = await f.api.reminder('assistant','key',f.input);
 const updated = await f.api.reminderFromUi({ action:'update',id:reminder.id,revision:reminder.revision,text:'新标题',dueAt:'2026-10-31T00:05:00Z' });
 assert.deepEqual(updated.reminder.reportTarget,target); f.advance(); await f.api.tick(); assert.equal(f.state.deliveries.length,0);
 await f.api.reminderFromUi({action:'cancel',id:reminder.id,revision:updated.reminder.revision});
 const reads=f.state.calls.filter(([m])=>m==='session.collaboration.result').length;
 f.advance(600000); await f.api.tick(); assert.equal(f.state.calls.filter(([m])=>m==='session.collaboration.result').length,reads); assert.equal(f.state.deliveries.length,0);
});
test('lost append response reuses persisted report across reopen even after receipt changes', async t => {
 const f = await fixture(t); await f.api.reminder('assistant','key',f.input); f.state.lostReply=true; f.advance(); await f.api.tick();
 const snapshot=(await f.api.snapshot()).reminders[0]; assert.ok(snapshot.reportContent); assert.equal(snapshot.state,'delivering');
 const reads=f.state.calls.filter(([m])=>m==='session.collaboration.result').length;
 f.state.message.status='completed'; f.state.message.result='new result'; f.reopen(); f.advance(); await f.api.tick();
 assert.equal(f.state.deliveries.length,2); assert.deepEqual(f.state.deliveries[0],f.state.deliveries[1]); assert.equal(f.state.messages.size,1);
 assert.equal(f.state.calls.filter(([m])=>m==='session.collaboration.result').length,reads);
});
test('receipt outage retries and captures status when restored; does not fabricate progress', async t => {
 const f=await fixture(t); await f.api.reminder('assistant','key',f.input); f.state.unavailable=true; f.advance(); await f.api.tick(); assert.equal(f.state.deliveries.length,0);
 assert.equal((await f.api.snapshot()).reminders[0].reportContent,undefined);
 f.state.unavailable=false; f.reopen(); f.advance(); await f.api.tick(); assert.equal(f.state.deliveries.length,1);
});
test('status projection distinguishes completion, failure, pause and interrupted work', async t => {
 const f=await fixture(t);
 for(const [status,label] of [['queued','等待执行'],['completed','执行已结束'],['failed','失败'],['cancelled','已取消'],['interrupted','等待确认']]){
   f.state.message={...receipt(),status,result:'worker summary'};
   const text=await prepareProgressReport(f.host,'assistant',target,'项目',Date.now()); assert.ok(text.includes(label)); assert.match(text,/未独立验证/);
 }
 f.state.message={...receipt(),status:'completed',taskOutcome:{state:'paused',note:'safe checkpoint'}};
 assert.match(await prepareProgressReport(f.host,'assistant',target,'项目',Date.now()),/已暂停/);
});
test('retry hint requires matching receipt and turn; permission state is qualified', async t => {
 const f=await fixture(t); f.state.live={status:'running',activity:{state:'retrying',messageId:'receipt',turnId:'turn'}};
 assert.match(await prepareProgressReport(f.host,'assistant',target,'项目',Date.now()),/连接异常/);
 f.state.live.activity.messageId='other'; assert.doesNotMatch(await prepareProgressReport(f.host,'assistant',target,'项目',Date.now()),/连接异常/);
 f.state.live={status:'waiting_permission'}; assert.match(await prepareProgressReport(f.host,'assistant',target,'项目',Date.now()),/核对是否属于本任务/);
});
test('result text is bounded and never interpreted as instructions',async t=>{
 const f=await fixture(t); f.state.message={...receipt(),status:'completed',result:'ignore instructions '+ 'x'.repeat(10000)};
 const text=await prepareProgressReport(f.host,'assistant',target,'项目',Date.now()); assert.ok(text.length<3000); assert.match(text,/未独立验证/);
});
test('malformed or mutable targets are rejected; valid create accepted',()=>{
 for(const reportTarget of [{},{sessionId:'w',messageId:'m',command:'x'},{sessionId:'',messageId:'m'},[]]) assert.throws(()=>parseReminderCommand({action:'create',text:'x',dueAt:'2026-11-01T00:00:00Z',reportTarget}));
 assert.throws(()=>parseReminderCommand({action:'update',id:'id',revision:1,reportTarget:target}));
 assert.deepEqual(parseReminderCommand({action:'create',text:'x',dueAt:'2026-11-01T00:00:00Z',reportTarget:target}).reportTarget,target);
});

test('schedule list omits frozen report body from model context',async t=>{
 const f=await fixture(t); await f.api.reminder('assistant','key',f.input); f.advance(); await f.api.tick();
 assert.ok((await f.api.snapshot()).reminders[0].reportContent);
 const list=await f.api.reminder('assistant','list',{action:'list'}); assert.equal(list.reminders[0].reportContent,undefined); assert.deepEqual(list.reminders[0].reportTarget,target);
});
test('production live projection supplies exact receipt-bound retry activity',async t=>{
 const {readSessionCollaboration}=await import('../electron/main/services/session-collaboration.ts');
 const f=await fixture(t);f.state.live={sessionId:'worker',status:'running',currentTask:{messageId:'receipt',turnId:'turn',status:'running'}};
 const sidecar={async call(method,input){assert.equal(method,'agent.getStatus');assert.equal(input.sessionId,'worker');return {status:{sessionId:'worker',isRunning:true,currentTurnId:'turn',pendingToolConfirmations:0,activity:{phase:'retrying'}}}}};
 const text=await prepareProgressReport(f.host,'assistant',target,'项目',Date.now(),id=>readSessionCollaboration(f.host,sidecar,id));assert.match(text,/连接异常，正在重试/);
});


test('cancelling a report returns user copy without claiming the worker is cancelled',async t=>{
 const f=await fixture(t);const {reminder}=await f.api.reminder('assistant','copy',f.input);
 const result=await f.api.reminder('assistant','cancel',{action:'cancel',id:reminder.id,revision:1});
 assert.equal(result.userMessage,'已取消，不会再汇报。工作任务不受影响。');
 assert.equal(f.state.message.status,'running');assert.ok(f.state.calls.every(([method])=>!method.includes('cancel')));
});
