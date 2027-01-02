import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { createAssistantWakeRuntime } = await import('../electron/main/services/assistant-wake-runtime.ts');
const { DesktopAgentRuntime } = await import('../../../packages/agent-runtime/dist/runtime.js');

const MIN = 60_000;
const reads = ['read_tasks', 'read_reminders'];
const pausedOwner = '两笔扣款还没核对；但现在保持暂停，这一轮仅回复收到。';
const completedOwner = '两笔扣款金额已经核对并处理完成，不用再跟进。';
const followUp = '那两笔扣款金额核对出来了吗？';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const wireText = row => typeof row.content === 'string' ? row.content
  : (row.content ?? []).map(block => block.text ?? '').join('\n');

function stream(response, api, index, names, text) {
  if (response.destroyed) return;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  if (api === 'chat_completions') {
    const delta = names.length ? { tool_calls: names.map((name, offset) => ({ index: offset, id: name,
      type: 'function', function: { name, arguments: '{}' } })) } : { content: JSON.stringify({ text }) };
    response.end(`data: ${JSON.stringify({ id: `reply-${index}`, choices: [{ index: 0, delta,
      finish_reason: names.length ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\ndata: [DONE]\n\n`);
    return;
  }
  const items = names.length ? names.map(name => ({ type: 'function_call', id: `fc-${name}`, call_id: name,
    name, arguments: '{}', status: 'completed' })) : [{ type: 'message', id: `msg-${index}`, role: 'assistant',
    status: 'completed', content: [{ type: 'output_text', text: JSON.stringify({ text }), annotations: [] }] }];
  const events = [
    { type: 'response.created', response: { id: `resp-${index}`, status: 'in_progress', output: [] } },
    ...items.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress' } },
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: 'response.completed', response: { id: `resp-${index}`, status: 'completed', output: items,
      usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } } },
  ];
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

