import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import ts from "typescript";
import * as appearanceColors from "@asterdesk/shared/appearance-colors";

// As in browser-session-isolation, exercise the real pane, host, and CDP
// connection. Only the native surfaces and Electron guest are stand-ins.
const nativeRequire = createRequire(import.meta.url);
const compiled = new Map();
function loadMain(workPanelSurfaces) {
  const cache = new Map();
  function load(file) {
    if (file.endsWith(".json")) return JSON.parse(readFileSync(file, "utf8"));
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    if (!compiled.has(file)) {
      const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      } }).outputText;
      compiled.set(file, runInThisContext("(function(require,module,exports){" + code + "\n})", { filename: file }));
    }
    const require = name => {
      if (name === "electron") return { app: {}, shell: {} };
      if (name === "./work-panel-surface") return { workPanelSurfaces };
      if (name === "@asterdesk/shared/appearance-colors") return appearanceColors;
      if (!name.startsWith(".")) return nativeRequire(name);
      return load(resolve(dirname(file), /\.(ts|json)$/.test(name) ? name : name + ".ts"));
    };
    compiled.get(file)(require, mod, mod.exports);
    return mod.exports;
  }
  return name => load(fileURLToPath(new URL("../electron/main/" + name + ".ts", import.meta.url)));
}

const tab = (session, name) => "session:" + session + ":plugin:pi.browser/browser:" + name;
const one = tab("A", "one");
const two = tab("B", "two");
const uidOf = snapshot => snapshot.tree.match(/- (\S+) /)[1];

const settled = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fakeGuest(sent, id) {
  let attached = false, destroyed = false, url = "";
  const wc = Object.assign(new EventEmitter(), {
    id, isDestroyed: () => destroyed, isFocused: () => false, isCurrentlyAudible: () => false,
    isLoading: () => false, getURL: () => url, setWindowOpenHandler() {}, stop() {},
    session: Object.assign(new EventEmitter(), { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } }),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    async loadURL(target) {
      this.emit("did-start-navigation", {}, target, false, true);
      url = target;
      this.emit("did-navigate", {}, url);
    },
    close() { destroyed = true; this.emit("destroyed"); },
  });
  wc.debugger = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach() { attached = true; },
    detach() { attached = false; this.emit("detach"); },
  });
  wc.debugger.sendCommand = async (method, params, sessionId) => {
    const detail = params?.mode ? `:${params.mode}` : typeof params?.autoAttach === "boolean" ? `:${params.autoAttach ? "on" : "off"}` : "";
    sent.push(`${method}${detail}${sessionId ? `@${sessionId}` : ""}`);
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root" } } };
    if (method === "Accessibility.getFullAXTree") return { nodes: [{ nodeId: "1", backendDOMNodeId: 3,
      role: { value: "link" }, name: { value: "Docs" } }] };
    if (method === "DOM.getBoxModel") {
      const quad = [0, 0, 8, 0, 8, 8, 0, 8];
      return { model: { content: quad, border: quad } };
    }
    if (method === "DOM.getNodeForLocation") return { frameId: "root" };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
    if (method === "DOM.resolveNode") return { object: { objectId: "node" } };
    if (method === "Runtime.callFunctionOn") {
      if (!params.returnByValue) return { result: { objectId: "element" } };
      return { result: { value: { tagName: "A", selector: "nav > a", html: "<a href=\"/docs\">Docs</a>", length: 24 } } };
    }
    return {};
  };
  wc.isLoadingMainFrame = () => false;
  wc.getTitle = () => "Fixture";
  return wc;
}

