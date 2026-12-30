import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import vm from "node:vm";
import ts from "typescript";

const nativeRequire = createRequire(import.meta.url);
function fixture(surface = {}, connection) {
  const opened = [];
  const electron = { app: {}, WebContentsView: class {}, shell: {
    async openExternal(url) { opened.push(url); },
  } };
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    } }).outputText;
    const require = (name) => name === "./browser-cdp-connection" ? connection : name === "./work-panel-surface" ? { workPanelSurfaces: surface } : name === "electron" ? electron : name.startsWith(".")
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
    isLoading: () => false, isCurrentlyAudible: () => false, navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    loadURL: (url) => handler(url), stop() {},
  };
  const entry = { view: { webContents: wc, ready: Promise.resolve(wc), destroyed: false }, fileRoots: [], favicon: "", watcher: null, watchedDir: null, reloadTimer: null };
  pane.entries.set(pane.activeKey, entry);
  pane.stateFor = (owner) => ({ url: owner.view.webContents.getURL(), title: "Old page", isLoading: false });
  pane.publish = () => {};
  pane.visible = true;
  pane.attach = () => {};
  return { pane, wc, entry, opened, readState: () => BrowserPane.prototype.stateFor.call(pane, entry),
    loadWith: (fn) => { handler = fn; }, setUrl: (url) => { currentUrl = url; } };
}
const target = "http://127.0.0.1:7864/settings/system/";

test("failed target stays embedded unless the user explicitly opens the failed URL", async () => {
  const f = fixture(); f.loadWith(async () => { throw new Error("ERR_CONNECTION_REFUSED"); });
  await assert.rejects(f.pane.navigateAndWait(target), (e) => {
    assert.equal(e.code, "BROWSER_NAVIGATION_FAILED");
    assert.match(e.message, /7864\/settings\/system/);
    assert.match(e.message, /not evidence of a redirect/);
    assert.doesNotMatch(e.message, /system default browser/);
    return true;
  });
  assert.deepEqual(f.opened, []);
  assert.throws(() => f.pane.assertNavigationReady(), /ERR_CONNECTION_REFUSED/);
  f.pane.openExternal();
  assert.deepEqual(f.opened, [target]);
});

test("real successful redirects remain successful and do not open an external browser", async () => {
  const f = fixture(); f.loadWith(async () => f.setUrl("https://example.com/login"));
  const state = await f.pane.navigateAndWait("https://example.com/private");
  assert.equal(state.url, "https://example.com/login");
  assert.deepEqual(f.opened, []); f.pane.assertNavigationReady();
});

test("a timed-out navigation is a failure, not a snapshot of the old page", async () => {
  const f = fixture(); f.loadWith(() => new Promise(() => {}));
  await assert.rejects(f.pane.navigateAndWait(target, [], 5), /Navigation timed out/);
  assert.deepEqual(f.opened, []);
  assert.throws(() => f.pane.assertNavigationReady(), /Navigation timed out/);
});

test("missing HTML input is not sent to Chromium as an HTTP URL", async () => {
  const f = fixture(); const loaded = [];
  f.loadWith(async url => { loaded.push(url); });
  for (const path of ["screen.html", "demo/screen.htm#top", "site.example/missing.html", "./demo/screen.html", "file:///invalid%2fpath.html"]) {
    await assert.rejects(f.pane.navigateAndWait(path), /invalid|existing file/i);
  }
  assert.deepEqual(loaded, []);
  assert.deepEqual(f.opened, []);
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

test("explicit web URLs and normal host addresses still load in the embedded guest", async () => {
  const f = fixture();
  for (const [raw, expected] of [["example.test", "http://example.test/"], ["example.test/news", "http://example.test/news"], ["localhost:5173/demo.html", "http://localhost:5173/demo.html"], ["https://example.test/page.html", "https://example.test/page.html"]]) {
    assert.equal((await f.pane.navigateAndWait(raw)).url, expected);
  }
  assert.deepEqual(f.opened, []);
});

async function trackedPane(t, send) {
  const { EventEmitter } = await import("node:events");
  const leases = [];
  const surface = {};
  const { pane, wc } = fixture(surface, {
    acquireBrowserCdp(_wc, message, disconnect) {
      const lease = {
        message, disconnect, released: false,
        isCurrent: () => !lease.released,
        release() { lease.released = true; },
        async send(method) {
          if (send) return send(method);
          if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root" } } };
        },
      };
      leases.push(lease);
      return lease;
    },
  });
  pane.entries.clear();
  delete pane.stateFor;
  let id = 0;
  surface.create = () => {
    const guest = Object.assign(new EventEmitter(), wc, {
      id: ++id, setWindowOpenHandler() {}, reload() {}, isFocused: () => true,
      session: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } }),
    });
    return { webContents: guest, native: { webContents: guest }, ready: Promise.resolve(guest),
      setVisible() {}, setBounds() {}, destroy() { this.destroyed = true; } };
  };
  pane.window = { isFocused: () => true };
  t.after(() => pane.dispose());
  const tab = async (name) => {
    const key = `session:a:plugin:pi.browser/browser:${name}`;
    pane.setTabId(key, { sessionId: "a", tabId: key });
    await pane.navigateAndWait(target);
    await new Promise(setImmediate);
    const guest = pane.getWebContents(key);
    const emit = (method, params) => leases[guest.id - 1]?.message(method, params);
    return { key, guest, emit,
      available: () => pane.getSessionTabs("a").find(x => x.state.tabId === key).available,
      start: loaderId => emit("Page.frameStartedNavigating", { frameId: "root", loaderId }),
      commit: (loaderId, extra) => emit("Page.frameNavigated", { frame: { id: "root", loaderId, url: target, ...extra } }),
      load: (loaderId, frameId = "root") => emit("Page.lifecycleEvent", { name: "load", loaderId, frameId }),
    };
  };
  return { pane, tab, leases };
}

