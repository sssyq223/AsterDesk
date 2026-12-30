import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { subscribeBrowserPreview } = await import("../src/features/app/browser-preview-bridge.ts");
const { api } = await import("../src/lib/api.ts");
const { createWorkPanelSlice, switchWorkPanelSession } = await import("../src/stores/slices/work-panel-slice.ts");
const { browserPluginTab, sessionBrowserTab } = await import("../src/lib/work-panel-tabs.ts");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(t) {
  let listener;
  const ipcCalls = [];
  const previous = globalThis.window;
  globalThis.window = { piDesktop: {
    on: (_channel, callback) => { listener = callback; return () => { listener = undefined; }; },
    invoke: (...args) => { ipcCalls.push(args); return Promise.resolve({ ok: true, data: undefined }); },
  } };
  t.after(() => { globalThis.window = previous; });
  let state = {
    activeSessionId: "visible", selectingSessionId: undefined,
    workPanelOpen: false, workPanelWidth: 560, workPanelTabs: [],
    activeWorkPanelTabId: null, workPanelFileRequest: null, workPanelContexts: {},
  };
  const get = () => state;
  const set = (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; };
  Object.assign(state, createWorkPanelSlice({ get, set, isSessionSelectionPending: () => false }));
  const selectCalls = [];
  const selections = [];
  state.selectSession = (id) => {
    selectCalls.push(id);
    const completion = deferred();
    selections.push(completion);
    return completion.promise;
  };
  const errors = [];
  const stop = subscribeBrowserPreview({ onBrowserPreview: api.onBrowserPreview, getState: get, onError: (error) => errors.push(error) });
  t.after(stop);
  const select = (id) => {
    set({ ...switchWorkPanelSession(state, id), activeSessionId: id, selectingSessionId: undefined });
  };
  return { get, set, select, emit: (event) => listener(event), stop, selectCalls, selections, errors, ipcCalls };
}

test("Main reveal selects the exact existing browser page without navigation or losing its location", async (t) => {
  const h = setup(t);
  const first = sessionBrowserTab(browserPluginTab("https://first.example"), "visible");
  const second = sessionBrowserTab(browserPluginTab("https://second.example"), "visible");
  h.get().openWorkPanelTab(first);
  h.get().openWorkPanelTab(second);
  h.get().collapseWorkPanel();
  await h.emit({ sessionId: "visible", tabId: first.id, reveal: true });
  assert.equal(h.get().activeWorkPanelTabId, first.id);
  assert.deepEqual(h.get().workPanelTabs, [first, second]);
  assert.equal(h.get().workPanelOpen, true);
  assert.deepEqual(h.selectCalls, []);
  assert.deepEqual(h.ipcCalls, []);
});

test("background reveal waits for public session selection then opens its exact page", async (t) => {
  const h = setup(t);
  const page = sessionBrowserTab(browserPluginTab("https://background.example"), "background");
  h.get().openWorkPanelTabForSession("background", page);
  const done = h.emit({ sessionId: "background", tabId: page.id, reveal: true });
  assert.deepEqual(h.selectCalls, ["background"]);
  assert.equal(h.get().activeSessionId, "visible");
  assert.equal(h.get().workPanelOpen, false);
  h.select("background");
  h.selections[0].resolve();
  await done;
  assert.equal(h.get().workPanelOpen, true);
  assert.equal(h.get().activeWorkPanelTabId, page.id);
  assert.deepEqual(h.get().workPanelTabs, [page]);
  assert.deepEqual(h.ipcCalls, []);
});

test("file preview followed immediately by reveal delivers one location into one tab after selection", async (t) => {
  const h = setup(t);
  const preview = h.emit({ sessionId: "background", path: "index.html", url: "http://localhost/index.html" });
  const reveal = h.emit({ sessionId: "background", reveal: true });
  assert.deepEqual(h.selectCalls, ["background"]);
  h.select("background");
  h.selections[0].resolve();
  await Promise.all([preview, reveal]);
  const tabs = h.get().workPanelTabs;
  assert.equal(tabs.length, 1);
  // Preserve the existing renderer preview path's workspace-path precedence.
  assert.equal(tabs[0].location, "index.html");
  assert.equal(h.get().activeWorkPanelTabId, tabs[0].id);
  await h.emit({ sessionId: "background", reveal: true });
  assert.deepEqual(h.get().workPanelTabs, tabs);
  assert.deepEqual(h.ipcCalls, []);
});

