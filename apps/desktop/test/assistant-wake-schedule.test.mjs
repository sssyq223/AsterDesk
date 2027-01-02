import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const MIN = 60_000;
async function fixture(t, persisted) {
 const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'assistant-idle-'));
 t.after(() => rm(dir, { recursive: true, force: true }));
 await mkdir(join(dir, 'assistant'));
 const statePath = join(dir, 'assistant/controller.json');
 await writeFile(statePath, JSON.stringify({ version: 2, primarySessionId: 'owner', sessions: [{ sessionId: 'owner' }], registrations: [], reports: [], ...(persisted ? { wake: persisted } : {}) }));
 let time = new Date(2027, 0, 1, 12).getTime(), receivedAt = time, busy = false, ownerSeq = 1, highwater = 1, historyRevision = 'h1', calls = 0, next = { text: null };
 const messages = [{ id: 'u1', role: 'user', status: 'complete', content: 'I will tidy the desk.' }], delivered = [], errors = [], generated = [], hostCalls = [];
 const host = { async call(method, input) {
  hostCalls.push(method);
  if (method === 'session.wakeContext') return { ownerSeq, latestOwnerSeq: highwater, historyRevision, messages };
  if (method === 'session.listOwnerInputs') return { inputs: ownerSeq ? [{ seq: ownerSeq, messageId: messages.findLast(m => m.role === 'user')?.id, ownerOrigin: 'desktop-owner', createdAt: receivedAt }] : [] };
  if (method === 'session.appendWakeMessage') {
   if (input.expectedOwnerSeq !== highwater || input.expectedReceiptSeq !== ownerSeq || input.expectedHistoryRevision !== historyRevision || busy) return { delivered: false };
   if (!delivered.some(m => m.id === input.message.id)) delivered.push(input.message);
   return { delivered: true };
  }
  if (method === 'session.assistant.is') return { isAssistant: input.sessionId === 'owner' };
  if (method === 'session.get') return { session: { id: input.id } };
  if (method === 'assistant.reminderSeriesPolicies') return { policies: [] };
  if (method.startsWith('assistant.')) return {};
  throw Error(method);
 }};
 const deps = { dataDir: dir, host: () => host, available: () => true, now: () => time, isSessionBusy: () => busy, changed() {}, log(e) { errors.push(e); },
  async generateWake(input, signal) {
   calls++;
   const disk = JSON.parse(await readFile(statePath, 'utf8'));
   assert(disk.wake.reservedTaskId); assert(disk.wake.cycleChecks > 0);
   return typeof next === 'function' ? next(input, signal) : next;
  },
  wakeGenerated(sessionId, result) { generated.push({ sessionId, result }); },
  collaboration: { async drain() {}, async settle() {}, async createDesktopTaskGrant() { throw Error('No grant'); }, async dispatchTaskGrant() { throw Error('No dispatch'); }, async cancelDesktopTask() {} }
 };
 let controller = createAssistantController(deps);
 const snapshot = () => controller.wakeRequest({ kind: 'wake.snapshot' });
 const command = async input => controller.wakeRequest({ expectedRevision: (await snapshot()).state.revision, ...(input.kind === 'wake.runNow' ? { confirmed: true } : {}), ...input });
 return { dir, deps, messages, delivered, errors, generated, hostCalls, snapshot, command,
  get controller() { return controller; }, get calls() { return calls; }, get time() { return time; },
  advance(ms) { time += ms; }, busy(value) { busy = value; }, highwater(seq) { highwater = seq; }, history(value) { historyRevision = value; },
  owner(seq) { ownerSeq = highwater = seq; receivedAt = time; messages[0].id = `u${seq}`; }, noOwner() { ownerSeq = highwater = 0; },
  result(value) { next = value; }, restart() { controller = createAssistantController(deps); },
  enable: (extra = {}) => command({ kind: 'wake.configure', enabled: true, policy: 'idle-v1', ...extra }),
  async disk() { return JSON.parse(await readFile(statePath, 'utf8')); }
 };
}

