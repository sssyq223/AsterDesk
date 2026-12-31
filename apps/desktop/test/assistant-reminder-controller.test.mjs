import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp,mkdir,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {createReminderFollowUps}=await import('../electron/main/services/assistant-reminder-follow-ups.ts');
test('a lost claim response repairs chat only; a lost append response never replays the notification',async()=>{
 const messageId='assistant-reminder:first';
 const row={id:'first',messageId,state:'delivered',sourceSessionId:'assistant',dueAt:50,text:'Water'};
 const entry={messageId,checked:false,revision:1,checkedAt:0,followUp:{status:'active',sent:0,nextAt:200,finalAt:300,cutoffAt:400}};
 let now=200,claims=0;const appended=[],errors=[];
 const host={call:async(method,input)=>{
   if(method==='assistant.reminderCheckIns')return {entries:[structuredClone(entry)]};
   if(method==='assistant.claimReminderFollowUp'){
     ++claims;entry.revision++;entry.pendingRound=claims;
     Object.assign(entry.followUp,{sent:claims,nextAt:claims===1?300:0,status:claims===1?'active':'finished'});
     throw Error('lost claim');
   }
   assert.equal(method,'assistant.appendReminderFollowUp');assert.equal(input.expectedRevision,entry.revision);
   appended.push(input.message.id);delete entry.pendingRound;
   throw Error('lost append');
 }};
 const ports=()=>({sessionId:'assistant',now:()=>now,host:()=>host,verify:async()=>{},list:async()=>[row],changed:()=>{}});
 const restart=()=>createReminderFollowUps(ports,()=>true,assert.fail,error=>errors.push(error.message)).tick();
 for(const round of [1,2]){
   await restart();await restart();await restart();
   assert.equal(claims,round);assert.equal(appended.length,round);
   assert.equal(appended.at(-1),'assistant-followup:'+round+':first');now+=100;
 }
 assert.deepEqual(errors,['lost claim','lost append','lost claim','lost append']);
 entry.pendingRound=2;await restart();assert.equal(appended.length,2);
});
test('chat repair rechecks the owner, Host and lifecycle; pending slots stay private',async()=>{
 const {reminderCheckIns}=await import('../electron/main/services/assistant-check-ins.ts');
 const messageId='assistant-reminder:first';
 const row={id:'first',messageId,state:'delivered',sourceSessionId:'assistant',dueAt:50,text:'Water'};
 const entry={messageId,checked:false,revision:2,checkedAt:0,pendingRound:1,
   followUp:{status:'active',sent:1,nextAt:300,finalAt:300,cutoffAt:400}};
 for(const interruption of ['owner','host','stop','final','superseded','success']){
   let owner='assistant',running=true,now=225,reads=0,changes=0;const writes=[],errors=[],notifications=[];
   let host={call:async(method,input)=>{
     if(method==='assistant.reminderCheckIns')return {entries:[entry]};
     writes.push([method,input.message?.id]);
     assert.equal(input.expectedRevision,entry.revision);
     return {accepted:interruption!=='superseded'};
   }};
   const ports=()=>({sessionId:owner,now:()=>now,host:()=>host,verify:async()=>{
     if(++reads!==2)return;
     if(interruption==='owner')owner='other';
     if(interruption==='host')host={...host};
     if(interruption==='stop')running=false;
     if(interruption==='final')now=300;
   },list:async()=>[row],changed:()=>{changes++}});
   const view=await reminderCheckIns({...ports(),verify:async()=>{}},{action:'listReminderCheckIns'});
   assert.equal('pendingRound' in view.entries[0],false);
   await createReminderFollowUps(ports,()=>running,(...event)=>notifications.push(event),error=>errors.push(error.message)).tick();
   assert.deepEqual(errors,[]);
   assert.deepEqual(notifications.map(([id,message,recovered])=>[id,message.id,recovered]),
     interruption==='success'?[['assistant','assistant-followup:1:first',true]]:[]);
   assert.deepEqual(writes,['success','superseded'].includes(interruption)?[['assistant.appendReminderFollowUp','assistant-followup:1:first']]:[],interruption);
   assert.equal(changes,['success','superseded'].includes(interruption)?1:0);
 }
});
test('follow-up lookup tolerates a Host disconnect and recovers on a fresh Host',async()=>{
 const errors=[];let connected=false,reads=0,now=1000;
 const host={};
 const ports=()=>({sessionId:'assistant',now:()=>now,host:()=>{
   if(!connected)throw Error('Host disconnected');return host;
 },list:async()=>{reads++;return [];}});
 const scheduler=createReminderFollowUps(ports,()=>true,assert.fail,error=>errors.push(error.message));
 await scheduler.tick();now+=3000;await scheduler.tick();
 assert.deepEqual(errors,['Host disconnected']);
 now+=27000;await scheduler.tick();assert.equal(errors.length,2);
 connected=true;await scheduler.tick();await scheduler.tick();assert.equal(reads,1);
});
const {remoteAssistant}=await import('../electron/main/remote-assistant.ts');
const {createAssistantController}=await import('../electron/main/services/assistant-controller.ts');
const {nextRecurringDueAt}=await import('../electron/main/services/assistant-reminders.ts');
async function fixture(t, checkInHost){
 const dataDir=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'reminder-controller-'));t.after(()=>rm(dataDir,{recursive:true,force:true}));
 await mkdir(join(dataDir,'assistant'));await writeFile(join(dataDir,'assistant/controller.json'),JSON.stringify({version:1,primarySessionId:'assistant',sessions:[{sessionId:'assistant'}],registrations:[],reports:[]}));
 let now=Date.parse('2026-10-30T08:00:00Z'),exists=true,identity=true,hostUp=true;const calls=[],messages=new Map(),events=[];
 const host={async call(method,input){calls.push([method,input]);if(method==='session.assistant.is')return {isAssistant:identity&&input.sessionId==='assistant'};if(method==='session.get'){assert.equal(input.summaryOnly,true);return {session:exists?{id:'assistant'}:undefined}};if(method==='assistant.appendReminderFollowUp'){messages.set(input.message.id,input.message);return {accepted:true}};if(method==='session.appendMessage'){messages.set(input.message.id,input.message);return {ok:true}};if(checkInHost && method.startsWith('assistant.')) return checkInHost(method,input);throw Error('Unexpected Host call: '+method)}};
 const deps={dataDir,host:()=>hostUp?host:undefined,available:()=>false,now:()=>now,changed(){},log(){},reminderDelivered:(sessionId,message)=>events.push({sessionId,message}),collaboration:{}};
 let api=createAssistantController(deps);
 return {calls,messages,events,get api(){return api},reopen(){api=createAssistantController(deps)},advance(ms=120000){now+=ms},missing(){exists=false},retire(){identity=false},hostUp(value){hostUp=value},input:{action:'create',text:'Drink water',dueAt:new Date(now+60000).toISOString()}};
}
test('a delayed retry cannot inherit consent granted after its original due date',async()=>{
 const {enrollSeries}=await import('../electron/main/services/assistant-series-policies.ts');
 const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone;
 const now=new Date(2026,9,30,9).getTime(),messageId='assistant-reminder:older';
 const row={messageId,seriesId:'daily',recurrence:'daily',dueAt:now,deliveryDueAt:now-86400000,deliveredAt:now};
 const host={call:async method=>{assert.equal(method,'assistant.reminderSeriesPolicies');
   return {policies:[{seriesId:'daily',enabled:true,revision:1,timeZone,fromDueAt:now-60000}]}}};
 const p={sessionId:'assistant',now:()=>now,host:()=>host,verify:async()=>{}};
 const result=await enrollSeries(p,[row],[{messageId,revision:0,checked:false}],()=>true);
 assert.equal(result.changed,false);
});
test('only future unattempted grants are offered; overdue plans still allow stopping', async () => {
 const {listSeriesPolicies}=await import('../electron/main/services/assistant-series-policies.ts');
 const rows=['expired','attempt','granted','future'].map((id,i)=>({id,seriesId:id,revision:1,state:'scheduled',
   recurrence:'daily',dueAt:i%2?200:100,...(i===1?{deliveryStartedAt:90}:{})}));
 const host={call:async()=>({policies:[{seriesId:'granted',revision:2,enabled:true,timeZone:'UTC'}]})};
 const p={sessionId:'assistant',now:()=>100,host:()=>host,verify:async()=>{},list:async()=>rows};
 assert.deepEqual((await listSeriesPolicies(p)).policies.map(x=>x.id),['granted','future']);
});
test('automatic enrollment resumes only within the delivery window and never crosses midnight', async t => {
 const saved=process.env.TZ;
 t.after(()=>{if(saved===undefined)delete process.env.TZ;else process.env.TZ=saved});
 process.env.TZ='UTC';
 const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
 const deliveredAt=new Date(2026,9,30,22).getTime();
 let now=deliveredAt;
 const messageId='assistant-reminder:first';
 const row={id:'first',seriesId:'daily',messageId,state:'delivered',recurrence:'daily',sourceSessionId:'assistant',dueAt:deliveredAt,deliveredAt,text:'Water'};
 const entry={messageId,revision:0,checkedAt:0,checked:false};
 const attempts=[];
 const host={call:async(method,input)=>{
   if(method==='assistant.reminderCheckIns')return {entries:[entry]};
   if(method==='assistant.reminderSeriesPolicies')return {policies:[{seriesId:'daily',enabled:true,revision:1,fromDueAt:1,timeZone:zone}]};
   attempts.push([method,input.deliveredAt]);return {applied:false};
 }};
 const ports=()=>({sessionId:'assistant',now:()=>now,host:()=>host,verify:async()=>{},list:async()=>[row],changed:()=>{}});
 const runner=createReminderFollowUps(ports,()=>true,assert.fail,assert.fail);
 await runner.tick();assert.deepEqual(attempts,[]);
 now-=3*3600000;row.dueAt=row.deliveredAt=now;
 process.env.TZ='Asia/Tokyo';runner.invalidate();await runner.tick();assert.deepEqual(attempts,[]);
 process.env.TZ='UTC';now+=60000;await runner.tick();
 assert.deepEqual(attempts,[['assistant.enrollReminderSeries',row.deliveredAt]]);
 attempts.length=0;
 entry.revision=1;entry.followUp={timeZone:zone,status:'active',sent:0,nextAt:now,finalAt:now+600000,cutoffAt:now+700000};
 process.env.TZ='Asia/Tokyo';runner.invalidate();await runner.tick();assert.deepEqual(attempts,[]);
 process.env.TZ='UTC';now+=60000;await runner.tick();assert.equal(attempts[0]?.[0],'assistant.claimReminderFollowUp');
});
test('only a current scheduled occurrence can grant future follow-ups; delivery wakes an idle scheduler', async t => {
 const policies = new Map(), enrolled = new Map();
 const f = await fixture(t,(method,p) => {
   if(method==='assistant.reminderSeriesPolicies')return {policies:[...policies.values()]};
   if(method==='assistant.reminderCheckIns')return {entries:[...f.messages.keys()].map(messageId=>
     enrolled.get(messageId)??{messageId,revision:0,checked:false,checkedAt:0})};
   if(method==='assistant.setReminderSeriesPolicy') {
     assert.equal(p.sessionId,'assistant');
     if(p.expectedRevision!==(policies.get(p.seriesId)?.revision??0))return {outcome:'conflict'};
     policies.set(p.seriesId,{...p,revision:p.expectedRevision+1});return {outcome:'applied'};
   }
   if(method==='assistant.enrollReminderSeries') {
     assert.equal(p.expectedRevision,policies.get(p.seriesId).revision);
     assert.equal(p.dueAt,Date.parse(f.input.dueAt));assert.equal(p.deliveredAt,p.dueAt+60000);
     assert.equal(p.now,p.deliveredAt);assert.equal(enrolled.has(p.messageId),false);
     enrolled.set(p.messageId,{messageId:p.messageId,checked:false,revision:1,checkedAt:0,followUp:{status:'active',sent:0,nextAt:p.deliveredAt+1800000,finalAt:p.deliveredAt+6600000,cutoffAt:p.deliveredAt+7200000,timeZone:p.timeZone}});
     return {applied:true};
   }
   throw Error(method);
 });
 const start=new Date(2026,9,30,9).getTime();
 f.advance(start-Date.parse('2026-10-30T08:00:00Z'));f.input.dueAt=new Date(start+60_000).toISOString();
 const ui = c=>f.api.reminderFromUi(c);
 const list = async()=> (await ui({action:'listReminderSeriesPolicies'})).policies;
 for(const requestId of ['one','two']) await ui({...f.input,requestId,recurrence:'daily'});
 const initial=await list();assert.equal(initial.length,2);assert.ok(initial.every(x=>!x.enabled));
 const enable={...initial[0],action:'setReminderSeriesPolicy',enabled:true,requestId:'enable'};
 await assert.rejects(ui({...enable,seriesId:'spoof'}));
 await assert.rejects(ui({...enable,timeZone:'Wrong/Zone'}));
 const { Value }=await import('typebox/value');
 const { RemoteAssistantCommandSchema }=await import('@asterdesk/shared');
 assert.ok(Value.Check(RemoteAssistantCommandSchema,enable));
 for(const patch of [{sessionId:'other'},{seriesId:'spoof'},{policyRevision:-1},{timeZone:''},{enabled:1},{requestId:'bad key'}]){
   assert.equal(Value.Check(RemoteAssistantCommandSchema,{...enable,...patch}),false);
 }
 await assert.rejects(f.api.reminder('assistant','bad',enable));
 const mobile=remoteAssistant(f.api,()=>null);
 assert.deepEqual(await mobile.command(enable),{});
 assert.equal((await ui({...enable,requestId:'stale'})).outcome,'conflict');
 assert.equal((await f.api.remoteSnapshot()).reminderSeriesPolicies.filter(p=>p.enabled).length,1);
 await f.api.tick();f.advance();await f.api.tick();
 assert.equal(enrolled.size,1);assert.ok(enrolled.has('assistant-reminder:'+enable.id));
 f.reopen();await f.api.tick();assert.equal(enrolled.size,1);
 const next=(await list()).find(p=>p.enabled);assert.notEqual(next.id,enable.id);
 await assert.rejects(ui({...enable,requestId:'expired'}));
 await assert.rejects(ui({action:'update',id:next.id,revision:next.revision+1,text:'Wrong'}));
 assert.equal((await list()).find(p=>p.id===next.id).enabled,true);
 await ui({action:'update',id:next.id,revision:next.revision,text:'Edited'});
 const edited=(await list()).find(p=>p.id===next.id);assert.equal(edited.enabled,false);
 assert.equal((await ui({...enable,...edited,enabled:true,requestId:'again'})).outcome,'applied');
 const active=(await list()).find(p=>p.enabled);
 assert.equal((await ui({...enable,...active,enabled:false,requestId:'off'})).outcome,'applied');
 assert.equal((await list()).length,2);
 const off=(await list()).find(p=>p.id===active.id);
 await ui({...enable,...off,enabled:true,requestId:'last'});
 await ui({action:'cancel',id:off.id,revision:off.revision});
 assert.equal((await list()).length,1);assert.equal(policies.get(enable.id).enabled,false);
});
test('a two-hour follow-up window ending at local midnight cannot start',async t=>{
 const f=await fixture(t,()=>({entries:[]}));
 const initial=new Date(2026,9,30,21,58).getTime();
 f.advance(initial-Date.parse('2026-10-30T08:00:00Z'));
 await f.api.reminder('assistant','late',{...f.input,dueAt:new Date(initial+60_000).toISOString()});
 f.advance();await f.api.tick();
 const [row]=(await f.api.snapshot()).reminders;
 await assert.rejects(f.api.reminderFromUi({action:'setReminderFollowUp',operation:'start',messageId:row.messageId,
   expectedRevision:0,requestId:randomUUID()}),/midnight/);
 assert.ok(!f.calls.some(([method])=>method==='assistant.setReminderFollowUp'));
});
test('opt-in follows the delivered occurrence; phone completion stops the final round across restart',async t=>{
 const minute = 60_000;
 const initial=new Date(2026,9,30,9,0).getTime();
 let entry, claims=0;
 const f=await fixture(t,(method,input)=>{
   if(method==='assistant.reminderCheckIns')return {entries:entry?[entry]:[]};
   assert.equal(input.sessionId,'assistant');
   assert.equal(input.messageId,entry.messageId);
   assert.equal(input.expectedRevision,entry.revision);
   if(method==='assistant.setReminderFollowUp'){
     assert.equal(input.nextAt,input.now+(input.action==='start'?30:10)*minute);
     if(input.action==='start'){
       assert.equal(input.finalAt,input.now+110*minute);
       assert.equal(input.cutoffAt,input.now+120*minute);
       entry.followUp={status:'active',sent:0,finalAt:input.finalAt,cutoffAt:input.cutoffAt};
     }
     entry.followUp.nextAt=input.nextAt;
   }else if(method==='assistant.claimReminderFollowUp'){
     claims++;
     assert.equal(input.now,entry.followUp.nextAt);
     entry.followUp.sent=1;
     entry.followUp.nextAt=entry.followUp.finalAt;
     return {round:1,revision:++entry.revision};
   }else{
     assert.equal(method,'assistant.setReminderCheckIn');
     entry.checked=true;
     entry.followUp.status='finished';entry.followUp.nextAt=0;
   }
   entry.revision++;
   return {outcome:'applied',entries:[entry]};
 });
 f.advance(initial-Date.parse('2026-10-30T08:00:00Z'));
 await f.api.reminder('assistant','first',{...f.input,dueAt:new Date(initial+minute).toISOString()});
 f.advance();await f.api.tick();
 const [row]=(await f.api.snapshot()).reminders;
 entry={messageId:row.messageId,checked:false,checkedAt:0,revision:0};
 const command=operation=>({action:'setReminderFollowUp',operation,messageId:row.messageId,expectedRevision:entry.revision,requestId:randomUUID()});
 const mobile=remoteAssistant(f.api,()=>null);
 for(const invalid of [{now:0},{nextAt:1},{operation:'restart'},{sessionId:'assistant'}]){
   await assert.rejects(f.api.reminderFromUi({...command('start'),...invalid}));
 }
 await assert.rejects(f.api.reminder('assistant','bad',command('start')));
 await f.api.reminderFromUi(command('start'));
 f.advance();await mobile.command(command('snooze'));
 f.advance(9*minute);await f.api.tick();assert.equal(f.events.length,1);
 f.reopen();f.advance(minute);await f.api.tick();await f.api.tick();
 assert.equal(f.events.length,2);
 assert.equal(f.events[1].message.id,'assistant-followup:1:'+row.id);
 assert.match(f.events[1].message.content,/Drink water/);
 const reconnected=remoteAssistant(f.api,()=>null);
 assert.equal((await reconnected.snapshot()).reminderCheckIns[0].followUp.sent,1);
 await reconnected.command({action:'setReminderCheckIn',messageId:row.messageId,checked:true,expectedRevision:entry.revision,requestId:randomUUID()});
 f.advance(98*minute);await f.api.tick();
 f.reopen();await f.api.tick();
 assert.equal(claims,1);assert.equal(f.events.length,2);
 assert.equal((await f.api.snapshot()).reminders.length,1);
});
test('current assistant owns registration; clock independent of persona; desktop uses same ledger',async t=>{const f=await fixture(t);await assert.rejects(f.api.reminder('worker','x',f.input),/current personal assistant/);const clock=await f.api.reminder('assistant','clock',{action:'list'});assert.ok(clock.now&&clock.timeZone);const created=await f.api.reminder('assistant','x',f.input);assert.equal(created.reminders,undefined);assert.equal((await f.api.snapshot()).reminders[0].id,created.reminder.id);const cancelled=await f.api.reminderFromUi({action:'cancel',id:created.reminder.id,revision:1});assert.equal(cancelled.reminder.state,'cancelled');});
test('remote check-in requests require a strict, session-free versioned payload', async () => {
 const { Value } = await import('typebox/value');
 const { RemoteAssistantCommandSchema } = await import('@asterdesk/shared');
 const update = { action:'setReminderCheckIn', messageId:'assistant-reminder:a', checked:true, expectedRevision:0, requestId:randomUUID() };
 const accepts = patch => Value.Check(RemoteAssistantCommandSchema, {...update, ...patch});
 assert.ok(accepts({}));
 assert.ok(accepts({expectedRevision:1, checked:false}));
 const settings={rounds:1,firstMinutes:15,finalMinutes:15,cutoffMinutes:60};
 const policy={action:'setReminderSeriesPolicy',id:'a',revision:1,policyRevision:0,enabled:true,timeZone:'UTC',requestId:update.requestId,settings};
 const start={action:'setReminderFollowUp',operation:'start',messageId:update.messageId,expectedRevision:0,requestId:update.requestId,settings};
 for(const cmd of [start,policy]) {
   assert.ok(Value.Check(RemoteAssistantCommandSchema,cmd));
   for(const bad of [{rounds:3},{firstMinutes:0},{finalMinutes:5.5},{cutoffMinutes:721},{sessionId:'other'}, {finalMinutes:20}, {cutoffMinutes:19}, {rounds:2,finalMinutes:19}, {firstMinutes:4}, {firstMinutes:-1}])
     assert.equal(Value.Check(RemoteAssistantCommandSchema,{...cmd,settings:{...settings,...bad}}),false);
 }
 for(const operation of ['mute','skip','snooze']) assert.equal(Value.Check(RemoteAssistantCommandSchema,{...start,operation}),false);
 assert.equal(Value.Check(RemoteAssistantCommandSchema,{...policy,enabled:false}),false);
 const follow={action:'setReminderFollowUp', messageId:update.messageId, requestId:update.requestId, expectedRevision:0, operation:'start'};
 for(const operation of ['start','snooze','mute','skip']) assert.ok(Value.Check(RemoteAssistantCommandSchema,{...follow,operation}));
 for(const invalid of [{sessionId:'other'},{nextAt:1},{now:1},{checked:true},{operation:'resume'},{expectedRevision:-1}]) {
   assert.equal(Value.Check(RemoteAssistantCommandSchema,{...follow,...invalid}),false);
 }
 for (const patch of [{sessionId:'other'}, {extra:true}, {checked:1}, {requestId:''}, {requestId:' '}, {requestId:'a'.repeat(257)},
   {messageId:'other'}, {messageId:'assistant-reminder:'}, {expectedRevision:-1}, {expectedRevision:0.1}, {expectedRevision:2**53}]) {
   assert.equal(accepts(patch),false,JSON.stringify(patch));
 }
});
test('desktop and remote check-ins share a delivered occurrence, never the model tool', async t => {
 const entries = [];
 const f = await fixture(t, (method, input) => {
   assert.equal(input.sessionId, 'assistant');
   if (method === 'assistant.reminderCheckIns') return { entries };
   assert.equal(method, 'assistant.setReminderCheckIn');
   const { messageId, expectedRevision, checked } = input;
   if (expectedRevision !== (entries[0]?.revision ?? 0)) return { entries, outcome: 'conflict' };
   entries[0] = { messageId, checked, revision: expectedRevision + 1, checkedAt: 100 };
   return { entries, outcome: 'applied' };
 });
 await f.api.reminder('assistant','first',f.input);
 const [row] = (await f.api.snapshot()).reminders;
 const update = { action:'setReminderCheckIn', messageId:row.messageId, checked:true, expectedRevision:0, requestId:randomUUID() };
 await assert.rejects(f.api.reminderFromUi(update));
 f.advance(); await f.api.tick();
 await assert.rejects(f.api.reminder('assistant','model',update));
 await assert.rejects(f.api.reminderFromUi({...update, sessionId:'other'}));
 await assert.rejects(f.api.reminderFromUi({...update, expectedRevision:-1}));
 await assert.rejects(f.api.reminderFromUi({...update, messageId:'assistant-reminder:other'}));
 await assert.rejects(f.api.reminderFromUi({...update, requestId:'a b'}));
 entries.push({messageId:row.messageId,checked:false,revision:0,checkedAt:0});
 const before = await f.api.reminderFromUi({action:'listReminderCheckIns'});
 assert.deepEqual(before.entries, [{messageId:row.messageId,text:f.input.text,checked:false,revision:0,checkedAt:0}]);
 assert.equal((await f.api.reminderFromUi(update)).outcome,'applied');
 const mobile = remoteAssistant(f.api, () => null);
 assert.equal((await mobile.snapshot()).reminderCheckIns[0].checked, true);
 await mobile.command({...update, requestId:randomUUID(),checked:false});
 assert.equal((await mobile.snapshot()).reminderCheckIns[0].checked, true);
 await mobile.command({...update, requestId:randomUUID(),checked:false,expectedRevision:1});
 f.reopen();
 const current = await f.api.reminderFromUi({action:'listReminderCheckIns'});
 assert.equal(current.entries[0].revision,2);
 assert.equal(current.entries[0].checked,false);
 const persisted = entries.shift();
 entries.push({...persisted, messageId:'assistant-reminder:not-in-ledger'});
 assert.deepEqual((await f.api.reminderFromUi({action:'listReminderCheckIns'})).entries, []);
 assert.deepEqual((await remoteAssistant(f.api, () => null).snapshot()).reminderCheckIns, []);
 f.retire();
 await assert.rejects(f.api.reminderFromUi(update));
 assert.equal(entries[0].revision,2);
});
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