test("manual refresh after timeout needs a new main-frame loader, commit and load", async t => {
  const { pane, tab, leases } = await trackedPane(t);
  const b = await tab("b");
  const a = await tab("a");
  let rejectLate;
  a.guest.loadURL = () => { a.start("timeout"); return new Promise((_, reject) => { rejectLate = reject; }); };
  await assert.rejects(pane.navigateAndWait("https://timeout.test/", [], 5), /timed out/);
  a.commit("timeout"); a.load("timeout");
  assert.equal(a.available(), false);
  pane.action("reload");
  a.start("old"); a.start("new"); a.commit("old"); a.load("old"); a.load("new");
  assert.equal(a.available(), false);
  a.commit("new"); a.load("new", "child");
  assert.equal(a.available(), false);
  a.load("new");
  rejectLate(new Error("ERR_ABORTED"));
  await new Promise(setImmediate);
  assert.equal(a.available(), true);
  pane.assertNavigationReady();
  a.start("pending");
  assert.equal(pane.isInputTarget(a.guest.id), false);
  assert.throws(() => pane.isBackgroundInputTarget(a.guest.id), /pending/);
  assert.throws(() => pane.assertNavigationReady());
  assert.equal(b.available(), true);
  assert.equal(pane.getState().agentConnected, false);
  pane.disposeTab(a.key);
  assert.equal(leases[1].released, true);
});

test("error documents, aborted requests and stop never recover via lifecycle load", async t => {
  const { pane, tab } = await trackedPane(t);
  const a = await tab("a");
  for (const id of ["error", "unreachable", "abort", "stop"]) {
    a.start(id);
    if (id === "stop") pane.action("stop");
    if (id === "abort") {
      a.emit("Network.requestWillBeSent", { type: "Document", frameId: "root", loaderId: id, requestId: "req" });
      a.emit("Network.loadingFailed", { requestId: "req", canceled: true });
    }
    a.commit(id, id === "error" ? { url: "chrome-error://chromewebdata/" } : id === "unreachable" ? { unreachableUrl: target } : {});
    a.load(id);
    assert.equal(a.available(), false, id);
    a.start(id + "retry"); a.commit(id + "retry"); a.load(id + "retry");
    assert.equal(a.available(), true);
  }
});

test("reconnecting loses in-flight evidence and ignores the retired lease", async t => {
  const { tab, leases } = await trackedPane(t);
  const a = await tab("a");
  for (const navigationType of ["sameDocument", "historySameDocument"]) {
    a.emit("Page.frameStartedNavigating", { frameId: "root", loaderId: "fragment", navigationType });
  }
  assert.equal(a.available(), true);
  a.start("pending"); a.commit("pending");
  leases[0].disconnect();
  await new Promise(setImmediate);
  a.load("pending");
  const message = leases[1].message;
  message("Page.lifecycleEvent", { name: "load", frameId: "root", loaderId: "pending" });
  assert.equal(a.available(), false);
  message("Page.frameStartedNavigating", { frameId: "root", loaderId: "fresh" });
  message("Page.frameNavigated", { frame: { id: "root", loaderId: "fresh", url: target } });
  message("Page.lifecycleEvent", { name: "load", frameId: "root", loaderId: "fresh" });
  assert.equal(a.available(), true);
});