test('idle chat is off by default, new consent required, legacy model proposals never become execute tasks', async t => {
 const f = await fixture(t); assert.equal((await f.snapshot()).state.enabled, false);
 await assert.rejects(f.command({ kind: 'wake.configure', enabled: true }), /consent|policy/i);
 for (const raw of [{ mode: 'wake', title: 'Old', startAt: '2027-01-02T09:00:00Z', prompt: 'Check' }, { mode: 'wake', wakeAction: 'cancel' }, { prompt: 'Old' }]) {
  await assert.rejects(f.controller.proposeTask('owner', 'legacy', raw), /retired|disabled|removed/i);
 }
 await f.enable(); await f.controller.tick(); f.advance(45 * MIN - 1); await f.controller.tick(); assert.equal(f.calls, 0);
 f.advance(1); await f.controller.tick(); assert.equal(f.calls, 1); assert.equal((await f.snapshot()).pending, null);
});

test('program schedules a second silence without model nextWake, then stops even across midnight', async t => {
 const f = await fixture(t); await f.enable(); f.advance(45 * MIN); await f.controller.tick();
 let s = await f.snapshot(); assert.equal(s.state.silentCount, 1); assert.equal(s.state.cycleChecks, 1); assert.equal(s.state.nextCheckAt, f.time + 120 * MIN);
 f.advance(120 * MIN); await f.controller.tick(); s = await f.snapshot();
 assert.equal(f.calls, 2); assert.equal(s.status, 'exhausted'); assert.equal(s.state.nextCheckAt, undefined);
 f.advance(24 * 60 * MIN); await f.controller.tick(); assert.equal(f.calls, 2);
});

test('one visible message waits for trusted user, synthetic messages and highwater do not reopen it', async t => {
 const f = await fixture(t); await f.enable(); f.result({ text: 'How did it go?' }); f.advance(45 * MIN); await f.controller.tick();
 assert.equal(f.delivered.length, 1); assert.equal((await f.snapshot()).status, 'waiting');
 f.highwater(2); f.messages.push({ id: 'synthetic', role: 'assistant', status: 'complete', content: 'Done' });
 f.advance(120 * MIN); await f.controller.tick(); assert.equal(f.calls, 1);
 f.owner(3); await f.controller.tick(); assert.equal((await f.snapshot()).state.waiting, false);
 f.advance(45 * MIN); await f.controller.tick(); assert.equal(f.calls, 2);
});

test('new user resets idle clock but never bypasses inter-check cooldown', async t => {
 const f = await fixture(t); await f.enable(); f.advance(45 * MIN); await f.controller.tick();
 f.advance(10 * MIN); f.owner(2); await f.controller.tick();
 f.advance(45 * MIN); await f.controller.tick(); assert.equal(f.calls, 1);
 f.advance(65 * MIN); await f.controller.tick(); assert.equal(f.calls, 2);
});

test('latest completion is read at dispatch, with no fabricated owner turn or exact-time appointment', async t => {
 const f = await fixture(t); await f.enable(); f.advance(20 * MIN); f.owner(2); f.messages[0].content = 'The desk is completely tidy.'; await f.controller.tick();
 f.result(input => { assert.equal(input.messages.at(-1).content, 'The desk is completely tidy.'); return { text: null }; });
 f.advance(45 * MIN); await f.controller.tick(); assert.equal(f.calls, 1); assert.equal(f.delivered.length, 0);
 assert.equal((await f.snapshot()).state.lastOutcome, 'silent');
});

test('busy and quiet hours skip without paid attempts; no user input means no checks', async t => {
 const f = await fixture(t); await f.enable(); f.busy(true); f.advance(45 * MIN); await f.controller.tick();
 assert.equal(f.calls, 0); assert.equal((await f.snapshot()).state.used, 0); assert.equal((await f.snapshot()).status, 'busy');
 f.busy(false); await f.controller.tick(); assert.equal(f.calls, 1);
 const g = await fixture(t); g.noOwner(); await g.enable(); g.advance(60 * MIN); await g.controller.tick(); assert.equal(g.calls, 0); assert.equal((await g.snapshot()).status, 'no_owner');
 const h = await fixture(t); h.advance(10 * 60 * MIN); await h.enable(); h.advance(45 * MIN); await h.controller.tick(); assert.equal(h.calls, 0); assert.equal((await h.snapshot()).status, 'quiet_hours');
});

