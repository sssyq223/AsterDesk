import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import ts from 'typescript';
import * as appearanceColors from '@asterdesk/shared/appearance-colors';

const nativeRequire = createRequire(import.meta.url);
function fixture() {
  let id = 0;
  class Contents extends EventEmitter {
    id = ++id; url = ''; loads = 0; destroyed = false;
    calls = []; focuses = 0; attached = false; detaches = 0;
    debugger = Object.assign(new EventEmitter(), {
      isAttached: () => this.attached,
      attach: () => { this.attached = true; },
      detach: () => { this.attached = false; this.detaches++; this.debugger.emit('detach'); },
      sendCommand: async (method, params) => {
        this.calls.push({ method, params });
        if (method === 'Accessibility.getFullAXTree') return { nodes: [{ nodeId: '1', backendDOMNodeId: this.id * 100,
          role: { value: 'button' }, name: { value: this.url } }] };
        if (method === 'Page.captureScreenshot') return { data: String(this.id) };
        if (method === 'Runtime.evaluate') return { result: { value: this.url } };
        if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        if (method === 'DOM.resolveNode') return { object: { objectId: String(this.id) } };
        return {};
      },
    });
    focus() { this.focuses++; }
    isFocused() { return this.focuses > 0; }
    session = { setPermissionRequestHandler() {} };
    navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    setWindowOpenHandler() {}
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return this.url; }
    isLoading() { return false; }
    async loadURL(url) { this.url = url; this.loads++; this.emit('did-navigate'); }
    close() { this.destroyed = true; this.emit('destroyed'); }
    stop() {}
  }
  const electron = { app: {}, shell: {}, WebContentsView: class {
    webContents = new Contents(); setBounds() {} setVisible() {} setBackgroundColor() {}
  } };
  const surfaces = { setWindow() {}, create() {
    const wc = new Contents();
    return { native: { webContents: wc }, webContents: wc, ready: Promise.resolve(wc), get destroyed() { return wc.destroyed; },
      setBounds(bounds) { this.bounds = bounds; }, setVisible(visible) { this.visible = visible; }, destroy() { wc.close(); } };
  } };
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.json')) return JSON.parse(readFileSync(file, 'utf8'));
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    } }).outputText;
    const require = name => name === '@asterdesk/shared/appearance-colors' ? appearanceColors : name === './work-panel-surface' ? { workPanelSurfaces: surfaces } : name === 'electron' ? electron : name.startsWith('.')
      ? load(resolve(dirname(file), /\.(ts|json)$/.test(name) ? name : name + '.ts')) : nativeRequire(name);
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

test('browser presence ends after the call and retains snapshot handles and the connection', async () => {
  const f=fixture();const a=await agentPage(f,'A',local);const signal=new AbortController().signal;
  const snapshot=await f.host.withActivity({sessionId:'A',turnId:'t1',signal},()=>f.host.snapshot('A'));
  assert.ok(f.states.some(s=>s.agentConnected===true));
  assert.equal(f.states.at(-1).agentConnected,false);
  assert.equal(a.debugger.isAttached(),true);
  await f.host.withActivity({sessionId:'A',turnId:'t1',signal},()=>f.host.click(uidOf(snapshot),'A'));
  assert.equal(f.states.at(-1).agentConnected,false);
  assert.equal(a.detaches,0);
});

test('cancelled/ended browser calls cannot restore presence after their late completion', async () => {
  for(const cancel of [true,false]) {
    const f=fixture();const a=await agentPage(f,'A',local);const controller=new AbortController();
    const original=a.debugger.sendCommand;let release;
    a.debugger.sendCommand=async(method,params)=>{
      if(method==='Runtime.evaluate'&&params.expression==='pending fixture')return new Promise(resolve=>{release=resolve;});
      return original(method,params);
    };
    const pending=f.host.withActivity({sessionId:'A',turnId:'t1',signal:controller.signal},()=>f.host.evaluate('pending fixture','A'));
    while(!release)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.states.at(-1).agentConnected,true);
    if(cancel)controller.abort();else f.host.endActivity('A','t1');
    assert.equal(f.states.at(-1).agentConnected,false);
    release({result:{value:'done'}});await pending;
    assert.equal(f.states.at(-1).agentConnected,false);
    assert.equal(a.debugger.isAttached(),true);
  }
});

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

