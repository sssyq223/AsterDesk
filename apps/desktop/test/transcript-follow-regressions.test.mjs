import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const geometry = await import('../src/lib/transcript-scroll.ts');
const { animateSubmittedScroll } = await import('../src/lib/submitted-turn-scroll.ts');
const source = readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('scroll.ts', source, ts.ScriptTarget.Latest, true);

// Execute the production callbacks together: native scroll, input, placement,
// automatic owner, and ResizeObserver all share refs just as the hook does.
function extract(name, deps) {
  let expression;
  function visit(n) {
    if (name !== 'observer' && ts.isVariableDeclaration(n) && n.name.getText(ast) === name) expression = n.initializer.arguments[0];
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) expression = n;
    if (ts.isBinaryExpression(n) && n.left.getText(ast) === name) expression = n.right;
    if (name === 'observer' && ts.isNewExpression(n) && n.expression.getText(ast) === 'ResizeObserver') expression = n.arguments[0];
    if (name.startsWith('effect:') && ts.isCallExpression(n) && n.expression.getText(ast) === 'useLayoutEffect' && n.arguments[0]?.getText(ast).includes(name.slice(7))) expression = n.arguments[0];
    ts.forEachChild(n, visit);
  }
  visit(ast);
  assert.ok(expression, name);
  const code = ts.transpileModule(`const run = ${expression.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(deps), `${code}; return run;`)(...Object.values(deps));
}

/**
 * One synthetic composer dock: the publication channel, the readiness query and
 * the committed dock a fallback may still measure. `publish()` is the composer's
 * side of the contract (draft restored, editor resized, this session's final
 * height sent); a pane's wait must not place anything before it.
 */
function dockChannel({ published = ['session-a'], mounted = true, measuredHeight = 135 } = {}) {
  const sessions = new Set(published);
  const waiters = new Map();
  let id = 0;
  return {
    isComposerDockHeightPublished: (session) => Boolean(session) && sessions.has(session),
    isComposerDockMounted: () => mounted,
    waitForComposerDockHeight: (session, run) => {
      const key = ++id;
      waiters.set(key, { session, run });
      return () => waiters.delete(key);
    },
    syncComposerDockHeightFromDom: () => (measuredHeight === null
      ? { measured: false, changed: false, height: null }
      : { measured: true, changed: false, height: measuredHeight }),
    applyRememberedComposerDockHeight: () => ({ measured: false, changed: false, height: null }),
    publish(session) {
      sessions.add(session);
      for (const [key, waiter] of [...waiters]) {
        if (waiter.session !== session) continue;
        waiters.delete(key);
        waiter.run();
      }
    },
    pending: () => waiters.size,
  };
}


function harness({ reserve = false, runway = 0, reducedMotion = true, readingWindow = false, dock: dockOptions } = {}) {
  const layout = { body: 1200, inset: 216, runway, rowTop: 1000, viewportTop: 46, contentTop: 0 };
  const writes = [];
  const jumps = [];
  const frames = new Map();
  let frameId = 0;
  let disclosure = false;
  const ref = (current) => ({ current });
  const dock = dockChannel(dockOptions);
  const el = {
    scrollTop: 616, clientHeight: 800, clientWidth: 900,
    get scrollHeight() { return Math.max(this.clientHeight, Math.ceil(layout.body + layout.inset + layout.runway)); },
    getBoundingClientRect: () => ({ top: layout.viewportTop }),
    scrollTo({ top }) {
      this.scrollTop = Math.min(Math.max(0, top), this.scrollHeight - this.clientHeight);
      writes.push(this.scrollTop);
    },
  };
  const promptRow = { getBoundingClientRect: () => ({ top: layout.viewportTop + layout.rowTop - el.scrollTop }) };
  const earlierRow = { getBoundingClientRect: () => ({ top: layout.viewportTop - el.scrollTop }) };
  const content = {
    getBoundingClientRect: () => ({
      height: layout.body + layout.inset + layout.runway,
      bottom: layout.viewportTop + layout.contentTop + layout.body + layout.inset + layout.runway - el.scrollTop,
    }),
    querySelector: () => promptRow,
    querySelectorAll: () => [earlierRow, promptRow],
    style: {
      setProperty: (_, value) => { layout.runway = Number.parseFloat(value); },
      removeProperty: key => { if (key === "--submitted-turn-runway") layout.runway = 0; },
    },
  };
  let automatic;
  const deps = {
    ...geometry, historyPageHead: 'u', hasMoreBefore: false, alignTranscriptTail: () => {},
    disableSubmittedRunway: false, traceScroll: (_source, action) => action(),
    animateSubmittedScroll: (opts) => animateSubmittedScroll({ ...opts, requestFrame: fn => { frames.set(++frameId, fn); return frameId; }, cancelFrame: id => frames.delete(id) }),
    // A synthetic composer dock: one publisher, one publication channel, and a
    // committed dock that can still be measured. The default publishes the
    // pane's own session, so a legacy test sees an already ready dock.
    isComposerDockHeightPublished: dock.isComposerDockHeightPublished,
    isComposerDockMounted: dock.isComposerDockMounted,
    waitForComposerDockHeight: dock.waitForComposerDockHeight,
    syncComposerDockHeightFromDom: dock.syncComposerDockHeightFromDom,
    applyRememberedComposerDockHeight: dock.applyRememberedComposerDockHeight,
    dockHeightPendingRef: ref(null),
    dockWaitRef: ref(null),
    disclosureResumeRef: ref(null),
    mountVisibleRef: ref(true),
    settledHistoryAnchorRef: ref(null),
    sessionId: 'session-a',
    paneVisible: true, paneVisibleRef: ref(true), readingWindow,
    scrollRef: ref(el), contentRef: ref(content),
    userReleasedFollowRef: ref(false), pinnedRef: ref(!reserve),
    submittedTurnActiveRef: ref(reserve), submittedTurnRunwayRef: ref(runway),
    submittedTopSpaceRef: ref(null),
    submittedTurnReadingPositionRef: ref(false),
    submittedTurnAnchorOffsetRef: ref(undefined), submittedMotionRef: ref(null), bottomMotionRef: ref(null), submittedMotionStartedRef: ref(false),
    followLayoutRef: ref(null), layoutHeldRef: ref(false), followFrameRef: ref(0),
    lastScrollTopRef: ref(el.scrollTop), lastLaidOutScrollTopRef: ref(el.scrollTop), lastScrollGestureAtRef: ref(-Infinity),
    historyLoadRef: ref(null), historyAnchorRef: ref(null), settledHistoryAnchorRef: ref(null),
    messages: [{ role: 'user', id: 'u' }],
    getComputedStyle: () => ({
      paddingBottom: String(layout.inset + layout.runway),
      getPropertyValue: key => key === '--submitted-turn-runway' ? String(layout.runway) : '',
    }),
    CSS: { escape: (s) => s }, window: { matchMedia: () => ({ matches: reducedMotion }) },
    requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id),
    setShowJump: (v) => jumps.push(v),
    restoreDisclosureAnchor: () => disclosure,
    releaseTitle: () => { disclosure = false; },
    isDisclosureAnchorHeld: () => disclosure,
    captureHistoryAnchor: () => null, restoreHistoryAnchor: () => {}, reachTop: () => {},
    readScrollInputContext: (event) => ({ key: event.key, pointerOnScrollSurface: true }),
    scrollToBottom: (...args) => automatic(...args),
  };
  deps.meaningfulDistanceFromBottom = extract('meaningfulDistanceFromBottom', deps);
  deps.releaseDisclosureAnchor = extract('releaseDisclosureAnchor', deps);
  for (const name of ['recordScrollPosition', 'cancelBottomMotion', 'cancelSubmittedMotion', 'clearSubmittedTurnRunway', 'retainSubmittedReadingPosition', 'cancelFollowScroll', 'refreshJumpVisibility', 'writeBottom', 'positionSubmittedTurn', 'followScrollNow', 'scheduleFollowScroll', 'placeOnComposerDockHeight']) {
    deps[name] = extract(name, deps);
  }
  automatic = extract('automaticScrollRef.current', deps);
  const scroll = extract('handleScroll', deps);
  const input = extract('markScrollGesture', deps);
  const jump = extract('jumpToLatest', deps);
  const observe = extract('observer', { ...deps, content, scroller: el });
  return {
    deps, layout, el, writes, jumps, dock, run: automatic, scroll, input, observe, jump,
    setDisclosure: (value) => { disclosure = value; },
    frame(now = 0) { const pending = [...frames.values()]; frames.clear(); pending.forEach((fn) => fn(now)); },
  };
}

// Replay the production visibility effects, including React's cleanup-before-
// setup order. Hidden geometry deliberately collapses to zero, as retained DOM
// does under content-visibility; callbacks are rebound with each render's props.
function retainedHarness(options) {
  const h = harness(options);
  const { deps, el } = h;
  deps.presentingTurn = true;
  deps.isRunning = true;
  deps.wasPaneVisibleRef = { current: true };
  deps.retainedScrollTopRef = { current: null };
  const content = deps.contentRef.current;
  const contentRect = content.getBoundingClientRect;
  const scrollHeight = Object.getOwnPropertyDescriptor(el, 'scrollHeight').get;
  content.getBoundingClientRect = () => deps.paneVisible ? contentRect() : { height: 0, bottom: 0 };
  Object.defineProperty(el, 'scrollHeight', { get: () => deps.paneVisible ? scrollHeight.call(el) : 0 });
  let automatic;
  deps.scrollToBottom = (...args) => automatic(...args);
  function render() {
    deps.positionSubmittedTurn = extract('positionSubmittedTurn', deps);
    deps.placeOnComposerDockHeight = extract('placeOnComposerDockHeight', deps);
    automatic = extract('automaticScrollRef.current', deps);
  }
  render();
  const effect = marker => extract(`effect:${marker}`, deps)();
  const cleanupEffects = [
    '() => () => cancelSubmittedMotion()',
    '() => () => cancelBottomMotion()',
    'let remaining = 2',
  ];
  let cleanups = cleanupEffects.map(effect);
  return {
    ...h,
    run: (...args) => automatic(...args),
    setVisible(visible) {
      deps.paneVisible = visible;
      deps.paneVisibleRef.current = visible;
      el.clientHeight = visible ? 800 : 0;
      el.clientWidth = visible ? 900 : 0;
      if (!visible) el.scrollTop = 0;
      cleanups.forEach(cleanup => cleanup?.());
      render();
      effect('const becameHidden =');
      cleanups = cleanupEffects.map(effect);
    },
    complete() {
      deps.presentingTurn = false;
      deps.isRunning = false;
      render();
    },
  };
}

test('running revisit retains the submitted anchor and recalculates remaining runway', () => {
  const h = retainedHarness({ reserve: true }); h.run();
  const offset = h.layout.rowTop - h.el.scrollTop;
  const runway = h.layout.runway;
  h.setVisible(false);
  h.layout.body += 90; h.layout.rowTop += 40;
  h.run(); h.observe(); h.frame();
  assert.equal(h.layout.runway, runway, 'hidden zero geometry must not consume reserve');
  h.setVisible(true); h.frame(); h.frame();
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  assert.equal(h.deps.pinnedRef.current, false);
  assert.ok(Math.abs(h.layout.rowTop - h.el.scrollTop - offset) < 0.001);
  assert.ok(Math.abs(h.layout.runway - (runway - 50)) < 0.001);
});

test('a reveal waits for this session dock publication before releasing the submitted runway', () => {
  const h = retainedHarness({ reserve: true, dock: { published: [] } });
  h.run();
  assert.ok(h.layout.runway > 0);
  h.setVisible(false);
  h.layout.body += 90; h.layout.rowTop += 40;
  const writes = h.writes.length;
  // The reveal commit runs before the composer restored this session's draft and
  // resized its editor, so the dock still carries the departing reserve.
  h.setVisible(true);
  assert.equal(h.dock.pending(), 1, 'the reveal registers for this session');
  assert.equal(h.deps.dockHeightPendingRef.current, 'session-a');
  assert.equal(h.writes.length, writes, 'no placement against transitional geometry');
  assert.equal(h.deps.submittedTurnActiveRef.current, true, 'the submitted runway is kept');
  // A dock reconcile and a streamed token while the dock is still transitional
  // may not place either: the reserve would be measured on the wrong box.
  h.run(); h.observe();
  assert.equal(h.writes.length, writes);
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  // Same commit, later layout effect: the composer publishes this session's
  // final dock height and the reveal places from it.
  h.dock.publish('session-a');
  assert.equal(h.deps.dockHeightPendingRef.current, null, 'the wait ends with the publication');
  assert.ok(h.writes.length > writes, 'placement runs from the publication');
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
});

test('the first layout of a pane waits for its own dock before settling', () => {
  const h = harness({ dock: { published: [] } });
  const writes = h.writes.length;
  extract('effect:dockWaitRef, scrollToBottom);', h.deps)();
  assert.equal(h.dock.pending(), 1);
  assert.equal(h.deps.dockHeightPendingRef.current, 'session-a');
  assert.equal(h.writes.length, writes, 'no settle against the departing reserve');
  h.dock.publish('session-a');
  assert.equal(h.deps.dockHeightPendingRef.current, null);
  assert.ok(h.writes.length > writes, 'the first layout settles after the publication');
});

test('a pane whose dock never publishes places from the committed dock one frame later', () => {
  const h = retainedHarness({ reserve: true, dock: { published: [], measuredHeight: 135 } });
  h.run();
  h.setVisible(false); h.layout.body += 90;
  const writes = h.writes.length;
  h.setVisible(true);
  assert.equal(h.writes.length, writes);
  // Bounded escape: a cold switch can keep the dock on another session, so no
  // publication for this one may ever arrive. Every layout effect of the
  // revealing commit has run by the next frame, which makes the dock final.
  h.frame();
  assert.equal(h.deps.dockHeightPendingRef.current, null);
  assert.equal(h.dock.pending(), 0);
  assert.ok(h.writes.length > writes, 'placement still happens without a publication');
});

test('a dock that is not mounted at all never delays the first layout', () => {
  const h = harness({ dock: { published: [], mounted: false } });
  const writes = h.writes.length;
  extract('effect:dockWaitRef, scrollToBottom);', h.deps)();
  assert.equal(h.dock.pending(), 0, 'an embedded transcript has no dock to wait for');
  assert.equal(h.deps.dockHeightPendingRef.current, null);
  assert.ok(h.writes.length > writes);
});

test('hidden body growth exhausting runway hands running revisit to natural follow', () => {
  const h = retainedHarness({ reserve: true }); h.run();
  h.setVisible(false); h.layout.body += 600;
  h.run(); h.observe(); h.frame();
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  h.setVisible(true); h.frame();
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.equal(h.layout.runway, 0);
  assert.equal(h.deps.pinnedRef.current, true);
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  h.layout.body += 50; h.run();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('revisiting after a disclosure restores follow or the remaining answer space', () => {
  for (const reserve of [false, true]) {
    const h = retainedHarness({ reserve }); h.run();
    const before = h.el.scrollTop;
    const toggle = extract('enterDisclosureReading', h.deps);
    h.setDisclosure(true); toggle(); toggle();
    h.layout.body += 80; h.observe(); h.scroll();
    assert.equal(h.el.scrollTop, before, 'the title stays put while reading');
    h.setVisible(false); h.layout.body += 60;
    h.setVisible(true); h.frame();
    assert.equal(h.deps.submittedTurnActiveRef.current, reserve);
    assert.equal(h.el.scrollTop, reserve ? before : h.el.scrollHeight - h.el.clientHeight);
    assert.equal(h.jumps.at(-1), false);
    h.layout.body += 600; h.observe();
    assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  }
});

test('scrolling into history before or after a disclosure still owns a revisit', () => {
  for (const scrollFirst of [true, false]) {
    const h = retainedHarness(); h.run();
    const toggle = () => { h.setDisclosure(true); extract('enterDisclosureReading', h.deps)(); };
    if (!scrollFirst) toggle();
    h.input({ type: 'wheel', deltaY: -120 }); h.el.scrollTop -= 120; h.scroll();
    if (scrollFirst) toggle();
    const top = h.el.scrollTop;
    h.setVisible(false); h.layout.body += 120;
    h.setVisible(true); h.frame(); h.observe();
    assert.equal(h.el.scrollTop, top);
    assert.equal(h.jumps.at(-1), true);
  }
});

test('manual takeover keeps the latest native reading position on running revisit', () => {
  for (const reserve of [false, true]) {
    const h = retainedHarness({ reserve }); h.run();
    // History takeover must actually move the live tail offscreen. Small
    // scrolls with visible answer space now adopt a reader-adjusted canvas.
    h.input({ type: 'wheel', deltaY: -400 }); h.el.scrollTop -= 400; h.scroll();
    h.el.scrollTop -= 30; h.scroll();
    const top = h.el.scrollTop;
    h.setVisible(false); h.scroll(); h.layout.body += 600; h.frame();
    assert.equal(h.deps.lastLaidOutScrollTopRef.current, top, 'hidden scroll must not overwrite the native sample');
    h.setVisible(true); h.frame(); h.run();
    assert.equal(h.el.scrollTop, top);
    assert.equal(h.deps.userReleasedFollowRef.current, true);
    assert.equal(h.deps.pinnedRef.current, false);
    assert.equal(h.deps.submittedTurnActiveRef.current, false);
  }
});

test('reader-adjusted canvas survives a running revisit until streamed body exhausts it', () => {
  for (const exhaustedWhileHidden of [false, true]) {
    const h = retainedHarness({ reserve: true }); h.run();
    h.input({ type: 'wheel', deltaY: -100 }); h.el.scrollTop -= 120; h.scroll();
    h.el.scrollTop -= 30; h.scroll(); h.frame();
    const top = h.el.scrollTop;
    const runway = h.layout.runway;
    assert.ok(runway > 0);
    assert.equal(h.deps.submittedTurnReadingPositionRef.current, true);
    assert.equal(h.deps.submittedTurnActiveRef.current, true);
    assert.equal(h.deps.userReleasedFollowRef.current, false);
    assert.equal(h.deps.pinnedRef.current, false);
    h.setVisible(false); h.scroll();
    const growth = exhaustedWhileHidden ? runway + 100 : 40;
    h.layout.body += growth; h.run(); h.observe(); h.frame();
    assert.equal(h.layout.runway, runway, 'hidden geometry must not consume the canvas');
    assert.equal(h.deps.lastLaidOutScrollTopRef.current, top);
    h.setVisible(true); h.frame(); h.run();
    if (exhaustedWhileHidden) {
      assert.equal(h.layout.runway, 0);
      assert.equal(h.deps.submittedTurnActiveRef.current, false);
      assert.equal(h.deps.pinnedRef.current, true);
      assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
    } else {
      assert.equal(h.el.scrollTop, top, 'visible answer space keeps the chosen native offset');
      assert.equal(h.layout.runway, runway - growth);
      assert.equal(h.deps.submittedTurnActiveRef.current, true);
      assert.equal(h.deps.pinnedRef.current, false);
    }
  }
});

test('reading-window native scroll survives hidden zero geometry and running reveal', () => {
  const h = retainedHarness({ readingWindow: true });
  h.input({ type: 'wheel', deltaY: -100 }); h.el.scrollTop -= 120; h.scroll();
  const top = h.el.scrollTop;
  h.setVisible(false); h.scroll(); h.layout.body += 600;
  assert.equal(h.deps.lastLaidOutScrollTopRef.current, top);
  h.setVisible(true); h.frame(); h.run();
  assert.equal(h.el.scrollTop, top);
  assert.equal(h.deps.userReleasedFollowRef.current, true);
  assert.equal(h.deps.pinnedRef.current, false);
});

test('ordinary native scroll samples laid-out position without changing direction detection', () => {
  const h = harness();
  h.el.scrollTop -= 100;
  h.deps.lastScrollGestureAtRef.current = performance.now();
  h.scroll();
  assert.equal(h.deps.lastLaidOutScrollTopRef.current, h.el.scrollTop);
  assert.equal(h.deps.pinnedRef.current, false, 'the previous scrollTop must still detect the upward step');
  const top = h.el.scrollTop;
  h.el.clientHeight = 0; h.el.scrollTop = 0; h.scroll();
  assert.equal(h.deps.lastLaidOutScrollTopRef.current, top, 'visible but unlaid-out events are ignored too');
});

test('already-following and arrow-owned revisits never recreate submitted runway', () => {
  for (const owner of ['pinned', 'exhausted', 'arrow']) {
    const h = retainedHarness({ reserve: owner !== 'pinned' }); h.run();
    if (owner === 'exhausted') { h.layout.body += 600; h.run(); }
    if (owner === 'arrow') h.jump();
    assert.equal(h.deps.submittedTurnActiveRef.current, false);
    h.setVisible(false); h.layout.body -= 50;
    h.setVisible(true); h.frame(); h.run();
    assert.equal(h.layout.runway, 0, owner);
    assert.equal(h.deps.submittedTurnActiveRef.current, false, owner);
    assert.equal(h.deps.pinnedRef.current, true, owner);
    assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight, owner);
  }
});

test('idle short-answer revisit preserves legacy bottom follow even if completion was hidden', () => {
  for (const completeWhileHidden of [false, true]) {
    const h = retainedHarness({ reserve: true }); h.run();
    if (!completeWhileHidden) h.complete();
    h.setVisible(false);
    if (completeWhileHidden) h.complete();
    assert.equal(h.deps.submittedTurnActiveRef.current, true);
    h.setVisible(true); h.frame();
    assert.equal(h.layout.runway, 0);
    assert.equal(h.deps.submittedTurnActiveRef.current, false);
    assert.equal(h.deps.pinnedRef.current, true);
    assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  }
});

test('hide cancels sending motion without surrendering ownership or replaying it on reveal', () => {
  for (const exhaustedDuringMotion of [false, true]) {
    const h = retainedHarness({ reserve: true, reducedMotion: false }); h.run();
    h.frame(0); h.frame(60);
    assert.ok(h.deps.submittedMotionRef.current);
    if (exhaustedDuringMotion) { h.layout.body += 600; h.run(); }
    const writes = h.writes.length;
    h.setVisible(false);
    assert.equal(h.deps.submittedMotionRef.current, null);
    h.frame(300); h.run(); h.observe();
    assert.equal(h.writes.length, writes, 'no hidden animation frame may write');
    assert.equal(h.deps.submittedTurnActiveRef.current, true, 'cancellation must not run completion');
    assert.equal(h.deps.pinnedRef.current, false);
    h.setVisible(true);
    assert.equal(h.deps.submittedMotionRef.current, null, 'reveal must not replay sending motion');
    assert.equal(h.deps.submittedTurnActiveRef.current, !exhaustedDuringMotion);
    assert.equal(h.deps.pinnedRef.current, exhaustedDuringMotion);
    const top = h.el.scrollTop;
    h.frame(360); h.frame(600);
    assert.equal(h.el.scrollTop, top);
  }
});

test('changed-files padding defines the new bottom even without another token', () => {
  const h = harness(); h.run();
  const top = h.el.scrollTop; const count = h.writes.length;
  h.deps.scheduleFollowScroll();
  h.layout.inset += 38; h.observe(); h.frame(); h.run();
  assert.equal(h.el.scrollTop, top + 38);
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  assert.equal(h.deps.pinnedRef.current, true);
  h.layout.body += 25; h.observe();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  assert.equal(h.deps.layoutHeldRef.current, false);
});

test('same-frame text growth and changed-files appearance still follow immediately', () => {
  const h = harness(); h.run();
  h.layout.inset += 38; h.layout.body += 25; h.observe();
  assert.equal(h.el.scrollTop, 679);
  assert.equal(h.deps.layoutHeldRef.current, false);
});

test('runway keeps its initial anchor across dock changes, then hands off at the new edge', () => {
  const h = harness({ reserve: true }); h.run();
  const anchor = h.el.scrollTop; assert.equal(anchor, 883.2);
  h.layout.inset += 38; h.observe(); h.run();
  assert.equal(h.el.scrollTop, anchor);
  h.layout.body += 10; h.observe();
  assert.equal(h.el.scrollTop, anchor);
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  h.layout.body = 1430; h.observe();
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.equal(h.layout.runway, 0);
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  h.layout.body += 100; h.observe();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('same-frame dock and text growth consumes runway rather than freezing streaming', () => {
  const h = harness({ reserve: true }); h.run();
  h.layout.body = 1500; h.layout.inset += 38; h.observe();
  assert.equal(h.layout.runway, 0);
  assert.equal(h.el.scrollTop, 954);
});

test('manual return clears abandoned runway even when the active flag is already false', () => {
  const h = harness({ reserve: true }); h.run();
  h.input({ type: 'wheel', deltaY: -400 });
  h.el.scrollTop -= 400; h.scroll();
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.ok(h.layout.runway > 0, 'reading does not clamp away the reserve');
  // A long drag returns to the real tail, not through abandoned blank padding.
  h.el.scrollTop = h.el.scrollHeight - h.layout.runway - h.el.clientHeight;
  h.deps.lastScrollGestureAtRef.current = -Infinity; // long scrollbar drag
  h.scroll();
  assert.equal(h.layout.runway, 0);
  assert.equal(h.deps.userReleasedFollowRef.current, false);
  assert.equal(h.deps.pinnedRef.current, true);
  h.layout.body += 60; h.observe();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('a small upward step must not immediately repin in the near-bottom band', () => {
  const h = harness(); h.run(); h.input({ type: 'wheel', deltaY: -1 });
  h.el.scrollTop -= 1; h.scroll();
  assert.equal(h.deps.userReleasedFollowRef.current, true);
  const top = h.el.scrollTop; h.layout.body += 40; h.observe();
  assert.equal(h.el.scrollTop, top);
});

test('arrow visibility is not permission to repin while content is behind the composer', () => {
  const h = harness(); h.run(); h.input({ type: 'wheel', deltaY: -120 });
  h.el.scrollTop -= 120; h.scroll();
  h.el.scrollTop += 20; h.scroll();
  assert.equal(h.deps.userReleasedFollowRef.current, true);
  h.layout.body += 40; const top = h.el.scrollTop; h.observe();
  assert.equal(h.el.scrollTop, top);
});

test('downward wheel and End at the physical bottom do not disable follow without a scroll event', () => {
  for (const event of [{ type: 'wheel', deltaY: 100 }, { type: 'keydown', key: 'End' }]) {
    const h = harness(); h.run(); h.input(event);
    assert.equal(h.deps.userReleasedFollowRef.current, false);
    h.layout.body += 40; h.observe();
    assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  }
});

test('manual read, hidden panes and search windows cannot be stolen by layout growth', () => {
  for (const mode of ['manual', 'hidden', 'search', 'disclosure']) {
    const h = harness(); h.run();
    if (mode === 'manual') h.input({ type: 'wheel', deltaY: -100 });
    if (mode === 'hidden') { h.deps.paneVisible = false; h.deps.paneVisibleRef.current = false; }
    if (mode === 'search') h.deps.readingWindow = true;
    if (mode === 'disclosure') h.setDisclosure(true);
    const run = extract('automaticScrollRef.current', h.deps);
    const top = h.el.scrollTop;
    h.layout.body += 100; h.layout.inset += 38; run();
    assert.equal(h.el.scrollTop, top, mode);
  }
});

test('a paging window cannot resume follow even at the physical end', () => {
  const h = harness(); h.deps.readingWindow = true;
  h.deps.userReleasedFollowRef.current = true;
  extract('handleScroll', h.deps)();
  assert.equal(h.deps.userReleasedFollowRef.current, true);
});

test('hidden scroll events cannot repin or erase a retained reading position', () => {
  const h = harness(); h.deps.paneVisibleRef.current = false;
  h.deps.userReleasedFollowRef.current = true;
  h.el.scrollTop = 0; h.el.clientHeight = 0; h.scroll();
  assert.equal(h.deps.userReleasedFollowRef.current, true);
  assert.equal(h.deps.lastScrollTopRef.current, 616);
});

test('explicit jump still overrides a dock hold and abandons any stale reserve', () => {
  const h = harness({ runway: 120 }); h.run();
  h.layout.inset += 38; h.observe();
  extract('jumpToLatest', h.deps)();
  assert.equal(h.layout.runway, 0);
  assert.equal(h.deps.layoutHeldRef.current, false);
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('viewport resize releases a dock hold without waiting for another token', () => {
  const h = harness(); h.run(); h.layout.inset += 38; h.observe();
  h.el.clientHeight -= 100; h.observe();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('runtime-row collapse preserves bottom-follow ownership at the new bottom', () => {
  const h = harness(); h.run();
  h.layout.body -= 34; h.observe(); h.run();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  h.layout.body += 25; h.observe();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});


test('history shrink cannot turn old absolute coordinates into blank runway', () => {
  const h = harness({ reserve: true }); h.run();
  h.layout.rowTop = 100; h.layout.body = 300; h.observe();
  assert.ok(h.el.scrollTop <= h.layout.rowTop);
  assert.ok(h.layout.runway <= h.el.clientHeight);
  const top = h.el.scrollTop, runway = h.layout.runway;
  for (let i = 0; i < 5; i++) h.observe();
  assert.equal(h.el.scrollTop, top);
  assert.equal(h.layout.runway, runway);
});

test('earlier row growth preserves the prompt-relative offset', () => {
  const h = harness({ reserve: true }); h.run();
  const offset = h.layout.rowTop - h.el.scrollTop;
  h.layout.rowTop += 600; h.layout.body += 600; h.observe();
  assert.ok(Math.abs(h.layout.rowTop - h.el.scrollTop - offset) <= 1);
  assert.ok(h.layout.runway <= h.el.clientHeight);
});


test('prompt TOP stays at 20% below the titlebar regardless of message height', () => {
  for (const bottomInset of [160, 238, 300]) {
    for (const rowHeight of [60, 180, 600]) {
      const clientHeight = 800, rowTop = 1000, topInset = 46;
      const p = geometry.submittedTurnPlacement({ rowTop, topInset, clientHeight, bottomInset, scrollHeight: rowTop + rowHeight + bottomInset });
      const promptTop = rowTop - p.targetTop;
      assert.ok(Math.abs(promptTop - (topInset + (clientHeight - bottomInset - topInset) * 0.2)) < 0.001);
      assert.ok(promptTop > topInset, 'prompt must never disappear behind the titlebar');
      assert.ok(p.runway <= clientHeight);
    }
  }
});

test('reserve handoff and ordinary following share the exact same tail clearance', () => {
  const clientHeight = 800, bottomInset = 246, rowTop = 1000, rowHeight = 60;
  const start = geometry.submittedTurnPlacement({ rowTop, rowHeight, clientHeight, bottomInset, scrollHeight: 1400 });
  const bodyAtEdge = start.targetTop + clientHeight - bottomInset;
  const end = geometry.submittedTurnPlacement({ rowTop, rowHeight, clientHeight, bottomInset, scrollHeight: bodyAtEdge + bottomInset + start.runway, currentRunway: start.runway, anchorTop: start.targetTop });
  assert.equal(end.runway, 0);
  const followingTop = bodyAtEdge + bottomInset - clientHeight;
  assert.ok(Math.abs(followingTop - end.targetTop) < 0.001);
  assert.ok(Math.abs((clientHeight - 238) - (bodyAtEdge - followingTop) - 8) < 0.001);
});


test('arrow appears only above 24px behind the readable composer edge', () => {
  assert.equal(geometry.TRANSCRIPT_JUMP_THRESHOLD_PX, 24);
  assert.equal(geometry.TRANSCRIPT_REPIN_DISTANCE_PX, 34);
  for (const runway of [0, 900]) {
    const h = harness({ runway }); h.run();
    h.input({ type: 'wheel', deltaY: -24 });
    h.el.scrollTop = 592; // Body bottom at 608, readable edge at 584.
    h.scroll();
    assert.equal(h.jumps.at(-1), false);
    h.el.scrollTop -= 1; h.scroll();
    assert.equal(h.jumps.at(-1), true);
    assert.equal(h.deps.pinnedRef.current, false);
    assert.equal(h.el.scrollTop, 591, 'arrow visibility must not move the reader');
    assert.equal(h.layout.runway, runway);
  }
});

test('wrapper uses content bottom in scroller coordinates, not just content height', () => {
  const h = harness();
  h.layout.contentTop = 50;
  h.el.scrollTop = 600;
  assert.equal(h.deps.meaningfulDistanceFromBottom(h.el, h.deps.contentRef.current), 66);
});

test('short content and artificial answer runway alone never show an arrow', () => {
  for (const runway of [0, 2000]) {
    const h = harness({ runway });
    h.layout.body = 300; h.el.scrollTop = 0;
    h.deps.pinnedRef.current = false;
    h.deps.userReleasedFollowRef.current = true;
    h.deps.refreshJumpVisibility();
    assert.equal(h.jumps.at(-1), false);
    assert.equal(h.deps.meaningfulDistanceFromBottom(h.el, h.deps.contentRef.current), 0);
  }
});

test('wrapper falls back to raw geometry when content is absent', () => {
  const h = harness(); h.el.scrollTop = 500;
  assert.equal(h.deps.meaningfulDistanceFromBottom(h.el, null), 116);
});

test('waiting-row height-only resize keeps pinned follow without new messages', () => {
  const h = harness(); h.run();
  const messages = h.deps.messages;
  for (const delta of [25, 40, -34]) {
    h.layout.body += delta; h.observe();
    assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
    assert.equal(h.deps.pinnedRef.current, true);
    assert.equal(h.deps.messages, messages);
  }
});

test('waiting-row height-only resize updates the arrow without stealing manual reading', () => {
  const h = harness(); h.run();
  const messages = h.deps.messages;
  h.input({ type: 'wheel', deltaY: -1 }); h.el.scrollTop -= 1; h.scroll();
  assert.equal(h.jumps.at(-1), false);
  const top = h.el.scrollTop, writes = h.writes.length;
  h.layout.body += 24; h.observe();
  assert.equal(h.jumps.at(-1), true);
  h.layout.body -= 1; h.observe();
  assert.equal(h.jumps.at(-1), false);
  assert.equal(h.el.scrollTop, top);
  assert.equal(h.writes.length, writes);
  assert.equal(h.deps.userReleasedFollowRef.current, true);
  assert.equal(h.deps.pinnedRef.current, false);
  assert.equal(h.deps.messages, messages);
});


test('dock growth cannot steal a manually retained reading position', () => {
  const h = harness(); h.run();
  h.input({ type: 'wheel', deltaY: -100 }); h.el.scrollTop -= 100; h.scroll();
  const top = h.el.scrollTop;
  h.layout.inset += 70; h.observe(); h.run();
  assert.equal(h.el.scrollTop, top);
  assert.equal(h.deps.userReleasedFollowRef.current, true);
});

test('automatic long-turn collapse keeps the followed bottom without loading history', () => {
  const h = harness();
  h.layout.body = 12000;
  h.run();
  h.layout.body = 900;
  h.observe(); h.frame();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
  assert.equal(h.deps.pinnedRef.current, true);
  assert.equal(h.deps.layoutHeldRef.current, false);
  const writes = h.writes.length;
  h.run();
  assert.equal(h.writes.length > writes, true);
});

test('automatic collapse below one viewport follows the real bottom, not the old height', () => {
  const h = harness();
  h.layout.body = 12000; h.run();
  h.layout.body = 240;
  h.observe(); h.frame();
  assert.equal(h.el.scrollTop, 0);
  assert.equal(h.deps.submittedTurnRunwayRef.current, 0);
  assert.equal(h.deps.layoutHeldRef.current, false);
});

test('manual reading remains owned by the reader across automatic collapse', () => {
  const h = harness(); h.run();
  h.deps.userReleasedFollowRef.current = true;
  h.deps.pinnedRef.current = false;
  const writes = h.writes.length;
  h.layout.body = 900; h.observe(); h.frame();
  assert.equal(h.writes.length, writes);
  assert.equal(h.deps.userReleasedFollowRef.current, true);
});

test('short-answer collapse keeps the original submitted reading anchor', () => {
  const h = harness({ reserve: true }); h.run();
  const top = h.el.scrollTop;
  h.layout.body -= 34; h.observe(); h.frame();
  assert.equal(h.el.scrollTop, top);
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  assert.ok(h.layout.runway > 0);
});


test('manual downward return adopts visible answer space before natural bottom follow', () => {
  const h = harness({ reserve: true }); h.run();
  h.input({ type: 'wheel', deltaY: -400 });
  h.el.scrollTop -= 400; h.scroll();
  assert.equal(h.deps.userReleasedFollowRef.current, true, 'history navigation remains independent');
  const runway = h.layout.runway;
  assert.ok(runway > 0);
  h.input({ type: 'wheel', deltaY: 100 });
  const visibleSpace = 80;
  const chosenTop = Math.max(0, h.layout.body + h.layout.inset - h.el.clientHeight) + visibleSpace;
  h.el.scrollTop = chosenTop; h.scroll();
  assert.equal(h.layout.runway, runway, 'the native event must not abruptly clamp answer space');
  assert.equal(h.deps.userReleasedFollowRef.current, false);
  assert.equal(h.deps.pinnedRef.current, false);
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  h.frame();
  assert.equal(h.el.scrollTop, chosenTop);
  assert.equal(h.layout.runway, visibleSpace, 'reconciliation measures the reader-selected canvas');
  h.layout.body += 60; h.observe();
  assert.equal(h.layout.runway, visibleSpace - 60);
  assert.equal(h.el.scrollTop, chosenTop, 'streamed output consumes space without moving the reader');
  h.layout.body += 40; h.observe();
  assert.equal(h.layout.runway, 0);
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.equal(h.deps.pinnedRef.current, true);
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('downward input retains the answer canvas without a scroll event; explicit jump clears it', () => {
  const h = harness({ reserve: true }); h.run();
  const runway = h.layout.runway;
  assert.ok(runway > 0);
  h.el.scrollTop = h.el.scrollHeight - h.el.clientHeight;
  const chosenTop = h.el.scrollTop;
  h.input({ type: 'wheel', deltaY: 1 });
  assert.equal(h.layout.runway, runway);
  assert.equal(h.deps.submittedTurnActiveRef.current, true);
  assert.equal(h.deps.submittedTurnReadingPositionRef.current, true);
  assert.equal(h.deps.userReleasedFollowRef.current, false);
  assert.equal(h.deps.pinnedRef.current, false);
  h.run();
  assert.equal(h.el.scrollTop, chosenTop);
  h.layout.body += 60; h.observe();
  assert.equal(h.el.scrollTop, chosenTop);
  assert.equal(h.layout.runway, runway - 60);
  h.jump();
  assert.equal(h.layout.runway, 0, 'an explicit jump is independent of reader canvas retention');
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.equal(h.deps.submittedTurnReadingPositionRef.current, false);
  assert.equal(h.deps.pinnedRef.current, true);
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});


test('upward reading near the real tail keeps residual runway and does not repin', () => {
  const h = harness({ reserve: true }); h.run();
  const runway = h.layout.runway;
  h.el.scrollTop = Math.max(0, h.el.scrollHeight - runway - h.el.clientHeight);
  h.deps.lastScrollTopRef.current = h.el.scrollTop;
  h.input({ type: 'wheel', deltaY: -20 });
  h.el.scrollTop -= 10; h.scroll();
  assert.equal(h.layout.runway, runway);
  assert.equal(h.deps.userReleasedFollowRef.current, true);
  assert.equal(h.deps.pinnedRef.current, false);
});


test('arrow motion survives auto follow and retargets streamed body and dock growth', () => {
  const h = harness({ reducedMotion: false }); h.run();
  h.input({type:'wheel',deltaY:-100});h.el.scrollTop=100;h.scroll();
  h.jump();assert.equal(h.el.scrollTop,100);assert.ok(h.deps.bottomMotionRef.current);
  h.frame(0);h.frame(60);const middle=h.el.scrollTop;
  assert.ok(middle>100 && middle<h.el.scrollHeight-h.el.clientHeight);
  h.layout.body+=100;h.layout.inset+=38;h.observe();h.run();
  assert.equal(h.el.scrollTop,middle,'auto reconciliation must not overwrite motion');
  h.frame(120);h.frame(220);
  assert.equal(h.el.scrollTop,h.el.scrollHeight-h.el.clientHeight);
  assert.equal(h.deps.bottomMotionRef.current,null);
  h.layout.body+=50;h.observe();assert.equal(h.el.scrollTop,h.el.scrollHeight-h.el.clientHeight);
});

test('reader input cancels arrow motion and retains manual reading during growth', () => {
  const h=harness({reducedMotion:false});h.run();h.input({type:'wheel',deltaY:-100});h.el.scrollTop=100;h.scroll();
  h.jump();h.frame(0);h.frame(60);h.input({type:'wheel',deltaY:-20});h.el.scrollTop-=20;h.scroll();
  const top=h.el.scrollTop;h.frame(220);h.layout.body+=80;h.observe();
  assert.equal(h.el.scrollTop,top);assert.equal(h.deps.bottomMotionRef.current,null);
  assert.equal(h.deps.userReleasedFollowRef.current,true);
});

test('reduced-motion and already-at-bottom jumps never leave a stale motion owner', () => {
  for (const reducedMotion of [false,true]) {
    const h=harness({reducedMotion});h.run();h.jump();
    assert.equal(h.deps.bottomMotionRef.current,null);
    h.layout.body+=40;h.observe();assert.equal(h.el.scrollTop,h.el.scrollHeight-h.el.clientHeight);
  }
  const h=harness();h.run();h.input({type:'wheel',deltaY:-100});h.el.scrollTop=100;h.scroll();h.jump();
  assert.equal(h.el.scrollTop,h.el.scrollHeight-h.el.clientHeight);assert.equal(h.deps.bottomMotionRef.current,null);
});

test('a pending older page commits under the current owner, not its stale request anchor', () => {
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useLayoutEffect' && node.arguments[0]?.getText(ast).includes('historyPageHead === prependFirstIdRef.current')) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(effect);
  const code = ts.transpileModule(`const run = ${effect.getText(ast)};`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  for (const owner of ['submitted','bottom','reader']) {
    const calls=[];const ref=current=>({current});const el={scrollTop:80,scrollHeight:1600};
    const deps={historyPageHead:'older',prependFirstIdRef:ref('old'),prependHeightRef:ref(800),scrollRef:ref(el),submittedTurnActiveRef:ref(owner==='submitted'),userReleasedFollowRef:ref(owner==='reader'),pinnedRef:ref(owner==='bottom'),settledHistoryAnchorRef:ref(null),historyAnchorRef:ref({id:'old'}),contentRef:ref({style:{removeProperty(){}}}),lastScrollTopRef:ref(0),lastLaidOutScrollTopRef:ref(0),cancelSubmittedMotion:()=>calls.push('cancel-motion'),positionSubmittedTurn:()=>{calls.push('submitted');el.scrollTop=900;return true},scrollToBottom:()=>{calls.push('bottom');el.scrollTop=800},restoreHistoryAnchor:()=>{calls.push('reader');el.scrollTop=700;return true},transcriptHasLayout:()=>true};
    new Function(...Object.keys(deps),code+'return run;')(...Object.values(deps))();
    assert.deepEqual(calls,owner==='submitted'?['cancel-motion','submitted']:[owner]);
    assert.equal(deps.prependHeightRef.current,null);
    assert.equal(deps.historyAnchorRef.current,null);
    assert.equal(deps.lastScrollTopRef.current,el.scrollTop);
    assert.equal(deps.lastLaidOutScrollTopRef.current,el.scrollTop);
  }
});

test('an absent page-attempt record does not crash when the physical head is not ready', async () => {
  const ref=current=>({current});let requests=0;const el={scrollHeight:800};
  const deps={sessionId:"fixture",scrollRef:ref(el),paneVisibleRef:ref(true),entryCoveringRef:ref(false),submittedTurnActiveRef:ref(false),userReleasedFollowRef:ref(false),sessionLoading:false,hasMoreBefore:true,historyLoadRef:ref(null),onLoadOlder:()=>{requests++},historyPageHead:undefined,historyLastAttemptRef:ref(null),prependHeightRef:ref(null),prependFirstIdRef:ref(undefined),historyAnchorRef:ref(null),captureHistoryAnchor:()=>null,setLoadingOlder:()=>{}};
  const load=extract('loadOlder',deps);
  assert.doesNotThrow(()=>load());
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests,1);
  assert.doesNotThrow(()=>load());
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests,1,'the same empty physical head is still throttled after its first attempt');
});