test('pause and off survive user messages, resume/re-enable start a full fresh interval', async t => {
 const f = await fixture(t); await f.enable(); await f.command({ kind: 'wake.configure', paused: true });
 f.advance(60 * MIN); f.owner(2); await f.controller.tick(); assert.equal((await f.snapshot()).state.paused, true); assert.equal(f.calls, 0);
 await f.command({ kind: 'wake.configure', paused: false }); await f.controller.tick(); assert.equal(f.calls, 0);
 f.advance(45 * MIN); await f.controller.tick(); assert.equal(f.calls, 1);
 await f.command({ kind: 'wake.configure', enabled: false }); f.owner(3); f.advance(120 * MIN); await f.controller.tick(); assert.equal(f.calls, 1);
 await f.enable(); await f.controller.tick(); assert.equal(f.calls, 1);
});

test('restart and system resume do not replay overdue checks or revive exhausted cycles', async t => {
 const f = await fixture(t); await f.enable(); f.advance(60 * MIN); f.restart(); await f.controller.tick(); assert.equal(f.calls, 0);
 f.advance(45 * MIN); await f.controller.tick(); assert.equal(f.calls, 1);
 f.advance(120 * MIN); f.controller.wakeInterrupted(); await f.controller.tick(); assert.equal(f.calls, 1);
 f.advance(120 * MIN); await f.controller.tick(); assert.equal(f.calls, 2);
 f.restart(); await f.controller.tick(); f.advance(120 * MIN); await f.controller.tick(); assert.equal(f.calls, 2);
});

test('paid failures consume an opportunity and keep accounting, not silence or immediate retries', async t => {
 const f = await fixture(t); await f.enable(); f.result({ text: null, error: 'provider_failed', accounting: { modelRequests: 1, responses: 0, readToolCalls: 0, unreportedRequests: 1 } });
 f.advance(45 * MIN); await f.controller.tick(); await f.controller.tick();
 assert.equal(f.calls, 1); assert.equal((await f.snapshot()).state.used, 1); assert.equal((await f.snapshot()).state.cycleChecks, 1); assert.equal((await f.snapshot()).state.silentCount, 0);
 assert.equal((await f.snapshot()).state.lastOutcome, 'failed'); assert.equal(f.generated[0].result.error, 'provider_failed');
 f.restart(); await f.controller.tick(); assert.equal(f.calls, 1);
});

const safeFailure = { phase: 'tool_followup', request: 2, code: 'PROVIDER_RATE_LIMITED', status: 429, message: 'The provider rate-limited the request.' };
const invalidFailure = { phase: 'tool_followup', request: 2, code: 'INVALID_RESPONSE',
 message: 'The provider result was incomplete or violated the decision contract.', reason: 'response_truncated', stopReason: 'length', endTurn: false, textChars: 13 };

test('failed request details roundtrip through schedule, snapshot and restart without replay', async t => {
 const f = await fixture(t); await f.enable();
 f.result({ text: null, error: 'provider_failed', failure: { ...safeFailure, message: 'PRIVATE PROVIDER BODY WITH CREDENTIAL', providerBody: 'PRIVATE BODY', reasoning: 'PRIVATE REASONING' } });
 f.advance(45 * MIN); await f.controller.tick();
 const before = await f.snapshot();
 assert.deepEqual(before.state.lastFailure, safeFailure);
 assert.deepEqual((await f.disk()).wake.lastFailure, safeFailure);
 assert.equal(before.state.used, 1); assert.equal(before.state.cycleChecks, 1); assert.equal(before.state.silentCount, 0);
 assert.equal(f.delivered.length, 0);
 f.restart(); const refreshed = await f.snapshot();
 assert.deepEqual(refreshed.state.lastFailure, safeFailure); assert.equal(refreshed.state.lastOutcomeAt, before.state.lastOutcomeAt);
 await f.controller.tick(); assert.equal(f.calls, 1);
 f.result(async () => { assert.equal((await f.disk()).wake.lastFailure, undefined); return { text: null }; });
 await f.command({ kind: 'wake.runNow' });
 assert.equal((await f.snapshot()).state.lastOutcome, 'silent'); assert.equal((await f.snapshot()).state.lastFailure, undefined);
 assert.equal((await f.disk()).wake.lastFailure, undefined);
});

