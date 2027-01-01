import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { generateAssistantWake } = await import('../electron/main/services/assistant-wake-model.ts');
const provider = { id: 'fixture', modelId: 'selected-current', apiKey: 'fixture-only' };
const input = { sessionId: 'assistant', messages: [{ role: 'user', content: 'Already completed.' }],
  instructions: 'Concise persona', now: '2027-01-01T12:00:00Z', wakePrompt: 'Check progress',
  readData: { tasks: [], reminders: [] } };
const output = { text: 'Draft only', usage: { totalTokens: 10 },
  accounting: { modelRequests: 1, responses: 1, readToolCalls: 0, unreportedRequests: 0 } };

test('stages supplied latest context and selected current provider through a single non-transcript RPC', async () => {
  const calls = [];
  const abort = new AbortController();
  const sidecar = { async call(method, params) { calls.push({ method, params }); return output; } };
  assert.deepEqual(await generateAssistantWake(sidecar, provider, input, abort.signal), output);
  abort.abort(); // Completion removed the listener.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'assistant.wake');
  assert.deepEqual(calls[0].params.input, input);
  assert.deepEqual(calls[0].params.provider, provider);
  assert.equal(calls[0].params.sessionId, 'assistant');
  assert.ok(calls[0].params.wakeId);
});

test('pre-cancelled wake performs no RPC or model request', async () => {
  const abort = new AbortController(); abort.abort();
  const result = await generateAssistantWake({ call: assert.fail }, provider, input, abort.signal);
  assert.equal(result.error, 'aborted');
  assert.equal(result.accounting.modelRequests, 0);
});

test('cancellation targets its wake identity, preserves accounting and rejects late draft publication', async () => {
  const abort = new AbortController();
  const pending = Promise.withResolvers();
  const calls = [];
  const sidecar = { async call(method, params) {
    calls.push({ method, params });
    return method === 'assistant.wake' ? pending.promise : { ok: true };
  } };
  const running = generateAssistantWake(sidecar, provider, input, abort.signal);
  abort.abort();
  pending.resolve(output);
  const result = await running;
  assert.equal(result.error, 'aborted');
  assert.equal(result.text, null);
  assert.equal(Object.hasOwn(result, 'nextWake'), false);
  assert.deepEqual(result.accounting, output.accounting);
  assert.deepEqual(result.usage, output.usage);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'assistant.wake.cancel');
  assert.equal(calls[1].params.wakeId, calls[0].params.wakeId);
  assert.equal(calls[1].params.sessionId, input.sessionId);
});

test('transport failure remains observable without redispatch', async () => {
  let calls = 0;
  await assert.rejects(generateAssistantWake({ async call() { calls++; throw Error('offline'); } },
    provider, input, new AbortController().signal), /offline/);
  assert.equal(calls, 1);
});

test('returns failed-followup diagnostics and accounting through the RPC without redispatch', async () => {
 const result = { text: null, error: 'provider_failed', failure: { phase: 'tool_followup', request: 2,
  code: 'PROVIDER_REQUEST_INVALID', status: 400, message: 'The provider rejected the request format or parameters.' },
  accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 } };
 let calls = 0;
 assert.deepEqual(await generateAssistantWake({ async call() { calls++; return result; } },
  provider, input, new AbortController().signal), result);
 assert.equal(calls, 1);
});
