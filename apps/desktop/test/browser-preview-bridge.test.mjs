import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { subscribeBrowserPreview } = await import("../src/features/app/browser-preview-bridge.ts");
const { api } = await import("../src/lib/api.ts");
const { createWorkPanelSlice, switchWorkPanelSession } = await import("../src/stores/slices/work-panel-slice.ts");
const { browserPluginTab, sessionBrowserTab } = await import("../src/lib/work-panel-tabs.ts");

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
  Object.assign(state, createWorkPanelSlice({ get, set,
    isSessionSelectionPending: (id) => id === undefined ? Boolean(state.selectingSessionId) : state.selectingSessionId === id,
  }));
  const selectCalls = [];
  state.selectSession = async (id) => { selectCalls.push(id); };
  const errors = [];
  const stop = subscribeBrowserPreview({ onBrowserPreview: api.onBrowserPreview, getState: get, onError: (error) => errors.push(error) });
  t.after(stop);
  const select = (id) => {
    set({ ...switchWorkPanelSession(state, id), activeSessionId: id, selectingSessionId: undefined });
  };
  const captureVisible = () => ({
    activeSessionId: state.activeSessionId, selectingSessionId: state.selectingSessionId,
    open: state.workPanelOpen, width: state.workPanelWidth, tabs: state.workPanelTabs,
    activeTabId: state.activeWorkPanelTabId, fileRequest: state.workPanelFileRequest,
  });
  return { get, set, select, emit: (event) => listener(event), callback: () => listener,
    captureVisible, stop, selectCalls, errors, ipcCalls };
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

test("background reveal updates only its owner's panel and restores it on manual selection", async (t) => {
  const h = setup(t);
  h.get().openWorkPanelTab(browserPluginTab("https://visible.example"));
  const first = sessionBrowserTab(browserPluginTab("https://background.example"), "background");
  const second = sessionBrowserTab(browserPluginTab("https://second.example"), "background");
  h.get().openWorkPanelTabForSession("background", first);
  h.get().openWorkPanelTabForSession("background", second);
  const visible = h.captureVisible();
  await h.emit({ sessionId: "background", tabId: first.id, reveal: true });
  assert.deepEqual(h.selectCalls, []);
  assert.deepEqual(h.captureVisible(), visible);
  const retained = h.get().workPanelContexts.background;
  assert.equal(retained.open, true);
  assert.equal(retained.activeTabId, first.id);
  assert.deepEqual(retained.tabs, [first, second]);
  h.select("background");
  assert.equal(h.get().workPanelOpen, true);
  assert.equal(h.get().activeWorkPanelTabId, first.id);
  assert.deepEqual(h.get().workPanelTabs, [first, second]);
  h.select("visible");
  assert.deepEqual(h.captureVisible(), visible);
  assert.deepEqual(h.ipcCalls, []);
});

test("background file preview and trailing reveal retain one location without touching the visible panel", async (t) => {
  const h = setup(t);
  const visible = h.captureVisible();
  await Promise.all([
    h.emit({ sessionId: "background", path: "index.html", url: "http://localhost/index.html" }),
    h.emit({ sessionId: "background", reveal: true }),
  ]);
  assert.deepEqual(h.selectCalls, []);
  assert.deepEqual(h.captureVisible(), visible);
  const context = h.get().workPanelContexts.background;
  assert.equal(context.tabs.length, 1);
  assert.equal(context.tabs[0].location, "index.html");
  assert.equal(context.activeTabId, context.tabs[0].id);
  await h.emit({ sessionId: "background", reveal: true });
  assert.deepEqual(h.get().workPanelContexts.background.tabs, context.tabs);
  h.select("background");
  assert.equal(h.get().workPanelOpen, true);
  assert.deepEqual(h.get().workPanelTabs, context.tabs);
  assert.deepEqual(h.ipcCalls, []);
});

