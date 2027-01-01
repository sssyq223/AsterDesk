import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { resolve, dirname, join, win32 } from 'node:path';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import ts from 'typescript';
import * as appearanceColors from '@asterdesk/shared/appearance-colors';
import * as shared from '@asterdesk/shared';
import * as pluginSdk from '@asterdesk/plugin-sdk';

const nativeRequire = createRequire(import.meta.url);
function fixture(modules = {}, deferGuestReady = false, hostDeps = {}) {
  let id = 0;
  let beforeRequest;
  const opened = [], openedPaths = [], visibility = [];
  const requestSession = Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest(_filter, handler) {
    assert.equal(beforeRequest, undefined, 'shared partition registers a single listener');
    beforeRequest = handler;
  } } });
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
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: String(this.id) } } };
        if (method === 'Page.captureScreenshot') return { data: String(this.id) };
        if (method === 'Runtime.evaluate') return { result: { value: this.url } };
        if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        if (method === 'DOM.resolveNode') return { object: { objectId: String(this.id) } };
        return {};
      },
    });
    focus() { this.focuses++; }
    isFocused() { return this.focuses > 0; }
    session = requestSession;
    navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    setWindowOpenHandler(handler) { this.openWindow = handler; }
    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    getTitle() { return this.url; }
    isLoading() { return false; }
    setAudioMuted(value) { this.muted = value; }
    isCurrentlyAudible() { return this.audible === true; }
    async loadURL(url) { this.url = url; this.loads++; this.emit('did-navigate', {}, url); }
    close() { this.destroyed = true; this.emit('destroyed'); }
    stop() {}
  }
  const electron = { app: {}, shell: { async openExternal(url) { opened.push(url); }, async openPath(path) { openedPaths.push(path); } }, WebContentsView: class {
    webContents = new Contents(); setBounds() {} setVisible() {} setBackgroundColor() {}
  } };
  const createdSurfaces = [];
  const surfaces = { setWindow() {}, create() {
    const wc = new Contents();
    let releaseReady;
    const ready = deferGuestReady ? new Promise(resolve => { releaseReady = () => resolve(wc); }) : Promise.resolve(wc);
    const surface = { native: { webContents: wc }, webContents: wc, ready, releaseReady, get destroyed() { return wc.destroyed; },
      setBounds(bounds) { this.bounds = bounds; }, setVisible(visible) { this.visible = visible; visibility.push([wc.id, visible]); }, destroy() { wc.close(); } };
    createdSurfaces.push(surface);
    return surface;
  } };
  const cache = new Map();
  function load(file) {
    if (file.endsWith('.json')) return JSON.parse(readFileSync(file, 'utf8'));
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} }; cache.set(file, module);
    const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    } }).outputText;
    const require = name => modules[name] ?? (name === '@asterdesk/plugin-sdk' ? pluginSdk : name === '@asterdesk/shared/appearance-colors' ? appearanceColors : name === './work-panel-surface' ? { workPanelSurfaces: surfaces } : name === 'electron' ? electron : name.startsWith('.')
      ? load(resolve(dirname(file), /\.(ts|json)$/.test(name) ? name : name + '.ts')) : nativeRequire(name));
    vm.runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: file })(require, module, module.exports);
    return module.exports;
  }
  const { BrowserPane } = load(resolve('electron/main/browser-view.ts'));
  const { BrowserHost } = load(resolve('electron/main/browser-host.ts'));
  const states = [], announcements = [], restoreErrors = [];
  const pane = new BrowserPane(state => states.push(state));
  let root = async () => [];
  const host = new BrowserHost({ pane, isPluginLoaded: () => true,
    getFileRoots: (...args) => root(...args), onState: state => states.push(state),
    onNavigationError: error => restoreErrors.push(error),
    onNavigate: (session, url) => announcements.push({ session, url }),
    ...hostDeps,
  });
  return { load, pane, host, states, announcements, restoreErrors, opened, openedPaths, visibility, createdSurfaces, setRoot: fn => { root = fn; },
    request: (wc, url) => {
      let decision; beforeRequest({ webContentsId: wc?.id, url, resourceType: 'script' }, value => { decision = value; });
      return decision;
    },
  };
}
const local = 'http://127.0.0.1:5173/';
const linux = 'https://linux.do/';
const tab = (session, url) => `session:${session}:plugin:pi.browser/browser${url ? ':' + encodeURIComponent(url) : ''}`;

