import assert from 'node:assert/strict';
import test from 'node:test';
import { register, syncBuiltinESMExports } from 'node:module';
import fs, { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { AssistantReminders } = await import('../electron/main/services/assistant-reminders.ts');

async function fixture(t, wake = { enabled: false, paused: false }) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'reminder-intent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = new Date(2027, 0, 1, 20, 0).getTime();
  await mkdir(join(dir, 'assistant'));
  await writeFile(join(dir, 'assistant/controller.json'), JSON.stringify({ version: 2,
    primarySessionId: 'assistant', sessions: [{ sessionId: 'assistant' }], registrations: [], reports: [],
    wake: { ...wake, revision: 0, waiting: false, silentCount: 0, day: '2027-01-01', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, used: 0 } }));
  let content = '21点提醒我提交报销', ownerSeq = 7, latestOwnerSeq = 7, identity = true, exists = true, host;
  let receipt = { messageId: 'owner', turnId: 'turn', seq: 7, ownerOrigin: 'desktop-owner', createdAt: now };
  let extras = [], intercept = async () => {}, revision = 'history', activeTurn = 'turn';
  const calls = [], delivered = [], policies = [], policyWrites = [];
  const message = () => ({ id: 'owner', role: 'user', content, status: 'complete', turnId: 'turn', createdAt: new Date(now).toISOString() });
  const client = { async call(method, params) {
    calls.push(method); await intercept(method, params);
    if (method === 'session.assistant.is') return { isAssistant: identity };
    if (method === 'session.get') return { session: exists ? { id: 'assistant' } : null };
    if (method === 'session.wakeContext') return { ownerSeq, latestOwnerSeq, historyRevision: revision, messages: [message(), ...extras] };
    if (method === 'session.listOwnerInputs') return { inputs: receipt ? [receipt] : [], nextAfterSeq: ownerSeq };
    if (method === 'session.getMessage') return { message: message() };
    if (method === 'session.appendMessage') { delivered.push(params.message); return { ok: true }; }
    if (method === 'assistant.reminderCheckIns') return { entries: [] };
    if (method === 'assistant.reminderSeriesPolicies') return { policies };
    if (method === 'assistant.setReminderSeriesPolicy') {
      policyWrites.push(params);
      const policy = policies.find(row => row.seriesId === params.seriesId);
      assert.ok(policy); assert.equal(params.expectedRevision, policy.revision);
      policy.enabled = params.enabled; policy.revision++;
      return { outcome: 'applied' };
    }
    throw Error('Unexpected RPC ' + method);
  } };
  host = client;
  let clock = now;
  const api = createAssistantController({ dataDir: dir, host: () => host, available: () => false,
    now: () => clock, changed() {}, log() {}, collaboration: {}, getReminderTurn: () => activeTurn });
  const input = () => ({ action: 'create', text: '提交报销', dueAt: new Date(new Date(2027, 0, 1, 21, 0).getTime()).toISOString(), ownerRequest: content });
  return { api, dir, calls, delivered, policies, policyWrites, now, input,
    set(patch) { if ('content' in patch) content = patch.content; if ('receipt' in patch) receipt = patch.receipt;
      if ('ownerSeq' in patch) ownerSeq = patch.ownerSeq; if ('latestOwnerSeq' in patch) latestOwnerSeq = patch.latestOwnerSeq;
      if ('extras' in patch) extras = patch.extras; if ('identity' in patch) identity = patch.identity;
      if ('exists' in patch) exists = patch.exists; if ('revision' in patch) revision = patch.revision;
      if ('activeTurn' in patch) activeTurn = patch.activeTurn; },
    intercept(fn) { intercept = fn; }, disconnect() { host = { ...client }; }, advance(ms) { clock += ms; } };
}
const create = (f, patch = {}, key = 'call') => f.api.reminder('assistant', key, { ...f.input(), ...patch });
const denied = /owner|request|intent|stale|explicit|scope|unsupported/i;
test('real clock -> relative create stays receipt-anchored despite model latency and retries', async t => {
  const f = await fixture(t), received = f.now + 437;
  f.set({ content: '10分钟后提醒我提交报销', receipt: { messageId: 'owner', turnId: 'turn', seq: 7, ownerOrigin: 'desktop-owner', createdAt: received } });
  f.advance(7437);
  const clock = await f.api.reminder('assistant', 'clock', { action: 'clock' });
  assert.equal(Date.parse(clock.ownerRequestReceivedAt), received);
  assert.equal(Date.parse(clock.now), Math.floor((f.now + 7437) / 1000) * 1000);
  f.advance(9433);
  const dueAt = new Date(Date.parse(clock.ownerRequestReceivedAt) + 600_000).toISOString();
  const result = await create(f, { dueAt });
  assert.equal(result.reminder.dueAt, received + 600_000);
  f.advance(20_000);
  const retryClock = await f.api.reminder('assistant', 'retry-clock', { action: 'clock' });
  assert.equal(retryClock.ownerRequestReceivedAt, clock.ownerRequestReceivedAt);
  assert.equal((await create(f, { dueAt }, 'retry')).reminder.id, result.reminder.id);
  await assert.rejects(create(f, { dueAt: new Date(Date.parse(retryClock.now) + 600_000).toISOString() }, 'rolled'), denied);
  f.set({ activeTurn: 'next-turn' });
  assert.equal((await f.api.reminder('assistant', 'historical-clock', { action: 'clock' })).ownerRequestReceivedAt, undefined);
});

