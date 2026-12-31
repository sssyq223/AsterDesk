import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const { buildSync } = createRequire(require.resolve('vite/package.json'))('esbuild');
const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL('../electron/main/browser-login-popup.ts', import.meta.url))],
  external: ['electron'], platform: 'node', format: 'cjs', write: false, bundle: true,
});
const url = 'https://login.example.test/';
function fixture() {
  let now = 100;
  const external = [];
  const module = {};
  runInNewContext(outputFiles[0].text, {
    module, URL, performance: { now: () => now },
    require(name) {
      assert.equal(name, 'electron');
      return { shell: { openExternal: target => external.push(target) } };
    },
  });
  const owner = Object.assign(new EventEmitter(), {
    isVisible: () => true, isMinimized: () => false, isDestroyed: () => false,
  });
  const contents = () => Object.assign(new EventEmitter(), {
    session: {}, getURL: () => 'https://app.example.test/', isDestroyed: () => false,
    setWindowOpenHandler(handler) { this.open = handler; },
  });
  const page = contents();
  const revoke = module.exports.bindLoginPopup(page, () => owner);
  function adopt(target = url) {
    const child = Object.assign(new EventEmitter(), {
      webContents: contents(), visible: false, destroyed: false,
      show() { this.visible = true; }, isDestroyed() { return this.destroyed; },
      destroy() { this.destroyed = true; this.emit('closed'); },
    });
    page.emit('did-create-window', child, { url: target });
    return child;
  }
  return {
    owner, page, adopt, revoke, external, advance(ms) { now += ms; },
    input(type = 'mouseDown') { page.emit('input-event', {}, { type }); },
    request(overrides) { return page.open({ url, disposition: 'new-window', features: 'width=420', ...overrides }); },
  };
}

test('only an active web document with fresh qualifying input and popup intent gets a child', () => {
  const f = fixture();
  f.input('mouseMove');
  assert.equal(f.request().action, 'deny');
  f.owner.isVisible = () => false;
  f.input();
  f.owner.isVisible = () => true;
  assert.equal(f.request().action, 'deny');
  f.page.getURL = () => 'file:///local';
  f.input();
  f.page.getURL = () => url;
  assert.equal(f.request().action, 'deny');
  f.input();
  f.advance(5001);
  assert.equal(f.request().action, 'deny');
  f.input('keyDown');
  assert.equal(f.request({ disposition: 'foreground-tab' }).action, 'deny');
  assert.equal(f.request({ features: ' ' }).action, 'deny');
  assert.equal(f.external.at(-1), url);
  const count = f.external.length;
  for (const target of ['file:///local', 'javascript:void(0)', 'data:text/html,x']) {
    assert.equal(f.request({ url: target }).action, 'deny');
  }
  assert.equal(f.external.length, count);
  f.advance(5000);
  const result = f.request();
  assert.equal(result.action, 'allow');
  const { parent, show, webPreferences: prefs } = result.overrideBrowserWindowOptions;
  assert.equal(parent, f.owner);
  assert.equal(show, false);
  assert.equal(prefs.session, f.page.session);
  for (const key of ['sandbox', 'contextIsolation', 'webSecurity']) assert.equal(prefs[key], true);
  for (const key of ['nodeIntegration', 'nodeIntegrationInWorker', 'nodeIntegrationInSubFrames', 'webviewTag']) {
    assert.equal(prefs[key], false);
  }
  assert.equal(prefs.preload, undefined);
});

test('revalidate before showing and recover on new input after an abandoned creation', () => {
  for (const invalidate of [f => f.advance(5001), f => f.revoke(), f => { f.owner.isMinimized = () => true; }]) {
    const f = fixture();
    f.input();
    assert.equal(f.request().action, 'allow');
    assert.equal(f.request().action, 'deny');
    invalidate(f);
    const child = f.adopt();
    assert.equal(child.visible, false);
    assert.equal(child.destroyed, true);
  }
  const f = fixture();
  f.input();
  assert.equal(f.request().action, 'allow');
  f.advance(5001);
  f.input();
  assert.equal(f.request().action, 'allow');
  assert.equal(f.adopt('file:///local').destroyed, true);
  const child = f.adopt();
  assert.equal(child.visible, true);
  assert.equal(f.adopt().destroyed, true);
  child.destroy();
  assert.equal(f.request().action, 'deny');
});

test('deny nested windows and unsafe navigations, including redirects', () => {
  const f = fixture();
  f.input();
  f.request();
  const { webContents } = f.adopt();
  assert.equal(webContents.open({ url }).action, 'deny');
  for (const event of ['will-frame-navigate', 'will-redirect']) {
    for (const target of [url, 'file:///local', 'data:text/html,x', 'custom:action']) {
      let blocked = false;
      webContents.emit(event, { isMainFrame: true, url: target, preventDefault() { blocked = true; } });
      assert.equal(blocked, target !== url);
    }
  }
});

test('owner loss, document change and teardown revoke grants and close the active child', () => {
  for (const event of ['hide', 'minimize', 'closed', 'did-start-navigation', 'render-process-gone', 'destroyed']) {
    for (const opened of [true, false]) {
      const f = fixture();
      f.input();
      let child;
      if (opened) {
        f.request();
        child = f.adopt();
        f.page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
        assert.equal(child.destroyed, false);
      }
      const source = ['hide', 'minimize', 'closed'].includes(event) ? f.owner : f.page;
      source.emit(event, { isMainFrame: true, isSameDocument: false });
      if (child) assert.equal(child.destroyed, true);
      assert.equal(f.request().action, 'deny');
      assert.equal(f.owner.listenerCount('hide'), 0);
    }
  }
});
