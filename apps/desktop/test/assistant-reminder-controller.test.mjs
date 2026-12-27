import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createAssistantController}=await import('../electron/main/services/assistant-controller.ts');
const {nextRecurringDueAt}=await import('../electron/main/services/assistant-reminders.ts');
async function fixture(t){
 const dataDir=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'reminder-controller-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 await mkdir(join(dataDir,'assistant'));await writeFile(join(dataDir,'assistant/controller.json'),JSON.stringify({version:1,primarySessionId:'assistant',sessions:[{sessionId:'assistant'}],registrations:[],reports:[]}));
 let now=Date.parse('2026-10-30T08:00:00Z'),exists=true,identity=true,hostUp=true;const calls=[],messages=new Map(),events=[];
 const host={async call(method,input){calls.push([method,input]);if(method==='session.assistant.is')return {isAssistant:identity&&input.sessionId==='assistant'};if(method==='session.get'){assert.equal(input.summaryOnly,true);return {session:exists?{id:'assistant'}:undefined}};if(method==='session.appendMessage'){messages.set(input.message.id,input.message);return {ok:true}};throw Error('Unexpected Host call: '+method)}};
 const deps={dataDir,host:()=>hostUp?host:undefined,available:()=>false,now:()=>now,changed(){},log(){},reminderDelivered:(sessionId,message)=>events.push({sessionId,message}),collaboration:{}};
 let api=createAssistantController(deps);
 return {calls,messages,events,get api(){return api},reopen(){api=createAssistantController(deps)},advance(){now+=120000},missing(){exists=false},retire(){identity=false},hostUp(value){hostUp=value},input:{action:'create',text:'Drink water',dueAt:new Date(now+60000).toISOString()}};
}
test('current assistant owns registration; clock independent of persona; desktop uses same ledger',async t=>{const f=await fixture(t);await assert.rejects(f.api.reminder('worker','x',f.input),/current personal assistant/);const clock=await f.api.reminder('assistant','clock',{action:'list'});assert.ok(clock.now&&clock.timeZone);const created=await f.api.reminder('assistant','x',f.input);assert.equal(created.reminders,undefined);assert.equal((await f.api.snapshot()).reminders[0].id,created.reminder.id);const cancelled=await f.api.reminderFromUi({action:'cancel',id:created.reminder.id,revision:1});assert.equal(cancelled.reminder.state,'cancelled');});
test('Host-only scheduler delivers without model bridge and reopen does not replay',async t=>{const f=await fixture(t);await f.api.reminder('assistant','x',f.input);f.advance();await f.api.tick();assert.equal(f.messages.size,1);assert.equal(f.events.length,1);assert.match([...f.messages.values()][0].content,/Drink water/);assert.equal((await f.api.snapshot()).reminders[0].state,'delivered');assert.ok(f.calls.every(([method])=>!method.includes('dispatch')));f.reopen();await f.api.tick();assert.equal(f.events.length,1);});
test('Host absence preserves pending reminder and catches up on return',async t=>{const f=await fixture(t);await f.api.reminder('assistant','x',f.input);f.advance();f.hostUp(false);await f.api.tick();assert.equal((await f.api.snapshot()).reminders[0].state,'scheduled');f.hostUp(true);await f.api.tick();assert.equal(f.messages.size,1);});
test('missing or retired owner is never recreated or delivered',async t=>{for(const stop of ['missing','retire']){const f=await fixture(t);await f.api.reminder('assistant','x',f.input);f[stop]();f.advance();await f.api.tick();assert.equal(f.messages.size,0);assert.equal((await f.api.snapshot()).reminders[0].state,'delivering');assert.ok(f.calls.every(([method])=>method!=='session.create'));}});
test('pending reminders block identity reset before Host mutation',async t=>{const f=await fixture(t);await f.api.reminder('assistant','x',f.input);await assert.rejects(f.api.restart({requestId:randomUUID(),confirmed:true}),/pending reminders/);assert.ok(f.calls.every(([method])=>method!=='session.assistant.restart'));});


test('cancel returns concise user copy only on successful settlement',async t=>{
 const f=await fixture(t);const {reminder}=await f.api.reminder('assistant','copy',f.input);
 const cancel={action:'cancel',id:reminder.id,revision:reminder.revision};
 assert.equal((await f.api.reminder('assistant','cancel',cancel)).userMessage,'已取消，不会再提醒。');
 assert.equal((await f.api.reminder('assistant','again',cancel)).userMessage,'已取消，不会再提醒。');
 assert.equal((await f.api.reminder('assistant','list',{action:'list'})).userMessage,undefined);
 const g=await fixture(t);const created=await g.api.reminder('assistant','late',g.input);g.advance();await g.api.tick();
 await assert.rejects(g.api.reminder('assistant','cancel',{action:'cancel',id:created.reminder.id,revision:2}));
});

