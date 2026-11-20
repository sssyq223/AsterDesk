import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { tabScrollPosition, readScrollPadding, observeActiveTabScroll } = await import(
  "../src/lib/work-panel-tab-scroll.ts"
);

test("active tab measures after layout, skips non-overflow and ignores disposed observations", (t) => {
  let notify, reads = 0, disconnected = false;
  const previousStyle = globalThis.getComputedStyle, previousObserver = globalThis.ResizeObserver;
  t.after(() => {
    if (previousStyle === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = previousStyle;
    if (previousObserver === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = previousObserver;
  });
  globalThis.getComputedStyle = () => ({scrollPaddingInlineStart:"2px",scrollPaddingInlineEnd:"28px"});
  globalThis.ResizeObserver = class {
    constructor(callback) { notify = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  };
  const strip = {scrollWidth:800,clientWidth:400,scrollLeft:0,
    getBoundingClientRect() { reads++; return {left:100}; }};
  const tab = {getBoundingClientRect() { reads++; return {left:700-strip.scrollLeft,width:180}; }};
  const dispose = observeActiveTabScroll(strip, tab);
  assert.equal(reads, 0);
  notify(); assert.equal(strip.scrollLeft, 400); assert.equal(reads, 2);
  strip.scrollWidth = 400;
  notify(); assert.equal(reads, 2);
  dispose(); strip.scrollWidth = 800; notify();
  assert.equal(disconnected, true); assert.equal(reads, 2);
});

/** A 400px strip whose reserved end gutter is the 28px from work-panel.css. */
function strip(overrides = {}) {
  return {
    tabLeft: 0,
    tabWidth: 180,
    scrollLeft: 0,
    clientWidth: 400,
    scrollWidth: 1200,
    insetStart: 2,
    insetEnd: 28,
    ...overrides,
  };
}

test("a fully visible tab does not move the strip", () => {
  assert.equal(tabScrollPosition(strip({ tabLeft: 100 })), null);
});

test("a tab hidden past the right gutter scrolls until its close button is inside", () => {
  // The tab ends at 1000 while the area left by the reserved gutter ends at
  // 400 - 28 = 372, so the strip must scroll by 1000 - 400 + 28 = 628.
  const next = tabScrollPosition(strip({ tabLeft: 820, tabWidth: 180 }));
  assert.equal(next, 628);
  assert.equal(next + 400 - 28, 1000, "the right edge lands exactly on the gutter");
});

test("a close button that lands inside the end gutter is pulled inside", () => {
  // The tab ends at 390: inside the 400px scrollport but inside the 28px gutter
  // the action lane occupies. Ignoring the gutter leaves the close button
  // unreachable, which is the reported "last tab cannot be closed" bug.
  const next = tabScrollPosition(strip({ tabLeft: 210, tabWidth: 180 }));
  assert.equal(next, 18);
  assert.equal(
    tabScrollPosition(strip({ tabLeft: 210, tabWidth: 180, scrollLeft: next })),
    null,
    "one step is enough",
  );
});

test("a tab before the start gutter aligns to the start", () => {
  assert.equal(tabScrollPosition(strip({ tabLeft: 40, scrollLeft: 300 })), 38);
});

test("scrolling never exceeds the last reachable position", () => {
  const next = tabScrollPosition(
    strip({ tabLeft: 1180, tabWidth: 180, scrollLeft: 700, scrollWidth: 1200 }),
  );
  assert.equal(next, 800, "clamped to scrollWidth - clientWidth");
  assert.equal(next, 1200 - 400);
});

test("scrolling never goes negative at the very start", () => {
  // A tab that starts at 0 is already at the left edge once the 2px inset is
  // satisfied; anything below zero would be a bounce.
  assert.equal(tabScrollPosition(strip({ tabLeft: 0, scrollLeft: 0 })), null);
  assert.equal(tabScrollPosition(strip({ tabLeft: 1, scrollLeft: 10 })), 0);
});

test("a tab wider than the strip settles on its close button instead of oscillating", () => {
  // Both edges cannot be satisfied. Aligning the left edge would scroll right,
  // then the right-edge rule would scroll left again: a loop on every layout
  // pass. The close button wins, so the tab settles with its right edge inside.
  const wide = strip({ tabLeft: 0, tabWidth: 600, scrollLeft: 0, clientWidth: 400 });
  const first = tabScrollPosition(wide);
  assert.equal(first, 228);
  assert.equal(
    tabScrollPosition({ ...wide, scrollLeft: first }),
    null,
    "once settled, a wide tab must not ask to scroll again",
  );
});

test("a wide tab already off the right edge converges in one step", () => {
  const wide = strip({ tabLeft: 2, tabWidth: 600, scrollLeft: 0, clientWidth: 400 });
  const first = tabScrollPosition(wide);
  assert.equal(first, 230);
  assert.equal(tabScrollPosition({ ...wide, scrollLeft: first }), null);
});

test("an unmeasured strip is left alone", () => {
  assert.equal(tabScrollPosition(strip({ clientWidth: 0 })), null);
});

test("gutter values are read from computed scroll-padding-inline", () => {
  assert.deepEqual(
    readScrollPadding({
      scrollPaddingInlineStart: "2px",
      scrollPaddingInlineEnd: "28px",
    }),
    { insetStart: 2, insetEnd: 28 },
  );
  assert.deepEqual(
    readScrollPadding({
      scrollPaddingInlineStart: "",
      scrollPaddingInlineEnd: "auto",
    }),
    { insetStart: 0, insetEnd: 0 },
  );
});
