import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { reminderCheckIns } = await import('../electron/main/services/assistant-check-ins.ts');
const { listSeriesPolicies, setSeriesPolicy, revokeBeforeEdit, enrollSeries } = await import('../electron/main/services/assistant-series-policies.ts');
const { createReminderFollowUps } = await import('../electron/main/services/assistant-reminder-follow-ups.ts');
const { DEFAULT_FOLLOW_UP_SETTINGS } = await import('@asterdesk/shared');
const minute = 60_000;
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const settings = { rounds: 1, firstMinutes: 180, finalMinutes: 180, cutoffMinutes: 240 };
function fixture() {
  let now = new Date(2026, 11, 31, 8).getTime(), changes = 0;
  const scheduled = { id: 'next', revision: 3, state: 'scheduled', recurrence: 'daily', seriesId: 'daily',
    sourceSessionId: 'assistant', dueAt: now + minute, text: 'Water' };
  const delivered = { id: 'first', revision: 2, state: 'delivered', recurrence: 'daily', seriesId: 'daily',
    sourceSessionId: 'assistant', dueAt: now, deliveredAt: now, messageId: 'assistant-reminder:first', text: 'Water' };
  const entry = { messageId: delivered.messageId, revision: 0, checked: false, checkedAt: 0, configurable: true };
  const grant = { seriesId: 'daily', enabled: true, revision: 1, fromDueAt: now, timeZone: zone(), settings: { ...settings } };
  let rows = [scheduled, delivered], policies = [grant], configurable = true;
  const calls = [];
  const host = { async call(method, params) {
    calls.push([method, params]);
    if (method === 'assistant.reminderSeriesPolicies') return { policies, ...(configurable ? { configurable: true } : {}) };
    if (method === 'assistant.setReminderSeriesPolicy') return { outcome: 'applied' };
    if (method === 'assistant.enrollReminderSeries') return { applied: true };
    if (method === 'assistant.reminderCheckIns') return { entries: [structuredClone(entry)] };
    if (method === 'assistant.setReminderFollowUp' || method === 'assistant.setReminderCheckIn') return { outcome: 'applied', entries: [structuredClone(entry)] };
    throw Error('Unexpected Host call: ' + method);
  } };
  let activeHost = host;
  const p = { sessionId: 'assistant', now: () => now, verify: async id => assert.equal(id, 'assistant'),
    list: async () => rows, host: () => activeHost, changed: () => changes++ };
  return { p, host, calls, scheduled, delivered, entry, grant, get changes() { return changes; },
    setNow(value) { now = value; }, advance(value) { now += value; }, rows(value) { rows = value; },
    policies(value) { policies = value; }, legacy() { configurable = false; },
    switchHost() { activeHost = { ...host }; },
    series(patch = {}) { return { action: 'setReminderSeriesPolicy', id: scheduled.id, revision: scheduled.revision,
      policyRevision: grant.revision, enabled: true, requestId: 'policy', timeZone: zone(), ...patch }; },
    start(patch = {}) { return { action: 'setReminderFollowUp', operation: 'start', messageId: delivered.messageId,
      expectedRevision: entry.revision, requestId: 'start', ...patch }; },
  };
}

test('new Host exposes real enabled settings and defaults for disabled series; legacy hides settings', async () => {
  const f = fixture();
  assert.deepEqual((await listSeriesPolicies(f.p)).policies[0].settings, settings);
  f.grant.enabled = false;
  assert.deepEqual((await listSeriesPolicies(f.p)).policies[0].settings, DEFAULT_FOLLOW_UP_SETTINGS);
  f.policies([]);
  assert.deepEqual((await listSeriesPolicies(f.p)).policies[0].settings, DEFAULT_FOLLOW_UP_SETTINGS);
  f.legacy();
  assert.equal(Object.hasOwn((await listSeriesPolicies(f.p)).policies[0], 'settings'), false);
});