function harness(getFileRoots = async () => []) {
  const guests = [], sent = [];
  const load = loadMain({
    create() {
      const wc = fakeGuest(sent, guests.length + 1);
      guests.push(wc);
      return {
        native: { webContents: wc }, webContents: wc, ready: Promise.resolve(wc),
        get destroyed() { return wc.isDestroyed(); },
        setBounds() {}, setVisible() {}, destroy() { wc.close(); },
      };
    },
  });
  const { BrowserPane } = load("browser-view");
  const { BrowserHost } = load("browser-host");
  const pane = new BrowserPane(() => {});
  const host = new BrowserHost({ pane, isPluginLoaded: () => true, getFileRoots, onState() {} });
  const bounds = { x: 100, y: 20, width: 400, height: 600 };
  const surface = (visible = true, viewVisible = visible) => host.setChromeSurface({
    pluginId: "pi.browser", viewId: "browser", visible, bounds,
    surfaceView: { visible: viewVisible, destroyed: false, bounds, webContents: { isDestroyed: () => false } },
  });
  surface();
  host.setGuestHole("pi.browser", { x: 0, y: 30, width: 400, height: 570 });
  const navigationListeners = new WeakMap();
  const open = async (sessionId, tabId) => {
    host.setChromeSession(sessionId, tabId);
    await host.navigate({ url: "https://fixture.invalid/" }, undefined, false);
    for (const guest of guests) {
      if (!navigationListeners.has(guest)) {
        navigationListeners.set(guest, guest.listeners("did-start-navigation"));
      }
    }
  };
  // Navigation and automation share a permanent debugger listener until disposal.
  const assertReleased = wc => {
    assert.equal(wc.debugger.listenerCount("message"), wc.isDestroyed() ? 0 : 1);
    assert.equal(wc.debugger.listenerCount("detach"), wc.isDestroyed() ? 0 : 1);
    assert.equal(wc.listenerCount("before-input-event"), 0);
    assert.equal(wc.listenerCount("before-mouse-event"), 0);
    assert.deepEqual(wc.listeners("did-start-navigation"), navigationListeners.get(wc));
  };
  const inspection = () => sent.filter(method => /^(Overlay|Target)\./.test(method));
  return { host, guests, sent, surface, open, assertReleased, inspection, load };
}

test("an explicit cancel fences a rapid restart until the old overlay is off", async () => {
  const { open, host, guests, sent } = harness();
  await open("A", one);
  const cleanup = deferred();
  const debuggerApi = guests[0].debugger;
  const send = debuggerApi.sendCommand;
  debuggerApi.sendCommand = async (method, params, frame) => {
    const result = await send(method, params, frame);
    if (params?.mode === "none") await cleanup.promise;
    return result;
  };
  const first = host.pickElement("A", one);
  await settled();
  host.cancelElementPick();
  const second = host.pickElement("A", one);
  await settled();
  const starts = sent.filter(method => method === "Overlay.enable").length;
  cleanup.resolve();
  assert.equal(starts, 1, "the next overlay must wait for cleanup");
  assert.deepEqual(await first, { status: "cancelled" });
  await settled();
  assert.equal(sent.at(-1), "Target.setAutoAttach:on");
  host.cancelElementPick();
  assert.equal((await second).status, "cancelled");
  host.disposeGuest();
});

test("hiding the guest invalidates picks even when the chrome still has bounds", async () => {
  const { host, open } = harness();
  await open("A", one);
  host.setGuestVisible("pi.browser", false);
  await assert.rejects(host.pickElement("A", one), /no longer visible/);
  host.disposeGuest();
});

test("an old page remains fenced during cleanup even after a pick in another tab", async () => {
  const { host, open, guests } = harness();
  await open("A", one);
  const cleanup = deferred();
  const debuggerApi = guests[0].debugger;
  const send = debuggerApi.sendCommand;
  debuggerApi.sendCommand = (method, params, frame) => params?.mode === "none" ? cleanup.promise : send(method, params, frame);
  const uid = uidOf(await host.snapshot("A"));
  const previous = host.pickElement("A", one);
  await settled();
  const next = tab("A", "other");
  await open("A", next);
  host.selectTab(one, "A");
  const current = host.pickElement("A", next);
  try {
    await assert.rejects(host.click(uid, "A"), { code: "UNAVAILABLE" });
  } finally {
    cleanup.resolve();
    host.cancelElementPick();
    await Promise.all([previous, current]);
    host.disposeGuest();
  }
});

