import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const { AssistantReminders }=await import('../electron/main/services/assistant-reminders.ts');
async function setup(t){const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),'reminder-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));let now=Date.parse('2026-10-30T08:00:00Z');const delivered=new Map(),calls=[];const ports={path:join(dir,'reminders.json'),now:()=>now,changed:()=>{},deliver:async r=>{calls.push(r);delivered.set(r.messageId,r)}};return {ports,delivered,calls,api:new AssistantReminders(ports),setNow:v=>now=v,get now(){return now},input:(ms=1000)=>({text:'Drink water',dueAt:new Date(now+ms).toISOString()})};}
test('a ledger write failure after revocation keeps the old schedule but not its consent',async t=>{
 const s=await setup(t);
 const row=await s.api.create('a','edit',{...s.input(),recurrence:'daily'});
 const path=s.ports.path;
 let granted=true;
 s.ports.beforeSeriesEdit=async seriesId=>{
   assert.equal(seriesId,row.seriesId);granted=false;
   s.ports.path=join(path,'blocked.json');
 };
 await assert.rejects(s.api.change('a',row.id,row.revision,{action:'update',text:'New time'}),/ENOTDIR|EEXIST|ENOENT|EINVAL/);
 assert.equal(granted,false);s.ports.path=path;
 assert.deepEqual((await new AssistantReminders(s.ports).list('a'))[0],row);
});
test('editing recurrence and opening a downgraded ledger never grants follow-up authority',async t=>{
  const s=await setup(t);
  const reminders=new AssistantReminders(s.ports);
  const original=await reminders.create('a','edit',s.input());
  const edit=(r,recurrence)=>reminders.change('a',r.id,r.revision,{action:'update',recurrence});
  const recurring=await edit(original,'daily');
  assert.equal(recurring.seriesId,original.id);
  const rescheduled=await edit(recurring,'monthly');
  assert.equal(rescheduled.seriesId,recurring.seriesId);
  const legacy=JSON.parse(await readFile(s.ports.path,'utf8'));
  const ordinary=await edit(rescheduled,null);
  assert.equal(ordinary.seriesId,undefined);
  delete legacy.reminders[0].recurrence;
  await writeFile(s.ports.path,JSON.stringify(legacy));
  const reopened=await new AssistantReminders(s.ports).list('a');
  assert.equal(reopened[0].seriesId,undefined);
  assert.equal(reopened[0].messageId,original.messageId);
});