test('an enabled series can be reconfigured in place; settings and revisions reach Host unchanged', async () => {
  const f = fixture();
  const custom = { rounds: 2, firstMinutes: 10, finalMinutes: 30, cutoffMinutes: 90 };
  assert.deepEqual(await setSeriesPolicy(f.p, f.series({ settings: custom })), { outcome: 'applied' });
  const [method, params] = f.calls.at(-1);
  assert.equal(method, 'assistant.setReminderSeriesPolicy');
  assert.deepEqual(params, { sessionId: 'assistant', seriesId: 'daily', enabled: true, expectedRevision: 1,
    requestId: 'policy', fromDueAt: f.scheduled.dueAt, timeZone: zone(), settings: custom });
  f.host.call = async (method) => method === 'assistant.reminderSeriesPolicies'
    ? { policies: [f.grant], configurable: true } : { outcome: 'conflict' };
  assert.deepEqual(await setSeriesPolicy(f.p, f.series({ settings: custom })), { outcome: 'conflict' });
  assert.equal(f.changes, 1);
});

test('legacy series reject explicit settings, but default enable and settings-free disable/revoke remain compatible', async () => {
  const f = fixture(); f.legacy();
  await assert.rejects(setSeriesPolicy(f.p, f.series({ settings })), /settings|configur|support/i);
  assert.equal(f.calls.some(([method]) => method === 'assistant.setReminderSeriesPolicy'), false);
  await setSeriesPolicy(f.p, f.series());
  await setSeriesPolicy(f.p, f.series({ enabled: false }));
  await revokeBeforeEdit(f.p, 'daily');
  for (const [, params] of f.calls.filter(([method]) => method === 'assistant.setReminderSeriesPolicy')) {
    assert.equal(Object.hasOwn(params, 'settings'), false);
  }
});

test('invalid series settings, disable smuggling and unknown fields fail before Host access', async () => {
  const f = fixture();
  for (const patch of [ { settings: null }, { settings: undefined }, { settings: { ...settings, extra: true } },
    { settings: { ...settings, rounds: 3 } }, { settings: { ...settings, firstMinutes: 5.5 } },
    { settings: { ...settings, cutoffMinutes: 721 } }, { settings: { ...settings, finalMinutes: 181 } },
    { settings: { rounds: 2, firstMinutes: 10, finalMinutes: 14, cutoffMinutes: 30 } },
    { settings: { ...settings, cutoffMinutes: 184 } }, { enabled: false, settings },
    { enabled: false, settings: undefined }, { sessionId: 'other' }, { configurable: true } ]) {
    await assert.rejects(setSeriesPolicy(f.p, f.series(patch)), /Invalid/);
  }
  assert.deepEqual(f.calls, []);
});

test('custom series still require current future unattempted schedule, local zone and verified identity', async () => {
  for (const kind of ['past', 'attempted', 'revision', 'owner', 'zone', 'identity', 'host']) {
    const f = fixture(); const input = f.series({ settings });
    if (kind === 'past') f.scheduled.dueAt = f.p.now();
    if (kind === 'attempted') f.scheduled.deliveryStartedAt = f.p.now() - minute;
    if (kind === 'revision') input.revision--;
    if (kind === 'owner') f.scheduled.sourceSessionId = 'other';
    if (kind === 'zone') input.timeZone = 'Wrong/Zone';
    if (kind === 'identity') f.p.verify = async () => { throw Error('Not assistant'); };
    if (kind === 'host') f.p.verify = async () => f.switchHost();
    await assert.rejects(setSeriesPolicy(f.p, input));
    assert.equal(f.calls.some(([method]) => method === 'assistant.setReminderSeriesPolicy'), false, kind);
  }
});

