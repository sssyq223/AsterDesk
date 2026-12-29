import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
const src = fileURLToPath(new URL('../src/', import.meta.url));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const message = id => ({ id, role: 'user', content: id });
const detail = (id, text = id) => ({ session: { id, messages: [message(text)], messageStart: 4, hasMoreBefore: true } });
function fixture() {
  let state = { transcriptViews: {}, retainedTranscripts: {}, runningSessions: {}, agentStatuses: {}, sessionHistory: {}, messages: [] };
  const reads = [], cache = new Map();
  const api = { getSession(id, options) { const request = deferred(); reads.push({ id, options, ...request }); return request.promise; } };
  function load(path) {
    if (cache.has(path)) return cache.get(path);
    const exports = {}; cache.set(path, exports);
    const code = ts.transpileModule(readFileSync(path, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }, fileName: path }).outputText;
    new Function('require', 'exports', code)(id => {
      if (id.endsWith('/api')) return { api };
      if (id === '@asterdesk/shared') return load(resolve(src, '../../../packages/shared/src/index.ts'));
      // Resolve built shared UI modules directly in this CommonJS test harness.
      if (id.startsWith('@asterdesk/chat-ui/')) return createRequire(path)(resolve(src, '../../../packages/chat-ui/dist', `${id.slice('@asterdesk/chat-ui/'.length)}.js`));
      if (!id.startsWith('.')) return createRequire(path)(id);
      const base = resolve(dirname(path), id.replace(/\.js$/, '.ts'));
      const file = [base, base + '.ts', resolve(base, 'index.ts')].find(existsSync);
      assert.ok(file, id); return load(file);
    }, exports);
    return exports;
  }
  const { createSessionRuntime } = load(resolve(src, 'stores/runtime/session-runtime.ts'));
  const runtime = createSessionRuntime({ get: () => state, set: update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; } });
  return { runtime, reads, get: () => state, set: patch => { state = { ...state, ...patch }; } };
}
function absent(runtime, id) {
  assert.equal(runtime.sessionTranscriptCache.has(id), false);
  assert.equal(runtime.sessionHistoryCache.has(id), false);
  assert.equal(runtime.liveSessionTranscripts.has(id), false);
}

test('retirement invalidates outstanding prefetch and paginated detail responses before they publish', async () => {
  const { runtime, reads } = fixture();
  runtime.cacheSessionTranscript('old', [message('cached')], { messageStart: 0, hasMoreBefore: false });
  runtime.liveSessionTranscripts.add('old');
  const prefetch = runtime.loadSessionDetail('old', { conversationLimit: 10, contentLimit: 65536 });
  assert.equal(runtime.loadSessionDetail('old', { conversationLimit: 10, contentLimit: 65536 }), prefetch);
  const page = runtime.loadSessionDetail('old', { messageBefore: 4, messageLimit: 100 });
  runtime.forgetRetiredAssistant('old'); absent(runtime, 'old');
  reads[0].resolve(detail('old', 'late prefetch')); reads[1].resolve(detail('old', 'late page'));
  assert.deepEqual(await prefetch, { session: null }); assert.deepEqual(await page, { session: null });
  absent(runtime, 'old');
  assert.deepEqual(await runtime.loadSessionDetail('old'), { session: null });
  assert.equal(reads.length, 2, 'retired ID never issues another read');
});

test('retiring a full-history read suppresses both cached and noncached result publication', async () => {
  for (const cache of [true, false]) {
    const f = fixture(); const full = f.runtime.loadFullSessionMessages('old', cache);
    f.runtime.forgetRetiredAssistant('old'); f.reads[0].resolve(detail('old', 'late full history'));
    assert.equal(await full, null); absent(f.runtime, 'old');
    assert.equal(await f.runtime.loadFullSessionMessages('old', cache), null); assert.equal(f.reads.length, 1);
  }
});

test('late cache writers and stream projections cannot resurrect retired IDs', () => {
  const f = fixture(); const rows = [message('stale')];
  f.runtime.forgetRetiredAssistant('old'); f.runtime.forgetRetiredAssistant('old');
  f.runtime.cacheSessionTranscript('old', rows, { messageStart: 0, hasMoreBefore: false });
  f.set({ activeSessionId: 'old', messages: rows, runningSessions: { old: true }, retainedTranscripts: { old: rows } });
  f.runtime.syncTranscriptProjection(f.get(), { ...f.get(), messages: [] });
  f.runtime.cacheBackgroundTranscriptEvent({ sessionId: 'old', ts: 1, event: { type: 'message_start', message: message('late') } });
  absent(f.runtime, 'old');
  f.runtime.cacheSessionTranscript('worker', rows); assert.deepEqual(f.runtime.sessionTranscriptCache.get('worker'), rows);
});

