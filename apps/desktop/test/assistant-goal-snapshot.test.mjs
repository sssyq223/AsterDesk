import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { remoteAssistant } = await import('../electron/main/remote-assistant.ts');

function setup({ legacy = false, checks, reminders } = {}) {
  const current = {
    primarySessionId: 'assistant-session', tasks: [], proposals: [], pending: [], reports: [],
    reminders: reminders ?? [{ id: 'r1', sessionId: 'reminder-private-session',
      messageId: 'assistant-reminder:r1', seriesId: 'series-one', text: 'Same title',
      state: 'delivered', revision: 3, dueAt: 100, deliveredAt: 110,
      grant: { token: 'private-grant' }, registrationGrant: 'private-registration',
    }],
    reminderCheckIns: checks ?? [{ messageId: 'assistant-reminder:r1', seriesId: 'series-one',
      text: 'Same title', checked: true, skipped: false, checkedAt: 120, revision: 1 }],
    reminderSeriesPolicies: [],
  };
  const controller = {
    snapshot: async () => current,
    ...(!legacy && { remoteSnapshot: async () => current }),
  };
  // Snapshot identity resolution is owned by the controller, not an invented host RPC.
  const host = { call: async method => assert.fail(`Unexpected host call: ${method}`) };
  return remoteAssistant(controller, () => host);
}

test('mobile snapshot publishes desktop timezone and controller-owned occurrence identities', async () => {
  const snapshot = await setup().snapshot();
  assert.equal(snapshot.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.doesNotThrow(() => new Intl.DateTimeFormat('en', { timeZone: snapshot.timeZone }));
  assert.equal(snapshot.primarySessionId, 'assistant-session');
  assert.deepEqual(snapshot.reminders, [{ id: 'r1', text: 'Same title', state: 'delivered',
    revision: 3, dueAt: 100, deliveredAt: 110, seriesId: 'series-one', messageId: 'assistant-reminder:r1' }]);
  assert.equal(snapshot.reminderCheckIns[0].seriesId, 'series-one');
  assert.equal(snapshot.reminderCheckIns[0].messageId, 'assistant-reminder:r1');
  assert.deepEqual(snapshot.reminderSeriesPolicies, [], 'feedback remains available without follow-up policies');
  for (const key of ['sessionId', 'grant', 'registrationGrant']) assert.equal(key in snapshot.reminders[0], false);
  assert.equal(JSON.stringify(snapshot).includes('private-grant'), false);
});

test('empty authoritative check-ins remain present, never downgraded to legacy feedback', async () => {
  const snapshot = await setup({ checks: [] }).snapshot();
  assert.equal(Object.hasOwn(snapshot, 'reminderCheckIns'), true);
  assert.deepEqual(snapshot.reminderCheckIns, []);
});

test('legacy controller omits unsupported feedback and missing reminder identity fields', async () => {
  const snapshot = await setup({ legacy: true, reminders: [{ id: 'old', text: 'Same title',
    state: 'delivered', revision: 1, dueAt: 100 }] }).snapshot();
  assert.equal(Object.hasOwn(snapshot, 'reminderCheckIns'), false);
  assert.equal(Object.hasOwn(snapshot, 'reminderSeriesPolicies'), false);
  assert.equal(Object.hasOwn(snapshot.reminders[0], 'messageId'), false);
  assert.equal(Object.hasOwn(snapshot.reminders[0], 'seriesId'), false);
});

test('same-title feedback preserves supplied distinct series and unknown legacy association', async () => {
  const checks = [
    { messageId: 'assistant-reminder:r1', seriesId: 'series-one', text: 'Same title', checked: true, revision: 1, checkedAt: 1 },
    { messageId: 'assistant-reminder:r2', seriesId: 'series-two', text: 'Same title', checked: true, revision: 1, checkedAt: 1 },
    { messageId: 'assistant-reminder:legacy', text: 'Same title', checked: false, revision: 0, checkedAt: 0 },
  ];
  const snapshot = await setup({ checks }).snapshot();
  assert.deepEqual(snapshot.reminderCheckIns, checks);
  assert.equal(Object.hasOwn(snapshot.reminderCheckIns[2], 'seriesId'), false);
});
