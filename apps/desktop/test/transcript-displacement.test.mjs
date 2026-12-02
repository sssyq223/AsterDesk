import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/lib/transcript-displacement-diagnostics.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture(send, dock) {
  let now = 0, frame, resized, mutated;
  const rows = [], listeners = new Map(), intervals = new Map();
  let documentTop = 100;
  const el = { scrollTop: 0, scrollHeight: 2000, clientHeight: 800, clientWidth: 900,
    getBoundingClientRect: () => ({ top: 0, bottom: 800, width: 900, height: 800 }),
    addEventListener: (n, f) => listeners.set(n, f), removeEventListener: n => listeners.delete(n) };
  const anchor = { dataset: { messageId: '12345678-1234-1234-1234-123456789abc' },
    getBoundingClientRect: () => ({ top: documentTop - el.scrollTop, bottom: documentTop - el.scrollTop + 50, height: 50 }) };
  const content = { offsetHeight: 2000, contains: () => true, querySelectorAll: () => [anchor],
    getBoundingClientRect: () => ({ top: -el.scrollTop }) };
  const document = { visibilityState: 'visible', hasFocus: () => true,
    querySelector: () => dock?.element ?? null,
    addEventListener: (n, f) => listeners.set(n, f), removeEventListener: n => listeners.delete(n) };
  const window = { setInterval: f => { intervals.set(1, f); return 1; }, clearInterval: i => intervals.delete(i),
    addEventListener: (n, f) => listeners.set(n, f), removeEventListener: n => listeners.delete(n) };
  const exports = {};
  vm.runInNewContext(compiled, { exports, crypto: { randomUUID: () => '12345678-1234-1234-1234-123456789abc' },
    performance: { now: () => now }, Date, document, window,
    ResizeObserver: class { constructor(f) { resized = f; } observe() {} disconnect() { resized = null; } },
    MutationObserver: class { constructor(f) { mutated = f; } observe() {} disconnect() { mutated = null; } },
    requestAnimationFrame: f => { frame = f; return 1; }, cancelAnimationFrame: () => { frame = null; },
    getComputedStyle: () => ({ paddingBottom: '100px', getPropertyValue: () => '0' }) });
  const stop = exports.observeTranscriptDisplacement(el, content, '12345678-1234-1234-1234-123456789abc',
    () => ({ loading: false, more: false, count: 2, running: true, older: false }),
    async b => { rows.push(...b.samples); return send?.(b); }, dock?.read);
  return { el, rows, stop, listeners, intervals, document, mutate: records => mutated?.(records), resize: () => resized?.(),
    shift: n => { documentTop += n; }, frame: () => frame,
    tick: t => { now = t; const f = frame; frame = null; f?.(); }, flush: async () => { intervals.get(1)?.(); await new Promise(r => setImmediate(r)); } };
}

test('late up/down layout shifts and scroll movement have distinct evidence', async () => {
  const h = fixture(); h.tick(16); h.tick(200);
  assert.equal(h.frame(), null, 'idle must not keep a frame loop');
  h.tick(12000); h.shift(-25); h.mutate(); h.tick(12016);
  h.shift(25); h.resize(); h.tick(12032);
  h.el.scrollTop = 20; h.listeners.get('scroll')(); h.tick(12048);
  await h.flush();
  const anchors = h.rows.map(r => [r.anchorTop, r.anchorDocumentTop, r.top]);
  assert.ok(anchors.some(([a, d, t]) => a === 75 && d === 75 && t === 0));
  assert.ok(anchors.some(([a, d, t]) => a === 100 && d === 100 && t === 0));
  assert.ok(anchors.some(([a, d, t]) => a === 80 && d === 100 && t === 20));
  assert.equal(h.el.scrollTop, 20, 'recorder never moves content'); h.stop();
});

test('opening baseline precedes first frame and retains a pre-frame down/up reversal', async () => {
  const h = fixture();
  h.shift(32); h.resize();
  h.shift(-32); h.mutate();
  h.tick(16); await h.flush();
  assert.equal(h.rows[0].event, 'start');
  assert.equal(h.rows[0].ms, 0);
  assert.deepEqual(h.rows.slice(0, 3).map(r => r.anchorTop), [100, 132, 100]);
  assert.equal(h.rows.at(-1).event, 'first-frame');
  assert.equal(h.rows.at(-1).anchorTop, 100);
  h.stop();
});