test("picking excludes automation input on its page only, in both directions", async () => {
  const { open, host } = harness();
  await open("B", two);
  await open("A", one);
  const uidA = uidOf(await host.snapshot("A"));
  const uidB = uidOf(await host.snapshot("B"));
  const click = host.click(uidA, "A");
  await assert.rejects(host.pickElement("A", one), { code: "UNAVAILABLE" });
  await click;
  const pick = host.pickElement("A", one);
  await assert.rejects(host.click(uidA, "A"), { code: "UNAVAILABLE" });
  await assert.rejects(host.cdpCommand("Input.dispatchMouseEvent", {}, "A"), { code: "UNAVAILABLE" });
  await host.click(uidB, "B");
  host.cancelElementPick();
  assert.deepEqual(await pick, { status: "cancelled" });
  await host.click(uidA, "A");
  host.disposeGuest();
});

test("a second click cannot reach page handlers during delivery", async () => {
  const { open, host, guests } = harness();
  await open("A", one);
  const delivery = deferred();
  const pick = host.pickElement("A", one, () => delivery.promise);
  const clickBlocked = () => {
    let blocked = false;
    guests[0].emit("before-mouse-event", { preventDefault() { blocked = true; } }, { type: "mouseDown", x: 1, y: 1 });
    return blocked;
  };
  assert(clickBlocked());
  await settled();
  assert(!clickBlocked());
  guests[0].debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "");
  await settled();
  assert(clickBlocked());
  delivery.resolve();
  await pick;
  assert(!clickBlocked());
  host.disposeGuest();
});

test("picking reads the element the user clicks on the visible page", async () => {
  const h = harness();
  await h.open("A", one);
  const pick = h.host.pickElement("A", one);
  await settled();
  assert.deepEqual(h.inspection(), ["Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on"]);
  h.guests[0].debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "");
  const result = await pick;
  assert.equal(result.status, "picked");
  assert.equal(result.element.selector, "nav > a");
  assert.equal(result.element.url, "https://fixture.invalid/");
  assert.equal(h.sent.at(-1), "Target.setAutoAttach:off");
  h.assertReleased(h.guests[0]);
  h.host.disposeGuest();
});

test("a click inside a cross-origin frame is read through that frame's session", async () => {
  const h = harness();
  await h.open("A", one);
  const pick = h.host.pickElement("A", one);
  await settled();
  const guest = h.guests[0];
  guest.debugger.emit("message", {}, "Target.attachedToTarget", { sessionId: "frame-1", targetInfo: { type: "iframe" } }, "");
  await settled();
  assert(h.sent.includes("Overlay.setInspectMode:searchForNode@frame-1"), "the host routes frame commands to their session");
  guest.debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "frame-1");
  assert.equal((await pick).status, "picked");
  assert(h.sent.includes("DOM.resolveNode@frame-1"));
  assert.deepEqual(h.sent.slice(-2), ["Target.setAutoAttach:off", "Target.detachFromTarget"]);
  h.assertReleased(guest);
  h.host.disposeGuest();
});

test("picking needs the visible Browser page", async () => {
  const h = harness();
  await assert.rejects(h.host.pickElement("A", one), /no longer visible/, "no page");
  await h.open("A", one);
  await h.open("B", two);
  await assert.rejects(h.host.pickElement("A", one), /no longer visible/, "a background page");
  h.surface(true, false);
  await assert.rejects(h.host.pickElement("B", two), /no longer visible/, "the native surface is hidden");
  h.surface(false);
  await assert.rejects(h.host.pickElement("B", two), /no longer visible/, "a hidden Browser view");
  assert.deepEqual(h.inspection(), [], "no inspect mode starts on a page the user cannot see");
  h.host.disposeGuest();
});