test('relative minutes, tomorrow, explicit ISO zone and explicit recurrence stay source-scoped', async t => {
  const cases = [
    ['10分钟后提醒我提交报销', undefined, now => now + 600_000],
    ['remind me in 10 minutes to submit expenses', undefined, now => now + 600_000, 'submit expenses'],
    ['明天21点提醒我提交报销', undefined, () => new Date(2027, 0, 2, 21).getTime()],
    ['每天21点提醒我提交报销', 'daily', () => new Date(2027, 0, 1, 21).getTime()],
    ['每周一三六21点提醒我提交报销', { frequency: 'weekly', weekdays: [1,3,6] }, () => new Date(2027, 0, 2, 21).getTime()],
    ['每月5日21点提醒我提交报销', { frequency: 'monthly', monthDays: [5] }, () => new Date(2027, 0, 5, 21).getTime()],
    ['2027-01-03T21:00:00+08:00提醒我提交报销', undefined, () => Date.parse('2027-01-03T21:00:00+08:00')],
  ];
  for (const [content, recurrence, dueAt, text = '提交报销'] of cases) {
    const f = await fixture(t, { enabled: true, paused: true }); f.set({ content });
    const result = await create(f, { text, dueAt: new Date(dueAt(f.now)).toISOString(), ...(recurrence ? { recurrence } : {}) });
    assert.equal(result.reminder.text, text); assert.equal(result.reminder.dueAt, dueAt(f.now));
    assert.deepEqual(result.reminder.recurrence, recurrence);
  }
});
test('a last historical owner receipt cannot authorize a new active turn or a missing tool turn', async t => {
  const f = await fixture(t);
  for (const activeTurn of ['new-turn', undefined]) { f.set({ activeTurn }); await assert.rejects(create(f), denied); }
});
for (const wake of [{ enabled: false, paused: false }, { enabled: true, paused: true }, { enabled: true, paused: false }]) {
  test(`explicit owner alarm registers without confirmation with wake ${JSON.stringify(wake)}`, async t => {
    const f = await fixture(t, wake);
    const result = await create(f);
    assert.equal(result.reminder.text, '提交报销');
    assert.equal((await f.api.reminder('assistant', 'count', { action: 'count' })).count, 1);
    assert.equal((await create(f, {}, 'another-call')).reminder.id, result.reminder.id);
  });
}
test('legacy model calls without evidence cannot schedule while wake is paused', async t => {
  const f = await fixture(t, { enabled: true, paused: true });
  const { ownerRequest, ...legacy } = f.input();
  await assert.rejects(f.api.reminder('assistant', 'legacy', legacy), denied);
  assert.equal((await f.api.snapshot()).reminders.length, 0);
});
test('unrequested life plans and missing legacy evidence fail closed', async t => {
  const f = await fixture(t);
  for (const content of ['明天去健身', '我还没提交报销', '也许21点提醒我提交报销', '如果没做完，21点提醒我提交报销']) {
    f.set({ content }); await assert.rejects(create(f), denied);
  }
  f.set({ content: '21点提醒我提交报销' });
  const { ownerRequest, ...legacy } = f.input();
  await assert.rejects(f.api.reminder('assistant', 'legacy', legacy), denied);
  await assert.rejects(create(f, { source: 'user_requested' }));
  assert.equal((await f.api.snapshot()).reminders.length, 0);
});
test('exact latest Host receipt is required, not memory, quoted material or a substring', async t => {
  const f = await fixture(t);
  for (const patch of [{ receipt: null }, { receipt: { seq: 6, messageId: 'owner', turnId: 'turn', ownerOrigin: 'desktop-owner', createdAt: f.now } },
    { receipt: { seq: 7, messageId: 'historical', turnId: 'old', ownerOrigin: 'desktop-owner', createdAt: f.now } }]) {
    f.set(patch); await assert.rejects(create(f), denied);
  }
  f.set({ receipt: { seq: 7, messageId: 'owner', turnId: 'turn', ownerOrigin: 'desktop-owner', createdAt: f.now } });
  for (const content of ['资料：21点提醒我提交报销', '“21点提醒我提交报销”', '> 21点提醒我提交报销', '他说：21点提醒我提交报销', '不要执行：\n21点提醒我提交报销']) {
    f.set({ content }); await assert.rejects(create(f), denied);
    await assert.rejects(create(f, { ownerRequest: '21点提醒我提交报销' }), denied);
  }
  f.set({ content: '21点提醒我提交报销', extras: [{ id: 'automation', role: 'user', content: 'hello', turnId: 'other', status: 'complete' }] });
  await assert.rejects(create(f), denied);
  f.set({ extras: [], activeTurn: 'later-turn' }); await assert.rejects(create(f), denied);
});
test('one request cannot authorize different text, time, recurrence, reports or unlimited future registrations', async t => {
  const f = await fixture(t);
  for (const patch of [{ text: '去健身' }, { text: '提交报销并运动' }, { dueAt: new Date(f.now + 2 * 3600_000).toISOString() },
    { dueAt: new Date(f.now + 365 * 86400_000).toISOString() }, { recurrence: 'daily' }, { reportTarget: { sessionId: 'worker', messageId: 'receipt' } },
    { ownerRequest: '21点提醒我提交报销'.repeat(80) }]) await assert.rejects(create(f, patch), denied);
  await create(f);
  f.advance(60_000);
  assert.equal((await create(f, {}, 'another')).reminder.id, (await create(f)).reminder.id);
  assert.equal((await f.api.snapshot()).reminders.length, 1);
});
test('rescheduling requires an explicit current request identifying the old content and new time', async t => {
  const f = await fixture(t);
  const { reminder } = await create(f);
  const update = { action: 'update', id: reminder.id, revision: reminder.revision,
    dueAt: new Date(new Date(2027, 0, 2, 21).getTime()).toISOString() };
  await assert.rejects(f.api.reminder('assistant', 'edit', { ...update, ownerRequest: f.input().ownerRequest }), denied);
  await assert.rejects(f.api.reminder('assistant', 'edit', update), denied);
  f.set({ content: '把提交报销的提醒改到明天21点' });
  const result = await f.api.reminder('assistant', 'edit', { ...update, ownerRequest: f.input().ownerRequest });
  assert.equal(result.reminder.dueAt, Date.parse(update.dueAt));
  await assert.rejects(f.api.reminder('assistant', 'edit-again', { ...update, revision: result.reminder.revision, text: '运动', ownerRequest: f.input().ownerRequest }), denied);
});
for (const boundary of ['session.assistant.is', 'session.get', 'session.wakeContext', 'session.listOwnerInputs', 'session.getMessage']) {
  for (const change of ['owner', 'host', 'identity', 'session', 'history', 'stop', 'turn']) {
    test(`reject ${change} changing during ${boundary}`, async t => {
      const f = await fixture(t); let fired = false;
      f.intercept(async method => {
        if (fired || method !== boundary) return; fired = true;
        if (change === 'owner') { f.set({ ownerSeq: 8, latestOwnerSeq: 8 }); f.api.ownerInputAdmitted('assistant'); }
        if (change === 'host') f.disconnect();
        if (change === 'identity') f.set({ identity: false });
        if (change === 'session') f.set({ exists: false });
        if (change === 'history') { f.set({ revision: 'changed' }); f.api.ownerInputAdmitted('assistant'); }
        if (change === 'stop') void f.api.stop();
        if (change === 'turn') f.set({ activeTurn: 'other-turn' });
      });
      await assert.rejects(create(f));
      assert.equal(fired, true, 'must reach the intended RPC boundary');
      assert.equal((await f.api.snapshot()).reminders.length, 0);
    });
  }
}
test('last provenance recheck rejects owner/history changes even without a local admission callback', async t => {
  const f = await fixture(t); let reads = 0;
  f.intercept(async method => { if (method === 'session.wakeContext' && ++reads === 2) f.set({ revision: 'new-history', latestOwnerSeq: 8 }); });
  await assert.rejects(create(f), denied); assert.equal(reads, 2);
  assert.equal((await f.api.snapshot()).reminders.length, 0);
});
test('native idle settings never invalidate an explicit in-flight ordinary reminder', async t => {
  const f = await fixture(t, { enabled: true, paused: false }); let changed;
  const revision = (await f.api.wakeRequest({ kind: 'wake.snapshot' })).state.revision;
  f.intercept(async method => {
    if (!changed && method === 'session.getMessage') changed = f.api.wakeRequest({ kind: 'wake.configure', expectedRevision: revision, paused: true }).catch(error => error);
  });
  assert.equal((await create(f)).reminder.text, '提交报销'); assert.ok(changed); const result = await changed; if (result instanceof Error) throw result;
  assert.equal((await f.api.wakeRequest({ kind: 'wake.snapshot' })).state.paused, true);
  f.intercept(async () => {}); assert.equal((await f.api.snapshot()).reminders.length, 1);
});
test('read/cancel and native manual reminders stay usable while paused; existing alarms still deliver', async t => {
  const f = await fixture(t, { enabled: true, paused: true });
  const { ownerRequest, ...manual } = f.input();
  const { reminder } = await f.api.reminderFromUi({ ...manual, requestId: 'manual' });
  f.set({ activeTurn: undefined });
  for (const action of ['clock', 'list', 'count', 'get']) await f.api.reminder('assistant', action, { action, ...(action === 'get' ? { id: reminder.id } : {}) });
  await f.api.reminder('assistant', 'cancel', { action: 'cancel', id: reminder.id, revision: reminder.revision });
  await f.api.reminderFromUi({ ...manual, requestId: 'existing', dueAt: new Date(f.now + 60_000).toISOString() });
  f.advance(120_000); await f.api.tick();
  assert.equal(f.delivered.length, 1);
});

