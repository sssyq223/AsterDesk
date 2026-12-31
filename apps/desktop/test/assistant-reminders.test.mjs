import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const { AssistantReminders }=await import('../electron/main/services/assistant-reminders.ts');
async function setup(t){const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),'reminder-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));let now=Date.parse('2026-10-30T08:00:00Z');const delivered=new Map(),calls=[];const ports={path:join(dir,'reminders.json'),now:()=>now,changed:()=>{},deliver:async r=>{calls.push(r);delivered.set(r.messageId,r)}};return {ports,delivered,calls,api:new AssistantReminders(ports),setNow:v=>now=v,get now(){return now},input:(ms=1000)=>({text:'Drink water',dueAt:new Date(now+ms).toISOString()})};}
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
