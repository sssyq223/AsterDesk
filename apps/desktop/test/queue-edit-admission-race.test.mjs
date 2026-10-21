import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createQueueSlice } = await import('../src/stores/slices/queue-slice.ts');
const { api } = await import('../src/lib/api.ts');
function fixture() {
  let state = { activeSessionId: 's', queuedPrompts: {}, pendingPlans: {}, composerPrefill: null,
    agentStatuses: {}, runningSessions: { s: true }, sessions: [{id:'s'}], showToast() {} };
  const slice = createQueueSlice({ get: () => state,
    set: u => { state = {...state, ...(typeof u === 'function' ? u(state) : u)}; },
    runtime: { insertOptimisticUserMessage() {}, retractOptimisticUserMessage() {} },
    promptAttachmentsFromDraft: x => x });
  Object.assign(state, slice);
  return { slice, get: () => state, rows: () => state.queuedPrompts.s ?? [] };
}
function admission() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}
function row(request, id = 'host') {
  return { id, sessionId:'s', content: request.content, userMessageId:request.userMessageId,
    position:1, queueStatus:'queued', createdAt:new Date().toISOString() };
}
const draft = text => ({text, fileReferences:[]});
test('editing a pending head suppresses its late durable echo while the replacement queues', async () => {
  const f=fixture(), gate=admission(); let old;
  api.queuePrompt=async r => { old=row(r,'old'); return gate.promise; };
  api.removeQueuedPrompt=async () => ({});
  api.listQueuedPrompts=async () => ({entries:[]});
  const first=f.slice.enqueuePrompt('original',draft('original'));
  await f.slice.editQueuedPrompt(f.rows()[0].id);
  assert.equal(f.get().composerPrefill.text,'original');
  api.queuePrompt=async r => row(r,'replacement');
  f.get().composerPrefill=null;
  await f.slice.enqueuePrompt('edited',draft('edited'));
  // A delayed host snapshot still names the canceled admission.
  f.slice.applyQueueChanged({sessionId:'s',entries:[old]});
  assert.equal(f.rows().some(x=>x.userMessageId===old.userMessageId),false);
  gate.release(old); await first;
  f.slice.applyQueueChanged({sessionId:'s',entries:[old]});
  assert.deepEqual(f.rows(),[],'the canceled card cannot reappear after ACK either');
});
test('edited head drained before admission reply is not resurrected when refresh is offline', async () => {
  const f=fixture(); let original;
  api.listQueuedPrompts=async()=>({entries:original?[original]:[]});
  api.queuePrompt=async r => (original=row(r,'original'));
  api.removeQueuedPrompt=async()=>{original=undefined;};
  await f.slice.enqueuePrompt('original',draft('original'));
  await f.slice.editQueuedPrompt('original'); f.get().composerPrefill=null;
  const gate=admission(); let edited;
  api.queuePrompt=async r => {edited=row(r,'edited');return gate.promise;};
  api.listQueuedPrompts=async()=>{throw Error('offline');};
  const send=f.slice.enqueuePrompt('edited',draft('edited'));
  f.slice.applyQueueChanged({sessionId:'s',entries:[edited]});
  f.slice.applyQueueChanged({sessionId:'s',entries:[]});
  gate.release(edited); await send;
  assert.deepEqual(f.rows(),[],'late ACK must not revive a task already consumed by the host');
});
test('a newer sending receipt is not overwritten by the admission-time queued state', async()=>{
  const f=fixture(), gate=admission();let entry;
  api.queuePrompt=async r=>{entry=row(r);return gate.promise;};
  api.listQueuedPrompts=async()=>{throw Error('offline');};
  const send=f.slice.enqueuePrompt('same',draft('same'));
  f.slice.applyQueueChanged({sessionId:'s',entries:[{...entry,queueStatus:'sending'}]});
  gate.release(entry);await send;
  assert.equal(f.rows()[0].queueStatus,'sending');
});