test('retrying or cancelling a superseded failure cannot change the current series grant',async t=>{
  const {listSeriesPolicies,setSeriesPolicy}=await import('../electron/main/services/assistant-series-policies.ts');
  const s=await setup(t),revoked=[];
  s.ports.beforeSeriesEdit=async id=>{revoked.push(id)};
  s.ports.deliver=async()=>{throw Error('unavailable')};
  const first=await s.api.create('a','repeat',{...s.input(),recurrence:'daily'});
  for(let i=0;i<5;i++){s.setNow(first.dueAt+i*900000);await s.api.tick()}
  const rows=await s.api.list('a');
  const failed=rows.find(r=>r.state==='failed'),next=rows.find(r=>r.state==='scheduled');
  const retry=await s.api.change('a',failed.id,failed.revision,{action:'update',dueAt:new Date(next.dueAt+60000).toISOString()});
  assert.deepEqual(revoked,[]);
  const host={call:async method=>{assert.equal(method,'assistant.reminderSeriesPolicies');return {policies:[{seriesId:first.seriesId,revision:1,enabled:true,timeZone:'UTC'}]}}};
  const p={sessionId:'a',list:id=>s.api.list(id),now:s.ports.now,verify:async()=>{},host:()=>host};
  const {policies}=await listSeriesPolicies(p);
  assert.deepEqual(policies.map(x=>x.id),[next.id]);
  await assert.rejects(setSeriesPolicy(p,{...policies[0],id:retry.id,revision:retry.revision,enabled:false,action:'setReminderSeriesPolicy',requestId:'stale'}),/Reminder changed/);
  await s.api.change('a',retry.id,retry.revision,{action:'cancel'});assert.deepEqual(revoked,[]);
  await s.api.change('a',next.id,next.revision,{action:'cancel'});assert.deepEqual(revoked,[first.seriesId]);
});
test('pruning a cancelled successor never restarts its retained failed predecessor',async t=>{
  const s=await setup(t);
  const reminders=new AssistantReminders(s.ports);
  const first=await reminders.create('a','repeat',{...s.input(),recurrence:'daily'});
  s.setNow(first.dueAt);await reminders.tick();
  const next=(await reminders.list('a')).find(r=>r.state==='scheduled');
  await reminders.change('a',next.id,next.revision,{action:'cancel'});
  const ordinary=await reminders.create('a','ordinary',s.input());
  const saved=JSON.parse(await readFile(s.ports.path,'utf8'));
  const parent=saved.reminders.find(r=>r.id===first.id);
  parent.state='failed';parent.failures=5;delete parent.deliveredAt;
  const cancelled=saved.reminders.find(r=>r.id===next.id);
  for(let i=0;i<299;++i){
    const id='settled-'+i;
    saved.reminders.push({...ordinary,id,messageId:'assistant-reminder:'+id,registrationKey:id,state:'cancelled',updatedAt:cancelled.updatedAt+1});
  }
  await writeFile(s.ports.path,JSON.stringify(saved));
  s.setNow(ordinary.dueAt);
  const before=new AssistantReminders(s.ports);await before.tick();
  const retained=await before.list('a');
  assert.ok(retained.some(r=>r.state==='failed'&&r.id===first.id));
  assert.ok(!retained.some(r=>r.id===next.id));
  const restarted=new AssistantReminders(s.ports);await restarted.tick();await restarted.tick();
  assert.deepEqual((await restarted.list('a')).filter(r=>r.state==='scheduled'),[]);
});

test('recurring plans keep one identity and separate occurrences across recovery and pruning',async t=>{
  const s=await setup(t);
  const reminders=new AssistantReminders(s.ports);
  const first=await reminders.create('a','repeat', {...s.input(),recurrence:'daily'});
  const other=await reminders.create('a','same-title', {...s.input(),recurrence:'daily'});
  assert.equal(first.seriesId,first.id);
  assert.notEqual(first.seriesId,other.seriesId);
  s.setNow(first.dueAt);await reminders.tick();
  const read=async()=>JSON.parse(await readFile(s.ports.path,'utf8'));
  const persist=data=>writeFile(s.ports.path,JSON.stringify(data));
  const saved=await read();
  const child=saved.reminders.find(r=>r.registrationKey==='recurrence:'+first.id);
  assert.notEqual(first.messageId,child.messageId);
  assert.equal(child.seriesId,first.seriesId);
  // Old version-one ledgers have registration links but no plan identity.
  for(const r of saved.reminders)delete r.seriesId;
  saved.reminders.reverse();await persist(saved);
  const restored=new AssistantReminders(s.ports);
  const rows=await restored.list('a');
  assert.equal(rows.find(r=>r.id===child.id).seriesId,first.id);
  assert.equal(rows.find(r=>r.id===child.id).dueAt,child.dueAt);
  assert.equal(rows.filter(r=>r.seriesId===first.id).length,2);
  assert.deepEqual(await read(),saved,'read-only recovery never rewrites the file');
  await restored.create('a','ordinary',s.input());
  const pruned=await read();
  pruned.reminders=pruned.reminders.filter(r=>r.id!==first.id);
  await persist(pruned);
  const after=await new AssistantReminders(s.ports).list('a');
  assert.equal(after.find(r=>r.id===child.id).seriesId,first.id);
  assert.equal(after.find(r=>r.registrationKey==='ordinary').seriesId,undefined);
  delete child.seriesId;
  child.sourceSessionId='b';await persist(saved);
  const isolated=await new AssistantReminders(s.ports).list('b');
  assert.equal(isolated[0].seriesId,child.id);
});

