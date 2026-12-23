import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createTranscriptScrollDiagnostics } = await import('../src/lib/transcript-scroll-diagnostics.ts');
const { createTranscriptScrollRecorder } = await import('../src/lib/transcript-scroll-recorder.ts');

const state = (patch = {}) => ({ sessionId: 'a', visible: true, running: true,
  manual: false, pinned: true, reserve: false, runway: 0, dockPending: false, ...patch });
const geometry = (patch = {}) => ({ scrollTop: 200, scrollHeight: 1000, clientHeight: 800,
  contentHeight: 1000, paddingBottom: 120, dockHeight: 100,
  anchorTop: 50, anchorDocumentTop: 250, anchorSerial: 1, ...patch });

test('disabled, filtered and hidden capture never measures layout', () => {
  const d = createTranscriptScrollDiagnostics();
  const noMeasure = () => assert.fail('unexpected layout read');
  d.record('automatic', 'before', state(), noMeasure);
  assert.deepEqual(d.read(), { enabled: false, dropped: 0, samples: [] });
  d.start(['b']);
  d.record('automatic', 'before', state(), noMeasure);
  assert.equal(d.read().samples.length, 0);
  d.start(['a']);
  d.record('pane-visibility', 'event', state({ visible: false }), noMeasure);
  assert.equal(d.read().samples.length, 1);
  assert.equal(d.read().samples[0].scrollHeight, undefined);
  d.stop();
  d.record('automatic', 'after', state(), noMeasure);
  assert.equal(d.read().samples.length, 1);
});

test('buffer is bounded, detached on read and allowlisted rather than copying payloads', () => {
  const d = createTranscriptScrollDiagnostics(); d.start();
  for (let i = 0; i < 1004; i++) d.record('native-scroll', 'event', state({ content: 'private' }),
    () => geometry({ scrollTop: i, text: 'private', path: 'secret' }));
  const result = d.read();
  assert.equal(result.samples.length, 1000); assert.equal(result.dropped, 4);
  assert.equal(result.samples[0].scrollTop, 4);
  assert.equal(result.samples.at(-1).sequence, 1004);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  result.samples[0].scrollTop = -1;
  assert.equal(d.read().samples[0].scrollTop, 4);
  d.clear(); assert.equal(d.read().samples.length, 0); assert.equal(d.read().dropped, 0);
  assert.equal(d.read().enabled, true);
});

test('session filters reject malformed input without enabling recording', () => {
  const d = createTranscriptScrollDiagnostics();
  for (const input of [null, 'a', [''], [1], ['x'.repeat(129)], Array(25).fill('a')]) {
    assert.throws(() => d.start(input), TypeError);
    assert.equal(d.read().enabled, false);
  }
});

function fixture(t) {
  const old = { ResizeObserver: globalThis.ResizeObserver, MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle };
  t.after(() => Object.assign(globalThis, old));
  const observers = [];
  class Observer {
    connected = true;
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() { this.connected = false; }
  }
  globalThis.ResizeObserver = Observer; globalThis.MutationObserver = Observer;
  globalThis.getComputedStyle = () => ({ paddingBottom: '120px', getPropertyValue: () => '100px' });
  const d = createTranscriptScrollDiagnostics();
  const view = new EventTarget(); const scroller = new EventTarget();
  const layout = { offset: 200, shift: 0, height: 1000, reads: 0 };
  const anchor = { getBoundingClientRect: () => ({ top: 250 - layout.offset + layout.shift }) };
  Object.assign(scroller, {
    scrollTop: 200, scrollHeight: 1000, clientHeight: 800,
    getBoundingClientRect: () => { layout.reads++; return { top: 0, left: 0, width: 900, height: 800 }; },
    ownerDocument: { defaultView: view, elementFromPoint: () => ({ closest: () => anchor }) },
  });
  const content = { contains: node => node === anchor,
    querySelectorAll: () => [], getBoundingClientRect: () => ({ top: 0, height: layout.height }) };
  let current = state();
  const make = () => createTranscriptScrollRecorder(scroller, content, () => current, d);
  return { d, observers, scroller, content, layout, make, view, set: patch => { current = { ...current, ...patch }; } };
}

test('opt-in captures a down/up reversal synchronously and distinguishes layout from scroll', t => {
  const h = fixture(t); const r = h.make(); r.connect();
  assert.equal(h.layout.reads, 0); assert.equal(h.observers.length, 0);
  h.d.start(['a']);
  r.around('reveal-frame', () => { h.scroller.scrollTop += 32; h.layout.offset += 32; });
  r.around('composer-layout', () => { h.scroller.scrollTop -= 32; h.layout.offset -= 32; });
  h.layout.shift = 24; h.layout.height += 24;
  h.observers[0].callback();
  const rows = h.d.read().samples;
  assert.deepEqual(rows.filter(s => s.stage === 'after').map(s => s.scrollTop), [232, 200]);
  assert.deepEqual(rows.filter(s => s.stage === 'after').map(s => s.anchorDocumentTop), [250, 250]);
  assert.equal(rows.at(-1).anchorDocumentTop, 274);
  assert.equal(new Set(rows.map(s => s.anchorSerial)).size, 1);
  assert.equal(rows.at(-1).source, 'resize');
  r.dispose();
});