test('closing and reopening the same empty browser ID clears the last page state', async () => {
  const f = fixture();
  const key = tab('A');
  f.host.setChromeSession('A', key);
  await f.host.navigate({ url: local }, undefined, false);
  assert.equal(f.states.at(-1).url, local);
  f.host.disposeTab(key);
  f.host.setChromeSession('A', key);
  assert.equal(f.pane.getState(), null);
  assert.equal(f.states.at(-1).tabId, key);
  assert.equal(f.states.at(-1).url, '', 'reusing a closed ID must publish the blank state');
  assert.equal(f.states.at(-1).title, '');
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
  assert.equal(result.url, linux, 'background navigation must actually load its own page');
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

test('background automation reads its own page without selecting it', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  await f.host.navigate({ url: local + 'background' }, 'A');
  assert.equal(f.pane.getWebContents(), b);
  assert.equal(a.getURL(), local + 'background');
  assert.equal(f.host.getState('A').url, local + 'background');
  assert.equal(f.host.getState('B').url, linux);
  await assert.rejects(f.host.snapshot('missing'), /available|session/i);
});

const uidOf = snapshot => snapshot.tree.match(/- (\S+) /)[1];
test('real Host/Pane/CDP keep interleaved snapshots, console, evaluate and screenshots isolated', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  const [sa, sb] = await Promise.all([f.host.snapshot('A'), f.host.snapshot('B')]);
  assert.equal(sa.url, local); assert.equal(sb.url, linux);
  assert.notEqual(uidOf(sa), uidOf(sb));
  assert.equal(a.detaches, 0); assert.equal(b.detaches, 0);
  assert.equal(f.pane.getWebContents(), b);
  a.debugger.emit('message', {}, 'Runtime.consoleAPICalled', { args: [{ value: 'only A' }] });
  b.debugger.emit('message', {}, 'Runtime.consoleAPICalled', { args: [{ value: 'only B' }] });
  assert.deepEqual((await f.host.console(10, 'A')).messages.map(m => m.text), ['only A']);
  assert.deepEqual((await f.host.console(10, 'B')).messages.map(m => m.text), ['only B']);
  assert.equal(await f.host.evaluate('location.href', 'A'), local);
  assert.equal(await f.host.evaluate('location.href', 'B'), linux);
  assert.equal((await f.host.screenshot({}, 'A')).data, String(a.id));
  assert.equal((await f.host.screenshot({}, 'B')).data, String(b.id));
  await assert.rejects(f.host.fill(uidOf(sb), 'foreign', 'A'), /unknown or stale uid/);
  await f.host.fill(uidOf(sa), 'own', 'A');
  assert.equal(a.calls.find(c => c.method === 'DOM.resolveNode').params.backendNodeId, a.id * 100);
  assert.equal(a.focuses, 0, 'targeted DOM fill must not focus host/guest WebContents');
  await f.host.click(uidOf(sa), 'A');
  await f.host.cdpCommand('Input.insertText', { text: 'only A' }, 'A');
  await f.host.cdpCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k' }, 'A');
  assert.deepEqual(a.calls.find(c => c.method === 'Emulation.setFocusEmulationEnabled').params, { enabled: true });
  assert.deepEqual(a.calls.find(c => c.method === 'Input.insertText').params, { text: 'only A' });
  assert.deepEqual(a.calls.find(c => c.method === 'Input.dispatchKeyEvent').params, { type: 'keyDown', key: 'k' });
  await assert.rejects(f.host.cdpCommand('Page.bringToFront', {}, 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  assert.equal(a.focuses, 0); assert.equal(b.focuses, 0);
  assert.ok(!a.calls.some(c => c.method === 'Page.bringToFront'));
  assert.ok(!b.calls.some(c => c.method.startsWith('Input.') || c.method.startsWith('Emulation.')));
  assert.equal(f.pane.getWebContents(), b);
  // Foreground input still uses the original focus protection and A's own snapshot.
  f.host.setChromeSession('A', tab('A', local)); f.pane.setVisible(true);
  await f.host.click(uidOf(sa), 'A');
  assert.equal(a.calls.find(c => c.method === 'DOM.getBoxModel').params.backendNodeId, a.id * 100);
  assert.ok(a.calls.some(c => c.method === 'Input.dispatchMouseEvent'));
  assert.ok(!b.calls.some(c => c.method.startsWith('Input.')));
  f.host.disposeTab(tab('A', local));
  assert.equal(a.debugger.listenerCount('message'), 0); assert.equal(a.listenerCount('did-navigate'), 2);
  assert.equal(f.host.controllers.has(a.id), false);
  assert.equal((await f.host.snapshot('B')).url, linux);
  f.host.disposeGuest();
  assert.equal(f.host.controllers.size, 0); assert.equal(b.debugger.listenerCount('message'), 0);
});

test('missing context, foreign tabs, failed targets and closed guests never fall back to visible B', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  await assert.rejects(f.host.snapshot(), /calling session/);
  await assert.rejects(f.host.navigate({ url: local }), /calling session/);
  await assert.rejects(f.host.navigate({ url: local }, 'A', true, tab('B', linux)), /does not belong/);
  a.loadURL = async () => { throw new Error('fixture load failed'); };
  await assert.rejects(f.host.navigate({ url: local + 'failure' }, 'A'), /fixture load failed/);
  await assert.rejects(f.host.snapshot('A'), /fixture load failed/);
  await assert.rejects(f.host.screenshot({}, 'A'), /fixture load failed/);
  assert.equal(f.pane.getWebContents(), b); assert.equal(b.url, linux);
  f.host.disposeTab(tab('A', local));
  await assert.rejects(f.host.evaluate('location.href', 'A'), /not available/);
});

test('tool navigation that awaits roots remains owned by A when UI switches to B', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  f.host.setChromeSession('A', tab('A', local));
  let finish; f.setRoot(() => new Promise(resolve => { finish = resolve; }));
  const loading = f.host.navigate({ url: local + 'later' }, 'A');
  f.host.setChromeSession('B', tab('B', linux)); finish(null);
  assert.equal((await loading).url, local + 'later');
  assert.equal(f.pane.getWebContents(), b); assert.equal(a.loads, 2); assert.equal(b.loads, 1);
});