async function fixture(t, api) {
  assert.ok(process.env.PI_SCRATCH_DIR, 'PI_SCRATCH_DIR must isolate all fixture state');
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'wake-resume-flow-'));
  await mkdir(join(dir, 'assistant'));
  const statePath = join(dir, 'assistant/controller.json');
  await writeFile(statePath, JSON.stringify({ version: 2, primarySessionId: 'owner',
    sessions: [{ sessionId: 'owner' }], registrations: [], reports: [] }));
  let time = new Date(2027, 0, 2, 12).getTime(), ownerSeq = 1, receivedAt = time, historyRevision = 1;
  let plan, controller, httpCalls = 0;
  const messages = [{ id: 'u1', role: 'user', status: 'complete', content: '我先核对两笔扣款，稍后请主动问问进度。' }];
  const delivered = [], published = [], generated = [], failures = [], errors = [], hostCalls = [], dispatches = [];
  const active = new Map();
  const host = { async call(method, input) {
    hostCalls.push(method);
    if (method === 'session.wakeContext') return structuredClone({ ownerSeq, latestOwnerSeq: ownerSeq,
      historyRevision: `h${historyRevision}`, messages });
    if (method === 'session.listOwnerInputs') return { inputs: [{ seq: ownerSeq,
      messageId: `u${ownerSeq}`, ownerOrigin: 'desktop-owner', createdAt: receivedAt }] };
    if (method === 'session.appendWakeMessage') {
      if (input.sessionId !== 'owner' || input.expectedOwnerSeq !== ownerSeq || input.expectedReceiptSeq !== ownerSeq ||
          input.expectedHistoryRevision !== `h${historyRevision}`) return { delivered: false };
      if (!delivered.some(message => message.id === input.message.id)) {
        const message = structuredClone(input.message);
        delivered.push(message); messages.push(message); historyRevision++;
      }
      return { delivered: true };
    }
    if (method === 'session.assistant.is') return { isAssistant: input.sessionId === 'owner' };
    if (method === 'session.get') return { session: { id: input.id } };
    if (method === 'assistant.reminderSeriesPolicies') return { policies: [] };
    if (method === 'fixture.tasks' || method === 'fixture.reminders') return [];
    if (method.startsWith('assistant.')) return {};
    throw Error(`Unexpected fixture Host RPC: ${method}`);
  } };

  // Deterministic wire-contract fixture, not a simulation of model understanding.
  // It checks the real serialized request, then emits a predefined read batch/JSON.
  // Request bodies stay in memory and are never written or included in failures.
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      httpCalls++;
      const current = plan;
      assert.ok(current, 'HTTP request must belong to an admitted controller check');
      const index = ++current.requests;
      assert.ok(index <= 2, 'each check must stop after a simultaneous read batch and final JSON');
      assert.equal(request.url, api === 'responses' ? '/v1/responses' : '/v1/chat/completions');
      const rows = body.messages ?? body.input ?? [];
      const trusted = rows.filter(row => row.role === 'system' || row.role === 'developer').map(wireText);
      const system = trusted.join('\n\n'), tail = trusted.at(-1);
      for (const marker of ['# Current idle check state', 'One-turn reply constraints', 'Contextual initiative', 'No explicit check-in request is required', 'Avoid interruption']) {
        assert.ok(tail.includes(marker), `every HTTP request tail must include ${marker}`);
      }
      const snapshotLine = tail.split('\n').find(line => line.startsWith('Snapshot JSON: '));
      assert.ok(snapshotLine, 'every HTTP request tail must carry current dispatchContext');
      assert.deepEqual(JSON.parse(snapshotLine.slice('Snapshot JSON: '.length)), current.context,
        'compare dispatchContext values, not parser-normalized JSON field order');
      for (const rule of ['supersedes historical pause/off statements',
        'One-turn reply constraints apply only to the original ordinary reply',
        'newer completion, cancellation and stop requests take precedence',
        'An empty task/reminder list does not establish completion']) {
        assert.ok(tail.includes(rule), `every HTTP request tail must preserve boundary rule: ${rule}`);
      }
      assert.ok(!system.includes(pausedOwner), 'historical owner text must not become trusted system instructions');
      const users = rows.filter(row => row.role === 'user');
      assert.equal(users.length, 1, 'internal check must not fabricate another owner turn');
      const envelope = JSON.parse(wireText(users[0]));
      assert.ok(envelope.originalConversation.some(row => row.content === pausedOwner), 'history must retain the earlier paused one-turn request');
      assert.equal(envelope.originalConversation.filter(row => row.role === 'user').at(-1).content,
        current.completed ? completedOwner : pausedOwner);
      assert.ok(envelope.wakePrompt.includes('No explicit check-in request is required'), 'Main must forward the same contextual initiative policy');
      assert.ok(envelope.wakePrompt.includes('Prefer silence'), 'Main must retain the interruption trade-off');
      assert.ok(system.includes(`Read calls remaining: ${index === 1 ? 2 : 0}.`), 'read budget must be current on every request');
      const declared = body.tools.map(tool => tool.function?.name ?? tool.name).sort();
      assert.deepEqual(declared, [...reads].sort(), 'no action, scheduling, or write tool may escape the isolated boundary');
      if (index === 1) {
        assert.equal(body.tool_choice, undefined);
        stream(response, api, httpCalls, reads, null);
      } else {
        assert.equal(body.tool_choice, 'none');
        const outputs = api === 'chat_completions' ? rows.filter(row => row.role === 'tool')
          : rows.filter(row => row.type === 'function_call_output');
        assert.deepEqual(outputs.map(row => row.tool_call_id ?? row.call_id), reads, 'both reads must finish before the final decision');
        for (const output of outputs) {
          const value = JSON.parse(output.output ?? wireText(output));
          assert.deepEqual(value, { available: true, snapshot: [] });
        }
        current.finalEntered.resolve();
        if (current.hold) await current.release.promise;
        stream(response, api, httpCalls, [], current.text);
      }
    } catch (error) {
      failures.push(error);
      plan?.finalEntered.resolve();
      if (!response.destroyed) { response.writeHead(500); response.end('Fixture contract failed'); }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const provider = { id: 'offline-fixture', name: 'Offline fixture', modelId: 'offline-fixture',
    apiStyle: api, baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture-only',
    supportsReasoning: false, supportedThinkingLevels: ['off'] };
  // In-process RPC transport only: execute the real runtime with real provider
  // adapters and map cancellation to its signal; no generated result is mocked.
  const sidecar = { async call(method, params) {
    if (method === 'assistant.wake.cancel') { active.get(params.wakeId)?.abort(); return; }
    assert.equal(method, 'assistant.wake');
    try {
      assert.ok(params.input.dispatchContext, 'runtime adapter must forward dispatchContext');
      assert.deepEqual(params.input.dispatchContext, plan.context);
      assert.deepEqual(params.input.readData, { tasks: [], reminders: [] });
      assert.equal(params.input.now, plan.context.state.observedAt);
      const abort = new AbortController();
      active.set(params.wakeId, abort);
      try { return await DesktopAgentRuntime.assistantWake(params.provider, params.input, abort.signal); }
      finally { active.delete(params.wakeId); }
    } catch (error) { failures.push(error); throw error; }
  } };
  const runtime = createAssistantWakeRuntime({ host: () => host, sidecar: () => sidecar,
    resolveCurrent: async () => ({ binding: provider, persona: 'Speak naturally in Chinese.' }),
    readTasks: (host, sessionId) => host.call('fixture.tasks', { sessionId }),
    readReminders: (host, sessionId) => host.call('fixture.reminders', { sessionId }),
  });
  controller = createAssistantController({ dataDir: dir, host: () => host, available: () => true,
    now: () => time, isSessionBusy: () => false, changed() {}, log(error) { errors.push(error); },
    async generateWake(input, signal) {
      try {
        const disk = JSON.parse(await readFile(statePath, 'utf8'));
        assert.ok(disk.wake.reservedTaskId, 'real controller reservation must precede model dispatch');
        assert.ok(disk.wake.cycleChecks > 0);
        assert.ok(input.dispatchContext, 'controller must supply dispatchContext for an admitted idle check');
        assert.deepEqual(input.dispatchContext, { trigger: plan.trigger, state: { sessionId: 'owner',
          observedAt: new Date(input.now).toISOString(), enabled: true, paused: false, waiting: false,
          silentCount: 0, remainingAutomaticRuns: 4 - disk.wake.used, timeZone: disk.wake.timeZone, pending: null } });
        plan.context = structuredClone(input.dispatchContext);
        dispatches.push(plan.context);
        return await runtime(input, signal);
      } catch (error) { failures.push(error); throw error; }
    },
    wakeGenerated(sessionId, result) { generated.push({ sessionId, result }); },
    wakeDelivered(sessionId, message) { published.push({ sessionId, message }); },
    collaboration: { async drain() {}, async settle() {}, async createDesktopTaskGrant() { assert.fail('No task grant'); },
      async dispatchTaskGrant() { assert.fail('No task dispatch'); }, async cancelDesktopTask() {} },
  });
  t.after(async () => {
    plan?.release.resolve();
    for (const abort of active.values()) abort.abort();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const snapshot = () => controller.wakeRequest({ kind: 'wake.snapshot' });
  const command = async input => controller.wakeRequest({ expectedRevision: (await snapshot()).state.revision,
    ...(input.kind === 'wake.runNow' ? { confirmed: true } : {}), ...input });
  const clean = () => {
    assert.ok(failures.length === 0, failures[0]?.message ?? 'fixture boundary contracts must hold');
    assert.equal(errors.length, 0, 'controller must not log an orchestration error');
  };
  return { controller, delivered, published, generated, hostCalls, dispatches, snapshot, command, clean,
    get httpCalls() { return httpCalls; },
    advance(ms) { time += ms; },
    owner(content) {
      ownerSeq++; receivedAt = time; historyRevision++;
      messages.push({ id: `u${ownerSeq}`, role: 'user', status: 'complete', content });
      controller.ownerInputAdmitted('owner');
    },
    acknowledge() { messages.push({ id: 'ack', role: 'assistant', status: 'complete', content: '收到' }); historyRevision++; },
    plan({ completed = false, trigger = 'manual', hold = false } = {}) {
      plan = { completed, trigger, hold, requests: 0, text: completed ? null : followUp,
        finalEntered: deferred(), release: deferred() };
      return plan;
    },
    async disk() { return JSON.parse(await readFile(statePath, 'utf8')); },
    async ledger() { return JSON.parse(await readFile(join(dir, 'assistant/tasks.json'), 'utf8')); },
  };
}

async function pausedThenResumed(f) {
  await f.command({ kind: 'wake.configure', enabled: true, policy: 'idle-v1' });
  await f.command({ kind: 'wake.configure', paused: true });
  f.advance(60 * MIN); f.owner(pausedOwner); f.acknowledge();
  await f.controller.tick();
  await assert.rejects(f.command({ kind: 'wake.runNow' }), /paused/i);
  assert.equal((await f.snapshot()).state.paused, true);
  assert.equal(f.httpCalls, 0, 'paused automatic and confirmed manual checks must not call the provider');
  await f.command({ kind: 'wake.configure', paused: false });
  await f.controller.tick();
  assert.equal(f.httpCalls, 0, 'native resume must rearm, never dispatch immediately');
  const state = (await f.snapshot()).state;
  assert.equal(state.used, 0); assert.equal(state.cycleChecks, 0);
}

for (const api of ['chat_completions', 'responses']) {
  test(`resume flow publishes one independent reply, then completion is silent through ${api}`, { timeout: 20_000 }, async t => {
    const f = await fixture(t, api);
    await pausedThenResumed(f);
    f.plan();
    await assert.rejects(f.command({ kind: 'wake.runNow', confirmed: false }), /confirmation/i);
    assert.equal(f.httpCalls, 0);
    await f.command({ kind: 'wake.runNow' });
    f.clean();
    assert.equal(f.httpCalls, 2);
    assert.equal(f.delivered.length, 1); assert.equal(f.published.length, 1);
    assert.equal(f.delivered[0].role, 'assistant'); assert.equal(f.delivered[0].status, 'complete');
    assert.match(f.delivered[0].id, /^assistant-wake:wake-/);
    assert.equal(f.delivered[0].content, followUp);
    assert.deepEqual(f.published[0], { sessionId: 'owner', message: f.delivered[0] });
    assert.equal((await f.snapshot()).status, 'waiting');
    await f.controller.tick();
    await assert.rejects(f.command({ kind: 'wake.runNow' }), /waiting/i);
    assert.equal(f.httpCalls, 2, 'published reply must wait for a fresh trusted owner input');

    f.advance(MIN); f.owner(completedOwner); await f.controller.tick();
    assert.equal((await f.snapshot()).state.waiting, false);
    f.plan({ completed: true, trigger: 'automatic' });
    f.advance(120 * MIN); await f.controller.tick();
    f.clean();
    assert.equal(f.httpCalls, 4);
    assert.equal(f.delivered.length, 1); assert.equal(f.published.length, 1, 'null decision must not add a bubble');
    assert.equal((await f.snapshot()).state.lastOutcome, 'silent');
    assert.equal((await f.snapshot()).state.silentCount, 1);
    assert.deepEqual(f.generated.map(item => item.result.text), [followUp, null]);
    assert.deepEqual(f.dispatches.map(context => context.trigger), ['manual', 'automatic']);
    for (const item of f.generated) {
      assert.equal(item.result.error, undefined);
      assert.deepEqual(item.result.accounting, { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 });
    }
    const ledger = await f.ledger();
    assert.equal(ledger.tasks.length, 2);
    assert.ok(ledger.tasks.every(task => task.kind === 'wake' && task.state === 'completed'));
    assert.equal((await f.disk()).wake.reservedTaskId, undefined);
    assert.equal(f.hostCalls.filter(method => method === 'session.appendWakeMessage').length, 1);
  });

  for (const action of ['pause', 'owner-completion']) {
    test(`late HTTP text is fenced after ${action} through ${api}`, { timeout: 20_000 }, async t => {
      const f = await fixture(t, api);
      await pausedThenResumed(f);
      const pending = f.plan({ hold: true });
      const running = f.command({ kind: 'wake.runNow' });
      // Failure also releases this wait, so old-code red runs do not hang.
      await Promise.race([pending.finalEntered.promise, running]);
      f.clean();
      assert.equal(f.httpCalls, 2, 'synchronize after both reads at the final HTTP response');
      let control;
      try {
        if (action === 'pause') {
          control = f.controller.wakeRequest({ kind: 'wake.configure', paused: true,
            expectedRevision: (await f.disk()).wake.revision });
        } else f.owner(completedOwner);
      } finally { pending.release.resolve(); }
      await running; if (control) await control;
      f.clean();
      assert.equal(f.delivered.length, 0); assert.equal(f.published.length, 0);
      assert.equal(f.hostCalls.includes('session.appendWakeMessage'), false);
      assert.equal(f.generated.length, 1, 'interrupted paid work must still report accounting');
      assert.equal(f.generated[0].result.text, null);
      assert.equal(f.generated[0].result.error, 'aborted');
      assert.equal(f.generated[0].result.accounting.modelRequests, 2);
      assert.equal(f.generated[0].result.accounting.readToolCalls, 2);
      const state = (await f.snapshot()).state;
      assert.equal(state.waiting, false); assert.equal(state.silentCount, 0);
      if (action === 'pause') assert.equal(state.paused, true);
      else assert.equal(state.lastOutcome, 'interrupted');
      assert.equal((await f.disk()).wake.reservedTaskId, undefined);
      assert.ok((await f.ledger()).tasks.every(task => task.state === 'completed'));
    });
  }
}