test('hide, reveal, filter changes, stop and disposal release observers and event listeners', t => {
  const h = fixture(t); let r = h.make(); r.connect(); h.d.start(['a']);
  h.set({ visible: false }); r.dispose();
  r = h.make(); r.connect();
  assert.ok(h.observers.every(o => !o.connected));
  const reads = h.layout.reads;
  h.scroller.dispatchEvent(new Event('scroll')); h.view.dispatchEvent(new Event('asterdesk:composer-layout'));
  assert.equal(h.layout.reads, reads);
  h.set({ visible: true }); r.dispose(); r = h.make(); r.connect();
  assert.ok(h.observers.some(o => o.connected));
  h.d.start(['b']); assert.ok(h.observers.every(o => !o.connected));
  h.d.start(['a']);
  h.scroller.dispatchEvent(new Event('wheel'));
  assert.equal(h.d.read().samples.at(-1).source, 'reader-input');
  h.d.stop(); assert.ok(h.observers.every(o => !o.connected));
  const stopped = h.d.read().samples.length;
  h.scroller.dispatchEvent(new Event('scroll'));
  assert.equal(h.d.read().samples.length, stopped);
  r.dispose(); h.d.start();
  assert.ok(h.observers.every(o => !o.connected));
});

test('diagnostic wrappers execute the action once and preserve failure semantics', t => {
  const h = fixture(t); const r = h.make(); r.connect();
  let calls = 0;
  r.around('automatic', () => calls++);
  h.d.start();
  const failure = new Error('expected action failure');
  assert.throws(() => r.around('automatic', () => { calls++; throw failure; }), error => error === failure);
  assert.equal(calls, 2);
  assert.equal(h.d.read().samples.at(-1).stage, 'after');
  r.dispose();
});

test('rowDiff uses a nested scalar allowlist and detaches reads, inputs and each record subscriber', () => {
  const d = createTranscriptScrollDiagnostics(); d.start();
  let observed;
  d.subscribeRecords(sample => { sample.rowDiff.rows[0].height = 999; sample.rowDiff.rows.push({ private: 'secret' }); });
  d.subscribeRecords(sample => { observed = sample; });
  const diff = { phase: 'detail-after', baseline: 0, total: 1, omitted: 0, raw: 'private-body', rows: [{
    id: 7, kind: 'assistant', change: 'changed', index: 0, beforeIndex: 1, height: 359, beforeHeight: 100,
    top: -20, beforeTop: -30, blocks: 3, parts: 2, text: 2, thinking: 1, tools: 0, expanded: 1, collapsed: 0,
    messageId: 'secret-id', content: 'private-body', className: 'secret-class', path: 'private-path', url: 'private-url',
  }] };
  const sequence = d.record('detail-replace', 'after', state(), () => geometry(), diff);
  assert.equal(sequence, 1); assert.equal(observed.rowDiff.rows[0].height, 359); assert.equal(observed.rowDiff.rows.length, 1);
  diff.rows[0].height = -1; diff.rows.length = 0; observed.rowDiff.rows[0].height = 777;
  const first = d.read(); assert.equal(first.samples[0].rowDiff.rows[0].height, 359);
  assert.doesNotMatch(JSON.stringify(first), /private|secret|messageId|className|"content"|"path"|"url"|"raw"/);
  first.samples[0].rowDiff.rows[0].height = 1; first.samples[0].rowDiff.rows.length = 0;
  assert.equal(d.read().samples[0].rowDiff.rows[0].height, 359);
});

test('rowDiff drops invalid scalars and enum payloads, bounds rows, reports overflow, and never copies hidden rows', () => {
  const d = createTranscriptScrollDiagnostics(); d.start();
  const diff = { phase: 'layout', baseline: 0, total: 60, omitted: 2, rows: Array.from({ length: 50 }, (_, i) => ({
    id: i + 1, kind: 'tool', change: 'added', index: i, top: -10, height: NaN, beforeHeight: -1,
    text: 'private-body', blocks: Infinity, parts: 1.5, expanded: -1,
  })) };
  d.record('mutation', 'event', state(), () => geometry(), diff);
  const result = d.read().samples[0].rowDiff;
  assert.equal(result.rows.length, 40); assert.equal(result.omitted, 12);
  assert.deepEqual(result.rows[0], { id: 1, kind: 'tool', change: 'added', index: 0, top: -10 });
  diff.rows[0].kind = 'private-body'; diff.rows[1].id = 'secret-id';
  d.record('mutation', 'event', state(), () => geometry(), diff);
  assert.equal(d.read().samples.at(-1).rowDiff.rows.length, 38);
  assert.doesNotMatch(JSON.stringify(d.read()), /private|secret/);
  d.record('mutation', 'event', state({ visible: false }), () => assert.fail('hidden measurement'), diff);
  assert.equal(d.read().samples.at(-1).rowDiff, undefined);
  d.record('mutation', 'event', state(), () => geometry(), { ...diff, phase: 'private-body' });
  assert.equal(d.read().samples.at(-1).rowDiff, undefined);
});
