import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { mergeReminderDelivery, createReminderDeliveryHandler } = await import('../src/lib/assistant-reminder-delivery.ts');
const { createEventsSlice } = await import('../src/stores/slices/events-slice.ts');
const reminder = { sessionId: 'assistant', message: { id: 'assistant-reminder:one', role: 'assistant', status: 'complete', content: 'Reminder: drink water\n\nScheduled time', createdAt: '2026-10-30T08:00:00Z' } };

test('a recovered follow-up updates open chat once without alerting, even on duplicate delivery', () => {
  const message = { ...reminder.message, id: 'assistant-followup:1:one' };
  let state = { activeSessionId: 'assistant', messages: [] };
  const notify = [];
  const receive = createReminderDeliveryHandler({
    publish: delivery => { state = mergeReminderDelivery(state, delivery); },
    notify: text => notify.push(text),
  });
  receive({ sessionId: 'assistant', message, recovered: true });
  receive({ sessionId: 'assistant', message });
  assert.deepEqual(state.messages, [message]);
  assert.deepEqual(notify, []);
  const last = { ...message, id: 'assistant-followup:2:one' };
  receive({ sessionId: 'assistant', message: { ...message, id: 'assistant-followup:3:one' } });
  receive({ sessionId: 'assistant', message: last });
  receive({ sessionId: 'assistant', message: last });
  assert.deepEqual(state.messages, [message, last]);
  assert.equal(notify.length, 1);
  receive(reminder);
  assert.equal(notify.length, 2);
});

test('reminder delivery preserves streaming state, pending approval and composer draft', () => {
  const streaming = { id: 'answer', role: 'assistant', status: 'streaming', content: 'Working' };
  const state = { activeSessionId: 'assistant', messages: [streaming], isRunning: true, pendingPermissions: { p: {} }, draft: 'Keep this' };
  const next = mergeReminderDelivery(state, reminder);
  assert.equal(next.messages[0], streaming);
  assert.equal(next.messages[1], reminder.message);
  assert.equal(next.isRunning, true);
  assert.equal(next.pendingPermissions, state.pendingPermissions);
  assert.equal(next.draft, state.draft);
  assert.equal(mergeReminderDelivery(next, reminder), next);
  const other = { ...state, activeSessionId: 'other' };
  assert.equal(mergeReminderDelivery(other, reminder), other);
});

test('renderer notifications are deduplicated and never switch sessions', () => {
  let state = { activeSessionId: 'other', messages: [], isRunning: true };
  const notices = [];
  const receive = createReminderDeliveryHandler({ publish: delivery => { state = mergeReminderDelivery(state, delivery); }, notify: text => notices.push(text) });
  receive(reminder); receive(reminder);
  assert.equal(state.activeSessionId, 'other'); assert.deepEqual(state.messages, []);
  assert.deepEqual(notices, ['Reminder: drink water']);
  state = { ...state, activeSessionId: 'assistant' };
  receive(reminder);
  assert.equal(state.messages.length, 1); assert.equal(notices.length, 1);
  receive({ ...reminder, message: { ...reminder.message, id: 'normal-answer' } });
  assert.equal(state.messages.length, 1);
});

test('real event reducer completes the original streaming answer beside a reminder', () => {
  let state = { activeSessionId: 'assistant', messages: [], agentStatuses: {}, runningSessions: {}, sessionOutcomes: {}, latestTurnResults: {}, pendingPermissions: {}, pendingAsks: {}, refreshSessions: async () => {}, refreshQueuedPrompts: async () => {}, isRunning: true };
  const slice = createEventsSlice({ get: () => state, set: update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; }, runtime: { submittedComposerDrafts: new Map(), liveSessionTranscripts: new Set(), cacheBackgroundTranscriptEvent() {} }, withoutRecordKey: (record, key) => { const next = { ...record }; delete next[key]; return next; }, flushPendingSessionConfiguration: async () => {}, triggerAutoTitleSummarization: async () => {} });
  Object.assign(state, slice);
  let ts = 0;
  const emit = event => slice.handleAgentEvent({ sessionId: 'assistant', turnId: 'turn', ts: ++ts, event });
  const answer = { id: 'answer', role: 'assistant', status: 'streaming', content: 'Working', createdAt: reminder.message.createdAt };
  emit({ type: 'message_start', message: answer });
  state = mergeReminderDelivery(state, reminder);
  emit({ type: 'message_update', message: { ...answer, content: 'Working more' }, stream: 'snapshot' });
  emit({ type: 'message_end', message: { ...answer, status: 'complete', content: 'Completed' } });
  assert.equal(state.messages.find(m => m.id === 'answer').content, 'Completed');
  assert.equal(state.messages.find(m => m.id === reminder.message.id), reminder.message);
  assert.equal(state.messages.length, 2); assert.equal(state.isRunning, true);
});


