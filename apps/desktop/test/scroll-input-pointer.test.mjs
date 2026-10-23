import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { readScrollInputContext } = await import('../src/lib/scroll-input.ts');
const { isScrollGestureInput } = await import('../src/lib/transcript-scroll.ts');

test('only scrollbar presses, not prose/background clicks, claim mouse scroll ownership', () => {
  const originals = Object.fromEntries(['Element', 'HTMLElement', 'KeyboardEvent'].map(k => [k, globalThis[k]]));
  class Element {
    scrollHeight = 2000; clientHeight = 800; offsetWidth = 900; clientWidth = 900; clientLeft = 0;
    closest() { return null; }
    contains(target) { return target === child; }
    getBoundingClientRect() { return { left: 0, right: 900, top: 0, bottom: 800 }; }
  }
  const owner = new Element(), child = new Element();
  Object.assign(globalThis, { Element, HTMLElement: Element, KeyboardEvent: class {} });
  try {
    const claims = (target, x, overrides = {}) => isScrollGestureInput('pointerdown', readScrollInputContext({ type: 'pointerdown', target, pointerType: 'mouse', button: 0, clientX: x, clientY: 100, ...overrides }, owner, child));
    assert.equal(claims(child, 400), false, 'clicking text must not cancel natural handoff');
    assert.equal(claims(owner, 400), false, 'clicking background must not cancel follow');
    assert.equal(claims(owner, 898), true, 'scrollbar dragging must still take over');
    assert.equal(claims(owner, 898, { button: 2 }), false);
    assert.equal(claims(owner, 898, { clientY: -1 }), false);
    owner.scrollHeight = owner.clientHeight;
    assert.equal(claims(owner, 898), false, 'non-scrollable viewport has no scrollbar to grab');
    assert.equal(isScrollGestureInput('wheel', readScrollInputContext({ type: 'wheel', target: child }, owner, child)), true);
    assert.equal(isScrollGestureInput('touchmove', readScrollInputContext({ type: 'touchmove', target: child }, owner, child)), true);
  } finally {
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});
