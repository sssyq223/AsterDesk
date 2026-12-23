import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createTranscriptScrollRows, TRANSCRIPT_ROW_LIMIT, TRANSCRIPT_ROW_ID_LIMIT } =
  await import('../src/lib/transcript-scroll-rows.ts');
const { createTranscriptScrollDiagnostics, transcriptScrollDiagnostics } =
  await import('../src/lib/transcript-scroll-diagnostics.ts');
const { createTranscriptScrollRecorder } = await import('../src/lib/transcript-scroll-recorder.ts');
const { withTranscriptDetailDiagnostics, subscribeTranscriptDetailDiagnostics } =
  await import('../src/lib/transcript-detail-diagnostics.ts');

// The external DOM/layout boundary is controlled; selectors match the production
// AssistantTurn / MessageRow / ToolRow markers, not diagnostic internals.
class Element extends EventTarget {
  constructor({ attrs = {}, classes = [], top = 0, height = 0, children = [] } = {}) {
    super(); Object.assign(this, { attrs, classes, top, height, children });
    for (const child of children) child.parent = this;
  }
  getAttribute(name) {
    assert.ok(['data-message-id', 'data-minimap-id', 'data-compaction-id', 'data-row-role'].includes(name));
    return this.attrs[name] ?? null;
  }
  get textContent() { assert.fail('must not read private text'); }
  get className() { assert.fail('must not copy raw classes'); }
  getBoundingClientRect() { return { top: this.top, height: this.height, left: 0, width: 900 }; }
  matches(selector) {
    return selector.split(',').some(s => {
      s = s.trim();
      if (s === '.tool-row:not(.thinking)') return this.classes.includes('tool-row') && !this.classes.includes('thinking');
      if (s === '.prose-chat > *') return this.parent?.classes.includes('prose-chat');
      if (s === '.prose-chat:not(.thinking-prose)') return this.classes.includes('prose-chat') && !this.classes.includes('thinking-prose');
      if (s.startsWith('.')) return s.slice(1).split('.').every(c => this.classes.includes(c));
      if (s === 'details[open]') return this.attrs.tag === 'details' && this.attrs.open === true;
      if (s === 'details:not([open])') return this.attrs.tag === 'details' && !this.attrs.open;
      const match = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(s);
      return Boolean(match && (match[2] === undefined ? match[1] in this.attrs : this.attrs[match[1]] === match[2]));
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  replace(children) { this.children = children; for (const child of children) child.parent = this; }
}
const leaf = (classes, attrs = {}) => new Element({ classes, attrs });
const row = (id, top = 0, height = 100, children = []) => new Element({
  attrs: { 'data-message-id': id, 'data-row-role': 'user' }, classes: ['message-row', 'user'], top, height, children,
});
function snapshots(content) {
  const tracker = createTranscriptScrollRows(), records = [];
  let sequence = 0;
  return { tracker, records, take(phase = 'layout') {
    const start = records.length;
    tracker.capture(content, phase, diff => { records.push({ sequence: ++sequence, ...diff }); return sequence; });
    return records.slice(start);
  } };
}
const flatten = chunks => chunks.flatMap(chunk => chunk.rows);

test('259px growth belongs to the replaced assistant container, not the next user or scrolling', () => {
  const assistant = new Element({ classes: ['message-row', 'assistant'], attrs: {
    'data-minimap-id': 'private-anchor', 'data-row-role': 'assistant' }, height: 300,
    children: [new Element({ attrs: { 'data-message-id': 'private-reply' }, classes: ['assistant-turn-fragment'], height: 100 })] });
  const nextUser = row('private-user', 300, 80);
  const content = new Element({ children: [assistant, nextUser] });
  const h = snapshots(content), first = h.take();
  assert.equal(first[0].baseline, 0); assert.equal(first[0].total, 3); assert.equal(first[0].omitted, 0);
  const initial = flatten(first); assert.equal(initial.length, 3);
  assert.equal(h.take().length, 0);
  const replacement = new Element({ classes: ['message-row', 'assistant'], attrs: { ...assistant.attrs }, height: 558.69,
    children: [new Element({ attrs: { 'data-message-id': 'private-reply' }, classes: ['assistant-turn-fragment'], height: 100 })] });
  nextUser.top = 558.69; content.replace([replacement, nextUser]);
  const after = h.take('detail-after'), changed = flatten(after);
  const culprit = changed.find(r => r.id === initial[0].id);
  assert.equal(culprit.kind, 'assistant'); assert.equal(culprit.change, 'changed');
  assert.ok(Math.abs(culprit.height - culprit.beforeHeight - 258.69) < 1e-8);
  assert.equal(changed.find(r => r.id === initial[2].id).height, 80);
  assert.equal(changed.find(r => r.id === initial[2].id).beforeTop, 300);
  assert.equal(changed.some(r => r.id === initial[1].id), false);
  assert.equal(after[0].baseline, first[0].sequence);
  content.top -= 150; replacement.top -= 150; replacement.children[0].top -= 150; nextUser.top -= 150;
  assert.equal(h.take().length, 0, 'scroll-relative movement is not a document layout change');
  assert.doesNotMatch(JSON.stringify(h.records), /private|message-row|assistant-turn-fragment/);
});

test('reorders, removals, additions and structure-only changes emit deltas with stable numeric IDs', () => {
  const a = row('a'), b = row('b', 100), gone = row('gone', 200);
  const content = new Element({ children: [a, b, gone] }), h = snapshots(content);
  const old = flatten(h.take());
  b.replace([leaf(['prose-chat'], {}), leaf(['thinking-preview-markdown']), leaf(['tool-row']),
    leaf([], { 'aria-expanded': 'true' }), leaf([], { 'aria-expanded': 'false' })]);
  content.replace([b, a, row('new', 200)]);
  const changes = flatten(h.take());
  assert.equal(changes.length, 4);
  const moved = changes.find(r => r.id === old[1].id);
  assert.equal(moved.beforeIndex, 1); assert.equal(moved.index, 0);
  assert.equal(moved.expanded, 1); assert.equal(moved.collapsed, 1); assert.equal(moved.thinking, 1);
  assert.equal(moved.text, 1); assert.equal(moved.tools, 1); assert.equal(moved.parts, 1);
  assert.equal(changes.find(r => r.id === old[2].id).change, 'removed');
  assert.equal(changes.filter(r => r.change === 'added').length, 1);
  assert.ok(changes.every(r => Number.isInteger(r.id) && r.id > 0 && r.change !== 'unchanged'));
  b.replace([]);
  const structure = flatten(h.take());
  assert.equal(structure.length, 1); assert.equal(structure[0].id, moved.id); assert.equal(structure[0].tools, 0);
  assert.equal(structure[0].beforeHeight, structure[0].height);
});

test('first snapshots chunk all rows by 40 and deltas do not silently truncate after row 40', () => {
  const content = new Element({ children: Array.from({ length: 121 }, (_, i) => row(`secret-${i}`, i * 10, 10)) });
  const h = snapshots(content), first = h.take();
  assert.deepEqual(first.map(c => c.rows.length), [40, 40, 40, 1]);
  assert.ok(first.every(c => c.baseline === 0 && c.total === 121 && c.omitted === 0));
  content.children.forEach(r => { r.height += 259; });
  const after = h.take();
  assert.equal(flatten(after).length, 121); assert.ok(after.every(c => c.baseline === first[0].sequence));
  content.children[120].height += 1;
  const tail = h.take();
  assert.equal(tail[0].baseline, after[0].sequence); assert.equal(tail[0].rows.length, 1); assert.equal(tail[0].rows[0].index, 120);
});

test('bounded snapshots report omitted rows, sample beyond the prefix, retain major tail growth and prune identities', () => {
  const content = new Element({ children: Array.from({ length: TRANSCRIPT_ROW_LIMIT + 101 }, (_, i) => row(`private-${i}`, i, 10)) });
  const h = snapshots(content), first = h.take();
  assert.equal(flatten(first).length, TRANSCRIPT_ROW_LIMIT);
  assert.ok(first.every(c => c.total === TRANSCRIPT_ROW_LIMIT + 101 && c.omitted === 101 && c.rows.length <= 40));
  assert.ok(flatten(first).some(r => r.index > TRANSCRIPT_ROW_LIMIT));
  content.children.at(-1).height = 10000;
  assert.ok(flatten(h.take()).some(r => r.index === content.children.length - 1 && r.height === 10000));
  // Distinct batches exceed the strong identity budget; live identities remain stable.
  for (let n = 0; n < 4; n++) {
    content.replace(Array.from({ length: 1500 }, (_, i) => row(`batch-${n}-${i}`, i, 10)));
    h.take();
  }
  const last = content.children.at(-1); last.height++;
  const changed = flatten(h.take()); assert.equal(changed.length, 1); assert.equal(changed[0].change, 'changed');
  assert.ok(TRANSCRIPT_ROW_ID_LIMIT <= 4096);
  content.replace([row('private-0', 0, 10)]);
  const reintroduced = flatten(h.take()).find(r => r.change === 'added');
  assert.notEqual(reintroduced.id, first[0].rows[0].id, 'evicted raw identity is not retained indefinitely');
  h.tracker.reset(); assert.equal(h.take()[0].baseline, 0);
});

test('anonymous nodes and oversized private identifiers remain anonymous and stable for their DOM lifetime', () => {
  const a = new Element({ classes: ['message-row'], height: 10 });
  const b = row('p'.repeat(10000), 10, 20);
  const content = new Element({ children: [a, b] }), h = snapshots(content);
  const initial = flatten(h.take()); a.height++; b.height++;
  assert.deepEqual(flatten(h.take()).map(r => r.id), initial.map(r => r.id));
  assert.equal(h.take().length, 0);
  assert.doesNotMatch(JSON.stringify(h.records), /pppppppppp/);
});

function pane(t, diagnostics = createTranscriptScrollDiagnostics(), sessionId = 'a') {
  const original = { ResizeObserver: globalThis.ResizeObserver, MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle };
  const observers = [];
  class Observer {
    connected = true;
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target, options) { this.options = options; }
    disconnect() { this.connected = false; }
  }
  globalThis.ResizeObserver = Observer; globalThis.MutationObserver = Observer;
  globalThis.getComputedStyle = () => ({ paddingBottom: '0', getPropertyValue: () => '0' });
  const content = new Element({ height: 500, children: [row('private-old', 0, 100)] });
  const scroller = new Element({ height: 400 });
  Object.assign(scroller, { scrollTop: 0, scrollHeight: 500, clientHeight: 400,
    ownerDocument: { defaultView: new EventTarget(), elementFromPoint: () => content.children[0] } });
  let reads = 0;
  const rect = scroller.getBoundingClientRect.bind(scroller);
  scroller.getBoundingClientRect = () => { reads++; return rect(); };
  const state = { sessionId, visible: true, running: false, manual: false, pinned: false, reserve: false, runway: 0, dockPending: false };
  const recorder = createTranscriptScrollRecorder(scroller, content, () => state, diagnostics);
  t.after(() => { try { recorder.dispose(); } finally { Object.assign(globalThis, original); } });
  recorder.connect();
  return { content, scroller, state, diagnostics, recorder, observers, get reads() { return reads; },
    replace() { content.replace([row('private-old', 0, 358.69)]); content.height += 258.69; scroller.scrollHeight += 258.69; } };
}

for (const trigger of ['mutation', 'resize', 'message-layout']) test(`detail notifications capture old DOM synchronously and ${trigger} observes the deferred React commit`, t => {
  const h = pane(t); h.diagnostics.start(['a']);
  const first = h.diagnostics.read().samples.find(s => s.rowDiff?.rows.length);
  // A last-moment DOM change has not reached either observer yet.
  h.content.children[0].height = 110;
  let calls = 0;
  withTranscriptDetailDiagnostics('other', () => calls++, h.diagnostics);
  const count = h.diagnostics.read().samples.length;
  withTranscriptDetailDiagnostics('a', () => {
    calls++;
    const before = h.diagnostics.read().samples.at(-1);
    assert.equal(before.rowDiff.phase, 'detail-before');
    assert.equal(before.rowDiff.rows[0].height, 110);
    assert.equal(before.rowDiff.baseline, first.sequence);
    // Store commits now; React has not committed DOM yet.
  }, h.diagnostics);
  assert.equal(calls, 2);
  const markers = h.diagnostics.read().samples.slice(count);
  assert.deepEqual(markers.map(s => [s.source, s.stage]), [['detail-replace', 'before'], ['detail-replace', 'after']]);
  assert.equal(markers[1].rowDiff.rows.length, 0);
  h.replace();
  if (trigger === 'message-layout') h.recorder.around('message-layout', () => {});
  else h.observers[trigger === 'resize' ? 0 : 1].callback();
  const observed = h.diagnostics.read().samples.find(s => s.sequence > markers[1].sequence && s.rowDiff?.rows.length);
  assert.equal(observed.rowDiff.phase, 'detail-after'); assert.equal(observed.rowDiff.baseline, markers[0].sequence);
  assert.equal(observed.rowDiff.rows[0].beforeHeight, 110); assert.equal(observed.rowDiff.rows[0].height, 358.69);
  assert.equal(observed.rowDiff.rows[0].id, first.rowDiff.rows[0].id);
  assert.doesNotMatch(JSON.stringify(h.diagnostics.read()), /private-old/);
  assert.equal(h.scroller.scrollTop, 0);
  assert.ok(h.observers[1].options.attributeFilter.includes('aria-expanded'));
});

test('disabled, hidden, filtered, stopped and disposed detail paths never measure or retain observers', t => {
  const h = pane(t);
  withTranscriptDetailDiagnostics('a', () => {}, h.diagnostics);
  assert.equal(h.reads, 0); assert.equal(h.observers.length, 0);
  h.diagnostics.start(['b']); withTranscriptDetailDiagnostics('b', () => {}, h.diagnostics);
  assert.equal(h.reads, 0);
  h.state.visible = false; h.diagnostics.start(['a']);
  withTranscriptDetailDiagnostics('a', () => {}, h.diagnostics); h.recorder.capture('message-layout');
  assert.equal(h.reads, 0);
  h.state.visible = true; h.recorder.connect();
  const baseline = h.diagnostics.read().samples.findLast(s => s.rowDiff?.rows.length);
  const beforeOther = h.reads;
  withTranscriptDetailDiagnostics('b', () => {}, { accepts: () => true });
  assert.equal(h.reads, beforeOther);
  h.state.visible = false;
  withTranscriptDetailDiagnostics('a', () => {}, h.diagnostics); h.observers.at(-1).callback();
  assert.equal(h.reads, beforeOther);
  h.diagnostics.stop(); assert.ok(h.observers.every(o => !o.connected));
  h.state.visible = true; h.diagnostics.start(['a']);
  const restarted = h.diagnostics.read().samples.find(s => s.rowDiff?.rows.length);
  assert.equal(restarted.rowDiff.baseline, 0);
  assert.notEqual(restarted.rowDiff.rows[0].id, baseline.rowDiff.rows[0].id);
  h.recorder.dispose(); const reads = h.reads;
  withTranscriptDetailDiagnostics('a', () => {}, h.diagnostics);
  h.observers.forEach(o => o.callback()); h.recorder.connect(); h.recorder.capture('message-layout');
  assert.equal(h.reads, reads); assert.ok(h.observers.every(o => !o.connected));
});

test('replacement bus is internal, opt-in, ordered and preserves action exceptions', () => {
  const d = createTranscriptScrollDiagnostics(), events = [];
  const unsubscribe = subscribeTranscriptDetailDiagnostics(e => events.push(e.stage));
  try {
    withTranscriptDetailDiagnostics('a', () => events.push('disabled'), d);
    assert.deepEqual(events, ['disabled']); d.start(['a']);
    const failure = new Error('expected');
    assert.throws(() => withTranscriptDetailDiagnostics('a', () => { events.push('action'); throw failure; }, d), e => e === failure);
    assert.deepEqual(events, ['disabled', 'before', 'action', 'after']);
  } finally { unsubscribe(); }
});

test('real session detail replacement reaches the recorder before store commit and after deferred layout', async t => {
  // Real store/runtime wiring; only host IPC and browser layout are external fixtures.
  const { IPC } = await import('@asterdesk/shared');
  const { createSessionSlice } = await import('../src/stores/slices/session-slice.ts');
  const { createSessionRuntime } = await import('../src/stores/runtime/session-runtime.ts');
  const { createInitialState } = await import('../src/stores/slices/initial-state.ts');
  const summary = { id: 'a', title: 'fixture', mode: 'agent', source: 'desktop', updatedAt: 'date', messageCount: 1 };
  const cached = [{ id: 'private-old', role: 'user', content: 'private-cache-body', createdAt: 'date', status: 'complete' }];
  let state = { ...createInitialState(), sessions: [summary], restorePendingPlan: async () => {}, acknowledgeSessionOutcome: async () => {} };
  const access = { get: () => state, set: update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; } };
  const runtime = createSessionRuntime(access); runtime.cacheSessionTranscript('a', cached, { messageStart: 0, hasMoreBefore: false });
  const slice = createSessionSlice({ ...access, runtime, decorateSessions: sessions => sessions, rememberSessionCompactions: () => {} });
  let finish;
  const detail = new Promise(resolve => { finish = resolve; });
  const oldWindow = globalThis.window;
  globalThis.window = { piDesktop: { invoke: async channel => {
    if (channel === IPC.invoke.sessionGet) return { ok: true, data: await detail };
    if (channel === IPC.invoke.agentGetStatus) return { ok: true, data: { status: null } };
    if (channel === IPC.invoke.assistantSnapshot) return { ok: true, data: { sessions: [] } };
    throw new Error(`Unexpected fixture IPC: ${channel}`);
  } } };
  t.after(() => { globalThis.window = oldWindow; transcriptScrollDiagnostics.stop(); transcriptScrollDiagnostics.clear(); });
  const h = pane(t, transcriptScrollDiagnostics); transcriptScrollDiagnostics.start(['a']);
  const pending = slice.selectSession('a', { skipModelPin: true });
  assert.equal(state.messages[0].content, 'private-cache-body');
  const durable = [{ ...cached[0], content: 'private-durable-body' }];
  finish({ session: { ...summary, messages: durable } }); await pending;
  const markers = transcriptScrollDiagnostics.read().samples.filter(s => s.source === 'detail-replace');
  assert.deepEqual(markers.map(s => s.stage), ['before', 'after']);
  assert.equal(markers[1].rowDiff.rows.length, 0); assert.equal(state.messages[0].content, 'private-durable-body');
  h.replace(); h.observers[1].callback();
  const observed = transcriptScrollDiagnostics.read().samples.at(-1);
  assert.equal(observed.source, 'mutation'); assert.equal(observed.rowDiff.phase, 'detail-after');
  assert.ok(Math.abs(observed.rowDiff.rows[0].height - observed.rowDiff.rows[0].beforeHeight - 258.69) < 1e-8);
  assert.doesNotMatch(JSON.stringify(transcriptScrollDiagnostics.read()), /private-(cache|durable)-body|private-old/);
});


test('duplicate message markers are distinct anonymous rows instead of overwriting each other', () => {
  const first = row('same', 0, 100), second = row('same', 100, 20);
  const h = snapshots(new Element({ children: [first, second] }));
  const initial = flatten(h.take());
  assert.equal(initial.length, 2); assert.notEqual(initial[0].id, initial[1].id);
  second.height += 259;
  const delta = flatten(h.take());
  assert.equal(delta.length, 1); assert.equal(delta[0].id, initial[1].id); assert.equal(delta[0].beforeHeight, 20);
});

test('synchronous DOM replacement is observed at store after without waiting for an observer', t => {
  const h = pane(t); h.diagnostics.start(['a']);
  withTranscriptDetailDiagnostics('a', () => h.replace(), h.diagnostics);
  const after = h.diagnostics.read().samples.at(-1);
  assert.equal(after.source, 'detail-replace'); assert.equal(after.stage, 'after');
  assert.equal(after.rowDiff.phase, 'detail-after'); assert.equal(after.rowDiff.rows[0].beforeHeight, 100);
  assert.equal(after.rowDiff.rows[0].height, 358.69);
});

test('failing diagnostic listeners do not cancel the replacement or mask its exception', t => {
  const d = createTranscriptScrollDiagnostics(); d.start();
  const warnings = [], oldWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  const unsubscribe = subscribeTranscriptDetailDiagnostics(() => { throw new Error('private diagnostic payload'); });
  t.after(() => { unsubscribe(); console.warn = oldWarn; });
  let calls = 0;
  withTranscriptDetailDiagnostics('a', () => calls++, d);
  const error = new Error('action failed');
  assert.throws(() => withTranscriptDetailDiagnostics('a', () => { calls++; throw error; }, d), e => e === error);
  assert.equal(calls, 2); assert.equal(warnings.length, 4);
  assert.doesNotMatch(JSON.stringify(warnings), /private diagnostic payload/);
});


test('overflow does not mislabel still-mounted rows as removed and preserves structure-only changes outside the prefix', () => {
  const content = new Element({ children: Array.from({ length: TRANSCRIPT_ROW_LIMIT + 101 }, (_, i) => row('cap-' + i, i, 10)) });
  const h = snapshots(content), initial = flatten(h.take());
  assert.equal(h.take().length, 0);
  const tailIndex = initial.findLast(r => r.index > TRANSCRIPT_ROW_LIMIT).index;
  content.children[tailIndex].replace([leaf(['thinking-preview-markdown'])]);
  const delta = flatten(h.take());
  assert.ok(delta.some(r => r.index === tailIndex && r.change === 'changed' && r.thinking === 1));
  assert.equal(delta.some(r => r.change === 'removed'), false);
  // Changing coverage may omit an old sampled row, but it is still mounted.
  content.children[1].height = 10000;
  assert.equal(flatten(h.take()).some(r => r.change === 'removed'), false);
});
