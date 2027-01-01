import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantWakeSchedule } = await import('../electron/main/services/assistant-wake-schedule.ts');
const MIN = 60_000;
async function fixture() {
 let clock = new Date(2027, 0, 1, 12).getTime(), state, generated = 0, appended = 0, onSave = () => {}, accepts = true, losesReply = false;
 const receipt = { ownerSeq: 1, latestOwnerSeq: 1, historyRevision: 'h1', ownerReceivedAt: clock, messages: [{ id: 'u', role: 'user', content: 'Plan', status: 'complete' }] };
 const rows = [];
 const schedule = createAssistantWakeSchedule({ now: () => clock, state: () => state, sessionId: () => 'owner', active: () => true, busy: () => false, changed() {}, log() {},
  async save(next) { await onSave(next); state = structuredClone(next); },
  readWakeContext: async () => receipt,
  listTasks: async () => rows,
  tasks: { async createWake(input) { rows.push({ ...input, kind: 'wake', state: 'scheduled' }); }, async updateWake(id, value) { rows.find(r => r.id === id).state = value; } },
  generateWake: async () => { generated++; return { text: 'Grounded contact' }; },
  appendWakeMessage: async () => { appended++; if (losesReply) throw Error('Host reply lost'); return accepts; },
 });
 await schedule.configure({ enabled: true, policy: 'idle-v1' });
 return { schedule, advance: value => { clock += value; }, setSave: fn => { onSave = fn; }, rejectAppend: () => { accepts = false; }, loseAppendReply: () => { losesReply = true; }, get calls() { return generated; }, get appends() { return appended; } };
}
test('resume admitted during reconciliation persistence retains a complete new idle interval', async () => {
 const f = await fixture(); f.advance(24 * 60 * MIN);
 let resumed = false;
 f.setSave(() => { if (!resumed) { resumed = true; f.schedule.interrupted(); } });
 await f.schedule.tick(); assert.equal(resumed, true); assert.equal(f.calls, 0);
 f.setSave(() => {}); await f.schedule.tick(); assert.equal(f.calls, 0);
 f.advance(45 * MIN - 1); await f.schedule.tick(); assert.equal(f.calls, 0);
 f.advance(1); await f.schedule.tick(); assert.equal(f.calls, 1);
});
test('interruption before append is attempted releases waiting and allows a later eligible check', async () => {
 const f = await fixture(); f.advance(45 * MIN); let interrupted = false;
 f.setSave(next => { if (next.waiting && !interrupted) { interrupted = true; f.schedule.interrupted(); } });
 await f.schedule.tick(); assert.equal(f.appends, 0); assert.equal((await f.schedule.snapshot()).state.waiting, false);
 f.setSave(() => {}); await f.schedule.tick(); f.advance(120 * MIN); await f.schedule.tick(); assert.equal(f.calls, 2); assert.equal(f.appends, 1);
});
test('definitive Host append refusal does not pretend the owner saw a message', async () => {
 const f = await fixture(); f.rejectAppend(); f.advance(45 * MIN); await f.schedule.tick();
 const s = await f.schedule.snapshot(); assert.equal(f.appends, 1); assert.equal(s.state.waiting, false); assert.equal(s.state.cycleChecks, 1);
});
test('ambiguous Host append outcome retains waiting across subsequent ticks', async () => {
 const f = await fixture(); f.loseAppendReply(); f.advance(45 * MIN); await f.schedule.tick();
 assert.equal(f.appends, 1); assert.equal((await f.schedule.snapshot()).state.waiting, true);
 f.advance(120 * MIN); await f.schedule.tick(); assert.equal(f.calls, 1);
});
