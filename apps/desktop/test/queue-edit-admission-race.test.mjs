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


for (const eventBeforeAck of [true, false]) {
test(`edited head keeps its slot before admission ACK and throughout reorder (event first: ${eventBeforeAck})`, async () => {
  const f = fixture();
  const a = row({ content: 'first', userMessageId: 'ua' }, 'a');
  const b = row({ content: 'second', userMessageId: 'ub' }, 'b');
  let server = [a, b], request, edited;
  const accept = admission(), reorder = admission(), enteredReorder = admission();
  api.removeQueuedPrompt = async id => { server = server.filter(item => item.id !== id); };
  api.listQueuedPrompts = async () => ({ entries: server });
  api.queuePrompt = value => { request = value; edited = row(value, 'edited'); return accept.promise; };
  api.reorderQueuedPrompt = (id, slot) => {
    assert.equal(id, 'edited');
    assert.deepEqual(slot, { sessionId: 's', targetId: 'b', placement: 'before' });
    enteredReorder.release(); return reorder.promise;
  };
  f.slice.applyQueueChanged({ sessionId: 's', entries: server });
  await f.slice.editQueuedPrompt('a');
  assert.equal(f.get().composerPrefill.text, 'first');
  f.get().composerPrefill = null;
  const sending = f.slice.enqueuePrompt('edited first', draft('edited first'));
  const contents = () => f.rows().map(item => item.content);
  assert.deepEqual(contents(), ['edited first', 'second'], 'first optimistic frame');
  f.slice.applyQueueChanged({ sessionId: 's', entries: [b] });
  assert.deepEqual(contents(), ['edited first', 'second'], 'refresh with only old canonical row');
  server = [b, edited];
  if (eventBeforeAck) f.slice.applyQueueChanged({ sessionId: 's', entries: server });
  assert.deepEqual(contents(), ['edited first', 'second'], 'canonical event before ACK');
  assert.equal(f.rows().filter(item => item.userMessageId === request.userMessageId).length, 1);
  accept.release(edited);
  await enteredReorder.promise;
  assert.deepEqual(contents(), ['edited first', 'second'], 'ACK replacement');
  await f.slice.refreshQueuedPrompts('s');
  assert.deepEqual(contents(), ['edited first', 'second'], 'tail snapshot while reorder pending');
  server = [edited, b];
  reorder.release({ moved: true });
  assert.equal(await sending, true);
  await f.slice.refreshQueuedPrompts('s');
  assert.deepEqual(contents(), ['edited first', 'second']);
  f.slice.applyQueueChanged({ sessionId: 's', entries: [b, edited] });
  assert.deepEqual(contents(), ['second', 'edited first'], 'confirmed placement must not pin later Host moves');
});
}

test('failed edited admission removes its optimistic row and allows retry in original slot', async () => {
  const f = fixture();
  const a = row({ content: 'first', userMessageId: 'ua' }, 'a');
  const b = row({ content: 'second', userMessageId: 'ub' }, 'b');
  api.removeQueuedPrompt = async () => ({});
  api.listQueuedPrompts = async () => ({ entries: [b] });
  f.slice.applyQueueChanged({ sessionId: 's', entries: [a, b] });
  await f.slice.editQueuedPrompt('a'); f.get().composerPrefill = null;
  api.queuePrompt = async () => { throw new Error('admission failed'); };
  assert.equal(await f.slice.enqueuePrompt('edited first', draft('edited first')), false);
  assert.deepEqual(f.rows().map(item => item.id), ['b']);
  let reject;
  api.queuePrompt = () => new Promise((_, fail) => { reject = fail; });
  const retry = f.slice.enqueuePrompt('retry first', draft('retry first'));
  assert.deepEqual(f.rows().map(item => item.content), ['retry first', 'second']);
  reject(new Error('offline'));
  assert.equal(await retry, false);
});

for (const missingNeighbor of [false, true]) {
  test(`rejected edit reorder releases placement and respects Host state (missing neighbor: ${missingNeighbor})`, async () => {
    const f = fixture(), gate = admission(), entered = admission();
    const a = row({ content: 'first', userMessageId: 'ua' }, 'a');
    const b = row({ content: 'second', userMessageId: 'ub' }, 'b');
    let server = [b], edited;
    api.removeQueuedPrompt = async () => ({});
    api.listQueuedPrompts = async () => ({ entries: server });
    api.queuePrompt = async value => {
      edited = row(value, 'edited'); server = [b, edited]; return edited;
    };
    api.reorderQueuedPrompt = () => { entered.release(); return gate.promise; };
    f.slice.applyQueueChanged({ sessionId: 's', entries: [a, b] });
    await f.slice.editQueuedPrompt('a'); f.get().composerPrefill = null;
    const sending = f.slice.enqueuePrompt('edited', draft('edited'));
    await entered.promise;
    if (missingNeighbor) server = [edited];
    f.slice.applyQueueChanged({ sessionId: 's', entries: server });
    assert.deepEqual(f.rows().map(item => item.id), missingNeighbor ? ['edited'] : ['edited', 'b']);
    gate.release({ moved: false });
    assert.equal(await sending, true, 'failed placement is not failed admission');
    await f.slice.refreshQueuedPrompts('s');
    assert.deepEqual(f.rows().map(item => item.id), missingNeighbor ? ['edited'] : ['b', 'edited']);
    server = [];
    f.slice.applyQueueChanged({ sessionId: 's', entries: [] });
    assert.deepEqual(f.rows(), [], 'placement must never resurrect consumed rows');
  });
}