test('browser presence spans calls in one turn while snapshot handles and the connection survive cleanup', async () => {
  const f=fixture();const a=await agentPage(f,'A',local);const controller=new AbortController();const signal=controller.signal;
  const snapshot=await f.host.withActivity({sessionId:'A',turnId:'t1',signal},()=>f.host.snapshot('A'));
  const active=f.states.findIndex(s=>s.agentConnected===true);assert.ok(active>=0);
  assert.equal(f.states.at(-1).agentConnected,true);
  controller.abort(Error('tool finished'));
  assert.equal(f.states.at(-1).agentConnected,true);
  assert.equal(a.debugger.isAttached(),true);
  await f.host.withActivity({sessionId:'A',turnId:'t1',signal:new AbortController().signal},()=>f.host.click(uidOf(snapshot),'A'));
  assert.equal(f.states.slice(active).some(s=>s.agentConnected===false),false);
  f.host.endActivity('A','t1');
  assert.equal(f.states.at(-1).agentConnected,false);
  assert.equal(a.debugger.isAttached(),true);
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

test('browser host publishes the selected session and tab on new and adopted surfaces', async () => {
  const f = fixture();
  const a = await agentPage(f, 'A', local);
  const surfaceA = f.createdSurfaces.find(surface => surface.webContents === a);
  assert.equal(surfaceA.owner.sessionId, 'A');
  assert.equal(surfaceA.owner.tabId, tab('A', local));
  f.host.setChromeSession('B', tab('B'));
  await f.host.navigate({ url: linux }, undefined, false);
  const b = f.pane.getWebContents();
  const surfaceB = f.createdSurfaces.find(surface => surface.webContents === b);
  assert.equal(surfaceB.owner.sessionId, 'B');
  assert.equal(surfaceB.owner.tabId, tab('B'));
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getWebContents(), a);
  assert.equal(surfaceA.owner.sessionId, 'A');
  assert.equal(surfaceB.owner.sessionId, 'B');
  f.pane.setTabId(tab('A', local));
  assert.equal(surfaceA.owner.sessionId, 'A', 'internal re-selection preserves ownership');
  f.host.disposeSession('A', 'project-move');
  await f.host.navigate({ url: local }, undefined, false);
  const replacement = f.createdSurfaces.find(surface => surface.webContents === f.pane.getWebContents());
  assert.equal(replacement.owner.sessionId, 'A');
  assert.equal(replacement.owner.tabId, tab('A', local));
});

for (const announce of [false, true]) {
  test(`repeated chrome selection preserves ${announce ? 'agent' : 'manual'} navigation waiting for guest readiness`, async t => {
    const f = fixture({}, true);
    t.after(() => f.host.disposeGuest());
    const key = tab('A', linux);
    f.host.setChromeSession('A', key);
    const loading = f.host.navigate({ url: linux }, announce ? 'A' : undefined, announce);
    // Drain authorization, leaving only the explicitly deferred guest attachment.
    await eventually();
    const surface = f.createdSurfaces[0];
    assert.ok(surface);
    assert.equal(surface.webContents.loads, 0);
    f.host.rememberLocation('A', announce ? linux : local, key);
    f.host.setChromeSession('A', key); // Adopt the pending agent guest, if any.
    f.host.setChromeSession('A', key); // Independent open/show notifications repeat selection.
    await eventually();
    surface.releaseReady();
    assert.equal((await loading).url, linux);
    await eventually();
    assert.equal(f.pane.getState().url, linux);
    assert.equal(surface.webContents.loads, 1);
    assert.equal(f.createdSurfaces.length, 1);
    assert.deepEqual(f.restoreErrors, []);
  });
}

test('repeated chrome selection does not mask a real deferred navigation failure or retry it', async t => {
  const f = fixture({}, true);
  t.after(() => f.host.disposeGuest());
  const key = tab('A');
  f.host.setChromeSession('A', key);
  const loading = f.host.navigate({ url: linux }, undefined, false);
  const rejected = assert.rejects(loading, error => {
    assert.equal(error.code, 'BROWSER_NAVIGATION_FAILED');
    assert.match(error.message, /fixture connection failure/);
    return true;
  });
  await eventually();
  const surface = f.createdSurfaces[0];
  let attempts = 0;
  surface.webContents.loadURL = async () => { attempts++; throw new Error('fixture connection failure'); };
  f.host.setChromeSession('A', key);
  await eventually();
  surface.releaseReady();
  await rejected;
  assert.equal(attempts, 1);
  assert.throws(() => f.pane.assertNavigationReady(key), /fixture connection failure/);
  assert.deepEqual(f.restoreErrors, []);
});

for (const outcome of ['success', 'failure', 'root-failure']) {
  test(`a delayed grant refresh preserves navigation ownership after ${outcome}`, async t => {
    const f = fixture({}, true);
    t.after(() => f.host.disposeGuest());
    const key = tab('A');
    const roots = [{ path: process.env.PI_SCRATCH_DIR }];
    f.setRoot(async () => roots);
    f.host.setChromeSession('A', key);
    const loading = f.host.navigate({ url: linux }, undefined, false);
    const settled = outcome === 'success' ? loading : assert.rejects(loading, /fixture connection failure/);
    await eventually();
    const surface = f.createdSurfaces[0];
    const originalLoad = surface.webContents.loadURL.bind(surface.webContents);
    let attempts = 0;
    surface.webContents.loadURL = async url => {
      attempts++;
      if (outcome !== 'success') throw new Error('fixture connection failure');
      return originalLoad(url);
    };
    let releaseRoots, rejectRoots;
    f.setRoot(() => new Promise((resolve, reject) => { releaseRoots = resolve; rejectRoots = reject; }));
    f.host.rememberLocation('A', local, key);
    f.host.setChromeSession('A', key);
    assert.equal(typeof releaseRoots, 'function', 'retained file grants still require refresh');
    surface.releaseReady();
    await settled; // The navigation settles before the independent grant refresh.
    const failure = outcome === 'success' ? undefined : f.pane.entries.get(key).failedNavigation.error;
    const rootError = new Error('fixture root refresh failure');
    if (outcome === 'root-failure') rejectRoots(rootError);
    else releaseRoots(roots);
    await eventually();
    assert.equal(attempts, 1, 'grant refresh must not restore over or retry the owned request');
    if (outcome === 'success') assert.equal(f.pane.getState().url, linux);
    else assert.throws(() => f.pane.assertNavigationReady(key), error => error === failure);
    assert.deepEqual(f.restoreErrors, outcome === 'root-failure' ? [rootError] : []);
  });
}

for (const close of [false, true]) {
  test(`a ${close ? 'closed session' : 'newer request'} still cancels navigation waiting for guest readiness`, async t => {
    const f = fixture({}, true);
    t.after(() => f.host.disposeGuest());
    const key = tab('A');
    f.host.setChromeSession('A', key);
    const older = f.host.navigate({ url: local }, undefined, false);
    const rejected = assert.rejects(older, /superseded|closed/i);
    await eventually();
    const surface = f.createdSurfaces[0];
    let newer;
    if (close) f.host.disposeSession('A');
    else {
      newer = f.host.navigate({ url: linux }, undefined, false);
      await eventually();
      f.host.setChromeSession('A', key);
      await eventually();
    }
    surface.releaseReady();
    await rejected;
    if (close) {
      assert.equal(surface.webContents.loads, 0);
      assert.equal(f.pane.getState(), null);
    } else {
      assert.equal((await newer).url, linux);
      assert.equal(surface.webContents.loads, 1);
      f.pane.assertNavigationReady(key);
    }
    assert.deepEqual(f.restoreErrors, []);
  });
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

test('reusing the agent tab preserves another selected tab in the same session', async () => {
  const f = fixture();
  const agent = await agentPage(f, 'A', local);
  f.pane.setWindow({ isDestroyed: () => false });
  f.host.setChromeSurface({ pluginId: 'pi.browser', viewId: 'browser', visible: true,
    bounds: { x: 0, y: 0, width: 500, height: 500 } });
  f.host.setGuestHole('pi.browser', { x: 0, y: 40, width: 500, height: 460 });
  const manualTab = tab('A', 'https://manual.example/');
  f.host.setChromeSession('A', manualTab);
  await f.host.navigate({ url: 'https://manual.example/' }, undefined, false);
  const manual = f.pane.getWebContents();
  const stateCount = f.states.length;
  const result = await f.host.navigate({ url: linux }, 'A');
  assert.equal(result.url, linux);
  assert.equal(agent.url, linux);
  assert.equal(f.pane.getWebContents(), manual, 'host selection must agree with renderer selection');
  assert.equal(f.createdSurfaces.find(surface => surface.webContents === manual).visible, true);
  assert.equal(f.createdSurfaces.find(surface => surface.webContents === agent).visible, false);
  assert.equal(manual.url, 'https://manual.example/');
  assert.ok(f.states.slice(stateCount).every(state => state.tabId !== manualTab || state.url === manual.url));
  assert.equal(f.announcements.length, 1, 'reuse must not create another tab');
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getWebContents(), agent);
  assert.equal(f.pane.getState().url, linux);
  assert.equal(agent.loads, 2, 'returning to the agent tab must not reload it');
});

test('a pending agent tab stays hidden when reused beside its own session chrome', async () => {
  const f = fixture();
  await agentPage(f, 'B', local);
  await f.host.navigate({ url: linux }, 'A');
  const agent = f.host.getState('A');
  f.host.setChromeSession('A', tab('A', 'https://manual.example/'));
  const result = await f.host.navigate({ url: linux + 'latest' }, 'A');
  assert.equal(result.url, linux + 'latest');
  assert.equal(f.pane.getState(), null, 'an unnamed guest must not replace the selected empty tab');
  f.host.setChromeSession('A', tab('A', linux));
  assert.equal(f.pane.getState().url, result.url);
  assert.equal(f.pane.getWebContents().loads, 2);
  assert.equal(agent.url, linux);
});

test('switching sessions during file-root lookup cannot navigate the new session', async () => {
  const f = fixture(); await agentPage(f, 'A', local);
  let finish; f.setRoot(() => new Promise(resolve => { finish = resolve; }));
  const loading = f.host.navigate({ url: linux }, undefined, false);
  f.host.setChromeSession('B', tab('B'));
  finish([]);
  await assert.rejects(loading, /session changed/i);
  assert.equal(f.pane.getState(), null);
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getState().url, local);
});