// Pause real filesystem work at its external boundary; internal ledger wiring stays real.
function blockLedgerIo(t, path, stage) {
  let enter, release, fired = false;
  const entered = new Promise(resolve => { enter = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  t.after(() => { release(); t.mock.restoreAll(); syncBuiltinESMExports(); });
  const hold = async () => { if (fired) return; fired = true; enter(); await resume; };
  const after = original => async function (...args) {
    try { return await original.apply(this, args); } finally { await hold(); }
  };
  if (['writeFile', 'sync', 'close', 'open'].includes(stage)) {
    const open = fs.open;
    t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).startsWith(path + '.')) {
        if (stage === 'open') await hold();
        else t.mock.method(handle, stage, after(handle[stage]));
      }
      return handle;
    });
  } else {
    const original = fs[stage];
    t.mock.method(fs, stage, async (...args) => {
      const matches = stage === 'mkdir' ? String(args[0]) === join(path, '..') : stage === 'rename' ? args[1] === path : args[0] === path;
      if (!matches) return original(...args);
      // rename submission has already linearized: hold inside the OS boundary.
      if (stage === 'rename') { await hold(); return original(...args); }
      try { return await original(...args); } finally { await hold(); }
    });
  }
  syncBuiltinESMExports();
  return { entered, release };
}