test('durable registration, exact deadline and model-free delivery',async t=>{const s=await setup(t);const r=await s.api.create('source','request',s.input());assert.equal(JSON.parse(await readFile(s.ports.path)).reminders.length,1);await s.api.tick();assert.equal(s.calls.length,0);s.setNow(r.dueAt);await s.api.tick();assert.equal(s.calls.length,1);assert.equal((await s.api.list('source'))[0].state,'delivered');await s.api.tick();assert.equal(s.calls.length,1);});
test('registration retry remains idempotent after deadline and rejects a changed payload',async t=>{const s=await setup(t),input=s.input();const r=await s.api.create('source','key',input);s.setNow(r.dueAt+1);assert.equal((await s.api.create('source','key',input)).id,r.id);await assert.rejects(s.api.create('source','key',{...input,text:'different'}),/already used/);});
test('timezone required, time bounded and text validated',async t=>{const s=await setup(t);for(const input of [{text:'x',dueAt:'2026-11-01T10:00'},{text:'',dueAt:s.input().dueAt},{text:'x',dueAt:new Date(s.now).toISOString()},{text:'x',dueAt:new Date(s.now+367*86400000).toISOString()}])await assert.rejects(s.api.create('source',crypto.randomUUID(),input));assert.equal((await s.api.list('source')).length,0);});
test('update requires matching revision and cancel prevents delivery',async t=>{const s=await setup(t);const r=await s.api.create('source','key',s.input());await assert.rejects(s.api.change('other',r.id,1,{action:'cancel'}),/not found/);const changed=await s.api.change('source',r.id,1,{action:'update',text:'New',dueAt:new Date(r.dueAt+2000).toISOString()});assert.equal(changed.revision,2);await assert.rejects(s.api.change('source',r.id,1,{action:'cancel'}),/refresh/);await s.api.change('source',r.id,2,{action:'cancel'});s.setNow(r.dueAt+5000);await s.api.tick();assert.equal(s.calls.length,0);});
test('reopening catches overdue reminders and does not resend completed ones',async t=>{const s=await setup(t);const r=await s.api.create('source','key',s.input());s.setNow(r.dueAt+120000);await new AssistantReminders(s.ports).tick();assert.equal(s.calls.length,1);await new AssistantReminders(s.ports).tick();assert.equal(s.calls.length,1);});
test('lost delivery reply retries stable identity after reopen without duplicate message',async t=>{const s=await setup(t);const base=s.ports.deliver;let fail=true;s.ports.deliver=async r=>{await base(r);if(fail){fail=false;throw Error('reply lost')}};const r=await s.api.create('source','key',s.input());s.setNow(r.dueAt);await s.api.tick();const pending=(await s.api.list('source'))[0];assert.equal(pending.state,'delivering');const reopened=new AssistantReminders(s.ports);s.setNow(pending.retryAt-1);await reopened.tick();assert.equal(s.calls.length,1);s.setNow(pending.retryAt);await reopened.tick();assert.equal(s.calls.length,2);assert.equal(s.delivered.size,1);assert.equal(s.calls[0].messageId,s.calls[1].messageId);assert.equal(s.calls[0].deliveryStartedAt,s.calls[1].deliveryStartedAt);});
test('bounded delivery retries stop after five failures',async t=>{const s=await setup(t);let attempts=0;s.ports.deliver=async()=>{attempts++;throw Error('offline')};const r=await s.api.create('source','key',s.input());s.setNow(r.dueAt);for(let n=0;n<5;n++){await s.api.tick();const row=(await s.api.list('source'))[0];if(row.retryAt)s.setNow(row.retryAt)}assert.equal((await s.api.list('source'))[0].state,'failed');await s.api.tick();assert.equal(attempts,5);});
test('corrupt storage fails closed',async t=>{const s=await setup(t);await writeFile(s.ports.path,'{"version":1,"reminders":[{}]}');await assert.rejects(s.api.list('source'),/Invalid reminder/);});
test('concurrent ticks and creates are serialized',async t=>{const s=await setup(t),input=s.input();await Promise.all([s.api.create('source','same',input),s.api.create('source','same',input)]);s.setNow(s.now+1000);await Promise.all([s.api.tick(),s.api.tick()]);assert.equal(s.calls.length,1);});