test('explicit unseen tab key creates a new guest rather than loading the active page', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  await f.pane.navigateAndWait(linux, [], undefined, tab('B'));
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
test('download deadlines release the observer and a stopped click never presses', async t => {
  const f=fixture(), a=await agentPage(f,'A',local);
  const uid=uidOf(await f.host.snapshot('A'));
  const passiveListeners=a.session.listenerCount('will-download');
  const run=args=>f.host.automation({action:'download',...args},'A');
  const original=a.debugger.sendCommand;
  const stop=new AbortController();
  a.debugger.sendCommand=async(method,params)=>{
    if(method==='Runtime.callFunctionOn')return {result:{value:local+'file'}};
    if(method==='DOM.getBoxModel')stop.abort();
    return original(method,params);
  };
  await assert.rejects(f.host.withActivity({sessionId:'A',signal:stop.signal},()=>run({uid})),{name:'AbortError'});
  assert.ok(!a.calls.some(c=>c.params?.type==='mousePressed'));
  assert.equal(a.session.listenerCount('will-download'),passiveListeners);
  t.mock.timers.enable({apis:['setTimeout']});
  const {downloadId}=await run({uid});
  t.mock.timers.tick(15000);
  assert.equal((await run({downloadId,operation:'status'})).state,'not-started');
  assert.equal(a.session.listenerCount('will-download'),passiveListeners);
});

test('downloads bind one click to one session, guest and URL, with explicit wait and cancellation', async () => {
  const f=fixture(), a=await agentPage(f,'A',local), b=await agentPage(f,'B',linux);
  const uid=uidOf(await f.host.snapshot('A'));
  const run=(args,owner='A')=>f.host.automation({action:'download',...args},owner);
  const original=a.debugger.sendCommand;
  let href=local+'report.csv';
  a.debugger.sendCommand=async(method,params)=>{
    if(method==='Runtime.callFunctionOn')return {result:{value:href}};
    return original(method,params);
  };
  const item=(url=href)=>Object.assign(new EventEmitter(),{
    getURLChain:()=>[url], getFilename:()=>'report.csv', getSavePath:()=>'/chosen/report.csv',
    getReceivedBytes:()=>7, getTotalBytes:()=>11, cancel(){this.emit('done',{},'cancelled');},
  });
  await assert.rejects(run({uid,path:'../unsafe'}),{code:'INVALID_ARGUMENT'});
  const {downloadId}=await run({uid});
  await assert.rejects(run({uid}),{code:'BUSY'});
  const status={operation:'status',downloadId};
  await assert.rejects(run(status,'B'),{code:'NOT_FOUND'});
  a.session.emit('will-download',{},item(),b);
  a.session.emit('will-download',{},item(local+'other'),a);
  assert.equal((await run(status)).state,'pending');
  const file=item();
  a.session.emit('will-download',{},file,a);
  assert.equal((await run(status)).receivedBytes,7);
  assert.equal((await run(status)).path,undefined);
  assert.equal((await run({...status,operation:'wait',timeoutMs:0})).state,'progressing');
  const wait=run({...status,operation:'wait'});
  file.emit('done',{},'completed');
  assert.equal((await wait).path,'/chosen/report.csv');
  assert.equal((await run(status)).state,'completed');
  const next=await run({uid});
  a.session.emit('will-download',{},item(),a);
  assert.equal((await run({operation:'cancel',downloadId:next.downloadId})).state,'cancelled');
  const pending=await run({uid});
  const current={...status,downloadId:pending.downloadId};
  assert.equal((await run({...current,operation:'cancel'})).state,'cancelling');
  a.session.emit('will-download',{},item(),a);
  assert.equal((await run(current)).state,'cancelled');
  await assert.rejects(run({...current,operation:'wait',timeoutMs:15001}),{code:'INVALID_ARGUMENT'});
  const interrupted=await run({uid});
  const abort=new AbortController();
  const waiting=f.host.withActivity({sessionId:'A',signal:abort.signal},()=>run({operation:'wait',downloadId:interrupted.downloadId}));
  abort.abort();
  await assert.rejects(waiting,{name:'AbortError'});
  const broken=item();
  a.session.emit('will-download',{},broken,a);
  broken.emit('done',{},'interrupted');
  assert.equal((await run({...status,downloadId:interrupted.downloadId})).state,'interrupted');
  href='file:///private';
  await assert.rejects(run({uid}),{code:'INVALID_ARGUMENT'});
  href=local+'report.csv';
  await run({uid});
  f.host.disposeSession('A');
  assert.equal(a.session.listenerCount('will-download'),1); // B still owns its passive observer.
  f.host.disposeSession('B');
  assert.equal(a.session.listenerCount('will-download'),0);
});

test('real Host/Pane/CDP keep interleaved snapshots, console, evaluate and screenshots isolated', async () => {
  const f = fixture(); const a = await agentPage(f, 'A', local);
  const b = await agentPage(f, 'B', linux);
  const [sa, sb] = await Promise.all([f.host.snapshot('A'), f.host.snapshot('B')]);
  assert.equal(sa.url, local); assert.equal(sb.url, linux);
  assert.notEqual(uidOf(sa), uidOf(sb));
  assert.equal(a.detaches, 0); assert.equal(b.detaches, 0);
  assert.equal(f.pane.getWebContents(), b);
  a.debugger.emit('message', {}, 'Console.messageAdded', { message: { level: 'log', text: 'only A' } });
  await f.host.cdpCommand('Runtime.enable', {}, 'B');
  assert.ok(b.calls.some(c => c.method === 'Runtime.enable'));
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
  assert.equal(a.calls.some(c => c.method === 'Runtime.enable'), false, 'ordinary browser actions must not subscribe to Runtime events');
  assert.equal(a.calls.find(c => c.method === 'DOM.getBoxModel').params.backendNodeId, a.id * 100);
  assert.ok(a.calls.some(c => c.method === 'Input.dispatchMouseEvent'));
  assert.ok(!b.calls.some(c => c.method.startsWith('Input.')));
  const onNavigate = f.host.controllers.get(a.id).onGuestNavigate;
  const navigationEvents = ['did-navigate', 'did-navigate-in-page'];
  for (const event of navigationEvents) assert.ok(a.listeners(event).includes(onNavigate));
  f.host.disposeTab(tab('A', local));
  assert.equal(a.debugger.listenerCount('message'), 0);
  for (const event of navigationEvents) assert.ok(!a.listeners(event).includes(onNavigate));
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
  f.host.setChromeSession('B', tab('B', linux)); finish([]);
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
  f.host.disposeSession('A'); finish([]);
  await assert.rejects(loading, /closed/);
  assert.equal(a.destroyed, true); assert.equal(pending.destroyed, true);
  assert.equal(f.pane.getWebContents(), b); assert.equal(f.host.controllers.size, 0);
  assert.equal((await f.host.snapshot('B')).url, linux);
  const delayed = f.host.navigate({ url: linux + 'late' }, 'B');
  f.host.disposeGuest(); finish([]);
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
  const owner = {isDestroyed:()=>false, executeJavaScript:async () => 'background'};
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

async function domPointerFixture() {
  const f = fixture();
  const b = await agentPage(f, 'B', linux);
  const a = await agentPage(f, 'A', local);
  const guest = { tagName: 'WEBVIEW', dataset: {}, getWebContentsId: () => a.id };
  const document = { activeElement: { tagName: 'INPUT' }, querySelectorAll: () => [guest] };
  const owner = { isDestroyed: () => false, executeJavaScript: async code => vm.runInNewContext(code, { document }) };
  f.pane.setWindow({isDestroyed:()=>false,isFocused:()=>true,webContents:owner});
  f.pane.setVisible(true);
  f.createdSurfaces.find(v => v.webContents === a).native = null;
  a.hostWebContents = owner;
  a.isFocused = () => true; // Electron reports focus while the host composer owns it.
  const original = a.debugger.sendCommand;
  a.debugger.sendCommand = async (method, params) => {
    const result = await original(method, params);
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: {clientWidth: 720, clientHeight: 480} };
    return result;
  };
  const click = () => f.host.automation({action:'mouse', gesture:'click', x:150, y:130}, 'A');
  const caps = () => f.host.automation({action:'capabilities'}, 'A');
  return { f, a, b, guest, document, owner, click, caps };
}

test('host composer overrides guest focus for both capabilities and coordinate input', async () => {
  const { f, a, b, guest, click, caps } = await domPointerFixture();
  assert.equal(f.pane.isInputTarget(a.id), true);
  for (const c of [await caps(), (await f.host.snapshot('A')).capabilities]) {
    assert.equal(c.inputMode, 'synthetic-background');
    assert.equal(c.syntheticPointer, true);
    assert.equal(c.pointer, false); assert.equal(c.keyboard, false);
  }
  assert.equal((await click()).trusted, false);
  await assert.rejects(f.host.cdpCommand('Input.insertText', {text:'no'}, 'A'), {code:'BROWSER_INPUT_FOCUS_FAILED'});
  await assert.rejects(f.host.cdpCommand('Page.bringToFront', {}, 'A'), {code:'BROWSER_INPUT_FOCUS_FAILED'});
  f.host.setChromeSession('B', tab('B', linux));
  guest.dataset = {inputBlocked:'true', backgroundGuest:'true'};
  assert.equal((await click()).mode, 'synthetic-background');
  assert.ok(a.calls.some(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('elementFromPoint')));
  assert.ok(!a.calls.some(c => c.method.startsWith('Input.') || c.method.startsWith('Emulation.') || c.method === 'Page.bringToFront'));
  assert.equal(a.focuses + b.focuses, 0);
  assert.ok(!b.calls.some(c => c.method === 'Runtime.evaluate' || c.method.startsWith('Input.')));
});

test('visible blocked, unverifiable and revoked webviews never receive fallback input', async () => {
  const { a, guest, owner, click, caps } = await domPointerFixture();
  guest.dataset.inputBlocked = 'true';
  assert.equal((await caps()).inputMode, 'unavailable');
  await assert.rejects(click(), {code:'BROWSER_INPUT_FOCUS_FAILED'});
  owner.executeJavaScript = async () => { throw Error('renderer unavailable'); };
  await assert.rejects(click(), {code:'BROWSER_INPUT_FOCUS_FAILED'});
  owner.executeJavaScript = async () => { a.hostWebContents = null; return 'background'; };
  await assert.rejects(click());
  assert.ok(!a.calls.some(c => c.method === 'Runtime.evaluate' || c.method.startsWith('Input.')));
  assert.equal(a.focuses, 0);
});

test('user-focused webview gets clean native click parameters and never downgrades mid-gesture', async () => {
  const { a, guest, document, click, caps } = await domPointerFixture();
  document.activeElement = guest;
  assert.equal((await caps()).inputMode, 'foreground');
  assert.equal((await click()).trusted, true);
  const raw = a.calls.filter(c => c.method === 'Input.dispatchMouseEvent');
  assert.deepEqual(raw.map(c => c.params.type), ['mouseMoved','mousePressed','mouseReleased']);
  assert.equal(raw[2].params.clickCount, 1);
  assert.ok(!('click' in raw[2].params));
  const original = a.debugger.sendCommand;
  a.debugger.sendCommand = async (method, params) => {
    if (method === 'Input.dispatchMouseEvent') document.activeElement = null;
    return original(method, params);
  };
  await assert.rejects(click(), {code:'BROWSER_INPUT_FOCUS_FAILED'});
  assert.ok(!a.calls.some(c => c.method === 'Runtime.evaluate'));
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
  f.setRoot(async () => []);
  const url = 'https://example.org/newer';
  await f.host.navigate({ url }, undefined, false);
  releaseFirst([]);
  await assert.rejects(older, /superseded/);
  assert.equal(f.pane.getState().url, url);
});

function previewFixture(t, modules) {
  const f = fixture(modules);
  const base = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'up03-preview-'));
  t.after(() => { f.host.disposeGuest(); rmSync(base, { recursive: true, force: true }); });
  const project = join(base, 'project');
  const linkedProject = join(base, 'linked-project');
  const data = join(base, 'data');
  const scratchA = join(data, 'scratch', 'A');
  const scratchB = join(data, 'scratch', 'B');
  for (const dir of [project, scratchA, scratchB]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'demo #1.html'), '<h1>Preview</h1>');
  }
  symlinkSync(project, linkedProject, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(scratchB, join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const scratch = path => ({ path, anchor: data });
  f.setRoot(async owner => {
    if (owner === 'A') return [scratch(scratchA)];
    if (owner === 'B') return [scratch(scratchB)];
    if (!owner) return [{ path: linkedProject }];
    throw new Error('Browser calling session is not available');
  });
  return { ...f, data, project, linkedProject, scratchA, scratchB };
}

function fileHref(dir, name = 'demo #1.html') {
  return pathToFileURL(join(dir, name)).href;
}

const eventually = () => new Promise(resolve => setImmediate(resolve));

test('BrowserPreview restores its session scratch HTML, and chat paths and Browser navigate load the same file', async t => {
  const f = previewFixture(t);
  const relative = 'demo #1.html';
  const absolute = join(f.scratchA, relative);
  const expected = fileHref(f.scratchA);
  f.host.setChromeSession('B', tab('B', linux));
  await f.host.navigate({ url: linux }, undefined, false);
  const b = f.pane.getWebContents();
  const preview = await f.host.previewWorkspaceFile(relative, 'A');
  assert.deepEqual(preview, { ok: true, location: expected });
  assert.equal(f.pane.getWebContents(), b, 'background preview does not navigate visible B');
  assert.equal((await f.host.previewWorkspaceFile(absolute, 'missing')).ok, false);
  assert.equal((await f.host.previewWorkspaceFile(absolute, 'B')).ok, false);
  assert.equal((await f.host.previewWorkspaceFile('https://example.test', 'A')).ok, false);
  // Apply the same location and session delivered by the BrowserPreview event.
  f.host.rememberLocation('A', preview.location, tab('A', preview.location));
  f.host.setChromeSession('A', tab('A', preview.location));
  await eventually();
  assert.equal(f.pane.getState()?.url, expected);
  const chatKey = tab('A', absolute);
  f.pane.disposeTab(chatKey);
  f.host.rememberLocation('A', absolute, chatKey);
  f.host.setChromeSession('A', chatKey);
  await eventually();
  assert.equal(f.pane.getState()?.url, expected, 'absolute chat link uses the same scoped guest loader');
  assert.equal((await f.host.navigate({ url: absolute }, undefined, false)).url, expected);
  assert.equal((await f.host.navigate({ path: relative }, 'A')).url, expected);
  const a = f.pane.getWebContents();
  assert.deepEqual(f.request(a, expected), { cancel: false });
  assert.deepEqual(f.request(b, expected), { cancel: true }, 'the shared partition must not use the last guest’s roots');
  await assert.rejects(f.host.navigate({ path: absolute }, 'B'), /invalid|existing file/i);
  await assert.rejects(f.host.navigate({ path: 'missing-without-extension' }, 'A'), /invalid|existing file/i);
  await assert.rejects(f.host.snapshot('A'), /invalid|existing file/i);
  await assert.rejects(f.host.navigate({ path: absolute }, 'missing'), /session is not available/i);
});

test('realpath admits a linked project root and denies an escaping junction for pages, redirects and resources', async t => {
  const f = previewFixture(t);
  const target = fileHref(f.linkedProject);
  const denied = pathToFileURL(join(f.linkedProject, 'escape', 'demo #1.html')).href;
  assert.equal((await f.host.navigate({ url: `${target}#anchor` }, undefined, false)).url, `${target}#anchor`);
  const wc = f.pane.getWebContents();
  const blocked = (event, url) => {
    let prevented = false; wc.emit(event, { url, isMainFrame: true, preventDefault: () => { prevented = true; } }, url);
    return prevented;
  };
  for (const event of ['will-frame-navigate', 'will-redirect']) {
    assert.equal(blocked(event, target), false);
    assert.equal(blocked(event, denied), true);
  }
  assert.deepEqual(f.request(wc, target), { cancel: false });
  assert.deepEqual(f.request(wc, denied), { cancel: true });
  assert.deepEqual(f.request(undefined, target), { cancel: true });
  await assert.rejects(f.host.navigate({ url: denied }, undefined, false), /invalid|existing file/i);
  assert.equal(wc.loads, 1);
  await assert.rejects(f.host.navigate({ url: fileHref(f.scratchA) }, undefined, false), /invalid|existing file/i);
  f.setRoot(async () => []);
  await f.host.navigate({ url: linux }, undefined, false);
  assert.equal(wc.destroyed, true, 'a live document outside the newly authorized roots is released');
  const web = f.pane.getWebContents();
  let prevented = false;
  web.emit('will-redirect', { url: target, isMainFrame: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true, 'manual navigation must not reuse its previous roots');
  assert.deepEqual(f.request(wc, target), { cancel: true }, 'destroyed guests lose their request registration');
  assert.deepEqual(f.request(web, target), { cancel: true });
  assert.deepEqual(web.openWindow({ url: 'https://example.test/explicit-link' }), { action: 'deny' });
  assert.deepEqual(f.opened, ['https://example.test/explicit-link']);
  // An in-memory history entry can outlive authorization without a network
  // request, so history traversal must also check the current roots.
  const traversed = [];
  web.navigationHistory = { canGoBack: () => true, canGoForward: () => false,
    getActiveIndex: () => 1, getEntryAtIndex: () => ({ url: target }), goToIndex: index => traversed.push(index) };
  f.host.action('back');
  assert.deepEqual(traversed, []);
  web.navigationHistory.getEntryAtIndex = () => ({ url: linux });
  f.host.action('back');
  assert.deepEqual(traversed, [0]);
});

test('a missing session or revoked root cannot restore a file into a new guest', async t => {
  const f = previewFixture(t);
  const target = fileHref(f.scratchA);
  const key = tab('A', target);
  f.host.rememberLocation('A', target, key);
  f.host.setChromeSession('A', key);
  await eventually();
  const original = f.pane.getWebContents();
  assert.equal(original?.url, target);
  f.setRoot(async () => []);
  f.host.setChromeSession('A', key);
  await eventually();
  assert.equal(original.destroyed, true, 'root revocation closes even a previously loaded local document');
  assert.equal(f.pane.getWebContents(), null);
  f.host.setChromeSession('A', key);
  await eventually();
  assert.equal(f.pane.getWebContents(), null, 'revoked content cannot be loaded after its guest is gone');
  assert.match(String(f.restoreErrors.at(-1)), /invalid|existing file/i);
  f.setRoot(async () => { throw new Error('Browser calling session is not available'); });
  f.host.setChromeSession('A', key);
  await eventually();
  assert.equal(f.pane.getWebContents(), null);
  assert.match(String(f.restoreErrors.at(-1)), /session is not available/i);
});

test('a visible workspace overlapping app data never authorizes session scratch', async t => {
  const f = previewFixture(t);
  const reserved = join(f.data, 'scratch');
  const manualRoot = { path: f.data, exclude: reserved };
  f.setRoot(async owner => owner === 'A' ? [manualRoot, { path: f.scratchA, anchor: f.data }] : [manualRoot]);
  const inside = join(f.data, 'manual.html');
  writeFileSync(inside, '<h1>Workspace</h1>');
  assert.equal((await f.host.navigate({ url: inside }, undefined, false)).url, pathToFileURL(inside).href);
  await assert.rejects(f.host.navigate({ url: fileHref(f.scratchA) }, undefined, false), /invalid/i);
  assert.equal((await f.host.previewWorkspaceFile(fileHref(f.scratchB), 'A')).ok, false);
  assert.equal((await f.host.previewWorkspaceFile(fileHref(f.scratchA), 'A')).ok, true);
});

test('a replaced session scratch root is denied even if the directory junction itself exists', async t => {
  const f = previewFixture(t);
  rmSync(f.scratchA, { recursive: true });
  symlinkSync(f.scratchB, f.scratchA, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await f.host.previewWorkspaceFile('demo #1.html', 'A')).ok, false);
  await assert.rejects(f.host.navigate({ path: join(f.scratchA, 'demo #1.html') }, 'A'), /invalid|existing file/i);
});


test('retained local guests stay hidden until their current binding is authorized', async t => {
  const f = previewFixture(t);
  // Only the host-owned presentation boundary is faked; Pane must perform
  // real attachment and authorization using its production guest registry.
  f.pane.setWindow({ isDestroyed: () => false });
  f.host.setChromeSurface({ pluginId: 'pi.browser', viewId: 'browser', visible: true,
    bounds: { x: 0, y: 0, width: 800, height: 600 } });
  f.host.setGuestHole('pi.browser', { x: 0, y: 0, width: 800, height: 600 });
  const target = fileHref(f.scratchA);
  const key = tab('A', target);
  f.host.setChromeSession('A', key);
  await f.host.navigate({ url: target }, undefined, false);
  const a = f.pane.getWebContents();
  assert.ok(f.visibility.some(([id, visible]) => id === a.id && visible));
  f.host.setChromeSession('B', tab('B'));
  let release;
  f.setRoot(() => new Promise(resolve => { release = resolve; }));
  f.visibility.length = 0;
  f.host.setChromeSession('A', key);
  f.host.setGuestHole('pi.browser', { x: 0, y: 0, width: 700, height: 500 });
  const painted = () => f.visibility.some(([id, visible]) => id === a.id && visible);
  assert.equal(painted(), false, 'binding and late bounds must not paint an unvalidated local document');
  assert.equal(f.pane.getWebContents(), null);
  assert.deepEqual(f.request(a, target), { cancel: true });
  f.host.openExternal();
  assert.deepEqual(f.openedPaths, []);
  release([{ path: f.scratchA, anchor: f.data }]);
  await eventually();
  assert.equal(painted(), true);
  assert.equal(f.pane.getWebContents(), a, 'an authorized returning guest is retained without a reload');
  assert.equal(a.loads, 1);
  f.host.openExternal();
  assert.deepEqual(f.openedPaths, [join(f.scratchA, 'demo #1.html')]);

  // Late grants from A cannot attach A or broaden B's active guest.
  f.setRoot(owner => owner === 'A' ? new Promise(resolve => { release = resolve; }) : Promise.resolve([]));
  f.host.setChromeSession('A', key);
  f.host.setChromeSession('B', tab('B'));
  const late = release;
  await f.host.navigate({ url: linux }, undefined, false);
  const b = f.pane.getWebContents();
  f.visibility.length = 0;
  late([{ path: f.scratchA, anchor: f.data }]);
  await eventually();
  assert.equal(f.pane.getWebContents(), b);
  assert.equal(painted(), false);
  assert.deepEqual(f.request(b, target), { cancel: true });
});

test('a live web guest refreshes file grants before it can traverse local history', async t => {
  const f = previewFixture(t);
  const target = fileHref(f.scratchA);
  const a = tab('A');
  f.host.setChromeSession('A', a);
  await f.host.navigate({ url: target }, undefined, false);
  await f.host.navigate({ url: linux }, undefined, false);
  const web = f.pane.getWebContents();
  const traversed = [];
  web.navigationHistory = { canGoBack: () => true, canGoForward: () => false,
    getActiveIndex: () => 1, getEntryAtIndex: () => ({ url: target }), goToIndex: i => traversed.push(i) };
  f.host.setChromeSession('B', tab('B'));
  let release;
  f.setRoot(() => new Promise(resolve => { release = resolve; }));
  f.host.setChromeSession('A', a);
  assert.equal(f.pane.getWebContents(), web, 'ordinary web content need not wait for file authorization');
  f.host.action('back');
  assert.deepEqual(traversed, []);
  assert.deepEqual(f.request(web, target), { cancel: true });
  release([]);
  await eventually();
  f.host.action('back');
  assert.deepEqual(traversed, []);
  assert.equal(web.loads, 2);

  f.host.setChromeSession('B', tab('B'));
  f.setRoot(async () => [{ path: f.scratchA, anchor: f.data }]);
  f.host.setChromeSession('A', a);
  await eventually();
  f.host.action('back');
  assert.deepEqual(traversed, [0], 'file history can be used again after a fresh grant');
  assert.equal(web.loads, 2);
});

test('a deleted relative local target cannot turn into a web navigation on restore', async t => {
  const f = previewFixture(t);
  const relative = 'site.example/note.txt';
  const absolute = join(f.scratchA, relative);
  mkdirSync(dirname(absolute));
  writeFileSync(absolute, 'preview');
  const key = tab('A', relative);
  f.host.setChromeSession('A', key);
  assert.equal((await f.host.navigate({ url: relative }, undefined, false)).url, pathToFileURL(absolute).href);
  f.pane.disposeTab(key);
  rmSync(absolute);
  f.host.rememberLocation('A', relative, key); // renderer can replay the original tab location
  f.host.setChromeSession('A', key);
  await eventually();
  assert.equal(f.pane.getWebContents(), null);
  assert.ok(f.restoreErrors.length);
});

test('explicit HTTPS survives an unavailable local session, without a file grant', async t => {
  const f = previewFixture(t);
  const target = fileHref(f.scratchA);
  const session = 'native-pi:remote';
  const error = new Error('fixture root service unavailable');
  f.setRoot(async () => { throw error; });
  assert.equal((await f.host.navigate({ url: linux }, session)).url, linux);
  const key = tab(session, linux);
  f.host.setChromeSession(session, key);
  await eventually();
  assert.deepEqual(f.request(f.pane.getWebContents(), target), { cancel: true });
  assert.equal((await f.host.screenshot({}, session)).path, undefined, 'web-only session cannot write a scratch screenshot');
  await assert.rejects(f.host.navigate({ path: target }, session), error);
  f.pane.disposeTab(key);
  f.host.rememberLocation(session, linux, key);
  f.host.setChromeSession(session, key);
  await eventually();
  assert.equal(f.pane.getState()?.url, linux, 'explicit HTTPS also restores when local file lookup fails');
  assert.ok(f.restoreErrors.includes(error), 'unexpected lookup errors remain observable');
});

test('Windows realpath containment preserves canonical directory case, not just the drive spelling', () => {
  // Model NTFS case-sensitive child directories at the realpath boundary,
  // without requiring filesystem-policy changes or an elevated fixture.
  const canonical = new Map([
    [String.raw`C:\alias`, String.raw`c:\projects\Preview`],
    [String.raw`C:\alias\inside.html`, String.raw`C:\projects\Preview\inside.html`],
    [String.raw`C:\alias\escape.html`, String.raw`C:\projects\preview\outside.html`],
  ]);
  const f = fixture({ 'node:path': win32, 'node:url': {
    pathToFileURL: path => pathToFileURL(path, { windows: true }),
  }, 'node:fs': {
    realpathSync: { native: path => { assert.ok(canonical.has(path), path); return canonical.get(path); } },
    statSync: () => ({ isFile: () => true }),
  } });
  const { resolveLocalFile } = f.load(resolve('electron/main/browser-file-target.ts'));
  const roots = [{ path: String.raw`C:\alias` }];
  assert.equal(resolveLocalFile('inside.html', roots)?.path, String.raw`C:\alias\inside.html`);
  assert.equal(resolveLocalFile('escape.html', roots), null);
});


test('moving a session revokes its current browser guest and stale file authorization without switching tabs', async t => {
  const f = previewFixture(t, {
    '@asterdesk/shared': shared,
    '../importers': {},
    '../services/session-memory-enrollment': {},
    '../services/session-collaboration': {},
    '../services/session-search': {},
  });
  const movedRoot = join(dirname(f.project), 'moved-project');
  mkdirSync(movedRoot);
  writeFileSync(join(movedRoot, 'demo #1.html'), '<h1>Moved project</h1>');
  const oldPage = fileHref(f.project);
  const oldRoots = [{ path: f.project }];
  const sessionProjects = new Map([['A', f.project]]);
  // The manual fallback points to the old project deliberately. The retained
  // chrome must remain owned by A after the move, not inherit that fallback.
  const currentRoots = async owner => owner === 'A' ? [{ path: sessionProjects.get('A') }] : oldRoots;
  f.setRoot(currentRoots);
  const b = await agentPage(f, 'B', linux);
  await agentPage(f, 'A', oldPage);
  const aTab = tab('A', oldPage);
  await eventually(); // The adopted tab refreshes its file grant before reattaching.
  const a = f.pane.getWebContents();
  assert.ok(a);
  assert.deepEqual(f.request(a, oldPage), { cancel: false });
  // Electron can emit 'destroyed' after close() returns. Grants must be gone
  // even if WebContents teardown has not completed yet.
  const finishClosing = a.close.bind(a);
  t.after(finishClosing);
  let closeRequested = false;
  a.close = () => { closeRequested = true; };

  // Execute the registered public handler with the production BrowserHost
  // callback; replace only the durable host and other I/O boundaries.
  const wiring = readFileSync(resolve('electron/main/ipc/register.ts'), 'utf8');
  const release = wiring.match(/^    releaseBrowserSession: (.+),$/m)?.[1];
  assert.ok(release);
  const releaseBrowserSession = new Function('browserHost', `return ${release};`)(f.host);
  const { registerSessionIpc } = f.load(resolve('electron/main/ipc/session-ipc.ts'));
  const handlers = new Map();
  const conflict = Object.assign(new Error('busy'), { data: { errorCode: shared.ErrorCodes.CONFLICT } });
  let hostReply = async () => { throw conflict; };
  registerSessionIpc({
    registrar: { handle: (name, handler) => handlers.set(name, handler) },
    getHost: () => ({ call(method, input) {
      assert.equal(method, 'session.moveProject');
      assert.deepEqual(input, { sessionId: 'A', projectPath: movedRoot });
      return hostReply();
    } }),
    getSidecar: () => null,
    activeTurns: new Map(),
    sessionProjects,
    logger: { app() {} },
    sessionCapabilityContext: async () => ({}),
    enrichSession: session => session,
    acquireSessionOperation: async () => () => {},
    releaseBrowserSession,
  });
  const move = () => handlers.get(shared.IPC.invoke.sessionMoveProject)({ sessionId: 'A', projectPath: movedRoot });
  await assert.rejects(move(), { errorCode: shared.ErrorCodes.AGENT_BUSY });
  assert.equal(f.pane.getWebContents(), a, 'a rejected move must not revoke the live guest');

  const pendingRoots = [];
  f.setRoot(() => new Promise(resolve => pendingRoots.push(resolve)));
  const navigation = f.host.navigate({ path: oldPage }, 'A');
  const rejected = assert.rejects(navigation, /closed/);
  const preview = f.host.previewWorkspaceFile(oldPage, 'A');
  assert.equal(pendingRoots.length, 2);
  f.setRoot(currentRoots);
  hostReply = async () => ({ session: { id: 'A', projectPath: movedRoot } });
  assert.equal((await move()).session.projectPath, movedRoot);

  assert.equal(closeRequested, true, 'successful move closes the old-project guest before replying');
  assert.equal(f.pane.getWebContents(), null);
  assert.equal(f.states.at(-1).url, '', 'retained chrome no longer shows the revoked page');
  assert.deepEqual(f.request(a, oldPage), { cancel: true }, 'file grants are revoked before guest destruction');
  assert.equal(f.host.ownsChromeSession('A', aTab), true);
  assert.equal(b.destroyed, false, 'another session keeps its guest');
  for (const finish of pendingRoots) finish(oldRoots);
  await rejected;
  assert.equal((await preview).ok, false);
  assert.equal(f.pane.getWebContents(), null, 'old authorization cannot recreate a guest');
  await assert.rejects(f.host.navigate({ url: oldPage }, undefined, false), /invalid/i);
  assert.equal((await f.host.navigate({ url: fileHref(movedRoot) }, undefined, false)).url, fileHref(movedRoot));
});


async function manualPage(f, session, url) {
  const key = tab(session, url);
  f.host.setChromeSession(session, key);
  await f.host.navigate({ url }, undefined, false);
  return { key, wc: f.pane.getWebContents() };
}

test('manual two-page list/select path merges metadata with live state without navigation or visible selection', async () => {
  const f = fixture();
  const a = await manualPage(f, 'A', local);
  const b = await manualPage(f, 'A', linux);
  const foreign = await manualPage(f, 'B', local);
  const unloaded = tab('A', 'https://unloaded.example/');
  f.host.setTabDirectory('A', [a, b].map(({key}) => ({tabId:key,title:'cached',url:'https://stale.example/'})).concat({tabId:unloaded,title:'Unloaded',url:'https://unloaded.example/'}));
  const tabs = f.host.listTabs('A');
  assert.deepEqual(tabs.map(t=>[t.tabId,t.url,t.available,t.selected]), [[a.key,local,true,false],[b.key,linux,true,false],[unloaded,'https://unloaded.example/',false,false]]);
  assert.equal(tabs.some(t=>t.tabId===foreign.key),false);
  assert.throws(()=>f.host.listTabs(),/calling session/);
  assert.throws(()=>f.host.selectTab(a.key,'B'),/calling session|not available/);
  assert.throws(()=>f.host.selectTab(unloaded,'A'),/not available/);
  assert.throws(()=>f.host.setTabDirectory('A',[{tabId:foreign.key,title:'forged',url:local}]),/session-owned/);
  await assert.rejects(f.host.snapshot('A'),/listTabs and selectTab/);
  assert.equal(f.host.selectTab(a.key,'A').url,local);
  assert.equal((await f.host.snapshot('A')).url,local);
  assert.equal(f.host.listTabs('A').find(t=>t.selected).tabId,a.key);
  assert.equal(f.pane.getWebContents(),foreign.wc,'selectTab does not change visible session');
  f.host.setChromeSession('A',b.key);
  assert.equal((await f.host.snapshot('A')).url,local,'manual visible switch does not retarget automation');
  assert.equal(f.host.listTabs('A').find(t=>t.active).tabId,b.key);
  assert.equal(a.wc.loads,1);assert.equal(b.wc.loads,1);assert.equal(f.announcements.length,0);
  f.host.disposeTab(a.key);
  await assert.rejects(f.host.snapshot('A'),/not available/);
  assert.equal(f.host.selectTab(b.key,'A').url,linux);
  f.host.disposeGuest();
});

test('sole available page auto-binds once; close and same-ID recreation require explicit reselection', async () => {
  const f=fixture();const a=await manualPage(f,'A',local);
  f.host.setTabDirectory('A',[{tabId:tab('A',linux),title:'not loaded',url:linux}]);
  assert.equal((await f.host.snapshot('A')).url,local);
  f.host.disposeTab(a.key);
  const replacement=await manualPage(f,'A',local);
  assert.notEqual(replacement.wc,a.wc);
  await assert.rejects(f.host.snapshot('A'),/not available/);
  f.host.selectTab(a.key,'A');assert.equal((await f.host.snapshot('A')).url,local);
  f.host.disposeGuest();
});

test('LRU eviction keeps unloaded directory entries and never silently replaces the selected guest', async () => {
  const f=fixture();const a=await manualPage(f,'A',local);f.host.selectTab(a.key,'A');
  const meta=[{tabId:a.key,title:'First',url:local}];
  for(let i=0;i<8;i++){const url=linux+'page/'+i;const page=await manualPage(f,'A',url);meta.push({tabId:page.key,title:String(i),url});}
  f.host.setTabDirectory('A',meta);
  assert.equal(f.pane.entries.size,8);assert.equal(a.wc.destroyed,true);
  assert.equal(f.host.listTabs('A').find(t=>t.tabId===a.key).available,false);
  await assert.rejects(f.host.snapshot('A'),/not available/);
  assert.throws(()=>f.host.selectTab(a.key,'A'),/not available/);
  const last=f.host.listTabs('A').findLast(t=>t.available);f.host.selectTab(last.tabId,'A');
  assert.equal((await f.host.snapshot('A')).url,last.url);f.host.disposeGuest();
});

test('same-session selection retains per-guest uid isolation and rejects stale cross-tab handles', async () => {
  const f=fixture();const a=await manualPage(f,'A',local);const b=await manualPage(f,'A',linux);
  f.host.selectTab(a.key,'A');const sa=await f.host.snapshot('A');
  f.host.selectTab(b.key,'A');const sb=await f.host.snapshot('A');
  assert.notEqual(uidOf(sa),uidOf(sb));
  await assert.rejects(f.host.fill(uidOf(sa),'foreign','A'),/unknown or stale uid/);
  await f.host.fill(uidOf(sb),'own','A');
  f.host.selectTab(a.key,'A');await f.host.fill(uidOf(sa),'retained','A');
  assert.equal(a.wc.loads,1);assert.equal(b.wc.loads,1);f.host.disposeGuest();
});

test('in-flight snapshot keeps the captured guest favicon when another call selects a different page', async () => {
  const f=fixture();const a=await manualPage(f,'A',local);const b=await manualPage(f,'A',linux);
  f.pane.entries.get(a.key).favicon='data:image/png;base64,A';f.pane.entries.get(b.key).favicon='data:image/png;base64,B';
  f.host.selectTab(a.key,'A');const original=a.wc.debugger.sendCommand;let release;
  a.wc.debugger.sendCommand=async(method,params)=>{if(method==='Accessibility.getFullAXTree')await new Promise(resolve=>{release=resolve;});return original(method,params);};
  const pending=f.host.snapshot('A');while(!release)await new Promise(resolve=>setImmediate(resolve));
  f.host.selectTab(b.key,'A');release();const result=await pending;
  assert.equal(result.url,local);assert.equal(result.favicon,'data:image/png;base64,A');
  assert.equal(f.host.getState('A').url,linux);f.host.disposeGuest();
});

test('one trusted invocation pins operation, follow-up state and automation across concurrent selection', async () => {
  const f=fixture();const a=await manualPage(f,'A',local);const b=await manualPage(f,'A',linux);
  f.host.selectTab(a.key,'A');const context={sessionId:'A',turnId:'race',signal:new AbortController().signal};
  const original=a.wc.debugger.sendCommand;let release;
  a.wc.debugger.sendCommand=async(method,params)=>{if(method==='Runtime.evaluate'&&params.expression==='pending')return new Promise(resolve=>{release=resolve;});return original(method,params);};
  const pending=f.host.withActivity(context,()=>f.host.evaluate('pending','A'));
  while(!release)await new Promise(resolve=>setImmediate(resolve));
  f.host.selectTab(b.key,'A');release({result:{value:'done'}});assert.equal(await pending,'done');
  assert.equal((await f.host.withActivity(context,async()=>f.host.getState('A'))).url,local);
  await f.host.withActivity(context,()=>f.host.automation({action:'capabilities'},'A'));
  assert.equal(f.host.getState('A').url,linux);
  f.host.disposeTab(a.key);
  await assert.rejects(f.host.withActivity(context,async()=>f.host.getState('A')),/not available/);
  assert.equal(f.host.getState('A').url,linux);f.host.disposeGuest();
});

test('visible chrome mute is tab scoped and stale owners are refused', async () => {
  const f = fixture();
  const a = await agentPage(f, 'A', local);
  const chrome = { pluginId: 'pi.browser', viewId: 'browser', visible: true,
    bounds: { x: 0, y: 0, width: 800, height: 600 } };
  const mute = (sessionId, url, muted) => f.host.setChromeAudioMuted({ sessionId, tabId: tab(sessionId, url), muted });
  f.host.setChromeSurface(chrome);
  assert.deepEqual(mute('A', local, true), { ok: true });
  assert.equal(a.muted, true);
  assert.equal(f.pane.getState().audioMuted, true);
  const b = await agentPage(f, 'B', linux);
  assert.equal(f.pane.getState().audioMuted, false);
  assert.deepEqual(mute('A', local, false), { ok: false });
  assert.equal(a.muted, true);
  assert.notEqual(b.muted, true);
  f.host.setChromeSession('A', tab('A', local));
  assert.equal(f.pane.getState().audioMuted, true);
  a.audible = true;
  a.emit('media-started-playing');
  assert.equal(f.states.at(-1).audible, true);
  f.host.setChromeSurface(null);
  assert.deepEqual(mute('A', local, false), { ok: false });
  f.host.setChromeSurface(chrome);
  assert.deepEqual(mute('A', local, 'false'), { ok: false });
  assert.deepEqual(mute('A', local, false), { ok: true });
  assert.equal(a.muted, false);
  f.pane.dispose();
});

test('mute survives guest replacement but tab and session disposal clear it', async () => {
  const f = fixture();
  const a = await agentPage(f, 'A', local);
  const key = tab('A', local);
  f.pane.setAudioMuted(true, key);
  a.close();
  await f.host.navigate({ url: local }, undefined, false);
  const replacement = f.pane.getWebContents();
  assert.notEqual(replacement, a);
  assert.equal(replacement.muted, true);
  assert.equal(f.pane.getState().audioMuted, true);
  f.host.disposeTab(key);
  f.host.setChromeSession('A', key);
  await f.host.navigate({ url: local }, undefined, false);
  assert.equal(f.pane.getState().audioMuted, false);
  f.pane.setAudioMuted(true, key);
  f.host.disposeSession('A');
  f.host.setChromeSession('A', key);
  await f.host.navigate({ url: local }, undefined, false);
  assert.equal(f.pane.getState().audioMuted, false);
  f.pane.dispose();
});

test('closing a page, session or host releases retained turn presence without revival', async () => {
 for(const dispose of ['tab','session','host']) {
  const f=fixture();const a=await agentPage(f,'A',local);const context={sessionId:'A',turnId:'t1',signal:new AbortController().signal};
  await f.host.withActivity(context,()=>f.host.snapshot('A'));
  assert.equal(f.states.at(-1).agentConnected,true);
  if(dispose==='tab') f.host.disposeTab(tab('A',local));
  else if(dispose==='session') f.host.disposeSession('A');
  else f.host.disposeGuest();
  assert.equal(a.isDestroyed(),true);
  const afterClose=f.states.length;f.host.endActivity('A','t1');
  assert.equal(f.states.slice(afterClose).some(state=>state.agentConnected===true),false);
  const replacement=await agentPage(f,'A',local);
  await f.host.withActivity({...context,turnId:'t2'},()=>f.host.snapshot('A'));
  assert.notEqual(replacement.id,a.id);assert.equal(f.states.at(-1).agentConnected,true);
  f.host.endActivity('A','t1');assert.equal(f.states.at(-1).agentConnected,true);
  f.host.endActivity('A','t2');assert.equal(f.states.at(-1).agentConnected,false);
 }
});


const revealChrome = (visible = true, pluginId = 'pi.browser', viewId = 'browser') => ({
  pluginId, viewId, visible, bounds: { x: 0, y: 0, width: 800, height: 600 },
  surfaceView: { visible, destroyed: false, webContents: { isDestroyed: () => false },
    bounds: { x: 0, y: 0, width: 800, height: 600 } },
});

test('reveal routes to the explicitly selected retained tab without navigation, focus or target changes', async t => {
  const routes = [];
  const f = fixture({}, false, { onRevealView: (...args) => routes.push(args) });
  t.after(() => f.host.disposeGuest());
  const first = await agentPage(f, 'A', local);
  const secondUrl = local + 'second';
  await f.host.navigate({ url: secondUrl, newTab: true }, 'A');
  f.host.setChromeSession('A', tab('A', secondUrl));
  const second = f.pane.getWebContents();
  f.host.selectTab(tab('A', local), 'A');
  f.host.setChromeSession('B', tab('B'));
  f.host.setChromeSurface(revealChrome());
  const loads = [first.loads, second.loads];
  const announcements = f.announcements.length;
  let settled = false;
  const revealing = f.host.reveal(' A ').then(() => { settled = true; });
  assert.deepEqual(routes, [['A', tab('A', local)]]);
  assert.equal(f.pane.getWebContents(), null, 'routing is owned by the renderer callback');
  f.host.setChromeSession('A', tab('A', secondUrl));
  await Promise.resolve();
  assert.equal(settled, false, 'another visible tab in the same session is not readiness');
  f.host.setChromeSurface(revealChrome(false));
  f.host.setChromeSession('A', tab('A', local));
  await Promise.resolve();
  assert.equal(settled, false, 'correct owner while hidden is not readiness');
  f.host.setChromeSurface(revealChrome());
  await revealing;
  assert.equal(f.pane.getWebContents(), first);
  assert.equal((await f.host.evaluate('location.href', 'A')), local);
  assert.deepEqual([first.loads, second.loads], loads);
  assert.equal(f.announcements.length, announcements);
  assert.equal(first.focuses + second.focuses, 0);
  assert.equal(f.host.listTabs('A').find(tab => tab.selected).tabId, tab('A', local));
  await f.host.reveal('A');
  assert.equal(routes.length, 1, 'already visible selected tab is a no-op');
});

test('reveal supports an empty browser and either renderer notification order, ignoring foreign surfaces', async t => {
  for (const sessionFirst of [false, true]) {
    const routes = [];
    const f = fixture({}, false, { onRevealView: (...args) => routes.push(args) });
    t.after(() => f.host.disposeGuest());
    let settled = false;
    const pending = f.host.reveal('A').then(() => { settled = true; });
    assert.deepEqual(routes, [['A', undefined]]);
    f.host.setChromeSession('B', tab('B'));
    f.host.setChromeSurface(revealChrome(true, 'pi.files', 'files'));
    f.host.setChromeSession('A', tab('A'));
    await eventually();
    assert.equal(settled, false, 'foreign plugin cannot satisfy readiness');
    f.host.setChromeSurface(revealChrome(true, 'pi.browser', 'other'));
    await eventually();
    assert.equal(settled, false);
    f.host.setChromeSurface(null);

    if (sessionFirst) f.host.setChromeSurface(revealChrome());
    else {
      f.host.setChromeSession('B', tab('B'));
      f.host.setChromeSurface(revealChrome());
      await Promise.resolve();
      assert.equal(settled, false);
      f.host.setChromeSession('A', tab('A'));
    }
    await pending;
    assert.equal(f.createdSurfaces.length, 0, 'revealing chrome must not create/navigate a guest');
    assert.deepEqual(f.announcements, []);
  }
});

test('reveal reuses an existing manual page in a background session without binding an automation target', async t => {
  const routes = [];
  const f = fixture({}, false, { onRevealView: (...args) => routes.push(args) });
  t.after(() => f.host.disposeGuest());
  f.host.setChromeSession('A', tab('A', local));
  await f.host.navigate({ url: local }, undefined, false);
  const guest = f.pane.getWebContents();
  f.host.setChromeSession('B', tab('B'));
  f.host.setChromeSurface(revealChrome());
  const pending = f.host.reveal('A');
  assert.deepEqual(routes, [['A', tab('A', local)]]);
  f.host.setChromeSession('A', tab('A', local));
  await pending;
  assert.equal(f.pane.getWebContents(), guest);
  assert.equal(guest.loads, 1);
  assert.equal(f.host.listTabs('A').some(tab => tab.selected), false);
});

test('reveal waits for pending guest adoption without exposing a private pending key', async t => {
  const routes = [];
  const f = fixture({}, false, { onRevealView: (...args) => routes.push(args) });
  t.after(() => f.host.disposeGuest());
  f.host.setChromeSession('B', tab('B'));
  await f.host.navigate({ url: local }, 'A');
  const guest = f.createdSurfaces[0].webContents;
  const pending = f.host.reveal('A');
  assert.deepEqual(routes, [['A', undefined]]);
  f.host.setChromeSurface(revealChrome());
  f.host.setChromeSession('A', tab('A', local));
  await pending;
  assert.equal(f.pane.getWebContents(), guest);
  assert.equal(guest.loads, 1);
});

test('reveal handles synchronous renderer routing and propagates callback failure without timer leaks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failure = new Error('routing fixture failed');
  let route = () => { throw failure; };
  const f = fixture({}, false, { onRevealView: (...args) => route(...args) });
  t.after(() => f.host.disposeGuest());
  await assert.rejects(f.host.reveal('A'), error => error === failure);
  t.mock.timers.tick(5000);
  route = session => {
    f.host.setChromeSession(session, tab(session));
    f.host.setChromeSurface(revealChrome());
  };
  await f.host.reveal('A');
  t.mock.timers.tick(5000);
});

