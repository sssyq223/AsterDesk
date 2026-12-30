import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import * as shared from '@asterdesk/shared';
import * as appearanceColors from '@asterdesk/shared/appearance-colors';
import * as protocol from '@asterdesk/shared/protocol';

const nativeRequire = createRequire(import.meta.url);
const mainDirectory = fileURLToPath(new URL('../electron/main/', import.meta.url));
const bounds = { x: 12, y: 24, width: 800, height: 600 };
const owner = { sessionId: 'surface-session', tabId: 'surface-tab' };

// Keep the three lifecycle owners real; only Electron and network policy are external doubles.
function fixture(t) {
  const partitions = new Map();
  const routes = [];
  let nextId = 0;
  const timers = new Set();
  const schedule = (callback, delay, ...args) => {
    const timer = setTimeout((...values) => {
      timers.delete(timer);
      callback(...values);
    }, delay, ...args);
    timers.add(timer);
    return timer;
  };
  const cancel = timer => {
    timers.delete(timer);
    clearTimeout(timer);
  };
  class Contents extends EventEmitter {
    id = ++nextId;
    destroyed = false;
    url = '';
    constructor(partition, url = '') {
      super();
      this.session = partition;
      this.url = url;
    }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    setWindowOpenHandler() {}
    send() {}
    async loadURL(url) { this.url = url; }
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('destroyed');
    }
  }
  const electron = {
    app: {},
    ipcMain: { handle() {} },
    session: { fromPartition(partition) {
      if (!partitions.has(partition)) partitions.set(partition, new EventEmitter());
      return partitions.get(partition);
    } },
    shell: { openExternal() { assert.fail('Reveal must not open external URLs'); } },
  };
  const cache = new Map();
  const modules = {
    electron,
    '@asterdesk/shared': shared,
    '@asterdesk/shared/appearance-colors': appearanceColors,
    '@asterdesk/shared/protocol': protocol,
    './main-state': { state: {} },
    './plugin-panel-host': {
      pluginSessionPartition: id => `persist:test-plugin-${id}`,
      applyPluginEgressPolicy() {},
    },
  };
  function load(file) {
    if (file.endsWith('.json')) return JSON.parse(readFileSync(file, 'utf8'));
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    } }).outputText;
    const require = name => modules[name] ?? (name.startsWith('.')
      ? load(resolve(dirname(file), /\.(ts|json)$/.test(name) ? name : `${name}.ts`))
      : nativeRequire(name));
    // Select the webview backend locally, without changing the runner's process environment.
    const processFacade = { env: { ...process.env, ASTERDESK_WORK_PANEL_BACKEND: 'webview' } };
    vm.runInThisContext(`(function(require,module,exports,__dirname,process,setTimeout,clearTimeout){${code}\n})`, { filename: file })(
      require, module, module.exports, dirname(file), processFacade, schedule, cancel,
    );
    return module.exports;
  }
  const { WorkPanelSurface, workPanelSurfaces } = load(resolve(mainDirectory, 'work-panel-surface.ts'));
  const { PluginViewHost } = load(resolve(mainDirectory, 'plugin-view-host.ts'));
  const { BrowserPane } = load(resolve(mainDirectory, 'browser-view.ts'));
  const { BrowserHost } = load(resolve(mainDirectory, 'browser-host.ts'));
  const pane = new BrowserPane(() => {});
  const browser = new BrowserHost({
    pane,
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState() {},
    onNavigationError(error) { assert.fail(String(error)); },
    onRevealView: (...args) => routes.push(args),
  });
  const views = new PluginViewHost();
  const frames = [];
  views.onSurface = surface => {
    frames.push(surface);
    browser.setChromeSurface(surface);
  };
  const window = Object.assign(new EventEmitter(), {
    webContents: new Contents(),
    isDestroyed: () => false,
  });
  workPanelSurfaces.setWindow(window);
  views.setWindow(window);
  browser.setChromeSession(owner.sessionId, owner.tabId);
  t.after(() => {
    browser.disposeGuest();
    views.dispose();
    workPanelSurfaces.setWindow(null);
  });

  function open() {
    views.open({
      pluginId: 'pi.browser', viewId: 'browser', locale: 'en', theme: 'dark',
      htmlPath: resolve(mainDirectory, '../../test/fixtures/browser-reveal.html'),
      netDomains: [],
    });
    views.setBounds(bounds);
    views.setVisible('pi.browser', 'browser', true, owner);
    const surface = frames.at(-1)?.surfaceView;
    assert.ok(surface instanceof WorkPanelSurface, 'onSurface must carry the actual WorkPanelSurface');
    return surface;
  }

  async function mount(surface) {
    const descriptor = workPanelSurfaces.snapshot().guests.find(guest => guest.id === surface.id);
    assert.ok(descriptor, 'the plugin-created surface is registered for webview attachment');
    const preferences = {};
    assert.equal(workPanelSurfaces.authorize(window.webContents, preferences, {
      src: descriptor.src, partition: descriptor.partition,
    }), true);
    const contents = new Contents(electron.session.fromPartition(descriptor.partition), descriptor.src);
    window.webContents.emit('did-attach-webview', {}, contents);
    assert.equal(surface.webContents, null, 'attachment waits for the bootstrap document');
    contents.emit('did-finish-load');
    assert.equal(await surface.ready, contents);
    assert.equal(surface.webContents, contents);
    return contents;
  }
  return { browser, views, frames, routes, open, mount, timers };
}

