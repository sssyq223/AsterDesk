import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import ts from 'typescript';
import * as shared from '@asterdesk/shared';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createTranscriptSlice } = await import('../src/stores/slices/transcript-slice.ts');
const { api } = await import('../src/lib/api.ts');
const nativeRequire = createRequire(import.meta.url);
const source = readFileSync(new URL('../electron/main/ipc/session-ipc.ts', import.meta.url), 'utf8');
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const module = { exports: {} };
new Function('require', 'exports', 'module', output)(id => id === '@asterdesk/shared' ? shared : id.startsWith('node:') ? nativeRequire(id) : {}, module.exports, module);
const boundary = { targetUserId: 'target', expectedTailIds: ['target', 'empty'] };
const row = (id, role, content = '') => ({ id, role, content, status: 'complete', createdAt: '2025-05-01T00:00:00Z' });
function mainFixture({ busy = false, pending = 0, fail = false, disposeFail = false } = {}) {
  const calls = [], handlers = new Map();
  let released = 0;
  module.exports.registerSessionIpc({
    registrar: { handle: (name, fn) => handlers.set(name, fn) },
    getHost: () => ({ call: async (method, input) => {
      calls.push([method, input]);
      if (method === 'session.get') return { session: null };
      assert.ok(['session.replaceMessages','session.activateRevision'].includes(method));
      if (!input.withdrawLastUserId) assert.equal(input.messages, undefined, 'no transcript bodies at the Host boundary');
      assert.ok(Buffer.byteLength(JSON.stringify(input)) < 1024);
      if (fail) throw Error('CONFLICT: tail changed');
      return { ok: true };
    } }),
    getSidecar: () => ({ clearProjectInstructionRoot() {}, clearVendorAuthBindings() {}, call: async method => { calls.push([method]); if (disposeFail) throw Error('dispose failed'); } }),
    activeTurns: new Map(busy ? [['s', 'turn']] : []), sessionProjects: new Map(), dataDir: 'unused',
    persistenceOutbox: { flush: async () => calls.push(['flush']), size: () => pending },
    logger: { app() {} }, plugins: { broadcastEvent() {} }, sessionCapabilityContext: async () => ({}), enrichSession: s => s,
    acquireSessionOperation: async () => { calls.push(['lock']); return () => { released++; }; }, stripWinLongPrefix: s => s,
  });
  return { calls, get: input => handlers.get(shared.IPC.invoke.sessionGet)(input), activate: input => handlers.get(shared.IPC.invoke.sessionActivateRevision)(input), released: () => released, invoke: input => handlers.get(shared.IPC.invoke.sessionReplaceMessages)(input) };
}
function rendererFixture(main, { large = false } = {}) {
  // Synthetic in-memory history only; never read user history or write a large fixture.
  const prefix = row('old', 'assistant', large ? 'x'.repeat(65 * 1024 * 1024) : 'old answer');
  const prior = row('prior', 'assistant', 'previous answer'), target = row('target', 'user', 'draft'), empty = row('empty', 'assistant');
  const rows = [prior, target, empty], full = [prefix, ...rows], toasts = [];
  let state = { activeSessionId: 's', sessions: [{ id: 's' }], messages: rows, isRunning: true,
    runningSessions: { s: true }, agentStatuses: { s: { isRunning: true, currentTurnId: 'turn' } }, latestTurnResults: {}, pendingPermissions: [],
    sessionHistory: { s: { messageStart: 500, hasMoreBefore: true } }, retainedTranscripts: { s: rows }, transcriptViews: { s: { messages: rows } }, showToast: message => toasts.push(message) };
  const runtime = { submittedComposerDrafts: new Map([['s', { messageCountBeforeSend: 1, draft: { text: 'draft', fileReferences: [] } }]]),
    cacheSessionTranscript() {}, invalidateSessionTranscript: () => () => true,
    loadFullSessionMessages: async () => { throw Error('unexpected full read'); },
    readTail: async () => full.slice(1) };
  const slice = createTranscriptSlice({ get: () => state, set: update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; }, runtime, flushPendingSessionConfiguration: async () => {} });
  globalThis.window = { piDesktop: { invoke: async (channel, input) => {
    if (channel === shared.IPC.invoke.agentAbort) return { ok: true, data: {} };
    if (channel === shared.IPC.invoke.sessionGet) {
      assert.ok(input.strictHistory && input.messageLimit <= 200 && input.contentLimit > 0);
      return { ok: true, data: { session: { id: 's', messages: await runtime.readTail() } } };
    }
    assert.equal(channel, shared.IPC.invoke.sessionReplaceMessages);
    return { ok: true, data: await main.invoke(input) };
  } } };
  return { slice, runtime, full, toasts, state: () => state, append: message => { state = { ...state, messages: [...state.messages, message] }; } };
}