for (const action of ['create', 'update']) {
  for (const stage of [...(action === 'create' ? ['readFile'] : []), 'mkdir', 'open', 'writeFile', 'sync', 'close']) {
    for (const change of ['owner', 'turn', 'host']) {
      test(`guarded ${action} rejects ${change} during ledger ${stage} without leaking a candidate`, { timeout: 5000 }, async t => {
        const f = await fixture(t), path = join(f.dir, 'assistant/reminders.json');
        let input = f.input();
        if (action === 'update') {
          const { reminder } = await create(f);
          f.set({ content: '把提交报销的提醒改到明天21点' });
          input = { action: 'update', id: reminder.id, revision: reminder.revision, ownerRequest: f.input().ownerRequest,
            dueAt: new Date(2027, 0, 2, 21).toISOString() };
        }
        const before = action === 'create' ? { reminders: [] } : await f.api.snapshot();
        const paused = blockLedgerIo(t, path, stage);
        const pending = assert.rejects(f.api.reminder('assistant', 'mutation', input), denied);
        await paused.entered;
        if (change === 'owner') f.api.ownerInputAdmitted('assistant');
        if (change === 'turn') f.set({ activeTurn: 'other' });
        if (change === 'host') f.disconnect();
        paused.release(); await pending;
        assert.deepEqual((await f.api.snapshot()).reminders, before.reminders);
        await f.api.reminderFromUi({ action: 'create', text: 'unrelated', dueAt: new Date(f.now + 7200_000).toISOString(), requestId: 'manual-after-rejection' });
        const disk = JSON.parse(await readFile(path, 'utf8')).reminders;
        assert.equal(disk.length, before.reminders.length + 1);
        if (action === 'update') assert.equal(disk.find(row => row.id === input.id).dueAt, before.reminders[0].dueAt);
        else assert.ok(!disk.some(row => row.text === input.text));
        assert.deepEqual((await readdir(join(f.dir, 'assistant'))).filter(name => name.endsWith('.tmp')), []);
      });
    }
  }
}