test("switching, hiding, or closing the page cancels a pending pick", async (t) => {
  const endings = {
    "main-frame navigation": (h) => h.host.navigate({ url: "https://fixture.invalid/next" }, undefined, false),
    "switch tab in this session": (h) => h.host.setChromeSession("A", tab("A", "other")),
    "switch session": (h) => h.host.setChromeSession("B", two),
    "hide the guest": (h) => h.host.setGuestVisible("pi.browser", false),
    "hide the Browser view": (h) => h.surface(false),
    "close the tab": (h) => h.host.disposeTab(one),
    "cancel request": (h) => h.host.cancelElementPick(),
  };
  for (const [name, end] of Object.entries(endings)) {
    await t.test(name, async () => {
      const h = harness();
      await h.open("B", two);
      await h.open("A", one);
      const pick = h.host.pickElement("A", one);
      await settled();
      await end(h);
      assert.deepEqual(await pick, { status: "cancelled" });
      const guest = h.guests[1];
      if (name === "close the tab") {
        assert(guest.isDestroyed(), "closing tears down the inspected renderer and its overlay");
      } else {
        assert.deepEqual(h.inspection().slice(-3), ["Overlay.setInspectMode:none", "Overlay.disable", "Target.setAutoAttach:off"],
          "inspect mode and frame attaching are turned off");
      }
      h.assertReleased(guest);
      h.host.disposeGuest();
    });
  }
});

test("starting to resolve a new address cancels selection before the old page can deliver", async (t) => {
  const roots = deferred();
  let pending = false;
  const h = harness(() => pending ? roots.promise : Promise.resolve([]));
  t.after(() => h.host.disposeGuest());
  await h.open("A", one);
  const delivered = [];
  const pick = h.host.pickElement("A", one, async element => { delivered.push(element); });
  await settled();
  pending = true;
  const navigation = h.host.navigate({ url: "https://fixture.invalid/next" }, undefined, false);
  try {
    h.guests[0].debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "");
    await settled();
    assert.deepEqual(delivered, [], "no reference from the old page during authorization");
    assert.deepEqual(h.inspection().slice(-3), ["Overlay.setInspectMode:none", "Overlay.disable", "Target.setAutoAttach:off"]);
  } finally {
    roots.resolve([]);
    await navigation;
  }
  assert.deepEqual(await pick, { status: "cancelled" });
  h.assertReleased(h.guests[0]);
});

test("the Browser channel reports readiness and delivers markup only to the owning conversation", async (t) => {
  const h = harness();
  t.after(() => h.host.disposeGuest());
  await h.open("A", one);
  const { createBrowserElementPickChannels } = h.load("browser-element-pick-channels");
  const reports = [], attachments = [];
  const channels = createBrowserElementPickChannels({
    host: () => h.host,
    canUseBrowser: sender => sender === 7,
    report: (request, ready) => reports.push({ request, ready }),
    publish: async attachment => { attachments.push(attachment); return true; },
  });
  const payload = { ...h.host.getContext(), request: 8 };
  const start = sender => channels.invoke("pi.browser", "browser.pickElement", payload, sender);
  await assert.rejects(start(undefined), { code: "PERMISSION_DENIED" });
  await assert.rejects(start(9), { code: "PERMISSION_DENIED" });
  const pick = start(7);
  await settled();
  assert.deepEqual(reports.at(-1), { request: 8, ready: true });
  await channels.invoke("pi.browser", "browser.cancelElementPick", { request: 7 }, 7);
  h.guests[0].debugger.emit("message", {}, "Overlay.inspectNodeRequested", { backendNodeId: 3 }, "");
  assert.deepEqual(await pick, { status: "added" });
  assert.deepEqual(reports.at(-1), { request: 8, ready: false });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].sessionId, "A");
  assert.match(attachments[0].markup, /<a href="\/docs">Docs<\/a>/);
  h.assertReleased(h.guests[0]);
});

test("a new pick replaces the pending one only after its inspect mode and frame attaching are off", async () => {
  const h = harness();
  await h.open("A", one);
  const first = h.host.pickElement("A", one);
  await settled();
  const second = h.host.pickElement("A", one);
  assert.deepEqual(await first, { status: "cancelled" });
  await settled();
  assert.deepEqual(h.inspection(), [
    "Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on",
    "Overlay.setInspectMode:none", "Overlay.disable", "Target.setAutoAttach:off",
    "Overlay.enable", "Overlay.setInspectMode:searchForNode", "Target.setAutoAttach:on",
  ]);
  h.host.cancelElementPick();
  assert.deepEqual(await second, { status: "cancelled" });
  h.host.disposeGuest();
});