test('confirmed check retains safe validation reasons through persistence and restart, then clears on the next attempt', async t => {
 for (const failure of [invalidFailure, { ...invalidFailure, reason: 'decision_json_syntax', stopReason: 'stop', endTurn: true }]) {
  const f = await fixture(t); await f.enable();
  f.result({ text: null, error: 'invalid_response', accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 },
   failure: { ...failure, message: 'PRIVATE BODY', parserError: 'PRIVATE JSON SNIPPET', reasoning: 'PRIVATE REASONING' } });
  await f.command({ kind: 'wake.runNow' });
  assert.deepEqual((await f.snapshot()).state.lastFailure, failure);
  assert.deepEqual((await f.disk()).wake.lastFailure, failure);
  assert.doesNotMatch(JSON.stringify(await f.disk()), /PRIVATE/);
  assert.equal((await f.snapshot()).state.cycleChecks, 1); assert.equal((await f.snapshot()).state.silentCount, 0);
  assert.equal(f.calls, 1); assert.equal(f.delivered.length, 0);
  f.restart(); assert.deepEqual((await f.snapshot()).state.lastFailure, failure);
  await f.controller.tick(); assert.equal(f.calls, 1);
  f.result(async () => { assert.equal((await f.disk()).wake.lastFailure, undefined); return { text: null }; });
  await f.command({ kind: 'wake.runNow' });
  assert.equal((await f.snapshot()).state.lastOutcome, 'silent'); assert.equal((await f.disk()).wake.lastFailure, undefined);
 }
});

test('legacy failure and thrown exceptions never persist raw errors as diagnostic messages', async t => {
 for (const result of [{ text: null, error: 'PRIVATE PROVIDER BODY' }, () => { throw Error('PRIVATE EXCEPTION WITH CREDENTIAL'); }]) {
  const f = await fixture(t); await f.enable(); f.result(result); f.advance(45 * MIN); await f.controller.tick();
  assert.equal((await f.snapshot()).state.lastOutcome, 'failed');
  assert.equal((await f.snapshot()).state.lastFailure, undefined);
  assert.doesNotMatch(JSON.stringify(await f.disk()), /PRIVATE/);
  assert.doesNotMatch(f.errors.map(error => error instanceof Error ? error.message : JSON.stringify(error)).join('\n'), /PRIVATE/);
 }
});

test('failed details from an aborted generation do not replace interruption diagnostics', async t => {
 const f = await fixture(t); await f.enable(); f.advance(45 * MIN);
 let release, enter; const started = new Promise(r => { enter = r; });
 f.result(() => { enter(); return new Promise(r => { release = r; }); });
 const tick = f.controller.tick(); await started; f.controller.wakeInterrupted();
 release({ text: null, error: 'provider_failed', failure: safeFailure }); await tick;
 assert.equal((await f.snapshot()).state.lastOutcome, 'interrupted'); assert.equal((await f.snapshot()).state.lastFailure, undefined);
 assert.equal(f.generated.length, 1); assert.equal(f.calls, 1);
});

test('mismatched or missing persisted failure owner is hidden before observation', async t => {
 for (const lastFailure of [safeFailure, invalidFailure]) for (const ownerSessionId of ['other-session', undefined]) {
  const f = await fixture(t, { enabled: true, policy: 'idle-v1', paused: false, waiting: false, silentCount: 0, revision: 4, day: '2027-01-01', timeZone: 'UTC', used: 1, ownerSessionId, lastOutcome: 'failed', lastFailure });
  assert.equal((await f.snapshot()).state.lastFailure, undefined);
  assert.equal((await f.disk()).wake.lastFailure, undefined);
 }
});

