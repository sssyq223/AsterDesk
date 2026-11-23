import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import vm from "node:vm";
import ts from "typescript";

const nativeRequire = createRequire(import.meta.url);
function fixture() {
  const opened = [];
  let externalError;
  const electron = { app: {}, WebContentsView: class {}, shell: {
    async openExternal(url) { opened.push(url); if (externalError) throw externalError; },
  } };
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    } }).outputText;
    const require = (name) => name === "./work-panel-surface" ? { workPanelSurfaces: {} } : name === "electron" ? electron : name.startsWith(".")
      ? load(resolve(dirname(file), name + ".ts")) : nativeRequire(name);
    vm.runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: file })(require, mod, mod.exports);
    return mod.exports;
  }
  const { BrowserPane } = load(resolve("electron/main/browser-view.ts"));
  const pane = new BrowserPane(() => {});
  let currentUrl = "http://127.0.0.1:5173/";
  let handler = async (url) => { currentUrl = url; };
  const wc = {
    isDestroyed: () => false, getURL: () => currentUrl, getTitle: () => "Old page",
    isLoading: () => false, navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    loadURL: (url) => handler(url), stop() {},
  };
  const entry = { view: { webContents: wc, ready: Promise.resolve(wc), destroyed: false }, fileRoot: null, favicon: "", watcher: null, watchedDir: null, reloadTimer: null };
  pane.entries.set(pane.activeKey, entry);
  pane.stateFor = (owner) => ({ url: owner.view.webContents.getURL(), title: "Old page", isLoading: false });
  pane.publish = () => {};
  pane.visible = true;
  pane.attach = () => {};
  return { pane, wc, entry, opened, readState: () => BrowserPane.prototype.stateFor.call(pane, entry), failExternal: (e) => { externalError = e; },
    loadWith: (fn) => { handler = fn; }, setUrl: (url) => { currentUrl = url; } };
}
const target = "http://127.0.0.1:7864/settings/system/";

test("failed target never succeeds as the retained page, and falls back to the original URL", async () => {
  const f = fixture(); f.loadWith(async () => { throw new Error("ERR_CONNECTION_REFUSED"); });
  await assert.rejects(f.pane.navigateAndWait(target), (e) => {
    assert.equal(e.code, "BROWSER_NAVIGATION_FAILED");
    assert.match(e.message, /7864\/settings\/system/);
    assert.match(e.message, /not evidence of a redirect/);
    assert.match(e.message, /system default browser/);
    return true;
  });
  assert.deepEqual(f.opened, [target]);
  assert.throws(() => f.pane.assertNavigationReady(), /ERR_CONNECTION_REFUSED/);
  f.pane.openExternal();
  assert.deepEqual(f.opened, [target, target]);
});

test("real successful redirects remain successful and do not open an external browser", async () => {
  const f = fixture(); f.loadWith(async () => f.setUrl("https://example.com/login"));
  const state = await f.pane.navigateAndWait("https://example.com/private");
  assert.equal(state.url, "https://example.com/login");
  assert.deepEqual(f.opened, []); f.pane.assertNavigationReady();
});

test("a timed-out navigation is a failure, not a snapshot of the old page", async () => {
  const f = fixture(); f.loadWith(() => new Promise(() => {}));
  await assert.rejects(f.pane.navigateAndWait(target, null, 5), /Navigation timed out/);
  assert.deepEqual(f.opened, [target]);
  assert.throws(() => f.pane.assertNavigationReady(), /Navigation timed out/);
});

test("external browser failure is reported without hiding the original load failure", async () => {
  const f = fixture(); f.loadWith(async () => { throw new Error("ERR_CONNECTION_REFUSED"); });
  f.failExternal(new Error("shell unavailable"));
  await assert.rejects(f.pane.navigateAndWait(target), /ERR_CONNECTION_REFUSED.*shell unavailable/);
});

test("a superseded request cannot open the old target externally or poison the new page", async () => {
  const f = fixture(); let rejectOld;
  f.loadWith(() => new Promise((_, reject) => { rejectOld = reject; }));
  const first = f.pane.navigateAndWait(target);
  const rejected = assert.rejects(first, /ERR_ABORTED/);
  await Promise.resolve(); // Let the ready guest start the old navigation.
  f.loadWith(async (url) => f.setUrl(url));
  await f.pane.navigateAndWait("https://example.com/new");
  rejectOld(new Error("ERR_ABORTED")); await rejected;
  assert.deepEqual(f.opened, []); f.pane.assertNavigationReady();
});

test("retry after a failure reloads even if Chromium retained the failed URL", async () => {
  const f = fixture();
  f.loadWith(async (url) => { f.setUrl(url); throw new Error("ERR_CONNECTION_REFUSED"); });
  await assert.rejects(f.pane.navigateAndWait(target));
  let loads = 0; f.loadWith(async () => { loads++; });
  await f.pane.navigateAndWait(target);
  assert.equal(loads, 1); f.pane.assertNavigationReady();
});

test("a successful same-URL navigation reuses the existing document", async () => {
  const f = fixture(); f.setUrl(target);
  let loads = 0; f.loadWith(async () => { loads++; });
  const state = await f.pane.navigateAndWait(target);
  assert.equal(state.url, target);
  assert.equal(loads, 0); assert.deepEqual(f.opened, []);
});

test("invalid external protocols never invoke a system handler", async () => {
  const f = fixture();
  f.loadWith(async () => { throw new Error("must not load"); });
  await assert.rejects(f.pane.navigateAndWait("javascript:alert(1)"));
  assert.deepEqual(f.opened, []);
});

test("failed browser actions guard the calling session's target without selecting it", () => {
  const source = readFileSync(resolve("electron/main/browser-host.ts"), "utf8");
  const guard = source.slice(source.indexOf("  private requireWebContents("), source.indexOf("  private controller("));
  assert.doesNotMatch(guard, /setTabId|adoptPending/);
  assert.ok(guard.indexOf("this.requireAgentTab(sessionId)") < guard.indexOf("this.pane.assertNavigationReady(key)"));
  assert.ok(guard.indexOf("this.pane.assertNavigationReady(key)") < guard.indexOf("this.pane.getWebContents(key)"));
});


test("the inert guest bootstrap is not a page, URL, title or CDP target", () => {
  const f = fixture(); f.setUrl("about:blank#asterdesk-guest-fixture");
  assert.equal(f.pane.hasPage(), false);
  assert.equal(f.pane.getWebContents(), null);
  const state = f.readState();
  assert.equal(state.url, ""); assert.equal(state.title, "");
  assert.equal(state.isLoading, false); assert.equal(state.canGoBack, false);
  f.setUrl(target);
  assert.equal(f.pane.hasPage(), true); assert.equal(f.pane.getWebContents(), f.wc);
  assert.equal(f.readState().url, target);
});

for (const change of ['switch', 'hide']) {
  test(`navigation failure after ${change} cannot open an external window`, async () => {
    const f = fixture(); let rejectLoad;
    f.loadWith(() => new Promise((_, reject) => { rejectLoad = reject; }));
    const loading = f.pane.navigateAndWait(target);
    const rejected = assert.rejects(loading, /ERR_CONNECTION_REFUSED/);
    await Promise.resolve();
    if (change === 'switch') f.pane.activeKey = 'session:B:browser';
    else f.pane.visible = false;
    rejectLoad(new Error('ERR_CONNECTION_REFUSED'));
    await rejected;
    assert.deepEqual(f.opened, []);
    assert.equal(f.entry.failedNavigation.url, target);
    if (change === 'switch') assert.equal(f.pane.activeKey, 'session:B:browser');
  });
}