test('recovery includes deliveries older than two hours using actual delivery and configured cutoff', async () => {
  const f = fixture(); f.advance(181 * minute);
  f.delivered.deliveryDueAt = f.grant.fromDueAt;
  f.delivered.dueAt = f.delivered.deliveredAt - minute;
  const result = await enrollSeries(f.p, [f.delivered], [f.entry], () => true);
  assert.equal(result.changed, true);
  const [method, params] = f.calls.at(-1);
  assert.equal(method, 'assistant.enrollReminderSeries');
  assert.equal(params.deliveredAt, f.delivered.deliveredAt);
  assert.equal(params.dueAt, f.delivered.deliveryDueAt);
  assert.equal(params.now, f.p.now());
  assert.equal(params.expectedRevision, f.grant.revision);
  assert.equal(Object.hasOwn(params, 'settings'), false);
  f.advance(59 * minute); f.calls.length = 0;
  assert.equal((await enrollSeries(f.p, [f.delivered], [f.entry], () => true)).changed, false);
  assert.equal(f.calls.some(([method]) => method === 'assistant.enrollReminderSeries'), false);
});

test('recovery bounds the coarse scan at 720 minutes and preserves the legacy delivery window', async () => {
  const f = fixture();
  f.grant.settings = { rounds: 1, firstMinutes: 700, finalMinutes: 700, cutoffMinutes: 720 };
  f.advance(719 * minute);
  assert.equal((await enrollSeries(f.p, [f.delivered], [f.entry], () => true)).changed, true);
  f.advance(minute); f.calls.length = 0;
  await enrollSeries(f.p, [f.delivered], [f.entry], () => true);
  assert.deepEqual(f.calls, []);
  f.setNow(f.delivered.deliveredAt + 120 * minute);
  delete f.grant.settings; f.legacy();
  assert.equal((await enrollSeries(f.p, [f.delivered], [f.entry], () => true)).changed, false);
  f.advance(-minute);
  assert.equal((await enrollSeries(f.p, [f.delivered], [f.entry], () => true)).changed, true);
});

test('recovery rejects midnight crossing, touched feedback, pre-grant original due dates and stale callbacks', async () => {
  for (const kind of ['midnight', 'checked', 'followUp', 'revision', 'grant', 'stopped', 'expiredDuringRead']) {
    const f = fixture();
    if (kind === 'midnight') {
      f.delivered.deliveredAt = new Date(2026, 11, 31, 21).getTime();
      f.delivered.dueAt = f.delivered.deliveredAt; f.setNow(f.delivered.deliveredAt);
    }
    if (kind === 'checked') f.entry.checked = true;
    if (kind === 'followUp') f.entry.followUp = { status: 'muted' };
    if (kind === 'revision') f.entry.revision = 1;
    if (kind === 'grant') f.delivered.deliveryDueAt = f.grant.fromDueAt - minute;
    let current = true;
    if (kind === 'stopped' || kind === 'expiredDuringRead') {
      const call = f.host.call;
      f.host.call = async (...args) => {
        const result = await call(...args);
        if (kind === 'stopped') current = false;
        else f.advance(240 * minute);
        return result;
      };
    }
    assert.equal((await enrollSeries(f.p, [f.delivered], [f.entry], () => current)).changed, false, kind);
    assert.equal(f.calls.some(([method]) => method === 'assistant.enrollReminderSeries'), false, kind);
  }
});

test('zone mismatch retries only until the delivery-based custom cutoff', async () => {
  const f = fixture(); f.grant.timeZone = 'Wrong/Zone'; f.advance(239.5 * minute);
  const result = await enrollSeries(f.p, [f.delivered], [f.entry], () => true);
  assert.equal(result.retryAt, f.delivered.deliveredAt + 240 * minute);
  assert.equal(result.changed, false);
  f.advance(0.5 * minute);
  assert.equal((await enrollSeries(f.p, [f.delivered], [f.entry], () => true)).retryAt, Infinity);
});

