import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { readAssistantIdleContext } = await import('../electron/main/services/assistant-wake-context.ts');
const now = Date.parse('2027-01-01T12:00:00Z');
const context = () => ({ ownerSeq: 7, latestOwnerSeq: 9, historyRevision: 'opaque-history', ownerReceivedAt: 1, messages: [{ id: 'owner', role: 'user', status: 'complete', content: 'A plan', createdAt: '2099-01-01T00:00:00Z' }] });
const receipt = () => ({ seq: 7, messageId: 'owner', ownerOrigin: 'desktop-owner', createdAt: now - 60_000 });
function host(c = context(), r = receipt()) {
 const calls = [];
 return { calls, async call(method, params) {
  calls.push([method, params]);
  if (method === 'session.wakeContext') return c;
  assert.equal(method, 'session.listOwnerInputs');
  assert.deepEqual(params, { sessionId: 's', afterSeq: 6, limit: 1 });
  return { inputs: r ? [r] : [] };
 } };
}
test('idle time is the matching trusted receipt, never transcript or context timestamp', async () => {
 const h = host(); const result = await readAssistantIdleContext(h, 's', now);
 assert.equal(result.ownerReceivedAt, now - 60_000); assert.equal(result.latestOwnerSeq, 9); assert.equal(h.calls.length, 2);
});
test('missing, future, malformed, wrong-owner or unrelated receipts cannot arm idle chat', async () => {
 for (const patch of [null, { seq: 6 }, { ownerOrigin: 'plugin' }, { createdAt: now + 1 }, { createdAt: 0.5 }, { createdAt: -1 }, { messageId: 'synthetic' }]) {
  const r = patch ? { ...receipt(), ...patch } : null;
  assert.equal((await readAssistantIdleContext(host(context(), r), 's', now)).ownerReceivedAt, undefined);
 }
});
test('synthetic, command and incomplete messages are not usable owner context', async () => {
 for (const patch of [{ role: 'assistant' }, { status: 'streaming' }, { sessionMessage: { sourceSessionId: 'worker' } }, { command: 'status' }]) {
  const c = context(); Object.assign(c.messages[0], patch);
  assert.equal((await readAssistantIdleContext(host(c), 's', now)).ownerReceivedAt, undefined);
 }
});
test('remote owner receipt is accepted and zero owner never reads or trusts a timestamp', async () => {
 assert.equal((await readAssistantIdleContext(host(context(), { ...receipt(), ownerOrigin: 'remote-owner' }), 's', now)).ownerReceivedAt, now - 60_000);
 const c = context(); c.ownerSeq = 0; const h = host(c);
 assert.equal((await readAssistantIdleContext(h, 's', now)).ownerReceivedAt, undefined); assert.equal(h.calls.length, 1);
});
test('invalid Host context fails observably rather than reverting to role=user', async () => {
 for (const patch of [{ ownerSeq: -1 }, { latestOwnerSeq: 2 }, { messages: null }, { historyRevision: '' }]) {
  await assert.rejects(readAssistantIdleContext(host({ ...context(), ...patch }), 's', now), /Invalid Host/);
 }
});