test('failure diagnostic validation rejects malformed fields and strips unrecognized data', async t => {
 const { validateWakeState, defaultWakeState } = await import('../electron/main/services/assistant-wake-schedule.ts');
 const base = { ...defaultWakeState(Date.now()), ownerSessionId: 'owner', lastOutcome: 'failed' };
 for (const failure of [null, [], { ...safeFailure, phase: 'reasoning' }, { ...safeFailure, request: 0 }, { ...safeFailure, request: 4 }, { ...safeFailure, request: 1.5 }, { ...safeFailure, status: 399 }, { ...safeFailure, status: 600 }, { ...safeFailure, code: 'raw error' }, { ...safeFailure, code: 'UNKNOWN_CODE' }, { ...safeFailure, code: 'A'.repeat(65) }, { ...safeFailure, message: '' }, { ...safeFailure, message: 'x'.repeat(301) }, { ...safeFailure, message: 'unsafe\nmessage' }]) {
  assert.throws(() => validateWakeState({ ...base, lastFailure: failure }), /Invalid assistant wake state/);
 }
 for (const request of [1, 3]) validateWakeState({ ...base, lastFailure: { ...safeFailure, request, status: request === 1 ? 400 : 599, message: 'x'.repeat(300) } });
 const f = await fixture(t); await f.enable(); f.result({ text: null, error: 'failed', failure: { ...safeFailure, request: 4 } });
 f.advance(45 * MIN); await f.controller.tick();
 assert.equal((await f.snapshot()).state.lastOutcome, 'failed'); assert.equal((await f.snapshot()).state.lastFailure, undefined);
});

test('four automatic starts per day survive toggles and restart; new day does not itself reopen a cycle', async t => {
 const f = await fixture(t); await f.enable({ idleMinutes: 5, intervalMinutes: 5 });
 for (let i = 0; i < 4; i++) { if (i) { f.owner(i + 1); await f.controller.tick(); } f.advance(5 * MIN); await f.controller.tick(); }
 assert.equal(f.calls, 4); await f.command({ kind: 'wake.configure', enabled: false }); await f.enable(); f.restart(); await f.controller.tick();
 f.owner(5); f.advance(5 * MIN); await f.controller.tick(); f.advance(5 * MIN); await f.controller.tick(); assert.equal(f.calls, 4); assert.equal((await f.snapshot()).status, 'daily_limit');
});

test('manual paid check requires no appointment but cannot reset waiting/exhaustion or consent', async t => {
 const f = await fixture(t); await f.enable(); await f.command({ kind: 'wake.runNow' });
 assert.equal(f.calls, 1); assert.equal((await f.snapshot()).state.used, 0); assert.equal((await f.snapshot()).state.cycleChecks, 1);
 await f.command({ kind: 'wake.runNow' }); assert.equal(f.calls, 2);
 await assert.rejects(f.command({ kind: 'wake.runNow' }), /exhausted|waiting/i);
 const g = await fixture(t); await g.enable(); g.result({ text: 'Hello' }); await g.command({ kind: 'wake.runNow' });
 await assert.rejects(g.command({ kind: 'wake.runNow' }), /waiting/i);
});

test('native commands validate bounded integer settings, exact keys, revision and paid confirmation', async t => {
 const f = await fixture(t);
 for (const input of [{ kind: 'wake.configure', idleMinutes: 4 }, { kind: 'wake.configure', intervalMinutes: 1441 }, { kind: 'wake.configure', idleMinutes: 5.1 }, { kind: 'wake.configure', intervalMinutes: '5' }, { kind: 'wake.configure', policy: 'old', enabled: true }, { kind: 'wake.runNow', confirmed: false }]) await assert.rejects(f.command(input), /Invalid wake/);
 const before = await f.snapshot(); await f.enable(); await assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: before.state.revision, paused: true }), /REVISION_CONFLICT/);
 await f.command({ kind: 'wake.configure', idleMinutes: 5, intervalMinutes: 1440 }); assert.equal((await f.snapshot()).state.intervalMinutes, 1440);
});