test('session cleanup closes named and pending pages, invalidates root waits, and preserves B', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  await f.host.snapshot('A');
  await f.host.navigate({ url: local + 'pending', newTab: true }, 'A');
  await f.host.snapshot('A');
  const pending = [...f.pane.entries.values()].find(e => e.pendingLocation === local + 'pending').view;
  assert.deepEqual(pending.bounds, { x: 0, y: 0, width: 1024, height: 768 });
  assert.notEqual(pending.visible, true);
  let finish; f.setRoot(() => new Promise(resolve => { finish = resolve; }));
  const loading = f.host.navigate({ url: local + 'late' }, 'A');
  f.host.disposeSession('A'); finish(null);
  await assert.rejects(loading, /closed/);
  assert.equal(a.destroyed, true); assert.equal(pending.destroyed, true);
  assert.equal(f.pane.getWebContents(), b); assert.equal(f.host.controllers.size, 0);
  assert.equal((await f.host.snapshot('B')).url, linux);
  const delayed = f.host.navigate({ url: linux + 'late' }, 'B');
  f.host.disposeGuest(); finish(null);
  await assert.rejects(delayed, /closed/);
  assert.equal(f.pane.entries.size, 0);
});

test('DOM guests cannot silently fall back to native focus when their host is missing', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const snapshot = await f.host.snapshot('A');
  const view = [...f.pane.entries.values()].find(e => e.view.webContents === a).view;
  view.native = null; f.pane.setVisible(true);
  await assert.rejects(f.host.click(uidOf(snapshot), 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  assert.equal(a.focuses, 0);
  a.hostWebContents = { isDestroyed: () => false, executeJavaScript: async () => false };
  await assert.rejects(f.host.click(uidOf(snapshot), 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  assert.equal(a.focuses, 0, 'host admission rejection must remain authoritative');
  f.pane.setVisible(false);
  await assert.rejects(f.host.cdpCommand('Input.insertText', { text: 'hidden DOM' }, 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  assert.ok(!a.calls.some(c => c.method.startsWith('Emulation.')));
});

for (const sameSession of [true, false]) {
  test(`DOM fill preserves composer focus in ${sameSession ? 'the same' : 'another'} conversation`, async () => {
    const f = fixture(); const a = await agentPage(f, 'A', local);
    if (!sameSession) await agentPage(f, 'B', linux);
    f.pane.setVisible(true);
    const snapshot = await f.host.snapshot('A');
    let composerFocused = true;
    const events = [];
    class Input {
      isConnected = true; stored = '';
      get value() { return this.stored; } set value(value) { this.stored = value; }
      matches() { return false; } closest() { return null; }
      focus() { composerFocused = false; } dispatchEvent(event) { events.push(event.type); }
    }
    const field = new Input();
    const original = a.debugger.sendCommand;
    a.debugger.sendCommand = async (method, params) => {
      if (method === 'Runtime.callFunctionOn') {
        new Function('HTMLInputElement', 'HTMLTextAreaElement', 'return (' + params.functionDeclaration + ')')(Input, class {}).call(field, params.arguments[0].value);
      }
      return original(method, params);
    };
    await f.host.fill(uidOf(snapshot), 'agent text', 'A');
    assert.equal(field.value, 'agent text');
    assert.deepEqual(events, ['input','change']);
    assert.equal(composerFocused, true, 'DOM element.focus must not blur the composer');
    assert.equal(a.focuses, 0);
  });
}

test('visible native browser input does not claim focus from the composer', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  f.pane.setWindow({isDestroyed:()=>false,isFocused:()=>true,webContents:{isDestroyed:()=>false}});
  f.pane.setVisible(true);
  const snapshot = await f.host.snapshot('A');
  await f.host.click(uidOf(snapshot), 'A');
  await f.host.cdpCommand('Input.insertText', {text:'agent text'}, 'A');
  assert.equal(a.focuses, 0);
  assert.ok(a.calls.some(c=>c.method === 'Emulation.setFocusEmulationEnabled' && c.params.enabled));
  assert.ok(!a.calls.some(c=>c.method === 'Page.bringToFront'));
});

test('visible webview beside the composer uses DOM activation and refuses raw keyboard input', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const owner = {isDestroyed:()=>false};
  f.pane.setWindow({isDestroyed:()=>false,isFocused:()=>true,webContents:owner});
  [...f.pane.entries.values()].find(e=>e.view.webContents===a).view.native=null;
  a.hostWebContents=owner; f.pane.setVisible(true);
  const snapshot=await f.host.snapshot('A');
  const original=a.debugger.sendCommand;
  a.debugger.sendCommand=async (method,params)=>{
    const result=await original(method,params);
    if(method==='Runtime.callFunctionOn') return {result:{value:{x:10,y:10}}};
    return result;
  };
  await f.host.click(uidOf(snapshot),'A');
  assert.equal(a.focuses,0);
  assert.ok(a.calls.some(c=>c.method==='Runtime.callFunctionOn'));
  for(const method of ['Input.insertText','Input.dispatchKeyEvent','Page.bringToFront']) {
    await assert.rejects(f.host.cdpCommand(method,{},'A'),{code:'BROWSER_INPUT_FOCUS_FAILED'});
  }
  assert.ok(!a.calls.some(c=>c.method.startsWith('Input.') || c.method.startsWith('Emulation.')));
});

test('foreground browser input uses existing user focus and stops when that focus moves', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  let focused = true;
  f.pane.setWindow({isDestroyed:()=>false,isFocused:()=>true,webContents:{isDestroyed:()=>false}});
  f.pane.setVisible(true);
  a.isFocused = () => focused;
  const snapshot = await f.host.snapshot('A');
  await f.host.click(uidOf(snapshot), 'A');
  assert.equal(a.focuses, 0, 'already focused guests need no focus calls');
  assert.ok(!a.calls.some(c=>c.method === 'Emulation.setFocusEmulationEnabled'));
  focused = false;
  await f.host.cdpCommand('Input.insertText', {text:'background text'}, 'A');
  assert.equal(a.focuses, 0);
  assert.ok(a.calls.some(c=>c.method === 'Emulation.setFocusEmulationEnabled' && c.params.enabled));
  await assert.rejects(f.host.cdpCommand('Page.bringToFront', {}, 'A'), {code:'BROWSER_INPUT_FOCUS_FAILED'});
});

test('losing focus while foreground emulation is reset aborts raw input dispatch', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  let focused = false;
  f.pane.setWindow({isDestroyed:()=>false,isFocused:()=>true,webContents:{isDestroyed:()=>false}});
  f.pane.setVisible(true); a.isFocused = () => focused;
  await f.host.cdpCommand('Input.insertText', {text:'first'}, 'A');
  const original = a.debugger.sendCommand;
  a.debugger.sendCommand = async (method, params) => {
    const result = await original(method, params);
    if(method === 'Emulation.setFocusEmulationEnabled' && !params.enabled) focused=false;
    return result;
  };
  focused=true;
  await assert.rejects(f.host.cdpCommand('Input.insertText', {text:'must not send'}, 'A'), {code:'BROWSER_INPUT_FOCUS_FAILED'});
  assert.equal(a.calls.filter(c=>c.method === 'Input.insertText').length,1);
  assert.equal(a.focuses,0);
});

test('session deletion during native input preparation never dispatches or falls back', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  const original = a.debugger.sendCommand;
  a.debugger.sendCommand = async (method, params) => {
    const result = await original(method, params);
    if (method === 'Emulation.setFocusEmulationEnabled') f.host.disposeSession('A');
    return result;
  };
  await assert.rejects(f.host.cdpCommand('Input.insertText', { text: 'deleted' }, 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  assert.ok(!a.calls.some(c => c.method.startsWith('Input.')));
  assert.ok(!b.calls.some(c => c.method.startsWith('Input.')));
  assert.equal(a.focuses, 0); assert.equal(b.focuses, 0);
  assert.equal(f.pane.getWebContents(), b);
});

test('owned hidden DOM click is synthetic target-local activation, never raw input', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  const sa = await f.host.snapshot('A'); const sb = await f.host.snapshot('B');
  const view = [...f.pane.entries.values()].find(e => e.view.webContents === a).view;
  view.native = null;
  const owner = { isDestroyed: () => false, executeJavaScript: () => { throw new Error('must not focus host'); } };
  f.pane.setWindow({ isDestroyed: () => false, webContents: owner });
  a.hostWebContents = owner;
  const original = a.debugger.sendCommand;
  let fail = false;
  a.debugger.sendCommand = async (method, params) => {
    const result = await original(method, params);
    if (method === 'Runtime.releaseObject') throw new Error('object context already destroyed');
    if (method === 'Runtime.callFunctionOn') {
      assert.equal(params.objectId, String(a.id));
      assert.doesNotMatch(params.functionDeclaration, /\.focus\(|scrollIntoView/);
      const element = { isConnected: true, matches: () => false, closest: () => null, getClientRects: () => [{}], getBoundingClientRect: () => ({ x: 2, y: 4, width: 10, height: 20 }), click() { this.clicked = true; } };
      if (fail) return { exceptionDetails: { text: 'unsupported element' } };
      const value = new Function('getComputedStyle', 'return (' + params.functionDeclaration + ')')(() => ({ visibility: 'visible' })).call(element);
      assert.equal(element.clicked, true);
      return { result: { value } };
    }
    return result;
  };
  const click = await f.host.click(uidOf(sa), 'A');
  assert.deepEqual(click, { x: 7, y: 14, label: `button ${JSON.stringify(local)}` });
  assert.ok(a.calls.some(c => c.method === 'Runtime.releaseObject'));
  await assert.rejects(f.host.click(uidOf(sb), 'A'), /unknown or stale/);
  fail = true; await assert.rejects(f.host.click(uidOf(sa), 'A'), /unsupported element/);
  for (const method of ['Input.insertText', 'Input.dispatchKeyEvent', 'Page.bringToFront']) {
    await assert.rejects(f.host.cdpCommand(method, {}, 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  }
  assert.ok(!a.calls.some(c => c.method.startsWith('Input.') || c.method === 'Page.bringToFront'));
  assert.equal(a.focuses, 0); assert.equal(b.focuses, 0); assert.equal(f.pane.getWebContents(), b);
  a.hostWebContents = { isDestroyed: () => false };
  await assert.rejects(f.host.click(uidOf(sa), 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
  a.hostWebContents = owner; f.host.disposeSession('A');
  await assert.rejects(f.host.click(uidOf(sa), 'A'), /not available/);
});

for (const phase of ['DOM.resolveNode', 'Runtime.callFunctionOn']) {
  test(`hidden DOM click cannot continue after session deletion during ${phase}`, async () => {
    const f = fixture(); const a = await agentPage(f, 'A', local);
    await agentPage(f, 'B', linux);
    const snapshot = await f.host.snapshot('A');
    [...f.pane.entries.values()].find(e => e.view.webContents === a).view.native = null;
    const owner = { isDestroyed: () => false };
    f.pane.setWindow({ isDestroyed: () => false, webContents: owner });
    a.hostWebContents = owner;
    const original = a.debugger.sendCommand;
    a.debugger.sendCommand = async (method, params) => {
      const result = await original(method, params);
      if (method === phase) f.host.disposeSession('A');
      return result;
    };
    await assert.rejects(f.host.click(uidOf(snapshot), 'A'), { code: 'BROWSER_INPUT_FOCUS_FAILED' });
    if (phase === 'DOM.resolveNode') assert.ok(!a.calls.some(c => c.method === 'Runtime.callFunctionOn'));
    assert.ok(!a.calls.some(c => c.method.startsWith('Input.') || c.method === 'Page.bringToFront'));
    assert.equal((await f.host.snapshot('B')).url, linux);
  });
}
test('new address wins if an older root lookup completes after it', async () => {
  const f = fixture(); await agentPage(f, 'A', local);
  let releaseFirst;
  f.setRoot(() => new Promise(resolve => { releaseFirst = resolve; }));
  const older = f.host.navigate({ url: linux }, undefined, false);
  f.setRoot(async () => null);
  const url = 'https://example.org/newer';
  await f.host.navigate({ url }, undefined, false);
  releaseFirst(null);
  await assert.rejects(older, /superseded/);
  assert.equal(f.pane.getState().url, url);
});
