import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import ts from 'typescript';

const nativeRequire = createRequire(import.meta.url);
function fixture() {
  let id = 0;
  class Contents extends EventEmitter {
    id = ++id; url = ''; loads = 0; destroyed = false;
    session = { setPermissionRequestHandler() {} };
    navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    setWindowOpenHandler() {}
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return this.url; }
    isLoading() { return false; }
    async loadURL(url) { this.url = url; this.loads++; }
    close() { this.destroyed = true; }
    stop() {}
  }
  const electron = { app: {}, shell: {}, WebContentsView: class {
    webContents = new Contents(); setBounds() {} setVisible() {} setBackgroundColor() {}
  } };
  const surfaces = { setWindow() {}, create() {
    const wc = new Contents();
    return { webContents: wc, ready: Promise.resolve(wc), get destroyed() { return wc.destroyed; },
      setBounds() {}, setVisible() {}, destroy() { wc.close(); } };
  } };
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    } }).outputText;
    const require = name => name === './work-panel-surface' ? { workPanelSurfaces: surfaces } : name === 'electron' ? electron : name.startsWith('.')
      ? load(resolve(dirname(file), name + '.ts')) : nativeRequire(name);
    vm.runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: file })(require, module, module.exports);
    return module.exports;
  }
  const { BrowserPane } = load(resolve('electron/main/browser-view.ts'));
  const { BrowserHost } = load(resolve('electron/main/browser-host.ts'));
  const states = [], announcements = [];
  const pane = new BrowserPane(state => states.push(state));
  let root = async () => null;
  const host = new BrowserHost({ pane, isPluginLoaded: () => true,
    getFileRoot: (...args) => root(...args), onState: state => states.push(state),
    onNavigate: (session, url) => announcements.push({ session, url }),
  });
  return { pane, host, states, announcements, setRoot: fn => { root = fn; } };
}
const local = 'http://127.0.0.1:5173/';
const linux = 'https://linux.do/';
const tab = (session, url) => `session:${session}:plugin:pi.browser/browser${url ? ':' + encodeURIComponent(url) : ''}`;

async function agentPage(f, session, url) {
  f.host.setChromeSession(session, tab(session));
  await f.host.navigate({ url }, session);
  f.host.setChromeSession(session, tab(session, url));
  return f.pane.getWebContents();
}

test('A local page and B Linux DO remain independent across repeated switches', async () => {
  const f = fixture();
  const a = await agentPage(f, 'A', local);
  f.host.setChromeSession('B', tab('B'));
  assert.equal(f.pane.getState(), null);
  assert.equal(f.states.at(-1).url, '', 'new session must clear the shared address bar');
  assert.equal(f.states.at(-1).tabId, tab('B'));
  await f.host.navigate({ url: linux }, undefined, false);
  const b = f.pane.getWebContents();
  assert.notEqual(a, b);
  for (let i = 0; i < 3; i++) {
    f.host.setChromeSession('A', tab('A', local));
    assert.equal(f.pane.getWebContents(), a); assert.equal(a.getURL(), local);
    f.host.setChromeSession('B', tab('B'));
    assert.equal(f.pane.getWebContents(), b); assert.equal(b.getURL(), linux);
  }
  assert.equal(a.loads, 1); assert.equal(b.loads, 1);
});

test('agent browsing tab belongs to its conversation, not the last active agent', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  assert.notEqual(a, b); assert.equal(a.getURL(), local);
  f.host.setChromeSession('A', tab('A', local));
  await f.host.navigate({ url: local + 'settings' }, 'A');
  assert.equal(f.pane.getWebContents(), a);
  assert.equal(b.getURL(), linux);
});

test('a pending page cannot be adopted by another session, even for the same URL', async () => {
  const f = fixture();
  f.host.setChromeSession('A', tab('A'));
  await f.host.navigate({ url: local }, 'A');
  const a = f.pane.getWebContents();
  f.host.setChromeSession('B', tab('B', local));
  assert.equal(f.pane.getState(), null);
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getWebContents(), a);
});

test('same-session pending page never replaces an existing tab or an unrelated URL tab', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  await f.host.navigate({ url: linux, newTab: true }, 'A');
  const pending = f.pane.getWebContents();
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getWebContents(), a); assert.equal(a.isDestroyed(), false);
  f.host.setChromeSession('A', tab('A', 'https://example.com/'));
  assert.equal(f.pane.getState(), null);
  f.host.setChromeSession('A', tab('A', linux));
  assert.equal(f.pane.getWebContents(), pending);
});

test('background navigation does not rebind the visible page or report it as the result', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const result = await f.host.navigate({ url: linux }, 'B');
  assert.equal(result, null);
  assert.equal(f.pane.getWebContents(), a); assert.equal(a.getURL(), local);
  assert.equal(f.announcements.at(-1).session, 'B');
});

test('switching sessions during file-root lookup cannot navigate the new session', async () => {
  const f = fixture(); await agentPage(f, 'A', local);
  let finish; f.setRoot(() => new Promise(resolve => { finish = resolve; }));
  const loading = f.host.navigate({ url: linux }, undefined, false);
  f.host.setChromeSession('B', tab('B'));
  finish(null);
  await assert.rejects(loading, /session changed/i);
  assert.equal(f.pane.getState(), null);
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getState().url, local);
});

test('explicit unseen tab key creates a new guest rather than loading the active page', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  await f.pane.navigateAndWait(linux, null, undefined, tab('B'));
  assert.notEqual(f.pane.getWebContents(), a); assert.equal(a.getURL(), local);
});

test('address-bar bridge explicitly opts out of agent-tab navigation', () => {
  const source = readFileSync(resolve('electron/main/plugin-runtime.ts'), 'utf8');
  const route = source.slice(source.indexOf('  private async invokeBrowser('), source.indexOf('      case "action":', source.indexOf('  private async invokeBrowser(')));
  assert.match(route, /this\.services\.browser\.navigate\(/);
  assert.match(route, /undefined, false\)/);
});


test('actual UI bridge navigates the visible session instead of its previous agent tab', async () => {
  const source = readFileSync(resolve('electron/main/plugin-runtime.ts'), 'utf8');
  const tree = ts.createSourceFile('runtime.ts', source, ts.ScriptTarget.Latest, true);
  const runtime = tree.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === 'PluginRuntime');
  const method = runtime.members.find(n => n.name?.getText(tree) === 'invokeBrowser');
  assert.ok(method);
  const code = ts.transpileModule('class Bridge {' + method.getText(tree) + '}', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const Bridge = new Function(code + ';return Bridge;')();
  const f = fixture(); const a = await agentPage(f, 'A', local);
  f.host.setChromeSession('B', tab('B'));
  const bridge = new Bridge(); let permissionChecks = 0;
  bridge.assertPermission = (_, name) => { assert.equal(name, 'browser.cdp'); permissionChecks++; };
  bridge.hostApi = () => ({ browser: {} });
  bridge.services = { browser: { navigate: (...args) => f.host.navigate(...args) } };
  const state = await bridge.invokeBrowser({}, 'navigate', { url: linux });
  assert.equal(state.url, linux); assert.equal(state.tabId, tab('B'));
  assert.equal(permissionChecks, 1); assert.equal(a.getURL(), local);
  assert.equal(f.announcements.length, 1, 'address bar must not announce another agent tab');
});