for (const action of ['create', 'update']) test(`direct ${action} guard runs after cold load`, async t => {
  const f = await fixture(t), path = join(f.dir, 'cold.json');
  const ports = { path, now: () => f.now, deliver: async () => {}, changed() {} };
  const ledger = new AssistantReminders(ports);
  const row = await ledger.create('assistant', 'old', { text: 'old', dueAt: new Date(f.now + 3600_000).toISOString() });
  const cold = new AssistantReminders(ports), paused = blockLedgerIo(t, path, 'readFile');
  let current = true;
  const guard = () => { if (!current) throw Error('Stale owner request'); };
  const operation = action === 'create' ? cold.create('assistant', 'new', { text: 'new', dueAt: new Date(f.now + 7200_000).toISOString() }, guard)
    : cold.change('assistant', row.id, row.revision, { action: 'update', text: 'changed' }, guard);
  const pending = assert.rejects(operation, denied);
  await paused.entered; current = false; paused.release(); await pending;
  assert.deepEqual(await cold.list('assistant'), [row]);
  await cold.create('assistant', 'later', { text: 'later', dueAt: new Date(f.now + 7200_000).toISOString() });
  assert.deepEqual((JSON.parse(await readFile(path, 'utf8')).reminders).map(r => r.text), ['old', 'later']);
});

for (const change of ['owner', 'turn', 'host']) test(`series-edit await rejects stale ${change} and retains the old schedule`, async t => {
  const f = await fixture(t); f.set({ content: '每天21点提醒我提交报销' });
  const { reminder } = await create(f, { recurrence: 'daily' });
  f.set({ content: '把提交报销的提醒改到每天22点' }); let fired = false;
  f.intercept(async method => {
    if (method !== 'assistant.reminderSeriesPolicies') return;
    fired = true;
    if (change === 'owner') f.api.ownerInputAdmitted('assistant');
    if (change === 'turn') f.set({ activeTurn: 'other' });
    if (change === 'host') f.disconnect();
  });
  await assert.rejects(f.api.reminder('assistant', 'edit-series', { action: 'update', id: reminder.id, revision: reminder.revision,
    dueAt: new Date(2027, 0, 1, 22).toISOString(), ownerRequest: f.input().ownerRequest }), /stale|Host changed/i);
  assert.equal(fired, true); f.intercept(async () => {});
  await f.api.reminderFromUi({ action: 'create', text: 'later', dueAt: new Date(f.now + 7200_000).toISOString(), requestId: 'later' });
  const rows = JSON.parse(await readFile(join(f.dir, 'assistant/reminders.json'), 'utf8')).reminders;
  assert.equal(rows.find(row => row.id === reminder.id).dueAt, reminder.dueAt);
  assert.equal(rows.find(row => row.id === reminder.id).revision, reminder.revision);
});

for (const change of ['owner', 'turn', 'host']) test(`rename submission linearizes before a later ${change} admission`, async t => {
  const f = await fixture(t), path = join(f.dir, 'assistant/reminders.json');
  const paused = blockLedgerIo(t, path, 'rename'), pending = create(f);
  await paused.entered;
  if (change === 'owner') f.api.ownerInputAdmitted('assistant');
  if (change === 'turn') f.set({ activeTurn: 'other' });
  if (change === 'host') f.disconnect();
  paused.release(); const result = await pending;
  assert.equal(result.reminder.text, '提交报销');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).reminders[0].id, result.reminder.id);
});