test('production stop -> API -> Main -> Host sends only bounded identities for >64 MiB kept history', async () => {
  const main = mainFixture(), renderer = rendererFixture(main, { large: true });
  await renderer.slice.abort();
  assert.deepEqual(main.calls.map(([method]) => method), ['lock', 'flush', 'agent.disposeSession', 'session.replaceMessages']);
  assert.deepEqual(main.calls.find(([method]) => method === 'session.replaceMessages')[1], { sessionId: 's', smartStop: boundary });
  assert.equal(renderer.state().composerPrefill.text, 'draft');
  assert.deepEqual(renderer.state().messages.map(message => message.id), ['prior']);
  assert.equal(renderer.state().sessionHistory.s.messageStart, 500);
  assert.equal(main.released(), 1);
  assert.deepEqual(renderer.toasts, []);
});
test('host conflict keeps stopped transcript and does not restore a draft after releasing the stopped runtime', async () => {
  const main = mainFixture({ fail: true }), renderer = rendererFixture(main);
  await renderer.slice.abort();
  assert.equal(renderer.state().composerPrefill, undefined);
  assert.deepEqual(renderer.state().messages.map(message => message.id), ['prior', 'target', 'empty']);
  assert.ok(main.calls.some(([method]) => method === 'agent.disposeSession'));
  assert.equal(main.released(), 1);
  assert.match(renderer.toasts[0], /CONFLICT/);
});
test('new user arriving during the safety read cannot become the stop target', async () => {
  const main = mainFixture(), renderer = rendererFixture(main);
  renderer.runtime.readTail = async () => {
    const late = row('late', 'user', 'new request');
    renderer.append(late);
    return [...renderer.full.slice(1), late];
  };
  await renderer.slice.abort();
  assert.deepEqual(main.calls, []);
  assert.equal(renderer.state().composerPrefill, undefined);
  assert.equal(renderer.state().messages.at(-1).id, 'late');
});
test('late substantive output in durable safety read prevents undo', async () => {
  const main = mainFixture(), renderer = rendererFixture(main);
  renderer.runtime.readTail = async () => [renderer.full[2], { ...renderer.full[3], thinking: 'late reasoning' }];
  await renderer.slice.abort();
  assert.deepEqual(main.calls, []);
  assert.equal(renderer.state().composerPrefill, undefined);
});
test('Main refuses running, undrained, native, and invalid/oversized boundaries without Host mutation', async () => {
  for (const options of [{ busy: true }, { pending: 1 }]) {
    const main = mainFixture(options);
    await assert.rejects(main.invoke({ sessionId: 's', smartStop: boundary }));
    assert.ok(!main.calls.some(([method]) => method.startsWith('session.') || method.startsWith('agent.')));
    assert.equal(main.released(), 1);
  }
  for (const input of [
    { sessionId: 'native-pi:s', smartStop: boundary },
    { sessionId: 's', smartStop: { ...boundary, expectedTailIds: Array(1025).fill('target') } },
    { sessionId: 's', smartStop: { ...boundary, targetUserId: 'x'.repeat(257) } },
    { sessionId: 's', smartStop: { ...boundary, expectedTailIds: ['wrong'] } },
    { sessionId: 's', smartStop: null },
  ]) {
    const main = mainFixture();
    await assert.rejects(main.invoke(input));
    assert.deepEqual(main.calls, []);
  }
});
test('API strips message bodies and guards oversized IDs before invoking IPC', async () => {
  const calls = [];
  globalThis.window = { piDesktop: { invoke: async (...args) => { calls.push(args); return { ok: true, data: {} }; } } };
  await api.replaceSessionMessages('s', [row('body', 'user', 'must not cross')], undefined, { ...boundary, extraBody: 'must not cross' });
  assert.deepEqual(calls, [[shared.IPC.invoke.sessionReplaceMessages, { sessionId: 's', smartStop: boundary }]]);
  assert.throws(() => api.replaceSessionMessages('s', [], undefined, { ...boundary, expectedTailIds: Array(1025).fill('target') }), /oversized/);
  assert.equal(calls.length, 1);
});