test('pause, owner admission and stop abort in-flight synchronously, preserve accounting and suppress late text', async t => {
 for (const action of ['pause', 'owner', 'stop', 'resume']) {
  const f = await fixture(t); await f.enable(); f.advance(45 * MIN);
  let resolve, entered, signal; const started = new Promise(r => { entered = r; });
  f.result((_input, value) => { signal = value; entered(); return new Promise(r => { resolve = r; }); });
  const tick = f.controller.tick(); await started;
  let control;
  if (action === 'owner') { f.owner(2); f.controller.ownerInputAdmitted('owner'); }
  else if (action === 'resume') f.controller.wakeInterrupted();
  else if (action === 'stop') control = f.controller.stop();
  // command() first performs a queued snapshot; native admission must use the known durable revision instead.
  if (action === 'pause') { control = f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: (await f.disk()).wake.revision, paused: true }); }
  assert.equal(signal.aborted, true, action);
  resolve({ text: 'Late text', accounting: { modelRequests: 1 } }); await tick; if (control) await control;
  assert.equal(f.delivered.length, 0); assert.equal(f.generated.length, 1);
 }
});

test('history changes and global receipt changes fence both text and silence', async t => {
 for (const change of ['history', 'highwater']) {
  const f = await fixture(t); await f.enable(); f.advance(45 * MIN);
  f.result(() => { f[change](change === 'history' ? 'h2' : 2); return { text: 'Stale' }; });
  await f.controller.tick(); assert.equal(f.delivered.length, 0); assert.equal((await f.snapshot()).state.silentCount, 0);
 }
});

test('advisory turn snapshot is fresh and never queues behind generation or creates an appointment', async t => {
 const f = await fixture(t); await f.enable(); f.advance(45 * MIN);
 let release, entered; const started = new Promise(r => { entered = r; });
 f.result(() => { entered(); return new Promise(r => { release = r; }); });
 const tick = f.controller.tick(); await started;
 const context = await f.controller.wakeDecisionContext('owner'); assert.equal(context.pending, null); assert.equal(context.remainingAutomaticRuns, 3);
 release({ text: null }); await tick; assert.equal(await f.controller.wakeDecisionContext('other'), undefined);
});

test('failed budget persistence cannot spend or leave a model request in flight', async t => {
 const f = await fixture(t); await f.enable(); f.advance(45 * MIN);
 const path = join(f.dir, 'assistant/controller.json'), backup = `${path}.saved`;
 await rename(path, backup); await mkdir(path);
 try { await f.controller.tick().catch(() => {}); } finally { await rm(path, { recursive: true }); await rename(backup, path); }
 assert.equal(f.calls, 0);
});

test('legacy scheduled wakes are cancelled once, old paid opt-in never enables idle chat', async t => {
 const f = await fixture(t, { enabled: true, paused: false, waiting: false, silentCount: 0, revision: 4, day: '2027-01-01', timeZone: 'UTC', used: 2 });
 const { AssistantTasks, FileTaskStore } = await import('../electron/main/services/assistant-tasks.ts');
 const store = new FileTaskStore(join(f.dir, 'assistant/tasks.json'));
 const tasks = new AssistantTasks(store, { now: () => f.time });
 await tasks.createWake({ id: 'wake-legacy', sourceSessionId: 'owner', title: 'Old', prompt: 'Old context', startAt: f.time });
 await f.controller.tick(); const s = await f.snapshot(); assert.equal(s.state.enabled, false); assert.equal(s.state.used, 2); assert.equal(f.calls, 0);
 assert.equal((await f.controller.snapshot()).tasks[0].state, 'cancelled'); f.restart(); await f.controller.tick(); assert.equal(f.calls, 0);
});

