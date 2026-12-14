import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { HostProcess } from '@asterdesk/host-runtime';
import { summarizeAssistantProfile } from '@asterdesk/agent-runtime';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantProfileDigest } = await import('../electron/main/services/assistant-profile-digest.ts');
const provider = { id: 'fixture', modelId: 'local', name: 'Local', apiKey: '', authKind: 'none',
  baseUrl: 'http://127.0.0.1:1/v1', supportsReasoning: false, supportedThinkingLevels: [] };
const preference = { title: 'Style', content: 'Prefers concise replies', evidence: 'prefer concise' };
const text = 'I prefer concise replies';

function fixture(overrides = {}) {
  let now = 0;
  const tasks = new Set();
  const timers = {
    set(fn, ms) { const task = { at: now + ms, fn }; tasks.add(task); return task; },
    clear(task) { tasks.delete(task); },
  };
  function advance(ms) {
    now += ms;
    const due = [...tasks].filter(task => task.at <= now);
    for (const task of due) tasks.delete(task);
    return Promise.all(due.map(task => task.fn()));
  }
  const calls = [], notifications = [], warnings = [];
  const prepared = { providerId: 'fixture', modelId: 'local', messages: [text], snapshot: 'snap' };
  let host = overrides.host ?? { async call(method, input) {
    calls.push({ method, input });
    if (method === 'memory.profile.prepare') return prepared;
    if (method === 'memory.profile.submit') return { notifications: [{ id: 'candidate' }] };
    throw Error('unexpected RPC');
  } };
  const service = createAssistantProfileDigest({
    getHost: () => host, resolveProvider: async () => provider,
    notify: item => notifications.push(item), warn: stage => warnings.push(stage),
    summarize: async () => [preference], timers, ...overrides,
  });
  function turn(turnId, reason = 'completed', sessionId = 'assistant') {
    service.started(host, sessionId, turnId, true);
    service.ended({ sessionId, turnId, reason });
  }
  return { service, turn, calls, notifications, warnings, advance, replaceHost() { host = {}; } };
}

test('only the last six settled turns are reviewed once after a quiet minute', async () => {
  const f = fixture();
  for (let i = 0; i < 8; i++) {
    f.turn(String(i));
    await f.advance(59_999);
    assert.equal(f.calls.length, 0);
  }
  await f.advance(1);
  const submitted = f.calls.filter(call => call.method === 'memory.profile.submit');
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].input.turnIds, ['2', '3', '4', '5', '6', '7']);
  assert.deepEqual(f.notifications, [{ id: 'candidate' }]);
});

test('aborted turns, disposal, cancellation and host replacement suppress work', async () => {
  for (const action of ['abort', 'dispose', 'cancel', 'replace']) {
    const f = fixture();
    f.turn('one', action === 'abort' ? 'aborted' : 'completed');
    if (action === 'replace') f.replaceHost();
    if (action === 'dispose') f.service.dispose();
    if (action === 'cancel') f.service.cancel();
    await f.advance(60_000);
    assert.deepEqual(f.calls, [], action);
  }
});

test('late model responses are discarded on new input or timeout', async () => {
  for (const action of ['input', 'timeout']) {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const f = fixture({ summarize: (_, __, signal) => { started.resolve(signal); return response.promise; } });
    f.turn('one');
    const done = f.advance(60_000);
    const signal = await started.promise;
    if (action === 'input') f.turn('new');
    else await f.advance(45_000);
    assert.ok(signal.aborted);
    response.resolve([preference]);
    await done;
    assert.ok(f.calls.every(call => call.method === 'memory.profile.prepare'));
    assert.deepEqual(f.warnings, action === 'input' ? [] : ['timeout']);
  }
});

test('no fallback provider and no disclosure of model errors', async () => {
  const f = fixture({ resolveProvider: async () => ({ ...provider, id: 'other' }) });
  f.turn('one');
  await f.advance(60_000);
  assert.deepEqual(f.warnings, ['provider']);
  const failed = fixture({ summarize: async () => { throw Error(text); } });
  failed.turn('one');
  await failed.advance(60_000);
  assert.deepEqual(failed.warnings, ['summarize']);
  assert.deepEqual(failed.notifications, []);
});

test('isolated Host and offline model produce a reviewable preference', {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'profile-review-'));
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir, onStderr() {} });
  t.after(async () => { await host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  await host.handshake();
  const sessionId = (await host.call('session.create')).session.id;
  await host.call('session.assistant.register', { sessionId });
  let request;
  const f = fixture({ host, summarize: (config, messages, signal) =>
    summarizeAssistantProfile(config, messages, signal, (model, context, options) => {
      request = { context, options };
      const stream = createAssistantMessageEventStream();
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [{ type: 'text', text: JSON.stringify([preference]) }], stopReason: 'stop', timestamp: 1,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    }) });
  async function send(content) {
    const { turnId } = await host.call('session.beginTurn', { sessionId, providerId: 'fixture', modelId: 'local' });
    await host.call('session.appendMessage', { sessionId, turnId, message: {
      id: 'user-' + turnId, role: 'user', content, status: 'complete', createdAt: new Date().toISOString(),
    } });
    await host.call('session.endTurn', { turnId, status: 'completed' });
    f.turn(turnId, 'completed', sessionId);
    await f.advance(60_000);
  }
  await send('Before consent');
  assert.equal(request, undefined);
  await host.call('memory.settings.set', { profileDigest: true });
  await send(text);
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(request.context.tools, []);
  assert.equal(request.options.maxTokens, 512);
  assert.deepEqual(JSON.parse(request.context.messages[0].content), [text]);
  assert.equal(f.notifications.length, 1);
  const pending = await host.call('memory.manage', { action: 'list' });
  assert.equal(pending.total, 0);
  assert.equal(pending.candidateTotal, 1);
  const accepted = await host.call('memory.manage', { action: 'accept', id: f.notifications[0].memoryCandidateId });
  assert.equal(accepted.memory.source, 'assistant-profile');
  assert.equal(accepted.memory.content, preference.content);
});
