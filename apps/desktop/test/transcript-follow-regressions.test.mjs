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
    if (ts.isBinaryExpression(n) && n.left.getText(ast) === name) expression = n.right;
    if (name === 'observer' && ts.isNewExpression(n) && n.expression.getText(ast) === 'ResizeObserver') expression = n.arguments[0];
    ts.forEachChild(n, visit);
  }
  visit(ast);
  assert.ok(expression, name);
  const code = ts.transpileModule(`const run = ${expression.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(deps), `${code}; return run;`)(...Object.values(deps));
}

function harness({ reserve = false, runway = 0, reducedMotion = true } = {}) {
  const layout = { body: 1200, inset: 216, runway, rowTop: 1000 };
  const writes = [];
  const jumps = [];
  const frames = new Map();
  let frameId = 0;
  let disclosure = false;
  const ref = (current) => ({ current });
  const el = {
    scrollTop: 616, clientHeight: 800, clientWidth: 900,
    get scrollHeight() { return Math.max(this.clientHeight, Math.ceil(layout.body + layout.inset + layout.runway)); },
    getBoundingClientRect: () => ({ top: 0 }),
    scrollTo({ top }) {
      this.scrollTop = Math.min(Math.max(0, top), this.scrollHeight - this.clientHeight);
      writes.push(this.scrollTop);
    },
  };
  const content = {
    getBoundingClientRect: () => ({ height: layout.body + layout.inset + layout.runway }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: layout.rowTop - el.scrollTop }) }),
    style: {
      setProperty: (_, value) => { layout.runway = Number.parseFloat(value); },
      removeProperty: key => { if (key === "--submitted-turn-runway") layout.runway = 0; },
    },
  };
  let automatic;
  const deps = {
    ...geometry, historyPageHead: 'u', alignTranscriptTail: () => {},
    animateSubmittedScroll: (opts) => animateSubmittedScroll({ ...opts, requestFrame: fn => { frames.set(++frameId, fn); return frameId; }, cancelFrame: id => frames.delete(id) }),
    paneVisible: true, paneVisibleRef: ref(true), readingWindow: false,
    scrollRef: ref(el), contentRef: ref(content),
    userReleasedFollowRef: ref(false), pinnedRef: ref(!reserve),
    submittedTurnActiveRef: ref(reserve), submittedTurnRunwayRef: ref(runway),
    submittedTurnAnchorOffsetRef: ref(undefined), submittedMotionRef: ref(null), bottomMotionRef: ref(null), submittedMotionStartedRef: ref(false),
    followLayoutRef: ref(null), layoutHeldRef: ref(false), followFrameRef: ref(0),
    lastScrollTopRef: ref(el.scrollTop), lastLaidOutScrollTopRef: ref(el.scrollTop), lastScrollGestureAtRef: ref(-Infinity),
    historyLoadRef: ref(null), historyAnchorRef: ref(null), settledHistoryAnchorRef: ref(null),
    messages: [{ role: 'user', id: 'u' }],
    getComputedStyle: () => ({ paddingBottom: String(layout.inset + layout.runway) }),
    CSS: { escape: (s) => s }, window: { matchMedia: () => ({ matches: reducedMotion }) },
    requestAnimationFrame: (fn) => { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id),
    setShowJump: (v) => jumps.push(v),
    restoreDisclosureAnchor: () => disclosure,
    releaseDisclosureAnchor: () => { disclosure = false; },
    isDisclosureAnchorHeld: () => disclosure,
    captureHistoryAnchor: () => null, restoreHistoryAnchor: () => {}, reachTop: () => {},
    readScrollInputContext: (event) => ({ key: event.key, pointerOnScrollSurface: true }),
    scrollToBottom: (...args) => automatic(...args),
    meaningfulDistanceFromBottom: () => geometry.transcriptMeaningfulDistanceFromBottom({ ...el, paddingBottom: layout.inset + layout.runway }),
  };
  for (const name of ['recordScrollPosition', 'cancelBottomMotion', 'cancelSubmittedMotion', 'clearSubmittedTurnRunway', 'cancelFollowScroll', 'refreshJumpVisibility', 'writeBottom', 'positionSubmittedTurn', 'followScrollNow', 'scheduleFollowScroll']) {
    deps[name] = extract(name, deps);
  }
  automatic = extract('automaticScrollRef.current', deps);
  const scroll = extract('handleScroll', deps);
  const input = extract('markScrollGesture', deps);
  const jump = extract('jumpToLatest', deps);
  const observe = extract('observer', { ...deps, content, scroller: el });
  return {
    deps, layout, el, writes, jumps, run: automatic, scroll, input, observe, jump,
    setDisclosure: (value) => { disclosure = value; },
    frame(now = 0) { const pending = [...frames.values()]; frames.clear(); pending.forEach((fn) => fn(now)); },
  };
}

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
  h.input({ type: 'wheel', deltaY: -100 });
  h.el.scrollTop -= 120; h.scroll();
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.ok(h.layout.runway > 0, 'reading does not clamp away the reserve');
  h.el.scrollTop = h.el.scrollHeight - h.el.clientHeight;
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


test('arrow appears above 24px of meaningful overflow without changing repin distance', () => {
  assert.equal(geometry.TRANSCRIPT_JUMP_THRESHOLD_PX, 24);
  assert.equal(geometry.TRANSCRIPT_REPIN_DISTANCE_PX, 34);
  const h = harness();
  h.deps.userReleasedFollowRef.current = true;
  h.el.scrollTop = h.layout.body - h.el.clientHeight - 24;
  h.deps.refreshJumpVisibility();
  assert.equal(h.jumps.at(-1), false);
  h.el.scrollTop -= 1;
  h.deps.refreshJumpVisibility();
  assert.equal(h.jumps.at(-1), true);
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


test('manual downward return reaches the real tail before residual runway', () => {
  const h = harness({ reserve: true }); h.run();
  h.input({ type: 'wheel', deltaY: -100 });
  h.el.scrollTop -= 120; h.scroll();
  assert.ok(h.layout.runway > 0);
  h.input({ type: 'wheel', deltaY: 100 });
  h.el.scrollTop = Math.max(0, h.el.scrollHeight - h.layout.runway - h.el.clientHeight);
  h.scroll();
  assert.equal(h.layout.runway, 0, 'real tail contact consumes abandoned reserve immediately');
  assert.equal(h.deps.userReleasedFollowRef.current, false);
  assert.equal(h.deps.pinnedRef.current, true);
  h.layout.body += 60; h.observe();
  assert.equal(h.el.scrollTop, h.el.scrollHeight - h.el.clientHeight);
});

test('downward input at the real tail consumes active runway without a second scroll event', () => {
  const h = harness({ reserve: true }); h.run();
  assert.ok(h.layout.runway > 0);
  h.el.scrollTop = Math.max(0, h.el.scrollHeight - h.layout.runway - h.el.clientHeight);
  h.input({ type: 'wheel', deltaY: 1 });
  assert.equal(h.layout.runway, 0);
  assert.equal(h.deps.submittedTurnActiveRef.current, false);
  assert.equal(h.deps.userReleasedFollowRef.current, false);
  assert.equal(h.deps.pinnedRef.current, true);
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