test('reject normalized invalid dates and execution-shaped commands', async t => {
  const s = await setup(t);
  for (const dueAt of ['2027-02-30T08:00:00Z', '2027-01-01T24:00:00Z', '2027-01-01T10:60:00Z']) await assert.rejects(s.api.create('source', crypto.randomUUID(), { text: 'x', dueAt }), /calendar/);
  const { parseReminderCommand } = await import('../electron/main/services/assistant-reminders.ts');
  for (const value of [null, [], { action: 'create', text: 'x', dueAt: s.input().dueAt, command: 'run' }, { action: 'cancel', id: 'one' }, { action: 'update', id: 'one', revision: 0 }, { action: 'create', text: {}, dueAt: s.input().dueAt }]) assert.throws(() => parseReminderCommand(value));
});
test('active limit is enforced and cancellation releases a slot', async t => {
  const s = await setup(t);
  for (let n = 0; n < 100; n++) await s.api.create('source', String(n), s.input());
  await assert.rejects(s.api.create('source', 'overflow', s.input()), /Too many/);
  const first = (await s.api.list('source'))[0];
  await s.api.change('source', first.id, first.revision, { action: 'cancel' });
  await s.api.create('source', 'replacement', s.input());
});
test('UI notification exceptions cannot undo persistence or cause delivery retries', async t => {
  const s = await setup(t); s.ports.changed = () => { throw Error('renderer closed'); };
  const row = await s.api.create('source', 'key', s.input());
  s.setNow(row.dueAt); await s.api.tick(); await s.api.tick();
  assert.equal(s.calls.length, 1); assert.equal((await s.api.list('source'))[0].state, 'delivered');
});
test('edit and cancellation reject after persisted delivery intent', async t => {
  const s = await setup(t); s.ports.deliver = async () => { throw Error('lost reply'); };
  const row = await s.api.create('source', 'key', s.input()); s.setNow(row.dueAt); await s.api.tick();
  const current = (await s.api.list('source'))[0];
  await assert.rejects(s.api.change('source', row.id, current.revision, { action: 'cancel' }), /pending/);
  await assert.rejects(s.api.change('source', row.id, current.revision, { action: 'update', text: 'different' }), /pending/);
});
test('failed disk write never acknowledges or calls the delivery sink', async t => {
  const s = await setup(t); await writeFile(s.ports.path, 'broken');
  const path = join(s.ports.path, 'child.json');
  const blocked = new AssistantReminders({ ...s.ports, path });
  await assert.rejects(blocked.create('source', 'key', s.input()));
  assert.equal(s.calls.length, 0);
});

test('retired owner failed recurring reminders never respawn and parseReminderCommand does not mutate input', async t => {
  const { parseReminderCommand } = await import('../electron/main/services/assistant-reminders.ts');
  const rawInput = { action: 'create', text: 'Hydrate', dueAt: '2026-10-31T08:00:00Z', recurrence: { frequency: 'weekly', weekdays: [3, 1] } };
  const before = JSON.stringify(rawInput);
  const parsed = parseReminderCommand(rawInput);
  assert.equal(JSON.stringify(rawInput), before);
  assert.deepEqual(parsed.recurrence, { frequency: 'weekly', weekdays: [1, 3] });

  const s = await setup(t);
  let activeOwner = 'source';
  const api = new AssistantReminders({
    ...s.ports,
    isActiveOwner: id => id === activeOwner,
    deliver: async () => { throw Error('offline'); },
  });
  const row = await api.create('source', 'rec-1', { ...s.input(), recurrence: 'daily' });
  s.setNow(row.dueAt);
  for (let n = 0; n < 5; n++) {
    await api.tick();
    const rows = await api.list('source');
    const cur = rows.find(r => r.id === row.id);
    if (cur?.retryAt) s.setNow(cur.retryAt);
  }
  // Retire 'source'; ticking must never spawn additional recurring occurrences for retired owners.
  activeOwner = 'new-assistant';
  const countBefore = (await api.list('source')).length;
  s.setNow(s.now + 2 * 86400_000);
  await api.tick();
  await api.tick();
  assert.equal((await api.list('source')).length, countBefore);
});
