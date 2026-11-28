import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * The composer dock height is stored on `documentElement`, while retained
 * session panes all stay mounted (ADR 0137) and each session's dock has its own
 * height. These tests pin the two rules that keep a switch from shifting rows:
 * the value is remembered per session, and it is only written when it changes.
 */
function installDocument() {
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
  globalThis.document = { documentElement: { style } };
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
  assert.equal(mod.applyRememberedComposerDockHeight('running-session'), true);
  assert.equal(style.getPropertyValue('--composer-dock-height'), '275px');

  // An unknown session must not touch the property.
  assert.equal(mod.applyRememberedComposerDockHeight('never-seen'), false);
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