test('report toast uses explicit name, default fallback and removes duplicate report labels', async () => {
 const { reminderNotificationText: text } = await import('../src/lib/assistant-reminder-delivery.ts');
 assert.equal(text('进展汇报：10.28文档检查进展汇报', '小星'), '小星正在汇报「10.28文档检查」的进展');
 for (const name of [undefined, '', '   ']) assert.equal(text('进展汇报：10.28文档检查', name), '个人助手正在汇报「10.28文档检查」的进展');
 assert.equal(text('进展汇报：进展汇报：文档检查进展汇报进展汇报', ' 小星 '), '小星正在汇报「文档检查」的进展');
 assert.equal(text('进展汇报：进展汇报'), '个人助手发来一份进展汇报');
 assert.equal(text('进展汇报：进展汇报功能检查', '星'), '星正在汇报「进展汇报功能检查」的进展');
 assert.equal(text('提醒：喝水', '小星'), '小星提醒你：喝水');
 assert.ok(text('进展汇报：' + '长'.repeat(2000), '名'.repeat(100)).length < 160);
 assert.equal(text('Other notice'), 'Other notice');
});

for (const activeSessionId of ['assistant', 'another-chat']) {
  test(`natural follow-up delivery updates its transcript once without alerts (${activeSessionId})`, () => {
    const event = { ...reminder, message: { ...reminder.message, id: 'assistant-natural-followup:one', content: 'How did that go?' } };
    let state = { activeSessionId, messages: [], retainedTranscripts: { assistant: [] } };
    const alerts = [];
    let chimes = 0;
    const receive = createReminderDeliveryHandler({
      publish: delivery => { state = mergeReminderDelivery(state, delivery); },
      notify: text => { alerts.push(text); chimes++; },
    });
    receive(event); receive(event);
    const messages = activeSessionId === 'assistant' ? state.messages : state.retainedTranscripts.assistant;
    assert.deepEqual(messages.map(m => m.id), [event.message.id]);
    assert.deepEqual(alerts, []);
    assert.equal(chimes, 0);
    if (activeSessionId !== 'assistant') assert.deepEqual(state.messages, []);
  });
}
test('natural follow-up namespace does not accept lookalike IDs or non-assistant messages', () => {
  let state = { activeSessionId: 'assistant', messages: [] };
  const receive = createReminderDeliveryHandler({ publish: delivery => { state = mergeReminderDelivery(state, delivery); }, notify: () => assert.fail('no alert') });
  receive({ ...reminder, message: { ...reminder.message, id: 'assistant-natural-followup-impostor:one' } });
  receive({ ...reminder, message: { ...reminder.message, id: 'assistant-natural-followup:one', role: 'user' } });
  assert.deepEqual(state.messages, []);
});

for (const recovered of [false, true]) {
  test(`idle chat is delivered live once without notifications (recovered=${recovered})`, () => {
    const message = { ...reminder.message, id: 'assistant-wake:wake-one', content: 'How is the desk now?' };
    const draft = { text: 'Keep my draft' }, approvals = { permission: {} };
    let state = { activeSessionId: 'assistant', messages: [], retainedTranscripts: { assistant: [] },
      isRunning: false, draft, pendingPermissions: approvals };
    const receive = createReminderDeliveryHandler({ publish: delivery => { state = mergeReminderDelivery(state, delivery); }, notify: () => assert.fail('idle chat must not notify') });
    receive({ sessionId: 'assistant', message, recovered });
    receive({ sessionId: 'assistant', message, recovered: !recovered });
    assert.deepEqual(state.messages, [message]);
    assert.deepEqual(state.retainedTranscripts.assistant, [message]);
    assert.equal(state.isRunning, false);
    assert.equal(state.draft, draft);
    assert.equal(state.pendingPermissions, approvals);
  });
}

test('background idle delivery stays in its retained session and remains deduplicated on return', () => {
  const message = { ...reminder.message, id: 'assistant-wake:wake-background' };
  const other = { id: 'other-owner', role: 'user', content: 'Other session' };
  let state = { activeSessionId: 'other', messages: [other], retainedTranscripts: { assistant: [], other: [other] } };
  const receive = createReminderDeliveryHandler({ publish: delivery => { state = mergeReminderDelivery(state, delivery); }, notify: () => assert.fail('no alert') });
  receive({ sessionId: 'assistant', message });
  assert.deepEqual(state.messages, [other]);
  assert.equal(state.activeSessionId, 'other');
  assert.deepEqual(state.retainedTranscripts.assistant, [message]);
  state = { ...state, activeSessionId: 'assistant', messages: state.retainedTranscripts.assistant };
  receive({ sessionId: 'assistant', message });
  assert.deepEqual(state.messages, [message]);
});

test('idle delivery rejects wrong namespaces, roles and incomplete messages', () => {
  let state = { activeSessionId: 'assistant', messages: [] };
  const receive = createReminderDeliveryHandler({ publish: delivery => { state = mergeReminderDelivery(state, delivery); }, notify: () => assert.fail('no alert') });
  for (const extra of [
    { id: 'assistant-wake-impostor:one' },
    { id: 'assistant-wake:wake-one', role: 'user' },
    { id: 'assistant-wake:wake-one', role: 'tool' },
    { id: 'assistant-wake:wake-one', status: 'streaming' },
    { id: 'assistant-wake:wake-one', status: 'error' },
  ]) receive({ ...reminder, message: { ...reminder.message, ...extra } });
  assert.deepEqual(state.messages, []);
});
