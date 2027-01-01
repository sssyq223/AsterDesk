import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantWakeRuntime } = await import('../electron/main/services/assistant-wake-runtime.ts');
const message = (role, content, status = 'complete') => ({ role, content, status });
const input = () => ({ sessionId: 'assistant', prompt: 'Check progress', now: Date.parse('2027-01-01T12:00:00Z'),
  messages: [message('user', 'Latest correction: already done.'), message('assistant', 'Understood.')] });
const result = { text: 'Draft only', usage: { totalTokens: 10 },
  accounting: { modelRequests: 1, responses: 1, readToolCalls: 0, unreportedRequests: 0 } };
function fixture(extra = {}) {
  const calls = [];
  let host = { call: assert.fail };
  let sidecar = { async call(method, params) { calls.push({ method, params }); return result; } };
  const deps = { host: () => host, sidecar: () => sidecar,
    resolveCurrent: async () => ({ binding: { id: 'fixture', modelId: 'current' }, persona: 'Current persona' }), ...extra };
  return { calls, deps, run: createAssistantWakeRuntime(deps),
    replaceHost() { host = { call: assert.fail }; }, replaceSidecar() { sidecar = { call: assert.fail }; } };
}
const run = (f, data = input(), signal = new AbortController().signal) => f.run(data, signal);

test('resolves the selected model/persona afresh and refreshes auth before each isolated dispatch', async () => {
  let selection = 'first';
  const order = [];
  const f = fixture({ resolveCurrent: async sessionId => {
    assert.equal(sessionId, 'assistant');
    const selected = selection;
    return { binding: { id: 'fixture', modelId: selected, resolveAuth: assert.fail }, persona: `Persona ${selected}`,
      refreshAuth: async () => { order.push(`auth:${selected}`); assert.equal(f.calls.length, selected === 'first' ? 0 : 1); } };
  } });
  assert.deepEqual(await run(f), result);
  selection = 'second';
  const second = input(); second.messages.push(message('user', 'Newest user decision.'));
  assert.deepEqual(await run(f, second), result);
  assert.deepEqual(order, ['auth:first', 'auth:second']);
  assert.deepEqual(f.calls.map(c => c.method), ['assistant.wake', 'assistant.wake']);
  assert.deepEqual(f.calls.map(c => c.params.provider.modelId), ['first', 'second']);
  assert.ok(f.calls.every(c => !Object.hasOwn(c.params.provider, 'resolveAuth')));
  assert.equal(f.calls[1].params.input.instructions, 'Persona second');
  assert.equal(f.calls[1].params.input.wakePrompt, second.prompt);
  assert.equal(f.calls[1].params.input.now, '2027-01-01T12:00:00.000Z');
  assert.equal(f.calls[1].params.input.messages.at(-1).content, 'Newest user decision.');
});

test('refuses stale Host/Sidecar or cancellation during current-selection resolution', async () => {
  for (const change of ['host', 'sidecar', 'abort']) {
    const abort = new AbortController();
    const f = fixture({ resolveCurrent: async () => {
      if (change === 'host') f.replaceHost();
      if (change === 'sidecar') f.replaceSidecar();
      if (change === 'abort') abort.abort();
      return { binding: { id: 'fixture', modelId: 'current' } };
    } });
    assert.equal((await run(f, input(), abort.signal)).error, 'aborted');
    assert.equal(f.calls.length, 0);
  }
});

test('rechecks backend and cancellation after auth refresh, immediately before model dispatch', async () => {
  for (const change of ['host', 'sidecar', 'abort']) {
    const abort = new AbortController();
    const f = fixture({ resolveCurrent: async () => ({ binding: { id: 'fixture', modelId: 'current' },
      refreshAuth: async () => {
        if (change === 'host') f.replaceHost();
        if (change === 'sidecar') f.replaceSidecar();
        if (change === 'abort') abort.abort();
      } }) });
    assert.equal((await run(f, input(), abort.signal)).error, 'aborted');
    assert.equal(f.calls.length, 0);
  }
});

test('retains the newest complete suffix within escaped JSON budget, including the newest user unchanged', async () => {
  const f = fixture();
  const data = input();
  data.prompt = '"'.repeat(4000);
  data.messages = [message('user', 'obsolete'.repeat(18_000)), message('assistant', 'old'),
    message('user', 'Do not act: already completed.'), message('assistant', '\\'.repeat(20_000)),
    message('assistant', 'unfinished', 'streaming')];
  const before = structuredClone(data);
  await run(f, data);
  const sent = f.calls[0].params.input;
  assert.deepEqual(sent.messages, data.messages.slice(1, 4).map(({ role, content }) => ({ role, content })));
  assert.ok(JSON.stringify({ origin: 'internal scheduled wake; not a user message; never persist this request',
    now: sent.now, wakePrompt: sent.wakePrompt, originalConversation: sent.messages }).length < 64_000);
  assert.deepEqual(data, before);
});

test('refuses rather than truncates or omits a newest user message that cannot fit', async () => {
  const f = fixture();
  const data = input();
  data.messages = [message('user', '"'.repeat(34_000)), message('assistant', 'Short newest reply.')];
  assert.equal((await run(f, data)).error, 'input_budget');
  assert.equal(f.calls.length, 0);
});

