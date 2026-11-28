import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * The composer dock height is stored on `documentElement`, while retained
 * session panes all stay mounted (ADR 0137) and each session's dock has its own
 * height. These tests pin the contract that keeps a switch from shifting rows:
 * one publisher owns the document value, a measurement always beats the
 * remembered hint, and a session counts as "published" only when the composer
 * sent its own height.
 */
function installDocument({ dockHeight = null } = {}) {
  const writes = [];
  const style = {
    properties: new Map(),
    setProperty(name, value) {
      this.properties.set(name, value);
      writes.push(value);
    },
    getPropertyValue(name) {
      return this.properties.get(name) ?? '';
    },
  };
  const dock = { getBoundingClientRect: () => ({ height: dockHeight ?? 0 }) };
  globalThis.document = {
    documentElement: { style },
    querySelector: (selector) => (selector === '.composer-dock' && dockHeight !== null ? dock : null),
  };
  return { style, writes };
}

async function loadModule() {
  const url = new URL('../src/lib/composer-dock-height.ts', import.meta.url);
  return import(url.href);
}

test('dock height is remembered per session and recalled independently', async () => {
  installDocument();
  const mod = await loadModule();
  mod.resetComposerDockHeights();

  mod.rememberComposerDockHeight('running-session', 275);
  mod.rememberComposerDockHeight('finished-session', 169);

  assert.equal(mod.recallComposerDockHeight('running-session'), 275);
  assert.equal(mod.recallComposerDockHeight('finished-session'), 169);
  assert.equal(mod.recallComposerDockHeight('never-seen'), undefined);
  assert.equal(mod.recallComposerDockHeight(null), undefined);
});

test('applying a remembered height writes the document property', async () => {
  const { style } = installDocument();
  const mod = await loadModule();
  mod.resetComposerDockHeights();
  mod.rememberComposerDockHeight('running-session', 275);

  // Arriving from an ended session: the document still carries the small value.
  assert.equal(mod.writeComposerDockHeight(169), true);
  assert.equal(style.getPropertyValue('--composer-dock-height'), '169px');

  // The revealed pane applies its own session's taller reserve first.
  assert.deepEqual(mod.applyRememberedComposerDockHeight('running-session'), {
    measured: false,
    changed: true,
    height: 275,
  });
  assert.equal(style.getPropertyValue('--composer-dock-height'), '275px');

  // An unknown session must not touch the property.
  assert.equal(mod.applyRememberedComposerDockHeight('never-seen').changed, false);
  assert.equal(style.getPropertyValue('--composer-dock-height'), '275px');
});

test('an unchanged height is not republished', async () => {
  const { writes } = installDocument();
  const mod = await loadModule();
  mod.resetComposerDockHeights();

  assert.equal(mod.writeComposerDockHeight(169), true);
  assert.equal(mod.writeComposerDockHeight(169), false);
  assert.equal(mod.writeComposerDockHeight(169.4), false);
  assert.equal(mod.writeComposerDockHeight(275), true);
  assert.deepEqual(writes, ['169px', '275px']);
});

test('invalid heights are ignored instead of poisoning the reserve', async () => {
  const { writes } = installDocument();
  const mod = await loadModule();
  mod.resetComposerDockHeights();

  assert.equal(mod.writeComposerDockHeight(0), false);
  assert.equal(mod.writeComposerDockHeight(-12), false);
  assert.equal(mod.writeComposerDockHeight(Number.NaN), false);

  mod.rememberComposerDockHeight('session', Number.NaN);
  assert.equal(mod.recallComposerDockHeight('session'), undefined);

  assert.deepEqual(writes, []);
});