function observe(promise) {
  const result = { status: 'pending' };
  result.done = promise.then(
    () => { result.status = 'resolved'; },
    error => { result.status = 'rejected'; result.error = error; },
  );
  return result;
}

async function assertPending(result, message) {
  // Flush promise reactions only; all deadlines are driven by the mock clock.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(result.status, 'pending', message);
}

function assertUnavailable(result, message) {
  assert.equal(result.status, 'rejected');
  assert.equal(result.error.code, 'UNAVAILABLE');
  assert.match(result.error.message, message);
}

test('actual PluginViewHost surface reaches BrowserHost and reveal waits for mounted, visible, positive bounds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t);
  const result = observe(f.browser.reveal(owner.sessionId));
  assert.deepEqual(f.routes, [[owner.sessionId, undefined]]);
  t.mock.timers.tick(100);
  await assertPending(result, 'no chrome surface is not readiness');

  const surface = f.open();
  const emitted = f.frames.at(-1);
  assert.equal(emitted.surfaceView, surface);
  assert.deepEqual(emitted.bounds, bounds);
  assert.equal(surface.visible, true);
  assert.equal(surface.webContents, null);
  await assertPending(result, 'visible metadata with an unattached real surface is not readiness');

  f.views.setVisible('pi.browser', 'browser', false, owner);
  const contents = await f.mount(surface);
  assert.equal(surface.visible, false);
  await assertPending(result, 'a mounted but hidden surface is not readiness');

  f.views.setBounds({ ...bounds, width: 0 });
  f.views.setVisible('pi.browser', 'browser', true, owner);
  await assertPending(result, 'a mounted zero-width surface is not readiness');
  f.views.setBounds({ ...bounds, height: 0 });
  await assertPending(result, 'a mounted zero-height surface is not readiness');

  f.views.setBounds(bounds);
  await result.done;
  assert.equal(result.status, 'resolved');
  assert.equal(f.frames.at(-1).surfaceView, surface, 'bounds updates retain the exact plugin-owned instance');
  assert.equal(surface.webContents, contents);
  assert.equal(surface.destroyed, false);
  assert.equal(contents.isDestroyed(), false);
  assert.equal(surface.visible, true);
  assert.deepEqual(surface.bounds, bounds);
  await f.browser.reveal(owner.sessionId);
  assert.equal(f.routes.length, 1, 'already live chrome reveals without rerouting');
  assert.equal(f.timers.size, 0, 'successful attachment and reveal clear both deadlines');
  t.mock.timers.tick(5_000);
  assert.equal(result.status, 'resolved');
});

for (const condition of ['missing chrome', 'missing surface reference', 'unmounted', 'hidden', 'zero width', 'zero height', 'destroyed']) {
  test(`reveal times out for ${condition}, even with the correct chrome owner`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t);
    let surface;
    if (condition !== 'missing chrome') {
      surface = f.open();
      if (condition !== 'unmounted') await f.mount(surface);
      // Keep emitted chrome metadata positive/visible to exercise the real surface checks independently.
      if (condition === 'missing surface reference') {
        const { surfaceView: _omitted, ...metadata } = f.frames.at(-1);
        f.browser.setChromeSurface(metadata);
      }
      if (condition === 'hidden') surface.setVisible(false);
      if (condition === 'zero width') surface.setBounds({ ...bounds, width: 0 });
      if (condition === 'zero height') surface.setBounds({ ...bounds, height: 0 });
      if (condition === 'destroyed') surface.webContents.close();
    }
    const result = observe(f.browser.reveal(owner.sessionId));
    assert.deepEqual(f.routes, [[owner.sessionId, undefined]]);
    t.mock.timers.tick(4_999);
    await assertPending(result, `${condition} must not satisfy reveal`);
    t.mock.timers.tick(1);
    await result.done;
    assertUnavailable(result, /did not become visible/);

    // A later legitimate surface can satisfy a fresh request, but cannot revive this failed one.
    if (!surface || surface.destroyed) surface = f.open();
    if (!surface.webContents) await f.mount(surface);
    f.views.setBounds(bounds);
    f.views.setVisible('pi.browser', 'browser', true, owner);
    await f.browser.reveal(owner.sessionId);
    t.mock.timers.tick(5_000);
    assert.equal(f.timers.size, 0, 'a timed-out request leaves no deadline after recovery');
    assertUnavailable(result, /did not become visible/);
  });
}

for (const close of ['session', 'guest']) {
  test(`closing the ${close} rejects an unmounted reveal and cleans up before its deadline`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t);
    const surface = f.open();
    const result = observe(f.browser.reveal(owner.sessionId));
    await assertPending(result, 'an unattached surface must wait');
    if (close === 'session') f.browser.disposeSession(owner.sessionId);
    else f.browser.disposeGuest();
    await result.done;
    assertUnavailable(result, close === 'session' ? /session was closed/ : /view was closed/);
    f.views.close('pi.browser', 'browser');
    assert.equal(surface.destroyed, true);
    assert.equal(f.frames.at(-1), null, 'closing the view clears the BrowserHost chrome through onSurface');
    assert.equal(f.timers.size, 0, 'closing clears both the reveal and attachment deadlines');
    t.mock.timers.tick(15_000);
    assertUnavailable(result, /was closed/);
  });
}
