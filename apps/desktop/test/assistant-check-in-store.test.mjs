import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createCheckInStore } = await import('../src/lib/assistant-check-in-store.ts');
const row = { messageId:'assistant-reminder:a', text:'Water', revision:0, checked:false, checkedAt:0 };

test('only a configurable start accepts follow-up settings', async () => {
  const settings = { rounds: 1, firstMinutes: 20, finalMinutes: 20, cutoffMinutes: 30 };
  const writes = [];
  let entry = { ...row, skipped: false };
  const store = createCheckInStore({ onAssistantTasksChanged: () => () => {}, async assistantCheckIn(input) {
    if (input.action !== 'listReminderCheckIns') writes.push(input);
    return { entries: [entry] };
  } });
  const close = store.subscribe(() => {});
  await store.refresh();
  await store.followUp(row.messageId, 'start', settings);
  entry = { ...entry, configurable: true };
  await store.refresh();
  for (const op of ['snooze', 'mute', 'skip']) await store.followUp(row.messageId, op, settings);
  assert.equal(writes.length, 0);
  await store.followUp(row.messageId, 'start', settings);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].settings, settings);
  close();
});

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
test('skip is revisioned, shared, not counted, terminal for follow-ups and manually correctable', async () => {
 let current={...row,skipped:false}, writes=[], notify;
 const store=createCheckInStore({onAssistantTasksChanged(fn){notify=fn;return ()=>{};},async assistantCheckIn(input){
   if(input.action!=='listReminderCheckIns') {
     writes.push(input);
     assert.equal(input.expectedRevision,current.revision);
     current=input.operation==='skip'
       ? {...current,skipped:true,revision:current.revision+1}
       : {...current,skipped:false,checked:input.checked,revision:current.revision+1};
   }
   return {entries:[current]};
 }});
 const chat=store.subscribe(()=>{}), popover=store.subscribe(()=>{});
 await store.refresh();
 await Promise.all([store.followUp(row.messageId,'skip'),store.toggle(row.messageId),store.followUp(row.messageId,'start')]);
 assert.equal(writes.length,1);
 assert.equal(writes[0].action,'setReminderFollowUp');
 assert.equal(writes[0].operation,'skip');
 assert.equal(store.snapshot().entries.get(row.messageId).skipped,true);
 assert.equal(store.snapshot().counts.get('Water')??0,0);
 for(const operation of ['start','mute','snooze','skip'])await store.followUp(row.messageId,operation);
 assert.equal(writes.length,1,'skipped occurrences reject further follow-up writes');
 await store.toggle(row.messageId);
 assert.equal(writes[1].action,'setReminderCheckIn');
 assert.equal(writes[1].checked,true);
 assert.equal(store.snapshot().entries.get(row.messageId).skipped,false);
 assert.equal(store.snapshot().counts.get('Water'),1);
 await store.followUp(row.messageId,'skip');
 assert.equal(writes.length,2,'checked occurrences cannot be skipped');
 current={...current,checked:false,skipped:true,revision:3};
 await notify();
 assert.equal(store.snapshot().counts.get('Water')??0,0);
 assert.equal(store.snapshot().entries.get(row.messageId).skipped,true);
 chat();popover();
});
test('old Host snapshots preserve follow-ups and manual check-ins but cannot skip', async () => {
 const writes=[];
 let current={...row};
 const store=createCheckInStore({onAssistantTasksChanged:()=>()=>{},async assistantCheckIn(input){
   if(input.action!=='listReminderCheckIns') {
     writes.push(input);
     current={...current,revision:current.revision+1,checked:input.checked??false};
   }
   return {entries:[current]};
 }});
 const close=store.subscribe(()=>{});await store.refresh();
 await store.followUp(row.messageId,'skip');
 assert.equal(writes.length,0,'absence of skipped is not skip capability');
 await store.followUp(row.messageId,'start');
 assert.equal(writes[0].operation,'start');
 await store.toggle(row.messageId);
 assert.equal(writes[1].checked,true);
 close();
});
test('a lost skip reply reconciles without replaying or inventing a check-in', async () => {
 let current={...row,skipped:false}, writes=0;
 const store=createCheckInStore({onAssistantTasksChanged:()=>()=>{},async assistantCheckIn(input){
   if(input.action!=='listReminderCheckIns'){
     writes++;current={...current,skipped:true,revision:1};throw Error('lost reply');
   }
   return {entries:[current]};
 }});
 const close=store.subscribe(()=>{});await store.refresh();
 await store.followUp(row.messageId,'skip');await store.refresh();
 assert.equal(writes,1);
 assert.equal(store.snapshot().entries.get(row.messageId).skipped,true);
 assert.equal(store.snapshot().failed.has(row.messageId),false);
 assert.equal(store.snapshot().counts.size,0);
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