for (const enabled of [false, true]) test(`preload opt-in starts capture synchronously before positioning (${enabled})`, () => {
  const hook = readFileSync(new URL('../src/hooks/use-transcript-scroll-diagnostics.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(hook, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const effects = [], calls = [], exports = {};
  vm.runInNewContext(code, { exports, window: { piDesktop: { scrollDiagnosticsEnabled: enabled } },
    require: name => {
      if (name === 'react') return { useRef: current => ({ current }), useLayoutEffect: fn => effects.push(fn) };
      if (name === '../lib/api') return { api: { scrollDiagnostics: () => { throw Error('async gate must not delay capture'); } } };
      if (name === '../lib/composer-dock-height') return { describeComposerDockHeight: () => ({ revision: 0, owner: '', height: null }) };
      if (name === '../lib/transcript-displacement-diagnostics') return { observeTranscriptDisplacement: () => {
        calls.push('capture'); return () => calls.push('stop');
      } };
      throw Error(name);
    } });
  const options = { sessionId: 'session', paneVisible: true, scrollRef: { current: {} }, contentRef: { current: {} }, state: {} };
  exports.useTranscriptScrollDiagnostics(options);
  const stop = effects.shift()();
  calls.push('position');
  assert.deepEqual(calls, enabled ? ['capture', 'position'] : ['position']);
  stop?.();
  exports.useTranscriptScrollDiagnostics({ ...options, paneVisible: false });
  effects.shift()();
  assert.deepEqual(calls, enabled ? ['capture', 'position', 'stop'] : ['position']);
});

test('hidden documents cancel frame sampling and reveal resumes; disposal detaches all work', async () => {
  const h = fixture(); h.tick(16); await h.flush();
  const before = h.rows.length;
  h.document.visibilityState = 'hidden'; h.listeners.get('visibilitychange')();
  h.mutate(); h.tick(12000); await h.flush(); assert.equal(h.rows.length, before);
  assert.equal(h.frame(), null);
  h.document.visibilityState = 'visible'; h.listeners.get('visibilitychange')(); h.tick(12016); await h.flush();
  assert.ok(h.rows.some(r => r.event === 'reveal-pane'));
  h.stop(); assert.equal(h.listeners.size, 0); assert.equal(h.intervals.size, 0); assert.equal(h.frame(), null);
});

test('blocked sink keeps one in-flight batch and a bounded tail with drops', async () => {
  let release; let calls = 0;
  const h = fixture(() => { calls++; if (calls === 1) return new Promise(r => { release = r; }); });
  for (let i = 0; i < 500; i++) { h.shift(1); h.mutate(); h.tick(i * 16); }
  await h.flush(); assert.equal(calls, 1);
  for (let i = 500; i < 1000; i++) { h.shift(1); h.mutate(); h.tick(i * 16); }
  h.stop(); release(); await new Promise(r => setImmediate(r));
  assert.equal(calls, 2); assert.ok(h.rows.length <= 240); assert.ok(h.rows.at(-1).dropped > 0);
});

 test('disposal does not force layout on a departing session', async () => {
  const h = fixture(); h.tick(16);
  h.el.getBoundingClientRect = () => { throw Error('layout during cleanup'); };
  h.stop(); await h.flush();
  assert.equal(h.rows.at(-1).event, 'end');
  assert.equal(h.rows.at(-1).geometryReused, true);
 });

test('frame fields separate a painted reserve from a moving one', async () => {
  const dockElement = { isConnected: true, children: [
    { getBoundingClientRect: () => ({ height: 46 }) },
    { getBoundingClientRect: () => ({ height: 38 }) }],
    getBoundingClientRect: () => ({ height: 84 }) };
  const publication = { revision: 3, owner: '12345678', height: 135 };
  const h = fixture(undefined, { element: dockElement, read: () => publication });
  h.tick(16); await h.flush();
  const first = h.rows[0];
  assert.equal(first.dockH, 84, 'the dock is measured, not inferred from the reserve');
  assert.equal(first.dockRows, '46,38', 'dock rows are reported so an appearing row is attributable');
  assert.equal(first.dockVar, 135);
  assert.equal(first.dockRev, 3);
  assert.equal(first.dockOwner, '12345678');
  assert.equal(first.dockPub, true, 'this pane session owns the published reserve');
  assert.equal(first.revealed, true);
  assert.equal(first.mut, '');

  // A state that survives three paint attempts is reported once, with the
  // number of frames it survived. "never drawn" and "drawn then moved" cannot
  // be told apart without it.
  h.tick(32); h.tick(48); h.shift(10); h.mutate([{ type: 'childList',
    target: { nodeType: 1, tagName: 'DIV', className: 'composer-progress-row', dataset: {} },
    addedNodes: [], removedNodes: [] }]); h.tick(64);
  await h.flush();
  const moved = h.rows.at(-1);
  assert.ok(moved.frames >= 2, 'frames counts the paints a state survived');
  assert.match(moved.mut, /composer-progress-row/);

  publication.owner = '87654321'; h.shift(5); h.tick(80); await h.flush();
  assert.equal(h.rows.at(-1).dockPub, false, 'another session owning the reserve is visible');
  h.stop();
});