test("navigation initialization replays a completed refresh in the frame-tree response gap", async t => {
  let resolveTree;
  let hold = false;
  const { pane, tab, leases } = await trackedPane(t, method => {
    if (method !== "Page.getFrameTree") return {};
    if (hold) return new Promise(resolve => { resolveTree = resolve; });
    return { frameTree: { frame: { id: "root" } } };
  });
  const a = await tab("a");
  a.guest.loadURL = () => new Promise(() => {});
  await assert.rejects(pane.navigateAndWait("https://timeout.test/", [], 5), /timed out/);
  hold = true;
  leases[0].disconnect();
  await new Promise(setImmediate);
  const message = leases[1].message;
  message("Page.frameStartedNavigating", { frameId: "root", loaderId: "gap-refresh" });
  message("Page.frameNavigated", { frame: { id: "root", loaderId: "gap-refresh", url: target } });
  message("Page.lifecycleEvent", { name: "load", frameId: "root", loaderId: "gap-refresh" });
  assert.equal(a.available(), false);
  resolveTree({ frameTree: { frame: { id: "root" } } });
  await new Promise(setImmediate);
  assert.equal(a.available(), true);
});

test("manual refresh supersedes an awaited navigation without stopping the successor", async t => {
  const { pane, tab } = await trackedPane(t);
  const a = await tab("a");
  let rejectOld;
  let stopped = 0;
  a.guest.stop = () => { stopped++; };
  a.guest.loadURL = () => new Promise((_, reject) => { rejectOld = reject; });
  const old = pane.navigateAndWait("https://slow.test/");
  const rejected = assert.rejects(old, /ERR_ABORTED|superseded/i);
  await new Promise(setImmediate);
  a.start("old");
  a.start("manual-reload"); a.commit("manual-reload"); a.load("manual-reload");
  rejectOld(new Error("ERR_ABORTED"));
  await rejected;
  assert.equal(stopped, 0);
  assert.equal(a.available(), true);
});

test("attachment abort requires the matching guest download before restoring the retained document", async t => {
  const { pane, tab } = await trackedPane(t);
  const a = await tab("a");
  const session = a.guest.session;
  const download = { getURLChain: () => ["https://example.com/file"] };
  a.start("file");
  a.emit("Network.requestWillBeSent", { frameId: "root", loaderId: "file", type: "Document", requestId: "download", request: { url: "https://example.com/file" } });
  a.emit("Network.loadingFailed", { requestId: "download", errorText: "net::ERR_ABORTED" });
  assert.equal(a.available(), false);
  session.emit("will-download", {}, download, {});
  assert.equal(a.available(), false);
  session.emit("will-download", {}, { getURLChain: () => ["https://example.com/other"] }, a.guest);
  assert.equal(a.available(), false);
  session.emit("will-download", {}, download, a.guest);
  assert.equal(a.available(), true);
  pane.dispose();
  assert.equal(session.listenerCount("will-download"), 0);
});

for (const [name, frame, expected] of [
  ["matching commit", { id: "root", loaderId: "gap", url: target }, true],
  ["old loader", { id: "root", loaderId: "old", url: target }, false],
  ["error document", { id: "root", loaderId: "gap", url: "chrome-error://chromewebdata/" }, false],
  ["unreachable URL", { id: "root", loaderId: "gap", url: target, unreachableUrl: target }, false],
]) {
  test("initial frame-tree evidence requires " + name, async t => {
    let resolveTree;
    let hold = false;
    const { pane, tab, leases } = await trackedPane(t, method => {
      if (method !== "Page.getFrameTree") return {};
      if (hold) return new Promise(resolve => { resolveTree = resolve; });
      return { frameTree: { frame: { id: "root" } } };
    });
    const a = await tab("a");
    hold = true;
    leases[0].disconnect();
    await new Promise(setImmediate);
    const message = leases[1].message;
    message("Page.frameStartedNavigating", { frameId: "root", loaderId: "gap" });
    message("Page.lifecycleEvent", { name: "load", frameId: "root", loaderId: "gap" });
    resolveTree({ frameTree: { frame } });
    await new Promise(setImmediate);
    assert.equal(a.available(), expected);
  });
}

test("timeout retires buffered initialization evidence before the frame-tree response", async t => {
  let resolveTree;
  let hold = false;
  const { pane, tab, leases } = await trackedPane(t, method => {
    if (method !== "Page.getFrameTree") return {};
    if (hold) return new Promise(resolve => { resolveTree = resolve; });
    return { frameTree: { frame: { id: "root" } } };
  });
  const a = await tab("a");
  hold = true;
  leases[0].disconnect();
  await new Promise(setImmediate);
  a.guest.loadURL = () => {
    leases[1].message("Page.frameStartedNavigating", { frameId: "root", loaderId: "expired" });
    return new Promise(() => {});
  };
  await assert.rejects(pane.navigateAndWait("https://timeout.test/", [], 5), /timed out/);
  leases[1].message("Page.lifecycleEvent", { name: "load", frameId: "root", loaderId: "expired" });
  resolveTree({ frameTree: { frame: { id: "root", loaderId: "expired", url: target } } });
  await new Promise(setImmediate);
  assert.equal(a.available(), false);
});