test('custom one-shot start computes a single-round absolute schedule from the trusted clock', async () => {
  const f = fixture();
  f.entry.revision = 4;
  f.entry.followUp = { rounds: 1, status: 'active', sent: 0, nextAt: f.p.now() + 180 * minute,
    finalAt: f.p.now() + 180 * minute, cutoffAt: f.p.now() + 240 * minute };
  const view = await reminderCheckIns(f.p, f.start({ settings }));
  const [method, params] = f.calls.at(-1);
  assert.equal(method, 'assistant.setReminderFollowUp');
  assert.deepEqual(params, { sessionId: 'assistant', messageId: f.delivered.messageId,
    expectedRevision: 4, requestId: 'start', action: 'start', now: f.p.now(), settings,
    nextAt: f.p.now() + 180 * minute, finalAt: f.p.now() + 180 * minute, cutoffAt: f.p.now() + 240 * minute });
  assert.equal(view.entries[0].followUp.rounds, 1);
  assert.equal(view.entries[0].configurable, true);
  assert.equal(view.entries[0].text, 'Water');
  assert.equal(f.changes, 1);
});

test('default one-shot start keeps 30/110/120 offsets and omits settings for legacy Host', async () => {
  const f = fixture(); delete f.entry.configurable;
  const view = await reminderCheckIns(f.p, f.start());
  const params = f.calls.at(-1)[1];
  assert.equal(params.nextAt, f.p.now() + 30 * minute);
  assert.equal(params.finalAt, f.p.now() + 110 * minute);
  assert.equal(params.cutoffAt, f.p.now() + 120 * minute);
  assert.equal(Object.hasOwn(params, 'settings'), false);
  assert.equal(Object.hasOwn(view.entries[0], 'configurable'), false);
});

test('manual windows reject local midnight instead of shortening or extending custom settings', async () => {
  const f = fixture(); f.setNow(new Date(2026, 11, 31, 22).getTime());
  await assert.rejects(reminderCheckIns(f.p, f.start({ settings })), /midnight/);
  await assert.rejects(reminderCheckIns(f.p, f.start()), /midnight/);
  assert.deepEqual(f.calls, []);
  const short = { rounds: 1, firstMinutes: 5, finalMinutes: 5, cutoffMinutes: 10 };
  await reminderCheckIns(f.p, f.start({ settings: short }));
  assert.equal(f.calls.at(-1)[1].cutoffAt, f.p.now() + 10 * minute);
});

test('strict action field sets reject null, undefined, malformed settings and all smuggled fields', async () => {
  const f = fixture();
  const commands = [
    ...[null, undefined, {}, { ...settings, firstMinutes: 4 }, { ...settings, rounds: 2 },
      { ...settings, cutoffMinutes: 180 }, { ...settings, finalMinutes: 180.5 },
      { ...settings, cutoffMinutes: 721 }, { ...settings, extra: true }].map(settings => f.start({ settings })),
    ...['mute', 'snooze', 'skip'].flatMap(operation => [
      f.start({ operation, settings }), f.start({ operation, settings: undefined }),
      f.start({ operation, checked: false }), f.start({ operation, nextAt: 1 }),
    ]),
    { action: 'setReminderCheckIn', messageId: f.delivered.messageId, expectedRevision: 0, requestId: 'check', checked: true, settings },
    { action: 'setReminderCheckIn', messageId: f.delivered.messageId, expectedRevision: 0, requestId: 'check', checked: true, operation: 'mute' },
    { action: 'listReminderCheckIns', settings }, f.start({ now: 1 }), f.start({ sessionId: 'other' }),
  ];
  for (const command of commands) await assert.rejects(reminderCheckIns(f.p, command), /Invalid/);
  assert.deepEqual(f.calls, []);
});