test('a real measurement beats the remembered hint and refreshes it', async () => {
  const { style, writes } = installDocument({ dockHeight: 135 });
  const mod = await loadModule();
  mod.resetComposerDockHeights();

  // The dock already published this session's 135 (an ended session's dock),
  // while the hint still holds the 169 of an earlier, running visit.
  mod.publishComposerDockHeight('session-a', 135);
  mod.rememberComposerDockHeight('session-a', 169);

  const sample = mod.syncComposerDockHeightFromDom('session-a');
  // Reporting "the value did not change" is not "the dock could not be
  // measured": conflating the two made a reveal fall back to the stale 169 and
  // release a submitted-turn runway against the taller reserve.
  assert.deepEqual(sample, { measured: true, changed: false, height: 135 });
  assert.equal(style.getPropertyValue('--composer-dock-height'), '135px');
  assert.deepEqual(writes, ['135px']);
  assert.equal(mod.recallComposerDockHeight('session-a'), 135, 'the measurement refreshes the hint');

  // The hint can no longer poison the value, because it was replaced.
  assert.equal(mod.applyRememberedComposerDockHeight('session-a').changed, false);
  assert.equal(style.getPropertyValue('--composer-dock-height'), '135px');
});

test('only a dock that cannot be measured falls back to the hint', async () => {
  const { style } = installDocument({ dockHeight: null });
  const mod = await loadModule();
  mod.resetComposerDockHeights();
  mod.rememberComposerDockHeight('session-a', 169);

  assert.deepEqual(mod.syncComposerDockHeightFromDom('session-a'), {
    measured: false,
    changed: false,
    height: null,
  });
  assert.deepEqual(mod.applyRememberedComposerDockHeight('session-a'), {
    measured: false,
    changed: true,
    height: 169,
  });
  assert.equal(style.getPropertyValue('--composer-dock-height'), '169px');
  assert.equal(
    mod.isComposerDockHeightPublished('session-a'),
    false,
    'a hint never claims the dock for a session',
  );
});

test('a session is published only once the composer sends its own height', async () => {
  installDocument();
  const mod = await loadModule();
  mod.resetComposerDockHeights();
  const seen = [];
  mod.waitForComposerDockHeight('session-a', () => seen.push('a'));
  mod.waitForComposerDockHeight('session-b', () => seen.push('b'));
  assert.equal(mod.isComposerDockHeightPublished('session-a'), false);

  // The dock is published for one session at a time; the other pane keeps
  // waiting instead of measuring a dock that is not its own.
  mod.publishComposerDockHeight('session-b', 169);
  assert.deepEqual(seen, ['b']);
  assert.equal(mod.isComposerDockHeightPublished('session-a'), false);
  assert.equal(mod.isComposerDockHeightPublished('session-b'), true);

  // An unchanged republication still releases waiters: they wait for
  // readiness, not for a value change.
  mod.publishComposerDockHeight('session-a', 169);
  assert.deepEqual(seen, ['b', 'a']);
  assert.equal(mod.isComposerDockHeightPublished('session-b'), false);
  assert.equal(mod.isComposerDockHeightPublished('session-a'), true);

  // An unsubscribed waiter is never called.
  const cancel = mod.waitForComposerDockHeight('session-a', () => seen.push('late'));
  cancel();
  mod.publishComposerDockHeight('session-a', 135);
  assert.deepEqual(seen, ['b', 'a']);
});

test('the hint map is bounded, single-session forgettable and expiring', async () => {
  installDocument();
  const mod = await loadModule();
  mod.resetComposerDockHeights();

  for (let index = 0; index < 40; index += 1) {
    mod.rememberComposerDockHeight(`session-${index}`, 100 + index);
  }
  // Recency, not insertion order forever: the oldest writes are evicted so that
  // visiting sessions cannot grow this map without bound.
  assert.equal(mod.recallComposerDockHeight('session-0'), undefined);
  assert.equal(mod.recallComposerDockHeight('session-39'), 139);
  mod.rememberComposerDockHeight('session-39', 140);
  assert.equal(mod.recallComposerDockHeight('session-39'), 140);

  mod.forgetComposerDockHeight('session-39');
  assert.equal(mod.recallComposerDockHeight('session-39'), undefined);
  assert.equal(mod.recallComposerDockHeight('session-38'), 138, 'only the target is forgotten');

  // A hint is not a durable fact: an old entry may describe a dock that has
  // since grown or shrunk, so it expires instead of being trusted forever.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 31 * 60 * 1000;
    assert.equal(mod.recallComposerDockHeight('session-38'), undefined);
  } finally {
    Date.now = realNow;
  }
});