for (const order of ["download-first", "abort-first"]) {
  test("attachment confirmation preserves prior failure and retires on a new navigation: " + order, async t => {
    const { pane, tab } = await trackedPane(t);
    const a = await tab("a");
    a.guest.loadURL = () => new Promise(() => {});
    await assert.rejects(pane.navigateAndWait("https://timeout.test/", [], 5), /timed out/);
    const session = a.guest.session;
    const item = { getURLChain: () => ["https://fixture.test/file"] };
    const start = id => {
      a.start(id);
      a.emit("Network.requestWillBeSent", { frameId: "root", loaderId: id, type: "Document", requestId: id, request: { url: "https://fixture.test/file" } });
    };
    const abort = id => a.emit("Network.loadingFailed", { requestId: id, errorText: "net::ERR_ABORTED" });
    start("file");
    if (order === "abort-first") abort("file");
    session.emit("will-download", {}, item, a.guest);
    if (order === "download-first") abort("file");
    assert.equal(a.available(), false, "download must not clear the prior timeout");
    a.start("retry"); a.commit("retry"); a.load("retry");
    assert.equal(a.available(), true);
    start("late-file"); abort("late-file");
    a.start("new");
    session.emit("will-download", {}, item, a.guest);
    assert.equal(a.available(), false, "old download cannot clear a newer pending page");
    a.commit("new"); a.load("new");
    assert.equal(a.available(), true);
    a.guest.isDestroyed = () => true;
    a.guest.emit("destroyed");
    assert.equal(session.listenerCount("will-download"), 0);
  });
}

for (const order of ["abort-first", "download-first"]) {
  test("initialization replays attachment confirmation: " + order, async t => {
    let resolveTree;
    const { tab, leases } = await trackedPane(t, method => method === "Page.getFrameTree"
      ? new Promise(resolve => { resolveTree = resolve; }) : {});
    const a = await tab("a");
    const message = leases[0].message;
    message("Page.frameStartedNavigating", { frameId: "root", loaderId: "file" });
    message("Network.requestWillBeSent", { frameId: "root", loaderId: "file", type: "Document", requestId: "file", request: { url: "https://fixture.test/file" } });
    const abort = () => message("Network.loadingFailed", { requestId: "file", errorText: "net::ERR_ABORTED" });
    if (order === "abort-first") abort();
    a.guest.session.emit("will-download", {}, { getURLChain: () => ["https://fixture.test/file"] }, a.guest);
    if (order === "download-first") abort();
    resolveTree({ frameTree: { frame: { id: "root" } } });
    await new Promise(setImmediate);
    assert.equal(a.available(), true, "confirmed download retains the healthy document");
  });
}

test("late same-URL download cannot retire a live successor", async t => {
  const { tab } = await trackedPane(t);
  const a = await tab("a");
  for (const id of ["old", "new"]) {
    a.start(id);
    a.emit("Network.requestWillBeSent", { frameId: "root", loaderId: id, type: "Document", requestId: id, request: { url: "https://fixture.test/file" } });
    if (id === "old") a.emit("Network.loadingFailed", { requestId: id, errorText: "net::ERR_ABORTED" });
  }
  a.guest.session.emit("will-download", {}, { getURLChain: () => ["https://fixture.test/file"] }, a.guest);
  assert.equal(a.available(), false);
  a.commit("new"); a.load("new");
  assert.equal(a.available(), true, "successor still owns its commit/load transition");
});

for (const order of ["abort-first", "download-first"]) {
  test("healthy attachment waits for abort before restoring readiness: " + order, async t => {
    const { tab } = await trackedPane(t); const a = await tab("a");
    a.start("file");
    a.emit("Network.requestWillBeSent", { frameId: "root", loaderId: "file", type: "Document", requestId: "file", request: { url: "https://fixture.test/file" } });
    const abort = () => a.emit("Network.loadingFailed", { requestId: "file", errorText: "net::ERR_ABORTED" });
    if (order === "abort-first") abort();
    a.guest.session.emit("will-download", {}, { getURLChain: () => ["https://fixture.test/file"] }, a.guest);
    if (order === "download-first") { assert.equal(a.available(), false); abort(); }
    assert.equal(a.available(), true);
  });
}