for (const owner of ["visible", "background"]) {
  test(`${owner} no-id reveal creates a blank only when needed; URL previews retain their locations`, async (t) => {
    const h = setup(t);
    await h.emit({ sessionId: owner, reveal: true });
    assert.equal(h.get().workPanelContexts[owner].tabs.length, 1);
    assert.equal(h.get().workPanelContexts[owner].tabs[0].location, undefined);
    await h.emit({ sessionId: owner, url: "https://preview.example" });
    await h.emit({ sessionId: owner, reveal: true });
    const context = h.get().workPanelContexts[owner];
    assert.equal(context.tabs.length, 2);
    assert.equal(context.tabs[1].location, "https://preview.example");
    assert.equal(context.activeTabId, context.tabs[1].id);
    assert.deepEqual(h.selectCalls, []);
  });
  for (const target of ["missing", "other-session", "not-browser"]) {
    test(`${owner} ${target} reveal does not create a replacement browser`, async (t) => {
      const h = setup(t);
      const page = sessionBrowserTab(browserPluginTab("https://existing.example"), owner);
      const other = { id: "plugin:example/view", kind: "plugin", resource: "example/view" };
      h.get().openWorkPanelTabForSession(owner, page);
      h.get().openWorkPanelTabForSession(owner, other);
      if (owner === "visible") h.get().collapseWorkPanel();
      const before = h.get();
      const tabId = target === "missing" ? `${page.id}:missing`
        : target === "other-session" ? sessionBrowserTab(browserPluginTab(), "other").id : other.id;
      await h.emit({ sessionId: owner, tabId, reveal: true });
      assert.deepEqual(h.selectCalls, []);
      assert.deepEqual(h.get(), before);
      assert.deepEqual(h.ipcCalls, []);
    });
  }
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

test("interleaved previews from different sessions retain every owner's page", async (t) => {
  const h = setup(t);
  const visible = h.captureVisible();
  await Promise.all([
    h.emit({ sessionId: "first", url: "https://first.example" }),
    h.emit({ sessionId: "second", url: "https://second.example" }),
    h.emit({ sessionId: "first", reveal: true }),
    h.emit({ sessionId: "second", reveal: true }),
  ]);
  assert.deepEqual(h.selectCalls, []);
  assert.deepEqual(h.captureVisible(), visible);
  for (const owner of ["first", "second"]) {
    const context = h.get().workPanelContexts[owner];
    assert.equal(context.tabs.length, 1);
    assert.equal(context.tabs[0].location, `https://${owner}.example`);
  }
});

for (const owner of ["background", "visible"]) {
  test(`preview during pending ${owner} selection updates retained state without interrupting navigation`, async (t) => {
    const h = setup(t);
    h.set({ selectingSessionId: owner });
    const visible = h.captureVisible();
    await h.emit({ sessionId: owner, url: "https://pending.example" });
    await h.emit({ sessionId: owner, reveal: true });
    assert.deepEqual(h.selectCalls, []);
    assert.deepEqual(h.captureVisible(), visible);
    const context = h.get().workPanelContexts[owner];
    assert.equal(context.tabs.length, 1);
    assert.equal(context.tabs[0].location, "https://pending.example");
    h.select(owner);
    assert.deepEqual(h.get().workPanelTabs, context.tabs);
  });
}

test("missing owner and disposed callbacks do not open a tab or select a session", async (t) => {
  const h = setup(t);
  const before = h.get();
  await h.emit({ url: "https://missing.example" });
  const callback = h.callback();
  h.stop();
  await callback({ sessionId: "background", url: "https://disposed.example" });
  assert.equal(h.callback(), undefined);
  assert.deepEqual(h.selectCalls, []);
  assert.deepEqual(h.get(), before);
});

test("panel errors are reported and do not prevent the next owner's preview", async (t) => {
  const h = setup(t);
  const error = new Error("panel unavailable");
  const open = h.get().openWorkPanelTabForSession;
  h.set({ openWorkPanelTabForSession: () => { throw error; } });
  await h.emit({ sessionId: "background", url: "https://failed.example" });
  assert.deepEqual(h.errors, [error]);
  h.set({ openWorkPanelTabForSession: open });
  await h.emit({ sessionId: "background", url: "https://retry.example" });
  assert.equal(h.get().workPanelContexts.background.tabs[0].location, "https://retry.example");
  assert.deepEqual(h.selectCalls, []);
});