test("no-id reveal creates a blank browser only when no browser is selected; URL previews still navigate via location", async (t) => {
  const h = setup(t);
  await h.emit({ sessionId: "visible", reveal: true });
  assert.equal(h.get().workPanelTabs.length, 1);
  assert.equal(h.get().workPanelTabs[0].location, undefined);
  await h.emit({ sessionId: "visible", url: "https://preview.example" });
  assert.equal(h.get().workPanelTabs.length, 2);
  assert.equal(h.get().workPanelTabs[1].location, "https://preview.example");
});

for (const target of ["missing", "other-session", "not-browser"]) {
  test(`${target} reveal does not create a replacement browser`, async (t) => {
    const h = setup(t);
    const page = sessionBrowserTab(browserPluginTab("https://existing.example"), "visible");
    h.get().openWorkPanelTab(page);
    const other = { id: "plugin:example/view", kind: "plugin", resource: "example/view" };
    h.get().openWorkPanelTab(other);
    h.get().collapseWorkPanel();
    const tabs = h.get().workPanelTabs;
    const tabId = target === "missing" ? `${page.id}:missing`
      : target === "other-session" ? sessionBrowserTab(browserPluginTab(), "other").id
      : other.id;
    await h.emit({ sessionId: "visible", tabId, reveal: true });
    assert.equal(h.get().workPanelOpen, false);
    assert.equal(h.get().activeWorkPanelTabId, other.id);
    assert.deepEqual(h.get().workPanelTabs, tabs);
    assert.deepEqual(h.ipcCalls, []);
  });
}

test("same-session preview followed immediately by reveal reuses the preview page", async (t) => {
  const h = setup(t);
  await Promise.all([
    h.emit({ sessionId: "visible", url: "https://preview.example" }),
    h.emit({ sessionId: "visible", reveal: true }),
  ]);
  assert.equal(h.get().workPanelTabs.length, 1);
  assert.equal(h.get().workPanelTabs[0].location, "https://preview.example");
  assert.equal(h.get().activeWorkPanelTabId, h.get().workPanelTabs[0].id);
  assert.deepEqual(h.selectCalls, []);
  assert.deepEqual(h.ipcCalls, []);
});

for (const result of ["failed", "stale", "rejected", "disposed", "pending-other"]) {
  test(`${result} selection does not open a tab or navigate`, async (t) => {
    const h = setup(t);
    const done = h.emit({ sessionId: "background", url: "https://preview.example" });
    if (result === "failed") {
      h.selections[0].resolve();
    } else if (result === "rejected") {
      h.selections[0].reject(new Error("selection failed"));
    } else {
      h.select(result === "stale" ? "elsewhere" : "background");
      if (result === "disposed") h.stop();
      if (result === "pending-other") h.set({ selectingSessionId: "elsewhere" });
      h.selections[0].resolve();
    }
    await done;
    assert.equal(h.get().workPanelOpen, false);
    assert.deepEqual(h.get().workPanelTabs, []);
    assert.deepEqual(h.ipcCalls, []);
    assert.equal(h.errors.length, result === "rejected" ? 1 : 0);
  });
}

test("a newer reveal wins over a pending background selection", async (t) => {
  const h = setup(t);
  const page = sessionBrowserTab(browserPluginTab("https://newer.example"), "newer");
  h.get().openWorkPanelTabForSession("newer", page);
  const old = h.emit({ sessionId: "background", reveal: true });
  const latest = h.emit({ sessionId: "newer", tabId: page.id, reveal: true });
  h.select("newer");
  h.selections[1].resolve();
  await latest;
  h.selections[0].resolve();
  await old;
  assert.equal(h.get().activeWorkPanelTabId, page.id);
  assert.equal(h.get().workPanelTabs.length, 1);
});