test('model reads one schedule, a bounded page, a count or only the host clock',async t=>{
 const f=await fixture(t);
 const call=(input,key='key')=>f.api.reminder('assistant',key,input);
 for(let i=0;i<12;i++) await call({...f.input,text:'private reminder '+i},'row-'+i);
 const clock=await call({action:'clock'});
 assert.deepEqual(Object.keys(clock).sort(),['now','timeZone']);
 assert.deepEqual(await call({action:'count'}),{count:12});
 const page=await call({action:'list',limit:2}); assert.equal(page.reminders.length,2);assert.equal(page.nextOffset,2);
 const row=page.reminders[0]; assert.equal(row.requestFingerprint,undefined);
 const exact=await call({action:'get',id:row.id});assert.equal(exact.reminder.id,row.id);assert.equal(exact.reminders,undefined);
 const cancel=await call({action:'cancel',id:row.id,revision:row.revision});
 assert.equal(cancel.reminder.state,'cancelled');assert.equal(cancel.reminders,undefined);
 assert.equal((await f.api.reminderFromUi({action:'list'})).reminders.length,12);
 for(const bad of [{action:'get'}, {action:'clock',text:'x'}, {action:'list',limit:11},{action:'list',offset:-1}]) await assert.rejects(call(bad));
});

test('custom recurring reminders (Mon/Wed/Sat, interval, monthDays) advance cleanly and auto-schedule on delivery',async t=>{
 // Mon 2026-12-14 20:00 local -> Wed Dec 16 -> Sat Dec 19 -> Mon Dec 21
 const mon=new Date(2026,11,14,20,0,0,0).getTime();
 const rule={frequency:'weekly',weekdays:[1,3,6]};
 const wed=nextRecurringDueAt(mon,rule,mon);
 assert.equal(new Date(wed).getDate(),16);
 const sat=nextRecurringDueAt(wed,rule,wed);
 assert.equal(new Date(sat).getDate(),19);
 const nextMon=nextRecurringDueAt(sat,rule,sat);
 assert.equal(new Date(nextMon).getDate(),21);
 // Every 3 days
 const plus3=nextRecurringDueAt(mon,{frequency:'daily',interval:3},mon);
 assert.equal(new Date(plus3).getDate(),17);
 // Monthly 5th & 20th and month-end clamping
 const dec5=new Date(2026,11,5,9,0,0,0).getTime();
 const dec20=nextRecurringDueAt(dec5,{frequency:'monthly',monthDays:[5,20]},dec5);
 assert.equal(new Date(dec20).getMonth(),11);assert.equal(new Date(dec20).getDate(),20);
 const jan5=nextRecurringDueAt(dec20,{frequency:'monthly',monthDays:[5,20]},dec20);
 assert.equal(new Date(jan5).getFullYear(),2027);assert.equal(new Date(jan5).getMonth(),0);assert.equal(new Date(jan5).getDate(),5);
 const jan31=new Date(2026,0,31,9,0,0,0).getTime();
 const feb28=nextRecurringDueAt(jan31,'monthly',jan31);
 assert.equal(new Date(feb28).getMonth(),1);assert.equal(new Date(feb28).getDate(),28);

 // End-to-end controller registration, delivery, next-cycle scheduling, and validation
 const f=await fixture(t);
 const created=await f.api.reminder('assistant','recur-1',{...f.input,text:'运动',recurrence:{frequency:'weekly',weekdays:[1,3,6]}});
 assert.deepEqual(created.reminder.recurrence,{frequency:'weekly',weekdays:[1,3,6]});
 await assert.rejects(f.api.reminder('assistant','bad-wd',{...f.input,recurrence:{frequency:'weekly',weekdays:[0]}}));
 await assert.rejects(f.api.reminder('assistant','bad-combo',{...f.input,recurrence:'daily',reportTarget:{sessionId:'s1',messageId:'m1'}}));
 f.advance();
 await f.api.tick();
 const rows=(await f.api.snapshot()).reminders;
 assert.equal(rows.length,2);
 assert.equal(rows.filter(r=>r.state==='delivered').length,1);
 const nextRow=rows.find(r=>r.state==='scheduled');
 assert.ok(nextRow&&nextRow.dueAt>created.reminder.dueAt);
 assert.deepEqual(nextRow.recurrence,{frequency:'weekly',weekdays:[1,3,6]});
 assert.match([...f.messages.values()][0].content,/周期提醒已自动安排下一次/);
 f.reopen();
 await f.api.tick();
 assert.equal((await f.api.snapshot()).reminders.length,2);
});
