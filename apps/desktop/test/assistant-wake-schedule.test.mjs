import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { parseWakeStart, wakeEligibility } = await import('../electron/main/services/assistant-wake-schedule.ts');
async function fixture(t) {
 const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'assistant-wake-'));
 t.after(() => rm(dir, { recursive: true, force: true }));
 await mkdir(join(dir, 'assistant'));
 await writeFile(join(dir, 'assistant/controller.json'), JSON.stringify({ version: 2, primarySessionId: 'owner', sessions: [{ sessionId: 'owner' }], registrations: [], reports: [] }));
 let time = new Date(2027, 0, 1, 12).getTime(), busy = false, ownerSeq = 1, latestOwnerSeq = 1, historyRevision = 'history-1', calls = 0, next = { text: null, nextWake: null };
 const messages = [{ id: 'user-1', role: 'user', status: 'complete', content: 'Talk later' }, { id: 'partial', role: 'assistant', status: 'streaming', content: 'unfinished' }], delivered = [], errors = [], hostCalls = [], generated = [];
 const host = { async call(method, input) {
  hostCalls.push(method);
  if (method === 'session.wakeContext') return { ownerSeq, latestOwnerSeq, historyRevision, messages };
  if (method === 'session.appendWakeMessage') { if (input.expectedOwnerSeq !== latestOwnerSeq || input.expectedReceiptSeq !== ownerSeq || input.expectedHistoryRevision !== historyRevision || busy) return { delivered: false }; if (!delivered.some(m => m.id === input.message.id)) delivered.push(input.message); return { delivered: true, message: input.message }; }
  if (method === 'session.assistant.is') return { isAssistant: input.sessionId === 'owner' };
  if (method === 'session.get') return { session: { id: input.id } };
  if (method === 'assistant.reminderSeriesPolicies') return { policies: [] };
  if (method.startsWith('assistant.')) return {};
  throw Error(method);
 }};
 const deps = { dataDir: dir, host: () => host, available: () => true, now: () => time, isSessionBusy: () => busy, changed() {}, log(error) { errors.push(error); },
  async generateWake(input, signal) { calls++; assert.equal(input.messages.length, 1); const disk = JSON.parse(await readFile(join(dir, 'assistant/tasks.json'), 'utf8')); const running = disk.tasks.find(t => t.kind === 'wake' && t.state === 'running'); assert(running); const persisted = JSON.parse(await readFile(join(dir, 'assistant/controller.json'), 'utf8')); assert.equal(persisted.wake.reservedTaskId, running.id); return typeof next === 'function' ? next(input, signal) : next; },
  wakeGenerated(sessionId, result) { generated.push({ sessionId, result }); },
  collaboration: { async drain() {}, async settle() {}, async createDesktopTaskGrant() { throw Error('Wake must not grant'); }, async dispatchTaskGrant() { throw Error('Wake must not dispatch'); }, async cancelDesktopTask() {} }
 };
 let controller = createAssistantController(deps);
 const revision = async () => JSON.parse(await readFile(join(dir, 'assistant/controller.json'), 'utf8')).wake?.revision ?? 0;
 const command = async input => controller.wakeRequest({ expectedRevision: await revision(), ...(input.kind === 'wake.runNow' ? { confirmed: true } : {}), ...input });
 const snapshot = () => controller.wakeRequest({ kind: 'wake.snapshot' });
 return { dir, deps, messages, delivered, errors, hostCalls, generated, snapshot, revision, command, get controller() { return controller; }, get time() { return time; }, get calls() { return calls; }, advance(ms) { time += ms; }, busy(value) { busy = value; }, owner(seq) { ownerSeq = latestOwnerSeq = seq; }, highwater(seq) { latestOwnerSeq = seq; }, result(value) { next = value; }, restart() { controller = createAssistantController(deps); },
  history(value) { historyRevision = value; },
  enable: () => command({ kind: 'wake.configure', enabled: true }),
  schedule: (key = 'call', extra = {}) => controller.proposeTask('owner', key, { mode: 'wake', title: 'Later', prompt: 'Check relevance', startAt: new Date(time + 1800000).toISOString(), ...extra }) };
}
test('wake is off by default; source-bound proposal replaces only one pending wake', async t => {
 const f = await fixture(t);
 assert.equal((await f.snapshot()).state.enabled, false);
 await assert.rejects(f.schedule(), /disabled/);
 await f.enable();
 await assert.rejects(f.schedule('cross', { sessionId: 'other' }), /bound to origin/);
 await assert.rejects(f.schedule('soon', { startAt: new Date(f.time + 1799999).toISOString() }), /30 minutes/);
 await f.schedule('one'); await f.schedule('two');
 const snap = await f.snapshot(); assert.equal(snap.pending.mode, 'wake');
 assert.equal((await f.controller.snapshot()).tasks.filter(t => t.mode === 'wake' && t.state === 'scheduled').length, 1);
 await f.controller.proposeTask('owner', 'cancel', { mode: 'wake', wakeAction: 'cancel' });
 assert.equal((await f.snapshot()).pending, null);
});
test('schedule -> tick -> first silence successor -> second silence stops; no worker dispatch', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 f.result({ text: null, nextWake: { startAt: new Date(f.time + 1800000).toISOString(), prompt: 'Still relevant?' } });
 await f.controller.tick();
 assert.equal(f.calls, 1); assert.equal((await f.snapshot()).state.silentCount, 1); assert((await f.snapshot()).pending);
 f.advance(1800000); await f.controller.tick();
 assert.equal(f.calls, 2); assert.equal((await f.snapshot()).state.silentCount, 2); assert.equal((await f.snapshot()).pending, null);
 assert.equal((await f.snapshot()).state.used, 2); assert.equal(f.delivered.length, 0);
 await f.controller.tick(); assert.equal(f.calls, 2);
});
test('visible wake waits for trusted owner input; synthetic transcript changes do not reset', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.result({ text: 'How did it go?', nextWake: { startAt: new Date(f.time + 3600000).toISOString(), prompt: 'Ignore successor' } });
 f.advance(1800000); await f.controller.tick();
 assert.equal(f.delivered.length, 1); assert.equal((await f.snapshot()).state.waiting, true); assert.equal((await f.snapshot()).pending, null);
 await assert.rejects(f.schedule('blocked'), /waiting/);
 f.highwater(2); await f.controller.tick(); assert.equal((await f.snapshot()).state.waiting, true);
 f.owner(3); await f.controller.tick(); assert.equal((await f.snapshot()).state.waiting, false);
 await f.schedule('fresh');
});
test('busy defers and more than two hours late expires without paid execution', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000); f.busy(true);
 await f.controller.tick(); assert.equal(f.calls, 0); assert((await f.snapshot()).pending);
 f.advance(7200001); f.busy(false); await f.controller.tick(); assert.equal(f.calls, 0); assert.equal((await f.snapshot()).pending, null);
});
test('off cancels, owner input never resumes, and resume does not resurrect', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule();
 await f.command({ kind: 'wake.configure', paused: true });
 f.owner(2); await f.controller.tick(); assert.equal((await f.snapshot()).state.paused, true); assert.equal((await f.snapshot()).pending, null);
 await f.command({ kind: 'wake.configure', paused: false }); assert.equal((await f.snapshot()).pending, null);
 await f.schedule('new'); await f.command({ kind: 'wake.configure', enabled: false });
 assert.equal((await f.snapshot()).pending, null); f.owner(3); await f.controller.tick(); assert.equal((await f.snapshot()).state.enabled, false);
});
test('pause request fences in-flight generation before waiting on controller queue', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 let resolve, entered; const started = new Promise(r => { entered = r; });
 f.result(() => { entered(); return new Promise(r => { resolve = r; }); });
 const tick = f.controller.tick(); await started;
 const pause = f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: await f.revision(), paused: true });
 resolve({ text: 'Stale reply', nextWake: null }); await tick; await pause;
 assert.equal(f.delivered.length, 0); assert.equal((await f.snapshot()).state.paused, true);
});
test('new owner input and deleted-input highwater fence stale generation', async t => {
 for (const change of ['owner', 'highwater']) {
  const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
  f.result(() => { f[change](2); return { text: 'Stale', nextWake: null }; });
  await f.controller.tick(); assert.equal(f.delivered.length, 0); assert.equal(f.calls, 1);
 }
});
test('paid errors count once and never retry, including across restart', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 f.result(() => { throw Error('provider failure'); });
 await f.controller.tick(); await f.controller.tick(); f.restart(); await f.controller.tick();
 assert.equal(f.calls, 1); assert.equal((await f.snapshot()).state.used, 1);
 assert.equal((await f.controller.snapshot()).tasks[0].lastError, 'failed');
});
test('crash-recovered running wake fails terminal without replay', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule();
 const path = join(f.dir, 'assistant/tasks.json'); const ledger = JSON.parse(await readFile(path, 'utf8')); ledger.tasks[0].state = 'running'; await writeFile(path, JSON.stringify(ledger));
 f.restart(); await f.controller.tick(); assert.equal(f.calls, 0); assert.equal((await f.snapshot()).pending, null); assert.equal((await f.controller.snapshot()).tasks[0].lastError, 'failed');
 assert.equal((await f.snapshot()).state.used, 1); f.restart(); await f.controller.tick(); assert.equal((await f.snapshot()).state.used, 1);
});
test('manual UI run bypasses time and daily budget but never pause/consent', async t => {
 const f = await fixture(t); await f.enable();
 for (let i = 0; i < 4; i++) { await f.schedule(`auto-${i}`); f.advance(1800000); f.result({ text: 'Hello', nextWake: null }); await f.controller.tick(); f.owner(i + 2); await f.controller.tick(); }
 assert.equal((await f.snapshot()).state.used, 4);
 await f.schedule('manual'); await f.controller.tick(); assert.equal(f.calls, 4);
 await f.command({ kind: 'wake.runNow' }); assert.equal(f.calls, 5); assert.equal((await f.snapshot()).state.used, 4);
});
test('wake time validation rejects timezone-less and impossible calendar dates', () => {
 const now = Date.UTC(2027, 1, 28, 0);
 assert.throws(() => parseWakeStart('2027-02-28T12:00:00', now), /offset/);
 assert.throws(() => parseWakeStart('2027-02-30T12:00:00Z', now), /calendar/);
 assert.equal(parseWakeStart('2027-02-28T00:30:00Z', now), now + 1800000);
});
test('daily automatic budget survives disable, re-enable and restart', async t => {
 const f = await fixture(t); await f.enable();
 for (let i = 0; i < 4; i++) { await f.schedule(`budget-${i}`); f.advance(1800000); f.result({ text: 'Hi', nextWake: null }); await f.controller.tick(); f.owner(i + 2); await f.controller.tick(); }
 await f.command({ kind: 'wake.configure', enabled: false }); await f.enable(); f.restart();
 await f.schedule('fifth'); f.advance(1800000); await f.controller.tick();
 assert.equal(f.calls, 4); assert.equal((await f.snapshot()).state.used, 4); assert((await f.snapshot()).pending);
});
test('native cancel fences the running wake before the serialized control executes', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); const id = (await f.snapshot()).pending.id; f.advance(1800000);
 let resolve, entered; const started = new Promise(r => { entered = r; });
 f.result(() => { entered(); return new Promise(r => { resolve = r; }); });
 const tick = f.controller.tick(); await started;
 const cancel = f.controller.control({ id, action: 'cancel' });
 resolve({ text: 'Obsolete', nextWake: null }); await tick; await cancel;
 assert.equal(f.delivered.length, 0); assert.equal((await f.snapshot()).pending, null);
});
test('quiet hours defer automatic wake while explicit UI run may run it', async t => {
 const f = await fixture(t); await f.enable();
 // Controlled local clock starts at noon; move to 22:00 and schedule 22:30.
 f.advance(10 * 3600000); await f.schedule(); f.advance(1800000); f.result({ text: 'Explicit manual wake', nextWake: null });
 await f.controller.tick(); assert.equal(f.calls, 0);
 await f.command({ kind: 'wake.runNow' }); assert.equal(f.calls, 1);
});
test('malformed persisted wake kind cannot enter the executable dispatch lane', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule();
 const path = join(f.dir, 'assistant/tasks.json'); const ledger = JSON.parse(await readFile(path, 'utf8')); delete ledger.tasks[0].kind; await writeFile(path, JSON.stringify(ledger));
 f.restart(); await assert.rejects(f.controller.tick(), /kind is required/); assert.equal(f.calls, 0);
});
test('pure eligibility preserves consent and waiting while enforcing time/day boundaries', () => {
 const now = Date.UTC(2027, 0, 1, 12), due = now - 60000;
 const state = { enabled: true, paused: false, waiting: false, silentCount: 0, revision: 0, day: '2027-01-01', timeZone: 'UTC', used: 0 };
 assert.equal(wakeEligibility(state, due, now), 'run');
 assert.equal(wakeEligibility(state, now + 1, now), 'defer');
 assert.equal(wakeEligibility(state, now - 7200001, now), 'expired');
 assert.equal(wakeEligibility(state, now - 7200000, now), 'run');
 assert.equal(wakeEligibility({ ...state, used: 4 }, due, now), 'defer');
 assert.equal(wakeEligibility({ ...state, day: '2026-12-31', used: 4 }, due, now), 'run');
 for (const patch of [{ enabled: false }, { paused: true }, { waiting: true }, { silentCount: 2 }]) {
  assert.equal(wakeEligibility({ ...state, ...patch }, due, now, true), 'defer');
 }
 assert.equal(wakeEligibility({ ...state, used: 4 }, now + 3600000, now, true), 'run');
});
test('native pause, cancel and stop abort the provider signal synchronously and reject late output', async t => {
 for (const action of ['pause', 'cancel', 'stop']) {
  const f = await fixture(t); await f.enable(); await f.schedule(); const id = (await f.snapshot()).pending.id; f.advance(1800000);
  let resolve, entered, signal; const started = new Promise(r => { entered = r; });
  f.result((_input, value) => { signal = value; entered(); return new Promise(r => { resolve = r; }); });
  const tick = f.controller.tick(); await started;
  const control = action === 'pause' ? f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: await f.revision(), paused: true }) : action === 'cancel' ? f.controller.control({ id, action: 'cancel' }) : f.controller.stop();
  const synchronouslyAborted = signal?.aborted;
  resolve({ text: 'Too late', nextWake: null }); await tick; await control;
  assert.equal(synchronouslyAborted, true, action); assert.equal(f.delivered.length, 0);
 }
});
test('returned generation errors preserve accounting, fail terminal and never become silence or successors', async t => {
 for (const text of [null, 'Invalid partial reply']) {
  const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
  const result = { text, nextWake: { startAt: new Date(f.time + 1800000).toISOString(), prompt: 'Must not run' }, error: 'provider_failed', usage: { totalTokens: 12 }, accounting: { modelRequests: 1, responses: 0, readToolCalls: 0, unreportedRequests: 1 } };
  f.result(result); await f.controller.tick(); f.restart(); await f.controller.tick();
  assert.equal(f.calls, 1); assert.equal(f.delivered.length, 0); assert.equal((await f.snapshot()).pending, null);
  assert.equal((await f.snapshot()).state.silentCount, 0); assert.equal((await f.snapshot()).state.used, 1);
  assert.equal((await f.controller.snapshot()).tasks[0].lastError, 'failed');
  assert(f.errors.some(error => String(error).includes('provider_failed'))); assert.deepEqual(f.generated, [{ sessionId: 'owner', result }]);
 }
});
test('a failed running-ledger write retains a durable budget reservation and restart never dispatches it', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); const id = (await f.snapshot()).pending.id; f.advance(1800000);
 const path = join(f.dir, 'assistant/tasks.json'), backup = `${path}.saved`;
 await rename(path, backup); await mkdir(path);
 try { await assert.rejects(f.controller.tick()); }
 finally { await rm(path, { recursive: true }); await rename(backup, path); }
 const persisted = JSON.parse(await readFile(join(f.dir, 'assistant/controller.json'), 'utf8'));
 assert.equal(persisted.wake.used, 1); assert.equal(persisted.wake.reservedTaskId, id); assert.equal(f.calls, 0);
 f.restart(); await f.controller.tick(); await f.controller.tick();
 assert.equal((await f.snapshot()).state.used, 1); assert.equal((await f.snapshot()).pending, null); assert.equal(f.calls, 0);
 assert.equal((await f.controller.snapshot()).tasks[0].lastError, 'failed');
});
test('failed budget persistence cannot record a running intent or dispatch a provider', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 const path = join(f.dir, 'assistant/controller.json'), backup = `${path}.saved`;
 await rename(path, backup); await mkdir(path);
 try { await f.controller.tick(); }
 finally { await rm(path, { recursive: true }); await rename(backup, path); }
 const ledger = JSON.parse(await readFile(join(f.dir, 'assistant/tasks.json'), 'utf8'));
 assert.notEqual(ledger.tasks[0].state, 'running'); assert.equal(f.calls, 0);
});
test('cooperative provider cancellation preserves aborted accounting and fails without silence or retry', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 let entered; const started = new Promise(r => { entered = r; });
 f.result((_input, signal) => new Promise(resolve => {
  signal.addEventListener('abort', () => resolve({ text: null, nextWake: null, error: 'aborted', accounting: { modelRequests: 1, responses: 0, readToolCalls: 0, unreportedRequests: 1 } }), { once: true });
  entered();
 }));
 const tick = f.controller.tick(); await started; const pause = f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: await f.revision(), paused: true }); await tick; await pause;
 assert.equal(f.generated[0].result.error, 'aborted'); assert.equal(f.generated[0].result.accounting.unreportedRequests, 1);
 assert.equal((await f.snapshot()).state.silentCount, 0); assert.equal((await f.snapshot()).state.used, 1);
 assert.equal((await f.controller.snapshot()).tasks[0].lastError, 'failed'); assert.equal(f.delivered.length, 0);
 f.restart(); await f.controller.tick(); assert.equal(f.calls, 1);
});
test('recovery of a reserved running wake does not double-charge its daily start', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); const id = (await f.snapshot()).pending.id;
 const controllerPath = join(f.dir, 'assistant/controller.json'), tasksPath = join(f.dir, 'assistant/tasks.json');
 const state = JSON.parse(await readFile(controllerPath, 'utf8')); state.wake.used = 1; state.wake.reservedTaskId = id; await writeFile(controllerPath, JSON.stringify(state));
 const ledger = JSON.parse(await readFile(tasksPath, 'utf8')); ledger.tasks[0].state = 'running'; await writeFile(tasksPath, JSON.stringify(ledger));
 f.restart(); await f.controller.tick(); f.restart(); await f.controller.tick();
 assert.equal((await f.snapshot()).state.used, 1); assert.equal((await f.snapshot()).pending, null); assert.equal(f.calls, 0);
});
test('fresh automatic starts reset the persisted budget when the local day changes', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000); f.result({ text: 'Hi', nextWake: null }); await f.controller.tick();
 f.owner(2); await f.controller.tick(); f.advance(86400000); await f.schedule('tomorrow'); f.advance(1800000); await f.controller.tick();
 assert.equal(f.calls, 2); assert.equal((await f.snapshot()).state.used, 1);
});
test('native wake commands enforce exact fields, revision CAS and explicit run confirmation', async t => {
 const f = await fixture(t); const before = await f.snapshot();
 const bad = [null, [], { kind: 'wake.snapshot', enabled: true }, { kind: 'wake.configure', enabled: true },
  ...[-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0'].map(expectedRevision => ({ kind: 'wake.configure', expectedRevision, enabled: true })),
  { kind: 'wake.configure', expectedRevision: 0, enabled: undefined }, { kind: 'wake.configure', expectedRevision: 0, enabled: 'yes' },
  { kind: 'wake.configure', expectedRevision: 0, enabled: true, confirmed: true }, { kind: 'wake.configure', expectedRevision: 0 },
  { kind: 'wake.runNow', expectedRevision: 0 }, { kind: 'wake.runNow', expectedRevision: 0, confirmed: false },
  { kind: 'wake.runNow', expectedRevision: 0, confirmed: true, enabled: true }];
 for (const input of bad) await assert.rejects(f.controller.wakeRequest(input), /Invalid wake/);
 assert.deepEqual(await f.snapshot(), before);
 const first = f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: 0, enabled: true });
 const stale = assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: 0, paused: true }), /REVISION_CONFLICT/);
 await first; await stale; assert.equal((await f.snapshot()).state.enabled, true); assert.equal((await f.snapshot()).state.paused, false);
 await assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: 0, enabled: false }), /REVISION_CONFLICT/);
 await f.schedule(); const id = (await f.snapshot()).pending.id;
 await assert.rejects(f.controller.control({ id, action: 'run_now' }), /confirmed native/); assert.equal(f.calls, 0);
 await f.command({ kind: 'wake.runNow' }); assert.equal(f.calls, 1);
 await f.command({ kind: 'wake.configure', paused: true }); await assert.rejects(f.command({ kind: 'wake.runNow' }), /paused/);
 await f.command({ kind: 'wake.configure', enabled: false }); await assert.rejects(f.command({ kind: 'wake.runNow' }), /disabled/);
});
test('snapshots, stale commands and malformed model payloads cannot invalidate in-flight generation', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 let resolve, entered, signal; const started = new Promise(r => { entered = r; });
 f.result((_input, value) => { signal = value; entered(); return new Promise(r => { resolve = r; }); });
 const tick = f.controller.tick(); await started; const expectedRevision = await f.revision();
 const read = f.controller.wakeRequest({ kind: 'wake.snapshot' });
 await assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision, paused: 'yes' }), /Invalid wake/);
 await assert.rejects(f.controller.wakeRequest({ kind: 'wake.configure', expectedRevision: expectedRevision - 1, paused: true }), /REVISION_CONFLICT/);
 const malformed = assert.rejects(f.controller.proposeTask('owner', 'bad-stop', { mode: 'wake', wakeAction: 'cancel', sessionId: 'other' }), /bound to origin/);
 assert.equal(signal.aborted, false); resolve({ text: 'Current reply', nextWake: null }); await tick; await read; await malformed;
 assert.equal(f.delivered.length, 1); assert.equal(signal.aborted, false);
});
test('source-bound model cancel and pause abort synchronously before the queued proposal executes', async t => {
 for (const wakeAction of ['cancel', 'pause']) {
  const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
  let resolve, entered, signal; const started = new Promise(r => { entered = r; });
  f.result((_input, value) => { signal = value; entered(); return new Promise(r => { resolve = r; }); });
  const tick = f.controller.tick(); await started;
  const stop = f.controller.proposeTask('owner', `stop-${wakeAction}`, { mode: 'wake', wakeAction });
  assert.equal(signal.aborted, true); resolve({ text: 'Obsolete', nextWake: null }); await tick; await stop;
  assert.equal(f.delivered.length, 0); assert.equal((await f.snapshot()).pending, null);
  assert.equal((await f.snapshot()).state.paused, wakeAction === 'pause');
 }
});
test('wake prompt limit is 4000 at schema, scheduling, successor and persisted-ledger boundaries', async t => {
 const { assistantTools } = await import('../electron/main/runtime/assistant-tools.ts');
 assert.equal(assistantTools.find(tool => tool.name === 'AssistantProposeTask').parameters.properties.prompt.maxLength, 4000);
 const f = await fixture(t); await f.enable(); await assert.rejects(f.schedule('too-long', { prompt: 'x'.repeat(4001) }), /Invalid wake text/);
 await f.schedule('limit', { prompt: 'x'.repeat(4000) }); f.advance(1800000);
 f.result({ text: null, nextWake: { startAt: new Date(f.time + 1800000).toISOString(), prompt: 'x'.repeat(4001) } });
 await f.controller.tick(); assert.equal((await f.snapshot()).pending, null); assert.equal((await f.snapshot()).state.silentCount, 0);
 assert.equal((await f.controller.snapshot()).tasks[0].lastError, 'failed');
 const path = join(f.dir, 'assistant/tasks.json'); const ledger = JSON.parse(await readFile(path, 'utf8')); ledger.tasks[0].wakePrompt = 'x'.repeat(4001); await writeFile(path, JSON.stringify(ledger));
 f.restart(); await assert.rejects(f.controller.tick(), /Invalid wake task/);
});
test('dispatch-time wakeReadData is bounded, owner-scoped and never queues behind the running tick', { timeout: 5000 }, async t => {
 const f = await fixture(t); await f.enable();
 for (let i = 0; i < 13; i++) {
  await f.schedule(`read-${i}`, { prompt: 'Context'.repeat(100) });
  await f.controller.reminder('owner', `reminder-${i}`, { action: 'create', text: `Reminder ${i}`, dueAt: new Date(f.time + 3600000).toISOString() });
 }
 await assert.rejects(f.controller.wakeReadData('other'), /current personal assistant/);
 let data; f.result(async () => { data = await f.controller.wakeReadData('owner'); return { text: 'Read current status', nextWake: null }; });
 f.advance(1800000); await f.controller.tick();
 assert.equal(data.tasks.length, 12); assert.equal(data.reminders.length, 12);
 assert(data.tasks.every(row => row.objective.length === 500 && Object.keys(row).sort().join() === 'id,objective,startAt,state,title'));
 assert(data.reminders.every(row => Object.keys(row).sort().join() === 'dueAt,id,state,text'));
 assert.equal(f.delivered.length, 1); assert.equal(f.calls, 1);
});
test('trusted owner admission aborts immediately out of queue and preserves pending appointments', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); const pending = (await f.snapshot()).pending.id;
 f.controller.ownerInputAdmitted?.('other'); f.controller.ownerInputAdmitted?.('owner');
 assert.equal((await f.snapshot()).pending.id, pending);
 f.advance(1800000); let resolve, entered, signal; const started = new Promise(r => { entered = r; });
 f.result((_input, value) => { signal = value; entered(); return new Promise(r => { resolve = r; }); });
 const tick = f.controller.tick(); await started;
 try {
  f.controller.ownerInputAdmitted?.('other'); assert.equal(signal.aborted, false);
  f.owner(2); f.controller.ownerInputAdmitted?.('owner'); assert.equal(signal.aborted, true);
 } finally { resolve({ text: 'Obsolete answer', nextWake: null }); await tick; }
 assert.equal(f.delivered.length, 0); const state = (await f.snapshot()).state;
 assert.equal(state.used, 1); assert.equal(state.silentCount, 0); assert.equal(state.waiting, false);
});
test('history revision fences both visible output and silent successors without owner sequence changes', async t => {
 for (const text of ['Old history answer', null]) {
  const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
  f.result(() => { f.history('history-2'); return { text, nextWake: { startAt: new Date(f.time + 1800000).toISOString(), prompt: 'Must not schedule' } }; });
  await f.controller.tick(); assert.equal(f.delivered.length, 0); assert.equal((await f.snapshot()).pending, null);
  assert.equal((await f.snapshot()).state.silentCount, 0); assert.equal((await f.snapshot()).state.waiting, false);
  assert.equal((await f.controller.snapshot()).tasks[0].lastError, undefined);
 }
});
test('successful wake append forwards the exact opaque history revision', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.history('opaque-history:007');
 f.result({ text: 'Current history', nextWake: null }); f.advance(1800000); await f.controller.tick();
 assert.equal(f.delivered.length, 1);
});
test('decision context follows consent, pending cancellation and fresh owner input without scheduling or charging', async t => {
 const f = await fixture(t);
 const context = () => f.controller.wakeDecisionContext('owner');
 assert.equal((await context()).enabled, false);
 assert.equal(await f.controller.wakeDecisionContext('other'), undefined);
 await f.enable();
 const enabled = await context();
 assert.equal(enabled.remainingAutomaticRuns, 4);
 assert.equal(enabled.observedAt, new Date(f.time).toISOString());
 assert.equal(enabled.sessionId, 'owner');
 assert.equal(enabled.pending, null);
 await f.schedule();
 assert.deepEqual((await context()).pending, { title: 'Later', startAt: new Date(f.time + 1800000).toISOString(), prompt: 'Check relevance' });
 f.result({ text: 'How did it go?', nextWake: null }); f.advance(1800000); await f.controller.tick();
 assert.equal((await context()).waiting, true);
 assert.equal((await context()).remainingAutomaticRuns, 3);
 f.owner(2);
 assert.equal((await context()).waiting, false);
 // Advisory reads must not persist input reconciliation or spend a model call.
 assert.equal((await f.snapshot()).state.waiting, true);
 assert.equal(f.calls, 1);
 await f.schedule('after-owner');
 await f.command({ kind: 'wake.configure', paused: true });
 f.owner(3);
 const paused = await context();
 assert.equal(paused.paused, true); assert.equal(paused.pending, null);
 assert.equal(f.calls, 1);
 await f.command({ kind: 'wake.configure', enabled: false });
 assert.equal((await context()).enabled, false);
 f.advance(86400000);
 assert.equal((await context()).remainingAutomaticRuns, 4);
});
test('decision context rejects stale reads and is not queued behind paid generation', async t => {
 const f = await fixture(t); await f.enable(); await f.schedule(); f.advance(1800000);
 let release, entered;
 const started = new Promise(resolve => { entered = resolve; });
 f.result(() => { entered(); return new Promise(resolve => { release = resolve; }); });
 const tick = f.controller.tick(); await started;
 try {
  const context = await f.controller.wakeDecisionContext('owner');
  assert.equal(context.enabled, true);
  assert.equal(context.remainingAutomaticRuns, 3);
 } finally { release({ text: null, nextWake: null }); await tick; }
 await f.controller.stop();
 assert.equal(await f.controller.wakeDecisionContext('owner'), undefined);
});
test('turn snapshot drops a result when native pause overtakes the read', async t => {
 const f = await fixture(t); await f.enable();
 const host = f.deps.host(), original = host.call;
 let release, entered;
 const blocked = new Promise(resolve => { entered = resolve; });
 host.call = async (method, input) => {
  if (method === 'session.wakeContext') { entered(); await new Promise(resolve => { release = resolve; }); }
  return original(method, input);
 };
 const reading = f.controller.wakeDecisionContext('owner');
 await blocked;
 await f.command({ kind: 'wake.configure', paused: true });
 release();
 assert.equal(await reading, undefined);
 host.call = original;
 assert.equal((await f.controller.wakeDecisionContext('owner')).paused, true);
});
test('registered wake reads completion from latest owner context and deterministic silence ends the appointment', async t => {
 const f = await fixture(t); await f.enable();
 const receipt = await f.schedule('started-work', { prompt: 'Ask about remaining clutter only if unfinished' });
 assert.equal(receipt.status, 'registered'); assert.equal(receipt.mode, 'wake');
 assert.equal((await f.controller.wakeDecisionContext('owner')).pending.prompt, 'Ask about remaining clutter only if unfinished');
 f.messages.splice(0, f.messages.length, { id: 'completed', role: 'user', status: 'complete', content: 'My desk is already tidy; nothing remains.' });
 f.owner(2);
 assert((await f.controller.wakeDecisionContext('owner')).pending);
 f.result(input => {
  assert.equal(input.messages.at(-1).content, f.messages[0].content);
  return { text: null, nextWake: null };
 });
 f.advance(1800000); await f.controller.tick();
 assert.equal(f.calls, 1); assert.equal(f.delivered.length, 0);
 assert.equal((await f.controller.wakeDecisionContext('owner')).pending, null);
 f.owner(3); await f.command({ kind: 'wake.configure', paused: true });
 await assert.rejects(f.schedule('paused'), /paused/);
 f.advance(1800000); await f.controller.tick();
 assert.equal(f.calls, 1); assert.equal(f.delivered.length, 0);
});
test('tool contracts separate contextual wakes, passive alarms and execute-only fields', async () => {
 const { assistantTools } = await import('../electron/main/runtime/assistant-tools.ts');
 const wake = assistantTools.find(tool => tool.name === 'AssistantProposeTask');
 const reminder = assistantTools.find(tool => tool.name === 'AssistantReminder');
 assert.deepEqual(wake.parameters.properties.mode.enum, ['execute', 'wake']);
 assert.equal(wake.parameters.required, undefined);
 assert.equal(wake.parameters.additionalProperties, false);
 assert.match(wake.description, /current turn/);
 assert.match(wake.description, /registered receipt/);
 assert.match(reminder.description, /never use an alarm to bypass disabled\/paused wakes/);
 assert.match(wake.parameters.properties.startAt.description, /30 minutes to 7 days/);
 assert.match(wake.parameters.properties.prompt.description, /silence if completed/);
 for (const name of ['sessionId', 'projectPath', 'message', 'recurrence', 'model', 'thinkingLevel', 'reportAt']) {
  assert.match(wake.parameters.properties[name].description, /Execute mode only/);
 }
});