test('late retired completion does not clear or disrupt fresh identity inflight deduplication', async () => {
  const { runtime, reads } = fixture();
  const old = runtime.loadSessionDetail('old'); runtime.forgetRetiredAssistant('old');
  const fresh = runtime.loadSessionDetail('fresh');
  reads[0].resolve(detail('old')); await old;
  assert.equal(runtime.loadSessionDetail('fresh'), fresh); assert.equal(reads.length, 2);
  reads[1].resolve(detail('fresh')); await fresh;
  absent(runtime, 'old'); assert.deepEqual(runtime.sessionTranscriptCache.get('fresh'), [message('fresh')]);
});

test('ordinary detail reads deduplicate, retry after rejection, and keep the latest displayed window', async () => {
  const { runtime, reads } = fixture();
  const first = runtime.loadSessionDetail('worker', { conversationLimit: 10 });
  assert.equal(runtime.loadSessionDetail('worker', { conversationLimit: 10 }), first);
  const newer = runtime.loadSessionDetail('worker', { conversationLimit: 20 });
  reads[0].resolve(detail('worker', 'earlier window')); await first;
  assert.equal(runtime.loadSessionDetail('worker', { conversationLimit: 20 }), newer, 'older cleanup leaves newer inflight request intact');
  assert.equal(runtime.sessionTranscriptCache.has('worker'), false);
  reads[1].resolve(detail('worker', 'latest window')); await newer;
  assert.deepEqual(runtime.sessionTranscriptCache.get('worker'), [message('latest window')]);
  const failed = runtime.loadSessionDetail('worker'); const rejection = assert.rejects(failed, /offline/);
  reads[2].reject(Error('offline')); await rejection;
  const retry = runtime.loadSessionDetail('worker'); assert.equal(reads.length, 4);
  reads[3].resolve(detail('worker', 'retry')); await retry;
  assert.deepEqual(runtime.sessionTranscriptCache.get('worker'), [message('retry')]);
});

test('ordinary full-history reads preserve caching and cache=false behavior', async () => {
  const { runtime, reads } = fixture();
  const full = runtime.loadFullSessionMessages('worker'); reads[0].resolve(detail('worker', 'full'));
  assert.deepEqual(await full, [message('full')]);
  assert.deepEqual(runtime.sessionHistoryCache.get('worker'), { messageStart: 0, hasMoreBefore: false });
  const uncached = runtime.loadFullSessionMessages('worker', false); reads[1].resolve(detail('worker', 'export'));
  assert.deepEqual(await uncached, [message('export')]); assert.deepEqual(runtime.sessionTranscriptCache.get('worker'), [message('full')]);
});


test('bounded latest detail saves an existing displayed bridge before trimming the cache', async () => {
  const f = fixture();
  const rows = ['old','answer','prompt','steering','result','latest'].map((id,i)=>({...message(id),createdAt:new Date(i*1000).toISOString(),role:i===1||i===4?'assistant':'user',steering:id==='steering'}));
  const view = {messages:rows.slice(0,2),messageStart:10,hasMoreBefore:true,hasMoreAfter:false,focus:null,loading:null};
  f.set({transcriptViews:{s:view},runningSessions:{s:true}});
  f.runtime.cacheSessionTranscript('s', rows, {messageStart:10,hasMoreBefore:true});
  const request=f.runtime.loadSessionDetail('s',{conversationLimit:10,historyByteBudget:512*1024,historyRecordBudget:256});
  f.reads[0].resolve({session:{id:'s',messages:rows.slice(5),messageStart:15,hasMoreBefore:true}});await request;
  assert.deepEqual(f.runtime.sessionTranscriptCache.get('s').map(m=>m.id),['latest']);
  assert.deepEqual(f.get().transcriptViews.s.messages.map(m=>m.id),rows.map(m=>m.id));
  assert.equal(f.get().transcriptViews.s.messageStart,10);
  const saved=f.get().transcriptViews.s;
  f.runtime.cacheSessionTranscript('s',[],{messageStart:15,hasMoreBefore:true});
  assert.equal(f.get().transcriptViews.s,saved,'same-position deletion is not a page bridge');
});


test('first bridge is restricted to displayed panes with a known advancing physical window', () => {
  const rows = [
    { ...message('oldAI'), role: 'assistant', status: 'complete' },
    message('currentUser'),
    { ...message('stream'), role: 'assistant', status: 'streaming' },
  ];
  for (const mode of ['active', 'retained', 'unseen', 'evicted', 'unknown-window', 'unwindowed', 'same-start', 'closed', 'rewritten']) {
    const f = fixture();
    f.set({
      activeSessionId: mode === 'active' ? 's' : 'other',
      messages: mode === 'active' ? rows : [],
      retainedSessionIds: ['retained', 'unknown-window', 'unwindowed', 'same-start', 'closed', 'rewritten'].includes(mode) ? ['s'] : [],
      retainedTranscripts: mode === 'unseen' ? {} : { s: rows },
      sessionHistory: mode === 'unknown-window' ? {} : { s: { messageStart: 40, hasMoreBefore: true } },
    });
    f.runtime.cacheSessionTranscript('s', rows, { messageStart: 40, hasMoreBefore: true });
    const next = mode === 'rewritten' ? [{ ...rows[1], activeRevision: 1 }, rows[2]] : rows.slice(1);
    f.runtime.cacheSessionTranscript('s', next, mode === 'unwindowed' ? undefined : {
      messageStart: mode === 'same-start' ? 40 : 41, hasMoreBefore: mode !== 'closed',
    });
    if (mode === 'active' || mode === 'retained') {
      assert.deepEqual(f.get().transcriptViews.s.messages, rows.slice(0, 2), mode);
      assert.equal(f.get().transcriptViews.s.messageStart, 40);
    } else assert.equal(f.get().transcriptViews.s, undefined, mode);
    assert.deepEqual(f.runtime.sessionTranscriptCache.get('s'), next, 'view retention must not enlarge the canonical cache');
  }
});