test('retirement also cancels appointments belonging to assistants no longer registered', async t => {
 const f = await fixture(t);
 const { AssistantTasks, FileTaskStore } = await import('../electron/main/services/assistant-tasks.ts');
 const tasks = new AssistantTasks(new FileTaskStore(join(f.dir, 'assistant/tasks.json')), { now: () => f.time });
 await tasks.createWake({ id: 'wake-retired-owner', sourceSessionId: 'retired-owner', title: 'Old', prompt: 'Old context', startAt: f.time });
 await f.controller.tick();
 assert.equal((await tasks.list('retired-owner'))[0].state, 'scheduled'); // This independent instance intentionally retains its old snapshot.
 const fresh = new AssistantTasks(new FileTaskStore(join(f.dir, 'assistant/tasks.json')), { now: () => f.time });
 assert.equal((await fresh.list('retired-owner'))[0].state, 'cancelled');
});

test('semantically invalid and stale controls cannot abort an authorized in-flight check', async t => {
 const f = await fixture(t); await f.enable(); f.advance(45 * MIN);
 let release, entered, signal; const started = new Promise(r => { entered = r; });
 f.result((_input, value) => { signal = value; entered(); return new Promise(r => { release = r; }); });
 const tick = f.controller.tick(); await started;
 try {
  const revision = (await f.disk()).wake.revision;
  await assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: revision - 1, paused: true }), /REVISION_CONFLICT/);
  await assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: revision, idleMinutes: 0 }), /Invalid/);
  assert.equal(signal.aborted, false);
 } finally { release({ text: null }); await tick; }
 assert.equal((await f.snapshot()).state.silentCount, 1);
});

test('confirmed idle check publishes into the live renderer transcript before reporting waiting', async t => {
 const { createReminderDeliveryHandler, mergeReminderDelivery } = await import('../src/lib/assistant-reminder-delivery.ts');
 const f = await fixture(t);
 let state = { activeSessionId: 'owner', messages: [], retainedTranscripts: { owner: [] }, draft: 'Keep this draft' };
 const receive = createReminderDeliveryHandler({ publish: delivery => { state = mergeReminderDelivery(state, delivery); }, notify: () => assert.fail('idle checks must not alert') });
 f.deps.wakeDelivered = (sessionId, message) => receive({ sessionId, message, recovered: true });
 f.restart();
 await f.enable();
 f.result({ text: 'How is the desk now?' });
 await f.command({ kind: 'wake.runNow' });
 assert.equal(f.calls, 1);
 assert.equal(f.delivered.length, 1);
 assert.deepEqual(state.messages, f.delivered);
 assert.deepEqual(state.retainedTranscripts.owner, f.delivered);
 assert.equal(state.draft, 'Keep this draft');
 const snapshot = await f.snapshot();
 assert.equal(snapshot.status, 'waiting');
 assert.equal(snapshot.state.lastOutcome, 'sent');
 await assert.rejects(f.command({ kind: 'wake.runNow' }), /waiting/);
 assert.equal(f.calls, 1);
 assert.deepEqual(state.messages, f.delivered);
 assert.deepEqual(f.errors, []);
});

test('captures bounded post-admission state for automatic and manual starts without changing ordinary-turn projection', async t => {
 const f = await fixture(t); await f.enable();
 const seen = [];
 f.result(async input => {
  seen.push(structuredClone(input.dispatchContext));
  assert.equal(input.dispatchContext.state.observedAt, new Date(input.now).toISOString());
  const ordinary = await f.controller.wakeDecisionContext('owner');
  assert.deepEqual(input.dispatchContext.state, ordinary);
  return { text: null };
 });
 f.advance(45 * MIN); await f.controller.tick();
 await f.command({ kind: 'wake.runNow' });
 assert.deepEqual(seen.map(value => value.trigger), ['automatic', 'manual']);
 assert.ok(seen.every(value => value.state.enabled && !value.state.paused && !value.state.waiting && value.state.pending === null));
 assert.deepEqual(seen.map(value => value.state.remainingAutomaticRuns), [3, 3]);
 assert.equal(seen[0].state.silentCount, 0); assert.equal(seen[1].state.silentCount, 1);
 assert.equal((await f.snapshot()).state.cycleChecks, 2);
});