test('custom commands retain source intersection, pending repair privacy and Host switch rejection', async () => {
  const f = fixture();
  const unrelated = { ...f.entry, messageId: 'assistant-reminder:other' };
  f.entry.pendingRound = 2;
  const call = f.host.call;
  f.host.call = async (...args) => { const result = await call(...args); return { ...result, entries: [...result.entries, unrelated] }; };
  const pending = [];
  const view = await reminderCheckIns(f.p, f.start({ settings }), (...args) => pending.push(args));
  assert.deepEqual(view.entries.map(e => e.messageId), [f.delivered.messageId]);
  assert.deepEqual(pending, [[f.delivered.messageId, 2]]);
  assert.equal(Object.hasOwn(view.entries[0], 'pendingRound'), false);
  for (const patch of [{ sourceSessionId: 'other' }, { reportTarget: 'progress' }, { messageId: 'spoof' }]) {
    const bad = fixture(); Object.assign(bad.delivered, patch);
    await assert.rejects(reminderCheckIns(bad.p, f.start({ settings })), /available/);
    assert.deepEqual(bad.calls, []);
  }
  const switched = fixture();
  const original = switched.host.call;
  switched.host.call = async (...args) => { const result = await original(...args); switched.switchHost(); return result; };
  await assert.rejects(reminderCheckIns(switched.p, switched.start({ settings })), /Host changed/);
  assert.equal(switched.changes, 0);
});

test('scheduler restart enrolls a long-window delivery, reads Host timing and sends the due final slot once', async () => {
  const f = fixture(); f.rows([f.delivered]); f.advance(181 * minute);
  const emitted = [], errors = [];
  const call = f.host.call;
  f.host.call = async (method, params) => {
    if (method === 'assistant.enrollReminderSeries') {
      const result = await call(method, params);
      f.entry.revision = 1;
      f.entry.followUp = { rounds: 1, timeZone: zone(), status: 'active', sent: 0,
        nextAt: f.delivered.deliveredAt + 180 * minute, finalAt: f.delivered.deliveredAt + 180 * minute,
        cutoffAt: f.delivered.deliveredAt + 240 * minute };
      return result;
    }
    if (method === 'assistant.claimReminderFollowUp') {
      f.calls.push([method, params]);
      assert.equal(params.expectedRevision, 1);
      f.entry.revision++; f.entry.pendingRound = 2;
      Object.assign(f.entry.followUp, { status: 'finished', sent: 1 });
      return { round: 2, revision: 2 };
    }
    if (method === 'assistant.appendReminderFollowUp') {
      f.calls.push([method, params]); delete f.entry.pendingRound;
      return { accepted: true };
    }
    return call(method, params);
  };
  const runner = createReminderFollowUps(() => f.p, () => true, (...args) => emitted.push(args), error => errors.push(error));
  await runner.tick(); await runner.tick();
  assert.deepEqual(errors, []);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0][1].id, 'assistant-followup:2:first');
  assert.equal(f.calls.filter(([method]) => method === 'assistant.enrollReminderSeries').length, 1);
  assert.equal(f.calls.filter(([method]) => method === 'assistant.claimReminderFollowUp').length, 1);
});

test('feedback derives series identity only from the owned delivery ledger, even without follow-ups', async () => {
  const f = fixture();
  f.entry.seriesId = 'forged-host-series';
  const view = await reminderCheckIns(f.p, { action: 'listReminderCheckIns' });
  assert.equal(view.entries[0].seriesId, 'daily');
  assert.equal(view.entries[0].messageId, f.delivered.messageId);
  assert.equal(Object.hasOwn(view.entries[0], 'sourceSessionId'), false);
  assert.equal(Object.hasOwn(view.entries[0], 'followUp'), false);
  delete f.delivered.seriesId;
  const single = await reminderCheckIns(f.p, { action: 'listReminderCheckIns' });
  assert.equal(Object.hasOwn(single.entries[0], 'seriesId'), false);
  f.delivered.sourceSessionId = 'other';
  assert.deepEqual((await reminderCheckIns(f.p, { action: 'listReminderCheckIns' })).entries, []);
});