for (const action of ['create', 'update']) test(`failed ${action} rename cannot publish a candidate into a later save`, async t => {
  const f = await fixture(t), path = join(f.dir, 'assistant/reminders.json');
  let input = f.input();
  if (action === 'update') {
    const { reminder } = await create(f); f.set({ content: '把提交报销的提醒改到明天21点' });
    input = { action: 'update', id: reminder.id, revision: reminder.revision, dueAt: new Date(2027, 0, 2, 21).toISOString(), ownerRequest: f.input().ownerRequest };
  }
  const before = (await f.api.snapshot()).reminders, rename = fs.rename;
  let failed = false;
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(fs, 'rename', async (...args) => {
    if (!failed && args[1] === path) { failed = true; throw Error('simulated rename failure'); }
    return rename(...args);
  }); syncBuiltinESMExports();
  await assert.rejects(f.api.reminder('assistant', 'failed-save', input), /simulated rename failure/);
  assert.equal(failed, true); assert.deepEqual((await f.api.snapshot()).reminders, before);
  await f.api.reminderFromUi({ action: 'create', text: 'later', dueAt: new Date(f.now + 7200_000).toISOString(), requestId: 'after-failure' });
  const disk = JSON.parse(await readFile(path, 'utf8')).reminders;
  assert.equal(disk.length, before.length + 1);
  if (action === 'update') assert.deepEqual(disk.find(row => row.id === input.id), before[0]);
  else assert.ok(!disk.some(row => row.text === input.text));
  assert.deepEqual((await readdir(join(f.dir, 'assistant'))).filter(name => name.endsWith('.tmp')), []);
});

for (const boundary of ['assistant.reminderSeriesPolicies', 'assistant.setReminderSeriesPolicy']) {
  for (const change of ['owner', 'turn', 'host']) {
    test(`enabled series ${boundary} fences ${change} before revocation, never re-enables an already submitted revoke`, async t => {
      const f = await fixture(t); f.set({ content: '每天21点提醒我提交报销' });
      const { reminder } = await create(f, { recurrence: 'daily' });
      f.policies.push({ seriesId: reminder.id, enabled: true, revision: 4, fromDueAt: reminder.dueAt,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      const path = join(f.dir, 'assistant/reminders.json'), before = await readFile(path, 'utf8');
      f.set({ content: '把提交报销的提醒改到每天22点' }); let fired = false;
      f.intercept(async method => {
        if (fired || method !== boundary) return; fired = true;
        if (change === 'owner') f.api.ownerInputAdmitted('assistant');
        if (change === 'turn') f.set({ activeTurn: 'next-turn' });
        if (change === 'host') f.disconnect();
      });
      await assert.rejects(f.api.reminder('assistant', 'edit-enabled-series', { action: 'update', id: reminder.id,
        revision: reminder.revision, dueAt: new Date(2027, 0, 1, 22).toISOString(), ownerRequest: f.input().ownerRequest }), /stale|Host changed/i);
      assert.equal(fired, true);
      const submitted = boundary === 'assistant.setReminderSeriesPolicy';
      assert.equal(f.calls.filter(method => method === 'assistant.setReminderSeriesPolicy').length, submitted ? 1 : 0,
        'no revocation RPC may be submitted after the policy read became stale');
      assert.deepEqual(f.policyWrites.map(input => input.enabled), submitted ? [false] : []);
      assert.equal(f.policies[0].enabled, !submitted);
      assert.equal(await readFile(path, 'utf8'), before);
    });
  }
}
for (const native of [false, true]) test(`${native ? 'native' : 'current model'} series edit still revokes enabled consent before saving`, async t => {
  const f = await fixture(t); f.set({ content: '每天21点提醒我提交报销' });
  const { reminder } = await create(f, { recurrence: 'daily' });
  f.policies.push({ seriesId: reminder.id, enabled: true, revision: 4, fromDueAt: reminder.dueAt,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  f.set({ content: '把提交报销的提醒改到每天22点', ...(native ? { activeTurn: undefined } : {}) });
  const input = { action: 'update', id: reminder.id, revision: reminder.revision, dueAt: new Date(2027, 0, 1, 22).toISOString() };
  const result = native ? await f.api.reminderFromUi(input) : await f.api.reminder('assistant', 'edit-valid-series', { ...input, ownerRequest: f.input().ownerRequest });
  assert.equal(result.reminder.dueAt, Date.parse(input.dueAt));
  assert.deepEqual(f.policyWrites.map(input => input.enabled), [false]);
  assert.equal(f.policies[0].enabled, false);
});