test('rejects unsafe prompt/persona/time or incomplete newest user without any provider RPC', async () => {
  for (const patch of [{ prompt: 'x'.repeat(4001) }, { now: NaN },
    { messages: [message('user', 'Not committed yet', 'streaming')] }]) {
    const f = fixture();
    const outcome = await run(f, { ...input(), ...patch });
    assert.equal(outcome.text, null);
    assert.ok(outcome.error);
    assert.equal(outcome.accounting.modelRequests, 0);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture({ resolveCurrent: async () => ({ binding: { id: 'fixture', modelId: 'current' }, persona: 'x'.repeat(16_001) }) });
  assert.equal((await run(f)).error, 'invalid_input');
  assert.equal(f.calls.length, 0);
});

test('reads fresh optional snapshots through captured read ports and detaches them before model RPC', async () => {
  let tasks = [{ id: 'task', status: 'completed' }];
  const f = fixture({
    readTasks: async (host, sessionId, signal) => {
      assert.equal(host, f.deps.host()); assert.equal(sessionId, 'assistant'); assert.equal(signal.aborted, false);
      return tasks;
    },
    readReminders: async () => [{ id: 'reminder', state: 'cancelled' }],
  });
  await run(f);
  tasks[0].status = 'changed after dispatch';
  assert.equal(f.calls[0].params.input.readData.tasks[0].status, 'completed');
  tasks = [{ id: 'new-task' }];
  await run(f);
  assert.deepEqual(f.calls[1].params.input.readData.tasks, tasks);
  assert.deepEqual(f.calls[1].params.input.readData.reminders, [{ id: 'reminder', state: 'cancelled' }]);
  assert.ok(f.calls.every(c => c.method === 'assistant.wake'));
});

test('stale backend or oversized snapshot prevents dispatch and subsequent read ports', async () => {
  let reminders = 0;
  const stale = fixture({ readTasks: async () => { stale.replaceHost(); return []; },
    readReminders: async () => { reminders++; return []; } });
  assert.equal((await run(stale)).error, 'aborted');
  assert.equal(stale.calls.length, 0);
  assert.equal(reminders, 0);
  const oversized = fixture({ readTasks: async () => 'x'.repeat(16_000) });
  assert.equal((await run(oversized)).error, 'input_budget');
  assert.equal(oversized.calls.length, 0);
});

test('post-dispatch backend replacement discards proposals while preserving usage/accounting', async () => {
  const f = fixture();
  f.deps.sidecar().call = async () => { f.replaceHost(); return result; };
  const outcome = await run(f);
  assert.equal(outcome.error, 'aborted');
  assert.equal(outcome.text, null);
  assert.equal(Object.hasOwn(outcome, 'nextWake'), false);
  assert.deepEqual(outcome.accounting, result.accounting);
  assert.deepEqual(outcome.usage, result.usage);
});

test('absent backends and pre-aborted work never resolve a model or dispatch', async () => {
  for (const extra of [{ host: () => null }, { sidecar: () => null }]) {
    const f = fixture({ ...extra, resolveCurrent: assert.fail });
    assert.equal((await run(f)).error, 'aborted');
    assert.equal(f.calls.length, 0);
  }
  const abort = new AbortController(); abort.abort();
  const f = fixture({ resolveCurrent: assert.fail });
  assert.equal((await run(f, input(), abort.signal)).error, 'aborted');
});

test('resolution, read and auth failures stay observable without retries or model dispatch', async () => {
  for (const stage of ['resolve', 'read', 'auth']) {
    let attempts = 0;
    const fail = async () => { attempts++; throw Error('Unavailable fixture dependency'); };
    const f = fixture({ resolveCurrent: stage === 'resolve' ? fail : async () => ({
      binding: { id: 'fixture', modelId: 'current' }, ...(stage === 'auth' ? { refreshAuth: fail } : {}),
    }), ...(stage === 'read' ? { readTasks: fail } : {}) });
    await assert.rejects(run(f), /Unavailable fixture dependency/);
    assert.equal(attempts, 1);
    assert.equal(f.calls.length, 0);
  }
});

test('isolated dispatch passes safe validation metadata and accounting back without retries', async () => {
 const failed = { text: null, error: 'invalid_response', accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 },
  failure: { phase: 'tool_followup', request: 2, code: 'INVALID_RESPONSE', reason: 'decision_text_missing',
   stopReason: 'stop', endTurn: false, textChars: 0, message: 'The provider result was incomplete or violated the decision contract.' } };
 let calls = 0;
 const sidecar = { async call(method) { assert.equal(method, 'assistant.wake'); calls++; return failed; } };
 const f = fixture({ sidecar: () => sidecar });
 assert.deepEqual(await run(f), failed);
 assert.equal(calls, 1);
});

const dispatchContext = () => ({ state: { sessionId: 'assistant', observedAt: '2027-01-01T12:00:00.000Z',
  enabled: true, paused: false, waiting: false, silentCount: 0, remainingAutomaticRuns: 4,
  timeZone: 'UTC', pending: null }, trigger: 'manual' });
test('detaches current dispatch state before awaits and forwards it unchanged to isolated RPC', async () => {
  const data = { ...input(), dispatchContext: dispatchContext() };
  const before = structuredClone(data.dispatchContext);
  const f = fixture({ resolveCurrent: async () => {
    data.dispatchContext.state.paused = true;
    data.dispatchContext.trigger = 'automatic';
    return { binding: { id: 'fixture', modelId: 'current' } };
  } });
  assert.deepEqual(await run(f, data), result);
  assert.deepEqual(f.calls[0].params.input.dispatchContext, before);
});
test('invalid present dispatch state is refused before auth, snapshot reads or model RPC', async () => {
  for (const change of [value => { value.state.sessionId = 'other'; }, value => { value.state.paused = true; },
    value => { value.state.observedAt = '2026-12-31T12:00:00Z'; }, value => { value.trigger = 'history'; }]) {
    const state = dispatchContext(); change(state);
    const f = fixture({ resolveCurrent: assert.fail, readTasks: assert.fail });
    assert.equal((await run(f, { ...input(), dispatchContext: state })).error, 'invalid_input');
    assert.equal(f.calls.length, 0);
  }
});