test('reveal rejects missing sessions, disabled plugins and unavailable routing without side effects', async t => {
  let loaded = false;
  const f = fixture({}, false, { isPluginLoaded: () => loaded });
  t.after(() => f.host.disposeGuest());
  const unavailable = error => error.code === 'UNAVAILABLE';
  await assert.rejects(f.host.reveal(), unavailable);
  await assert.rejects(f.host.reveal('  '), unavailable);
  await assert.rejects(f.host.reveal('A'), unavailable);
  loaded = true;
  await assert.rejects(f.host.reveal('A'), unavailable);
  f.host.setChromeSession('A', tab('A'));
  f.host.setChromeSurface(revealChrome());
  await f.host.reveal('A');
  loaded = false;
  await assert.rejects(f.host.reveal('A'), unavailable);
  assert.equal(f.createdSurfaces.length, 0);
});

test('reveal timeout is bounded and late visibility cannot revive or poison later requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({}, false, { onRevealView() {} });
  t.after(() => f.host.disposeGuest());
  let settled = false;
  const pending = f.host.reveal('A');
  const rejected = assert.rejects(pending, error => { settled = true; return error.code === 'UNAVAILABLE'; });
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await rejected;
  const later = f.host.reveal('A');
  f.host.setChromeSession('A', tab('A'));
  f.host.setChromeSurface(revealChrome());
  await later;
  t.mock.timers.tick(5000);
});

