import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createCheckInStore } = await import('../src/lib/assistant-check-in-store.ts');
const row = { messageId:'assistant-reminder:a', text:'Water', revision:0, checked:false, checkedAt:0 };

test('follow-ups and check-ins share a lock and never use a client clock', async () => {
 const writes=[];
 let entry=row;
 const store=createCheckInStore({onAssistantTasksChanged:()=>()=>{},async assistantCheckIn(input){
   if(input.action!=='listReminderCheckIns'){
     writes.push(input);
     entry={...entry,revision:entry.revision+1,followUp:{status:input.operation==='mute'?'muted':'active'}};
   }
   return {entries:[entry]};
 }});
 const close=store.subscribe(()=>{});
 await store.refresh();
 await Promise.all([store.followUp(row.messageId,'start'),store.toggle(row.messageId),store.followUp(row.messageId,'start')]);
 await store.followUp(row.messageId,'snooze');
 await store.followUp(row.messageId,'mute');
 assert.deepEqual(writes.map(({operation,expectedRevision})=>[operation,expectedRevision]),[['start',0],['snooze',1],['mute',2]]);
 for(const cmd of writes)assert.deepEqual(Object.keys(cmd).sort(),['action','expectedRevision','messageId','operation','requestId']);
 assert.equal(store.snapshot().entries.get(row.messageId).followUp.status,'muted');
 close();
});
test('two surfaces share confirmed check-ins and stale edits read the winning revision', async () => {
  const reply = Promise.withResolvers();
  let dispatch, subscriptions = 0, writes = 0, current = row;
  const store = createCheckInStore({
    onAssistantTasksChanged(fn) { dispatch = fn; subscriptions++; return () => subscriptions--; },
    async assistantCheckIn(input) {
      if (input.action === 'listReminderCheckIns') return { entries:[current] };
      ++writes;
      assert.equal(input.expectedRevision, current.revision);
      assert.equal(input.checked, !current.checked);
      assert.ok(input.requestId);
      if (writes === 1) return reply.promise;
      current = { ...row, revision:3, checked:true };
      return { entries:[current], outcome:'conflict' };
    },
  });
  const stopChat = store.subscribe(() => {}), stopPopover = store.subscribe(() => {});
  await store.refresh();
  assert.equal(subscriptions,1);
  const pending = store.toggle(row.messageId);
  const duplicate = store.toggle(row.messageId);
  assert.equal(store.snapshot().entries.get(row.messageId).checked, false);
  assert.ok(store.snapshot().pending.has(row.messageId));
  await Promise.resolve();
  assert.equal(writes,1);
  current = { ...row, revision:1, checked:true };
  reply.resolve({ entries:[current], outcome:'applied' });
  await Promise.all([pending, duplicate]);
  assert.equal(store.snapshot().entries.get(row.messageId).checked, true);
  await store.toggle(row.messageId);
  assert.equal(store.snapshot().entries.get(row.messageId).revision, 3);
  current = { ...row, revision:4 };
  await dispatch();
  assert.equal(store.snapshot().entries.get(row.messageId).checked, false);
  stopChat(); stopPopover();
  assert.equal(subscriptions,0);
});

test('a lost write reply is reconciled by the next authoritative revision without resending', async () => {
  let current = row, writes = 0;
  const store = createCheckInStore({
    onAssistantTasksChanged() { return () => {}; },
    async assistantCheckIn(input) {
      if (input.action === 'listReminderCheckIns') return { entries:[current,
        {...row, messageId:'assistant-reminder:b', text:'  Water ', checked:true, revision:1},
        {...row, messageId:'assistant-reminder:c', text:'Other', checked:true, revision:1}] };
      writes++;
      current = {...current, checked:true, revision:1, checkedAt:42};
      throw Error('reply lost');
    },
  });
  const stop = store.subscribe(() => {});
  await store.refresh();
  await store.toggle(row.messageId);
  await store.refresh();
  assert.equal(writes,1);
  assert.equal(store.snapshot().counts.get('Water'),2);
  assert.equal(store.snapshot().counts.get('Other'),1);
  assert.equal(store.snapshot().entries.get(row.messageId).checked,true);
  assert.equal(store.snapshot().failed.has(row.messageId),false);
  stop();
});

test('failed edits never fake success and stale responses cannot overwrite a new subscription', async () => {
  const old = Promise.withResolvers();
  let status = 'normal';
  const store = createCheckInStore({
    onAssistantTasksChanged() { return () => {}; },
    async assistantCheckIn(input) {
      if (status === 'old') return old.promise;
      if (status === 'offline' || input.action === 'setReminderCheckIn') throw Error('offline');
      return { entries:[row] };
    },
  });
  const stop = store.subscribe(() => {});
  await store.refresh();
  await store.toggle(row.messageId);
  await store.refresh();
  assert.equal(store.snapshot().entries.get(row.messageId).checked, false);
  assert.ok(store.snapshot().failed.has(row.messageId));
  status = 'offline'; await store.refresh();
  assert.ok(store.snapshot().unavailable);
  status = 'normal'; await store.toggle(row.messageId);
  assert.equal(store.snapshot().unavailable,false);
  status = 'old'; const previous = store.refresh();
  await Promise.resolve(); stop();
  status = 'normal'; const stopNew = store.subscribe(() => {});
  await store.refresh();
  old.resolve({ entries:[{ ...row, messageId:'other', checked:true }] });
  await previous;
  assert.deepEqual([...store.snapshot().entries.keys()], [row.messageId]);
  stopNew();
});