test('review: background completion supplies the payload of a retiring displayed prefix', () => {
  const f = fixture();
  const partial = { ...message('answer'), role: 'assistant', status: 'streaming', content: 'partial' };
  const prompt = message('next-user');
  const rows = [partial, prompt];
  const window = { messageStart: 40, hasMoreBefore: true };
  f.set({ activeSessionId: 'other', retainedSessionIds: ['s'], retainedTranscripts: { s: rows }, sessionHistory: { s: window } });
  f.runtime.cacheSessionTranscript('s', rows, window);
  const complete = { ...partial, status: 'complete', content: 'partial plus final output' };
  f.runtime.cacheBackgroundTranscriptEvent({ sessionId: 's', ts: 1, event: { type: 'message_end', message: complete } });
  assert.equal(f.get().retainedTranscripts.s[0], partial, 'retained pane has not received the background payload');
  assert.equal(f.runtime.sessionTranscriptCache.get('s')[0].content, complete.content);
  f.runtime.cacheSessionTranscript('s', [prompt], { messageStart: 60, hasMoreBefore: true });
  assert.equal(f.get().transcriptViews.s.messages[0].content, complete.content);
  assert.equal(f.get().transcriptViews.s.messages[0].status, 'complete');
  assert.equal(f.get().transcriptViews.s.messageStart, 40);
  assert.deepEqual(f.runtime.sessionTranscriptCache.get('s'), [prompt]);
});


for (const disposition of ['open', 'closed', 'changed-target']) {
  test(`SideAsk bounded read cannot replace a completed newer child turn (${disposition})`, async () => {
    const f = fixture();
    const parentRows = [message('parent')];
    const original = [message('earlier-child-prompt')];
    const otherRows = [message('other-child')];
    f.set({ activeSessionId: 'parent', messages: parentRows, retainedSessionIds: [],
      sideAskPanelTarget: { parentId: 'parent', childId: 'child' } });
    f.runtime.cacheSessionTranscript('child', original, { messageStart: 4, hasMoreBefore: true });
    const pending = f.runtime.loadSessionDetail('child', { conversationLimit: 10, contentLimit: 65536 });
    assert.equal(f.reads.length, 1);

    f.set({ runningSessions: { child: true } });
    f.runtime.insertOptimisticUserMessage('child', message('follow-up'));
    const answer = { ...message('new-answer'), role: 'assistant', content: 'new completed answer', status: 'complete' };
    f.runtime.cacheBackgroundTranscriptEvent({ sessionId: 'child', ts: 1,
      event: { type: 'message_start', message: { ...answer, content: '', status: 'streaming' } } });
    f.runtime.cacheBackgroundTranscriptEvent({ sessionId: 'child', ts: 2,
      event: { type: 'message_end', message: answer } });
    f.set({ runningSessions: { child: false }, agentStatuses: { child: { isRunning: false } } });
    const completed = f.runtime.sessionTranscriptCache.get('child');
    assert.deepEqual(completed.map(row => row.id), ['earlier-child-prompt', 'follow-up', 'new-answer']);
    assert.equal(completed.at(-1).content, answer.content);
    assert.deepEqual(f.get().retainedTranscripts.child, completed);

    if (disposition === 'closed') f.set({ sideAskPanelTarget: null });
    if (disposition === 'changed-target') {
      f.set({ sideAskPanelTarget: { parentId: 'parent', childId: 'other-child' } });
      f.runtime.cacheSessionTranscript('other-child', otherRows);
    }
    const target = f.get().sideAskPanelTarget;
    f.reads[0].resolve({ session: { id: 'child', messages: original, messageStart: 4, hasMoreBefore: true } });
    assert.deepEqual(await pending, { session: null, superseded: true });
    assert.deepEqual(f.runtime.sessionTranscriptCache.get('child'), completed);
    assert.deepEqual(f.get().retainedTranscripts.child, completed);
    assert.equal(f.get().sideAskPanelTarget, target);
    assert.equal(f.get().activeSessionId, 'parent');
    assert.equal(f.get().messages, parentRows);
    if (disposition === 'changed-target') {
      assert.deepEqual(f.get().retainedTranscripts['other-child'], otherRows);
      assert.deepEqual(f.runtime.sessionTranscriptCache.get('other-child'), otherRows);
    }
  });
}