for (const close of ['tab', 'session', 'project-move', 'host', 'unload']) {
  test('pending reveal cleans up on ' + close + ' and leaves unrelated sessions intact', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let loaded = true;
    const f = fixture({}, false, { isPluginLoaded: () => loaded, onRevealView() {} });
    t.after(() => f.host.disposeGuest());
    await agentPage(f, 'A', local);
    f.host.setChromeSurface(revealChrome(false));
    const a = f.host.reveal('A');
    const duplicate = f.host.reveal('A');
    const rejectedA = assert.rejects(a, error => error.code === 'UNAVAILABLE');
    const rejectedDuplicate = assert.rejects(duplicate, error => error.code === 'UNAVAILABLE');
    const b = f.host.reveal('B');
    const all = close === 'host' || close === 'unload';
    const rejectedB = all ? assert.rejects(b, error => error.code === 'UNAVAILABLE') : undefined;
    if (close === 'tab') f.host.disposeTab(tab('A', local));
    else if (close === 'session' || close === 'project-move') f.host.disposeSession('A', close === 'project-move' ? close : undefined);
    else { if (close === 'unload') loaded = false; f.host.disposeGuest(); }
    await rejectedA;
    await rejectedDuplicate;
    if (all) await rejectedB;
    else {
      f.host.setChromeSession('B', tab('B'));
      f.host.setChromeSurface(revealChrome());
      await b;
    }
    t.mock.timers.tick(5000);
    loaded = true;
    f.host.setChromeSurface(null);
    const reopened = f.host.reveal('A');
    f.host.setChromeSession('A', all ? tab('A', local) : tab('A'));
    f.host.setChromeSurface(revealChrome());
    await reopened;
  });
}