test('offline fallback cannot hide a newer user or collaboration row', async () => {
  for (const kind of ['new-user', 'collaboration']) {
    const main = mainFixture(), renderer = rendererFixture(main);
    renderer.runtime.readTail = async () => {
      if (kind === 'new-user') renderer.append(row('late', 'user', 'new request'));
      else renderer.full.find(message => message.id === 'target').sessionMessage = { messageId: 'delivery' };
      throw Error('offline');
    };
    await renderer.slice.abort();
    assert.deepEqual(main.calls, []);
    assert.equal(renderer.state().composerPrefill, undefined);
    assert.ok(renderer.state().messages.some(message => message.id === 'target'));
    if (kind === 'new-user') assert.equal(renderer.state().messages.at(-1).id, 'late');
  }
});
test('even maximally escaped bounded identities remain below 2 MiB', () => {
  const expectedTailIds = Array.from({ length: 1024 }, (_, index) => '\0'.repeat(252) + String(index).padStart(4, '0'));
  const smartStop = shared.validateSmartStopRequest('s', { targetUserId: expectedTailIds[0], expectedTailIds });
  assert.ok(Buffer.byteLength(JSON.stringify({ sessionId: 's', smartStop })) < 2 * 1024 * 1024);
});
test('Main independently strips incidental bodies from smart-stop input', async () => {
  const main = mainFixture();
  await main.invoke({ sessionId: 's', messages: [row('body', 'user', 'must not cross')], smartStop: { ...boundary, extraBody: 'must not cross' } });
  assert.deepEqual(main.calls.find(([method]) => method === 'session.replaceMessages')[1], { sessionId: 's', smartStop: boundary });
});

test('runtime disposal failure leaves history intact and never submits a cut', async () => {
  const main = mainFixture({ disposeFail: true }), renderer = rendererFixture(main);
  await renderer.slice.abort();
  assert.equal(renderer.state().composerPrefill, undefined);
  assert.deepEqual(renderer.state().messages.map(message => message.id), ['prior', 'target', 'empty']);
  assert.ok(!main.calls.some(([method]) => method === 'session.replaceMessages'));
  assert.equal(main.released(), 1);
  assert.match(renderer.toasts[0], /dispose failed/);
});
test('guarded revision and withdrawal serialize against turns, disposal and pending writes', async () => {
  const revision = { sessionId: 's', rootUserId: 'root', expectedRootMessageId: 'current', revisionIndex: 1 };
  for (const options of [{ busy: true }, { pending: 1 }, { disposeFail: true }]) {
    const main = mainFixture(options);
    await assert.rejects(main.activate(revision));
    await assert.rejects(main.invoke({ sessionId: 's', withdrawLastUserId: 'current' }));
    assert.equal(main.released(), 2);
    assert.ok(!main.calls.some(([method]) => method.startsWith('session.')));
  }
  const main = mainFixture();
  await main.activate({ ...revision, prefix: [row('old','user','never sent')] });
  assert.deepEqual(main.calls.at(-1), ['session.activateRevision', revision]);
  assert.equal(main.released(), 1);
});

test('Main preserves the strict byte-bounded tail probe and its physical cursor', async () => {
  const main = mainFixture();
  const input = { id: 's', strictHistory: true, messageLimit: 200, messageBefore: 1000, contentLimit: 4096 };
  await main.get(input);
  assert.deepEqual(main.calls, [['session.get', input]]);
});