for (const source of ['chrome', 'surface']) {
  for (const dimension of ['width', 'height']) {
    test(`reveal waits for positive ${source} ${dimension} before completing`, async t => {
      const f = fixture({}, false, { onRevealView() {} });
      t.after(() => f.host.disposeGuest());
      f.host.setChromeSession('A', tab('A'));
      const chrome = revealChrome();
      const bounds = source === 'chrome' ? chrome.bounds : chrome.surfaceView.bounds;
      bounds[dimension] = 0;
      f.host.setChromeSurface(chrome);
      let settled = false;
      const pending = f.host.reveal('A').then(() => { settled = true; });
      await eventually();
      assert.equal(settled, false);
      bounds[dimension] = 600;
      f.host.setChromeSurface(chrome);
      await pending;
      assert.equal(settled, true);
    });
  }
}

test('reveal waits for the actual surface attachment after positive bounds and visibility', async t => {
  const routes = [];
  const f = fixture({}, false, { onRevealView: (...args) => routes.push(args) });
  t.after(() => f.host.disposeGuest());
  f.host.setChromeSession('A', tab('A'));
  const chrome = revealChrome();
  const attached = chrome.surfaceView.webContents;
  chrome.surfaceView.webContents = null;
  f.host.setChromeSurface(chrome);
  let settled = false;
  const pending = f.host.reveal('A').then(() => { settled = true; });
  await eventually();
  assert.equal(settled, false);
  assert.deepEqual(routes, [['A', tab('A')]]);
  chrome.surfaceView.webContents = attached;
  f.host.setChromeSurface(chrome);
  await pending;
  assert.equal(settled, true);
  assert.equal(f.createdSurfaces.length, 0, 'revealing an empty browser never navigates a page');
});

for (const invalid of ['missing', 'hidden', 'disposed', 'destroyed']) {
  test(`reveal rejects a ${invalid} actual surface even with visible positive chrome bounds`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture({}, false, { onRevealView() {} });
    t.after(() => f.host.disposeGuest());
    f.host.setChromeSession('A', tab('A'));
    const chrome = revealChrome();
    if (invalid === 'missing') delete chrome.surfaceView;
    else if (invalid === 'hidden') chrome.surfaceView.visible = false;
    else if (invalid === 'disposed') chrome.surfaceView.destroyed = true;
    else chrome.surfaceView.webContents.isDestroyed = () => true;
    f.host.setChromeSurface(chrome);
    const pending = assert.rejects(f.host.reveal('A'), { code: 'UNAVAILABLE' });
    t.mock.timers.tick(5000);
    await pending;
  });
}
